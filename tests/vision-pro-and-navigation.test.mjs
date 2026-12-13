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
const { Executor, RunRuntime } = require('../src/engine/executor');
const { normalizeFlow } = require('../src/shared/flow');
const { startBackendServer } = require('../src/backend/server');

/* ───────────────────── PNG Helpers ───────────────────── */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const cb = Buffer.alloc(4);
  cb.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, cb]);
}

function makePngBase64(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

function buildSyntheticMap(mw, mh) {
  const rgba = Buffer.alloc(mw * mh * 4);
  for (let y = 0; y < mh; y += 1) {
    for (let x = 0; x < mw; x += 1) {
      const i = (y * mw + x) * 4;
      const r = (Math.sin(x * 0.08) * 55 + Math.cos(y * 0.11) * 55 + ((x * 7 + y * 13) % 53) + 120) & 255;
      const g = (Math.cos(x * 0.13 + y * 0.06) * 55 + ((x * 11 ^ y * 5) % 47) + 115) & 255;
      const b = (Math.sin((x + y) * 0.07) * 50 + ((x * 3 + y * 17) % 41) + 110) & 255;
      rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
    }
  }
  return rgba;
}

function makeMinimapCropWithArrow(mapRgba, mw, x0, y0, size, arrowDir = 'E') {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const outerR2 = (size * 0.46) ** 2;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const si = ((y0 + y) * mw + (x0 + x)) * 4;
      const di = (y * size + x) * 4;
      const d2 = (x - cx) ** 2 + (y - cy) ** 2;
      if (d2 > outerR2) {
        // Dark UI border outside minimap circle
        rgba[di] = 15; rgba[di + 1] = 18; rgba[di + 2] = 24; rgba[di + 3] = 255;
      } else {
        rgba[di] = mapRgba[si]; rgba[di + 1] = mapRgba[si + 1]; rgba[di + 2] = mapRgba[si + 2]; rgba[di + 3] = 255;
      }
    }
  }
  // Draw dark backing disc + golden arrow at minimap center (mirrors real game minimap arrow contrast)
  const icx = Math.round(cx), icy = Math.round(cy);
  for (let dy = -13; dy <= 13; dy += 1) {
    for (let dx = -13; dx <= 13; dx += 1) {
      if (dx * dx + dy * dy <= 13 * 13) {
        const px = icx + dx, py = icy + dy;
        if (px >= 0 && px < size && py >= 0 && py < size) {
          const i = (py * size + px) * 4;
          rgba[i] = 28; rgba[i + 1] = 32; rgba[i + 2] = 42; rgba[i + 3] = 255;
        }
      }
    }
  }
  const setGold = (x, y) => {
    if (x < 0 || x >= size || y < 0 || y >= size) return;
    const i = (y * size + x) * 4;
    rgba[i] = 255; rgba[i + 1] = 212; rgba[i + 2] = 40; rgba[i + 3] = 255;
  };
  for (let ly = -10; ly <= 5; ly += 1) {
    const halfW = ly < -6 ? Math.max(0, Math.round((ly + 10) * 0.45))
      : (ly <= 1 ? Math.round((ly + 10) * 0.42) : Math.max(2, 6 - (ly - 1)));
    for (let lx = -halfW; lx <= halfW; lx += 1) {
      let rx = lx, ry = ly;
      if (arrowDir === 'E') { rx = -ly; ry = lx; }
      else if (arrowDir === 'S') { rx = -lx; ry = -ly; }
      else if (arrowDir === 'W') { rx = ly; ry = -lx; }
      setGold(icx + rx, icy + ry);
    }
  }
  return makePngBase64(size, size, rgba);
}

/* ───────────────────── Test 1: Tier 0 (FFT+Sobel) & Tier 1 (OpenCV Pro) Parity ───────────────────── */

