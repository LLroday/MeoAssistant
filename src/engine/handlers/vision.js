'use strict';

const { NodeError, Result, ok } = require('../primitives');
const { captureSource, sameCaptureSource, nextObservation } = require('../capture-source');
const { num, integer, boolean, text, parseRegion, safeName, extractJson } = require('../../shared/util');
const { buildScanChecks, evalWhen, scanFrame } = require('../scan-utils');
const { selectUiControl } = require('../../shared/ui-control');
const { findText: matchText, extractNumber, defaultPadForRegion } = require('../ocr');
const {
  toPhysicalPoint,
  toPhysicalRegion,
  toPhysicalPointsSpec,
  scaleAreaThreshold,
  adaptScalesParam,
  toLogicalBoxResult,
} = require('../coord-space');
const {
  regionOf, regionToStr, fmtImageResult, coordsOf,
  focusIfNeeded, requireAsset, captureOrThrow, tryCapture, ocrCapture, evalVerify,
} = require('./common');

const HANDLERS = {};

/* ───────────────────────── 图像识别 ───────────────────────── */

HANDLERS['vision.ui_control'] = async (ctx, node, p) => {
  if (!ctx.flow.target?.window_title?.trim() || !ctx.windowTitle() || ctx.isChildSession || ctx.effectiveInputMode() === 'cdp') {
    throw new NodeError('控件识别需要明确绑定本机非 CDP 目标窗口');
  }
  if (ctx.dryRun) return new Result(null, { found: false, matchCount: 0 });
  const win = await ctx.requireWindow();
  const result = await ctx.host.inspectUiControls({ hwnd: win.hwnd, process_id: win.pid, max_results: 100 }, ctx.activeStepCancel?.signal);
  ctx.checkStop();
  if (!result.ok || result.hwnd !== win.hwnd || result.process_id !== win.pid ||
    result.width !== win.client_width || result.height !== win.client_height) {
    throw new NodeError('控件探测结果与当前目标窗口不一致');
  }
  if (result.truncated) throw new NodeError('控件树超过探测上限，无法确认唯一匹配');
  const match = selectUiControl(result.controls, p);
  const scale = ctx.getCoordScale(win);
  const output = toLogicalBoxResult(match, scale);
  if (output.found && scale?.active && (output.x < 0 || output.x >= scale.refW || output.y < 0 || output.y >= scale.refH)) {
    throw new NodeError('控件中心位于参考坐标区域之外');
  }
  return new Result(null, output);
};

HANDLERS['vision.ui_control_action'] = async (ctx, node, p, inputs) => {
  if (!ctx.flow.target?.window_title?.trim() || !ctx.windowTitle() || ctx.isChildSession || ctx.effectiveInputMode() === 'cdp') {
    throw new NodeError('控件操作需要明确绑定本机非 CDP 目标窗口');
  }
  const action = text(p.action, 'invoke').trim().toLowerCase();
  const value = (inputs?.value !== undefined && inputs?.value !== null) ? String(inputs.value) : text(p.value, '');
  const rawIdx = p.index !== undefined && p.index !== null && String(p.index).trim() !== '' ? Number(p.index) : undefined;
  if (ctx.dryRun) {
    return new Result('done', {
      ok: true, found: true, dryRun: true, action, method: 'dry_run',
      selectedIndex: -1, selectedValue: '', items: [], matchCount: 1,
    });
  }
  const win = await ctx.requireWindow();
  const res = await ctx.host.uiControlAction({
    hwnd: win.hwnd,
    process_id: win.pid,
    action,
    automationId: text(p.automationId, '').trim(),
    name: text(p.name, '').trim(),
    controlType: text(p.controlType, '').trim(),
    className: text(p.className, '').trim(),
    value,
    ...(rawIdx !== undefined && Number.isInteger(rawIdx) && rawIdx >= 0 ? { index: rawIdx } : {}),
    matchIndex: integer(p.matchIndex, -1),
    includeChildDialogs: boolean(p.includeChildDialogs, false),
  }, ctx.activeStepCancel?.signal);
  ctx.checkStop();
  const succeeded = Boolean(res?.ok && res?.found);
  return new Result(succeeded ? 'done' : 'not_found', {
    ok: Boolean(res?.ok),
    found: Boolean(res?.found),
    selectedIndex: Number.isInteger(res?.selectedIndex) ? res.selectedIndex : -1,
    selectedValue: text(res?.selectedValue, ''),
    items: Array.isArray(res?.items) ? res.items : [],
    method: text(res?.method, ''),
    matchCount: integer(res?.matchCount, 0),
  });
};

