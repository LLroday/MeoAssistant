import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  runPipeline,
  runUntilQuota,
  cycleKeyFor,
  stableSignature,
  normalizeStages,
} = require('../src/engine/pipeline.js');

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

test('GAP-98 cycleKeyFor: resetHour rolls the daily cycle key back before the reset point', () => {
  // 2026-03-10 02:30 local time is still inside the "2026-03-09" cycle when resetHour = 4
  const beforeReset = new Date(2026, 2, 10, 2, 30, 0).getTime();
  const afterReset = new Date(2026, 2, 10, 5, 0, 0).getTime();
  assert.equal(cycleKeyFor(beforeReset, 4), '2026-03-09');
  assert.equal(cycleKeyFor(afterReset, 4), '2026-03-10');
  // resetHour = 0 => plain calendar day
  assert.equal(cycleKeyFor(beforeReset, 0), '2026-03-10');
});

test('GAP-98 pipeline.run: executes stages in order, persists checkpoints and reports a unified summary', async () => {
  const sdk = makeMemorySdk();
  const order = [];
  const report = await runPipeline(sdk, {
    name: 'daily_demo',
    checkpointPath: 'pipeline/daily_demo.json',
    now: new Date(2026, 2, 10, 9, 0, 0).getTime(),
    stages: [
      { id: 'login', run: async () => { order.push('login'); return { ok: true }; } },
      { id: 'harvest', run: async (ctx) => { order.push('harvest'); return { crops: 12, from: ctx.cycleKey }; } },
      { id: 'shop', run: async (ctx) => { order.push('shop'); return { spent: 320, prev: ctx.results.harvest.crops }; } },
      { id: 'disabled_stage', enabled: false, run: async () => { order.push('disabled'); } },
    ],
  });

  assert.deepEqual(order, ['login', 'harvest', 'shop']);
  assert.equal(report.ok, true);
  assert.equal(report.cycleKey, '2026-03-10');
  assert.deepEqual(report.completed, ['login', 'harvest', 'shop']);
  assert.deepEqual(report.skipped, ['disabled_stage']);
  assert.deepEqual(report.failed, []);
  assert.equal(report.stages.length, 4);
  assert.equal(report.results.harvest.crops, 12);
  assert.equal(report.results.harvest.from, '2026-03-10');
  assert.equal(report.results.shop.prev, 12);
  assert.equal(report.stages.find((s) => s.id === 'disabled_stage').reason, 'disabled');
  assert.ok(Number.isFinite(report.durationMs));
  assert.equal(report.checkpointError, '');

  // Checkpoint persisted with per-stage status, elapsed time and result data
  const saved = JSON.parse(sdk.files['pipeline/daily_demo.json']);
  assert.equal(saved.cycleKey, '2026-03-10');
  assert.equal(saved.stages.harvest.status, 'completed');
  assert.equal(saved.stages.harvest.result.crops, 12);
  assert.ok(saved.stages.harvest.elapsedMs >= 0);
  assert.equal(saved.stages.disabled_stage.status, 'skipped');
});

test('GAP-98 pipeline.run: resume skips completed stages inside the same cycle, and a new cycle resets them', async () => {
  const sdk = makeMemorySdk();
  const ran = [];
  const stageDefs = () => [
    { id: 'a', run: async () => { ran.push('a'); } },
    { id: 'b', run: async () => { ran.push('b'); } },
  ];

  const first = await runPipeline(sdk, {
    name: 'resume_demo',
    checkpointPath: 'pipeline/resume_demo.json',
    now: new Date(2026, 2, 10, 9, 0, 0).getTime(),
    stages: stageDefs(),
  });
  assert.deepEqual(first.completed, ['a', 'b']);
  assert.deepEqual(ran, ['a', 'b']);

  // Same cycle, resume enabled => everything already completed, nothing re-runs
  ran.length = 0;
  const second = await runPipeline(sdk, {
    name: 'resume_demo',
    checkpointPath: 'pipeline/resume_demo.json',
    now: new Date(2026, 2, 10, 21, 0, 0).getTime(),
    stages: stageDefs(),
  });
  assert.deepEqual(ran, []);
  assert.deepEqual(second.skipped, ['a', 'b']);
  assert.equal(second.stages.every((s) => s.reason === 'already_completed'), true);
  assert.equal(second.ok, true);

  // resume: false forces a full re-run even inside the same cycle
  ran.length = 0;
  const forced = await runPipeline(sdk, {
    name: 'resume_demo',
    checkpointPath: 'pipeline/resume_demo.json',
    now: new Date(2026, 2, 10, 22, 0, 0).getTime(),
    resume: false,
    stages: stageDefs(),
  });
  assert.deepEqual(ran, ['a', 'b']);
  assert.deepEqual(forced.skipped, []);

  // Crossing the resetHour (04:00) starts a brand-new cycle => stages re-run
  ran.length = 0;
  const nextCycle = await runPipeline(sdk, {
    name: 'resume_demo',
    checkpointPath: 'pipeline/resume_demo.json',
    now: new Date(2026, 2, 11, 2, 30, 0).getTime(), // 02:30 still belongs to 03-10 => skipped
    stages: stageDefs(),
  });
  assert.equal(nextCycle.cycleKey, '2026-03-10');
  assert.deepEqual(ran, []);

  ran.length = 0;
  const afterReset = await runPipeline(sdk, {
    name: 'resume_demo',
    checkpointPath: 'pipeline/resume_demo.json',
    now: new Date(2026, 2, 11, 5, 0, 0).getTime(),
    stages: stageDefs(),
  });
  assert.equal(afterReset.cycleKey, '2026-03-11');
  assert.deepEqual(ran, ['a', 'b']);
  assert.deepEqual(afterReset.skipped, []);
  assert.ok(sdk.logs.some((l) => /新周期/.test(l.msg)));
});

