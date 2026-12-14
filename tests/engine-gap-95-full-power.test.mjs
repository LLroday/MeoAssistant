import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRunner } = require('../src/backend/runner.js');
const { ocrShm, shutdown: ocrShutdown } = require('../src/engine/ocr.js');
const visionBackend = require('../src/engine/vision-backend.js');
const winhelper = require('../src/engine/winhelper.js');

after(() => {
  try { ocrShutdown(); } catch { /* ignore */ }
  try { visionBackend.shutdownPro(); } catch { /* ignore */ }
  try { winhelper.shutdown(); } catch { /* ignore */ }
});

test('GAP-95: healthInfo exposes transparent readiness.status & degradations instead of masking fallback as ready:true', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap95-health-'));
  const missingModelDir = path.join(tmpDir, 'missing-models');
  const fakeStorage = { DATA_DIR: tmpDir, FLOWS_DIR: tmpDir, loadFlow: async () => null, listFlows: async () => [] };
  const fakeWinhelper = { call: async (m) => (m === 'ping' ? { ok: true } : { ok: false }), shutdown: () => {} };

  // Case 1: Degraded when ONNX modelDir points to an empty/missing dir and vision_backend is builtin
  const degradedRunner = createRunner({
    storage: fakeStorage,
    winhelper: fakeWinhelper,
    configStore: {
      getSettings: () => ({
        vision_backend: 'builtin',
        ocr_backend: 'auto',
        ocr_model_dir: missingModelDir,
        ocr_model_dir_accurate: missingModelDir,
      }),
    },
  });
  try {
    const h = await degradedRunner.healthInfo();
    assert.ok(h.readiness, 'healthInfo must expose readiness telemetry');
    assert.equal(h.readiness.status, 'degraded');
    assert.equal(h.readiness.match_backend, 'builtin');
    assert.ok(h.readiness.degradations.some((d) => d.area === 'ocr_fast'), 'must report missing fast ONNX OCR degradation');
    assert.ok(h.readiness.degradations.some((d) => d.area === 'vision_pro'), 'must report builtin vision_pro degradation');
  } finally {
    await degradedRunner.shutdown?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GAP-95: zero-copy SHM OCR reads real image directly via VisionPro without temp PNG disk I/O', async (t) => {
  const proExe = path.resolve(process.cwd(), 'dist/visionpro/meo-vision-pro.exe');
  const fastDir = path.resolve(process.cwd(), 'native/ocr-models');
  const sampleImg = path.resolve(process.cwd(), 'data/assets/ref_buildings.png');
  if (!fs.existsSync(proExe) || !fs.existsSync(path.join(fastDir, 'ppocr_keys_v1.txt')) || !fs.existsSync(sampleImg)) {
    return t.skip('Local VisionPro / ONNX model / sample image not present');
  }

  const imp = await winhelper.call('import_capture', { filePath: sampleImg }, 15000);
  assert.equal(imp.ok, true);
  const shm = await winhelper.call('export_capture_shm', { captureId: imp.captureId, region: '', slot: 'gap95_test' }, 10000);
  assert.equal(shm.ok, true);
  assert.ok(shm.shmName);

  const res = await ocrShm(shm.shmName, {
    modelDir: fastDir,
    visionProPath: proExe,
    profile: 'fast',
  });
  assert.equal(res.ok, true);
  assert.equal(res.backend, 'onnx');
  assert.equal(res.shmUsed, true);
  assert.equal(res.actual_profile, 'fast');
  assert.ok(Array.isArray(res.lines) && res.lines.length >= 10, `expected >=10 lines, got ${res.lines?.length}`);
  assert.ok(res.lines.some((l) => l.text.includes('建筑管理')), 'must accurately recognize Chinese UI text via SHM');
});
