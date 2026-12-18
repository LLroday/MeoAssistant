'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const winhelper = require('./winhelper');

let proChild = null;
let proBuffer = '';
let proSeq = 0;
let proRestarts = 0;
let proInfoCache = null;
let proInfoCacheExe = '';
let proInfoCacheMtime = 0;
const proOcrStatusCache = new Map(); // cacheKey -> { status, exe, mtime }
let proIdleTimer = null;
let proIdleReleased = false;
let proIdleReleaseCount = 0;
let lastProActivityAt = 0;
let proIdleTimeoutMs = (() => {
  const raw = Number(process.env.MEO_VISIONPRO_IDLE_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.round(raw);
  return 180_000; // Default 3 min idle auto-release (0 = disabled)
})();
const proPending = new Map();
const proSourceKeys = new Set();
const proTemplateKeys = new Set();
const builtinSourceKeys = new Set();
const deferredBuiltinImages = new Map(); // key -> original register params for lazy Tier 0 fallback
let lastHelperRestart = winhelper.restartCount();

function clearProIdleTimer() {
  if (proIdleTimer) {
    clearTimeout(proIdleTimer);
    proIdleTimer = null;
  }
}

function scheduleProIdleRelease() {
  clearProIdleTimer();
  if (!proChild || proChild.killed) return;
  if (!Number.isFinite(proIdleTimeoutMs) || proIdleTimeoutMs <= 0) return;
  proIdleTimer = setTimeout(() => {
    proIdleTimer = null;
    if (!proChild || proChild.killed) return;
    if (proPending.size > 0) {
      scheduleProIdleRelease();
      return;
    }
    const elapsed = Date.now() - lastProActivityAt;
    if (elapsed + 50 < proIdleTimeoutMs) {
      scheduleProIdleRelease();
      return;
    }
    shutdownPro({ preserveStatusCache: true, reason: 'idle_release' });
  }, proIdleTimeoutMs);
  proIdleTimer.unref?.();
}

function getExeMtime(exePathStr) {
  if (!exePathStr) return 0;
  try { return Math.round(fs.statSync(exePathStr).mtimeMs || 0); } catch { return 0; }
}

function isProRunning() {
  return Boolean(proChild && !proChild.killed);
}

function setIdleTimeoutMs(ms) {
  const n = Number(ms);
  proIdleTimeoutMs = (Number.isFinite(n) && n >= 0) ? Math.round(n) : 180_000;
  if (isProRunning()) scheduleProIdleRelease();
  return proIdleTimeoutMs;
}

function syncBuiltinCache() {
  const cur = winhelper.restartCount();
  if (cur !== lastHelperRestart) {
    builtinSourceKeys.clear();
    lastHelperRestart = cur;
  }
}

async function ensureBuiltinRegistered(sourceKey) {
  if (!sourceKey) return;
  syncBuiltinCache();
  if (builtinSourceKeys.has(sourceKey)) return;
  const spec = deferredBuiltinImages.get(sourceKey);
  if (!spec) return;
  await winhelper.call('register_image', spec, 30000);
  builtinSourceKeys.add(sourceKey);
}

function resolveProExePath(customPath = '') {
  const candidates = [];
  if (customPath) {
    const p = path.resolve(customPath);
    candidates.push(p);
    candidates.push(path.join(p, 'meo-vision-pro.exe'));
  }
  if (process.env.MEO_VISIONPRO_DIR) {
    candidates.push(path.join(path.resolve(process.env.MEO_VISIONPRO_DIR), 'meo-vision-pro.exe'));
  }
  if (process.env.MEO_NATIVE_DIR) {
    candidates.push(path.join(path.resolve(process.env.MEO_NATIVE_DIR), 'visionpro', 'meo-vision-pro.exe'));
  }
  // In dev mode, prefer whichever of dist/visionpro (latest build) and native/visionpro is newer,
  // so builds made while an elevated instance locks native/visionpro take effect on next restart automatically.
  const devPair = [
    path.join(__dirname, '../../dist/visionpro/meo-vision-pro.exe'),
    path.join(__dirname, '../../native/visionpro/meo-vision-pro.exe'),
  ].filter((p) => {
    try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
  });
  devPair.sort((a, b) => {
    try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
  });
  candidates.push(...devPair);
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    } catch { /* ignore */ }
  }
  return '';
}

function isProAvailable(customPath = '') {
  return Boolean(resolveProExePath(customPath));
}

