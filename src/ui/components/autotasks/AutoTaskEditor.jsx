import React from 'react';
import { AttemptList } from './ExecutionPlan.jsx';
import { ConflictFields } from './ScheduleForecast.jsx';
import {
  Play, Square, Plus, Save, Trash2, Copy, Download, Upload,
  Clock, Power, ArrowLeft, ChevronDown, ChevronRight,
  CheckCircle2, XCircle, AlertTriangle, Loader2, Timer, Layers,
  Workflow, Search, ShieldAlert, FolderTree, CornerDownRight,
  Eye, EyeOff, RotateCcw,
} from 'lucide-react';
import { formatDuration } from '../../helpers.js';
import { Select } from '../common/Select.jsx';
import AutoTaskStepCard from './AutoTaskStepCard.jsx';
import {
  TASK_COLORS,
  WEEKDAY_LABELS,
  TRIGGER_OPTIONS,
  POST_ACTIONS,
  summarizeTrigger,
  summarizePostAction,
  toDatetimeLocalValue,
  statusBadgeMeta,
  sourceLabel,
} from './autoTaskHelpers.js';

export default function AutoTaskEditor({
  draft,
  editingId,
  dirty,
  saving,
  now,
  search,
  setSearch,
  treeItems,
  projects,
  projectMap,
  flowMap,
  taskMap,
  otherAutoTasks,
  activeExecutions,
  activeExecForSelected,
  serverState,
  serverHistory,
  expandedSteps,
  flowPickerOpen,
  setFlowPickerOpen,
  flowPickerSearch,
  setFlowPickerSearch,
  flowPickerProject,
  setFlowPickerProject,
  groupedPickerFlows,
  historyOpen,
  setHistoryOpen,
  dragIdx,
  setDragIdx,
  dragOverIdx,
  setDragOverIdx,
  flowDetailCache,
  flowLoadErrors,
  childOnline,
  childAutoConnect,
  childSessionStatus,
  inspectTaskExecPlan,
  formatExecModeMeta,
  patchDraft,
  openEditorFor,
  closeEditorToOverview,
  handleCreateTask,
  handleSave,
  handleImport,
  handleQuickToggleEnabled,
  handleRunTaskById,
  handleStopTaskById,
  handleDuplicateTask,
  handleExportTask,
  handleDeleteTask,
  addFlowStep,
  addSubAutoTaskStep,
  addDelayStep,
  updateStep,
  moveStep,
  reorderStep,
  duplicateStep,
  removeStep,
  toggleStepExpand,
  ensureFlowLoaded,
  handleResetCheckpoint = null,
  handlePlan,
  selectedServerTask = null,
  toggleCollapseParent = null,
  sharedWrites,
  onOpenRouteStudio = null,
  onOpenRunLogs,
  onToggleChildPreview,
}) {
  const draftPlan = inspectTaskExecPlan(draft);
  const draftModeMeta = formatExecModeMeta(draftPlan.effectiveMode, draft.execution_mode || 'local');
  const cpCfg = draft.checkpoint || { enabled: false, reset_hour: 4 };
  const serverCp = selectedServerTask?.cycle_progress || null;
  const completedTodaySet = new Set(serverCp?.completed_step_ids || []);

  return (
    <div className="at-layout">
      <aside className="at-sidebar compact">
        <div className="at-sidebar-head">
          <button type="button" className="btn small ghost" onClick={closeEditorToOverview}>
            <ArrowLeft size={13} /> 返回总览
          </button>
          <div className="row gap-4">
            <button type="button" className="btn small ghost" onClick={handleImport} title="导入 .meoauto.json">
              <Upload size={13} />
            </button>
            <button type="button" className="btn small primary" onClick={() => handleCreateTask()}>
              <Plus size={13} /> 新建
            </button>
          </div>
        </div>

        <div className="at-sidebar-filters">
          <div className="at-search-box">
            <Search size={13} className="muted-icon" />
            <input
              type="text"
              placeholder="快速切换自动任务…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="at-task-list">
          {treeItems.map(({ task, depth, childCount = 0, isCollapsed = false }) => {
            const isSelected = task.id === editingId;
            const exec = activeExecutions.find((e) => e.task_id === task.id);
            const nextAt = task.enabled ? task.state?.next_run_at : null;
            const leftMs = nextAt ? Math.max(0, nextAt - now) : 0;
            return (
              <div
                key={task.id}
                className={`at-task-item ${isSelected ? 'active' : ''} ${exec ? 'is-running' : ''}`}
                style={{ marginLeft: Math.min(depth, 3) * 14 }}
                onClick={() => openEditorFor(task.id)}
              >
                <div className="at-task-item-top">
                  <div className="row gap-6 min-w-0 flex-1">
                    {childCount > 0 && toggleCollapseParent ? (
                      <button
                        type="button"
                        className="at-collapse-btn sm"
                        onClick={(e) => toggleCollapseParent(task.id, e)}
                        title={isCollapsed ? `展开 ${childCount} 个子任务` : `折叠 ${childCount} 个子任务`}
                      >
                        {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                      </button>
                    ) : depth > 0 ? (
                      <CornerDownRight size={12} className="muted-icon" />
                    ) : null}
                    <span className="at-color-dot" style={{ background: task.color || '#6d4aff' }} />
                    <span className="at-task-name" title={task.name}>{task.name}</span>
                    <span className={`at-kind-tag ${task.kind}`}>{task.kind === 'sub' ? '子' : '主'}</span>
                  </div>
                  <label
                    className="at-switch"
                    title={task.enabled ? '定时已开启' : '定时未开启'}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(task.enabled)}
                      onChange={(e) => handleQuickToggleEnabled(task, e)}
                    />
                    <span className="at-switch-slider" />
                  </label>
                </div>
                <div className="at-task-item-meta">
                  <span className="at-meta-chip"><Clock size={10} /> {summarizeTrigger(task.trigger)}</span>
                  <span className="at-meta-chip">{task.steps?.length || 0} 步</span>
                  {exec ? (
                    <span className="at-meta-chip running">
                      <Loader2 size={10} className="spin" /> {exec.current_step_index + 1}/{exec.total_steps}
                    </span>
                  ) : nextAt ? (
                    <span className="at-meta-chip countdown">{formatDuration(leftMs)}</span>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </aside>

      {/* Right Detail Editor Studio */}
      <main className="at-studio">
        <div className="at-studio-inner">
          {/* Top Editor Header */}
          <header className="at-detail-header">
            <div className="at-detail-title-col">
              <div className="row gap-8">
                <button
                  type="button"
                  className="btn tiny ghost"
                  onClick={closeEditorToOverview}
                  title="收起编辑器并返回自动任务总览"
                >
                  <ArrowLeft size={13} /> 总览
                </button>
                <div className="at-color-picker" title="点击切换标签颜色">
                  <span
                    className="at-color-swatch"
                    style={{ background: draft.color || '#6d4aff' }}
                    onClick={() => {
                      const idx = TASK_COLORS.indexOf(draft.color || '#6d4aff');
                      patchDraft({ color: TASK_COLORS[(idx + 1) % TASK_COLORS.length] });
                    }}
                  />
                </div>
                <input
                  type="text"
                  className="at-title-input"
                  value={draft.name}
                  onChange={(e) => patchDraft({ name: e.target.value })}
                  placeholder="输入自动任务名称…"
                />
                {dirty && <span className="at-dirty-pill">未保存</span>}
              </div>
              <div className="at-detail-subrow">
                <input
                  type="text"
                  className="at-desc-input"
                  value={draft.description || ''}
                  onChange={(e) => patchDraft({ description: e.target.value })}
                  placeholder="添加一句用途说明（例如：每天定时依次跑完多个日常队列，完成后自动关机）…"
                />
              </div>
            </div>

            <div className="at-detail-actions">
              <div className="at-tier-row">
                <Select
                  className="tiny"
                  style={{ width: 136 }}
                  value={draft.project || ''}
                  onChange={(e) => patchDraft({ project: e.target.value })}
                  title="归属项目 / 游戏（便于自动任务总览分组筛选）"
                  options={[
                    { value: '', label: '项目：自动/通用' },
                    ...projects.filter((p) => p.id !== 'global').map((p) => ({ value: p.id, label: p.name, color: p.color })),
                  ]}
                />
                <Select
                  className="tiny"
                  style={{ width: 108 }}
                  value={draft.kind}
                  onChange={(e) => patchDraft({ kind: e.target.value })}
                  options={[
                    { value: 'main', label: '主自动任务' },
                    { value: 'sub', label: '子自动任务' },
                  ]}
                />
                <Select
                  className="tiny"
                  style={{ width: 150 }}
                  value={draft.parent_id || ''}
                  onChange={(e) => patchDraft({ parent_id: e.target.value })}
                  options={[
                    { value: '', label: '无附属父级' },
                    ...otherAutoTasks.map((t) => ({ value: t.id, label: `归属：${t.name}` })),
                  ]}
                />
                <Select
                  className="tiny"
                  style={{ width: 158 }}
                  value={draft.execution_mode || 'local'}
                  onChange={(e) => patchDraft({ execution_mode: e.target.value })}
                  title={draftPlan.invalidSteps.length > 0
                    ? `注意：以下步骤不支持子会话（可在下方步骤中单独设为本机运行以混合执行）：${draftPlan.invalidSteps.join('、')}`
                    : '默认运行环境（手动运行与定时触发共用；也可在下方为每个步骤单独指定本机或子会话以交叉混合运行）'}
                  options={[
                    { value: 'local', label: '默认：本机运行' },
                    { value: 'child_session', label: '默认：子会话运行' },
                    { value: 'follow_flow', label: '默认：按各流程配置' },
                  ]}
                />
                <Select
                  className="tiny"
                  style={{ width: 152 }}
                  value={draft.active_profile || ''}
                  onChange={(e) => patchDraft({ active_profile: e.target.value })}
                  title="切换本自动任务的命名配置预设（Profile），同队列复用不同步骤开关与参数组合"
                  options={[
                    { value: '', label: '预设：基础默认' },
                    ...(Array.isArray(draft.profiles) ? draft.profiles : []).map((p) => ({ value: p.id, label: `预设：${p.name}`, description: p.description || '' })),
                  ]}
                />
                <button
                  type="button"
                  className="btn tiny ghost"
                  title="将当前队列各步骤开关与参数另存为一个新的命名预设（Profile）"
                  onClick={() => {
                    const existing = Array.isArray(draft.profiles) ? draft.profiles : [];
                    const name = window.prompt('输入新配置预设名称（例如：方案 A / 极速模式）', `预设 ${existing.length + 1}`);
                    if (!name || !name.trim()) return;
                    const stepOverrides = {};
                    for (const s of (draft.steps || [])) {
                      if (!s?.id) continue;
                      stepOverrides[s.id] = {
                        enabled: s.enabled !== false,
                        execution_mode: s.execution_mode || 'inherit',
                        repeat_count: Number(s.repeat_count) || 1,
                        use_custom_options: s.use_custom_options !== false,
                        options: { ...(s.options || {}) },
                      };
                    }
                    const nextId = `prof_${Date.now().toString(36)}`;
                    const nextProf = {
                      id: nextId,
                      name: name.trim(),
                      description: '',
                      execution_mode: draft.execution_mode || 'local',
                      step_overrides: stepOverrides,
                    };
                    patchDraft({ profiles: [...existing, nextProf], active_profile: nextId });
                  }}
                >
                  <Plus size={11} /> 存预设
                </button>
                {draft.active_profile && (
                  <button
                    type="button"
                    className="icon-btn micro danger"
                    title="删除当前选中的配置预设"
                    onClick={() => {
                      const nextList = (draft.profiles || []).filter((p) => p.id !== draft.active_profile);
                      patchDraft({ profiles: nextList, active_profile: '' });
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                )}
              </div>

              <div className="row gap-6">
                <label className="at-enable-pill">
                  <input
                    type="checkbox"
                    checked={Boolean(draft.enabled)}
                    onChange={(e) => patchDraft({ enabled: e.target.checked })}
                  />
                  <span>{draft.enabled ? '定时已启用' : '定时未启用'}</span>
                </label>

                {activeExecForSelected ? (
                  <button type="button" className="btn small danger" onClick={(e) => handleStopTaskById(draft, e)}>
                    <Square size={13} /> 停止队列
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`btn small ${draftPlan.effectiveMode === 'child_session' ? 'accent' : 'primary'}`}
                    disabled={(draft.steps || []).length === 0}
                    onClick={(e) => handleRunTaskById(draft, e)}
                    title={(draft.steps || []).length === 0
                      ? '请先在下方队列中添加至少一个步骤'
                      : `按当前配置运行：${draftModeMeta.label}${draftPlan.usesChild && !childOnline && childAutoConnect ? '（未连接时自动连接子会话）' : ''}`}
                  >
                    <Play size={13} /> 运行（{draftModeMeta.short}）
                  </button>
                )}

                <button
                  type="button"
                  className={`btn small ${dirty ? 'accent' : ''}`}
                  disabled={saving}
                  onClick={() => handleSave()}
                >
                  <Save size={13} /> {saving ? '保存中…' : '保存'}
                </button>

                <button type="button" className="icon-btn" onClick={(e) => handleDuplicateTask(draft, e)} title="复制此自动任务">
                  <Copy size={14} />
                </button>
                <button type="button" className="icon-btn" onClick={(e) => handleExportTask(draft, e)} title={draft.table_batch ? '导出逐行结果' : '导出规范 .meoauto.json 文件'}>
                  <Download size={14} />
                </button>
                <button type="button" className="icon-btn danger" onClick={(e) => handleDeleteTask(draft, e)} title="删除此自动任务">
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          </header>

          {/* Live Running Progress Strip */}
          {activeExecForSelected && (
            <section className="at-live-banner">
              <div className="row justify-between mb-8">
                <div className="row gap-8">
                  <Loader2 size={16} className="spin" />
                  <strong>队列正在执行</strong>
                  <span className="muted-sm">
                    第 {activeExecForSelected.current_step_index + 1} / {activeExecForSelected.total_steps} 步：
                    {activeExecForSelected.current_step_label}
                  </span>
                </div>
                <div className="row gap-8">
                  <span className="muted-sm">已运行 {formatDuration(Math.max(0, now - activeExecForSelected.started_at))}</span>
                  {activeExecForSelected.current_run_id && onOpenRunLogs && (
                    <button
                      type="button"
                      className="btn tiny ghost"
                      onClick={() => onOpenRunLogs(activeExecForSelected.current_run_id)}
                    >
                      查看当前步骤日志
                    </button>
                  )}
                  {childOnline && onToggleChildPreview && (activeExecForSelected.execution_mode === 'child_session' || activeExecForSelected.execution_mode === 'mixed') && (
                    <button
                      type="button"
                      className={`btn tiny ${childSessionStatus?.previewVisible ? 'accent' : ''}`}
                      onClick={onToggleChildPreview}
                    >
                      {childSessionStatus?.previewVisible ? <EyeOff size={11} /> : <Eye size={11} />}
                      {childSessionStatus?.previewVisible ? '隐藏子会话预览' : '预览子会话'}
                    </button>
                  )}
                </div>
              </div>
              <div className="at-live-steps">
                {(activeExecForSelected.step_results || []).map((sr, i) => (
                  <div key={sr.step_id || i} className={`at-live-step ${sr.status}`}>
                    <span className="at-live-step-idx">#{i + 1}</span>
                    <span className="at-live-step-label">{sr.label}</span>
                    <span className="at-live-step-st">{statusBadgeMeta(sr.status).label}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Section 1: Trigger Schedule */}
          <section className="at-card">
            <div className="at-card-head">
              <div className="row gap-8">
                <span className="at-card-icon"><Clock size={15} /></span>
                <div>
                  <h3 className="at-card-title">1. 触发时机与计划</h3>
                  <div className="at-card-sub">控制此自动任务何时启动、延迟多久启动或按周期重复运行</div>
                </div>
              </div>
              <div className="at-next-preview">
                {draft.enabled && serverState.next_run_at && !dirty ? (
                  <>
                    <span className="at-preview-dot on" />
                    下次运行：<b>{new Date(serverState.next_run_at).toLocaleString('zh-CN', { hour12: false })}</b>
                    <span className="at-countdown-pill">剩余 {formatDuration(Math.max(0, serverState.next_run_at - now))}</span>
                  </>
                ) : draft.trigger?.type === 'manual' ? (
                  <span className="muted-sm">仅手动点击运行或被父级自动任务调用</span>
                ) : !draft.enabled ? (
                  <span className="muted-sm">定时开关未打开（打开右上角「定时已启用」并保存后生效）</span>
                ) : (
                  <span className="muted-sm">点击右上角「保存」以计算并应用最新触发计划</span>
                )}
              </div>
            </div>

            <div className="at-trigger-grid">
              {TRIGGER_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const active = draft.trigger?.type === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={`at-choice-tile ${active ? 'active' : ''}`}
                    onClick={() => patchDraft((prev) => ({
                      ...prev,
                      enabled: opt.id === 'manual' ? prev.enabled : true,
                      trigger: { ...prev.trigger, type: opt.id },
                    }))}
                  >
                    <div className="at-choice-top">
                      <Icon size={15} />
                      <span>{opt.label}</span>
                    </div>
                    <div className="at-choice-desc">{opt.desc}</div>
                  </button>
                );
              })}
            </div>

            {draft.trigger?.type !== 'manual' && <div className="at-trigger-params wrap">
              <ConflictFields value={draft} onChange={patchDraft}/>
              <span className="muted-sm">仅定时派发时生效。前台、子会话或目标被占用时按此策略处理，跳过或失败会结束本轮，不执行收尾。</span>
            </div>}
            {draft.trigger?.type === 'after_startup' && (
              <div className="at-trigger-params">
                <span className="at-param-label">妙妙助手启动后延迟</span>
                <input
                  type="number"
                  className="input at-num-input"
                  min={0.5}
                  max={1440}
                  step={1}
                  value={draft.trigger.delay_minutes ?? 10}
                  onChange={(e) => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, delay_minutes: Number(e.target.value) } }))}
                />
                <span className="at-param-unit">分钟后自动运行</span>
                <div className="at-quick-chips">
                  {[1, 5, 10, 30, 60].map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="at-chip-btn"
                      onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, delay_minutes: m } }))}
                    >
                      {m >= 60 ? `${m / 60}小时` : `${m}分`}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {draft.trigger?.type === 'delay_once' && (
              <div className="at-trigger-params">
                <span className="at-param-label">从保存启用起延迟</span>
                <input
                  type="number"
                  className="input at-num-input"
                  min={1}
                  max={43200}
                  step={1}
                  value={draft.trigger.delay_minutes ?? 30}
                  onChange={(e) => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, delay_minutes: Number(e.target.value) } }))}
                />
                <span className="at-param-unit">分钟后运行 1 次（完成后自动关闭定时）</span>
                <div className="at-quick-chips">
                  {[10, 30, 60, 120, 240].map((m) => (
                    <button
                      key={m}
                      type="button"
                      className="at-chip-btn"
                      onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, delay_minutes: m } }))}
                    >
                      {m >= 60 ? `${m / 60}小时` : `${m}分`}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {draft.trigger?.type === 'interval' && (
              <div className="at-trigger-params wrap">
                <div className="row gap-8">
                  <span className="at-param-label">每隔</span>
                  <input
                    type="number"
                    className="input at-num-input"
                    min={1}
                    max={43200}
                    value={draft.trigger.interval_minutes ?? 60}
                    onChange={(e) => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, interval_minutes: Number(e.target.value) } }))}
                  />
                  <span className="at-param-unit">分钟运行一次</span>
                  <div className="at-quick-chips">
                    {[15, 30, 60, 120, 240, 480].map((m) => (
                      <button
                        key={m}
                        type="button"
                        className="at-chip-btn"
                        onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, interval_minutes: m } }))}
                      >
                        {m >= 60 ? `${m / 60}小时` : `${m}分`}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="row gap-8">
                  <span className="at-param-label">总运行次数</span>
                  <div className="at-seg">
                    <button
                      type="button"
                      className={`at-seg-btn ${Number(draft.trigger.max_runs || 0) === 0 ? 'active' : ''}`}
                      onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, max_runs: 0 } }))}
                    >
                      无限循环
                    </button>
                    <button
                      type="button"
                      className={`at-seg-btn ${Number(draft.trigger.max_runs || 0) === 1 ? 'active' : ''}`}
                      onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, max_runs: 1 } }))}
                    >
                      仅 1 次
                    </button>
                    <button
                      type="button"
                      className={`at-seg-btn ${Number(draft.trigger.max_runs || 0) > 1 ? 'active' : ''}`}
                      onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, max_runs: Math.max(2, Number(p.trigger.max_runs) || 3) } }))}
                    >
                      指定 N 次
                    </button>
                  </div>
                  {Number(draft.trigger.max_runs || 0) > 0 && (
                    <>
                      <input
                        type="number"
                        className="input at-num-input"
                        min={1}
                        max={999}
                        value={draft.trigger.max_runs}
                        onChange={(e) => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, max_runs: Math.max(1, Number(e.target.value) || 1) } }))}
                      />
                      <span className="muted-sm">次（已执行 {serverState.run_count || 0} 次）</span>
                    </>
                  )}
                </div>
              </div>
            )}

            {draft.trigger?.type === 'daily' && (
              <div className="at-trigger-params wrap">
                <div className="row gap-8">
                  <span className="at-param-label">每日触发时刻</span>
                  <input
                    type="time"
                    className="input at-time-input"
                    value={draft.trigger.time || '08:00'}
                    onChange={(e) => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, time: e.target.value } }))}
                  />
                </div>
                <div className="row gap-8">
                  <span className="at-param-label">生效星期</span>
                  <div className="at-weekday-row">
                    {WEEKDAY_LABELS.map((d) => {
                      const days = Array.isArray(draft.trigger.weekdays) ? draft.trigger.weekdays : [0, 1, 2, 3, 4, 5, 6];
                      const on = days.includes(d.val);
                      return (
                        <button
                          key={d.val}
                          type="button"
                          className={`at-day-btn ${on ? 'active' : ''}`}
                          onClick={() => {
                            const next = on ? days.filter((x) => x !== d.val) : [...days, d.val];
                            if (!next.length) return;
                            patchDraft((p) => ({ ...p, trigger: { ...p.trigger, weekdays: next } }));
                          }}
                        >
                          {d.short}
                        </button>
                      );
                    })}
                  </div>
                  <div className="at-quick-chips">
                    <button type="button" className="at-chip-btn" onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, weekdays: [0, 1, 2, 3, 4, 5, 6] } }))}>每天</button>
                    <button type="button" className="at-chip-btn" onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, weekdays: [1, 2, 3, 4, 5] } }))}>工作日</button>
                    <button type="button" className="at-chip-btn" onClick={() => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, weekdays: [0, 6] } }))}>周末</button>
                  </div>
                </div>
                <div className="row gap-6">
                  <span className="at-param-label">次数上限</span>
                  <input
                    type="number"
                    className="input at-num-input"
                    min={0}
                    max={999}
                    value={draft.trigger.max_runs ?? 0}
                    onChange={(e) => patchDraft((p) => ({ ...p, trigger: { ...p.trigger, max_runs: Math.max(0, Number(e.target.value) || 0) } }))}
                  />
                  <span className="muted-sm">0 表示每天长期循环，&gt;0 则累计跑满后自动停用</span>
                </div>
              </div>
            )}

            {draft.trigger?.type === 'once_at' && (
              <div className="at-trigger-params">
                <span className="at-param-label">指定执行时间</span>
                <input
                  type="datetime-local"
                  className="input"
                  style={{ width: 220 }}
                  value={toDatetimeLocalValue(draft.trigger.run_at_iso)}
                  onChange={(e) => {
                    const v = e.target.value;
                    const iso = v ? new Date(v).toISOString() : '';
                    patchDraft((p) => ({ ...p, trigger: { ...p.trigger, run_at_iso: iso } }));
                  }}
                />
                <span className="muted-sm">到达该时刻自动运行一次</span>
              </div>
            )}
          </section>

          {/* Section 2: Ordered Queue */}
          <section className="at-card">
            <div className="at-card-head">
              <div className="row gap-8">
                <span className="at-card-icon"><Layers size={15} /></span>
                <div>
                  <h3 className="at-card-title">2. 任务流运行队列 ({(draft.steps || []).length})</h3>
                  <div className="at-card-sub">{draft.table_batch ? '已绑定本地表格。输入修正请重新导入，分享请单独选择基础流程。' : '按从上到下的顺序依次执行。展开步骤可独立覆盖运行策略。'}</div>
                </div>
              </div>
              <div className="row gap-6">
                <button type="button" className="btn small" onClick={e => handlePlan(draft, e)}>执行清单</button>
                {!draft.table_batch && <>
                <button type="button" className="btn small primary" onClick={() => setFlowPickerOpen((v) => !v)}>
                  <Plus size={13} /> 添加任务流
                </button>
                <button type="button" className="btn small" onClick={addSubAutoTaskStep}>
                  <FolderTree size={13} /> 调用自动任务
                </button>
                <button type="button" className="btn small ghost" onClick={addDelayStep}>
                  <Timer size={13} /> 添加等待
                </button>
                </>}
              </div>
            </div>

            {/* Daily Cycle Checkpoint & Resume Bar */}
            <div className={`at-checkpoint-bar ${cpCfg.enabled ? 'is-on' : ''}`}>
              <div className="row gap-8 flex-wrap">
                <label className="meo-switch sm">
                  <input
                    type="checkbox"
                    checked={Boolean(cpCfg.enabled)}
                    onChange={(e) => patchDraft((prev) => ({
                      ...prev,
                      checkpoint: {
                        enabled: e.target.checked,
                        reset_hour: prev.checkpoint?.reset_hour ?? 4,
                      },
                    }))}
                  />
                  <span className="meo-switch-track" />
                </label>
                <span className="at-checkpoint-title">每日周期断点续跑</span>
                <span className="muted-sm">
                  {cpCfg.enabled
                    ? '本周期已成功步骤自动记录，中断后再次运行自动跳过已完成步骤'
                    : '开启后支持每日断点续跑，避免重复执行已完成的日常项'}
                </span>
              </div>
              {cpCfg.enabled && (
                <div className="row gap-8 flex-wrap">
                  <label className="at-inline-field" title="每日几点刷新为新周期（默认 04:00，对应常见游戏日常刷新点）">
                    <span>日切时间</span>
                    <Select
                      className="tiny"
                      style={{ width: 84 }}
                      value={String(cpCfg.reset_hour ?? 4)}
                      onChange={(e) => patchDraft((prev) => ({
                        ...prev,
                        checkpoint: {
                          enabled: true,
                          reset_hour: Number(e.target.value),
                        },
                      }))}
                      options={Array.from({ length: 24 }, (_, h) => ({
                        value: String(h),
                        label: `${String(h).padStart(2, '0')}:00`,
                      }))}
                    />
                  </label>
                  {serverCp && (
                    <span className={`at-meta-chip ${serverCp.completed_count >= serverCp.total_count && serverCp.total_count > 0 ? 'status-success' : 'countdown'}`}>
                      <CheckCircle2 size={11} /> 周期 {serverCp.cycle_key} · 已完成 {serverCp.completed_count} / {serverCp.total_count} 步
                    </span>
                  )}
                  {serverCp && serverCp.completed_count > 0 && handleResetCheckpoint && (
                    <button
                      type="button"
                      className="btn tiny ghost"
                      disabled={Boolean(activeExecForSelected)}
                      onClick={(e) => handleResetCheckpoint(draft.id, e)}
                    >
                      <RotateCcw size={11} /> 重置今日进度
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Inline Grouped Flow Picker */}
            {flowPickerOpen && (
              <div className="at-flow-picker">
                <div className="at-flow-picker-bar">
                  <div className="at-search-box flex-1">
                    <Search size={13} className="muted-icon" />
                    <input
                      type="text"
                      autoFocus
                      placeholder="搜索要加入队列的任务流名称…"
                      value={flowPickerSearch}
                      onChange={(e) => setFlowPickerSearch(e.target.value)}
                    />
                  </div>
                  <Select
                    className="tiny"
                    style={{ width: 160 }}
                    value={flowPickerProject}
                    onChange={(e) => setFlowPickerProject(e.target.value)}
                    options={[
                      { value: 'all', label: '全部项目' },
                      ...projects.map((p) => ({ value: p.id, label: p.name, color: p.color })),
                    ]}
                  />
                  <button type="button" className="btn tiny ghost" onClick={() => setFlowPickerOpen(false)}>收起</button>
                </div>
                <div className="at-flow-picker-groups">
                  {groupedPickerFlows.length === 0 ? (
                    <div className="muted-sm p-8">没有匹配的任务流</div>
                  ) : (
                    groupedPickerFlows.map(({ project, items }) => (
                      <div key={project.id} className="at-picker-group">
                        <div className="at-picker-group-head">
                          <span className="at-color-dot" style={{ background: project.color || '#6d4aff' }} />
                          <span>{project.name}</span>
                          <span className="muted-sm">({items.length})</span>
                        </div>
                        <div className="at-picker-grid">
                          {items.map((f) => (
                            <button
                              key={f.id}
                              type="button"
                              className="at-picker-flow-btn"
                              onClick={() => addFlowStep(f)}
                            >
                              <Workflow size={13} />
                              <span className="at-picker-flow-name">{f.name}</span>
                              <span className={`at-kind-tag ${f.kind === 'main' ? 'main' : 'sub'}`}>
                                {f.kind === 'main' ? '主' : '子'}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {draft.table_batch ? (
              <div className="at-plan-row">
                <strong>{draft.steps[0]?.flow_name} · 标识列 {draft.table_batch.key_column}</strong>
                <span>{Object.entries(draft.table_batch.mapping).map(([k,v]) => v + ' → ' + k).join('、')}</span>
                <span>每行派发一次，重复运行前需要核实记录。执行清单可查看每行输入、产物与恢复选项。</span>
              </div>
            ) : (draft.steps || []).length === 0 ? (
              <div className="at-queue-empty">
                <Layers size={28} className="muted-icon" />
                <div className="at-queue-empty-title">运行队列为空</div>
                <div className="muted-sm">点击上方「+ 添加任务流」将常用任务流按顺序编排进来。</div>
              </div>
            ) : (
              <div className="at-step-list">
                {(draft.steps || []).map((step, idx) => {
                  const flowMeta = step.type === 'flow' ? flowMap.get(step.flow_id) : null;
                  const projMeta = step.type === 'flow' ? projectMap.get(flowMeta?.project || step.project || 'global') : null;
                  const subTaskMeta = step.type === 'auto_task' ? taskMap.get(step.auto_task_id) : null;
                  const fullFlow = step.type === 'flow' ? flowDetailCache[step.flow_id] : null;
                  const loadErr = step.type === 'flow' ? flowLoadErrors[step.flow_id] : '';
                  const isOpen = Boolean(expandedSteps[step.id]);
                  const liveStep = activeExecForSelected?.step_results?.[idx];
                  const isOver = dragOverIdx === idx && dragIdx !== null && dragIdx !== idx;
                  return (
                    <AutoTaskStepCard
                      key={step.id}
                      step={step}
                      idx={idx}
                      totalSteps={draft.steps.length}
                      draftPlan={draftPlan}
                      flowMeta={flowMeta}
                      projMeta={projMeta}
                      subTaskMeta={subTaskMeta}
                      fullFlow={fullFlow}
                      loadErr={loadErr}
                      isOpen={isOpen}
                      liveStep={liveStep}
                      isCompletedToday={Boolean(cpCfg.enabled && completedTodaySet.has(step.id))}
                      isOver={isOver}
                      dragIdx={dragIdx}
                      otherAutoTasks={otherAutoTasks}
                      taskMap={taskMap}
                      setDragIdx={setDragIdx}
                      setDragOverIdx={setDragOverIdx}
                      reorderStep={reorderStep}
                      updateStep={updateStep}
                      toggleStepExpand={toggleStepExpand}
                      moveStep={moveStep}
                      duplicateStep={duplicateStep}
                      removeStep={removeStep}
                      ensureFlowLoaded={ensureFlowLoaded}
                      sharedWrites={sharedWrites}
                      onOpenRouteStudio={onOpenRouteStudio}
                    />
                  );
                })}
              </div>
            )}
          </section>

          {/* Section 3: Post-Completion Action */}
          <section className="at-card">
            <div className="at-card-head">
              <div className="row gap-8">
                <span className="at-card-icon"><Power size={15} /></span>
                <div>
                  <h3 className="at-card-title">3. 运行结束后动作</h3>
                  <div className="at-card-sub">队列全部步骤执行完成后自动执行的收尾动作（如通知、锁屏、睡眠、关机或衔接下一个自动任务）</div>
                </div>
              </div>
              <span className="at-meta-chip">{summarizePostAction(draft.post_action, taskMap)}</span>
            </div>

            <div className="at-post-grid">
              {POST_ACTIONS.map((act) => {
                const Icon = act.icon;
                const active = (draft.post_action?.type || 'none') === act.id;
                return (
                  <button
                    key={act.id}
                    type="button"
                    className={`at-choice-tile ${active ? 'active' : ''} ${act.danger ? 'danger-tile' : ''}`}
                    onClick={() => patchDraft((p) => ({
                      ...p,
                      post_action: { ...p.post_action, type: act.id },
                    }))}
                  >
                    <div className="at-choice-top">
                      <Icon size={15} />
                      <span>{act.label}</span>
                    </div>
                    <div className="at-choice-desc">{act.desc}</div>
                  </button>
                );
              })}
            </div>

            {(draft.post_action?.type || 'none') !== 'none' && (
              <div className="at-trigger-params wrap">
                {draft.post_action.type === 'shutdown' && (
                  <div className="row gap-8">
                    <span className="at-param-label">关机前倒计时</span>
                    <input
                      type="number"
                      className="input at-num-input"
                      min={10}
                      max={600}
                      value={draft.post_action.countdown_sec ?? 60}
                      onChange={(e) => patchDraft((p) => ({ ...p, post_action: { ...p.post_action, countdown_sec: Math.max(10, Number(e.target.value) || 60) } }))}
                    />
                    <span className="at-param-unit">秒（倒计时期间可随时一键取消）</span>
                    <div className="at-quick-chips">
                      {[30, 60, 180, 300].map((s) => (
                        <button key={s} type="button" className="at-chip-btn" onClick={() => patchDraft((p) => ({ ...p, post_action: { ...p.post_action, countdown_sec: s } }))}>{s}秒</button>
                      ))}
                    </div>
                  </div>
                )}

                {draft.post_action.type === 'notify' && (
                  <div className="row gap-8 flex-1">
                    <span className="at-param-label">通知内容</span>
                    <input
                      type="text"
                      className="input flex-1"
                      placeholder="留空则自动汇总完成状态、成功步数与耗时…"
                      value={draft.post_action.notify_message || ''}
                      onChange={(e) => patchDraft((p) => ({ ...p, post_action: { ...p.post_action, notify_message: e.target.value } }))}
                    />
                  </div>
                )}

                {draft.post_action.type === 'run_auto_task' && (
                  <div className="row gap-8">
                    <span className="at-param-label">衔接目标自动任务</span>
                    <Select
                      style={{ minWidth: 220 }}
                      value={draft.post_action.next_auto_task_id || ''}
                      onChange={(e) => patchDraft((p) => ({ ...p, post_action: { ...p.post_action, next_auto_task_id: e.target.value } }))}
                      options={otherAutoTasks.map((t) => ({ value: t.id, label: t.name }))}
                      placeholder="选择完成后紧接着运行的自动任务…"
                    />
                  </div>
                )}

                <label className="row gap-6" style={{ cursor: 'pointer', marginLeft: 'auto' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(draft.post_action.only_on_success)}
                    onChange={(e) => patchDraft((p) => ({ ...p, post_action: { ...p.post_action, only_on_success: e.target.checked } }))}
                  />
                  <span className="text-sm">仅在全部步骤均成功时才执行此动作</span>
                </label>
              </div>
            )}
          </section>

          {/* Section 4: Recent Execution History */}
          <section className="at-card">
            <div className="at-card-head clickable" onClick={() => setHistoryOpen((v) => !v)}>
              <div className="row gap-8">
                <span className="at-card-icon"><ShieldAlert size={15} /></span>
                <div>
                  <h3 className="at-card-title">4. 最近执行记录 ({serverHistory.length})</h3>
                  <div className="at-card-sub">
                    {serverHistory[0]
                      ? `最近一次：${new Date(serverHistory[0].started_at).toLocaleString('zh-CN', { hour12: false })} · ${statusBadgeMeta(serverHistory[0].status).label}`
                      : '暂无历史执行记录'}
                  </div>
                </div>
              </div>
              <button type="button" className="btn tiny ghost">
                {historyOpen ? '收起' : '展开详情'} {historyOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
            </div>

            {historyOpen && (
              serverHistory.length === 0 ? (
                <div className="muted-sm p-8">该自动任务尚未运行过。</div>
              ) : (
                <div className="at-history-list">
                  {serverHistory.slice(0, 15).map((h) => {
                    const st = statusBadgeMeta(h.status);
                    return (
                      <div key={h.exec_id} className="at-history-row">
                        <span className={`at-meta-chip status-${st.cls}`}>
                          {h.status === 'success' ? <CheckCircle2 size={11} />
                            : h.status === 'error' ? <XCircle size={11} />
                              : <AlertTriangle size={11} />}
                          {st.label}
                        </span>
                        <span className="at-hist-time">{new Date(h.started_at).toLocaleString('zh-CN', { hour12: false })}</span>
                        <span className="at-meta-chip">{sourceLabel(h.trigger_source)}</span>
                        <span className="at-hist-stat">
                          成功 {h.succeeded_steps}/{h.total_steps} 步 · 耗时 {formatDuration(h.duration_ms || 0)}
                        </span>
                        {h.dry_run && <span className="at-meta-chip">试运行{h.post_action_preview ? ` · 预演收尾 ${h.post_action_preview.type}` : ''}</span>}
                        {!h.dry_run && h.post_action_executed && (
                          <span className="at-meta-chip">收尾：{h.post_action_executed}</span>
                        )}
                        {h.error && <span className="at-hist-err" title={h.error}>{h.error}</span>}
                        {h.resume_of && <span className="at-meta-chip">补跑 · 已省略收尾</span>}
                        {h.steps?.some(s => s.attempts?.length) && <details className="at-attempts">
                          <summary>逐次结果与运行报告 · {h.cycle_key}</summary>
                          {h.steps.map((s, index) => s.attempts?.length ? (
                            <div key={s.step_id || index}>
                              <strong>{index + 1}. {s.label || s.flow_id || s.auto_task_id || '等待'}</strong>
                              <AttemptList attempts={s.attempts} onLogs={s.type === 'flow' ? onOpenRunLogs : null} />
                            </div>
                          ) : null)}
                        </details>}
                      </div>
                    );
                  })}
                </div>
              )
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
