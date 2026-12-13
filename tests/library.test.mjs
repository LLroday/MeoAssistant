import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createProjectStore } = require('../src/backend/projects');
const { createStorage } = require('../src/backend/storage');
const { startBackendServer } = require('../src/backend/server');

test('Library: project CRUD, flow hierarchy, delete-project fallback, and history snapshot/restore', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-lib-'));
  let srv = null;
  try {
    srv = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir: tmpDir });

    // Built-in projects exist
    const lib1 = await fetch(`${srv.baseUrl}/api/library`).then((r) => r.json());
    assert.ok(lib1.projects.some((p) => p.id === 'global' && p.kind === 'global'));
    assert.ok(lib1.projects.some((p) => p.id === 'tools' && p.kind === 'tools'));

    // Cannot delete built-in project
    const delBuiltin = await fetch(`${srv.baseUrl}/api/projects/global`, { method: 'DELETE' });
    assert.equal(delBuiltin.status, 400);

    // Create game project
    const createdProj = await fetch(`${srv.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '测试游戏', kind: 'game', window_title: 'TestGameWindow', icon: 'gamepad-2' }),
    }).then((r) => r.json());
    assert.equal(createdProj.ok, true);
    const pid = createdProj.project.id;

    // Create flow in project (inherits window_title)
    const createdFlow = await fetch(`${srv.baseUrl}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '主线自动', project: pid, folder: '日常', kind: 'main' }),
    }).then((r) => r.json());
    assert.equal(createdFlow.ok, true);
    assert.equal(createdFlow.flow.project, pid);
    assert.equal(createdFlow.flow.folder, '日常');
    assert.equal(createdFlow.flow.kind, 'main');
    assert.equal(createdFlow.flow.target.window_title, 'TestGameWindow');
    const fid = createdFlow.flow.id;

    // Update meta
    const moved = await fetch(`${srv.baseUrl}/api/flows/${fid}/meta`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder: '副本/每日', tags: ['自动', '日常'] }),
    }).then((r) => r.json());
    assert.equal(moved.ok, true);
    assert.equal(moved.flow.folder, '副本/每日');
    assert.deepEqual(moved.flow.tags, ['自动', '日常']);

    // History snapshot & restore
    const projectStore = createProjectStore(tmpDir);
    const storage = createStorage(tmpDir, { projectStore });
    const fObj = await storage.loadFlow(fid);
    fObj.description = '版本 V2';
    await storage.saveFlow(fObj, { snapshot: true, reason: '手动快照' });
    const fObj2 = await storage.loadFlow(fid);
    assert.equal(fObj2.description, '版本 V2');

    const hist = await fetch(`${srv.baseUrl}/api/flows/${fid}/history`).then((r) => r.json());
    assert.equal(hist.ok, true);
    assert.ok(hist.history.length >= 1);
    const snapTs = hist.history[0].ts;

    const restored = await fetch(`${srv.baseUrl}/api/flows/${fid}/history/${snapTs}/restore`, {
      method: 'POST',
    }).then((r) => r.json());
    assert.equal(restored.ok, true);
    assert.equal(restored.flow.description, '');

    // Delete project moves flows to global
    const delProj = await fetch(`${srv.baseUrl}/api/projects/${pid}?move_to=global`, {
      method: 'DELETE',
    }).then((r) => r.json());
    assert.equal(delProj.ok, true);
    assert.ok(delProj.moved_flows.includes(fid));

    const afterFlow = await fetch(`${srv.baseUrl}/api/flows/${fid}`).then((r) => r.json());
    assert.equal(afterFlow.flow.project, 'global');
  } finally {
    if (srv) await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
