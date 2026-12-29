import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const { runSentinelGroup, validateConfig } = require('../src/engine/sentinel');
const { runScriptWorker } = require('../src/engine/script-host');
const { StopRun } = require('../src/engine/primitives');

function makeMockSdk(opts = {}) {
  const vars = { ...(opts.vars || {}) };
  let releasedKeys = 0;
  let scanCalls = 0;
  return {
    vars,
    get releasedKeys() { return releasedKeys; },
    get scanCalls() { return scanCalls; },
    checkStop() { if (opts.stopped?.()) throw new StopRun('stopped', 'user_stop'); },
    sleep: (sec) => new Promise((r) => setTimeout(r, Math.max(1, Math.round(sec * 1000)))),
    getVar: (k, fb = null) => (Object.hasOwn(vars, k) ? vars[k] : fb),
    setVar: (k, v) => { vars[k] = v; },
    log() {},
    releaseAllKeys: async () => { releasedKeys += 1; return { ok: true }; },
    scan: async (checks) => {
      scanCalls += 1;
      const results = {};
      for (const c of checks) {
        const hit = typeof opts.onScanCheck === 'function' ? opts.onScanCheck(c, scanCalls) : false;
        results[c.id] = { found: Boolean(hit), matched: Boolean(hit) };
      }
      return { results };
    },
    lastInputAgeMs: async () => ({
      ok: true,
      lastInputAgeMs: opts.humanIdleMs ?? 999999,
      humanIdleMs: opts.humanIdleMs ?? 999999,
      humanActive: (opts.humanIdleMs ?? 999999) < 500,
    }),
  };
}

test('GAP-143 sentinel config validation fails loud and dryRun returns ordered plan', async () => {
  assert.throws(() => validateConfig(null), /配置必须是对象/);
  assert.throws(() => validateConfig({ triggers: [] }), /非空数组/);
  assert.throws(() => validateConfig({ bogusKey: 1, triggers: [{ id: 'a', shouldTrigger: () => false, run: async () => {} }] }), /未知配置项/);
  assert.throws(() => validateConfig({
    triggers: [
      { id: 'dup', shouldTrigger: () => false, run: async () => {} },
      { id: 'dup', shouldTrigger: () => false, run: async () => {} },
    ],
  }), /重复的触发器/);

  const sdk = makeMockSdk();
  const dry = await runSentinelGroup(sdk, {
    hz: 20,
    dryRun: true,
    triggers: [
      { id: 'low', priority: 20, shouldTrigger: () => false, run: async () => {} },
      { id: 'high', priority: 90, shouldTrigger: () => false, run: async () => {} },
    ],
  });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.plan.triggerOrder.map((t) => t.id), ['high', 'low']);
});

test('GAP-143 shared frame bus batches sensors into 1 scan/tick, memoizes scene queries, and handles priority preemption + non-exclusive concurrency', async () => {
  let memoComputes = 0;
  let lowPreempted = false;
  let highRan = false;
  let observerRan = 0;

  const sdk = makeMockSdk({
    onScanCheck: (chk, tick) => {
      if (chk.id === 'low::s1') return tick === 1;
      if (chk.id === 'high::s2') return tick === 2;
      if (chk.id === 'obs::s3') return tick <= 2;
      return false;
    },
  });

  const rep = await runSentinelGroup(sdk, {
    name: 'companion_test',
    hz: 50,
    maxTicks: 4,
    humanYieldMs: 0,
    triggers: [
      {
        id: 'low',
        priority: 40,
        preemptible: true,
        sensors: [{ id: 's1', kind: 'color_ratio' }],
        shouldTrigger: async (frame) => {
          await frame.memo('scene_ready', async () => { memoComputes += 1; return true; });
          return frame.scan.s1.matched;
        },
        run: async (_m, ctx) => {
          // Hold lease across ticks until preempted by high-priority trigger
          for (let i = 0; i < 40; i++) {
            if (ctx.isPreempted()) return;
            await sdk.sleep(0.01);
          }
        },
        onPreempt: () => { lowPreempted = true; },
      },
      {
        id: 'high',
        priority: 100,
        sensors: [{ id: 's2', kind: 'color_ratio' }],
        shouldTrigger: async (frame) => {
          await frame.memo('scene_ready', async () => { memoComputes += 1; return true; });
          return frame.scan.s2.matched;
        },
        run: async () => {
          highRan = true;
          await sdk.sleep(0.01);
        },
      },
      {
        id: 'obs',
        priority: 10,
        exclusive: false,
        sensors: [{ id: 's3', kind: 'color_ratio' }],
        shouldTrigger: async (frame) => {
          await frame.memo('scene_ready', async () => { memoComputes += 1; return true; });
          return frame.scan.s3.matched;
        },
        run: async () => { observerRan += 1; },
      },
    ],
  });

  assert.equal(rep.ok, true);
  assert.equal(sdk.scanCalls, rep.ticks, 'must execute exactly ONE batched scan per tick across all triggers');
  assert.equal(memoComputes, rep.ticks, 'shared frame.memo must compute ONCE per tick across all triggers');
  assert.equal(lowPreempted, true, 'high-priority trigger must preempt preemptible lower-priority lease');
  assert.equal(highRan, true);
  assert.ok(observerRan >= 1, 'non-exclusive observer trigger must run without waiting for exclusive lease');
  assert.ok(sdk.releasedKeys >= 1, 'preemption/lease release must release held keys');
  assert.equal(rep.triggers.low.preemptions, 1);
  assert.equal(rep.triggers.high.fires, 1);
});

