'use strict';

/**
 * Game-agnostic Route Planner, No-Go Zone Geometry, Historical Stuck Hotspot Clusterer,
 * 8-Neighbor A* Local Detour, and Open-Path 2-Opt Optimizer.
 *
 * Responsibility (Single Responsibility):
 *  - Pure spatial planning & self-evolving route optimization over generic 2D world coordinates.
 *  - Reads universal Run Reports (`data/runs/<runId>/report.json`) to cluster historical navigation
 *    obstruction/stuck/lost-fix hotspots without any game-specific hardcoding.
 *  - Zero dependency on OS windowing, keys, or game assets.
 */

const fs = require('node:fs');
const path = require('node:path');

function dist2d(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

function pointInPolygon(px, py, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = Number(polygon[i][0] ?? polygon[i].x);
    const yi = Number(polygon[i][1] ?? polygon[i].y);
    const xj = Number(polygon[j][0] ?? polygon[j].x);
    const yj = Number(polygon[j][1] ?? polygon[j].y);
    const intersect = ((yi > py) !== (yj > py))
      && (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointToSegDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-9) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function normalizeZone(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.type === 'polygon' && Array.isArray(raw.points) && raw.points.length >= 3) {
    const pts = raw.points
      .map((p) => (Array.isArray(p) ? [Number(p[0]), Number(p[1])] : [Number(p?.x), Number(p?.y)]))
      .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
    if (pts.length < 3) return null;
    return {
      type: 'polygon',
      points: pts,
      margin: Math.max(0, Number(raw.margin || 0)),
      label: String(raw.label || ''),
    };
  }
  const x = Number(raw.x);
  const y = Number(raw.y);
  const r = Number(raw.radius ?? raw.radiusPx ?? raw.r ?? 0);
  if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(r) && r > 0) {
    return {
      type: 'circle',
      x,
      y,
      radius: r,
      label: String(raw.label || ''),
    };
  }
  return null;
}

/**
 * Create a spatial No-Go Zone field supporting both circles and polygons.
 */
function createNoGoField(rawZones = []) {
  const zones = (Array.isArray(rawZones) ? rawZones : []).map(normalizeZone).filter(Boolean);

  const contains = (x, y) => {
    for (const z of zones) {
      if (z.type === 'circle') {
        if (dist2d(x, y, z.x, z.y) <= z.radius) return true;
      } else if (z.type === 'polygon') {
        if (pointInPolygon(x, y, z.points)) return true;
        if (z.margin > 0) {
          for (let i = 0; i < z.points.length; i += 1) {
            const a = z.points[i];
            const b = z.points[(i + 1) % z.points.length];
            if (pointToSegDist(x, y, a[0], a[1], b[0], b[1]) <= z.margin) return true;
          }
        }
      }
    }
    return false;
  };

  const segmentCrosses = (a, b, sampleStep = 12) => {
    const ax = Number(a.x ?? a[0]);
    const ay = Number(a.y ?? a[1]);
    const bx = Number(b.x ?? b[0]);
    const by = Number(b.y ?? b[1]);
    if (contains(ax, ay) || contains(bx, by)) return true;

    // Fast exact circle check first
    for (const z of zones) {
      if (z.type === 'circle' && pointToSegDist(z.x, z.y, ax, ay, bx, by) <= z.radius) {
        return true;
      }
    }
    const hasPoly = zones.some((z) => z.type === 'polygon');
    if (!hasPoly) return false;
    const len = dist2d(ax, ay, bx, by);
    const steps = Math.max(2, Math.ceil(len / Math.max(2, sampleStep)));
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps;
      if (contains(ax + (bx - ax) * t, ay + (by - ay) * t)) return true;
    }
    return false;
  };

  return {
    zones,
    contains,
    segmentCrosses,
    isEdgeAllowed: (a, b) => !segmentCrosses(a, b),
  };
}

/**
 * 8-Neighbor A* local detour around obstructions, followed by line-of-sight shortcut simplification.
 * Returns array of intermediate waypoints [{ x, y }, ...] (excluding endpoints a and b), or null if unreachable.
 */
