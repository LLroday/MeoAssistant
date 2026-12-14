'use strict';

const { NodeError } = require('../primitives');
const { num, integer, boolean, text } = require('../../shared/util');
const { findText: matchText, extractNumber, defaultPadForRegion } = require('../ocr');
const {
  toPhysicalRegion,
  toPhysicalPointsSpec,
  scaleAreaThreshold,
  adaptScalesParam,
} = require('../coord-space');

/* ───────────────────────── 通用 ───────────────────────── */

function regionOf(inputs, p) {
  const v = inputs.region;
  return text(v !== undefined && v !== null && v !== '' ? v : (p.region || ''));
}

function regionToStr(value) {
  if (!value) return '';
  if (typeof value === 'object') {
    if (Array.isArray(value)) return value.slice(0, 4).join(',');
    return `${value.x ?? 0},${value.y ?? 0},${value.w ?? 0},${value.h ?? 0}`;
  }
  return String(value);
}

function fmtImageResult(res) {
  return {
    found: !!res.found, count: res.count || 0,
    x: res.x || 0, y: res.y || 0,
    centerX: res.centerX || 0, centerY: res.centerY || 0,
    score: Math.round((Number(res.score) || 0) * 10000) / 10000,
  };
}

function coordsOf(inputs, p) {
  const x = inputs.x, y = inputs.y;
  if (x === null || x === undefined || text(x) === '' || y === null || y === undefined || text(y) === '') return null;
  return [num(x, 0), num(y, 0)];
}

async function focusIfNeeded(ctx, p) {
  if (typeof ctx.isBackgroundMode === 'function' && ctx.isBackgroundMode(p?.inputMode)) return;
  if (boolean(p.focus, false) || ctx.settings.focus_before_input) await ctx.focusTarget(p?.inputMode);
}

async function requireAsset(ctx, name) {
  const clean = text(name).trim();
  if (!clean) throw new NodeError('未选择素材图片');
  const data = await ctx.asset(clean);
  if (!data || !data.base64) throw new NodeError(`找不到素材图片: ${clean}`);
  return data.base64;
}

function captureOrThrow(ctx, capture) {
  if (!capture) throw new NodeError('没有可用画面（试运行未指定窗口）');
  return capture;
}

async function tryCapture(ctx, node) {
  try {
    return captureOrThrow(ctx, await ctx.capture(true));
  } catch (e) {
    if (e instanceof NodeError) {
      ctx.log(e.message, 'warn', node.id);
      return null;
    }
    throw e;
  }
}

async function ocrCapture(ctx, capture, region, scale = 0, pad = undefined, lang = '', preprocessOpts = null) {
  return ctx.ocr(capture, regionToStr(region), scale, pad, lang, preprocessOpts);
}

function isNumericVerify(verify) {
  const v = text(verify, '').trim();
  return v === 'number_changed' || v === 'number_decreased' || v === 'number_increased';
}

function parseBaselineNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const cleaned = String(value).trim().replace(/[,\s]+/g, '');
  if (!cleaned || !/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

async function readVerifyNumber(ctx, cap, region) {
  const reg = regionToStr(region);
  const scale = reg ? 3 : 0;
  const pad = defaultPadForRegion(reg);
  const lines = typeof ctx.ocr === 'function'
    ? await ctx.ocr(cap, reg, scale, pad || undefined)
    : await ocrCapture(ctx, cap, reg, scale);
  let parsed = extractNumber(lines, { pattern: '[\\d,]+' });
  if (!parsed.found && typeof ctx.ocr === 'function') {
    const altLines = await ctx.ocr(cap, reg, scale, pad || undefined, '', { preprocess: 'invert_contrast' });
    parsed = extractNumber(altLines, { pattern: '[\\d,]+' });
  }
  return parsed;
}

async function evalVerify(ctx, spec, baselineCapture = null, baselineState = null) {
  const verify = text(spec.verify, 'region_changed');
  const reg = text(spec.verifyRegion, '');
  const val = text(spec.verifyValue, '');
  const mode = text(spec.verifyMode, 'contains');
  const threshold = num(spec.threshold, 0);
  const tolerance = integer(spec.tolerance, 25);

  if (verify === 'window_appear' || verify === 'window_disappear') {
    const win = await ctx.host.findWindow(val);
    const hit = verify === 'window_appear' ? !!win : !win;
    return { ok: hit, text: win?.title || '', diff: 0 };
  }

  const cap = captureOrThrow(ctx, await ctx.capture(true));
  const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
  const physReg = sc?.active ? toPhysicalRegion(reg, sc) : reg;
  if (verify === 'region_changed') {
    if (!baselineCapture) return { ok: false, text: '', diff: 0 };
    const diffRes = await ctx.host.regionDiff(baselineCapture.captureId, cap.captureId, physReg);
    const d = Number(diffRes?.meanDiff || 0);
    const minDiff = threshold > 0 ? threshold : 2.5;
    return { ok: d >= minDiff, text: '', diff: d };
  }
  if (isNumericVerify(verify)) {
    let baseNum = parseBaselineNumber(spec.verifyValue);
    if (baseNum === null && baselineState && Number.isFinite(baselineState.number)) {
      baseNum = baselineState.number;
    }
    if (baseNum === null && baselineCapture) {
      const baseParsed = await readVerifyNumber(ctx, baselineCapture, reg);
      if (baseParsed.found) {
        baseNum = baseParsed.value;
        if (baselineState && typeof baselineState === 'object') baselineState.number = baseNum;
      }
    }
    if (baseNum === null) {
      return { ok: false, text: '', diff: 0, numericMissing: true };
    }
    const cur = await readVerifyNumber(ctx, cap, reg);
    if (!cur.found) {
      return { ok: false, text: cur.rawText || '', diff: 0, numericMissing: true };
    }
    const delta = cur.value - baseNum;
    const minDelta = threshold > 0 ? threshold : 0;
    const maxDelta = num(spec.maxDelta, 0);
    if (maxDelta > 0 && Math.abs(delta) > maxDelta) {
      return { ok: false, text: cur.text, diff: delta, value: cur.value, numericMissing: false, implausible: true };
    }
    let hit = false;
    if (verify === 'number_decreased') {
      hit = minDelta > 0 ? (baseNum - cur.value) >= minDelta : cur.value < baseNum;
    } else if (verify === 'number_increased') {
      hit = minDelta > 0 ? (cur.value - baseNum) >= minDelta : cur.value > baseNum;
    } else {
      hit = minDelta > 0 ? Math.abs(delta) >= minDelta : cur.value !== baseNum;
    }
    return { ok: hit, text: cur.text, diff: delta, value: cur.value, numericMissing: false };
  }
  if (verify === 'text_appear' || verify === 'text_disappear') {
    const lines = await ocrCapture(ctx, cap, reg);
    const minScore = threshold > 0 && threshold <= 1 ? threshold : 0;
    const res = matchText(lines, val, mode, false, minScore);
    const hit = verify === 'text_appear' ? !!res.found : !res.found;
    return { ok: hit, text: res.text || '', diff: 0 };
  }
  if (verify === 'image_appear' || verify === 'image_disappear') {
    const image = await requireAsset(ctx, val);
    const th = threshold > 0 ? threshold : 0.8;
    const res = await ctx.host.matchTemplate({
      captureId: cap.captureId, image, threshold: th, region: physReg,
      maxResults: 1, scales: adaptScalesParam('1.0', sc), grayscale: false,
    });
    const hit = verify === 'image_appear' ? !!res.found : !res.found;
    return { ok: hit, text: '', diff: Number(res.score || 0) };
  }
  if (verify === 'pixels_match' || verify === 'pixels_mismatch') {
    let pts = val;
    let pMode = 'all';
    if (/^any:/i.test(pts.trim())) {
      pMode = 'any';
      pts = pts.trim().slice(4);
    }
    const physPts = sc?.active ? toPhysicalPointsSpec(pts, sc) : pts;
    const res = await ctx.host.checkPixels(cap.captureId, physPts, pMode);
    const hit = verify === 'pixels_match' ? !!res.matched : !res.matched;
    return { ok: hit, text: '', diff: Number(res.matchedCount || 0) };
  }
  if (verify === 'color_appear' || verify === 'color_disappear') {
    const minRatio = threshold > 0 ? threshold : 0.05;
    const minCount = scaleAreaThreshold(5, sc, 1);
    const res = await ctx.host.colorRatio(cap.captureId, val || '#ffffff', tolerance, physReg, minRatio, minCount);
    const hit = verify === 'color_appear' ? !!res.found : !res.found;
    return { ok: hit, text: '', diff: Number(res.ratio || 0) };
  }
  return { ok: false, text: '', diff: 0 };
}


module.exports = {
  regionOf,
  regionToStr,
  fmtImageResult,
  coordsOf,
  focusIfNeeded,
  requireAsset,
  captureOrThrow,
  tryCapture,
  ocrCapture,
  isNumericVerify,
  parseBaselineNumber,
  readVerifyNumber,
  evalVerify,
};
