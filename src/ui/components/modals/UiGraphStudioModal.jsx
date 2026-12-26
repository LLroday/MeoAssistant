import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ReactFlow, ReactFlowProvider, Background, BackgroundVariant, Controls, MiniMap, SelectionMode, useReactFlow,
} from '@xyflow/react';
import {
  X, Network, Circle, Square, Plus, Trash2, Save, RefreshCw, ShieldCheck, Navigation, Camera,
  CornerUpLeft, Zap, MousePointerClick, Crosshair, ChevronDown, Search, Check, Monitor, AlertCircle,
  Pin, PinOff, Maximize2, Minimize2, PanelRightClose, PanelRightOpen, Undo2, Orbit, Keyboard, Hand, Sparkles, ExternalLink,
  Image as ImageIcon, Tag, GitMerge, MousePointer2, Copy, Link2, Unlink, FolderPlus, CheckSquare, Eye, EyeOff,
  AlignCenterHorizontal, AlignCenterVertical, AlignHorizontalSpaceAround, AlignVerticalSpaceAround,
  BookMarked, Lock,
} from 'lucide-react';
import { api, connectEvents } from '../../api.js';
import UiGraphAdaptation from './UiGraphAdaptation.jsx';
import {
  BubbleNode,
  FloatingNeuralEdge,
  NEURAL_LAYER_META,
  computeBubbleMetrics,
  computeNeuralRadialLayout,
} from './UiGraphNeuralElements.jsx';
import {
  AnnotatedScreenImage,
  ScreenLightboxModal,
  ANCHOR_OPTIONS,
  COORD_FIT_OPTIONS,
} from './UiGraphPreviewOverlay.jsx';

const LAYER_META = NEURAL_LAYER_META;

const ACTION_KIND_LABELS = {
  click: '点击 (click)',
  double_click: '双击 (double_click)',
  long_press: '长按 (long_press)',
  drag_swipe: '拖拽滑动 (drag_swipe)',
  scroll: '滚轮 (scroll)',
  key: '按键 (key)',
  combo: '组合键 (combo)',
  find_and_click: '找图/字点击 (find_and_click)',
  wait: '等待 (wait)',
};

const PRED_KIND_LABELS = {
  ocr_anchor: '共享锚点 OCR (ocr_anchor)',
  ocr: '局部 OCR (ocr)',
  cursor_state: '鼠标/锁视角 (cursor_state)',
  color_ratio: '色比检测 (color_ratio)',
  hsv_ratio: 'HSV 色比 (hsv_ratio)',
  pixels: '多点取色 (pixels)',
  bar_fill: '进度条 (bar_fill)',
  template: '模板匹配 (template)',
};

function formatActionShort(action) {
  if (!action) return '';
  if (action.kind === 'click') return `点 (${action.x},${action.y})`;
  if (action.kind === 'double_click') return `双击 (${action.x},${action.y})`;
  if (action.kind === 'long_press') return `长按 (${action.x},${action.y})`;
  if (action.kind === 'drag_swipe') return `滑 (${action.x1},${action.y1})→(${action.x2},${action.y2})`;
  if (action.kind === 'scroll') return `滚轮 ${action.amount}`;
  if (action.kind === 'key') return `键 ${String(action.keyRef || action.key || '').toUpperCase()}`;
  if (action.kind === 'combo') return `组合 ${action.keyRef || action.combo || ''}`;
  if (action.kind === 'find_and_click') return `找「${action.text || action.asset || action.regex || ''}」`;
  if (action.kind === 'wait') return `等 ${action.sec}s`;
  return action.kind;
}

const NODE_TYPES = { bubble: BubbleNode };
const EDGE_TYPES = { neural: FloatingNeuralEdge };

function computeAutoLayout(graph) {
  return computeNeuralRadialLayout(graph);
}

function isDegeneratePositions(g) {
  const screens = g?.screens || {};
  const ids = Object.keys(screens);
  if (ids.length < 3) return false;
  const pts = ids.map((id) => screens[id]?.position).filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (pts.length < ids.length) return true;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (ids.length >= 4 && (spanX / Math.max(1, spanY) > 3.0 || spanY / Math.max(1, spanX) > 3.0)) return true;
  const yBuckets = new Map();
  for (const p of pts) {
    const by = Math.round(p.y / 16);
    yBuckets.set(by, (yBuckets.get(by) || 0) + 1);
  }
  for (const c of yBuckets.values()) {
    if (c >= Math.ceil(ids.length * 0.6) && ids.length >= 4) return true;
  }
  for (let i = 0; i < pts.length; i += 1) {
    for (let j = i + 1; j < pts.length; j += 1) {
      if (Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y) < 64) return true;
    }
  }
  return false;
}

function applyPreferredStarLayout(g, { force = false } = {}) {
  if (!g || !g.screens) return g;
  const ids = Object.keys(g.screens);
  if (ids.length < 2) return g;
  // Always honor explicit user-arranged layout_custom! Only fill missing positions for brand-new screens.
  if (!force && g.layout_custom) {
    const missing = ids.filter((id) => {
      const p = g.screens[id]?.position;
      return !p || !Number.isFinite(p.x) || !Number.isFinite(p.y);
    });
    if (missing.length === 0) return g;
    const fallback = computeAutoLayout(g);
    const nextScreens = { ...g.screens };
    for (const sid of missing) {
      if (fallback[sid]) nextScreens[sid] = { ...nextScreens[sid], position: fallback[sid] };
    }
    return { ...g, screens: nextScreens };
  }
  if (!force && !isDegeneratePositions(g)) {
    // Still prefer fresh constellation star layout when graph has never been manually arranged
  }
  const positions = computeAutoLayout(g);
  const nextScreens = {};
  for (const [sid, sc] of Object.entries(g.screens)) {
    nextScreens[sid] = positions[sid] ? { ...sc, position: positions[sid] } : sc;
  }
  return { ...g, screens: nextScreens };
}

function extractNodeChangesList(changes) {
  if (Array.isArray(changes)) return changes;
  if (changes && typeof changes.toArray === 'function') return changes.toArray();
  return [];
}

function pickSafeHoverDock(mx, my, rectW, rectH, prevDock = 'top-right') {
  const cardW = Math.min(368, Math.max(220, rectW - 28));
  const cardH = 304;
  const docks = [
    { key: 'top-right', left: rectW - cardW - 14, top: 14 },
    { key: 'top-left', left: 14, top: 56 },
    { key: 'bottom-left', left: 54, top: Math.max(56, rectH - cardH - 54) },
    { key: 'bottom-right', left: rectW - cardW - 14, top: Math.max(14, rectH - cardH - 134) },
  ].map((d) => {
    const right = d.left + cardW;
    const bottom = d.top + cardH;
    const dx = Math.max(d.left - mx, 0, mx - right);
    const dy = Math.max(d.top - my, 0, my - bottom);
    const clearance = Math.hypot(dx, dy);
    const cx = d.left + cardW / 2;
    const cy = d.top + cardH / 2;
    const centerDist = Math.hypot(cx - mx, cy - my);
    return { ...d, clearance, centerDist };
  });

  const SAFE_MARGIN = 76;
  const cur = docks.find((d) => d.key === prevDock);
  if (cur && cur.clearance >= SAFE_MARGIN) return cur.key;

  const safe = docks.filter((d) => d.clearance >= SAFE_MARGIN);
  const pool = safe.length > 0 ? safe : docks;
  pool.sort((a, b) => (b.clearance - a.clearance) || (b.centerDist - a.centerDist));
  return pool[0]?.key || 'top-right';
}

