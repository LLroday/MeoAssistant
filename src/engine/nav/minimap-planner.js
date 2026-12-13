'use strict';

/**
 * GAP-80: Minimap Occupancy Local Planner (Perception grid + Policy A*), domain-agnostic.
 *
 * Many games render a top-down minimap where walkable space (roads / corridors / plazas) and blocked space
 * (building footprints / walls / water) have clearly different brightness or colour. When the native route
 * guide is absent or only a straight "as the crow flies" ray (dashed guide), bumping straight toward a 3D
 * beacon and relying on reactive wall-following wastes a lot of time. This module samples the minimap into
 * a coarse occupancy grid (ONE native `scan` call of per-cell hsv_ratio rules) and runs an 8-neighbour A*
 * from the player cell toward the goal (target bearing on the minimap rim, or an explicit goal pixel),
 * returning a smoothed waypoint list and the world bearing of a lookahead point.
 *
 * Cross-genre: 3D open-world city minimaps, MOBA/RTS terrain minimaps, top-down dungeon crawlers, indoor
 * floor-plan maps in simulation/office tools. Colours are fully parameterised (no game priors here).
 */

const DEFAULT_WALKABLE = { hMin: 0, hMax: 360, sMin: 0, sMax: 22, vMin: 27, vMax: 64 };
const DEFAULT_BLOCKED = { hMin: 0, hMax: 360, sMin: 0, sMax: 55, vMin: 0, vMax: 23 };

function parseRegion(region) {
  if (Array.isArray(region)) return { x: +region[0], y: +region[1], w: +region[2], h: +region[3] };
  if (region && typeof region === 'object') return { x: +region.x, y: +region.y, w: +region.w, h: +region.h };
  const p = String(region || '').split(',').map((v) => Number(v.trim()));
  return { x: p[0] || 0, y: p[1] || 0, w: p[2] || 0, h: p[3] || 0 };
}

function bearingFromDelta(dx, dy) {
  return ((Math.atan2(dx, -dy) * 180) / Math.PI + 360) % 360;
}

/** Build per-cell scan rules (walkable + blocked ratios) for a circular minimap ROI. */
function buildOccupancyRules(opts = {}) {
  const reg = parseRegion(opts.region);
  if (!(reg.w > 0 && reg.h > 0)) throw new Error('planMinimapPath 需要有效的 minimap region "x,y,w,h"');
  const centerX = Number(opts.centerX ?? (reg.x + reg.w / 2));
  const centerY = Number(opts.centerY ?? (reg.y + reg.h / 2));
  const radiusPx = Number(opts.radiusPx ?? Math.min(reg.w, reg.h) * 0.46);
  const cellPx = Math.max(3, Math.min(16, Number(opts.cellPx ?? 6)));
  const walk = { ...DEFAULT_WALKABLE, ...(opts.walkable || {}) };
  const block = { ...DEFAULT_BLOCKED, ...(opts.blocked || {}) };
  const extraWalk = Array.isArray(opts.extraWalkable) ? opts.extraWalkable : (opts.extraWalkable ? [opts.extraWalkable] : []);
  // Exclude bright overlay markers (e.g. straight-line dashed yellow ray or cyan target ring) so a dashed ray
  // painted on top of a dark building roof never punches a fake traversable tunnel through a solid building!
  const overlayMask = Array.isArray(opts.overlayMask)
    ? opts.overlayMask
    : (opts.overlayMask === false ? [] : [
      { hMin: 36, hMax: 72, sMin: 48, vMin: 55 },
      { hMin: 165, hMax: 215, sMin: 30, vMin: 60 },
    ]);
  const cols = Math.max(5, Math.floor((radiusPx * 2) / cellPx));
  const rows = cols;
  const x0 = centerX - (cols * cellPx) / 2;
  const y0 = centerY - (rows * cellPx) / 2;
  const rules = [];
  const cells = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const px = x0 + c * cellPx;
      const py = y0 + r * cellPx;
      const mx = px + cellPx / 2;
      const my = py + cellPx / 2;
      if (Math.hypot(mx - centerX, my - centerY) > radiusPx - cellPx * 0.5) continue;
      const region = `${Math.round(px)},${Math.round(py)},${Math.round(cellPx)},${Math.round(cellPx)}`;
      const id = `${r}_${c}`;
      rules.push({ id: `w_${id}`, kind: 'hsv_ratio', region, ...walk });
      rules.push({ id: `b_${id}`, kind: 'hsv_ratio', region, ...block });
      extraWalk.forEach((ew, i) => rules.push({ id: `x${i}_${id}`, kind: 'hsv_ratio', region, ...ew }));
      overlayMask.forEach((om, i) => rules.push({ id: `m${i}_${id}`, kind: 'hsv_ratio', region, ...om }));
      cells.push({ r, c, id, mx, my });
    }
  }
  return { rules, cells, rows, cols, cellPx, centerX, centerY, radiusPx, x0, y0, extraCount: extraWalk.length, maskCount: overlayMask.length };
}

