import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { uid } from './helpers.js';
import { useLibrary } from './state/useLibrary.js';
import { useFlowEditor } from './state/useFlowEditor.js';
import { useRunEvents } from './state/useRunEvents.js';
import TitleBar from './components/layout/TitleBar.jsx';
import ActivityBar from './components/layout/ActivityBar.jsx';
import BottomPanel from './components/layout/BottomPanel.jsx';
import LibraryTree from './components/library/LibraryTree.jsx';
import ProjectModal from './components/library/ProjectModal.jsx';
import CreateFlowModal from './components/library/CreateFlowModal.jsx';
import Dashboard from './components/run/Dashboard.jsx';
import EditorToolbar from './components/editor/EditorToolbar.jsx';
import NodePalette from './components/editor/NodePalette.jsx';
import Inspector from './components/inspector/Inspector.jsx';
import ReviewPanel from './components/ai/ReviewPanel.jsx';
import AssetsPanel from './components/ai/AssetsPanel.jsx';
import CollectorPanel from './components/collector/CollectorPanel.jsx';

const AutoTasksWorkspace = lazy(() => import('./components/autotasks/AutoTasksWorkspace.jsx'));
const ChildSessionWorkspace = lazy(() => import('./components/session/ChildSessionWorkspace.jsx'));
const FlowCanvas = lazy(() => import('./components/editor/FlowCanvas.jsx'));
const CodeEditorPane = lazy(() => import('./components/editor/CodeEditorPane.jsx'));
const CustomNodeModal = lazy(() => import('./components/editor/CustomNodeModal.jsx'));
const AIChatDrawer = lazy(() => import('./components/ai/AIChatDrawer.jsx'));
const CollectorStudio = lazy(() => import('./components/collector/CollectorStudio.jsx'));
const ScreenshotModal = lazy(() => import('./components/common/ScreenshotModal.jsx'));
const SettingsModal = lazy(() => import('./components/settings/SettingsModal.jsx'));
const RouteStudioModal = lazy(() => import('./components/modals/RouteStudioModal.jsx'));
const DemoStudioModal = lazy(() => import('./components/modals/DemoStudioModal.jsx'));
const RunReportsModal = lazy(() => import('./components/modals/RunReportsModal.jsx'));
const EngineGuideModal = lazy(() => import('./components/modals/EngineGuideModal.jsx'));

function LazyFallback() {
  return (
    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--muted)', fontSize: 13 }}>
      正在加载模块…
    </div>
  );
}

