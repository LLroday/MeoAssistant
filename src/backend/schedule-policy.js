'use strict';

const { conflictSettings } = require('../shared/auto-task-contract');

function blocked(policy, reason, deadline = null, now = Date.now()) {
  const { conflict_policy, wait_limit_sec } = conflictSettings(policy);
  if (conflict_policy === 'fail') return { status: 'failed', error: reason };
  if (conflict_policy === 'skip') return { status: 'skipped', error: '资源冲突，已跳过当次。' + reason };
  const until = deadline || now + wait_limit_sec * 1000;
  if (until <= now) return { status: 'skipped', error: '等待已过期，已跳过当次。' + reason };
  return { status: 'waiting', until, error: reason, delay: Math.min(until - now, 1000) };
}

// A rejected admission owns no input. Only that precise case is safe to
// reattempt. An accepted run, lost receipt, or ambiguous failure never retries.
async function startScheduled({ start, policy, signal, sleep, onWait }) {
  let waiting;
  try {
    while (!signal.aborted) {
      if (waiting && Date.now() >= waiting.until) return blocked(policy, waiting.error, waiting.until);
      const ticket = waiting ? Object.assign(Object.create(signal), { admissionDeadline: waiting.until }) : signal;
      try {
        return { started: await start(ticket) };
      } catch (e) {
        if (e.code !== 'RESOURCE_BUSY') throw e;
        const result = blocked(policy, e.message, waiting?.until);
        if (result.status !== 'waiting') return result;
        if (!waiting || waiting.error !== result.error) onWait(result);
        waiting = result;
        await sleep(result.delay, signal);
      }
    }
    return { status: 'stopped' };
  } finally {
    if (waiting) onWait(null);
  }
}

module.exports = { blocked, startScheduled };
