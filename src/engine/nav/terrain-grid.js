'use strict';

/**
 * GAP-97 Terrain Grid & Boundary Geometry Module (`buildTerrainGrid`, `snapToWalkableCell`, `segmentCrossesPolygon`).
 *
 * Responsibility (Single Responsibility):
 *  - Build a regular 2D walkable / elevation / slope / roughness / cliff cost grid from a world
 *    boundary polygon, avoid zones and optional 3D elevation samples (harmonic relaxation fill).
 *  - Pure spatial geometry helpers with zero dependency on OS windowing, keys, or game specifics.
 */

const { createNoGoField, pointInPolygon, dist2d } = require('./route-planner');

const DEFAULTS = {
  cellPx: 64,
  cliffThresholdZ: 22,
  maxRoughSpread: 28,
  fillRadiusCells: 3,
  scanRadiusPx: 360,
  slopeWeight: 4.0,
  cliffPenalty: 80,
  cliffHeightWeight: 0.5,
  maxStrokeLengthPx: 4200,
  minStrokeTargets: 2,
  smoothPasses: 1,
  maxSegmentPx: 110,
  cornerRoundDeg: 50,
};

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

/** Accepts a positive number, "WxH" / "W,H" string, or { width, height }. */
function normalizeWorldSize(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const w = Number(raw.width ?? raw.w ?? raw.size ?? 0);
    const h = Number(raw.height ?? raw.h ?? raw.size ?? 0);
    if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) return { width: w, height: h };
    return null;
  }
  if (typeof raw === 'string') {
    const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*[x×*,]\s*(\d+(?:\.\d+)?)$/i);
    if (m) {
      const w = Number(m[1]);
      const h = Number(m[2]);
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  }
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return { width: n, height: n };
  return null;
}

function normalizePolygon(raw) {
  if (!Array.isArray(raw) || raw.length < 3) return null;
  const pts = raw
    .map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p?.x), Number(p?.y)]))
    .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  return pts.length >= 3 ? pts : null;
}

function isTerrainGrid(value) {
  return Boolean(value && typeof value === 'object' && value.cells && Number(value.cols) > 0 && Number(value.rows) > 0);
}

/**
 * Build a regular 2D terrain grid.
 *
 * @param {object} opts
 * @param {number|string|object} opts.worldSize  World extent (square px / "WxH" / { width, height })
 * @param {number} [opts.cellPx=64]              Grid cell edge in world px
 * @param {Array}  [opts.boundaryPolygon]        Walkable world boundary polygon (>= 3 points)
 * @param {Array}  [opts.elevationSamples]       3D point cloud [{ x, y, z, spread? }]
 * @param {Array}  [opts.avoidZones]             No-go zones (circle / polygon), see createNoGoField
 * @param {number} [opts.cliffThresholdZ=22]     Neighbour max |Δz| above which a cell counts as a cliff
 * @param {number} [opts.maxRoughSpread=28]      Local elevation roughness above which a cell counts as a cliff
 * @param {number} [opts.fillRadiusCells=3]      Neighbourhood radius (cells) for mean `z` interpolation
 */
