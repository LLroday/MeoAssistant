import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMeoSdk } = require('../src/engine/sandbox');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { computeCoordScale } = require('../src/engine/coord-space');
const { buildScanChecks } = require('../src/engine/scan-utils');
const { createTickFrame } = require('../src/engine/ui-state-machine');
const { inspectChecks } = require('../src/shared/scan-contract');
const { validate } = require('../src/shared/validation');
const { getSdkDoc, suggestSdkSymbol, getRecipe } = require('../src/shared/sdk-registry');
const { inferFlowMinEngineVersion } = require('../src/backend/bundles');
const winhelper = require('../src/engine/winhelper');

function makePngBase64(width, height, pixelFn) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (width * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a = 255] = pixelFn(x, y);
      const o = rowOff + 1 + x * 4;
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b; raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

function makeRichMockCtx({ refW = 1920, refH = 1080, winW = 1280, winH = 720 } = {}) {
  const coordRef = refW > 0 && refH > 0 ? { refW, refH, hwnd: 1001, source: 'flow_target' } : null;
  const win = { hwnd: 1001, title: 'DemoApp', client_width: winW, client_height: winH, width: winW, height: winH };
  const calls = {
    capture: [],
    releaseCapture: [],
    scan: [],
    matchTemplate: [],
    colorRatio: [],
    checkPixels: [],
    findColor: [],
    readPixel: [],
    hsvBlobAnalyze: [],
    featureMatch: [],
    detectOnnx: [],
    visionPipeline: [],
    matchTemplates: [],
    ocr: [],
  };
  const ctx = {
    window: win,
    coordRef,
    captureCache: null,
    vars: {},
    opts: {},
    params: {},
    settings: {},
    flow: { id: 'f_frame_scope', name: 'FrameScope', target: { window_title: 'DemoApp', reference_width: refW, reference_height: refH } },
    runtime: { runId: 'run_fs_1', gate: async () => {} },
    dryRun: false,
    checkStop: () => {},
    gate: async () => {},
    evalScope: (extra) => ({ ...extra }),
    effectiveInputMode: () => 'foreground',
    resolveWindow: async () => win,
    getCoordScale: (frameOrWin = null) => {
      const hasDim = frameOrWin && Number(frameOrWin.client_width ?? frameOrWin.width ?? 0) > 0;
      const target = hasDim ? frameOrWin : (ctx.captureCache || win);
      return computeCoordScale(coordRef, target);
    },
    capture: async (fresh = true, opts = null) => {
      calls.capture.push({ fresh, opts });
      const cap = { captureId: 700 + calls.capture.length, width: winW, height: winH };
      ctx.captureCache = cap;
      return cap;
    },
    releaseCapture: async (cid) => {
      calls.releaseCapture.push(cid);
      if (ctx.captureCache?.captureId === cid) ctx.captureCache = null;
      return true;
    },
    asset: async (name) => ({ name, base64: 'QUFB', mtime: 12345 }),
    ocr: async (cap, reg, scale, pad, lang, ppOpts) => {
      calls.ocr.push({ captureId: cap?.captureId, width: cap?.width, reg, scale, ppOpts });
      return [{ text: 'confirm_ok', x: 600, y: 300, score: 0.96 }];
    },
    host: {
      scan: async (params) => {
        calls.scan.push(params);
        const results = {};
        for (const c of params.checks) {
          results[c.id] = { found: true, matched: true, x: 200, y: 100, centerX: 220, centerY: 120, width: 40, height: 40, ratio: 0.42, count: 2 };
        }
        return { ok: true, captureId: params.captureId || 0, width: winW, height: winH, results };
      },
      matchTemplate: async (params) => {
        calls.matchTemplate.push(params);
        return { found: true, score: 0.93, x: 200, y: 100, width: 40, height: 40, centerX: 220, centerY: 120, count: 1, all: [] };
      },
      colorRatio: async (cid, color, tol, region, minRatio, minCount) => {
        calls.colorRatio.push({ cid, color, tol, region, minRatio, minCount });
        return { found: true, ratio: 0.5, count: 100, centerX: 200, centerY: 100 };
      },
      checkPixels: async (cid, points, mode) => {
        calls.checkPixels.push({ cid, points, mode });
        return { matched: true, matchedCount: 1, totalCount: 1, samples: [{ x: 200, y: 100, matched: true }] };
      },
      findColor: async (cid, color, tol, region) => {
        calls.findColor.push({ cid, color, tol, region });
        return { found: true, count: 10, x: 200, y: 100, centerX: 200, centerY: 100 };
      },
      readPixel: async (cid, x, y) => {
        calls.readPixel.push({ cid, x, y });
        return { r: 255, g: 255, b: 255, hex: '#ffffff' };
      },
      hsvBlobAnalyze: async (params) => {
        calls.hsvBlobAnalyze.push(params);
        return { found: true, x: 200, y: 100, area: 40, angleDeg: 45, blobs: [{ x: 200, y: 100, area: 40 }] };
      },
      featureMatch: async (params) => {
        calls.featureMatch.push(params);
        return { found: true, centerX: 200, centerY: 100, angleDeg: 15, inliers: 24, corners: [[180, 80], [220, 120]] };
      },
      detectOnnx: async (params) => {
        calls.detectOnnx.push(params);
        return { found: true, count: 1, boxes: [{ classId: 0, label: 'target', score: 0.9, x: 200, y: 100, width: 40, height: 60, centerX: 220, centerY: 130 }] };
      },
      visionPipeline: async (params) => {
        calls.visionPipeline.push(params);
        return { ok: true, kind: 'mask_ratio', found: true, matched: true, ratio: 0.35, centerX: 200, centerY: 100 };
      },
      matchTemplates: async (params) => {
        calls.matchTemplates.push(params);
        return { ok: true, found: true, matched: true, count: 1, best: { id: 'a.png', x: 200, y: 100, centerX: 220, centerY: 120, score: 0.92 }, matches: [] };
      },
    },
  };
  return { ctx, calls };
}

