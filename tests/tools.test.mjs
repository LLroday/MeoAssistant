import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createProjectStore } = require('../src/backend/projects');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createToolkit } = require('../src/backend/tools');

test('Tools: build_flow creates valid flow with auto-layout and options', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-tools-'));
  try {
    const projectStore = createProjectStore(tmpDir);
    const storage = createStorage(tmpDir, { projectStore });
    const configStore = createConfigStore(tmpDir);
    const runner = { activeSummary: () => null };
    const toolkit = createToolkit({ storage, projectStore, runner, configStore, llm: {}, broadcast: () => {} });

    const pRes = await toolkit.runTool('create_project', { name: '测试RPG', kind: 'game', window_title: 'TestRPG' });
    assert.equal(pRes.ok, true);

    const bRes = await toolkit.runTool('build_flow', {
      name: '自动刷本',
      project: pRes.project_id,
      folder: '日常',
      kind: 'main',
      options: [
        { key: 'runs', label: '刷本次数', type: 'number', default: 5 },
      ],
      nodes: [
        { ref: 'loop', type: 'control.loop', title: '主循环', values: { maxIterations: '=opt.runs' } },
        { ref: 'log', type: 'control.log', title: '输出日志', values: { message: '目标 {opt.runs} 次' } },
        { ref: 'end', type: 'control.end', title: '完成', values: { status: 'success' } },
      ],
      edges: [
        ['start.out', 'loop.in'],
        ['loop.body', 'log.in'],
        ['loop.done', 'end.in'],
      ],
    });
    assert.equal(bRes.ok, true);
    assert.equal(bRes.validation.ok, true);
    assert.ok(bRes.refs.start);
    assert.ok(bRes.refs.loop);

    const loaded = await storage.loadFlow(bRes.flow_id);
    assert.equal(loaded.project, pRes.project_id);
    assert.equal(loaded.folder, '日常');
    assert.equal(loaded.target.window_title, 'TestRPG');
    const loopNode = loaded.nodes.find((n) => n.id === bRes.refs.loop);
    assert.ok(loopNode.x > 80, 'autoLayout should position loop to the right of start');

    // apply_ops atomic rollback on error
    const failRes = await toolkit.runTool('apply_ops', {
      flow_id: bRes.flow_id,
      ops: [
        { op: 'update_flow', name: '不应保存的改名' },
        { op: 'update_node', node_id: 'nonexistent_node', title: 'boom' },
      ],
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.failed_index, 1);
    const afterFail = await storage.loadFlow(bRes.flow_id);
    assert.equal(afterFail.name, '自动刷本', 'atomic rollback must preserve original flow');

    // apply_ops succeeds atomically
    const okRes = await toolkit.runTool('apply_ops', {
      flow_id: bRes.flow_id,
      reason: '调整日志',
      ops: [
        { op: 'update_node', node_id: bRes.refs.log, values: { message: '已更新 {opt.runs}' } },
        { op: 'add_node', ref: 'd1', node_type: 'control.delay', title: '短暂延时', values: { seconds: 0.5 } },
        { op: 'connect', from: `${bRes.refs.log}.then`, to: 'd1.in' },
      ],
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.applied, 3);
    assert.equal(okRes.validation.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
