import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  buildTerrainGrid,
  planFlatCoverageRoute,
  evaluateRouteTerrain,
  makeSegmentFlatSafe,
  flattenByFlatLineOfSight,
  snapToWalkableCell,
  segmentCrossesPolygon,
  enforceBoundaryInside,
} = require('../src/engine/nav/coverage-planner');
const { pointInPolygon } = require('../src/engine/nav/route-planner.js');
const { getSdkDoc, VALID_MEO_SUB_PROPS, searchSdk } = require('../src/shared/sdk-registry.js');
const { validate } = require('../src/shared/validation.js');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { normalizeFlow } = require('../src/shared/flow');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// ─────────────────────────── synthetic helpers ───────────────────────────

function rectBoundary(x0, y0, x1, y1) {
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
}

/** Uniform z field with an optional vertical canyon band. */
function elevationField({ size, step = 200, plateauZ = 100, canyon = null, canyonZ = 0 }) {
  const out = [];
  for (let x = 0; x <= size; x += step) {
    for (let y = 0; y <= size; y += step) {
      let z = plateauZ;
      if (canyon && x >= canyon[0] && x <= canyon[1]) z = canyonZ;
      out.push({ x, y, z, spread: 0.5 });
    }
  }
  return out;
}

function waypointsOf(route) {
  const out = [];
  for (const s of route.strokes) out.push(...s.points);
  return out;
}

// ─────────────────────────── buildTerrainGrid ───────────────────────────

test('GAP-97 buildTerrainGrid: pure boundary mode degenerates to a uniform flat field & honours avoid zones', () => {
  const grid = buildTerrainGrid({
    worldSize: 4096,
    cellPx: 64,
    boundaryPolygon: rectBoundary(512, 512, 3584, 3584),
    avoidZones: [{ x: 2048, y: 2048, radius: 400 }],
  });

  assert.equal(grid.cols, 64);
  assert.equal(grid.rows, 64);
  assert.equal(grid.hasElevation, false);

  const walkableCount = grid.cells.walkable.reduce((a, b) => a + b, 0);
  assert.ok(walkableCount > 0 && walkableCount < grid.total, `expected partial walkability, got ${walkableCount}/${grid.total}`);

  // Corners outside the boundary polygon must be non-traversable with Infinity cost
  assert.equal(grid.cells.walkable[0], 0);
  assert.equal(grid.cost(0, 0), Infinity);
  // Inside boundary & outside the avoid circle: uniform flat cost 1, never a cliff
  assert.equal(grid.cost(24, 24), 1);
  assert.equal(grid.cells.isCliff.reduce((a, b) => a + b, 0), 0);
  assert.equal(grid.zAt(1536, 1536), 0);
  // Avoid zone centre is not walkable
  assert.equal(grid.cost(32, 32), Infinity);
  assert.equal(grid.isWalkable(32, 32), false);
});

test('GAP-97 buildTerrainGrid: elevation point cloud yields mean z, slope, roughness, cliff flags and superlinear cost', () => {
  const size = 4096;
  const samples = elevationField({ size, step: 200, plateauZ: 100, canyon: [1800, 2300], canyonZ: 0 });
  const grid = buildTerrainGrid({
    worldSize: size,
    cellPx: 64,
    boundaryPolygon: rectBoundary(256, 256, 3840, 3840),
    elevationSamples: samples,
    cliffThresholdZ: 22,
    maxRoughSpread: 28,
  });

  assert.equal(grid.hasElevation, true);
  const cliffCells = grid.cells.isCliff.reduce((a, b) => a + b, 0);
  assert.ok(cliffCells > 0, 'canyon walls must be flagged as cliffs');

  // Plateau interior stays gentle, canyon wall is a cliff
  const plateauZ = grid.zAt(1024, 1024);
  assert.ok(Math.abs(plateauZ - 100) < 12, `plateau z should be ~100, got ${plateauZ}`);
  const canyonInteriorZ = grid.zAt(2048, 2048);
  assert.ok(canyonInteriorZ < 40, `canyon interior z should be low, got ${canyonInteriorZ}`);

  const plateauCost = grid.cost(16, 16);
  assert.ok(plainFinite(plateauCost), `plateau cost must be finite, got ${plateauCost}`);
  const cliffGx = Math.round(1800 / 64);
  const cliffCost = grid.cost(cliffGx, 32);
  assert.ok(cliffCost > plateauCost * 5, `cliff cell cost (${cliffCost}) must greatly exceed plateau cost (${plateauCost})`);

  // Un-sampled holes are harmonically filled (no NaN gaps anywhere)
  for (let i = 0; i < grid.total; i += 1) {
    assert.ok(Number.isFinite(grid.cells.z[i]), `cell ${i} elevation must be finite`);
  }
});

test('GAP-97 buildTerrainGrid: Fail-Loud on invalid worldSize / cellPx / boundaryPolygon / elevationSamples', () => {
  assert.throws(() => buildTerrainGrid({ cellPx: 64 }), /worldSize/);
  assert.throws(() => buildTerrainGrid({ worldSize: -1 }), /worldSize/);
  assert.throws(() => buildTerrainGrid({ worldSize: 'abc' }), /worldSize/);
  assert.throws(() => buildTerrainGrid({ worldSize: 1024, cellPx: 0 }), /cellPx/);
  assert.throws(() => buildTerrainGrid({ worldSize: 1024, cellPx: 'x' }), /cellPx/);
  assert.throws(
    () => buildTerrainGrid({ worldSize: 1024, boundaryPolygon: [[0, 0], [10, 10]] }),
    /boundaryPolygon/,
  );
  assert.throws(
    () => buildTerrainGrid({ worldSize: 1024, elevationSamples: [{ x: 0, y: 0 }] }),
    /elevationSamples/,
  );
  // "WxH" and object worldSize forms are accepted
  assert.equal(buildTerrainGrid({ worldSize: '2048x1024', cellPx: 64 }).cols, 32);
  assert.equal(buildTerrainGrid({ worldSize: { width: 2048, height: 1024 }, cellPx: 64 }).rows, 16);
});

