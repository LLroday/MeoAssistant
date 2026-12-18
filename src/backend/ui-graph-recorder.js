'use strict';

/**
 * GAP-108 P2: Interactive Follow-Hand & Manual-Gate UI Graph Recorder (`ui-graph-recorder.js`)
 *
 * Strictly domain-agnostic interactive UI graph builder:
 *   1. Listens to real user mouse/key interactions on the target window via native winhelper
 *      (`get_key_states` + `cursor_state` + `capture_client` + `grid_stats`), ALWAYS releasing
 *      every transient captureId in `finally` (GAP-107).
 *   2. Rejects transient black/white/monochrome fade cutscenes (`analyzeFrameQuality` / `isTransientBlankFrame`).
 *   3. Supports two complementary modes on one unified state machine:
 *      - `auto` (Follow-Hand): non-blocking 22Hz input tracking + adaptive stability polling
 *        (requires 2 consecutive settled non-blank frames, up to `maxSettleMs`, default 8s) +
 *        deferred long-load link completion so 10-30s loading screens NEVER break edges.
 *      - `manual` (Step-Capture / Manual-Gate): silently remembers the last real user action on
 *        the target window; user presses capture hotkey (`F7`) once the page has cleanly loaded
 *        to snapshot & auto-link `prevScreen --(lastAction)--> currentScreen`, `Shift+F7` for a
 *        standalone branch anchor, and `Shift+F6` to undo the last step.
 *   4. Displays live non-intrusive Win32 click-through HUD while recording (hidden on stop/shutdown).
 *   5. On stop, runs deterministic `synthesizeRecordedGraph()` to deduplicate screens, promote
 *      `$back` multi-parent close buttons & global `*` shortcuts, calibrate `settle_sec`, and
 *      synthesize zero-collision L1+L2 discriminative features.
 */

const { nowIso, newId } = require('../shared/util');
const { unprojectAnchoredPoint } = require('../engine/coord-space');
const {
  DYNAMIC_BACK,
  GLOBAL_FROM,
  cleanSlug,
  cleanScreenId,
  normalizeGraph,
  ensureScreenPositions,
} = require('../shared/ui-graph-schema');

const BASE_TRACKED_KEYS = [
  'mouse_left', 'mouse_right',
  'escape', 'tab', 'enter', 'space', 'backspace',
  'm', 'b', 'i', 'c', 'j', 'k', 'g', 'e', 'f', 'v', 'p', 'u', 'n', 'h',
  'f1', 'f2', 'f3', 'f4', 'f5',
];

const DEFAULT_TITLE_REGION = '48,14,420,72';

function rgbHex(r, g, b) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)));
  return `#${clamp(r).toString(16).padStart(2, '0')}${clamp(g).toString(16).padStart(2, '0')}${clamp(b).toString(16).padStart(2, '0')}`;
}

function gridDistance(cellsA, cellsB) {
  if (!Array.isArray(cellsA) || !Array.isArray(cellsB) || cellsA.length === 0 || cellsA.length !== cellsB.length) {
    return 999;
  }
  let sum = 0;
  for (let i = 0; i < cellsA.length; i += 1) {
    const a = cellsA[i];
    const b = cellsB[i];
    sum += (
      Math.abs((a.meanR || 0) - (b.meanR || 0))
      + Math.abs((a.meanG || 0) - (b.meanG || 0))
      + Math.abs((a.meanB || 0) - (b.meanB || 0))
    ) / 3;
  }
  return sum / cellsA.length;
}

/**
 * Analyze 12x8 grid statistics to detect transient black/white fade cutscenes or solid loading curtains.
 * Dark-themed UIs keep rich spatial luminance variance (buttons/icons/text), whereas true fades /
 * black cutscenes have very low mean luminance AND low cross-cell variance.
 */
function analyzeFrameQuality(cells) {
  if (!Array.isArray(cells) || cells.length === 0) {
    return { blank: false, reason: '', meanLuma: 0, lumaStd: 0, colorStd: 0, darkRatio: 0, brightRatio: 0 };
  }
  const n = cells.length;
  let sumL = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let darkCount = 0;
  let brightCount = 0;
  for (let i = 0; i < n; i += 1) {
    const c = cells[i];
    const r = Number(c.meanR || 0);
    const g = Number(c.meanG || 0);
    const b = Number(c.meanB || 0);
    const l = c.luma !== undefined ? Number(c.luma) : (0.299 * r + 0.587 * g + 0.114 * b);
    sumL += l;
    sumR += r;
    sumG += g;
    sumB += b;
    if (l < 16) darkCount += 1;
    if (l > 242) brightCount += 1;
  }
  const meanLuma = sumL / n;
  const meanR = sumR / n;
  const meanG = sumG / n;
  const meanB = sumB / n;
  let varL = 0;
  let colorDev = 0;
  for (let i = 0; i < n; i += 1) {
    const c = cells[i];
    const r = Number(c.meanR || 0);
    const g = Number(c.meanG || 0);
    const b = Number(c.meanB || 0);
    const l = c.luma !== undefined ? Number(c.luma) : (0.299 * r + 0.587 * g + 0.114 * b);
    const dl = l - meanLuma;
    varL += dl * dl;
    colorDev += (Math.abs(r - meanR) + Math.abs(g - meanG) + Math.abs(b - meanB)) / 3;
  }
  const lumaStd = Math.sqrt(varL / n);
  const colorStd = colorDev / n;
  const darkRatio = darkCount / n;
  const brightRatio = brightCount / n;

  let reason = '';
  if (meanLuma < 14 || (darkRatio >= 0.88 && lumaStd < 12)) {
    reason = 'black_fade';
  } else if (meanLuma > 244 || (brightRatio >= 0.90 && lumaStd < 10)) {
    reason = 'white_fade';
  } else if (lumaStd < 4.5 && colorStd < 5.5) {
    reason = 'monochrome_curtain';
  }

  return {
    blank: Boolean(reason),
    reason,
    meanLuma: Number(meanLuma.toFixed(1)),
    lumaStd: Number(lumaStd.toFixed(1)),
    colorStd: Number(colorStd.toFixed(1)),
    darkRatio: Number(darkRatio.toFixed(3)),
    brightRatio: Number(brightRatio.toFixed(3)),
  };
}

function isTransientBlankFrame(cells) {
  return analyzeFrameQuality(cells).blank;
}

function extractMainKeyFromCombo(combo) {
  const raw = String(combo || '').trim();
  if (!raw) return '';
  const parts = raw.split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (!['ctrl', 'control', 'shift', 'alt', 'win', 'meta'].includes(parts[i])) {
      return parts[i];
    }
  }
  return '';
}

function computeTrackedKeys(hotkeysCfg = null) {
  const excluded = new Set(['f6', 'f7', 'f8', 'f9', 'f10']);
  if (hotkeysCfg && typeof hotkeysCfg === 'object') {
    for (const [k, v] of Object.entries(hotkeysCfg)) {
      if (k === 'enabled' || typeof v !== 'string') continue;
      // Only exclude unmodified single-key global hotkeys (e.g. F6, F7, F8) from tracked nav keys
      if (!v.includes('+')) {
        const main = extractMainKeyFromCombo(v);
        if (main) excluded.add(main);
      }
    }
  }
  return BASE_TRACKED_KEYS.filter((k) => !excluded.has(k));
}

function normalizeTitleText(raw) {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\p{L}\p{N}\u4e00-\u9fa5 _-]/gu, '')
    .trim()
    .slice(0, 24);
}

