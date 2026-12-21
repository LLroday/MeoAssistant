'use strict';

/**
 * GAP-113: Universal Big-Map Closed-Loop Viewport Focus Primitive (`meo.nav.focusMapCoord`).
 *
 * Strictly domain-agnostic orchestration for pan/zoomable world maps:
 *  1. Matches the current map viewport against a downscaled reference map image (`registerImage` +
 *     `matchInImage`), projecting any world coordinate `(target.x, target.y)` to exact screen `(sx, sy)`.
 *  2. Zoom-Band Lock (~5x faster): once a valid zoom scale is locked (or seeded via `hintScale`),
 *     subsequent steps test only 3 tight neighbor scales `[0.92s, s, 1.08s]` before falling back to
 *     the full `scales` sweep.
 *  3. True Wheel-Zoom Control: when the measured scale is outside `[minScale, maxScale]`, dispatches
 *     real mouse-wheel scroll steps (`sdk.scroll`) instead of blind horizontal drags.
 *  4. Closed-Loop Drag-Gain Calibration & Popup-Safe Dragging: drags from a clean empty area
 *     (`findEmptyRegion` or custom `dragFn`), verifies screen movement via `regionDiff`, auto-dismisses
 *     accidental popups on stalled drags, and updates an EMA `dragGain` from real `worldShift / dragPx`
 *     so targets converge inside `safeZone` in 1~2 moves.
 */

const { isStopError, sdkSleep } = require('../primitives');

function finiteOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function defaultScalesList() {
  const out = [];
  for (let s = 0.14; s <= 0.461; s += 0.02) out.push(Number(s.toFixed(2)));
  return out;
}

function parseScales(raw) {
  if (Array.isArray(raw)) {
    const nums = raw.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (nums.length > 0) return nums;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const nums = raw.split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0);
    if (nums.length > 0) return nums;
  }
  return defaultScalesList();
}

function formatScales(arr) {
  return arr.map((n) => Number(n).toFixed(3).replace(/0+$/, '').replace(/\.$/, '')).join(',');
}

