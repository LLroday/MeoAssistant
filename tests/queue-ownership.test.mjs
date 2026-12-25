import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAutoTaskManager } = require('../src/backend/auto-tasks');

const step = (id = 'A', extra = {}) => ({ type: 'flow', flow_id: id, ...extra });
function fixture(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-ownership-'));
  const calls = [], actions = [], events = [];
  const runner = {
    async start(id, opts) { calls.push([id, opts.dryRun]); return { run_id: id }; },
    async waitRun() { return { status: 'success' }; },
    async stop() {},
  };
  const mgr = createAutoTaskManager({
    dataDir, runner, autoStartTick: false,
    broadcast: event => events.push(event),
    systemActionImpl: async type => { actions.push(type); return { ok: true }; },
    onCloseApp: () => actions.push('close_app'),
    notificationService: { send: async () => actions.push('external') },
    ...options,
  });
  t.after(() => { mgr.shutdown(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { mgr, dataDir, calls, actions, events, runner };
}

test('dry run previews every post action without external effects or a real chained run', async t => {
  const { mgr, calls, actions, events } = fixture(t);
  const next = mgr.create({ name: 'next', steps: [step('B')] });
  const types = ['notify', 'lock', 'sleep', 'hibernate', 'shutdown', 'close_app', 'run_auto_task'];
  const results = [];
  for (const type of types) {
    const task = mgr.create({ name: type, steps: [step()], post_action: { type, next_auto_task_id: next.id } });
    results.push(await mgr.runNow(task.id, { dryRun: true }));
  }
  await delay(350); // Regression for both delayed callbacks used by earlier versions
  assert.deepEqual(actions, []);
  assert.equal(mgr.getPendingShutdown(), null);
  assert.deepEqual(calls, types.map(() => ['A', true]));
  assert.deepEqual(results.map(r => r.post_action_preview.type), types);
  assert.ok(results.every(r => r.dry_run === true));
  assert.ok(events.some(e => e.type === 'notify' && e.preview === true));
});

test('cancel shutdown keeps the pending record on failure and only announces a confirmed cancellation', async t => {
  let mode = 'fail';
  const { mgr, events } = fixture(t, { systemActionImpl: async type => {
    if (type !== 'cancel_shutdown' || mode === 'ok') return { ok: true };
    if (mode === 'throw') throw new Error('no access');
    return { ok: false, error: 'no access' };
  } });
  const task = mgr.create({ name: 'end', steps: [step()], post_action: { type: 'shutdown' } });
  await mgr.runNow(task.id);
  const pending = mgr.getPendingShutdown();
  assert.ok(pending);
  for (mode of ['fail', 'throw']) {
    const result = await mgr.cancelSystemShutdown();
    assert.equal(result.ok, false);
    assert.match(result.error, /no access/);
    assert.equal(mgr.getPendingShutdown()?.execute_at, pending.execute_at);
    assert.equal(events.some(e => e.title === '已取消自动关机'), false);
  }
  mode = 'ok';
  assert.equal((await mgr.cancelSystemShutdown()).ok, true);
  assert.equal(mgr.getPendingShutdown(), null);
  assert.equal(events.filter(e => e.title === '已取消自动关机').length, 1);
});

test('queue admission is atomic during validation and stop cancels a pending start', async t => {
  let unblock;
  const gate = new Promise(resolve => { unblock = resolve; });
  const { mgr, calls } = fixture(t, { storage: { loadFlow: () => gate } });
  const task = mgr.create({ name: 'slow', execution_mode: 'local', steps: [step()] });
  const first = mgr.runNow(task.id);
  const second = Promise.resolve().then(() => mgr.runNow(task.id));
  const settled = Promise.allSettled([first, second]);
  await yieldTurn();
  const stopped = await mgr.stopAll();
  unblock({ name: 'test' });
  const results = await settled;
  assert.equal(stopped, 1);
  assert.equal(results[0].value?.status, 'stopped');
  assert.match(results[1].reason?.message || '', /已在运行/);
  assert.deepEqual(calls, []);
  assert.deepEqual(mgr.getActiveExecutions(), []);
});

test('stopped flow aborts parent even under continue, retries and nested tasks', async t => {
  const { mgr, actions, calls, runner } = fixture(t);
  runner.waitRun = async () => ({ status: 'stopped' });
  const sub = mgr.create({ name: 'child', steps: [step('A', { on_error: 'retry', retry_count: 2 }), step('B')] });
  const task = mgr.create({ name: 'parent', steps: [{ type: 'auto_task', auto_task_id: sub.id }, step('C')], post_action: { type: 'lock', only_on_success: false } });
  const record = await mgr.runNow(task.id);
  assert.equal(record.status, 'stopped');
  assert.equal(record.steps[1].status, 'skipped');
  assert.deepEqual(actions, []);
  assert.deepEqual(calls.map(c => c[0]), ['A']);
});

test('global hotkey cancels active steps, delay-only queues and prevents the next dispatch', async () => {
  const { startBackendServer } = require('../src/backend/server');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-stop-'));
  const service = await startBackendServer({ dataDir, port: 0, host: '127.0.0.1' });
  try {
    const { runner, storage, autoTaskManager: mgr } = service.services;
    const a = await storage.createFlow({ name: 'A', mode: 'script', script: 'for(let i=0;i<40;i++)await meo.sleep(0.05);' });
    const b = await storage.createFlow({ name: 'B', mode: 'script', script: 'meo.log("marker")' });
    const task = mgr.create({ name: 'AB', execution_mode: 'local', steps: [step(a.id), step(b.id)], post_action: { type: 'none' } });
    const run = mgr.runNow(task.id, { dryRun: true });
    for (let n = 0; n < 100 && !runner.activeRuns().length; n++) await delay(5);
    assert.equal(runner.activeRuns()[0]?.flow_id, a.id);
    assert.equal((await runner.triggerHotkeyAction('stop_all', 'Ctrl+F10')).ok, true);
    const result = await run;
    assert.equal(result.status, 'stopped');
    assert.equal(result.steps[1].run_id, '');
    assert.deepEqual(mgr.getActiveExecutions(), []);
    const delayed = mgr.create({ name: 'wait', enabled: true, trigger: { type: 'daily' }, steps: [{ type: 'delay', delay_seconds: 60 }, step(b.id)] });
    const waiting = mgr.runNow(delayed.id, { dryRun: true });
    await yieldTurn();
    assert.equal(await runner.stopAll(), true);
    assert.equal((await waiting).status, 'stopped');
    assert.ok(mgr.get(delayed.id).state.next_run_at);
  } finally {
    await service.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('concurrent foreground lookup admits one run, global stop invalidates lookups already in flight', async () => {
  const { createRunner } = require('../src/backend/runner');
  const { createStorage } = require('../src/backend/storage');
  const { createConfigStore } = require('../src/backend/config');
  const wh = require('../src/engine/winhelper');
  const call = wh.call;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-start-'));
  const storage = createStorage(dataDir);
  const runner = createRunner({ storage, configStore: createConfigStore(dataDir), broadcast() {} });
  let found;
  wh.call = async (method, opts) => {
    if (method === 'find_window') {
      found?.();
      await delay(50);
      return { hwnd: opts.title === 'alpha' ? 901 : 902, title: opts.title, client_width: 1280, client_height: 720 };
    }
    if (['set_keep_awake', 'hud_hide', 'hud_clear_overlay', 'ping', 'trim_memory'].includes(method)) return { ok: true };
    throw new Error('unexpected native request ' + method);
  };
  try {
    const flows = await Promise.all(['alpha', 'beta'].map(name => storage.createFlow({ name, window_title: name, mode: 'script', script: 'await meo.sleep(0.2);' })));
    const start = f => runner.start(f.id, { inputMode: 'foreground', executionMode: 'local' });
    for (const bad of [{ inputMode: 'forground' }, { input_mode: 'bg' }, { executionMode: 'child_seesion' }]) {
      await assert.rejects(runner.start(flows[0].id, bad), /未知输入模式|未知执行环境/);
    }
    const empty = await storage.createFlow({ name: 'missing', window_title: '=param.unknown', mode: 'script', script: 'meo.log("blocked")' });
    await assert.rejects(start(empty), /目标窗口标题/);
    const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => start(flows[i % 2])));
    const ok = results.filter(r => r.status === 'fulfilled');
    assert.equal(ok.length, 1);
    assert.match(results.find(r => r.status === 'rejected').reason.message, /前台/);
    await runner.waitRun(ok[0].value.run_id);
    const background = f => runner.start(f.id, { inputMode: 'background_msg', executionMode: 'local' });
    const pair = await Promise.all(flows.map(background));
    assert.equal(runner.activeRuns().length, 2);
    await assert.rejects(background(flows[0]), /正由任务/);
    await Promise.all(pair.map(r => runner.waitRun(r.run_id)));
    const lookup = new Promise(resolve => { found = resolve; });
    const pending = start(flows[0]);
    await lookup;
    const cancelled = assert.rejects(pending, /停止|取消/);
    assert.equal(await runner.stopAll(), true);
    await cancelled;
    assert.deepEqual(runner.activeRuns(), []);
  } finally {
    await runner.shutdown();
    wh.call = call;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('runtime and tool share weekly weekdays, checkpoints and confirmed startup', async () => {
  const { startBackendServer } = require('../src/backend/server');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-contract-'));
  let service = await startBackendServer({ dataDir, port: 0, host: '127.0.0.1' });
  try {
    const { storage, toolkit, autoTaskManager: mgr } = service.services;
    const tool = (name, args) => toolkit.runTool(name, args);
    const flow = await storage.createFlow({ name: 'sample', supports_child_session: false, mode: 'script', script: 'meo.log("OK")' });
    const created = await tool('create_auto_task', { name: 'contract', execution_mode: 'local', steps: [step(flow.id)],
      trigger: { type: 'weekly', weekdays: [2, 1], time: '10:00' }, checkpoint: { enabled: true, reset_hour: 8 } });
    assert.equal(created.ok, true);
    assert.equal(created.task.trigger.type, 'daily');
    assert.deepEqual(created.task.trigger.weekdays, [1, 2]);
    const task_id = created.task_id;
    assert.deepEqual(created.task.checkpoint, { enabled: true, reset_hour: 8 });
    const changed = await tool('update_auto_task', { task_id, checkpoint: { reset_hour: 9 } });
    assert.deepEqual(changed.task.checkpoint, { enabled: true, reset_hour: 9 });
    assert.deepEqual(mgr.importTask(mgr.exportTask(task_id)).checkpoint, changed.task.checkpoint);
    const invalid = await tool('run_auto_task', { task_id, dry_run: true, execution_mode: 'child_session' });
    assert.equal(invalid.ok, false);
    const done = await tool('run_auto_task', { task_id, dry_run: true, ignore_checkpoint: true, wait: true });
    assert.equal(done.completed, true);
    assert.equal(done.record.status, 'success');
    assert.equal(done.record.exec_id, done.exec_id);
    const started = await tool('run_auto_task', { task_id, dry_run: true });
    assert.ok(started.accepted && started.started && started.exec_id);
    for (let i = 0; i < 100 && mgr.getActiveExecutions().length; i++) await delay(5);
    assert.equal(mgr.get(task_id).history[0].exec_id, started.exec_id);
    for (const patch of [{trigger:{type:'montly'}}, {trigger:{type:'daily', weekdays:[9]}}, {steps:[{type:'floww'}]}, {checkpoint:{reset_hour:27}}]) {
      assert.equal((await tool('update_auto_task', { task_id, ...patch })).ok, false);
    }
    await service.shutdown();
    service = await startBackendServer({ dataDir, port: 0, host: '127.0.0.1' });
    assert.deepEqual(service.services.autoTaskManager.get(task_id).checkpoint, { enabled: true, reset_hour: 9 });
  } finally {
    await service.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('failed schedule writes roll back without dispatch, cancellation and disable survive reopening', async t => {
  const { createScheduler } = require('../src/backend/scheduler');
  const { dataDir, mgr, runner, calls, events } = fixture(t);
  const scheduler = createScheduler({ dataDir, runner, broadcast: e => events.push(e) });
  t.after(() => scheduler.shutdown());
  const task = mgr.create({ name: 'rollback', trigger: { type: 'daily' }, enabled: true, steps: [step()] });
  const scheduled = await scheduler.schedule({ flow_id: 'future' });
  const blocked = path.join(dataDir, 'blocked');
  fs.mkdirSync(blocked);
  const original = fs.renameSync;
  fs.renameSync = (a, b) => original(a, path.dirname(b) === dataDir ? blocked : b);
  try {
    assert.throws(() => mgr.update(task.id, { enabled: false }), /保存/);
    assert.equal(mgr.get(task.id).enabled, true);
    assert.throws(() => mgr.create({ name: 'lost' }), /保存/);
    assert.equal(mgr.list().length, 1);
    assert.throws(() => scheduler.cancel(scheduled.id), /保存/);
    await assert.rejects(scheduler.runNow(scheduled.id), /保存/);
    assert.equal(scheduler.get(scheduled.id).status, 'pending');
    assert.ok(events.some(e => e.type === 'notify' && e.level === 'error'));
    assert.deepEqual(calls, []);
  } finally { fs.renameSync = original; }
  mgr.update(task.id, { enabled: false });
  scheduler.cancel(scheduled.id);
  mgr.shutdown();
  scheduler.shutdown();
  const mgr2 = createAutoTaskManager({ dataDir, runner, autoStartTick: false });
  const other = createScheduler({ dataDir, runner });
  try {
    assert.equal(mgr2.get(task.id).enabled, false);
    assert.equal(mgr2.get(task.id).state.next_run_at, null);
    assert.equal(other.get(scheduled.id).status, 'cancelled');
  } finally { other.shutdown(); mgr2.shutdown(); }
});

test('edits change the next plan only, including step IDs, trigger and system actions', async t => {
  const { mgr, runner, calls, actions } = fixture(t);
  const task = mgr.create({ name: 'plan', steps: [step('A'), step('B')], post_action: { type: 'none' } });
  let resume, entered;
  const gate = new Promise(resolve => { resume = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  runner.waitRun = async () => { entered(); await gate; return { status: 'success' }; };
  const run = mgr.runNow(task.id, { source: 'schedule' });
  await started;
  let next;
  try {
    next = mgr.update(task.id, {
      enabled: true, trigger: { type: 'delay_once', delay_seconds: 320 },
      steps: [step('C'), step('D'), step('E')], post_action: { type: 'shutdown' },
    });
    assert.throws(() => mgr.importBatch([task], { conflict: 'overwrite' }), /停止/);
  } finally { resume(); }
  const result = await run;
  assert.equal(result.status, 'success');
  assert.deepEqual(result.steps.map(r => r.step_id), task.steps.map(s => s.id));
  assert.deepEqual(calls.map(c => c[0]), ['A', 'B']);
  assert.deepEqual(actions, []);
  const current = mgr.get(task.id);
  assert.equal(current.history[0].exec_id, result.exec_id);
  assert.equal(current.state.next_run_at, next.state.next_run_at);
  assert.ok(current.enabled && current.state.next_run_at);
  assert.equal(current.steps[2].flow_id, 'E');
  assert.equal(current.post_action.type, 'shutdown');
});

test('unconfirmed and throwing post actions do not masquerade as successful runs', async t => {
  const { mgr, events } = fixture(t, { systemActionImpl: async type => {
    if (type === 'lock') throw new Error('lock denied');
    if (type === 'sleep') return { ok: false, error: 'sleep denied' };
  } });
  for (const type of ['shutdown', 'lock', 'sleep']) {
    const task = mgr.create({ name: 'fail', steps: [step('A')], post_action: { type } });
    const result = await mgr.runNow(task.id);
    assert.equal(result.status, 'error');
    assert.match(result.error, /收尾失败/);
    assert.equal(mgr.get(task.id).history[0].status, 'error');
    assert.equal(mgr.getPendingShutdown(), null);
  }
  assert.equal(events.filter(e => e.type === 'notify' && e.level === 'error').length, 3);
  assert.deepEqual(mgr.getActiveExecutions(), []);
});

test('queued notifications settle under backpressure, cancellation and shutdown without dispatch', async t => {
  const { createNotificationService } = require('../src/backend/notifications');
  let release, calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const service = createNotificationService({ toastImpl: async () => { calls++; await gate; } });
  t.after(() => service.shutdown());
  service.saveConfig({ enabled: true, min_interval_sec: 0 });
  const first = service.send('one', '');
  const queued = Array.from({ length: 51 }, (_, i) => service.send('item', String(i)));
  assert.match((await queued[0]).error, /队列已满/);
  const { mgr } = fixture(t, { notificationService: service });
  const task = mgr.create({ name: 'notify', steps: [step()], post_action: { type: 'notify' } });
  const run = mgr.runNow(task.id);
  await yieldTurn();
  await mgr.stopAll();
  assert.equal((await run).status, 'stopped');
  service.shutdown();
  release();
  await first;
  assert.equal((await Promise.all(queued)).filter(r => r.ok).length, 0);
  assert.equal(calls, 1);
});

test('failed child admission, remote cleanup and optional notifications cannot strand run ownership', async () => {
  const { createRunner } = require('../src/backend/runner');
  const { createStorage } = require('../src/backend/storage');
  const { createConfigStore } = require('../src/backend/config');
  const wh = require('../src/engine/winhelper');
  const call = wh.call;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-final-'));
  const storage = createStorage(dir);
  let refuse = true, finished = 0;
  const childSessionManager = {
    async ping() { return { connected: true }; },
    createBridge() {
      return {
        async ping() { return { connected: true }; },
        async findWindow() { return null; },
        async releaseAll() { throw new Error('bridge unavailable'); },
      };
    },
    notifyRunStarted() { if (refuse) throw new Error('refused'); },
    notifyRunFinished() { finished++; throw new Error('session ended'); },
  };
  const runner = createRunner({
    storage, configStore: createConfigStore(dir), childSessionManager, registerHotkeys: false,
    notificationService: { getConfig() { throw new Error('config unavailable'); } },
  });
  wh.call = async method => {
    if (method === 'set_keep_awake') return { ok: true };
    throw new Error('unexpected ' + method);
  };
  try {
    const flow = await storage.createFlow({ name: 'lifecycle', mode: 'script', script: "meo.log('ok')", supports_child_session: true });
    const start = () => runner.start(flow.id, { executionMode: 'child_session' });
    await assert.rejects(start(), /refused/);
    assert.deepEqual(runner.activeRuns(), []);
    refuse = false;
    for (let i = 0; i < 2; i++) {
      const { run_id } = await start();
      const result = await runner.waitRun(run_id);
      assert.equal(result.status, 'success', result.error);
      const warnings = result.warnings.join(' ');
      assert.match(warnings, /bridge unavailable/);
      assert.match(warnings, /session ended/);
      assert.match(warnings, /config unavailable/);
    }
    assert.equal(finished, 2);
    assert.deepEqual(runner.activeRuns(), []);
  } finally {
    await runner.shutdown();
    wh.call = call;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