function plainFinite(v) {
  return Number.isFinite(v);
}

// ─────────────────────────── partitioning ───────────────────────────

test('GAP-97 planFlatCoverageRoute: cost-weighted Dijkstra splits basins across a canyon (never Euclidean)', () => {
  // Narrow deep canyon at x in [1900, 2100] spanning the whole map: crossing it is astronomically
  // expensive, so a target on the right bank must belong to the right-bank anchor even though the
  // left-bank anchor is much closer in a straight line.
  const size = 4096;
  const samples = [];
  for (let x = 0; x <= size; x += 100) {
    for (let y = 0; y <= size; y += 100) {
      const inCanyon = x >= 1900 && x <= 2100;
      samples.push({ x, y, z: inCanyon ? 0 : 100, spread: 0 });
    }
  }
  const grid = buildTerrainGrid({
    worldSize: size,
    cellPx: 64,
    boundaryPolygon: rectBoundary(256, 256, 3840, 3840),
    elevationSamples: samples,
    cliffThresholdZ: 22,
  });

  const leftAnchor = { id: 'a-left', name: '左岸传送点', x: 1600, y: 640 };
  const rightAnchor = { id: 'a-right', name: '右岸传送点', x: 3600, y: 640 };
  const probe = { x: 2300, y: 640 };
  // Euclidean distance would pick the left anchor; terrain cost must pick the right bank.
  assert.ok(
    Math.hypot(probe.x - leftAnchor.x, probe.y - leftAnchor.y)
      < Math.hypot(probe.x - rightAnchor.x, probe.y - rightAnchor.y),
    'test premise: probe point is Euclidean-closer to the left-bank anchor',
  );

  const route = planFlatCoverageRoute({
    terrainGrid: grid,
    anchors: [leftAnchor, rightAnchor],
    scanRadiusPx: 360,
    maxGapTargets: 0,
    region: 'syn',
  });

  assert.equal(route.diagnostics.activeAnchors, 2);
  const [leftBasin, rightBasin] = route.diagnostics.basins;
  assert.ok(leftBasin.targetCount > 0 && rightBasin.targetCount > 0, 'both basins must receive targets');

  // Every stroke of the left basin must stay on the left bank and vice versa.
  for (const stroke of route.strokes) {
    const isLeft = stroke.anchorIndex === 0;
    const xs = stroke.points.map((p) => p.x);
    if (isLeft) {
      assert.ok(Math.max(...xs) < 2100, 'left-bank stroke must not wander onto the right bank');
    } else {
      assert.ok(Math.min(...xs) > 1900, 'right-bank stroke must not wander onto the left bank');
    }
    assert.equal(stroke.metrics.steepSegmentCount, 0, `stroke ${stroke.id} must not cross the canyon wall`);
  }

  // Each stroke starts at its own anchor (tolerance-first segmented design)
  for (const stroke of route.strokes) {
    const anchor = route.anchors[stroke.anchorIndex];
    assert.ok(
      Math.hypot(stroke.points[0].x - anchor.x, stroke.points[0].y - anchor.y) < 96,
      'every segment must start from its teleport anchor',
    );
  }
});

test('GAP-97 planFlatCoverageRoute: unreachable islands are dropped and never routed to', () => {
  const size = 4096;
  // A wall spanning the whole map width at y in [2624,2752] (2 cells thick) isolates the bottom strip.
  const wall = [[0, 2624], [size, 2624], [size, 2752], [0, 2752]];
  const grid = buildTerrainGrid({
    worldSize: size,
    cellPx: 64,
    boundaryPolygon: rectBoundary(256, 256, 3840, 3840),
    avoidZones: [{ type: 'polygon', points: wall }],
  });

  const route = planFlatCoverageRoute({
    terrainGrid: grid,
    anchors: [{ id: 'a1', name: '主锚点', x: 2048, y: 1200 }],
    scanRadiusPx: 360,
    region: 'syn',
  });

  assert.ok(route.diagnostics.droppedUnreachableTargets > 0, 'targets inside the isolated island must be dropped');
  for (const p of waypointsOf(route)) {
    assert.ok(p.y < 2624, `route must never enter the isolated island (y=${p.y})`);
  }
  // Coverage is measured against ALL eligible cells, so the island legitimately lowers it.
  assert.ok(route.metrics.coverageRatio > 0.5 && route.metrics.coverageRatio < 1);
  assert.equal(route.metrics.outOfBoundsCount, 0);
});

// ─────────────────────────── flat line-of-sight + A* ───────────────────────────

