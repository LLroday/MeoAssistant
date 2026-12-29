import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { validate } = require('../src/shared/validation');
const { listRecipes } = require('../src/shared/sdk-registry');
const { NODE_TYPES } = require('../src/shared/nodes');
const { ExecContext, Executor, RunRuntime } = require('../src/engine/executor');
const { HANDLERS } = require('../src/engine/handlers');
const { createRunner } = require('../src/backend/runner');
const { createToolkit, TOOL_SCHEMAS } = require('../src/backend/tools');
const winhelper = require('../src/engine/winhelper');
const win = { hwnd: 42, title: 'Test', client_x: 300, client_y: 150, client_width: 960, client_height: 540 };
const receipt = activate => ({ ok: true, posted: true, effect: 'unverified', activate, mode: 'background_msg',
  rootHwnd: 42, targetHwnd: 43, localX: 30, localY: 40, foregroundChanged: false, cursorChanged: false });
const options = { input_mode: 'background_msg', activate: false, action: 'click', hwnd: 42, x: 100, y: 120,
  after_ms: 0, observe_ms: 150, include_image: false, include_keyframes: false, include_ocr: false };

async function isolated(fn) {
  const root = mkdtempSync(join(tmpdir(), 'meo-click-'));
  const calls = [];
  const count = name => calls.filter(x => x.name === name).length;
  const state = { reply: p => receipt(p.activate), diff: () => ({ meanDiff: 4 }) };
  const original = winhelper.call;
  let runner;
  try {
    winhelper.call = async (name, p = {}) => {
      calls.push({ name, p });
      if (name === 'find_window' || name === 'window_info') return win;
      if (name === 'bg_click') return state.reply(p);
      if (name === 'capture_client') return { captureId: count(name), width: 960, height: 540, png: 'mock', ...state.source?.(count(name)) };
      if (name === 'scan') return state.scan(p, count(name));
      if (name === 'region_diff') return state.diff();
      return { ok: true };
    };
    const storage = { DATA_DIR: root, loadFlow: async () => state.flow, validateFlow: validate,
      saveCaptureBase64: async () => ({ name: 'mock.jpg' }) };
    runner = createRunner({ storage, configStore: { getSettings: () => ({ focus_before_input: true }) }, registerHotkeys: false });
    const { runTool } = createToolkit({ runner });
    await fn({ runner, runTool, state, calls, count });
    for (const name of ['click', 'focus_window', 'mouse_move', 'capture_screen']) assert.equal(count(name), 0, name);
  } finally {
    try { if (runner) await runner.shutdown(); }
    finally {
      winhelper.call = original;
      rmSync(root, { recursive: true, force: true });
    }
  }
}

test('background click crosses worker and runner exactly once per request, default and false', () => isolated(async ({ runner, state, calls }) => {
  state.flow = newFlow({ name: 'test', mode: 'script', settings: { input_mode: 'background_msg' },
    target: { window_title: win.title, reference_width: 1920, reference_height: 1080 },
    script: `meo.setVar("receipt", await meo.click(200, 240, { mode:"background_msg", activate:false, fast:true, settleMs:0 }));
             await meo.click(200, 240, { jitterPx:0 });` });
  const { run_id } = await runner.start(state.flow.id);
  const result = await runner.waitRun(run_id);
  assert.equal(result.status, 'success', result.error);
  assert.deepEqual(result.variables.receipt, receipt(false));
  const posts = calls.filter(c => c.name === 'bg_click').map(c => c.p);
  assert.deepEqual(posts.map(p => [p.hwnd, p.x, p.y, p.activate]), [[42, 100, 120, false], [42, 100, 120, true]]);
  assert.equal(posts[0].settleMs, 0);
}));

test('legacy script channel aliases select the real route and dynamic conflicts stop before dispatch', () => isolated(async ({ runner, state, count }) => {
  state.flow = newFlow({ name: 'alias', mode: 'script', window_title: win.title,
    script: `const inputMode = meo.isChildSession ? 'foreground' : 'background_msg';
      await meo.click(12, 15, { inputMode });
      await meo.click(12, 15, { input_mode: 'background_msg', activate: false });
      await meo.click(12, 15, { mode: 'background_msg', input_mode: inputMode, inputMode });
      for (const key of ['foreground', 'bogus', null]) {
        let failed = false;
        try { await meo.click(12, 15, { inputMode, input_mode: key }); }
        catch (e) { failed = /冲突|未知点击通道/.test(e.message); }
        if (!failed) throw new Error('Expected route error');
      }` });
  const { run_id } = await runner.start(state.flow.id);
  const result = await runner.waitRun(run_id);
  assert.equal(result.status, 'success', result.error);
  assert.equal(count('bg_click'), 3);
}));

