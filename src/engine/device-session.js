'use strict';

const { createDeviceBackend } = require('./device-backends');
const { createFrameAdapter } = require('./backends/frame-adapter');
const { validateDeviceTarget } = require('../shared/adb-contract');
const { assertCheckResults } = require('../shared/scan-contract');
const { writes } = require('../shared/device-action');
const { buildScanChecks } = require('./scan-utils');
const { NodeError, StopRun } = require('./primitives');

const writers = new Map();
let lastAdbOperation = null;

// Passive diagnostics never enumerate devices, publish identifiers or open an
// ADB server. Historical optional-device status is separate from OCR health.
function deviceStatus() { return lastAdbOperation; }
function recordOperation(action, d, done) {
  const state = d.status();
  lastAdbOperation = {
    observed_at_ms: Date.now(), action, effective_backend: state.effective_backend,
    capture_backend: state.capture_backend, import_backend: state.import_backend, timing: state.timing,
    outcome: writes.has(action) && state.receipt?.method === action &&
      (done || state.receipt.outcome === 'unknown') ? state.receipt.outcome : null,
    readiness: done ? state.readiness : {
      status: 'degraded', degradations: ['设备操作未完成，请核实屏幕归属与原操作结果，禁止自动重发'],
    },
  };
}

// The host owns transports, native capture IDs and input leases. Only request
// descriptors and serializable results cross the disposable script worker.
function createDeviceScope(ctx, signal, factory = createDeviceBackend) {
  const devices = new Map();
  let closed = false;
  function guard() {
    ctx.checkStop?.();
    if (closed || signal?.aborted) throw new StopRun();
    if (ctx.dryRun || ctx.isChildSession) throw new NodeError('直连设备仅支持本机实跑');
  }
  function open(key, options) {
    const target = validateDeviceTarget(options);
    if (devices.size >= 8) throw new NodeError('单个脚本最多同时打开 8 个设备后端，请先 release');
    const adapter = target.frameSource === 'adapter' ? createFrameAdapter(ctx, target.adapterId) : null;
    const entry = { target, adapter, key, busy: false };
    const beforeInput = source => {
      guard();
      if (ctx.runtime?.running === false) throw new NodeError('核验期间任务已暂停，未发送输入，请恢复后重新核验目标');
      const id = JSON.stringify([source.serial, source.displayId]);
      if (entry.lease && entry.lease !== id) throw new NodeError('设备写入目标发生变化');
      if (writers.has(id) && writers.get(id) !== entry) throw new NodeError('目标设备屏幕已由其他操作占用');
      writers.set(id, entry);
      entry.lease = id;
    };
    try {
      entry.device = factory('adb', target, { checkStop: guard, signal, beforeInput, captureFrame: adapter?.captureFrame });
      devices.set(key, entry);
      return entry;
    } finally { if (!entry.device) adapter?.close(); }
  }
  async function dispose(entry) {
    devices.delete(entry.key);
    entry.adapter?.close();
    try { await entry.device.release(); }
    finally { if (writers.get(entry.lease) === entry) writers.delete(entry.lease); }
  }
  async function request(key, options, action, args = []) {
    guard();
    if (action !== 'release') await ctx.gate?.();
    guard();
    if (action === 'release' && !devices.has(key)) {
      if (args.length) throw new NodeError('设备会话未创建，无法释放指定截图');
      return;
    }
    const entry = devices.get(key) || open(key, options);
    const d = entry.device;
    if (entry.busy) throw new NodeError('上次设备操作尚未结束，请等待回执后再调用');
    entry.busy = true;
    let done = false;
    try {
      if (action === 'release' && args.length === 0) return await dispose(entry);
      if (action === 'scan') {
        const rules = args[0];
        if (!Array.isArray(rules) || !rules.length) throw new NodeError('设备 scan 需要非空规则数组');
        // Device coordinates are native pixels, independent of the desktop.
        const { nativeChecks } = await buildScanChecks({ asset: ctx.asset?.bind(ctx) }, rules, { still: true, requireId: true });
        guard();
        const result = await d.scan(nativeChecks);
        assertCheckResults(nativeChecks, result.results, { exact: true, requirePixelCount: true });
        done = true;
        return result;
      }
      if (!writes.has(action) && !['status', 'inspect', 'capture', 'release'].includes(action)) throw new NodeError('无效设备操作');
      const result = writes.has(action) ? await d.input[action](...args) : await d[action](...args);
      done = true;
      return result;
    } finally {
      entry.busy = false;
      if (action !== 'release' && action !== 'status') recordOperation(action, d, done);
    }
  }
  return {
    request,
    async close() {
      closed = true;
      const settled = await Promise.allSettled([...devices.values()].map(dispose));
      const failure = settled.find(r => r.status === 'rejected');
      if (failure) throw failure.reason;
    },
  };
}

function deviceHandle(request, key, options) {
  const opts = validateDeviceTarget(options);
  let released = false;
  const call = action => async (...args) => {
    if (released) throw new NodeError('设备会话已释放');
    return request(key, opts, action, args);
  };
  return {
    kind: 'adb', capture: call('capture'), inspect: call('inspect'),
    scan: call('scan'), status: call('status'),
    input: Object.fromEntries([...writes].map(k => [k, call(k)])),
    async release(...args) {
      if (released) return;
      if (args.length && (args.length !== 1 || !Number.isSafeInteger(args[0]) || args[0] <= 0)) {
        throw new NodeError('release 需要有效 captureId，释放整个设备请省略参数');
      }
      await call('release')(...args);
      if (!args.length) released = true;
    },
  };
}

module.exports = { createDeviceScope, deviceHandle, deviceStatus };