function ensureProChild(customPath = '') {
  if (proChild && !proChild.killed) return proChild;
  const exe = resolveProExePath(customPath);
  if (!exe) {
    throw new Error('未安装视觉加速内核 (native/visionpro/meo-vision-pro.exe)，请运行 npm run build:visionpro 或安装官方 Pro 视觉扩展包');
  }
  proRestarts += 1;
  proIdleReleased = false;
  lastProActivityAt = Date.now();
  proSourceKeys.clear();
  proTemplateKeys.clear();
  proChild = spawn(exe, [], {
    cwd: path.dirname(exe),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proBuffer = '';
  proChild.stdin.on('error', () => {});
  proChild.stdout.setEncoding('utf8');
  proChild.stdout.on('data', (chunk) => {
    proBuffer += chunk;
    let idx;
    while ((idx = proBuffer.indexOf('\n')) >= 0) {
      const line = proBuffer.slice(0, idx);
      proBuffer = proBuffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const item = proPending.get(msg.id);
      if (!item) continue;
      proPending.delete(msg.id);
      clearTimeout(item.timer);
      lastProActivityAt = Date.now();
      if (proPending.size === 0) scheduleProIdleRelease();
      if (msg.ok) item.resolve(msg.result);
      else item.reject(new Error(msg.error || 'VisionPro 执行失败'));
    }
  });
  proChild.stderr.setEncoding('utf8');
  proChild.stderr.on('data', (chunk) => {
    const t = String(chunk).trim();
    if (t) process.stderr.write(`[visionpro] ${t}\n`);
  });
  const proc = proChild;
  proc.on('error', (err) => {
    if (proChild === proc) {
      for (const item of proPending.values()) { clearTimeout(item.timer); item.reject(err); }
      proPending.clear();
      proChild = null;
    }
  });
  proc.on('exit', () => {
    if (proChild === proc) {
      clearProIdleTimer();
      const err = new Error('VisionPro 进程已退出');
      for (const item of proPending.values()) { clearTimeout(item.timer); item.reject(err); }
      proPending.clear();
      proChild = null;
    }
  });
  scheduleProIdleRelease();
  return proChild;
}

function callPro(method, params = {}, timeout = 60000, customPath = '') {
  return new Promise((resolve, reject) => {
    let proc;
    try { proc = ensureProChild(customPath); } catch (e) { reject(e); return; }
    lastProActivityAt = Date.now();
    clearProIdleTimer();
    const id = ++proSeq;
    const timer = setTimeout(() => {
      if (proPending.has(id)) {
        proPending.delete(id);
        if (proPending.size === 0) scheduleProIdleRelease();
        reject(new Error(`VisionPro 响应超时：${method}`));
      }
    }, timeout);
    proPending.set(id, { resolve, reject, timer });
    try {
      proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    } catch (e) {
      clearTimeout(timer);
      proPending.delete(id);
      if (proPending.size === 0) scheduleProIdleRelease();
      reject(e);
    }
  });
}

function shutdownPro(opts = {}) {
  const preserveStatusCache = Boolean(opts && opts.preserveStatusCache);
  const reason = String(opts?.reason || 'shutdown');
  clearProIdleTimer();
  const ref = proChild;
  proChild = null;
  if (!preserveStatusCache) {
    proInfoCache = null;
    proInfoCacheExe = '';
    proInfoCacheMtime = 0;
    proOcrStatusCache.clear();
    proIdleReleased = false;
  } else if (ref && !ref.killed && reason === 'idle_release') {
    proIdleReleased = true;
    proIdleReleaseCount += 1;
  }
  proSourceKeys.clear();
  proTemplateKeys.clear();
  if (ref && !ref.killed) {
    try {
      if (ref.stdin && ref.stdin.writable) {
        ref.stdin.write(`${JSON.stringify({ id: ++proSeq, method: 'shutdown', params: {} })}\n`);
      }
    } catch { /* ignore */ }
    const t = setTimeout(() => { try { ref?.kill(); } catch { /* ignore */ } }, 300);
    t.unref?.();
  }
}

async function trimProMemory(opts = {}, { customPath = '' } = {}) {
  if (!isProRunning()) return { ok: true, skipped: true, running: false, idle_released: proIdleReleased };
  try {
    const clearCaches = Boolean(opts?.clearCaches);
    const res = await callPro('trim_memory', {
      clearCaches,
      unloadModels: Boolean(opts?.unloadModels),
      compactLoh: opts?.compactLoh !== false,
      trimWorkingSet: opts?.trimWorkingSet !== false,
    }, 10000, customPath);
    if (clearCaches) {
      proSourceKeys.clear();
      proTemplateKeys.clear();
    }
    return res;
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

function releaseIdleNow() {
  if (!isProRunning() || proPending.size > 0) return false;
  shutdownPro({ preserveStatusCache: true, reason: 'idle_release' });
  return true;
}

async function getStatus({ mode = 'auto', customPath = '' } = {}) {
  const exe = resolveProExePath(customPath);
  const exeMtime = getExeMtime(exe);
  const tier0 = {
    ok: true,
    engine: 'winhelper',
    capabilities: ['register_image', 'match_template', 'fft_masked_ncc', 'sobel_gradient', 'auto_mask', 'hsv_blob_analyze', 'trim_memory', 'memory_stats'],
  };
  try {
    const p = await winhelper.call('ping', {}, 3000);
    tier0.ok = Boolean(p?.ok);
  } catch {
    tier0.ok = false;
  }

  const cacheValid = Boolean(exe && proInfoCache && proInfoCacheExe === exe && proInfoCacheMtime === exeMtime);
  const tier1 = {
    available: Boolean(exe),
    running: isProRunning(),
    idle_released: Boolean(!isProRunning() && proIdleReleased && cacheValid),
    idle_timeout_ms: proIdleTimeoutMs,
    idle_releases: proIdleReleaseCount,
    path: exe || '',
    info: cacheValid ? proInfoCache : null,
  };
  if (exe && !cacheValid) {
    try {
      proInfoCache = await callPro('ping', {}, 6000, customPath);
      proInfoCacheExe = exe;
      proInfoCacheMtime = exeMtime;
      tier1.running = isProRunning();
      tier1.idle_released = false;
      tier1.info = proInfoCache;
    } catch (e) {
      tier1.error = e.message || String(e);
    }
  }
  const effective = (mode === 'builtin')
    ? 'builtin'
    : (tier1.available && tier1.info?.ok ? 'pro' : 'builtin');

  return {
    mode,
    effective_backend: effective,
    tier0,
    tier1,
  };
}

function shouldUseProForMatch(params, mode, customPath) {
  if (mode === 'builtin') return false;
  if (!isProAvailable(customPath)) return false;
  // GAP-95: In both 'pro' and 'auto' modes, route match_template to Tier 1 OpenCV Pro
  // (AVX2/SIMD + zero-copy SHM) whenever available; 'auto' retains safe fallback to Tier 0 on error.
  return true;
}

async function exportCaptureRegionBase64(captureId, region = '') {
  const enc = await winhelper.call('encode', {
    captureId: Number(captureId) || 0,
    region: String(region || ''),
    format: 'png',
    quality: 100,
    maxWidth: 0,
  }, 30000);
  if (!enc || !enc.png) throw new Error('无法导出截图区域给视觉加速内核');
  return enc;
}

async function exportCaptureToProFrame(captureId, region = '', slot = 'frame') {
  try {
    const shm = await winhelper.call('export_capture_shm', {
      captureId: Number(captureId) || 0,
      region: String(region || ''),
      slot,
    }, 10000);
    if (shm && shm.ok && shm.shmName) {
      return { kind: 'shm', shmName: shm.shmName, width: shm.width, height: shm.height };
    }
  } catch { /* fallback to PNG base64 if older winhelper */ }
  const enc = await exportCaptureRegionBase64(captureId, region);
  return { kind: 'b64', base64: enc.png, width: enc.width, height: enc.height };
}

function parseRegionOrigin(regionStr) {
  const parts = String(regionStr || '').split(/[,;\s]+/).map(Number).filter((n) => Number.isFinite(n));
  if (parts.length === 4) return { x: Math.round(parts[0]), y: Math.round(parts[1]), w: Math.round(parts[2]), h: Math.round(parts[3]) };
  return { x: 0, y: 0, w: 0, h: 0 };
}

async function registerImage(params, { mode = 'auto', customPath = '' } = {}) {
  const key = String(params?.key || params?.sourceKey || '').trim();
  if (key) deferredBuiltinImages.set(key, { ...(params || {}) });

  // Lazy Tier 0 optimization: when Tier 1 Pro is available & active, register ONLY on Pro immediately
  // and defer Tier 0 BGRA decoding until a fallback or explicit 'builtin' call actually needs it.
  if (mode !== 'builtin' && isProAvailable(customPath)) {
    try {
      const res1 = await callPro('register_image', params, 30000, customPath);
      if (key) proSourceKeys.add(key);
      return { ...res1, proCached: Boolean(res1?.ok), builtinLazy: true, backend: 'pro' };
    } catch {
      // Fall through to Tier 0 if Pro failed
    }
  }
  syncBuiltinCache();
  const res0 = await winhelper.call('register_image', params, 30000);
  if (key && res0?.ok) builtinSourceKeys.add(key);
  return { ...res0, proCached: false, backend: 'builtin' };
}

async function matchTemplate(params, { mode = 'auto', customPath = '' } = {}) {
  const usePro = shouldUseProForMatch(params, mode, customPath);
  if (!usePro) {
    if (params?.sourceKey) await ensureBuiltinRegistered(params.sourceKey);
    return winhelper.call('match_template', params, 60000);
  }
  try {
    const payload = { ...(params || {}) };
    let regionOffsetX = 0, regionOffsetY = 0;

    // If source is a live winhelper capture (not an offline sourceKey), transfer via Shared Memory (zero PNG/base64!)
    if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
      const reg = parseRegionOrigin(payload.region);
      const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src');
      if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
      else payload.sourceImage = frame.base64;
      if (payload.region) {
        regionOffsetX = reg.x;
        regionOffsetY = reg.y;
        payload.region = '';
      }
      delete payload.captureId;
    }

    // If template comes from a live capture ROI, transfer via Shared Memory (<0.2ms!)
    if (payload.templateCaptureId > 0) {
      const frame = await exportCaptureToProFrame(payload.templateCaptureId, payload.templateRegion || '', 'tpl');
      if (frame.kind === 'shm') payload.templateShm = frame.shmName;
      else payload.image = frame.base64;
      delete payload.templateCaptureId;
      delete payload.templateRegion;
      delete payload.templateKey;
    }

    if (payload.templateKey && payload.image && proTemplateKeys.has(payload.templateKey)) {
      delete payload.image;
    }

    let res;
    try {
      res = await callPro('match_template', payload, 60000, customPath);
    } catch (e) {
      const msg = String(e?.message || '');
      if (msg.includes('source_not_cached') && payload.sourceKey && deferredBuiltinImages.has(payload.sourceKey)) {
        await callPro('register_image', deferredBuiltinImages.get(payload.sourceKey), 30000, customPath);
        proSourceKeys.add(payload.sourceKey);
        res = await callPro('match_template', payload, 60000, customPath);
      } else if (msg.includes('template_not_cached') && params?.image) {
        proTemplateKeys.delete(payload.templateKey);
        payload.image = params.image;
        res = await callPro('match_template', payload, 60000, customPath);
      } else {
        throw e;
      }
    }

    if (payload.templateKey && params?.image) proTemplateKeys.add(payload.templateKey);
    if (regionOffsetX || regionOffsetY) {
      if (res && res.found) {
        res.x += regionOffsetX;
        res.y += regionOffsetY;
        res.centerX += regionOffsetX;
        res.centerY += regionOffsetY;
        if (Array.isArray(res.all)) {
          for (const h of res.all) {
            h.x += regionOffsetX;
            h.y += regionOffsetY;
            h.centerX += regionOffsetX;
            h.centerY += regionOffsetY;
          }
        }
      }
    }
    return res;
  } catch (e) {
    if (mode === 'pro') throw e;
    // Seamless lazy fallback to Tier 0 builtin winhelper in 'auto' mode
    if (params?.sourceKey) await ensureBuiltinRegistered(params.sourceKey);
    return winhelper.call('match_template', params, 60000);
  }
}

async function hsvBlobAnalyze(params, { mode = 'auto', customPath = '' } = {}) {
  const preferPro = mode === 'pro' && isProAvailable(customPath);
  if (!preferPro) {
    if (params?.sourceKey) await ensureBuiltinRegistered(params.sourceKey);
    return winhelper.call('hsv_blob_analyze', params || {}, 30000);
  }
  try {
    const payload = { ...(params || {}) };
    let ox = 0, oy = 0;
    if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
      const reg = parseRegionOrigin(payload.region);
      const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src');
      if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
      else payload.sourceImage = frame.base64;
      if (payload.region) {
        ox = reg.x; oy = reg.y;
        payload.region = '';
      }
      delete payload.captureId;
    }
    let res;
    try {
      res = await callPro('hsv_blob_analyze', payload, 30000, customPath);
    } catch (e) {
      if (String(e?.message || '').includes('source_not_cached') && payload.sourceKey && deferredBuiltinImages.has(payload.sourceKey)) {
        await callPro('register_image', deferredBuiltinImages.get(payload.sourceKey), 30000, customPath);
        proSourceKeys.add(payload.sourceKey);
        res = await callPro('hsv_blob_analyze', payload, 30000, customPath);
      } else {
        throw e;
      }
    }
    if (res && (ox || oy)) {
      if (res.found) {
        res.x = Math.round((Number(res.x || 0) + ox) * 100) / 100;
        res.y = Math.round((Number(res.y || 0) + oy) * 100) / 100;
      }
      if (Array.isArray(res.blobs)) {
        for (const b of res.blobs) {
          b.x = Math.round((Number(b.x || 0) + ox) * 100) / 100;
          b.y = Math.round((Number(b.y || 0) + oy) * 100) / 100;
          if (b.bbox) { b.bbox.x += ox; b.bbox.y += oy; }
        }
      }
    }
    return res;
  } catch (e) {
    if (mode === 'pro') throw e;
    if (params?.sourceKey) await ensureBuiltinRegistered(params.sourceKey);
    return winhelper.call('hsv_blob_analyze', params || {}, 30000);
  }
}

async function featureMatch(params, { customPath = '' } = {}) {
  const payload = { ...(params || {}) };
  let ox = 0, oy = 0;
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
    const reg = parseRegionOrigin(payload.region);
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src');
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) {
      ox = reg.x; oy = reg.y;
      payload.region = '';
    }
    delete payload.captureId;
  }
  if (payload.templateCaptureId > 0) {
    const frame = await exportCaptureToProFrame(payload.templateCaptureId, payload.templateRegion || '', 'tpl');
    if (frame.kind === 'shm') payload.templateShm = frame.shmName;
    else payload.image = frame.base64;
    delete payload.templateCaptureId;
    delete payload.templateRegion;
  }
  let res;
  try {
    res = await callPro('feature_match', payload, 60000, customPath);
  } catch (e) {
    if (String(e?.message || '').includes('source_not_cached') && payload.sourceKey && deferredBuiltinImages.has(payload.sourceKey)) {
      await callPro('register_image', deferredBuiltinImages.get(payload.sourceKey), 30000, customPath);
      proSourceKeys.add(payload.sourceKey);
      res = await callPro('feature_match', payload, 60000, customPath);
    } else {
      throw e;
    }
  }
  if (res && res.found && (ox || oy)) {
    res.centerX = Math.round((Number(res.centerX || 0) + ox) * 100) / 100;
    res.centerY = Math.round((Number(res.centerY || 0) + oy) * 100) / 100;
    if (Array.isArray(res.corners)) {
      res.corners = res.corners.map(([cx, cy]) => [Math.round((cx + ox) * 10) / 10, Math.round((cy + oy) * 10) / 10]);
    }
  }
  return res;
}