function actionSignature(action, refW = 1920, refH = 1080) {
  if (!action || typeof action !== 'object') return 'none';
  if (action.kind === 'click' || action.kind === 'double_click' || action.kind === 'long_press') {
    // Quantize clicks into ~24px buckets so slight hand jitter on the same button merges cleanly
    const qx = Math.round((Number(action.x || 0) / Math.max(1, refW)) * 80);
    const qy = Math.round((Number(action.y || 0) / Math.max(1, refH)) * 45);
    return `${action.kind}:${action.button || 'left'}@${qx},${qy}`;
  }
  if (action.kind === 'key') return `key:${String(action.key || action.keyRef || '').toLowerCase()}`;
  if (action.kind === 'combo') return `combo:${String(action.combo || action.keyRef || '').toLowerCase()}`;
  if (action.kind === 'drag_swipe') {
    const dx = Math.round(((action.x2 || 0) - (action.x1 || 0)) / 80);
    const dy = Math.round(((action.y2 || 0) - (action.y1 || 0)) / 80);
    return `drag:${dx},${dy}`;
  }
  return `${action.kind}:${JSON.stringify(action)}`;
}

function actionHumanLabel(action) {
  if (!action) return '';
  if (action.kind === 'key') return `按 ${String(action.key || action.keyRef || '').toUpperCase()}`;
  if (action.kind === 'combo') return `组合键 ${action.combo || action.keyRef || ''}`;
  if (action.kind === 'click') return `点击 (${action.x},${action.y})`;
  if (action.kind === 'double_click') return `双击 (${action.x},${action.y})`;
  if (action.kind === 'long_press') return `长按 (${action.x},${action.y}) ${action.holdMs || 700}ms`;
  if (action.kind === 'drag_swipe') return `滑动 (${action.x1},${action.y1})→(${action.x2},${action.y2})`;
  return action.kind;
}

function isLikelyCloseButton(action, refW = 1920, refH = 1080) {
  if (!action) return false;
  if (action.kind === 'key' && String(action.key || '').toLowerCase() === 'escape') return true;
  if (action.kind === 'click') {
    const rx = Number(action.x || 0) / Math.max(1, refW);
    const ry = Number(action.y || 0) / Math.max(1, refH);
    // Top-right close X OR top-left back arrow
    return (rx >= 0.84 && ry <= 0.14) || (rx <= 0.12 && ry <= 0.12);
  }
  return false;
}

/**
 * Pick top-K discriminative grid cells for cluster `targetIdx` against all other clusters.
 * Returns L1 `color_ratio` predicates guaranteed to maximize RGB separation against other screens.
 */
function pickDiscriminativeColorPredicates(clusters, targetIdx, refW, refH) {
  const target = clusters[targetIdx];
  if (!target?.repGrid || !Array.isArray(target.repGrid) || target.repGrid.length === 0) return [];
  const others = clusters.filter((_, i) => i !== targetIdx && Array.isArray(clusters[i].repGrid) && clusters[i].repGrid.length === target.repGrid.length);
  if (others.length === 0) {
    // Single screen: pick 2 mid-frame non-dark cells
    const picked = target.repGrid.filter((c) => (c.luma || 0) > 25).slice(0, 2);
    return picked.map((c) => ({
      kind: 'color_ratio',
      region: `${Math.round(c.x * refW / Math.max(1, target.width))},${Math.round(c.y * refH / Math.max(1, target.height))},${Math.max(12, Math.round(c.w * refW / Math.max(1, target.width)))},${Math.max(12, Math.round(c.h * refH / Math.max(1, target.height)))}`,
      color: rgbHex(c.meanR, c.meanG, c.meanB),
      tolerance: 32,
      minRatio: 0.15,
    }));
  }

  const scored = [];
  for (let ci = 0; ci < target.repGrid.length; ci += 1) {
    const tc = target.repGrid[ci];
    let minOtherDist = Infinity;
    for (const oc of others) {
      const cell = oc.repGrid[ci];
      const d = Math.max(
        Math.abs((tc.meanR || 0) - (cell.meanR || 0)),
        Math.abs((tc.meanG || 0) - (cell.meanG || 0)),
        Math.abs((tc.meanB || 0) - (cell.meanB || 0)),
      );
      if (d < minOtherDist) minOtherDist = d;
    }
    scored.push({ cell: tc, margin: minOtherDist });
  }
  scored.sort((a, b) => b.margin - a.margin);

  const chosen = scored.filter((s) => s.margin >= 28).slice(0, 2);
  if (chosen.length === 0 && scored.length > 0 && scored[0].margin >= 14) {
    chosen.push(scored[0]);
  }
  const scaleX = refW / Math.max(1, target.width || refW);
  const scaleY = refH / Math.max(1, target.height || refH);
  return chosen.map(({ cell, margin }) => {
    const tol = Math.max(16, Math.min(36, Math.floor(margin * 0.45)));
    return {
      kind: 'color_ratio',
      region: `${Math.round(cell.x * scaleX)},${Math.round(cell.y * scaleY)},${Math.max(16, Math.round(cell.w * scaleX))},${Math.max(16, Math.round(cell.h * scaleY))}`,
      color: rgbHex(cell.meanR, cell.meanG, cell.meanB),
      tolerance: tol,
      minRatio: 0.12,
    };
  });
}

/**
 * Pure deterministic graph synthesis from recorded transition samples & standalone manual snapshots.
 * Exported separately so unit tests can verify clustering, blank-frame filtering, `$back` detection,
 * global shortcuts, settle calibration, and discriminative feature synthesis offline.
 *
 * @param {Array<{ pre: Snapshot, post: Snapshot, action: ActionSpec, elapsedMs?: number, sawBlank?: boolean }>} samples
 * @param {object} [opts]
 */