HANDLERS['vision.find_image'] = async (ctx, node, p, inputs) => {
  if (ctx.dryRun && !ctx.window && !ctx.windowTitle()) return new Result(null, fmtImageResult({ found: false }));
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  const image = await requireAsset(ctx, p.asset);
  const params = {
    captureId: cap.captureId, image,
    threshold: num(p.threshold, 0.8), region: toPhysicalRegion(regionOf(inputs, p), sc),
    maxResults: integer(p.maxResults, 1), scales: adaptScalesParam(text(p.scales, '1.0'), sc),
    grayscale: boolean(p.grayscale),
    feature: text(p.feature, ''),
  };
  if (boolean(p.autoMask, false)) params.autoMask = true;
  if (text(p.maskAsset).trim()) {
    params.mask = await requireAsset(ctx, p.maskAsset);
  }
  const res = toLogicalBoxResult(await ctx.host.matchTemplate(params), sc);
  return new Result(null, fmtImageResult(res));
};

HANDLERS['vision.wait_image'] = async (ctx, node, p, inputs) => {
  const image = await requireAsset(ctx, p.asset);
  const waitFor = text(p.waitFor, 'appear');
  let timeout = Math.max(0.2, num(p.timeout, 10));
  let interval = Math.max(0.05, num(p.interval, 0.4));
  if (ctx.dryRun) { timeout = Math.min(timeout, 2.0); interval = Math.min(interval, 0.2); }
  const start = Date.now();
  for (;;) {
    ctx.checkStop();
    const cap = captureOrThrow(ctx, await ctx.capture(true));
    const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
    const raw = await ctx.host.matchTemplate({
      captureId: cap.captureId, image,
      threshold: num(p.threshold, 0.8), region: toPhysicalRegion(regionOf(inputs, p), sc),
      maxResults: 1, scales: adaptScalesParam('1.0', sc), grayscale: false,
    });
    const res = toLogicalBoxResult(raw, sc);
    const waited = Math.round((Date.now() - start) / 10) / 100;
    if (waitFor === 'disappear') {
      if (!res.found) return ok('found', { ...fmtImageResult(res), waited });
    } else if (res.found) {
      return ok('found', { ...fmtImageResult(res), waited });
    }
    if (waited >= timeout) return ok('timeout', { waited });
    await ctx.sleep(interval);
  }
};

function ocrOptsOf(p) {
  const prof = text(p?.ocrProfile || p?.profile, '').trim().toLowerCase();
  const prompt = text(p?.vlmPrompt || p?.prompt, '').trim();
  const strictProfile = boolean(p?.strictProfile, false);
  if ((!prof || prof === 'inherit' || prof === 'auto') && !prompt && !strictProfile) return null;
  return {
    ...(prof && prof !== 'inherit' ? { profile: prof } : {}),
    ...(prompt ? { prompt } : {}),
    ...(strictProfile ? { strictProfile: true } : {}),
  };
}

HANDLERS['vision.find_text'] = async (ctx, node, p, inputs) => {
  const cap = captureOrThrow(ctx, await ctx.capture());
  const region = regionOf(inputs, p);
  const lines = await ocrCapture(ctx, cap, region, 0, undefined, '', ocrOptsOf(p));
  const res = matchText(lines, text(p.query), text(p.mode, 'contains'),
    boolean(p.caseSensitive), num(p.minScore, 0));
  return new Result(null, {
    found: res.found, x: res.x, y: res.y, text: res.text,
    score: Math.round(res.score * 10000) / 10000, count: res.count, all: res.all,
  });
};

