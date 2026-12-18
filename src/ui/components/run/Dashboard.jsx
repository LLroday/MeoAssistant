import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play, FlaskConical, GitBranch, Plus, Sparkles, Activity, Pause, Square,
  ShieldAlert, Layers, Monitor, MonitorCog, Sliders, Wrench, ChevronRight, ChevronDown, ShieldCheck, Globe,
  Clock, X, Eye, EyeOff, Pin,
} from 'lucide-react';
import { api } from '../../api.js';
import OptionForm, { resolveInitialOptionValues, resolveInitialParamValues } from '../common/OptionForm.jsx';
import { formatAgo, formatDuration, iconFor, kindLabel, shortValue } from '../../helpers.js';

function executionModeBadge(executionMode, inputMode) {
  if (executionMode === 'child_session') {
    return { label: '子会话真后台', cls: 'cs', icon: MonitorCog, tip: '独立 Windows 子会话运行：完全隔离主桌面，真正后台无感' };
  }
  if (inputMode === 'cdp') {
    return { label: 'CDP 后台', cls: 'cdp', icon: Globe, tip: '浏览器 CDP 后台协议通道' };
  }
  if (inputMode === 'background_msg') {
    return { label: '本机 · 兼容消息', cls: 'bg', icon: ShieldCheck, tip: '本机兼容后台窗口消息通道' };
  }
  return { label: '本机 · 前台穿透', cls: 'fg', icon: Monitor, tip: '本机运行模式：默认前台点击穿透，遇遮挡自动穿透防误触' };
}

