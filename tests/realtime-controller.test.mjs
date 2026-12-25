import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const { createRealtimeController } = require('../src/engine/realtime-controller');
const { createTargetTracker } = require('../src/engine/nav/visual-tracker');
const { buildScanChecks, scaleScanResults } = require('../src/engine/scan-utils');
const { validate } = require('../src/shared/validation');
const { searchSdk, getRecipe, suggestSdkSymbol } = require('../src/shared/sdk-registry');

// Helper: build uncompressed 24-bit BMP buffer in memory for native WinHelper import_capture tests
function makeBmpBase64(width, height, paintFn) {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelSize = rowStride * height;
  const fileSize = 54 + pixelSize;
  const buf = Buffer.alloc(fileSize);
  buf.write('BM', 0, 2, 'ascii');
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(-height, 22); // top-down
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelSize, 34);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b] = paintFn(x, y);
      const off = 54 + y * rowStride + x * 3;
      buf[off] = b;
      buf[off + 1] = g;
      buf[off + 2] = r;
    }
  }
  return buf.toString('base64');
}

test('GAP-42 Native WinHelper: bar_fill (with text-gap bridge), radial_fill, hsv_blobs, and flash_spike', async () => {
  // Construct 320x200 synthetic HUD frame:
  // 1) Horizontal white bar at (20, 160, 200, 12) filled to 75% (x=20..170) with a 10px dark text gap at x=90..100
  // 2) Circular golden ring centered at (270, 150) r=20..26 filled 100% + bright core
  // 3) Horizontal red bar blob at (60, 35, 90, 10) and a square red distraction at (220, 30, 16, 16)
  const b64 = makeBmpBase64(320, 200, (x, y) => {
    // White bar with center text gap
    if (x >= 20 && x < 170 && y >= 160 && y < 172) {
      if (x >= 90 && x < 100 && y >= 162 && y < 170) return [30, 30, 30]; // overlaid text gap
      return [245, 245, 245];
    }
    // Golden radial ring
    const dx = x - 270;
    const dy = y - 150;
    const dist = Math.hypot(dx, dy);
    if (dist >= 19 && dist <= 27) return [250, 200, 40];
    if (dist < 14) return [220, 220, 220];
    // Red target horizontal bar (aspect ~9.0)
    if (x >= 60 && x < 150 && y >= 35 && y < 45) return [235, 40, 45];
    // Square red noise (aspect ~1.0)
    if (x >= 220 && x < 236 && y >= 30 && y < 46) return [235, 40, 45];
    return [35, 45, 55];
  });

  const imp = await winhelper.call('import_capture', { data: b64 });
  assert.ok(imp.captureId > 0);

  const scan = await winhelper.call('scan', {
    captureId: imp.captureId,
    checks: [
      { id: 'hp', kind: 'bar_fill', region: '20,160,200,12', color: '#ffffff', tolerance: 35, gapTolerance: 16 },
      { id: 'ring', kind: 'radial_fill', cx: 270, cy: 150, rInner: 20, rOuter: 26, hMin: 35, hMax: 60, sMin: 50, vMin: 70, minFillRatio: 0.9, minInnerV: 50 },
      { id: 'bars', kind: 'hsv_blobs', region: '0,0,320,120', hMin: 345, hMax: 15, sMin: 60, vMin: 60, step: 1, minArea: 100, minAspect: 3.0 },
      { id: 'red_ratio', kind: 'hsv_ratio', region: '50,25,110,30', hMin: 345, hMax: 15, sMin: 60, vMin: 60, minRatio: 0.1 },
    ],
  });

  const r = scan.results;
  assert.equal(r.hp.matched, true);
  assert.ok(r.hp.fillRatio >= 0.72 && r.hp.fillRatio <= 0.78, `expected ~0.75 fillRatio, got ${r.hp.fillRatio}`);

  assert.equal(r.ring.matched, true);
  assert.equal(r.ring.full, true);
  assert.ok(r.ring.innerMeanV > 70, `expected bright core, got ${r.ring.innerMeanV}`);

  assert.equal(r.bars.matched, true);
  assert.equal(r.bars.count, 1, 'aspect ratio filter should reject square distraction');
  assert.ok(Math.abs(r.bars.centerX - 105) <= 4);

  assert.equal(r.red_ratio.matched, true);
  assert.ok(r.red_ratio.ratio > 0.2);

  // Test flash_spike temporal baseline vs sudden gold spike
  await winhelper.call('flash_spike_reset', { slot: 'test_flash' });
  const quietB64 = makeBmpBase64(160, 120, () => [30, 40, 50]);
  const flashB64 = makeBmpBase64(160, 120, (x, y) => ((x >= 40 && x < 120 && y >= 30 && y < 90) ? [255, 220, 40] : [30, 40, 50]));
  const quietCap = await winhelper.call('import_capture', { data: quietB64 });
  const flashCap = await winhelper.call('import_capture', { data: flashB64 });

  for (let i = 0; i < 5; i += 1) {
    const qRes = await winhelper.call('scan', {
      captureId: quietCap.captureId,
      checks: [{ id: 'f', kind: 'flash_spike', slot: 'test_flash', region: '0,0,160,120', hMin: 35, hMax: 60, sMin: 40, vMin: 70, step: 2, warmupFrames: 3 }],
    });
    assert.equal(qRes.results.f.spiked, false);
  }
  const fRes = await winhelper.call('scan', {
    captureId: flashCap.captureId,
    checks: [{ id: 'f', kind: 'flash_spike', slot: 'test_flash', region: '0,0,160,120', hMin: 35, hMax: 60, sMin: 40, vMin: 70, step: 2, warmupFrames: 3 }],
  });
  assert.equal(fRes.results.f.spiked, true);
  assert.ok(fRes.results.f.delta > 0.15);

  await winhelper.call('release_capture', { captureId: imp.captureId });
  await winhelper.call('release_capture', { captureId: quietCap.captureId });
  await winhelper.call('release_capture', { captureId: flashCap.captureId });
  winhelper.shutdown();
});

