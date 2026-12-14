import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runTargetFarm, normalizeTargets, planRegionOrder, TARGET_FARM_REASONS } = require('../src/engine/target-farm.js');
const { getSdkDoc, VALID_MEO_SUB_PROPS, searchSdk } = require('../src/shared/sdk-registry.js');
const { validate } = require('../src/shared/validation.js');
const { createMeoSdk } = require('../src/engine/sandbox.js');

/**
 * GAP-101 real-frame OCR gate: the calibrated `地区首领` map-pin popup geometry
 * (`data/captures/ui_audit/37_boss_pin_popup.jpg`, stored downscaled to 1200x675, so every
 * 1920-space region is scaled by 0.625) is verified through the REAL engine OCR pipeline
 * (winhelper import_capture + save_ocr_crop + ONNX OCR). Skips automatically when the local
 * fixtures / native helper / ONNX models are absent.
 */
const winhelper = require('../src/engine/winhelper.js');
const visionBackend = require('../src/engine/vision-backend.js');
const { ocrFile, extractRatio, shutdown: ocrShutdown } = require('../src/engine/ocr.js');

// The accurate-profile ONNX OCR runs inside the VisionPro sidecar: without an explicit teardown
// the spawned child keeps the `node --test` process alive forever and the runner looks hung.
after(() => {
  try { ocrShutdown(); } catch { /* ignore */ }
  try { visionBackend.shutdownPro(); } catch { /* ignore */ }
  try { winhelper.shutdown(); } catch { /* ignore */ }
});

function makeMemorySdk(seed = {}) {
  const files = { ...seed };
  const logs = [];
  let stops = 0;
  return {
    files,
    logs,
    get stopChecks() { return stops; },
    readDataFile: (p) => (Object.prototype.hasOwnProperty.call(files, p) ? files[p] : null),
    writeDataFile: (p, content) => { files[p] = typeof content === 'string' ? content : JSON.stringify(content); return { ok: true, path: p }; },
    log: (msg, level) => { logs.push({ msg, level }); },
    checkStop: () => { stops += 1; },
  };
}

/** Deterministic fake clock + sleep so cooldown waits are asserted exactly instead of wall-clock waited. */
function makeClock(startMs, events = null) {
  let t = startMs;
  const sleeps = [];
  return {
    now: () => t,
    sleeps,
    get totalSleptMs() { return sleeps.reduce((s, x) => s + x, 0); },
    clock: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      if (events) events.push(`sleep:${ms}`);
      t += ms;
    },
  };
}

const T0 = new Date(2026, 2, 10, 9, 0, 0).getTime();

// ─────────────────────────── 1. rotation ───────────────────────────

test('GAP-101 runTargetFarm: rotates across ready targets instead of idling in front of one cooling target', async () => {
  const sdk = makeMemorySdk();
  const clk = makeClock(T0);
  const events = [];
  const report = await runTargetFarm(sdk, {
    name: 'two_bosses',
    checkpointPath: 'pipeline/two_bosses.json',
    targets: [
      { id: 'A', name: 'boss_A', region: 'R1', quota: 3, cooldownSec: 90 },
      { id: 'B', name: 'boss_B', region: 'R1', quota: 3, cooldownSec: 90 },
    ],
    startRegion: 'R1',
    clock: clk.clock,
    sleep: async (ms) => { await clk.sleep(ms); if (events[events.length - 1] !== `sleep:${ms}`) events.push(`sleep:${ms}`); },
    executeTarget: async (target) => {
      events.push(`run:${target.id}`);
      return { ok: true, consumed: 1 };
    },
  });

  // A runs → A is now cooling 90s → the scheduler MUST switch to B instead of waiting on A.
  assert.deepEqual(events.slice(0, 3), ['run:A', 'run:B', 'sleep:1000']);
  assert.deepEqual(
    events.filter((e) => e.startsWith('run:')).map((e) => e.slice(4)),
    ['A', 'B', 'A', 'B', 'A', 'B'],
  );
  assert.equal(report.ok, true);
  assert.equal(report.reason, TARGET_FARM_REASONS.COMPLETED);
  assert.equal(report.cycleKey, '2026-03-10');
  assert.equal(report.totalTargets, 2);
  assert.equal(report.completedTargets, 2);
  assert.equal(report.abandonedTargets, 0);
  assert.equal(report.totalRuns, 6);
  assert.equal(report.totalConsumed, 6);
  // Only TWO full cooldown windows had to be waited out (not 4), and each was exact.
  assert.equal(report.totalCooldownWaitSec, 180);
  assert.equal(clk.totalSleptMs, 180000);
  assert.deepEqual(report.targets.map((t) => [t.id, t.status, t.consumed, t.remaining]), [
    ['A', 'completed', 3, 0],
    ['B', 'completed', 3, 0],
  ]);
  assert.ok(sdk.logs.some((l) => /精确休眠 90s/.test(l.msg)), 'must log the exact cooldown wait');
  assert.equal(report.checkpointError, '');
});

// ─────────────────────────── 2. region + nearest ───────────────────────────

test('GAP-101 runTargetFarm: preferSameRegion + nearest-neighbour ordering, with priority outranking both', async () => {
  const mkTargets = (extra = {}) => [
    { id: 'W', region: 'R1', x: 0, y: 0, quota: 1 },
    { id: 'Z', region: 'R1', x: 500, y: 0, quota: 1, ...(extra.Z || {}) },
    { id: 'Y', region: 'R1', x: 10, y: 0, quota: 1 },
    { id: 'X', region: 'R2', x: 0, y: 0, quota: 1 },
  ];
  const runOrder = async (targets, opts = {}) => {
    const order = [];
    const clk = makeClock(T0);
    await runTargetFarm(makeMemorySdk(), {
      name: 'order_demo',
      persist: false,
      targets,
      startRegion: 'R1',
      origin: { x: 0, y: 0 },
      clock: clk.clock,
      sleep: clk.sleep,
      executeTarget: async (t) => { order.push(t.id); return { ok: true, consumed: 1 }; },
      ...opts,
    });
    return order;
  };

  // Same-region first, nearest neighbour inside the region, other region last.
  assert.deepEqual(await runOrder(mkTargets()), ['W', 'Y', 'Z', 'X']);
  // Explicit priority outranks the region/nearest heuristic (the user asked for it first).
  assert.deepEqual(await runOrder(mkTargets({ Z: { priority: 5 } })), ['Z', 'Y', 'W', 'X']);
  // preferSameRegion: false → pure nearest from the cursor, hopping regions immediately.
  assert.deepEqual(await runOrder(mkTargets(), { preferSameRegion: false }), ['W', 'X', 'Y', 'Z']);

  // planRegionOrder is the deterministic dryRun planner and must agree with the runtime picker.
  assert.deepEqual(planRegionOrder(mkTargets().filter((t) => t.region === 'R1'), { x: 0, y: 0 }).map((s) => s.id), ['W', 'Y', 'Z']);
});

