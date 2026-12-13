import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { analyzeGuideGrid, analyzeOdometryShift, resetGuideOdometry, traceGuidePath } = require('../src/engine/nav/guide-path-tracer');
const { createPathSteerer } = require('../src/engine/nav/path-steering');
const { followBeacon } = require('../src/engine/nav/beacon-navigator');

function blankGrid(n = 21) {
  return Array.from({ length: n }, () => new Array(n).fill(0));
}

test('GAP-77: analyzeGuideGrid traces 180-deg hairpin U-turn without jumping median and detects curvature', () => {
  const g = blankGrid(21);
  // Player center at (10, 10)
  // Upper arm: row 12, cols 5..10 (going WEST from center)
  for (let c = 5; c <= 10; c += 1) g[12][c] = 0.65;
  // Hairpin curve: col 5, row 13; col 4, row 14
  g[13][5] = 0.60;
  // Faint anti-aliased bleed pixel between arms near center (must NOT short-circuit!)
  g[13][9] = 0.16;
  // Lower avenue: row 14, cols 4..18 (going EAST away from hairpin)
  for (let c = 4; c <= 18; c += 1) g[14][c] = 0.70;

  const res = analyzeGuideGrid(g, { cellSizePx: 8, lookaheadCells: 4, farLookaheadCells: 8 });
  assert.equal(res.found, true);
  assert.equal(res.pathType, 'solid', 'continuous hairpin road must classify as solid');
  // Pure Pursuit lookahead MUST point WEST-SOUTHWEST (~210..265 deg), NOT straight South-East (~140 deg) across the wall!
  assert.ok(res.lookaheadBearingDeg >= 200 && res.lookaheadBearingDeg <= 270, `expected West-SW lookahead around hairpin, got ${res.lookaheadBearingDeg}`);
  assert.ok(res.curvatureDeg >= 25, `expected high corner curvature ahead of hairpin, got ${res.curvatureDeg}`);
  assert.ok(res.pathLengthPx >= 120, `expected full U-turn arc length >= 120px, got ${res.pathLengthPx}`);
  assert.ok(res.waypoints.length >= 10);
});

test('GAP-77: analyzeGuideGrid distinguishes dashed off-road line from solid road', () => {
  const g = blankGrid(21);
  // Sparse diagonal dashed line heading NE from (10,10) with gaps and lower cell fill
  g[8][12] = 0.35;
  g[7][13] = 0.18;
  g[5][15] = 0.25;
  g[4][16] = 0.18;
  g[2][18] = 0.32;

  const res = analyzeGuideGrid(g, { cellSizePx: 8, lookaheadCells: 4, farLookaheadCells: 8 });
  assert.equal(res.found, true);
  assert.equal(res.pathType, 'dashed', 'broken sparse indicator must classify as dashed');
  assert.ok(res.lookaheadBearingDeg >= 30 && res.lookaheadBearingDeg <= 60, `expected NE bearing ~45 deg, got ${res.lookaheadBearingDeg}`);
});

test('GAP-77: traceGuidePath executes single-frame batch scan and fuses player arrow heading', async () => {
  let scanCalls = 0;
  const mockSdk = {
    scan: async (rules) => {
      scanCalls += 1;
      const results = {};
      // Paint a solid straight road going EAST from center (row=9, cols=10..17 in 19x19 grid)
      for (const r of rules) {
        const m = r.id.match(/^g_(\d+)_(\d+)$/);
        const row = Number(m[1]);
        const col = Number(m[2]);
        const hit = row === 9 && col >= 10 && col <= 17;
        results[r.id] = { ratio: hit ? 0.65 : 0 };
      }
      return { results, capture_ms: 8 };
    },
    hsvBlobAnalyze: async () => ({ found: true, angleDeg: 10, headingValid: true, best: { eigenRatio: 2.1 } }),
  };

  const res = await traceGuidePath(mockSdk, {
    region: '48,26,168,168',
    gridSize: 19,
    hsv: { hMin: 40, hMax: 68, sMin: 58, vMin: 70 },
    heading: { region: '118,98,28,28', sMax: 30, vMin: 80 },
  });

  assert.equal(scanCalls, 1, 'traceGuidePath must use a single batched sdk.scan call');
  assert.equal(res.found, true);
  assert.equal(res.pathType, 'solid');
  assert.ok(Math.abs(res.lookaheadBearingDeg - 90) <= 5, `expected East road ~90 deg, got ${res.lookaheadBearingDeg}`);
  assert.equal(res.headingValid, true);
  assert.equal(res.playerHeadingDeg, 10);
  assert.ok(Math.abs(res.bearingDeg - 80) <= 5, `expected relative turn ~+80 deg right, got ${res.bearingDeg}`);
});