test('Dual-Tier VisionBackend: Tier 0 (winhelper FFT/Sobel) and Tier 1 (OpenCV Pro) agree on masked map localization', async () => {
  const mw = 512, mh = 512;
  const mapRgba = buildSyntheticMap(mw, mh);
  const mapB64 = makePngBase64(mw, mh, mapRgba);
  const reg = await visionBackend.registerImage({ key: 'parity_map_512', image: mapB64 }, { mode: 'auto' });
  assert.equal(reg.ok, true);
  assert.equal(reg.proCached, true);

  const patchB64 = makeMinimapCropWithArrow(mapRgba, mw, 210, 170, 80, 'E');
  const cap = await winhelper.call('import_capture', { data: patchB64 }, 10000);

  const autoMask = { ringInnerRatio: 0.18, ringOuterRatio: 0.44, excludeBright: true, excludeGold: true, excludeDarkFog: true };

  // Tier 0 Builtin (FFT + Sobel)
  const r0 = await visionBackend.matchTemplate({
    sourceKey: 'parity_map_512',
    templateCaptureId: cap.captureId,
    autoMask,
    feature: 'gradient',
    threshold: 0.5,
  }, { mode: 'builtin' });
  assert.equal(r0.found, true);
  assert.equal(r0.backend, 'builtin');
  assert.equal(r0.x, 210);
  assert.equal(r0.y, 170);
  assert.ok(r0.score >= 0.9, `Tier 0 score ${r0.score}`);
  assert.ok(r0.margin >= 0.1, `Tier 0 margin ${r0.margin}`);

  // Tier 1 Pro (OpenCV 4.10.0)
  const r1 = await visionBackend.matchTemplate({
    sourceKey: 'parity_map_512',
    templateCaptureId: cap.captureId,
    autoMask,
    feature: 'gradient',
    threshold: 0.5,
  }, { mode: 'pro' });
  assert.equal(r1.found, true);
  assert.equal(r1.backend, 'pro');
  assert.equal(r1.x, 210);
  assert.equal(r1.y, 170);
  assert.ok(r1.score >= 0.9, `Tier 1 score ${r1.score}`);
  assert.ok(r1.margin >= 0.1, `Tier 1 margin ${r1.margin}`);

  await winhelper.call('release_capture', { captureId: cap.captureId }, 5000);
});

/* ───────────────────── Test 2: Tier 1 Pro OpenCV ORB Rotation-Invariant Feature Matching ───────────────────── */

test('Tier 1 Pro Vision Engine: OpenCV ORB feature_match locates rotated landmark and estimates angle', async () => {
  // Build a strongly asymmetric 140x140 landmark with unique corners in each quadrant
  const tw = 140, th = 140;
  const tpl = Buffer.alloc(tw * th * 4);
  for (let y = 0; y < th; y += 1) {
    for (let x = 0; x < tw; x += 1) {
      const i = (y * tw + x) * 4;
      let v = 35;
      // Top-left: bold 'F' block pattern
      if (x >= 16 && x <= 62 && y >= 14 && y <= 62) {
        const inBar = x <= 28 || y <= 26 || (y >= 38 && y <= 48 && x <= 50);
        v = inBar ? 240 : 40;
      }
      // Top-right: dense 3x3 dots
      else if (x >= 78 && x <= 126 && y >= 14 && y <= 62) {
        const dot = ((x - 78) % 16) < 9 && ((y - 14) % 16) < 9;
        v = dot ? 225 : 25;
      }
      // Bottom-left: diagonal stripes
      else if (x >= 16 && x <= 62 && y >= 78 && y <= 126) {
        v = ((x + y) % 14) < 6 ? 210 : 30;
      }
      // Bottom-right: single large triangle
      else if (x >= 78 && x <= 126 && y >= 78 && y <= 126) {
        v = (x - 78) > (y - 78) ? 245 : 20;
      }
      tpl[i] = v; tpl[i + 1] = v; tpl[i + 2] = v; tpl[i + 3] = 255;
    }
  }

  // Embed landmark into a 360x360 scene centered at (200, 175) rotated clockwise by 35 degrees
  const sw = 360, sh = 360;
  const scene = Buffer.alloc(sw * sh * 4);
  for (let i = 0; i < sw * sh; i += 1) {
    scene[i * 4] = 18; scene[i * 4 + 1] = 22; scene[i * 4 + 2] = 28; scene[i * 4 + 3] = 255;
  }
  const cxScene = 200, cyScene = 175;
  const rad = (35 * Math.PI) / 180;
  const cosA = Math.cos(rad), sinA = Math.sin(rad);
  for (let sy = 0; sy < sh; sy += 1) {
    for (let sx = 0; sx < sw; sx += 1) {
      const dx = sx - cxScene;
      const dy = sy - cyScene;
      // Inverse rotation to sample template
      const tx = Math.round(dx * cosA + dy * sinA + tw / 2);
      const ty = Math.round(-dx * sinA + dy * cosA + th / 2);
      if (tx >= 0 && tx < tw && ty >= 0 && ty < th) {
        const si = (sy * sw + sx) * 4;
        const ti = (ty * tw + tx) * 4;
        scene[si] = tpl[ti]; scene[si + 1] = tpl[ti + 1]; scene[si + 2] = tpl[ti + 2]; scene[si + 3] = 255;
      }
    }
  }

  const res = await visionBackend.featureMatch({
    sourceImage: makePngBase64(sw, sh, scene),
    image: makePngBase64(tw, th, tpl),
    algorithm: 'akaze',
    minInliers: 8,
  });

  assert.equal(res.found, true, `Expected ORB match, got ${JSON.stringify(res)}`);
  assert.equal(res.backend, 'pro');
  assert.ok(Math.abs(res.centerX - cxScene) <= 8, `centerX=${res.centerX} expected ~${cxScene}`);
  assert.ok(Math.abs(res.centerY - cyScene) <= 8, `centerY=${res.centerY} expected ~${cyScene}`);
  const angErr = Math.abs(((res.angleDeg - 35 + 540) % 360) - 180);
  assert.ok(angErr <= 8, `angleDeg=${res.angleDeg} expected ~35°`);
});