async function detectOnnx(params, { customPath = '' } = {}) {
  const payload = { ...(params || {}) };
  let ox = 0, oy = 0;
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
    const reg = parseRegionOrigin(payload.region);
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src');
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) {
      ox = reg.x; oy = reg.y;
      payload.region = '';
    }
    delete payload.captureId;
  }
  let res;
  try {
    res = await callPro('detect_onnx', payload, 60000, customPath);
  } catch (e) {
    if (String(e?.message || '').includes('source_not_cached') && payload.sourceKey && deferredBuiltinImages.has(payload.sourceKey)) {
      await callPro('register_image', deferredBuiltinImages.get(payload.sourceKey), 30000, customPath);
      proSourceKeys.add(payload.sourceKey);
      res = await callPro('detect_onnx', payload, 60000, customPath);
    } else {
      throw e;
    }
  }
  if (res && Array.isArray(res.boxes) && (ox || oy)) {
    for (const b of res.boxes) {
      b.x = Math.round((Number(b.x || 0) + ox) * 10) / 10;
      b.y = Math.round((Number(b.y || 0) + oy) * 10) / 10;
      b.centerX = Math.round((Number(b.centerX || 0) + ox) * 10) / 10;
      b.centerY = Math.round((Number(b.centerY || 0) + oy) * 10) / 10;
    }
  }
  return res;
}