test('GAP-77: followBeacon 2-layer arbitration follows solid road over through-wall beacon and slows for corners', async () => {
  let tick = 0;
  const yawMoves = [];
  const sprintEvents = [];
  let dist = 120;
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async (dx) => { yawMoves.push(dx); },
    key: async (k, opts) => {
      if (k === 'shift') sprintEvents.push(opts?.mode);
    },
    vision: {
      forwardProbe: async () => ({ hasPrev: true, stalledByFlow: false, centerOccluded: false, openness: { left: 0.7, center: 0.8, right: 0.7 } }),
    },
  };

  const res = await followBeacon(mockSdk, {
    // 3D beacon points LEFT (through a skyscraper!), while solid GPS road goes RIGHT (+60 deg)!
    findBeacon: async () => {
      tick += 1;
      dist = Math.max(4, dist - 20);
      return { found: true, x: 450, y: 400, dist };
    },
    readMinimapGuide: async () => {
      if (tick <= 3) {
        return { found: true, pathType: 'solid', bearingDeg: 45, worldBearing: 90, playerHeadingDeg: 45, headingValid: true, curvatureDeg: 42 };
      }
      // Dashed off-road on final approach -> hands off to 3D beacon (x=450 -> left turn!)
      return { found: true, pathType: 'dashed', bearingDeg: 0, worldBearing: 0, playerHeadingDeg: 0, headingValid: true, curvatureDeg: 0 };
    },
    centerX: 800,
    sprintKey: 'shift',
    arriveDistance: 5,
    tickMs: 1,
    guideIntervalMs: 1,
    maxDurationSec: 5,
  });

  assert.equal(res.ok, true);
  assert.equal(res.arrived, true);
  assert.ok(res.solidRoadTicks >= 2, `expected solidRoadTicks >= 2, got ${res.solidRoadTicks}`);
  assert.ok(yawMoves[0] > 0, `Layer-0 solid road must steer RIGHT (+dx) even though through-wall beacon is LEFT, got ${yawMoves[0]}`);
  assert.ok(!sprintEvents.includes('down'), 'corner slowdown must prevent sprinting when curvatureDeg=42 >= 34');
});

test('GAP-77: followBeacon releases forward key during 180-deg solid-road turnaround instead of running backwards', async () => {
  let tick = 0;
  let dist = 80;
  const events = [];
  const yawMoves = [];
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async (dx) => { yawMoves.push(dx); events.push(`yaw:${dx}`); },
    key: async (k, opts) => { events.push(`${k}:${opts?.mode || 'press'}`); },
    vision: {
      forwardProbe: async () => ({ hasPrev: true, stalledByFlow: false, centerOccluded: false, openness: { left: 0.7, center: 0.8, right: 0.7 } }),
    },
  };

  let gCall = 0;
  const res = await followBeacon(mockSdk, {
    findBeacon: async () => {
      tick += 1;
      // On tick 1 we are facing 165 deg away from road; after turnaround (tick >= 2) we close in to arrival
      if (tick >= 2) dist = Math.max(4, dist - 40);
      return { found: true, x: 800, y: 400, dist };
    },
    readMinimapGuide: async () => {
      gCall += 1;
      if (gCall === 1) {
        return { found: true, pathType: 'solid', bearingDeg: 165, worldBearing: 180, playerHeadingDeg: 15, headingValid: true, curvatureDeg: 10 };
      }
      return { found: true, pathType: 'solid', bearingDeg: 0, worldBearing: 180, playerHeadingDeg: 180, headingValid: true, curvatureDeg: 0 };
    },
    centerX: 800,
    pxPerDeg: 6.5,
    arriveDistance: 5,
    tickMs: 1,
    guideIntervalMs: 1,
    maxDurationSec: 5,
  });

  assert.equal(res.ok, true);
  assert.equal(res.arrived, true);
  // First yaw move must perform damped overshoot-proof turnaround (>= 550px) rather than small 60-deg clamp!
  assert.ok(Math.abs(yawMoves[0]) >= 550, `expected damped turnaround yaw >= 550px, got ${yawMoves[0]}`);
  // Turnaround yaw MUST execute BEFORE w:down (never hold W running backwards!)
  const firstYawIdx = events.findIndex((e) => e.startsWith('yaw:'));
  const firstWIdx = events.indexOf('w:down');
  assert.ok(firstYawIdx >= 0 && firstWIdx > firstYawIdx, `expected turnaround yaw before w:down, events=${JSON.stringify(events)}`);
});

