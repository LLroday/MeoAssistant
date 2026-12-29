'use strict';

const { NodeError, isStopError, ok } = require('../primitives');
const { num, integer, boolean, text } = require('../../shared/util');
const {
  regionOf, coordsOf, focusIfNeeded, captureOrThrow,
  isNumericVerify, parseBaselineNumber, readVerifyNumber, evalVerify,
} = require('./common');

const HANDLERS = {};

/* ───────────────────────── 鼠标键盘 ───────────────────────── */

HANDLERS['input.click'] = async (ctx, node, p, inputs) => {
  const xy = coordsOf(inputs, p);
  if (ctx.dryRun) return ok('then', { screenX: 0, screenY: 0, receipt: { dryRun: true } });
  try {
    const routeError = require('../../shared/input-contract').clickRouteError(p.inputMode, p.activate);
    if (routeError) throw new NodeError(routeError);
    if (p.activate !== false) await focusIfNeeded(ctx, p);
    const isFast = boolean(p.fast, false);
    const hasExplicitHold = p.hold !== undefined && p.hold !== null && p.hold !== '' && Number(p.hold) !== 0.04;
    const res = await ctx.dispatchClick(xy ? xy[0] : null, xy ? xy[1] : null, {
      button: text(p.button, 'left'),
      double: boolean(p.double),
      hold: hasExplicitHold ? num(p.hold, 0.04) : (isFast ? 0.015 : 0.04),
      mode: text(p.inputMode, 'inherit'),
      activate: p.activate,
      jitterPx: num(p.jitterPx, -1),
      fast: isFast,
    });
    const after = num(p.after, 0);
    if (after > 0) await ctx.sleep(typeof ctx.jitterWait === 'function' ? ctx.jitterWait(after) : after);
    return ok('then', { screenX: res?.screenX || 0, screenY: res?.screenY || 0, receipt: res || null });
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.log(`点击失败: ${e.message}`, 'error', node.id);
    return ok('failed', { error: e.message, receipt: null });
  }
};

HANDLERS['input.move'] = async (ctx, node, p, inputs) => {
  const xy = coordsOf(inputs, p);
  if (!xy) throw new NodeError('需要 X 和 Y 坐标');
  if (ctx.dryRun) return ok('then', { screenX: 0, screenY: 0 });
  await focusIfNeeded(ctx, p);
  const res = await ctx.dispatchMove(xy[0], xy[1], num(p.duration, 0.2), text(p.inputMode, 'inherit'));
  return ok('then', { screenX: res?.screenX || 0, screenY: res?.screenY || 0 });
};

HANDLERS['input.mouse_relative'] = async (ctx, node, p, inputs) => {
  const dx = inputs.dx !== undefined && inputs.dx !== null ? num(inputs.dx, 0) : num(p.dx, 0);
  const dy = inputs.dy !== undefined && inputs.dy !== null ? num(inputs.dy, 0) : num(p.dy, 0);
  if (ctx.dryRun) return ok('then', { dx: Math.round(dx), dy: Math.round(dy), steps: 1 });
  try {
    await focusIfNeeded(ctx, p);
    const res = await ctx.dispatchMoveRelative(dx, dy, {
      duration: num(p.duration, 0.05),
      steps: integer(p.steps, 0),
    });
    return ok(res?.ok === false ? 'failed' : 'then', {
      dx: Number(res?.dx ?? Math.round(dx)),
      dy: Number(res?.dy ?? Math.round(dy)),
      steps: Number(res?.steps ?? 1),
    });
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.log(`相对移动鼠标失败: ${e.message}`, 'error', node.id);
    return ok('failed', { dx: 0, dy: 0, steps: 0, error: e.message });
  }
};

HANDLERS['input.drag'] = async (ctx, node, p, inputs) => {
  const vals = [inputs.x1, inputs.y1, inputs.x2, inputs.y2];
  if (vals.some((v) => v === null || v === undefined || text(v) === '')) {
    throw new NodeError('需要完整填写起点和终点坐标');
  }
  if (ctx.dryRun) return ok('then');
  await focusIfNeeded(ctx, p);
  await ctx.dispatchDrag(
    num(vals[0]), num(vals[1]), num(vals[2]), num(vals[3]),
    num(p.duration, 0.4), text(p.button, 'left'), text(p.inputMode, 'inherit'), num(p.jitterPx, -1),
  );
  return ok('then');
};

