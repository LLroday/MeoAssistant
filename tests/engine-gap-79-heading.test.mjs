import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createHeadingEstimator } = require('../src/engine/nav/heading-estimator.js');
const { followBeacon } = require('../src/engine/nav/beacon-navigator.js');
const { calibrateTurnSensitivity } = require('../src/engine/route-follower.js');

const diff = (a, b) => ((b - a) % 360 + 540) % 360 - 180;
const norm = (d) => ((d % 360) + 360) % 360;

// Simulated 3rd-person camera-led plant: camera responds instantly to mouse; body follows only while moving.
function makePlant({ truePxPerDeg = 11.5, tauMs = 120, cam = 250, body = 290, flipEvery = 0 } = {}) {
  const st = { cam, body, moving: false, t: 0, reads: 0 };
  return {
    st,
    turn(dx) { st.cam = norm(st.cam + dx / truePxPerDeg); },
    advance(ms) {
      const steps = Math.max(1, Math.round(ms / 10));
      for (let i = 0; i < steps; i += 1) {
        st.t += ms / steps;
        if (st.moving) st.body = norm(st.body + diff(st.body, st.cam) * (1 - Math.exp(-(ms / steps) / tauMs)));
      }
    },
    readBody() {
      st.reads += 1;
      if (flipEvery && st.reads % flipEvery === 0) return norm(st.body + 180);
      return st.body;
    },
  };
}

test('GAP-79 estimator: static camera turns do not move the camera-led arrow, estimator tracks the camera', () => {
  const p = makePlant();
  let now = 0;
  const est = createHeadingEstimator({ pxPerDeg: 11.5, headingModel: 'camera_led' });
  // walk to settle: camera == body
  p.st.moving = true; est.setMoving(true, now);
  for (let i = 0; i < 20; i += 1) { p.advance(50); now += 50; est.observe(p.readBody(), { moving: true, now }); }
  assert.ok(Math.abs(diff(est.yaw, p.st.cam)) < 3, `settled yaw ${est.yaw} vs cam ${p.st.cam}`);
  // stop, turn camera 90deg statically
  p.st.moving = false; est.setMoving(false, now);
  p.turn(1035); est.recordTurn(1035, now);
  for (let i = 0; i < 5; i += 1) { p.advance(50); now += 50; est.observe(p.readBody(), { moving: false, now }); }
  assert.ok(Math.abs(diff(est.yaw, p.st.cam)) < 3, `static turn yaw ${est.yaw} vs cam ${p.st.cam}`);
  assert.ok(Math.abs(diff(p.st.body, p.st.cam)) > 80, 'body arrow must still lag (camera-led)');
});

test('GAP-79 estimator: online pxPerDeg calibration converges from a 4x wrong config and warns', () => {
  const p = makePlant({ truePxPerDeg: 11.5 });
  const warns = [];
  let now = 0;
  const est = createHeadingEstimator({ pxPerDeg: 2.6, headingModel: 'camera_led', onWarn: (m) => warns.push(m) });
  p.st.moving = true; est.setMoving(true, now);
  for (let k = 0; k < 6; k += 1) {
    for (let i = 0; i < 16; i += 1) { p.advance(50); now += 50; est.observe(p.readBody(), { moving: true, now }); }
    const dx = (k % 2 ? -1 : 1) * 500;
    p.turn(dx); est.recordTurn(dx, now);
  }
  for (let i = 0; i < 16; i += 1) { p.advance(50); now += 50; est.observe(p.readBody(), { moving: true, now }); }
  assert.ok(Math.abs(est.pxPerDeg - 11.5) < 1.5, `calibrated pxPerDeg=${est.pxPerDeg}`);
  assert.ok(warns.some((w) => /pxPerDeg/.test(w)), 'must fail-loud warn about mismatch');
});

