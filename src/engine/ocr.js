'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { windowsPowerShellEnv } = require('../shared/program-environment');
const visionBackend = require('./vision-backend');
const { terminateChildProcess } = require('./process-exit');

const VALID_OCR_PROFILES = Object.freeze(['auto', 'fast', 'accurate', 'vlm']);
const DEFAULT_VLM_OCR_PROMPT = 'Extract all visible UI text, labels, numbers, and button captions in reading order. Return one text line per line without extra commentary or markdown fences.';

const { isStopError } = require('./primitives');

function normalizeOcrProfile(raw, { strict = false } = {}) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'inherit' || s === 'default') return 'auto';
  if (VALID_OCR_PROFILES.includes(s)) return s;
  if (strict) {
    throw new Error(`无效的 OCR 档位 profile="${raw}"，仅支持：${VALID_OCR_PROFILES.join(' / ')}`);
  }
  return 'auto';
}

function resolveNativeOcrRoot() {
  if (process.env.MEO_NATIVE_DIR) {
    return path.join(process.env.MEO_NATIVE_DIR, 'ocr-models');
  }
  if (process.resourcesPath) {
    const resDir = path.join(process.resourcesPath, 'native', 'ocr-models');
    if (fs.existsSync(resDir)) return resDir;
  }
  return path.resolve(__dirname, '../../native/ocr-models');
}

function resolveOcrProfileDir(profile = 'fast', { modelDir = '', accurateModelDir = '' } = {}) {
  const p = normalizeOcrProfile(profile);
  const root = resolveNativeOcrRoot();
  if (p === 'accurate') {
    const explicit = String(accurateModelDir || '').trim();
    if (explicit) return path.resolve(explicit);
    const candidates = [
      path.join(root, 'accurate'),
      path.resolve(root, '../visionpro/ocr-models/accurate'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
    return candidates[0];
  }
  const explicitFast = String(modelDir || '').trim();
  if (explicitFast) return path.resolve(explicitFast);
  const subFast = path.join(root, 'fast');
  return fs.existsSync(subFast) ? subFast : root;
}

function isVlmConfigured(vlm) {
  if (!vlm || typeof vlm !== 'object') return false;
  return Boolean(vlm.enabled && String(vlm.base_url || '').trim() && String(vlm.model || '').trim());
}

async function probeOnnxOcr(modelDir = '', visionProPath = '', force = false) {
  const s = await visionBackend.ocrOnnxStatus(modelDir, { customPath: visionProPath, force });
  // Older Pro binaries used 'ready' for recognition-only models.
  const singleLineReady = Boolean(s.ok && (s.singleLineReady ?? s.ready));
  return { ...s, singleLineReady, ready: singleLineReady && Boolean(s.hasDet) };
}

function canRecognize(status, singleLine) {
  return Boolean(status?.ready || (singleLine && status?.singleLineReady));
}

async function getOcrStatus({
  backend = 'auto',
  modelDir = '',
  accurateModelDir = '',
  visionProPath = '',
  vlm = null,
  force = false,
} = {}) {
  const mode = ['auto', 'onnx', 'winrt'].includes(String(backend || '').toLowerCase())
    ? String(backend).toLowerCase()
    : 'auto';
  const winrtReady = ocrAvailable();
  const fastDir = resolveOcrProfileDir('fast', { modelDir, accurateModelDir });
  const accDir = resolveOcrProfileDir('accurate', { modelDir, accurateModelDir });
  const [onnxFast, onnxAccurate] = await Promise.all([
    probeOnnxOcr(fastDir, visionProPath, force),
    probeOnnxOcr(accDir, visionProPath, force),
  ]);
  let effective = 'winrt';
  if (mode === 'onnx') {
    effective = onnxFast.ready ? 'onnx' : 'unavailable';
  } else if (mode === 'auto') {
    effective = onnxFast.ready ? 'onnx' : (winrtReady ? 'winrt' : 'unavailable');
  } else {
    effective = winrtReady ? 'winrt' : 'unavailable';
  }
  const vlmReady = isVlmConfigured(vlm);
  return {
    ok: effective !== 'unavailable',
    mode,
    effective_backend: effective,
    engine: effective === 'onnx'
      ? '本地 ONNX OCR（PP-OCR / VisionPro）'
      : (effective === 'winrt' ? 'Windows WinRT 本地 OCR（中英文）' : 'OCR 不可用'),
    onnx: onnxFast,
    winrt: {
      ready: winrtReady,
      engine: 'Windows.Media.Ocr (WinRT)',
    },
    profiles: {
      fast: {
        ready: Boolean(onnxFast.ready),
        singleLineReady: Boolean(onnxFast.singleLineReady),
        hasDet: Boolean(onnxFast.hasDet),
        error: onnxFast.error || onnxFast.reason || '',
        engine: onnxFast.ready ? 'onnx' : (winrtReady ? 'winrt' : 'unavailable'),
        modelDir: onnxFast.modelDir || fastDir || resolveNativeOcrRoot(),
        missing: onnxFast.missing || [],
      },
      accurate: {
        ready: Boolean(onnxAccurate.ready),
        singleLineReady: Boolean(onnxAccurate.singleLineReady),
        hasDet: Boolean(onnxAccurate.hasDet),
        error: onnxAccurate.error || onnxAccurate.reason || '',
        engine: onnxAccurate.ready ? 'onnx' : 'unavailable',
        modelDir: onnxAccurate.modelDir || accDir,
        missing: onnxAccurate.missing || [],
      },
      vlm: {
        ready: vlmReady,
        enabled: Boolean(vlm?.enabled),
        base_url: String(vlm?.base_url || ''),
        model: String(vlm?.model || ''),
      },
    },
  };
}

function resolveNodeFile(name) {
  if (process.env.MEO_NATIVE_DIR) {
    const envPath = path.join(process.env.MEO_NATIVE_DIR, name);
    if (fs.existsSync(envPath)) return envPath;
  }
  const local = path.join(__dirname, name);
  if (fs.existsSync(local)) return local;
  return path.join(__dirname, '../../native', name);
}
const OCR_SCRIPT = resolveNodeFile('ocr.ps1');
const OCR_SERVER_SCRIPT = resolveNodeFile('ocr-server.ps1');

let serverProc = null;
let serverSeq = 0;
let shuttingDown = false;
let shutdownEpoch = 0;
const serverPending = new Map();
const legacyProcs = new Set();
const terminatingOcrProcs = new Set();

function resolvePendingForProc(proc, payload) {
  for (const [id, item] of serverPending.entries()) {
    if (!proc || item.proc === proc) {
      serverPending.delete(id);
      clearTimeout(item.timer);
      item.resolve(payload);
    }
  }
}

function ensureServer() {
  if (shuttingDown) {
    throw new Error('OCR 服务正在关闭');
  }
  if (serverProc && !serverProc.killed) return serverProc;
  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OCR_SERVER_SCRIPT],
    { env: windowsPowerShellEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  serverProc = proc;
  let procBuffer = '';
  proc.stdin.on('error', () => {});
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    if (serverProc !== proc) return;
    procBuffer += chunk;
    let idx;
    while ((idx = procBuffer.indexOf('\n')) >= 0) {
      const line = procBuffer.slice(0, idx).trim();
      procBuffer = procBuffer.slice(idx + 1);
      if (!line || !line.startsWith('{')) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const item = serverPending.get(msg.id);
      if (!item || item.proc !== proc) continue;
      serverPending.delete(msg.id);
      clearTimeout(item.timer);
      item.resolve(msg);
    }
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    const t = String(chunk).trim();
    if (t) process.stderr.write(`[ocr-server] ${t}\n`);
  });
  proc.on('error', (err) => {
    resolvePendingForProc(proc, { ok: false, error: `OCR 启动失败: ${err.message}` });
    if (serverProc === proc) serverProc = null;
  });
  proc.on('exit', () => {
    resolvePendingForProc(proc, { ok: false, error: 'OCR 常驻进程已退出' });
    if (serverProc === proc) serverProc = null;
  });
  return proc;
}