test('input.click publishes receipt, rejects unsafe routes before focus, never retries an uncertain post', async () => {
  const flow = newFlow({ window_title: win.title, settings: { input_mode: 'background_msg' } });
  const calls = [];
  const host = {
    emit() {}, async windowInfo() { return win; },
    claimForeground() { calls.push('claim'); }, async focusWindow() { calls.push('focus'); },
    async click() { calls.push('click'); }, async cdpClick() { calls.push('cdp'); },
    async bgClick(...args) { calls.push(args.at(-1).activate); return receipt(false); },
  };
  const make = executionMode => new ExecContext(new Executor(new RunRuntime({
    flow, host, executionMode, bgFallback: true, settings: { focus_before_input: true },
  }), host), flow, win);
  const ctx = make('local');
  const act = (context, inputMode) => HANDLERS['input.click'](context, { id: 'button' },
    { activate: false, focus: true, inputMode }, { x: 10, y: 20 });
  const good = await act(ctx, 'inherit');
  assert.equal(good.port, 'then');
  assert.deepEqual(good.outputs.receipt, receipt(false));
  for (const mode of ['foreground', 'cdp', 'bg_msg']) assert.equal((await act(ctx, mode)).port, 'failed');
  assert.equal((await act(make('child_session'), 'background_msg')).port, 'failed');
  host.bgClick = async () => { calls.push('lost'); throw new Error('lost'); };
  assert.equal((await act(ctx, 'background_msg')).port, 'failed');
  await assert.rejects(HANDLERS['input.click_until'](ctx, {}, { maxAttempts: 3 }, { x: 10, y: 20 }), /lost/);
  host.bgClick = async () => { calls.push('legacy'); return { posted: null }; };
  await assert.rejects(HANDLERS['input.click_until'](ctx, {}, { maxAttempts: 3 }, { x: 10, y: 20 }), /投递未知/);
  assert.deepEqual(calls, [false, 'lost', 'lost', 'legacy']);
});

test('MCP probes preserve receipt across failed sampling and release frames', () => isolated(async ({ runTool, state, calls, count }) => {
  assert.equal((await runTool('get_handoff_context')).capabilities.background_click_probe, true);
  for (const name of ['explore_action', 'probe_action_effect']) {
    const result = await runTool(name, options);
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(result.action.receipt, receipt(false));
    assert.equal(result.click_effect?.changed ?? result.effect_detected, true);
    const attempts = count('bg_click');
    for (const invalid of [{ action: 'key' }, { execution_mode: 'child_session' }, { execution_mode: 'chid_session' }, { input_mode: 'foreground' },
      { focus: true }, { x: -1 }, { y: 555 }, { hwnd: 0 }, { activate: 'false' }]) {
      assert.equal((await runTool(name, { ...options, ...invalid })).ok, false, JSON.stringify(invalid));
    }
    assert.equal(count('bg_click'), attempts);
  }
  state.diff = () => { throw new Error('invalid frame'); };
  const failed = await runTool('probe_action_effect', options);
  assert.equal(failed.ok, false);
  assert.equal(failed.effect_detected, null);
  assert.deepEqual(failed.action.receipt, receipt(false));
  state.reply = () => { throw new Error('PostMessageW failed'); };
  assert.match((await runTool('explore_action', options)).error, /PostMessageW/);
  state.reply = () => ({ ok: true, mode: 'background_msg' });
  const legacy = await runTool('explore_action', options);
  assert.equal(legacy.action.receipt.posted, null);
  assert.equal(legacy.action.receipt.effect, 'unverified');
  assert.equal(count('bg_click'), 5);
  for (const { name, p } of calls) if (name === 'capture_client') assert.equal(p.mode, 'background');
  assert.equal(count('release_capture'), count('capture_client'));
}));

test('background click probe never counts a reused WGC frame or a different source', () => isolated(async ({ state, runTool, count }) => {
  state.source = i => ({ requested_backend: 'wgc', effective_backend: 'wgc',
    source_frame: { session: 1, seq: 1, timestamp_ms: 1000, reused: i > 1 } });
  const args = { ...options, capture_mode: 'wgc' };
  const stale = await runTool('probe_action_effect', args);
  assert.equal(stale.effect_detected, null);
  assert.match(stale.error, /采样帧/);
  const n = count('capture_client');
  state.source = i => ({ requested_backend: 'wgc', effective_backend: i > n + 1 ? 'printwindow' : 'wgc' });
  const switched = await runTool('probe_action_effect', args);
  assert.equal(switched.effect_detected, null);
  assert.match(switched.error, /来源/);
  assert.equal(count('bg_click'), 2);
  assert.equal(count('region_diff'), 0);
  assert.equal(count('capture_client'), count('release_capture'));
}));