test('GAP-101 runTargetFarm: a ready target in the current region beats a much closer one in another region', async () => {
  const order = [];
  const clk = makeClock(T0);
  await runTargetFarm(makeMemorySdk(), {
    name: 'region_stickiness',
    persist: false,
    targets: [
      { id: 'far_same', region: 'R1', x: 4000, y: 0, quota: 1 },
      { id: 'near_other', region: 'R2', x: 1, y: 0, quota: 1 },
    ],
    startRegion: 'R1',
    origin: { x: 0, y: 0 },
    clock: clk.clock,
    sleep: clk.sleep,
    executeTarget: async (t) => { order.push(t.id); return { ok: true, consumed: 1 }; },
  });
  assert.deepEqual(order, ['far_same', 'near_other']);
});

// ─────────────────────────── 3. real state calibration ───────────────────────────

test('GAP-101 runTargetFarm: readQuota pre-probe skips exhausted targets and calibrates the local quota', async () => {
  const sdk = makeMemorySdk();
  const clk = makeClock(T0);
  const executed = [];
  const probed = [];
  const report = await runTargetFarm(sdk, {
    name: 'quota_probe',
    persist: false,
    targets: [
      { id: 'A', name: 'boss_A', quota: 5 },
      { id: 'B', name: 'boss_B', quota: 5 },
    ],
    clock: clk.clock,
    sleep: clk.sleep,
    readQuota: async (target) => {
      probed.push(target.id);
      if (target.id === 'A') return { remaining: 0, total: 5 };
      return { remaining: 2, total: 5 };
    },
    executeTarget: async (t) => { executed.push(t.id); return { ok: true, consumed: 1 }; },
  });

  assert.deepEqual(probed, ['A', 'B']);
  assert.deepEqual(executed, ['B', 'B'], 'B must run exactly its REAL remaining 2 times, A never');
  assert.equal(report.totalRuns, 2);
  assert.equal(report.totalConsumed, 2);
  assert.equal(report.completedTargets, 2);
  assert.equal(report.reason, TARGET_FARM_REASONS.COMPLETED);
  const a = report.targets.find((t) => t.id === 'A');
  assert.equal(a.status, 'completed');
  assert.equal(a.remaining, 0);
  assert.equal(a.consumed, 0);
  assert.equal(a.lastReason, 'quota_exhausted');
  assert.ok(sdk.logs.some((l) => /目标「boss_A」实测剩余次数 0\/5，直接标记完成并跳过/.test(l.msg)));

  // A probe that throws or returns garbage must NOT kill the farm — it falls back to the local quota.
  const sdk2 = makeMemorySdk();
  const clk2 = makeClock(T0);
  const exec2 = [];
  const resilient = await runTargetFarm(sdk2, {
    name: 'quota_probe_broken',
    persist: false,
    targets: [{ id: 'A', quota: 2 }],
    clock: clk2.clock,
    sleep: clk2.sleep,
    readQuota: async () => { throw new Error('面板打不开'); },
    executeTarget: async (t) => { exec2.push(t.id); return { ok: true, consumed: 1 }; },
  });
  assert.equal(exec2.length, 2);
  assert.equal(resilient.completedTargets, 1);
  assert.ok(sdk2.logs.some((l) => l.level === 'warn' && /剩余次数探针失败/.test(l.msg)));
});

test('GAP-101 runTargetFarm: an explicit remaining from executeTarget overrides the local quota immediately', async () => {
  const clk = makeClock(T0);
  const calls = [];
  const report = await runTargetFarm(makeMemorySdk(), {
    name: 'real_remaining',
    persist: false,
    targets: [
      { id: 'C', quota: 5 },
      { id: 'D', quota: 5 },
    ],
    clock: clk.clock,
    sleep: clk.sleep,
    executeTarget: async (t) => {
      calls.push(t.id);
      if (t.id === 'C') return { ok: true, consumed: 1, remaining: 0 };
      // D: the panel is the ground truth — after one kill it reads 3 left, then 0.
      return { ok: true, consumed: 1, remaining: calls.filter((x) => x === 'D').length === 1 ? 3 : 0 };
    },
  });

  assert.deepEqual(calls, ['C', 'D', 'D']);
  const c = report.targets.find((t) => t.id === 'C');
  const d = report.targets.find((t) => t.id === 'D');
  assert.equal(c.status, 'completed');
  assert.equal(c.consumed, 1, 'C must stop after one kill because the real panel reported 0/5');
  assert.equal(c.remaining, 0);
  assert.equal(d.status, 'completed');
  assert.equal(d.consumed, 2);
  assert.equal(d.remaining, 0);
  assert.equal(report.completedTargets, 2);
});

// ─────────────────────────── 4. circuit breaker ───────────────────────────

