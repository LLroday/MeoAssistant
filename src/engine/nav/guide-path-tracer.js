'use strict';

/**
 * GAP-77: Universal Geodesic Minimap GPS Guide-Path Tracer & Pure Pursuit Controller.
 *
 * Strictly domain-agnostic computer vision + robotics navigation primitive:
 * - Samples any circular/rectangular minimap ROI in a single fast `sdk.scan` batch `hsv_ratio` grid
 *   (no custom native binary required; works identically in live fast_screen and offline MockCapture).
 * - Traces the connected colored guide path outward from the player center using geodesic BFS
 *   (never cuts diagonally across city blocks/buildings on L-turns or hairpin U-turns like centroid averaging).
 * - Automatically classifies `pathType`:
 *     - 'solid'  : contiguous navigable road/street guide line -> Pure Pursuit road-following
 *     - 'dashed' : broken point-to-point off-road/direct indicator -> hand off to 3D beacon / doorway solver
 *     - 'none'   : no guide path visible
 * - Outputs Pure Pursuit `lookaheadBearingDeg`, upcoming `curvatureDeg` (for automatic corner slowdown),
 *   `offRoad` / `rejoinBearingDeg`, and ordered `waypoints` compatible with `RouteFollower` / visual debuggers.
 */

function angleDiffDeg(currentDeg, targetDeg) {
  let d = (((Number(targetDeg) || 0) - (Number(currentDeg) || 0)) % 360 + 540) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

function bearingDegFromDelta(dx, dy) {
  // Clockwise from North: 0 = up (-Y), 90 = right (+X), 180 = down (+Y), 270 = left (-X)
  const deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
  return ((deg % 360) + 360) % 360;
}

function parseRegion(region) {
  if (Array.isArray(region) && region.length >= 4) {
    return { x: Number(region[0]), y: Number(region[1]), w: Number(region[2]), h: Number(region[3]) };
  }
  if (region && typeof region === 'object') {
    return {
      x: Number(region.x ?? 0),
      y: Number(region.y ?? 0),
      w: Number(region.w ?? region.width ?? 0),
      h: Number(region.h ?? region.height ?? 0),
    };
  }
  const parts = String(region || '').split(',').map((s) => Number(s.trim()));
  if (parts.length >= 4 && parts.every((n) => Number.isFinite(n))) {
    return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
  }
  return { x: 0, y: 0, w: 0, h: 0 };
}

/**
 * Pure deterministic geodesic path analysis over an N x N grid of guide-color match ratios.
 * Fully unit-testable offline without any screen capture.
 */
function analyzeGuideGrid(grid, opts = {}) {
  const rows = Array.isArray(grid) ? grid.length : 0;
  const cols = rows > 0 && Array.isArray(grid[0]) ? grid[0].length : 0;
  if (rows < 5 || cols < 5) {
    return {
      found: false,
      pathType: 'none',
      lookaheadBearingDeg: 0,
      farBearingDeg: 0,
      curvatureDeg: 0,
      rejoinBearingDeg: 0,
      offRoad: false,
      seedDistPx: Infinity,
      pathLengthPx: 0,
      continuity: 0,
      solidRatio: 0,
      waypoints: [],
      litCells: 0,
    };
  }

  const cellSizePx = Math.max(2, Number(opts.cellSizePx ?? 8));
  const cx = opts.centerCol !== undefined ? Number(opts.centerCol) : (cols - 1) / 2;
  const cy = opts.centerRow !== undefined ? Number(opts.centerRow) : (rows - 1) / 2;
  const minCellRatio = Math.max(0.02, Number(opts.minCellRatio ?? 0.10));
  const solidCellRatio = Math.max(minCellRatio, Number(opts.solidCellRatio ?? 0.30));
  const seedMaxDistCells = Math.max(1.5, Number(opts.seedMaxDistCells ?? 5.0));
  const lookaheadCells = Math.max(1.5, Number(opts.lookaheadCells ?? 4.0));
  const farLookaheadCells = Math.max(lookaheadCells + 1.5, Number(opts.farLookaheadCells ?? 8.0));
  const maxGapCells = Math.max(1, Math.min(4, Math.round(Number(opts.maxGapCells ?? 2))));
  const minExcludeCenterCells = Math.max(0, Number(opts.excludeCenterCells ?? 0.6));

  // 1) Collect all lit cells
  const lit = [];
  const isLit = Array.from({ length: rows }, () => new Uint8Array(cols));
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const val = Number(grid[r][c] || 0);
      const distFromCenter = Math.hypot(c - cx, r - cy);
      if (val >= minCellRatio && distFromCenter >= minExcludeCenterCells) {
        isLit[r][c] = 1;
        lit.push({ r, c, val, distFromCenter });
      }
    }
  }

  if (lit.length < 3) {
    return {
      found: false,
      pathType: 'none',
      lookaheadBearingDeg: 0,
      farBearingDeg: 0,
      curvatureDeg: 0,
      rejoinBearingDeg: 0,
      offRoad: false,
      seedDistPx: Infinity,
      pathLengthPx: 0,
      continuity: 0,
      solidRatio: 0,
      waypoints: [],
      litCells: lit.length,
    };
  }

  // 2) Select nearest road seed cell(s) to player center
  lit.sort((a, b) => (a.distFromCenter - b.distFromCenter) || (b.val - a.val));
  const seed = lit[0];
  const seedDistPx = Math.round(seed.distFromCenter * cellSizePx * 10) / 10;
  const offRoad = seed.distFromCenter > 2.6;
  const rejoinBearingDeg = Math.round(bearingDegFromDelta(seed.c - cx, seed.r - cy) * 10) / 10;

  // 3) Strict strong-pixel geodesic search from seed (requires solid-strength pixels >= solidConnectRatio
  //    so faint anti-aliased bleed never bridges parallel U-turn lanes or adjacent dashes!)
  const solidConnectRatio = Math.max(minCellRatio, solidCellRatio * 0.95);
  const INF = 1e9;
  const solidDist = Array.from({ length: rows }, () => new Float64Array(cols).fill(INF));
  const solidParent = Array.from({ length: rows }, () => new Array(cols).fill(null));
  // Prefer strongest lit cell near center as solid seed (falls back to closest lit seed)
  const strongLit = lit.filter((p) => p.val >= solidConnectRatio);
  const solidSeed = (strongLit.length > 0 && strongLit[0].distFromCenter <= seed.distFromCenter + 2.5)
    ? strongLit[0]
    : seed;
  const qSolid = [[solidSeed.r, solidSeed.c]];
  solidDist[solidSeed.r][solidSeed.c] = 0;

  const DIRS8 = [
    [-1, 0, 1], [1, 0, 1], [0, -1, 1], [0, 1, 1],
    [-1, -1, 1.414], [-1, 1, 1.414], [1, -1, 1.414], [1, 1, 1.414],
  ];

  // Dijkstra-like relaxation over strong road pixels
  let head = 0;
  while (head < qSolid.length) {
    const [r, c] = qSolid[head++];
    const d0 = solidDist[r][c];
    for (const [dr, dc, stepCost] of DIRS8) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      if (!isLit[nr][nc] || Number(grid[nr][nc] || 0) < solidConnectRatio) continue;
      const nd = d0 + stepCost;
      if (nd + 1e-6 < solidDist[nr][nc]) {
        solidDist[nr][nc] = nd;
        solidParent[nr][nc] = [r, c];
        qSolid.push([nr, nc]);
      }
    }
  }

  let solidCount = 0;
  let solidStrongCount = 0;
  let solidRatioSum = 0;
  let maxSolidDist = 0;
  let farSolidCell = [solidSeed.r, solidSeed.c];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      if (solidDist[r][c] < INF) {
        solidCount += 1;
        const v = Number(grid[r][c] || 0);
        solidRatioSum += v;
        if (v >= solidCellRatio) solidStrongCount += 1;
        if (solidDist[r][c] > maxSolidDist) {
          maxSolidDist = solidDist[r][c];
          farSolidCell = [r, c];
        }
      }
    }
  }

  // 4) Gap-bridged geodesic search (bridges 1..maxGapCells empty gaps for dashed lead-ins / dashed off-road lines)
  const bridgeDist = Array.from({ length: rows }, () => new Float64Array(cols).fill(INF));
  const bridgeParent = Array.from({ length: rows }, () => new Array(cols).fill(null));
  const bridgeJumps = Array.from({ length: rows }, () => new Int32Array(cols).fill(0));
  const qBridge = [[seed.r, seed.c]];
  bridgeDist[seed.r][seed.c] = 0;

  head = 0;
  while (head < qBridge.length) {
    const [r, c] = qBridge[head++];
    const d0 = bridgeDist[r][c];
    const j0 = bridgeJumps[r][c];
    for (let dr = -maxGapCells; dr <= maxGapCells; dr += 1) {
      for (let dc = -maxGapCells; dc <= maxGapCells; dc += 1) {
        if (dr === 0 && dc === 0) continue;
        const nr = r + dr;
        const nc = c + dc;
        if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
        if (!isLit[nr][nc]) continue;
        const stepEuclid = Math.hypot(dr, dc);
        const isJump = Math.max(Math.abs(dr), Math.abs(dc)) > 1;
        // Penalize jumping across empty space slightly so connected road arms are ALWAYS preferred over jumping across U-turn medians!
        const cost = stepEuclid + (isJump ? 1.85 : 0);
        const nd = d0 + cost;
        if (nd + 1e-6 < bridgeDist[nr][nc]) {
          bridgeDist[nr][nc] = nd;
          bridgeParent[nr][nc] = [r, c];
          bridgeJumps[nr][nc] = j0 + (isJump ? 1 : 0);
          qBridge.push([nr, nc]);
        }
      }
    }
  }

  // Find longest bridged trunk endpoint AND measure whether a contiguous solid road exists along it!
  let maxBridgeDist = 0;
  let farBridgeCell = [seed.r, seed.c];
  let bridgedCount = 0;
  let bridgedStrongCount = 0;
  let bridgedRatioSum = 0;
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      if (bridgeDist[r][c] < INF) {
        bridgedCount += 1;
        const v = Number(grid[r][c] || 0);
        bridgedRatioSum += v;
        if (v >= solidCellRatio) bridgedStrongCount += 1;
        if (bridgeDist[r][c] > maxBridgeDist) {
          maxBridgeDist = bridgeDist[r][c];
          farBridgeCell = [r, c];
        }
      }
    }
  }

  // Choose strict solid trunk whenever the solid component is substantial (avoids ever jumping across a U-turn median!)
  const useSolidTrunk = maxSolidDist >= Math.min(lookaheadCells, 3.5) && solidCount >= 5;
  const activeParent = useSolidTrunk ? solidParent : bridgeParent;
  const activeDist = useSolidTrunk ? solidDist : bridgeDist;
  const activeFar = useSolidTrunk ? farSolidCell : farBridgeCell;

  // 5) Reconstruct ordered trunk polyline from seed -> farthest endpoint
  const rawChain = [];
  let cur = activeFar;
  let guard = 0;
  while (cur && guard < rows * cols) {
    rawChain.push({
      r: cur[0],
      c: cur[1],
      geoDist: activeDist[cur[0]][cur[1]],
      val: Number(grid[cur[0]][cur[1]] || 0),
      jumps: useSolidTrunk ? 0 : bridgeJumps[cur[0]][cur[1]],
    });
    cur = activeParent[cur[0]][cur[1]];
    guard += 1;
  }
  rawChain.reverse();

  // Count longest contiguous (no-jump) run along the chosen trunk to detect dashed lead-in -> solid highway!
  let longestContigOnTrunk = 0;
  let curContig = 0;
  let trunkJumps = 0;
  let trunkStrong = 0;
  for (let i = 0; i < rawChain.length; i += 1) {
    if (rawChain[i].val >= solidCellRatio) trunkStrong += 1;
    if (i === 0) {
      curContig = 1;
    } else {
      const cheb = Math.max(Math.abs(rawChain[i].r - rawChain[i - 1].r), Math.abs(rawChain[i].c - rawChain[i - 1].c));
      if (cheb <= 1) {
        curContig += 1;
      } else {
        trunkJumps += 1;
        curContig = 1;
      }
    }
    if (curContig > longestContigOnTrunk) longestContigOnTrunk = curContig;
  }

  const maxTrunkDist = rawChain.length > 0 ? rawChain[rawChain.length - 1].geoDist : 0;
  const pathLengthPx = Math.round(maxTrunkDist * cellSizePx * 10) / 10;
  const solidAvgRatio = solidCount > 0 ? solidRatioSum / solidCount : 0;
  const bridgedAvgRatio = bridgedCount > 0 ? bridgedRatioSum / bridgedCount : 0;
  const strongRatio = rawChain.length > 0 ? trunkStrong / rawChain.length : 0;
  const continuity = Math.round(Math.min(1, longestContigOnTrunk / Math.max(1, rawChain.length)) * 1000) / 1000;

  // 6) Classify 'solid' vs 'dashed' vs 'none'
  // Solid road: contiguous strong-pixel road >= 4.5 cells with high fill ratio (>=0.62),
  // OR a short dashed lead-in joining a long contiguous strong road (>= 6 strong cells).
  let longestStrongContig = 0;
  let curStrongContig = 0;
  for (let i = 0; i < rawChain.length; i += 1) {
    const isStrong = rawChain[i].val >= solidConnectRatio;
    const isAdj = i === 0 || Math.max(Math.abs(rawChain[i].r - rawChain[i - 1].r), Math.abs(rawChain[i].c - rawChain[i - 1].c)) <= 1;
    if (isStrong && isAdj) {
      curStrongContig += 1;
      if (curStrongContig > longestStrongContig) longestStrongContig = curStrongContig;
    } else if (isStrong) {
      curStrongContig = 1;
    } else {
      curStrongContig = 0;
    }
  }

  let pathType = 'none';
  if (rawChain.length >= 2 && maxTrunkDist >= 1.5) {
    const hasSolidComponent = maxSolidDist >= 4.5 && solidCount >= 6 && (solidStrongCount / Math.max(1, solidCount)) >= 0.62;
    const hasSolidRoadAhead = longestStrongContig >= 6 && strongRatio >= 0.62;
    if (hasSolidComponent || hasSolidRoadAhead) {
      pathType = 'solid';
    } else {
      pathType = 'dashed';
    }
  }

  // 7) Pure Pursuit lookahead & curvature along geodesic trunk
  const pickAtDist = (targetD) => {
    if (rawChain.length === 0) return { r: cy, c: cx };
    for (let i = 0; i < rawChain.length; i += 1) {
      if (rawChain[i].geoDist >= targetD) return rawChain[i];
    }
    return rawChain[rawChain.length - 1];
  };

  // If player is noticeably off-road (seedDist > 2.6 cells), blend toward seed + early road point so we rejoin smoothly
  const effLookDist = offRoad ? Math.min(lookaheadCells * 0.55, maxTrunkDist) : Math.min(lookaheadCells, maxTrunkDist);
  const lookPt = pickAtDist(effLookDist);
  const farPt = pickAtDist(Math.min(farLookaheadCells, maxTrunkDist));

  // If seed is very far off-road (> seedMaxDistCells), steer directly to rejoin road first
  const steerTarget = (seed.distFromCenter > seedMaxDistCells) ? seed : lookPt;
  const lookaheadBearingDeg = Math.round(bearingDegFromDelta(steerTarget.c - cx, steerTarget.r - cy) * 10) / 10;
  const farBearingDeg = Math.round(bearingDegFromDelta(farPt.c - cx, farPt.r - cy) * 10) / 10;
  const curvatureDeg = Math.round(Math.abs(angleDiffDeg(lookaheadBearingDeg, farBearingDeg)) * 10) / 10;

  // Downsample trunk to clean waypoints (grid coordinates; caller maps to screen px)
  const waypoints = rawChain.map((pt) => ({
    col: pt.c,
    row: pt.r,
    dxPx: Math.round((pt.c - cx) * cellSizePx),
    dyPx: Math.round((pt.r - cy) * cellSizePx),
    geoDistPx: Math.round(pt.geoDist * cellSizePx * 10) / 10,
  }));

  return {
    found: pathType !== 'none',
    pathType,
    lookaheadBearingDeg,
    farBearingDeg,
    curvatureDeg,
    rejoinBearingDeg,
    offRoad,
    seedDistPx,
    pathLengthPx,
    continuity,
    solidRatio: Math.round(strongRatio * 1000) / 1000,
    trunkJumps,
    longestSolidRun: longestContigOnTrunk,
    waypoints,
    litCells: lit.length,
  };
}

