import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const { focusMapCoord } = require('../src/engine/nav/map-focus');
const { followBeacon } = require('../src/engine/nav/beacon-navigator');
const { followRoute } = require('../src/engine/route-follower');
const { runTargetFarm } = require('../src/engine/target-farm');
const { validate: validateFlow } = require('../src/shared/validation');
const { VALID_MEO_SUB_PROPS, searchSdk } = require('../src/shared/sdk-registry');

test('GAP-113 focusMapCoord wheel-zooms when scale > maxScale, locks tight zoom band, and converges via calibrated drag', async () => {
  // Simulated big-map state: starts zoomed out (scale=0.44 > maxScale 0.38) and shifted away from target (4200, 3100)
  let worldCx = 2600;
  let worldCy = 2200;
  let curScale = 0.44;
  const scrollLog = [];
  const scaleQueryCounts = [];
  const dragLog = [];
  let capSeq = 0;

  const sdk = {
    checkStop: () => {},
    sleep: async () => {},
    registerImage: async () => ({ ok: true }),
    capture: async () => ({ captureId: `c_${++capSeq}`, width: 1920, height: 1080 }),
    scroll: async (x, y, delta) => {
      scrollLog.push({ x, y, delta });
      if (delta > 0) curScale = Math.max(0.24, curScale - 0.14);
    },
    vision: {
      findEmptyRegion: async ({ dragDx = 0, dragDy = 0 }) => ({
        best: { key: 'mid', x: 900, y: 500, endX: 900 + dragDx, endY: 500 + dragDy },
      }),
    },
    drag: async (x1, y1, x2, y2) => {
      const dx = x2 - x1;
      const dy = y2 - y1;
      dragLog.push({ dx, dy });
      // Real game map moves world center opposite to drag at 0.8x nominal gain (tests online dragGain calibration!)
      const wps = curScale * 8;
      worldCx -= dx * wps * 0.8;
      worldCy -= dy * wps * 0.8;
    },
    regionDiff: async () => ({ meanDiff: 12.5 }),
    matchInImage: async (_key, opts) => {
      const list = String(opts.scales || '').split(',').map(Number).filter(Number.isFinite);
      scaleQueryCounts.push(list.length);
      return {
        found: true,
        centerX: worldCx / 8,
        centerY: worldCy / 8,
        scale: curScale,
        score: 0.82,
      };
    },
  };

  const res = await focusMapCoord(sdk, {
    mapKey: 'test_bigmap',
    dataPath: 'maps/test_d8.png',
    downscaleFactor: 8,
    target: { x: 4200, y: 3100 },
    maxScale: 0.38,
    maxSteps: 8,
  });

  assert.equal(res.ok, true);
  assert.equal(scrollLog.length, 1, 'should dispatch real wheel scroll instead of horizontal drag when scale > maxScale');
  assert.ok(res.zooms === 1 && res.drags >= 1);
  assert.ok(scaleQueryCounts.some((c) => c <= 3), 'subsequent steps should use tight 3-scale zoom-band lock');
  assert.ok(res.sx >= 384 && res.sx <= 1383 && res.sy >= 194 && res.sy <= 843, 'target landed inside clickable safe zone');
  assert.ok(res.dragGain > 1.0, `dragGain should adapt upward for 0.8x real drag sensitivity (got ${res.dragGain})`);
});

