import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transformSync } from 'esbuild';
import { createWriteQueue } from '../src/ui/state/writeQueue.mjs';

const require = createRequire(import.meta.url);
const { reclassifyFlowConfig } = require('../src/shared/config-tier');
const { startBackendServer } = require('../src/backend/server');

function loadUi(file, bindings) {
  const { code } = transformSync(fs.readFileSync(new URL('../src/ui/' + file, import.meta.url), 'utf8'), { format: 'cjs' });
  const mod = { exports: {} };
  Function('module', 'exports', 'require', code)(mod, mod.exports, key => {
    if (!Object.hasOwn(bindings, key)) throw Error(key);
    return bindings[key];
  });
  return mod.exports;
}

function fakeEditor() {
  const slots = [];
  let slot = 0;
  const hooks = {
    useRef(value) { return slots[slot++] ??= { current: value }; },
    useState(value) {
      const n = slot++;
      if (!(n in slots)) slots[n] = typeof value === 'function' ? value() : value;
      return [slots[n], next => { slots[n] = typeof next === 'function' ? next(slots[n]) : next; }];
    },
    useCallback: f => f, useMemo: f => f(), useEffect() {},
  };
  const disk = new Map(['A', 'B', 'C'].map(id => [id, {
    revision: 'r0',
    flow: { id, name: id, options: [{ key: 'k' }], option_values: { k: 'value' },
      nodes: [{ id: 'v', type: 'var.option', x: 0, y: 0, values: { key: 'k' } },
        { id: 'l', type: 'control.log', x: 5, y: 10, values: { message: '=opt.k' } }],
      edges: [{ id: 'e', source: 'v', target: 'l', sourceHandle: 'value', targetHandle: 'message' }],
      target: { window_title: '{opt.k}' }, script: 'meo.opt.k + meo.getOpt("k") + meo.opt.k_next',
      watchers: [{ when: { expr: 'opt.k' } }] },
  }]));
  const calls = [], messages = [];
  const api = {
    async flow(id) { return structuredClone(disk.get(id)); },
    async updateFlow(id, draft, expected) {
      calls.push({ id, draft, expected });
      if (expected !== disk.get(id)?.revision) throw Object.assign(Error('conflict'), { status: 409 });
      const saved = { flow: structuredClone(draft), revision: 'r' + calls.length };
      disk.set(id, saved);
      return saved;
    },
    async validateFlow(id, revision) { calls.push({ id, revision }); return { ok: true, warnings: [] }; },
  };
  const helpers = loadUi('helpers.js', { 'lucide-react': {} });
  const { useFlowEditor } = loadUi('state/useFlowEditor.js', { react: hooks, '../api.js': { api }, '../helpers.js': helpers });
  const render = () => {
    slot = 0;
    return useFlowEditor({ metaMap: { 'var.param': { type: 'var.param' } }, toast: (msg, level) => messages.push([level, msg]) });
  };
  return { api, disk, render, calls, messages, open: id => render().openFlow(id, { shouldFit: false }) };
}

test('同标签不重读，写失败保留草稿并拦截切换、校验、运行和关闭最后标签', async () => {
  const { api, render, calls, open, messages } = fakeEditor();
  await open('A');
  render().updateFlowFields({ name: 'draft' });
  await open('A');
  assert.equal(render().flow.name, 'draft');
  assert.equal(calls.length, 0);
  const save = api.updateFlow;
  api.updateFlow = async () => { throw Error('write failed'); };
  assert.equal(await open('B'), null);
  assert.equal(await render().validateCurrent(), null);
  assert.equal(await render().prepareAction('A'), null);
  assert.equal(await render().closeTab('A'), false);
  assert.ok(messages.every(([level]) => level === 'error'));
  assert.equal(calls.length, 0);
  assert.equal(render().dirty, true);
  assert.equal(render().flow.name, 'draft');
  api.updateFlow = save;
  assert.equal(await render().closeTab('A'), true);
  assert.equal(render().flow, null);
  assert.equal(calls[0].draft.name, 'draft');
});

