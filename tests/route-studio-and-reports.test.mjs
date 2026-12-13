import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startBackendServer } = require('../src/backend/server');
const { newFlow } = require('../src/shared/flow');

function reqJson(baseUrl, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, baseUrl);
    const data = body !== null ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { json = null; }
        resolve({ status: res.statusCode, text: raw, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// 1x1 transparent PNG
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('Route Studio: scoped create/list/delete routes, map upload/meta/delete, and Flow Bundle auto-bundling of routes + maps', async () => {
  const dataA = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-studio-a-'));
  const dataB = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-studio-b-'));
  const srvA = await startBackendServer({ dataDir: dataA, port: 0, host: '127.0.0.1' });
  const srvB = await startBackendServer({ dataDir: dataB, port: 0, host: '127.0.0.1' });
  try {
    // 1. Create a demo flow first via POST /api/flows
    const createdFlowRes = await reqJson(srvA.baseUrl, 'POST', '/api/flows', {
      name: 'Northern Patrol Flow',
      project: 'rpg_demo',
      kind: 'main',
      mode: 'script',
      script: 'meo.log("patrol");',
    });
    assert.equal(createdFlowRes.status, 200);
    const demoFlowId = createdFlowRes.json.id || createdFlowRes.json.flow?.id;
    assert.ok(demoFlowId);

    // 2. Upload a custom map (single-level fallback when buildPyramid=false) scoped to project 'rpg_demo' & flow
    const up = await reqJson(srvA.baseUrl, 'POST', '/api/routes/maps/upload', {
      name: 'world_north',
      filename: 'world_north.png',
      imageBase64: TINY_PNG_B64,
      project: 'rpg_demo',
      flowId: demoFlowId,
      buildPyramid: false,
      worldSize: 4096,
      metersPerPixel: 0.5,
    });
    assert.equal(up.status, 200);
    assert.equal(up.json.ok, true);
    assert.equal(up.json.map.scope.project, 'rpg_demo');
    assert.ok(up.json.map.coarseDataPath.endsWith('.png'));

    // 3. Create a scoped route linked to the uploaded map
    const cr = await reqJson(srvA.baseUrl, 'POST', '/api/routes/create', {
      name: 'north_patrol',
      project: 'rpg_demo',
      flowId: demoFlowId,
      coarseDataPath: up.json.map.coarseDataPath,
      worldSize: 4096,
    });
    assert.equal(cr.status, 200);
    assert.equal(cr.json.ok, true);
    const routePath = cr.json.path;

    // 4. List routes filtered by project & flowId
    const lsMatch = await reqJson(srvA.baseUrl, 'GET', `/api/routes?project=rpg_demo&flowId=${encodeURIComponent(demoFlowId)}`);
    assert.equal(lsMatch.status, 200);
    assert.equal(lsMatch.json.routes.length, 1);
    assert.equal(lsMatch.json.mapPresets.length, 1);

    const lsOther = await reqJson(srvA.baseUrl, 'GET', '/api/routes?project=other_game');
    assert.equal(lsOther.status, 200);
    assert.equal(lsOther.json.routes.length, 0);

    // 5. Flow Bundle export MUST automatically bundle the scoped route + its linked map + map_meta!
    const expRes = await reqJson(srvA.baseUrl, 'POST', '/api/bundles/export', { flow_id: demoFlowId });
    assert.equal(expRes.status, 200);
    const bundle = expRes.json;
    const bundledPaths = (bundle.data_files || []).map((d) => d.path);
    assert.ok(bundledPaths.some((p) => p.endsWith('north_patrol.meoroute.json')), `Expected scoped route in bundle, got: ${bundledPaths}`);
    assert.ok(bundledPaths.some((p) => p.includes('world_north')), `Expected linked map in bundle, got: ${bundledPaths}`);
    assert.ok(Object.keys(bundle.map_meta || {}).length >= 1, 'Expected map_meta included in bundle');

    // 5. Import bundle into Server B -> verify route & map are immediately visible in Server B's Route Studio!
    const impRes = await reqJson(srvB.baseUrl, 'POST', '/api/bundles/import', { bundle, conflict: 'overwrite' });
    assert.equal(impRes.status, 200);
    const lsB = await reqJson(srvB.baseUrl, 'GET', '/api/routes?project=rpg_demo');
    assert.equal(lsB.status, 200);
    assert.equal(lsB.json.routes.length, 1);
    assert.equal(lsB.json.mapPresets.length, 1);

    // 6. Delete route & map cleanly on Server A
    const delR = await reqJson(srvA.baseUrl, 'POST', '/api/routes/delete', { path: routePath });
    assert.equal(delR.status, 200);
    const delM = await reqJson(srvA.baseUrl, 'POST', '/api/routes/maps/delete', { id: up.json.map.id });
    assert.equal(delM.status, 200);
    const lsAfter = await reqJson(srvA.baseUrl, 'GET', '/api/routes?project=rpg_demo');
    assert.equal(lsAfter.json.routes.length, 0);
    assert.equal(lsAfter.json.mapPresets.length, 0);
  } finally {
    await srvA.shutdown();
    await srvB.shutdown();
  }
});

test('Universal Run Reports & Logs Center: persists success/error runs, hierarchical history, markdown export, and custom per-flow templates', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-reports-'));
  const srv = await startBackendServer({ dataDir: tmpData, port: 0, host: '127.0.0.1' });
  try {
    // Seed 2 disk reports: 1 succeeded main flow + 1 failed sub flow
    const run1Dir = path.join(tmpData, 'runs', 'run_ok_1');
    const run2Dir = path.join(tmpData, 'runs', 'run_err_2');
    fs.mkdirSync(run1Dir, { recursive: true });
    fs.mkdirSync(run2Dir, { recursive: true });

    fs.writeFileSync(path.join(run1Dir, 'report.json'), JSON.stringify({
      version: 1,
      run_id: 'run_ok_1',
      flow_id: 'flow_main_1',
      flow_name: 'Daily Sweep',
      project: 'proj_alpha',
      flow_kind: 'main',
      status: 'success',
      started_at: Date.now() - 20000,
      finished_at: Date.now() - 5000,
      duration_ms: 15000,
      steps: 12,
      error: null,
      variables: { items_collected: 42, coins: 1200 },
      logs: [{ ts: Date.now() - 10000, level: 'success', message: 'Sweep completed cleanly' }],
      artifacts: [],
    }), 'utf8');

    fs.writeFileSync(path.join(run2Dir, 'report.json'), JSON.stringify({
      version: 1,
      run_id: 'run_err_2',
      flow_id: 'flow_sub_2',
      flow_name: 'Sub Helper',
      project: 'proj_alpha',
      flow_kind: 'sub',
      status: 'error',
      started_at: Date.now() - 4000,
      finished_at: Date.now() - 1000,
      duration_ms: 3000,
      steps: 3,
      error: 'Target window closed unexpectedly',
      variables: {},
      logs: [{ ts: Date.now() - 2000, level: 'error', message: 'Window lost during execution' }],
      artifacts: [],
    }), 'utf8');

    // 1. History lists BOTH succeeded and failed runs with flow_kind tiering
    const hist = await reqJson(srv.baseUrl, 'GET', '/api/runs/history?project=proj_alpha');
    assert.equal(hist.status, 200);
    assert.equal(hist.json.runs.length, 2);
    assert.equal(hist.json.runs[0].run_id, 'run_err_2');
    assert.equal(hist.json.runs[0].status, 'error');
    assert.equal(hist.json.runs[0].errorCount, 1);
    assert.equal(hist.json.runs[1].flow_kind, 'main');

    // 2. Filter by status=error
    const errOnly = await reqJson(srv.baseUrl, 'GET', '/api/runs/history?status=error');
    assert.equal(errOnly.json.runs.length, 1);
    assert.equal(errOnly.json.runs[0].run_id, 'run_err_2');

    // 3. Detailed report & Markdown export
    const det = await reqJson(srv.baseUrl, 'GET', '/api/runs/run_err_2/report');
    assert.equal(det.status, 200);
    assert.equal(det.json.report.error, 'Target window closed unexpectedly');
    const md = await reqJson(srv.baseUrl, 'GET', '/api/runs/run_err_2/report/export?format=markdown');
    assert.equal(md.status, 200);
    assert.ok(md.text.includes('Target window closed unexpectedly'));

    // 4. Save & reload custom per-flow report template
    const tplSave = await reqJson(srv.baseUrl, 'PUT', '/api/runs/report-templates', {
      flow_id: 'flow_main_1',
      template: 'custom',
      exportFormat: 'markdown',
      customSchema: { title: 'Daily KPI Board', kpiVars: ['items_collected', 'coins'], showLogs: true, showTable: true, showMap: false },
    });
    assert.equal(tplSave.status, 200);
    const hist2 = await reqJson(srv.baseUrl, 'GET', '/api/runs/history');
    assert.equal(hist2.json.templates.flow_main_1.template, 'custom');
    assert.deepEqual(hist2.json.templates.flow_main_1.customSchema.kpiVars, ['items_collected', 'coins']);
  } finally {
    await srv.shutdown();
  }
});
