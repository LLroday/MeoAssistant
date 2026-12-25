'use strict';

/**
 * GAP-108: Declarative UI Routing Graph Runtime Compiler, Two-Stage Fast Classifier & Offline Validator.
 *
 * Bridges project-level declarative UI Routing Graphs (`data/ui-graphs/<project>/<id>.json`) directly
 * into the existing `meo.ui.navigateTo` kernel (zero duplicate navigation engines!).
 *
 * Architecture:
 *   1. Two-Stage Single-Frame Classifier (`evaluateGraphFrame`):
 *      - Stage L1 (1–5ms): batches ALL `cursor_state` / `pixels` / `color_ratio` / `hsv_ratio` / `bar_fill`
 *        predicates across every screen into ONE native `frame.scan(checks)` pass, immediately pruning non-matches.
 *      - Stage L2 (~15ms): evaluates surviving screens in strict layer order (`modal` > `transient` > `screen` > `base`),
 *        lazily querying `shared_anchors` (so a shared title-bar ROI is OCR'd AT MOST ONCE across 30+ screens!)
 *        and per-screen `ocr` / `template` predicates only when needed.
 *   2. Action Executor (`executeGraphAction`):
 *      - Supports click / double_click / long_press / drag_swipe / scroll / key / combo / find_and_click / wait / sequence
 *        with `keyRef` indirection + `sdkSleep` + `isStopError` pass-through.
 *   3. Offline Confusion-Matrix Validator (`evaluateGraphOffline`):
 *      - Imports each screen's saved reference screenshots into `winhelper` (ALWAYS releasing captures in `finally`
 *        per GAP-107!) and runs every screen's detector across every other screen to catch collisions before live runs.
 */

const fs = require('node:fs');
const { isStopError, sdkSleep } = require('./primitives');
const { createTickFrame } = require('./ui-state-machine');
const {
  projectAnchoredPoint,
  projectAnchoredRegion,
  projectAnchoredPointsSpec,
  toLogicalPoint,
  toLogicalRegion,
} = require('./coord-space');
const {
  DYNAMIC_BACK,
  GLOBAL_FROM,
  normalizeGraph,
  hasAnyPredicate,
  validateGraphStructure,
} = require('../shared/ui-graph-schema');

function resolveGraphCoordAdapter(graph, sdk) {
  const fit = String(graph?.coord_fit || 'edge_auto').trim().toLowerCase();
  const rw = Number(graph?.reference_width || 1920);
  const rh = Number(graph?.reference_height || 1080);
  const cs = typeof sdk?.window?.getCoordSpace === 'function' ? sdk.window.getCoordSpace() : null;
  const aw = Number(cs?.actualW || 0);
  const ah = Number(cs?.actualH || 0);
  if (!(aw > 0) || !(ah > 0) || !(rw > 0) || !(rh > 0)) return null;
  const aspectDelta = Math.abs((aw / ah) - (rw / rh)) / (rw / rh);
  const needsRemap = (anchor) => (aspectDelta > 0.02 && fit === 'edge_auto') || Boolean(anchor && anchor !== 'auto');
  return {
    fit,
    rw,
    rh,
    aw,
    ah,
    cs,
    needsRemap,
    point(x, y, anchor = 'auto') {
      if (!needsRemap(anchor)) return { x, y };
      const phys = projectAnchoredPoint(x, y, rw, rh, aw, ah, fit, anchor);
      return cs?.active ? toLogicalPoint(phys.x, phys.y, cs) : { x: phys.x, y: phys.y };
    },
    region(reg, anchor = 'auto') {
      if (!reg || !needsRemap(anchor)) return reg;
      const physReg = projectAnchoredRegion(reg, rw, rh, aw, ah, fit, anchor);
      return cs?.active ? toLogicalRegion(physReg, cs) : physReg;
    },
    pointsSpec(spec, anchor = 'auto') {
      if (!spec || !needsRemap(anchor)) return spec;
      const physSpec = projectAnchoredPointsSpec(spec, rw, rh, aw, ah, fit, anchor);
      if (!cs?.active) return physSpec;
      return physSpec.split(';').map((entry) => {
        const parts = entry.split(',').map((t) => t.trim());
        if (parts.length < 3) return entry;
        const lp = toLogicalPoint(Number(parts[0]), Number(parts[1]), cs);
        return [lp.x, lp.y, ...parts.slice(2)].join(',');
      }).join(';');
    },
  };
}

