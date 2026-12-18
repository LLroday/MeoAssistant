import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { sweepGridShop, buildGridCells, DEFAULT_SKIP_STATUSES } = require('../src/engine/ui-grid-sweeper.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function makeMockSdk({ diffs = [] } = {}) {
  const state = {
    clicks: [],
    drags: [],
    logs: [],
    captures: 0,
    diffCalls: [],
  };
  let capId = 0;
  const diffQueue = [...diffs];
  const sdk = {
    dryRun: false,
    click: async (x, y, opts = {}) => { state.clicks.push({ x, y, opts }); return { ok: true }; },
    drag: async (x1, y1, x2, y2, dur, button, opts) => { state.drags.push({ x1, y1, x2, y2, dur, button, opts }); return { ok: true }; },
    scroll: async () => ({ ok: true }),
    sleep: async () => {},
    log: (msg, level) => { state.logs.push({ msg, level }); },
    checkStop: () => {},
    capture: async () => ({ captureId: ++capId }),
    regionDiff: async (a, b, region) => {
      state.diffCalls.push({ a, b, region });
      const next = diffQueue.length ? diffQueue.shift() : 8;
      return { meanDiff: next };
    },
  };
  return { sdk, state };
}

const SMALL_GRID = {
  cols: 2,
  rows: 2,
  originX: 100,
  originY: 200,
  cellW: 80,
  cellH: 100,
  gapX: 10,
  gapY: 20,
};

test('GAP-96 buildGridCells: lattice geometry matches origin/step math and custom cell lists normalize', () => {
  const cells = buildGridCells(SMALL_GRID);
  assert.equal(cells.length, 4);
  assert.deepEqual(cells.map((c) => [c.row, c.col]), [[0, 0], [0, 1], [1, 0], [1, 1]]);
  assert.deepEqual([cells[0].x, cells[0].y, cells[0].w, cells[0].h], [100, 200, 80, 100]);
  assert.deepEqual([cells[1].centerX, cells[1].centerY], [100 + 90 + 40, 250]);
  assert.deepEqual([cells[2].x, cells[2].y], [100, 320]);
  assert.equal(cells[0].region, '100,200,80,100');

  // stepX/stepY aliases describe the pitch (cell + gap) directly
  const byStep = buildGridCells({ cols: 2, rows: 1, originX: 0, originY: 0, cellW: 50, cellH: 40, stepX: 60, stepY: 40 });
  assert.deepEqual([byStep[1].x, byStep[1].y], [60, 0]);

  // Irregular custom cell list
  const custom = buildGridCells({ cells: [[10, 20, 30, 40], { centerX: 200, centerY: 300, w: 40, h: 60 }] });
  assert.equal(custom.length, 2);
  assert.deepEqual([custom[0].x, custom[0].y, custom[0].w, custom[0].h], [10, 20, 30, 40]);
  assert.deepEqual([custom[1].x, custom[1].y], [180, 270]);
});

