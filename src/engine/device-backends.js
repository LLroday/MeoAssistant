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

function createDeviceBackend(kind = 'auto', opts = {}) {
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
    const adb = createAdbBackend(o);
    return {
      kind: 'adb',
      capture: () => adb.capture(),
      input: adb,
      release: async () => {},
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
  const captureMode = mode === 'bitblt' ? 'bitblt' : 'auto';
  return {
    kind: hdrToSdr ? 'wgc_hdr' : 'win32',
    hdrToSdr,
    capture: async (hwnd) => winhelper.call('capture_client', {
      hwnd: Number(hwnd || o.hwnd || 0),
      mode: captureMode,
      hdrToSdr,
      hdrExposure: o.hdrExposure,
    }, 15000),
    ensureForegroundUnblocked: async (hwnd, pt = null) => winhelper.call('ensure_foreground_unblocked', {
      hwnd: Number(hwnd || o.hwnd || 0),
      ...(pt ? { x: pt.x, y: pt.y } : {}),
      dismissDialogs: o.dismissDialogs !== false,
    }, 5000),
    release: async () => {},
  };
}

async function probeAvailableBackends(opts = {}) {
  const [adb, cdp] = await Promise.all([
    listAdbDevices(opts.adbPath || 'adb'),
    listCdpTargets(opts.cdpPort || 9222, opts.cdpHost || '127.0.0.1'),
  ]);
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
