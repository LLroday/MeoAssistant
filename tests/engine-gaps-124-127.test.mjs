import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createGridBoard } = require('../src/engine/ui-grid-board');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { StopRun } = require('../src/engine/primitives');
const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas');
const { createToolkit } = require('../src/backend/tools');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { SDK_CATALOG } = require('../src/shared/sdk-registry');

// Minimal pure-JS RGBA PNG encoder so offline capture tests need zero external deps
function encodePng(width, height, rgba) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function fillRect(rgba, imgW, x, y, w, h, r, g, b) {
  for (let py = y; py < y + h; py += 1) {
    for (let px = x; px < x + w; px += 1) {
      const idx = (py * imgW + px) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
}

/* ─────────────────────────── GAP-124 ─────────────────────────── */

test('GAP-124: explore_action uses captureId/otherCaptureId (never captureId1/2) & fails loud on region_diff error', () => {
  const runnerSrc = fs.readFileSync(path.resolve('src/backend/runner.js'), 'utf8');
  assert.doesNotMatch(runnerSrc, /captureId1|captureId2/, 'runner.js must never pass stale captureId1/captureId2 to winhelper.region_diff');
  assert.match(runnerSrc, /region_diff',\s*\{\s*captureId:\s*beforeClickCapId,\s*otherCaptureId:\s*afterCapId/);
  assert.match(runnerSrc, /click_effect 差分计算失败/);

  const serverSrc = fs.readFileSync(path.resolve('src/backend/server.js'), 'utf8');
  assert.doesNotMatch(runnerSrc, /ocrShm\([^)]+,\s*''\s*,/, 'runner.js must call ocrShm with 2 args');
  assert.doesNotMatch(runnerSrc, /ocrFile\([^)]+,\s*''\s*,/, 'runner.js must call ocrFile with 2 args');
  assert.doesNotMatch(serverSrc, /ocrShm\([^)]+,\s*''\s*,/, 'server.js must call ocrShm with 2 args');
  assert.doesNotMatch(serverSrc, /ocrFile\([^)]+,\s*''\s*,/, 'server.js must call ocrFile with 2 args');
});

/* ─────────────────────────── GAP-126 ─────────────────────────── */

test('GAP-126: meo.click fast mode forwards fast/settleMs/hold and skips humanize delay/jitter; default stays intact', async () => {
  const calls = [];
  const host = {
    async findWindow() { return { hwnd: 101, title: 'TestApp', client_x: 100, client_y: 50, client_width: 1920, client_height: 1080 }; },
    async toScreen(hwnd, x, y) { return [100 + x, 50 + y]; },
    async click(sx, sy, button, double, hold, meta) {
      calls.push({ sx, sy, button, double, hold, meta });
      return { ok: true };
    },
    async bgClick(hwnd, x, y, button, double, hold, opts) {
      calls.push({ bg: true, hwnd, x, y, button, double, hold, opts });
      return { ok: true };
    },
  };

  const flow = {
    id: 'flow_fast_click',
    name: 'Fast Click Test',
    mode: 'script',
    target: { window_title: 'TestApp', reference_width: 1920, reference_height: 1080 },
    settings: {
      input_mode: 'foreground',
      humanize: { mode: 'medium', jitterPx: 6, preDelayMinMs: 25, preDelayMaxMs: 40, curveMove: true, curveDurationMs: 120, hoverApproach: true },
    },
    script: `
      await meo.findWindow("TestApp");
      await meo.click(500, 400, { fast: true });
      await meo.click(520, 420, { fast: true, settleMs: 0, hold: 0.008, double: true, doubleGapMs: 18 });
      await meo.click(600, 500, { jitterPx: 0 });
      await meo.click(700, 600, { mode: "background_msg", fast: true, settleMs: 5 });
    `,
    nodes: [],
    edges: [],
  };

  const runtime = new RunRuntime({ runId: 'run_fast_1', flow, settings: { humanize: { mode: 'medium' } }, host });
  const executor = new Executor(runtime, host);
  await executor.runFlow(flow);
  assert.equal(calls.length, 4);

  // 1) fast: true -> zero jitter, settleMs=8, hold=0.015, curve=false, hoverSteps=0
  assert.equal(calls[0].sx, 600);
  assert.equal(calls[0].sy, 450);
  assert.equal(calls[0].hold, 0.015);
  assert.equal(calls[0].meta.fast, true);
  assert.equal(calls[0].meta.settleMs, 8);
  assert.equal(calls[0].meta.curve, false);
  assert.equal(calls[0].meta.hoverSteps, 0);

  // 2) explicit settleMs=0, hold=0.008, doubleGapMs=18
  assert.equal(calls[1].hold, 0.008);
  assert.equal(calls[1].double, true);
  assert.equal(calls[1].meta.settleMs, 0);
  assert.equal(calls[1].meta.doubleGapMs, 18);

  // 3) default non-fast click preserves curve/hover and does not force settleMs/fast
  assert.equal(calls[2].meta.fast, undefined);
  assert.equal(calls[2].meta.settleMs, undefined);
  assert.equal(calls[2].meta.curve, true);

  // 4) background_msg fast click forwards fast + settleMs
  assert.equal(calls[3].bg, true);
  assert.equal(calls[3].opts.fast, true);
  assert.equal(calls[3].opts.settleMs, 5);
});

/* ─────────────────────────── GAP-127 ─────────────────────────── */

test('GAP-127: createGridBoard supports originX/stepX, per-predicate cellSubRegion, and confirmCellClick retry recovery', async () => {
  const capturedChecks = [];
  const clickLog = [];
  let previewState = false;
  let confirmCounter = 0;

  const mockSdk = {
    async scan(checks) {
      capturedChecks.push(checks);
      const results = {};
      for (const chk of checks) {
        if (chk.id === 'preview') {
          results.preview = { ratio: previewState ? 0.35 : 0.01, matched: previewState };
        } else {
          results[chk.id] = { ratio: chk.id.includes('_0_0_') ? 0.8 : 0.02, matched: chk.id.includes('_0_0_') };
        }
      }
      return { results, capture_ms: 2 };
    },
    async click(x, y, opts) {
      clickLog.push({ x, y, opts });
      confirmCounter += 1;
      // Simulate Click 1 dropped -> Click 2 opens preview -> Click 3 confirms & clears preview
      if (confirmCounter === 1) previewState = false;
      else if (confirmCounter === 2) previewState = true;
      else previewState = false;
      return { ok: true };
    },
    async sleep() {},
  };

  const board = createGridBoard(mockSdk, { rows: 3, cols: 3, originX: 100, originY: 200, stepX: 50, stepY: 50 });
  assert.deepEqual(board.cellToScreen(0, 0), { x: 125, y: 225 });
  assert.deepEqual(board.cellToScreen(2, 2), { x: 225, y: 325 });

  // Sub-region variants
  assert.equal(board.cellSubRegion(0, 0, { subRect: { dx: 4, dy: 6, w: 16, h: 14 } }), '104,206,16,14');
  assert.equal(board.cellSubRegion(0, 0, { subRect: [0.1, 0.2, 0.4, 0.4] }), '105,210,20,20');
  assert.equal(board.cellSubRegion(0, 0, { subRect: { offsetX: 0, offsetY: 0, w: 20, h: 20 } }), '115,215,20,20');

  const snap = await board.scanCells({
    badge: { subRect: { dx: 4, dy: 4, w: 16, h: 14 }, hMin: 0, hMax: 360, sMin: 0, vMin: 46, minRatio: 0.3 },
    center: { sampleSize: 30, hMin: 280, hMax: 330, sMin: 28, vMin: 48, minRatio: 0.05 },
  }, { cells: [[0, 0], [1, 1]] });

  assert.equal(snap.cells[0][0].tags.badge.matched, true);
  assert.equal(snap.cells[1][1].tags.badge.matched, false);
  const badgeChk = capturedChecks[0].find((c) => c.id === 'c_0_0_badge');
  const centerChk = capturedChecks[0].find((c) => c.id === 'c_0_0_center');
  assert.equal(badgeChk.region, '104,204,16,14');
  assert.equal(centerChk.region, '110,210,30,30');
  assert.equal(badgeChk.subRect, undefined, 'geometry-only keys must be stripped before native scan');

  // confirmCellClick recovers automatically when Click 1 is dropped and Click 2 opens preview
  const cRes = await board.confirmCellClick({
    row: 1,
    col: 2,
    previewPredicate: { sampleSize: 44, hMin: 80, hMax: 155, sMin: 24, vMin: 48, minRatio: 0.05 },
    previewSettleSec: 0.01,
    confirmSettleSec: 0.01,
  });
  assert.equal(cRes.ok, true);
  assert.equal(cRes.clicks, 3, 'should recover dropped click 1 with extra confirm click');
  assert.equal(cRes.previewSeen, true);
  assert.equal(clickLog[0].opts.fast, true);

  // StopRun must propagate
  await assert.rejects(() => board.confirmCellClick({
    row: 0,
    col: 0,
    verifyDone: async () => { throw new StopRun('stopped'); },
  }), StopRun);
});

/* ─────────────────────────── GAP-125 (Real WinHelper Offline Eval) ─────────────────────────── */

test('GAP-125: evaluate_scan_on_capture evaluates checks & grid sub-region matrix offline via real winhelper', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap125-'));
  const dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const storage = createStorage(dataDir);
  const configStore = { getSettings: () => ({ capture_mode: 'auto', ocr_backend: 'auto' }) };
  const runner = createRunner({ storage, configStore, llm: null, broadcast: () => {} });
  const tools = createToolkit({ storage, runner, configStore, llm: null, broadcast: () => {} });

  try {
    // Draw a synthetic 200x200 2x2 grid (origin 20,20, step 80x80):
    // - Cells (0,0), (0,1), (1,0) have a bright white badge at top-left (+5,+5,16,14)
    // - Cell (1,1) is dark empty (no badge)
    // - Cell (0,1) has a bright magenta center marker
    // - Cell (1,0) has a bright crimson marker
    const W = 200;
    const H = 200;
    const rgba = Buffer.alloc(W * H * 4);
    fillRect(rgba, W, 0, 0, W, H, 30, 26, 24);
    for (const [r, c] of [[0, 0], [0, 1], [1, 0]]) {
      fillRect(rgba, W, 20 + c * 80 + 5, 20 + r * 80 + 5, 16, 14, 230, 225, 220);
    }
    // Magenta marker at cell (0,1) center (140, 60)
    fillRect(rgba, W, 126, 46, 28, 28, 210, 80, 215);
    // Crimson marker at cell (1,0) center (60, 140)
    fillRect(rgba, W, 46, 126, 28, 28, 170, 35, 40);

    const pngPath = path.join(tmpDir, 'synthetic_grid.png');
    fs.writeFileSync(pngPath, encodePng(W, H, rgba));

    // Also test coordinate scaling: pass reference 400x400 mapped onto 200x200 image!
    const res = await tools.runTool('evaluate_scan_on_capture', {
      file_path: pngPath,
      reference_width: 400,
      reference_height: 400,
      checks: [
        { id: 'magenta_box', kind: 'hsv_ratio', region: '250,90,60,60', hsvSpace: 'std', hMin: 280, hMax: 330, sMin: 35, vMin: 50, minRatio: 0.2 },
      ],
      grid: {
        rows: 2,
        cols: 2,
        originX: 40,
        originY: 40,
        stepX: 160,
        stepY: 160,
        predicates: {
          badge: { subRect: { dx: 10, dy: 10, w: 32, h: 28 }, hsvSpace: 'std', hMin: 0, hMax: 360, sMin: 0, sMax: 30, vMin: 70, minRatio: 0.5 },
          magenta: { sampleSize: 80, hsvSpace: 'std', hMin: 280, hMax: 330, sMin: 35, vMin: 50, minRatio: 0.1 },
          crimson: { sampleSize: 80, hsvSpace: 'std', hMin: 342, hMax: 15, sMin: 45, vMin: 25, minRatio: 0.1 },
        },
      },
    });

    assert.equal(res.ok, true, res.error || 'expected ok');
    assert.equal(res.scaled, true);
    assert.equal(res.results.magenta_box.matched, true);
    assert.equal(res.grid_summary.badge.matched_count, 3);
    assert.ok(res.grid_summary.badge.matrix[1][1] < 0.05, 'empty cell (1,1) should have ~0 badge ratio');
    assert.ok(res.grid_summary.badge.matrix[0][0] > 0.8, 'intact cell (0,0) should have >0.8 badge ratio');
    assert.equal(res.grid_summary.magenta.matched_count, 1);
    assert.deepEqual([res.grid_summary.magenta.top[0].r, res.grid_summary.magenta.top[0].c], [0, 1]);
    assert.equal(res.grid_summary.crimson.matched_count, 1);
    assert.deepEqual([res.grid_summary.crimson.top[0].r, res.grid_summary.crimson.top[0].c], [1, 0]);

    // Fail-loud checks
    const badMissing = await tools.runTool('evaluate_scan_on_capture', { file_path: pngPath });
    assert.equal(badMissing.ok, false);
    const badFile = await tools.runTool('evaluate_scan_on_capture', { file_path: path.join(tmpDir, 'nope.png'), checks: [{ id: 'a', kind: 'hsv_ratio', region: '0,0,10,10' }] });
    assert.equal(badFile.ok, false);
  } finally {
    await runner.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ─────────────────────────── Single-Source Exposure Gate ─────────────────────────── */

test('GAP-125/126/127: MCP schemas and SDK registry expose all new capabilities synchronously', () => {
  const byName = new Map(TOOL_SCHEMAS.map((t) => [t.function.name, t.function]));
  assert.ok(byName.has('evaluate_scan_on_capture'));
  assert.ok(byName.get('inspect_screen_region').parameters.properties.capture_name);
  assert.ok(byName.get('inspect_screen_region').parameters.properties.file_path);
  assert.match(byName.get('set_flow_options').parameters.properties.options.description, /choices/);
  assert.match(byName.get('create_script_flow').parameters.properties.options.description, /meo\.opt/);

  const clickSdk = SDK_CATALOG.find((i) => i.name === 'meo.click');
  assert.ok(clickSdk && clickSdk.params[1].type.includes('fast?: boolean'));
  assert.ok(clickSdk.params[1].type.includes('settleMs?: number'));

  const gridSdk = SDK_CATALOG.find((i) => i.name === 'meo.ui.createGridBoard');
  assert.ok(gridSdk && gridSdk.returns.includes('cellSubRegion'));
  assert.ok(gridSdk.returns.includes('confirmCellClick'));
});
