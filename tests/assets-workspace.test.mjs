import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStorage } = require('../src/backend/storage.js');
const { createProjectStore } = require('../src/backend/projects.js');
const { createUiGraphStore } = require('../src/backend/ui-graphs.js');
const { createRouter } = require('../src/backend/http/router.js');
const { registerAssetRoutes } = require('../src/backend/routes/assets.js');
const { registerUserDataRoutes } = require('../src/backend/routes/userdata.js');
const { createToolkit } = require('../src/backend/tools/index.js');

// Valid 1x1 transparent PNG
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meo-assets-ws-'));
}

async function callRoute(router, services, method, rawUrl, jsonBody = null) {
  const chunks = jsonBody !== null ? [Buffer.from(JSON.stringify(jsonBody), 'utf8')] : [];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  let statusCode = 200;
  let headers = {};
  let rawOut = '';
  const res = {
    writeHead(code, hdrs) { statusCode = code; headers = hdrs || {}; },
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(payload) { if (payload) rawOut += Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload); },
  };
  const url = new URL(rawUrl, 'http://127.0.0.1:18181');
  const handled = await router.dispatch(req, res, url, services);
  assert.equal(handled, true, `route ${method} ${rawUrl} should be handled`);
  let body = null;
  try { body = JSON.parse(rawOut); } catch { body = rawOut; }
  return { status: statusCode, headers, body };
}

