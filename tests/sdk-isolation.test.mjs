import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ExecContext, Executor, RunRuntime } = require('../src/engine/executor');
const { runScriptBody, createMeoSdk } = require('../src/engine/sandbox');
const { newFlow } = require('../src/shared/flow');
const { validate } = require('../src/shared/validation');
const handlers = Object.assign({}, ...['window', 'vision', 'system'].map(name => require('../src/engine/handlers/' + name)));

function context(host = {}, dryRun = true) {
  const flow = newFlow('SDK isolation');
  flow.target = { window_title: 'target', reference_width: 640, reference_height: 360 };
  const runtime = new RunRuntime({ host, flow, dryRun, settings: {}, runId: 'sdk' });
  return new ExecContext(new Executor(runtime, host), flow);
}

const target = { hwnd: 41, title: 'target', client_width: 1280, client_height: 720 };

test('dry run permits observation but never commits SDK or blueprint actions', async () => {
  const calls = [];
  const host = { findWindow: async () => target, emit() {} };
  for (const key of ['cancelSchedule', 'scheduleRun', 'setClipboard', 'getClipboard', 'notify', 'beep', 'hudUpdate',
    'hudHide', 'focusWindow', 'resizeWindow', 'sendToBack', 'captureClient', 'saveCapture', 'clearOverlay',
    'drawOverlay', 'setKeepAwake', 'ensureForegroundUnblocked', 'writeDataFile', 'deleteDataFile']) {
    host[key] = () => { calls.push(key); return { ok: true }; };
  }
  host.sidecar = { health: () => { calls.push('health'); } };
  const ctx = context(host);
  for (const type of ['window.focus', 'window.check', 'window.resize', 'system.clipboard_set', 'system.clipboard_get', 'system.notify', 'vision.screenshot']) {
    await handlers[type](ctx, { id: 't' }, { beep: true, focus: true, clientWidth: 660, clientHeight: 380 }, {});
  }
  ctx.setInputMode('background_msg');
  await handlers['window.focus'](ctx, {}, {});
  const { outputs } = await runScriptBody(ctx, `
    await meo.setClipboard("test"); await meo.getClipboard();
    await meo.notify("preview", { beep: true, hud: true }); await meo.beep(); await meo.hudHide();
    await meo.focusWindow(); await meo.resizeWindow(660, 380);
    await meo.debug.drawBoxes([]); await meo.debug.clearOverlay();
    await meo.window.setKeepAwake(); await meo.window.ensureUnblocked();
    await meo.sidecar.health("test"); await meo.saveCapture("preview");
    meo.writeDataFile("a.txt", "preview"); meo.deleteDataFile("a.txt");
    return meo.cancelSchedule();
  `);
  assert.equal(outputs.result, false);
  await assert.rejects(runScriptBody(ctx, 'meo.device.createBackend("win32");'), /禁止/);
  await assert.rejects(runScriptBody(ctx, 'await meo.device.probeBackends();'), /禁止/);
  assert.deepEqual(calls, []);
});

test('unknown literal input modes and device names fail validation and runtime', async () => {
  for (const script of ['meo.setInputMode("foregrond")', 'const name="borwser"; meo.device.createBackend(name)']) {
    const report = validate({ ...newFlow('lint'), mode: 'script', script });
    assert.match(report.errors.join(' '), /未知输入模式|未知设备后端/);
    await assert.rejects(runScriptBody(context({}, false), script), /未知输入模式|未知设备后端/);
  }
  assert.equal(validate({ ...newFlow('lint'), mode: 'script', script: 'meo.setInputMode("background_msg");' }).ok, true);
});

test('unblock requires the bound HWND and maps logical point to client coordinates', async () => {
  const calls = [];
  const ctx = context({
    findWindow: async () => target,
    windowInfo: async () => target,
    ensureForegroundUnblocked: async (hwnd, point) => { calls.push([hwnd, point]); return { ok: true, unblocked: true }; },
  }, false);
  const { outputs } = await runScriptBody(ctx, 'return await meo.window.ensureUnblocked({x:3,y:12});');
  assert.equal(outputs.result.unblocked, true);
  await assert.rejects(runScriptBody(ctx, 'await meo.window.ensureUnblocked(null, {hwnd:77});'), /绑定不一致/);
  assert.deepEqual(calls, [[41, { x: 6, y: 24 }]]);
  const { sdk } = createMeoSdk(context({}, false));
  await assert.rejects(sdk.window.ensureUnblocked(), /未提供/);
  await assert.rejects(sdk.vision.roiDiffReset(), /未提供/);
});

test('missing perception providers do not manufacture observations, unrecognized settings fail lint', async () => {
  const { sdk } = createMeoSdk(context({}, false));
  for (const read of [sdk.vision.status, sdk.vision.forwardProbe, sdk.vision.estimateGroundHeight, sdk.vision.verticalMotionProbe, sdk.getKeyStates, sdk.regionDiff]) {
    await assert.rejects(read(), /未提供/);
  }
  for (const settings of [{ input_mode: 'forground' }, { execution_mode: 'child_sesion' }]) {
    const f = newFlow('invalid');
    Object.assign(f.settings, settings);
    assert.match(validate(f).errors.join(' '), /settings\.(input|execution)_mode/);
  }
});

test('resizing in the background does not activate, a lost window cannot be rebound by stale metadata', async () => {
  const calls = [];
  let shown = true;
  const host = {
    findWindow: async () => target, windowInfo: async () => shown ? target : null,
    resizeWindow: async (...args) => { calls.push(args); shown = false; return { ok: true }; },
    claimForeground: () => { throw Error('unexpected foreground claim'); },
  };
  const ctx = context(host, false);
  ctx.setInputMode('background_msg');
  await assert.rejects(runScriptBody(ctx, 'return await meo.resizeWindow(700, 400)'), /窗口刷新失败/);
  assert.equal(ctx.window, null);
  assert.deepEqual(calls, [[41, 700, 400, true, true]]);
  ctx.setInputMode('cdp');
  await assert.rejects(runScriptBody(ctx, 'return await meo.resizeWindow(700, 400)'), /CDP/);
  ctx.setInputMode('background_msg');
  await assert.rejects(handlers['window.resize'](ctx, {}, { clientWidth: 700, clientHeight: 400 }), /窗口刷新失败/);
  assert.equal(ctx.window, null);
  assert.equal(calls.length, 2);
});
