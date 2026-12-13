import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const visionBackend = require('../src/engine/vision-backend');
const { createHorizonController } = require('../src/engine/nav/horizon-controller');
const { createAltitudeController } = require('../src/engine/nav/altitude-controller');
const { createStuckDetector } = require('../src/engine/nav/stuck-detector');
const { createRecoveryPlanner } = require('../src/engine/nav/recovery-planner');
const { createCoverageLedger } = require('../src/engine/nav/coverage-ledger');
const {
  createNoGoField,
  gridDetourAStar,
  optimizeRoute2Opt,
  optimizeRouteWithAvoidZones,
  clusterStuckHotspots,
} = require('../src/engine/nav/route-planner');
const { createRouteRecorder } = require('../src/backend/route-recorder');

after(() => {
  visionBackend.shutdownPro();
});

// Minimal deterministic PNG encoder (RGB) for synthetic OpenCV test fixtures
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function encodeRgbPng(width, height, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0; // filter none
    rgb.copy(raw, y * stride + 1, y * width * 3, (y + 1) * width * 3);
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Render synthetic pinhole ground plane at height H (level camera, hfov=90) at forward offset Z0
function renderPinholeGroundPng(w, h, heightM, zOffsetM) {
  const rgb = Buffer.alloc(w * h * 3);
  const cx = (w - 1) * 0.5;
  const cy = (h - 1) * 0.5;
  const f = w / (2 * Math.tan(Math.PI / 4)); // hfov = 90 deg
  const hashTile = (ix, iz) => {
    let n = Math.imul(ix, 374761393) + Math.imul(iz, 668265263);
    n = (n ^ (n >>> 13)) >>> 0;
    n = Math.imul(n, 1274126177) >>> 0;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  };
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      let v = 180;
      if (y > cy + 4) {
        const dy = y - cy;
        const Z = (heightM * f) / dy;
        const X = ((x - cx) * Z) / f;
        const Wz = Z + zOffsetM;
        // Non-periodic multi-scale ground tiles + smooth blobs so every corner has a unique neighborhood
        const t1 = hashTile(Math.floor(X / 9.0), Math.floor(Wz / 9.0));
        const t2 = hashTile(Math.floor(X / 3.7), Math.floor(Wz / 3.7));
        const wave = 0.5 + 0.5 * Math.sin(X * 0.43 + Wz * 0.17) * Math.cos(Wz * 0.39 - X * 0.23);
        v = Math.max(15, Math.min(245, Math.round(30 + t1 * 115 + t2 * 65 + wave * 35)));
      }
      const idx = (y * w + x) * 3;
      rgb[idx] = v;
      rgb[idx + 1] = v;
      rgb[idx + 2] = v;
    }
  }
  return encodeRgbPng(w, h, rgb);
}

// Render textured scene shifted vertically by shiftY pixels for phase-correlation test
function renderTexturedShiftPng(w, h, shiftY) {
  const rgb = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y += 1) {
    const sy = y - shiftY;
    for (let x = 0; x < w; x += 1) {
      const cell = (((Math.floor(x / 18) * 73) ^ (Math.floor(sy / 18) * 151)) & 255);
      const ring = Math.round(70 * Math.sin(x * 0.17) * Math.cos(sy * 0.19));
      const v = Math.max(15, Math.min(240, 128 + ((cell % 90) - 45) + ring));
      const idx = (y * w + x) * 3;
      rgb[idx] = v;
      rgb[idx + 1] = v;
      rgb[idx + 2] = v;
    }
  }
  return encodeRgbPng(w, h, rgb);
}

