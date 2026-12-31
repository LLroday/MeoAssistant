'use strict';

const { CAPTURE_MODES, inspectChecks, inspectCompiledCheck, assertCheckResults } = require('../shared/scan-contract');
const { isStopError } = require('./primitives');
const { evaluate, isExpr, exprSource } = require('../shared/expr');
const { num, integer, boolean, text } = require('../shared/util');
const {
  toPhysicalPoint,
  toPhysicalRegion,
  toPhysicalPointsSpec,
  scaleAreaThreshold,
  adaptScalesParam,
  toLogicalBoxResult,
} = require('./coord-space');

function copyColorPredParams(when, chk) {
  if (when.color) {
    chk.color = text(when.color, '#ffffff');
    if (when.tolerance !== undefined) chk.tolerance = integer(when.tolerance, 28);
  }
  if (when.hsvSpace) chk.hsvSpace = text(when.hsvSpace, 'std');
  for (const k of ['hMin', 'hMax', 'sMin', 'sMax', 'vMin', 'vMax']) {
    if (when[k] !== undefined) chk[k] = num(when[k], 0);
  }
}

/**
 * Convert a list of condition specs ({ id, when }) into native winhelper `scan` checks.
 * Returns { nativeChecks, specList } where each specList item preserves { id, when, isNative }.
 */
