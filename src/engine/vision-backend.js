'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const winhelper = require('./winhelper');
const { frameConsumer, discardPendingFrames } = require('./frame-lease');
const { isStopError } = require('./primitives');
const { terminateChildProcess } = require('./process-exit');

let proChild = null;
let proBuffer = '';
let proSeq = 0;
let proRestarts = 0;
let proShuttingDown = false;
const terminatingProProcs = new Set();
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
const PASSIVE_PRO = new Set(['ping', 'memory_stats', 'trim_memory', 'ocr_onnx_status']);
const { ImageCache, templateKeys, invokeImageOperation } = require('./image-cache');
const proTemplateKeys = templateKeys();
const deferredImages = new ImageCache();

function callWithSource(method, payload, timeout, customPath, image = null) {
  const backend = customPath == null ? 'builtin' : 'pro';
  const source = payload?.sourceKey && !payload.sourceImage && !payload.sourcePath
    ? deferredImages.get(payload.sourceKey) : null;
  return invokeImageOperation({
    method, payload, source, backend, image, templateKeys: proTemplateKeys,
    invoke: (name, args) => backend === 'pro'
      ? callPro(name, args, name === 'register_image' ? 30000 : timeout, customPath)
      : winhelper.call(name, args, name === 'register_image' ? 30000 : timeout),
  });
}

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
    if (Date.now() - lastProActivityAt < proIdleTimeoutMs) {
      scheduleProIdleRelease();
      return;
    }
    shutdownPro({ preserveStatusCache: true, reason: 'idle_release' });
  }, Math.max(20, proIdleTimeoutMs - (Date.now() - lastProActivityAt)));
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
  if (proShuttingDown) {
    throw new Error('VisionPro 正在关闭');
  }
  const exe = resolveProExePath(customPath);
  if (isProRunning()) {
    if (proChild.spawnfile === exe) return proChild;
    if (proPending.size) throw new Error('视觉内核有正在执行的请求，暂时不能切换路径');
    shutdownPro();
  }
  if (!exe) {
    throw new Error('未安装视觉加速内核 (native/visionpro/meo-vision-pro.exe)，请运行 npm run build:visionpro 或安装官方 Pro 视觉扩展包');
  }
  proRestarts += 1;
  proIdleReleased = false;
  lastProActivityAt = Date.now();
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
    if (proChild !== proc) return;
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
      if (!item.passive) lastProActivityAt = Date.now();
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
      for (const item of proPending.values()) { clearTimeout(item.timer); discardPendingFrames(item.params); item.reject(err); }
      proPending.clear();
      proChild = null;
    }
  });
  proc.on('exit', () => {
    if (proChild === proc) {
      clearProIdleTimer();
      const err = new Error('VisionPro 进程已退出');
      for (const item of proPending.values()) { clearTimeout(item.timer); discardPendingFrames(item.params); item.reject(err); }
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
    const passive = PASSIVE_PRO.has(method);
    if (!passive) {
      lastProActivityAt = Date.now();
      clearProIdleTimer();
    }
    const id = ++proSeq;
    const timer = setTimeout(() => {
      if (proPending.has(id)) {
        discardPendingFrames(params);
        proPending.delete(id);
        if (proPending.size === 0) scheduleProIdleRelease();
        reject(new Error(`VisionPro 响应超时：${method}`));
      }
    }, timeout);
    proPending.set(id, { resolve, reject, timer, passive, params });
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

async function shutdownPro(opts = {}) {
  const preserveStatusCache = Boolean(opts && opts.preserveStatusCache);
  const reason = String(opts?.reason || 'shutdown');
  const rejectNewCalls = Boolean(opts && opts.rejectNewCalls);
  if (rejectNewCalls) proShuttingDown = true;
  clearProIdleTimer();
  const ref = proChild;
  proChild = null;
  for (const item of proPending.values()) {
    clearTimeout(item.timer);
    discardPendingFrames(item.params);
    item.reject(new Error('VisionPro 已关闭'));
  }
  proPending.clear();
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
  proTemplateKeys.clear();
  try {
    if (!ref) return { exited: true, forced: false, treeKilled: false };
    terminatingProProcs.add(ref);
    const res = await terminateChildProcess(ref, {
      graceMs: 900,
      forceTimeoutMs: 1500,
      sendShutdown: () => {
        if (ref.stdin && ref.stdin.writable) {
          ref.stdin.write(`${JSON.stringify({ id: ++proSeq, method: 'shutdown', params: {} })}\n`);
        }
      },
    });
    if (res?.exited !== false) terminatingProProcs.delete(ref);
    return res;
  } finally {
    if (rejectNewCalls) proShuttingDown = false;
  }
}

async function forceKillPro() {
  const targets = new Set(terminatingProProcs);
  if (proChild) {
    targets.add(proChild);
    proChild = null;
  }
  if (targets.size === 0) return { exited: true, forced: false, treeKilled: false };
  const results = await Promise.all(Array.from(targets).map((p) =>
    terminateChildProcess(p, { graceMs: 50, forceTimeoutMs: 900 }).then((res) => {
      if (res?.exited !== false) terminatingProProcs.delete(p);
      return res;
    })));
  return {
    exited: results.every((r) => r?.exited !== false),
    forced: results.some((r) => Boolean(r?.forced)),
    treeKilled: results.some((r) => Boolean(r?.treeKilled)),
  };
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
    tier0.shmLeases = Boolean(p?.shmLeases);
  } catch (e) {
    if (isStopError(e)) throw e;
    tier0.error = e.message;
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

async function exportCaptureToProFrame(captureId, region = '', slot = 'frame', borrow = null) {
  if (borrow) {
    try {
      return { ...await borrow(captureId, region, slot), kind: 'shm' };
    } catch (e) {
      if (isStopError(e)) throw e;
      // Older helpers and exhausted pools use an immutable PNG instead of an unowned mapping.
    }
  }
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
  const remember = backend => {
    if (key && (params?.image || params?.path)) deferredImages.add(key, params, backend);
  };
  if (mode !== 'builtin' && isProAvailable(customPath)) {
    try {
      const res = await callPro('register_image', params, 30000, customPath);
      if (res?.ok) remember('pro');
      return { ...res, proCached: Boolean(res?.ok), builtinLazy: true, backend: 'pro' };
    } catch (e) {
      if (mode === 'pro' || isStopError(e)) throw e;
    }
  }
  const res = await winhelper.call('register_image', params, 30000);
  if (res?.ok) remember('builtin');
  return { ...res, proCached: false, backend: 'builtin' };
}

async function matchTemplate(borrow, params, { mode = 'auto', customPath = '' } = {}) {
  const usePro = shouldUseProForMatch(params, mode, customPath);
  if (!usePro) {
    return callWithSource('match_template', params, 60000);
  }
  try {
    const payload = { ...(params || {}) };
    let regionOffsetX = 0, regionOffsetY = 0;

    // If source is a live winhelper capture (not an offline sourceKey), transfer via Shared Memory (zero PNG/base64!)
    if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
      const reg = parseRegionOrigin(payload.region);
      const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src', borrow);
      if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
      else payload.sourceImage = frame.base64;
      if (payload.region) {
        regionOffsetX = frame.offsetX ?? reg.x;
        regionOffsetY = frame.offsetY ?? reg.y;
        payload.region = '';
      }
      delete payload.captureId;
    }

    // If template comes from a live capture ROI, transfer via Shared Memory (<0.2ms!)
    if (payload.templateCaptureId > 0) {
      const frame = await exportCaptureToProFrame(payload.templateCaptureId, payload.templateRegion || '', 'tpl', borrow);
      if (frame.kind === 'shm') payload.templateShm = frame.shmName;
      else payload.image = frame.base64;
      delete payload.templateCaptureId;
      delete payload.templateRegion;
      delete payload.templateKey;
    }

    if (payload.templateKey && payload.image && proTemplateKeys.has(payload.templateKey)) {
      delete payload.image;
    }

    const res = await callWithSource('match_template', payload, 60000, customPath, params?.image);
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
    if (isStopError(e) || mode === 'pro') throw e;
    // Seamless lazy fallback to Tier 0 builtin winhelper in 'auto' mode
    return callWithSource('match_template', params, 60000);
  }
}

async function hsvBlobAnalyze(borrow, params, { mode = 'auto', customPath = '' } = {}) {
  const preferPro = mode === 'pro' && isProAvailable(customPath);
  if (!preferPro) {
    return callWithSource('hsv_blob_analyze', params || {}, 30000);
  }
  try {
    const payload = { ...(params || {}) };
    let ox = 0, oy = 0;
    if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
      const reg = parseRegionOrigin(payload.region);
      const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src', borrow);
      if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
      else payload.sourceImage = frame.base64;
      if (payload.region) {
        ox = frame.offsetX ?? reg.x; oy = frame.offsetY ?? reg.y;
        payload.region = '';
      }
      delete payload.captureId;
    }
    const res = await callWithSource('hsv_blob_analyze', payload, 30000, customPath);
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
    if (isStopError(e) || mode === 'pro') throw e;
    return callWithSource('hsv_blob_analyze', params || {}, 30000);
  }
}

async function featureMatch(borrow, params, { customPath = '' } = {}) {
  const payload = { ...(params || {}) };
  let ox = 0, oy = 0;
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
    const reg = parseRegionOrigin(payload.region);
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src', borrow);
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) {
      ox = frame.offsetX ?? reg.x; oy = frame.offsetY ?? reg.y;
      payload.region = '';
    }
    delete payload.captureId;
  }
  if (payload.templateCaptureId > 0) {
    const frame = await exportCaptureToProFrame(payload.templateCaptureId, payload.templateRegion || '', 'tpl', borrow);
    if (frame.kind === 'shm') payload.templateShm = frame.shmName;
    else payload.image = frame.base64;
    delete payload.templateCaptureId;
    delete payload.templateRegion;
  }
  const res = await callWithSource('feature_match', payload, 60000, customPath);
  if (res && res.found && (ox || oy)) {
    res.centerX = Math.round((Number(res.centerX || 0) + ox) * 100) / 100;
    res.centerY = Math.round((Number(res.centerY || 0) + oy) * 100) / 100;
    if (Array.isArray(res.corners)) {
      res.corners = res.corners.map(([cx, cy]) => [Math.round((cx + ox) * 10) / 10, Math.round((cy + oy) * 10) / 10]);
    }
  }
  return res;
}