function AppShell() {
  const [theme, setTheme] = useState(() => localStorage.getItem('meo_theme_pref') || 'light');
  const [mode, setMode] = useState('autotasks'); // 'autotasks' | 'dashboard' | 'editor' | 'child_session'
  const [pinnedMainFlowId, setPinnedMainFlowId] = useState('');
  const [editorView, setEditorView] = useState('canvas'); // 'canvas' | 'dsl'
  const [sideTab, setSideTab] = useState('library'); // 'library' | 'nodes' | 'collector' | 'assets' | 'reviews'
  const [sideCollapsed, setSideCollapsed] = useState(true);
  const [bottomCollapsed, setBottomCollapsed] = useState(false);
  const [inspectorTab, setInspectorTab] = useState('flow');
  const [showAI, setShowAI] = useState(false);
  const [aiWizardMode, setAiWizardMode] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [showRouteStudio, setShowRouteStudio] = useState(false);
  const [showDemoStudio, setShowDemoStudio] = useState(false);
  const [artifactsModal, setArtifactsModal] = useState(null); // null | { runId? }
  const [shotState, setShotState] = useState(null); // null | { onPickRegion? }
  const [collectorModal, setCollectorModal] = useState(null); // null | { collectionId? }
  const [projectModal, setProjectModal] = useState(null); // null | { project? }
  const [createFlowModal, setCreateFlowModal] = useState(null); // null | { project, folder, kind }
  const [customNodeModal, setCustomNodeModal] = useState(null); // null | { nodeDef? }

  const [nodeTypes, setNodeTypes] = useState([]);
  const [metaMap, setMetaMap] = useState({});
  const [assets, setAssets] = useState([]);
  const [windows, setWindows] = useState([]);
  const [config, setConfig] = useState(null);
  const [health, setHealth] = useState(null);
  const [toasts, setToasts] = useState([]);

  const toast = useCallback((message, type = 'info') => {
    const id = uid('toast');
    setToasts((prev) => [...prev.slice(-2), { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3600);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('meo_theme_pref', theme); } catch { /* ignore */ }
  }, [theme]);

  const lib = useLibrary({ toast });
  const editor = useFlowEditor({ metaMap, toast, onLibraryRefresh: lib.refreshLibrary });

  const refreshNodeTypes = useCallback(async () => {
    try {
      const nt = await api.nodeTypes();
      const list = nt.types || [];
      setNodeTypes(list);
      setMetaMap(Object.fromEntries(list.map((m) => [m.type, m])));
    } catch { /* ignore */ }
  }, []);

  const refreshAssets = useCallback(async () => {
    try { const r = await api.assets(); setAssets(r.assets || []); } catch { /* ignore */ }
  }, []);

  const runEv = useRunEvents({
    activeFlowId: editor.flow?.id || '',
    onLibraryChange: () => { void lib.refreshLibrary(); },
    onFlowRemoteUpdate: (fid) => {
      if (editor.flow?.id === fid) void editor.reloadCurrentFlow();
    },
    onReviewUpdated: (rev) => {
      if (rev?.status === 'done') toast(`AI 运行审查完成：${rev.decision || '已生成报告'}`, 'info');
      else if (rev?.status === 'awaiting_agent') toast(`已生成审查任务包，等待本机 Agent 审查`, 'warn');
    },
    onNodeTypesUpdated: () => { void refreshNodeTypes(); },
    onHotkeyTriggered: (ev) => {
      if (ev?.detail) toast(`⌨ ${ev.combo || ev.action}：${ev.detail}`, 'warn');
    },
    onConfigUpdated: (cfg) => {
      if (cfg) setConfig(cfg);
    },
    onAssetsUpdated: () => { void refreshAssets(); },
  });

  const refreshWindows = useCallback(async () => {
    try { const r = await api.windows(); setWindows(r.windows || []); } catch { /* ignore */ }
  }, []);

  const refreshConfig = useCallback(async () => {
    try {
      const [cfg, h] = await Promise.all([api.config(), api.health()]);
      setConfig(cfg);
      setHealth(h);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const [nt, ast, win, cfg, h, sch, ats, cs, ds] = await Promise.all([
          api.nodeTypes(), api.assets(), api.windows(), api.config(), api.health(),
          api.schedules().catch(() => ({ schedules: [] })),
          api.autoTasks().catch(() => ({ tasks: [], active_executions: [], pending_shutdown: null })),
          api.childSessionStatus().catch(() => null),
          api.demoStatus().catch(() => null),
        ]);
        const list = nt.types || [];
        setNodeTypes(list);
        setMetaMap(Object.fromEntries(list.map((m) => [m.type, m])));
        setAssets(ast.assets || []);
        setWindows(win.windows || []);
        setConfig(cfg);
        setHealth(h);
        if (Array.isArray(sch?.schedules)) runEv.setSchedules(sch.schedules);
        if (Array.isArray(ats?.tasks)) runEv.setAutoTasksSnapshot(ats);
        if (cs) runEv.setChildSessionStatus(cs);
        if (ds?.status) runEv.setDemoRecorderStatus(ds.status);
      } catch (e) {
        toast(`初始化失败：${e.message}`, 'error');
      }
    })();
  }, [toast]);

  useEffect(() => {
    const desk = window.meoDesktop;
    if (!desk?.onUpdateState) return undefined;
    let notifiedVer = '';
    return desk.onUpdateState((st) => {
      if (st?.status === 'available' && st.latestVersion && st.latestVersion !== notifiedVer) {
        notifiedVer = st.latestVersion;
        toast(`发现新版本 v${st.latestVersion}，可在「设置 → 更新与关于」中下载安装`, 'info');
      } else if (st?.status === 'downloaded' && st.latestVersion) {
        toast(`新版本 v${st.latestVersion} 已下载完成，可在「设置 → 更新与关于」中一键重启安装`, 'success');
      }
    });
  }, [toast]);

  useEffect(() => {
    const curProj = lib.projects.find((p) => p.id === lib.selectedProjectId);
    void api.setDemoContext({
      project: lib.selectedProjectId || 'global',
      window_title: editor.flow?.target?.window_title || curProj?.window_title || '',
    }).catch(() => {});
  }, [lib.selectedProjectId, lib.projects, editor.flow?.target?.window_title]);

  useEffect(() => {
    if (editor.selectedNode) setInspectorTab('node');
  }, [editor.selectedNode?.id]);

  // Frontend keyboard fallback for hotkeys (complements OS-level winhelper polling)
  useEffect(() => {
    const hk = config?.settings?.hotkeys;
    if (!hk || hk.enabled === false) return undefined;
    const parseCombo = (str) => {
      const parts = String(str || '').split('+').map((s) => s.trim().toLowerCase()).filter(Boolean);
      if (!parts.length) return null;
      const spec = { ctrl: false, alt: false, shift: false, main: '' };
      for (const p of parts) {
        if (p === 'ctrl' || p === 'control') spec.ctrl = true;
        else if (p === 'alt') spec.alt = true;
        else if (p === 'shift') spec.shift = true;
        else spec.main = p;
      }
      return spec.main ? spec : null;
    };
    const bindings = [
      { action: 'toggle_pause', combo: hk.toggle_pause, spec: parseCombo(hk.toggle_pause) },
      { action: 'stop_active', combo: hk.stop_active, spec: parseCombo(hk.stop_active) },
      { action: 'stop_all', combo: hk.stop_all, spec: parseCombo(hk.stop_all) },
    ].filter((b) => b.spec);
    if (!bindings.length) return undefined;

    let lastFiredAt = 0;
    const onKeyDown = (e) => {
      if (window.__meoRecordingHotkey) return;
      if (runEv.activeRuns.length === 0) return;
      const keyNorm = (e.key === ' ' ? 'space' : String(e.key || '')).toLowerCase();
      const isFKey = /^f([1-9]|1[0-9]|2[0-4])$/.test(keyNorm);
      const tag = (e.target?.tagName || '').toLowerCase();
      const isEditable = tag === 'input' || tag === 'textarea' || e.target?.isContentEditable;
      if (isEditable && !isFKey) return;

      for (const b of bindings) {
        if (
          keyNorm === b.spec.main
          && Boolean(e.ctrlKey) === b.spec.ctrl
          && Boolean(e.altKey) === b.spec.alt
          && Boolean(e.shiftKey) === b.spec.shift
        ) {
          const nowTs = Date.now();
          if (nowTs - lastFiredAt < 250) return;
          lastFiredAt = nowTs;
          e.preventDefault();
          void api.triggerHotkey(b.action, b.combo);
          return;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [config?.settings?.hotkeys, runEv.activeRuns.length]);

  const openCollector = useCallback((collectionId = '') => {
    const opts = {
      collectionId: collectionId || '',
      projectId: lib.selectedProjectId || 'global',
      flowId: editor.flow?.id || '',
      windowTitle: editor.flow?.target?.window_title || '',
    };
    if (window.meoDesktop?.openCollectorWindow) {
      void window.meoDesktop.openCollectorWindow(opts);
      return;
    }
    // Browser fallback: open standalone popup window; if blocked, show spacious fullscreen overlay
    const q = new URLSearchParams({ view: 'collector' });
    if (opts.collectionId) q.set('collection', opts.collectionId);
    if (opts.projectId) q.set('project', opts.projectId);
    if (opts.flowId) q.set('flow', opts.flowId);
    if (opts.windowTitle) q.set('window', opts.windowTitle);
    const popup = window.open(
      `${window.location.origin}/?${q.toString()}`,
      'meo_collector_studio',
      'width=1520,height=920,resizable=yes,scrollbars=no',
    );
    if (popup) {
      popup.focus();
      return;
    }
    setCollectorModal({ collectionId: opts.collectionId });
  }, [lib.selectedProjectId, editor.flow]);

  const selectedProject = useMemo(
    () => lib.projects.find((p) => p.id === lib.selectedProjectId) || lib.projects[0] || null,
    [lib.projects, lib.selectedProjectId],
  );

  const handleOpenFlow = useCallback(async (flowId) => {
    const opened = await editor.openFlow(flowId);
    if (opened) {
      setMode('editor');
      setInspectorTab('flow');
      if (opened.project) lib.setSelectedProjectId(opened.project);
    }
  }, [editor, lib]);

  const handleSelectLibraryFlow = useCallback(async (flowSummary) => {
    if (!flowSummary?.id) return;
    if (flowSummary.kind === 'main') {
      if (flowSummary.project) lib.setSelectedProjectId(flowSummary.project);
      setPinnedMainFlowId(flowSummary.id);
      setMode('dashboard');
      return;
    }
    await handleOpenFlow(flowSummary.id);
  }, [lib, handleOpenFlow]);

  const handleOpenRunLogs = useCallback((runId = '') => {
    const rid = String(runId || '').trim();
    if (rid) {
      runEv.setSelectedRunId(rid);
      setBottomCollapsed(false);
    }
    setArtifactsModal({ runId: rid });
  }, [runEv]);

  const handleToggleChildPreview = useCallback(async () => {
    const st = runEv.childSessionStatus;
    const online = Boolean(st?.connected || st?.rdpConnected || st?.agentConnected);
    if (!online) {
      toast('子会话尚未连接，请先在「子会话」页面连接或启动子会话任务', 'warn');
      setMode('child_session');
      setSideCollapsed(true);
      return;
    }
    try {
      const nextShow = !Boolean(st?.previewVisible);
      const res = await api.setChildSessionPreview(nextShow);
      if (res?.status) runEv.setChildSessionStatus(res.status);
    } catch (e) {
      toast(`切换子会话预览失败：${e.message}`, 'error');
    }
  }, [runEv, toast]);

  const handleCreateFlow = useCallback(({ project, folder = '', kind = 'main' } = {}) => {
    setCreateFlowModal({
      project: project || lib.selectedProjectId || 'global',
      folder: folder || '',
      kind: kind || 'main',
    });
  }, [lib.selectedProjectId]);

  const handleSubmitCreateFlow = useCallback(async (payload) => {
    try {
      const res = await api.createFlow(payload);
      await lib.refreshLibrary();
      await handleOpenFlow(res.flow.id);
      toast(`已创建「${res.flow.name}」`, 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
  }, [lib, handleOpenFlow, toast]);

  const handleRunFlow = useCallback(async (flowId, { dryRun = false, options = {}, params = {}, inputMode = '', executionMode = '' } = {}) => {
    try {
      if (editor.flow?.id === flowId && editor.dirty) await editor.saveFlow();
      await api.runFlow(flowId, {
        dry_run: dryRun,
        options,
        params,
        input_mode: inputMode || undefined,
        execution_mode: executionMode || undefined,
      });
      setBottomCollapsed(false);
    } catch (e) {
      toast(e.message, 'error');
    }
  }, [editor, toast]);

  const handleRequestReview = useCallback(async (flowId, runId = '') => {
    const fid = flowId || runEv.run?.flow_id || editor.flow?.id;
    if (!fid) { toast('当前没有可审查的任务流', 'warn'); return; }
    setSideTab('reviews');
    setSideCollapsed(false);
    try {
      const bridgeCfg = config?.agent_bridge || {};
      const res = await api.requestReview({
        flow_id: fid,
        run_id: runId || runEv.run?.run_id || '',
        reason: '用户手动请求审查',
        dispatch: (bridgeCfg.mode || 'local_agent') === 'local_agent',
        delivery: bridgeCfg.default_delivery || 'window_paste',
        agent_id: bridgeCfg.target_agent_id || '',
      });
      if (res.review?.status === 'awaiting_agent') {
        toast(res.review.dispatch_message || '已打包现场推送给本机 Agent 审查', 'success');
      } else if (!res.ok) {
        toast(res.review?.diagnosis || '审查失败', 'warn');
      }
    } catch (e) {
      toast(e.message, 'error');
    }
  }, [runEv.run, editor.flow, config, toast]);

  const handleDuplicateFlow = useCallback(async (id) => {
    try {
      const res = await api.duplicateFlow(id);
      await lib.refreshLibrary();
      toast(`已复制为「${res.flow.name}」`, 'success');
    } catch (e) { toast(e.message, 'error'); }
  }, [lib, toast]);

  const handleDeleteFlow = useCallback(async (id, name) => {
    if (!window.confirm(`确定删除任务流「${name}」？此操作不可撤销。`)) return;
    try {
      await api.deleteFlow(id);
      if (editor.flow?.id === id) editor.closeTab(id);
      await lib.refreshLibrary();
      toast('已删除任务流', 'info');
    } catch (e) { toast(e.message, 'error'); }
  }, [editor, lib, toast]);

  const handleRunScheduleNow = useCallback(async (sid) => {
    try {
      const r = await api.runScheduleNow(sid);
      if (Array.isArray(r?.schedules)) runEv.setSchedules(r.schedules);
      toast('已立即触发定时任务', 'success');
    } catch (e) { toast(e.message, 'error'); }
  }, [runEv, toast]);

  const handleCancelSchedule = useCallback(async (sid) => {
    try {
      const r = await api.cancelSchedule(sid);
      if (Array.isArray(r?.schedules)) runEv.setSchedules(r.schedules);
      toast('已取消定时任务', 'info');
    } catch (e) { toast(e.message, 'error'); }
  }, [runEv, toast]);

  const handleCancelAllSchedules = useCallback(async () => {
    const pend = (runEv.schedules || []).filter((s) => s.status === 'pending');
    for (const s of pend) {
      try {
        const r = await api.cancelSchedule(s.id);
        if (Array.isArray(r?.schedules)) runEv.setSchedules(r.schedules);
      } catch { /* ignore */ }
    }
    toast(`已取消全部 ${pend.length} 个定时任务`, 'info');
  }, [runEv, toast]);

  const handleSyncApCatalog = useCallback(async (productsPath = '') => {
    try {
      const r = await api.syncApCatalog(productsPath ? { products_path: productsPath } : {});
      await lib.refreshLibrary();
      await refreshConfig();
      toast(`已从静态表同步产物清单（更新 ${r.updated_flows || 0} 条任务流）`, 'success');
      return r;
    } catch (e) {
      toast(e.message, 'error');
      return null;
    }
  }, [lib, refreshConfig, toast]);

  const handleOpenApCatalog = useCallback(async (productsPath = '') => {
    try {
      const r = await api.openApCatalog(productsPath ? { products_path: productsPath } : {});
      toast(r?.exists ? `已打开文件位置：${r.path}` : `未找到该文件，已打开所在目录`, r?.exists ? 'info' : 'warn');
    } catch (e) { toast(e.message, 'error'); }
  }, [toast]);

  const handleSaveApCatalogPath = useCallback(async (productsPath = '') => {
    const clean = String(productsPath || '').trim() || 'ap_products_catalog.csv';
    try {
      await api.saveConfig({ settings: { ap_products_catalog_path: clean } });
      await refreshConfig();
      toast(`已保存静态产物表路径：${clean}`, 'success');
    } catch (e) { toast(e.message, 'error'); }
  }, [refreshConfig, toast]);

  const handleExportBundle = useCallback(async ({ flow_id = '', project_id = '', name = '' } = {}) => {
    try {
      const bundle = await api.exportBundle({ flow_id, project_id, name });
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const safeFile = String(name || flow_id || project_id || 'bundle').replace(/[\\/:*?"<>|]/g, '_');
      a.href = url;
      a.download = `${safeFile}.meobundle.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      const s = bundle.summary || {};
      toast(`已导出资源包（${s.flows || 0} 流 / ${s.custom_nodes || 0} 自定义节点 / ${s.assets || 0} 素材 / ${s.data_files || 0} 数据文件 / ${s.sidecars || 0} 本地服务）`, 'success');
    } catch (e) {
      toast(`导出资源包失败：${e.message}`, 'error');
    }
  }, [toast]);

  const handleImportBundle = useCallback(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.meobundle.json';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const bundle = JSON.parse(text);
        const res = await api.importBundle({ bundle, conflict: 'upgrade_preserve_user' });
        await lib.refreshLibrary();
        await refreshNodeTypes();
        await refreshAssets();
        const imp = res.imported || {};
        const preservedNote = res.preserved_user_configs > 0 ? `（无损保留 ${res.preserved_user_configs} 项本地配置）` : '';
        const warnNote = Array.isArray(res.dependency_warnings) && res.dependency_warnings.length > 0
          ? `；${res.dependency_warnings.length} 项依赖提醒`
          : '';
        toast(`已导入资源包：${(imp.flows || []).length} 流 / ${(imp.custom_nodes || []).length} 节点 / ${(imp.assets || []).length} 素材 / ${(imp.data_files || []).length} 数据 / ${(imp.sidecars || []).length} 服务${preservedNote}${warnNote}`, warnNote ? 'warn' : 'success');
      } catch (e) {
        toast(`导入资源包失败：${e.message}`, 'error');
      }
    };
    input.click();
  }, [lib, refreshNodeTypes, refreshAssets, toast]);

  const pendingSchedulesCount = useMemo(() => {
    const legacyPending = (runEv.schedules || []).filter((s) => s.status === 'pending').length;
    const autoEnabled = (runEv.autoTasksSnapshot?.tasks || []).filter((t) => t.enabled).length;
    return legacyPending + autoEnabled;
  }, [runEv.schedules, runEv.autoTasksSnapshot]);

  return (
    <div className="app-shell">
      <TitleBar
        projects={lib.projects}
        selectedProjectId={lib.selectedProjectId}
        onSelectProject={(id) => lib.setSelectedProjectId(id)}
        mode={mode}
        onChangeMode={(m) => {
          setMode(m);
          if (m === 'autotasks' || m === 'child_session') {
            setSideCollapsed(true);
          } else if (m === 'dashboard' || m === 'editor') {
            setSideCollapsed(false);
          }
          if (m === 'editor' && !editor.flow) {
            const first = lib.flows.find((f) => f.project === lib.selectedProjectId) || lib.flows[0];
            if (first) void editor.openFlow(first.id);
          }
        }}
        run={runEv.run}
        activeRuns={runEv.activeRuns}
        runStats={runEv.runStats}
        onPause={(rid) => api.pauseRun(rid || runEv.run?.run_id)}
        onResume={(rid) => api.resumeRun(rid || runEv.run?.run_id)}
        onStop={(rid) => api.stopRun(rid || runEv.run?.run_id)}
        onStopAll={() => api.stopAllRuns()}
        onRequestReview={() => handleRequestReview()}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        showAI={showAI}
        onToggleAI={() => { setAiWizardMode(false); setShowAI((v) => !v); }}
        onOpenCollector={() => openCollector('')}
        onOpenRouteStudio={() => setShowRouteStudio(true)}
        onOpenDemoStudio={() => setShowDemoStudio(true)}
        demoRecorderStatus={runEv.demoRecorderStatus}
        onOpenArtifacts={(rid) => handleOpenRunLogs(typeof rid === 'string' ? rid : (runEv.selectedRunId || ''))}
        artifactBadgeCount={runEv.runArtifacts?.length || 0}
        onOpenGuide={() => setShowGuide(true)}
        onOpenSettings={() => setShowSettings(true)}
        hotkeys={config?.settings?.hotkeys}
        schedules={runEv.schedules}
        autoTasksSnapshot={runEv.autoTasksSnapshot}
        onOpenAutoTasks={() => { setMode('autotasks'); setSideCollapsed(true); }}
        onCancelSchedule={handleCancelSchedule}
        childSessionStatus={runEv.childSessionStatus}
        onToggleChildPreview={handleToggleChildPreview}
      />

      <div className="workspace">
        <ActivityBar
          mode={mode}
          activeTab={sideTab}
          collapsed={sideCollapsed}
          onSelectAutoTasks={() => { setMode('autotasks'); setSideCollapsed(true); }}
          onSelectChildSession={() => { setMode('child_session'); setSideCollapsed(true); }}
          onSelectTab={setSideTab}
          onToggleCollapse={() => setSideCollapsed((c) => !c)}
          pendingSchedules={pendingSchedulesCount}
          childSessionConnected={Boolean(runEv.childSessionStatus?.connected || runEv.childSessionStatus?.rdpConnected)}
        />

        {!sideCollapsed && (
          <aside className="side-panel">
            {sideTab === 'library' && (
              <LibraryTree
                projects={lib.projects}
                flows={lib.flows}
                selectedProjectId={lib.selectedProjectId}
                activeFlowId={mode === 'dashboard' ? (pinnedMainFlowId || editor.flow?.id) : editor.flow?.id}
                runningFlowId={['running', 'paused'].includes(runEv.run?.status) ? runEv.run.flow_id : ''}
                runningFlowIds={runEv.runningFlowIds}
                onSelectProject={lib.setSelectedProjectId}
                onOpenFlow={handleOpenFlow}
                onSelectFlow={handleSelectLibraryFlow}
                onCreateProject={() => setProjectModal({ project: null })}
                onEditProject={(proj, patch, silent) => {
                  if (silent && patch) return lib.updateProject(proj, patch);
                  setProjectModal({ project: proj });
                  return undefined;
                }}
                onCreateFlow={handleCreateFlow}
                onDuplicateFlow={handleDuplicateFlow}
                onDeleteFlow={handleDeleteFlow}
                onMoveFlow={lib.moveFlow}
                onRunFlow={(id) => handleRunFlow(id)}
                onOpenAIGenerator={() => { setAiWizardMode(true); setShowAI(true); }}
                onExportBundle={handleExportBundle}
                onImportBundle={handleImportBundle}
              />
            )}
            {sideTab === 'nodes' && (
              <NodePalette
                nodeTypes={nodeTypes}
                onAddNode={(type) => {
                  if (!editor.flow) { toast('请先在编辑器打开一个任务流', 'warn'); return; }
                  setMode('editor');
                  setEditorView('canvas');
                  editor.addNodeAt(type, { x: 280, y: 200 });
                }}
                onCreateCustomNode={() => setCustomNodeModal({ nodeDef: null })}
                onEditCustomNode={(m) => setCustomNodeModal({ nodeDef: m })}
                onDeleteCustomNode={async (m) => {
                  if (!window.confirm(`确定删除自定义节点「${m.title}」(${m.type})？`)) return;
                  try {
                    await api.deleteCustomNode(m.type);
                    await refreshNodeTypes();
                    toast('已删除自定义节点', 'info');
                  } catch (e) { toast(e.message, 'error'); }
                }}
              />
            )}
            {sideTab === 'collector' && (
              <CollectorPanel
                projectId={lib.selectedProjectId}
                collectionsVersion={runEv.collectionsVersion}
                onOpenCollector={(cid) => openCollector(cid || '')}
                onAssetsChanged={() => { void refreshAssets(); }}
                toast={toast}
              />
            )}
            {sideTab === 'assets' && (
              <AssetsPanel
                assets={assets}
                onRefresh={refreshAssets}
                onOpenScreenshot={() => setShotState({})}
                onOpenCollector={() => openCollector('')}
                toast={toast}
              />
            )}
            {sideTab === 'reviews' && (
              <ReviewPanel
                activeFlowId={editor.flow?.id || runEv.run?.flow_id || ''}
                activeRunId={runEv.run?.run_id || ''}
                reviewsVersion={runEv.reviewsVersion}
                config={config}
                onApplied={() => { void editor.reloadCurrentFlow(); void lib.refreshLibrary(); }}
                toast={toast}
              />
            )}
          </aside>
        )}

        <div className="center-column">
          <div className="main-area">
            {mode === 'dashboard' ? (
              <Dashboard
                project={selectedProject}
                flows={lib.flows}
                run={runEv.run}
                runsMap={runEv.runsMap}
                activeRuns={runEv.activeRuns}
                runningFlowIds={runEv.runningFlowIds}
                selectedRunId={runEv.selectedRunId}
                onSelectRun={runEv.setSelectedRunId}
                runStats={runEv.runStats}
                runVars={runEv.runVars}
                reviewsVersion={runEv.reviewsVersion}
                schedules={runEv.schedules}
                onRunScheduleNow={handleRunScheduleNow}
                onCancelSchedule={handleCancelSchedule}
                onCancelAllSchedules={handleCancelAllSchedules}
                onOpenSchedulesTab={() => { setMode('autotasks'); setSideCollapsed(true); }}
                config={config}
                onSyncApCatalog={handleSyncApCatalog}
                onOpenApCatalog={handleOpenApCatalog}
                onSaveApCatalogPath={handleSaveApCatalogPath}
                onRunFlow={handleRunFlow}
                onPause={(rid) => api.pauseRun(rid || runEv.run?.run_id)}
                onResume={(rid) => api.resumeRun(rid || runEv.run?.run_id)}
                onStop={(rid) => api.stopRun(rid || runEv.run?.run_id)}
                onStopAll={() => api.stopAllRuns()}
                onRequestReview={handleRequestReview}
                onOpenFlow={handleOpenFlow}
                onCreateFlow={handleCreateFlow}
                onOpenAIGenerator={() => { setAiWizardMode(true); setShowAI(true); }}
                onOpenReviewsTab={() => { setSideTab('reviews'); setSideCollapsed(false); }}
                pinnedFlowId={pinnedMainFlowId}
                childSessionStatus={runEv.childSessionStatus}
                onOpenChildSession={() => { setMode('child_session'); setSideCollapsed(true); }}
                onToggleChildPreview={handleToggleChildPreview}
                onOpenRunLogs={handleOpenRunLogs}
                toast={toast}
              />
            ) : mode === 'autotasks' ? (
              <AutoTasksWorkspace
                snapshot={runEv.autoTasksSnapshot}
                onSnapshotChange={runEv.setAutoTasksSnapshot}
                schedules={runEv.schedules}
                onRunScheduleNow={handleRunScheduleNow}
                onCancelSchedule={handleCancelSchedule}
                onCancelAllSchedules={handleCancelAllSchedules}
                projects={lib.projects}
                flows={lib.flows}
                onOpenRunLogs={handleOpenRunLogs}
                childSessionStatus={runEv.childSessionStatus}
                onOpenChildSession={() => { setMode('child_session'); setSideCollapsed(true); }}
                onToggleChildPreview={handleToggleChildPreview}
                toast={toast}
              />
            ) : mode === 'child_session' ? (
              <ChildSessionWorkspace
                status={runEv.childSessionStatus}
                onStatusChange={runEv.setChildSessionStatus}
                toast={toast}
              />
            ) : (
              <div className="editor-area">
                <EditorToolbar
                  flow={editor.flow}
                  openTabs={editor.openTabs}
                  editorView={editorView}
                  onChangeEditorView={setEditorView}
                  dirty={editor.dirty}
                  saving={editor.saving}
                  savedAt={editor.savedAt}
                  validation={editor.validation}
                  onSelectTab={(id) => { setEditorView('canvas'); editor.openFlow(id); }}
                  onCloseTab={editor.closeTab}
                  onSave={() => editor.saveFlow({ force: true })}
                  onAutoLayout={editor.runAutoLayout}
                  onValidate={editor.validateCurrent}
                  onOpenScreenshot={() => setShotState({})}
                  onFitView={() => editor.fitSoon(10)}
                  onRun={(id, opts) => handleRunFlow(id, opts)}
                  childSessionStatus={runEv.childSessionStatus}
                />
                <div className="editor-body">
                  {editor.flow ? (
                    editor.flow.mode === 'script' ? (
                      <CodeEditorPane
                        flow={editor.flow}
                        mode="script"
                        onChangeScript={(script) => editor.updateFlowFields({ script })}
                        toast={toast}
                      />
                    ) : editorView === 'dsl' ? (
                      <CodeEditorPane
                        flow={editor.flow}
                        mode="dsl"
                        onAppliedDsl={(f) => {
                          setEditorView('canvas');
                          void editor.openFlow(f.id, { skipSave: true, shouldFit: true });
                        }}
                        toast={toast}
                      />
                    ) : (
                      <FlowCanvas
                        nodes={editor.nodes}
                        edges={editor.edges}
                        nodesMap={editor.nodesMap}
                        metaMap={metaMap}
                        nodeStates={runEv.nodeStates}
                        runStats={runEv.editorRunStats || runEv.runStats}
                        activeEdgeId={runEv.activeEdgeId}
                        theme={theme}
                        onNodesChange={editor.onNodesChange}
                        onEdgesChange={editor.onEdgesChange}
                        onConnect={editor.onConnect}
                        onSelectionChange={editor.handleSelectionChange}
                        onDropNode={(type, pos) => editor.addNodeAt(type, pos)}
                        onDropSubflow={(sub, pos) => editor.addNodeAt('control.subflow', pos, { flowId: sub.id }, `调用：${sub.name}`)}
                        onInit={editor.handleInit}
                        isValidConnection={editor.isValidConnection}
                        onPaneClick={editor.handlePaneClick}
                      />
                    )
                  ) : (
                    <div className="empty-canvas">请从左侧任务库选择一个任务流，或新建任务流开始编排。</div>
                  )}

                  <Inspector
                    tab={inspectorTab}
                    onChangeTab={setInspectorTab}
                    selectedNode={editor.selectedNode}
                    flow={editor.flow}
                    edges={editor.edges}
                    projects={lib.projects}
                    flows={lib.flows}
                    windows={windows}
                    assets={assets}
                    providers={config?.providers || []}
                    validation={editor.validation}
                    onUpdateNode={editor.updateNodeData}
                    onDeleteNode={editor.deleteSelected}
                    onUpdateFlow={editor.updateFlowFields}
                    onRefreshWindows={refreshWindows}
                    onRestoredFlow={(f, v) => { void editor.openFlow(f.id, { skipSave: true, shouldFit: false }); }}
                    onFocusNode={editor.focusNode}
                    onPickRegion={(cb) => setShotState({ onPickRegion: cb })}
                    toast={toast}
                  />
                </div>
              </div>
            )}
          </div>

          <BottomPanel
            collapsed={bottomCollapsed}
            onToggleCollapse={() => setBottomCollapsed((c) => !c)}
            logs={runEv.logs}
            onClearLogs={runEv.clearLogs}
            allRunEntries={runEv.allRunEntries}
            selectedRunId={runEv.selectedRunId}
            onSelectRun={runEv.setSelectedRunId}
            runStats={runEv.runStats}
            runVars={runEv.runVars}
            runArtifacts={runEv.runArtifacts}
            onOpenArtifactsGallery={handleOpenRunLogs}
            onFocusNode={(nid) => { setMode('editor'); editor.focusNode(nid); }}
          />
        </div>

        <Suspense fallback={<LazyFallback />}>
        {showAI && (
          <AIChatDrawer
            open={showAI}
            initialWizard={aiWizardMode}
            onClose={() => setShowAI(false)}
            flow={editor.flow}
            projects={lib.projects}
            selectedProjectId={lib.selectedProjectId}
            config={config}
            collectionsVersion={runEv.collectionsVersion}
            agentTasksVersion={runEv.agentTasksVersion}
            onFlowUpdated={(fid) => {
              if (editor.flow?.id === fid) void editor.reloadCurrentFlow();
              else void handleOpenFlow(fid);
            }}
            onLibraryRefresh={lib.refreshLibrary}
            onOpenCollector={(cid) => openCollector(cid || '')}
            ensureSaved={() => editor.saveFlow()}
            aiStatus={health?.ai}
            onOpenSettings={() => setShowSettings(true)}
            toast={toast}
          />
        )}
        </Suspense>
      </div>

      {projectModal && (
        <ProjectModal
          project={projectModal.project}
          windows={windows}
          onClose={() => setProjectModal(null)}
          onSave={(payload) => (projectModal.project?.id
            ? lib.updateProject(projectModal.project.id, payload)
            : lib.createProject(payload))}
          onDelete={lib.deleteProject}
        />
      )}

      {createFlowModal && (
        <CreateFlowModal
          open
          initialProject={createFlowModal.project}
          initialFolder={createFlowModal.folder}
          initialKind={createFlowModal.kind}
          initialRecipeId={createFlowModal.recipeId || ''}
          projects={lib.projects}
          onClose={() => setCreateFlowModal(null)}
          onSubmit={handleSubmitCreateFlow}
        />
      )}

      <Suspense fallback={null}>
        {customNodeModal && (
          <CustomNodeModal
            nodeDef={customNodeModal.nodeDef}
            onClose={() => setCustomNodeModal(null)}
            onSaved={() => { void refreshNodeTypes(); }}
            toast={toast}
          />
        )}

        {shotState && (
          <ScreenshotModal
            flow={editor.flow}
            windows={windows}
            onClose={() => setShotState(null)}
            onSaved={() => { void refreshAssets(); }}
            onPickRegion={shotState.onPickRegion}
            onRefreshWindows={refreshWindows}
            toast={toast}
          />
        )}

        {collectorModal && (
          <div className="collector-fallback-overlay">
            <CollectorStudio
              standalone={false}
              initialCollectionId={collectorModal.collectionId || ''}
              initialProjectId={lib.selectedProjectId}
              initialFlowId={editor.flow?.id || ''}
              initialWindowTitle={editor.flow?.target?.window_title || ''}
              onClose={() => setCollectorModal(null)}
            />
          </div>
        )}

        {artifactsModal && (
          <RunReportsModal
            initialRunId={artifactsModal.runId || ''}
            projects={lib.projects}
            flows={lib.flows}
            selectedProjectId={lib.selectedProjectId}
            onClose={() => setArtifactsModal(null)}
            toast={toast}
          />
        )}

        {showRouteStudio && (
          <RouteStudioModal
            windows={windows}
            projects={lib.projects}
            flows={lib.flows}
            selectedProjectId={lib.selectedProjectId}
            selectedFlowId={editor.flow?.id || ''}
            defaultWindowTitle={editor.flow?.target?.window_title || ''}
            onRefreshWindows={refreshWindows}
            onClose={() => setShowRouteStudio(false)}
            toast={toast}
          />
        )}

        {showDemoStudio && (
          <DemoStudioModal
            windows={windows}
            projects={lib.projects}
            selectedProjectId={lib.selectedProjectId}
            defaultWindowTitle={editor.flow?.target?.window_title || lib.projects.find((p) => p.id === lib.selectedProjectId)?.window_title || ''}
            hotkey={config?.settings?.hotkeys?.toggle_demo_record || 'F8'}
            liveStatus={runEv.demoRecorderStatus}
            onRefreshWindows={refreshWindows}
            onClose={() => setShowDemoStudio(false)}
            toast={toast}
          />
        )}

        {showGuide && (
          <EngineGuideModal
            onClose={() => setShowGuide(false)}
            onCreateFromRecipe={(rid) => setCreateFlowModal({
              project: lib.selectedProjectId || 'global',
              folder: '',
              kind: 'main',
              recipeId: rid,
            })}
            toast={toast}
          />
        )}

        {showSettings && (
          <SettingsModal
            config={config}
            health={health}
            windows={windows}
            onClose={() => setShowSettings(false)}
            onSave={async (payload) => {
              await api.saveConfig(payload);
              await refreshConfig();
            }}
            toast={toast}
          />
        )}
      </Suspense>

      <div className="toast-stack">
        {toasts.map((t) => <div key={t.id} className={`toast ${t.type}`}>{t.message}</div>)}
      </div>
    </div>
  );
}

export default function App() {
  return (
    <Suspense fallback={<LazyFallback />}>
      <AppShell />
    </Suspense>
  );
}