test('GAP-77: close-range Bug2 wall-follow cuts cleanly into narrow shop doorway (openness=0.56 >= 0.54)', async () => {
  let tick = 0;
  let probeIdx = 0;
  let dist = 14;
  let cutIntoDoorway = false;
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: (m) => { if (String(m).includes('侧方门洞')) cutIntoDoorway = true; },
    moveRelative: async () => {},
    key: async () => {},
    holdKey: async () => {},
    vision: {
      forwardProbe: async ({ reset } = {}) => {
        if (reset) { probeIdx = 0; return { hasPrev: false, stalledByFlow: false, centerOccluded: false, openness: { left: 0.2, center: 0.2, right: 0.2 } }; }
        probeIdx += 1;
        // First 3 probes: stuck at glass storefront wall -> triggers Bug2;
        // Once in Bug2 (after reset), 6th step sees narrow doorway on left (openness=0.56 >= 0.54)!
        if (tick <= 3) {
          return { hasPrev: true, stalledByFlow: true, centerOccluded: true, openness: { left: 0.2, center: 0.1, right: 0.2 } };
        }
        return {
          hasPrev: true,
          stalledByFlow: false,
          centerOccluded: false,
          openness: { left: probeIdx >= 6 ? 0.56 : 0.22, center: 0.7, right: 0.2 },
        };
      },
    },
  };

  const res = await followBeacon(mockSdk, {
    findBeacon: async () => {
      tick += 1;
      if (cutIntoDoorway) dist = 3;
      return { found: true, x: 800, y: 400, dist };
    },
    readMinimapGuide: async () => ({ found: true, pathType: 'dashed', bearingDeg: 0, worldBearing: 0, playerHeadingDeg: 0, headingValid: true, curvatureDeg: 0 }),
    centerX: 800,
    closeDistThreshold: 22,
    arriveDistance: 5,
    stuckThreshold: 1,
    allowVault: false,
    tickMs: 1,
    guideIntervalMs: 1,
    maxDurationSec: 5,
  });

  assert.equal(res.ok, true);
  assert.equal(cutIntoDoorway, true, 'close-range Bug2 must cut into narrow doorway when wall-side openness=0.50');
  assert.equal(res.arrived, true);
});

test('GAP-77: analyzeOdometryShift recovers exact sub-pixel world heading without relying on player arrow shape', () => {
  // Build a textured city-block grid (roads + cross-streets) of size 15x15
  const makeCity = (shiftC, shiftR) => {
    const g = blankGrid(15);
    for (let r = 0; r < 15; r += 1) {
      for (let c = 0; c < 15; c += 1) {
        // Horizontal avenue at r=4+shiftR, vertical street at c=5+shiftC, plaza block around (10+shiftR, 10+shiftC)
        const rr = r - shiftR;
        const cc = c - shiftC;
        const onH = Math.abs(rr - 4) <= 0.8;
        const onV = Math.abs(cc - 5) <= 0.8;
        const onPlaza = Math.hypot(rr - 10, cc - 10) <= 1.8;
        g[r][c] = (onH || onV || onPlaza) ? 0.85 : 0.10;
      }
    }
    return g;
  };

  // Player moves EAST (+1 col) => minimap features shift WEST (-1 col)
  const g0 = makeCity(0, 0);
  const gEast = makeCity(-1, 0);
  const resEast = analyzeOdometryShift(g0, gEast);
  assert.equal(resEast.valid, true);
  assert.ok(resEast.corr >= 0.9, `expected high corr, got ${resEast.corr}`);
  assert.ok(Math.abs(resEast.headingDeg - 90) <= 5, `expected East ~90 deg, got ${resEast.headingDeg}`);

  // Player moves NORTH (-1 row) => minimap features shift SOUTH (+1 row)
  const gNorth = makeCity(0, 1);
  const resNorth = analyzeOdometryShift(g0, gNorth);
  assert.equal(resNorth.valid, true);
  assert.ok(resNorth.headingDeg <= 10 || resNorth.headingDeg >= 350, `expected North ~0 deg, got ${resNorth.headingDeg}`);

  // Stationary => stalled=true, valid=false
  const resStill = analyzeOdometryShift(g0, g0);
  assert.equal(resStill.valid, false);
  assert.equal(resStill.stalled, true);
});