function gridDetourAStar(a, b, isEdgeAllowed, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const step = Math.max(4, Number(o.stepPx ?? 40));
  const maxNodes = Math.max(200, Math.round(Number(o.maxNodes ?? 8000)));
  const followLine = Boolean(o.followLine ?? true);

  const ax = Number(a.x ?? a[0]);
  const ay = Number(a.y ?? a[1]);
  const bx = Number(b.x ?? b[0]);
  const by = Number(b.y ?? b[1]);
  if (isEdgeAllowed({ x: ax, y: ay }, { x: bx, y: by })) return [];

  const dxLine = bx - ax;
  const dyLine = by - ay;
  const lineLen = Math.max(1e-6, Math.hypot(dxLine, dyLine));

  const keyOf = (x, y) => `${Math.round(x / step)},${Math.round(y / step)}`;
  const startKey = keyOf(ax, ay);
  const startNode = { x: ax, y: ay, g: 0, f: lineLen, key: startKey };

  // Min-heap priority queue
  const heap = [startNode];
  const pushHeap = (node) => {
    heap.push(node);
    let idx = heap.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (heap[parent].f <= heap[idx].f) break;
      [heap[parent], heap[idx]] = [heap[idx], heap[parent]];
      idx = parent;
    }
  };
  const popHeap = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let idx = 0;
      const len = heap.length;
      while (true) {
        const l = idx * 2 + 1;
        const r = l + 1;
        let smallest = idx;
        if (l < len && heap[l].f < heap[smallest].f) smallest = l;
        if (r < len && heap[r].f < heap[smallest].f) smallest = r;
        if (smallest === idx) break;
        [heap[smallest], heap[idx]] = [heap[idx], heap[smallest]];
        idx = smallest;
      }
    }
    return top;
  };

  const bestG = new Map([[startKey, 0]]);
  const parentMap = new Map([[startKey, null]]);
  const nodeCoords = new Map([[startKey, { x: ax, y: ay }]]);

  const dirs = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1],
  ];

  while (heap.length > 0 && bestG.size < maxNodes) {
    const u = popHeap();
    if (u.g > (bestG.get(u.key) ?? Infinity) + 1e-6) continue;

    if (dist2d(u.x, u.y, bx, by) <= step * 2.5 && isEdgeAllowed({ x: u.x, y: u.y }, { x: bx, y: by })) {
      const fullPath = [{ x: bx, y: by }, { x: u.x, y: u.y }];
      let curKey = parentMap.get(u.key);
      while (curKey !== null && curKey !== undefined) {
        fullPath.push(nodeCoords.get(curKey));
        curKey = parentMap.get(curKey);
      }
      fullPath.reverse();
      // Line-of-sight greedy shortcut simplification
      const simplified = [fullPath[0]];
      let i = 0;
      while (i < fullPath.length - 1) {
        let j = fullPath.length - 1;
        while (j > i + 1 && !isEdgeAllowed(fullPath[i], fullPath[j])) {
          j -= 1;
        }
        simplified.push(fullPath[j]);
        i = j;
      }
      // Return only intermediate waypoints (excluding a and b)
      return simplified.slice(1, -1).map((p) => ({
        x: Math.round(p.x * 10) / 10,
        y: Math.round(p.y * 10) / 10,
      }));
    }

    for (const [dx, dy] of dirs) {
      const vx = u.x + dx * step;
      const vy = u.y + dy * step;
      const vk = keyOf(vx, vy);
      let stepCost = Math.hypot(dx * step, dy * step);
      if (followLine) {
        const offset = Math.abs(dxLine * (vy - ay) - dyLine * (vx - ax)) / lineLen;
        stepCost *= (1 + offset / (step * 4));
      }
      const ng = u.g + stepCost;
      if (ng + 1e-6 < (bestG.get(vk) ?? Infinity) && isEdgeAllowed({ x: u.x, y: u.y }, { x: vx, y: vy })) {
        bestG.set(vk, ng);
        parentMap.set(vk, u.key);
        nodeCoords.set(vk, { x: vx, y: vy });
        pushHeap({ x: vx, y: vy, g: ng, f: ng + dist2d(vx, vy, bx, by), key: vk });
      }
    }
  }
  return null;
}

/**
 * Open-path 2-Opt route optimizer: reduces backtracking while keeping waypoint[0] fixed
 * and preserving `isEdgeAllowed` constraints.
 */
