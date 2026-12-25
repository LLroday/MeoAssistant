import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { connectEvents } from '../api.js';
import { uid } from '../helpers.js';

const ACTIVE_STATUSES = new Set(['running', 'paused', 'stopping']);

export function useRunEvents({
  activeFlowId = '',
  onLibraryChange,
  onFlowRemoteUpdate,
  onReviewUpdated,
  onNodeTypesUpdated,
  onHotkeyTriggered,
  onConfigUpdated,
  onCollectionsUpdated,
  onAssetsUpdated,
  onAgentTaskUpdated,
}) {
  const [runsMap, setRunsMap] = useState({}); // run_id -> { run, stats, vars, nodeStates }
  const [selectedRunId, setSelectedRunId] = useState('');
  const [activeEdgeId, setActiveEdgeId] = useState(null);
  const [logs, setLogs] = useState([]);
  const [reviewsVersion, setReviewsVersion] = useState(0);
  const [collectionsVersion, setCollectionsVersion] = useState(0);
  const [agentTasksVersion, setAgentTasksVersion] = useState(0);
  const [schedules, setSchedules] = useState([]);
  const [autoTasksSnapshot, setAutoTasksSnapshot] = useState({ tasks: [], active_executions: [], pending_shutdown: null });
  const [sidecars, setSidecars] = useState([]);
  const [childSessionStatus, setChildSessionStatus] = useState(null);
  const [demoRecorderStatus, setDemoRecorderStatus] = useState(null);

  const edgeTimerRef = useRef(null);
  const cbRef = useRef({
    onLibraryChange, onFlowRemoteUpdate, onReviewUpdated, onNodeTypesUpdated,
    onHotkeyTriggered, onConfigUpdated, onCollectionsUpdated, onAssetsUpdated, onAgentTaskUpdated,
  });
  cbRef.current = {
    onLibraryChange, onFlowRemoteUpdate, onReviewUpdated, onNodeTypesUpdated,
    onHotkeyTriggered, onConfigUpdated, onCollectionsUpdated, onAssetsUpdated, onAgentTaskUpdated,
  };

  const pushLog = useCallback((level, message, extra = {}) => {
    const entry = {
      id: uid('log'),
      ts: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      level,
      message,
      ...extra,
    };
    setLogs((prev) => [...prev.slice(-600), entry]);
  }, []);

  const clearLogs = useCallback(() => setLogs([]), []);

  useEffect(() => {
    const disconnect = connectEvents((ev) => {
      if (!ev || !ev.type) return;
      if (ev.type === 'ready') {
        if (Array.isArray(ev.schedules)) setSchedules(ev.schedules);
        if (ev.auto_tasks && Array.isArray(ev.auto_tasks.tasks)) {
          setAutoTasksSnapshot({
            tasks: ev.auto_tasks.tasks,
            active_executions: Array.isArray(ev.auto_tasks.active_executions) ? ev.auto_tasks.active_executions : [],
            pending_shutdown: ev.auto_tasks.pending_shutdown || null,
            storage_error: ev.auto_tasks.storage_error || null,
          });
        }
        if (Array.isArray(ev.sidecars)) setSidecars(ev.sidecars);
        const list = Array.isArray(ev.active_runs) && ev.active_runs.length
          ? ev.active_runs
          : (ev.active_run ? [ev.active_run] : []);
        if (list.length) {
          setRunsMap((prev) => {
            const next = { ...prev };
            for (const r of list) {
              if (!r?.run_id) continue;
              next[r.run_id] = {
                run: r,
                stats: prev[r.run_id]?.stats || null,
                vars: r.variables || prev[r.run_id]?.vars || {},
                artifacts: prev[r.run_id]?.artifacts || [],
                nodeStates: prev[r.run_id]?.nodeStates || {},
              };
            }
            return next;
          });
          setSelectedRunId((cur) => cur || list[list.length - 1].run_id);
        }
        return;
      }
      if (ev.type === 'sidecars_updated' && Array.isArray(ev.sidecars)) {
        setSidecars(ev.sidecars);
        return;
      }
      if (ev.type === 'child_session_updated' && ev.status) {
        setChildSessionStatus(ev.status);
        return;
      }
      if (ev.type === 'demo_recorder_status' && ev.status) {
        setDemoRecorderStatus(ev.status);
        return;
      }
      if (ev.type === 'schedules_updated' && Array.isArray(ev.schedules)) {
        setSchedules(ev.schedules);
        return;
      }
      if (ev.type === 'auto_task_progress' && ev.execution?.exec_id) {
        const exec = ev.execution;
        setAutoTasksSnapshot(prev => ({
          ...prev,
          active_executions: prev.active_executions.map(e => e.exec_id === exec.exec_id ? exec : e),
          tasks: prev.tasks.map(t => t.active_execution?.exec_id === exec.exec_id ? { ...t, active_execution: exec } : t),
        }));
        return;
      }
      if (ev.type === 'auto_tasks_updated' && Array.isArray(ev.tasks)) {
        setAutoTasksSnapshot({
          tasks: ev.tasks,
          active_executions: Array.isArray(ev.active_executions) ? ev.active_executions : [],
          pending_shutdown: ev.pending_shutdown || null,
          storage_error: ev.storage_error || null,
        });
        return;
      }
      if (ev.type === 'library_updated' || ev.type === 'flow_created' || ev.type === 'flow_deleted') {
        cbRef.current.onLibraryChange?.(ev);
        return;
      }
      if (ev.type === 'flow_updated') {
        cbRef.current.onLibraryChange?.(ev);
        cbRef.current.onFlowRemoteUpdate?.(ev.flow_id);
        return;
      }
      if (ev.type === 'node_types_updated') {
        cbRef.current.onNodeTypesUpdated?.(ev);
        return;
      }
      if (ev.type === 'review_updated' || ev.type === 'live_debug_updated') {
        setReviewsVersion((v) => v + 1);
        if (ev.type === 'review_updated') cbRef.current.onReviewUpdated?.(ev.review);
        return;
      }
      if (ev.type === 'hotkey_triggered') {
        if (ev.detail) {
          pushLog('warn', `⌨ 快捷键 ${ev.combo || ev.action}：${ev.detail}`);
        }
        cbRef.current.onHotkeyTriggered?.(ev);
        return;
      }
      if (ev.type === 'config_updated' && ev.config) {
        cbRef.current.onConfigUpdated?.(ev.config);
        return;
      }
      if (ev.type === 'collections_updated') {
        setCollectionsVersion((v) => v + 1);
        cbRef.current.onCollectionsUpdated?.(ev);
        return;
      }
      if (ev.type === 'assets_updated') {
        cbRef.current.onAssetsUpdated?.(ev);
        return;
      }
      if (ev.type === 'agent_task_updated' || ev.type === 'agent_task_output') {
        setAgentTasksVersion((v) => v + 1);
        cbRef.current.onAgentTaskUpdated?.(ev);
        return;
      }

      const rid = ev.run_id || '';
      if (ev.type === 'run_stats' && rid) {
        setRunsMap((prev) => {
          const cur = prev[rid];
          if (!cur) return prev;
          return { ...prev, [rid]: { ...cur, stats: ev.stats || null } };
        });
        return;
      }
      if (ev.type === 'run_started' && rid) {
        setRunsMap((prev) => {
          const existing = prev[rid]?.run || {};
          const nextRun = {
            ...existing,
            run_id: rid,
            flow_id: ev.flow_id || existing.flow_id || '',
            flow_name: ev.flow_name || existing.flow_name || '',
            status: 'running',
            dry_run: ev.dry_run !== undefined ? !!ev.dry_run : !!existing.dry_run,
            execution_mode: ev.execution_mode || existing.execution_mode || 'local',
            input_mode: ev.input_mode || existing.input_mode || 'foreground',
            target_window: ev.target_window || ev.target || existing.target_window || '',
            started_at: existing.started_at || Date.now(),
            steps: existing.steps || 0,
          };
          const trimmed = {
            ...prev,
            [rid]: {
              run: nextRun,
              stats: prev[rid]?.stats || null,
              vars: prev[rid]?.vars || {},
              artifacts: prev[rid]?.artifacts || [],
              nodeStates: {},
            },
          };
          // Keep at most 12 recent runs in memory
          const keys = Object.keys(trimmed);
          if (keys.length > 12) {
            const stale = keys
              .filter((k) => !ACTIVE_STATUSES.has(trimmed[k]?.run?.status))
              .sort((a, b) => (trimmed[a]?.run?.started_at || 0) - (trimmed[b]?.run?.started_at || 0));
            for (const k of stale.slice(0, keys.length - 12)) delete trimmed[k];
          }
          return trimmed;
        });
        setSelectedRunId(rid);
        if (!ev._dup) {
          const execTag = ev.execution_mode === 'child_session' ? ' [子会话真后台]' : '';
          const modeTag = ev.execution_mode === 'child_session'
            ? ''
            : (ev.input_mode === 'cdp' ? ' [CDP后台]' : (ev.input_mode === 'background_msg' ? ' [后台消息]' : ''));
          pushLog('info', `▶ 开始运行：${ev.flow_name || ev.flow_id}${execTag}${modeTag}${ev.dry_run ? '（试运行）' : ''}`, {
            run_id: rid, flow_id: ev.flow_id, flow_name: ev.flow_name,
          });
        }
        return;
      }
      if (ev.type === 'node_enter' && rid) {
        setRunsMap((prev) => {
          const cur = prev[rid];
          if (!cur) return prev;
          return {
            ...prev,
            [rid]: {
              ...cur,
              run: { ...cur.run, current_node: ev.node_id, title: ev.title || '' },
              nodeStates: { ...cur.nodeStates, [ev.node_id]: 'running' },
            },
          };
        });
        return;
      }
      if (ev.type === 'node_exit' && rid) {
        const failed = Boolean(ev.error || ev.port === 'failed');
        setRunsMap((prev) => {
          const cur = prev[rid];
          if (!cur) return prev;
          return {
            ...prev,
            [rid]: {
              ...cur,
              nodeStates: { ...cur.nodeStates, [ev.node_id]: failed ? 'error' : 'done' },
            },
          };
        });
        return;
      }
      if (ev.type === 'edge') {
        setActiveEdgeId(`${ev.source}-${ev.sourceHandle}-${ev.target}`);
        if (edgeTimerRef.current) clearTimeout(edgeTimerRef.current);
        edgeTimerRef.current = setTimeout(() => setActiveEdgeId(null), 500);
        return;
      }
      if (ev.type === 'variable' && rid) {
        setRunsMap((prev) => {
          const cur = prev[rid];
          if (!cur) return prev;
          return {
            ...prev,
            [rid]: { ...cur, vars: { ...cur.vars, [ev.name]: ev.value } },
          };
        });
        return;
      }
      if (ev.type === 'run_artifact' && rid && ev.artifact) {
        setRunsMap((prev) => {
          const cur = prev[rid];
          if (!cur) return prev;
          const nextArts = [...(cur.artifacts || []).slice(-499), ev.artifact];
          return {
            ...prev,
            [rid]: {
              ...cur,
              run: { ...cur.run, artifacts_count: nextArts.length },
              artifacts: nextArts,
            },
          };
        });
        return;
      }
      if (ev.type === 'log') {
        pushLog(ev.level || 'info', ev.message || '', {
          run_id: rid, flow_id: ev.flow_id, node_id: ev.node_id, kind: ev.kind,
        });
        return;
      }
      if (ev.type === 'paused' && rid) {
        setRunsMap((prev) => {
          const cur = prev[rid];
          if (!cur) return prev;
          return { ...prev, [rid]: { ...cur, run: { ...cur.run, status: 'paused' } } };
        });
        pushLog('warn', '⏸ 任务已暂停', { run_id: rid, flow_id: ev.flow_id });
        return;
      }
      if (ev.type === 'resumed' && rid) {
        setRunsMap((prev) => {
          const cur = prev[rid];
          if (!cur) return prev;
          return { ...prev, [rid]: { ...cur, run: { ...cur.run, status: 'running' } } };
        });
        pushLog('info', '▶ 任务已继续', { run_id: rid, flow_id: ev.flow_id });
        return;
      }
      if (ev.type === 'run_finished' && rid) {
        setRunsMap((prev) => {
          const cur = prev[rid];
          if (!cur) return prev;
          return {
            ...prev,
            [rid]: {
              ...cur,
              run: {
                ...cur.run,
                status: ev.status || 'success',
                error: ev.error || null,
                steps: ev.steps ?? cur.run.steps,
                finished_at: Date.now(),
                current_node: null,
              },
            },
          };
        });
        const lvl = ev.status === 'success' ? 'success' : (ev.status === 'stopped' ? 'warn' : 'error');
        pushLog(lvl, `■ 运行结束（${ev.status}，${ev.steps ?? 0} 步）${ev.error ? `：${ev.error}` : ''}`, {
          run_id: rid, flow_id: ev.flow_id,
        });
      }
    });
    return () => {
      disconnect();
      if (edgeTimerRef.current) clearTimeout(edgeTimerRef.current);
    };
  }, [pushLog]);

  const allRunEntries = useMemo(() => (
    Object.values(runsMap).sort((a, b) => (b.run?.started_at || 0) - (a.run?.started_at || 0))
  ), [runsMap]);

  const activeRuns = useMemo(() => (
    allRunEntries.filter((e) => ACTIVE_STATUSES.has(e.run?.status)).map((e) => e.run)
  ), [allRunEntries]);

  const runningFlowIds = useMemo(() => (
    new Set(activeRuns.map((r) => r.flow_id).filter(Boolean))
  ), [activeRuns]);

  const effectiveSelectedId = useMemo(() => {
    if (selectedRunId && runsMap[selectedRunId]) return selectedRunId;
    if (activeFlowId) {
      const match = allRunEntries.find((e) => e.run?.flow_id === activeFlowId);
      if (match) return match.run.run_id;
    }
    if (activeRuns.length) return activeRuns[0].run_id;
    return allRunEntries[0]?.run?.run_id || '';
  }, [selectedRunId, runsMap, activeFlowId, allRunEntries, activeRuns]);

  const focusedEntry = effectiveSelectedId ? runsMap[effectiveSelectedId] : null;
  const editorRunEntry = activeFlowId
    ? (allRunEntries.find((e) => e.run?.flow_id === activeFlowId && ACTIVE_STATUSES.has(e.run?.status))
      || allRunEntries.find((e) => e.run?.flow_id === activeFlowId)
      || focusedEntry)
    : focusedEntry;

  return {
    runsMap,
    allRunEntries,
    activeRuns,
    runningFlowIds,
    selectedRunId: effectiveSelectedId,
    setSelectedRunId,
    run: focusedEntry?.run || null,
    runStats: focusedEntry?.stats || null,
    runVars: focusedEntry?.vars || {},
    runArtifacts: focusedEntry?.artifacts || [],
    nodeStates: editorRunEntry?.nodeStates || {},
    editorRunStats: editorRunEntry?.stats || null,
    activeEdgeId,
    logs,
    reviewsVersion,
    collectionsVersion,
    agentTasksVersion,
    schedules,
    setSchedules,
    autoTasksSnapshot,
    setAutoTasksSnapshot,
    sidecars,
    setSidecars,
    childSessionStatus,
    setChildSessionStatus,
    demoRecorderStatus,
    setDemoRecorderStatus,
    pushLog,
    clearLogs,
  };
}
