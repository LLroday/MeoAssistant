import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  computeCoordScale,
  toPhysicalPoint,
  toLogicalPoint,
  toPhysicalRegion,
  toPhysicalPointsSpec,
  scaleAreaThreshold,
  adaptScalesParam,
  toLogicalOcrLines,
  toLogicalBoxResult,
} = require('../src/engine/coord-space');
const { RunRuntime, Executor } = require('../src/engine/executor');
const { newFlow, addNode, addEdge } = require('../src/shared/flow');

test('GAP-29 coord-space math: bidirectional 1812x1017 <-> 1124x631 transforms', () => {
  const sc = computeCoordScale({ refW: 1812, refH: 1017 }, { width: 1124, height: 631 });
  assert.equal(sc.active, true);
  assert.ok(Math.abs(sc.sx - 1124 / 1812) < 1e-6);
  assert.ok(Math.abs(sc.sy - 631 / 1017) < 1e-6);

  // Logical -> Physical point & clamp
  const p = toPhysicalPoint(906, 508, sc);
  assert.equal(p.x, 562);
  assert.equal(p.y, 315);
  const clamped = toPhysicalPoint(1900, 1050, sc);
  assert.equal(clamped.x, 1123);
  assert.equal(clamped.y, 630);

  // Physical -> Logical round-trip
  const back = toLogicalPoint(p.x, p.y, sc);
  assert.ok(Math.abs(back.x - 906) <= 2);
  assert.ok(Math.abs(back.y - 508) <= 2);

  // Region scaling
  const physReg = toPhysicalRegion('1080,92,110,45', sc);
  const [rx, ry, rw, rh] = physReg.split(',').map(Number);
  assert.equal(rx, Math.floor(1080 * sc.sx));
  assert.equal(ry, Math.floor(92 * sc.sy));
  assert.equal(rw, Math.ceil(110 * sc.sx));
  assert.equal(rh, Math.ceil(45 * sc.sy));

  // check_pixels string & array scaling
  const physPtsStr = toPhysicalPointsSpec('906,508,#ffbe00,25;1080,92,#ffffff,20', sc);
  assert.equal(physPtsStr, `${p.x},${p.y},#ffbe00,25;670,57,#ffffff,20`);
  const physPtsArr = toPhysicalPointsSpec([{ x: 906, y: 508, color: '#ffbe00', tolerance: 25 }], sc);
  assert.equal(physPtsArr[0].x, p.x);
  assert.equal(physPtsArr[0].y, p.y);

  // Adaptive template scales
  const adapted = adaptScalesParam('1.0', sc);
  assert.ok(adapted.split(',').length === 3);
  assert.ok(Math.abs(Number(adapted.split(',')[0]) - (sc.sx + sc.sy) / 2) < 0.002);
  // Explicit multi-scale list is preserved
  assert.equal(adaptScalesParam('0.5,0.8,1.0', sc), '0.5,0.8,1.0');

  // Area threshold scaling
  assert.equal(scaleAreaThreshold(10, sc, 1), Math.max(1, Math.round(10 * sc.sx * sc.sy)));

  // OCR lines & template box inverse mapping
  const lines = toLogicalOcrLines([{ text: 'Play', x: 562, y: 315, left: 530, top: 300, width: 64, height: 30 }], sc);
  assert.ok(Math.abs(lines[0].x - 906) <= 2);
  assert.ok(Math.abs(lines[0].y - 508) <= 2);
  const boxRes = toLogicalBoxResult({ found: true, x: 530, y: 300, centerX: 562, centerY: 315, width: 64, height: 30 }, sc);
  assert.ok(Math.abs(boxRes.centerX - 906) <= 2);
  assert.ok(Math.abs(boxRes.centerY - 508) <= 2);
});

test('GAP-29 coord-space is identity no-op when unset or already matching reference size', () => {
  const scNone = computeCoordScale(null, { width: 1280, height: 720 });
  assert.equal(scNone.active, false);
  assert.deepEqual(toPhysicalPoint(800, 450, scNone), { x: 800, y: 450 });
  assert.equal(toPhysicalRegion('100,200,300,400', scNone), '100,200,300,400');

  const scSame = computeCoordScale({ refW: 1812, refH: 1017 }, { width: 1812, height: 1017 });
  assert.equal(scSame.active, false);
  assert.equal(adaptScalesParam('1.0', scSame), '1.0');
});

