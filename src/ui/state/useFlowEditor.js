import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import {
  flowToNodes, flowToEdges, serializeFlow, findPin, uid, isTypingTarget, layoutNodes,
} from '../helpers.js';

// A change and a save can occur in the same turn, before a new React render.
// Keep the serialization source current even when React batches those changes.
function useLiveState(initial) {
  const [value, publish] = useState(initial);
  const current = useRef(value);
  const update = useCallback(change => {
    const next = typeof change === 'function' ? change(current.current) : change;
    current.current = next;
    publish(next);
  }, []);
  return [value, update, current];
}

export function useFlowEditor({ metaMap, toast, onLibraryRefresh }) {
  const [flow, setFlow, flowRef] = useLiveState(null);
  const [openTabs, setOpenTabs, tabsRef] = useLiveState([]);
  const [nodes, setNodes, nodesRef] = useLiveState([]);
  const [edges, setEdges, edgesRef] = useLiveState([]);
  const [selection, setSelection] = useState({ nodeIds: [], edgeIds: [] });
  const [dirty, setDirty, dirtyRef] = useLiveState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState('');
  const [validation, setValidation] = useState(null);
  const [conflict, setConflict, conflictRef] = useLiveState(false);
  const [dslDraft, setDslDraft, dslRef] = useLiveState(null);

  const rfRef = useRef(null);
  const metaMapRef = useRef(metaMap);
  const selectionRef = useRef(selection);
  const sessionRef = useRef(null);
  const navigation = useRef(0);
  const refresh = useRef(0);

  metaMapRef.current = metaMap;
  selectionRef.current = selection;

  const markDirty = useCallback(() => {
    if (!sessionRef.current) return;
    sessionRef.current.version += 1;
    setDirty(true);
    setValidation(null);
  }, [setDirty]);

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

  const showConflict = useCallback(() => {
    if (!conflictRef.current) toast?.('任务流已在其他位置修改，已保留本地草稿。请核对后处理版本冲突。', 'warn');
    setConflict(true);
  }, [toast, setConflict]);

  const syncCanvas = useCallback((next, preserveSelection = false) => {
    const mm = metaMapRef.current;
    const nodeMap = Object.fromEntries((next.nodes || []).map(n => [n.id, n]));
    const selected = new Set(preserveSelection ? selectionRef.current.nodeIds : []);
    setNodes(flowToNodes(next, mm).map(n => selected.has(n.id) ? { ...n, selected: true } : n));
    setEdges(flowToEdges(next, nodeMap, mm));
  }, [setNodes, setEdges]);

  const saveFlow = useCallback(async ({ force = false, resolveRevision } = {}) => {
    const session = sessionRef.current;
    if (!session) return true;
    if (session.pending) return session.pending;
    if (conflictRef.current && !resolveRevision) {
      toast?.('存在外部修改，请先处理版本冲突。', 'warn');
      return false;
    }
    if (!force && !dirtyRef.current) return true;
    setSaving(true);
    // Only this session may acknowledge its snapshots. Drain edits made during
    // each request before navigation, validation or launch sees a successful save.
    session.pending = Promise.resolve().then(async () => {
      let expected = resolveRevision || session.revision;
      do {
        const { id, version } = session;
        if (sessionRef.current !== session) return false;
        const dsl = dslRef.current;
        const res = dsl
          ? await api.applyFlowDsl(id, dsl.code, expected)
          : await api.updateFlow(id, serializeFlow(flowRef.current, nodesRef.current, edgesRef.current),
              expected, Boolean(resolveRevision));
        if (sessionRef.current !== session) return false;
        if (res?.ok === false || res?.flow?.id !== id) throw new Error(res?.error || '没有收到对应任务流的写入确认');
        session.revision = expected = res.revision;
        if (version !== session.version) continue;
        if (dsl) {
          syncCanvas(res.flow);
          setDslDraft(null);
          setSelection({ nodeIds: [], edgeIds: [] });
        }
        setFlow(res.flow);
        setValidation(res.validation || null);
        setSavedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        setDirty(false);
        setConflict(false);
        setOpenTabs(prev => prev.map(t => t.id === id
          ? { ...t, name: res.flow.name, kind: res.flow.kind, mode: res.flow.mode } : t));
        return true;
      } while (dirtyRef.current);
      return false;
    }).catch(e => {
      if (e.status === 409) showConflict();
      else toast?.(`保存失败：${e.message}`, 'error');
      return false;
    }).finally(() => {
      session.pending = null;
      if (sessionRef.current === session) setSaving(false);
    });
    return session.pending;
  }, [toast, showConflict, syncCanvas, setConflict, setDirty, setDslDraft, setFlow, setOpenTabs]);

  const prepareAction = useCallback(async id => {
    const session = sessionRef.current;
    if (!session || session.id !== id) return null;
    if (!await saveFlow() || sessionRef.current !== session || dirtyRef.current || conflictRef.current) return null;
    return { id, revision: session.revision, version: session.version };
  }, [saveFlow]);

  const loadFlowData = useCallback(({ flow: loaded, validation: report, revision }, shouldFit = true) => {
    sessionRef.current = { id: loaded.id, version: 0, revision, pending: null };
    setFlow(loaded);
    syncCanvas(loaded);
    setValidation(report || null);
    setSelection({ nodeIds: [], edgeIds: [] });
    setDirty(false);
    setConflict(false);
    setDslDraft(null);
    setSavedAt('');
    setOpenTabs(prev => {
      const filtered = prev.filter(t => t.id !== loaded.id);
      return [{ id: loaded.id, name: loaded.name, kind: loaded.kind, mode: loaded.mode }, ...filtered].slice(0, 8);
    });
    if (shouldFit) fitSoon(90);
  }, [fitSoon, syncCanvas, setFlow, setConflict, setDirty, setDslDraft, setOpenTabs]);

  const openFlow = useCallback(async (flowId, { shouldFit = true } = {}) => {
    if (!flowId) return null;
    const request = ++navigation.current;
    if (flowRef.current?.id === flowId) return flowRef.current;
    if (!await saveFlow() || request !== navigation.current) return null;
    try {
      const res = await api.flow(flowId);
      if (request !== navigation.current) return null;
      if (res?.flow?.id !== flowId) throw new Error('服务端返回了其他任务流');
      // A long read must not discard edits made while the old tab was still visible.
      if (sessionRef.current && !await prepareAction(sessionRef.current.id)) return null;
      if (request !== navigation.current || dirtyRef.current) return null;
      loadFlowData(res, shouldFit);
      return res.flow;
    } catch (e) {
      toast?.(`打开任务流失败：${e.message}`, 'error');
      return null;
    }
  }, [loadFlowData, prepareAction, saveFlow, toast]);

  const reloadCurrentFlow = useCallback(async () => {
    const session = sessionRef.current;
    if (!session) return false;
    const request = ++refresh.current;
    try {
      if (session.pending) await session.pending;
      if (request !== refresh.current || session !== sessionRef.current) return false;
      const base = session.revision;
      const res = await api.flow(session.id);
      if (request !== refresh.current || session !== sessionRef.current || session.revision !== base) return false;
      if (res?.flow?.id !== session.id) throw new Error('任务流身份不匹配');
      if (base && res.revision === base) return true;
      if (dirtyRef.current || session.pending) {
        showConflict();
        return false;
      }
      loadFlowData(res, false);
      return true;
    } catch (e) {
      toast?.(`刷新任务流失败：${e.message}`, 'error');
      return false;
    }
  }, [loadFlowData, showConflict, toast]);

  const resolveConflict = useCallback(async keepDraft => {
    const session = sessionRef.current;
    if (!session || session.pending || !conflictRef.current) return false;
    const version = session.version;
    try {
      const remote = await api.flow(session.id);
      if (session !== sessionRef.current || session.version !== version || remote.flow.id !== session.id) return false;
      if (keepDraft) {
        if (!remote.revision || !window.confirm('将磁盘上的最新版本存为历史快照，然后写入本地草稿？')) return false;
        return saveFlow({ force: true, resolveRevision: remote.revision });
      }
      if (!window.confirm('放弃当前草稿并载入磁盘上的最新版本？')) return false;
      loadFlowData(remote, false);
      return true;
    } catch (e) {
      toast?.(e.message, 'error');
      return false;
    }
  }, [saveFlow, loadFlowData, toast]);

  const closeTab = useCallback(async (id, { deleted = false } = {}) => {
    const other = tabsRef.current.find(t => t.id !== id);
    if (flowRef.current?.id === id) {
      if (!deleted && !await prepareAction(id)) return false;
      if (flowRef.current?.id !== id || dirtyRef.current) return false;
      if (other && !deleted) {
        if (!await openFlow(other.id)) return false;
      } else {
        navigation.current += 1;
        sessionRef.current = null;
        setFlow(null);
        setNodes([]);
        setEdges([]);
        setSelection({ nodeIds: [], edgeIds: [] });
        setValidation(null);
        setDirty(false);
        setConflict(false);
        setDslDraft(null);
        setSavedAt('');
        if (other) await openFlow(other.id);
      }
    }
    setOpenTabs(prev => prev.filter(t => t.id !== id));
    return true;
  }, [openFlow, prepareAction, setFlow, setNodes, setEdges, setDirty, setConflict, setDslDraft, setOpenTabs]);

  const updateFlowFields = useCallback(updater => {
    const prev = flowRef.current;
    if (!prev) return false;
    if (dslRef.current) {
      toast?.('请先保存蓝图代码，再修改流程配置。', 'warn');
      return false;
    }
    if (typeof updater === 'function') {
      const base = serializeFlow(prev, nodesRef.current, edgesRef.current);
      const next = updater(base);
      if (!next || next === base) return false;
      if (next.nodes !== base.nodes || next.edges !== base.edges) syncCanvas(next, true);
      setFlow(next);
    } else {
      const next = { ...prev, ...updater };
      if (updater.nodes || updater.edges) syncCanvas(next, true);
      setFlow(next);
    }
    markDirty();
    return true;
  }, [markDirty, setFlow, syncCanvas, toast]);

  const updateDsl = useCallback((id, code, revision) => {
    const session = sessionRef.current;
    if (session?.id !== id) return false;
    if (!dslRef.current && (dirtyRef.current || (revision && revision !== session.revision))) {
      toast?.('画布已变更，请先保存后重新导出代码。', 'warn');
      return false;
    }
    setDslDraft({ id, code });
    markDirty();
    return true;
  }, [setDslDraft, markDirty, toast]);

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
    const session = sessionRef.current;
    const ready = await prepareAction(session?.id);
    if (!ready) return null;
    try {
      const rep = await api.validateFlow(ready.id, ready.revision);
      if (session !== sessionRef.current || session.version !== ready.version) return null;
      setValidation(rep);
      if (rep.ok) toast?.(`校验通过（${rep.warnings.length} 条提示）`, 'success');
      else toast?.(`发现 ${rep.errors.length} 处错误`, 'error');
      return rep;
    } catch (e) {
      if (e.status === 409 && sessionRef.current === session) showConflict();
      else toast?.(e.message, 'error');
      return null;
    }
  }, [prepareAction, showConflict, toast]);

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

  useEffect(() => {
    const warn = event => {
      if (!dirtyRef.current) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void saveFlow({ force: true });
        return;
      }
      if (!dslRef.current && (e.key === 'Delete' || e.key === 'Backspace') && !isTypingTarget(e.target)) {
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
    prepareAction,
    conflict,
    resolveConflict,
    dslDraft,
    revision: sessionRef.current?.revision,
    updateDsl,
    discardDsl(id) {
      const session = sessionRef.current;
      if (session?.id !== id || !dslRef.current || session.pending) return;
      session.version += 1;
      setDslDraft(null);
      setDirty(false);
    },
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
