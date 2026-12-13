'use strict';

/**
 * GAP-75: Universal Combinatorial & Strategy Optimizer (`meo.solver`)
 *
 * Strictly domain-agnostic optimization primitives running at native V8 speed:
 * - beamSearch: bounded-width best-first tree/state search with time budget
 * - anneal: deterministic simulated annealing with temperature schedule
 * - optimizePolyomino: general 2D grid rectangular/polyomino placement & subset optimizer
 *   combining multi-order greedy/beam seeding + simulated annealing + local 1-opt/2-opt polish
 * - rankCandidates: marginal-EV ranking for drafting, shopping, or selection decisions
 */

function createRng(seed = 1337) {
  let s = (Number(seed) >>> 0) || 1337;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bounded Beam Search over arbitrary states.
 */
function beamSearch(opts = {}) {
  const {
    initialState,
    expand,
    score,
    isTerminal = null,
    keyOf = null,
    beamWidth = 24,
    maxDepth = 16,
    timeBudgetMs = 200,
  } = opts || {};

  if (typeof expand !== 'function' || typeof score !== 'function') {
    throw new Error('meo.solver.beamSearch 需要 expand(state, depth) 与 score(state) 回调');
  }

  const width = Math.max(1, Math.min(500, Math.round(Number(beamWidth) || 24)));
  const depthLimit = Math.max(1, Math.min(200, Math.round(Number(maxDepth) || 16)));
  const budget = Math.max(5, Math.min(10000, Number(timeBudgetMs) || 200));
  const startMs = Date.now();
  let evaluations = 0;

  const evalScore = (st) => {
    evaluations += 1;
    const v = Number(score(st));
    return Number.isFinite(v) ? v : -Infinity;
  };

  let bestState = initialState;
  let bestScore = evalScore(initialState);
  let frontier = [{ state: initialState, score: bestScore }];
  let reachedDepth = 0;

  for (let depth = 0; depth < depthLimit; depth += 1) {
    if ((Date.now() - startMs) >= budget || frontier.length === 0) break;
    reachedDepth = depth + 1;
    const next = [];
    const seen = keyOf ? new Set() : null;

    for (const node of frontier) {
      if ((Date.now() - startMs) >= budget) break;
      if (isTerminal && isTerminal(node.state, depth)) {
        next.push(node);
        continue;
      }
      const children = expand(node.state, depth) || [];
      for (const child of children) {
        if (seen) {
          const k = String(keyOf(child));
          if (seen.has(k)) continue;
          seen.add(k);
        }
        const sc = evalScore(child);
        if (sc > bestScore) {
          bestScore = sc;
          bestState = child;
        }
        next.push({ state: child, score: sc });
        if ((Date.now() - startMs) >= budget) break;
      }
    }

    if (next.length === 0) break;
    next.sort((a, b) => b.score - a.score);
    frontier = next.slice(0, width);
  }

  return {
    ok: true,
    bestState,
    bestScore,
    depth: reachedDepth,
    evaluations,
    elapsedMs: Date.now() - startMs,
  };
}

/**
 * Generic Simulated Annealing optimizer.
 */
function anneal(opts = {}) {
  const {
    initialState,
    neighbor,
    score,
    iterations = 1500,
    startTemp = 40,
    endTemp = 0.2,
    timeBudgetMs = 200,
    seed = 2026,
  } = opts || {};

  if (typeof neighbor !== 'function' || typeof score !== 'function') {
    throw new Error('meo.solver.anneal 需要 neighbor(state, rng, progress) 与 score(state) 回调');
  }

  const maxIter = Math.max(1, Math.min(200000, Math.round(Number(iterations) || 1500)));
  const t0 = Math.max(1e-6, Number(startTemp) || 40);
  const t1 = Math.max(1e-6, Math.min(t0, Number(endTemp) || 0.2));
  const budget = Math.max(5, Math.min(10000, Number(timeBudgetMs) || 200));
  const rng = createRng(seed);
  const startMs = Date.now();

  let evaluations = 1;
  let curState = initialState;
  let curScore = Number(score(curState));
  if (!Number.isFinite(curScore)) curScore = -Infinity;

  let bestState = curState;
  let bestScore = curScore;
  let acceptedMoves = 0;
  let completedIters = 0;

  for (let i = 0; i < maxIter; i += 1) {
    if ((i & 31) === 0 && (Date.now() - startMs) >= budget) break;
    completedIters = i + 1;
    const progress = i / Math.max(1, maxIter - 1);
    const cand = neighbor(curState, rng, progress);
    if (cand === null || cand === undefined) continue;
    evaluations += 1;
    const candScore = Number(score(cand));
    if (!Number.isFinite(candScore)) continue;

    const delta = candScore - curScore;
    const temp = t0 * Math.pow(t1 / t0, progress);
    if (delta >= 0 || rng() < Math.exp(delta / Math.max(1e-9, temp))) {
      curState = cand;
      curScore = candScore;
      acceptedMoves += 1;
      if (curScore > bestScore) {
        bestScore = curScore;
        bestState = curState;
      }
    }
  }

  return {
    ok: true,
    bestState,
    bestScore,
    iterations: completedIters,
    acceptedMoves,
    evaluations,
    elapsedMs: Date.now() - startMs,
  };
}

/**
 * General 2D Grid Rectangular/Polyomino Placement & Subset Optimizer.
 *
 * Grid model:
 * - width, height: grid dimensions (e.g. 5x5 or 9x9)
 * - activeCells?: Array<[x, y]> (if omitted, all width*height cells are active)
 * - blockedCells?: Array<[x, y]> (cells that cannot hold pieces, e.g. obstacles/fixed items)
 * - fixedPlacements?: Array<{ id, x, y, w, h, rot?, cells?, fixed?: true, meta? }>
 *
 * Piece model:
 * - pieces: Array<{ id, w, h, rotatable?: boolean, priority?: number, meta?: any }>
 *
 * Evaluator:
 * - evaluate(placements, unplaced) -> number (or { score: number, ... })
 */
function optimizePolyomino(opts = {}) {
  const grid = opts?.grid || {};
  const width = Math.max(1, Math.round(Number(grid.width ?? opts.width ?? 5)));
  const height = Math.max(1, Math.round(Number(grid.height ?? opts.height ?? 5)));
  const allowSubset = opts.allowSubset !== false;
  const allowRotateDefault = opts.allowRotate !== false;
  const timeBudgetMs = Math.max(10, Math.min(10000, Number(opts.timeBudgetMs ?? 250)));
  const maxEvaluations = Math.max(0, Math.round(Number(opts.maxEvaluations ?? 0)));
  const restarts = Math.max(1, Math.min(40, Math.round(Number(opts.restarts ?? 8))));
  const annealSteps = Math.max(0, Math.min(50000, Math.round(Number(opts.annealSteps ?? 900))));
  const localPolish = opts.localPolish !== false;
  const evaluate = opts.evaluate;

  if (typeof evaluate !== 'function') {
    throw new Error('meo.solver.optimizePolyomino 需要 evaluate(placements, unplaced) 评分回调');
  }

  const rng = createRng(opts.seed ?? 4242);
  const startMs = Date.now();
  const keyXY = (x, y) => (y * width + x);

  const activeSet = new Set();
  if (Array.isArray(grid.activeCells) && grid.activeCells.length > 0) {
    for (const c of grid.activeCells) {
      const x = Math.round(Number(c[0]));
      const y = Math.round(Number(c[1]));
      if (x >= 0 && x < width && y >= 0 && y < height) activeSet.add(keyXY(x, y));
    }
  } else {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) activeSet.add(keyXY(x, y));
    }
  }
  const blockedSet = new Set();
  if (Array.isArray(grid.blockedCells)) {
    for (const c of grid.blockedCells) {
      const x = Math.round(Number(c[0]));
      const y = Math.round(Number(c[1]));
      if (x >= 0 && x < width && y >= 0 && y < height) blockedSet.add(keyXY(x, y));
    }
  }

  const fixedPlacements = Array.isArray(grid.fixedPlacements)
    ? grid.fixedPlacements.map((fp, idx) => {
      const rot = (Number(fp.rot || 0) % 2 + 2) % 2;
      const pw = Math.max(1, Math.round(Number(fp.w || 1)));
      const ph = Math.max(1, Math.round(Number(fp.h || 1)));
      const effW = rot === 1 ? ph : pw;
      const effH = rot === 1 ? pw : ph;
      const cells = Array.isArray(fp.cells)
        ? fp.cells.map(([cx, cy]) => [Math.round(cx), Math.round(cy)])
        : (() => {
          const arr = [];
          for (let dy = 0; dy < effH; dy += 1) {
            for (let dx = 0; dx < effW; dx += 1) arr.push([Math.round(fp.x) + dx, Math.round(fp.y) + dy]);
          }
          return arr;
        })();
      for (const [cx, cy] of cells) blockedSet.add(keyXY(cx, cy));
      return {
        pieceIndex: -(idx + 1),
        id: fp.id ?? `fixed_${idx}`,
        x: Math.round(Number(fp.x || 0)),
        y: Math.round(Number(fp.y || 0)),
        w: pw,
        h: ph,
        effW,
        effH,
        rot,
        cells,
        fixed: true,
        meta: fp.meta ?? null,
      };
    })
    : [];

  const pieces = (Array.isArray(opts.pieces) ? opts.pieces : []).map((p, idx) => {
    const w = Math.max(1, Math.round(Number(p.w || 1)));
    const h = Math.max(1, Math.round(Number(p.h || 1)));
    const rotatable = p.rotatable !== undefined ? Boolean(p.rotatable) : (allowRotateDefault && w !== h);
    return {
      pieceIndex: idx,
      id: p.id ?? `p_${idx}`,
      w,
      h,
      area: w * h,
      rotatable: rotatable && w !== h,
      priority: Number(p.priority || 0),
      meta: p.meta ?? null,
    };
  });

  // Precompute all valid static placements (x, y, rot, cellKeys) per piece
  const candidatesByPiece = pieces.map((p) => {
    const rots = p.rotatable ? [0, 1] : [0];
    const list = [];
    for (const rot of rots) {
      const effW = rot === 1 ? p.h : p.w;
      const effH = rot === 1 ? p.w : p.h;
      for (let y = 0; y <= height - effH; y += 1) {
        for (let x = 0; x <= width - effW; x += 1) {
          let valid = true;
          const cells = [];
          const keys = [];
          for (let dy = 0; dy < effH && valid; dy += 1) {
            for (let dx = 0; dx < effW; dx += 1) {
              const k = keyXY(x + dx, y + dy);
              if (!activeSet.has(k) || blockedSet.has(k)) {
                valid = false;
                break;
              }
              cells.push([x + dx, y + dy]);
              keys.push(k);
            }
          }
          if (valid) {
            list.push({
              pieceIndex: p.pieceIndex,
              id: p.id,
              x,
              y,
              w: p.w,
              h: p.h,
              effW,
              effH,
              rot,
              cells,
              keys,
              fixed: false,
              meta: p.meta,
            });
          }
        }
      }
    }
    return list;
  });

  let evaluations = 0;
  const budgetExceeded = () => (
    (Date.now() - startMs) >= timeBudgetMs
    || (maxEvaluations > 0 && evaluations >= maxEvaluations)
  );
  const evalState = (placedArr) => {
    evaluations += 1;
    const full = fixedPlacements.length > 0 ? fixedPlacements.concat(placedArr) : placedArr;
    const placedSet = new Set(placedArr.map((p) => p.pieceIndex));
    const unplaced = pieces.filter((p) => !placedSet.has(p.pieceIndex));
    const res = evaluate(full, unplaced);
    if (res && typeof res === 'object') {
      const sc = Number(res.score ?? res.total ?? 0);
      return Number.isFinite(sc) ? sc : -Infinity;
    }
    const sc = Number(res);
    return Number.isFinite(sc) ? sc : -Infinity;
  };

  const canFit = (occ, cand) => {
    for (let i = 0; i < cand.keys.length; i += 1) {
      if (occ[cand.keys[i]] !== -1) return false;
    }
    return true;
  };

  const buildOcc = (placedArr) => {
    const occ = new Int16Array(width * height);
    occ.fill(-1);
    for (let i = 0; i < placedArr.length; i += 1) {
      const keys = placedArr[i].keys;
      for (let j = 0; j < keys.length; j += 1) occ[keys[j]] = i;
    }
    return occ;
  };

  const greedyConstruct = (order) => {
    const placed = [];
    const occ = new Int16Array(width * height);
    occ.fill(-1);
    let curScore = evalState(placed);

    for (const pIdx of order) {
      if (budgetExceeded() || (Date.now() - startMs) >= timeBudgetMs * 0.55) break;
      const cands = candidatesByPiece[pIdx];
      if (!cands || cands.length === 0) continue;
      let bestCand = null;
      let bestSc = allowSubset ? curScore : -Infinity;
      for (let i = 0; i < cands.length; i += 1) {
        const c = cands[i];
        if (!canFit(occ, c)) continue;
        placed.push(c);
        const sc = evalState(placed);
        placed.pop();
        if (sc > bestSc) {
          bestSc = sc;
          bestCand = c;
        }
      }
      if (bestCand) {
        placed.push(bestCand);
        const slotIdx = placed.length - 1;
        for (const k of bestCand.keys) occ[k] = slotIdx;
        curScore = bestSc;
      }
    }
    return { placed, score: curScore };
  };

  // Stage 1: Multi-order greedy seeding (largest-first, priority-first, area-asc, random shuffles)
  const orders = [];
  const baseIdx = pieces.map((p) => p.pieceIndex);
  orders.push([...baseIdx].sort((a, b) => (pieces[b].area - pieces[a].area) || (pieces[b].priority - pieces[a].priority)));
  orders.push([...baseIdx].sort((a, b) => (pieces[b].priority - pieces[a].priority) || (pieces[b].area - pieces[a].area)));
  orders.push([...baseIdx].sort((a, b) => (pieces[a].area - pieces[b].area) || (pieces[b].priority - pieces[a].priority)));
  for (let r = orders.length; r < restarts; r += 1) {
    const arr = [...baseIdx];
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
    }
    orders.push(arr);
  }

  let bestPlaced = [];
  let bestScore = evalState([]);
  let initialScore = null;

  for (const ord of orders) {
    if (budgetExceeded() || (Date.now() - startMs) >= timeBudgetMs * 0.50) break;
    const seedRes = greedyConstruct(ord);
    if (initialScore === null) initialScore = seedRes.score;
    if (seedRes.score > bestScore) {
      bestScore = seedRes.score;
      bestPlaced = seedRes.placed;
    }
  }

  // Stage 2: Simulated Annealing with Relocate / Swap / Insert / Evict neighborhood moves
  if (annealSteps > 0 && pieces.length > 0 && !budgetExceeded() && (Date.now() - startMs) < timeBudgetMs * 0.85) {
    let curPlaced = bestPlaced.slice();
    let curScore = bestScore;
    const t0 = Math.max(5, Math.abs(bestScore) * 0.08 + 10);
    const t1 = 0.2;
    const saDeadline = startMs + timeBudgetMs * 0.85;

    for (let step = 0; step < annealSteps; step += 1) {
      if (budgetExceeded() || ((step & 15) === 0 && Date.now() >= saDeadline)) break;
      const progress = step / Math.max(1, annealSteps - 1);
      const nextPlaced = curPlaced.slice();
      const roll = rng();

      if (nextPlaced.length > 0 && roll < 0.50) {
        // Move A: Relocate (and optionally rotate) one placed piece to a valid non-overlapping cell
        const idx = Math.floor(rng() * nextPlaced.length);
        const removed = nextPlaced.splice(idx, 1)[0];
        const occ = buildOcc(nextPlaced);
        const cands = candidatesByPiece[removed.pieceIndex];
        let picked = null;
        for (let tries = 0; tries < 10; tries += 1) {
          const c = cands[Math.floor(rng() * cands.length)];
          if (c && canFit(occ, c)) { picked = c; break; }
        }
        if (!picked) continue;
        nextPlaced.push(picked);
      } else if (nextPlaced.length >= 2 && roll < 0.78) {
        // Move B: Swap positions of two placed pieces (great for synergy clusters!)
        const i = Math.floor(rng() * nextPlaced.length);
        let j = Math.floor(rng() * (nextPlaced.length - 1));
        if (j >= i) j += 1;
        const pA = nextPlaced[i];
        const pB = nextPlaced[j];
        const reduced = nextPlaced.filter((_, k) => k !== i && k !== j);
        const occ = buildOcc(reduced);
        const candA = candidatesByPiece[pA.pieceIndex].find((c) => c.x === pB.x && c.y === pB.y && canFit(occ, c));
        if (!candA) continue;
        reduced.push(candA);
        const occ2 = buildOcc(reduced);
        const candB = candidatesByPiece[pB.pieceIndex].find((c) => c.x === pA.x && c.y === pA.y && canFit(occ2, c));
        if (!candB) continue;
        reduced.push(candB);
        nextPlaced.length = 0;
        for (const item of reduced) nextPlaced.push(item);
      } else {
        // Move C: Insert an unplaced piece (evicting conflicting pieces if needed) or evict a low-value piece
        const placedIds = new Set(nextPlaced.map((p) => p.pieceIndex));
        const unplaced = pieces.filter((p) => !placedIds.has(p.pieceIndex));
        if (unplaced.length > 0 && rng() < 0.75) {
          const p = unplaced[Math.floor(rng() * unplaced.length)];
          const cands = candidatesByPiece[p.pieceIndex];
          if (!cands || cands.length === 0) continue;
          const pick = cands[Math.floor(rng() * cands.length)];
          const pickKeys = new Set(pick.keys);
          const filtered = nextPlaced.filter((ex) => !ex.keys.some((k) => pickKeys.has(k)));
          filtered.push(pick);
          nextPlaced.length = 0;
          for (const item of filtered) nextPlaced.push(item);
        } else if (allowSubset && nextPlaced.length > 1) {
          nextPlaced.splice(Math.floor(rng() * nextPlaced.length), 1);
        } else {
          continue;
        }
      }

      const nextScore = evalState(nextPlaced);
      const delta = nextScore - curScore;
      const temp = t0 * Math.pow(t1 / t0, progress);
      if (delta >= 0 || rng() < Math.exp(delta / Math.max(1e-9, temp))) {
        curPlaced = nextPlaced;
        curScore = nextScore;
        if (curScore > bestScore) {
          bestScore = curScore;
          bestPlaced = curPlaced;
        }
      }
    }
  }

  // Stage 3: Deterministic steepest-ascent local polish (single-piece relocate/rotate + unplaced insert)
  if (localPolish && !budgetExceeded()) {
    let improved = true;
    let pass = 0;
    while (improved && pass < 4 && !budgetExceeded()) {
      improved = false;
      pass += 1;

      // Try relocating/rotating each placed piece to every valid slot
      for (let i = 0; i < bestPlaced.length; i += 1) {
        if (budgetExceeded()) break;
        const curPiece = bestPlaced[i];
        const without = bestPlaced.filter((_, idx) => idx !== i);
        const occ = buildOcc(without);
        let bestMove = curPiece;
        let bestMoveScore = bestScore;

        // Also test removing piece if allowSubset
        if (allowSubset) {
          const dropScore = evalState(without);
          if (dropScore > bestMoveScore + 1e-9) {
            bestMoveScore = dropScore;
            bestMove = null;
          }
        }

        for (const cand of candidatesByPiece[curPiece.pieceIndex]) {
          if (cand.x === curPiece.x && cand.y === curPiece.y && cand.rot === curPiece.rot) continue;
          if (!canFit(occ, cand)) continue;
          without.push(cand);
          const sc = evalState(without);
          without.pop();
          if (sc > bestMoveScore + 1e-9) {
            bestMoveScore = sc;
            bestMove = cand;
          }
        }

        if (bestMove !== curPiece) {
          bestPlaced = bestMove ? without.concat([bestMove]) : without;
          bestScore = bestMoveScore;
          improved = true;
          break;
        }
      }

      // Try inserting any remaining unplaced pieces
      const placedIds = new Set(bestPlaced.map((p) => p.pieceIndex));
      const occNow = buildOcc(bestPlaced);
      for (const p of pieces) {
        if (placedIds.has(p.pieceIndex) || budgetExceeded()) continue;
        let bestIns = null;
        let bestInsScore = bestScore;
        for (const cand of candidatesByPiece[p.pieceIndex]) {
          if (!canFit(occNow, cand)) continue;
          bestPlaced.push(cand);
          const sc = evalState(bestPlaced);
          bestPlaced.pop();
          if (sc > bestInsScore + 1e-9) {
            bestInsScore = sc;
            bestIns = cand;
          }
        }
        if (bestIns) {
          bestPlaced = bestPlaced.concat([bestIns]);
          bestScore = bestInsScore;
          improved = true;
          break;
        }
      }
    }
  }

  const placedSet = new Set(bestPlaced.map((p) => p.pieceIndex));
  const cleanPlaced = bestPlaced.map(({ keys: _k, ...rest }) => rest);
  const unplaced = pieces.filter((p) => !placedSet.has(p.pieceIndex));

  return {
    ok: true,
    score: bestScore,
    initialScore: initialScore ?? bestScore,
    improvedOverInitial: initialScore !== null ? (bestScore > initialScore + 1e-9) : false,
    placements: cleanPlaced,
    fixedPlacements,
    unplaced,
    evaluations,
    elapsedMs: Date.now() - startMs,
  };
}

