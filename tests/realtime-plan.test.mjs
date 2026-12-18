import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRealtimeController } = require('../src/engine/realtime-controller');
const { StopRun } = require('../src/engine/primitives');
const { validate } = require('../src/shared/validation');
const { searchSdk } = require('../src/shared/sdk-registry');

const click = { type: 'click', x: 5, y: 6 };
const key = { type: 'hold_key', key: 'a', holdMs: 20 };
const action = (overrides = {}) => ({
  id: 'a', when: () => true, steps: [click], priority: 5, verifyAfterMs: 20,
  verifyEffect: () => true, ...overrides,
});

function harness(t) {
  let now = 1000;
  let frame = 0;
  const events = [];
  const receipts = [];
  const hud = [];
  const clock = { interval: 20, foreground: () => true };
  t.mock.method(Date, 'now', () => now);
  const sdk = {
    checkStop() {},
    sleep: async () => { now += clock.interval; },
    scan: async () => ({ results: { fg: { isForeground: clock.foreground(++frame), frame } } }),
    key: async (k, mode) => events.push([now, k, mode]),
    mouseButton: async (btn, mode) => events.push([now, btn, mode]),
    click: async () => events.push([now, 'click']),
    moveRelative: async dx => events.push([now, 'move', dx]),
    hud: async () => {},
    hudHide: async () => events.push([now, 'hide']),
    debug: { clearOverlay: async () => events.push([now, 'clear']) },
  };
  const create = config => createRealtimeController(sdk, {
    hz: 50, maxTicks: 8, autoRefocus: false, sensors: [{ id: 'fg', kind: 'cursor_state' }],
    hud: { intervalMs: 120, formatLines: state => { hud.push(state.plan); return []; } },
    ...config,
  });
  const onReceipt = receipt => receipts.push(receipt);
  return { events, receipts, hud, sdk, clock, onReceipt, create, run: config => create(config).run() };
}

test('动态多步按实际首输入取 before，末次松键后才验效，时钟不受回调耗时影响', async t => {
  const { run, events, receipts, onReceipt } = harness(t);
  const stats = await run({
    plan: { steps: ['a'] },
    rules: [action({
      steps: s => [{ type: 'wait', ms: s.tick * 20 }, key, { type: 'wait', ms: 20 }, { type: 'mouse_button', holdMs: 20 }],
      verifyEffect(before, after) {
        assert.equal(before.nowMs, 1020);
        assert.equal(before.scan.fg.frame, 2);
        assert.equal(after.nowMs, 1100);
        return true;
      },
      onReceipt,
    })],
  });
  assert.deepEqual(events.slice(0, 4), [[1020, 'a', 'down'], [1040, 'a', 'up'], [1060, 'left', 'down'], [1080, 'left', 'up']]);
  assert.deepEqual(receipts, [{
    attemptId: 1, ruleId: 'a', track: 'action', status: 'confirmed', reason: 'effect_verified',
    requestedAt: 1000, dispatchedAt: 1020, inputCompletedAt: 1080, resolvedAt: 1100, elapsedMs: 100,
  }]);
  assert.equal(stats.plan.status, 'completed');
  assert.equal(stats.maturity.totalVerifiedSamples, 1);
});

test('同轨播完立即填充，后续抢占只打断填充，独立轨仍逐帧调度', async t => {
  const { run, receipts, events, onReceipt } = harness(t);
  const stats = await run({
    plan: { steps: ['a'] },
    rules: [
      action({ steps: [key], verifyWindowMs: [20, 100], verifyEffect: (_, after) => after.nowMs === 1120, onReceipt }),
      { id: 'fill', when: s => s.tick === 2, steps: [{ ...key, key: 'b', holdMs: 500 }] },
      { id: 'urgent', priority: 10, interrupt: true, when: s => s.tick === 3, steps: [click] },
      { id: 'other', track: 'movement', when: () => true, steps: [{ type: 'move_relative', dx: 1 }] },
    ],
  });
  assert.deepEqual(events.filter(e => e[1] !== 'move').slice(0, 5),
    [[1000, 'a', 'down'], [1020, 'a', 'up'], [1020, 'b', 'down'], [1040, 'b', 'up'], [1040, 'click']]);
  assert.equal(stats.ruleHits.other, 8);
  assert.equal(stats.preemptions, 1);
  assert.deepEqual(receipts.map(r => [r.status, r.resolvedAt]), [['confirmed', 1120]]);
});