/* ───────────────────── Test 3: Milestone 2 Universal MapTracker (Global → Local Tracking → Heading) ───────────────────── */

test('Milestone 2 MapTracker: locks globally, switches to fast local tracking, and reads arrow heading', async () => {
  const mw = 512, mh = 512;
  const mapRgba = buildSyntheticMap(mw, mh);
  const mapB64 = makePngBase64(mw, mh, mapRgba);

  // Two sequential frames simulating player walking from (180, 220) to (198, 208) facing East (90°)
  const frame1B64 = makeMinimapCropWithArrow(mapRgba, mw, 140, 180, 80, 'E'); // center = (180, 220)
  const frame2B64 = makeMinimapCropWithArrow(mapRgba, mw, 158, 168, 80, 'E'); // center = (198, 208)
  const cap1 = await winhelper.call('import_capture', { data: frame1B64 }, 10000);
  const cap2 = await winhelper.call('import_capture', { data: frame2B64 }, 10000);
  let frameIdx = 0;

  const host = {
    async findWindow() { return { hwnd: 1, title: 'Game', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 80, client_height: 80 }; },
    async windowInfo() { return { hwnd: 1, title: 'Game', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 80, client_height: 80 }; },
    async captureClient() {
      frameIdx += 1;
      return frameIdx === 1
        ? { captureId: cap1.captureId, width: 80, height: 80 }
        : { captureId: cap2.captureId, width: 80, height: 80 };
    },
    registerImage: (p) => visionBackend.registerImage(p, { mode: 'auto' }),
    matchTemplate: (p) => visionBackend.matchTemplate(p, { mode: 'auto' }),
    hsvBlobAnalyze: (p) => visionBackend.hsvBlobAnalyze(p, { mode: 'auto' }),
    visionStatus: () => visionBackend.getStatus({ mode: 'auto' }),
  };

  const flow = normalizeFlow({
    id: 'flow_maptracker_test',
    name: 'MapTracker Test',
    mode: 'script',
    target: { window_title: 'Game' },
    script: `
      const tracker = await meo.vision.createMapTracker({
        maps: { xysg: { base64: meo.param.mapB64, metersPerPixel: 0.42 } },
        minimapRegion: '0,0,80,80',
        feature: 'gradient',
        scales: [1.0],
        autoMask: { ringInnerRatio: 0.18, ringOuterRatio: 0.44, excludeBright: true, excludeGold: true, excludeDarkFog: true },
        heading: { enabled: true, centerSize: 29, hsvSpace: 'opencv', hMin: 12, hMax: 42, sMin: 100, vMin: 185, minArea: 20, maxArea: 260 },
      });
      const p1 = await tracker.locate({ fresh: true });
      const p2 = await tracker.locate({ fresh: true });
      meo.setVar('p1', p1);
      meo.setVar('p2', p2);
    `,
    params: [{ key: 'mapB64', label: 'map', type: 'string', default: mapB64 }],
  });

  try {
    const rt = new RunRuntime({ runId: 'run_mt', flow, settings: {}, dryRun: false, host });
    const out = await new Executor(rt, host).runTop(flow);
    assert.equal(out.status, 'success', out.error || '');

    const { p1, p2 } = rt.variables;
    assert.equal(p1.found, true);
    assert.equal(p1.region, 'xysg');
    assert.equal(p1.state, 'tracking');
    assert.ok(Math.abs(p1.x - 180) <= 1, `p1.x=${p1.x}`);
    assert.ok(Math.abs(p1.y - 220) <= 1, `p1.y=${p1.y}`);
    assert.ok(Math.abs(((p1.heading - 90 + 540) % 360) - 180) <= 8, `p1.heading=${p1.heading}`);

    assert.equal(p2.found, true);
    assert.equal(p2.state, 'tracking');
    assert.ok(Math.abs(p2.x - 198) <= 1, `p2.x=${p2.x}`);
    assert.ok(Math.abs(p2.y - 208) <= 1, `p2.y=${p2.y}`);
  } finally {
    await winhelper.call('release_capture', { captureId: cap1.captureId }, 5000);
    await winhelper.call('release_capture', { captureId: cap2.captureId }, 5000);
  }
});

