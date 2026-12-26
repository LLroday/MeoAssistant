import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { makeOcrFixture } from '../scripts/lib/ocr-fixture.mjs';

const require = createRequire(import.meta.url);
const vision = require('../src/engine/vision-backend');
const wh = require('../src/engine/winhelper');
const ocr = require('../src/engine/ocr');
const { readCaptureOcr } = require('../src/engine/capture-ocr');
const { describeReadiness } = require('../src/engine/readiness');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const modelDir = path.resolve('native/ocr-models');
const available = process.platform === 'win32' && vision.isProAvailable() && fs.existsSync(path.join(modelDir, 'ppocr_keys_v1.txt'));

async function withRunner(t, fn) {
  if (!available) return t.skip('Requires bundled native OCR');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cold-ocr-'));
  const settings = {};
  const r = createRunner({ storage: createStorage(dir), configStore: { getSettings: () => settings } });
  try { await fn({ r, dir, settings }); }
  finally {
    await r.shutdown();
    wh.shutdown();
    vision.shutdownPro();
    vision.setIdleTimeoutMs(180000);
    wh.setIdleTrimMs(60000);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('probe failures, missing SHM leases and explicit compatibility capture cannot report full power', () => {
  const settings = { capture_mode: 'print_window' };
  const status = { tier0: { ok: true }, effective_backend: 'pro', tier1: { info: { capabilities: ['shm_ocr'] } } };
  const { readiness: h } = describeReadiness({ settings, status, ocr: { error: 'failed probe' } });
  assert.equal(h.status, 'degraded');
  for (const name of ['shm', 'ocr_probe', 'capture']) assert.ok(h.degradations.some(d => d.area === name));
  assert.equal(h.ocr_shm_enabled, false);
});

test('cold starts find the same models and concurrent OCR reads its own lines and physical offsets', async t => {
  await withRunner(t, async ({ r, dir, settings }) => {
    const filePath = makeOcrFixture(dir);
    const { captureId } = await wh.call('import_capture', { filePath });
    try {
      for (const layout of ['dist', 'native']) {
        vision.shutdownPro();
        settings.vision_pro_path = path.resolve(layout, 'visionpro/meo-vision-pro.exe');
        assert.equal(vision.resolveProExePath(settings.vision_pro_path), settings.vision_pro_path);
        const h = await r.healthInfo();
        assert.equal(h.readiness.status, 'full_power', JSON.stringify(h.readiness.degradations));
        assert.equal(h.ocr_detail.onnx.modelDir, modelDir);
        assert.equal(h.readiness.ocr_shm_enabled, true);
        const both = await readCaptureOcr(settings, captureId);
        assert.ok(both.shmUsed);
        assert.ok(both.lines.some(l => l.text.includes('12345')));
        assert.ok(both.lines.some(l => l.text.includes('67890')));
        for (let n = 0; n < 4; n++) {
          const regions = ['0,0,480,84', '0,84,480,84'];
          if (n % 2) regions.reverse();
          const lines = await Promise.all(regions.map(region => readCaptureOcr(settings, captureId, region, { scale: 1, pad: 0 })));
          for (const [i, res] of lines.entries()) {
            const second = regions[i].startsWith('0,84');
            assert.ok(res.shmUsed);
            assert.equal(res.lines.length, 1);
            assert.ok(res.lines[0].text.includes(second ? '67890' : '12345'));
            assert.equal(res.lines[0].y >= 84, second, JSON.stringify(res.lines[0]));
          }
        }
        assert.equal((await wh.call('memory_stats')).shmActiveLeases, 0);
      }
    } finally { await wh.call('release_capture', { captureId }); }
  });
});

test('detector removal invalidates cached readiness immediately while explicit single-line remains usable', async t => {
  await withRunner(t, async ({ r, dir, settings }) => {
    settings.ocr_model_dir = dir;
    const detector = path.join(dir, 'det.onnx');
    fs.copyFileSync(path.join(modelDir, 'ch_PP-OCRv4_rec_infer.onnx'), path.join(dir, 'rec.onnx'));
    fs.copyFileSync(path.join(modelDir, 'ppocr_keys_v1.txt'), path.join(dir, 'keys.txt'));
    fs.copyFileSync(path.join(modelDir, 'ch_PP-OCRv4_det_infer.onnx'), detector);
    const file = makeOcrFixture(dir);
    assert.equal((await r.healthInfo()).readiness.status, 'full_power');
    fs.unlinkSync(detector);
    const h = await r.healthInfo();
    assert.equal(h.readiness.status, 'degraded');
    assert.equal(h.ocr_detail.profiles.fast.ready, false);
    assert.equal(h.ocr_detail.profiles.fast.singleLineReady, true);
    assert.ok(h.readiness.degradations.some(d => d.area === 'ocr_fast' && /det\.onnx/.test(d.reason)));
    assert.equal((await ocr.ocrFile(file, { modelDir: dir, backend: 'onnx' })).ok, false);
    assert.equal((await ocr.ocrFile(file, { modelDir: dir, backend: 'onnx', singleLine: true })).ok, true);
    assert.equal(vision.releaseIdleNow(), true);
    assert.equal((await r.healthInfo()).readiness.status, 'degraded');
    assert.equal(vision.isProRunning(), false);
    fs.copyFileSync(path.join(modelDir, 'ch_PP-OCRv4_det_infer.onnx'), detector);
    assert.equal((await r.healthInfo()).readiness.status, 'full_power');
  });
});

test('passive status RPCs cannot delay helper trim or Pro release, inference wakes Pro', async t => {
  await withRunner(t, async ({ r, dir }) => {
    const filePath = makeOcrFixture(dir);
    await r.healthInfo();
    await wh.call('import_capture', { filePath });
    wh.setIdleTrimMs(250);
    vision.setIdleTimeoutMs(550);
    for (let i = 0; i < 12; i++) {
      if (vision.isProRunning()) await vision.callPro('memory_stats');
      await r.healthInfo();
      await delay(75);
    }
    assert.equal((await wh.call('memory_stats')).captureCount, 0);
    assert.equal(vision.isProRunning(), false);
    assert.equal((await r.healthInfo()).readiness.status, 'full_power');
    assert.equal(vision.isProRunning(), false);
    assert.equal((await ocr.ocrFile(filePath, { backend: 'onnx' })).ok, true);
    assert.equal(vision.isProRunning(), true);
  });
});