test('GAP-101 runTargetFarm: maxTargetFailures circuit-breaks one target and keeps farming the rest', async () => {
  const sdk = makeMemorySdk();
  const clk = makeClock(T0);
  const executed = [];
  const report = await runTargetFarm(sdk, {
    name: 'circuit_break',
    persist: false,
    maxTargetFailures: 2,
    targets: [
      { id: 'A', name: 'broken_boss', quota: 3, cooldownSec: 0 },
      { id: 'B', name: 'healthy_boss', quota: 2, cooldownSec: 0 },
    ],
    clock: clk.clock,
    sleep: clk.sleep,
    executeTarget: async (t) => {
      executed.push(t.id);
      if (t.id === 'A') return { ok: false, reason: 'boss_not_found' };
      return { ok: true, consumed: 1 };
    },
  });

  assert.deepEqual(executed, ['A', 'A', 'B', 'B']);
  const a = report.targets.find((t) => t.id === 'A');
  const b = report.targets.find((t) => t.id === 'B');
  assert.equal(a.status, 'abandoned');
  assert.equal(a.failures, 2);
  assert.equal(a.runs, 2);
  assert.equal(a.lastReason, 'boss_not_found');
  assert.equal(b.status, 'completed');
  assert.equal(b.consumed, 2);
  assert.equal(report.abandonedTargets, 1);
  assert.equal(report.completedTargets, 1);
  assert.equal(report.reason, TARGET_FARM_REASONS.PARTIAL);
  assert.equal(report.ok, true, 'abandoning one target is a legitimate terminal state, not a run failure');
  assert.ok(sdk.logs.some((l) => l.level === 'error' && /熔断标记 abandoned 并继续刷其余目标/.test(l.msg)));

  // Failures reset once a target succeeds again (a flaky target is not abandoned).
  let flakyCalls = 0;
  const flaky = await runTargetFarm(makeMemorySdk(), {
    name: 'flaky_reset',
    persist: false,
    maxTargetFailures: 2,
    targets: [{ id: 'F', quota: 3 }],
    clock: makeClock(T0).clock,
    sleep: async () => {},
    executeTarget: async () => {
      flakyCalls += 1;
      return flakyCalls === 1 ? { ok: false, reason: 'transient' } : { ok: true, consumed: 1 };
    },
  });
  const f = flaky.targets.find((t) => t.id === 'F');
  assert.equal(f.status, 'completed');
  assert.equal(f.failures, 0);
  assert.equal(f.consumed, 3);

  // Throwing and malformed results are handled the same way (never an unhandled crash).
  const thrower = await runTargetFarm(makeMemorySdk(), {
    name: 'thrower',
    persist: false,
    maxTargetFailures: 1,
    targets: [{ id: 'T', quota: 2 }, { id: 'M', quota: 2 }, { id: 'OK', quota: 1 }],
    clock: makeClock(T0).clock,
    sleep: async () => {},
    executeTarget: async (t) => {
      if (t.id === 'T') throw new Error('导航读条超时');
      if (t.id === 'M') return undefined;
      return { ok: true, consumed: 1 };
    },
  });
  assert.equal(thrower.targets.find((t) => t.id === 'T').status, 'abandoned');
  assert.equal(thrower.targets.find((t) => t.id === 'T').lastReason, 'exception');
  assert.match(thrower.targets.find((t) => t.id === 'T').lastError, /导航读条超时/);
  assert.equal(thrower.targets.find((t) => t.id === 'M').status, 'abandoned');
  assert.equal(thrower.targets.find((t) => t.id === 'M').lastReason, 'invalid_result');
  assert.equal(thrower.targets.find((t) => t.id === 'OK').status, 'completed');
  assert.equal(thrower.abandonedTargets, 2);
});

// ─────────────────────────── 4b. cooldown deferral (retryAfterCooldown) ───────────────────────────

test('GAP-101 runTargetFarm: retryAfterCooldown defers a NOT-READY target without counting failures or consuming quota', async () => {
  const sdk = makeMemorySdk();
  const clk = makeClock(T0);
  const events = [];
  let ADeferrals = 0;
  const report = await runTargetFarm(sdk, {
    name: 'defer_ready',
    persist: false,
    maxTargetFailures: 2,        // a deferral must NEVER trip this
    maxWaitCooldownSec: 1800,    // A's own 900s cooldown must be waited out (not aborted)
    targets: [
      { id: 'A', name: 'boss_respawning', quota: 2, cooldownSec: 900 },
      { id: 'B', name: 'boss_ready', quota: 2, cooldownSec: 30 },
    ],
    clock: clk.clock,
    sleep: clk.sleep,
    executeTarget: async (t) => {
      events.push(`run:${t.id}`);
      if (t.id === 'A' && ADeferrals < 1) {
        ADeferrals += 1;
        // "not spawned yet" — a deferral, not a failure.
        return { ok: false, consumed: 0, retryAfterCooldown: true, cooldownSec: 45, reason: 'not_ready' };
      }
      return { ok: true, consumed: 1 };
    },
  });

  // A defers (45s later), the scheduler IMMEDIATELY rotates to B instead of waiting on A.
  assert.deepEqual(events.slice(0, 2), ['run:A', 'run:B']);
  const a = report.targets.find((t) => t.id === 'A');
  const b = report.targets.find((t) => t.id === 'B');
  assert.equal(a.status, 'completed', 'the deferred target is still farmed to completion afterwards');
  assert.equal(a.failures, 0, 'a deferral must never be counted as a failure');
  assert.equal(a.deferrals, 1);
  assert.equal(a.consumed, 2, 'the deferral consumed no quota; both kills still have to happen');
  assert.equal(a.runs, 2, 'a deferral is not a real run attempt');
  assert.equal(a.lastReason, 'ok');
  assert.equal(b.status, 'completed');
  assert.equal(b.consumed, 2);
  assert.equal(report.totalDeferrals, 1);
  assert.equal(report.totalConsumed, 4);
  // 2 real A kills + 2 real B kills = 4 executions; the deferral is excluded from the run tally.
  assert.equal(report.totalRuns, 4);
  assert.equal(report.completedTargets, 2);
  assert.equal(report.abandonedTargets, 0);
  assert.equal(report.reason, TARGET_FARM_REASONS.COMPLETED);
  assert.ok(sdk.logs.some((l) => /暂未就绪（not_ready），延后 45s 重试/.test(l.msg)), 'must log the deferral loudly');
  assert.ok(sdk.logs.some((l) => /不计入失败熔断/.test(l.msg)));
});

