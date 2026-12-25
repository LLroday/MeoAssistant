'use strict';

const { randomUUID } = require('node:crypto');

// Temporal state is shared by a sequence, never by an unrelated run or evaluation.
function createScanScope(helper) {
  const roiScope = randomUUID();
  let dirty = false;
  function stamp(params, roiTarget = '') {
    if (!params?.checks?.some?.(c => c?.kind === 'roi_diff')) return params;
    dirty = true;
    return { ...params, roiScope, roiTarget };
  }
  async function reset(slot = '') {
    if (!dirty || helper.isRunning?.() === false) return { ok: true, slot, cleared: 0 };
    const res = await helper.call('roi_diff_reset', { roiScope, slot: String(slot || '') }, 5000);
    if (!slot) dirty = false;
    return res;
  }
  return { stamp, reset };
}

module.exports = { createScanScope };
