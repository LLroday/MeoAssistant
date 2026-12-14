import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper.js');
const visionBackend = require('../src/engine/vision-backend.js');
const { ocrFile, extractRatio, shutdown: ocrShutdown } = require('../src/engine/ocr.js');

/**
 * GAP-99 real-frame ground-truth gate for the offline-calibrated UI regions.
 *
 * Verifies the calibrated `日常委托` / `日常活跃` UI geometry against the REAL 1920x1080 audit
 * screenshots (stored downscaled to 1200x675, so every 1920-space region is scaled by 0.625)
 * through the REAL engine OCR pipeline (winhelper import_capture + save_ocr_crop + ONNX OCR).
 *
 * Skips automatically when the local audit fixtures / native helper / ONNX models are absent.
 */

// The accurate-profile ONNX OCR runs inside the VisionPro sidecar: without an explicit teardown
// the spawned child keeps the `node --test` process alive forever and the runner looks hung.
after(() => {
  try { ocrShutdown(); } catch { /* ignore */ }
  try { visionBackend.shutdownPro(); } catch { /* ignore */ }
  try { winhelper.shutdown(); } catch { /* ignore */ }
});

const root = process.cwd();
const AUDIT_DIR = path.resolve(root, 'data/captures/ui_audit');
const STAMINA_SHOT = path.join(AUDIT_DIR, '04_star_association.jpg');
const ACTIVE_SHOT = path.join(AUDIT_DIR, '17_f5_bitblt.jpg');
const HAS_FIXTURES = fs.existsSync(STAMINA_SHOT)
  && fs.existsSync(ACTIVE_SHOT)
  && fs.existsSync(path.resolve(root, 'native/winhelper.exe'))
  && fs.existsSync(path.resolve(root, 'native/ocr-models'));

const SCRATCH_DOWNSCALE = 1200 / 1920; // audit screenshots are stored at 1200x675

function scaleRegion(region1920) {
  const [x, y, w, h] = String(region1920).split(',').map(Number);
  return `${Math.round(x * SCRATCH_DOWNSCALE)},${Math.round(y * SCRATCH_DOWNSCALE)},${Math.round(w * SCRATCH_DOWNSCALE)},${Math.round(h * SCRATCH_DOWNSCALE)}`;
}

async function ocrRegion(file, region1920, opts = {}) {
  const buf = fs.readFileSync(file);
  const imp = await winhelper.call('import_capture', { data: buf.toString('base64') }, 15000);
  assert.ok(imp?.captureId, 'import_capture must return a captureId');
  const region = region1920 ? scaleRegion(region1920) : '';
  const crop = await winhelper.call('save_ocr_crop', { captureId: imp.captureId, region, scale: opts.scale || 2 }, 15000);
  const ocr = await ocrFile(crop.path, {
    offsetX: crop.offsetX,
    offsetY: crop.offsetY,
    scale: crop.scale,
    pad: crop.pad,
    keepFile: false,
    profile: opts.profile || 'accurate',
  });
  return {
    width: imp.width,
    height: imp.height,
    ok: Boolean(ocr.ok),
    error: ocr.error || '',
    lines: ocr.lines || [],
    text: (ocr.lines || []).map((l) => l.text).join(' | '),
    actualProfile: ocr.actual_profile || ocr.backend || '',
  };
}

test('GAP-99 offline geometry: 日常委托 stamina 16/300 + title/panel anchors OCR exactly on 04_star_association.jpg', { skip: !HAS_FIXTURES && 'audit fixtures / winhelper / ONNX models not present' }, async () => {
  const stamina = await ocrRegion(STAMINA_SHOT, '1660,15,175,55');
  assert.equal(stamina.ok, true, `OCR failed: ${stamina.error}`);
  assert.equal(stamina.width, 1200, 'audit screenshot must be the stored 1200x675 downscale of 1920x1080');
  const ratio = extractRatio(stamina.lines, { expectedTotal: 300, denomTolerance: 2 });
  assert.equal(ratio.found, true, `stamina ratio not parsed from "${stamina.text}"`);
  assert.equal(ratio.current, 16, `expected stamina 16, got ${ratio.current} from "${stamina.text}"`);
  assert.equal(ratio.total, 300, `expected stamina cap 300, got ${ratio.total} from "${stamina.text}"`);

  // Screen title anchor used by the navigator classifier
  const title = await ocrRegion(STAMINA_SHOT, '20,10,360,90');
  assert.match(title.text, /日常委托/, `title anchor must read 日常委托, got "${title.text}"`);

  // Right-hand dungeon detail panel: cost line + both challenge buttons
  const panel = await ocrRegion(STAMINA_SHOT, '1180,480,660,340');
  assert.match(panel.text, /领取奖励需要消耗\s*30/, `cost line anchor must read 领取奖励需要消耗 30, got "${panel.text}"`);
  assert.match(panel.text, /单人挑战/, `solo challenge button anchor missing, got "${panel.text}"`);
  assert.match(panel.text, /多人挑战/, `co-op challenge button anchor missing, got "${panel.text}"`);
});

test('GAP-99 offline geometry: 日常活跃 日活跃度 100/100 OCR parses exactly on 17_f5_bitblt.jpg', { skip: !HAS_FIXTURES && 'audit fixtures / winhelper / ONNX models not present' }, async () => {
  const active = await ocrRegion(ACTIVE_SHOT, '345,955,200,80');
  assert.equal(active.ok, true, `OCR failed: ${active.error}`);
  const ratio = extractRatio(active.lines, { expectedTotal: 100, denomTolerance: 2 });
  assert.equal(ratio.found, true, `daily activity ratio not parsed from "${active.text}"`);
  assert.equal(ratio.current, 100, `expected 日活跃度 100, got ${ratio.current} from "${active.text}"`);
  assert.equal(ratio.total, 100, `expected 日活跃度 cap 100, got ${ratio.total} from "${active.text}"`);

  // Page anchor: the 日常活跃 / 周常活跃 tab pair at the top of the panel
  const tabs = await ocrRegion(ACTIVE_SHOT, '700,10,700,80');
  assert.match(tabs.text, /日常活跃/, `page anchor must read 日常活跃, got "${tabs.text}"`);
});