function MainFlowCard({
  flowSummary, isRunning, activeRun = null, isPinned = false, isSolo = false, flowSchedule, now, onRun, onStop, onEdit, onSaveDefaults, onCancelSchedule,
  catalogBar = null, childSessionStatus = null, onToggleChildPreview, onOpenRouteStudio = null, toast,
}) {
  const [fullFlow, setFullFlow] = useState(null);
  const [optValues, setOptValues] = useState({});
  const [paramValues, setParamValues] = useState({});
  const supportsChild = (fullFlow?.supports_child_session ?? flowSummary.supports_child_session) !== false;
  const [paramsOpen, setParamsOpen] = useState(false);
  const [descExpanded, setDescExpanded] = useState(false);
  const [savingOpt, setSavingOpt] = useState(false);
  const [savingParam, setSavingParam] = useState(false);
  const [autoSaveStatus, setAutoSaveStatus] = useState('');
  const cardRef = useRef(null);
  const optTimerRef = useRef(null);
  const paramTimerRef = useRef(null);
  const pendingOptRef = useRef(null);
  const pendingParamRef = useRef(null);

  useEffect(() => {
    if (isPinned && cardRef.current) {
      cardRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [isPinned]);

  const flushPendingSaves = useCallback(async () => {
    if (optTimerRef.current) { clearTimeout(optTimerRef.current); optTimerRef.current = null; }
    if (paramTimerRef.current) { clearTimeout(paramTimerRef.current); paramTimerRef.current = null; }
    const nextOpt = pendingOptRef.current;
    const nextParam = pendingParamRef.current;
    pendingOptRef.current = null;
    pendingParamRef.current = null;
    const tasks = [];
    if (nextOpt) tasks.push(api.saveOptionValues(flowSummary.id, nextOpt).catch(() => {}));
    if (nextParam) tasks.push(api.saveParamValues(flowSummary.id, nextParam).catch(() => {}));
    if (tasks.length) await Promise.all(tasks);
  }, [flowSummary.id]);

  useEffect(() => {
    let alive = true;
    api.flow(flowSummary.id).then((res) => {
      if (!alive || !res?.flow) return;
      setFullFlow(res.flow);
      if (!pendingOptRef.current) setOptValues(resolveInitialOptionValues(res.flow));
      if (!pendingParamRef.current) setParamValues(resolveInitialParamValues(res.flow));
    }).catch(() => {});
    return () => { alive = false; };
  }, [flowSummary.id, flowSummary.updated_at]);

  useEffect(() => () => {
    if (optTimerRef.current) clearTimeout(optTimerRef.current);
    if (paramTimerRef.current) clearTimeout(paramTimerRef.current);
    if (pendingOptRef.current) {
      void api.saveOptionValues(flowSummary.id, pendingOptRef.current).catch(() => {});
      pendingOptRef.current = null;
    }
    if (pendingParamRef.current) {
      void api.saveParamValues(flowSummary.id, pendingParamRef.current).catch(() => {});
      pendingParamRef.current = null;
    }
  }, [flowSummary.id]);

  const handleOptChange = (next) => {
    setOptValues(next);
    pendingOptRef.current = next;
    setAutoSaveStatus('saving');
    if (optTimerRef.current) clearTimeout(optTimerRef.current);
    optTimerRef.current = setTimeout(async () => {
      const payload = pendingOptRef.current;
      pendingOptRef.current = null;
      optTimerRef.current = null;
      if (!payload) return;
      try {
        await api.saveOptionValues(flowSummary.id, payload);
        setAutoSaveStatus('saved');
        setTimeout(() => setAutoSaveStatus((s) => (s === 'saved' ? '' : s)), 2000);
      } catch {
        setAutoSaveStatus('');
      }
    }, 400);
  };

  const handleParamChange = (next) => {
    setParamValues(next);
    pendingParamRef.current = next;
    setAutoSaveStatus('saving');
    if (paramTimerRef.current) clearTimeout(paramTimerRef.current);
    paramTimerRef.current = setTimeout(async () => {
      const payload = pendingParamRef.current;
      pendingParamRef.current = null;
      paramTimerRef.current = null;
      if (!payload) return;
      try {
        await api.saveParamValues(flowSummary.id, payload);
        setAutoSaveStatus('saved');
        setTimeout(() => setAutoSaveStatus((s) => (s === 'saved' ? '' : s)), 2000);
      } catch {
        setAutoSaveStatus('');
      }
    }, 400);
  };

  const handleSaveDefaults = async (vals) => {
    setSavingOpt(true);
    pendingOptRef.current = null;
    if (optTimerRef.current) { clearTimeout(optTimerRef.current); optTimerRef.current = null; }
    try {
      await api.saveOptionValues(flowSummary.id, vals);
      toast?.('已保存为默认运行策略', 'success');
      onSaveDefaults?.();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setSavingOpt(false);
    }
  };

  const handleSaveParamDefaults = async (vals) => {
    setSavingParam(true);
    pendingParamRef.current = null;
    if (paramTimerRef.current) { clearTimeout(paramTimerRef.current); paramTimerRef.current = null; }
    try {
      await api.saveParamValues(flowSummary.id, vals);
      toast?.('已保存为默认流程参数', 'success');
      onSaveDefaults?.();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setSavingParam(false);
    }
  };

  const paramList = fullFlow?.params || [];
  const modifiedParamCount = useMemo(
    () => paramList.filter((p) => p?.key && String(paramValues[p.key] ?? '') !== String(p.default ?? '')).length,
    [paramList, paramValues],
  );

  const effectiveInputMode = fullFlow?.settings?.input_mode || flowSummary.input_mode || 'foreground';
  const childOnline = Boolean(childSessionStatus?.connected || childSessionStatus?.rdpConnected || childSessionStatus?.agentConnected);
  const childAutoConnect = childSessionStatus?.config?.autoConnectOnRun !== false;
  const previewVisible = Boolean(childSessionStatus?.previewVisible);
  const huMode = fullFlow?.settings?.humanize?.mode || '';
  const huLabelMap = { light: '轻度拟人', medium: '标准拟人', heavy: '强拟人', custom: '自定义拟人' };
  const huBadge = huLabelMap[huMode] || '';

  const isRichCard = useMemo(
    () => (fullFlow?.options || []).some((o) => o?.type === 'priority_list' || o?.type === 'strategy_list' || o?.type === 'plan_list'),
    [fullFlow],
  );

  const cleanWindowLabel = useMemo(() => {
    const raw = String(flowSummary.window_title || '').trim();
    if (!raw) return '';
    if (!raw.startsWith('=')) return raw;
    // Best-effort resolve simple "=opt.game_branch == 'local' ? param.a : param.b" or "=param.x"
    const branch = String(optValues?.game_branch || '').trim();
    if (branch === 'local' && paramValues?.local_window_title) return String(paramValues.local_window_title);
    if (branch === 'cloud' && paramValues?.cloud_window_title) return String(paramValues.cloud_window_title);
    const paramRef = raw.match(/^=\s*param\.([a-zA-Z0-9_]+)\s*$/);
    if (paramRef && paramValues?.[paramRef[1]]) return String(paramValues[paramRef[1]]);
    return '';
  }, [flowSummary.window_title, optValues, paramValues]);

  const launchFlow = async (executionMode, dryRun = false) => {
    await flushPendingSaves();
    onRun(flowSummary.id, { dryRun, options: optValues, params: paramValues, executionMode });
  };

  return (
    <div ref={cardRef} className={`dash-card ${isRunning ? 'running' : ''} ${isPinned ? 'pinned' : ''} ${(isRichCard || isPinned || isSolo) ? 'wide' : ''}`}>
      <div className="dash-card-head">
        <div className="dash-card-title-row">
          <div className="dash-card-badges">
            <span className="kind-badge main">主</span>
            {flowSummary.mode === 'script' && <span className="kind-badge script">JS</span>}
            {isPinned && (
              <span className="mode-badge cs-ready" title="从任务库点选定位，已优先置顶展示">
                <Pin size={10} /> 已定位
              </span>
            )}
            {effectiveInputMode === 'cdp' && (
              <span className="mode-badge cdp"><Globe size={10} /> CDP</span>
            )}
            {!supportsChild && (
              <span className="mode-badge muted" title="此任务流配置为仅本机运行">
                仅本机
              </span>
            )}
            {huBadge && (
              <span className="mode-badge humanize" title="已启用拟人化输入防检测（随机落点偏移、时间波动与自然轨迹）">
                {huBadge}
              </span>
            )}
          </div>
          <h3 className="dash-card-title" title={flowSummary.name}>{flowSummary.name}</h3>
        </div>

        <div className="dash-card-meta">
          {flowSummary.mode !== 'script' && flowSummary.nodes > 0 && (
            <span className="dash-meta-item">{flowSummary.nodes} 节点</span>
          )}
          {flowSummary.folder && <span className="dash-meta-item">{flowSummary.folder}</span>}
          {cleanWindowLabel && (
            <span className="dash-meta-item dash-meta-win" title={`目标窗口：${cleanWindowLabel}`}>
              <Monitor size={11} /> {cleanWindowLabel}
            </span>
          )}
          <span className="dash-meta-item">更新于 {formatAgo(flowSummary.updated_at)}</span>
        </div>

        {/* Dedicated sleek action bar: never squeezes the title */}
        <div className="dash-card-top-actions">
          <div className="dash-card-actions-primary">
            {isRunning ? (
              <>
                {activeRun?.execution_mode === 'child_session' && childOnline && onToggleChildPreview && (
                  <button
                    type="button"
                    className={`btn small ${previewVisible ? 'accent' : ''}`}
                    onClick={onToggleChildPreview}
                    title={previewVisible ? '隐藏子会话预览窗口' : '打开子会话实时预览窗口查看画面'}
                  >
                    {previewVisible ? <EyeOff size={13} /> : <Eye size={13} />} {previewVisible ? '隐藏预览' : '预览子会话'}
                  </button>
                )}
                {activeRun?.run_id && onStop && (
                  <button type="button" className="btn small danger" onClick={() => onStop(activeRun.run_id)}>
                    <Square size={12} /> 停止运行
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn small primary"
                  onClick={() => launchFlow('local', false)}
                  title="在本机运行模式（默认前台点击穿透）下立即启动"
                >
                  <Play size={13} /> 本机运行
                </button>
                {supportsChild && (
                  <button
                    type="button"
                    className="btn small cs-launch-btn"
                    onClick={() => launchFlow('child_session', false)}
                    title={childOnline
                      ? '在已连接的 Windows 子会话内真后台无感启动'
                      : (childAutoConnect ? '在 Windows 子会话内启动（未连接时将自动连接子会话）' : '在 Windows 子会话内启动（需先连接子会话）')}
                  >
                    <MonitorCog size={13} />
                    <span>子会话运行</span>
                    <span className={`tb-cs-dot ${childOnline ? 'online' : ''}`} />
                  </button>
                )}
              </>
            )}
          </div>
          <div className="dash-card-actions-secondary">
            {!isRunning && (
              <button
                type="button"
                className="btn small ghost"
                onClick={() => launchFlow('local', true)}
                title="不触发真实键鼠输入，快速试运行检查流程逻辑"
              >
                <FlaskConical size={13} /> 试运行
              </button>
            )}
            <button
              type="button"
              className="btn small ghost"
              onClick={async () => { await flushPendingSaves(); onEdit(flowSummary.id); }}
              title="打开蓝图 / 脚本编辑器"
            >
              <GitBranch size={13} /> 编辑
            </button>
          </div>
        </div>
      </div>

      {flowSchedule && (
        <div className="card-sched-pill">
          <Clock size={12} />
          <span>已预约定时：{new Date(flowSchedule.run_at).toLocaleTimeString('zh-CN', { hour12: false })}（剩 {formatDuration(Math.max(0, flowSchedule.run_at - (now || Date.now())))}）</span>
          <button type="button" className="btn tiny danger" onClick={() => onCancelSchedule?.(flowSchedule.id)} title="手动取消该预约定时">
            <X size={11} /> 取消预约
          </button>
        </div>
      )}

      {flowSummary.description && (
        <p
          className={`dash-card-desc ${descExpanded ? 'expanded' : 'clamped'}`}
          title={descExpanded ? '点击收起简介' : `${flowSummary.description}\n（点击展开全文）`}
          onClick={() => setDescExpanded((v) => !v)}
        >
          {flowSummary.description}
        </p>
      )}

      {fullFlow && (fullFlow.options || []).length > 0 && (
        <OptionForm
          title="运行策略"
          variant="options"
          options={fullFlow.options}
          presets={fullFlow.option_presets || []}
          values={optValues}
          onChange={handleOptChange}
          onSaveDefault={handleSaveDefaults}
          saving={savingOpt}
          autoSaveStatus={autoSaveStatus}
          catalogBar={catalogBar}
          projectId={flowSummary.project || fullFlow?.project || ''}
          onOpenRouteStudio={onOpenRouteStudio}
          compact
        />
      )}

      {fullFlow && paramList.length > 0 && (
        <div className={`param-fold ${paramsOpen ? 'open' : ''}`}>
          <button
            type="button"
            className="param-fold-toggle"
            onClick={() => setParamsOpen((v) => !v)}
          >
            {paramsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <Wrench size={12} />
            <span className="param-fold-label">流程参数 ({paramList.length})</span>
            {modifiedParamCount > 0 && (
              <span className="param-mod-badge">已调整 {modifiedParamCount} 项</span>
            )}
            <span className="param-fold-hint">{paramsOpen ? '收起' : '展开校准'}</span>
          </button>
          {paramsOpen && (
            <div className="param-fold-body">
              <OptionForm
                title="流程参数（窗口 / 识别文字 / 坐标校准）"
                icon={Wrench}
                variant="params"
                options={paramList}
                presets={fullFlow.param_presets || []}
                values={paramValues}
                onChange={handleParamChange}
                onSaveDefault={handleSaveParamDefaults}
                saving={savingParam}
                autoSaveStatus={autoSaveStatus}
                compact
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function Dashboard({
  project,
  flows,
  run,
  runsMap = {},
  activeRuns = [],
  runningFlowIds = new Set(),
  selectedRunId = '',
  onSelectRun,
  runStats,
  runVars,
  reviewsVersion,
  schedules = [],
  onRunScheduleNow,
  onCancelSchedule,
  onCancelAllSchedules,
  onOpenSchedulesTab,
  config = null,
  onSyncApCatalog,
  onOpenApCatalog,
  onSaveApCatalogPath,
  onRunFlow,
  onPause,
  onResume,
  onStop,
  onStopAll,
  onRequestReview,
  onOpenFlow,
  onCreateFlow,
  onOpenAIGenerator,
  onOpenReviewsTab,
  pinnedFlowId = '',
  childSessionStatus = null,
  onOpenChildSession,
  onToggleChildPreview,
  onOpenRunLogs,
  onOpenRouteStudio,
  toast,
}) {
  const [recentReviews, setRecentReviews] = useState([]);
  const [now, setNow] = useState(() => Date.now());

  const projectId = project?.id || 'global';
  const projFlows = useMemo(
    () => flows.filter((f) => (f.project || 'global') === projectId),
    [flows, projectId],
  );
  const projFlowIdSet = useMemo(() => new Set(projFlows.map((f) => f.id)), [projFlows]);

  // Prioritize pinned main flow at the very top when selected from Library
  const mainFlows = useMemo(() => {
    const list = projFlows.filter((f) => f.kind === 'main');
    if (!pinnedFlowId) return list;
    const idx = list.findIndex((f) => f.id === pinnedFlowId);
    if (idx <= 0) return list;
    return [list[idx], ...list.slice(0, idx), ...list.slice(idx + 1)];
  }, [projFlows, pinnedFlowId]);
  const subFlows = useMemo(() => projFlows.filter((f) => f.kind !== 'main'), [projFlows]);

  // Only display pending one-shot schedules belonging to the current project
  const pendingSchedules = useMemo(
    () => (Array.isArray(schedules) ? schedules : [])
      .filter((s) => s.status === 'pending' && projFlowIdSet.has(s.flow_id))
      .sort((a, b) => a.run_at - b.run_at),
    [schedules, projFlowIdSet],
  );
  const scheduleByFlowId = useMemo(() => {
    const m = new Map();
    for (const s of pendingSchedules) {
      if (!m.has(s.flow_id)) m.set(s.flow_id, s);
    }
    return m;
  }, [pendingSchedules]);

  // Only show ACTIVE runs belonging to the current project (never pollute with stale/other-project runs)
  const projActiveRuns = useMemo(
    () => activeRuns.filter((r) => projFlowIdSet.has(r.flow_id) || (r.project || '') === projectId),
    [activeRuns, projFlowIdSet, projectId],
  );
  const activeRunByFlowId = useMemo(() => {
    const m = new Map();
    for (const r of projActiveRuns) {
      if (!m.has(r.flow_id)) m.set(r.flow_id, r);
    }
    return m;
  }, [projActiveRuns]);
  const childOnline = Boolean(childSessionStatus?.connected || childSessionStatus?.rdpConnected || childSessionStatus?.agentConnected);
  const previewVisible = Boolean(childSessionStatus?.previewVisible);

  useEffect(() => {
    if (projActiveRuns.length === 0 && pendingSchedules.length === 0) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [projActiveRuns.length, pendingSchedules.length]);

  useEffect(() => {
    let alive = true;
    api.reviews().then((res) => {
      if (!alive) return;
      const ids = new Set(projFlows.map((f) => f.id));
      const list = (res.reviews || []).filter((r) => ids.has(r.flow_id)).slice(0, 5);
      setRecentReviews(list);
    }).catch(() => {});
    return () => { alive = false; };
  }, [projFlows, reviewsVersion]);

  const ProjIcon = iconFor(project?.icon || 'gamepad-2');

  return (
    <div className="dashboard">
      <div className="dash-hero" style={{ '--proj-color': project?.color || '#7c5cff' }}>
        <div className="dash-hero-left">
          <div className="dash-hero-icon"><ProjIcon size={22} /></div>
          <div>
            <h1 className="dash-hero-title">{project?.name || '全局通用'}</h1>
            <p className="dash-hero-sub">
              {project?.description || '配置主任务流策略参数，一键启动自动化并实时监控运行状态。'}
            </p>
            <div className="dash-hero-tags">
              {project?.window_title && (
                <span className="tag"><Monitor size={11} /> 窗口：{project.window_title}</span>
              )}
              <span className="tag"><Layers size={11} /> {mainFlows.length} 主流程 · {subFlows.length} 子流程/工具</span>
            </div>
          </div>
        </div>
        <div className="row gap-8">
          <button className="btn accent" onClick={onOpenAIGenerator}>
            <Sparkles size={14} /> AI 生成任务流
          </button>
          <button className="btn primary" onClick={() => onCreateFlow({ project: project?.id || 'global', kind: 'main' })}>
            <Plus size={14} /> 新建主任务流
          </button>
        </div>
      </div>

      {projActiveRuns.length > 0 && (
        <div className="live-runs-stack">
          {projActiveRuns.length > 1 && (
            <div className="row justify-between">
              <span className="muted-sm"><b>本项目并行任务运行中 ({projActiveRuns.length})</b> · 点击卡片可在底部切换日志与变量</span>
              <button className="btn tiny danger" onClick={onStopAll}><Square size={11} /> 全部停止</button>
            </div>
          )}
          {projActiveRuns.map((r) => {
            const entry = runsMap[r.run_id] || {};
            const st = entry.stats || (r.run_id === run?.run_id ? runStats : null);
            const vars = entry.vars || (r.run_id === run?.run_id ? runVars : {});
            const mInfo = executionModeBadge(r.execution_mode || 'local', r.input_mode || 'foreground');
            const MIcon = mInfo.icon;
            return (
              <div
                key={r.run_id}
                className={`live-run-card ${r.status} ${selectedRunId === r.run_id ? 'selected' : ''}`}
                onClick={() => onSelectRun?.(r.run_id)}
              >
                <div className="live-run-head">
                  <div className="row gap-8 wrap">
                    <Activity size={16} className={r.status === 'running' ? 'pulse-icon' : ''} />
                    <strong>{r.flow_name || r.flow_id}</strong>
                    <span className={`status-badge ${r.status}`}>{r.status}</span>
                    <span className={`mode-badge ${mInfo.cls}`} title={mInfo.tip}><MIcon size={10} /> {mInfo.label}</span>
                    {r.dry_run && <span className="tag">试运行</span>}
                    {r.target_window && <span className="tag"><Monitor size={10} /> {shortValue(r.target_window, 22)}</span>}
                  </div>
                  <div className="row gap-6" onClick={(e) => e.stopPropagation()}>
                    {r.execution_mode === 'child_session' && childOnline && onToggleChildPreview && (
                      <button className={`btn small ${previewVisible ? 'accent' : ''}`} onClick={onToggleChildPreview}>
                        {previewVisible ? <EyeOff size={12} /> : <Eye size={12} />} {previewVisible ? '隐藏预览' : '预览子会话'}
                      </button>
                    )}
                    {onOpenRunLogs && (
                      <button className="btn small ghost" onClick={() => onOpenRunLogs(r.run_id)}>
                        查看日志
                      </button>
                    )}
                    {r.status === 'running' ? (
                      <button className="btn small" onClick={() => onPause(r.run_id)}><Pause size={12} /> 暂停</button>
                    ) : (
                      <button className="btn small primary" onClick={() => onResume(r.run_id)}><Play size={12} /> 继续</button>
                    )}
                    <button className="btn small danger" onClick={() => onStop(r.run_id)}><Square size={12} /> 停止</button>
                    <button className="btn small accent" onClick={() => onRequestReview(r.flow_id, r.run_id)}>
                      <ShieldAlert size={13} /> 请 AI 审查
                    </button>
                  </div>
                </div>

                <div className="live-run-metrics">
                  <div className="metric-box">
                    <span className="metric-label">当前节点</span>
                    <span className="metric-val">{r.title || r.current_node || '—'}</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-label">执行速率</span>
                    <span className="metric-val">{st?.steps_per_sec ?? 0} 步/秒</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-label">截屏均耗</span>
                    <span className="metric-val">{st?.capture_avg_ms ?? 0} ms{st?.occluded_penetrations > 0 ? ` · 穿透${st.occluded_penetrations}次` : ''}</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-label">运行时长</span>
                    <span className="metric-val">{formatDuration((r.finished_at || now) - (r.started_at || now))}</span>
                  </div>
                </div>

                {Object.keys(vars || {}).length > 0 && (
                  <div className="live-vars">
                    {Object.entries(vars).slice(0, 8).map(([k, v]) => (
                      <span key={k} className="var-chip"><b>{k}</b>: {shortValue(v, 24)}</span>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {pendingSchedules.length > 0 && (
        <div className="dash-section">
          <div className="dash-section-head">
            <h2><Clock size={15} /> 待执行的流程预约 ({pendingSchedules.length})</h2>
            <div className="row gap-6">
              {pendingSchedules.length > 1 && (
                <button className="btn tiny danger" onClick={onCancelAllSchedules}><X size={11} /> 全部取消</button>
              )}
              <button className="btn tiny ghost" onClick={onOpenSchedulesTab}><Clock size={11} /> 前往自动任务中心</button>
            </div>
          </div>
          <div className="schedule-banner-stack">
            {pendingSchedules.map((s) => {
              const leftMs = Math.max(0, (s.run_at || 0) - now);
              const runAtStr = new Date(s.run_at || now).toLocaleTimeString('zh-CN', { hour12: false });
              return (
                <div key={s.id} className="schedule-card">
                  <div className="row gap-8">
                    <Clock size={16} className="schedule-icon" />
                    <div>
                      <div className="row gap-6">
                        <strong>{s.flow_name || s.flow_id}</strong>
                        <span className="schedule-countdown">剩余 {formatDuration(leftMs)}</span>
                        <span className="tag">预计 {runAtStr} 自动运行</span>
                      </div>
                      {s.reason && <div className="muted-sm">{s.reason}</div>}
                    </div>
                  </div>
                  <div className="row gap-6">
                    <button className="btn small primary" onClick={() => onRunScheduleNow?.(s.id)}>
                      <Play size={12} /> 立即执行
                    </button>
                    <button className="btn small danger" onClick={() => onCancelSchedule?.(s.id)}>
                      <X size={12} /> 取消
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="dash-section">
        <div className="dash-section-head">
          <h2><Sliders size={15} /> 主任务流 ({mainFlows.length})</h2>
          <span className="muted-sm">卡片右上角直接一键「本机运行」或「子会话运行」；如需定时编排请前往「自动任务」</span>
        </div>
        {mainFlows.length === 0 ? (
          <div className="dash-empty">
            该项目还没有主任务流。你可以点击右上角「AI 生成任务流」让 AI 自动构建，或将已有子流程设为「主任务流」。
          </div>
        ) : (
          <div className="dash-grid">
            {mainFlows.map((f) => (
              <MainFlowCard
                key={f.id}
                flowSummary={f}
                isRunning={runningFlowIds.has(f.id)}
                activeRun={activeRunByFlowId.get(f.id) || null}
                isPinned={f.id === pinnedFlowId}
                isSolo={mainFlows.length === 1}
                flowSchedule={scheduleByFlowId.get(f.id) || null}
                now={now}
                onRun={onRunFlow}
                onStop={onStop}
                onEdit={onOpenFlow}
                onCancelSchedule={onCancelSchedule}
                catalogBar={f.has_catalog_strategy && onSyncApCatalog ? {
                  configuredPath: config?.settings?.ap_products_catalog_path || 'ap_products_catalog.csv',
                  onSync: onSyncApCatalog,
                  onOpen: onOpenApCatalog,
                  onSavePath: onSaveApCatalogPath,
                } : null}
                childSessionStatus={childSessionStatus}
                onToggleChildPreview={onToggleChildPreview}
                onOpenRouteStudio={onOpenRouteStudio}
                toast={toast}
              />
            ))}
          </div>
        )}
      </div>

      {recentReviews.length > 0 && (
        <div className="dash-section">
          <div className="dash-section-head">
            <h2><ShieldAlert size={15} /> 最近 AI 审查记录</h2>
            <button className="link-btn" onClick={onOpenReviewsTab}>查看全部 →</button>
          </div>
          <div className="review-strip">
            {recentReviews.map((rev) => (
              <div key={rev.id} className="review-mini" onClick={onOpenReviewsTab}>
                <span className={`sev-dot ${rev.severity || 'info'}`} />
                <span className="review-mini-reason">{rev.reason}</span>
                <span className="review-mini-diag">{shortValue(rev.diagnosis || '审查中…', 70)}</span>
                <span className="muted-sm">{formatAgo(rev.created_at)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {subFlows.length > 0 && (
        <div className="dash-section">
          <div className="dash-section-head">
            <h2><GitBranch size={15} /> 子流程与工具 ({subFlows.length})</h2>
            <span className="muted-sm">点击进入蓝图编辑器，或在编辑器中从左侧任务库直接拖拽为子流程节点</span>
          </div>
          <div className="subflow-chips">
            {subFlows.map((f) => (
              <button key={f.id} className="subflow-chip" onClick={() => onOpenFlow(f.id)}>
                <span className={`kind-badge ${f.kind || 'sub'}`}>{kindLabel(f.kind)}</span>
                {f.folder && <span className="subflow-folder">{f.folder} /</span>}
                <span className="subflow-name">{f.name}</span>
                <span className="muted-sm">{f.nodes} 节点</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