test('GAP-77: traceGuidePath computes single-frame odometry heading inside the same sdk.scan batch', async () => {
  resetGuideOdometry('unit_test_slot');
  let frame = 0;
  let scanCalls = 0;
  const mockSdk = {
    scan: async (rules) => {
      scanCalls += 1;
      frame += 1;
      const results = {};
      // On frame 2, player moved NORTH by 1 cell => map features shift SOUTH (+1 row)
      const shiftR = frame === 1 ? 0 : 1;
      for (const r of rules) {
        if (r.id.startsWith('g_')) {
          const [, rr, cc] = r.id.match(/^g_(\d+)_(\d+)$/).map(Number);
          // Solid yellow road going EAST (row 9, cols 10..17)
          results[r.id] = { ratio: (rr === 9 && cc >= 10 && cc <= 17) ? 0.65 : 0 };
        } else if (r.id.startsWith('o_')) {
          const [, rr, cc] = r.id.match(/^o_(\d+)_(\d+)$/).map(Number);
          const onRoad = Math.abs((rr - shiftR) - 4) <= 0.8 || Math.abs(cc - 5) <= 0.8 || Math.hypot((rr - shiftR) - 10, cc - 10) <= 1.8;
          results[r.id] = { ratio: onRoad ? 0.85 : 0.1 };
        }
      }
      return { results, capture_ms: 9 };
    },
  };

  const r1 = await traceGuidePath(mockSdk, {
    region: '48,26,168,168',
    gridSize: 19,
    odometry: { slot: 'unit_test_slot', gridSize: 15 },
  });
  const r2 = await traceGuidePath(mockSdk, {
    region: '48,26,168,168',
    gridSize: 19,
    odometry: { slot: 'unit_test_slot', gridSize: 15 },
  });

  assert.equal(scanCalls, 2, 'must stay strictly 1 sdk.scan call per traceGuidePath frame');
  assert.equal(r1.odometry.valid, false, 'frame 1 seeds reference grid');
  assert.equal(r2.odometry.valid, true, 'frame 2 resolves odometry heading');
  assert.equal(r2.headingSource, 'odometry');
  assert.ok(r2.playerHeadingDeg <= 10 || r2.playerHeadingDeg >= 350, `expected North ~0 deg, got ${r2.playerHeadingDeg}`);
  // Road goes East (90 deg), player moving North (0 deg) => bearingDeg must be +90 deg RIGHT turn!
  assert.ok(Math.abs(r2.bearingDeg - 90) <= 8, `expected +90 deg right turn onto East road, got ${r2.bearingDeg}`);
});

test('GAP-77: followBeacon performs Tier-1.5 lane-change sidestep on solid roads instead of turning 82-deg off-road', async () => {
  let tick = 0;
  let dist = 150;
  const keys = [];
  const yaws = [];
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async (dx) => { yaws.push(dx); },
    key: async (k, opts) => { keys.push(`${k}:${opts?.mode || 'press'}`); },
    holdKey: async (k) => { keys.push(`${k}:hold`); },
    vision: {
      forwardProbe: async () => ({
        hasPrev: true,
        // Trigger stall on tick 2 (streetlamp on solid road!)
        stalledByFlow: tick === 2,
        centerOccluded: false,
        openness: { left: 0.8, center: 0.3, right: 0.2 },
      }),
    },
  };

  const res = await followBeacon(mockSdk, {
    findBeacon: async () => {
      tick += 1;
      if (tick >= 3) dist = Math.max(4, dist - 80);
      return { found: true, x: 800, y: 400, dist };
    },
    readMinimapGuide: async () => ({ found: true, pathType: 'solid', bearingDeg: 0, worldBearing: 90, playerHeadingDeg: 90, headingValid: true, curvatureDeg: 0 }),
    centerX: 800,
    allowVault: false,
    stuckThreshold: 1,
    arriveDistance: 5,
    tickMs: 1,
    guideIntervalMs: 1,
    maxDurationSec: 5,
  });

  assert.equal(res.ok, true);
  assert.equal(res.arrived, true);
  assert.equal(res.wallFollowCount, 0, 'must NOT trigger 82-deg off-road Bug2 on first streetlamp bump');
  assert.ok(keys.includes('a:down'), 'Tier-1.5 lane-change must strafe LEFT (openness.left=0.8 > right=0.2) keeping road heading');
});

