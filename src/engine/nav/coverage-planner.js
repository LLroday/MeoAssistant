'use strict';

/**
 * GAP-97: Generic Terrain-Aware Flat Full-Coverage Route Planning & Evaluation Kernel.
 *
 * Responsibility (Single Responsibility):
 *  - Build a regular 2D terrain grid from an optional world boundary polygon, optional avoid zones and
 *    optional 3D elevation samples (mean-interpolated `z`, neighbourhood `slope`, local `roughness`,
 *    `isCliff` flag and a combined traversal `cost(gx, gy)`).
 *  - Plan maximum-coverage yet maximum-flatness routes: coverage disc target seeding -> cost-weighted
 *    multi-source anchor basin partitioning -> elevation-band serpentine ordering -> terrain-cost weighted
 *    8-neighbour A* between targets -> flat line-of-sight shortcut -> gentle corner rounding.
 *  - Objectively evaluate ANY route (whatever produced it) on terrain: coverage ratio, elevation deltas,
 *    cliff crossings, out-of-bounds waypoints, anchor start distance and a 0..100 flatness score.
 *
 * Zero game-specific knowledge, zero OS/input/window/asset dependency: pure geometry over world
 * coordinates. Reuses the shared geometry helpers of `route-planner.js` (`createNoGoField`,
 * `pointInPolygon`, `dist2d`) instead of duplicating them.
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

const NEIGHBOR_DX = [1, -1, 0, 0, 1, 1, -1, -1];
const NEIGHBOR_DY = [0, 0, 1, -1, 1, -1, 1, -1];

/**
 * Terrain-cost weighted edge multiplier: `dist * (1 + slopeWeight*|Δz|/cliffThresholdZ + cliffPenalty_if_steep)`.
 * Steep/cliff edges stay passable (so isolated regions never become silently unreachable) but are
 * astronomically expensive, which makes A* detour around cliffs instead of crossing them.
 */
function makeEdgeCost(grid, cfg) {
  const { cellPx, cells, cliffThresholdZ: gridCliff } = grid;
  const zArr = cells.z;
  const isCliff = cells.isCliff;
  const cliffThresholdZ = Math.max(0.5, num(cfg.cliffThresholdZ, gridCliff));
  const slopeWeight = num(cfg.slopeWeight, DEFAULTS.slopeWeight);
  const cliffPenalty = num(cfg.cliffPenalty, DEFAULTS.cliffPenalty);
  // Superlinear cliff-height penalty: a tall cliff step must be MUCH worse than a shallow ledge,
  // so A* flies further to cross at the gentlest saddle instead of vaulting the tallest wall nearby.
  const cliffHeightWeight = num(cfg.cliffHeightWeight, DEFAULTS.cliffHeightWeight);
  const diag = cellPx * Math.SQRT2;
  return function edgeCost(from, to, diagonal) {
    const dz = Math.abs(zArr[from] - zArr[to]);
    const ratio = dz / cliffThresholdZ;
    const steep = dz > cliffThresholdZ || isCliff[from] === 1 || isCliff[to] === 1;
    let mul = 1 + slopeWeight * ratio;
    if (steep) mul += cliffPenalty * (1 + cliffHeightWeight * ratio);
    if (isCliff[from] === 1 || isCliff[to] === 1) mul *= 3;
    return (diagonal ? diag : cellPx) * mul;
  };
}

