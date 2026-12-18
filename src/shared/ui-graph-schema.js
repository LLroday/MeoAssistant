'use strict';

const { nowIso, newId } = require('./util');

const DYNAMIC_BACK = '$back';
const GLOBAL_FROM = '*';

const VALID_LAYERS = new Set(['base', 'screen', 'subscreen', 'modal', 'transient']);
const VALID_VERIFICATIONS = new Set(['verified_live', 'recorded', 'draft']);
const VALID_AVAILABILITIES = new Set(['always', 'contextual']);
const VALID_PREDICATE_KINDS = new Set([
  'cursor_state',
  'pixels',
  'color_ratio',
  'hsv_ratio',
  'bar_fill',
  'ocr_anchor',
  'ocr',
  'template',
]);
const VALID_ACTION_KINDS = new Set([
  'click',
  'double_click',
  'long_press',
  'drag_swipe',
  'scroll',
  'key',
  'combo',
  'find_and_click',
  'wait',
  'sequence',
]);
const VALID_COORD_FITS = new Set(['edge_auto', 'stretch', 'contain']);
const VALID_LAYOUT_ANCHORS = new Set([
  'auto',
  'top-left', 'top-center', 'top-right',
  'middle-left', 'center', 'middle-right',
  'bottom-left', 'bottom-center', 'bottom-right',
]);

function normalizeLayoutAnchor(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  return VALID_LAYOUT_ANCHORS.has(s) && s !== 'auto' ? s : '';
}

function cleanSlug(raw, fallback = 'default') {
  const s = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return s || fallback;
}

function cleanScreenId(raw) {
  return String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

function finiteNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizePredicate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = String(raw.kind || '').trim().toLowerCase();
  if (!VALID_PREDICATE_KINDS.has(kind)) return null;
  const base = { kind };
  const layoutAnchor = normalizeLayoutAnchor(raw.layout_anchor ?? (kind !== 'ocr_anchor' ? raw.anchor : ''));
  if (layoutAnchor) base.layout_anchor = layoutAnchor;
  if (kind === 'cursor_state') {
    if (raw.expectPointerLocked !== undefined && raw.expectPointerLocked !== null) {
      base.expectPointerLocked = Boolean(raw.expectPointerLocked);
    }
    if (raw.expectShowing !== undefined && raw.expectShowing !== null) {
      base.expectShowing = Boolean(raw.expectShowing);
    }
    return base;
  }
  if (kind === 'pixels') {
    base.points = String(raw.points || '').trim();
    base.mode = raw.mode === 'any' ? 'any' : 'all';
    return base;
  }
  if (kind === 'color_ratio') {
    base.region = String(raw.region || '').trim();
    base.color = String(raw.color || '').trim();
    if (raw.tolerance !== undefined) base.tolerance = finiteNum(raw.tolerance, 28);
    if (raw.minRatio !== undefined) base.minRatio = finiteNum(raw.minRatio, 0.05);
    if (raw.maxRatio !== undefined) base.maxRatio = finiteNum(raw.maxRatio, 1.0);
    if (raw.minCount !== undefined) base.minCount = Math.max(0, Math.round(finiteNum(raw.minCount, 8)));
    return base;
  }
  if (kind === 'hsv_ratio' || kind === 'bar_fill') {
    base.region = String(raw.region || '').trim();
    if (raw.color) base.color = String(raw.color).trim();
    if (raw.tolerance !== undefined) base.tolerance = finiteNum(raw.tolerance, 28);
    for (const k of ['hMin', 'hMax', 'sMin', 'sMax', 'vMin', 'vMax', 'minRatio', 'maxRatio', 'minFill', 'maxFill', 'step']) {
      if (raw[k] !== undefined && raw[k] !== null && raw[k] !== '') base[k] = finiteNum(raw[k], 0);
    }
    if (raw.minCount !== undefined) base.minCount = Math.max(0, Math.round(finiteNum(raw.minCount, 8)));
    if (raw.hsvSpace) base.hsvSpace = String(raw.hsvSpace).trim();
    return base;
  }
  if (kind === 'ocr_anchor') {
    base.anchor = String(raw.anchor || '').trim();
    if (raw.regex) base.regex = String(raw.regex);
    if (raw.includes) base.includes = String(raw.includes);
    if (raw.excludes) base.excludes = String(raw.excludes);
    if (raw.exact) base.exact = String(raw.exact);
    return base;
  }
  if (kind === 'ocr') {
    base.region = String(raw.region || '').trim();
    if (raw.scale !== undefined && raw.scale !== null) base.scale = Math.max(1, Math.min(4, finiteNum(raw.scale, 2)));
    if (raw.preprocess) base.preprocess = String(raw.preprocess).trim();
    if (raw.profile) base.profile = String(raw.profile).trim();
    if (raw.regex) base.regex = String(raw.regex);
    if (raw.includes) base.includes = String(raw.includes);
    if (raw.excludes) base.excludes = String(raw.excludes);
    if (raw.exact) base.exact = String(raw.exact);
    return base;
  }
  if (kind === 'template') {
    base.asset = String(raw.asset || '').trim();
    if (raw.region) base.region = String(raw.region).trim();
    base.threshold = Math.max(0.3, Math.min(0.99, finiteNum(raw.threshold, 0.82)));
    if (raw.grayscale !== undefined) base.grayscale = Boolean(raw.grayscale);
    return base;
  }
  return base;
}

