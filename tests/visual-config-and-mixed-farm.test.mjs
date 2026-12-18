import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow } = require('../src/shared/flow');
const { effectiveOptions, normalizePlanList } = require('../src/shared/options');
const { validate } = require('../src/shared/validation');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { createRouteRecorder } = require('../src/backend/route-recorder');
const { runTargetFarm } = require('../src/engine/target-farm');
const { createAutoTaskManager } = require('../src/backend/auto-tasks');

test('GAP-120: plan_list normalizes columns/metadata, passes validation, and runs in MeoScript', async () => {
  const schema = {
    key: 'work_queue',
    label: '执行队列',
    type: 'plan_list',
    columns: [
      { key: 'quota', type: 'number', min: 0, max: 20, default: 5 },
      { key: 'policy', type: 'select', default: 'auto', choices: [{ value: 'auto' }, { value: 'rotate' }, { value: 'stay' }] },
      { key: 'fast', type: 'boolean', default: false },
    ],
    default: [
      { id: 't1', name: '目标 A', group: '区域 1', badge: '直达', badgeTone: 'red', quota: 5, policy: 'auto', fast: true, enabled: true },
      { id: 't2', name: '目标 B', group: '区域 2', badge: '远程', badgeTone: 'gold', quota: 3, policy: 'stay', fast: false, enabled: false },
    ],
  };

  const normalized = normalizePlanList(
    JSON.stringify([
      { id: 't1', name: '目标 A', quota: 99, policy: 'invalid_val', fast: 1, enabled: true },
      { id: 't2', name: '目标 B', quota: -5, policy: 'stay', fast: 0, enabled: false },
    ]),
    schema,
  );
  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].quota, 20); // clamped to max
  assert.equal(normalized[0].policy, 'auto'); // fallback to default on invalid choice
  assert.equal(normalized[0].fast, true);
  assert.equal(normalized[1].quota, 0); // clamped to min
  assert.equal(normalized[1].policy, 'stay');
  assert.equal(normalized[1].enabled, false);

  const flow = newFlow({
    name: 'plan_list 端到端测试',
    mode: 'script',
    window_title: 'TestWin',
    options: [schema],
    script: `
      meo.setVar('q0_name', meo.opt.work_queue[0].name);
      meo.setVar('q0_quota', meo.opt.work_queue[0].quota);
      meo.setVar('q1_enabled', meo.opt.work_queue[1].enabled);
    `,
  });
  const val = validate(flow);
  assert.equal(val.ok, true, val.errors.join('; '));
  assert.equal(val.warnings.length, 0, val.warnings.join('; '));

  const eff = effectiveOptions(flow);
  assert.equal(eff.work_queue[0].badgeTone, 'red');

  const host = { emit() {}, async findWindow() { return null; } };
  const rt = new RunRuntime({ runId: 'r_plan', flow, settings: {}, dryRun: true, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.q0_name, '目标 A');
  assert.equal(rt.variables.q0_quota, 5);
  assert.equal(rt.variables.q1_enabled, false);
});

test('GAP-120: route-recorder listRoutes infers region from map path and exposes stroke metadata', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-routes-'));
  const routeDir = path.join(tmpDir, 'user-data', 'routes', 'demo-proj');
  fs.mkdirSync(routeDir, { recursive: true });
  fs.writeFileSync(path.join(routeDir, 'zone_a_rec.meoroute.json'), JSON.stringify({
    format: 'meo-route',
    version: 1,
    name: 'zone_a_rec',
    region: '',
    scope: { project: 'demo-proj' },
    map: { coarseDataPath: 'maps/alpha_z7_d8.png' },
    strokes: [
      { id: 's1', label: '北线', points: [{ x: 100, y: 100 }, { x: 200, y: 200 }] },
      { id: 's2', label: '南线', points: [{ x: 300, y: 300 }] },
    ],
  }), 'utf8');

  const rr = createRouteRecorder({ dataDir: tmpDir });
  const res = rr.listRoutes({ project: 'demo-proj' });
  const list = Array.isArray(res) ? res : (res.routes || []);
  assert.equal(list.length, 1);
  assert.equal(list[0].region, 'alpha');
  assert.equal(list[0].strokes.length, 2);
  assert.equal(list[0].strokes[0].label, '北线');
  assert.equal(list[0].strokes[0].pointCount, 2);
});

