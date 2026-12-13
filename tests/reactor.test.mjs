import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { Executor, RunRuntime } = require('../src/engine/executor');

test('Reactor: priority order, cooldown, exitExpr -> done, and held key release', async () => {
  const flow = newFlow({ name: '战斗反应器测试' });
  const start = flow.nodes[0];
  const reactor = addNode(flow, 'control.reactor', 260, 140, '自动战斗', {
    hz: 100,
    maxDuration: 5,
    exitExpr: 'hits >= 2',
    rules: [
      {
        id: 'dodge',
        name: '闪避',
        enabled: true,
        when: { kind: 'pixels', points: '10,10,#ff0000,10' },
        action: { kind: 'hold_key', key: 'shift', hold_ms: 5000 },
        cooldown_ms: 500,
        exclusive: true,
      },
      {
        id: 'attack',
        name: '普攻',
        enabled: true,
        when: { kind: 'always' },
        action: { kind: 'add_var', name: 'hits', amount: 1 },
        cooldown_ms: 0,
        exclusive: false,
      },
    ],
  });
  const setDone = addNode(flow, 'control.set_var', 540, 100, '标记完成', { name: 'out_port', value: 'done' });
  const setExit = addNode(flow, 'control.set_var', 540, 220, '标记退出', { name: 'out_port', value: 'exit' });
  addEdge(flow, start.id, 'out', reactor.id, 'in');
  addEdge(flow, reactor.id, 'done', setDone.id, 'in');
  addEdge(flow, reactor.id, 'exit', setExit.id, 'in');

  let tick = 0;
  const keyEvents = [];
  const host = {
    emit() {},
    async findWindow() { return { hwnd: 1, title: 'Game', client_x: 0, client_y: 0, client_width: 800, client_height: 600 }; },
    async windowInfo() { return { hwnd: 1, title: 'Game', client_x: 0, client_y: 0, client_width: 800, client_height: 600 }; },
    async scan() {
      tick += 1;
      // Tick 1: dodge matches (exclusive -> attack skipped, shift held down)
      // Tick 2: dodge still in cooldown -> attack fires (hits=1)
      // Tick 3: attack fires (hits=2) -> exitExpr triggers next tick
      return {
        captureId: tick,
        width: 800,
        height: 600,
        capture_ms: 1,
        results: { dodge: { matched: true } },
      };
    },
    async key(k, mode) {
      keyEvents.push(`${k}:${mode}`);
      return { ok: true };
    },
  };

  const rt = new RunRuntime({ runId: 'rx1', flow, settings: { step_delay_ms: 0 }, dryRun: false, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.out_port, 'done');
  assert.equal(rt.variables.hits, 2);
  // Shift was pressed down by hold_key and automatically released in finally block!
  assert.ok(keyEvents.includes('shift:down'));
  assert.ok(keyEvents.includes('shift:up'));
});

test('Reactor: exit action routes to exit port', async () => {
  const flow = newFlow({ name: '退出规则测试' });
  const start = flow.nodes[0];
  const reactor = addNode(flow, 'control.reactor', 260, 140, '反应器', {
    hz: 100,
    maxDuration: 5,
    rules: [
      {
        id: 'boss_dead',
        name: 'BOSS击杀',
        enabled: true,
        when: { kind: 'color_ratio', color: '#00ff00', region: '0,0,10,10' },
        action: { kind: 'exit' },
      },
    ],
  });
  const setExit = addNode(flow, 'control.set_var', 520, 200, '走退出分支', { name: 'ended_by', value: 'exit_rule' });
  addEdge(flow, start.id, 'out', reactor.id, 'in');
  addEdge(flow, reactor.id, 'exit', setExit.id, 'in');

  const host = {
    emit() {},
    async findWindow() { return { hwnd: 1, title: 'Game', client_x: 0, client_y: 0, client_width: 800, client_height: 600 }; },
    async scan() { return { captureId: 1, results: { boss_dead: { matched: true } } }; },
  };
  const rt = new RunRuntime({ runId: 'rx2', flow, settings: { step_delay_ms: 0 }, dryRun: true, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.ended_by, 'exit_rule');
});

test('vision.multi_check: any and all mode routing', async () => {
  const makeFlow = (mode) => {
    const f = newFlow({ name: `multi_${mode}` });
    const start = f.nodes[0];
    const mc = addNode(f, 'vision.multi_check', 260, 140, '多条件', {
      mode,
      checks: [
        { id: 'c1', when: { kind: 'pixels', points: '1,1,#fff,10' } },
        { id: 'c2', when: { kind: 'pixels', points: '2,2,#000,10' } },
      ],
    });
    const setYes = addNode(f, 'control.set_var', 520, 80, '命中', { name: 'hit', value: true });
    const setNo = addNode(f, 'control.set_var', 520, 200, '未命中', { name: 'hit', value: false });
    addEdge(f, start.id, 'out', mc.id, 'in');
    addEdge(f, mc.id, 'matched', setYes.id, 'in');
    addEdge(f, mc.id, 'none', setNo.id, 'in');
    return f;
  };
  const host = {
    emit() {},
    async findWindow() { return null; },
    async scan() { return { captureId: 1, results: { c1: { matched: true }, c2: { matched: false } } }; },
  };

  const fAny = makeFlow('any');
  const rtAny = new RunRuntime({ runId: 'mc1', flow: fAny, settings: { step_delay_ms: 0 }, dryRun: true, host });
  await new Executor(rtAny, host).runTop(fAny);
  assert.equal(rtAny.variables.hit, true);

  const fAll = makeFlow('all');
  const rtAll = new RunRuntime({ runId: 'mc2', flow: fAll, settings: { step_delay_ms: 0 }, dryRun: true, host });
  await new Executor(rtAll, host).runTop(fAll);
  assert.equal(rtAll.variables.hit, false);
});

test('Flow watchers: triggers handler subflow once on match', async () => {
  const handler = newFlow({ name: '弹窗处理子流程' });
  const hStart = handler.nodes[0];
  const hAdd = addNode(handler, 'control.add_var', 240, 140, '记录处理次数', { name: 'popup_handled', amount: 1 });
  addEdge(handler, hStart.id, 'out', hAdd.id, 'in');

  const main = newFlow({ name: '主流程' });
  main.watchers = [
    {
      id: 'w_popup',
      name: '断线弹窗监视',
      enabled: true,
      interval_ms: 200,
      cooldown_ms: 10000,
      when: { kind: 'pixels', points: '5,5,#ff0000,10' },
      handler_flow_id: handler.id,
      then: 'resume',
    },
  ];
  const start = main.nodes[0];
  const log1 = addNode(main, 'control.log', 260, 140, '步骤1', { message: 'step 1' });
  const log2 = addNode(main, 'control.log', 500, 140, '步骤2', { message: 'step 2' });
  addEdge(main, start.id, 'out', log1.id, 'in');
  addEdge(main, log1.id, 'then', log2.id, 'in');

  const host = {
    emit() {},
    async findWindow() { return null; },
    async loadFlow(id) { return id === handler.id ? handler : null; },
    async scan() { return { captureId: 1, results: { w_popup: { matched: true } } }; },
  };
  const rt = new RunRuntime({ runId: 'w1', flow: main, settings: { step_delay_ms: 0 }, dryRun: true, host });
  const res = await new Executor(rt, host).runTop(main);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.popup_handled, 1);
});
