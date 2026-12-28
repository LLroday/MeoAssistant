'use strict';

const vm = require('node:vm');
const { parentPort, workerData, receiveMessageOnPort } = require('node:worker_threads');
const { createMeoSdk } = require('./sandbox');
const { NodeError, StopRun, isStopError } = require('./primitives');

const { source, inputs, props, nodeId, context: ctx, deadline, descriptors, port, wake } = workerData;
const pending = new Map();
let seq = 0;
const errorInfo = e => ({ name: e?.name, message: e?.message || String(e), status: e?.status });
const check = () => {
  if (deadline && Date.now() >= deadline) throw new NodeError('脚本执行超时');
};
function update(state) {
  if (!state) return;
  const { vars, ...rest } = state;
  Object.assign(ctx, rest);
  if (vars) Object.assign(ctx.vars, vars);
}
function unwrap(packet) {
  if (packet.error) {
    if (isStopError(packet.error)) throw new StopRun(packet.error.status, packet.error.message);
    throw new NodeError(packet.error.message);
  }
  update(packet.state);
  return packet.value;
}
function request(name, args, sync) {
  check();
  const id = ++seq;
  const packet = { id, name, args, sync, profile: ctx.activeOcrProfile };
  if (sync) {
    // Only the disposable worker may block. Sync APIs (variables and local
    // files) keep their original return types. The host remains asynchronous.
    Atomics.store(wake, 0, 0);
    parentPort.postMessage(packet);
    const ms = deadline ? Math.max(1, deadline - Date.now()) : undefined;
    if (Atomics.wait(wake, 0, 0, ms) === 'timed-out') throw new NodeError('脚本执行超时');
    return unwrap(receiveMessageOnPort(port).message);
  }
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    parentPort.postMessage(packet);
  });
}
ctx.host = {};
ctx.inputs = {};
ctx.checkStop = check;
for (const [name, sync] of descriptors) {
  const parts = name.split('.');
  const key = parts.pop();
  const owner = parts.reduce((obj, name) => (obj[name] ||= {}), ctx);
  owner[key] = (...args) => request(name, args, sync);
}
for (const key of workerData.variableFunctions) ctx.vars[key] = (...args) => request('var:' + key, args, true);
ctx.getVar = (key, fallback = null) => Object.hasOwn(ctx.vars, key) ? ctx.vars[key] : fallback;
ctx.setVar = (key, value) => {
  request('setVar', [key, value], true);
  ctx.vars[key] = value;
};
ctx.evalScope = extra => ({
  ...ctx.vars, vars: ctx.vars, param: ctx.params, opt: ctx.opts,
  is_child_session: ctx.isChildSession, exec_mode: ctx.executionMode, ...extra,
});
ctx.scriptInputs = ctx.inputs;
ctx.restoreCoord = ref => request('restoreCoord', [ref], true);
const callbacks = new Map();
if (workerData.session) {
  ctx.withSession = async (mode, fn) => {
    const id = ++seq;
    callbacks.set(id, fn);
    try { return await request('withSession', [mode, id], false); }
    finally { callbacks.delete(id); }
  };
}
parentPort.on('message', async packet => {
  if (packet.statePush) {
    update(packet.statePush);
    return;
  }
  if (packet.callback) {
    update(packet.state);
    try {
      const value = await callbacks.get(packet.callback)();
      parentPort.postMessage({ returned: packet.callback, value });
    } catch (e) {
      parentPort.postMessage({ returned: packet.callback, error: errorInfo(e) });
    }
    return;
  }
  const call = pending.get(packet.reply);
  if (!call) return;
  pending.delete(packet.reply);
  try { call.resolve(unwrap(packet)); }
  catch (e) { call.reject(e); }
});

async function evaluate() {
  const { sdk } = createMeoSdk(ctx, nodeId);
  const console = Object.fromEntries(['log', 'warn', 'error'].map(level => [level, (...args) => {
    sdk.log(args.map(x => typeof x === 'object' ? JSON.stringify(x) : String(x)).join(' '), level === 'log' ? 'info' : level);
  }]));
  const sandbox = vm.createContext({ meo: sdk, inputs, props, console });
  ctx.vmContext = sandbox;
  ctx.scriptConsole = console;
  ctx.scriptDeadline = deadline;
  const script = new vm.Script(
    require('../shared/script-syntax').wrapSource(source) + '(meo, inputs, props)',
    { filename: 'meoscript.js' },
  );
  check();
  return script.runInContext(sandbox, deadline ? { timeout: Math.max(1, deadline - Date.now()) } : {});
}

evaluate().then(value => {
  // Strip VM-only proxies on return, preserving structured data and undefined.
  try { parentPort.postMessage({ finished: true, value }); }
  catch (e) {
    if (isStopError(e) || e.name !== 'DataCloneError') throw e;
    parentPort.postMessage({ finished: true, value: JSON.parse(JSON.stringify(value)) });
  }
}).catch(e => parentPort.postMessage({ finished: true, error: errorInfo(e) }));
