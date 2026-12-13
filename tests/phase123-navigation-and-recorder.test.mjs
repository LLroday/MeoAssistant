import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const visionBackend = require('../src/engine/vision-backend');
const {
  smoothRoutePoints,
  followRoute,
  bearingDeg,
  angleDiffDeg,
  dist2d,
} = require('../src/engine/route-follower');
const { createActuator } = require('../src/engine/locomotion');
const { runScriptBody } = require('../src/engine/sandbox');
const { startBackendServer } = require('../src/backend/server');

// Minimal pure-JS PNG encoder for deterministic synthetic forward_probe tests
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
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

function makePngBase64(width, height, pixelFn) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = pixelFn(x, y);
      raw[row + 1 + x * 3] = r & 255;
      raw[row + 2 + x * 3] = g & 255;
      raw[row + 3 + x * 3] = b & 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  const buf = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
  return buf.toString('base64');
}

function createFakeNavSdk() {
  const events = [];
  const held = new Set();
  const sdk = {
    events,
    held,
    key: async (k, mode = 'press', holdMs = 50) => {
      events.push({ type: 'key', key: k, mode, holdMs });
      if (mode === 'down') held.add(k);
      else if (mode === 'up') held.delete(k);
    },
    moveRelative: async (dx, dy, opts = {}) => {
      events.push({ type: 'moveRelative', dx, dy, opts });
    },
    sleep: async (sec) => {
      events.push({ type: 'sleep', sec });
    },
    runLoop: async (hz, fn, opts = {}) => {
      let stopped = false;
      let reason = 'completed';
      let tick = 0;
      const stop = (r = 'stopped') => { stopped = true; reason = r; };
      const t0 = Date.now();
      while (!stopped && tick < 60) {
        tick += 1;
        await fn({ tick, elapsedSec: (Date.now() - t0) / 1000, stop });
      }
      if (opts.releaseKeysOnExit) {
        for (const k of [...held]) {
          await sdk.key(k, 'up');
        }
      }
      return { ticks: tick, reason, elapsedSec: (Date.now() - t0) / 1000 };
    },
  };
  return sdk;
}

test('Phase 1: smoothRoutePoints rounds sharp corners, subdivides long spans & preserves 3D metadata', () => {
  const raw = [
    { x: 0, y: 0, tag: 'start' },
    { x: 300, y: 0, climbMs: 1200, tag: 'cliff' }, // 300px long span + 90 deg sharp right turn!
    { x: 300, y: 300, descendMs: 600 },
  ];
  const smoothed = smoothRoutePoints(raw, { maxSegmentPx: 100, cornerRoundDeg: 50, passes: 1 });
  assert.ok(smoothed.length > raw.length, `expected more points after rounding+subdivision, got ${smoothed.length}`);

  // No segment should exceed maxSegmentPx + tolerance
  for (let i = 1; i < smoothed.length; i += 1) {
    const d = dist2d(smoothed[i - 1].x, smoothed[i - 1].y, smoothed[i].x, smoothed[i].y);
    assert.ok(d <= 101, `segment ${i} too long: ${d}`);
  }
  // Sharp 90 deg corner should now be split into two ~45 deg turns
  let maxTurn = 0;
  for (let i = 1; i < smoothed.length - 1; i += 1) {
    const b1 = bearingDeg(smoothed[i - 1].x, smoothed[i - 1].y, smoothed[i].x, smoothed[i].y);
    const b2 = bearingDeg(smoothed[i].x, smoothed[i].y, smoothed[i + 1].x, smoothed[i + 1].y);
    maxTurn = Math.max(maxTurn, Math.abs(angleDiffDeg(b1, b2)));
  }
  assert.ok(maxTurn <= 50, `expected smoothed max turn <= 50 deg, got ${maxTurn}`);

  // 3D metadata preserved!
  const withClimb = smoothed.find((p) => p.climbMs === 1200);
  const withDescend = smoothed.find((p) => p.descendMs === 600);
  assert.ok(withClimb && withClimb.tag === 'cliff', 'climbMs and tag must be preserved');
  assert.ok(withDescend, 'descendMs must be preserved');

  // Backwards compatibility with plain [[x, y], ...] arrays
  const plain = smoothRoutePoints([[0, 0], [250, 0]], { maxSegmentPx: 100 });
  assert.ok(Array.isArray(plain[0]) && plain.length >= 4);
});

