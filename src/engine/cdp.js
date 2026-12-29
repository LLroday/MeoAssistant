'use strict';

const WebSocket = require('ws');
const { num } = require('../shared/util');
const { AsyncLocalStorage } = require('node:async_hooks');
const { sdkSleep, isStopError } = require('./primitives');

// Each run owns its cancellation checks even if the session object is shared.
const operations = new AsyncLocalStorage();
function guarded(guard, fn) { return operations.run(guard, fn); }
function sleep(ms) { return sdkSleep(operations.getStore(), ms / 1000); }
const { bezierPoints } = require('./humanize');

const sessions = new Map(); // wsUrl -> CdpSession

function normalizeEndpoint(endpoint) {
  let s = String(endpoint || '').trim();
  if (!s) return 'http://127.0.0.1:9222';
  if (/^\d+$/.test(s)) return `http://127.0.0.1:${s}`;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s.replace(/\/+$/, '');
}

async function listTargets(endpoint = '') {
  const base = normalizeEndpoint(endpoint);
  let res;
  try {
    res = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(2500) });
  } catch (e) {
    throw new Error(`无法连接浏览器 CDP 调试端口 (${base})：${e.message || e}。请使用 --remote-debugging-port=9222 启动浏览器。`);
  }
  if (!res.ok) {
    throw new Error(`CDP 接口返回 HTTP ${res.status} (${base})`);
  }
  const raw = await res.json();
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t) => t && t.type === 'page' && t.webSocketDebuggerUrl)
    .map((t) => ({
      id: String(t.id || ''),
      title: String(t.title || ''),
      url: String(t.url || ''),
      webSocketDebuggerUrl: String(t.webSocketDebuggerUrl || ''),
    }));
}

async function findTarget(endpoint = '', query = '') {
  const list = await listTargets(endpoint);
  if (!list.length) {
    throw new Error(`CDP 端口 (${normalizeEndpoint(endpoint)}) 中没有可用的网页标签页`);
  }
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return list[0];
  const exact = list.find((t) => t.title.toLowerCase() === needle || t.url.toLowerCase() === needle);
  if (exact) return exact;
  const partial = list.find((t) => t.title.toLowerCase().includes(needle) || t.url.toLowerCase().includes(needle));
  if (partial) return partial;
  throw new Error(`未在浏览器 CDP 标签页中找到匹配「${query}」的页面（当前共 ${list.length} 个页面）`);
}