test('GAP-153 P0: meo.withFrame reuses one capture across all vision APIs, scales coords, and auto-releases', async () => {
  const { ctx, calls } = makeRichMockCtx({ refW: 1920, refH: 1080, winW: 1280, winH: 720 });
  const { sdk } = createMeoSdk(ctx);

  let leakedFrame = null;
  const out = await sdk.withFrame({ mode: 'fast_screen' }, async (frame) => {
    leakedFrame = frame;
    assert.equal(frame.captureId, 701);
    assert.equal(frame.width, 1280);
    assert.equal(frame.height, 720);
    assert.equal(frame.released, false);

    const scRes = await frame.scan([{ id: 'c1', kind: 'color_ratio', region: '300,150,600,300', color: '#ffffff' }]);
    const imgRes = await frame.findImage('btn.png', { region: '300,150,600,300', scales: '1.0' });
    const crRes = await frame.colorRatio('#ffffff', '300,150,600,300');
    const pxRes = await frame.checkPixels('300,150,#ffffff,20', 'all');
    const fcRes = await frame.findColor('#ffffff', '300,150,600,300', 20);
    const rpRes = await frame.readPixel(300, 150);
    const hsvRes = await frame.hsvBlobAnalyze({ region: '300,150,600,300', hMin: 10, hMax: 40, minArea: 90, nearX: 300, nearY: 150 });
    const fmRes = await frame.featureMatch('landmark.png', { region: '300,150,600,300' });
    const detRes = await frame.detectOnnx('models/det.onnx', { region: '300,150,600,300', labels: ['target'] });
    const pipeRes = await frame.runPipeline({ region: '300,150,600,300', ops: [], head: { kind: 'mask_ratio' } });
    const batchRes = await frame.matchTemplates(['a.png'], { region: '300,150,600,300' });
    const txtRes = await frame.findText('confirm_ok', { region: '300,150,600,300', fast: true });
    return { scRes, imgRes, crRes, pxRes, fcRes, rpRes, hsvRes, fmRes, detRes, pipeRes, batchRes, txtRes };
  });

  // Only ONE capture happened across 12 distinct vision calls, and it was released on scope exit!
  assert.equal(calls.capture.length, 1);
  assert.deepEqual(calls.capture[0], { fresh: true, opts: { mode: 'fast_screen' } });
  assert.deepEqual(calls.releaseCapture, [701]);
  assert.equal(leakedFrame.released, true);

  // Every backend received captureId 701 and scaled physical ROI 200,100,400,200 (1920x1080 -> 1280x720 = 2/3)
  assert.equal(calls.scan[0].captureId, 701);
  assert.equal(calls.scan[0].checks[0].region, '200,100,400,200');
  assert.equal(calls.matchTemplate[0].captureId, 701);
  assert.equal(calls.matchTemplate[0].region, '200,100,400,200');
  assert.equal(calls.colorRatio[0].cid, 701);
  assert.equal(calls.colorRatio[0].region, '200,100,400,200');
  assert.equal(calls.checkPixels[0].cid, 701);
  assert.equal(calls.checkPixels[0].points, '200,100,#ffffff,20');
  assert.equal(calls.findColor[0].cid, 701);
  assert.equal(calls.findColor[0].region, '200,100,400,200');
  assert.equal(calls.readPixel[0].cid, 701);
  assert.equal(calls.readPixel[0].x, 200);
  assert.equal(calls.readPixel[0].y, 100);
  assert.equal(calls.hsvBlobAnalyze[0].captureId, 701);
  assert.equal(calls.hsvBlobAnalyze[0].region, '200,100,400,200');
  assert.equal(calls.hsvBlobAnalyze[0].nearX, 200);
  assert.equal(calls.hsvBlobAnalyze[0].nearY, 100);
  assert.equal(calls.featureMatch[0].captureId, 701);
  assert.equal(calls.featureMatch[0].region, '200,100,400,200');
  assert.equal(calls.detectOnnx[0].captureId, 701);
  assert.equal(calls.detectOnnx[0].region, '200,100,400,200');
  assert.equal(calls.visionPipeline[0].captureId, 701);
  assert.equal(calls.visionPipeline[0].region, '200,100,400,200');
  assert.equal(calls.matchTemplates[0].captureId, 701);
  assert.equal(calls.matchTemplates[0].region, '200,100,400,200');
  assert.equal(calls.ocr[0].captureId, 701);
  assert.equal(calls.ocr[0].width, 1280);

  // Returned boxes scaled back to 1920x1080 logical space (*1.5)
  assert.equal(out.scRes.results.c1.centerX, 330);
  assert.equal(out.imgRes.centerX, 330);
  assert.equal(out.crRes.centerX, 300);
  assert.equal(out.hsvRes.x, 300);
  assert.equal(out.fmRes.centerX, 300);
  assert.deepEqual(out.fmRes.corners, [[270, 120], [330, 180]]);
  assert.equal(out.detRes.boxes[0].centerX, 330);
  assert.equal(out.pipeRes.centerX, 300);
  assert.equal(out.batchRes.best.centerX, 330);
  assert.equal(out.txtRes.found, true);

  // Using the frame handle after withFrame exits MUST Fail-Loud!
  await assert.rejects(() => leakedFrame.findImage('btn.png'), /已释放/);
  await assert.rejects(() => leakedFrame.scan([{ id: 'x', kind: 'color_ratio', region: '0,0,10,10', color: '#ffffff' }]), /已释放/);
});