test('Phase 1 & 2: RouteFollower visual optical-flow stall triggers Detach-First recovery, respects open side & plays 3D waypoint actions', async () => {
  const sdk = createFakeNavSdk();
  const route = [
    { x: 0, y: 0 },
    { x: 0, y: -40, climbMs: 900, tag: 'tree_top' },
    { x: 0, y: -120 },
  ];

  let tickCount = 0;
  const poseSeq = [
    { found: true, x: 0, y: 0, heading: 0 },
    { found: true, x: 0, y: -2, heading: 0 }, // stalled tick 1
    { found: true, x: 0, y: -2, heading: 0 }, // stalled tick 2 -> visual trigger!
    { found: true, x: 0, y: -45, heading: 0 }, // jumped past wp 1 -> executes climbMs: 900!
    { found: true, x: 0, y: -115, heading: 0 }, // arrives at goal
  ];

  const navRes = await followRoute(sdk, route, {
    hz: 20,
    lookaheadPx: 30,
    arriveRadiusPx: 12,
    headingSource: 'visual',
    flightMode: true,
    sprintKey: 'shift',
    climbKey: 'space',
    climbHoldMs: 1000,
    reverseHoldMs: 520,
    visualAvoidance: true,
    visualProbeEvery: 1,
    flowStallThreshold: 2,
    getPose: async () => poseSeq[Math.min(tickCount++, poseSeq.length - 1)],
    forwardProbe: async ({ tick }) => {
      if (tick === 2 || tick === 3) {
        return {
          ok: true,
          hasPrev: true,
          flowMag: 0.04,
          movingRatio: 0.01,
          stalledByFlow: true,
          centerOccluded: false,
          openness: { left: 0.20, center: 0.25, right: 0.82, top: 0.75 },
          steerHintDeg: 20,
          climbHint: true,
        };
      }
      return {
        ok: true,
        hasPrev: true,
        flowMag: 3.2,
        movingRatio: 0.72,
        stalledByFlow: false,
        centerOccluded: false,
        openness: { left: 0.7, center: 0.8, right: 0.7, top: 0.9 },
        steerHintDeg: 0,
        climbHint: false,
      };
    },
  });

  assert.equal(navRes.ok, true);
  assert.equal(navRes.reason, 'arrived');
  assert.equal(navRes.visualRecoveries, 1, 'should trigger 1 visual recovery via optical-flow stall');

  // Verify Detach-First sequence: W up BEFORE S down BEFORE Space climb!
  const wUpIdx = sdk.events.findIndex((e) => e.type === 'key' && e.key === 'w' && e.mode === 'up');
  const sDownIdx = sdk.events.findIndex((e) => e.type === 'key' && e.key === 's' && e.mode === 'down');
  const spaceClimbIdx = sdk.events.findIndex((e) => e.type === 'key' && e.key === 'space' && e.mode === 'press' && e.holdMs === 1000);
  assert.ok(wUpIdx >= 0 && sDownIdx > wUpIdx && spaceClimbIdx > sDownIdx, 'Detach-First must release W -> press S -> press Space');

  // Verify 3D waypoint climbMs (900ms) was played back when passing waypoint #1
  const wpClimb = sdk.events.find((e) => e.type === 'key' && e.key === 'space' && e.mode === 'press' && e.holdMs === 900);
  assert.ok(wpClimb, 'Expected recorded 3D waypoint climbMs=900 to be executed');
});

test('Bugfix Regression: centerOccluded over green meadow does NOT false-trigger while moving, and onStuck handled resets stuckCount', async () => {
  const sdk = createFakeNavSdk();
  const route = [
    { x: 0, y: 0 },
    { x: 0, y: -40 },
    { x: 0, y: -80 },
    { x: 0, y: -120 },
  ];
  // 1) Flying freely over green grassland (centerOccluded=true, flow healthy, minimap advancing) -> 0 recoveries!
  let yPos = 0;
  const freeRes = await followRoute(sdk, route, {
    hz: 20,
    lookaheadPx: 30,
    arriveRadiusPx: 12,
    headingSource: 'visual',
    flightMode: true,
    visualAvoidance: true,
    visualProbeEvery: 1,
    getPose: async () => {
      yPos -= 15;
      return { found: true, x: 0, y: Math.max(-120, yPos), heading: 0 };
    },
    forwardProbe: async () => ({
      ok: true,
      hasPrev: true,
      flowMag: 3.1,
      flowP85: 5.2,
      movingRatio: 0.96,
      stalledByFlow: false,
      centerOccluded: true, // green meadow below
      openness: { left: 0.5, center: 0.4, right: 0.5, top: 0.8 },
      steerHintDeg: 0,
      climbHint: true,
    }),
  });
  assert.equal(freeRes.ok, true);
  assert.equal(freeRes.stuckRecoveries, 0, 'Open-air movement with centerOccluded=true must NEVER trigger false recovery');

  // 2) After onStuck returns "handled", stuckCount & flowStallTicks MUST reset so waypoints do not runaway-skip!
  const sdk2 = createFakeNavSdk();
  const longRoute = Array.from({ length: 10 }, (_, i) => ({ x: 0, y: -i * 40 }));
  let t2 = 0;
  let onStuckCalls = 0;
  await followRoute(sdk2, longRoute, {
    hz: 20,
    lookaheadPx: 30,
    arriveRadiusPx: 12,
    headingSource: 'visual',
    flightMode: true,
    visualAvoidance: true,
    visualProbeEvery: 1,
    flowStallThreshold: 2,
    maxStuckRetries: 2,
    getPose: async ({ stop }) => {
      t2 += 1;
      if (t2 > 14) stop('done');
      return { found: true, x: 0, y: 0, heading: 0 };
    },
    forwardProbe: async () => ({
      ok: true,
      hasPrev: true,
      flowMag: 0.05,
      flowP85: 0.12,
      movingRatio: 0.02,
      stalledByFlow: true,
      centerOccluded: false,
      openness: { left: 0.4, center: 0.4, right: 0.6, top: 0.8 },
      steerHintDeg: 0,
      climbHint: false,
    }),
    onStuck: async ({ skipWaypoint }) => {
      onStuckCalls += 1;
      skipWaypoint(2);
      return 'handled';
    },
  });
  assert.ok(onStuckCalls <= 2, `onStuck must NOT runaway-skip every tick after returning handled (got ${onStuckCalls} calls in 14 ticks)`);
});

