'use strict';

const { NODE_TYPES } = require('./nodes');

/**
 * Auto-layout a flow graph:
 * - Layered BFS from control.start over exec edges: x = depth * 320 + 80, y = row * 170 + 100
 * - Data-only nodes (execInput === false) placed to the left of their first consumer
 * - Unreachable exec nodes placed cleanly below
 */
function autoLayout(flow, { onlyMissing = false } = {}) {
  const nodes = Array.isArray(flow?.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow?.edges) ? flow.edges : [];
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const hasPos = (n) => onlyMissing && Number.isFinite(n.x) && Number.isFinite(n.y) && (n.x !== 0 || n.y !== 0);

  const isExecNode = (n) => {
    const m = NODE_TYPES[n.type];
    return m ? (m.execInput || m.type === 'control.start') : true;
  };

  // Build exec adjacency
  const execAdj = new Map();
  const dataConsumers = new Map();
  for (const e of edges) {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!s || !t) continue;
    const sm = NODE_TYPES[s.type];
    const isExecEdge = sm && sm.execOutputs.some((p) => p.id === e.sourceHandle);
    if (isExecEdge) {
      if (!execAdj.has(s.id)) execAdj.set(s.id, []);
      execAdj.get(s.id).push(t.id);
    } else {
      if (!dataConsumers.has(s.id)) dataConsumers.set(s.id, []);
      dataConsumers.get(s.id).push(t.id);
    }
  }

  const start = nodes.find((n) => n.type === 'control.start') || nodes[0] || null;
  const depthMap = new Map();
  const layers = new Map();

  if (start) {
    const queue = [start.id];
    depthMap.set(start.id, 0);
    while (queue.length) {
      const cur = queue.shift();
      const d = depthMap.get(cur);
      if (!layers.has(d)) layers.set(d, []);
      layers.get(d).push(cur);
      for (const nxt of execAdj.get(cur) || []) {
        if (!depthMap.has(nxt)) {
          depthMap.set(nxt, d + 1);
          queue.push(nxt);
        }
      }
    }
  }

  let maxY = 100;
  for (const [depth, ids] of layers.entries()) {
    ids.forEach((id, row) => {
      const n = byId.get(id);
      if (!n || hasPos(n)) return;
      n.x = depth * 320 + 80;
      n.y = row * 170 + 100;
      if (n.y > maxY) maxY = n.y;
    });
  }

  // Unreachable exec nodes
  let extraCol = 0;
  for (const n of nodes) {
    if (!isExecNode(n) || depthMap.has(n.id) || hasPos(n)) continue;
    n.x = extraCol * 320 + 80;
    n.y = maxY + 240;
    extraCol += 1;
  }

  // Data-only nodes placed left of their first consumer
  const consumerOffsets = new Map();
  for (const n of nodes) {
    if (isExecNode(n) || hasPos(n)) continue;
    const consumers = dataConsumers.get(n.id) || [];
    const firstConsumer = consumers.map((cid) => byId.get(cid)).find(Boolean);
    if (firstConsumer) {
      const count = consumerOffsets.get(firstConsumer.id) || 0;
      consumerOffsets.set(firstConsumer.id, count + 1);
      n.x = Math.round((firstConsumer.x || 320) - 260);
      n.y = Math.round((firstConsumer.y || 100) + count * 110);
    } else {
      n.x = 80;
      n.y = maxY + 420;
      maxY += 110;
    }
  }

  return flow;
}

module.exports = { autoLayout };
