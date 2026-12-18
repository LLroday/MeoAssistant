/**
 * Pure, deterministic, general-purpose Constellation Auto-Layout & Bubble Metrics
 * for the UI Routing Graph Neural Bubble View.
 *
 * Design principles (zero game/app-specific logic):
 *  1. Rooted weighted spanning tree + connected-sibling chord clustering (keeps triangles/sibling links adjacent).
 *  2. Proportional angular wedge allocation around the root (light branches stay compact, major hubs claim open hemispheres).
 *  3. Level-by-level LOCAL sub-hub radial fans centered on each sub-hub pointing away from its placed neighbors.
 *  4. Straight outward continuation for chains (A -> B -> C).
 *  5. Topology-preserving geometric beautification with anisotropic bubble+label clearance AND node-to-edge separation.
 *  6. Exact center-to-top-left coordinate conversion (so vertical/horizontal chains align pixel-accurately).
 */

export function computeBubbleMetrics(graph) {
  const screens = graph?.screens || {};
  const ids = Object.keys(screens);
  const adj = new Map(ids.map((id) => [id, new Set()]));
  const inCount = new Map(ids.map((id) => [id, 0]));
  const outCount = new Map(ids.map((id) => [id, 0]));

  for (const e of (graph?.edges || [])) {
    if (e.from === '*') {
      if (screens[e.to]) inCount.set(e.to, (inCount.get(e.to) || 0) + 1);
      continue;
    }
    if (!screens[e.from]) continue;
    if (e.to === '$back') {
      outCount.set(e.from, (outCount.get(e.from) || 0) + 1);
      const cands = Array.isArray(e.possible_targets) ? e.possible_targets : [];
      for (const c of cands) {
        if (screens[c] && c !== e.from) {
          adj.get(e.from).add(c);
          adj.get(c).add(e.from);
        }
      }
      continue;
    }
    if (screens[e.to] && e.from !== e.to) {
      adj.get(e.from).add(e.to);
      adj.get(e.to).add(e.from);
      outCount.set(e.from, (outCount.get(e.from) || 0) + 1);
      inCount.set(e.to, (inCount.get(e.to) || 0) + 1);
    }
  }

  let maxDeg = 0;
  for (const s of adj.values()) if (s.size > maxDeg) maxDeg = s.size;

  const metrics = {};
  for (const id of ids) {
    const sc = screens[id];
    const deg = adj.get(id)?.size || 0;
    let sphereSize = 86;
    let tier = 'mid';
    if (sc?.layer === 'base' || (deg >= 4 && deg >= maxDeg - 1)) {
      sphereSize = 110;
      tier = 'hub';
    } else if (sc?.layer === 'modal' || sc?.layer === 'transient' || deg <= 1) {
      sphereSize = 68;
      tier = 'leaf';
    }
    const nodeWidth = sphereSize + 40;
    metrics[id] = {
      degree: deg,
      inDegree: inCount.get(id) || 0,
      outDegree: outCount.get(id) || 0,
      neighbors: adj.get(id) || new Set(),
      sphereSize,
      nodeWidth,
      tier,
    };
  }
  return metrics;
}

function normAngle(a) {
  let r = a % (Math.PI * 2);
  if (r <= -Math.PI) r += Math.PI * 2;
  if (r > Math.PI) r -= Math.PI * 2;
  return r;
}

function angleDiff(fromA, toA) {
  return normAngle(toA - fromA);
}

function ccwPositiveDiff(fromA, toA) {
  let d = (toA - fromA) % (Math.PI * 2);
  if (d < 0) d += Math.PI * 2;
  return d;
}

function orientation2D(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

export function segmentsProperlyIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = orientation2D(ax, ay, bx, by, cx, cy);
  const o2 = orientation2D(ax, ay, bx, by, dx, dy);
  const o3 = orientation2D(cx, cy, dx, dy, ax, ay);
  const o4 = orientation2D(cx, cy, dx, dy, bx, by);
  const eps = 1e-6;
  return ((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps))
    && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps));
}

export function pointToSegmentInfo(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const len2 = abx * abx + aby * aby;
  if (len2 < 1e-6) {
    const dx = px - ax;
    const dy = py - ay;
    const dist = Math.hypot(dx, dy);
    return { dist, t: 0, nx: dist > 1e-6 ? dx / dist : 1, ny: dist > 1e-6 ? dy / dist : 0 };
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / len2));
  const cx = ax + abx * t;
  const cy = ay + aby * t;
  const dx = px - cx;
  const dy = py - cy;
  const dist = Math.hypot(dx, dy);
  if (dist > 1e-6) {
    return { dist, t, nx: dx / dist, ny: dy / dist };
  }
  const len = Math.sqrt(len2);
  return { dist: 0, t, nx: -aby / len, ny: abx / len };
}

