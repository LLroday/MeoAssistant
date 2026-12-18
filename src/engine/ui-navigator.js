'use strict';

/**
 * GAP-99 + GAP-108: Universal Directed-Graph UI Navigator & Cutscene Settle Waiter (`meo.ui.navigateTo`)
 *
 * Strictly domain-agnostic multi-screen menu navigation kernel (zero game/application specifics).
 * Supports both:
 *   1) Code-declared `screens` directed graphs, and
 *   2) Project-level declarative UI Routing Graphs (`options.graph` compiled via `ui-graph-runtime.js`).
 *
 * Capabilities:
 *   - Weighted shortest-path routing (Dijkstra; degrades identically to BFS when all edge costs === 1),
 *   - Dynamic stack-back (`to: "$back"`) with runtime `historyStack` tracking + auto-derived parent
 *     candidates when starting mid-flow + observe-then-replan (`diverted`) + ping-pong loop guard,
 *   - Global shortcut edges (`globalTransitions` / `screens['*']`) usable from any non-modal/non-transient screen,
 *   - Strict layered classification order (`modal` > `transient` > `subscreen`/`screen` > `base`),
 *   - Shared single-frame lazy cache (`createTickFrame`) per tick,
 *   - Cutscene/loading settle wait without consuming retries, swallowed-click auto retry, and Fail-Loud unknown guard.
 */

const { isStopError, sdkSleep } = require('./primitives');
const { createTickFrame } = require('./ui-state-machine');

const PSEUDO_UNKNOWN = 'unknown';
const PSEUDO_LOADING = 'loading';
const DYNAMIC_BACK = '$back';
const GLOBAL_FROM = '*';

const LAYER_PRIORITY = Object.freeze({
  modal: 400,
  transient: 300,
  subscreen: 200,
  screen: 200,
  base: 100,
});

function layerRank(layer) {
  const k = String(layer || 'screen').trim().toLowerCase();
  return LAYER_PRIORITY[k] ?? 200;
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function positiveCost(value, fallback = 1) {
  const n = Number(value);
  return (Number.isFinite(n) && n > 0) ? n : fallback;
}

function normalizeTargets(target) {
  const missing = target === undefined || target === null
    || (typeof target === 'string' && !target.trim())
    || (Array.isArray(target) && target.length === 0);
  if (missing) {
    throw new Error('meo.ui.navigateTo 需要 target：目标界面 id（字符串）或目标界面 id 数组（支持多个合法目标态）');
  }
  const list = Array.isArray(target) ? target : [target];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('meo.ui.navigateTo 的 target 必须是界面 id 字符串，或非空字符串数组（支持多个合法目标态）');
    }
    const id = raw.trim();
    if (!out.includes(id)) out.push(id);
  }
  if (out.length === 0) {
    throw new Error('meo.ui.navigateTo 需要 target：目标界面 id（字符串）或目标界面 id 数组');
  }
  return out;
}

function normalizeTransitionSpec(raw, screenId, nextId) {
  if (typeof raw === 'function') {
    return {
      run: raw,
      cost: 1,
      kind: nextId === DYNAMIC_BACK ? 'back' : 'transition',
      edgeId: `${screenId}->${nextId}`,
      possibleTargets: null,
      excludeFrom: null,
      availability: 'always',
      settleSec: 0,
    };
  }
  if (raw && typeof raw === 'object' && typeof raw.run === 'function') {
    const possibleTargets = Array.isArray(raw.possibleTargets)
      ? raw.possibleTargets.map((s) => String(s || '').trim()).filter(Boolean)
      : null;
    const excludeFrom = Array.isArray(raw.excludeFrom)
      ? raw.excludeFrom.map((s) => String(s || '').trim()).filter(Boolean)
      : null;
    return {
      run: raw.run,
      cost: positiveCost(raw.cost, nextId === DYNAMIC_BACK ? 1.2 : 1),
      unknownBackCost: positiveCost(raw.unknownBackCost, 2.5),
      kind: raw.kind || (nextId === DYNAMIC_BACK ? 'back' : 'transition'),
      edgeId: String(raw.edgeId || raw.id || `${screenId}->${nextId}`),
      possibleTargets,
      excludeFrom,
      availability: raw.availability === 'contextual' ? 'contextual' : 'always',
      settleSec: Math.max(0, finiteOr(raw.settleSec ?? raw.settle_sec, 0)),
    };
  }
  throw new Error(`meo.ui.navigateTo 的 screens.${screenId}.transitions["${nextId}"] 必须是 async (ctx) => void 函数或 { run, cost? } 对象（收到 ${typeof raw}）`);
}

/**
 * Normalize the declarative `back` escape hatch.
 * Accepts `async (ctx) => void` (needs `screen.backTo` to be a graph edge) or `{ to, run, cost?, possibleTargets? }`.
 */
