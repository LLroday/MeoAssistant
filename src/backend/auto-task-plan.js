'use strict';

const { revisionOf } = require('./flow-revision');
const { cycleKeyFor } = require('../engine/checkpoint');
const { resolveWindowTitleExpr } = require('../engine/window-target');
const { splitOverrides, effectiveOptions, effectiveParams } = require('../shared/options');

// Identity is the planned invocation. Only the application or a human can
// confirm an external effect. Never infer it from a sequence number.
function displayValues(values) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [
    key, /token|secret|password|api[_-]?key|credential|密码|密钥/i.test(key) ? '••••'
      : value && typeof value === 'object' ? (Array.isArray(value) ? value.length + ' 项' : '已配置') : value,
  ]));
}

function flowSettings(step, flow, defaultInput = 'foreground') {
  const overrides = step.use_custom_options ? step.options : {};
  const split = splitOverrides(flow, overrides);
  const options = effectiveOptions(flow, split.optionOverrides);
  const params = effectiveParams(flow, { ...split.paramOverrides, ...step.params });
  const pref = options.bg_preference;
  const mode = pref === 'foreground' ? 'foreground'
    : ['bg_first', 'bg_strict', 'background_msg'].includes(pref) ? 'background_msg' : '';
  return {
    target: resolveWindowTitleExpr(flow?.target?.window_title, {}, options, params),
    input_mode: step.input_mode || mode || flow?.settings?.input_mode || defaultInput,
    option_source: step.use_custom_options ? 'override' : 'inherit',
    options: displayValues(options), params: displayValues(params),
  };
}

function subTaskMode(step, override, base) {
  return ['local', 'child_session'].includes(step.execution_mode)
    ? step.execution_mode : (override || (base === 'follow_flow' ? '' : base));
}

