import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { listenHttp } = require('../src/backend/http/listen');
const { WebSocketServer } = require('ws');
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createRunner } = require('../src/backend/runner');
const cdp = require('../src/engine/cdp');
const winhelper = require('../src/engine/winhelper');

test('Background probe never treats a non-black sample as proof of input or changes the candidate mode', async () => {
  const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas');
  const tool = TOOL_SCHEMAS.find(t => t.function.name === 'probe_window_background');
  assert.match(tool.function.description, /input_tested=false/);
  const originalCall = winhelper.call;
  const runner = createRunner({ storage: {}, registerHotkeys: false, configStore: { getSettings: () => ({}) } });
  let reply;
  const calls = [];
  try {
    winhelper.call = async (method, params) => {
      calls.push(method);
      assert.deepEqual(params, { hwnd: 42, title: '' });
      return reply;
    };
    const probe = () => runner.probeWindow({ hwnd: 42 });
    for (const [recommended_mode, print_window_ok, minimized] of [
      ['background_msg', true, false], ['cdp', true, false], ['foreground', false, false], ['foreground', false, true],
    ]) {
      reply = { ok: true, recommended_mode, print_window_ok, minimized, note: '旧探针误判输入能力' };
      const result = await probe();
      assert.deepEqual(result, { ...reply, input_tested: false, note: result.note });
      assert.match(result.note, /未测试后台输入/);
      assert.match(result.note, /不会自动切换到前台/);
    }
    reply = { ok: true, input_tested: false, print_window_ok: true, note: '来自新版原生探针' };
    assert.deepEqual(await probe(), reply);
    reply = { ok: false, error: '未找到目标窗口' };
    assert.deepEqual(await probe(), reply);
    assert.deepEqual(calls, Array(6).fill('probe_window'));
  } finally {
    winhelper.call = originalCall;
    await runner.shutdown();
  }
});

