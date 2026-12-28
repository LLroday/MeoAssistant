'use strict';

/**
 * GAP-141: Pure validation & contract definitions for declarative vision pipelines
 * and single-IPC batch multi-template matching.
 *
 * Shared layer — strictly zero engine/backend imports and zero I/O.
 */

const PIPELINE_OPS = Object.freeze([
  'rgb_range', 'hsv_range', 'ring_mask', 'grayscale', 'invert',
  'blur', 'threshold', 'adaptive_threshold', 'canny', 'morphology',
  'scale', 'pad',
]);

const PIPELINE_HEADS = Object.freeze([
  'mask_ratio', 'color_rects', 'profile_1d', 'match_template', 'match_best_template', 'ocr',
]);

const RANGE_OUTPUT_MODES = new Set(['mask', 'binary', 'binary_inv', 'text_on_white', 'masked_bgr']);
const THRESHOLD_TYPES = new Set(['binary', 'binary_inv', 'otsu', 'otsu_inv', 'tozero']);
const MORPH_MODES = new Set(['erode', 'dilate', 'open', 'close', 'gradient']);

function isFiniteNum(v) {
  return (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v));
}

function validatePipelineOps(ops) {
  if (ops === undefined || ops === null) return [];
  if (!Array.isArray(ops)) return ['ops 必须是算子数组'];
  if (ops.length > 32) return ['ops 算子链长度不能超过 32'];
  const errors = [];
  for (let i = 0; i < ops.length; i += 1) {
    const item = ops[i];
    const tag = `ops[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`${tag} 必须是对象`);
      continue;
    }
    const op = String(item.op || item.type || '').trim().toLowerCase();
    if (!op || !PIPELINE_OPS.includes(op)) {
      errors.push(`${tag} 未知算子「${op || '(空)'}」，支持：${PIPELINE_OPS.join(', ')}`);
      continue;
    }
    if ((op === 'rgb_range' || op === 'hsv_range') && item.output !== undefined) {
      const out = String(item.output).trim().toLowerCase();
      if (!RANGE_OUTPUT_MODES.has(out)) {
        errors.push(`${tag}.output 无效「${out}」，支持：${[...RANGE_OUTPUT_MODES].join(', ')}`);
      }
    }
    if (op === 'ring_mask') {
      for (const k of ['rInner', 'rOuter', 'innerRatio', 'outerRatio']) {
        if (item[k] !== undefined && (!isFiniteNum(item[k]) || Number(item[k]) < 0)) {
          errors.push(`${tag}.${k} 必须是非负数字`);
        }
      }
      if (item.rInner !== undefined && item.rOuter !== undefined && Number(item.rInner) >= Number(item.rOuter)) {
        errors.push(`${tag} 的 rInner 必须小于 rOuter`);
      }
      if (item.innerRatio !== undefined && item.outerRatio !== undefined && Number(item.innerRatio) >= Number(item.outerRatio)) {
        errors.push(`${tag} 的 innerRatio 必须小于 outerRatio`);
      }
    }
    if (op === 'threshold' && item.type !== undefined) {
      const tt = String(item.type).trim().toLowerCase();
      if (!THRESHOLD_TYPES.has(tt)) {
        errors.push(`${tag}.type 无效「${tt}」，支持：${[...THRESHOLD_TYPES].join(', ')}`);
      }
    }
    if (op === 'morphology' && item.mode !== undefined) {
      const mm = String(item.mode).trim().toLowerCase();
      if (!MORPH_MODES.has(mm)) {
        errors.push(`${tag}.mode 无效「${mm}」，支持：${[...MORPH_MODES].join(', ')}`);
      }
    }
    if (op === 'scale' && item.factor !== undefined) {
      const f = Number(item.factor);
      if (!isFiniteNum(item.factor) || f < 0.1 || f > 6) {
        errors.push(`${tag}.factor 必须在 0.1~6 之间`);
      }
    }
  }
  return errors;
}

function validatePipelineSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return ['pipeline 配置必须是对象（含 head 字段）'];
  }
  const errors = [];
  if (spec.region !== undefined && spec.region !== '') {
    const parts = String(spec.region).trim().split(/[,;\s]+/).map(Number);
    if (parts.length !== 4 || !parts.every(Number.isFinite) || parts[2] <= 0 || parts[3] <= 0) {
      errors.push('region 格式必须为 "x,y,w,h" 且宽高 > 0');
    }
  }
  errors.push(...validatePipelineOps(spec.ops));
  const head = spec.head;
  if (!head || typeof head !== 'object' || Array.isArray(head)) {
    errors.push('缺少 head 输出头配置对象');
    return errors;
  }
  const kind = String(head.kind || head.type || '').trim().toLowerCase();
  if (!kind || !PIPELINE_HEADS.includes(kind)) {
    errors.push(`head.kind 无效「${kind || '(空)'}」，支持：${PIPELINE_HEADS.join(', ')}`);
    return errors;
  }
  if (kind === 'mask_ratio') {
    for (const k of ['minRatio', 'maxRatio']) {
      if (head[k] !== undefined && (!isFiniteNum(head[k]) || Number(head[k]) < 0 || Number(head[k]) > 1)) {
        errors.push(`head.${k} 必须在 0~1 之间`);
      }
    }
    if (head.minRatio !== undefined && head.maxRatio !== undefined && Number(head.minRatio) > Number(head.maxRatio)) {
      errors.push('head.minRatio 不能大于 head.maxRatio');
    }
  }
  if (kind === 'profile_1d' && head.axis !== undefined) {
    const ax = String(head.axis).trim().toLowerCase();
    if (ax !== 'x' && ax !== 'y') errors.push('head.axis 仅支持 "x" 或 "y"');
  }
  if (kind === 'match_best_template') {
    if (!Array.isArray(head.templates) || head.templates.length === 0) {
      errors.push('head.kind="match_best_template" 必须提供非空 head.templates 数组');
    }
  }
  if (kind === 'match_template') {
    const hasSingle = Boolean(head.asset || head.image || head.templateKey);
    const hasArr = Array.isArray(head.templates) && head.templates.length > 0;
    if (!hasSingle && !hasArr) {
      errors.push('head.kind="match_template" 必须提供 asset（或 image/templateKey）');
    }
  }
  return errors;
}

function validateMatchTemplatesSpec(templates, opts = {}) {
  const errors = [];
  if (!Array.isArray(templates) || templates.length === 0) {
    errors.push('templates 必须是非空数组');
    return errors;
  }
  if (templates.length > 256) {
    errors.push('单次批量匹配 templates 数量不能超过 256');
  }
  for (let i = 0; i < templates.length; i += 1) {
    const item = templates[i];
    if (typeof item === 'string') {
      if (!item.trim()) errors.push(`templates[${i}] 不能为空字符串`);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`templates[${i}] 必须是素材文件名或配置对象`);
      continue;
    }
    if (!item.asset && !item.image && !item.templateKey) {
      errors.push(`templates[${i}] 缺少 asset（或 image/templateKey）`);
    }
    if (item.threshold !== undefined && (!isFiniteNum(item.threshold) || Number(item.threshold) < 0 || Number(item.threshold) > 1)) {
      errors.push(`templates[${i}].threshold 必须在 0~1 之间`);
    }
  }
  if (opts && typeof opts === 'object') {
    errors.push(...validatePipelineOps(opts.ops));
    if (opts.threshold !== undefined && (!isFiniteNum(opts.threshold) || Number(opts.threshold) < 0 || Number(opts.threshold) > 1)) {
      errors.push('threshold 必须在 0~1 之间');
    }
    if (opts.topK !== undefined && (!isFiniteNum(opts.topK) || Number(opts.topK) < 1 || Number(opts.topK) > 64)) {
      errors.push('topK 必须在 1~64 之间');
    }
  }
  return errors;
}

module.exports = {
  PIPELINE_OPS,
  PIPELINE_HEADS,
  validatePipelineOps,
  validatePipelineSpec,
  validateMatchTemplatesSpec,
};
