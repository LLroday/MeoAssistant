import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { filterTrackJumps } = require('../src/engine/nav/track-filter');
const { cleanRecordedStrokes, normalizeRouteDoc } = require('../src/backend/route-recorder');

const STEP_MS = 330;
const line = (n, x0 = 1000, y0 = 1000) => Array.from({ length: n }, (_, i) => ({ x: x0 + i * 30, y: y0, heading: 90 }));
const timesFor = (pts) => pts.map((_, i) => i * STEP_MS);

test('a clean track is returned untouched', () => {
  const pts = line(60);
  const res = filterTrackJumps(pts, timesFor(pts));
  assert.deepEqual(res.removed, []);
  assert.equal(res.segments.length, 1);
  assert.equal(res.segments[0], pts);
});

test('single jumps and self-consistent clusters of wrong fixes are removed', () => {
  const pts = line(120);
  pts[20] = { x: 7700, y: 7800 };
  // Wrong lock that keeps moving plausibly for 12 samples
  for (let i = 60; i < 72; i += 1) pts[i] = { x: 5000 + (i - 60) * 30, y: 3000 };
  const res = filterTrackJumps(pts, timesFor(pts));
  assert.deepEqual(res.removed, [20, ...Array.from({ length: 12 }, (_, k) => 60 + k)]);
  assert.equal(res.segments.length, 1);
  assert.ok(res.segments[0].every((p) => p.y === 1000));
});

test('vertical displacement of removed points carries over and the next heading is recomputed', () => {
  const pts = line(60);
  pts[30] = { x: 6000, y: 6000, heading: 135, deltaZ: 8 };
  pts[31] = { ...pts[31], heading: 300, deltaZ: -3 };
  const res = filterTrackJumps(pts, timesFor(pts));
  const next = res.segments[0][30];
  assert.equal(next.x, pts[31].x);
  assert.equal(next.deltaZ, 5);
  assert.equal(next.heading, 90);
  assert.equal(pts[31].deltaZ, -3, 'input is not mutated');
});

test('movement during a gap in localization is not a jump', () => {
  const pts = line(60).map((p, i) => (i >= 30 ? { ...p, x: p.x + 600 } : p));
  const times = timesFor(pts).map((t, i) => (i >= 30 ? t + 7000 : t));
  assert.deepEqual(filterTrackJumps(pts, times).removed, []);
});

test('a real fast-travel becomes a second segment instead of being dropped', () => {
  const pts = [...line(80), ...line(50, 6000, 6000)];
  const res = filterTrackJumps(pts, timesFor(pts));
  assert.deepEqual(res.removed, []);
  assert.deepEqual(res.segments.map((s) => s.length), [80, 50]);
});

test('nothing is removed when timestamps are missing or too much looks wrong', () => {
  const pts = line(40);
  assert.equal(filterTrackJumps(pts, pts.map(() => undefined)).skippedReason, 'missing_timestamps');

  // Slow, steady samples interleaved with jumps: the jumps are a minority of speeds but a large share of points
  const mixed = line(100);
  for (const start of [10, 30, 50, 70]) {
    for (let i = start; i < start + 10; i += 1) mixed[i] = { x: 7000 + (i - start) * 30, y: 6000 };
  }
  const res = filterTrackJumps(mixed, timesFor(mixed));
  assert.equal(res.skippedReason, 'too_many_jumps');
  assert.deepEqual(res.removed, []);
  assert.equal(res.segments[0], mixed);
});

test('recorder cleanup reports removals, labels split strokes and survives route normalization', () => {
  const jumpy = line(60);
  jumpy[25] = { x: 7000, y: 7000 };
  const travelled = [...line(80), ...line(50, 6000, 6000)];
  const times = new WeakMap();
  for (const pts of [jumpy, travelled]) pts.forEach((p, i) => times.set(p, i * STEP_MS));

  const { strokes, summary } = cleanRecordedStrokes(
    [{ label: 'A', points: jumpy }, { label: 'B', points: travelled }],
    times,
  );
  assert.deepEqual(strokes.map((s) => [s.label, s.points.length]), [['A', 59], ['B', 80], ['B-2', 50]]);
  assert.equal(summary.removedCount, 1);
  assert.equal(summary.splitCount, 1);
  assert.deepEqual(summary.removedPoints, [{ label: 'A', index: 25, x: 7000, y: 7000 }]);

  const doc = normalizeRouteDoc({ strokes, meta: { jumpFilter: summary } });
  assert.equal(doc.meta.jumpFilter.removedCount, 1);
});
