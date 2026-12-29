import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import {
  X, Route, Play, Pause, Square, Circle, Sparkles, Save, Plus, Trash2,
  ZoomIn, ZoomOut, Maximize2, ArrowUp, Flag, RefreshCw, Map as MapIcon,
  Upload, MousePointer2, Hand, PlusCircle, Undo2, FolderKanban, ShieldAlert, Flame,
} from 'lucide-react';
import { api } from '../../api';

const STROKE_COLORS = ['#22d3ee', '#a78bfa', '#34d399', '#f59e0b', '#f472b6', '#60a5fa', '#fb7185'];

export default function RouteStudioModal({
  windows = [],
  projects = [],
  flows = [],
  selectedProjectId = '',
  selectedFlowId = '',
  defaultWindowTitle = '',
  onRefreshWindows,
  onClose,
  toast,
}) {
  const [sidebarTab, setSidebarTab] = useState('routes'); // 'routes' | 'maps' | 'record'
  const [scopeFilter, setScopeFilter] = useState('all'); // 'all' | 'project' | 'flow'

  // Library & Map Presets
  const [routes, setRoutes] = useState([]);
  const [mapPresets, setMapPresets] = useState([]);
  const [loadingList, setLoadingList] = useState(true);

  // Create Route inline form
  const [showCreateRoute, setShowCreateRoute] = useState(false);
  const [newRouteName, setNewRouteName] = useState('');
  const [newRouteProject, setNewRouteProject] = useState(selectedProjectId || '');
  const [newRouteFlowId, setNewRouteFlowId] = useState(selectedFlowId || '');
  const [newRouteMapId, setNewRouteMapId] = useState('');

  // Upload Map form
  const [mapUploadName, setMapUploadName] = useState('');
  const [mapUploadProject, setMapUploadProject] = useState(selectedProjectId || '');
  const [mapUploadFlowId, setMapUploadFlowId] = useState('');
  const [mapBuildPyramid, setMapBuildPyramid] = useState(true);
  const [mapWorldSize, setMapWorldSize] = useState(8192);
  const [mapMpp, setMapMpp] = useState(0.26);
  const [uploadingMap, setUploadingMap] = useState(false);
  const mapFileInputRef = useRef(null);

  // Active Route Editor state
  const [activePath, setActivePath] = useState('');
  const [routeDoc, setRouteDoc] = useState(null);
  const [routeStats, setRouteStats] = useState(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [finePreviewUrl, setFinePreviewUrl] = useState('');
  const [fineLoaded, setFineLoaded] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [undoStack, setUndoStack] = useState([]);
  const [activeStrokeIdx, setActiveStrokeIdx] = useState(0);
  const [selectedPt, setSelectedPt] = useState(null); // { sIdx, pIdx }
  const [tool, setTool] = useState('select'); // 'select' | 'add' | 'delete' | 'pan' | 'nogo'
  const [show3DMarkers, setShow3DMarkers] = useState(true);
  const [showHotspots, setShowHotspots] = useState(true);
  const [hotspots, setHotspots] = useState([]);
  const [optimizing, setOptimizing] = useState(false);
  const [saving, setSaving] = useState(false);

  // Live 3D Recorder state
  const [recStatus, setRecStatus] = useState({ recording: false });
  const [recWinTitle, setRecWinTitle] = useState(defaultWindowTitle || '');
  const [recPresetId, setRecPresetId] = useState('');
  const [recName, setRecName] = useState('');
  const [recProject, setRecProject] = useState(selectedProjectId || '');
  const [recFlowId, setRecFlowId] = useState(selectedFlowId || '');
  const [recMinDist, setRecMinDist] = useState(26);
  const [recHz, setRecHz] = useState(3);
  const [recVerticalMode, setRecVerticalMode] = useState('hold'); // 'hold' | 'multi_jump'
  const [recUpRateMps, setRecUpRateMps] = useState(8);
  const [recJumpHeightM, setRecJumpHeightM] = useState(3.5);
  const [recMinimapRegion, setRecMinimapRegion] = useState('');
  const [recLockPitch, setRecLockPitch] = useState(true);
  const [recProbe, setRecProbe] = useState(null);
  const [recProbing, setRecProbing] = useState(false);
  const [recBusy, setRecBusy] = useState(false);

  // Interactive Canvas Pan/Zoom & Node Drag state
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [panning, setPanning] = useState(null); // { startX, startY, origX, origY }
  const [draggingNode, setDraggingNode] = useState(null); // { sIdx, pIdx }
  const [canvasSize, setCanvasSize] = useState({ w: 720, h: 640 });
  const svgRef = useRef(null);
  const canvasBoxRef = useRef(null);

  useEffect(() => {
    const el = canvasBoxRef.current;
    if (!el) return;
    const sync = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setCanvasSize({ w: rect.width, h: rect.height });
      }
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const stageSize = useMemo(() => {
    const avail = Math.min(canvasSize.w - 36, canvasSize.h - 36);
    return Math.max(300, Math.floor(avail));
  }, [canvasSize]);

  const projectMap = useMemo(() => {
    const m = new Map();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  const flowMap = useMemo(() => {
    const m = new Map();
    for (const f of flows) m.set(f.id, f);
    return m;
  }, [flows]);

  const filterParams = useMemo(() => {
    if (scopeFilter === 'flow' && selectedFlowId) return { flowId: selectedFlowId };
    if (scopeFilter === 'project' && selectedProjectId) return { project: selectedProjectId };
    return {};
  }, [scopeFilter, selectedProjectId, selectedFlowId]);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    try {
      const [res, hsRes] = await Promise.all([
        api.routesList(filterParams),
        api.routeHotspots(filterParams).catch(() => ({ hotspots: [] })),
      ]);
      setRoutes(res?.routes || []);
      setHotspots(hsRes?.hotspots || []);
      const presets = res?.mapPresets || [];
      setMapPresets(presets);
      if (presets.length) {
        if (!recPresetId) setRecPresetId(presets[0].id);
        if (!newRouteMapId) setNewRouteMapId(presets[0].id);
      }
    } catch (e) {
      toast?.(`加载路线库失败：${e.message}`, 'error');
    } finally {
      setLoadingList(false);
    }
  }, [filterParams, recPresetId, newRouteMapId, toast]);

  const pollRecStatus = useCallback(async () => {
    try {
      const res = await api.routeRecordStatus();
      const st = res?.status || { recording: false };
      setRecStatus(st);
      if (st.recording && res?.route) {
        setRouteDoc(res.route);
        const coarse = res.route.map?.coarseDataPath;
        const fine = res.route.map?.fineDataPath;
        if (coarse) setPreviewUrl(api.authUrl(`/media/user-data/${coarse.split('/').map(encodeURIComponent).join('/')}`));
        if (fine) setFinePreviewUrl(api.authUrl(`/media/user-data/${fine.split('/').map(encodeURIComponent).join('/')}`));
      }
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    loadList();
    pollRecStatus();
    const timer = setInterval(pollRecStatus, 1000);
    return () => clearInterval(timer);
  }, [loadList, pollRecStatus]);

  const pushUndo = useCallback((docSnapshot) => {
    if (!docSnapshot) return;
    setUndoStack((prev) => [...prev.slice(-24), JSON.parse(JSON.stringify(docSnapshot))]);
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack((prev) => {
      if (!prev.length) return prev;
      const last = prev[prev.length - 1];
      setRouteDoc(last);
      setDirty(true);
      setSelectedPt(null);
      return prev.slice(0, -1);
    });
  }, []);

  const openRouteFile = async (relPath) => {
    try {
      const res = await api.routeLoad(relPath);
      setActivePath(res.path);
      setRouteDoc(res.route);
      setRouteStats(res.stats);
      setPreviewUrl(res.previewUrl || '');
      setFinePreviewUrl(res.finePreviewUrl || '');
      setFineLoaded(false);
      setActiveStrokeIdx(0);
      setSelectedPt(null);
      setUndoStack([]);
      setDirty(false);
      setZoom(1);
      setPan({ x: 0, y: 0 });
    } catch (e) {
      toast?.(`加载路线失败：${e.message}`, 'error');
    }
  };

  const handleCreateRoute = async () => {
    const preset = mapPresets.find((p) => p.id === newRouteMapId) || null;
    try {
      const res = await api.routeCreate({
        name: newRouteName.trim() || '新建路线',
        project: newRouteProject,
        flowId: newRouteFlowId,
        coarseDataPath: preset?.coarseDataPath || '',
        fineDataPath: preset?.fineDataPath || '',
        coarseFactor: preset?.coarseFactor || 8,
        fineFactor: preset?.fineFactor || 2,
        worldSize: preset?.worldSize || 8192,
        metersPerPixel: preset?.metersPerPixel || 1,
      });
      toast?.(`已新建路线：${res.path}`, 'success');
      setShowCreateRoute(false);
      setNewRouteName('');
      await loadList();
      if (res.path) await openRouteFile(res.path);
      setTool('add');
    } catch (e) {
      toast?.(`新建路线失败：${e.message}`, 'error');
    }
  };

  const handleDeleteRoute = async (relPath) => {
    if (!window.confirm(`确定删除路线「${relPath}」吗？此操作不可撤销。`)) return;
    try {
      await api.routeDelete(relPath);
      toast?.('已删除路线', 'info');
      if (activePath === relPath) {
        setActivePath('');
        setRouteDoc(null);
        setSelectedPt(null);
      }
      await loadList();
    } catch (e) {
      toast?.(`删除失败：${e.message}`, 'error');
    }
  };

  const handleUploadMap = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingMap(true);
    try {
      const res = await api.routeMapUpload(file, {
        name: mapUploadName.trim() || file.name.replace(/\.[^.]+$/, ''),
        project: mapUploadProject,
        flowId: mapUploadFlowId,
        buildPyramid: mapBuildPyramid,
        worldSize: Number(mapWorldSize) || 8192,
        metersPerPixel: Number(mapMpp) || 1,
      });
      toast?.(`地图「${res.map?.name}」已上传${res.map?.pyramidBuilt ? '并自动构建双层金字塔' : ''}`, 'success');
      setMapUploadName('');
      await loadList();
      if (res.map?.id) {
        setRecPresetId(res.map.id);
        setNewRouteMapId(res.map.id);
      }
    } catch (err) {
      toast?.(`上传地图失败：${err.message}`, 'error');
    } finally {
      setUploadingMap(false);
      if (mapFileInputRef.current) mapFileInputRef.current.value = '';
    }
  };

  const handleDeleteMap = async (id) => {
    if (!window.confirm(`确定删除地图「${id}」及其金字塔文件吗？`)) return;
    try {
      await api.routeMapDelete(id);
      toast?.('已删除地图', 'info');
      await loadList();
    } catch (e) {
      toast?.(`删除地图失败：${e.message}`, 'error');
    }
  };

  const handleOptimizeRoute = async () => {
    if (!routeDoc) return;
    setOptimizing(true);
    try {
      pushUndo(routeDoc);
      const res = await api.routeOptimize({
        route: routeDoc,
        includeHotspots: showHotspots,
        stepPx: 40,
        twoOpt: false,
      });
      if (res?.route) {
        setRouteDoc(res.route);
        setRouteStats(res.afterStats || null);
        setDirty(true);
        toast?.(`智能避让完成：启用 ${res.zonesUsed} 个禁区/热区，移出 ${res.shiftedWaypoints} 点，新增 ${res.detoursAdded} 个 A* 绕行点`, 'success');
      }
    } catch (e) {
      toast?.(`路线优化失败：${e.message}`, 'error');
    } finally {
      setOptimizing(false);
    }
  };

  const handleSaveRoute = async () => {
    if (!routeDoc) return;
    setSaving(true);
    try {
      let targetPath = activePath;
      if (!targetPath || !targetPath.toLowerCase().endsWith('.meoroute.json')) {
        const stem = (activePath || routeDoc.name || 'route').replace(/\.[a-z0-9_-]*route\.json$/i, '');
        const cleanStem = stem.includes('/') ? stem : `routes/${stem}`;
        targetPath = `${cleanStem}.meoroute.json`;
      }
      const res = await api.routeSave({ path: targetPath, route: routeDoc, smooth: false });
      setActivePath(res.path);
      setRouteDoc(res.route);
      setRouteStats(res.stats);
      setDirty(false);
      toast?.(`已保存至 ${res.path}`, 'success');
      await loadList();
    } catch (e) {
      toast?.(`保存失败：${e.message}`, 'error');
    } finally {
      setSaving(false);
    }
  };

  // Live 3D Recorder controls
  const handleProbeLocation = async () => {
    const preset = mapPresets.find((p) => p.id === recPresetId) || mapPresets[0];
    if (!preset) {
      toast?.('请先在「地图」标签页上传至少一张底图', 'warn');
      return;
    }
    setRecProbing(true);
    try {
      const res = await api.routeRecordProbe({
        windowTitle: recWinTitle,
        coarseDataPath: preset.coarseDataPath,
        fineDataPath: preset.fineDataPath,
        coarseFactor: preset.coarseFactor,
        fineFactor: preset.fineFactor,
        metersPerPixel: preset.metersPerPixel || 1,
        minimapRegion: recMinimapRegion.trim(),
      });
      setRecProbe(res);
      if (res?.found && res?.pose) {
        if (!routeDoc) {
          setRouteDoc({ name: preset.name, worldSize: preset.worldSize || 8192, strokes: [] });
          setPreviewUrl(preset.previewUrl || '');
          setFinePreviewUrl(preset.finePreviewUrl || '');
        }
        toast?.(res.diagnostic || '定位测试成功', 'success');
      } else {
        toast?.(res?.diagnostic || '未定位到当前位置，请检查底图与小地图区域', 'warn');
      }
    } catch (e) {
      toast?.(`测试定位失败：${e.message}`, 'error');
    } finally {
      setRecProbing(false);
    }
  };

  const handleStartRecord = async () => {
    const preset = mapPresets.find((p) => p.id === recPresetId) || mapPresets[0];
    if (!preset) {
      toast?.('请先在「地图金字塔」标签页上传至少一张底图', 'warn');
      return;
    }
    setRecBusy(true);
    try {
      const res = await api.routeRecordStart({
        windowTitle: recWinTitle,
        name: recName.trim() || `${preset.name}_录制`,
        project: recProject,
        flowId: recFlowId,
        coarseDataPath: preset.coarseDataPath,
        fineDataPath: preset.fineDataPath,
        coarseFactor: preset.coarseFactor,
        fineFactor: preset.fineFactor,
        worldSize: preset.worldSize || 8192,
        metersPerPixel: preset.metersPerPixel || 1,
        minimapRegion: recMinimapRegion.trim(),
        minDistPx: Number(recMinDist) || 26,
        hz: Number(recHz) || 3,
        verticalMode: recVerticalMode,
        upRateMps: Number(recUpRateMps) || 8,
        downRateMps: Number(recUpRateMps) || 8,
        jumpHeightM: Number(recJumpHeightM) || 3.5,
        lockVerticalPitch: recLockPitch,
      });
      setRecStatus(res.status);
      setRouteDoc(res.route);
      setPreviewUrl(preset.previewUrl || '');
      setFinePreviewUrl(preset.finePreviewUrl || '');
      setFineLoaded(false);
      setActivePath(res.status?.savePath || '');
      toast?.(`已开始 3D 实时录制${res.status?.pitchLock?.enabled ? '（已开启垂直视角锁定）' : ''}：切回游戏移动/升降即可自动采集路点`, 'success');
    } catch (e) {
      toast?.(`启动录制失败：${e.message}`, 'error');
    } finally {
      setRecBusy(false);
    }
  };

  const handleStopRecord = async () => {
    setRecBusy(true);
    try {
      const res = await api.routeRecordStop({ save: true, smooth: false });
      setRecStatus(res.status || { recording: false });
      if (res.saved && res.path) {
        const jf = res.jumpFilter || {};
        const jumpNote = [
          jf.removedCount ? `已剔除 ${jf.removedCount} 个定位跳点` : '',
          jf.splitCount ? `远距离移动处已拆成 ${jf.splitCount + 1} 段` : '',
        ].filter(Boolean).join('，');
        toast?.(`录制已保存至 ${res.path}${jumpNote ? `（${jumpNote}）` : ''}`, 'success');
        if (jf.skipped?.length) {
          toast?.('疑似定位跳点过多，未自动剔除：请检查路线，必要时重录', 'info');
        }
        await loadList();
        await openRouteFile(res.path);
      } else {
        toast?.('录制已停止（未采集到有效路点）', 'info');
      }
    } catch (e) {
      toast?.(`停止录制失败：${e.message}`, 'error');
    } finally {
      setRecBusy(false);
    }
  };

  // Stroke management (Add / Delete / Rename)
  const addStroke = () => {
    if (!routeDoc) return;
    pushUndo(routeDoc);
    const nextIdx = (routeDoc.strokes || []).length;
    setRouteDoc((prev) => ({
      ...prev,
      strokes: [...(prev.strokes || []), { label: `第 ${nextIdx + 1} 段`, points: [] }],
    }));
    setActiveStrokeIdx(nextIdx);
    setSelectedPt(null);
    setDirty(true);
    setTool('add');
  };

  const deleteStroke = (idx) => {
    if (!routeDoc || (routeDoc.strokes || []).length <= 1) {
      toast?.('至少保留 1 个路段', 'warn');
      return;
    }
    pushUndo(routeDoc);
    setRouteDoc((prev) => ({
      ...prev,
      strokes: prev.strokes.filter((_, i) => i !== idx),
    }));
    setActiveStrokeIdx(Math.max(0, idx - 1));
    setSelectedPt(null);
    setDirty(true);
  };

  const renameStroke = (idx, label) => {
    if (!routeDoc) return;
    setRouteDoc((prev) => ({
      ...prev,
      strokes: prev.strokes.map((s, i) => (i === idx ? { ...s, label } : s)),
    }));
    setDirty(true);
  };

  // Waypoint editing helpers & 1:1 viewport vector projection
  const worldSize = routeDoc?.worldSize || 8192;
  const mapSize = stageSize * zoom;
  const mapLeft = (canvasSize.w - mapSize) / 2 + pan.x;
  const mapTop = (canvasSize.h - mapSize) / 2 + pan.y;
  const pxPerWorld = mapSize / worldSize;
  const vbX = -mapLeft / pxPerWorld;
  const vbY = -mapTop / pxPerWorld;
  const vbW = canvasSize.w / pxPerWorld;
  const vbH = canvasSize.h / pxPerWorld;
  const useFineLayer = Boolean(finePreviewUrl) && (zoom >= 1.35 || fineLoaded);

  const clientToWorld = useCallback((clientX, clientY) => {
    const box = canvasBoxRef.current;
    if (!box || !pxPerWorld) return null;
    const rect = box.getBoundingClientRect();
    const wx = (clientX - rect.left - mapLeft) / pxPerWorld;
    const wy = (clientY - rect.top - mapTop) / pxPerWorld;
    return {
      x: Math.round(Math.max(0, Math.min(worldSize, wx)) * 10) / 10,
      y: Math.round(Math.max(0, Math.min(worldSize, wy)) * 10) / 10,
    };
  }, [worldSize, mapLeft, mapTop, pxPerWorld]);

  const updateSelectedPoint = (patch) => {
    if (!selectedPt || !routeDoc) return;
    setRouteDoc((prev) => {
      if (!prev) return prev;
      const strokes = prev.strokes.map((s, si) => {
        if (si !== selectedPt.sIdx) return s;
        return {
          ...s,
          points: s.points.map((p, pi) => (pi === selectedPt.pIdx ? { ...p, ...patch } : p)),
        };
      });
      return { ...prev, strokes };
    });
    setDirty(true);
  };

  const deleteWaypoint = useCallback((sIdx, pIdx) => {
    if (!routeDoc) return;
    pushUndo(routeDoc);
    setRouteDoc((prev) => ({
      ...prev,
      strokes: prev.strokes.map((s, si) => (si === sIdx ? { ...s, points: s.points.filter((_, pi) => pi !== pIdx) } : s)),
    }));
    setSelectedPt(null);
    setDirty(true);
  }, [routeDoc, pushUndo]);

  const insertWaypointAt = (sIdx, afterIdx, pt) => {
    if (!routeDoc) return;
    pushUndo(routeDoc);
    setRouteDoc((prev) => ({
      ...prev,
      strokes: prev.strokes.map((s, si) => {
        if (si !== sIdx) return s;
        const next = s.points.slice();
        next.splice(afterIdx + 1, 0, pt);
        return { ...s, points: next };
      }),
    }));
    setSelectedPt({ sIdx, pIdx: afterIdx + 1 });
    setDirty(true);
  };

  // Keyboard shortcuts (Ctrl+Z undo, Delete selected waypoint)
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndo();
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedPt && !recStatus.recording) {
        e.preventDefault();
        deleteWaypoint(selectedPt.sIdx, selectedPt.pIdx);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, deleteWaypoint, selectedPt, recStatus.recording]);

  // Canvas mouse handlers (Pan / Drag Node / Add Node)
  const onCanvasMouseDown = (e) => {
    if (e.button === 1 || e.button === 2 || tool === 'pan') {
      e.preventDefault();
      setPanning({ startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y });
      return;
    }
    if (e.button === 0 && tool === 'add' && routeDoc && !recStatus.recording) {
      const wpt = clientToWorld(e.clientX, e.clientY);
      if (!wpt) return;
      pushUndo(routeDoc);
      const sIdx = Math.min(activeStrokeIdx, Math.max(0, (routeDoc.strokes || []).length - 1));
      setRouteDoc((prev) => {
        const strokes = (prev.strokes && prev.strokes.length) ? prev.strokes : [{ label: '第 1 段', points: [] }];
        return {
          ...prev,
          strokes: strokes.map((s, si) => (si === sIdx ? { ...s, points: [...s.points, wpt] } : s)),
        };
      });
      const nextPIdx = (routeDoc.strokes?.[sIdx]?.points?.length || 0);
      setSelectedPt({ sIdx, pIdx: nextPIdx });
      setDirty(true);
    } else if (e.button === 0 && tool === 'nogo' && routeDoc && !recStatus.recording) {
      const wpt = clientToWorld(e.clientX, e.clientY);
      if (!wpt) return;
      pushUndo(routeDoc);
      const defaultRadius = Math.max(60, Math.round(worldSize * 0.018));
      setRouteDoc((prev) => ({
        ...prev,
        noGoZones: [
          ...(Array.isArray(prev.noGoZones) ? prev.noGoZones : []),
          { type: 'circle', x: wpt.x, y: wpt.y, radius: defaultRadius, label: `禁区 #${(prev.noGoZones?.length || 0) + 1}` },
        ],
      }));
      setDirty(true);
    }
  };

  const onCanvasMouseMove = (e) => {
    if (panning) {
      setPan({ x: panning.origX + (e.clientX - panning.startX), y: panning.origY + (e.clientY - panning.startY) });
      return;
    }
    if (draggingNode && routeDoc) {
      const wpt = clientToWorld(e.clientX, e.clientY);
      if (!wpt) return;
      setRouteDoc((prev) => ({
        ...prev,
        strokes: prev.strokes.map((s, si) => {
          if (si !== draggingNode.sIdx) return s;
          return {
            ...s,
            points: s.points.map((p, pi) => (pi === draggingNode.pIdx ? { ...p, x: wpt.x, y: wpt.y } : p)),
          };
        }),
      }));
      setDirty(true);
    }
  };

  const onCanvasMouseUp = () => {
    setPanning(null);
    setDraggingNode(null);
  };

  const zoomBy = useCallback((factor, clientX = null, clientY = null) => {
    const el = canvasBoxRef.current;
    const nextZ = Math.max(0.5, Math.min(16, Number((zoom * factor).toFixed(3))));
    if (nextZ === zoom) return;
    if (el && clientX != null && clientY != null) {
      const rect = el.getBoundingClientRect();
      const cx = clientX - (rect.left + rect.width / 2);
      const cy = clientY - (rect.top + rect.height / 2);
      const ratio = nextZ / zoom;
      setPan((p) => ({
        x: cx - (cx - p.x) * ratio,
        y: cy - (cy - p.y) * ratio,
      }));
    } else {
      const ratio = nextZ / zoom;
      setPan((p) => ({ x: p.x * ratio, y: p.y * ratio }));
    }
    setZoom(nextZ);
  }, [zoom]);

  const onWheel = (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : 0.85;
    zoomBy(factor, e.clientX, e.clientY);
  };

  const selectedPointObj = useMemo(() => {
    if (!selectedPt || !routeDoc) return null;
    return routeDoc.strokes?.[selectedPt.sIdx]?.points?.[selectedPt.pIdx] || null;
  }, [selectedPt, routeDoc]);

  const activeStroke = routeDoc?.strokes?.[activeStrokeIdx] || null;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="modal studio">
        {/* Header */}
        <div className="modal-head">
          <span className="modal-icon"><Route size={17} /></span>
          <div className="modal-head-text">
            <div className="modal-title">3D 路线工坊（Route Studio）</div>
            <div className="modal-sub">按项目/任务流管理路线与地图金字塔 · 实时 3D 录制 · 选段加点、中间插点、直接拖拽调整节点</div>
          </div>
          <div className="row gap-6">
            {recStatus.recording && (
              <span className="studio-pill cyan" style={{ padding: '4px 10px' }}>
                <Circle size={8} fill="#ef4444" color="#ef4444" /> 录制中 · {recStatus.waypointCount} 点
              </span>
            )}
            <button className="icon-btn" onClick={onClose} title="关闭"><X size={16} /></button>
          </div>
        </div>

        {/* Body */}
        <div className="studio-body">
          {/* Left Panel */}
          <aside className="studio-sidebar">
            {/* Sidebar Mode Tabs */}
            <div className="studio-section" style={{ paddingBottom: 8 }}>
              <div className="studio-seg" style={{ width: '100%' }}>
                <button style={{ flex: 1 }} className={sidebarTab === 'routes' ? 'active' : ''} onClick={() => setSidebarTab('routes')}>
                  <Route size={12} /> 路线库
                </button>
                <button style={{ flex: 1 }} className={sidebarTab === 'maps' ? 'active' : ''} onClick={() => setSidebarTab('maps')}>
                  <MapIcon size={12} /> 地图 ({mapPresets.length})
                </button>
                <button style={{ flex: 1 }} className={sidebarTab === 'record' ? 'active' : ''} onClick={() => setSidebarTab('record')}>
                  <Circle size={10} fill={recStatus.recording ? '#ef4444' : 'none'} /> 录制
                </button>
              </div>
            </div>

            {/* Tab 1: Routes Library */}
            {sidebarTab === 'routes' && (
              <>
                <div className="studio-section" style={{ paddingTop: 6, paddingBottom: 8 }}>
                  <div className="row justify-between gap-6 mb-6">
                    <div className="studio-seg">
                      <button className={scopeFilter === 'all' ? 'active' : ''} onClick={() => setScopeFilter('all')}>全部</button>
                      <button className={scopeFilter === 'project' ? 'active' : ''} onClick={() => setScopeFilter('project')} disabled={!selectedProjectId}>本项目</button>
                      <button className={scopeFilter === 'flow' ? 'active' : ''} onClick={() => setScopeFilter('flow')} disabled={!selectedFlowId}>本流程</button>
                    </div>
                    <div className="row gap-4">
                      <button className="btn tiny primary" onClick={() => setShowCreateRoute((v) => !v)} title="新建空白路线">
                        <Plus size={12} /> 新建
                      </button>
                      <button className="icon-btn tiny" onClick={loadList} disabled={loadingList} title="刷新">
                        <RefreshCw size={12} />
                      </button>
                    </div>
                  </div>

                  {showCreateRoute && (
                    <div className="studio-rec-grid" style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8, marginTop: 6 }}>
                      <input
                        className="input"
                        placeholder="新路线名称（如 区域A_巡航）"
                        value={newRouteName}
                        onChange={(e) => setNewRouteName(e.target.value)}
                      />
                      <select className="select" value={newRouteProject} onChange={(e) => setNewRouteProject(e.target.value)}>
                        <option value="">全局通用（不限项目）</option>
                        {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                      <select className="select" value={newRouteFlowId} onChange={(e) => setNewRouteFlowId(e.target.value)}>
                        <option value="">不绑定特定任务流</option>
                        {flows.filter((f) => !newRouteProject || f.project === newRouteProject).map((f) => (
                          <option key={f.id} value={f.id}>{f.name}</option>
                        ))}
                      </select>
                      <select className="select" value={newRouteMapId} onChange={(e) => setNewRouteMapId(e.target.value)}>
                        <option value="">关联底图（可选）</option>
                        {mapPresets.map((m) => <option key={m.id} value={m.id}>{m.name} (d{m.coarseFactor})</option>)}
                      </select>
                      <div className="row gap-6">
                        <button className="btn tiny primary" style={{ flex: 1 }} onClick={handleCreateRoute}>确认创建</button>
                        <button className="btn tiny ghost" onClick={() => setShowCreateRoute(false)}>取消</button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="studio-list">
                  {routes.length === 0 && (
                    <div className="muted-sm p-8" style={{ textAlign: 'center' }}>
                      当前筛选下暂无路线，点击「新建」或「录制」创建
                    </div>
                  )}
                  {routes.map((r) => {
                    const active = activePath === r.path;
                    const projName = r.scope?.project ? (projectMap.get(r.scope.project)?.name || r.scope.project) : '';
                    const flowName = r.scope?.flowId ? (flowMap.get(r.scope.flowId)?.name || r.scope.flowId) : '';
                    return (
                      <div
                        key={r.path}
                        className={`studio-list-item ${active ? 'active' : ''}`}
                        onClick={() => openRouteFile(r.path)}
                      >
                        <div className="row justify-between gap-6">
                          <span className="studio-list-title" title={r.path}>{r.name}</span>
                          <span className={`studio-pill ${r.format === 'meo-route' ? 'cyan' : ''}`}>
                            {r.format === 'meo-route' ? '3D' : '导入'}
                          </span>
                        </div>
                        {(projName || flowName) && (
                          <div className="row gap-4 mt-4" style={{ flexWrap: 'wrap' }}>
                            {projName && <span className="studio-pill purple">{projName}</span>}
                            {flowName && <span className="studio-pill" title={flowName}>{flowName.slice(0, 14)}</span>}
                          </div>
                        )}
                        <div className="studio-list-meta">
                          <span>
                            {r.stats?.strokeCount || 0} 段 · {r.stats?.waypointCount || 0} 点 · 急弯 {r.stats?.sharpTurnCount || 0}
                          </span>
                        </div>
                        <div className="row gap-6 mt-6" onClick={(e) => e.stopPropagation()}>
                          <button
                            className="btn tiny ghost"
                            onClick={() => { navigator.clipboard?.writeText(r.path); toast?.('已复制路线路径', 'info'); }}
                          >
                            复制路径
                          </button>
                          <button
                            className="icon-btn tiny danger-hover"
                            style={{ marginLeft: 'auto' }}
                            onClick={() => handleDeleteRoute(r.path)}
                            title="删除路线"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {/* Tab 2: Map Pyramids Library */}
            {sidebarTab === 'maps' && (
              <>
                <div className="studio-section" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                  <div className="studio-section-head">
                    <span><Upload size={13} /> 上传底图 / 构建金字塔</span>
                  </div>
                  <input
                    className="input"
                    placeholder="地图名称（如 区域A大地图）"
                    value={mapUploadName}
                    onChange={(e) => setMapUploadName(e.target.value)}
                  />
                  <select className="select" value={mapUploadProject} onChange={(e) => setMapUploadProject(e.target.value)}>
                    <option value="">全局通用地图</option>
                    {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                  <select className="select" value={mapUploadFlowId} onChange={(e) => setMapUploadFlowId(e.target.value)}>
                    <option value="">不绑定特定任务流</option>
                    {flows.filter((f) => !mapUploadProject || f.project === mapUploadProject).map((f) => (
                      <option key={f.id} value={f.id}>{f.name}</option>
                    ))}
                  </select>
                  <div className="grid-2 gap-6">
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>世界尺寸(px)</label>
                      <input className="input" type="number" value={mapWorldSize} onChange={(e) => setMapWorldSize(Number(e.target.value))} />
                    </div>
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>比例(m/px)</label>
                      <input className="input" type="number" step={0.01} value={mapMpp} onChange={(e) => setMapMpp(Number(e.target.value))} />
                    </div>
                  </div>
                  <label className="switch-inline" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    <input type="checkbox" checked={mapBuildPyramid} onChange={(e) => setMapBuildPyramid(e.target.checked)} />
                    自动构建 d8 + d2 双层金字塔（推荐）
                  </label>
                  <input
                    ref={mapFileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    style={{ display: 'none' }}
                    onChange={handleUploadMap}
                  />
                  <button
                    className="btn small primary w-full"
                    disabled={uploadingMap}
                    onClick={() => mapFileInputRef.current?.click()}
                  >
                    <Upload size={12} /> {uploadingMap ? '上传与构建中…' : '选择地图图片并上传'}
                  </button>
                </div>

                <div className="studio-list">
                  {mapPresets.length === 0 && (
                    <div className="muted-sm p-8" style={{ textAlign: 'center' }}>暂无地图底图，请在上方上传</div>
                  )}
                  {mapPresets.map((m) => {
                    const projName = m.scope?.project ? (projectMap.get(m.scope.project)?.name || m.scope.project) : '全局';
                    return (
                      <div key={m.id} className="studio-list-item">
                        <div className="row gap-8">
                          <img
                            src={api.authUrl(m.previewUrl)}
                            alt={m.name}
                            style={{ width: 40, height: 40, borderRadius: 6, objectFit: 'cover', border: '1px solid var(--border)', flexShrink: 0 }}
                          />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div className="studio-list-title" title={m.id}>{m.name}</div>
                            <div className="studio-list-meta">
                              <span>d{m.coarseFactor}{m.fineFactor ? `+d${m.fineFactor}` : ''} · {projName}</span>
                            </div>
                          </div>
                          <button className="icon-btn tiny danger-hover" onClick={() => handleDeleteMap(m.id)} title="删除地图">
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {/* Tab 3: Live 3D Recorder */}
            {sidebarTab === 'record' && (
              <div className="studio-section" style={{ flex: 1, overflowY: 'auto' }}>
                <div className="studio-section-head">
                  <span><Circle size={11} fill={recStatus.recording ? '#ef4444' : 'var(--accent)'} color="transparent" /> 3D 实时轨迹录制</span>
                  <button className="icon-btn tiny" onClick={() => onRefreshWindows?.()} title="刷新窗口列表">
                    <RefreshCw size={12} />
                  </button>
                </div>

                {!recStatus.recording ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>目标游戏窗口</label>
                      <select className="select" value={recWinTitle} onChange={(e) => setRecWinTitle(e.target.value)}>
                        <option value="">自动使用当前前台窗口</option>
                        {windows.map((w) => <option key={w.hwnd} value={w.title}>{w.title}</option>)}
                      </select>
                    </div>
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>离线地图金字塔</label>
                      <select className="select" value={recPresetId} onChange={(e) => setRecPresetId(e.target.value)}>
                        {mapPresets.length === 0 && <option value="">请先在「地图」页上传底图</option>}
                        {mapPresets.map((p) => (
                          <option key={p.id} value={p.id}>{p.name} (d{p.coarseFactor}{p.fineFactor ? `+d${p.fineFactor}` : ''})</option>
                        ))}
                      </select>
                    </div>
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>路线名称</label>
                      <input className="input" placeholder="例如：区域A_3D巡航" value={recName} onChange={(e) => setRecName(e.target.value)} />
                    </div>
                    <div className="grid-2 gap-6">
                      <div className="field" style={{ marginBottom: 0 }}>
                        <label>归属项目</label>
                        <select className="select" value={recProject} onChange={(e) => setRecProject(e.target.value)}>
                          <option value="">全局</option>
                          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                        </select>
                      </div>
                      <div className="field" style={{ marginBottom: 0 }}>
                        <label>关联任务流</label>
                        <select className="select" value={recFlowId} onChange={(e) => setRecFlowId(e.target.value)}>
                          <option value="">不绑定</option>
                          {flows.filter((f) => !recProject || f.project === recProject).map((f) => (
                            <option key={f.id} value={f.id}>{f.name}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="grid-2 gap-6">
                      <div className="field" style={{ marginBottom: 0 }}>
                        <label>采样间距 (px)</label>
                        <input className="input" type="number" min={8} max={200} value={recMinDist} onChange={(e) => setRecMinDist(Number(e.target.value))} />
                      </div>
                      <div className="field" style={{ marginBottom: 0 }}>
                        <label>采样频率 (Hz)</label>
                        <input className="input" type="number" step={0.5} min={1} max={8} value={recHz} onChange={(e) => setRecHz(Number(e.target.value))} />
                      </div>
                    </div>
                    <div className="grid-2 gap-6">
                      <div className="field" style={{ marginBottom: 0 }}>
                        <label>垂直换算模式</label>
                        <select className="select" value={recVerticalMode} onChange={(e) => setRecVerticalMode(e.target.value)}>
                          <option value="hold">持续升降 (飞行/滑翔)</option>
                          <option value="multi_jump">单/多段跳跃</option>
                        </select>
                      </div>
                      <div className="field" style={{ marginBottom: 0 }}>
                        {recVerticalMode === 'multi_jump' ? (
                          <>
                            <label>单跳高度 (m)</label>
                            <input className="input" type="number" step={0.5} min={0.5} max={20} value={recJumpHeightM} onChange={(e) => setRecJumpHeightM(Number(e.target.value))} />
                          </>
                        ) : (
                          <>
                            <label>升降速率 (m/s)</label>
                            <input className="input" type="number" step={0.5} min={1} max={30} value={recUpRateMps} onChange={(e) => setRecUpRateMps(Number(e.target.value))} />
                          </>
                        )}
                      </div>
                    </div>
                    <div className="field" style={{ marginBottom: 0 }}>
                      <label>小地图区域 x,y,w,h（留空=自动校准）</label>
                      <input className="input" placeholder="留空自动识别并校准箭头中心" value={recMinimapRegion} onChange={(e) => setRecMinimapRegion(e.target.value)} />
                    </div>
                    <label className="switch-inline" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                      <input type="checkbox" checked={recLockPitch} onChange={(e) => setRecLockPitch(e.target.checked)} />
                      录制时锁定垂直视角（RawInput 主动抵消上下漂移，菜单/桌面自动放行）
                    </label>
                    <div className="row gap-6">
                      <button className="btn small" style={{ flex: 1 }} disabled={recProbing || !mapPresets.length} onClick={handleProbeLocation}>
                        <RefreshCw size={11} /> {recProbing ? '探测中…' : '测试定位'}
                      </button>
                      <button className="btn primary small" style={{ flex: 1.4 }} disabled={recBusy || !mapPresets.length} onClick={handleStartRecord}>
                        <Circle size={11} fill="currentColor" /> 开始 3D 录制
                      </button>
                    </div>
                    {recProbe && (
                      <div className="studio-rec-grid" style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 8 }}>
                        <div className="row gap-8" style={{ alignItems: 'center' }}>
                          {recProbe.minimapPreview && (
                            <img
                              src={recProbe.minimapPreview}
                              alt="minimap"
                              style={{ width: 52, height: 52, borderRadius: 6, border: `1px solid ${recProbe.found ? '#10b981' : '#f59e0b'}`, objectFit: 'cover', flexShrink: 0 }}
                            />
                          )}
                          <div style={{ fontSize: 11.5, lineHeight: 1.45, flex: 1 }}>
                            <div style={{ fontWeight: 700, color: recProbe.found ? '#10b981' : '#f59e0b' }}>
                              {recProbe.found ? '✅ 定位成功' : '⚠️ 尚未锁定'}
                            </div>
                            <div className="muted-sm">{recProbe.diagnostic}</div>
                            <div className="muted-sm">ROI: {recProbe.minimapRegion} ({recProbe.minimapSource}) · 比例: {recProbe.lockedWorldScale}</div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div className="studio-rec-grid">
                      <div>坐标：<b>{recStatus.lastPose?.found ? `${Math.round(recStatus.lastPose.x)}, ${Math.round(recStatus.lastPose.y)}` : '定位中...'}</b></div>
                      <div>进度：<b>{recStatus.strokeCount} 段 / {recStatus.waypointCount} 点</b></div>
                      <div>匹配：<b>{recStatus.lastPose?.found ? `${Math.round((recStatus.lastPose.score || 0) * 100)}%` : '--'} ({recStatus.locateHits || 0}/{recStatus.locateAttempts || 0})</b></div>
                      <div>比例：<b>{recStatus.lockedWorldScale || '--'}</b></div>
                      <div style={{ gridColumn: '1 / -1' }}>
                        实时高度变化 ΔZ：<b>{recStatus.pendingDeltaZ > 0 ? `+${recStatus.pendingDeltaZ}m (爬升)` : (recStatus.pendingDeltaZ < 0 ? `${recStatus.pendingDeltaZ}m (下降)` : '0m (平飞)')}</b>
                      </div>
                    </div>
                    <div className="muted-sm" style={{ fontSize: 11 }}>
                      游戏内热键：<b>Alt+P</b> 暂停/继续 · <b>Alt+M</b> 打标 · <b>Alt+N</b> 新段 · <b>Alt+L</b> 锁垂直视角
                    </div>
                    {recStatus.lastError && (
                      <div className="muted-sm" style={{ color: 'var(--danger)' }}>定位提示：{recStatus.lastError}</div>
                    )}
                    <label className="switch-inline" style={{ fontSize: 11.5, color: recStatus.pitchLock?.enabled ? '#22d3ee' : 'var(--muted)' }}>
                      <input
                        type="checkbox"
                        checked={Boolean(recStatus.pitchLock?.enabled)}
                        onChange={(e) => api.routeRecordPitchLock(e.target.checked).then(pollRecStatus)}
                      />
                      垂直视角锁定（{recStatus.pitchLock?.enabled ? (recStatus.pitchLock?.activeNow ? `生效中·已抵消 ${recStatus.pitchLock?.canceledDy || 0}px` : '待命·菜单放行') : '已关闭'}）
                    </label>
                    <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                      {recStatus.paused ? (
                        <button className="btn small primary" onClick={() => api.routeRecordResume().then(pollRecStatus)}><Play size={12} /> 继续</button>
                      ) : (
                        <button className="btn small" onClick={() => api.routeRecordPause().then(pollRecStatus)}><Pause size={12} /> 暂停</button>
                      )}
                      <button className="btn small" onClick={() => api.routeRecordNewStroke().then(pollRecStatus)}><Plus size={12} /> 新路段</button>
                      <button className="btn small" onClick={() => api.routeRecordMark({ deltaZ: 10, tag: 'climb' }).then(pollRecStatus)}><ArrowUp size={12} /> 标+10m</button>
                      <button className="btn small" onClick={() => api.routeRecordMark({ tag: 'landmark' }).then(pollRecStatus)}><Flag size={12} /> 打标</button>
                    </div>
                    <button className="btn small danger w-full" disabled={recBusy} onClick={handleStopRecord}>
                      <Square size={11} fill="currentColor" /> 停止并 1:1 保存 .meoroute.json
                    </button>
                  </div>
                )}
              </div>
            )}
          </aside>

          {/* Right Main Interactive Editor */}
          <div className="studio-main">
            {/* Top Toolbar */}
            <div className="studio-toolbar">
              <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                {routeDoc ? (
                  <>
                    <input
                      className="input"
                      style={{ width: 170, height: 28, fontSize: 12.5, fontWeight: 700 }}
                      value={routeDoc.name || ''}
                      onChange={(e) => { setRouteDoc((d) => ({ ...d, name: e.target.value })); setDirty(true); }}
                      title="编辑路线名称"
                    />
                    <select
                      className="select"
                      style={{ width: 120, height: 28, fontSize: 11.5 }}
                      value={routeDoc.scope?.project || ''}
                      onChange={(e) => {
                        const project = e.target.value;
                        setRouteDoc((d) => ({ ...d, scope: { ...(d.scope || {}), project } }));
                        setDirty(true);
                      }}
                      title="路线归属项目"
                    >
                      <option value="">全局项目</option>
                      {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    </select>
                    <select
                      className="select"
                      style={{ width: 140, height: 28, fontSize: 11.5 }}
                      value={routeDoc.scope?.flowId || ''}
                      onChange={(e) => {
                        const flowId = e.target.value;
                        setRouteDoc((d) => ({ ...d, scope: { ...(d.scope || {}), flowId } }));
                        setDirty(true);
                      }}
                      title="绑定任务流（随任务流导入导出）"
                    >
                      <option value="">不绑定任务流</option>
                      {flows.filter((f) => !routeDoc.scope?.project || f.project === routeDoc.scope.project).map((f) => (
                        <option key={f.id} value={f.id}>{f.name}</option>
                      ))}
                    </select>
                    <select
                      className="select"
                      style={{ width: 130, height: 28, fontSize: 11.5 }}
                      value={mapPresets.find((m) => m.coarseDataPath === routeDoc.map?.coarseDataPath)?.id || ''}
                      onChange={(e) => {
                        const m = mapPresets.find((x) => x.id === e.target.value);
                        if (!m) return;
                        setRouteDoc((d) => ({
                          ...d,
                          worldSize: m.worldSize || d.worldSize,
                          map: { ...(d.map || {}), coarseDataPath: m.coarseDataPath, fineDataPath: m.fineDataPath, coarseFactor: m.coarseFactor, fineFactor: m.fineFactor },
                        }));
                        setPreviewUrl(m.previewUrl || '');
                        setFinePreviewUrl(m.finePreviewUrl || '');
                        setFineLoaded(false);
                        setDirty(true);
                      }}
                      title="切换关联地图底图"
                    >
                      <option value="">关联地图底图</option>
                      {mapPresets.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </select>
                  </>
                ) : (
                  <span className="muted-sm">请选择或新建一条路线开始编辑</span>
                )}
              </div>

              <div className="row gap-6">
                {routeDoc && !recStatus.recording && (
                  <>
                    <div className="studio-seg">
                      <button className={tool === 'select' ? 'active' : ''} onClick={() => setTool('select')} title="选择/直接左键拖动节点/点击中点+号插点">
                        <MousePointer2 size={12} /> 选/拖
                      </button>
                      <button className={tool === 'add' ? 'active' : ''} onClick={() => setTool('add')} title="点击地图向当前选中路段追加节点">
                        <PlusCircle size={12} /> 加点
                      </button>
                      <button className={tool === 'delete' ? 'active' : ''} onClick={() => setTool('delete')} title="点击节点或禁区直接删除">
                        <Trash2 size={12} /> 删点
                      </button>
                      <button className={tool === 'nogo' ? 'active' : ''} onClick={() => setTool('nogo')} title="点击地图放置圆形禁区（配合智能避让自动 A* 绕行）">
                        <ShieldAlert size={12} /> 禁区
                      </button>
                      <button className={tool === 'pan' ? 'active' : ''} onClick={() => setTool('pan')} title="平移画布（任意模式下右键/中键也可平移）">
                        <Hand size={12} /> 平移
                      </button>
                    </div>
                    <button className="icon-btn tiny" disabled={!undoStack.length} onClick={handleUndo} title="撤销 (Ctrl+Z)">
                      <Undo2 size={13} />
                    </button>
                    <button
                      className="btn tiny"
                      disabled={optimizing}
                      onClick={handleOptimizeRoute}
                      title="结合自定义禁区与历史卡点热区，执行 A* 局部自动绕行"
                    >
                      <Sparkles size={12} /> {optimizing ? '优化中…' : '避让优化'}
                    </button>
                  </>
                )}
                <button className="btn tiny primary" disabled={!routeDoc || saving || recStatus.recording} onClick={() => handleSaveRoute(false)}>
                  <Save size={12} /> {saving ? '保存中…' : (dirty ? '保存*' : '保存')}
                </button>
              </div>
            </div>

            {/* Stroke Selector & Management Bar */}
            {routeDoc && (
              <div className="studio-toolbar sub">
                <div className="row gap-6" style={{ flexWrap: 'wrap', flex: 1 }}>
                  <span className="muted-sm" style={{ fontSize: 11.5 }}><FolderKanban size={12} style={{ verticalAlign: -2 }} /> 选段编辑：</span>
                  {(routeDoc.strokes || []).map((st, idx) => {
                    const col = STROKE_COLORS[idx % STROKE_COLORS.length];
                    const isAct = idx === activeStrokeIdx;
                    return (
                      <button
                        key={idx}
                        className={`btn tiny ${isAct ? 'primary' : 'ghost'}`}
                        style={isAct ? { borderColor: col } : {}}
                        onClick={() => { setActiveStrokeIdx(idx); setSelectedPt(null); }}
                      >
                        <span style={{ display: 'inline-block', width: 7, height: 7, borderRadius: '50%', background: col, marginRight: 4 }} />
                        {st.label || `第 ${idx + 1} 段`} ({st.points?.length || 0})
                      </button>
                    );
                  })}
                  {!recStatus.recording && (
                    <button className="btn tiny" onClick={addStroke} title="新增一个独立路线分段">
                      <Plus size={11} /> 加段
                    </button>
                  )}
                </div>
                {activeStroke && !recStatus.recording && (
                  <div className="row gap-6">
                    <input
                      className="input"
                      style={{ width: 96, height: 24, fontSize: 11.5 }}
                      value={activeStroke.label || ''}
                      onChange={(e) => renameStroke(activeStrokeIdx, e.target.value)}
                      title="重命名当前路段"
                    />
                    <button
                      className="icon-btn tiny danger-hover"
                      disabled={(routeDoc.strokes || []).length <= 1}
                      onClick={() => deleteStroke(activeStrokeIdx)}
                      title="删除当前路段"
                    >
                      <Trash2 size={12} />
                    </button>
                    <button className={`btn tiny ${show3DMarkers ? 'primary' : 'ghost'}`} onClick={() => setShow3DMarkers((v) => !v)}>
                      <ArrowUp size={11} /> 3D标
                    </button>
                    <button
                      className={`btn tiny ${showHotspots ? 'primary' : 'ghost'}`}
                      onClick={() => setShowHotspots((v) => !v)}
                      title="叠加显示从运行日志中心聚簇出的历史高危卡点热区"
                    >
                      <Flame size={11} /> 热区 ({hotspots.length})
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Interactive Map + SVG Canvas */}
            <div
              ref={canvasBoxRef}
              className="studio-map-wrap"
              style={{ cursor: panning ? 'grabbing' : (tool === 'pan' ? 'grab' : (tool === 'add' ? 'crosshair' : 'default')) }}
              onWheel={onWheel}
              onMouseDown={onCanvasMouseDown}
              onMouseMove={onCanvasMouseMove}
              onMouseUp={onCanvasMouseUp}
              onMouseLeave={onCanvasMouseUp}
              onContextMenu={(e) => e.preventDefault()}
            >
              {!routeDoc ? (
                <div className="studio-empty">在左侧点击路线预览/编辑，或点击「新建」/「录制」开始制作 3D 路线</div>
              ) : (
                <>
                  {/* Map Raster Layer (Dual-Level LOD: d8 fast base + d2 4K HD auto-upgrade on zoom) */}
                  <div
                    className="studio-map-stage"
                    style={{
                      left: mapLeft,
                      top: mapTop,
                      width: mapSize,
                      height: mapSize,
                    }}
                  >
                    {previewUrl ? (
                      <>
                        <img
                          src={api.authUrl(previewUrl)}
                          alt="map"
                          draggable={false}
                          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', opacity: 0.94, pointerEvents: 'none' }}
                        />
                        {useFineLayer && (
                          <img
                            src={api.authUrl(finePreviewUrl)}
                            alt="map-hd"
                            draggable={false}
                            onLoad={() => setFineLoaded(true)}
                            style={{
                              position: 'absolute',
                              inset: 0,
                              width: '100%',
                              height: '100%',
                              objectFit: 'contain',
                              opacity: fineLoaded ? 0.96 : 0,
                              transition: 'opacity 160ms ease',
                              pointerEvents: 'none',
                            }}
                          />
                        )}
                      </>
                    ) : (
                      <div style={{ position: 'absolute', inset: 0, background: 'radial-gradient(circle, rgba(124,92,255,0.14) 1px, transparent 1px)', backgroundSize: '28px 28px', border: '1px dashed rgba(255,255,255,0.15)' }} />
                    )}
                  </div>

                  {/* True 1:1 Viewport-Resolution Vector SVG Layer (Zero CSS scale -> razor sharp at any zoom!) */}
                  <svg
                    ref={svgRef}
                    viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
                    style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }}
                  >
                    {/* Historical Stuck Hotspots from Run Reports */}
                    {showHotspots && hotspots.map((hs, hi) => (
                      <g key={`hs_${hi}`} style={{ pointerEvents: 'none' }}>
                        <circle
                          cx={hs.x}
                          cy={hs.y}
                          r={hs.radius}
                          fill="rgba(245, 158, 11, 0.16)"
                          stroke="rgba(245, 158, 11, 0.85)"
                          strokeWidth={1.6 / pxPerWorld}
                          strokeDasharray={`${5 / pxPerWorld} ${4 / pxPerWorld}`}
                        />
                      </g>
                    ))}

                    {/* User-Defined No-Go Zones (click in delete/nogo mode to remove) */}
                    {(routeDoc.noGoZones || []).map((z, zi) => (
                      <g
                        key={`ng_${zi}`}
                        style={{ cursor: tool === 'delete' ? 'not-allowed' : 'pointer' }}
                        onMouseDown={(e) => {
                          if (e.button !== 0 || recStatus.recording) return;
                          if (tool === 'delete') {
                            e.stopPropagation();
                            pushUndo(routeDoc);
                            setRouteDoc((prev) => ({
                              ...prev,
                              noGoZones: (prev.noGoZones || []).filter((_, idx) => idx !== zi),
                            }));
                            setDirty(true);
                          }
                        }}
                      >
                        <circle
                          cx={z.x}
                          cy={z.y}
                          r={z.radius || 120}
                          fill="rgba(239, 68, 68, 0.20)"
                          stroke="rgba(239, 68, 68, 0.92)"
                          strokeWidth={1.8 / pxPerWorld}
                        />
                      </g>
                    ))}
                    {(routeDoc.strokes || []).map((st, sIdx) => {
                      const pts = st.points || [];
                      if (!pts.length) return null;
                      const color = STROKE_COLORS[sIdx % STROKE_COLORS.length];
                      const isActiveStroke = sIdx === activeStrokeIdx;
                      const poly = pts.map((p) => `${p.x},${p.y}`).join(' ');
                      const nodeR = (isActiveStroke ? 5.2 : 3.6) / pxPerWorld;
                      const strokeW = (isActiveStroke ? 2.6 : 1.6) / pxPerWorld;
                      const midR = 5.2 / pxPerWorld;
                      return (
                        <g key={sIdx} opacity={isActiveStroke ? 1 : 0.45}>
                          <polyline
                            points={poly}
                            fill="none"
                            stroke={color}
                            strokeWidth={strokeW}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          {/* Midpoint "+" insert handles on active stroke in select mode */}
                          {isActiveStroke && tool === 'select' && !recStatus.recording && pts.map((p, pIdx) => {
                            if (pIdx >= pts.length - 1) return null;
                            const next = pts[pIdx + 1];
                            // Only render midpoint handle when segment is long enough on screen (>= 26px)
                            const segScreenPx = Math.hypot(next.x - p.x, next.y - p.y) * pxPerWorld;
                            if (segScreenPx < 24) return null;
                            const mx = Math.round(((p.x + next.x) * 0.5) * 10) / 10;
                            const my = Math.round(((p.y + next.y) * 0.5) * 10) / 10;
                            return (
                              <g
                                key={`mid_${pIdx}`}
                                style={{ cursor: 'cell' }}
                                onMouseDown={(e) => {
                                  e.stopPropagation();
                                  insertWaypointAt(sIdx, pIdx, { x: mx, y: my });
                                }}
                              >
                                <circle cx={mx} cy={my} r={midR} fill="rgba(15,23,42,0.82)" stroke={color} strokeWidth={1.3 / pxPerWorld} />
                                <line x1={mx - midR * 0.48} y1={my} x2={mx + midR * 0.48} y2={my} stroke="#fff" strokeWidth={1.3 / pxPerWorld} />
                                <line x1={mx} y1={my - midR * 0.48} x2={mx} y2={my + midR * 0.48} stroke="#fff" strokeWidth={1.3 / pxPerWorld} />
                              </g>
                            );
                          })}

                          {/* Waypoint nodes (draggable in select mode, deletable in delete mode) */}
                          {pts.map((p, pIdx) => {
                            const isSel = selectedPt && selectedPt.sIdx === sIdx && selectedPt.pIdx === pIdx;
                            const hasClimb = (p.deltaZ || 0) > 0 || (p.climbMs || 0) > 0;
                            const hasDesc = (p.deltaZ || 0) < 0 || (p.descendMs || 0) > 0;
                            const fill = isSel ? '#ffffff' : (hasClimb ? '#34d399' : (hasDesc ? '#f59e0b' : (pIdx === 0 ? '#22c55e' : color)));
                            const r = isSel ? nodeR * 1.45 : ((hasClimb || hasDesc) && show3DMarkers ? nodeR * 1.2 : nodeR);
                            return (
                              <circle
                                key={pIdx}
                                cx={p.x}
                                cy={p.y}
                                r={r}
                                fill={fill}
                                stroke={isSel ? '#ef4444' : '#0f172a'}
                                strokeWidth={(isSel ? 2.4 : 1.35) / pxPerWorld}
                                style={{ cursor: tool === 'delete' ? 'not-allowed' : (tool === 'select' ? 'move' : 'pointer') }}
                                onMouseDown={(e) => {
                                  if (e.button !== 0 || recStatus.recording) return;
                                  e.stopPropagation();
                                  setActiveStrokeIdx(sIdx);
                                  if (tool === 'delete') {
                                    deleteWaypoint(sIdx, pIdx);
                                  } else {
                                    pushUndo(routeDoc);
                                    setSelectedPt({ sIdx, pIdx });
                                    if (tool === 'select') setDraggingNode({ sIdx, pIdx });
                                  }
                                }}
                              />
                            );
                          })}
                        </g>
                      );
                    })}
                    {/* Live player position marker (during recording or after probe) */}
                    {(() => {
                      const livePose = recStatus.recording ? recStatus.lastPose : (recProbe?.found ? recProbe.pose : null);
                      if (!livePose || !livePose.found || !Number.isFinite(Number(livePose.x)) || !Number.isFinite(Number(livePose.y))) return null;
                      const lx = Number(livePose.x);
                      const ly = Number(livePose.y);
                      const rOuter = 11 / pxPerWorld;
                      const rInner = 5.5 / pxPerWorld;
                      const hdg = Number(livePose.heading);
                      const hasHdg = Number.isFinite(hdg);
                      const rad = (hdg - 90) * (Math.PI / 180);
                      const hx = lx + Math.cos(rad) * (18 / pxPerWorld);
                      const hy = ly + Math.sin(rad) * (18 / pxPerWorld);
                      return (
                        <g style={{ pointerEvents: 'none' }}>
                          <circle cx={lx} cy={ly} r={rOuter} fill="rgba(16, 185, 129, 0.28)" stroke="#10b981" strokeWidth={1.8 / pxPerWorld} />
                          {hasHdg && <line x1={lx} y1={ly} x2={hx} y2={hy} stroke="#34d399" strokeWidth={2.2 / pxPerWorld} strokeLinecap="round" />}
                          <circle cx={lx} cy={ly} r={rInner} fill="#10b981" stroke="#ffffff" strokeWidth={1.6 / pxPerWorld} />
                        </g>
                      );
                    })()}
                  </svg>

                  {/* Floating Zoom Controls (Top-Right) */}
                  <div className="studio-map-controls" onMouseDown={(e) => e.stopPropagation()}>
                    {fineLoaded && <span className="studio-pill cyan" style={{ marginRight: 2 }}>HD</span>}
                    <button onClick={() => zoomBy(0.8)} title="缩小"><ZoomOut size={13} /></button>
                    <span className="studio-map-zoom-label">{Math.round(zoom * 100)}%</span>
                    <button onClick={() => zoomBy(1.25)} title="放大"><ZoomIn size={13} /></button>
                    <button onClick={() => { setZoom(1); setPan({ x: 0, y: 0 }); }} title="适应窗口">
                      <Maximize2 size={12} /> 适应
                    </button>
                  </div>

                  {/* Compact Interactive HUD Hint (Bottom-Left, hidden when inspector is open) */}
                  {!selectedPointObj && (
                    <div className="studio-map-hud">
                      滚轮以鼠标为中心缩放 · 右键/中键拖动画布 · {tool === 'select' ? '左键拖动节点或点「+」插点' : (tool === 'add' ? '左键向当前路段追加节点' : (tool === 'delete' ? '左键点击节点删除' : '左键平移画布'))}
                    </div>
                  )}
                </>
              )}

              {/* Bottom Inspector Overlay for Selected Waypoint */}
              {selectedPointObj && !recStatus.recording && (
                <div
                  className="studio-inspector"
                  style={{ position: 'absolute', left: 12, right: 12, bottom: 12, background: 'var(--panel)', border: '1px solid var(--border)', borderRadius: 10, padding: '8px 12px', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', zIndex: 5 }}
                  onMouseDown={(e) => e.stopPropagation()}
                >
                  <strong style={{ fontSize: 12 }}>
                    段 #{selectedPt.sIdx + 1} · 点 #{selectedPt.pIdx + 1}
                  </strong>
                  <label className="row gap-4" style={{ fontSize: 11.5 }}>X
                    <input className="input" style={{ width: 68, height: 24 }} type="number" value={selectedPointObj.x} onChange={(e) => updateSelectedPoint({ x: Number(e.target.value) })} />
                  </label>
                  <label className="row gap-4" style={{ fontSize: 11.5 }}>Y
                    <input className="input" style={{ width: 68, height: 24 }} type="number" value={selectedPointObj.y} onChange={(e) => updateSelectedPoint({ y: Number(e.target.value) })} />
                  </label>
                  <label className="row gap-4" style={{ fontSize: 11.5 }} title="通用物理高度变化（正数=爬升米数，负数=下降米数，不同游戏自动按各自执行器换算）">ΔZ(m)
                    <input
                      className="input"
                      style={{ width: 66, height: 24 }}
                      type="number"
                      step={1}
                      value={selectedPointObj.deltaZ ?? 0}
                      onChange={(e) => {
                        const v = Number(e.target.value) || 0;
                        updateSelectedPoint({ deltaZ: v === 0 ? undefined : v, climbMs: undefined, descendMs: undefined });
                      }}
                    />
                  </label>
                  <label className="row gap-4" style={{ fontSize: 11.5 }} title="勾选表示先停住原地升降，不勾选表示边前进边升降">
                    <input
                      type="checkbox"
                      checked={Boolean(selectedPointObj.hover)}
                      onChange={(e) => updateSelectedPoint({ hover: e.target.checked || undefined })}
                    />
                    悬停升降
                  </label>
                  <label className="row gap-4" style={{ fontSize: 11.5 }}>停留s
                    <input className="input" style={{ width: 54, height: 24 }} type="number" step={0.5} value={selectedPointObj.pauseSec || 0} onChange={(e) => updateSelectedPoint({ pauseSec: Number(e.target.value) || 0 })} />
                  </label>
                  <label className="row gap-4" style={{ fontSize: 11.5 }}>标签
                    <input className="input" style={{ width: 84, height: 24 }} value={selectedPointObj.tag || ''} onChange={(e) => updateSelectedPoint({ tag: e.target.value })} placeholder="mark/climb" />
                  </label>
                  <button className="btn tiny danger" onClick={() => deleteWaypoint(selectedPt.sIdx, selectedPt.pIdx)}>
                    <Trash2 size={11} /> 删除节点
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