function UiGraphStudioInner({
  standalone = false,
  windows: propWindows = [],
  projects: propProjects = [],
  selectedProjectId = 'global',
  initialGraphId: propInitialGraphId = '',
  initialFocusScreenId = '',
  defaultWindowTitle = '',
  onRefreshWindows,
  onOpenKnowledge,
  onClose,
  toast: propToast,
}) {
  const rf = useReactFlow();
  const urlParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const initialProject = standalone ? (urlParams.get('project') || selectedProjectId || 'global') : (selectedProjectId || 'global');
  const initialGraphId = standalone ? (urlParams.get('graph') || propInitialGraphId || 'default') : (propInitialGraphId || 'default');
  const initialWindow = standalone ? (urlParams.get('window') || defaultWindowTitle || '') : (defaultWindowTitle || '');
  const [pendingFocusScreenId, setPendingFocusScreenId] = useState(
    () => (standalone ? (urlParams.get('screen') || initialFocusScreenId || '') : (initialFocusScreenId || '')),
  );
  const [screenKnowledge, setScreenKnowledge] = useState([]);
  const [loadingScreenKnowledge, setLoadingScreenKnowledge] = useState(false);

  const [localProjects, setLocalProjects] = useState(propProjects);
  const [localWindows, setLocalWindows] = useState(propWindows);
  const [localToasts, setLocalToasts] = useState([]);
  const [hotkeys, setHotkeys] = useState({
    toggle: 'F6',
    capture: 'F7',
    standalone: 'Shift+F7',
    undo: 'Shift+F6',
  });
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [showInspector, setShowInspector] = useState(true);
  const [maximized, setMaximized] = useState(false);

  // Floating window geometry for non-standalone in-page mode
  const [winBox, setWinBox] = useState(() => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
    const w = Math.max(880, Math.min(1340, Math.round(vw * 0.92)));
    const h = Math.max(600, Math.min(860, Math.round(vh * 0.88)));
    return {
      x: Math.max(16, Math.round((vw - w) / 2)),
      y: Math.max(16, Math.round((vh - h) / 2)),
      w,
      h,
    };
  });
  const dragRef = useRef(null);

  const projects = standalone ? localProjects : (propProjects.length > 0 ? propProjects : localProjects);
  const windows = standalone ? localWindows : (propWindows.length > 0 ? propWindows : localWindows);

  const toast = useCallback((message, type = 'info') => {
    if (typeof propToast === 'function') {
      propToast(message, type);
      return;
    }
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setLocalToasts((prev) => [...prev.slice(-3), { id, message, type }]);
    setTimeout(() => {
      setLocalToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3600);
  }, [propToast]);

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherScope, setSwitcherScope] = useState(
    initialProject && initialProject !== 'global' ? initialProject : 'all',
  ); // 'all' | 'unbound' | <projectId>
  const [switcherQuery, setSwitcherQuery] = useState('');
  const switcherRef = useRef(null);

  const [project, setProject] = useState(initialProject);
  const [graphId, setGraphId] = useState(initialGraphId);
  const activeKeyRef = useRef({ project: initialProject, graphId: initialGraphId });
  const loadSeqRef = useRef(0);

  const [allGraphs, setAllGraphs] = useState([]);
  const [graph, setGraph] = useState(null);
  const [nodes, setNodes] = useState([]);
  const nodesRef = useRef([]);
  const [loading, setLoading] = useState(true);
  const [dirtyPositions, setDirtyPositions] = useState(false);
  const [layoutSaveState, setLayoutSaveState] = useState('idle'); // 'idle' | 'saving' | 'saved' | 'error'
  const userDraggedRef = useRef(false);
  const clientIdRef = useRef(`uig_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
  const layoutSaveTimerRef = useRef(null);
  const layoutSavedBadgeTimerRef = useRef(null);
  const pendingLayoutRef = useRef(null); // { project, graphId, positions, layout_custom }
  const layoutUndoRef = useRef([]); // Array<{ positions, layout_custom }>
  const [undoDepth, setUndoDepth] = useState(0);

  const [windowTitle, setWindowTitle] = useState(initialWindow);
  const [recordMode, setRecordMode] = useState('auto'); // 'auto' | 'manual'
  const [maxSettleMs, setMaxSettleMs] = useState(8000);
  const [recStatus, setRecStatus] = useState({ recording: false });
  const [busy, setBusy] = useState(false);

  // Canvas Interaction Tool: 'select' (Left-drag marquee box-select, Right/Mid-drag pan) | 'pan' (Left-drag pan, Shift+drag box-select)
  const [canvasTool, setCanvasTool] = useState('select');
  const [isCanvasInteracting, setIsCanvasInteracting] = useState(false);
  const isInteractingRef = useRef(false);
  const canvasWrapRef = useRef(null);
  // Edge selection (node multi-selection lives natively on `nodes[i].selected`!)
  const [selectedEdgeId, setSelectedEdgeId] = useState(null);
  const [pickTarget, setPickTarget] = useState(null); // { mode: 'point'|'region', onPick }

  // Neural Bubble View visual state (Focus Lens + Cursor-Avoiding Hover Card + Display toggles + HD Lightbox)
  const [hoveredNodeId, setHoveredNodeId] = useState(null);
  const [hoverPreviewId, setHoverPreviewId] = useState(null);
  const [hoverDock, setHoverDock] = useState('top-right');
  const hoverDelayTimerRef = useRef(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState(null);
  const [showThumbs, setShowThumbs] = useState(true);
  const [alwaysShowLabels, setAlwaysShowLabels] = useState(false);
  const [showHoverPreview, setShowHoverPreview] = useState(() => {
    try { return localStorage.getItem('meo-uigraph-hover-preview') !== '0'; } catch { return true; }
  });
  const [activeRefIdx, setActiveRefIdx] = useState(0);
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [batchMergeTarget, setBatchMergeTarget] = useState('');
  const [showNodeActionsOverlay, setShowNodeActionsOverlay] = useState(true);
  const [showNodePredicatesOverlay, setShowNodePredicatesOverlay] = useState(true);
  const [lightbox, setLightbox] = useState(null); // null | { kind: 'screen' | 'edge', id: string, refIdx?: number, initialPickMode?: string }

  // Validation & Route Test state
  const [validation, setValidation] = useState(null);
  const [adaptation, setAdaptation] = useState(false);
  const [testTarget, setTestTarget] = useState('');
  const [testStart, setTestStart] = useState('');
  const [testDryRun, setTestDryRun] = useState(true);
  const [testSession, setTestSession] = useState('local');
  const [testResult, setTestResult] = useState(null);

  // Quick Add Screen modal state
  const [addingScreen, setAddingScreen] = useState(false);
  const [newScreenId, setNewScreenId] = useState('');
  const [newScreenName, setNewScreenName] = useState('');
  const [newScreenLayer, setNewScreenLayer] = useState('screen');
  const [addScreenError, setAddScreenError] = useState('');
  const addScreenNameRef = useRef(null);

  // Create New Graph centered dialog state (decoupled from single game, 0..N bound projects)
  const [creatingGraph, setCreatingGraph] = useState(false);
  const [newGraphName, setNewGraphName] = useState('');
  const [newGraphId, setNewGraphId] = useState('');
  const [newGraphBounds, setNewGraphBounds] = useState(() => (
    initialProject && initialProject !== 'global' ? [initialProject] : []
  ));
  const [newGraphCoordFit, setNewGraphCoordFit] = useState('edge_auto');
  const [createError, setCreateError] = useState('');
  const createNameInputRef = useRef(null);
  const [confirmDeleteGraph, setConfirmDeleteGraph] = useState(false);

  const selectedNodeIds = useMemo(() => nodes.filter((n) => n.selected).map((n) => n.id), [nodes]);

  // Exclude built-in non-game spaces ('global' & 'tools') from bindable target game/app projects
  const bindableProjects = useMemo(
    () => projects.filter((p) => p && p.id && p.id !== 'global' && p.kind !== 'global' && p.id !== 'tools' && p.kind !== 'tools'),
    [projects],
  );

  const projectNameMap = useMemo(() => {
    const m = new Map();
    for (const p of projects) m.set(p.id, p.name);
    return m;
  }, [projects]);

  const switcherGraphs = useMemo(() => {
    let list = allGraphs;
    if (switcherScope === 'unbound') {
      list = list.filter((g) => !g.bound_projects || g.bound_projects.length === 0);
    } else if (switcherScope !== 'all') {
      list = list.filter((g) => Array.isArray(g.bound_projects) && g.bound_projects.includes(switcherScope));
    }
    const q = switcherQuery.trim().toLowerCase();
    if (q) {
      list = list.filter((g) => {
        const hay = [
          g.name,
          g.id,
          g.project,
          ...(Array.isArray(g.bound_projects) ? g.bound_projects.map((pid) => projectNameMap.get(pid) || pid) : []),
        ].join(' ').toLowerCase();
        return hay.includes(q);
      });
    }
    return list;
  }, [allGraphs, switcherScope, switcherQuery, projectNameMap]);

  const setSelection = useCallback((sel) => {
    if (!sel) {
      setSelectedEdgeId(null);
      setNodes((nds) => nds.map((n) => (n.selected ? { ...n, selected: false } : n)));
      return;
    }
    if (sel.kind === 'edge') {
      setSelectedEdgeId(sel.id);
      setNodes((nds) => nds.map((n) => (n.selected ? { ...n, selected: false } : n)));
      return;
    }
    if (sel.kind === 'screen') {
      setSelectedEdgeId(null);
      setNodes((nds) => nds.map((n) => ({ ...n, selected: n.id === sel.id })));
    }
  }, []);

  const refreshWindowsLocal = useCallback(async () => {
    if (typeof onRefreshWindows === 'function') {
      onRefreshWindows();
    }
    try {
      const res = await api.windows();
      if (Array.isArray(res?.windows)) setLocalWindows(res.windows);
    } catch { /* ignore */ }
  }, [onRefreshWindows]);

  // Close Graph Switcher popover when clicking outside
  useEffect(() => {
    if (!switcherOpen) return undefined;
    const onPointerDown = (e) => {
      if (switcherRef.current && !switcherRef.current.contains(e.target)) {
        setSwitcherOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [switcherOpen]);

  // Autofocus Create Graph & Add Screen modal inputs when opened
  useEffect(() => {
    if (creatingGraph) {
      setTimeout(() => createNameInputRef.current?.focus(), 30);
    }
  }, [creatingGraph]);

  useEffect(() => {
    if (addingScreen) {
      setTimeout(() => addScreenNameRef.current?.focus(), 30);
    }
  }, [addingScreen]);

  // Keep standalone Electron window title synced with active graph name
  useEffect(() => {
    if (!standalone) return;
    document.title = graph?.name ? `界面路由图谱 · ${graph.name}` : '界面路由图谱 · 妙妙助手';
  }, [standalone, graph?.name]);

  // Bootstrap standalone metadata (projects, windows, config/theme/hotkeys)
  useEffect(() => {
    let alive = true;
    const init = async () => {
      try {
        const [cfgRes, projRes, winRes] = await Promise.all([
          api.config().catch(() => null),
          standalone ? api.projects().catch(() => null) : Promise.resolve(null),
          standalone ? api.windows().catch(() => null) : Promise.resolve(null),
        ]);
        if (!alive) return;
        const hk = cfgRes?.settings?.hotkeys || {};
        setHotkeys({
          toggle: hk.toggle_uigraph_record || 'F6',
          capture: hk.uigraph_capture_screen || 'F7',
          standalone: hk.uigraph_capture_standalone || 'Shift+F7',
          undo: hk.uigraph_undo_step || 'Shift+F6',
        });
        if (standalone) {
          const savedTheme = localStorage.getItem('meo-theme');
          if (savedTheme === 'dark' || savedTheme === 'light') {
            document.documentElement.setAttribute('data-theme', savedTheme);
          }
          if (Array.isArray(projRes?.projects)) setLocalProjects(projRes.projects);
          if (Array.isArray(winRes?.windows)) setLocalWindows(winRes.windows);
        }
      } catch { /* ignore */ }
    };
    void init();
    return () => { alive = false; };
  }, [standalone]);

  // Keep backend global-hotkey recorder context synced with UI selections
  useEffect(() => {
    void api.setUiGraphRecorderContext({
      project,
      graph_id: graphId,
      window_title: windowTitle,
      mode: recordMode,
      max_settle_ms: maxSettleMs,
      merge_into_existing: true,
    }).catch(() => {});
  }, [project, graphId, windowTitle, recordMode, maxSettleMs]);

  // Floating drag / resize handlers for non-standalone mode
  useEffect(() => {
    if (standalone) return undefined;
    const onMove = (e) => {
      const d = dragRef.current;
      if (!d) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (d.kind === 'drag') {
        const nx = Math.max(8 - d.w + 220, Math.min(vw - 220, d.ox + (e.clientX - d.sx)));
        const ny = Math.max(6, Math.min(vh - 64, d.oy + (e.clientY - d.sy)));
        setWinBox((prev) => ({ ...prev, x: nx, y: ny }));
      } else if (d.kind === 'resize') {
        const nw = Math.max(760, Math.min(vw - d.ox - 8, d.ow + (e.clientX - d.sx)));
        const nh = Math.max(520, Math.min(vh - d.oy - 8, d.oh + (e.clientY - d.sy)));
        setWinBox((prev) => ({ ...prev, w: nw, h: nh }));
      }
    };
    const onUp = () => { dragRef.current = null; };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [standalone]);

  const startDragWindow = (e) => {
    if (standalone || maximized) return;
    if (e.target.closest('button, select, input, a, label')) return;
    e.preventDefault();
    dragRef.current = { kind: 'drag', sx: e.clientX, sy: e.clientY, ox: winBox.x, oy: winBox.y, w: winBox.w, h: winBox.h };
  };

  const startResizeWindow = (e) => {
    if (standalone || maximized) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { kind: 'resize', sx: e.clientX, sy: e.clientY, ox: winBox.x, oy: winBox.y, ow: winBox.w, oh: winBox.h };
  };

  const bubbleMetrics = useMemo(() => computeBubbleMetrics(graph), [graph]);

  const snapshotCurrentPositions = useCallback(() => {
    const out = {};
    for (const n of nodesRef.current) {
      if (n?.id && n.position && Number.isFinite(n.position.x) && Number.isFinite(n.position.y)) {
        out[n.id] = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
      }
    }
    return out;
  }, []);

  const pushLayoutUndo = useCallback((positionsObj, wasCustom) => {
    if (!positionsObj || Object.keys(positionsObj).length === 0) return;
    layoutUndoRef.current = [
      ...layoutUndoRef.current.slice(-19),
      { positions: positionsObj, layout_custom: Boolean(wasCustom) },
    ];
    setUndoDepth(layoutUndoRef.current.length);
  }, []);

  const flushPendingLayoutSave = useCallback(async () => {
    if (layoutSaveTimerRef.current) {
      clearTimeout(layoutSaveTimerRef.current);
      layoutSaveTimerRef.current = null;
    }
    const pending = pendingLayoutRef.current;
    if (!pending) return;
    pendingLayoutRef.current = null;
    setLayoutSaveState('saving');
    try {
      await api.saveUiGraphLayout(pending.project, pending.graphId, {
        positions: pending.positions,
        layout_custom: pending.layout_custom,
        client_id: clientIdRef.current,
      });
      setLayoutSaveState('saved');
      if (layoutSavedBadgeTimerRef.current) clearTimeout(layoutSavedBadgeTimerRef.current);
      layoutSavedBadgeTimerRef.current = setTimeout(() => setLayoutSaveState('idle'), 2400);
    } catch {
      setLayoutSaveState('error');
      setDirtyPositions(true);
    }
  }, []);

  const scheduleAutoSaveLayout = useCallback((positions, layoutCustom = true, delayMs = 300) => {
    const cur = activeKeyRef.current;
    if (!cur?.project || !cur?.graphId || !positions || Object.keys(positions).length === 0) return;
    pendingLayoutRef.current = {
      project: cur.project,
      graphId: cur.graphId,
      positions,
      layout_custom: Boolean(layoutCustom),
    };
    setLayoutSaveState('saving');
    if (layoutSaveTimerRef.current) clearTimeout(layoutSaveTimerRef.current);
    layoutSaveTimerRef.current = setTimeout(() => {
      void flushPendingLayoutSave();
    }, delayMs);
  }, [flushPendingLayoutSave]);

  // Flush any pending drag layout save before closing/unmounting window
  useEffect(() => {
    const onBeforeUnload = () => {
      if (pendingLayoutRef.current) {
        void flushPendingLayoutSave();
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (hoverDelayTimerRef.current) clearTimeout(hoverDelayTimerRef.current);
      if (layoutSavedBadgeTimerRef.current) clearTimeout(layoutSavedBadgeTimerRef.current);
      if (pendingLayoutRef.current) void flushPendingLayoutSave();
    };
  }, [flushPendingLayoutSave]);

  const updateHoverDockFromClient = useCallback((clientX, clientY) => {
    const wrap = canvasWrapRef.current;
    if (!wrap || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return;
    const rect = wrap.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 120) return;
    const mx = clientX - rect.left;
    const my = clientY - rect.top;
    setHoverDock((prev) => pickSafeHoverDock(mx, my, rect.width, rect.height, prev));
  }, []);

  const clearHoverAll = useCallback(() => {
    if (hoverDelayTimerRef.current) {
      clearTimeout(hoverDelayTimerRef.current);
      hoverDelayTimerRef.current = null;
    }
    setHoveredNodeId(null);
    setHoverPreviewId(null);
    setHoveredEdgeId(null);
  }, []);

  const handleHoverNode = useCallback((sid, ev) => {
    if (hoverDelayTimerRef.current) {
      clearTimeout(hoverDelayTimerRef.current);
      hoverDelayTimerRef.current = null;
    }
    if (!sid || isInteractingRef.current) {
      setHoveredNodeId(null);
      setHoverPreviewId(null);
      return;
    }
    if (ev && Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)) {
      updateHoverDockFromClient(ev.clientX, ev.clientY);
    }
    setHoveredNodeId(sid);
    if (!showHoverPreview) {
      setHoverPreviewId(null);
      return;
    }
    setHoverPreviewId((prev) => {
      if (prev) return sid; // Already open: glide smoothly between nodes with zero flash
      hoverDelayTimerRef.current = setTimeout(() => {
        if (!isInteractingRef.current) setHoverPreviewId(sid);
      }, 130);
      return null;
    });
  }, [showHoverPreview, updateHoverDockFromClient]);

  const handleDoubleClickNode = useCallback((sid) => {
    const sc = graph?.screens?.[sid];
    if (!sc) return;
    clearHoverAll();
    setSelection({ kind: 'screen', id: sid });
    setShowInspector(true);
    if (Array.isArray(sc.refs) && sc.refs.length > 0) {
      setLightbox({ kind: 'screen', id: sid, refIdx: 0, initialPickMode: 'none' });
    }
  }, [graph, clearHoverAll, setSelection]);

  const syncGraphToFlow = useCallback((g, valReport = validation, routeRes = testResult) => {
    if (!g) {
      nodesRef.current = [];
      setNodes([]);
      return;
    }
    const screenHealth = valReport?.offline_eval?.screen_health || {};
    const pathSet = new Set(Array.isArray(routeRes?.path) ? routeRes.path : []);
    const screenIds = Object.keys(g.screens || {});
    const metrics = computeBubbleMetrics(g);
    const fallbackLayout = computeNeuralRadialLayout(g);
    setNodes((prevNodes) => {
      const prevMap = new Map(prevNodes.map((n) => [n.id, n]));
      const next = screenIds.map((sid) => {
        const sc = g.screens[sid];
        const prev = prevMap.get(sid);
        const m = metrics[sid] || { sphereSize: 86, nodeWidth: 126, degree: 0, tier: 'mid' };
        const ref0 = Array.isArray(sc.refs) && sc.refs[0] ? sc.refs[0] : null;
        const thumbUrl = ref0 ? api.uiScreenRefUrl(g.project, g.id, ref0.file) : '';
        const globalShortcuts = (g.edges || []).filter((e) => e.from === '*' && e.to === sid);
        const hasBackEdge = (g.edges || []).some((e) => e.from === sid && e.to === '$back');
        return {
          id: sid,
          type: 'bubble',
          selected: Boolean(prev?.selected),
          position: sc.position || prev?.position || fallbackLayout[sid] || { x: 160, y: 160 },
          data: {
            screen: sc,
            thumbUrl,
            health: screenHealth[sid] || null,
            onPath: pathSet.has(sid),
            globalShortcuts,
            hasBackEdge,
            sphereSize: m.sphereSize,
            nodeWidth: m.nodeWidth,
            degree: m.degree,
            tier: m.tier,
            showThumbs,
            focusState: 'normal',
            onHoverNode: handleHoverNode,
            onDoubleClickNode: handleDoubleClickNode,
          },
        };
      });
      nodesRef.current = next;
      return next;
    });
  }, [validation, testResult, showThumbs, handleHoverNode, handleDoubleClickNode]);

  const scheduleFitView = useCallback((duration = 240) => {
    const runFit = () => {
      try { rf.fitView({ padding: 0.16, duration }); } catch { /* ignore */ }
    };
    requestAnimationFrame(() => requestAnimationFrame(runFit));
    setTimeout(runFit, 160);
  }, [rf]);

  const loadGraph = useCallback(async (
    proj = activeKeyRef.current.project,
    gid = activeKeyRef.current.graphId,
    { autoFallback = false, fitAfter = false, silent = false } = {},
  ) => {
    const seq = ++loadSeqRef.current;
    if (!silent) setLoading(true);
    try {
      const [listRes, recRes] = await Promise.all([
        api.uiGraphs('').catch(() => ({ graphs: [] })),
        api.uiGraphRecorderStatus().catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;
      const list = Array.isArray(listRes?.graphs) ? listRes.graphs : [];
      setAllGraphs(list);
      if (recRes?.status) setRecStatus(recRes.status);

      let targetProj = proj;
      let targetGid = gid;
      let gRes = (targetProj && targetGid)
        ? await api.uiGraph(targetProj, targetGid, false).catch(() => null)
        : null;
      if (seq !== loadSeqRef.current) return;

      if (!gRes?.graph && autoFallback) {
        // Fallback: prefer any graph bound to targetProj, otherwise first graph in workspace
        const boundHit = list.find((item) => Array.isArray(item.bound_projects) && item.bound_projects.includes(targetProj));
        const pick = boundHit || list[0] || null;
        if (pick) {
          targetProj = pick.project;
          targetGid = pick.id;
          gRes = await api.uiGraph(targetProj, targetGid, false).catch(() => null);
          if (seq !== loadSeqRef.current) return;
        }
      }

      if (gRes?.graph) {
        const arranged = applyPreferredStarLayout(gRes.graph, { force: false });
        userDraggedRef.current = Boolean(arranged.layout_custom);
        activeKeyRef.current = { project: arranged.project, graphId: arranged.id };
        setProject(arranged.project);
        setGraphId(arranged.id);
        setGraph(arranged);
        setDirtyPositions(false);
        setLayoutSaveState('idle');
        setConfirmDeleteGraph(false);
        const sids = Object.keys(arranged.screens || {});
        setTestTarget((prev) => (sids.length > 0 && prev && arranged.screens[prev] ? prev : (sids[sids.length - 1] || '')));
        if (fitAfter) scheduleFitView(240);
      } else {
        setGraph(null);
        nodesRef.current = [];
        setNodes([]);
      }
    } catch (e) {
      if (seq === loadSeqRef.current) {
        toast?.(e.message || '加载界面路由图失败', 'error');
      }
    } finally {
      if (seq === loadSeqRef.current && !silent) setLoading(false);
    }
  }, [scheduleFitView, toast]);

  const selectGraph = useCallback((nextProj, nextGid) => {
    if (!nextProj || !nextGid) return;
    void flushPendingLayoutSave();
    setSwitcherOpen(false);
    setSelection(null);
    setValidation(null);
    setTestResult(null);
    clearHoverAll();
    layoutUndoRef.current = [];
    setUndoDepth(0);
    setActiveRefIdx(0);
    setConfirmDeleteGraph(false);
    activeKeyRef.current = { project: nextProj, graphId: nextGid };
    setProject(nextProj);
    setGraphId(nextGid);
    void loadGraph(nextProj, nextGid, { autoFallback: false, fitAfter: true });
  }, [loadGraph, setSelection, flushPendingLayoutSave, clearHoverAll]);

  // Initial load ONCE on mount (all subsequent switches go through race-free selectGraph / create / delete)
  useEffect(() => {
    void loadGraph(initialProject, initialGraphId, { autoFallback: true, fitAfter: true });
  }, []);

  // Standalone focus IPC: smartly focus requested graph or bound project graph
  useEffect(() => {
    if (!standalone || !window.meoDesktop?.onUiGraphFocus) return undefined;
    const offFocus = window.meoDesktop.onUiGraphFocus((payload) => {
      if (payload?.windowTitle !== undefined) setWindowTitle(String(payload.windowTitle || ''));
      if (payload?.screenId) setPendingFocusScreenId(String(payload.screenId));
      if (payload?.projectId && payload?.graphId) {
        selectGraph(String(payload.projectId), String(payload.graphId));
      } else if (payload?.projectId) {
        const pid = String(payload.projectId);
        if (pid !== 'global') setSwitcherScope(pid);
        void api.uiGraphs('').then((r) => {
          const list = Array.isArray(r?.graphs) ? r.graphs : [];
          setAllGraphs(list);
          const cur = activeKeyRef.current;
          const curSummary = list.find((g) => g.project === cur.project && g.id === cur.graphId);
          if (curSummary && Array.isArray(curSummary.bound_projects) && curSummary.bound_projects.includes(pid)) return;
          const hit = list.find((g) => Array.isArray(g.bound_projects) && g.bound_projects.includes(pid));
          if (hit) selectGraph(hit.project, hit.id);
        }).catch(() => {});
      }
    });
    return () => offFocus?.();
  }, [standalone, selectGraph]);

  useEffect(() => {
    syncGraphToFlow(graph, validation, testResult);
  }, [graph, validation, testResult, syncGraphToFlow]);

  // Live WebSocket subscription: NEVER yank active canvas away on `ev.created` race!
  useEffect(() => {
    const disconnect = connectEvents((ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'ui_graph_recorder_status' && ev.status) {
        setRecStatus(ev.status);
        if (ev.status.hotkeys) setHotkeys(ev.status.hotkeys);
        if (ev.status.mode === 'auto' || ev.status.mode === 'manual') {
          if (ev.status.recording) setRecordMode(ev.status.mode);
        }
      } else if (ev.type === 'ui_graph_updated') {
        if (ev.client_id && ev.client_id === clientIdRef.current) return;
        const cur = activeKeyRef.current;
        if (ev.created) {
          void api.uiGraphs('').then((r) => { if (Array.isArray(r?.graphs)) setAllGraphs(r.graphs); }).catch(() => {});
        } else if (ev.deleted) {
          if (ev.project === cur.project && ev.graph_id === cur.graphId) {
            void loadGraph(cur.project, cur.graphId, { autoFallback: true, silent: true });
          } else {
            void api.uiGraphs('').then((r) => { if (Array.isArray(r?.graphs)) setAllGraphs(r.graphs); }).catch(() => {});
          }
        } else if (ev.project === cur.project && ev.graph_id === cur.graphId) {
          void loadGraph(cur.project, cur.graphId, { autoFallback: false, silent: true });
        } else {
          void api.uiGraphs('').then((r) => { if (Array.isArray(r?.graphs)) setAllGraphs(r.graphs); }).catch(() => {});
        }
      } else if (ev.type === 'hotkey_triggered' && String(ev.action || '').includes('uigraph')) {
        if (ev.detail) toast?.(ev.detail, ev.ok === false ? 'warn' : 'info');
      }
    });
    return () => disconnect?.();
  }, [loadGraph, toast]);

  // Fallback poll while active (keeps pending timer smooth even between events)
  useEffect(() => {
    if (!recStatus?.recording) return undefined;
    const t = setInterval(async () => {
      try {
        const res = await api.uiGraphRecorderStatus();
        if (res?.status) setRecStatus(res.status);
      } catch { /* ignore */ }
    }, 900);
    return () => clearInterval(t);
  }, [recStatus?.recording]);

  // Apply lightweight Focus Lens state onto nodes while preserving React Flow's native multi-selection!
  const displayNodes = useMemo(() => {
    const activeEdgeObj = (!isCanvasInteracting && hoveredEdgeId)
      ? (graph?.edges || []).find((e) => e.id === hoveredEdgeId)
      : null;
    const focusNode = !isCanvasInteracting ? (hoveredNodeId || null) : null;
    const neighborSet = focusNode ? (bubbleMetrics[focusNode]?.neighbors || new Set()) : null;

    return nodes.map((n) => {
      let focusState = 'normal';
      if (focusNode) {
        if (n.id === focusNode) focusState = 'active';
        else if (neighborSet.has(n.id)) focusState = 'neighbor';
        else focusState = 'dimmed';
      } else if (activeEdgeObj) {
        const isEnd = n.id === activeEdgeObj.from
          || n.id === activeEdgeObj.to
          || (activeEdgeObj.to === '$back' && Array.isArray(activeEdgeObj.possible_targets) && activeEdgeObj.possible_targets.includes(n.id));
        focusState = isEnd ? 'active' : 'dimmed';
      }
      return {
        ...n,
        data: {
          ...n.data,
          showThumbs,
          focusState,
          onHoverNode: handleHoverNode,
          onDoubleClickNode: handleDoubleClickNode,
        },
      };
    });
  }, [nodes, hoveredNodeId, hoveredEdgeId, isCanvasInteracting, graph, bubbleMetrics, showThumbs, handleHoverNode, handleDoubleClickNode]);

  // Build 360-degree Floating Neural Edges (parallel double-tracks for bidirectional pairs + gentle amber arcs for $back)
  const rfEdges = useMemo(() => {
    if (!graph) return [];
    const pathPairs = new Set();
    if (Array.isArray(testResult?.path) && testResult.path.length >= 2) {
      for (let i = 0; i < testResult.path.length - 1; i += 1) {
        pathPairs.add(`${testResult.path[i]}->${testResult.path[i + 1]}`);
      }
    }
    const directPairs = new Set();
    for (const e of (graph.edges || [])) {
      if (e.from !== '*' && e.to !== '$back' && graph.screens[e.from] && graph.screens[e.to] && e.from !== e.to) {
        directPairs.add(`${e.from}->${e.to}`);
      }
    }

    const computeEdgeFocus = (src, tgt, realId) => {
      if (isCanvasInteracting) return 'normal';
      if (hoveredEdgeId) return realId === hoveredEdgeId ? 'active' : 'dimmed';
      if (hoveredNodeId) return (src === hoveredNodeId || tgt === hoveredNodeId) ? 'active' : 'dimmed';
      return 'normal';
    };
    const computeFlowDir = (src, tgt) => {
      if (isCanvasInteracting || !hoveredNodeId) return 'neutral';
      if (src === hoveredNodeId) return 'out';
      if (tgt === hoveredNodeId) return 'in';
      return 'neutral';
    };

    const out = [];
    for (const e of (graph.edges || [])) {
      if (e.from === '*') continue; // Shown as orbiting lightning badge on target sphere
      if (e.to === '$back') {
        const cands = Array.isArray(e.possible_targets) && e.possible_targets.length > 0
          ? e.possible_targets.filter((t) => graph.screens[t])
          : Object.keys(graph.screens).filter((pid) => (graph.edges || []).some((ie) => ie.from === pid && ie.to === e.from));
        const targets = cands.filter((t) => t !== e.from);
        targets.forEach((cand, idx) => {
          const onPath = pathPairs.has(`${e.from}->${cand}`);
          const isSel = selectedEdgeId === e.id;
          out.push({
            id: `${e.id}__back_${idx}`,
            type: 'neural',
            source: e.from,
            target: cand,
            selected: isSel,
            data: {
              realEdgeId: e.id,
              edge: e,
              isBack: true,
              curveBow: 34 + idx * 14,
              onPath,
              focusState: computeEdgeFocus(e.from, cand, e.id),
              flowDir: computeFlowDir(e.from, cand),
              alwaysShowLabels,
              label: `↩ $back · ${formatActionShort(e.action)}`,
              onHoverEdge: setHoveredEdgeId,
            },
          });
        });
        continue;
      }
      if (!graph.screens[e.from] || !graph.screens[e.to] || e.from === e.to) continue;
      const onPath = pathPairs.has(`${e.from}->${e.to}`);
      const isSel = selectedEdgeId === e.id;
      const isBidirectional = directPairs.has(`${e.to}->${e.from}`);
      out.push({
        id: e.id,
        type: 'neural',
        source: e.from,
        target: e.to,
        selected: isSel,
        data: {
          realEdgeId: e.id,
          edge: e,
          isBack: false,
          isBidirectional,
          onPath,
          focusState: computeEdgeFocus(e.from, e.to, e.id),
          flowDir: computeFlowDir(e.from, e.to),
          alwaysShowLabels,
          label: e.label || formatActionShort(e.action),
          onHoverEdge: setHoveredEdgeId,
        },
      });
    }
    return out;
  }, [graph, selectedEdgeId, testResult, hoveredNodeId, hoveredEdgeId, isCanvasInteracting, alwaysShowLabels]);

  const dragStartSnapshotRef = useRef(null);

  const commitDraggedLayout = useCallback(() => {
    const curPos = snapshotCurrentPositions();
    if (Object.keys(curPos).length === 0) return;
    const before = dragStartSnapshotRef.current;
    dragStartSnapshotRef.current = null;
    if (before) {
      const moved = Object.entries(curPos).some(([id, p]) => {
        const bp = before[id];
        return !bp || Math.abs(bp.x - p.x) >= 2 || Math.abs(bp.y - p.y) >= 2;
      });
      if (!moved) return;
      pushLayoutUndo(before, userDraggedRef.current);
    }
    userDraggedRef.current = true;
    setGraph((prev) => {
      if (!prev?.screens) return prev;
      const nextScreens = {};
      for (const [sid, sc] of Object.entries(prev.screens)) {
        nextScreens[sid] = curPos[sid] ? { ...sc, position: curPos[sid] } : sc;
      }
      return { ...prev, layout_custom: true, screens: nextScreens };
    });
    scheduleAutoSaveLayout(curPos, true, 300);
  }, [snapshotCurrentPositions, pushLayoutUndo, scheduleAutoSaveLayout]);

  const onNodeOrSelectionDragStart = useCallback(() => {
    isInteractingRef.current = true;
    setIsCanvasInteracting(true);
    clearHoverAll();
    if (!dragStartSnapshotRef.current) {
      dragStartSnapshotRef.current = snapshotCurrentPositions();
    }
  }, [clearHoverAll, snapshotCurrentPositions]);

  const onNodeOrSelectionDragStop = useCallback(() => {
    isInteractingRef.current = false;
    setIsCanvasInteracting(false);
    commitDraggedLayout();
  }, [commitDraggedLayout]);

  const onNodesChange = useCallback((changes) => {
    setNodes((nds) => {
      const next = typeof changes?.applyTo === 'function' ? changes.applyTo(nds) : nds;
      nodesRef.current = next;
      return next;
    });
    const list = extractNodeChangesList(changes);
    if (list.some((c) => c.type === 'position' && c.dragging === true)) {
      if (!isInteractingRef.current) {
        isInteractingRef.current = true;
        setIsCanvasInteracting(true);
        clearHoverAll();
      }
      if (!dragStartSnapshotRef.current) {
        dragStartSnapshotRef.current = snapshotCurrentPositions();
      }
    }
    if (list.some((c) => c.type === 'position' && c.dragging === false)) {
      isInteractingRef.current = false;
      setIsCanvasInteracting(false);
      // Defer 1 tick so nodesRef.current reflects the final applied positions
      queueMicrotask(() => commitDraggedLayout());
    }
    if (list.some((c) => c.type === 'select' && c.selected)) {
      setSelectedEdgeId(null);
    }
  }, [clearHoverAll, snapshotCurrentPositions, commitDraggedLayout]);

  const handleSaveGraph = useCallback(async (nextGraph = graph) => {
    if (!nextGraph) return;
    if (layoutSaveTimerRef.current) {
      clearTimeout(layoutSaveTimerRef.current);
      layoutSaveTimerRef.current = null;
    }
    pendingLayoutRef.current = null;
    setBusy(true);
    try {
      const posMap = new Map(nodesRef.current.map((n) => [n.id, n.position]));
      const screensWithPos = {};
      for (const [sid, sc] of Object.entries(nextGraph.screens || {})) {
        const pos = posMap.get(sid);
        screensWithPos[sid] = pos ? { ...sc, position: { x: Math.round(pos.x), y: Math.round(pos.y) } } : sc;
      }
      const res = await api.saveUiGraph(project, graphId, {
        ...nextGraph,
        layout_custom: Boolean(userDraggedRef.current || nextGraph.layout_custom),
        screens: screensWithPos,
        client_id: clientIdRef.current,
      });
      if (res?.graph) {
        userDraggedRef.current = Boolean(res.graph.layout_custom);
        setGraph(res.graph);
        setDirtyPositions(false);
        setLayoutSaveState('saved');
        if (layoutSavedBadgeTimerRef.current) clearTimeout(layoutSavedBadgeTimerRef.current);
        layoutSavedBadgeTimerRef.current = setTimeout(() => setLayoutSaveState('idle'), 2400);
        void api.uiGraphs('').then((r) => { if (Array.isArray(r?.graphs)) setAllGraphs(r.graphs); }).catch(() => {});
        toast?.('界面路由图已保存', 'success');
      }
    } catch (e) {
      toast?.(e.message || '保存失败', 'error');
    } finally {
      setBusy(false);
    }
  }, [graph, project, graphId, toast]);

  const handleConnect = useCallback(async (params) => {
    if (!params?.source || !params?.target || params.source === params.target) return;
    try {
      await flushPendingLayoutSave();
      const res = await api.upsertUiEdge(project, graphId, {
        from: params.source,
        to: params.target,
        cost: 1,
        action: { kind: 'click', x: 960, y: 540, button: 'left' },
      });
      if (res?.graph) {
        setGraph(res.graph);
        setSelection({ kind: 'edge', id: res.edge.id });
        toast?.(`已连线 ${params.source} → ${params.target}，请在右侧配置点击坐标/动作`, 'success');
      }
    } catch (e) {
      toast?.(e.message || '连线失败', 'error');
    }
  }, [project, graphId, flushPendingLayoutSave, setSelection, toast]);

  const handleAddScreen = async () => {
    if (!graph) {
      setAddScreenError('请先新建或打开一张界面路由图');
      return;
    }
    const cleanName = newScreenName.trim();
    const cleanId = newScreenId.trim().replace(/[^A-Za-z0-9_.-]/g, '_');
    const id = cleanId || `screen_${Object.keys(graph?.screens || {}).length + 1}`;
    const name = cleanName || id;
    setAddScreenError('');
    setBusy(true);
    try {
      await flushPendingLayoutSave();
      const res = await api.upsertUiScreen(project, graphId, {
        id,
        name,
        layer: newScreenLayer,
        detect: { all: [] },
      });
      if (res?.graph) {
        setGraph(res.graph);
        setSelection({ kind: 'screen', id: res.screen.id });
        setAddingScreen(false);
        setNewScreenId('');
        setNewScreenName('');
        void refreshGraphList();
        toast?.(`已添加界面节点「${name}」`, 'success');
      }
    } catch (e) {
      setAddScreenError(e.message || '添加界面失败');
      toast?.(e.message || '添加界面失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleRecording = async () => {
    setBusy(true);
    try {
      if (recStatus?.recording) {
        const res = await api.stopUiGraphRecording({ apply_to_graph: true });
        setRecStatus({ recording: false, hotkeys });
        if (res?.graph) {
          setGraph(applyPreferredStarLayout(res.graph, { force: false }));
          scheduleFitView(260);
          void refreshGraphList();
        }
        const s = res?.summary || {};
        toast?.(
          `录图合成完成：识别 ${s.clusters_found || 0} 个界面、新增 ${s.added_edges || 0} 条边（$back=${s.dynamic_back_edges || 0}${res?.ignored_blanks ? `，已滤黑屏 ${res.ignored_blanks} 次` : ''}）`,
          'success',
        );
      } else {
        let recProj = project;
        let recGid = graphId;
        if (!graph) {
          const bound = (switcherScope !== 'all' && switcherScope !== 'unbound' && switcherScope !== 'global') ? [switcherScope] : [];
          const created = await api.createUiGraph({
            name: bound.length === 1 ? `${projectNameMap.get(bound[0]) || bound[0]} 主路由图` : '新建界面路由图',
            bound_projects: bound,
          });
          if (created?.graph) {
            recProj = created.graph.project;
            recGid = created.graph.id;
            activeKeyRef.current = { project: recProj, graphId: recGid };
            setProject(recProj);
            setGraphId(recGid);
            setGraph(created.graph);
            void refreshGraphList();
          }
        }
        const res = await api.startUiGraphRecording({
          project: recProj,
          graph_id: recGid,
          window_title: windowTitle,
          mode: recordMode,
          max_settle_ms: maxSettleMs,
          merge_into_existing: true,
        });
        if (res?.status) setRecStatus(res.status);
        toast?.(
          recordMode === 'manual'
            ? `已开启【手动打点】录图（${res?.status?.window_title || '当前前台'}）—— 操作页面稳定后按 ${hotkeys.capture} 自动连边，${hotkeys.toggle} 结束`
            : `已开启【自动跟手】录图（${res?.status?.window_title || '当前前台'}）—— 自动过滤黑屏过场，随时可按 ${hotkeys.capture} 手动确认，${hotkeys.toggle} 结束`,
          'info',
        );
      }
    } catch (e) {
      toast?.(e.message || '录图操作失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleManualCapture = async (linkPrevious = true) => {
    try {
      const res = await api.captureUiGraphRecorderScreen({ link_previous: linkPrevious });
      if (res?.status) setRecStatus(res.status);
      toast?.(res?.message || (res?.ok ? '已捕获当前界面' : '捕获失败'), res?.ok ? 'success' : 'warn');
    } catch (e) {
      toast?.(e.message || '手动打点失败', 'error');
    }
  };

  const handleUndoStep = async () => {
    try {
      const res = await api.undoUiGraphRecorderStep();
      if (res?.status) setRecStatus(res.status);
      toast?.(res?.message || '已撤销', res?.ok ? 'info' : 'warn');
    } catch (e) {
      toast?.(e.message || '撤销失败', 'error');
    }
  };

  const handleAutoLayout = () => {
    if (!graph) return;
    const before = snapshotCurrentPositions();
    if (Object.keys(before).length > 0) {
      pushLayoutUndo(before, userDraggedRef.current);
    }
    const arranged = applyPreferredStarLayout({ ...graph, layout_custom: false }, { force: true });
    userDraggedRef.current = false;
    const nextPositions = {};
    for (const [sid, sc] of Object.entries(arranged.screens || {})) {
      if (sc?.position) nextPositions[sid] = sc.position;
    }
    setGraph(arranged);
    scheduleAutoSaveLayout(nextPositions, false, 180);
    scheduleFitView(280);
    toast?.('已完成星图排布并保存（Ctrl+Z 可撤销回上一布局）', 'success');
  };

  const handleUndoLayout = useCallback(() => {
    if (!graph || layoutUndoRef.current.length === 0) return;
    const snap = layoutUndoRef.current[layoutUndoRef.current.length - 1];
    layoutUndoRef.current = layoutUndoRef.current.slice(0, -1);
    setUndoDepth(layoutUndoRef.current.length);
    if (!snap?.positions) return;
    userDraggedRef.current = Boolean(snap.layout_custom);
    setGraph((prev) => {
      if (!prev?.screens) return prev;
      const nextScreens = {};
      for (const [sid, sc] of Object.entries(prev.screens)) {
        nextScreens[sid] = snap.positions[sid] ? { ...sc, position: snap.positions[sid] } : sc;
      }
      return { ...prev, layout_custom: Boolean(snap.layout_custom), screens: nextScreens };
    });
    scheduleAutoSaveLayout(snap.positions, Boolean(snap.layout_custom), 180);
    toast?.('已撤销上一次节点布局调整', 'info');
  }, [graph, scheduleAutoSaveLayout, toast]);

  const handleToggleAlwaysOnTop = async () => {
    if (!window.meoDesktop?.setUiGraphAlwaysOnTop) return;
    const next = !alwaysOnTop;
    const res = await window.meoDesktop.setUiGraphAlwaysOnTop(next).catch(() => null);
    if (res?.ok) setAlwaysOnTop(Boolean(res.alwaysOnTop));
  };

  const handlePopoutWindow = () => {
    if (window.meoDesktop?.openUiGraphWindow) {
      void window.meoDesktop.openUiGraphWindow({ projectId: project, graphId, windowTitle });
      onClose?.();
      return;
    }
    const q = new URLSearchParams({ view: 'uigraph', project, graph: graphId });
    if (windowTitle) q.set('window', windowTitle);
    const pop = window.open(`${window.location.origin}/?${q.toString()}`, 'meo_uigraph_studio', 'width=1440,height=880,resizable=yes');
    if (pop) {
      pop.focus();
      onClose?.();
    }
  };

  const handleValidate = async () => {
    setBusy(true);
    try {
      const res = await api.validateUiGraph(project, graphId, { run_offline_eval: true });
      setValidation(res);
      const cols = res?.offline_eval?.collisions?.length || 0;
      const misses = res?.offline_eval?.self_misses?.length || 0;
      const errs = res?.structural?.errors?.length || 0;
      if (res?.ok) {
        toast?.(`全图体检通过！结构 0 错误，离线参考图 ${res?.offline_eval?.evaluated_refs || 0} 张全部 0 撞脸`, 'success');
      } else {
        toast?.(`发现问题：结构错误 ${errs} / 撞脸冲突 ${cols} / 自检漏报 ${misses}（已标红在画布上）`, 'warn');
      }
    } catch (e) {
      toast?.(e.message || '全图校验失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleTestRoute = async () => {
    if (!testTarget) {
      toast?.('请先选择目标界面', 'warn');
      return;
    }
    setBusy(true);
    try {
      const res = await api.testUiRoute(project, graphId, {
        target: testTarget,
        window_title: windowTitle,
        dry_run: testDryRun,
        execution_mode: testSession,
        start_screen: testDryRun ? testStart : '',
      });
      setTestResult(res);
      if (res?.ok) {
        toast?.(`${testDryRun ? '干跑规划' : '实机路由'}成功：${(res.path || []).join(' → ')}`, 'success');
      } else {
        toast?.(`路由未抵达（reason=${res?.reason || 'unknown'}）`, 'warn');
      }
    } catch (e) {
      toast?.(e.message || '路由试跑失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const selectedScreen = selectedNodeIds.length === 1 ? (graph?.screens?.[selectedNodeIds[0]] || null) : null;
  const selectedEdge = (selectedNodeIds.length === 0 && selectedEdgeId)
    ? ((graph?.edges || []).find((e) => e.id === selectedEdgeId) || null)
    : null;
  const isMultiSelect = selectedNodeIds.length > 1;
  const screenIds = Object.keys(graph?.screens || {});
  const globalEdges = (graph?.edges || []).filter((e) => e.from === '*');

  const knowledgeProjectId = useMemo(() => {
    const bp = Array.isArray(graph?.bound_projects) ? graph.bound_projects : [];
    const firstNonGlobal = bp.find((p) => p && p !== 'global');
    return firstNonGlobal || (project && project !== 'global' ? project : (bp[0] || 'global'));
  }, [graph?.bound_projects, project]);

  const openKnowledgeTarget = useCallback((opts = {}) => {
    const payload = { projectId: knowledgeProjectId, ...opts };
    if (typeof onOpenKnowledge === 'function') {
      onOpenKnowledge(payload);
      return;
    }
    if (window.meoDesktop?.openKnowledgeInMain) {
      void window.meoDesktop.openKnowledgeInMain(payload);
      return;
    }
    toast?.('请返回主窗口打开「知识库」查看', 'info');
  }, [knowledgeProjectId, onOpenKnowledge, toast]);

  // Auto-focus requested screen node once graph loads (P3 cross-link jump from Knowledge Center)
  useEffect(() => {
    if (!pendingFocusScreenId || !graph?.screens) return;
    if (!graph.screens[pendingFocusScreenId]) return;
    const sid = pendingFocusScreenId;
    setPendingFocusScreenId('');
    setShowInspector(true);
    setSelection({ kind: 'screen', id: sid });
    const pos = graph.screens[sid]?.position;
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
      setTimeout(() => {
        try { rf.setCenter(pos.x + 80, pos.y + 60, { zoom: 1.05, duration: 280 }); } catch { /* ignore */ }
      }, 60);
    }
  }, [pendingFocusScreenId, graph, setSelection, rf]);

  // P3: Load linked project knowledge entries for the currently selected screen
  useEffect(() => {
    if (!selectedScreen?.id || !knowledgeProjectId) {
      setScreenKnowledge([]);
      return;
    }
    let alive = true;
    setLoadingScreenKnowledge(true);
    api.projectKnowledge(knowledgeProjectId, { linked_screen: `${graphId}:${selectedScreen.id}` })
      .then((res) => {
        if (alive) setScreenKnowledge(Array.isArray(res?.knowledge) ? res.knowledge : []);
      })
      .catch(() => { if (alive) setScreenKnowledge([]); })
      .finally(() => { if (alive) setLoadingScreenKnowledge(false); });
    return () => { alive = false; };
  }, [selectedScreen?.id, graphId, knowledgeProjectId]);

  const refreshGraphList = useCallback(async () => {
    try {
      const res = await api.uiGraphs('');
      if (Array.isArray(res?.graphs)) setAllGraphs(res.graphs);
    } catch { /* ignore */ }
  }, []);

  const handleBatchDelete = useCallback(async (idsToDelete = selectedNodeIds) => {
    if (!graph || !Array.isArray(idsToDelete) || idsToDelete.length === 0) return;
    setBusy(true);
    try {
      await flushPendingLayoutSave();
      const res = await api.batchDeleteUiScreens(project, graphId, idsToDelete);
      if (res?.graph) {
        setGraph(res.graph);
        setSelection(null);
        clearHoverAll();
        void refreshGraphList();
        toast?.(`已批量删除 ${res.deleted_ids?.length || idsToDelete.length} 个界面节点（清理 ${res.removed_edges || 0} 条关联边）`, 'success');
      }
    } catch (e) {
      toast?.(e.message || '批量删除失败', 'error');
    } finally {
      setBusy(false);
    }
  }, [graph, project, graphId, selectedNodeIds, setSelection, clearHoverAll, flushPendingLayoutSave, refreshGraphList, toast]);

  const handleBatchLayer = useCallback(async (layer) => {
    if (!graph || selectedNodeIds.length === 0) return;
    setBusy(true);
    try {
      await flushPendingLayoutSave();
      const res = await api.batchUpdateUiScreens(project, graphId, selectedNodeIds, { layer });
      if (res?.graph) {
        setGraph(res.graph);
        toast?.(`已将 ${selectedNodeIds.length} 个节点批量改为「${LAYER_META[layer]?.label || layer}」`, 'success');
      }
    } catch (e) {
      toast?.(e.message || '批量修改层级失败', 'error');
    } finally {
      setBusy(false);
    }
  }, [graph, project, graphId, selectedNodeIds, flushPendingLayoutSave, toast]);

  const handleBatchMerge = useCallback(async (targetIdArg = '') => {
    if (!graph || selectedNodeIds.length < 2) return;
    const targetId = targetIdArg && selectedNodeIds.includes(targetIdArg) ? targetIdArg : selectedNodeIds[0];
    const sources = selectedNodeIds.filter((id) => id !== targetId);
    setBusy(true);
    try {
      await flushPendingLayoutSave();
      let latestGraph = graph;
      let totalMigrated = 0;
      for (const sid of sources) {
        const res = await api.mergeUiScreens(project, graphId, sid, targetId);
        if (res?.graph) latestGraph = res.graph;
        totalMigrated += Number(res?.migrated_edges || 0);
      }
      setGraph(latestGraph);
      setSelection({ kind: 'screen', id: targetId });
      setBatchMergeTarget('');
      void refreshGraphList();
      toast?.(`已将 ${sources.length} 个节点合并至「${latestGraph.screens?.[targetId]?.name || targetId}」（迁移 ${totalMigrated} 条边）`, 'success');
    } catch (e) {
      toast?.(e.message || '批量合并失败', 'error');
    } finally {
      setBusy(false);
    }
  }, [graph, project, graphId, selectedNodeIds, setSelection, flushPendingLayoutSave, refreshGraphList, toast]);

  const handleBatchAlign = useCallback((mode) => {
    if (selectedNodeIds.length < 2) return;
    const selSet = new Set(selectedNodeIds);
    const curNodes = nodesRef.current;
    const selNodes = curNodes.filter((n) => selSet.has(n.id));
    if (selNodes.length < 2) return;
    const before = snapshotCurrentPositions();
    if (Object.keys(before).length > 0) {
      pushLayoutUndo(before, userDraggedRef.current);
    }
    const nextPos = new Map();
    if (mode === 'alignY') {
      const avgY = Math.round(selNodes.reduce((sum, n) => sum + (n.position?.y || 0), 0) / selNodes.length);
      selNodes.forEach((n) => nextPos.set(n.id, { x: Math.round(n.position?.x || 0), y: avgY }));
    } else if (mode === 'alignX') {
      const avgX = Math.round(selNodes.reduce((sum, n) => sum + (n.position?.x || 0), 0) / selNodes.length);
      selNodes.forEach((n) => nextPos.set(n.id, { x: avgX, y: Math.round(n.position?.y || 0) }));
    } else if (mode === 'distX') {
      const sorted = [...selNodes].sort((a, b) => (a.position?.x || 0) - (b.position?.x || 0));
      const minX = sorted[0].position?.x || 0;
      const maxX = Math.max(sorted[sorted.length - 1].position?.x || 0, minX + (sorted.length - 1) * 180);
      const step = (maxX - minX) / Math.max(1, sorted.length - 1);
      sorted.forEach((n, i) => nextPos.set(n.id, { x: Math.round(minX + i * step), y: Math.round(n.position?.y || 0) }));
    } else if (mode === 'distY') {
      const sorted = [...selNodes].sort((a, b) => (a.position?.y || 0) - (b.position?.y || 0));
      const minY = sorted[0].position?.y || 0;
      const maxY = Math.max(sorted[sorted.length - 1].position?.y || 0, minY + (sorted.length - 1) * 165);
      const step = (maxY - minY) / Math.max(1, sorted.length - 1);
      sorted.forEach((n, i) => nextPos.set(n.id, { x: Math.round(n.position?.x || 0), y: Math.round(minY + i * step) }));
    }
    userDraggedRef.current = true;
    const mergedPositions = { ...before };
    for (const [id, p] of nextPos.entries()) mergedPositions[id] = p;
    setNodes((nds) => {
      const next = nds.map((n) => (nextPos.has(n.id) ? { ...n, position: nextPos.get(n.id) } : n));
      nodesRef.current = next;
      return next;
    });
    setGraph((prev) => {
      if (!prev?.screens) return prev;
      const nextScreens = {};
      for (const [sid, sc] of Object.entries(prev.screens)) {
        nextScreens[sid] = mergedPositions[sid] ? { ...sc, position: mergedPositions[sid] } : sc;
      }
      return { ...prev, layout_custom: true, screens: nextScreens };
    });
    scheduleAutoSaveLayout(mergedPositions, true, 220);
  }, [selectedNodeIds, snapshotCurrentPositions, pushLayoutUndo, scheduleAutoSaveLayout]);

  const handleSelectAll = useCallback(() => {
    setSelectedEdgeId(null);
    setNodes((nds) => nds.map((n) => ({ ...n, selected: true })));
  }, []);

  const openCreateGraphModal = useCallback((overrideBounds = null) => {
    setSwitcherOpen(false);
    setCreateError('');
    setNewGraphName('');
    setNewGraphId('');
    setNewGraphCoordFit('edge_auto');
    if (Array.isArray(overrideBounds)) {
      setNewGraphBounds(overrideBounds.filter((pid) => pid && pid !== 'global'));
    } else if (switcherScope !== 'all' && switcherScope !== 'unbound' && switcherScope !== 'global') {
      setNewGraphBounds([switcherScope]);
    } else if (Array.isArray(graph?.bound_projects) && graph.bound_projects.length > 0) {
      setNewGraphBounds(graph.bound_projects.filter((pid) => pid && pid !== 'global'));
    } else {
      setNewGraphBounds([]);
    }
    setCreatingGraph(true);
  }, [switcherScope, graph]);

  const handleCreateGraph = async () => {
    const name = newGraphName.trim();
    if (!name) {
      setCreateError('请先填写图谱名称（例如：家园系统 / 活动专题 / 通用登录）');
      createNameInputRef.current?.focus();
      return;
    }
    setCreateError('');
    setBusy(true);
    try {
      const cleanBounds = newGraphBounds.filter((pid) => pid && pid !== 'global');
      const res = await api.createUiGraph({
        name,
        id: newGraphId.trim() || undefined,
        bound_projects: cleanBounds,
        coord_fit: newGraphCoordFit || 'edge_auto',
      });
      if (res?.graph) {
        const g = res.graph;
        // Synchronously update activeKeyRef & invalidate any in-flight loads before state setters
        loadSeqRef.current += 1;
        activeKeyRef.current = { project: g.project, graphId: g.id };
        setCreatingGraph(false);
        setNewGraphName('');
        setNewGraphId('');
        setProject(g.project);
        setGraphId(g.id);
        setGraph(g);
        setNodes([]);
        setDirtyPositions(false);
        setSelection(null);
        setValidation(null);
        setTestResult(null);
        setConfirmDeleteGraph(false);
        // Optimistically add summary to list, then refresh from backend
        setAllGraphs((prev) => [
          {
            id: g.id,
            project: g.project,
            bound_projects: g.bound_projects || [],
            name: g.name,
            description: g.description || '',
            coord_fit: g.coord_fit || 'edge_auto',
            reference_width: g.reference_width || 1920,
            reference_height: g.reference_height || 1080,
            screen_count: Object.keys(g.screens || {}).length,
            edge_count: (g.edges || []).length,
            updated_at: g.updated_at || '',
          },
          ...prev.filter((item) => !(item.project === g.project && item.id === g.id)),
        ]);
        void refreshGraphList();
        toast?.(`已创建界面路由图「${g.name}」${g.bound_projects?.length ? `（已绑定 ${g.bound_projects.length} 个游戏）` : '（独立通用）'}`, 'success');
      } else {
        setCreateError('创建失败：服务端未返回图谱数据');
      }
    } catch (e) {
      const msg = e.message || '新建界面路由图失败';
      setCreateError(msg);
      toast?.(msg, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleBindProject = async (pid) => {
    if (!graph || !pid || pid === 'global') return;
    const cur = Array.isArray(graph.bound_projects) ? graph.bound_projects : [];
    const next = cur.includes(pid) ? cur.filter((x) => x !== pid) : [...cur, pid];
    setBusy(true);
    try {
      const res = await api.updateUiGraphMeta(project, graphId, { bound_projects: next });
      if (res?.graph) {
        setGraph(res.graph);
        await refreshGraphList();
        toast?.(
          next.length === 0
            ? '已解绑全部游戏（转为独立通用界面图）'
            : `已更新绑定游戏（当前绑定 ${next.length} 个）`,
          'success',
        );
      }
    } catch (e) {
      toast?.(e.message || '更新绑定失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDuplicateGraph = async (srcProj = project, srcGid = graphId, srcName = graph?.name, srcBounds = graph?.bound_projects) => {
    if (!srcProj || !srcGid) return;
    setBusy(true);
    try {
      const res = await api.duplicateUiGraph(srcProj, srcGid, {
        name: `${srcName || srcGid} (副本)`,
        bound_projects: Array.isArray(srcBounds) ? [...srcBounds] : [],
      });
      if (res?.graph) {
        const g = res.graph;
        loadSeqRef.current += 1;
        activeKeyRef.current = { project: g.project, graphId: g.id };
        setSwitcherOpen(false);
        setProject(g.project);
        setGraphId(g.id);
        setGraph(g);
        setSelection(null);
        setValidation(null);
        setTestResult(null);
        await refreshGraphList();
        toast?.(`已复制为新图谱「${g.name}」`, 'success');
      }
    } catch (e) {
      toast?.(e.message || '复制图谱失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteCurrentGraph = async () => {
    if (!graph) return;
    const deletedName = graph.name;
    setBusy(true);
    try {
      await api.deleteUiGraph(project, graphId);
      setConfirmDeleteGraph(false);
      setSelection(null);
      setValidation(null);
      setTestResult(null);
      const listRes = await api.uiGraphs('').catch(() => ({ graphs: [] }));
      const nextList = Array.isArray(listRes?.graphs) ? listRes.graphs : [];
      setAllGraphs(nextList);
      const fallback = nextList[0] || null;
      if (fallback) {
        selectGraph(fallback.project, fallback.id);
      } else {
        loadSeqRef.current += 1;
        activeKeyRef.current = { project: 'global', graphId: 'default' };
        setGraph(null);
        setNodes([]);
      }
      toast?.(`已删除界面路由图「${deletedName}」`, 'success');
    } catch (e) {
      toast?.(e.message || '删除图谱失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  // Reset active reference screenshot tab when selecting a different screen
  useEffect(() => {
    setActiveRefIdx(0);
  }, [selectedScreen?.id]);

  // Canvas keyboard shortcuts: Ctrl+S save, Ctrl+Z undo layout, Ctrl+A select all, Del batch delete, Esc close/clear, V/H tool
  useEffect(() => {
    if (lightbox || adaptation) return undefined;
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (graph && !creatingGraph && !addingScreen) {
          e.preventDefault();
          void handleSaveGraph();
        }
        return;
      }
      if (e.key === 'Escape') {
        if (creatingGraph) { setCreatingGraph(false); return; }
        if (addingScreen) { setAddingScreen(false); return; }
        if (switcherOpen) { setSwitcherOpen(false); return; }
      }
      if (creatingGraph || addingScreen) return;
      const tag = String(e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        if (layoutUndoRef.current.length > 0) {
          e.preventDefault();
          handleUndoLayout();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        if (nodes.length > 0) {
          e.preventDefault();
          handleSelectAll();
        }
        return;
      }
      if (e.key === 'Escape') {
        if (selectedNodeIds.length > 0 || selectedEdgeId) {
          e.preventDefault();
          setSelection(null);
        }
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === 'v' || e.key === 'V') {
          setCanvasTool('select');
          return;
        }
        if (e.key === 'h' || e.key === 'H') {
          setCanvasTool('pan');
          return;
        }
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedNodeIds.length > 0) {
          e.preventDefault();
          void handleBatchDelete(selectedNodeIds);
        } else if (selectedEdgeId && graph) {
          e.preventDefault();
          void api.deleteUiEdge(project, graphId, selectedEdgeId).then((res) => {
            if (res?.graph) setGraph(res.graph);
            setSelectedEdgeId(null);
            toast?.('已删除选中跳转边', 'info');
          }).catch((err) => toast?.(err.message || '删除边失败', 'error'));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightbox, adaptation, creatingGraph, addingScreen, switcherOpen, nodes.length, selectedNodeIds, selectedEdgeId, graph, project, graphId, handleSaveGraph, handleUndoLayout, handleSelectAll, handleBatchDelete, setSelection, toast]);

  const updateSelectedScreen = (patch) => {
    if (!selectedScreen || !graph) return;
    setGraph({
      ...graph,
      screens: {
        ...graph.screens,
        [selectedScreen.id]: { ...selectedScreen, ...patch },
      },
    });
    setDirtyPositions(true);
  };

  const updateSelectedEdge = (patch) => {
    if (!selectedEdge || !graph) return;
    setGraph({
      ...graph,
      edges: (graph.edges || []).map((e) => (e.id === selectedEdge.id ? { ...e, ...patch } : e)),
    });
    setDirtyPositions(true);
  };

  const handleCaptureRef = async (sid) => {
    setBusy(true);
    try {
      await flushPendingLayoutSave();
      const res = await api.addUiScreenRef(project, graphId, sid, {
        capture_window: true,
        window_title: windowTitle,
        note: '画布快捷截屏',
      });
      if (res?.graph) setGraph(res.graph);
      toast?.(`已截取当前窗口作为「${sid}」的参考截图`, 'success');
    } catch (e) {
      toast?.(e.message || '截屏入库失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleQuickAddBackEdge = async (sid) => {
    try {
      await flushPendingLayoutSave();
      const res = await api.upsertUiEdge(project, graphId, {
        from: sid,
        to: '$back',
        cost: 1.2,
        label: '关闭返回 ($back)',
        action: { kind: 'click', x: 1852, y: 48, button: 'left' },
      });
      if (res?.graph) {
        setGraph(res.graph);
        setSelection({ kind: 'edge', id: res.edge.id });
        toast?.('已添加动态栈返回边 ($back)，可点参考图拾取关闭按钮坐标', 'success');
      }
    } catch (e) {
      toast?.(e.message || '添加返回边失败', 'error');
    }
  };

  const handleAddGlobalEdge = async () => {
    const firstTarget = screenIds[0];
    if (!firstTarget) {
      toast?.('请先至少添加一个界面节点', 'warn');
      return;
    }
    try {
      await flushPendingLayoutSave();
      const res = await api.upsertUiEdge(project, graphId, {
        from: '*',
        to: firstTarget,
        cost: 0.85,
        label: '全局快捷键',
        action: { kind: 'key', key: 'escape', holdMs: 60 },
      });
      if (res?.graph) {
        setGraph(res.graph);
        setSelection({ kind: 'edge', id: res.edge.id });
        toast?.('已添加全局直达边 (from="*")', 'success');
      }
    } catch (e) {
      toast?.(e.message || '添加全局边失败', 'error');
    }
  };

  const shellStyle = standalone
    ? undefined
    : (maximized
      ? { left: 12, top: 12, width: 'calc(100vw - 24px)', height: 'calc(100vh - 24px)' }
      : { left: winBox.x, top: winBox.y, width: winBox.w, height: winBox.h });

  const stateBadgeText = recStatus?.state === 'waiting_blank_fade'
    ? `⏳ 正在过滤黑屏/过场 (${((recStatus.pending_wait_ms || 0) / 1000).toFixed(1)}s)`
    : recStatus?.state === 'settling'
      ? `⏳ 等待画面落稳 (${((recStatus.pending_wait_ms || 0) / 1000).toFixed(1)}s)`
      : recStatus?.state === 'waiting_long_load'
        ? `⏳ 长加载待补链 (${((recStatus.pending_wait_ms || 0) / 1000).toFixed(1)}s)，页面就绪后自动补连`
        : (recStatus?.mode === 'manual' ? '手动打点待命' : '跟手监听中');

  const lastRecEvent = Array.isArray(recStatus?.recent_events) && recStatus.recent_events.length > 0
    ? recStatus.recent_events[recStatus.recent_events.length - 1]
    : null;

  const activeBoundNames = useMemo(() => {
    const arr = Array.isArray(graph?.bound_projects) ? graph.bound_projects : [];
    return arr.map((pid) => projectNameMap.get(pid) || pid);
  }, [graph?.bound_projects, projectNameMap]);

  const effectiveShowInspector = showInspector && Boolean(graph);

  return (
    <div
      className={standalone ? 'uigraph-shell uigraph-standalone' : `uigraph-shell uigraph-floating ${maximized ? 'maximized' : ''}`}
      style={shellStyle}
    >
      {/* Row 1: Clean 3-Zone Header (Graph Switcher + Target Window + View/Window Controls) */}
      <div
        className={`uigraph-header ${!standalone && !maximized ? 'draggable' : ''}`}
        onPointerDown={startDragWindow}
      >
        <div className="uigraph-header-left">
          <div className="uigraph-brand">
            <Network size={16} color="var(--accent-2)" />
            <h3>界面路由图</h3>
          </div>

          {/* Unified Graph Switcher Popover (Filter + Search + Jump — never blanks active canvas!) */}
          <div className="uigraph-switcher-wrap" ref={switcherRef}>
            <button
              type="button"
              className={`uigraph-switcher-btn ${switcherOpen ? 'open' : ''}`}
              onClick={() => setSwitcherOpen((v) => !v)}
              title="点击筛选或切换界面路由图谱（同一游戏支持多张独立图谱）"
            >
              <span className="uigraph-switcher-name">
                {graph ? (graph.name || graph.id) : (loading ? '加载中...' : '选择或新建图谱')}
              </span>
              {graph && (
                <span className={`uigraph-switcher-tag ${activeBoundNames.length === 0 ? 'unbound' : ''}`}>
                  {activeBoundNames.length === 0
                    ? '独立通用'
                    : (activeBoundNames.length === 1 ? activeBoundNames[0] : `绑 ${activeBoundNames.length} 个游戏`)}
                </span>
              )}
              {graph && (
                <span className="uigraph-switcher-count">
                  {screenIds.length}页 · {(graph?.edges || []).length}边
                </span>
              )}
              <ChevronDown size={14} className={`uigraph-switcher-chev ${switcherOpen ? 'open' : ''}`} />
            </button>

            {switcherOpen && (
              <div className="uigraph-switcher-popover" onPointerDown={(e) => e.stopPropagation()}>
                <div className="uigraph-switcher-search">
                  <Search size={13} />
                  <input
                    placeholder="搜索图谱名称、ID 或绑定游戏..."
                    value={switcherQuery}
                    onChange={(e) => setSwitcherQuery(e.target.value)}
                  />
                  {switcherQuery && (
                    <button type="button" className="icon-btn micro" onClick={() => setSwitcherQuery('')} title="清空搜索">
                      <X size={11} />
                    </button>
                  )}
                </div>

                <div className="uigraph-switcher-scopes">
                  <button
                    type="button"
                    className={`uigraph-scope-pill ${switcherScope === 'all' ? 'active' : ''}`}
                    onClick={() => setSwitcherScope('all')}
                  >
                    全部 <span>{allGraphs.length}</span>
                  </button>
                  <button
                    type="button"
                    className={`uigraph-scope-pill ${switcherScope === 'unbound' ? 'active' : ''}`}
                    onClick={() => setSwitcherScope('unbound')}
                  >
                    独立通用 <span>{allGraphs.filter((g) => !g.bound_projects || g.bound_projects.length === 0).length}</span>
                  </button>
                  {bindableProjects.map((p) => {
                    const cnt = allGraphs.filter((g) => Array.isArray(g.bound_projects) && g.bound_projects.includes(p.id)).length;
                    return (
                      <button
                        type="button"
                        key={p.id}
                        className={`uigraph-scope-pill ${switcherScope === p.id ? 'active' : ''}`}
                        onClick={() => setSwitcherScope(p.id)}
                      >
                        {p.name} <span>{cnt}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="uigraph-switcher-list">
                  {switcherGraphs.length === 0 ? (
                    <div className="uigraph-switcher-empty">
                      <p>{switcherQuery ? '未找到匹配的界面路由图' : '当前分类下还没有界面路由图'}</p>
                      <button
                        type="button"
                        className="btn small primary"
                        onClick={() => openCreateGraphModal(
                          switcherScope !== 'all' && switcherScope !== 'unbound' ? [switcherScope] : [],
                        )}
                      >
                        <FolderPlus size={12} /> 在此分类下新建图谱
                      </button>
                    </div>
                  ) : (
                    switcherGraphs.map((g) => {
                      const isActive = Boolean(graph && g.project === project && g.id === graphId);
                      const bounds = Array.isArray(g.bound_projects) ? g.bound_projects : [];
                      return (
                        <div
                          key={`${g.project}:::${g.id}`}
                          className={`uigraph-switcher-item ${isActive ? 'active' : ''}`}
                          onClick={() => selectGraph(g.project, g.id)}
                        >
                          <div className="uigraph-switcher-item-main">
                            <div className="uigraph-switcher-item-top">
                              <strong className="uigraph-switcher-item-title">{g.name || g.id}</strong>
                              <code className="uigraph-switcher-item-id">{g.id}</code>
                              {isActive && <Check size={13} className="uigraph-switcher-check" />}
                            </div>
                            <div className="uigraph-switcher-item-meta">
                              <span>{g.screen_count} 界面 · {g.edge_count} 边</span>
                              {bounds.length === 0 ? (
                                <span className="uigraph-mini-badge unbound">独立通用</span>
                              ) : (
                                bounds.slice(0, 2).map((pid) => (
                                  <span key={pid} className="uigraph-mini-badge">
                                    {projectNameMap.get(pid) || pid}
                                  </span>
                                ))
                              )}
                              {bounds.length > 2 && <span className="uigraph-mini-badge">+{bounds.length - 2}</span>}
                            </div>
                          </div>
                          <button
                            type="button"
                            className="icon-btn micro uigraph-switcher-copy"
                            disabled={busy}
                            title="复制此图谱为新副本"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              void handleDuplicateGraph(g.project, g.id, g.name, g.bound_projects);
                            }}
                          >
                            <Copy size={12} />
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>

                <div className="uigraph-switcher-foot">
                  <button
                    type="button"
                    className="btn small primary full-w"
                    onClick={() => openCreateGraphModal(
                      switcherScope !== 'all' && switcherScope !== 'unbound' ? [switcherScope] : [],
                    )}
                  >
                    <FolderPlus size={13} /> 新建界面路由图
                  </button>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className="btn small primary"
            onClick={() => openCreateGraphModal()}
            title="自由创建新的界面路由图（支持独立通用或绑定 1 个/多个游戏）"
          >
            <FolderPlus size={13} /> 新建图
          </button>
        </div>

        <div className="uigraph-header-center">
          <div className="uigraph-window-pill" title="录制与试跑的目标窗口">
            <Monitor size={13} className="uigraph-window-ico" />
            <select value={windowTitle} onChange={(e) => setWindowTitle(e.target.value)}>
              <option value="">当前前台窗口</option>
              {windows.map((w) => <option key={w.hwnd} value={w.title}>{w.title}</option>)}
            </select>
            <button type="button" className="icon-btn tiny" onClick={refreshWindowsLocal} title="刷新窗口列表">
              <RefreshCw size={12} />
            </button>
          </div>
        </div>

        <div className="uigraph-win-controls">
          <div className="uigraph-icon-group">
            <button
              type="button"
              className={`icon-btn tiny ${showThumbs ? 'active' : ''}`}
              onClick={() => setShowThumbs((v) => !v)}
              title={showThumbs ? '切换为纯净神经气泡球' : '在气泡内显示页面缩略图'}
            >
              <ImageIcon size={14} />
            </button>
            <button
              type="button"
              className={`icon-btn tiny ${alwaysShowLabels ? 'active' : ''}`}
              onClick={() => setAlwaysShowLabels((v) => !v)}
              title={alwaysShowLabels ? '仅悬停/聚焦时显示连线动作标签（更清爽）' : '常显全部连线动作标签'}
            >
              <Tag size={14} />
            </button>
            <button
              type="button"
              className={`icon-btn tiny ${showHoverPreview ? 'active' : ''}`}
              onClick={() => {
                setShowHoverPreview((v) => {
                  const next = !v;
                  try { localStorage.setItem('meo-uigraph-hover-preview', next ? '1' : '0'); } catch { /* ignore */ }
                  if (!next) setHoverPreviewId(null);
                  return next;
                });
              }}
              title={showHoverPreview ? '关闭节点悬停截图预览卡（专注拖动排版）' : '开启节点悬停截图预览卡（智能避让鼠标）'}
            >
              {showHoverPreview ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>
            <button
              type="button"
              className={`icon-btn tiny ${effectiveShowInspector ? 'active' : ''}`}
              disabled={!graph}
              onClick={() => setShowInspector((v) => !v)}
              title={showInspector ? '收起右侧属性栏（全宽查看关系网）' : '展开右侧属性栏'}
            >
              {showInspector ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
            </button>
            {standalone && window.meoDesktop?.setUiGraphAlwaysOnTop && (
              <>
                <span className="uigraph-icon-sep" />
                <button
                  type="button"
                  className={`icon-btn tiny ${alwaysOnTop ? 'active' : ''}`}
                  onClick={handleToggleAlwaysOnTop}
                  title={alwaysOnTop ? '取消窗口置顶悬浮' : '窗口置顶悬浮在游戏/软件上方'}
                >
                  {alwaysOnTop ? <Pin size={14} /> : <PinOff size={14} />}
                </button>
              </>
            )}
            {!standalone && (
              <>
                <span className="uigraph-icon-sep" />
                <button type="button" className="icon-btn tiny" onClick={handlePopoutWindow} title="弹出为独立悬浮窗口">
                  <ExternalLink size={14} />
                </button>
                <button type="button" className="icon-btn tiny" onClick={() => setMaximized((v) => !v)} title={maximized ? '还原窗口大小' : '最大化'}>
                  {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
                <button type="button" className="icon-btn tiny" onClick={onClose} title="关闭"><X size={15} /></button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Row 2: Action & Recording Toolbar */}
      <div className="uigraph-actionbar">
        <div className="uigraph-action-left">
          <div className="uigraph-mode-seg" title="自动跟手：点击即自动等落稳连边（自动滤黑屏+长加载补链）；手动打点：记住操作后按快捷键精准落点">
            <button
              type="button"
              className={recordMode === 'auto' ? 'active' : ''}
              disabled={recStatus?.recording}
              onClick={() => setRecordMode('auto')}
            >
              <Sparkles size={12} /> 自动跟手
            </button>
            <button
              type="button"
              className={recordMode === 'manual' ? 'active' : ''}
              disabled={recStatus?.recording}
              onClick={() => setRecordMode('manual')}
            >
              <Hand size={12} /> 手动打点
            </button>
          </div>

          {recordMode === 'auto' && !recStatus?.recording && (
            <select
              className="uigraph-settle-sel"
              value={maxSettleMs}
              onChange={(e) => setMaxSettleMs(Number(e.target.value) || 8000)}
              title="长加载页面最长稳定等待时长（超时后仍会自动转入待补链队列，不会丢边）"
            >
              <option value={6000}>稳帧上限 6s</option>
              <option value={8000}>稳帧上限 8s</option>
              <option value={15000}>长加载 15s</option>
              <option value={25000}>超长加载 25s</option>
            </select>
          )}

          <button
            type="button"
            className={`btn small ${recStatus?.recording ? 'danger' : 'accent'}`}
            disabled={busy}
            onClick={handleToggleRecording}
            title={`全局快捷键 ${hotkeys.toggle} 可随时在游戏内直接开始/停止录图`}
          >
            {recStatus?.recording ? <Square size={12} /> : <Circle size={12} />}
            {recStatus?.recording
              ? `停止并合成 (${recStatus.transitions_captured || 0} 边 · ${hotkeys.toggle})`
              : `${recordMode === 'manual' ? '开始手动录图' : '开始跟手录图'} (${hotkeys.toggle})`}
          </button>

          {recStatus?.recording && (
            <>
              <button
                type="button"
                className="btn small primary"
                onClick={() => handleManualCapture(true)}
                title={`全局快捷键 ${hotkeys.capture}：截取当前稳定页面并自动绑定上一次操作为入口边`}
              >
                <Camera size={12} /> 打点连边 ({hotkeys.capture})
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() => handleManualCapture(false)}
                title={`全局快捷键 ${hotkeys.standalone}：仅记录当前界面作为新起点，不从上一界面连边`}
              >
                独立点 ({hotkeys.standalone})
              </button>
              <button
                type="button"
                className="btn small ghost"
                onClick={handleUndoStep}
                title={`全局快捷键 ${hotkeys.undo}：撤销刚录制的最后一步或取消等待`}
              >
                <Undo2 size={12} /> 撤销 ({hotkeys.undo})
              </button>
            </>
          )}
        </div>

        <div className="uigraph-action-right">
          {layoutSaveState === 'saving' && (
            <span className="uigraph-autosave-pill saving">保存布局中...</span>
          )}
          {layoutSaveState === 'saved' && !dirtyPositions && (
            <span className="uigraph-autosave-pill saved"><Check size={11} /> 布局已保存</span>
          )}
          {undoDepth > 0 && (
            <button
              type="button"
              className="btn small ghost"
              onClick={handleUndoLayout}
              title="撤销上一次拖拽 / 对齐 / 自动排布 (Ctrl+Z)"
            >
              <Undo2 size={12} /> 撤布局
            </button>
          )}
          <button
            type="button"
            className="btn small"
            disabled={!graph || screenIds.length < 2}
            onClick={handleAutoLayout}
            title="智能分层星图排布（按核心枢纽扇形散开、同组连线邻近聚类、零穿线防遮挡，Ctrl+Z 可撤销）"
          >
            <Orbit size={13} /> 星图排布
          </button>
          <button
            type="button"
            className="btn small"
            disabled={busy || !graph}
            onClick={handleValidate}
            title="结构校验 + 离线参考图混淆矩阵冲突体检"
          >
            <ShieldCheck size={13} /> 冲突体检
          </button>
          <button type="button" className="btn small" disabled={busy || !graph || !screenIds.length || recStatus?.recording || layoutSaveState === 'saving'}
            title="离线对比改版界面并平移锚点与出边坐标"
            onClick={async () => {
              if (dirtyPositions) return toast?.('请先保存图谱中的修改', 'warn');
              await flushPendingLayoutSave();
              setAdaptation(true);
            }}>
            <Crosshair size={13} /> 适配校准
          </button>
          <button
            type="button"
            className="btn small"
            disabled={!graph}
            onClick={() => {
              setAddScreenError('');
              setNewScreenName('');
              setNewScreenId('');
              setAddingScreen(true);
            }}
          >
            <Plus size={13} /> 添加界面
          </button>
          <button
            type="button"
            className="btn small"
            disabled={!graph || screenIds.length === 0}
            onClick={handleAddGlobalEdge}
            title="添加任意页面可用的全局快捷键直达边"
          >
            <Zap size={13} /> 全局边
          </button>
          <button
            type="button"
            className={`btn small ${dirtyPositions ? 'primary' : ''}`}
            disabled={busy || !graph}
            onClick={() => handleSaveGraph()}
          >
            <Save size={13} /> {dirtyPositions ? '保存 *' : '保存'}
          </button>
        </div>
      </div>

      {/* Live Recording Status & Hotkey Banner */}
      {recStatus?.recording && (
        <div className={`uigraph-rec-banner ${recStatus.state === 'waiting_blank_fade' || recStatus.state === 'waiting_long_load' ? 'warn' : ''}`}>
          <span className="uigraph-rec-dot" />
          <strong>{recStatus.mode === 'manual' ? '手动打点模式' : '自动跟手模式'}</strong>
          <span className="uigraph-rec-state">{stateBadgeText}</span>
          <span className="uigraph-rec-stat">已录 {recStatus.transitions_captured || 0} 边 / {recStatus.standalone_captured || 0} 锚点</span>
          {(recStatus.ignored_blanks || 0) > 0 && (
            <span className="uigraph-rec-stat">已滤过场黑屏 {recStatus.ignored_blanks}</span>
          )}
          {recStatus.mode === 'manual' && (
            <span className="uigraph-rec-lastact">
              {recStatus.last_action_label ? `已记忆操作：${recStatus.last_action_label}` : '请在游戏/软件中点击跳转后按打点键'}
            </span>
          )}
          {lastRecEvent && <span className="uigraph-rec-log">{lastRecEvent.text}</span>}
        </div>
      )}

      <div className={`uigraph-body ${effectiveShowInspector ? 'with-inspector' : 'canvas-only'}`}>
        {/* Center React Flow Canvas */}
        <div
          className="uigraph-canvas-wrap"
          ref={canvasWrapRef}
          onMouseMove={(e) => {
            if ((hoveredNodeId || hoverPreviewId) && !isInteractingRef.current) {
              updateHoverDockFromClient(e.clientX, e.clientY);
            }
          }}
          onPointerDown={() => {
            if (hoverDelayTimerRef.current) {
              clearTimeout(hoverDelayTimerRef.current);
              hoverDelayTimerRef.current = null;
            }
            setHoverPreviewId(null);
          }}
          onMouseLeave={() => {
            clearHoverAll();
          }}
        >
          {loading ? (
            <div className="uigraph-empty">正在加载界面路由图...</div>
          ) : !graph ? (
            <div className="uigraph-empty-cta">
              <div className="uigraph-empty-icon">
                <Network size={30} color="var(--accent)" />
              </div>
              <h4>工作区尚未创建界面路由图</h4>
              <p>界面路由图完全自由独立：既可为同一游戏拆分多张专题路由网（如主菜单、家园、活动），也可先建独立通用图再随时绑定到任意游戏。</p>
              <div className="uigraph-empty-actions">
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => openCreateGraphModal()}
                >
                  <FolderPlus size={14} /> 新建界面路由图
                </button>
                {allGraphs.length > 0 && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => selectGraph(allGraphs[0].project, allGraphs[0].id)}
                  >
                    打开已有图谱「{allGraphs[0].name}」
                  </button>
                )}
              </div>
            </div>
          ) : (
            <ReactFlow
              nodes={displayNodes}
              edges={rfEdges}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              onNodesChange={onNodesChange}
              onNodeDragStart={onNodeOrSelectionDragStart}
              onNodeDragStop={onNodeOrSelectionDragStop}
              onSelectionDragStart={onNodeOrSelectionDragStart}
              onSelectionDragStop={onNodeOrSelectionDragStop}
              onMoveStart={() => {
                clearHoverAll();
              }}
              onConnect={handleConnect}
              onNodeClick={(ev, node) => {
                if (!ev.shiftKey && !ev.ctrlKey && !ev.metaKey) {
                  setSelectedEdgeId(null);
                  setMergeTargetId('');
                  setPickTarget(null);
                  setShowInspector(true);
                }
              }}
              onEdgeClick={(_, edge) => {
                setSelection({ kind: 'edge', id: edge.data?.realEdgeId || edge.id });
                setPickTarget(null);
                setShowInspector(true);
              }}
              onPaneClick={() => { setSelection(null); setPickTarget(null); clearHoverAll(); }}
              selectionOnDrag={canvasTool === 'select'}
              panOnDrag={canvasTool === 'select' ? [1, 2] : true}
              selectionMode={SelectionMode.Partial}
              multiSelectionKeyCode={['Control', 'Meta', 'Shift']}
              deleteKeyCode={null}
              proOptions={{ hideAttribution: true }}
              fitView
              fitViewOptions={{ padding: 0.22 }}
              minZoom={0.2}
              maxZoom={1.8}
            >
              <Background variant={BackgroundVariant.Dots} gap={24} size={1.1} />
              <Controls showInteractive={false} />
              <MiniMap
                style={{ width: 164, height: 108 }}
                nodeStrokeWidth={2}
                nodeColor={(n) => (LAYER_META[n.data?.screen?.layer]?.color || '#7c5cff')}
                zoomable
                pannable
              />
            </ReactFlow>
          )}

          {/* Top-Left Canvas Tool Switcher (Marquee Select vs Hand Pan) */}
          {graph && (
            <div className="uigraph-canvas-tools">
              <div className="uigraph-mode-seg" title="框选模式：左键拖拽画框多选，右键/中键平移；抓手模式：左键平移，Shift+左键框选">
                <button
                  type="button"
                  className={canvasTool === 'select' ? 'active' : ''}
                  onClick={() => setCanvasTool('select')}
                  title="框选模式 (V)：左键拉框多选节点，选中后拖拽任一节点可批量移动；右键/中键拖动画布"
                >
                  <MousePointer2 size={12} /> 框选 (V)
                </button>
                <button
                  type="button"
                  className={canvasTool === 'pan' ? 'active' : ''}
                  onClick={() => setCanvasTool('pan')}
                  title="抓手模式 (H)：左键平移画布，按住 Shift + 左键拉框多选"
                >
                  <Hand size={12} /> 平移 (H)
                </button>
              </div>
              {screenIds.length > 0 && (
                <button
                  type="button"
                  className="btn small"
                  onClick={handleSelectAll}
                  title="全选画布全部节点 (Ctrl+A)"
                >
                  <CheckSquare size={12} /> 全选
                </button>
              )}
            </div>
          )}

          {/* Floating Batch Action Bar when >= 2 nodes are box-selected */}
          {isMultiSelect && (
            <div className="uigraph-batch-bar">
              <strong>已框选 {selectedNodeIds.length} 个节点</strong>
              <span className="uigraph-batch-sep" />
              <button type="button" className="btn tiny" onClick={() => handleBatchAlign('alignY')} title="水平对齐选中节点">
                <AlignCenterVertical size={12} /> 水平对齐
              </button>
              <button type="button" className="btn tiny" onClick={() => handleBatchAlign('alignX')} title="垂直对齐选中节点">
                <AlignCenterHorizontal size={12} /> 垂直对齐
              </button>
              <button type="button" className="btn tiny" onClick={() => handleBatchAlign('distX')} title="水平等距分布">
                <AlignHorizontalSpaceAround size={12} />
              </button>
              <button type="button" className="btn tiny" onClick={() => handleBatchAlign('distY')} title="垂直等距分布">
                <AlignVerticalSpaceAround size={12} />
              </button>
              <span className="uigraph-batch-sep" />
              <button type="button" className="btn tiny" disabled={busy} onClick={() => handleBatchMerge()} title="将所有选中重复节点合并为一个（自动迁移全部边和参考图）">
                <GitMerge size={12} /> 合并为一
              </button>
              <button type="button" className="btn tiny danger" disabled={busy} onClick={() => handleBatchDelete()} title="批量删除选中的全部节点及其关联边 (Delete)">
                <Trash2 size={12} /> 批量删除 ({selectedNodeIds.length})
              </button>
              <button type="button" className="icon-btn micro" onClick={() => setSelection(null)} title="取消多选 (ESC)">
                <X size={12} />
              </button>
            </div>
          )}
          {/* Hover 16:9 HD Preview Popover (smart 4-corner cursor-avoidance + instant hide during drag) */}
          {showHoverPreview && !isCanvasInteracting && !isMultiSelect && hoverPreviewId && graph?.screens?.[hoverPreviewId] && (() => {
            const hsc = graph.screens[hoverPreviewId];
            const hmeta = LAYER_META[hsc.layer] || LAYER_META.screen;
            const hm = bubbleMetrics[hoverPreviewId] || { inDegree: 0, outDegree: 0 };
            const href0 = Array.isArray(hsc.refs) && hsc.refs[0] ? hsc.refs[0] : null;
            const hOutEdges = (graph.edges || []).filter((e) => e.from === hoverPreviewId);
            const hOverlays = hOutEdges.map((e) => ({
              id: e.id,
              action: e.action,
              isBack: e.to === '$back',
              targetLabel: e.to === '$back' ? '返回' : (graph.screens[e.to]?.name || e.to),
            }));
            return (
              <div className={`neural-hover-card dock-${hoverDock}`}>
                <div className="neural-hover-head">
                  <span className="uigraph-layer-pill" style={{ background: `${hmeta.color}22`, color: hmeta.color }}>{hmeta.label}</span>
                  <strong>{hsc.name || hsc.id}</strong>
                  <span className="neural-hover-id">{hsc.id}</span>
                </div>
                {href0 && (
                  <div className="neural-hover-thumb">
                    <AnnotatedScreenImage
                      src={api.uiScreenRefUrl(project, graphId, href0.file)}
                      alt={hsc.name}
                      refW={graph?.reference_width || 1920}
                      refH={graph?.reference_height || 1080}
                      actions={hOverlays}
                      showActions
                      compact
                    />
                  </div>
                )}
                <div className="neural-hover-meta">
                  <span>入边 {hm.inDegree} · 出边 {hm.outDegree} · 特征 {(hsc.detect?.all?.length || 0) + (hsc.detect?.any?.length || 0)}</span>
                  <span>单击编辑 · 双击高清大图</span>
                </div>
                {hOutEdges.length > 0 && (
                  <div className="neural-hover-edges">
                    {hOutEdges.slice(0, 4).map((e) => (
                      <div key={e.id} className="neural-hover-edge-row">
                        <span className="neural-hover-act">{e.label || formatActionShort(e.action)}</span>
                        <span className="neural-hover-to">→ {e.to === '$back' ? '↩ 返回上级' : (graph.screens[e.to]?.name || e.to)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}
          {!loading && graph && screenIds.length === 0 && (
            <div className="uigraph-canvas-hint">
              <p>当前图谱「{graph.name}」尚无界面节点。两种建图方式：</p>
              <p>1. <b>自动跟手 ({hotkeys.toggle})</b>：开录后直接去游戏/软件正常点一遍菜单（自动过滤黑屏过场 + 长加载自动补链）；</p>
              <p>2. <b>手动打点 ({hotkeys.capture})</b>：遇到复杂过场或长加载时切到手动模式，点完操作等页面完全稳定后按 <b>{hotkeys.capture}</b> 精准打点自动连边。</p>
            </div>
          )}
          <div className="uigraph-hotkey-bar">
            <Keyboard size={12} />
            <span><kbd>{hotkeys.toggle}</kbd> 录图</span>
            <span><kbd>{hotkeys.capture}</kbd> 打点</span>
            <span><kbd>拖动</kbd> 自动存布局</span>
            <span><kbd>Ctrl+Z</kbd> 撤布局</span>
            <span><kbd>双击</kbd> 高清图</span>
            <span><kbd>右键拖</kbd> 平移</span>
          </div>
        </div>

        {/* Collapsible Right Contextual Inspector (hidden cleanly when no graph is open) */}
        {effectiveShowInspector && (
        <aside className="uigraph-inspector">
            {isMultiSelect && graph && (
              <div className="uigraph-panel">
                <div className="uigraph-panel-head">
                  <h4>批量编辑 · 已选 {selectedNodeIds.length} 个节点</h4>
                  <button className="btn tiny ghost" onClick={() => setSelection(null)}>取消选择</button>
                </div>
                <div className="uigraph-stats-chip">
                  直接拖动画布中任意一个选中气泡，即可<b>同步批量移动</b>全部 {selectedNodeIds.length} 个节点（位置将自动保存）。
                </div>
                <div className="uigraph-section">
                  <div className="uigraph-section-head"><span>批量排版对齐</span></div>
                  <div className="uigraph-row2">
                    <button className="btn small" onClick={() => handleBatchAlign('alignY')}><AlignCenterVertical size={12} /> 水平对齐</button>
                    <button className="btn small" onClick={() => handleBatchAlign('alignX')}><AlignCenterHorizontal size={12} /> 垂直对齐</button>
                    <button className="btn small" onClick={() => handleBatchAlign('distX')}><AlignHorizontalSpaceAround size={12} /> 水平均分</button>
                    <button className="btn small" onClick={() => handleBatchAlign('distY')}><AlignVerticalSpaceAround size={12} /> 垂直均分</button>
                  </div>
                </div>
                <div className="uigraph-section">
                  <div className="uigraph-section-head"><span>批量设置渲染层级</span></div>
                  <div className="uigraph-bind-wrap">
                    {Object.entries(LAYER_META).map(([k, m]) => (
                      <button key={k} className="btn tiny" disabled={busy} onClick={() => handleBatchLayer(k)}>
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="uigraph-section">
                  <div className="uigraph-section-head"><span><GitMerge size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />批量合并为一个节点</span></div>
                  <div className="uigraph-row-pick">
                    <select value={batchMergeTarget || selectedNodeIds[0]} onChange={(e) => setBatchMergeTarget(e.target.value)}>
                      {selectedNodeIds.map((id) => (
                        <option key={id} value={id}>保留：{graph.screens[id]?.name || id} ({id})</option>
                      ))}
                    </select>
                    <button className="btn small primary" disabled={busy} onClick={() => handleBatchMerge(batchMergeTarget || selectedNodeIds[0])}>
                      合并
                    </button>
                  </div>
                </div>
                <div className="uigraph-section">
                  <div className="uigraph-section-head"><span>已选中节点 ({selectedNodeIds.length})</span></div>
                  <div className="uigraph-batch-list">
                    {selectedNodeIds.map((id) => (
                      <div key={id} className="uigraph-list-chip" onClick={() => setSelection({ kind: 'screen', id })}>
                        <span>{graph.screens[id]?.name || id}</span>
                        <span className="muted">{id}</span>
                      </div>
                    ))}
                  </div>
                </div>
                <button className="btn small danger full-w" disabled={busy} onClick={() => handleBatchDelete()}>
                  <Trash2 size={13} /> 批量删除选中 {selectedNodeIds.length} 个节点 (Del)
                </button>
              </div>
            )}

            {selectedScreen && (
              <div className="uigraph-panel">
                <div className="uigraph-panel-head">
                  <h4>界面节点 · {selectedScreen.id}</h4>
                  <button
                    type="button"
                    className="btn tiny danger ghost"
                    onClick={async () => {
                      await flushPendingLayoutSave();
                      const res = await api.deleteUiScreen(project, graphId, selectedScreen.id);
                      if (res?.graph) {
                        setGraph(res.graph);
                        void refreshGraphList();
                      }
                      setSelection(null);
                    }}
                  >
                    <Trash2 size={12} /> 删除
                  </button>
                </div>

                <div className="uigraph-section">
                  <label className="uigraph-field">
                    <span>界面名称</span>
                    <input value={selectedScreen.name || ''} onChange={(e) => updateSelectedScreen({ name: e.target.value })} />
                  </label>

                  <div className="uigraph-row2">
                    <label className="uigraph-field">
                      <span>渲染层级 (识别优先级)</span>
                      <select value={selectedScreen.layer || 'screen'} onChange={(e) => updateSelectedScreen({ layer: e.target.value })}>
                        {Object.entries(LAYER_META).map(([k, m]) => <option key={k} value={k}>{m.label} ({k})</option>)}
                      </select>
                    </label>
                    <label className="uigraph-field">
                      <span>落稳等待 (秒)</span>
                      <input type="number" step="0.1" min="0" value={selectedScreen.settle_sec || 0} onChange={(e) => updateSelectedScreen({ settle_sec: Number(e.target.value) || 0 })} />
                    </label>
                  </div>
                </div>

                {/* Merge Duplicate Screen Tool */}
                {screenIds.length > 1 && (
                  <div className="uigraph-section">
                    <div className="uigraph-section-head">
                      <span><GitMerge size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />合并重复节点</span>
                    </div>
                    <div className="uigraph-row-pick">
                      <select
                        value={mergeTargetId}
                        onChange={(e) => setMergeTargetId(e.target.value)}
                        title="把当前节点的所有入边、出边与参考图迁移并入目标节点"
                      >
                        <option value="">选择并入的目标界面...</option>
                        {screenIds.filter((id) => id !== selectedScreen.id).map((id) => (
                          <option key={id} value={id}>{graph.screens[id]?.name || id} ({id})</option>
                        ))}
                      </select>
                      <button
                        className="btn small"
                        disabled={!mergeTargetId || busy}
                        onClick={async () => {
                          if (!mergeTargetId) return;
                          setBusy(true);
                          try {
                            const res = await api.mergeUiScreens(project, graphId, selectedScreen.id, mergeTargetId);
                            if (res?.graph) {
                              setGraph(res.graph);
                              setSelection({ kind: 'screen', id: mergeTargetId });
                              setMergeTargetId('');
                              toast?.(`已将「${selectedScreen.name || selectedScreen.id}」合并入「${res.graph.screens[mergeTargetId]?.name || mergeTargetId}」（迁移 ${res.migrated_edges || 0} 条边）`, 'success');
                            }
                          } catch (e) {
                            toast?.(e.message || '合并节点失败', 'error');
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        合并
                      </button>
                    </div>
                  </div>
                )}

                {/* Reference Screenshots + Action/ROI Visual Overlays + HD Lightbox */}
                <div className="uigraph-section">
                  <div className="uigraph-section-head">
                    <span>参考截图 ({selectedScreen.refs?.length || 0})</span>
                    <div className="uigraph-inline-btns">
                      <button type="button" className="btn tiny" disabled={busy} onClick={() => handleCaptureRef(selectedScreen.id)}>
                        <Camera size={11} /> 截窗
                      </button>
                      <button type="button" className="btn tiny ghost" onClick={() => handleQuickAddBackEdge(selectedScreen.id)} title="为此界面快速添加动态栈返回边 ($back)">
                        <CornerUpLeft size={11} /> + $back
                      </button>
                    </div>
                  </div>
                  {Array.isArray(selectedScreen.refs) && selectedScreen.refs.length > 0 ? (() => {
                    const safeRefIdx = Math.min(activeRefIdx, selectedScreen.refs.length - 1);
                    const curRef = selectedScreen.refs[safeRefIdx] || selectedScreen.refs[0];
                    return (
                    <>
                      {selectedScreen.refs.length > 1 && (
                        <div className="uigraph-ref-tabs">
                          {selectedScreen.refs.map((r, ri) => (
                            <button
                              key={r.id || ri}
                              type="button"
                              className={`uigraph-ref-tab ${ri === safeRefIdx ? 'active' : ''}`}
                              onClick={() => setActiveRefIdx(ri)}
                              title={r.note || `参考截图 #${ri + 1}`}
                            >
                              #{ri + 1}
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="uigraph-ref-toolbar">
                        <div className="uigraph-inline-btns">
                          <button
                            type="button"
                            className={`btn tiny ${showNodeActionsOverlay ? 'primary' : ''}`}
                            onClick={() => setShowNodeActionsOverlay((v) => !v)}
                            title="在截图上标出该页面的所有出边点击点/滑动轨迹/键帽"
                          >
                            动作点
                          </button>
                          <button
                            type="button"
                            className={`btn tiny ${showNodePredicatesOverlay ? 'primary' : ''}`}
                            onClick={() => setShowNodePredicatesOverlay((v) => !v)}
                            title="在截图上标出该页面的所有识别特征框 (OCR / 色比 / 锚点)"
                          >
                            特征框
                          </button>
                        </div>
                        <button
                          type="button"
                          className="btn tiny danger ghost"
                          disabled={busy}
                          title={`删除第 #${safeRefIdx + 1} 张参考截图`}
                          onClick={async () => {
                            if (!curRef) return;
                            setBusy(true);
                            try {
                              await flushPendingLayoutSave();
                              const res = await api.deleteUiScreenRef(project, graphId, selectedScreen.id, curRef.id);
                              if (res?.graph) {
                                setGraph(res.graph);
                                setActiveRefIdx((idx) => Math.max(0, Math.min(idx, (res.graph.screens?.[selectedScreen.id]?.refs?.length || 1) - 1)));
                              }
                              toast?.('已删除参考截图', 'info');
                            } catch (e) {
                              toast?.(e.message || '删除参考图失败', 'error');
                            } finally {
                              setBusy(false);
                            }
                          }}
                        >
                          <Trash2 size={11} /> 删图
                        </button>
                      </div>
                      <AnnotatedScreenImage
                        src={api.uiScreenRefUrl(project, graphId, curRef.file)}
                        refW={graph?.reference_width || 1920}
                        refH={graph?.reference_height || 1080}
                        actions={(graph.edges || [])
                          .filter((e) => e.from === selectedScreen.id)
                          .map((e) => ({
                            id: e.id,
                            action: e.action,
                            isBack: e.to === '$back',
                            targetLabel: e.to === '$back' ? '返回' : (graph.screens[e.to]?.name || e.to),
                          }))}
                        predicates={[
                          ...(selectedScreen.detect?.all || []),
                          ...(selectedScreen.detect?.any || []),
                        ]}
                        sharedAnchors={graph?.shared_anchors || {}}
                        showActions={showNodeActionsOverlay}
                        showPredicates={showNodePredicatesOverlay}
                        pickMode={pickTarget?.mode || 'none'}
                        onPickPoint={(x, y) => {
                          if (pickTarget?.onPick) {
                            pickTarget.onPick(`${x},${y}`);
                            setPickTarget(null);
                          } else {
                            toast?.(`逻辑坐标：${x}, ${y}`, 'info');
                          }
                        }}
                        onPickRegion={(reg) => {
                          if (pickTarget?.onPick) {
                            pickTarget.onPick(reg);
                            setPickTarget(null);
                          } else {
                            const nextAll = [...(selectedScreen.detect?.all || []), { kind: 'ocr', region: reg, scale: 2, includes: selectedScreen.name || '' }];
                            updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: nextAll } });
                            toast?.(`已框选区域 ${reg} 并新增 OCR 识别特征`, 'success');
                          }
                        }}
                        onExpand={() => setLightbox({
                          kind: 'screen',
                          id: selectedScreen.id,
                          refIdx: safeRefIdx,
                          initialPickMode: pickTarget?.mode || 'none',
                        })}
                      />
                      <div className="uigraph-ref-meta">
                        <span>
                          {curRef.width || graph?.reference_width || 1920}×{curRef.height || graph?.reference_height || 1080}
                          {curRef.cursor_locked === true ? ' · 锁视角' : (curRef.cursor_locked === false ? ' · 鼠标可见' : '')}
                        </span>
                        <span>点击右上角图标可高清全屏查看</span>
                      </div>
                    </>
                    );
                  })() : (
                    <div className="uigraph-ref-empty">
                      <span>暂无参考截图，录入后气泡将显示缩略图并支持离线混淆矩阵体检</span>
                      <button type="button" className="btn small primary" disabled={busy} onClick={() => handleCaptureRef(selectedScreen.id)}>
                        <Camera size={12} /> 截取当前窗口作为参考图
                      </button>
                    </div>
                  )}
                </div>

                {/* Detect Predicates */}
                <div className="uigraph-section">
                  <div className="uigraph-section-head">
                    <span>识别特征 (all 全满足)</span>
                    <button
                      className="btn small ghost"
                      onClick={() => {
                        const nextAll = [...(selectedScreen.detect?.all || []), { kind: 'ocr_anchor', anchor: 'title_bar', includes: selectedScreen.name || '' }];
                        updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: nextAll } });
                      }}
                    >
                      <Plus size={12} /> 加特征
                    </button>
                  </div>
                  {(selectedScreen.detect?.all || []).map((pred, idx) => (
                    <div key={idx} className="uigraph-pred-card">
                      <div className="uigraph-pred-top">
                        <select
                          value={pred.kind}
                          onChange={(e) => {
                            const next = [...(selectedScreen.detect?.all || [])];
                            next[idx] = { kind: e.target.value };
                            updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                          }}
                        >
                          {Object.entries(PRED_KIND_LABELS).map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
                        </select>
                        <button
                          className="icon-btn"
                          onClick={() => {
                            const next = (selectedScreen.detect?.all || []).filter((_, i) => i !== idx);
                            updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>

                      {pred.kind === 'cursor_state' && (
                        <label className="uigraph-check">
                          <input
                            type="checkbox"
                            checked={Boolean(pred.expectPointerLocked)}
                            onChange={(e) => {
                              const next = [...(selectedScreen.detect?.all || [])];
                              next[idx] = { ...pred, expectPointerLocked: e.target.checked };
                              updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                            }}
                          />
                          <span>要求锁视角 (PointerLocked)</span>
                        </label>
                      )}

                      {pred.kind === 'ocr_anchor' && (
                        <div className="uigraph-row2">
                          <input
                            placeholder="锚点名 (title_bar)"
                            value={pred.anchor || ''}
                            onChange={(e) => {
                              const next = [...(selectedScreen.detect?.all || [])];
                              next[idx] = { ...pred, anchor: e.target.value };
                              updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                            }}
                          />
                          <input
                            placeholder="包含文本 / regex"
                            value={pred.includes || pred.regex || ''}
                            onChange={(e) => {
                              const next = [...(selectedScreen.detect?.all || [])];
                              next[idx] = { ...pred, includes: e.target.value, regex: '' };
                              updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                            }}
                          />
                        </div>
                      )}

                      {(pred.kind === 'ocr' || pred.kind === 'color_ratio' || pred.kind === 'hsv_ratio' || pred.kind === 'bar_fill') && (
                        <div className="uigraph-pred-fields">
                          <div className="uigraph-row-pick">
                            <input
                              placeholder="区域 x,y,w,h"
                              value={pred.region || ''}
                              onChange={(e) => {
                                const next = [...(selectedScreen.detect?.all || [])];
                                next[idx] = { ...pred, region: e.target.value };
                                updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                              }}
                            />
                            <button
                              className="btn small ghost"
                              title="在上方参考图上拖拽框选区域"
                              onClick={() => setPickTarget({
                                mode: 'region',
                                onPick: (reg) => {
                                  const next = [...(selectedScreen.detect?.all || [])];
                                  next[idx] = { ...pred, region: reg };
                                  updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                                },
                              })}
                            >
                              <Crosshair size={11} /> 框选
                            </button>
                          </div>
                          {pred.kind === 'ocr' && (
                            <input
                              placeholder="期望包含文本"
                              value={pred.includes || pred.regex || ''}
                              onChange={(e) => {
                                const next = [...(selectedScreen.detect?.all || [])];
                                next[idx] = { ...pred, includes: e.target.value };
                                updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                              }}
                            />
                          )}
                          {pred.kind === 'color_ratio' && (
                            <div className="uigraph-row2">
                              <label className="uigraph-field">
                                <span>目标颜色</span>
                                <div className="uigraph-color-input">
                                  <span className="uigraph-color-dot" style={{ background: pred.color || '#888888' }} />
                                  <input placeholder="#RRGGBB" value={pred.color || ''} onChange={(e) => {
                                    const next = [...(selectedScreen.detect?.all || [])];
                                    next[idx] = { ...pred, color: e.target.value };
                                    updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                                  }} />
                                </div>
                              </label>
                              <label className="uigraph-field">
                                <span>最小占比 (0~1)</span>
                                <input type="number" step="0.02" min="0" max="1" placeholder="0.12" value={pred.minRatio ?? 0.12} onChange={(e) => {
                                  const next = [...(selectedScreen.detect?.all || [])];
                                  next[idx] = { ...pred, minRatio: Number(e.target.value) };
                                  updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                                }} />
                              </label>
                            </div>
                          )}
                        </div>
                      )}

                      {pred.kind === 'pixels' && (
                        <input
                          placeholder="x,y,#hex,tol; x2,y2,#hex,tol"
                          value={pred.points || ''}
                          onChange={(e) => {
                            const next = [...(selectedScreen.detect?.all || [])];
                            next[idx] = { ...pred, points: e.target.value };
                            updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                          }}
                        />
                      )}

                      {pred.kind === 'template' && (
                        <input
                          placeholder="素材文件名 (如 icon_shop.png)"
                          value={pred.asset || ''}
                          onChange={(e) => {
                            const next = [...(selectedScreen.detect?.all || [])];
                            next[idx] = { ...pred, asset: e.target.value };
                            updateSelectedScreen({ detect: { ...(selectedScreen.detect || {}), all: next } });
                          }}
                        />
                      )}
                    </div>
                  ))}
                </div>

                {/* P3 Linked Project Knowledge */}
                <div className="uigraph-section">
                  <div className="uigraph-section-head">
                    <span className="row gap-4">
                      <BookMarked size={12} /> 关联项目知识 ({screenKnowledge.length})
                    </span>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      onClick={() => {
                        const firstRef = Array.isArray(selectedScreen.refs) && selectedScreen.refs[0] ? selectedScreen.refs[0] : null;
                        openKnowledgeTarget({
                          createDraft: {
                            title: `${selectedScreen.name || selectedScreen.id} · `,
                            category: 'ui_quirks',
                            links: { screens: [`${graphId}:${selectedScreen.id}`] },
                            images: firstRef?.url ? [{ id: `ref_${Date.now()}`, url: firstRef.url, caption: selectedScreen.name || selectedScreen.id }] : [],
                          },
                        });
                      }}
                    >
                      <Plus size={11} /> 记一条知识
                    </button>
                  </div>
                  {loadingScreenKnowledge ? (
                    <div className="muted-sm">加载关联知识中…</div>
                  ) : screenKnowledge.length === 0 ? (
                    <div className="muted-sm">此页面暂未绑定坐标/OCR/踩坑知识，点击「记一条知识」沉淀后，Agent 导航至此页时可按页面反查。</div>
                  ) : (
                    <div className="kn-inline-list">
                      {screenKnowledge.map((it) => (
                        <button
                          key={it.id}
                          type="button"
                          className="kn-inline-item"
                          onClick={() => openKnowledgeTarget({ itemId: it.id })}
                        >
                          <div className="row justify-between gap-4">
                            <span className="kn-inline-item-title">{it.title}</span>
                            <span className="row gap-4">
                              {it.locked && <Lock size={10} className="muted-icon" />}
                              <ExternalLink size={10} className="muted-icon" />
                            </span>
                          </div>
                          <span className="kn-inline-item-desc">{String(it.detail || '').replace(/\s+/g, ' ').slice(0, 90)}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <button className="btn small primary full-w" disabled={busy} onClick={() => handleSaveGraph()}>
                  <Save size={13} /> 保存节点修改
                </button>
              </div>
            )}

            {selectedEdge && (
              <div className="uigraph-panel">
                <div className="uigraph-panel-head">
                  <h4>跳转边 · {selectedEdge.from === '*' ? '全局 (*)' : (graph.screens?.[selectedEdge.from]?.name || selectedEdge.from)} → {selectedEdge.to === '$back' ? '返回 ($back)' : (graph.screens?.[selectedEdge.to]?.name || selectedEdge.to)}</h4>
                  <button
                    type="button"
                    className="btn tiny danger ghost"
                    onClick={async () => {
                      await flushPendingLayoutSave();
                      const res = await api.deleteUiEdge(project, graphId, selectedEdge.id);
                      if (res?.graph) {
                        setGraph(res.graph);
                        void refreshGraphList();
                      }
                      setSelection(null);
                    }}
                  >
                    <Trash2 size={12} /> 删除
                  </button>
                </div>

                <div className="uigraph-section">
                  <div className="uigraph-row2">
                    <label className="uigraph-field">
                      <span>起点 (from)</span>
                      <select value={selectedEdge.from} onChange={(e) => updateSelectedEdge({ from: e.target.value })}>
                        <option value="*">⚡ 全局任意页面 (*)</option>
                        {screenIds.map((sid) => <option key={sid} value={sid}>{graph.screens[sid].name} ({sid})</option>)}
                      </select>
                    </label>
                    <label className="uigraph-field">
                      <span>终点 (to)</span>
                      <select value={selectedEdge.to} onChange={(e) => updateSelectedEdge({ to: e.target.value })}>
                        <option value="$back">↩ 动态栈返回 ($back)</option>
                        {screenIds.map((sid) => <option key={sid} value={sid}>{graph.screens[sid].name} ({sid})</option>)}
                      </select>
                    </label>
                  </div>

                  {selectedEdge.to === '$back' && (
                    <label className="uigraph-field">
                      <span>候选父页面 (留空自动推导全部入边源)</span>
                      <input
                        placeholder="逗号分隔界面 id，如 esc_menu,overworld"
                        value={(selectedEdge.possible_targets || []).join(',')}
                        onChange={(e) => updateSelectedEdge({
                          possible_targets: e.target.value.split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean),
                        })}
                      />
                    </label>
                  )}

                  <div className="uigraph-row2">
                    <label className="uigraph-field">
                      <span>路由权重 (cost)</span>
                      <input type="number" step="0.1" min="0.1" value={selectedEdge.cost ?? 1} onChange={(e) => updateSelectedEdge({ cost: Number(e.target.value) || 1 })} />
                    </label>
                    <label className="uigraph-field">
                      <span>边说明标签</span>
                      <input value={selectedEdge.label || ''} onChange={(e) => updateSelectedEdge({ label: e.target.value })} />
                    </label>
                  </div>
                </div>

                <div className="uigraph-section">
                  <div className="uigraph-section-head"><span>触发动作 (action)</span></div>
                  <select
                    value={selectedEdge.action?.kind || 'click'}
                    onChange={(e) => {
                      const k = e.target.value;
                      const def = k === 'key' ? { kind: 'key', key: 'escape', holdMs: 60 }
                        : k === 'combo' ? { kind: 'combo', combo: 'alt+f4', holdMs: 60 }
                          : k === 'drag_swipe' ? { kind: 'drag_swipe', x1: 960, y1: 700, x2: 960, y2: 300, durationMs: 350 }
                            : k === 'long_press' ? { kind: 'long_press', x: 960, y: 540, holdMs: 700 }
                              : k === 'find_and_click' ? { kind: 'find_and_click', text: '' }
                                : { kind: k, x: 960, y: 540, button: 'left' };
                      updateSelectedEdge({ action: def });
                    }}
                  >
                    {Object.entries(ACTION_KIND_LABELS).map(([k, lbl]) => <option key={k} value={k}>{lbl}</option>)}
                  </select>

                  {['click', 'double_click', 'long_press'].includes(selectedEdge.action?.kind) && (
                    <div className="uigraph-row2">
                      <label className="uigraph-field">
                        <span>X (逻辑)</span>
                        <input type="number" value={selectedEdge.action?.x ?? 0} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, x: Number(e.target.value) || 0 } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>Y (逻辑)</span>
                        <input type="number" value={selectedEdge.action?.y ?? 0} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, y: Number(e.target.value) || 0 } })} />
                      </label>
                    </div>
                  )}

                  {selectedEdge.action?.kind === 'key' && (
                    <div className="uigraph-row2">
                      <label className="uigraph-field">
                        <span>按键 (如 escape / m)</span>
                        <input value={selectedEdge.action?.key || ''} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, key: e.target.value } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>键位引用 (keyRef 可选)</span>
                        <input value={selectedEdge.action?.keyRef || ''} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, keyRef: e.target.value } })} />
                      </label>
                    </div>
                  )}

                  {selectedEdge.action?.kind === 'drag_swipe' && (
                    <div className="uigraph-row2">
                      <label className="uigraph-field">
                        <span>起点 X1</span>
                        <input type="number" value={selectedEdge.action?.x1 ?? 0} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, x1: Number(e.target.value) || 0 } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>起点 Y1</span>
                        <input type="number" value={selectedEdge.action?.y1 ?? 0} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, y1: Number(e.target.value) || 0 } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>终点 X2</span>
                        <input type="number" value={selectedEdge.action?.x2 ?? 0} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, x2: Number(e.target.value) || 0 } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>终点 Y2</span>
                        <input type="number" value={selectedEdge.action?.y2 ?? 0} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, y2: Number(e.target.value) || 0 } })} />
                      </label>
                    </div>
                  )}

                  {selectedEdge.action?.kind === 'combo' && (
                    <div className="uigraph-row2">
                      <label className="uigraph-field">
                        <span>组合键 (如 ctrl+m)</span>
                        <input value={selectedEdge.action?.combo || ''} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, combo: e.target.value } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>键位引用 (keyRef 可选)</span>
                        <input value={selectedEdge.action?.keyRef || ''} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, keyRef: e.target.value } })} />
                      </label>
                    </div>
                  )}

                  {selectedEdge.action?.kind === 'scroll' && (
                    <div className="uigraph-row2">
                      <label className="uigraph-field">
                        <span>X (逻辑)</span>
                        <input type="number" value={selectedEdge.action?.x ?? 960} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, x: Number(e.target.value) || 0 } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>Y (逻辑)</span>
                        <input type="number" value={selectedEdge.action?.y ?? 540} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, y: Number(e.target.value) || 0 } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>滚轮量 (负向下/正向上)</span>
                        <input type="number" value={selectedEdge.action?.amount ?? -3} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, amount: Number(e.target.value) || -3 } })} />
                      </label>
                      <label className="uigraph-field">
                        <span>重复次数</span>
                        <input type="number" min="1" value={selectedEdge.action?.repeat ?? 1} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, repeat: Math.max(1, Number(e.target.value) || 1) } })} />
                      </label>
                    </div>
                  )}

                  {selectedEdge.action?.kind === 'wait' && (
                    <label className="uigraph-field">
                      <span>等待时长 (秒)</span>
                      <input type="number" step="0.1" min="0.05" value={selectedEdge.action?.sec ?? 0.5} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, sec: Number(e.target.value) || 0.5 } })} />
                    </label>
                  )}

                  {selectedEdge.action?.kind === 'find_and_click' && (
                    <div className="uigraph-pred-fields">
                      <div className="uigraph-row2">
                        <label className="uigraph-field">
                          <span>OCR 按钮文字</span>
                          <input placeholder="如 确认 / 商店" value={selectedEdge.action?.text || ''} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, text: e.target.value } })} />
                        </label>
                        <label className="uigraph-field">
                          <span>或模板素材名</span>
                          <input placeholder="如 btn_ok.png" value={selectedEdge.action?.asset || ''} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, asset: e.target.value } })} />
                        </label>
                      </div>
                      <label className="uigraph-field">
                        <span>限定搜索区域 (留空全屏)</span>
                        <input placeholder="x,y,w,h" value={selectedEdge.action?.region || ''} onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, region: e.target.value } })} />
                      </label>
                    </div>
                  )}

                  {/* Per-Action 9-Slice Multi-Resolution Anchor */}
                  {['click', 'double_click', 'long_press', 'drag_swipe', 'scroll', 'find_and_click'].includes(selectedEdge.action?.kind) && (
                    <label className="uigraph-field">
                      <span>跨分辨率九宫格锚点 (16:9→21:9/16:10 贴边策略)</span>
                      <select
                        value={selectedEdge.action?.anchor || ''}
                        onChange={(e) => updateSelectedEdge({ action: { ...selectedEdge.action, anchor: e.target.value || undefined } })}
                      >
                        {ANCHOR_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                      </select>
                    </label>
                  )}

                  {/* Edge Before/After Visual Action Preview + Direct Calibration + HD Lightbox */}
                  {selectedEdge.from !== '*' && graph?.screens?.[selectedEdge.from]?.refs?.[0] && (() => {
                    const srcRef = graph.screens[selectedEdge.from].refs[0];
                    const dstScreen = selectedEdge.to !== '$back' ? graph.screens[selectedEdge.to] : null;
                    const dstRef = dstScreen?.refs?.[0] || null;
                    const actKind = selectedEdge.action?.kind || 'click';
                    const edgePickMode = ['click', 'double_click', 'long_press', 'scroll'].includes(actKind)
                      ? 'point'
                      : (actKind === 'drag_swipe' ? 'drag' : (actKind === 'find_and_click' ? 'region' : 'none'));
                    const targetTitle = selectedEdge.to === '$back' ? '返回上级' : (dstScreen?.name || selectedEdge.to);
                    return (
                      <div className="uigraph-edge-preview-block">
                        <div className="uigraph-section-head">
                          <span><MousePointerClick size={11} /> 起点操作位置预览（点击可改落点 / 右上放大）</span>
                        </div>
                        <AnnotatedScreenImage
                          src={api.uiScreenRefUrl(project, graphId, srcRef.file)}
                          refW={graph?.reference_width || 1920}
                          refH={graph?.reference_height || 1080}
                          actions={[{
                            id: selectedEdge.id,
                            action: selectedEdge.action,
                            isBack: selectedEdge.to === '$back',
                            targetLabel: targetTitle,
                            highlighted: true,
                          }]}
                          showActions
                          pickMode={edgePickMode}
                          onPickPoint={(x, y) => {
                            updateSelectedEdge({ action: { ...selectedEdge.action, x, y } });
                            toast?.(`已更新动作坐标 (${x}, ${y})`, 'success');
                          }}
                          onPickDrag={(x1, y1, x2, y2) => {
                            updateSelectedEdge({ action: { ...selectedEdge.action, x1, y1, x2, y2 } });
                            toast?.(`已更新滑动轨迹 (${x1},${y1}) → (${x2},${y2})`, 'success');
                          }}
                          onPickRegion={(reg) => {
                            updateSelectedEdge({ action: { ...selectedEdge.action, region: reg } });
                            toast?.(`已更新查找区域 ${reg}`, 'success');
                          }}
                          onExpand={() => setLightbox({
                            kind: 'edge',
                            id: selectedEdge.id,
                            initialPickMode: edgePickMode,
                          })}
                        />
                        {dstRef && (
                          <div className="uigraph-dst-preview">
                            <div className="uigraph-dst-label">→ 跳转后目标界面：{targetTitle}</div>
                            <AnnotatedScreenImage
                              src={api.uiScreenRefUrl(project, graphId, dstRef.file)}
                              refW={graph?.reference_width || 1920}
                              refH={graph?.reference_height || 1080}
                              showActions={false}
                              compact
                              onExpand={() => setLightbox({ kind: 'screen', id: dstScreen.id, initialPickMode: 'none' })}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {selectedEdge.stats && (
                  <div className="uigraph-stats-chip">
                    实机统计：成功 {selectedEdge.stats.hits} / 失败 {selectedEdge.stats.fails} · 均耗 {selectedEdge.stats.avg_ms}ms
                  </div>
                )}

                <button className="btn small primary full-w" disabled={busy} onClick={() => handleSaveGraph()}>
                  <Save size={13} /> 保存边修改
                </button>
              </div>
            )}

            {!isMultiSelect && !selectedScreen && !selectedEdge && graph && (
              <div className="uigraph-panel">
                <div className="uigraph-panel-head">
                  <h4>图谱总览与游戏绑定</h4>
                  <div className="uigraph-inline-btns">
                    <button type="button" className="btn tiny" disabled={busy} onClick={() => handleDuplicateGraph()} title="复制当前图谱及全部参考截图为新副本">
                      <Copy size={11} /> 复制
                    </button>
                    {!confirmDeleteGraph ? (
                      <button type="button" className="btn tiny danger ghost" disabled={busy} onClick={() => setConfirmDeleteGraph(true)} title="删除整张界面路由图">
                        <Trash2 size={11} /> 删除
                      </button>
                    ) : (
                      <>
                        <button type="button" className="btn tiny danger" disabled={busy} onClick={handleDeleteCurrentGraph}>
                          确认删除
                        </button>
                        <button type="button" className="btn tiny ghost" disabled={busy} onClick={() => setConfirmDeleteGraph(false)}>
                          取消
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Graph Metadata & Multi-Game Free Binding */}
                <div className="uigraph-section">
                  <div className="uigraph-row2">
                    <label className="uigraph-field">
                      <span>图谱名称</span>
                      <input
                        value={graph.name || ''}
                        onChange={(e) => { setGraph({ ...graph, name: e.target.value }); setDirtyPositions(true); }}
                      />
                    </label>
                    <label className="uigraph-field">
                      <span>图谱 ID (脚本引用名)</span>
                      <input value={graph.id || ''} disabled />
                    </label>
                  </div>
                  <div className="uigraph-field">
                    <span><Link2 size={11} style={{ verticalAlign: '-2px', marginRight: 3 }} />绑定游戏项目（可 0 个独立 / 1 个 / 多游戏共享）</span>
                    <div className="uigraph-bind-wrap">
                      {bindableProjects.map((p) => {
                        const bound = Array.isArray(graph.bound_projects) && graph.bound_projects.includes(p.id);
                        return (
                          <button
                            type="button"
                            key={p.id}
                            disabled={busy}
                            className={`uigraph-bind-chip ${bound ? 'active' : ''}`}
                            onClick={() => handleToggleBindProject(p.id)}
                          >
                            {bound ? '✓ ' : '+ '}{p.name}
                          </button>
                        );
                      })}
                      {bindableProjects.length === 0 && <span className="muted-sm">暂无游戏项目，当前为独立通用界面图</span>}
                    </div>
                    {(!graph.bound_projects || graph.bound_projects.length === 0) && (
                      <span className="muted-sm">当前为独立通用界面图（任何项目的脚本均可通过 <code>graph: &quot;{graph.id}&quot;</code> 引用）</span>
                    )}
                  </div>
                </div>

                {/* Interactive Route Tester */}
                <div className="uigraph-section">
                  <div className="uigraph-section-head"><span><Navigation size={12} /> 路由试跑与路径高亮</span></div>
                  <label className="uigraph-field">
                    <span>目标界面</span>
                    <select value={testTarget} onChange={(e) => setTestTarget(e.target.value)}>
                      <option value="">选择目标界面...</option>
                      {screenIds.map((sid) => <option key={sid} value={sid}>{graph.screens[sid].name} ({sid})</option>)}
                    </select>
                  </label>
                  <label className="uigraph-field">
                    <span>测试环境</span>
                    <select value={testSession} onChange={(e) => { setTestSession(e.target.value); setTestDryRun(true); setTestResult(null); }}>
                      <option value="local">本机前台</option>
                      <option value="child_session">独立子会话</option>
                    </select>
                  </label>
                  <label className="uigraph-check">
                    <input type="checkbox" checked={testDryRun} onChange={(e) => setTestDryRun(e.target.checked)} />
                    <span>零输入干跑规划 (dry_run)</span>
                  </label>
                  {testDryRun && (
                    <label className="uigraph-field">
                      <span>模拟起始界面{testSession === 'child_session' ? '（必选）' : '（留空则识别当前画面）'}</span>
                      <select value={testStart} onChange={(e) => setTestStart(e.target.value)}>
                        <option value="">{testSession === 'child_session' ? '请选择起始界面' : '自动识别当前窗口画面'}</option>
                        {screenIds.map((sid) => <option key={sid} value={sid}>{graph.screens[sid].name} ({sid})</option>)}
                      </select>
                    </label>
                  )}
                  <button className="btn small primary full-w" disabled={busy || !testTarget} onClick={handleTestRoute}>
                    <Navigation size={12} /> {testDryRun ? '校验连通性与最短路' : '实机执行自动跳转'}
                  </button>
                  {testResult && (
                    <div className={`uigraph-result-box ${testResult.ok ? 'ok' : 'fail'}`}>
                      <div><b>{testResult.ok ? '✅ 规划/抵达成功' : `❌ 未抵达 (${testResult.reason})`}</b></div>
                      {testResult.path?.length > 0 && <div>路径：{testResult.path.join(' → ')}</div>}
                      {testResult.unreachableScreens?.length > 0 && (
                        <div className="warn-txt">不可达节点：{testResult.unreachableScreens.join(', ')}</div>
                      )}
                    </div>
                  )}
                </div>

                {/* Global Edges quick list */}
                <div className="uigraph-section">
                  <div className="uigraph-section-head">
                    <span><Zap size={12} style={{ verticalAlign: '-2px', marginRight: 3 }} />全局直达边 ({globalEdges.length})</span>
                    <button type="button" className="btn tiny ghost" disabled={screenIds.length === 0} onClick={handleAddGlobalEdge}>
                      <Plus size={11} /> 添加
                    </button>
                  </div>
                  {globalEdges.length === 0 ? (
                    <span className="muted-sm">暂无全局快捷键直达边（如任意页面按 ESC 返回主菜单）</span>
                  ) : (
                    globalEdges.map((ge) => (
                      <div
                        key={ge.id}
                        className="uigraph-list-chip"
                        onClick={() => setSelection({ kind: 'edge', id: ge.id })}
                      >
                        <span>* → {graph.screens?.[ge.to]?.name || ge.to}</span>
                        <span className="muted">{formatActionShort(ge.action)}</span>
                      </div>
                    ))
                  )}
                </div>

                {/* Multi-Resolution & Aspect-Ratio Adaptation Strategy */}
                <div className="uigraph-section">
                  <div className="uigraph-section-head">
                    <span>跨分辨率适配 ({graph?.reference_width || 1920}×{graph?.reference_height || 1080})</span>
                  </div>
                  <select
                    value={graph?.coord_fit || 'edge_auto'}
                    onChange={(e) => {
                      setGraph({ ...graph, coord_fit: e.target.value });
                      setDirtyPositions(true);
                    }}
                  >
                    {COORD_FIT_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                  </select>
                </div>

                {/* Shared OCR Anchors */}
                <div className="uigraph-section">
                  <div className="uigraph-section-head">
                    <span>共享 OCR 锚点 (O(1) 一次识别)</span>
                    <button
                      type="button"
                      className="btn tiny ghost"
                      onClick={() => {
                        if (!graph) return;
                        const existing = graph.shared_anchors || {};
                        const nextKey = !existing.title_bar ? 'title_bar' : `anchor_${Object.keys(existing).length + 1}`;
                        setGraph({
                          ...graph,
                          shared_anchors: {
                            ...existing,
                            [nextKey]: { kind: 'ocr', region: '48,14,420,72', scale: 2 },
                          },
                        });
                        setDirtyPositions(true);
                      }}
                    >
                      <Plus size={11} /> 新增锚点
                    </button>
                  </div>
                  {Object.keys(graph?.shared_anchors || {}).length === 0 ? (
                    <span className="muted-sm">暂无共享锚点（如标题栏区域，多界面共享一次 OCR 提速）</span>
                  ) : (
                    Object.entries(graph?.shared_anchors || {}).map(([ak, av]) => (
                      <div key={ak} className="uigraph-anchor-row">
                        <input value={ak} disabled title="锚点标识名" />
                        <input
                          value={av.region || ''}
                          placeholder="x,y,w,h"
                          title="逻辑坐标区域 x,y,w,h"
                          onChange={(e) => {
                            setGraph({
                              ...graph,
                              shared_anchors: {
                                ...graph.shared_anchors,
                                [ak]: { ...av, region: e.target.value },
                              },
                            });
                            setDirtyPositions(true);
                          }}
                        />
                        <button
                          type="button"
                          className="icon-btn tiny danger"
                          title={`删除共享锚点 ${ak}`}
                          onClick={() => {
                            const nextAnchors = { ...(graph.shared_anchors || {}) };
                            delete nextAnchors[ak];
                            setGraph({ ...graph, shared_anchors: nextAnchors });
                            setDirtyPositions(true);
                          }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ))
                  )}
                </div>

                {/* Offline Confusion-Matrix Report */}
                {validation && (
                  <div className="uigraph-section">
                    <div className="uigraph-section-head"><span>全图体检报告</span></div>
                    <div className={`uigraph-result-box ${validation.ok ? 'ok' : 'fail'}`}>
                      <div>节点 {validation.structural?.stats?.screen_count || 0} · 边 {validation.structural?.stats?.edge_count || 0}（$back {validation.structural?.stats?.dynamic_back_edge_count || 0} / 全局 {validation.structural?.stats?.global_edge_count || 0}）</div>
                      <div>离线参考图评测：{validation.offline_eval?.evaluated_refs || 0} 张 · 撞脸 {validation.offline_eval?.collisions?.length || 0} · 漏报 {validation.offline_eval?.self_misses?.length || 0}</div>
                      {(validation.structural?.errors || []).map((err, i) => <div key={`e${i}`} className="err-txt">• {err}</div>)}
                      {(validation.offline_eval?.collisions || []).map((c, i) => (
                        <div key={`c${i}`} className="err-txt">• 撞脸：「{c.ref_screen}」参考图误命中「{c.false_matched_screen}」</div>
                      ))}
                      {(validation.structural?.warnings || []).slice(0, 6).map((w, i) => <div key={`w${i}`} className="warn-txt">• {w}</div>)}
                    </div>
                  </div>
                )}
              </div>
            )}
        </aside>
        )}
      </div>

      {!standalone && !maximized && (
        <div
          className="uigraph-resize-handle"
          onPointerDown={startResizeWindow}
          title="拖拽调整窗口大小"
        />
      )}

      {adaptation && graph && screenIds.length > 0 && <UiGraphAdaptation key={project + '/' + graphId} graph={graph} selectedIds={selectedNodeIds}
        onClose={() => setAdaptation(false)} onSaved={g => {
          setGraph(g);
          setDirtyPositions(false);
          setValidation(null);
          void refreshGraphList();
        }} />}

      {/* HD Lightbox Detail Viewer & Precision Action/ROI Calibrator */}
      {lightbox && graph && (() => {
        if (lightbox.kind === 'screen' && graph.screens?.[lightbox.id]) {
          const sc = graph.screens[lightbox.id];
          const refIdx = Number.isInteger(lightbox.refIdx) ? Math.min(lightbox.refIdx, Math.max(0, (sc.refs?.length || 1) - 1)) : 0;
          const ref0 = sc.refs?.[refIdx] || sc.refs?.[0];
          const outActions = (graph.edges || [])
            .filter((e) => e.from === sc.id)
            .map((e) => ({
              id: e.id,
              action: e.action,
              isBack: e.to === '$back',
              targetLabel: e.to === '$back' ? '返回上级' : (graph.screens[e.to]?.name || e.to),
            }));
          return (
            <ScreenLightboxModal
              title={`高清界面查看 · ${sc.name || sc.id}`}
              subtitle={sc.id}
              primarySrc={ref0 ? api.uiScreenRefUrl(project, graphId, ref0.file) : ''}
              refW={graph.reference_width || 1920}
              refH={graph.reference_height || 1080}
              coordFit={graph.coord_fit || 'edge_auto'}
              actions={outActions}
              predicates={[...(sc.detect?.all || []), ...(sc.detect?.any || [])]}
              sharedAnchors={graph.shared_anchors || {}}
              initialPickMode={lightbox.initialPickMode || 'none'}
              allowPickPoint
              allowPickRegion
              onPickPoint={(x, y) => {
                if (pickTarget?.onPick) {
                  pickTarget.onPick(`${x},${y}`);
                  setPickTarget(null);
                  setLightbox(null);
                } else {
                  toast?.(`高清坐标：(${x}, ${y})`, 'info');
                }
              }}
              onPickRegion={(reg) => {
                if (pickTarget?.onPick) {
                  pickTarget.onPick(reg);
                  setPickTarget(null);
                  setLightbox(null);
                } else {
                  const nextAll = [...(sc.detect?.all || []), { kind: 'ocr', region: reg, scale: 2, includes: sc.name || '' }];
                  setGraph({
                    ...graph,
                    screens: { ...graph.screens, [sc.id]: { ...sc, detect: { ...(sc.detect || {}), all: nextAll } } },
                  });
                  setDirtyPositions(true);
                  toast?.(`已框选区域 ${reg} 并新增 OCR 识别特征`, 'success');
                }
              }}
              onClose={() => setLightbox(null)}
            />
          );
        }
        if (lightbox.kind === 'edge') {
          const edge = (graph.edges || []).find((e) => e.id === lightbox.id);
          if (!edge || edge.from === '*' || !graph.screens?.[edge.from]) return null;
          const srcSc = graph.screens[edge.from];
          const dstSc = edge.to !== '$back' ? graph.screens[edge.to] : null;
          const srcRef = srcSc.refs?.[0];
          const dstRef = dstSc?.refs?.[0];
          const targetTitle = edge.to === '$back' ? '↩ 返回上级' : (dstSc?.name || edge.to);
          const actKind = edge.action?.kind || 'click';
          return (
            <ScreenLightboxModal
              title={`高清跳转校准 · ${srcSc.name || srcSc.id} → ${targetTitle}`}
              subtitle={formatActionShort(edge.action)}
              primarySrc={srcRef ? api.uiScreenRefUrl(project, graphId, srcRef.file) : ''}
              secondarySrc={dstRef ? api.uiScreenRefUrl(project, graphId, dstRef.file) : ''}
              secondaryLabel={`终点：${targetTitle}`}
              refW={graph.reference_width || 1920}
              refH={graph.reference_height || 1080}
              coordFit={graph.coord_fit || 'edge_auto'}
              actions={[{
                id: edge.id,
                action: edge.action,
                isBack: edge.to === '$back',
                targetLabel: targetTitle,
                highlighted: true,
              }]}
              predicates={[...(srcSc.detect?.all || [])]}
              sharedAnchors={graph.shared_anchors || {}}
              initialPickMode={lightbox.initialPickMode || 'point'}
              allowPickPoint={['click', 'double_click', 'long_press', 'scroll'].includes(actKind)}
              allowPickDrag={actKind === 'drag_swipe'}
              allowPickRegion={actKind === 'find_and_click'}
              onPickPoint={(x, y) => {
                setGraph({
                  ...graph,
                  edges: (graph.edges || []).map((e) => (e.id === edge.id ? { ...e, action: { ...e.action, x, y } } : e)),
                });
                setDirtyPositions(true);
                toast?.(`已精准校准落点 (${x}, ${y})`, 'success');
              }}
              onPickDrag={(x1, y1, x2, y2) => {
                setGraph({
                  ...graph,
                  edges: (graph.edges || []).map((e) => (e.id === edge.id ? { ...e, action: { ...e.action, x1, y1, x2, y2 } } : e)),
                });
                setDirtyPositions(true);
                toast?.(`已更新滑动轨迹 (${x1},${y1}) → (${x2},${y2})`, 'success');
              }}
              onPickRegion={(reg) => {
                setGraph({
                  ...graph,
                  edges: (graph.edges || []).map((e) => (e.id === edge.id ? { ...e, action: { ...e.action, region: reg } } : e)),
                });
                setDirtyPositions(true);
                toast?.(`已更新查找区域 ${reg}`, 'success');
              }}
              onClose={() => setLightbox(null)}
            />
          );
        }
        return null;
      })()}

      {/* Centered Modal: Create New UI Routing Graph */}
      {creatingGraph && (
        <div className="uigraph-dialog-backdrop" onClick={() => { if (!busy) setCreatingGraph(false); }}>
          <div className="uigraph-dialog" onClick={(e) => e.stopPropagation()}>
            <div className="uigraph-dialog-head">
              <div className="uigraph-dialog-title">
                <FolderPlus size={16} color="var(--accent)" />
                <h4>新建界面路由图</h4>
              </div>
              <button type="button" className="icon-btn tiny" disabled={busy} onClick={() => setCreatingGraph(false)} title="关闭 (ESC)">
                <X size={15} />
              </button>
            </div>
            <div className="uigraph-dialog-body">
              <label className="uigraph-dialog-field">
                <span>图谱名称 <b className="uigraph-req">*</b></span>
                <input
                  ref={createNameInputRef}
                  placeholder="例如：主菜单总网 / 家园系统 / 活动专题 / 通用登录"
                  value={newGraphName}
                  onChange={(e) => {
                    setNewGraphName(e.target.value);
                    if (createError) setCreateError('');
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !busy) {
                      e.preventDefault();
                      void handleCreateGraph();
                    }
                  }}
                />
              </label>

              {createError && (
                <div className="uigraph-dialog-err">
                  <AlertCircle size={13} />
                  <span>{createError}</span>
                </div>
              )}

              <div className="uigraph-row2">
                <label className="uigraph-dialog-field">
                  <span>图谱 ID（可选，脚本引用名）</span>
                  <input
                    placeholder="留空自动生成英文 ID"
                    value={newGraphId}
                    onChange={(e) => setNewGraphId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !busy) {
                        e.preventDefault();
                        void handleCreateGraph();
                      }
                    }}
                  />
                </label>
                <label className="uigraph-dialog-field">
                  <span>跨分辨率适配策略</span>
                  <select value={newGraphCoordFit} onChange={(e) => setNewGraphCoordFit(e.target.value)}>
                    {COORD_FIT_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                  </select>
                </label>
              </div>

              <div className="uigraph-dialog-field">
                <span><Link2 size={11} style={{ verticalAlign: '-2px', marginRight: 4 }} />关联游戏（可选 0 个独立通用，或绑定 1 个/多个游戏）</span>
                <div className="uigraph-bind-wrap">
                  <button
                    type="button"
                    className={`uigraph-bind-chip ${newGraphBounds.length === 0 ? 'active' : ''}`}
                    onClick={() => setNewGraphBounds([])}
                  >
                    <Unlink size={10} /> 独立通用（不绑定）
                  </button>
                  {bindableProjects.map((p) => {
                    const on = newGraphBounds.includes(p.id);
                    return (
                      <button
                        type="button"
                        key={p.id}
                        className={`uigraph-bind-chip ${on ? 'active' : ''}`}
                        onClick={() => setNewGraphBounds((prev) => (prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id]))}
                      >
                        {on ? '✓ ' : '+ '}{p.name}
                      </button>
                    );
                  })}
                </div>
                <span className="uigraph-dialog-hint">
                  同一游戏可以自由创建多张互不干扰的路由图，之后也可在右侧面板随时增删绑定。
                </span>
              </div>
            </div>
            <div className="uigraph-dialog-foot">
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => setCreatingGraph(false)}>
                取消
              </button>
              <button type="button" className="btn small primary" disabled={busy} onClick={handleCreateGraph}>
                <FolderPlus size={13} /> {busy ? '创建中...' : '创建并打开'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Centered Modal: Quick Add Screen Node */}
      {addingScreen && (
        <div className="uigraph-dialog-backdrop" onClick={() => { if (!busy) setAddingScreen(false); }}>
          <div className="uigraph-dialog uigraph-dialog-sm" onClick={(e) => e.stopPropagation()}>
            <div className="uigraph-dialog-head">
              <div className="uigraph-dialog-title">
                <Plus size={16} color="var(--accent)" />
                <h4>添加界面节点</h4>
              </div>
              <button type="button" className="icon-btn tiny" disabled={busy} onClick={() => setAddingScreen(false)} title="关闭 (ESC)">
                <X size={15} />
              </button>
            </div>
            <div className="uigraph-dialog-body">
              <label className="uigraph-dialog-field">
                <span>界面名称</span>
                <input
                  ref={addScreenNameRef}
                  placeholder="例如：主场景 / 商城 / ESC 菜单 / 背包"
                  value={newScreenName}
                  onChange={(e) => setNewScreenName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !busy) {
                      e.preventDefault();
                      void handleAddScreen();
                    }
                  }}
                />
              </label>
              <div className="uigraph-row2">
                <label className="uigraph-dialog-field">
                  <span>英文 ID（留空自动编号）</span>
                  <input
                    placeholder="如 shop / esc_menu"
                    value={newScreenId}
                    onChange={(e) => setNewScreenId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !busy) {
                        e.preventDefault();
                        void handleAddScreen();
                      }
                    }}
                  />
                </label>
                <label className="uigraph-dialog-field">
                  <span>渲染层级 (识别优先级)</span>
                  <select value={newScreenLayer} onChange={(e) => setNewScreenLayer(e.target.value)}>
                    {Object.entries(LAYER_META).map(([k, m]) => <option key={k} value={k}>{m.label} ({k})</option>)}
                  </select>
                </label>
              </div>
              {addScreenError && (
                <div className="uigraph-dialog-err">
                  <AlertCircle size={13} />
                  <span>{addScreenError}</span>
                </div>
              )}
            </div>
            <div className="uigraph-dialog-foot">
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => setAddingScreen(false)}>
                取消
              </button>
              <button type="button" className="btn small primary" disabled={busy} onClick={handleAddScreen}>
                <Plus size={13} /> 创建节点
              </button>
            </div>
          </div>
        </div>
      )}

      {standalone && localToasts.length > 0 && (
        <div className="toast-stack">
          {localToasts.map((t) => <div key={t.id} className={`toast ${t.type}`}>{t.message}</div>)}
        </div>
      )}
    </div>
  );
}

export default function UiGraphStudioModal(props) {
  return (
    <ReactFlowProvider>
      <UiGraphStudioInner {...props} />
    </ReactFlowProvider>
  );
}
