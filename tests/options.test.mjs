import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { effectiveOptions } = require('../src/shared/options');
const { Executor, RunRuntime, ExecContext } = require('../src/engine/executor');

function makeHost(subflows = {}) {
  return {
    emit() {},
    async findWindow() { return null; },
    async loadFlow(id) { return subflows[id] || null; },
  };
}

test('Options: switch routes by =opt.mode and subflow receives evaluated option overrides', async () => {
  const child = newFlow({ name: '子流程' });
  child.options = [{ key: 'limit', label: '上限', type: 'number', default: 1 }];
  const cStart = child.nodes[0];
  const cOpt = addNode(child, 'var.option', 100, 100, '读上限', { key: 'limit' });
  const cSet = addNode(child, 'control.set_var', 300, 100, '写入结果', { name: 'child_limit' });
  addEdge(child, cStart.id, 'out', cSet.id, 'in');
  addEdge(child, cOpt.id, 'value', cSet.id, 'value');

  const parent = newFlow({ name: '主流程' });
  parent.options = [
    { key: 'mode', label: '模式', type: 'select', default: 'a', choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
    { key: 'n', label: '基数', type: 'number', default: 3 },
  ];
  const pStart = parent.nodes[0];
  const sw = addNode(parent, 'control.switch', 260, 120, '按模式路由', {
    value: '=opt.mode',
    case1: 'a',
    case2: 'b',
  });
  const setA = addNode(parent, 'control.set_var', 520, 60, '分支A', { name: 'branch', value: 'A' });
  const setB = addNode(parent, 'control.set_var', 520, 220, '分支B', { name: 'branch', value: 'B' });
  const sub = addNode(parent, 'control.subflow', 780, 140, '调子流程', {
    flowId: child.id,
    options: { limit: '=opt.n * 2' },
  });
  addEdge(parent, pStart.id, 'out', sw.id, 'in');
  addEdge(parent, sw.id, 'case1', setA.id, 'in');
  addEdge(parent, sw.id, 'case2', setB.id, 'in');
  addEdge(parent, setA.id, 'then', sub.id, 'in');
  addEdge(parent, setB.id, 'then', sub.id, 'in');

  const host = makeHost({ [child.id]: child });

  // Run with default options (mode='a', n=3 -> child limit=6)
  const rt1 = new RunRuntime({ runId: 'r1', flow: parent, settings: { step_delay_ms: 0 }, dryRun: true, host, options: {} });
  const res1 = await new Executor(rt1, host).runTop(parent);
  assert.equal(res1.status, 'success');
  assert.equal(rt1.variables.branch, 'A');
  assert.equal(rt1.variables.child_limit, 6);

  // Run with overrides (mode='b', n=5 -> child limit=10)
  const rt2 = new RunRuntime({ runId: 'r2', flow: parent, settings: { step_delay_ms: 0 }, dryRun: true, host, options: { mode: 'b', n: 5 } });
  const res2 = await new Executor(rt2, host).runTop(parent);
  assert.equal(res2.status, 'success');
  assert.equal(rt2.variables.branch, 'B');
  assert.equal(rt2.variables.child_limit, 10);
});

test('Options: lottery flow evaluates n_45aa_7 to 6 by default and 4 with pulls_per_round=2', async (t) => {
  const fp = path.resolve(process.cwd(), 'data/flows/flow_45aa5bbeec.json');
  if (!fs.existsSync(fp)) return t.skip('Local flow fixture not present');
  const flow = JSON.parse(fs.readFileSync(fp, 'utf8'));
  const node = flow.nodes.find((n) => n.id === 'n_45aa_7');
  assert.ok(node, 'n_45aa_7 must exist');

  const host = makeHost();
  const rt1 = new RunRuntime({ runId: 'lot1', flow, settings: { step_delay_ms: 0 }, dryRun: true, host, options: {} });
  const ex1 = new Executor(rt1, host);
  const ctx1 = new ExecContext(ex1, flow, null, false, null, null, effectiveOptions(flow, {}));
  const out1 = await ex1.executeNode(ctx1, node);
  assert.equal(out1.outputs.value, 6);

  const rt2 = new RunRuntime({ runId: 'lot2', flow, settings: { step_delay_ms: 0 }, dryRun: true, host, options: { pulls_per_round: 2 } });
  const ex2 = new Executor(rt2, host);
  const ctx2 = new ExecContext(ex2, flow, null, false, null, null, effectiveOptions(flow, { pulls_per_round: 2 }));
  const out2 = await ex2.executeNode(ctx2, node);
  assert.equal(out2.outputs.value, 4);
});