const { assertCheckResults } = require('../shared/scan-contract');
const L1_KINDS = new Set(['cursor_state', 'pixels', 'color_ratio', 'hsv_ratio', 'bar_fill']);
const LAYER_RANK = Object.freeze({ modal: 400, transient: 300, subscreen: 200, screen: 200, base: 100 });

function matchTextRule(text, pred) {
  const raw = String(text || '');
  const clean = raw.replace(/\s+/g, '');
  if (pred.exact) {
    const exp = String(pred.exact).replace(/\s+/g, '');
    if (clean !== exp && raw.trim() !== String(pred.exact).trim()) return false;
  }
  if (pred.includes) {
    const inc = String(pred.includes).replace(/\s+/g, '');
    if (!clean.includes(inc) && !raw.includes(String(pred.includes))) return false;
  }
  if (pred.excludes) {
    const exc = String(pred.excludes).replace(/\s+/g, '');
    if (exc && (clean.includes(exc) || raw.includes(String(pred.excludes)))) return false;
  }
  if (pred.regex) {
    try {
      const re = new RegExp(pred.regex, 'i');
      if (!re.test(raw) && !re.test(clean)) return false;
    } catch (e) {
      if (isStopError(e)) throw e;
      throw new Error('图谱正则无效 ' + e.message);
    }
  }
  return Boolean(pred.exact || pred.includes || pred.regex || pred.excludes);
}

function l1CheckSignature(pred) {
  return JSON.stringify(pred);
}

function buildL1Batch(graph, adapter = null) {
  const checks = [];
  const keyToId = new Map();
  const addPred = (pred) => {
    if (!pred || !L1_KINDS.has(pred.kind)) return;
    const sig = l1CheckSignature(pred);
    if (keyToId.has(sig)) return;
    const cid = `g_l1_${checks.length}`;
    keyToId.set(sig, cid);
    const adapted = { ...pred, id: cid };
    if (adapter) {
      if (adapted.region) adapted.region = adapter.region(adapted.region, pred.layout_anchor || 'auto');
      if (adapted.points) adapted.points = adapter.pointsSpec(adapted.points, pred.layout_anchor || 'auto');
    }
    checks.push(adapted);
  };
  for (const sc of Object.values(graph.screens)) {
    for (const pred of (sc.detect?.all || [])) addPred(pred);
    for (const pred of (sc.detect?.any || [])) addPred(pred);
    for (const pred of (sc.detect?.not || [])) addPred(pred);
  }
  return { checks, keyToId };
}

function evalL1Predicate(pred, l1Results, keyToId) {
  const cid = keyToId.get(l1CheckSignature(pred));
  if (!cid) return null;
  const r = l1Results?.[cid];
  if (!r) return false;
  if (pred.kind === 'bar_fill') {
    const ratio = Number(r.fillRatio ?? r.ratio ?? 0);
    if (pred.minFill !== undefined && ratio < Number(pred.minFill)) return false;
    if (pred.maxFill !== undefined && ratio > Number(pred.maxFill)) return false;
    return Boolean(r.matched ?? r.found ?? (ratio > 0));
  }
  return Boolean(r.matched ?? r.found);
}

