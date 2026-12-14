import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { StopRun, isStopError, sdkSleep } = require('../src/engine/primitives');
const {
  createCheckpoint,
  cycleKeyFor,
  safeCheckpointName,
  loadCheckpointJson,
  saveCheckpointJson,
} = require('../src/engine/checkpoint');
const { createTickFrame } = require('../src/engine/ui-state-machine');
const { navigateTo } = require('../src/engine/ui-navigator');
const { advancePageVerified, performPageAdvance } = require('../src/engine/ui-paginated-list');
const { sweepGridShop } = require('../src/engine/ui-grid-sweeper');
const {
  buildTerrainGrid,
  planTerrainPath,
  pickCheapestAnchor,
  createGridRouter,
} = require('../src/engine/nav/coverage-planner');
const { createMeoSdk } = require('../src/engine/sandbox');
const { validate } = require('../src/shared/validation');
const { SDK_CATALOG, VALID_MEO_SUB_PROPS } = require('../src/shared/sdk-registry');

test('primitives: isStopError and pause-aware sdkSleep', async () => {
  assert.equal(isStopError(new StopRun('stopped', 'user')), true);
  assert.equal(isStopError({ name: 'StopRun', message: 'cross-realm' }), true);
  assert.equal(isStopError(new Error('normal')), false);
  assert.equal(isStopError(null), false);

  const calls = [];
  const fakeSdk = {
    async sleep(sec) {
      calls.push(sec);
    },
  };
  await sdkSleep(fakeSdk, 0.25);
  await sdkSleep(fakeSdk, 0);
  await sdkSleep(fakeSdk, -1);
  assert.deepEqual(calls, [0.25]);

  // Fallback timer when sdk.sleep is absent
  const t0 = Date.now();
  await sdkSleep({}, 0.02);
  assert.ok(Date.now() - t0 >= 10);
});

test('checkpoint: cycleKeyFor, JSON helpers, and daily-cycle createCheckpoint reset', () => {
  const before4 = new Date(2026, 4, 10, 3, 30, 0).getTime();
  const after4 = new Date(2026, 4, 10, 4, 1, 0).getTime();
  assert.equal(cycleKeyFor(before4, 4), '2026-05-09');
  assert.equal(cycleKeyFor(after4, 4), '2026-05-10');
  assert.equal(safeCheckpointName('my/bad:name*?', 'fallback'), 'my_bad_name__');

  const files = new Map();
  const memSdk = {
    readDataFile(p) { return files.get(p) ?? null; },
    writeDataFile(p, content) { files.set(p, content); },
  };
  assert.deepEqual(saveCheckpointJson(memSdk, 'a.json', { x: 1 }), { ok: true });
  assert.deepEqual(loadCheckpointJson(memSdk, 'a.json'), { x: 1 });

  const cpDay1 = createCheckpoint(memSdk, 'daily_job', { resetHour: 4, now: before4 });
  cpDay1.markDone('stage1');
  assert.equal(cpDay1.isDone('stage1'), true);
  assert.equal(cpDay1.summary().cycleKey, '2026-05-09');

  // Same cycle restores
  const cpDay1Again = createCheckpoint(memSdk, 'daily_job', { resetHour: 4, now: before4 + 60000 });
  assert.equal(cpDay1Again.isDone('stage1'), true);

  // Next cycle auto-resets
  const cpDay2 = createCheckpoint(memSdk, 'daily_job', { resetHour: 4, now: after4 });
  assert.equal(cpDay2.isDone('stage1'), false);
  assert.equal(cpDay2.summary().cycleKey, '2026-05-10');
});

