import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { StopRun } = require('../src/engine/primitives');
const { runPipeline } = require('../src/engine/pipeline');
const { runTargetFarm } = require('../src/engine/target-farm');
const { teleportToCoord } = require('../src/engine/nav/map-teleport');
const { sweepGridShop } = require('../src/engine/ui-grid-sweeper');
const { navigateTo } = require('../src/engine/ui-navigator');
const { followRoute } = require('../src/engine/route-follower');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { normalizeFlow } = require('../src/shared/flow');

function makeSilentSdk(extra = {}) {
  const logs = [];
  return {
    logs,
    log: (m, l) => logs.push({ m, l }),
    sleep: async () => {},
    checkStop: () => {},
    readDataFile: () => '',
    writeDataFile: () => {},
    ...extra,
  };
}

test('Review Fix #2: StopRun propagates immediately without retries or fake failures across pipeline / targetFarm / teleport / sweepGridShop / routeFollower', async () => {
  // 1) pipeline.run
  let pipeRuns = 0;
  let pipeCheckpoint = null;
  const pipeSdk = makeSilentSdk({
    writeDataFile: (_p, content) => { pipeCheckpoint = JSON.parse(content); },
  });
  await assert.rejects(
    () => runPipeline(pipeSdk, {
      name: 'stop_test',
      stopOnError: false,
      stages: [
        {
          id: 's1',
          retries: 3,
          onError: 'continue',
          run: async () => {
            pipeRuns += 1;
            throw new StopRun('stopped', '用户按 F10 停止');
          },
        },
        { id: 's2', run: async () => { pipeRuns += 100; } },
      ],
    }),
    (err) => err instanceof StopRun && err.status === 'stopped',
  );
  assert.equal(pipeRuns, 1, 'pipeline.run must NOT retry or advance to s2 after StopRun');
  assert.equal(pipeCheckpoint?.stages?.s1, undefined, 'pipeline checkpoint must NOT mark stopped stage as failed');

  // 2) target-farm executeTarget + readQuota
  let farmRuns = 0;
  await assert.rejects(
    () => runTargetFarm(makeSilentSdk(), {
      name: 'farm_stop',
      persist: false,
      targets: [{ id: 'b1', quota: 5 }, { id: 'b2', quota: 5 }],
      executeTarget: async () => {
        farmRuns += 1;
        throw new StopRun('stopped', 'F10');
      },
    }),
    (err) => err instanceof StopRun,
  );
  assert.equal(farmRuns, 1, 'runTargetFarm must rethrow StopRun immediately');

  await assert.rejects(
    () => runTargetFarm(makeSilentSdk(), {
      name: 'farm_probe_stop',
      persist: false,
      targets: [{ id: 'b1', quota: 5 }],
      readQuota: async () => { throw new StopRun('stopped', 'F10'); },
      executeTarget: async () => ({ ok: true }),
    }),
    (err) => err instanceof StopRun,
  );

  // 3) map-teleport
  let tpAttempts = 0;
  await assert.rejects(
    () => teleportToCoord(makeSilentSdk(), {
      target: { x: 100, y: 100 },
      maxAttempts: 4,
      openMap: async () => {
        tpAttempts += 1;
        throw new StopRun('stopped', 'F10');
      },
      confirmTeleport: async () => true,
      waitArrival: async () => true,
    }),
    (err) => err instanceof StopRun,
  );
  assert.equal(tpAttempts, 1, 'teleportToCoord must NOT retry after StopRun');

  // 4) ui-grid-sweeper (purchaseCell & filter)
  let buyAttempts = 0;
  await assert.rejects(
    () => sweepGridShop(makeSilentSdk(), {
      grid: { cols: 2, rows: 1, originX: 0, originY: 0, cellW: 50, cellH: 50 },
      purchaseRetries: 3,
      inspectCell: async ({ index }) => ({ status: 'available', key: `k${index}`, price: 10 }),
      purchaseCell: async () => {
        buyAttempts += 1;
        throw new StopRun('stopped', 'F10');
      },
    }),
    (err) => err instanceof StopRun,
  );
  assert.equal(buyAttempts, 1, 'sweepGridShop must NOT swallow StopRun in purchaseCell');

  // 5) route-follower onHopelessStuck
  const origNow = Date.now;
  let fakeTime = 500000;
  Date.now = () => fakeTime;
  try {
    const rfSdk = makeSilentSdk({
      runLoop: async (_hz, fn) => {
        for (let i = 0; i < 60; i += 1) {
          const r = await fn({ tick: i, elapsedSec: i * 0.25 });
          if (r === false) break;
        }
        return { ticks: 60, elapsedSec: 15 };
      },
      key: async () => {},
      holdKey: async () => {},
      moveRelative: async () => {},
    });
    const fakeAct = {
      setForward: async () => {},
      turn: async () => {},
      jump: async () => {},
      strafe: async () => {},
      releaseAll: async () => {},
    };
    await assert.rejects(
      () => followRoute(rfSdk, [{ x: 0, y: 0 }, { x: 0, y: -300 }], {
        hz: 10,
        headingSource: 'visual',
        actuator: fakeAct,
        maxStuckRetries: 1,
        stuckWindowSec: 1.0,
        stuckMinDistPx: 12,
        hopelessStuckCycles: 1,
        getPose: async () => {
          fakeTime += 250;
          return { found: true, state: 'tracking', x: 0, y: -20, heading: 0 };
        },
        onHopelessStuck: async () => { throw new StopRun('stopped', 'F10'); },
      }),
      (err) => err instanceof StopRun,
    );
  } finally {
    Date.now = origNow;
  }
});