/**
 * Live minimap GPS guide-path tracer using a single batched `sdk.scan` call.
 * Optionally samples player heading from a center arrow ROI on the same frame (`fresh: false`).
 */
const _odometryStore = new Map();

function resetGuideOdometry(slot = null) {
  if (!slot) {
    _odometryStore.clear();
  } else {
    _odometryStore.delete(String(slot));
  }
}

/**
 * Pure 2D sub-pixel normalized cross-correlation (NCC) with 3x3 Hessian peak fit
 * between two consecutive minimap background grids (masking out the center player icon).
 *
 * If map features shift by (shiftCols, shiftRows) between prevGrid -> currGrid,
 * the player moved in world direction (-shiftCols, -shiftRows):
 *   headingDeg = compass atan2(-shiftCols, shiftRows)  (0=N, 90=E, 180=S, 270=W)
 */
function analyzeOdometryShift(prevGrid, currGrid, opts = {}) {
  const rows = Array.isArray(prevGrid) ? prevGrid.length : 0;
  const cols = rows > 0 && Array.isArray(prevGrid[0]) ? prevGrid[0].length : 0;
  if (rows < 7 || cols < 7 || !Array.isArray(currGrid) || currGrid.length !== rows) {
    return { valid: false, headingDeg: null, shiftCells: 0, shiftCols: 0, shiftRows: 0, corr: 0, stalled: false };
  }

  const midR = (rows - 1) / 2;
  const midC = (cols - 1) / 2;
  const maxShift = Math.max(1, Math.min(5, Math.round(Number(opts.maxShiftCells ?? 3))));
  const innerR = Math.max(1.2, Number(opts.innerRadiusCells ?? (Math.min(rows, cols) * 0.15)));
  const outerR = Math.min(Math.min(midR, midC) - 0.3, Number(opts.outerRadiusCells ?? (Math.min(rows, cols) * 0.38)));
  const minCorr = Number(opts.minCorr ?? 0.55);
  const minShiftCells = Number(opts.minShiftCells ?? 0.25);

  // Precompute valid annulus coordinates once
  const maskCoords = [];
  for (let r = maxShift; r < rows - maxShift; r += 1) {
    for (let c = maxShift; c < cols - maxShift; c += 1) {
      const rad = Math.hypot(r - midR, c - midC);
      if (rad >= innerR && rad <= outerR) {
        maskCoords.push([r, c]);
      }
    }
  }
  if (maskCoords.length < 16) {
    return { valid: false, headingDeg: null, shiftCells: 0, shiftCols: 0, shiftRows: 0, corr: 0, stalled: false };
  }

  const size = maxShift * 2 + 1;
  const scoreGrid = Array.from({ length: size }, () => new Float64Array(size).fill(-1));
  let bestCorr = -2;
  let bestDr = 0;
  let bestDc = 0;

  for (let dr = -maxShift; dr <= maxShift; dr += 1) {
    for (let dc = -maxShift; dc <= maxShift; dc += 1) {
      let s0 = 0;
      let s1 = 0;
      for (let i = 0; i < maskCoords.length; i += 1) {
        const [r, c] = maskCoords[i];
        s0 += Number(prevGrid[r][c] || 0);
        s1 += Number(currGrid[r + dr][c + dc] || 0);
      }
      const m0 = s0 / maskCoords.length;
      const m1 = s1 / maskCoords.length;
      let num = 0;
      let d0 = 0;
      let d1 = 0;
      for (let i = 0; i < maskCoords.length; i += 1) {
        const [r, c] = maskCoords[i];
        const a = Number(prevGrid[r][c] || 0) - m0;
        const b = Number(currGrid[r + dr][c + dc] || 0) - m1;
        num += a * b;
        d0 += a * a;
        d1 += b * b;
      }
      const corr = (d0 > 1e-6 && d1 > 1e-6) ? (num / Math.sqrt(d0 * d1)) : 0;
      scoreGrid[dr + maxShift][dc + maxShift] = corr;
      if (corr > bestCorr) {
        bestCorr = corr;
        bestDr = dr;
        bestDc = dc;
      }
    }
  }

  let subDr = bestDr;
  let subDc = bestDc;
  if (bestDr > -maxShift && bestDr < maxShift && bestDc > -maxShift && bestDc < maxShift) {
    const ri = bestDr + maxShift;
    const ci = bestDc + maxShift;
    const f00 = scoreGrid[ri][ci];
    const fx = 0.5 * (scoreGrid[ri][ci + 1] - scoreGrid[ri][ci - 1]);
    const fy = 0.5 * (scoreGrid[ri + 1][ci] - scoreGrid[ri - 1][ci]);
    const fxx = scoreGrid[ri][ci + 1] - 2 * f00 + scoreGrid[ri][ci - 1];
    const fyy = scoreGrid[ri + 1][ci] - 2 * f00 + scoreGrid[ri - 1][ci];
    const fxy = 0.25 * (
      scoreGrid[ri + 1][ci + 1] - scoreGrid[ri + 1][ci - 1]
      - scoreGrid[ri - 1][ci + 1] + scoreGrid[ri - 1][ci - 1]
    );
    const det = fxx * fyy - fxy * fxy;
    if (det > 1e-6 && fxx < 0 && fyy < 0) {
      const dcOff = -(fyy * fx - fxy * fy) / det;
      const drOff = -(fxx * fy - fxy * fx) / det;
      subDc += Math.max(-0.75, Math.min(0.75, dcOff));
      subDr += Math.max(-0.75, Math.min(0.75, drOff));
    }
  }

  const shiftCells = Math.hypot(subDc, subDr);
  const valid = bestCorr >= minCorr && shiftCells >= minShiftCells;
  const stalled = bestCorr >= minCorr && shiftCells < Math.min(0.18, minShiftCells * 0.65);
  const headingDeg = valid
    ? Math.round(bearingDegFromDelta(-subDc, -subDr) * 10) / 10
    : null;

  return {
    valid,
    headingDeg,
    shiftCells: Math.round(shiftCells * 100) / 100,
    shiftCols: Math.round(subDc * 100) / 100,
    shiftRows: Math.round(subDr * 100) / 100,
    corr: Math.round(bestCorr * 1000) / 1000,
    stalled,
  };
}