test('GAP-122: target-farm mixed cooldownPolicy auto/rotate/stay schedules fast targets to rotate and slow targets to stay', async () => {
  let fakeNow = Date.UTC(2026, 5, 10, 10, 0, 0);
  const store = new Map();
  const sleeps = [];
  const fakeSdk = {
    log() {},
    checkStop() {},
    readDataFile: (p) => store.get(p) || '',
    writeDataFile: (p, txt) => { store.set(p, txt); },
  };

  const trace = [];
  const res = await runTargetFarm(fakeSdk, {
    name: 'mixed_farm_test',
    resetHour: 4,
    resume: false,
    stayTravelRatio: 0.55,
    maxWaitCooldownSec: 120,
    clock: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
    targets: [
      // Fast targets (travel=10s < 60*0.55=33s) -> auto resolves to rotate
      { id: 'fast_1', name: 'Fast 1', region: 'r1', x: 100, y: 100, quota: 2, cooldownSec: 60, cooldownPolicy: 'auto', estimatedTravelSec: 10, priority: 100 },
      { id: 'fast_2', name: 'Fast 2', region: 'r1', x: 200, y: 100, quota: 2, cooldownSec: 60, cooldownPolicy: 'auto', estimatedTravelSec: 10, priority: 99 },
      // Slow target (travel=48s >= 33s) -> auto resolves to stay (camps in place for 60s respawn!)
      { id: 'slow_1', name: 'Slow 1', region: 'r1', x: 900, y: 900, quota: 3, cooldownSec: 60, cooldownPolicy: 'auto', estimatedTravelSec: 48, priority: 50 },
      { id: 'slow_2', name: 'Slow 2', region: 'r1', x: 1000, y: 900, quota: 2, cooldownSec: 60, cooldownPolicy: 'stay', estimatedTravelSec: 5, priority: 40 },
    ],
    executeTarget: async (target, ctx) => {
      trace.push({ id: target.id, sameAsLast: ctx.sameAsLastTarget, remaining: ctx.remaining });
      fakeNow += 5_000;
      return { ok: true, consumed: 1 };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.completedTargets, 4);
  assert.equal(res.totalConsumed, 9);

  // First two fast targets should alternate (rotate), NOT camp consecutively
  assert.equal(trace[0].id, 'fast_1');
  assert.equal(trace[1].id, 'fast_2');
  assert.equal(trace[1].sameAsLast, false);
  // After fast_1 & fast_2 finish, slow_1 should stay consecutively for all 3 kills with sameAsLast=true on kills 2 & 3!
  const slow1Idx = trace.findIndex((t) => t.id === 'slow_1');
  assert.ok(slow1Idx >= 0);
  assert.equal(trace[slow1Idx].id, 'slow_1');
  assert.equal(trace[slow1Idx + 1].id, 'slow_1');
  assert.equal(trace[slow1Idx + 1].sameAsLast, true);
  assert.equal(trace[slow1Idx + 2].id, 'slow_1');
  assert.equal(trace[slow1Idx + 2].sameAsLast, true);
  // Then slow_2 explicitly set to 'stay' even with travel=5s -> stays consecutively for both kills
  const slow2Idx = trace.findIndex((t) => t.id === 'slow_2');
  assert.ok(slow2Idx >= 0);
  assert.equal(trace[slow2Idx].id, 'slow_2');
  assert.equal(trace[slow2Idx + 1].id, 'slow_2');
  assert.equal(trace[slow2Idx + 1].sameAsLast, true);
});

test('GAP-121: AutoTaskManager project inference, daily checkpoint resume, dryRun isolation, reset & cycle rollover', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-at-cp-'));
  let fakeNow = new Date(2026, 5, 10, 10, 0, 0).getTime(); // 2026-06-10 10:00
  let failStep2 = true;
  const ranFlows = [];

  const mockRunner = {
    async start(flowId, opts = {}) {
      ranFlows.push({ flowId, dryRun: Boolean(opts.dryRun) });
      const runId = `r_${ranFlows.length}`;
      return { run_id: runId, flow_id: flowId, status: 'running' };
    },
    async waitRun(runId) {
      const idx = Number(runId.split('_')[1]) - 1;
      const rec = ranFlows[idx];
      if (!rec.dryRun && rec.flowId === 'f_step2' && failStep2) {
        return { run_id: runId, status: 'failed', error: 'transient_fail' };
      }
      return { run_id: runId, status: 'success', error: null };
    },
    async stop() { return true; },
  };

  const mgr = createAutoTaskManager({ dataDir: dir, runner: mockRunner, autoStartTick: false, nowFn: () => fakeNow });
  try {
    const task = mgr.create({
      name: '每日断点测试',
      checkpoint: { enabled: true, reset_hour: 4 },
      steps: [
        { id: 's1', type: 'flow', flow_id: 'f_step1', project: 'proj-alpha', use_custom_options: false, on_error: 'stop', retry_count: 1 },
        { id: 's2', type: 'flow', flow_id: 'f_step2', project: 'proj-alpha', use_custom_options: false, on_error: 'stop', retry_count: 1 },
      ],
    });
    assert.equal(task.project, 'proj-alpha'); // auto-inferred from first flow step

    // 1) dryRun must NOT write daily checkpoint
    const dryRes = await mgr.runNow(task.id, { dryRun: true });
    assert.equal(dryRes.status, 'success');
    assert.equal(mgr.list().find((t) => t.id === task.id).cycle_progress.completed_count, 0);

    // 2) First real run: s1 succeeds (saved to checkpoint), s2 fails -> partial
    ranFlows.length = 0;
    const run1 = await mgr.runNow(task.id);
    assert.equal(run1.status, 'partial');
    assert.deepEqual(ranFlows.map((x) => x.flowId), ['f_step1', 'f_step2']);
    let prog = mgr.list().find((t) => t.id === task.id).cycle_progress;
    assert.equal(prog.completed_count, 1);
    assert.deepEqual(prog.completed_step_ids, ['s1']);

    // 3) Resume run: s1 is skipped automatically, only s2 executes and succeeds
    failStep2 = false;
    ranFlows.length = 0;
    const run2 = await mgr.runNow(task.id);
    assert.equal(run2.status, 'success');
    assert.deepEqual(ranFlows.map((x) => x.flowId), ['f_step2']);
    prog = mgr.list().find((t) => t.id === task.id).cycle_progress;
    assert.equal(prog.completed_count, 2);

    // 4) Manual resetCheckpoint clears progress so both steps run again
    mgr.resetCheckpoint(task.id);
    prog = mgr.list().find((t) => t.id === task.id).cycle_progress;
    assert.equal(prog.completed_count, 0);

    ranFlows.length = 0;
    await mgr.runNow(task.id);
    assert.deepEqual(ranFlows.map((x) => x.flowId), ['f_step1', 'f_step2']);

    // 5) Advance past next day 04:00 -> cycle automatically rolls over and runs both steps again
    fakeNow = new Date(2026, 5, 11, 5, 0, 0).getTime();
    prog = mgr.list().find((t) => t.id === task.id).cycle_progress;
    assert.equal(prog.completed_count, 0);
    ranFlows.length = 0;
    await mgr.runNow(task.id);
    assert.deepEqual(ranFlows.map((x) => x.flowId), ['f_step1', 'f_step2']);
  } finally {
    mgr.shutdown();
  }
});