HANDLERS['vision.wait_text'] = async (ctx, node, p, inputs) => {
  const waitFor = text(p.waitFor, 'appear');
  let timeout = Math.max(0.2, num(p.timeout, 30));
  let interval = Math.max(0.1, num(p.interval, 1.0));
  if (ctx.dryRun) { timeout = Math.min(timeout, 2.0); interval = Math.min(interval, 0.2); }
  const region = regionOf(inputs, p);
  const ocrOpts = ocrOptsOf(p);
  const start = Date.now();
  for (;;) {
    ctx.checkStop();
    const cap = captureOrThrow(ctx, await ctx.capture(true));
    const lines = await ocrCapture(ctx, cap, region, 0, undefined, '', ocrOpts);
    const res = matchText(lines, text(p.query), text(p.mode, 'contains'), false, num(p.minScore, 0));
    const waited = Math.round((Date.now() - start) / 10) / 100;
    if (waitFor === 'disappear') {
      if (!res.found) return ok('found', { text: '', x: 0, y: 0, score: 0, waited });
    } else if (res.found) {
      return ok('found', {
        text: res.text, x: res.x, y: res.y,
        score: Math.round(res.score * 10000) / 10000, waited,
      });
    }
    if (waited >= timeout) return ok('timeout', { waited });
    await ctx.sleep(interval);
  }
};

HANDLERS['vision.find_color'] = async (ctx, node, p, inputs) => {
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  const raw = await ctx.host.findColor(cap.captureId, text(p.color, '#22c55e'), integer(p.tolerance, 20), toPhysicalRegion(regionOf(inputs, p), sc));
  return new Result(null, toLogicalBoxResult(raw, sc));
};

HANDLERS['vision.pixel'] = async (ctx, node, p, inputs) => {
  const x = inputs.x !== undefined && inputs.x !== null ? inputs.x : p.x;
  const y = inputs.y !== undefined && inputs.y !== null ? inputs.y : p.y;
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  const pt = toPhysicalPoint(integer(x, 0), integer(y, 0), sc);
  return new Result(null, await ctx.host.readPixel(cap.captureId, pt.x, pt.y));
};

HANDLERS['vision.compare'] = async (ctx, node, p, inputs) => {
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  const image = await requireAsset(ctx, p.asset);
  const res = await ctx.host.compare(cap.captureId, image, toPhysicalRegion(regionOf(inputs, p), sc));
  return new Result(null, {
    similarity: res.similarity || 0,
    changed: (res.similarity || 0) < num(p.threshold, 98),
  });
};

HANDLERS['vision.wait_stable'] = async (ctx, node, p, inputs) => {
  let timeout = Math.max(0.5, num(p.timeout, 15));
  let interval = Math.max(0.1, num(p.interval, 0.4));
  if (ctx.dryRun) { timeout = Math.min(timeout, 2.0); interval = Math.min(interval, 0.2); }
  const diffThreshold = Math.max(0, num(p.diffThreshold, 2.0));
  const region = regionOf(inputs, p);
  const start = Date.now();
  let prev = null;
  for (;;) {
    ctx.checkStop();
    const cap = await tryCapture(ctx, node);
    const waited = Math.round((Date.now() - start) / 10) / 100;
    if (cap && prev && nextObservation(prev, cap)) {
      const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
      const res = await ctx.host.regionDiff(prev.captureId, cap.captureId, toPhysicalRegion(region, sc));
      if (Number(res.meanDiff) <= diffThreshold) return ok('stable', { waited });
    }
    prev = cap;
    if (waited >= timeout) return ok('timeout', { waited });
    await ctx.sleep(interval);
  }
};

HANDLERS['vision.screenshot'] = async (ctx, node, p) => {
  if (ctx.dryRun) return ok('then', { path: '', url: '', capture: {} });
  const cap = captureOrThrow(ctx, boolean(p.fullWindow) ? await ctx.captureFull() : await ctx.capture(true));
  const region = text(p.region).trim();
  const saved = await ctx.saveCapture(cap, region, text(p.name));
  return ok('then', { path: saved.name, url: saved.url, capture: captureSource(cap) });
};

HANDLERS['vision.check_pixels'] = async (ctx, node, p) => {
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  const physPts = toPhysicalPointsSpec(p.points || '', sc);
  const raw = await ctx.host.checkPixels(cap.captureId, physPts, text(p.mode, 'all'));
  const res = toLogicalBoxResult(raw, sc);
  return new Result(null, {
    matched: !!res.matched,
    matchedCount: Number(res.matchedCount || 0),
    totalCount: Number(res.totalCount || 0),
    samples: res.samples || [],
  });
};

HANDLERS['vision.color_ratio'] = async (ctx, node, p, inputs) => {
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  const raw = await ctx.host.colorRatio(
    cap.captureId,
    text(p.color, '#ffbe00'),
    integer(p.tolerance, 25),
    toPhysicalRegion(regionOf(inputs, p), sc),
    num(p.minRatio, 0.05),
    scaleAreaThreshold(integer(p.minCount, 10), sc, 1),
  );
  const res = toLogicalBoxResult(raw, sc);
  return new Result(null, {
    found: !!res.found,
    ratio: Number(res.ratio || 0),
    count: Number(res.count || 0),
    centerX: Number(res.centerX || 0),
    centerY: Number(res.centerY || 0),
  });
};