test('Background input_mode=background_msg skips focusWindow, uses background capture & client-relative bgClick/bgKey', async () => {
  const flow = newFlow({ name: '后台消息测试', window_title: 'TestApp' });
  flow.settings.input_mode = 'background_msg';
  const start = flow.nodes[0];
  const click = addNode(flow, 'input.click', 240, 100, '后台点击', { x: 120, y: 80, focus: true });
  const key = addNode(flow, 'input.key', 480, 100, '后台按键', { key: 'esc', focus: true });
  addEdge(flow, start.id, 'out', click.id, 'in');
  addEdge(flow, click.id, 'then', key.id, 'in');

  const calls = [];
  const host = {
    emit() {},
    async findWindow(t) { return { hwnd: 4242, title: t || 'TestApp', client_x: 500, client_y: 300, client_width: 800, client_height: 600 }; },
    async windowInfo(hwnd) { return { hwnd, title: 'TestApp', client_x: 500, client_y: 300, client_width: 800, client_height: 600 }; },
    async focusWindow() { calls.push('focusWindow'); return true; },
    async click() { calls.push('fgClick'); return { ok: true }; },
    async bgClick(hwnd, x, y) { calls.push(['bgClick', hwnd, x, y]); return { ok: true }; },
    async bgKey(hwnd, k) { calls.push(['bgKey', hwnd, k]); return { ok: true }; },
    async captureClient(hwnd, mode) { calls.push(['capture', hwnd, mode]); return { captureId: 1, width: 800, height: 600 }; },
  };

  const rt = new RunRuntime({ runId: 'bg1', flow, settings: {}, dryRun: false, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(calls.includes('focusWindow'), false, 'background_msg must never steal foreground focus');
  assert.equal(calls.includes('fgClick'), false, 'background_msg must never call foreground SendInput');
  assert.deepEqual(calls[0], ['bgClick', 4242, 120, 80]);
  assert.deepEqual(calls[1], ['bgKey', 4242, 'esc']);
});

test('Parallel Runner: two background flows on different targets run concurrently; same-target & dual-foreground are blocked', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-parallel-'));
  const origCall = winhelper.call;
  let runner = null;
  // Keep fixture flows alive until admission checks finish, independent of host load.
  let releaseFlows;
  const admissionChecked = new Promise(resolve => { releaseFlows = resolve; });
  try {
    // Mock winhelper.call for deterministic parallel scheduling test without touching real desktop
    const mockHwnds = new Map();
    winhelper.call = async (method, params = {}) => {
      if (method === 'find_window') {
        const t = String(params.title || 'Mock');
        if (t.startsWith('MockAdmissionBarrier_')) await admissionChecked;
        if (!mockHwnds.has(t)) mockHwnds.set(t, 1000 + mockHwnds.size);
        return { hwnd: mockHwnds.get(t), title: t, client_x: 0, client_y: 0, client_width: 800, client_height: 600 };
      }
      return { ok: true };
    };
    const storage = createStorage(tmpDir);
    const configStore = createConfigStore(tmpDir);
    runner = createRunner({ storage, configStore, llm: { providerReady: () => false }, broadcast() {} });

    const makeScriptFlow = async (name, winTitle, inputMode) => {
      const f = newFlow({ name, window_title: winTitle, mode: 'script' });
      f.settings.input_mode = inputMode;
      f.script = `
        meo.setVar("started", Date.now());
        await meo.findWindow('MockAdmissionBarrier_${winTitle}');
        meo.setVar("finished", Date.now());
      `;
      return storage.saveFlow(f, { snapshot: false });
    };

    const flowBgA = await makeScriptFlow('后台流A', 'WinA_Mock_Unique', 'background_msg');
    const flowBgB = await makeScriptFlow('后台流B', 'WinB_Mock_Unique', 'background_msg');
    const flowBgA2 = await makeScriptFlow('后台流A冲突', 'WinA_Mock_Unique', 'background_msg');
    const flowFg1 = await makeScriptFlow('前台流1', 'WinC_Mock_Unique', 'foreground');
    const flowFg2 = await makeScriptFlow('前台流2', 'WinD_Mock_Unique', 'foreground');

    // 1. Start two background flows on different targets concurrently
    const rA = await runner.start(flowBgA.id, { dryRun: false });
    const rB = await runner.start(flowBgB.id, { dryRun: false });
    assert.equal(runner.activeRuns().length, 2, 'Two background flows must run in parallel');

    // 2. Starting another flow targeting the same window title as flowBgA must be rejected
    await assert.rejects(
      () => runner.start(flowBgA2.id, { dryRun: false }),
      /正由任务/,
    );

    // 3. Starting one foreground flow alongside the two background flows must SUCCEED
    const rFg1 = await runner.start(flowFg1.id, { dryRun: false });
    assert.equal(runner.activeRuns().length, 3, '1 foreground + 2 background flows can run concurrently');

    // 4. Starting a second foreground flow while flowFg1 is active must be rejected
    await assert.rejects(
      () => runner.start(flowFg2.id, { dryRun: false }),
      /前台物理键鼠任务/,
    );

    releaseFlows();
    // Wait for all 3 to complete cleanly
    const deadline = Date.now() + 5000;
    while (runner.activeRuns().length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(runner.activeRuns().length, 0);
    assert.equal(runner.getRun(rA.run_id).status, 'success');
    assert.equal(runner.getRun(rB.run_id).status, 'success');
    assert.equal(runner.getRun(rFg1.run_id).status, 'success');
  } finally {
    releaseFlows();
    try { if (runner) await runner.shutdown(); } catch { /* ignore */ }
    winhelper.call = origCall;
    try { winhelper.shutdown(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('CDP Engine: connects to mock DevTools endpoint, captures PNG into winhelper.import_capture & dispatches mouse/key', async () => {
  // 1x1 red PNG base64
  const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const dispatched = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const addr = server.address();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        {
          id: 'tab_cloud_1',
          type: 'page',
          title: '云·蓝色星原 - 云游戏',
          url: 'https://cloud.example/game',
          webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/tab_cloud_1`,
        },
      ]));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, path: '/devtools/page/tab_cloud_1' });
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      dispatched.push({ method: msg.method, params: msg.params });
      if (msg.method === 'Page.captureScreenshot') {
        ws.send(JSON.stringify({ id: msg.id, result: { data: TINY_PNG_B64 } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });

  await listenHttp(server, '127.0.0.1');
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}`;

  try {
    const targets = await cdp.listTargets(endpoint);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].id, 'tab_cloud_1');

    const sess = await cdp.getSession(endpoint, '蓝色星原');
    const shot = await sess.captureScreenshot();
    assert.equal(shot.data, TINY_PNG_B64);

    // Import CDP PNG into native winhelper.exe and read pixel via C# engine!
    const imp = await winhelper.call('import_capture', { data: shot.data }, 10000);
    assert.equal(imp.ok, true);
    assert.equal(imp.width, 1);
    assert.equal(imp.height, 1);
    const px = await winhelper.call('read_pixel', { captureId: imp.captureId, x: 0, y: 0 }, 5000);
    assert.ok(px.r >= 250 && px.g <= 5, `expected red pixel, got rgb(${px.r},${px.g},${px.b})`);

    await sess.click(320, 240, 'left', false, 0.01);
    await sess.key('esc', 'tap', 0.01, 1);

    const methods = dispatched.map((d) => d.method);
    assert.ok(methods.includes('Page.captureScreenshot'));
    assert.ok(methods.includes('Input.dispatchMouseEvent'));
    assert.ok(methods.includes('Input.dispatchKeyEvent'));
  } finally {
    cdp.closeAll();
    wss.close();
    server.close();
    winhelper.shutdown();
  }
});

test('Background window.check/window.focus skip focusWindow, pass noActivate=true, and input.click_until respects bgFallback', async () => {
  const flow = newFlow({ name: '后台窗口与单步降级测试', window_title: 'Switching Heroes' });
  flow.settings.input_mode = 'background_msg';
  const start = flow.nodes[0];
  const wCheck = addNode(flow, 'window.check', 200, 100, '检测窗口', {
    title: 'Switching Heroes', focus: true, setAsTarget: true, clientWidth: 1812, clientHeight: 1017,
  });
  const wFocus = addNode(flow, 'window.focus', 420, 100, '绑定窗口', {
    title: 'Switching Heroes', timeout: 2, setAsTarget: true,
  });
  const clickUntil = addNode(flow, 'input.click_until', 640, 100, '点击直到像素匹配', {
    x: 949, y: 838, focus: true, verify: 'pixels_match', verifyValue: '10,10,#ffffff,10',
    maxAttempts: 3, retryInterval: 0.2, afterClickWait: 0.01, settleDelay: 0,
  });
  addEdge(flow, start.id, 'out', wCheck.id, 'in');
  addEdge(flow, wCheck.id, 'found', wFocus.id, 'in');
  addEdge(flow, wFocus.id, 'then', clickUntil.id, 'in');

  const makeMockHost = () => {
    const calls = [];
    const host = {
      emit() {},
      async findWindow() { return { hwnd: 7777, title: 'Switching Heroes', client_x: 10, client_y: 20, client_width: 1200, client_height: 800 }; },
      async windowInfo(hwnd) { return { hwnd, title: 'Switching Heroes', client_x: 10, client_y: 20, client_width: 1812, client_height: 1017 }; },
      async focusWindow() { calls.push('focusWindow'); return true; },
      async sendToBack(hwnd) { calls.push(['sendToBack', hwnd]); return true; },
      async resizeWindow(hwnd, w, h, restore, noActivate) { calls.push(['resizeWindow', hwnd, w, h, !!noActivate]); return { ok: true, resized: true, client_width: w, client_height: h }; },
      async captureClient(hwnd, mode) { calls.push(['capture', mode]); return { captureId: 1, width: 1812, height: 1017 }; },
      async checkPixels() { return { matched: false, matchedCount: 0 }; },
      async bgClick(hwnd, x, y) { calls.push(['bgClick', hwnd, x, y]); return { ok: true }; },
      async click(x, y, button, double, hold, meta) { calls.push(['fgClick', meta?.occlusionPolicy || '', !!meta?.restoreBackground]); return { ok: true }; },
    };
    return { calls, host };
  };

  // 1. bgFallback=false (pure strict background): zero focusWindow, zero fgClick even when all 3 attempts fail
  const m1 = makeMockHost();
  const rt1 = new RunRuntime({ runId: 'bg_strict', flow, settings: { step_delay_ms: 0 }, dryRun: false, host: m1.host, inputMode: 'background_msg', bgFallback: false });
  await new Executor(rt1, m1.host).runTop(flow);
  assert.equal(m1.calls.includes('focusWindow'), false, 'strict background must never steal focus');
  assert.equal(m1.calls.some((c) => Array.isArray(c) && c[0] === 'fgClick'), false, 'strict background must never fall back to fgClick');
  assert.deepEqual(m1.calls.find((c) => Array.isArray(c) && c[0] === 'resizeWindow'), ['resizeWindow', 7777, 1812, 1017, true]);
  assert.deepEqual(m1.calls.find((c) => Array.isArray(c) && c[0] === 'sendToBack'), ['sendToBack', 7777]);
  assert.equal(m1.calls.filter((c) => Array.isArray(c) && c[0] === 'bgClick').length, 3);
  assert.ok(m1.calls.some((c) => Array.isArray(c) && c[0] === 'capture' && c[1] === 'background'));

  // 2. bgFallback=true (bg_first): first 2 attempts are pure bgClick, 3rd attempt falls back with topmost_raise + restoreBackground
  const m2 = makeMockHost();
  const rt2 = new RunRuntime({ runId: 'bg_first', flow, settings: { step_delay_ms: 0 }, dryRun: false, host: m2.host, inputMode: 'background_msg', bgFallback: true });
  await new Executor(rt2, m2.host).runTop(flow);
  assert.equal(m2.calls.filter((c) => Array.isArray(c) && c[0] === 'bgClick').length, 2, 'bg_first tries 2 background clicks first');
  const fgCalls = m2.calls.filter((c) => Array.isArray(c) && c[0] === 'fgClick');
  assert.equal(fgCalls.length, 1, 'bg_first falls back on the 3rd attempt');
  assert.deepEqual(fgCalls[0], ['fgClick', 'topmost_raise', true], 'bg_first fallback must use topmost_raise + restoreBackground');
  assert.equal(m2.calls.includes('focusWindow'), false, 'bg_first fallback must not clobber origFg with focusWindow before Click');
  assert.equal(rt2.inputMode, 'background_msg', 'single-step fallback keeps runtime in background_msg');
});

test('Switching Heroes lottery suite: all 5 flows validate and bg_preference branches configure runtime & load-switch.ps1 properly', async (t) => {
  const dataDir = path.resolve(process.cwd(), 'data');
  if (!fs.existsSync(path.join(dataDir, 'flows', 'flow_45aa5bbeec.json'))) {
    return t.skip('Local flow fixtures not present');
  }
  const storage = createStorage(dataDir);
  const { evaluate, exprSource } = require('../src/shared/expr');

  const ids = ['flow_45aa5bbeec', 'flow_6aa47df411', 'flow_4a50102b35', 'flow_cf37669e8d', 'flow_26f4966a86'];
  for (const id of ids) {
    const f = await storage.loadFlow(id);
    assert.ok(f, `${id} must exist`);
    const rep = await storage.validateFlow(f);
    assert.equal(rep.ok, true, `${id} validation errors: ${rep.errors.join('; ')}`);
    const bgOpt = (f.options || []).find((o) => o.key === 'bg_preference');
    assert.ok(bgOpt, `${id} must declare bg_preference option`);
    assert.equal(bgOpt.label, '前台占用策略');
    assert.equal(f.supports_child_session, true, `${id} must support child_session`);
    assert.equal(f.settings?.input_mode, 'foreground');
    assert.equal(f.settings?.occlusion_policy, 'penetrate_msg');
  }

  // Verify strategy switch branch execution in flow_45aa5bbeec
  const mainFlow = await storage.loadFlow('flow_45aa5bbeec');
  // Create a trimmed copy that stops right after branch convergence into n_45aa_10
  const runBranch = async (bgPref, executionMode = 'local') => {
    const clone = JSON.parse(JSON.stringify(mainFlow));
    const n10 = clone.nodes.find((n) => n.id === 'n_45aa_10');
    n10.type = 'control.end';
    n10.values = { status: 'success' };
    clone.edges = clone.edges.filter((e) => e.source !== 'n_45aa_10');
    const host = { emit() {}, async findWindow() { return null; } };
    const rt = new RunRuntime({ runId: `sh_${bgPref}_${executionMode}`, flow: clone, settings: { step_delay_ms: 0 }, dryRun: true, host, options: { bg_preference: bgPref }, executionMode });
    const res = await new Executor(rt, host).runTop(clone);
    assert.equal(res.status, 'success');
    return rt;
  };

  const rtBgFirst = await runBranch('bg_first', 'local');
  assert.equal(rtBgFirst.inputMode, 'background_msg');
  assert.equal(rtBgFirst.bgFallback, true);
  assert.equal(rtBgFirst.variables.bg_mode_active, true);

  const rtBgStrict = await runBranch('bg_strict', 'local');
  assert.equal(rtBgStrict.inputMode, 'background_msg');
  assert.equal(rtBgStrict.bgFallback, false);
  assert.equal(rtBgStrict.variables.bg_mode_active, true);

  const rtFg = await runBranch('foreground', 'local');
  assert.equal(rtFg.inputMode, 'foreground');
  assert.equal(rtFg.bgFallback, false);
  assert.equal(rtFg.variables.bg_mode_active, false);

  // In child_session mode, even bg_first/bg_strict automatically promote to isolated foreground
  const rtChild = await runBranch('bg_first', 'child_session');
  assert.equal(rtChild.inputMode, 'foreground');
  assert.equal(rtChild.bgFallback, false);
  assert.equal(rtChild.variables.bg_mode_active, false);

  // Verify load-switch.ps1 command expressions pass -Background iff local && not foreground
  const restartNode = mainFlow.nodes.find((n) => n.id === 'n_45aa_158');
  assert.ok(restartNode?.values?.command?.startsWith('='));
  const cmdBg = evaluate(exprSource(restartNode.values.command), { opt: { bg_preference: 'bg_first' }, is_child_session: false });
  const cmdFg = evaluate(exprSource(restartNode.values.command), { opt: { bg_preference: 'foreground' }, is_child_session: false });
  const cmdChild = evaluate(exprSource(restartNode.values.command), { opt: { bg_preference: 'bg_first' }, is_child_session: true });
  assert.ok(cmdBg.includes('-Background'), `expected -Background in ${cmdBg}`);
  assert.ok(!cmdFg.includes('-Background'), `expected no -Background in ${cmdFg}`);
  assert.ok(!cmdChild.includes('-Background'), `expected no -Background in child_session: ${cmdChild}`);

  // Verify n_45aa_183 hard coin-deduction gate prevents ineffective clicks from counting as pulls
  const gateNode = mainFlow.nodes.find((n) => n.id === 'n_45aa_183');
  assert.ok(gateNode, 'n_45aa_183 coin-deduction gate must exist');
  const { ExecContext } = require('../src/engine/executor');
  const { effectiveOptions } = require('../src/shared/options');
  const makeGateHost = (rereadCoinText) => ({
    emit() {},
    async findWindow() { return { hwnd: 99, title: 'Switching Heroes', client_x: 0, client_y: 0, client_width: 1812, client_height: 1017 }; },
    async windowInfo(hwnd) { return { hwnd, title: 'Switching Heroes', client_x: 0, client_y: 0, client_width: 1812, client_height: 1017 }; },
    async captureClient() { return { captureId: 1, width: 1812, height: 1017 }; },
    async ocrCapture() { return { ok: true, lines: [{ text: String(rereadCoinText), x: 10, y: 10 }] }; },
  });

  // Case 1: Ineffective click (coins 100 -> 100) must NOT increment pulls_this_round or set dirty_since_save
  const hostNoOp = makeGateHost('100');
  const rtNoOp = new RunRuntime({ runId: 'gate_noop', flow: mainFlow, settings: { step_delay_ms: 0 }, dryRun: true, host: hostNoOp });
  rtNoOp.variables = { coins_before: 100, coins_after: 100, pulls_this_round: 0, no_effect_streak: 0, dirty_since_save: false, round_error: false };
  const exNoOp = new Executor(rtNoOp, hostNoOp);
  const ctxNoOp = new ExecContext(exNoOp, mainFlow, null, false, null, null, effectiveOptions(mainFlow, {}));
  const out1 = await exNoOp.executeNode(ctxNoOp, gateNode);
  assert.equal(out1.port, 'false', 'first ineffective click returns false to retry');
  assert.equal(rtNoOp.variables.pulls_this_round, 0, 'ineffective click must not count as a pull');
  assert.equal(rtNoOp.variables.dirty_since_save, false, 'ineffective click must not dirty save state');
  assert.equal(rtNoOp.variables.no_effect_streak, 1);
  assert.equal(rtNoOp.variables.round_error, false);

  // Case 2: 3rd consecutive ineffective click escalates to round_error (self-heal), NOT a pull or silent reload
  rtNoOp.variables.no_effect_streak = 2;
  const out3 = await exNoOp.executeNode(ctxNoOp, gateNode);
  assert.equal(out3.port, 'failed', '3rd consecutive ineffective click routes to failed/self-heal');
  assert.equal(rtNoOp.variables.pulls_this_round, 0);
  assert.equal(rtNoOp.variables.round_error, true);

  // Case 3: Real coin deduction (100 -> 98) resets no_effect_streak, marks dirty, and increments pulls_this_round by 1
  const hostReal = makeGateHost('98');
  const rtReal = new RunRuntime({ runId: 'gate_real', flow: mainFlow, settings: { step_delay_ms: 0 }, dryRun: true, host: hostReal });
  rtReal.variables = { coins_before: 100, coins_after: 98, pulls_this_round: 0, no_effect_streak: 2, dirty_since_save: false, round_error: false };
  const exReal = new Executor(rtReal, hostReal);
  const ctxReal = new ExecContext(exReal, mainFlow, null, false, null, null, effectiveOptions(mainFlow, {}));
  const outReal = await exReal.executeNode(ctxReal, gateNode);
  assert.equal(outReal.port, 'true');
  assert.equal(rtReal.variables.pulls_this_round, 1);
  assert.equal(rtReal.variables.no_effect_streak, 0);
  assert.equal(rtReal.variables.dirty_since_save, true);
});
