import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  FORMAT_SINGLE,
  SCHEMA_VERSION,
  normalizeStep,
  computeNextRunAt,
  createAutoTaskManager,
} = require('../src/backend/auto-tasks');
const { startBackendServer } = require('../src/backend/server');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meo-autotasks-'));
}

function makeMockRunner(behaviorMap = {}) {
  const calls = [];
  let seq = 0;
  const runOutcomes = new Map();
  return {
    calls,
    async start(flowId, opts = {}) {
      const runId = `mock_run_${++seq}`;
      const callIdx = calls.filter((c) => c.flowId === flowId).length;
      calls.push({ runId, flowId, opts });
      const handler = behaviorMap[flowId];
      const result = typeof handler === 'function'
        ? await handler({ runId, flowId, opts, callIdx })
        : (handler || { status: 'success', error: null });
      runOutcomes.set(runId, { run_id: runId, flow_id: flowId, status: result.status || 'success', error: result.error || null });
      return { run_id: runId, flow_id: flowId, status: 'running' };
    },
    async waitRun(runId) {
      return runOutcomes.get(runId) || { run_id: runId, status: 'success', error: null };
    },
    async stop() { return true; },
  };
}

test('computeNextRunAt covers all trigger modes accurately', () => {
  const base = new Date(2026, 5, 10, 10, 0, 0, 0).getTime(); // Wed 2026-06-10 10:00:00 (day=3)

  assert.equal(computeNextRunAt({ enabled: true, trigger: { type: 'manual' } }, base), null);
  assert.equal(computeNextRunAt({ enabled: false, trigger: { type: 'interval', interval_minutes: 30 } }, base), null);

  // on_startup & after_startup
  assert.ok(computeNextRunAt({ enabled: true, trigger: { type: 'on_startup' } }, base, { isBoot: true }) > base);
  assert.equal(computeNextRunAt({ enabled: true, trigger: { type: 'on_startup' } }, base, { isBoot: false }), null);
  assert.equal(
    computeNextRunAt({ enabled: true, trigger: { type: 'after_startup', delay_minutes: 5 } }, base, { appStartedAt: base, isBoot: true }),
    base + 5 * 60_000,
  );

  // delay_once & interval with max_runs
  assert.equal(
    computeNextRunAt({ enabled: true, trigger: { type: 'delay_once', delay_minutes: 15 } }, base),
    base + 15 * 60_000,
  );
  assert.equal(
    computeNextRunAt({ enabled: true, trigger: { type: 'interval', interval_minutes: 30, max_runs: 2 }, state: { run_count: 1 } }, base),
    base + 30 * 60_000,
  );
  assert.equal(
    computeNextRunAt({ enabled: true, trigger: { type: 'interval', interval_minutes: 30, max_runs: 2 }, state: { run_count: 2 } }, base),
    null,
  );

  // daily: later today vs next allowed weekday
  const laterToday = computeNextRunAt({
    enabled: true,
    trigger: { type: 'daily', time: '14:30', weekdays: [3] },
  }, base);
  assert.equal(laterToday, new Date(2026, 5, 10, 14, 30, 0, 0).getTime());

  const nextFriday = computeNextRunAt({
    enabled: true,
    trigger: { type: 'daily', time: '09:00', weekdays: [5] },
  }, base);
  assert.equal(nextFriday, new Date(2026, 5, 12, 9, 0, 0, 0).getTime());

  // once_at future vs past
  const futureIso = new Date(base + 3600_000).toISOString();
  assert.equal(computeNextRunAt({ enabled: true, trigger: { type: 'once_at', run_at_iso: futureIso } }, base), base + 3600_000);
  const pastIso = new Date(base - 60_000).toISOString();
  assert.equal(computeNextRunAt({ enabled: true, trigger: { type: 'once_at', run_at_iso: pastIso } }, base), null);

  // Flow steps default to independent options enabled (with flow defaults until modified)
  assert.equal(normalizeStep({ type: 'flow', flow_id: 'f1' }).use_custom_options, true);
  assert.equal(normalizeStep({ type: 'flow', flow_id: 'f1', use_custom_options: false }).use_custom_options, false);
});