HANDLERS['vision.read_number'] = async (ctx, node, p, inputs) => {
  let timeout = Math.max(0.2, num(p.timeout, 3));
  let interval = Math.max(0.1, num(p.interval, 0.3));
  if (ctx.dryRun) { return ok('found', { value: 0, text: '0', rawText: '0' }); }
  const region = regionOf(inputs, p);
  const scale = integer(p.scale, 0);
  const explicitPad = p.pad !== '' && p.pad !== null && p.pad !== undefined && Number.isFinite(Number(p.pad))
    ? Math.max(0, integer(p.pad, 0))
    : defaultPadForRegion(region);
  const extractOpts = {
    pattern: p.pattern,
    minValue: p.minValue,
    maxValue: p.maxValue,
    expected: p.expected,
    maxDelta: p.maxDelta,
  };
  const ocrOpts = ocrOptsOf(p);
  const start = Date.now();
  let lastRaw = '';
  for (;;) {
    ctx.checkStop();
    const cap = await tryCapture(ctx, node);
    if (cap) {
      const lines = typeof ctx.ocr === 'function'
        ? await ctx.ocr(cap, region, scale, explicitPad || undefined, '', ocrOpts)
        : await ocrCapture(ctx, cap, region, scale, undefined, '', ocrOpts);
      let parsed = extractNumber(lines, extractOpts);
      if (!parsed.found && typeof ctx.ocr === 'function') {
        const altScale = region && scale <= 1 ? 2 : scale;
        const altLines = await ctx.ocr(cap, region, altScale, explicitPad || undefined, '', { ...(ocrOpts || {}), preprocess: 'invert_contrast' });
        const altParsed = extractNumber(altLines, extractOpts);
        if (altParsed.found || !parsed.rawText) parsed = altParsed;
      }
      lastRaw = parsed.rawText || lastRaw;
      if (parsed.found) {
        return ok('found', { value: parsed.value, text: parsed.text, rawText: parsed.rawText });
      }
    }
    if ((Date.now() - start) / 1000 >= timeout) {
      return ok('timeout', { value: 0, text: '', rawText: lastRaw });
    }
    await ctx.sleep(interval);
  }
};

function filterOcrLinesByRegion(lines, regStr) {
  if (!Array.isArray(lines) || !lines.length) return [];
  const raw = String(regStr || '').trim();
  if (!raw) return lines;
  const parts = raw.split(/[,\s]+/).map(Number);
  if (parts.length < 4 || parts.slice(0, 4).some((v) => !Number.isFinite(v))) return lines;
  const [bx, by, bw, bh] = parts;
  if (bw <= 0 || bh <= 0) return lines;
  const x1 = bx - 12;
  const y1 = by - 12;
  const x2 = bx + bw + 12;
  const y2 = by + bh + 12;
  return lines.filter((l) => {
    const cx = Number.isFinite(Number(l.x))
      ? Number(l.x)
      : (Number(l.left || 0) + Number(l.width || 0) / 2);
    const cy = Number.isFinite(Number(l.y))
      ? Number(l.y)
      : (Number(l.top || 0) + Number(l.height || 0) / 2);
    if (cx >= x1 && cx <= x2 && cy >= y1 && cy <= y2) return true;
    // Also accept substantial bounding-box overlap for wide lines spanning slightly past ROI edge
    const lx1 = Number(l.left ?? cx);
    const ly1 = Number(l.top ?? cy);
    const lx2 = lx1 + Math.max(0, Number(l.width || 0));
    const ly2 = ly1 + Math.max(0, Number(l.height || 0));
    return lx2 >= bx && lx1 <= (bx + bw) && ly2 >= by && ly1 <= (by + bh);
  });
}