test('GAP-97 flat line-of-sight shortcut only flattens when the straight line stays flat & walkable', () => {
  const size = 4096;
  const samples = elevationField({ size, step: 100, plateauZ: 100, canyon: [2000, 2128], canyonZ: 40 });
  const grid = buildTerrainGrid({
    worldSize: size,
    cellPx: 64,
    boundaryPolygon: rectBoundary(256, 256, 3840, 3840),
    elevationSamples: samples,
    cliffThresholdZ: 22,
  });
  const isFlatSafe = makeSegmentFlatSafe(grid, 22);

  // Flat plateau endpoints: straight line is perfectly safe
  assert.equal(isFlatSafe({ x: 800, y: 800 }, { x: 1700, y: 1500 }), true);
  // Straight line across the canyon walls must be rejected
  assert.equal(isFlatSafe({ x: 1200, y: 1800 }, { x: 2800, y: 1800 }), false);
  // A line crossing the boundary polygon is rejected too
  assert.equal(isFlatSafe({ x: 800, y: 800 }, { x: 128, y: 128 }), false);

  // Zig-zag polyline inside a flat area collapses down to the two endpoints
  const flatChain = [
    { x: 700, y: 700 }, { x: 900, y: 760 }, { x: 1100, y: 700 }, { x: 1300, y: 780 }, { x: 1500, y: 720 },
  ];
  const collapsed = flattenByFlatLineOfSight(flatChain, isFlatSafe);
  assert.equal(collapsed.length, 2, `flat zig-zag must collapse to 2 endpoints, got ${collapsed.length}`);

  // A polyline that has to cross the canyon keeps its intermediate waypoints
  const blockedChain = [
    { x: 1200, y: 1800 }, { x: 1600, y: 2500 }, { x: 2300, y: 2600 }, { x: 2800, y: 1800 },
  ];
  const kept = flattenByFlatLineOfSight(blockedChain, isFlatSafe);
  assert.ok(kept.length > 2, 'blocked chain must keep detour waypoints');
});

test('GAP-97 planFlatCoverageRoute: A* detours around avoid zones and cliffs, rounds corners and stays in bounds', () => {
  const size = 4096;
  const samples = elevationField({ size, step: 200, plateauZ: 120, canyon: [1900, 2100], canyonZ: 20 });
  const grid = buildTerrainGrid({
    worldSize: size,
    cellPx: 64,
    boundaryPolygon: rectBoundary(256, 256, 3840, 3840),
    elevationSamples: samples,
    avoidZones: [{ x: 1024, y: 1024, radius: 220, label: '禁行区' }],
    cliffThresholdZ: 22,
  });

  const route = planFlatCoverageRoute({
    terrainGrid: grid,
    anchors: [{ id: 'a1', name: 'A', x: 640, y: 640 }],
    scanRadiusPx: 360,
    smoothPasses: 1,
    cornerRoundDeg: 50,
    maxSegmentPx: 110,
    region: 'syn',
    metersPerPixel: 0.25,
  });

  assert.ok(route.strokes.length > 0);
  const pts = waypointsOf(route);
  // No waypoint inside the avoid zone
  for (const p of pts) {
    assert.ok(Math.hypot(p.x - 1024, p.y - 1024) > 220, `waypoint (${p.x},${p.y}) must never sit inside the avoid zone`);
  }
  // No waypoint outside the boundary polygon
  for (const p of pts) {
    assert.ok(p.x > 256 && p.x < 3840 && p.y > 256 && p.y < 3840, `waypoint (${p.x},${p.y}) out of bounds`);
  }
  // Max segment length after subdivision
  for (const stroke of route.strokes) {
    for (let i = 1; i < stroke.points.length; i += 1) {
      const d = Math.hypot(stroke.points[i].x - stroke.points[i - 1].x, stroke.points[i].y - stroke.points[i - 1].y);
      assert.ok(d <= 111, `segment ${i} of ${stroke.id} too long: ${d}`);
    }
  }
  // Every waypoint carries elevation
  for (const p of pts) assert.ok(Number.isFinite(p.z), 'waypoints must carry z');
  // Metrics block matches the documented contract
  for (const key of [
    'coverageRatio', 'meanAbsDeltaZ', 'maxAbsDeltaZ', 'steepSegmentCount',
    'outOfBoundsCount', 'totalLengthPx', 'strokeCount', 'flatnessScore',
  ]) {
    assert.ok(key in route.metrics, `route.metrics.${key} missing`);
  }
  assert.equal(route.metrics.outOfBoundsCount, 0);
  assert.ok(route.metrics.totalLengthMeters > 0);
});

test('GAP-97 planFlatCoverageRoute: maxStrokeLengthPx splits a big basin into short anchor-rooted segments and minStrokeTargets merges tiny tails', () => {
  const grid = buildTerrainGrid({
    worldSize: 4096,
    cellPx: 64,
    boundaryPolygon: rectBoundary(128, 128, 3968, 3968),
  });
  const anchors = [{ id: 'a1', name: 'A', x: 2048, y: 2048 }];

  const long = planFlatCoverageRoute({ terrainGrid: grid, anchors, scanRadiusPx: 360, maxStrokeLengthPx: 9000, region: 'syn' });
  const short = planFlatCoverageRoute({ terrainGrid: grid, anchors, scanRadiusPx: 360, maxStrokeLengthPx: 2600, region: 'syn' });

  assert.ok(short.strokes.length > long.strokes.length, 'tighter maxStrokeLengthPx must produce more segments');
  let singleTargetStrokes = 0;
  for (const stroke of short.strokes) {
    assert.ok(stroke.targetCount >= 1, `segment ${stroke.id} must carry targets`);
    if (stroke.targetCount < 2) singleTargetStrokes += 1;
    assert.ok(
      stroke.metrics.sweepLengthPx <= 2600 + 1,
      `segment ${stroke.id} sweep length ${stroke.metrics.sweepLengthPx} must respect maxStrokeLengthPx`,
    );
    assert.ok(
      stroke.metrics.totalLengthPx >= stroke.metrics.sweepLengthPx,
      'total length must include the anchor transit leg',
    );
    assert.ok(stroke.metrics.transitLengthPx >= 0);
  }
  // minStrokeTargets merges tiny tails into the previous segment, so at most the very last segment
  // of a basin may stay a single-target segment (only when merging would blow the sweep budget).
  assert.ok(singleTargetStrokes <= 1, `expected <= 1 single-target tail segment, got ${singleTargetStrokes}`);
});