test('GAP-101 runTargetFarm: maxCooldownDeferrals caps an eternally NOT-READY target instead of looping forever', async () => {
  const sdk = makeMemorySdk();
  const clk = makeClock(T0);
  const calls = [];
  const report = await runTargetFarm(sdk, {
    name: 'defer_cap',
    persist: false,
    maxTargetFailures: 5,
    maxCooldownDeferrals: 2,      // default is 6; a per-target independent ceiling
    maxWaitCooldownSec: 3600,
    targets: [
      { id: 'S', name: 'never_respawns', quota: 3, cooldownSec: 45 },
      { id: 'OK', name: 'healthy', quota: 1, cooldownSec: 0 },
    ],
    clock: clk.clock,
    sleep: clk.sleep,
    executeTarget: async (t) => {
      calls.push(t.id);
      if (t.id === 'S') return { ok: false, consumed: 0, retryAfterCooldown: true, cooldownSec: 45, reason: 'not_ready' };
      return { ok: true, consumed: 1 };
    },
  });

  const s = report.targets.find((t) => t.id === 'S');
  // 3 deferrals (1 allowed + 1 allowed + the 1 that trips the ceiling) then abandoned.
  assert.equal(s.deferrals, 3);
  assert.equal(s.failures, 0, 'the deferral ceiling is independent from the failure circuit breaker');
  assert.equal(s.status, 'abandoned');
  assert.equal(s.consumed, 0);
  assert.equal(s.lastReason, 'not_ready');
  assert.equal(report.targets.find((t) => t.id === 'OK').status, 'completed');
  assert.equal(report.completedTargets, 1);
  assert.equal(report.abandonedTargets, 1);
  assert.equal(report.reason, TARGET_FARM_REASONS.PARTIAL);
  assert.equal(report.ok, true, 'releasing an eternally busy target is a legitimate terminal state');
  assert.equal(report.totalDeferrals, 3);
  assert.equal(report.totalRuns, 1, 'only the healthy target really executed');
  assert.equal(calls.filter((x) => x === 'S').length, 3);
  assert.ok(sdk.logs.some((l) => l.level === 'error' && /冷却延后达上限 2 次/.test(l.msg)));
  // The plan/report surfaces the ceiling so a weak Agent can tune it without reading source.
  const dry = await runTargetFarm(makeMemorySdk(), {
    name: 'defer_plan',
    targets: [{ id: 'S', quota: 1, cooldownSec: 45 }],
    dryRun: true,
    clock: clk.clock,
    executeTarget: async () => ({ ok: true, consumed: 1 }),
  });
  assert.equal(dry.plan.maxCooldownDeferrals, 6, 'default maxCooldownDeferrals must be 6');
  assert.equal(dry.totalDeferrals, 0);
  assert.ok(dry.targets.every((t) => typeof t.deferrals === 'number'));
});

// ─────────────────────────── 5. checkpoint / resume / cycle ───────────────────────────

test('GAP-101 runTargetFarm: checkpoint resumes the remaining targets/quota in the same cycle and resets across resetHour', async () => {
  const sdk = makeMemorySdk();
  const CP = 'pipeline/world_nodes.json';
  const targets = () => [
    { id: 'A', name: 'boss_A', quota: 3, cooldownSec: 0 },
    { id: 'B', name: 'boss_B', quota: 2, cooldownSec: 0 },
  ];
  const runOnce = async (nowMs, extra = {}) => {
    const ran = [];
    const report = await runTargetFarm(sdk, {
      name: 'world_nodes',
      checkpointPath: CP,
      resetHour: 4,
      targets: targets(),
      clock: () => nowMs,
      sleep: async () => {},
      executeTarget: async (t) => { ran.push(t.id); return { ok: true, consumed: 1 }; },
      ...extra,
    });
    return { report, ran };
  };

  // Run 1: hard-capped after 2 executions → interrupted mid-farm.
  const r1 = await runOnce(new Date(2026, 2, 10, 9, 0, 0).getTime(), { maxTotalRuns: 2 });
  assert.deepEqual(r1.ran, ['A', 'A']);
  assert.equal(r1.report.ok, false);
  assert.equal(r1.report.reason, TARGET_FARM_REASONS.MAX_TOTAL_RUNS);
  assert.equal(r1.report.completedTargets, 0);
  const saved = JSON.parse(sdk.files[CP]);
  assert.equal(saved.cycleKey, '2026-03-10');
  assert.equal(saved.targets.A.consumed, 2);
  assert.equal(saved.targets.A.remaining, 1);
  assert.equal(saved.targets.A.status, 'pending');
  assert.equal(saved.targets.B.remaining, 2);

  // Run 2: same cycle later the same day → resumes exactly 1 more A + 2 B.
  const r2 = await runOnce(new Date(2026, 2, 10, 21, 0, 0).getTime());
  assert.deepEqual(r2.ran, ['A', 'B', 'B']);
  assert.equal(r2.report.ok, true);
  assert.equal(r2.report.reason, TARGET_FARM_REASONS.COMPLETED);
  assert.equal(r2.report.totalRuns, 3);
  assert.equal(r2.report.checkpoint.sameCycle, true);
  assert.equal(r2.report.checkpoint.restoredTargets, 2);

  // Run 3: 02:30 the next morning still belongs to the 03-10 cycle → everything already done.
  const r3 = await runOnce(new Date(2026, 2, 11, 2, 30, 0).getTime());
  assert.deepEqual(r3.ran, []);
  assert.equal(r3.report.cycleKey, '2026-03-10');
  assert.equal(r3.report.completedTargets, 2);

  // Run 4: past the 04:00 reset point → new cycle, full quotas again.
  const r4 = await runOnce(new Date(2026, 2, 11, 5, 0, 0).getTime());
  assert.equal(r4.report.cycleKey, '2026-03-11');
  assert.deepEqual(r4.ran, ['A', 'A', 'A', 'B', 'B']);
  assert.equal(r4.report.completedTargets, 2);
  assert.ok(sdk.logs.some((l) => /新周期/.test(l.msg)), 'crossing resetHour must log the cycle rollover');

  // resume: false forces a full re-run even inside the same cycle.
  const r5 = await runOnce(new Date(2026, 2, 11, 6, 0, 0).getTime(), { resume: false });
  assert.deepEqual(r5.ran, ['A', 'A', 'A', 'B', 'B']);

  // A corrupt checkpoint must not crash the farm (treated as a fresh ledger).
  const sdk2 = makeMemorySdk({ [CP]: '{not json' });
  const clk2 = makeClock(T0);
  const corrupt = await runTargetFarm(sdk2, {
    name: 'world_nodes',
    checkpointPath: CP,
    targets: targets(),
    clock: clk2.clock,
    sleep: clk2.sleep,
    executeTarget: async () => ({ ok: true, consumed: 1 }),
  });
  assert.equal(corrupt.ok, true);
  assert.equal(corrupt.completedTargets, 2);
  assert.equal(corrupt.checkpoint.valid, false);
});

