'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { requestServer } = require('./adb-server');
const { checkField } = require('../../shared/adb-contract');
const { isStopError, scheduleDeadline } = require('../primitives');

const PNG_LIMIT = 32 * 1024 * 1024;
// Keep both queries identical on the host and at the device-side input guard.
const snapshot = [
  "dumpsys activity activities | grep -E '^[[:space:]]*(Display[[:space:]]+#|topResumedActivity[[:space:]]*=)'",
  "dumpsys input | grep -E '^[[:space:]]*Viewport[[:space:]]+'",
].join(' && ');

function parseDevices(data) {
  const devices = [];
  for (const line of data.toString('utf8').split(/\r?\n/)) {
    const match = line.trim().match(/^(\S+)\s+(device|offline|unauthorized|recovery|bootloader|sideload|rescue|authorizing|no permissions)(?:\s+(.*))?$/);
    if (match) devices.push({ serial: match[1], status: match[2], info: (match[3] || '').trim() });
  }
  return devices;
}

function runCli(options, host, signal, command, limit, binary) {
  // On Windows some CLI versions translate LF even for non-PTY shell output.
  // Use the raw stream only for images. Never edit bytes returned by screencap.
  const args = binary ? ['-s', options.serial, 'exec-out', ...command.split(' ')]
    : command ? ['-s', options.serial, 'shell', '-T', command] : ['devices', '-l'];
  return new Promise((resolve, reject) => {
    (host.execFile || execFile)(options.adbPath || 'adb', args, {
      signal, windowsHide: true, timeout: options.timeoutMs, maxBuffer: limit, encoding: 'buffer', shell: false,
    }, (error, stdout, stderr) => {
      // Never include command arguments (in particular text input) in errors.
      if (signal.aborted) return reject(signal.reason);
      if (isStopError(error)) return reject(error);
      if (error || (command && stderr?.length)) {
        return reject(new Error('ADB CLI 执行失败 ' + (error?.code || error?.signal || 'stderr')));
      }
      if (!Buffer.isBuffer(stdout) || stdout.length > limit) return reject(new Error('ADB CLI 返回无效或超长响应'));
      resolve(stdout);
    });
  });
}

function point(x, y, source) {
  const ok = (v, n) => Number.isFinite(v) && v >= 0 && Math.round(v) < n;
  if (!ok(x, source.width) || !ok(y, source.height)) throw new Error('ADB 输入坐标超出目标屏');
  return Math.round(x) + ' ' + Math.round(y);
}

function inputCommand(source, method, args) {
  const [a, b, c, d, duration] = args;
  switch (method) {
    case 'click': return 'tap ' + point(a, b, source);
    case 'drag':
      if (!Number.isInteger(duration) || duration < 50 || duration > 60000) throw new Error('ADB drag 时长需要 50–60000ms 整数');
      return 'swipe ' + point(a, b, source) + ' ' + point(c, d, source) + ' ' + duration;
    case 'key':
      if (!((Number.isInteger(a) || (typeof a === 'string' && /^(?:0|[1-9]\d{0,4})$/.test(a))) &&
        Number(a) >= 0 && Number(a) <= 65535) && !(typeof a === 'string' && /^KEYCODE_[A-Z0-9_]{1,64}$/.test(a))) {
        throw new Error('ADB key 需要 0–65535 的整数或 KEYCODE_ 名称');
      }
      return 'keyevent ' + a;
    case 'text':
      if (typeof a !== 'string' || !/^[ -~]{1,512}$/.test(a) || a.includes('%s')) {
        throw new Error('ADB text 仅支持 1–512 个可打印 ASCII 字符，不支持字面 %s');
      }
      // Both adb shell and shell-v2 pass a single string to the device shell.
      // Escape POSIX single quotes and apply Android input's space convention.
      return "text '" + a.replace(/ /g, '%s').replace(/'/g, "'\\''") + "'";
    default: throw new Error('ADB 未知输入类型');
  }
}

function createAdbTransport(options, host = {}) {
  const { serial, transport } = options;
  const request = (signal, command, limit, binary = false) => {
    signal.throwIfAborted();
    return transport === 'server'
      ? requestServer({ serial, command, limit, signal, connect: host.connect })
      : runCli(options, host, signal, command, limit, binary);
  };
  return {
    async devices(signal) {
      return parseDevices(await request(signal, null, 65535));
    },
    async snapshot(signal) {
      const raw = await request(signal, snapshot, 256 * 1024);
      return raw.toString('utf8').replace(/\r+\n/g, '\n').replace(/\n+$/, '');
    },
    async capture(signal, source) {
      checkField('physicalId', source.physicalId);
      return request(signal, 'screencap -p -d ' + source.physicalId, PNG_LIMIT, true);
    },
    async input(signal, source, state, method, args, beforeSend) {
      checkField('displayId', source.displayId);
      const action = inputCommand(source, method, args);
      // Send only a fixed-length hex digest of the observed metadata. Device
      // output (including activity names) can never become a shell expression.
      const digest = createHash('sha256').update(state).digest('hex');
      const command = [
        'm=$(' + snapshot + ')',
        '[ "$(printf %s "$m" | sha256sum | cut -c1-64)" = "' + digest + '" ]',
        'input -d ' + source.displayId + ' ' + action,
        'echo INPUT_ACK',
      ].join(' && ');
      beforeSend();
      const response = await request(signal, command, 4096);
      if (response.toString('utf8').trim() !== 'INPUT_ACK') throw new Error('ADB 输入未收到完整回执');
    },
  };
}

async function listAdbDevices(adbPath = 'adb', options = {}, host = {}) {
  const { transport = 'cli', timeoutMs = 5000 } = options;
  const controller = new AbortController();
  let cancel;
  try {
    checkField('transport', transport);
    checkField('timeoutMs', timeoutMs);
    if (transport === 'cli') checkField('adbPath', adbPath);
    const signal = host.signal ? AbortSignal.any([controller.signal, host.signal]) : controller.signal;
    cancel = scheduleDeadline(timeoutMs, () => controller.abort(new Error('ADB 设备列表超时')));
    const devices = await createAdbTransport({ transport, adbPath, timeoutMs }, host).devices(signal);
    signal.throwIfAborted();
    return { ok: true, available: true, devices, effective_backend: transport };
  } catch (e) {
    if (isStopError(e)) throw e;
    return { ok: false, available: false, devices: [], effective_backend: transport, error: e.message || String(e) };
  } finally {
    cancel?.();
  }
}

module.exports = { createAdbTransport, listAdbDevices, PNG_LIMIT };