test('GAP-97 boundary safety: a flat line-of-sight shortcut never tunnels through a boundary sliver thinner than one grid cell', () => {
  const size = 4096;
  // World boundary = rect(900,256 .. 3840,3840) minus a 10px-wide exterior slot cut in from the top
  // edge down to y = 1800. The slot is 6x thinner than the 64px grid cell, so every cell it crosses
  // still looks walkable — grid sampling alone can never see it.
  const slotted = [
    [900, 256], [1900, 256], [1900, 1800], [1910, 1800], [1910, 256],
    [3840, 256], [3840, 3840], [900, 3840],
  ];
  const grid = buildTerrainGrid({ worldSize: size, cellPx: 64, boundaryPolygon: slotted });
  const plain = buildTerrainGrid({
    worldSize: size, cellPx: 64, boundaryPolygon: rectBoundary(900, 256, 3840, 3840),
  });

  const a = { x: 1700, y: 1700 };
  const b = { x: 2100, y: 1700 };
  assert.equal(pointInPolygon(a.x, a.y, slotted), true, 'test premise: start is inside');
  assert.equal(pointInPolygon(b.x, b.y, slotted), true, 'test premise: end is inside');
  // Grid-wise the straight line is perfectly walkable (it never leaves a walkable cell)...
  const steps = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 32);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const idx = grid.cellIndexAt(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
    assert.equal(grid.cells.walkable[idx], 1, 'test premise: the sliver is invisible at grid resolution');
  }
  // ...yet the shortcut must be rejected because it tunnels out of the declared world boundary.
  assert.equal(segmentCrossesPolygon(a.x, a.y, b.x, b.y, slotted), true);
  assert.equal(makeSegmentFlatSafe(grid, 22)(a, b), false, 'a shortcut through a sub-cell boundary sliver must be rejected');
  // Without the sliver the exact same straight line stays accepted.
  assert.equal(segmentCrossesPolygon(a.x, a.y, b.x, b.y, rectBoundary(900, 256, 3840, 3840)), false);
  assert.equal(makeSegmentFlatSafe(plain, 22)(a, b), true);

  // The planner therefore keeps every waypoint strictly inside a slotted boundary.
  const route = planFlatCoverageRoute({
    terrainGrid: grid,
    anchors: [{ id: 'a1', name: 'A', x: 2048, y: 1200 }],
    scanRadiusPx: 360,
    maxStrokeLengthPx: 13000,
    region: 'syn',
    metersPerPixel: 0.25,
  });
  for (const p of waypointsOf(route)) {
    assert.equal(pointInPolygon(p.x, p.y, slotted), true, `waypoint (${p.x},${p.y}) escaped the boundary polygon`);
  }
  assert.equal(route.metrics.outOfBoundsCount, 0);
});

test('GAP-97 boundary safety net: roundAndSubdivide output strays are re-projected back inside the boundary', () => {
  const polygon = rectBoundary(512, 512, 3584, 3584);
  const grid = buildTerrainGrid({ worldSize: 4096, cellPx: 64, boundaryPolygon: polygon });
  const stray = [
    { x: 1024, y: 1024, z: 0 },
    { x: 300, y: 700, z: 0 },   // outside the polygon, between two legal waypoints
    { x: 1024, y: 1400, z: 0 },
  ];
  const fixed = enforceBoundaryInside(stray, grid, 110);
  assert.ok(fixed.length >= stray.length);
  for (const p of fixed) {
    assert.equal(pointInPolygon(p.x, p.y, polygon), true, `re-projected waypoint (${p.x},${p.y}) must be in bounds`);
  }
  // The strays were actually moved (a cell centre, not the original out-of-bounds coordinate).
  assert.ok(!fixed.some((p) => p.x === 300 && p.y === 700), 'the stray waypoint must have been re-projected');
  // A polyline that is already in bounds is returned untouched.
  const clean = [{ x: 1024, y: 1024, z: 0 }, { x: 1024, y: 1400, z: 0 }];
  assert.deepEqual(enforceBoundaryInside(clean, grid, 110), clean);
  // Re-projection never leaves a segment longer than maxSegmentPx.
  for (let i = 1; i < fixed.length; i += 1) {
    const d = Math.hypot(fixed[i].x - fixed[i - 1].x, fixed[i].y - fixed[i - 1].y);
    assert.ok(d <= 111, `segment ${i} too long after re-projection: ${d}`);
  }
});