/** Multi-source Dijkstra over walkable cells: nearest-anchor (basin) partition in terrain cost space. */
function multiSourceDijkstra(grid, seedCells, cfg) {
  const { cols, rows, total, cells } = grid;
  const walkable = cells.walkable;
  const edgeCost = makeEdgeCost(grid, cfg);
  const basinOf = new Int32Array(total).fill(-1);
  const dist = new Float64Array(total).fill(Infinity);
  const heapIdx = [];
  const heapF = [];

  const push = (idx, f) => {
    heapIdx.push(idx);
    heapF.push(f);
    let i = heapIdx.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapF[parent] <= heapF[i]) break;
      [heapIdx[parent], heapIdx[i]] = [heapIdx[i], heapIdx[parent]];
      [heapF[parent], heapF[i]] = [heapF[i], heapF[parent]];
      i = parent;
    }
  };
  const pop = () => {
    const idx = heapIdx[0];
    const f = heapF[0];
    const lastIdx = heapIdx.pop();
    const lastF = heapF.pop();
    if (heapIdx.length > 0) {
      heapIdx[0] = lastIdx;
      heapF[0] = lastF;
      let i = 0;
      const len = heapIdx.length;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < len && heapF[l] < heapF[smallest]) smallest = l;
        if (r < len && heapF[r] < heapF[smallest]) smallest = r;
        if (smallest === i) break;
        [heapIdx[smallest], heapIdx[i]] = [heapIdx[i], heapIdx[smallest]];
        [heapF[smallest], heapF[i]] = [heapF[i], heapF[smallest]];
        i = smallest;
      }
    }
    return { idx, f };
  };

  seedCells.forEach((cellIdx, basin) => {
    if (cellIdx < 0 || cellIdx >= total) return;
    if (dist[cellIdx] <= 0) return;
    dist[cellIdx] = 0;
    basinOf[cellIdx] = basin;
    push(cellIdx, 0);
  });

  while (heapIdx.length > 0) {
    const { idx: u, f: fu } = pop();
    if (fu > dist[u] + 1e-9) continue;
    const ux = u % cols;
    const uy = (u - ux) / cols;
    for (let d = 0; d < 8; d += 1) {
      const vx = ux + NEIGHBOR_DX[d];
      const vy = uy + NEIGHBOR_DY[d];
      if (vx < 0 || vy < 0 || vx >= cols || vy >= rows) continue;
      const v = vy * cols + vx;
      if (walkable[v] !== 1) continue;
      const step = edgeCost(u, v, d >= 4);
      const nf = fu + step;
      if (nf + 1e-9 < dist[v]) {
        dist[v] = nf;
        basinOf[v] = basinOf[u];
        push(v, nf);
      }
    }
  }

  return { basinOf, dist };
}

/** Cost-weighted 8-neighbour A* router with reusable scratch buffers. */
function createGridRouter(grid, cfg) {
  const { cols, rows, total, cellPx, cells } = grid;
  const walkable = cells.walkable;
  const edgeCost = makeEdgeCost(grid, cfg);
  const gScore = new Float64Array(total);
  const stamp = new Int32Array(total);
  const closedStamp = new Int32Array(total);
  const parent = new Int32Array(total);
  let currentStamp = 0;
  const maxNodes = Math.max(2000, Math.round(num(cfg.maxNodes, 60000)));

  const heapIdx = [];
  const heapF = [];
  const push = (idx, f) => {
    heapIdx.push(idx);
    heapF.push(f);
    let i = heapIdx.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      [heapIdx[p], heapIdx[i]] = [heapIdx[i], heapIdx[p]];
      [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
      i = p;
    }
  };
  const pop = () => {
    const idx = heapIdx[0];
    const lastIdx = heapIdx.pop();
    const lastF = heapF.pop();
    if (heapIdx.length > 0) {
      heapIdx[0] = lastIdx;
      heapF[0] = lastF;
      let i = 0;
      const len = heapIdx.length;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < len && heapF[l] < heapF[smallest]) smallest = l;
        if (r < len && heapF[r] < heapF[smallest]) smallest = r;
        if (smallest === i) break;
        [heapIdx[smallest], heapIdx[i]] = [heapIdx[i], heapIdx[smallest]];
        [heapF[smallest], heapF[i]] = [heapF[i], heapF[smallest]];
        i = smallest;
      }
    }
    return idx;
  };

  const heuristic = (a, b) => {
    const ax = a % cols;
    const ay = (a - ax) / cols;
    const bx = b % cols;
    const by = (b - bx) / cols;
    const dx = Math.abs(ax - bx);
    const dy = Math.abs(ay - by);
    const mn = Math.min(dx, dy);
    const mx = Math.max(dx, dy);
    return cellPx * (mx + (Math.SQRT2 - 1) * mn);
  };

  /** @returns {number[]|null} cell index path from a to b inclusive, or null when unreachable */
  function findPath(a, b) {
    if (a < 0 || b < 0 || a >= total || b >= total) return null;
    if (walkable[a] !== 1 || walkable[b] !== 1) return null;
    if (a === b) return [a];

    currentStamp += 1;
    const st = currentStamp;
    heapIdx.length = 0;
    heapF.length = 0;
    stamp[a] = st;
    gScore[a] = 0;
    parent[a] = -1;
    push(a, heuristic(a, b));

    let expanded = 0;
    while (heapIdx.length > 0 && expanded < maxNodes) {
      const u = pop();
      if (closedStamp[u] === st) continue;
      closedStamp[u] = st;
      expanded += 1;
      if (u === b) {
        const path = [];
        let cur = u;
        while (cur >= 0) {
          path.push(cur);
          cur = parent[cur];
        }
        path.reverse();
        return path;
      }
      const ux = u % cols;
      const uy = (u - ux) / cols;
      for (let d = 0; d < 8; d += 1) {
        const vx = ux + NEIGHBOR_DX[d];
        const vy = uy + NEIGHBOR_DY[d];
        if (vx < 0 || vy < 0 || vx >= cols || vy >= rows) continue;
        const v = vy * cols + vx;
        if (walkable[v] !== 1) continue;
        if (closedStamp[v] === st) continue;
        const ng = gScore[u] + edgeCost(u, v, d >= 4);
        if (stamp[v] === st && ng >= gScore[v] - 1e-9) continue;
        stamp[v] = st;
        gScore[v] = ng;
        parent[v] = u;
        push(v, ng + heuristic(v, b));
      }
    }
    return null;
  }

  return { findPath };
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

