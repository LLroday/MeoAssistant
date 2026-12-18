import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow } = require('../src/shared/flow');
const { Executor, RunRuntime } = require('../src/engine/executor');

function makeTestHost(overrides = {}) {
  const fakeWin = { hwnd: 54321, title: 'UniversalApp', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-univ-'));
  const userDataDir = path.join(tmpData, 'user-data');
  fs.mkdirSync(userDataDir, { recursive: true });
  return {
    tmpData,
    host: {
      emit() {},
      dataDir: tmpData,
      async findWindow() { return fakeWin; },
      async windowInfo() { return fakeWin; },
      async captureClient() { return { captureId: 1, width: 1920, height: 1080 }; },
      async captureFull() { return { captureId: 1, width: 1920, height: 1080 }; },
      async readAsset(name) { return { name, mtime: 1, base64: 'AA==' }; },
      readDataFile(relPath) {
        const full = path.join(userDataDir, relPath);
        if (!fs.existsSync(full)) return null;
        return fs.readFileSync(full, 'utf8');
      },
      writeDataFile(relPath, content) {
        const full = path.join(userDataDir, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const textVal = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
        fs.writeFileSync(full, textVal, 'utf8');
        return { ok: true, path: relPath, bytes: Buffer.byteLength(textVal, 'utf8') };
      },
      ...overrides,
    },
  };
}

test('GAP-05 meo.checkpoint persists completed stages, metadata, and resumes cleanly across runs', async () => {
  const { host } = makeTestHost();
  const flow1 = newFlow({
    name: 'Checkpoint Write',
    mode: 'script',
    window_title: 'UniversalApp',
    script: `
      const cp = meo.checkpoint('dungeon_batch');
      meo.setVar('before', cp.isDone('stage_1'));
      cp.markDone('stage_1', { loot: 3 });
      cp.set('lastBoss', 'dragon');
      meo.setVar('summary1', cp.summary());
    `,
  });
  const rt1 = new RunRuntime({ runId: 'cp_1', flow: flow1, settings: {}, dryRun: false, host });
  const r1 = await new Executor(rt1, host).runTop(flow1);
  assert.equal(r1.status, 'success');
  assert.equal(rt1.variables.before, false);
  assert.equal(rt1.variables.summary1.doneCount, 1);

  const flow2 = newFlow({
    name: 'Checkpoint Resume',
    mode: 'script',
    window_title: 'UniversalApp',
    script: `
      const cp = meo.checkpoint('dungeon_batch');
      meo.setVar('resumed', cp.isDone('stage_1'));
      meo.setVar('boss', cp.get('lastBoss'));
      cp.reset();
      meo.setVar('afterReset', cp.isDone('stage_1'));
    `,
  });
  const rt2 = new RunRuntime({ runId: 'cp_2', flow: flow2, settings: {}, dryRun: false, host });
  const r2 = await new Executor(rt2, host).runTop(flow2);
  assert.equal(r2.status, 'success');
  assert.equal(rt2.variables.resumed, true);
  assert.equal(rt2.variables.boss, 'dragon');
  assert.equal(rt2.variables.afterReset, false);
});

test('GAP-04 meo.nav.projectTarget & createSpatialDeduplicator project screen targets and deduplicate by region/radius', async () => {
  const { host } = makeTestHost();
  const flow = newFlow({
    name: 'Spatial Projection & Dedup',
    mode: 'script',
    window_title: 'UniversalApp',
    script: `
      // Facing North (0 deg), target centered on screen at 50m (0.5 m/px -> 100px North => y - 100)
      const p1 = meo.nav.projectTarget({ playerX: 1000, playerY: 1000, headingDeg: 0, screenX: 960, screenWidth: 1920, fovDeg: 80, distanceMeters: 50, metersPerPixel: 0.5 });
      // Facing East (90 deg), centered at 25m (0.5 m/px -> 50px East => x + 50)
      const p2 = meo.nav.projectTarget({ playerX: 1000, playerY: 1000, headingDeg: 90, screenX: 960, screenWidth: 1920, fovDeg: 80, distanceMeters: 25, metersPerPixel: 0.5 });

      const dedup = meo.nav.createSpatialDeduplicator({ minRadiusPx: 60 });
      const a1 = dedup.add({ region: 'sector_a', x: p1.x, y: p1.y });
      const a2 = dedup.add({ region: 'sector_a', x: p1.x + 20, y: p1.y + 10 }); // duplicate within 60px
      const a3 = dedup.add({ region: 'sector_b', x: p1.x + 20, y: p1.y + 10 }); // different region -> accepted
      meo.setVar('out', { p1, p2, a1: a1.added, a2Dup: a2.duplicate, a3: a3.added, size: dedup.size });
    `,
  });
  const rt = new RunRuntime({ runId: 'sp_1', flow, settings: {}, dryRun: false, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.out.p1.x, 1000);
  assert.equal(rt.variables.out.p1.y, 900);
  assert.equal(rt.variables.out.p2.x, 1050);
  assert.equal(rt.variables.out.p2.y, 1000);
  assert.equal(rt.variables.out.a1, true);
  assert.equal(rt.variables.out.a2Dup, true);
  assert.equal(rt.variables.out.a3, true);
  assert.equal(rt.variables.out.size, 2);
});

test('GAP-03 meo.vision.readNumber supports scale, auto-preprocess fallback, range bounds, and defaultValue', async () => {
  let ocrCalls = 0;
  const { host } = makeTestHost({
    async ocrCapture(_capId, _reg, _scale, _pad, _lang, ppOpts) {
      ocrCalls += 1;
      // First pass (raw) returns empty; second pass (invert_contrast) reads "909"
      if (!ppOpts) return { ok: true, lines: [] };
      return { ok: true, lines: [{ text: '909', x: 10, y: 10 }] };
    },
  });
  const flow = newFlow({
    name: 'ReadNumber Enhanced',
    mode: 'script',
    window_title: 'UniversalApp',
    script: `
      const spd = await meo.vision.readNumber('1080,760,160,70', { scale: 3, preprocess: 'auto', min: 0, max: 3000, defaultValue: -1 });
      const oob = await meo.vision.readNumber('1080,760,160,70', { scale: 3, preprocess: 'auto', min: 0, max: 500, defaultValue: 0 });
      meo.setVar('spd', spd);
      meo.setVar('oob', oob);
    `,
  });
  const rt = new RunRuntime({ runId: 'rn_1', flow, settings: {}, dryRun: false, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.spd, 909);
  assert.equal(rt.variables.oob, 0);
  assert.ok(ocrCalls >= 2, 'auto preprocess must retry invert_contrast when raw OCR is empty');
});

test('GAP-02 meo.vision.findIconVerified enforces multi-channel colorGates + optional OCR check & rejects false positives', async () => {
  let blobMode = 'pass';
  const { host } = makeTestHost({
    async matchTemplate() {
      return { found: true, score: 0.76, x: 800, y: 400, width: 40, height: 40 };
    },
    async hsvBlobAnalyze(params) {
      if (blobMode === 'fail_gate') return { ok: true, matchedPixels: 2, blobs: [] };
      // Area of 40x40 = 1600 -> 240 pixels = 15%
      return { ok: true, matchedPixels: params.hMin > 100 ? 240 : 120, blobs: [] };
    },
    async ocrCapture() {
      return { ok: true, lines: [{ text: '42m', x: 800, y: 430 }] };
    },
  });

  const flow = newFlow({
    name: 'Verified Icon Match',
    mode: 'script',
    window_title: 'UniversalApp',
    script: `
      const okHit = await meo.vision.findIconVerified('rare_badge.png', {
        threshold: 0.65,
        gatePadX: 0,
        gatePadY: 0,
        colorGates: [
          { name: 'primary', hMin: 110, hMax: 155, sMin: 70, vMin: 120, minRatio: 0.08 },
          { name: 'accent', hMin: 10, hMax: 35, sMin: 100, vMin: 140, minRatio: 0.03 },
        ],
        ocrCheck: { regex: /\\d+m/i, requireMatch: true },
      });
      meo.setVar('okHit', okHit);
    `,
  });
  const rt1 = new RunRuntime({ runId: 'fv_1', flow, settings: {}, dryRun: false, host });
  const r1 = await new Executor(rt1, host).runTop(flow);
  assert.equal(r1.status, 'success');
  assert.equal(rt1.variables.okHit.found, true);
  assert.equal(rt1.variables.okHit.ocrMatch, '42m');
  assert.equal(rt1.variables.okHit.gates.primary.passed, true);

  blobMode = 'fail_gate';
  const rt2 = new RunRuntime({ runId: 'fv_2', flow, settings: {}, dryRun: false, host });
  const r2 = await new Executor(rt2, host).runTop(flow);
  assert.equal(r2.status, 'success');
  assert.equal(rt2.variables.okHit.found, false);
  assert.match(rt2.variables.okHit.reason, /color_gate_failed/);
});

test('GAP-02 findIconVerified: multi-candidate skips false #1 hit, proposeByHsv + multi-preprocess OCR finds real target', async () => {
  const ocrPreprocesses = [];
  const { host } = makeTestHost({
    async matchTemplate() {
      return {
        found: true,
        score: 0.77,
        x: 200, y: 200, centerX: 220, centerY: 220, width: 40, height: 40,
        all: [
          { score: 0.77, x: 200, y: 200, centerX: 220, centerY: 220, width: 40, height: 40 },
          { score: 0.66, x: 1480, y: 520, centerX: 1500, centerY: 540, width: 40, height: 40 },
        ],
      };
    },
    async hsvBlobAnalyze(params) {
      // Wide proposal scan returns a distractor blob and the real compact icon blob
      if (params.hMin === 108) {
        return {
          ok: true,
          matchedPixels: 400,
          blobs: [
            { x: 600, y: 300, area: 260, bbox: { x: 580, y: 290, width: 40, height: 24 } },
            { x: 1500, y: 540, area: 240, bbox: { x: 1488, y: 528, width: 24, height: 26 } },
          ],
        };
      }
      // Color gate: only x > 1000 passes warm-accent gate
      const rx = Number(String(params.region || '0').split(',')[0] || 0);
      return { ok: true, matchedPixels: rx > 1000 ? 180 : 0, blobs: [] };
    },
    async ocrCapture(_capId, _region, _scale, _pad, _lang, ppOpts) {
      const pp = (ppOpts && typeof ppOpts === 'object' ? ppOpts.preprocess : ppOpts) || 'none';
      ocrPreprocesses.push(pp);
      // Only invert_contrast reads the distance suffix 'm' cleanly on white-on-grass
      if (pp === 'invert_contrast') {
        return { ok: true, lines: [{ text: '46m', x: 1500, y: 580 }] };
      }
      return { ok: true, lines: [{ text: '45', x: 1500, y: 580 }] };
    },
  });

  const flow = newFlow({
    name: 'Multi-Cand + HSV Proposal Verified Icon',
    mode: 'script',
    window_title: 'UniversalApp',
    script: `
      const multiHit = await meo.vision.findIconVerified('rare_badge.png', {
        threshold: 0.62,
        maxResults: 6,
        gatePadX: 0,
        gatePadY: 0,
        colorGates: [{ name: 'warm', hMin: 8, hMax: 38, sMin: 85, vMin: 145, minRatio: 0.03 }],
        ocrCheck: { regex: /(\\d{1,3})\\s*m/i, preprocess: ['auto', 'invert_contrast'], requireMatch: true, strongBypass: false },
      });
      const propHit = await meo.vision.findIconVerified('', {
        region: '192,65,1536,864',
        proposeByHsv: { hMin: 108, hMax: 162, sMin: 55, vMin: 135, minArea: 100, maxWidth: 64, maxHeight: 68 },
        colorGates: [{ name: 'warm', hMin: 8, hMax: 38, sMin: 85, vMin: 145, minRatio: 0.03 }],
        ocrCheck: { regex: /(\\d{1,3})\\s*m/i, preprocess: ['invert_contrast', 'auto'], requireMatch: true, strongBypass: false },
      });
      meo.setVar('multiHit', multiHit);
      meo.setVar('propHit', propHit);
    `,
  });
  const rt = new RunRuntime({ runId: 'fv_multi', flow, settings: {}, dryRun: false, host });
  const r = await new Executor(rt, host).runTop(flow);
  assert.equal(r.status, 'success');
  assert.equal(rt.variables.multiHit.found, true);
  assert.equal(rt.variables.multiHit.centerX, 1500);
  assert.equal(rt.variables.multiHit.ocrMatch, '46m');
  assert.equal(rt.variables.propHit.found, true);
  assert.equal(rt.variables.propHit.centerX, 1500);
  assert.equal(rt.variables.propHit.ocrMatch, '46m');
  assert.ok(ocrPreprocesses.includes('invert_contrast'));
});

test('GAP-01 meo.ui.panAndFind pans using safe-zone drags until findTarget succeeds', async () => {
  const drags = [];
  const { host } = makeTestHost({
    async drag(x1, y1, x2, y2) {
      drags.push({ x1, y1, x2, y2 });
      return { ok: true };
    },
    async findEmptyRegion(params) {
      return { ok: true, best: { x: 400, y: 300, endX: 400 + (params.dragDx || 0), endY: 300 + (params.dragDy || 0) } };
    },
  });
  const flow = newFlow({
    name: 'Canvas Pan And Find',
    mode: 'script',
    window_title: 'UniversalApp',
    script: `
      const res = await meo.ui.panAndFind({
        maxSteps: 5,
        stepX: 280,
        stepY: 200,
        settleSec: 0.05,
        dragDurationSec: 0.08,
        findTarget: async ({ step }) => (step >= 2 ? { found: true, x: 910, y: 520, label: 'Target Node' } : { found: false }),
      });
      meo.setVar('res', res);
    `,
  });
  const rt = new RunRuntime({ runId: 'pf_1', flow, settings: {}, dryRun: false, host });
  rt.sleep = async () => {};
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.res.found, true);
  assert.equal(rt.variables.res.steps, 2);
  assert.equal(rt.variables.res.target.label, 'Target Node');
  assert.equal(drags.length, 2);
  assert.ok(drags[0].x1 > 0 && drags[0].x2 - drags[0].x1 === 280, `expected horizontal +280 pan drag, got ${JSON.stringify(drags[0])}`);
  assert.ok(drags[1].y2 - drags[1].y1 === 200, `expected vertical +200 spiral pan drag, got ${JSON.stringify(drags[1])}`);
});