test('GAP-77: followBeacon immediately drops off accidental wall-climb via dropClimbKey and executes Bug2 sidestep', async () => {
  let tick = 0;
  let climbedOnce = false;
  let droppedKey = false;
  let dist = 10;
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async () => {},
    key: async (k) => { if (k === 'x') droppedKey = true; },
    holdKey: async () => {},
    vision: {
      forwardProbe: async () => ({
        hasPrev: true,
        stalledByFlow: false,
        centerOccluded: false,
        openness: { left: 0.6, center: 0.7, right: 0.6 },
      }),
    },
  };

  const res = await followBeacon(mockSdk, {
    findBeacon: async () => {
      tick += 1;
      if (droppedKey) dist = 3;
      return { found: true, x: 800, y: 400, dist };
    },
    checkClimbing: async () => {
      if (!climbedOnce && tick >= 1) {
        climbedOnce = true;
        return true;
      }
      return false;
    },
    dropClimbKey: 'x',
    climbCheckIntervalMs: 1,
    closeDistThreshold: 22,
    arriveDistance: 5,
    allowVault: false,
    tickMs: 1,
    maxDurationSec: 5,
  });

  assert.equal(res.ok, true);
  assert.equal(res.arrived, true);
  assert.equal(droppedKey, true, 'must press dropClimbKey immediately when checkClimbing returns true');
  assert.ok(res.wallFollowCount >= 1, 'must enter Bug2 sidestep after dropping off wall instead of re-climbing');
});

test('GAP-77: close-range Bug2 flips wallContourSign immediately when contour moves away from target (> +3m)', async () => {
  let tick = 0;
  const dirs = [];
  let dist = 12;
  let contourRuns = 0;
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: (m) => {
      const s = String(m);
      if (s.includes('方向=右')) { dirs.push('R'); contourRuns += 1; }
      if (s.includes('方向=左')) { dirs.push('L'); contourRuns += 1; }
    },
    moveRelative: async () => {},
    key: async () => {},
    holdKey: async () => {},
    vision: {
      forwardProbe: async ({ reset } = {}) => {
        if (reset) {
          return { hasPrev: false, stalledByFlow: false, centerOccluded: false, openness: { left: 0.2, center: 0.2, right: 0.2 } };
        }
        return {
          hasPrev: true,
          stalledByFlow: true,
          centerOccluded: false,
          openness: { left: 0.2, center: 0.2, right: 0.2 },
        };
      },
    },
  };

  const res = await followBeacon(mockSdk, {
    findBeacon: async () => {
      tick += 1;
      if (contourRuns >= 2) dist = 3;
      return { found: true, x: 800, y: 400, dist };
    },
    readDistance: async () => {
      // After 1st contour (going right), distance jumped from 12m -> 17m (+5m > +3m) -> must flip to Left!
      if (contourRuns === 1) return 17;
      if (contourRuns >= 2) return 3;
      return 12;
    },
    closeDistThreshold: 22,
    arriveDistance: 5,
    stuckThreshold: 1,
    allowVault: false,
    tickMs: 1,
    distanceIntervalMs: 300,
    maxDurationSec: 5,
  });

  assert.equal(res.ok, true);
  assert.ok(dirs.length >= 2, `expected at least 2 Bug2 segments, got ${JSON.stringify(dirs)}`);
  assert.notEqual(dirs[0], dirs[1], `close-range divergence (> +3m) must flip contour side, got ${JSON.stringify(dirs)}`);
});

