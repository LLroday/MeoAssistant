import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { beamSearch, anneal, optimizePolyomino, rankCandidates } = require('../src/engine/solver');
const { createGridBoard, computeHomography, applyHomography } = require('../src/engine/ui-grid-board');
const { scanPaginatedList } = require('../src/engine/ui-paginated-list');
const { scanOpenCorridor, followBeacon } = require('../src/engine/nav/beacon-navigator');

/* ───────────────────────── GAP-73: Obstacle-Aware 3D Navigation ───────────────────────── */

test('GAP-73: followBeacon uses Tier-1 vault jump without losing target & Tier-2/3 doorway scan + Bug2 wall-following', async () => {
  // 1) Tier 1: low street obstacle -> forwardProbe stalledByFlow -> vaults with Space and resumes without spinning!
  let vaultProbeIdx = 0;
  let vaultedBySpace = false;
  let keys = [];
  let yawMoves = [];
  let dist = 35;
  const streetSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async (dx) => { yawMoves.push(dx); },
    key: async (k, modeOrOpts) => {
      const m = (modeOrOpts && typeof modeOrOpts === 'object') ? modeOrOpts.mode : modeOrOpts;
      keys.push(`${k}:${m}`);
      if (k === 'space' && m === 'press') vaultedBySpace = true;
    },
    vision: {
      forwardProbe: async ({ reset } = {}) => {
        if (reset) return { hasPrev: false, stalledByFlow: false, centerOccluded: false, openness: { left: 0.6, center: 0.7, right: 0.6, top: 0.8 } };
        vaultProbeIdx += 1;
        // Stalled on low street railing until Space vault clears it!
        const stalled = vaultProbeIdx >= 2 && !vaultedBySpace;
        return {
          hasPrev: true,
          stalledByFlow: stalled,
          centerOccluded: false,
          climbHint: stalled,
          openness: { left: 0.6, center: 0.65, right: 0.6, top: 0.9 },
          steerHintDeg: 0,
        };
      },
    },
  };

  const streetRes = await followBeacon(streetSdk, {
    findBeacon: async () => {
      if (vaultedBySpace) dist = Math.max(3, dist - 10);
      return { found: true, x: 810, y: 440, dist };
    },
    centerX: 800,
    arriveDistance: 5,
    jumpKey: 'space',
    tickMs: 1,
    maxDurationSec: 5,
  });

  assert.equal(streetRes.ok, true);
  assert.equal(streetRes.arrived, true);
  assert.ok(streetRes.vaultCount >= 1, 'should attempt non-disruptive vault jump on low obstacle');
  assert.equal(streetRes.wallFollowCount, 0, 'vault cleared obstacle so no disruptive wall-follow detour needed');
  assert.ok(keys.includes('space:press'), 'should tap jumpKey to vault');

  // 1b) Tier 3: Solid wall right behind target (vault fails) -> enters Bug2 wall-following & detects doorway opening!
  let wfTicks = 0;
  let inWallMode = false;
  let wfDist = 14;
  const wallSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    holdKey: async () => {},
    moveRelative: async (dx) => { if (Math.abs(dx) > 250) inWallMode = true; },
    key: async () => {},
    vision: {
      forwardProbe: async ({ reset } = {}) => {
        if (reset) return { hasPrev: false, stalledByFlow: false, centerOccluded: false, openness: { left: 0.2, center: 0.1, right: 0.7, top: 0.2 } };
        if (inWallMode) {
          wfTicks += 1;
          wfDist = Math.max(3, wfDist - 3);
          return { hasPrev: true, stalledByFlow: false, centerOccluded: false, openness: { left: wfTicks >= 4 ? 0.8 : 0.1, center: 0.7, right: 0.5, top: 0.5 } };
        }
        return { hasPrev: true, stalledByFlow: true, centerOccluded: true, openness: { left: 0.15, center: 0.05, right: 0.72, top: 0.1 } };
      },
    },
  };
  const wallRes = await followBeacon(wallSdk, {
    findBeacon: async () => ({ found: true, x: 800, y: 450, dist: wfDist }),
    centerX: 800,
    arriveDistance: 5,
    jumpKey: 'space',
    tickMs: 1,
    maxDurationSec: 5,
  });
  assert.equal(wallRes.ok, true);
  assert.equal(wallRes.arrived, true);
  assert.ok(wallRes.wallFollowCount >= 1, 'should invoke Bug2 wall-following when blocked by a solid wall');

  // 1c) Confirmed jump from bogus initial distance (e.g. OCR '2m' -> real '285m') must re-anchor bestDist and NOT false-trigger onUnstuck!
  const jumpDistSeq = [2, 285, 285, 260, 230, 180, 120, 40, 3];
  let jumpIdx = 0;
  let unstuckCalls = 0;
  const jumpSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async () => {},
    key: async () => {},
    vision: {
      forwardProbe: async () => ({ hasPrev: true, stalledByFlow: false, centerOccluded: false, openness: { left: 0.7, center: 0.8, right: 0.7, top: 0.8 } }),
    },
  };
  const jumpRes = await followBeacon(jumpSdk, {
    findBeacon: async () => {
      const d = jumpDistSeq[Math.min(jumpIdx, jumpDistSeq.length - 1)];
      jumpIdx += 1;
      return { found: true, x: 800, y: 440, dist: d };
    },
    onUnstuck: async () => { unstuckCalls += 1; return { handled: false }; },
    centerX: 800,
    arriveDistance: 5,
    tickMs: 1,
    maxDurationSec: 5,
  });
  assert.equal(jumpRes.ok, true);
  assert.equal(jumpRes.arrived, true);
  assert.equal(unstuckCalls, 0, 'confirmed_jump should reset bestDist & detoursSinceProgress without false unstuck');

  // 2) scanOpenCorridor locates highest-openness doorway across 360 degrees
  let stepIdx = 0;
  const corridorOpenness = [0.1, 0.15, 0.92, 0.2, 0.12, 0.1]; // step 2 (120 deg) is the open door!
  const corrMoves = [];
  const corrSdk = {
    checkStop: () => {},
    sleep: async () => {},
    moveRelative: async (dx) => { corrMoves.push(dx); stepIdx += 1; },
    vision: {
      forwardProbe: async () => {
        const idx = Math.min(stepIdx, corridorOpenness.length - 1);
        return {
          openness: { left: 0.2, center: corridorOpenness[idx], right: 0.2, top: 0.2 },
          centerOccluded: corridorOpenness[idx] < 0.3,
        };
      },
    },
  };
  const corrRes = await scanOpenCorridor(corrSdk, { steps: 6, fullTurnPx: 2400, settleSec: 0.01 });
  assert.equal(corrRes.ok, true);
  assert.equal(corrRes.bestStep, 2);
  assert.equal(corrRes.bestAngleDeg, 120);
  assert.ok(corrMoves.length === 6, '5 scan steps + 1 turn-back-to-door step');
});