function normalizeBack(screen, id) {
  const back = screen ? screen.back : null;
  if (!back) return null;
  const declaredTo = typeof screen.backTo === 'string' ? screen.backTo.trim() : '';
  if (typeof back === 'function') {
    return {
      to: declaredTo || null,
      run: back,
      screenId: id,
      cost: declaredTo === DYNAMIC_BACK ? 1.2 : 1,
      unknownBackCost: 2.5,
      edgeId: `${id}:back`,
      possibleTargets: null,
    };
  }
  if (typeof back === 'object') {
    if (typeof back.run !== 'function') {
      throw new Error(`meo.ui.navigateTo 的 screens.${id}.back 是对象时必须含 run 回调：{ to?, run: async (ctx) => void }`);
    }
    const to = typeof back.to === 'string' && back.to.trim() ? back.to.trim() : (declaredTo || null);
    const possibleTargets = Array.isArray(back.possibleTargets)
      ? back.possibleTargets.map((s) => String(s || '').trim()).filter(Boolean)
      : null;
    return {
      to,
      run: back.run,
      screenId: id,
      cost: positiveCost(back.cost, to === DYNAMIC_BACK ? 1.2 : 1),
      unknownBackCost: positiveCost(back.unknownBackCost, 2.5),
      edgeId: String(back.edgeId || back.id || `${id}:back`),
      possibleTargets,
    };
  }
  throw new Error(`meo.ui.navigateTo 的 screens.${id}.back 非法：必须是 async (ctx) => void 函数，或 { to, run } 对象`);
}

/**
 * Fail-Loud validation of the screen graph declaration.
 */
function normalizeScreens(screensIn, hasDetectCurrent, globalTransitionsIn = null) {
  if (!screensIn || typeof screensIn !== 'object' || Array.isArray(screensIn)) {
    throw new Error('meo.ui.navigateTo 需要 screens 对象映射：{ [screenId]: { detect(ctx), transitions?, back?, backTo?, settleSec?, layer? } }');
  }
  const rawIds = Object.keys(screensIn);
  const globalFromWildcard = screensIn[GLOBAL_FROM]?.transitions || null;
  const ids = rawIds.filter((k) => k !== GLOBAL_FROM);
  if (ids.length === 0) {
    throw new Error('meo.ui.navigateTo 的 screens 不能为空，至少声明 1 个界面状态');
  }
  const out = {};
  for (const id of ids) {
    const screen = screensIn[id];
    if (!screen || typeof screen !== 'object') {
      throw new Error(`meo.ui.navigateTo 的 screens.${id} 必须是对象（含 detect 回调与 transitions 映射）`);
    }
    if (screen.detect !== undefined && typeof screen.detect !== 'function') {
      throw new Error(`meo.ui.navigateTo 的 screens.${id}.detect 必须是函数 (ctx) => boolean | string`);
    }
    if (!hasDetectCurrent && typeof screen.detect !== 'function') {
      throw new Error(`meo.ui.navigateTo 的 screens.${id} 缺少 detect(ctx) 回调，且未提供顶层统一单帧分类器 detectCurrent(ctx)`);
    }
    const transitions = {};
    if (screen.transitions !== undefined) {
      if (!screen.transitions || typeof screen.transitions !== 'object' || Array.isArray(screen.transitions)) {
        throw new Error(`meo.ui.navigateTo 的 screens.${id}.transitions 必须是对象映射 { [nextScreenId]: async (ctx) => void }`);
      }
      for (const nextId of Object.keys(screen.transitions)) {
        transitions[nextId] = normalizeTransitionSpec(screen.transitions[nextId], id, nextId);
      }
    }
    const settleSec = finiteOr(screen.settleSec, 0);
    const layer = String(screen.layer || 'screen').trim().toLowerCase();
    const dismiss = typeof screen.dismiss === 'function'
      ? screen.dismiss
      : (screen.dismiss && typeof screen.dismiss.run === 'function' ? screen.dismiss.run : null);
    out[id] = {
      detect: typeof screen.detect === 'function' ? screen.detect : null,
      transitions,
      back: screen.back,
      backTo: screen.backTo,
      settleSec: settleSec > 0 ? settleSec : 0,
      layer: Object.prototype.hasOwnProperty.call(LAYER_PRIORITY, layer) ? layer : 'screen',
      dismiss,
    };
  }

  // Normalize global transitions (from options.globalTransitions and/or screens['*'].transitions)
  const globalTransitions = {};
  const mergedGlobals = [globalFromWildcard, globalTransitionsIn];
  for (const src of mergedGlobals) {
    if (!src || typeof src !== 'object' || Array.isArray(src)) continue;
    for (const nextId of Object.keys(src)) {
      const spec = normalizeTransitionSpec(src[nextId], GLOBAL_FROM, nextId);
      spec.kind = 'global';
      if (typeof src[nextId] === 'function') spec.cost = 0.85;
      globalTransitions[nextId] = spec;
    }
  }

  // Dangling edge detection (Fail-Loud: a typo would otherwise silently break routing)
  const known = new Set(Object.keys(out));
  for (const id of Object.keys(out)) {
    for (const nextId of Object.keys(out[id].transitions)) {
      if (nextId === DYNAMIC_BACK) {
        const pt = out[id].transitions[nextId].possibleTargets;
        if (Array.isArray(pt)) {
          for (const cand of pt) {
            if (!known.has(cand)) {
              throw new Error(`meo.ui.navigateTo 的 screens.${id}.transitions["$back"].possibleTargets 包含未声明界面「${cand}」`);
            }
          }
        }
        continue;
      }
      if (!known.has(nextId)) {
        throw new Error(`meo.ui.navigateTo 的 screens.${id}.transitions 指向了未声明的界面「${nextId}」（已声明：${[...known].join(' / ')}）`);
      }
    }
    const back = normalizeBack(out[id], id);
    if (back && back.to && back.to !== DYNAMIC_BACK && !known.has(back.to)) {
      throw new Error(`meo.ui.navigateTo 的 screens.${id} 的 back 目标「${back.to}」未在 screens 中声明（已声明：${[...known].join(' / ')}）`);
    }
    if (back && Array.isArray(back.possibleTargets)) {
      for (const cand of back.possibleTargets) {
        if (!known.has(cand)) {
          throw new Error(`meo.ui.navigateTo 的 screens.${id}.back.possibleTargets 包含未声明界面「${cand}」`);
        }
      }
    }
  }
  for (const nextId of Object.keys(globalTransitions)) {
    if (!known.has(nextId)) {
      throw new Error(`meo.ui.navigateTo 的 globalTransitions 指向了未声明的界面「${nextId}」（已声明：${[...known].join(' / ')}）`);
    }
  }

  // Sort screen ids by strict layer priority (stable within same layer) for per-screen detect order
  const orderedIds = Object.keys(out)
    .map((id, idx) => ({ id, idx, rank: layerRank(out[id].layer) }))
    .sort((a, b) => (b.rank - a.rank) || (a.idx - b.idx))
    .map((x) => x.id);

  return { screens: out, ids: orderedIds, globalTransitions };
}