test('GAP-114 followRoute reuses GAP-83 yaw profile, self-calibrates online, and honors checkInterrupt early-exit', async () => {
  const files = new Map();
  files.set('nav_calibration/test_game.json', JSON.stringify({
    key: 'test_game',
    pxPerDeg: 10,
    headingModel: 'body_direct',
    bodyLagTauMs: 120,
    samples: 3,
  }));

  let posX = 0;
  let posY = 0;
  let heading = 0;
  const released = [];
  let tickNum = 0;

  const sdk = {
    readDataFile: (p) => files.get(p) || null,
    writeDataFile: (p, v) => files.set(p, v),
    sleep: async () => {},
    key: async (k, opts) => {
      if (opts?.mode === 'up') released.push(k);
    },
    moveRelative: async (dx) => {
      // Simulate real sensitivity = 15 px/deg (50% higher than cached 10)
      heading = ((heading + dx / 15) % 360 + 360) % 360;
    },
    runLoop: async (_hz, fn) => {
      let stopped = false;
      let reason = '';
      const stop = (r) => { stopped = true; reason = r; };
      for (let i = 1; i <= 25 && !stopped; i += 1) {
        tickNum = i;
        await fn({ tick: i, elapsedSec: i * 0.1, stop });
        // Move forward along current heading
        const rad = heading * Math.PI / 180;
        posX += Math.sin(rad) * 35;
        posY -= Math.cos(rad) * 35;
      }
      return { ticks: tickNum, elapsedSec: tickNum * 0.1, reason };
    },
  };

  const nav = await followRoute(
    sdk,
    [{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 800, y: 0 }],
    {
      autoCalibrateYaw: true,
      calibrationKey: 'test_game',
      pxPerDeg: 3.5, // intentionally wrong seed; cached profile 10 should load immediately!
      headingSource: 'visual',
      turnOnlyAngleDeg: 30,
      getPose: async () => ({ found: true, x: posX, y: posY, heading }),
      checkInterrupt: async (ctx) => {
        if (ctx.tick >= 6) return { stop: true, reason: 'boss_hp_detected', data: { hpBar: true } };
        return null;
      },
    },
  );

  assert.equal(nav.ok, true);
  assert.equal(nav.interrupted, true);
  assert.equal(nav.reason, 'boss_hp_detected');
  assert.deepEqual(nav.interruptData, { hpBar: true });
  assert.ok(nav.pxPerDeg > 10, `pxPerDeg should load cached 10 and calibrate upward toward 15 (got ${nav.pxPerDeg})`);
  assert.ok(nav.yawCalSamples >= 1, 'should record online yaw calibration samples');
});

test('GAP-115 runTargetFarm supports lazy/per_region probeMode, skipTarget preserve persistence, and sameAsLastTarget', async () => {
  const files = new Map();
  let nowMs = 1_700_000_000_000;
  const probeOrder = [];
  const execLog = [];

  const sdk = {
    readDataFile: (p) => files.get(p) || null,
    writeDataFile: (p, v) => files.set(p, v),
    checkStop: () => {},
    log: () => {},
  };

  // Run 1: lazy probe skips exhausted b_zero immediately, preserves rare b_rare with skipTarget:true (zero retries!),
  // and farms b_solo twice in-place with sameAsLastTarget=true on kill #2!
  const rep = await runTargetFarm(sdk, {
    name: 'gap115_test',
    checkpointPath: 'pipeline/gap115_test.json',
    probeMode: 'lazy',
    clock: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
    targets: [
      { id: 'b_zero', name: 'ZeroBoss', region: 'r1', x: 100, y: 100, quota: 5, cooldownSec: 60, priority: 30 },
      { id: 'b_rare', name: 'RareBoss', region: 'r1', x: 200, y: 100, quota: 5, cooldownSec: 60, priority: 20 },
      { id: 'b_solo', name: 'SoloBoss', region: 'r1', x: 300, y: 100, quota: 2, cooldownSec: 60, priority: 10 },
    ],
    readQuota: async (t) => {
      probeOrder.push(t.id);
      if (t.id === 'b_zero') return { remaining: 0, total: 5 };
      if (t.id === 'b_rare') return { remaining: 5, total: 5 };
      return { remaining: 2, total: 5 };
    },
    executeTarget: async (t, ctx) => {
      execLog.push({ id: t.id, same: ctx.sameAsLastTarget, runIndex: ctx.runIndex });
      if (t.id === 'b_rare') {
        return { ok: true, skipTarget: true, reason: 'rare_variant_preserved' };
      }
      nowMs += 10_000;
      return { ok: true, consumed: 1, cooldownSec: 60, reason: 'killed' };
    },
  });

  assert.equal(rep.ok, true);
  assert.equal(rep.completedTargets, 2);
  assert.equal(rep.skippedTargets, 1);
  assert.equal(rep.abandonedTargets, 0);
  assert.deepEqual(probeOrder, ['b_zero', 'b_rare', 'b_solo']);
  // b_zero never executed; b_rare executed ONCE and skipped; b_solo executed twice with sameAsLastTarget=false then true!
  assert.deepEqual(execLog.map((e) => [e.id, e.same]), [
    ['b_rare', false],
    ['b_solo', false],
    ['b_solo', true],
  ]);

  // Run 2 (resume same cycle): b_rare MUST stay skipped and NEVER be visited again!
  const execLog2 = [];
  const rep2 = await runTargetFarm(sdk, {
    name: 'gap115_test',
    checkpointPath: 'pipeline/gap115_test.json',
    probeMode: 'per_region',
    resume: true,
    clock: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
    targets: [
      { id: 'b_zero', name: 'ZeroBoss', region: 'r1', x: 100, y: 100, quota: 5, cooldownSec: 60, priority: 30 },
      { id: 'b_rare', name: 'RareBoss', region: 'r1', x: 200, y: 100, quota: 5, cooldownSec: 60, priority: 20 },
      { id: 'b_solo', name: 'SoloBoss', region: 'r1', x: 300, y: 100, quota: 2, cooldownSec: 60, priority: 10 },
    ],
    executeTarget: async (t) => {
      execLog2.push(t.id);
      return { ok: true, consumed: 1 };
    },
  });
  assert.equal(rep2.ok, true);
  assert.equal(rep2.skippedTargets, 1);
  assert.deepEqual(execLog2, [], 'resumed cycle must preserve skipped rare target and never revisit it');
});