test('storage.auditAssets: classifies in_use / knowledge_only / unused and infers project cleanly', async () => {
  const dir = mkTmpDir();
  try {
    const projectStore = createProjectStore(dir);
    projectStore.create({ id: 'game-alpha', name: 'Alpha 测试项目', kind: 'game' });
    const uiGraphStore = createUiGraphStore(dir);
    const storage = createStorage(dir, { projectStore });

    // Save 4 assets: 1 in flow, 1 in UI graph, 1 in knowledge only, 1 completely unused
    await storage.saveAssetBase64('icon_flow.png', TINY_PNG_B64);
    await storage.saveAssetBase64('icon_screen.png', TINY_PNG_B64);
    await storage.saveAssetBase64('icon_kn.png', TINY_PNG_B64);
    await storage.saveAssetBase64('icon_dead.png', TINY_PNG_B64, { project: 'tools', note: '临时测试图' });

    // Flow references icon_flow.png
    await storage.createFlow({
      name: 'Alpha 采集流程',
      project: 'game-alpha',
      mode: 'script',
      script: 'await meo.findImage({ template: "icon_flow.png" });',
    });

    // UI graph screen references icon_screen.png
    const g = uiGraphStore.createGraph({ name: 'Alpha 主图', project: 'game-alpha' });
    uiGraphStore.upsertScreen('game-alpha', g.id, {
      id: 'screen_shop',
      name: '商店界面',
      detect: { all: [{ kind: 'template', asset: 'icon_screen.png', threshold: 0.85 }] },
    });

    // Knowledge references icon_kn.png
    projectStore.upsertKnowledge('game-alpha', {
      title: '测试图标记录',
      detail: '记录参考图标 icon_kn.png 用于文档说明',
      links: { assets: ['icon_kn.png'] },
      verification: 'verified_user',
    });

    const audit = await storage.auditAssets({ uiGraphStore, projectStore });
    assert.equal(audit.summary.total, 4);
    assert.equal(audit.summary.in_use, 2);
    assert.equal(audit.summary.knowledge_only, 1);
    assert.equal(audit.summary.unused, 1);

    const byName = Object.fromEntries(audit.assets.map((a) => [a.name, a]));
    assert.equal(byName['icon_flow.png'].usage_status, 'in_use');
    assert.equal(byName['icon_flow.png'].project, 'game-alpha');
    assert.equal(byName['icon_flow.png'].referenced_by.flows.length, 1);

    assert.equal(byName['icon_screen.png'].usage_status, 'in_use');
    assert.equal(byName['icon_screen.png'].project, 'game-alpha');
    assert.equal(byName['icon_screen.png'].referenced_by.screens.length, 1);

    assert.equal(byName['icon_kn.png'].usage_status, 'knowledge_only');
    assert.equal(byName['icon_kn.png'].project, 'game-alpha');
    assert.equal(byName['icon_kn.png'].referenced_by.knowledge.length, 1);

    assert.equal(byName['icon_dead.png'].usage_status, 'unused');
    assert.equal(byName['icon_dead.png'].project, 'tools');
    assert.equal(byName['icon_dead.png'].note, '临时测试图');

    // Delete cleans up sidecar meta too
    const okDel = await storage.deleteAsset('icon_dead.png');
    assert.equal(okDel, true);
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'assets', '.meta.json'), 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(meta.items || {}, 'icon_dead.png'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REST /api/assets: project filter, meta update, 409 delete guard + force=1, and safe cleanup-unused', async () => {
  const dir = mkTmpDir();
  try {
    const projectStore = createProjectStore(dir);
    projectStore.create({ id: 'game-beta', name: 'Beta 项目', kind: 'game' });
    const uiGraphStore = createUiGraphStore(dir);
    const storage = createStorage(dir, { projectStore });
    const router = createRouter();
    registerAssetRoutes(router);

    const events = [];
    const services = {
      storage,
      projectStore,
      uiGraphStore,
      broadcast: (ev) => events.push(ev),
    };

    await storage.saveAssetBase64('active_tpl.png', TINY_PNG_B64, { project: 'game-beta' });
    await storage.saveAssetBase64('unused_1.png', TINY_PNG_B64, { project: 'game-beta' });
    await storage.saveAssetBase64('unused_2.png', TINY_PNG_B64, { project: 'tools' });
    await storage.createFlow({
      name: 'Beta 主流',
      project: 'game-beta',
      mode: 'script',
      script: 'await meo.findImage({ template: "active_tpl.png" });',
    });

    // 1. Project & usage filter
    const listBeta = await callRoute(router, services, 'GET', '/api/assets?project=game-beta');
    assert.equal(listBeta.status, 200);
    assert.deepEqual(listBeta.body.assets.map((a) => a.name).sort(), ['active_tpl.png', 'unused_1.png']);

    // 2. Meta update
    const metaRes = await callRoute(router, services, 'PUT', '/api/assets/unused_2.png/meta', {
      project: 'game-beta',
      note: '已重新归档',
    });
    assert.equal(metaRes.status, 200);
    assert.equal(metaRes.body.meta.project, 'game-beta');
    assert.equal(metaRes.body.meta.note, '已重新归档');

    // 3. DELETE active asset -> 409 Conflict with referenced_by
    const guardRes = await callRoute(router, services, 'DELETE', '/api/assets/active_tpl.png');
    assert.equal(guardRes.status, 409);
    assert.equal(guardRes.body.in_use, true);
    assert.equal(guardRes.body.referenced_by.flows.length, 1);

    // 4. Bulk cleanup-unused NEVER deletes active_tpl.png even if explicitly passed in names
    const cleanRes = await callRoute(router, services, 'POST', '/api/assets/cleanup-unused', {
      names: ['active_tpl.png', 'unused_1.png'],
    });
    assert.equal(cleanRes.status, 200);
    assert.deepEqual(cleanRes.body.deleted, ['unused_1.png']);
    assert.equal(cleanRes.body.skipped_in_use.length, 1);
    assert.equal(cleanRes.body.skipped_in_use[0].name, 'active_tpl.png');

    // 5. Force delete active asset succeeds
    const forceRes = await callRoute(router, services, 'DELETE', '/api/assets/active_tpl.png?force=1');
    assert.equal(forceRes.status, 200);
    assert.equal(forceRes.body.deleted, 'active_tpl.png');
    assert.equal(forceRes.body.forced, true);
    assert.ok(events.some((e) => e.type === 'assets_updated'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REST /api/user-data: semantic categorization, project inference, preview, and 409 delete guard', async () => {
  const dir = mkTmpDir();
  try {
    const projectStore = createProjectStore(dir);
    projectStore.create({ id: 'game-gamma', name: 'Gamma 项目', kind: 'game' });
    const storage = createStorage(dir, { projectStore });
    const router = createRouter();
    registerUserDataRoutes(router);

    const userDataDir = path.join(dir, 'user-data');
    fs.mkdirSync(path.join(userDataDir, 'gamma_ws', 'maps'), { recursive: true });
    fs.mkdirSync(path.join(userDataDir, 'routes', 'game-gamma'), { recursive: true });
    fs.mkdirSync(path.join(userDataDir, 'pipeline'), { recursive: true });
    fs.mkdirSync(path.join(userDataDir, 'gamma_ws', 'exports'), { recursive: true });

    fs.writeFileSync(path.join(userDataDir, 'gamma_ws', 'maps', 'world_z7_d2.png'), Buffer.from(TINY_PNG_B64, 'base64'));
    fs.writeFileSync(path.join(userDataDir, 'routes', 'game-gamma', 'patrol.meoroute.json'), JSON.stringify({ waypoints: [[1, 2]] }));
    fs.writeFileSync(path.join(userDataDir, 'pipeline', 'gamma_run.json'), JSON.stringify({ cycle: '2026-12-18', done: ['a'] }));
    fs.writeFileSync(path.join(userDataDir, 'gamma_ws', 'exports', 'summary_report.json'), JSON.stringify({ ok: true }));

    await storage.createFlow({
      name: 'Gamma 巡逻扫图',
      project: 'game-gamma',
      mode: 'script',
      script: 'const m = "gamma_ws/maps/world_z7_d2.png"; const ck = "pipeline/gamma_run.json";',
    });

    const services = { dataDir: dir, storage, projectStore };

    // 1. List with categorization & sibling-folder project inheritance
    const listRes = await callRoute(router, services, 'GET', '/api/user-data');
    assert.equal(listRes.status, 200);
    assert.equal(listRes.body.total_count, 4);
    assert.deepEqual(listRes.body.category_counts, { maps: 1, routes: 1, runtime: 1, reports: 1 });

    const byPath = Object.fromEntries(listRes.body.files.map((f) => [f.path, f]));
    assert.equal(byPath['gamma_ws/maps/world_z7_d2.png'].category, 'maps');
    assert.equal(byPath['gamma_ws/maps/world_z7_d2.png'].project, 'game-gamma');
    assert.equal(byPath['gamma_ws/maps/world_z7_d2.png'].in_use, true);
    // Sibling file in gamma_ws inherits game-gamma ownership
    assert.equal(byPath['gamma_ws/exports/summary_report.json'].category, 'reports');
    assert.equal(byPath['gamma_ws/exports/summary_report.json'].project, 'game-gamma');
    assert.equal(byPath['routes/game-gamma/patrol.meoroute.json'].category, 'routes');
    assert.equal(byPath['routes/game-gamma/patrol.meoroute.json'].project, 'game-gamma');
    assert.equal(byPath['pipeline/gamma_run.json'].category, 'runtime');
    assert.equal(byPath['pipeline/gamma_run.json'].in_use, true);

    // 2. Preview JSON & PNG
    const prevJson = await callRoute(router, services, 'GET', '/api/user-data/preview?path=pipeline/gamma_run.json');
    assert.equal(prevJson.status, 200);
    assert.equal(prevJson.body.kind, 'text');
    assert.match(prevJson.body.content, /"cycle": "2026-12-18"/);

    const prevImg = await callRoute(router, services, 'GET', '/api/user-data/preview?path=gamma_ws/maps/world_z7_d2.png');
    assert.equal(prevImg.status, 200);
    assert.equal(prevImg.body.kind, 'image');
    assert.match(prevImg.body.url, /\/media\/user-data\/gamma_ws\/maps\/world_z7_d2\.png/);

    // 3. Delete guard on referenced file -> 409 unless force=1
    const delGuard = await callRoute(router, services, 'DELETE', '/api/user-data/file?path=gamma_ws/maps/world_z7_d2.png');
    assert.equal(delGuard.status, 409);
    assert.equal(delGuard.body.in_use, true);
    assert.equal(delGuard.body.referenced_by.length, 1);

    const delForce = await callRoute(router, services, 'DELETE', '/api/user-data/file?path=gamma_ws/maps/world_z7_d2.png&force=1');
    assert.equal(delForce.status, 200);
    assert.equal(delForce.body.deleted, 'gamma_ws/maps/world_z7_d2.png');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP list_assets exposes project isolation, usage_status, and summary', async () => {
  const dir = mkTmpDir();
  try {
    const projectStore = createProjectStore(dir);
    projectStore.create({ id: 'game-delta', name: 'Delta 项目', kind: 'game' });
    const uiGraphStore = createUiGraphStore(dir);
    const storage = createStorage(dir, { projectStore });
    await storage.saveAssetBase64('delta_btn.png', TINY_PNG_B64, { project: 'game-delta', note: '按钮模板' });
    await storage.saveAssetBase64('orphan.png', TINY_PNG_B64);

    const toolkit = createToolkit({ storage, projectStore, uiGraphStore, runner: {} });
    const res = await toolkit.runTool('list_assets', { project: 'game-delta', usage: 'unused' });
    assert.equal(res.ok, true);
    assert.equal(res.assets.length, 1);
    assert.equal(res.assets[0].name, 'delta_btn.png');
    assert.equal(res.assets[0].project, 'game-delta');
    assert.equal(res.assets[0].usage_status, 'unused');
    assert.equal(res.assets[0].note, '按钮模板');
    assert.equal(res.summary.total, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
