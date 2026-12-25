import React, { useEffect, useRef, useState } from 'react';
import { ListChecks, RefreshCw, X } from 'lucide-react';
import { api } from '../../api.js';
import { summarizePostAction } from './autoTaskHelpers.js';
import './execution-plan.css';
import { TableExport } from './TableBatch.jsx';

const modes = { local: '本机', child_session: '子会话', mixed: '混合会话', delay: '等待', disabled: '停用' };
const channels = { foreground: '前台键鼠', background_msg: '窗口消息', cdp: '浏览器', inherit: '跟随默认设置' };
const evidence = { pending: '等待人工验收', failed: '验收未通过', passed: '验收通过', manual: '人工核实', unchecked: '目标未核实' };
const statuses = { pending: '未执行', success: '执行成功', confirmed: '人工确认已完成', disabled: '停用', skipped: '未派发', error: '执行失败', unknown: '结果未知', running: '运行中' };

export function AttemptList({ attempts = [], onLogs }) {
  return attempts.map(a => (
    <div key={a.attempt_id} className="at-plan-attempt">
      <span>第 {a.repeat_index} 次 · {a.attempt ? '尝试 ' + a.attempt : '人工确认'}</span>
      <span>{statuses[a.status]} {a.acceptance && ' · ' + evidence[a.acceptance]}</span>
      {a.run_id && (onLogs
        ? <button type="button" className="link-btn" onClick={() => onLogs(a.run_id)} title="查看本次运行产物">{a.run_id}</button>
        : <code>{a.run_id}</code>)}
      {a.error && <span className="text-danger">{a.error}</span>}
    </div>
  ));
}

function Items({ items, decisions, choose, onLogs, openChild }) {
  return items.map(item => {
    const review = item.needs_decision && choose;
    const done = ['confirmed', 'success'].includes(item.status);
    const blocked = item.acceptance === 'pending';
    const fields = [...Object.entries(item.options || {}), ...Object.entries(item.params || {})];
    return (
      <article className={'at-plan-row' + (item.needs_decision ? ' needs-review' : '')} key={item.item_id}>
        <div className="row gap-8 flex-wrap">
          <strong>{item.label}</strong>
          <span className="muted-sm">{item.repeat_index} / {item.repeat_count} · {modes[item.execution_mode]}</span>
          {item.type === 'flow' && item.input_mode && <span className="muted-sm">{channels[item.input_mode]} · {item.target || '未指定窗口'}</span>}
          {item.type === 'delay' && <span className="muted-sm">{item.delay_seconds} 秒</span>}
          <span className={'at-meta-chip status-' + (done ? 'success' : item.needs_decision ? 'warn' : 'muted')}>
            {item.fresh_on_start && '上次'}{statuses[item.status]}{item.checkpoint_skip && ' · 断点跳过'}{item.fresh_on_start && ' · 下次会重新执行'}
          </span>
          {item.type === 'flow' && item.attempts.length > 0 && <small>{evidence[item.acceptance]}</small>}
        </div>
        {item.error && <div className="text-danger">{item.error}</div>}
        <details>
          <summary>执行设置{item.attempts.length ? '与尝试记录（' + item.attempts.length + '）' : ''}</summary>
          <p>最多尝试 {item.max_attempts} 次 · 步骤前等待 {item.delay_before_sec} 秒 · 步骤后等待 {item.delay_after_sec} 秒</p>
          {item.type === 'flow' && <p>{item.option_source === 'override' ? '步骤覆写' : '沿用流程配置'} · {fields.map(([k,v]) => k + ' = ' + String(v)).join('，') || '无参数'}</p>}
          <AttemptList attempts={item.attempts} onLogs={item.type === 'flow' ? onLogs : null} />
        </details>
        {item.children?.length > 0 && <details>
          <summary>子队列 · {item.children.length} 项</summary>
          <Items items={item.children} onLogs={onLogs} />
        </details>}
        {review && (
          <div className="row gap-8 flex-wrap">
            {item.type === 'auto_task' && <button type="button" className="btn tiny" onClick={() => openChild(item.auto_task_id)}>先核实子队列</button>}
            {blocked ? <span>请在运行报告中完成人工验收，再刷新清单。</span> : (
              <select aria-label={item.label + '第' + item.repeat_index + '次核实结果'} className="input"
                value={decisions[item.item_id] || ''} onChange={e => choose(item.item_id, e.target.value)}>
                <option value="">尚未核实，保持暂停</option>
                {item.acceptance !== 'failed' && <option value="skip">已核实完成，跳过本次</option>}
                {item.retry_allowed && <option value="retry">已核实未完成，允许补做一次</option>}
              </select>
            )}
          </div>
        )}
      </article>
    );
  });
}

