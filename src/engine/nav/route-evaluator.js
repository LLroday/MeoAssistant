'use strict';

/**
 * GAP-97 Route Terrain Evaluator (`evaluateRouteTerrain`, `computePathStats`, `normalizeRouteStrokes`).
 *
 * Responsibility (Single Responsibility):
 *  - Objective A/B terrain evaluation of any polyline/stroke route over a TerrainGrid:
 *    coverageRatio, mean/p95/max |Δz|, steepSegmentCount, outOfBoundsCount, maxAnchorStartDistPx, flatnessScore.
 */

const { pointInPolygon, dist2d } = require('./route-planner');
const { DEFAULTS, num, clamp, round1, isTerrainGrid, buildTerrainGrid, gridZAtWorld } = require('./terrain-grid');

function normalizeStrokePoints(rawPoints) {
  const list = Array.isArray(rawPoints) ? rawPoints : [];
  const out = [];
  for (const p of list) {
    if (Array.isArray(p) && p.length >= 2) {
      const x = Number(p[0]);
      const y = Number(p[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const rec = { x, y };
        if (p.length >= 3 && Number.isFinite(Number(p[2]))) rec.z = Number(p[2]);
        out.push(rec);
      }
    } else if (p && typeof p === 'object') {
      const x = Number(p.x);
      const y = Number(p.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const rec = { x, y };
        if (Number.isFinite(Number(p.z))) rec.z = Number(p.z);
        out.push(rec);
      }
    }
  }
  return out;
}

/** Normalize any route shape (object with strokes / plain point array / stroke array) into strokes. */
function normalizeRouteStrokes(route) {
  if (!route) throw new Error('evaluateRouteTerrain 需要合法 route（{ strokes: [...] } 或航点数组）');
  if (Array.isArray(route)) {
    const first = route[0];
    const looksLikePoint = Array.isArray(first) || (first && typeof first === 'object' && ('x' in first));
    if (looksLikePoint) return [{ id: 'stroke-1', points: normalizeStrokePoints(route) }];
    return route.map((s, i) => ({
      id: s?.id || `stroke-${i + 1}`,
      name: s?.name || s?.label || '',
      anchor: s?.anchor,
      points: normalizeStrokePoints(s?.points),
    }));
  }
  if (Array.isArray(route.strokes)) {
    return route.strokes.map((s, i) => ({
      id: s?.id || `stroke-${i + 1}`,
      name: s?.name || s?.label || '',
      anchor: s?.anchor,
      points: normalizeStrokePoints(s?.points),
    }));
  }
  if (Array.isArray(route.points)) {
    return [{ id: 'stroke-1', points: normalizeStrokePoints(route.points) }];
  }
  throw new Error('evaluateRouteTerrain 需要 { strokes: [...] } 或航点数组');
}

/**
 * Path statistics measured ALONG the flown polyline (not just waypoint-to-waypoint, so a lazy
 * hand-drawn route cannot hide a cliff crossing inside one very long segment).
 *  - `steepSegmentCount` counts waypoint-to-waypoint segments containing at least one
 *    sub-step whose |Δz| exceeds `cliffThresholdZ`.
 *  - `meanAbsDeltaZ` / `p95AbsDeltaZ` / `maxAbsDeltaZ` are computed over sub-steps of at most
 *    `cellPx * 0.5`, so they are comparable across routes with different waypoint densities.
 */
function computePathStats(points, grid, cfg) {
  const cliffThresholdZ = cfg.cliffThresholdZ;
  const metersPerPixel = cfg.metersPerPixel;
  const boundaryPolygon = cfg.boundaryPolygon;
  const sampleStepPx = Math.max(4, grid.cellPx * 0.5);
  const deltas = [];
  let lengthPx = 0;
  let segmentCount = 0;
  let steepSegmentCount = 0;
  let outOfBoundsCount = 0;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (boundaryPolygon && !pointInPolygon(p.x, p.y, boundaryPolygon)) outOfBoundsCount += 1;
    if (i === 0) continue;
    const a = points[i - 1];
    const segLen = dist2d(a.x, a.y, p.x, p.y);
    lengthPx += segLen;
    segmentCount += 1;
    const substeps = Math.max(1, Math.ceil(segLen / sampleStepPx));
    let prevZ = gridZAtWorld(grid, a.x, a.y);
    let segSteep = false;
    for (let s = 1; s <= substeps; s += 1) {
      const t = s / substeps;
      const z = gridZAtWorld(grid, a.x + (p.x - a.x) * t, a.y + (p.y - a.y) * t);
      const dz = Math.abs(z - prevZ);
      prevZ = z;
      deltas.push(dz);
      if (dz > cliffThresholdZ) segSteep = true;
    }
    if (segSteep) steepSegmentCount += 1;
  }
  const sum = deltas.reduce((s, v) => s + v, 0);
  const sorted = deltas.slice().sort((a, b) => a - b);
  const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
  return {
    waypointCount: points.length,
    segmentCount,
    subStepCount: deltas.length,
    totalLengthPx: lengthPx,
    totalLengthMeters: metersPerPixel === null ? null : lengthPx * metersPerPixel,
    meanAbsDeltaZ: deltas.length ? sum / deltas.length : 0,
    p95AbsDeltaZ: p95,
    maxAbsDeltaZ: sorted.length ? sorted[sorted.length - 1] : 0,
    steepSegmentCount,
    outOfBoundsCount,
    deltas,
  };
}