function callServer(payload, timeoutMs = 20000) {
  if (shuttingDown) {
    return Promise.resolve({ ok: false, shutdown: true, error: 'OCR 服务正在关闭' });
  }
  return new Promise((resolve) => {
    let proc;
    try { proc = ensureServer(); } catch (e) {
      resolve({ ok: false, ...(shuttingDown ? { shutdown: true } : {}), error: e.message });
      return;
    }
    const id = ++serverSeq;
    const timer = setTimeout(() => {
      if (serverPending.has(id)) {
        serverPending.delete(id);
        resolve({ ok: false, error: 'OCR 识别超时' });
      }
    }, timeoutMs);
    serverPending.set(id, { resolve, timer, proc });
    try {
      proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`);
    } catch (e) {
      clearTimeout(timer);
      serverPending.delete(id);
      resolve({ ok: false, error: e.message });
    }
  });
}

async function shutdown() {
  shuttingDown = true;
  shutdownEpoch += 1;
  const ref = serverProc;
  serverProc = null;
  resolvePendingForProc(null, { ok: false, shutdown: true, error: 'OCR 常驻进程已关闭' });
  const legacyList = Array.from(legacyProcs);
  legacyProcs.clear();
  try {
    const kills = [];
    if (ref) {
      terminatingOcrProcs.add(ref);
      kills.push(terminateChildProcess(ref, {
        graceMs: 500,
        forceTimeoutMs: 1200,
        sendShutdown: () => {
          if (ref.stdin && ref.stdin.writable) {
            ref.stdin.write(`${JSON.stringify({ id: ++serverSeq, method: 'shutdown' })}\n`);
          }
        },
      }).then((res) => {
        if (res?.exited !== false) terminatingOcrProcs.delete(ref);
        return res;
      }));
    }
    for (const lp of legacyList) {
      terminatingOcrProcs.add(lp);
      kills.push(terminateChildProcess(lp, { graceMs: 100, forceTimeoutMs: 1000 }).then((res) => {
        if (res?.exited !== false) terminatingOcrProcs.delete(lp);
        return res;
      }));
    }
    if (kills.length === 0) return { exited: true, forced: false, treeKilled: false };
    const results = await Promise.all(kills);
    const allExited = results.every((r) => r?.exited !== false);
    const anyForced = results.some((r) => Boolean(r?.forced));
    const anyTreeKilled = results.some((r) => Boolean(r?.treeKilled));
    return { exited: allExited, forced: anyForced, treeKilled: anyTreeKilled };
  } finally {
    shuttingDown = false;
  }
}

async function forceKillAll() {
  const targets = new Set(terminatingOcrProcs);
  if (serverProc) { targets.add(serverProc); serverProc = null; }
  for (const lp of legacyProcs) targets.add(lp);
  legacyProcs.clear();
  if (targets.size === 0) return { exited: true, forced: false, treeKilled: false };
  const results = await Promise.all(Array.from(targets).map((p) =>
    terminateChildProcess(p, { graceMs: 50, forceTimeoutMs: 900 }).then((res) => {
      if (res?.exited !== false) terminatingOcrProcs.delete(p);
      return res;
    })));
  return {
    exited: results.every((r) => r?.exited !== false),
    forced: results.some((r) => Boolean(r?.forced)),
    treeKilled: results.some((r) => Boolean(r?.treeKilled)),
  };
}

function normalizeText(value) {
  let s = String(value || '').replace(/\u3000/g, ' ');
  // Windows OCR 会在每个汉字之间插空格；中文关键词匹配前先去掉汉字之间的空白。
  for (let i = 0; i < 4; i += 1) {
    s = s.replace(/([\u3400-\u4dbf\u4e00-\u9fff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff])/g, '$1');
  }
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

function formatLines(rawLines, offsetX = 0, offsetY = 0, scale = 1, pad = 0) {
  const s = scale > 0 ? scale : 1;
  const p = Number(pad) || 0;
  const ox = Number(offsetX) || 0;
  const oy = Number(offsetY) || 0;
  const list = Array.isArray(rawLines) ? rawLines : (rawLines ? [rawLines] : []);
  const lines = list.map((ln) => {
    const left = Math.round(((Number(ln.left) || 0) - p) / s) + ox;
    const top = Math.round(((Number(ln.top) || 0) - p) / s) + oy;
    const right = Math.round(((Number(ln.left) + Number(ln.width) - p)) / s) + ox;
    const bottom = Math.round(((Number(ln.top) + Number(ln.height) - p)) / s) + oy;
    const width = Math.max(1, right - left);
    const height = Math.max(1, bottom - top);
    return {
      text: normalizeText(ln.text),
      raw: String(ln.text || ''),
      score: typeof ln.score === 'number' ? ln.score : 1,
      x: left + Math.trunc(width / 2),
      y: top + Math.trunc(height / 2),
      left,
      top,
      width,
      height,
    };
  }).filter((ln) => ln.text);
  lines.sort((a, b) => (a.top - b.top) || (a.left - b.left));
  return lines;
}

async function ocrVlmFile(filePath, vlmCfg, opts = {}) {
  const cfg = vlmCfg && typeof vlmCfg === 'object' ? vlmCfg : {};
  if (!isVlmConfigured(cfg)) {
    return {
      ok: false,
      error: 'VLM 视觉大模型 OCR 未启用或未配置 base_url/model（请在设置 -> ocr_vlm 中启用并填入本地 Ollama/LM Studio 或 OpenAI 兼容端点）',
      backend: 'vlm',
      requested_profile: 'vlm',
      actual_profile: 'unavailable',
    };
  }
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, error: '当前运行环境不支持 fetch，无法调用 VLM OCR 端点', backend: 'vlm', requested_profile: 'vlm', actual_profile: 'unavailable' };
  }
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
  const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
  const baseUrl = String(cfg.base_url || '').trim().replace(/\/+$/, '');
  const endpoint = /\/chat\/completions$/i.test(baseUrl) ? baseUrl : `${baseUrl}/chat/completions`;
  const prompt = String(opts.prompt || cfg.prompt || DEFAULT_VLM_OCR_PROMPT).trim();
  const timeoutMs = Math.max(2000, Math.min(180000, Number(opts.timeoutMs || cfg.timeout_ms || 30000)));
  const maxTokens = Math.max(64, Math.min(8192, Math.trunc(Number(opts.maxTokens || cfg.max_tokens || 1024))));
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.api_key) headers.Authorization = `Bearer ${String(cfg.api_key).trim()}`;

  const startedAt = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers,
      signal: ctrl.signal,
      body: JSON.stringify({
        model: String(cfg.model).trim(),
        temperature: 0,
        max_tokens: maxTokens,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          },
        ],
      }),
    });
    if (!res.ok) {
      const bodyTxt = await res.text().catch(() => '');
      return {
        ok: false,
        error: `VLM OCR 请求失败（HTTP ${res.status}）：${bodyTxt.slice(0, 240)}`,
        backend: 'vlm',
        requested_profile: 'vlm',
        actual_profile: 'unavailable',
      };
    }
    const json = await res.json();
    const rawContent = json?.choices?.[0]?.message?.content;
    const text = Array.isArray(rawContent)
      ? rawContent.map((p) => (typeof p === 'string' ? p : (p?.text || ''))).join('\n')
      : String(rawContent || '');
    const cleaned = text.replace(/^```[\w-]*\r?\n?/g, '').replace(/\r?\n?```$/g, '').trim();
    const rawLines = cleaned.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const ox = Number(opts.offsetX) || 0;
    const oy = Number(opts.offsetY) || 0;
    const lines = rawLines.map((lineText, idx) => ({
      text: lineText,
      score: 1,
      x: ox,
      y: oy + idx * 20,
      left: ox,
      top: oy + idx * 20,
      width: 0,
      height: 0,
    }));
    return {
      ok: true,
      lines,
      vlm_text: cleaned,
      lang: 'vlm',
      model: String(cfg.model).trim(),
      backend: 'vlm',
      requested_profile: 'vlm',
      actual_profile: 'vlm',
      elapsed_ms: Date.now() - startedAt,
    };
  } catch (e) {
    return {
      ok: false,
      error: `VLM OCR 调用异常（${e?.name === 'AbortError' ? `${timeoutMs}ms 超时` : (e?.message || String(e))}）`,
      backend: 'vlm',
      requested_profile: 'vlm',
      actual_profile: 'unavailable',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function ocrShm(shmName, opts = {}) {
  const {
    offsetX = 0,
    offsetY = 0,
    scale = 1,
    pad = 0,
    lang = '',
    backend = 'auto',
    profile = 'auto',
    strictProfile = false,
    modelDir = '',
    accurateModelDir = '',
    visionProPath = '',
    preprocess = '',
    invert = false,
    contrast = 0,
    singleLine = false,
  } = opts || {};
  const mode = ['auto', 'onnx', 'winrt'].includes(String(backend || '').toLowerCase())
    ? String(backend).toLowerCase()
    : 'auto';
  if (mode === 'winrt') return { ok: false, skipped: true, reason: 'winrt_mode' };
  let reqProfile;
  try {
    reqProfile = normalizeOcrProfile(profile, { strict: true });
  } catch (e) {
    return { ok: false, error: e.message, requested_profile: String(profile || ''), actual_profile: 'unavailable' };
  }
  if (reqProfile === 'vlm') return { ok: false, skipped: true, reason: 'vlm_profile' };

  const effScale = Number(scale) > 1 ? Number(scale) : 1;
  const effPad = Math.max(0, Math.trunc(Number(pad) || 0));
  const rpcBase = {
    shmName: String(shmName || ''),
    scale: effScale,
    pad: effPad,
    preprocess: String(preprocess || ''),
    invert: Boolean(invert),
    contrast: Number(contrast) || 0,
    singleLine: Boolean(singleLine),
  };

  const startEpoch = shutdownEpoch;
  if (shuttingDown) {
    return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
  }

  let fallbackReason = '';
  if (reqProfile === 'accurate') {
    const accDir = resolveOcrProfileDir('accurate', { modelDir, accurateModelDir });
    const accSt = accDir && fs.existsSync(accDir) ? await probeOnnxOcr(accDir, visionProPath, false) : null;
    if (shuttingDown || shutdownEpoch !== startEpoch) {
      return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
    }
    if (canRecognize(accSt, singleLine)) {
      const onnxRes = await visionBackend.ocrOnnx({ ...rpcBase, modelDir: accDir }, { customPath: visionProPath });
      if (onnxRes && onnxRes.ok) {
        return {
          ok: true,
          lines: formatLines(onnxRes.lines, offsetX, offsetY, effScale, effPad),
          lang: lang || 'zh-en',
          width: onnxRes.width || 0,
          height: onnxRes.height || 0,
          backend: 'onnx',
          provider: onnxRes.provider || 'CPU',
          shmUsed: Boolean(onnxRes.shmUsed),
          requested_profile: 'accurate',
          actual_profile: 'accurate',
          elapsed_ms: onnxRes.elapsedMs || 0,
        };
      }
      fallbackReason = onnxRes?.error || 'accurate SHM ONNX OCR 执行失败';
    } else {
      fallbackReason = `高精度档位模型未就绪（目录：${accDir}）`;
    }
    if (strictProfile) {
      return { ok: false, error: fallbackReason, backend: 'onnx', requested_profile: 'accurate', actual_profile: 'unavailable' };
    }
  }

  if (shuttingDown || shutdownEpoch !== startEpoch) {
    return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
  }
  const fastDir = resolveOcrProfileDir('fast', { modelDir, accurateModelDir });
  const fastSt = await probeOnnxOcr(fastDir, visionProPath, false);
  if (shuttingDown || shutdownEpoch !== startEpoch) {
    return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
  }
  if (canRecognize(fastSt, singleLine)) {
    const onnxRes = await visionBackend.ocrOnnx({ ...rpcBase, modelDir: fastDir || '' }, { customPath: visionProPath });
    if (onnxRes && onnxRes.ok) {
      return {
        ok: true,
        lines: formatLines(onnxRes.lines, offsetX, offsetY, effScale, effPad),
        lang: lang || 'zh-en',
        width: onnxRes.width || 0,
        height: onnxRes.height || 0,
        backend: 'onnx',
        provider: onnxRes.provider || 'CPU',
        shmUsed: Boolean(onnxRes.shmUsed),
        requested_profile: reqProfile,
        actual_profile: 'fast',
        ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
        elapsed_ms: onnxRes.elapsedMs || 0,
      };
    }
    return { ok: false, error: onnxRes?.error || 'SHM ONNX OCR 识别失败', backend: 'onnx', requested_profile: reqProfile, actual_profile: 'unavailable' };
  }
  return { ok: false, skipped: true, reason: 'onnx_not_ready', fallback_reason: fallbackReason };
}

async function ocrFile(filePath, opts = {}) {
  const {
    offsetX = 0,
    offsetY = 0,
    scale = 1,
    pad = 0,
    lang = '',
    keepFile = true,
    backend = 'auto',
    profile = 'auto',
    strictProfile = false,
    modelDir = '',
    accurateModelDir = '',
    visionProPath = '',
    vlm = null,
    prompt = '',
    fetchFn = null,
    singleLine = false,
  } = opts || {};
  const absPath = path.resolve(String(filePath || ''));
  const mode = ['auto', 'onnx', 'winrt'].includes(String(backend || '').toLowerCase())
    ? String(backend).toLowerCase()
    : 'auto';
  let reqProfile;
  try {
    reqProfile = normalizeOcrProfile(profile, { strict: true });
  } catch (e) {
    if (!keepFile && filePath) { try { fs.unlinkSync(filePath); } catch { /* ignore */ } }
    return { ok: false, error: e.message, requested_profile: String(profile || ''), actual_profile: 'unavailable' };
  }

  const startEpoch = shutdownEpoch;
  if (shuttingDown) {
    if (!keepFile && filePath) { try { fs.unlinkSync(filePath); } catch { /* ignore */ } }
    return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
  }

  let fallbackReason = '';
  try {
    // Tier 3: VLM multimodal semantic OCR (explicitly requested, Fail-Loud if unconfigured/failed)
    if (reqProfile === 'vlm') {
      return await ocrVlmFile(absPath, vlm, { offsetX, offsetY, scale, pad, prompt, fetchFn });
    }

    // Tier 2: High-accuracy local ONNX OCR (e.g. PP-OCRv5 server/accurate)
    if (reqProfile === 'accurate') {
      const accDir = resolveOcrProfileDir('accurate', { modelDir, accurateModelDir });
      const accSt = accDir && fs.existsSync(accDir) ? await probeOnnxOcr(accDir, visionProPath, false) : null;
      if (shuttingDown || shutdownEpoch !== startEpoch) {
        return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
      }
      if (canRecognize(accSt, singleLine)) {
        try {
          const onnxRes = await visionBackend.ocrOnnx({
            path: absPath,
            modelDir: accDir,
            singleLine: Boolean(singleLine),
          }, { customPath: visionProPath });
          if (onnxRes && onnxRes.ok) {
            const lines = formatLines(onnxRes.lines, offsetX, offsetY, scale, pad);
            return {
              ok: true,
              lines,
              lang: lang || 'zh-en',
              width: onnxRes.width || 0,
              height: onnxRes.height || 0,
              backend: 'onnx',
              requested_profile: 'accurate',
              actual_profile: 'accurate',
              elapsed_ms: onnxRes.elapsedMs || 0,
            };
          }
          fallbackReason = onnxRes?.error || 'accurate ONNX OCR 执行失败';
        } catch (e) {
          if (isStopError(e)) throw e;
          fallbackReason = e?.message || 'accurate ONNX OCR 异常';
        }
      } else {
        fallbackReason = `高精度档位模型未就绪（目录：${accDir}）`;
      }
      if (strictProfile) {
        return {
          ok: false,
          error: fallbackReason,
          backend: 'onnx',
          requested_profile: 'accurate',
          actual_profile: 'unavailable',
        };
      }
      // Transparently fall through to fast ONNX -> WinRT with explicit fallback_reason
    }

    // Tier 1: Fast local ONNX OCR (default PP-OCRv4 mobile)
    if (shuttingDown || shutdownEpoch !== startEpoch) {
      return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
    }
    if (mode === 'onnx' || mode === 'auto') {
      const fastDir = resolveOcrProfileDir('fast', { modelDir, accurateModelDir });
      const onnxSt = await probeOnnxOcr(fastDir, visionProPath, false);
      if (shuttingDown || shutdownEpoch !== startEpoch) {
        return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
      }
      if (canRecognize(onnxSt, singleLine)) {
        try {
          const onnxRes = await visionBackend.ocrOnnx({
            path: absPath,
            modelDir: fastDir || '',
            singleLine: Boolean(singleLine),
          }, { customPath: visionProPath });
          if (onnxRes && onnxRes.ok) {
            const lines = formatLines(onnxRes.lines, offsetX, offsetY, scale, pad);
            return {
              ok: true,
              lines,
              lang: lang || 'zh-en',
              width: onnxRes.width || 0,
              height: onnxRes.height || 0,
              backend: 'onnx',
              requested_profile: reqProfile,
              actual_profile: 'fast',
              ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
              elapsed_ms: onnxRes.elapsedMs || 0,
            };
          }
          if (mode === 'onnx' || (reqProfile === 'fast' && strictProfile)) {
            return { ok: false, error: onnxRes?.error || 'ONNX OCR 识别失败', backend: 'onnx', requested_profile: reqProfile, actual_profile: 'unavailable' };
          }
          fallbackReason ||= onnxRes?.error || 'ONNX OCR 识别失败';
        } catch (e) {
          if (isStopError(e)) throw e;
          if (mode === 'onnx' || (reqProfile === 'fast' && strictProfile)) {
            return { ok: false, error: e?.message || 'ONNX OCR 识别失败', backend: 'onnx', requested_profile: reqProfile, actual_profile: 'unavailable' };
          }
          fallbackReason ||= e?.message || 'ONNX OCR 异常';
        }
      } else if (mode === 'onnx' || (reqProfile === 'fast' && strictProfile)) {
        const missing = Array.isArray(onnxSt?.missing) && onnxSt.missing.length
          ? `（缺少：${onnxSt.missing.join(', ')}；模型目录：${onnxSt.modelDir || 'native/ocr-models'}）`
          : '';
        return { ok: false, error: `本地 ONNX OCR 模型未就绪${missing}`, backend: 'onnx', requested_profile: reqProfile, actual_profile: 'unavailable' };
      } else {
        fallbackReason ||= onnxSt?.error || ('本地 ONNX OCR 模型未就绪 ' + (onnxSt?.missing || []).join(', '));
      }
    }

    if (shuttingDown || shutdownEpoch !== startEpoch) {
      return { ok: false, shutdown: true, error: 'OCR 服务正在关闭', backend: 'unavailable', requested_profile: reqProfile, actual_profile: 'unavailable' };
    }
    const res = await callServer({ path: absPath, lang: lang || '' });
    if (!res || !res.ok) {
      const wasShutdown = Boolean(res?.shutdown || shuttingDown || shutdownEpoch !== startEpoch);
      return {
        ok: false,
        ...(wasShutdown ? { shutdown: true } : {}),
        error: res?.error || 'OCR 识别失败',
        backend: 'winrt',
        requested_profile: reqProfile,
        actual_profile: 'unavailable',
      };
    }
    const lines = formatLines(res.lines, offsetX, offsetY, scale, pad);
    return {
      ok: true,
      lines,
      lang: res.lang || '',
      width: res.width || 0,
      height: res.height || 0,
      backend: 'winrt',
      requested_profile: reqProfile,
      actual_profile: 'winrt',
      ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
    };
  } finally {
    if (!keepFile && filePath) {
      try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    }
  }
}

function ocrPngLegacy(pngBase64, region = '', lang = '') {
  if (shuttingDown) {
    return Promise.resolve({ ok: false, shutdown: true, error: 'OCR 服务正在关闭' });
  }
  return new Promise((resolve) => {
    const tmp = path.join(os.tmpdir(), `meo_ocr_${Date.now()}_${Math.random().toString(16).slice(2)}.png`);
    try { fs.writeFileSync(tmp, Buffer.from(String(pngBase64 || ''), 'base64')); }
    catch (e) { resolve({ ok: false, error: `写入临时图片失败：${e.message}` }); return; }
    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OCR_SCRIPT, '-Path', tmp];
    if (region) args.push('-Region', String(region));
    if (lang) args.push('-Lang', String(lang));
    const child = execFile('powershell.exe', args, { env: windowsPowerShellEnv(), windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      legacyProcs.delete(child);
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      const text = String(stdout || '').trim();
      const line = text.split(/\r?\n/).filter((x) => x.trim().startsWith('{')).pop();
      if (!line) {
        resolve({ ok: false, error: (stderr || err?.message || 'OCR 没有返回结果').slice(0, 500) });
        return;
      }
      try {
        const data = JSON.parse(line);
        if (!data.ok) { resolve({ ok: false, error: data.error || 'OCR 失败' }); return; }
        const lines = formatLines(data.lines, 0, 0, 1, 0);
        resolve({ ok: true, lines, lang: data.lang, width: data.width, height: data.height });
      } catch (e) {
        resolve({ ok: false, error: `OCR 返回无法解析：${e.message}` });
      }
    });
    if (child) legacyProcs.add(child);
  });
}

async function ocrPng(pngBase64, region = '', lang = '', extraOpts = null) {
  const startEpoch = shutdownEpoch;
  if (shuttingDown) {
    return { ok: false, shutdown: true, error: 'OCR 服务正在关闭' };
  }
  if (!region) {
    const tmp = path.join(os.tmpdir(), `meo_ocr_${Date.now()}_${Math.random().toString(16).slice(2)}.png`);
    try {
      fs.writeFileSync(tmp, Buffer.from(String(pngBase64 || ''), 'base64'));
    } catch (e) {
      return { ok: false, error: `写入临时图片失败：${e.message}` };
    }
    const fast = await ocrFile(tmp, { lang, keepFile: false, ...(extraOpts || {}) });
    if (fast.ok || fast.shutdown || shuttingDown || shutdownEpoch !== startEpoch) {
      return fast.ok ? fast : { ...fast, ...(shuttingDown || shutdownEpoch !== startEpoch ? { shutdown: true } : {}) };
    }
  }
  if (shuttingDown || shutdownEpoch !== startEpoch) {
    return { ok: false, shutdown: true, error: 'OCR 服务正在关闭' };
  }
  return ocrPngLegacy(pngBase64, region, lang);
}

function stripWhitespace(value) {
  return String(value || '').replace(/\s+/g, '');
}

function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    cur[0] = i;
    const sc = s.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev; prev = cur; cur = tmp;
  }
  return prev[n];
}

// Best sliding-window similarity (0..1) of needle inside haystack (default whitespace-normalized)
function fuzzySubstringSimilarity(haystack, needle, opts = {}) {
  const normWs = opts?.normalizeWhitespace !== false;
  const h = (normWs ? stripWhitespace(haystack) : String(haystack || '')).toLowerCase();
  const q = (normWs ? stripWhitespace(needle) : String(needle || '')).toLowerCase();
  if (!q) return 1;
  if (!h) return 0;
  if (h.includes(q)) return 1;
  const qLen = q.length;
  if (h.length <= qLen) {
    return Math.max(0, 1 - levenshtein(h, q) / Math.max(qLen, h.length));
  }
  let best = 0;
  const minW = Math.max(1, qLen - 1);
  const maxW = Math.min(h.length, qLen + 1);
  for (let w = minW; w <= maxW; w += 1) {
    for (let i = 0; i <= h.length - w; i += 1) {
      const sub = h.slice(i, i + w);
      const d = levenshtein(sub, q);
      const sim = 1 - d / Math.max(qLen, w);
      if (sim > best) {
        best = sim;
        if (best >= 0.999) return 1;
      }
    }
  }
  return best;
}

function parseRegionRect(regionStr) {
  const parts = String(regionStr || '').split(',').map((v) => Number(v.trim()));
  if (parts.length !== 4 || parts.some((v) => !Number.isFinite(v))) return null;
  const [x, y, w, h] = parts;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h, x1: x, y1: y, x2: x + w, y2: y + h };
}

function sliceLinesByRegions(lines, regions = {}, margin = 4) {
  const arr = Array.isArray(lines) ? lines : [];
  const entries = Array.isArray(regions)
    ? regions.map((r, idx) => [String(r?.id || `r${idx}`), r?.region || r])
    : Object.entries(regions || {});
  const out = {};
  for (const [id, regSpec] of entries) {
    const rect = typeof regSpec === 'string' ? parseRegionRect(regSpec) : (regSpec && typeof regSpec === 'object' ? regSpec : null);
    const matched = rect
      ? arr.filter((ln) => {
        const cx = Number(ln.x ?? ((Number(ln.left || 0) + Number(ln.width || 0) / 2)));
        const cy = Number(ln.y ?? ((Number(ln.top || 0) + Number(ln.height || 0) / 2)));
        return cx >= (rect.x - margin) && cx <= (rect.x + rect.w + margin)
          && cy >= (rect.y - margin) && cy <= (rect.y + rect.h + margin);
      })
      : [...arr];
    const textJoined = matched.map((l) => String(l.text || '')).join('\n');
    out[id] = {
      ok: true,
      lines: matched,
      text: textJoined,
      cleanText: stripWhitespace(textJoined),
    };
  }
  return out;
}

function findText(lines, query, mode = 'contains', caseSensitive = false, minScore = 0, extraOpts = {}) {
  const normalizeWs = extraOpts?.normalizeWhitespace !== false;
  const fuzzyThreshold = Math.max(0, Math.min(1, Number(extraOpts?.fuzzy || 0)));
  const qRaw = String(query || '').trim();
  const qNorm = normalizeWs ? stripWhitespace(qRaw) : qRaw;
  const matches = [];
  for (const ln of lines || []) {
    if ((ln.score ?? 1) < minScore) continue;
    const baseText = normalizeWs ? stripWhitespace(ln.text) : String(ln.text || '');
    const hay = caseSensitive ? baseText : baseText.toLowerCase();
    const needle = caseSensitive ? qNorm : qNorm.toLowerCase();
    let hit = false;
    let fuzzyScore = 1;
    if (!needle) hit = true;
    else if (mode === 'exact') hit = hay.trim() === needle.trim();
    else if (mode === 'regex') {
      try { hit = new RegExp(qRaw, caseSensitive ? '' : 'i').test(baseText); } catch { hit = false; }
    } else if (mode === 'starts') hit = hay.trim().startsWith(needle);
    else if (mode === 'ends') hit = hay.trim().endsWith(needle);
    else hit = hay.includes(needle);
    if (!hit && fuzzyThreshold > 0 && mode !== 'regex') {
      fuzzyScore = fuzzySubstringSimilarity(hay, needle);
      if (fuzzyScore >= fuzzyThreshold) hit = true;
    }
    if (hit) matches.push({ ...ln, fuzzyScore });
  }
  matches.sort((a, b) => ((b.fuzzyScore || 0) - (a.fuzzyScore || 0)) || ((b.score ?? 1) - (a.score ?? 1)) || (a.top - b.top));
  const best = matches[0] || null;
  return {
    found: !!best,
    count: matches.length,
    x: best ? best.x : 0,
    y: best ? best.y : 0,
    text: best ? best.text : '',
    score: best ? best.score : 0,
    fuzzyScore: best ? (best.fuzzyScore ?? 1) : 0,
    all: matches.slice(0, 30),
  };
}

function normalizeDigitConfusions(raw, opts = null) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const extended = Boolean(opts && opts.extended);
  if (extended) {
    return s.replace(/[0-9OoDdQqIl|!ZzSs$GTBb&g,./／\s]+/g, (tok) => {
      if (!/[0-9/／]/.test(tok) && !/^[OoDdQqIl|!ZzSs$GTBb&g,.\s]{1,8}$/.test(tok)) return tok;
      return tok
        .replace(/[OoDdQq]/g, '0')
        .replace(/[Il|!]/g, '1')
        .replace(/[Zz]/g, '2')
        .replace(/[Ss$]/g, '5')
        .replace(/G/g, '6')
        .replace(/T/g, '7')
        .replace(/[Bb&g]/g, '8');
    });
  }
  return s.replace(/[0-9OoDdIl|SsBb,./／\s]+/g, (tok) => {
    if (!/[0-9/／]/.test(tok) && !/^[OoDdIl|SsBb,.\s]{1,8}$/.test(tok)) return tok;
    return tok
      .replace(/[OoDd]/g, '0')
      .replace(/[Il|]/g, '1')
      .replace(/[Ss]/g, '5')
      .replace(/[Bb]/g, '8');
  });
}

function matchFuzzyNumber(rawNum, expectedNum) {
  if (rawNum === null || rawNum === undefined || expectedNum === null || expectedNum === undefined) return false;
  const rn = Number(rawNum);
  const en = Number(expectedNum);
  if (!Number.isFinite(rn) || !Number.isFinite(en)) return false;
  if (rn === en) return true;
  if (Math.abs(en) < 10) return false;
  const rs = String(Math.round(Math.abs(rn)));
  const es = String(Math.round(Math.abs(en)));
  if (rs.length >= 2 && es.includes(rs)) return true;
  if (rs.length === es.length) {
    let diff = 0;
    for (let i = 0; i < rs.length; i += 1) {
      if (rs[i] !== es[i]) diff += 1;
    }
    if (diff <= 1) return true;
  }
  return false;
}

function defaultPadForRegion(regionStr) {
  const rect = parseRegionRect(regionStr);
  if (!rect) return 0;
  return (rect.w <= 160 && rect.h <= 60) ? 16 : 0;
}

function extractNumber(lines, opts = {}) {
  const pattern = String(opts?.pattern || '[\\d,]+').trim() || '[\\d,]+';
  const hasMin = opts?.minValue !== '' && opts?.minValue !== null && opts?.minValue !== undefined && Number.isFinite(Number(opts.minValue));
  const hasMax = opts?.maxValue !== '' && opts?.maxValue !== null && opts?.maxValue !== undefined && Number.isFinite(Number(opts.maxValue));
  const hasExpected = opts?.expected !== '' && opts?.expected !== null && opts?.expected !== undefined && Number.isFinite(Number(opts.expected));
  const hasMaxDelta = opts?.maxDelta !== '' && opts?.maxDelta !== null && opts?.maxDelta !== undefined && Number.isFinite(Number(opts.maxDelta)) && Number(opts.maxDelta) > 0;
  let minVal = hasMin ? Number(opts.minValue) : -Infinity;
  let maxVal = hasMax ? Number(opts.maxValue) : Infinity;
  if (hasExpected && hasMaxDelta) {
    const exp = Number(opts.expected);
    const md = Number(opts.maxDelta);
    minVal = Math.max(minVal, exp - md);
    maxVal = Math.min(maxVal, exp + md);
  }
  const ignoreLeadingZeroIcon = opts?.ignoreLeadingZeroIcon !== false;
  const minX = Number.isFinite(Number(opts?.minX)) ? Number(opts.minX) : -Infinity;
  const preferLast = Boolean(opts?.preferLast);
  const preferLongest = Boolean(opts?.preferLongest);

  let re;
  try { re = new RegExp(pattern, 'g'); } catch { re = /[\d,]+/g; }

  const filteredLines = (lines || []).filter((ln) => Number(ln?.x ?? 0) >= minX);
  const rawJoined = filteredLines.map((l) => l.text).join(' ').trim();

  // Collect ordered numeric candidates; if a round icon on the left is misread as a lone "0"
  // followed by a real number (e.g., "0 27" or line[0]="0", line[1]="27"), skip the icon "0".
  const parsedMatches = [];
  const allCandidates = [];
  const seenAll = new Set();
  const collectFrom = (str, sourceLine = null) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      const matched = m[0].replace(/^,+|,+$/g, '');
      const cleaned = matched.replace(/[,\s]+/g, '');
      if (!cleaned || !/^-?\d+(?:\.\d+)?$/.test(cleaned)) continue;
      const val = Number(cleaned);
      if (!Number.isFinite(val)) continue;
      if (!seenAll.has(val)) {
        seenAll.add(val);
        allCandidates.push(val);
      }
      if (val < minVal || val > maxVal) continue;
      parsedMatches.push({ value: val, text: matched, isBareZero: cleaned === '0', x: Number(sourceLine?.x ?? 0) });
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  };

  for (const ln of filteredLines) {
    const t = String(ln.text || '').trim();
    if (!t) continue;
    const collapsed = t.replace(/([\d,])\s+(?=[\d,])/g, '$1');
    if (/^[0-9OoDdQqIl|!ZzSs$GTBb&g,.\s]+$/.test(t)) {
      collectFrom(normalizeDigitConfusions(t, { extended: true }).replace(/\s+/g, ''), ln);
      collectFrom(normalizeDigitConfusions(t).replace(/\s+/g, ''), ln);
      collectFrom(collapsed, ln);
    } else {
      collectFrom(collapsed, ln);
      collectFrom(normalizeDigitConfusions(t).replace(/\s+/g, ''), ln);
    }
  }
  if (parsedMatches.length === 0 && rawJoined) {
    const collapsedJoined = rawJoined.replace(/([\d,])\s+(?=[\d,])/g, '$1');
    collectFrom(collapsedJoined, null);
    collectFrom(normalizeDigitConfusions(rawJoined).replace(/\s+/g, ''), null);
    collectFrom(normalizeDigitConfusions(rawJoined, { extended: true }).replace(/\s+/g, ''), null);
  }

  if (parsedMatches.length > 0) {
    let pool = parsedMatches;
    if (ignoreLeadingZeroIcon && pool.length >= 2) {
      const nonZero = pool.filter((m) => !m.isBareZero);
      if (nonZero.length > 0) pool = nonZero;
    }
    let chosen = null;
    if (preferLongest) {
      const sorted = [...pool].sort((a, b) => String(Math.abs(b.value)).length - String(Math.abs(a.value)).length);
      chosen = sorted[0];
    } else {
      chosen = preferLast ? pool[pool.length - 1] : pool[0];
    }
    return {
      found: true,
      value: chosen.value,
      text: chosen.text,
      rawText: rawJoined,
      candidates: [...new Set(pool.map((m) => m.value))],
      allCandidates,
    };
  }
  return {
    found: false,
    value: 0,
    text: '',
    rawText: rawJoined,
    candidates: [],
    allCandidates,
  };
}

function extractRatio(lines, opts = {}) {
  const expectedDenom = Number(opts?.expectedDenom ?? opts?.expectedTotal ?? 0);
  const denomTolerance = Number.isFinite(Number(opts?.denomTolerance)) ? Number(opts.denomTolerance) : 0;
  const hasMinDenom = opts?.minDenom !== undefined || opts?.minTotal !== undefined;
  const hasMaxDenom = opts?.maxDenom !== undefined || opts?.maxTotal !== undefined;
  const minDenom = hasMinDenom ? Number(opts.minDenom ?? opts.minTotal) : -Infinity;
  const maxDenom = hasMaxDenom ? Number(opts.maxDenom ?? opts.maxTotal) : Infinity;
  const lineTexts = (lines || []).map((l) => String(l?.text || '').trim()).filter(Boolean);
  const rawJoined = lineTexts.join(' ').trim();
  const valid = [];
  const collectRatios = (txt) => {
    // GAP-89: Strip ASCII/fullwidth thousands commas ("0 / 1,200") and pixel-font intra-number spaces ("0 / 1 200")
    // while keeping separate lines isolated so "0/2" + "1795/2400" never fuse into "0/21795"!
    const norm = normalizeDigitConfusions(txt)
      .replace(/[,，]/g, '')
      .replace(/(\d)\s+(?=\d{3}(?!\d))/g, '$1')
      .replace(/\s*[/／]\s*/g, '/');
    const re = /(\d{1,7})\/(\d{1,7})/g;
    let m;
    while ((m = re.exec(norm)) !== null) {
      const numerator = Number(m[1]);
      const denominator = Number(m[2]);
      if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) continue;
      if (Number.isFinite(minDenom) && denominator < minDenom) continue;
      if (Number.isFinite(maxDenom) && denominator > maxDenom) continue;
      if (expectedDenom > 0 && Math.abs(denominator - expectedDenom) > denomTolerance) continue;
      valid.push({ numerator, denominator, digits: m[1].length + m[2].length });
    }
  };
  for (const lt of lineTexts) collectRatios(lt);
  if (valid.length === 0 && rawJoined) {
    collectRatios(rawJoined);
    if (valid.length === 0) collectRatios(stripWhitespace(rawJoined));
  }
  if (valid.length > 0) {
    // When multiple ratios appear in one ROI (e.g. a small icon artifact "0/1" next to "1795/2400"), prefer the most complete one
    valid.sort((a, b) => (b.digits - a.digits));
    const best = valid[0];
    return {
      found: true,
      numerator: best.numerator,
      denominator: best.denominator,
      current: best.numerator,
      total: best.denominator,
      ratio: best.numerator / best.denominator,
      text: `${best.numerator}/${best.denominator}`,
      raw: rawJoined,
      rawText: rawJoined,
    };
  }
  return {
    found: false,
    numerator: 0,
    denominator: expectedDenom || 0,
    current: 0,
    total: expectedDenom || 0,
    ratio: 0,
    text: '',
    raw: rawJoined,
    rawText: rawJoined,
  };
}

function extractRatiosByDenoms(lines, denoms = []) {
  const out = {};
  for (const d of (Array.isArray(denoms) ? denoms : [])) {
    const dn = Number(d);
    if (!Number.isFinite(dn) || dn <= 0) continue;
    out[dn] = extractRatio(lines, { expectedDenom: dn, denomTolerance: 0 });
  }
  return out;
}

function ocrAvailable() {
  return process.platform === 'win32';
}

module.exports = {
  VALID_OCR_PROFILES,
  normalizeOcrProfile,
  resolveOcrProfileDir,
  isVlmConfigured,
  ocrVlmFile,
  ocrShm,
  ocrPng,
  ocrFile,
  getOcrStatus,
  findText,
  extractNumber,
  matchFuzzyNumber,
  defaultPadForRegion,
  normalizeDigitConfusions,
  extractRatio,
  extractRatiosByDenoms,
  parseRegionRect,
  sliceLinesByRegions,
  fuzzySubstringSimilarity,
  stripWhitespace,
  normalizeText,
  ocrAvailable,
  isShuttingDown: () => shuttingDown,
  getShutdownEpoch: () => shutdownEpoch,
  shutdown,
  forceKillAll,
};
