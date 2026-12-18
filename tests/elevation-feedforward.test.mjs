import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildTerrainGrid, createElevationSampler } = require('../src/engine/nav/terrain-grid');
const { createAltitudeController } = require('../src/engine/nav/altitude-controller');
const { followRoute } = require('../src/engine/route-follower');
const { createMeoSdk } = require('../src/engine/sandbox');
const { VALID_MEO_SUB_PROPS, searchSdk } = require('../src/shared/sdk-registry');

test('createElevationSampler: sparse cells IDW interpolation, dense grid bilinear, points array, and Fail-Loud', () => {
  // 1) Fail-Loud checks
  assert.throws(() => createElevationSampler(null), /DEM 数据源/);
  assert.throws(() => createElevationSampler({ cells: [] }), /有效高程点/);
  const flatNoElevGrid = buildTerrainGrid({ worldSize: 512, cellPx: 64 });
  assert.throws(() => createElevationSampler(flatNoElevGrid), /hasElevation=false/);

  // 2) Sparse cells (same schema as terrain/*_elevation_grid.json)
  const sparse = {
    worldSize: 1024,
    cellPx: 64,
    cells: [
      { x: 96, y: 96, z: 100, spread: 2 },
      { x: 160, y: 96, z: 140, spread: 4 },
      { x: 224, y: 96, z: 180, spread: 6 },
      { x: 288, y: 96, z: 180, spread: 2 },
    ],
  };
  const s = createElevationSampler(sparse);
  assert.equal(s.sourceKind, 'sparse_cells');
  assert.equal(s.count, 4);
  assert.equal(s.minZ, 100);
  assert.equal(s.maxZ, 180);

  const atExact = s.sample(96, 96);
  assert.equal(atExact.found, true);
  assert.ok(Math.abs(atExact.z - 100) < 3, `expected ~100 near (96,96), got ${atExact.z}`);

  const mid = s.sample(128, 96);
  assert.equal(mid.found, true);
  assert.ok(mid.z > 110 && mid.z < 130, `expected interpolated ~120 at midpoint, got ${mid.z}`);

  const farAway = s.sample(900, 900);
  assert.equal(farAway.found, false);
  assert.equal(farAway.z, null);

  // 3) sampleAlongPath catches upcoming ridge crest
  const pathProfile = s.sampleAlongPath(
    [[160, 96], [288, 96]],
    0,
    96,
    96,
    [60, 140, 220],
  );
  assert.equal(pathProfile.found, true);
  assert.ok(pathProfile.zMaxAhead > 170, `expected ridge crest >170, got ${pathProfile.zMaxAhead}`);
  assert.ok(pathProfile.maxDeltaUp > 65, `expected positive climb delta >65, got ${pathProfile.maxDeltaUp}`);

  // 4) Dense buildTerrainGrid bilinear interpolation
  const denseGrid = buildTerrainGrid({
    worldSize: 512,
    cellPx: 64,
    elevationSamples: [
      { x: 32, y: 32, z: 10 },
      { x: 96, y: 32, z: 50 },
      { x: 32, y: 96, z: 10 },
      { x: 96, y: 96, z: 50 },
    ],
  });
  const ds = createElevationSampler(denseGrid);
  assert.equal(ds.sourceKind, 'dense_grid');
  const dMid = ds.sample(64, 64);
  assert.equal(dMid.found, true);
  assert.ok(Math.abs(dMid.z - 30) < 2, `expected bilinear ~30, got ${dMid.z}`);

  // 5) Plain point array (including cross-realm VM array)
  const vmPts = vm.runInNewContext('[{ x: 32, y: 32, z: 20 }, { x: 34, y: 34, z: 40 }, { x: 96, y: 32, z: 60 }]');
  const ps = createElevationSampler(vmPts, { cellPx: 64 });
  assert.equal(ps.sourceKind, 'points');
  assert.equal(ps.count, 2);
  assert.ok(Math.abs(ps.sampleZ(33, 33) - 30) < 5);
});

