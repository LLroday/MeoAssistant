import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { effectiveOptions, effectiveParams, reclassifyFlowConfig } = require('../src/shared/options');
const { validate } = require('../src/shared/validation');
const { compileBuilderDsl, flowToBuilderDsl } = require('../src/shared/dsl');
const { Executor, RunRuntime } = require('../src/engine/executor');

function makeHost(subflows = {}, windowLog = []) {
  return {
    emit() {},
    async findWindow(title) {
      windowLog.push(title);
      return null;
    },
    async loadFlow(id) { return subflows[id] || null; },
  };
}

test('Params: =param.xxx, {param.xxx}, var.param, dynamic target.window_title & subflow splitOverrides', async () => {
  const child = newFlow({ name: '通用生产子流' });
  child.options = [{ key: 'mode', label: '模式', type: 'select', default: 'fast', choices: [{ value: 'fast', label: '快' }, { value: 'safe', label: '稳' }] }];
  child.params = [
    { key: 'item_keywords', label: '物品优先级', type: 'string', default: '木板' },
    { key: 'produce_x', label: '按钮X', type: 'number', default: 1554 },
  ];
  const cStart = child.nodes[0];
  const cReadParam = addNode(child, 'var.param', 100, 100, '读物品', { key: 'item_keywords' });
  const cSetItem = addNode(child, 'control.set_var', 300, 100, '写物品', { name: 'sub_item' });
  const cFmt = addNode(child, 'string.format', 300, 260, '格式化', { template: '{opt.mode}:{param.produce_x}' });
  const cSetCoord = addNode(child, 'control.set_var', 520, 100, '写坐标', { name: 'sub_summary' });
  addEdge(child, cStart.id, 'out', cSetItem.id, 'in');
  addEdge(child, cReadParam.id, 'value', cSetItem.id, 'value');
  addEdge(child, cSetItem.id, 'then', cSetCoord.id, 'in');
  addEdge(child, cFmt.id, 'text', cSetCoord.id, 'value');

  const parent = newFlow({ name: '主任务流', window_title: '=opt.env == "cloud" ? param.cloud_win : param.local_win' });
  parent.options = [
    { key: 'env', label: '运行端', type: 'select', default: 'cloud', choices: [{ value: 'cloud', label: '云游戏' }, { value: 'local', label: '本地端' }] },
  ];
  parent.params = [
    { key: 'cloud_win', label: '云游戏窗口', type: 'string', default: '云·蓝色星原' },
    { key: 'local_win', label: '本地窗口', type: 'string', default: '蓝色星原' },
    { key: 'item_6', label: 'NO.6 物品', type: 'string', default: '铁锭|铁矿' },
  ];
  const pStart = parent.nodes[0];
  const sub = addNode(parent, 'control.subflow', 300, 100, '调用子流', {
    flowId: child.id,
    options: {
      mode: 'safe',
      item_keywords: '=param.item_6',
      produce_x: 1600,
    },
  });
  const end = addNode(parent, 'control.end', 560, 100, '结束', { status: 'success' });
  addEdge(parent, pStart.id, 'out', sub.id, 'in');
  addEdge(parent, sub.id, 'success', end.id, 'in');

  const vParent = validate(parent, { flowExists: (id) => id === child.id });
  assert.equal(vParent.ok, true, `Validation errors: ${vParent.errors.join('; ')}`);
  assert.equal(vParent.warnings.length, 0, `Unexpected warnings: ${vParent.warnings.join('; ')}`);

  const winLog = [];
  const host = makeHost({ [child.id]: child }, winLog);
  const rt = new RunRuntime({
    runId: 'p1',
    flow: parent,
    settings: { step_delay_ms: 0 },
    dryRun: true,
    host,
    options: { env: 'local' },
    params: { local_win: '蓝色星原PC' },
  });
  const res = await new Executor(rt, host).runTop(parent);
  assert.equal(res.status, 'success');
  assert.equal(winLog[0], '蓝色星原PC');
  assert.equal(rt.variables.sub_item, '铁锭|铁矿');
  assert.equal(rt.variables.sub_summary, 'safe:1600');
});