HANDLERS['input.click_until'] = async (ctx, node, p, inputs) => {
  const xy = coordsOf(inputs, p);
  const start = Date.now();
  if (ctx.dryRun) return ok('success', { attempts: 0, waited: 0, text: '', diff: 0 });
  const spec = {
    verify: p.verify,
    verifyRegion: regionOf(inputs, { region: p.verifyRegion }),
    verifyValue: p.verifyValue,
    verifyMode: p.verifyMode,
    threshold: p.threshold,
    maxDelta: p.maxDelta,
    tolerance: p.tolerance,
  };
  const maxAttempts = Math.max(1, integer(p.maxAttempts, 5));
  const retryInterval = Math.max(0.2, num(p.retryInterval, 1.5));
  const afterClickWait = Math.max(0, num(p.afterClickWait, 0.35));
  const settleDelay = Math.max(0, num(p.settleDelay, 0.2));
  const inputMode = text(p.inputMode, 'inherit');

  const numericVerify = isNumericVerify(spec.verify);
  const explicitBaseline = numericVerify ? parseBaselineNumber(spec.verifyValue) : null;
  if (boolean(p.checkBefore, false) && text(spec.verify) !== 'region_changed' && (!numericVerify || explicitBaseline !== null)) {
    const pre = await evalVerify(ctx, spec, null, null);
    if (pre.ok) {
      return ok('success', {
        attempts: 0,
        waited: Math.round((Date.now() - start) / 10) / 100,
        text: pre.text,
        diff: pre.diff,
      });
    }
  }

  let baseline = null;
  const baselineState = { number: explicitBaseline };
  if (text(spec.verify) === 'region_changed') {
    baseline = captureOrThrow(ctx, await ctx.capture(true));
  } else if (numericVerify && baselineState.number === null) {
    baseline = captureOrThrow(ctx, await ctx.capture(true));
    const baseRead = await readVerifyNumber(ctx, baseline, spec.verifyRegion);
    if (baseRead.found) baselineState.number = baseRead.value;
  }

  let lastRes = { ok: false, text: '', diff: 0 };
  const bgAttempts = Math.max(1, Math.min(2, maxAttempts - 1));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    ctx.checkStop();
    const useFgFallback = Boolean(
      typeof ctx.isBgFallbackEnabled === 'function'
      && ctx.isBgFallbackEnabled()
      && ctx.effectiveInputMode(inputMode) === 'background_msg'
      && maxAttempts >= 2
      && attempt > bgAttempts,
    );
    const stepMode = useFgFallback ? 'foreground' : inputMode;
    if (useFgFallback && attempt === bgAttempts + 1) {
      ctx.log(`后台消息点击连续 ${bgAttempts} 次未生效，本步自动降级为瞬时置顶点击重试（完成后自动还原前台）`, 'warn', node.id);
    }
    if (!useFgFallback) {
      await focusIfNeeded(ctx, { focus: boolean(p.focus, true), inputMode: stepMode });
    }
    let receipt;
    try {
      receipt = await ctx.dispatchClick(xy ? xy[0] : null, xy ? xy[1] : null, {
        button: text(p.button, 'left'),
        double: boolean(p.double),
        hold: num(p.hold, 0.06),
        mode: stepMode,
        jitterPx: num(p.jitterPx, -1),
        ...(useFgFallback ? { occlusionPolicy: 'topmost_raise', restoreBackground: true } : {}),
      });
    } catch (e) {
      if (isStopError(e)) throw e;
      // A lost PostMessage receipt can follow a partially delivered click.
      if (attempt >= maxAttempts || ctx.effectiveInputMode?.(stepMode) === 'background_msg') throw e;
      ctx.log(`第 ${attempt}/${maxAttempts} 次点击遇到暂态输入异常（${e.message}），等待后重试`, 'warn', node.id);
      await ctx.sleep(Math.min(1.0, retryInterval));
      continue;
    }
    if (receipt?.posted === null) throw new NodeError(receipt.warning || '后台消息投递未知，请核实目标状态，勿补点');
    if (afterClickWait > 0) await ctx.sleep(typeof ctx.jitterWait === 'function' ? ctx.jitterWait(afterClickWait) : afterClickWait);

    let attemptEnd = Date.now() + Math.max(0.05, retryInterval - afterClickWait) * 1000;
    let sawValidNumber = false;
    let graceExtended = false;
    for (;;) {
      ctx.checkStop();
      lastRes = await evalVerify(ctx, spec, baseline, baselineState);
      if (numericVerify && !lastRes.numericMissing) sawValidNumber = true;
      if (lastRes.ok) {
        if (settleDelay > 0) await ctx.sleep(settleDelay);
        return ok('success', {
          attempts: attempt,
          waited: Math.round((Date.now() - start) / 10) / 100,
          text: lastRes.text,
          diff: lastRes.diff,
        });
      }
      if (Date.now() >= attemptEnd) {
        if (numericVerify && !sawValidNumber && !graceExtended) {
          graceExtended = true;
          attemptEnd = Date.now() + Math.min(1.5, retryInterval) * 1000;
          await ctx.sleep(0.2);
          continue;
        }
        break;
      }
      await ctx.sleep(Math.min(0.2, Math.max(0.05, (attemptEnd - Date.now()) / 1000)));
    }
  }
  return ok('failed', {
    attempts: maxAttempts,
    waited: Math.round((Date.now() - start) / 10) / 100,
    text: lastRes.text,
    diff: lastRes.diff,
  });
};