function normalizeDetect(raw) {
  if (!raw || typeof raw !== 'object') return { all: [] };
  if (typeof raw.kind === 'string' && VALID_PREDICATE_KINDS.has(raw.kind.trim().toLowerCase())) {
    const p = normalizePredicate(raw);
    return { all: p ? [p] : [] };
  }
  const out = {};
  if (Array.isArray(raw.all)) {
    out.all = raw.all.map(normalizePredicate).filter(Boolean);
  }
  if (Array.isArray(raw.any)) {
    const list = raw.any.map(normalizePredicate).filter(Boolean);
    if (list.length > 0) out.any = list;
  }
  if (Array.isArray(raw.not)) {
    const list = raw.not.map(normalizePredicate).filter(Boolean);
    if (list.length > 0) out.not = list;
  }
  if (!out.all && !out.any) out.all = [];
  return out;
}

function hasAnyPredicate(detect) {
  if (!detect || typeof detect !== 'object') return false;
  return (Array.isArray(detect.all) && detect.all.length > 0)
    || (Array.isArray(detect.any) && detect.any.length > 0)
    || (Array.isArray(detect.not) && detect.not.length > 0);
}

function normalizeAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = String(raw.kind || '').trim().toLowerCase();
  if (!VALID_ACTION_KINDS.has(kind)) return null;
  const out = { kind };
  const actionAnchor = normalizeLayoutAnchor(raw.anchor ?? raw.layout_anchor);
  if (actionAnchor) out.anchor = actionAnchor;
  if (kind === 'click' || kind === 'double_click') {
    out.x = Math.round(finiteNum(raw.x, 0));
    out.y = Math.round(finiteNum(raw.y, 0));
    out.button = ['left', 'right', 'middle'].includes(String(raw.button || '').toLowerCase())
      ? String(raw.button).toLowerCase()
      : 'left';
    if (raw.holdMs !== undefined) out.holdMs = Math.max(0, Math.min(5000, Math.round(finiteNum(raw.holdMs, 0))));
    return out;
  }
  if (kind === 'long_press') {
    out.x = Math.round(finiteNum(raw.x, 0));
    out.y = Math.round(finiteNum(raw.y, 0));
    out.button = ['left', 'right', 'middle'].includes(String(raw.button || '').toLowerCase())
      ? String(raw.button).toLowerCase()
      : 'left';
    out.holdMs = Math.max(120, Math.min(10000, Math.round(finiteNum(raw.holdMs, 700))));
    return out;
  }
  if (kind === 'drag_swipe') {
    out.x1 = Math.round(finiteNum(raw.x1, 0));
    out.y1 = Math.round(finiteNum(raw.y1, 0));
    out.x2 = Math.round(finiteNum(raw.x2, 0));
    out.y2 = Math.round(finiteNum(raw.y2, 0));
    out.durationMs = Math.max(50, Math.min(5000, Math.round(finiteNum(raw.durationMs, 350))));
    out.button = ['left', 'right', 'middle'].includes(String(raw.button || '').toLowerCase())
      ? String(raw.button).toLowerCase()
      : 'left';
    return out;
  }
  if (kind === 'scroll') {
    out.x = Math.round(finiteNum(raw.x, 0));
    out.y = Math.round(finiteNum(raw.y, 0));
    out.amount = Math.round(finiteNum(raw.amount, -3));
    out.repeat = Math.max(1, Math.min(20, Math.round(finiteNum(raw.repeat, 1))));
    return out;
  }
  if (kind === 'key') {
    if (raw.key) out.key = String(raw.key).trim();
    if (raw.keyRef) out.keyRef = String(raw.keyRef).trim();
    out.holdMs = Math.max(10, Math.min(5000, Math.round(finiteNum(raw.holdMs, 60))));
    out.times = Math.max(1, Math.min(10, Math.round(finiteNum(raw.times, 1))));
    return out;
  }
  if (kind === 'combo') {
    if (raw.combo) out.combo = String(raw.combo).trim();
    if (raw.keyRef) out.keyRef = String(raw.keyRef).trim();
    out.holdMs = Math.max(10, Math.min(5000, Math.round(finiteNum(raw.holdMs, 60))));
    return out;
  }
  if (kind === 'find_and_click') {
    if (raw.asset) out.asset = String(raw.asset).trim();
    if (raw.text) out.text = String(raw.text).trim();
    if (raw.regex) out.regex = String(raw.regex);
    if (raw.region) out.region = String(raw.region).trim();
    out.threshold = Math.max(0.3, Math.min(0.99, finiteNum(raw.threshold, 0.82)));
    out.offsetX = Math.round(finiteNum(raw.offsetX, 0));
    out.offsetY = Math.round(finiteNum(raw.offsetY, 0));
    out.button = ['left', 'right', 'middle'].includes(String(raw.button || '').toLowerCase())
      ? String(raw.button).toLowerCase()
      : 'left';
    return out;
  }
  if (kind === 'wait') {
    out.sec = Math.max(0.02, Math.min(30, finiteNum(raw.sec, 0.5)));
    return out;
  }
  if (kind === 'sequence') {
    out.steps = Array.isArray(raw.steps)
      ? raw.steps.map(normalizeAction).filter(Boolean).slice(0, 16)
      : [];
    return out;
  }
  return out;
}