async function evaluateStateCheck(ctx, cap, chk, frameCache = null) {
  const t = text(chk.type).trim().toLowerCase();
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  let hit = false;
  let x = 0, y = 0, matchedText = '';
  if (t === 'pixels') {
    const res = await ctx.host.checkPixels(cap.captureId, toPhysicalPointsSpec(chk.points || '', sc), chk.mode || 'all');
    hit = !!res.matched;
  } else if (t === 'color') {
    const raw = await ctx.host.colorRatio(
      cap.captureId,
      chk.color || '#ffffff',
      integer(chk.tolerance, 25),
      toPhysicalRegion(regionToStr(chk.region), sc),
      num(chk.minRatio, 0.05),
      scaleAreaThreshold(integer(chk.minCount, 10), sc, 1),
    );
    const res = toLogicalBoxResult(raw, sc);
    hit = !!res.found;
    if (hit && chk.maxRatio !== undefined && chk.maxRatio !== null && chk.maxRatio !== '') {
      hit = Number(res.ratio || 0) <= num(chk.maxRatio, 1);
    }
    x = Number(res.centerX || 0);
    y = Number(res.centerY || 0);
  } else if (t === 'image') {
    const image = await requireAsset(ctx, chk.asset);
    const raw = await ctx.host.matchTemplate({
      captureId: cap.captureId,
      image,
      threshold: num(chk.threshold, 0.8),
      region: toPhysicalRegion(regionToStr(chk.region), sc),
      maxResults: 1,
      scales: adaptScalesParam(text(chk.scales, '1.0'), sc),
      grayscale: boolean(chk.grayscale),
    });
    const res = toLogicalBoxResult(raw, sc);
    hit = !!res.found;
    x = Number(res.centerX || 0);
    y = Number(res.centerY || 0);
  } else if (t === 'text') {
    const regStr = regionToStr(chk.region);
    const scale = integer(chk.scale, 0);
    const chkOcrOpts = ocrOptsOf(chk) || frameCache?.ocrOpts || null;
    let lines;
    if (frameCache && frameCache.useSinglePassOcr && scale <= 1 && !ocrOptsOf(chk)) {
      if (!frameCache.fullOcrLoaded) {
        frameCache.fullOcrLines = await ocrCapture(ctx, cap, '', 0, undefined, '', frameCache.ocrOpts || null);
        frameCache.fullOcrLoaded = true;
      }
      lines = regStr ? filterOcrLinesByRegion(frameCache.fullOcrLines, regStr) : frameCache.fullOcrLines;
    } else {
      lines = await ocrCapture(ctx, cap, regStr, scale, undefined, '', chkOcrOpts);
    }
    const res = matchText(
      lines,
      text(chk.query),
      text(chk.mode, 'contains'),
      boolean(chk.caseSensitive),
      num(chk.minScore, 0),
    );
    hit = !!res.found;
    x = Number(res.x || 0);
    y = Number(res.y || 0);
    matchedText = res.text || '';
  }
  if (boolean(chk.negate, false)) hit = !hit;
  return { hit, x, y, text: matchedText };
}