/** Convert scan results into a cost grid: 1 walkable, `unknownCost` unknown, Infinity blocked/outside. */
function occupancyFromResults(layout, results, opts = {}) {
  const walkMin = Number(opts.walkMinRatio ?? 0.35);
  const blockMin = Number(opts.blockMinRatio ?? 0.55);
  const unknownCost = Math.max(1.5, Number(opts.unknownCost ?? 5));
  const excludeOverlayHsv = Array.isArray(opts.excludeOverlayHsv)
    ? opts.excludeOverlayHsv
    : (opts.excludeOverlayHsv ? [opts.excludeOverlayHsv] : []);
  const grid = Array.from({ length: layout.rows }, () => new Array(layout.cols).fill(Infinity));
  let walkable = 0;
  let blocked = 0;
  for (const cell of layout.cells) {
    let w = Number(results?.[`w_${cell.id}`]?.ratio || 0);
    for (let i = 0; i < layout.extraCount; i += 1) w += Number(results?.[`x${i}_${cell.id}`]?.ratio || 0);
    let b = Number(results?.[`b_${cell.id}`]?.ratio || 0);
    let mask = 0;
    for (let i = 0; i < (layout.maskCount || 0); i += 1) mask += Number(results?.[`m${i}_${cell.id}`]?.ratio || 0);
    // Re-normalize walkable/blocked ratios over the non-overlay pixels!
    const effArea = Math.max(0.18, 1 - Math.min(0.85, mask));
    if (mask > 0.08) {
      w = Math.min(1, w / effArea);
      b = Math.min(1, b / effArea);
    }
    let cost;
    if (b >= blockMin && w < walkMin) { cost = Infinity; blocked += 1; } else if (w >= walkMin) { cost = 1; walkable += 1; } else cost = unknownCost;
    grid[cell.r][cell.c] = cost;
  }
  // 2) Seal isolated interior pockets inside solid building roofs (any walkable/unknown cell NOT connected via
  // walkable/unknown neighbors to the player start radius NOR to a genuine street component of >= 6 walkable cells)
  if (opts.sealOverlayHoles !== false) {
    for (let pass = 0; pass < 3; pass += 1) {
      const toSeal = [];
      for (let r = 1; r < layout.rows - 1; r += 1) {
        for (let c = 1; c < layout.cols - 1; c += 1) {
          if (!Number.isFinite(grid[r][c]) || grid[r][c] <= 1.01) continue;
          let blkN = 0;
          let walkN = 0;
          for (let dr = -1; dr <= 1; dr += 1) {
            for (let dc = -1; dc <= 1; dc += 1) {
              if (!dr && !dc) continue;
              if (!Number.isFinite(grid[r + dr][c + dc])) blkN += 1;
              else if (grid[r + dr][c + dc] <= 1.01) walkN += 1;
            }
          }
          if ((blkN >= 3 && walkN === 0) || (blkN >= 5 && walkN <= 1)) toSeal.push([r, c]);
        }
      }
      if (toSeal.length === 0) break;
      for (const [r, c] of toSeal) {
        grid[r][c] = Infinity;
        blocked += 1;
      }
    }
    // Remove tiny isolated 1-3 cell walkable specks trapped completely inside building blocks (e.g. grey border pixels of player arrow)
    const minStreetCells = Math.max(2, Number(opts.minStreetComponentCells ?? 5));
    const seen = Array.from({ length: layout.rows }, () => new Array(layout.cols).fill(false));
    for (let r = 0; r < layout.rows; r += 1) {
      for (let c = 0; c < layout.cols; c += 1) {
        if (seen[r][c] || !Number.isFinite(grid[r][c])) continue;
        const comp = [[r, c]];
        seen[r][c] = true;
        let walkInComp = grid[r][c] <= 1.01 ? 1 : 0;
        let touchesRim = false;
        for (let qi = 0; qi < comp.length; qi += 1) {
          const [cr, cc] = comp[qi];
          for (let dr = -1; dr <= 1; dr += 1) {
            for (let dc = -1; dc <= 1; dc += 1) {
              if (!dr && !dc) continue;
              const nr = cr + dr;
              const nc = cc + dc;
              if (nr < 0 || nc < 0 || nr >= layout.rows || nc >= layout.cols) { touchesRim = true; continue; }
              if (seen[nr][nc] || !Number.isFinite(grid[nr][nc])) continue;
              seen[nr][nc] = true;
              if (grid[nr][nc] <= 1.01) walkInComp += 1;
              comp.push([nr, nc]);
            }
          }
        }
        // Remove isolated interior pockets trapped inside building blocks! A genuine street/corridor component MUST
        // either touch the minimap rim (`touchesRim`) OR exceed `minInteriorPocketCells` (default 18 cells) so
        // 3-8 cell grey anti-aliased halos around the player arrow / icons never trap `effStart` inside a building roof!
        const minPocket = Math.max(8, Number(opts.minInteriorPocketCells ?? 18));
        if ((!touchesRim && walkInComp < minPocket) || walkInComp < minStreetCells) {
          for (const [cr, cc] of comp) {
            if (grid[cr][cc] <= 1.01) walkable = Math.max(0, walkable - 1);
            grid[cr][cc] = Infinity;
            blocked += 1;
          }
        }
      }
    }
  }
  return { grid, walkable, blocked, total: layout.cells.length };
}

