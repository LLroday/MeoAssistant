import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot, Plus, Send, Square, Camera, Trash2, GitFork, Minimize2, RotateCcw,
  Settings2, Sparkles, ShieldCheck, ShieldAlert, Check, X, Loader2,
  ChevronDown, ChevronRight, Eye, FileCode2, Layers, Search, Wrench,
  Brain, ExternalLink, MessageSquare, Radio, Zap, Pin, PinOff, Cpu,
  FolderOpen, Pencil, SlidersHorizontal, ArrowUp, Target,
} from 'lucide-react';
import { api, streamAssistant } from '../../api.js';
import { uid } from '../../helpers.js';
import MarkdownView from './MarkdownView.jsx';
import ProvidersManager from './ProvidersManager.jsx';
import { EFFORT_LABELS } from './ModelConfigModal.jsx';

const STARTER_PROMPTS = [
  {
    title: '基于界面图新建自动任务流',
    desc: '先查知识库与界面路由图，规划并生成可配置策略的任务流',
    prompt: '先查看当前项目的知识库与界面路由图，为我规划并创建一个结构清晰、支持策略配置项的自动任务流，并完成 validate_flow 校验。',
  },
  {
    title: '审查并优化已有任务流',
    desc: '排查吞点击、死循环、硬编码坐标或冗余延时并自动修复',
    prompt: '请读取当前焦点任务流代码与项目知识库，检查是否存在吞点击、死循环、硬编码坐标或冗余延时，实施原子化优化后通过 validate_flow 校验。',
  },
  {
    title: '看实时画面分析与沉淀知识',
    desc: '截取目标窗口画面，分析按钮锚点与界面状态并写入知识库',
    prompt: '请截取当前目标窗口画面，分析关键按钮位置、识别锚点与界面切换逻辑，把确认后的规律沉淀到项目知识库。',
  },
  {
    title: '/goal 持久自主攻关与实机闭环',
    desc: '不设轮次上限，自动排查、局部手术并实机盯屏复测直至彻底达标',
    prompt: '/goal 请彻底排查并优化当前焦点任务流：先查知识库与代码，加载实机工具组通过 watch_run 看图验证，发现问题用 patch_flow_script 局部热修并反复复测，直到实机稳定跑通验收。',
  },
];

const POLICY_META = {
  auto_read_confirm_exec: { short: '智能放行', label: '智能放行（读/改自动，实机与删除确认）' },
  confirm_all_writes: { short: '严格确认', label: '严格确认（所有写入与实机均需确认）' },
  auto_all: { short: '高效托管', label: '高效托管（除删除外自动放行）' },
  full_auto: { short: '完全自由', label: '完全自由（含实机与删除全放行 · 无人值守配 Goal 与 F10）', danger: true },
};

const RISK_META = {
  read: { label: '只读', cls: '' },
  write: { label: '写入修改', cls: 'warn' },
  live_exec: { label: '实机操控', cls: 'warn' },
  destructive: { label: '删除操作', cls: 'err' },
};

function formatTokens(n) {
  const num = Number(n || 0);
  if (num >= 1000000) return `${(num / 1000000).toFixed(2)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1)}k`;
  return String(num);
}

function formatCtx(n) {
  const num = Number(n || 128000);
  return num >= 1000000 ? '1M' : `${Math.round(num / 1000)}K`;
}

function summarizeArgs(args) {
  try {
    const s = JSON.stringify(args || {});
    return s.length > 80 ? `${s.slice(0, 80)}…` : s;
  } catch {
    return '';
  }
}

function groupSessionsByDate(list = []) {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const oneDay = 86400000;
  const buckets = [
    { key: 'today', label: '今天', items: [] },
    { key: 'yesterday', label: '昨天', items: [] },
    { key: 'week', label: '最近 7 天', items: [] },
    { key: 'older', label: '更早', items: [] },
  ];
  for (const s of list) {
    const ts = new Date(s.updated_at || s.created_at || 0).getTime();
    if (ts >= startOfToday) buckets[0].items.push(s);
    else if (ts >= startOfToday - oneDay) buckets[1].items.push(s);
    else if (ts >= startOfToday - 7 * oneDay) buckets[2].items.push(s);
    else buckets[3].items.push(s);
  }
  return buckets.filter((b) => b.items.length > 0);
}

function buildTimelineBlocks(events = []) {
  const blocks = [];
  let activeTurnBlock = null;
  for (const ev of events) {
    if (!ev || !ev.type) continue;
    if (ev.type === 'user_msg') {
      activeTurnBlock = null;
      blocks.push({ kind: 'user', id: ev.id, event: ev });
    } else if (ev.type === 'compaction') {
      activeTurnBlock = null;
      blocks.push({ kind: 'compaction', id: ev.id, event: ev });
    } else if (ev.type === 'rollback') {
      activeTurnBlock = null;
      blocks.push({ kind: 'rollback', id: ev.id, event: ev });
    } else if (ev.type === 'assistant_turn') {
      if (!activeTurnBlock || activeTurnBlock.turnId !== ev.turn_id) {
        activeTurnBlock = {
          kind: 'assistant',
          id: ev.id,
          turnId: ev.turn_id || ev.id,
          steps: [],
          tools: [],
          checkpoints: [],
          usage: null,
          ts: ev.ts,
        };
        blocks.push(activeTurnBlock);
      }
      if (ev.thinking || ev.text) {
        activeTurnBlock.steps.push({ id: ev.id, thinking: ev.thinking || '', text: ev.text || '' });
      }
      if (ev.usage) {
        const cur = activeTurnBlock.usage || { input_tokens: 0, output_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, total_tokens: 0, rounds: 0 };
        activeTurnBlock.usage = {
          input_tokens: cur.input_tokens + Number(ev.usage.input_tokens || 0),
          output_tokens: cur.output_tokens + Number(ev.usage.output_tokens || 0),
          cached_tokens: cur.cached_tokens + Number(ev.usage.cached_tokens || 0),
          reasoning_tokens: cur.reasoning_tokens + Number(ev.usage.reasoning_tokens || 0),
          total_tokens: cur.total_tokens + Number(ev.usage.total_tokens || 0),
          rounds: cur.rounds + 1,
        };
      }
    } else if (ev.type === 'tool_result') {
      if (!activeTurnBlock) {
        activeTurnBlock = { kind: 'assistant', id: ev.id, turnId: ev.turn_id || ev.id, steps: [], tools: [], checkpoints: [], ts: ev.ts };
        blocks.push(activeTurnBlock);
      }
      activeTurnBlock.tools.push(ev);
    } else if (ev.type === 'checkpoint') {
      if (activeTurnBlock) {
        activeTurnBlock.checkpoints.push(ev);
      } else {
        blocks.push({ kind: 'checkpoint', id: ev.id, event: ev });
      }
    }
  }
  return blocks;
}