test('按住期间抢占先松键，重试采样基线独立，旧尝试不计入有效率', async t => {
  const { run, receipts, events, onReceipt } = harness(t);
  const samples = [];
  const stats = await run({
    plan: { steps: ['a'] },
    rules: [
      action({ steps: [{ ...key, holdMs: 60 }], verifyEffect: (b, a) => { samples.push([b.nowMs, a.nowMs]); return true; }, onReceipt }),
      { id: 'urgent', priority: 9, interrupt: true, when: s => s.tick === 2, steps: [click] },
    ],
  });
  assert.deepEqual(events.slice(0, 4), [[1000, 'a', 'down'], [1020, 'a', 'up'], [1020, 'click'], [1040, 'a', 'down']]);
  assert.deepEqual(receipts.map(r => [r.attemptId, r.status, r.inputCompletedAt]), [[1, 'interrupted', null], [2, 'confirmed', 1100]]);
  assert.deepEqual(samples, [[1040, 1120]]);
  assert.equal(stats.plan.failures, 1);
  assert.equal(stats.plan.lastFailure.receipt, receipts[0]);
  assert.equal(stats.ruleEfficacy.a.verifiedSamples, 1);
});

test('85ms 抖动保留单点、any 及 hold 尾帧，长停顿拒认，陈旧阈值可覆盖', async t => {
  const { clock, run, receipts, onReceipt } = harness(t);
  async function check(interval, options, expected, count) {
    clock.interval = interval;
    let calls = 0;
    await run({ maxTicks: 3, rules: [action({
      when: s => s.tick === 1, verifyEffect: () => { calls += 1; return true; }, onReceipt, ...options,
    })] });
    assert.equal(receipts.at(-1).reason, expected);
    assert.equal(calls, count);
  }
  await check(85, {}, 'effect_verified', 1);
  await check(85, { verifyWindowMs: [30, 60] }, 'effect_verified', 1);
  await check(85, { verifyWindowMs: [30, 110], verifyMode: 'hold' }, 'effect_verified', 2);
  await check(500, {}, 'stale_frame', 0);
  await check(500, { maxVerifyStaleMs: 520 }, 'effect_verified', 1);
  await check(85, { maxVerifyStaleMs: 40 }, 'stale_frame', 0);
});

test('pauseWhen 冻结超时，optional 与 skipWhen 正确跳过，when 和 HUD 可读冻结快照', async t => {
  const { run, hud } = harness(t);
  const seen = [];
  const stats = await run({
    plan: { steps: [{ ruleId: 'a', optional: true, timeoutMs: 20 }, { ruleId: 'a', skipWhen: () => true }, { ruleId: 'b', id: 'end' }],
      defaultTimeoutMs: 50, pauseWhen: s => s.tick < 6 },
    rules: [action({ when: () => false }), action({ id: 'b', when: s => { seen.push(s.plan); return true; } })],
  });
  assert.equal(hud[0].status, 'paused');
  assert.equal(hud[1].status, 'verifying');
  assert.equal(hud[1].stepId, 'end');
  assert.equal(seen[0].stepIndex, 2);
  assert.equal(seen[0].waitingMs, 0);
  assert.ok(Object.isFrozen(seen[0]));
  assert.equal(stats.plan.cycles, 1);
  assert.equal(stats.plan.failures, 0);
  assert.deepEqual(stats.ruleHits, { b: 1 });
});

