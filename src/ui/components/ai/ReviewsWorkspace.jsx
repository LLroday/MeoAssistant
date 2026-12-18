import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ShieldAlert, RefreshCw, Check, X, Loader2, Play, Wrench, Send, Copy, Radio,
  Eye, Square, Trash2, CheckCircle2, AlertTriangle, Zap, Target, ChevronDown, ChevronRight,
  Save, BookOpen, RotateCcw, Network, FileCode2, Search, Sparkles, ExternalLink, Clock, Ban, Bot,
} from 'lucide-react';
import { api } from '../../api.js';
import { describeOp, formatAgo } from '../../helpers.js';

const DEBUG_STATUS_META = {
  active: { label: '盯屏自愈中', cls: 'warn' },
  verified: { label: '已验收通过', cls: 'ok' },
  partial: { label: '部分修复', cls: 'warn' },
  stopped: { label: '已停止', cls: '' },
  failed: { label: '失败', cls: 'err' },
};

const REVIEW_STATUS_META = {
  awaiting_agent: { label: '等待 Agent', cls: 'warn' },
  running: { label: '审查中', cls: 'warn' },
  done: { label: '已完成', cls: 'ok' },
  cancelled: { label: '已取消', cls: '' },
  error: { label: '失败', cls: 'err' },
};

const REVIEW_MODE_META = {
  full: { label: '全面验收', desc: '需求策略对齐 + 实机跑通 + 性能提速 + 健壮性（推荐）' },
  unblock: { label: '极速修通', desc: '最小改动修通卡点与报错，严守红线，不做多余重构' },
  speed: { label: '性能提速', desc: '基于实机耗时画像消除慢节点/延时/慢 OCR，做前后提速对比' },
};

const DIM_LABELS = {
  intent_alignment: '需求对齐',
  live_correctness: '实机跑通',
  performance: '性能速度',
  robustness: '健壮性',
};

const PRIORITY_CHOICES = [
  { id: 'accuracy', label: '准确无误' },
  { id: 'speed', label: '速度优先' },
  { id: 'stability', label: '长时稳定' },
  { id: 'low_resource', label: '低占用' },
];

const ROUND_OUTCOME_LABEL = {
  verified: '验收通过',
  fixed: '已定位并修复',
  stalled: '检测到卡死',
  failed: '运行失败',
  no_fix: '暂未定位',
};

const ROUND_CAT_LABEL = {
  bugfix: '修卡点',
  strategy_alignment: '策略纠偏',
  speed_opt: '性能提速',
  robustness: '健壮加固',
  verified: '终轮验收',
};

