'use strict';

/**
 * Game-agnostic Spatial Target Projection & Radius Deduplication Utilities (GAP-04).
 *
 * Responsibility (Geometry / Perception Support):
 *  - Projects a 2D screen-space sighting (horizontal screen X + estimated distance + observer pose)
 *    into 2D world/map coordinates.
 *  - Deduplicates repeated sightings of the same spatial target across frames or overlapping routes.
 *  - Cross-genre: open-world resource/target mapping, RTS scouting, flight/drone surveys.
 */

function projectTarget(opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const playerX = Number(o.playerX ?? o.x ?? 0);
  const playerY = Number(o.playerY ?? o.y ?? 0);
  const headingDeg = Number(o.headingDeg ?? o.heading ?? 0);
  const screenX = Number(o.screenX);
  const screenWidth = Math.max(1, Number(o.screenWidth || 1920));
  const fovDeg = Math.max(10, Math.min(160, Number(o.fovDeg ?? 78)));
  const distanceMeters = Number(o.distanceMeters ?? o.distance ?? 0);
  const metersPerPixel = Math.max(0.0001, Number(o.metersPerPixel ?? 1));
  const distPx = o.distPx !== undefined
    ? Number(o.distPx)
    : (Number.isFinite(distanceMeters) && distanceMeters > 0 ? distanceMeters / metersPerPixel : 0);

  let offsetDeg = Number(o.offsetDeg);
  if (!Number.isFinite(offsetDeg)) {
    offsetDeg = Number.isFinite(screenX)
      ? ((screenX / screenWidth) - 0.5) * fovDeg
      : 0;
  }

  const worldBearingDeg = (((headingDeg + offsetDeg) % 360) + 360) % 360;
  const rad = worldBearingDeg * (Math.PI / 180);
  const x = playerX + Math.sin(rad) * distPx;
  const y = playerY - Math.cos(rad) * distPx;

  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
    bearingDeg: Math.round(worldBearingDeg * 10) / 10,
    offsetDeg: Math.round(offsetDeg * 10) / 10,
    distPx: Math.round(distPx * 10) / 10,
  };
}

function createSpatialDeduplicator(opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const defaultRadiusPx = Math.max(0, Number(o.minRadiusPx ?? o.radiusPx ?? 120));
  const items = [];

  const normRegion = (pt) => String(pt?.region ?? 'default');

  const findNearest = (pt) => {
    const x = Number(pt?.x);
    const y = Number(pt?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const reg = normRegion(pt);
    let best = null;
    let bestDist = Infinity;
    for (const it of items) {
      if (normRegion(it) !== reg) continue;
      const d = Math.hypot(x - it.x, y - it.y);
      if (d < bestDist) {
        bestDist = d;
        best = it;
      }
    }
    return best ? { item: best, distPx: Math.round(bestDist * 10) / 10 } : null;
  };

  return {
    get size() { return items.length; },

    isDuplicate(pt, radiusPx = defaultRadiusPx) {
      const near = findNearest(pt);
      return Boolean(near && near.distPx < Math.max(0, Number(radiusPx)));
    },

    add(pt, radiusPx = defaultRadiusPx) {
      const x = Number(pt?.x);
      const y = Number(pt?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { added: false, duplicate: false, reason: 'invalid_coordinates' };
      }
      const near = findNearest(pt);
      if (near && near.distPx < Math.max(0, Number(radiusPx))) {
        return { added: false, duplicate: true, nearest: near.item, distPx: near.distPx };
      }
      const entry = {
        ...pt,
        region: normRegion(pt),
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
      };
      items.push(entry);
      return { added: true, duplicate: false, item: entry, count: items.length };
    },

    findNearest,

    list(region = null) {
      if (region === null || region === undefined || region === '') return items.slice();
      return items.filter((it) => normRegion(it) === String(region));
    },

    clear() {
      items.length = 0;
    },
  };
}

module.exports = {
  projectTarget,
  createSpatialDeduplicator,
};