test('GAP-79 estimator: rejects single-frame 180deg pointer flips', () => {
  const p = makePlant({ flipEvery: 4 });
  let now = 0;
  const est = createHeadingEstimator({ pxPerDeg: 11.5, headingModel: 'camera_led' });
  p.st.moving = true; est.setMoving(true, now);
  for (let i = 0; i < 40; i += 1) { p.advance(50); now += 50; est.observe(p.readBody(), { moving: true, now }); }
  assert.ok(Math.abs(diff(est.yaw, p.st.cam)) < 4, `yaw ${est.yaw} cam ${p.st.cam}`);
  assert.ok(est.stats().flipsRejected >= 5);
});

test('GAP-79 estimator: auto model detects body_direct arrows (arrow follows camera when static)', () => {
  let now = 0;
  const est = createHeadingEstimator({ pxPerDeg: 10, headingModel: 'auto' });
  let arrow = 100;
  est.observe(arrow, { moving: false, now });
  for (let k = 0; k < 3; k += 1) {
    est.recordTurn(300, now); arrow = norm(arrow + 30); now += 200;
    est.observe(arrow, { moving: false, now });
  }
  assert.equal(est.model, 'body_direct');
  assert.ok(Math.abs(diff(est.yaw, arrow)) < 1);
});

test('GAP-79 estimator: invalid headingModel fails loud', () => {
  assert.throws(() => createHeadingEstimator({ headingModel: 'camera' }), /headingModel/);
});

test('GAP-79 calibrateTurnSensitivity walking mode measures camera-led sensitivity accurately', async () => {
  const p = makePlant({ truePxPerDeg: 11.5, cam: 10, body: 10 });
  const sdk = {
    key: async (k, o) => { if (k === 'w') p.st.moving = o.mode === 'down'; },
    moveRelative: async (dx) => { p.turn(dx); },
    sleep: async (s) => { p.advance(s * 1000); },
  };
  const r = await calibrateTurnSensitivity(sdk, { mode: 'walking', getHeading: async () => p.st.body, testDx: 400, samples: 2 });
  assert.ok(r.ok);
  assert.ok(Math.abs(r.pxPerDeg - 11.5) < 0.6, `pxPerDeg=${r.pxPerDeg}`);
});

test('GAP-79 followBeacon: camera-led road alignment turns once with calibrated px and never drives at large error', async () => {
  // Road target world bearing 120deg; camera/body start at 186deg (66deg error) -> must align with ONE shot.
  const p = makePlant({ truePxPerDeg: 11.5, cam: 186, body: 186 });
  const log = [];
  let forwardWhileMisaligned = 0;
  let turns = 0;
  const sdk = {
    log: (m) => log.push(m),
    key: async (k, o = {}) => { if (k === 'w') p.st.moving = o.mode === 'down'; },
    moveRelative: async (dx) => { turns += 1; p.turn(dx); },
    sleep: async (s) => {
      p.advance(s * 1000);
      if (p.st.moving && Math.abs(diff(p.st.cam, 120)) > 40) forwardWhileMisaligned += 1;
    },
    checkStop: () => {},
  };
  let tick = 0;
  const res = await followBeacon(sdk, {
    pxPerDeg: 11.5,
    headingModel: 'camera_led',
    useForwardProbe: false,
    maxDurationSec: 5,
    tickSec: 0.08,
    findBeacon: async () => ({ found: false }),
    readMinimapGuide: async () => ({
      found: true, pathType: 'solid', worldBearing: 120, curvatureDeg: 0, ctePx: 0,
      playerHeadingDeg: p.readBody(), headingValid: true, headingSource: 'pointer_symmetry',
      bearingDeg: diff(p.st.body, 120),
    }),
    checkInterrupt: async () => { tick += 1; return tick > 40 ? { stop: true, reason: 'test_done' } : null; },
  });
  assert.equal(res.reason, 'test_done');
  assert.ok(Math.abs(diff(p.st.cam, 120)) < 6, `camera ${p.st.cam}`);
  assert.ok(Math.abs(diff(p.st.body, 120)) < 8, `body ${p.st.body}`);
  assert.equal(forwardWhileMisaligned, 0, 'must never hold forward at > 40deg error');
  assert.ok(res.heading && res.heading.model === 'camera_led');
});

// ── GAP-80 minimap occupancy planner ──
const P = require('../src/engine/nav/minimap-planner.js');
const { validate: validateFlow } = require('../src/shared/validation.js');

