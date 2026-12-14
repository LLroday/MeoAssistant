'use strict';

/**
 * Generic Single-Scan Segmented Slot / Gauge Bar Counter (GAP-91).
 *
 * Responsibility (Perception Layer):
 *  - Divides a rectangular segmented bar (horizontal or vertical) into N equal cells,
 *    applies centered core inset (`insetRatio`) to resist cell borders & DPI jitter,
 *    and evaluates all N cells in ONE single `sdk.scan` batch (1 frame, 1 IPC, <2ms).
 *  - Cross-genre: segmented health/poise/charge pips, probability/pity slot bars,
 *    step progress indicators, battery/signal meters.
 */

const { parseRegionRect } = require('./ocr');

function buildSlotRegions(region, count, opts = {}) {
  const rect = typeof region === 'string'
    ? parseRegionRect(region)
    : (region && typeof region === 'object'
      ? {
          x: Number(region.x ?? region.left ?? 0),
          y: Number(region.y ?? region.top ?? 0),
          w: Number(region.w ?? region.width ?? 0),
          h: Number(region.h ?? region.height ?? 0),
        }
      : null);
  const n = Math.trunc(Number(count) || 0);
  if (!rect || !Number.isFinite(rect.w) || !Number.isFinite(rect.h) || rect.w <= 0 || rect.h <= 0) {
    throw new Error(`countSlots 需要有效的 region ("x,y,w,h")，当前值：${JSON.stringify(region)}`);
  }
  if (n < 1 || n > 64) {
    throw new Error(`countSlots 需要有效的 count (1..64)，当前值：${count}`);
  }
  const dir = String(opts.direction || 'horizontal').trim().toLowerCase() === 'vertical'
    ? 'vertical'
    : 'horizontal';
  const inset = Math.max(0, Math.min(0.45, Number(opts.insetRatio ?? 0.18)));
  const crossInset = Math.max(0, Math.min(0.45, Number(opts.crossInsetRatio ?? 0.05)));
  const regions = [];

  if (dir === 'horizontal') {
    const pitch = rect.w / n;
    const padX = pitch * inset;
    const padY = rect.h * crossInset;
    const cw = Math.max(2, Math.round(pitch - padX * 2));
    const ch = Math.max(2, Math.round(rect.h - padY * 2));
    const ry = Math.round(rect.y + padY);
    for (let i = 0; i < n; i += 1) {
      const rx = Math.round(rect.x + i * pitch + padX);
      regions.push(`${rx},${ry},${cw},${ch}`);
    }
  } else {
    const pitch = rect.h / n;
    const padY = pitch * inset;
    const padX = rect.w * crossInset;
    const cw = Math.max(2, Math.round(rect.w - padX * 2));
    const ch = Math.max(2, Math.round(pitch - padY * 2));
    const rx = Math.round(rect.x + padX);
    for (let i = 0; i < n; i += 1) {
      const ry = Math.round(rect.y + i * pitch + padY);
      regions.push(`${rx},${ry},${cw},${ch}`);
    }
  }
  return regions;
}

async function countSlots(sdk, opts = {}) {
  if (!opts || typeof opts !== 'object') {
    throw new Error('countSlots 需要传入配置对象 { region, count, color|hsv, ... }');
  }
  const regions = buildSlotRegions(opts.region, opts.count, opts);
  const hasColor = typeof opts.color === 'string' && opts.color.trim().length > 0;
  const hasHsv = opts.hsv && typeof opts.hsv === 'object';
  if (!hasColor && !hasHsv) {
    throw new Error('countSlots 必须指定 color ("#RRGGBB") 或 hsv ({ hMin, hMax, sMin, sMax, vMin, vMax })');
  }

  const minRatio = Math.max(0.001, Math.min(1, Number(opts.minRatio ?? 0.18)));
  const tolerance = Math.max(0, Math.min(255, Math.round(Number(opts.tolerance ?? 35))));
  const countMode = String(opts.mode || 'contiguous').trim().toLowerCase() === 'total'
    ? 'total'
    : 'contiguous';
  const retries = Math.max(0, Math.min(10, Math.trunc(Number(opts.retries ?? 1))));
  const retryDelaySec = Math.max(0.05, Math.min(5, Number(opts.retryDelaySec ?? 0.25)));
  const requireAtLeast = Math.max(0, Math.trunc(Number(opts.requireAtLeast ?? (retries > 0 ? 1 : 0))));
  const scanMode = opts.scanMode || opts.captureMode || 'auto';

  const checks = regions.map((reg, idx) => {
    if (hasHsv) {
      return {
        id: `s${idx}`,
        kind: 'hsv_ratio',
        region: reg,
        hsvSpace: opts.hsv.hsvSpace || 'deg',
        hMin: Number(opts.hsv.hMin ?? 0),
        hMax: Number(opts.hsv.hMax ?? 360),
        sMin: Number(opts.hsv.sMin ?? 0),
        sMax: Number(opts.hsv.sMax ?? 100),
        vMin: Number(opts.hsv.vMin ?? 0),
        vMax: Number(opts.hsv.vMax ?? 100),
        minRatio,
      };
    }
    return {
      id: `s${idx}`,
      kind: 'color_ratio',
      region: reg,
      color: opts.color.trim(),
      tolerance,
      minRatio,
      minCount: Math.max(1, Math.trunc(Number(opts.minCount ?? 1))),
    };
  });

  let lastResult = null;
  for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
    const scanRes = await sdk.scan(checks, {
      mode: scanMode,
      ephemeral: true,
    });
    const results = (scanRes && scanRes.results) ? scanRes.results : {};
    const ratios = [];
    const activeIndices = [];
    let contiguousActive = 0;
    let contigBroken = false;
    for (let i = 0; i < regions.length; i += 1) {
      const r = Number(results[`s${i}`]?.ratio || 0);
      ratios.push(Math.round(r * 1000) / 1000);
      const active = r >= minRatio;
      if (active) {
        activeIndices.push(i);
        if (!contigBroken) contiguousActive += 1;
      } else {
        contigBroken = true;
      }
    }
    const totalActive = activeIndices.length;
    const selectedCount = countMode === 'total' ? totalActive : contiguousActive;
    lastResult = {
      ok: Boolean(scanRes && scanRes.ok !== false),
      count: selectedCount,
      totalActive,
      contiguousActive,
      activeIndices,
      ratios,
      regions,
      attempts: attempt,
    };
    if (selectedCount >= requireAtLeast || attempt > retries) {
      return lastResult;
    }
    if (typeof sdk.sleep === 'function') {
      await sdk.sleep(retryDelaySec);
    }
  }
  return lastResult;
}

module.exports = {
  buildSlotRegions,
  countSlots,
};
