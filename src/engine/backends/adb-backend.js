'use strict';

// A device session owns one immutable Android target. Neither the target nor the
// transport may be replaced after binding. Host callbacks are never user options.
const { normalizeAdbOptions } = require('../../shared/adb-contract');
const { isStopError, scheduleDeadline } = require('../primitives');
const { resolveAdbTarget, assertAdbSource } = require('./adb-target');
const { createAdbTransport, listAdbDevices } = require('./adb-transport');
const { createAdbFrames, validateNativeChecks } = require('./adb-frames');

function operationScope(host, lifetime, timeoutMs) {
  const start = performance.now();
  const timer = new AbortController();
  const expired = new Error('ADB 操作超过 ' + timeoutMs + 'ms');
  const cancel = scheduleDeadline(timeoutMs, () => timer.abort(expired));
  const signal = AbortSignal.any([timer.signal, lifetime, ...(host.signal ? [host.signal] : [])]);
  const check = () => {
    signal.throwIfAborted();
    host.checkStop?.();
    if (performance.now() - start >= timeoutMs) {
      timer.abort(expired);
      throw expired;
    }
  };
  return {
    start, signal, check, cancel,
    remaining() {
      check();
      return Math.max(1, Math.ceil(timeoutMs - (performance.now() - start)));
    },
    // Race the renderer and native calls too. A renderer may ignore its signal.
    async wait(fn) {
      check();
      let abort;
      const stopped = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      try {
        const result = await Promise.race([stopped, fn()]);
        check();
        return result;
      } finally {
        signal.removeEventListener('abort', abort);
      }
    },
  };
}