export default function ExecutionPlan({ task, taskMap, onClose, onApply, onLogs, openChild, onReset, toast }) {
  const [plan, setPlan] = useState(null);
  const [decisions, setDecisions] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const close = useRef(null);
  useEffect(() => {
    let disposed = false;
    close.current?.focus();
    setPlan(null);
    setDecisions({});
    setError('');
    api.runAutoTask(task.id, { plan_only: true }).then(res => {
      if (!disposed) setPlan(res);
    }).catch(e => { if (!disposed) setError(e.message); });
    return () => { disposed = true; };
  }, [task.id, refresh]);

  const items = plan?.items || [];
  const needs = items.filter(item => item.needs_decision);
  const choices = needs.map(({ item_id }) => ({ item_id, action: decisions[item_id] }));
  const pending = items.filter(i => i.status === 'pending').length;
  const count = pending + choices.filter(d => d.action === 'retry').length;
  const keep = items.filter(i => ['confirmed', 'success'].includes(i.status)).length;
  const ready = plan?.can_resume && choices.every(d => d.action);
  const run = async (dryRun) => {
    if ((!dryRun && !ready) || busy) return;
    setBusy(true);
    try {
      const result = await api.runAutoTask(task.id, dryRun ? { dry_run: true } : { resume_plan_id: plan.plan_id, decisions: choices });
      onApply(result);
      toast?.(dryRun ? '已启动试运行，结果写入历史，不更新实跑断点' : count ? '已启动补跑，保留已完成项' : '已提交本次核实结果', 'success');
      onClose();
    } catch (e) {
      setError(e.message);
      setBusy(false);
    }
  };
  return (
    <div className="modal-backdrop" onKeyDown={e => { if (!busy && e.key === 'Escape') onClose(); }}>
      <section className="modal at-plan-modal" role="dialog" aria-modal="true" aria-label="自动任务执行清单">
        <div className="modal-head">
          <div className="modal-icon"><ListChecks size={18} /></div>
          <div className="modal-head-text">
            <div className="modal-title">执行清单 · {task.name}</div>
            <div className="modal-sub">打开或刷新只读取已保存的配置和记录。试运行会生成历史，实机补跑会派发任务。</div>
          </div>
          <button type="button" className="btn tiny" disabled={busy} onClick={() => setRefresh(v => v + 1)}><RefreshCw size={12} /> 刷新</button>
          <button type="button" className="icon-btn" ref={close} disabled={busy} onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </div>
        <div className="modal-body">
          {!plan && !error && <p role="status">正在读取队列与断点…</p>}
          {error && <div role="alert" className="text-danger">{error}</div>}
          {plan && <>
            <div className="at-plan-stats">
              <strong>计划 {items.length} 项</strong><span>已执行或确认 {keep}</span>
              <span>待核实 {needs.length}</span><span>未执行 {pending}</span>
            </div>
            <p className="muted-sm">周期 {plan.cycle_key} · {modes[plan.execution_mode]} · 常规执行收尾为 {summarizePostAction(plan.post_action, taskMap)}
              {plan.post_action.only_on_success && '（仅全部成功时）'}</p>
            {plan.issues.map(issue => <p className="alert warn" key={issue}>{issue}</p>)}
            {task.table_batch && <TableExport task={task} busy={busy}/>}
            {needs.length > 0 && <p>请核对目标窗口、实际余量或运行产物。重复序号只识别计划中的次数，无法证明目标已完成。</p>}
            {plan.can_resume && <p>补跑将保留已完成项，按原顺序执行未开始项和允许补做的项目。每项仅尝试一次，省略队列收尾。</p>}
            <Items items={items} decisions={decisions} choose={plan.can_resume ? (id, value) => setDecisions(d => ({ ...d, [id]: value })) : null}
              onLogs={id => { onClose(); onLogs?.(id); }} openChild={id => { onClose(); openChild(id); }} />
          </>}
        </div>
        <div className="modal-foot">
          {(plan?.stale || plan?.can_resume || (task.table_batch && task.state?.execution_progress)) && <button type="button" className="btn small" disabled={busy} onClick={() => { onClose(); onReset(task.id); }}>重置进度…</button>}
          <button type="button" className="btn small" disabled={busy} onClick={onClose}>关闭</button>
          {plan && !task.active_execution && <button type="button" className="btn small" disabled={busy || Boolean(error)}
            onClick={() => run(true)} title="整队试运行会按顺序执行模拟流程，生成独立历史，不更改实跑进度或触发系统收尾">整队试运行</button>}
          {plan?.can_resume && <button type="button" className="btn small primary" disabled={!ready || busy || Boolean(error)} onClick={() => run(false)}>
            {busy ? '正在提交…' : !ready ? '请先核实全部异常项' : count ? '实机补跑 ' + count + ' 项' : '仅提交核实结果'}
          </button>}
        </div>
      </section>
    </div>
  );
}
