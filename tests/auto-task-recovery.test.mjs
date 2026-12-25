import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const require = createRequire(import.meta.url);
const { createAutoTaskManager } = require('../src/backend/auto-tasks');
const { registerAutoTaskRoutes } = require('../src/backend/routes/auto-tasks');

function setup(t, extra = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-at-recovery-'));
  let now = new Date(2026, 5, 1, 10).getTime();
  const calls = [], effects = [];
  const flow = { id: 'flow', name: 'Sample', target: { window_title: 'Window' },
    options: [{ key: 'count', type: 'number', default: 3 }], params: [{ key: 'n', type: 'number', default: 2 }] };
  const runner = {
    async start(id, opts) { calls.push({ id, opts }); return { run_id: 'r' + calls.length }; },
    async waitRun(id) { return { status: id === 'r4' ? 'failed' : 'success' }; },
    async stop() { return true; },
  };
  const options = {
    dataDir, runner, nowFn: () => now, autoStartTick: false,
    systemActionImpl: async type => { effects.push(type); return { ok: true }; },
    storage: { async loadFlow() { return flow; } },
  };
  let mgr = createAutoTaskManager(options);
  const task = mgr.create({ name: 'Five', checkpoint: { enabled: true, reset_hour: 4 },
    steps: [{ type: 'flow', flow_id: flow.id, repeat_count: 5, on_error: 'stop', id: 's' }],
    post_action: { type: 'lock', only_on_success: true }, ...extra });
  t.after(() => {
    mgr.shutdown();
    fs.rmSync(dataDir, { force: true, recursive: true });
  });
  return {
    calls, effects, task, flow, runner, options, file: path.join(dataDir, 'auto-tasks.json'),
    nextDay: () => { now += 86400000; }, reopen() { mgr.shutdown(); mgr = createAutoTaskManager(options); },
    get mgr() { return mgr; },
    run: (o = {}) => mgr.runNow(task.id, o),
    preview: () => mgr.launch(task.id, { plan_only: true }),
  };
}

for (const action of ['retry', 'skip']) {
  test('Resume repeated step after restart with explicit ' + action + ' of the fourth occurrence', async t => {
    const fx = setup(t);
    const first = await fx.run();
    assert.equal(first.status, 'error');
    assert.deepEqual(first.steps[0].attempts.map(a => a.run_id), ['r1', 'r2', 'r3', 'r4']);
    fx.reopen();
    const before = fs.readFileSync(fx.file, 'utf8');
    const plan = await fx.preview();
    assert.deepEqual(plan.items.map(i => i.status), ['success', 'success', 'success', 'error', 'pending']);
    assert.equal(plan.can_resume, true);
    assert.equal(fs.readFileSync(fx.file, 'utf8'), before);
    const id = plan.items[3].item_id;
    const args = { resume_plan_id: plan.plan_id, decisions: [{ item_id: id, action }] };
    await assert.rejects(fx.run(), /核实/);
    await assert.rejects(fx.run({ resume_plan_id: plan.plan_id }), /核实/);
    await assert.rejects(fx.run({ ...args, decisions: [{ item_id: plan.items[0].item_id, action }] }), /核实/);
    assert.equal(fx.calls.length, 4);
    const result = await fx.mgr.launch(fx.task.id, { ...args, wait: true });
    assert.equal(result.status, 'success');
    assert.equal(result.record.resume_of, first.exec_id);
    assert.equal(fx.calls.length, action === 'retry' ? 6 : 5);
    assert.equal(result.record.steps[0].attempts[0].repeat_index, 4);
    assert.deepEqual(fx.effects, []);
    fx.reopen();
    assert.deepEqual(fx.mgr.get(fx.task.id).cycle_progress.completed_step_ids, ['s']);
    assert.equal(fx.mgr.get(fx.task.id).history[1].steps[0].attempts.length, 4);
    assert.equal((await fx.preview()).items[3].attempts.length, 2);
    await assert.rejects(fx.run(args), /变更/);
  });
}

