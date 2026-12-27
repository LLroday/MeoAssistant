import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
const require = createRequire(import.meta.url);
const { runScriptBody } = require('../src/engine/sandbox');
const { ExecContext, Executor, RunRuntime } = require('../src/engine/executor');
const { createRunner } = require('../src/backend/runner');
const { StopRun } = require('../src/engine/primitives');
const { createStep, runInStep, currentStep } = require('../src/engine/step-scope');
const { START_TYPE, newFlow, addNode, addEdge } = require('../src/shared/flow');
const { compileBuilderDsl, compileBuilderDslAsync } = require('../src/shared/dsl');

function context(host = {}) {
  const flow = { id: 'script-test', target: {}, settings: {} };
  const rt = new RunRuntime({ flow, runId: 'unit', host, settings: {} });
  return new ExecContext(new Executor(rt, host), flow);
}

test('snippet finite busy wait after await exceeds the absolute deadline without blocking the host', async () => {
  const runner = createRunner({ storage: {}, configStore: { getSettings: () => ({}) }, broadcast() {} });
  try {
    const start = Date.now();
    let responsive = false;
    const probe = delay(70).then(() => { responsive = Date.now() - start < 450; });
    const r = await runner.evalFlowSnippet({ script: 'await Promise.resolve(); const end = Date.now()+750; while(Date.now()<end) {} return "late";', timeout_ms: 500 });
    await probe;
    assert.equal(r.ok, false);
    assert.match(r.error, /超时|timed out/);
    assert.equal(responsive, true);
  } finally { await runner.shutdown(); }
});

test('worker interrupts sync and async loops and unresolved promises with a live parent watchdog', async () => {
  for (const code of ['while(true) {}', 'await Promise.resolve(); for (;;) {}', 'await new Promise(() => {});']) {
    const start = Date.now();
    await assert.rejects(runScriptBody(context(), code, { timeoutMs: 500 }), /超时|timed out/);
    assert.ok(Date.now() - start < 2200);
  }
});

test('stopping a stuck worker frees its inputs even when the script cannot run finally', async () => {
  const inputs = [];
  let pressed;
  const ready = new Promise(resolve => { pressed = resolve; });
  const ctx = context({ async key(k, m) { inputs.push(m); if (m === 'down') pressed(); } });
  const run = runScriptBody(ctx, 'await meo.key("x", "down"); await Promise.resolve(); while(true) {}', { timeoutMs: 4000 });
  const stopped = assert.rejects(run, StopRun);
  await ready;
  await delay(30);
  ctx.runtime.abort = true;
  ctx.runtime.stopController.abort();
  await stopped;
  assert.deepEqual(inputs, ['down', 'up']);
});

test('late SDK response after timeout cannot initiate input or change state', async () => {
  const inputs = [];
  const ctx = context({ async key(k, m) { inputs.push(m); } });
  ctx.capture = async () => { await delay(740); return { captureId: 10 }; };
  await assert.rejects(runScriptBody(ctx, 'await meo.capture(); meo.setVar("late", true); await meo.key("x");', { timeoutMs: 500 }), /超时|timed out/);
  await delay(500);
  assert.deepEqual(inputs, []);
  assert.equal(ctx.vars.late, undefined);
});

test('builder invocation and microtasks run under a deadline while async compiler keeps event loop available', async () => {
  const local = compileBuilderDsl('while (true) {}', null, { timeoutMs: 80 });
  assert.equal(local.ok, false);
  let responsive = false;
  const probe = delay(40).then(() => { responsive = true; });
  const result = await compileBuilderDslAsync('Promise.resolve().then(() => { while(true) {} });', null, { timeoutMs: 400 });
  assert.equal(responsive, true);
  await probe;
  assert.equal(result.ok, false);
  assert.match(result.error, /超时|timed out/);
});

