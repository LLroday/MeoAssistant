'use strict';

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
 * Prefers `sdk.sleep(sec)` so Pause/Stop cancels promptly; falls back to an unref'd timer.
 */
async function sdkSleep(sdk, sec) {
  const waitSec = Number(sec);
  if (!Number.isFinite(waitSec) || waitSec <= 0) return;
  if (typeof sdk?.sleep === 'function') {
    await sdk.sleep(waitSec);
    return;
  }
  await new Promise((resolve) => {
    const t = setTimeout(resolve, waitSec * 1000);
    if (typeof t.unref === 'function') t.unref();
  });
}

module.exports = { NodeError, StopRun, Result, ok, isStopError, sdkSleep };