test('P0 VisionPro: estimate_ground_height recovers metric altitude & horizon from pinhole perspective motion', async () => {
  assert.equal(visionBackend.isProAvailable(), true, 'VisionPro binary should be built and available');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-vp-p0-'));
  try {
    const f1 = path.join(tmp, 'ground_t0.png');
    const f2 = path.join(tmp, 'ground_t1.png');
    fs.writeFileSync(f1, renderPinholeGroundPng(640, 360, 40.0, 0.0));
    fs.writeFileSync(f2, renderPinholeGroundPng(640, 360, 40.0, 6.0));

    const res = await visionBackend.estimateGroundHeight({
      prevPath: f1,
      sourcePath: f2,
      distance: 6.0,
      hfov: 90.0,
      width: 640,
    });
    assert.equal(res.ok, true);
    assert.equal(res.valid, true, `expected valid metric height, got: ${JSON.stringify(res)}`);
    assert.ok(res.height >= 32 && res.height <= 48, `expected ~40m height, got ${res.height}`);
    assert.ok(Math.abs(res.horizonNorm - 0.5) <= 0.06, `expected horizonNorm ~0.50, got ${res.horizonNorm}`);
    assert.ok(res.leftInliers >= 3 && res.rightInliers >= 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0 VisionPro: vertical_motion_probe distinguishes active descent from ground contact stall', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-vp-vert-'));
  try {
    const f0 = path.join(tmp, 'v0.png');
    const fDesc = path.join(tmp, 'v_desc.png');
    fs.writeFileSync(f0, renderTexturedShiftPng(640, 360, 0));
    // Camera descending -> background shifts upward (-14px)
    fs.writeFileSync(fDesc, renderTexturedShiftPng(640, 360, -14));

    const moving = await visionBackend.verticalMotionProbe({
      prevPath: f0,
      sourcePath: fDesc,
      scale: 0.5,
      stillPx: 1.5,
    });
    assert.equal(moving.ok, true);
    assert.equal(moving.valid, true);
    assert.equal(moving.isStill, false);
    assert.equal(moving.direction, 'descending');
    assert.ok(moving.dyP75 >= 10 && moving.dyP75 <= 18, `expected ~14px shift, got ${moving.dyP75}`);

    const still = await visionBackend.verticalMotionProbe({
      prevPath: fDesc,
      sourcePath: fDesc,
      scale: 0.5,
      stillPx: 1.5,
    });
    assert.equal(still.ok, true);
    assert.equal(still.valid, true);
    assert.equal(still.isStill, true);
    assert.equal(still.direction, 'still');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0 HorizonController: deterministic hardStopReset & PitchDriftWatchdog trigger on speed drop', async () => {
  const pitchCalls = [];
  const actuator = {
    async adjustPitch(dy) { pitchCalls.push(dy); },
  };
  let stopped = false;
  const ctrl = createHorizonController({
    enabled: true,
    mode: 'hard_stop_reset',
    levelOffsetPx: 1040,
    hardStopStepPx: 100,
    hardStopMinDownPx: 1800,
    hardStopMaxDownPx: 3000,
    hardStopIntervalMs: 0,
    hardStopCheckEvery: 5,
    hardStopStillThreshold: 1.5,
    speedDriftWatchdog: true,
    speedDriftRatio: 0.94,
    speedDriftSec: 4.0,
    speedDriftCooldownMs: 10000,
  });

  let sampleIdx = 0;
  const res = await ctrl.hardStopReset({
    actuator,
    stopHover: async () => { stopped = true; },
    sampleSidesDiff: async (isPrime) => {
      if (isPrime) return 0;
      sampleIdx += 1;
      // Still moving until 1800px pushed, then physical stop hits (diff = 0.2)
      return sampleIdx <= 3 ? 8.5 : 0.2;
    },
    now: 1000,
  });

  assert.equal(stopped, true);
  assert.equal(res.ok, true);
  assert.equal(res.limitDetected, true);
  assert.ok(res.downPx >= 1800 && res.downPx < 3000);
  assert.equal(res.pulledUpPx, 1040);
  assert.equal(ctrl.leveled, true);
  assert.equal(ctrl.netHorizonDy, 0);

  // Speed-degradation Pitch Drift Watchdog: 4s below 94% of baseline -> 'pending', next safe tick -> 'relevel'
  const baseT = 20000;
  assert.equal(ctrl.observeCruiseSpeed({ now: baseT, groundSpeed: 9.0, nominalSpeed: 10.0, safe: true }), null);
  assert.equal(ctrl.observeCruiseSpeed({ now: baseT + 2500, groundSpeed: 9.1, nominalSpeed: 9.5, safe: true }), null);
  assert.equal(ctrl.observeCruiseSpeed({ now: baseT + 4200, groundSpeed: 9.1, nominalSpeed: 9.5, safe: true }), 'pending');
  assert.equal(ctrl.observeCruiseSpeed({ now: baseT + 4500, groundSpeed: 9.1, nominalSpeed: 9.5, safe: true }), 'relevel');
});

test('P1 AltitudeController: vertical kinematics, lag compensation, credit refund, EMA bias & phase-correlate touchdown', async () => {
  const ctrl = createAltitudeController({
    enabled: true,
    strategy: 'low_scan',
    targetAltitudeM: 40,
    upRateMps: 8,
    downRateMps: 8,
    forwardClimbGain: 1.5,
    descentLagMs: 900,
    hoverDescend: true,
    hoverDescendStepMs: 600,
    hoverDescendMaxSteps: 6,
    hoverBounceAscendMs: 500,
  });

  // Moving climb gains 1.5x (2s * 8m/s * 1.5 = 24m) and books obstacle climb credit
  ctrl.recordClimb(2000, { moving: true, isObstacleAvoidance: true });
  assert.equal(ctrl.estimatedHeightM, 24);
  assert.equal(ctrl.climbCreditM, 24);

  // Lag-compensated descent: 1400ms press with 900ms startup lag -> only 500ms (4m) deducted
  assert.equal(ctrl.computeLagCompensatedDescendMs(500), 1400);
  const dInfo = ctrl.recordDescend(1400, { lagged: true });
  assert.equal(dInfo.effectiveMs, 500);
  assert.equal(ctrl.estimatedHeightM, 20);
  assert.equal(ctrl.climbCreditM, 20);

  // Feed visual metric heights (~72m) -> credit refund should return capped 8m step
  for (let i = 0; i < 4; i += 1) {
    ctrl.observeVisualHeight({ now: 1000 + i * 500, height: 72, confidence: 0.8, horizonNorm: 0.48 });
  }
  assert.equal(ctrl.computeCreditRefund({ now: 2600, clearAhead: true, marginM: 20 }), 8);

  // External anchor injection smoothly pulls height toward anchor
  const beforeH = ctrl.estimatedHeightM;
  ctrl.injectAnchor({ heightM: 35, confidence: 0.9, now: 3000 });
  assert.ok(ctrl.estimatedHeightM > beforeH);

  // EMA touchdown bias learning
  const learned = ctrl.learnTouchdown(20, 40, 'land');
  assert.equal(learned, 4); // 0.2 * (40 - 20)
  ctrl.setBiasContext('land');
  assert.equal(ctrl.getCruiseBias('land'), 4);

  // Phase-correlate touchdown inside executeDescent: sees motion (14px), then 2 still steps -> stops early & bounces!
  const actions = [];
  const vertSeq = [
    { ok: true, hasPrev: true, valid: true, dyP75: 14.0, isStill: false },
    { ok: true, hasPrev: true, valid: true, dyP75: 0.4, isStill: true },
    { ok: true, hasPrev: true, valid: true, dyP75: 0.3, isStill: true },
  ];
  let vi = 0;
  const execRes = await ctrl.executeDescent({
    actuator: {
      async descend(p) { actions.push(['descend', p.durationMs]); },
      async ascend(p) { actions.push(['ascend', p.durationMs]); },
    },
    stopHover: async () => ({ speedAfter: 0 }),
    runVerticalProbe: async (isReset) => (isReset ? { ok: true, hasPrev: false } : vertSeq[vi++]),
    visualAvoidance: true,
    waypointIndex: 2,
  });
  assert.equal(execRes.touchedGround, true);
  assert.equal(actions.filter(([k]) => k === 'descend').length, 3);
  assert.equal(actions[0][1], 1500); // first step includes 900ms lag compensation
  assert.equal(actions[actions.length - 1][0], 'ascend'); // bounce executed
});

test('P1 StuckDetector & RecoveryPlanner: VMG, slip angle, 5-col freeze separation, trail retreat & TabooZones detour', () => {
  // 1) VMG low forward efficiency
  const detVmg = createStuckDetector({ vmgEnabled: true, vmgMinRatio: 0.35, vmgStallSec: 1.0, nominalSpeedPx: 40 });
  detVmg.evaluatePosition({ now: 0, px: 100, py: 100, heading: 90, aligned: true, isHeldPose: false });
  detVmg.evaluatePosition({ now: 1000, px: 102, py: 100, heading: 90, aligned: true, isHeldPose: false });
  const rVmg = detVmg.evaluatePosition({ now: 2100, px: 104, py: 100, heading: 90, aligned: true, isHeldPose: false });
  assert.equal(rVmg.status, 'stuck');
  assert.equal(rVmg.reason, 'low_vmg');

  // 2) Slip-angle wall sliding (heading North 0 deg, sliding East 90 deg at slow speed)
  const detSlip = createStuckDetector({ slipEnabled: true, slipAngleDeg: 38, slipStallSec: 1.0, nominalSpeedPx: 40 });
  detSlip.evaluatePosition({ now: 0, px: 100, py: 100, heading: 0, aligned: true, isHeldPose: false });
  detSlip.evaluatePosition({ now: 1000, px: 112, py: 100, heading: 0, aligned: true, isHeldPose: false });
  const rSlip = detSlip.evaluatePosition({ now: 2200, px: 124, py: 100, heading: 0, aligned: true, isHeldPose: false });
  assert.equal(rSlip.status, 'stuck');
  assert.equal(rSlip.reason, 'slip_wall_slide');

  // 3) 5-column background motion separates localization freeze (minimap_lag) from real wall stall
  const detFreeze = createStuckDetector({ visualAvoidance: true, stuckWindowSec: 2.0, stuckMinDistPx: 10, sceneMotionThreshold: 2.5 });
  detFreeze.evaluatePosition({ now: 0, px: 500, py: 500, aligned: true, isHeldPose: false, lastProbe: { hasPrev: true, sceneMotion5Col: 6.0 } });
  const rFreeze = detFreeze.evaluatePosition({ now: 2200, px: 501, py: 501, aligned: true, isHeldPose: false, lastProbe: { hasPrev: true, sceneMotion5Col: 6.0 } });
  assert.equal(rFreeze.status, 'minimap_lag');
  assert.equal(rFreeze.reason, 'localization_frozen');

  // 4) RecoveryPlanner trail retreat + overlapping TabooZone escalation + symmetric lateral detour
  const planner = createRecoveryPlanner({ tabooRadiusPx: 80, baseDetourPx: 120, maxDetourPx: 400 });
  for (let i = 0; i <= 10; i += 1) planner.recordPose(i * 15, 0, i * 200);
  const retreat = planner.getRetreatTarget(150, 0, { minDistPx: 40, maxDistPx: 80 });
  assert.ok(retreat && retreat.x >= 70 && retreat.x <= 110, `unexpected retreat: ${JSON.stringify(retreat)}`);

  const m1 = planner.markBlocked(150, 0, 5000);
  assert.equal(m1.detourPx, 120);
  const m2 = planner.markBlocked(160, 10, 5500);
  assert.equal(m2.detourPx, 192); // 1.6x escalation

  const det = planner.chooseLateralDetour({
    now: 6000,
    stuckX: 150,
    stuckY: 0,
    backX: retreat.x,
    backY: retreat.y,
    goalX: 400,
    goalY: 0,
    detourPx: m2.detourPx,
  });
  assert.ok(det && Math.abs(det.y) >= 150, `expected lateral detour perpendicular to X axis, got ${JSON.stringify(det)}`);
});

test('P2 CoverageLedger: verifies 3D spherical dwell confirmation vs high-altitude miss & untrusted altitude', () => {
  const ledger = createCoverageLedger(
    [
      { id: 't1', x: 100, y: 100, label: 'POI-A' },
      { id: 't2', x: 300, y: 100, label: 'POI-B' },
      { id: 't3', x: 500, y: 100, label: 'POI-C' },
    ],
    { radius: 100, minDwellSec: 1.5, metersPerPixel: 1.0 },
  );

  // t1: directly overhead at 40m (d=0, h=40 -> <=100) for 2s with trusted altitude -> CONFIRMED
  ledger.observe({ now: 1000, x: 100, y: 100, altitude: 40, altitudeTrusted: true });
  ledger.observe({ now: 2000, x: 100, y: 100, altitude: 40, altitudeTrusted: true });
  ledger.observe({ now: 2600, x: 100, y: 100, altitude: 40, altitudeTrusted: true });

  // t2: within radius at 35m but altitude UNTRUSTED -> ESTIMATED only
  ledger.observe({ now: 4000, x: 300, y: 100, altitude: 35, estimatedAltitude: 35, altitudeTrusted: false });
  ledger.observe({ now: 5000, x: 300, y: 100, altitude: 35, estimatedAltitude: 35, altitudeTrusted: false });
  ledger.observe({ now: 5700, x: 300, y: 100, altitude: 35, estimatedAltitude: 35, altitudeTrusted: false });

  // t3: flying way too high at 120m (> 100m radius) -> UNCOVERED
  ledger.observe({ now: 7000, x: 500, y: 100, altitude: 120, altitudeTrusted: true });
  ledger.observe({ now: 8600, x: 500, y: 100, altitude: 120, altitudeTrusted: true });

  const sum = ledger.getSummary();
  assert.equal(sum.total, 3);
  assert.equal(sum.confirmed, 1);
  assert.equal(sum.estimatedOnly, 1);
  assert.equal(sum.uncovered, 1);
  assert.equal(ledger.getUncovered().length, 2);
  const art = ledger.toArtifact();
  assert.equal(art.kind, 'coverage_ledger');
});

test('P2 RoutePlanner & Route Studio: hotspot clustering, A* detour around No-Go zones, and 2-opt shortening', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-planner-p2-'));
  try {
    // 1) Synthetic Run Reports with repeated stuck events around (500, 500)
    const runsDir = path.join(tmp, 'runs');
    for (let i = 1; i <= 2; i += 1) {
      const d = path.join(runsDir, `run_${i}`);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'report.json'), JSON.stringify({
        run_id: `run_${i}`,
        project: 'demo-proj',
        flow_id: 'flow_1',
        status: 'error',
        logs: [{ ts: Date.now(), level: 'warn', message: `导航受阻重试 (50${i}, 498)` }],
        artifacts: [{ kind: 'nav_stuck', title: '被困点', data: { x: 500 + i * 5, y: 500 } }],
      }));
    }

    const hotspots = clusterStuckHotspots(runsDir, { project: 'demo-proj', minScore: 2.0 });
    assert.equal(hotspots.length, 1);
    assert.ok(Math.abs(hotspots[0].x - 504) < 15 && Math.abs(hotspots[0].y - 500) < 15);
    assert.ok(hotspots[0].events >= 4);

    // 2) A* local detour around a circular + polygonal No-Go zone
    const zones = [
      { type: 'circle', x: 500, y: 500, radius: 100 },
      { type: 'polygon', points: [[700, 420], [820, 420], [820, 580], [700, 580]], margin: 10 },
    ];
    const field = createNoGoField(zones);
    const optRes = optimizeRouteWithAvoidZones(
      [{ x: 200, y: 500 }, { x: 500, y: 500 }, { x: 1000, y: 500 }],
      zones,
      { stepPx: 35, twoOpt: false },
    );
    assert.equal(optRes.shiftedWaypoints, 1);
    assert.ok(optRes.detoursAdded >= 1);
    for (let i = 0; i < optRes.points.length - 1; i += 1) {
      assert.equal(field.segmentCrosses(optRes.points[i], optRes.points[i + 1]), false, `segment ${i} must clear all No-Go zones`);
    }

    // 3) Open-path 2-opt uncrosses a figure-8 path while preserving start point
    const crossed = [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
      { x: 100, y: 0 },
      { x: 0, y: 100 },
      { x: 200, y: 100 },
    ];
    const uncrossed = optimizeRoute2Opt(crossed);
    const lenOf = (arr) => arr.slice(1).reduce((acc, p, idx) => acc + Math.hypot(p.x - arr[idx].x, p.y - arr[idx].y), 0);
    assert.deepEqual(uncrossed[0], crossed[0]);
    assert.ok(lenOf(uncrossed) < lenOf(crossed) - 10, '2-opt should strictly shorten crossing path');

    // 4) RouteRecorder end-to-end getStuckHotspots & optimizeRoute
    const recorder = createRouteRecorder({ dataDir: tmp });
    const hsApi = recorder.getStuckHotspots({ project: 'demo-proj' });
    assert.equal(hsApi.ok, true);
    assert.equal(hsApi.count, 1);

    const optApi = recorder.optimizeRoute({
      route: {
        name: 'demo-route',
        scope: { project: 'demo-proj' },
        strokes: [{ label: 'S1', points: [{ x: 200, y: 500 }, { x: 800, y: 500 }] }],
      },
      includeHotspots: true,
      stepPx: 35,
    });
    assert.equal(optApi.ok, true);
    assert.equal(optApi.zonesUsed, 1);
    assert.ok(optApi.detoursAdded >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
