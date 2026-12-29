'use strict';

const path = require('node:path');
const { Worker, MessageChannel } = require('node:worker_threads');
const { NodeError, StopRun, isStopError, scheduleDeadline } = require('./primitives');
const { createStep, currentStep, cancelStep, runInStep } = require('./step-scope');
const { createInputOwner } = require('./input-owner');

// Only these context operations are reachable from a script worker. SDK logic,
// callbacks and pure computations live there. Devices, state and input releases
// always belong to the parent, even if the worker stops responding.
const syncContext = [
  'touchActivity', 'recordScriptMetric', 'setVar', 'log', 'emit', 'emitArtifact',
  'getCoordScale', 'cdpConfig', 'windowTitle', 'setTargetWindow', 'setCoordReference',
  'effectiveInputMode', 'setInputMode', 'setBgFallback', 'isBgFallbackEnabled',
];
const asyncContext = [
  'gate', 'sleep', 'capture', 'captureFull', 'saveCapture', 'resolveWindow', 'requireWindow',
  'resolveScreenPoint', 'registerSidecarRunEnd',
  'focusTarget', 'asset', 'ocr', 'runSubflow', 'dispatchClick', 'dispatchMove', 'dispatchMoveRelative',
  'dispatchDrag', 'dispatchMouseButton', 'dispatchKey', 'dispatchCombo', 'dispatchText', 'dispatchScroll',
];
const syncHost = new Set([
  'notify', 'pauseSelf', 'readDataFile', 'writeDataFile', 'deleteDataFile', 'listDataFiles',
  'cancelSchedule', 'readCatalog', ...require('../shared/catalog-extension').sdkNames, 'sidecar.list', 'sidecar.get', 'sidecar.logs',
]);
const changesContext = new Set([
  'capture', 'captureFull', 'resolveWindow', 'requireWindow', 'resolveScreenPoint', 'focusTarget',
  'setTargetWindow', 'setCoordReference', 'runSubflow', 'withSession', 'restoreCoord',
]);

function snapshot(ctx, withVars = false) {
  return {
    window: ctx.window || null, coordRef: ctx.coordRef || null, captureCache: ctx.captureCache || null,
    executionMode: ctx.executionMode || 'local', isChildSession: !!ctx.isChildSession,
    ...(withVars ? { vars: Object.fromEntries(Object.entries(ctx.vars || {}).filter(([,v]) => typeof v !== 'function')) } : {}),
  };
}

function errorInfo(e) {
  return { name: e.name, message: e.message || String(e), status: e.status };
}
function asError(e) {
  if (isStopError(e)) return new StopRun(e.status, e.message);
  return new NodeError(e.message || String(e));
}

