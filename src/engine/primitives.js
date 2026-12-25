'use strict';

const timers = require('node:timers');
const { setTimeout: delay } = require('node:timers/promises');

class NodeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NodeError';
  }
}

class StopRun extends Error {
  constructor(status = 'stopped', message = '') {
    super(message || status);
    this.name = 'StopRun';
    this.status = status;
  }
}

class Result {
  constructor(port = null, outputs = {}, jump = null) {
    this.port = port;
    this.outputs = outputs || {};
    this.jump = jump;
  }
}

function ok(port = 'then', outputs = {}) {
  return new Result(port, outputs);
}

/**
 * Returns true if `err` is a cooperative stop/abort signal (`StopRun`).
 * Every `catch` block inside `src/engine/*` MUST re-throw when `isStopError(err)` is true.
 */
function isStopError(err) {
  return Boolean(err && (err instanceof StopRun || err.name === 'StopRun'));
}

/**
 * Pause/stop-aware sleep helper shared across all engine modules.
 * Prefers `sdk.sleep(sec)` so Pause/Stop cancels promptly; falls back to a standard timer.
 */
async function sdkSleep(sdk, sec) {
  const waitSec = Number(sec);
  if (!Number.isFinite(waitSec) || waitSec <= 0) return;
  if (typeof sdk?.sleep === 'function') {
    await sdk.sleep(waitSec);
    return;
  }
  await delay(waitSec * 1000);
}

// A hard deadline must run even while a task is paused. Use sdkSleep for
// cooperative waits. The owner cancels its deadline on every early exit.
function scheduleDeadline(ms, onExpire) {
  const duration = Math.min(0x7fffffff, Math.max(1, Math.ceil(ms)));
  const timer = timers.setTimeout(onExpire, duration);
  return () => timers.clearTimeout(timer);
}

module.exports = { NodeError, StopRun, Result, ok, isStopError, sdkSleep, scheduleDeadline };