function normalizeSharedAnchor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = String(raw.kind || 'ocr').trim().toLowerCase();
  if (!['ocr', 'pixels', 'color_ratio', 'hsv_ratio', 'bar_fill'].includes(kind)) return null;
  const out = { kind };
  const la = normalizeLayoutAnchor(raw.layout_anchor ?? raw.anchor);
  if (la) out.layout_anchor = la;
  if (raw.region) out.region = String(raw.region).trim();
  if (raw.scale !== undefined) out.scale = Math.max(1, Math.min(4, finiteNum(raw.scale, 2)));
  if (raw.preprocess) out.preprocess = String(raw.preprocess).trim();
  if (raw.profile) out.profile = String(raw.profile).trim();
  if (raw.points) out.points = String(raw.points).trim();
  if (raw.color) out.color = String(raw.color).trim();
  return out;
}

function normalizeScreenRef(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const file = String(raw.file || '').trim();
  if (!file) return null;
  return {
    id: String(raw.id || '').trim() || newId('ref_'),
    file,
    width: Math.max(0, Math.round(finiteNum(raw.width, 0))),
    height: Math.max(0, Math.round(finiteNum(raw.height, 0))),
    ...(raw.cursor_locked !== undefined && raw.cursor_locked !== null ? { cursor_locked: Boolean(raw.cursor_locked) } : {}),
    note: String(raw.note || '').trim().slice(0, 160),
    created_at: String(raw.created_at || nowIso()),
  };
}

function normalizeScreen(raw, fallbackId = '') {
  const s = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const id = cleanScreenId(s.id || fallbackId);
  if (!id || id === GLOBAL_FROM || id === DYNAMIC_BACK) return null;
  const layer = String(s.layer || 'screen').trim().toLowerCase();
  const ver = String(s.verification || 'draft').trim().toLowerCase();
  const pos = (s.position && typeof s.position === 'object')
    ? { x: Math.round(finiteNum(s.position.x, 0)), y: Math.round(finiteNum(s.position.y, 0)) }
    : null;
  const dismiss = s.dismiss ? normalizeAction(s.dismiss) : null;
  const refs = Array.isArray(s.refs)
    ? s.refs.map(normalizeScreenRef).filter(Boolean).slice(0, 12)
    : [];
  return {
    id,
    name: String(s.name || id).trim().slice(0, 80),
    layer: VALID_LAYERS.has(layer) ? layer : 'screen',
    description: String(s.description || '').trim().slice(0, 300),
    settle_sec: Math.max(0, Math.min(30, finiteNum(s.settle_sec ?? s.settleSec, 0))),
    detect: normalizeDetect(s.detect),
    ...(dismiss ? { dismiss } : {}),
    ...(pos ? { position: pos } : {}),
    refs,
    verification: VALID_VERIFICATIONS.has(ver) ? ver : 'draft',
    updated_at: String(s.updated_at || nowIso()),
  };
}

