import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import {
  flowToNodes, flowToEdges, serializeFlow, findPin, uid, isTypingTarget, layoutNodes,
} from '../helpers.js';

export function useFlowEditor({ metaMap, toast, onLibraryRefresh }) {
  const [flow, setFlow] = useState(null);
  const [openTabs, setOpenTabs] = useState([]); // [{ id, name, kind }]
  const [nodes, setNodes] = useState([]);
  const [edges, setEdges] = useState([]);
  const [selection, setSelection] = useState({ nodeIds: [], edgeIds: [] });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState('');
  const [validation, setValidation] = useState(null);

  const rfRef = useRef(null);
  const nodesRef = useRef(nodes);
  const edgesRef = useRef(edges);
  const flowRef = useRef(flow);
  const metaMapRef = useRef(metaMap);
  const dirtyRef = useRef(dirty);
  const selectionRef = useRef(selection);
  const savePromiseRef = useRef(null);
  const changeVersionRef = useRef(0);

  nodesRef.current = nodes;
  edgesRef.current = edges;
  flowRef.current = flow;
  metaMapRef.current = metaMap;
  dirtyRef.current = dirty;
  selectionRef.current = selection;

  const markDirty = useCallback(() => {
    changeVersionRef.current += 1;
    dirtyRef.current = true;
    setDirty(true);
  }, []);

  const fitSoon = useCallback((delay = 80) => {
    let tries = 0;
    const tick = () => {
      if (rfRef.current) {
        try { rfRef.current.fitView({ padding: 0.2, duration: 260 }); } catch { /* ignore */ }
      } else if (tries < 8) {
        tries += 1;
        setTimeout(tick, 100);
      }
    };
    setTimeout(tick, delay);
  }, []);

  const saveFlow = useCallback(async ({ force = false } = {}) => {
    const f = flowRef.current;
    if (!f) return true;
    if (!force && !dirtyRef.current) return true;
    if (savePromiseRef.current) return savePromiseRef.current;
    const version = changeVersionRef.current;
    const payload = serializeFlow(f, nodesRef.current, edgesRef.current);
    setSaving(true);
    const promise = (async () => {
      try {
        const res = await api.updateFlow(f.id, payload);
        setValidation(res.validation);
        setSavedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        if (changeVersionRef.current === version) {
          flowRef.current = res.flow;
          setFlow(res.flow);
          dirtyRef.current = false;
          setDirty(false);
        }
        setOpenTabs((prev) => prev.map((t) => (t.id === res.flow.id ? { ...t, name: res.flow.name, kind: res.flow.kind, mode: res.flow.mode } : t)));
        return true;
      } catch (e) {
        toast?.(`保存失败：${e.message}`, 'error');
        return false;
      } finally {
        setSaving(false);
        savePromiseRef.current = null;
      }
    })();
    savePromiseRef.current = promise;
    return promise;
  }, [toast]);

  const loadFlowData = useCallback((loadedFlow, loadedValidation, shouldFit = true) => {
    const mm = metaMapRef.current;
    const nodeMap = Object.fromEntries((loadedFlow.nodes || []).map((n) => [n.id, n]));
    const rfNodes = flowToNodes(loadedFlow, mm);
    const rfEdges = flowToEdges(loadedFlow, nodeMap, mm);
    flowRef.current = loadedFlow;
    nodesRef.current = rfNodes;
    edgesRef.current = rfEdges;
    setFlow(loadedFlow);
    setNodes(rfNodes);
    setEdges(rfEdges);
    setValidation(loadedValidation || null);
    setSelection({ nodeIds: [], edgeIds: [] });
    dirtyRef.current = false;
    setDirty(false);
    setOpenTabs((prev) => {
      const filtered = prev.filter((t) => t.id !== loadedFlow.id);
      return [{ id: loadedFlow.id, name: loadedFlow.name, kind: loadedFlow.kind, mode: loadedFlow.mode }, ...filtered].slice(0, 8);
    });
    if (shouldFit) fitSoon(90);
  }, [fitSoon]);

  const openFlow = useCallback(async (flowId, { shouldFit = true, skipSave = false } = {}) => {
    if (!flowId) return null;
    if (!skipSave && dirtyRef.current && flowRef.current && flowRef.current.id !== flowId) {
      await saveFlow();
    }
    try {
      const res = await api.flow(flowId);
      loadFlowData(res.flow, res.validation, shouldFit);
      return res.flow;
    } catch (e) {
      toast?.(`打开任务流失败：${e.message}`, 'error');
      return null;
    }
  }, [loadFlowData, saveFlow, toast]);

  const reloadCurrentFlow = useCallback(async () => {
    if (!flowRef.current) return;
    try {
      const res = await api.flow(flowRef.current.id);
      loadFlowData(res.flow, res.validation, false);
    } catch { /* ignore */ }
  }, [loadFlowData]);

  const closeTab = useCallback((flowId) => {
    setOpenTabs((prev) => {
      const next = prev.filter((t) => t.id !== flowId);
      if (flowRef.current?.id === flowId) {
        if (next[0]) {
          void openFlow(next[0].id);
        } else {
          setFlow(null);
          setNodes([]);
          setEdges([]);
          setValidation(null);
          setDirty(false);
        }
      }
      return next;
    });
  }, [openFlow]);

  const updateFlowFields = useCallback((updater) => {
    setFlow((prev) => {
      if (!prev) return prev;
      const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
      flowRef.current = next;
      return next;
    });
    markDirty();
  }, [markDirty]);

  const onNodesChange = useCallback((changes) => {
    setNodes((nds) => {
      const next = typeof changes?.applyTo === 'function' ? changes.applyTo(nds) : nds;
      nodesRef.current = next;
      return next;
    });
    const list = Array.isArray(changes)
      ? changes
      : (typeof changes?.toArray === 'function' ? changes.toArray() : []);
    if (list.some((c) => c.type === 'position' || c.type === 'remove' || c.type === 'add')) {
      markDirty();
    }
  }, [markDirty]);

  const onEdgesChange = useCallback((changes) => {
    setEdges((eds) => {
      const next = typeof changes?.applyTo === 'function' ? changes.applyTo(eds) : eds;
      edgesRef.current = next;
      return next;
    });
    const list = Array.isArray(changes)
      ? changes
      : (typeof changes?.toArray === 'function' ? changes.toArray() : []);
    if (list.some((c) => c.type === 'remove' || c.type === 'add')) {
      markDirty();
    }
  }, [markDirty]);

  const isValidConnection = useCallback((conn) => {
    if (!conn.source || !conn.target || conn.source === conn.target) return false;
    const src = nodesRef.current.find((n) => n.id === conn.source);
    const dst = nodesRef.current.find((n) => n.id === conn.target);
    if (!src || !dst) return false;
    const sp = findPin(src.data.meta, conn.sourceHandle, 'source');
    const tp = findPin(dst.data.meta, conn.targetHandle, 'target');
    if (!sp || !tp) return false;
    return sp.kind === tp.kind;
  }, []);

  const onConnect = useCallback((conn) => {
    if (!isValidConnection(conn)) return;
    const src = nodesRef.current.find((n) => n.id === conn.source);
    const sp = findPin(src?.data?.meta, conn.sourceHandle, 'source');
    if (!sp) return;
    setEdges((prev) => {
      let next = prev;
      if (sp.kind === 'exec') {
        next = next.filter((e) => !(e.source === conn.source && e.sourceHandle === conn.sourceHandle));
      } else {
        next = next.filter((e) => !(e.target === conn.target && e.targetHandle === conn.targetHandle));
      }
      return [...next, {
        id: uid('e'),
        source: conn.source,
        sourceHandle: conn.sourceHandle,
        target: conn.target,
        targetHandle: conn.targetHandle,
        type: 'bezier',
        data: { kind: sp.kind, pinType: sp.type },
      }];
    });
    markDirty();
  }, [isValidConnection, markDirty]);

  const addNodeAt = useCallback((typeId, pos, extraValues = null, customTitle = '') => {
    const meta = metaMapRef.current[typeId];
    if (!meta) return null;
    if (typeId === 'control.start' && nodesRef.current.some((n) => n.data.type === 'control.start')) {
      toast?.('任务流只能有一个「开始」节点', 'warn');
      return null;
    }
    const id = uid('n');
    const defaults = {};
    for (const p of meta.props || []) {
      if (p.default !== undefined && p.default !== null) defaults[p.id] = p.default;
    }
    const node = {
      id,
      type: 'blueprint',
      position: pos || { x: 240, y: 180 },
      data: {
        type: typeId,
        title: customTitle || '',
        values: { ...defaults, ...(extraValues || {}) },
        meta,
      },
    };
    setNodes((prev) => [...prev, node]);
    setSelection({ nodeIds: [id], edgeIds: [] });
    markDirty();
    return node;
  }, [markDirty, toast]);

  const updateNodeData = useCallback((nodeId, patch) => {
    setNodes((prev) => prev.map((n) => {
      if (n.id !== nodeId) return n;
      const nextValues = patch.values ? { ...(n.data.values || {}), ...patch.values } : n.data.values;
      return {
        ...n,
        data: {
          ...n.data,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          values: nextValues,
        },
      };
    }));
    markDirty();
  }, [markDirty]);

  const deleteSelected = useCallback(() => {
    const sel = selectionRef.current;
    if (!sel.nodeIds.length && !sel.edgeIds.length) return;
    const deletableNodes = new Set(
      sel.nodeIds.filter((id) => {
        const n = nodesRef.current.find((x) => x.id === id);
        return n && n.data.type !== 'control.start';
      }),
    );
    if (sel.nodeIds.length && !deletableNodes.size && !sel.edgeIds.length) {
      toast?.('「开始」节点不能删除', 'warn');
      return;
    }
    const delEdges = new Set(sel.edgeIds);
    setNodes((prev) => prev.filter((n) => !deletableNodes.has(n.id)));
    setEdges((prev) => prev.filter((e) => !delEdges.has(e.id) && !deletableNodes.has(e.source) && !deletableNodes.has(e.target)));
    setSelection({ nodeIds: [], edgeIds: [] });
    markDirty();
  }, [markDirty, toast]);

  const runAutoLayout = useCallback(() => {
    setNodes((prev) => layoutNodes(prev, edgesRef.current, metaMapRef.current));
    markDirty();
    fitSoon(60);
    toast?.('已自动整理节点布局', 'success');
  }, [fitSoon, markDirty, toast]);

  const validateCurrent = useCallback(async () => {
    if (!flowRef.current) return null;
    await saveFlow();
    try {
      const rep = await api.validateFlow(flowRef.current.id);
      setValidation(rep);
      if (rep.ok) toast?.(`校验通过（${rep.warnings.length} 条提示）`, 'success');
      else toast?.(`发现 ${rep.errors.length} 处错误`, 'error');
      return rep;
    } catch (e) {
      toast?.(e.message, 'error');
      return null;
    }
  }, [saveFlow, toast]);

  const focusNode = useCallback((nodeId) => {
    const n = nodesRef.current.find((x) => x.id === nodeId);
    if (!n) return;
    setSelection({ nodeIds: [nodeId], edgeIds: [] });
    if (rfRef.current) {
      try {
        rfRef.current.setCenter(n.position.x + 120, n.position.y + 60, { zoom: 1, duration: 280 });
      } catch { /* ignore */ }
    }
  }, []);

  // Re-attach meta if metaMap arrives after flow
  useEffect(() => {
    if (!Object.keys(metaMap || {}).length) return;
    setNodes((prev) => prev.map((n) => (n.data.meta ? n : { ...n, data: { ...n.data, meta: metaMap[n.data.type] || null } })));
  }, [metaMap]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveFlow({ force: true });
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && !isTypingTarget(e.target)) {
        deleteSelected();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saveFlow, deleteSelected]);

  const setSelectionSafe = useCallback((next) => {
    const nIds = next?.nodeIds || [];
    const eIds = next?.edgeIds || [];
    setSelection((prev) => {
      if (
        prev.nodeIds.length === nIds.length
        && prev.edgeIds.length === eIds.length
        && prev.nodeIds.every((id, i) => id === nIds[i])
        && prev.edgeIds.every((id, i) => id === eIds[i])
      ) {
        return prev;
      }
      return { nodeIds: nIds, edgeIds: eIds };
    });
  }, []);

  const handleSelectionChange = useCallback(({ nodes: ns, edges: es } = {}) => {
    setSelectionSafe({
      nodeIds: (ns || []).map((n) => n.id),
      edgeIds: (es || []).map((e) => e.id),
    });
  }, [setSelectionSafe]);

  const handlePaneClick = useCallback(() => {
    setSelectionSafe({ nodeIds: [], edgeIds: [] });
  }, [setSelectionSafe]);

  const handleInit = useCallback((inst) => {
    rfRef.current = inst;
  }, []);

  const nodesMap = useMemo(() => Object.fromEntries(nodes.map((n) => [n.id, n])), [nodes]);
  const selectedNode = useMemo(
    () => (selection.nodeIds.length === 1 ? nodesMap[selection.nodeIds[0]] || null : null),
    [selection.nodeIds, nodesMap],
  );

  return {
    flow,
    openTabs,
    nodes,
    edges,
    nodesMap,
    selection,
    selectedNode,
    dirty,
    saving,
    savedAt,
    validation,
    rfRef,
    setSelection: setSelectionSafe,
    handleSelectionChange,
    handlePaneClick,
    handleInit,
    openFlow,
    reloadCurrentFlow,
    closeTab,
    saveFlow,
    updateFlowFields,
    onNodesChange,
    onEdgesChange,
    onConnect,
    isValidConnection,
    addNodeAt,
    updateNodeData,
    deleteSelected,
    runAutoLayout,
    validateCurrent,
    focusNode,
    fitSoon,
    onLibraryRefresh,
  };
}