function createTaskPlanner({ tasks, runner, storage, nowFn, defaultInputMode, readFlowMetaSync, resolveStepModeFromMeta, maxDepth }) {
  // No ping, launcher, timer, actuator, persistence, or live side effect in preview.
  async function build(task, override = '', { ancestors = [], cache = new Map(), signal, budget = { count: 0 } } = {}) {
    const issues = [];
    const invalid = [];
    const base = override || task.execution_mode;
    const modes = new Set();
    const steps = [];
    const next = [...ancestors, task.id];
    const cycle = cycleKeyFor(nowFn(), task.checkpoint.reset_hour);
    const state = tasks.get(task.id)?.state;
    const checkpoint = state?.daily_checkpoint;
    const prior = state?.execution_progress;
    const done = new Set(task.checkpoint.enabled && checkpoint?.cycle_key === cycle ? checkpoint.completed_step_ids : []);
    for (const step of task.steps) {
      if (signal?.aborted) return null;
      const group = {
        step_id: step.id, type: step.type, label: step.label || step.flow_name || step.auto_task_name || step.flow_id || step.auto_task_id || '等待',
        ...(step.row_key ? { row_key: step.row_key } : {}),
        execution_mode: step.enabled ? 'delay' : 'disabled',
        delay_seconds: step.delay_seconds, delay_before_sec: step.delay_before_sec, delay_after_sec: step.delay_after_sec,
        repeat_count: step.repeat_count, on_error: step.on_error, max_attempts: step.on_error === 'retry' ? 1 + step.retry_count : 1,
      };
      if (step.type === 'flow' && step.enabled) {
        let flow;
        if (storage?.loadFlow) {
          if (!cache.has(step.flow_id)) cache.set(step.flow_id, Promise.resolve().then(() => storage.loadFlow(step.flow_id)));
          try { flow = await cache.get(step.flow_id); }
          catch (e) { issues.push(group.label + ' 读取失败，' + e.message); }
          if (!flow) issues.push(group.label + ' 缺少任务流 ' + step.flow_id);
        }
        const meta = flow ? {
          supports: flow.supports_child_session !== false,
          flowExecMode: flow.supports_child_session !== false && flow.settings?.execution_mode === 'child_session' ? 'child_session' : 'local',
        } : readFlowMetaSync(step.flow_id);
        group.execution_mode = resolveStepModeFromMeta(step, base, meta);
        group.flow_id = step.flow_id;
        group.flow_revision = flow ? revisionOf(flow) : undefined;
        if (task.table_batch && group.flow_revision !== task.table_batch.flow_revision) issues.push('表格绑定的流程版本已变更，请重新预览表格后再创建队列。');
        if (!step.label && flow?.name) group.label = flow.name;
        try { Object.assign(group, flowSettings(step, flow, defaultInputMode())); }
        catch (e) { issues.push(group.label + ' ' + e.message); }
        if (group.execution_mode === 'child_session') {
          if (!meta.supports) invalid.push(group.label);
          if (group.input_mode !== 'cdp') group.input_mode = 'foreground';
        }
        modes.add(group.execution_mode);
      } else if (step.type === 'auto_task' && step.enabled) {
        const sub = tasks.get(step.auto_task_id);
        group.auto_task_id = step.auto_task_id;
        if (!sub) issues.push('找不到子自动任务 ' + step.auto_task_id);
        else if (next.includes(sub.id)) issues.push('检测到自动任务循环调用 ' + sub.name);
        else if (next.length > maxDepth) issues.push('队列嵌套超过上限 ' + maxDepth);
        else {
          const child = await build(sub, subTaskMode(step, override, base), { ancestors: next, cache, signal, budget });
          if (signal?.aborted) return null;
          group.execution_mode = child.execution_mode;
          group.children = child.items;
          group.child_fingerprint = child.fingerprint;
          if (!step.label) group.label = sub.name;
          if (child.usesChild) modes.add('child_session');
          if (child.usesLocal) modes.add('local');
          issues.push(...child.issues);
          invalid.push(...child.invalid);
        }
      }
      budget.count += step.repeat_count;
      if (budget.count > 10000) throw new Error('队列展开超过 10000 项，请拆分执行');
      steps.push(group);
    }
    const fingerprint = revisionOf({
      id: task.id, base, active_profile: task.active_profile || '', steps: task.steps, checkpoint: task.checkpoint, post_action: task.post_action,
      dependencies: steps.map(g => [g.execution_mode, g.flow_revision, g.input_mode, g.child_fingerprint]),
    });
    const sameCycle = prior?.cycle_key === cycle;
    const compatible = sameCycle && prior?.fingerprint === fingerprint;
    const stale = sameCycle && !compatible;
    const resumable = compatible && prior.incomplete;
    // Also show completed items for a finished manual run, without changing the
    // semantics of starting a fresh queue when daily checkpoints are disabled.
    const items = [];
    for (const group of steps) {
      for (let n = 1; n <= group.repeat_count; n++) {
        const item_id = revisionOf({ task: task.id, step: group.step_id, repeat: n });
        const saved = compatible && prior.items?.[item_id];
        const last = saved?.attempts?.at(-1);
        let status = saved?.status || 'pending';
        let acceptance = last?.acceptance || 'unchecked';
        let inFlight = false;
        if (last?.run_id && ['running', 'unknown', 'error'].includes(status)) {
          const current = runner?.getRun?.(last.run_id);
          inFlight = ['running', 'paused', 'stopping'].includes(current?.status);
          if (acceptance === 'pending') {
            const checked = runner?.getRunAcceptance?.(last.run_id)?.status;
            if (checked === 'passed' || checked === 'failed') acceptance = checked;
            if (checked === 'passed' && last.execution_status === 'success') status = 'success';
          }
        }
        if (status === 'running') status = 'unknown';
        if (status === 'skipped') status = 'pending';
        if (group.execution_mode === 'disabled') status = 'disabled';
        const checkpointSkip = done.has(group.step_id) && !stale;
        if (checkpointSkip && !saved) status = 'success';
        const needsDecision = ['unknown', 'error'].includes(status);
        if (inFlight) issues.push(group.label + ' 上次运行仍未结束');
        items.push({
          ...group, children: n === 1 ? group.children : undefined,
          item_id, repeat_index: n, status, acceptance, needs_decision: needsDecision,
          retry_allowed: !inFlight && group.type !== 'auto_task' && acceptance !== 'pending',
          checkpoint_skip: checkpointSkip, run_id: last?.run_id || '', error: status === 'success' ? '' : last?.error || '',
          fresh_on_start: !task.table_batch && !task.checkpoint.enabled && !resumable && ['success', 'confirmed'].includes(status),
          attempts: saved?.attempts || [],
        });
      }
    }
    const execution_mode = modes.size > 1 ? 'mixed' : [...modes][0] || (base === 'child_session' ? base : 'local');
    if (invalid.length) issues.push('不支持子会话的步骤 ' + invalid.join('、'));
    if (stale) issues.push('配置或目标已变更，原执行清单不可补跑。请核实现场后重置进度。');
    if (!ancestors.length && prior && !sameCycle) issues.push(task.table_batch
      ? '上次清单已跨周期，自动补跑不可用。请先导出结果，核实后仅导入待处理的行。'
      : '上次清单已跨周期，请按新周期重新执行。');
    const plan_id = revisionOf({
      fingerprint, cycle, prior, checkpoint, evidence: items.map(r => [r.item_id, r.status, r.acceptance]),
    });
    return {
      plan_only: true, task_id: task.id, plan_id, cycle_key: cycle, fingerprint,
      execution_mode, usesLocal: modes.has('local'), usesChild: modes.has('child_session'),
      invalid, issues: [...new Set(issues)], stale, items, previous_exec_id: prior?.exec_id || '',
      can_resume: Boolean(resumable && !issues.length), needs_review: Boolean(resumable && items.some(i => i.needs_decision)),
      post_action: ancestors.length ? { type: 'none' } : task.post_action,
    };
  }
  return build;
}

function resolveDecisions(plan, resumePlanId, decisions = []) {
  if (!resumePlanId) return null;
  if (!plan.can_resume || plan.plan_id !== resumePlanId) {
    const err = new Error('执行清单、周期或目标已变更，或没有可补跑项。请重新预演。' + plan.issues.join('，'));
    err.status = 409;
    throw err;
  }
  const choices = new Map(decisions.map(d => [d.item_id, d.action]));
  const review = plan.items.filter(i => i.needs_decision);
  if (review.length !== choices.size || choices.size !== decisions.length) throw new Error('请逐个核实全部失败或结果未知的项目');
  for (const item of review) {
    const choice = choices.get(item.item_id);
    if (!['skip', 'retry'].includes(choice)) throw new Error('未核实 ' + item.label);
    if (choice === 'skip' && ['failed', 'pending'].includes(item.acceptance)) throw new Error('请先在运行报告中核实必要验收条件');
    if (choice === 'retry' && !item.retry_allowed) throw new Error('请先核实子队列或审查验收结果，禁止重复派发');
  }
  return choices;
}

module.exports = { createTaskPlanner, resolveDecisions, subTaskMode, flowSettings };