test('createAltitudeController: DEM feedforward climb, valley descent with hysteresis, anchor reset, and visual pre-climb', () => {
  const ctrl = createAltitudeController({
    enabled: true,
    upRateMps: 10,
    downRateMps: 10,
    forwardClimbGain: 1.5,
    demTargetAglM: 20,
    demClimbMarginM: 8,
    demDescendMarginM: 15,
    demDescendAheadGuardM: 6,
    demCooldownMs: 1000,
    initialAglM: 15,
    visualPreClimb: true,
    visualPreClimbMs: 450,
    visualPreClimbTicks: 2,
    visualPreClimbCooldownMs: 1200,
  });

  // Ground z=100 -> initial estWorldZ = 115. Ahead cliff rises to z=155 -> target=175, deficit=60m -> dem_climb!
  const t0 = 10_000;
  const climbPlan = ctrl.evaluateFeedforward({
    zNow: 100,
    zAheadMax: 155,
    moving: true,
    inVerticalMove: false,
    stuckCount: 0,
    now: t0,
    lastRecoveryAt: 0,
  });
  assert.ok(climbPlan, 'expected dem_climb before cliff');
  assert.equal(climbPlan.action, 'dem_climb');
  assert.ok(climbPlan.durationMs >= 200 && climbPlan.durationMs <= 950);
  ctrl.recordDemAction(climbPlan.action, climbPlan.durationMs, t0);
  assert.equal(ctrl.demClimbs, 1);
  assert.ok(ctrl.estWorldZ > 125, `estWorldZ should increase after climb, got ${ctrl.estWorldZ}`);

  // Cooldown suppresses immediate repeat
  const blocked = ctrl.evaluateFeedforward({
    zNow: 100,
    zAheadMax: 160,
    moving: true,
    inVerticalMove: false,
    stuckCount: 0,
    now: t0 + 500,
    lastRecoveryAt: 0,
  });
  assert.equal(blocked, null);

  // Hysteresis check: currently high over a narrow dip (zNow=100, estWorldZ=180),
  // BUT another cliff rises right ahead (zAheadMax=160) -> MUST NOT descend!
  ctrl.resetElevationAnchor(100, 80); // estWorldZ = 180
  const noDive = ctrl.evaluateFeedforward({
    zNow: 100,
    zAheadMax: 160,
    moving: true,
    inVerticalMove: false,
    stuckCount: 0,
    now: t0 + 3000,
    lastRecoveryAt: 0,
  });
  assert.equal(noDive, null, 'must not dive right before an upcoming cliff');

  // Now after clearing ridge into a wide valley (zNow=100, zAheadMax=105, estWorldZ=180) -> dem_descend!
  const descPlan = ctrl.evaluateFeedforward({
    zNow: 100,
    zAheadMax: 105,
    moving: true,
    inVerticalMove: false,
    stuckCount: 0,
    now: t0 + 3000,
    lastRecoveryAt: 0,
  });
  assert.ok(descPlan, 'expected dem_descend over wide valley');
  assert.equal(descPlan.action, 'dem_descend');
  ctrl.recordDemAction(descPlan.action, descPlan.durationMs, t0 + 3000);
  assert.equal(ctrl.demDescents, 1);
  assert.ok(ctrl.estWorldZ < 180);

  // Visual pre-climb: requires 2 consecutive ticks of center occluded + top open
  ctrl.observeProbe({
    probe: { hasPrev: true, openness: { left: 0.4, center: 0.28, right: 0.4, top: 0.72 }, centerOccluded: false },
    moving: true,
    inVerticalMove: false,
    now: t0 + 5000,
    probeDtSec: 0.2,
    recentMinimapMoved: 20,
    recentMinimapDtSec: 0.5,
    lastRecoveryAt: 0,
  });
  assert.equal(ctrl.evaluateVisualPreClimb({ moving: true, inVerticalMove: false, stuckCount: 0, now: t0 + 5000 }), null);

  ctrl.observeProbe({
    probe: { hasPrev: true, openness: { left: 0.4, center: 0.25, right: 0.4, top: 0.75 }, centerOccluded: false },
    moving: true,
    inVerticalMove: false,
    now: t0 + 5200,
    probeDtSec: 0.2,
    recentMinimapMoved: 20,
    recentMinimapDtSec: 0.5,
    lastRecoveryAt: 0,
  });
  const vp = ctrl.evaluateVisualPreClimb({ moving: true, inVerticalMove: false, stuckCount: 0, now: t0 + 5200 });
  assert.ok(vp, 'expected visual_pre_climb on 2nd consecutive tick');
  assert.equal(vp.action, 'visual_pre_climb');
  assert.equal(vp.durationMs, 450);
  ctrl.recordVisualPreClimb(vp.durationMs, t0 + 5200);
  assert.equal(ctrl.visualPreClimbs, 1);
});