test('GAP-43/47 RealtimeController: preemptive interrupt cancels mid-hold action, releases keys/mouse, fires high-priority rule & emits liveness heartbeat', async () => {
  const events = [];
  let tickNum = 0;
  let heartbeats = 0;

  const mockSdk = {
    checkStop: () => {},
    sleep: async (sec) => new Promise((r) => setTimeout(r, Math.min(20, sec * 1000))),
    scan: async () => {
      tickNum += 1;
      // On tick 3, simulate urgent telegraph spike while low-priority charged hold is active
      return {
        capture_ms: 2.5,
        total_ms: 3.1,
        width: 1920,
        height: 1080,
        results: {
          __meo_fg_guard: { matched: true, isForeground: true },
          urgent: { matched: tickNum === 3, spiked: tickNum === 3 },
          ready: { matched: true, fillRatio: 1.0 },
        },
      };
    },
    key: async (k, mode) => { events.push(`key:${k}:${mode}`); },
    mouseButton: async (b, mode) => { events.push(`mouse:${b}:${mode}`); },
    click: async (x, y) => { events.push(`click:${x},${y}`); },
    moveRelative: async (dx, dy) => { events.push(`move:${dx},${dy}`); },
    combo: async (c) => { events.push(`combo:${c}`); },
  };

  const ctrl = createRealtimeController(mockSdk, {
    hz: 60,
    maxTicks: 8,
    maxDurationSec: 5,
    sensors: [
      { id: 'urgent', kind: 'flash_spike' },
      { id: 'ready', kind: 'bar_fill' },
    ],
    rules: [
      {
        id: 'urgent_evade',
        priority: 100,
        interrupt: true,
        ignoreGcd: true,
        cooldownMs: 500,
        when: (s) => s.signals.urgent.active,
        steps: [{ type: 'key', key: 'shift', holdMs: 20 }],
      },
      {
        id: 'charged_attack',
        priority: 10,
        cooldownMs: 50,
        when: () => true,
        steps: [
          { type: 'hold_mouse', button: 'left', holdMs: 500 },
          { type: 'wait', ms: 300 },
        ],
      },
    ],
  }, {
    heartbeatIntervalMs: 500,
    onHeartbeat: () => { heartbeats += 1; },
  });

  const stats = await ctrl.run();
  assert.equal(stats.ok, true);
  assert.ok(heartbeats >= 1, `expected >=1 liveness heartbeat, got ${heartbeats}`);
  assert.equal(stats.preemptions, 1, 'urgent_evade must preempt charged_attack mid-hold');
  assert.equal(stats.ruleHits.urgent_evade, 1);
  // Verify left mouse button was pressed, then released BEFORE shift down on preemption!
  const lDown = events.indexOf('mouse:left:down');
  const lUp = events.indexOf('mouse:left:up');
  const shiftDown = events.indexOf('key:shift:down');
  assert.ok(lDown >= 0 && lUp > lDown && shiftDown > lUp, `expected left:down -> left:up -> shift:down, got ${JSON.stringify(events)}`);
});