async function buildPyramid(params, { customPath = '' } = {}) {
  return callPro('build_pyramid', params || {}, 180000, customPath);
}

async function forwardProbe(params, { customPath = '' } = {}) {
  if (!isProAvailable(customPath)) {
    return {
      ok: false,
      available: false,
      hasPrev: false,
      flowMag: 0,
      movingRatio: 0,
      stalledByFlow: false,
      centerOccluded: false,
      openness: { left: 0.5, center: 0.5, right: 0.5, top: 0.5 },
      steerHintDeg: 0,
      climbHint: false,
      backend: 'none',
    };
  }
  const payload = { ...(params || {}) };
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && !payload.sourceShm && payload.captureId) {
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'fwd');
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) payload.region = '';
    delete payload.captureId;
  }
  return callPro('forward_probe', payload, 15000, customPath);
}

async function forwardProbeReset(slot = '', { customPath = '' } = {}) {
  if (!isProAvailable(customPath)) return { ok: true, cleared: slot || 'all' };
  return callPro('forward_probe_reset', { slot: String(slot || '') }, 5000, customPath);
}

async function estimateGroundHeight(params, { customPath = '' } = {}) {
  if (!isProAvailable(customPath)) {
    return { ok: false, available: false, valid: false, reason: 'visionpro_unavailable', backend: 'none' };
  }
  const payload = { ...(params || {}) };
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && !payload.sourceShm && payload.captureId) {
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'gh');
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) payload.region = '';
    delete payload.captureId;
  }
  return callPro('estimate_ground_height', payload, 15000, customPath);
}

