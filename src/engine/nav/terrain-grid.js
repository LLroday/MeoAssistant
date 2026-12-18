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

function isArrayLikeList(v) {
  return Array.isArray(v) || Object.prototype.toString.call(v) === '[object Array]';
}

function readWaypointXY(pt) {
  if (!pt) return null;
  if (isArrayLikeList(pt)) {
    const x = Number(pt[0]);
    const y = Number(pt[1]);
    return (Number.isFinite(x) && Number.isFinite(y)) ? [x, y] : null;
  }
  const x = Number(pt.x);
  const y = Number(pt.y);
  return (Number.isFinite(x) && Number.isFinite(y)) ? [x, y] : null;
}

/**
 * GAP-103: Fast O(1) Digital Elevation Model (DEM) sampler for terrain-elevation feedforward.
 *
 * Accepts:
 *  1) A dense `buildTerrainGrid(...)` object (with `hasElevation === true`) -> bilinear interpolation;
 *  2) A sparse grid object `{ cellPx, worldSize?, cells: [{ x, y, z, spread? }] }` -> hashed IDW interpolation;
 *  3) A plain array of `{ x, y, z, spread? }` 3D elevation samples -> hashed IDW interpolation.
 *
 * Fails loud when `source` is missing, malformed, or contains zero valid elevation samples.
 */
