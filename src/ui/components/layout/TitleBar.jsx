import React, { useEffect, useState } from 'react';
import {
  Play, Pause, Square, Sparkles, Settings, Sun, Moon, LayoutDashboard, GitBranch,
  Activity, ShieldAlert, Clock, X, Layers, Route, BookmarkCheck, CalendarClock, MonitorCog,
  Eye, EyeOff, BookOpen, Video,
} from 'lucide-react';
import { formatDuration } from '../../helpers.js';
import { Select } from '../common/Select.jsx';

export default function TitleBar({
  projects,
  selectedProjectId,
  onSelectProject,
  mode,
  onChangeMode,
  run,
  activeRuns = [],
  runStats,
  onPause,
  onResume,
  onStop,
  onStopAll,
  onRequestReview,
  theme,
  onToggleTheme,
  showAI,
  onToggleAI,
  onOpenCollector,
  onOpenRouteStudio,
  onOpenDemoStudio,
  demoRecorderStatus = null,
  onOpenArtifacts,
  artifactBadgeCount = 0,
  onOpenGuide,
  onOpenSettings,
  hotkeys,
  schedules = [],
  autoTasksSnapshot = null,
  onOpenAutoTasks,
  onCancelSchedule,
  childSessionStatus = null,
  onToggleChildPreview,
}) {
  const [now, setNow] = useState(() => Date.now());
  const pendingSchedules = (Array.isArray(schedules) ? schedules : []).filter((s) => s.status === 'pending').sort((a, b) => a.run_at - b.run_at);
  const nextSchedule = pendingSchedules[0] || null;
  const autoTasks = Array.isArray(autoTasksSnapshot?.tasks) ? autoTasksSnapshot.tasks : [];
  const activeAutoExecs = Array.isArray(autoTasksSnapshot?.active_executions) ? autoTasksSnapshot.active_executions : [];
  const nextAutoTask = autoTasks
    .filter((t) => t.enabled && t.state?.next_run_at)
    .sort((a, b) => a.state.next_run_at - b.state.next_run_at)[0] || null;
  const isRunning = activeRuns.length > 0 || (run && (run.status === 'running' || run.status === 'paused' || run.status === 'stopping'));
  const displayRun = activeRuns.find((r) => r.run_id === run?.run_id) || activeRuns[0] || run;
  const childOnline = Boolean(childSessionStatus?.connected || childSessionStatus?.rdpConnected || childSessionStatus?.agentConnected);
  const previewVisible = Boolean(childSessionStatus?.previewVisible);
  const hkPause = hotkeys?.enabled !== false ? (hotkeys?.toggle_pause || 'F9') : '';
  const hkStop = hotkeys?.enabled !== false ? (hotkeys?.stop_active || 'F10') : '';
  const hkStopAll = hotkeys?.enabled !== false ? (hotkeys?.stop_all || 'Ctrl+F10') : '';
  const hkDemo = hotkeys?.enabled !== false ? (hotkeys?.toggle_demo_record || 'F8') : '';
  const demoRecording = Boolean(demoRecorderStatus?.recording);

  useEffect(() => {
    if (!isRunning && !nextSchedule && !nextAutoTask && activeAutoExecs.length === 0) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [isRunning, Boolean(nextSchedule), Boolean(nextAutoTask), activeAutoExecs.length]);

  const projectOptions = projects.map((p) => ({
    value: p.id,
    label: p.name,
    color: p.color || '#7c5cff',
    icon: p.icon || 'gamepad-2',
    badge: String(p.flow_count || 0),
  }));

  return (
    <header className="titlebar">
      <div className="tb-left">
        <div className="brand">
          <div className="brand-mark">M</div>
          <div className="brand-text">
            <span className="brand-name">妙妙助手</span>
            <span className="brand-ver">v2</span>
          </div>
        </div>

        <Select
          className="project-switcher-trigger"
          menuMinWidth={220}
          value={selectedProjectId}
          options={projectOptions}
          onChange={(e) => onSelectProject(e.target.value)}
          title="切换当前项目 / 游戏"
        />
      </div>

      <div className="tb-center">
        <div className="mode-switch" role="tablist">
          <button
            className={`mode-btn ${mode === 'autotasks' ? 'active' : ''}`}
            onClick={() => onChangeMode('autotasks')}
          >
            <CalendarClock size={14} /> 自动任务
            {activeAutoExecs.length > 0 ? (
              <span className="mode-badge running">{activeAutoExecs.length}</span>
            ) : autoTasks.filter((t) => t.enabled).length > 0 ? (
              <span className="mode-badge">{autoTasks.filter((t) => t.enabled).length}</span>
            ) : null}
          </button>
          <button
            className={`mode-btn ${mode === 'dashboard' ? 'active' : ''}`}
            onClick={() => onChangeMode('dashboard')}
          >
            <LayoutDashboard size={14} /> 运行台
          </button>
          <button
            className={`mode-btn ${mode === 'editor' ? 'active' : ''}`}
            onClick={() => onChangeMode('editor')}
          >
            <GitBranch size={14} /> 编辑器
          </button>
          <button
            className={`mode-btn ${mode === 'child_session' ? 'active' : ''}`}
            onClick={() => onChangeMode('child_session')}
            title={childOnline ? 'Windows 子会话（已连接）' : 'Windows 子会话隔离桌面管理'}
          >
            <MonitorCog size={14} /> 子会话
            <span className={`tb-cs-dot ${childOnline ? 'online' : ''}`} />
          </button>
        </div>

        {childOnline && onToggleChildPreview && (
          <button
            type="button"
            className={`tb-preview-btn ${previewVisible ? 'active' : ''}`}
            onClick={onToggleChildPreview}
            title={previewVisible ? '隐藏子会话预览窗口（任务继续在后台运行）' : '一键打开子会话实时预览窗口，随时查看任务执行画面'}
          >
            {previewVisible ? <EyeOff size={13} /> : <Eye size={13} />}
            <span className="tb-btn-label">{previewVisible ? '隐藏预览' : '预览'}</span>
          </button>
        )}
      </div>

      <div className="tb-right">
        {!isRunning && nextAutoTask && (
          <div
            className="sched-top-pill"
            onClick={onOpenAutoTasks || (() => onChangeMode('autotasks'))}
            title={`自动任务「${nextAutoTask.name}」预计 ${new Date(nextAutoTask.state.next_run_at).toLocaleString('zh-CN', { hour12: false })} 启动，点击打开自动任务工作台`}
          >
            <CalendarClock size={13} />
            <span>{nextAutoTask.name.slice(0, 8)} · {formatDuration(Math.max(0, nextAutoTask.state.next_run_at - now))}</span>
          </div>
        )}
        {!isRunning && !nextAutoTask && nextSchedule && (
          <div className="sched-top-pill" onClick={onOpenAutoTasks || (() => onChangeMode('autotasks'))} title={`点击查看自动任务与定时监控\n${nextSchedule.flow_name}：${nextSchedule.reason || ''}`}>
            <Clock size={13} />
            <span>定时({pendingSchedules.length}) · {formatDuration(Math.max(0, nextSchedule.run_at - now))}</span>
            <button
              type="button"
              className="pill-btn danger"
              title="取消该定时任务"
              onClick={(e) => { e.stopPropagation(); onCancelSchedule?.(nextSchedule.id); }}
            >
              <X size={11} />
            </button>
          </div>
        )}
        {isRunning && displayRun && (
          <div className={`run-pill ${displayRun.status}`}>
            <Activity size={13} className={displayRun.status === 'running' ? 'pulse-icon' : ''} />
            {activeRuns.length > 1 && <span className="kind-badge script">{activeRuns.length}</span>}
            <span
              className="run-pill-name"
              title={`${displayRun.flow_name || '运行中'}（点击查看该任务运行日志）`}
              style={{ cursor: 'pointer' }}
              onClick={() => onOpenArtifacts?.(displayRun.run_id)}
            >
              {displayRun.flow_name || '运行中'}
            </span>
            <span className="run-pill-meta">
              {displayRun.status === 'paused' ? '暂停' : formatDuration(now - (displayRun.started_at || now))}
            </span>
            {displayRun.execution_mode === 'child_session' && childOnline && onToggleChildPreview && (
              <button
                className={`pill-btn ${previewVisible ? 'accent' : ''}`}
                onClick={onToggleChildPreview}
                title={previewVisible ? '隐藏子会话预览窗口' : '打开子会话实时预览窗口'}
              >
                {previewVisible ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            )}
            {displayRun.status === 'running' ? (
              <button className="pill-btn" onClick={() => onPause(displayRun.run_id)} title={hkPause ? `暂停 (${hkPause})` : '暂停'}><Pause size={12} /></button>
            ) : (
              <button className="pill-btn" onClick={() => onResume(displayRun.run_id)} title={hkPause ? `继续 (${hkPause})` : '继续'}><Play size={12} /></button>
            )}
            <button
              className="pill-btn danger"
              onClick={() => (activeRuns.length > 1 && onStopAll ? onStopAll() : onStop(displayRun.run_id))}
              title={activeRuns.length > 1 ? (hkStopAll ? `停止全部并行任务 (${hkStopAll})` : '停止全部并行任务') : (hkStop ? `停止 (${hkStop})` : '停止')}
            >
              <Square size={12} />
            </button>
            <button className="pill-btn accent" onClick={onRequestReview} title="请 AI 立即审查当前运行">
              <ShieldAlert size={12} />
            </button>
          </div>
        )}

        <div className="tb-tools">
          <button
            className="btn small ghost tb-tool-btn"
            onClick={() => onOpenArtifacts?.('')}
            title="运行日志与报告中心"
          >
            <BookmarkCheck size={14} />
            <span className="tb-btn-label">日志{artifactBadgeCount > 0 ? `(${artifactBadgeCount})` : ''}</span>
          </button>

          <button
            className="btn small ghost tb-tool-btn"
            onClick={onOpenRouteStudio}
            title="3D 路线工坊（轨迹录制与平滑编辑）"
          >
            <Route size={14} />
            <span className="tb-btn-label">路线</span>
          </button>

          <button
            className={`btn small tb-tool-btn ${demoRecording ? 'danger' : 'ghost'}`}
            onClick={onOpenDemoStudio}
            title={demoRecording
              ? `正在多模态示教录制（${demoRecorderStatus?.window_title || ''}），点击打开工坊或按 ${hkDemo || 'F8'} 停止`
              : `多模态示教录制工坊（画面+WASAPI音频+键鼠时间线 · 全局热键 ${hkDemo || 'F8'} 一键启停）`}
          >
            <Video size={14} className={demoRecording ? 'pulse-icon' : ''} />
            <span className="tb-btn-label">{demoRecording ? '录示教中' : '示教'}</span>
          </button>

          <button
            className="btn small ghost tb-tool-btn"
            onClick={onOpenCollector}
            title="素材快速收集台"
          >
            <Layers size={14} />
            <span className="tb-btn-label">素材</span>
          </button>

          <button
            className={`btn small tb-tool-btn ${showAI ? 'accent' : 'ghost'}`}
            onClick={onToggleAI}
            title="打开 / 收起本机 Agent 协作台"
          >
            <Sparkles size={14} />
            <span className="tb-btn-label">Agent</span>
          </button>

          <button className="icon-btn" onClick={onOpenGuide} title="引擎能力手册、meo.* SDK 词典与经典配方库">
            <BookOpen size={15} />
          </button>

          <button className="icon-btn" onClick={onToggleTheme} title={theme === 'dark' ? '切换浅色主题' : '切换暗色主题'}>
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>

          <button className="icon-btn" onClick={onOpenSettings} title="全局设置、AI 服务商与性能诊断">
            <Settings size={15} />
          </button>
        </div>
      </div>
    </header>
  );
}