function synthResults(layout, blockedFn) {
  const res = {};
  for (const cell of layout.cells) {
    const blocked = blockedFn(cell.mx, cell.my);
    res[`w_${cell.id}`] = { ratio: blocked ? 0 : 0.9 };
    res[`b_${cell.id}`] = { ratio: blocked ? 0.95 : 0 };
  }
  return res;
}

test('GAP-80 planner: direct ray blocked by a building -> detours around it, path never crosses blocked cells', () => {
  const opts = { region: '0,0,160,160', centerX: 80, centerY: 80, radiusPx: 76, cellPx: 6 };
  const layout = P.buildOccupancyRules(opts);
  // building block directly north of the player (x 60..100, y 20..60); open street elsewhere
  const blocked = (x, y) => x >= 60 && x <= 100 && y >= 18 && y <= 62;
  const occ = P.occupancyFromResults(layout, synthResults(layout, blocked));
  const plan = P.planFromOccupancy(layout, occ, { bearingDeg: 0 }, { lookaheadPx: 22 });
  assert.equal(plan.found, true);
  assert.equal(plan.directBlocked, true);
  assert.ok(Math.abs(plan.detourDeg) >= 20, `expected a real detour, got ${plan.detourDeg}`);
  for (const wp of plan.waypoints.slice(1)) assert.ok(!blocked(wp.x, wp.y), `waypoint inside building ${JSON.stringify(wp)}`);
});

test('GAP-80 planner: free straight line -> bearing equals target bearing and directBlocked=false', () => {
  const opts = { region: '0,0,160,160', centerX: 80, centerY: 80, radiusPx: 76, cellPx: 6 };
  const layout = P.buildOccupancyRules(opts);
  const occ = P.occupancyFromResults(layout, synthResults(layout, () => false));
  const plan = P.planFromOccupancy(layout, occ, { bearingDeg: 90 });
  assert.equal(plan.found, true);
  assert.equal(plan.directBlocked, false);
  assert.ok(Math.abs(plan.bearingDeg - 90) <= 6, `bearing ${plan.bearingDeg}`);
  assert.ok(P.renderOccupancyAscii(layout, occ, plan).includes('@'));
});

test('GAP-80 planner: missing region / goal fail loud', () => {
  assert.throws(() => P.buildOccupancyRules({}), /region/);
  const layout = P.buildOccupancyRules({ region: '0,0,100,100' });
  const occ = P.occupancyFromResults(layout, {});
  assert.throws(() => P.planFromOccupancy(layout, occ, {}), /goal/);
});

test('GAP-79 validate_flow lints invalid headingModel and missing pxPerDeg for followBeacon', () => {
  const flow = { id: 'f', name: 't', mode: 'script', nodes: [], edges: [], script: 'await meo.nav.followBeacon({ headingModel: "camera", findBeacon: async () => ({ found: false }) });' };
  const r = validateFlow(flow);
  const msgs = JSON.stringify(r);
  assert.match(msgs, /headingModel/);
  assert.match(msgs, /pxPerDeg/);
});

// ── GAP-83 zero-config persistent yaw auto-calibration ──
const YC = require('../src/engine/nav/yaw-calibrator.js');

