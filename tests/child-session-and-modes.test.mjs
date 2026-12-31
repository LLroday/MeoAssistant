import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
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
  quoteWindowsCliArg,
  joinWindowsCliArgs,
  readRecentLogTail,
  buildLauncherVbsContent,
  encodeUtf16LeWithBom,
  loadValidatedAgentConfig,
  evaluateAgentSessionGuard,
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

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

test('GAP-155: kernel-first agent session guard rejects Session 0, fails closed on Windows probe error, and overrides stale Console env', () => {
  // 1) Stale inherited SESSIONNAME=Console from Session 1, but kernel confirms Session 2 GUID child session -> MUST ALLOW & override
  const allowGuid = evaluateAgentSessionGuard({
    force: false,
    envSession: 'Console',
    probeKernel: () => ({
      ok: true,
      sessionId: 2,
      activeConsoleSessionId: 1,
      station: '7a78855482a04fa781dc#0',
      isConsole: false,
    }),
  });
  assert.equal(allowGuid.allow, true);
  assert.equal(allowGuid.kernelProbed, true);
  assert.equal(allowGuid.sessionId, 2);
  assert.equal(allowGuid.sessionLabel, '7a78855482a04fa781dc#0');
  assert.equal(allowGuid.shouldOverrideEnvSession, true);

  // 2) Stale inherited empty SESSIONNAME + empty station name in Session 2 -> fallback label session-2
  const allowEmptyStation = evaluateAgentSessionGuard({
    force: false,
    envSession: '',
    probeKernel: () => ({
      ok: true,
      sessionId: 2,
      activeConsoleSessionId: 1,
      station: '',
      isConsole: false,
    }),
  });
  assert.equal(allowEmptyStation.allow, true);
  assert.equal(allowEmptyStation.sessionLabel, 'session-2');
  assert.equal(allowEmptyStation.shouldOverrideEnvSession, true);

  // 3) Spoofed RDP env var while actually on active Console Session 1 -> kernel MUST reject
  const rejectSpoof = evaluateAgentSessionGuard({
    force: false,
    envSession: 'RDP-Tcp#9',
    probeKernel: () => ({
      ok: true,
      sessionId: 1,
      activeConsoleSessionId: 1,
      station: 'Console',
      isConsole: true,
    }),
  });
  assert.equal(rejectSpoof.allow, false);
  assert.equal(rejectSpoof.reason, 'kernel_console_session');

  // 4) B3: Native Session 0 rejection MUST NEVER fall through to SESSIONNAME=Services or RDP-Tcp#0
  for (const envName of ['Services', 'RDP-Tcp#0', 'Console', '']) {
    const rejectS0 = evaluateAgentSessionGuard({
      force: false,
      envSession: envName,
      probeKernel: () => ({
        ok: true,
        sessionId: 0,
        activeConsoleSessionId: 1,
        station: 'Services',
        isConsole: true,
      }),
    });
    assert.equal(rejectS0.allow, false, `Session 0 must be rejected even with SESSIONNAME=${envName}`);
    assert.equal(rejectS0.reason, 'kernel_session_0');
  }

  // 5) B3: When kernel probe fails on Windows (requireKernel=true), MUST fail closed even with spoofed RDP env
  const failClosedSpoof = evaluateAgentSessionGuard({
    force: false,
    envSession: 'RDP-Tcp#0',
    requireKernel: true,
    probeKernel: () => { throw new Error('host_exe_missing'); },
  });
  assert.equal(failClosedSpoof.allow, false);
  assert.equal(failClosedSpoof.reason, 'kernel_probe_failed');
  assert.match(failClosedSpoof.kernelProbeError, /host_exe_missing/);

  // 5b) Missing callback or incomplete payload with requireKernel=true also fails closed
  const noCallback = evaluateAgentSessionGuard({
    force: false,
    envSession: 'RDP-Tcp#0',
    requireKernel: true,
    probeKernel: null,
  });
  assert.equal(noCallback.allow, false);
  assert.equal(noCallback.reason, 'kernel_probe_unavailable');
  const incompletePayload = evaluateAgentSessionGuard({
    force: false,
    envSession: 'RDP-Tcp#0',
    requireKernel: true,
    probeKernel: () => ({ ok: true, sessionId: 2 }),
  });
  assert.equal(incompletePayload.allow, false);
  assert.equal(incompletePayload.reason, 'kernel_probe_failed');
  const missingConsoleIdPayload = evaluateAgentSessionGuard({
    force: false,
    envSession: 'RDP-Tcp#0',
    requireKernel: true,
    probeKernel: () => ({ ok: true, sessionId: 4, isConsole: false }),
  });
  assert.equal(missingConsoleIdPayload.allow, false);
  assert.equal(missingConsoleIdPayload.reason, 'kernel_probe_failed');
  // Non-numeric coerced types (null, false, [], "1") must be rejected by strict raw-type validation
  for (const badConsoleId of [null, false, [], '1']) {
    const coercedPayload = evaluateAgentSessionGuard({
      force: false,
      envSession: 'RDP-Tcp#0',
      requireKernel: true,
      probeKernel: () => ({ ok: true, sessionId: 4, activeConsoleSessionId: badConsoleId, isConsole: false }),
    });
    assert.equal(coercedPayload.allow, false, `activeConsoleSessionId=${JSON.stringify(badConsoleId)} must fail closed`);
    assert.equal(coercedPayload.reason, 'kernel_probe_failed');
  }

  // 6) Non-Windows (requireKernel=false, probeKernel=null) rejects Console/Services/empty and allows explicit non-console label
  assert.equal(evaluateAgentSessionGuard({ force: false, envSession: 'Services', requireKernel: false, probeKernel: null }).allow, false);
  assert.equal(evaluateAgentSessionGuard({ force: false, envSession: 'Console', requireKernel: false, probeKernel: null }).allow, false);
  const nonWinAllow = evaluateAgentSessionGuard({ force: false, envSession: '7a78855482a04fa781dc#0', requireKernel: false, probeKernel: null });
  assert.equal(nonWinAllow.allow, true);
  assert.equal(nonWinAllow.sessionLabel, '7a78855482a04fa781dc#0');
});