async function detectOnnx(borrow, params, { customPath = '' } = {}) {
  const payload = { ...(params || {}) };
  let ox = 0, oy = 0;
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
    const reg = parseRegionOrigin(payload.region);
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src', borrow);
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) {
      ox = frame.offsetX ?? reg.x; oy = frame.offsetY ?? reg.y;
      payload.region = '';
    }
    delete payload.captureId;
  }
  const res = await callWithSource('detect_onnx', payload, 60000, customPath);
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

function offsetBox(box, ox, oy) {
  if (!box || typeof box !== 'object' || (!ox && !oy)) return;
  if (typeof box.x === 'number') box.x = Math.round((box.x + ox) * 10) / 10;
  if (typeof box.y === 'number') box.y = Math.round((box.y + oy) * 10) / 10;
  if (typeof box.left === 'number') box.left = Math.round((box.left + ox) * 10) / 10;
  if (typeof box.top === 'number') box.top = Math.round((box.top + oy) * 10) / 10;
  if (typeof box.centerX === 'number') box.centerX = Math.round((box.centerX + ox) * 10) / 10;
  if (typeof box.centerY === 'number') box.centerY = Math.round((box.centerY + oy) * 10) / 10;
}

function applyRegionOffsetToPipelineResult(res, ox, oy) {
  if (!res || typeof res !== 'object' || (!ox && !oy)) return res;
  if (res.found || res.kind === 'mask_ratio') offsetBox(res, ox, oy);
  if (res.best && typeof res.best === 'object') offsetBox(res.best, ox, oy);
  for (const key of ['matches', 'rects', 'lines', 'all']) {
    if (Array.isArray(res[key])) {
      for (const item of res[key]) offsetBox(item, ox, oy);
    }
  }
  return res;
}