test('GAP-83 ensureYawCalibration: zero-config detects camera_led + pxPerDeg + persists & reloads from disk', async () => {
  const p = makePlant({ truePxPerDeg: 14.2, tauMs: 125, cam: 45, body: 45 });
  const store = new Map();
  const sdk = {
    log: () => {},
    readDataFile: (rel) => store.get(rel) || null,
    writeDataFile: (rel, content) => { store.set(rel, content); return { ok: true }; },
    key: async (k, o = {}) => { if (k === 'w') p.st.moving = o.mode === 'down'; },
    moveRelative: async (dx) => { p.turn(dx); },
    sleep: async (s) => { p.advance(s * 1000); },
  };

  // First run: no profile on disk -> probes static (arrow doesn't move) -> probes walking -> persists ~14.2 px/deg!
  const cal1 = await YC.ensureYawCalibration(sdk, {
    key: 'proj_test_3d',
    testDx: 350,
    getHeading: async () => p.readBody(),
  });
  assert.equal(cal1.ok, true);
  assert.equal(cal1.cached, false);
  assert.equal(cal1.headingModel, 'camera_led');
  assert.ok(Math.abs(cal1.pxPerDeg - 14.2) < 0.8, `expected ~14.2, got ${cal1.pxPerDeg}`);
  assert.ok(store.has('nav_calibration/proj_test_3d.json'));

  // Second run: instant 0ms cache hit without moving mouse or keys!
  let movedCount = 0;
  sdk.moveRelative = async () => { movedCount += 1; };
  const cal2 = await YC.ensureYawCalibration(sdk, {
    key: 'proj_test_3d',
    getHeading: async () => p.readBody(),
  });
  assert.equal(cal2.ok, true);
  assert.equal(cal2.cached, true);
  assert.equal(cal2.pxPerDeg, cal1.pxPerDeg);
  assert.equal(movedCount, 0);
});

test('GAP-83 ensureYawCalibration: detects body_direct in static phase without pressing forwardKey', async () => {
  let heading = 80;
  const truePxPerDeg = 5.0;
  let wPressed = false;
  const store = new Map();
  const sdk = {
    log: () => {},
    readDataFile: (rel) => store.get(rel) || null,
    writeDataFile: (rel, content) => { store.set(rel, content); return { ok: true }; },
    key: async () => { wPressed = true; },
    moveRelative: async (dx) => { heading = norm(heading + dx / truePxPerDeg); },
    sleep: async () => {},
  };
  const cal = await YC.ensureYawCalibration(sdk, {
    key: 'fps_game',
    testDx: 250,
    getHeading: async () => heading,
  });
  assert.equal(cal.ok, true);
  assert.equal(cal.headingModel, 'body_direct');
  assert.equal(wPressed, false, 'body_direct must calibrate purely statically without walking!');
  assert.ok(Math.abs(cal.pxPerDeg - 5.0) < 0.2);
});

test('GAP-83 followBeacon: autoCalibrateYaw works out-of-the-box without pxPerDeg and self-heals on sensitivity change', async () => {
  const p = makePlant({ truePxPerDeg: 12.0, cam: 180, body: 180 });
  const store = new Map();
  const sdk = {
    log: () => {},
    readDataFile: (rel) => store.get(rel) || null,
    writeDataFile: (rel, content) => { store.set(rel, content); return { ok: true }; },
    key: async (k, o = {}) => { if (k === 'w') p.st.moving = o.mode === 'down'; },
    moveRelative: async (dx) => { p.turn(dx); },
    sleep: async (s) => { p.advance(s * 1000); },
    checkStop: () => {},
  };
  let tick = 0;
  const res = await followBeacon(sdk, {
    autoCalibrateYaw: true,
    calibrationKey: 'zero_cfg_game',
    useForwardProbe: false,
    tickSec: 0.06,
    maxDurationSec: 5,
    findBeacon: async () => ({ found: false }),
    readMinimapGuide: async () => ({
      found: true, pathType: 'solid', worldBearing: 90, curvatureDeg: 0, ctePx: 0,
      playerHeadingDeg: p.readBody(), headingValid: true, headingSource: 'pointer_symmetry',
    }),
    checkInterrupt: async () => { tick += 1; return tick > 25 ? { stop: true, reason: 'done' } : null; },
  });
  assert.equal(res.reason, 'done');
  assert.equal(res.calibration?.ok, true);
  assert.equal(res.calibration?.headingModel, 'camera_led');
  assert.ok(Math.abs(res.calibration?.pxPerDeg - 12.0) < 1.0);
  assert.ok(Math.abs(diff(p.st.cam, 90)) < 6);

  // validateFlow accepts autoCalibrateYaw: true with zero warnings!
  const v = validateFlow({
    id: 'f2', name: 't2', mode: 'script', nodes: [], edges: [], target: { window_title: 'TestApp' },
    script: 'await meo.nav.followBeacon({ autoCalibrateYaw: true, findBeacon: async () => ({ found: false }), readMinimapGuide: async () => ({ found: true, worldBearing: 90 }) });',
  });
  assert.equal((v.warnings || []).length, 0);
});

