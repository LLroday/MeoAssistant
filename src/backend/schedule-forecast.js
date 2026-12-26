'use strict';

const { cycleKeyFor } = require('../engine/checkpoint');
const { flowSettings } = require('./auto-task-plan');

const DAY = 86400000;
const LIMIT = 1500;

// These are predicted identities, never locks. HWND/CDP lookup and admission
// remain entirely with the runner. No window probe or live connection here.
function resourcesFor(step) {
  if (step.execution_mode === 'child_session') return ['session:child'];
  const keys = step.input_mode === 'foreground' ? ['foreground:local'] : [];
  const target = String(step.target || step.target_window || '').trim().toLowerCase();
  if (step.input_mode === 'cdp') keys.push('cdp:' + (target || step.flow_id));
  else keys.push(target ? 'window:' + target : 'flow:' + step.flow_id);
  return keys;
}

function projectResources(items, sameCycle) {
  const resources = new Set();
  let immediate = null;
  function visit(rows) {
    for (const item of rows) {
      if (item.status === 'disabled' || (sameCycle && item.checkpoint_skip)) continue;
      if (item.delay_before_sec || item.type === 'delay') immediate ||= [];
      if (item.children) visit(item.children);
      if (item.type !== 'flow') continue;
      const keys = resourcesFor(item);
      immediate ||= keys;
      for (const key of keys) resources.add(key);
    }
  }
  visit(items);
  return { resources: [...resources], immediate: immediate || [] };
}

function historyDuration(task, plan) {
  const values = task.history.filter(h => h.status === 'success' && !h.resume_of && !h.dry_run
      && (!h.fingerprint || h.fingerprint === plan.fingerprint) && !h.skipped_steps && h.duration_ms > 0)
    .map(h => h.duration_ms).sort((a, b) => a - b);
  return values.length ? values[Math.floor(values.length / 2)] : null;
}

// Sweep in time order. Keep one representative blocker per resource rather
// than generating an unbounded quadratic set of alerts for short intervals.
function detectConflicts(entries) {
  const byKey = new Map();
  for (const entry of entries) {
    const seen = new Set();
    for (const key of entry.resources) {
      const slots = byKey.get(key) || {};
      const simultaneous = slots.first?.run_at === entry.run_at && entry.immediate.includes(key);
      const other = simultaneous ? slots.first
        : slots.estimated?.end_at > entry.run_at ? slots.estimated : slots.unknown;
      if (other && other.id !== entry.id && !seen.has(other)) {
        const certainty = simultaneous && ['foreground:local', 'session:child'].includes(key)
          ? 'exclusive' : !simultaneous && other.end_at ? 'estimated' : 'unknown';
        entry.conflicts.push({ id: other.id, name: other.name, resource: key, certainty });
        if (other.conflicts.length < 8) other.conflicts.push({ id: entry.id, name: entry.name, resource: key, certainty });
        seen.add(other);
      }
      if (entry.immediate.includes(key)) slots.first = entry;
      if (!entry.end_at) slots.unknown = entry;
      else if (!slots.estimated || slots.estimated.end_at < entry.end_at) slots.estimated = entry;
      byKey.set(key, slots);
    }
  }
  return entries;
}

async function forecastSchedule({ tasks, runner, scheduler, storage, defaultInputMode, buildPlan, executions,
  computeNextRunAt, now, storageError }) {
  const to = now + DAY;
  const cache = new Map();
  const entries = [];
  const pending = [];
  const issues = [storageError, scheduler?.storageError].filter(Boolean);
  const add = entry => entries.push({ end_at: null, conflicts: [], issues: [], ...entry });

  for (const run of runner.activeRuns?.() || []) {
    if (run.dry_run) continue;
    const keys = resourcesFor(run);
    add({ id: run.run_id, kind: 'active', name: run.flow_name, run_at: now, started_at: run.started_at,
      resources: keys, immediate: keys });
  }
  for (const one of scheduler?.list?.() || []) {
    if (one.status !== 'pending' || one.run_at >= to) continue;
    let keys = [];
    const warnings = [];
    try {
      if (!cache.has(one.flow_id)) cache.set(one.flow_id, Promise.resolve().then(() => storage?.loadFlow?.(one.flow_id)));
      const flow = await cache.get(one.flow_id);
      if (!flow) warnings.push('目标流程不可用');
      const settings = flowSettings({ ...one, use_custom_options: true }, flow, defaultInputMode());
      keys = resourcesFor({ ...one, ...settings });
    } catch (error) { warnings.push(error.message); }
    add({ id: one.id, kind: 'schedule', name: one.flow_name, run_at: Math.max(now, one.run_at),
      conflict_policy: one.conflict_policy || 'fail', wait_limit_sec: one.wait_limit_sec || 60,
      waiting_until: one.waiting_until, waiting_for: one.error, issues: warnings, resources: keys, immediate: keys });
  }

  for (const task of tasks.values()) {
    const waiting = executions.find(e => e.task_id === task.id && e.waiting_until);
    if (!waiting && (!task.enabled || !task.state.next_run_at || task.state.next_run_at >= to)) continue;
    const run_at = waiting ? now : Math.max(now, task.state.next_run_at);
    try {
      const plan = await buildPlan(task, '', { cache });
      const estimate = historyDuration(task, plan);
      const warnings = [...plan.issues];
      if (plan.needs_review) warnings.push('执行清单有待核实项，请先检查');
      pending.push({ task, plan, estimate, warnings, run_at, waiting, count: task.state.run_count,
        current: projectResources(plan.items, true), next: projectResources(plan.items, false) });
    } catch (error) { issues.push(task.name + ' 预演失败，' + error.message); }
  }
  // One occurrence per task per round avoids starvation under the safety cap.
  while (pending.length && entries.length < LIMIT) {
    const next = pending.shift();
    const { task, plan, estimate, warnings, waiting, run_at } = next;
    const same = cycleKeyFor(run_at, task.checkpoint.reset_hour) === plan.cycle_key;
    add({ kind: 'auto_task', id: task.id, name: task.name, run_at, issues: warnings,
      conflict_policy: task.conflict_policy, wait_limit_sec: task.wait_limit_sec,
      waiting_until: waiting?.waiting_until, waiting_for: waiting?.waiting_for,
      end_at: estimate ? run_at + estimate : null, ...(same ? next.current : next.next) });
    if (!waiting && ['daily', 'interval'].includes(task.trigger.type)) {
      next.count++;
      next.run_at = computeNextRunAt({ ...task, state: { run_count: next.count } }, run_at + (estimate || 0));
      if (next.run_at && next.run_at < to) pending.push(next);
    }
  }
  const truncated = pending.length > 0 || entries.length > LIMIT;
  const sorted = entries.sort((a, b) => a.run_at - b.run_at).slice(0, LIMIT);
  return { from: now, to, entries: detectConflicts(sorted), truncated, issues };
}

module.exports = { forecastSchedule, resourcesFor, detectConflicts };