/**
 * Derive all known parent screens that have a direct deterministic transition into `screenId`.
 * Used automatically when a `$back` edge doesn't explicitly list `possibleTargets`.
 */
function deriveIncomingParents(screens, screenId) {
  const parents = [];
  if (!screens || typeof screens !== 'object') return parents;
  for (const pid of Object.keys(screens)) {
    if (pid === screenId || pid === GLOBAL_FROM) continue;
    const sc = screens[pid];
    if (!sc || typeof sc !== 'object') continue;
    const tr = sc.transitions;
    if (tr && typeof tr === 'object' && Object.prototype.hasOwnProperty.call(tr, screenId)) {
      parents.push(pid);
    }
  }
  return parents;
}

/**
 * Directed outgoing edges of one screen:
 *   - deterministic transitions,
 *   - explicit `back` (fixed target or dynamic `$back` resolved via `historyStack` / `possibleTargets` / incoming parents),
 *   - global shortcut transitions (when screen is not `modal` or `transient`).
 */
function outgoingEdges(screens, id, routingCtx = null) {
  const screen = screens ? screens[id] : null;
  if (!screen || typeof screen !== 'object') return [];
  const edges = [];
  const includeContextual = Boolean(routingCtx?.includeContextual);
  const historyStack = Array.isArray(routingCtx?.historyStack) ? routingCtx.historyStack : [];
  const globalTransitions = routingCtx?.globalTransitions || null;

  // Determine known stack parent if `id` is on top of historyStack
  let stackPrev = null;
  if (historyStack.length >= 2 && historyStack[historyStack.length - 1] === id) {
    const prev = historyStack[historyStack.length - 2];
    if (prev && prev !== id && Object.prototype.hasOwnProperty.call(screens, prev)) {
      stackPrev = prev;
    }
  }

  const pushDynamicBackEdges = (spec) => {
    const declaredCands = Array.isArray(spec.possibleTargets) && spec.possibleTargets.length > 0
      ? spec.possibleTargets.filter((t) => t !== id && Object.prototype.hasOwnProperty.call(screens, t))
      : deriveIncomingParents(screens, id);

    // If runtime historyStack tells us where we came from, prioritize that exact parent first!
    if (stackPrev && (declaredCands.length === 0 || declaredCands.includes(stackPrev))) {
      edges.push({
        to: stackPrev,
        run: spec.run,
        cost: positiveCost(spec.cost, 1.2),
        kind: 'back',
        dynamicBack: true,
        stackResolved: true,
        edgeId: spec.edgeId || `${id}:$back`,
      });
      return;
    }

    // Unknown entry stack: expand every candidate parent with higher uncertainty cost so
    // deterministic edges / global shortcuts are preferred when available, and observe-then-replan handles arrival!
    const unkCost = positiveCost(spec.unknownBackCost, 2.5);
    for (const cand of declaredCands) {
      if (!edges.some((e) => e.to === cand && !e.dynamicBack)) {
        edges.push({
          to: cand,
          run: spec.run,
          cost: unkCost,
          kind: 'back',
          dynamicBack: true,
          stackResolved: false,
          edgeId: spec.edgeId || `${id}:$back`,
        });
      }
    }
  };

  const transitions = screen.transitions;
  if (transitions && typeof transitions === 'object') {
    for (const to of Object.keys(transitions)) {
      const raw = transitions[to];
      if (!raw) continue;
      const spec = typeof raw === 'function'
        ? { run: raw, cost: 1, kind: to === DYNAMIC_BACK ? 'back' : 'transition', edgeId: `${id}->${to}`, availability: 'always' }
        : raw;
      if (typeof spec.run !== 'function') continue;
      if (spec.availability === 'contextual' && !includeContextual) continue;
      if (to === DYNAMIC_BACK) {
        pushDynamicBackEdges(spec);
      } else {
        edges.push({
          to,
          run: spec.run,
          cost: positiveCost(spec.cost, 1),
          kind: spec.kind || 'transition',
          dynamicBack: false,
          edgeId: spec.edgeId || `${id}->${to}`,
        });
      }
    }
  }

  const back = screen.back;
  if (typeof back === 'function') {
    const to = typeof screen.backTo === 'string' ? screen.backTo.trim() : '';
    if (to === DYNAMIC_BACK) {
      pushDynamicBackEdges({ run: back, cost: 1.2, unknownBackCost: 2.5, edgeId: `${id}:back`, possibleTargets: null });
    } else if (to && !edges.some((e) => e.to === to)) {
      edges.push({ to, run: back, cost: 1, kind: 'back', dynamicBack: false, edgeId: `${id}:back` });
    }
  } else if (back && typeof back === 'object' && typeof back.run === 'function') {
    const to = typeof back.to === 'string' && back.to.trim()
      ? back.to.trim()
      : (typeof screen.backTo === 'string' ? screen.backTo.trim() : '');
    if (to === DYNAMIC_BACK) {
      pushDynamicBackEdges({
        run: back.run,
        cost: positiveCost(back.cost, 1.2),
        unknownBackCost: positiveCost(back.unknownBackCost, 2.5),
        edgeId: String(back.edgeId || back.id || `${id}:back`),
        possibleTargets: Array.isArray(back.possibleTargets) ? back.possibleTargets : null,
      });
    } else if (to && !edges.some((e) => e.to === to)) {
      edges.push({
        to,
        run: back.run,
        cost: positiveCost(back.cost, 1),
        kind: 'back',
        dynamicBack: false,
        edgeId: String(back.edgeId || back.id || `${id}:back`),
      });
    }
  }

  // Global shortcut edges apply on normal screens & base screens (never inside blocking modals or loading screens)
  const layer = String(screen.layer || 'screen').toLowerCase();
  if (globalTransitions && typeof globalTransitions === 'object' && layer !== 'modal' && layer !== 'transient') {
    for (const to of Object.keys(globalTransitions)) {
      if (to === id || !Object.prototype.hasOwnProperty.call(screens, to)) continue;
      const spec = globalTransitions[to];
      if (!spec || typeof spec.run !== 'function') continue;
      if (spec.availability === 'contextual' && !includeContextual) continue;
      if (Array.isArray(spec.excludeFrom) && spec.excludeFrom.includes(id)) continue;
      edges.push({
        to,
        run: spec.run,
        cost: positiveCost(spec.cost, 0.85),
        kind: 'global',
        dynamicBack: false,
        edgeId: spec.edgeId || `*->${to}`,
      });
    }
  }

  return edges;
}