// ── GAP-84 direct camera view-cone fusion, wall-stall calibration freeze & anti-tug-of-war hysteresis ──
test('GAP-84 estimator: stalled against wall freezes online pxPerDeg calibration so sensitivity never inflates', () => {
  const est = createHeadingEstimator({ pxPerDeg: 11.5, headingModel: 'camera_led' });
  let now = 0;
  est.observe(100, { moving: true, now });
  // Simulate walking into a wall: forward key held (moving=true), camera turns repeatedly, but body arrow stays stuck at ~102deg!
  est.setStalled(true);
  for (let i = 0; i < 12; i += 1) {
    now += 100;
    est.recordTurn(300, now);
    est.observe(102, { moving: true, stalled: true, now });
  }
  assert.ok(Math.abs(est.pxPerDeg - 11.5) < 0.2, `pxPerDeg must remain ~11.5 while stalled, got ${est.pxPerDeg}`);
});

test('GAP-84 estimator: direct camera view-cone observation anchors yaw instantly while static and calibrates pxPerDeg', () => {
  const est = createHeadingEstimator({ pxPerDeg: 5.0, headingModel: 'camera_led' }); // intentionally wrong 5.0 vs true 11.5
  let cam = 210;
  const truePxPerDeg = 11.5;
  let now = 0;
  // Body arrow points at 40deg (90+ deg off from camera), player is completely static!
  est.observe(40, { moving: false, now });
  est.observeControlYaw(cam, { weight: 0.75, now });
  assert.ok(Math.abs(diff(est.yaw, 210)) < 15, `view-cone should pull yaw close to 210, got ${est.yaw}`);
  for (let i = 0; i < 5; i += 1) {
    const dx = (i % 2 ? -1 : 1) * 460; // 40 deg true turn
    now += 120;
    est.recordTurn(dx, now);
    cam = norm(cam + dx / truePxPerDeg);
    est.observeControlYaw(cam, { weight: 0.8, now });
  }
  assert.ok(Math.abs(diff(est.yaw, cam)) < 4, `yaw=${est.yaw} vs cam=${cam}`);
  assert.ok(Math.abs(est.pxPerDeg - 11.5) < 1.8, `cone-calibrated pxPerDeg=${est.pxPerDeg}`);
});

test('GAP-84 followBeacon: solid road commit hysteresis prevents 3D beacon tug-of-war during brief crosswalk dashed flicker', async () => {
  const p = makePlant({ truePxPerDeg: 11.5, cam: 90, body: 90 });
  const turns = [];
  const sdk = {
    log: () => {},
    key: async (k, o = {}) => { if (k === 'w') p.st.moving = o.mode === 'down'; },
    moveRelative: async (dx) => { turns.push(dx); p.turn(dx); },
    sleep: async (s) => { p.advance(s * 1000); },
    checkStop: () => {},
  };
  let loopTick = 0;
  await followBeacon(sdk, {
    pxPerDeg: 11.5,
    headingModel: 'camera_led',
    useForwardProbe: false,
    guideIntervalMs: 0,
    tickSec: 0.08,
    maxDurationSec: 4,
    // 3D beacon is way off to the right (x=1500 vs centerX=800) behind buildings while road goes straight at 90deg!
    centerX: 800,
    findBeacon: async () => ({ found: true, x: 1500, y: 400, dist: Math.max(30, 120 - loopTick * 2) }),
    readMinimapGuide: async () => {
      // Ticks 6..8 briefly drop solid -> dashed (simulating a crosswalk/icon gap on the road)
      const briefGap = loopTick >= 6 && loopTick <= 8;
      return {
        found: true,
        pathType: briefGap ? 'dashed' : 'solid',
        worldBearing: briefGap ? 155 : 90,
        curvatureDeg: 0,
        ctePx: 0,
        playerHeadingDeg: p.readBody(),
        headingValid: true,
        cameraConeFound: true,
        cameraHeadingDeg: p.st.cam,
        cameraConeScore: 1.15,
      };
    },
    checkInterrupt: async () => { loopTick += 1; return loopTick > 16 ? { stop: true, reason: 'done' } : null; },
  });
  // Camera must stay locked onto the 90deg road instead of jerking toward the 1500px 3D beacon during ticks 6..8!
  assert.ok(Math.abs(diff(p.st.cam, 90)) < 8, `camera should remain on 90deg road without tug-of-war jerk, got ${p.st.cam}`);
  const maxSingleTurnPx = turns.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(maxSingleTurnPx < 120, `no violent camera snap expected, maxSingleTurnPx=${maxSingleTurnPx}`);
});