export function countEdgeCrossings(centers, edges) {
  let count = 0;
  for (let i = 0; i < edges.length; i += 1) {
    const [a, b] = edges[i];
    const pa = centers.get(a);
    const pb = centers.get(b);
    if (!pa || !pb) continue;
    for (let j = i + 1; j < edges.length; j += 1) {
      const [c, d] = edges[j];
      if (a === c || a === d || b === c || b === d) continue;
      const pc = centers.get(c);
      const pd = centers.get(d);
      if (!pc || !pd) continue;
      if (segmentsProperlyIntersect(pa.x, pa.y, pb.x, pb.y, pc.x, pc.y, pd.x, pd.y)) {
        count += 1;
      }
    }
  }
  return count;
}

function buildVisualGraphData(graph, metrics) {
  const screens = graph?.screens || {};
  const ids = Object.keys(screens);
  const directPairs = new Set();
  const biPairs = new Set();
  for (const e of (graph?.edges || [])) {
    if (e.from === '*' || e.to === '$back' || !screens[e.from] || !screens[e.to] || e.from === e.to) continue;
    if (directPairs.has(`${e.to}|${e.from}`)) {
      biPairs.add(`${e.from}|${e.to}`);
      biPairs.add(`${e.to}|${e.from}`);
    }
    directPairs.add(`${e.from}|${e.to}`);
  }

  const edges = [];
  const seen = new Set();
  for (const a of ids) {
    for (const b of metrics[a].neighbors) {
      const k = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const isDirect = directPairs.has(`${a}|${b}`) || directPairs.has(`${b}|${a}`);
      edges.push([a, b, { isDirect, isBi: biPairs.has(`${a}|${b}`) }]);
    }
  }
  return { directPairs, biPairs, edges };
}

function clusterSiblingBlocks(kids, subDesc, metrics) {
  const kidSet = new Set(kids);
  const sibAdj = new Map(kids.map((k) => [k, new Set()]));
  for (let i = 0; i < kids.length; i += 1) {
    const a = kids[i];
    const descA = subDesc.get(a);
    for (let j = i + 1; j < kids.length; j += 1) {
      const b = kids[j];
      const descB = subDesc.get(b);
      let connected = false;
      for (const u of descA) {
        for (const nb of metrics[u].neighbors) {
          if (descB.has(nb)) {
            connected = true;
            break;
          }
        }
        if (connected) break;
      }
      if (connected) {
        sibAdj.get(a).add(b);
        sibAdj.get(b).add(a);
      }
    }
  }

  const visited = new Set();
  const blocks = [];
  for (const start of kids) {
    if (visited.has(start)) continue;
    const comp = [];
    const q = [start];
    visited.add(start);
    while (q.length > 0) {
      const cur = q.shift();
      comp.push(cur);
      for (const nb of sibAdj.get(cur)) {
        if (kidSet.has(nb) && !visited.has(nb)) {
          visited.add(nb);
          q.push(nb);
        }
      }
    }
    // Order nodes inside each connected sibling block into a contiguous path (keeps chord edges adjacent!)
    if (comp.length <= 1) {
      blocks.push(comp);
    } else {
      const ordered = [];
      const used = new Set();
      const endpoints = [...comp].sort((a, b) => (sibAdj.get(a).size - sibAdj.get(b).size) || a.localeCompare(b));
      let cur = endpoints[0];
      while (ordered.length < comp.length) {
        ordered.push(cur);
        used.add(cur);
        const nexts = [...sibAdj.get(cur)].filter((n) => !used.has(n)).sort((a, b) => (sibAdj.get(a).size - sibAdj.get(b).size) || a.localeCompare(b));
        if (nexts.length > 0) {
          cur = nexts[0];
        } else {
          const rem = endpoints.find((n) => !used.has(n));
          if (!rem) break;
          cur = rem;
        }
      }
      blocks.push(ordered);
    }
  }
  return { blocks, sibAdj };
}