test('条件超时让渡，resumeWhen 恢复，跨步骤与跨周期重置重试预算', async t => {
  const { run } = harness(t);
  const states = [];
  const stats = await run({
    maxTicks: 10, stopWhen: s => { states.push(s.plan); return false; },
    plan: { steps: ['a', 'b'], loop: true, defaultTimeoutMs: 40, maxRetries: 1,
      onFailure: (_, f) => f.reason === 'condition_timeout' ? 'pause' : 'retry', resumeWhen: s => s.tick >= 6 },
    rules: ['a', 'b'].map(id => action({ id, when: s => s.tick >= 6, verifyEffect: b => b.context.retry,
      steps: s => { s.context.retry = s.plan.retries === 1; return [click]; } })),
  });
  assert.equal(states[3].status, 'suspended');
  assert.equal(states[4].waitingMs, 0);
  assert.equal(states[5].status, 'waiting');
  assert.equal(stats.plan.cycles, 1);
  assert.equal(stats.plan.failures, 3);
  assert.equal(stats.plan.retries, 0);
  assert.ok(Object.isFrozen(stats.plan.lastFailure));
});

test('遮挡时同时释放键鼠，中断未播完输入，已播完回执仍在恢复后确认', async t => {
  const { run, clock, events, receipts, onReceipt } = harness(t);
  clock.foreground = frame => frame !== 2;
  const stats = await run({
    rules: [
      action({ when: s => s.tick === 1, steps: [{ type: 'key_down', key: 'x' }, { type: 'hold_mouse' }], onReceipt }),
      action({ id: 'b', track: 'other', when: s => s.tick === 1, onReceipt }),
    ],
  });
  assert.equal(stats.occludedTicks, 1);
  assert.deepEqual(events.slice(3, 5), [[1020, 'x', 'up'], [1020, 'left', 'up']]);
  assert.deepEqual(receipts.map(r => [r.status, r.reason, r.resolvedAt]),
    [['interrupted', 'window_occluded', 1020], ['confirmed', 'effect_verified', 1040]]);
});

test('旧规则仍以触发时刻校验，支持仅 wait 与单点、hold、any，只有终态计样本', async t => {
  const { run } = harness(t);
  const stats = await run({
    rules: ['single', 'hold', 'any'].map(id => action({
      id, track: id, when: s => s.tick === 1, steps: [{ type: 'wait', ms: 900 }],
      verifyAfterMs: 40, ...(id !== 'single' && { verifyWindowMs: [20, 100], verifyMode: id }),
      verifyEffect: (b, a) => a.nowMs - b.nowMs === 40,
    })),
  });
  assert.equal(stats.ruleEfficacy.single.effectiveHits, 1);
  assert.equal(stats.ruleEfficacy.hold.effectiveHits, 0);
  assert.equal(stats.ruleEfficacy.any.effectiveHits, 1);
  assert.equal(stats.maturity.totalVerifiedSamples, 3);
});

test('StopRun 从验效、正常回执与退出回执透传，独立清理且每次只结算一次', async t => {
  const { run, events } = harness(t);
  for (const phase of ['verify', 'receipt', 'finally', 'error']) {
    const stop = new StopRun();
    const calls = [];
    const promise = run({
      maxTicks: 2, rules: [
        action({ when: s => s.tick === 1, verifyAfterMs: phase === 'finally' || phase === 'error' ? 500 : 20,
          verifyEffect: () => { if (phase === 'verify') throw stop; return true; },
          onReceipt: async r => { calls.push(r.status); if (phase !== 'verify') throw phase === 'error' ? Error('callback') : stop; } }),
        action({ id: 'held', track: 'other', steps: [{ ...key, holdMs: 500 }], onReceipt: r => calls.push(r.status) }),
      ],
    });
    if (phase === 'error') await promise;
    else await assert.rejects(promise, err => err === stop);
    assert.deepEqual(calls, [phase === 'receipt' ? 'confirmed' : 'cancelled', 'cancelled']);
    assert.deepEqual(events.slice(-3).map(e => e.slice(1)), [['a', 'up'], ['hide'], ['clear']]);
  }
});