test('Params: MeoScript accesses meo.opt & meo.param separately and DSL round-trips b.param', async () => {
  const dsl = `
    b.meta({ name: "DSL参数测试", window_title: "=param.win" });
    b.option("runs", { label: "运行次数", type: "number", default: 3 });
    b.param("win", { label: "窗口名", type: "string", default: "TestGame" });
    b.paramPreset("慢网络", { win: "CloudGame" });
    const log = b.node("control.log", "日志", { message: "{opt.runs}-{param.win}" });
    b.connect(b.start, "out", log, "in");
  `;
  const compiled = compileBuilderDsl(dsl);
  assert.equal(compiled.ok, true, compiled.error);
  assert.equal(compiled.flow.options.length, 1);
  assert.equal(compiled.flow.params.length, 1);
  assert.equal(compiled.flow.param_presets.length, 1);

  const exported = flowToBuilderDsl(compiled.flow);
  assert.ok(exported.includes('b.param("win"'));
  assert.ok(exported.includes('b.paramPreset("慢网络"'));

  const scriptFlow = newFlow({
    name: '脚本参数测试',
    mode: 'script',
    options: [{ key: 'runs', label: '次数', type: 'number', default: 5 }],
    params: [{ key: 'keyword', label: '关键词', type: 'string', default: '开始旅程' }],
    script: `
      meo.setVar("out", meo.opt.runs + ":" + meo.param.keyword);
      meo.setVar("keysOpt", Object.keys(meo.opt).join(","));
      meo.setVar("keysParam", Object.keys(meo.param).join(","));
    `,
  });
  const host = makeHost();
  const rt = new RunRuntime({ runId: 's1', flow: scriptFlow, settings: {}, dryRun: true, host, options: { runs: 7 }, params: { keyword: '确认' } });
  const res = await new Executor(rt, host).runTop(scriptFlow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.out, '7:确认');
  assert.equal(rt.variables.keysOpt, 'runs');
  assert.equal(rt.variables.keysParam, 'keyword');
});

test('Params: reclassifyFlowConfig moves item and rewrites references cleanly with 0 warnings', () => {
  const flow = newFlow({ name: '迁移测试', window_title: '=opt.win_title' });
  flow.options = [
    { key: 'win_title', label: '窗口标题', type: 'string', default: 'Game' },
    { key: 'win_title_extra', label: '扩展标题', type: 'string', default: 'Game2' },
  ];
  flow.option_values = { win_title: 'MyGame' };
  const readOpt = addNode(flow, 'var.option', 100, 100, '读窗口', { key: 'win_title' });
  const log = addNode(flow, 'control.log', 300, 100, '日志', { message: '{opt.win_title} / {opt.win_title_extra}' });
  addEdge(flow, flow.nodes[0].id, 'out', log.id, 'in');

  const r = reclassifyFlowConfig(flow, 'win_title', 'param');
  assert.equal(r.ok, true);
  assert.equal(flow.options.length, 1);
  assert.equal(flow.params.length, 1);
  assert.equal(flow.param_values.win_title, 'MyGame');
  assert.equal(flow.option_values.win_title, undefined);
  assert.equal(flow.target.window_title, '=param.win_title');
  assert.equal(readOpt.type, 'var.param');
  assert.equal(log.values.message, '{param.win_title} / {opt.win_title_extra}');

  const v = validate(flow);
  assert.equal(v.ok, true);
  assert.equal(v.warnings.filter((w) => /opt\.|param\./.test(w)).length, 0);
  assert.equal(effectiveParams(flow).win_title, 'MyGame');
  assert.equal(effectiveOptions(flow).win_title_extra, 'Game2');
});

test('Params: migrated 云蓝色星原 & Switching Heroes flows validate with 0 errors and support child_session', (t) => {
  const targets = ['flow_ap_main_harvest.json', 'flow_2a0b05bdc0.json', 'flow_45aa5bbeec.json'];
  if (targets.some((name) => !fs.existsSync(path.resolve(process.cwd(), 'data/flows', name)))) {
    return t.skip('Local flow fixtures not present');
  }
  for (const name of targets) {
    const fp = path.resolve(process.cwd(), 'data/flows', name);
    assert.ok(fs.existsSync(fp), `${name} must exist`);
    const flow = JSON.parse(fs.readFileSync(fp, 'utf8'));
    assert.equal(flow.supports_child_session, true, `${name} must declare supports_child_session=true`);
    const val = validate(flow);
    assert.equal(val.ok, true, `${name}: ${val.errors.join('; ')}`);
    assert.equal(val.warnings.filter((w) => /opt\.|param\./.test(w)).length, 0, `${name} opt/param warnings`);
  }
});
