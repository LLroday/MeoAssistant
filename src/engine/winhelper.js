'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { observeCapture, captureSource } = require('./capture-source');
const { terminateChildProcess } = require('./process-exit');
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const importProtocols = new WeakMap();
const importQueue = new WeakMap();

let latestCapture = null;
function captureStatus() {
  return latestCapture ? { observed_at_ms: latestCapture.observed_at_ms, ...captureSource(latestCapture) } : null;
}

let child = null;
let buffer = '';
let seq = 0;
let restarts = 0;
let shuttingDown = false;
const terminatingProcs = new Set();
const pending = new Map();
const hotkeyListeners = new Set();
let lastHotkeyConfig = null;
let idleTrimTimer = null;
let dirtySinceTrim = false;
let lastActivityAt = 0;
let idleTrimMs = (() => {
  const raw = Number(process.env.MEO_WINHELPER_IDLE_TRIM_MS);
  if (Number.isFinite(raw) && raw >= 0) return Math.round(raw);
  return 60_000;
})();

const PASSIVE_METHODS = new Set(['ping', 'set_hotkeys', 'trim_memory', 'memory_stats', 'shutdown', 'get_key_states', 'cursor_pos']);

function clearIdleTrimTimer() {
  if (idleTrimTimer) {
    clearTimeout(idleTrimTimer);
    idleTrimTimer = null;
  }
}

function scheduleIdleTrim() {
  clearIdleTrimTimer();
  if (!dirtySinceTrim || !child || child.killed) return;
  if (!Number.isFinite(idleTrimMs) || idleTrimMs <= 0) return;
  idleTrimTimer = setTimeout(() => {
    idleTrimTimer = null;
    if (!dirtySinceTrim || !child || child.killed) return;
    if (pending.size > 0 || Date.now() - lastActivityAt < idleTrimMs) return scheduleIdleTrim();
    dirtySinceTrim = false;
    void call('trim_memory', {
      keepCaptures: 0,
      clearCaches: false,
      clearFftCache: true,
      releaseCaptureDevices: true,
      compactLoh: true,
      trimWorkingSet: true,
    }, 8000).catch(() => {});
  }, Math.max(20, idleTrimMs - (Date.now() - lastActivityAt)));
  idleTrimTimer.unref?.();
}

function setIdleTrimMs(ms) {
  const n = Number(ms);
  idleTrimMs = (Number.isFinite(n) && n >= 0) ? Math.round(n) : 60_000;
  if (dirtySinceTrim && pending.size === 0) scheduleIdleTrim();
  return idleTrimMs;
}

function exePath() {
  if (process.env.MEO_NATIVE_DIR) {
    const envPath = path.join(process.env.MEO_NATIVE_DIR, 'winhelper.exe');
    if (fs.existsSync(envPath)) return envPath;
  }
  if (process.resourcesPath) {
    const resPath = path.join(process.resourcesPath, 'native', 'winhelper.exe');
    if (fs.existsSync(resPath)) return resPath;
  }
  const local = path.join(__dirname, 'winhelper.exe');
  if (fs.existsSync(local)) return local;
  return path.join(__dirname, '../../native/winhelper.exe');
}

function ensureChild() {
  if (shuttingDown) {
    throw new Error('本机助手正在关闭');
  }
  if (child && !child.killed) return child;
  restarts += 1;
  latestCapture = null;
  child = spawn(exePath(), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  buffer = '';
  child.stdin.on('error', (err) => breakConnection(proc, err));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (child !== proc) return;
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event === 'hotkey') {
        for (const fn of hotkeyListeners) {
          try { fn({ action: msg.action, combo: msg.combo || '' }); } catch { /* ignore */ }
        }
        continue;
      }
      const item = pending.get(msg.id);
      if (!item) {
        if (abandoned.delete(msg.id) && msg.ok && Number.isSafeInteger(msg.result?.captureId)) {
          void call('release_capture', { captureId: msg.result.captureId }, 3000).catch(() => {});
        }
        continue;
      }
      pending.delete(msg.id);
      clearTimeout(item.timer);
      if (item.method === 'trim_memory') dirtySinceTrim = false;
      else if (!PASSIVE_METHODS.has(item.method)) { dirtySinceTrim = true; lastActivityAt = Date.now(); }
      if (pending.size === 0 && dirtySinceTrim) scheduleIdleTrim();
      if (item.captureMode) {
        const observation = observeCapture(item.captureMode, msg.result, msg.error);
        if (observation) latestCapture = observation;
      }
      if (msg.ok) item.resolve(msg.result);
      else item.reject(new Error(msg.error || '本机助手执行失败'));
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) process.stderr.write(`[winhelper] ${text}\n`);
  });
  const proc = child;
  const abandoned = new Set();
  proc.abandonedImports = abandoned;
  proc.on('error', (err) => {
    if (child === proc) {
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(err); }
      pending.clear();
      child = null;
    }
  });
  proc.on('exit', () => {
    if (child === proc) {
      clearIdleTrimTimer();
      dirtySinceTrim = false;
      const err = new Error('本机助手进程已退出');
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(err); }
      pending.clear();
      child = null;
    }
  });
  if (lastHotkeyConfig) {
    try {
      const id = ++seq;
      child.stdin.write(`${JSON.stringify({ id, method: 'set_hotkeys', params: lastHotkeyConfig })}\n`);
    } catch { /* ignore */ }
  }
  return child;
}

function breakConnection(proc, error) {
  if (proc !== child) return;
  clearIdleTrimTimer();
  child = null;
  for (const item of pending.values()) { clearTimeout(item.timer); item.reject(error); }
  pending.clear();
  if (!proc.killed) proc.kill();
}