/* ───────────────────── Test 4: Milestone 3 Universal RouteFollower (Pure Pursuit + Steering + Stuck Recovery + Artifact) ───────────────────── */

test('Milestone 3 RouteFollower: navigates polyline via PD steering, recovers from obstacle via jump, and arrives cleanly', async () => {
  // Simulated 2D open-world physics: starts at (100, 100) heading 180° (South)
  // Route: (100, 100) -> (160, 40) -> (230, 40)
  // Obstacle blocks movement near x=150 until a 'space' jump clears it!
  const sim = { x: 100, y: 100, heading: 180, wDown: false, blocked: true, jumped: false };
  const artifacts = [];
  const keyLog = [];

  const host = {
    async findWindow() { return { hwnd: 1, title: 'Game', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 1280, client_height: 720 }; },
    async windowInfo() { return { hwnd: 1, title: 'Game', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 1280, client_height: 720 }; },
    async mouseRelative(dx) {
      sim.heading = ((sim.heading + dx / 3.0) % 360 + 360) % 360;
      return { ok: true, dx, dy: 0, steps: 1 };
    },
    async key(k, mode) {
      keyLog.push(`${k}:${mode}`);
      if (k === 'w' && mode === 'down') sim.wDown = true;
      if (k === 'w' && mode === 'up') sim.wDown = false;
      if (k === 'space') { sim.blocked = false; sim.jumped = true; }
      return { ok: true };
    },
    emitArtifact(a) { artifacts.push(a); return { id: `art_${artifacts.length}`, ...a }; },
  };

  const flow = normalizeFlow({
    id: 'flow_routefollower_test',
    name: 'RouteFollower Test',
    mode: 'script',
    target: { window_title: 'Game' },
    script: `
      const route = [[100, 100], [160, 40], [230, 40]];
      let marked = false;
      const res = await meo.nav.followRoute(route, {
        hz: 50,
        lookaheadPx: 30,
        arriveRadiusPx: 14,
        pxPerDeg: 3.0,
        stuckWindowSec: 0.85,
        stuckMinDistPx: 5,
        maxDurationSec: 12,
        getPose: async () => {
          const p = meo.getVar('__stepPose')();
          return p;
        },
        onTick: async ({ pose }) => {
          if (!marked && meo.nav.dist2d(pose.x, pose.y, 160, 40) < 35) {
            marked = true;
            meo.emitArtifact({ kind: 'pin', title: '特殊奇波', data: { region: 'xysg', x: pose.x, y: pose.y } });
          }
        },
      });
      meo.setVar('navRes', res);
    `,
  });

  const rt = new RunRuntime({ runId: 'run_rf', flow, settings: {}, dryRun: false, host });
  rt.variables.__stepPose = () => {
    if (sim.wDown) {
      const rad = (sim.heading * Math.PI) / 180;
      const nx = sim.x + Math.sin(rad) * 10;
      const ny = sim.y - Math.cos(rad) * 10;
      if (!(sim.blocked && nx >= 145)) {
        sim.x = nx;
        sim.y = ny;
      }
    }
    return { found: true, x: sim.x, y: sim.y, heading: sim.heading };
  };

  const out = await new Executor(rt, host).runTop(flow);
  assert.equal(out.status, 'success', out.error || '');
  assert.equal(rt.variables.navRes.ok, true);
  assert.equal(rt.variables.navRes.reason, 'arrived');
  assert.equal(sim.jumped, true, 'Stuck detector should trigger jump recovery');
  assert.equal(sim.wDown, false, 'W key must be released after arrival');
  assert.equal(artifacts.length, 1, 'Special kibo pin artifact should be emitted en route');
});

/* ───────────────────── Test 5: Backend REST /api/vision/status ───────────────────── */

test('Backend REST /api/vision/status reports both Tier 0 and Tier 1 OpenCV+ONNX engines ready', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-vision-srv-'));
  const srv = await startBackendServer({ port: 0, dataDir: dir });
  try {
    const r = await fetch(`${srv.baseUrl}/api/vision/status`);
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.tier0.ok, true);
    assert.equal(data.tier1.available, true);
    assert.equal(data.tier1.info.onnxruntime, true);
    assert.ok(String(data.tier1.info.opencv || '').startsWith('4.'));
    assert.equal(data.effective_backend, 'pro');
  } finally {
    await srv.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.after(() => {
  visionBackend.shutdownPro();
  winhelper.shutdown();
});