test('GAP-98 pipeline.run: stage retries, timeoutSec and onError continue/abort policies', async () => {
  const sdk = makeMemorySdk();

  // retries: 2 => attempts 1,2 fail, attempt 3 succeeds
  let attempts = 0;
  const retried = await runPipeline(sdk, {
    name: 'retry_demo',
    persist: false,
    stages: [
      { id: 'flaky', retries: 2, run: async () => { attempts += 1; if (attempts < 3) throw new Error('boom'); return { ok: true }; } },
    ],
  });
  assert.equal(attempts, 3);
  assert.deepEqual(retried.completed, ['flaky']);
  assert.equal(retried.stages[0].attempts, 3);
  assert.equal(retried.ok, true);

  // timeoutSec must abort a hanging stage and be reported as a failure
  const timedOut = await runPipeline(sdk, {
    name: 'timeout_demo',
    persist: false,
    stages: [
      { id: 'hang', timeoutSec: 0.05, run: () => new Promise((resolve) => setTimeout(() => resolve('late'), 400)) },
    ],
  });
  assert.deepEqual(timedOut.failed, ['hang']);
  assert.match(timedOut.stages[0].error, /超时/);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.aborted, true); // stopOnError defaults to true => abort

  // onError: 'continue' keeps the pipeline running past the failed stage
  const continued = await runPipeline(sdk, {
    name: 'continue_demo',
    persist: false,
    stages: [
      { id: 'bad', onError: 'continue', run: async () => { throw new Error('nope'); } },
      { id: 'good', run: async () => ({ ok: true }) },
    ],
  });
  assert.deepEqual(continued.failed, ['bad']);
  assert.deepEqual(continued.completed, ['good']);
  assert.equal(continued.aborted, false);
  assert.equal(continued.ok, false);

  // onError: 'abort' stops the remaining stages even when stopOnError is false
  const ran = [];
  const aborted = await runPipeline(sdk, {
    name: 'abort_demo',
    persist: false,
    stopOnError: false,
    stages: [
      { id: 'bad', onError: 'abort', run: async () => { throw new Error('nope'); } },
      { id: 'never', run: async () => { ran.push('never'); } },
    ],
  });
  assert.deepEqual(ran, []);
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.stages.find((s) => s.id === 'never').status, 'pending');
});

test('GAP-98 pipeline.run: verifyDone() lets a stage self-report "already done" without touching the checkpoint', async () => {
  const sdk = makeMemorySdk();
  let ran = 0;
  const report = await runPipeline(sdk, {
    name: 'verify_done_demo',
    persist: false,
    stages: [
      { id: 'claimed', verifyDone: async () => true, run: async () => { ran += 1; } },
      { id: 'pending', verifyDone: async () => false, run: async () => { ran += 1; } },
    ],
  });
  assert.equal(ran, 1);
  assert.deepEqual(report.skipped, ['claimed']);
  assert.equal(report.stages.find((s) => s.id === 'claimed').reason, 'verify_done');
  assert.deepEqual(report.completed, ['pending']);

  // A throwing verifyDone must not kill the pipeline
  const resilient = await runPipeline(sdk, {
    name: 'verify_done_throws',
    persist: false,
    stages: [
      { id: 'broken_verify', verifyDone: async () => { throw new Error('cannot read'); }, run: async () => ({ ok: true }) },
    ],
  });
  assert.deepEqual(resilient.completed, ['broken_verify']);
  assert.ok(sdk.logs.some((l) => /verifyDone 抛出异常/.test(l.msg)));
});

test('GAP-98 pipeline.run: Fail-Loud on empty stages, missing run callback, duplicate ids and illegal onError', async () => {
  const sdk = makeMemorySdk();
  await assert.rejects(() => runPipeline(sdk, { name: 'x', stages: [] }), /非空的 stages 数组/);
  await assert.rejects(() => runPipeline(sdk, { name: 'x', stages: 'nope' }), /非空的 stages 数组/);
  await assert.rejects(() => runPipeline(sdk, { name: 'x', stages: [{ id: 'a' }] }), /缺少 run 回调函数/);
  await assert.rejects(
    () => runPipeline(sdk, { name: 'x', stages: [{ id: 'a', run: async () => {} }, { id: 'a', run: async () => {} }] }),
    /id「a」重复/,
  );
  await assert.rejects(
    () => runPipeline(sdk, { name: 'x', stages: [{ id: 'a', onError: 'ignore', run: async () => {} }] }),
    /onError 非法/,
  );
  await assert.rejects(
    () => runPipeline(sdk, { name: 'x', stages: [{ id: 'a', verifyDone: 'yes', run: async () => {} }] }),
    /verifyDone 必须是函数/,
  );
  assert.equal(normalizeStages([{ run: async () => {} }])[0].id, 'stage_1');
});