test('ui-navigator shares one lazy createTickFrame per classifyOnce pass', async () => {
  assert.equal(typeof createTickFrame, 'function');
  let captures = 0;
  let seq = 0;
  const sdk = {
    capture: async () => {
      captures += 1;
      return { captureId: captures };
    },
    ocr: async (region) => [{ text: `mock_${region}` }],
    sleep: async () => {},
    log: () => {},
  };

  let loadingCapId = -1;
  let detectCapId = -1;
  const res = await navigateTo(sdk, {
    target: 'shop',
    screens: {
      home: {
        transitions: {
          shop: async () => { seq = 1; },
        },
      },
      shop: {},
    },
    isLoading: async (ctx) => {
      assert.ok(ctx.frame && typeof ctx.frame.capture === 'function');
      const cap = await ctx.frame.capture();
      if (seq === 0) loadingCapId = cap.captureId;
      return false;
    },
    detectCurrent: async (ctx) => {
      const cap = await ctx.frame.capture();
      if (seq === 0) detectCapId = cap.captureId;
      return seq === 0 ? 'home' : 'shop';
    },
    pollIntervalMs: 20,
    transitionTimeoutSec: 1,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reached, 'shop');
  // Both isLoading and detectCurrent shared the exact same captureId on tick 1
  assert.equal(loadingCapId, detectCapId);
  // Only 2 total captures: tick 1 (home) + tick 2 (shop), NOT 4!
  assert.equal(captures, 2);
});

test('ui-paginated-list advancePageVerified is shared by ui-grid-sweeper and rethrows StopRun', async () => {
  let drags = 0;
  let capId = 0;
  const sdk = {
    capture: async () => ({ captureId: ++capId }),
    drag: async () => { drags += 1; },
    sleep: async () => {},
    regionDiff: async () => ({ meanDiff: drags >= 2 ? 12.0 : 0.4 }),
    log: () => {},
  };

  const adv = await advancePageVerified(sdk, {
    advance: { type: 'drag', x1: 900, y1: 500, x2: 200, y2: 500 },
    settleSec: 0.05,
    retryAdvance: 2,
    minAdvanceDiff: 2.0,
  });
  assert.equal(adv.advanced, true);
  assert.equal(adv.attempts, 2);
  assert.equal(drags, 2);

  // StopRun inside capture/regionDiff must propagate
  const stopSdk = {
    capture: async () => { throw new StopRun('stopped', 'abort'); },
    regionDiff: async () => ({ meanDiff: 10 }),
  };
  await assert.rejects(
    () => advancePageVerified(stopSdk, { advance: async () => {} }),
    (e) => isStopError(e),
  );

  // sweepGridShop uses advancePageVerified across 2 pages
  let pageAdvances = 0;
  const sweepRes = await sweepGridShop(
    {
      capture: async () => ({ captureId: ++capId }),
      regionDiff: async () => ({ meanDiff: 15 }),
      sleep: async () => {},
      log: () => {},
    },
    {
      grid: { cols: 1, rows: 1, originX: 10, originY: 10, cellW: 50, cellH: 50 },
      maxPages: 2,
      inspectCell: async ({ page }) => ({ status: 'available', key: `item_${page}` }),
      purchaseCell: async () => ({ ok: true, spend: 10 }),
      advance: async () => { pageAdvances += 1; },
    },
  );
  assert.equal(sweepRes.ok, true);
  assert.equal(sweepRes.purchased, 2);
  assert.equal(pageAdvances, 1);
  assert.equal(typeof performPageAdvance, 'function');
});

test('GAP-97 exposed kernel: planTerrainPath detours cliff and pickCheapestAnchor beats closer cliff-blocked anchor', () => {
  // Build a 1024x1024 terrain grid with a high cliff wall at x in [448, 576], y in [0, 768],
  // leaving a flat saddle passage at y in [768, 1024].
  const samples = [];
  for (let y = 32; y < 1024; y += 64) {
    for (let x = 32; x < 1024; x += 64) {
      const isWall = x >= 448 && x <= 576 && y <= 768;
      samples.push({ x, y, z: isWall ? 200 : 10 });
    }
  }
  const grid = buildTerrainGrid({
    worldSize: 1024,
    cellPx: 64,
    elevationSamples: samples,
    cliffThresholdZ: 20,
  });

  // Point-to-point path across the wall should detour south through the flat saddle (y > 768)
  const pathRes = planTerrainPath({
    terrainGrid: grid,
    from: { x: 256, y: 256 },
    to: { x: 768, y: 256 },
    cliffThresholdZ: 20,
    metersPerPixel: 0.5,
  });
  assert.equal(pathRes.ok, true);
  assert.equal(pathRes.reachable, true);
  assert.ok(pathRes.points.length >= 2);
  assert.equal(pathRes.cliffCells, 0, 'A* must detour through the flat south saddle instead of crossing the 190m cliff');
  assert.equal(pathRes.stats.steepSegmentCount, 0);
  assert.ok(pathRes.points.some((p) => p.y > 750), 'detour path must dip into the south saddle');
  assert.ok(pathRes.stats.totalLengthMeters > 0);

  // Pick cheapest anchor for target (768, 256):
  // - anchor_near is across the cliff at (384, 256) (euclid=384px, must detour ~1400px around the cliff!)
  // - anchor_flat is on the same plateau at (768, 700) (euclid=444px, straight flat walk!)
  const anchors = [
    { id: 'near_across_cliff', name: 'AcrossCliff', x: 384, y: 256 },
    { id: 'flat_same_side', name: 'SameSideFlat', x: 768, y: 700 },
  ];
  const pick = pickCheapestAnchor({
    terrainGrid: grid,
    anchors,
    target: { x: 768, y: 256 },
    cliffThresholdZ: 20,
    topK: 4,
  });
  assert.equal(pick.ok, true);
  assert.equal(pick.euclideanNearest.id, 'near_across_cliff');
  assert.equal(pick.anchor.id, 'flat_same_side');
  assert.equal(pick.changedFromEuclidean, true);
  assert.equal(pick.cliffCells, 0);
  assert.equal(pick.candidates.length, 2);

  // Fail-Loud checks
  assert.throws(() => planTerrainPath({ terrainGrid: grid, from: null, to: { x: 100, y: 100 } }), /from/);
  assert.throws(() => pickCheapestAnchor({ terrainGrid: grid, anchors: [], target: { x: 100, y: 100 } }), /anchors/);
  assert.equal(typeof createGridRouter, 'function');
});

test('No Dark Features: planTerrainPath and pickCheapestAnchor are wired in sandbox, registry, and validation', () => {
  assert.ok(VALID_MEO_SUB_PROPS.nav.has('planTerrainPath'));
  assert.ok(VALID_MEO_SUB_PROPS.nav.has('pickCheapestAnchor'));
  assert.ok(SDK_CATALOG.some((e) => e.name === 'meo.nav.planTerrainPath'));
  assert.ok(SDK_CATALOG.some((e) => e.name === 'meo.nav.pickCheapestAnchor'));

  const { sdk } = createMeoSdk({
    runId: 'test',
    flow: { id: 'f1', name: 'f1' },
    vars: {},
    log: () => {},
    checkStop: () => {},
  });
  assert.equal(typeof sdk.nav.planTerrainPath, 'function');
  assert.equal(typeof sdk.nav.pickCheapestAnchor, 'function');

  // Static validation catches missing required args and typo `anchor:`
  const badFlow = {
    id: 'bad',
    name: 'bad',
    mode: 'script',
    script: `
      const a = meo.nav.planTerrainPath({ terrainGrid: g });
      const b = meo.nav.pickCheapestAnchor({ terrainGrid: g, anchor: tps, target: p });
    `,
    nodes: [{ id: 's', type: 'control.start' }],
    edges: [],
  };
  const { errors } = validate(badFlow);
  assert.ok(errors.some((m) => m.includes('planTerrainPath') && m.includes('from')));
  assert.ok(errors.some((m) => m.includes('pickCheapestAnchor') && m.includes('anchors')));
});
