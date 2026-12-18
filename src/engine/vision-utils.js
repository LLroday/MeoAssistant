'use strict';

/**
 * Generic game-agnostic empty-terrain / icon-free point finder.
 * Scans a candidate grid inside the active capture to locate spots free of
 * bright UI outlines, bubble icons, and badge text — ideal for safe map panning
 * or clicking empty canvas areas without accidentally triggering UI popups.
 */
async function findEmptyRegion(sdk, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const cap = await sdk.capture(o.fresh === true);
  const physW = Number(o.width || cap?.width || 1920);
  const physH = Number(o.height || cap?.height || 1080);
  const cs = typeof sdk.window?.getCoordSpace === 'function' ? sdk.window.getCoordSpace() : null;
  const activeCs = Boolean(cs && cs.active && cs.refWidth > 0 && cs.refHeight > 0 && cs.sx > 0 && cs.sy > 0);
  const W = activeCs ? Number(cs.refWidth) : physW;
  const H = activeCs ? Number(cs.refHeight) : physH;
  const toPhysX = (lx) => (activeCs ? Math.round(Number(cs.ox || 0) + lx * cs.sx) : Math.round(lx));
  const toPhysY = (ly) => (activeCs ? Math.round(Number(cs.oy || 0) + ly * cs.sy) : Math.round(ly));

  const minX = Math.round(o.clampMinX ?? W * 0.12);
  const maxX = Math.round(o.clampMaxX ?? W * 0.84);
  const minY = Math.round(o.clampMinY ?? H * 0.14);
  const maxY = Math.round(o.clampMaxY ?? H * 0.84);

  const dragDx = Number(o.dragDx || 0);
  const dragDy = Number(o.dragDy || 0);
  const desiredLen = Math.hypot(dragDx, dragDy);
  const boxSize = Math.max(32, Math.min(240, Math.round(Number(o.boxSize || Math.min(W, H) * 0.08))));
  const half = Math.round(boxSize / 2);
  const maxCleanPx = Math.max(0, Number(o.maxCleanPx ?? 12));

  const gridX = Array.isArray(o.gridX) && o.gridX.length ? o.gridX : [0.22, 0.35, 0.48, 0.61, 0.74];
  const gridY = Array.isArray(o.gridY) && o.gridY.length ? o.gridY : [0.24, 0.40, 0.56, 0.72];
  const excludeKeys = o.excludeKeys instanceof Set
    ? o.excludeKeys
    : new Set(Array.isArray(o.excludeKeys) ? o.excludeKeys : []);
  const excludePoints = Array.isArray(o.excludePoints) ? o.excludePoints : [];
  const excludeRadius = Math.max(10, Number(o.excludeRadius ?? boxSize * 0.75));

  const candidates = [];
  for (const fx of gridX) {
    for (const fy of gridY) {
      const key = `${fx},${fy}`;
      if (excludeKeys.has(key)) continue;
      const cx = fx <= 1 ? Math.round(W * fx) : Math.round(fx);
      const cy = fy <= 1 ? Math.round(H * fy) : Math.round(fy);
      if (cx < minX || cx > maxX || cy < minY || cy > maxY) continue;
      if (excludePoints.some((ep) => Math.hypot((ep.x ?? ep[0]) - cx, (ep.y ?? ep[1]) - cy) < excludeRadius)) {
        continue;
      }

      const endX = Math.max(minX, Math.min(maxX, Math.round(cx + dragDx)));
      const endY = Math.max(minY, Math.min(maxY, Math.round(cy + dragDy)));
      const actualDx = endX - cx;
      const actualDy = endY - cy;
      const actualLen = Math.hypot(actualDx, actualDy);
      if (desiredLen > 10 && actualLen < Math.min(120, desiredLen * 0.45)) continue;

      const rx = Math.max(0, Math.min(W - boxSize, cx - half));
      const ry = Math.max(0, Math.min(H - boxSize, cy - half));
      const pRx = Math.max(0, Math.min(physW - 1, toPhysX(rx)));
      const pRy = Math.max(0, Math.min(physH - 1, toPhysY(ry)));
      const pBw = Math.max(8, Math.min(physW - pRx, activeCs ? Math.round(boxSize * cs.sx) : boxSize));
      const pBh = Math.max(8, Math.min(physH - pRy, activeCs ? Math.round(boxSize * cs.sy) : boxSize));
      const reg = `${pRx},${pRy},${pBw},${pBh}`;

      const white = await sdk.hsvBlobAnalyze({
        fresh: false,
        region: reg,
        hsvSpace: 'opencv',
        hMin: 0, hMax: 180,
        sMin: 0, sMax: Number(o.whiteMaxS ?? 115),
        vMin: Number(o.whiteMinV ?? 200), vMax: 255,
        minArea: 1,
        computeHeading: false,
      });
      const gold = await sdk.hsvBlobAnalyze({
        fresh: false,
        region: reg,
        hsvSpace: 'opencv',
        hMin: 8, hMax: 38,
        sMin: Number(o.goldMinS ?? 110), sMax: 255,
        vMin: Number(o.goldMinV ?? 170), vMax: 255,
        minArea: 1,
        computeHeading: false,
      });
      const whitePx = Number(white?.matchedPixels || 0);
      const goldPx = Number(gold?.matchedPixels || 0);
      const iconPx = whitePx + goldPx;
      candidates.push({
        key,
        x: cx,
        y: cy,
        endX,
        endY,
        actualDx,
        actualDy,
        actualLen: Math.round(actualLen),
        whitePx,
        goldPx,
        iconPx,
      });
    }
  }

  candidates.sort((a, b) => {
    const aClean = a.iconPx <= maxCleanPx ? 0 : 1;
    const bClean = b.iconPx <= maxCleanPx ? 0 : 1;
    if (aClean !== bClean) return aClean - bClean;
    if (aClean === 0 && bClean === 0 && desiredLen > 10) return b.actualLen - a.actualLen;
    return a.iconPx - b.iconPx;
  });

  const best = candidates[0] || null;
  return {
    ok: Boolean(best),
    best,
    candidates,
  };
}

module.exports = { findEmptyRegion };