test('GAP-29 end-to-end Executor: clamped resize activates bidirectional virtual coordinate space across nodes & subflows', async () => {
  const calls = {
    clicks: [],
    ocrs: [],
    checkPixels: [],
    matchTemplates: [],
  };

  let curWin = {
    hwnd: 9001,
    title: 'Demo App',
    x: 0,
    y: 0,
    width: 1280,
    height: 700,
    client_x: 8,
    client_y: 31,
    client_width: 1264,
    client_height: 661,
  };

  const subFlow = newFlow({ name: 'Sub Clicker', window_title: '' });
  const sStart = subFlow.nodes[0];
  const sClick = addNode(subFlow, 'input.click', 200, 200, '子流点击固定逻辑坐标', { x: 906, y: 508, jitterPx: 0 });
  addEdge(subFlow, sStart.id, 'out', sClick.id, 'in');

  const mainFlow = newFlow({ name: 'Main Cross-Res Flow', window_title: 'Demo App' });
  const mStart = mainFlow.nodes[0];
  const nResize = addNode(mainFlow, 'window.resize', 200, 200, '调整窗口为 1812x1017', {
    title: 'Demo App',
    clientWidth: 1812,
    clientHeight: 1017,
  });
  const nWaitText = addNode(mainFlow, 'vision.wait_text', 400, 200, '找字并返回逻辑坐标', {
    query: '开始游戏',
    region: '1000,100,200,80',
    timeout: 2,
    interval: 0.1,
  });
  const nClickFound = addNode(mainFlow, 'input.click', 600, 200, '点击找到的文字', { jitterPx: 0 });
  const nPixels = addNode(mainFlow, 'vision.check_pixels', 600, 360, '检查逻辑像素点', {
    points: '906,508,#ffbe00,20',
  });
  const nSub = addNode(mainFlow, 'control.subflow', 800, 200, '调用继承坐标系的子流', {
    flowId: subFlow.id,
  });
  const nScript = addNode(mainFlow, 'code.script', 1000, 200, '脚本读数并检查坐标空间', {
    code: `
      const sp = meo.window.getCoordSpace();
      const val = await meo.readNumber('1080,92,110,45', { scale: 2 });
      const px = await meo.checkPixels('906,508,#ffbe00,20');
      meo.setVar('coord_active', sp.active);
      meo.setVar('coin_val', val);
      meo.setVar('px_ok', px.matched);
      return { port: 'then' };
    `,
  });
  addEdge(mainFlow, mStart.id, 'out', nResize.id, 'in');
  addEdge(mainFlow, nResize.id, 'then', nWaitText.id, 'in');
  addEdge(mainFlow, nWaitText.id, 'found', nClickFound.id, 'in');
  addEdge(mainFlow, nWaitText.id, 'x', nClickFound.id, 'x');
  addEdge(mainFlow, nWaitText.id, 'y', nClickFound.id, 'y');
  addEdge(mainFlow, nClickFound.id, 'then', nSub.id, 'in');
  addEdge(mainFlow, nSub.id, 'success', nScript.id, 'in');
  // Also attach data node check_pixels indirectly via script above, keep nPixels verified separately

  const host = {
    emit() {},
    async findWindow() { return curWin; },
    async windowInfo() { return curWin; },
    async focusWindow() { return true; },
    async resizeWindow(hwnd, w, h) {
      // Simulate 1280x720 child session work-area clamping of 1812x1017 -> 1124x631
      curWin = {
        ...curWin,
        client_width: 1124,
        client_height: 631,
        width: 1140,
        height: 670,
      };
      return {
        ok: true,
        resized: true,
        clamped: true,
        requested_width: w,
        requested_height: h,
        client_width: 1124,
        client_height: 631,
      };
    },
    async captureClient() {
      return { captureId: 101, width: curWin.client_width, height: curWin.client_height };
    },
    async ocrCapture(captureId, region, scale) {
      calls.ocrs.push({ captureId, region, scale });
      if (calls.ocrs.length === 1) {
        // Physical position of "开始游戏" in 1124x631 frame
        return { ok: true, lines: [{ text: '开始游戏', x: 682, y: 87, left: 650, top: 75, width: 64, height: 24, score: 1 }] };
      }
      return { ok: true, lines: [{ text: '248', x: 690, y: 65, left: 675, top: 58, width: 30, height: 15, score: 1 }] };
    },
    async click(sx, sy, button, dbl, hold, meta) {
      calls.clicks.push({ sx, sy, clientX: meta?.clientX, clientY: meta?.clientY });
      return { ok: true };
    },
    async checkPixels(captureId, points, mode) {
      calls.checkPixels.push({ captureId, points, mode });
      return { matched: true, matchedCount: 1, totalCount: 1, samples: [{ x: 562, y: 315, matched: true }] };
    },
    async loadFlow(id) {
      return id === subFlow.id ? subFlow : null;
    },
  };

  const runtime = new RunRuntime({
    runId: 'test_gap29',
    flow: mainFlow,
    settings: { humanize: { mode: 'off' }, focus_before_input: false },
    dryRun: false,
    host,
    executionMode: 'child_session',
  });
  const executor = new Executor(runtime, host);
  const outcome = await executor.runTop(mainFlow);

  assert.equal(outcome.status, 'success', outcome.error || '');

  // 1) OCR region '1000,100,200,80' was physically scaled into 1124x631 AND scale boosted for low-res legibility
  assert.equal(calls.ocrs.length, 2);
  const [ox, oy, ow, oh] = calls.ocrs[0].region.split(',').map(Number);
  assert.equal(ox, Math.floor(1000 * (1124 / 1812)));
  assert.equal(oy, Math.floor(100 * (631 / 1017)));
  assert.ok(ow < 200 && oh < 80);
  assert.ok(calls.ocrs[0].scale >= 3, `expected boosted OCR scale >= 3, got ${calls.ocrs[0].scale}`);

  // 2) Click wired from wait_text (physical 682,87 -> logical -> physical 682,87) hits exact physical point!
  assert.equal(calls.clicks.length, 2);
  assert.ok(Math.abs(calls.clicks[0].clientX - 682) <= 1, `expected ~682, got ${calls.clicks[0].clientX}`);
  assert.ok(Math.abs(calls.clicks[0].clientY - 87) <= 1, `expected ~87, got ${calls.clicks[0].clientY}`);
  assert.equal(calls.clicks[0].sx, curWin.client_x + calls.clicks[0].clientX);
  assert.equal(calls.clicks[0].sy, curWin.client_y + calls.clicks[0].clientY);

  // 3) Subflow inherited coordRef and mapped hardcoded (906, 508) -> physical (562, 315)!
  assert.equal(calls.clicks[1].clientX, 562);
  assert.equal(calls.clicks[1].clientY, 315);

  // 4) Script node readNumber + checkPixels + getCoordSpace all worked transparently!
  assert.equal(runtime.variables.coord_active, true);
  assert.equal(runtime.variables.coin_val, 248);
  assert.equal(runtime.variables.px_ok, true);
  assert.equal(calls.checkPixels[0].points, '562,315,#ffbe00,20');
});