async function runScriptWorker(ctx, code, opts) {
  const origin = currentStep() || ctx.activeStepCancel;
  // A script node lives as long as its node may: node_timeout can be far above the fallback.
  const { timeoutMs = origin?.timeoutMs ?? 300000, nodeId = null, inputs = {}, props = {} } = opts;
  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  const token = createStep(origin, ctx.runtime);
  const owner = createInputOwner(ctx);
  let deviceScope;
  const methods = new Map();
  const descriptors = [];
  function bind(name, receiver, key, sync = false) {
    if (typeof receiver?.[key] !== 'function') return;
    methods.set(name, receiver[key].bind(receiver));
    descriptors.push([name, sync]);
  }
  for (const key of syncContext) bind(key, ctx, key, true);
  for (const key of asyncContext) bind(key, ctx, key);
  bind('deviceProbe', {
    probe(opts) {
      if (ctx.dryRun || ctx.isChildSession) throw new NodeError('设备探测仅支持本机实跑');
      return require('./device-backends').probeAvailableBackends(opts, token.signal);
    },
  }, 'probe');
  bind('deviceRequest', {
    request(...args) {
      deviceScope ||= require('./device-session').createDeviceScope(ctx, token.signal);
      return deviceScope.request(...args);
    },
  }, 'request');
  for (const key of Object.keys(ctx.host || {})) {
    bind('host.' + key, ctx.host, key, syncHost.has(key));
  }
  for (const key of Object.keys(ctx.host?.sidecar || {})) {
    bind('host.sidecar.' + key, ctx.host.sidecar, key, syncHost.has('sidecar.' + key));
  }
  // Embedders may inject synchronous callbacks as variables. Keep the callback
  // in the embedding process and expose only its declared variable name.
  const variableFunctions = [];
  for (const [key, fn] of Object.entries(ctx.vars || {})) {
    if (typeof fn !== 'function') continue;
    variableFunctions.push(key);
    methods.set('var:' + key, fn);
  }
  bind('runtime.setRunning', ctx.runtime, 'setRunning', true);
  for (const key of ['press', 'release', 'cleanup']) bind('inputs.' + key, owner, key);
  methods.set('restoreCoord', ref => { ctx.coordRef = ref; });

  const callbacks = new Map();
  let worker, cancelDeadline, done = false;
  let onAbort;
  const { port1, port2 } = new MessageChannel();
  const wake = new Int32Array(new SharedArrayBuffer(4));
  const previousProfile = ctx.activeOcrProfile;
  const timeoutError = () => new NodeError('脚本执行超时（' + timeoutMs + 'ms）');
  const guard = () => {
    ctx.checkStop?.(origin);
    if (done || token.signal.aborted) throw new StopRun('stopped', '脚本执行已终止');
    if (deadline && Date.now() >= deadline) throw timeoutError();
  };

  if (typeof ctx.withSession === 'function') {
    methods.set('withSession', (mode, id) => ctx.withSession(mode, () => {
      guard();
      return new Promise((resolve, reject) => {
        callbacks.set(id, { resolve, reject });
        worker.postMessage({ callback: id, state: snapshot(ctx, true) });
      });
    }));
  }

  try {
    guard();
    return await new Promise((resolve, reject) => {
      function finish(error, result) {
        if (done) return;
        done = true;
        if (error) reject(error);
        else resolve(result);
      }
      onAbort = () => {
        try { ctx.checkStop?.(origin); }
        catch (e) { finish(e); return; }
        finish(new StopRun('stopped', '脚本执行已终止'));
      };
      token.signal.addEventListener('abort', onAbort, { once: true });
      if (deadline) cancelDeadline = scheduleDeadline(deadline - Date.now(), () => finish(timeoutError()));
      worker = new Worker(path.join(__dirname, 'script-worker.js'), {
        workerData: {
          source: String(code), inputs, props, nodeId, descriptors, wake, port: port2, deadline, variableFunctions,
          session: methods.has('withSession'),
          context: {
            ...snapshot(ctx, true), settings: ctx.settings || {}, opts: ctx.opts || {}, params: ctx.params || {},
            flow: { id: ctx.flow?.id, project: ctx.flow?.project, target: ctx.flow?.target || {}, settings: ctx.flow?.settings || {} },
            runtime: { runId: ctx.runtime?.runId }, dryRun: !!ctx.dryRun, activeOcrProfile: previousProfile || '',
          },
        },
        transferList: [port2],
      });
      worker.once('error', e => finish(asError(e)));
      worker.once('exit', code => finish(new NodeError('脚本线程提前退出，退出码 ' + code)));
      const pushListener = (key, value) => {
        if (done || !worker) return;
        try { worker.postMessage({ statePush: { vars: { [key]: value } } }); } catch { /* ignore */ }
      };
      const listeners = ctx.runtime ? (ctx.runtime._varPushListeners ||= new Set()) : null;
      listeners?.add(pushListener);
      token.signal.addEventListener('abort', () => listeners?.delete(pushListener), { once: true });
      worker.on('message', message => {
        if (done) return;
        const respond = packet => {
          if (done) return;
          if (message.sync) {
            port1.postMessage(packet);
            Atomics.store(wake, 0, 1);
            Atomics.notify(wake, 0);
          } else worker.postMessage({ reply: message.id, ...packet });
        };
        void runInStep(token, async () => {
          guard();
          if (message.finished) {
            finish(message.error ? asError(message.error) : null, message.value);
            return;
          }
          if (message.returned) {
            const callback = callbacks.get(message.returned);
            callbacks.delete(message.returned);
            if (message.error) callback?.reject(asError(message.error));
            else callback?.resolve(message.value);
            return;
          }
          const fn = methods.get(message.name);
          if (!fn) throw new NodeError('未知脚本宿主操作：' + message.name);
          if (message.name === 'ocr') ctx.activeOcrProfile = message.profile || '';
          const value = await fn(...message.args);
          guard();
          respond({ value, ...(changesContext.has(message.name) ? { state: snapshot(ctx, message.name === 'runSubflow') } : {}) });
        }).catch(e => {
          if (isStopError(e) || message.finished) finish(e);
          else respond({ error: errorInfo(e) });
        });
      });
    });
  } finally {
    done = true;
    cancelDeadline?.();
    if (onAbort) token.signal.removeEventListener('abort', onAbort);
    cancelStep(token);
    ctx.runtime?._varPushListeners?.clear?.();
    for (const cb of callbacks.values()) cb.reject(new StopRun());
    callbacks.clear();
    port1.close();
    port2.close();
    const terminating = worker?.terminate();
    try {
      try {
        try { await deviceScope?.close(); }
        finally { await owner.cleanup(); }
      } finally {
        if (!ctx.runtime?._executorManaged && typeof ctx.runtime?.runCleanupHooks === 'function') {
          await ctx.runtime.runCleanupHooks(ctx.runtime.abort ? 'stopped' : 'finished');
        }
      }
    } finally {
      ctx.activeOcrProfile = previousProfile;
      await terminating;
    }
  }
}

module.exports = { runScriptWorker };