test('非法配置、回调与 onFailure 决策立即抛出中文错误', async t => {
  const { create, run } = harness(t);
  for (const [plan, pattern] of [
    [{ steps: [] }, /非空/], [{ steps: ['x'] }, /未定义/], [{ steps: ['a'], maxRetires: 2 }, /maxRetires/],
    [{ steps: [{ ruleId: 'a', timeoutMs: -1 }] }, /timeoutMs/], [{ steps: ['a'], defaultTimeoutMs: Infinity }, /defaultTimeoutMs/],
    [{ steps: ['a'], maxRetries: 0.1 }, /maxRetries/], [{ steps: ['a'], onFailure: 'priority' }, /onFailure/],
    [{ steps: ['a'], pauseWhen: false }, /pauseWhen/], [{ steps: [{ ruleId: 'a', skipWhen: 1 }] }, /skipWhen/],
  ]) assert.throws(() => create({ rules: [action()], plan }), pattern);
  assert.throws(() => create({ paln: {} }), /paln/);
  assert.throws(() => create({ rules: [action({ onReceipt: true })] }), /onReceipt/);
  assert.throws(() => create({ rules: [action({ verifyEffect: false })] }), /verifyEffect/);
  assert.throws(() => create({ rules: [action({ verifyWindowMs: [90, 50] })] }), /verifyWindowMs/);
  assert.throws(() => create({ rules: [action({ maxVerifyStaleMs: NaN })] }), /maxVerifyStaleMs/);
  await assert.rejects(run({ rules: [action({ verifyEffect: () => false })],
    plan: { steps: ['a'], onFailure: () => 'priority' } }), /onFailure/);
});

function lint(script) {
  return validate({
    name: 'rt', mode: 'script', target: { reference_width: 1920, reference_height: 1080 },
    nodes: [{ id: 'start', type: 'control.start', values: {} }], edges: [], script,
  }).errors;
}

test('validate_flow 按调用和属性层级检查嵌套、简写、注释与正则字面量', () => {
  const rule = `{ id: 'a', when: () => true, steps: [{ type: 'key', key: 'a' }],
    verifyEffect() { return true; }, onReceipt(r) { const o = { plna: /[{}]/ }; } }`;
  const plan = `{ steps: [{ ruleId: 'a', skipWhen: s => { return !!s.context.skip; } }],
    onFailure: (s, f) => { /* } */ const obj = { nested: {} }; return 'retry'; } }`;
  const call = (spec, item = rule) => `meo.rt.createController({ maxDurationSec: 2, ${spec}, rules: [${item}] });`;
  assert.deepEqual(lint(call('plan: ' + plan)), []);
  assert.deepEqual(lint(`const plan = ${plan}; ${call('plan')}`), []);
  assert.deepEqual(lint(`const plan = makePlan(); ${call('plan')}`), []);
  for (const [code, expected] of [
    [call('plna: ' + plan), /plan/],
    [call('plan: ' + plan.replace('onFailure', 'onFailrue')), /onFailure/],
    [call('plan: ' + plan.replace('steps', 'stepz')), /plan.steps/],
    [call('plan: ' + plan.replace('ruleId', 'ruleID')), /ruleId/],
    [call('plan: ' + plan, rule.replace('onReceipt', 'onReciept')), /onReceipt/],
    [call('plan: ' + plan, rule.replace('verifyEffect', 'verifyEfect')), /verifyEffect/],
    [call('plan: ' + plan, rule.replace('verifyEffect() { return true; },', '')), /verifyEffect/],
    [call('plan: ' + plan, rule.replace('verifyEffect() { return true; }', 'verifyEffect: 42')), /verifyEffect/],
    [call('plan: ' + plan.replace("'a'", "'bad'")), /ruleId/],
    [`const plan = { onFailure() { return 'retry'; } }; ${call('plan')}`, /plan.steps/],
    [call('plan: ' + plan) + call('plan: {}'), /plan.steps/],
  ]) assert.match(lint(code).join(' '), expected, code);
});

test('search_sdk 的示例可通过校验并离线执行，真实入口提供完整回执与排轴契约', async t => {
  const { create, sdk } = harness(t);
  const doc = searchSdk('plan onReceipt').items.find(item => item.name === 'meo.rt.createController');
  for (const name of ['plan', 'rules[].onReceipt', 'rules[].verifyWindowMs', 'rules[].verifyMode', 'rules[].maxVerifyStaleMs']) {
    assert.ok(doc.params.some(p => p.name === name));
  }
  assert.deepEqual(lint(doc.example), []);
  let showing = true;
  sdk.scan = async () => ({ results: { pointer: { showing, isForeground: true } } });
  sdk.key = async () => { showing = false; };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const report = await new AsyncFunction('meo', doc.example + '\nreturn stats;')({
    rt: { createController: create }, log() {},
  });
  assert.equal(report.plan.status, 'completed');
  assert.equal(report.maturity.totalEffectiveHits, 1);
});