/* ───────────────────────── GAP-74: 2D & Perspective/Isometric Grid Board ───────────────────────── */

test('GAP-74: createGridBoard maps 4-corner isometric homography, scans all cells in 1 frame, and verifies placement', async () => {
  const corners = {
    topLeft: [800, 180],
    topRight: [1200, 400],
    bottomRight: [800, 660],
    bottomLeft: [400, 400],
  };
  let scanCalls = 0;
  let lastDrag = null;
  let capSeq = 1;
  const mockSdk = {
    sleep: async () => {},
    capture: async () => ({ captureId: capSeq++, width: 1600, height: 900 }),
    regionDiff: async () => ({ meanDiff: 18.5 }),
    drag: async (x1, y1, x2, y2, dur, btn, opts) => { lastDrag = { x1, y1, x2, y2, dur, btn, opts }; return { ok: true }; },
    scan: async (checks) => {
      scanCalls += 1;
      const results = {};
      for (const ch of checks) {
        // Pretend cell (2,2) is high-value gold tile
        const isCenter = ch.id === 'c_2_2_gold';
        results[ch.id] = { ratio: isCenter ? 0.55 : 0.02, matched: isCenter };
      }
      return { results, capture_ms: 6 };
    },
  };

  const board = createGridBoard(mockSdk, { rows: 5, cols: 5, corners });

  // Center cell (2,2) should map near center of diamond (~800, ~410..425) and round-trip back to (2,2)
  const mid = board.cellToScreen(2, 2);
  assert.ok(Math.abs(mid.x - 800) <= 5, `expected mid.x ~800, got ${mid.x}`);
  assert.ok(mid.y >= 390 && mid.y <= 440, `expected mid.y ~415, got ${mid.y}`);
  const inv = board.screenToCell(mid.x, mid.y);
  assert.equal(inv.inBounds, true);
  assert.equal(inv.row, 2);
  assert.equal(inv.col, 2);

  // Single-frame full-board scan
  const scanned = await board.scanCells({ gold: { hMin: 35, hMax: 58, sMin: 60, vMin: 70, minRatio: 0.15 } });
  assert.equal(scanCalls, 1, 'must scan all 25 cells in a single meo.scan call');
  assert.deepEqual(scanned.cells[2][2].matchedTags, ['gold']);
  assert.deepEqual(scanned.cells[0][0].matchedTags, []);

  // Multi-cell footprint placement with visual diff verification
  const placeRes = await board.placeItem({
    fromX: 640, fromY: 800,
    cells: [[2, 2], [2, 3]],
    verify: true,
  });
  assert.equal(placeRes.ok, true);
  assert.equal(placeRes.verified, true);
  assert.equal(lastDrag.opts.linear, true);
  assert.equal(lastDrag.opts.jitterPx, 0);
});

/* ───────────────────────── GAP-75: Combinatorial Solver Toolkit ───────────────────────── */