function normalizeEdge(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawFrom = String(raw.from || '').trim();
  const rawTo = String(raw.to || '').trim();
  const from = rawFrom === GLOBAL_FROM ? GLOBAL_FROM : cleanScreenId(rawFrom);
  const to = rawTo === DYNAMIC_BACK ? DYNAMIC_BACK : cleanScreenId(rawTo);
  if (!from || !to) return null;
  const action = normalizeAction(raw.action);
  if (!action) return null;
  const ver = String(raw.verification || 'draft').trim().toLowerCase();
  const avail = String(raw.availability || 'always').trim().toLowerCase();
  const possibleTargets = Array.isArray(raw.possible_targets ?? raw.possibleTargets)
    ? [...new Set((raw.possible_targets ?? raw.possibleTargets).map(cleanScreenId).filter(Boolean))]
    : [];
  const excludeFrom = Array.isArray(raw.exclude_from ?? raw.excludeFrom)
    ? [...new Set((raw.exclude_from ?? raw.excludeFrom).map(cleanScreenId).filter(Boolean))]
    : [];
  const defaultCost = from === GLOBAL_FROM ? 0.85 : (to === DYNAMIC_BACK ? 1.2 : 1.0);
  const cost = finiteNum(raw.cost, defaultCost);
  const unknownBackCost = finiteNum(raw.unknown_back_cost ?? raw.unknownBackCost, 2.5);
  const settleSec = Math.max(0, Math.min(30, finiteNum(raw.settle_sec ?? raw.settleSec, 0)));
  const rawStats = (raw.stats && typeof raw.stats === 'object') ? raw.stats : null;
  return {
    id: String(raw.id || '').trim() || newId('edge_'),
    from,
    to,
    ...(possibleTargets.length ? { possible_targets: possibleTargets } : {}),
    ...(excludeFrom.length ? { exclude_from: excludeFrom } : {}),
    cost: cost > 0 ? Math.round(cost * 100) / 100 : defaultCost,
    ...(to === DYNAMIC_BACK ? { unknown_back_cost: unknownBackCost > 0 ? Math.round(unknownBackCost * 100) / 100 : 2.5 } : {}),
    ...(settleSec > 0 ? { settle_sec: Math.round(settleSec * 100) / 100 } : {}),
    availability: VALID_AVAILABILITIES.has(avail) ? avail : 'always',
    label: String(raw.label || '').trim().slice(0, 80),
    action,
    verification: VALID_VERIFICATIONS.has(ver) ? ver : 'draft',
    ...(rawStats ? {
      stats: {
        hits: Math.max(0, Math.round(finiteNum(rawStats.hits, 0))),
        fails: Math.max(0, Math.round(finiteNum(rawStats.fails, 0))),
        avg_ms: Math.max(0, Math.round(finiteNum(rawStats.avg_ms, 0))),
        last_verified_at: String(rawStats.last_verified_at || ''),
      },
    } : {}),
    updated_at: String(raw.updated_at || nowIso()),
  };
}

function normalizeGraph(raw, { project = 'global', id = 'default' } = {}) {
  const g = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const ts = nowIso();
  const graphId = cleanSlug(g.id || id, 'default');
  const projId = cleanSlug(g.project || project, 'global');

  const sharedAnchors = {};
  if (g.shared_anchors && typeof g.shared_anchors === 'object' && !Array.isArray(g.shared_anchors)) {
    for (const [k, v] of Object.entries(g.shared_anchors)) {
      const ak = cleanSlug(k, '');
      const norm = normalizeSharedAnchor(v);
      if (ak && norm) sharedAnchors[ak] = norm;
    }
  }

  const keyBindings = {};
  if (g.key_bindings && typeof g.key_bindings === 'object' && !Array.isArray(g.key_bindings)) {
    for (const [k, v] of Object.entries(g.key_bindings)) {
      const kk = cleanSlug(k, '');
      const kv = String(v || '').trim();
      if (kk && kv) keyBindings[kk] = kv;
    }
  }

  const screens = {};
  if (g.screens && typeof g.screens === 'object' && !Array.isArray(g.screens)) {
    for (const [k, v] of Object.entries(g.screens)) {
      const norm = normalizeScreen(v, k);
      if (norm) screens[norm.id] = norm;
    }
  } else if (Array.isArray(g.screens)) {
    for (const item of g.screens) {
      const norm = normalizeScreen(item);
      if (norm) screens[norm.id] = norm;
    }
  }

  const edges = [];
  const seenEdgeIds = new Set();
  if (Array.isArray(g.edges)) {
    for (const item of g.edges) {
      const norm = normalizeEdge(item);
      if (!norm) continue;
      if (seenEdgeIds.has(norm.id)) norm.id = newId('edge_');
      seenEdgeIds.add(norm.id);
      edges.push(norm);
    }
  }

  const rawFit = String(g.coord_fit || 'edge_auto').trim().toLowerCase().replace(/-/g, '_');
  const coordFit = VALID_COORD_FITS.has(rawFit) ? rawFit : 'edge_auto';

  let boundProjects;
  if (Array.isArray(g.bound_projects)) {
    boundProjects = [...new Set(
      g.bound_projects
        .map((p) => cleanSlug(p, ''))
        .filter((p) => p && p !== 'global'),
    )];
  } else {
    // Backward compatibility: legacy graphs stored under a project folder auto-bind to that project
    boundProjects = projId && projId !== 'global' ? [projId] : [];
  }

  return {
    version: 1,
    id: graphId,
    project: projId,
    bound_projects: boundProjects,
    name: String(g.name || (graphId === 'default' ? '主界面路由图' : graphId)).trim().slice(0, 80),
    description: String(g.description || '').trim().slice(0, 400),
    reference_width: Math.max(320, Math.round(finiteNum(g.reference_width, 1920))),
    reference_height: Math.max(240, Math.round(finiteNum(g.reference_height, 1080))),
    coord_fit: coordFit,
    ...(g.layout_custom ? { layout_custom: true } : {}),
    shared_anchors: sharedAnchors,
    key_bindings: keyBindings,
    screens,
    edges,
    created_at: String(g.created_at || ts),
    updated_at: String(g.updated_at || ts),
  };
}