// ─────────────────────────── 6. cooldown wait / ceiling ───────────────────────────

test('GAP-101 runTargetFarm: waits exactly until the earliest ready target and aborts loudly past maxWaitCooldownSec', async () => {
  const clk = makeClock(T0);
  const report = await runTargetFarm(makeMemorySdk(), {
    name: 'cooldown_wait',
    persist: false,
    targets: [
      { id: 'A', quota: 2, cooldownSec: 90 },
      { id: 'B', quota: 1, cooldownSec: 300 },
    ],
    clock: clk.clock,
    sleep: clk.sleep,
    executeTarget: async () => ({ ok: true, consumed: 1 }),
  });
  assert.equal(report.ok, true);
  assert.equal(report.totalRuns, 3);
  // B completed on its first run, so its 300s cooldown never blocks anything: only A's 90s is waited.
  assert.equal(report.totalCooldownWaitSec, 90);
  assert.equal(clk.totalSleptMs, 90000);
  assert.ok(clk.sleeps.every((ms) => ms <= 1000), 'long cooldown waits are chunked so checkStop can interrupt them');

  const clk2 = makeClock(T0);
  const exceeded = await runTargetFarm(makeMemorySdk(), {
    name: 'cooldown_exceeded',
    persist: false,
    maxWaitCooldownSec: 600,
    targets: [{ id: 'A', quota: 2, cooldownSec: 900 }],
    clock: clk2.clock,
    sleep: clk2.sleep,
    executeTarget: async () => ({ ok: true, consumed: 1 }),
  });
  assert.equal(exceeded.ok, false);
  assert.equal(exceeded.reason, TARGET_FARM_REASONS.COOLDOWN_EXCEEDED);
  assert.equal(exceeded.totalRuns, 1);
  assert.equal(exceeded.totalCooldownWaitSec, 0);
  assert.equal(clk2.totalSleptMs, 0);
  assert.equal(exceeded.pendingTargets, 1);
  assert.equal(exceeded.targets[0].remaining, 1);

  // Disabled targets are never executed and never block completion.
  const clk3 = makeClock(T0);
  const withDisabled = await runTargetFarm(makeMemorySdk(), {
    name: 'disabled_targets',
    persist: false,
    targets: [
      { id: 'A', quota: 1 },
      { id: 'OFF', quota: 3, enabled: false },
    ],
    clock: clk3.clock,
    sleep: clk3.sleep,
    executeTarget: async () => ({ ok: true, consumed: 1 }),
  });
  assert.equal(withDisabled.reason, TARGET_FARM_REASONS.COMPLETED);
  assert.equal(withDisabled.targets.find((t) => t.id === 'OFF').status, 'disabled');
  assert.equal(withDisabled.totalRuns, 1);
});

test('GAP-101 runTargetFarm: respects sdk.checkStop() and the global maxTotalRuns ceiling', async () => {
  const sdk = makeMemorySdk();
  const clk = makeClock(T0);
  const capped = await runTargetFarm(sdk, {
    name: 'capped',
    persist: false,
    maxTotalRuns: 3,
    targets: [{ id: 'A', quota: 10, cooldownSec: 0 }],
    clock: clk.clock,
    sleep: clk.sleep,
    executeTarget: async () => ({ ok: true, consumed: 1 }),
  });
  assert.equal(capped.reason, TARGET_FARM_REASONS.MAX_TOTAL_RUNS);
  assert.equal(capped.totalRuns, 3);
  assert.equal(capped.ok, false);
  assert.ok(sdk.stopChecks > 0, 'checkStop must be polled throughout the rotation loop');

  // Finishing EXACTLY on the last allowed run is a completion, not a hard-cap trip.
  const exactClk = makeClock(T0);
  const exact = await runTargetFarm(makeMemorySdk(), {
    name: 'exact_cap',
    persist: false,
    maxTotalRuns: 2,
    targets: [{ id: 'A', quota: 2, cooldownSec: 0 }],
    clock: exactClk.clock,
    sleep: exactClk.sleep,
    executeTarget: async () => ({ ok: true, consumed: 1 }),
  });
  assert.equal(exact.totalRuns, 2);
  assert.equal(exact.reason, TARGET_FARM_REASONS.COMPLETED);
  assert.equal(exact.ok, true);
  assert.equal(exact.completedTargets, 1);

  // A stop request raised from inside executeTarget propagates instead of being swallowed.
  const stopSdk = makeMemorySdk();
  let calls = 0;
  stopSdk.checkStop = () => { if (calls >= 1) throw new Error('用户已停止'); };
  await assert.rejects(() => runTargetFarm(stopSdk, {
    name: 'stopped',
    persist: false,
    targets: [{ id: 'A', quota: 5 }],
    clock: () => T0,
    sleep: async () => {},
    executeTarget: async () => { calls += 1; return { ok: true, consumed: 1 }; },
  }), /用户已停止/);
});

// ─────────────────────────── 7. dryRun + Fail-Loud ───────────────────────────