function optimizeRoute2Opt(rawPoints, isEdgeAllowed = null, opts = {}) {
  const pts = (Array.isArray(rawPoints) ? rawPoints : []).map((p) => (
    Array.isArray(p) ? { x: Number(p[0]), y: Number(p[1]) } : { ...p, x: Number(p.x), y: Number(p.y) }
  ));
  if (pts.length <= 3) return pts;
  const maxPasses = Math.max(1, Math.min(30, Math.round(Number(opts.maxPasses ?? 8))));
  const edgeOk = typeof isEdgeAllowed === 'function' ? isEdgeAllowed : () => true;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    let improved = false;
    for (let i = 1; i < pts.length - 2; i += 1) {
      for (let k = i + 1; k < pts.length - 1; k += 1) {
        const before = dist2d(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y)
          + dist2d(pts[k].x, pts[k].y, pts[k + 1].x, pts[k + 1].y);
        const after = dist2d(pts[i - 1].x, pts[i - 1].y, pts[k].x, pts[k].y)
          + dist2d(pts[i].x, pts[i].y, pts[k + 1].x, pts[k + 1].y);
        if (after + 1e-3 < before
            && edgeOk(pts[i - 1], pts[k])
            && edgeOk(pts[i], pts[k + 1])) {
          // Reverse segment [i..k]
          let l = i;
          let r = k;
          while (l < r) {
            [pts[l], pts[r]] = [pts[r], pts[l]];
            l += 1;
            r -= 1;
          }
          improved = true;
        }
      }
    }
    if (!improved) break;
  }
  return pts;
}

function pushPointOutsideZones(pt, field, stepPx = 20) {
  if (!field.contains(pt.x, pt.y)) return pt;
  for (let ring = 1; ring <= 12; ring += 1) {
    const r = ring * stepPx;
    for (let a = 0; a < 16; a += 1) {
      const rad = (a * Math.PI * 2) / 16;
      const cx = Math.round((pt.x + Math.cos(rad) * r) * 10) / 10;
      const cy = Math.round((pt.y + Math.sin(rad) * r) * 10) / 10;
      if (!field.contains(cx, cy)) {
        return { ...pt, x: cx, y: cy };
      }
    }
  }
  return pt;
}

/**
 * End-to-end route optimizer:
 *  1) Relocates any waypoint sitting inside a no-go zone to the nearest safe boundary.
 *  2) Inserts A* local detours around every edge crossing a no-go zone / hotspot.
 *  3) Optionally runs open-path 2-opt to shorten backtracking.
 */
function optimizeRouteWithAvoidZones(rawPoints, avoidZones = [], opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const field = createNoGoField(avoidZones);
  const stepPx = Math.max(8, Number(o.stepPx ?? 36));
  const run2Opt = Boolean(o.twoOpt);

  let pts = (Array.isArray(rawPoints) ? rawPoints : []).map((p) => (
    Array.isArray(p) ? { x: Number(p[0]), y: Number(p[1]) } : { ...p, x: Number(p.x), y: Number(p.y) }
  )).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));

  if (pts.length < 2) return { points: pts, detoursAdded: 0, shiftedWaypoints: 0 };

  let shiftedWaypoints = 0;
  let detoursAdded = 0;

  if (field.zones.length > 0) {
    pts = pts.map((p) => {
      if (!field.contains(p.x, p.y)) return p;
      shiftedWaypoints += 1;
      return pushPointOutsideZones(p, field, Math.max(12, stepPx * 0.5));
    });
  }

  if (run2Opt) {
    pts = optimizeRoute2Opt(pts, field.zones.length > 0 ? field.isEdgeAllowed : null, { maxPasses: o.max2OptPasses ?? 6 });
  }

  if (field.zones.length > 0) {
    const out = [pts[0]];
    for (let i = 1; i < pts.length; i += 1) {
      const prev = out[out.length - 1];
      const cur = pts[i];
      if (!field.isEdgeAllowed(prev, cur)) {
        const bends = gridDetourAStar(prev, cur, field.isEdgeAllowed, { stepPx });
        if (bends && bends.length > 0) {
          out.push(...bends);
          detoursAdded += bends.length;
        }
      }
      out.push(cur);
    }
    pts = out;
  }

  return { points: pts, detoursAdded, shiftedWaypoints };
}

/**
 * Scan universal Run Reports (`data/runs/<runId>/report.json`) to extract navigation stuck/lost-fix events
 * carrying world coordinates and cluster them spatially into high-risk Avoid Zones.
 */