async function evalL2Predicate(pred, graph, frame, sdk, adapter = null) {
  if (pred.kind === 'ocr_anchor') {
    const anchor = graph.shared_anchors?.[pred.anchor];
    if (!anchor) throw new Error('图谱缺少 OCR 锚点 ' + pred.anchor);
    const reg = adapter ? adapter.region(anchor.region || '', anchor.layout_anchor || 'auto') : (anchor.region || '');
    const res = await frame.ocr(reg, {
      scale: anchor.scale || 2,
      preprocess: anchor.preprocess || '',
      profile: anchor.profile || undefined,
    });
    return matchTextRule(res?.text || '', pred);
  }
  if (pred.kind === 'ocr') {
    const reg = adapter ? adapter.region(pred.region || '', pred.layout_anchor || 'auto') : (pred.region || '');
    const res = await frame.ocr(reg, {
      scale: pred.scale || 2,
      preprocess: pred.preprocess || '',
      profile: pred.profile || undefined,
    });
    return matchTextRule(res?.text || '', pred);
  }
  if (pred.kind === 'template') {
    if (!pred.asset || typeof sdk?.findImage !== 'function') throw new Error('图谱缺少 template 素材或匹配接口');
    const cap = await frame.capture();
    const reg = adapter ? adapter.region(pred.region || '', pred.layout_anchor || 'auto') : (pred.region || '');
    const res = await sdk.findImage(pred.asset, {
      region: reg,
      threshold: pred.threshold ?? 0.82,
      grayscale: Boolean(pred.grayscale),
      fresh: false,
      captureId: cap?.captureId || undefined,
    });
    if (!res || res.ok === false || res.error || typeof res.found !== 'boolean') throw new Error(res?.error || '图谱模板匹配没有有效结果');
    return res.found;
  }
  throw new Error('图谱未支持的检测类型 ' + pred.kind);
}

/**
 * Evaluate a declarative UI Routing Graph against a single shared `createTickFrame`.
 * Runs Stage L1 (1 batched scan) first, then lazily evaluates Stage L2 in strict layer priority order.
 */