test('GAP-153 P0: meo.withFrame releases on exception, borrows external captureId without releasing, and fails loud on bad opts', async () => {
  const { ctx, calls } = makeRichMockCtx();
  const { sdk } = createMeoSdk(ctx);

  await assert.rejects(() => sdk.withFrame(), /回调函数/);
  await assert.rejects(() => sdk.withFrame({ mode: 'fast_screen' }), /回调函数/);

  await assert.rejects(
    () => sdk.withFrame(async () => { throw new Error('boom'); }),
    /boom/,
  );
  assert.deepEqual(calls.releaseCapture, [701], 'frame must still be released when callback throws');

  // External captureId borrow: zero new captures, zero release
  await sdk.withFrame({ captureId: 999 }, async (frame) => {
    assert.equal(frame.captureId, 999);
    await frame.readPixel(10, 10);
  });
  assert.equal(calls.capture.length, 1);
  assert.deepEqual(calls.releaseCapture, [701], 'borrowed external captureId must NOT be released');

  // meo.scan Fail-Loud when captureId + outer region combined or invalid captureId
  await assert.rejects(
    () => sdk.scan([{ id: 'a', kind: 'color_ratio', region: '0,0,10,10', color: '#ffffff' }], { captureId: -5 }),
    /captureId/,
  );
  await assert.rejects(
    () => sdk.scan([{ id: 'a', kind: 'color_ratio', color: '#ffffff' }], { captureId: 701, region: '0,0,100,100' }),
    /外层 region/,
  );
});

