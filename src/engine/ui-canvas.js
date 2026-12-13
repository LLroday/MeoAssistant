'use strict';

/**
 * Game-agnostic Safe-Zone Draggable Canvas Pan-and-Find Primitive (GAP-01).
 *
 * Responsibility (UI Interaction / Search Policy):
 *  - Navigates any large draggable/zoomable 2D canvas (open-world map, strategy tech tree,
 *    node graph, CAD viewport) to locate a target element without accidentally clicking
 *    interactive pins/bubbles/icons when starting a drag!
 *  - Automatically picks obstacle-free drag start/end anchor points via `sdk.vision.findEmptyRegion`,
 *    executes pan steps (either caller-supplied vectors or an automatic expanding spiral),
 *    and invokes caller's `findTarget({ step, cap })` at every step.
 */

function buildSpiralVectors(stepX, stepY, count) {
  const dirs = [
    [1, 0], [0, 1], [-1, 0], [0, -1],
  ];
  const out = [];
  let len = 1;
  let dirIdx = 0;
  while (out.length < count) {
    for (let rep = 0; rep < 2 && out.length < count; rep += 1) {
      const [ux, uy] = dirs[dirIdx % 4];
      for (let s = 0; s < len && out.length < count; s += 1) {
        out.push([Math.round(ux * stepX), Math.round(uy * stepY)]);
      }
      dirIdx += 1;
    }
    len += 1;
  }
  return out;
}

async function panAndFind(sdk, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  if (typeof o.findTarget !== 'function') {
    throw new Error('meo.ui.panAndFind 需要提供 findTarget({ step, cap }) 回调函数');
  }
  const maxSteps = Math.max(0, Math.min(40, Math.round(Number(o.maxSteps ?? 8))));
  const safeDrag = o.safeDrag !== false;
  const dragBoxSize = Math.max(32, Math.round(Number(o.dragBoxSize ?? 88)));
  const dragDurationSec = Math.max(0.08, Math.min(2.0, Number(o.dragDurationSec ?? 0.32)));
  const settleSec = Math.max(0.05, Math.min(3.0, Number(o.settleSec ?? 0.35)));
  const defaultStepX = Math.round(Number(o.stepX ?? 340));
  const defaultStepY = Math.round(Number(o.stepY ?? 240));
  const fallbackRegion = String(o.region || '').trim();

  const vectors = Array.isArray(o.panVectors) && o.panVectors.length
    ? o.panVectors
    : buildSpiralVectors(defaultStepX, defaultStepY, Math.max(1, maxSteps));

  // Optional initial check before panning
  let cap = await sdk.capture(true);
  let target = await o.findTarget({ step: 0, cap });
  if (target && target.found) {
    return { found: true, steps: 0, target };
  }

  const capW = Number(cap?.width || 1920);
  const capH = Number(cap?.height || 1080);
  const cx = Math.round(capW * 0.5);
  const cy = Math.round(capH * 0.5);

  const stepsToRun = Math.min(maxSteps, vectors.length);
  for (let i = 0; i < stepsToRun; i += 1) {
    const vec = vectors[i];
    const dx = Math.round(Number(Array.isArray(vec) ? vec[0] : (vec?.dx || 0)));
    const dy = Math.round(Number(Array.isArray(vec) ? vec[1] : (vec?.dy || 0)));
    if (dx === 0 && dy === 0) continue;

    let sx = Math.max(80, Math.min(capW - 80, cx - Math.round(dx * 0.45)));
    let sy = Math.max(80, Math.min(capH - 80, cy - Math.round(dy * 0.45)));
    let ex = Math.max(80, Math.min(capW - 80, sx + dx));
    let ey = Math.max(80, Math.min(capH - 80, sy + dy));

    if (safeDrag && typeof sdk?.vision?.findEmptyRegion === 'function') {
      try {
        const empty = await sdk.vision.findEmptyRegion({
          fresh: false,
          region: fallbackRegion,
          dragDx: dx,
          dragDy: dy,
          boxSize: dragBoxSize,
        });
        if (empty && empty.ok && empty.best) {
          sx = Math.round(Number(empty.best.x));
          sy = Math.round(Number(empty.best.y));
          ex = Math.round(Number(empty.best.endX ?? (sx + dx)));
          ey = Math.round(Number(empty.best.endY ?? (sy + dy)));
        }
      } catch { /* fallback to centered drag */ }
    }

    await sdk.drag(sx, sy, ex, ey, dragDurationSec, { jitterPx: 0, holdEndMs: 60 });
    await sdk.sleep(settleSec);

    cap = await sdk.capture(true);
    target = await o.findTarget({ step: i + 1, cap, lastDrag: { sx, sy, ex, ey, dx, dy } });
    if (target && target.found) {
      return { found: true, steps: i + 1, target };
    }
  }

  return { found: false, steps: stepsToRun, target: target || null };
}

module.exports = {
  buildSpiralVectors,
  panAndFind,
};
