'use strict';

const { isAssetName } = require('./util');

const CAPTURE_MODES = Object.freeze([
  'auto', 'fast_screen', 'fast', 'dxgi', 'wgc', 'wgc_hdr', 'screencast', 'background', 'bitblt', 'printwindow', 'screen',
]);

const SCAN_KINDS = Object.freeze([
  'pixels', 'color_ratio', 'find_color', 'template', 'diff', 'bar_fill', 'radial_fill',
  'hsv_ratio', 'hsv_blobs', 'guide_path', 'flash_spike', 'roi_diff', 'cursor_state',
  'audio_rms_spike', 'audio_band_energy', 'audio_template_match', 'always', 'expr',
]);
const staticUnsupported = new Set(['diff', 'roi_diff', 'flash_spike', 'cursor_state',
  'audio_rms_spike', 'audio_band_energy', 'audio_template_match', 'always', 'expr']);
const STATIC_SCAN_KINDS = Object.freeze(SCAN_KINDS.filter(k => !staticUnsupported.has(k)));

// Match the native parser's delimiters and Int32 bounds. A skipped point changes
// the truth value of both "all" and "any", even when other points were sampled.
function pixelRows(points) {
  if (typeof points !== 'string') return [];
  return points.split(/[;\r\n]+/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
}

function validPoint(row, size) {
  const parts = row.split(/[, \t]+/);
  if (parts.length < 3 || parts.length > 4 || !/^#?(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(parts[2])) return false;
  const [x, y] = parts;
  if (![x, y].every(v => /^-?\d+$/.test(v) && Number(v) >= -2147483648 && Number(v) <= 2147483647)) return false;
  if (size && (x < 0 || y < 0 || x >= size.width || y >= size.height)) return false;
  return parts.length === 3 || (/^\d+$/.test(parts[3]) && Number(parts[3]) <= 255);
}

function numeric(value) {
  return (typeof value === 'number' || typeof value === 'string' && value.trim() !== '') && Number.isFinite(Number(value));
}

// Compare against what the compiler actually forwarded. Do not maintain a
// second copy of the native field list. Only user-facing aliases are special.
const compiledAliases = { minFill: 'minFillRatio', maxFill: 'maxFillRatio', maxGapCols: 'gapTolerance', samples: 'sectors' };
function inspectCompiledCheck(when, check) {
  const errors = [];
  for (const [key, value] of Object.entries(when)) {
    if (['type', 'negate', 'enabled', 'name'].includes(key)) continue;
    if (check.kind === 'template' && (key === 'asset' || key === 'maskAsset')) continue;
    const alias = Object.hasOwn(compiledAliases, key) ? compiledAliases[key] : null;
    const output = alias && when[alias] === undefined ? alias : key;
    const label = check.id + ' ' + check.kind + ' ' + key;
    if (!Object.hasOwn(check, output) || ['templateKey', 'maskKey'].includes(key)) {
      errors.push(label + ' 不支持或未使用该参数');
    } else if (typeof check[output] === 'number' && !numeric(value)) {
      errors.push(label + ' 需要有效数值');
    } else if (typeof check[output] === 'boolean' && typeof value !== 'boolean') {
      errors.push(label + ' 需要布尔值');
    }
  }
  return errors;
}

function inspectChecks(items, { still = false, requireId = false, cdp = false, frameSize, assetExists } = {}) {
  const errors = [];
  const seen = new Set();
  if (!Array.isArray(items)) return ['checks 需要数组'];
  for (const [idx, item] of items.entries()) {
    const label = 'checks[' + idx + ']';
    if (item?.enabled === false) {
      if (still && requireId) errors.push(label + ' ' + (item.id ?? '') + ' 已禁用，请从评测请求移除');
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(label + ' 缺少条件对象');
      continue;
    }
    const id = String(item.id ?? (requireId ? '' : 'chk_' + idx));
    if ((item.id != null && !['string', 'number'].includes(typeof item.id)) || !id.trim() ||
        id !== id.trim() || ['__proto__', 'constructor', 'prototype'].includes(id)) errors.push(label + ' 缺少有效 id');
    if (seen.has(id)) errors.push(label + ' 重复 id ' + id);
    seen.add(id);
    const c = item.when ?? item;
    const kind = String(c.kind || c.type || '').toLowerCase();
    const fail = reason => errors.push(label + ' ' + id + ' ' + reason);
    if (item.when !== undefined && (!item.when || typeof item.when !== 'object' || Array.isArray(item.when))) fail('when 应为条件对象');
    if (item.when != null && (item.kind != null || item.type != null)) fail('不能同时指定外层 kind/type 和 when');
    if (still && requireId && item.when != null) {
      for (const key of Object.keys(item)) {
        if (!['id', 'name', 'enabled', 'when', 'kind', 'type'].includes(key)) fail('when 外不支持参数 ' + key);
      }
    }
    if (c.kind != null && c.type != null && c.kind !== c.type) fail('kind 和 type 冲突');
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') fail('enabled 需要布尔值');
    if (item.when && c.enabled !== undefined && c.enabled !== true) fail('enabled 应放在 when 外层');
    if (c.negate !== undefined && typeof c.negate !== 'boolean') fail('negate 需要布尔值');
    if (typeof (c.kind || c.type) !== 'string' || !SCAN_KINDS.includes(kind)) fail('未知或缺少 kind ' + kind);
    if (still && staticUnsupported.has(kind)) fail('静态单帧不支持 ' + kind + '，需要独立图像证据');
    if (cdp && kind === 'cursor_state' && (c.expectHash || c.expectShowing != null)) fail('CDP 只能验证 expectPointerLocked，不支持系统光标外观');
    if (kind === 'template') {
      const name = c.asset || c.image;
      if (!name) fail('缺少模板 asset');
      else if (!isAssetName(name)) fail('模板 asset 需要素材库原始文件名');
      else if (assetExists && !assetExists(name)) fail('找不到模板素材 ' + name);
      if (c.asset && c.image && c.asset !== c.image) fail('asset 与 image 冲突');
      if (c.scales !== undefined) {
        const scales = String(c.scales).split(/[,; \t]+/).filter(Boolean);
        if (!scales.length || scales.some(s => !numeric(s) || Number(s) <= 0.05 || Number(s) > 4)) fail('模板 scales 需要大于 0.05 且不超过 4 的倍率');
      }
      if (c.threshold !== undefined && (!numeric(c.threshold) || c.threshold < 0 || c.threshold > 1)) fail('模板 threshold 应在 0~1');
      if (c.grayscale !== undefined && typeof c.grayscale !== 'boolean') fail('grayscale 需要布尔值');
      if (c.maxResults !== undefined && (!numeric(c.maxResults) || !Number.isInteger(Number(c.maxResults)) || Number(c.maxResults) < 1 || Number(c.maxResults) > 20)) {
        fail('模板 maxResults 应为 1~20 的整数');
      }
      if (c.minPeakDistance !== undefined && (!numeric(c.minPeakDistance) || Number(c.minPeakDistance) < 0)) {
        fail('模板 minPeakDistance 应为非负数');
      }
      if (c.feature !== undefined && !['', 'color', 'gray', 'gradient'].includes(String(c.feature).trim().toLowerCase())) {
        fail('模板 feature 仅支持 color / gray / gradient');
      }
      if (c.maskAsset !== undefined && c.maskAsset !== '') {
        if (!isAssetName(c.maskAsset)) fail('模板 maskAsset 需要素材库原始文件名');
        else if (assetExists && !assetExists(c.maskAsset)) fail('找不到掩膜素材 ' + c.maskAsset);
      }
    }
    if (kind === 'expr' && !String(c.expr || c.expression || '').trim()) fail('缺少 expr');
    if (kind === 'audio_template_match') {
      const key = String(c.templateKey || c.key || '').trim();
      if (!key || key.length > 128) fail('templateKey 需要 1–128 字符，请先用 meo.audio.registerTemplate 注册');
    }
    if (['audio_rms_spike', 'audio_band_energy'].includes(kind) && String(c.slot || id).trim().length > 128) fail('音频 slot 最多 128 字符');
    if (kind === 'pixels') {
      const rows = pixelRows(c.points);
      if (!rows.length || rows.some(v => !validPoint(v, frameSize))) {
        fail('pixels.points 应由图内整数坐标 x,y,#rrggbb[,tolerance] 组成，容差 0~255');
      }
      if (c.mode !== undefined && !['all', 'any'].includes(String(c.mode).trim().toLowerCase())) fail('pixels.mode 只支持 all / any');
    }
    if (kind === 'color_ratio' || kind === 'hsv_ratio' || kind === 'find_color') {
      if (c.color !== undefined && !/^#?(?:[a-f\d]{3}|[a-f\d]{6})$/i.test(c.color)) fail('color 应为 #RRGGBB');
      if (c.tolerance !== undefined && (!numeric(c.tolerance) || c.tolerance < 0 || c.tolerance > 255)) fail('tolerance 应在 0~255');
      for (const key of ['minRatio', 'maxRatio']) {
        if (c[key] !== undefined && (!numeric(c[key]) || c[key] < 0 || c[key] > 1)) fail(key + ' 应在 0~1');
      }
      if (Number(c.minRatio) > Number(c.maxRatio)) fail('minRatio 不能大于 maxRatio');
      if (c.minCount !== undefined && (!numeric(c.minCount) || !Number.isInteger(Number(c.minCount)) || c.minCount < 0)) fail('minCount 应为非负整数');
    }
    if (kind === 'diff' && !Number(c.otherCaptureId)) fail('缺少 otherCaptureId');
    if (kind === 'roi_diff' && c.mode && !['prev_frame', 'ema'].includes(c.mode)) fail('mode 只支持 prev_frame / ema');
    if (c.region != null && c.region !== '') {
      const a = String(c.region).trim().split(/[,;\s]+/).map(Number);
      if (a.length !== 4 || !a.every(Number.isFinite) || a[2] <= 0 || a[3] <= 0) fail('region 应为 x,y,w,h');
    }
  }
  return errors;
}

function assertCheckResults(checks, results, { exact = false, requirePixelCount = false } = {}) {
  if (!results || typeof results !== 'object' || Array.isArray(results)) throw new Error('缺少检测结果字典');
  const errors = [];
  for (const { id, kind, points } of checks) {
    const item = Object.hasOwn(results, id) ? results[id] : null;
    if (!item) errors.push('缺少检测结果 ' + id);
    else if (item.ok === false || item.error) errors.push(id + ' ' + (item.error || '检测失败'));
    else if (typeof (item.matched ?? item.found) !== 'boolean') errors.push(id + ' 未返回 matched / found');
    else if (kind === 'pixels' && points !== undefined && (requirePixelCount || item.totalCount !== undefined)) {
      const expected = pixelRows(points).length;
      if (!expected || item.totalCount !== expected || (item.samples && item.samples.length !== expected)) {
        errors.push(id + ' 像素采样数不符，期望 ' + expected + '，totalCount=' + item.totalCount + '，samples=' + item.samples?.length);
      }
    }
  }
  if (exact && Object.keys(results).length !== checks.length) {
    const ids = new Set(checks.map(c => c.id));
    if (ids.size !== checks.length) errors.push('检测请求 id 重复');
    for (const key of Object.keys(results)) if (!ids.has(key)) errors.push('多余检测结果 ' + key);
  }
  if (errors.length) throw new Error(errors.join('，'));
}

module.exports = { CAPTURE_MODES, SCAN_KINDS, STATIC_SCAN_KINDS, inspectChecks, inspectCompiledCheck, assertCheckResults };