test('AutoTaskManager CRUD, parent cycle guard, and .meoauto.json export/import', () => {
  const dir = makeTmpDir();
  const mgr = createAutoTaskManager({ dataDir: dir, runner: makeMockRunner(), autoStartTick: false });
  try {
    const parent = mgr.create({ name: '每日主队列', kind: 'main', trigger: { type: 'daily', time: '06:00' }, enabled: true });
    const child = mgr.create({ name: '子巡检', kind: 'sub', parent_id: parent.id });
    assert.equal(child.parent_id, parent.id);
    assert.ok(parent.state.next_run_at > Date.now());

    // Prevent circular parent assignment
    const updatedParent = mgr.update(parent.id, { parent_id: child.id });
    assert.equal(updatedParent.parent_id, '');

    // Duplicate & export/import
    const dup = mgr.duplicate(parent.id, '主队列备份');
    assert.equal(dup.name, '主队列备份');
    assert.equal(dup.enabled, false);

    const exported = mgr.exportTask(parent.id);
    assert.equal(exported.format, FORMAT_SINGLE);
    assert.equal(exported.version, SCHEMA_VERSION);
    assert.equal(exported.task.name, '每日主队列');
    assert.equal(exported.child_tasks.length, 1);

    const imported = mgr.importTask(exported);
    assert.notEqual(imported.id, parent.id);
    assert.equal(imported.name, '每日主队列');
    assert.equal(mgr.list().length, 5);
    const importedChild = mgr.list().find((t) => t.parent_id === imported.id);
    assert.ok(importedChild && importedChild.name === '子巡检');

    assert.equal(mgr.remove(parent.id), true);
    assert.equal(mgr.get(child.id).parent_id, '');
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Queue execution runs steps in order, passes custom flow options, handles retry/stop, and nests sub auto tasks with cycle protection', async () => {
  const dir = makeTmpDir();
  const runner = makeMockRunner({
    flow_a: () => ({ status: 'success' }),
    flow_flaky: ({ callIdx }) => (callIdx === 0 ? { status: 'error', error: '临时超时' } : { status: 'success' }),
    flow_sub: () => ({ status: 'success' }),
    flow_fail: () => ({ status: 'error', error: '致命错误' }),
  });

  const sysActions = [];
  const notifCalls = [];
  const mgr = createAutoTaskManager({
    dataDir: dir,
    runner,
    autoStartTick: false,
    notificationService: {
      async send(title, message, opts) { notifCalls.push({ title, message, opts }); },
    },
    systemActionImpl: async (action, params) => {
      sysActions.push({ action, params });
      return { ok: true, action };
    },
  });

  try {
    const subTask = mgr.create({
      name: '子自动任务',
      kind: 'sub',
      steps: [
        { type: 'flow', flow_id: 'flow_sub', flow_name: '子流程', use_custom_options: true, options: { mode: 'fast' } },
      ],
    });

    const mainTask = mgr.create({
      name: '跨项目一条龙',
      kind: 'main',
      steps: [
        {
          type: 'flow',
          flow_id: 'flow_a',
          flow_name: '项目A日常',
          input_mode: 'background_msg',
          use_custom_options: true,
          options: { difficulty: 'hard', count: 3 },
          repeat_count: 2,
        },
        {
          type: 'flow',
          flow_id: 'flow_flaky',
          flow_name: '偶发失败流程',
          on_error: 'retry',
          retry_count: 2,
        },
        {
          type: 'auto_task',
          auto_task_id: subTask.id,
          auto_task_name: subTask.name,
        },
      ],
      post_action: {
        type: 'shutdown',
        countdown_sec: 45,
        only_on_success: true,
      },
    });

    const rec = await mgr.runNow(mainTask.id);
    assert.equal(rec.status, 'success');
    assert.equal(rec.succeeded_steps, 3);
    assert.equal(rec.failed_steps, 0);
    assert.equal(rec.post_action_executed, 'shutdown(45s)');

    // Verify exact order & custom option overrides
    assert.deepEqual(
      runner.calls.map((c) => c.flowId),
      ['flow_a', 'flow_a', 'flow_flaky', 'flow_flaky', 'flow_sub'],
    );
    assert.deepEqual(runner.calls[0].opts.options, { difficulty: 'hard', count: 3 });
    assert.equal(runner.calls[0].opts.inputMode, 'background_msg');
    assert.deepEqual(runner.calls[4].opts.options, { mode: 'fast' });

    // Pending shutdown should be set and cancellable
    assert.ok(mgr.getPendingShutdown());
    assert.equal(sysActions[0].action, 'shutdown');
    assert.equal(sysActions[0].params.countdown_sec, 45);
    await mgr.cancelSystemShutdown();
    assert.equal(mgr.getPendingShutdown(), null);
    assert.equal(sysActions[1].action, 'cancel_shutdown');

    // Test on_error: 'stop' + only_on_success skips post_action
    const failTask = mgr.create({
      name: '遇错终止队列',
      steps: [
        { type: 'flow', flow_id: 'flow_fail', on_error: 'stop' },
        { type: 'flow', flow_id: 'flow_a' },
      ],
      post_action: { type: 'notify', only_on_success: true },
    });
    const failRec = await mgr.runNow(failTask.id);
    assert.equal(failRec.status, 'error');
    assert.equal(failRec.failed_steps, 1);
    assert.equal(failRec.skipped_steps, 1);
    assert.equal(notifCalls.length, 0);

    // Test cycle detection between two auto tasks
    const cycA = mgr.create({ name: '循环A', steps: [] });
    const cycB = mgr.create({ name: '循环B', steps: [{ type: 'auto_task', auto_task_id: cycA.id, on_error: 'stop' }] });
    mgr.update(cycA.id, { steps: [{ type: 'auto_task', auto_task_id: cycB.id, on_error: 'stop' }] });
    const cycRec = await mgr.runNow(cycA.id);
    assert.equal(cycRec.status, 'error');
    assert.match(cycRec.error, /循环调用/);
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Scheduled interval tick respects max_runs and auto-disables when exhausted', async () => {
  const dir = makeTmpDir();
  let fakeNow = 1_700_000_000_000;
  const runner = makeMockRunner({ flow_ping: () => ({ status: 'success' }) });
  const mgr = createAutoTaskManager({
    dataDir: dir,
    runner,
    autoStartTick: false,
    nowFn: () => fakeNow,
  });

  try {
    const task = mgr.create({
      name: '限次循环',
      enabled: true,
      trigger: { type: 'interval', interval_minutes: 10, max_runs: 2 },
      steps: [{ type: 'flow', flow_id: 'flow_ping' }],
    });
    assert.equal(task.state.next_run_at, fakeNow + 600_000);

    // 1st trigger
    fakeNow += 600_000;
    mgr.tick();
    await new Promise((r) => setTimeout(r, 30));
    let cur = mgr.get(task.id);
    assert.equal(cur.state.run_count, 1);
    assert.equal(cur.enabled, true);
    assert.equal(cur.state.next_run_at, fakeNow + 600_000);

    // 2nd trigger (reaches max_runs=2 -> auto disables)
    fakeNow += 600_000;
    mgr.tick();
    await new Promise((r) => setTimeout(r, 30));
    cur = mgr.get(task.id);
    assert.equal(cur.state.run_count, 2);
    assert.equal(cur.enabled, false);
    assert.equal(cur.state.next_run_at, null);
    assert.equal(runner.calls.length, 2);
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REST API /api/auto-tasks full CRUD + export/import integration', async () => {
  const dir = makeTmpDir();
  const handle = await startBackendServer({ port: 0, dataDir: dir });
  try {
    const createRes = await fetch(`${handle.baseUrl}/api/auto-tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'API 测试自动任务',
        kind: 'main',
        trigger: { type: 'daily', time: '07:30', weekdays: [1, 2, 3, 4, 5] },
        steps: [{ type: 'delay', delay_seconds: 1 }],
        post_action: { type: 'notify', notify_message: '全部搞定' },
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.task.name, 'API 测试自动任务');

    const id = created.task.id;
    const expRes = await fetch(`${handle.baseUrl}/api/auto-tasks/${encodeURIComponent(id)}/export`);
    assert.equal(expRes.status, 200);
    const expDoc = await expRes.json();
    assert.equal(expDoc.format, FORMAT_SINGLE);

    const impRes = await fetch(`${handle.baseUrl}/api/auto-tasks/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(expDoc),
    });
    assert.equal(impRes.status, 201);
    const impJson = await impRes.json();
    assert.equal(impJson.tasks.length, 2);

    // Run delay step synchronously via wait: true
    const runRes = await fetch(`${handle.baseUrl}/api/auto-tasks/${encodeURIComponent(id)}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ wait: true, dry_run: true }),
    });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    assert.equal(runJson.record.status, 'success');
    assert.equal(runJson.record.post_action_executed, 'notify');

    const delRes = await fetch(`${handle.baseUrl}/api/auto-tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  } finally {
    await handle.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Editing a task while it runs keeps its checkpoint, result and next schedule', async () => {
  const dir = makeTmpDir();
  let fakeNow = new Date(2026, 0, 5, 5, 29, 0).getTime();
  let release;
  const gate = new Promise((r) => { release = r; });
  const runner = makeMockRunner({
    flow_a: async () => { await gate; return { status: 'success' }; },
  });
  const mgr = createAutoTaskManager({ dataDir: dir, runner, autoStartTick: false, nowFn: () => fakeNow });

  try {
    const task = mgr.create({
      name: '每日任务',
      enabled: true,
      trigger: { type: 'daily', time: '05:30' },
      checkpoint: { enabled: true, reset_hour: 4 },
      steps: [{ type: 'flow', flow_id: 'flow_a' }, { type: 'flow', flow_id: 'flow_b' }],
    });
    fakeNow += 60_000;
    mgr.tick();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mgr.get(task.id).state.last_status, 'running');

    // Reorder the steps while the first one is still running
    mgr.update(task.id, { steps: [...mgr.get(task.id).steps].reverse() });
    release();
    await new Promise((r) => setTimeout(r, 60));

    const cur = mgr.get(task.id);
    assert.deepEqual(runner.calls.map((c) => c.flowId), ['flow_a', 'flow_b']);
    assert.deepEqual(cur.steps.map((s) => s.flow_id), ['flow_b', 'flow_a']);
    assert.equal(cur.state.last_status, 'success');
    assert.equal(cur.state.daily_checkpoint.completed_step_ids.length, 2);
    assert.equal(cur.history.length, 1);
    assert.equal(cur.state.next_run_at, new Date(2026, 0, 6, 5, 30, 0).getTime());
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