test('GAP-29 flow target.reference_width/height activates virtual coordinate space without explicit window.resize', async () => {
  const clicks = [];
  const flow = newFlow({
    name: 'Standalone Subflow With Ref',
    window_title: 'Game',
    reference_width: 1812,
    reference_height: 1017,
  });
  const start = flow.nodes[0];
  const nClick = addNode(flow, 'input.click', 200, 200, '点击', { x: 1812, y: 1017, jitterPx: 0 });
  addEdge(flow, start.id, 'out', nClick.id, 'in');

  const win = { hwnd: 55, title: 'Game', client_x: 0, client_y: 0, client_width: 1124, client_height: 631, width: 1140, height: 670 };
  const host = {
    emit() {},
    async findWindow() { return win; },
    async windowInfo() { return win; },
    async click(sx, sy, b, d, h, meta) { clicks.push({ sx, sy, cx: meta?.clientX, cy: meta?.clientY }); return { ok: true }; },
  };
  const runtime = new RunRuntime({ runId: 'test_ref', flow, settings: { humanize: { mode: 'off' } }, dryRun: false, host });
  const outcome = await new Executor(runtime, host).runTop(flow);
  assert.equal(outcome.status, 'success');
  assert.equal(clicks.length, 1);
  // Clamped safely inside 1124x631 client area
  assert.equal(clicks[0].cx, 1123);
  assert.equal(clicks[0].cy, 630);
});