async function evaluateGraphFrame(graph, frame, sdk, opts = {}) {
  const evalAllForDiagnostics = Boolean(opts.evalAll);
  const adapter = resolveGraphCoordAdapter(graph, sdk);
  const { checks: l1Checks, keyToId } = buildL1Batch(graph, adapter);
  const t0 = Date.now();
  let l1Results = {};
  if (l1Checks.length > 0) {
    const scanOut = await frame.scan(l1Checks, {
      mode: opts.scanMode || 'fast_screen',
      ephemeral: true,
      ...(opts.captureId ? { captureId: opts.captureId } : {}),
    });
    l1Results = scanOut?.results || {};
    assertCheckResults(l1Checks, l1Results);
  }
  const l1Ms = Date.now() - t0;

  // Sort screens by strict layer priority: modal > transient > subscreen/screen > base
  const orderedScreens = Object.values(graph.screens)
    .map((sc, idx) => ({ sc, idx, rank: LAYER_RANK[sc.layer] ?? 200 }))
    .sort((a, b) => (b.rank - a.rank) || (a.idx - b.idx))
    .map((x) => x.sc);

  const t1 = Date.now();
  const matchedIds = [];

  for (const sc of orderedScreens) {
    const detect = sc.detect;
    if (!hasAnyPredicate(detect)) continue;
    const allList = Array.isArray(detect.all) ? detect.all : [];
    const anyList = Array.isArray(detect.any) ? detect.any : [];
    const notList = Array.isArray(detect.not) ? detect.not : [];

    // Fast L1 pruning: check all L1 predicates in `all` and `not` first
    let pruned = false;
    for (const p of allList) {
      if (L1_KINDS.has(p.kind) && !evalL1Predicate(p, l1Results, keyToId)) {
        pruned = true;
        break;
      }
    }
    if (pruned) continue;
    for (const p of notList) {
      if (L1_KINDS.has(p.kind) && evalL1Predicate(p, l1Results, keyToId)) {
        pruned = true;
        break;
      }
    }
    if (pruned) continue;

    // If `any` contains ONLY L1 predicates, prune now if none matched
    if (anyList.length > 0 && anyList.every((p) => L1_KINDS.has(p.kind))) {
      if (!anyList.some((p) => evalL1Predicate(p, l1Results, keyToId))) continue;
    }

    // Stage L2: lazily check non-L1 predicates (shared OCR anchors are cached on `frame`)
    let ok = true;
    for (const p of allList) {
      if (L1_KINDS.has(p.kind)) continue;
      if (!(await evalL2Predicate(p, graph, frame, sdk, adapter))) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    for (const p of notList) {
      if (L1_KINDS.has(p.kind)) continue;
      if (await evalL2Predicate(p, graph, frame, sdk, adapter)) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;

    if (anyList.length > 0) {
      let anyHit = false;
      for (const p of anyList) {
        if (L1_KINDS.has(p.kind)) {
          if (evalL1Predicate(p, l1Results, keyToId)) { anyHit = true; break; }
        } else if (await evalL2Predicate(p, graph, frame, sdk, adapter)) {
          anyHit = true;
          break;
        }
      }
      if (!anyHit) continue;
    }

    matchedIds.push(sc.id);
    if (!evalAllForDiagnostics) {
      // First match in strict layer priority wins!
      break;
    }
  }

  const l2Ms = Date.now() - t1;
  const winner = matchedIds[0] || 'unknown';
  return {
    screenId: winner,
    layer: graph.screens[winner]?.layer || null,
    matchedIds,
    conflicts: matchedIds.length > 1 ? matchedIds.slice() : [],
    l1Ms,
    l2Ms,
  };
}

function resolveKeyFromBindings(action, graph, keyMap) {
  const ref = String(action.keyRef || '').trim();
  if (ref) {
    if (keyMap && typeof keyMap === 'object' && keyMap[ref]) return String(keyMap[ref]);
    if (graph?.key_bindings && graph.key_bindings[ref]) return String(graph.key_bindings[ref]);
  }
  return String(action.key || action.combo || '').trim();
}

/**
 * Execute one declarative graph action using `meo` SDK primitives.
 */
async function executeGraphAction(sdk, action, graph = null, keyMap = null) {
  if (!action || typeof action !== 'object') return;
  const kind = String(action.kind || '').toLowerCase();
  const adapter = graph ? resolveGraphCoordAdapter(graph, sdk) : null;
  const anchor = action.anchor || 'auto';
  if (kind === 'click') {
    const pt = adapter ? adapter.point(action.x, action.y, anchor) : { x: action.x, y: action.y };
    await sdk.click(pt.x, pt.y, {
      button: action.button || 'left',
      ...(action.holdMs > 0 ? { hold: action.holdMs / 1000 } : {}),
    });
    return;
  }
  if (kind === 'double_click') {
    const pt = adapter ? adapter.point(action.x, action.y, anchor) : { x: action.x, y: action.y };
    await sdk.click(pt.x, pt.y, { button: action.button || 'left', double: true });
    return;
  }
  if (kind === 'long_press') {
    const pt = adapter ? adapter.point(action.x, action.y, anchor) : { x: action.x, y: action.y };
    await sdk.click(pt.x, pt.y, {
      button: action.button || 'left',
      hold: Math.max(0.12, Number(action.holdMs || 700) / 1000),
    });
    return;
  }
  if (kind === 'drag_swipe') {
    const p1 = adapter ? adapter.point(action.x1, action.y1, anchor) : { x: action.x1, y: action.y1 };
    const p2 = adapter ? adapter.point(action.x2, action.y2, anchor) : { x: action.x2, y: action.y2 };
    await sdk.drag(p1.x, p1.y, p2.x, p2.y, {
      duration: Math.max(0.05, Number(action.durationMs || 350) / 1000),
      button: action.button || 'left',
    });
    return;
  }
  if (kind === 'scroll') {
    const pt = adapter ? adapter.point(action.x, action.y, anchor) : { x: action.x, y: action.y };
    const times = Math.max(1, Math.round(Number(action.repeat || 1)));
    for (let i = 0; i < times; i += 1) {
      await sdk.scroll(Number(action.amount || -3), { x: pt.x, y: pt.y });
      if (i + 1 < times) await sdkSleep(sdk, 0.08);
    }
    return;
  }
  if (kind === 'key') {
    const k = resolveKeyFromBindings(action, graph, keyMap);
    if (!k) throw new Error(`UI 图谱 key 动作未解析到有效按键（keyRef=${action.keyRef || ''}）`);
    await sdk.key(k, 'tap', Number(action.holdMs || 60), { times: Number(action.times || 1) });
    return;
  }
  if (kind === 'combo') {
    const combo = resolveKeyFromBindings(action, graph, keyMap);
    if (!combo) throw new Error(`UI 图谱 combo 动作未解析到有效组合键（keyRef=${action.keyRef || ''}）`);
    await sdk.combo(combo, Number(action.holdMs || 60) / 1000);
    return;
  }
  if (kind === 'find_and_click') {
    const reg = adapter && action.region ? adapter.region(action.region, anchor) : (action.region || '');
    if (action.asset && typeof sdk.findImage === 'function') {
      const hit = await sdk.findImage(action.asset, {
        region: reg,
        threshold: action.threshold ?? 0.82,
      });
      if (!hit?.found) throw new Error(`find_and_click 未找到模板「${action.asset}」`);
      await sdk.click(hit.centerX + Number(action.offsetX || 0), hit.centerY + Number(action.offsetY || 0), {
        button: action.button || 'left',
      });
      return;
    }
    if ((action.text || action.regex) && typeof sdk.ocr === 'function') {
      const lines = await sdk.ocr(reg, { scale: 2, fresh: true });
      const arr = Array.isArray(lines) ? lines : (Array.isArray(lines?.lines) ? lines.lines : []);
      const re = action.regex ? new RegExp(action.regex, 'i') : null;
      const needle = String(action.text || '').replace(/\s+/g, '');
      const hit = arr.find((ln) => {
        const t = String(ln?.text || '');
        const clean = t.replace(/\s+/g, '');
        if (re) return re.test(t) || re.test(clean);
        return needle && (clean.includes(needle) || t.includes(action.text));
      });
      if (!hit) throw new Error(`find_and_click OCR 未找到文本「${action.text || action.regex}」`);
      await sdk.click(Number(hit.x) + Number(action.offsetX || 0), Number(hit.y) + Number(action.offsetY || 0), {
        button: action.button || 'left',
      });
      return;
    }
    throw new Error('find_and_click 缺少 asset / text / regex');
  }
  if (kind === 'wait') {
    await sdkSleep(sdk, Math.max(0.02, Number(action.sec || 0.5)));
    return;
  }
  if (kind === 'sequence') {
    for (const step of (Array.isArray(action.steps) ? action.steps : [])) {
      await executeGraphAction(sdk, step, graph, keyMap);
    }
  }
}

/**
 * Compile a declarative UI Routing Graph JSON into `meo.ui.navigateTo` options,
 * cleanly merging any caller-provided JS code overrides (90% declarative + 10% code escape hatch).
 */
function compileUiGraph(rawGraph, opts = {}) {
  const graph = normalizeGraph(rawGraph);
  const overrides = (opts.overrides && typeof opts.overrides === 'object') ? opts.overrides : {};
  const keyMap = (opts.keyMap && typeof opts.keyMap === 'object') ? opts.keyMap : null;

  const screens = {};
  const globalTransitions = {};

  for (const [sid, sc] of Object.entries(graph.screens)) {
    screens[sid] = {
      layer: sc.layer,
      settleSec: sc.settle_sec || 0,
      transitions: {},
      ...(sc.dismiss ? {
        dismiss: async (ctx) => executeGraphAction(ctx.sdk, sc.dismiss, graph, keyMap),
      } : {}),
    };
  }

  for (const e of graph.edges) {
    const edgeDescriptor = {
      edgeId: e.id,
      cost: e.cost,
      unknownBackCost: e.unknown_back_cost,
      settleSec: Number(e.settle_sec || 0),
      possibleTargets: Array.isArray(e.possible_targets) && e.possible_targets.length > 0 ? e.possible_targets : null,
      excludeFrom: Array.isArray(e.exclude_from) && e.exclude_from.length > 0 ? e.exclude_from : null,
      availability: e.availability || 'always',
      kind: e.from === GLOBAL_FROM ? 'global' : (e.to === DYNAMIC_BACK ? 'back' : 'transition'),
      run: async (ctx) => executeGraphAction(ctx.sdk, e.action, graph, keyMap),
    };
    if (e.from === GLOBAL_FROM) {
      if (screens[e.to]) globalTransitions[e.to] = edgeDescriptor;
    } else if (screens[e.from]) {
      if (e.to === DYNAMIC_BACK) {
        screens[e.from].transitions[DYNAMIC_BACK] = edgeDescriptor;
      } else if (screens[e.to]) {
        // If multiple edges connect the same (from, to), keep the lower-cost always edge
        const existing = screens[e.from].transitions[e.to];
        if (!existing || edgeDescriptor.cost < existing.cost) {
          screens[e.from].transitions[e.to] = edgeDescriptor;
        }
      }
    }
  }

  // Merge caller code overrides (escape hatch for dynamic screens/edges)
  if (overrides.screens && typeof overrides.screens === 'object') {
    for (const [sid, ov] of Object.entries(overrides.screens)) {
      if (!ov || typeof ov !== 'object') continue;
      if (!screens[sid]) {
        screens[sid] = { ...ov, transitions: { ...(ov.transitions || {}) } };
      } else {
        screens[sid] = {
          ...screens[sid],
          ...ov,
          transitions: { ...screens[sid].transitions, ...(ov.transitions || {}) },
        };
      }
    }
  }
  if (overrides.globalTransitions && typeof overrides.globalTransitions === 'object') {
    Object.assign(globalTransitions, overrides.globalTransitions);
  }

  const detectCurrent = typeof overrides.detectCurrent === 'function'
    ? overrides.detectCurrent
    : async (ctx) => {
      const res = await evaluateGraphFrame(graph, ctx.frame, ctx.sdk, {
        scanMode: opts.scanMode || 'fast_screen',
      });
      return res.screenId;
    };

  return {
    graph,
    screens,
    globalTransitions,
    detectCurrent,
    isLoading: typeof overrides.isLoading === 'function' ? overrides.isLoading : undefined,
    onUnknown: typeof overrides.onUnknown === 'function' ? overrides.onUnknown : undefined,
    referenceWidth: graph.reference_width,
    referenceHeight: graph.reference_height,
    coordFit: graph.coord_fit || 'edge_auto',
  };
}

/**
 * Offline cross-screen confusion-matrix validator.
 * Imports every saved reference screenshot via winhelper (ALWAYS releasing captures in `finally` per GAP-107!),
 * evaluates EVERY screen detector against EVERY reference image, and flags self-misses & collisions.
 */
async function evaluateGraphOffline(rawGraph, {
  resolveRefPath,
  winhelper = null,
  ocrCaptureFn = null,
  findTemplateOnCaptureFn = null,
  runOfflineEval = true,
  strictReferenceSize = false,
  deadline = 0,
} = {}) {
  const graph = normalizeGraph(rawGraph);
  const structural = validateGraphStructure(graph);
  const screenIds = Object.keys(graph.screens);

  const screenHealth = {};
  for (const sid of screenIds) {
    screenHealth[sid] = {
      screen_id: sid,
      name: graph.screens[sid].name,
      layer: graph.screens[sid].layer,
      ref_count: (graph.screens[sid].refs || []).length,
      invalid_refs: 0,
      self_hits: 0,
      self_total: 0,
      false_positives: [],
      status: (graph.screens[sid].refs || []).length > 0 ? 'pending' : 'no_refs',
    };
  }

  const matrix = [];
  const collisions = [];
  const selfMisses = [];

  const planned = screenIds.reduce((sum, sid) => sum + screenHealth[sid].ref_count, 0);
  if (runOfflineEval) {
    for (const expectedSid of screenIds) {
      const sc = graph.screens[expectedSid];
      for (const ref of (sc.refs || [])) {
        let capId = 0, missing = false;
        try {
          if (deadline && Date.now() >= deadline) throw new Error('离线参考图评测超出时间预算');
          if (!winhelper || !resolveRefPath) throw new Error('未提供离线图像读取接口');
          const fp = resolveRefPath(ref.file);
          if (!fp || !fs.existsSync(fp)) {
            missing = true;
            throw new Error('缺失参考图 ' + ref.file);
          }
          const imp = await winhelper.call('import_capture', { filePath: fp }, 15000);
          capId = Number(imp?.captureId || 0);
          if (!(capId > 0 && imp.width > 0 && imp.height > 0)) throw new Error(imp?.error || '未取得有效参考帧');
          if (strictReferenceSize && (imp.width !== graph.reference_width || imp.height !== graph.reference_height ||
            (ref.width && ref.width !== imp.width) || (ref.height && ref.height !== imp.height))) {
            throw new Error('参考图尺寸不匹配，实际 ' + imp.width + '×' + imp.height +
              '，图谱要求 ' + graph.reference_width + '×' + graph.reference_height + '，请使用原尺寸图');
          }

          // Build a lightweight offline SDK wrapper bound to this imported captureId,
          // scaling reference coordinates accurately to the ref image's actual resolution (including 960x540 JPEGs & 21:9 refs!)
          const hasCursorMeta = ref.cursor_locked !== undefined && ref.cursor_locked !== null;
          const imgW = Number(imp.width || graph.reference_width);
          const imgH = Number(imp.height || graph.reference_height);
          const fitMode = graph.coord_fit || 'edge_auto';
          const scaleOfflineRegion = (reg, layoutAnchor = 'auto') => (
            reg ? projectAnchoredRegion(reg, graph.reference_width, graph.reference_height, imgW, imgH, fitMode, layoutAnchor) : ''
          );
          const offlineSdk = {
            async capture() { return { captureId: capId, width: imgW, height: imgH }; },
            async cursorState() { return { pointerLocked: Boolean(ref.cursor_locked), showing: !ref.cursor_locked }; },
            async scan(checks) {
              const all = Array.isArray(checks) ? checks : [];
              const staticChecks = all
                .filter((c) => c.kind !== 'cursor_state')
                .map((c) => ({
                  ...c,
                  ...(c.region ? { region: scaleOfflineRegion(c.region, c.layout_anchor || 'auto') } : {}),
                  ...(c.points ? { points: projectAnchoredPointsSpec(c.points, graph.reference_width, graph.reference_height, imgW, imgH, fitMode, c.layout_anchor || 'auto') } : {}),
                }));
              const out = staticChecks.length > 0
                ? await winhelper.call('scan', { captureId: capId, checks: staticChecks, ephemeral: true }, 15000)
                : { results: {} };
              const results = { ...(out?.results || {}) };
              for (const c of all) {
                if (c.kind !== 'cursor_state') continue;
                if (!hasCursorMeta) {
                  throw new Error('参考图缺少 cursor_locked 元数据');
                } else {
                  const locked = Boolean(ref.cursor_locked);
                  const showing = !locked;
                  let okCur = true;
                  if (c.expectPointerLocked !== undefined && c.expectPointerLocked !== null) {
                    okCur = okCur && (locked === Boolean(c.expectPointerLocked));
                  }
                  if (c.expectShowing !== undefined && c.expectShowing !== null) {
                    okCur = okCur && (showing === Boolean(c.expectShowing));
                  }
                  results[c.id] = { found: okCur, matched: okCur, pointerLocked: locked, showing };
                }
              }
              return { ...out, results };
            },
            async ocr(region, ocrOpts = {}) {
              if (typeof ocrCaptureFn !== 'function') throw new Error('未提供 OCR 接口');
              const lines = await ocrCaptureFn(capId, scaleOfflineRegion(region), ocrOpts);
              if (!Array.isArray(lines)) throw new Error(lines?.error || '无有效 OCR 结果');
              return lines;
            },
            async findImage(asset, imgOpts = {}) {
              if (typeof findTemplateOnCaptureFn !== 'function') throw new Error('未提供模板匹配接口');
              return findTemplateOnCaptureFn(capId, asset, {
                ...imgOpts,
                ...(imgOpts.region ? { region: scaleOfflineRegion(imgOpts.region) } : {}),
              });
            },
          };

          const frame = createTickFrame(offlineSdk);
          const evalRes = await evaluateGraphFrame(graph, frame, offlineSdk, {
            evalAll: true,
            captureId: capId,
          });
          const matched = evalRes.matchedIds;
          screenHealth[expectedSid].self_total += 1;
          const selfHit = matched.includes(expectedSid);
          if (selfHit) {
            screenHealth[expectedSid].self_hits += 1;
          } else {
            selfMisses.push({
              expected_screen: expectedSid,
              ref_id: ref.id,
              ref_file: ref.file,
              matched_screens: matched,
            });
          }
          for (const m of matched) {
            if (m !== expectedSid) {
              const col = {
                ref_screen: expectedSid,
                ref_id: ref.id,
                ref_file: ref.file,
                false_matched_screen: m,
              };
              collisions.push(col);
              if (screenHealth[m]) screenHealth[m].false_positives.push(col);
            }
          }
          matrix.push({
            expected_screen: expectedSid,
            ref_id: ref.id,
            status: 'evaluated',
            matched_screens: matched,
            winner: evalRes.screenId,
            self_hit: selfHit,
          });
        } catch (e) {
          if (isStopError(e)) throw e;
          screenHealth[expectedSid].invalid_refs++;
          matrix.push({
            expected_screen: expectedSid,
            ref_id: ref.id,
            ref_file: ref.file,
            status: missing ? 'missing' : 'error',
            error: e?.message || String(e),
          });
        } finally {
          // GAP-107 mandatory capture release
          if (capId > 0) {
            try { await winhelper.call('release_capture', { captureId: capId }, 3000); }
            catch (e) { if (isStopError(e) || strictReferenceSize) throw e; }
          }
        }
      }
    }
  }

  for (const sid of screenIds) {
    const h = screenHealth[sid];
    if (!runOfflineEval) {
      h.status = 'not_evaluated';
    } else if (h.invalid_refs) {
      h.status = 'invalid';
    } else if (h.self_total === 0) {
      h.status = 'no_refs';
    } else if (h.false_positives.length > 0) {
      h.status = 'collision';
    } else if (h.self_hits < h.self_total) {
      h.status = 'self_miss';
    } else {
      h.status = 'healthy';
    }
  }

  const valid = matrix.filter(row => row.status === 'evaluated').length;
  const missing = matrix.filter(row => row.status === 'missing').length;
  const errors = matrix.filter(row => row.status === 'error').length;
  const uncovered = screenIds.filter(sid => !screenHealth[sid].ref_count);
  const complete = planned > 0 && valid === planned && uncovered.length === 0;
  return {
    ok: structural.ok && (!runOfflineEval || (complete && collisions.length === 0 && selfMisses.length === 0)),
    structural,
    offline_eval: {
      requested: runOfflineEval, complete, planned_refs: planned, evaluated_refs: valid,
      missing_refs: missing, error_refs: errors, invalid_refs: missing + errors, uncovered_screens: uncovered,
      collisions,
      self_misses: selfMisses,
      matrix,
      screen_health: screenHealth,
    },
  };
}

module.exports = {
  evaluateGraphFrame,
  executeGraphAction,
  compileUiGraph,
  evaluateGraphOffline,
  matchTextRule,
};
