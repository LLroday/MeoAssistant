'use strict';

/**
 * Game-agnostic Pluggable Device Capture & Interaction Backend Registry.
 *
 * Responsibility (Single Responsibility):
 *  - Provides a single clean facade over multiple capture & input backends:
 *      - `win32` / `bitblt` / `wgc` / `wgc_hdr` (Native WinHelper + optional AutoHDR tone-mapping LUT)
 *      - `mock` (Offline screenshot sequence replay + no-op input recorder)
 *      - `adb` (Android emulator / USB device via ADB)
 *      - `browser` (Chromium/Edge CDP + unfocused PointerLock shim for cloud gaming)
 *      - `child_session` (Isolated Windows Local RDP virtual desktop agent bridge)
 */

const winhelper = require('./winhelper');
const { createMockCaptureBackend, createNoOpInteractionRecorder } = require('./mock-capture');
const { listAdbDevices, createAdbBackend } = require('./backends/adb-backend');
const { listCdpTargets, createBrowserBackend } = require('./backends/browser-backend');

const { deviceBackends: SUPPORTED_BACKENDS } = require('../shared/input-contract');
const { checkProbeField } = require('../shared/adb-contract');

function createDeviceBackend(kind = 'auto', opts = {}, host = {}) {
  const mode = String(kind || 'auto').trim().toLowerCase();
  const o = opts && typeof opts === 'object' ? opts : {};

  if (mode !== 'hdr' && !SUPPORTED_BACKENDS.includes(mode)) throw new Error('未知设备后端：' + mode);
  if (mode === 'mock') {
    const cap = createMockCaptureBackend(o.images || [], o);
    const input = createNoOpInteractionRecorder();
    return {
      kind: 'mock',
      capture: (fresh = true) => cap.capture(fresh),
      input,
      release: () => cap.releaseAll(),
    };
  }

  if (mode === 'adb') {
    const adb = createAdbBackend(o, host);
    return {
      kind: 'adb',
      capture: () => adb.capture(),
      inspect: () => adb.inspect(),
      status: () => adb.status(),
      scan: checks => adb.scan(checks),
      input: Object.fromEntries(['click', 'drag', 'key', 'text'].map(name => [name, (...args) => adb[name](...args)])),
      release: id => id === undefined ? adb.close() : adb.release(id),
    };
  }

  if (mode === 'browser') {
    const browser = createBrowserBackend(o);
    return {
      kind: 'browser',
      capture: () => browser.capture(),
      input: browser,
      release: async () => browser.close(),
    };
  }

  if (mode === 'child_session') {
    const bridge = o.childSessionBridge;
    if (!bridge) throw new Error('child_session 后端需要注入 childSessionBridge');
    return {
      kind: 'child_session',
      capture: () => bridge.capture(),
      input: bridge,
      release: async () => {},
    };
  }

  // Default native Win32 / WGC / WGC-HDR capture backend
  const hdrToSdr = mode === 'wgc_hdr' || mode === 'hdr' || Boolean(o.hdrToSdr);
  const captureMode = ['bitblt', 'wgc', 'wgc_hdr'].includes(mode) ? mode : 'auto';
  // In script workers the existing parent host owns the native process and
  // its capture budget. Standalone clients release their own live IDs.
  const viaHost = typeof host.captureClient === 'function';
  const captures = new Set();
  let generation = winhelper.restartCount();
  return {
    kind: captureMode === 'auto' ? 'win32' : captureMode,
    hdrToSdr,
    capture: async (hwnd) => {
      const target = Number(hwnd || o.hwnd || 0);
      if (!Number.isSafeInteger(target) || target <= 0) throw new Error('窗口采集需要有效 hwnd');
      const options = { hdrToSdr, hdrExposure: o.hdrExposure };
      const cap = viaHost
        ? await host.captureClient(target, captureMode, '', options)
        : await winhelper.call('capture_client', { hwnd: target, mode: captureMode, ...options }, 15000);
      if (!cap?.captureId) throw new Error('窗口采集未返回有效画面');
      if (!viaHost && generation !== winhelper.restartCount()) {
        captures.clear();
        generation = winhelper.restartCount();
      }
      captures.add(cap.captureId);
      // Older handles were already evicted by the native 12-frame store.
      if (captures.size > 12) captures.delete(captures.values().next().value);
      return cap;
    },
    ensureForegroundUnblocked: async (hwnd, pt = null) => {
      const target = Number(hwnd || o.hwnd || 0);
      const dismissDialogs = o.dismissDialogs !== false;
      if (viaHost) return host.ensureForegroundUnblocked(target, pt, { dismissDialogs });
      return winhelper.call('ensure_foreground_unblocked', {
        hwnd: target, ...(pt ? { x: pt.x, y: pt.y } : {}), dismissDialogs,
      }, 5000);
    },
    release: async () => {
      const ids = [...captures];
      captures.clear();
      if (viaHost) return host.releaseDeviceCaptures?.(ids);
      if (winhelper.isRunning() && generation === winhelper.restartCount()) {
        await Promise.all(ids.map(captureId => winhelper.call('release_capture', { captureId }, 3000)));
      }
    },
  };
}

async function probeAvailableBackends(opts = {}, signal) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new Error('后端探测需要配置对象');
  for (const [key, value] of Object.entries(opts)) checkProbeField(key, value);
  if (opts.transport === 'server' && opts.adbPath) throw new Error('ADB server 模式不使用 adbPath');
  signal?.throwIfAborted();
  const [adb, cdp] = await Promise.all([
    listAdbDevices(opts.adbPath || 'adb', { transport: opts.transport || 'cli' }, { signal }),
    listCdpTargets(opts.cdpPort || 9222, opts.cdpHost || '127.0.0.1', signal),
  ]);
  signal?.throwIfAborted();
  return {
    win32: { available: process.platform === 'win32', hdrLut: true },
    mock: { available: true },
    adb,
    browser: cdp,
  };
}

module.exports = {
  SUPPORTED_BACKENDS,
  createDeviceBackend,
  probeAvailableBackends,
  listAdbDevices,
  listCdpTargets,
};
