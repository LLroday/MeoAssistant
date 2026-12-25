import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { startBackendServer } = require('../src/backend/server');
const { withFlowLock } = require('../src/backend/locks');
const { syncCatalog } = require('../src/backend/catalog-sync');

async function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-catalog-'));
  const service = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir });
  const { storage, toolkit, configStore, runner } = service.services;
  t.after(async () => { await service.shutdown(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const csv = (file, name) => fs.writeFileSync(path.join(dataDir, file),
    '建筑类型,产物名称,默认启用\nGroup,Keep,true\nGroup,' + name + ',false\n');
  csv('ap_products_catalog.csv', 'Default');
  csv('table.csv', 'New');
  const create = (project, legacy = false) => {
    const old = [{ name: 'Keep', enabled: false, extra: 5 }, { name: 'Old', enabled: true }];
    return storage.createFlow({
      project, name: 'same', mode: 'script',
      script: 'const cat = meo.loadApCatalog(); if (!cat.productsByType.Group.length) throw Error("missing");',
      options: [{ type: 'strategy_list', key: 'items', ...(legacy ? { buildingType: 'Group' } : { catalogGroup: 'Group' }), default: old }],
      option_values: { items: old },
    });
  };
  const post = async (params, legacy = false) => {
    const res = await fetch(service.baseUrl + (legacy ? '/api/ap-catalog/sync' : '/api/catalog/sync'), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Meo-Token': service.authToken },
      body: JSON.stringify(params), signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json() };
  };
  const args = { project: 'a', path: 'table.csv' };
  const tool = input => toolkit.runTool('sync_catalog', input);
  return { ...service.services, storage, runner, post, tool, create, csv, args, settings: () => configStore.getSettings() };
}

test('同步必须限单个项目、预览后确认、自动留快照，兼容配置不污染另一同名项目', async t => {
  const { create, post, tool, storage, args, settings, runner } = await fixture(t);
  const a = await create('a', true);
  const b = await create('b');
  assert.equal((await post({}, true)).status, 400);
  assert.equal((await post({ ...args, project: ' ' })).status, 400);
  assert.equal((await post({ ...args, confirm: true })).status, 400);
  assert.equal((await post({ ...args, flow_id: b.id })).status, 409);
  const preview = (await post({ project: 'a', products_path: args.path }, true)).body;
  assert.equal(preview.preview, true);
  assert.equal(preview.updated_flows, 0);
  assert.deepEqual(preview.changes.map(d => d.flow_id), [a.id]);
  for (const edit of preview.changes[0].edits) {
    assert.deepEqual(edit.added, ['New']);
    assert.deepEqual(edit.removed, ['Old']);
  }
  assert.deepEqual(settings().catalog_paths, {});
  assert.deepEqual((await storage.loadFlow(a.id)).option_values, a.option_values);
  const confirmed = await tool({ ...args, confirm: true, preview_id: preview.preview_id });
  assert.equal(confirmed.ok, true, confirmed.error);
  assert.equal(confirmed.updated_flows, 1);
  const after = await storage.loadFlow(a.id);
  assert.equal(after.option_values.items[1].name, 'New');
  assert.equal(after.option_values.items[1].enabled, false);
  assert.deepEqual(after.option_values.items[0], a.option_values.items[0]);
  assert.deepEqual((await storage.loadFlow(b.id)).option_values, b.option_values);
  assert.equal((await storage.listHistory(b.id)).length, 0);
  assert.deepEqual(settings().catalog_paths, { a: 'table.csv' });
  assert.equal((await tool({ project: 'b' })).changes[0].edits[0].added[0], 'Default');
  assert.equal((await tool({ project: 'a' })).changes.length, 0);
  const run = await runner.start(a.id, { dryRun: true });
  const result = await runner.waitRun(run.run_id);
  assert.equal(result.status, 'success', result.error);
  const history = await storage.listHistory(a.id);
  assert.equal(history.length, 1);
  const restored = await storage.restoreHistory(a.id, history[0].ts);
  assert.deepEqual(restored.option_values, a.option_values);
});

test('表格变更、旧预览及并发保存会阻止过期批次，等待流程锁后重新核对版本', async t => {
  const { create, post, tool, storage, args, csv } = await fixture(t);
  const f = await create('a');
  const old = await tool(args);
  csv(args.path, 'changed');
  assert.equal((await post({ ...args, confirm: true, preview_id: old.preview_id })).status, 409);
  const preview = await tool(args);
  const gate = Promise.withResolvers();
  const other = withFlowLock(f.id, async () => {
    await gate.promise;
    await storage.saveFlow({ ...f, description: 'edit' });
  });
  const entered = Promise.withResolvers();
  const list = storage.listFlows;
  storage.listFlows = async () => { const result = await list(); entered.resolve(); return result; };
  const attempt = tool({ ...args, confirm: true, preview_id: preview.preview_id });
  try { await entered.promise; } finally { gate.resolve(); }
  await other;
  const result = await attempt;
  assert.equal(result.ok, false);
  assert.match(result.error, /重新预览/);
  assert.equal((await storage.loadFlow(f.id)).description, 'edit');
  assert.equal((await storage.listHistory(f.id)).length, 0);
});

test('第二份快照无法落盘时，批量写入自动回滚，配置和另一项目不变', async t => {
  const service = await fixture(t);
  const { create, storage, args, settings } = service;
  const flows = [await create('a'), await create('a')].sort((a, b) => a.id < b.id ? -1 : 1);
  const other = await create('b');
  const preview = await syncCatalog(service, args);
  assert.equal(preview.changes.length, 2);
  fs.writeFileSync(path.join(storage.HISTORY_DIR, flows[1].id), 'blocked');
  await assert.rejects(syncCatalog(service, { ...args, confirm: true, preview_id: preview.preview_id }), /撤回.*快照/);
  for (const f of [...flows, other]) {
    const actual = await storage.loadFlow(f.id);
    assert.deepEqual(actual.option_values, f.option_values);
    assert.deepEqual(actual.options, f.options);
  }
  assert.equal((await storage.listHistory(flows[0].id)).length, 1);
  assert.deepEqual(settings().catalog_paths, {});
});
