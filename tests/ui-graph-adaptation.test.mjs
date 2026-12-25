import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createUiGraphStore } = require('../src/backend/ui-graphs');
const { adaptUiGraph } = require('../src/backend/ui-graph-adaptation');
const { translateUiGraph } = require('../src/backend/ui-graph-translation');
const { evaluateGraphOffline } = require('../src/engine/ui-graph-runtime');
const winhelper = require('../src/engine/winhelper');

const identity = { project: 'test', graph_id: 'panel' };
function panel(color, left, width = 320) {
  const chunk = (name, bytes) => {
    const b = Buffer.alloc(bytes.length + 12);
    b.writeUInt32BE(bytes.length);
    b.write(name, 4);
    bytes.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
    return b;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(240, 4); header[8] = 8; header[9] = 2;
  const stride = width * 3 + 1, raw = Buffer.alloc(240 * stride);
  for (let y = 20; y < 60; y++) {
    for (let x = left; x < left + 40; x++) raw.writeUIntBE(color, y * stride + x * 3 + 1, 3);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

function fixture(t, { width = 320, collision = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-adapt-'));
  const store = createUiGraphStore(dir);
  t.after(() => {
    try { winhelper.shutdown(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  store.createGraph({
    project: 'test', id: 'panel', reference_width: 320, reference_height: 240,
    screens: {
      first: { verification: 'verified_live', detect: { all: [
        { kind: 'pixels', points: '21,21,#ff0000,2' },
        { kind: 'color_ratio', color: '#ff0000', region: '20,20,30,30', minRatio: 0.8 },
      ] }, dismiss: { kind: 'click', x: 50, y: 20 } },
      second: { detect: { all: [{ kind: 'color_ratio', color: collision ? '#ff0000' : '#00ff00', region: '90,20,30,30', minRatio: 0.8 }] } },
    },
    edges: [
      { id: 'enter', from: 'first', to: 'second', verification: 'verified_live', stats: { hits: 1 }, action: {
        kind: 'sequence', steps: [{ kind: 'double_click', x: 30, y: 26 }, { kind: 'drag_swipe', x1: 20, y1: 20, x2: 100, y2: 120 }] } },
      { id: 'leave', from: 'second', to: 'first', action: { kind: 'click', x: 40, y: 30 } },
    ],
  });
  const add = (sid, base64) => store.addScreenRef('test', 'panel', sid, { base64, format: 'png', width: 320, height: 240 }).ref;
  add('first', panel(0xff0000, 20));
  const ref = add('first', panel(0xff0000, 90, width));
  add('second', panel(collision ? 0xff0000 : 0x00ff00, 90));
  const args = { ...identity, mode: 'preview', targets: [{ screen_id: 'first', ref_id: ref.id }], dx: 70, dy: 0 };
  const read = () => store.get('test', 'panel');
  const runner = {
    validateUiGraph({ graphOverride, strictReferenceSize, deadline }) {
      return evaluateGraphOffline(graphOverride, {
        strictReferenceSize, deadline, winhelper, resolveRefPath: file => store.getRefFilePath('test', 'panel', file),
      });
    },
  };
  const storage = {
    listFlows: async () => ['script', 'blue', 'dynamic', 'unrelated'].map(id => ({ id, name: id })),
    loadFlow: async id => id === 'blue'
      ? { project: 'test', nodes: [{ id: 'check', type: 'code.script', values: { code: 'await meo.ui.detectScreen({graph:"panel"});' } }] }
      : { project: 'test', mode: 'script', script: id === 'dynamic' ? 'await meo.ui.detectScreen(params)' :
        'await meo.ui.navigateTo({graph:"' + (id === 'script' ? 'panel' : 'other') + '", target:"first"})' },
  };
  const invoke = data => adaptUiGraph({ uiGraphStore: store, runner, storage }, data);
  return { store, args, read, invoke, runner, ref };
}

test('shift transforms selected screens, shared anchors once, and only outgoing actions', t => {
  const { read, args } = fixture(t);
  const graph = read();
  const { candidate: g } = translateUiGraph(graph, args);
  assert.equal(g.screens.first.detect.all[0].points, '91,21,#ff0000,2');
  assert.equal(g.screens.first.dismiss.x, 120);
  assert.equal(g.edges[0].action.steps[1].x2, 170);
  assert.equal(g.edges[0].verification, 'draft');
  assert.equal(g.edges[0].stats, undefined);
  assert.equal(g.edges[1].action.x, 40);
  assert.equal(graph.screens.first.dismiss.x, 50);
  assert.throws(() => translateUiGraph(graph, { ...args, dx: -30 }), /越界/);
  assert.throws(() => translateUiGraph(graph, { ...args, dy: 0.2 }), /整数/);
  graph.shared_anchors.badge = { kind: 'ocr', region: '20,20,40,40' };
  for (const sc of Object.values(graph.screens)) sc.detect.not = [{ kind: 'ocr_anchor', anchor: 'badge', includes: 'idle' }];
  assert.throws(() => translateUiGraph(graph, args), /未选/);
  const both = translateUiGraph(graph, { ...args, targets: [...args.targets, { screen_id: 'second', ref_id: graph.screens.second.refs[0].id }] });
  assert.equal(both.candidate.shared_anchors.badge.region, '90,20,40,40');
});

test('native offline positive/negative images compare old and new coordinates, protect apply and restore', { skip: process.platform !== 'win32' }, async t => {
  const { args, read, invoke } = fixture(t);
  const before = read();
  const preview = await invoke(args);
  assert.equal(preview.can_apply, true, JSON.stringify(preview));
  assert.deepEqual(read(), before);
  assert.deepEqual(preview.affected_flows.map(f => f.flow_id), ['script', 'blue', 'dynamic']);
  assert.equal(preview.rows[0].before.self_hit, false);
  assert.equal(preview.rows[0].after.self_hit, true);
  assert.equal(preview.negatives, 1);
  assert.equal(preview.after_collisions.length, 0);
  const apply = { ...args, mode: 'apply', preview_token: preview.preview_token };
  await assert.rejects(invoke({ ...apply, include_actions: false }), /重新预览/);
  const saved = await invoke(apply);
  assert.equal(saved.graph.screens.first.verification, 'draft');
  assert.equal(read().edges[0].action.steps[0].x, 100);
  assert.equal((await invoke({ ...identity, mode: 'history' })).history[0].can_restore, true);
  const undo = { ...identity, mode: 'restore', restore_id: saved.restore_id };
  const restored = await invoke(undo);
  assert.deepEqual(restored.graph.screens, before.screens);
  assert.deepEqual(restored.graph.edges, before.edges);
  await assert.rejects(invoke(undo), /未覆盖/);
  const mem = await winhelper.call('memory_stats', {}, 5000);
  assert.equal(mem.captureCount, 0);
});

test('false positives, metadata mismatches and missing references never authorize a write', { skip: process.platform !== 'win32' }, async t => {
  for (const opts of [{ collision: true }, { width: 321 }, { missing: true }]) {
    const { args, invoke, store, ref, read } = fixture(t, opts);
    if (opts.missing) fs.unlinkSync(store.getRefFilePath('test', 'panel', ref.file));
    const before = read();
    const res = await invoke(args);
    assert.equal(res.can_apply, false);
    assert.equal(res.preview_token, null);
    assert.match(res.problems.join(','), opts.collision ? /误命中/ : opts.missing ? /缺失/ : /尺寸/);
    assert.deepEqual(read(), before);
  }
  assert.equal((await winhelper.call('memory_stats', {}, 5000)).captureCount, 0);
});

test('concurrent changes invalidate preview and restoration', { skip: process.platform !== 'win32' }, async t => {
  const { args, invoke, store, read } = fixture(t);
  const first = await invoke(args);
  store.updateGraphMeta('test', 'panel', { name: 'edit' });
  await assert.rejects(invoke({ ...args, mode: 'apply', preview_token: first.preview_token }), /重新预览/);
  const second = await invoke(args);
  const saved = await invoke({ ...args, mode: 'apply', preview_token: second.preview_token });
  store.updateGraphMeta('test', 'panel', { name: 'newer' });
  await assert.rejects(invoke({ ...identity, mode: 'restore', restore_id: saved.restore_id }), /未覆盖/);
  assert.equal(read().name, 'newer');
});