test('Bugfix Regression: meo.findText supports VM cross-realm RegExp literals inside sandbox', async () => {
  const ctx = {
    dryRun: false,
    checkStop: () => {},
    gate: async () => {},
    log: () => {},
    capture: async () => ({ captureId: 1, width: 1920, height: 1080 }),
    ocr: async () => ([
      { text: '提升高度', x: 1750, y: 620 },
      { text: '退出骑乘', x: 1750, y: 680 },
    ]),
    host: {},
  };
  const res = await runScriptBody(ctx, `
    const hit = await meo.findText(/退出骑乘|提升高度/i, { region: "1400,500,500,400", preprocess: "auto" });
    return { found: hit.found, text: hit.text };
  `);
  assert.equal(res.outputs.result.found, true, 'Cross-realm VM RegExp must match OCR text in meo.findText');
  assert.equal(res.outputs.result.text, '提升高度');
});

test('Bugfix Regression: RouteFollower ignores stale held/weak poses and suppresses false minimap recovery during strong optical flow', async () => {
  const sdk = createFakeNavSdk();
  const route = [
    { x: 0, y: 0 },
    { x: 0, y: -120 },
  ];
  let tick = 0;
  let lagCount = 0;
  // Simulate MapTracker returning stale held=true poses for 10 ticks while flying fast (strong optical flow)
  const navRes = await followRoute(sdk, route, {
    hz: 20,
    lookaheadPx: 30,
    arriveRadiusPx: 12,
    headingSource: 'visual',
    flightMode: true,
    stuckWindowSec: 0.6,
    visualAvoidance: true,
    visualProbeEvery: 1,
    getPose: async () => {
      tick += 1;
      if (tick <= 10) return { found: true, state: 'weak', held: true, x: 0, y: 0, heading: 0 };
      return { found: true, state: 'tracking', x: 0, y: -120, heading: 0 };
    },
    forwardProbe: async () => ({
      ok: true,
      hasPrev: true,
      flowMag: 3.4,
      flowP85: 5.8,
      movingRatio: 0.96,
      stalledByFlow: false,
      centerOccluded: false,
      openness: { left: 0.7, center: 0.7, right: 0.7, top: 0.9 },
      steerHintDeg: 0,
      climbHint: false,
    }),
    onMinimapLag: () => { lagCount += 1; },
  });
  assert.equal(navRes.ok, true);
  assert.equal(navRes.stuckRecoveries, 0, 'Stale held/weak minimap poses must NEVER trigger false 3D evasion');
});

test('Bugfix Regression: Closed-loop autoLevelHorizon is symmetric (up & down) and strictly bounded against upward ratchet', async () => {
  // 1) Staring at ground -> pitches UP (-dy), strictly bounded by maxNetHorizonUpPx even if stuck in dark cave!
  const sdk = createFakeNavSdk();
  const route = [{ x: 0, y: 0 }, { x: 0, y: -300 }];
  let tick = 0;
  const navRes = await followRoute(sdk, route, {
    hz: 20,
    lookaheadPx: 30,
    arriveRadiusPx: 12,
    headingSource: 'visual',
    flightMode: true,
    visualAvoidance: true,
    visualProbeEvery: 1,
    autoLevelHorizon: true,
    horizonStepDy: 60,
    horizonCooldownMs: 0,
    horizonTriggerTicks: 2,
    maxNetHorizonUpPx: 120,
    getPose: async () => {
      tick += 1;
      return { found: true, state: 'tracking', x: 0, y: Math.max(-300, -tick * 25), heading: 0 };
    },
    forwardProbe: async () => ({
      ok: true,
      hasPrev: true,
      flowMag: 3.0,
      flowP85: 5.0,
      movingRatio: 0.92,
      stalledByFlow: false,
      centerOccluded: false,
      horizonY: 0,
      topSkyRatio: 0.02,
      topGroundRatio: 0.82,
      horizonPitchHint: 1,
      pitchError: 1.0,
      openness: { left: 0.6, center: 0.6, right: 0.6, top: 0.2 },
      steerHintDeg: 0,
      climbHint: false,
    }),
  });
  assert.equal(navRes.ok, true);
  assert.ok(navRes.horizonCorrections >= 1, `expected >= 1 upward horizon correction, got ${navRes.horizonCorrections}`);
  const totalUpDy = sdk.events
    .filter((e) => e.type === 'moveRelative' && e.dy < 0)
    .reduce((acc, e) => acc + e.dy, 0);
  assert.ok(totalUpDy >= -120 && totalUpDy < 0, `total upward dy must be bounded by -maxNetHorizonUpPx (-120), got ${totalUpDy}`);

  // 2) Staring up into smooth blue sky -> native forward_probe returns hint=-1 AND RouteFollower pitches DOWN (+dy)!
  const skyB64 = makePngBase64(320, 180, (x, y) => [135, 195, 245]); // smooth open sky
  const skyProbe = await visionBackend.forwardProbe({ sourceImage: skyB64, slot: 'sky_test', reset: true, excludeAvatar: false });
  assert.equal(skyProbe.horizonPitchHint, -1, `expected smooth blue sky horizonPitchHint=-1, got ${skyProbe.horizonPitchHint} (horizonY=${skyProbe.horizonY}, upperSky=${skyProbe.upperSkyRatio}, botSky=${skyProbe.bottomSkyRatio})`);
  assert.ok(skyProbe.pitchError < 0);

  const sdk2 = createFakeNavSdk();
  let t2 = 0;
  await followRoute(sdk2, [{ x: 0, y: 0 }, { x: 0, y: -120 }], {
    hz: 20,
    lookaheadPx: 30,
    arriveRadiusPx: 12,
    headingSource: 'visual',
    flightMode: true,
    visualAvoidance: true,
    visualProbeEvery: 1,
    autoLevelHorizon: true,
    horizonStepDy: 60,
    horizonCooldownMs: 0,
    horizonTriggerTicks: 2,
    getPose: async () => {
      t2 += 1;
      return { found: true, state: 'tracking', x: 0, y: Math.max(-120, -t2 * 25), heading: 0 };
    },
    forwardProbe: async () => skyProbe,
  });
  const pitchDownMove = sdk2.events.find((e) => e.type === 'moveRelative' && e.dy > 0);
  assert.ok(pitchDownMove, 'expected positive dy (mouse DOWN) when staring up into smooth sky');
});