test('GAP-97 thin-basin absorption: a teleport that owns almost no coverage discs is absorbed instead of eating a whole map load', () => {
  // Dumbbell world: a big room, a narrow corridor and a small chamber. The chamber anchor can own
  // only 1~3 coverage discs, i.e. one full 8~10s map load for almost nothing.
  const dumbbell = [
    [128, 128], [2700, 128], [2700, 1900], [3100, 1900], [3100, 1700], [3500, 1700],
    [3500, 2300], [3100, 2300], [3100, 2050], [2700, 2050], [2700, 3968], [128, 3968],
  ];
  const grid = buildTerrainGrid({ worldSize: 4096, cellPx: 64, boundaryPolygon: dumbbell });
  const anchors = [
    { id: 'main', name: '主传送点', x: 2600, y: 1900 },
    { id: 'chamber', name: '小密室传送点', x: 3300, y: 2000 },
  ];

  const loose = planFlatCoverageRoute({
    terrainGrid: grid, anchors, scanRadiusPx: 360, maxStrokeLengthPx: 13000,
    minStrokeTargets: 5, region: 'syn', metersPerPixel: 0.25,
  });
  assert.equal(
    loose.diagnostics.droppedThinAnchors.length, 1,
    `the chamber anchor must be absorbed (dropped=${JSON.stringify(loose.diagnostics.droppedThinAnchors)})`,
  );
  assert.equal(loose.diagnostics.droppedThinAnchors[0].index, 1);
  assert.equal(loose.strokes.filter((s) => s.anchorIndex === 1).length, 0, 'an absorbed anchor emits no stroke');
  for (const stroke of loose.strokes) {
    assert.ok(stroke.targetCount >= 5, `stroke ${stroke.id} must own at least minStrokeTargets targets, got ${stroke.targetCount}`);
  }
  assert.ok(loose.metrics.coverageRatio >= 0.99, `absorption must not lose coverage, got ${loose.metrics.coverageRatio}`);
  assert.equal(loose.metrics.outOfBoundsCount, 0);

  // minStrokeTargets = 1 disables absorption entirely.
  const strict = planFlatCoverageRoute({
    terrainGrid: grid, anchors, scanRadiusPx: 360, maxStrokeLengthPx: 13000,
    minStrokeTargets: 1, region: 'syn',
  });
  assert.equal(strict.diagnostics.droppedThinAnchors.length, 0);
  assert.ok(strict.strokes.some((s) => s.anchorIndex === 1), 'with minStrokeTargets=1 the chamber anchor keeps its own stroke');
  assert.ok(
    loose.strokes.length < strict.strokes.length,
    `absorption must spend fewer strokes (${loose.strokes.length} vs ${strict.strokes.length}) for the same coverage`,
  );

  // The last remaining anchor is never absorbed, no matter how high minStrokeTargets is.
  const solo = planFlatCoverageRoute({
    terrainGrid: grid, anchors: [anchors[0]], scanRadiusPx: 360, maxStrokeLengthPx: 13000,
    minStrokeTargets: 500, region: 'syn',
  });
  assert.equal(solo.diagnostics.droppedThinAnchors.length, 0);
  assert.ok(solo.strokes.length >= 1, 'the last anchor must never be absorbed');
});

test('GAP-97 planFlatCoverageRoute: Fail-Loud on empty / unusable anchors', () => {
  const grid = buildTerrainGrid({
    worldSize: 2048,
    cellPx: 64,
    boundaryPolygon: rectBoundary(512, 512, 1536, 1536),
  });
  assert.throws(() => planFlatCoverageRoute({ terrainGrid: grid, anchors: [] }), /anchors/);
  assert.throws(() => planFlatCoverageRoute({ terrainGrid: grid, anchors: [{ x: 100, y: 100 }] }), /anchor/);
  assert.throws(() => planFlatCoverageRoute({ terrainGrid: grid, anchors: [{ x: 'a', y: 'b' }] }), /anchors/);
});

// ─────────────────────────── evaluation ───────────────────────────

test('GAP-97 evaluateRouteTerrain: coverage, deltas, steep count, out-of-bounds, anchor start distance & flatness score', () => {
  const size = 4096;
  const samples = elevationField({ size, step: 100, plateauZ: 100, canyon: [1900, 2100], canyonZ: 20 });
  const grid = buildTerrainGrid({
    worldSize: size,
    cellPx: 64,
    boundaryPolygon: rectBoundary(256, 256, 3840, 3840),
    elevationSamples: samples,
    cliffThresholdZ: 22,
  });
  const anchors = [{ x: 600, y: 600, name: 'A' }];

  // A flat left-bank route vs a route that vaults the canyon
  const flatRoute = {
    strokes: [{
      id: 'flat',
      points: [[700, 700], [1000, 1000], [1400, 1400], [1700, 1800]],
    }],
  };
  const cliffRoute = {
    strokes: [{
      id: 'cliff',
      points: [[1400, 1800], [1800, 1800], [2000, 1800], [2300, 1800]],
    }],
  };

  const evFlat = evaluateRouteTerrain(flatRoute, grid, { scanRadiusPx: 360, anchors, metersPerPixel: 0.25 });
  const evCliff = evaluateRouteTerrain(cliffRoute, grid, { scanRadiusPx: 360, anchors });

  // Both routes are accepted in legacy array-point form
  assert.equal(evFlat.strokeCount, 1);
  assert.equal(evFlat.waypointCount, 4);
  assert.ok(evFlat.coverageRatio > 0 && evFlat.coverageRatio < 1);
  assert.equal(evFlat.outOfBoundsCount, 0);
  assert.ok(evFlat.totalLengthPx > 0);
  assert.ok(Math.abs(evFlat.totalLengthMeters - evFlat.totalLengthPx * 0.25) < 0.2);
  assert.equal(evFlat.maxAnchorStartDistPx, Math.round(Math.hypot(700 - 600, 700 - 600) * 10) / 10);
  assert.ok(evFlat.meanAbsDeltaZ <= 22, `flat route mean delta must be small, got ${evFlat.meanAbsDeltaZ}`);

  // The canyon-vaulting route must be flagged with steep segments and score lower
  assert.ok(evCliff.steepSegmentCount >= 1, `expected steep segments across the canyon, got ${evCliff.steepSegmentCount}`);
  assert.ok(evCliff.maxAbsDeltaZ > 22, `expected a big max delta, got ${evCliff.maxAbsDeltaZ}`);
  assert.ok(evCliff.p95AbsDeltaZ <= evCliff.maxAbsDeltaZ);
  assert.ok(
    evCliff.flatnessScore < evFlat.flatnessScore,
    `cliff route score (${evCliff.flatnessScore}) must be below flat route score (${evFlat.flatnessScore})`,
  );

  // Out-of-bounds waypoints are counted, and a plain waypoint array also works
  const oob = evaluateRouteTerrain([[300, 300], [100, 100], [1200, 1200]], grid, { scanRadiusPx: 360, anchors });
  assert.equal(oob.outOfBoundsCount, 1);
  assert.equal(oob.strokeCount, 1);

  // Fail-Loud when no grid is provided
  assert.throws(() => evaluateRouteTerrain(flatRoute, null, {}), /terrainGrid/);
  assert.throws(() => evaluateRouteTerrain(null, grid, {}), /route/);
});

