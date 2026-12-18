'use strict';

const { checkFields, checkCallbacks, decisions } = require('../shared/realtime-schema');

function checkLimits(timeout, retries, path) {
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) {
    throw new Error(`${path}.${path === 'plan' ? 'defaultTimeoutMs' : 'timeoutMs'} 必须是有限正数`);
  }
  if (retries !== undefined && (!Number.isSafeInteger(retries) || retries < 0)) {
    throw new Error(`${path}.maxRetries 必须是非负整数`);
  }
}

function checkDecision(value) {
  if (!decisions.includes(value)) throw new Error(`plan.onFailure 必须返回 ${decisions.join(' / ')}，收到「${String(value)}」`);
  return value;
}

// Compile once, create fresh state per run. No clocks, SDK or input ownership here.
function compileRealtimePlan(config, rules) {
  checkFields(config, 'plan', 'plan');
  checkCallbacks(config, ['pauseWhen', 'resumeWhen'], 'plan');
  checkLimits(config.defaultTimeoutMs, config.maxRetries, 'plan');
  if (config.loop !== undefined && typeof config.loop !== 'boolean') throw new Error('plan.loop 必须是布尔值');
  if (config.onFailure !== undefined && typeof config.onFailure !== 'function') checkDecision(config.onFailure);
  if (!Array.isArray(config.steps) || !config.steps.length) throw new Error('plan.steps 必须是非空数组');

  const byId = new Map(rules.map(rule => [rule.id, rule]));
  const ids = new Set();
  const steps = Array.from(config.steps, (item, index) => {
    const step = typeof item === 'string' ? { ruleId: item } : item;
    const path = `plan.steps[${index}]`;
    checkFields(step, 'step', path);
    checkCallbacks(step, ['skipWhen'], path);
    checkLimits(step.timeoutMs, step.maxRetries, path);
    if (step.optional !== undefined && typeof step.optional !== 'boolean') throw new Error(`${path}.optional 必须是布尔值`);
    const rule = byId.get(step.ruleId);
    if (!rule) throw new Error(`${path}.ruleId 引用了未定义或禁用的规则「${step.ruleId}」`);
    if (!rule.verifyEffect) throw new Error(`${path} 的规则「${rule.id}」缺少 verifyEffect，无法确认步骤效果`);
    const id = step.id === undefined ? String(index) : step.id;
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) throw new Error(`${path}.id 必须是唯一非空字符串`);
    ids.add(id);
    return {
      ...step, id, timeoutMs: step.timeoutMs ?? config.defaultTimeoutMs ?? 5000,
      maxRetries: step.maxRetries ?? config.maxRetries ?? 2,
    };
  });
  const members = new Set(steps.map(step => step.ruleId));
  const spec = { ...config, steps };
  return { members, create: () => createPlan(spec, members) };
}

function createPlan({ steps, loop, pauseWhen, resumeWhen, onFailure = 'retry' }, members) {
  let stepIndex = 0;
  let cycles = 0;
  let retries = 0;
  let failures = 0;
  let lastFailure = null;
  let waitingMs = 0;
  let previousMs = null;
  let pendingId = null;
  let paused = false;
  let eligible = false;
  let status = 'waiting';
  let currentView;

  // Seal the previous frame before the next transition. Within a frame the HUD
  // can see the result of arbitration, while retained states never drift.
  function attach(state) {
    if (currentView) currentView.final = snapshot();
    const view = {};
    currentView = view;
    Object.defineProperty(state, 'plan', { enumerable: true, get: () => view.final ?? snapshot() });
  }

  function snapshot() {
    const step = steps[stepIndex];
    return Object.freeze({
      status: paused ? 'paused' : status, stepIndex, stepId: step?.id ?? null,
      ruleId: step?.ruleId ?? null, cycles, retries, failures, lastFailure, waitingMs,
    });
  }

  function advance() {
    waitingMs = retries = 0;
    stepIndex += 1;
    if (stepIndex === steps.length) {
      cycles += 1;
      if (loop) stepIndex = 0;
      else status = 'completed';
    }
  }

  function fail(state, reason, receipt = null) {
    const step = steps[stepIndex];
    failures += 1;
    lastFailure = Object.freeze({
      reason, stepIndex, stepId: step.id, ruleId: step.ruleId, retries, waitingMs,
      maxRetries: step.maxRetries, receipt,
    });
    const action = typeof onFailure === 'function' ? checkDecision(onFailure(state, lastFailure)) : onFailure;
    waitingMs = 0;
    if (action === 'skip') advance();
    else if (action === 'restart') {
      stepIndex = 0;
      retries = 0;
    } else if (action === 'pause' || action === 'suspend') status = 'suspended';
    else if (action === 'retry' && retries < step.maxRetries) retries += 1;
    else if (action === 'retry' && step.optional) advance();
    else status = 'aborted';
  }

  function tick(state) {
    eligible = false;
    if (status === 'completed' || status === 'aborted') return;
    const delta = previousMs === null ? 0 : Math.max(0, state.nowMs - previousMs);
    previousMs = state.nowMs;
    const wasPaused = paused;
    paused = Boolean(pauseWhen?.(state));
    if (paused || pendingId !== null) return;
    if (status === 'suspended') {
      if (resumeWhen && !resumeWhen(state)) return;
      status = 'waiting';
      retries = 0;
    } else if (!wasPaused) {
      waitingMs += delta;
    }
  }

  function select(state) {
    if (paused || status !== 'waiting') return;
    // Bound a whole lap of skipped steps even when loop=true.
    for (let i = 0; i < steps.length && status === 'waiting'; i += 1) {
      const step = steps[stepIndex];
      if (step.skipWhen?.(state)) { advance(); continue; }
      if (waitingMs >= step.timeoutMs) {
        if (step.optional) { advance(); continue; }
        fail(state, 'condition_timeout');
        previousMs = null;
      } else eligible = true;
      return;
    }
    // All steps skipped. Re-evaluate their conditions on the next fresh frame.
  }

  function allows(id) {
    return !members.has(id) || (eligible && status === 'waiting' && steps[stepIndex].ruleId === id);
  }

  function accept(state, receipt) {
    if (pendingId !== receipt.attemptId) return;
    pendingId = null;
    status = 'waiting';
    if (receipt.status === 'confirmed') advance();
    else if (receipt.status === 'cancelled') status = 'cancelled';
    else fail(state, receipt.status === 'timeout' ? 'verify_timeout' : 'interrupted', receipt);
    if (['completed', 'aborted', 'cancelled'].includes(status)) paused = false;
  }

  return {
    snapshot, attach, tick, select, allows, accept,
    get aborted() { return status === 'aborted'; },
    owns: id => members.has(id),
    occluded() { previousMs = null; },
    start(attemptId) { eligible = false; pendingId = attemptId; status = 'dispatching'; },
    completedInput(attemptId) { if (pendingId === attemptId) status = 'verifying'; },
  };
}

module.exports = { compileRealtimePlan };