test('Engine AGL Altitude Control: low_scan strategy, Mean-Flow Close-Ground Veto (wingtip P85 immunity), cliff hover-descent & bounce', async () => {
  // 1) Close-Ground Veto via botFlowMag (mean lower-band flow): genuine ~15m cruise (botFlowMag=3.6) must NEVER descend into floor!
  const sdkLow = createFakeNavSdk();
  let tLow = 0;
  const origNow = Date.now;
  let fakeTime = 1_700_000_000_000;
  Date.now = () => fakeTime;
  try {
    const lowRes = await followRoute(sdkLow, [{ x: 0, y: 0 }, { x: 0, y: -300 }], {
      hz: 10,
      lookaheadPx: 40,
      arriveRadiusPx: 15,
      headingSource: 'visual',
      flightMode: true,
      descendKey: 'ctrl',
      visualAvoidance: true,
      visualProbeEvery: 1,
      altitudeStrategy: 'low_scan',
      altitudeControl: true,
      aglHighThreshold: 5.4,
      groundCloseBotFlowMag: 3.2,
      altitudeTriggerTicks: 2,
      getPose: async () => {
        tLow += 1;
        fakeTime += 250;
        return { found: true, state: 'tracking', x: 0, y: Math.max(-300, -tLow * 25), heading: 0 };
      },
      forwardProbe: async () => ({
        ok: true,
        hasPrev: true,
        flowMag: 3.8,
        flowP85: 5.6,
        botFlowMag: 3.6, // genuinely fast close ground mean flow -> VETO descent!
        botFlowP85: 5.4,
        movingRatio: 0.92,
        stalledByFlow: false,
        centerOccluded: false,
        horizonPitchHint: 0,
        pitchError: 0,
        openness: { left: 0.7, center: 0.7, right: 0.7, top: 0.9 },
        steerHintDeg: 0,
        climbHint: false,
      }),
    });
    assert.equal(lowRes.ok, true);
    assert.equal(lowRes.altitudeDescents, 0, 'Close-Ground Veto must prevent descending into floor at normal cruise height');

    // 2) Giant cliff off plateau WITH flapping mount wingtips (botFlowP85=5.2 high noise, but botFlowMag=0.45 far ground!):
    //    Also tests active stopBrakeKey ('s') + readSpeed closed-loop auto-move cancellation (909 -> 0)
    //    AND vertical flowYMean touch-ground detection even while flapping wings keep flowP85=4.2!
    const sdk = createFakeNavSdk();
    let tick = 0;
    let hoverProbeSteps = 0;
    let speedReads = 0;
    const altReasons = [];
    const navRes = await followRoute(sdk, [{ x: 0, y: 0 }, { x: 0, y: -400 }], {
      hz: 10,
      lookaheadPx: 40,
      arriveRadiusPx: 15,
      headingSource: 'visual',
      flightMode: true,
      descendKey: 'ctrl',
      climbKey: 'space',
      stopBrakeKey: 's',
      stopBrakeMs: 180,
      stopBrakeWaitMs: 0,
      readSpeed: async () => {
        speedReads += 1;
        // First read still shows sticky auto-move (909) -> triggers secondary W tap + S brake -> second read shows 0!
        return speedReads === 1 ? 909 : 0;
      },
      visualAvoidance: true,
      visualProbeEvery: 1,
      altitudeStrategy: 'low_scan',
      altitudeControl: true,
      aglHighThreshold: 7.2,
      aglMaxEffectiveThreshold: 8.5,
      groundCloseBotFlowMag: 2.3,
      altitudeTriggerTicks: 2,
      hoverDescend: true,
      hoverDescendStepMs: 650,
      hoverDescendMaxSteps: 8,
      hoverBounceAscendMs: 900,
      altitudeDescendCooldownMs: 2200,
      onAltitudeAdjust: ({ reason }) => altReasons.push(reason),
      getPose: async () => {
        tick += 1;
        fakeTime += 250;
        return { found: true, state: 'tracking', x: 0, y: Math.max(-400, -tick * 25), heading: 0 };
      },
      forwardProbe: async ({ descending, reset }) => {
        if (descending) {
          if (reset) return { ok: true, hasPrev: false, flowMag: 0, flowP85: 0, flowYMean: 0, stalledByFlow: false };
          hoverProbeSteps += 1;
          // Step 1-2: actively descending in open air (strong upward background flowYMean = -2.1)
          if (hoverProbeSteps < 3) {
            return { ok: true, hasPrev: true, flowMag: 2.4, flowP85: 4.5, flowYMean: -2.1, stalledByFlow: false, centerOccluded: false };
          }
          // Step 3: touched ground! Butterfly wings still flap (flowP85=4.2!), but vertical flowYMean collapses to 0.05!
          return { ok: true, hasPrev: true, flowMag: 0.95, flowP85: 4.2, flowYMean: 0.05, stalledByFlow: false, centerOccluded: false };
        }
        return {
          ok: true,
          hasPrev: true,
          flowMag: 1.5,
          flowP85: 5.5,
          botFlowMag: 0.45, // far ground off cliff
          botFlowP85: 5.2,  // flapping mount wingtip spike must NOT false-veto!
          movingRatio: 0.65,
          stalledByFlow: false,
          centerOccluded: false,
          horizonPitchHint: 0,
          pitchError: 0,
          openness: { left: 0.7, center: 0.7, right: 0.7, top: 0.9 },
          steerHintDeg: 0,
          climbHint: false,
        };
      },
    });
    assert.equal(navRes.ok, true);
    assert.ok(navRes.altitudeDescents >= 1, 'expected hover-stop continuous descent even with high wingtip botFlowP85');
    assert.equal(altReasons[0], 'agl_cliff');
    const wUpIdx = sdk.events.findIndex((e) => e.type === 'key' && e.key === 'w' && e.mode === 'up');
    const brakePress = sdk.events.find((e) => e.type === 'key' && e.key === 's' && e.mode === 'press' && e.holdMs === 180);
    const retryBrake = sdk.events.find((e) => e.type === 'key' && e.key === 's' && e.mode === 'press' && e.holdMs === 260);
    const ctrlPresses = sdk.events.filter((e) => e.type === 'key' && e.key === 'ctrl' && e.mode === 'press' && e.holdMs === 650);
    const bouncePress = sdk.events.find((e) => e.type === 'key' && e.key === 'space' && e.mode === 'press' && e.holdMs === 900);
    assert.ok(wUpIdx >= 0, 'Hover-descent must stop forward W first');
    assert.ok(brakePress, 'Hover-descent must tap stopBrakeKey (S) to cancel sticky auto-move');
    assert.ok(retryBrake, 'When readSpeed still reports 909, actuator must apply secondary brake to force speed=0');
    assert.ok(ctrlPresses.length >= 3, `expected continuous multi-step Ctrl descent (>=3 steps), got ${ctrlPresses.length}`);
    assert.ok(bouncePress, 'expected 900ms Space safety clearance bounce upon flowYMean ground touch even with wingtip P85=4.2');

    // 3) low_scan maxUncheckedHighSec safety-net re-anchor: prolonged flight without close ground confirmation triggers timeout descent
    const sdkTimeout = createFakeNavSdk();
    let tOut = 0;
    const timeoutReasons = [];
    const timeoutRes = await followRoute(sdkTimeout, [{ x: 0, y: 0 }, { x: 0, y: -500 }], {
      hz: 10,
      lookaheadPx: 40,
      arriveRadiusPx: 15,
      headingSource: 'visual',
      flightMode: true,
      descendKey: 'ctrl',
      climbKey: 'space',
      visualAvoidance: true,
      visualProbeEvery: 1,
      altitudeStrategy: 'low_scan',
      altitudeControl: true,
      aglHighThreshold: 5.4,
      groundCloseBotFlowMag: 3.2,
      altitudeTriggerTicks: 2,
      maxUncheckedHighSec: 2,
      hoverDescend: true,
      hoverDescendStepMs: 1100,
      hoverDescendMaxSteps: 2,
      hoverBounceAscendMs: 750,
      onAltitudeAdjust: ({ reason }) => timeoutReasons.push(reason),
      getPose: async () => {
        tOut += 1;
        fakeTime += 500;
        return { found: true, state: 'tracking', x: 0, y: Math.max(-500, -tOut * 12), heading: 0 };
      },
      forwardProbe: async ({ descending, reset }) => {
        if (descending) {
          if (reset) return { ok: true, hasPrev: false, flowMag: 0, flowP85: 0, stalledByFlow: false };
          return { ok: true, hasPrev: true, flowMag: 0.1, flowP85: 0.2, stalledByFlow: true, centerOccluded: false };
        }
        return {
          ok: true,
          hasPrev: true,
          flowMag: 2.0,
          flowP85: 3.1,
          botFlowMag: 2.6, // borderline height: vMap=24, botFlowRate=5.2 -> AGL=4.61 (between 3.67 close-confirm & 5.4 cliff!)
          botFlowP85: 3.8,
          movingRatio: 0.80,
          stalledByFlow: false,
          centerOccluded: false,
          horizonPitchHint: 0,
          pitchError: 0,
          openness: { left: 0.7, center: 0.7, right: 0.7, top: 0.9 },
          steerHintDeg: 0,
          climbHint: false,
        };
      },
    });
    assert.equal(timeoutRes.ok, true);
    assert.ok(timeoutReasons.includes('altitude_timeout'), `expected altitude_timeout re-anchor, got ${JSON.stringify(timeoutReasons)}`);

    // 4) onMinimapLag soft-relock resets posHistory so transient minimap lag NEVER triggers false Space climb recovery!
    const sdkLag = createFakeNavSdk();
    let tLag = 0;
    let lagCalls = 0;
    let recoveries = 0;
    const lagRes = await followRoute(sdkLag, [{ x: 0, y: 0 }, { x: 0, y: -250 }], {
      hz: 10,
      lookaheadPx: 40,
      arriveRadiusPx: 15,
      headingSource: 'visual',
      flightMode: true,
      climbKey: 'space',
      visualAvoidance: true,
      visualProbeEvery: 1,
      altitudeControl: false,
      stuckWindowSec: 1.5,
      stuckMinDistPx: 12,
      onMinimapLag: () => { lagCalls += 1; },
      onRecovery: () => { recoveries += 1; },
      getPose: async () => {
        tLag += 1;
        fakeTime += 250;
        // First 9 ticks: minimap lags at (0, -10) while optical flow proves strong free flight; then relocks & arrives!
        const y = tLag <= 9 ? -10 : Math.max(-250, -(tLag - 8) * 35);
        return { found: true, state: 'tracking', x: 0, y, heading: 0 };
      },
      forwardProbe: async () => ({
        ok: true,
        hasPrev: true,
        flowMag: 2.6,
        flowP85: 4.5,
        movingRatio: 0.9,
        stalledByFlow: false,
        centerOccluded: false,
        horizonPitchHint: 0,
        pitchError: 0,
        openness: { left: 0.8, center: 0.8, right: 0.8, top: 0.9 },
        steerHintDeg: 0,
        climbHint: false,
      }),
    });
    assert.equal(lagRes.ok, true);
    assert.ok(lagCalls >= 1, `expected onMinimapLag to fire during transient lag, got ${lagCalls}`);
    assert.equal(recoveries, 0, 'transient minimap lag with strong optical flow must NOT trigger false Space climb recovery');
  } finally {
    Date.now = origNow;
  }
});