/**
 * Live SDK wrapper: captures minimap once via batched `sdk.scan`, traces geodesic GPS guide path,
 * optionally fuses single-frame minimap visual-odometry heading (`opts.odometry`, zero arrow-shape
 * dependency!) and/or player heading arrow (`opts.heading`).
 */
async function traceGuidePath(sdk, opts = {}) {
  const reg = parseRegion(opts.region || opts.minimapRegion);
  if (reg.w <= 0 || reg.h <= 0) {
    throw new Error('meo.nav.traceGuidePath 需要有效的 minimap region (x,y,w,h)');
  }

  const gridSize = Math.max(9, Math.min(25, Math.round(Number(opts.gridSize ?? 19))));
  const cellW = reg.w / gridSize;
  const cellH = reg.h / gridSize;
  const cellSizePx = (cellW + cellH) * 0.5;
  const centerX = Number(opts.centerX ?? (reg.x + reg.w / 2));
  const centerY = Number(opts.centerY ?? (reg.y + reg.h / 2));
  const radiusPx = Number(opts.radiusPx ?? (Math.min(reg.w, reg.h) * 0.46));
  const circular = opts.circular !== false;

  const hsv = opts.hsv || opts;
  const hMin = Number(hsv.hMin ?? 40);
  const hMax = Number(hsv.hMax ?? 68);
  const sMin = Number(hsv.sMin ?? 58);
  const sMax = Number(hsv.sMax ?? 100);
  const vMin = Number(hsv.vMin ?? 70);
  const vMax = Number(hsv.vMax ?? 100);

  // Fast 1:1 native C# pixel geodesic road tracer + 360-deg bilateral-symmetry static pointer heading + optional translucent white view-cone camera yaw (~2ms!)
  const ptrCfg = opts.pointer === true ? {} : (opts.pointer && typeof opts.pointer === 'object' ? opts.pointer : null);
  const coneCfg = opts.viewCone === true ? {} : (opts.viewCone && typeof opts.viewCone === 'object' ? opts.viewCone : null);
  if (opts.native === true || ptrCfg || coneCfg) {
    const nativeRule = {
      id: 'guide_native',
      kind: 'guide_path',
      region: `${Math.round(reg.x)},${Math.round(reg.y)},${Math.round(reg.w)},${Math.round(reg.h)}`,
      centerX,
      centerY,
      radiusPx,
      excludeInnerRadiusPx: Number(opts.excludeInnerRadiusPx ?? 11),
      hMin,
      hMax,
      sMin,
      sMax,
      vMin,
      vMax,
      lookaheadPx: Number(opts.lookaheadPx ?? 26),
      farLookaheadPx: Number(opts.farLookaheadPx ?? 52),
      solidMinLengthPx: Number(opts.solidMinLengthPx ?? 26),
      solidMinPixels: Number(opts.solidMinPixels ?? 80),
      stanleyGain: Number(opts.stanleyGain ?? 1.35),
      offRoadDistPx: Number(opts.offRoadDistPx ?? 14),
      enablePointer: opts.pointer !== false,
      ptrRadiusPx: Number(ptrCfg?.radiusPx ?? 14),
      ptrHMin: Number(ptrCfg?.hMin ?? 0),
      ptrHMax: Number(ptrCfg?.hMax ?? 360),
      ptrSMin: Number(ptrCfg?.sMin ?? 0),
      ptrSMax: Number(ptrCfg?.sMax ?? 48),
      ptrVMin: Number(ptrCfg?.vMin ?? 76),
      ptrVMax: Number(ptrCfg?.vMax ?? 100),
      enableViewCone: Boolean(coneCfg),
      coneInnerRadiusPx: Number(coneCfg?.innerRadiusPx ?? (Number(ptrCfg?.radiusPx ?? 14) + 1)),
      coneOuterRadiusPx: Number(coneCfg?.outerRadiusPx ?? 33.5),
      coneFovDeg: Number(coneCfg?.fovDeg ?? 82),
      coneMinScore: Number(coneCfg?.minScore ?? 0.90),
    };
    const nativeChecks = [nativeRule];
    // GAP-87: optional target marker HSV fused into the EXACT SAME sdk.scan frame -> zero extra capture!
    const tgtCfg = (opts.targetHsv && typeof opts.targetHsv === 'object') ? opts.targetHsv : null;
    if (tgtCfg) {
      nativeChecks.push({
        id: 'guide_target',
        kind: 'hsv_blobs',
        step: 1,
        maxBlobs: Math.max(8, Number(tgtCfg.maxBlobs ?? 12)),
        sortBy: 'area',
        region: String(tgtCfg.region || `${Math.round(reg.x)},${Math.round(reg.y)},${Math.round(reg.w)},${Math.round(reg.h)}`),
        hMin: Number(tgtCfg.hMin ?? 168),
        hMax: Number(tgtCfg.hMax ?? 206),
        sMin: Number(tgtCfg.sMin ?? 20),
        sMax: Number(tgtCfg.sMax ?? 100),
        vMin: Number(tgtCfg.vMin ?? 70),
        vMax: Number(tgtCfg.vMax ?? 100),
        minArea: Number(tgtCfg.minArea ?? 5),
        maxArea: Number(tgtCfg.maxArea ?? 420),
      });
    }
    let nativeError = null;
    const nativeScan = await sdk.scan(nativeChecks, {
      mode: opts.mode || 'fast_screen',
      ephemeral: true,
    }).catch((e) => { nativeError = e; return null; });
    const ng = nativeScan?.results?.guide_native;
    let targetWorldBearing;
    let targetDistPx;
    if (tgtCfg && nativeScan?.results?.guide_target) {
      const minR = Number(tgtCfg.minRadiusPx ?? 20);
      const maxR = Number(tgtCfg.maxRadiusPx ?? (radiusPx + 12));
      const cands = (nativeScan.results.guide_target.blobs || [])
        .map((b) => {
          const x = Number(b.cx ?? b.centerX ?? b.x ?? 0);
          const y = Number(b.cy ?? b.centerY ?? b.y ?? 0);
          return { x, y, r: Math.hypot(x - centerX, y - centerY), area: Number(b.area ?? 0) };
        })
        .filter((b) => b.r >= minR && b.r <= maxR)
        .sort((a, b) => b.area - a.area);
      if (cands.length > 0) {
        targetWorldBearing = Math.round(bearingDegFromDelta(cands[0].x - centerX, cands[0].y - centerY) * 10) / 10;
        targetDistPx = Math.round(cands[0].r * 10) / 10;
      }
    }
    // GAP-79 fix: the native sensor answered (even with NO guide line, e.g. no tracked quest) -> keep its
    // static pointer heading instead of silently falling back to the slow JS grid that drops the heading.
    if (ng && (ng.nativeGuide || ng.pointerFound !== undefined || ng.totalPixels !== undefined)) {
      const hasPath = Boolean(ng.nativeGuide && ng.found !== false);
      return {
        ...ng,
        found: hasPath ? ng.found !== false : false,
        pathType: hasPath ? ng.pathType : 'none',
        worldBearing: hasPath ? (ng.stanleyBearingDeg ?? ng.lookaheadBearingDeg ?? 0) : undefined,
        ...(targetWorldBearing !== undefined ? { targetWorldBearing, targetFound: true, targetDistPx } : { targetFound: false }),
        captureMs: Number(nativeScan?.capture_ms || 0),
        totalMs: Number(nativeScan?.total_ms || 0),
      };
    }
    if (opts.requireNative === true) {
      throw new Error(`meo.nav.traceGuidePath 原生 guide_path 传感器不可用：${nativeError ? nativeError.message : '返回空结果'}（请确认 winhelper 已更新且窗口可见）`);
    }
    if (nativeError && !traceGuidePath._warned) {
      traceGuidePath._warned = true;
      sdk.log?.(`[traceGuidePath] ⚠ 原生 guide_path 传感器调用失败，已降级为 JS 粗栅格（无静态朝向）：${nativeError.message}`);
    }
  }

  const rules = [];
  const ruleCoords = [];
  for (let r = 0; r < gridSize; r += 1) {
    for (let c = 0; c < gridSize; c += 1) {
      const px = reg.x + c * cellW;
      const py = reg.y + r * cellH;
      const midX = px + cellW * 0.5;
      const midY = py + cellH * 0.5;
      if (circular && Math.hypot(midX - centerX, midY - centerY) > radiusPx) continue;
      const id = `g_${r}_${c}`;
      rules.push({
        id,
        kind: 'hsv_ratio',
        region: `${Math.round(px)},${Math.round(py)},${Math.max(2, Math.round(cellW))},${Math.max(2, Math.round(cellH))}`,
        hMin,
        hMax,
        sMin,
        sMax,
        vMin,
        vMax,
      });
      ruleCoords.push([id, r, c]);
    }
  }

  // Optional single-frame Minimap Visual Odometry grid (appended to SAME sdk.scan batch -> zero extra capture!)
  const odomCfg = opts.odometry === true ? {} : (opts.odometry && typeof opts.odometry === 'object' ? opts.odometry : null);
  const odomSize = odomCfg ? Math.max(11, Math.min(21, Math.round(Number(odomCfg.gridSize ?? 15)))) : 0;
  const odomCoords = [];
  if (odomCfg) {
    const oCellW = reg.w / odomSize;
    const oCellH = reg.h / odomSize;
    const oHsv = odomCfg.hsv || {};
    const oHMin = Number(oHsv.hMin ?? 0);
    const oHMax = Number(oHsv.hMax ?? 360);
    const oSMin = Number(oHsv.sMin ?? 0);
    const oSMax = Number(oHsv.sMax ?? 35);
    const oVMin = Number(oHsv.vMin ?? 22);
    const oVMax = Number(oHsv.vMax ?? 100);
    for (let r = 0; r < odomSize; r += 1) {
      for (let c = 0; c < odomSize; c += 1) {
        const px = reg.x + c * oCellW;
        const py = reg.y + r * oCellH;
        const midX = px + oCellW * 0.5;
        const midY = py + oCellH * 0.5;
        if (circular && Math.hypot(midX - centerX, midY - centerY) > radiusPx * 1.04) continue;
        const id = `o_${r}_${c}`;
        rules.push({
          id,
          kind: 'hsv_ratio',
          region: `${Math.round(px)},${Math.round(py)},${Math.max(2, Math.round(oCellW))},${Math.max(2, Math.round(oCellH))}`,
          hMin: oHMin,
          hMax: oHMax,
          sMin: oSMin,
          sMax: oSMax,
          vMin: oVMin,
          vMax: oVMax,
        });
        odomCoords.push([id, r, c]);
      }
    }
  }

  const scanRes = await sdk.scan(rules, {
    mode: opts.mode || 'fast_screen',
    ephemeral: true,
  });

  const grid = Array.from({ length: gridSize }, () => new Array(gridSize).fill(0));
  for (const [id, r, c] of ruleCoords) {
    grid[r][c] = Number(scanRes?.results?.[id]?.ratio || 0);
  }

  const centerCol = (centerX - reg.x) / cellW - 0.5;
  const centerRow = (centerY - reg.y) / cellH - 0.5;
  const analysis = analyzeGuideGrid(grid, {
    cellSizePx,
    centerCol,
    centerRow,
    minCellRatio: opts.minCellRatio,
    solidCellRatio: opts.solidCellRatio,
    seedMaxDistCells: opts.seedMaxDistPx ? Number(opts.seedMaxDistPx) / cellSizePx : opts.seedMaxDistCells,
    lookaheadCells: opts.lookaheadPx ? Number(opts.lookaheadPx) / cellSizePx : opts.lookaheadCells,
    farLookaheadCells: opts.farLookaheadPx ? Number(opts.farLookaheadPx) / cellSizePx : opts.farLookaheadCells,
    maxGapCells: opts.maxGapCells,
    excludeCenterCells: opts.excludeCenterPx ? Number(opts.excludeCenterPx) / cellSizePx : opts.excludeCenterCells,
  });

  // Map waypoints to screen coordinates
  const screenWaypoints = analysis.waypoints.map((wp) => ({
    x: Math.round(centerX + wp.dxPx),
    y: Math.round(centerY + wp.dyPx),
    geoDistPx: wp.geoDistPx,
  }));

  const out = {
    ...analysis,
    waypoints: screenWaypoints,
    captureMs: Number(scanRes?.capture_ms || 0),
    gridSize,
  };

  // Evaluate single-frame minimap visual odometry (primary heading source when moving!)
  if (odomCfg) {
    const odomGrid = Array.from({ length: odomSize }, () => new Array(odomSize).fill(0));
    for (const [id, r, c] of odomCoords) {
      odomGrid[r][c] = Number(scanRes?.results?.[id]?.ratio || 0);
    }
    const slot = String(odomCfg.slot || 'default');
    const now = Date.now();
    const maxLagMs = Math.max(500, Number(odomCfg.maxLagMs ?? 2600));
    const prev = odomCfg.reset ? null : _odometryStore.get(slot);
    _odometryStore.set(slot, { grid: odomGrid, ts: now });

    if (prev && (now - prev.ts) <= maxLagMs && prev.grid.length === odomSize) {
      const oCellPx = ((reg.w / odomSize) + (reg.h / odomSize)) * 0.5;
      const oRes = analyzeOdometryShift(prev.grid, odomGrid, {
        maxShiftCells: odomCfg.maxShiftCells ?? 3,
        minCorr: odomCfg.minCorr ?? 0.55,
        minShiftCells: odomCfg.minShiftCells ?? 0.25,
      });
      out.odometry = {
        ...oRes,
        shiftPx: Math.round(oRes.shiftCells * oCellPx * 10) / 10,
        dtMs: now - prev.ts,
      };
      if (oRes.valid && Number.isFinite(oRes.headingDeg)) {
        out.headingValid = true;
        out.headingSource = 'odometry';
        out.playerHeadingDeg = oRes.headingDeg;
        out.bearingDeg = out.found
          ? Math.round(angleDiffDeg(out.playerHeadingDeg, out.lookaheadBearingDeg) * 10) / 10
          : 0;
      }
    } else {
      out.odometry = { valid: false, headingDeg: null, shiftCells: 0, shiftPx: 0, corr: 0, stalled: false, dtMs: 0 };
    }
  }

  // Optional player arrow heading fallback (only if odometry did not already lock a valid heading)
  if (!out.headingValid && opts.heading && typeof sdk.hsvBlobAnalyze === 'function') {
    const hCfg = opts.heading;
    const hReg = hCfg.region || `${Math.max(0, Math.round(centerX - 14))},${Math.max(0, Math.round(centerY - 14))},28,28`;
    const hParsed = parseRegion(hReg);
    const arrow = await sdk.hsvBlobAnalyze({
      region: hReg,
      hsvSpace: hCfg.hsvSpace === 'std' ? 'deg' : (hCfg.hsvSpace || 'deg'),
      hMin: Number(hCfg.hMin ?? 0),
      hMax: Number(hCfg.hMax ?? 360),
      sMin: Number(hCfg.sMin ?? 0),
      sMax: Number(hCfg.sMax ?? 30),
      vMin: Number(hCfg.vMin ?? 80),
      vMax: Number(hCfg.vMax ?? 100),
      minArea: Number(hCfg.minArea ?? 12),
      maxArea: Number(hCfg.maxArea ?? 240),
      nearX: hParsed.w / 2,
      nearY: hParsed.h / 2,
      computeHeading: true,
      fresh: hCfg.fresh !== false,
    }).catch(() => ({ found: false }));
    const ang = arrow?.angleDeg ?? arrow?.headingDeg;
    const minEigen = Number(hCfg.minEigenRatio ?? 1.25);
    const validHeading = Boolean(
      arrow && arrow.found && Number.isFinite(Number(ang))
      && (arrow.headingValid || Number(arrow.best?.eigenRatio) >= minEigen),
    );
    out.headingValid = validHeading;
    if (validHeading) {
      out.headingSource = 'arrow';
      out.playerHeadingDeg = Math.round(Number(ang) * 10) / 10;
      out.bearingDeg = out.found
        ? Math.round(angleDiffDeg(out.playerHeadingDeg, out.lookaheadBearingDeg) * 10) / 10
        : 0;
    }
  }

  return out;
}

module.exports = {
  analyzeGuideGrid,
  analyzeOdometryShift,
  resetGuideOdometry,
  traceGuidePath,
  angleDiffDeg,
  bearingDegFromDelta,
};