test('GAP-29 fit=contain & inset: handles ultrawide 21:9, 16:10, and browser-chrome inset windows with exact round-trip', () => {
  // 1) Ultrawide 2560x1080 with 1920x1080 reference (fit: contain -> pillarbox ox=320, oy=0, s=1)
  const scUltra = computeCoordScale({ refW: 1920, refH: 1080, fit: 'contain' }, { width: 2560, height: 1080 });
  assert.equal(scUltra.active, true);
  assert.equal(scUltra.sx, 1);
  assert.equal(scUltra.sy, 1);
  assert.equal(scUltra.ox, 320);
  assert.equal(scUltra.oy, 0);
  assert.deepEqual(toPhysicalPoint(960, 540, scUltra), { x: 1280, y: 540 });
  assert.deepEqual(toLogicalPoint(1280, 540, scUltra), { x: 960, y: 540 });
  assert.equal(toPhysicalRegion('100,200,300,150', scUltra), '420,200,300,150');

  // 2) 16:10 (1920x1200) with 1920x1080 reference (fit: contain -> letterbox ox=0, oy=60, s=1)
  const sc1610 = computeCoordScale({ refW: 1920, refH: 1080, fit: 'contain' }, { width: 1920, height: 1200 });
  assert.equal(sc1610.active, true);
  assert.equal(sc1610.ox, 0);
  assert.equal(sc1610.oy, 60);
  assert.deepEqual(toPhysicalPoint(0, 0, sc1610), { x: 0, y: 60 });
  assert.deepEqual(toLogicalOcrLines([{ text: 'OK', x: 960, y: 600, left: 920, top: 580, width: 80, height: 40 }], sc1610)[0], {
    text: 'OK', x: 960, y: 540, left: 920, top: 520, width: 80, height: 40,
  });

  // 3) Browser/cloud window 1922x1082 with 38px top chrome bar + fit: contain -> exact pillarbox + top offset
  const scChrome = computeCoordScale({ refW: 1920, refH: 1080, fit: 'contain', inset: { top: 38 } }, { width: 1922, height: 1082 });
  assert.equal(scChrome.active, true);
  assert.ok(Math.abs(scChrome.sx - (1044 / 1080)) < 1e-6);
  assert.ok(Math.abs(scChrome.sy - (1044 / 1080)) < 1e-6);
  assert.ok(Math.abs(scChrome.ox - 33) < 0.5);
  assert.equal(scChrome.oy, 38);
  const phys = toPhysicalPoint(314, 203, scChrome);
  const back = toLogicalPoint(phys.x, phys.y, scChrome);
  assert.ok(Math.abs(back.x - 314) <= 1);
  assert.ok(Math.abs(back.y - 203) <= 1);
  const boxBack = toLogicalBoxResult({ found: true, x: phys.x - 20, y: phys.y - 10, centerX: phys.x, centerY: phys.y, width: 40, height: 20 }, scChrome);
  assert.ok(Math.abs(boxBack.centerX - 314) <= 1);
  assert.ok(Math.abs(boxBack.centerY - 203) <= 1);
});

test('GAP-29 sandbox detectSlotOccupancy & detectCardStrip honor coordRef fit=contain + inset', async () => {
  const seen = { slotPayload: null, stripPayload: null };
  const flow = newFlow({ name: 'Script Coord Vision', window_title: 'Game' });
  flow.mode = 'script';
  flow.script = `
    meo.window.setCoordReference(1920, 1080, { fit: 'contain', inset: { top: 40 } });
    const st = await meo.vision.detectSlotOccupancy({ rows: 2, cols: 6, originX: 569, originY: 460, stepX: 156, stepY: 160, boxSize: 84 });
    const cards = await meo.vision.detectCardStrip([{ name: 'A', orderIndex: 0, asset: 'a.png' }], { xMinBase: 280, xMaxBase: 1585 });
    meo.setVar('slot_empty', st.empty);
    meo.setVar('card_cx', cards[0] ? cards[0].cx : -1);
    meo.setVar('card_cy', cards[0] ? cards[0].cy : -1);
  `;
  const win = { hwnd: 77, title: 'Game', client_x: 0, client_y: 0, client_width: 1920, client_height: 1120, width: 1920, height: 1120 };
  const host = {
    emit() {},
    async findWindow() { return win; },
    async windowInfo() { return win; },
    async captureClient() { return { captureId: 1, width: 1920, height: 1120 }; },
    async readAsset() { return { name: 'a.png', base64: 'AA==' }; },
    async detectSlotOccupancy(payload) {
      seen.slotPayload = payload;
      return { ok: true, total: 12, occupied: 0, empty: 12, slots: [] };
    },
    async detectCardStrip(payload) {
      seen.stripPayload = payload;
      // Physical card at (358, 952 + 40 = 992) -> logical should map back to (358, 952)
      return { cards: [{ name: 'A', orderIndex: 0, cx: 358, cy: 992, cxBase: 358, cyBase: 992, score: 0.95 }] };
    },
  };
  const runtime = new RunRuntime({ runId: 'test_coord_vis', flow, settings: { humanize: { mode: 'off' } }, dryRun: false, host });
  const outcome = await new Executor(runtime, host).runTop(flow);
  assert.equal(outcome.status, 'success');
  assert.equal(seen.slotPayload.baseW, 1920);
  assert.equal(seen.slotPayload.baseH, 1120);
  assert.equal(Math.round(seen.slotPayload.originX), 569);
  assert.equal(Math.round(seen.slotPayload.originY), 500); // 460 + 40 inset!
  assert.equal(seen.stripPayload.baseW, 1920);
  assert.equal(seen.stripPayload.baseH, 1120);
  assert.equal(runtime.variables.slot_empty, 12);
  assert.equal(runtime.variables.card_cx, 358);
  assert.equal(runtime.variables.card_cy, 952);
});