function createAdbBackend(opts = {}, host = {}) {
  const options = normalizeAdbOptions(opts);
  const { serial, transport, frameSource, timeoutMs } = options;
  if (frameSource === 'adapter' && typeof host.captureFrame !== 'function') {
    throw new Error('ADB 缺少指定渲染适配器，禁止回退');
  }
  const link = createAdbTransport(options, host);
  const frames = createAdbFrames(host);
  const lifetime = new AbortController();
  let bound = null, busy = null, invalidated = false, fault = '';
  let timing = null, receipt = null;

  const info = {
    backend: 'adb', serial, effective_backend: transport, frameSource,
    capture_backend: frameSource === 'adapter' ? 'adapter' : 'screencap',
    import_backend: null,
  };

  function status() {
    const closed = lifetime.signal.aborted;
    const legacy = info.import_backend === 'base64' ? '原生助手仅支持 Base64 图像导入，请更新并重启助手' : '';
    const reason = closed ? 'ADB 实例已关闭' : fault || (!bound ? '请先执行 inspect 核验目标' : legacy);
    return {
      ...info, source: closed || invalidated ? null : bound, timing, receipt, closed, invalidated,
      pendingCaptures: frames.size, busy: !!busy,
      readiness: { status: reason ? 'degraded' : 'full_power', degradations: reason ? [reason] : [] },
    };
  }

  async function guard(scope) {
    const devices = await scope.wait(() => link.devices(scope.signal));
    const matches = devices.filter(d => d.serial === serial);
    if (matches.length !== 1 || matches[0].status !== 'device') {
      throw new Error('ADB 设备未连接、未授权或串号不唯一');
    }
    const ids = matches[0].info.split(/\s+/).filter(s => s.startsWith('transport_id:'));
    if (ids.length > 1 || (ids.length && !/^transport_id:\d+$/.test(ids[0]))) {
      throw new Error('ADB 设备传输标识不明确');
    }
    const transportId = ids[0]?.slice('transport_id:'.length) || null;
    const snapshot = await scope.wait(() => link.snapshot(scope.signal));
    const observed = resolveAdbTarget(snapshot, options, transportId);
    frames.verify();
    if (bound) assertAdbSource(bound, observed);
    else bound = observed;
    return snapshot;
  }

  async function capture(scope, checks, elapsed) {
    const start = performance.now();
    let data;
    if (frameSource === 'adapter') {
      const frame = await scope.wait(() => host.captureFrame(bound, { signal: scope.signal, timeoutMs: scope.remaining() }));
      assertAdbSource(bound, frame?.source);
      data = frame.data;
    } else {
      data = await scope.wait(() => link.capture(scope.signal, bound));
    }
    const captured = performance.now();
    elapsed.captureMs = captured - start;
    const cap = await scope.wait(() => frames.import(data, bound, scope));
    info.import_backend = cap.import_backend;
    const imported = performance.now();
    elapsed.importMs = imported - captured;
    if (!checks) return cap;
    // run() reclaims outstanding IDs on every error, including StopRun.
    const results = await scope.wait(() => frames.scan(cap.captureId, checks, scope));
    const scanned = performance.now();
    elapsed.scanMs = scanned - imported;
    await frames.release(cap.captureId);
    elapsed.releaseMs = performance.now() - scanned;
    return { ...cap, captureId: 0, results };
  }

  async function run(method, args = []) {
    if (lifetime.signal.aborted) throw new Error('ADB 实例已关闭');
    if (invalidated) throw new Error('ADB 绑定已失效，需重新核验并创建实例');
    if (busy) throw new Error('ADB 单实例不允许重叠操作');
    const scope = operationScope(host, lifetime.signal, timeoutMs);
    let completed;
    busy = new Promise(resolve => { completed = resolve; });
    let success = false, dispatched = false, phase = 'guardMs', tick = scope.start;
    const elapsed = { guardMs: 0, actionMs: 0, verifyMs: 0, totalMs: 0 };
    const advance = next => {
      const now = performance.now();
      elapsed[phase] += now - tick;
      elapsed.totalMs = now - scope.start;
      phase = next;
      tick = now;
    };
    try {
      const snapshot = await guard(scope);
      advance('actionMs');
      let value = {};
      if (method === 'scan' || method === 'capture') {
        const checks = method === 'scan' ? args : null;
        if (method === 'scan') validateNativeChecks(checks, bound);
        value = await capture(scope, checks, elapsed);
        advance('verifyMs');
        // A frame spanning a target switch is invalid even when its size matches.
        await guard(scope);
      } else if (method !== 'inspect') {
        await scope.wait(() => link.input(scope.signal, bound, snapshot, method, args, () => {
          host.beforeInput?.(bound);
          scope.check();
          dispatched = true;
          receipt = Object.freeze({ method, acknowledged: false, outcome: 'unknown' });
        }));
        // An input can itself open a different activity. Acknowledge delivery,
        // not application effects. The next operation must revalidate the target.
        receipt = Object.freeze({ method, acknowledged: true, outcome: 'delivered' });
        value = { receipt };
      }
      scope.check();
      advance('totalMs');
      timing = Object.freeze(elapsed);
      success = true;
      return { ok: true, ...info, source: bound, timing, ...value };
    } catch (e) {
      if (isStopError(e)) throw e;
      fault = e.message || String(e);
      if (dispatched && !receipt?.acknowledged) {
        throw new Error('ADB 输入结果未知，禁止重发。' + fault, { cause: e });
      }
      throw e;
    } finally {
      scope.cancel();
      try {
        if (!success) {
          advance('totalMs');
          timing = Object.freeze(elapsed);
          invalidated = true;
          fault ||= 'ADB 操作已停止，请重新核验';
          try {
            await frames.release();
          } catch (e) {
            if (isStopError(e)) throw e;
            // Surface cleanup problems without masking the original stop or
            // unknown input outcome. close() can still retry owned IDs.
            fault += '。截图清理失败 ' + (e.message || String(e));
          }
        }
      } finally {
        completed();
        busy = null;
      }
    }
  }

  return {
    name: 'adb', serial, status,
    inspect: () => run('inspect'),
    capture: () => run('capture'),
    scan: checks => run('scan', checks),
    click: (x, y) => run('click', [x, y]),
    drag: (x1, y1, x2, y2, durationMs = 300) => run('drag', [x1, y1, x2, y2, durationMs]),
    key: keyCode => run('key', [keyCode]),
    text: str => run('text', [str]),
    release: id => frames.release(id),
    async close() {
      lifetime.abort(new Error('ADB 实例已关闭'));
      if (busy) await busy;
      return frames.release();
    },
  };
}

module.exports = { createAdbBackend, listAdbDevices, normalizeAdbOptions };