test('No automatic retry or post action after lost reply, active work, stop or pending acceptance', async t => {
  const fx = setup(t, { steps: [{ id: 's', flow_id: 'flow', repeat_count: 3, on_error: 'retry', retry_count: 2 }],
    post_action: { type: 'shutdown' } });
  fx.runner.waitRun = async () => { throw new Error('reply lost'); };
  await fx.run();
  assert.equal(fx.calls.length, 1);
  assert.deepEqual(fx.effects, []);
  fx.runner.getRun = () => ({ status: 'running' });
  assert.equal((await fx.preview()).can_resume, false);
  fx.runner.getRun = () => null;
  fx.reopen();
  const plan = await fx.preview();
  assert.equal(plan.items[0].status, 'unknown');
  await assert.rejects(fx.run({ ignore_checkpoint: true }), /核实/);
  assert.equal(plan.items[0].run_id, 'r1');
  assert.equal(plan.items[0].attempts[0].dispatch, 'accepted');
  fx.runner.waitRun = async () => ({ status: 'stopped' });
  const retry = p => fx.run({ resume_plan_id: p.plan_id, decisions: [{ item_id: p.items[0].item_id, action: 'retry' }] });
  assert.equal((await retry(plan)).status, 'stopped');
  await assert.rejects(fx.run(), /核实/);
  fx.runner.waitRun = async () => ({ status: 'success', acceptance: { status: 'pending' } });
  assert.equal((await retry(await fx.preview())).status, 'error');
  const pending = await fx.preview();
  await assert.rejects(retry(pending), /验收/);
  await assert.rejects(fx.run({ resume_plan_id: pending.plan_id, decisions: [{ item_id: pending.items[0].item_id, action: 'skip' }] }), /验收/);
  assert.equal(fx.calls.length, 3);
  fx.runner.getRunAcceptance = () => ({ status: 'passed' });
  const verified = await fx.preview();
  assert.equal(verified.items[0].status, 'success');
  fx.runner.waitRun = async () => ({ status: 'success', acceptance: { status: 'passed' } });
  assert.equal((await fx.run({ resume_plan_id: verified.plan_id })).status, 'success');
  assert.equal(fx.calls.length, 5);
  assert.deepEqual(fx.effects, []);
});

test('Changed target, changed options, reset and cycle rollover invalidate a prior plan before dispatch', async t => {
  const fx = setup(t);
  await fx.run();
  const plan = await fx.preview();
  const args = { resume_plan_id: plan.plan_id, decisions: [{ item_id: plan.items[3].item_id, action: 'retry' }] };
  fx.flow.target.window_title = 'Other';
  assert.equal((await fx.preview()).stale, true);
  await assert.rejects(fx.run(args), /变更/);
  fx.flow.target.window_title = 'Window';
  fx.mgr.update(fx.task.id, { steps: [{ ...fx.task.steps[0], options: { count: 2 } }] });
  assert.equal((await fx.preview()).can_resume, false);
  await assert.rejects(fx.run(args), /变更/);
  fx.mgr.update(fx.task.id, { steps: fx.task.steps });
  fx.nextDay();
  await assert.rejects(fx.run(args), /变更/);
  fx.mgr.resetCheckpoint(fx.task.id);
  await assert.rejects(fx.run(args), /变更/);
  assert.equal(fx.calls.length, 4);
});

test('Read-only preview expands nested tasks, modes, parameters and limits with zero run side effects', async t => {
  const fx = setup(t);
  const child = fx.mgr.create({ name: 'Child', steps: [{ id: 'a', flow_id: 'flow', execution_mode: 'child_session',
    options: { count: 8 }, on_error: 'retry', retry_count: 2 }] });
  fx.mgr.update(fx.task.id, { steps: [{ id: 'b', type: 'auto_task', auto_task_id: child.id }, { type: 'delay', delay_seconds: 600 }] });
  const before = fs.readFileSync(fx.file, 'utf8');
  const plan = await fx.preview();
  assert.equal(plan.plan_only, true);
  assert.equal(plan.items[0].children[0].execution_mode, 'child_session');
  assert.equal(plan.items[0].children[0].target, 'Window');
  assert.equal(plan.items[0].children[0].max_attempts, 3);
  assert.equal(plan.items[0].children[0].options.count, 8);
  assert.equal(plan.items[0].children[0].params.n, 2);
  assert.equal(plan.items[1].delay_seconds, 600);
  assert.equal(plan.post_action.type, 'lock');
  assert.equal(fs.readFileSync(fx.file, 'utf8'), before);
  await assert.rejects(fx.run(), /子会话/);
  assert.deepEqual(fx.calls, []);
  assert.deepEqual(fx.effects, []);
});

test('Malformed REST bodies or ambiguous simulation flags never become real launches', async t => {
  const fx = setup(t, { steps: [{ flow_id: 'flow' }] });
  let route;
  const url = '/api/auto-tasks/' + fx.task.id + '/run';
  registerAutoTaskRoutes({ add(method, pattern, handler) {
    if (method === 'POST' && pattern instanceof RegExp && pattern.test(url)) route = handler;
  } });
  for (const body of [null, [], false, {dryrun: true}, {dry_run: 'true'}, {plan_only: 1},
      { dry_run: true, dryRun: false }, { plan_only: true, ignore_checkpoint: true }, { decisions: [] }, 'malformed']) {
    let status;
    const res = { writeHead(code) { status = code; }, end() {} };
    await route({ res, services: { autoTaskManager: fx.mgr }, body: async () => {
      if (body === 'malformed') throw new Error('JSON');
      return body;
    } }, [url, fx.task.id]);
    assert.equal(status, 400, JSON.stringify(body));
  }
  assert.deepEqual(fx.calls, []);
  await fx.mgr.launch(fx.task.id, { dry_run: true, wait: true });
  assert.equal(fx.calls[0].opts.dryRun, true);
  assert.equal(fx.mgr.get(fx.task.id).state.execution_progress, null);
  assert.deepEqual(fx.effects, []);
});
