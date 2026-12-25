'use strict';

const { StopRun } = require('../engine/primitives');

// Only pre-dispatch refusals may be retried by a scheduler. Never infer a
// resource conflict from a message or from a failed run's terminal status.
function busy(message) {
  return Object.assign(new Error(message), { code: 'RESOURCE_BUSY' });
}

// Each asynchronous start owns a ticket until its synchronous check + registration.
// Runs retain their resource claims until cleanup (including remote releases) completes.
function createRunAdmission(runs) {
  const pending = new Set();

  async function prepare(signal, launch) {
    const ticket = { cancelled: false };
    pending.add(ticket);
    const check = () => {
      if (ticket.cancelled || signal?.aborted) throw new StopRun('stopped', '任务启动已取消');
      if (signal?.admissionDeadline && Date.now() >= signal.admissionDeadline) throw busy('等待资源已过期');
    };
    try {
      check();
      return await launch(check);
    } finally {
      pending.delete(ticket);
    }
  }

  function cancelPending() {
    const count = pending.size;
    for (const ticket of pending) ticket.cancelled = true;
    return count;
  }

  function checkOwnership({ executionMode, inputMode, resourceKey, label }, self = null) {
    for (const other of runs.values()) {
      if (other === self || other.record.dry_run || !other.ownsResources) continue;
      const name = other.record.flow_name;
      if (executionMode === 'child_session') {
        if (other.childBridge || other.record.execution_mode === 'child_session') {
          throw busy(`Windows 子会话内已有任务「${name}」正在运行（同一时刻子会话仅支持串行执行一个任务）`);
        }
        continue;
      }
      if (inputMode === 'foreground' && other.ownsForeground) {
        throw busy(`已有本机前台物理键鼠任务「${name}」正在运行；如需并行互不干扰，可使用「子会话模式」运行另一项任务`);
      }
      if (resourceKey && (other.resourceKey === resourceKey || other.cdpResourceKey === resourceKey)) {
        throw busy(`目标窗口/页面「${label || resourceKey}」正由任务「${name}」操控中`);
      }
    }
  }

  return { prepare, cancelPending, checkOwnership, get pendingCount() { return pending.size; } };
}

module.exports = { createRunAdmission };