test('No Dark Features: GAP-113..115 exposed in sdk-registry, VALID_MEO_SUB_PROPS and validation.js', () => {
  assert.equal(VALID_MEO_SUB_PROPS.nav.has('focusMapCoord'), true);
  const found = searchSdk('focusMapCoord');
  assert.ok(found.items.some((i) => i.name === 'meo.nav.focusMapCoord'));

  const badFocus = validateFlow({
    id: 'f_bad_focus',
    name: 'Bad Focus',
    mode: 'script',
    target: { window_title: 'TestApp' },
    script: 'await meo.nav.focusMapCoord({ maxSteps: 5 });',
  });
  assert.equal(badFocus.ok, false);
  assert.ok(badFocus.errors.some((e) => e.includes('target')));
  assert.ok(badFocus.errors.some((e) => e.includes('mapKey')));

  const badProbe = validateFlow({
    id: 'f_bad_probe',
    name: 'Bad Probe',
    mode: 'script',
    target: { window_title: 'TestApp' },
    script: 'await meo.pipeline.runTargetFarm({ targets: [{ id: "a" }], executeTarget: async () => ({ ok: true }), probeMode: "turbo", maxWaitCooldownSec: 60, maxTotalRuns: 5 });',
  });
  assert.equal(badProbe.ok, false);
  assert.ok(badProbe.errors.some((e) => e.includes('probeMode')));
});