/** 8-neighbour A* over a cost grid. Returns array of [r,c] from start to goal (inclusive) or null. */
function astarGrid(grid, start, goal, opts = {}) {
  const rows = grid.length;
  const cols = grid[0]?.length || 0;
  const key = (r, c) => r * cols + c;
  const h = (r, c) => Math.hypot(r - goal[0], c - goal[1]);
  const startCost = Math.max(1, Number(opts.startRadiusFree ?? 1));
  const open = new Map();
  const g = new Map();
  const came = new Map();
  const sk = key(start[0], start[1]);
  g.set(sk, 0);
  open.set(sk, h(start[0], start[1]));
  const closed = new Set();
  const maxIter = rows * cols * 8;
  let iter = 0;
  let bestReachK = sk;
  let bestReachH = h(start[0], start[1]);
  while (open.size && iter < maxIter) {
    iter += 1;
    let bestK = null;
    let bestF = Infinity;
    for (const [k, f] of open) { if (f < bestF) { bestF = f; bestK = k; } }
    open.delete(bestK);
    const r = Math.floor(bestK / cols);
    const c = bestK % cols;
    const curH = h(r, c);
    if (bestK !== sk && curH < bestReachH - 0.35) {
      bestReachH = curH;
      bestReachK = bestK;
    }
    if (r === goal[0] && c === goal[1]) {
      const path = [[r, c]];
      let k = bestK;
      while (came.has(k)) { k = came.get(k); path.push([Math.floor(k / cols), k % cols]); }
      return { path: path.reverse(), partial: false };
    }
    closed.add(bestK);
    for (let dr = -1; dr <= 1; dr += 1) {
      for (let dc = -1; dc <= 1; dc += 1) {
        if (!dr && !dc) continue;
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nc < 0 || nr >= rows || nc >= cols) continue;
        const nk = key(nr, nc);
        if (closed.has(nk)) continue;
        let cost = grid[nr][nc];
        // The player's own cell neighbourhood is always traversable (arrow icon hides the floor)
        if (Math.hypot(nr - start[0], nc - start[1]) <= startCost) cost = Math.min(cost, 1);
        if (!Number.isFinite(cost)) continue;
        // forbid diagonal corner-cutting through blocked cells
        if (dr && dc && (!Number.isFinite(grid[r][nc]) || !Number.isFinite(grid[nr][c]))) continue;
        const step = (dr && dc ? Math.SQRT2 : 1) * cost;
        const ng = g.get(bestK) + step;
        if (ng < (g.get(nk) ?? Infinity)) {
          g.set(nk, ng);
          came.set(nk, bestK);
          open.set(nk, ng + h(nr, nc));
        }
      }
    }
  }
  if (opts.allowClosestReachable !== false && bestReachK !== sk && bestReachH <= h(start[0], start[1]) - 1.5) {
    const path = [[Math.floor(bestReachK / cols), bestReachK % cols]];
    let k = bestReachK;
    while (came.has(k)) { k = came.get(k); path.push([Math.floor(k / cols), k % cols]); }
    return { path: path.reverse(), partial: true };
  }
  return null;
}

