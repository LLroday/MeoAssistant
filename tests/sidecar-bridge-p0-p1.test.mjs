import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RunRuntime, Executor } = require('../src/engine/executor');
const { createSidecarStore, deriveBaseUrl, resolveSidecarUrl } = require('../src/backend/sidecars');
const { newFlow } = require('../src/shared/flow');
const { validate } = require('../src/shared/validation');
const { exportBundle } = require('../src/backend/bundles');

async function startMockBridgeServer() {
  const received = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    try { jsonBody = rawBody ? JSON.parse(rawBody) : null; } catch { jsonBody = null; }
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: rawBody,
      json: jsonBody,
    });
    if (req.url === '/slow') {
      await new Promise((r) => setTimeout(r, 450));
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, slow: true }));
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url, method: req.method, echo: jsonBody ?? rawBody }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function createTestHost(sidecarStore, { windowState, events = [], subflows = {} } = {}) {
  const host = {
    emit: (ev) => events.push(ev),
    findWindow: async () => (windowState ? { ...windowState } : null),
    windowInfo: async () => (windowState ? { ...windowState } : null),
    loadFlow: (id) => subflows[id] || null,
    sidecar: {
      list: (p = '') => sidecarStore.list(p),
      get: (id) => sidecarStore.get(id),
      health: (id, ov = null) => sidecarStore.checkHealth(id, ov),
      start: (id, ov = null) => sidecarStore.start(id, ov),
      ensure: (id, ov = null) => sidecarStore.ensure(id, ov),
      stop: (id) => sidecarStore.stop(id),
      logs: (id, limit = 100) => sidecarStore.logs(id, limit),
      resolveRunEndHook: (id, hookSpec = null, opts = {}) => sidecarStore.resolveRunEndHook(id, hookSpec, opts),
      triggerRunEnd: (desc, meta = {}) => sidecarStore.triggerRunEnd(desc, meta),
    },
  };
  return host;
}