function buildTerrainGrid(opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const worldSize = normalizeWorldSize(o.worldSize);
  if (!worldSize) {
    throw new Error('meo.nav.buildTerrainGrid 需要合法 worldSize（正数、"WxH" 字符串或 { width, height }）');
  }
  const cellPx = Number(o.cellPx ?? DEFAULTS.cellPx);
  if (!Number.isFinite(cellPx) || cellPx <= 0) {
    throw new Error('meo.nav.buildTerrainGrid 的 cellPx 必须为正数');
  }
  const cols = Math.max(1, Math.ceil(worldSize.width / cellPx));
  const rows = Math.max(1, Math.ceil(worldSize.height / cellPx));
  const total = cols * rows;
  if (total > 4_000_000) {
    throw new Error(`meo.nav.buildTerrainGrid 栅格过大（${cols}x${rows} = ${total} 格），请增大 cellPx 或缩小 worldSize`);
  }

  let boundaryPolygon = null;
  if (o.boundaryPolygon !== undefined && o.boundaryPolygon !== null) {
    boundaryPolygon = normalizePolygon(o.boundaryPolygon);
    if (!boundaryPolygon) {
      throw new Error('meo.nav.buildTerrainGrid 的 boundaryPolygon 必须为 >= 3 个有限坐标点构成的多边形');
    }
  }
  const avoidZonesRaw = Array.isArray(o.avoidZones) ? o.avoidZones : [];
  const avoidField = createNoGoField(avoidZonesRaw);
  const cliffThresholdZ = Math.max(0.5, num(o.cliffThresholdZ, DEFAULTS.cliffThresholdZ));
  const maxRoughSpread = Math.max(0.5, num(o.maxRoughSpread, DEFAULTS.maxRoughSpread));
  const fillRadiusCells = Math.max(0, Math.round(num(o.fillRadiusCells, DEFAULTS.fillRadiusCells)));

  const walkable = new Uint8Array(total);
  const zArr = new Float64Array(total).fill(NaN);
  const spreadArr = new Float32Array(total);
  const sampled = new Uint8Array(total);
  const slope = new Float32Array(total);
  const roughness = new Float32Array(total);
  const isCliff = new Uint8Array(total);

  // 1) Walkability: inside boundary polygon (if any) AND outside every avoid zone.
  for (let gy = 0; gy < rows; gy += 1) {
    const cy = gy * cellPx + cellPx / 2;
    for (let gx = 0; gx < cols; gx += 1) {
      const cx = gx * cellPx + cellPx / 2;
      const idx = gy * cols + gx;
      let ok = true;
      if (boundaryPolygon && !pointInPolygon(cx, cy, boundaryPolygon)) ok = false;
      if (ok && avoidField.zones.length > 0 && avoidField.contains(cx, cy)) ok = false;
      walkable[idx] = ok ? 1 : 0;
    }
  }

  // 2) Elevation: mean of all samples falling inside a cell (+ max sample spread).
  const samples = Array.isArray(o.elevationSamples) ? o.elevationSamples : [];
  const zSum = new Float64Array(total);
  const zCount = new Int32Array(total);
  const spreadMax = new Float32Array(total);
  for (const s of samples) {
    const sx = Number(s?.x);
    const sy = Number(s?.y);
    const sz = Number(s?.z);
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)) {
      throw new Error('meo.nav.buildTerrainGrid 的 elevationSamples 每项必须含有限 x / y / z');
    }
    const gx = clamp(Math.floor(sx / cellPx), 0, cols - 1);
    const gy = clamp(Math.floor(sy / cellPx), 0, rows - 1);
    const idx = gy * cols + gx;
    zSum[idx] += sz;
    zCount[idx] += 1;
    const sp = Number(s?.spread);
    if (Number.isFinite(sp) && sp > spreadMax[idx]) spreadMax[idx] = sp;
  }

  const known = new Uint8Array(total);
  let knownCount = 0;
  for (let i = 0; i < total; i += 1) {
    if (zCount[i] > 0) {
      zArr[i] = zSum[i] / zCount[i];
      spreadArr[i] = spreadMax[i];
      sampled[i] = 1;
      known[i] = 1;
      knownCount += 1;
    }
  }

  // 3) Mean neighbourhood interpolation inside `fillRadiusCells` rings (order independent per ring).
  for (let ring = 1; ring <= fillRadiusCells && knownCount < total; ring += 1) {
    const src = known.slice();
    for (let gy = 0; gy < rows; gy += 1) {
      for (let gx = 0; gx < cols; gx += 1) {
        const idx = gy * cols + gx;
        if (src[idx]) continue;
        let sum = 0;
        let cnt = 0;
        let spread = 0;
        for (let dy = -ring; dy <= ring; dy += 1) {
          for (let dx = -ring; dx <= ring; dx += 1) {
            if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
            const ax = gx + dx;
            const ay = gy + dy;
            if (ax < 0 || ay < 0 || ax >= cols || ay >= rows) continue;
            const nIdx = ay * cols + ax;
            if (!src[nIdx]) continue;
            sum += zArr[nIdx];
            cnt += 1;
            if (spreadArr[nIdx] > spread) spread = spreadArr[nIdx];
          }
        }
        if (cnt > 0) {
          zArr[idx] = sum / cnt;
          spreadArr[idx] = spread;
          known[idx] = 1;
          knownCount += 1;
        }
      }
    }
  }

  // 4) Remaining holes: dilate from the nearest known cells so the grid carries no NaN gaps.
  let guard = 0;
  while (knownCount < total && guard < 512) {
    guard += 1;
    const src = known.slice();
    let filled = 0;
    for (let gy = 0; gy < rows; gy += 1) {
      for (let gx = 0; gx < cols; gx += 1) {
        const idx = gy * cols + gx;
        if (src[idx]) continue;
        let sum = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            if (dx === 0 && dy === 0) continue;
            const ax = gx + dx;
            const ay = gy + dy;
            if (ax < 0 || ay < 0 || ax >= cols || ay >= rows) continue;
            const nIdx = ay * cols + ax;
            if (!src[nIdx]) continue;
            sum += zArr[nIdx];
            cnt += 1;
          }
        }
        if (cnt > 0) {
          zArr[idx] = sum / cnt;
          known[idx] = 1;
          knownCount += 1;
          filled += 1;
        }
      }
    }
    if (filled === 0) break;
  }
  for (let i = 0; i < total; i += 1) {
    if (!Number.isFinite(zArr[i])) zArr[i] = 0;
  }

  // 5) Harmonic relaxation on interpolated (unsampled) cells: spreads the elevation gradient smoothly
  //    across data holes so two fill fronts never meet in an artificial cliff step.
  const relaxIterations = Math.max(0, Math.round(num(o.relaxIterations, 30)));
  if (samples.length > 0 && relaxIterations > 0 && knownCount > 0) {
    let anyUnsampled = false;
    for (let i = 0; i < total; i += 1) {
      if (!sampled[i]) { anyUnsampled = true; break; }
    }
    if (anyUnsampled) {
      for (let iter = 0; iter < relaxIterations; iter += 1) {
        for (let gy = 0; gy < rows; gy += 1) {
          for (let gx = 0; gx < cols; gx += 1) {
            const idx = gy * cols + gx;
            if (sampled[idx]) continue;
            let sum = 0;
            let cnt = 0;
            for (let dy = -1; dy <= 1; dy += 1) {
              for (let dx = -1; dx <= 1; dx += 1) {
                if (dx === 0 && dy === 0) continue;
                const ax = gx + dx;
                const ay = gy + dy;
                if (ax < 0 || ay < 0 || ax >= cols || ay >= rows) continue;
                sum += zArr[ay * cols + ax];
                cnt += 1;
              }
            }
            if (cnt > 0) zArr[idx] = sum / cnt;
          }
        }
      }
    }
  }

  const hasElevation = samples.length > 0;

  // 5) Slope / roughness / cliff flags from the (now complete) elevation field.
  for (let gy = 0; gy < rows; gy += 1) {
    for (let gx = 0; gx < cols; gx += 1) {
      const idx = gy * cols + gx;
      const z0 = zArr[idx];
      let maxDiff = 0;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const ax = gx + dx;
          const ay = gy + dy;
          if (ax < 0 || ay < 0 || ax >= cols || ay >= rows) continue;
          const nz = zArr[ay * cols + ax];
          const d = Math.abs(z0 - nz);
          if (d > maxDiff) maxDiff = d;
          if (nz < minZ) minZ = nz;
          if (nz > maxZ) maxZ = nz;
        }
      }
      slope[idx] = maxDiff;
      const range = (maxZ >= minZ) ? (maxZ - minZ) : 0;
      const rough = Math.max(spreadArr[idx], range);
      roughness[idx] = rough;
      isCliff[idx] = (walkable[idx] && (maxDiff > cliffThresholdZ || rough > maxRoughSpread)) ? 1 : 0;
    }
  }

  const idxOf = (gx, gy) => {
    const gxi = Math.round(Number(gx));
    const gyi = Math.round(Number(gy));
    if (!Number.isFinite(gxi) || !Number.isFinite(gyi)) return -1;
    if (gxi < 0 || gyi < 0 || gxi >= cols || gyi >= rows) return -1;
    return gyi * cols + gxi;
  };

  const grid = {
    worldSize,
    cellPx,
    cols,
    rows,
    total,
    boundaryPolygon,
    avoidZones: avoidZonesRaw,
    cliffThresholdZ,
    maxRoughSpread,
    fillRadiusCells,
    hasElevation,
    cells: { walkable, z: zArr, spread: spreadArr, sampled, slope, roughness, isCliff },
    /** cell index of a world coordinate (clamped into the grid), -1 when outside the grid */
    cellIndexAt(x, y) {
      const gx = Math.floor(Number(x) / cellPx);
      const gy = Math.floor(Number(y) / cellPx);
      if (!Number.isFinite(gx) || !Number.isFinite(gy)) return -1;
      if (gx < 0 || gy < 0 || gx >= cols || gy >= rows) return -1;
      return gy * cols + gx;
    },
    cellCenter(gx, gy) {
      return { x: gx * cellPx + cellPx / 2, y: gy * cellPx + cellPx / 2 };
    },
    indexOf: idxOf,
    isWalkable(gx, gy) {
      const i = idxOf(gx, gy);
      return i >= 0 && walkable[i] === 1;
    },
    isCliff(gx, gy) {
      const i = idxOf(gx, gy);
      return i >= 0 && isCliff[i] === 1;
    },
    /** combined per-cell traversal cost multiplier (Infinity outside the walkable region) */
    cost(gx, gy) {
      const i = idxOf(gx, gy);
      if (i < 0 || walkable[i] !== 1) return Infinity;
      return 1
        + (slope[i] / cliffThresholdZ)
        + 0.5 * (roughness[i] / maxRoughSpread)
        + (isCliff[i] ? 10 : 0);
    },
    /** raw elevation at a world coordinate (0 when the grid carries no elevation data) */
    zAt(x, y) {
      const i = grid.cellIndexAt(x, y);
      if (i < 0) return 0;
      const z = zArr[i];
      return Number.isFinite(z) ? z : 0;
    },
  };

  return grid;
}