test('GAP-77: far-range climbing allows short retaining-wall cresting (2 checks) before dropping off tall skyscraper', async () => {
  let tick = 0;
  let climbCalls = 0;
  let dropped = false;
  let dist = 160;
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => { await new Promise((r) => setTimeout(r, 160)); },
    log: () => {},
    moveRelative: async () => {},
    key: async (k) => { if (k === 'x') dropped = true; },
    holdKey: async () => {},
    vision: {
      forwardProbe: async () => ({
        hasPrev: true,
        stalledByFlow: false,
        centerOccluded: false,
        openness: { left: 0.6, center: 0.7, right: 0.6 },
      }),
    },
  };

  const res = await followBeacon(mockSdk, {
    findBeacon: async () => {
      tick += 1;
      // After 2 brief climb checks (cresting a 4m retaining wall!), character lands on road and arrives!
      if (climbCalls >= 2) dist = 3;
      else dist = Math.max(100, dist - 2);
      return { found: true, x: 800, y: 400, dist };
    },
    checkClimbing: async () => {
      climbCalls += 1;
      return climbCalls <= 2;
    },
    dropClimbKey: 'x',
    climbCheckIntervalMs: 1,
    closeDistThreshold: 22,
    arriveDistance: 5,
    maxDistDelta: 200,
    stuckThreshold: 20,
    allowVault: true,
    tickMs: 1,
    maxDurationSec: 5,
  });

  assert.equal(res.ok, true);
  assert.equal(res.arrived, true);
  assert.equal(dropped, false, 'far-range 2-check retaining wall climb must NOT drop off prematurely with X');
  assert.equal(res.wallFollowCount, 0, 'must NOT trigger off-road Bug2 when cresting a 4m retaining wall');
});

test('GAP-77: followBeacon online pxPerDeg self-calibration adapts when initial sensitivity is 2x too high', async () => {
  // True game sensitivity is 3.0 px/deg, but caller guessed pxPerDeg = 6.5!
  const truePxPerDeg = 3.0;
  let heading = 0;
  let dist = 120;
  let ticks = 0;
  const yaws = [];
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => { await new Promise((r) => setTimeout(r, 15)); },
    log: () => {},
    moveRelative: async (dx) => {
      yaws.push(dx);
      heading = ((heading + dx / truePxPerDeg) % 360 + 360) % 360;
    },
    key: async () => {},
    vision: {
      forwardProbe: async () => ({ hasPrev: true, stalledByFlow: false, centerOccluded: false, openness: { left: 0.7, center: 0.8, right: 0.7 } }),
    },
  };

  const res = await followBeacon(mockSdk, {
    findBeacon: async () => {
      ticks += 1;
      let err = (((90 - heading) % 360) + 540) % 360 - 180;
      if (Math.abs(err) <= 15) dist = Math.max(4, dist - 50);
      return { found: true, x: 800, y: 400, dist };
    },
    readMinimapGuide: async () => {
      let err = (((90 - heading) % 360) + 540) % 360 - 180;
      return { found: true, pathType: 'solid', bearingDeg: err, worldBearing: 90, playerHeadingDeg: heading, headingValid: true, curvatureDeg: 0 };
    },
    pxPerDeg: 6.5,
    maxStepDx: 220,
    arriveDistance: 5,
    guideIntervalMs: 1,
    tickMs: 1,
    maxDurationSec: 5,
  });

  assert.equal(res.ok, true);
  assert.equal(res.arrived, true, `must converge to 90-deg East road even with 2x wrong pxPerDeg, final heading=${heading}, yaws=${JSON.stringify(yaws)}`);
  assert.ok(yaws.length <= 6, `must converge cleanly without oscillation, yaws=${JSON.stringify(yaws)}`);
});

test('GAP-77: createPathSteerer enforces stop-before-turn hysteresis (turnOnlyAngleDeg=35 -> alignResumeDeg=18) and CTE sprint guard', () => {
  const st = createPathSteerer({ pxPerDeg: 3.6, turnOnlyAngleDeg: 35, alignResumeDeg: 18, sprintMaxDeg: 14, maxSprintCtePx: 8 });
  // 50 deg off-axis -> MUST stop moving forward and turn in place!
  const s1 = st.step({ deltaDeg: 50, curvatureDeg: 0, ctePx: 0 });
  assert.equal(s1.alignOnly, true);
  assert.equal(s1.wantMove, false);
  assert.equal(s1.wantSprint, false);
  assert.ok(s1.mouseDx > 60, `expected strong right align turn, got ${s1.mouseDx}`);

  // Still 24 deg off (> alignResumeDeg=18) -> hysteresis keeps alignOnly=true!
  const s2 = st.step({ deltaDeg: 24, curvatureDeg: 0, ctePx: 0 });
  assert.equal(s2.alignOnly, true);
  assert.equal(s2.wantMove, false);

  // Aligned to 12 deg (<= 18) -> resumes forward!
  const s3 = st.step({ deltaDeg: 12, curvatureDeg: 5, ctePx: 2 });
  assert.equal(s3.alignOnly, false);
  assert.equal(s3.wantMove, true);
  assert.equal(s3.wantSprint, true);

  // Large cross-track error (ctePx=12 > 8) -> keeps moving to rejoin centerline, disables sprint!
  const s4 = st.step({ deltaDeg: 8, curvatureDeg: 5, ctePx: 12 });
  assert.equal(s4.wantMove, true);
  assert.equal(s4.wantSprint, false);
});