test('GAP-97 evaluateRouteTerrain: planned route strictly beats a naive cliff-vaulting route on the same terrain', () => {
  const size = 4096;
  const samples = elevationField({ size, step: 100, plateauZ: 100, canyon: [1900, 2100], canyonZ: 30 });
  const grid = buildTerrainGrid({
    worldSize: size,
    cellPx: 64,
    boundaryPolygon: rectBoundary(128, 128, 3968, 3968),
    elevationSamples: samples,
    cliffThresholdZ: 22,
  });
  const anchors = [{ id: 'a1', name: 'A', x: 1000, y: 1000 }];
  const route = planFlatCoverageRoute({ terrainGrid: grid, anchors, scanRadiusPx: 360, metersPerPixel: 0.25, region: 'syn' });

  const planned = evaluateRouteTerrain(route, grid, { scanRadiusPx: 360, anchors, metersPerPixel: 0.25 });
  // A naive serpentine that ignores elevation and just cuts straight across the canyon
  const naivePoints = [];
  for (let y = 400; y <= 3600; y += 180) {
    naivePoints.push([700, y]);
    naivePoints.push([3500, y]);
  }
  const naive = evaluateRouteTerrain(naivePoints, grid, { scanRadiusPx: 360, anchors, metersPerPixel: 0.25 });

  assert.ok(
    planned.steepSegmentCount < naive.steepSegmentCount,
    `planned steep segments (${planned.steepSegmentCount}) must be below naive (${naive.steepSegmentCount})`,
  );
  assert.ok(
    planned.maxAbsDeltaZ < naive.maxAbsDeltaZ,
    `planned max delta (${planned.maxAbsDeltaZ}) must be below naive (${naive.maxAbsDeltaZ})`,
  );
  assert.ok(planned.coverageRatio >= 0.9, `planned coverage ${planned.coverageRatio} must be >= 0.90`);
  assert.ok(planned.flatnessScore > naive.flatnessScore);
});

// ─────────────────────────── real elevation offline A/B ───────────────────────────

const realDir = path.join(repoRoot, 'data', 'user-data', 'ap_sweep');
const realTerrain = path.join(realDir, 'terrain');

function loadRealRegion(region, elevFile) {
  const boundaryPath = path.join(realTerrain, 'game_boundary.json');
  const elevPath = path.join(realTerrain, elevFile);
  const pinsPath = path.join(realTerrain, 'bosses_and_teleports.json');
  const legacyRoutePath = path.join(realDir, 'routes', `gzhzr-${region}-1-full.apbroute.json`);
  for (const p of [boundaryPath, elevPath, pinsPath, legacyRoutePath]) {
    if (!fs.existsSync(p)) return null;
  }
  const boundary = JSON.parse(fs.readFileSync(boundaryPath, 'utf8'));
  const elev = JSON.parse(fs.readFileSync(elevPath, 'utf8'));
  const pins = JSON.parse(fs.readFileSync(pinsPath, 'utf8'));
  const legacy = JSON.parse(fs.readFileSync(legacyRoutePath, 'utf8'));
  const polygon = boundary?.regions?.[region];
  const teleports = pins?.[region]?.teleports;
  if (!Array.isArray(polygon) || !Array.isArray(elev?.cells) || !Array.isArray(teleports)) return null;
  return { elev, polygon, teleports, legacy };
}