test('GAP-153 P0: real script-worker Executor round-trip with meo.withFrame + cross-resolution OCR + releaseCapture', async () => {
  const hostCalls = { captureClient: [], scan: [], ocrCapture: [], detectOnnx: [], releaseCapture: [] };
  const flow = {
    id: 'f_worker_frame',
    name: 'WorkerFrame',
    mode: 'script',
    target: { window_title: 'GameWindow', reference_width: 1920, reference_height: 1080 },
    script: `
      const summary = await meo.withFrame({ mode: 'fast_screen' }, async (frame) => {
        const s = await frame.scan([{ id: 'c', kind: 'color_ratio', region: '300,150,600,300', color: '#ffffff' }]);
        const t = await frame.findText('pick', { region: '300,150,600,300', fast: true });
        const d = await frame.detectOnnx('models/item.onnx', { region: '300,150,600,300', labels: ['item'] });
        return { matched: s.results.c.matched, textFound: t.found, textX: t.x, boxX: d.boxes[0].centerX };
      });
      meo.setVar('summary', summary);
    `,
  };
  const host = {
    findWindow: async () => ({ hwnd: 77, title: 'GameWindow', client_width: 1280, client_height: 720, client_x: 0, client_y: 0, width: 1280, height: 720 }),
    windowInfo: async () => ({ hwnd: 77, title: 'GameWindow', client_width: 1280, client_height: 720, client_x: 0, client_y: 0, width: 1280, height: 720 }),
    captureClient: async (hwnd, mode) => {
      hostCalls.captureClient.push({ hwnd, mode });
      return { captureId: 801, width: 1280, height: 720 };
    },
    scan: async (params) => {
      hostCalls.scan.push(params);
      return { ok: true, captureId: params.captureId, width: 1280, height: 720, results: { c: { found: true, matched: true, ratio: 0.3 } } };
    },
    ocrCapture: async (cid, physRegion) => {
      hostCalls.ocrCapture.push({ cid, physRegion });
      return { ok: true, lines: [{ text: 'pick_item', x: 240, y: 120, w: 60, h: 20, score: 0.95 }] };
    },
    detectOnnx: async (params) => {
      hostCalls.detectOnnx.push(params);
      return { found: true, count: 1, boxes: [{ classId: 0, label: 'item', score: 0.9, x: 200, y: 100, width: 40, height: 40, centerX: 220, centerY: 120 }] };
    },
    releaseCapture: async (cid) => {
      hostCalls.releaseCapture.push(cid);
      return true;
    },
  };
  const runtime = new RunRuntime({ runId: 'run_worker_frame', flow, host, dryRun: false, executionMode: 'local', settings: {} });
  const executor = new Executor(runtime, host);
  const res = await executor.runFlow(flow);
  assert.equal(res.status, 'success', res.error || '');
  assert.equal(hostCalls.captureClient.length, 1);
  assert.equal(hostCalls.captureClient[0].mode, 'fast_screen');
  assert.equal(hostCalls.scan[0].captureId, 801);
  assert.equal(hostCalls.ocrCapture[0].cid, 801);
  assert.equal(hostCalls.ocrCapture[0].physRegion, '200,100,400,200', 'OCR with captureId must still apply virtual coord scaling');
  assert.equal(hostCalls.detectOnnx[0].captureId, 801);
  assert.deepEqual(hostCalls.releaseCapture, [801]);
  assert.equal(runtime.variables.summary.textFound, true);
  assert.equal(runtime.variables.summary.textX, 360);
  assert.equal(runtime.variables.summary.boxX, 330);
});

test('GAP-153 P0: createTickFrame shares captureId seamlessly between frame.scan and frame.ocr', async () => {
  const seen = { capture: 0, scanOpts: [], ocrOpts: [] };
  const fakeSdk = {
    capture: async () => {
      seen.capture += 1;
      return { captureId: 400 + seen.capture, width: 1280, height: 720 };
    },
    scan: async (_checks, opts) => {
      seen.scanOpts.push(opts);
      return { captureId: opts.captureId || 501, width: 1280, height: 720, results: { ok: { matched: true } } };
    },
    ocr: async (_reg, opts) => {
      seen.ocrOpts.push(opts);
      return [{ text: 'hello' }];
    },
  };

  // Case A: ocr first -> scan reuses ocr's captureId
  const f1 = createTickFrame(fakeSdk);
  await f1.ocr('0,0,100,40');
  await f1.scan([{ id: 'ok', kind: 'color_ratio', region: '0,0,10,10', color: '#ffffff' }]);
  assert.equal(seen.capture, 1);
  assert.equal(seen.scanOpts[0].captureId, 401);

  // Case B: scan(ephemeral:false) first -> ocr reuses scan's captureId without calling capture()
  const f2 = createTickFrame(fakeSdk);
  await f2.scan([{ id: 'ok', kind: 'color_ratio', region: '0,0,10,10', color: '#ffffff' }], { ephemeral: false });
  await f2.ocr('0,0,100,40');
  assert.equal(seen.capture, 1, 'ocr must reuse captureId emitted by scan(ephemeral:false)');
  assert.equal(seen.ocrOpts[1].captureId, 501);
});

