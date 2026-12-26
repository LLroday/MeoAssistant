'use strict';

const { inspectChecks } = require('./scan-contract');

const FIELDS = {
  pixels: ['points', 'mode'],
  hsv_ratio: ['region', 'hMin', 'hMax', 'sMin', 'sMax', 'vMin', 'vMax', 'minRatio', 'maxRatio', 'minCount', 'step'],
  color_ratio: ['region', 'color', 'tolerance', 'minRatio', 'minCount'],
  roi_diff: ['region', 'mode', 'step', 'emaAlpha', 'pixelThreshold', 'minMeanDiff', 'minChangedRatio', 'warmupFrames'],
};

function visualCue(sensor, slot, target) {
  const kind = sensor?.kind;
  if (!Object.hasOwn(FIELDS, kind)) throw new Error('请选择像素、色比、HSV 色比或时序差分作为触发条件');
  const when = { kind };
  for (const [k, v] of Object.entries(sensor)) {
    if (k === 'id' || k === 'kind') continue;
    if (!FIELDS[kind].includes(k)) throw new Error('条件字段不支持 ' + k);
    if (k === 'mode') {
      if (!(kind === 'pixels' ? ['any', 'all'] : ['prev_frame', 'ema']).includes(v)) throw new Error('无效条件模式');
    } else if (k === 'color') {
      if (typeof v !== 'string' || !/^#[a-f0-9]{6}$/i.test(v)) throw new Error('颜色需要 #RRGGBB');
    } else if (k === 'points' || k === 'region') {
      if (typeof v !== 'string' || v.length > 4096 || v.includes('=')) throw new Error('需要具体的采样坐标');
    } else {
      const limit = /Ratio|emaAlpha/.test(k) ? 1 : /^h[M]/.test(k) ? 360 : /^[sv]M/.test(k) ? 100 : k === 'minCount' ? target.reference_width * target.reference_height : 255;
      if (!Number.isFinite(v) || v < 0 || v > limit) throw new Error('检测参数越界 ' + k);
    }
    when[k] = v;
  }
  if (kind === 'color_ratio' && !when.color) throw new Error('色比需要目标颜色');
  if (kind === 'roi_diff') when.slot = slot;
  if (kind === 'hsv_ratio' && ((when.minRatio ?? 0) > (when.maxRatio ?? 1)
      || (when.sMin ?? 0) > (when.sMax ?? 100) || (when.vMin ?? 0) > (when.vMax ?? 100))) {
    throw new Error('HSV 占比、饱和度或明度上下限相反');
  }
  const errors = inspectChecks([{ id: 'cue', when }]);
  if (errors.length) throw new Error(errors.join('，'));
  const regions = kind === 'pixels'
    ? when.points.split(/[;\r\n]+/).map(v => v.trim()).filter(Boolean).map(v => [...v.split(/[,\s]+/).slice(0, 2).map(Number), 1, 1])
    : [String(when.region || '').trim().split(/[,;\s]+/).map(Number)];
  for (const [x, y, w, h] of regions) {
    if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || x + w > target.reference_width || y + h > target.reference_height) {
      throw new Error('采样区域缺失或超出参考客户区');
    }
  }
  return when;
}

module.exports = { visualCue };