/**
 * Flat line-of-sight shortcut test: returns true only when every sampled point along a→b stays inside
 * the walkable region, never enters a cliff cell, never tunnels out of the declared boundary polygon
 * and never jumps more than `cliffThresholdZ` per step.
 */
function makeSegmentFlatSafe(grid, cliffThresholdZ) {
  const { cellPx, cells } = grid;
  const walkable = cells.walkable;
  const isCliff = cells.isCliff;
  const boundaryPolygon = grid.boundaryPolygon;
  const stepPx = Math.max(4, cellPx * 0.5);
  return function segmentFlatSafe(a, b) {
    if (boundaryPolygon && segmentCrossesPolygon(a.x, a.y, b.x, b.y, boundaryPolygon)) return false;
    const len = dist2d(a.x, a.y, b.x, b.y);
    const steps = Math.max(1, Math.ceil(len / stepPx));
    let prevZ = grid.zAt(a.x, a.y);
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const x = a.x + (b.x - a.x) * t;
      const y = a.y + (b.y - a.y) * t;
      const cellIdx = grid.cellIndexAt(x, y);
      if (cellIdx < 0 || walkable[cellIdx] !== 1 || isCliff[cellIdx] === 1) return false;
      const z = grid.zAt(x, y);
      if (Math.abs(z - prevZ) > cliffThresholdZ) return false;
      prevZ = z;
    }
    return true;
  };
}

/** Greedy flat line-of-sight shortcut simplification over a polyline. */
function flattenByFlatLineOfSight(points, segmentFlatSafe) {
  if (points.length <= 2) return points;
  const out = [points[0]];
  let i = 0;
  while (i < points.length - 1) {
    let j = points.length - 1;
    while (j > i + 1 && !segmentFlatSafe(points[i], points[j])) j -= 1;
    out.push(points[j]);
    i = j;
  }
  return out;
}

function bearingDegLocal(ax, ay, bx, by) {
  const deg = Math.atan2(bx - ax, -(by - ay)) * (180 / Math.PI);
  return ((deg % 360) + 360) % 360;
}