test('Engine Decoupling: Pluggable Locomotion Actuator (pitch_glide preset & custom descend hook) works without Space/Ctrl', async () => {
  // 1) pitch_glide preset: ascend/descend pitches camera + thrusts forward (zero Space/Ctrl pressed!)
  const sdk1 = createFakeNavSdk();
  const glideAct = createActuator(sdk1, { preset: 'pitch_glide', glidePitchPx: 100 });
  await glideAct.ascend({ durationMs: 300 });
  await glideAct.descend({ durationMs: 400 });
  assert.equal(sdk1.events.some((e) => e.type === 'key' && (e.key === 'space' || e.key === 'ctrl')), false, 'pitch_glide must NOT press Space/Ctrl');
  assert.ok(sdk1.events.some((e) => e.type === 'moveRelative' && e.dy === -100), 'pitch_glide ascend must pitch camera UP');
  assert.ok(sdk1.events.some((e) => e.type === 'moveRelative' && e.dy === 100), 'pitch_glide descend must pitch camera DOWN');

  // 2) Custom actuator callback injected into RouteFollower AGL altitude descent (even while actively turning!)
  const sdk2 = createFakeNavSdk();
  let customDescends = 0;
  let tick = 0;
  const origNow = Date.now;
  let fakeTime = 1_700_000_000_000;
  Date.now = () => fakeTime;
  try {
    const res = await followRoute(sdk2, [{ x: 0, y: 0 }, { x: 100, y: -300 }, { x: 250, y: -450 }], {
      hz: 10,
      lookaheadPx: 40,
      arriveRadiusPx: 15,
      headingSource: 'velocity', // turns flush velHistory, proving speedHistory keeps AGL working!
      flightMode: true,
      visualAvoidance: true,
      visualProbeEvery: 1,
      altitudeControl: true,
      aglHighThreshold: 4.0,
      altitudeTriggerTicks: 3,
      altitudeDescendCooldownMs: 800,
      actuator: {
        preset: 'flight_3d',
        moveKey: 'w',
        descend: async ({ durationMs }) => {
          customDescends += 1;
          sdk2.events.push({ type: 'custom_descend', durationMs });
        },
      },
      getPose: async () => {
        tick += 1;
        fakeTime += 250;
        const x = Math.min(250, tick * 15);
        const y = Math.max(-450, -tick * 25);
        return { found: true, state: 'tracking', x, y, heading: 30 };
      },
      forwardProbe: async () => ({
        ok: true,
        hasPrev: true,
        flowMag: 1.2,
        flowP85: 2.0,
        botFlowMag: 0.35, // far ground off cliff
        botFlowP85: 0.55,
        movingRatio: 0.60,
        stalledByFlow: false,
        centerOccluded: false,
        horizonPitchHint: 0,
        pitchError: 0,
        openness: { left: 0.7, center: 0.7, right: 0.7, top: 0.9 },
        steerHintDeg: 0,
        climbHint: false,
      }),
    });
    assert.equal(res.ok, true);
    assert.ok(customDescends >= 1, `expected custom actuator.descend to be called during curved cliff flight, got ${customDescends}`);
    assert.equal(sdk2.events.some((e) => e.type === 'key' && e.key === 'ctrl'), false, 'custom descend override must replace hardcoded Ctrl');
  } finally {
    Date.now = origNow;
  }
});

