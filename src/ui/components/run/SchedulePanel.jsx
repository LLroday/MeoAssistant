import React, { useEffect, useMemo, useState } from 'react';
import {
  Clock, Play, X, Plus, Trash2, CheckCircle2, AlertCircle, Ban,
  CalendarClock, ArrowUpRight, Loader2, Square,
} from 'lucide-react';
import { formatDuration } from '../../helpers.js';
import { Select } from '../common/Select.jsx';
import { ConflictFields } from '../autotasks/ScheduleForecast.jsx';

export default function SchedulePanel({
  schedules = [],
  autoTasksSnapshot = { tasks: [], active_executions: [] },
  flows = [],
  onOpenAutoTasks,
  onRunAutoTask,
  onStopAutoTask,
  onRunNow,
  onCancel,
  onCancelAll,
  onCreate,
}) {
  const [now, setNow] = useState(() => Date.now());
  const [pickedFlowId, setPickedFlowId] = useState('');
  const [delayMin, setDelayMin] = useState(30);
  const [creating, setCreating] = useState(false);
  const [policy, setPolicy] = useState({ conflict_policy: 'fail', wait_limit_sec: 60 });

  const autoTasks = useMemo(
    () => (Array.isArray(autoTasksSnapshot?.tasks) ? autoTasksSnapshot.tasks : []),
    [autoTasksSnapshot],
  );
  const activeAutoExecs = useMemo(
    () => (Array.isArray(autoTasksSnapshot?.active_executions) ? autoTasksSnapshot.active_executions : []),
    [autoTasksSnapshot],
  );
  const activeAutoList = useMemo(
    () => autoTasks
      .filter((t) => t.enabled || activeAutoExecs.some((e) => e.task_id === t.id))
      .sort((a, b) => (a.state?.next_run_at || Infinity) - (b.state?.next_run_at || Infinity)),
    [autoTasks, activeAutoExecs],
  );

  const pending = useMemo(
    () => (Array.isArray(schedules) ? schedules : []).filter((s) => s.status === 'pending').sort((a, b) => a.run_at - b.run_at),
    [schedules],
  );
  const history = useMemo(
    () => (Array.isArray(schedules) ? schedules : []).filter((s) => s.status !== 'pending').slice(0, 8),
    [schedules],
  );
  const mainFlows = useMemo(
    () => (Array.isArray(flows) ? flows : []).filter((f) => f.kind === 'main'),
    [flows],
  );

  const hasClock = pending.length > 0 || activeAutoList.length > 0;
  useEffect(() => {
    if (!hasClock) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [hasClock]);

  useEffect(() => {
    if (!pickedFlowId && mainFlows.length > 0) {
      setPickedFlowId(mainFlows[0].id);
    }
  }, [pickedFlowId, mainFlows]);

  const handleCreate = async () => {
    if (!pickedFlowId) return;
    setCreating(true);
    try {
      const target = mainFlows.find((f) => f.id === pickedFlowId);
      const mins = Math.max(1, Number(delayMin) || 30);
      await onCreate?.({
        ...policy,
        flow_id: pickedFlowId,
        flow_name: target?.name || pickedFlowId,
        delay_sec: mins * 60,
        reason: `用户快捷预约（${mins} 分钟后运行）`,
      });
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="schedule-panel">
      <div className="side-head">
        <span className="side-title"><CalendarClock size={14} /> 自动任务与定时</span>
        {onOpenAutoTasks && (
          <button className="btn tiny primary" onClick={onOpenAutoTasks} title="进入完整自动任务工作台">
            工作台 <ArrowUpRight size={11} />
          </button>
        )}
      </div>

      <div className="schedule-panel-body">
        <div className="row justify-between mb-6">
          <div className="sched-section-label" style={{ margin: 0 }}>自动任务队列 ({autoTasks.length})</div>
          {onOpenAutoTasks && (
            <button type="button" className="btn tiny ghost" onClick={onOpenAutoTasks}>管理全部</button>
          )}
        </div>

        {activeAutoList.length === 0 ? (
          <div className="sched-empty">
            尚未启用定时自动任务。打开「自动任务」工作台可自由编排多项目运行队列、按步定制配置项、设置定时周期与关机等收尾动作。
            {onOpenAutoTasks && (
              <div className="mt-8">
                <button type="button" className="btn tiny primary w-full" onClick={onOpenAutoTasks}>
                  <CalendarClock size={12} /> 打开自动任务工作台
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="sched-list">
            {activeAutoList.map((task) => {
              const exec = activeAutoExecs.find((e) => e.task_id === task.id);
              const nextAt = task.state?.next_run_at;
              const leftMs = nextAt ? Math.max(0, nextAt - now) : 0;
              return (
                <div key={task.id} className={`sched-item ${exec ? 'running' : 'pending'}`}>
                  <div className="sched-item-top">
                    <strong className="sched-item-name" title={task.name}>{task.name}</strong>
                    {exec ? (
                      <span className="schedule-countdown">
                        <Loader2 size={11} className="spin" /> {exec.current_step_index + 1}/{exec.total_steps}
                      </span>
                    ) : nextAt ? (
                      <span className="schedule-countdown">剩余 {formatDuration(leftMs)}</span>
                    ) : (
                      <span className="muted-sm">已启用</span>
                    )}
                  </div>
                  <div className="sched-item-meta">
                    <span>{task.steps?.length || 0} 个步骤{nextAt ? ` · 预计 ${new Date(nextAt).toLocaleTimeString('zh-CN', { hour12: false })}` : ''}</span>
                  </div>
                  <div className="row gap-6 mt-6">
                    {exec ? (
                      <button className="btn tiny danger flex-1" onClick={() => onStopAutoTask?.(task.id)}>
                        <Square size={11} /> 停止队列
                      </button>
                    ) : (
                      <button className="btn tiny primary flex-1" onClick={() => onRunAutoTask?.(task.id)}>
                        <Play size={11} /> 立即运行
                      </button>
                    )}
                    {onOpenAutoTasks && (
                      <button className="btn tiny ghost" onClick={onOpenAutoTasks}>编辑</button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="row justify-between mt-12 mb-6">
          <div className="sched-section-label" style={{ margin: 0 }}>快捷单次倒计时 ({pending.length})</div>
          {pending.length > 0 && (
            <button className="btn tiny danger" onClick={onCancelAll} title="取消全部快捷倒计时">
              <Trash2 size={11} /> 全部取消
            </button>
          )}
        </div>

        {pending.length > 0 && (
          <div className="sched-list mb-8">
            {pending.map((s) => {
              const leftMs = Math.max(0, (s.run_at || 0) - now);
              const runAtStr = new Date(s.run_at || now).toLocaleTimeString('zh-CN', { hour12: false });
              return (
                <div key={s.id} className="sched-item pending">
                  <div className="sched-item-top">
                    <strong className="sched-item-name" title={s.flow_name}>{s.flow_name || s.flow_id}</strong>
                    <span className="schedule-countdown">剩余 {formatDuration(leftMs)}</span>
                  </div>
                  <div className="sched-item-meta">
                    <span>预计 <b>{runAtStr}</b> 自动启动</span>
                  </div>
                  {s.reason && <div className="sched-item-reason">{s.reason}</div>}
                  {s.waiting_for && <div className="sched-item-reason">{s.waiting_for}</div>}
                  {s.attempts > 0 && <div className="sched-item-reason">第 {s.attempts} 次重试 · 上次失败：{s.error}</div>}
                  {s.waiting_until && <div className="sched-item-reason">{s.error} · 最多再等 {formatDuration(Math.max(0, s.waiting_until - now))}</div>}
                  <div className="row gap-6 mt-6">
                    <button className="btn tiny primary flex-1" onClick={() => onRunNow?.(s.id)}>
                      <Play size={11} /> 立即执行
                    </button>
                    <button className="btn tiny danger flex-1" onClick={() => onCancel?.(s.id)}>
                      <X size={11} /> 取消
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="sched-create-box">
          <ConflictFields value={policy} onChange={patch => setPolicy(current => ({ ...current, ...patch }))}/>
          <Select
            value={pickedFlowId}
            onChange={(e) => setPickedFlowId(e.target.value)}
            options={mainFlows.map((f) => ({ value: f.id, label: f.name }))}
            placeholder="选择主任务流…"
          />
          <div className="row gap-6 mt-6">
            <input
              type="number"
              className="input flex-1"
              min={1}
              max={1440}
              value={delayMin}
              onChange={(e) => setDelayMin(e.target.value)}
              title="延迟分钟数"
            />
            <span className="muted-sm" style={{ whiteSpace: 'nowrap' }}>分钟后</span>
            <button className="btn small primary" disabled={creating || !pickedFlowId} onClick={handleCreate}>
              <Plus size={12} /> 预约
            </button>
          </div>
        </div>

        {history.length > 0 && (
          <>
            <div className="sched-section-label mt-12">最近单次记录 ({history.length})</div>
            <div className="sched-history">
              {history.map((h) => (
                <div key={h.id} className={`sched-hist-row ${h.status}`} title={h.error || ''}>
                  {h.status === 'triggered' ? <CheckCircle2 size={12} className="text-ok" />
                    : h.status === 'failed' ? <AlertCircle size={12} className="text-err" />
                      : <Ban size={12} className="muted-sm" />}
                  <span className="sched-hist-name">{h.flow_name || h.flow_id}</span>
                  <span className="sched-hist-status">
                    {h.status === 'triggered' ? '已触发' : h.status === 'failed' ? '失败' : h.status === 'skipped' ? '已跳过' : '已取消'}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