function layoutConnectedComponent(compIds, screens, metrics, directPairs, compEdges) {
  const centers = new Map();
  if (compIds.length === 0) return centers;
  if (compIds.length === 1) {
    centers.set(compIds[0], { x: 0, y: 0 });
    return centers;
  }

  // 1. Pick component root: prefer 'base' layer, then highest degree + 2-hop reach
  const baseNodes = compIds.filter((id) => screens[id]?.layer === 'base');
  const rootPool = baseNodes.length > 0 ? baseNodes : compIds;
  const twoHopScore = (id) => {
    let s = 0;
    for (const nb of metrics[id].neighbors) s += metrics[nb].degree;
    return s;
  };
  const rootId = [...rootPool].sort((a, b) => (
    (metrics[b].degree - metrics[a].degree)
    || (twoHopScore(b) - twoHopScore(a))
    || a.localeCompare(b)
  ))[0];

  if (compIds.length === 2) {
    const other = compIds.find((id) => id !== rootId);
    const dist = (metrics[rootId].sphereSize + metrics[other].sphereSize) / 2 + 122;
    centers.set(rootId, { x: 0, y: 0 });
    centers.set(other, { x: dist, y: 0 });
    return centers;
  }

  // 2. Build rooted spanning tree via priority BFS
  const depthOf = new Map([[rootId, 0]]);
  const parentOf = new Map();
  const childrenOf = new Map(compIds.map((id) => [id, []]));
  const bfsOrder = [rootId];
  const q = [rootId];
  while (q.length > 0) {
    const cur = q.shift();
    const d = depthOf.get(cur);
    const nbs = [...metrics[cur].neighbors]
      .filter((nb) => !depthOf.has(nb))
      .sort((a, b) => {
        const da = (directPairs.has(`${cur}|${a}`) || directPairs.has(`${a}|${cur}`)) ? 1 : 0;
        const db = (directPairs.has(`${cur}|${b}`) || directPairs.has(`${b}|${cur}`)) ? 1 : 0;
        return (db - da) || (metrics[b].degree - metrics[a].degree) || a.localeCompare(b);
      });
    for (const nb of nbs) {
      if (depthOf.has(nb)) continue;
      depthOf.set(nb, d + 1);
      parentOf.set(nb, cur);
      childrenOf.get(cur).push(nb);
      bfsOrder.push(nb);
      q.push(nb);
    }
  }

  // 3. Bottom-up subtree metrics: weight, size, depth, descendants
  const weight = new Map();
  const subSize = new Map();
  const subDepth = new Map();
  const subDesc = new Map();
  for (let i = bfsOrder.length - 1; i >= 0; i -= 1) {
    const u = bfsOrder[i];
    const kids = childrenOf.get(u);
    const desc = new Set([u]);
    if (kids.length === 0) {
      weight.set(u, 1.0);
      subSize.set(u, 1);
      subDepth.set(u, 0);
      subDesc.set(u, desc);
    } else {
      let wSum = 0;
      let sz = 1;
      let md = 0;
      for (const c of kids) {
        wSum += weight.get(c);
        sz += subSize.get(c);
        md = Math.max(md, 1 + subDepth.get(c));
        for (const x of subDesc.get(c)) desc.add(x);
      }
      weight.set(u, Math.max(1.2, wSum * 0.86 + 0.36));
      subSize.set(u, sz);
      subDepth.set(u, md);
      subDesc.set(u, desc);
    }
  }

  // 4. Place Root & Ring-1 Children using weighted angular wedges
  centers.set(rootId, { x: 0, y: 0 });
  const rootKidsRaw = childrenOf.get(rootId);
  const { blocks: rootBlocks, sibAdj: rootSibAdj } = clusterSiblingBlocks(rootKidsRaw, subDesc, metrics);

  // Order blocks: lightest block first (will point straight UP at -90 deg), heavier blocks below
  rootBlocks.sort((ba, bb) => {
    const wa = ba.reduce((s, id) => s + weight.get(id), 0);
    const wb = bb.reduce((s, id) => s + weight.get(id), 0);
    return (wa - wb) || (ba.length - bb.length) || ba[0].localeCompare(bb[0]);
  });
  // Inside a 2-hub connected block (e.g. [hubA, hubB]), place deeper/more hierarchical branch clockwise (right side)
  const rootKids = [];
  for (const blk of rootBlocks) {
    if (blk.length === 2) {
      const [a, b] = blk;
      const scoreA = subDepth.get(a) * 10 - weight.get(a);
      const scoreB = subDepth.get(b) * 10 - weight.get(b);
      if (scoreB > scoreA) {
        rootKids.push(b, a);
        continue;
      }
    }
    rootKids.push(...blk);
  }
  childrenOf.set(rootId, rootKids);

  const ring1Angles = new Map();
  const wedgeOf = new Map();
  if (rootKids.length === 1) {
    const c = rootKids[0];
    const dist = (metrics[rootId].sphereSize + metrics[c].sphereSize) / 2 + 115;
    ring1Angles.set(c, 0);
    wedgeOf.set(c, Math.PI * 1.4);
    centers.set(c, { x: dist, y: 0 });
  } else if (rootKids.length > 1) {
    const k = rootKids.length;
    const minWedge = Math.min((Math.PI * 2) / (k * 1.55), 0.62);
    const totalRawW = rootKids.reduce((s, id) => s + weight.get(id), 0);
    const freeRad = Math.max(0, Math.PI * 2 - minWedge * k);
    const spans = rootKids.map((id) => minWedge + (weight.get(id) / Math.max(1e-6, totalRawW)) * freeRad);

    // Center child 0 precisely at 12 o'clock (-PI / 2)
    let cursor = -Math.PI / 2 - spans[0] / 2;
    const rawMids = [];
    const seams = [];
    for (let i = 0; i < k; i += 1) {
      const cid = rootKids[i];
      const sp = spans[i];
      const mid = cursor + sp / 2;
      rawMids.push(mid);
      seams.push(cursor);
      wedgeOf.set(cid, sp);
      cursor += sp;
    }

    // Gentle chord-attraction between adjacent connected ring-1 hubs (forms crisp central triangle)
    const finalAngles = [...rawMids];
    for (let i = 0; i < k; i += 1) {
      const a = rootKids[i];
      const b = rootKids[(i + 1) % k];
      if (!rootSibAdj.get(a)?.has(b)) continue;
      // Pull a slightly clockwise toward seam, b slightly counter-clockwise toward seam
      const pullA = Math.min(0.28, spans[i] * 0.14);
      const pullB = Math.min(0.28, spans[(i + 1) % k] * 0.14);
      finalAngles[i] += pullA;
      finalAngles[(i + 1) % k] -= pullB;
    }

    const rRoot = metrics[rootId].sphereSize / 2;
    const ring1Radii = rootKids.map((cid) => {
      const rC = metrics[cid].sphereSize / 2;
      const kc = childrenOf.get(cid).length;
      if (kc <= 1) return rRoot + rC + 106;
      return rRoot + rC + 114 + Math.min(48, kc * 9);
    });

    // Ensure adjacent ring-1 nodes have comfortable separation (especially hub-hub pairs)
    for (let pass = 0; pass < 3; pass += 1) {
      for (let i = 0; i < k; i += 1) {
        const j = (i + 1) % k;
        const a = rootKids[i];
        const b = rootKids[j];
        const ra = ring1Radii[i];
        const rb = ring1Radii[j];
        const ax = Math.cos(finalAngles[i]) * ra;
        const ay = Math.sin(finalAngles[i]) * ra;
        const bx = Math.cos(finalAngles[j]) * rb;
        const by = Math.sin(finalAngles[j]) * rb;
        const d = Math.hypot(bx - ax, by - ay);
        const bothHubs = childrenOf.get(a).length >= 2 && childrenOf.get(b).length >= 2;
        const req = (metrics[a].sphereSize + metrics[b].sphereSize) / 2 + (bothHubs ? 148 : 108);
        if (d < req && d > 1) {
          const boost = (req - d) * 0.55;
          ring1Radii[i] += boost;
          ring1Radii[j] += boost;
        }
      }
    }

    for (let i = 0; i < k; i += 1) {
      const cid = rootKids[i];
      const ang = finalAngles[i];
      const rad = ring1Radii[i];
      ring1Angles.set(cid, ang);
      centers.set(cid, {
        x: Math.cos(ang) * rad,
        y: Math.sin(ang) * rad,
      });
    }
  }

  // 5. Level-by-level Local Sub-Hub Radial Fans (depth = 1, 2, ...)
  const byDepth = new Map();
  for (const id of bfsOrder) {
    const d = depthOf.get(id);
    if (d === 0) continue;
    if (!byDepth.has(d)) byDepth.set(d, []);
    byDepth.get(d).push(id);
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);

  for (const d of depths) {
    const levelNodes = byDepth.get(d);
    for (const u of levelNodes) {
      const kidsRaw = childrenOf.get(u);
      if (!kidsRaw || kidsRaw.length === 0) continue;
      const pu = centers.get(u);
      const par = parentOf.get(u);
      const pPar = centers.get(par);
      const inAngle = Math.atan2(pu.y - pPar.y, pu.x - pPar.x);
      const rU = metrics[u].sphereSize / 2;

      // Collect all already-placed neighbors (parent + placed chord neighbors)
      const placedNbs = [...metrics[u].neighbors].filter((nb) => centers.has(nb));
      let sumX = 0;
      let sumY = 0;
      const nbAngles = [];
      for (const nb of placedNbs) {
        const pNb = centers.get(nb);
        const dx = pNb.x - pu.x;
        const dy = pNb.y - pu.y;
        const len = Math.hypot(dx, dy) || 1;
        const w = nb === par ? 1.0 : 0.78;
        sumX += (dx / len) * w;
        sumY += (dy / len) * w;
        nbAngles.push(Math.atan2(dy, dx));
      }

      // Open-space outward bisector: opposite weighted average of placed neighbors, bounded near inAngle
      let outAngle = inAngle;
      if (Math.hypot(sumX, sumY) > 0.12) {
        const away = Math.atan2(-sumY, -sumX);
        const delta = angleDiff(inAngle, away);
        const clamped = Math.max(-1.05, Math.min(1.05, delta));
        outAngle = inAngle + clamped;
      }

      // Single child: smooth straight outward ray continuation!
      if (kidsRaw.length === 1) {
        const c = kidsRaw[0];
        const rC = metrics[c].sphereSize / 2;
        const dist = rU + rC + 102;
        centers.set(c, {
          x: pu.x + Math.cos(outAngle) * dist,
          y: pu.y + Math.sin(outAngle) * dist,
        });
        wedgeOf.set(c, wedgeOf.get(u) || 0.8);
        continue;
      }

      // Compute exact free angular clearance on CCW (-) and CW (+) sides of outAngle
      let minGapCW = Math.PI;
      let minGapCCW = Math.PI;
      for (const na of nbAngles) {
        const cw = ccwPositiveDiff(outAngle, na);
        const ccw = ccwPositiveDiff(na, outAngle);
        if (cw > 1e-4 && cw < minGapCW) minGapCW = cw;
        if (ccw > 1e-4 && ccw < minGapCCW) minGapCCW = ccw;
      }
      const guardPad = 0.44; // ~25 deg clearance from existing neighbor spokes
      const maxCCW = Math.max(0.32, Math.min(Math.PI * 0.62, minGapCCW - guardPad));
      const maxCW = Math.max(0.32, Math.min(Math.PI * 0.62, minGapCW - guardPad));
      const availSpan = maxCCW + maxCW;

      // Order child blocks to eliminate sibling & cross-branch crossings, placing deeper branches on the wider open wing
      const { blocks } = clusterSiblingBlocks(kidsRaw, subDesc, metrics);
      const widerIsCCW = maxCCW >= maxCW;
      const blockScore = (blk) => {
        // Check attraction to placed non-parent neighbors (cross-branch chords)
        let pullSum = 0;
        let pullCnt = 0;
        let maxD = 0;
        for (const cid of blk) {
          maxD = Math.max(maxD, subDepth.get(cid));
          for (const desc of subDesc.get(cid)) {
            for (const nb of metrics[desc].neighbors) {
              if (nb !== u && centers.has(nb)) {
                const pNb = centers.get(nb);
                const angToNb = Math.atan2(pNb.y - pu.y, pNb.x - pu.x);
                pullSum += angleDiff(outAngle, angToNb);
                pullCnt += 1;
              }
            }
          }
        }
        if (pullCnt > 0) return pullSum / pullCnt;
        // Deeper subtrees lean toward the more open wing (away from sibling hubs)
        if (maxD > 0) return widerIsCCW ? -0.55 * maxD : 0.55 * maxD;
        // Connected leaf pairs (e.g., two tabs with an edge) lean cleanly to the open wing edge so perimeter arc is tidy
        if (blk.length > 1) return widerIsCCW ? -0.32 : 0.32;
        return 0;
      };
      blocks.sort((ba, bb) => {
        const sa = blockScore(ba);
        const sb = blockScore(bb);
        if (Math.abs(sa - sb) > 1e-4) return sa - sb;
        return ba[0].localeCompare(bb[0]);
      });
      const orderedKids = blocks.flat();
      childrenOf.set(u, orderedKids);

      const k = orderedKids.length;
      const idealSpan = Math.min(availSpan, Math.max(0.76, (k - 1) * 0.56));
      // Center fan symmetrically on outAngle, shifting smoothly only if bounded by one side
      let fanStart = outAngle - idealSpan / 2;
      let fanEnd = outAngle + idealSpan / 2;
      if (fanStart < outAngle - maxCCW) {
        fanStart = outAngle - maxCCW;
        fanEnd = Math.min(outAngle + maxCW, fanStart + idealSpan);
      } else if (fanEnd > outAngle + maxCW) {
        fanEnd = outAngle + maxCW;
        fanStart = Math.max(outAngle - maxCCW, fanEnd - idealSpan);
      }
      const actualSpan = Math.max(0.4, fanEnd - fanStart);

      // Weighted angular positions along the local fan
      const wList = orderedKids.map((cid) => Math.sqrt(weight.get(cid)));
      const childAngles = [];
      if (k === 2) {
        childAngles.push(fanStart, fanEnd);
      } else {
        const segWeights = [];
        let segSum = 0;
        for (let i = 0; i < k - 1; i += 1) {
          const sw = (wList[i] + wList[i + 1]) / 2;
          segWeights.push(sw);
          segSum += sw;
        }
        let acc = fanStart;
        childAngles.push(acc);
        for (let i = 0; i < k - 1; i += 1) {
          acc += (segWeights[i] / Math.max(1e-6, segSum)) * actualSpan;
          childAngles.push(acc);
        }
      }

      // Compute clean local fan radius guaranteeing adjacent bubbles + name pills never touch
      let maxChildR = 0;
      for (const cid of orderedKids) maxChildR = Math.max(maxChildR, metrics[cid].sphereSize / 2);
      let fanR = rU + maxChildR + 98;
      for (let i = 0; i < k - 1; i += 1) {
        const a = orderedKids[i];
        const b = orderedKids[i + 1];
        const dA = Math.max(0.2, Math.abs(childAngles[i + 1] - childAngles[i]));
        const reqChord = (metrics[a].nodeWidth + metrics[b].nodeWidth) * 0.46 + 20;
        const reqR = reqChord / (2 * Math.sin(dA / 2));
        if (reqR > fanR) fanR = reqR;
      }
      fanR = Math.min(280, fanR);

      for (let i = 0; i < k; i += 1) {
        const cid = orderedKids[i];
        const ang = childAngles[i];
        // Slight extra radial breathing room if child itself is a sub-hub
        const extraR = childrenOf.get(cid).length >= 2 ? 24 : 0;
        const rad = fanR + extraR;
        centers.set(cid, {
          x: pu.x + Math.cos(ang) * rad,
          y: pu.y + Math.sin(ang) * rad,
        });
        wedgeOf.set(cid, actualSpan / k);
      }
    }
  }

  // 6. Local Crossing-Eliminating Swaps (only swaps leaf/equal-depth siblings if it strictly cuts crossings)
  let baseCrossings = countEdgeCrossings(centers, compEdges);
  if (baseCrossings > 0) {
    for (const u of bfsOrder) {
      const kids = childrenOf.get(u);
      if (!kids || kids.length < 2) continue;
      // Only swap leaf children safely (non-leaf subtrees would need rigid transforms)
      const leafIdxs = kids.map((cid, idx) => (childrenOf.get(cid).length === 0 ? idx : -1)).filter((i) => i >= 0);
      for (let a = 0; a < leafIdxs.length && baseCrossings > 0; a += 1) {
        for (let b = a + 1; b < leafIdxs.length && baseCrossings > 0; b += 1) {
          const idA = kids[leafIdxs[a]];
          const idB = kids[leafIdxs[b]];
          const posA = centers.get(idA);
          const posB = centers.get(idB);
          centers.set(idA, posB);
          centers.set(idB, posA);
          const nextC = countEdgeCrossings(centers, compEdges);
          if (nextC < baseCrossings) {
            baseCrossings = nextC;
          } else {
            centers.set(idA, posA);
            centers.set(idB, posB);
          }
        }
      }
    }
  }

  // 7. Gentle Topology-Preserving Beautifier:
  //    - Anisotropic bubble+label anti-overlap
  //    - Node-to-edge clearance push (eliminates lines passing behind unrelated bubbles!)
  //    - Strict crossing guard (never accepts a step that introduces crossings!)
  const refineIters = 44;
  for (let iter = 0; iter < refineIters; iter += 1) {
    const cool = 1 - (iter / refineIters) * 0.65;
    const disp = new Map(compIds.map((id) => [id, { x: 0, y: 0 }]));
    let anyForce = false;

    // 7a. Anisotropic bubble + bottom-pill clearance
    for (let i = 0; i < compIds.length; i += 1) {
      const a = compIds[i];
      const pa = centers.get(a);
      const wa = Math.max(metrics[a].nodeWidth, 134);
      const ha = metrics[a].sphereSize + 36;
      for (let j = i + 1; j < compIds.length; j += 1) {
        const b = compIds[j];
        const pb = centers.get(b);
        const wb = Math.max(metrics[b].nodeWidth, 134);
        const hb = metrics[b].sphereSize + 36;
        let dx = pa.x - pb.x;
        let dy = pa.y - pb.y;
        const minDx = (wa + wb) / 2 + 16;
        const minDy = (ha + hb) / 2 + 20;
        const normX = dx / minDx;
        const normY = dy / minDy;
        const ellDist = Math.hypot(normX, normY);
        if (ellDist < 1.0) {
          anyForce = true;
          if (ellDist < 1e-4) {
            dx = Math.cos(i * 1.9 + j);
            dy = Math.sin(i * 1.9 + j);
          }
          const len = Math.hypot(dx, dy) || 1;
          const overlap = (1.0 - ellDist) * Math.min(minDx, minDy) * 0.55;
          const px = (dx / len) * overlap;
          const py = (dy / len) * overlap;
          disp.get(a).x += px;
          disp.get(a).y += py;
          disp.get(b).x -= px;
          disp.get(b).y -= py;
        }
      }
    }

    // 7b. Node-to-edge clearance push (no line slicing through unrelated bubbles!)
    for (const [u, v] of compEdges) {
      const pu = centers.get(u);
      const pv = centers.get(v);
      if (!pu || !pv) continue;
      for (const w of compIds) {
        if (w === u || w === v) continue;
        const pw = centers.get(w);
        const info = pointToSegmentInfo(pw.x, pw.y, pu.x, pu.y, pv.x, pv.y);
        // Ignore near endpoints (handled by node-node clearance)
        if (info.t <= 0.06 || info.t >= 0.94) continue;
        const minClear = metrics[w].sphereSize / 2 + 44;
        if (info.dist < minClear) {
          anyForce = true;
          const push = (minClear - info.dist) * 0.62;
          disp.get(w).x += info.nx * push;
          disp.get(w).y += info.ny * push;
          if (u !== rootId) {
            disp.get(u).x -= info.nx * push * 0.15;
            disp.get(u).y -= info.ny * push * 0.15;
          }
          if (v !== rootId) {
            disp.get(v).x -= info.nx * push * 0.15;
            disp.get(v).y -= info.ny * push * 0.15;
          }
        }
      }
    }

    if (!anyForce) break;

    // Anchor root softly so constellation stays balanced
    disp.get(rootId).x *= 0.2;
    disp.get(rootId).y *= 0.2;

    const prevCenters = new Map([...centers.entries()].map(([id, p]) => [id, { x: p.x, y: p.y }]));
    const cap = 18 * cool;
    for (const id of compIds) {
      const d = disp.get(id);
      const mag = Math.hypot(d.x, d.y);
      if (mag < 0.05) continue;
      const scale = mag > cap ? cap / mag : 1;
      centers.get(id).x += d.x * scale;
      centers.get(id).y += d.y * scale;
    }

    // Strictly reject refinement step if it worsens crossings
    const afterCrossings = countEdgeCrossings(centers, compEdges);
    if (afterCrossings > baseCrossings) {
      for (const [id, p] of prevCenters.entries()) centers.set(id, p);
      break;
    }
    baseCrossings = afterCrossings;
  }

  return centers;
}

