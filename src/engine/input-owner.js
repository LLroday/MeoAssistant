'use strict';

const { NodeError, isStopError, scheduleDeadline } = require('./primitives');
const { boolean } = require('../shared/util');

// Tracks actual presses independently of hold timers. Release callbacks are
// captured by the actuator, before dispatch, while the original route is known.
function createInputOwner(ctx) {
  const held = new Map();
  const idOf = (kind, key) => kind + ':' + key.toLowerCase();
  const scan = boolean(ctx.settings?.use_scancode, true);
  let pendingStop;
  function report(e) {
    if (isStopError(e)) throw e;
    ctx.log?.('输入释放失败：' + e.message, 'error');
  }

  // Timer callbacks have no awaiting caller. Forward cancellation to the run
  // and preserve it for embedders that expose only a cleanup function.
  function onDeadlineError(error) {
    if (!isStopError(error)) return report(error);
    if (ctx.runtime?.requestStop) ctx.runtime.requestStop(error);
    else pendingStop = error;
  }

  function dispatch(kind, key, action, opts, bind) {
    if (ctx.dryRun) return { ok: true, dryRun: true };
    const mode = opts.inputMode || 'inherit';
    if (kind === 'mouse' && ctx.dispatchMouseButton) return ctx.dispatchMouseButton(key, action, opts, bind);
    if (kind === 'key') {
      if (ctx.dispatchKey) return ctx.dispatchKey(key, action, 0, 1, mode, true, bind);
      if (ctx.host?.key && ['inherit', 'foreground'].includes(mode)) return ctx.host.key(key, action, 0, 1, scan);
    }
    throw new NodeError('当前宿主不支持按下和释放：' + kind);
  }

  function forget(entry) {
    entry.cancelDeadline?.();
    if (held.get(entry.id) === entry) held.delete(entry.id);
    if (!held.size) ctx.runtime?.inputOwners?.delete(cleanup);
  }

  function releaseEntry(entry) {
    if (entry.releasing) return entry.releasing;
    entry.cancelDeadline?.();
    entry.releasing = (async () => {
      try {
        const accepted = await entry.settled;
        if (!accepted && !entry.bound) {
          forget(entry);
          return;
        }
        const result = await entry.release();
        if (result?.ok === false) throw new NodeError(result.error || '输入释放未确认');
        forget(entry);
        return result;
      } finally {
        entry.releasing = null;
      }
    })();
    return entry.releasing;
  }

  async function press(kind, key, opts = {}, durationMs = 0) {
    if (pendingStop) throw pendingStop;
    const id = idOf(kind, key);
    let entry = held.get(id);
    if (entry?.releasing) {
      await entry.releasing;
      return press(kind, key, opts, durationMs);
    }
    ctx.checkStop?.();
    if (!entry) {
      const inputMode = ctx.effectiveInputMode?.(opts.inputMode) || opts.inputMode || 'inherit';
      const route = { ...opts, inputMode };
      entry = { id, cancelDeadline: null, releasing: null, release: () => dispatch(kind, key, 'up', { inputMode }) };
      held.set(id, entry);
      ctx.runtime?.inputOwners?.add(cleanup);
      entry.ready = Promise.resolve().then(() => {
        ctx.checkStop?.();
        return dispatch(kind, key, 'down', route, fn => {
          entry.bound = true;
          entry.release = fn;
        });
      }).then(result => {
        if (result?.ok === false) throw new NodeError(result.error || '输入按下未确认');
        return result;
      });
      // The transport can lose the reply after down was sent. A bound actuator
      // still owns its matching up, even if the original press promise rejects.
      entry.settled = entry.ready.then(() => true, () => false);
    }
    let result;
    try {
      result = await entry.ready;
    } catch (error) {
      if (held.get(id) === entry) await releaseEntry(entry).catch(report);
      throw error;
    }
    if (held.get(id) === entry && !entry.releasing) {
      entry.cancelDeadline?.();
      entry.cancelDeadline = durationMs > 0 ? scheduleDeadline(durationMs, () => {
        if (held.get(id) === entry) void releaseEntry(entry).catch(onDeadlineError);
      }) : null;
    }
    return result || { ok: true };
  }

  async function release(kind, key, opts = {}) {
    const entry = held.get(idOf(kind, key));
    if (entry) return releaseEntry(entry);
    // Explicit up with no prior press is allowed for recovery, but a cancelled
    // owner cannot release an unrelated device or submit new work.
    ctx.checkStop?.();
    return dispatch(kind, key, 'up', opts);
  }

  async function cleanup() {
    const results = await Promise.allSettled(Array.from(held.values(), releaseEntry));
    const failure = results.find(r => isStopError(r.reason)) || results.find(r => r.status === 'rejected');
    if (pendingStop) throw pendingStop;
    if (failure) throw failure.reason;
  }

  return { press, release, cleanup };
}

module.exports = { createInputOwner };