test('GAP-77: native winhelper guide_path computes 360-deg bilateral-symmetry pointer heading & 1:1 Stanley road centerline', async () => {
  if (process.platform !== 'win32') return;
  const wh = require('../src/engine/winhelper');
  // Synthesize a 160x160 24-bit BMP in memory: dark background, crisp white arrow pointing EAST (90 deg) at (80,80),
  // and a 6px-wide solid yellow road running NORTH (0 deg) along x=80 from y=65 up to y=18!
  const W = 160;
  const H = 160;
  const rowStride = W * 3;
  const buf = Buffer.alloc(54 + rowStride * H, 0);
  buf.fill(20, 54);
  buf.write('BM', 0);
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(W, 18);
  buf.writeInt32LE(-H, 22); // top-down
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  const setPx = (x, y, r, g, b) => {
    if (x < 0 || x >= W || y < 0 || y >= H) return;
    const off = 54 + y * rowStride + x * 3;
    buf[off] = b; buf[off + 1] = g; buf[off + 2] = r;
  };
  // Solid yellow road (R=250, G=230, B=20 -> H~55, S~92%, V~98%) going NORTH from (80,66) to (80,18)
  for (let y = 18; y <= 66; y += 1) {
    for (let x = 77; x <= 83; x += 1) setPx(x, y, 250, 230, 20);
  }
  // White triangle pointer pointing EAST (90 deg) centered at (80,80): base x=74 (y=73..87), tip (89,80) + tiny tail at x=70
  for (let x = 74; x <= 89; x += 1) {
    const halfH = Math.round(((89 - x) / 15) * 7);
    for (let y = 80 - halfH; y <= 80 + halfH; y += 1) setPx(x, y, 252, 248, 235);
  }
  for (let x = 69; x <= 71; x += 1) {
    for (let y = 78; y <= 82; y += 1) setPx(x, y, 248, 240, 210);
  }

  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpBmp = path.join(os.tmpdir(), `meo_guide_test_${process.pid}_${Date.now()}.bmp`);
  fs.writeFileSync(tmpBmp, buf);
  try {
    const imp = await wh.call('import_capture', { filePath: tmpBmp });
    const res = await wh.call('scan', {
      captureId: imp.captureId,
      checks: [{
        id: 'gp',
        kind: 'guide_path',
        region: '0,0,160,160',
        centerX: 80,
        centerY: 80,
        radiusPx: 72,
        excludeInnerRadiusPx: 12,
        hMin: 40,
        hMax: 68,
        sMin: 55,
        vMin: 70,
        lookaheadPx: 24,
        farLookaheadPx: 48,
        solidMinLengthPx: 25,
        solidMinPixels: 80,
        enablePointer: true,
        ptrRadiusPx: 14,
        ptrSMax: 45,
        ptrVMin: 75,
      }],
    });
    const g = res.results.gp;
    assert.equal(g.found, true);
    assert.equal(g.nativeGuide, true);
    assert.equal(g.pathType, 'solid');
    assert.equal(g.pointerFound, true);
    assert.ok(Math.abs(g.playerHeadingDeg - 90) <= 5, `expected East pointer ~90 deg, got ${g.playerHeadingDeg}`);
    assert.ok(g.stanleyBearingDeg <= 6 || g.stanleyBearingDeg >= 354, `expected North road ~0 deg, got ${g.stanleyBearingDeg}`);
    // Player facing East (90), road goes North (0) => relative turn must be ~ -90 deg LEFT!
    assert.ok(Math.abs(g.bearingDeg - (-90)) <= 8, `expected ~-90 deg left turn, got ${g.bearingDeg}`);
  } finally {
    try { fs.unlinkSync(tmpBmp); } catch {}
    await wh.shutdown();
  }
});
