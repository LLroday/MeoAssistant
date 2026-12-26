'use strict';

// The latest recoverable invocation lives alongside the daily checkpoint.
// Each historical execution keeps its own attempts, including a human override.
function startProgress({ live, exec, plan, choices, daily, dryRun, save, nowFn }) {
  const previous = live.state.execution_progress;
  const continuing = Boolean(choices || (daily && previous && previous.cycle_key === plan?.cycle_key && previous.fingerprint === plan?.fingerprint));
  const ledger = {
    exec_id: exec.exec_id, cycle_key: plan?.cycle_key, fingerprint: plan?.fingerprint,
    incomplete: true, items: continuing ? structuredClone(previous.items || {}) : {},
  };
  const groups = new Map();
  for (const item of plan?.items || []) {
    if (!groups.has(item.step_id)) groups.set(item.step_id, []);
    groups.get(item.step_id).push(item);
    if (continuing && item.status === 'success' && ledger.items[item.item_id]) ledger.items[item.item_id].status = 'success';
    if (!choices && item.type === 'delay') delete ledger.items[item.item_id];
  }

  function commit() {
    if (dryRun || !plan) return;
    live.state.execution_progress = ledger;
    save();
  }
  function settled(info) {
    return ['success', 'confirmed'].includes(ledger.items[info.item_id]?.status);
  }
  function open(item, stepRecord, attempt, manual = false) {
    const line = ledger.items[item.item_id] ||= { step_id: item.step_id, repeat_index: item.repeat_index, attempts: [] };
    const current = {
      attempt_id: exec.exec_id + '/' + item.item_id + '/' + attempt, item_id: item.item_id,
      repeat_index: item.repeat_index, attempt, target_id: item.flow_id || item.auto_task_id || '',
      started_at: nowFn(), status: 'running', run_id: '', dispatch: 'unknown',
    };
    line.status = 'running';
    line.attempts.push(current);
    // Older attempts are still in their bounded per-execution history.
    if (line.attempts.length > 30) line.attempts.shift();
    stepRecord.attempts.push(current);
    if (!manual) commit(); // interruption before confirmation is never a clean retry
    return {
      accepted(id) {
        current.run_id = id;
        current.dispatch = 'accepted';
        commit();
      },
      finish(status, details = {}) {
        Object.assign(current, details, { status, finished_at: nowFn() });
        line.status = status;
        commit();
      },
    };
  }
  function skip(item, stepRecord) {
    if (settled(item)) return true;
    if (choices?.get(item.item_id) !== 'skip') return false;
    open(item, stepRecord, 0, true).finish('confirmed', {
      dispatch: 'none', acceptance: 'manual', prior_run_id: item.run_id, action: 'skip',
    });
    return true;
  }
  return { ledger, groups, open, skip, commit, continuing };
}

module.exports = { startProgress };