function angleDiffLocal(a, b) {
  let d = (((b - a) % 360) + 540) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

/** Split every segment longer than `maxSegmentPx` into equal sub-segments (no geometry change). */
function subdivideLongSegments(pts, maxSegmentPx) {
  if (!(maxSegmentPx > 0) || pts.length < 2) return pts;
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const d = dist2d(a.x, a.y, b.x, b.y);
    if (d > maxSegmentPx) {
      const steps = Math.ceil(d / maxSegmentPx);
      for (let s = 1; s < steps; s += 1) {
        const t = s / steps;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
    out.push(b);
  }
  return out;
}

/** Gentle corner rounding (Chaikin-style cut on sharp turns) + optional long-segment subdivision. */
function roundAndSubdivide(rawPoints, opts = {}) {
  const cornerRoundDeg = clamp(num(opts.cornerRoundDeg, DEFAULTS.cornerRoundDeg), 15, 170);
  const passes = clamp(Math.round(num(opts.passes, 1)), 0, 3);
  const maxSegmentPx = Math.max(0, num(opts.maxSegmentPx, DEFAULTS.maxSegmentPx));
  const cornerCutRatio = 0.25;
  const maxCornerCutPx = 26;
  let pts = rawPoints.map((p) => ({ ...p }));

  for (let pass = 0; pass < passes; pass += 1) {
    if (pts.length < 3) break;
    const next = [{ ...pts[0] }];
    for (let i = 1; i < pts.length - 1; i += 1) {
      const prev = pts[i - 1];
      const cur = pts[i];
      const nxt = pts[i + 1];
      const d1 = dist2d(prev.x, prev.y, cur.x, cur.y);
      const d2 = dist2d(cur.x, cur.y, nxt.x, nxt.y);
      if (d1 < 1e-3 || d2 < 1e-3) {
        next.push({ ...cur });
        continue;
      }
      const turn = Math.abs(angleDiffLocal(bearingDegLocal(prev.x, prev.y, cur.x, cur.y), bearingDegLocal(cur.x, cur.y, nxt.x, nxt.y)));
      if (turn >= cornerRoundDeg && d1 >= 12 && d2 >= 12) {
        const c1 = Math.min(d1 * cornerCutRatio, maxCornerCutPx);
        const c2 = Math.min(d2 * cornerCutRatio, maxCornerCutPx);
        const r1 = c1 / d1;
        const r2 = c2 / d2;
        next.push({ ...cur, x: cur.x + (prev.x - cur.x) * r1, y: cur.y + (prev.y - cur.y) * r1 });
        next.push({ ...cur, x: cur.x + (nxt.x - cur.x) * r2, y: cur.y + (nxt.y - cur.y) * r2 });
      } else {
        next.push({ ...cur });
      }
    }
    next.push({ ...pts[pts.length - 1] });
    pts = next;
  }

  if (maxSegmentPx > 0 && pts.length >= 2) {
    pts = subdivideLongSegments(pts, maxSegmentPx);
  }
  return pts;
}

/** Nearest walkable cell that also sits strictly inside the grid boundary polygon (-1 when none). */
function nearestInBoundsWalkableCell(grid, x, y, maxRing = 4) {
  const { cols, rows, cellPx, cells, boundaryPolygon } = grid;
  const gx0 = clamp(Math.floor(Number(x) / cellPx), 0, cols - 1);
  const gy0 = clamp(Math.floor(Number(y) / cellPx), 0, rows - 1);
  let best = -1;
  let bestD = Infinity;
  for (let ring = 0; ring <= maxRing; ring += 1) {
    for (let dy = -ring; dy <= ring; dy += 1) {
      for (let dx = -ring; dx <= ring; dx += 1) {
        if (ring > 0 && Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
        const ax = gx0 + dx;
        const ay = gy0 + dy;
        if (ax < 0 || ay < 0 || ax >= cols || ay >= rows) continue;
        const i = ay * cols + ax;
        if (cells.walkable[i] !== 1) continue;
        const cx = ax * cellPx + cellPx / 2;
        const cy = ay * cellPx + cellPx / 2;
        if (boundaryPolygon && !pointInPolygon(cx, cy, boundaryPolygon)) continue;
        const d = dist2d(Number(x), Number(y), cx, cy);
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
 * Boundary safety net. Corner rounding and long-segment subdivision place points along previously
 * validated segments, so a waypoint can still land a few pixels inside a concave boundary notch.
 * Those strays are re-projected onto the nearest in-bounds walkable cell centre and the polyline is
 * re-subdivided, which makes `outOfBoundsCount === 0` a guarantee of the planner rather than a hope.
 */
function enforceBoundaryInside(points, grid, maxSegmentPx) {
  const boundaryPolygon = grid.boundaryPolygon;
  if (!boundaryPolygon || points.length === 0) return points;
  const { cols } = grid;
  let moved = 0;
  const fixed = points.map((p) => {
    if (pointInPolygon(p.x, p.y, boundaryPolygon)) return p;
    const cellIdx = nearestInBoundsWalkableCell(grid, p.x, p.y, 4);
    if (cellIdx < 0) return p;
    const gx = cellIdx % cols;
    const gy = (cellIdx - gx) / cols;
    const center = grid.cellCenter(gx, gy);
    moved += 1;
    return { x: round1(center.x), y: round1(center.y), z: round1(grid.zAt(center.x, center.y)) };
  });
  if (moved === 0) return fixed;
  return subdivideLongSegments(fixed, maxSegmentPx);
}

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

/**
 * Plan a terrain-aware, flat-first, full-coverage route.
 *
 * @param {object} opts
 * @param {object} [opts.terrainGrid]           Existing grid, or pass buildTerrainGrid params inline
 * @param {Array}  opts.anchors                 Teleport / start anchors [{ id?, name?, x, y }]
 * @param {number} [opts.scanRadiusPx=360]      Coverage disc radius
 * @param {number} [opts.coverageStepPx]        Target lattice step (default round(scanRadiusPx * 1.15))
 */
function planFlatCoverageRoute(opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const grid = isTerrainGrid(o.terrainGrid) ? o.terrainGrid : buildTerrainGrid(o);
  const { cols, rows, cellPx, cells, total } = grid;
  const walkable = cells.walkable;
  const isCliff = cells.isCliff;

  const scanRadiusPx = Math.max(16, num(o.scanRadiusPx, DEFAULTS.scanRadiusPx));
  const coverageStepPx = Math.max(16, num(o.coverageStepPx, Math.round(scanRadiusPx * 1.15)));
  const cliffThresholdZ = Math.max(0.5, num(o.cliffThresholdZ, grid.cliffThresholdZ));
  const slopeWeight = num(o.slopeWeight, DEFAULTS.slopeWeight);
  const cliffPenalty = num(o.cliffPenalty, DEFAULTS.cliffPenalty);
  const cliffHeightWeight = num(o.cliffHeightWeight, DEFAULTS.cliffHeightWeight);
  const maxStrokeLengthPx = Math.max(coverageStepPx * 1.5, num(o.maxStrokeLengthPx, DEFAULTS.maxStrokeLengthPx));
  const minStrokeTargets = Math.max(1, Math.round(num(o.minStrokeTargets, DEFAULTS.minStrokeTargets)));
  const smoothPasses = clamp(Math.round(num(o.smoothPasses, DEFAULTS.smoothPasses)), 0, 3);
  const maxSegmentPx = Math.max(0, num(o.maxSegmentPx, DEFAULTS.maxSegmentPx));
  const cornerRoundDeg = clamp(num(o.cornerRoundDeg, DEFAULTS.cornerRoundDeg), 15, 170);
  const elevationBandZ = Math.max(1, num(o.elevationBandZ, cliffThresholdZ * 0.5));
  const fillPass = o.coverageFillPass !== false;
  const maxGapTargets = Math.max(0, Math.round(num(o.maxGapTargets, 800)));
  const mp = Number(o.metersPerPixel ?? grid.metersPerPixel);
  const metersPerPixel = Number.isFinite(mp) && mp > 0 ? mp : null;
  const restartFromAnchor = o.restartFromAnchor !== false;

  const cfg = { slopeWeight, cliffPenalty, cliffHeightWeight, cliffThresholdZ, maxNodes: o.maxNodes };

  // ── 1) Resolve anchors onto walkable cells ────────────────────────────────
  const anchorsRaw = Array.isArray(o.anchors) ? o.anchors : [];
  if (anchorsRaw.length === 0) {
    throw new Error('meo.nav.planFlatCoverageRoute 需要非空 anchors（传送点/起点锚点列表）');
  }
  const anchors = [];
  const skippedAnchors = [];
  for (const a of anchorsRaw) {
    const x = Number(a?.x);
    const y = Number(a?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('meo.nav.planFlatCoverageRoute 的 anchors 每项必须含有限 x / y');
    }
    const cellIdx = snapToWalkableCell(grid, x, y, Math.max(1, Math.round(num(o.anchorSnapRing, 3))));
    if (cellIdx < 0) {
      skippedAnchors.push({ x, y, id: a?.id ?? null, name: a?.name ?? null });
      continue;
    }
    const center = grid.cellCenter(cellIdx % cols, Math.floor(cellIdx / cols));
    anchors.push({
      id: a?.id ?? null,
      name: a?.name ?? null,
      x: center.x,
      y: center.y,
      cell: cellIdx,
    });
  }
  if (anchors.length === 0) {
    throw new Error('meo.nav.planFlatCoverageRoute 未能解析出任何位于可通行区域内的有效 anchor');
  }

  // ── 2) Cost-weighted multi-source Dijkstra anchor basin partitioning ──────
  let { basinOf, dist: basinDist } = multiSourceDijkstra(grid, anchors.map((a) => a.cell), cfg);

  // ── 3) Coverage disc target seeding on a regular lattice ──────────────────
  const stepCells = Math.max(1, Math.round(coverageStepPx / cellPx));
  const targets = [];
  const dedupePx = coverageStepPx * 0.72;
  let droppedNoBasin = 0;
  let droppedDuplicate = 0;
  const tryAddTarget = (cellIdx) => {
    if (cellIdx < 0 || walkable[cellIdx] !== 1 || isCliff[cellIdx] === 1) return false;
    if (basinOf[cellIdx] < 0) {
      droppedNoBasin += 1;
      return false;
    }
    const gx = cellIdx % cols;
    const gy = (cellIdx - gx) / cols;
    const p = grid.cellCenter(gx, gy);
    for (const t of targets) {
      if (dist2d(t.x, t.y, p.x, p.y) < dedupePx) {
        droppedDuplicate += 1;
        return false;
      }
    }
    targets.push({
      x: p.x,
      y: p.y,
      z: grid.zAt(p.x, p.y),
      cell: cellIdx,
      basin: basinOf[cellIdx],
      cost: basinDist[cellIdx],
      gapFill: false,
    });
    return true;
  };

  for (let gy = Math.floor(stepCells / 2); gy < rows; gy += stepCells) {
    for (let gx = Math.floor(stepCells / 2); gx < cols; gx += stepCells) {
      tryAddTarget(gy * cols + gx);
    }
  }

  // ── 4) Coverage completeness pass: add targets that close uncovered holes ──
  if (fillPass && maxGapTargets > 0) {
    const nearest = new Float64Array(total).fill(Infinity);
    const updateNearest = (tx, ty) => {
      for (let i = 0; i < total; i += 1) {
        if (walkable[i] !== 1 || isCliff[i] === 1) continue;
        const gx2 = i % cols;
        const gy2 = (i - gx2) / cols;
        const cx = gx2 * cellPx + cellPx / 2;
        const cy = gy2 * cellPx + cellPx / 2;
        const d = dist2d(cx, cy, tx, ty);
        if (d < nearest[i]) nearest[i] = d;
      }
    };
    for (const t of targets) updateNearest(t.x, t.y);

    const needWithin = scanRadiusPx * 0.92;
    const skipCells = new Set();
    let added = 0;
    while (added < maxGapTargets) {
      let worstIdx = -1;
      let worstD = needWithin;
      for (let i = 0; i < total; i += 1) {
        if (walkable[i] !== 1 || isCliff[i] === 1) continue;
        if (basinOf[i] < 0) continue;
        if (skipCells.has(i)) continue;
        if (nearest[i] > worstD) {
          worstD = nearest[i];
          worstIdx = i;
        }
      }
      if (worstIdx < 0) break;
      const before = targets.length;
      tryAddTarget(worstIdx);
      if (targets.length === before) {
        skipCells.add(worstIdx);
        continue;
      }
      added += 1;
      const last = targets[targets.length - 1];
      last.gapFill = true;
      updateNearest(last.x, last.y);
    }
  }

  // ── 4b) Thin-basin absorption ─────────────────────────────────────────────
  // An anchor that ended up owning fewer than `minStrokeTargets` coverage discs is a pure teleport
  // waste (one full map load for a couple of discs). Such an anchor is dropped and its discs are
  // handed to the terrain-cheapest surviving anchor, so the stroke count stays close to the teleport
  // count instead of drifting above it. Never drops the last anchor.
  const droppedThinAnchors = [];
  if (anchors.length > 1 && minStrokeTargets > 1) {
    let active = anchors.map((_, i) => i);
    for (let pass = 0; pass < 4; pass += 1) {
      const counts = new Array(anchors.length).fill(0);
      for (const t of targets) counts[t.basin] += 1;
      const thin = active.filter((i) => counts[i] < minStrokeTargets);
      if (thin.length === 0 || thin.length >= active.length) break;
      const survivors = active.filter((i) => !thin.includes(i));
      const re = multiSourceDijkstra(grid, survivors.map((i) => anchors[i].cell), cfg);
      const keptTargets = [];
      let moved = 0;
      for (const t of targets) {
        const nbRaw = re.basinOf[t.cell];
        if (nbRaw < 0) continue; // no longer reachable from any surviving anchor → drop the disc
        const nb = survivors[nbRaw];
        if (nb !== t.basin) moved += 1;
        t.basin = nb;
        keptTargets.push(t);
      }
      targets.length = 0;
      targets.push(...keptTargets);
      active = survivors;
      for (const i of thin) {
        droppedThinAnchors.push({
          index: i,
          anchor: { x: round1(anchors[i].x), y: round1(anchors[i].y), name: anchors[i].name },
          targetCount: counts[i],
        });
      }
      if (moved === 0) break;
    }
    // Keep the diagnostic basin map consistent with the final ownership.
    basinOf = new Int32Array(total).fill(-1);
    for (const t of targets) basinOf[t.cell] = t.basin;
  }

  // ── 5) Per-basin elevation-band serpentine ordering + stroke splitting ────

  const basins = anchors.map((a, idx) => ({ index: idx, anchor: a, targets: [] }));
  for (const t of targets) {
    if (t.basin >= 0 && t.basin < basins.length) basins[t.basin].targets.push(t);
  }
  const rowBlockPx = Math.max(1, coverageStepPx);
  const sortTargets = (list) => {
    const bandOf = (t) => Math.floor((Number.isFinite(t.z) ? t.z : 0) / elevationBandZ);
    list.sort((A, B) => {
      const bandA = bandOf(A);
      const bandB = bandOf(B);
      if (bandA !== bandB) return bandA - bandB;
      const rowA = Math.floor(A.y / rowBlockPx);
      const rowB = Math.floor(B.y / rowBlockPx);
      if (rowA !== rowB) return rowA - rowB;
      const forward = ((bandA + rowA) % 2) === 0;
      return forward ? (A.x - B.x) : (B.x - A.x);
    });
    return list;
  };

  const router = createGridRouter(grid, cfg);
  const segmentFlatSafe = makeSegmentFlatSafe(grid, cliffThresholdZ);
  const strokesOut = [];
  let straightFallbackCount = 0;
  let astarFallbackCount = 0;
  let unreachableTargetCount = 0;

  const anchorPoint = (a) => ({ x: round1(a.x), y: round1(a.y), z: round1(grid.zAt(a.x, a.y)) });

  const buildStrokePoints = (startPoint, startCell, group) => {
    let pts = [startPoint];
    let curCell = startCell;
    for (const t of group) {
      let pathCells = router.findPath(curCell, t.cell);
      let appended = [];
      if (pathCells && pathCells.length > 1) {
        for (let i = 1; i < pathCells.length; i += 1) {
          const c = pathCells[i];
          const gx = c % cols;
          const gy = (c - gx) / cols;
          const pt = grid.cellCenter(gx, gy);
          appended.push({ x: pt.x, y: pt.y });
        }
      } else {
        if (!pathCells) unreachableTargetCount += 1;
        astarFallbackCount += 1;
        appended.push({ x: t.x, y: t.y });
      }
      // Flat line-of-sight shortcut inside the freshly appended segment.
      const base = pts[pts.length - 1];
      const chain = [base, ...appended];
      const flattened = flattenByFlatLineOfSight(chain, segmentFlatSafe);
      if (flattened.length === chain.length && dist2d(base.x, base.y, appended[appended.length - 1].x, appended[appended.length - 1].y) > cellPx * 3) {
        straightFallbackCount += 1;
      }
      pts.push(...flattened.slice(1));
      curCell = t.cell;
    }
    pts = roundAndSubdivide(pts, {
      cornerRoundDeg,
      passes: smoothPasses,
      maxSegmentPx,
    });
    pts = enforceBoundaryInside(pts, grid, maxSegmentPx);
    return pts.map((p) => ({ x: round1(p.x), y: round1(p.y), z: round1(grid.zAt(p.x, p.y)) }));
  };

  const strokeIdPrefix = String(o.region || 'route').trim() || 'route';
  let strokeSeq = 0;

  basins.forEach((basin) => {
    if (basin.targets.length === 0) return;
    const ordered = sortTargets(basin.targets);

    // Split into tolerance-friendly segments bounded by maxStrokeLengthPx (sweep length budget:
    // the anchor→first-target transit leg is not charged, so far-away anchors don't shred strokes).
    const groups = [];
    let group = [];
    let sweepLen = 0;
    let lastPt = { x: basin.anchor.x, y: basin.anchor.y };
    for (const t of ordered) {
      const stepLen = group.length === 0
        ? 0
        : dist2d(lastPt.x, lastPt.y, t.x, t.y);
      if (group.length >= 1 && (sweepLen + stepLen) > maxStrokeLengthPx) {
        groups.push({ targets: group, sweep: sweepLen });
        group = [t];
        sweepLen = 0;
        lastPt = { x: t.x, y: t.y };
        continue;
      }
      group.push(t);
      sweepLen += stepLen;
      lastPt = { x: t.x, y: t.y };
    }
    if (group.length > 0) groups.push({ targets: group, sweep: sweepLen });

    // Merge a too-short trailing group back into the previous one — but never blow the sweep budget
    // wide open (a far-flung single target stays its own short anchor-rooted segment instead).
    const mergeBudget = maxStrokeLengthPx * 1.4;
    while (groups.length > 1 && groups[groups.length - 1].targets.length < minStrokeTargets) {
      const tail = groups[groups.length - 1];
      const prev = groups[groups.length - 2];
      const prevLast = prev.targets[prev.targets.length - 1];
      const tailFirst = tail.targets[0];
      const hop = dist2d(prevLast.x, prevLast.y, tailFirst.x, tailFirst.y);
      if (prev.sweep + hop + tail.sweep > mergeBudget) break;
      groups.pop();
      prev.targets = prev.targets.concat(tail.targets);
      prev.sweep += hop + tail.sweep;
    }

    let chainCell = basin.anchor.cell;
    let chainPoint = anchorPoint(basin.anchor);
    for (const groupRec of groups) {
      const g = groupRec.targets;
      strokeSeq += 1;
      const startCell = restartFromAnchor ? basin.anchor.cell : chainCell;
      const startPoint = restartFromAnchor ? anchorPoint(basin.anchor) : { ...chainPoint };
      const points = buildStrokePoints(startPoint, startCell, g);
      const lastTarget = g[g.length - 1];
      chainCell = lastTarget.cell;
      chainPoint = { x: round1(lastTarget.x), y: round1(lastTarget.y), z: round1(lastTarget.z) };
      // Sweep length between consecutive targets only (the anchor->first-target transit leg is separate)
      let sweepLengthPx = 0;
      for (let i = 1; i < g.length; i += 1) {
        sweepLengthPx += dist2d(g[i - 1].x, g[i - 1].y, g[i].x, g[i].y);
      }
      const st = computePathStats(points, grid, {
        cliffThresholdZ,
        metersPerPixel,
        boundaryPolygon: grid.boundaryPolygon,
      });
      strokesOut.push({
        id: `${strokeIdPrefix}-flat-${strokeSeq}`,
        name: `${basin.anchor.name || `anchor-${basin.index + 1}`} · 平坦扫图 ${strokeSeq}`,
        anchor: { x: round1(basin.anchor.x), y: round1(basin.anchor.y) },
        anchorIndex: basin.index,
        targetCount: g.length,
        points,
        metrics: {
          waypointCount: st.waypointCount,
          totalLengthPx: round1(st.totalLengthPx),
          sweepLengthPx: round1(sweepLengthPx),
          transitLengthPx: round1(Math.max(0, st.totalLengthPx - sweepLengthPx)),
          totalLengthMeters: st.totalLengthMeters === null ? null : round1(st.totalLengthMeters),
          meanAbsDeltaZ: round1(st.meanAbsDeltaZ),
          maxAbsDeltaZ: round1(st.maxAbsDeltaZ),
          steepSegmentCount: st.steepSegmentCount,
          outOfBoundsCount: st.outOfBoundsCount,
        },
      });
    }
  });

  const route = {
    format: 'meoroute',
    version: 1,
    kind: 'route',
    name: String(o.name || 'flat-coverage-route'),
    region: o.region ? String(o.region) : undefined,
    worldSize: grid.worldSize,
    cellPx,
    scanRadiusPx,
    metersPerPixel,
    anchors: anchors.map((a) => ({ x: round1(a.x), y: round1(a.y), id: a.id, name: a.name })),
    strokes: strokesOut,
  };

  const metrics = evaluateRouteTerrain(route, grid, {
    scanRadiusPx,
    cliffThresholdZ,
    metersPerPixel,
    anchors: anchors.map((a) => ({ x: a.x, y: a.y })),
  });

  route.metrics = {
    coverageRatio: metrics.coverageRatio,
    meanAbsDeltaZ: metrics.meanAbsDeltaZ,
    p95AbsDeltaZ: metrics.p95AbsDeltaZ,
    maxAbsDeltaZ: metrics.maxAbsDeltaZ,
    steepSegmentCount: metrics.steepSegmentCount,
    outOfBoundsCount: metrics.outOfBoundsCount,
    totalLengthPx: metrics.totalLengthPx,
    totalLengthMeters: metrics.totalLengthMeters,
    strokeCount: metrics.strokeCount,
    waypointCount: metrics.waypointCount,
    maxAnchorStartDistPx: metrics.maxAnchorStartDistPx,
    flatnessScore: metrics.flatnessScore,
  };
  route.diagnostics = {
    targetCount: targets.length,
    gapFillTargets: targets.filter((t) => t.gapFill === true).length,
    droppedUnreachableTargets: droppedNoBasin,
    droppedDuplicateTargets: droppedDuplicate,
    skippedAnchors,
    droppedThinAnchors,
    activeAnchors: anchors.length,
    basins: basins.map((b) => ({
      anchorIndex: b.index,
      anchor: { x: round1(b.anchor.x), y: round1(b.anchor.y) },
      name: b.anchor.name,
      targetCount: b.targets.length,
      strokeCount: strokesOut.filter((s) => s.anchorIndex === b.index).length,
    })),
    astarFallbackCount,
    straightFallbackCount,
    unreachableTargetCount,
    coverageStepPx,
    elevationBandZ,
  };

  return route;
}

module.exports = {
  buildTerrainGrid,
  planFlatCoverageRoute,
  evaluateRouteTerrain,
  // exported internals (unit-testable pure helpers)
  normalizeWorldSize,
  normalizePolygon,
  snapToWalkableCell,
  makeSegmentFlatSafe,
  flattenByFlatLineOfSight,
  roundAndSubdivide,
  subdivideLongSegments,
  segmentCrossesPolygon,
  enforceBoundaryInside,
  computePathStats,
  normalizeRouteStrokes,
};