/**
 * Pure structural validation (Fail-Loud linting for UI Routing Graphs).
 */
function validateGraphStructure(rawGraph) {
  const graph = normalizeGraph(rawGraph);
  const errors = [];
  const warnings = [];
  const advisories = [];
  const screenIds = Object.keys(graph.screens);
  const known = new Set(screenIds);
  const anchorKeys = new Set(Object.keys(graph.shared_anchors));

  if (screenIds.length === 0) {
    warnings.push('图谱当前没有任何界面节点（screens 为空）');
  }

  // Incoming / outgoing stats for reachability & $back parent derivation
  const inParents = new Map(screenIds.map((id) => [id, new Set()]));
  const outTargets = new Map(screenIds.map((id) => [id, new Set()]));

  for (const sid of screenIds) {
    const sc = graph.screens[sid];
    if (!hasAnyPredicate(sc.detect)) {
      warnings.push(`界面「${sid}」(${sc.name}) 尚未配置识别特征 detect，运行时无法自动识别`);
    }
    const allPreds = [
      ...(sc.detect?.all || []),
      ...(sc.detect?.any || []),
      ...(sc.detect?.not || []),
    ];
    for (const pr of allPreds) {
      if (pr.kind === 'ocr_anchor' && (!pr.anchor || !anchorKeys.has(pr.anchor))) {
        errors.push(`界面「${sid}」的 ocr_anchor 引用了未定义的共享锚点「${pr.anchor || ''}」`);
      }
      if (pr.kind === 'template' && !pr.asset) {
        errors.push(`界面「${sid}」的 template 特征缺少 asset 素材名`);
      }
      if (pr.kind === 'pixels' && !pr.points) {
        errors.push(`界面「${sid}」的 pixels 特征缺少 points 取色点位`);
      }
    }
    if (sc.layer === 'base') {
      const allArr = sc.detect?.all || [];
      const anyArr = sc.detect?.any || [];
      const notArr = sc.detect?.not || [];
      if (
        allArr.length === 1
        && anyArr.length === 0
        && notArr.length === 0
        && allArr[0].kind === 'cursor_state'
        && allArr[0].expectPointerLocked === true
      ) {
        advisories.push(`底层界面「${sid}」(${sc.name}) 仅配置了单一 cursor_state(pointerLocked=true) 特征，容易与其它锁视角画面（如副本/过场瞬态）发生歧义；建议补充 1 条轻量正向 L1 特征或 not 排除条件，并搭配 confirmFrames>=2 使用`);
      }
    }
    if (sc.layer === 'modal' && !sc.dismiss) {
      const hasOut = graph.edges.some((e) => e.from === sid);
      if (!hasOut) {
        warnings.push(`弹窗节点「${sid}」未配置 dismiss 关闭动作且无出边，遇到时将无法自动关闭`);
      }
    }
  }

  for (const e of graph.edges) {
    if (e.from !== GLOBAL_FROM && !known.has(e.from)) {
      errors.push(`边「${e.id}」的起点 from="${e.from}" 不存在于 screens 中`);
      continue;
    }
    if (e.to !== DYNAMIC_BACK && !known.has(e.to)) {
      errors.push(`边「${e.id}」的终点 to="${e.to}" 不存在于 screens 中`);
      continue;
    }
    if (e.from === GLOBAL_FROM && e.to === DYNAMIC_BACK) {
      errors.push(`边「${e.id}」不允许同时设置 from="*" 与 to="$back"`);
      continue;
    }
    if (e.to === DYNAMIC_BACK && Array.isArray(e.possible_targets)) {
      for (const pt of e.possible_targets) {
        if (!known.has(pt)) {
          errors.push(`动态返回边「${e.id}」的 possible_targets 包含不存在界面「${pt}」`);
        }
      }
    }
    if (e.action?.kind === 'key' && !e.action.key && !e.action.keyRef) {
      errors.push(`边「${e.id}」的 key 动作缺少 key 或 keyRef`);
    }
    if (e.action?.kind === 'combo' && !e.action.combo && !e.action.keyRef) {
      errors.push(`边「${e.id}」的 combo 动作缺少 combo 或 keyRef`);
    }
    if (e.action?.kind === 'find_and_click' && !e.action.asset && !e.action.text && !e.action.regex) {
      errors.push(`边「${e.id}」的 find_and_click 动作必须提供 asset、text 或 regex`);
    }
    if (e.action?.kind === 'sequence' && (!Array.isArray(e.action.steps) || e.action.steps.length === 0)) {
      errors.push(`边「${e.id}」的 sequence 动作 steps 不能为空`);
    }

    if (e.from !== GLOBAL_FROM && e.to !== DYNAMIC_BACK) {
      outTargets.get(e.from)?.add(e.to);
      inParents.get(e.to)?.add(e.from);
    } else if (e.from === GLOBAL_FROM && e.to !== DYNAMIC_BACK) {
      for (const sid of screenIds) {
        const sc = graph.screens[sid];
        if (sid === e.to || sc.layer === 'modal' || sc.layer === 'transient') continue;
        if (Array.isArray(e.exclude_from) && e.exclude_from.includes(sid)) continue;
        outTargets.get(sid)?.add(e.to);
      }
    }
  }

  // Check $back edges have at least 1 resolvable candidate parent
  for (const e of graph.edges) {
    if (e.to !== DYNAMIC_BACK || !known.has(e.from)) continue;
    const explicit = Array.isArray(e.possible_targets) ? e.possible_targets.filter((t) => known.has(t) && t !== e.from) : [];
    const derived = [...(inParents.get(e.from) || [])];
    const resolved = explicit.length > 0 ? explicit : derived;
    if (resolved.length === 0) {
      warnings.push(`动态返回边「${e.id}」(${e.from} -> $back) 既无 possible_targets 也没有任何指向「${e.from}」的入边，无法推导返回目标`);
    } else {
      for (const r of resolved) outTargets.get(e.from)?.add(r);
    }
  }

  // Detect isolated screens (no in-edge and no out-edge, excluding transient/modal)
  const isolatedScreens = [];
  for (const sid of screenIds) {
    const sc = graph.screens[sid];
    if (sc.layer === 'transient' || sc.layer === 'modal') continue;
    const hasIn = (inParents.get(sid)?.size || 0) > 0
      || graph.edges.some((e) => e.from === GLOBAL_FROM && e.to === sid);
    const hasOut = (outTargets.get(sid)?.size || 0) > 0;
    if (screenIds.length > 1 && !hasIn && !hasOut) {
      isolatedScreens.push(sid);
      warnings.push(`界面「${sid}」(${sc.name}) 为孤立节点（无任何入边或出边），无法参与路由`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    advisories,
    stats: {
      screen_count: screenIds.length,
      edge_count: graph.edges.length,
      global_edge_count: graph.edges.filter((e) => e.from === GLOBAL_FROM).length,
      dynamic_back_edge_count: graph.edges.filter((e) => e.to === DYNAMIC_BACK).length,
      isolated_screens: isolatedScreens,
    },
  };
}

/**
 * Compute hub-weighted radial force-directed neural graph layout.
 * Deterministic (zero Math.random), <3ms for 60 nodes, centers the primary hub(s),
 * places 1-hop/2-hop screens in concentric orbital rings, and resolves collisions
 * with generous breathing room for bubble spheres + bottom name pills.
 */
function computeRadialForceLayout(graph, { forceAll = false } = {}) {
  const screens = graph?.screens || {};
  const ids = Object.keys(screens);
  if (ids.length === 0) return {};

  // Build undirected neighbor map + degree map for hub sizing and spring attraction
  const adj = new Map(ids.map((id) => [id, new Set()]));
  const pairSet = new Set();
  const biPairs = new Set();
  for (const e of (graph.edges || [])) {
    if (e.from === GLOBAL_FROM || !screens[e.from]) continue;
    if (e.to === DYNAMIC_BACK) {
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
      if (pairSet.has(`${e.to}|${e.from}`)) {
        biPairs.add(`${e.from}|${e.to}`);
        biPairs.add(`${e.to}|${e.from}`);
      }
      pairSet.add(`${e.from}|${e.to}`);
    }
  }

  let maxDeg = 0;
  for (const s of adj.values()) if (s.size > maxDeg) maxDeg = s.size;

  const radiusOf = (id) => {
    const sc = screens[id];
    const deg = adj.get(id)?.size || 0;
    if (sc?.layer === 'base' || (deg >= 4 && deg >= maxDeg - 1)) return 56;
    if (sc?.layer === 'modal' || sc?.layer === 'transient' || deg <= 1) return 36;
    return 44;
  };

  // Pick central hub(s): base layer screens first, otherwise highest-degree hub
  const hubs = ids.filter((id) => screens[id]?.layer === 'base');
  if (hubs.length === 0) {
    const sorted = [...ids].sort((a, b) => (adj.get(b).size - adj.get(a).size) || a.localeCompare(b));
    hubs.push(sorted[0]);
  }

  // BFS rings from center hub(s)
  const ring = new Map();
  const parentOf = new Map();
  const q = [];
  for (const h of hubs) {
    ring.set(h, 0);
    q.push(h);
  }
  while (q.length > 0) {
    const cur = q.shift();
    const d = ring.get(cur) || 0;
    for (const nb of adj.get(cur)) {
      if (!ring.has(nb)) {
        ring.set(nb, d + 1);
        parentOf.set(nb, cur);
        q.push(nb);
      }
    }
  }
  let maxRing = 0;
  for (const d of ring.values()) if (d > maxRing) maxRing = d;
  const isolated = [];
  for (const id of ids) {
    if (!ring.has(id)) {
      ring.set(id, maxRing + 1);
      isolated.push(id);
    }
  }

  // Initial radial ring coordinates (ordered by parent angle so sub-clusters stay grouped)
  const pos = new Map();
  const angleOf = new Map();
  const byRing = new Map();
  for (const id of ids) {
    const rIdx = ring.get(id) || 0;
    if (!byRing.has(rIdx)) byRing.set(rIdx, []);
    byRing.get(rIdx).push(id);
  }

  for (const [rIdx, list] of [...byRing.entries()].sort((a, b) => a[0] - b[0])) {
    if (rIdx === 0) {
      if (list.length === 1) {
        pos.set(list[0], { x: 0, y: 0 });
        angleOf.set(list[0], 0);
      } else {
        const rad = 135;
        list.forEach((id, i) => {
          const a = (i / list.length) * Math.PI * 2 - Math.PI / 2;
          pos.set(id, { x: Math.cos(a) * rad, y: Math.sin(a) * rad });
          angleOf.set(id, a);
        });
      }
    } else {
      list.sort((a, b) => {
        const pa = parentOf.get(a);
        const pb = parentOf.get(b);
        const aa = pa !== undefined && angleOf.has(pa) ? angleOf.get(pa) : 99;
        const ab = pb !== undefined && angleOf.has(pb) ? angleOf.get(pb) : 99;
        if (Math.abs(aa - ab) > 1e-4) return aa - ab;
        return a.localeCompare(b);
      });
      const baseRadius = rIdx * 235 + Math.max(0, (list.length - 6) * 20);
      const phase = rIdx % 2 === 1 ? -Math.PI / 2 : (-Math.PI / 2 + Math.PI / Math.max(3, list.length));
      list.forEach((id, i) => {
        const a = phase + (i / list.length) * Math.PI * 2;
        pos.set(id, { x: Math.cos(a) * baseRadius, y: Math.sin(a) * baseRadius });
        angleOf.set(id, a);
      });
    }
  }

  // Deterministic spring-repulsion + collision clearance passes
  const edgesList = [];
  const seenUndir = new Set();
  for (const a of ids) {
    for (const b of adj.get(a)) {
      const k = a < b ? `${a}|${b}` : `${b}|${a}`;
      if (seenUndir.has(k)) continue;
      seenUndir.add(k);
      edgesList.push([a, b, biPairs.has(`${a}|${b}`)]);
    }
  }

  const iterations = ids.length <= 2 ? 20 : 110;
  for (let iter = 0; iter < iterations; iter += 1) {
    const cool = 1 - (iter / iterations) * 0.72;
    const disp = new Map(ids.map((id) => [id, { x: 0, y: 0 }]));

    // Pairwise repulsion + strict bubble clearance
    for (let i = 0; i < ids.length; i += 1) {
      const a = ids[i];
      const pa = pos.get(a);
      const ra = radiusOf(a);
      for (let j = i + 1; j < ids.length; j += 1) {
        const b = ids[j];
        const pb = pos.get(b);
        const rb = radiusOf(b);
        let dx = pa.x - pb.x;
        let dy = pa.y - pb.y;
        let dist = Math.hypot(dx, dy);
        if (dist < 0.5) {
          dx = Math.cos(i * 1.7 + j) * 1.0;
          dy = Math.sin(i * 1.7 + j) * 1.0;
          dist = 1.0;
        }
        const ux = dx / dist;
        const uy = dy / dist;
        const minDist = ra + rb + 92;
        let push = 0;
        if (dist < minDist) {
          push = (minDist - dist) * 0.62;
        } else if (dist < minDist * 2.2) {
          push = (22000 / (dist * dist)) * cool;
        }
        if (push > 0) {
          disp.get(a).x += ux * push;
          disp.get(a).y += uy * push;
          disp.get(b).x -= ux * push;
          disp.get(b).y -= uy * push;
        }
      }
    }

    // Spring attraction along connected neural filaments
    for (const [a, b, isBi] of edgesList) {
      const pa = pos.get(a);
      const pb = pos.get(b);
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      const dist = Math.hypot(dx, dy) || 1;
      const ideal = radiusOf(a) + radiusOf(b) + (isBi ? 112 : 132);
      const delta = (dist - ideal) * 0.085 * cool;
      const ux = dx / dist;
      const uy = dy / dist;
      disp.get(a).x += ux * delta;
      disp.get(a).y += uy * delta;
      disp.get(b).x -= ux * delta;
      disp.get(b).y -= uy * delta;
    }

    // Gentle center gravity (stronger for hubs so center remains stable)
    for (const id of ids) {
      const p = pos.get(id);
      const rIdx = ring.get(id) || 0;
      const pull = rIdx === 0 ? 0.14 : (isolated.includes(id) ? 0.025 : 0.018);
      disp.get(id).x -= p.x * pull * cool;
      disp.get(id).y -= p.y * pull * cool;
    }

    for (const id of ids) {
      const d = disp.get(id);
      const mag = Math.hypot(d.x, d.y);
      const cap = 42 * cool;
      const scale = mag > cap ? (cap / mag) : 1;
      pos.get(id).x += d.x * scale;
      pos.get(id).y += d.y * scale;
    }
  }

  // Normalize top-left margin to (120, 120)
  let minX = Infinity;
  let minY = Infinity;
  for (const p of pos.values()) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
  }
  const out = {};
  for (const id of ids) {
    const existing = screens[id]?.position;
    const hasCustom = !forceAll && existing && !(existing.x === 0 && existing.y === 0 && ids.length > 1);
    if (hasCustom) {
      out[id] = { x: Math.round(existing.x), y: Math.round(existing.y) };
    } else {
      const p = pos.get(id);
      out[id] = {
        x: Math.round(p.x - minX + 120),
        y: Math.round(p.y - minY + 120),
      };
    }
  }
  return out;
}

/**
 * Populate missing UI canvas positions using the deterministic hub-weighted radial force layout.
 */
function ensureScreenPositions(graph) {
  const layout = computeRadialForceLayout(graph, { forceAll: false });
  for (const [id, p] of Object.entries(layout)) {
    if (graph.screens[id]) graph.screens[id].position = p;
  }
  return graph;
}

module.exports = {
  DYNAMIC_BACK,
  GLOBAL_FROM,
  VALID_LAYERS,
  VALID_VERIFICATIONS,
  VALID_AVAILABILITIES,
  VALID_PREDICATE_KINDS,
  VALID_ACTION_KINDS,
  VALID_COORD_FITS,
  VALID_LAYOUT_ANCHORS,
  cleanSlug,
  cleanScreenId,
  normalizePredicate,
  normalizeDetect,
  hasAnyPredicate,
  normalizeAction,
  normalizeScreen,
  normalizeEdge,
  normalizeGraph,
  validateGraphStructure,
  computeRadialForceLayout,
  ensureScreenPositions,
};