test('Frontend Artifacts API: GET /api/artifacts/recent lists persisted runs and enriches offline mapPreviewUrl', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-arts-recent-'));
  // Seed a mock offline map image & persisted run artifacts.json
  fs.mkdirSync(path.join(tmpData, 'user-data', 'maps'), { recursive: true });
  fs.writeFileSync(path.join(tmpData, 'user-data', 'maps', 'xysg_z7_d8.png'), Buffer.from([137, 80, 78, 71]));
  fs.mkdirSync(path.join(tmpData, 'runs', 'run_demo_1'), { recursive: true });
  fs.writeFileSync(path.join(tmpData, 'runs', 'run_demo_1', 'artifacts.json'), JSON.stringify({
    run_id: 'run_demo_1',
    flow_id: 'flow_demo',
    flow_name: '自动扫图演示',
    updated_at: Date.now(),
    artifacts: [
      {
        id: 'art_1',
        ts: Date.now(),
        kind: 'pin',
        title: '特殊奇波 #1',
        summary: '[小地图] score=0.78',
        data: { region: 'xysg', regionName: '新芽山谷', x: 2800, y: 3500, url: '/media/captures/demo.jpg' },
        tags: ['special_kibo'],
      },
    ],
  }));
  const srv = await startBackendServer({ port: 0, dataDir: tmpData });
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/artifacts/recent`).then((r) => r.json());
    assert.equal(res.ok, true);
    assert.equal(res.count, 1);
    assert.equal(res.runs[0].pinCount, 1);
    assert.ok(res.runs[0].artifacts[0].mapPreviewUrl.includes('xysg_z7_d8.png'), 'should auto-resolve offline d8 mapPreviewUrl');
  } finally {
    await srv.shutdown();
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('Phase 1: Dynamic corner slowdown disables Shift sprint before sharp 90-degree turn', async () => {
  const sdk = createFakeNavSdk();
  const sharpRoute = [
    { x: 0, y: 0 },
    { x: 0, y: -35 },
    { x: 80, y: -35 }, // 90 deg right turn!
  ];
  let step = 0;
  const sprintingHistory = [];
  await followRoute(sdk, sharpRoute, {
    hz: 20,
    lookaheadPx: 25,
    arriveRadiusPx: 10,
    headingSource: 'visual',
    sprintKey: 'shift',
    cornerSlowdown: true,
    cornerSlowdownDeg: 40,
    getPose: async () => {
      step += 1;
      if (step === 1) return { found: true, x: 0, y: -5, heading: 0 };
      return { found: true, x: 80, y: -35, heading: 90 };
    },
    onTick: ({ sprinting }) => { sprintingHistory.push(sprinting); },
  });
  assert.equal(sprintingHistory[0], false, 'Shift sprint should be disabled approaching a 90-degree sharp corner');
});

test('Phase 2: Native Vision Pro forward_probe detects static stall, motion flow, canopy occlusion & left/right openness', async () => {
  assert.ok(visionBackend.isProAvailable(), 'meo-vision-pro.exe must be available');

  // Frame A: bright open sky on the RIGHT, dark/dense green forest canopy on the LEFT & CENTER
  const frameCanopyLeft = makePngBase64(320, 180, (x, y) => {
    if (x > 210) return [185, 225, 250]; // open blue sky on right
    const checker = ((x >> 2) + (y >> 2)) & 1;
    return checker ? [32, 130, 40] : [18, 88, 22]; // textured green foliage on left & center
  });
  // Frame B: shifted textured pattern horizontally by 12px (strong optical flow)
  const frameShifted = makePngBase64(320, 180, (x, y) => {
    const sx = x + 12;
    if (sx > 210) return [185, 225, 250];
    const checker = ((sx >> 2) + (y >> 2)) & 1;
    return checker ? [32, 130, 40] : [18, 88, 22];
  });

  await visionBackend.forwardProbeReset('test_slot');
  const p1 = await visionBackend.forwardProbe({ sourceImage: frameCanopyLeft, slot: 'test_slot', excludeAvatar: false });
  assert.equal(p1.ok, true);
  assert.equal(p1.hasPrev, false);
  assert.equal(p1.centerOccluded, true, `expected centerOccluded=true, got foliage=${p1.foliageRatio} edge=${p1.edgeDensity}`);
  assert.ok(p1.openness.right > p1.openness.left + 0.15, `expected right openness (${p1.openness.right}) > left (${p1.openness.left})`);
  assert.ok(p1.steerHintDeg > 5, `expected positive (rightward) steerHintDeg, got ${p1.steerHintDeg}`);

  // Identical second frame -> stalledByFlow MUST be true
  const p2 = await visionBackend.forwardProbe({ sourceImage: frameCanopyLeft, slot: 'test_slot', excludeAvatar: false });
  assert.equal(p2.hasPrev, true);
  assert.equal(p2.stalledByFlow, true, `expected static frame stalledByFlow=true, flowMag=${p2.flowMag}`);

  // Shifted third frame -> moving optical flow -> stalledByFlow MUST be false
  const p3 = await visionBackend.forwardProbe({ sourceImage: frameShifted, slot: 'test_slot', excludeAvatar: false });
  assert.equal(p3.hasPrev, true);
  assert.equal(p3.stalledByFlow, false, `expected shifted frame stalledByFlow=false, flowMag=${p3.flowMag}`);
  assert.ok(p3.flowMag > 0.8, `expected measurable flowMag > 0.8, got ${p3.flowMag}`);
});

test('Phase 3: winhelper get_key_states RPC returns boolean map for requested keys', async () => {
  const res = await winhelper.call('get_key_states', { keys: ['space', 'ctrl', 'shift', 't'] }, 5000);
  assert.equal(res.ok, true);
  assert.equal(typeof res.states.space, 'boolean');
  assert.equal(typeof res.states.ctrl, 'boolean');
  assert.equal(typeof res.states.shift, 'boolean');
  assert.equal(typeof res.states.t, 'boolean');
});

test('Phase 3: Route Studio REST APIs (/api/routes, load, save, smooth, record/status) & path traversal guard', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-routes-test-'));
  const srv = await startBackendServer({ port: 0, dataDir: tmpData });
  try {
    const base = `http://127.0.0.1:${srv.port}`;

    // 1) Save a 3D .meoroute.json
    const saveRes = await fetch(`${base}/api/routes/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: 'routes/demo_flight.meoroute.json',
        route: {
          name: '演示 3D 飞行路线',
          worldSize: 8192,
          strokes: [
            {
              label: '第 1 段',
              points: [
                { x: 1000, y: 1000, tag: 'takeoff', climbMs: 1500 },
                { x: 1350, y: 1000, climbMs: 800 },
                { x: 1350, y: 1350, descendMs: 500 },
              ],
            },
          ],
        },
      }),
    }).then((r) => r.json());
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.path, 'routes/demo_flight.meoroute.json');
    assert.equal(saveRes.stats.actionCount, 3);
    assert.equal(saveRes.stats.sharpTurnCount, 1);

    // 2) List routes
    const listRes = await fetch(`${base}/api/routes`).then((r) => r.json());
    assert.equal(listRes.ok, true);
    assert.equal(listRes.count, 1);
    assert.equal(listRes.routes[0].path, 'routes/demo_flight.meoroute.json');

    // 3) Smooth route via API -> generates *_smooth.meoroute.json with 0 sharp turns!
    const smoothRes = await fetch(`${base}/api/routes/smooth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'routes/demo_flight.meoroute.json', max_segment_px: 100, corner_round_deg: 50 }),
    }).then((r) => r.json());
    assert.equal(smoothRes.ok, true);
    assert.equal(smoothRes.path, 'routes/demo_flight_smooth.meoroute.json');
    assert.equal(smoothRes.beforeStats.sharpTurnCount, 1);
    assert.equal(smoothRes.afterStats.sharpTurnCount, 0);
    assert.ok(smoothRes.afterStats.maxSegmentPx <= 105);
    assert.equal(smoothRes.afterStats.actionCount, 3, '3D actions preserved through API smooth');

    // 4) Load smoothed route
    const loadRes = await fetch(`${base}/api/routes/load?path=${encodeURIComponent(smoothRes.path)}`).then((r) => r.json());
    assert.equal(loadRes.ok, true);
    assert.equal(loadRes.route.format, 'meo-route');

    // 5) Recording status idle check
    const stRes = await fetch(`${base}/api/routes/record/status`).then((r) => r.json());
    assert.equal(stRes.ok, true);
    assert.equal(stRes.status.recording, false);

    // 6) Path traversal blocked
    const badRes = await fetch(`${base}/api/routes/load?path=../../package.json`);
    assert.equal(badRes.status, 400);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
