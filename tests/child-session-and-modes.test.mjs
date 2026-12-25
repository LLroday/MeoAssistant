import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow, normalizeFlow, flowSummary, addNode, addEdge } = require('../src/shared/flow');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createRunner } = require('../src/backend/runner');
const { createAutoTaskManager } = require('../src/backend/auto-tasks');
const {
  sanitizeChildConfig,
  resolveAgentNodeRuntime,
  createChildSessionAgentServer,
  createChildSessionManager,
} = require('../src/backend/child-session');
const { startBackendServer } = require('../src/backend/server');
const winhelper = require('../src/engine/winhelper');

function makeTinyPngBase64(w = 32, h = 24, r = 40, g = 180, b = 120) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    const rowStart = y * (w * 3 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < w; x += 1) {
      const p = rowStart + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

test('Flow schema defaults to foreground click-through, local mode, and supports_child_session=true', () => {
  const f1 = newFlow({ name: '通用办公任务' });
  assert.equal(f1.supports_child_session, true);
  assert.equal(f1.settings.input_mode, 'foreground');
  assert.equal(f1.settings.occlusion_policy, 'penetrate_msg');
  assert.equal(f1.settings.execution_mode, 'local');
  assert.equal(flowSummary(f1).supports_child_session, true);
  assert.equal(flowSummary(f1).execution_mode, 'local');

  const f2 = newFlow({ name: '本机专属任务', supports_child_session: false, settings: { execution_mode: 'child_session' } });
  const norm2 = normalizeFlow(f2);
  assert.equal(norm2.supports_child_session, false);
  assert.equal(norm2.settings.execution_mode, 'local', 'unsupported flow must coerce execution_mode back to local');
  assert.equal(flowSummary(norm2).supports_child_session, false);
});

test('Native Child Session Host --check-env returns structured Windows environment diagnostics', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cs-env-'));
  const mgr = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
  try {
    const env = await mgr.checkEnvironment();
    assert.equal(typeof env.osVersion, 'string');
    assert.equal(typeof env.is64Bit, 'boolean');
    assert.equal(typeof env.wtsChildSessionsEnabled, 'boolean');
    assert.equal(typeof env.rdpGpuEnabled, 'boolean');
    assert.equal(typeof env.allowBlankPasswordRdp, 'boolean');
    assert.equal(typeof env.hasCrossDeviceResume, 'boolean');
    assert.equal(typeof env.crossDeviceResumeEnabled, 'boolean');
    assert.equal(typeof env.allPassed, 'boolean');
    assert.ok(env.termService && typeof env.termService.running === 'boolean');
    assert.ok(env.scheduleService && typeof env.scheduleService.running === 'boolean');
    if (process.platform === 'win32') {
      assert.equal(env.ok, true);
      assert.equal(env.is64Bit, true);
    }

    // Verify Electron-safe runtime resolver & default popup protection config
    const rt = resolveAgentNodeRuntime();
    assert.ok(rt && typeof rt.exe === 'string' && rt.exe.length > 0);
    const defCfg = sanitizeChildConfig({});
    assert.equal(defCfg.autoDismissSystemPopups, true);
    assert.equal(defCfg.suppressCrossDevicePopup, true);
    assert.ok(defCfg.closeApps.includes('CrossDeviceResume.exe'));
  } finally {
    await mgr.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Runner child_session mode proxies window/capture/input via Child Session Agent, coexists with local foreground, and enforces flow support', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cs-run-'));
  const calls = [];
  const samplePng = makeTinyPngBase64(48, 32, 20, 140, 220);

  const agent = createChildSessionAgentServer({
    host: '127.0.0.1',
    port: 0,
    token: 'cs_test_secret',
    watchdogTimeoutMs: 5000,
    handlers: {
      findWindow: async (p) => {
        calls.push(['findWindow', p.title]);
        return { hwnd: 9001, title: p.title || 'ChildDesktopApp', client_x: 10, client_y: 20, client_width: 48, client_height: 32 };
      },
      windowInfo: async (p) => ({ hwnd: p.hwnd, title: 'ChildDesktopApp', client_x: 10, client_y: 20, client_width: 48, client_height: 32 }),
      focusWindow: async (p) => { calls.push(['focusWindow', p.hwnd]); return { ok: true }; },
      capture: async () => {
        calls.push(['capture']);
        return { ok: true, image: samplePng, width: 48, height: 32, title: 'ChildDesktopApp' };
      },
      click: async (p) => { calls.push(['click', p.x, p.y]); return { ok: true }; },
      key: async (p) => { calls.push(['key', p.key, p.mode || p.action]); return { ok: true }; },
      releaseAll: async () => { calls.push(['releaseAll']); return { ok: true, released: ['w'] }; },
    },
  });

  let runner, csMgr;
  try {
    const addr = await agent.start();
    const storage = createStorage(tmp);
    const configStore = createConfigStore(tmp);
    csMgr = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
    csMgr.saveConfig({ host: '127.0.0.1', port: addr.port, token: 'cs_test_secret' });

    runner = createRunner({
      storage,
      configStore,
      llm: { providerReady: () => false },
      broadcast() {},
      childSessionManager: csMgr,
    });

    // 1) Blueprint flow running in child_session mode (Desktop Productivity / Strategy App scenario)
    const csFlow = newFlow({ name: '子会话自动化流程', window_title: 'ChildDesktopApp', supports_child_session: true });
    const start = csFlow.nodes[0];
    const click = addNode(csFlow, 'input.click', 220, 120, '点击按钮', { x: 15, y: 12, focus: true });
    const key = addNode(csFlow, 'input.key', 440, 120, '按住移动键', { key: 'w', mode: 'down', focus: false });
    addEdge(csFlow, start.id, 'out', click.id, 'in');
    addEdge(csFlow, click.id, 'then', key.id, 'in');
    await storage.saveFlow(csFlow, { snapshot: false });

    const started = await runner.start(csFlow.id, { dryRun: false, executionMode: 'child_session' });
    assert.equal(started.execution_mode, 'child_session');
    const finished = await runner.waitRun(started.run_id);
    assert.equal(finished.status, 'success', `child_session run failed: ${finished.error}`);
    assert.equal(finished.execution_mode, 'child_session');
    assert.ok(calls.some((c) => c[0] === 'findWindow' && c[1] === 'ChildDesktopApp'));
    assert.ok(calls.some((c) => c[0] === 'click' && c[1] === 25 && c[2] === 32)); // client_x(10)+15, client_y(20)+12
    assert.ok(calls.some((c) => c[0] === 'key' && c[1] === 'w' && c[2] === 'down'));
    assert.ok(calls.some((c) => c[0] === 'releaseAll'), 'child_session must release held keys on completion');
    assert.deepEqual(agent.getHeldKeys(), [], 'held keys must be cleared after run completion');

    // 2) Flow with supports_child_session=false must be rejected in child_session mode
    const localOnlyFlow = newFlow({ name: '仅本机流程', mode: 'script', supports_child_session: false });
    localOnlyFlow.script = 'await meo.sleep(0.05);';
    await storage.saveFlow(localOnlyFlow, { snapshot: false });
    await assert.rejects(
      () => runner.start(localOnlyFlow.id, { dryRun: false, executionMode: 'child_session' }),
      /未开启子会话支持/,
    );

    // 3) Parallel coexistence: 1 local foreground flow + 1 child_session flow can run concurrently!
    //    Meanwhile, a 2nd child_session flow is rejected because Windows allows 1 active child session.
    //    NOTE: the sleep window must survive `node --test` running test FILES in parallel (the OCR /
    //    VisionPro suites spawn native sidecars on the same box); 0.35s was routinely overtaken by the
    //    child_session `runner.start()` round-trip under load, making this assertion flaky.
    const slowLocal = newFlow({ name: '本机前台长任务', mode: 'script', supports_child_session: true });
    slowLocal.script = 'await meo.sleep(1.2);';
    await storage.saveFlow(slowLocal, { snapshot: false });

    const slowChild1 = newFlow({ name: '子会话任务1', mode: 'script', supports_child_session: true });
    slowChild1.script = 'await meo.sleep(1.2);';
    await storage.saveFlow(slowChild1, { snapshot: false });

    const slowChild2 = newFlow({ name: '子会话任务2', mode: 'script', supports_child_session: true });
    slowChild2.script = 'await meo.sleep(0.1);';
    await storage.saveFlow(slowChild2, { snapshot: false });

    const rLocal = await runner.start(slowLocal.id, { dryRun: false, executionMode: 'local' });
    const rChild1 = await runner.start(slowChild1.id, { dryRun: false, executionMode: 'child_session' });
    assert.equal(runner.activeRuns().length, 2, '1 local foreground + 1 child_session flow must coexist concurrently');

    await assert.rejects(
      () => runner.start(slowChild2.id, { dryRun: false, executionMode: 'child_session' }),
      /Windows 子会话内已有任务/,
    );

    await Promise.all([runner.waitRun(rLocal.run_id), runner.waitRun(rChild1.run_id)]);

    // 4) Disconnected agent guard (when autoConnectOnRun is explicitly disabled)
    await agent.stop();
    csMgr.saveConfig({ autoConnectOnRun: false });
    await assert.rejects(
      () => runner.start(csFlow.id, { dryRun: false, executionMode: 'child_session' }),
      /子会话代理未连接/,
    );
  } finally {
    await runner?.shutdown();
    await csMgr?.shutdown();
    await agent.stop();
    winhelper.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AutoTasks compute supports_child_session from step flows & REST API propagates execution_mode cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cs-at-'));
  const samplePng = makeTinyPngBase64(32, 24);
  const agent = createChildSessionAgentServer({
    host: '127.0.0.1',
    port: 0,
    token: 'at_cs_tok',
    handlers: {
      capture: async () => ({ ok: true, image: samplePng, width: 32, height: 24 }),
      releaseAll: async () => ({ ok: true, released: [] }),
    },
  });

  let srv = null;
  try {
    const addr = await agent.start();
    srv = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir: tmp, projectRoot: process.cwd() });
    const req = async (method, urlPath, body = null) => {
      const res = await fetch(`${srv.baseUrl}${urlPath}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, data: await res.json() };
    };

    // Configure child-session manager to point at our mock agent
    const cfgRes = await req('PUT', '/api/child-session/config', {
      host: '127.0.0.1',
      port: addr.port,
      token: 'at_cs_tok',
      resolution: '1920x1080',
      fps: 30,
    });
    assert.equal(cfgRes.status, 200);
    assert.equal(cfgRes.data.status.connected, true);

    // Create 1 supported flow (default true) and 1 unsupported flow (explicit false)
    const fSup = await req('POST', '/api/flows', {
      name: '支持子会话的脚本',
      mode: 'script',
      script: 'meo.setVar("done", 1);',
    });
    assert.equal(fSup.status, 200);
    assert.equal(fSup.data.flow.supports_child_session, true);

    const fNoSup = await req('POST', '/api/flows', {
      name: '仅本机运行脚本',
      mode: 'script',
      supports_child_session: false,
      script: 'meo.setVar("done", 2);',
    });
    assert.equal(fNoSup.status, 200);
    assert.equal(fNoSup.data.flow.supports_child_session, false);

    // AutoTask A: only supported flow -> supports_child_session=true
    const atA = await req('POST', '/api/auto-tasks', {
      name: '可子会话自动任务',
      steps: [{ type: 'flow', flow_id: fSup.data.flow.id, flow_name: fSup.data.flow.name }],
    });
    assert.equal(atA.status, 201);
    assert.equal(atA.data.task.supports_child_session, true);

    // Run AutoTask A in child_session mode with wait=true
    const runA = await req('POST', `/api/auto-tasks/${encodeURIComponent(atA.data.task.id)}/run`, {
      execution_mode: 'child_session',
      wait: true,
    });
    assert.equal(runA.status, 200);
    assert.equal(runA.data.record.status, 'success');
    assert.equal(runA.data.record.execution_mode, 'child_session');

    // AutoTask B: includes unsupported flow -> supports_child_session=false
    const atB = await req('POST', '/api/auto-tasks', {
      name: '混合仅本机自动任务',
      steps: [
        { type: 'flow', flow_id: fSup.data.flow.id, flow_name: fSup.data.flow.name },
        { type: 'flow', flow_id: fNoSup.data.flow.id, flow_name: fNoSup.data.flow.name },
      ],
    });
    assert.equal(atB.status, 201);
    assert.equal(atB.data.task.supports_child_session, false);
    assert.deepEqual(atB.data.task.child_session_unsupported_flows, ['仅本机运行脚本']);

    // Launching AutoTask B in child_session mode must fail cleanly with HTTP 400
    const runBChild = await req('POST', `/api/auto-tasks/${encodeURIComponent(atB.data.task.id)}/run`, {
      execution_mode: 'child_session',
      wait: true,
    });
    assert.equal(runBChild.status, 400);
    assert.match(runBChild.data.detail || '', /不支持子会话/);

    // Launching AutoTask B in local mode succeeds
    const runBLocal = await req('POST', `/api/auto-tasks/${encodeURIComponent(atB.data.task.id)}/run`, {
      execution_mode: 'local',
      wait: true,
    });
    assert.equal(runBLocal.status, 200);
    assert.equal(runBLocal.data.record.status, 'success');
    assert.equal(runBLocal.data.record.execution_mode, 'local');

    // Verify /api/child-session/check-env endpoint
    const envApi = await req('POST', '/api/child-session/check-env');
    assert.equal(envApi.status, 200);
    assert.equal(envApi.data.ok, true);
    assert.ok(envApi.data.env);
  } finally {
    if (srv) await srv.shutdown();
    await agent.stop().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GAP-23 & GAP-24: child_session routes runProgram to agent, promotes legacy background_msg to foreground, and exposes is_child_session', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cs-gap2324-'));
  const calls = [];
  const samplePng = makeTinyPngBase64(64, 48);

  const agent = createChildSessionAgentServer({
    host: '127.0.0.1',
    port: 0,
    token: 'gap2324_tok',
    handlers: {
      findWindow: async (p) => {
        calls.push(['findWindow', p.title]);
        return { hwnd: 9901, title: p.title || 'TargetApp', x: 0, y: 0, width: 64, height: 48, client_x: 0, client_y: 0, client_width: 64, client_height: 48 };
      },
      windowInfo: async () => ({ hwnd: 9901, title: 'TargetApp', x: 0, y: 0, width: 64, height: 48, client_x: 0, client_y: 0, client_width: 64, client_height: 48 }),
      focusWindow: async () => ({ ok: true }),
      capture: async (p) => {
        calls.push(['capture', p.mode]);
        return { ok: true, image: samplePng, width: 64, height: 48, title: 'TargetApp' };
      },
      click: async (p) => {
        calls.push(['click', p.x, p.y]);
        return { ok: true };
      },
      bgClick: async (p) => {
        calls.push(['bgClick', p.x, p.y]);
        return { ok: true };
      },
      runProgram: async (p) => {
        calls.push(['runProgram', p.command, Boolean(p.wait)]);
        return { ok: true, exitCode: 0, stdout: 'child-ok', stderr: '', session: 'child_session' };
      },
      releaseAll: async () => ({ ok: true, released: [] }),
    },
  });

  let runner, csMgr;
  try {
    const addr = await agent.start();
    const storage = createStorage(tmp);
    const configStore = createConfigStore(tmp);
    csMgr = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
    csMgr.saveConfig({ host: '127.0.0.1', port: addr.port, token: 'gap2324_tok' });
    runner = createRunner({
      storage,
      configStore,
      llm: { providerReady: () => false },
      broadcast: () => {},
      childSessionManager: csMgr,
    });

    // 1) Legacy script trying to downgrade to background_msg + capture_mode='background' + calling runProgram
    const legacyScript = newFlow({
      name: '旧后台脚本子会话自动升级',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: 'TargetApp', hwnd: 0 },
      settings: { input_mode: 'background_msg', capture_mode: 'background', occlusion_policy: 'penetrate_msg' },
    });
    legacyScript.script = [
      'meo.setVar("exec_mode", meo.executionMode);',
      'meo.setVar("is_cs", meo.isChildSession);',
      'meo.setInputMode("background_msg");',
      'const rp = await meo.runProgram("echo hello-child", { wait: true });',
      'meo.setVar("rp_out", rp.stdout);',
      'await meo.capture(true);',
      'await meo.click(12, 18, { mode: "background_msg" });',
    ].join('\n');
    await storage.saveFlow(legacyScript, { snapshot: false });

    const r1 = await runner.start(legacyScript.id, { dryRun: false, executionMode: 'child_session' });
    const fin1 = await runner.waitRun(r1.run_id);
    assert.equal(fin1.status, 'success', `expected success, got: ${fin1.error}`);
    assert.equal(fin1.variables.exec_mode, 'child_session');
    assert.equal(fin1.variables.is_cs, true);
    assert.equal(fin1.variables.rp_out, 'child-ok');
    assert.ok(calls.some((c) => c[0] === 'runProgram' && c[1] === 'echo hello-child' && c[2] === true), 'meo.runProgram must route via Child Session agent');
    assert.ok(calls.some((c) => c[0] === 'capture' && c[1] === 'fast_screen'), 'capture_mode=background/auto must auto-upgrade to fast_screen inside unobstructed Child Session (GAP-95)');
    assert.ok(calls.some((c) => c[0] === 'click' && c[1] === 12 && c[2] === 18), 'legacy background_msg click must auto-promote to foreground click inside Child Session');
    assert.equal(calls.some((c) => c[0] === 'bgClick'), false, 'must NOT downgrade to bgClick inside Child Session');

    // 2) Blueprint expression `is_child_session` + `system.run_program` node routes through Child Session agent
    const bp = newFlow({ name: '蓝图表达式与启动路由', mode: 'blueprint', supports_child_session: true });
    bp.nodes = [
      { id: 'n_start', type: 'control.start', x: 0, y: 0, title: '开始', values: {} },
      { id: 'n_rp', type: 'system.run_program', x: 200, y: 0, title: '启动测试', values: { command: "=is_child_session ? 'launch-in-child' : 'launch-in-local'", wait: true, timeout: 10 } },
      { id: 'n_end', type: 'control.end', x: 400, y: 0, title: '完成', values: {} },
    ];
    bp.edges = [
      { id: 'e1', source: 'n_start', sourceHandle: 'out', target: 'n_rp', targetHandle: 'in' },
      { id: 'e2', source: 'n_rp', sourceHandle: 'then', target: 'n_end', targetHandle: 'in' },
    ];
    await storage.saveFlow(bp, { snapshot: false });

    const r2 = await runner.start(bp.id, { dryRun: false, executionMode: 'child_session' });
    const fin2 = await runner.waitRun(r2.run_id);
    assert.equal(fin2.status, 'success', `expected bp success, got: ${fin2.error}`);
    assert.ok(calls.some((c) => c[0] === 'runProgram' && c[1] === 'launch-in-child'), 'blueprint system.run_program + is_child_session expression must route via Child Session agent');

    // 3) GAP-25: Chromium launch command isolation helper
    const { resolveChildSessionLaunchCommand } = require('../src/backend/child-session');
    if (process.platform === 'win32') {
      const iso = resolveChildSessionLaunchCommand('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --app="https://example.com/"', path.join(tmp, 'profiles'));
      assert.equal(iso.rewritten, true);
      assert.equal(iso.kind, 'chromium_isolated');
      assert.match(iso.command, /--user-data-dir=/i);
      assert.match(iso.command, /--disable-session-crashed-bubble/i);
      assert.match(iso.command, /https:\/\/example\.com\//);
      const already = resolveChildSessionLaunchCommand('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\custom" https://example.com/');
      assert.equal(already.rewritten, false);
    }

    // 3b) GAP-27: Lifecycle & idle power defaults + config sanitization
    const csCfg = csMgr.getConfig();
    assert.equal(csCfg.autoConnectOnRun, true);
    assert.equal(csCfg.idlePolicy, 'logoff');
    assert.equal(csCfg.idleTimeoutSec, 300);
    assert.equal(csCfg.logoffOnAppExit, true);
    const updatedCfg = csMgr.saveConfig({ idlePolicy: 'close_apps', idleTimeoutSec: 120, logoffOnAppExit: false });
    assert.equal(updatedCfg.idlePolicy, 'close_apps');
    assert.equal(updatedCfg.idleTimeoutSec, 120);
    assert.equal(updatedCfg.logoffOnAppExit, false);

    // 4) GAP-26: Subflow error propagation into parent failed end node
    const failSub = newFlow({ name: '必定失败子流', mode: 'script', supports_child_session: true });
    failSub.script = 'throw new Error("模拟子流具体失败原因：目标窗口未找到");';
    await storage.saveFlow(failSub, { snapshot: false });
    const parentBp = newFlow({ name: '主流程透传子流报错', mode: 'blueprint', supports_child_session: true });
    parentBp.nodes = [
      { id: 'n_s', type: 'control.start', x: 0, y: 0, title: '开始', values: {} },
      { id: 'n_sub', type: 'control.subflow', x: 200, y: 0, title: '步骤1', values: { flowId: failSub.id } },
      { id: 'n_ok', type: 'control.end', x: 400, y: 0, title: '成功', values: { status: 'success' } },
      { id: 'n_fail', type: 'control.end', x: 400, y: 120, title: '失败结束', values: { status: 'failed' } },
    ];
    parentBp.edges = [
      { id: 'e1', source: 'n_s', sourceHandle: 'out', target: 'n_sub', targetHandle: 'in' },
      { id: 'e2', source: 'n_sub', sourceHandle: 'success', target: 'n_ok', targetHandle: 'in' },
      { id: 'e3', source: 'n_sub', sourceHandle: 'failed', target: 'n_fail', targetHandle: 'in' },
    ];
    await storage.saveFlow(parentBp, { snapshot: false });
    const r3 = await runner.start(parentBp.id, { dryRun: false, executionMode: 'local' });
    const fin3 = await runner.waitRun(r3.run_id);
    assert.equal(fin3.status, 'failed');
    assert.match(String(fin3.error || ''), /模拟子流具体失败原因/, 'parent failed run must preserve real subflow root error instead of generic failed-end message');
  } finally {
    await runner?.shutdown();
    await csMgr?.shutdown();
    await agent.stop();
    winhelper.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GAP-30: AutoTasks auto-connect on demand, mixed per-step local+child_session queues, and single-flow cross-session collaboration', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap30-'));
  const childCalls = [];
  const samplePng = makeTinyPngBase64(48, 32);

  const agent = createChildSessionAgentServer({
    host: '127.0.0.1',
    port: 0,
    token: 'gap30_tok',
    handlers: {
      findWindow: async (p) => {
        childCalls.push(['findWindow', p.title]);
        return { hwnd: 7701, title: p.title || 'ChildApp', x: 0, y: 0, width: 48, height: 32, client_x: 0, client_y: 0, client_width: 48, client_height: 32 };
      },
      windowInfo: async () => ({ hwnd: 7701, title: 'ChildApp', x: 0, y: 0, width: 48, height: 32, client_x: 0, client_y: 0, client_width: 48, client_height: 32 }),
      focusWindow: async () => ({ ok: true }),
      capture: async () => ({ ok: true, image: samplePng, width: 48, height: 32, title: 'ChildApp' }),
      click: async (p) => { childCalls.push(['click', p.x, p.y]); return { ok: true }; },
      runProgram: async (p) => { childCalls.push(['runProgram', p.command]); return { ok: true, exitCode: 0, stdout: 'cs-ok', stderr: '' }; },
      releaseAll: async () => ({ ok: true, released: [] }),
    },
  });

  let runner, realCs, autoMgr;
  try {
    const addr = await agent.start();
    const storage = createStorage(tmp);
    const configStore = createConfigStore(tmp);

    // Mock ChildSessionManager that starts disconnected and auto-connects when ensureConnected() is called
    let connected = false;
    let ensureCalls = 0;
    realCs = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
    realCs.saveConfig({ host: '127.0.0.1', port: addr.port, token: 'gap30_tok', autoConnectOnRun: true });
    const mockCs = {
      getConfig: () => realCs.getConfig(),
      async ping() {
        if (!connected) return { connected: false };
        return realCs.ping();
      },
      async ensureConnected() {
        ensureCalls += 1;
        connected = true;
        return { ok: true, connected: true };
      },
      createBridge: () => realCs.createBridge(),
      notifyRunStarted: () => {},
      notifyRunFinished: () => {},
    };

    runner = createRunner({
      storage,
      configStore,
      llm: { providerReady: () => false },
      broadcast: () => {},
      childSessionManager: mockCs,
    });

    autoMgr = createAutoTaskManager({
      dataDir: tmp,
      runner,
      storage,
      childSessionManager: mockCs,
      autoStartTick: false,
    });

    // Create 1 child-supported flow (defaults to child_session) and 1 local-only flow
    const fChild = newFlow({
      name: '子会话步骤流',
      mode: 'script',
      supports_child_session: true,
      settings: { execution_mode: 'child_session' },
      script: 'meo.setVar("step_mode", meo.executionMode); await meo.runProgram("echo cs-step", { wait: true });',
    });
    const fLocal = newFlow({
      name: '本机专属步骤流',
      mode: 'script',
      supports_child_session: false,
      settings: { execution_mode: 'local' },
      script: 'meo.setVar("step_mode", meo.executionMode);',
    });
    await storage.saveFlow(fChild, { snapshot: false });
    await storage.saveFlow(fLocal, { snapshot: false });

    // 1) Mixed AutoTask: Step 1 explicitly child_session + Step 2 explicitly local (despite Step 2 being local-only!)
    //    Also tests automatic Child Session connection when initially disconnected!
    const mixedTask = autoMgr.create({
      name: '混合交叉自动任务',
      execution_mode: 'local',
      steps: [
        { type: 'flow', flow_id: fChild.id, flow_name: fChild.name, execution_mode: 'child_session' },
        { type: 'flow', flow_id: fLocal.id, flow_name: fLocal.name, execution_mode: 'local' },
      ],
    });
    assert.equal(mixedTask.effective_execution_mode, 'mixed');
    assert.equal(mixedTask.uses_child_session, true);
    assert.equal(mixedTask.uses_local, true);
    assert.deepEqual(mixedTask.invalid_child_session_steps, []);

    const recMixed = await autoMgr.runNow(mixedTask.id);
    assert.equal(recMixed.status, 'success', `mixed auto task failed: ${recMixed.error}`);
    assert.equal(recMixed.execution_mode, 'mixed');
    assert.equal(recMixed.steps[0].execution_mode, 'child_session');
    assert.equal(recMixed.steps[1].execution_mode, 'local');
    assert.ok(ensureCalls >= 1, 'AutoTask child_session step must auto-connect disconnected Child Session');
    assert.ok(childCalls.some((c) => c[0] === 'runProgram' && c[1] === 'echo cs-step'));

    // 2) AutoTask with execution_mode='follow_flow' automatically resolves each step from its own flow setting
    const followTask = autoMgr.create({
      name: '按流程配置队列',
      execution_mode: 'follow_flow',
      steps: [
        { type: 'flow', flow_id: fChild.id, flow_name: fChild.name, execution_mode: 'inherit' },
        { type: 'flow', flow_id: fLocal.id, flow_name: fLocal.name, execution_mode: 'inherit' },
      ],
    });
    assert.equal(followTask.effective_execution_mode, 'mixed');
    const recFollow = await autoMgr.runNow(followTask.id);
    assert.equal(recFollow.status, 'success');
    assert.equal(recFollow.steps[0].execution_mode, 'child_session');
    assert.equal(recFollow.steps[1].execution_mode, 'local');

    // 3) Single-flow cross-session collaboration via control.subflow (local parent -> child_session subflow -> back to local)
    //    Reset connected=false to also verify lazy auto-connect during cross-session switch!
    connected = false;
    const prevEnsure = ensureCalls;
    const subInChild = newFlow({
      name: '子会话协作子流',
      mode: 'script',
      supports_child_session: true,
      script: 'meo.setVar("sub_was_cs", meo.isChildSession); await meo.runProgram("echo cross-sub", { wait: true });',
    });
    await storage.saveFlow(subInChild, { snapshot: false });

    const crossBp = newFlow({ name: '主桌面与子会话交叉协作主流程', mode: 'blueprint', supports_child_session: true });
    const nStart = crossBp.nodes[0];
    const nPre = addNode(crossBp, 'code.script', 180, 120, '记录主会话状态', {
      code: 'meo.setVar("before_mode", meo.executionMode); return { port: "then" };',
    });
    const nSub = addNode(crossBp, 'control.subflow', 360, 120, '切入子会话执行子流', {
      flowId: subInChild.id,
      executionMode: 'child_session',
    });
    const nPost = addNode(crossBp, 'code.script', 540, 120, '验证切回本机并用 withSession 二次协作', {
      code: [
        'meo.setVar("after_sub_mode", meo.executionMode);',
        'await meo.withSession("child_session", async () => {',
        '  meo.setVar("inside_with_mode", meo.executionMode);',
        '  await meo.findWindow("ChildApp");',
        '  await meo.click(10, 15, { jitterPx: 0 });',
        '});',
        'meo.setVar("final_mode", meo.executionMode);',
        'return { port: "then" };',
      ].join('\n'),
    });
    addEdge(crossBp, nStart.id, 'out', nPre.id, 'in');
    addEdge(crossBp, nPre.id, 'then', nSub.id, 'in');
    addEdge(crossBp, nSub.id, 'success', nPost.id, 'in');
    await storage.saveFlow(crossBp, { snapshot: false });

    const rCross = await runner.start(crossBp.id, { dryRun: false, executionMode: 'local' });
    const finCross = await runner.waitRun(rCross.run_id);
    assert.equal(finCross.status, 'success', `cross-session flow failed: ${finCross.error}`);
    assert.equal(finCross.variables.before_mode, 'local');
    assert.equal(finCross.variables.sub_was_cs, true);
    assert.equal(finCross.variables.after_sub_mode, 'local');
    assert.equal(finCross.variables.inside_with_mode, 'child_session');
    assert.equal(finCross.variables.final_mode, 'local');
    assert.ok(ensureCalls > prevEnsure, 'cross-session switch must auto-connect Child Session lazily');
    assert.ok(childCalls.some((c) => c[0] === 'runProgram' && c[1] === 'echo cross-sub'));
    assert.ok(childCalls.some((c) => c[0] === 'click' && c[1] === 10 && c[2] === 15));
  } finally {
    autoMgr?.shutdown();
    await runner?.shutdown();
    await realCs?.shutdown();
    await agent.stop();
    winhelper.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