test('GAP-44 Visual TargetTracker: PD steering, deadzone, distance state, and last-seen-side lost sweep', () => {
  const tracker = createTargetTracker({ aimX: 0.5, deadzoneX: 0.05, kpYaw: 400, maxStepX: 120, searchDelayMs: 200, searchSweepStepX: 70 });

  // Target on the right side, far away
  const s1 = tracker.update({
    nowMs: 1000,
    dtSec: 0.033,
    viewportWidth: 1920,
    viewportHeight: 1080,
    target: { found: true, centerX: 1440, centerY: 480, width: 60, height: 10 },
  });
  assert.equal(s1.hasTarget, true);
  assert.ok(s1.dx > 0 && s1.dx <= 120, `expected positive right steer, got ${s1.dx}`);
  assert.equal(s1.distanceState, 'far');
  assert.equal(s1.lastSeenSide, 1);

  // Target centered & locked -> zero steering
  const s2 = tracker.update({
    nowMs: 1050,
    dtSec: 0.033,
    viewportWidth: 1920,
    viewportHeight: 1080,
    locked: true,
    target: { found: true, centerX: 980, centerY: 480, width: 220, height: 14 },
  });
  assert.equal(s2.dx, 0);
  assert.equal(s2.distanceState, 'in_range');

  // Target lost past searchDelayMs -> sweeps toward last seen side (+1)
  tracker.update({ nowMs: 1200, target: null, locked: false });
  const sLost = tracker.update({ nowMs: 1500, target: null, locked: false });
  assert.equal(sLost.hasTarget, false);
  assert.equal(sLost.searching, true);
  assert.equal(sLost.dx, 70);

  // Default stops after searchDelayMs + searchMaxMs (200 + 4000)
  const sStopped = tracker.update({ nowMs: 6000, target: null, locked: false });
  assert.equal(sStopped.searching, false);
  assert.equal(sStopped.dx, 0);

  // searchContinuous: true keeps sweeping 360 deg indefinitely past searchMaxMs
  const contTracker = createTargetTracker({
    searchDelayMs: 200,
    searchMaxMs: 600,
    searchSweepStepX: 85,
    searchContinuous: true,
  });
  contTracker.update({ nowMs: 1000, target: { found: true, centerX: 300, centerY: 500, width: 100 }, viewportWidth: 1920, viewportHeight: 1080 });
  contTracker.update({ nowMs: 1200, target: null, locked: false });
  const sCont = contTracker.update({ nowMs: 9500, target: null, locked: false });
  assert.equal(sCont.searching, true);
  assert.equal(sCont.dx, -85);
});

