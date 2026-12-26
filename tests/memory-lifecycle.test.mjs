import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const visionBackend = require('../src/engine/vision-backend');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');

// Minimal zero-dep PNG encoder for deterministic 1080p / viewport / blob test images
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

function makePngBase64(width, height, paintRowFn) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const off = y * stride;
    raw[off] = 0; // filter None
    paintRowFn(y, raw, off + 1, width);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 1 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

function makeSolidWithRectPng(width, height, bgRgba, rect) {
  const [br, bg, bb, ba] = bgRgba;
  return makePngBase64(width, height, (y, buf, rowOff) => {
    for (let x = 0; x < width; x++) {
      const i = rowOff + x * 4;
      const inRect = rect && x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
      buf[i] = inRect ? rect.r : br;
      buf[i + 1] = inRect ? rect.g : bg;
      buf[i + 2] = inRect ? rect.b : bb;
      buf[i + 3] = inRect ? 255 : ba;
    }
  });
}

test('GAP-107 winhelper: bounded capture ring, zero-copy read_pixel & detect_game_viewport, pooled hot-path & trim_memory', async () => {
  if (process.platform !== 'win32') return;
  try {
    // 1) Import 16 full-HD frames (1920x1080 = 8.29MB each; 16.59MB with BGRA)
    //    and verify captureCount <= 12 and captureBytes <= 128MB!
    const hdPng = makeSolidWithRectPng(1920, 1080, [20, 30, 40, 255], {
      x: 400, y: 260, w: 90, h: 24, r: 245, g: 30, b: 30,
    });
    let lastCapId = 0;
    for (let i = 0; i < 16; i++) {
      const imp = await winhelper.call('import_capture', { data: hdPng }, 15000);
      assert.ok(imp?.captureId > 0);
      lastCapId = imp.captureId;
      // Trigger BGRA hydration on every frame via scan to simulate real heavy workload
      const sc = await winhelper.call('scan', {
        captureId: lastCapId,
        checks: [
          { id: 'blobs', kind: 'hsv_blobs', region: '100,65,1680,760', hMin: 345, hMax: 15, sMin: 55, vMin: 55, step: 2, minArea: 10 },
          { id: 'diff', kind: 'roi_diff', slot: 'mem_test', region: '350,220,240,120', step: 2, mode: 'prev_frame' },
        ],
      }, 15000);
      assert.equal(sc.results.blobs.found, true, 'hsv_blobs must still detect red target accurately with pooled scratch');
      assert.equal(sc.results.blobs.count, 1);
    }

    const statsBeforeTrim = await winhelper.call('memory_stats', {}, 5000);
    assert.equal(statsBeforeTrim.ok, true);
    assert.ok(statsBeforeTrim.captureCount <= 12, `captureCount should be capped <= 12, got ${statsBeforeTrim.captureCount}`);
    assert.ok(statsBeforeTrim.captureBytes <= 128 * 1024 * 1024, `captureBytes should be <= 128MB, got ${Math.round(statsBeforeTrim.captureBytes / 1048576)}MB`);

    // 2) Verify read_pixel works accurately WITHOUT inflating CaptureBgra on a fresh capture
    const freshImp = await winhelper.call('import_capture', { data: hdPng }, 15000);
    const pxBg = await winhelper.call('read_pixel', { captureId: freshImp.captureId, x: 10, y: 10 }, 5000);
    assert.equal(pxBg.r, 20);
    assert.equal(pxBg.g, 30);
    assert.equal(pxBg.b, 40);
    const pxRed = await winhelper.call('read_pixel', { captureId: freshImp.captureId, x: 420, y: 270 }, 5000);
    assert.equal(pxRed.r, 245);
    assert.equal(pxRed.g, 30);
    assert.equal(pxRed.b, 30);

    // 3) Verify DetectGameViewport zero-LOH refactor preserves exact titlebar + letterbox offsets
    const vpPng = makePngBase64(400, 300, (y, buf, rowOff, w) => {
      for (let x = 0; x < w; x++) {
        const i = rowOff + x * 4;
        if (y < 36) {
          // Uniform smooth gray PWA titlebar (36px)
          buf[i] = 48; buf[i + 1] = 52; buf[i + 2] = 60; buf[i + 3] = 255;
        } else if (y >= 280 || x < 20 || x >= 380) {
          // Pure black letterbox bars (20px bottom/left/right)
          buf[i] = 0; buf[i + 1] = 0; buf[i + 2] = 0; buf[i + 3] = 255;
        } else {
          // Textured game viewport (non-smooth, bright)
          buf[i] = ((x * 37 + y * 13) % 180) + 60;
          buf[i + 1] = ((x * 19 + y * 29) % 180) + 60;
          buf[i + 2] = ((x * 11 + y * 43) % 180) + 60;
          buf[i + 3] = 255;
        }
      }
    });
    const vpImp = await winhelper.call('import_capture', { data: vpPng }, 10000);
    const vp = await winhelper.call('detect_game_viewport', { captureId: vpImp.captureId }, 5000);
    assert.equal(vp.ok, true);
    assert.equal(vp.isEmbeddedTitlebar, true);
    assert.equal(vp.topOffset, 36);
    assert.equal(vp.bottomOffset, 20);
    assert.equal(vp.leftOffset, 20);
    assert.equal(vp.rightOffset, 20);

    // 4) Run 40 consecutive pooled hsv_blobs + roi_diff iterations and verify stable managed heap + clean trim_memory
    const before40 = await winhelper.call('memory_stats', {}, 5000);
    for (let i = 0; i < 40; i++) {
      await winhelper.call('scan', {
        captureId: lastCapId,
        checks: [
          { id: 'blobs', kind: 'hsv_blobs', region: '100,65,1680,760', hMin: 345, hMax: 15, sMin: 55, vMin: 55, step: 2, minArea: 10 },
          { id: 'diff', kind: 'roi_diff', slot: 'mem_test', region: '350,220,240,120', step: 2, mode: 'ema' },
        ],
      }, 15000);
    }
    const after40 = await winhelper.call('memory_stats', {}, 5000);
    const lohDriftMb = (after40.managedBytes - before40.managedBytes) / (1024 * 1024);
    assert.ok(lohDriftMb < 16, `40 pooled hot-path scans must not leak LOH memory, drift=${lohDriftMb.toFixed(2)}MB`);

    const trimRes = await winhelper.call('trim_memory', {
      keepCaptures: 0,
      clearCaches: true,
      clearFftCache: true,
      releaseCaptureDevices: true,
      compactLoh: true,
      trimWorkingSet: true,
    }, 15000);
    assert.equal(trimRes.ok, true);
    assert.ok(trimRes.clearedCaptures >= 2, 'trim_memory should clear stored captures');
    assert.ok(trimRes.afterManagedBytes < trimRes.beforeManagedBytes, `LOH compaction should reduce managed heap: before=${trimRes.beforeManagedBytes} after=${trimRes.afterManagedBytes}`);

    const statsAfter = await winhelper.call('memory_stats', {}, 5000);
    assert.equal(statsAfter.captureCount, 0);
    assert.equal(statsAfter.captureBytes, 0);
    assert.equal(statsAfter.shmSlotCount, 0);
    assert.equal(statsAfter.dxgiActive, false);
    assert.equal(statsAfter.dibActive, false);
  } finally {
    winhelper.shutdown();
  }
});