test('GAP-96 sweepGridShop: multi-page sweep deduplicates across pages, skips sold_out, purchases the rest, and stops at the bottom', async () => {
  const pageCells = {
    1: [
      { status: 'available', key: 'A', price: 10 },
      { status: 'sold_out' },
      { status: 'available', key: 'B', price: 20 },
      { status: 'available', key: 'C', price: 30 },
    ],
    2: [
      { status: 'available', key: 'C', price: 30 }, // duplicate of page 1
      { status: 'available', key: 'D', price: 40 },
      { status: 'locked' },
      { status: 'empty' },
    ],
    3: [
      { status: 'available', key: 'C', price: 30 }, // scrolled past the end: same as page 2 signature content
      { status: 'available', key: 'D', price: 40 },
      { status: 'locked' },
      { status: 'empty' },
    ],
  };
  const { sdk, state } = makeMockSdk({ diffs: [6, 6] });
  const purchased = [];
  const res = await sweepGridShop(sdk, {
    grid: SMALL_GRID,
    maxPages: 5,
    advance: { type: 'drag', x1: 900, y1: 800, x2: 900, y2: 300, duration: 0.4 },
    inspectCell: async (cell) => pageCells[cell.page][cell.index],
    purchaseCell: async (cell, info) => { purchased.push(info.key); return { ok: true, spend: info.price }; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.pagesScanned, 3);
  assert.equal(res.endReason, 'bottom_of_list');
  // 4 cells inspected per page × 3 pages
  assert.equal(res.inspected, 12);
  assert.deepEqual(purchased, ['A', 'B', 'C', 'D']);
  assert.equal(res.purchased, 4);
  assert.equal(res.totalSpent, 100);
  assert.equal(res.duplicates, 3); // C on page 2 + C/D on page 3
  assert.equal(res.failed, 0);
  // Cross-page de-duplication keeps one record per physical item
  assert.deepEqual(res.items.filter((it) => it.identityFrom !== 'position').map((it) => it.key).sort(), ['A', 'B', 'C', 'D']);
  assert.deepEqual(res.items.find((it) => it.key === 'C').seenOnPages, [1, 2, 3]);
  assert.equal(state.drags.length, 2);
  // Skipped statuses: sold_out(1) + locked(2) + empty(2) + duplicates(3) = 8
  assert.equal(res.skipped, 8);
  assert.equal(DEFAULT_SKIP_STATUSES.includes('sold_out'), true);
  assert.ok(res.pages[2].signatureStable, 'page 3 signature must be detected as stable (bottom of list)');
});

test('GAP-96 sweepGridShop: budgetLimit blocks over-budget purchases while still scanning cheaper items', async () => {
  const page = [
    { status: 'available', key: 'expensive', price: 90 },
    { status: 'available', key: 'cheap', price: 10 },
    { status: 'available', key: 'too_expensive', price: 500 },
    { status: 'available', key: 'no_price', price: null },
  ];
  const { sdk } = makeMockSdk();
  const bought = [];
  const res = await sweepGridShop(sdk, {
    grid: SMALL_GRID,
    maxPages: 1,
    budgetLimit: 100,
    inspectCell: async (cell) => page[cell.index],
    purchaseCell: async (cell, info) => { bought.push(info.key); return { ok: true, spend: info.price }; },
  });

  assert.deepEqual(bought, ['expensive', 'cheap']);
  assert.equal(res.purchased, 2);
  assert.equal(res.totalSpent, 100);
  assert.equal(res.remainingBudget, 0);
  const byKey = Object.fromEntries(res.items.map((it) => [it.key, it]));
  assert.equal(byKey.too_expensive.action, 'over_budget');
  assert.equal(byKey.too_expensive.reason, 'over_budget');
  // Fail-Loud: a price-less item cannot be budget-verified, so it must NOT be silently bought
  assert.equal(byKey.no_price.action, 'over_budget');
  assert.equal(byKey.no_price.reason, 'price_unknown');
});

test('GAP-96 sweepGridShop: maxPurchases + filter + verifyAfterPurchase closed-loop verification', async () => {
  const cells = [
    { status: 'available', key: 'p1', price: 5 },
    { status: 'available', key: 'p2', price: 5 },
    { status: 'available', key: 'p3', price: 5 },
    { status: 'available', key: 'p4', price: 5 },
  ];
  const { sdk } = makeMockSdk();
  const statusByKey = { p1: 'available', p2: 'available', p3: 'available', p4: 'available' };
  const bought = [];
  const res = await sweepGridShop(sdk, {
    grid: SMALL_GRID,
    maxPages: 1,
    maxPurchases: 2,
    filter: (item) => item.key !== 'p2',
    verifyAfterPurchase: true,
    inspectCell: async (cell) => {
      const base = cells[cell.index];
      const key = base.key || base.label;
      return { ...base, status: statusByKey[key] || base.status };
    },
    purchaseCell: async (cell, info) => {
      bought.push(info.key);
      statusByKey[info.key] = 'sold_out'; // real UI flips to 售罄 after a successful purchase
      return { ok: true, spend: info.price };
    },
  });

  assert.deepEqual(bought, ['p1', 'p3']);
  assert.equal(res.purchased, 2);
  assert.equal(res.unverified, 0);
  assert.equal(res.endReason, 'max_purchases');
  assert.equal(res.items.find((it) => it.key === 'p2').action, 'filtered');
  assert.equal(res.items.find((it) => it.key === 'p1').verified, true);
});

test('GAP-96 sweepGridShop: a purchase that does not change the cell status is caught by verifyAfterPurchase', async () => {
  const { sdk } = makeMockSdk();
  const res = await sweepGridShop(sdk, {
    grid: SMALL_GRID,
    maxPages: 1,
    verifyAfterPurchase: true,
    purchaseRetries: 1,
    inspectCell: async () => ({ status: 'available', key: 'stuck', price: 1 }),
    purchaseCell: async () => ({ ok: true }),
  });
  assert.equal(res.purchased, 0);
  assert.equal(res.failed, 1);
  assert.equal(res.unverified, 1);
  assert.equal(res.ok, false);
  assert.match(res.items[0].reason, /verify_unchanged/);
});

test('GAP-96 sweepGridShop: swallowed drag is detected by regionDiff and retried before giving up', async () => {
  const pages = {
    1: [{ status: 'available', key: 'x1', price: 1 }, { status: 'sold_out' }, { status: 'sold_out' }, { status: 'sold_out' }],
    2: [{ status: 'available', key: 'x2', price: 1 }, { status: 'sold_out' }, { status: 'sold_out' }, { status: 'sold_out' }],
    3: [{ status: 'available', key: 'x3', price: 1 }, { status: 'sold_out' }, { status: 'sold_out' }, { status: 'sold_out' }],
  };
  // First drag is swallowed (diff 0.1), retry moves the list (diff 7.5), then the second advance stalls entirely.
  const { sdk, state } = makeMockSdk({ diffs: [0.1, 7.5, 0.2, 0.3] });
  const bought = [];
  const res = await sweepGridShop(sdk, {
    grid: SMALL_GRID,
    maxPages: 5,
    advance: { type: 'drag', x1: 900, y1: 800, x2: 900, y2: 300, duration: 0.4 },
    inspectCell: async (cell) => pages[cell.page][cell.index],
    purchaseCell: async (cell, info) => { bought.push(info.key); return { ok: true, spend: 1 }; },
  });

  // page1 advance: swallowed(1) + retry ok => 2 drags; page2 advance: retry(2) still stuck => advance_stalled
  assert.equal(state.drags.length, 4);
  assert.deepEqual(bought, ['x1', 'x2']);
  assert.equal(res.endReason, 'advance_stalled');
  assert.equal(res.pagesScanned, 2);
  assert.ok(state.logs.some((l) => /翻页画面变化微弱/.test(l.msg)));
});

test('GAP-96 sweepGridShop: batchToggle is verified/enabled up-front and dryRun never clicks', async () => {
  let batchOn = false;
  const { sdk, state } = makeMockSdk();
  const res = await sweepGridShop(sdk, {
    grid: SMALL_GRID,
    maxPages: 1,
    dryRun: true,
    batchToggle: {
      isOn: async () => batchOn,
      enable: async () => { batchOn = true; },
    },
    inspectCell: async (cell) => (cell.index === 0 ? { status: 'available', key: 'k1', price: 10 } : { status: 'sold_out' }),
    purchaseCell: { maxButton: { x: 10, y: 10 }, confirmButton: { x: 20, y: 20 }, dismissPoint: { x: 30, y: 30 } },
  });
  assert.equal(batchOn, true);
  assert.equal(res.batchEnabled, true);
  assert.equal(res.dryRun, true);
  assert.equal(res.purchased, 0);
  assert.equal(res.inspected, 4);
  assert.equal(state.clicks.length, 0);
  assert.equal(res.items.find((i) => i.key === 'k1').reason, 'dry_run');
});

test('GAP-96 sweepGridShop: declarative purchaseCell performs cell click → max → confirm → dismiss', async () => {
  const { sdk, state } = makeMockSdk();
  await sweepGridShop(sdk, {
    grid: { cols: 1, rows: 1, originX: 100, originY: 200, cellW: 80, cellH: 100 },
    maxPages: 1,
    inspectCell: async () => ({ status: 'available', key: 'k1', price: 10 }),
    purchaseCell: {
      clickOffset: { x: 5, y: -5 },
      maxButton: { x: 900, y: 700 },
      confirmButton: { x: 950, y: 800 },
      dismissPoint: { x: 960, y: 300 },
      afterClickSec: 0.1,
    },
  });
  assert.deepEqual(state.clicks.map((c) => [c.x, c.y]), [
    [145, 245], // cell center (140,250) + offset(5,-5)
    [900, 700],
    [950, 800],
    [960, 300],
  ]);
});

test('GAP-96 sweepGridShop: Fail-Loud on missing inspectCell, malformed grid, unknown status, illegal purchaseCell and un-achievable batchToggle', async () => {
  const { sdk } = makeMockSdk();

  await assert.rejects(() => sweepGridShop(sdk, { grid: SMALL_GRID }), /需要 inspectCell/);

  await assert.rejects(
    () => sweepGridShop(sdk, { inspectCell: async () => ({ status: 'sold_out' }) }),
    /需要 grid 对象/,
  );
  await assert.rejects(
    () => sweepGridShop(sdk, { grid: { cols: 0, rows: 2, originX: 0, originY: 0, cellW: 10, cellH: 10 }, inspectCell: async () => ({}) }),
    /grid\.cols 非法/,
  );
  await assert.rejects(
    () => sweepGridShop(sdk, { grid: { cols: 2, rows: 2, originX: 0, originY: 0, cellW: 0, cellH: 10 }, inspectCell: async () => ({}) }),
    /grid\.cellW 非法/,
  );
  await assert.rejects(
    () => sweepGridShop(sdk, { grid: { cells: [] }, inspectCell: async () => ({}) }),
    /grid\.cells 不能为空数组/,
  );
  await assert.rejects(
    () => sweepGridShop(sdk, { grid: { cols: 1, rows: 1, cellW: 10, cellH: 10 }, inspectCell: async () => ({}) }),
    /grid\.originX/,
  );

  // Non-dryRun without purchaseCell must fail loud instead of silently scanning forever
  await assert.rejects(
    () => sweepGridShop(sdk, { grid: SMALL_GRID, inspectCell: async () => ({ status: 'sold_out' }) }),
    /需要 purchaseCell/,
  );
  await assert.rejects(
    () => sweepGridShop(sdk, { grid: SMALL_GRID, inspectCell: async () => ({ status: 'sold_out' }), purchaseCell: 'nope' }),
    /purchaseCell 类型非法/,
  );

  // Typo'd status must be surfaced, never silently treated as "available"
  await assert.rejects(
    () => sweepGridShop(sdk, {
      grid: SMALL_GRID,
      maxPages: 1,
      dryRun: true,
      inspectCell: async () => ({ status: 'avaliable', key: 'typo' }),
    }),
    /未知 status「avaliable」/,
  );

  await assert.rejects(
    () => sweepGridShop(sdk, {
      grid: SMALL_GRID,
      maxPages: 1,
      dryRun: true,
      batchToggle: { isOn: async () => false },
      inspectCell: async () => ({ status: 'sold_out' }),
    }),
    /batchToggle 校验失败/,
  );
});

// ── Real-screenshot geometry verification (data/captures/ui_audit) ──

function readJpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xFF) { i += 1; continue; }
    const marker = buf[i + 1];
    if (marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (marker >= 0xD0 && marker <= 0xD9) { i += 2; continue; }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

test('GAP-96 real capture geometry: calibrated 4x3 shop lattice lands inside the measured card rects of 21_liliflower_shop.jpg / 22_shop_scrolled.jpg', (t) => {
  const shop1 = path.join(repoRoot, 'data', 'captures', 'ui_audit', '21_liliflower_shop.jpg');
  const shop2 = path.join(repoRoot, 'data', 'captures', 'ui_audit', '22_shop_scrolled.jpg');
  if (!fs.existsSync(shop1) || !fs.existsSync(shop2)) {
    return t.skip('Local ui_audit shop captures not present');
  }

  const size1 = readJpegSize(fs.readFileSync(shop1));
  const size2 = readJpegSize(fs.readFileSync(shop2));
  assert.deepEqual(size1, { width: 1200, height: 675 });
  assert.deepEqual(size2, { width: 1200, height: 675 });
  const SHOT_SCALE = 1920 / size1.width; // captures are 1920x1080 client frames downscaled to 0.625
  assert.equal(SHOT_SCALE, 1.6);

  // Calibrated against the real captures (pixel luminance edge scan + offline OCR of the card titles):
  //   columns  x = 62..159 / 175..271 / 287..383 / 399..495   (pitch 112, card width 97)
  //   page-1 rows  y = 162..295 / 307..440 / 454..587         (pitch 146.6, card height 134)
  //   page-2 rows  y = 183..317 / 328..463 / 476..609         (scrolled phase, same pitch)
  const SHOP_GRID = {
    cols: 4,
    rows: 3,
    originX: 99,
    originY: 259,
    cellW: 155,
    cellH: 214,
    gapX: 24,
    gapY: 21,
  };
  const MEASURED_COLS = [[62, 159], [175, 271], [287, 383], [399, 495]];
  const MEASURED_ROWS_P1 = [[162, 295], [307, 440], [454, 587]];
  const MEASURED_ROWS_P2 = [[183, 317], [328, 463], [476, 609]];

  const cells = buildGridCells(SHOP_GRID);
  assert.equal(cells.length, 12);

  for (const cell of cells) {
    const x0 = cell.x / SHOT_SCALE;
    const x1 = (cell.x + cell.w) / SHOT_SCALE;
    const y0 = cell.y / SHOT_SCALE;
    const y1 = (cell.y + cell.h) / SHOT_SCALE;
    const [mColX0, mColX1] = MEASURED_COLS[cell.col];
    const [mRowY0, mRowY1] = MEASURED_ROWS_P1[cell.row];

    // Horizontal edges must hug the measured card edges within ±3 source pixels
    assert.ok(Math.abs(x0 - mColX0) <= 3, `col ${cell.col} left ${x0.toFixed(1)} vs measured ${mColX0}`);
    assert.ok(Math.abs(x1 - mColX1) <= 3, `col ${cell.col} right ${x1.toFixed(1)} vs measured ${mColX1}`);
    assert.ok(Math.abs(y0 - mRowY0) <= 4, `row ${cell.row} top ${y0.toFixed(1)} vs measured ${mRowY0}`);
    assert.ok(Math.abs(y1 - mRowY1) <= 4, `row ${cell.row} bottom ${y1.toFixed(1)} vs measured ${mRowY1}`);

    // The click point must sit deep inside the real card (never in the 15px gutter)
    const cx = cell.centerX / SHOT_SCALE;
    const cy = cell.centerY / SHOT_SCALE;
    assert.ok(cx > mColX0 + 10 && cx < mColX1 - 10, `col ${cell.col} center ${cx} outside card`);
    assert.ok(cy > mRowY0 && cy < mRowY1, `row ${cell.row} center ${cy} outside card`);
  }

  // After scrolling (22_shop_scrolled.jpg) the content phase shifts ~21px, so each fixed cell must
  // still overlap >= 75% of the real card underneath — otherwise status OCR would read the wrong card.
  for (const cell of cells) {
    const y0 = cell.y / SHOT_SCALE;
    const y1 = (cell.y + cell.h) / SHOT_SCALE;
    const [mRowY0, mRowY1] = MEASURED_ROWS_P2[cell.row];
    const overlap = Math.max(0, Math.min(y1, mRowY1) - Math.max(y0, mRowY0));
    const ratio = overlap / (y1 - y0);
    assert.ok(ratio >= 0.75, `row ${cell.row} scrolled overlap ${ratio.toFixed(2)} too low`);
  }
});

test('GAP-96 cart mode: stages all available cells across pages and calls checkout once at the end', async () => {
  const pageCells = {
    1: [
      { status: 'available', key: 'S1', price: 100 },
      { status: 'available', key: 'S2', price: 200 },
      { status: 'sold_out', key: 'S3', price: 50 },
      { status: 'available', key: 'S4', price: 300 },
    ],
    2: [
      { status: 'available', key: 'S4', price: 300 }, // duplicate from page 1
      { status: 'available', key: 'S5', price: 400 },
      { status: 'sold_out', key: 'S6', price: 50 },
      { status: 'empty' },
    ],
    3: [
      { status: 'available', key: 'S4', price: 300 },
      { status: 'available', key: 'S5', price: 400 },
      { status: 'sold_out', key: 'S6', price: 50 },
      { status: 'empty' },
    ],
  };
  const { sdk } = makeMockSdk({ diffs: [7, 7] });
  const stagedKeys = [];
  const checkoutCalls = [];
  const pageStarts = [];

  const res = await sweepGridShop(sdk, {
    grid: SMALL_GRID,
    maxPages: 4,
    advance: { type: 'drag', x1: 266, y1: 900, x2: 266, y2: 420, duration: 0.45 },
    onPageStart: async ({ page }) => { pageStarts.push(page); },
    inspectCell: async (cell) => pageCells[cell.page][cell.index],
    selectCell: async (cell, info) => {
      stagedKeys.push(info.key);
      return { ok: true, spend: info.price };
    },
    checkout: async (cartItems, ctx) => {
      checkoutCalls.push({ keys: cartItems.map((i) => i.key), trigger: ctx.trigger, idx: ctx.checkoutIndex });
      return { ok: true, spend: 1000 };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'cart');
  assert.equal(res.endReason, 'bottom_of_list');
  assert.deepEqual(pageStarts, [1, 2, 3]);
  assert.deepEqual(stagedKeys, ['S1', 'S2', 'S4', 'S5']);
  assert.equal(res.staged, 4);
  assert.equal(res.purchased, 4);
  assert.equal(res.checkouts, 1);
  assert.equal(res.checkoutFailed, 0);
  assert.equal(res.totalSpent, 1000);
  assert.deepEqual(checkoutCalls, [{ keys: ['S1', 'S2', 'S4', 'S5'], trigger: 'sweep_complete', idx: 1 }]);
  for (const k of ['S1', 'S2', 'S4', 'S5']) {
    assert.equal(res.items.find((i) => i.key === k).action, 'purchased');
  }
});

test('GAP-96 cart mode: maxCartSize auto-flushes mid-sweep, empty cart skips checkout, and checkout failure is Fail-Loud', async () => {
  // 1) maxCartSize = 2 flushes twice for 3 items (2 + 1)
  const { sdk: sdk1, state: st1 } = makeMockSdk();
  const batches = [];
  const res1 = await sweepGridShop(sdk1, {
    grid: SMALL_GRID,
    maxPages: 1,
    maxCartSize: 2,
    inspectCell: async (c) => (c.index < 3 ? { status: 'available', key: `K${c.index}`, price: 10 } : { status: 'sold_out' }),
    selectCell: { maxButton: { x: 1728, y: 916 }, afterClickSec: 0.1 },
    checkout: async (cart, ctx) => {
      batches.push({ keys: cart.map((i) => i.key), trigger: ctx.trigger });
      return { ok: true };
    },
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.checkouts, 2);
  assert.equal(res1.purchased, 3);
  assert.equal(res1.totalSpent, 30);
  assert.deepEqual(batches, [
    { keys: ['K0', 'K1'], trigger: 'cart_full' },
    { keys: ['K2'], trigger: 'sweep_complete' },
  ]);
  // 3 cells × (click card + click max) = 6 clicks
  assert.equal(st1.clicks.length, 6);

  // 2) All sold_out → checkout must NOT be called
  const { sdk: sdk2 } = makeMockSdk();
  let called = 0;
  const res2 = await sweepGridShop(sdk2, {
    grid: SMALL_GRID,
    maxPages: 1,
    inspectCell: async () => ({ status: 'sold_out' }),
    selectCell: async () => ({ ok: true }),
    checkout: async () => { called += 1; return { ok: true }; },
  });
  assert.equal(res2.ok, true);
  assert.equal(called, 0);
  assert.equal(res2.checkouts, 0);
  assert.equal(res2.purchased, 0);

  // 3) Checkout failure marks staged items as checkout_failed and ok: false
  const { sdk: sdk3 } = makeMockSdk();
  const res3 = await sweepGridShop(sdk3, {
    grid: SMALL_GRID,
    maxPages: 1,
    inspectCell: async (c) => (c.index === 0 ? { status: 'available', key: 'X1', price: 50 } : { status: 'empty' }),
    selectCell: async () => ({ ok: true }),
    checkout: async () => ({ ok: false, reason: 'insufficient_funds' }),
  });
  assert.equal(res3.ok, false);
  assert.equal(res3.checkoutFailed, 1);
  assert.equal(res3.purchased, 0);
  assert.equal(res3.failed, 1);
  assert.equal(res3.endReason, 'checkout_failed');
  assert.equal(res3.items[0].action, 'checkout_failed');
  assert.equal(res3.items[0].reason, 'insufficient_funds');

  // 4) Declarative checkout clicks clickPoint + dismissPoint; invalid declarative checkout throws Fail-Loud
  const { sdk: sdk4, state: st4 } = makeMockSdk();
  const res4 = await sweepGridShop(sdk4, {
    grid: SMALL_GRID,
    maxPages: 1,
    inspectCell: async (c) => (c.index === 0 ? { status: 'available', key: 'D1', price: 15 } : { status: 'empty' }),
    selectCell: async () => ({ ok: true }),
    checkout: { clickPoint: { x: 1661, y: 1006 }, dismissPoint: { x: 960, y: 920 }, afterSec: 0.1, dismissAfterSec: 0.1 },
  });
  assert.equal(res4.ok, true);
  assert.equal(res4.checkouts, 1);
  assert.deepEqual(st4.clicks.map((c) => [c.x, c.y]), [[1661, 1006], [960, 920]]);

  await assert.rejects(
    () => sweepGridShop(sdk4, {
      grid: SMALL_GRID,
      inspectCell: async () => ({ status: 'empty' }),
      selectCell: async () => ({ ok: true }),
      checkout: { afterSec: 0.5 }, // missing clickPoint
    }),
    /clickPoint/,
  );

  // 5) dryRun skips both selectCell and checkout
  const { sdk: sdk5 } = makeMockSdk();
  let dryTouched = 0;
  const res5 = await sweepGridShop(sdk5, {
    grid: SMALL_GRID,
    maxPages: 1,
    dryRun: true,
    inspectCell: async (c) => (c.index === 0 ? { status: 'available', key: 'Z1', price: 10 } : { status: 'empty' }),
    selectCell: async () => { dryTouched += 1; return { ok: true }; },
    checkout: async () => { dryTouched += 1; return { ok: true }; },
  });
  assert.equal(res5.ok, true);
  assert.equal(res5.mode, 'cart');
  assert.equal(dryTouched, 0);
});

test('GAP-119 sweepGridShop: inspectPage batch hook + stopAfterConsecutiveUnavailable + stopOnAllSkippedPage skip redundant OCR & bottom drags', async () => {
  // 1) Sorted shop: 2 available + 2 sold_out on page 1, stopAfterConsecutiveUnavailable=2 stops without dragging to page 2
  const { sdk: sdk1, state: st1 } = makeMockSdk({ diffs: [8] });
  let batchCalls = 0;
  const stagedKeys = [];
  const res1 = await sweepGridShop(sdk1, {
    grid: SMALL_GRID,
    maxPages: 5,
    advance: { type: 'drag', x1: 266, y1: 900, x2: 266, y2: 420 },
    stopAfterConsecutiveUnavailable: 2,
    inspectPage: async (cells) => {
      batchCalls += 1;
      return cells.map((c) => {
        if (c.index === 0) return { status: 'available', key: 'S1', price: 10 };
        if (c.index === 1) return { status: 'available', key: 'S2', price: 20 };
        return { status: 'sold_out' };
      });
    },
    selectCell: async (_cell, info) => { stagedKeys.push(info.key); return { ok: true }; },
    checkout: async (cart) => ({ ok: true, spend: cart.length * 100 }),
  });
  assert.equal(res1.ok, true);
  assert.equal(batchCalls, 1);
  assert.equal(res1.pagesScanned, 1);
  assert.equal(res1.endReason, 'trailing_unavailable');
  assert.equal(st1.drags.length, 0, 'must NOT drag to page 2 after hitting trailing unavailable streak');
  assert.deepEqual(stagedKeys, ['S1', 'S2']);
  assert.equal(res1.checkouts, 1);
  assert.equal(res1.purchased, 2);

  // 2) Overlapping already-selected "skip" cells on page 2 do NOT falsely trip stopAfterConsecutiveUnavailable!
  const { sdk: sdk2, state: st2 } = makeMockSdk({ diffs: [8, 8] });
  const staged2 = [];
  const res2 = await sweepGridShop(sdk2, {
    grid: SMALL_GRID,
    maxPages: 5,
    advance: { type: 'drag', x1: 266, y1: 900, x2: 266, y2: 420 },
    stopAfterConsecutiveUnavailable: 2,
    inspectPage: async (cells, { page }) => {
      if (page === 1) {
        return cells.map((c) => ({ status: 'available', key: `P1_${c.index}`, price: 10 }));
      }
      // Page 2: cells 0,1 are overlapping already-selected 'skip', cell 2 is a NEW available item, cell 3 is sold_out
      if (page === 2) {
        return [
          { status: 'skip', key: 'selected_2_0_0' },
          { status: 'skip', key: 'selected_2_0_1' },
          { status: 'available', key: 'P2_NEW', price: 30 },
          { status: 'sold_out' },
        ];
      }
      return cells.map(() => ({ status: 'sold_out' }));
    },
    selectCell: async (_c, info) => { staged2.push(info.key); return { ok: true }; },
    checkout: async () => ({ ok: true, spend: 500 }),
  });
  assert.equal(res2.ok, true);
  assert.deepEqual(staged2, ['P1_0', 'P1_1', 'P1_2', 'P1_3', 'P2_NEW']);
  assert.equal(res2.pagesScanned, 3);
  assert.equal(res2.endReason, 'trailing_unavailable');
  assert.equal(st2.drags.length, 2);

  // 3) stopOnAllSkippedPage halts immediately when a full page has 0 available items (no bottom drag)
  const { sdk: sdk3, state: st3 } = makeMockSdk({ diffs: [0.1] });
  const res3 = await sweepGridShop(sdk3, {
    grid: SMALL_GRID,
    maxPages: 5,
    advance: { type: 'drag', x1: 266, y1: 900, x2: 266, y2: 420 },
    stopOnAllSkippedPage: true,
    inspectPage: async (cells) => cells.map(() => ({ status: 'sold_out' })),
    selectCell: async () => ({ ok: true }),
    checkout: async () => ({ ok: true }),
  });
  assert.equal(res3.ok, true);
  assert.equal(res3.pagesScanned, 1);
  assert.equal(res3.endReason, 'all_skipped_page');
  assert.equal(st3.drags.length, 0);
  assert.equal(res3.checkouts, 0);
});