function normalizeAnchorList(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const a of list) {
    const x = Number(a?.x);
    const y = Number(a?.y);
    if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y, id: a?.id ?? null, name: a?.name ?? null });
  }
  return out;
}

/**
 * Objectively evaluate ANY route on a terrain grid.
 *
 * @param {object|Array} route  `{ strokes: [{ points: [...] }] }` or a plain waypoint array
 * @param {object} terrainGrid  Result of buildTerrainGrid
 * @param {object} [opts]
 * @param {number} [opts.scanRadiusPx=360]     Coverage disc radius stamped along the route
 * @param {number} [opts.cliffThresholdZ]      Single-step |Δz| cliff threshold
 * @param {number} [opts.metersPerPixel]       World-scale conversion (null → unknown, meters reported as null)
 * @param {Array}  [opts.anchors]              Teleport/start anchors used to measure anchor start distance
 */
function evaluateRouteTerrain(route, terrainGrid, opts = {}) {
  if (!isTerrainGrid(terrainGrid)) {
    throw new Error('evaluateRouteTerrain 需要合法的 terrainGrid（请先调用 meo.nav.buildTerrainGrid）');
  }
  const grid = terrainGrid;
  const o = (opts && typeof opts === 'object') ? opts : {};
  const scanRadiusPx = Math.max(8, num(o.scanRadiusPx, DEFAULTS.scanRadiusPx));
  const cliffThresholdZ = Math.max(0.5, num(o.cliffThresholdZ, grid.cliffThresholdZ));
  const mp = Number(o.metersPerPixel ?? grid.metersPerPixel);
  const metersPerPixel = Number.isFinite(mp) && mp > 0 ? mp : null;
  const boundaryPolygon = o.boundaryPolygon !== undefined
    ? normalizePolygon(o.boundaryPolygon)
    : grid.boundaryPolygon;
  const anchors = normalizeAnchorList(o.anchors);

  const strokes = normalizeRouteStrokes(route);
  const { cols, rows, cellPx, cells, total } = grid;
  const walkable = cells.walkable;
  const isCliff = cells.isCliff;

  // Coverage disc stamping along every segment of every stroke.
  const covered = new Uint8Array(total);
  const radiusCells = Math.ceil(scanRadiusPx / cellPx);
  const stampPoint = (sx, sy) => {
    const gx0 = Math.floor(sx / cellPx);
    const gy0 = Math.floor(sy / cellPx);
    for (let gy = Math.max(0, gy0 - radiusCells); gy <= Math.min(rows - 1, gy0 + radiusCells); gy += 1) {
      const cy = gy * cellPx + cellPx / 2;
      for (let gx = Math.max(0, gx0 - radiusCells); gx <= Math.min(cols - 1, gx0 + radiusCells); gx += 1) {
        const i = gy * cols + gx;
        if (covered[i]) continue;
        const cx = gx * cellPx + cellPx / 2;
        if (dist2d(cx, cy, sx, sy) <= scanRadiusPx) covered[i] = 1;
      }
    }
  };

  const strokeStats = [];
  const allDeltas = [];
  let totalLengthPx = 0;
  let waypointCount = 0;
  let steepSegmentCount = 0;
  let outOfBoundsCount = 0;
  let maxAnchorStartDistPx = 0;
  let anchorStartKnown = false;

  for (const stroke of strokes) {
    const points = stroke.points;
    const st = computePathStats(points, grid, { cliffThresholdZ, metersPerPixel, boundaryPolygon });
    waypointCount += st.waypointCount;
    totalLengthPx += st.totalLengthPx;
    steepSegmentCount += st.steepSegmentCount;
    outOfBoundsCount += st.outOfBoundsCount;
    allDeltas.push(...st.deltas);

    // Stamp coverage along the dense polyline.
    const sampleStep = Math.max(4, cellPx * 0.5);
    for (let i = 0; i < points.length; i += 1) {
      const p = points[i];
      stampPoint(p.x, p.y);
      if (i === 0) continue;
      const a = points[i - 1];
      const segLen = dist2d(a.x, a.y, p.x, p.y);
      const steps = Math.max(1, Math.ceil(segLen / sampleStep));
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
        stampPoint(a.x + (p.x - a.x) * t, a.y + (p.y - a.y) * t);
      }
    }

    // Anchor start distance: nearest declared anchor (falls back to the stroke's own anchor).
    const ownAnchor = stroke.anchor && Number.isFinite(Number(stroke.anchor.x ?? stroke.anchor[0]))
      ? { x: Number(stroke.anchor.x ?? stroke.anchor[0]), y: Number(stroke.anchor.y ?? stroke.anchor[1]) }
      : null;
    const anchorSet = anchors.length > 0 ? anchors : (ownAnchor ? [ownAnchor] : []);
    let startDist = null;
    if (points.length > 0 && anchorSet.length > 0) {
      let best = Infinity;
      for (const a of anchorSet) {
        const d = dist2d(points[0].x, points[0].y, a.x, a.y);
        if (d < best) best = d;
      }
      if (Number.isFinite(best)) {
        startDist = best;
        anchorStartKnown = true;
        if (best > maxAnchorStartDistPx) maxAnchorStartDistPx = best;
      }
    }

    strokeStats.push({
      id: stroke.id,
      name: stroke.name || '',
      waypointCount: st.waypointCount,
      totalLengthPx: round1(st.totalLengthPx),
      totalLengthMeters: st.totalLengthMeters === null ? null : round1(st.totalLengthMeters),
      meanAbsDeltaZ: round1(st.meanAbsDeltaZ),
      maxAbsDeltaZ: round1(st.maxAbsDeltaZ),
      steepSegmentCount: st.steepSegmentCount,
      outOfBoundsCount: st.outOfBoundsCount,
      anchorStartDistPx: startDist === null ? null : round1(startDist),
    });
  }

  let eligible = 0;
  let coveredEligible = 0;
  for (let i = 0; i < total; i += 1) {
    if (walkable[i] !== 1 || isCliff[i] === 1) continue;
    eligible += 1;
    if (covered[i]) coveredEligible += 1;
  }
  const coverageRatio = eligible > 0 ? coveredEligible / eligible : 0;

  const sortedAll = allDeltas.slice().sort((a, b) => a - b);
  const meanAbsDeltaZ = allDeltas.length ? allDeltas.reduce((s, v) => s + v, 0) / allDeltas.length : 0;
  const p95AbsDeltaZ = sortedAll.length
    ? sortedAll[Math.min(sortedAll.length - 1, Math.floor(sortedAll.length * 0.95))]
    : 0;
  const maxAbsDeltaZ = sortedAll.length ? sortedAll[sortedAll.length - 1] : 0;
  const segmentCount = allDeltas.length;
  const inBoundsWaypoints = Math.max(0, waypointCount - outOfBoundsCount);

  // 0..100 composite flatness/tolerance score.
  let flatness = 100;
  flatness -= 35 * clamp(segmentCount > 0 ? steepSegmentCount / segmentCount : 1, 0, 1);
  flatness -= 25 * clamp(meanAbsDeltaZ / cliffThresholdZ, 0, 1);
  flatness -= 10 * clamp(maxAbsDeltaZ / (cliffThresholdZ * 2), 0, 1);
  flatness -= 15 * (1 - clamp(coverageRatio, 0, 1));
  flatness -= 10 * (waypointCount > 0 ? clamp(outOfBoundsCount / waypointCount, 0, 1) : 1);
  if (anchorStartKnown) flatness -= 5 * clamp(maxAnchorStartDistPx / scanRadiusPx, 0, 1);
  flatness = clamp(flatness, 0, 100);

  return {
    ok: true,
    strokeCount: strokes.length,
    waypointCount,
    segmentCount,
    totalLengthPx: round1(totalLengthPx),
    totalLengthMeters: metersPerPixel === null ? null : round1(totalLengthPx * metersPerPixel),
    coverageRatio: Math.round(coverageRatio * 10000) / 10000,
    coveredCells: coveredEligible,
    eligibleCells: eligible,
    meanAbsDeltaZ: round1(meanAbsDeltaZ),
    p95AbsDeltaZ: round1(p95AbsDeltaZ),
    maxAbsDeltaZ: round1(maxAbsDeltaZ),
    steepSegmentCount,
    outOfBoundsCount,
    maxAnchorStartDistPx: anchorStartKnown ? round1(maxAnchorStartDistPx) : null,
    flatnessScore: Math.round(flatness * 10) / 10,
    scanRadiusPx,
    cliffThresholdZ,
    metersPerPixel,
    strokes: strokeStats,
  };
}


module.exports = {
  normalizeStrokePoints,
  normalizeRouteStrokes,
  computePathStats,
  normalizeAnchorList,
  evaluateRouteTerrain,
};
