import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createGridBoard } = require('../src/engine/ui-grid-board.js');
const { extractRatio, extractNumber } = require('../src/engine/ocr.js');

test('GAP-85 createGridBoard.selectCell: skips already-owned cells via verifySelected closed-loop and selects first valid perspective cell', async () => {
  const clicks = [];
  const alreadyOwned = new Set(['0,2', '0,1']);
  let lastClickedCell = null;
  const board = createGridBoard({
    click: async (x, y) => {
      clicks.push([x, y]);
    },
  }, {
    rows: 5,
    cols: 5,
    corners: { topLeft: [879, 239], topRight: [1221, 427], bottomRight: [879, 651], bottomLeft: [537, 427] },
  });

  const res = await board.selectCell({
    candidates: [[0, 2], [0, 1], [4, 2], [1, 4]],
    skipCells: ['0,2'],
    verifySelected: async ({ row, col }) => {
      lastClickedCell = `${row},${col}`;
      return !alreadyOwned.has(`${row},${col}`);
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.row, 4);
  assert.equal(res.col, 2);
  assert.equal(res.attempts, 2); // skipped (0,2), rejected (0,1), accepted (4,2)
  assert.deepEqual(res.rejected, [[0, 1]]);
  assert.equal(lastClickedCell, '4,2');
  assert.equal(clicks.length, 2);
});

test('GAP-85 createGridBoard.selectCell: fails loud on out-of-bounds cell or non-function verifySelected', async () => {
  const board = createGridBoard({ click: async () => {} }, { rows: 5, cols: 5 });
  await assert.rejects(() => board.selectCell({ verifySelected: 'invalid' }), /verifySelected 必须是函数/);
  await assert.rejects(() => board.selectCell({ candidates: [[5, 2]] }), /候选格坐标越界/);
});

test('GAP-85 extractRatio: enforces minTotal/maxTotal and prefers complete score ratio over spurious small slash artifact', () => {
  // Previously extractRatio ignored minTotal:50 and returned 0/2 when pixel font "24OO" split or preceded by "0/2"
  const r1 = extractRatio([{ text: '0/2' }, { text: '1795 / 24OO' }], { minTotal: 50, maxTotal: 999999 });
  assert.equal(r1.found, true);
  assert.equal(r1.current, 1795);
  assert.equal(r1.total, 2400);

  const r2 = extractRatio([{ text: '0/2' }], { minTotal: 50 });
  assert.equal(r2.found, false);
});

test('GAP-85 extractNumber: reads 0-cost free shop refresh cleanly both with tight ROI ("0") and icon-prefixed ROI ("0 0")', () => {
  const n1 = extractNumber([{ text: '0', x: 1130 }], { minValue: 0, maxValue: 50, ignoreLeadingZeroIcon: false });
  assert.equal(n1.found, true);
  assert.equal(n1.value, 0);

  const n2 = extractNumber([{ text: '0 0', x: 1110 }], { minValue: 0, maxValue: 50, ignoreLeadingZeroIcon: true });
  assert.equal(n2.found, true);
  assert.equal(n2.value, 0);
});

test('GAP-85 createGridBoard.scanCells: enforces caller minRatio over native default 0.05 matched boolean', async () => {
  let receivedChecks = [];
  const board = createGridBoard({
    scan: async (checks) => {
      receivedChecks = checks;
      return {
        results: {
          c_0_0_unlocked_white: { ratio: 0.062, matched: true }, // wireframe line > 0.05 default, but < 0.52 minRatio!
          c_0_1_unlocked_white: { ratio: 0.84, matched: true },
        },
      };
    },
  }, { rows: 2, cols: 2 });

  const out = await board.scanCells({
    unlocked_white: { hMin: 0, hMax: 360, sMin: 0, sMax: 26, vMin: 62, vMax: 100, minRatio: 0.52 },
  }, { cells: [[0, 0], [0, 1]] });

  assert.equal(receivedChecks[0].threshold, 0.52);
  assert.equal(out.cells[0][0].tags.unlocked_white.matched, false);
  assert.equal(out.cells[0][1].tags.unlocked_white.matched, true);
});