async function verticalMotionProbe(params, { customPath = '' } = {}) {
  if (!isProAvailable(customPath)) {
    return { ok: false, available: false, valid: false, isStill: false, direction: 'unknown', backend: 'none' };
  }
  const payload = { ...(params || {}) };
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && !payload.sourceShm && payload.captureId) {
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'vm');
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) payload.region = '';
    delete payload.captureId;
  }
  return callPro('vertical_motion_probe', payload, 15000, customPath);
}

function isCachedOcrFilesValid(cachedStatus) {
  if (!cachedStatus || !cachedStatus.ready) return false;
  try {
    if (cachedStatus.recPath && !fs.existsSync(cachedStatus.recPath)) return false;
    if (cachedStatus.dictPath && !fs.existsSync(cachedStatus.dictPath)) return false;
    if (cachedStatus.hasDet && cachedStatus.detPath && !fs.existsSync(cachedStatus.detPath)) return false;
    return true;
  } catch {
    return false;
  }
}

async function ocrOnnxStatus(modelDir = '', { customPath = '', force = false } = {}) {
  const exe = resolveProExePath(customPath);
  if (!exe) {
    return { ok: false, ready: false, available: false, engine: 'onnx-ocr', reason: 'visionpro_unavailable' };
  }
  const exeMtime = getExeMtime(exe);
  const cacheKey = `${String(modelDir || '')}|${exe}`;
  const cached = proOcrStatusCache.get(cacheKey);
  // When VisionPro has been idle-released, serve verified ready status without waking the process
  // as long as the binary & model files remain intact on disk (unless force=true).
  if (!force && !isProRunning() && cached && cached.mtime === exeMtime && isCachedOcrFilesValid(cached.status)) {
    return { available: true, ...cached.status, idle_released: true };
  }
  try {
    const res = await callPro('ocr_onnx_status', { modelDir: String(modelDir || '') }, 10000, customPath);
    proOcrStatusCache.set(cacheKey, { status: res, exe, mtime: exeMtime });
    return { available: true, ...res, idle_released: false };
  } catch (e) {
    return { ok: false, ready: false, available: true, engine: 'onnx-ocr', error: e.message || String(e) };
  }
}

async function ocrOnnx(params, { customPath = '' } = {}) {
  if (!isProAvailable(customPath)) {
    throw new Error('VisionPro 内核未安装，无法执行本地 ONNX OCR');
  }
  return callPro('ocr_onnx', params || {}, 30000, customPath);
}

module.exports = {
  resolveProExePath,
  isProAvailable,
  isProRunning,
  callPro,
  shutdownPro,
  trimProMemory,
  setIdleTimeoutMs,
  releaseIdleNow,
  getStatus,
  registerImage,
  matchTemplate,
  hsvBlobAnalyze,
  featureMatch,
  detectOnnx,
  buildPyramid,
  forwardProbe,
  forwardProbeReset,
  estimateGroundHeight,
  verticalMotionProbe,
  ocrOnnxStatus,
  ocrOnnx,
  exportCaptureToProFrame,
};