const { buildScanChecks } = require('../src/engine/scan-utils.js');
test('GAP-84 scan-utils: buildScanChecks forwards and scales guide_path viewCone parameters across resolutions', async () => {
  const fakeCtx = {
    getCoordScale: () => ({ active: true, sx: 1.5, sy: 1.5 }),
    window: { client_width: 2400, client_height: 1350 },
  };
  const { nativeChecks } = await buildScanChecks(fakeCtx, [{
    id: 'gp',
    kind: 'guide_path',
    region: '40,26,168,168',
    centerX: 124,
    centerY: 110,
    radiusPx: 76,
    enableViewCone: true,
    coneInnerRadiusPx: 15.5,
    coneOuterRadiusPx: 33.5,
    coneFovDeg: 82,
    coneMinScore: 0.9,
  }]);
  assert.equal(nativeChecks.length, 1);
  assert.equal(nativeChecks[0].enableViewCone, true);
  assert.ok(Math.abs(nativeChecks[0].coneInnerRadiusPx - 15.5 * 1.5) < 0.01);
  assert.ok(Math.abs(nativeChecks[0].coneOuterRadiusPx - 33.5 * 1.5) < 0.01);
  assert.equal(nativeChecks[0].coneFovDeg, 82);
  assert.equal(nativeChecks[0].coneMinScore, 0.9);
});

test('GAP-84 followBeacon: search sweep remembers lastBeaconSign (-1 left) instead of oscillating right away from left-side beacon', async () => {
  const turns = [];
  let tick = 0;
  const sdk = {
    log: () => {},
    key: async () => {},
    moveRelative: async (dx) => { turns.push(dx); },
    sleep: async () => {},
    checkStop: () => {},
  };
  await followBeacon(sdk, {
    pxPerDeg: 10,
    centerX: 800,
    sweepStepDx: 300,
    useForwardProbe: false,
    tickSec: 0.05,
    maxDurationSec: 3,
    findBeacon: async () => {
      tick += 1;
      // Tick 1: beacon seen on the LEFT (x=240 < 800); Ticks 2..8: beacon temporarily occluded -> must sweep LEFT (dx < 0)!
      if (tick === 1) return { found: true, x: 240, y: 300 };
      return { found: false };
    },
    checkInterrupt: async () => (tick >= 8 ? { stop: true, reason: 'done' } : null),
  });
  assert.ok(turns.length >= 3);
  assert.ok(turns.every((dx) => dx < 0), `all turns and search sweeps must go LEFT (<0), got ${JSON.stringify(turns)}`);
});