const KEY_DEFS = {
  backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  back: { key: 'Backspace', code: 'Backspace', vk: 8 },
  tab: { key: 'Tab', code: 'Tab', vk: 9 },
  enter: { key: 'Enter', code: 'Enter', vk: 13 },
  return: { key: 'Enter', code: 'Enter', vk: 13 },
  shift: { key: 'Shift', code: 'ShiftLeft', vk: 16, mod: 8 },
  ctrl: { key: 'Control', code: 'ControlLeft', vk: 17, mod: 2 },
  control: { key: 'Control', code: 'ControlLeft', vk: 17, mod: 2 },
  alt: { key: 'Alt', code: 'AltLeft', vk: 18, mod: 1 },
  meta: { key: 'Meta', code: 'MetaLeft', vk: 91, mod: 4 },
  win: { key: 'Meta', code: 'MetaLeft', vk: 91, mod: 4 },
  esc: { key: 'Escape', code: 'Escape', vk: 27 },
  escape: { key: 'Escape', code: 'Escape', vk: 27 },
  space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  pageup: { key: 'PageUp', code: 'PageUp', vk: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  end: { key: 'End', code: 'End', vk: 35 },
  home: { key: 'Home', code: 'Home', vk: 36 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  insert: { key: 'Insert', code: 'Insert', vk: 45 },
  delete: { key: 'Delete', code: 'Delete', vk: 46 },
  del: { key: 'Delete', code: 'Delete', vk: 46 },
};

function resolveCdpKey(name) {
  const raw = String(name || '').trim();
  const low = raw.toLowerCase();
  if (KEY_DEFS[low]) return KEY_DEFS[low];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(low)) {
    const n = Number(low.slice(1));
    return { key: `F${n}`, code: `F${n}`, vk: 111 + n };
  }
  if (raw.length === 1) {
    const ch = raw;
    const upper = ch.toUpperCase();
    const cc = upper.charCodeAt(0);
    if (cc >= 65 && cc <= 90) {
      return { key: ch, code: `Key${upper}`, vk: cc, text: ch };
    }
    if (cc >= 48 && cc <= 57) {
      return { key: ch, code: `Digit${ch}`, vk: cc, text: ch };
    }
    return { key: ch, code: '', vk: cc, text: ch };
  }
  return { key: raw, code: raw, vk: 0 };
}

function buttonMeta(button) {
  const b = String(button || 'left').toLowerCase();
  if (b === 'right' || b === 'r') return { button: 'right', buttons: 2 };
  if (b === 'middle' || b === 'm') return { button: 'middle', buttons: 4 };
  return { button: 'left', buttons: 1 };
}

class CdpSession {
  constructor(wsUrl, targetInfo = null) {
    this.wsUrl = wsUrl;
    this.target = targetInfo || { id: '', title: '', url: '' };
    this.ws = null;
    this.connectPromise = null;
    this.seq = 0;
    this.pending = new Map();
    this.screencastActive = false;
    this.screencastFrame = null;
    this.screencastSeq = 0;
    this.screencastWaiters = [];
  }

  ensureConnected() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return Promise.resolve();
    }
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        this.connectPromise = null;
        reject(new Error(`连接 CDP WebSocket 超时: ${this.wsUrl}`));
      }, 4000);

      ws.once('open', () => {
        clearTimeout(timer);
        this.ws = ws;
        this.connectPromise = null;
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        this.connectPromise = null;
        reject(new Error(`CDP WebSocket 错误: ${err.message || err}`));
      });
      ws.on('message', (data) => {
        let msg;
        try { msg = JSON.parse(String(data)); } catch { return; }
        if (msg && msg.method === 'Page.screencastFrame' && msg.params?.data) {
          this.screencastSeq += 1;
          this.screencastFrame = {
            data: msg.params.data,
            metadata: msg.params.metadata || {},
            receivedAt: Date.now(),
            seq: this.screencastSeq,
            target: this.target,
          };
          if (msg.params.sessionId !== undefined && this.ws && this.ws.readyState === WebSocket.OPEN) {
            try {
              this.ws.send(JSON.stringify({
                id: ++this.seq,
                method: 'Page.screencastFrameAck',
                params: { sessionId: msg.params.sessionId },
              }));
            } catch { /* ignore */ }
          }
          if (this.screencastWaiters.length) {
            const list = this.screencastWaiters.splice(0);
            for (const w of list) w(this.screencastFrame);
          }
          return;
        }
        if (msg && msg.id && this.pending.has(msg.id)) {
          const item = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(item.timer);
          if (msg.error) item.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else item.resolve(msg.result || {});
        }
      });
      ws.on('close', () => {
        this.ws = null;
        this.connectPromise = null;
        this.screencastActive = false;
        this.screencastFrame = null;
        for (const w of this.screencastWaiters.splice(0)) w(null);
        for (const item of this.pending.values()) {
          clearTimeout(item.timer);
          item.reject(new Error('CDP 连接已关闭'));
        }
        this.pending.clear();
      });
    });
    return this.connectPromise;
  }

  async send(method, params = {}, timeoutMs = 15000) {
    const releasing = params.type === 'keyUp' || params.type === 'mouseReleased';
    if (!releasing) operations.getStore()?.check();
    await this.ensureConnected();
    if (!releasing) operations.getStore()?.check();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 指令超时: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  async verifyTarget(expectedId) {
    const { targetInfo } = await this.send('Target.getTargetInfo', {}, 3000);
    if (!expectedId || expectedId !== this.target.id || targetInfo?.targetId !== expectedId || targetInfo.type !== 'page') {
      throw new Error('CDP 页面目标已变化或身份无法确认，已停止派发');
    }
    return expectedId;
  }

  async frameIdentity() {
    const { frameTree } = await this.send('Page.getFrameTree', {}, 3000);
    const frame = frameTree?.frame;
    if (!frame?.id || !frame.loaderId) throw new Error('CDP 主帧身份缺失');
    return { id: frame.id, loaderId: frame.loaderId };
  }

  async verifiedCapture() {
    const before = await this.frameIdentity();
    const shot = await this.captureScreenshot();
    const after = await this.frameIdentity();
    if (before.id !== after.id || before.loaderId !== after.loaderId) {
      throw new Error('CDP 截图期间页面发生导航，请重新采样');
    }
    return { ...shot, frame: after };
  }

  async captureScreenshot() {
    const res = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, 20000);
    if (!res || !res.data) throw new Error('CDP 截图返回空数据');
    return { data: res.data, target: this.target };
  }

  async startScreencast(opts = {}) {
    if (this.screencastActive) return { ok: true, alreadyActive: true };
    const format = String(opts.format || 'jpeg').toLowerCase() === 'png' ? 'png' : 'jpeg';
    const quality = Math.max(20, Math.min(100, Math.round(num(opts.quality, 85))));
    const everyNthFrame = Math.max(1, Math.min(10, Math.trunc(num(opts.everyNthFrame, 1))));
    const params = { format, quality, everyNthFrame };
    if (num(opts.maxWidth, 0) > 0) params.maxWidth = Math.round(num(opts.maxWidth, 0));
    if (num(opts.maxHeight, 0) > 0) params.maxHeight = Math.round(num(opts.maxHeight, 0));
    await this.send('Page.startScreencast', params, 8000);
    this.screencastActive = true;
    return { ok: true, format, quality, everyNthFrame };
  }

  async stopScreencast() {
    if (!this.screencastActive) return { ok: true };
    this.screencastActive = false;
    this.screencastFrame = null;
    for (const w of this.screencastWaiters.splice(0)) w(null);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      await this.send('Page.stopScreencast', {}, 3000).catch(() => {});
    }
    return { ok: true };
  }

  async getScreencastFrame(maxAgeMs = 150, waitTimeoutMs = 450) {
    const now = Date.now();
    if (this.screencastFrame && (now - this.screencastFrame.receivedAt) <= maxAgeMs) {
      return this.screencastFrame;
    }
    if (!this.screencastActive) return null;
    return new Promise((resolve) => {
      let settled = false;
      const done = (frame) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(frame || this.screencastFrame);
      };
      const timer = setTimeout(() => {
        const idx = this.screencastWaiters.indexOf(done);
        if (idx >= 0) this.screencastWaiters.splice(idx, 1);
        done(this.screencastFrame);
      }, Math.max(20, waitTimeoutMs));
      this.screencastWaiters.push(done);
    });
  }

  async verifiedScreencastCapture(opts = {}) {
    if (!this.screencastActive) await this.startScreencast(opts);
    const frame = await this.frameIdentity();
    const shot = await this.getScreencastFrame(num(opts.maxAgeMs, 150), num(opts.waitTimeoutMs, 450));
    if (shot && shot.data) {
      return { data: shot.data, target: this.target, frame, screencast: true, seq: shot.seq };
    }
    return this.verifiedCapture();
  }

  async click(x, y, button = 'left', double = false, holdSec = 0.04, opts = {}) {
    const cx = Math.round(num(x, 0));
    const cy = Math.round(num(y, 0));
    const bm = buttonMeta(button);
    const holdMs = Math.max(10, Math.round(num(holdSec, 0.04) * 1000));
    const hoverSteps = Math.max(0, Math.min(6, Math.trunc(num(opts?.hoverSteps, 0))));

    if (hoverSteps > 0) {
      const ox = (Math.random() - 0.5) * 32;
      const oy = (Math.random() - 0.5) * 32;
      const sx = Math.max(0, Math.round(cx + (Math.abs(ox) < 6 ? (ox < 0 ? -10 : 10) : ox)));
      const sy = Math.max(0, Math.round(cy + (Math.abs(oy) < 6 ? (oy < 0 ? -10 : 10) : oy)));
      const pts = bezierPoints(sx, sy, cx, cy, hoverSteps + 1);
      for (const pt of pts) {
        await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0 });
        await sleep(8 + Math.round(Math.random() * 10));
      }
    } else {
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', buttons: 0 });
    }
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: bm.button, buttons: bm.buttons, clickCount: 1 });
    try { await sleep(holdMs); }
    finally { await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: bm.button, buttons: 0, clickCount: 1 }); }
    if (double) {
      await sleep(35);
      await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: bm.button, buttons: bm.buttons, clickCount: 2 });
      try { await sleep(holdMs); }
      finally { await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: bm.button, buttons: 0, clickCount: 2 }); }
    }
    return { ok: true, mode: 'cdp', x: cx, y: cy };
  }

  async move(x, y, durationSec = 0) {
    const cx = Math.round(num(x, 0));
    const cy = Math.round(num(y, 0));
    if (num(durationSec, 0) > 0.05) await sleep(Math.min(200, Math.round(num(durationSec, 0) * 1000)));
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', buttons: 0 });
    return { ok: true, mode: 'cdp', x: cx, y: cy };
  }

  async drag(x1, y1, x2, y2, durationSec = 0.35, button = 'left', opts = {}) {
    const sx = Math.round(num(x1, 0));
    const sy = Math.round(num(y1, 0));
    const ex = Math.round(num(x2, 0));
    const ey = Math.round(num(y2, 0));
    const bm = buttonMeta(button);
    const durMs = Math.max(40, Math.round(num(durationSec, 0.35) * 1000));
    const steps = Math.max(6, Math.min(40, Math.round(durMs / 16)));
    const pts = opts?.curve ? bezierPoints(sx, sy, ex, ey, steps) : null;

    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy, button: 'none', buttons: 0 });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: bm.button, buttons: bm.buttons, clickCount: 1 });
    try {
      for (let i = 1; i <= steps; i += 1) {
        const pt = pts ? pts[i - 1] : { x: Math.round(sx + (ex - sx) * (i / steps)), y: Math.round(sy + (ey - sy) * (i / steps)) };
        await this.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: pt.x,
          y: pt.y,
          button: bm.button,
          buttons: bm.buttons,
        });
        await sleep(Math.max(4, Math.round(durMs / steps)));
      }
    } finally {
      await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ex, y: ey, button: bm.button, buttons: 0, clickCount: 1 });
    }
    return { ok: true, mode: 'cdp' };
  }

  async scroll(amount, horizontal = false, x = 400, y = 300) {
    const amt = num(amount, 3);
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.round(num(x, 400)),
      y: Math.round(num(y, 300)),
      deltaX: horizontal ? -amt * 100 : 0,
      deltaY: horizontal ? 0 : -amt * 100,
    });
    return { ok: true, mode: 'cdp' };
  }

  async key(keyName, mode = 'tap', holdSec = 0.04, times = 1, modifiers = 0) {
    const def = resolveCdpKey(keyName);
    const baseParams = {
      key: def.key,
      code: def.code || undefined,
      windowsVirtualKeyCode: def.vk || undefined,
      nativeVirtualKeyCode: def.vk || undefined,
      modifiers,
    };
    const downType = def.text ? 'keyDown' : 'rawKeyDown';
    if (mode === 'down') {
      await this.send('Input.dispatchKeyEvent', { type: downType, ...baseParams, text: def.text || undefined });
      return { ok: true, mode: 'cdp' };
    }
    if (mode === 'up') {
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...baseParams });
      return { ok: true, mode: 'cdp' };
    }
    const count = Math.max(1, Math.trunc(num(times, 1)));
    const holdMs = Math.max(10, Math.round(num(holdSec, 0.04) * 1000));
    for (let i = 0; i < count; i += 1) {
      await this.send('Input.dispatchKeyEvent', { type: downType, ...baseParams, text: def.text || undefined });
      try { await sleep(holdMs); }
      finally { await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...baseParams }); }
      if (i + 1 < count) await sleep(20);
    }
    return { ok: true, mode: 'cdp' };
  }

  async combo(comboStr, holdSec = 0.05) {
    const parts = String(comboStr || '').split('+').map((s) => s.trim()).filter(Boolean);
    if (!parts.length) throw new Error('组合键不能为空');
    if (parts.length === 1) return this.key(parts[0], 'tap', holdSec, 1, 0);
    let mods = 0;
    const modKeys = parts.slice(0, -1);
    const mainKey = parts[parts.length - 1];
    const held = [];
    let failure;
    try {
      for (const mk of modKeys) {
        const def = resolveCdpKey(mk);
        if (def.mod) mods |= def.mod;
        await this.key(mk, 'down', 0, 1, mods);
        held.push(mk);
      }
      await this.key(mainKey, 'tap', holdSec, 1, mods);
    } catch (e) {
      failure = e;
      throw e;
    } finally {
      const released = await Promise.allSettled(held.reverse().map(k => this.key(k, 'up', 0, 1, 0)));
      const failed = released.find(r => r.status === 'rejected');
      if (failed && !isStopError(failure)) throw failed.reason;
    }
    return { ok: true, mode: 'cdp' };
  }

  async typeText(str) {
    const text = String(str || '');
    if (!text) return { ok: true, mode: 'cdp' };
    await this.send('Input.insertText', { text });
    return { ok: true, mode: 'cdp' };
  }

  close() {
    if (this.screencastActive && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify({ id: ++this.seq, method: 'Page.stopScreencast', params: {} })); } catch { /* ignore */ }
    }
    this.screencastActive = false;
    this.screencastFrame = null;
    for (const w of this.screencastWaiters.splice(0)) w(null);
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }
}

async function getSession(endpoint = '', query = '', cachedTarget = null) {
  const target = cachedTarget || await findTarget(endpoint, query);
  const wsUrl = target.webSocketDebuggerUrl;
  let sess = sessions.get(wsUrl);
  if (!sess) {
    sess = new CdpSession(wsUrl, target);
    sessions.set(wsUrl, sess);
  }
  await sess.ensureConnected();
  return sess;
}

function closeAll() {
  for (const sess of sessions.values()) sess.close();
  sessions.clear();
}

module.exports = {
  guarded,
  normalizeEndpoint,
  listTargets,
  findTarget,
  getSession,
  closeAll,
};
