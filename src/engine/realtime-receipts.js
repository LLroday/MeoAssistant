'use strict';

const { isStopError } = require('./primitives');
const { verificationKeys } = require('../shared/realtime-schema');

function snapshot(state) {
  return {
    scan: state.scan, signals: state.signals, context: { ...state.context }, nowMs: state.nowMs,
  };
}

function checkVerification(rule, path) {
  if (!rule.verifyEffect && verificationKeys.some(key => rule[key] !== undefined)) {
    throw new Error(`${path} 配置了回执或验证参数，缺少 verifyEffect 函数`);
  }
  for (const key of ['verifyAfterMs', 'maxVerifyStaleMs']) {
    if (rule[key] !== undefined && (!Number.isFinite(rule[key]) || rule[key] < 0)) throw new Error(`${path}.${key} 必须是有限非负数`);
  }
  const range = rule.verifyWindowMs;
  if (range !== undefined && (!Array.isArray(range) || range.length !== 2 || !Number.isFinite(range[0])
    || !Number.isFinite(range[1]) || range[0] < 0 || range[1] < range[0])) {
    throw new Error(`${path}.verifyWindowMs 必须为 [非负起点, 不小于起点的终点]`);
  }
  if (rule.verifyMode !== undefined && !['hold', 'any'].includes(String(rule.verifyMode).trim().toLowerCase())) {
    throw new Error(`${path}.verifyMode 必须是 any 或 hold`);
  }
}

// One record per attempt, never keyed by rule or track. An old rule with only
// verifyEffect keeps its trigger-relative audit, including wait-only rules.
function createReceipts(stats, plan, nextId) {
  const pending = new Map();

  function request(rule, state) {
    if (!rule.verifyEffect) return null;
    const { tracked } = rule;
    const attempt = {
      attemptId: nextId(), rule, tracked, requestedAt: state.nowMs,
      dispatchedAt: null, inputCompletedAt: null, before: snapshot(state),
      anchor: tracked ? null : state.nowMs,
    };
    pending.set(attempt.attemptId, attempt);
    if (plan?.owns(rule.id)) plan.start(attempt.attemptId);
    return attempt;
  }

  function dispatch(attempt, state) {
    if (!attempt || attempt.dispatchedAt !== null) return;
    attempt.dispatchedAt = state.nowMs;
    if (attempt.tracked) attempt.before = snapshot(state);
  }

  function complete(attempt, nowMs) {
    if (!attempt?.tracked) return;
    attempt.inputCompletedAt = attempt.anchor = nowMs;
    plan?.completedInput(attempt.attemptId);
  }

  async function resolve(attempt, state, status, reason) {
    const { attemptId, rule, requestedAt, dispatchedAt, inputCompletedAt } = attempt;
    if (!pending.delete(attemptId)) return;
    if (status === 'confirmed' || status === 'timeout') {
      stats[rule.id].verifiedSamples += 1;
      if (status === 'confirmed') stats[rule.id].effectiveHits += 1;
    }
    if (!attempt.tracked) return;
    const receipt = Object.freeze({
      attemptId, ruleId: rule.id, track: rule.track, status, reason, requestedAt,
      dispatchedAt, inputCompletedAt, resolvedAt: state.nowMs, elapsedMs: state.nowMs - requestedAt,
    });
    if (!rule.onReceipt) {
      plan?.accept(state, receipt);
      return;
    }
    // Invoke both consumers even if one throws. A policy failure must never
    // suppress the terminal notification or turn StopRun into a retry.
    const results = await Promise.allSettled([
      Promise.resolve().then(() => plan?.accept(state, receipt)),
      Promise.resolve().then(() => rule.onReceipt(receipt, state)),
    ]);
    const error = results.find(item => isStopError(item.reason)) || results.find(item => item.status === 'rejected');
    if (error) throw error.reason;
  }

  async function sample(state) {
    let after;
    for (const attempt of pending.values()) {
      const { rule, anchor } = attempt;
      if (anchor === null) continue;
      const elapsed = state.nowMs - anchor;
      const start = rule.verifyWindowMs?.[0] ?? rule.verifyAfterMs;
      const end = rule.verifyWindowMs?.[1] ?? start;
      const gap = state.nowMs - (attempt.lastFrameAt ?? anchor);
      attempt.lastFrameAt = state.nowMs;
      if (elapsed < start) continue;
      // Accept the first available tail frame, unless the observation is stale.
      if (gap > rule.maxVerifyStaleMs) {
        await resolve(attempt, state, 'timeout', 'stale_frame');
        continue;
      }
      after ??= snapshot(state);
      let hit = false;
      try {
        hit = Boolean(await rule.verifyEffect(attempt.before, after));
      } catch (err) {
        if (isStopError(err)) throw err;
        if (attempt.tracked) throw err;
        // Legacy audit treats a predicate exception as a negative sample.
      }
      const hold = rule.verifyMode === 'hold';
      if (hit && (!hold || elapsed >= end)) await resolve(attempt, state, 'confirmed', 'effect_verified');
      else if (!hit && (hold || elapsed >= end)) await resolve(attempt, state, 'timeout', hold ? 'hold_failed' : 'effect_timeout');
    }
  }

  return {
    request, dispatch, complete, sample,
    async interrupt(attempt, state, reason) {
      if (attempt?.tracked) await resolve(attempt, state, 'interrupted', reason);
    },
    cancelAll(state, reason) {
      return Array.from(pending.values(), attempt => resolve(attempt, state, 'cancelled', reason));
    },
  };
}

module.exports = { createReceipts, checkVerification };