test('GAP-84 followBeacon: rejects >=65deg off-road vehicle-GPS cliff snap & sparse-terrain false road pull in favor of true targetWorldBearing', async () => {
  const p = makePlant({ truePxPerDeg: 10, cam: 110, body: 110 });
  const sdk = {
    log: () => {},
    key: async (k, o = {}) => { if (k === 'w') p.st.moving = o.mode === 'down'; },
    moveRelative: async (dx) => { p.turn(dx); },
    sleep: async (s) => { p.advance(s * 1000); },
    checkStop: () => {},
  };
  let loopTick = 0;
  await followBeacon(sdk, {
    pxPerDeg: 10,
    headingModel: 'camera_led',
    useForwardProbe: false,
    guideIntervalMs: 0,
    planIntervalMs: 0,
    tickSec: 0.06,
    maxDurationSec: 4,
    centerX: 800,
    // Target is due North (5deg); when camera is near 5deg, 3D beacon appears near centerX=800
    findBeacon: async () => {
      const rel = diff(p.st.cam, 5);
      if (Math.abs(rel) <= 45) return { found: true, x: 800 + (rel / 45) * 650, y: 440, dist: Math.max(30, 150 - loopTick * 3) };
      return { found: false };
    },
    // Off-road beach: vehicle GPS draws a dashed connector East (110deg) to a cliff highway, while true target pin is at 5deg North!
    readMinimapGuide: async () => ({
      found: true,
      pathType: 'dashed',
      worldBearing: 110,
      targetWorldBearing: 5,
      waypoints: [{ x: 124, y: 110 }, { x: 165, y: 128 }, { x: 158, y: 175 }],
      playerHeadingDeg: p.readBody(),
      headingValid: true,
      cameraConeFound: true,
      cameraHeadingDeg: p.st.cam,
    }),
    // Sparse beach minimap (walkableRatio = 0.08 < 0.22) trying to pull 130deg toward the cliff-top road
    readLocalPlan: async ({ goalBearingDeg }) => ({
      found: true,
      bearingDeg: 130,
      directBearingDeg: goalBearingDeg,
      directBlocked: true,
      walkableRatio: 0.08,
      pathLengthPx: 74,
    }),
    checkInterrupt: async () => { loopTick += 1; return loopTick > 14 ? { stop: true, reason: 'done' } : null; },
  });
  assert.ok(Math.abs(diff(p.st.cam, 5)) < 12, `camera must align toward true 5deg North beach target instead of 110/130deg cliff road, got ${p.st.cam}`);
});

test('GAP-84 followBeacon: low-texture open horizon (sand/snow) does not trigger phantom 4-tick Bug2 wall-follow turns', async () => {
  const turns = [];
  let tick = 0;
  const sdk = {
    log: () => {},
    key: async () => {},
    moveRelative: async (dx) => { turns.push(dx); },
    sleep: async () => {},
    checkStop: () => {},
    vision: {
      // Simulate flat white beach sand + clear blue sky: stalledByFlow=true from low sand texture, but centerOccluded=false & openness=0.82!
      forwardProbe: async () => ({ hasPrev: true, stalledByFlow: true, centerOccluded: false, openness: { left: 0.8, center: 0.82, right: 0.8 } }),
    },
  };
  await followBeacon(sdk, {
    pxPerDeg: 10,
    centerX: 800,
    useForwardProbe: true,
    tickSec: 0.05,
    maxDurationSec: 3,
    findBeacon: async () => {
      tick += 1;
      return { found: true, x: 805, y: 440, dist: Math.max(10, 120 - tick * 4) };
    },
    checkInterrupt: async () => (tick >= 10 ? { stop: true, reason: 'done' } : null),
  });
  const maxTurn = turns.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(maxTurn < 50, `must keep running straight across open sand without 90deg Bug2 phantom wall-follow, turns=${JSON.stringify(turns)}`);
});

test('GAP-84 estimator: observeControlYaw rejects 1-2 frame bright minimap-icon spikes even right after micro-turns', () => {
  const est = createHeadingEstimator({ pxPerDeg: 11.5, headingModel: 'camera_led' });
  est.observeControlYaw(15, { now: 100 });
  assert.equal(est.yaw, 15);
  // Tiny 2px PD micro-turn right before a white minimap landmark icon passes behind the player at 189.8deg
  est.recordTurn(2, 150);
  est.observeControlYaw(189.8, { now: 180 });
  assert.ok(Math.abs(diff(est.yaw, 15.2)) < 2, `1-frame 189.8deg map-icon spike must be rejected, got yaw=${est.yaw}`);
  est.observeControlYaw(192.0, { now: 260 });
  assert.ok(Math.abs(diff(est.yaw, 15.2)) < 2, `2-frame spike must still be rejected, got yaw=${est.yaw}`);
  // Genuine 3rd confirming frame re-anchors cleanly (e.g. camera reset after teleport)
  est.observeControlYaw(191.0, { now: 340 });
  assert.ok(Math.abs(diff(est.yaw, 191)) < 2, `3 consistent frames should re-anchor yaw, got yaw=${est.yaw}`);
});