test('超过 64 次重叠验证不丢回执，多轮 run 编号保持单调', async t => {
  const { create, receipts, onReceipt } = harness(t);
  const ctrl = create({ maxTicks: 150, rules: [action({ when: s => s.tick <= 70, verifyAfterMs: 1400, onReceipt })] });
  for (let i = 0; i < 2; i += 1) assert.equal((await ctrl.run()).ruleEfficacy.a.effectiveHits, 70);
  assert.deepEqual(receipts.map(r => r.attemptId), Array.from({ length: 140 }, (_, i) => i + 1));
});

test('跳过、重启、终止、默认重试上限和不设 resumeWhen 的自动恢复均有出口', async t => {
  const { run } = harness(t);
  const rules = [action({ verifyEffect: () => false }), action({ id: 'b' })];
  for (const onFailure of ['skip', 'restart', 'abort', 'retry', 'suspend']) {
    const report = await run({ rules, plan: { steps: ['a', 'b'], onFailure } });
    if (onFailure === 'skip') assert.equal(report.plan.status, 'completed');
    if (onFailure === 'restart' || onFailure === 'suspend') assert.ok(report.ruleHits.a >= 3);
    if (onFailure === 'abort' || onFailure === 'retry') {
      assert.equal(report.reason, 'plan_aborted');
      assert.equal(report.ruleHits.a, onFailure === 'abort' ? 1 : 3);
      assert.equal(report.ok, false);
    }
  }
});

test('历史帧保持各自的快照，暂停前等待时间保留，恢复后下一步可立即参与仲裁', async t => {
  const { run } = harness(t);
  const frames = [];
  const stats = await run({
    maxTicks: 9, onTick: s => frames.push(s),
    plan: { steps: ['a', { ruleId: 'b', timeoutMs: 15 }], defaultTimeoutMs: 45,
      pauseWhen: s => s.tick >= 3 && s.tick <= 6 },
    rules: [action({ when: s => s.tick >= 7 }), action({ id: 'b' })],
  });
  assert.equal(stats.plan.status, 'completed');
  assert.equal(frames[1].plan.waitingMs, 20);
  assert.equal(frames[3].plan.status, 'paused');
  assert.equal(frames[5].plan.waitingMs, 20);
  assert.equal(frames[6].plan.ruleId, 'a');
  assert.equal(frames[7].plan.ruleId, 'b');
  assert.equal(frames[8].plan.status, 'completed');
  assert.throws(() => { frames[0].plan = {}; }, TypeError);
});

test('长停顿即使落在宽验证窗内也拒绝陈旧帧，正常长延迟按相邻帧间隔判断', async t => {
  const { run, receipts, onReceipt, clock } = harness(t);
  const rules = [action({ when: s => s.tick === 1, verifyWindowMs: [300, 900], onReceipt })];
  clock.interval = 400;
  await run({ maxTicks: 2, rules });
  clock.interval = 85;
  await run({ maxTicks: 5, rules });
  assert.deepEqual(receipts.map(r => r.reason), ['stale_frame', 'effect_verified']);
});

test('前置等待中断保持 dispatchedAt 为空，微步移动取实际首次非零位移时刻', async t => {
  const { run, receipts, onReceipt } = harness(t);
  await run({ rules: [
    action({ when: s => s.tick === 1, steps: [{ type: 'wait', ms: 80 }, key], onReceipt }),
    { id: 'urgent', priority: 10, interrupt: true, when: s => s.tick === 2, steps: [click] },
    action({ id: 'move', track: 'camera', when: s => s.tick === 1, onReceipt,
      steps: [{ type: 'move_relative', steps: 3, durationMs: 60, dx: 1 }] }),
  ] });
  assert.deepEqual(receipts.map(r => [r.status, r.dispatchedAt, r.inputCompletedAt]),
    [['interrupted', null, null], ['confirmed', 1040, 1040]]);
});