/**
 * Weighted shortest path (Dijkstra) over the declared screen graph.
 * When all edge weights equal 1, returns the exact same BFS shortest-hop path.
 *
 * @param {object} screens `{ [screenId]: { transitions?, back?, backTo?, layer? } }`
 * @param {string} from current screen id
 * @param {string|string[]} targets one or more acceptable destination screen ids
 * @param {object} [opts] `{ historyStack?, globalTransitions?, blockedEdges?, includeContextual? }`
 * @returns {string[]|null} `[from, ..., target]` or `null` when unreachable
 */
function findScreenPath(screens, from, targets, opts = null) {
  if (!screens || typeof screens !== 'object') return null;
  if (typeof from !== 'string' || !from.trim()) return null;
  const start = from.trim();
  const goal = new Set((Array.isArray(targets) ? targets : [targets])
    .filter((t) => typeof t === 'string' && t.trim())
    .map((t) => t.trim()));
  if (goal.size === 0) return null;
  if (!Object.prototype.hasOwnProperty.call(screens, start)) return null;
  if (goal.has(start)) return [start];

  const blockedEdges = opts?.blockedEdges instanceof Set ? opts.blockedEdges : null;
  const routingCtx = {
    historyStack: Array.isArray(opts?.historyStack) ? opts.historyStack : [],
    globalTransitions: opts?.globalTransitions || (screens[GLOBAL_FROM]?.transitions || null),
    includeContextual: Boolean(opts?.includeContextual),
  };

  // Standard Dijkstra with tie-breaking by fewer hops then insertion order
  const dist = new Map([[start, 0]]);
  const hops = new Map([[start, 0]]);
  const prev = new Map();
  const visited = new Set();
  const pq = [{ node: start, cost: 0, hop: 0, seq: 0 }];
  let seq = 1;

  while (pq.length > 0) {
    pq.sort((a, b) => (a.cost - b.cost) || (a.hop - b.hop) || (a.seq - b.seq));
    const cur = pq.shift();
    if (visited.has(cur.node)) continue;
    visited.add(cur.node);

    if (goal.has(cur.node)) {
      const path = [];
      let p = cur.node;
      while (p !== undefined) {
        path.push(p);
        p = prev.get(p);
      }
      path.reverse();
      return path;
    }

    const edges = outgoingEdges(screens, cur.node, routingCtx);
    for (const edge of edges) {
      const next = edge.to;
      if (visited.has(next)) continue;
      if (!Object.prototype.hasOwnProperty.call(screens, next)) continue;
      if (blockedEdges && (blockedEdges.has(`${cur.node}->${next}:${edge.edgeId}`) || blockedEdges.has(`${cur.node}|${edge.edgeId}`))) {
        continue;
      }
      const nextCost = cur.cost + positiveCost(edge.cost, 1);
      const nextHop = cur.hop + 1;
      const bestCost = dist.get(next);
      const bestHop = hops.get(next) ?? Infinity;
      if (bestCost === undefined || nextCost < bestCost - 1e-9 || (Math.abs(nextCost - bestCost) <= 1e-9 && nextHop < bestHop)) {
        dist.set(next, nextCost);
        hops.set(next, nextHop);
        prev.set(next, cur.node);
        pq.push({ node: next, cost: nextCost, hop: nextHop, seq: seq++ });
      }
    }
  }
  return null;
}

function updateHistoryStack(stack, nextScreen, wasBack) {
  if (!nextScreen || nextScreen === PSEUDO_UNKNOWN || nextScreen === PSEUDO_LOADING) return;
  if (wasBack && stack.length > 0) stack.pop();
  const existingIdx = stack.lastIndexOf(nextScreen);
  if (existingIdx >= 0) {
    stack.length = existingIdx + 1;
  } else {
    stack.push(nextScreen);
  }
}