function gridZAtWorld(grid, x, y) {
  return grid.zAt(x, y);
}

/** Snap a world coordinate onto the nearest walkable cell (ring search). */
function snapToWalkableCell(grid, x, y, maxRing = 3) {
  const { cols, rows, cellPx, cells } = grid;
  const gx = clamp(Math.floor(Number(x) / cellPx), 0, cols - 1);
  const gy = clamp(Math.floor(Number(y) / cellPx), 0, rows - 1);
  const idxAt = (a, b) => b * cols + a;
  if (cells.walkable[idxAt(gx, gy)] === 1) return idxAt(gx, gy);
  for (let ring = 1; ring <= maxRing; ring += 1) {
    let best = -1;
    let bestD = Infinity;
    for (let dy = -ring; dy <= ring; dy += 1) {
      for (let dx = -ring; dx <= ring; dx += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const ax = gx + dx;
        const ay = gy + dy;
        if (ax < 0 || ay < 0 || ax >= cols || ay >= rows) continue;
        const i = idxAt(ax, ay);
        if (cells.walkable[i] !== 1) continue;
        const d = dist2d(Number(x), Number(y), ax * cellPx + cellPx / 2, ay * cellPx + cellPx / 2);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
    }
    if (best >= 0) return best;
  }
  return -1;
}


/**
 * True when the straight segment a→b tunnels across ANY edge of the polygon (proper interior
 * crossings only — both endpoints are expected to sit inside the polygon).
 *
 * Why it matters: sampling a long straight line on the grid resolution can step right over a hand-drawn
 * boundary notch thinner than one cell, which would let a "flat line-of-sight" shortcut leave the
 * walkable world while every sampled cell still looks walkable.
 */
function segmentCrossesPolygon(ax, ay, bx, by, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  const rpx = bx - ax;
  const rpy = by - ay;
  if (Math.abs(rpx) < 1e-9 && Math.abs(rpy) < 1e-9) return false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const qx = Number(polygon[i][0] ?? polygon[i]?.x);
    const qy = Number(polygon[i][1] ?? polygon[i]?.y);
    const sx = Number(polygon[j][0] ?? polygon[j]?.x);
    const sy = Number(polygon[j][1] ?? polygon[j]?.y);
    if (!Number.isFinite(qx) || !Number.isFinite(qy) || !Number.isFinite(sx) || !Number.isFinite(sy)) continue;
    const sdx = qx - sx;
    const sdy = qy - sy;
    const denom = rpx * sdy - rpy * sdx;
    if (Math.abs(denom) < 1e-12) continue;
    const t = ((sx - ax) * sdy - (sy - ay) * sdx) / denom;
    const u = ((sx - ax) * rpy - (sy - ay) * rpx) / denom;
    if (t > 1e-9 && t < 1 - 1e-9 && u > 1e-9 && u < 1 - 1e-9) return true;
  }
  return false;
}

module.exports = {
  DEFAULTS,
  num,
  clamp,
  round1,
  normalizeWorldSize,
  normalizePolygon,
  isTerrainGrid,
  buildTerrainGrid,
  gridZAtWorld,
  snapToWalkableCell,
  segmentCrossesPolygon,
};