test('慢写期间继续编辑，运行与校验等待第二次提交，过期的切换响应被忽略', async () => {
  const { api, render, calls, open, disk } = fakeEditor();
  await open('A');
  const started = Promise.withResolvers(), ready = Promise.withResolvers();
  const save = api.updateFlow;
  api.updateFlow = async (...args) => {
    started.resolve();
    await ready.promise;
    return save(...args);
  };
  render().updateFlowFields({ name: 'first' });
  const running = render().prepareAction('A');
  await started.promise;
  render().updateFlowFields({ name: 'second' });
  const check = render().validateCurrent();
  ready.resolve();
  assert.equal((await running).revision, 'r2');
  assert.equal((await check).ok, true);
  assert.deepEqual(calls.map(c => [c.draft?.name, c.expected || c.revision]), [['first', 'r0'], ['second', 'r1'], [undefined, 'r2']]);
  assert.equal(render().dirty, false);
  const slow = Promise.withResolvers(), reading = Promise.withResolvers();
  const load = api.flow;
  api.flow = async id => { if (id === 'B') { reading.resolve(); await slow.promise; } return load(id); };
  const switching = open('B');
  await reading.promise;
  render().updateFlowFields({ name: 'third' });
  await open('C');
  slow.resolve();
  assert.equal(await switching, null);
  assert.equal(disk.get('A').flow.name, 'third');
  assert.equal(render().flow.id, 'C');
});

test('外部版本变更不得覆盖脏草稿，确认冲突之前不写也不运行', async () => {
  const { render, open, disk, calls } = fakeEditor();
  await open('A');
  render().updateFlowFields({ name: 'draft' });
  const other = disk.get('A');
  other.flow.name = 'remote';
  other.revision = 'external';
  assert.equal(await render().reloadCurrentFlow(), false);
  assert.equal(render().conflict, true);
  assert.equal(render().flow.name, 'draft');
  assert.equal(await render().saveFlow({ force: true }), false);
  assert.equal(await render().prepareAction('A'), null);
  assert.equal(calls.length, 0);
  assert.equal(other.flow.name, 'remote');
});

test('画布编辑后迁移选项，再保存、重开、检查引用和元数据，冲突键不被覆盖', async () => {
  const { render, open } = fakeEditor();
  await open('A');
  render().updateNodeData('l', { values: { message: '{opt.k} / {opt.k2}' } });
  render().updateFlowFields(f => {
    const next = structuredClone(f);
    assert.equal(reclassifyFlowConfig(next, 'k', 'param').ok, true);
    return next;
  });
  assert.equal(render().nodes[0].data.meta.type, 'var.param');
  await open('B');
  await open('A');
  const { flow, nodes, edges } = render();
  assert.equal(flow.nodes[0].type, 'var.param');
  assert.equal(nodes[1].data.values.message, '{param.k} / {opt.k2}');
  assert.equal(edges[0].source, 'v');
  assert.equal(flow.target.window_title, '{param.k}');
  assert.equal(flow.script, 'meo.param.k + meo.getParam("k") + meo.opt.k_next');
  assert.deepEqual(flow.param_values, { k: 'value' });
  assert.deepEqual(flow.option_values, {});
  assert.equal(flow.watchers[0].when.expr, 'param.k');
  const conflict = { ...flow, options: [{ key: 'k' }] };
  const original = structuredClone(conflict);
  assert.equal(reclassifyFlowConfig(conflict, 'k', 'param').ok, false);
  assert.deepEqual(conflict, original);
});