async function importFrame(params, timeout) {
  const { data, ...rest } = params;
  if (!data.length || data.length > MAX_FRAME_BYTES) throw new Error('导入图像不能为空或超过 32 MiB');
  const proc = ensureChild();
  const queued = importQueue.get(proc) || 0;
  if (queued + data.length > 2 * MAX_FRAME_BYTES) throw new Error('图像导入队列超过 64 MiB，请减少并行采集');
  importQueue.set(proc, queued + data.length);
  try {
    const deadline = performance.now() + timeout;
    let probe = importProtocols.get(proc);
    if (!probe) {
      probe = send('ping', {}, timeout).then(result => result.importBinary === true);
      importProtocols.set(proc, probe);
      probe.catch(() => importProtocols.delete(proc));
    }
    const binary = await probe;
    const left = Math.ceil(deadline - performance.now());
    if (left <= 0) throw new Error('原生图像导入协商超时');
    if (child !== proc || proc.killed) throw new Error('本机助手已换代，请重新采集');
    const result = binary
      ? await send('import_capture', rest, left, data)
      : await send('import_capture', { ...rest, data: data.toString('base64') }, left);
    return { ...result, import_backend: binary ? 'binary' : 'base64' };
  } finally {
    importQueue.set(proc, importQueue.get(proc) - data.length);
  }
}

function call(method, params = {}, timeout = 60000) {
  if (method === 'import_capture' && Buffer.isBuffer(params?.data)) return importFrame(params, timeout);
  return send(method, params, timeout);
}

function send(method, params, timeout, attachment) {
  return new Promise((resolve, reject) => {
    let proc;
    try { proc = ensureChild(); } catch (e) { reject(e); return; }
    const id = ++seq;
    if (!PASSIVE_METHODS.has(method)) clearIdleTrimTimer();
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        if (method === 'import_capture') {
          proc.abandonedImports.add(id);
          if (proc.abandonedImports.size > 128) proc.abandonedImports.delete(proc.abandonedImports.values().next().value);
        }
        if (!pending.size && dirtySinceTrim) scheduleIdleTrim();
        reject(new Error(`本机助手响应超时：${method}`));
      }
    }, timeout);
    const captureMode = ['capture_client', 'capture_full', 'scan'].includes(method) && !params?.captureId
      ? String(params?.mode || 'auto').toLowerCase() : '';
    pending.set(id, { resolve, reject, timer, method: String(method || '').toLowerCase(), captureMode });
    try {
      if (attachment) {
        const header = JSON.stringify({ id, method, params, attachmentBytes: attachment.length }) + '\n';
        if (!proc.stdin.writable || proc.stdin.writableLength + attachment.length > 2 * MAX_FRAME_BYTES) {
          throw new Error('图像导入管道不可写或队列已满');
        }
        // No yield or interleaving between the header and its exact payload.
        proc.stdin.cork();
        try {
          proc.stdin.write(header);
          proc.stdin.write(attachment);
        } catch (error) {
          breakConnection(proc, error);
          throw error;
        } finally { proc.stdin.uncork(); }
      } else proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e);
    }
  });
}

async function shutdown({ rejectNewCalls = false } = {}) {
  if (rejectNewCalls) shuttingDown = true;
  latestCapture = null;
  clearIdleTrimTimer();
  dirtySinceTrim = false;
  const ref = child;
  child = null;
  for (const item of pending.values()) {
    clearTimeout(item.timer);
    item.reject(new Error('本机助手 已关闭'));
  }
  pending.clear();
  try {
    if (!ref) return { exited: true, forced: false, treeKilled: false };
    terminatingProcs.add(ref);
    const res = await terminateChildProcess(ref, {
      graceMs: 600,
      forceTimeoutMs: 1200,
      sendShutdown: () => {
        if (ref.stdin && ref.stdin.writable) {
          ref.stdin.write(`${JSON.stringify({ id: ++seq, method: 'shutdown', params: {} })}\n`);
        }
      },
    });
    if (res?.exited !== false) terminatingProcs.delete(ref);
    return res;
  } finally {
    if (rejectNewCalls) shuttingDown = false;
  }
}

async function forceKillAll() {
  const targets = new Set(terminatingProcs);
  if (child) {
    targets.add(child);
    child = null;
  }
  if (targets.size === 0) return { exited: true, forced: false, treeKilled: false };
  const results = await Promise.all(Array.from(targets).map((p) =>
    terminateChildProcess(p, { graceMs: 50, forceTimeoutMs: 900 }).then((res) => {
      if (res?.exited !== false) terminatingProcs.delete(p);
      return res;
    })));
  return {
    exited: results.every((r) => r?.exited !== false),
    forced: results.some((r) => Boolean(r?.forced)),
    treeKilled: results.some((r) => Boolean(r?.treeKilled)),
  };
}

function onHotkey(fn) {
  if (typeof fn !== 'function') return () => {};
  hotkeyListeners.add(fn);
  return () => hotkeyListeners.delete(fn);
}

async function setHotkeys(cfg) {
  const payload = cfg && typeof cfg === 'object' ? { ...cfg } : { enabled: false };
  lastHotkeyConfig = payload;
  try {
    return await call('set_hotkeys', payload, 5000);
  } catch {
    return { ok: false };
  }
}

function restartCount() {
  return restarts;
}

module.exports = { call, captureStatus, shutdown, forceKillAll, isRunning: () => Boolean(child && !child.killed), restartCount, onHotkey, setHotkeys, setIdleTrimMs };