function synthesizeRecordedGraph(samples = [], opts = {}) {
  const refW = Math.max(320, Math.round(Number(opts.reference_width || 1920)));
  const refH = Math.max(240, Math.round(Number(opts.reference_height || 1080)));
  const clusterThreshold = Number(opts.clusterThreshold || 12.5);
  const titleRegion = String(opts.titleRegion || DEFAULT_TITLE_REGION);
  const existingGraph = opts.existingGraph ? normalizeGraph(opts.existingGraph) : null;
  const standaloneSnaps = Array.isArray(opts.standaloneSnaps) ? opts.standaloneSnaps : [];
  const skipBlankFilter = Boolean(opts.allowBlankFrames);

  const clusters = [];
  const usedIds = new Set(existingGraph ? Object.keys(existingGraph.screens) : []);
  let filteredBlankSamples = 0;

  // Seed virtual clusters from existing screens that have title OCR predicates so we merge cleanly
  const existingTitleMap = new Map();
  if (existingGraph) {
    for (const sc of Object.values(existingGraph.screens)) {
      const preds = [...(sc.detect?.all || []), ...(sc.detect?.any || [])];
      const ocrPred = preds.find((p) => (p.kind === 'ocr_anchor' || p.kind === 'ocr') && (p.includes || p.exact));
      if (ocrPred) {
        const key = normalizeTitleText(ocrPred.exact || ocrPred.includes).toLowerCase();
        if (key) existingTitleMap.set(key, sc.id);
      }
    }
  }

  function allocateScreenId(snap, idx) {
    const normTitle = normalizeTitleText(snap.label || snap.titleText);
    if (normTitle && existingTitleMap.has(normTitle.toLowerCase())) {
      return existingTitleMap.get(normTitle.toLowerCase());
    }
    if (snap.cursorLocked) {
      if (!usedIds.has('overworld') && !existingGraph?.screens?.overworld) {
        usedIds.add('overworld');
        return 'overworld';
      }
      if (existingGraph?.screens?.overworld) return 'overworld';
    }
    const asciiSlug = normTitle.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase().slice(0, 24);
    const base = asciiSlug || `screen_${idx + 1}`;
    let cand = cleanScreenId(base) || `screen_${idx + 1}`;
    let n = 2;
    while (usedIds.has(cand)) {
      cand = `${base}_${n++}`;
    }
    usedIds.add(cand);
    return cand;
  }

  function findOrCreateCluster(snap) {
    if (!snap) return null;
    if (!skipBlankFilter && !snap.forceBlank && Array.isArray(snap.grid) && snap.grid.length > 0) {
      const q = analyzeFrameQuality(snap.grid);
      const hasSemanticSignal = Boolean(normalizeTitleText(snap.label || snap.titleText) || snap.cursorLocked);
      if (q.blank && (q.reason === 'black_fade' || q.reason === 'white_fade' || !hasSemanticSignal)) {
        return null;
      }
    }
    const snapTitle = normalizeTitleText(snap.label || snap.titleText);
    const snapLocked = Boolean(snap.cursorLocked);

    let bestIdx = -1;
    let bestDist = Infinity;

    for (let i = 0; i < clusters.length; i += 1) {
      const c = clusters[i];
      if (c.cursorLocked !== snapLocked) continue;
      if (snapTitle && c.titleText && snapTitle.toLowerCase() === c.titleText.toLowerCase()) {
        c.samples.push(snap);
        return c;
      }
      const dist = gridDistance(snap.grid, c.repGrid);
      if (dist <= clusterThreshold && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      const c = clusters[bestIdx];
      c.samples.push(snap);
      if (!c.titleText && snapTitle) c.titleText = snapTitle;
      return c;
    }

    const id = allocateScreenId(snap, clusters.length);
    const existingSc = existingGraph?.screens?.[id] || null;
    const cluster = {
      id,
      name: existingSc?.name || snapTitle || (snapLocked ? '主场景' : `界面 ${clusters.length + 1}`),
      layer: existingSc?.layer || (snapLocked ? 'base' : 'screen'),
      cursorLocked: snapLocked,
      titleText: snapTitle,
      width: snap.width || refW,
      height: snap.height || refH,
      repGrid: snap.grid || [],
      samples: [snap],
      reusedExisting: Boolean(existingSc),
      maxIncomingSettleSec: 0.3,
    };
    clusters.push(cluster);
    return cluster;
  }

  // 0) Include standalone manual snapshots first so manual start/branch anchors exist even without edges
  for (const snap of standaloneSnaps) {
    const c = findOrCreateCluster(snap);
    if (!c && snap) filteredBlankSamples += 1;
  }

  // 1) Map every transition sample (pre -> post) onto deduplicated screen clusters
  const observedTransitions = [];
  for (const s of (Array.isArray(samples) ? samples : [])) {
    if (!s?.pre || !s?.post || !s?.action) continue;
    const fromC = findOrCreateCluster(s.pre);
    const toC = findOrCreateCluster(s.post);
    if (!fromC || !toC) {
      filteredBlankSamples += 1;
      continue;
    }
    if (fromC.id === toC.id) continue;
    const elapsedMs = Math.max(0, Number(s.elapsedMs || 0));
    const observedSettleSec = s.sawBlank || elapsedMs > 1200
      ? Number(Math.max(0.5, Math.min(6.0, elapsedMs / 1000)).toFixed(2))
      : 0.3;
    if (observedSettleSec > toC.maxIncomingSettleSec) {
      toC.maxIncomingSettleSec = observedSettleSec;
    }
    observedTransitions.push({
      from: fromC.id,
      to: toC.id,
      action: s.action,
      sig: actionSignature(s.action, refW, refH),
      elapsedMs,
      settleSec: observedSettleSec,
    });
  }

  // 2) Detect global shortcuts (same key/combo used from >= 2 distinct non-modal screens to reach the SAME target)
  const keyTargetSources = new Map(); // "keySig|to" -> Set(from)
  for (const t of observedTransitions) {
    if (t.action.kind !== 'key' && t.action.kind !== 'combo') continue;
    if (String(t.action.key || '').toLowerCase() === 'escape') continue;
    const k = `${t.sig}|${t.to}`;
    if (!keyTargetSources.has(k)) keyTargetSources.set(k, { sig: t.sig, to: t.to, action: t.action, froms: new Set() });
    keyTargetSources.get(k).froms.add(t.from);
  }
  const promotedGlobalKeys = new Map(); // "sig|to" -> entry
  for (const [k, entry] of keyTargetSources.entries()) {
    if (entry.froms.size >= 2) {
      promotedGlobalKeys.set(k, entry);
    }
  }

  // 3) Group transitions by (from, actionSig) to detect `$back` multi-parent close buttons!
  const byFromSig = new Map(); // "from|sig" -> { from, sig, action, targets: Set, count, elapsedSum, maxSettleSec }
  for (const t of observedTransitions) {
    if (promotedGlobalKeys.has(`${t.sig}|${t.to}`)) continue;
    const key = `${t.from}|${t.sig}`;
    if (!byFromSig.has(key)) {
      byFromSig.set(key, {
        from: t.from, sig: t.sig, action: t.action, targets: new Set(), count: 0, elapsedSum: 0, maxSettleSec: 0.3,
      });
    }
    const g = byFromSig.get(key);
    g.targets.add(t.to);
    g.count += 1;
    g.elapsedSum += t.elapsedMs;
    if (t.settleSec > g.maxSettleSec) g.maxSettleSec = t.settleSec;
  }

  // Track incoming parents per screen to also recognize single-observed close buttons on multi-parent screens
  const incomingParents = new Map();
  for (const g of byFromSig.values()) {
    if (g.targets.size === 1) {
      const [onlyTo] = [...g.targets];
      if (!incomingParents.has(onlyTo)) incomingParents.set(onlyTo, new Set());
      incomingParents.get(onlyTo).add(g.from);
    }
  }

  // 4) Build synthesized screens + discriminative features
  const titleFreq = new Map();
  for (const c of clusters) {
    if (c.titleText) {
      const k = c.titleText.toLowerCase();
      titleFreq.set(k, (titleFreq.get(k) || 0) + 1);
    }
  }
  const cursorLockedCount = clusters.filter((c) => c.cursorLocked).length;

  let needSharedTitleAnchor = false;
  const synthesizedScreens = {};
  const screenRefsToSave = {}; // screenId -> [{ base64, width, height, cursor_locked }]

  for (let i = 0; i < clusters.length; i += 1) {
    const c = clusters[i];
    const allPreds = [];
    if (c.cursorLocked) {
      allPreds.push({ kind: 'cursor_state', expectPointerLocked: true });
    } else if (cursorLockedCount > 0) {
      allPreds.push({ kind: 'cursor_state', expectPointerLocked: false });
    }

    const uniqueTitle = c.titleText && (titleFreq.get(c.titleText.toLowerCase()) === 1);
    if (uniqueTitle) {
      needSharedTitleAnchor = true;
      allPreds.push({ kind: 'ocr_anchor', anchor: 'title_bar', includes: c.titleText });
    }

    // Add discriminative L1 color cells if cursor_state alone doesn't uniquely identify this screen
    if (!(c.cursorLocked && cursorLockedCount === 1) && !uniqueTitle) {
      const colorPreds = pickDiscriminativeColorPredicates(clusters, i, refW, refH);
      allPreds.push(...colorPreds);
    }

    const existingSc = existingGraph?.screens?.[c.id] || null;
    synthesizedScreens[c.id] = existingSc ? {
      ...existingSc,
      settle_sec: Math.max(Number(existingSc.settle_sec || 0.3), c.maxIncomingSettleSec || 0.3),
      updated_at: nowIso(),
    } : {
      id: c.id,
      name: c.name,
      layer: c.layer,
      settle_sec: Number((c.maxIncomingSettleSec || 0.3).toFixed(2)),
      detect: { all: allPreds },
      verification: 'recorded',
      updated_at: nowIso(),
    };

    const refCandidates = c.samples
      .filter((s) => s.refBase64)
      .slice(0, 2)
      .map((s) => ({
        base64: s.refBase64,
        width: s.width || refW,
        height: s.height || refH,
        cursor_locked: Boolean(s.cursorLocked),
        note: s.manual ? '手动打点采集' : '跟手录图自动采集',
      }));
    if (refCandidates.length > 0) screenRefsToSave[c.id] = refCandidates;
  }

  // 5) Build synthesized edges (global, dynamic $back, deterministic)
  const synthesizedEdges = [];
  for (const entry of promotedGlobalKeys.values()) {
    synthesizedEdges.push({
      id: newId('edge_'),
      from: GLOBAL_FROM,
      to: entry.to,
      cost: 0.85,
      availability: 'always',
      label: `全局快捷 · ${actionHumanLabel(entry.action)}`,
      action: entry.action,
      verification: 'recorded',
      updated_at: nowIso(),
    });
  }

  for (const g of byFromSig.values()) {
    const targets = [...g.targets];
    const parentCount = incomingParents.get(g.from)?.size || 0;
    const isDynamicBack = targets.length >= 2
      || (targets.length === 1 && parentCount >= 2 && isLikelyCloseButton(g.action, refW, refH) && incomingParents.get(g.from)?.has(targets[0]));
    const edgeSettle = g.maxSettleSec > 0.35 ? g.maxSettleSec : undefined;

    if (isDynamicBack) {
      const possible = [...new Set([...targets, ...(incomingParents.get(g.from) || [])])].filter((t) => t !== g.from);
      synthesizedEdges.push({
        id: newId('edge_'),
        from: g.from,
        to: DYNAMIC_BACK,
        possible_targets: possible,
        cost: 1.2,
        unknown_back_cost: 2.5,
        ...(edgeSettle ? { settle_sec: edgeSettle } : {}),
        availability: 'always',
        label: `返回 ($back) · ${actionHumanLabel(g.action)}`,
        action: g.action,
        verification: 'recorded',
        updated_at: nowIso(),
      });
    } else {
      synthesizedEdges.push({
        id: newId('edge_'),
        from: g.from,
        to: targets[0],
        cost: g.action.kind === 'drag_swipe' || g.action.kind === 'long_press' ? 1.5 : 1.0,
        ...(edgeSettle ? { settle_sec: edgeSettle } : {}),
        availability: 'always',
        label: actionHumanLabel(g.action),
        action: g.action,
        verification: 'recorded',
        updated_at: nowIso(),
      });
    }
  }

  // 6) Merge with existing graph if provided (deduplicating identical (from, to, sig) edges)
  const mergedScreens = { ...(existingGraph?.screens || {}), ...synthesizedScreens };
  const mergedEdges = [...(existingGraph?.edges || [])];
  const existingEdgeSigs = new Set(
    mergedEdges.map((e) => `${e.from}|${e.to}|${actionSignature(e.action, refW, refH)}`),
  );
  let addedEdges = 0;
  for (const ne of synthesizedEdges) {
    const esig = `${ne.from}|${ne.to}|${actionSignature(ne.action, refW, refH)}`;
    if (existingEdgeSigs.has(esig)) continue;
    existingEdgeSigs.add(esig);
    mergedEdges.push(ne);
    addedEdges += 1;
  }

  const sharedAnchors = { ...(existingGraph?.shared_anchors || {}) };
  if (needSharedTitleAnchor && !sharedAnchors.title_bar) {
    sharedAnchors.title_bar = { kind: 'ocr', region: titleRegion, scale: 2 };
  }

  const graph = ensureScreenPositions(normalizeGraph({
    ...(existingGraph || {}),
    id: existingGraph?.id || opts.graph_id || 'default',
    project: existingGraph?.project || opts.project || 'global',
    reference_width: existingGraph?.reference_width || refW,
    reference_height: existingGraph?.reference_height || refH,
    shared_anchors: sharedAnchors,
    screens: mergedScreens,
    edges: mergedEdges,
    updated_at: nowIso(),
  }, { project: opts.project || 'global', id: opts.graph_id || 'default' }));

  const newScreens = clusters.filter((c) => !c.reusedExisting).map((c) => c.id);
  const dynamicBackEdges = synthesizedEdges.filter((e) => e.to === DYNAMIC_BACK).length;
  const globalEdges = synthesizedEdges.filter((e) => e.from === GLOBAL_FROM).length;

  return {
    graph,
    screenRefsToSave,
    summary: {
      observed_transitions: observedTransitions.length,
      clusters_found: clusters.length,
      new_screens: newScreens,
      added_edges: addedEdges,
      dynamic_back_edges: dynamicBackEdges,
      global_edges: globalEdges,
      filtered_blank_samples: filteredBlankSamples,
    },
  };
}

function createUiGraphRecorder({ uiGraphStore, winhelper, configStore = null, ocrFn = null, broadcast = null } = {}) {
  let active = null;

  function getHotkeyLabels() {
    const hk = configStore?.getSettings?.()?.hotkeys || {};
    return {
      toggle: hk.toggle_uigraph_record || 'F6',
      capture: hk.uigraph_capture_screen || 'F7',
      standalone: hk.uigraph_capture_standalone || 'Shift+F7',
      undo: hk.uigraph_undo_step || 'Shift+F6',
    };
  }

  function status() {
    const hotkeys = getHotkeyLabels();
    if (!active) {
      return {
        recording: false,
        available: Boolean(winhelper && uiGraphStore),
        mode: 'auto',
        state: 'idle',
        project: '',
        graph_id: '',
        window_title: '',
        transitions_captured: 0,
        standalone_captured: 0,
        ignored_noops: 0,
        ignored_blanks: 0,
        pending_wait_ms: 0,
        deferred_pending: false,
        last_action_label: '',
        recent_events: [],
        elapsed_ms: 0,
        hotkeys,
      };
    }
    let state = 'ready';
    let pendingWaitMs = 0;
    if (active.pending) {
      pendingWaitMs = Date.now() - active.pending.startedAt;
      state = active.pending.sawBlank ? 'waiting_blank_fade' : 'settling';
    } else if (active.deferredPending) {
      pendingWaitMs = Date.now() - active.deferredPending.startedAt;
      state = 'waiting_long_load';
    }
    return {
      recording: true,
      available: true,
      mode: active.mode,
      state,
      project: active.project,
      graph_id: active.graphId,
      window_title: active.windowTitle,
      hwnd: active.hwnd,
      max_settle_ms: active.maxSettleMs,
      transitions_captured: active.samples.length,
      standalone_captured: active.standaloneSnaps.length,
      ignored_noops: active.ignoredNoops,
      ignored_blanks: active.ignoredBlanks,
      pending_wait_ms: pendingWaitMs,
      deferred_pending: Boolean(active.deferredPending),
      last_action_label: active.lastManualAction ? actionHumanLabel(active.lastManualAction.action) : '',
      recent_events: active.recentEvents.slice(-6),
      elapsed_ms: Date.now() - active.startedAt,
      hotkeys,
    };
  }

  function pushEvent(s, text, level = 'info') {
    s.recentEvents.push({ ts: Date.now(), text, level });
    if (s.recentEvents.length > 24) s.recentEvents.splice(0, s.recentEvents.length - 24);
  }

  function updateHud(s, notice = '', color = '') {
    if (!winhelper || !s || s.stopping) return;
    const hk = getHotkeyLabels();
    const modeLabel = s.mode === 'manual' ? '手动打点' : '自动跟手';
    const counts = `${s.samples.length} 边 / ${s.standaloneSnaps.length} 锚点`;
    let line2 = notice;
    let accent = color || (s.mode === 'manual' ? '#0891b2' : '#7c5cff');
    if (!line2) {
      if (s.pending) {
        const sec = ((Date.now() - s.pending.startedAt) / 1000).toFixed(1);
        line2 = s.pending.sawBlank
          ? `⏳ 过滤黑屏/过场中 (${sec}s)... 可按 ${hk.capture} 强制确认`
          : `⏳ 等待画面稳定 (${sec}s)...`;
        accent = '#f59e0b';
      } else if (s.deferredPending) {
        const sec = ((Date.now() - s.deferredPending.startedAt) / 1000).toFixed(1);
        line2 = `⏳ 长加载待补链 (${sec}s)，就绪自动连接或按 ${hk.capture} 确认`;
        accent = '#f59e0b';
      } else if (s.mode === 'manual') {
        const act = s.lastManualAction ? `已记操作: ${actionHumanLabel(s.lastManualAction.action)}` : '等待操作后按打点键';
        line2 = `${act} | ${hk.capture}打点 · ${hk.standalone}独立 · ${hk.undo}撤销 · ${hk.toggle}结束`;
      } else {
        line2 = `操作页面即自动连边 | ${hk.capture}手动确认 · ${hk.undo}撤销 · ${hk.toggle}结束`;
      }
    }
    const text = `[界面录图 · ${modeLabel}] ${counts}\n${line2}`;
    void winhelper.call('hud_update', { text, color: accent, ttlMs: 12000, anchor: 'top-center' }, 1500).catch(() => {});
  }

  function hideHud() {
    if (!winhelper) return;
    void winhelper.call('hud_hide', {}, 1500).catch(() => {});
  }

  function emitStatus(hudNotice = '', hudColor = '') {
    try { broadcast?.({ type: 'ui_graph_recorder_status', status: status() }); } catch { /* ignore */ }
    if (active && !active.stopping) {
      updateHud(active, hudNotice, hudColor);
    }
  }

  async function captureSnapshot(s, { withOcr = true, withPreview = true } = {}) {
    let capId = 0;
    try {
      const cap = await winhelper.call('capture_client', {
        hwnd: s.hwnd,
        mode: s.captureMode,
        encode: withPreview,
        maxWidth: 1280,
        format: 'jpeg',
        quality: 80,
      }, 6000);
      capId = Number(cap?.captureId || 0);
      if (capId <= 0) return null;

      const [gridRes, curRes] = await Promise.all([
        winhelper.call('grid_stats', { captureId: capId, cols: 12, rows: 8, step: 4 }, 4000).catch(() => null),
        winhelper.call('cursor_state', { hwnd: s.hwnd }, 2000).catch(() => null),
      ]);

      const grid = Array.isArray(gridRes?.cells) ? gridRes.cells : [];
      const quality = analyzeFrameQuality(grid);

      let titleText = '';
      if (withOcr && !quality.blank && typeof ocrFn === 'function' && !curRes?.pointerLocked) {
        try {
          const sx = Number(cap.width || s.refW) / s.refW;
          const sy = Number(cap.height || s.refH) / s.refH;
          const [rx, ry, rw, rh] = DEFAULT_TITLE_REGION.split(',').map(Number);
          const physReg = `${Math.round(rx * sx)},${Math.round(ry * sy)},${Math.max(16, Math.round(rw * sx))},${Math.max(16, Math.round(rh * sy))}`;
          const lines = await ocrFn(capId, physReg, { scale: 2 });
          if (Array.isArray(lines) && lines.length > 0) {
            titleText = normalizeTitleText(lines.map((l) => l.text).join(' '));
          }
        } catch { /* non-fatal */ }
      }

      return {
        ts: Date.now(),
        width: Number(cap.width || s.clientW),
        height: Number(cap.height || s.clientH),
        grid,
        quality,
        cursorLocked: Boolean(curRes?.pointerLocked),
        titleText,
        refBase64: withPreview ? (cap.png || '') : '',
      };
    } catch {
      return null;
    } finally {
      // GAP-107 mandatory capture release!
      if (capId > 0) {
        void winhelper.call('release_capture', { captureId: capId }, 2000).catch(() => {});
      }
    }
  }

  function hasMeaningfulChange(snapA, snapB, threshold = 4.2) {
    if (!snapA || !snapB) return false;
    if (Boolean(snapA.cursorLocked) !== Boolean(snapB.cursorLocked)) return true;
    return gridDistance(snapA.grid, snapB.grid) >= threshold;
  }

  function commitTransition(s, preSnap, postSnap, action, { elapsedMs = 0, sawBlank = false, manual = false, deferred = false } = {}) {
    const sample = {
      pre: preSnap,
      post: postSnap,
      action,
      elapsedMs: Math.max(0, Math.round(elapsedMs)),
      sawBlank: Boolean(sawBlank),
      manual: Boolean(manual),
    };
    s.samples.push(sample);
    s.history.push({ kind: 'sample', prevStable: s.lastStableSnap, prevCaptured: s.lastCapturedSnap });
    s.lastStableSnap = postSnap;
    s.lastCapturedSnap = postSnap;
    s.lastIdleSnap = postSnap;
    const tag = deferred ? '长加载补链' : (manual ? '手动连边' : '自动连边');
    const secStr = elapsedMs >= 1000 ? ` · ${(elapsedMs / 1000).toFixed(1)}s` : '';
    const msg = `✅ ${tag} #${s.samples.length}: ${actionHumanLabel(action)}${postSnap.titleText ? ` → ${postSnap.titleText}` : ''}${secStr}`;
    pushEvent(s, msg, 'success');
    emitStatus(msg, '#16a34a');
    return sample;
  }

  function commitStandalone(s, snap, { manual = true } = {}) {
    s.standaloneSnaps.push(snap);
    s.history.push({ kind: 'standalone', prevStable: s.lastStableSnap, prevCaptured: s.lastCapturedSnap });
    s.lastStableSnap = snap;
    s.lastCapturedSnap = snap;
    s.lastIdleSnap = snap;
    const msg = `📍 记录界面锚点 #${s.standaloneSnaps.length}${snap.titleText ? `: ${snap.titleText}` : (snap.cursorLocked ? ': 主场景' : '')}`;
    pushEvent(s, msg, 'info');
    emitStatus(msg, '#0891b2');
    return snap;
  }

  async function pollPendingSettle(s) {
    const p = s.pending;
    if (!active || active !== s || s.stopping || !p || p.polling) return;
    p.polling = true;
    try {
      const now = Date.now();
      const elapsed = now - p.startedAt;
      const cur = await captureSnapshot(s, { withOcr: false, withPreview: false });
      if (!active || active !== s || s.stopping || s.pending !== p) return;
      if (!cur) return;

      if (cur.quality?.blank) {
        p.sawBlank = true;
        p.stableCount = 0;
        p.lastCandidateSnap = null;
        s.ignoredBlanks += 1;
        if (elapsed >= s.maxSettleMs) {
          // Still blank/loading after maxSettleMs: defer instead of dropping the edge!
          s.deferredPending = {
            preSnap: p.preSnap,
            action: p.action,
            startedAt: p.startedAt,
            sawBlank: true,
            lastCandidateSnap: null,
            stableCount: 0,
          };
          s.pending = null;
          const msg = `⏳ 加载超过 ${(s.maxSettleMs / 1000).toFixed(0)}s，已转入待补链队列（就绪自动补连）`;
          pushEvent(s, msg, 'warn');
          emitStatus(msg, '#f59e0b');
        } else {
          emitStatus();
        }
        return;
      }

      const changed = hasMeaningfulChange(p.preSnap, cur, 4.2);
      const isCloseToPrev = p.lastCandidateSnap
        && gridDistance(p.lastCandidateSnap.grid, cur.grid) < 3.4
        && p.lastCandidateSnap.cursorLocked === cur.cursorLocked;
      if (isCloseToPrev) {
        p.stableCount += 1;
      } else {
        p.lastCandidateSnap = cur;
        p.stableCount = 1;
      }

      if (changed && p.stableCount >= 2) {
        // Screen settled! Take ONE final clean high-res snapshot with OCR & preview
        const finalSnap = await captureSnapshot(s, { withOcr: true, withPreview: true });
        if (!active || active !== s || s.stopping || s.pending !== p) return;
        if (finalSnap && !finalSnap.quality?.blank && hasMeaningfulChange(p.preSnap, finalSnap, 3.8)) {
          s.pending = null;
          s.deferredPending = null;
          commitTransition(s, p.preSnap, finalSnap, p.action, {
            elapsedMs: Date.now() - p.startedAt,
            sawBlank: p.sawBlank,
          });
          return;
        }
        // Final snap flipped back into a fade/blank (multi-stage transition) -> keep waiting!
        p.sawBlank = true;
        p.stableCount = 0;
        p.lastCandidateSnap = null;
        emitStatus();
        return;
      }

      if (!changed && p.stableCount >= 2 && elapsed >= 1200 && !p.sawBlank) {
        // Genuine noop click (no screen change & no fade)
        s.pending = null;
        s.ignoredNoops += 1;
        emitStatus();
        return;
      }

      if (elapsed >= s.maxSettleMs) {
        if (changed) {
          // Animated 3D / live-bg screen that changed cleanly but slightly moves every frame -> accept now
          const finalSnap = await captureSnapshot(s, { withOcr: true, withPreview: true });
          if (!active || active !== s || s.stopping || s.pending !== p) return;
          if (finalSnap && !finalSnap.quality?.blank) {
            s.pending = null;
            s.deferredPending = null;
            commitTransition(s, p.preSnap, finalSnap, p.action, {
              elapsedMs: Date.now() - p.startedAt,
              sawBlank: p.sawBlank,
            });
            return;
          }
        }
        // Still transitioning or slow loading -> promote to deferredPending so link is never lost!
        s.deferredPending = {
          preSnap: p.preSnap,
          action: p.action,
          startedAt: p.startedAt,
          sawBlank: p.sawBlank,
          lastCandidateSnap: null,
          stableCount: 0,
        };
        s.pending = null;
        const msg = `⏳ 等待超时转入待补链（页面加载完成后将自动连接，或按 ${getHotkeyLabels().capture} 手动确认）`;
        pushEvent(s, msg, 'warn');
        emitStatus(msg, '#f59e0b');
      } else {
        emitStatus();
      }
    } finally {
      p.polling = false;
    }
  }

  async function pollDeferredPending(s) {
    const dp = s.deferredPending;
    if (!active || active !== s || s.stopping || !dp || dp.polling) return;
    dp.polling = true;
    try {
      const cur = await captureSnapshot(s, { withOcr: false, withPreview: false });
      if (!active || active !== s || s.stopping || s.deferredPending !== dp || !cur) return;
      if (cur.quality?.blank) {
        dp.stableCount = 0;
        dp.lastCandidateSnap = null;
        return;
      }
      if (!hasMeaningfulChange(dp.preSnap, cur, 4.2)) return;
      const close = dp.lastCandidateSnap
        && gridDistance(dp.lastCandidateSnap.grid, cur.grid) < 3.5
        && dp.lastCandidateSnap.cursorLocked === cur.cursorLocked;
      if (close) {
        dp.stableCount += 1;
      } else {
        dp.lastCandidateSnap = cur;
        dp.stableCount = 1;
      }
      if (dp.stableCount >= 2) {
        const finalSnap = await captureSnapshot(s, { withOcr: true, withPreview: true });
        if (!active || active !== s || s.stopping || s.deferredPending !== dp) return;
        if (finalSnap && !finalSnap.quality?.blank && hasMeaningfulChange(dp.preSnap, finalSnap, 3.8)) {
          s.deferredPending = null;
          commitTransition(s, dp.preSnap, finalSnap, dp.action, {
            elapsedMs: Date.now() - dp.startedAt,
            sawBlank: true,
            deferred: true,
          });
        }
      }
    } finally {
      dp.polling = false;
    }
  }

  async function handleUserAction(s, preSnap, action) {
    if (!active || active !== s || s.stopping) return;

    // In Manual Mode: never auto-create nodes; silently remember the latest non-blank action
    if (s.mode === 'manual') {
      const safePre = (preSnap && !preSnap.quality?.blank) ? preSnap : s.lastCapturedSnap;
      s.lastManualAction = {
        action,
        ts: Date.now(),
        preSnap: safePre || null,
      };
      const hint = `已记住操作: ${actionHumanLabel(action)}（页面稳定后按 ${getHotkeyLabels().capture} 确认连边）`;
      pushEvent(s, hint, 'info');
      emitStatus();
      return;
    }

    // Auto Mode:
    // 1) Guard against impatient clicks while a black screen / fade cutscene is actively playing
    if (s.pending && s.pending.sawBlank && !s.pending.lastCandidateSnap) {
      s.ignoredBlanks += 1;
      pushEvent(s, `已忽略过场黑屏期间误触 (${actionHumanLabel(action)})`, 'warn');
      emitStatus();
      return;
    }
    if (preSnap?.quality?.blank) {
      s.ignoredBlanks += 1;
      pushEvent(s, `跳过黑屏/纯色过渡帧上的操作 (${actionHumanLabel(action)})`, 'warn');
      emitStatus();
      return;
    }

    // 2) If a deferred long-load edge was waiting and the user just clicked on the newly loaded page,
    //    immediately complete the deferred edge using this valid preSnap so the chain stays 100% intact!
    if (s.deferredPending && preSnap && hasMeaningfulChange(s.deferredPending.preSnap, preSnap, 3.8)) {
      const dp = s.deferredPending;
      s.deferredPending = null;
      const upgradedPre = preSnap.refBase64 ? preSnap : (await captureSnapshot(s, { withOcr: true, withPreview: true }) || preSnap);
      if (!upgradedPre.quality?.blank) {
        commitTransition(s, dp.preSnap, upgradedPre, dp.action, {
          elapsedMs: Date.now() - dp.startedAt,
          sawBlank: true,
          deferred: true,
        });
        preSnap = upgradedPre;
      }
    }

    // 3) If a previous pending transition already settled onto a non-blank changed screen and user clicked fast,
    //    finalize it immediately before starting the new hop!
    if (s.pending && s.pending.lastCandidateSnap && hasMeaningfulChange(s.pending.preSnap, s.pending.lastCandidateSnap, 4.0)) {
      const prev = s.pending;
      s.pending = null;
      const midSnap = (preSnap && !preSnap.quality?.blank && hasMeaningfulChange(prev.preSnap, preSnap, 3.8))
        ? preSnap
        : prev.lastCandidateSnap;
      commitTransition(s, prev.preSnap, midSnap, prev.action, {
        elapsedMs: Date.now() - prev.startedAt,
        sawBlank: prev.sawBlank,
      });
    }

    const basePre = (preSnap && !preSnap.quality?.blank) ? preSnap : (s.lastStableSnap || s.lastIdleSnap);
    if (!basePre || basePre.quality?.blank) return;

    // 4) Start non-blocking adaptive settle polling for this action
    s.pending = {
      id: newId('pend_'),
      preSnap: basePre,
      action,
      startedAt: Date.now(),
      lastPollAt: 0,
      lastCandidateSnap: null,
      stableCount: 0,
      sawBlank: false,
      polling: false,
    };
    emitStatus();
  }

  /**
   * Manual / forced screen capture (triggered by hotkey F7 / Shift+F7 or UI button).
   * - In Manual Mode: captures current clean page and auto-links from previous captured page using last remembered action.
   * - In Auto Mode: immediately resolves any pending/deferred transition with current clean page, or records a standalone anchor.
   */
  async function captureCurrent({ linkPrevious = true, forceBlank = false, label = '' } = {}) {
    if (!active || active.stopping) {
      return { ok: false, message: '当前未在录图中' };
    }
    const s = active;
    const snap = await captureSnapshot(s, { withOcr: true, withPreview: true });
    if (!snap) return { ok: false, message: '截取目标窗口画面失败' };
    if (snap.quality?.blank && !forceBlank) {
      s.ignoredBlanks += 1;
      const msg = `⚠️ 当前画面疑似过场/黑屏 (${snap.quality.reason})，已拦截。请等画面稳定后再按 ${getHotkeyLabels().capture}`;
      pushEvent(s, msg, 'warn');
      emitStatus(msg, '#f59e0b');
      return { ok: false, blank: true, quality: snap.quality, message: msg };
    }
    snap.manual = true;
    snap.forceBlank = Boolean(forceBlank);
    if (label) snap.label = label;

    // Auto mode forced confirmation of pending/deferred transition
    if (s.mode === 'auto' && linkPrevious && (s.pending || s.deferredPending)) {
      const targetPending = s.pending || s.deferredPending;
      s.pending = null;
      s.deferredPending = null;
      if (hasMeaningfulChange(targetPending.preSnap, snap, 3.0) || forceBlank) {
        commitTransition(s, targetPending.preSnap, snap, targetPending.action, {
          elapsedMs: Date.now() - targetPending.startedAt,
          sawBlank: targetPending.sawBlank,
          manual: true,
        });
        return { ok: true, kind: 'transition', message: `已手动确认跳转: ${actionHumanLabel(targetPending.action)}` };
      }
    }

    // Manual mode (or auto mode standalone): link with last remembered action if requested
    if (linkPrevious && s.lastManualAction?.action) {
      const fromSnap = s.lastCapturedSnap || s.lastManualAction.preSnap;
      const act = s.lastManualAction.action;
      const elapsedMs = Date.now() - (s.lastManualAction.ts || Date.now());
      if (fromSnap && (hasMeaningfulChange(fromSnap, snap, 3.0) || forceBlank)) {
        s.lastManualAction = null;
        commitTransition(s, fromSnap, snap, act, { elapsedMs, manual: true });
        return {
          ok: true,
          kind: 'transition',
          message: `已打点并连边：${actionHumanLabel(act)}${snap.titleText ? ` → ${snap.titleText}` : ''}`,
          status: status(),
        };
      }
    }

    s.lastManualAction = null;
    commitStandalone(s, snap, { manual: true });
    return {
      ok: true,
      kind: 'standalone',
      message: linkPrevious
        ? `已打点界面锚点${snap.titleText ? `「${snap.titleText}」` : ''}（作为新起点，接下来操作页面再按 ${getHotkeyLabels().capture} 即自动连边）`
        : `已记录独立分支起点${snap.titleText ? `「${snap.titleText}」` : ''}`,
      status: status(),
    };
  }

  function undoLast() {
    if (!active || active.stopping) {
      return { ok: false, message: '当前未在录图中' };
    }
    const s = active;
    if (s.pending || s.deferredPending) {
      s.pending = null;
      s.deferredPending = null;
      const msg = '↩ 已取消当前等待中的跳转';
      pushEvent(s, msg, 'warn');
      emitStatus(msg, '#f59e0b');
      return { ok: true, undone: 'pending', message: msg, status: status() };
    }
    const last = s.history.pop();
    if (!last) {
      return { ok: false, message: '没有可撤销的录图步骤' };
    }
    if (last.kind === 'sample') s.samples.pop();
    else if (last.kind === 'standalone') s.standaloneSnaps.pop();
    s.lastStableSnap = last.prevStable || s.lastStableSnap;
    s.lastCapturedSnap = last.prevCaptured || null;
    s.lastManualAction = null;
    const msg = `↩ 已撤销上一步（剩余 ${s.samples.length} 边 / ${s.standaloneSnaps.length} 锚点）`;
    pushEvent(s, msg, 'warn');
    emitStatus(msg, '#f59e0b');
    return { ok: true, undone: last.kind, message: msg, status: status() };
  }

  async function start(opts = {}) {
    if (active) throw new Error('界面录图已在进行中，请先停止当前录制');
    if (!winhelper || !uiGraphStore) throw new Error('录图服务依赖未就绪');
    const project = cleanSlug(opts.project || 'global', 'global');
    const graphId = cleanSlug(opts.graph_id || 'default', 'default');
    const mode = String(opts.mode || 'auto').trim().toLowerCase() === 'manual' ? 'manual' : 'auto';
    const maxSettleMs = Math.max(1500, Math.min(30000, Number(opts.max_settle_ms || 8000)));
    const reqTitle = String(opts.window_title || '').trim();
    const win = await winhelper.call('find_window', { title: reqTitle }, 8000);
    if (!win || !win.hwnd) throw new Error(`未找到可录制的目标窗口${reqTitle ? `「${reqTitle}」` : ''}`);

    const cfgSettings = configStore?.getSettings?.() || {};
    const existing = uiGraphStore.get(project, graphId);
    const refW = existing?.reference_width || 1920;
    const refH = existing?.reference_height || 1080;
    const trackedKeys = computeTrackedKeys(cfgSettings.hotkeys);

    const s = {
      project,
      graphId,
      mode,
      maxSettleMs,
      mergeIntoExisting: opts.merge_into_existing !== false,
      hwnd: Number(win.hwnd),
      windowTitle: String(win.title || reqTitle || '目标窗口'),
      clientW: Math.max(1, Number(win.client_width || refW)),
      clientH: Math.max(1, Number(win.client_height || refH)),
      refW,
      refH,
      coordFit: existing?.coord_fit || 'edge_auto',
      captureMode: String(cfgSettings.capture_mode || 'auto'),
      trackedKeys,
      startedAt: Date.now(),
      stopping: false,
      busy: false,
      prevKeys: {},
      mouseDownInfo: null,
      pending: null,
      deferredPending: null,
      lastManualAction: null,
      lastIdleSnap: null,
      lastIdleSnapAt: 0,
      lastStableSnap: null,
      lastCapturedSnap: null,
      samples: [],
      standaloneSnaps: [],
      history: [],
      recentEvents: [],
      ignoredNoops: 0,
      ignoredBlanks: 0,
      lastDeferredPollAt: 0,
      timer: null,
    };

    const initSnap = await captureSnapshot(s, { withOcr: true, withPreview: true });
    if (initSnap && !initSnap.quality?.blank) {
      s.lastIdleSnap = initSnap;
      s.lastIdleSnapAt = Date.now();
      s.lastStableSnap = initSnap;
      if (mode === 'manual') {
        s.standaloneSnaps.push({ ...initSnap, manual: true });
        s.history.push({ kind: 'standalone', prevStable: null, prevCaptured: null });
        s.lastCapturedSnap = initSnap;
        pushEvent(s, `🎬 手动录图已启动，已自动锚定初始界面${initSnap.titleText ? `「${initSnap.titleText}」` : ''}`, 'info');
      } else {
        pushEvent(s, `🎬 自动跟手录图已启动（最长稳定等待 ${(maxSettleMs / 1000).toFixed(0)}s，自动过滤黑屏过场）`, 'info');
      }
    } else {
      pushEvent(s, `🎬 录图已启动（等待目标窗口出现稳定画面）`, 'info');
    }

    active = s;

    const toLogical = (px, py) => unprojectAnchoredPoint(
      px, py, s.refW, s.refH, Math.max(1, s.clientW), Math.max(1, s.clientH), s.coordFit || 'edge_auto', 'auto',
    );

    const tick = async () => {
      if (!active || active !== s || s.stopping || s.busy) return;
      s.busy = true;
      try {
        const now = Date.now();
        const [ksRes, curRes] = await Promise.all([
          winhelper.call('get_key_states', { keys: s.trackedKeys }, 1500).catch(() => null),
          winhelper.call('cursor_state', { hwnd: s.hwnd }, 1500).catch(() => null),
        ]);
        if (!active || active !== s || s.stopping) return;
        const states = ksRes?.states || {};
        const isFg = Boolean(curRes?.isForeground);
        const inside = Boolean(curRes?.insideClient);

        // Drive non-blocking adaptive settle polling (260ms cadence after 320ms initial grace)
        if (s.pending && !s.pending.polling && now - s.pending.startedAt >= 320 && now - s.pending.lastPollAt >= 260) {
          s.pending.lastPollAt = now;
          void pollPendingSettle(s);
        } else if (!s.pending && s.deferredPending && !s.deferredPending.polling && now - s.lastDeferredPollAt >= 650) {
          s.lastDeferredPollAt = now;
          void pollDeferredPending(s);
        }

        // Refresh rolling idle snapshot every 1.2s when window is foreground, idle, and no button held
        const anyDown = Object.values(states).some(Boolean);
        if (isFg && !anyDown && !s.pending && now - s.lastIdleSnapAt >= 1200) {
          const fresh = await captureSnapshot(s, { withOcr: false, withPreview: true });
          if (fresh && !fresh.quality?.blank) {
            s.lastIdleSnap = fresh;
            s.lastIdleSnapAt = Date.now();
            if (!s.lastStableSnap) s.lastStableSnap = fresh;
          }
        }

        if (isFg) {
          // 1) Mouse left / right down -> up tracking
          for (const btnKey of ['mouse_left', 'mouse_right']) {
            const down = Boolean(states[btnKey]);
            const wasDown = Boolean(s.prevKeys[btnKey]);
            if (down && !wasDown && inside) {
              let pre = (s.lastIdleSnap && !s.lastIdleSnap.quality?.blank) ? s.lastIdleSnap : null;
              if (!pre || now - s.lastIdleSnapAt > 1600) {
                const freshPre = await captureSnapshot(s, { withOcr: true, withPreview: true });
                if (freshPre && !freshPre.quality?.blank) pre = freshPre;
              }
              const pt = toLogical(curRes?.x, curRes?.y);
              s.mouseDownInfo = {
                button: btnKey === 'mouse_right' ? 'right' : 'left',
                downAt: Date.now(),
                x: pt.x,
                y: pt.y,
                pre,
              };
            } else if (!down && wasDown && s.mouseDownInfo) {
              const info = s.mouseDownInfo;
              s.mouseDownInfo = null;
              const holdMs = Date.now() - info.downAt;
              const endPt = toLogical(curRes?.x, curRes?.y);
              const dist = Math.hypot(endPt.x - info.x, endPt.y - info.y);
              let action;
              if (dist >= 28) {
                action = { kind: 'drag_swipe', x1: info.x, y1: info.y, x2: endPt.x, y2: endPt.y, durationMs: Math.max(120, Math.min(2000, holdMs)), button: info.button };
              } else if (holdMs >= 450) {
                action = { kind: 'long_press', x: info.x, y: info.y, holdMs, button: info.button };
              } else {
                action = { kind: 'click', x: info.x, y: info.y, button: info.button };
              }
              await handleUserAction(s, info.pre, action);
            }
          }

          // 2) Keyboard nav key down edge
          for (const k of s.trackedKeys) {
            if (k === 'mouse_left' || k === 'mouse_right') continue;
            const down = Boolean(states[k]);
            const wasDown = Boolean(s.prevKeys[k]);
            if (down && !wasDown) {
              let pre = (s.lastIdleSnap && !s.lastIdleSnap.quality?.blank) ? s.lastIdleSnap : null;
              if (!pre || now - s.lastIdleSnapAt > 1600) {
                const freshPre = await captureSnapshot(s, { withOcr: true, withPreview: true });
                if (freshPre && !freshPre.quality?.blank) pre = freshPre;
              }
              await handleUserAction(s, pre, { kind: 'key', key: k, holdMs: 60, times: 1 });
              break;
            }
          }
        }
        s.prevKeys = states;
      } finally {
        s.busy = false;
      }
    };

    s.timer = setInterval(() => { void tick(); }, 45);
    s.timer.unref?.();
    emitStatus();
    return { ok: true, status: status() };
  }

  async function stop(opts = {}) {
    if (!active) return { ok: true, recording: false, message: '当前未在录图' };
    const s = active;
    s.stopping = true;
    if (s.timer) {
      clearInterval(s.timer);
      s.timer = null;
    }

    // Best-effort finalize any in-flight pending/deferred edge if target window is now settled & non-blank
    const inflight = s.pending || s.deferredPending;
    if (inflight && inflight.preSnap && !inflight.preSnap.quality?.blank) {
      try {
        const finalSnap = await captureSnapshot(s, { withOcr: true, withPreview: true });
        if (finalSnap && !finalSnap.quality?.blank && hasMeaningfulChange(inflight.preSnap, finalSnap, 4.0)) {
          s.samples.push({
            pre: inflight.preSnap,
            post: finalSnap,
            action: inflight.action,
            elapsedMs: Date.now() - inflight.startedAt,
            sawBlank: Boolean(inflight.sawBlank),
          });
        }
      } catch { /* non-fatal */ }
    }

    active = null;
    hideHud();
    emitStatus();

    const applyToGraph = opts.apply_to_graph !== false;
    const existingGraph = s.mergeIntoExisting ? uiGraphStore.get(s.project, s.graphId) : null;
    const synthesized = synthesizeRecordedGraph(s.samples, {
      project: s.project,
      graph_id: s.graphId,
      reference_width: s.refW,
      reference_height: s.refH,
      existingGraph,
      standaloneSnaps: s.standaloneSnaps,
    });

    if (applyToGraph) {
      uiGraphStore.save(s.project, synthesized.graph);
      for (const [sid, refList] of Object.entries(synthesized.screenRefsToSave)) {
        for (const ref of refList) {
          try {
            uiGraphStore.addScreenRef(s.project, s.graphId, sid, ref);
          } catch { /* non-fatal */ }
        }
      }
      broadcast?.({ type: 'ui_graph_updated', project: s.project, graph_id: s.graphId, source: 'recorder' });
    }

    const finalGraph = applyToGraph ? uiGraphStore.get(s.project, s.graphId) : synthesized.graph;
    return {
      ok: true,
      applied: applyToGraph,
      project: s.project,
      graph_id: s.graphId,
      mode: s.mode,
      ignored_noops: s.ignoredNoops,
      ignored_blanks: s.ignoredBlanks,
      summary: synthesized.summary,
      graph: finalGraph,
    };
  }

  function shutdown() {
    if (active) {
      active.stopping = true;
      if (active.timer) clearInterval(active.timer);
      active = null;
      hideHud();
    }
  }

  return {
    status,
    start,
    stop,
    captureCurrent,
    undoLast,
    shutdown,
  };
}

module.exports = {
  createUiGraphRecorder,
  synthesizeRecordedGraph,
  analyzeFrameQuality,
  isTransientBlankFrame,
  computeTrackedKeys,
  gridDistance,
  actionSignature,
};