HANDLERS['input.drag_until'] = async (ctx, node, p, inputs) => {
  const vals = [inputs.x1, inputs.y1, inputs.x2, inputs.y2];
  if (vals.some((v) => v === null || v === undefined || text(v) === '')) {
    throw new NodeError('需要完整填写起点和终点坐标');
  }
  const start = Date.now();
  if (ctx.dryRun) return ok('success', { attempts: 0, waited: 0 });
  const spec = {
    verify: p.verify,
    verifyRegion: regionOf(inputs, { region: p.verifyRegion }),
    verifyValue: p.verifyValue,
    verifyMode: p.verifyMode,
    threshold: p.threshold,
    maxDelta: p.maxDelta,
    tolerance: p.tolerance,
  };
  const maxAttempts = Math.max(1, integer(p.maxAttempts, 5));
  const retryInterval = Math.max(0.2, num(p.retryInterval, 1.5));
  const afterDragWait = Math.max(0, num(p.afterDragWait, 0.5));
  const settleDelay = Math.max(0, num(p.settleDelay, 0.3));
  const inputMode = text(p.inputMode, 'inherit');

  const numericVerify = isNumericVerify(spec.verify);
  const explicitBaseline = numericVerify ? parseBaselineNumber(spec.verifyValue) : null;
  if (boolean(p.checkBefore, false) && text(spec.verify) !== 'region_changed' && (!numericVerify || explicitBaseline !== null)) {
    const pre = await evalVerify(ctx, spec, null, null);
    if (pre.ok) return ok('success', { attempts: 0, waited: Math.round((Date.now() - start) / 10) / 100 });
  }

  let baseline = null;
  const baselineState = { number: explicitBaseline };
  if (text(spec.verify) === 'region_changed') {
    baseline = captureOrThrow(ctx, await ctx.capture(true));
  } else if (numericVerify && baselineState.number === null) {
    baseline = captureOrThrow(ctx, await ctx.capture(true));
    const baseRead = await readVerifyNumber(ctx, baseline, spec.verifyRegion);
    if (baseRead.found) baselineState.number = baseRead.value;
  }

  const bgAttempts = Math.max(1, Math.min(2, maxAttempts - 1));
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    ctx.checkStop();
    const useFgFallback = Boolean(
      typeof ctx.isBgFallbackEnabled === 'function'
      && ctx.isBgFallbackEnabled()
      && ctx.effectiveInputMode(inputMode) === 'background_msg'
      && maxAttempts >= 2
      && attempt > bgAttempts,
    );
    const stepMode = useFgFallback ? 'foreground' : inputMode;
    if (useFgFallback && attempt === bgAttempts + 1) {
      ctx.log(`后台消息拖拽连续 ${bgAttempts} 次未生效，本步自动降级为瞬时置顶拖拽重试（完成后自动还原前台）`, 'warn', node.id);
    }
    if (!useFgFallback) {
      await focusIfNeeded(ctx, { focus: boolean(p.focus, true), inputMode: stepMode });
    }
    await ctx.dispatchDrag(
      num(vals[0]), num(vals[1]), num(vals[2]), num(vals[3]),
      num(p.duration, 0.55), text(p.button, 'left'), stepMode, num(p.jitterPx, -1),
      useFgFallback ? { occlusionPolicy: 'topmost_raise', restoreBackground: true } : {},
    );
    if (afterDragWait > 0) await ctx.sleep(typeof ctx.jitterWait === 'function' ? ctx.jitterWait(afterDragWait) : afterDragWait);

    let attemptEnd = Date.now() + Math.max(0.05, retryInterval - afterDragWait) * 1000;
    let sawValidNumber = false;
    let graceExtended = false;
    for (;;) {
      ctx.checkStop();
      const res = await evalVerify(ctx, spec, baseline, baselineState);
      if (numericVerify && !res.numericMissing) sawValidNumber = true;
      if (res.ok) {
        if (settleDelay > 0) await ctx.sleep(settleDelay);
        return ok('success', {
          attempts: attempt,
          waited: Math.round((Date.now() - start) / 10) / 100,
        });
      }
      if (Date.now() >= attemptEnd) {
        if (numericVerify && !sawValidNumber && !graceExtended) {
          graceExtended = true;
          attemptEnd = Date.now() + Math.min(1.5, retryInterval) * 1000;
          await ctx.sleep(0.2);
          continue;
        }
        break;
      }
      await ctx.sleep(Math.min(0.2, Math.max(0.05, (attemptEnd - Date.now()) / 1000)));
    }
  }
  return ok('failed', {
    attempts: maxAttempts,
    waited: Math.round((Date.now() - start) / 10) / 100,
  });
};