function stripCachedTemplateImages(list) {
  if (!Array.isArray(list)) return { stripped: list, originals: new Map() };
  const originals = new Map();
  const stripped = list.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item };
    if (copy.templateKey && copy.image) {
      originals.set(copy.templateKey, copy.image);
      if (proTemplateKeys.has(copy.templateKey)) delete copy.image;
    }
    if (copy.maskKey && copy.mask) {
      const mk = `mask:${copy.maskKey}`;
      originals.set(mk, copy.mask);
      if (proTemplateKeys.has(mk)) delete copy.mask;
    }
    return copy;
  });
  return { stripped, originals };
}

function restoreTemplateImages(list, originals, missingSet) {
  if (!Array.isArray(list)) return list;
  return list.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item };
    if (copy.templateKey && !copy.image && originals.has(copy.templateKey) && (!missingSet.size || missingSet.has(copy.templateKey))) {
      proTemplateKeys.delete(copy.templateKey);
      copy.image = originals.get(copy.templateKey);
    }
    if (copy.maskKey && !copy.mask) {
      const mk = `mask:${copy.maskKey}`;
      if (originals.has(mk) && (!missingSet.size || missingSet.has(mk))) {
        proTemplateKeys.delete(mk);
        copy.mask = originals.get(mk);
      }
    }
    return copy;
  });
}