export default function AgentWorkspace({
  standalone = false,
  projects: propProjects = null,
  flows: propFlows = null,
  selectedProjectId: propProjectId = '',
  onSelectProject: propOnSelectProject = null,
  activeFlowId: propActiveFlowId = '',
  initialSessionId = '',
  config: propConfig = null,
  onConfigSaved: propOnConfigSaved = null,
  collectionsVersion = 0,
  onFlowUpdated = null,
  onLibraryRefresh = null,
  onOpenFlow = null,
  onOpenExternalDrawer = null,
  onOpenSettings = null,
  toast: propToast = null,
}) {
  // Standalone bootstrap state (used when opened in dedicated Electron window /?view=agent)
  const urlParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const [ownProjects, setOwnProjects] = useState([]);
  const [ownFlows, setOwnFlows] = useState([]);
  const [ownConfig, setOwnConfig] = useState(null);
  const [ownProjectId, setOwnProjectId] = useState(() => urlParams.get('project') || 'global');
  const [ownToasts, setOwnToasts] = useState([]);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);

  const toast = useCallback((message, type = 'info') => {
    if (propToast) { propToast(message, type); return; }
    const id = uid('t');
    setOwnToasts((prev) => [...prev.slice(-2), { id, message, type }]);
    setTimeout(() => setOwnToasts((prev) => prev.filter((x) => x.id !== id)), 3200);
  }, [propToast]);

  const projects = propProjects || ownProjects;
  const flows = propFlows || ownFlows;
  const config = propConfig || ownConfig;
  const selectedProjectId = propProjectId || ownProjectId;

  const setProjectId = useCallback((pid) => {
    if (propOnSelectProject) propOnSelectProject(pid);
    else setOwnProjectId(pid);
  }, [propOnSelectProject]);

  const handleConfigSaved = useCallback((savedCfg) => {
    const nextCfg = savedCfg?.config || savedCfg;
    if (!nextCfg || typeof nextCfg !== 'object') return;
    setOwnConfig(nextCfg);
    propOnConfigSaved?.(nextCfg);
  }, [propOnConfigSaved]);

  // Left-rail view switch: 'chat' | 'providers' | 'policy'
  const [navView, setNavView] = useState(() => urlParams.get('tab') || 'chat');

  // Sessions state
  const [sessions, setSessions] = useState([]);
  const [selectedSessionId, setSelectedSessionId] = useState(() => initialSessionId || urlParams.get('session') || '');
  const [sessionMeta, setSessionMeta] = useState(null);
  const [events, setEvents] = useState([]);
  const [sessionSearch, setSessionSearch] = useState('');
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [renamingId, setRenamingId] = useState('');
  const [renameDraft, setRenameDraft] = useState('');

  // Composer & model selection state
  const [input, setInput] = useState('');
  const [mode, setMode] = useState('act');
  const [approvalPolicy, setApprovalPolicy] = useState('auto_read_confirm_exec');
  const [selectedProviderId, setSelectedProviderId] = useState('');
  const [selectedModelId, setSelectedModelId] = useState('');
  const [selectedEffort, setSelectedEffort] = useState('');
  const [focusFlowId, setFocusFlowId] = useState(() => propActiveFlowId || urlParams.get('flow') || '');
  const [attachShot, setAttachShot] = useState(false);
  const [collections, setCollections] = useState([]);
  const [collectionId, setCollectionId] = useState('');

  // Floating popovers inside Composer / Header (zero ugly native <select> soup!)
  const [openPopover, setOpenPopover] = useState(''); // '' | 'model' | 'context' | 'policy' | 'collection'
  const [modelPickerSearch, setModelPickerSearch] = useState('');

  // Policy pane draft
  const [policyDraft, setPolicyDraft] = useState(null);
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Live streaming state
  const [streaming, setStreaming] = useState(false);
  const [liveThinking, setLiveThinking] = useState('');
  const [liveText, setLiveText] = useState('');
  const [liveTools, setLiveTools] = useState([]);
  const [liveError, setLiveError] = useState('');
  const [contextStats, setContextStats] = useState(null);
  const [activeToolGroups, setActiveToolGroups] = useState([]);
  const [pendingApproval, setPendingApproval] = useState(null);
  const [pendingQuestion, setPendingQuestion] = useState(null);
  const [questionDraft, setQuestionDraft] = useState('');
  const [compacting, setCompacting] = useState(false);
  const [acting, setActing] = useState(false);

  // Fold states & lightbox
  const [expandedThinking, setExpandedThinking] = useState({});
  const [expandedToolBlocks, setExpandedToolBlocks] = useState({});
  const [expandedDiffs, setExpandedDiffs] = useState({});
  const [lightboxUrl, setLightboxUrl] = useState('');

  const abortRef = useRef(null);
  const bottomRef = useRef(null);

  // Bootstrap standalone data + theme
  const refreshStandaloneData = useCallback(async () => {
    try {
      const [libRes, cfgRes, colRes] = await Promise.all([
        api.library(),
        api.config(),
        api.collections().catch(() => ({ collections: [] })),
      ]);
      setOwnProjects(libRes?.projects || []);
      setOwnFlows(libRes?.flows || []);
      setOwnConfig(cfgRes || null);
      setCollections(colRes?.collections || []);
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    if (standalone) {
      const savedTheme = localStorage.getItem('meo_theme_pref') || 'light';
      document.documentElement.setAttribute('data-theme', savedTheme);
      void refreshStandaloneData();
    }
  }, [standalone, refreshStandaloneData]);

  useEffect(() => {
    if (initialSessionId && initialSessionId !== selectedSessionId && !streaming) {
      setSelectedSessionId(initialSessionId);
      setNavView('chat');
    }
  }, [initialSessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!standalone || !window.meoDesktop?.onAgentFocus) return undefined;
    return window.meoDesktop.onAgentFocus((opts) => {
      if (opts?.projectId) setOwnProjectId(opts.projectId);
      if (opts?.flowId) setFocusFlowId(opts.flowId);
      if (opts?.tab) setNavView(opts.tab);
      if (opts?.sessionId) {
        setSelectedSessionId(opts.sessionId);
        setNavView('chat');
      }
      void refreshStandaloneData();
    });
  }, [standalone, refreshStandaloneData]);

  useEffect(() => {
    if (!standalone) {
      api.collections().then((r) => setCollections(r?.collections || [])).catch(() => {});
    }
  }, [standalone, collectionsVersion]);

  useEffect(() => {
    if (config?.assistant) {
      setPolicyDraft({
        default_mode: config.assistant.default_mode || 'act',
        approval_policy: config.assistant.approval_policy || 'auto_read_confirm_exec',
        max_inline_images: config.assistant.max_inline_images ?? 3,
        auto_compact_ratio: config.assistant.auto_compact_ratio ?? 0.75,
        enable_web_fetch: Boolean(config.assistant.enable_web_fetch),
      });
    }
  }, [config]);

  // Build grouped enabled models across all configured providers
  const configuredProviders = useMemo(() => (Array.isArray(config?.providers) ? config.providers : []), [config?.providers]);

  const modelGroups = useMemo(() => {
    const groups = [];
    for (const p of configuredProviders) {
      if (p.enabled === false) continue;
      const ready = Boolean(p.has_key || /127\.0\.0\.1|localhost|0\.0\.0\.0|ollama/i.test(String(p.base_url || '')));
      const allModels = Array.isArray(p.models) && p.models.length > 0
        ? p.models
        : (p.model ? [{ id: p.model, name: p.model, enabled: true, context_window: p.context_window || 128000, supports_vision: p.supports_vision === true, reasoning: false }] : []);
      const enabledModels = allModels.filter((m) => m.enabled !== false);
      const list = enabledModels.length > 0 ? enabledModels : allModels.slice(0, 1);
      if (list.length > 0 || ready) {
        groups.push({ provider: p, ready, models: list });
      }
    }
    return groups;
  }, [configuredProviders]);

  const activeSelection = useMemo(() => {
    for (const g of modelGroups) {
      if (selectedProviderId && g.provider.id !== selectedProviderId) continue;
      const hit = (selectedModelId && g.models.find((m) => m.id === selectedModelId)) || g.models[0];
      if (hit) return { provider: g.provider, model: hit, ready: g.ready };
    }
    const firstReady = modelGroups.find((g) => g.ready && g.models.length > 0) || modelGroups[0];
    if (firstReady && firstReady.models[0]) {
      return { provider: firstReady.provider, model: firstReady.models[0], ready: firstReady.ready };
    }
    return null;
  }, [modelGroups, selectedProviderId, selectedModelId]);

  const hasReadyModel = Boolean(activeSelection?.ready && activeSelection?.model?.id);

  const activeEffortOptions = useMemo(() => {
    const m = activeSelection?.model;
    if (!m) return [];
    if (Array.isArray(m.efforts) && m.efforts.length > 0) return m.efforts;
    if (m.reasoning) return ['low', 'medium', 'high'];
    return [];
  }, [activeSelection?.model]);

  const effectiveEffort = useMemo(() => {
    if (!activeEffortOptions.length) return '';
    if (selectedEffort && activeEffortOptions.includes(selectedEffort)) return selectedEffort;
    const def = activeSelection?.model?.default_effort;
    if (def && activeEffortOptions.includes(def)) return def;
    return activeEffortOptions.includes('high') ? 'high' : activeEffortOptions[0];
  }, [activeEffortOptions, selectedEffort, activeSelection?.model?.default_effort]);

  // Sync default provider/model selection when config loads
  useEffect(() => {
    if (!selectedProviderId && activeSelection?.provider?.id) {
      setSelectedProviderId(activeSelection.provider.id);
      setSelectedModelId(activeSelection.model?.id || '');
      setSelectedEffort(activeSelection.model?.default_effort || '');
    }
  }, [activeSelection, selectedProviderId]);

  const projectFlows = useMemo(() => {
    if (!selectedProjectId || selectedProjectId === 'all') return flows;
    return flows.filter((f) => (f.project || 'global') === selectedProjectId);
  }, [flows, selectedProjectId]);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) || projects[0] || null,
    [projects, selectedProjectId],
  );
  const activeFlow = useMemo(
    () => flows.find((f) => f.id === focusFlowId) || null,
    [flows, focusFlowId],
  );

  // Sessions CRUD
  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const res = await api.agentSessions('', 80);
      setSessions(Array.isArray(res?.sessions) ? res.sessions : []);
    } catch { /* ignore */ }
    finally { setLoadingSessions(false); }
  }, []);

  const loadSessionDetail = useCallback(async (sid) => {
    if (!sid) {
      setSessionMeta(null);
      setEvents([]);
      setActiveToolGroups([]);
      setContextStats(null);
      return;
    }
    try {
      const res = await api.agentSession(sid);
      if (res?.session) {
        setSessionMeta(res.session);
        setEvents(Array.isArray(res.events) ? res.events : []);
        setMode(res.session.mode || 'act');
        setApprovalPolicy(res.session.approval_policy || 'auto_read_confirm_exec');
        if (res.session.provider_id) setSelectedProviderId(res.session.provider_id);
        if (res.session.model_id) setSelectedModelId(res.session.model_id);
        setSelectedEffort(res.session.reasoning_effort || '');
        if (res.session.flow_id !== undefined) setFocusFlowId(res.session.flow_id || '');
        setActiveToolGroups(Array.isArray(res.session.active_tool_groups) ? res.session.active_tool_groups : []);
      }
    } catch (e) {
      toast(`加载会话失败：${e.message || e}`, 'error');
    }
  }, [toast]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    if (selectedSessionId) void loadSessionDetail(selectedSessionId);
  }, [selectedSessionId, loadSessionDetail]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [events.length, liveText, liveThinking, liveTools.length, pendingApproval, pendingQuestion]);

  // Close popovers on Escape
  useEffect(() => {
    if (!openPopover) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setOpenPopover(''); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [openPopover]);

  const filteredSessions = useMemo(() => {
    const q = sessionSearch.trim().toLowerCase();
    return sessions.filter((s) => !q || `${s.title || ''} ${s.last_preview || ''} ${s.id}`.toLowerCase().includes(q));
  }, [sessions, sessionSearch]);

  const sessionBuckets = useMemo(() => groupSessionsByDate(filteredSessions), [filteredSessions]);
  const timelineBlocks = useMemo(() => buildTimelineBlocks(events), [events]);

  const handleNewSession = () => {
    if (streaming) return;
    setNavView('chat');
    setSelectedSessionId('');
    setSessionMeta(null);
    setEvents([]);
    setLiveText('');
    setLiveThinking('');
    setLiveTools([]);
    setLiveError('');
    setContextStats(null);
    setActiveToolGroups([]);
    setPendingApproval(null);
    setPendingQuestion(null);
  };

  const handleDeleteSession = async (sid, e) => {
    e?.stopPropagation?.();
    if (!window.confirm('确定删除该会话记录？')) return;
    try {
      await api.deleteAgentSession(sid);
      if (selectedSessionId === sid) handleNewSession();
      await loadSessions();
    } catch (err) { toast(err.message, 'error'); }
  };

  const handleForkSession = async (sid, e) => {
    e?.stopPropagation?.();
    try {
      const res = await api.forkAgentSession(sid, {});
      if (res?.session?.id) {
        await loadSessions();
        setSelectedSessionId(res.session.id);
        setNavView('chat');
        toast('已分叉创建新会话分支', 'success');
      }
    } catch (err) { toast(err.message, 'error'); }
  };

  const commitRename = async (sid) => {
    const next = renameDraft.trim();
    setRenamingId('');
    if (!next) return;
    try {
      await api.updateAgentSession(sid, { title: next });
      await loadSessions();
      if (selectedSessionId === sid) setSessionMeta((m) => (m ? { ...m, title: next } : m));
    } catch { /* ignore */ }
  };

  const handleSelectModel = async (provId, modId) => {
    const grp = modelGroups.find((g) => g.provider.id === provId);
    const mod = grp?.models?.find((m) => m.id === modId);
    const nextEff = mod?.default_effort || '';
    setSelectedProviderId(provId);
    setSelectedModelId(modId);
    setSelectedEffort(nextEff);
    setOpenPopover('');
    setModelPickerSearch('');
    if (selectedSessionId) {
      await api.updateAgentSession(selectedSessionId, { provider_id: provId, model_id: modId, reasoning_effort: nextEff }).catch(() => {});
    }
  };

  const handleSelectEffort = async (lv) => {
    setSelectedEffort(lv);
    setOpenPopover('');
    if (selectedSessionId) {
      await api.updateAgentSession(selectedSessionId, { reasoning_effort: lv }).catch(() => {});
    }
  };

  const handleUpdateMode = async (nextMode) => {
    setMode(nextMode);
    if (selectedSessionId) await api.updateAgentSession(selectedSessionId, { mode: nextMode }).catch(() => {});
  };

  const handleUpdatePolicy = async (nextPolicy) => {
    setApprovalPolicy(nextPolicy);
    setOpenPopover('');
    if (selectedSessionId) await api.updateAgentSession(selectedSessionId, { approval_policy: nextPolicy }).catch(() => {});
  };

  const handleCompactNow = async () => {
    if (!selectedSessionId || compacting || streaming) return;
    setCompacting(true);
    try {
      const res = await api.compactAgentSession(selectedSessionId);
      if (res?.ok) {
        toast(`上下文已折叠压缩（${formatTokens(res.est_tokens_before)} → ${formatTokens(res.est_tokens_after)}）`, 'success');
        await loadSessionDetail(selectedSessionId);
        await loadSessions();
      }
    } catch (e) { toast(e.message || '压缩失败', 'warn'); }
    finally { setCompacting(false); }
  };

  const handleRollbackCheckpoint = async (checkpointId) => {
    if (!selectedSessionId || !checkpointId || acting || streaming) return;
    if (!window.confirm('确定将本轮及之后改动的任务流恢复到修改前快照？（对话记录保留）')) return;
    setActing(true);
    try {
      const res = await api.rollbackAgentSession(selectedSessionId, { checkpoint_id: checkpointId });
      const count = res?.restored_flows?.length || 0;
      toast(count > 0 ? `已一键回滚 ${count} 个任务流` : '无需要恢复的历史快照', count > 0 ? 'success' : 'info');
      onLibraryRefresh?.();
      for (const rf of res?.restored_flows || []) onFlowUpdated?.(rf.flow_id);
      await loadSessionDetail(selectedSessionId);
    } catch (e) { toast(`回滚失败：${e.message || e}`, 'error'); }
    finally { setActing(false); }
  };

  const handleRespondApproval = async (decision) => {
    if (!pendingApproval) return;
    const sid = pendingApproval.session_id || selectedSessionId;
    const iid = pendingApproval.interaction_id;
    setPendingApproval(null);
    try {
      await api.respondAgentSession(sid, { interaction_id: iid, decision });
    } catch (e) { toast(`响应审批失败：${e.message || e}`, 'error'); }
  };

  const handleRespondQuestion = async (answerText) => {
    if (!pendingQuestion) return;
    const ans = String(answerText || questionDraft || '').trim();
    if (!ans) return;
    const sid = pendingQuestion.session_id || selectedSessionId;
    const iid = pendingQuestion.interaction_id;
    setPendingQuestion(null);
    setQuestionDraft('');
    try {
      await api.respondAgentSession(sid, { interaction_id: iid, answer: ans });
    } catch (e) { toast(`发送回复失败：${e.message || e}`, 'error'); }
  };

  const handleStop = async () => {
    abortRef.current?.abort();
    if (selectedSessionId) void api.cancelAgentSession(selectedSessionId).catch(() => {});
    setPendingApproval(null);
    setPendingQuestion(null);
  };

  const handleOpenFlowLink = (fid) => {
    if (!fid) return;
    if (onOpenFlow) { onOpenFlow(fid); return; }
    if (window.meoDesktop?.openFlowInMain) void window.meoDesktop.openFlowInMain(fid);
  };

  const handleTogglePin = async () => {
    if (!window.meoDesktop?.setAgentAlwaysOnTop) return;
    const next = !alwaysOnTop;
    const res = await window.meoDesktop.setAgentAlwaysOnTop(next).catch(() => null);
    if (res?.ok) setAlwaysOnTop(Boolean(res.alwaysOnTop));
  };

  const handleSavePolicyDefaults = async () => {
    if (!policyDraft) return;
    setSavingPolicy(true);
    try {
      const res = await api.saveConfig({ assistant: policyDraft });
      handleConfigSaved(res?.config || res);
      toast('内置 Agent 默认策略已保存', 'success');
    } catch (e) { toast(`保存失败：${e.message || e}`, 'error'); }
    finally { setSavingPolicy(false); }
  };

  const handleHandoffToExternal = async () => {
    if (!selectedSessionId || acting || streaming) return;
    setActing(true);
    try {
      const res = await api.handoffAgentSession(selectedSessionId, {
        reason: '用户从内置 Agent 工作台一键转交给外置 IDE Agent 接管深修',
        include_screenshot: true,
      });
      toast(res?.dispatch_message || `已打包转交任务 ${res?.task_id || ''} 至外置 Agent 协作队列`, 'success');
    } catch (e) {
      toast(`转交失败：${e.message || e}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const sendPrompt = async (overrideText = null, extraOpts = {}) => {
    const text = String(overrideText ?? input).trim();
    if (!text || streaming) return;
    if (!hasReadyModel) {
      toast('请先在「模型与供应商」配置 API Key 并启用至少一个模型', 'warn');
      setNavView('providers');
      return;
    }

    setNavView('chat');
    setInput('');
    setStreaming(true);
    setLiveThinking('');
    setLiveText('');
    setLiveTools([]);
    setLiveError('');
    setPendingApproval(null);
    setPendingQuestion(null);

    const controller = new AbortController();
    abortRef.current = controller;
    let activeSid = extraOpts.sessionId || selectedSessionId;

    try {
      await streamAssistant({
        session_id: activeSid || '',
        message: text,
        project_id: selectedProjectId || 'global',
        flow_id: focusFlowId || '',
        mode,
        approval_policy: approvalPolicy,
        provider_id: activeSelection?.provider?.id || '',
        model_id: activeSelection?.model?.id || '',
        reasoning_effort: effectiveEffort || '',
        attach_screenshot: attachShot,
        ...(extraOpts.captureName ? { capture_name: extraOpts.captureName, capture_caption: '审查接管现场截图' } : {}),
        collection_id: collectionId || '',
      }, (ev) => {
        if (!ev || !ev.type) return;
        if (ev.type === 'start') {
          if (ev.session_id) {
            activeSid = ev.session_id;
            setSelectedSessionId(ev.session_id);
          }
          if (ev.mode && ['plan', 'act', 'goal'].includes(ev.mode)) setMode(ev.mode);
          if (ev.user_event) setEvents((prev) => [...prev, ev.user_event]);
          if (Array.isArray(ev.active_tool_groups)) setActiveToolGroups(ev.active_tool_groups);
        } else if (ev.type === 'context_stats') {
          setContextStats(ev);
          if (Array.isArray(ev.active_tool_groups)) setActiveToolGroups(ev.active_tool_groups);
        } else if (ev.type === 'compacting') {
          setCompacting(true);
        } else if (ev.type === 'compacted') {
          setCompacting(false);
          toast(`上下文已自动折叠压缩（${formatTokens(ev.est_tokens_before)} → ${formatTokens(ev.est_tokens_after)}）`, 'info');
        } else if (ev.type === 'thinking_delta') {
          setLiveThinking((prev) => prev + (ev.text || ''));
        } else if (ev.type === 'text_delta') {
          setLiveText((prev) => prev + (ev.text || ''));
        } else if (ev.type === 'approval_request') {
          setPendingApproval(ev);
        } else if (ev.type === 'question_request') {
          setPendingQuestion(ev);
        } else if (ev.type === 'tool_start') {
          setLiveTools((prev) => [...prev, {
            id: ev.tool_call_id || uid('lt'),
            name: ev.name,
            args: ev.args,
            status: 'running',
            images: [],
            diff: null,
          }]);
        } else if (ev.type === 'tool_result') {
          if (Array.isArray(ev.active_tool_groups)) setActiveToolGroups(ev.active_tool_groups);
          setLiveTools((prev) => {
            const next = [...prev];
            const idx = next.findIndex((t) => (ev.tool_call_id && t.id === ev.tool_call_id) || (t.name === ev.name && t.status === 'running'));
            const updated = {
              id: ev.tool_call_id || uid('lt'),
              name: ev.name,
              args: idx >= 0 ? next[idx].args : {},
              status: ev.ok ? 'ok' : 'fail',
              error: ev.error || '',
              duration_ms: ev.duration_ms || 0,
              preview: ev.preview || '',
              images: ev.images || [],
              diff: ev.diff || null,
              flow_id: ev.flow_id || '',
            };
            if (idx >= 0) next[idx] = updated;
            else next.push(updated);
            return next;
          });
        } else if (ev.type === 'flow_updated' && ev.flow_id) {
          onFlowUpdated?.(ev.flow_id);
          onLibraryRefresh?.();
          if (standalone) void refreshStandaloneData();
        } else if (ev.type === 'error') {
          setLiveError(ev.message || '执行出错');
        } else if (ev.type === 'aborted') {
          setLiveError(ev.message || '已停止');
        }
      }, controller.signal);
    } catch (e) {
      if (e.name !== 'AbortError') setLiveError(e.message || String(e));
    } finally {
      setStreaming(false);
      setCompacting(false);
      setPendingApproval(null);
      setPendingQuestion(null);
      setLiveText('');
      setLiveThinking('');
      setLiveTools([]);
      abortRef.current = null;
      if (activeSid) {
        await loadSessionDetail(activeSid);
        await loadSessions();
      }
    }
  };

  // Auto-launch pending Review Takeover prompt when opened from AI Review center
  useEffect(() => {
    if (!selectedSessionId || !hasReadyModel || streaming) return;
    const storageKey = `meo_agent_takeover_${selectedSessionId}`;
    let payload = null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        payload = JSON.parse(raw);
        localStorage.removeItem(storageKey);
      }
    } catch { payload = null; }
    if (payload?.prompt) {
      void sendPrompt(payload.prompt, {
        sessionId: selectedSessionId,
        captureName: payload.capture_name || '',
      });
    }
  }, [selectedSessionId, hasReadyModel]); // eslint-disable-line react-hooks/exhaustive-deps

  const ctxRatioPct = contextStats?.context_window > 0
    ? Math.min(100, Math.round((contextStats.est_tokens / contextStats.context_window) * 100))
    : 0;
  const totalEnabledModels = useMemo(
    () => modelGroups.reduce((sum, g) => sum + g.models.length, 0),
    [modelGroups],
  );

  return (
    <div className={`ag-studio ${standalone ? 'standalone' : ''}`}>
      {/* Left Navigation & Time-Grouped Session Sidebar */}
      <aside className="ag-rail">
        <div className="ag-rail-brand">
          <div className="row gap-8">
            <div className="ag-brand-mark"><Bot size={16} /></div>
            <div>
              <div className="ag-brand-title">妙妙 Agent</div>
              <div className="ag-brand-sub">{standalone ? '独立工作台' : '内置直连'}</div>
            </div>
          </div>
          {standalone && window.meoDesktop?.setAgentAlwaysOnTop && (
            <button
              type="button"
              className={`icon-btn tiny ${alwaysOnTop ? 'active' : ''}`}
              onClick={handleTogglePin}
              title={alwaysOnTop ? '取消窗口置顶' : '窗口置顶'}
            >
              {alwaysOnTop ? <PinOff size={13} /> : <Pin size={13} />}
            </button>
          )}
        </div>

        <button type="button" className="ag-new-chat-btn" disabled={streaming} onClick={handleNewSession}>
          <Plus size={14} /> 新建对话任务
        </button>

        <div className="ag-rail-search">
          <Search size={12} className="muted-icon" />
          <input
            value={sessionSearch}
            onChange={(e) => setSessionSearch(e.target.value)}
            placeholder="搜索历史会话…"
          />
        </div>

        <div className="ag-rail-sessions">
          {loadingSessions && sessions.length === 0 ? (
            <div className="ag-rail-empty"><Loader2 size={14} className="spin" /></div>
          ) : sessionBuckets.length === 0 ? (
            <div className="ag-rail-empty">暂无历史对话</div>
          ) : (
            sessionBuckets.map((bucket) => (
              <div key={bucket.key} className="ag-bucket">
                <div className="ag-bucket-label">{bucket.label}</div>
                {bucket.items.map((s) => (
                  <div
                    key={s.id}
                    className={`ag-sess-row ${navView === 'chat' && selectedSessionId === s.id ? 'active' : ''}`}
                    onClick={() => {
                      if (streaming) return;
                      setNavView('chat');
                      setSelectedSessionId(s.id);
                    }}
                  >
                    {renamingId === s.id ? (
                      <input
                        className="ag-rename-input"
                        value={renameDraft}
                        autoFocus
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={() => commitRename(s.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void commitRename(s.id);
                          if (e.key === 'Escape') setRenamingId('');
                        }}
                      />
                    ) : (
                      <>
                        <span className="ag-sess-title" title={s.title}>
                          {s.mode === 'goal' && <span className="ag-sess-goal-badge" title="Goal 持久自主模式">Goal</span>}
                          {s.title || '新对话'}
                        </span>
                        <div className="ag-sess-actions">
                          <button
                            type="button"
                            className="icon-btn micro"
                            title="重命名"
                            onClick={(e) => { e.stopPropagation(); setRenamingId(s.id); setRenameDraft(s.title || ''); }}
                          >
                            <Pencil size={10} />
                          </button>
                          <button type="button" className="icon-btn micro" title="分叉会话" onClick={(e) => handleForkSession(s.id, e)}>
                            <GitFork size={10} />
                          </button>
                          <button type="button" className="icon-btn micro danger" title="删除" onClick={(e) => handleDeleteSession(s.id, e)}>
                            <Trash2 size={10} />
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>

        {/* Bottom Rail Navigation */}
        <div className="ag-rail-footer">
          <button
            type="button"
            className={`ag-rail-nav ${navView === 'providers' ? 'active' : ''}`}
            onClick={() => setNavView('providers')}
          >
            <Cpu size={14} />
            <span className="ag-rail-nav-label">模型与供应商</span>
            <span className="ag-nav-pill">{totalEnabledModels}</span>
          </button>
          <button
            type="button"
            className={`ag-rail-nav ${navView === 'policy' ? 'active' : ''}`}
            onClick={() => setNavView('policy')}
          >
            <SlidersHorizontal size={14} />
            <span className="ag-rail-nav-label">Agent 策略与权限</span>
          </button>
          {!standalone && onOpenExternalDrawer && (
            <button type="button" className="ag-rail-nav" onClick={() => onOpenExternalDrawer()}>
              <Radio size={14} />
              <span className="ag-rail-nav-label">切换外置 Agent (MCP)</span>
            </button>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <main className="ag-stage">
        {navView === 'providers' ? (
          <div className="ag-subpage">
            <div className="ag-subpage-head">
              <div>
                <h2>模型与供应商管理</h2>
                <div className="muted-sm">内置最新主流模型供应商目录（47 家预设 · 1095 项模型规格），1 个 API Key 管理旗下全部模型</div>
              </div>
              <button type="button" className="btn small" onClick={() => setNavView('chat')}>
                返回对话
              </button>
            </div>
            <div className="ag-subpage-body">
              <ProvidersManager config={config} onConfigSaved={handleConfigSaved} toast={toast} />
            </div>
          </div>
        ) : navView === 'policy' ? (
          <div className="ag-subpage">
            <div className="ag-subpage-head">
              <div>
                <h2>Agent 默认策略与上下文护栏</h2>
                <div className="muted-sm">控制默认启动模式、工具审批门禁、视觉原图保留上限与自动折叠压缩阈值</div>
              </div>
              <div className="row gap-6">
                <button type="button" className="btn small" onClick={() => setNavView('chat')}>返回对话</button>
                <button type="button" className="btn small primary" disabled={savingPolicy} onClick={handleSavePolicyDefaults}>
                  {savingPolicy ? <Loader2 size={12} className="spin" /> : <Check size={12} />} 保存策略
                </button>
              </div>
            </div>
            {policyDraft && (
              <div className="ag-policy-card">
                <div className="grid-2 gap-12">
                  <div className="field">
                    <label>新对话默认模式</label>
                    <select className="input" value={policyDraft.default_mode} onChange={(e) => setPolicyDraft((d) => ({ ...d, default_mode: e.target.value }))}>
                      <option value="act">Act 执行模式（250 步极端保险丝 + 死循环语义熔断）</option>
                      <option value="goal">Goal 持久自主模式（无轮次上限，持续推进直至达标）</option>
                      <option value="plan">Plan 规划模式（仅只读调研出方案，确认后再动手）</option>
                    </select>
                  </div>
                  <div className="field">
                    <label>默认工具审批策略</label>
                    <select className="input" value={policyDraft.approval_policy} onChange={(e) => setPolicyDraft((d) => ({ ...d, approval_policy: e.target.value }))}>
                      {Object.entries(POLICY_META).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
                    </select>
                  </div>
                  <div className="field">
                    <label>自主循环与熔断护栏</label>
                    <div className="ag-guardrail-note">
                      常规 <strong>Act / Plan</strong> 内置 <strong>250 步</strong>极端兜底保险丝 + 死循环语义熔断；切换到 <strong>Goal 模式</strong> 或在对话中输入 <code>/goal</code> 将解除轮次上限，持续自主闭环直至目标验收达成（随时可点停止或按 <code>F10</code> 急停）。
                    </div>
                  </div>
                  <div className="field">
                    <label>上下文最多保留在线原图张数 (1–8)</label>
                    <input type="number" className="input" min="1" max="8" value={policyDraft.max_inline_images} onChange={(e) => setPolicyDraft((d) => ({ ...d, max_inline_images: Number(e.target.value) || 3 }))} />
                    <span className="field-help">超出张数的早期截图会自动折叠为文本指针，防止多轮盯屏 Token 爆炸。</span>
                  </div>
                  <div className="field">
                    <label>自动折叠压缩触发比例 (0.40–0.92)</label>
                    <input type="number" className="input" step="0.05" min="0.4" max="0.92" value={policyDraft.auto_compact_ratio} onChange={(e) => setPolicyDraft((d) => ({ ...d, auto_compact_ratio: Number(e.target.value) || 0.75 }))} />
                    <span className="field-help">推理深度与采样由各模型专属「推理强度档位」接管，无需手动调节传统 Temperature。</span>
                  </div>
                  <div className="field">
                    <label>只读网页抓取（可选扩展）</label>
                    <label className="switch-inline" style={{ marginTop: 6 }}>
                      <input
                        type="checkbox"
                        checked={Boolean(policyDraft.enable_web_fetch)}
                        onChange={(e) => setPolicyDraft((d) => ({ ...d, enable_web_fetch: e.target.checked }))}
                      />
                      <span>允许 Agent 调用 <code>web_fetch</code> 查阅公开网页与文档</span>
                    </label>
                    <span className="field-help">默认关闭；开启后仅允许只读抓取公开 http/https 文本，严格拦截本机与内网地址。</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : (
          /* Minimalist Modern Chat View */
          <div className="ag-chat-shell">
            {/* Clean 1-line minimal header */}
            <header className="ag-chat-header">
              <div className="row gap-8 min-w-0">
                <strong className="ag-chat-title">{sessionMeta?.title || '新建对话'}</strong>
                <div className="ag-pop-anchor">
                  <button
                    type="button"
                    className="ag-ctx-chip"
                    onClick={() => setOpenPopover(openPopover === 'context' ? '' : 'context')}
                    title="切换当前工作项目与焦点任务流"
                  >
                    <FolderOpen size={12} />
                    <span>{activeProject?.name || 'global'}</span>
                    {activeFlow && <span className="ag-ctx-sep">/ {activeFlow.name}</span>}
                    <ChevronDown size={11} />
                  </button>
                  {openPopover === 'context' && (
                    <div className="ag-popover left">
                      <div className="ag-pop-title">工作上下文范围</div>
                      <div className="field mb-8">
                        <label>目标项目（共享知识库与界面路由图）</label>
                        <select className="input" value={selectedProjectId || 'global'} onChange={(e) => { setProjectId(e.target.value); setFocusFlowId(''); }}>
                          {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                        </select>
                      </div>
                      <div className="field">
                        <label>焦点任务流（可选）</label>
                        <select className="input" value={focusFlowId} onChange={(e) => { setFocusFlowId(e.target.value); setOpenPopover(''); }}>
                          <option value="">自动（全项目范围）</option>
                          {projectFlows.map((f) => <option key={f.id} value={f.id}>{f.name} {f.mode === 'script' ? '[脚本]' : '[蓝图]'}</option>)}
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className="row gap-6">
                {sessionMeta?.usage_totals?.total_tokens > 0 && !contextStats && (
                  <span
                    className="ag-metric-pill"
                    title={`本会话累计：输入 ${formatTokens(sessionMeta.usage_totals.input_tokens)} · 缓存命中 ${formatTokens(sessionMeta.usage_totals.cached_tokens)} · 输出 ${formatTokens(sessionMeta.usage_totals.output_tokens)}`}
                  >
                    累计 {formatTokens(sessionMeta.usage_totals.total_tokens)}
                    {sessionMeta.usage_totals.input_tokens > 0 && sessionMeta.usage_totals.cached_tokens > 0
                      ? ` · 缓存 ${Math.round((sessionMeta.usage_totals.cached_tokens / sessionMeta.usage_totals.input_tokens) * 100)}%`
                      : ''}
                  </span>
                )}
                {contextStats && (
                  <span
                    className={`ag-metric-pill ${ctxRatioPct >= 70 ? 'warn' : ''}`}
                    title={`系统 ${formatTokens(contextStats.breakdown?.system)} + 工具 ${formatTokens(contextStats.breakdown?.tools)} (${contextStats.tool_count}个) + 历史 ${formatTokens(contextStats.breakdown?.history)} | 在线截图 ${contextStats.breakdown?.inline_images || 0} 张（已折叠 ${contextStats.evicted_images || 0} 张）`}
                  >
                    {formatTokens(contextStats.est_tokens)} / {formatTokens(contextStats.context_window)} ({ctxRatioPct}%)
                  </span>
                )}
                {selectedSessionId && events.length >= 4 && (
                  <button type="button" className="btn tiny ghost" disabled={compacting || streaming} onClick={handleCompactNow} title="折叠压缩早期上下文">
                    {compacting ? <Loader2 size={11} className="spin" /> : <Minimize2 size={11} />} 压缩
                  </button>
                )}
                {selectedSessionId && events.length > 0 && (
                  <button type="button" className="btn tiny ghost" disabled={acting || streaming} onClick={handleHandoffToExternal} title="将当前会话报错、上下文与截图一键转交给外置 IDE Agent (MCP) 接盘">
                    <Radio size={11} /> 转交外置
                  </button>
                )}
                {!standalone && window.meoDesktop?.openAgentWindow && (
                  <button
                    type="button"
                    className="btn tiny"
                    onClick={() => void window.meoDesktop.openAgentWindow({ projectId: selectedProjectId, flowId: focusFlowId, tab: 'chat' })}
                    title="在独立桌面窗口中打开"
                  >
                    <ExternalLink size={11} /> 独立窗口
                  </button>
                )}
              </div>
            </header>

            {/* Centered Airy Conversation Stream */}
            <div className="ag-chat-scroll" onClick={() => { if (openPopover) setOpenPopover(''); }}>
              <div className="ag-chat-column">
                {!hasReadyModel && timelineBlocks.length === 0 ? (
                  <div className="ag-hero-empty">
                    <div className="ag-hero-badge"><Bot size={28} /></div>
                    <h2>{configuredProviders.length > 0 ? '填入 API Key，即可开始对话建流' : '配置一个模型供应商，即可开始对话建流'}</h2>
                    <p>
                      {configuredProviders.length > 0
                        ? `已添加「${configuredProviders.map((p) => p.name).join('、')}」，填写对应 API Key 并保存后即可立即对话、在线拉取更多模型并控制任务流。`
                        : '已内置最新主流模型供应商目录（47 家预设 · DeepSeek / Gemini / Claude / OpenAI / 阿里云百炼 / 火山方舟 / 智谱 / Kimi / 硅基流动 / 本地 Ollama 等），填入 API Key 后即可一键拉取与勾选旗下全部模型。'}
                    </p>
                    <div className="row gap-8 mt-12" style={{ justifyContent: 'center' }}>
                      <button type="button" className="btn primary" onClick={() => setNavView('providers')}>
                        <Cpu size={14} /> {configuredProviders.length > 0 ? '前往填写 API Key' : '前往配置模型与供应商'}
                      </button>
                      {!standalone && onOpenSettings && (
                        <button type="button" className="btn" onClick={() => onOpenSettings('ai')}>
                          <Settings2 size={14} /> 在全局设置中配置
                        </button>
                      )}
                    </div>
                  </div>
                ) : timelineBlocks.length === 0 && !streaming ? (
                  <div className="ag-hero-ready">
                    <div className="ag-hero-model-chip">
                      <Sparkles size={13} />
                      <span>{activeSelection?.provider?.name}</span>
                      <span>·</span>
                      <strong>{activeSelection?.model?.name || activeSelection?.model?.id}</strong>
                      {activeSelection?.model?.supports_vision && <span className="ag-mini-tag vision">识图</span>}
                      {activeSelection?.model?.reasoning && <span className="ag-mini-tag think">思考</span>}
                    </div>
                    <h2>想自动化什么任务？直接告诉我</h2>
                    <div className="ag-prompt-grid">
                      {STARTER_PROMPTS.map((sp) => (
                        <button key={sp.title} type="button" className="ag-prompt-card" onClick={() => sendPrompt(sp.prompt)}>
                          <strong>{sp.title}</strong>
                          <span>{sp.desc}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  <>
                    {timelineBlocks.map((blk) => {
                      if (blk.kind === 'user') {
                        const ev = blk.event;
                        return (
                          <div key={blk.id} className="ag-turn user">
                            <div className="ag-user-bubble">
                              <div className="ag-user-text">{ev.content}</div>
                              {Array.isArray(ev.images) && ev.images.length > 0 && (
                                <div className="ag-thumb-strip">
                                  {ev.images.map((im, i) => im.url && (
                                    <img key={i} src={api.authUrl(im.url)} alt={im.caption || '附图'} className="ag-thumb" onClick={() => setLightboxUrl(api.authUrl(im.url))} />
                                  ))}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      }
                      if (blk.kind === 'compaction') {
                        const ev = blk.event;
                        return (
                          <div key={blk.id} className="ag-notice info">
                            <Minimize2 size={13} />
                            <div>
                              <strong>上下文已折叠压缩</strong>（{ev.compacted_count || 0} 条早期事件 · {formatTokens(ev.est_tokens_before)} → {formatTokens(ev.est_tokens_after)}）
                              <details className="mt-4">
                                <summary>展开检查点摘要</summary>
                                <pre className="ag-comp-pre">{ev.summary}</pre>
                              </details>
                            </div>
                          </div>
                        );
                      }
                      if (blk.kind === 'rollback') {
                        const ev = blk.event;
                        return (
                          <div key={blk.id} className="ag-notice warn">
                            <RotateCcw size={13} />
                            <span>
                              <strong>已回滚至检查点</strong>：{(ev.restored_flows || []).map((f) => `${f.flow_name || f.flow_id} (${f.restored_snapshot_ts})`).join('、') || '无恢复项'}
                            </span>
                          </div>
                        );
                      }
                      if (blk.kind === 'assistant') {
                        const cp = blk.checkpoints?.[0] || null;
                        const touchedFlowIds = [...new Set(blk.tools.map((t) => t.flow_id).filter(Boolean))];
                        const totalToolMs = blk.tools.reduce((s, t) => s + Number(t.duration_ms || 0), 0);
                        const allToolImgs = blk.tools.flatMap((t) => t.images || []).filter((im) => im?.url);
                        const failedTools = blk.tools.filter((t) => !t.ok).length;
                        const isToolsOpen = expandedToolBlocks[blk.id] ?? (failedTools > 0 || blk.tools.some((t) => t.diff?.changed));
                        return (
                          <div key={blk.id} className="ag-turn assistant">
                            {blk.steps.map((st) => (
                              <React.Fragment key={st.id}>
                                {st.thinking && (
                                  <div className="ag-think-block">
                                    <button
                                      type="button"
                                      className="ag-think-trigger"
                                      onClick={() => setExpandedThinking((p) => ({ ...p, [st.id]: !p[st.id] }))}
                                    >
                                      {expandedThinking[st.id] ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                                      <Brain size={12} /> 思考过程（{st.thinking.length} 字）
                                    </button>
                                    {expandedThinking[st.id] && <pre className="ag-think-body">{st.thinking}</pre>}
                                  </div>
                                )}
                                {st.text && <MarkdownView content={st.text} />}
                              </React.Fragment>
                            ))}

                            {/* Collapsible Agent Actions Block */}
                            {blk.tools.length > 0 && (
                              <div className="ag-actions-block">
                                <button
                                  type="button"
                                  className="ag-actions-summary"
                                  onClick={() => setExpandedToolBlocks((p) => ({ ...p, [blk.id]: !isToolsOpen }))}
                                >
                                  {isToolsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                  <Wrench size={12} />
                                  <span>已执行 {blk.tools.length} 项操作{failedTools > 0 ? `（${failedTools} 项异常）` : ''}</span>
                                  {totalToolMs > 0 && <span className="muted-sm">· {totalToolMs}ms</span>}
                                </button>
                                {!isToolsOpen && allToolImgs.length > 0 && (
                                  <div className="ag-thumb-strip" style={{ padding: '0 10px 8px' }}>
                                    {allToolImgs.slice(0, 4).map((im, i) => (
                                      <img key={i} src={api.authUrl(im.url)} alt={im.caption || '截图'} className="ag-thumb sm" onClick={() => setLightboxUrl(api.authUrl(im.url))} />
                                    ))}
                                  </div>
                                )}
                                {isToolsOpen && (
                                  <div className="ag-actions-list">
                                    {blk.tools.map((tr) => {
                                      const diffOpen = Boolean(expandedDiffs[tr.id]);
                                      return (
                                        <div key={tr.id} className={`ag-action-row ${tr.ok ? 'ok' : 'fail'}`}>
                                          <div className="ag-action-head">
                                            <span className="row gap-6 min-w-0">
                                              {tr.ok ? <Check size={12} className="text-success" /> : <X size={12} className="text-danger" />}
                                              <code>{tr.name}</code>
                                              <span className="ag-action-args">{summarizeArgs(tr.args)}</span>
                                            </span>
                                            <span className="row gap-6 muted-sm">
                                              {tr.diff?.changed && (
                                                <button type="button" className="btn tiny ghost" onClick={() => setExpandedDiffs((p) => ({ ...p, [tr.id]: !p[tr.id] }))}>
                                                  <FileCode2 size={11} /> +{tr.diff.added}/-{tr.diff.removed}
                                                </button>
                                              )}
                                              {tr.duration_ms > 0 && <span>{tr.duration_ms}ms</span>}
                                            </span>
                                          </div>
                                          {tr.error && <div className="ag-action-err">{tr.error}</div>}
                                          {Array.isArray(tr.images) && tr.images.length > 0 && (
                                            <div className="ag-thumb-strip">
                                              {tr.images.map((im, i) => im.url && (
                                                <img key={i} src={api.authUrl(im.url)} alt={im.caption || tr.name} className="ag-thumb" onClick={() => setLightboxUrl(api.authUrl(im.url))} />
                                              ))}
                                            </div>
                                          )}
                                          {diffOpen && tr.diff?.lines && (
                                            <pre className="ag-diff-pre">
                                              {tr.diff.lines.map((ln, idx) => (
                                                <div key={idx} className={`rv-diff-ln ${ln.type}`}>
                                                  <span className="rv-diff-num">{ln.type === 'sep' ? '' : (ln.lineA ?? '')}</span>
                                                  <span className="rv-diff-num">{ln.type === 'sep' ? '' : (ln.lineB ?? '')}</span>
                                                  <span className="rv-diff-sign">{ln.type === 'add' ? '+' : (ln.type === 'del' ? '-' : (ln.type === 'sep' ? '…' : ' '))}</span>
                                                  <span className="rv-diff-txt">{ln.text}</span>
                                                </div>
                                              ))}
                                            </pre>
                                          )}
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>
                            )}

                            {(cp || touchedFlowIds.length > 0 || blk.usage?.total_tokens > 0) && (
                              <div className="ag-turn-bar">
                                <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                                  {touchedFlowIds.map((fid) => (
                                    <button key={fid} type="button" className="btn tiny ghost" onClick={() => handleOpenFlowLink(fid)}>
                                      <ExternalLink size={11} /> 打开任务流 {fid}
                                    </button>
                                  ))}
                                  {cp && (
                                    <button type="button" className="btn tiny" disabled={acting || streaming} onClick={() => handleRollbackCheckpoint(cp.checkpoint_id)}>
                                      <RotateCcw size={11} /> 回滚本轮修改
                                    </button>
                                  )}
                                </div>
                                {blk.usage?.total_tokens > 0 && (
                                  <span
                                    className="ag-turn-usage"
                                    title={`本轮 ${blk.usage.rounds || 1} 次请求 · 总计 ${blk.usage.total_tokens.toLocaleString()} tokens`}
                                  >
                                    <span>输入 {formatTokens(blk.usage.input_tokens)}</span>
                                    {blk.usage.cached_tokens > 0 && blk.usage.input_tokens > 0 && (
                                      <span className="hit">
                                        · 缓存命中 {Math.min(100, Math.round((blk.usage.cached_tokens / blk.usage.input_tokens) * 100))}%
                                      </span>
                                    )}
                                    <span>· 输出 {formatTokens(blk.usage.output_tokens)}</span>
                                    {blk.usage.reasoning_tokens > 0 && (
                                      <span>（含思考 {formatTokens(blk.usage.reasoning_tokens)}）</span>
                                    )}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      }
                      return null;
                    })}

                    {/* Live Streaming Turn */}
                    {streaming && (
                      <div className="ag-turn assistant live">
                        {liveThinking && (
                          <div className="ag-think-block">
                            <div className="ag-think-trigger"><Brain size={12} /> 正在深度思考…</div>
                            <pre className="ag-think-body">{liveThinking}</pre>
                          </div>
                        )}
                        {liveText && <MarkdownView content={liveText} />}
                        {liveTools.length > 0 && (
                          <div className="ag-actions-block">
                            <div className="ag-actions-list">
                              {liveTools.map((lt) => (
                                <div key={lt.id} className={`ag-action-row ${lt.status}`}>
                                  <div className="ag-action-head">
                                    <span className="row gap-6 min-w-0">
                                      {lt.status === 'running' ? <Loader2 size={12} className="spin" /> : (lt.status === 'ok' ? <Check size={12} className="text-success" /> : <X size={12} className="text-danger" />)}
                                      <code>{lt.name}</code>
                                      <span className="ag-action-args">{summarizeArgs(lt.args)}</span>
                                    </span>
                                    {lt.duration_ms > 0 && <span className="muted-sm">{lt.duration_ms}ms</span>}
                                  </div>
                                  {lt.error && <div className="ag-action-err">{lt.error}</div>}
                                  {Array.isArray(lt.images) && lt.images.length > 0 && (
                                    <div className="ag-thumb-strip">
                                      {lt.images.map((im, i) => im.url && (
                                        <img key={i} src={api.authUrl(im.url)} alt={im.caption || lt.name} className="ag-thumb" onClick={() => setLightboxUrl(api.authUrl(im.url))} />
                                      ))}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {pendingApproval && (
                          <div className="ag-gate warn">
                            <div className="row justify-between gap-8">
                              <strong className="row gap-6"><ShieldAlert size={14} /> 请求执行授权：<code>{pendingApproval.name}</code></strong>
                              <span className={`tag ${(RISK_META[pendingApproval.risk] || {}).cls || ''}`}>{(RISK_META[pendingApproval.risk] || {}).label || pendingApproval.risk}</span>
                            </div>
                            <div className="muted-sm mt-4">{pendingApproval.reason}</div>
                            <pre className="ag-gate-pre">{JSON.stringify(pendingApproval.args || {}, null, 2)}</pre>
                            <div className="row gap-6 mt-8" style={{ flexWrap: 'wrap' }}>
                              <button type="button" className="btn small primary" onClick={() => handleRespondApproval('allow_once')}><Check size={12} /> 允许本次</button>
                              <button type="button" className="btn small" onClick={() => handleRespondApproval('allow_session_tool')}>本会话放行 {pendingApproval.name}</button>
                              {pendingApproval.risk !== 'destructive' && (
                                <button type="button" className="btn small" onClick={() => handleRespondApproval('allow_session_category')}>本会话放行所有{(RISK_META[pendingApproval.risk] || {}).label}</button>
                              )}
                              <button type="button" className="btn small danger" onClick={() => handleRespondApproval('deny')}><X size={12} /> 拒绝</button>
                            </div>
                          </div>
                        )}

                        {pendingQuestion && (
                          <div className="ag-gate info">
                            <strong className="row gap-6"><MessageSquare size={14} /> Agent 请你确认</strong>
                            <div className="mt-6">{pendingQuestion.question}</div>
                            {Array.isArray(pendingQuestion.options) && pendingQuestion.options.length > 0 && (
                              <div className="row gap-6 mt-8" style={{ flexWrap: 'wrap' }}>
                                {pendingQuestion.options.map((opt, idx) => (
                                  <button key={idx} type="button" className="btn small" onClick={() => handleRespondQuestion(opt)}>{opt}</button>
                                ))}
                              </div>
                            )}
                            <div className="row gap-6 mt-8">
                              <input
                                className="input flex-1"
                                value={questionDraft}
                                onChange={(e) => setQuestionDraft(e.target.value)}
                                placeholder="或输入你的说明按 Enter 回复…"
                                onKeyDown={(e) => { if (e.key === 'Enter') void handleRespondQuestion(questionDraft); }}
                              />
                              <button type="button" className="btn small primary" onClick={() => handleRespondQuestion(questionDraft)}>回复</button>
                            </div>
                          </div>
                        )}

                        {!pendingApproval && !pendingQuestion && (
                          <div className={`ag-streaming-hint ${mode === 'goal' ? 'goal' : ''}`}>
                            <Loader2 size={12} className="spin" />{' '}
                            {compacting
                              ? '正在折叠压缩上下文…'
                              : (mode === 'goal'
                                ? `Goal 持久自主推进中（第 ${contextStats?.round || 1} 步 · 无轮次上限，直到目标达成 · F10 可急停）`
                                : `思考与工具执行中…${contextStats?.round ? `（第 ${contextStats.round} 步）` : ''}`)}
                          </div>
                        )}
                      </div>
                    )}

                    {liveError && !streaming && (
                      <div className="ag-notice err"><ShieldAlert size={13} /> <span>{liveError}</span></div>
                    )}
                  </>
                )}
                <div ref={bottomRef} />
              </div>
            </div>

            {/* Floating Rounded Composer Card + Unified Model & Effort Pickers */}
            <div className="ag-composer-wrap">
              <div className={`ag-composer-card ${mode === 'goal' || /^\/goal\b/i.test(input.trim()) ? 'goal-active' : ''}`}>
                {(mode === 'goal' || /^\/goal\b/i.test(input.trim()) || attachShot || collectionId || activeToolGroups.length > 0) && (
                  <div className="ag-composer-chips">
                    {(mode === 'goal' || /^\/goal\b/i.test(input.trim())) && (
                      <span className="ag-goal-chip" title="不设轮次上限，自动拆解排查并严格验证直至目标达成；如需无人值守可将审批切为高效托管">
                        <Target size={11} /> Goal 持久自主 · 无轮次上限
                        {mode === 'goal' && !/^\/goal\b/i.test(input.trim()) && (
                          <button type="button" onClick={() => handleUpdateMode('act')} title="切回普通 Act 模式"><X size={10} /></button>
                        )}
                      </span>
                    )}
                    {attachShot && (
                      <span className="ag-attach-chip">
                        <Camera size={11} /> 发送时附带实时窗口截图
                        <button type="button" onClick={() => setAttachShot(false)}><X size={10} /></button>
                      </span>
                    )}
                    {collectionId && (
                      <span className="ag-attach-chip">
                        <Layers size={11} /> 素材袋：{collections.find((c) => c.id === collectionId)?.name || collectionId}
                        <button type="button" onClick={() => setCollectionId('')}><X size={10} /></button>
                      </span>
                    )}
                    {activeToolGroups.map((g) => (
                      <span key={g} className="ag-group-chip"><Wrench size={10} /> {g}</span>
                    ))}
                  </div>
                )}

                <textarea
                  className="ag-composer-input"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder={mode === 'plan'
                    ? 'Plan 规划模式（只读）：描述目标，让 Agent 先调研知识库并输出清晰方案…'
                    : (mode === 'goal'
                      ? 'Goal 持久自主模式（无轮次上限）：输入最终目标与验收要求，Agent 将持续自主推进直至彻底达成…'
                      : '输入自动化任务，或输入 /goal 启用无上限持久自主模式…（Enter 发送，Shift+Enter 换行）')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void sendPrompt();
                    }
                  }}
                />

                <div className="ag-composer-bar">
                  <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                    {/* Unified Model Picker Popover */}
                    <div className="ag-pop-anchor">
                      <button
                        type="button"
                        className={`ag-pill-btn model ${!hasReadyModel ? 'warn' : ''}`}
                        onClick={() => setOpenPopover(openPopover === 'model' ? '' : 'model')}
                      >
                        <Cpu size={12} />
                        <span className="ag-pill-model-txt">
                          {activeSelection?.model
                            ? `${activeSelection.model.name || activeSelection.model.id}`
                            : '选择模型…'}
                        </span>
                        {activeSelection?.model?.supports_vision && <Eye size={11} className="text-accent" />}
                        <ChevronDown size={11} />
                      </button>

                      {openPopover === 'model' && (
                        <div className="ag-popover up model-picker">
                          <div className="ag-mp-search">
                            <Search size={12} className="muted-icon" />
                            <input
                              value={modelPickerSearch}
                              onChange={(e) => setModelPickerSearch(e.target.value)}
                              placeholder="搜索已启用的模型…"
                              autoFocus
                            />
                          </div>
                          <div className="ag-mp-list">
                            {modelGroups.length === 0 ? (
                              <div className="ag-mp-empty">尚未配置模型供应商</div>
                            ) : (
                              modelGroups.map((g) => {
                                const q = modelPickerSearch.trim().toLowerCase();
                                const items = g.models.filter((m) => !q || `${m.name} ${m.id} ${g.provider.name}`.toLowerCase().includes(q));
                                if (!items.length) return null;
                                return (
                                  <div key={g.provider.id} className="ag-mp-group">
                                    <div className="ag-mp-group-head">
                                      <span>{g.provider.name}</span>
                                      {!g.ready && <span className="ag-mp-warn">未填 Key</span>}
                                    </div>
                                    {items.map((m) => {
                                      const isCur = activeSelection?.provider?.id === g.provider.id && activeSelection?.model?.id === m.id;
                                      return (
                                        <button
                                          key={m.id}
                                          type="button"
                                          className={`ag-mp-item ${isCur ? 'active' : ''}`}
                                          onClick={() => handleSelectModel(g.provider.id, m.id)}
                                        >
                                          <div className="ag-mp-item-main">
                                            <strong>{m.name || m.id}</strong>
                                            {m.name && m.name !== m.id && <span>{m.id}</span>}
                                          </div>
                                          <div className="row gap-4">
                                            {m.supports_vision && <span className="ag-mini-tag vision">识图</span>}
                                            {m.reasoning && <span className="ag-mini-tag think">思考</span>}
                                            <span className="ag-mini-tag">{formatCtx(m.context_window)}</span>
                                            {isCur && <Check size={12} className="text-accent" />}
                                          </div>
                                        </button>
                                      );
                                    })}
                                  </div>
                                );
                              })
                            )}
                          </div>
                          <button
                            type="button"
                            className="ag-mp-footer"
                            onClick={() => { setOpenPopover(''); setNavView('providers'); }}
                          >
                            <Plus size={12} /> 管理模型与供应商（拉取 / 添加 / 配置能力）
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Reasoning Effort Selector Pill (shown for reasoning models) */}
                    {activeEffortOptions.length > 0 && (
                      <div className="ag-pop-anchor">
                        <button
                          type="button"
                          className="ag-pill-btn effort"
                          onClick={() => setOpenPopover(openPopover === 'effort' ? '' : 'effort')}
                          title="切换当前会话的推理思考强度档位"
                        >
                          <Brain size={12} />
                          <span>思考：{EFFORT_LABELS[effectiveEffort] || effectiveEffort}</span>
                          <ChevronDown size={11} />
                        </button>
                        {openPopover === 'effort' && (
                          <div className="ag-popover up">
                            <div className="ag-pop-title">推理思考强度档位</div>
                            {activeEffortOptions.map((lv) => (
                              <button
                                key={lv}
                                type="button"
                                className={`ag-pop-opt ${effectiveEffort === lv ? 'active' : ''}`}
                                onClick={() => handleSelectEffort(lv)}
                              >
                                <span>{EFFORT_LABELS[lv] || lv}</span>
                                {effectiveEffort === lv && <Check size={12} />}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Sleek Plan / Act / Goal Toggle */}
                    <div className="ag-seg-mini">
                      <button type="button" className={mode === 'plan' ? 'active plan' : ''} onClick={() => handleUpdateMode('plan')} title="仅只读调研并出方案">
                        Plan
                      </button>
                      <button type="button" className={mode === 'act' ? 'active act' : ''} onClick={() => handleUpdateMode('act')} title="标准执行模式（内置 250 步极端保险丝 + 死循环熔断）">
                        Act
                      </button>
                      <button type="button" className={mode === 'goal' ? 'active goal' : ''} onClick={() => handleUpdateMode('goal')} title="Goal 持久自主模式（对齐 /goal 指令）：不设轮次上限，持续推进与验收直到目标彻底达成">
                        <Target size={11} /> Goal
                      </button>
                    </div>

                    {/* Approval Policy Popover */}
                    <div className="ag-pop-anchor">
                      <button
                        type="button"
                        className={`ag-pill-btn ${approvalPolicy === 'full_auto' ? 'danger' : ''}`}
                        onClick={() => setOpenPopover(openPopover === 'policy' ? '' : 'policy')}
                        title={(POLICY_META[approvalPolicy] || {}).label}
                      >
                        <ShieldCheck size={12} />
                        <span>{(POLICY_META[approvalPolicy] || {}).short || '审批'}</span>
                      </button>
                      {openPopover === 'policy' && (
                        <div className="ag-popover up">
                          <div className="ag-pop-title">工具执行审批策略</div>
                          {Object.entries(POLICY_META).map(([k, v]) => (
                            <button key={k} type="button" className={`ag-pop-opt ${approvalPolicy === k ? 'active' : ''}`} onClick={() => handleUpdatePolicy(k)}>
                              <span>{v.label}</span>
                              {approvalPolicy === k && <Check size={12} />}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Attach Screenshot */}
                    <button
                      type="button"
                      className={`ag-icon-pill ${attachShot ? 'active' : ''}`}
                      onClick={() => setAttachShot((v) => !v)}
                      title="发送时自动截取目标窗口画面给 Agent"
                    >
                      <Camera size={13} />
                    </button>

                    {/* Attach Collection Bag */}
                    {collections.length > 0 && (
                      <div className="ag-pop-anchor">
                        <button
                          type="button"
                          className={`ag-icon-pill ${collectionId ? 'active' : ''}`}
                          onClick={() => setOpenPopover(openPopover === 'collection' ? '' : 'collection')}
                          title="附带素材收集袋"
                        >
                          <Layers size={13} />
                        </button>
                        {openPopover === 'collection' && (
                          <div className="ag-popover up">
                            <div className="ag-pop-title">附带素材收集袋</div>
                            <button type="button" className={`ag-pop-opt ${!collectionId ? 'active' : ''}`} onClick={() => { setCollectionId(''); setOpenPopover(''); }}>
                              <span>不附带</span>
                            </button>
                            {collections.map((c) => (
                              <button key={c.id} type="button" className={`ag-pop-opt ${collectionId === c.id ? 'active' : ''}`} onClick={() => { setCollectionId(c.id); setOpenPopover(''); }}>
                                <span>{c.name} ({c.item_count} 图)</span>
                                {collectionId === c.id && <Check size={12} />}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {streaming ? (
                    <button type="button" className="ag-send-circle stop" onClick={handleStop} title="停止生成">
                      <Square size={12} />
                    </button>
                  ) : (
                    <button type="button" className="ag-send-circle" disabled={!input.trim()} onClick={() => sendPrompt()} title="发送 (Enter)">
                      <ArrowUp size={15} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {lightboxUrl && (
        <div className="modal-backdrop" onClick={() => setLightboxUrl('')}>
          <div className="rv-lightbox" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="icon-btn rv-lightbox-close" onClick={() => setLightboxUrl('')}><X size={18} /></button>
            <img src={lightboxUrl} alt="截图预览" />
          </div>
        </div>
      )}

      {standalone && ownToasts.length > 0 && (
        <div className="toast-stack">
          {ownToasts.map((t) => <div key={t.id} className={`toast ${t.type}`}>{t.message}</div>)}
        </div>
      )}
    </div>
  );
}