/**
 * Deterministic hierarchical constellation layout for the Neural Bubble View.
 * Returns `{ [screenId]: { x, y } }` in exact React Flow top-left node coordinates.
 */
export function computeNeuralRadialLayout(graph) {
  const screens = graph?.screens || {};
  const ids = Object.keys(screens);
  if (ids.length === 0) return {};

  const metrics = computeBubbleMetrics(graph);
  const { directPairs, edges } = buildVisualGraphData(graph, metrics);

  // Partition into connected components
  const visited = new Set();
  const components = [];
  for (const id of ids) {
    if (visited.has(id)) continue;
    const comp = [];
    const q = [id];
    visited.add(id);
    while (q.length > 0) {
      const cur = q.shift();
      comp.push(cur);
      for (const nb of metrics[cur].neighbors) {
        if (!visited.has(nb)) {
          visited.add(nb);
          q.push(nb);
        }
      }
    }
    components.push(comp);
  }

  // Sort components: base-containing component first, then largest component first
  components.sort((a, b) => {
    const aBase = a.some((id) => screens[id]?.layer === 'base') ? 1 : 0;
    const bBase = b.some((id) => screens[id]?.layer === 'base') ? 1 : 0;
    return (bBase - aBase) || (b.length - a.length) || a[0].localeCompare(b[0]);
  });

  // Layout each component independently, then pack cleanly without overlap
  const allTopLeft = new Map();
  let cursorX = 0;
  let maxMainBottom = 0;
  const isolatedSingles = [];

  for (let ci = 0; ci < components.length; ci += 1) {
    const comp = components[ci];
    if (comp.length === 1 && components.length > 1) {
      isolatedSingles.push(comp[0]);
      continue;
    }
    const compSet = new Set(comp);
    const compEdges = edges.filter(([a, b]) => compSet.has(a) && compSet.has(b));
    const centers = layoutConnectedComponent(comp, screens, metrics, directPairs, compEdges);

    // Convert true bubble centers -> React Flow top-left coordinates
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const localTL = new Map();
    for (const id of comp) {
      const c = centers.get(id) || { x: 0, y: 0 };
      const w = metrics[id].nodeWidth;
      const s = metrics[id].sphereSize;
      const tlX = c.x - w / 2;
      const tlY = c.y - s / 2;
      localTL.set(id, { x: tlX, y: tlY });
      if (tlX < minX) minX = tlX;
      if (tlX + w > maxX) maxX = tlX + w;
      if (tlY < minY) minY = tlY;
      if (tlY + s + 34 > maxY) maxY = tlY + s + 34;
    }

    const shiftX = cursorX - minX;
    const shiftY = -minY;
    for (const [id, p] of localTL.entries()) {
      allTopLeft.set(id, { x: p.x + shiftX, y: p.y + shiftY });
    }
    const compW = maxX - minX;
    const compH = maxY - minY;
    cursorX += compW + 130;
    if (compH > maxMainBottom) maxMainBottom = compH;
  }

  // Pack isolated single nodes in a tidy horizontal shelf below the main graph
  if (isolatedSingles.length > 0) {
    isolatedSingles.sort();
    const shelfY = maxMainBottom > 0 ? maxMainBottom + 90 : 0;
    let sx = 0;
    for (const id of isolatedSingles) {
      allTopLeft.set(id, { x: sx, y: shelfY });
      sx += metrics[id].nodeWidth + 56;
    }
  }

  // Normalize global origin to (120, 120)
  let gMinX = Infinity;
  let gMinY = Infinity;
  for (const p of allTopLeft.values()) {
    if (p.x < gMinX) gMinX = p.x;
    if (p.y < gMinY) gMinY = p.y;
  }
  const out = {};
  for (const id of ids) {
    const p = allTopLeft.get(id) || { x: 0, y: 0 };
    out[id] = {
      x: Math.round(p.x - gMinX + 120),
      y: Math.round(p.y - gMinY + 120),
    };
  }
  return out;
}