test('GAP-153 P1: meo.findText fast:true / maxRetries:0 eliminates 3x OCR retries on negative frames', async () => {
  let ocrCalls = 0;
  const { ctx } = makeRichMockCtx();
  ctx.ocr = async () => {
    ocrCalls += 1;
    return [{ text: 'unrelated_text', x: 10, y: 10 }];
  };
  const { sdk } = createMeoSdk(ctx);

  // Default preprocess:'auto' runs 3 passes (initial + invert_contrast + contrast)
  ocrCalls = 0;
  const missAuto = await sdk.findText('target_word', { region: '100,100,200,60' });
  assert.equal(missAuto.found, false);
  assert.equal(ocrCalls, 3);

  // fast: true runs exactly 1 pass
  ocrCalls = 0;
  const missFast = await sdk.findText('target_word', { region: '100,100,200,60', fast: true });
  assert.equal(missFast.found, false);
  assert.equal(ocrCalls, 1);

  // maxRetries: 1 runs 2 passes (initial + invert_contrast)
  ocrCalls = 0;
  const missOneRetry = await sdk.findText('target_word', { region: '100,100,200,60', maxRetries: 1 });
  assert.equal(missOneRetry.found, false);
  assert.equal(ocrCalls, 2);

  // preprocess: 'none' runs exactly 1 pass
  ocrCalls = 0;
  const missNone = await sdk.findText('target_word', { region: '100,100,200,60', preprocess: 'none' });
  assert.equal(missNone.found, false);
  assert.equal(ocrCalls, 1);
});

test('GAP-153 P2: scan template compiles maxResults/maskAsset/minPeakDistance/feature and works natively on winhelper', async () => {
  // Contract validation
  const bad = inspectChecks([
    { id: 't1', kind: 'template', asset: 'a.png', maxResults: 50, feature: 'bogus', maskAsset: '../bad.png' },
  ]);
  assert.ok(bad.some((e) => e.includes('maxResults')), JSON.stringify(bad));
  assert.ok(bad.some((e) => e.includes('feature')), JSON.stringify(bad));
  assert.ok(bad.some((e) => e.includes('maskAsset')), JSON.stringify(bad));

  const { ctx } = makeRichMockCtx({ refW: 1920, refH: 1080, winW: 1280, winH: 720 });
  const { nativeChecks } = await buildScanChecks(ctx, [
    {
      id: 'icons',
      kind: 'template',
      asset: 'icon.png',
      maskAsset: 'icon_mask.png',
      threshold: 0.75,
      maxResults: 5,
      minPeakDistance: 30,
      feature: 'gradient',
      region: '300,150,600,300',
    },
  ], { still: true });
  assert.equal(nativeChecks.length, 1);
  assert.equal(nativeChecks[0].maxResults, 5);
  assert.equal(nativeChecks[0].minPeakDistance, 20);
  assert.equal(nativeChecks[0].feature, 'gradient');
  assert.equal(nativeChecks[0].mask, 'QUFB');
  assert.equal(nativeChecks[0].maskKey, 'icon_mask.png:12345');

  if (process.platform !== 'win32') return;
  // Real native winhelper.exe multi-match + mask verification
  const tplW = 16;
  const tplH = 16;
  const drawIcon = (x, y) => {
    if (x < 4 && y < 4) return [255, 0, 0, 255]; // top-left corner (masked out in mask test)
    const checker = ((x >> 2) + (y >> 2)) % 2 === 0;
    return checker ? [240, 200, 30, 255] : [30, 140, 240, 255];
  };
  const tplB64 = makePngBase64(tplW, tplH, drawIcon);
  const maskB64 = makePngBase64(tplW, tplH, (x, y) => (x < 4 && y < 4 ? [0, 0, 0, 255] : [255, 255, 255, 255]));
  // Place 2 copies at (50, 40) and (150, 90); corrupt top-left 4x4 of copy #2 so mask is required!
  const sceneB64 = makePngBase64(240, 160, (x, y) => {
    if (x >= 50 && x < 50 + tplW && y >= 40 && y < 40 + tplH) {
      return drawIcon(x - 50, y - 40);
    }
    if (x >= 150 && x < 150 + tplW && y >= 90 && y < 90 + tplH) {
      const lx = x - 150;
      const ly = y - 90;
      if (lx < 4 && ly < 4) return [0, 255, 0, 255]; // corrupted corner ignored by mask
      return drawIcon(lx, ly);
    }
    return [24, 28, 36, 255];
  });

  let capId = 0;
  try {
    const imp = await winhelper.call('import_capture', { data: sceneB64 }, 15000);
    capId = Number(imp.captureId || 0);
    assert.ok(capId > 0, 'import_capture must succeed');
    const res = await winhelper.call('scan', {
      captureId: capId,
      checks: [
        {
          id: 'multi',
          kind: 'template',
          image: tplB64,
          templateKey: `gap153_tpl_${Date.now()}`,
          mask: maskB64,
          maskKey: `gap153_mask_${Date.now()}`,
          threshold: 0.9,
          maxResults: 5,
          region: '20,20,200,120',
        },
      ],
    }, 15000);
    const m = res.results.multi;
    assert.equal(m.found, true);
    assert.equal(m.count, 2, `expected 2 masked matches, got ${JSON.stringify(m)}`);
    const xs = m.all.map((b) => b.x).sort((a, b) => a - b);
    const ys = m.all.map((b) => b.y).sort((a, b) => a - b);
    assert.deepEqual(xs, [50, 150]);
    assert.deepEqual(ys, [40, 90]);
  } finally {
    if (capId > 0 && winhelper.isRunning()) {
      await winhelper.call('release_capture', { captureId: capId }, 3000).catch(() => {});
    }
    try { await winhelper.shutdown(); } catch { /* ignore */ }
  }
});