HANDLERS['input.key'] = async (ctx, node, p, inputs) => {
  const key = text(inputs.key || p.key).trim();
  if (!key) throw new NodeError('按键不能为空');
  const mode = text(p.mode, 'tap');
  const times = integer(inputs.times, integer(p.times, 1));
  if (ctx.dryRun) return ok('then');
  try {
    const inputMode = text(p.inputMode, 'inherit');
    if (mode !== 'up') await focusIfNeeded(ctx, p);
    if (mode === 'down' && ctx.inputs) await ctx.inputs.press('key', key, { inputMode });
    else if (mode === 'up' && ctx.inputs) await ctx.inputs.release('key', key, { inputMode });
    else await ctx.dispatchKey(key, mode, num(p.hold, 0.05), times, inputMode);
    return ok('then');
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.log(e.message, 'error', node.id);
    return ok('failed', { error: e.message });
  }
};

HANDLERS['input.key_combo'] = async (ctx, node, p, inputs) => {
  const combo = text(inputs.combo || p.combo).trim();
  if (!combo) throw new NodeError('组合键不能为空');
  if (ctx.dryRun) return ok('then');
  await focusIfNeeded(ctx, p);
  try {
    await ctx.dispatchCombo(combo, num(p.hold, 0.06), text(p.inputMode, 'inherit'));
    return ok('then');
  } catch (e) {
    if (isStopError(e)) throw e;
    return ok('failed', { error: e.message });
  }
};

HANDLERS['input.type_text'] = async (ctx, node, p, inputs) => {
  const raw = inputs.text !== null && inputs.text !== undefined ? inputs.text : p.text;
  const content = ctx.render(text(raw));
  if (!content) return ok('then');
  if (ctx.dryRun) return ok('then');
  await focusIfNeeded(ctx, p);
  await ctx.dispatchText(content, num(p.interval, 0.01), text(p.inputMode, 'inherit'));
  return ok('then');
};

HANDLERS['input.scroll'] = async (ctx, node, p, inputs) => {
  const amount = integer(inputs.amount, integer(p.amount, 3));
  if (ctx.dryRun) return ok('then');
  const xy = coordsOf(inputs, p);
  await ctx.dispatchScroll(
    amount,
    boolean(p.horizontal),
    xy ? xy[0] : null,
    xy ? xy[1] : null,
    text(p.inputMode, 'inherit'),
  );
  return ok('then');
};

module.exports = HANDLERS;