test('GAP-116 followBeacon aerial overflight performs initialAscend, beacon-Y pitch climb, and releases ascendKey on minimap overlap interrupt', async () => {
  const keyEvents = [];
  let ascendHeld = false;
  let tick = 0;
  const sdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async () => {},
    key: async (k, opts) => {
      const mode = typeof opts === 'object' ? opts.mode : opts;
      if (k === 'space') ascendHeld = mode === 'down';
      keyEvents.push({ k, mode });
    },
  };

  const res = await followBeacon(sdk, {
    steeringPolicy: 'align_first',
    centerX: 960,
    ascendKey: 'space',
    initialAscendMs: 1200,
    climbAboveBeaconY: 400,
    findBeacon: async () => {
      tick += 1;
      // First 2 ticks beacon is high on a cliff (y=310 < 400 => hold space), tick 3 beacon drops below (y=520 => release space)
      return { found: true, x: 965, y: tick <= 2 ? 310 : 520, dist: 120 - tick * 30 };
    },
    checkInterrupt: async (ctx) => {
      if (ctx.tick >= 4 && ctx.beacon?.y === 520) return { stop: true, reason: 'minimap_overlap' };
      return null;
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'minimap_overlap');
  assert.equal(ascendHeld, false, 'ascendKey MUST be released on exit');
  assert.ok(res.ascendTicks >= 2, `expected initialAscend + pitch climb ticks (got ${res.ascendTicks})`);
  assert.ok(keyEvents.some((e) => e.k === 'space' && e.mode === 'down'));
  assert.ok(keyEvents.some((e) => e.k === 'space' && e.mode === 'up'));
});

test('GAP-117 followBeacon holds smooth forward glide when overhead 3D beacon drops below dropBelowY instead of 360-sweeping', async () => {
  let turns = 0;
  let wReleasesDuringGlide = 0;
  let wDown = false;
  let exited = false;
  let tick = 0;
  const sdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async (dx) => { if (Math.abs(dx) > 0) turns += 1; },
    key: async (k, opts) => {
      const mode = typeof opts === 'object' ? opts.mode : opts;
      if (k === 'w') {
        wDown = mode === 'down';
        if (mode === 'up' && !exited && tick >= 2) wReleasesDuringGlide += 1;
      }
    },
  };

  const res = await followBeacon(sdk, {
    steeringPolicy: 'align_first',
    centerX: 960,
    ascendKey: 'space',
    dropBelowY: 780,
    overheadGlideSec: 5.0,
    findBeacon: async () => {
      tick += 1;
      // Tick 1: beacon aligned horizontally and near bottom viewport (y=845 >= 780);
      // Ticks 2..5: beacon drops out of bottom viewport -> must glide smoothly without stopping/turning!
      if (tick === 1) return { found: true, x: 962, y: 845, dist: 35 };
      return { found: false };
    },
    checkInterrupt: async (ctx) => {
      if (ctx.tick >= 5) {
        exited = true;
        return { stop: true, reason: 'minimap_overlap' };
      }
      return null;
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'minimap_overlap');
  assert.equal(turns, 0, 'MUST NOT 360-sweep when overhead beacon drops below viewport');
  assert.equal(wReleasesDuringGlide, 0, 'MUST keep forward key held smoothly during overhead glide');
  assert.equal(wDown, false, 'MUST cleanly release forward key on exit');
  assert.ok(res.overheadGlideTicks >= 3, `expected >=3 overhead glide ticks (got ${res.overheadGlideTicks})`);
});

test('GAP-118 scan-utils normalizes bar_fill/radial_fill aliases & native winhelper tracks <1% sliver when minFillRatio is lowered', async () => {
  const { buildScanChecks } = require('../src/engine/scan-utils');
  const { nativeChecks } = await buildScanChecks({}, [
    {
      id: 'hp', kind: 'bar_fill', region: '650,92,620,12',
      hMin: 340, hMax: 22, sMin: 35, vMin: 50,
      minFill: 0.003, maxFill: 0.99, maxGapCols: 24,
    },
    {
      id: 'ring', kind: 'radial_fill', cx: 100, cy: 100, rInner: 20, rOuter: 30,
      samples: 72, minFill: 0.86,
    },
  ]);
  assert.equal(nativeChecks[0].minFillRatio, 0.003);
  assert.equal(nativeChecks[0].maxFillRatio, 0.99);
  assert.equal(nativeChecks[0].gapTolerance, 24);
  assert.equal(nativeChecks[1].sectors, 72);
  assert.equal(nativeChecks[1].minFillRatio, 0.86);

  if (process.platform === 'win32') {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const zlib = require('node:zlib');
    const winhelper = require('../src/engine/winhelper');

    // Generate a 620x20 PNG with a 6px (~0.97%) bright red sliver on the left on a dark trough background
    const W = 620, H = 20;
    const raw = Buffer.alloc(H * (1 + W * 4));
    for (let y = 0; y < H; y += 1) {
      const rowOff = y * (1 + W * 4);
      raw[rowOff] = 0;
      for (let x = 0; x < W; x += 1) {
        const px = rowOff + 1 + x * 4;
        if (x < 6 && y >= 4 && y < 16) {
          raw[px] = 240; raw[px + 1] = 60; raw[px + 2] = 60; raw[px + 3] = 255;
        } else {
          raw[px] = 45; raw[px + 1] = 60; raw[px + 2] = 62; raw[px + 3] = 255;
        }
      }
    }
    const crc32 = (buf) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i += 1) {
        c ^= buf[i];
        for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & (-(c & 1)));
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type, data) => {
      const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, 'ascii');
      const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const png = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    const tmpPath = path.join(os.tmpdir(), `meo_gap118_sliver_${Date.now()}.png`);
    fs.writeFileSync(tmpPath, png);
    try {
      const loaded = await winhelper.call('import_capture', { filePath: tmpPath });
      assert.equal(loaded.ok, true);
      const cid = loaded.captureId ?? loaded.capture_id;
      const lowRes = await winhelper.call('measure_bar', {
        captureId: cid, region: `0,4,${W},12`,
        hMin: 340, hMax: 22, sMin: 35, vMin: 50,
        minFillRatio: 0.003, minSliceCoverage: 0.25,
      });
      assert.equal(lowRes.matched, true, `expected 1% sliver to match with minFillRatio=0.003, got ${JSON.stringify(lowRes)}`);
      assert.equal(lowRes.active, true);
      assert.ok(lowRes.fillRatio >= 0.008 && lowRes.fillRatio <= 0.02, `expected ~0.0097 fillRatio, got ${lowRes.fillRatio}`);
      await winhelper.call('release_capture', { captureId: cid }).catch(() => {});
    } finally {
      try { await winhelper.shutdown(); } catch { /* ignore */ }
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    }
  }
});