async function buildScanChecks(ctx, items, options = {}) {
  const problems = inspectChecks(items, options);
  if (problems.length) throw new Error(problems.join('，'));
  if (!ctx.window && ctx.flow?.target?.reference_width && ctx.effectiveInputMode?.() !== 'cdp' && !ctx.dryRun) {
    await ctx.resolveWindow?.();
  }
  const nativeChecks = [];
  const specList = [];
  const cidOpt = integer(options.captureId, 0);
  const scaleRef = (cidOpt > 0 && ctx.captureCache && integer(ctx.captureCache.captureId, 0) === cidOpt)
    ? ctx.captureCache
    : ctx.window;
  const sc = typeof ctx?.getCoordScale === 'function' ? ctx.getCoordScale(scaleRef) : null;
  const rScale = sc?.active ? (sc.sx + sc.sy) * 0.5 : 1;
  for (let i = 0; i < (items || []).length; i += 1) {
    const item = items[i];
    if (!item || item.enabled === false) continue;
    const id = String(item.id ?? `chk_${i}`);
    const when = item.when || item;
    const kind = String(when.kind || when.type || '').toLowerCase();
    if (kind === 'always' || kind === 'expr') {
      specList.push({ id, item, when, kind, isNative: false });
      continue;
    }
    const chk = { id, kind };
    if (kind === 'pixels') {
      chk.points = toPhysicalPointsSpec(text(when.points, ''), sc);
      chk.mode = text(when.mode, 'all');
    } else if (kind === 'color_ratio') {
      chk.color = text(when.color, '#ffffff');
      chk.tolerance = integer(when.tolerance, 25);
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      chk.minRatio = num(when.minRatio, 0.05);
      chk.minCount = scaleAreaThreshold(integer(when.minCount, 10), sc, 1);
    } else if (kind === 'find_color') {
      chk.color = text(when.color, '#ffffff');
      chk.tolerance = integer(when.tolerance, 20);
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
    } else if (kind === 'template') {
      const assetName = text(when.asset || when.image, '').trim();
      if (!assetName) throw new Error(id + ' 缺少模板');
      if (typeof ctx.asset === 'function') {
        let asset;
        try { asset = await ctx.asset(assetName); }
        catch (e) {
          if (isStopError(e)) throw e;
          problems.push(id + ' 无法读取模板 ' + assetName + ' ' + e.message);
          continue;
        }
        if (!asset?.base64) { problems.push(id + ' 找不到模板素材 ' + assetName); continue; }
        chk.image = asset.base64;
        chk.templateKey = `${asset.name}:${asset.mtime || 0}`;
      } else {
        chk.image = assetName;
        chk.templateKey = assetName;
      }
      chk.threshold = num(when.threshold, 0.8);
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      chk.scales = adaptScalesParam(text(when.scales, '1.0'), sc);
      chk.grayscale = boolean(when.grayscale, false);
      chk.maxResults = Math.max(1, Math.min(20, integer(when.maxResults, 1)));
      if (when.minPeakDistance !== undefined) {
        chk.minPeakDistance = Math.max(0, Math.round(num(when.minPeakDistance, 0) * rScale));
      }
      if (when.feature !== undefined && text(when.feature, '').trim()) {
        chk.feature = text(when.feature, '').trim().toLowerCase();
      }
      const maskAssetName = text(when.maskAsset, '').trim();
      if (maskAssetName) {
        if (typeof ctx.asset === 'function') {
          let ma;
          try { ma = await ctx.asset(maskAssetName); }
          catch (e) {
            if (isStopError(e)) throw e;
            problems.push(id + ' 无法读取掩膜素材 ' + maskAssetName + ' ' + e.message);
            continue;
          }
          if (!ma?.base64) { problems.push(id + ' 找不到掩膜素材 ' + maskAssetName); continue; }
          chk.mask = ma.base64;
          chk.maskKey = `${ma.name}:${ma.mtime || 0}`;
        } else {
          chk.mask = maskAssetName;
          chk.maskKey = maskAssetName;
        }
      }
    } else if (kind === 'diff') {
      chk.otherCaptureId = integer(when.otherCaptureId, 0);
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      chk.threshold = num(when.threshold, 2.5);
    } else if (kind === 'bar_fill') {
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      copyColorPredParams(when, chk);
      if (when.orientation) chk.orientation = text(when.orientation, 'horizontal');
      if (when.direction) chk.direction = text(when.direction, 'ltr');
      if (when.fillMode) chk.fillMode = text(when.fillMode, 'extent');
      if (when.minSliceCoverage !== undefined) chk.minSliceCoverage = num(when.minSliceCoverage, 0.3);
      const minFillVal = when.minFillRatio !== undefined ? when.minFillRatio : when.minFill;
      if (minFillVal !== undefined) chk.minFillRatio = num(minFillVal, 0.02);
      const maxFillVal = when.maxFillRatio !== undefined ? when.maxFillRatio : when.maxFill;
      if (maxFillVal !== undefined) chk.maxFillRatio = num(maxFillVal, 1.0);
      const gapVal = when.gapTolerance !== undefined ? when.gapTolerance : when.maxGapCols;
      if (gapVal !== undefined) chk.gapTolerance = Math.max(0, Math.round(num(gapVal, 8) * rScale));
    } else if (kind === 'radial_fill') {
      copyColorPredParams(when, chk);
      if (when.cx !== undefined && when.cy !== undefined) {
        const pt = toPhysicalPoint(num(when.cx, 0), num(when.cy, 0), sc);
        chk.cx = pt.x;
        chk.cy = pt.y;
      } else if (when.region) {
        chk.region = toPhysicalRegion(text(when.region, ''), sc);
      }
      if (when.rInner !== undefined) chk.rInner = Math.max(1, Math.round(num(when.rInner, 24) * rScale));
      if (when.rOuter !== undefined) chk.rOuter = Math.max(2, Math.round(num(when.rOuter, 34) * rScale));
      const sectorsVal = when.sectors !== undefined ? when.sectors : when.samples;
      if (sectorsVal !== undefined) chk.sectors = integer(sectorsVal, 36);
      if (when.startAngleDeg !== undefined) chk.startAngleDeg = num(when.startAngleDeg, -90);
      if (when.clockwise !== undefined) chk.clockwise = boolean(when.clockwise, true);
      const rMinFill = when.minFillRatio !== undefined ? when.minFillRatio : when.minFill;
      if (rMinFill !== undefined) chk.minFillRatio = num(rMinFill, 0.85);
      const rMaxFill = when.maxFillRatio !== undefined ? when.maxFillRatio : when.maxFill;
      if (rMaxFill !== undefined) chk.maxFillRatio = num(rMaxFill, 1.0);
      if (when.minInnerV !== undefined) chk.minInnerV = num(when.minInnerV, 0);
      if (when.maxInnerV !== undefined) chk.maxInnerV = num(when.maxInnerV, 100);
    } else if (kind === 'hsv_ratio') {
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      copyColorPredParams(when, chk);
      if (when.step !== undefined) chk.step = integer(when.step, 1);
      if (when.minRatio !== undefined) chk.minRatio = num(when.minRatio, 0.02);
      if (when.maxRatio !== undefined) chk.maxRatio = num(when.maxRatio, 1.0);
      if (when.minCount !== undefined) chk.minCount = scaleAreaThreshold(integer(when.minCount, 8), sc, 1);
    } else if (kind === 'hsv_blobs') {
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      copyColorPredParams(when, chk);
      if (when.step !== undefined) chk.step = integer(when.step, 2);
      if (when.minArea !== undefined) chk.minArea = scaleAreaThreshold(integer(when.minArea, 24), sc, 1);
      if (when.maxArea !== undefined) chk.maxArea = scaleAreaThreshold(integer(when.maxArea, 0), sc, 0);
      if (when.minWidth !== undefined) chk.minWidth = Math.max(0, Math.round(num(when.minWidth, 0) * (sc?.active ? sc.sx : 1)));
      if (when.maxWidth !== undefined) chk.maxWidth = Math.max(0, Math.round(num(when.maxWidth, 0) * (sc?.active ? sc.sx : 1)));
      if (when.minHeight !== undefined) chk.minHeight = Math.max(0, Math.round(num(when.minHeight, 0) * (sc?.active ? sc.sy : 1)));
      if (when.maxHeight !== undefined) chk.maxHeight = Math.max(0, Math.round(num(when.maxHeight, 0) * (sc?.active ? sc.sy : 1)));
      if (when.minAspect !== undefined) chk.minAspect = num(when.minAspect, 0);
      if (when.maxAspect !== undefined) chk.maxAspect = num(when.maxAspect, 0);
      if (when.maxBlobs !== undefined) chk.maxBlobs = integer(when.maxBlobs, 8);
      if (when.sortBy) chk.sortBy = text(when.sortBy, 'area');
    } else if (kind === 'guide_path') {
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      copyColorPredParams(when, chk);
      if (when.centerX !== undefined && when.centerY !== undefined) {
        const pt = toPhysicalPoint(num(when.centerX, 0), num(when.centerY, 0), sc);
        chk.centerX = pt.x;
        chk.centerY = pt.y;
      }
      if (when.radiusPx !== undefined) chk.radiusPx = Math.max(8, Math.round(num(when.radiusPx, 72) * rScale));
      if (when.excludeInnerRadiusPx !== undefined) chk.excludeInnerRadiusPx = Math.max(0, num(when.excludeInnerRadiusPx, 11) * rScale);
      if (when.lookaheadPx !== undefined) chk.lookaheadPx = Math.max(6, num(when.lookaheadPx, 26) * rScale);
      if (when.farLookaheadPx !== undefined) chk.farLookaheadPx = Math.max(12, num(when.farLookaheadPx, 52) * rScale);
      if (when.solidMinLengthPx !== undefined) chk.solidMinLengthPx = Math.max(8, num(when.solidMinLengthPx, 26) * rScale);
      if (when.solidMinPixels !== undefined) chk.solidMinPixels = scaleAreaThreshold(integer(when.solidMinPixels, 80), sc, 1);
      if (when.stanleyGain !== undefined) chk.stanleyGain = num(when.stanleyGain, 1.35);
      if (when.offRoadDistPx !== undefined) chk.offRoadDistPx = Math.max(4, num(when.offRoadDistPx, 14) * rScale);
      if (when.enablePointer !== undefined) chk.enablePointer = boolean(when.enablePointer, true);
      if (when.ptrRadiusPx !== undefined) chk.ptrRadiusPx = Math.max(6, num(when.ptrRadiusPx, 14) * rScale);
      for (const pk of ['ptrHMin', 'ptrHMax', 'ptrSMin', 'ptrSMax', 'ptrVMin', 'ptrVMax']) {
        if (when[pk] !== undefined) chk[pk] = num(when[pk], 0);
      }
      if (when.ptrHsvSpace) chk.ptrHsvSpace = text(when.ptrHsvSpace, 'deg');
      if (when.enableViewCone !== undefined) chk.enableViewCone = boolean(when.enableViewCone, false);
      if (when.coneInnerRadiusPx !== undefined) chk.coneInnerRadiusPx = Math.max(6, num(when.coneInnerRadiusPx, 15.5) * rScale);
      if (when.coneOuterRadiusPx !== undefined) chk.coneOuterRadiusPx = Math.max(12, num(when.coneOuterRadiusPx, 33.5) * rScale);
      if (when.coneFovDeg !== undefined) chk.coneFovDeg = num(when.coneFovDeg, 82);
      if (when.coneMinScore !== undefined) chk.coneMinScore = num(when.coneMinScore, 0.9);
    } else if (kind === 'flash_spike') {
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      copyColorPredParams(when, chk);
      chk.slot = text(when.slot || id, id);
      if (when.step !== undefined) chk.step = integer(when.step, 3);
      if (when.emaAlpha !== undefined) chk.emaAlpha = num(when.emaAlpha, 0.14);
      if (when.minDelta !== undefined) chk.minDelta = num(when.minDelta, 0.015);
      if (when.minSpikeRatio !== undefined) chk.minSpikeRatio = num(when.minSpikeRatio, 2.0);
      if (when.minRatio !== undefined) chk.minRatio = num(when.minRatio, 0.008);
      if (when.warmupFrames !== undefined) chk.warmupFrames = integer(when.warmupFrames, 4);
      if (when.reset !== undefined) chk.reset = boolean(when.reset, false);
    } else if (kind === 'roi_diff') {
      chk.region = toPhysicalRegion(text(when.region, ''), sc);
      chk.slot = text(when.slot || id, id);
      if (when.mode) chk.mode = text(when.mode, 'prev_frame');
      if (when.step !== undefined) chk.step = integer(when.step, 2);
      if (when.emaAlpha !== undefined) chk.emaAlpha = num(when.emaAlpha, 0.25);
      if (when.pixelThreshold !== undefined) chk.pixelThreshold = num(when.pixelThreshold, 18);
      if (when.minMeanDiff !== undefined) chk.minMeanDiff = num(when.minMeanDiff, 6);
      if (when.minChangedRatio !== undefined) chk.minChangedRatio = num(when.minChangedRatio, 0.06);
      if (when.warmupFrames !== undefined) chk.warmupFrames = integer(when.warmupFrames, 2);
      if (when.reset !== undefined) chk.reset = boolean(when.reset, false);
    } else if (kind === 'cursor_state') {
      if (when.expectPointerLocked !== undefined) chk.expectPointerLocked = boolean(when.expectPointerLocked, true);
      if (when.expectShowing !== undefined) chk.expectShowing = boolean(when.expectShowing, true);
      if (when.expectHash) chk.expectHash = text(when.expectHash, '');
    } else if (kind === 'audio_rms_spike') {
      chk.slot = text(when.slot || id, id);
      if (when.windowMs !== undefined) chk.windowMs = integer(when.windowMs, 60);
      if (when.emaAlpha !== undefined) chk.emaAlpha = num(when.emaAlpha, 0.15);
      if (when.minRms !== undefined) chk.minRms = num(when.minRms, 0.04);
      if (when.minDelta !== undefined) chk.minDelta = num(when.minDelta, 0.02);
      if (when.minSpikeRatio !== undefined) chk.minSpikeRatio = num(when.minSpikeRatio, 2.0);
      if (when.warmupFrames !== undefined) chk.warmupFrames = integer(when.warmupFrames, 4);
      if (when.reset !== undefined) chk.reset = boolean(when.reset, false);
    } else if (kind === 'audio_band_energy') {
      chk.slot = text(when.slot || id, id);
      if (when.windowMs !== undefined) chk.windowMs = integer(when.windowMs, 80);
      if (when.freqMinHz !== undefined) chk.freqMinHz = num(when.freqMinHz, 2000);
      if (when.freqMaxHz !== undefined) chk.freqMaxHz = num(when.freqMaxHz, 7500);
      if (when.emaAlpha !== undefined) chk.emaAlpha = num(when.emaAlpha, 0.15);
      if (when.minBandEnergy !== undefined) chk.minBandEnergy = num(when.minBandEnergy, 1e-5);
      if (when.minBandRatio !== undefined) chk.minBandRatio = num(when.minBandRatio, 0.12);
      if (when.minSpikeRatio !== undefined) chk.minSpikeRatio = num(when.minSpikeRatio, 2.0);
      if (when.warmupFrames !== undefined) chk.warmupFrames = integer(when.warmupFrames, 4);
      if (when.reset !== undefined) chk.reset = boolean(when.reset, false);
    } else if (kind === 'audio_template_match') {
      chk.templateKey = text(when.templateKey || when.key || '', '');
      if (when.windowMs !== undefined) chk.windowMs = integer(when.windowMs, 250);
      if (when.threshold !== undefined) chk.threshold = num(when.threshold, 0.82);
      if (when.minRms !== undefined) chk.minRms = num(when.minRms, 0.01);
    } else {
      throw new Error(id + ' 未实现 kind ' + kind);
    }
    if (options.still) problems.push(...inspectCompiledCheck(when, chk));
    nativeChecks.push(chk);
    specList.push({ id, item, when, kind, isNative: true });
  }
  if (problems.length) throw new Error(problems.join('，'));
  return { nativeChecks, specList };
}