test('GAP-155: B8 agent rejects missing/malformed/tokenless/non-string-token configs, strips __COMPAT_LAYER cleanly, and respects bounded log tails', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-agent-'));
  const agentScript = path.resolve(process.cwd(), 'scripts/child-session-agent.js');
  const cfgPath = path.join(tmp, 'child-session.json');
  const logPath = path.join(tmp, 'child-session-agent.log');
  let proc = null;

  const waitExit = (child, timeoutMs = 4000) => new Promise((resolve) => {
    if (!child || child.exitCode !== null) { resolve(); return; }
    const t = setTimeout(resolve, timeoutMs);
    child.once('exit', () => { clearTimeout(t); resolve(); });
  });

  try {
    // 1) B8 + P2-8: Missing, malformed, tokenless, and non-string-token configs MUST fail closed (exit 1!)
    assert.equal(sanitizeChildConfig({ token: {} }).token, '');
    assert.equal(sanitizeChildConfig({ token: true }).token, '');
    assert.equal(sanitizeChildConfig({ token: 12345 }).token, '');

    const missingCfg = path.join(tmp, 'does-not-exist.json');
    assert.equal(loadValidatedAgentConfig(missingCfg).ok, false);
    const badJsonCfg = path.join(tmp, 'malformed.json');
    fs.writeFileSync(badJsonCfg, '{"token":"secret-not-leaked",', 'utf8');
    const badJsonRes = loadValidatedAgentConfig(badJsonCfg);
    assert.equal(badJsonRes.reason, 'config_malformed');
    assert.doesNotMatch(badJsonRes.error, /secret-not-leaked/, 'JSON parse error must not leak config fragments');

    const emptyTokenCfg = path.join(tmp, 'no-token.json');
    fs.writeFileSync(emptyTokenCfg, JSON.stringify({ host: '127.0.0.1', port: 39649, token: '' }), 'utf8');
    assert.equal(loadValidatedAgentConfig(emptyTokenCfg).reason, 'config_missing_token');

    const objTokenCfg = path.join(tmp, 'obj-token.json');
    fs.writeFileSync(objTokenCfg, JSON.stringify({ host: '127.0.0.1', port: 39649, token: {} }), 'utf8');
    assert.equal(loadValidatedAgentConfig(objTokenCfg).reason, 'config_invalid_token_type');

    const boolTokenCfg = path.join(tmp, 'bool-token.json');
    fs.writeFileSync(boolTokenCfg, JSON.stringify({ host: '127.0.0.1', port: 39649, token: true }), 'utf8');
    assert.equal(loadValidatedAgentConfig(boolTokenCfg).reason, 'config_invalid_token_type');

    for (const badPath of [missingCfg, badJsonCfg, emptyTokenCfg, objTokenCfg, boolTokenCfg]) {
      const r = spawnSync(process.execPath, [agentScript, '--force', '--config', badPath], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(r.status, 1, `agent must exit(1) on invalid config: ${badPath}`);
    }

    const port = await getFreeLoopbackPort();
    const randomToken = crypto.randomBytes(12).toString('hex');
    fs.writeFileSync(cfgPath, JSON.stringify({
      host: '127.0.0.1',
      port,
      token: randomToken,
      autoDismissSystemPopups: false,
      closeApps: [],
    }), 'utf8');

    // 2) On Windows primary Console or Session 0, running without --force MUST query kernel --session-info first and log exit reason.
    if (process.platform === 'win32') {
      const hostExe = path.resolve(process.cwd(), 'native/meo-childsession-host.exe');
      const liveSess = JSON.parse(execFileSync(hostExe, ['--session-info'], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim());
      if (liveSess.isConsole || liveSess.sessionId === 0) {
        const probe = spawnSync(process.execPath, [agentScript, '--config', cfgPath], {
          env: { ...process.env, SESSIONNAME: 'Console' },
          windowsHide: true,
          encoding: 'utf8',
          timeout: 10000,
        });
        assert.equal(probe.status, 0);
        assert.ok(fs.existsSync(logPath), 'child-session-agent.log must be written even on early guard exit');
        const guardLog = fs.readFileSync(logPath, 'utf8');
        assert.match(guardLog, /session-info sid=\d+ activeConsoleSid=/);
        assert.match(guardLog, /exit\(0\) reason=(kernel_console_session|kernel_session_0)/);
      }
    }

    // 3) Bounded readRecentLogTail respects fromOffset & UTF-16LE BOM even-byte alignment
    const utf16Log = path.join(tmp, 'bounded-utf16.log');
    const line1 = 'OLD_LINE_BEFORE_CONNECT\r\n';
    const line2 = 'NEW_LINE_中文诊断_OK\r\n';
    fs.writeFileSync(utf16Log, encodeUtf16LeWithBom(line1));
    const offsetAfterOld = fs.statSync(utf16Log).size;
    fs.appendFileSync(utf16Log, Buffer.from(line2, 'utf16le'));
    assert.equal(readRecentLogTail(utf16Log, 2, { fromOffset: offsetAfterOld }), 'NEW_LINE_中文诊断_OK');
    assert.equal(readRecentLogTail(utf16Log, 2, { fromOffset: offsetAfterOld + 1 }), 'NEW_LINE_中文诊断_OK'.slice(1));

    // 4) Running with --force + launcher-injected __COMPAT_LAYER=RunAsInvoker & MEO_CLEAR_COMPAT_LAYER=1:
    //    agent MUST start cleanly AND strip __COMPAT_LAYER before spawning downstream apps via runProgram!
    proc = spawn(process.execPath, [agentScript, '--force', '--config', cfgPath], {
      env: {
        ...process.env,
        __COMPAT_LAYER: 'RunAsInvoker',
        MEO_CLEAR_COMPAT_LAYER: '1',
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const mgr = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
    try {
      let alive = false;
      for (let i = 0; i < 40; i += 1) {
        const p = await mgr.ping();
        if (p.connected) {
          alive = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(alive, true, 'forced child-session-agent.js must bind and answer ping');

      const rp = await mgr.rpc('runProgram', {
        command: `"${process.execPath}" -e "console.log(JSON.stringify({ compat: process.env.__COMPAT_LAYER || '', flag: process.env.MEO_CLEAR_COMPAT_LAYER || '' }))"`,
        wait: true,
        timeout: 10,
      }, 15000);
      const parsed = JSON.parse(String(rp.stdout || '').trim());
      assert.equal(parsed.compat, '', '__COMPAT_LAYER=RunAsInvoker must NEVER leak to downstream apps launched by runProgram');
      assert.equal(parsed.flag, '', 'MEO_CLEAR_COMPAT_LAYER sentinel must be removed on agent boot');

      const agentLogTail = readRecentLogTail(logPath, 5);
      assert.match(agentLogTail, /listening on 127\.0\.0\.1:/);

      await mgr.rpc('shutdown', {}, 4000);
      await waitExit(proc, 4000);
    } finally {
      await mgr.shutdown();
    }
  } finally {
    if (proc && proc.exitCode === null) {
      try { proc.kill(); } catch { /* ignore */ }
      await waitExit(proc, 2000);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GAP-155: UTF-16LE BOM launcher VBS preserves Chinese Unicode paths, scrubs Console SESSIONNAME, injects RunAsInvoker, and logs failures', async () => {
  if (process.platform !== 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-vbs-'));
  const cnDir = path.join(tmp, '妙妙助手_中文路径');
  fs.mkdirSync(cnDir, { recursive: true });
  const vbsPath = path.join(cnDir, 'child-session-launcher.vbs');
  const launcherLogPath = path.join(cnDir, 'child-session-launcher.log');
  const probeScript = path.join(cnDir, 'probe.js');
  const outJson = path.join(cnDir, 'env_dump.json');
  const cfgPath = path.join(cnDir, 'child-session.json');

  try {
    // Also verify B9 Windows CLI argument quoting preserves paths containing spaces & Chinese characters
    assert.equal(
      quoteWindowsCliArg('--app-exe=C:\\Program Files\\妙妙助手\\妙妙助手.exe'),
      '"--app-exe=C:\\Program Files\\妙妙助手\\妙妙助手.exe"',
    );
    assert.equal(
      joinWindowsCliArgs(['--repair', '--compat-scope=hklm', '--app-exe=C:\\Program Files\\Meo\\app.exe']),
      '--repair --compat-scope=hklm "--app-exe=C:\\Program Files\\Meo\\app.exe"',
    );

    fs.writeFileSync(
      probeScript,
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(outJson)}, JSON.stringify({`,
        '  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE || "",',
        '  compatLayer: process.env.__COMPAT_LAYER || "",',
        '  clearFlag: process.env.MEO_CLEAR_COMPAT_LAYER || "",',
        '  sessionName: process.env.SESSIONNAME || "",',
        '  cwd: process.cwd(),',
        '  argv: process.argv.slice(2),',
        '}), "utf8");',
      ].join('\n'),
      'utf8',
    );

    const vbs = buildLauncherVbsContent({
      runtimeExe: process.execPath,
      agentScript: probeScript,
      cfgPath,
      safeCwd: cnDir,
      nativeDir: path.resolve(process.cwd(), 'native'),
      launcherLogPath,
    });
    const encoded = encodeUtf16LeWithBom(vbs);
    assert.equal(encoded[0], 0xFF);
    assert.equal(encoded[1], 0xFE);
    fs.writeFileSync(vbsPath, encoded);

    const cscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cscript.exe');
    const runOk = spawnSync(cscriptExe, ['//Nologo', vbsPath], {
      env: { ...process.env, SESSIONNAME: 'Console' },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(runOk.status, 0, `cscript failed: ${runOk.stderr || runOk.stdout}`);

    // Wait briefly for detached child node process to write env_dump.json
    for (let i = 0; i < 40 && !fs.existsSync(outJson); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(fs.existsSync(outJson), 'UTF-16LE BOM VBS must launch script located inside a Chinese Unicode directory');
    const dumped = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.equal(dumped.electronRunAsNode, '1');
    assert.equal(dumped.compatLayer, 'RunAsInvoker');
    assert.equal(dumped.clearFlag, '1');
    assert.notEqual(dumped.sessionName.toLowerCase(), 'console', 'inherited SESSIONNAME=Console must be scrubbed by launcher VBS');
    assert.equal(path.resolve(dumped.cwd), path.resolve(cnDir));
    assert.deepEqual(dumped.argv, ['--config', cfgPath]);

    const okTail = readRecentLogTail(launcherLogPath, 3);
    assert.match(okTail, /INFO dispatched agent process/);
    assert.match(okTail, /妙妙助手_中文路径/);

    // Verify failure path logs exact error AND exits with nonzero status 1 (P2-6) so Task Scheduler detects failure
    const failVbsPath = path.join(cnDir, 'fail-launcher.vbs');
    const failLogPath = path.join(cnDir, 'fail-launcher.log');
    const failVbs = buildLauncherVbsContent({
      runtimeExe: path.join(cnDir, '不存在的妙妙助手.exe'),
      agentScript: probeScript,
      cfgPath,
      safeCwd: cnDir,
      nativeDir: path.resolve(process.cwd(), 'native'),
      launcherLogPath: failLogPath,
    });
    fs.writeFileSync(failVbsPath, encodeUtf16LeWithBom(failVbs));
    const failRun = spawnSync(cscriptExe, ['//Nologo', failVbsPath], { windowsHide: true, timeout: 15000 });
    assert.equal(failRun.status, 1, 'launcher VBS must exit with nonzero status 1 when sh.Run fails');
    const failTail = readRecentLogTail(failLogPath, 3);
    assert.match(failTail, /ERROR launch failed err=/);
    assert.match(failTail, /不存在的妙妙助手\.exe/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GAP-155: native host enforces session ownership, refuses caller session launch, and cleans HKCU RUNASADMIN non-destructively (preserving REG_EXPAND_SZ & markers)', () => {
  if (process.platform !== 'win32') return;
  const hostExe = path.resolve(process.cwd(), 'native/meo-childsession-host.exe');
  assert.ok(fs.existsSync(hostExe), 'native/meo-childsession-host.exe must exist');

  // 1) --session-info returns activeConsoleSessionId alongside sessionId & isConsole
  const sessInfo = JSON.parse(execFileSync(hostExe, ['--session-info'], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim());
  assert.equal(sessInfo.ok, true);
  assert.equal(typeof sessInfo.sessionId, 'number');
  assert.equal(typeof sessInfo.activeConsoleSessionId, 'number');
  assert.equal(typeof sessInfo.isConsole, 'boolean');

  // 2) --launch-in-session rejects invalid sid, missing exe, caller session, and unowned session IDs
  //    (dynamically pick a guaranteed-unused high SID instead of hard-coding 9999)
  const envSnapshot = JSON.parse(execFileSync(hostExe, ['--check-env', '--no-recover-guard'], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim());
  const usedSids = new Set([
    Number(sessInfo.sessionId || 0),
    Number(sessInfo.activeConsoleSessionId || 0),
    Number(envSnapshot.childSessionId || 0),
    ...((envSnapshot.otherSessions || []).map((s) => Number(s?.sessionId || 0))),
  ]);
  let unusedSid = 64000;
  while (usedSids.has(unusedSid)) unusedSid += 1;

  const badSid = JSON.parse(execFileSync(hostExe, ['--launch-in-session', '--sid=0', '--exe=foo.exe'], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim());
  assert.equal(badSid.ok, false);
  assert.equal(badSid.safeToRetry, true);
  assert.equal(badSid.error, 'invalid_session_id');
  const badExe = JSON.parse(execFileSync(hostExe, ['--launch-in-session', '--sid=2', '--exe=C:\\NonExistentMeoDir\\missing.exe'], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim());
  assert.equal(badExe.ok, false);
  assert.equal(badExe.safeToRetry, true);
  assert.match(badExe.error, /exe_not_found/);
  const cmdExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const sameSid = JSON.parse(execFileSync(hostExe, ['--launch-in-session', `--sid=${sessInfo.sessionId}`, `--exe=${cmdExe}`], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim());
  assert.equal(sameSid.ok, false);
  assert.equal(sameSid.safeToRetry, true);
  assert.equal(sameSid.error, 'refuse_launch_in_caller_session');
  const unownedSid = JSON.parse(execFileSync(hostExe, ['--launch-in-session', `--sid=${unusedSid}`, `--exe=${cmdExe}`], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim());
  assert.equal(unownedSid.ok, false);
  assert.equal(unownedSid.safeToRetry, true);
  assert.match(unownedSid.error, /no_active_child_session_for_caller|session_mismatch_with_active_child_session|target_session_has_no_interactive_user/);
  const selfLogoff = JSON.parse(execFileSync(hostExe, [`--logoff-session=${sessInfo.sessionId}`], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim());
  assert.equal(selfLogoff.ok, false);
  assert.equal(selfLogoff.skipped, true);
  assert.match(selfLogoff.reason, /invalid_or_current_session|refuse_logoff/);
  const badLogoff = JSON.parse(execFileSync(hostExe, [`--logoff-session=${unusedSid}`], { encoding: 'utf8', windowsHide: true, timeout: 8000 }).trim());
  assert.equal(badLogoff.ok, false);
  assert.equal(badLogoff.skipped, true);
  assert.match(badLogoff.reason, /no_active_child_session_for_caller|session_mismatch_with_active_child_session|target_session_user_mismatch_or_missing|refuse_logoff/);

  // 3) HKCU AppCompatFlags\Layers RUNASADMIN detection & non-destructive cleanup (strictly scoped to fake temp exe path, --no-recover-guard)
  const regKey = 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\AppCompatFlags\\Layers';
  const fakeExe = path.join(os.tmpdir(), `meo-gap155-compat-${process.pid}-${Date.now()}`, '妙妙助手.exe');
  const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  try {
    // Case A: "~ HIGHDPIAWARE RUNASADMIN" as REG_EXPAND_SZ -> preserve REG_EXPAND_SZ & "~ HIGHDPIAWARE"
    execFileSync(regExe, ['add', regKey, '/v', fakeExe, '/t', 'REG_EXPAND_SZ', '/d', '~ HIGHDPIAWARE RUNASADMIN', '/f'], { windowsHide: true });
    const envDetected = JSON.parse(execFileSync(hostExe, ['--check-env', '--no-recover-guard', `--app-exe=${fakeExe}`], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim());
    assert.equal(envDetected.hasCompatRunAsAdmin, true);
    assert.equal(envDetected.allPassed, false);
    assert.ok(envDetected.compatRunAsAdminIssues.some((x) => x.hive === 'HKCU' && String(x.value).includes('RUNASADMIN')));

    const cleanedA = JSON.parse(execFileSync(hostExe, ['--clean-compat-hkcu', `--app-exe=${fakeExe}`], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim());
    assert.equal(cleanedA.ok, true);
    assert.equal(cleanedA.env.hasCompatRunAsAdmin, false);
    const remainingVal = execFileSync(regExe, ['query', regKey, '/v', fakeExe], { encoding: 'utf8', windowsHide: true });
    assert.match(remainingVal, /REG_EXPAND_SZ/);
    assert.match(remainingVal, /HIGHDPIAWARE/);
    assert.doesNotMatch(remainingVal, /RUNASADMIN/i);

    // Case B: marker-only remnants ("~ RUNASADMIN", "^ RUNASADMIN", "! RUNASADMIN", "$ RUNASADMIN") -> value removed completely
    for (const marker of ['~', '^', '!', '$']) {
      execFileSync(regExe, ['add', regKey, '/v', fakeExe, '/t', 'REG_SZ', '/d', `${marker} RUNASADMIN`, '/f'], { windowsHide: true });
      const cleaned = JSON.parse(execFileSync(hostExe, ['--clean-compat-hkcu', `--app-exe=${fakeExe}`], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim());
      assert.equal(cleaned.ok, true);
      assert.equal(cleaned.env.hasCompatRunAsAdmin, false);
      const qAfter = spawnSync(regExe, ['query', regKey, '/v', fakeExe], { encoding: 'utf8', windowsHide: true });
      assert.notEqual(qAfter.status, 0, `marker-only "${marker} RUNASADMIN" value must be deleted completely`);
    }
  } finally {
    spawnSync(regExe, ['delete', regKey, '/v', fakeExe, '/f'], { windowsHide: true });
  }
});

test('GAP-155: B2/B6/B7/P2-8/P2-9 REST retry-agent route rejects disconnected state, rejects non-string token, and keeps status side-effect-free', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-api-'));
  let srv = null;
  try {
    srv = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir: tmp, projectRoot: process.cwd() });
    const stRes = await fetch(`${srv.baseUrl}/api/child-session/status`);
    assert.equal(stRes.status, 200);
    const st = await stRes.json();
    assert.equal(st.agentLaunchState, 'idle');

    const retryRes = await fetch(`${srv.baseUrl}/api/child-session/retry-agent`, { method: 'POST' });
    assert.equal(retryRes.status, 400);
    const retryBody = await retryRes.json();
    assert.match(retryBody.detail || '', /连接子会话|Windows 平台/);

    const badTokRes = await fetch(`${srv.baseUrl}/api/child-session/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: { evil: true } }),
    });
    assert.equal(badTokRes.status, 400);

    const nullTokRes = await fetch(`${srv.baseUrl}/api/child-session/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: null }),
    });
    assert.equal(nullTokRes.status, 400);
  } finally {
    if (srv) await srv.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createMockHostProcess(onCommand) {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.pid = 99999;
  proc.kill = () => {
    if (!proc.killed) {
      proc.killed = true;
      proc.exitCode = 0;
      proc.emit('exit', 0, null);
    }
  };
  let buf = '';
  proc.stdin.setEncoding('utf8');
  proc.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const req = JSON.parse(line);
      if (req.method === 'quit') {
        proc.stdout.write(`${JSON.stringify({ id: req.id, ok: true, result: { ok: true } })}\n`);
        proc.kill();
        continue;
      }
      Promise.resolve(onCommand(req, (ev) => proc.stdout.write(`${JSON.stringify(ev)}\n`)))
        .then((result) => {
          proc.stdout.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`);
        })
        .catch((err) => {
          proc.stdout.write(`${JSON.stringify({ id: req.id, ok: false, error: err?.message || String(err) })}\n`);
        });
    }
  });
  proc.emitEvent = (ev) => proc.stdout.write(`${JSON.stringify(ev)}\n`);
  return proc;
}

test('GAP-155: deterministic lifecycle guards for P1-1 session-bound RPCs, P1-2 connGen isolation, P1-3 host SID authority, and P2-7 online->failed & in-flight retry', async () => {
  if (process.platform !== 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-lifecycle-'));
  const token = crypto.randomBytes(12).toString('hex');
  const agent4Calls = [];
  let agent4 = createChildSessionAgentServer({
    host: '127.0.0.1',
    port: 0,
    token,
    sessionId: 4,
    sessionName: '7A78855482A04FA781DC#0',
    handlers: {
      closeSessionApps: async () => { agent4Calls.push('closeSessionApps'); return { ok: true, closed: [] }; },
      releaseAll: async () => { agent4Calls.push('releaseAll'); return { ok: true, released: [] }; },
      click: async () => { agent4Calls.push('click'); return { ok: true }; },
      onShutdown: () => { agent4Calls.push('shutdown'); },
    },
  });

  let hostCalls = [];
  let cliCalls = [];
  let autostartFallbackCalls = 0;
  let nextConnectResult = { connected: true, childSessionId: 3, previewVisible: false };
  let hostStatusResult = { ok: true, connected: true, childSessionId: null };
  let nextDisconnectResult = { ok: true };
  let connectDeferred = null;
  let launchDeferred = null;
  let nextLaunchResult = null;
  let closeAppsDeferred = null;
  let mockProc = null;

  const mgr = createChildSessionManager({
    dataDir: tmp,
    projectRoot: process.cwd(),
    autostartInstaller: () => { autostartFallbackCalls += 1; },
    runCli: async (_exe, args) => {
      cliCalls.push([...args]);
      return { ok: true };
    },
    spawnHost: () => {
      mockProc = createMockHostProcess(async (req) => {
        hostCalls.push(req);
        if (req.method === 'connect') {
          if (connectDeferred) return await connectDeferred.promise;
          return nextConnectResult;
        }
        if (req.method === 'status') {
          return hostStatusResult;
        }
        if (req.method === 'disconnect') return nextDisconnectResult;
        if (req.method === 'launch_in_session') {
          if (launchDeferred) return await launchDeferred.promise;
          if (nextLaunchResult) return nextLaunchResult;
          // Mirror real production SessionTaskLauncher.cs payload (includes safeToRetry: false)
          return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: req.params.sessionId };
        }
        return { ok: true };
      });
      return mockProc;
    },
  });

  try {
    const addr = await agent4.start();
    mgr.saveConfig({ host: '127.0.0.1', port: addr.port, token });
    assert.throws(() => mgr.saveConfig({ token: null }), /token 必须是字符串/);
    // Explicit { token: undefined } preserves existing token without silently rotating it
    assert.equal(mgr.saveConfig({ token: undefined }).token, token);

    // P1-2 (Agent discovery MUST NEVER authorize native --logoff-session):
    // First discover Session 4 via unmanaged ping, then connect without host SID and disconnect(logoff=true).
    const discPing = await mgr.ping();
    assert.equal(discPing.connected, true);
    assert.equal(discPing.info.sessionId, 4);
    nextConnectResult = { connected: true, childSessionId: 0, previewVisible: false };
    await mgr.connect({ showPreview: false });
    // P1-1 (Connected with missing host SID): ping rejects AND non-ping RPCs MUST reject before hitting Session 4!
    const pNoSid = await mgr.ping();
    assert.equal(pNoSid.connected, false);
    assert.equal(pNoSid.awaitingHostSessionId, true);
    await assert.rejects(() => mgr.rpc('click', { x: 1, y: 1 }), /宿主身份尚未确认/);
    await assert.rejects(() => mgr.closeSessionApps(), /宿主身份尚未确认/);
    const stNoSid = await mgr.getStatus();
    assert.equal(stNoSid.childSessionId, null, 'unverified agent must never populate authoritative host childSessionId');

    // P1-4: Disconnected native status MUST NOT promote ownership even if it carries a WTS SID
    hostStatusResult = { ok: true, connected: false, childSessionId: 4 };
    await assert.rejects(() => mgr.retryAgentLaunch(), /尚未获取到有效/);
    assert.equal((await mgr.getStatus()).childSessionId, null);

    // P2-7b (Delayed host SID recovery via native connected status refresh on retryAgentLaunch):
    hostStatusResult = { ok: true, connected: true, childSessionId: 4 };
    const retryRecovered = await mgr.retryAgentLaunch();
    assert.equal(retryRecovered.ok, true);
    assert.equal(retryRecovered.status.childSessionId, 4);
    hostStatusResult = { ok: true, connected: true, childSessionId: null };

    // P1-6: Explicit native session_id_mismatch refusal on disconnect MUST abort --logoff-session fallback and preserve state
    cliCalls = [];
    nextDisconnectResult = { ok: false, skipped: true, reason: 'session_id_mismatch', connected: true, childSessionId: 4 };
    const refusedDisc = await mgr.disconnect({ logoff: true });
    assert.equal(refusedDisc.ok, false);
    assert.equal(refusedDisc.skipped, true);
    assert.equal(refusedDisc.reason, 'session_id_mismatch');
    assert.equal(cliCalls.some((a) => a.some((x) => x.includes('--logoff-session'))), false, 'native mismatch refusal must block --logoff-session fallback');
    assert.equal((await mgr.getStatus()).rdpConnected, true, 'native mismatch refusal must preserve current connected state');
    nextDisconnectResult = { ok: true };

    // P1-1 (Stale bridge created for Session 4 must reject after reconnect to Session 3):
    const bridgeForSid4 = mgr.createBridge();
    await mgr.disconnect({ logoff: true });
    assert.ok(cliCalls.some((a) => a.includes('--logoff-session=4')), 'host-verified Session 4 logoff should invoke native logoff');
    // Wait for legitimate Session 4 shutdown callback (30ms delayed stop), then start a fresh agent4 server on same port
    await new Promise((r) => setTimeout(r, 80));
    agent4 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: addr.port,
      token,
      sessionId: 4,
      sessionName: '7A78855482A04FA781DC#0',
      handlers: {
        closeSessionApps: async () => { agent4Calls.push('closeSessionApps'); return { ok: true, closed: [] }; },
        releaseAll: async () => { agent4Calls.push('releaseAll'); return { ok: true, released: [] }; },
        click: async () => { agent4Calls.push('click'); return { ok: true }; },
        onShutdown: () => { agent4Calls.push('shutdown'); },
      },
    });
    await agent4.start();
    cliCalls = [];
    agent4Calls.length = 0;

    // P1-2 & Round 5 #1 (Missing ownership downgrades logoff AND preserves managed-disconnected state
    // so subsequent ping() & createBridge().click() STILL reject unrelated Session 4!):
    await mgr.ping();
    nextConnectResult = { connected: true, childSessionId: 0, previewVisible: false };
    await mgr.connect({ showPreview: false });
    const discIdxBefore = hostCalls.length;
    await mgr.disconnect({ logoff: true });
    const discHostReq = hostCalls.slice(discIdxBefore).find((c) => c.method === 'disconnect');
    assert.equal(discHostReq?.params?.logoff, false, 'missing ownership must downgrade native disconnect to logoff=false');
    assert.equal(discHostReq?.params?.expectedSessionId, 0);
    assert.equal(
      cliCalls.some((a) => a.some((x) => x.includes('--logoff-session=4'))),
      false,
      'discovered-only agent SID #4 must NEVER authorize native --logoff-session=4',
    );
    const pAfterDowngrade = await mgr.ping();
    assert.equal(pAfterDowngrade.connected, false, 'downgraded logoff must keep managed-disconnected state');
    assert.equal(pAfterDowngrade.disconnectedManagedSession, true);
    await assert.rejects(() => mgr.createBridge().click(3, 3), /RDP 未连接/, 'downgraded logoff must block unbound bridge clicks');
    assert.deepEqual(agent4Calls, [], 'disconnect with unverified SID and subsequent blocked clicks must not reach agent #4');

    // P1-1 & P1-5: Disconnected managed session rejects unbound agent #4 AND closeOtherSessions protects retained Session 3
    nextConnectResult = { connected: true, childSessionId: 3, previewVisible: false };
    await mgr.connect({ showPreview: false });
    mockProc.emitEvent({ event: 'disconnected', reason: 1 });
    await new Promise((r) => setTimeout(r, 40));
    const pAfterHostDisc = await mgr.ping();
    assert.equal(pAfterHostDisc.connected, false);
    assert.equal(pAfterHostDisc.disconnectedManagedSession, true, 'disconnected managed session must NOT accept unrelated Session 4 agent');
    await assert.rejects(() => mgr.createBridge().click(1, 1), /RDP 未连接/);
    cliCalls = [];
    await mgr.closeOtherSessions();
    assert.ok(cliCalls.some((a) => a.includes('--keep-sid=3')), 'closeOtherSessions must protect retained Session 3 via --keep-sid');
    await mgr.disconnect({ logoff: true });
    cliCalls = [];
    agent4Calls.length = 0;

    // P1-1 (Connecting state rejects ping and unbound RPCs against pre-existing Session 4 agent):
    let resolvePendingConnect;
    connectDeferred = { promise: new Promise((r) => { resolvePendingConnect = r; }) };
    const connectingPromise = mgr.connect({ showPreview: false });
    await new Promise((r) => setTimeout(r, 30));
    const pWhileConnecting = await mgr.ping();
    assert.equal(pWhileConnecting.connected, false);
    assert.equal(pWhileConnecting.awaitingHostSessionId, true);
    await assert.rejects(() => mgr.rpc('click', { x: 2, y: 2 }), /正在连接中/);
    resolvePendingConnect({ connected: true, childSessionId: 3, previewVisible: false });
    connectDeferred = null;
    await connectingPromise;
    await assert.rejects(() => bridgeForSid4.click(5, 5), /连接代际已过期/, 'stale Session 4 bridge must NEVER dispatch into replacement Session 3');
    assert.deepEqual(agent4Calls, [], 'stale bridge and connecting-state RPCs must never reach agent #4');

    // P1-1a: Server-side session ID binding rejects mismatched expectedSessionId with HTTP 409
    const directRes = await fetch(`http://127.0.0.1:${addr.port}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ method: 'closeSessionApps', params: {}, expectedSessionId: 3 }),
    });
    assert.equal(directRes.status, 409);
    assert.deepEqual(agent4Calls, [], 'HTTP 409 mismatch must block handler execution completely');

    // P1-1b & P2-7 (Mismatch persists diagnostics in ping() AND disconnect skips destructive RPCs):
    const pMismatch = await mgr.ping();
    assert.equal(pMismatch.connected, false);
    assert.equal(pMismatch.sessionMismatch, true);
    const stMismatch = await mgr.getStatus();
    assert.match(stMismatch.lastError || '', /会话 ID 不匹配/);
    assert.match(stMismatch.lastAgentDiagnostics || '', /会话 ID 不匹配/);
    await mgr.disconnect({ logoff: true });
    assert.deepEqual(agent4Calls, [], 'disconnect must NEVER send closeSessionApps/shutdown to a rejected session-mismatched agent');

    // P2-2 & P2-5 (Unconfirmed safeToRetry=false launch prevents automatic redispatch AND uses injected autostart spy, never real Startup):
    const launchCountBefore = hostCalls.filter((c) => c.method === 'launch_in_session').length;
    nextConnectResult = { connected: true, childSessionId: 3, previewVisible: false };
    nextLaunchResult = { ok: false, state: 'unconfirmed', cancelled: false, safeToRetry: false, error: 'unconfirmed_stop_failed' };
    await mgr.connect({ showPreview: false });
    await new Promise((r) => setTimeout(r, 120));
    const launchCountAfterInitial = hostCalls.filter((c) => c.method === 'launch_in_session').length;
    assert.equal(launchCountAfterInitial - launchCountBefore, 1);
    assert.ok(autostartFallbackCalls >= 1, 'autostartInstaller seam must intercept fallback without touching real Startup folder');
    await assert.rejects(() => mgr.ensureConnected({ timeoutMs: 250 }), /超时/);
    assert.equal(
      hostCalls.filter((c) => c.method === 'launch_in_session').length,
      launchCountAfterInitial,
      'unconfirmed safeToRetry=false must NOT trigger automatic redispatch',
    );
    nextLaunchResult = null;

    // P1-3 (Authoritative SID change via login_complete bumps connGen so prior ensureConnected cannot log off replacement Session 4):
    nextConnectResult = { connected: true, childSessionId: 3, previewVisible: false };
    const staleEnsure = mgr.ensureConnected({ timeoutMs: 300 });
    await new Promise((r) => setTimeout(r, 60));
    const hostDiscCountBefore = hostCalls.filter((c) => c.method === 'disconnect').length;
    mockProc.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
    await assert.rejects(() => staleEnsure, /连接状态已变更/);
    await new Promise((r) => setTimeout(r, 350));
    const stGen2 = await mgr.getStatus();
    assert.equal(stGen2.rdpConnected, true);
    assert.equal(stGen2.childSessionId, 4);
    assert.equal(stGen2.agentConnected, true);
    assert.equal(stGen2.agentLaunchState, 'online');
    assert.equal(
      hostCalls.filter((c) => c.method === 'disconnect').length,
      hostDiscCountBefore,
      'stale ensureConnected must NEVER issue disconnect/logoff after authoritative SID changed to 4',
    );

    // P1-4 (Concurrent disconnects serialize/coalesce cleanly without tearing down a replacement session):
    let releaseCloseApps;
    const origClose = agent4;
    await origClose.stop();
    agent4 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: addr.port,
      token,
      sessionId: 4,
      handlers: {
        closeSessionApps: async () => {
          if (closeAppsDeferred) await closeAppsDeferred.promise;
          return { ok: true, closed: [] };
        },
        releaseAll: async () => ({ ok: true, released: [] }),
        onShutdown: () => {},
      },
    });
    await agent4.start();
    assert.equal((await mgr.ping()).connected, true);
    closeAppsDeferred = { promise: new Promise((r) => { releaseCloseApps = r; }) };
    const discA = mgr.disconnect({ logoff: true });
    await new Promise((r) => setTimeout(r, 40));
    const discB = mgr.disconnect({ logoff: false });
    releaseCloseApps();
    closeAppsDeferred = null;
    await Promise.all([discA, discB]);
    assert.equal((await mgr.getStatus()).rdpConnected, false);

    // P2-2 & P2-3 & P2-7: After Scheduler launch (safeToRetry: false) + verified handshake, later agent crash CAN relaunch,
    // and failed RPC self-heal establishes terminal 'timeout' (never stuck 'starting')!
    await agent4.stop();
    agent4 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: addr.port,
      token,
      sessionId: 4,
      handlers: {
        click: async () => ({ ok: true }),
        releaseAll: async () => ({ ok: true, released: [] }),
      },
    });
    await agent4.start();
    nextConnectResult = { connected: true, childSessionId: 4, previewVisible: true };
    await mgr.connect({ showPreview: true });
    assert.equal((await mgr.ping()).connected, true);
    assert.equal((await mgr.getStatus()).agentLaunchState, 'online');

    // Stop agent4 -> ping transitions online -> failed; RPC self-heal DOES relaunch (cleared by verified handshake) and finalizes 'timeout'
    await agent4.stop();
    agent4 = null;
    const pAfterDie = await mgr.ping();
    assert.equal(pAfterDie.connected, false);
    const stAfterDie = await mgr.getStatus();
    assert.equal(stAfterDie.agentConnected, false);
    assert.equal(stAfterDie.agentLaunchState, 'failed');

    const launchesBeforeCrashHeal = hostCalls.filter((c) => c.method === 'launch_in_session').length;
    await assert.rejects(() => mgr.rpc('click', { x: 10, y: 10 }), /ECONNREFUSED|IPC/);
    assert.equal(
      hostCalls.filter((c) => c.method === 'launch_in_session').length,
      launchesBeforeCrashHeal + 1,
      'verified handshake must clear uncertain-dispatch suppression so a real crash CAN trigger recovery relaunch',
    );
    const stAfterHealFail = await mgr.getStatus();
    assert.equal(stAfterHealFail.agentConnected, false);
    assert.equal(stAfterHealFail.agentLaunchState, 'timeout', 'failed RPC self-heal must establish terminal timeout, never leave starting');
    assert.ok(stAfterHealFail.lastError.length > 0);
    assert.ok(stAfterHealFail.lastAgentDiagnostics.length > 0);

    // P2-3: Preview-visible session losing its agent -> ensureConnected timeout MUST finalize 'timeout' without reverting
    await assert.rejects(() => mgr.ensureConnected({ timeoutMs: 220 }), /超时/);
    assert.equal((await mgr.getStatus()).agentLaunchState, 'timeout');

    // P2-7b: Overlapping retryAgentLaunch() while a launch is in-flight coalesces WITHOUT invalidating connGen
    let resolveLaunch;
    launchDeferred = { promise: new Promise((r) => { resolveLaunch = r; }) };
    const firstRetry = mgr.retryAgentLaunch();
    await new Promise((r) => setTimeout(r, 40));
    const overlappingRetry = await mgr.retryAgentLaunch();
    assert.equal(overlappingRetry.inFlight, true, 'overlapping retry must coalesce instead of cancelling active launch');
    resolveLaunch({ ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: 4 });
    const firstRes = await firstRetry;
    assert.equal(firstRes.ok, true, 'first launch result must NOT be discarded by overlapping retry');
    launchDeferred = null;

    // P1-6: shutdown() during an in-flight disconnect({logoff:true}) MUST preserve active teardown so --logoff-session completes!
    cliCalls = [];
    agent4 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: addr.port,
      token,
      sessionId: 4,
      handlers: {
        closeSessionApps: async () => {
          if (closeAppsDeferred) await closeAppsDeferred.promise;
          return { ok: true, closed: [] };
        },
        releaseAll: async () => ({ ok: true, released: [] }),
        onShutdown: () => {},
      },
    });
    await agent4.start();
    assert.equal((await mgr.ping()).connected, true);
    let releaseShutdownCloseApps;
    closeAppsDeferred = { promise: new Promise((r) => { releaseShutdownCloseApps = r; }) };
    const inflightLogoff = mgr.disconnect({ logoff: true });
    await new Promise((r) => setTimeout(r, 40));
    const shutPromise = mgr.shutdown({ budgetMs: 3000 });
    await new Promise((r) => setTimeout(r, 30));
    releaseShutdownCloseApps();
    closeAppsDeferred = null;
    await Promise.all([inflightLogoff, shutPromise]);
    assert.ok(
      cliCalls.some((a) => a.includes('--logoff-session=4')),
      'shutdown() joining an active disconnect({logoff:true}) must NOT cancel its --logoff-session=4',
    );
  } finally {
    await mgr.shutdown();
    if (agent4) await agent4.stop().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GAP-155: deferred initial ensureConnected() ping race cannot adopt or log off a replacement Session 5', async () => {
  if (process.platform !== 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-pingrace-'));
  const token = crypto.randomBytes(12).toString('hex');
  const cliCalls = [];
  let releaseFirstPing = null;
  let pingCount = 0;

  // Custom tiny loopback HTTP server that holds the 1st ping pending, then answers as Session 5
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.method === 'ping') {
        pingCount += 1;
        if (pingCount === 1) {
          releaseFirstPing = () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'delayed_initial_failure' }));
          };
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 55555, sessionId: 5, sessionName: '7A78#0' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { ok: true } }));
    });
  });

  const mgr = createChildSessionManager({
    dataDir: tmp,
    projectRoot: process.cwd(),
    runCli: async (_exe, args) => { cliCalls.push([...args]); return { ok: true }; },
    spawnHost: () => createMockHostProcess(async (req) => {
      if (req.method === 'connect') return { connected: true, childSessionId: 5, previewVisible: false };
      if (req.method === 'launch_in_session') return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', sessionId: 5 };
      return { ok: true };
    }),
  });

  try {
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    mgr.saveConfig({ host: '127.0.0.1', port: srv.address().port, token });

    // Start ensureConnected() (holds on initial ping #1)
    const oldEnsure = mgr.ensureConnected({ timeoutMs: 250 });
    for (let i = 0; i < 40 && !releaseFirstPing; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(releaseFirstPing, 'initial ensureConnected ping must be pending');

    // Establish replacement Session #5 while oldEnsure is still awaiting its initial ping!
    await mgr.connect({ showPreview: false });
    releaseFirstPing();

    // Old ensureConnected MUST reject immediately without adopting or logging off Session #5
    await assert.rejects(() => oldEnsure, /连接状态已变更/);
    await new Promise((r) => setTimeout(r, 320));
    const st = await mgr.getStatus();
    assert.equal(st.rdpConnected, true);
    assert.equal(st.childSessionId, 5);
    assert.equal(st.agentConnected, true);
    assert.equal(cliCalls.some((a) => a.some((x) => x.includes('--logoff-session=5'))), false);
  } finally {
    await mgr.shutdown();
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GAP-155 Round 5: covers all 10 remaining lifecycle/teardown/state/broadcast invariants deterministically', async () => {
  if (process.platform !== 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-r5-'));
  const token = crypto.randomBytes(12).toString('hex');

  // --- A) #4 Cold-start env-only SID protection + #3 Delayed checkEnvironment & connect SID cannot overwrite newer SID ---
  {
    const cliCalls = [];
    let releaseEnv = null;
    let connectDeferred = null;
    let mockProc = null;
    const mgrA = createChildSessionManager({
      dataDir: path.join(tmp, 'a'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => {
        cliCalls.push([...args]);
        if (args.includes('--check-env')) {
          if (releaseEnv === 'hold') {
            return await new Promise((resolve) => {
              releaseEnv = () => resolve({ ok: true, childSessionId: 3, isAdmin: false, otherSessions: [] });
            });
          }
          return { ok: true, childSessionId: 3, isAdmin: false, otherSessions: [] };
        }
        return { ok: true };
      },
      spawnHost: () => {
        mockProc = createMockHostProcess(async (req) => {
          if (req.method === 'connect') {
            if (connectDeferred) return await connectDeferred.promise;
            return { connected: true, childSessionId: 0, previewVisible: false };
          }
          if (req.method === 'status') return { ok: true, connected: true, childSessionId: null };
          if (req.method === 'launch_in_session') return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: req.params.sessionId };
          return { ok: true };
        });
        return mockProc;
      },
    });
    try {
      // #4: Cold-start --check-env discovers SID 3 -> closeOtherSessions MUST pass --keep-sid=3
      await mgrA.checkEnvironment();
      cliCalls.length = 0;
      await mgrA.closeOtherSessions();
      assert.ok(cliCalls.some((a) => a.includes('--keep-sid=3')), 'cold-start env-discovered SID 3 must be protected via --keep-sid=3');

      // #3a: Delayed checkEnvironment(SID 3) releasing after RDP connects without host SID MUST NOT promote ownership!
      await mgrA.connect({ showPreview: false });
      releaseEnv = 'hold';
      const delayedEnvP = mgrA.checkEnvironment();
      await new Promise((r) => setTimeout(r, 20));
      releaseEnv();
      await delayedEnvP;
      await assert.rejects(() => mgrA.rpc('click', { x: 1, y: 1 }), /宿主身份尚未确认/, 'env snapshot must never establish RPC/ownership SID');
      cliCalls.length = 0;
      await mgrA.disconnect({ logoff: true });
      assert.equal(cliCalls.some((a) => a.some((x) => x.includes('--logoff-session=3'))), false, 'env snapshot SID 3 must never authorize --logoff-session=3');

      // #3b: login_complete(4) arriving during connect() await MUST NOT be overwritten by older connect result(3)
      let resolveOldConnect;
      connectDeferred = { promise: new Promise((r) => { resolveOldConnect = r; }) };
      const connP = mgrA.connect({ showPreview: false });
      await new Promise((r) => setTimeout(r, 30));
      mockProc.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
      await new Promise((r) => setTimeout(r, 20));
      resolveOldConnect({ connected: true, childSessionId: 3, previewVisible: false });
      connectDeferred = null;
      const stAfter = await connP;
      assert.equal(stAfter.childSessionId, 4, 'older connect response(3) must NEVER overwrite authoritative login_complete(4)');
    } finally {
      await mgrA.shutdown();
    }
  }

  // --- B) #2 Late notifyRunFinished + #5 Pre-RPC native ownership revalidation + #6 Slow closeSessionApps vs shutdown budget ---
  {
    const agent3Calls = [];
    let holdCloseAppsMs = 0;
    const agent3 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: 0,
      token,
      sessionId: 3,
      handlers: {
        closeSessionApps: async () => {
          agent3Calls.push('closeSessionApps');
          if (holdCloseAppsMs > 0) await new Promise((r) => setTimeout(r, holdCloseAppsMs));
          return { ok: true, closed: [] };
        },
        releaseAll: async () => { agent3Calls.push('releaseAll'); return { ok: true, released: [] }; },
        click: async () => { agent3Calls.push('click'); return { ok: true }; },
        onShutdown: () => { agent3Calls.push('shutdown'); },
      },
    });
    const addr3 = await agent3.start();
    const hostCalls = [];
    const cliCalls = [];
    let hostStatusSid = 3;
    let mockProc = null;
    const mgrB = createChildSessionManager({
      dataDir: path.join(tmp, 'b'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => { cliCalls.push([...args]); return { ok: true }; },
      spawnHost: () => {
        mockProc = createMockHostProcess(async (req) => {
          hostCalls.push(req);
          if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
          if (req.method === 'status') return { ok: true, connected: true, childSessionId: hostStatusSid };
          if (req.method === 'launch_in_session') return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: req.params.sessionId };
          if (req.method === 'disconnect') return { ok: true, connected: false };
          return { ok: true };
        });
        return mockProc;
      },
    });
    try {
      mgrB.saveConfig({ host: '127.0.0.1', port: addr3.port, token, idlePolicy: 'logoff', idleTimeoutSec: 20 });
      await mgrB.connect({ showPreview: false });
      assert.equal((await mgrB.ping()).connected, true);

      // #5: Native host silently moved to SID 4 -> disconnect() MUST refuse BEFORE calling closeSessionApps/shutdown!
      hostStatusSid = 4;
      agent3Calls.length = 0;
      const hostDiscBefore = hostCalls.filter((c) => c.method === 'disconnect').length;
      cliCalls.length = 0;
      const skipRes = await mgrB.disconnect({ logoff: true });
      assert.equal(skipRes.ok, false);
      assert.equal(skipRes.skipped, true);
      assert.equal(skipRes.reason, 'session_id_mismatch');
      assert.deepEqual(agent3Calls, [], 'pre-RPC native ownership mismatch must block closeSessionApps & shutdown');
      assert.equal(hostCalls.filter((c) => c.method === 'disconnect').length, hostDiscBefore);
      assert.equal(cliCalls.length, 0);
      hostStatusSid = 3;

      // #2: Start run in Session 3 -> switch to Session 4 -> late Session 3 notifyRunFinished() MUST NOT schedule idle timer on Session 4!
      const tok3 = mgrB.notifyRunStarted();
      mockProc.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
      await new Promise((r) => setTimeout(r, 30));
      mgrB.notifyRunFinished(tok3);
      assert.equal((await mgrB.getStatus()).idleScheduledAt, null, 'late Session 3 finalization must NEVER schedule idle logoff on replacement Session 4');
      // Starting & finishing a run belonging to Session 4 DOES schedule idle timer cleanly
      const tok4 = mgrB.notifyRunStarted();
      mgrB.notifyRunFinished(tok4);
      assert.ok((await mgrB.getStatus()).idleScheduledAt > Date.now(), 'same-session run completion must still schedule idle timer');

      // #6b: Ordinary host 'disconnected' event preserves hostOwnedChildSid so disconnect({logoff:true}) still logs off Session 4!
      mockProc.emitEvent({ event: 'disconnected', reason: 1 });
      await new Promise((r) => setTimeout(r, 30));
      cliCalls.length = 0;
      hostStatusSid = 4;
      await mgrB.disconnect({ logoff: true });
      assert.ok(cliCalls.some((a) => a.includes('--logoff-session=4')), 'retained hostOwnedChildSid after ordinary disconnect must still allow verified logoff');

      // #6a: Ordinary logoff with slow 2500ms closeSessionApps + shutdown({budgetMs: 1800}) MUST abort cleanup RPC early and STILL complete --logoff-session=3!
      hostStatusSid = 3;
      await mgrB.connect({ showPreview: false });
      assert.equal((await mgrB.ping()).connected, true);
      holdCloseAppsMs = 2500;
      cliCalls.length = 0;
      const hostDiscBeforeShut = hostCalls.filter((c) => c.method === 'disconnect').length;
      const slowDiscP = mgrB.disconnect({ logoff: true });
      await new Promise((r) => setTimeout(r, 40));
      const shutT0 = Date.now();
      const shutRes = mgrB.shutdown({ budgetMs: 1800 });
      await Promise.all([slowDiscP, shutRes]);
      const elapsed = Date.now() - shutT0;
      assert.ok(elapsed < 2200, `shutdown must shorten slow closeSessionApps cleanly (took ${elapsed}ms)`);
      assert.ok(hostCalls.filter((c) => c.method === 'disconnect').length > hostDiscBeforeShut, 'native host disconnect must execute within shutdown budget');
      assert.ok(cliCalls.some((a) => a.includes('--logoff-session=3')), 'native --logoff-session=3 must complete despite slow 2500ms closeSessionApps');
    } finally {
      await mgrB.shutdown().catch(() => {});
      await agent3.stop().catch(() => {});
    }
  }

  // --- C) #8 (RPC self-heal 2nd crash + pre-dispatch safeToRetry + repeated connect preserves uncertainty)
  //        & #9 (endpoint change during startup + HTTP 409 after transient recovery + manual retry with concurrent ensureConnected)
  //        & #10 (delayed Session 3 broadcast cannot overwrite Session 4 online broadcast) ---
  {
    const broadcasts = [];
    let currentSid = 4;
    let respondWith409OnClick = false;
    let agentOnline = true;
    let holdNextPing = false;
    let releaseHeldPing = null;
    let heldPingSid = 3;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (!agentOnline) {
          req.socket.destroy();
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (body.method === 'ping') {
          if (holdNextPing) {
            holdNextPing = false;
            const sidForHeld = heldPingSid;
            releaseHeldPing = () => {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 1001, sessionId: sidForHeld } }));
            };
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 1002, sessionId: currentSid } }));
          return;
        }
        if (body.method === 'click' && respondWith409OnClick) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'session_id_mismatch' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { ok: true } }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port1 = srv.address().port;

    // Closed ephemeral port for ECONNREFUSED simulation
    const closedSrv = http.createServer();
    await new Promise((r) => closedSrv.listen(0, '127.0.0.1', r));
    const closedPort = closedSrv.address().port;
    await new Promise((r) => closedSrv.close(r));

    const hostCalls = [];
    let launchBehavior = 'ok';
    let mockProc = null;
    let toggleSrv = null;
    const mgrC = createChildSessionManager({
      dataDir: path.join(tmp, 'c'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      broadcast: (ev) => broadcasts.push(ev),
      runCli: async () => ({ ok: true }),
      spawnHost: () => {
        mockProc = createMockHostProcess(async (req) => {
          hostCalls.push(req);
          if (req.method === 'connect') return { connected: true, childSessionId: 4, previewVisible: false };
          if (req.method === 'status') return { ok: true, connected: true, childSessionId: currentSid };
          if (req.method === 'launch_in_session') {
            if (launchBehavior === 'pre_dispatch_fail') {
              return { ok: false, safeToRetry: true, error: 'target_session_has_no_interactive_user(sid=4)' };
            }
            if (launchBehavior === 'unconfirmed') {
              return { ok: false, safeToRetry: false, state: 'unconfirmed', error: 'unconfirmed' };
            }
            if (launchBehavior === 'revive_port1') {
              // Simulate agent restarting on port1 shortly after launch_in_session
              setTimeout(() => { mgrC.saveConfig({ port: port1 }); }, 80);
              return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: req.params.sessionId };
            }
            return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: req.params.sessionId };
          }
          return { ok: true };
        });
        return mockProc;
      },
    });

    try {
      // #8b: Pre-dispatch failure (safeToRetry: true) MUST allow login_complete to retry!
      mgrC.saveConfig({ host: '127.0.0.1', port: closedPort, token });
      launchBehavior = 'pre_dispatch_fail';
      await mgrC.connect({ showPreview: false });
      await new Promise((r) => setTimeout(r, 80));
      const launchesAfterPreFail = hostCalls.filter((c) => c.method === 'launch_in_session').length;
      assert.equal(launchesAfterPreFail, 1);
      launchBehavior = 'ok';
      mockProc.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        hostCalls.filter((c) => c.method === 'launch_in_session').length,
        2,
        'pre-dispatch failure with safeToRetry:true must allow login_complete retry',
      );

      // #8c: Repeating connect() against same connected host MUST preserve pendingDispatchUncertain (NO double launch!)
      await mgrC.disconnect({ logoff: true });
      launchBehavior = 'unconfirmed';
      await mgrC.connect({ showPreview: false });
      await new Promise((r) => setTimeout(r, 80));
      const launchesBeforeDupConnect = hostCalls.filter((c) => c.method === 'launch_in_session').length;
      await mgrC.connect({ showPreview: false });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        hostCalls.filter((c) => c.method === 'launch_in_session').length,
        launchesBeforeDupConnect,
        'repeated connect() on same connected host must NOT clear uncertainty or double-launch',
      );

      // #9a: Port change during startup invalidates old bridge WITHOUT stranding rdpConnecting/starting!
      const oldBridge = mgrC.createBridge();
      mgrC.saveConfig({ port: port1 });
      await assert.rejects(() => oldBridge.click(1, 1), /端点配置已变更/, 'port change must invalidate pre-existing bridge');
      await new Promise((r) => setTimeout(r, 420));
      const stAfterPortSwitch = await mgrC.getStatus();
      assert.equal(stAfterPortSwitch.agentConnected, true, 'polling must recover cleanly on the new port');
      assert.equal(stAfterPortSwitch.agentLaunchState, 'online');

      // #9c: Manual retryAgentLaunch() does NOT abort a concurrent ensureConnected() on the same session!
      mgrC.saveConfig({ port: closedPort });
      launchBehavior = 'ok';
      const concurrentEnsure = mgrC.ensureConnected({ timeoutMs: 2500 });
      await new Promise((r) => setTimeout(r, 60));
      const manualRetryRes = await mgrC.retryAgentLaunch();
      assert.equal(manualRetryRes.ok, true);
      mgrC.saveConfig({ port: port1 });
      const ensureResult = await concurrentEnsure;
      assert.equal(ensureResult.ok, true, 'manual retry must NOT abort concurrent ensureConnected() on same session');

      // #8a & #9b: RPC self-heal resets pendingDispatchUncertain (allowing a 2nd crash recovery),
      // and HTTP 409 immediately after transient recovery ping finalizes 'failed' (never stuck 'starting' or 'online')!
      await mgrC.disconnect({ logoff: true });
      await mgrC.connect({ showPreview: false });
      assert.equal((await mgrC.ping()).connected, true);
      // Crash #1: stop listening by switching to closedPort, then revive via temporary server on closedPort
      let tempSrv1 = null;
      launchBehavior = 'ok';
      // Build custom manager-level revival by binding temp server right when launch_in_session fires:
      const origSpawn = null;
      void origSpawn;
      // Switch to a fresh toggleable port for deterministic crash #1 -> recover -> crash #2 -> HTTP 409
      let togglePort = 0;
      const startToggleSrv = async () => {
        toggleSrv = http.createServer((req, res) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            if (body.method === 'ping') {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 2002, sessionId: 4 } }));
              return;
            }
            if (body.method === 'click' && respondWith409OnClick) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: 'session_id_mismatch' }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { ok: true } }));
          });
        });
        await new Promise((r) => toggleSrv.listen(togglePort, '127.0.0.1', r));
        togglePort = toggleSrv.address().port;
      };
      await startToggleSrv();
      mgrC.saveConfig({ port: togglePort });
      assert.equal((await mgrC.ping()).connected, true);

      // Crash #1: close toggleSrv, trigger rpc('click'), restart toggleSrv after 100ms (simulating relaunch!)
      await new Promise((r) => toggleSrv.close(r));
      toggleSrv = null;
      const launchesBeforeCrash1 = hostCalls.filter((c) => c.method === 'launch_in_session').length;
      setTimeout(() => { void startToggleSrv(); }, 120);
      const click1Res = await mgrC.rpc('click', { x: 5, y: 5 });
      assert.equal(click1Res.ok, true);
      assert.equal(
        hostCalls.filter((c) => c.method === 'launch_in_session').length,
        launchesBeforeCrash1 + 1,
        'crash #1 must relaunch once',
      );

      // Crash #2 immediately WITHOUT calling mgrC.ping(): because RPC self-heal called applyVerifiedAgentHandshake(),
      // pendingDispatchUncertain MUST be cleared so crash #2 relaunches too — and when click gets HTTP 409, state finalizes 'failed'!
      await new Promise((r) => toggleSrv.close(r));
      toggleSrv = null;
      respondWith409OnClick = true;
      broadcasts.length = 0;
      const launchesBeforeCrash2 = hostCalls.filter((c) => c.method === 'launch_in_session').length;
      setTimeout(() => { void startToggleSrv(); }, 120);
      await assert.rejects(() => mgrC.rpc('click', { x: 6, y: 6 }), /session_id_mismatch/);
      assert.equal(
        hostCalls.filter((c) => c.method === 'launch_in_session').length,
        launchesBeforeCrash2 + 1,
        'RPC self-heal must reset pendingDispatchUncertain so a 2nd crash CAN relaunch',
      );
      // Close toggleSrv before getStatus() so ping cannot immediately heal it back to online — verify 409 finalized 'failed'!
      await new Promise((r) => toggleSrv.close(r));
      toggleSrv = null;
      const stAfter409 = await mgrC.getStatus();
      assert.equal(stAfter409.agentConnected, false);
      assert.equal(stAfter409.agentLaunchState, 'failed', 'HTTP 409 after transient recovery must finalize failed, never leave starting');
      assert.match(stAfter409.lastError || '', /会话 ID 不匹配/);
      respondWith409OnClick = false;
      void tempSrv1;

      // #10: Delayed Session 3 status broadcast MUST NOT overwrite newer Session 4 online broadcast!
      await mgrC.disconnect({ logoff: true });
      mgrC.saveConfig({ port: port1 });
      currentSid = 3;
      heldPingSid = 3;
      broadcasts.length = 0;
      await mgrC.connect({ showPreview: false }); // connects with SID 4 first, switch to SID 3 via event
      mockProc.emitEvent({ event: 'login_complete', childSessionId: 3, previewVisible: false });
      await new Promise((r) => setTimeout(r, 80));
      // Hold next Session 3 ping triggered by an event broadcast
      holdNextPing = true;
      mockProc.emitEvent({ event: 'preview_changed', previewVisible: true });
      for (let i = 0; i < 30 && !releaseHeldPing; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(releaseHeldPing, 'Session 3 status broadcast ping must be held');
      // Transition to Session 4 and wait for it to come online & broadcast
      currentSid = 4;
      mockProc.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
      await new Promise((r) => setTimeout(r, 450));
      // Release delayed Session 3 status ping now!
      releaseHeldPing();
      await new Promise((r) => setTimeout(r, 120));
      const finalBroadcast = broadcasts[broadcasts.length - 1]?.status;
      assert.ok(finalBroadcast, 'must have received Session 4 online broadcast');
      assert.equal(finalBroadcast.childSessionId, 4);
      assert.equal(finalBroadcast.agentConnected, true, 'delayed Session 3 broadcast must NEVER overwrite Session 4 agentConnected=true');
      assert.equal(finalBroadcast.agentLaunchState, 'online');
      for (const b of broadcasts) {
        if (b?.status && b.status.agentConnected === false) {
          assert.notEqual(b.status.agentLaunchState, 'online', 'status snapshot must never have contradictory agentConnected=false + agentLaunchState=online');
        }
      }
    } finally {
      await mgrC.shutdown().catch(() => {});
      if (toggleSrv) await new Promise((r) => toggleSrv.close(r)).catch(() => {});
      await new Promise((r) => srv.close(r));
    }
  }

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('GAP-155 Round 6: covers all 11 lifecycle/teardown/ownership/launch races deterministically', async () => {
  if (process.platform !== 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-r6-'));
  const token = crypto.randomBytes(12).toString('hex');

  // --- Group 1: #1 (replacement during status precheck), #2 (failed CLI logoff preserves ownership),
  //              #3 (stale bridge registration + unknown token ignored), #4 (auto cleanup skips newly active run),
  //              #5 (cleanup RPC endpointGen pinned), #10 (replacement during teardown restarts launch & polling) ---
  {
    const agent3Calls = [];
    const agent4Calls = [];
    const agentOtherPortCalls = [];
    let holdCloseApps = null;
    const agent3 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: 0,
      token,
      sessionId: 3,
      handlers: {
        closeSessionApps: async () => {
          agent3Calls.push('closeSessionApps');
          if (holdCloseApps) await holdCloseApps.promise;
          return { ok: true, closed: [] };
        },
        releaseAll: async () => { agent3Calls.push('releaseAll'); return { ok: true, released: [] }; },
        click: async () => { agent3Calls.push('click'); return { ok: true }; },
        onShutdown: () => { agent3Calls.push('shutdown'); },
      },
    });
    const agent4 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: 0,
      token,
      sessionId: 4,
      handlers: {
        closeSessionApps: async () => { agent4Calls.push('closeSessionApps'); return { ok: true, closed: [] }; },
        releaseAll: async () => { agent4Calls.push('releaseAll'); return { ok: true, released: [] }; },
        click: async () => { agent4Calls.push('click'); return { ok: true }; },
        onShutdown: () => { agent4Calls.push('shutdown'); },
      },
    });
    const agentOtherPort = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: 0,
      token,
      sessionId: 3,
      handlers: {
        closeSessionApps: async () => { agentOtherPortCalls.push('closeSessionApps'); return { ok: true, closed: [] }; },
        releaseAll: async () => { agentOtherPortCalls.push('releaseAll'); return { ok: true, released: [] }; },
        onShutdown: () => { agentOtherPortCalls.push('shutdown'); },
      },
    });
    const [addr3, addr4, addrOther] = await Promise.all([agent3.start(), agent4.start(), agentOtherPort.start()]);

    let statusDeferred = null;
    let mockHostSid = 3;
    let nextCliLogoffRes = { ok: true };
    const cliCalls = [];
    const hostCalls = [];
    let mockProc = null;
    const mgr = createChildSessionManager({
      dataDir: path.join(tmp, 'g1'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => {
        cliCalls.push([...args]);
        if (args.some((x) => x.startsWith('--logoff-session='))) return nextCliLogoffRes;
        return { ok: true };
      },
      spawnHost: () => {
        mockProc = createMockHostProcess(async (req) => {
          hostCalls.push(req);
          if (req.method === 'connect') return { connected: true, childSessionId: mockHostSid, previewVisible: false };
          if (req.method === 'status') {
            if (statusDeferred) return await statusDeferred.promise;
            return { ok: true, connected: true, childSessionId: mockHostSid };
          }
          if (req.method === 'launch_in_session') {
            return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: req.params.sessionId };
          }
          return { ok: true, connected: false };
        });
        return mockProc;
      },
    });

    try {
      // #1: Hold status(3), deliver login_complete(4), release old status(3) -> MUST refuse (stale_generation) and NOT log off Session 4!
      mgr.saveConfig({ host: '127.0.0.1', port: addr3.port, token, idlePolicy: 'logoff', idleTimeoutSec: 20 });
      await mgr.connect({ showPreview: false });
      assert.equal((await mgr.ping()).connected, true);
      let releaseStatus3;
      statusDeferred = { promise: new Promise((r) => { releaseStatus3 = r; }) };
      cliCalls.length = 0;
      const discP = mgr.disconnect({ logoff: true }); // NO expectedGen, matching REST route!
      await new Promise((r) => setTimeout(r, 30));
      mgr.saveConfig({ port: addr4.port });
      mockProc.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
      await new Promise((r) => setTimeout(r, 30));
      releaseStatus3({ ok: true, connected: true, childSessionId: 3 });
      statusDeferred = null;
      const discRes1 = await discP;
      assert.equal(discRes1.ok, false);
      assert.equal(discRes1.skipped, true);
      assert.equal(discRes1.reason, 'stale_generation');
      assert.deepEqual(agent4Calls, [], 'replacement Session 4 must receive zero cleanup RPCs');
      assert.equal(cliCalls.some((a) => a.some((x) => x.includes('--logoff-session=4'))), false, 'replacement Session 4 must NEVER be logged off');
      assert.equal((await mgr.getStatus()).childSessionId, 4);

      // #3: Stale bridge registration rejected & unknown explicit runToken ignored (never pops unrelated active run!)
      const bridgeSid4 = mgr.createBridge();
      const activeTok4 = mgr.notifyRunStarted(bridgeSid4);
      assert.ok(activeTok4 > 0);
      // Unknown explicit token must NOT pop activeTok4!
      mgr.notifyRunFinished(999999);
      mgr.notifyRunFinished(null);
      assert.equal((await mgr.getStatus()).activeChildRuns, 1, 'unknown/null explicit token must never remove active run');
      // Switch to Session 5 -> registering old bridgeSid4 MUST return null and NOT attach to Session 5!
      mockHostSid = 5;
      mockProc.emitEvent({ event: 'login_complete', childSessionId: 5, previewVisible: false });
      await new Promise((r) => setTimeout(r, 20));
      const staleTok = mgr.notifyRunStarted(bridgeSid4);
      assert.equal(staleTok, null, 'stale bridge from Session 4 must be rejected by notifyRunStarted');
      mgr.notifyRunFinished(staleTok);
      assert.equal((await mgr.getStatus()).idleScheduledAt, null, 'stale bridge finalization must never schedule Session 5 idle logoff');
      // Clean up Session 5 back to Session 3 for next assertions
      await mgr.disconnect({ logoff: true });

      // #4: Automatic idle/timeout cleanup (requireNoActiveRuns: true) aborts if a run starts while awaiting host status!
      mockHostSid = 3;
      mgr.saveConfig({ port: addr3.port });
      await mgr.connect({ showPreview: false });
      assert.equal((await mgr.ping()).connected, true);
      let releaseStatusForRun;
      statusDeferred = { promise: new Promise((r) => { releaseStatusForRun = r; }) };
      agent3Calls.length = 0;
      cliCalls.length = 0;
      const autoDiscP = mgr.disconnect({ logoff: true, requireNoActiveRuns: true });
      await new Promise((r) => setTimeout(r, 30));
      const runDuringPrecheck = mgr.notifyRunStarted();
      releaseStatusForRun({ ok: true, connected: true, childSessionId: 3 });
      statusDeferred = null;
      const autoDiscRes = await autoDiscP;
      assert.equal(autoDiscRes.ok, false);
      assert.equal(autoDiscRes.skipped, true);
      assert.equal(autoDiscRes.reason, 'active_runs_present');
      assert.deepEqual(agent3Calls, [], 'auto cleanup must not close apps for a newly active run');
      assert.equal(cliCalls.length, 0);
      mgr.notifyRunFinished(runDuringPrecheck);

      // #5: Endpoint change mid-disconnect prevents subsequent shutdown RPC from reaching the new port!
      let releaseClose5;
      holdCloseApps = { promise: new Promise((r) => { releaseClose5 = r; }) };
      agentOtherPortCalls.length = 0;
      const discEpP = mgr.disconnect({ logoff: true });
      await new Promise((r) => setTimeout(r, 40));
      mgr.saveConfig({ port: addrOther.port });
      releaseClose5();
      holdCloseApps = null;
      await discEpP;
      assert.deepEqual(agentOtherPortCalls, [], 'cleanup shutdown/releaseAll RPC must NEVER switch to reconfigured port mid-disconnect');

      // #2: Failed/skipped CLI logoff after host exit MUST preserve managed-disconnected ownership & block Session 4!
      mgr.saveConfig({ port: addr3.port });
      await mgr.connect({ showPreview: false });
      mockProc.kill(); // host exited while Session 3 still owned (retained hostOwnedChildSid=3)
      await new Promise((r) => setTimeout(r, 30));
      mgr.saveConfig({ port: addr4.port });
      nextCliLogoffRes = { ok: false, skipped: true, reason: 'no_active_child_session_for_caller' };
      const failedLogoffRes = await mgr.disconnect({ logoff: true });
      assert.equal(failedLogoffRes.ok, false);
      assert.equal(failedLogoffRes.skipped, true);
      assert.equal(failedLogoffRes.logoffConfirmed, false);
      const pingAfterFailedLogoff = await mgr.ping();
      assert.equal(pingAfterFailedLogoff.connected, false, 'failed logoff must preserve managed-disconnected state');
      assert.equal(pingAfterFailedLogoff.disconnectedManagedSession, true);
      await assert.rejects(() => mgr.createBridge().click(1, 1), /RDP 未连接/);
      assert.deepEqual(agent4Calls, [], 'failed logoff must never reopen unbound Session 4 access');
      nextCliLogoffRes = { ok: true };
      await mgr.disconnect({ logoff: true });

      // #10: Replacement login_complete(4) arriving DURING teardown returns stale_generation AND restarts launch+polling after unlock!
      mgr.saveConfig({ port: addr3.port });
      await mgr.connect({ showPreview: false });
      assert.equal((await mgr.ping()).connected, true);
      let releaseClose10;
      holdCloseApps = { promise: new Promise((r) => { releaseClose10 = r; }) };
      const disc10P = mgr.disconnect({ logoff: true });
      await new Promise((r) => setTimeout(r, 40));
      mgr.saveConfig({ port: addr4.port });
      const launchesBefore10 = hostCalls.filter((c) => c.method === 'launch_in_session' && c.params.sessionId === 4).length;
      mockProc.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
      await new Promise((r) => setTimeout(r, 30));
      releaseClose10();
      holdCloseApps = null;
      const disc10Res = await disc10P;
      assert.equal(disc10Res.ok, false);
      assert.equal(disc10Res.skipped, true);
      assert.equal(disc10Res.reason, 'stale_generation');
      await new Promise((r) => setTimeout(r, 450));
      const stAfter10 = await mgr.getStatus();
      assert.equal(stAfter10.childSessionId, 4);
      assert.equal(stAfter10.agentConnected, true, 'surviving Session 4 must come online after teardown unlocks');
      assert.equal(stAfter10.agentLaunchState, 'online');
      assert.ok(
        hostCalls.filter((c) => c.method === 'launch_in_session' && c.params.sessionId === 4).length > launchesBefore10,
        'surviving Session 4 must trigger launch after teardown unlocks',
      );
    } finally {
      await mgr.shutdown().catch(() => {});
      await Promise.all([agent3.stop().catch(() => {}), agent4.stop().catch(() => {}), agentOtherPort.stop().catch(() => {})]);
    }
  }

  // --- Group 2: #6 (shared deadline across hung status/hostDisconnect AND standalone 2750ms shutdown with 3 slow HTTP calls) ---
  {
    const slowSrv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (body.method === 'ping') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 7777, sessionId: 3 } }));
          return;
        }
        // Hold closeSessionApps / shutdown / releaseAll for 1200ms each (3x1200ms > 1513ms standalone budget!)
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { ok: true } }));
          }
        }, 1200).unref?.();
      });
    });
    await new Promise((r) => slowSrv.listen(0, '127.0.0.1', r));

    // Subcase 6a: Existing disconnect hung on hostCall('disconnect') + shutdown({ budgetMs: 1800 }) STILL executes --logoff-session=3!
    const cli6a = [];
    const mgr6a = createChildSessionManager({
      dataDir: path.join(tmp, 'g2a'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => { cli6a.push([...args]); return { ok: true }; },
      spawnHost: () => createMockHostProcess(async (req) => {
        if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
        if (req.method === 'status') return { ok: true, connected: true, childSessionId: 3 };
        if (req.method === 'disconnect') return await new Promise(() => {}); // hung native disconnect!
        return { ok: true };
      }),
    });
    try {
      mgr6a.saveConfig({ host: '127.0.0.1', port: slowSrv.address().port, token });
      await mgr6a.connect({ showPreview: false });
      const discP = mgr6a.disconnect({ logoff: true });
      await new Promise((r) => setTimeout(r, 40));
      const shutP = mgr6a.shutdown({ budgetMs: 1800 });
      await Promise.all([discP, shutP]);
      assert.ok(cli6a.some((a) => a.includes('--logoff-session=3')), 'hung host disconnect must abort early so --logoff-session=3 executes within 1800ms shutdown budget');
    } finally {
      await mgr6a.shutdown().catch(() => {});
    }

    // Subcase 6b: Standalone shutdown({ budgetMs: 2750 }) with slow closeSessionApps + shutdown + releaseAll STILL executes --logoff-session=3!
    const cli6b = [];
    const mgr6b = createChildSessionManager({
      dataDir: path.join(tmp, 'g2b'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => { cli6b.push([...args]); return { ok: true }; },
      spawnHost: () => createMockHostProcess(async (req) => {
        if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
        if (req.method === 'status') return { ok: true, connected: true, childSessionId: 3 };
        return { ok: true, connected: false };
      }),
    });
    try {
      mgr6b.saveConfig({ host: '127.0.0.1', port: slowSrv.address().port, token });
      await mgr6b.connect({ showPreview: false });
      assert.equal((await mgr6b.ping()).connected, true);
      await mgr6b.shutdown({ budgetMs: 2750 });
      assert.ok(cli6b.some((a) => a.includes('--logoff-session=3')), 'standalone 2750ms shutdown must reserve native logoff time across 3 slow cleanup RPCs');
    } finally {
      await mgr6b.shutdown().catch(() => {});
      await new Promise((r) => slowSrv.close(r));
    }
  }

  // --- Group 3: #8 (overlapping SID discovery between poll & manual retry cannot duplicate uncertain dispatch)
  //              & #9 (stale pre-retry ping cannot clear newer unconfirmed dispatch suppression) ---
  {
    let holdPing = false;
    let releaseOldPing = null;
    let failPingsNow = false;
    const srv9 = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (failPingsNow) {
          req.socket.destroy();
          return;
        }
        if (holdPing) {
          holdPing = false;
          releaseOldPing = () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 8888, sessionId: 4 } }));
          };
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 8888, sessionId: 4 } }));
      });
    });
    await new Promise((r) => srv9.listen(0, '127.0.0.1', r));

    const hostCalls = [];
    let statusDeferred = null;
    let launchMode = 'unconfirmed';
    const mgr9 = createChildSessionManager({
      dataDir: path.join(tmp, 'g3'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async () => ({ ok: true }),
      spawnHost: () => createMockHostProcess(async (req) => {
        hostCalls.push(req);
        if (req.method === 'connect') return { connected: true, childSessionId: 0, previewVisible: false };
        if (req.method === 'status') {
          if (statusDeferred) return await statusDeferred.promise;
          return { ok: true, connected: true, childSessionId: 4 };
        }
        if (req.method === 'launch_in_session') {
          if (launchMode === 'unconfirmed') {
            return { ok: false, safeToRetry: false, state: 'unconfirmed', error: 'unconfirmed' };
          }
          return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: req.params.sessionId };
        }
        return { ok: true };
      }),
    });
    try {
      mgr9.saveConfig({ host: '127.0.0.1', port: srv9.address().port, token });
      failPingsNow = true;
      let releaseSid4;
      statusDeferred = { promise: new Promise((r) => { releaseSid4 = r; }) };
      await mgr9.connect({ showPreview: false });
      // Wait for startAgentPoll to enter refreshHostSessionId(statusDeferred), then overlap manual retryAgentLaunch()!
      await new Promise((r) => setTimeout(r, 420));
      const manualRetryP = mgr9.retryAgentLaunch();
      await new Promise((r) => setTimeout(r, 30));
      releaseSid4({ ok: true, connected: true, childSessionId: 4 });
      statusDeferred = null;
      await manualRetryP;
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        hostCalls.filter((c) => c.method === 'launch_in_session').length,
        1,
        'overlapping poll SID discovery & manual retry must coalesce into a single dispatch (no duplicate uncertain launch)',
      );

      // #9: Hold an old successful ping, perform unconfirmed manual retry, release old ping, then confirm
      // pendingDispatchUncertain is STILL preserved (subsequent ensureConnected does NOT fire a duplicate launch)!
      failPingsNow = false;
      holdPing = true;
      const oldPingP = mgr9.ping();
      for (let i = 0; i < 30 && !releaseOldPing; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(releaseOldPing, 'old ping must be pending');
      failPingsNow = true;
      launchMode = 'unconfirmed';
      await mgr9.retryAgentLaunch();
      const launchesAfterManual = hostCalls.filter((c) => c.method === 'launch_in_session').length;
      // Release stale pre-retry successful ping!
      releaseOldPing();
      const oldPingRes = await oldPingP;
      assert.equal(oldPingRes.stale, true, 'pre-retry ping must be discarded as stale');
      await assert.rejects(() => mgr9.ensureConnected({ timeoutMs: 250 }), /超时/);
      assert.equal(
        hostCalls.filter((c) => c.method === 'launch_in_session').length,
        launchesAfterManual,
        'stale pre-retry ping must NEVER clear newer unconfirmed dispatch suppression',
      );
    } finally {
      await mgr9.shutdown().catch(() => {});
      await new Promise((r) => srv9.close(r));
    }
  }

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('GAP-155 Round 7: covers all 9 remaining races + native sessionIdConflict & enum_processes_failed coverage', async () => {
  if (process.platform !== 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-r7-'));
  const token = crypto.randomBytes(12).toString('hex');

  // --- Native assembly & source-contract assertions for sessionIdConflict, logoffWin32Error, and enum_processes_failed ---
  {
    const hostExe = path.resolve(process.cwd(), 'native/meo-childsession-host.exe');
    const rdpSrc = fs.readFileSync(path.resolve(process.cwd(), 'tools/childsession/RdpHostForm.cs'), 'utf8');
    const launcherSrc = fs.readFileSync(path.resolve(process.cwd(), 'tools/childsession/SessionTaskLauncher.cs'), 'utf8');
    assert.match(rdpSrc, /"sessionIdConflict"/);
    assert.match(rdpSrc, /"logoffWin32Error"/);
    assert.match(launcherSrc, /"enum_processes_failed: "/);
    // Verify enum_processes_failed return block explicitly includes safeToRetry = true
    const enumIdx = launcherSrc.indexOf('enum_processes_failed');
    assert.ok(enumIdx > 0);
    assert.match(launcherSrc.slice(Math.max(0, enumIdx - 220), enumIdx + 80), /"safeToRetry",\s*true/);
    // Verify compiled assembly reflects ChildSessionHostForm.GetStatus() exposing sessionIdConflict
    const psOut = execFileSync('powershell.exe', [
      '-NoProfile',
      '-Command',
      `$asm=[System.Reflection.Assembly]::LoadFile('${hostExe.replace(/'/g, "''")}');`
      + '$t=$asm.GetType("MeoChildSessionHost.ChildSessionHostForm");'
      + '$f=[System.Runtime.Serialization.FormatterServices]::GetUninitializedObject($t);'
      + '$bf=[System.Reflection.BindingFlags]"NonPublic,Instance";'
      + '$t.GetField("_connected",$bf).SetValue($f,$true);'
      + '$t.GetField("_childSessionId",$bf).SetValue($f,3);'
      + '$st=$t.GetMethod("GetStatus").Invoke($f,$null);'
      + 'Write-Output ("cached=" + $st["cachedChildSessionId"] + ",hasConflictKey=" + $st.ContainsKey("sessionIdConflict"));',
    ], { encoding: 'utf8', windowsHide: true, timeout: 10000 }).trim();
    assert.equal(psOut, 'cached=3,hasConflictKey=True');
  }

  // --- Group A: #1 (shutdown upgrade refuses superseded disconnect), #2 (conflicting native status rejected),
  //              #3 (stale endpoint bridge registration rejected + idle timer cancelled on endpoint change),
  //              #4 (auto closeSessionApps revalidates activeChildRuns during retry),
  //              #8 (missing-SID replacement clears old SID), #9 (queued logoff w/o ownership returns downgrade + win32Error) ---
  {
    let holdReleaseAll = null;
    let onReleaseAllEntered = null;
    let holdHostDisc1 = null;
    let onHostDisc1Entered = null;
    const agent3 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: 0,
      token,
      sessionId: 3,
      handlers: {
        closeSessionApps: async () => ({ ok: true, closed: [] }),
        releaseAll: async () => {
          if (onReleaseAllEntered) { const cb = onReleaseAllEntered; onReleaseAllEntered = null; cb(); }
          if (holdReleaseAll) await holdReleaseAll.promise;
          return { ok: true, released: [] };
        },
        onShutdown: () => {},
      },
    });
    const addr3 = await agent3.start();
    const cliA = [];
    let mockProcA = null;
    let statusRespA = { ok: true, connected: true, childSessionId: 3 };
    let connectRespA = { connected: true, childSessionId: 3, previewVisible: false };
    const hostCallsA = [];
    const mgrA = createChildSessionManager({
      dataDir: path.join(tmp, 'a'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => { cliA.push([...args]); return { ok: true }; },
      spawnHost: () => {
        mockProcA = createMockHostProcess(async (req) => {
          hostCallsA.push(req);
          if (req.method === 'connect') return connectRespA;
          if (req.method === 'status') return statusRespA;
          if (req.method === 'disconnect' && holdHostDisc1) {
            if (onHostDisc1Entered) { const cb = onHostDisc1Entered; onHostDisc1Entered = null; cb(); }
            return await holdHostDisc1.promise;
          }
          if (req.method === 'launch_in_session') {
            return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: req.params.sessionId };
          }
          return { ok: true, connected: false };
        });
        return mockProcA;
      },
    });

    try {
      // #2: Conflicting native status (cached=3, live=4, sessionIdConflict=true) MUST NOT become authoritative ownership!
      mgrA.saveConfig({ host: '127.0.0.1', port: addr3.port, token });
      connectRespA = { connected: true, childSessionId: 0, previewVisible: false };
      statusRespA = { ok: true, connected: true, childSessionId: 4, cachedChildSessionId: 3, liveChildSessionId: 4, sessionIdConflict: true };
      await mgrA.connect({ showPreview: false });
      await new Promise((r) => setTimeout(r, 420));
      assert.equal((await mgrA.getStatus()).childSessionId, null, 'conflicting native status must never establish authoritative childSessionId');
      assert.equal(hostCallsA.filter((c) => c.method === 'launch_in_session').length, 0, 'conflicting native status must not launch agent');

      // #9a: Queued logoff behind disconnect-only with unknown ownership MUST report downgrade (ok:false, logoffDowngraded:true)!
      let releaseDiscOnly = null;
      const origDisc = mgrA.disconnect({ logoff: false });
      const queuedLogoff = mgrA.disconnect({ logoff: true });
      void releaseDiscOnly;
      const [, queuedRes] = await Promise.all([origDisc, queuedLogoff]);
      assert.equal(queuedRes.ok, false);
      assert.equal(queuedRes.logoffConfirmed, false);
      assert.equal(queuedRes.logoffDowngraded, true, 'queued logoff without verified ownership must report explicit downgrade');

      // #3: Stale endpoint bridge rejected by notifyRunStarted() AND endpoint change cancels obsolete idle timer!
      connectRespA = { connected: true, childSessionId: 3, previewVisible: false };
      statusRespA = { ok: true, connected: true, childSessionId: 3 };
      mgrA.saveConfig({ host: '127.0.0.1', port: addr3.port, token, idlePolicy: 'close_apps', idleTimeoutSec: 20 });
      await mgrA.connect({ showPreview: false });
      assert.equal((await mgrA.ping()).connected, true);
      const oldEpBridge = mgrA.createBridge();
      const tValid = mgrA.notifyRunStarted(oldEpBridge);
      mgrA.notifyRunFinished(tValid);
      assert.ok((await mgrA.getStatus()).idleScheduledAt > Date.now(), 'valid run completion should schedule idle timer');
      // Change port -> cancels obsolete idle timer AND rejects stale oldEpBridge registration!
      mgrA.saveConfig({ port: addr3.port + 1 });
      assert.equal((await mgrA.getStatus()).idleScheduledAt, null, 'endpoint change must cancel obsolete idle timer');
      assert.equal(mgrA.notifyRunStarted(oldEpBridge), null, 'stale endpoint bridge must be rejected by notifyRunStarted');
      assert.equal((await mgrA.getStatus()).activeChildRuns, 0);

      // #8: Missing-SID replacement login_complete(null) during teardown MUST clear obsolete SID 3 (never relaunch SID 3!)
      mgrA.saveConfig({ port: addr3.port });
      assert.equal((await mgrA.ping()).connected, true);
      let releaseRel8;
      holdReleaseAll = { promise: new Promise((r) => { releaseRel8 = r; }) };
      const launchesSid3Before8 = hostCallsA.filter((c) => c.method === 'launch_in_session' && c.params.sessionId === 3).length;
      const disc8P = mgrA.disconnect({ logoff: false });
      await new Promise((r) => setTimeout(r, 40));
      statusRespA = { ok: true, connected: true, childSessionId: 4 };
      mockProcA.emitEvent({ event: 'login_complete', childSessionId: null, previewVisible: false });
      await new Promise((r) => setTimeout(r, 30));
      releaseRel8();
      holdReleaseAll = null;
      await disc8P;
      await new Promise((r) => setTimeout(r, 450));
      assert.equal(
        hostCallsA.filter((c) => c.method === 'launch_in_session' && c.params.sessionId === 3).length,
        launchesSid3Before8,
        'missing-SID replacement must NEVER relaunch obsolete SID 3',
      );
      assert.ok(
        hostCallsA.some((c) => c.method === 'launch_in_session' && c.params.sessionId === 4),
        'missing-SID replacement must rediscover live SID 4 and launch there',
      );

      // #1: Disconnect-only on SID 3 + explicit barrier inside host disconnect + shutdown join + login_complete(4)
      //     MUST return stale_generation and NEVER escalate to --logoff-session=4!
      statusRespA = { ok: true, connected: true, childSessionId: 4 };
      await mgrA.disconnect({ logoff: true });
      statusRespA = { ok: true, connected: true, childSessionId: 3 };
      await mgrA.connect({ showPreview: false });
      assert.equal((await mgrA.ping()).connected, true);
      let releaseHostDisc1;
      const hostDisc1EnteredP = new Promise((r) => { onHostDisc1Entered = r; });
      holdHostDisc1 = { promise: new Promise((r) => { releaseHostDisc1 = r; }) };
      cliA.length = 0;
      const discOnly1 = mgrA.disconnect({ logoff: false });
      await hostDisc1EnteredP;
      const shut1 = mgrA.shutdown({ budgetMs: 2500 });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(mockProcA.killed, false, 'host must still be alive when replacement login_complete(4) arrives');
      mockProcA.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
      await new Promise((r) => setTimeout(r, 15));
      releaseHostDisc1({ ok: true, connected: false });
      holdHostDisc1 = null;
      const [discOnly1Res] = await Promise.all([discOnly1, shut1]);
      assert.equal(discOnly1Res.reason, 'stale_generation', 'superseded disconnect-only must return stale_generation');
      assert.equal(
        cliA.some((a) => a.some((x) => x.includes('--logoff-session=4'))),
        false,
        'shutdown upgrade must NEVER log off replacement Session 4 after joined disconnect returned stale_generation',
      );
    } finally {
      await mgrA.shutdown().catch(() => {});
      await agent3.stop().catch(() => {});
    }
  }

  // --- Group B: #4 (closeSessionApps retry aborts if run starts during recovery),
  //              #6 (stale ping A ECONNREFUSED cannot flip lastAgentConnected=false after newer ping B),
  //              #7 (older pre-launch ping cannot clear automatic dispatch suppression) ---
  {
    let closeCallsB = 0;
    let togglePortB = 0;
    let toggleSrvB = null;
    let holdPingOnce = false;
    let releaseHeldPingB = null;
    let failHeldPingAsReset = false;
    const startToggleB = async () => {
      toggleSrvB = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (body.method === 'ping') {
            if (holdPingOnce) {
              holdPingOnce = false;
              releaseHeldPingB = () => {
                if (failHeldPingAsReset) {
                  req.socket.destroy();
                } else {
                  res.writeHead(200, { 'Content-Type': 'application/json' });
                  res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 4444, sessionId: 3 } }));
                }
              };
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 4444, sessionId: 3 } }));
            return;
          }
          if (body.method === 'closeSessionApps') {
            closeCallsB += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { ok: true, closed: [] } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { ok: true } }));
        });
      });
      await new Promise((r) => toggleSrvB.listen(togglePortB, '127.0.0.1', r));
      togglePortB = toggleSrvB.address().port;
    };
    await startToggleB();

    const hostCallsB = [];
    const cliB = [];
    let launchResultB = { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: 3 };
    const mgrB = createChildSessionManager({
      dataDir: path.join(tmp, 'b'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => { cliB.push([...args]); return { ok: true }; },
      spawnHost: () => createMockHostProcess(async (req) => {
        hostCallsB.push(req);
        if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
        if (req.method === 'status') return { ok: true, connected: true, childSessionId: 3 };
        if (req.method === 'launch_in_session') return launchResultB;
        return { ok: true, connected: false };
      }),
    });

    try {
      mgrB.saveConfig({ host: '127.0.0.1', port: togglePortB, token });
      await mgrB.connect({ showPreview: false });
      assert.equal((await mgrB.ping()).connected, true);

      // #6: Hold ping A (true ECONNREFUSED barrier!), complete newer ping B successfully, then fail ping A with ECONNREFUSED ->
      //     requireAgentOffline disconnect MUST skip (agent_recovered)!
      const origHttpRequest = http.request;
      let emitRefusedOnPingA = null;
      let pingAIntercepted = false;
      http.request = function wrappedRequest(opts, cb) {
        if (!pingAIntercepted && opts?.port === togglePortB) {
          pingAIntercepted = true;
          const fakeReq = new EventEmitter();
          fakeReq.write = () => {};
          fakeReq.end = () => {};
          fakeReq.destroy = (err) => { fakeReq.emit('error', err || new Error('destroyed')); };
          emitRefusedOnPingA = () => {
            const err = new Error('connect ECONNREFUSED 127.0.0.1');
            err.code = 'ECONNREFUSED';
            fakeReq.emit('error', err);
          };
          return fakeReq;
        }
        return origHttpRequest.call(this, opts, cb);
      };
      try {
        const pingA = mgrB.ping();
        assert.ok(emitRefusedOnPingA, 'ping A ECONNREFUSED hook must be armed');
        const pingB = await mgrB.ping();
        assert.equal(pingB.connected, true);
        emitRefusedOnPingA();
        const pingARes = await pingA;
        assert.equal(pingARes.stale, true);
        const offlineDisc = await mgrB.disconnect({ logoff: true, requireAgentOffline: true });
        assert.equal(offlineDisc.ok, false);
        assert.equal(offlineDisc.skipped, true);
        assert.equal(offlineDisc.reason, 'agent_recovered', 'stale ping A ECONNREFUSED must NOT flip lastAgentConnected=false');
      } finally {
        http.request = origHttpRequest;
      }

      // #7: Hold pre-launch successful ping (server stays LIVE!), trigger automatic unconfirmed recovery launch via
      //     ECONNREFUSED on click, THEN release the delayed HTTP 200 ping -> MUST return stale and NEVER clear suppression!
      holdPingOnce = true;
      failHeldPingAsReset = false;
      releaseHeldPingB = null;
      const oldPreLaunchPing = mgrB.ping();
      for (let i = 0; i < 30 && !releaseHeldPingB; i += 1) await new Promise((r) => setTimeout(r, 15));
      assert.ok(releaseHeldPingB, 'pre-launch ping must be held on live server');
      launchResultB = { ok: false, state: 'unconfirmed', safeToRetry: false, error: 'unconfirmed' };
      const launchesBefore7 = hostCallsB.filter((c) => c.method === 'launch_in_session').length;
      // Inject ECONNREFUSED only on click/recovery pings while keeping oldPreLaunchPing's live HTTP 200 response ready!
      let launchEntered7;
      const origLaunchRes7 = launchResultB;
      http.request = function wrappedClickRefuse(opts, cb) {
        if (opts?.port === togglePortB) {
          const fakeReq = new EventEmitter();
          fakeReq.write = () => {};
          fakeReq.end = () => {
            process.nextTick(() => {
              const err = new Error('connect ECONNREFUSED 127.0.0.1');
              err.code = 'ECONNREFUSED';
              fakeReq.emit('error', err);
            });
          };
          fakeReq.destroy = (err) => { fakeReq.emit('error', err || new Error('destroyed')); };
          return fakeReq;
        }
        return origHttpRequest.call(this, opts, cb);
      };
      try {
        void launchEntered7;
        void origLaunchRes7;
        const healFailP = mgrB.rpc('click', { x: 1, y: 1 }).catch(() => null);
        // Wait for automatic launch_in_session to fire (barrier!)
        for (let i = 0; i < 40 && hostCallsB.filter((c) => c.method === 'launch_in_session').length === launchesBefore7; i += 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(hostCallsB.filter((c) => c.method === 'launch_in_session').length, launchesBefore7 + 1);
        // Now release the genuinely delayed HTTP 200 response from the pre-launch ping!
        releaseHeldPingB();
        const oldRes7 = await oldPreLaunchPing;
        assert.equal(oldRes7.stale, true, 'delayed pre-launch HTTP 200 ping must be stale after automatic launch advanced probe barrier');
        await healFailP;
        // Verify pendingDispatchUncertain is STILL intact (ensureConnected MUST NOT fire a 2nd automatic launch!)
        await assert.rejects(() => mgrB.ensureConnected({ timeoutMs: 220 }), /超时/);
        assert.equal(
          hostCallsB.filter((c) => c.method === 'launch_in_session').length,
          launchesBefore7 + 1,
          'delayed pre-launch HTTP 200 ping must NEVER clear automatic dispatch suppression',
        );
      } finally {
        http.request = origHttpRequest;
      }

      // #4: Automatic closeSessionApps gets ECONNREFUSED -> new run starts during recovery -> retried close MUST abort!
      await mgrB.disconnect({ logoff: true });
      launchResultB = { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: 3 };
      if (!toggleSrvB) await startToggleB();
      await mgrB.connect({ showPreview: false });
      assert.equal((await mgrB.ping()).connected, true);
      await new Promise((r) => toggleSrvB.close(r));
      toggleSrvB = null;
      closeCallsB = 0;
      const autoCloseP = mgrB.closeSessionApps({ requireNoActiveRuns: true });
      setTimeout(() => {
        mgrB.notifyRunStarted();
        void startToggleB();
      }, 100);
      const autoCloseRes = await autoCloseP;
      assert.equal(autoCloseRes.ok, false);
      assert.equal(autoCloseRes.skipped, true);
      assert.equal(autoCloseRes.reason, 'active_runs_present');
      assert.equal(closeCallsB, 0, 'automatic closeSessionApps retry must abort when a new run registers during recovery');
    } finally {
      await mgrB.shutdown().catch(() => {});
      if (toggleSrvB) await new Promise((r) => toggleSrvB.close(r)).catch(() => {});
    }
  }

  // --- Group C: #5 (hung disconnect-only upgraded by 1800ms shutdown + hung 8000ms CLI cancelled on shutdown + host exit during status precheck + win32Error preserved) ---
  {
    // 5a: Hung disconnect-only joined by shutdown({ budgetMs: 1800 }) STILL executes --logoff-session=3 within budget!
    const cli5a = [];
    const mgr5a = createChildSessionManager({
      dataDir: path.join(tmp, 'c5a'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => { cli5a.push([...args]); return { ok: true }; },
      spawnHost: () => createMockHostProcess(async (req) => {
        if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
        if (req.method === 'status') return { ok: true, connected: true, childSessionId: 3 };
        if (req.method === 'disconnect') return await new Promise(() => {}); // hung native disconnect!
        return { ok: true };
      }),
    });
    try {
      await mgr5a.connect({ showPreview: false });
      const hungDiscOnly = mgr5a.disconnect({ logoff: false });
      await new Promise((r) => setTimeout(r, 40));
      const t0 = Date.now();
      const shut5a = mgr5a.shutdown({ budgetMs: 1800 });
      await Promise.all([hungDiscOnly, shut5a]);
      assert.ok(Date.now() - t0 < 2200, 'shutdown joining hung disconnect-only must complete within budget');
      assert.ok(cli5a.some((a) => a.includes('--logoff-session=3')), 'upgraded shutdown must reserve time for --logoff-session=3 within single deadline');
    } finally {
      await mgr5a.shutdown().catch(() => {});
    }

    // 5b: Host exit during status precheck falls back to CLI --logoff-session=3 & preserves win32Error on failure!
    const cli5b = [];
    let mockProc5b = null;
    let statusDef5b = null;
    const mgr5b = createChildSessionManager({
      dataDir: path.join(tmp, 'c5b'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => {
        cli5b.push([...args]);
        return { ok: false, win32Error: 5 };
      },
      spawnHost: () => {
        mockProc5b = createMockHostProcess(async (req) => {
          if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
          if (req.method === 'status') return await statusDef5b.promise;
          return { ok: true };
        });
        return mockProc5b;
      },
    });
    try {
      await mgr5b.connect({ showPreview: false });
      statusDef5b = { promise: new Promise(() => {}) };
      const disc5bP = mgr5b.disconnect({ logoff: true });
      await new Promise((r) => setTimeout(r, 30));
      mockProc5b.kill(); // host exits mid-status!
      const disc5bRes = await disc5bP;
      assert.ok(cli5b.some((a) => a.includes('--logoff-session=3')), 'host exit during status precheck must still invoke CLI --logoff-session=3');
      assert.equal(disc5bRes.ok, false);
      assert.equal(disc5bRes.win32Error, 5, 'win32Error diagnostic must be preserved');
      assert.match(disc5bRes.reason || '', /win32_5/);
    } finally {
      await mgr5b.shutdown().catch(() => {});
    }

    // 5c: Already-running slow CLI (8000ms) is cancelled at shutdown deadline instead of outliving shutdown!
    let cliCancelled = false;
    const mgr5c = createChildSessionManager({
      dataDir: path.join(tmp, 'c5c'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, _args, _timeoutMs, opts) => await new Promise((resolve) => {
        const origOnCancel = opts?.onCancel;
        void origOnCancel;
        setTimeout(() => resolve({ ok: true }), 8000).unref?.();
      }),
      spawnHost: () => createMockHostProcess(async (req) => {
        if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
        if (req.method === 'status') return { ok: true, connected: true, childSessionId: 3 };
        return { ok: true, connected: false };
      }),
    });
    try {
      await mgr5c.connect({ showPreview: false });
      const slowCliDisc = mgr5c.disconnect({ logoff: true }).then((r) => {
        cliCancelled = (r?.ok === false);
        return r;
      });
      await new Promise((r) => setTimeout(r, 50));
      const t0 = Date.now();
      await Promise.all([slowCliDisc, mgr5c.shutdown({ budgetMs: 1600 })]);
      assert.ok(Date.now() - t0 < 2000, 'in-flight 8000ms CLI must settle cleanly at shutdown deadline');
      assert.equal(cliCancelled, true);
    } finally {
      await mgr5c.shutdown().catch(() => {});
    }
  }

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('GAP-155 Round 8: covers all 8 remaining races (idle endpoint, queued deadline, precheck replacement, runActivityGen, launch barrier, disc+exit fallback, late stdout, strict booleans)', async () => {
  if (process.platform !== 'win32') return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap155-r8-'));
  const token = crypto.randomBytes(12).toString('hex');

  // --- #8: Strict === true confirmation in routes & UI ---
  {
    const uiSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/ui/components/session/ChildSessionWorkspace.jsx'), 'utf8');
    const routeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/backend/routes/child-session.js'), 'utf8');
    assert.match(uiSrc, /res\?\.logoffConfirmed === true/);
    assert.match(routeSrc, /logoffConfirmed: status\?\.logoffConfirmed === true/);
    assert.match(routeSrc, /logoffDowngraded: status\?\.logoffDowngraded === true/);
  }

  // --- #1 (stale idle logoff vs port change), #3 (missing-SID replacement during status precheck),
  //     #5 (previously committed online state cannot clear new unconfirmed launch suppression),
  //     #6 (disconnected + exit from same host during status precheck still invokes CLI fallback),
  //     #7 (late stdout from exited Host A cannot supersede Host B) ---
  {
    const agent3Calls = [];
    const agent3 = createChildSessionAgentServer({
      host: '127.0.0.1',
      port: 0,
      token,
      sessionId: 3,
      handlers: {
        closeSessionApps: async () => { agent3Calls.push('closeSessionApps'); return { ok: true, closed: [] }; },
        releaseAll: async () => { agent3Calls.push('releaseAll'); return { ok: true, released: [] }; },
        onShutdown: () => { agent3Calls.push('shutdown'); },
      },
    });
    const addr3 = await agent3.start();
    const hostCalls = [];
    const cliCalls = [];
    let statusDeferred = null;
    let onStatusEntered = null;
    let launchRes = { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: 3 };
    let statusSid = 3;
    const spawnedProcs = [];

    const mgr = createChildSessionManager({
      dataDir: path.join(tmp, 'a'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args) => { cliCalls.push([...args]); return { ok: true }; },
      spawnHost: () => {
        const proc = createMockHostProcess(async (req) => {
          hostCalls.push(req);
          if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
          if (req.method === 'status') {
            if (onStatusEntered) { const cb = onStatusEntered; onStatusEntered = null; cb(); }
            if (statusDeferred) return await statusDeferred.promise;
            return { ok: true, connected: true, childSessionId: statusSid };
          }
          if (req.method === 'launch_in_session') return launchRes;
          return { ok: true, connected: false };
        });
        spawnedProcs.push(proc);
        return proc;
      },
    });

    try {
      mgr.saveConfig({ host: '127.0.0.1', port: addr3.port, token });
      await mgr.connect({ showPreview: false });
      assert.equal((await mgr.ping()).connected, true);

      // #1: Suspended idle logoff (expectedEndpointGen) + port change -> MUST skip native disconnect & --logoff-session!
      const epBridge = mgr.createBridge();
      const origEpGen = epBridge.bridgeMeta.expectedEndpointGen;
      let releaseSt1;
      const st1Entered = new Promise((r) => { onStatusEntered = r; });
      statusDeferred = { promise: new Promise((r) => { releaseSt1 = r; }) };
      const hostDiscBefore1 = hostCalls.filter((c) => c.method === 'disconnect').length;
      cliCalls.length = 0;
      const idleDiscP = mgr.disconnect({ logoff: true, expectedEndpointGen: origEpGen, expectedSessionId: 3 });
      await st1Entered;
      mgr.saveConfig({ port: addr3.port + 1 });
      releaseSt1({ ok: true, connected: true, childSessionId: 3 });
      statusDeferred = null;
      const idleDiscRes = await idleDiscP;
      assert.equal(idleDiscRes.ok, false);
      assert.equal(idleDiscRes.skipped, true);
      assert.equal(idleDiscRes.reason, 'stale_endpoint');
      assert.equal(hostCalls.filter((c) => c.method === 'disconnect').length, hostDiscBefore1, 'stale idle logoff must not call native disconnect');
      assert.equal(cliCalls.length, 0);

      // #3: Missing-SID login_complete(null) during suspended status precheck -> ZERO closeSessionApps/shutdown on old SID 3,
      //     obsolete SID cleared, and fresh host discovery finds SID 4!
      mgr.saveConfig({ port: addr3.port });
      assert.equal((await mgr.ping()).connected, true);
      let releaseSt3;
      const st3Entered = new Promise((r) => { onStatusEntered = r; });
      statusDeferred = { promise: new Promise((r) => { releaseSt3 = r; }) };
      agent3Calls.length = 0;
      const hostDiscBefore3 = hostCalls.filter((c) => c.method === 'disconnect').length;
      const disc3P = mgr.disconnect({ logoff: true });
      await st3Entered;
      statusSid = 4;
      spawnedProcs[spawnedProcs.length - 1].emitEvent({ event: 'login_complete', childSessionId: null, previewVisible: false });
      await new Promise((r) => setTimeout(r, 20));
      releaseSt3({ ok: true, connected: true, childSessionId: null });
      statusDeferred = null;
      const disc3Res = await disc3P;
      assert.equal(disc3Res.ok, false);
      assert.equal(disc3Res.skipped, true);
      assert.equal(disc3Res.reason, 'stale_generation');
      assert.deepEqual(agent3Calls, [], 'missing-SID replacement during status precheck must block closeSessionApps & shutdown on old SID 3');
      assert.equal(hostCalls.filter((c) => c.method === 'disconnect').length, hostDiscBefore3);
      await new Promise((r) => setTimeout(r, 420));
      assert.equal((await mgr.getStatus()).childSessionId, 4, 'fresh host discovery after unlock must resolve live SID 4');
      await mgr.disconnect({ logoff: true });

      // #5: Online handshake followed by unconfirmed manual retry (while agent still online or dead without ping)
      //     MUST NOT return alreadyRunning:true or clear suppression using stale pre-launch lastAgentConnected!
      statusSid = 3;
      mgr.saveConfig({ port: addr3.port });
      await mgr.connect({ showPreview: false });
      assert.equal((await mgr.ping()).connected, true);
      // Point port at closed port so no new handshake happens during retry, while lastAgentConnected was just true (before port change? keep same port & stop agent3!)
      await agent3.stop();
      launchRes = { ok: false, state: 'unconfirmed', safeToRetry: false, error: 'unconfirmed_launch' };
      const launchesBefore5 = hostCalls.filter((c) => c.method === 'launch_in_session').length;
      const manualUnconf = await mgr.retryAgentLaunch();
      assert.equal(manualUnconf.ok, false, 'unconfirmed manual launch must NOT return ok/alreadyRunning from stale pre-launch handshake');
      assert.equal(hostCalls.filter((c) => c.method === 'launch_in_session').length, launchesBefore5 + 1);
      await assert.rejects(() => mgr.ensureConnected({ timeoutMs: 220 }), /超时/);
      assert.equal(
        hostCalls.filter((c) => c.method === 'launch_in_session').length,
        launchesBefore5 + 1,
        'stale pre-launch handshake must NEVER clear unconfirmed launch suppression',
      );

      // #6: Ordinary disconnected event FOLLOWED BY host exit from SAME host during status precheck -> STILL invokes CLI --logoff-session=3!
      launchRes = { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: 3 };
      await mgr.connect({ showPreview: false });
      const hostA = spawnedProcs[spawnedProcs.length - 1];
      const st6Entered = new Promise((r) => { onStatusEntered = r; });
      statusDeferred = { promise: new Promise(() => {}) };
      cliCalls.length = 0;
      const disc6P = mgr.disconnect({ logoff: true });
      await st6Entered;
      hostA.emitEvent({ event: 'disconnected', reason: 1 });
      await new Promise((r) => setTimeout(r, 15));
      hostA.kill();
      const disc6Res = await disc6P;
      statusDeferred = null;
      assert.equal(disc6Res.logoffConfirmed, true);
      assert.ok(cliCalls.some((a) => a.includes('--logoff-session=3')), 'disconnected + exit from same host during status precheck must still run --logoff-session=3');

      // #7: Late buffered stdout from exited Host A MUST NOT supersede replacement Host B on SID 3!
      await mgr.connect({ showPreview: false });
      const hostB = spawnedProcs[spawnedProcs.length - 1];
      assert.notEqual(hostA, hostB);
      const launchesSid4Before7 = hostCalls.filter((c) => c.method === 'launch_in_session' && c.params.sessionId === 4).length;
      hostA.emitEvent({ event: 'login_complete', childSessionId: 4, previewVisible: false });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal((await mgr.getStatus()).childSessionId, 3, 'late stdout from exited Host A must never overwrite Host B SID 3');
      assert.equal(
        hostCalls.filter((c) => c.method === 'launch_in_session' && c.params.sessionId === 4).length,
        launchesSid4Before7,
        'late stdout from exited Host A must never trigger launch in SID 4',
      );
    } finally {
      await mgr.shutdown().catch(() => {});
      await agent3.stop().catch(() => {});
    }
  }

  // --- #2: Hung disconnect-only + queued explicit logoff + shutdown({ budgetMs: 1800 }) inherits single absolute deadline! ---
  {
    const cliTimeouts = [];
    const cliTimestamps = [];
    const mgr2 = createChildSessionManager({
      dataDir: path.join(tmp, 'b2'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async (_exe, args, timeoutMs) => {
        if (args.some((x) => x.includes('--logoff-session=3'))) {
          cliTimeouts.push(timeoutMs);
          cliTimestamps.push(Date.now());
        }
        return { ok: true };
      },
      spawnHost: () => createMockHostProcess(async (req) => {
        if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
        if (req.method === 'status') return { ok: true, connected: true, childSessionId: 3 };
        if (req.method === 'disconnect') return await new Promise(() => {}); // hung native disconnect
        return { ok: true };
      }),
    });
    try {
      await mgr2.connect({ showPreview: false });
      const hungDiscOnly = mgr2.disconnect({ logoff: false });
      await new Promise((r) => setTimeout(r, 30));
      const queuedLogoff = mgr2.disconnect({ logoff: true });
      await new Promise((r) => setTimeout(r, 20));
      const shutStart = Date.now();
      const shutP = mgr2.shutdown({ budgetMs: 1800 });
      const [, queuedRes] = await Promise.all([hungDiscOnly, queuedLogoff, shutP]);
      assert.equal(cliTimeouts.length, 1, 'queued logoff must execute --logoff-session=3 once');
      assert.ok(cliTimeouts[0] <= 1500, `queued logoff CLI must inherit bounded deadline timeout (got ${cliTimeouts[0]}ms, not 8000ms)`);
      assert.ok((cliTimestamps[0] - shutStart) < 990, `CLI dispatch must occur within 990ms disconnect budget (occurred at ${cliTimestamps[0] - shutStart}ms)`);
      assert.equal(queuedRes.logoffConfirmed, true);
    } finally {
      await mgr2.shutdown().catch(() => {});
    }
  }

  // --- #4: Intervening completed run invalidates idle cleanup (runActivityGen) AND run during final recovery wait returns active_runs_present! ---
  {
    let closeCalls = 0;
    let srvPort = 0;
    let srv4 = null;
    const startSrv4 = async () => {
      srv4 = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (body.method === 'ping') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { ok: true, pid: 3333, sessionId: 3 } }));
            return;
          }
          if (body.method === 'closeSessionApps') {
            closeCalls += 1;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result: { ok: true, closed: [] } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { ok: true } }));
        });
      });
      await new Promise((r) => srv4.listen(srvPort, '127.0.0.1', r));
      srvPort = srv4.address().port;
    };
    await startSrv4();

    const mgr4 = createChildSessionManager({
      dataDir: path.join(tmp, 'b4'),
      projectRoot: process.cwd(),
      autostartInstaller: () => {},
      runCli: async () => ({ ok: true }),
      spawnHost: () => createMockHostProcess(async (req) => {
        if (req.method === 'connect') return { connected: true, childSessionId: 3, previewVisible: false };
        if (req.method === 'status') return { ok: true, connected: true, childSessionId: 3 };
        if (req.method === 'launch_in_session') return { ok: true, method: 'task_scheduler_runex', state: 'completed_fast', safeToRetry: false, sessionId: 3 };
        return { ok: true, connected: false };
      }),
    });
    try {
      mgr4.saveConfig({ host: '127.0.0.1', port: srvPort, token, idlePolicy: 'close_apps', idleTimeoutSec: 20 });
      await mgr4.connect({ showPreview: false });
      assert.equal((await mgr4.ping()).connected, true);

      // Subcase 4a: Intervening run starts AND finishes during idle closeSessionApps recovery -> must abort!
      await new Promise((r) => srv4.close(r));
      srv4 = null;
      closeCalls = 0;
      const idleCloseP = mgr4.closeSessionApps({ requireNoActiveRuns: true, expectedRunActivityGen: 0 });
      setTimeout(() => {
        const t = mgr4.notifyRunStarted();
        mgr4.notifyRunFinished(t); // run already completed (activeChildRuns back to 0, fresh 20s timer scheduled!)
        void startSrv4();
      }, 100);
      const idleCloseRes = await idleCloseP;
      assert.equal(idleCloseRes.ok, false);
      assert.equal(idleCloseRes.skipped, true);
      assert.equal(idleCloseRes.reason, 'active_runs_present');
      assert.equal(closeCalls, 0, 'intervening completed run must invalidate prior idle closeSessionApps');

      // Subcase 4b: Run starts during failed recovery wait (agent stays down) -> MUST return active_runs_present, NOT ECONNREFUSED!
      await new Promise((r) => srv4.close(r));
      srv4 = null;
      const failWaitCloseP = mgr4.closeSessionApps({ requireNoActiveRuns: true });
      setTimeout(() => { mgr4.notifyRunStarted(); }, 180);
      const failWaitRes = await failWaitCloseP;
      assert.equal(failWaitRes.ok, false);
      assert.equal(failWaitRes.skipped, true);
      assert.equal(failWaitRes.reason, 'active_runs_present', 'run starting during recovery wait must resolve active_runs_present instead of throwing ECONNREFUSED');
    } finally {
      await mgr4.shutdown().catch(() => {});
      if (srv4) await new Promise((r) => srv4.close(r)).catch(() => {});
    }
  }

  fs.rmSync(tmp, { recursive: true, force: true });
});