test('Review Fix #3: target-farm maxTotalRuns with ready target never logs negative cooldown', async () => {
  const logs = [];
  const sdk = makeSilentSdk({ log: (m, l) => logs.push(String(m)) });
  const now = 1_700_000_000_000;
  const res = await runTargetFarm(sdk, {
    name: 'cap_log_test',
    persist: false,
    now: () => now,
    maxTotalRuns: 1,
    targets: [
      { id: 'a', quota: 2, cooldownSec: 60 },
      { id: 'b', quota: 2, cooldownSec: 60 },
    ],
    executeTarget: async () => ({ ok: true, consumed: 1, cooldownSec: 60 }),
  });
  assert.equal(res.reason, 'max_total_runs');
  const capLog = logs.find((l) => l.includes('maxTotalRuns'));
  assert.ok(capLog, 'expected maxTotalRuns warning log');
  assert.ok(!capLog.includes('还需 -'), `must not log negative cooldown, got: ${capLog}`);
});

test('Review Fix #4: ui-navigator delegates settleSec and poll sleeps to sdk.sleep', async () => {
  const sleepCalls = [];
  let screen = 'home';
  const sdk = makeSilentSdk({
    sleep: async (sec) => { sleepCalls.push(sec); },
  });
  const res = await navigateTo(sdk, {
    target: 'shop',
    pollIntervalMs: 120,
    detectCurrent: async () => screen,
    screens: {
      home: {
        transitions: {
          shop: async () => { screen = 'shop'; },
        },
      },
      shop: { settleSec: 0.5 },
    },
  });
  assert.equal(res.ok, true);
  assert.ok(sleepCalls.some((s) => Math.abs(s - 0.5) < 1e-6), `expected sdk.sleep(0.5) call, got ${JSON.stringify(sleepCalls)}`);
});

test('Review Fix #5: sandbox automatically inherits ctx.dryRun into meo.ui.sweepGridShop and meo.ui.navigateTo', async () => {
  const flow = normalizeFlow({
    id: 'flow_dry_inherit_check',
    name: 'DryRun Inherit Check',
    mode: 'script',
    script: [
      'let clicked = 0;',
      'const sw = await meo.ui.sweepGridShop({',
      '  grid: { cols: 1, rows: 1, originX: 0, originY: 0, cellW: 40, cellH: 40 },',
      '  inspectCell: async () => ({ status: "available", key: "item1", price: 10 }),',
      '  purchaseCell: async () => { clicked += 1; return { ok: true }; },',
      '});',
      'const nav = await meo.ui.navigateTo({',
      '  target: "b",',
      '  startScreen: "a",',
      '  screens: {',
      '    a: { transitions: { b: async () => { clicked += 10; } } },',
      '    b: {},',
      '  },',
      '});',
      'meo.setVar("clicked", clicked);',
      'meo.setVar("sw_dry", sw.dryRun);',
      'meo.setVar("nav_dry", nav.dryRun);',
      'meo.setVar("nav_ok", nav.ok);',
    ].join('\n'),
  });
  const host = {
    resolveFlow: () => null,
    getAssetPath: () => '',
    onEvent: () => {},
  };
  const runtime = new RunRuntime({ runId: 'run_dry_inherit', flow, dryRun: true, host });
  const executor = new Executor(runtime);
  const res = await executor.runFlow(flow);
  assert.equal(res.status, 'success', `expected success, got error: ${res.error}`);
  assert.equal(runtime.variables.clicked, 0, 'dryRun must prevent real purchase/transition clicks even without explicit opts.dryRun');
  assert.equal(runtime.variables.sw_dry, true);
  assert.equal(runtime.variables.nav_dry, true);
  assert.equal(runtime.variables.nav_ok, true);
});
