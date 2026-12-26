'use strict';

const SCAN_KINDS = Object.freeze([
  'pixels', 'color_ratio', 'find_color', 'template', 'diff', 'bar_fill', 'radial_fill',
  'hsv_ratio', 'hsv_blobs', 'guide_path', 'flash_spike', 'roi_diff', 'cursor_state',
  'audio_rms_spike', 'audio_band_energy', 'audio_template_match', 'always', 'expr',
]);
const staticUnsupported = new Set(['diff', 'roi_diff', 'flash_spike', 'cursor_state',
  'audio_rms_spike', 'audio_band_energy', 'audio_template_match']);

function inspectChecks(items, { still = false, requireId = false, cdp = false } = {}) {
  const errors = [];
  const seen = new Set();
  if (!Array.isArray(items)) return ['checks 需要数组'];
  for (const [idx, item] of items.entries()) {
    if (item?.enabled === false) continue;
    const label = 'checks[' + idx + ']';
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(label + ' 缺少条件对象');
      continue;
    }
    const id = String(item.id ?? (requireId ? '' : 'chk_' + idx));
    if (!id.trim() || id !== id.trim() || ['__proto__', 'constructor', 'prototype'].includes(id)) errors.push(label + ' 缺少有效 id');
    if (seen.has(id)) errors.push(label + ' 重复 id ' + id);
    seen.add(id);
    const c = item.when ?? item;
    const kind = String(c.kind || c.type || '').toLowerCase();
    const fail = reason => errors.push(label + ' ' + id + ' ' + reason);
    if (!SCAN_KINDS.includes(kind)) fail('未知或缺少 kind ' + kind);
    if (still && staticUnsupported.has(kind)) fail('静态单帧不支持 ' + kind + '，请用录制序列评测');
    if (cdp && kind === 'cursor_state' && (c.expectHash || c.expectShowing != null)) fail('CDP 只能验证 expectPointerLocked，不支持系统光标外观');
    if (kind === 'template' && !String(c.asset || c.image || '').trim()) fail('缺少模板 asset');
    if (kind === 'expr' && !String(c.expr || c.expression || '').trim()) fail('缺少 expr');
    if (kind === 'audio_template_match') {
      const key = String(c.templateKey || c.key || '').trim();
      if (!key || key.length > 128) fail('templateKey 需要 1–128 字符，请先用 meo.audio.registerTemplate 注册');
    }
    if (['audio_rms_spike', 'audio_band_energy'].includes(kind) && String(c.slot || id).trim().length > 128) fail('音频 slot 最多 128 字符');
    if (kind === 'pixels') {
      const rows = String(c.points || '').trim().split(/[;\r\n]+/).map(v => v.trim()).filter(v => v && !v.startsWith('#'));
      if (!rows.length || rows.some(v => !/^-?\d+[,\s]+-?\d+[,\s]+#?(?:[a-f\d]{3}|[a-f\d]{6})(?:[,\s]+\d+)?$/i.test(v))) {
        fail('pixels.points 应由 x,y,#rrggbb[,tolerance] 组成');
      }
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

function assertCheckResults(checks, results) {
  const errors = [];
  for (const { id } of checks) {
    const item = results && Object.hasOwn(results, id) ? results[id] : null;
    if (!item) errors.push('缺少检测结果 ' + id);
    else if (item.ok === false || item.error) errors.push(id + ' ' + (item.error || '检测失败'));
    else if (typeof (item.matched ?? item.found) !== 'boolean') errors.push(id + ' 未返回 matched / found');
  }
  if (errors.length) throw new Error(errors.join('，'));
}

module.exports = { SCAN_KINDS, inspectChecks, assertCheckResults };