async function focusMapCoord(sdk, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const target = o.target && typeof o.target === 'object' ? o.target : null;
  const targetX = Number(target?.x);
  const targetY = Number(target?.y);
  if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) {
    throw new Error('meo.nav.focusMapCoord 需要有效的 target: { x, y } 世界坐标');
  }
  const mapKey = String(o.mapKey || '').trim();
  const dataPath = String(o.dataPath || '').trim();
  if (!mapKey && !dataPath) {
    throw new Error('meo.nav.focusMapCoord 必须提供 mapKey 或 dataPath（用于配准的大地图底图）');
  }
  const effectiveKey = mapKey || `map_focus_${dataPath.replace(/[^a-zA-Z0-9_]+/g, '_')}`;
  const downscaleFactor = Math.max(1, finiteOr(o.downscaleFactor, 8));
  const W = Math.max(320, Math.round(finiteOr(o.screenWidth, 1920)));
  const H = Math.max(240, Math.round(finiteOr(o.screenHeight, 1080)));
  const scales = parseScales(o.scales);
  const minScale = Math.max(0.02, finiteOr(o.minScale, 0.08));
  const maxScale = Math.max(minScale, finiteOr(o.maxScale, 0.38));
  const threshold = clamp(finiteOr(o.threshold, 0.28), 0.05, 0.99);
  const minAcceptScore = clamp(finiteOr(o.minAcceptScore, 0.50), threshold, 0.99);
  const feature = String(o.feature || 'color').trim() || 'color';
  const maxSteps = Math.max(1, Math.min(20, Math.round(finiteOr(o.maxSteps, 10))));
  // Hard ceiling for the progress-aware budget below: a far target needs more pans than maxSteps
  // allows (each pan is capped by maxDragX/Y), so the budget grows while the target keeps getting closer.
  const maxTotalSteps = Math.max(maxSteps, Math.min(60, Math.round(finiteOr(o.maxTotalSteps, 40))));
  const maxZoomSteps = Math.max(0, Math.min(8, Math.round(finiteOr(o.maxZoomSteps, 4))));
  const zoomWheelStep = Math.max(1, Math.min(12, Math.round(finiteOr(o.zoomWheelStep, 3))));
  const maxDragX = Math.max(60, Math.round(finiteOr(o.maxDragX, Math.round(W * 0.28))));
  const maxDragY = Math.max(60, Math.round(finiteOr(o.maxDragY, Math.round(H * 0.32))));
  const minDragDiff = Math.max(0.1, finiteOr(o.minDragDiff, 2.0));
  const dragDurationSec = clamp(finiteOr(o.dragDurationSec, 0.34), 0.1, 1.5);
  const afterDragSleepSec = clamp(finiteOr(o.afterDragSleepSec, 0.36), 0.05, 2.0);
  const afterZoomSleepSec = clamp(finiteOr(o.afterZoomSleepSec, 0.35), 0.05, 2.0);
  const templateWFrac = clamp(finiteOr(o.templateWFrac, 0.42), 0.15, 0.85);
  const templateHFrac = clamp(finiteOr(o.templateHFrac, 0.48), 0.15, 0.85);

  const safeZone = o.safeZone && typeof o.safeZone === 'object'
    ? {
      minX: Math.round(finiteOr(o.safeZone.minX, W * 0.20)),
      maxX: Math.round(finiteOr(o.safeZone.maxX, W * 0.72)),
      minY: Math.round(finiteOr(o.safeZone.minY, H * 0.18)),
      maxY: Math.round(finiteOr(o.safeZone.maxY, H * 0.78)),
    }
    : {
      minX: Math.round(W * 0.20),
      maxX: Math.round(W * 0.72),
      minY: Math.round(H * 0.18),
      maxY: Math.round(H * 0.78),
    };
  const aimX = Math.round((safeZone.minX + safeZone.maxX) * 0.5);
  const aimY = Math.round((safeZone.minY + safeZone.maxY) * 0.5);

  const dryRun = Boolean(o.dryRun);
  const startedAt = Date.now();
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mapKey: effectiveKey,
      target: { x: targetX, y: targetY },
      sx: aimX,
      sy: aimY,
      scale: finiteOr(o.hintScale, scales[Math.floor(scales.length / 2)]),
      score: 1,
      steps: 0,
      drags: 0,
      zooms: 0,
      dragGain: 1,
      elapsedMs: Date.now() - startedAt,
    };
  }

  if (dataPath && typeof sdk.registerImage === 'function') {
    await sdk.registerImage(effectiveKey, { dataPath });
  }

  const pw = Math.round(W * templateWFrac);
  const ph = Math.round(H * templateHFrac);
  const px = Math.round(W * 0.5 - pw * 0.5);
  const py = Math.round(H * 0.5 - ph * 0.5);
  const templateRegion = `${px},${py},${pw},${ph}`;
  const diffRegion = `${Math.round(W * 0.22)},${Math.round(H * 0.20)},${Math.round(W * 0.54)},${Math.round(H * 0.56)}`;

  let lockedScale = Number.isFinite(Number(o.hintScale)) && Number(o.hintScale) > 0
    ? Number(o.hintScale)
    : null;
  let dragGain = clamp(finiteOr(o.initialDragGain, 1.0), 0.4, 2.5);
  let drags = 0;
  let zooms = 0;
  let steps = 0;
  let lastLoc = null;
  let prevWorldCenter = null;
  let prevDragCmd = null;

  const customDrag = typeof o.dragFn === 'function' ? o.dragFn : null;
  const onLocateFailed = typeof o.onLocateFailed === 'function' ? o.onLocateFailed : null;

  const locateOnce = async () => {
    await sdk.capture(true);
    let m = null;
    if (lockedScale !== null) {
      const tight = [lockedScale * 0.92, lockedScale, lockedScale * 1.08]
        .filter((s) => s >= Math.min(...scales) * 0.85 && s <= Math.max(...scales) * 1.15);
      if (tight.length > 0) {
        m = await sdk.matchInImage(effectiveKey, {
          fresh: false,
          templateRegion,
          scales: formatScales(tight),
          threshold,
          feature,
        }).catch(() => null);
      }
    }
    if (!m || !m.found || Number(m.score || 0) < minAcceptScore) {
      m = await sdk.matchInImage(effectiveKey, {
        fresh: false,
        templateRegion,
        scales: formatScales(scales),
        threshold,
        feature,
      }).catch(() => null);
    }
    if (!m || !m.found) return null;
    const worldCx = Number(m.centerX) * downscaleFactor;
    const worldCy = Number(m.centerY) * downscaleFactor;
    const wps = Number(m.scale) * downscaleFactor;
    if (!Number.isFinite(worldCx) || !Number.isFinite(worldCy) || !Number.isFinite(wps) || wps <= 0) return null;
    const sx = Math.round(W * 0.5 + (targetX - worldCx) / wps);
    const sy = Math.round(H * 0.5 + (targetY - worldCy) / wps);
    return {
      sx,
      sy,
      worldCx,
      worldCy,
      wps,
      scale: Number(m.scale),
      score: Number(m.score || 0),
    };
  };

  const performSafeDrag = async (moveX, moveY) => {
    if (customDrag) {
      const ok = await customDrag(moveX, moveY, { sdk, W, H });
      return ok !== false;
    }
    const tried = new Set();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (typeof sdk.checkStop === 'function') sdk.checkStop();
      const beforeCap = await sdk.capture(true);
      let startX = aimX;
      let startY = aimY;
      let endX = clamp(startX + moveX, 40, W - 40);
      let endY = clamp(startY + moveY, 40, H - 40);
      if (typeof sdk.vision?.findEmptyRegion === 'function') {
        const emptyRes = await sdk.vision.findEmptyRegion({
          fresh: false,
          dragDx: moveX,
          dragDy: moveY,
          excludeKeys: Array.from(tried),
        }).catch(() => null);
        const pick = emptyRes?.best;
        if (pick) {
          tried.add(pick.key);
          startX = pick.x;
          startY = pick.y;
          endX = pick.endX;
          endY = pick.endY;
        }
      }
      await sdk.drag(startX, startY, endX, endY, dragDurationSec, 'left', { linear: true, jitterPx: 0, holdEndMs: 110 });
      await sdkSleep(sdk, afterDragSleepSec);
      const afterCap = await sdk.capture(true);
      if (typeof sdk.regionDiff === 'function' && beforeCap?.captureId && afterCap?.captureId) {
        const diff = await sdk.regionDiff(beforeCap.captureId, afterCap.captureId, diffRegion).catch(() => null);
        if (Number(diff?.meanDiff ?? 0) >= minDragDiff) return true;
        // Drag stalled — dismiss any accidental side drawer/popup on empty area before retrying
        if (typeof sdk.vision?.findEmptyRegion === 'function') {
          const dismiss = await sdk.vision.findEmptyRegion({ fresh: false, excludeKeys: Array.from(tried) }).catch(() => null);
          if (dismiss?.best) {
            await sdk.click(dismiss.best.x, dismiss.best.y, { hold: 0.05 });
            await sdkSleep(sdk, 0.25);
          }
        }
      } else {
        return true;
      }
    }
    return false;
  };

  let stepBudget = maxSteps;
  let lastAimDist = null;
  for (let step = 0; step < stepBudget; step += 1) {
    if (typeof sdk.checkStop === 'function') sdk.checkStop();
    steps = step + 1;
    const loc = await locateOnce();

    if (!loc || loc.score < minAcceptScore) {
      lockedScale = null;
      prevWorldCenter = null;
      prevDragCmd = null;
      if (onLocateFailed) {
        try {
          const recovered = await onLocateFailed({ sdk, step, loc, target: { x: targetX, y: targetY } });
          if (recovered === false) break;
          continue;
        } catch (e) {
          if (isStopError(e)) throw e;
        }
      }
      await performSafeDrag(Math.round(W * 0.08), 0);
      drags += 1;
      continue;
    }

    lastLoc = loc;
    lockedScale = loc.scale;

    // Online drag-gain calibration from previous drag displacement
    if (prevWorldCenter && prevDragCmd) {
      const actualWorldDx = prevWorldCenter.worldCx - loc.worldCx;
      const actualWorldDy = prevWorldCenter.worldCy - loc.worldCy;
      const actualWorldDist = Math.hypot(actualWorldDx, actualWorldDy);
      const expectedWorldDist = Math.hypot(prevDragCmd.moveX, prevDragCmd.moveY) * loc.wps;
      if (expectedWorldDist >= 120 && actualWorldDist >= 40) {
        const sampleGain = clamp(expectedWorldDist / actualWorldDist, 0.4, 2.5);
        dragGain = Math.round((dragGain * 0.55 + sampleGain * 0.45) * 1000) / 1000;
      }
      prevWorldCenter = null;
      prevDragCmd = null;
    }

    // Zoom control: if zoomed out too far or zoomed in too tight, wheel-zoom directly instead of dragging
    if (loc.scale > maxScale && zooms < maxZoomSteps && typeof sdk.scroll === 'function') {
      zooms += 1;
      lockedScale = null;
      await sdk.scroll(aimX, aimY, zoomWheelStep);
      await sdkSleep(sdk, afterZoomSleepSec);
      continue;
    }
    if (loc.scale < minScale && zooms < maxZoomSteps && typeof sdk.scroll === 'function') {
      zooms += 1;
      lockedScale = null;
      await sdk.scroll(aimX, aimY, -zoomWheelStep);
      await sdkSleep(sdk, afterZoomSleepSec);
      continue;
    }

    // Target already inside clickable safe zone!
    if (loc.sx >= safeZone.minX && loc.sx <= safeZone.maxX && loc.sy >= safeZone.minY && loc.sy <= safeZone.maxY) {
      return {
        ok: true,
        mapKey: effectiveKey,
        target: { x: targetX, y: targetY },
        sx: loc.sx,
        sy: loc.sy,
        worldCx: Math.round(loc.worldCx),
        worldCy: Math.round(loc.worldCy),
        scale: loc.scale,
        score: Math.round(loc.score * 1000) / 1000,
        steps,
        drags,
        zooms,
        dragGain,
        stepBudget,
        elapsedMs: Date.now() - startedAt,
      };
    }

    // Progress-aware budget: while each located step brings the target closer, make sure enough
    // steps remain for the pans still needed (+2 spare). Stalled or regressing steps never extend it.
    const aimDx = aimX - loc.sx;
    const aimDy = aimY - loc.sy;
    const aimDist = Math.hypot(aimDx, aimDy);
    // "Closer" means at least a quarter of a full pan gained since the last locate (a far target
    // only shrinks by a few percent per pan, so a relative threshold would never fire).
    if (lastAimDist !== null && lastAimDist - aimDist >= 0.25 * Math.min(maxDragX, maxDragY)) {
      const pansNeeded = Math.ceil(Math.max(
        Math.abs(aimDx) * dragGain / maxDragX,
        Math.abs(aimDy) * dragGain / maxDragY,
      ));
      stepBudget = Math.max(stepBudget, Math.min(maxTotalSteps, step + 1 + pansNeeded + 2));
    }
    lastAimDist = aimDist;

    // Pan smoothly towards aim center using calibrated drag gain
    const rawMoveX = (aimX - loc.sx) * dragGain;
    const rawMoveY = (aimY - loc.sy) * dragGain;
    const moveX = clamp(Math.round(rawMoveX), -maxDragX, maxDragX);
    const moveY = clamp(Math.round(rawMoveY), -maxDragY, maxDragY);
    prevWorldCenter = { worldCx: loc.worldCx, worldCy: loc.worldCy };
    prevDragCmd = { moveX, moveY };
    drags += 1;
    await performSafeDrag(moveX, moveY);
  }

  return {
    ok: false,
    reason: lastLoc ? 'max_steps_exceeded' : 'map_locate_failed',
    mapKey: effectiveKey,
    target: { x: targetX, y: targetY },
    sx: lastLoc ? lastLoc.sx : null,
    sy: lastLoc ? lastLoc.sy : null,
    scale: lastLoc ? lastLoc.scale : null,
    score: lastLoc ? Math.round(lastLoc.score * 1000) / 1000 : 0,
    steps,
    drags,
    zooms,
    dragGain,
    stepBudget,
    elapsedMs: Date.now() - startedAt,
  };
}

module.exports = {
  focusMapCoord,
};
