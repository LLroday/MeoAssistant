import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { focusMapCoord } = require('../src/engine/nav/map-focus.js');

// Simulated big map: the viewport center lives in world coordinates and a drag of (dx, dy) screen px
// moves the content with the cursor, shifting the center by -(dx, dy) * worldPerScreenPx.
function makeMapSdk({ startX, startY, scale = 0.14, downscale = 8, moves = true }) {
  const view = { x: startX, y: startY };
  const wps = scale * downscale;
  const sdk = {
    async capture() { return { captureId: 'c' }; },
    async matchInImage() {
      return { found: true, centerX: view.x / downscale, centerY: view.y / downscale, scale, score: 0.95 };
    },
  };
  const dragFn = async (dx, dy) => {
    if (moves) {
      view.x -= dx * wps;
      view.y -= dy * wps;
    }
    return true;
  };
  return { sdk, dragFn, view };
}

test('focusMapCoord: a far target converges on the first call by extending the step budget while progress continues', async () => {
  // ~5500 world units away vertically: ~4900 screen px, i.e. ~15 pans of maxDragY (32% of 1080).
  const { sdk, dragFn } = makeMapSdk({ startX: 3200, startY: 1100 });
  const res = await focusMapCoord(sdk, {
    mapKey: 'm', target: { x: 3166, y: 6576 }, maxSteps: 10, dragFn,
  });
  assert.equal(res.ok, true, `expected convergence, got ${JSON.stringify(res)}`);
  assert.ok(res.steps > 10, `needs more than the base 10 steps (steps=${res.steps})`);
  assert.ok(res.stepBudget <= 40);
});

test('focusMapCoord: stalled pans never extend the budget beyond maxSteps', async () => {
  const { sdk, dragFn } = makeMapSdk({ startX: 3200, startY: 1100, moves: false });
  const res = await focusMapCoord(sdk, {
    mapKey: 'm', target: { x: 3166, y: 6576 }, maxSteps: 10, dragFn,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'max_steps_exceeded');
  assert.equal(res.steps, 10);
  assert.equal(res.stepBudget, 10);
});

test('focusMapCoord: maxTotalSteps caps the extension', async () => {
  const { sdk, dragFn } = makeMapSdk({ startX: 3200, startY: 1100 });
  const res = await focusMapCoord(sdk, {
    mapKey: 'm', target: { x: 3166, y: 6576 }, maxSteps: 5, maxTotalSteps: 8, dragFn,
  });
  assert.equal(res.ok, false);
  assert.equal(res.steps, 8);
  assert.equal(res.stepBudget, 8);
});