HANDLERS['vision.detect_state'] = async (ctx, node, p) => {
  if (ctx.dryRun) return ok('unknown', { state: 'unknown', matched: false, x: 0, y: 0, text: '', detail: {}, consecutiveCount: 0 });
  if (!ctx._detectStateStreaks) ctx._detectStateStreaks = new Map();
  const streakKey = node?.id || '__detect_state__';
  const recordStreak = (stateName, cap) => {
    const prev = ctx._detectStateStreaks.get(streakKey);
    const sameState = prev?.state === stateName && sameCaptureSource(prev, cap);
    const count = sameState ? prev.count + Number(nextObservation(prev, cap)) : 1;
    ctx._detectStateStreaks.set(streakKey, { state: stateName, count, ...captureSource(cap) });
    return count;
  };
  let rules = p.rules;
  if (!Array.isArray(rules)) {
    try { rules = JSON.parse(text(p.rules, '[]') || '[]'); } catch { rules = []; }
  }
  if (!Array.isArray(rules)) rules = [];

  // GAP-37: When a state machine has >=4 distinct default-scale text ROIs, execute one lazy
  // full-frame OCR per frame and slice lines by region in memory (10x-15x faster than N serial ROI OCRs).
  const distinctTextRegions = new Set();
  for (const rule of rules) {
    for (const chk of (Array.isArray(rule?.checks) ? rule.checks : [])) {
      if (text(chk?.type).trim().toLowerCase() === 'text' && integer(chk?.scale, 0) <= 1) {
        distinctTextRegions.add(regionToStr(chk.region) || '__FULL__');
      }
    }
  }
  const useSinglePassOcr = distinctTextRegions.size >= 4;

  const nodeOcrOpts = ocrOptsOf(p);
  const timeout = Math.max(0, num(p.timeout, 0));
  const interval = Math.max(0.1, num(p.interval, 0.3));
  const start = Date.now();

  for (;;) {
    ctx.checkStop();
    const cap = await tryCapture(ctx, node);
    if (cap) {
      const frameCache = { useSinglePassOcr, fullOcrLoaded: false, fullOcrLines: [], ocrOpts: nodeOcrOpts };
      for (const rule of rules) {
        if (!rule || !rule.name) continue;
        const checks = Array.isArray(rule.checks) ? rule.checks : [];
        if (!checks.length) continue;
        const matchMode = text(rule.match, 'all').toLowerCase() === 'any' ? 'any' : 'all';
        let ruleHit = matchMode === 'all';
        let rx = 0, ry = 0, rtext = '';
        for (const chk of checks) {
          const cr = await evaluateStateCheck(ctx, cap, chk, frameCache);
          if (cr.hit && !rx && !ry && (cr.x || cr.y)) { rx = cr.x; ry = cr.y; }
          if (cr.hit && !rtext && cr.text) rtext = cr.text;
          if (matchMode === 'all' && !cr.hit) { ruleHit = false; break; }
          if (matchMode === 'any' && cr.hit) { ruleHit = true; break; }
        }
        if (ruleHit) {
          const stateName = String(rule.name);
          const consecutiveCount = recordStreak(stateName, cap);
          ctx.log(`状态识别命中：${stateName}${rtext ? `（${rtext}）` : ''}`, 'info', node.id);
          return ok('matched', {
            state: stateName,
            matched: true,
            x: rx,
            y: ry,
            text: rtext,
            detail: { rule: rule.name, consecutiveCount, ...captureSource(cap) },
            consecutiveCount,
          });
        }
      }
    }
    if (timeout <= 0 || (Date.now() - start) / 1000 >= timeout) {
      const seen = [];
      if (cap) {
        const prefix = `${cap.captureId}|`;
        for (const [k, lines] of ctx.ocrCache.entries()) {
          if (!k.startsWith(prefix) || !Array.isArray(lines) || !lines.length) continue;
          const txt = lines.map((l) => l.text).filter(Boolean).join(' ').trim();
          if (txt) seen.push(txt.slice(0, 60));
        }
      }
      ctx._detectStateStreaks.delete(streakKey);
      ctx.log(`状态识别未命中 (unknown)${seen.length ? `：${seen.slice(0, 4).join('; ')}` : ''}`, 'warn', node.id);
      return ok('unknown', { state: 'unknown', matched: false, x: 0, y: 0, text: '', detail: {}, consecutiveCount: 0 });
    }
    await ctx.sleep(interval);
  }
};


HANDLERS['vision.multi_check'] = async (ctx, node, p) => {
  const mode = text(p.mode, 'any').toLowerCase();
  let checks = p.checks;
  if (typeof checks === 'string') {
    try { checks = JSON.parse(checks); } catch { throw new NodeError('checks 必须是合法 JSON 数组'); }
  }
  if (!Array.isArray(checks) || !checks.length) {
    return ok('none', { results: {}, first: '', capture: {} });
  }
  const { nativeChecks, specList } = await buildScanChecks(ctx, checks);
  const frame = await scanFrame(ctx, nativeChecks, { ephemeral: true });
  const { results: scanResults } = frame;
  const scope = ctx.evalScope({ scan: scanResults });
  const results = {};
  let first = '';
  let matchedCount = 0;
  for (const spec of specList) {
    const m = evalWhen(spec, scanResults, scope);
    results[spec.id] = { ...(scanResults[spec.id] || {}), matched: m };
    if (m) {
      matchedCount += 1;
      if (!first) first = spec.id;
    }
  }
  const hit = mode === 'all' ? (specList.length > 0 && matchedCount === specList.length) : matchedCount > 0;
  return ok(hit ? 'matched' : 'none', { results, first, capture: captureSource(frame) });
};