for (const [region, elevFile, legacyCoverageFloor, steepDropFactor] of [
  ['xysg', 'xysg_elevation_grid.json', 0.90, 0.5],
  ['fls', 'fls_elevation_grid.json', 0.90, 0.5],
]) {
  test(`GAP-97 real elevation A/B (${region}): planned route reaches >= 90% coverage and drops cliff crossings & max elevation step vs hand-drawn route`, (t) => {
    const data = loadRealRegion(region, elevFile);
    if (!data) {
      t.skip(`real elevation dataset for ${region} not present — skipping offline A/B`);
      return;
    }
    const grid = buildTerrainGrid({
      worldSize: data.elev.worldSize,
      cellPx: data.elev.cellPx,
      boundaryPolygon: data.polygon,
      elevationSamples: data.elev.cells,
      cliffThresholdZ: 22,
      maxRoughSpread: 28,
    });
    const anchors = data.teleports.map((p) => ({ id: p.id, name: p.name, x: p.x, y: p.y }));

    const plannedRoute = planFlatCoverageRoute({
      terrainGrid: grid,
      anchors,
      scanRadiusPx: 360,
      cliffThresholdZ: 22,
      slopeWeight: 4.0,
      cliffPenalty: 80,
      maxStrokeLengthPx: 4200,
      region,
      name: `${region}-flat-coverage`,
      metersPerPixel: 0.25,
    });

    const evLegacy = evaluateRouteTerrain(data.legacy, grid, {
      scanRadiusPx: 360, cliffThresholdZ: 22, anchors, metersPerPixel: 0.25,
    });
    const evPlanned = evaluateRouteTerrain(plannedRoute, grid, {
      scanRadiusPx: 360, cliffThresholdZ: 22, anchors, metersPerPixel: 0.25,
    });

    // eslint-disable-next-line no-console
    console.log(
      `[GAP-97 A/B ${region}] coverage ${evLegacy.coverageRatio} -> ${evPlanned.coverageRatio} | `
      + `steep ${evLegacy.steepSegmentCount} -> ${evPlanned.steepSegmentCount} | `
      + `meanΔz ${evLegacy.meanAbsDeltaZ} -> ${evPlanned.meanAbsDeltaZ} | `
      + `maxΔz ${evLegacy.maxAbsDeltaZ} -> ${evPlanned.maxAbsDeltaZ} | `
      + `p95Δz ${evLegacy.p95AbsDeltaZ} -> ${evPlanned.p95AbsDeltaZ} | `
      + `flatness ${evLegacy.flatnessScore} -> ${evPlanned.flatnessScore} | `
      + `len ${evLegacy.totalLengthPx} -> ${evPlanned.totalLengthPx} | `
      + `strokes ${evLegacy.strokeCount} -> ${evPlanned.strokeCount} | `
      + `anchorStart ${evLegacy.maxAnchorStartDistPx} -> ${evPlanned.maxAnchorStartDistPx}`,
    );

    assert.ok(
      evPlanned.coverageRatio >= legacyCoverageFloor,
      `${region}: planned coverage ${evPlanned.coverageRatio} must be >= ${legacyCoverageFloor}`,
    );
    assert.ok(
      evPlanned.coverageRatio > evLegacy.coverageRatio,
      `${region}: planned coverage must beat the hand-drawn route (${evPlanned.coverageRatio} vs ${evLegacy.coverageRatio})`,
    );
    assert.ok(
      evPlanned.steepSegmentCount <= Math.ceil(evLegacy.steepSegmentCount * steepDropFactor),
      `${region}: steep crossings must drop at least in half (${evLegacy.steepSegmentCount} -> ${evPlanned.steepSegmentCount})`,
    );
    assert.ok(
      evPlanned.maxAbsDeltaZ < evLegacy.maxAbsDeltaZ * steepDropFactor,
      `${region}: max elevation step must drop at least in half (${evLegacy.maxAbsDeltaZ} -> ${evPlanned.maxAbsDeltaZ})`,
    );
    assert.ok(
      evPlanned.meanAbsDeltaZ < evLegacy.meanAbsDeltaZ,
      `${region}: mean elevation step must drop (${evLegacy.meanAbsDeltaZ} -> ${evPlanned.meanAbsDeltaZ})`,
    );
    assert.ok(
      evPlanned.flatnessScore > evLegacy.flatnessScore,
      `${region}: flatness score must improve (${evLegacy.flatnessScore} -> ${evPlanned.flatnessScore})`,
    );
    assert.equal(evPlanned.outOfBoundsCount, 0);
    assert.ok(evPlanned.maxAnchorStartDistPx <= 360, `${region}: every segment must start inside one scan radius of an anchor`);
    assert.ok(plannedRoute.strokes.length >= 2, 'big open worlds must be split into several tolerant segments');
  });
}

// ─────────────────────────── No Dark Features ───────────────────────────