/**
 * Evaluate objective geometric quality of any layout on a graph (used in tests & benchmarks).
 */
export function analyzeLayoutQuality(graph, positions) {
  const screens = graph?.screens || {};
  const ids = Object.keys(screens);
  const metrics = computeBubbleMetrics(graph);
  const { edges } = buildVisualGraphData(graph, metrics);

  const centers = new Map();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const id of ids) {
    const p = positions[id] || { x: 0, y: 0 };
    const m = metrics[id];
    const cx = p.x + m.nodeWidth / 2;
    const cy = p.y + m.sphereSize / 2;
    centers.set(id, { x: cx, y: cy });
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x + m.nodeWidth);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y + m.sphereSize + 30);
  }

  const crossings = countEdgeCrossings(centers, edges);
  let nodeEdgeCollisions = 0;
  for (const [u, v] of edges) {
    const pu = centers.get(u);
    const pv = centers.get(v);
    if (!pu || !pv) continue;
    for (const w of ids) {
      if (w === u || w === v) continue;
      const pw = centers.get(w);
      const info = pointToSegmentInfo(pw.x, pw.y, pu.x, pu.y, pv.x, pv.y);
      if (info.t > 0.05 && info.t < 0.95 && info.dist < metrics[w].sphereSize / 2 + 18) {
        nodeEdgeCollisions += 1;
      }
    }
  }

  let bubbleOverlaps = 0;
  for (let i = 0; i < ids.length; i += 1) {
    const a = ids[i];
    const pa = centers.get(a);
    for (let j = i + 1; j < ids.length; j += 1) {
      const b = ids[j];
      const pb = centers.get(b);
      const dist = Math.hypot(pa.x - pb.x, pa.y - pb.y);
      if (dist < (metrics[a].sphereSize + metrics[b].sphereSize) / 2 + 12) {
        bubbleOverlaps += 1;
      }
    }
  }

  const width = Math.max(1, Math.round(maxX - minX));
  const height = Math.max(1, Math.round(maxY - minY));
  return {
    crossings,
    nodeEdgeCollisions,
    bubbleOverlaps,
    width,
    height,
    aspectRatio: Number((Math.max(width, height) / Math.min(width, height)).toFixed(2)),
  };
}