function nearestTraversable(grid, rc, maxR = 10, start = null) {
  const [r0, c0] = rc;
  if (Number.isFinite(grid[r0]?.[c0]) && grid[r0][c0] <= 1.01) return rc;
  for (let rad = 1; rad <= maxR; rad += 1) {
    let best = null;
    for (let dr = -rad; dr <= rad; dr += 1) {
      for (let dc = -rad; dc <= rad; dc += 1) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== rad) continue;
        const r = r0 + dr;
        const c = c0 + dc;
        if (Number.isFinite(grid[r]?.[c]) && grid[r][c] <= 1.01) {
          const dGoal = Math.hypot(dr, dc);
          const dStart = start ? Math.hypot(r - start[0], c - start[1]) * 0.15 : 0;
          const score = dGoal + dStart;
          if (!best || score < best.score) best = { r, c, score };
        }
      }
    }
    if (best) return [best.r, best.c];
  }
  return null;
}

/** Line-of-sight check on the grid (Bresenham) used for straight-ray blocking + path smoothing. */
function lineFree(grid, a, b, maxCost = 1.01) {
  let [r0, c0] = a;
  const [r1, c1] = b;
  const dr = Math.abs(r1 - r0);
  const dc = Math.abs(c1 - c0);
  const sr = r0 < r1 ? 1 : -1;
  const sc = c0 < c1 ? 1 : -1;
  let err = dc - dr;
  for (;;) {
    const v = grid[r0]?.[c0];
    if (!(v <= maxCost)) return false;
    if (r0 === r1 && c0 === c1) return true;
    const e2 = 2 * err;
    if (e2 > -dr) { err -= dr; c0 += sc; }
    if (e2 < dc) { err += dc; r0 += sr; }
  }
}

/**
 * Pure planning core (offline-testable): layout + scan results -> plan.
 * goal: { bearingDeg } (world, 0=up) placed at rim, or { x, y } explicit minimap pixel.
 */
function planFromOccupancy(layout, occ, goalSpec = {}, opts = {}) {
  const { grid } = occ;
  const toRC = (x, y) => [
    Math.max(0, Math.min(layout.rows - 1, Math.floor((y - layout.y0) / layout.cellPx))),
    Math.max(0, Math.min(layout.cols - 1, Math.floor((x - layout.x0) / layout.cellPx))),
  ];
  const toXY = ([r, c]) => ({ x: layout.x0 + (c + 0.5) * layout.cellPx, y: layout.y0 + (r + 0.5) * layout.cellPx });
  const start = toRC(layout.centerX, layout.centerY);
  // If player is pressed right against a building facade (e.g. sidewalk obscured by the 14px player arrow icon),
  // snap `effStart` to the nearest real street cell within `startSnapCells` (default 8 ~ 48px) and prepend `start`!
  const startSnapR = Math.max(2, Math.round(Number(opts.startSnapCells ?? 8)));
  const effStart = (Number.isFinite(grid[start[0]]?.[start[1]]) && grid[start[0]][start[1]] <= 1.01)
    ? start
    : (nearestTraversable(grid, start, startSnapR) || start);
  let goalXY;
  let explicitGoal = false;
  if (Number.isFinite(Number(goalSpec.x)) && Number.isFinite(Number(goalSpec.y))) {
    goalXY = { x: Number(goalSpec.x), y: Number(goalSpec.y) };
    explicitGoal = true;
  } else if (Number.isFinite(Number(goalSpec.bearingDeg))) {
    const rad = (Number(goalSpec.bearingDeg) * Math.PI) / 180;
    const rr = (layout.radiusPx - layout.cellPx * 1.2) * Math.max(0.2, Math.min(1, Number(goalSpec.rimFraction ?? 1)));
    goalXY = { x: layout.centerX + Math.sin(rad) * rr, y: layout.centerY - Math.cos(rad) * rr };
  } else {
    throw new Error('planMinimapPath 需要 goal: { bearingDeg } 或 { x, y }');
  }
  const goalRaw = toRC(goalXY.x, goalXY.y);
  const snapRadius = explicitGoal ? Math.max(10, Math.round(Number(opts.goalSnapCells ?? 16))) : Math.max(6, Math.round(Number(opts.goalSnapCells ?? 14)));
  const goal = nearestTraversable(grid, goalRaw, snapRadius, effStart) || goalRaw;
  const directBlocked = !lineFree(grid, start, goalRaw, 1.01);
  const astarRes = astarGrid(grid, effStart, goal, {
    startRadiusFree: opts.startRadiusFree ?? 2.2,
    allowClosestReachable: opts.allowClosestReachable !== false,
  });
  let path = Array.isArray(astarRes) ? astarRes : astarRes?.path;
  if (path && (effStart[0] !== start[0] || effStart[1] !== start[1])) {
    path = [start, ...path];
  }
  const directBearing = bearingFromDelta(goalXY.x - layout.centerX, goalXY.y - layout.centerY);
  if (!path || path.length < 2) {
    return {
      found: false,
      reason: 'no_path',
      directBlocked,
      directBearingDeg: Math.round(directBearing * 10) / 10,
      walkableRatio: Math.round((occ.walkable / Math.max(1, occ.total)) * 1000) / 1000,
      blockedRatio: Math.round((occ.blocked / Math.max(1, occ.total)) * 1000) / 1000,
    };
  }
  // String-pulling smoothing (line-of-sight over walkable cells)
  const smooth = [path[0]];
  let anchor = 0;
  for (let i = 2; i < path.length; i += 1) {
    if (!lineFree(grid, path[anchor], path[i], 1.01)) {
      smooth.push(path[i - 1]);
      anchor = i - 1;
    }
  }
  smooth.push(path[path.length - 1]);
  const pts = smooth.map(toXY);
  pts[0] = { x: layout.centerX, y: layout.centerY };
  const lookaheadPx = Math.max(layout.cellPx * 2, Number(opts.lookaheadPx ?? 22));
  // walk along polyline to lookahead distance
  let acc = 0;
  let look = pts[pts.length - 1];
  for (let i = 1; i < pts.length; i += 1) {
    const seg = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    if (acc + seg >= lookaheadPx) {
      const t = (lookaheadPx - acc) / Math.max(1e-6, seg);
      look = { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * t };
      break;
    }
    acc += seg;
  }
  let lengthPx = 0;
  for (let i = 1; i < pts.length; i += 1) lengthPx += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  const bearingDeg = bearingFromDelta(look.x - layout.centerX, look.y - layout.centerY);
  return {
    found: true,
    bearingDeg: Math.round(bearingDeg * 10) / 10,
    directBearingDeg: Math.round(directBearing * 10) / 10,
    directBlocked,
    detourDeg: Math.round((((bearingDeg - directBearing) % 360 + 540) % 360 - 180) * 10) / 10,
    pathLengthPx: Math.round(lengthPx),
    waypoints: pts.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })),
    lookahead: { x: Math.round(look.x), y: Math.round(look.y) },
    walkableRatio: Math.round((occ.walkable / Math.max(1, occ.total)) * 1000) / 1000,
    blockedRatio: Math.round((occ.blocked / Math.max(1, occ.total)) * 1000) / 1000,
  };
}