test('followRoute: end-to-end DEM cliff climb + valley descent and visual pre-climb while flying forward', async () => {
  const calls = { ascend: [], descend: [], adjustEvents: [] };
  let x = 0;
  let moving = false;

  const mockSdk = {
    log: () => {},
    sleep: async () => {},
    key: async () => {},
    moveRelative: async () => {},
    runLoop: async (_hz, tickFn) => {
      let stopped = false;
      let reason = 'completed';
      let ticks = 0;
      const state = {
        tick: 0,
        stop: (r = 'stopped') => { stopped = true; reason = r; },
      };
      for (let i = 0; i < 60 && !stopped; i += 1) {
        ticks += 1;
        state.tick = ticks;
        if (moving) x += 35;
        await tickFn(state);
      }
      return { ok: true, ticks, elapsedSec: ticks * 0.1, reason };
    },
  };

  const mockActuator = {
    preset: 'flight_3d',
    setForward: async (want) => { moving = Boolean(want); return { ok: true }; },
    steerYaw: async () => {},
    adjustPitch: async () => {},
    ascend: async (opts) => { calls.ascend.push({ ...opts, x, wasMoving: moving }); },
    descend: async (opts) => { calls.descend.push({ ...opts, x, wasMoving: moving }); },
    reverse: async () => {},
    releaseAll: async () => { moving = false; },
  };

  // Terrain profile: flat 100m (x=0..180), high plateau 190m (x=200..450), deep valley 80m (x=500..900)
  const sampleElevation = (px) => {
    if (px < 190) return 100;
    if (px < 460) return 190;
    return 80;
  };

  let probeStep = 0;
  const res = await followRoute(mockSdk, [[0, 0], [300, 0], [600, 0], [900, 0]], {
    flightMode: true,
    hz: 10,
    arriveRadiusPx: 40,
    headingSource: 'visual',
    actuator: mockActuator,
    altitudeControl: false, // isolate GAP-103 proactive controls
    sampleElevation,
    demCooldownMs: 300, // short cooldown for fast synthetic tick test (wait: Date.now() ticks fast, so use small step)
    initialAglM: 15,
    demTargetAglM: 20,
    demClimbMarginM: 8,
    demDescendMarginM: 12,
    visualPreClimb: true,
    visualPreClimbTicks: 2,
    visualPreClimbCooldownMs: 400,
    visualProbeEvery: 1,
    getPose: async () => {
      // Advance real clock slightly only when needed? Instead sleep 20ms would slow test;
      // wait — evaluateFeedforward checks Date.now(), so let's keep test fast (~350ms total) with tiny real delay in getPose.
      await new Promise((r) => setTimeout(r, 15));
      return { found: true, x, y: 0, heading: 90 };
    },
    forwardProbe: async () => {
      probeStep += 1;
      // Inject an unmapped ridge visual cue around x=700..780
      const wallAhead = x >= 680 && x <= 780;
      return {
        ok: true,
        hasPrev: probeStep > 1,
        flowMag: 2.0,
        botFlowMag: 1.5,
        stalledByFlow: false,
        centerOccluded: false,
        openness: wallAhead
          ? { left: 0.4, center: 0.22, right: 0.4, top: 0.80 }
          : { left: 0.7, center: 0.75, right: 0.7, top: 0.85 },
      };
    },
    onAltitudeAdjust: (ev) => { calls.adjustEvents.push(ev); },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'arrived');
  assert.ok(res.demClimbs >= 1, `expected >=1 DEM climb before plateau, got ${res.demClimbs}`);
  assert.ok(res.demDescents >= 1, `expected >=1 DEM descent in valley, got ${res.demDescents}`);
  assert.ok(res.visualPreClimbs >= 1, `expected >=1 visual pre-climb, got ${res.visualPreClimbs}`);
  // Verify DEM climb fired BEFORE reaching the cliff wall at x=190 AND while moving forward!
  const firstDemClimb = calls.ascend.find((c) => c.reason === 'dem_feedforward');
  assert.ok(firstDemClimb, 'expected dem_feedforward ascend call');
  assert.equal(firstDemClimb.wasMoving, true, 'DEM pre-climb must execute smoothly while moving forward');
  assert.ok(firstDemClimb.x < 190, `expected DEM pre-climb BEFORE x=190 cliff, fired at x=${firstDemClimb.x}`);
});

test('No Dark Features: createElevationSampler registered in SDK catalog, VALID_MEO_SUB_PROPS.nav, and sandbox', () => {
  assert.equal(VALID_MEO_SUB_PROPS.nav.has('createElevationSampler'), true);
  const docs = searchSdk('createElevationSampler');
  assert.ok(docs.items.some((i) => i.name === 'meo.nav.createElevationSampler'));

  const { sdk } = createMeoSdk({
    runId: 'test',
    dryRun: true,
    host: {},
    log: () => {},
    sleep: async () => {},
    checkStop: async () => {},
    getVar: () => undefined,
    setVar: () => {},
  });
  assert.equal(typeof sdk.nav.createElevationSampler, 'function');
  const sampler = sdk.nav.createElevationSampler([{ x: 64, y: 64, z: 120 }]);
  assert.equal(sampler.sampleZ(64, 64), 120);
});

test('Offline sanity: real elevation grids load and sample cleanly if present', () => {
  const terrainDir = path.resolve(process.cwd(), 'data/user-data/ap_sweep/terrain');
  for (const fname of ['xysg_elevation_grid.json', 'fls_elevation_grid.json']) {
    const fpath = path.join(terrainDir, fname);
    if (!fs.existsSync(fpath)) continue;
    const raw = JSON.parse(fs.readFileSync(fpath, 'utf8'));
    const t0 = Date.now();
    const sampler = createElevationSampler(raw);
    const buildMs = Date.now() - t0;
    assert.ok(sampler.count > 1000, `${fname} should index >1000 cells`);
    assert.ok(buildMs < 500, `${fname} sampler build should be fast (<500ms), got ${buildMs}ms`);
    const midCell = raw.cells[Math.floor(raw.cells.length / 2)];
    const hit = sampler.sample(midCell.x, midCell.y);
    assert.equal(hit.found, true);
    assert.ok(Math.abs(hit.z - midCell.z) < 25);
  }
});