export default function ReviewsWorkspace({
  projects = [],
  flows = [],
  selectedProjectId = 'global',
  onSelectProject,
  activeFlowId = '',
  activeRunId = '',
  reviewsVersion = 0,
  config = null,
  aiStatus = null,
  launchRequest = null, // null | { tab?: 'live_debug'|'reviews', flowId?, runId?, reason?, autoTrigger?: boolean }
  onClearLaunchRequest,
  onApplied,
  onOpenFlow,
  onOpenKnowledge,
  onOpenUiGraph,
  onOpenBuiltinAgent,
  toast,
}) {
  const [subTab, setSubTab] = useState('live_debug'); // 'live_debug' | 'reviews'
  const [projectFilter, setProjectFilter] = useState(selectedProjectId || 'all');
  const [targetFlowId, setTargetFlowId] = useState(activeFlowId || '');
  const [targetRunId, setTargetRunId] = useState(activeRunId || '');
  const [search, setSearch] = useState('');

  // Executor selector: Built-in Agent vs External Agent (MCP)
  const hasBuiltinProvider = Boolean(
    aiStatus?.api_configured
    || (Array.isArray(config?.llm_providers) && config.llm_providers.some((p) => p && (p.api_key || p.api_key_set || p.keyless))),
  );
  const [executor, setExecutor] = useState(() => (hasBuiltinProvider ? 'builtin_agent' : 'external_agent'));
  const [executorUserTouched, setExecutorUserTouched] = useState(false);

  useEffect(() => {
    if (!executorUserTouched && hasBuiltinProvider) {
      setExecutor('builtin_agent');
    }
  }, [hasBuiltinProvider, executorUserTouched]);

  // Lists & selection
  const [reviews, setReviews] = useState([]);
  const [selectedReviewId, setSelectedReviewId] = useState('');
  const [debugSessions, setDebugSessions] = useState([]);
  const [selectedDbgId, setSelectedDbgId] = useState('');
  const [recentRuns, setRecentRuns] = useState([]);
  const [loading, setLoading] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [acting, setActing] = useState(false);

  // Proposal diff & lightbox
  const [diffPreview, setDiffPreview] = useState(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState('');
  const [savedProposalKeys, setSavedProposalKeys] = useState({});

  // Live Debug launch config
  const [dbgReviewMode, setDbgReviewMode] = useState('full');
  const [dbgExecMode, setDbgExecMode] = useState('local');
  const [dbgMaxRounds, setDbgMaxRounds] = useState(5);
  const [dbgStallSec, setDbgStallSec] = useState(20);
  const [dbgGoal, setDbgGoal] = useState('');
  const [reviewNote, setReviewNote] = useState('');

  // Flow Spec quick editor
  const [specOpen, setSpecOpen] = useState(false);
  const [specSaving, setSpecSaving] = useState(false);
  const [specGoal, setSpecGoal] = useState('');
  const [specRedlines, setSpecRedlines] = useState('');
  const [specCriteria, setSpecCriteria] = useState('');
  const [specPriorities, setSpecPriorities] = useState([]);
  const [specTargetSec, setSpecTargetSec] = useState('');
  const [specLoadedFlowId, setSpecLoadedFlowId] = useState('');
  const [knCount, setKnCount] = useState(0);

  // Sync topbar project changes unless explicitly viewing all
  useEffect(() => {
    if (selectedProjectId && projectFilter !== 'all' && selectedProjectId !== projectFilter) {
      setProjectFilter(selectedProjectId);
    }
  }, [selectedProjectId]);

  const projectFlows = useMemo(() => {
    if (!projectFilter || projectFilter === 'all') return flows;
    return flows.filter((f) => (f.project || 'global') === projectFilter);
  }, [flows, projectFilter]);

  // Keep a valid default targetFlowId so user never hits "please open flow in editor first"
  useEffect(() => {
    if (targetFlowId && flows.some((f) => f.id === targetFlowId)) return;
    if (activeFlowId && flows.some((f) => f.id === activeFlowId)) {
      setTargetFlowId(activeFlowId);
      return;
    }
    const first = projectFlows[0] || flows[0];
    if (first) setTargetFlowId(first.id);
  }, [activeFlowId, flows, projectFlows, targetFlowId]);

  // Load recent runs (especially failed ones) for quick historical review selection
  const loadRecentRuns = useCallback(async () => {
    try {
      const res = await api.runsHistory({
        project: projectFilter && projectFilter !== 'all' ? projectFilter : '',
        limit: 20,
      });
      setRecentRuns(Array.isArray(res?.runs) ? res.runs : []);
    } catch {
      setRecentRuns([]);
    }
  }, [projectFilter]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [revRes, dbgRes] = await Promise.all([
        api.reviews().catch(() => ({ reviews: [] })),
        api.liveDebugSessions().catch(() => ({ sessions: [] })),
      ]);
      const revList = Array.isArray(revRes?.reviews) ? revRes.reviews : [];
      setReviews(revList);
      setSelectedReviewId((prev) => (prev && revList.some((r) => r.id === prev) ? prev : (revList[0]?.id || '')));

      const dbgList = Array.isArray(dbgRes?.sessions) ? dbgRes.sessions : [];
      setDebugSessions(dbgList);
      setSelectedDbgId((prev) => (prev && dbgList.some((s) => s.id === prev) ? prev : (dbgList[0]?.id || '')));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    void loadRecentRuns();
  }, [loadAll, loadRecentRuns, reviewsVersion]);

  // Load selected target flow's Spec & project knowledge count
  const targetFlowMeta = useMemo(
    () => flows.find((f) => f.id === targetFlowId) || null,
    [flows, targetFlowId],
  );
  const targetProjectId = targetFlowMeta?.project || (projectFilter !== 'all' ? projectFilter : 'global');

  useEffect(() => {
    if (!targetFlowId) {
      setSpecLoadedFlowId('');
      return;
    }
    let alive = true;
    api.flow(targetFlowId).then((res) => {
      if (!alive || !res?.flow) return;
      const sp = res.flow.spec || {};
      const pid = res.flow.project || 'global';
      setSpecLoadedFlowId(targetFlowId);
      setSpecGoal(sp.user_goal || '');
      setSpecRedlines((sp.non_negotiables || []).join('\n'));
      setSpecCriteria((sp.acceptance_criteria || []).join('\n'));
      setSpecPriorities(Array.isArray(sp.priorities) ? sp.priorities : []);
      setSpecTargetSec(sp.target_cycle_sec > 0 ? String(sp.target_cycle_sec) : '');
      setDbgExecMode(res.flow.settings?.execution_mode === 'child_session' ? 'child_session' : 'local');
      api.projectKnowledge(pid).then((kr) => {
        if (alive) setKnCount(Array.isArray(kr?.knowledge) ? kr.knowledge.length : 0);
      }).catch(() => {});
    }).catch(() => {});
    return () => { alive = false; };
  }, [targetFlowId, reviewsVersion]);

  // Filtered lists
  const filteredSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return debugSessions.filter((s) => {
      if (projectFilter && projectFilter !== 'all' && (s.project || 'global') !== projectFilter) return false;
      if (!q) return true;
      return `${s.flow_name || ''} ${s.flow_id || ''} ${s.goal || ''} ${s.final_summary || ''}`.toLowerCase().includes(q);
    });
  }, [debugSessions, projectFilter, search]);

  const filteredReviews = useMemo(() => {
    const q = search.trim().toLowerCase();
    return reviews.filter((r) => {
      if (projectFilter && projectFilter !== 'all' && (r.project || 'global') !== projectFilter) return false;
      if (!q) return true;
      return `${r.flow_name || ''} ${r.flow_id || ''} ${r.reason || ''} ${r.diagnosis || ''}`.toLowerCase().includes(q);
    });
  }, [reviews, projectFilter, search]);

  const selectedDbg = useMemo(
    () => filteredSessions.find((s) => s.id === selectedDbgId) || filteredSessions[0] || null,
    [filteredSessions, selectedDbgId],
  );
  const selectedReview = useMemo(
    () => filteredReviews.find((r) => r.id === selectedReviewId) || filteredReviews[0] || null,
    [filteredReviews, selectedReviewId],
  );

  // Load line-level script diff when selecting a review with set_script proposal
  useEffect(() => {
    const hasScriptOp = (selectedReview?.proposal?.ops || []).some((op) => (op?.op || op?.type) === 'set_script');
    if (!selectedReview?.id || !hasScriptOp) {
      setDiffPreview(null);
      return;
    }
    let alive = true;
    setLoadingDiff(true);
    api.reviewDiff(selectedReview.id)
      .then((res) => { if (alive && res?.ok) setDiffPreview(res); })
      .catch(() => { if (alive) setDiffPreview(null); })
      .finally(() => { if (alive) setLoadingDiff(false); });
    return () => { alive = false; };
  }, [selectedReview?.id, selectedReview?.proposal, selectedReview?.applied]);

  const triggerManualReview = useCallback(async ({
    flowId = targetFlowId,
    runId = targetRunId,
    reason = '',
    dispatchNow = true,
  } = {}) => {
    if (!flowId) {
      toast?.('请先选择一个目标任务流', 'warn');
      return;
    }
    setTriggering(true);
    try {
      const bridgeCfg = config?.agent_bridge || {};
      const useBuiltin = executor === 'builtin_agent';
      const res = await api.requestReview({
        flow_id: flowId,
        run_id: runId || '',
        reason: reason || (runId ? `复盘运行记录 ${runId}` : '用户手动请求审查'),
        note: reviewNote.trim(),
        dispatch: useBuiltin ? false : dispatchNow,
        delivery: bridgeCfg.default_delivery || 'window_paste',
        agent_id: bridgeCfg.target_agent_id || '',
        auto_submit: Boolean(bridgeCfg.auto_submit_window),
      });
      setSubTab('reviews');
      if (res.review?.id) setSelectedReviewId(res.review.id);

      if (useBuiltin && res.review?.id) {
        const tk = await api.takeoverReviewInAgent(res.review.id, { mode: 'act', auto_run: false });
        const sid = tk?.session?.id || '';
        if (sid && tk?.takeover_prompt) {
          try {
            localStorage.setItem(`meo_agent_takeover_${sid}`, JSON.stringify({
              prompt: tk.takeover_prompt,
              capture_name: tk.screenshot_capture_name || '',
              ts: Date.now(),
            }));
          } catch { /* ignore storage quota */ }
        }
        setReviewNote('');
        await loadAll();
        toast?.('已打包现场截图与日志，并在内置 Agent 工作台开启复盘接管', 'success');
        onOpenBuiltinAgent?.({
          projectId: res.review.project || targetProjectId || 'global',
          flowId,
          sessionId: sid,
          tab: 'chat',
        });
        return;
      }

      if (res.review?.status === 'awaiting_agent') {
        toast?.(res.review.dispatch_message || '已打包现场截图、性能画像与日志并推送至外置 Agent', 'success');
      } else if (res.ok) {
        toast?.('AI 监督审查已完成', 'success');
      } else {
        toast?.(res.review?.diagnosis || 'AI 审查未完成', 'warn');
      }
      setReviewNote('');
      await loadAll();
    } catch (e) {
      toast?.(e.message || '发起审查失败', 'error');
    } finally {
      setTriggering(false);
    }
  }, [config, executor, loadAll, onOpenBuiltinAgent, reviewNote, targetFlowId, targetProjectId, targetRunId, toast]);

  const startLiveDebug = useCallback(async ({ flowId = targetFlowId, goal = dbgGoal } = {}) => {
    if (!flowId) {
      toast?.('请先选择一个目标任务流', 'warn');
      return;
    }
    setTriggering(true);
    try {
      const bridgeCfg = config?.agent_bridge || {};
      const useBuiltin = executor === 'builtin_agent';
      const res = await api.startLiveDebug({
        flow_id: flowId,
        review_mode: dbgReviewMode,
        goal: String(goal || '').trim() || undefined,
        execution_mode: dbgExecMode,
        executor: useBuiltin ? 'builtin_agent' : 'external_agent',
        max_rounds: Number(dbgMaxRounds) || 5,
        stall_seconds: Number(dbgStallSec) || 20,
        auto_dispatch: !useBuiltin,
        delivery: bridgeCfg.default_delivery || 'window_paste',
        agent_id: bridgeCfg.target_agent_id || '',
        auto_submit: Boolean(bridgeCfg.auto_submit_window),
      });
      setSubTab('live_debug');
      if (res.session?.id) setSelectedDbgId(res.session.id);

      if (useBuiltin && res.agent_session?.id) {
        const sid = res.agent_session.id;
        if (res.takeover_prompt) {
          try {
            localStorage.setItem(`meo_agent_takeover_${sid}`, JSON.stringify({
              prompt: res.takeover_prompt,
              ts: Date.now(),
            }));
          } catch { /* ignore storage quota */ }
        }
        await loadAll();
        toast?.('已创建内置 Agent 实机自愈会话（已留存基线快照供一键回滚）', 'success');
        onOpenBuiltinAgent?.({
          projectId: res.session?.project || targetProjectId || 'global',
          flowId,
          sessionId: sid,
          tab: 'chat',
        });
        return;
      }

      toast?.(res.session?.dispatch_message || '已启动实机盯屏自愈会话（已留存基线快照供一键回滚）', 'success');
      await loadAll();
    } catch (e) {
      toast?.(e.message || '启动实机自愈失败', 'error');
    } finally {
      setTriggering(false);
    }
  }, [config, dbgExecMode, dbgGoal, dbgMaxRounds, dbgReviewMode, dbgStallSec, executor, loadAll, onOpenBuiltinAgent, targetFlowId, targetProjectId, toast]);

  // Handle cross-module launch requests (from RunReportsModal / AutoTasks / Dashboard)
  useEffect(() => {
    if (!launchRequest) return;
    if (launchRequest.tab) setSubTab(launchRequest.tab);
    if (launchRequest.projectId) setProjectFilter(launchRequest.projectId);
    if (launchRequest.flowId) setTargetFlowId(launchRequest.flowId);
    if (launchRequest.runId !== undefined) setTargetRunId(launchRequest.runId || '');
    if (launchRequest.goal) setDbgGoal(launchRequest.goal);
    if (launchRequest.note) setReviewNote(launchRequest.note);

    const req = launchRequest;
    onClearLaunchRequest?.();
    if (req.autoTrigger && req.flowId) {
      if (req.tab === 'live_debug') {
        void startLiveDebug({ flowId: req.flowId, goal: req.goal || '' });
      } else {
        void triggerManualReview({ flowId: req.flowId, runId: req.runId || '', reason: req.reason || '' });
      }
    }
  }, [launchRequest, onClearLaunchRequest, startLiveDebug, triggerManualReview]);

  const saveFlowSpec = async () => {
    if (!targetFlowId) return;
    setSpecSaving(true);
    try {
      await api.saveFlowSpec(targetFlowId, {
        user_goal: specGoal.trim(),
        non_negotiables: specRedlines.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        acceptance_criteria: specCriteria.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        priorities: specPriorities,
        target_cycle_sec: Number(specTargetSec) > 0 ? Number(specTargetSec) : 0,
      });
      toast?.('已保存任务流需求契约（Flow Spec）', 'success');
      setSpecOpen(false);
    } catch (e) {
      toast?.(e.message || '保存需求契约失败', 'error');
    } finally {
      setSpecSaving(false);
    }
  };

  const handleRollbackSession = async (session) => {
    if (!session?.id) return;
    if (!window.confirm(`确定将任务流「${session.flow_name}」一键回滚到本次调试前的基线快照（${session.baseline_snapshot_ts}）？`)) return;
    setActing(true);
    try {
      await api.rollbackLiveDebug(session.id);
      toast?.(`已一键回滚「${session.flow_name}」至调试前基线快照`, 'success');
      onApplied?.();
      await loadAll();
    } catch (e) {
      toast?.(`回滚失败：${e.message || e}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const handleStopLiveDebug = async (id) => {
    setActing(true);
    try {
      await api.stopLiveDebug(id);
      toast?.('已停止实机盯屏自愈会话', 'info');
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handleDeleteLiveDebug = async (id) => {
    setActing(true);
    try {
      await api.deleteLiveDebug(id);
      if (selectedDbgId === id) setSelectedDbgId('');
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handleCleanupFinishedLiveDebug = async () => {
    if (!window.confirm('清理全部已结束/已停止/超时的历史实机自愈会话？（真正进行中的会话会保留）')) return;
    setActing(true);
    try {
      const res = await api.cleanupLiveDebug(true);
      toast?.(`已清理 ${res?.deleted || 0} 条历史自愈会话`, 'success');
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handleTakeoverLiveDebugInAgent = async (session) => {
    if (!session?.id) return;
    if (session.agent_session_id && onOpenBuiltinAgent) {
      onOpenBuiltinAgent({
        projectId: session.project || 'global',
        flowId: session.flow_id || '',
        sessionId: session.agent_session_id,
        tab: 'chat',
      });
      return;
    }
    setActing(true);
    try {
      const res = await api.takeoverLiveDebugInAgent(session.id, { mode: 'act', auto_run: false });
      const sid = res?.agent_session?.id || '';
      if (sid && res?.takeover_prompt) {
        try {
          localStorage.setItem(`meo_agent_takeover_${sid}`, JSON.stringify({
            prompt: res.takeover_prompt,
            ts: Date.now(),
          }));
        } catch { /* ignore storage quota */ }
      }
      await loadAll();
      toast?.('已创建内置 Agent 接管会话并载入调试上下文', 'success');
      onOpenBuiltinAgent?.({
        projectId: session.project || 'global',
        flowId: session.flow_id || '',
        sessionId: sid,
        tab: 'chat',
      });
    } catch (e) {
      toast?.(`内置 Agent 接管失败：${e.message || e}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const handleApplyReview = async (id) => {
    setActing(true);
    try {
      const res = await api.applyReview(id);
      const warns = res?.result?.validation?.warnings?.length || 0;
      toast?.(`已应用修改建议并保存历史快照${warns > 0 ? `（含 ${warns} 条校验提醒）` : ''}`, 'success');
      onApplied?.();
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handleRejectReview = async (id) => {
    setActing(true);
    try {
      await api.rejectReview(id);
      toast?.('已忽略该修复建议', 'info');
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handleCancelReview = async (id) => {
    setActing(true);
    try {
      await api.cancelReview(id, '用户手动取消等待并恢复运行');
      toast?.('已取消等待审查（如原任务处于暂停态已自动恢复）', 'info');
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handleDeleteReview = async (id) => {
    setActing(true);
    try {
      await api.deleteReview(id);
      if (selectedReviewId === id) setSelectedReviewId('');
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handleCleanupFinishedReviews = async () => {
    if (!window.confirm('清理全部已完成/已取消/失败的单次审查记录？（进行中的记录会保留）')) return;
    setActing(true);
    try {
      const res = await api.cleanupReviews(true);
      toast?.(`已清理 ${res?.deleted || 0} 条历史审查记录`, 'success');
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handlePushReviewToAgent = async (rev) => {
    if (!rev?.handoff_id) { toast?.('该审查记录没有关联协作任务包', 'warn'); return; }
    setActing(true);
    try {
      const bridgeCfg = config?.agent_bridge || {};
      const res = await api.dispatchAgentHandoff(rev.handoff_id, {
        delivery: bridgeCfg.default_delivery || 'window_paste',
        agent_id: bridgeCfg.target_agent_id || '',
        auto_submit: Boolean(bridgeCfg.auto_submit_window),
      });
      toast?.(res.message || '已重新推送审查任务给本机 Agent', 'success');
      await loadAll();
    } catch (e) { toast?.(e.message, 'error'); }
    finally { setActing(false); }
  };

  const handleTakeoverInBuiltinAgent = async (rev) => {
    if (!rev?.id) return;
    if (rev.agent_session_id && onOpenBuiltinAgent) {
      onOpenBuiltinAgent({ projectId: rev.project || 'global', flowId: rev.flow_id || '', sessionId: rev.agent_session_id, tab: 'chat' });
      return;
    }
    setActing(true);
    try {
      const res = await api.takeoverReviewInAgent(rev.id, { mode: 'act', auto_run: false });
      const sid = res?.session?.id || '';
      if (sid && res?.takeover_prompt) {
        try {
          localStorage.setItem(`meo_agent_takeover_${sid}`, JSON.stringify({
            prompt: res.takeover_prompt,
            capture_name: res.screenshot_capture_name || '',
            ts: Date.now(),
          }));
        } catch { /* ignore storage quota */ }
      }
      await loadAll();
      toast?.('已创建内置 Agent 接管会话并载入现场截图与日志', 'success');
      onOpenBuiltinAgent?.({ projectId: rev.project || 'global', flowId: rev.flow_id || '', sessionId: sid, tab: 'chat' });
    } catch (e) {
      toast?.(`接管失败：${e.message || e}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const handleSaveKnowledgeProposal = async (rev, kp, idx) => {
    const pid = rev.project || targetProjectId || 'global';
    const key = `${rev.id}:${idx}`;
    setActing(true);
    try {
      await api.upsertProjectKnowledge(pid, {
        category: kp.category || 'pitfalls',
        title: kp.title,
        detail: kp.detail,
        verification: kp.verification || 'hypothesis',
        evidence: kp.evidence || `来自审查记录 ${rev.id}`,
        links: { flows: rev.flow_id ? [rev.flow_id] : [] },
        source: 'ai_review',
      });
      setSavedProposalKeys((prev) => ({ ...prev, [key]: true }));
      toast?.(`已收入项目知识库：「${kp.title}」`, 'success');
    } catch (e) {
      toast?.(`收入知识库失败：${e.message || e}`, 'error');
    } finally {
      setActing(false);
    }
  };

  const copyText = async (txt, label = '指令') => {
    try {
      await navigator.clipboard.writeText(txt || '');
      toast?.(`已复制${label}到剪贴板`, 'success');
    } catch { toast?.('复制失败', 'warn'); }
  };

  const isAgentMode = (config?.agent_bridge?.mode || 'local_agent') === 'local_agent';
  const activeDbgCount = debugSessions.filter((s) => s.status === 'active').length;
  const pendingReviewCount = reviews.filter((r) => r.status === 'awaiting_agent' || r.status === 'running').length;
  const failedRuns = useMemo(
    () => recentRuns.filter((r) => ['failed', 'error', 'stopped'].includes(r.status)).slice(0, 10),
    [recentRuns],
  );
  const hasCurrentSpec = Boolean(specGoal.trim() || specRedlines.trim() || specCriteria.trim());

  return (
    <div className="rv-workspace">
      {/* Top Hero */}
      <div className="rv-hero">
        <div className="rv-hero-left">
          <div className="rv-hero-icon"><ShieldAlert size={20} /></div>
          <div>
            <div className="rv-hero-title">AI 审查与实机自愈中心</div>
            <div className="rv-hero-sub">
              统一调度内置 Agent 与外置 Agent (MCP) 执行四维实机盯屏、历史失败复盘、脚本行级 Diff 审核与基线一键回滚
            </div>
          </div>
        </div>
        <div className="rv-hero-right">
          <div className="rv-stat-pills">
            <span className="rv-pill">自愈会话 <b>{debugSessions.length}</b></span>
            <span className="rv-pill">单次审查 <b>{reviews.length}</b></span>
            {(activeDbgCount + pendingReviewCount) > 0 && (
              <span className="rv-pill warn">进行中 <b>{activeDbgCount + pendingReviewCount}</b></span>
            )}
          </div>
          <button
            type="button"
            className="btn small"
            onClick={() => onOpenKnowledge?.({ projectId: targetProjectId })}
            title="打开项目知识库中心"
          >
            <BookOpen size={13} /> 知识库 ({knCount})
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => onOpenUiGraph?.({ project: targetProjectId })}
            title="打开界面路由图工坊"
          >
            <Network size={13} /> 界面路由图
          </button>
          <button type="button" className="icon-btn" onClick={() => { void loadAll(); void loadRecentRuns(); }} disabled={loading} title="刷新">
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {/* Unified Target Selector & Quick Launch Bar */}
      <div className="rv-launch-bar">
        <div className="rv-launch-row">
          <div className="rv-field">
            <label>所属项目</label>
            <select
              className="input"
              value={projectFilter}
              onChange={(e) => {
                const v = e.target.value;
                setProjectFilter(v);
                if (v && v !== 'all') onSelectProject?.(v);
              }}
            >
              <option value="all">全部项目 ({flows.length})</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
          </div>

          <div className="rv-field grow">
            <label>审查目标任务流</label>
            <select
              className="input"
              value={targetFlowId}
              onChange={(e) => { setTargetFlowId(e.target.value); setTargetRunId(''); }}
            >
              {projectFlows.length === 0 && <option value="">（当前项目暂无任务流）</option>}
              {projectFlows.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name} {f.mode === 'script' ? '[脚本]' : '[蓝图]'}
                </option>
              ))}
            </select>
          </div>

          <div className="rv-field run-sel">
            <label>关联运行记录（可选·支持历史失败复盘）</label>
            <select
              className="input"
              value={targetRunId}
              onChange={(e) => {
                const rid = e.target.value;
                setTargetRunId(rid);
                const hit = recentRuns.find((r) => r.run_id === rid);
                if (hit?.flow_id) setTargetFlowId(hit.flow_id);
              }}
            >
              <option value="">实时现场（当前窗口 / 最新运行）</option>
              {recentRuns.map((r) => (
                <option key={r.run_id} value={r.run_id}>
                  [{r.status}] {r.flow_name || r.flow_id} · {formatAgo(r.finished_at || r.started_at)}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className={`btn small ${specOpen ? 'primary' : ''}`}
            disabled={!targetFlowId || specLoadedFlowId !== targetFlowId}
            onClick={() => setSpecOpen((v) => !v)}
            title="编辑该任务流的需求契约（目标 / 红线 / 验收标准）"
          >
            {specOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            需求契约 {hasCurrentSpec ? '✓' : '·未填'}
          </button>
        </div>

        {/* Mode-specific launch controls */}
        {subTab === 'live_debug' ? (
          <div className="rv-launch-row secondary">
            <div className="rv-mode-pills" title="选择由内置 Agent 还是外置 MCP Agent 执行实机盯屏自愈">
              <button
                type="button"
                className={`btn small ${executor === 'builtin_agent' ? 'primary' : 'ghost'}`}
                onClick={() => { setExecutor('builtin_agent'); setExecutorUserTouched(true); }}
                title="直接在妙妙内置 Agent 工作台开启多轮实机盯屏自愈（支持看图、修代码、验证闭环）"
              >
                <Bot size={12} /> 内置 Agent
              </button>
              <button
                type="button"
                className={`btn small ${executor === 'external_agent' ? 'primary' : 'ghost'}`}
                onClick={() => { setExecutor('external_agent'); setExecutorUserTouched(true); }}
                title="推送工单给本机运行中的外部 IDE / CLI Agent 通过 MCP 执行"
              >
                <Radio size={12} /> 外置 MCP
              </button>
            </div>
            <div className="rv-mode-pills">
              {(['full', 'unblock', 'speed']).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`btn small ${dbgReviewMode === m ? 'primary' : 'ghost'}`}
                  onClick={() => setDbgReviewMode(m)}
                  title={REVIEW_MODE_META[m].desc}
                >
                  {m === 'speed' ? <Zap size={12} /> : (m === 'full' ? <Target size={12} /> : <Wrench size={12} />)}
                  {REVIEW_MODE_META[m].label}
                </button>
              ))}
            </div>
            <select className="input rv-compact-sel" value={dbgExecMode} onChange={(e) => setDbgExecMode(e.target.value)}>
              <option value="local">本机前台穿透</option>
              <option value="child_session">子会话真后台</option>
            </select>
            <select className="input rv-mini-sel" value={dbgMaxRounds} onChange={(e) => setDbgMaxRounds(Number(e.target.value))}>
              <option value={3}>最多 3 轮</option>
              <option value={5}>最多 5 轮</option>
              <option value={8}>最多 8 轮</option>
              <option value={12}>最多 12 轮</option>
            </select>
            <select className="input rv-mini-sel" value={dbgStallSec} onChange={(e) => setDbgStallSec(Number(e.target.value))}>
              <option value={15}>卡死 15s</option>
              <option value={20}>卡死 20s</option>
              <option value={35}>卡死 35s</option>
              <option value={60}>卡死 60s</option>
            </select>
            <input
              className="input flex-1"
              value={dbgGoal}
              onChange={(e) => setDbgGoal(e.target.value)}
              placeholder="可选：补充调试目标或特别关注的卡点（如：检查大地图切图是否漏字）…"
            />
            <button
              type="button"
              className="btn primary small"
              disabled={triggering || !targetFlowId}
              onClick={() => startLiveDebug()}
            >
              {triggering ? <Loader2 size={13} className="spin" /> : (executor === 'builtin_agent' ? <Bot size={13} /> : <Eye size={13} />)}
              {executor === 'builtin_agent' ? `内置 Agent ${REVIEW_MODE_META[dbgReviewMode].label}` : `外置启动 ${REVIEW_MODE_META[dbgReviewMode].label}`}
            </button>
          </div>
        ) : (
          <div className="rv-launch-row secondary">
            <div className="rv-mode-pills" title="选择由内置 Agent 接管复盘，或推送至外置 Agent (MCP)">
              <button
                type="button"
                className={`btn small ${executor === 'builtin_agent' ? 'primary' : 'ghost'}`}
                onClick={() => { setExecutor('builtin_agent'); setExecutorUserTouched(true); }}
              >
                <Bot size={12} /> 内置 Agent
              </button>
              <button
                type="button"
                className={`btn small ${executor === 'external_agent' ? 'primary' : 'ghost'}`}
                onClick={() => { setExecutor('external_agent'); setExecutorUserTouched(true); }}
              >
                <Radio size={12} /> 外置 MCP
              </button>
            </div>
            <input
              className="input flex-1"
              value={reviewNote}
              onChange={(e) => setReviewNote(e.target.value)}
              placeholder="可选：补充现象描述（如：点完结算卡住、没触发 3 倍倍率）…"
            />
            <button
              type="button"
              className="btn primary small"
              disabled={triggering || !targetFlowId}
              onClick={() => triggerManualReview({ dispatchNow: true })}
            >
              {triggering ? <Loader2 size={13} className="spin" /> : (executor === 'builtin_agent' ? <Bot size={13} /> : <Play size={13} />)}
              {executor === 'builtin_agent'
                ? (targetRunId ? '内置 Agent 复盘该运行' : '内置 Agent 现场复盘')
                : (targetRunId ? '推送外置 Agent 复盘' : (isAgentMode ? '打包现场推送外置 Agent' : '发起 API 审查'))}
            </button>
          </div>
        )}

        {/* Quick failed-run chips */}
        {failedRuns.length > 0 && (
          <div className="rv-failed-strip">
            <span className="rv-failed-label">
              <AlertTriangle size={12} /> 最近异常运行一键复盘（{executor === 'builtin_agent' ? '内置 Agent 接管' : '推送外置 MCP'}）：
            </span>
            {failedRuns.slice(0, 4).map((fr) => (
              <button
                key={fr.run_id}
                type="button"
                className="rv-failed-chip"
                disabled={triggering}
                onClick={() => triggerManualReview({
                  flowId: fr.flow_id,
                  runId: fr.run_id,
                  reason: `历史异常复盘：${fr.error || fr.status}`,
                })}
                title={fr.error || fr.status}
              >
                <span className="rv-dot err" />
                <span>{fr.flow_name || fr.flow_id}</span>
                <span className="muted-sm">{formatAgo(fr.finished_at || fr.started_at)}</span>
              </button>
            ))}
          </div>
        )}

        {/* Collapsible Flow Spec Editor */}
        {specOpen && targetFlowId && (
          <div className="rv-spec-drawer">
            <div className="rv-spec-grid">
              <div>
                <label>核心目标与业务策略</label>
                <textarea className="input" rows={2} value={specGoal} onChange={(e) => setSpecGoal(e.target.value)} placeholder="例如：每日自动清满体力并达成 100 活跃" />
              </div>
              <div>
                <label>绝对红线 / 禁区（每行一条）</label>
                <textarea className="input" rows={2} value={specRedlines} onChange={(e) => setSpecRedlines(e.target.value)} placeholder="审查 Agent 严禁违反的底线规则" />
              </div>
              <div>
                <label>验收清单（每行一条可核对标准）</label>
                <textarea className="input" rows={2} value={specCriteria} onChange={(e) => setSpecCriteria(e.target.value)} placeholder="实机验收逐条核对的客观通过标准" />
              </div>
            </div>
            <div className="row justify-between gap-8 mt-8">
              <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                {PRIORITY_CHOICES.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`btn tiny ${specPriorities.includes(p.id) ? 'primary' : 'ghost'}`}
                    onClick={() => setSpecPriorities((prev) => (prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id]))}
                  >
                    {p.label}
                  </button>
                ))}
                <input
                  className="input"
                  type="number"
                  min={0}
                  style={{ width: 110, height: 26, fontSize: 12 }}
                  value={specTargetSec}
                  onChange={(e) => setSpecTargetSec(e.target.value)}
                  placeholder="单轮目标(秒)"
                />
              </div>
              <button type="button" className="btn small primary" disabled={specSaving} onClick={saveFlowSpec}>
                <Save size={12} /> {specSaving ? '保存中…' : '保存需求契约'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Main Dual-Pane Body */}
      <div className="rv-body">
        {/* Left List Column */}
        <div className="rv-list-col">
          <div className="rv-tab-row">
            <button
              type="button"
              className={`rv-tab ${subTab === 'live_debug' ? 'active' : ''}`}
              onClick={() => setSubTab('live_debug')}
            >
              <Eye size={13} /> 实机盯屏自愈 ({filteredSessions.length})
            </button>
            <button
              type="button"
              className={`rv-tab ${subTab === 'reviews' ? 'active' : ''}`}
              onClick={() => setSubTab('reviews')}
            >
              <ShieldAlert size={13} /> 单次审查 ({filteredReviews.length})
            </button>
          </div>

          <div className="rv-search-bar">
            <Search size={13} className="muted-icon" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索任务流名、根因或目标…"
            />
            {subTab === 'live_debug' && debugSessions.length > 0 && (
              <button
                type="button"
                className="btn tiny ghost"
                disabled={acting}
                onClick={handleCleanupFinishedLiveDebug}
                title="清理全部已结束/已停止/超时的历史实机自愈会话"
              >
                <Trash2 size={11} /> 清理历史
              </button>
            )}
            {subTab === 'reviews' && reviews.length > 0 && (
              <button
                type="button"
                className="btn tiny ghost"
                disabled={acting}
                onClick={handleCleanupFinishedReviews}
                title="清理已完成/已取消的历史单次审查记录"
              >
                <Trash2 size={11} /> 清理历史
              </button>
            )}
          </div>

          <div className="rv-list-scroll">
            {subTab === 'live_debug' ? (
              filteredSessions.length === 0 ? (
                <div className="rv-empty">
                  <Eye size={26} className="muted-icon" />
                  <div>暂无实机盯屏自愈会话</div>
                  <div className="muted-sm">在上方选择目标任务流并点击「启动全面验收」，Agent 将通过 MCP 全程实机跑测、抓图剖析并逐轮修复。</div>
                </div>
              ) : (
                filteredSessions.map((s) => {
                  const meta = DEBUG_STATUS_META[s.status] || { label: s.status, cls: '' };
                  return (
                    <div
                      key={s.id}
                      className={`rv-card ${selectedDbg?.id === s.id ? 'active' : ''}`}
                      onClick={() => setSelectedDbgId(s.id)}
                    >
                      <div className="row justify-between gap-6">
                        <div className="row gap-6 min-w-0">
                          <span className={`sev-dot ${s.status === 'verified' ? 'info' : (s.status === 'active' ? 'warn' : 'critical')}`} />
                          <strong className="rv-card-title">{s.flow_name || s.flow_id}</strong>
                        </div>
                        <span className="muted-sm">{formatAgo(s.updated_at || s.created_at)}</span>
                      </div>
                      <div className="rv-card-meta">
                        <span>{(REVIEW_MODE_META[s.review_mode || 'full'] || {}).label || '全面验收'} · {s.executor === 'builtin_agent' ? '内置 Agent' : (s.execution_mode === 'child_session' ? '子会话' : '本机')} · {s.rounds?.length || 0}/{s.max_rounds} 轮</span>
                        <span className={`tag ${meta.cls}`}>{meta.label}</span>
                      </div>
                      {s.final_summary && <div className="rv-card-excerpt">{s.final_summary}</div>}
                    </div>
                  );
                })
              )
            ) : (
              filteredReviews.length === 0 ? (
                <div className="rv-empty">
                  <ShieldAlert size={26} className="muted-icon" />
                  <div>暂无单次 AI 审查记录</div>
                  <div className="muted-sm">开启看门狗或点击上方「打包现场推送 Agent 审查」，即可针对实时窗口或历史失败运行生成诊断与代码 Diff 建议。</div>
                </div>
              ) : (
                filteredReviews.map((r) => {
                  const stMeta = REVIEW_STATUS_META[r.status] || { label: r.status, cls: '' };
                  return (
                    <div
                      key={r.id}
                      className={`rv-card ${selectedReview?.id === r.id ? 'active' : ''}`}
                      onClick={() => setSelectedReviewId(r.id)}
                    >
                      <div className="row justify-between gap-6">
                        <div className="row gap-6 min-w-0">
                          <span className={`sev-dot ${r.status === 'awaiting_agent' ? 'warn' : (r.severity || 'info')}`} />
                          <strong className="rv-card-title">{r.flow_name || r.flow_id}</strong>
                        </div>
                        <span className="muted-sm">{formatAgo(r.created_at)}</span>
                      </div>
                      <div className="rv-card-meta">
                        <span className="rv-card-reason">{r.reason || r.source}</span>
                        <div className="row gap-4">
                          {r.proposal?.ops?.length > 0 && (
                            <span className={`tag ${r.applied ? 'ok' : (r.rejected ? '' : 'warn')}`}>
                              {r.applied ? '已应用' : (r.rejected ? '已忽略' : `${r.proposal.ops.length} 项建议`)}
                            </span>
                          )}
                          <span className={`tag ${stMeta.cls}`}>{stMeta.label}</span>
                        </div>
                      </div>
                      {r.diagnosis && <div className="rv-card-excerpt">{r.diagnosis}</div>}
                    </div>
                  );
                })
              )
            )}
          </div>
        </div>

        {/* Right Detail Workbench */}
        <div className="rv-detail-col">
          {subTab === 'live_debug' ? (
            !selectedDbg ? (
              <div className="rv-detail-empty">
                <Eye size={34} className="muted-icon" />
                <div>选择左侧实机盯屏自愈会话查看多轮详情</div>
              </div>
            ) : (
              <div className="rv-detail-inner">
                <div className="rv-detail-head">
                  <div>
                    <div className="row gap-8">
                      <h3 className="rv-detail-title">{selectedDbg.flow_name || selectedDbg.flow_id}</h3>
                      <span className={`tag ${(DEBUG_STATUS_META[selectedDbg.status] || {}).cls || ''}`}>
                        {(DEBUG_STATUS_META[selectedDbg.status] || {}).label || selectedDbg.status}
                      </span>
                      <span className="tag">{selectedDbg.executor === 'builtin_agent' ? '内置 Agent' : '外置 MCP'}</span>
                      {selectedDbg.flow_mode && <span className="tag">{selectedDbg.flow_mode === 'script' ? 'MeoScript' : '蓝图流'}</span>}
                    </div>
                    <div className="muted-sm mt-4">
                      会话 <code>{selectedDbg.id}</code> · {(REVIEW_MODE_META[selectedDbg.review_mode || 'full'] || {}).label} · {selectedDbg.execution_mode === 'child_session' ? '子会话真后台' : '本机前台'} · {selectedDbg.rounds?.length || 0}/{selectedDbg.max_rounds} 轮
                    </div>
                  </div>
                  <div className="row gap-6">
                    {onOpenBuiltinAgent && (
                      <button
                        type="button"
                        className="btn small primary"
                        disabled={acting}
                        onClick={() => handleTakeoverLiveDebugInAgent(selectedDbg)}
                        title={selectedDbg.agent_session_id ? '进入已关联的内置 Agent 自愈对话' : '在内置 Agent 工作台中接管并深度修复该自愈会话'}
                      >
                        <Bot size={12} /> {selectedDbg.agent_session_id ? '打开 Agent 会话' : '内置 Agent 接管深修'}
                      </button>
                    )}
                    {selectedDbg.flow_id && (
                      <button type="button" className="btn small" onClick={() => onOpenFlow?.(selectedDbg.flow_id)}>
                        <ExternalLink size={12} /> 打开任务流
                      </button>
                    )}
                    {selectedDbg.baseline_snapshot_ts && (
                      <button
                        type="button"
                        className="btn small"
                        disabled={acting}
                        onClick={() => handleRollbackSession(selectedDbg)}
                        title={`一键恢复到调试前快照：${selectedDbg.baseline_snapshot_ts}`}
                      >
                        <RotateCcw size={12} /> 回滚调试前基线
                      </button>
                    )}
                    {selectedDbg.prompt && (
                      <button type="button" className="btn small" onClick={() => copyText(selectedDbg.prompt, 'Agent 闭环指令')}>
                        <Copy size={12} /> 复制指令
                      </button>
                    )}
                    {selectedDbg.status === 'active' && (
                      <button type="button" className="btn small danger" disabled={acting} onClick={() => handleStopLiveDebug(selectedDbg.id)}>
                        <Square size={12} /> 停止
                      </button>
                    )}
                    <button type="button" className="icon-btn danger" disabled={acting} onClick={() => handleDeleteLiveDebug(selectedDbg.id)} title="删除会话">
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>

                {selectedDbg.rolled_back_at && (
                  <div className="rv-banner info">
                    <RotateCcw size={14} /> 已于 {selectedDbg.rolled_back_at} 回滚至调试前基线快照（<code>{selectedDbg.baseline_snapshot_ts}</code>）。
                  </div>
                )}

                {selectedDbg.engine_readiness && selectedDbg.engine_readiness.status !== 'full_power' && (
                  <div className="rv-banner warn">
                    <AlertTriangle size={14} />
                    <span>
                      启动时引擎处于降级态（OCR: {selectedDbg.engine_readiness.ocr_effective_backend} / 视觉: {selectedDbg.engine_readiness.vision_effective_backend}），请先确认满血组件就绪。
                    </span>
                  </div>
                )}

                {selectedDbg.perf_comparison && (
                  <div className="rv-perf-card">
                    <Zap size={15} />
                    <div>
                      <strong>实机耗时对比：</strong>
                      {selectedDbg.perf_comparison.note || `${(selectedDbg.perf_comparison.baseline_elapsed_ms / 1000).toFixed(1)}s → ${(selectedDbg.perf_comparison.final_elapsed_ms / 1000).toFixed(1)}s`}
                    </div>
                  </div>
                )}

                {selectedDbg.dimension_results && (
                  <div className="rv-dim-grid">
                    {Object.entries(selectedDbg.dimension_results).map(([dk, dv]) => (
                      <div key={dk} className={`rv-dim-card ${dv.status}`}>
                        <div className="row justify-between">
                          <strong>{DIM_LABELS[dk] || dk}</strong>
                          <span className={`tag ${dv.status === 'pass' ? 'ok' : (dv.status === 'fail' ? 'err' : (dv.status === 'warn' ? 'warn' : ''))}`}>
                            {dv.status}
                          </span>
                        </div>
                        {dv.note && <div className="muted-sm mt-4">{dv.note}</div>}
                      </div>
                    ))}
                  </div>
                )}

                {Array.isArray(selectedDbg.criteria_checks) && selectedDbg.criteria_checks.length > 0 && (
                  <div className="rv-section">
                    <div className="rv-section-title">验收清单核对</div>
                    <div className="rv-criteria-list">
                      {selectedDbg.criteria_checks.map((c, idx) => (
                        <div key={idx} className="rv-criteria-row">
                          {c.passed ? <CheckCircle2 size={14} className="text-success" /> : <X size={14} className="text-danger" />}
                          <span>{c.criterion}</span>
                          {c.evidence && <span className="muted-sm">（{c.evidence}）</span>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {selectedDbg.final_summary && (
                  <div className="rv-section">
                    <div className="rv-section-title">最终验收结论</div>
                    <div className="rv-diag-box">{selectedDbg.final_summary}</div>
                  </div>
                )}

                <div className="rv-section">
                  <div className="rv-section-title">多轮自愈时间轴（{selectedDbg.rounds?.length || 0} / {selectedDbg.max_rounds} 轮）</div>
                  {(selectedDbg.rounds || []).length === 0 ? (
                    <div className="muted-sm">
                      {selectedDbg.status === 'active' ? '等待本机 Agent 调用 run_flow + watch_run 执行第 1 轮实机盯屏…' : '暂无轮次记录'}
                    </div>
                  ) : (
                    <div className="rv-rounds">
                      {(selectedDbg.rounds || []).map((rd) => (
                        <div key={rd.round} className="rv-round-card">
                          <div className="row justify-between gap-8">
                            <strong className="row gap-6">
                              {rd.outcome === 'verified' ? <CheckCircle2 size={14} className="text-success" /> : <AlertTriangle size={14} />}
                              第 {rd.round} 轮 · {ROUND_OUTCOME_LABEL[rd.outcome] || rd.outcome}
                              {rd.category && rd.category !== 'verified' && (
                                <span className="tag">{ROUND_CAT_LABEL[rd.category] || rd.category}</span>
                              )}
                            </strong>
                            <div className="row gap-8 muted-sm">
                              {rd.perf_summary?.elapsed_ms > 0 && (
                                <span>
                                  <Clock size={11} style={{ verticalAlign: -1 }} /> {(rd.perf_summary.elapsed_ms / 1000).toFixed(1)}s
                                  {rd.perf_summary.delay_share_pct >= 20 ? ` · 延时 ${rd.perf_summary.delay_share_pct}%` : ''}
                                </span>
                              )}
                              <span>{formatAgo(rd.ts)}</span>
                            </div>
                          </div>
                          {rd.root_cause_node && <div className="mt-4">定位节点：<code>{rd.root_cause_node}</code></div>}
                          {rd.diagnosis && <div className="mt-4"><b>诊断：</b>{rd.diagnosis}</div>}
                          {rd.fix_summary && <div className="muted-sm mt-4"><b>修复：</b>{rd.fix_summary}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )
          ) : (
            !selectedReview ? (
              <div className="rv-detail-empty">
                <ShieldAlert size={34} className="muted-icon" />
                <div>选择左侧单次审查记录查看现场截图、根因诊断与修改 Diff</div>
              </div>
            ) : (
              <div className="rv-detail-inner">
                <div className="rv-detail-head">
                  <div>
                    <div className="row gap-8">
                      <h3 className="rv-detail-title">{selectedReview.flow_name || selectedReview.flow_id}</h3>
                      <span className={`tag ${(REVIEW_STATUS_META[selectedReview.status] || {}).cls || ''}`}>
                        {(REVIEW_STATUS_META[selectedReview.status] || {}).label || selectedReview.status}
                      </span>
                      {selectedReview.status === 'done' && (
                        <span className={`tag ${selectedReview.severity === 'critical' ? 'err' : (selectedReview.severity === 'warn' ? 'warn' : 'ok')}`}>
                          {selectedReview.severity} · 决策: {selectedReview.decision}
                        </span>
                      )}
                    </div>
                    <div className="muted-sm mt-4">
                      记录 <code>{selectedReview.id}</code>
                      {selectedReview.run_id ? <> · 运行 <code>{selectedReview.run_id}</code></> : null}
                      {' · '}原因：{selectedReview.reason || selectedReview.source}
                      {selectedReview.agent_name ? ` · 审查者：${selectedReview.agent_name}` : ''}
                    </div>
                  </div>
                  <div className="row gap-6">
                    {onOpenBuiltinAgent && (
                      <button
                        type="button"
                        className="btn small primary"
                        disabled={acting}
                        onClick={() => handleTakeoverInBuiltinAgent(selectedReview)}
                        title="带着本条审查的现场截图、日志与诊断结论，直接进入内置 Agent 局部手术修复并实机复测"
                      >
                        <Bot size={12} /> {selectedReview.agent_session_id ? '打开 Agent 接管会话' : '内置 Agent 接管深修'}
                      </button>
                    )}
                    {selectedReview.flow_id && (
                      <button type="button" className="btn small" onClick={() => onOpenFlow?.(selectedReview.flow_id)}>
                        <ExternalLink size={12} /> 打开任务流
                      </button>
                    )}
                    {selectedReview.handoff_id && (
                      <button type="button" className="btn small" disabled={acting} onClick={() => handlePushReviewToAgent(selectedReview)}>
                        <Send size={12} /> 推送给 Agent
                      </button>
                    )}
                    {selectedReview.prompt && (
                      <button type="button" className="btn small" onClick={() => copyText(selectedReview.prompt, '审查指令')}>
                        <Copy size={12} /> 复制指令
                      </button>
                    )}
                    {(selectedReview.status === 'awaiting_agent' || selectedReview.status === 'running') && (
                      <button type="button" className="btn small danger" disabled={acting} onClick={() => handleCancelReview(selectedReview.id)}>
                        <Ban size={12} /> 取消等待
                      </button>
                    )}
                    <button type="button" className="icon-btn danger" disabled={acting} onClick={() => handleDeleteReview(selectedReview.id)} title="删除审查记录">
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>

                {selectedReview.engine_readiness && selectedReview.engine_readiness.status !== 'full_power' && (
                  <div className="rv-banner warn">
                    <AlertTriangle size={14} />
                    <span>
                      审查瞬间引擎处于降级状态（OCR: {selectedReview.engine_readiness.ocr_effective_backend} / 视觉: {selectedReview.engine_readiness.vision_effective_backend}）
                      {selectedReview.engine_readiness.degradations?.[0]?.reason ? `：${selectedReview.engine_readiness.degradations[0].reason}` : ''}
                    </span>
                  </div>
                )}

                {/* Live / Failure Screenshot Preview */}
                {selectedReview.screenshot_url && (
                  <div className="rv-section">
                    <div className="rv-section-title">审查现场截图（点击查看大图）</div>
                    <div className="rv-shot-box" onClick={() => setLightboxUrl(api.authUrl(selectedReview.screenshot_url))}>
                      <img src={api.authUrl(selectedReview.screenshot_url)} alt="审查现场截图" />
                    </div>
                  </div>
                )}

                {/* Diagnosis */}
                <div className="rv-section">
                  <div className="rv-section-title">根因诊断与结论</div>
                  <div className="rv-diag-box">{selectedReview.diagnosis || '审查中…'}</div>
                </div>

                {/* Perf snapshot */}
                {selectedReview.perf_summary && (
                  <div className="rv-perf-card">
                    <Zap size={15} />
                    <div>
                      <strong>运行耗时画像：</strong>
                      总耗时 {((selectedReview.perf_summary.elapsed_ms || 0) / 1000).toFixed(1)}s ·
                      延时占比 {selectedReview.perf_summary.delay_share_pct || 0}% ·
                      视觉/OCR 占比 {selectedReview.perf_summary.vision_share_pct || 0}% ·
                      失败步数 {selectedReview.perf_summary.failed_steps || 0}
                    </div>
                  </div>
                )}

                {/* Proposal + Script Diff Preview */}
                {selectedReview.proposal?.ops?.length > 0 && (
                  <div className="rv-section">
                    <div className="row justify-between gap-8 mb-6">
                      <div className="rv-section-title" style={{ marginBottom: 0 }}>
                        <Wrench size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
                        修复建议：{selectedReview.proposal.summary}
                      </div>
                      {!selectedReview.applied && !selectedReview.rejected && (
                        <div className="row gap-6">
                          <button type="button" className="btn small primary" disabled={acting} onClick={() => handleApplyReview(selectedReview.id)}>
                            <Check size={13} /> 应用修改建议
                          </button>
                          <button type="button" className="btn small ghost" disabled={acting} onClick={() => handleRejectReview(selectedReview.id)}>
                            <X size={13} /> 忽略
                          </button>
                        </div>
                      )}
                      {selectedReview.applied && <span className="tag ok">已于 {formatAgo(selectedReview.applied_at)} 应用</span>}
                      {selectedReview.rejected && <span className="tag">已忽略</span>}
                    </div>

                    <ul className="op-list">
                      {selectedReview.proposal.ops.map((op, i) => (
                        <li key={i}>{describeOp(op)}</li>
                      ))}
                    </ul>

                    {loadingDiff && <div className="muted-sm mt-6"><Loader2 size={12} className="spin" /> 正在计算脚本代码行级 Diff…</div>}
                    {diffPreview?.script_diffs?.length > 0 && diffPreview.script_diffs.map((sd) => (
                      <div key={sd.op_index} className="rv-diff-box">
                        <div className="rv-diff-head">
                          <span className="row gap-6"><FileCode2 size={13} /> 脚本变更预览（{sd.flow_name}）</span>
                          <span className="row gap-8">
                            <span className="rv-diff-add">+{sd.added} 行</span>
                            <span className="rv-diff-del">-{sd.removed} 行</span>
                          </span>
                        </div>
                        {!sd.changed ? (
                          <div className="muted-sm p-8">与当前脚本内容完全一致，无行级差异。</div>
                        ) : (
                          <pre className="rv-diff-code">
                            {sd.lines.map((ln, idx) => (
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
                    ))}
                  </div>
                )}

                {/* Knowledge Proposals -> 1-click write to Knowledge Center */}
                {Array.isArray(selectedReview.knowledge_proposals) && selectedReview.knowledge_proposals.length > 0 && (
                  <div className="rv-section">
                    <div className="rv-section-title"><Sparkles size={13} style={{ verticalAlign: -2, marginRight: 5 }} /> 可沉淀至项目知识库的机制草案</div>
                    <div className="rv-kp-list">
                      {selectedReview.knowledge_proposals.map((kp, idx) => {
                        const saved = Boolean(savedProposalKeys[`${selectedReview.id}:${idx}`]);
                        return (
                          <div key={idx} className="rv-kp-card">
                            <div className="row justify-between gap-8">
                              <strong>[{kp.category}] {kp.title}</strong>
                              <button
                                type="button"
                                className={`btn tiny ${saved ? 'ghost' : 'primary'}`}
                                disabled={acting || saved}
                                onClick={() => handleSaveKnowledgeProposal(selectedReview, kp, idx)}
                              >
                                {saved ? <><Check size={11} /> 已收入知识库</> : <><BookOpen size={11} /> 一键收入知识库</>}
                              </button>
                            </div>
                            <div className="muted-sm mt-4">{kp.detail}</div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* UI Graph Anomaly Hints -> 1-click jump */}
                {Array.isArray(selectedReview.ui_graph_hints) && selectedReview.ui_graph_hints.length > 0 && (
                  <div className="rv-section">
                    <div className="rv-section-title"><Network size={13} style={{ verticalAlign: -2, marginRight: 5 }} /> 关联界面路由图异常线索</div>
                    <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                      {selectedReview.ui_graph_hints.map((h, idx) => (
                        <button
                          key={idx}
                          type="button"
                          className="rv-graph-hint-btn"
                          onClick={() => onOpenUiGraph?.({
                            project: h.project || selectedReview.project || targetProjectId,
                            graphId: h.graph_id || 'default',
                            screenId: h.screen_id || '',
                          })}
                        >
                          <Network size={12} />
                          <span>{h.graph_id || 'default'} / {h.screen_id}</span>
                          {h.note && <span className="muted-sm">· {h.note}</span>}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )
          )}
        </div>
      </div>

      {/* Screenshot Lightbox */}
      {lightboxUrl && (
        <div className="modal-backdrop" onClick={() => setLightboxUrl('')}>
          <div className="rv-lightbox" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="icon-btn rv-lightbox-close" onClick={() => setLightboxUrl('')}><X size={18} /></button>
            <img src={lightboxUrl} alt="现场截图放大预览" />
          </div>
        </div>
      )}
    </div>
  );
}