test('P0-1: meo.http supports both (url, init) and single-object options, auto JSON body, text/body aliases, and 50ms timeout floor', async () => {
  const srv = await startMockBridgeServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-http-p0-'));
  const sidecarStore = createSidecarStore({ dataDir: dir });
  try {
    const flow = {
      ...newFlow('HTTP P0'),
      mode: 'script',
      script: `
        const r1 = await meo.http("${srv.baseUrl}/two-arg", {
          method: "POST",
          body: { x: 12, y: 34 },
          timeoutMs: 2000,
        });
        const r2 = await meo.http({
          url: "${srv.baseUrl}/single-obj",
          method: "POST",
          body: { hello: "world" },
          timeout: 2,
        });
        const r3 = await meo.http("${srv.baseUrl}/json-shorthand", {
          method: "POST",
          json: { k: 99 },
        });
        let fastTimeoutMs = -1;
        let fastTimedOut = false;
        const t0 = Date.now();
        try {
          await meo.http("${srv.baseUrl}/slow", { timeoutMs: 80 });
        } catch (e) {
          fastTimedOut = true;
          fastTimeoutMs = Date.now() - t0;
        }
        let missingUrlFailed = false;
        try {
          await meo.http({});
        } catch (e) {
          missingUrlFailed = true;
        }
        return {
          r1Ok: r1.ok && r1.text === r1.body && r1.json?.echo?.x === 12,
          r2Ok: r2.ok && r2.text === r2.body && r2.json?.echo?.hello === "world",
          r3Ok: r3.ok && r3.json?.echo?.k === 99,
          fastTimedOut,
          fastTimeoutMs,
          missingUrlFailed,
        };
      `,
    };
    const host = createTestHost(sidecarStore);
    const runtime = new RunRuntime({ runId: 'r_http', flow, host });
    const out = await new Executor(runtime, host).runTop(flow);
    assert.equal(out.status, 'success', out.error || '');
    assert.equal(out.result.r1Ok, true);
    assert.equal(out.result.r2Ok, true);
    assert.equal(out.result.r3Ok, true);
    assert.equal(out.result.fastTimedOut, true);
    assert.ok(out.result.fastTimeoutMs < 400, `expected <400ms abort, got ${out.result.fastTimeoutMs}ms`);
    assert.equal(out.result.missingUrlFailed, true);

    const post1 = srv.received.find((r) => r.url === '/two-arg');
    const post2 = srv.received.find((r) => r.url === '/single-obj');
    const post3 = srv.received.find((r) => r.url === '/json-shorthand');
    assert.match(String(post1?.headers['content-type'] || ''), /application\/json/i);
    assert.match(String(post2?.headers['content-type'] || ''), /application\/json/i);
    assert.match(String(post3?.headers['content-type'] || ''), /application\/json/i);

    // Dry-run must not send real HTTP requests
    const beforeCount = srv.received.length;
    const dryFlow = {
      ...newFlow('HTTP Dry'),
      mode: 'script',
      script: `const r = await meo.http({ url: "${srv.baseUrl}/should-not-hit" }); return r;`,
    };
    const dryRuntime = new RunRuntime({ runId: 'r_http_dry', flow: dryFlow, host, dryRun: true });
    const dryOut = await new Executor(dryRuntime, host).runTop(dryFlow);
    assert.equal(dryOut.status, 'success');
    assert.equal(dryOut.result.dryRun, true);
    assert.equal(dryOut.result.body, '');
    assert.equal(srv.received.length, beforeCount);
  } finally {
    await sidecarStore.shutdown();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-2 & P0-3: sidecar url derivation + meo.window.toScreen with coord scaling and live window refresh', async () => {
  const srv = await startMockBridgeServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-sidecar-url-'));
  const sidecarStore = createSidecarStore({ dataDir: dir });
  try {
    assert.equal(deriveBaseUrl({ health_url: `${srv.baseUrl}/api/health?a=1` }), srv.baseUrl);
    assert.equal(deriveBaseUrl({ base_url: `${srv.baseUrl}/v2/`, health_url: `${srv.baseUrl}/health` }), `${srv.baseUrl}/v2`);
    assert.equal(resolveSidecarUrl({ health_url: `${srv.baseUrl}/health` }, '/release_all'), `${srv.baseUrl}/release_all`);
    assert.throws(() => resolveSidecarUrl({ health_url: `${srv.baseUrl}/health` }, 'file:///etc/passwd'), /http\/https/);

    sidecarStore.save({
      id: 'sc_bridge',
      name: 'Mock Bridge',
      health_url: `${srv.baseUrl}/health`,
    });
    const saved = sidecarStore.get('sc_bridge');
    assert.equal(saved.url, srv.baseUrl);

    const winState = {
      hwnd: 4242,
      title: 'Target App',
      client_x: 100,
      client_y: 50,
      client_width: 1280,
      client_height: 720,
    };
    const host = createTestHost(sidecarStore, { windowState: winState });
    let callIdx = 0;
    host.windowInfo = async () => {
      callIdx += 1;
      // Simulate window dragged right by 200px and down by 30px on second lookup
      return callIdx >= 2 ? { ...winState, client_x: 300, client_y: 80 } : { ...winState };
    };

    const flow = {
      ...newFlow('Sidecar + toScreen'),
      mode: 'script',
      target: {
        window_title: 'Target App',
        reference_width: 1920,
        reference_height: 1080,
      },
      script: `
        const sc = await meo.sidecar.ensure('sc_bridge');
        const p1 = await meo.window.toScreen(960, 540);
        const p2 = await meo.window.toScreen(960, 540);
        let badCoordsFailed = false;
        try { await meo.window.toScreen('nan', 10); } catch { badCoordsFailed = true; }
        const resp = await meo.http(sc.url + '/move', { method: 'POST', body: { x: p1.x, y: p1.y } });
        return { scUrl: sc.url, p1, p2, badCoordsFailed, echo: resp.json?.echo };
      `,
    };
    const runtime = new RunRuntime({ runId: 'r_coord', flow, host });
    const out = await new Executor(runtime, host).runTop(flow);
    assert.equal(out.status, 'success', out.error || '');
    assert.equal(out.result.scUrl, srv.baseUrl);
    assert.equal(out.result.p1.clientX, 640);
    assert.equal(out.result.p1.clientY, 360);
    assert.equal(out.result.p1.x, 740);
    assert.equal(out.result.p1.y, 410);
    assert.equal(out.result.p1.rx, 0.5);
    assert.equal(out.result.p1.ry, 0.5);
    assert.equal(out.result.p2.x, 940);
    assert.equal(out.result.p2.y, 440);
    assert.equal(out.result.badCoordsFailed, true);
    assert.deepEqual(out.result.echo, { x: 740, y: 410 });
  } finally {
    await sidecarStore.shutdown();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0-4 & P1: blueprint system.sidecar url + system.http template rendering/silent log + auto on_run_end_url cleanup', async () => {
  const srv = await startMockBridgeServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-bp-sidecar-'));
  const sidecarStore = createSidecarStore({ dataDir: dir });
  try {
    sidecarStore.save({
      id: 'sc_bp',
      name: 'Blueprint Bridge',
      health_url: `${srv.baseUrl}/health`,
      on_run_end_url: '/release_all',
      on_run_end_method: 'POST',
    });

    const events = [];
    const host = createTestHost(sidecarStore, { events });
    const flow = {
      ...newFlow('Blueprint Sidecar HTTP'),
      mode: 'graph',
      variables: [
        { name: 'tx', type: 'number', initial: 320 },
        { name: 'ty', type: 'number', initial: 180 },
      ],
      nodes: [
        { id: 'n_start', type: 'control.start', values: {} },
        { id: 'n_sc', type: 'system.sidecar', values: { sidecarId: 'sc_bp', action: 'ensure' } },
        { id: 'n_set', type: 'control.set_var', values: { name: 'base' } },
        {
          id: 'n_http',
          type: 'system.http',
          values: {
            method: 'POST',
            url: '{base}/click',
            body: '{"x": {tx}, "y": {ty}}',
            headers: '{"X-Tag": "xy-{tx}"}',
            silent: true,
          },
        },
        { id: 'n_end', type: 'control.end', values: { status: 'success' } },
      ],
      edges: [
        { id: 'e1', source: 'n_start', sourceHandle: 'out', target: 'n_sc', targetHandle: 'in' },
        { id: 'e2', source: 'n_sc', sourceHandle: 'then', target: 'n_set', targetHandle: 'in' },
        { id: 'e2d', source: 'n_sc', sourceHandle: 'url', target: 'n_set', targetHandle: 'value' },
        { id: 'e3', source: 'n_set', sourceHandle: 'then', target: 'n_http', targetHandle: 'in' },
        { id: 'e4', source: 'n_http', sourceHandle: 'then', target: 'n_end', targetHandle: 'in' },
      ],
    };

    const runtime = new RunRuntime({ runId: 'r_bp', flow, host });
    const out = await new Executor(runtime, host).runTop(flow);
    assert.equal(out.status, 'success', out.error || '');

    const clickReq = srv.received.find((r) => r.url === '/click');
    assert.ok(clickReq, 'system.http should resolve {base}/click');
    assert.deepEqual(clickReq.json, { x: 320, y: 180 });
    assert.equal(clickReq.headers['x-tag'], 'xy-320');

    const httpLog = events.find((e) => e.type === 'log' && e.node_id === 'n_http' && e.message.includes('/click'));
    assert.equal(httpLog?.level, 'debug', 'silent: true must log at debug level');

    const cleanupReqs = srv.received.filter((r) => r.url === '/release_all');
    assert.equal(cleanupReqs.length, 1, 'auto on_run_end_url must fire exactly once on run completion');
    assert.equal(cleanupReqs[0].json.event, 'run_end');
    assert.equal(cleanupReqs[0].json.sidecar_id, 'sc_bp');
    assert.equal(cleanupReqs[0].json.status, 'success');
  } finally {
    await sidecarStore.shutdown();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('automatic cleanup targets the service selected by health, ensure and start overrides', async () => {
  const stored = await startMockBridgeServer();
  const selected = await startMockBridgeServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-hook-override-'));
  const sidecarStore = createSidecarStore({ dataDir: dir });
  try {
    sidecarStore.save({ id: 'svc', health_url: stored.baseUrl + '/health', on_run_end_url: '/original' });
    const host = createTestHost(sidecarStore);
    const flow = {
      ...newFlow('Overrides'),
      mode: 'script',
      script: `
        const health_url = "${selected.baseUrl}/health";
        await meo.sidecar.health("svc", { health_url, on_run_end_url: "/health-end" });
        await meo.sidecar.ensure("svc", { health_url, on_run_end_url: "/ensure-end", on_run_end_method: "PUT" });
        await meo.sidecar.start("svc", { health_url, on_run_end_url: "/start-end" });
        await meo.sidecar.ensure("svc", { health_url, on_run_end_url: "" });
      `,
    };
    const runtime = new RunRuntime({ runId: 'override', flow, host });
    const out = await new Executor(runtime, host).runTop(flow);
    assert.equal(out.status, 'success', out.error || '');
    assert.deepEqual(stored.received, []);
    const callbacks = selected.received.filter(r => r.url !== '/health');
    assert.deepEqual(callbacks.map(r => r.method + ' ' + r.url).sort(), ['POST /health-end', 'POST /start-end', 'PUT /ensure-end']);
    assert.equal(sidecarStore.get('svc').on_run_end_url, '/original');
  } finally {
    await sidecarStore.shutdown();
    await Promise.all([stored.close(), selected.close()]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('late registration cannot repeat a cleanup already dispatched by emergency stop', async () => {
  const rt = new RunRuntime({ runId: 'late', flow: newFlow('Late hook'), host: {} });
  const calls = [];
  const hook = reason => calls.push(reason);
  rt.registerRunEndHook('same', hook);
  rt.requestStop();
  rt.registerRunEndHook('same', hook);
  rt.registerRunEndHook('different', reason => calls.push('late-' + reason));
  rt.registerRunEndHook('different', hook);
  await rt.runCleanupHooks('stopped');
  assert.deepEqual(calls, ['stopped', 'late-stopped']);
});

test('P1: parent-side meo.sidecar.onRunEnd fires exactly once even on emergency Stop, deduplicates, waits for parent after subflow, and skips dryRun', async () => {
  const srv = await startMockBridgeServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-p1-stop-'));
  const sidecarStore = createSidecarStore({ dataDir: dir });
  try {
    sidecarStore.save({
      id: 'sc_act',
      name: 'External Actuator',
      health_url: `${srv.baseUrl}/health`,
    });

    // 1. Emergency stop while script worker is looping: parent fires cleanup hook exactly once
    const host1 = createTestHost(sidecarStore);
    const stopFlow = {
      ...newFlow('Stop Hook Flow'),
      mode: 'script',
      script: `
        await meo.sidecar.onRunEnd('sc_act', '/emergency_release');
        await meo.sidecar.onRunEnd('sc_act', '/emergency_release'); // duplicate must dedup
        meo.setVar('ready', true);
        while (true) {
          await meo.sleep(0.05);
        }
      `,
    };
    const rt1 = new RunRuntime({ runId: 'r_stop', flow: stopFlow, host: host1 });
    const runPromise = new Executor(rt1, host1).runTop(stopFlow);
    // Wait until script registers the hook and sets ready=true
    const waitStart = Date.now();
    while (!rt1.variables.ready && Date.now() - waitStart < 5000) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(rt1.variables.ready, true, 'script should have registered hook before stop');
    rt1.requestStop();
    const out1 = await runPromise;
    assert.equal(out1.status, 'stopped');

    const emergencyHits = srv.received.filter((r) => r.url === '/emergency_release');
    assert.equal(emergencyHits.length, 1, 'emergency stop must trigger cleanup hook exactly once');
    assert.equal(emergencyHits[0].json.reason, 'stopped');
    assert.equal(emergencyHits[0].json.status, 'stopped');
    assert.equal(emergencyHits[0].json.sidecar_id, 'sc_act');

    // 2. Subflow registers hook: must NOT fire on subflow exit, only on top-level finish
    const subFlow = {
      ...newFlow('Child Subflow'),
      id: 'sub_hook',
      mode: 'script',
      script: `await meo.sidecar.onRunEnd('sc_act', { path: '/subflow_release', body: { custom: true } });`,
    };
    const parentFlow = {
      ...newFlow('Parent Flow'),
      id: 'parent_hook',
      mode: 'script',
      script: `
        await meo.runSubflow('sub_hook');
        const mid = await meo.http('${srv.baseUrl}/check_mid');
        return { midOk: mid.ok };
      `,
    };
    const host2 = createTestHost(sidecarStore, { subflows: { sub_hook: subFlow } });
    const rt2 = new RunRuntime({ runId: 'r_sub', flow: parentFlow, host: host2 });
    const out2 = await new Executor(rt2, host2).runTop(parentFlow);
    assert.equal(out2.status, 'success', out2.error || '');
    const checkMidIdx = srv.received.findIndex((r) => r.url === '/check_mid');
    const subRelIdx = srv.received.findIndex((r) => r.url === '/subflow_release');
    assert.ok(checkMidIdx >= 0 && subRelIdx > checkMidIdx, 'subflow hook must fire AFTER parent completes, not mid-run');
    assert.deepEqual(srv.received[subRelIdx].json, { custom: true });

    // 3. Dry-run must NOT fire cleanup HTTP request
    const beforeDry = srv.received.length;
    const dryFlow = {
      ...newFlow('Dry Hook'),
      mode: 'script',
      script: `const r = await meo.sidecar.onRunEnd('sc_act', '/dry_release'); return r;`,
    };
    const rtDry = new RunRuntime({ runId: 'r_dry_hook', flow: dryFlow, host: host1, dryRun: true });
    const outDry = await new Executor(rtDry, host1).runTop(dryFlow);
    assert.equal(outDry.status, 'success');
    assert.equal(outDry.result.dryRun, true);
    assert.equal(outDry.result.registered, false);
    assert.equal(srv.received.length, beforeDry);

    // 4. Validation & bundle reference discovery
    assert.equal(validate({ ...newFlow('empty http'), mode: 'script', script: 'await meo.http();' }).ok, false);
    assert.equal(validate({ ...newFlow('empty toScreen'), mode: 'script', script: 'await meo.window.toScreen();' }).ok, false);
    assert.equal(validate({ ...newFlow('empty onRunEnd'), mode: 'script', script: 'await meo.sidecar.onRunEnd();' }).ok, false);
    assert.equal(validate({ ...newFlow('valid bridge'), mode: 'script', script: 'await meo.sidecar.onRunEnd("sc_act", "/release"); const p = await meo.window.toScreen(10, 20); await meo.http({ url: "http://127.0.0.1:9000", body: p });' }).ok, true);

    const bundleFlow = { ...newFlow('Bundle Ref'), id: 'f_bundle', mode: 'script', script: 'await meo.sidecar.onRunEnd("sc_act", "/release");' };
    const fakeStorage = {
      listFlows: async () => [bundleFlow],
      loadFlow: async (id) => (id === 'f_bundle' ? bundleFlow : null),
      listAssets: async () => [],
    };
    const bundle = await exportBundle({ storage: fakeStorage, sidecarStore, dataDir: dir }, { flowIds: ['f_bundle'] });
    assert.equal(bundle.summary.sidecars, 1);
    assert.equal(bundle.sidecars[0].id, 'sc_act');
  } finally {
    await sidecarStore.shutdown();
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
