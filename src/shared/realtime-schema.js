'use strict';

// Shared by runtime contract checks and script linting. Only closed option
// objects belong here (sensor payloads and user contexts are open-ended).
const fields = {
  config: ['hz', 'captureMode', 'ephemeral', 'maxDurationSec', 'maxTicks', 'gcdMs', 'sensors',
    'signals', 'fusions', 'probes', 'requireForeground', 'autoRefocus', 'maxOccludedMs',
    'hud', 'onTick', 'stopWhen', 'rules', 'plan'],
  rule: ['id', 'name', 'enabled', 'track', 'priority', 'cooldownMs', 'group', 'groupCooldownMs',
    'ignoreGcd', 'interrupt', 'interruptible', 'interruptTracks', 'when', 'steps', 'onTrigger',
    'confidence', 'verifyEffect', 'verifyAfterMs', 'verifyWindowMs', 'verifyMode', 'maxVerifyStaleMs', 'onReceipt'],
  plan: ['steps', 'loop', 'defaultTimeoutMs', 'maxRetries', 'pauseWhen', 'resumeWhen', 'onFailure'],
  step: ['id', 'ruleId', 'optional', 'skipWhen', 'timeoutMs', 'maxRetries'],
};
const inputs = {
  wait: ['ms', 'sec'],
  key: ['key', 'holdMs'], hold_key: ['key', 'holdMs'], key_down: ['key', 'persistent'], key_up: ['key'],
  mouse_button: ['button', 'holdMs'], hold_mouse: ['button', 'holdMs'],
  mouse_down: ['button', 'persistent'], mouse_up: ['button'],
  click: ['x', 'y', 'button', 'holdMs', 'jitterPx'],
  move_relative: ['dx', 'dy', 'duration', 'durationMs', 'steps', 'sync'],
  combo: ['combo', 'holdMs'], fn: ['run'],
};

function checkInputSteps(steps, ruleId) {
  if (!Array.isArray(steps) || !steps.length) throw new Error(`规则「${ruleId}」的 steps 必须是非空数组或返回非空数组的函数`);
  for (const [index, step] of steps.entries()) {
    const path = `规则「${ruleId}」的 steps[${index}]`;
    const type = String(step?.type || step?.kind || '').trim().toLowerCase();
    if (!Object.hasOwn(inputs, type)) throw new Error(`${path} 未知动作类型「${type}」`);
    for (const key of Object.keys(step)) {
      if (key !== 'type' && key !== 'kind' && !inputs[type].includes(key)) throw new Error(`${path} 未知字段「${key}」`);
    }
    for (const key of ['holdMs', 'ms', 'sec', 'duration', 'durationMs']) {
      if (step[key] !== undefined && (!Number.isFinite(step[key]) || step[key] < 0)) {
        throw new Error(`${path}.${key} 必须是有限非负数`);
      }
    }
    if (type === 'fn' && typeof step.run !== 'function') throw new Error(`${path}.run 必须是函数`);
    for (const key of ['key', 'combo']) {
      if (inputs[type].includes(key) && !String(step[key] || '').trim()) throw new Error(`${path} 缺少 ${key}`);
    }
  }
}

const decisions = ['retry', 'skip', 'restart', 'pause', 'suspend', 'abort'];
const verificationKeys = ['verifyAfterMs', 'verifyWindowMs', 'verifyMode', 'maxVerifyStaleMs', 'onReceipt'];

function checkFields(obj, kind, path) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${path} 必须是对象`);
  for (const key of Object.keys(obj)) {
    if (!fields[kind].includes(key)) throw new Error(`${path} 未知字段「${key}」，可用字段：${fields[kind].join(', ')}`);
  }
}

function checkCallbacks(obj, keys, path) {
  for (const key of keys) {
    if (obj[key] !== undefined && typeof obj[key] !== 'function') throw new Error(`${path}.${key} 必须是函数`);
  }
}

module.exports = { fields, decisions, verificationKeys, checkFields, checkCallbacks, checkInputSteps };