test('静态和动态序列都要在首个输入之前完整检查，失败策略异常仍送达回执', async t => {
  const { create, run, onReceipt, events, receipts } = harness(t);
  assert.throws(() => create({ rules: [action({ onReceipt, steps: [key, { type: 'fn', run: 42 }] })] }), /run 必须是函数/);
  await assert.rejects(run({ rules: [action({ onReceipt, steps: () => [key, { ...key, holdMss: 40 }] })] }), /holdMss/);
  assert.deepEqual(events.map(e => e[1]), ['hide', 'clear']);
  assert.equal(receipts[0].dispatchedAt, null);
  assert.equal(receipts[0].status, 'cancelled');
  await assert.rejects(run({ plan: { steps: ['a'], onFailure: () => 'priority' },
    rules: [action({ onReceipt, verifyEffect: () => false })] }), /onFailure/);
  assert.equal(receipts[1].status, 'timeout');
});

test('异步 onTick 先更新当帧 context，暂停、恢复、验效和退出按同一帧判断', async t => {
  const { run, receipts, onReceipt } = harness(t);
  const samples = [];
  const resumed = [];
  const stats = await run({
    async onTick(s) {
      assert.equal(s.plan.ruleId, 'a');
      await Promise.resolve();
      s.context.frame = s.scan.fg.frame;
    },
    plan: {
      steps: ['a'], pauseWhen: s => s.context.frame === 1, onFailure: 'pause',
      resumeWhen: s => { resumed.push(s.context.frame); return s.context.frame === 5; },
    },
    rules: [action({ onReceipt, verifyEffect(before, after) {
      samples.push([before.context.frame, after.scan.fg.frame, after.context.frame]);
      return after.context.frame === 6;
    } })],
    stopWhen: s => s.plan.status === 'completed' && 'verified',
  });
  assert.deepEqual(samples, [[2, 3, 3], [5, 6, 6]]);
  assert.deepEqual(resumed, [4, 5]);
  assert.deepEqual(receipts.map(r => r.status), ['timeout', 'confirmed']);
  assert.equal(stats.reason, 'verified');
  assert.equal(stats.ticks, 6);
});

test('末尾 wait 保留轨道，松键即开始验效，高优抢占后仍可确认', async t => {
  const { run, events, receipts, onReceipt } = harness(t);
  const stats = await run({
    plan: { steps: ['a'] },
    rules: [
      action({ steps: [key, { type: 'wait', ms: 300 }], verifyAfterMs: 60, onReceipt }),
      { id: 'fill', when: s => s.tick === 2, steps: [click] },
      { id: 'urgent', priority: 10, interrupt: true, when: s => s.tick === 3, steps: [click] },
    ],
  });
  assert.deepEqual(events.slice(0, 3), [[1000, 'a', 'down'], [1020, 'a', 'up'], [1040, 'click']]);
  assert.deepEqual(stats.ruleHits, { a: 1, urgent: 1 });
  assert.equal(stats.preemptions, 1);
  assert.equal(stats.plan.failures, 0);
  assert.deepEqual(receipts.map(r => [r.status, r.inputCompletedAt, r.resolvedAt]), [['confirmed', 1020, 1080]]);
});

test('后摇 wait 遮挡仅清理轨道，恢复后可继续验效', async t => {
  const { run, clock, receipts, onReceipt } = harness(t);
  clock.foreground = frame => frame !== 3;
  const stats = await run({ rules: [action({
    when: s => s.tick === 1, steps: [key, { type: 'wait', ms: 300 }], verifyAfterMs: 40, onReceipt,
  })] });
  assert.equal(stats.occludedTicks, 1);
  assert.deepEqual(receipts.map(r => [r.status, r.inputCompletedAt, r.resolvedAt]), [['confirmed', 1020, 1060]]);
});