function createElevationSampler(source, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  if (!source || typeof source !== 'object') {
    throw new Error('meo.nav.createElevationSampler 需要有效的 DEM 数据源（buildTerrainGrid 结果、{ cells: [{x,y,z}] } 或 [{x,y,z}] 数组）');
  }
  // Pass-through if caller already passed a sampler instance
  if (typeof source.sample === 'function' && typeof source.sampleAlongPath === 'function') {
    return source;
  }

  const maxSearchRadiusCells = Math.max(0, Math.min(12, Math.round(num(o.maxSearchRadiusCells, 3))));
  const defaultLookahead = [80, 180, 300];

  let sourceKind = 'sparse_cells';
  let cellPx = Math.max(1, num(o.cellPx ?? source.cellPx, DEFAULTS.cellPx));
  let count = 0;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let sampleFn = null;

  if (isTerrainGrid(source) && source.cells && source.cells.z) {
    if (!source.hasElevation) {
      throw new Error('meo.nav.createElevationSampler 传入的 terrainGrid 不包含高程数据（hasElevation=false）');
    }
    sourceKind = 'dense_grid';
    cellPx = Math.max(1, num(source.cellPx, DEFAULTS.cellPx));
    const { cols, rows, cells } = source;
    const zArr = cells.z;
    const spreadArr = cells.spread || null;
    count = cols * rows;
    for (let i = 0; i < count; i += 1) {
      const z = Number(zArr[i]);
      if (Number.isFinite(z)) {
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
    if (!Number.isFinite(minZ)) {
      throw new Error('meo.nav.createElevationSampler 的 dense terrainGrid 中无有效有限高程值');
    }

    sampleFn = (rawX, rawY) => {
      const x = Number(rawX);
      const y = Number(rawY);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { found: false, z: null, spread: 0, distPx: Infinity, samples: 0 };
      }
      // Continuous cell-center coordinates for bilinear interpolation
      const fx = (x / cellPx) - 0.5;
      const fy = (y / cellPx) - 0.5;
      if (fx < -1 || fy < -1 || fx > cols || fy > rows) {
        return { found: false, z: null, spread: 0, distPx: Infinity, samples: 0 };
      }
      const x0 = clamp(Math.floor(fx), 0, cols - 1);
      const y0 = clamp(Math.floor(fy), 0, rows - 1);
      const x1 = clamp(x0 + 1, 0, cols - 1);
      const y1 = clamp(y0 + 1, 0, rows - 1);
      const tx = clamp(fx - x0, 0, 1);
      const ty = clamp(fy - y0, 0, 1);

      const i00 = y0 * cols + x0;
      const i10 = y0 * cols + x1;
      const i01 = y1 * cols + x0;
      const i11 = y1 * cols + x1;
      const z00 = Number(zArr[i00]);
      const z10 = Number(zArr[i10]);
      const z01 = Number(zArr[i01]);
      const z11 = Number(zArr[i11]);
      if (!Number.isFinite(z00) || !Number.isFinite(z10) || !Number.isFinite(z01) || !Number.isFinite(z11)) {
        const zNear = Number(zArr[clamp(Math.floor(y / cellPx), 0, rows - 1) * cols + clamp(Math.floor(x / cellPx), 0, cols - 1)]);
        return Number.isFinite(zNear)
          ? { found: true, z: zNear, spread: 0, distPx: 0, samples: 1 }
          : { found: false, z: null, spread: 0, distPx: Infinity, samples: 0 };
      }
      const zTop = z00 * (1 - tx) + z10 * tx;
      const zBot = z01 * (1 - tx) + z11 * tx;
      const z = zTop * (1 - ty) + zBot * ty;
      const spread = spreadArr
        ? Math.max(Number(spreadArr[i00]) || 0, Number(spreadArr[i10]) || 0, Number(spreadArr[i01]) || 0, Number(spreadArr[i11]) || 0)
        : 0;
      return { found: true, z, spread, distPx: 0, samples: 4 };
    };
  } else {
    const rawList = isArrayLikeList(source)
      ? source
      : (isArrayLikeList(source.cells) ? source.cells : (isArrayLikeList(source.samples) ? source.samples : null));
    if (!rawList) {
      throw new Error('meo.nav.createElevationSampler 需要包含 cells / samples 数组或直接传入点云数组');
    }
    sourceKind = isArrayLikeList(source) ? 'points' : 'sparse_cells';
    const buckets = new Map();
    for (let i = 0; i < rawList.length; i += 1) {
      const item = rawList[i];
      const sx = Number(item?.x);
      const sy = Number(item?.y);
      const sz = Number(item?.z);
      if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)) continue;
      const gx = Math.floor(sx / cellPx);
      const gy = Math.floor(sy / cellPx);
      const key = `${gx},${gy}`;
      const sp = Number(item?.spread);
      const validSp = Number.isFinite(sp) && sp > 0 ? sp : 0;
      const prev = buckets.get(key);
      if (!prev) {
        buckets.set(key, { xSum: sx, ySum: sy, zSum: sz, spread: validSp, n: 1 });
      } else {
        prev.xSum += sx;
        prev.ySum += sy;
        prev.zSum += sz;
        prev.n += 1;
        if (validSp > prev.spread) prev.spread = validSp;
      }
    }
    if (buckets.size === 0) {
      throw new Error('meo.nav.createElevationSampler 未找到任何包含有限 x / y / z 的有效高程点');
    }
    const cellMap = new Map();
    for (const [key, b] of buckets.entries()) {
      const z = b.zSum / b.n;
      const cell = { x: b.xSum / b.n, y: b.ySum / b.n, z, spread: b.spread };
      cellMap.set(key, cell);
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    count = cellMap.size;
    const epsSq = (cellPx * 0.25) * (cellPx * 0.25);
    const maxDistPx = (maxSearchRadiusCells + 0.85) * cellPx;

    sampleFn = (rawX, rawY) => {
      const x = Number(rawX);
      const y = Number(rawY);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { found: false, z: null, spread: 0, distPx: Infinity, samples: 0 };
      }
      const gx = Math.floor(x / cellPx);
      const gy = Math.floor(y / cellPx);
      let wSum = 0;
      let wzSum = 0;
      let maxSp = 0;
      let minDist = Infinity;
      let hits = 0;
      let firstHitRing = -1;

      for (let ring = 0; ring <= maxSearchRadiusCells; ring += 1) {
        if (firstHitRing >= 0 && ring > firstHitRing + 1) break;
        for (let dy = -ring; dy <= ring; dy += 1) {
          for (let dx = -ring; dx <= ring; dx += 1) {
            if (ring > 0 && Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
            const c = cellMap.get(`${gx + dx},${gy + dy}`);
            if (!c) continue;
            const d = Math.hypot(x - c.x, y - c.y);
            if (d > maxDistPx) continue;
            const w = 1 / (d * d + epsSq);
            wSum += w;
            wzSum += w * c.z;
            if (c.spread > maxSp) maxSp = c.spread;
            if (d < minDist) minDist = d;
            hits += 1;
          }
        }
        if (hits > 0 && firstHitRing < 0) firstHitRing = ring;
      }
      if (hits === 0 || wSum <= 0) {
        return { found: false, z: null, spread: 0, distPx: Infinity, samples: 0 };
      }
      return {
        found: true,
        z: wzSum / wSum,
        spread: maxSp,
        distPx: round1(minDist),
        samples: hits,
      };
    };
  }

  const sampleZ = (x, y) => {
    const r = sampleFn(x, y);
    return r.found ? r.z : null;
  };

  /**
   * Sample elevation at `(posX, posY)` and forward along the upcoming route polyline at every
   * requested lookahead distance (plus intermediate vertices so ridge crests are never skipped).
   */
  const sampleAlongPath = (waypoints, startIdx = 0, posX, posY, lookaheadDistancesPx = defaultLookahead) => {
    const nowSample = sampleFn(posX, posY);
    const distances = (isArrayLikeList(lookaheadDistancesPx) ? Array.from(lookaheadDistancesPx) : defaultLookahead)
      .map((d) => Number(d))
      .filter((d) => Number.isFinite(d) && d > 0)
      .sort((a, b) => a - b);
    const maxDist = distances.length ? distances[distances.length - 1] : 300;

    const samples = [];
    let zMaxAhead = nowSample.found ? nowSample.z : -Infinity;
    let zMinAhead = nowSample.found ? nowSample.z : Infinity;
    let zAtMaxDist = null;
    let peakDistPx = 0;

    const recordAhead = (distPx, sx, sy) => {
      const r = sampleFn(sx, sy);
      if (!r.found) return;
      samples.push({ distPx: round1(distPx), x: round1(sx), y: round1(sy), z: round1(r.z) });
      if (r.z > zMaxAhead) {
        zMaxAhead = r.z;
        peakDistPx = round1(distPx);
      }
      if (r.z < zMinAhead) zMinAhead = r.z;
      zAtMaxDist = r.z;
    };

    const wpList = isArrayLikeList(waypoints) ? waypoints : [];
    const idxStart = Math.max(0, Math.round(Number(startIdx) || 0));
    let curX = Number(posX);
    let curY = Number(posY);
    let traveled = 0;
    let nextTargetIdx = 0;

    if (Number.isFinite(curX) && Number.isFinite(curY)) {
      for (let i = idxStart; i < wpList.length && traveled < maxDist; i += 1) {
        const pt = readWaypointXY(wpList[i]);
        if (!pt) continue;
        const segLen = Math.hypot(pt[0] - curX, pt[1] - curY);
        if (segLen < 1e-6) continue;
        const segEnd = traveled + segLen;
        while (nextTargetIdx < distances.length && distances[nextTargetIdx] <= segEnd) {
          const d = distances[nextTargetIdx];
          const t = (d - traveled) / segLen;
          recordAhead(d, curX + (pt[0] - curX) * t, curY + (pt[1] - curY) * t);
          nextTargetIdx += 1;
        }
        // Also sample the vertex itself if it lies inside our lookahead horizon (catches ridge peaks)
        if (segEnd <= maxDist) {
          recordAhead(segEnd, pt[0], pt[1]);
        }
        curX = pt[0];
        curY = pt[1];
        traveled = segEnd;
      }
    }

    const foundAny = nowSample.found || samples.length > 0;
    const zNowVal = nowSample.found ? nowSample.z : (samples.length ? samples[0].z : null);
    const maxVal = Number.isFinite(zMaxAhead) ? zMaxAhead : zNowVal;
    const minVal = Number.isFinite(zMinAhead) ? zMinAhead : zNowVal;

    return {
      found: foundAny,
      zNow: zNowVal,
      zNowSampled: nowSample.found,
      zMaxAhead: maxVal,
      zMinAhead: minVal,
      zAtMaxDist,
      maxDeltaUp: (zNowVal !== null && maxVal !== null) ? round1(maxVal - zNowVal) : 0,
      maxDeltaDown: (zNowVal !== null && minVal !== null) ? round1(zNowVal - minVal) : 0,
      peakDistPx,
      samples,
    };
  };

  return {
    sourceKind,
    cellPx,
    count,
    minZ: round1(minZ),
    maxZ: round1(maxZ),
    sample: sampleFn,
    sampleZ,
    sampleAlongPath,
  };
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
  createElevationSampler,
  gridZAtWorld,
  snapToWalkableCell,
  segmentCrossesPolygon,
};