test('GAP-153 No-Dark-Features: SDK doc, alias, recipe validation, min_engine_version, and lints', () => {
  const doc = getSdkDoc('meo.withFrame');
  assert.equal(doc.ok, true);
  assert.equal(typeof doc.item.gotchas, 'string');
  assert.ok(doc.item.gotchas.length > 20);
  assert.ok(suggestSdkSymbol('next_frame').includes('withFrame'));
  assert.ok(suggestSdkSymbol('nextFrame').includes('withFrame'));

  const rec = getRecipe('single_frame_multi_feature');
  assert.equal(rec.ok, true);
  const vRec = validate(rec.recipe.flow);
  assert.deepEqual(vRec.errors, [], `recipe errors: ${vRec.errors.join('; ')}`);
  assert.equal(vRec.warnings.some((w) => w.includes('fast: true')), false, `unexpected findText warning: ${vRec.warnings.join('; ')}`);
  assert.equal(inferFlowMinEngineVersion(rec.recipe.flow), '1.2.2');

  const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas');
  const evalScanTool = TOOL_SCHEMAS.find((s) => s.function.name === 'evaluate_scan_on_capture');
  assert.ok(evalScanTool?.function?.parameters?.properties?.checks?.description?.includes('maxResults'));
  assert.ok(evalScanTool?.function?.parameters?.properties?.checks?.description?.includes('maskAsset'));

  const mk = (script) => ({ id: 'f_l', name: 'L', mode: 'script', target: { window_title: 'App' }, script });

  const vEmptyWf = validate(mk('await meo.withFrame();'));
  assert.ok(vEmptyWf.errors.some((e) => e.includes('withFrame')));

  const vNoCbWf = validate(mk('await meo.withFrame({ mode: "fast_screen" });'));
  assert.ok(vNoCbWf.errors.some((e) => e.includes('withFrame')));

  const vSlowLoop = validate(mk('while (true) { meo.checkStop(); const t = await meo.findText("OK", { region: "0,0,100,40" }); if (t.found) break; await meo.sleep(0.1); }'));
  assert.ok(vSlowLoop.warnings.some((w) => w.includes('fast: true')), JSON.stringify(vSlowLoop.warnings));

  const vFastLoop = validate(mk('while (true) { meo.checkStop(); const t = await meo.findText("OK", { region: "0,0,100,40", fast: true }); if (t.found) break; await meo.sleep(0.1); }'));
  assert.equal(vFastLoop.warnings.some((w) => w.includes('fast: true')), false);
});