test('中段 wait 被抢占仍属派发中断，不派发剩余输入也不采信效果', async t => {
  const { run, receipts, events, onReceipt } = harness(t);
  await run({ rules: [
    action({ when: s => s.tick === 1, steps: [key, { type: 'wait', ms: 80 }, { type: 'mouse_button' }],
      onReceipt, verifyEffect: () => assert.fail('未播完不能验效') }),
    { id: 'urgent', priority: 10, interrupt: true, when: s => s.tick === 3, steps: [click] },
  ] });
  assert.deepEqual(receipts.map(r => [r.status, r.inputCompletedAt, r.resolvedAt]), [['interrupted', null, 1040]]);
  assert.equal(events.some(e => e[1] === 'left'), false);
});

test('optional 等到超时再跳过，skipWhen 同帧继续选择下一步', async t => {
  const { run, events } = harness(t);
  const waits = [];
  const stats = await run({
    plan: { steps: [{ ruleId: 'a', optional: true, timeoutMs: 60 }, { ruleId: 'a', skipWhen: () => true }, 'b'] },
    rules: [action({ when: s => { waits.push(s.plan.waitingMs); return false; } }), action({ id: 'b' })],
  });
  assert.deepEqual(waits, [0, 20, 40]);
  assert.deepEqual(events[0], [1060, 'click']);
  assert.equal(stats.plan.failures, 0);
  assert.equal(stats.plan.status, 'completed');
});

test('optional 等待期间可转为就绪，重试耗尽才让下一步执行', async t => {
  const { run, receipts, onReceipt } = harness(t);
  const stats = await run({
    plan: { steps: [{ ruleId: 'a', optional: true, timeoutMs: 80, maxRetries: 1 }, 'b'] },
    rules: [action({ when: s => s.tick >= 3, verifyEffect: () => false, onReceipt }), action({ id: 'b', onReceipt })],
  });
  assert.deepEqual(receipts.map(r => [r.ruleId, r.status, r.requestedAt]),
    [['a', 'timeout', 1040], ['a', 'timeout', 1060], ['b', 'confirmed', 1080]]);
  assert.equal(stats.plan.status, 'completed');
});

test('跨轨抢占不比较外轨优先级，仍尊重同轨优先级与不可打断标记', async t => {
  const { run, events } = harness(t);
  async function check(interruptTracks, track, interruptible, expected) {
    events.length = 0;
    const secondTick = Date.now() + 20;
    const stats = await run({ maxTicks: 2, rules: [
      { id: 'busy', track, priority: 100, interruptible, when: s => s.tick === 1, steps: [{ ...key, holdMs: 500 }] },
      { id: 'urgent', priority: 10, interrupt: true, interruptTracks, when: s => s.tick === 2, steps: [click] },
    ] });
    assert.equal(stats.preemptions, expected);
    assert.equal(stats.ruleHits.urgent ?? 0, expected);
    if (expected) assert.deepEqual(events.slice(1, 3), [[secondTick, 'a', 'up'], [secondTick, 'click']]);
  }
  await check('all', 'movement', true, 1);
  await check(['movement'], 'movement', true, 1);
  await check('all', 'action', true, 0);
  await check('all', 'movement', false, 0);
});

test('fn 在执行前记录首派发时间和基线，前置 wait 不计入派发', async t => {
  const { run, receipts, onReceipt } = harness(t);
  await run({ rules: [action({
    when: s => s.tick === 1, onReceipt,
    steps: [{ type: 'wait', ms: 40 }, { type: 'fn', run: s => { s.context.ran = true; } }],
    verifyEffect: (before, after) => before.nowMs === 1040 && !before.context.ran && after.context.ran,
  })] });
  assert.deepEqual(receipts.map(r => [r.status, r.dispatchedAt, r.inputCompletedAt]), [['confirmed', 1040, 1040]]);
});

test('实时静态校验不直接加载引擎模块，语法错误交给脚本校验器', () => {
  const path = require.resolve('../src/shared/realtime-lint');
  const { lintRealtimeCalls } = require(path);
  assert.equal(require.cache[path].children.some(child => child.filename.replaceAll('\\', '/').includes('/src/engine/')), false);
  assert.doesNotThrow(() => lintRealtimeCalls('meo.rt.createController({', () => assert.fail()));
});
