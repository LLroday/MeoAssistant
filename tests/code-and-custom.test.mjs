import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { NODE_TYPES } = require('../src/shared/nodes');
const { validate } = require('../src/shared/validation');
const { compileBuilderDsl, flowToBuilderDsl } = require('../src/shared/dsl');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { createCustomNodeStore } = require('../src/backend/custom-nodes');

test('Code nodes: code.script async meo SDK, boolean branch, holdKey auto-release, and code.expr_node', async () => {
  const flow = newFlow({ name: '代码块测试' });
  flow.options = [{ key: 'bonus', label: '加成', type: 'number', default: 10 }];
  const start = flow.nodes[0];
  const calc = addNode(flow, 'code.expr_node', 100, 260, '纯数据计算', {
    a: 5,
    code: 'return Number(inputs.a) * 2 + Number(meo.opt.bonus);',
  });
  const script = addNode(flow, 'code.script', 320, 140, '脚本决策', {
    code: [
      'await meo.holdKey("shift", 5000);',
      'meo.setVar("computed", inputs.a);',
      'return inputs.a >= 20;',
    ].join('\n'),
  });
  const setYes = addNode(flow, 'control.set_var', 620, 80, '走真分支', { name: 'branch', value: 'true_ok' });
  const setNo = addNode(flow, 'control.set_var', 620, 220, '走假分支', { name: 'branch', value: 'false_ok' });
  addEdge(flow, start.id, 'out', script.id, 'in');
  addEdge(flow, calc.id, 'result', script.id, 'a');
  addEdge(flow, script.id, 'true', setYes.id, 'in');
  addEdge(flow, script.id, 'false', setNo.id, 'in');

  const keyEvents = [];
  const host = {
    emit() {},
    async findWindow() { return null; },
    async key(k, mode) { keyEvents.push(`${k}:${mode}`); return { ok: true }; },
  };
  const rt = new RunRuntime({ runId: 'c1', flow, settings: { step_delay_ms: 0 }, dryRun: false, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.computed, 20);
  assert.equal(rt.variables.branch, 'true_ok');
  assert.ok(keyEvents.includes('shift:down'));
  assert.ok(keyEvents.includes('shift:up'));
});

test('Custom nodes: register, execute inside Blueprint flow, and unregister', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cn-'));
  const store = createCustomNodeStore(tmpDir);
  try {
    const saved = store.save({
      type: 'custom.combo_decide',
      title: '连招决策',
      execInput: true,
      execOutputs: [{ id: 'ult', label: '放大招' }, { id: 'normal', label: '普攻' }],
      dataInputs: [{ id: 'energy', label: '能量', type: 'number', default: 0 }],
      dataOutputs: [{ id: 'skill', label: '技能', type: 'string' }],
      props: [{ id: 'threshold', label: '阈值', type: 'number', default: 100 }],
      code: [
        'if (Number(inputs.energy) >= Number(props.threshold)) {',
        '  return { port: "ult", outputs: { skill: "Q" } };',
        '}',
        'return { port: "normal", outputs: { skill: "J" } };',
      ].join('\n'),
    });
    assert.equal(saved.type, 'custom.combo_decide');
    assert.ok(NODE_TYPES['custom.combo_decide']);

    const flow = newFlow({ name: '使用自定义节点' });
    const start = flow.nodes[0];
    const cn = addNode(flow, 'custom.combo_decide', 260, 140, '大招判断', { energy: 120, threshold: 100 });
    const setSkill = addNode(flow, 'control.set_var', 560, 100, '记录技能', { name: 'chosen' });
    addEdge(flow, start.id, 'out', cn.id, 'in');
    addEdge(flow, cn.id, 'ult', setSkill.id, 'in');
    addEdge(flow, cn.id, 'skill', setSkill.id, 'value');

    const host = { emit() {}, async findWindow() { return null; } };
    const rt = new RunRuntime({ runId: 'cn1', flow, settings: { step_delay_ms: 0 }, dryRun: true, host });
    const res = await new Executor(rt, host).runTop(flow);
    assert.equal(res.status, 'success');
    assert.equal(rt.variables.chosen, 'Q');

    assert.equal(store.delete('custom.combo_decide'), true);
    assert.equal(NODE_TYPES['custom.combo_decide'], undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Script-mode flows: bidirectional interop between Blueprint and Script flows with options', async () => {
  // Blueprint subflow that multiplies opt.factor into var bp_val
  const bpSub = newFlow({ name: '蓝图子流程' });
  bpSub.options = [{ key: 'factor', label: '倍率', type: 'number', default: 2 }];
  const bStart = bpSub.nodes[0];
  const bSet = addNode(bpSub, 'control.set_var', 260, 140, '设置值', { name: 'bp_val', value: '=opt.factor * 10' });
  addEdge(bpSub, bStart.id, 'out', bSet.id, 'in');

  // Script subflow that reads opt.mult and calls bpSub
  const scSub = newFlow({
    name: '脚本子流程',
    mode: 'script',
    options: [{ key: 'mult', label: '倍数', type: 'number', default: 3 }],
    script: [
      'await meo.runSubflow(meo.opt.targetSub, { factor: meo.opt.mult });',
      'meo.setVar("from_script", meo.getVar("bp_val") + 5);',
    ].join('\n'),
  });

  // Blueprint parent calls Script subflow
  const parent = newFlow({ name: '蓝图主流程' });
  const pStart = parent.nodes[0];
  const callSc = addNode(parent, 'control.subflow', 260, 140, '调用脚本子流', {
    flowId: scSub.id,
    options: { mult: 4, targetSub: bpSub.id },
  });
  addEdge(parent, pStart.id, 'out', callSc.id, 'in');

  const map = { [bpSub.id]: bpSub, [scSub.id]: scSub };
  const host = {
    emit() {},
    async findWindow() { return null; },
    async loadFlow(id) { return map[id] || null; },
  };
  const rt = new RunRuntime({ runId: 'mix1', flow: parent, settings: { step_delay_ms: 0 }, dryRun: true, host });
  const res = await new Executor(rt, host).runTop(parent);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.bp_val, 40);
  assert.equal(rt.variables.from_script, 45);
});

test('FlowBuilder DSL round-trip and syntax validation catches JS errors', () => {
  const dsl = [
    'b.meta({ name: "DSL生成流", window_title: "MyGame" });',
    'b.option("runs", { label: "次数", type: "number", default: 3 });',
    'b.variable("cnt", "number", 0);',
    'const lp = b.node("control.loop", "循环", { maxIterations: "=opt.runs" });',
    'const lg = b.node("control.log", "日志", { message: "次数 {cnt}" });',
    'const end = b.node("control.end", "结束", { status: "success" });',
    'b.connect(b.start, "out", lp, "in");',
    'b.connect(lp, "body", lg, "in");',
    'b.connect(lp, "done", end, "in");',
  ].join('\n');

  const compiled = compileBuilderDsl(dsl);
  assert.equal(compiled.ok, true);
  assert.equal(validate(compiled.flow).ok, true);

  const exported = flowToBuilderDsl(compiled.flow);
  assert.ok(exported.includes('b.option("runs"'));
  const recompiled = compileBuilderDsl(exported);
  assert.equal(recompiled.ok, true);
  assert.equal(validate(recompiled.flow).ok, true);

  // Syntax error caught in script-mode flow
  const badScriptFlow = newFlow({ name: '语法错误脚本', mode: 'script', script: 'if (true { meo.log("x"); }' });
  const rep1 = validate(badScriptFlow);
  assert.equal(rep1.ok, false);
  assert.ok(rep1.errors.some((e) => e.includes('语法错误')));

  // Syntax error caught in code.script node
  const badNodeFlow = newFlow({ name: '语法错误代码块' });
  const badN = addNode(badNodeFlow, 'code.script', 260, 140, '坏代码', { code: 'const x = ;' });
  addEdge(badNodeFlow, badNodeFlow.nodes[0].id, 'out', badN.id, 'in');
  const rep2 = validate(badNodeFlow);
  assert.equal(rep2.ok, false);
  assert.ok(rep2.errors.some((e) => e.includes('语法错误')));
});