function rememberTemplateKeys(originals) {
  for (const key of originals.keys()) proTemplateKeys.add(key);
}

function parseMissingKeys(errMsg) {
  const m = /template_not_cached:([^\r\n]+)/.exec(String(errMsg || ''));
  if (!m) return new Set();
  return new Set(m[1].split(',').map((s) => s.trim()).filter(Boolean));
}

async function matchTemplates(borrow, params, { customPath = '' } = {}) {
  const payload = { ...(params || {}) };
  let ox = 0, oy = 0;
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
    const reg = parseRegionOrigin(payload.region);
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src', borrow);
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) {
      ox = frame.offsetX ?? reg.x; oy = frame.offsetY ?? reg.y;
      payload.region = '';
    }
    delete payload.captureId;
  }
  const { stripped, originals } = stripCachedTemplateImages(payload.templates);
  payload.templates = stripped;
  let res;
  try {
    res = await callWithSource('match_templates', payload, 60000, customPath);
  } catch (e) {
    if (isStopError(e) || !String(e?.message || '').includes('template_not_cached')) throw e;
    payload.templates = restoreTemplateImages(payload.templates, originals, parseMissingKeys(e.message));
    res = await callWithSource('match_templates', payload, 60000, customPath);
  }
  rememberTemplateKeys(originals);
  return applyRegionOffsetToPipelineResult(res, ox, oy);
}

async function visionPipeline(borrow, params, { customPath = '' } = {}) {
  const payload = { ...(params || {}) };
  if (payload.head && typeof payload.head === 'object') payload.head = { ...payload.head };
  let ox = 0, oy = 0;
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && payload.captureId) {
    const reg = parseRegionOrigin(payload.region);
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'src', borrow);
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) {
      ox = frame.offsetX ?? reg.x; oy = frame.offsetY ?? reg.y;
      payload.region = '';
    }
    delete payload.captureId;
  }
  const originals = new Map();
  if (payload.head && Array.isArray(payload.head.templates)) {
    const prep = stripCachedTemplateImages(payload.head.templates);
    payload.head.templates = prep.stripped;
    for (const [k, v] of prep.originals) originals.set(k, v);
  } else if (payload.head && payload.head.templateKey && payload.head.image) {
    originals.set(payload.head.templateKey, payload.head.image);
    if (proTemplateKeys.has(payload.head.templateKey)) delete payload.head.image;
    if (payload.head.maskKey && payload.head.mask) {
      const mk = `mask:${payload.head.maskKey}`;
      originals.set(mk, payload.head.mask);
      if (proTemplateKeys.has(mk)) delete payload.head.mask;
    }
  }
  let res;
  try {
    res = await callWithSource('vision_pipeline', payload, 60000, customPath);
  } catch (e) {
    if (isStopError(e) || !String(e?.message || '').includes('template_not_cached')) throw e;
    const missing = parseMissingKeys(e.message);
    if (payload.head && Array.isArray(payload.head.templates)) {
      payload.head.templates = restoreTemplateImages(payload.head.templates, originals, missing);
    } else if (payload.head && payload.head.templateKey && originals.has(payload.head.templateKey)) {
      proTemplateKeys.delete(payload.head.templateKey);
      payload.head.image = originals.get(payload.head.templateKey);
      if (payload.head.maskKey && originals.has(`mask:${payload.head.maskKey}`)) {
        proTemplateKeys.delete(`mask:${payload.head.maskKey}`);
        payload.head.mask = originals.get(`mask:${payload.head.maskKey}`);
      }
    }
    res = await callWithSource('vision_pipeline', payload, 60000, customPath);
  }
  rememberTemplateKeys(originals);
  return applyRegionOffsetToPipelineResult(res, ox, oy);
}