test('GAP-42/43 Coord scaling + SDK discoverability + Static Validator linting', async () => {
  const sc = { active: true, sx: 0.5, sy: 0.5, refW: 1920, refH: 1080, actualW: 960, actualH: 540 };
  const { nativeChecks } = await buildScanChecks(
    { getCoordScale: () => sc, window: {} },
    [
      { id: 'rad', kind: 'radial_fill', cx: 1600, cy: 1000, rInner: 30, rOuter: 40 },
      { id: 'blobs', kind: 'hsv_blobs', region: '200,100,1000,500', minArea: 100, minWidth: 40 },
    ],
  );
  assert.equal(nativeChecks[0].cx, 800);
  assert.equal(nativeChecks[0].cy, 500);
  assert.equal(nativeChecks[0].rOuter, 20);
  assert.equal(nativeChecks[1].region, '100,50,500,250');
  assert.equal(nativeChecks[1].minWidth, 20);

  const scaled = scaleScanResults({
    blobs: { found: true, centerX: 300, centerY: 200, blobs: [{ x: 250, y: 190, width: 100, height: 10, centerX: 300, centerY: 195 }] },
  }, sc);
  assert.equal(scaled.blobs.blobs[0].centerX, 600);
  assert.equal(scaled.blobs.blobs[0].width, 200);

  // Discoverability
  assert.ok(searchSdk('抢占').items.some((i) => i.name === 'meo.rt.createController'));
  assert.equal(getRecipe('realtime_preemptive_controller').ok, true);
  assert.ok(suggestSdkSymbol('mouseDown').includes('meo.mouseButton'));

  // Validation passes valid script & warns when maxDurationSec/stopWhen missing
  const goodFlow = {
    name: 'rt_good',
    mode: 'script',
    target: { reference_width: 1920, reference_height: 1080 },
    script: 'const c = meo.rt.createController({ hz: 30, maxDurationSec: 30, rules: [] }); await c.run(); await meo.mouseButton("left", "tap");',
    nodes: [{ id: 'n1', type: 'control.start', values: {} }],
    edges: [],
  };
  const vGood = validate(goodFlow);
  assert.equal(vGood.errors.length, 0, JSON.stringify(vGood.errors));

  const unboundedFlow = {
    ...goodFlow,
    script: 'const c = meo.rt.createController({ hz: 30, rules: [] }); await c.run();',
  };
  const vWarn = validate(unboundedFlow);
  assert.equal(vWarn.errors.length, 0);
  assert.ok(vWarn.warnings.some((w) => String(w?.message || w?.text || w).includes('maxDurationSec')));

  const badChildCall = {
    ...goodFlow,
    script: 'if (meo.isChildSession()) meo.log("x");',
  };
  const vBadChild = validate(badChildCall);
  assert.ok(vBadChild.errors.some((e) => String(e?.message || e?.text || e).includes('isChildSession')));
});

test('GAP-48 WinRT OCR back-projects rotated TextAngle coordinates back to original image pixels', async () => {
  const fsMod = require('node:fs');
  const osMod = require('node:os');
  const pathMod = require('node:path');
  const { execFileSync } = require('node:child_process');
  const { ocrFile, shutdown } = require('../src/engine/ocr');
  const tmpPng = pathMod.join(osMod.tmpdir(), `meo_gap48_tilt_${Date.now()}.png`);
  try {
    // Draw a 1200x800 canvas with multiple 7-deg clockwise rotated English lines so WinRT detects TextAngle ~ +7 deg,
    // including a target button label centered at (960, 660).
    const ps = `
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap 1200, 800
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.Clear([System.Drawing.Color]::White)
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias
$font = New-Object System.Drawing.Font 'Arial', 28, ([System.Drawing.FontStyle]::Bold)
$brush = [System.Drawing.Brushes]::Black
$g.TranslateTransform(600, 400)
$g.RotateTransform(7.0)
$g.TranslateTransform(-600, -400)
$g.DrawString('HEADER PANEL SAMPLE LINE ONE', $font, $brush, 120, 120)
$g.DrawString('SECONDARY DESCRIPTION CONTENT LINE TWO', $font, $brush, 120, 200)
$g.DrawString('SOLOBUTTON', $font, $brush, 800, 635)
$bmp.Save('${tmpPng.replace(/\\/g, '\\\\')}', [System.Drawing.Imaging.ImageFormat]::Png)
$font.Dispose(); $g.Dispose(); $bmp.Dispose()
`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });

    // True rotated center of 'SOLOBUTTON' (drawn around unrotated center ~(925, 657) rotated +7 deg about (600, 400)):
    const rad = (7.0 * Math.PI) / 180;
    const ux = 925 - 600;
    const uy = 657 - 400;
    const expectedX = 600 + ux * Math.cos(rad) - uy * Math.sin(rad);
    const expectedY = 400 + ux * Math.sin(rad) + uy * Math.cos(rad);

    const res = await ocrFile(tmpPng, { backend: 'winrt', keepFile: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    const hit = (res.lines || []).find((l) => /SOLOBUTTON/i.test(l.text));
    assert.ok(hit, `expected SOLOBUTTON in WinRT OCR lines, got ${JSON.stringify(res.lines)}`);
    // Without GAP-48 back-projection, hit.y would be ~657 instead of ~695 (drift ~38px)
    assert.ok(Math.abs(hit.x - expectedX) < 35, `expected x near ${Math.round(expectedX)}, got ${hit.x}`);
    assert.ok(Math.abs(hit.y - expectedY) < 22, `expected y near ${Math.round(expectedY)}, got ${hit.y}`);
  } finally {
    shutdown();
    try { fsMod.unlinkSync(tmpPng); } catch { /* ignore */ }
  }
});
