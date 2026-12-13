'use strict';

const flowLocks = new Map();

function withFlowLock(flowId, fn) {
  const key = String(flowId || '__global__');
  const prev = flowLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => fn());
  const tail = next.catch(() => {});
  flowLocks.set(key, tail);
  tail.finally(() => {
    if (flowLocks.get(key) === tail) flowLocks.delete(key);
  });
  return next;
}

module.exports = { withFlowLock };