test('builder reference dimensions and offsets survive export, async import and validation', async () => {
  const { flowToBuilderDsl } = require('../src/shared/dsl');
  const { validate } = require('../src/shared/validation');
  const props = { reference_width: 1920, reference_height: 1080, coord_fit: 'contain', coord_inset: { left: 4, top: 36 } };
  const first = compileBuilderDsl('b.meta(' + JSON.stringify(props) + ')');
  assert.equal(first.ok, true);
  for (const [k, value] of Object.entries(props)) assert.deepEqual(first.flow.target[k], value);
  const roundtrip = await compileBuilderDslAsync(flowToBuilderDsl(first.flow));
  assert.equal(roundtrip.ok, true);
  assert.deepEqual(roundtrip.flow.target, first.flow.target);
  assert.equal(compileBuilderDsl('b.meta({reference_width:1920})').ok, false);
  assert.equal(compileBuilderDsl('b.meta({coord_fit:"wrong"})').ok, false);
  assert.equal(validate({ ...first.flow, target: { reference_height: 1080 } }).ok, false);
});

test('logical detections include nested all, matches and best, preserving sourceKey pixel coordinates', async () => {
  const { toLogicalBoxResult } = require('../src/engine/coord-space');
  const { createMeoSdk } = require('../src/engine/sandbox');
  const sc = { active: true, sx: .5, sy: .5, ox: 8, oy: 21 };
  const point = { x: 208, y: 121, w: 17, h: 5 };
  const raw = { ...point, all: [point, { best: point }], matches: [point] };
  const result = toLogicalBoxResult(raw, sc);
  for (const p of [result, result.all[0], result.all[1].best, result.matches[0]]) {
    assert.deepEqual([p.x,p.y,p.w,p.h], [400,200,34,10]);
  }
  const ctx = context({ matchTemplate: async () => raw });
  ctx.asset = async () => ({ name: 'sample', base64: 'AA==' });
  ctx.getCoordScale = () => sc;
  const { sdk, cleanup } = createMeoSdk(ctx);
  try { assert.deepEqual(await sdk.matchInImage('source', { asset: 'sample' }), raw); }
  finally { await cleanup(); }
});

test('node deadlines cancel only the overdue step, preserve explicit stop, and clear after success', async () => {
  const { createStep } = require('../src/engine/step-scope');
  const ctx = context();
  const completed = createStep(null, ctx.runtime);
  assert.equal(await ctx.executor.withTimeout(Promise.resolve(42), .01, completed), 42);
  for (const mode of ['result', 'stop', 'unresponsive']) {
    const token = createStep(null, ctx.runtime);
    const stop = new StopRun('stopped', 'explicit stop');
    const run = new Promise((resolve, reject) => {
      token.signal.addEventListener('abort', () => {
        if (mode === 'result') resolve('late');
        if (mode === 'stop') reject(stop);
      }, { once: true });
    });
    await assert.rejects(ctx.executor.withTimeout(run, .015, token), mode === 'stop' ? e => e === stop : /超时/);
    assert.equal(token.signal.aborted, true);
  }
  assert.equal(completed.signal.aborted, false);
  ctx.checkStop();
});

test('a script without its own limit uses the limit of the step it runs in', async () => {
  const ctx = context();
  const step = Object.assign(createStep(null, ctx.runtime), { timeoutMs: 600 });
  await assert.rejects(runInStep(step, () => runScriptBody(ctx, 'await meo.sleep(3);')), /超时|timed out/);
});

test('a script node inherits node_timeout instead of the five-minute fallback', async () => {
  let limit;
  const host = { async key() { limit = currentStep().parent.timeoutMs; } };
  const flow = newFlow({ name: 'long script node' });
  const start = flow.nodes.find((n) => n.type === START_TYPE) || addNode(flow, START_TYPE);
  const code = addNode(flow, 'code.script');
  code.values = { ...code.values, code: 'await meo.key("x", "down");' };
  addEdge(flow, start.id, 'out', code.id, 'in');
  const rt = new RunRuntime({ flow, runId: 'unit', host, settings: { node_timeout: 1200 } });
  const outcome = await new Executor(rt, host).runTop(flow);
  assert.equal(outcome.status, 'success', outcome.error);
  assert.equal(limit, 1200000);
});