/**
 * GAP-75 / GAP-81 / GAP-88: Universal marginal-EV candidate ranking with optional
 * budget, reserve floor, slot capacity, and sell-weakest-to-upgrade replacement constraints.
 */
function rankCandidates(opts = {}) {
  const candidates = Array.isArray(opts?.candidates) ? opts.candidates : [];
  const evaluate = opts?.evaluate;
  if (typeof evaluate !== 'function') {
    throw new Error('meo.solver.rankCandidates 需要 evaluate(candidate, index) 评分回调');
  }
  const topK = Math.max(0, Math.round(Number(opts.topK || 0)));
  const minScore = opts.minScore !== undefined ? Number(opts.minScore) : -Infinity;
  const costFn = typeof opts.costFn === 'function'
    ? opts.costFn
    : (c) => Number(c?.cost ?? c?.price ?? 0);

  const ranked = candidates.map((candidate, index) => {
    const raw = evaluate(candidate, index);
    const score = (raw && typeof raw === 'object') ? Number(raw.score ?? 0) : Number(raw);
    const reason = (raw && typeof raw === 'object' && raw.reason) ? String(raw.reason) : '';
    const cost = Math.max(0, Number(costFn(candidate, index)) || 0);
    return {
      index,
      candidate,
      score: Number.isFinite(score) ? score : -Infinity,
      cost,
      ...(reason ? { reason } : {}),
      ...(raw && typeof raw === 'object' && raw.meta ? { meta: raw.meta } : {}),
    };
  }).sort((a, b) => b.score - a.score);

  // Optional constrained selection plan (budget / reserve / maxSlots / ownedItems replacement)
  const hasBudget = opts.budget !== undefined && opts.budget !== null && Number.isFinite(Number(opts.budget));
  let remainingBudget = hasBudget ? Number(opts.budget) : Infinity;
  const reserve = Math.max(0, Number(opts.reserve ?? 0));
  const mustBuyScore = opts.mustBuyScore !== undefined ? Number(opts.mustBuyScore) : Infinity;
  const maxSlots = (opts.maxSlots !== undefined && opts.maxSlots !== null) ? Math.max(0, Math.round(Number(opts.maxSlots))) : Infinity;
  const replaceDelta = Math.max(0, Number(opts.replaceDelta ?? 50));
  const ownedPool = Array.isArray(opts.ownedItems)
    ? opts.ownedItems.map((it, idx) => ({
      ...it,
      _idx: idx,
      score: Number(it?.score ?? 0),
      refund: Math.max(0, Number(it?.refund ?? 0)),
    })).sort((a, b) => a.score - b.score)
    : [];

  const selected = [];
  const replacements = [];
  let freeSlots = maxSlots;
  let totalCost = 0;

  for (const item of ranked) {
    if (item.score < minScore) continue;
    const effFloor = item.score >= mustBuyScore ? 0 : reserve;
    if (freeSlots > 0) {
      if ((remainingBudget - item.cost) >= effFloor) {
        selected.push(item);
        if (hasBudget) remainingBudget -= item.cost;
        totalCost += item.cost;
        freeSlots -= 1;
      }
    } else if (ownedPool.length > 0) {
      const weakest = ownedPool[0];
      if ((item.score - weakest.score) >= replaceDelta && (remainingBudget + weakest.refund - item.cost) >= effFloor) {
        ownedPool.shift();
        selected.push(item);
        replacements.push({ sell: weakest, buy: item, netGain: Math.round((item.score - weakest.score) * 100) / 100 });
        if (hasBudget) remainingBudget = remainingBudget + weakest.refund - item.cost;
        totalCost += item.cost;
      }
    }
  }

  return {
    ok: true,
    best: ranked[0] || null,
    ranked: topK > 0 ? ranked.slice(0, topK) : ranked,
    selected,
    replacements,
    totalCost,
    remainingBudget: hasBudget ? remainingBudget : null,
  };
}

module.exports = {
  beamSearch,
  anneal,
  optimizePolyomino,
  rankCandidates,
};