function scaleScanResults(results, sc) {
  if (!results || typeof results !== 'object' || !sc || !sc.active) return results || {};
  const out = {};
  for (const [k, v] of Object.entries(results)) {
    out[k] = toLogicalBoxResult(v, sc);
  }
  return out;
}

function evalWhen(spec, scanResults, scope) {
  const { id, when, kind, isNative } = spec;
  let matched = false;
  if (kind === 'always') {
    matched = true;
  } else if (kind === 'expr') {
    const raw = text(when.expr || when.expression || '', '').trim();
    if (!raw) matched = false;
    else {
      try {
        const code = isExpr(raw) ? exprSource(raw) : raw;
        matched = Boolean(evaluate(code, scope));
      } catch (e) {
        if (isStopError(e)) throw e;
        throw new Error(id + " 表达式无效 " + e.message);
      }
    }
  } else if (isNative) {
    assertCheckResults([spec], scanResults);
    const r = scanResults[id];
    matched = Boolean(r && (r.matched ?? r.found));
  }
  if (when.negate) matched = !matched;
  return matched;
}

// One route for SDK, watcher, reactor and blueprint checks. Only callers retaining a
// capture explicitly may request a persistent frame.
async function scanFrame(ctx, nativeChecks, opts = {}) {
  if (Object.hasOwn(opts, 'capture_mode')) throw new Error('meo.scan 采集参数请用 mode 或 captureMode');
  let mode = text(opts.mode || opts.captureMode, ctx.flow?.settings?.capture_mode || ctx.settings?.capture_mode || 'auto').trim().toLowerCase();
  if (!CAPTURE_MODES.includes(mode)) throw new Error('未知采集模式 ' + mode);
  if (!nativeChecks.length) return { results: {}, capture_ms: 0, total_ms: 0, width: 0, height: 0 };
  const hasCapId = opts.captureId !== undefined && opts.captureId !== null && opts.captureId !== '' && opts.captureId !== 0;
  let captureId = 0;
  if (hasCapId) {
    captureId = integer(opts.captureId, 0);
    if (captureId <= 0) throw new Error('meo.scan 的 captureId 必须为正整数');
    if (text(opts.region, '').trim()) {
      throw new Error('meo.scan 传入 captureId 时不能同时指定外层 region，请在各规则内设置 region');
    }
  }
  const input = ctx.effectiveInputMode?.() || 'foreground';
  const cdp = input === 'cdp';
  const win = cdp ? ctx.window : (captureId > 0 ? (ctx.window || null) : await ctx.resolveWindow?.());
  const scaleRef = (captureId > 0 && ctx.captureCache && integer(ctx.captureCache.captureId, 0) === captureId)
    ? ctx.captureCache
    : win;
  const sc = ctx.getCoordScale?.(scaleRef);
  const common = {
    checks: nativeChecks,
    ephemeral: opts.ephemeral !== false,
    region: captureId > 0 ? '' : toPhysicalRegion(text(opts.region, ''), sc),
    ...(captureId > 0 ? { captureId, ephemeral: false } : {}),
  };
  if (input === 'background_msg' && mode === 'auto') mode = 'background';
  let result;
  if (cdp) {
    if (!ctx.host?.cdpScan) throw new Error('浏览器目标不支持画面检测');
    result = await ctx.host.cdpScan(ctx.cdpConfig(), { ...common, mode });
  } else {
    if (!ctx.host?.scan) throw new Error('当前宿主未提供画面检测');
    result = await ctx.host.scan({ ...common, mode, hwnd: win?.hwnd || 0 });
  }
  if (!result?.results || result.ok === false || result.error) throw new Error(result?.error || '画面检测未返回结果');
  assertCheckResults(nativeChecks, result.results, { exact: true, requirePixelCount: opts.requirePixelCount });
  return {
    ...result, results: scaleScanResults(result.results, sc),
    width: Number(sc?.active ? sc.refW : result.width || win?.client_width || 0),
    height: Number(sc?.active ? sc.refH : result.height || win?.client_height || 0),
    roi_width: Number(result.roi_width || result.width || 0),
    roi_height: Number(result.roi_height || result.height || 0),
  };
}

module.exports = {
  scanFrame,
  buildScanChecks,
  evalWhen,
  scaleScanResults,
};
