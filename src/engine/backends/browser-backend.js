'use strict';

/**
 * Game-agnostic Browser / Cloud-Gaming CDP Capture & Interaction Backend.
 *
 * Responsibility (Single Responsibility):
 *  - Connects to any Chromium/Edge debugging target over Chrome DevTools Protocol (CDP) using
 *    native Node HTTP + `ws` (zero extra dependencies).
 *  - Injects an optional unfocused PointerLock shim so cloud-gaming or 3D WebGL tabs grant relative
 *    pointer lock even when the browser window is NOT OS-focused.
 *  - Captures screenshots via `Page.captureScreenshot` (imported into native capture storage) and
 *    dispatches mouse/keyboard events via `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`.
 */

const WebSocket = require('ws');
const winhelper = require('../winhelper');

const FAKE_POINTER_LOCK_JS = `(() => {
  if (window.__meoFakePointerLock === undefined) {
    window.__meoFakePointerLock = null;
    Object.defineProperty(Document.prototype, 'pointerLockElement', {
      configurable: true,
      get() { return window.__meoFakePointerLock; },
    });
    window.__meoRequestPointerLock = function () {
      if (window.__meoFakePointerLock !== this) {
        window.__meoFakePointerLock = this;
        document.dispatchEvent(new Event('pointerlockchange'));
      }
      return Promise.resolve();
    };
    Element.prototype.requestPointerLock = window.__meoRequestPointerLock;
    Document.prototype.exitPointerLock = function () {
      if (window.__meoFakePointerLock) {
        window.__meoFakePointerLock = null;
        document.dispatchEvent(new Event('pointerlockchange'));
      }
    };
  }
  for (const el of document.querySelectorAll('video, canvas')) {
    if (Object.prototype.hasOwnProperty.call(el, 'requestPointerLock')) {
      el.requestPointerLock = window.__meoRequestPointerLock;
    }
  }
  return true;
})()`;

async function listCdpTargets(port = 9222, host = '127.0.0.1', signal) {
  const url = `http://${host}:${port}/json/list`;
  try {
    const timeout = AbortSignal.timeout(3000);
    const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const list = await res.json();
    const pages = (Array.isArray(list) ? list : [])
      .filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      .map((t) => ({ id: t.id, title: t.title || '', url: t.url || '', wsUrl: t.webSocketDebuggerUrl }));
    return { ok: true, available: true, targets: pages };
  } catch (e) {
    if (require('../primitives').isStopError(e)) throw e;
    return { ok: false, available: false, targets: [], error: e.message || String(e) };
  }
}

function createBrowserBackend(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const port = Math.max(1, Number(o.port || 9222));
  const host = String(o.host || '127.0.0.1');
  const titleFilter = String(o.titleFilter || '').toLowerCase();
  const urlFilter = String(o.urlFilter || '').toLowerCase();
  const fakePointerLock = o.fakePointerLock !== false;

  let ws = null;
  let seq = 0;
  const pending = new Map();

  async function ensureConnected() {
    if (ws && ws.readyState === WebSocket.OPEN) return ws;
    let wsUrl = String(o.wsUrl || '').trim();
    if (!wsUrl) {
      const discovered = await listCdpTargets(port, host);
      if (!discovered.ok || !discovered.targets.length) {
        throw new Error(`未找到可连接的浏览器 CDP 页面 (${host}:${port})，请以 --remote-debugging-port=${port} 启动浏览器`);
      }
      const match = discovered.targets.find((t) => (
        (!titleFilter || t.title.toLowerCase().includes(titleFilter))
        && (!urlFilter || t.url.toLowerCase().includes(urlFilter))
      )) || discovered.targets[0];
      wsUrl = match.wsUrl;
    }
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 5000);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const item = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.error) item.reject(new Error(msg.error.message || 'CDP error'));
        else item.resolve(msg.result || {});
      }
    });
    ws.on('close', () => {
      for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('CDP 连接已关闭')); }
      pending.clear();
      ws = null;
    });
    if (fakePointerLock) {
      await send('Runtime.evaluate', { expression: FAKE_POINTER_LOCK_JS }).catch(() => {});
    }
    return ws;
  }

  async function send(method, params = {}, timeoutMs = 15000) {
    const sock = await ensureConnected();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sock.send(JSON.stringify({ id, method, params }));
    });
  }

  return {
    name: 'browser',

    async injectPointerLockShim() {
      return send('Runtime.evaluate', { expression: FAKE_POINTER_LOCK_JS });
    },

    async capture() {
      const res = await send('Page.captureScreenshot', { format: 'png' });
      if (!res?.data) throw new Error('Browser CDP 截屏返回空数据');
      const imported = await winhelper.call('import_capture', { data: res.data }, 15000);
      return {
        captureId: Number(imported.captureId || 0),
        width: Number(imported.width || 0),
        height: Number(imported.height || 0),
        backend: 'browser',
      };
    },

    async click(x, y, button = 'left') {
      const rx = Math.round(x);
      const ry = Math.round(y);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rx, y: ry });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rx, y: ry, button, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rx, y: ry, button, clickCount: 1 });
      return { ok: true };
    },

    async moveRelative(dx, dy) {
      await send('Runtime.evaluate', {
        expression: `document.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, movementX: ${Math.round(dx)}, movementY: ${Math.round(dy)} }))`,
      });
      return { ok: true };
    },

    async key(keyName, action = 'press') {
      const k = String(keyName || '');
      if (action === 'down' || action === 'press') {
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k });
      }
      if (action === 'up' || action === 'press') {
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k });
      }
      return { ok: true };
    },

    close() {
      try { ws?.close(); } catch { /* ignore */ }
      ws = null;
    },
  };
}

module.exports = { FAKE_POINTER_LOCK_JS, listCdpTargets, createBrowserBackend };