test('GAP-98 pipeline.run: reports checkpoint write failures instead of silently losing resume state', async () => {
  const sdk = makeMemorySdk();
  sdk.writeDataFile = () => { throw new Error('磁盘只读'); };
  const report = await runPipeline(sdk, {
    name: 'persist_fail',
    checkpointPath: 'pipeline/persist_fail.json',
    now: new Date(2026, 2, 10, 9, 0, 0).getTime(),
    stages: [{ id: 'a', run: async () => ({ ok: true }) }],
  });
  assert.deepEqual(report.completed, ['a']);
  assert.match(report.checkpointError, /磁盘只读/);
  assert.ok(sdk.logs.some((l) => l.level === 'warn' && /断点写入失败/.test(l.msg)));
});

test('GAP-98 runUntilQuota: drains a quota to completion and returns reason "done"', async () => {
  const sdk = makeMemorySdk();
  let stamina = 50;
  const ticks = [];
  const res = await runUntilQuota(sdk, {
    name: 'spend_stamina',
    maxIterations: 10,
    stuckLimit: 3,
    readState: async () => stamina,
    isDone: async (n) => n < 20,
    step: async () => { stamina -= 20; },
    onTick: async ({ iteration }) => { ticks.push(iteration); },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'done');
  // iter1 read 50 → step → 30 ; iter2 read 30 → step → 10 ; iter3 read 10 => isDone
  assert.equal(res.iterations, 3);
  assert.deepEqual(ticks, [1, 2]);
  assert.equal(stamina, 10);
  assert.ok(sdk.stopChecks > 0, 'checkStop must be polled every iteration');
});

test('GAP-98 runUntilQuota: circuit-breaks with reason "stuck" when the state stops making progress', async () => {
  const sdk = makeMemorySdk();
  let calls = 0;
  const res = await runUntilQuota(sdk, {
    name: 'stuck_demo',
    maxIterations: 20,
    stuckLimit: 3,
    readState: async () => ({ remaining: 100 }),
    isDone: async (s) => s.remaining <= 0,
    step: async () => { calls += 1; }, // never changes the state
  });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stuck');
  assert.equal(res.stuckStreak, 3);
  assert.equal(res.iterations, 4); // iter1 establishes the baseline signature, iters 2..4 repeat it
  assert.equal(calls, 3);
  assert.ok(sdk.logs.some((l) => l.level === 'error' && /熔断退出/.test(l.msg)));
});

test('GAP-98 runUntilQuota: maxIterations bound, custom progressKey and Fail-Loud argument checks', async () => {
  const sdk = makeMemorySdk();
  let n = 0;
  const limited = await runUntilQuota(sdk, {
    name: 'bounded',
    maxIterations: 3,
    stuckLimit: 5,
    readState: async () => {
      n += 1; // state always changes => never "stuck", so only maxIterations can stop it
      return { counter: n };
    },
    isDone: async () => false,
    step: async () => {},
  });
  assert.equal(limited.ok, false);
  assert.equal(limited.reason, 'max_iterations');
  assert.equal(limited.iterations, 3);

  // progressKey ignores volatile fields so a ticking timestamp is not mistaken for progress
  let ts = 0;
  let real = 0;
  const keyed = await runUntilQuota(sdk, {
    name: 'keyed',
    maxIterations: 30,
    stuckLimit: 2,
    readState: async () => ({ ts: (ts += 1), real }),
    isDone: async () => false,
    progressKey: (s) => String(s.real),
    step: async () => {},
  });
  assert.equal(keyed.reason, 'stuck');
  assert.equal(keyed.stuckStreak, 2);

  await assert.rejects(() => runUntilQuota(sdk, { isDone: async () => true, step: async () => {} }), /readState\(\)/);
  await assert.rejects(() => runUntilQuota(sdk, { readState: async () => 1, step: async () => {} }), /isDone\(state\)/);
  await assert.rejects(() => runUntilQuota(sdk, { readState: async () => 1, isDone: async () => true }), /step\(state, ctx\)/);
  await assert.rejects(
    () => runUntilQuota(sdk, { readState: async () => 1, isDone: async () => true, step: async () => {}, progressKey: 'x' }),
    /progressKey 必须是函数/,
  );
});

test('GAP-98 stableSignature: is key-order independent and tolerant of nested/volatile structures', () => {
  assert.equal(stableSignature({ a: 1, b: 2 }), stableSignature({ b: 2, a: 1 }));
  assert.notEqual(stableSignature({ a: 1 }), stableSignature({ a: 2 }));
  assert.equal(stableSignature([1, [2, { c: 3 }]]), '[1,[2,{"c":3}]]');
  const circular = { a: 1 };
  circular.self = circular;
  assert.match(stableSignature(circular), /circular/);
});