test('GAP-143 human-activity yield guard, live toggle hot-switching, and StopRun propagation', async () => {
  let humanIdle = 100; // active human (< 450ms)
  const sdk = makeMockSdk();
  const rep = await runSentinelGroup(sdk, {
    hz: 50,
    maxTicks: 4,
    humanYieldMs: 450,
    getHumanIdleMs: () => humanIdle,
    triggers: [
      {
        id: 'polite',
        priority: 50,
        yieldToHuman: true,
        shouldTrigger: () => true,
        run: async () => {},
      },
      {
        id: 'urgent',
        priority: 80,
        yieldToHuman: false,
        shouldTrigger: (frame) => frame.tick === 1,
        run: async (_m, ctx) => {
          // Live hot-disable itself after 1 fire
          ctx.setEnabled('urgent', false);
        },
      },
      {
        id: 'var_disabled',
        priority: 30,
        yieldToHuman: false,
        shouldTrigger: () => true,
        run: async () => {},
      },
    ],
    onStart: () => {
      sdk.setVar('sentinel.var_disabled.enabled', false);
    },
    onTick: (frame) => {
      if (frame.tick === 3) humanIdle = 1200; // user stops touching input -> polite trigger now allowed
    },
  });

  assert.ok(rep.triggers.polite.yielded >= 1, 'polite trigger must yield while human is active');
  assert.ok(rep.triggers.polite.fires >= 1, 'polite trigger must resume once human is idle');
  assert.equal(rep.triggers.urgent.fires, 1, 'urgent trigger should fire once then stay disabled after setEnabled(false)');
  assert.equal(rep.triggers.var_disabled.fires, 0, 'trigger disabled via sentinel.<id>.enabled var must never fire');

  // StopRun propagation
  let stopNow = false;
  const stopSdk = makeMockSdk({ stopped: () => stopNow });
  await assert.rejects(
    () => runSentinelGroup(stopSdk, {
      hz: 50,
      triggers: [{
        id: 't1',
        shouldTrigger: () => { stopNow = true; return false; },
        run: async () => {},
      }],
    }),
    (err) => err instanceof StopRun,
  );
});

test('GAP-143 native winhelper last_input_info RPC returns humanIdleMs', async () => {
  if (process.platform !== 'win32') return;
  try {
    const info = await winhelper.call('last_input_info', {}, 4000);
    assert.equal(info.ok, true);
    assert.equal(typeof info.lastInputAgeMs, 'number');
    assert.equal(typeof info.humanIdleMs, 'number');
    assert.ok(info.lastInputAgeMs >= 0);
    assert.ok(info.humanIdleMs >= 0);
  } finally {
    winhelper.shutdown();
  }
});

test('GAP-143 external live toggle propagates into isolated script-worker Sentinel Group in real time', async () => {
  const vars = {};
  const runtime = { runId: 'run_sentinel_live', setRunning() {}, runCleanupHooks: async () => {} };
  const ctx = {
    vars,
    opts: {},
    params: {},
    settings: {},
    flow: { id: 'flow_sentinel', project: 'test', target: {}, settings: {} },
    runtime,
    dryRun: false,
    checkStop() {},
    gate: async () => {},
    sleep: (sec) => new Promise((r) => setTimeout(r, Math.max(1, Math.round(sec * 1000)))),
    touchActivity() {},
    recordScriptMetric() {},
    setVar(k, v) { vars[k] = v; },
    log() {},
    emit() {},
    emitArtifact() {},
    getCoordScale() { return null; },
    effectiveInputMode() { return 'foreground'; },
    host: {
      lastInputInfo: async () => ({ ok: true, lastInputAgeMs: 5000, humanIdleMs: 5000, humanActive: false }),
    },
  };

  // Flip sentinel.live_t.enabled = true from the parent after 60ms while worker is running
  const timer = setTimeout(() => {
    vars['sentinel.live_t.enabled'] = true;
    for (const fn of (runtime._varPushListeners || [])) fn('sentinel.live_t.enabled', true);
  }, 60);

  try {
    const out = await runScriptWorker(ctx, `
      return await meo.rt.runSentinelGroup({
        hz: 50,
        maxDurationSec: 1.5,
        humanYieldMs: 0,
        triggers: [{
          id: 'live_t',
          enabled: false,
          shouldTrigger: () => true,
          run: async (_m, c) => { c.stop('toggled_on_live'); },
        }],
      });
    `, { timeoutMs: 10000 });
    assert.equal(out.ok, true);
    assert.equal(out.reason, 'toggled_on_live');
    assert.equal(out.triggers.live_t.fires, 1);
  } finally {
    clearTimeout(timer);
  }
});
