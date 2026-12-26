import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws');
const { createCdpHost } = require('../src/backend/cdp-host');
const { createRunAdmission } = require('../src/backend/run-admission');
const { createRealtimeController } = require('../src/engine/realtime-controller');
const { isStopError, StopRun } = require('../src/engine/primitives');
const { createStep, runInStep, cancelStep } = require('../src/engine/step-scope');
const cdp = require('../src/engine/cdp');
const wh = require('../src/engine/winhelper');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { newFlow } = require('../src/shared/flow');
const { createChildSessionAgentServer, createChildSessionManager } = require('../src/backend/child-session');

test('快速采样缺少来源前景或浏览器主帧证明时在策略执行前终止', async () => {
  for (const info of [undefined, {}, { source: 'cdp', isForeground: true }, { source: 'cdp', targetVerified: true, targetId: 'p', frameId: 'f' }]) {
    let acted = false;
    const sdk = { checkStop() {}, scan: async () => ({ results: { __meo_fg_guard: info } }), sleep: async () => {} };
    const controller = createRealtimeController(sdk, { maxTicks: 1, onTick() { acted = true; } });
    await assert.rejects(controller.run(), /缺少来源窗口|主帧身份缺失/);
    assert.equal(acted, false);
  }
});

test('CDP 同一页面独占，导航期间丢弃旧帧，停止后只允许配对释放', async () => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const target = { id: 'p', title: 'fixture', webSocketDebuggerUrl: endpoint.replace('http:', 'ws:') };
  const cfg = { endpoint, target: target.title };
  const sent = [];
  let actual = 'p', loader = 'l1', navigate = false, onVerify;
  server.on('connection', ws => {
    ws.on('message', msg => {
      const { id, method, params } = JSON.parse(msg);
      let result = {};
      if (method === 'Target.getTargetInfo') {
        onVerify?.();
        result = { targetInfo: { type: 'page', targetId: actual } };
      } else if (method === 'Page.getFrameTree') {
        result = { frameTree: { frame: { id: 'f', loaderId: loader } } };
      } else if (method === 'Page.captureScreenshot') {
        if (navigate) loader = 'l2';
        result = { data: 'fixture' };
      } else if (method === 'Runtime.evaluate') result = { result: { value: false } };
      else if (method.startsWith('Input.')) sent.push(params.type);
      ws.send(JSON.stringify({ id, result }));
    });
  });
  const runs = new Map();
  const admission = createRunAdmission(runs);
  function make(name) {
    const runtime = { abort: false, sleep: async () => { runtime.abort = true; throw new StopRun(); } };
    const run = { runtime, ownsResources: true, cdpTarget: target, record: { flow_name: name } };
    runs.set(name, run);
    return { run, host: createCdpHost({ run, admission }) };
  }
  try {
    const { run, host } = make('one');
    const session = await cdp.getSession(endpoint, '', target);
    const cursor = await host.cdpCursorState(cfg, { expectPointerLocked: false });
    assert.equal(cursor.targetId, 'p');
    assert.equal(cursor.loaderId, 'l1');
    assert.equal(cursor.matched, true);
    assert.equal(cursor.isForeground, undefined);
    await assert.rejects(host.cdpCursorState(cfg, { expectShowing: true }), /没有系统光标/);
    await assert.rejects(make('two').host.cdpMove(cfg, 10, 20), /正由任务/);
    navigate = true;
    await assert.rejects(session.verifiedCapture(), /导航/);
    await assert.rejects(host.cdpMove(cfg, 10, 20), /已过期/);
    await host.cdpCursorState(cfg);
    actual = 'other';
    await assert.rejects(host.cdpMove(cfg, 10, 20), /目标已变化/);
    actual = 'p';
    const step = createStep();
    onVerify = () => cancelStep(step);
    await assert.rejects(runInStep(step, () => host.cdpMove(cfg, 10, 20)), /步骤已取消/);
    onVerify = null;
    let cancelled = false;
    const originalConnect = session.ensureConnected;
    session.ensureConnected = async () => { cancelled = true; };
    await assert.rejects(cdp.guarded({ check: () => { if (cancelled) throw new StopRun(); } },
      () => session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown' })), isStopError);
    session.ensureConnected = originalConnect;
    assert.deepEqual(sent, []);
    await assert.rejects(host.cdpKey(cfg, 'a', 'tap', 0.05, 5), isStopError);
    assert.deepEqual(sent, ['keyDown', 'keyUp']);
    await assert.rejects(host.cdpText(cfg, 'late'), isStopError);
    assert.equal(sent.length, 2);
    run.runtime.abort = false;
    let release;
    await host.cdpKey(cfg, 'b', 'down', 0, 1, fn => { release = fn; });
    run.runtime.abort = true;
    await release();
    assert.deepEqual(sent, ['keyDown', 'keyUp', 'keyDown', 'keyUp']);
  } finally {
    cdp.closeAll();
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
  }
});

test('子会话代理 RPC 在来源 HWND 完成前景检查，控制器不把导入帧当成本机前景', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-guard-'));
  const storage = createStorage(tmp);
  const configStore = createConfigStore(tmp);
  const bridge = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
  const runner = createRunner({ storage, configStore, llm: { providerReady: () => false }, childSessionManager: bridge, broadcast() {} });
  const calls = [];
  const source = { hwnd: 7012, client_width: 180, client_height: 90, title: 'RemoteFixture' };
  const agent = createChildSessionAgentServer({
    host: '127.0.0.1', port: 0, token: 'fixture-guard',
    handlers: {
      findWindow: async () => source,
      windowInfo: async () => source,
      releaseAll: async () => ({ ok: true, released: [] }),
      capture: async () => { throw Error('unexpected local import'); },
      winhelperCall: async ({ cmd, params }) => {
        calls.push({ cmd, params });
        assert.equal(params.hwnd, source.hwnd);
        const state = { isForeground: true, matched: true, pointerLocked: false };
        if (cmd === 'cursor_state') return state;
        assert.equal(cmd, 'scan');
        assert.equal(params.mode, 'fast_screen');
        assert.equal(params.ephemeral, true);
        return { ok: true, results: Object.fromEntries(params.checks.map(c => [c.id, state])) };
      },
    },
  });
  try {
    const addr = await agent.start();
    bridge.saveConfig({ host: '127.0.0.1', port: addr.port, token: 'fixture-guard' });
    const flow = newFlow({ name: 'Remote', mode: 'script', window_title: source.title, supports_child_session: true });
    flow.script = `if (!(await meo.cursorState()).isForeground) throw Error('foreground');
      const r = await meo.rt.createController({ hz: 30, maxTicks: 2 }).run();
      if (r.ticks !== 2 || r.occludedTicks) throw Error('incorrect occlusion');`;
    await storage.saveFlow(flow, { snapshot: false });
    const started = await runner.start(flow.id, { dryRun: false, executionMode: 'child_session' });
    const result = await runner.waitRun(started.run_id);
    assert.equal(result.status, 'success', result.error);
    assert.deepEqual(calls.map(c => c.cmd), ['cursor_state', 'scan', 'scan']);
    assert.deepEqual(calls[1].params.checks, [{ id: '__meo_fg_guard', kind: 'cursor_state' }]);
  } finally {
    await runner.shutdown();
    await agent.stop();
    wh.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('actual Windows RPC rejects a destroyed HWND and distinguishes an existing background target', { skip: process.platform !== 'win32' }, async () => {
  const { spawn } = require('node:child_process');
  const { randomUUID } = require('node:crypto');
  const { createInterface } = require('node:readline');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-real-guard-'));
  const token = randomUUID();
  const agent = createChildSessionAgentServer({ host: '127.0.0.1', port: 0, token });
  const manager = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
  // Create the handle only. Never show, activate or capture the desktop.
  const proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Windows.Forms',
    '$form = New-Object System.Windows.Forms.Form',
    "$form.Text = 'MeoSourceGuard'",
    'try { [Console]::WriteLine($form.Handle.ToInt64()); [void][Console]::ReadLine() } finally { $form.Dispose() }',
  ].join('; ')], { windowsHide: true, timeout: 12000, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: proc.stdout });
  const done = once(proc, 'exit');
  proc.stdin.on('error', () => {});
  try {
    const [value] = await Promise.race([once(lines, 'line'), done.then(() => { throw new Error('window creation failed'); })]);
    const hwnd = Number(value);
    assert.ok(hwnd > 0);
    const addr = await agent.start();
    manager.saveConfig({ host: '127.0.0.1', port: addr.port, token, logoffOnAppExit: false });
    const bridge = manager.createBridge();
    const target = await bridge.windowInfo(hwnd);
    assert.equal(target.pid, proc.pid);
    assert.equal(target.title, 'MeoSourceGuard');
    const state = await bridge.cursorState({ hwnd });
    assert.equal(state.isForeground, false);
    assert.equal(state.ok, true);
    proc.stdin.end('\n');
    await done;
    await assert.rejects(bridge.cursorState({ hwnd }), /cursor_state|窗口已失效/);
  } finally {
    lines.close();
    if (proc.exitCode === null && !proc.killed) proc.kill();
    await done.catch(() => {});
    await manager.shutdown();
    await agent.stop();
    wh.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
