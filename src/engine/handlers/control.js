'use strict';

const { NodeError, Result, ok } = require('../primitives');
const { num, integer, boolean, text, parseRegion, safeName, extractJson } = require('../../shared/util');
const { evaluate, isExpr, exprSource } = require('../../shared/expr');
const { buildScanChecks, evalWhen } = require('../scan-utils');
const { findText: matchText, extractNumber } = require('../ocr');
const {
  regionOf, regionToStr, fmtImageResult, coordsOf,
  focusIfNeeded, requireAsset, captureOrThrow, tryCapture, ocrCapture, evalVerify,
} = require('./common');

const HANDLERS = {};

/* ───────────────────────── 流程控制 ───────────────────────── */

HANDLERS['control.start'] = async () => ok('out');

HANDLERS['control.branch'] = async (ctx, node, p, inputs) => (
  ok(boolean(inputs.condition) ? 'true' : 'false')
);

HANDLERS['control.switch'] = async (ctx, node, p, inputs) => {
  const val = text(inputs.value).trim().toLowerCase();
  for (let i = 1; i <= 8; i += 1) {
    const raw = text(p[`case${i}`]).trim();
    if (!raw) continue;
    const tokens = raw.split(/[,|]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (tokens.includes(val)) return ok(`case${i}`);
  }
  return ok('default');
};

HANDLERS['control.delay'] = async (ctx, node, p, inputs) => {
  let seconds = inputs.duration;
  seconds = num(seconds, num(p.seconds, 1));
  if (ctx.dryRun) seconds = Math.min(seconds, 0.2);
  else if (typeof ctx.jitterWait === 'function') seconds = ctx.jitterWait(seconds);
  await ctx.sleep(Math.max(0, Math.min(3600, seconds)));
  return ok('then');
};

HANDLERS['control.loop'] = async (ctx, node, p, inputs) => {
  const frame = ctx.currentFrame;
  let st = frame.loops.get(node.id);
  if (!st) {
    let total = inputs.count;
    total = (total !== null && total !== undefined && total !== '')
      ? integer(total, integer(p.maxIterations, 10))
      : integer(p.maxIterations, 10);
    if (total <= 0) total = 1e9;
    st = { index: 0, phase: 'start', broken: false, total };
    frame.loops.set(node.id, st);
  }
  if (st.broken) {
    frame.loops.delete(node.id);
    return ok('done', { index: st.index, iterations: st.index });
  }
  if (st.phase === 'body') {
    st.index += 1;
    st.phase = 'check';
  }
  const proceed = boolean(inputs.condition, true) && st.index < st.total;
  if (!proceed) {
    const done = st.index;
    frame.loops.delete(node.id);
    return ok('done', { index: done, iterations: done });
  }
  let interval = num(p.interval, 0);
  if (ctx.dryRun) interval = Math.min(interval, 0.05);
  if (interval > 0) await ctx.sleep(interval);
  st.phase = 'body';
  return ok('body', { index: st.index, iterations: st.index + 1 });
};

HANDLERS['control.break_loop'] = async (ctx) => {
  const frame = ctx.currentFrame;
  if (!frame.frames.length) return ok('done');
  const loopId = frame.frames[frame.frames.length - 1];
  const st = frame.loops.get(loopId);
  if (st) st.broken = true;
  return new Result('done', {}, { loop_break: loopId });
};

HANDLERS['control.wait_until'] = async (ctx, node, p, inputs) => {
  let timeout = Math.max(0.1, num(p.timeout, 10));
  let interval = Math.max(0.05, num(p.interval, 0.3));
  if (ctx.dryRun) { timeout = Math.min(timeout, 2.0); interval = Math.min(interval, 0.2); }
  const start = Date.now();
  for (;;) {
    ctx.checkStop();
    const cond = await ctx.inputValue(node, 'condition', true);
    if (boolean(cond)) return ok('satisfied', { waited: Math.round((Date.now() - start) / 10) / 100 });
    if ((Date.now() - start) / 1000 >= timeout) {
      return ok('timeout', { waited: Math.round((Date.now() - start) / 10) / 100 });
    }
    await ctx.sleep(interval);
  }
};

HANDLERS['control.subflow'] = async (ctx, node, p, inputs) => {
  const fid = text(inputs.flowId || p.flowId).trim();
  if (!fid) throw new NodeError('没有选择要调用的任务流');
  const overrides = (p.options && typeof p.options === 'object' && !Array.isArray(p.options)) ? p.options : null;
  const subExecMode = text(p.executionMode, 'inherit').trim();
  const outcome = await ctx.runSubflow(fid, overrides, { executionMode: subExecMode });
  if (outcome.status === 'success') return ok('success', { status: 'success', steps: outcome.steps || 0, error: '' });
  const errMsg = String(outcome.error || `子流程返回状态: ${outcome.status || 'failed'}`);
  ctx.runtime.lastError = errMsg;
  ctx.log(`子流程「${node.title || fid}」执行失败：${errMsg}`, 'error', node.id);
  return ok('failed', { status: outcome.status || 'failed', steps: outcome.steps || 0, error: errMsg });
};

HANDLERS['control.set_var'] = async (ctx, node, p, inputs) => {
  const name = text(inputs.name || p.name).trim();
  if (!name) throw new NodeError('变量名不能为空');
  const value = inputs.value;
  ctx.setVar(name, value);
  return ok('then', { value });
};

HANDLERS['control.add_var'] = async (ctx, node, p, inputs) => {
  const name = text(p.name).trim();
  if (!name) throw new NodeError('变量名不能为空');
  const amount = num(inputs.amount, 1);
  const current = num(ctx.getVar(name, 0), 0);
  const value = current + amount;
  ctx.setVar(name, value);
  return ok('then', { value });
};

HANDLERS['control.log'] = async (ctx, node, p) => {
  const message = ctx.render(text(p.message, ''));
  ctx.log(message, text(p.level, 'info'), node.id);
  return ok('then');
};

HANDLERS['control.end'] = async (ctx, node, p) => (
  new Result(null, {}, { stop: text(p.status, 'success') })
);

HANDLERS['control.reactor'] = async (ctx, node, p) => {
  const hz = Math.max(1, Math.min(120, num(p.hz, 30)));
  const tickBudgetMs = 1000 / hz;
  const maxDuration = Math.max(0, num(p.maxDuration, 0));
  const exitExprRaw = text(p.exitExpr, '').trim();
  const exitExprCode = exitExprRaw ? (isExpr(exitExprRaw) ? exprSource(exitExprRaw) : exitExprRaw) : '';
  let rules = p.rules;
  if (typeof rules === 'string') {
    try { rules = JSON.parse(rules); } catch { rules = []; }
  }
  if (!Array.isArray(rules)) rules = [];

  const captureModeRaw = text(p.captureMode, 'inherit').trim();
  const captureMode = captureModeRaw === 'inherit'
    ? (ctx.flow.settings?.capture_mode || ctx.settings.capture_mode || 'auto')
    : captureModeRaw;
  const region = text(p.region, '').trim();
  const useScancode = boolean(ctx.settings.use_scancode, true);

  const { nativeChecks, specList } = await buildScanChecks(ctx, rules);
  const cooldownMap = new Map();
  const hitCounts = {};
  const heldKeys = new Map(); // key -> timer

  const releaseKeyNow = async (k) => {
    const t = heldKeys.get(k);
    if (t) { clearTimeout(t); heldKeys.delete(k); }
    if (!ctx.dryRun && (typeof ctx.dispatchKey === 'function' || typeof ctx.host.key === 'function')) {
      try {
        if (typeof ctx.dispatchKey === 'function') await ctx.dispatchKey(k, 'up', 0, 1);
        else await ctx.host.key(k, 'up', 0, 1, useScancode);
      } catch { /* ignore */ }
    }
  };

  const releaseAllHeldKeys = async () => {
    const keys = [...heldKeys.keys()];
    for (const k of keys) {
      await releaseKeyNow(k);
    }
  };

  const startMs = Date.now();
  let lastStatsAt = startMs;
  let ticks = 0;
  let lastRule = '';
  let exitPort = 'done';

  try {
    for (;;) {
      ctx.checkStop();
      await ctx.gate();
      const tickStart = Date.now();
      if (maxDuration > 0 && (tickStart - startMs) / 1000 >= maxDuration) {
        exitPort = 'done';
        break;
      }

      let scanResults = {};
      if (nativeChecks.length > 0 && typeof ctx.host.scan === 'function') {
        let scanRes;
        if (typeof ctx.effectiveInputMode === 'function' && ctx.effectiveInputMode() === 'cdp' && typeof ctx.host.cdpScan === 'function') {
          scanRes = await ctx.host.cdpScan(ctx.cdpConfig(), { region, checks: nativeChecks });
        } else {
          let hwnd = 0;
          if (!ctx.dryRun || ctx.window || ctx.windowTitle()) {
            const win = await ctx.resolveWindow();
            hwnd = win?.hwnd || 0;
          }
          let effMode = captureMode;
          if (typeof ctx.effectiveInputMode === 'function' && ctx.effectiveInputMode() === 'background_msg' && effMode === 'auto') {
            effMode = 'background';
          }
          scanRes = await ctx.host.scan({
            hwnd,
            mode: effMode,
            region,
            checks: nativeChecks,
          });
        }
        scanResults = (scanRes && scanRes.results) ? scanRes.results : {};
      }

      ticks += 1;
      const scope = ctx.evalScope({ scan: scanResults });

      if (exitExprCode) {
        let shouldExit = false;
        try {
          shouldExit = Boolean(evaluate(exitExprCode, scope));
        } catch (e) {
          throw new NodeError(`退出表达式错误：${e.message}`);
        }
        if (shouldExit) {
          exitPort = 'done';
          break;
        }
      }

      let exitTriggered = false;
      const now = Date.now();
      for (const spec of specList) {
        const rule = spec.item;
        const cd = Math.max(0, num(rule.cooldown_ms, 0));
        const lastAt = cooldownMap.get(spec.id) || 0;
        if (cd > 0 && lastAt > 0 && now - lastAt < cd) continue;
        if (!evalWhen(spec, scanResults, scope)) continue;

        cooldownMap.set(spec.id, now);
        const rName = text(rule.name || spec.id);
        lastRule = rName;
        hitCounts[rName] = (hitCounts[rName] || 0) + 1;

        const act = rule.action || {};
        const aKind = String(act.kind || 'none').toLowerCase();
        if (aKind === 'exit') {
          exitPort = 'exit';
          exitTriggered = true;
          break;
        } else if (aKind === 'set_var') {
          const vName = text(act.name, '').trim();
          if (vName) {
            let val = act.value;
            if (isExpr(val)) val = evaluate(exprSource(val), scope);
            ctx.setVar(vName, val);
          }
        } else if (aKind === 'add_var') {
          const vName = text(act.name, '').trim();
          if (vName) {
            const delta = num(isExpr(act.amount) ? evaluate(exprSource(act.amount), scope) : act.amount, 1);
            ctx.setVar(vName, num(ctx.getVar(vName, 0), 0) + delta);
          }
        } else if (aKind === 'log') {
          ctx.log(ctx.render(text(act.message, `规则命中：${rName}`)), text(act.level, 'info'), node.id);
        } else if (!ctx.dryRun) {
          if (aKind === 'key') {
            const k = text(act.key, '').trim();
            if (k && typeof ctx.dispatchKey === 'function') {
              await ctx.dispatchKey(k, 'press', num(act.hold_ms, 30) / 1000, 1, 'inherit', true);
            } else if (k && typeof ctx.host.key === 'function') {
              await ctx.host.key(k, 'press', num(act.hold_ms, 30) / 1000, 1, useScancode);
            }
          } else if (aKind === 'key_down') {
            const k = text(act.key, '').trim();
            if (k && (typeof ctx.dispatchKey === 'function' || typeof ctx.host.key === 'function')) {
              heldKeys.set(k, null);
              if (typeof ctx.dispatchKey === 'function') await ctx.dispatchKey(k, 'down', 0, 1);
              else await ctx.host.key(k, 'down', 0, 1, useScancode);
            }
          } else if (aKind === 'key_up') {
            const k = text(act.key, '').trim();
            if (k) await releaseKeyNow(k);
          } else if (aKind === 'hold_key') {
            const k = text(act.key, '').trim();
            const holdMs = Math.max(20, num(act.hold_ms, 200));
            if (k && (typeof ctx.dispatchKey === 'function' || typeof ctx.host.key === 'function')) {
              if (heldKeys.has(k)) {
                const prev = heldKeys.get(k);
                if (prev) clearTimeout(prev);
              } else if (typeof ctx.dispatchKey === 'function') {
                await ctx.dispatchKey(k, 'down', 0, 1);
              } else {
                await ctx.host.key(k, 'down', 0, 1, useScancode);
              }
              const timer = setTimeout(() => { void releaseKeyNow(k); }, holdMs);
              heldKeys.set(k, timer);
            }
          } else if (aKind === 'combo') {
            const combo = text(act.combo, '').trim();
            if (combo && typeof ctx.dispatchCombo === 'function') {
              await ctx.dispatchCombo(combo, num(act.hold_ms, 30) / 1000, 'inherit', true);
            } else if (combo && typeof ctx.host.combo === 'function') {
              await ctx.host.combo(combo, num(act.hold_ms, 30) / 1000, useScancode);
            }
          } else if (aKind === 'click') {
            if (typeof ctx.dispatchClick === 'function') {
              await ctx.dispatchClick(num(act.x, 0), num(act.y, 0), { button: text(act.button, 'left'), double: false, hold: 0.02, fromReactor: true });
            } else if (typeof ctx.host.click === 'function') {
              const [sx, sy] = await ctx.toScreen(num(act.x, 0), num(act.y, 0));
              await ctx.host.click(sx, sy, text(act.button, 'left'), false, 0.02);
            }
          }
        }

        if (rule.exclusive) break;
      }

      if (exitTriggered) break;

      const afterTick = Date.now();
      if (afterTick - lastStatsAt >= 1000) {
        const elapsedSec = Math.max(0.001, (afterTick - startMs) / 1000);
        const fps = Math.round((ticks / elapsedSec) * 10) / 10;
        ctx.emit({
          type: 'log',
          level: 'info',
          kind: 'reactor_stats',
          node_id: node.id,
          message: `反应器运行中：${fps} FPS，累计 ${ticks} 帧`,
          reactor: { fps, ticks, hits: { ...hitCounts }, last_rule: lastRule },
        });
        lastStatsAt = afterTick;
      }

      const spent = afterTick - tickStart;
      const waitMs = tickBudgetMs - spent;
      if (waitMs > 1) {
        await ctx.sleep(waitMs / 1000);
      }
    }
  } finally {
    await releaseAllHeldKeys();
  }

  const totalSec = Math.max(0.001, (Date.now() - startMs) / 1000);
  const fps = Math.round((ticks / totalSec) * 10) / 10;
  return ok(exitPort, { ticks, fps, last_rule: lastRule });
};


module.exports = HANDLERS;