test('快速配置跨流程写入独立，相同流程按修订串行，失败可重试', async () => {
  const started = Promise.withResolvers(), slow = Promise.withResolvers();
  const calls = [], written = {};
  let fail = true;
  const queue = createWriteQueue(async (id, value) => {
    calls.push([id, value]);
    if (value === 1) { started.resolve(); await slow.promise; }
    if (id === 'B' && fail) throw Error('read-only');
    written[id] = value;
  });
  queue.schedule('A', 1);
  queue.schedule('B', 2);
  const flushing = queue.flush();
  await started.promise;
  queue.schedule('A', 3);
  slow.resolve();
  assert.equal(await flushing, false);
  assert.equal(queue.value('B'), 2);
  assert.equal(queue.status(['B']), 'error');
  assert.deepEqual(written, { A: 3 });
  fail = false;
  assert.equal(await queue.flush(), true);
  assert.deepEqual(written, { A: 3, B: 2 });
  assert.deepEqual(calls, [['A', 1], ['B', 2], ['A', 3], ['B', 2]]);
});

test('两个 HTTP 编辑器与 MCP 并发修改时只有一份能写入，旧版本不可校验、执行、编译或覆盖', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-ed-'));
  const svc = await startBackendServer({ dataDir, host: '127.0.0.1', port: 0 });
  try {
    const { storage, toolkit, runner } = svc.services;
    const flow = await storage.createFlow({ name: 'old', mode: 'script', script: 'meo.log("fixture");' });
    const url = svc.baseUrl + '/api/flows/' + flow.id;
    const call = async (suffix = '', body, method = body ? 'POST' : 'GET') => {
      const res = await fetch(url + suffix, { method, headers: { 'Content-Type': 'application/json', 'X-Meo-Token': svc.authToken }, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json() };
    };
    const clients = (await Promise.all([call(), call()])).map(res => res.json);
    const old = clients[0].revision;
    assert.ok(old);
    const tool = (name, arg) => toolkit.runTool(name, { flow_id: flow.id, ...arg });
    assert.equal((await tool('get_flow')).revision, old);
    const attempts = await Promise.all(clients.map((c, i) => call('', {
      ...c.flow, name: 'editor' + i, expected_revision: c.revision,
    }, 'PUT')));
    assert.deepEqual(attempts.map(a => a.status).sort(), [200, 409]);
    const saved = attempts.find(a => a.status === 200).json;
    const outdated = { expected_revision: old, dry_run: true };
    for (const action of ['run', 'validate', 'dsl']) {
      const r = await call('/' + action, outdated);
      assert.equal(r.status, 409);
      assert.match(JSON.stringify(r.json), /版本冲突/);
    }
    for (const name of ['validate_flow', 'run_flow', 'update_flow', 'apply_ops']) {
      const rejected = await tool(name, { ...outdated, name: 'bad', ops: [{ op: 'update_flow', name: 'bad' }] });
      assert.equal(rejected.ok, false);
      assert.match(rejected.error, /版本冲突/);
    }
    assert.deepEqual(runner.activeRuns(), []);
    assert.equal((await call()).json.revision, saved.revision);
    const confirmed = await call('', {
      ...clients[0].flow, name: 'confirmed', expected_revision: saved.revision, resolve_conflict: true,
    }, 'PUT');
    assert.equal(confirmed.status, 200);
    const history = await storage.listHistory(flow.id);
    assert.equal(history.length, 2);
    const onDisk = await storage.loadFlow(flow.id);
    assert.equal(onDisk.name, 'confirmed');
    assert.ok(!('expected_revision' in onDisk || 'resolve_conflict' in onDisk));
    const verified = await tool('validate_flow', { expected_revision: confirmed.json.revision });
    assert.equal(verified.valid, true);
    const run = await call('/run', { dry_run: true, expected_revision: confirmed.json.revision });
    assert.equal(run.status, 200);
    assert.equal((await runner.waitRun(run.json.run_id)).status, 'success');
    const previous = history.find(item => item.reason === '解决编辑冲突前');
    assert.ok(previous);
    const restored = await call('/history/' + previous.ts + '/restore', { expected_revision: confirmed.json.revision });
    assert.equal(restored.json.flow.name, saved.flow.name);
  } finally {
    await svc.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