test('GAP-107 vision-backend: idle auto-release frees meo-vision-pro without false health degradation and recovers seamlessly', async () => {
  if (process.platform !== 'win32' || !visionBackend.isProAvailable()) return;
  try {
    // 1) Warm up VisionPro & verify status
    const st1 = await visionBackend.getStatus({ mode: 'auto' });
    assert.equal(st1.effective_backend, 'pro');
    assert.equal(st1.tier1.running, true);
    assert.ok(st1.tier1.info?.capabilities?.includes('trim_memory'));

    const ocr1 = await visionBackend.ocrOnnxStatus('', {});
    assert.equal(ocr1.available, true);

    // Register an offline source image with a textured badge at (80, 50, 40x30) so NCC has strong variance
    const badgePixel = (lx, ly) => [
      ((lx * 29 + ly * 17) % 180) + 50,
      ((lx * 13 + ly * 31) % 180) + 50,
      ((lx * 41 + ly * 7) % 180) + 50,
    ];
    const srcPng = makePngBase64(240, 160, (y, buf, rowOff, w) => {
      for (let x = 0; x < w; x++) {
        const i = rowOff + x * 4;
        if (x >= 80 && x < 120 && y >= 50 && y < 80) {
          const [r, g, b] = badgePixel(x - 80, y - 50);
          buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
        } else {
          buf[i] = 30; buf[i + 1] = 40; buf[i + 2] = 50; buf[i + 3] = 255;
        }
      }
    });
    const tplPng = makePngBase64(40, 30, (y, buf, rowOff, w) => {
      for (let x = 0; x < w; x++) {
        const i = rowOff + x * 4;
        const [r, g, b] = badgePixel(x, y);
        buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = 255;
      }
    });
    const regRes = await visionBackend.registerImage({ key: 'mem_lifecycle_src', image: srcPng }, { mode: 'pro' });
    assert.equal(regRes.ok, true);

    // Lossless in-process trim_memory works while running
    const trimPro = await visionBackend.trimProMemory({ clearCaches: false, unloadModels: false });
    assert.equal(trimPro.ok, true);

    // 2) Configure short idle timeout (350ms) and verify meo-vision-pro exits cleanly on idle
    visionBackend.setIdleTimeoutMs(350);
    await new Promise((r) => setTimeout(r, 650));

    assert.equal(visionBackend.isProRunning(), false, 'meo-vision-pro should auto-exit after idle timeout');

    // 3) Status & OCR checks while idle-released must NOT falsely degrade and must NOT respawn meo-vision-pro
    const stIdle = await visionBackend.getStatus({ mode: 'auto' });
    assert.equal(stIdle.effective_backend, 'pro', 'idle-released VisionPro must still report effective_backend="pro"');
    assert.equal(stIdle.tier1.running, false);
    assert.equal(stIdle.tier1.idle_released, true);
    assert.equal(visionBackend.isProRunning(), false, 'getStatus must not wake idle-released meo-vision-pro');

    if (ocr1.ready) {
      const ocrIdle = await visionBackend.ocrOnnxStatus('', {});
      assert.equal(ocrIdle.ready, true);
      assert.equal(ocrIdle.idle_released, true);
      assert.equal(visionBackend.isProRunning(), false, 'ocrOnnxStatus without force must not wake idle-released meo-vision-pro');
    }

    // 4) Next actual vision call seamlessly respawns meo-vision-pro and transparently recovers registered sourceKey
    visionBackend.setIdleTimeoutMs(180_000);
    const matchRes = await visionBackend.matchTemplate({
      sourceKey: 'mem_lifecycle_src',
      image: tplPng,
      threshold: 0.9,
    }, { mode: 'pro' });
    assert.equal(matchRes.found, true, 'matchTemplate after idle respawn must seamlessly recover deferred sourceKey');
    assert.equal(visionBackend.isProRunning(), true);
  } finally {
    visionBackend.setIdleTimeoutMs(180_000);
    visionBackend.shutdownPro();
    winhelper.shutdown();
  }
});