/**
 * Navigate the current UI to one of the `target` screens through the declared directed graph
 * (or a compiled project-level declarative UI Routing Graph via `opts.graph`).
 */
async function navigateTo(sdk, opts = {}) {
  let options = (opts && typeof opts === 'object') ? { ...opts } : {};

  // Support declarative UI Routing Graph (`opts.graph`: graph object or project graph id)
  let onEdgeOutcome = typeof options.onEdgeOutcome === 'function' ? options.onEdgeOutcome : null;
  const prevCoordRef = typeof sdk?._snapshotCoordRef === 'function' ? sdk._snapshotCoordRef() : undefined;
  let appliedGraphCoordRef = false;
  if (options.graph) {
    const { compileUiGraph } = require('./ui-graph-runtime');
    let graphObj = options.graph;
    if (typeof graphObj === 'string') {
      if (typeof sdk?._loadUiGraph !== 'function') {
        throw new Error(`meo.ui.navigateTo({ graph: "${graphObj}" }) 需要运行宿主提供项目 UI 路由图加载能力`);
      }
      graphObj = await sdk._loadUiGraph(graphObj, options.project || '');
      if (!graphObj) {
        throw new Error(`未找到项目的界面路由图「${options.graph}」（请先在「界面路由」工作台或通过 upsert_ui_screen 创建）`);
      }
    }
    const compiled = compileUiGraph(graphObj, {
      overrides: {
        screens: options.screens,
        globalTransitions: options.globalTransitions,
        detectCurrent: options.detectCurrent,
        isLoading: options.isLoading,
        onUnknown: options.onUnknown,
      },
      keyMap: options.keyMap || null,
      includeContextual: Boolean(options.includeContextual),
    });
    if (compiled.referenceWidth > 0 && compiled.referenceHeight > 0 && typeof sdk?.window?.setCoordReference === 'function' && options.applyCoordRef !== false) {
      const fitArg = compiled.coordFit === 'contain' ? { fit: 'contain' } : { fit: 'stretch' };
      sdk.window.setCoordReference(compiled.referenceWidth, compiled.referenceHeight, fitArg);
      appliedGraphCoordRef = true;
    }
    options = {
      ...options,
      screens: compiled.screens,
      globalTransitions: compiled.globalTransitions,
      detectCurrent: compiled.detectCurrent,
      isLoading: compiled.isLoading,
      onUnknown: compiled.onUnknown || options.onUnknown,
    };
    if (!onEdgeOutcome && typeof sdk?._recordUiGraphEdgeOutcome === 'function' && graphObj.id && graphObj.project) {
      const gProj = graphObj.project;
      const gId = graphObj.id;
      onEdgeOutcome = (edgeId, ok, elapsedMs) => {
        void sdk._recordUiGraphEdgeOutcome(gProj, gId, edgeId, { ok, elapsedMs }).catch(() => {});
      };
    }
  }

  try {
  return await navigateToCore(sdk, options, onEdgeOutcome);
  } finally {
    if (appliedGraphCoordRef && typeof sdk?._restoreCoordRef === 'function') {
      sdk._restoreCoordRef(prevCoordRef);
    }
  }
}

