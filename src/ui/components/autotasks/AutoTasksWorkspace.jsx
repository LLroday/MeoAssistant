import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Power } from 'lucide-react';
import { pickTaskFields } from '../../../shared/auto-task-contract.js';
import { useWriteQueue } from '../../state/useWriteQueue.js';
import { api } from '../../api.js';
import { formatDuration, uid } from '../../helpers.js';
import { resolveInitialOptionValues } from '../common/OptionForm.jsx';
import AutoTasksOverview from './AutoTasksOverview.jsx';
import AutoTaskEditor from './AutoTaskEditor.jsx';
import QuickAutoTaskConfigModal from './QuickAutoTaskConfigModal.jsx';
import ExecutionPlan from './ExecutionPlan.jsx';
import TableBatch from './TableBatch.jsx';
import {
  TASK_COLORS,
  computeTaskExecPlan,
  formatExecModeMeta as formatExecModeMetaBase,
} from './autoTaskHelpers.js';

const AT_COLLAPSE_KEY = 'meo_at_collapsed_parents';
function loadCollapsedParents() {
  try {
    return JSON.parse(localStorage.getItem(AT_COLLAPSE_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export default function AutoTasksWorkspace({
  snapshot = { tasks: [], active_executions: [], pending_shutdown: null },
  onSnapshotChange,
  schedules = [],
  onRunScheduleNow,
  onCancelSchedule,
  onCancelAllSchedules,
  projects = [],
  flows = [],
  onOpenRunLogs,
  onOpenRouteStudio = null,
  childSessionStatus = null,
  onOpenChildSession,
  onToggleChildPreview,
  onExportBundle = null,
  onImportBundle = null,
  onSendToReview = null,
  toast,
}) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : [];
  const activeExecutions = Array.isArray(snapshot?.active_executions) ? snapshot.active_executions : [];
  const pendingShutdown = snapshot?.pending_shutdown || null;

  // '' = Overview Dashboard Mode; non-empty id = Collapsed List + Editor Mode
  const [editingId, setEditingId] = useState('');
  const [draft, setDraft] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');
  const [filterKind, setFilterKind] = useState('all'); // 'all' | 'main' | 'sub' | 'enabled'
  const [filterProject, setFilterProject] = useState('all');
  const [now, setNow] = useState(() => Date.now());
  const [expandedSteps, setExpandedSteps] = useState({});
  const [flowPickerOpen, setFlowPickerOpen] = useState(false);
  const [flowPickerSearch, setFlowPickerSearch] = useState('');
  const [flowPickerProject, setFlowPickerProject] = useState('all');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [dragIdx, setDragIdx] = useState(null);
  const [dragOverIdx, setDragOverIdx] = useState(null);
  const [collapsedParents, setCollapsedParents] = useState(loadCollapsedParents);
  const [quickConfigTaskId, setQuickConfigTaskId] = useState('');
  const [planTaskId, setPlanTaskId] = useState('');
  const [tableOpen, setTableOpen] = useState(false);

  // Lazy cache for full flow definitions (to render OptionForm per queue step)
  const [flowDetailCache, setFlowDetailCache] = useState({});
  const [flowLoadErrors, setFlowLoadErrors] = useState({});
  const loadingFlowIdsRef = useRef(new Set());

  const sharedWrites = useWriteQueue(async (flowId, nextVals) => {
    const saved = await api.saveOptionValues(flowId, nextVals);
    if (!saved?.flow) throw new Error('缺少策略写入确认');
    setFlowDetailCache(prev => ({ ...prev, [flowId]: saved.flow }));
  }, toast);

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const flowMap = useMemo(() => new Map(flows.map((f) => [f.id, f])), [flows]);
  const taskMap = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const childOnline = Boolean(childSessionStatus?.connected || childSessionStatus?.agentConnected);
  const childAutoConnect = childSessionStatus?.config?.autoConnectOnRun !== false;

  const inspectTaskExecPlan = useCallback(
    (task, overrideMode = '', visited = new Set()) => computeTaskExecPlan(task, flowMap, taskMap, overrideMode, visited),
    [flowMap, taskMap],
  );

  const formatExecModeMeta = useCallback(
    (effectiveMode, taskMode = 'local') => formatExecModeMetaBase(effectiveMode, taskMode, { childOnline, childAutoConnect }),
    [childOnline, childAutoConnect],
  );

  const pendingOneShotSchedules = useMemo(
    () => (Array.isArray(schedules) ? schedules : [])
      .filter((s) => s.status === 'pending')
      .sort((a, b) => (a.run_at || 0) - (b.run_at || 0)),
    [schedules],
  );

  // Live 1s clock for countdowns & running timers
  const hasTicker = useMemo(() => (
    activeExecutions.length > 0
    || Boolean(pendingShutdown)
    || pendingOneShotSchedules.length > 0
    || tasks.some((t) => t.enabled && t.state?.next_run_at)
  ), [activeExecutions.length, pendingShutdown, pendingOneShotSchedules.length, tasks]);

  useEffect(() => {
    if (!hasTicker) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [hasTicker]);

  // If currently editing a task that was deleted, return to Overview cleanly
  useEffect(() => {
    if (editingId && !tasks.some((t) => t.id === editingId)) {
      setEditingId('');
      setDraft(null);
      setDirty(false);
    }
  }, [tasks, editingId]);

  const selectedServerTask = useMemo(() => tasks.find((t) => t.id === editingId) || null, [tasks, editingId]);
  const lastSyncedIdRef = useRef('');

  const ensureFlowLoaded = useCallback(async (flowId, force = false) => {
    if (!flowId) return null;
    if (!force && flowDetailCache[flowId]) return flowDetailCache[flowId];
    if (loadingFlowIdsRef.current.has(flowId)) return null;
    loadingFlowIdsRef.current.add(flowId);
    setFlowLoadErrors((prev) => {
      if (!prev[flowId]) return prev;
      const next = { ...prev };
      delete next[flowId];
      return next;
    });
    try {
      const res = await api.flow(flowId);
      const full = res?.flow || (res?.id ? res : null);
      if (full?.id) {
        setFlowDetailCache((prev) => ({ ...prev, [flowId]: full }));
        return full;
      }
      setFlowLoadErrors((prev) => ({ ...prev, [flowId]: '未找到该任务流定义' }));
      return null;
    } catch (e) {
      setFlowLoadErrors((prev) => ({ ...prev, [flowId]: e?.message || '加载任务流配置失败' }));
      return null;
    } finally {
      loadingFlowIdsRef.current.delete(flowId);
    }
  }, [flowDetailCache]);

  // Sync draft when switching editing task (or when clean server update arrives)
  useEffect(() => {
    if (!selectedServerTask) {
      setDraft(null);
      setDirty(false);
      lastSyncedIdRef.current = '';
      return;
    }
    if (lastSyncedIdRef.current !== selectedServerTask.id) {
      lastSyncedIdRef.current = selectedServerTask.id;
      setDraft(structuredClone(selectedServerTask));
      setDirty(false);
      setExpandedSteps({});
      setFlowPickerOpen(false);
      // Preload all flow steps' option schemas so opening any step drawer is instant
      for (const s of selectedServerTask.steps || []) {
        if (s.type === 'flow' && s.flow_id) {
          void ensureFlowLoaded(s.flow_id);
        }
      }
    } else if (!dirty) {
      setDraft(structuredClone(selectedServerTask));
    }
  }, [selectedServerTask, dirty, ensureFlowLoaded]);

  const applyServerSnapshot = useCallback((res) => {
    if (res && Array.isArray(res.tasks)) {
      onSnapshotChange?.({
        tasks: res.tasks,
        active_executions: Array.isArray(res.active_executions) ? res.active_executions : [],
        pending_shutdown: res.pending_shutdown || null,
        storage_error: res.storage_error || '',
      });
    }
  }, [onSnapshotChange]);

  const patchDraft = useCallback((updater) => {
    setDraft((prev) => {
      if (!prev) return prev;
      return typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
    });
    setDirty(true);
  }, []);

  const openEditorFor = useCallback((taskId) => {
    if (dirty && editingId && editingId !== taskId) {
      if (!window.confirm('当前自动任务有未保存修改，确定放弃并切换？')) return;
    }
    lastSyncedIdRef.current = '';
    setEditingId(taskId);
  }, [dirty, editingId]);

  const closeEditorToOverview = useCallback(() => {
    if (dirty) {
      if (!window.confirm('当前自动任务有未保存修改，确定放弃并返回总览？')) return;
    }
    lastSyncedIdRef.current = '';
    setEditingId('');
    setDraft(null);
    setDirty(false);
    setFlowPickerOpen(false);
  }, [dirty]);

  const handleCreateTask = useCallback(async (templatePayload = null) => {
    if (dirty && editingId) {
      if (!window.confirm('当前自动任务有未保存修改，确定放弃并新建？')) return;
    }
    try {
      const payload = templatePayload || {
        name: `自动任务 #${tasks.length + 1}`,
        description: '',
        kind: 'main',
        color: TASK_COLORS[tasks.length % TASK_COLORS.length],
        enabled: false,
        trigger: { type: 'manual', time: '08:00', weekdays: [0, 1, 2, 3, 4, 5, 6], interval_minutes: 60, delay_minutes: 10, max_runs: 0 },
        steps: [],
        post_action: { type: 'none', only_on_success: false, countdown_sec: 60 },
      };
      const res = await api.createAutoTask(payload);
      applyServerSnapshot(res);
      if (res?.task?.id) {
        lastSyncedIdRef.current = '';
        setEditingId(res.task.id);
      }
      toast?.(`已创建自动任务「${res?.task?.name || payload.name}」`, 'success');
    } catch (e) {
      toast?.(`创建失败：${e.message}`, 'error');
    }
  }, [dirty, editingId, tasks.length, applyServerSnapshot, toast]);

  const handleSave = useCallback(async (overrideDraft = null) => {
    const target = overrideDraft || draft;
    if (!target?.id || !await sharedWrites.flush()) return null;
    setSaving(true);
    try {
      const res = await api.updateAutoTask(target.id, pickTaskFields(target));
      applyServerSnapshot(res);
      if (res?.task) {
        setDraft(structuredClone(res.task));
        setDirty(false);
      }
      toast?.('自动任务已保存', 'success');
      return res?.task || null;
    } catch (e) {
      toast?.(`保存失败：${e.message}`, 'error');
      return null;
    } finally {
      setSaving(false);
    }
  }, [draft, applyServerSnapshot, toast]);

  const handleQuickToggleEnabled = useCallback(async (task, e) => {
    e?.stopPropagation?.();
    const nextEnabled = !task.enabled;
    try {
      const res = await api.updateAutoTask(task.id, { enabled: nextEnabled });
      applyServerSnapshot(res);
      if (draft?.id === task.id) {
        setDraft((prev) => (prev ? { ...prev, enabled: nextEnabled, state: res?.task?.state || prev.state } : prev));
      }
      toast?.(nextEnabled ? `已开启定时：「${task.name}」` : `已暂停定时：「${task.name}」`, 'info');
    } catch (e2) {
      toast?.(e2.message, 'error');
    }
  }, [draft?.id, applyServerSnapshot, toast]);

  const handleQuickChangeExecMode = useCallback(async (task, nextMode, e) => {
    e?.stopPropagation?.();
    const valid = ['local', 'child_session', 'follow_flow'].includes(nextMode) ? nextMode : 'local';
    try {
      const res = await api.updateAutoTask(task.id, { execution_mode: valid });
      applyServerSnapshot(res);
      if (draft?.id === task.id) {
        setDraft((prev) => (prev ? { ...prev, execution_mode: valid } : prev));
      }
      const modeText = valid === 'child_session' ? '子会话运行' : (valid === 'follow_flow' ? '按各任务流配置' : '本机运行');
      toast?.(`「${task.name}」已切换为：${modeText}（手动与定时均生效）`, 'success');
    } catch (err) {
      toast?.(`切换运行环境失败：${err.message}`, 'error');
    }
  }, [draft?.id, applyServerSnapshot, toast]);

  const handleRunTaskById = useCallback(async (task, e) => {
    e?.stopPropagation?.();
    if (!task?.id) return;
    if (!await sharedWrites.flush()) return;
    let effectiveTask = task;
    if (draft?.id === task.id && dirty) {
      const saved = await handleSave();
      if (!saved) return;
      effectiveTask = saved;
    }
    if (effectiveTask.table_batch && effectiveTask.state?.execution_progress) {
      setPlanTaskId(effectiveTask.id);
      return;
    }
    const plan = inspectTaskExecPlan(effectiveTask);
    try {
      const res = await api.runAutoTask(effectiveTask.id, {});
      applyServerSnapshot(res);
      const modeDesc = plan.effectiveMode === 'mixed'
        ? '混合模式（本机 + 子会话）'
        : (plan.effectiveMode === 'child_session'
          ? (childOnline ? '子会话模式' : '子会话模式（将自动连接子会话）')
          : '本机运行模式');
      toast?.(`已按【${modeDesc}】启动自动任务「${effectiveTask.name}」`, 'success');
    } catch (err) {
      toast?.(`启动失败：${err.message}`, 'error');
    }
  }, [draft?.id, dirty, handleSave, inspectTaskExecPlan, childOnline, applyServerSnapshot, toast]);

  const handleStopTaskById = useCallback(async (task, e) => {
    e?.stopPropagation?.();
    if (!task?.id) return;
    try {
      const res = await api.stopAutoTask(task.id);
      applyServerSnapshot(res);
      toast?.(`已发送停止指令：「${task.name}」`, 'warn');
    } catch (err) {
      toast?.(err.message, 'error');
    }
  }, [applyServerSnapshot, toast]);

  const handleDuplicateTask = useCallback(async (task, e) => {
    e?.stopPropagation?.();
    if (!task?.id) return;
    try {
      const res = await api.duplicateAutoTask(task.id);
      applyServerSnapshot(res);
      toast?.(`已复制为「${res?.task?.name}」`, 'success');
    } catch (err) {
      toast?.(err.message, 'error');
    }
  }, [applyServerSnapshot, toast]);

  const handleDeleteTask = useCallback(async (task, e) => {
    e?.stopPropagation?.();
    if (!task?.id) return;
    if (!window.confirm(`确定删除自动任务「${task.name}」？此操作不可撤销。`)) return;
    try {
      const res = await api.deleteAutoTask(task.id);
      applyServerSnapshot(res);
      if (editingId === task.id) {
        lastSyncedIdRef.current = '';
        setEditingId('');
        setDraft(null);
        setDirty(false);
      }
      toast?.('已删除自动任务', 'info');
    } catch (err) {
      toast?.(err.message, 'error');
    }
  }, [editingId, applyServerSnapshot, toast]);

  const handleExportTask = useCallback(async (task, e) => {
    e?.stopPropagation?.();
    if (!task?.id) return;
    if (task.table_batch) {
      setPlanTaskId(task.id);
      return;
    }
    if (draft?.id === task.id && dirty) {
      const saved = await handleSave();
      if (!saved) return;
    }
    if (typeof onExportBundle === 'function') {
      onExportBundle({ auto_task_id: task.id, name: task.name || task.id });
      return;
    }
    try {
      const doc = await api.exportAutoTask(task.id);
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safe = String(task.name || task.id).replace(/[\\/:*?"<>|]/g, '_');
      a.href = url;
      a.download = `${safe}.meoauto.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast?.(`已导出「${safe}.meoauto.json」`, 'success');
    } catch (err) {
      toast?.(`导出失败：${err.message}`, 'error');
    }
  }, [draft?.id, dirty, handleSave, onExportBundle, toast]);

  const handleImport = useCallback(() => {
    if (typeof onImportBundle === 'function') {
      onImportBundle();
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.meoauto.json';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const doc = JSON.parse(await file.text());
        const res = await api.importAutoTask(doc);
        applyServerSnapshot(res);
        if (res?.task?.id) {
          lastSyncedIdRef.current = '';
          setEditingId(res.task.id);
        }
        toast?.(`已导入自动任务「${res?.task?.name || ''}」`, 'success');
      } catch (e) {
        toast?.(`导入失败：${e.message}`, 'error');
      }
    };
    input.click();
  }, [applyServerSnapshot, onImportBundle, toast]);

  const handleCancelShutdown = useCallback(async () => {
    try {
      const res = await api.cancelSystemShutdown();
      if (res?.ok !== true) throw new Error(res?.error || '系统未确认取消关机');
      applyServerSnapshot(res);
      toast?.('已取消系统关机倒计时', 'success');
    } catch (e) {
      toast?.(`取消关机失败：${e.message}`, 'error');
    }
  }, [applyServerSnapshot, toast]);

  const handlePlan = useCallback((task, e) => {
    e?.stopPropagation?.();
    if (dirty || saving || ['error', 'saving'].includes(sharedWrites.status())) {
      toast?.('请先保存队列与共享策略，再查看执行清单', 'warn');
      return;
    }
    setPlanTaskId(task.id);
  }, [dirty, saving, sharedWrites, toast]);

  const handleResetCheckpoint = useCallback(async (taskId, e) => {
    e?.stopPropagation?.();
    if (!window.confirm('这会清除断点与可补跑清单，保留历史记录。下次运行会重做已完成项。已核实现场并重置？')) return;
    try {
      const res = await api.resetAutoTaskCheckpoint(taskId);
      applyServerSnapshot(res);
      toast?.('已重置今日周期进度，下次运行将从第 1 步开始', 'success');
    } catch (err) {
      toast?.(`重置进度失败：${err.message}`, 'error');
    }
  }, [applyServerSnapshot, toast]);

  const toggleCollapseParent = useCallback((taskId, e) => {
    e?.stopPropagation?.();
    setCollapsedParents((prev) => {
      const next = { ...prev, [taskId]: !prev[taskId] };
      try { localStorage.setItem(AT_COLLAPSE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);

  // Step manipulation helpers
  const addFlowStep = useCallback((flow) => {
    if (!flow) return;
    const stepId = uid('step');
    const step = {
      id: stepId,
      type: 'flow',
      enabled: true,
      label: '',
      flow_id: flow.id,
      flow_name: flow.name || flow.id,
      project: flow.project || 'global',
      execution_mode: flow.supports_child_session === false ? 'local' : 'inherit',
      input_mode: '',
      use_custom_options: false, // Default: dynamically inherit latest flow defaults (zero duplicate maintenance!)
      options: {},
      repeat_count: 1,
      delay_before_sec: 0,
      delay_after_sec: 0,
      on_error: 'continue',
      retry_count: 1,
    };
    patchDraft((prev) => ({
      ...prev,
      project: prev.project || (flow.project && flow.project !== 'global' ? flow.project : prev.project || ''),
      steps: [...(prev.steps || []), step],
    }));
    setFlowPickerOpen(false);
    void ensureFlowLoaded(flow.id);
  }, [patchDraft, ensureFlowLoaded]);

  const addSubAutoTaskStep = useCallback(() => {
    const candidates = tasks.filter((t) => t.id !== draft?.id);
    if (!candidates.length) {
      toast?.('暂无其他自动任务可供调用，请先新建一个子自动任务', 'warn');
      return;
    }
    const first = candidates.find((t) => t.kind === 'sub') || candidates[0];
    const step = {
      id: uid('step'),
      type: 'auto_task',
      enabled: true,
      label: '',
      auto_task_id: first.id,
      auto_task_name: first.name,
      repeat_count: 1,
      delay_before_sec: 0,
      delay_after_sec: 0,
      on_error: 'continue',
      retry_count: 1,
    };
    patchDraft((prev) => ({ ...prev, steps: [...(prev.steps || []), step] }));
  }, [tasks, draft?.id, patchDraft, toast]);

  const addDelayStep = useCallback(() => {
    const step = {
      id: uid('step'),
      type: 'delay',
      enabled: true,
      label: '',
      delay_seconds: 30,
      repeat_count: 1,
      delay_before_sec: 0,
      delay_after_sec: 0,
      on_error: 'continue',
      retry_count: 1,
    };
    patchDraft((prev) => ({ ...prev, steps: [...(prev.steps || []), step] }));
  }, [patchDraft]);

  const updateStep = useCallback((stepId, patch) => {
    patchDraft((prev) => ({
      ...prev,
      steps: (prev.steps || []).map((s) => (s.id === stepId ? { ...s, ...patch } : s)),
    }));
  }, [patchDraft]);

  const moveStep = useCallback((idx, dir) => {
    patchDraft((prev) => {
      const arr = [...(prev.steps || [])];
      const target = idx + dir;
      if (target < 0 || target >= arr.length) return prev;
      [arr[idx], arr[target]] = [arr[target], arr[idx]];
      return { ...prev, steps: arr };
    });
  }, [patchDraft]);

  const reorderStep = useCallback((fromIdx, toIdx) => {
    if (fromIdx === null || toIdx === null || fromIdx === toIdx) return;
    patchDraft((prev) => {
      const arr = [...(prev.steps || [])];
      const [moved] = arr.splice(fromIdx, 1);
      arr.splice(toIdx, 0, moved);
      return { ...prev, steps: arr };
    });
  }, [patchDraft]);

  const duplicateStep = useCallback((idx) => {
    patchDraft((prev) => {
      const arr = [...(prev.steps || [])];
      const orig = arr[idx];
      if (!orig) return prev;
      const copy = { ...structuredClone(orig), id: uid('step') };
      arr.splice(idx + 1, 0, copy);
      return { ...prev, steps: arr };
    });
  }, [patchDraft]);

  const removeStep = useCallback((stepId) => {
    patchDraft((prev) => ({
      ...prev,
      steps: (prev.steps || []).filter((s) => s.id !== stepId),
    }));
  }, [patchDraft]);

  const toggleStepExpand = useCallback((step) => {
    const nextOpen = !expandedSteps[step.id];
    setExpandedSteps((prev) => ({ ...prev, [step.id]: nextOpen }));
    if (nextOpen && step.type === 'flow' && step.flow_id) {
      void ensureFlowLoaded(step.flow_id);
    }
  }, [expandedSteps, ensureFlowLoaded]);

  // Hierarchical collapsible tree list
  const treeItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = tasks.filter((t) => {
      if (filterKind === 'main' && t.kind !== 'main') return false;
      if (filterKind === 'sub' && t.kind !== 'sub') return false;
      if (filterKind === 'enabled' && !t.enabled) return false;
      if (filterProject !== 'all' && (t.project || 'global') !== filterProject) return false;
      if (q && !`${t.name} ${t.description || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const visibleIds = new Set(filtered.map((t) => t.id));
    const childrenByParent = new Map();
    const roots = [];
    for (const t of filtered) {
      if (t.parent_id && visibleIds.has(t.parent_id) && t.parent_id !== t.id) {
        if (!childrenByParent.has(t.parent_id)) childrenByParent.set(t.parent_id, []);
        childrenByParent.get(t.parent_id).push(t);
      } else {
        roots.push(t);
      }
    }
    const flat = [];
    const visited = new Set();
    const markSubtreeHidden = (parentId) => {
      for (const k of childrenByParent.get(parentId) || []) {
        if (visited.has(k.id)) continue;
        visited.add(k.id);
        markSubtreeHidden(k.id);
      }
    };
    const walk = (node, depth) => {
      if (visited.has(node.id)) return;
      visited.add(node.id);
      const kids = childrenByParent.get(node.id) || [];
      const isCollapsed = !q && Boolean(collapsedParents[node.id]) && kids.length > 0;
      flat.push({ task: node, depth, childCount: kids.length, isCollapsed });
      if (isCollapsed) {
        markSubtreeHidden(node.id);
      } else {
        for (const k of kids) walk(k, depth + 1);
      }
    };
    for (const r of roots) walk(r, 0);
    for (const t of filtered) if (!visited.has(t.id)) walk(t, 0);
    return flat;
  }, [tasks, search, filterKind, filterProject, collapsedParents]);

  // Active / Armed Auto Tasks for right monitor panel in Overview mode
  const runningTaskIds = useMemo(() => new Set(activeExecutions.map((e) => e.task_id)), [activeExecutions]);

  const armedAutoTasks = useMemo(() => (
    tasks
      .filter((t) => t.enabled && !runningTaskIds.has(t.id))
      .sort((a, b) => (a.state?.next_run_at || Infinity) - (b.state?.next_run_at || Infinity))
  ), [tasks, runningTaskIds]);

  const recentGlobalRuns = useMemo(() => {
    const rows = [];
    for (const t of tasks) {
      for (const h of (t.history || []).slice(0, 5)) {
        rows.push({ ...h, task_id: t.id, task_name: t.name, task_color: t.color || '#6d4aff' });
      }
    }
    rows.sort((a, b) => (b.started_at || 0) - (a.started_at || 0));
    return rows.slice(0, 8);
  }, [tasks]);

  // Grouped flows for the Add Flow picker
  const groupedPickerFlows = useMemo(() => {
    const q = flowPickerSearch.trim().toLowerCase();
    const list = flows.filter((f) => {
      if (flowPickerProject !== 'all' && (f.project || 'global') !== flowPickerProject) return false;
      if (q && !`${f.name} ${f.description || ''} ${f.folder || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const map = new Map();
    for (const f of list) {
      const pid = f.project || 'global';
      if (!map.has(pid)) map.set(pid, []);
      map.get(pid).push(f);
    }
    return [...map.entries()].map(([pid, items]) => ({
      project: projectMap.get(pid) || { id: pid, name: pid === 'global' ? '通用项目' : pid, color: '#64748b' },
      items: items.sort((a, b) => (a.kind === 'main' ? -1 : 1) - (b.kind === 'main' ? -1 : 1)),
    }));
  }, [flows, flowPickerSearch, flowPickerProject, projectMap]);

  const activeExecForSelected = useMemo(
    () => activeExecutions.find((ex) => ex.task_id === draft?.id) || null,
    [activeExecutions, draft?.id],
  );

  const enabledCount = useMemo(() => tasks.filter((t) => t.enabled).length, [tasks]);
  const totalActivatedCount = activeExecutions.length + armedAutoTasks.length + pendingOneShotSchedules.length;

  const otherAutoTasks = useMemo(
    () => tasks.filter((t) => t.id !== draft?.id),
    [tasks, draft?.id],
  );

  const serverState = selectedServerTask?.state || draft?.state || {};
  const serverHistory = selectedServerTask?.history || [];
  const isEditing = Boolean(editingId && draft);

  return (
    <div className="at-workspace">
      {snapshot.storage_error && <div role="alert" className="at-shutdown-banner">
        调度已暂停，{snapshot.storage_error}。请检查存储空间、文件与访问权限，恢复后重启助手并核实执行清单。
      </div>}
      {pendingShutdown && (
        <div className="at-shutdown-banner">
          <div className="row gap-8">
            <Power size={16} />
            <span>
              <strong>系统自动关机倒计时中</strong>（由「{pendingShutdown.task_name}」触发）：
              剩余 <b>{formatDuration(Math.max(0, pendingShutdown.execute_at - now))}</b>
              {pendingShutdown.cancel_error && <span role="alert"> · 上次取消失败，{pendingShutdown.cancel_error}，请重试</span>}
            </span>
          </div>
          <button type="button" className="btn small danger" onClick={handleCancelShutdown}>
            取消自动关机
          </button>
        </div>
      )}

      {!isEditing ? (
        <AutoTasksOverview
          tasks={tasks}
          onOpenTable={() => setTableOpen(true)}
          treeItems={treeItems}
          taskMap={taskMap}
          activeExecutions={activeExecutions}
          armedAutoTasks={armedAutoTasks}
          pendingOneShotSchedules={pendingOneShotSchedules}
          recentGlobalRuns={recentGlobalRuns}
          enabledCount={enabledCount}
          totalActivatedCount={totalActivatedCount}
          now={now}
          search={search}
          setSearch={setSearch}
          filterKind={filterKind}
          setFilterKind={setFilterKind}
          filterProject={filterProject}
          setFilterProject={setFilterProject}
          projects={projects}
          projectMap={projectMap}
          handleResetCheckpoint={handleResetCheckpoint}
          handlePlan={handlePlan}
          toggleCollapseParent={toggleCollapseParent}
          onOpenQuickConfig={(taskId, e) => {
            e?.stopPropagation?.();
            setQuickConfigTaskId(taskId);
          }}
          childOnline={childOnline}
          childAutoConnect={childAutoConnect}
          childSessionStatus={childSessionStatus}
          inspectTaskExecPlan={inspectTaskExecPlan}
          formatExecModeMeta={formatExecModeMeta}
          openEditorFor={openEditorFor}
          handleCreateTask={handleCreateTask}
          handleImport={handleImport}
          handleQuickChangeExecMode={handleQuickChangeExecMode}
          handleQuickToggleEnabled={handleQuickToggleEnabled}
          handleRunTaskById={handleRunTaskById}
          handleStopTaskById={handleStopTaskById}
          handleDuplicateTask={handleDuplicateTask}
          handleExportTask={handleExportTask}
          handleDeleteTask={handleDeleteTask}
          onOpenRunLogs={onOpenRunLogs}
          onToggleChildPreview={onToggleChildPreview}
          onRunScheduleNow={onRunScheduleNow}
          onCancelSchedule={onCancelSchedule}
          onCancelAllSchedules={onCancelAllSchedules}
          onSendToReview={onSendToReview}
        />
      ) : (
        <AutoTaskEditor
          draft={draft}
          editingId={editingId}
          dirty={dirty}
          saving={saving}
          now={now}
          search={search}
          setSearch={setSearch}
          treeItems={treeItems}
          projects={projects}
          projectMap={projectMap}
          flowMap={flowMap}
          taskMap={taskMap}
          otherAutoTasks={otherAutoTasks}
          activeExecutions={activeExecutions}
          activeExecForSelected={activeExecForSelected}
          serverState={serverState}
          serverHistory={serverHistory}
          expandedSteps={expandedSteps}
          flowPickerOpen={flowPickerOpen}
          setFlowPickerOpen={setFlowPickerOpen}
          flowPickerSearch={flowPickerSearch}
          setFlowPickerSearch={setFlowPickerSearch}
          flowPickerProject={flowPickerProject}
          setFlowPickerProject={setFlowPickerProject}
          groupedPickerFlows={groupedPickerFlows}
          historyOpen={historyOpen}
          setHistoryOpen={setHistoryOpen}
          dragIdx={dragIdx}
          setDragIdx={setDragIdx}
          dragOverIdx={dragOverIdx}
          setDragOverIdx={setDragOverIdx}
          flowDetailCache={flowDetailCache}
          flowLoadErrors={flowLoadErrors}
          childOnline={childOnline}
          childAutoConnect={childAutoConnect}
          childSessionStatus={childSessionStatus}
          inspectTaskExecPlan={inspectTaskExecPlan}
          formatExecModeMeta={formatExecModeMeta}
          patchDraft={patchDraft}
          openEditorFor={openEditorFor}
          closeEditorToOverview={closeEditorToOverview}
          handleCreateTask={handleCreateTask}
          handleSave={handleSave}
          handleImport={handleImport}
          handleQuickToggleEnabled={handleQuickToggleEnabled}
          handleRunTaskById={handleRunTaskById}
          handleStopTaskById={handleStopTaskById}
          handleDuplicateTask={handleDuplicateTask}
          handleExportTask={handleExportTask}
          handleDeleteTask={handleDeleteTask}
          addFlowStep={addFlowStep}
          addSubAutoTaskStep={addSubAutoTaskStep}
          addDelayStep={addDelayStep}
          updateStep={updateStep}
          moveStep={moveStep}
          reorderStep={reorderStep}
          duplicateStep={duplicateStep}
          removeStep={removeStep}
          toggleStepExpand={toggleStepExpand}
          ensureFlowLoaded={ensureFlowLoaded}
          handleResetCheckpoint={handleResetCheckpoint}
          handlePlan={handlePlan}
          selectedServerTask={selectedServerTask}
          toggleCollapseParent={toggleCollapseParent}
          sharedWrites={sharedWrites}
          onOpenRouteStudio={onOpenRouteStudio}
          onOpenRunLogs={onOpenRunLogs}
          onToggleChildPreview={onToggleChildPreview}
        />
      )}

      {tableOpen && <TableBatch flows={flows} close={() => setTableOpen(false)} created={result => {
        applyServerSnapshot(result);
        setTableOpen(false);
        setPlanTaskId(result.task_id);
        toast?.('已创建 ' + result.count + ' 行的手动队列，尚未运行', 'success');
      }}/>}
      {planTaskId && taskMap.has(planTaskId) && (
        <ExecutionPlan key={planTaskId} task={taskMap.get(planTaskId)} taskMap={taskMap}
          onClose={() => setPlanTaskId('')} onApply={applyServerSnapshot} onLogs={onOpenRunLogs}
          openChild={openEditorFor} onReset={handleResetCheckpoint} toast={toast} />
      )}
      {quickConfigTaskId && taskMap.get(quickConfigTaskId) && (
        <QuickAutoTaskConfigModal
          task={taskMap.get(quickConfigTaskId)}
          taskMap={taskMap}
          flowMap={flowMap}
          flowDetailCache={flowDetailCache}
          flowLoadErrors={flowLoadErrors}
          ensureFlowLoaded={ensureFlowLoaded}
          sharedWrites={sharedWrites}
          onRunTask={handleRunTaskById}
          onOpenRouteStudio={onOpenRouteStudio}
          onClose={() => setQuickConfigTaskId('')}
        />
      )}
    </div>
  );
}