HANDLERS['vision.hsv_analyze'] = async (ctx, node, p, inputs) => {
  if (ctx.dryRun && !ctx.window && !ctx.windowTitle()) {
    return new Result(null, { found: false, x: 0, y: 0, area: 0, angleDeg: 0, headingValid: false, ratio: 0, blobs: [] });
  }
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  if (typeof ctx.host.hsvBlobAnalyze !== 'function') {
    throw new NodeError('当前宿主不支持 hsvBlobAnalyze');
  }
  const space = text(p.hsvSpace, 'deg');
  const raw = await ctx.host.hsvBlobAnalyze({
    captureId: cap.captureId,
    region: toPhysicalRegion(regionOf(inputs, p), sc),
    hsvSpace: space,
    hMin: num(p.hMin, 0),
    hMax: num(p.hMax, space === 'opencv' ? 180 : 360),
    sMin: num(p.sMin, 0),
    sMax: num(p.sMax, space === 'opencv' ? 255 : 100),
    vMin: num(p.vMin, 0),
    vMax: num(p.vMax, space === 'opencv' ? 255 : 100),
    minArea: scaleAreaThreshold(integer(p.minArea, 20), sc, 1),
    maxArea: scaleAreaThreshold(integer(p.maxArea, 0), sc, 0),
    computeHeading: boolean(p.computeHeading, true),
  });
  const res = toLogicalBoxResult(raw, sc);
  return new Result(null, {
    found: !!res?.found,
    x: Number(res?.x || 0),
    y: Number(res?.y || 0),
    area: Number(res?.area || 0),
    angleDeg: Number(res?.angleDeg || 0),
    headingValid: !!res?.headingValid,
    ratio: Number(res?.ratio || 0),
    blobs: Array.isArray(res?.blobs) ? res.blobs : [],
  });
};

HANDLERS['vision.feature_match'] = async (ctx, node, p, inputs) => {
  if (ctx.dryRun && !ctx.window && !ctx.windowTitle()) {
    return new Result(null, { found: false, centerX: 0, centerY: 0, angleDeg: 0, scale: 1, inliers: 0, score: 0 });
  }
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  const image = await requireAsset(ctx, p.asset);
  if (typeof ctx.host.featureMatch !== 'function') {
    throw new NodeError('当前宿主不支持 featureMatch（需要 Tier 1 Pro 视觉内核）');
  }
  const raw = await ctx.host.featureMatch({
    captureId: cap.captureId,
    image,
    algorithm: text(p.algorithm, 'orb'),
    region: toPhysicalRegion(regionOf(inputs, p), sc),
    minInliers: integer(p.minInliers, 10),
    maxFeatures: integer(p.maxFeatures, 1200),
  });
  const res = toLogicalBoxResult(raw, sc);
  return new Result(null, {
    found: !!res?.found,
    centerX: Number(res?.centerX || 0),
    centerY: Number(res?.centerY || 0),
    angleDeg: Number(res?.angleDeg || 0),
    scale: Number(res?.scale || 1),
    inliers: Number(res?.inliers || 0),
    score: Number(res?.score || 0),
  });
};

HANDLERS['vision.detect_onnx'] = async (ctx, node, p, inputs) => {
  const modelPath = ctx.render(text(p.modelPath, '')).trim();
  if (!modelPath) {
    throw new NodeError('vision.detect_onnx 需要提供 modelPath（相对 data/ 或 data/user-data/ 的 .onnx 路径）');
  }
  if (ctx.dryRun && !ctx.window && !ctx.windowTitle()) {
    return new Result(null, { found: false, count: 0, x: 0, y: 0, label: '', score: 0, boxes: [] });
  }
  const cap = captureOrThrow(ctx, await ctx.capture());
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  if (typeof ctx.host.detectOnnx !== 'function') {
    throw new NodeError('当前宿主不支持 detectOnnx（需要 Tier 1 Pro 视觉内核）');
  }
  const labels = text(p.labels, '').split(/[,，\n]+/).map((s) => s.trim()).filter(Boolean);
  const raw = await ctx.host.detectOnnx({
    captureId: cap.captureId,
    modelPath,
    region: toPhysicalRegion(regionOf(inputs, p), sc),
    confidence: num(p.confidence, 0.35),
    iou: num(p.iou, 0.45),
    imgSize: integer(p.imgSize, 640),
    labels,
  });
  const res = toLogicalBoxResult(raw, sc);
  const boxes = Array.isArray(res?.boxes) ? res.boxes : [];
  const first = boxes[0] || null;
  return new Result(null, {
    found: boxes.length > 0,
    count: boxes.length,
    x: Number(first?.centerX || 0),
    y: Number(first?.centerY || 0),
    label: String(first?.label || ''),
    score: Number(first?.score || 0),
    boxes,
  });
};

module.exports = HANDLERS;