test('GAP-97 No Dark Features: sdk-registry discovery, VALID_MEO_SUB_PROPS.nav and validation.js pitfall lints', () => {
  for (const name of ['meo.nav.buildTerrainGrid', 'meo.nav.planFlatCoverageRoute', 'meo.nav.evaluateRouteTerrain']) {
    const doc = getSdkDoc(name);
    assert.equal(doc.ok, true, `${name} must be documented in sdk-registry`);
    assert.match(doc.item.summary, /GAP-97/);
  }
  const planDoc = getSdkDoc('meo.nav.planFlatCoverageRoute');
  assert.ok(planDoc.item.params.some((p) => p.name === 'anchors'));
  assert.ok(planDoc.item.params.some((p) => p.name === 'terrainGrid'));
  assert.ok(planDoc.item.returns.includes('coverageRatio'));
  assert.ok(planDoc.item.returns.includes('flatnessScore'));

  for (const k of ['buildTerrainGrid', 'planFlatCoverageRoute', 'evaluateRouteTerrain']) {
    assert.ok(VALID_MEO_SUB_PROPS.nav.has(k), `VALID_MEO_SUB_PROPS.nav must expose ${k}`);
  }
  assert.ok(searchSdk('flatCoverage').items.some((x) => x.name === 'meo.nav.planFlatCoverageRoute'));

  const mk = (script) => ({ id: 'f_gap97', name: 'gap97', mode: 'script', script, nodes: [], edges: [] });

  const good = validate(mk(
    'const grid = meo.nav.buildTerrainGrid({ worldSize: 8192, cellPx: 64, boundaryPolygon: poly, elevationSamples: cells });\n'
    + 'const route = meo.nav.planFlatCoverageRoute({ terrainGrid: grid, anchors: teleports, scanRadiusPx: 360, maxStrokeLengthPx: 4200 });\n'
    + 'const m = meo.nav.evaluateRouteTerrain(route, grid, { scanRadiusPx: 360, anchors: teleports });',
  ));
  assert.equal(good.errors.filter((e) => /TerrainGrid|planFlatCoverageRoute|evaluateRouteTerrain/.test(e)).length, 0, `unexpected errors: ${good.errors}`);

  const badTypos = validate(mk('const r = meo.nav.planFlatCoverageRoute({ anchor: [[1, 2]], scanRadius: 300, maxStrokeLength: 4000 });'));
  assert.ok(badTypos.errors.some((e) => /anchors/.test(e)));
  assert.ok(badTypos.errors.some((e) => /scanRadiusPx/.test(e)));
  assert.ok(badTypos.errors.some((e) => /maxStrokeLengthPx/.test(e)));

  const noAnchors = validate(mk('const r = meo.nav.planFlatCoverageRoute({ terrainGrid: g, scanRadiusPx: 360 });'));
  assert.ok(noAnchors.errors.some((e) => /必须提供 anchors/.test(e)));

  const badGrid = validate(mk('meo.nav.buildTerrainGrid({ cellSize: 32 });'));
  assert.ok(badGrid.errors.some((e) => /worldSize/.test(e)));
  assert.ok(badGrid.errors.some((e) => /cellPx/.test(e)));
});

test('GAP-97 sandbox wiring: meo.nav.buildTerrainGrid / planFlatCoverageRoute / evaluateRouteTerrain are live inside a script flow', async () => {
  const flow = normalizeFlow({
    id: 'flow_gap97_sandbox',
    name: 'GAP-97 sandbox wiring',
    mode: 'script',
    script: `
      const boundary = meo.getVar('__boundary');
      const elev = meo.getVar('__samples');
      const anchors = meo.getVar('__anchors');
      const grid = meo.nav.buildTerrainGrid({ worldSize: 4096, cellPx: 64, boundaryPolygon: boundary, elevationSamples: elev });
      const route = meo.nav.planFlatCoverageRoute({ terrainGrid: grid, anchors, scanRadiusPx: 360, metersPerPixel: 0.25, region: 'syn' });
      const metrics = meo.nav.evaluateRouteTerrain(route, grid, { scanRadiusPx: 360, anchors, metersPerPixel: 0.25 });
      meo.setVar('gridInfo', { cols: grid.cols, rows: grid.rows, cliffs: grid.cells.isCliff.reduce((a, b) => a + b, 0), cost: grid.cost(16, 16) });
      meo.setVar('routeMetrics', metrics);
      meo.setVar('strokeCount', route.strokes.length);
    `,
  });

  const host = {
    async findWindow() { return { hwnd: 1, title: 'Fake', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 1280, client_height: 720 }; },
    async windowInfo() { return { hwnd: 1, title: 'Fake', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 1280, client_height: 720 }; },
    emitArtifact() { return { id: 'art_1' }; },
  };
  const rt = new RunRuntime({ runId: 'run_gap97', flow, settings: {}, dryRun: false, host });
  rt.variables.__boundary = rectBoundary(256, 256, 3840, 3840);
  rt.variables.__samples = elevationField({ size: 4096, step: 200, plateauZ: 100, canyon: [1900, 2100], canyonZ: 20 });
  rt.variables.__anchors = [{ id: 'a1', name: 'A', x: 1024, y: 1024 }, { id: 'a2', name: 'B', x: 3072, y: 3072 }];

  const out = await new Executor(rt, host).runTop(flow);
  assert.equal(out.status, 'success', out.error || '');
  assert.equal(rt.variables.gridInfo.cols, 64);
  assert.ok(rt.variables.gridInfo.cliffs > 0, 'cliffs must be detected inside the sandbox');
  assert.ok(Number.isFinite(rt.variables.gridInfo.cost));
  assert.ok(rt.variables.strokeCount >= 1);
  assert.ok(rt.variables.routeMetrics.coverageRatio >= 0.9, `sandbox coverage ${rt.variables.routeMetrics.coverageRatio}`);
  assert.ok(rt.variables.routeMetrics.flatnessScore > 50);
});

test('GAP-97 snapToWalkableCell returns the nearest traversable cell and reports -1 outside', () => {
  const grid = buildTerrainGrid({
    worldSize: 2048,
    cellPx: 64,
    boundaryPolygon: rectBoundary(512, 512, 1536, 1536),
  });
  const inside = snapToWalkableCell(grid, 1024, 1024, 3);
  assert.ok(inside >= 0);
  assert.equal(grid.cells.walkable[inside], 1);
  // Slightly outside the polygon snaps inward
  const outside = snapToWalkableCell(grid, 520, 1024, 3);
  assert.ok(outside >= 0);
  assert.equal(grid.cells.walkable[outside], 1);
  // Far outside with a tiny snap ring returns -1
  assert.equal(snapToWalkableCell(grid, 32, 32, 2), -1);
});