test('GAP-75: meo.solver optimizes polyomino synergy layout, beamSearch, anneal, and rankCandidates within time budget', () => {
  // 1) Polyomino synergy problem:
  //    2x2 hub ("HUB") gets +100 per distinct adjacent 1x1 booster ("B1","B2","B3"),
  //    plus bonus cell (2,2) adds +40 if covered!
  //    Greedy alone might place pieces poorly; optimizePolyomino must pack HUB on (2,2) surrounded by boosters!
  const pieces = [
    { id: 'HUB', w: 2, h: 2, priority: 10 },
    { id: 'B1', w: 1, h: 1, priority: 5 },
    { id: 'B2', w: 1, h: 1, priority: 5 },
    { id: 'B3', w: 1, h: 1, priority: 5 },
    { id: 'S1', w: 1, h: 2, priority: 4, rotatable: true },
  ];
  const scoreLayout = (placed) => {
    const occ = new Map();
    placed.forEach((p, idx) => p.cells.forEach(([x, y]) => occ.set(`${x},${y}`, idx)));
    let total = 0;
    placed.forEach((p, idx) => {
      total += p.w * p.h * 10;
      if (p.cells.some(([x, y]) => x === 2 && y === 2)) total += 40;
      if (p.id === 'HUB') {
        const adjIds = new Set();
        for (const [x, y] of p.cells) {
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const j = occ.get(`${x + dx},${y + dy}`);
            if (j !== undefined && j !== idx) adjIds.add(placed[j].id);
          }
        }
        total += adjIds.size * 100;
      }
    });
    return total;
  };

  const sol = optimizePolyomino({
    grid: { width: 5, height: 5 },
    pieces,
    evaluate: scoreLayout,
    timeBudgetMs: 180,
    annealSteps: 500,
    seed: 99,
  });
  assert.equal(sol.ok, true);
  assert.equal(sol.placements.length, 5, 'all 5 pieces should fit on 5x5');
  // Max possible = (4+1+1+1+2)*10 + 40 (center) + 4*100 (all 4 neighbors adjacent to HUB!) = 530
  assert.equal(sol.score, 530, `expected exact optimal 530, got ${sol.score}`);
  assert.ok(sol.elapsedMs < 350);

  // 2) beamSearch finds exact maximum sum path
  const bs = beamSearch({
    initialState: { sum: 0, steps: 0 },
    expand: (s) => [{ sum: s.sum + 3, steps: s.steps + 1 }, { sum: s.sum + 7, steps: s.steps + 1 }],
    score: (s) => s.sum,
    maxDepth: 5,
    beamWidth: 8,
  });
  assert.equal(bs.bestScore, 35);

  // 3) anneal maximizes quadratic peak -(x - 17)^2
  const sa = anneal({
    initialState: 0,
    neighbor: (x, rng) => x + (rng() < 0.5 ? 1 : -1),
    score: (x) => -Math.pow(x - 17, 2),
    iterations: 600,
    startTemp: 25,
    endTemp: 0.1,
    seed: 7,
  });
  assert.equal(sa.bestState, 17);

  // 4) rankCandidates orders marginal EV descending
  const ranked = rankCandidates({
    candidates: [{ name: 'weak', v: 10 }, { name: 'strong', v: 85 }, { name: 'mid', v: 40 }],
    evaluate: (c) => ({ score: c.v * 2, reason: `ev=${c.v * 2}` }),
  });
  assert.equal(ranked.best.candidate.name, 'strong');
  assert.equal(ranked.best.score, 170);
});

/* ───────────────────────── GAP-76: Paginated List / Carousel Navigator ───────────────────────── */

test('GAP-76: scanPaginatedList verifies page advance, deduplicates items, and stops on first uncompleted entry', async () => {
  let page = 1;
  let dragCount = 0;
  let capId = 1;
  const pageData = {
    1: [
      { key: 's1', cleared: true },
      { key: 's2', cleared: true },
      { key: 's3', cleared: true },
      { key: 's4', cleared: true },
    ],
    2: [
      { key: 's4', cleared: true }, // overlap should be deduplicated
      { key: 's5', cleared: false },
      { key: 's6', cleared: false },
    ],
  };

  const mockSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    capture: async () => ({ captureId: capId++, width: 1600, height: 900 }),
    regionDiff: async () => ({ meanDiff: dragCount === 1 ? 0.2 : 14.0 }), // 1st drag fails visual diff -> triggers automatic retry!
    drag: async () => {
      dragCount += 1;
      if (dragCount >= 2) page = 2;
      return { ok: true };
    },
  };

  const res = await scanPaginatedList(mockSdk, {
    maxPages: 3,
    readPage: async () => pageData[page] || [],
    stopWhen: (it) => !it.cleared,
    advance: { type: 'drag', x1: 1350, y1: 450, x2: 250, y2: 450 },
    retryAdvance: 2,
    settleSec: 0.05,
  });

  assert.equal(res.ok, true);
  assert.equal(res.found, true);
  assert.equal(res.matched.key, 's5');
  assert.equal(dragCount, 2, 'must detect failed 1st drag via regionDiff and automatically retry');
  assert.equal(res.items.filter((x) => x.key === 's4').length, 1, 'overlapping item across pages must be deduplicated');
});