function clusterStuckHotspots(runsDir, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const projectFilter = String(o.project || '').trim();
  const flowIdFilter = String(o.flowId || '').trim();
  const clusterRadiusPx = Math.max(10, Number(o.clusterRadiusPx ?? 110));
  const minScore = Math.max(0.5, Number(o.minScore ?? 2.0));
  const defaultAvoidRadiusPx = Math.max(20, Number(o.avoidRadiusPx ?? 100));

  const WEIGHTS = [
    ['pose_lost', 3.0],
    ['定位丢失', 3.0],
    ['被困', 3.0],
    ['stuck', 2.0],
    ['脱困失败', 2.0],
    ['受阻', 1.2],
    ['卡住', 1.2],
    ['wall', 1.0],
  ];

  const matchWeight = (text) => {
    const low = String(text || '').toLowerCase();
    for (const [kw, w] of WEIGHTS) {
      if (low.includes(kw)) return { kind: kw, weight: w };
    }
    return null;
  };

  if (!runsDir || !fs.existsSync(runsDir)) return [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  const spots = [];

  for (const ent of entries) {
    const repPath = path.join(runsDir, ent.name, 'report.json');
    if (!fs.existsSync(repPath)) continue;
    let rep;
    try { rep = JSON.parse(fs.readFileSync(repPath, 'utf8')); } catch { continue; }
    if (projectFilter && rep.project && rep.project !== projectFilter) continue;
    if (flowIdFilter && rep.flow_id && rep.flow_id !== flowIdFilter) continue;

    const events = [];
    // 1) Structured navigation failure/stuck artifacts (preferred)
    for (const a of (Array.isArray(rep.artifacts) ? rep.artifacts : [])) {
      const kindStr = `${a.kind || ''} ${a.title || ''} ${a.summary || ''}`;
      const mw = matchWeight(kindStr);
      const ax = Number(a?.data?.x);
      const ay = Number(a?.data?.y);
      if (mw && Number.isFinite(ax) && Number.isFinite(ay)) {
        events.push({ x: ax, y: ay, weight: mw.weight, kind: mw.kind, runId: rep.run_id || ent.name });
      }
    }
    // 2) Structured log entries with embedded coordinate tuples `(x, y)` or `data.x/data.y`
    for (const l of (Array.isArray(rep.logs) ? rep.logs : [])) {
      const mw = matchWeight(l.message || '');
      if (!mw) continue;
      let lx = Number(l?.data?.x);
      let ly = Number(l?.data?.y);
      if (!Number.isFinite(lx) || !Number.isFinite(ly)) {
        const m = String(l.message || '').match(/\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)/);
        if (m) { lx = Number(m[1]); ly = Number(m[2]); }
      }
      if (Number.isFinite(lx) && Number.isFinite(ly)) {
        events.push({ x: lx, y: ly, weight: mw.weight, kind: mw.kind, runId: rep.run_id || ent.name });
      }
    }

    for (const ev of events) {
      let nearest = null;
      let bestD = Infinity;
      for (const s of spots) {
        const d = dist2d(s.x, s.y, ev.x, ev.y);
        if (d <= clusterRadiusPx && d < bestD) {
          bestD = d;
          nearest = s;
        }
      }
      if (!nearest) {
        nearest = { x: ev.x, y: ev.y, score: 0, events: 0, runs: new Set(), kinds: {} };
        spots.push(nearest);
      }
      const n = nearest.events;
      nearest.x = (nearest.x * n + ev.x) / (n + 1);
      nearest.y = (nearest.y * n + ev.y) / (n + 1);
      nearest.events += 1;
      nearest.score += ev.weight;
      nearest.runs.add(ev.runId);
      nearest.kinds[ev.kind] = (nearest.kinds[ev.kind] || 0) + 1;
    }
  }

  return spots
    .filter((s) => s.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .map((s) => ({
      type: 'circle',
      x: Math.round(s.x * 10) / 10,
      y: Math.round(s.y * 10) / 10,
      radius: (s.kinds.pose_lost || s.kinds['定位丢失']) ? Math.round(defaultAvoidRadiusPx * 1.45) : defaultAvoidRadiusPx,
      score: Math.round(s.score * 100) / 100,
      events: s.events,
      runs: s.runs.size,
      kinds: s.kinds,
      label: `历史高危区 (${s.events}次)`,
    }));
}

module.exports = {
  dist2d,
  pointInPolygon,
  pointToSegDist,
  createNoGoField,
  gridDetourAStar,
  optimizeRoute2Opt,
  optimizeRouteWithAvoidZones,
  clusterStuckHotspots,
};
