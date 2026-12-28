import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const visionBackend = require('../src/engine/vision-backend');
const { createMeoSdk } = require('../src/engine/sandbox');
const { computeCoordScale } = require('../src/engine/coord-space');
const {
  validatePipelineSpec,
  validateMatchTemplatesSpec,
} = require('../src/shared/vision-pipeline-contract');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}

function makePngBase64(width, height, paintPixel) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b, a = 255] = paintPixel(x, y);
      const off = rowOff + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = zlib.deflateSync(raw, { level: 1 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}

function drawIconPattern(id, x, y) {
  // Deterministic 24x24 unique geometric badge per id
  const bitA = (id % 5) + 2;
  const bitB = Math.floor(id / 5) + 2;
  const inBorder = x <= 1 || y <= 1 || x >= 22 || y >= 22;
  if (inBorder) return [220, 220, 220];
  const cellX = Math.floor((x - 2) / 5);
  const cellY = Math.floor((y - 2) / 5);
  const hash = ((id * 37 + cellX * 13 + cellY * 29 + bitA * 7 + bitB * 11) & 15);
  const r = 40 + ((id * 23 + cellX * 41) % 200);
  const g = 40 + ((id * 53 + cellY * 37) % 200);
  const b = 40 + ((hash * 15) % 200);
  return hash > 7 ? [r, g, b] : [20, 25, 35];
}

test('GAP-141 contract validator rejects malformed ops, heads, and templates (Fail-Loud)', () => {
  assert.ok(validatePipelineSpec(null).length > 0);
  assert.ok(validatePipelineSpec({ head: { kind: 'nonexistent' } }).length > 0);
  assert.ok(validatePipelineSpec({ ops: [{ op: 'unknown_op' }], head: { kind: 'mask_ratio' } }).length > 0);
  assert.ok(validatePipelineSpec({ ops: [{ op: 'ring_mask', innerRatio: 0.5, outerRatio: 0.4 }], head: { kind: 'mask_ratio' } }).length > 0);
  assert.ok(validatePipelineSpec({ ops: [], head: { kind: 'match_best_template', templates: [] } }).length > 0);
  assert.deepEqual(validatePipelineSpec({
    region: '10,20,100,100',
    ops: [{ op: 'ring_mask', innerRatio: 0.35, outerRatio: 0.48 }, { op: 'hsv_range', hMin: 170, hMax: 210, sMin: 40, vMin: 50 }],
    head: { kind: 'mask_ratio', minRatio: 0.2 },
  }), []);
  assert.ok(validateMatchTemplatesSpec([]).length > 0);
  assert.ok(validateMatchTemplatesSpec([{ id: 'x' }]).length > 0);
  assert.deepEqual(validateMatchTemplatesSpec([{ id: 'x', asset: 'a.png' }], { topK: 3, threshold: 0.75 }), []);
});

test('GAP-141 VisionPro native pipeline: ring_mask+hsv_range, color_rects, profile_1d DFT, and 30-template single-IPC batch match', async () => {
  if (process.platform !== 'win32' || !visionBackend.isProAvailable()) return;
  const importedIds = [];
  try {
    // 1) Ring mask + HSV range ratio (half-filled cyan ring + cyan distractor inside inner circle)
    const ringPng = makePngBase64(160, 160, (x, y) => {
      const dx = x - 80;
      const dy = y - 80;
      const d = Math.hypot(dx, dy);
      if (d < 20) return [0, 230, 255]; // distractor inside inner hole, must be excluded by ring_mask!
      if (d >= 46 && d <= 66 && dx >= 0) return [0, 230, 255]; // right half of annulus filled
      return [18, 22, 30];
    });
    const capRing = await winhelper.call('import_capture', { data: ringPng }, 10000);
    importedIds.push(capRing.captureId);
    const ringRes = await visionBackend.visionPipeline({
      captureId: capRing.captureId,
      region: '10,10,140,140',
      ops: [
        { op: 'ring_mask', cx: 70, cy: 70, rInner: 45, rOuter: 67 },
        { op: 'hsv_range', hMin: 170, hMax: 205, sMin: 60, vMin: 60 },
      ],
      head: { kind: 'mask_ratio', minRatio: 0.40, maxRatio: 0.60 },
    });
    assert.equal(ringRes.ok, true);
    assert.equal(ringRes.matched, true);
    assert.ok(ringRes.ratio >= 0.45 && ringRes.ratio <= 0.56, `expected ~0.50 ring ratio, got ${ringRes.ratio}`);

    // 2) color_rects: 3 horizontal red bars + tiny noise dot
    const barsPng = makePngBase64(320, 180, (x, y) => {
      if (x >= 40 && x < 180 && y >= 25 && y < 37) return [240, 30, 30];
      if (x >= 40 && x < 210 && y >= 75 && y < 87) return [240, 30, 30];
      if (x >= 40 && x < 140 && y >= 125 && y < 137) return [240, 30, 30];
      if (x >= 290 && x < 292 && y >= 10 && y < 12) return [240, 30, 30]; // 2x2 noise
      return [15, 18, 24];
    });
    const capBars = await winhelper.call('import_capture', { data: barsPng }, 10000);
    importedIds.push(capBars.captureId);
    const barsRes = await visionBackend.visionPipeline({
      captureId: capBars.captureId,
      region: '20,10,280,160',
      ops: [{ op: 'rgb_range', rMin: 200, rMax: 255, gMin: 0, gMax: 80, bMin: 0, bMax: 80 }],
      head: { kind: 'color_rects', minArea: 100, minAspect: 4.0, sortBy: 'y' },
    });
    assert.equal(barsRes.ok, true);
    assert.equal(barsRes.count, 3);
    assert.equal(barsRes.rects[0].x, 40);
    assert.equal(barsRes.rects[0].y, 25);
    assert.equal(barsRes.rects[1].y, 75);
    assert.equal(barsRes.rects[2].y, 125);

    // 3) profile_1d: 6 periodic bright segments + DFT dominant bin verification
    const stripesPng = makePngBase64(180, 36, (x, y) => {
      if (y >= 8 && y < 28 && (x % 30) >= 6 && (x % 30) < 20) return [250, 250, 250];
      return [20, 20, 25];
    });
    const capStripes = await winhelper.call('import_capture', { data: stripesPng }, 10000);
    importedIds.push(capStripes.captureId);
    const profRes = await visionBackend.visionPipeline({
      captureId: capStripes.captureId,
      ops: [{ op: 'grayscale' }, { op: 'threshold', value: 180 }],
      head: { kind: 'profile_1d', axis: 'x', minPeakValue: 0.4, minPeakDistance: 10, minPeaks: 6, maxPeaks: 6 },
    });
    assert.equal(profRes.ok, true);
    assert.equal(profRes.matched, true);
    assert.equal(profRes.peakCount, 6);
    assert.equal(profRes.fftDominantBin, 6);
    assert.ok(profRes.fftPowerRatio > 0.35, `expected strong periodic bin 6 power ratio, got ${profRes.fftPowerRatio}`);

    // 4) Single-IPC 30-template batch match + cache reuse + post-trim cache recovery
    const targetId = 19;
    const templates = [];
    for (let i = 0; i < 30; i++) {
      const tplB64 = makePngBase64(24, 24, (x, y) => drawIconPattern(i, x, y));
      templates.push({ id: `tpl_${i}`, name: `icon_${i}`, templateKey: `batch_test_tpl_${i}:1`, image: tplB64 });
    }
    const scenePng = makePngBase64(320, 200, (x, y) => {
      if (x >= 110 && x < 134 && y >= 80 && y < 104) return drawIconPattern(targetId, x - 110, y - 80);
      return [12, 16, 22];
    });
    const capScene = await winhelper.call('import_capture', { data: scenePng }, 10000);
    importedIds.push(capScene.captureId);

    const batch1 = await visionBackend.matchTemplates({
      captureId: capScene.captureId,
      region: '60,40,180,120',
      threshold: 0.85,
      topK: 3,
      templates,
    });
    assert.equal(batch1.ok, true);
    assert.equal(batch1.found, true);
    assert.equal(batch1.best.id, `tpl_${targetId}`);
    assert.ok(batch1.best.score >= 0.98, `expected near-1.0 score, got ${batch1.best.score}`);
    assert.equal(batch1.best.x, 110);
    assert.equal(batch1.best.y, 80);
    assert.equal(batch1.evaluated, 30);

    // Second call uses cached templates (stripped image payloads) seamlessly
    const batch2 = await visionBackend.matchTemplates({
      captureId: capScene.captureId,
      region: '60,40,180,120',
      threshold: 0.85,
      topK: 3,
      templates,
    });
    assert.equal(batch2.found, true);
    assert.equal(batch2.best.id, `tpl_${targetId}`);

    // Clear VisionPro caches and confirm automatic single-retry template recovery
    await visionBackend.trimProMemory({ clearCaches: true, compactLoh: false, trimWorkingSet: false });
    const batch3 = await visionBackend.matchTemplates({
      captureId: capScene.captureId,
      region: '60,40,180,120',
      threshold: 0.85,
      topK: 3,
      templates,
    });
    assert.equal(batch3.found, true);
    assert.equal(batch3.best.id, `tpl_${targetId}`);

    // 5) Cross-resolution coord scaling (ref 640x400 -> physical 320x200, sx=0.5) & preprocessed binary match_template
    const refTpl48 = makePngBase64(48, 48, (x, y) => drawIconPattern(targetId, Math.floor(x / 2), Math.floor(y / 2)));
    const { sdk } = createMeoSdk({
      dryRun: false,
      settings: {},
      checkStop: () => {},
      gate: async () => {},
      capture: async () => ({ captureId: capScene.captureId, width: 320, height: 200 }),
      getCoordScale: (cap) => computeCoordScale({ refW: 640, refH: 400 }, cap),
      asset: async (name) => ({ name, base64: refTpl48, mtime: 2 }),
      host: {
        visionPipeline: (params) => visionBackend.visionPipeline(params),
        matchTemplates: (params) => visionBackend.matchTemplates(params),
      },
    });
    const sdkHit = await sdk.vision.matchTemplates(
      [{ id: 'candidate', asset: `icon_${targetId}_ref48.png` }],
      { region: '120,80,360,240', threshold: 0.85 },
    );
    assert.equal(sdkHit.found, true);
    assert.equal(sdkHit.best.x, 220); // 110 / 0.5 logical coord
    assert.equal(sdkHit.best.y, 160); // 80 / 0.5 logical coord

    const sdkPipeHit = await sdk.vision.runPipeline({
      region: '120,80,360,240',
      ops: [{ op: 'grayscale' }, { op: 'threshold', value: 80 }],
      head: {
        kind: 'match_template',
        asset: `icon_${targetId}_ref48.png`,
        applyOpsToTemplates: true,
        scales: '1.0',
        threshold: 0.85,
      },
    });
    assert.equal(sdkPipeHit.ok, true);
    assert.equal(sdkPipeHit.found, true);
    assert.equal(sdkPipeHit.best.x, 220);
    assert.equal(sdkPipeHit.best.y, 160);
  } finally {
    for (const id of importedIds) {
      await winhelper.call('release_capture', { captureId: id }, 3000).catch(() => {});
    }
    visionBackend.shutdownPro();
    winhelper.shutdown();
  }
});