test('background click recipe performs one action and waits for distinct target observations', () => isolated(async ({ runner, runTool, state, count }) => {
  const { template } = (await runTool('get_recipe', { id: 'background_click_once' })).recipe;
  state.flow = newFlow({ ...template, param_values: { window_title: 'Test', x: 200, y: 240,
    before: '10,20,#ffffff,8', after: '10,20,#000000,8' } });
  state.scan = (p, i) => {
    assert.equal(p.mode, 'background');
    assert.equal(p.hwnd, win.hwnd);
    assert.equal(p.ephemeral, true);
    const target = [2, 4, 5].includes(i);
    return { results: { from: { matched: !target, totalCount: 1 }, to: { matched: target, totalCount: 1 } } };
  };
  const { run_id } = await runner.start(state.flow.id);
  const result = await runner.waitRun(run_id);
  assert.equal(result.status, 'success', result.error);
  assert.equal(count('bg_click'), 1);
  assert.equal(count('scan'), 5);
}));

test('background click discovery, recipe, node metadata and typed lints stay in sync', async () => {
  const { runTool } = createToolkit({ runner: { probeWindow: async () => ({ ok: true, input_tested: false }) } });
  assert.equal((await runTool('get_handoff_context')).capabilities.background_click_probe, false);
  const id = (await runTool('probe_window_background')).input_test_recipe;
  assert.ok(listRecipes('后台').recipes.some(r => r.id === id));
  const { inferFlowMinEngineVersion } = require('../src/backend/bundles');
  const template = (await runTool('get_recipe', { id })).recipe.template;
  assert.equal(validate(template).ok, true);
  assert.equal(inferFlowMinEngineVersion(template), '1.2.1');
  for (const name of ['explore_action', 'probe_action_effect']) {
    const props = TOOL_SCHEMAS.find(t => t.function.name === name).function.parameters.properties;
    assert.equal(props.activate.type, 'boolean');
    assert.ok(props.input_mode.enum.includes('background_msg'));
  }
  const meta = NODE_TYPES['input.click'];
  assert.equal(meta.props.find(p => p.id === 'activate').default, true);
  assert.ok(meta.dataOutputs.some(p => p.id === 'receipt'));
  const flow = newFlow({ window_title: win.title });
  const node = addNode(flow, 'input.click', 100, 100, 'test', { inputMode: 'foreground', activate: false });
  addEdge(flow, flow.nodes[0].id, 'out', node.id, 'in');
  assert.match(validate(flow).errors.join(), /activate/);
  node.values.inputMode = 'background_msg';
  assert.equal(validate(flow).ok, true);
  assert.equal(inferFlowMinEngineVersion(flow), '1.2.1');
  node.values.activate = true;
  assert.equal(inferFlowMinEngineVersion(flow), '0.1.0');
  delete node.values.activate;
  assert.equal(inferFlowMinEngineVersion(flow), '0.1.0');
  flow.edges.push({ source: node.id, sourceHandle: 'receipt' });
  assert.equal(inferFlowMinEngineVersion(flow), '1.2.1');
  for (const invalid of ['mode:"bad"', 'inputMode:"bad"', 'input_mode:null', 'mode:"foreground", inputMode:"background_msg"',
    'inputMode:"cdp", input_mode:"foreground"', 'actvate:false', 'activate:"false"', 'activate:false, input_mode:"cdp"']) {
    const script = 'const opts = {' + invalid + '}; await meo.click(1, 2, opts);';
    assert.match(validate(newFlow({ mode: 'script', script })).errors.join(), /meo.click/);
  }
});

test('native click rejects failed PostMessageW and releases any held button', () => {
  const cs = readFileSync(new URL('../tools/winhelper/InputOps.cs', import.meta.url), 'utf8');
  const body = cs.slice(cs.indexOf('object> BgClick('), cs.indexOf('object> BgMove('));
  assert.match(cs, /if \(PostMessageW\(hwnd, msg, wp, lp\)\) return;\s*int code = Marshal.GetLastWin32Error/);
  assert.doesNotMatch(body, /PostMessageW\(|FocusWindow\(|SendInput\(|SetCursorPos\(/);
  assert.match(body, /if \(activate\)\s*\{\s*PostBgActivate/);
  assert.equal(body.match(/finally \{ PostClickMessage\(target, msgs\[1\]/g)?.length, 2);
  assert.match(body, /"posted", true, "effect", "unverified"/);
});