test('GAP-101 runTargetFarm dryRun: zero side effects, full region/neighbour plan and checkpoint format report', async () => {
  const sdk = makeMemorySdk();
  let executed = 0;
  const targets = [
    { id: 'W', name: 'w', region: 'R1', x: 0, y: 0, quota: 2 },
    { id: 'Z', name: 'z', region: 'R1', x: 500, y: 0, quota: 2 },
    { id: 'Y', name: 'y', region: 'R1', x: 10, y: 0, quota: 2 },
    { id: 'X', name: 'x', region: 'R2', x: 0, y: 0, quota: 2 },
  ];
  const report = await runTargetFarm(sdk, {
    name: 'plan_demo',
    checkpointPath: 'pipeline/plan_demo.json',
    targets,
    origin: { x: 0, y: 0 },
    dryRun: true,
    executeTarget: async () => { executed += 1; return { ok: true, consumed: 1 }; },
  });

  assert.equal(executed, 0, 'dryRun must never call executeTarget');
  assert.deepEqual(Object.keys(sdk.files), [], 'dryRun must never write a checkpoint');
  assert.equal(report.ok, true);
  assert.equal(report.dryRun, true);
  assert.equal(report.reason, TARGET_FARM_REASONS.DRY_RUN);
  assert.equal(report.totalRuns, 0);
  assert.equal(report.estimatedExecutions, 8);
  assert.equal(report.plan.strategy, 'same_region_then_nearest');
  assert.deepEqual(report.plan.regions.map((r) => r.region), ['R1', 'R2']);
  const r1 = report.plan.regions.find((r) => r.region === 'R1');
  assert.deepEqual(r1.sequence.map((s) => s.id), ['W', 'Y', 'Z']);
  assert.equal(r1.targetCount, 3);
  assert.equal(r1.totalQuota, 6);
  assert.equal(report.checkpoint.exists, false);
  assert.equal(report.checkpoint.valid, false);
  assert.equal(report.checkpoint.restoredTargets, 0);

  // With an existing same-cycle checkpoint the dryRun reports it as resumable (still no writes).
  const sdk2 = makeMemorySdk({
    'pipeline/plan_demo.json': JSON.stringify({
      version: 1, cycleKey: '2026-03-10', targets: { W: { consumed: 1, remaining: 1, status: 'pending' } },
    }),
  });
  const resumed = await runTargetFarm(sdk2, {
    name: 'plan_demo',
    checkpointPath: 'pipeline/plan_demo.json',
    targets,
    dryRun: true,
    clock: () => T0,
    executeTarget: async () => ({ ok: true, consumed: 1 }),
  });
  assert.equal(resumed.checkpoint.exists, true);
  assert.equal(resumed.checkpoint.valid, true);
  assert.equal(resumed.checkpoint.sameCycle, true);
  assert.equal(resumed.checkpoint.restoredTargets, 1);
  assert.equal(resumed.targets.find((t) => t.id === 'W').remaining, 1);
  assert.deepEqual(Object.keys(sdk2.files), ['pipeline/plan_demo.json'], 'dryRun must not touch the checkpoint file');
});

test('GAP-101 runTargetFarm: Fail-Loud on malformed targets and invalid callback/option types', async () => {
  const sdk = makeMemorySdk();
  const exec = async () => ({ ok: true, consumed: 1 });
  await assert.rejects(() => runTargetFarm(sdk, {}), /非空的 targets 数组/);
  await assert.rejects(() => runTargetFarm(sdk, { targets: [] }), /非空的 targets 数组/);
  await assert.rejects(() => runTargetFarm(sdk, { targets: 'nope' }), /非空的 targets 数组/);
  await assert.rejects(() => runTargetFarm(sdk, { targets: [1] }), /targets\[0\] 必须是对象/);
  await assert.rejects(() => runTargetFarm(sdk, { targets: [{ name: 'x' }] }), /缺少 id/);
  await assert.rejects(
    () => runTargetFarm(sdk, { targets: [{ id: 'a' }, { id: 'a' }], executeTarget: exec }),
    /id「a」重复/,
  );
  await assert.rejects(() => runTargetFarm(sdk, { targets: [{ id: 'a' }] }), /executeTarget\(target, ctx\)/);
  await assert.rejects(
    () => runTargetFarm(sdk, { targets: [{ id: 'a' }], executeTarget: exec, readQuota: 'yes' }),
    /readQuota 必须是函数/,
  );
  await assert.rejects(
    () => runTargetFarm(sdk, { targets: [{ id: 'a' }], executeTarget: exec, onProgress: 1 }),
    /onProgress 必须是函数/,
  );
  await assert.rejects(
    () => runTargetFarm(sdk, { targets: [{ id: 'a' }], executeTarget: exec, clock: 1 }),
    /clock 必须是函数/,
  );
  await assert.rejects(
    () => runTargetFarm(sdk, { targets: [{ id: 'a' }], executeTarget: exec, sleep: 'x' }),
    /sleep 必须是函数/,
  );

  // normalizeTargets reports the same contract, defaults and clamping.
  const norm = normalizeTargets([
    { id: 'a' }, { id: 'b', quota: -3, cooldownSec: -1, enabled: false },
  ]);
  assert.equal(norm[0].quota, 1);
  assert.equal(norm[0].cooldownSec, 0);
  assert.equal(norm[0].cooldownSec, 0);
  assert.equal(norm[0].enabled, true);
  assert.equal(norm[1].quota, 0);
  assert.equal(norm[1].cooldownSec, 0);
  assert.equal(norm[1].enabled, false);
});

// ─────────────────────────── 8. No Dark Features ───────────────────────────

