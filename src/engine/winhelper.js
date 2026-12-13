'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');

let child = null;
let buffer = '';
let seq = 0;
let restarts = 0;
const pending = new Map();
const hotkeyListeners = new Set();
let lastHotkeyConfig = null;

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
  if (child && !child.killed) return child;
  restarts += 1;
  child = spawn(exePath(), [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  buffer = '';
  child.stdin.on('error', () => {});
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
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
      if (!item) continue;
      pending.delete(msg.id);
      clearTimeout(item.timer);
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
  proc.on('error', (err) => {
    if (child === proc) {
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(err); }
      pending.clear();
      child = null;
    }
  });
  proc.on('exit', () => {
    if (child === proc) {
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

function call(method, params = {}, timeout = 60000) {
  return new Promise((resolve, reject) => {
    let proc;
    try { proc = ensureChild(); } catch (e) { reject(e); return; }
    const id = ++seq;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`本机助手响应超时：${method}`));
      }
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    try {
      proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e);
    }
  });
}

function shutdown() {
  const ref = child;
  child = null;
  if (ref && !ref.killed) {
    try {
      if (ref.stdin && ref.stdin.writable) {
        ref.stdin.write(`${JSON.stringify({ id: ++seq, method: 'shutdown', params: {} })}\n`);
      }
    } catch { /* ignore */ }
    const t = setTimeout(() => { try { ref?.kill(); } catch { /* ignore */ } }, 300);
    t.unref?.();
  }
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

module.exports = { call, shutdown, restartCount, onHotkey, setHotkeys };