test('GAP-107 runner: healthInfo reports full_power when visionpro is idle-released and trimMemory works cleanly', async () => {
  if (process.platform !== 'win32' || !visionBackend.isProAvailable()) return;
  const tmpDir = path.join(os.tmpdir(), `meo-mem-test-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  let runner = null;
  try {
    const configStore = createConfigStore(tmpDir);
    const storage = createStorage(tmpDir);
    runner = createRunner({ storage, configStore, llm: null, broadcast: () => {} });

    // Prime health once, then trigger immediate idle release
    const h1 = await runner.healthInfo();
    assert.equal(h1.vision.effective_backend, 'pro');
    assert.equal(visionBackend.releaseIdleNow(), true);
    assert.equal(visionBackend.isProRunning(), false);

    // Health check while idle-released must remain full_power (no vision_pro or ocr_fast degradation!) and stay asleep
    const h2 = await runner.healthInfo();
    assert.equal(h2.vision.effective_backend, 'pro');
    assert.equal(h2.vision.pro_running, false);
    assert.equal(h2.vision.pro_idle_released, true);
    assert.equal(h2.readiness.degradations.some((d) => d.area === 'vision_pro'), false);
    if (h1.ocr_detail?.effective_backend === 'onnx') {
      assert.equal(h2.ocr_detail.effective_backend, 'onnx');
      assert.equal(visionBackend.isProRunning(), false, 'healthInfo poll must not wake idle-released meo-vision-pro');
    }

    const tm = await runner.trimMemory();
    assert.equal(tm.ok, true);
    assert.equal(tm.winhelper.ok, true);
    assert.equal(tm.visionpro.skipped, true);
  } finally {
    if (runner) await runner.shutdown().catch(() => {});
    visionBackend.shutdownPro();
    winhelper.shutdown();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-107 static regression guard: native byte budgets, zero hot-path LOH allocs, Mat disposal & ephemeral scan defaults', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

  // 1) WinHelper byte-budgeted caches (never regress to unbounded 64-frame / 8-FFT / 16-source count-only caps)
  const whProg = read('tools/winhelper/Program.cs');
  const maxCapMatch = whProg.match(/MaxCaptureCount\s*=\s*(\d+)/);
  assert.ok(maxCapMatch && Number(maxCapMatch[1]) <= 16, 'winhelper MaxCaptureCount must remain bounded (<= 16)');
  assert.match(whProg, /MaxCaptureBudgetBytes\s*=/, 'winhelper must enforce MaxCaptureBudgetBytes');
  assert.match(whProg, /MaxTemplateBudgetBytes\s*=/, 'winhelper must enforce MaxTemplateBudgetBytes');
  assert.match(whProg, /case\s+"trim_memory"/, 'winhelper must expose trim_memory RPC');
  assert.match(whProg, /case\s+"memory_stats"/, 'winhelper must expose memory_stats RPC');

  const whFft = read('tools/winhelper/VisionFftHsv.cs');
  assert.match(whFft, /MaxSourceFftBudgetBytes\s*=/, 'SourceFftCache must enforce byte budget');

  const whVis = read('tools/winhelper/VisionOps.cs');
  assert.match(whVis, /MaxSourceImageBudgetBytes\s*=/, 'SourceImageCache must enforce byte budget');
  const readPixelBody = whVis.slice(whVis.indexOf('ReadPixel(Dictionary'), whVis.indexOf('GetCapture(Dictionary'));
  assert.doesNotMatch(readPixelBody, /\bToBgra\s*\(/, 'ReadPixel must NOT clone full-screen BGRA via ToBgra');

  // 2) Zero per-frame LOH scratch allocations in WinHelper real-time hot paths
  const whRt = read('tools/winhelper/VisionRealtime.cs');
  const hsvBlobsBody = whRt.slice(whRt.indexOf('HsvBlobsData('), whRt.indexOf('FlashSlotState'));
  assert.match(hsvBlobsBody, /_blobMaskBuf/, 'HsvBlobsData must reuse pooled _blobMaskBuf');
  assert.doesNotMatch(hsvBlobsBody, /new\s+byte\s*\[\s*gw\s*\*\s*gh\s*\]/, 'HsvBlobsData must not allocate new byte[gw * gh] per frame');
  assert.doesNotMatch(hsvBlobsBody, /new\s+int\s*\[\s*gw\s*\*\s*gh\s*\]/, 'HsvBlobsData must not allocate new int[gw * gh] per frame');

  const whTemp = read('tools/winhelper/TemporalCursorOps.cs');
  const roiDiffBody = whTemp.slice(whTemp.indexOf('RoiDiffData('), whTemp.indexOf('GridStatsRpc('));
  assert.match(roiDiffBody, /_roiDiffScratchBuf/, 'RoiDiffData must reuse _roiDiffScratchBuf');
  assert.doesNotMatch(roiDiffBody, /float\[\]\s+cur\s*=\s*new\s+float\[/, 'RoiDiffData must not allocate float[] cur per frame');

  const whNav = read('tools/winhelper/VisionGuideNav.cs');
  assert.match(whNav, /_guideMaskBuf/, 'GuidePathData must reuse _guideMaskBuf');
  assert.doesNotMatch(whNav, /var\s+gMask\s*=\s*new\s+byte\[rw\s*\*\s*rh\]/, 'GuidePathData must not allocate gMask per frame');

  const whHud = read('tools/winhelper/HudOverlay.cs');
  const vpBody = whHud.slice(whHud.indexOf('DetectGameViewport('), whHud.indexOf('SaveOcrCrop('));
  assert.doesNotMatch(vpBody, /new\s+byte\[bytes\]/, 'DetectGameViewport must read scanlines directly without copying full frame');

  const whAudio = read('tools/winhelper/AudioCapture.cs');
  const audioStopBody = whAudio.slice(whAudio.indexOf('AudioStopInternal('), whAudio.indexOf('AudioStopRpc('));
  assert.match(audioStopBody, /_audioRing\s*=\s*null/, 'AudioStopInternal must release _audioRing');

  // 3) VisionPro zero-copy SHM reuse, byte budgets & disposed ROI Mats
  const vpProg = read('tools/visionpro/Program.cs');
  assert.match(vpProg, /MaxSourceBudgetBytes\s*=/, 'VisionPro SourceCache must enforce byte budget');
  assert.match(vpProg, /MaxTemplateBudgetBytes\s*=/, 'VisionPro TemplateCache must enforce byte budget');
  assert.match(vpProg, /_shmReuseBuf/, 'VisionPro DecodeShmMat must reuse _shmReuseBuf');
  assert.doesNotMatch(vpProg, /\.CopyTo\(\s*new\s+Mat\s*\(/, 'VisionPro must dispose ROI sub-Mat via using instead of CopyTo(new Mat(...))');
  assert.match(vpProg, /case\s+"trim_memory"/, 'VisionPro must expose trim_memory RPC');

  // 4) JS side: ephemeral defaults on non-captureId scans & active-run capture window safely bounded
  const sandboxSrc = read('src/engine/sandbox.js');
  assert.match(sandboxSrc, /ephemeral:\s*opts\.ephemeral\s*!==\s*false/, 'meo.scan must default ephemeral to true');
  const execSrc = read('src/engine/executor.js');
  for (const program of [execSrc, read('src/engine/handlers/control.js'), read('src/engine/handlers/vision.js')]) {
    assert.match(program, /scanFrame\(ctx, nativeChecks, \{[^}]*ephemeral:\s*true/, 'watchers, reactor and blueprint scans must release temporary frames');
  }
  assert.match(read('src/engine/scan-utils.js'), /ephemeral:\s*opts\.ephemeral\s*!==\s*false/);
  assert.match(whFft, /ToScanBgra\(bmp, rect\)/, 'temporary bitmap scans must reuse scratch buffers');
  assert.match(whTemp, /MaxRoiDiffSlots/);
  assert.match(whTemp, /MaxRoiDiffBytes/);
  const runnerSrc = read('src/backend/runner.js');
  const runCapMatch = runnerSrc.match(/MAX_RUN_RECENT_CAPTURES\s*=\s*(\d+)/);
  assert.ok(runCapMatch && Number(runCapMatch[1]) >= 8 && Number(runCapMatch[1]) <= 12,
    'MAX_RUN_RECENT_CAPTURES must stay in [8, 12] to prevent premature regionDiff expiry while remaining bounded');
});


test('capture byte budget also holds with only two large hydrated frames', async t => {
  if (process.platform !== 'win32') return t.skip('Windows native capture');
  try {
    const data = makePngBase64(4200, 2048, () => {});
    for (let i = 0; i < 2; i++) {
      const { captureId } = await winhelper.call('import_capture', { data }, 15000);
      await winhelper.call('find_color', { captureId, color: '#000000', region: '0,0,1,1' });
    }
    const stats = await winhelper.call('memory_stats');
    t.diagnostic('Two large frames retained ' + stats.captureBytes + ' bytes in ' + stats.captureCount + ' entries');
    assert.ok(stats.captureBytes <= 128 * 1024 * 1024);
    assert.ok(stats.captureCount > 0);
    assert.equal(stats.captureOrderCount, stats.captureCount);
  } finally { winhelper.shutdown(); }
});

test('FFT source registration invalidates an older frame of the same dimensions', async t => {
  if (process.platform !== 'win32') return t.skip('Windows native FFT');
  const badge = (x,y) => (x * 59 + y * 31 + x * y * 7) % 191 + 33;
  function pixels(width, height, left, top) {
    return makePngBase64(width, height, (y, raw, pos) => {
      for (let x = 0; x < width; x++) {
        const dx = x - left, dy = y - top;
        const value = dx >= 0 && dy >= 0 && dx < 12 && dy < 12 ? badge(dx,dy) : 4;
        const p = pos + 4*x;
        raw[p] = raw[p+1] = raw[p+2] = value;
        raw[p+3] = 255;
      }
    });
  }
  try {
    const sourceKey = 'replacement', image = pixels(12, 12, 0, 0);
    const coords = [];
    for (const left of [15, 81]) {
      await winhelper.call('register_image', { key: sourceKey, image: pixels(128, 80, left, 16) });
      const hit = await winhelper.call('match_template', {
        sourceKey, image, templateKey: 'badge', useFft: true, grayscale: true, threshold: 0.94, scales: [1],
      });
      assert.ok(hit.found);
      coords.push(hit.x);
    }
    assert.deepEqual(coords, [15, 81]);
  } finally { winhelper.shutdown(); }
});

test('Vision Pro temporal caches enforce byte limits and forget reset positions', async t => {
  if (!visionBackend.isProAvailable()) return t.skip('Windows Vision Pro build required');
  try {
    const sourceImage = makePngBase64(1152, 1024, () => {});
    for (let i = 0; i < 12; i++) {
      const slot = 'track-' + Math.min(i, 8);
      const result = await visionBackend.callPro('vertical_motion_probe', { sourceImage, slot, scale: 1, reset: true });
      assert.equal(result.hasPrev, false);
    }
    const read = () => visionBackend.callPro('memory_stats');
    const stats = await read();
    t.diagnostic('Temporal slots ' + stats.probeFrameCount + ', bytes ' + stats.probeFrameBytes);
    assert.ok(stats.probeFrameCount > 0 && stats.probeFrameCount < stats.probePerTypeLimit);
    assert.equal(stats.probeOrderCount, stats.probeFrameCount);
    assert.ok(stats.probeFrameBytes <= stats.probePerTypeByteLimit);
    await visionBackend.trimProMemory({ clearCaches: true });
    const after = await read();
    assert.equal(after.probeFrameCount, 0);
    assert.equal(after.probeFrameBytes, 0);
    assert.equal(after.probeOrderCount, 0);
  } finally { visionBackend.shutdownPro(); winhelper.shutdown(); }
});

test('idle maintenance leaves both stopped native daemons asleep', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cold-trim-'));
  const runner = createRunner({ storage: createStorage(dir), configStore: createConfigStore(dir), registerHotkeys: false });
  try {
    winhelper.shutdown();
    visionBackend.shutdownPro();
    const generation = winhelper.restartCount();
    const result = await runner.trimMemory({ clearCaches: true });
    assert.equal(result.winhelper.skipped, true);
    assert.equal(result.visionpro.skipped, true);
    assert.equal(winhelper.restartCount(), generation);
    assert.equal(winhelper.isRunning(), false);
    assert.equal(visionBackend.isProRunning(), false);
  } finally {
    await runner.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