async function buildPyramid(params, { customPath = '' } = {}) {
  return callPro('build_pyramid', params || {}, 180000, customPath);
}

async function forwardProbe(borrow, params, { customPath = '' } = {}) {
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
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'fwd', borrow);
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) payload.region = '';
    delete payload.captureId;
  }
  return callWithSource('forward_probe', payload, 15000, customPath);
}

async function forwardProbeReset(slot = '', { customPath = '' } = {}) {
  if (!isProAvailable(customPath)) return { ok: true, cleared: slot || 'all' };
  return callPro('forward_probe_reset', { slot: String(slot || '') }, 5000, customPath);
}

async function estimateGroundHeight(borrow, params, { customPath = '' } = {}) {
  if (!isProAvailable(customPath)) {
    return { ok: false, available: false, valid: false, reason: 'visionpro_unavailable', backend: 'none' };
  }
  const payload = { ...(params || {}) };
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && !payload.sourceShm && payload.captureId) {
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'gh', borrow);
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) payload.region = '';
    delete payload.captureId;
  }
  return callWithSource('estimate_ground_height', payload, 15000, customPath);
}

async function verticalMotionProbe(borrow, params, { customPath = '' } = {}) {
  if (!isProAvailable(customPath)) {
    return { ok: false, available: false, valid: false, isStill: false, direction: 'unknown', backend: 'none' };
  }
  const payload = { ...(params || {}) };
  if (!payload.sourceKey && !payload.sourceImage && !payload.sourcePath && !payload.sourceShm && payload.captureId) {
    const frame = await exportCaptureToProFrame(payload.captureId, payload.region || '', 'vm', borrow);
    if (frame.kind === 'shm') payload.sourceShm = frame.shmName;
    else payload.sourceImage = frame.base64;
    if (payload.region) payload.region = '';
    delete payload.captureId;
  }
  return callWithSource('vertical_motion_probe', payload, 15000, customPath);
}

function modelStamp(status, modelDir) {
  return [status?.modelDir || modelDir, status?.recPath, status?.detPath, status?.dictPath, status?.clsPath]
    .map(p => {
      if (!p) return '-';
      const stat = fs.statSync(p, { throwIfNoEntry: false });
      return stat ? stat.mtimeMs + '/' + stat.size : 'missing';
    }).join('|');
}

async function ocrOnnxStatus(modelDir = '', { customPath = '', force = false } = {}) {
  const exe = resolveProExePath(customPath);
  if (!exe) {
    return { ok: false, ready: false, available: false, engine: 'onnx-ocr', reason: 'visionpro_unavailable' };
  }
  const exeMtime = getExeMtime(exe);
  const cacheKey = `${String(modelDir || '')}|${exe}`;
  const cached = proOcrStatusCache.get(cacheKey);
  try {
    if (!force && cached && cached.mtime === exeMtime && cached.stamp === modelStamp(cached.status, modelDir)) {
      return { available: true, ...cached.status, idle_released: !isProRunning() && proIdleReleased };
    }
    const res = await callPro('ocr_onnx_status', { modelDir: String(modelDir || '') }, 10000, customPath);
    if (proOcrStatusCache.size >= 32) proOcrStatusCache.delete(proOcrStatusCache.keys().next().value);
    proOcrStatusCache.set(cacheKey, { status: res, mtime: exeMtime, stamp: modelStamp(res, modelDir) });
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
  forceKillPro,
  trimProMemory,
  setIdleTimeoutMs,
  releaseIdleNow,
  getStatus,
  registerImage,
  matchTemplate: frameConsumer(matchTemplate),
  matchTemplates: frameConsumer(matchTemplates),
  visionPipeline: frameConsumer(visionPipeline),
  hsvBlobAnalyze: frameConsumer(hsvBlobAnalyze),
  featureMatch: frameConsumer(featureMatch),
  detectOnnx: frameConsumer(detectOnnx),
  buildPyramid,
  forwardProbe: frameConsumer(forwardProbe),
  forwardProbeReset,
  estimateGroundHeight: frameConsumer(estimateGroundHeight),
  verticalMotionProbe: frameConsumer(verticalMotionProbe),
  ocrOnnxStatus,
  ocrOnnx,
  exportCaptureToProFrame,
};
