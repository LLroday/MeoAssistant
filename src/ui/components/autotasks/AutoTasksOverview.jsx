import React from 'react';
import ScheduleForecast from './ScheduleForecast.jsx';
import {
  Play, Square, Plus, Trash2, Copy, Download, Upload,
  Clock, Power, AlertTriangle, Loader2, Sparkles, Layers,
  Search, ShieldAlert, CornerDownRight, Pencil, Activity,
  CalendarClock, X, MonitorCog, Eye, EyeOff, RotateCcw, CheckCircle2,
  ChevronDown, ChevronRight, Sliders,
} from 'lucide-react';
import { formatDuration } from '../../helpers.js';
import { Select } from '../common/Select.jsx';
import {
  STARTER_TEMPLATES,
  summarizeTrigger,
  summarizePostAction,
  statusBadgeMeta,
} from './autoTaskHelpers.js';

export default function AutoTasksOverview({
  tasks,
  treeItems,
  taskMap,
  activeExecutions,
  armedAutoTasks,
  pendingOneShotSchedules,
  recentGlobalRuns,
  enabledCount,
  totalActivatedCount,
  now,
  search,
  setSearch,
  filterKind,
  setFilterKind,
  filterProject = 'all',
  setFilterProject = null,
  projects = [],
  projectMap = new Map(),
  handleResetCheckpoint = null,
  handlePlan,
  onOpenTable,
  toggleCollapseParent = null,
  onOpenQuickConfig = null,
  childOnline,
  childAutoConnect,
  childSessionStatus,
  inspectTaskExecPlan,
  formatExecModeMeta,
  openEditorFor,
  handleCreateTask,
  handleImport,
  handleQuickChangeExecMode,
  handleQuickToggleEnabled,
  handleRunTaskById,
  handleStopTaskById,
  handleDuplicateTask,
  handleExportTask,
  handleDeleteTask,
  onOpenRunLogs,
  onToggleChildPreview,
  onRunScheduleNow,
  onCancelSchedule,
  onCancelAllSchedules,
  onSendToReview = null,
}) {
  return (
    <div className="at-overview">
      <header className="at-overview-header">
        <div className="row gap-12">
          <div className="at-hero-icon"><CalendarClock size={22} /></div>
          <div>
            <h1 className="at-overview-title">自动任务中心</h1>
            <div className="at-overview-sub">
              跨项目任务流队列编排、定时周期调度与收尾动作管理
            </div>
          </div>
          <div className="at-kpi-strip">
            <span className="at-kpi-pill">全部任务 <b>{tasks.length}</b></span>
            <span className="at-kpi-pill accent">已激活定时 <b>{enabledCount + pendingOneShotSchedules.length}</b></span>
            {activeExecutions.length > 0 && (
              <span className="at-kpi-pill running">
                <Loader2 size={11} className="spin" /> 运行中 <b>{activeExecutions.length}</b>
              </span>
            )}
          </div>
        </div>

        <div className="row gap-8 flex-wrap">
          <ScheduleForecast edit={openEditorFor}/>
          <button type="button" className="btn small" onClick={onOpenTable}>表格队列</button>
          <button type="button" className="btn small" onClick={handleImport} title="支持导入完整分享包 (.meobundle.json) 或轻量队列 (.meoauto.json)">
            <Upload size={13} /> 导入分享包 / 任务
          </button>
          <button type="button" className="btn small primary" onClick={() => handleCreateTask()}>
            <Plus size={14} /> 新建自动任务
          </button>
        </div>
      </header>

      <div className="at-overview-grid">
        {/* Left Main Panel: All Auto Tasks */}
        <section className="at-ov-panel">
          <div className="at-ov-panel-head">
            <div className="row gap-8">
              <Layers size={15} className="muted-icon" />
              <h2 className="at-ov-panel-title">自动任务列表 ({tasks.length})</h2>
            </div>
            <div className="row gap-8 flex-wrap">
              <div className="at-search-box" style={{ width: 175 }}>
                <Search size={13} className="muted-icon" />
                <input
                  type="text"
                  placeholder="搜索自动任务…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              {setFilterProject && projects.length > 0 && (
                <div style={{ width: 146 }}>
                  <Select
                    className="tiny"
                    value={filterProject}
                    onChange={(e) => setFilterProject(e.target.value)}
                    options={[
                      { value: 'all', label: '全部项目' },
                      ...projects.filter((p) => p.id !== 'global').map((p) => ({ value: p.id, label: p.name, color: p.color })),
                      { value: 'global', label: '通用 / 跨项目' },
                    ]}
                  />
                </div>
              )}
              <div className="at-filter-pills" style={{ width: 210 }}>
                {[
                  { id: 'all', label: '全部' },
                  { id: 'main', label: '主任务' },
                  { id: 'sub', label: '子任务' },
                  { id: 'enabled', label: '已定时' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    className={`at-pill-btn ${filterKind === tab.id ? 'active' : ''}`}
                    onClick={() => setFilterKind(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="at-ov-panel-body">
            {tasks.length === 0 ? (
              <div className="at-ov-empty-templates">
                <div className="at-welcome-badge"><Sparkles size={13} /> 快速开始</div>
                <h3 className="at-ov-empty-title">还没有自动任务，选一个模板立即编排</h3>
                <p className="muted-sm" style={{ marginBottom: 18 }}>
                  把多个项目/游戏的任务流排成一条顺序队列，独立定制每个流程的配置项，设定触发时机和关机/通知等收尾动作。
                </p>
                <div className="at-starter-grid">
                  {STARTER_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.title}
                      type="button"
                      className="at-starter-card"
                      onClick={() => handleCreateTask(tpl.payload)}
                    >
                      <span className="at-starter-dot" style={{ background: tpl.color }} />
                      <div className="at-starter-title">{tpl.title}</div>
                      <div className="at-starter-desc">{tpl.desc}</div>
                      <span className="at-starter-cta"><Plus size={13} /> 使用此模板创建</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : treeItems.length === 0 ? (
              <div className="at-list-empty">
                <Search size={24} className="muted-icon" />
                <div className="at-list-empty-title">没有匹配的自动任务</div>
              </div>
            ) : (
              <div className="at-ov-task-list">
                {treeItems.map(({ task, depth, childCount = 0, isCollapsed = false }) => {
                  const exec = activeExecutions.find((e) => e.task_id === task.id);
                  const nextAt = task.enabled ? task.state?.next_run_at : null;
                  const leftMs = nextAt ? Math.max(0, nextAt - now) : 0;
                  const stepCount = task.steps?.length || 0;
                  const plan = inspectTaskExecPlan(task);
                  const modeMeta = formatExecModeMeta(plan.effectiveMode, task.execution_mode || 'local');
                  const taskProj = task.project ? projectMap.get(task.project) : null;
                  const cp = task.cycle_progress;
                  return (
                    <div
                      key={task.id}
                      className={`at-ov-task-card ${exec ? 'is-running' : ''} ${task.enabled ? 'is-enabled' : ''} ${depth > 0 ? 'is-child' : ''}`}
                      style={{ marginLeft: Math.min(depth, 3) * 20 }}
                    >
                      {/* Row 1: Title + collapse chevron + primary quick actions */}
                      <div className="at-ov-card-top">
                        <div className="at-ov-card-title-group">
                          {childCount > 0 && toggleCollapseParent ? (
                            <button
                              type="button"
                              className="at-collapse-btn"
                              onClick={(e) => toggleCollapseParent(task.id, e)}
                              title={isCollapsed ? `展开 ${childCount} 个子任务` : `折叠 ${childCount} 个子任务`}
                            >
                              {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                            </button>
                          ) : depth > 0 ? (
                            <CornerDownRight size={13} className="muted-icon flex-shrink-0" />
                          ) : null}
                          <span className="at-color-dot lg" style={{ background: task.color || '#6d4aff' }} />
                          <strong className="at-ov-card-name" title={task.name}>{task.name}</strong>
                          <span className={`at-kind-tag ${task.kind}`}>{task.kind === 'sub' ? '子任务' : '主任务'}</span>
                          {childCount > 0 && toggleCollapseParent && (
                            <button
                              type="button"
                              className="at-child-count-btn"
                              onClick={(e) => toggleCollapseParent(task.id, e)}
                              title={isCollapsed ? '点击展开全部子任务' : '点击折叠子任务'}
                            >
                              {childCount} 子任务
                            </button>
                          )}
                          {taskProj && depth === 0 && (
                            <span className="at-proj-chip">
                              <span className="at-color-dot" style={{ background: taskProj.color || '#6d4aff' }} />
                              {taskProj.name}
                            </span>
                          )}
                          {exec && (
                            <span className="at-meta-chip running">
                              <Loader2 size={11} className="spin" /> {exec.current_step_index + 1}/{exec.total_steps}
                            </span>
                          )}
                        </div>

                        <div className="at-ov-card-actions">
                          <label
                            className="at-switch"
                            title={task.enabled ? `定时已激活（触发时将按「${modeMeta.label}」执行，点击暂停）` : '定时未启用（点击激活）'}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="checkbox"
                              checked={Boolean(task.enabled)}
                              onChange={(e) => handleQuickToggleEnabled(task, e)}
                            />
                            <span className="at-switch-slider" />
                          </label>

                          <button type="button" className="btn tiny" onClick={e => handlePlan(task, e)} title="只读预演已保存的队列，核实逐次结果并补跑">
                            {task.state?.execution_progress?.incomplete && !exec ? '核实补跑' : '执行清单'}
                          </button>
                          {onOpenQuickConfig && !task.table_batch && stepCount > 0 && (
                            <button
                              type="button"
                              className="btn tiny"
                              onClick={(e) => onOpenQuickConfig(task.id, e)}
                              title="一键快捷修改本任务关联的副本/BOSS/路线/生产等运行策略（实时自动保存，无需进入编辑器）"
                            >
                              <Sliders size={11} /> 策略
                            </button>
                          )}

                          {exec ? (
                            <button type="button" className="btn tiny danger" onClick={(e) => handleStopTaskById(task, e)}>
                              <Square size={11} /> 停止
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={`btn tiny ${plan.effectiveMode === 'child_session' ? 'accent' : 'primary'}`}
                              disabled={stepCount === 0}
                              title={stepCount === 0
                                ? '队列为空，请先点击编辑添加步骤'
                                : `按当前配置立即运行：${modeMeta.label}${plan.usesChild && !childOnline && childAutoConnect ? '（未连接时自动连接子会话）' : ''}`}
                              onClick={(e) => handleRunTaskById(task, e)}
                            >
                              <Play size={11} /> 运行
                            </button>
                          )}

                          <button type="button" className="btn tiny ghost" onClick={() => openEditorFor(task.id)} title="编辑定时规则、步骤顺序与收尾动作">
                            <Pencil size={11} /> 编辑
                          </button>

                          <button type="button" className="icon-btn tiny" onClick={(e) => handleDuplicateTask(task, e)} title="复制">
                            <Copy size={12} />
                          </button>
                          <button type="button" className="icon-btn tiny" onClick={(e) => handleExportTask(task, e)} title={task.table_batch ? '导出逐行结果，分享请单独选择基础流程' : '打包分享完整资源包 (.meobundle.json)'}>
                            <Download size={12} />
                          </button>
                          <button type="button" className="icon-btn tiny danger" onClick={(e) => handleDeleteTask(task, e)} title="删除">
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>

                      {task.table_batch && <div className="at-ov-card-desc">本地表格 · {stepCount} 行 · 从执行清单导出结果。分享请单独选择基础流程。</div>}
                      {task.description && <div className="at-ov-card-desc">{task.description}</div>}

                      {/* Row 2: Compact metadata & execution environment selector */}
                      <div className="at-ov-card-bottom">
                        <div className="at-task-item-meta">
                          <span className="at-meta-chip"><Clock size={11} /> {summarizeTrigger(task.trigger)}</span>
                          <span className="at-meta-chip"><Layers size={11} /> {stepCount} 步</span>
                          {cp?.enabled && (
                            <span
                              className={`at-meta-chip ${cp.completed_count >= cp.total_count && cp.total_count > 0 ? 'status-success' : 'countdown'}`}
                              title={`每日 ${String(cp.reset_hour ?? 4).padStart(2, '0')}:00 自动刷新周期，中断后重跑自动跳过今日已完成步骤`}
                            >
                              <CheckCircle2 size={10} /> 今日 {cp.completed_count}/{cp.total_count} 步
                              {cp.completed_count > 0 && handleResetCheckpoint && !exec && (
                                <button
                                  type="button"
                                  className="at-inline-reset-btn"
                                  onClick={(e) => handleResetCheckpoint(task.id, e)}
                                  title="重置今日周期进度，下次从第 1 步重新执行"
                                >
                                  <RotateCcw size={10} />
                                </button>
                              )}
                            </span>
                          )}
                          {(task.post_action?.type || 'none') !== 'none' && (
                            <span className="at-meta-chip"><Power size={11} /> {summarizePostAction(task.post_action, taskMap)}</span>
                          )}
                          {nextAt && !exec && (
                            <span className="at-meta-chip countdown">剩余 {formatDuration(leftMs)}</span>
                          )}
                          {!exec && task.state?.last_status && (
                            <span className={`at-meta-chip status-${statusBadgeMeta(task.state.last_status).cls}`}>
                              上次{statusBadgeMeta(task.state.last_status).label}
                            </span>
                          )}
                          {plan.invalidSteps.length > 0 && (
                            <span
                              className="at-meta-chip status-error"
                              title={`以下任务流不支持子会话，请在编辑中将对应步骤设为「本机运行」：${plan.invalidSteps.join('、')}`}
                            >
                              <AlertTriangle size={10} /> 含不支持子会话步骤
                            </span>
                          )}
                        </div>

                        <div onClick={(e) => e.stopPropagation()} style={{ width: 112, flexShrink: 0 }}>
                          <Select
                            className="tiny"
                            value={task.execution_mode || 'local'}
                            disabled={Boolean(exec)}
                            title="持久化运行环境（手动运行与定时触发统一遵循此配置）"
                            onChange={(e) => handleQuickChangeExecMode(task, e.target.value, e)}
                            options={[
                              { value: 'local', label: '本机运行' },
                              { value: 'child_session', label: '子会话运行' },
                              { value: 'follow_flow', label: '按流程配置' },
                            ]}
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Right Monitor Panel: Activated / Running / Queued / Scheduled Tasks */}
        <aside className="at-ov-panel at-ov-active-panel">
          <div className="at-ov-panel-head">
            <div className="row gap-8">
              <Activity size={15} className="muted-icon" />
              <h2 className="at-ov-panel-title">已激活自动任务 ({totalActivatedCount})</h2>
            </div>
            {pendingOneShotSchedules.length > 0 && onCancelAllSchedules && (
              <button type="button" className="btn tiny ghost" onClick={onCancelAllSchedules}>
                清空流程预约
              </button>
            )}
          </div>

          <div className="at-ov-panel-body">
            {/* 1. Running Executions */}
            {activeExecutions.length > 0 && (
              <div className="at-active-section">
                <div className="at-active-sec-title running">
                  <Loader2 size={12} className="spin" /> 正在运行 ({activeExecutions.length})
                </div>
                <div className="at-active-cards">
                  {activeExecutions.map((exec) => {
                    const pct = exec.total_steps > 0
                      ? Math.round(((exec.current_step_index + 0.5) / exec.total_steps) * 100)
                      : 0;
                    const task = taskMap.get(exec.task_id);
                    return (
                      <div key={exec.exec_id} className="at-active-card running">
                        <div className="row justify-between gap-8">
                          <div className="row gap-6 min-w-0">
                            <strong className="at-active-card-name">{exec.task_name}</strong>
                            <span className={`at-meta-chip ${formatExecModeMeta(exec.execution_mode).cls}`}>
                              <MonitorCog size={10} /> {formatExecModeMeta(exec.execution_mode).short}
                            </span>
                          </div>
                          <span className="at-meta-chip running">
                            {exec.current_step_index + 1} / {exec.total_steps} 步
                          </span>
                        </div>
                        <div className="at-active-step-now">
                          当前：{exec.current_step_label || '执行中…'} · 已用时 {formatDuration(Math.max(0, now - exec.started_at))}
                        </div>
                        {exec.waiting_for && <div role="status" className="muted-sm">等待资源，剩余 {formatDuration(Math.max(0, exec.waiting_until - now))} · {exec.waiting_for}</div>}
                        <div className="at-progress-track">
                          <div className="at-progress-fill" style={{ width: `${Math.min(100, Math.max(8, pct))}%` }} />
                        </div>
                        <div className="row gap-6 mt-8">
                          {exec.current_run_id && onOpenRunLogs && (
                            <button type="button" className="btn tiny ghost flex-1" onClick={() => onOpenRunLogs(exec.current_run_id)}>
                              查看日志
                            </button>
                          )}
                          {childOnline && onToggleChildPreview && (exec.execution_mode === 'child_session' || exec.execution_mode === 'mixed') && (
                            <button
                              type="button"
                              className={`btn tiny ${childSessionStatus?.previewVisible ? 'accent' : ''}`}
                              onClick={onToggleChildPreview}
                              title={childSessionStatus?.previewVisible ? '隐藏子会话实时预览窗口' : '一键打开子会话实时预览窗口查看运行画面'}
                            >
                              {childSessionStatus?.previewVisible ? <EyeOff size={11} /> : <Eye size={11} />}
                              {childSessionStatus?.previewVisible ? '隐藏预览' : '预览'}
                            </button>
                          )}
                          <button type="button" className="btn tiny" onClick={() => openEditorFor(exec.task_id)}>
                            详情
                          </button>
                          <button
                            type="button"
                            className="btn tiny danger"
                            onClick={(e) => handleStopTaskById(task || { id: exec.task_id, name: exec.task_name }, e)}
                          >
                            <Square size={11} /> 停止
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 2. Armed / Scheduled Auto Tasks & Pending One-Shot Schedules */}
            <div className="at-active-section">
              <div className="at-active-sec-title">
                <Clock size={12} /> 定时待触发 / 排队中 ({armedAutoTasks.length + pendingOneShotSchedules.length})
              </div>

              {armedAutoTasks.length === 0 && pendingOneShotSchedules.length === 0 ? (
                <div className="at-active-empty">
                  暂无已激活的定时任务。在左侧列表打开任意自动任务的定时开关，或新建定时任务后，将在此实时追踪触发倒计时与运行状态。
                </div>
              ) : (
                <div className="at-active-cards">
                  {armedAutoTasks.map((task) => {
                    const nextAt = task.state?.next_run_at;
                    const leftMs = nextAt ? Math.max(0, nextAt - now) : 0;
                    const armedPlan = inspectTaskExecPlan(task);
                    const armedMode = formatExecModeMeta(armedPlan.effectiveMode, task.execution_mode || 'local');
                    return (
                      <div key={task.id} className="at-active-card scheduled">
                        <div className="row justify-between gap-8">
                          <div className="row gap-6 min-w-0">
                            <span className="at-color-dot" style={{ background: task.color || '#6d4aff' }} />
                            <strong className="at-active-card-name" title={task.name}>{task.name}</strong>
                          </div>
                          {nextAt ? (
                            <span className="at-countdown-pill">剩余 {formatDuration(leftMs)}</span>
                          ) : (
                            <span className="at-meta-chip">{summarizeTrigger(task.trigger)}</span>
                          )}
                        </div>
                        <div className="at-active-meta">
                          <span className={`at-meta-chip ${armedMode.cls}`} title={armedMode.tip}>
                            <MonitorCog size={10} /> 触发环境：{armedMode.label}
                          </span>
                          <span>{summarizeTrigger(task.trigger)} · {task.steps?.length || 0} 步</span>
                          {nextAt && (
                            <span>预计 {new Date(nextAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })}</span>
                          )}
                        </div>
                        <div className="row gap-6 mt-8">
                          <button
                            type="button"
                            className="btn tiny primary flex-1"
                            disabled={(task.steps?.length || 0) === 0}
                            title={`立即按当前配置（${armedMode.label}）执行`}
                            onClick={(e) => handleRunTaskById(task, e)}
                          >
                            <Play size={11} /> 立即运行
                          </button>
                          <button type="button" className="btn tiny" onClick={() => openEditorFor(task.id)}>
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn tiny ghost"
                            onClick={(e) => handleQuickToggleEnabled(task, e)}
                            title="暂停定时触发"
                          >
                            暂停
                          </button>
                        </div>
                      </div>
                    );
                  })}

                  {pendingOneShotSchedules.map((s) => {
                    const leftMs = Math.max(0, (s.run_at || 0) - now);
                    return (
                      <div key={s.id} className="at-active-card oneshot">
                        <div className="row justify-between gap-8">
                          <div className="row gap-6 min-w-0">
                            <span className="at-step-type-pill delay">流程预约</span>
                            <strong className="at-active-card-name" title={s.flow_name}>{s.flow_name || s.flow_id}</strong>
                          </div>
                          <span className="at-countdown-pill">剩余 {formatDuration(leftMs)}</span>
                        </div>
                        <div className="at-active-meta">
                          <span>{s.reason || '任务流自动预约'}</span>
                          <span>预计 {new Date(s.run_at || now).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                        </div>
                        <div className="row gap-6 mt-8">
                          <button type="button" className="btn tiny primary flex-1" onClick={() => onRunScheduleNow?.(s.id)}>
                            <Play size={11} /> 立即执行
                          </button>
                          <button type="button" className="btn tiny danger" onClick={() => onCancelSchedule?.(s.id)}>
                            <X size={11} /> 取消
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 3. Recent Activity Feed */}
            {recentGlobalRuns.length > 0 && (
              <div className="at-active-section">
                <div className="at-active-sec-title">
                  <ShieldAlert size={12} /> 最近执行动态 ({recentGlobalRuns.length})
                </div>
                <div className="at-recent-feed">
                  {recentGlobalRuns.map((r) => {
                    const st = statusBadgeMeta(r.status);
                    const isFailed = ['failed', 'error', 'partial'].includes(r.status);
                    const steps = r.steps || r.step_results;
                    const failedStep = Array.isArray(steps)
                      ? (steps.find((sr) => sr.status === 'failed' || sr.status === 'error') || steps.at(-1))
                      : null;
                    const taskObj = taskMap.get(r.task_id);
                    const fallbackFlowId = failedStep?.flow_id || taskObj?.steps?.find((s) => s.type === 'flow' && s.flow_id)?.flow_id || '';
                    return (
                      <div
                        key={r.exec_id}
                        className="at-recent-row"
                        onClick={() => openEditorFor(r.task_id)}
                        title="点击查看并编辑此自动任务"
                      >
                        <span className={`at-meta-chip status-${st.cls}`}>{st.label}</span>
                        <span className="at-recent-name">{r.task_name}</span>
                        {isFailed && onSendToReview && fallbackFlowId ? (
                          <button
                            type="button"
                            className="btn tiny ghost"
                            style={{ padding: '1px 6px', fontSize: 11 }}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSendToReview({
                                tab: 'reviews',
                                flowId: fallbackFlowId,
                                runId: failedStep?.run_id || '',
                                projectId: taskObj?.project || '',
                                reason: `自动任务「${r.task_name}」执行失败复盘${failedStep?.error ? `：${failedStep.error}` : ''}`,
                                autoTrigger: true,
                              });
                            }}
                            title="一键将本次失败步骤送交 AI 审查"
                          >
                            <ShieldAlert size={11} /> 审查
                          </button>
                        ) : (
                          <span className="muted-sm">{r.succeeded_steps}/{r.total_steps}步</span>
                        )}
                        <span className="at-recent-time">
                          {new Date(r.started_at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