/** Render the occupancy grid + path as ASCII (debug/HUD/offline review). */
function renderOccupancyAscii(layout, occ, plan = null) {
  const onPath = new Set();
  if (plan && plan.waypoints) {
    for (let i = 1; i < plan.waypoints.length; i += 1) {
      const a = plan.waypoints[i - 1];
      const b = plan.waypoints[i];
      const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (layout.cellPx / 2)));
      for (let k = 0; k <= n; k += 1) {
        const x = a.x + ((b.x - a.x) * k) / n;
        const y = a.y + ((b.y - a.y) * k) / n;
        onPath.add(`${Math.floor((y - layout.y0) / layout.cellPx)}_${Math.floor((x - layout.x0) / layout.cellPx)}`);
      }
    }
  }
  return occ.grid.map((row, r) => row.map((v, c) => {
    if (onPath.has(`${r}_${c}`)) return '@';
    if (!Number.isFinite(v)) return layout.cells.some((cl) => cl.r === r && cl.c === c) ? '#' : ' ';
    return v <= 1.01 ? '.' : '?';
  }).join('')).join('\n');
}

/** Live: one native scan + plan. */
async function planMinimapPath(sdk, opts = {}) {
  const layout = buildOccupancyRules(opts);
  const scan = await sdk.scan(layout.rules, { mode: opts.mode || 'fast_screen', ephemeral: true });
  const occ = occupancyFromResults(layout, scan?.results || {}, opts);
  const plan = planFromOccupancy(layout, occ, opts.goal || {}, opts);
  plan.cells = occ.total;
  plan.scanMs = Number(scan?.total_ms || 0);
  if (opts.debugAscii) plan.ascii = renderOccupancyAscii(layout, occ, plan);
  return plan;
}

module.exports = {
  buildOccupancyRules,
  occupancyFromResults,
  astarGrid,
  planFromOccupancy,
  renderOccupancyAscii,
  planMinimapPath,
  DEFAULT_WALKABLE,
  DEFAULT_BLOCKED,
};