test('GAP-101 No Dark Features: sdk-registry discovery, sandbox exposure, VALID_MEO_SUB_PROPS and validation.js lints', async () => {
  const doc = getSdkDoc('meo.pipeline.runTargetFarm');
  assert.equal(doc.ok, true);
  assert.match(doc.item.summary, /GAP-101/);
  for (const key of ['targets', 'executeTarget', 'readQuota', 'maxTargetFailures', 'maxCooldownDeferrals', 'maxWaitCooldownSec', 'maxTotalRuns']) {
    assert.ok(doc.item.params.some((p) => p.name.includes(key)), `runTargetFarm doc must document ${key}`);
  }
  // The cooldown deferral contract is documented where a weak Agent reads it: the executeTarget param.
  const execParam = doc.item.params.find((p) => p.name.includes('executeTarget'));
  assert.ok(execParam && execParam.type.includes('retryAfterCooldown') && execParam.desc.includes('retryAfterCooldown'),
    'executeTarget doc must document the retryAfterCooldown deferral return contract');
  assert.ok(doc.item.returns.includes('totalCooldownWaitSec'));
  assert.ok(doc.item.returns.includes('totalDeferrals'), 'the deferral counter must be documented in the returns contract');
  assert.ok(searchSdk('retryAfterCooldown').items.some((x) => x.name === 'meo.pipeline.runTargetFarm'),
    'retryAfterCooldown must be discoverable through search_sdk');
  assert.ok(VALID_MEO_SUB_PROPS.pipeline.has('runTargetFarm'));
  assert.ok(searchSdk('runTargetFarm').items.some((x) => x.name === 'meo.pipeline.runTargetFarm'));

  // Sandbox exposure: sdk.pipeline.runTargetFarm exists and inherits the run's dryRun (never
  // reaches executeTarget during a dry run, even if the script forgot to pass dryRun: true).
  const fakeCtx = {
    checkStop: () => {},
    gate: async () => {},
    capture: async () => ({ captureId: 1, width: 1920, height: 1080 }),
    emit: () => {},
    log: () => {},
    vars: {},
    options: {},
    params: {},
    host: {},
    dryRun: true,
    readDataFile: () => null,
    writeDataFile: () => ({ ok: true }),
  };
  const { sdk: meoSdk } = createMeoSdk(fakeCtx, { id: 'n_test', title: 'test' }, () => {});
  assert.equal(typeof meoSdk.pipeline.runTargetFarm, 'function');
  let touched = 0;
  const sandboxed = await meoSdk.pipeline.runTargetFarm({
    name: 'sandbox_dry',
    targets: [{ id: 'A', quota: 2 }],
    executeTarget: async () => { touched += 1; return { ok: true, consumed: 1 }; },
  });
  assert.equal(touched, 0, 'a dry_run execution must never call executeTarget');
  assert.equal(sandboxed.dryRun, true);
  assert.equal(sandboxed.reason, TARGET_FARM_REASONS.DRY_RUN);

  const mk = (script) => ({ id: 'f_gap101', name: 'gap101', mode: 'script', script, nodes: [], edges: [] });

  const good = validate(mk(
    'await meo.pipeline.runTargetFarm({\n'
    + '  name: "farm", maxWaitCooldownSec: 600, maxTotalRuns: 40,\n'
    + '  targets: [{ id: "a", name: "node_a", region: "R1", quota: 3, cooldownSec: 90 }],\n'
    + '  executeTarget: async (t, ctx) => ({ ok: true, consumed: 1 }),\n'
    + '});',
  ));
  assert.equal(good.errors.filter((e) => /runTargetFarm/.test(e)).length, 0, `unexpected errors: ${good.errors}`);
  assert.equal(good.warnings.filter((w) => /runTargetFarm/.test(w)).length, 0, `unexpected warnings: ${good.warnings}`);

  const noTargets = validate(mk('await meo.pipeline.runTargetFarm({ executeTarget: async () => ({ ok: true }) });'));
  assert.ok(noTargets.errors.some((e) => /必须提供非空 targets 数组/.test(e)));

  const noExec = validate(mk('await meo.pipeline.runTargetFarm({ targets: [{ id: "a", quota: 2 }] });'));
  assert.ok(noExec.errors.some((e) => /必须提供 executeTarget/.test(e)));

  const noId = validate(mk(
    'await meo.pipeline.runTargetFarm({ targets: [{ name: "a" }], executeTarget: async () => ({ ok: true }), maxTotalRuns: 9 });',
  ));
  assert.ok(noId.errors.some((e) => /没有任何 id 字段/.test(e)));

  const probeNoRemaining = validate(mk(
    'await meo.pipeline.runTargetFarm({ targets: [{ id: "a" }], executeTarget: async () => ({ ok: true }), readQuota: async () => ({ count: 0 }), maxTotalRuns: 9 });',
  ));
  assert.ok(probeNoRemaining.errors.some((e) => /readQuota/.test(e) && /remaining/.test(e)));

  const noGuards = validate(mk(
    'await meo.pipeline.runTargetFarm({ name: "farm", targets: [{ id: "a" }], executeTarget: async () => ({ ok: true }) });',
  ));
  assert.ok(noGuards.warnings.some((w) => /maxWaitCooldownSec \/ maxTotalRuns/.test(w)));
});

// ─────────────────────────── 8b. weak-Agent discoverability (GAP-96 ~ GAP-101) ───────────────────────────

test('Sprint 5 weak-Agent discovery: GAP-96~GAP-101 are reachable from get_engine_guide / list_recipes / search_sdk in one step', async () => {
  const { getEngineGuide, listRecipes, getRecipe } = require('../src/shared/sdk-registry.js');

  // 1) Guide: one dedicated section maps every new primitive to its "when to use" + guardrails
  const guide = getEngineGuide('openworld_primitives');
  assert.equal(guide.ok, true);
  assert.ok(guide.section, 'get_engine_guide must resolve the openworld_primitives topic directly');
  const content = guide.section.content;
  for (const api of [
    'meo.ui.sweepGridShop', 'meo.ui.navigateTo', 'meo.pipeline.run', 'meo.pipeline.runUntilQuota',
    'meo.nav.buildTerrainGrid', 'meo.nav.planFlatCoverageRoute', 'meo.nav.teleportToCoord',
    'meo.pipeline.runTargetFarm',
  ]) {
    assert.ok(content.includes(api), `openworld_primitives guide must mention ${api}`);
  }
  assert.match(content, /retryAfterCooldown/, 'the guide must teach the cooldown deferral contract');
  assert.match(content, /resumable_daily_pipeline/);
  assert.match(content, /flat_coverage_sweep_teleport/);
  assert.match(content, /grid_shop_and_cooldown_farm/);
  // A weak Agent can also reach the section by plain keyword search (no id knowledge needed)
  assert.ok(getEngineGuide('扫购').sections.some((s) => s.id === 'openworld_primitives'));
  assert.ok(getEngineGuide('冷却').sections.some((s) => s.id === 'openworld_primitives'));

  // 2) Recipes: 3 runnable, generic, keyword-discoverable starter templates
  for (const id of ['resumable_daily_pipeline', 'flat_coverage_sweep_teleport', 'grid_shop_and_cooldown_farm']) {
    const rec = getRecipe(id);
    assert.equal(rec.ok, true, `recipe ${id} must exist`);
    assert.equal(rec.recipe.mode, 'script');
    const t = rec.recipe.template;
    assert.ok(t.script && t.script.length > 200);
    assert.ok(Array.isArray(t.params) && t.params.length > 0);
    // Every shipped recipe must be validator-clean (a weak Agent copies it verbatim).
    const res = validate({
      id: 'f_recipe', name: t.name, mode: t.mode, description: t.description,
      supports_child_session: t.supports_child_session, target: t.target,
      options: t.options || [], params: t.params || [], variables: t.variables || [],
      nodes: [], edges: [], script: t.script,
    });
    assert.equal(res.errors.length, 0, `recipe ${id} must not produce validation errors: ${res.errors.join(' | ')}`);
    assert.equal(res.warnings.length, 0, `recipe ${id} must not produce validation warnings: ${res.warnings.join(' | ')}`);
  }
  assert.ok(listRecipes('扫购').recipes.some((r) => r.id === 'grid_shop_and_cooldown_farm'));
  assert.ok(listRecipes('全覆盖').recipes.some((r) => r.id === 'flat_coverage_sweep_teleport'));
  assert.ok(listRecipes('一条龙').recipes.some((r) => r.id === 'resumable_daily_pipeline'));

  // 3) ZERO game-specific leaks in the shipped (generic) recipes
  const leaks = /星原|旅谣|新芽山谷|弗利斯|AzurPromilia|家园中枢|栗栗花|奇波|世界BOSS/;
  for (const id of ['resumable_daily_pipeline', 'flat_coverage_sweep_teleport', 'grid_shop_and_cooldown_farm']) {
    const rec = getRecipe(id).recipe;
    assert.equal(leaks.test(JSON.stringify(rec.template)), false, `recipe ${id} must stay 100% generic`);
  }
});

