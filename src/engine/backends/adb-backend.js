'use strict';

/**
 * Game-agnostic Android ADB Pluggable Capture & Interaction Backend.
 *
 * Responsibility (Single Responsibility):
 *  - Discovers connected Android emulators/devices via `adb devices`.
 *  - Captures screenshots via `adb exec-out screencap -p` and imports them into native capture storage
 *    so all existing MeoAssistant vision/OCR/template/Box primitives work identically on Android devices.
 *  - Sends touch taps, swipes, keyevents, and text inputs via `adb shell input`.
 */

const { execFile } = require('node:child_process');
const winhelper = require('../winhelper');

function execAdb(adbPath, args, { encoding = 'utf8', maxBuffer = 32 * 1024 * 1024, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(adbPath || 'adb', args, { encoding, maxBuffer, timeout, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const detail = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr || '');
        reject(new Error(`ADB 执行失败 (${args.join(' ')}): ${detail.trim() || err.message}`));
        return;
      }
      resolve(stdout);
    });
  });
}

async function listAdbDevices(adbPath = 'adb') {
  try {
    const out = await execAdb(adbPath, ['devices', '-l'], { timeout: 5000 });
    const devices = [];
    for (const line of String(out || '').split(/\r?\n/)) {
      const m = line.trim().match(/^(\S+)\s+(device|offline|unauthorized)(?:\s+(.*))?$/);
      if (!m) continue;
      devices.push({ serial: m[1], status: m[2], info: (m[3] || '').trim() });
    }
    return { ok: true, available: true, devices };
  } catch (e) {
    return { ok: false, available: false, devices: [], error: e.message || String(e) };
  }
}

function createAdbBackend(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const adbPath = String(o.adbPath || 'adb').trim();
  const serial = String(o.serial || '').trim();
  const baseArgs = serial ? ['-s', serial] : [];

  return {
    name: 'adb',
    serial,

    async capture() {
      const pngBuf = await execAdb(adbPath, [...baseArgs, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 15000 });
      if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 24) {
        throw new Error('ADB screencap 返回空图像');
      }
      const imported = await winhelper.call('import_capture', { data: pngBuf.toString('base64') }, 15000);
      return {
        captureId: Number(imported.captureId || 0),
        width: Number(imported.width || 0),
        height: Number(imported.height || 0),
        backend: 'adb',
        serial,
      };
    },

    async click(x, y) {
      await execAdb(adbPath, [...baseArgs, 'shell', 'input', 'tap', String(Math.round(x)), String(Math.round(y))]);
      return { ok: true };
    },

    async drag(x1, y1, x2, y2, durationMs = 300) {
      await execAdb(adbPath, [
        ...baseArgs, 'shell', 'input', 'swipe',
        String(Math.round(x1)), String(Math.round(y1)),
        String(Math.round(x2)), String(Math.round(y2)),
        String(Math.max(50, Math.round(durationMs))),
      ]);
      return { ok: true };
    },

    async key(keyCode) {
      await execAdb(adbPath, [...baseArgs, 'shell', 'input', 'keyevent', String(keyCode)]);
      return { ok: true };
    },

    async text(str) {
      const escaped = String(str || '').replace(/\s/g, '%s');
      await execAdb(adbPath, [...baseArgs, 'shell', 'input', 'text', escaped]);
      return { ok: true };
    },
  };
}

module.exports = { listAdbDevices, createAdbBackend };