async function navigateToCore(sdk, options, onEdgeOutcome) {

  const targets = normalizeTargets(options.target);
  if (options.detectCurrent !== undefined && typeof options.detectCurrent !== 'function') {
    throw new Error('meo.ui.navigateTo 的 detectCurrent 必须是函数 (ctx) => string（返回当前 screenId 或 "unknown" / "loading"）');
  }
  if (options.isLoading !== undefined && typeof options.isLoading !== 'function') {
    throw new Error('meo.ui.navigateTo 的 isLoading 必须是函数 (ctx) => boolean（过场/黑屏/加载态判定）');
  }
  if (options.onUnknown !== undefined && typeof options.onUnknown !== 'function') {
    throw new Error('meo.ui.navigateTo 的 onUnknown 必须是函数 (ctx) => void（未知界面恢复策略）');
  }
  const detectCurrent = typeof options.detectCurrent === 'function' ? options.detectCurrent : null;
  const dryRun = Boolean(options.dryRun);
  const declaredStart = typeof options.startScreen === 'string' ? options.startScreen.trim() : '';
  const { screens, ids: screenIds, globalTransitions } = normalizeScreens(
    options.screens,
    Boolean(detectCurrent) || (dryRun && Boolean(declaredStart)),
    options.globalTransitions || null,
  );

  for (const t of targets) {
    if (!Object.prototype.hasOwnProperty.call(screens, t)) {
      throw new Error(`meo.ui.navigateTo 的 target「${t}」未在 screens 中声明（已声明：${screenIds.join(' / ')}）`);
    }
  }

  const isLoading = typeof options.isLoading === 'function' ? options.isLoading : null;
  const onUnknown = typeof options.onUnknown === 'function' ? options.onUnknown : null;
  const includeContextual = Boolean(options.includeContextual);
  const maxSteps = Math.max(1, Math.min(100, Math.round(finiteOr(options.maxSteps, 12))));
  const stepRetries = Math.max(0, Math.min(6, Math.round(finiteOr(options.stepRetries, 2))));
  const transitionTimeoutSec = Math.max(0.2, Math.min(300, finiteOr(options.transitionTimeoutSec, 8)));
  const pollIntervalMs = Math.max(20, Math.min(5000, Math.round(finiteOr(options.pollIntervalMs, 250))));
  const maxUnknownStreak = Math.max(1, Math.min(50, Math.round(finiteOr(options.maxUnknownStreak, 3))));
  const confirmFrames = Math.max(1, Math.min(5, Math.round(finiteOr(options.confirmFrames, 1))));

  const log = (msg, level = 'info') => {
    if (typeof sdk?.log === 'function') sdk.log(`[UiNavigator] ${msg}`, level);
  };
  const pollsPerTransition = Math.max(1, Math.ceil((transitionTimeoutSec * 1000) / pollIntervalMs));
  const loadingBudget = Math.max(4, maxSteps * pollsPerTransition);

  const startedAt = Date.now();
  let stepsTaken = 0;
  let retries = 0;
  let loadingWaits = 0;
  let warnedUndeclared = false;
  const historyStack = Array.isArray(options.initialHistory)
    ? options.initialHistory.map((s) => String(s || '').trim()).filter((s) => Object.prototype.hasOwnProperty.call(screens, s))
    : [];
  const blockedEdges = new Set();

  const ctx = {
    sdk,
    target: targets.length === 1 ? targets[0] : targets.slice(),
    targets: targets.slice(),
    screens,
    historyStack,
    step: 0,
    attempt: 0,
    phase: 'classify',
    frame: null,
    current: null,
    from: null,
    to: null,
    dryRun,
    log,
  };

  /** Single classification pass. Attaches a lazy shared `ctx.frame` per tick and honors `isLoading` + layer priority. */
  const classifyOnce = async (phase) => {
    ctx.phase = phase;
    ctx.frame = createTickFrame(sdk);
    if (isLoading) {
      const loading = await isLoading(ctx);
      if (loading) return PSEUDO_LOADING;
    }
    if (detectCurrent) {
      const raw = await detectCurrent(ctx);
      const id = (typeof raw === 'string' && raw.trim()) ? raw.trim() : PSEUDO_UNKNOWN;
      if (id === PSEUDO_LOADING || id === PSEUDO_UNKNOWN) return id;
      if (Object.prototype.hasOwnProperty.call(screens, id)) {
        if (screens[id].layer === 'transient' && !targets.includes(id)) return PSEUDO_LOADING;
        return id;
      }
      if (!warnedUndeclared) {
        warnedUndeclared = true;
        log(`detectCurrent 返回了未声明的界面 id「${id}」，按 unknown 处理`, 'warn');
      }
      return PSEUDO_UNKNOWN;
    }
    for (const id of screenIds) {
      const detect = screens[id].detect;
      if (typeof detect !== 'function') continue;
      const hit = await detect(ctx);
      if (hit) {
        if (screens[id].layer === 'transient' && !targets.includes(id)) return PSEUDO_LOADING;
        return id;
      }
    }
    return PSEUDO_UNKNOWN;
  };

  const planFrom = (fromId) => findScreenPath(screens, fromId, targets, {
    historyStack,
    globalTransitions,
    blockedEdges,
    includeContextual,
  });

  // ── dryRun: validate graph connectivity & return the shortest planned path without any input ──
  if (dryRun) {
    let startScreen = declaredStart;
    if (!startScreen) {
      try {
        startScreen = await classifyOnce('classify');
      } catch (e) {
        if (isStopError(e)) throw e;
        log(`dryRun 分类失败（按 unknown 处理）：${String(e?.message || e)}`, 'warn');
        startScreen = PSEUDO_UNKNOWN;
      }
    }
    if (Object.prototype.hasOwnProperty.call(screens, startScreen)) {
      updateHistoryStack(historyStack, startScreen, false);
    }
    const planned = Object.prototype.hasOwnProperty.call(screens, startScreen)
      ? planFrom(startScreen)
      : null;
    const unreachable = screenIds.filter((id) => screens[id].layer !== 'transient' && !findScreenPath(screens, id, targets, { globalTransitions, includeContextual }));
    if (!planned) {
      log(`dryRun 图连通性校验失败：从「${startScreen}」无法到达目标 ${targets.join(' / ')}`, 'error');
    }
    return {
      ok: Boolean(planned),
      dryRun: true,
      target: ctx.target,
      targets: targets.slice(),
      reached: planned ? planned[planned.length - 1] : null,
      startScreen,
      stepsTaken: 0,
      path: planned || [],
      historyStack: historyStack.slice(),
      retries: 0,
      loadingWaits: 0,
      reason: planned ? 'dry_run' : 'dry_run_unreachable',
      unreachableScreens: unreachable,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const recordScreen = (id, list) => {
    if (typeof id !== 'string' || !id) return;
    if (list.length === 0 || list[list.length - 1] !== id) list.push(id);
  };

  const waitSettled = async (expect, prev, hopTimeoutSec = transitionTimeoutSec) => {
    let deadline = Date.now() + Math.max(transitionTimeoutSec, hopTimeoutSec) * 1000;
    let sawTransientUnknown = false;
    let stableScreen = null;
    let stableStreak = 0;
    for (;;) {
      if (typeof sdk?.checkStop === 'function') sdk.checkStop();
      const seen = await classifyOnce('settle');
      if (seen === PSEUDO_LOADING) {
        stableScreen = null;
        stableStreak = 0;
        loadingWaits += 1;
        if (loadingWaits > loadingBudget) return { state: 'loading_timeout', seen };
        log(`检测到过场/加载态（第 ${loadingWaits} 次静候），继续等待而不消耗重试、不重发点击`, 'info');
        deadline = Date.now() + Math.max(transitionTimeoutSec, hopTimeoutSec) * 1000;
        await sdkSleep(sdk, pollIntervalMs / 1000);
        continue;
      }
      if (seen === expect) {
        if (confirmFrames <= 1) return { state: 'arrived', seen };
        stableStreak = (stableScreen === seen) ? (stableStreak + 1) : 1;
        stableScreen = seen;
        if (stableStreak >= confirmFrames) return { state: 'arrived', seen };
        if (Date.now() >= deadline) return { state: 'arrived', seen };
        await sdkSleep(sdk, Math.min(pollIntervalMs, 180) / 1000);
        continue;
      }
      // Mid-transition transient `unknown` (fade-out / loading artwork / scene load):
      // the action already left `prev`, so wait patiently up to `transitionTimeoutSec` instead of false-aborting!
      if (seen === PSEUDO_UNKNOWN) {
        stableScreen = null;
        stableStreak = 0;
        if (!sawTransientUnknown) {
          sawTransientUnknown = true;
          log(`已离开「${prev}」，正在自适应等待目标「${expect || '新界面'}」加载完成...`, 'info');
        }
        if (Date.now() >= deadline) return { state: 'diverted', seen };
        await sdkSleep(sdk, pollIntervalMs / 1000);
        continue;
      }
      if (seen !== prev) {
        if (confirmFrames <= 1) return { state: 'diverted', seen };
        stableStreak = (stableScreen === seen) ? (stableStreak + 1) : 1;
        stableScreen = seen;
        if (stableStreak >= confirmFrames) return { state: 'diverted', seen };
        if (Date.now() >= deadline) return { state: 'diverted', seen };
        await sdkSleep(sdk, Math.min(pollIntervalMs, 180) / 1000);
        continue;
      }
      stableScreen = null;
      stableStreak = 0;
      if (Date.now() >= deadline) return { state: 'stuck', seen };
      await sdkSleep(sdk, pollIntervalMs / 1000);
    }
  };

  let current = await classifyOnce('classify');
  const startScreen = current;
  const path = [];
  recordScreen(current, path);
  updateHistoryStack(historyStack, current, false);
  ctx.current = current;

  let unknownStreak = 0;
  let reached = null;
  let reason = 'max_steps';

  for (;;) {
    if (typeof sdk?.checkStop === 'function') sdk.checkStop();
    ctx.current = current;

    if (targets.includes(current)) {
      if (confirmFrames > 1 && stepsTaken === 0) {
        let stableOk = true;
        for (let cf = 1; cf < confirmFrames; cf += 1) {
          await sdkSleep(sdk, Math.min(pollIntervalMs, 180) / 1000);
          const recheck = await classifyOnce('classify');
          if (recheck !== current) {
            stableOk = false;
            current = recheck;
            recordScreen(current, path);
            updateHistoryStack(historyStack, current, false);
            break;
          }
        }
        if (!stableOk) continue;
      }
      reached = current;
      reason = 'reached';
      break;
    }

    if (current === PSEUDO_LOADING) {
      loadingWaits += 1;
      if (loadingWaits > loadingBudget) {
        reason = 'loading_timeout';
        log(`过场/加载态等待超过预算 ${loadingBudget} 次，Fail-Loud 中止`, 'error');
        break;
      }
      await sdkSleep(sdk, pollIntervalMs / 1000);
      const next = await classifyOnce('classify');
      if (next !== current) {
        current = next;
        recordScreen(current, path);
        updateHistoryStack(historyStack, current, false);
      }
      continue;
    }

    const known = Object.prototype.hasOwnProperty.call(screens, current);

    // If we landed on a blocking modal that is NOT a target and has a `dismiss` handler (and no explicit route out), dismiss it!
    if (known && screens[current].layer === 'modal' && typeof screens[current].dismiss === 'function') {
      const directPlan = planFrom(current);
      if (!directPlan) {
        if (stepsTaken >= maxSteps) {
          reason = 'max_steps';
          break;
        }
        stepsTaken += 1;
        ctx.step = stepsTaken;
        ctx.from = current;
        ctx.to = null;
        ctx.phase = 'dismiss_modal';
        log(`检测到弹窗层「${current}」，执行声明的 dismiss 关闭后重判当前界面`, 'info');
        await screens[current].dismiss(ctx);
        const settled = await waitSettled(null, current);
        if (settled.state === 'loading_timeout') {
          reason = 'loading_timeout';
          break;
        }
        if (settled.state === 'diverted') {
          current = settled.seen;
          recordScreen(current, path);
          updateHistoryStack(historyStack, current, true);
          continue;
        }
        reason = 'transition_failed';
        log(`弹窗「${current}」执行 dismiss 后未关闭，Fail-Loud 中止`, 'error');
        break;
      }
    }

    const plan = known ? planFrom(current) : null;

    if (!plan) {
      if (!known) {
        unknownStreak += 1;
        log(`当前界面未知（连续第 ${unknownStreak}/${maxUnknownStreak} 次），不私自按 ESC`, 'warn');
        if (unknownStreak >= maxUnknownStreak) {
          reason = onUnknown ? 'unknown_exhausted' : 'unknown_stuck';
          log(onUnknown
            ? `onUnknown 连续 ${unknownStreak} 次恢复后仍处于未知界面，Fail-Loud 中止`
            : `未提供 onUnknown 恢复策略且连续 ${unknownStreak} 次处于未知界面，Fail-Loud 中止（严禁无脑按 ESC）`, 'error');
          break;
        }
        if (onUnknown) {
          ctx.phase = 'unknown';
          await onUnknown(ctx);
        }
        await sdkSleep(sdk, pollIntervalMs / 1000);
        const next = await classifyOnce('classify');
        if (next !== current) {
          current = next;
          recordScreen(current, path);
          updateHistoryStack(historyStack, current, false);
        }
        if (current !== PSEUDO_UNKNOWN) unknownStreak = 0;
        continue;
      }
      reason = 'no_path';
      log(`从界面「${current}」无法通过已声明转移到达目标 ${targets.join(' / ')}，Fail-Loud 中止`, 'error');
      break;
    }

    if (stepsTaken >= maxSteps) {
      reason = 'max_steps';
      log(`已达最大步数 ${maxSteps} 仍未抵达目标 ${targets.join(' / ')}，Fail-Loud 中止`, 'error');
      break;
    }

    unknownStreak = 0;
    const expect = plan[1];
    const candidates = outgoingEdges(screens, current, { historyStack, globalTransitions, includeContextual })
      .filter((e) => e.to === expect && !blockedEdges.has(`${current}->${expect}:${e.edgeId}`) && !blockedEdges.has(`${current}|${e.edgeId}`))
      .sort((a, b) => a.cost - b.cost);
    const edge = candidates[0] || null;
    if (!edge) {
      reason = 'no_path';
      log(`寻路给出「${current}」→「${expect}」但未找到对应的转移回调，Fail-Loud 中止`, 'error');
      break;
    }

    ctx.from = current;
    ctx.to = expect;
    stepsTaken += 1;
    ctx.step = stepsTaken;

    let hopOk = false;
    let observed = current;
    let loadingStalled = false;
    const hopT0 = Date.now();

    const hopTimeoutSec = edge.settleSec > 0
      ? Math.max(transitionTimeoutSec, edge.settleSec * 1.6 + 2)
      : transitionTimeoutSec;

    for (let attempt = 0; attempt <= stepRetries; attempt += 1) {
      ctx.attempt = attempt;
      ctx.phase = 'transition';
      await edge.run(ctx);
      const settled = await waitSettled(expect, current, hopTimeoutSec);
      if (settled.state === 'loading_timeout') {
        reason = 'loading_timeout';
        loadingStalled = true;
        break;
      }
      if (settled.state === 'arrived' || settled.state === 'diverted') {
        hopOk = true;
        observed = settled.seen;
        // Post-arrival UI animation settle: runs AFTER the screen is visibly detected so entrance
        // fade/slide animations finish before the next click or downstream task logic (no blind pre-sleep!).
        const postSettleSec = Object.prototype.hasOwnProperty.call(screens, observed)
          ? Number(screens[observed].settleSec || 0)
          : 0;
        if (postSettleSec > 0) await sdkSleep(sdk, postSettleSec);
        if (settled.state === 'diverted') {
          if (edge.dynamicBack) {
            log(`动态返回「${current}」(${edge.edgeId}) 实际落到「${observed}」（候选预期「${expect}」），基于新当前态重新寻路`, 'info');
          } else {
            log(`转移「${current}」→「${expect}」意外落到了「${observed}」，基于新当前态重新寻路`, 'warn');
          }
        }
        break;
      }
      if (attempt < stepRetries) {
        retries += 1;
        log(`转移「${current}」→「${expect}」未生效（仍在「${current}」），第 ${attempt + 1} 次自动重发`, 'warn');
      }
    }

    if (onEdgeOutcome && edge.edgeId) {
      try { onEdgeOutcome(edge.edgeId, hopOk, Date.now() - hopT0); } catch { /* non-fatal */ }
    }

    if (loadingStalled) break;
    if (!hopOk) {
      reason = 'transition_failed';
      log(`转移「${current}」→「${expect}」在 ${stepRetries + 1} 次尝试后仍未生效，Fail-Loud 中止`, 'error');
      break;
    }

    // Ping-pong loop guard: if we bounced directly back to a screen already visited via the same edge, block that edge for this run
    if (path.length >= 2 && path[path.length - 2] === observed) {
      blockedEdges.add(`${current}->${expect}:${edge.edgeId}`);
      if (edge.dynamicBack) blockedEdges.add(`${current}|${edge.edgeId}`);
    }

    const prevScreen = current;
    current = observed;
    recordScreen(current, path);
    updateHistoryStack(historyStack, current, Boolean(edge.dynamicBack || edge.kind === 'back'));
    ctx.current = current;
    ctx.from = prevScreen;
  }

  const ok = reason === 'reached';
  log(ok
    ? `✅ 已抵达目标「${reached}」（${stepsTaken} 步 / 重试 ${retries} 次 / 过场静候 ${loadingWaits} 次）`
    : `❌ 导航未抵达目标（reason=${reason}，${stepsTaken} 步，路径 ${path.join('→')}）`, ok ? 'success' : 'error');

  return {
    ok,
    dryRun: false,
    target: ctx.target,
    targets: targets.slice(),
    reached,
    startScreen,
    stepsTaken,
    path,
    historyStack: historyStack.slice(),
    retries,
    loadingWaits,
    reason,
    elapsedMs: Date.now() - startedAt,
  };
}

module.exports = {
  navigateTo,
  findScreenPath,
  outgoingEdges,
  deriveIncomingParents,
  normalizeTargets,
  normalizeScreens,
  PSEUDO_UNKNOWN,
  PSEUDO_LOADING,
  DYNAMIC_BACK,
  GLOBAL_FROM,
};