// ─────────────────────────── 9. real-frame OCR gate ───────────────────────────

const root = process.cwd();
const BOSS_POPUP_SHOT = path.join(root, 'data/captures/ui_audit/37_boss_pin_popup.jpg');
const HAS_FIXTURES = fs.existsSync(BOSS_POPUP_SHOT)
  && fs.existsSync(path.resolve(root, 'native/winhelper.exe'))
  && fs.existsSync(path.resolve(root, 'native/ocr-models'));
const SCRATCH_DOWNSCALE = 1200 / 1920; // audit screenshots are stored at 1200x675

function scaleRegion(region1920) {
  const [x, y, w, h] = String(region1920).split(',').map(Number);
  return `${Math.round(x * SCRATCH_DOWNSCALE)},${Math.round(y * SCRATCH_DOWNSCALE)},${Math.round(w * SCRATCH_DOWNSCALE)},${Math.round(h * SCRATCH_DOWNSCALE)}`;
}

async function ocrRegion(file, region1920, opts = {}) {
  const buf = fs.readFileSync(file);
  const imp = await winhelper.call('import_capture', { data: buf.toString('base64') }, 15000);
  assert.ok(imp?.captureId, 'import_capture must return a captureId');
  const crop = await winhelper.call('save_ocr_crop', {
    captureId: imp.captureId,
    region: region1920 ? scaleRegion(region1920) : '',
    scale: opts.scale || 2,
  }, 15000);
  const ocr = await ocrFile(crop.path, {
    offsetX: crop.offsetX,
    offsetY: crop.offsetY,
    scale: crop.scale,
    pad: crop.pad,
    keepFile: false,
    profile: opts.profile || 'accurate',
  });
  return {
    width: imp.width,
    height: imp.height,
    ok: Boolean(ocr.ok),
    error: ocr.error || '',
    lines: ocr.lines || [],
    text: (ocr.lines || []).map((l) => l.text).join(' | '),
  };
}

test('GAP-101 offline geometry: 地区首领 popup reads boss name / 本日剩余挑战次数 5/5 / 追踪 button on 37_boss_pin_popup.jpg', { skip: !HAS_FIXTURES && 'audit fixtures / winhelper / ONNX models not present' }, async () => {
  // Boss name panel header (the target registry key the farm selects bosses by)
  const name = await ocrRegion(BOSS_POPUP_SHOT, '1520,40,400,80');
  assert.equal(name.ok, true, `OCR failed: ${name.error}`);
  assert.equal(name.width, 1200, 'audit screenshot must be the stored 1200x675 downscale of 1920x1080');
  assert.match(name.text, /菜鸡/, `boss name must read 菜鸡, got "${name.text}"`);

  // Daily challenge quota line: the REAL remaining count the farm calibrates its ledger against
  const quota = await ocrRegion(BOSS_POPUP_SHOT, '1460,450,470,70');
  assert.equal(quota.ok, true, `OCR failed: ${quota.error}`);
  assert.match(quota.text, /本日剩余挑战次数/, `quota label anchor missing, got "${quota.text}"`);
  const ratio = extractRatio(quota.lines, { expectedTotal: 5, denomTolerance: 0 });
  assert.equal(ratio.found, true, `remaining-challenge ratio not parsed from "${quota.text}"`);
  assert.equal(ratio.current, 5, `expected 5/5 remaining, got ${ratio.current} from "${quota.text}"`);
  assert.equal(ratio.total, 5, `expected denominator 5, got ${ratio.total} from "${quota.text}"`);

  // `追踪` beacon button at the bottom of the popup (calibrated at 1670,995 in 1920-space)
  const track = await ocrRegion(BOSS_POPUP_SHOT, '1590,960,220,80');
  assert.equal(track.ok, true, `OCR failed: ${track.error}`);
  assert.match(track.text, /追踪/, `track button anchor must read 追踪, got "${track.text}"`);
  const btn = track.lines.find((l) => /追踪/.test(String(l.text || '')));
  assert.ok(btn, 'a 追踪 OCR line with usable coordinates is required');
  // OCR coordinates come back in 1200-space; map back to the 1920 reference frame.
  const btnX = btn.x / SCRATCH_DOWNSCALE;
  const btnY = btn.y / SCRATCH_DOWNSCALE;
  assert.ok(Math.abs(btnX - 1670) <= 90, `追踪 button x should be near 1670, got ${Math.round(btnX)}`);
  assert.ok(Math.abs(btnY - 995) <= 90, `追踪 button y should be near 995, got ${Math.round(btnY)}`);
});
