import React, { useEffect, useState } from 'react';
import {
  ShieldAlert, RefreshCw, Check, X, Loader2, Play, Wrench, Send, Copy, Radio,
  Eye, Square, Trash2, CheckCircle2, AlertTriangle, Zap, Target, ChevronDown, ChevronRight, Save, BookOpen, Plus,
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

const KNOWLEDGE_CATS = [
  { id: 'controls', label: '操控机制' },
  { id: 'ui_quirks', label: '界面/DPI' },
  { id: 'timing', label: '节奏/加载' },
  { id: 'pitfalls', label: '踩坑避雷' },
  { id: 'workflow', label: '通用规律' },
];
const KNOWLEDGE_CAT_MAP = Object.fromEntries(KNOWLEDGE_CATS.map((c) => [c.id, c.label]));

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

export default function ReviewPanel({
  activeFlowId,
  activeRunId,
  reviewsVersion,
  config,
  onApplied,
  toast,
}) {
  const [subTab, setSubTab] = useState('live_debug'); // 'live_debug' | 'reviews'
  const [reviews, setReviews] = useState([]);
  const [selectedId, setSelectedId] = useState('');
  const [debugSessions, setDebugSessions] = useState([]);
  const [selectedDbgId, setSelectedDbgId] = useState('');
  const [loading, setLoading] = useState(false);
  const [triggering, setTriggering] = useState(false);
  const [acting, setActing] = useState(false);

  // Live Debug launch config
  const [dbgReviewMode, setDbgReviewMode] = useState('full'); // 'full' | 'unblock' | 'speed'
  const [dbgExecMode, setDbgExecMode] = useState('child_session');
  const [dbgMaxRounds, setDbgMaxRounds] = useState(5);
  const [dbgStallSec, setDbgStallSec] = useState(20);
  const [dbgGoal, setDbgGoal] = useState('');

  // Active flow Spec (需求契约) quick editor
  const [specOpen, setSpecOpen] = useState(false);
  const [specSaving, setSpecSaving] = useState(false);
  const [specGoal, setSpecGoal] = useState('');
  const [specRedlines, setSpecRedlines] = useState('');
  const [specCriteria, setSpecCriteria] = useState('');
  const [specPriorities, setSpecPriorities] = useState([]);
  const [specTargetSec, setSpecTargetSec] = useState('');
  const [specLoadedFlowId, setSpecLoadedFlowId] = useState('');

  // Project-level target environment knowledge base (项目机制知识库)
  const [activeProjectId, setActiveProjectId] = useState('');
  const [knOpen, setKnOpen] = useState(false);
  const [knList, setKnList] = useState([]);
  const [knCat, setKnCat] = useState('controls');
  const [knTitle, setKnTitle] = useState('');
  const [knDetail, setKnDetail] = useState('');
  const [knSaving, setKnSaving] = useState(false);

  useEffect(() => {
    if (!activeFlowId) {
      setSpecLoadedFlowId('');
      setActiveProjectId('');
      setKnList([]);
      return;
    }
    let alive = true;
    api.getFlow(activeFlowId).then((res) => {
      if (!alive || !res?.flow) return;
      const sp = res.flow.spec || {};
      const pid = res.flow.project || 'global';
      setSpecLoadedFlowId(activeFlowId);
      setActiveProjectId(pid);
      setSpecGoal(sp.user_goal || '');
      setSpecRedlines((sp.non_negotiables || []).join('\n'));
      setSpecCriteria((sp.acceptance_criteria || []).join('\n'));
      setSpecPriorities(Array.isArray(sp.priorities) ? sp.priorities : []);
      setSpecTargetSec(sp.target_cycle_sec > 0 ? String(sp.target_cycle_sec) : '');
      api.projectKnowledge(pid).then((kr) => {
        if (alive && Array.isArray(kr?.knowledge)) setKnList(kr.knowledge);
      }).catch(() => {});
    }).catch(() => {});
    return () => { alive = false; };
  }, [activeFlowId, reviewsVersion]);

  const addKnowledge = async () => {
    if (!activeProjectId || (!knTitle.trim() && !knDetail.trim())) return;
    setKnSaving(true);
    try {
      const res = await api.upsertProjectKnowledge(activeProjectId, {
        category: knCat,
        title: knTitle.trim(),
        detail: knDetail.trim(),
        source: 'user',
      });
      if (Array.isArray(res?.knowledge)) setKnList(res.knowledge);
      setKnTitle('');
      setKnDetail('');
      toast?.('已沉淀到项目机制知识库（该项目下所有建流与审查 Agent 将自动读取）', 'success');
    } catch (e) {
      toast?.(e.message || '保存机制失败', 'error');
    } finally {
      setKnSaving(false);
    }
  };

  const removeKnowledge = async (itemId) => {
    if (!activeProjectId || !itemId) return;
    try {
      const res = await api.deleteProjectKnowledge(activeProjectId, itemId);
      if (Array.isArray(res?.knowledge)) setKnList(res.knowledge);
    } catch (e) {
      toast?.(e.message || '删除失败', 'error');
    }
  };

  const hasCurrentSpec = Boolean(specGoal.trim() || specRedlines.trim() || specCriteria.trim());

  const togglePriority = (pid) => {
    setSpecPriorities((prev) => (prev.includes(pid) ? prev.filter((x) => x !== pid) : [...prev, pid]));
  };

  const saveFlowSpec = async () => {
    if (!activeFlowId) return;
    setSpecSaving(true);
    try {
      await api.saveFlowSpec(activeFlowId, {
        user_goal: specGoal.trim(),
        non_negotiables: specRedlines.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        acceptance_criteria: specCriteria.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        priorities: specPriorities,
        target_cycle_sec: Number(specTargetSec) > 0 ? Number(specTargetSec) : 0,
      });
      toast?.('已保存任务流需求契约（Flow Spec），跨 Agent 审查将自动对齐', 'success');
      setSpecOpen(false);
    } catch (e) {
      toast?.(e.message || '保存需求契约失败', 'error');
    } finally {
      setSpecSaving(false);
    }
  };

  const load = async () => {
    setLoading(true);
    try {
      const [revRes, dbgRes] = await Promise.all([
        api.reviews().catch(() => ({ reviews: [] })),
        api.liveDebugSessions().catch(() => ({ sessions: [] })),
      ]);
      const revList = revRes.reviews || [];
      setReviews(revList);
      if (!selectedId && revList[0]) setSelectedId(revList[0].id);

      const dbgList = dbgRes.sessions || [];
      setDebugSessions(dbgList);
      if (!selectedDbgId && dbgList[0]) setSelectedDbgId(dbgList[0].id);
    } catch { /* ignore */ }
    finally { setLoading(false); }
  };

  useEffect(() => { void load(); }, [reviewsVersion]);

  const selected = reviews.find((r) => r.id === selectedId) || reviews[0] || null;
  const selectedDbg = debugSessions.find((s) => s.id === selectedDbgId) || debugSessions[0] || null;

  const startLiveDebug = async () => {
    const fid = activeFlowId;
    if (!fid) {
      toast?.('请先在任务库或编辑器中打开一个目标任务流', 'warn');
      return;
    }
    setTriggering(true);
    try {
      const bridgeCfg = config?.agent_bridge || {};
      const res = await api.startLiveDebug({
        flow_id: fid,
        review_mode: dbgReviewMode,
        goal: dbgGoal.trim() || undefined,
        execution_mode: dbgExecMode,
        max_rounds: Number(dbgMaxRounds) || 5,
        stall_seconds: Number(dbgStallSec) || 20,
        auto_dispatch: true,
        delivery: bridgeCfg.default_delivery || 'window_paste',
        agent_id: bridgeCfg.target_agent_id || '',
        auto_submit: Boolean(bridgeCfg.auto_submit_window),
      });
      if (res.session?.id) setSelectedDbgId(res.session.id);
      toast?.(res.session?.dispatch_message || '已启动实机盯屏自愈会话并推送给本机 Agent（已留存基线快照）', 'success');
      await load();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setTriggering(false);
    }
  };

  const stopLiveDebug = async (id) => {
    setActing(true);
    try {
      await api.stopLiveDebug(id);
      toast?.('已停止实机盯屏自愈会话', 'info');
      await load();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setActing(false);
    }
  };

  const deleteLiveDebug = async (id) => {
    setActing(true);
    try {
      await api.deleteLiveDebug(id);
      if (selectedDbgId === id) setSelectedDbgId('');
      await load();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setActing(false);
    }
  };

  const triggerManual = async (dispatchNow = true) => {
    const fid = activeFlowId;
    if (!fid) {
      toast?.('请先打开或运行一个任务流', 'warn');
      return;
    }
    setTriggering(true);
    try {
      const bridgeCfg = config?.agent_bridge || {};
      const res = await api.requestReview({
        flow_id: fid,
        run_id: activeRunId || '',
        reason: '用户手动请求审查',
        dispatch: dispatchNow,
        delivery: bridgeCfg.default_delivery || 'window_paste',
        agent_id: bridgeCfg.target_agent_id || '',
      });
      if (res.review?.id) setSelectedId(res.review.id);
      if (res.review?.status === 'awaiting_agent') {
        toast?.(res.review.dispatch_message || '已打包现场并推送至本机 Agent，等待 MCP 回写审查结论', 'success');
      } else if (res.ok) {
        toast?.('AI 监督审查已完成', 'success');
      } else {
        toast?.(res.review?.diagnosis || 'AI 审查未完成', 'warn');
      }
      await load();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setTriggering(false);
    }
  };

  const pushReviewToAgent = async (rev) => {
    if (!rev?.handoff_id) {
      toast?.('该审查记录没有关联协作任务包', 'warn');
      return;
    }
    setActing(true);
    try {
      const bridgeCfg = config?.agent_bridge || {};
      const res = await api.dispatchAgentHandoff(rev.handoff_id, {
        delivery: bridgeCfg.default_delivery || 'window_paste',
        agent_id: bridgeCfg.target_agent_id || '',
        auto_submit: Boolean(bridgeCfg.auto_submit_window),
      });
      toast?.(res.message || '已推送审查任务给本机 Agent', 'success');
      await load();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setActing(false);
    }
  };

  const copyPrompt = async (txt) => {
    try {
      await navigator.clipboard.writeText(txt || '');
      toast?.('已复制指令到剪贴板', 'success');
    } catch { toast?.('复制失败', 'warn'); }
  };

  const apply = async (id) => {
    setActing(true);
    try {
      await api.applyReview(id);
      toast?.('已应用修复建议并自动保存历史快照', 'success');
      onApplied?.();
      await load();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setActing(false);
    }
  };

  const reject = async (id) => {
    setActing(true);
    try {
      await api.rejectReview(id);
      toast?.('已忽略该修复建议', 'info');
      await load();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setActing(false);
    }
  };

  const isAgentMode = (config?.agent_bridge?.mode || 'local_agent') === 'local_agent';
  const activeDbgCount = debugSessions.filter((s) => s.status === 'active').length;

  return (
    <div className="side-pane">
      <div className="side-head">
        <span className="side-title">AI 审查与实机自愈</span>
        <div className="row gap-4">
          <button className="icon-btn tiny" onClick={load} disabled={loading} title="刷新列表">
            <RefreshCw size={13} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 4, padding: '6px 8px 0' }}>
        <button
          type="button"
          className={`btn tiny flex-1 ${subTab === 'live_debug' ? 'primary' : 'ghost'}`}
          onClick={() => setSubTab('live_debug')}
        >
          <Eye size={11} /> 实机盯屏自愈{activeDbgCount > 0 ? ` (${activeDbgCount})` : ''}
        </button>
        <button
          type="button"
          className={`btn tiny flex-1 ${subTab === 'reviews' ? 'primary' : 'ghost'}`}
          onClick={() => setSubTab('reviews')}
        >
          <ShieldAlert size={11} /> 单次审查 ({reviews.length})
        </button>
      </div>

      {subTab === 'live_debug' ? (
        <>
          <div className="p-8" style={{ borderBottom: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', gap: 4 }}>
              {(['full', 'unblock', 'speed']).map((m) => (
                <button
                  key={m}
                  type="button"
                  className={`btn tiny flex-1 ${dbgReviewMode === m ? 'primary' : 'ghost'}`}
                  onClick={() => setDbgReviewMode(m)}
                  title={REVIEW_MODE_META[m].desc}
                >
                  {m === 'speed' ? <Zap size={10} /> : (m === 'full' ? <Target size={10} /> : <Wrench size={10} />)}
                  {REVIEW_MODE_META[m].label}
                </button>
              ))}
            </div>
            <div className="muted-sm" style={{ lineHeight: 1.4 }}>
              {REVIEW_MODE_META[dbgReviewMode].desc}
            </div>

            {activeFlowId && specLoadedFlowId === activeFlowId && (
              <div style={{ border: '1px solid var(--border)', borderRadius: 7, padding: '5px 7px', background: 'var(--panel)' }}>
                <button
                  type="button"
                  onClick={() => setSpecOpen((v) => !v)}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, fontSize: 11.5,
                  }}
                >
                  <span className="row gap-4">
                    {specOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <strong>需求契约 (Flow Spec)</strong>
                  </span>
                  <span className={`tag ${hasCurrentSpec ? 'ok' : 'warn'}`} style={{ fontSize: 10 }}>
                    {hasCurrentSpec ? '已配置' : '未填写·建议补充'}
                  </span>
                </button>
                {specOpen && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 }}>
                    <textarea
                      className="input"
                      rows={2}
                      style={{ fontSize: 11, padding: '4px 6px', resize: 'vertical' }}
                      value={specGoal}
                      onChange={(e) => setSpecGoal(e.target.value)}
                      placeholder="核心目标与业务策略（如：每轮最多执行 3 次，未达成条件立即重置）"
                    />
                    <textarea
                      className="input"
                      rows={2}
                      style={{ fontSize: 11, padding: '4px 6px', resize: 'vertical' }}
                      value={specRedlines}
                      onChange={(e) => setSpecRedlines(e.target.value)}
                      placeholder="绝对红线/禁区（每行一条，审查 Agent 严禁违反）"
                    />
                    <textarea
                      className="input"
                      rows={2}
                      style={{ fontSize: 11, padding: '4px 6px', resize: 'vertical' }}
                      value={specCriteria}
                      onChange={(e) => setSpecCriteria(e.target.value)}
                      placeholder="验收清单（每行一条可核对的通过标准）"
                    />
                    <div className="row gap-4" style={{ flexWrap: 'wrap' }}>
                      {PRIORITY_CHOICES.map((p) => (
                        <button
                          key={p.id}
                          type="button"
                          className={`btn tiny ${specPriorities.includes(p.id) ? 'primary' : 'ghost'}`}
                          style={{ fontSize: 10.5, padding: '2px 6px' }}
                          onClick={() => togglePriority(p.id)}
                        >
                          {p.label}
                        </button>
                      ))}
                      <input
                        className="input"
                        type="number"
                        min={0}
                        style={{ width: 82, height: 22, fontSize: 11, padding: '1px 5px' }}
                        value={specTargetSec}
                        onChange={(e) => setSpecTargetSec(e.target.value)}
                        placeholder="目标秒数"
                        title="单轮目标耗时上限（秒，留空不限）"
                      />
                    </div>
                    <button
                      type="button"
                      className="btn tiny primary w-full"
                      disabled={specSaving}
                      onClick={saveFlowSpec}
                    >
                      <Save size={11} /> {specSaving ? '保存中…' : '保存需求契约'}
                    </button>
                  </div>
                )}
              </div>
            )}

            {activeProjectId && (
              <div style={{ border: '1px solid var(--border)', borderRadius: 7, padding: '5px 7px', background: 'var(--panel)' }}>
                <button
                  type="button"
                  onClick={() => setKnOpen((v) => !v)}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, fontSize: 11.5,
                  }}
                >
                  <span className="row gap-4">
                    {knOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <BookOpen size={11} />
                    <strong>项目机制库（跨流程共享）</strong>
                  </span>
                  <span className={`tag ${knList.length > 0 ? 'ok' : ''}`} style={{ fontSize: 10 }}>
                    {knList.length} 条
                  </span>
                </button>
                {knOpen && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 }}>
                    <div className="muted-sm" style={{ fontSize: 10.5, lineHeight: 1.4 }}>
                      记录该应用/游戏的底层操控特性、DPI/界面规律与踩坑经验，新建与审查 Agent 会自动读取。
                    </div>
                    {knList.length > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 150, overflowY: 'auto' }}>
                        {knList.map((it) => (
                          <div
                            key={it.id}
                            style={{
                              padding: '4px 6px',
                              borderRadius: 5,
                              border: '1px solid var(--border)',
                              fontSize: 11,
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'flex-start',
                              gap: 4,
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <span className="tag" style={{ fontSize: 9.5, marginRight: 4 }}>
                                {KNOWLEDGE_CAT_MAP[it.category] || it.category}
                              </span>
                              <strong>{it.title}</strong>
                              {it.detail && it.detail !== it.title && (
                                <div className="muted-sm" style={{ fontSize: 10.5, marginTop: 1 }}>{it.detail}</div>
                              )}
                            </div>
                            <button
                              type="button"
                              className="icon-btn tiny danger"
                              onClick={() => removeKnowledge(it.id)}
                              title="删除条目"
                            >
                              <X size={10} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="row gap-4">
                      <select
                        className="input"
                        style={{ width: 88, height: 24, fontSize: 11, padding: '1px 4px' }}
                        value={knCat}
                        onChange={(e) => setKnCat(e.target.value)}
                      >
                        {KNOWLEDGE_CATS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                      </select>
                      <input
                        className="input flex-1"
                        style={{ height: 24, fontSize: 11, padding: '1px 6px' }}
                        value={knTitle}
                        onChange={(e) => setKnTitle(e.target.value)}
                        placeholder="机制标题（如：长按W自动奔跑）"
                      />
                    </div>
                    <textarea
                      className="input"
                      rows={2}
                      style={{ fontSize: 11, padding: '4px 6px', resize: 'vertical' }}
                      value={knDetail}
                      onChange={(e) => setKnDetail(e.target.value)}
                      placeholder="说明具体触发条件及自动化应对做法…"
                    />
                    <button
                      type="button"
                      className="btn tiny primary w-full"
                      disabled={knSaving || (!knTitle.trim() && !knDetail.trim())}
                      onClick={addKnowledge}
                    >
                      <Plus size={11} /> {knSaving ? '沉淀中…' : '添加到项目机制库'}
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="row gap-6">
              <select
                className="input flex-1"
                style={{ height: 26, fontSize: 11.5, padding: '2px 6px' }}
                value={dbgExecMode}
                onChange={(e) => setDbgExecMode(e.target.value)}
                title="选择实机盯屏运行的环境"
              >
                <option value="child_session">子会话真后台（不占鼠标）</option>
                <option value="local">本机主桌面（前台穿透）</option>
              </select>
              <select
                className="input"
                style={{ width: 76, height: 26, fontSize: 11.5, padding: '2px 4px' }}
                value={dbgMaxRounds}
                onChange={(e) => setDbgMaxRounds(Number(e.target.value))}
                title="最大修复与复测轮次"
              >
                <option value={3}>最多3轮</option>
                <option value={5}>最多5轮</option>
                <option value={8}>最多8轮</option>
                <option value={12}>最多12轮</option>
              </select>
              <select
                className="input"
                style={{ width: 76, height: 26, fontSize: 11.5, padding: '2px 4px' }}
                value={dbgStallSec}
                onChange={(e) => setDbgStallSec(Number(e.target.value))}
                title="单节点无进展超过多少秒判定为卡死并自动暂停截图"
              >
                <option value={15}>卡死15s</option>
                <option value={20}>卡死20s</option>
                <option value={35}>卡死35s</option>
                <option value={60}>卡死60s</option>
              </select>
            </div>
            <input
              className="input"
              style={{ height: 27, fontSize: 11.5 }}
              value={dbgGoal}
              onChange={(e) => setDbgGoal(e.target.value)}
              placeholder="可选：补充调试目标或特别关注的页面…"
            />
            <button
              type="button"
              className="btn primary small w-full"
              disabled={triggering || !activeFlowId}
              onClick={startLiveDebug}
            >
              {triggering ? <Loader2 size={12} className="spin" /> : <Eye size={12} />}
              启动 Agent · {REVIEW_MODE_META[dbgReviewMode].label}
            </button>
          </div>

          <div className="side-scroll">
            {debugSessions.length === 0 ? (
              <div className="empty-hint p-16">
                <Eye size={22} className="muted-icon mb-6" />
                <div>暂无实机盯屏自愈会话</div>
                <div className="muted-sm mt-4">打开任意任务流后点击上方按钮，Agent 将自动通过 MCP 实机运行、盯屏抓图、逐轮修复并验证直到全流程通过。</div>
              </div>
            ) : (
              <div className="review-list">
                {debugSessions.map((s) => {
                  const meta = DEBUG_STATUS_META[s.status] || { label: s.status, cls: '' };
                  return (
                    <div
                      key={s.id}
                      className={`review-item ${selectedDbg?.id === s.id ? 'active' : ''}`}
                      onClick={() => setSelectedDbgId(s.id)}
                    >
                      <div className="row justify-between gap-6">
                        <div className="row gap-6 min-w-0">
                          <span className={`sev-dot ${s.status === 'verified' ? 'info' : (s.status === 'active' ? 'warn' : 'critical')}`} />
                          <strong className="text-sm" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {s.flow_name || s.flow_id}
                          </strong>
                        </div>
                        <span className="muted-sm">{formatAgo(s.updated_at || s.created_at)}</span>
                      </div>
                      <div className="review-item-sub">
                        <span>{(REVIEW_MODE_META[s.review_mode || 'full'] || {}).label || '全面验收'} · {s.execution_mode === 'child_session' ? '子会话' : '本机'} · {s.rounds?.length || 0}/{s.max_rounds} 轮</span>
                        <span className={`tag ${meta.cls}`}>{meta.label}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {selectedDbg && (
              <div className="review-detail">
                <div className="review-detail-head">
                  <strong>{selectedDbg.flow_name}</strong>
                  <span className={`tag ${(DEBUG_STATUS_META[selectedDbg.status] || {}).cls || ''}`}>
                    {(DEBUG_STATUS_META[selectedDbg.status] || {}).label || selectedDbg.status}
                  </span>
                </div>
                <div className="muted-sm" style={{ marginBottom: 6 }}>
                  会话 <code>{selectedDbg.id}</code> · {(REVIEW_MODE_META[selectedDbg.review_mode || 'full'] || {}).label || '全面验收'} · {selectedDbg.execution_mode === 'child_session' ? '子会话真后台' : '本机前台'} · {selectedDbg.rounds?.length || 0}/{selectedDbg.max_rounds} 轮
                </div>
                {selectedDbg.perf_comparison && (
                  <div
                    style={{
                      padding: '5px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--border)',
                      background: 'var(--panel)',
                      fontSize: 11,
                      marginBottom: 6,
                    }}
                  >
                    <Zap size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
                    <strong>耗时对比：</strong>{selectedDbg.perf_comparison.note || `${(selectedDbg.perf_comparison.baseline_elapsed_ms / 1000).toFixed(1)}s → ${(selectedDbg.perf_comparison.final_elapsed_ms / 1000).toFixed(1)}s`}
                  </div>
                )}
                {selectedDbg.dimension_results && (
                  <div className="row gap-4 mb-6" style={{ flexWrap: 'wrap' }}>
                    {Object.entries(selectedDbg.dimension_results).map(([dk, dv]) => (
                      <span
                        key={dk}
                        className={`tag ${dv.status === 'pass' ? 'ok' : (dv.status === 'fail' ? 'err' : (dv.status === 'warn' ? 'warn' : ''))}`}
                        title={dv.note || ''}
                        style={{ fontSize: 10.5 }}
                      >
                        {DIM_LABELS[dk] || dk}: {dv.status}
                      </span>
                    ))}
                  </div>
                )}
                {Array.isArray(selectedDbg.criteria_checks) && selectedDbg.criteria_checks.length > 0 && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3, marginBottom: 6, fontSize: 11 }}>
                    {selectedDbg.criteria_checks.map((c, idx) => (
                      <div key={idx} className="row gap-4">
                        {c.passed ? <Check size={11} className="text-success" /> : <X size={11} className="text-danger" />}
                        <span>{c.criterion}{c.evidence ? `（${c.evidence}）` : ''}</span>
                      </div>
                    ))}
                  </div>
                )}
                {selectedDbg.final_summary && (
                  <p className="review-diag" style={{ marginTop: 4 }}>{selectedDbg.final_summary}</p>
                )}

                <div className="row gap-6 mt-6 mb-8">
                  {selectedDbg.prompt && (
                    <button type="button" className="btn small flex-1" onClick={() => copyPrompt(selectedDbg.prompt)}>
                      <Copy size={11} /> 复制 Agent 闭环指令
                    </button>
                  )}
                  {selectedDbg.status === 'active' && (
                    <button type="button" className="btn small danger" disabled={acting} onClick={() => stopLiveDebug(selectedDbg.id)}>
                      <Square size={11} /> 停止
                    </button>
                  )}
                  <button type="button" className="icon-btn tiny danger" disabled={acting} onClick={() => deleteLiveDebug(selectedDbg.id)} title="删除记录">
                    <Trash2 size={12} />
                  </button>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {(selectedDbg.rounds || []).length === 0 ? (
                    <div className="muted-sm" style={{ padding: '6px 0' }}>
                      {selectedDbg.status === 'active' ? '等待 Agent 启动第 1 轮 run_flow + watch_run 实机盯屏…' : '暂无轮次记录'}
                    </div>
                  ) : (
                    (selectedDbg.rounds || []).map((rd) => (
                      <div
                        key={rd.round}
                        style={{
                          padding: '7px 9px',
                          borderRadius: 7,
                          border: '1px solid var(--border)',
                          background: 'var(--panel)',
                          fontSize: 11.5,
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 3,
                        }}
                      >
                        <div className="row justify-between gap-6">
                          <strong className="row gap-4">
                            {rd.outcome === 'verified' ? <CheckCircle2 size={12} className="text-success" /> : <AlertTriangle size={12} />}
                            第 {rd.round} 轮 · {ROUND_OUTCOME_LABEL[rd.outcome] || rd.outcome}
                            {rd.category && rd.category !== 'verified' && (
                              <span className="tag" style={{ fontSize: 10 }}>{ROUND_CAT_LABEL[rd.category] || rd.category}</span>
                            )}
                          </strong>
                          {rd.perf_summary?.elapsed_ms > 0 && (
                            <span className="muted-sm" style={{ fontSize: 10.5 }}>
                              {(rd.perf_summary.elapsed_ms / 1000).toFixed(1)}s
                              {rd.perf_summary.delay_share_pct >= 20 ? ` · 延时${rd.perf_summary.delay_share_pct}%` : ''}
                            </span>
                          )}
                        </div>
                        {rd.root_cause_node && <code style={{ fontSize: 10.5 }}>{rd.root_cause_node}</code>}
                        {rd.diagnosis && <div>诊断：{rd.diagnosis}</div>}
                        {rd.fix_summary && <div className="muted-sm">修复：{rd.fix_summary}</div>}
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="p-8">
            <button className="btn primary small w-full" disabled={triggering || !activeFlowId} onClick={() => triggerManual(true)}>
              {triggering ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
              {isAgentMode ? '打包现场并推送本机 Agent 审查' : '立即审查当前任务流'}
            </button>
            {isAgentMode && (
              <div className="muted-sm mt-4">
                <Radio size={10} /> 本机 Agent 模式：自动截取画面/日志并推送，Agent 通过 MCP 回写诊断
              </div>
            )}
          </div>

          <div className="side-scroll">
            {reviews.length === 0 ? (
              <div className="empty-hint p-16">
                <ShieldAlert size={22} className="muted-icon mb-6" />
                <div>暂无 AI 审查记录</div>
                <div className="muted-sm mt-4">开启监督看门狗或点击上方按钮，自动打包现场画面与日志交给本机 Agent 诊断并提出修复建议。</div>
              </div>
            ) : (
              <div className="review-list">
                {reviews.map((r) => (
                  <div
                    key={r.id}
                    className={`review-item ${selected?.id === r.id ? 'active' : ''}`}
                    onClick={() => setSelectedId(r.id)}
                  >
                    <div className="row justify-between gap-6">
                      <div className="row gap-6">
                        <span className={`sev-dot ${r.status === 'awaiting_agent' ? 'warn' : (r.severity || 'info')}`} />
                        <strong className="text-sm">{r.reason || r.source}</strong>
                      </div>
                      <span className="muted-sm">{formatAgo(r.created_at)}</span>
                    </div>
                    <div className="review-item-sub">
                      <span>{r.status === 'awaiting_agent' ? '等待本机 Agent 回写' : `决策：${r.decision || '-'}`}</span>
                      {r.status === 'awaiting_agent' ? (
                        <span className="tag warn">待审查</span>
                      ) : r.proposal?.ops?.length > 0 && (
                        <span className={`tag ${r.applied ? 'ok' : (r.rejected ? '' : 'warn')}`}>
                          {r.applied ? '已应用' : (r.rejected ? '已忽略' : `${r.proposal.ops.length} 项建议`)}
                        </span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {selected && (
              <div className="review-detail">
                <div className="review-detail-head">
                  <strong>诊断报告</strong>
                  <span className={`status-badge ${selected.status === 'awaiting_agent' ? 'warn' : (selected.severity || 'info')}`}>
                    {selected.status === 'awaiting_agent' ? '等待 Agent' : `${selected.severity} · ${selected.decision}`}
                  </span>
                </div>
                <p className="review-diag">{selected.diagnosis || '审查中…'}</p>

                {selected.handoff_id && (
                  <div className="row gap-6 mt-6">
                    <button className="btn small primary flex-1" disabled={acting} onClick={() => pushReviewToAgent(selected)}>
                      <Send size={11} /> 推送给本机 Agent
                    </button>
                    {selected.prompt && (
                      <button className="btn small" onClick={() => copyPrompt(selected.prompt)}>
                        <Copy size={11} /> 复制指令
                      </button>
                    )}
                  </div>
                )}

                {selected.proposal?.ops?.length > 0 && (
                  <div className="proposal-box">
                    <div className="row gap-6 mb-6">
                      <Wrench size={12} />
                      <strong>修改建议：{selected.proposal.summary}</strong>
                    </div>
                    <ul className="op-list">
                      {selected.proposal.ops.map((op, i) => (
                        <li key={i}>{describeOp(op)}</li>
                      ))}
                    </ul>
                    {!selected.applied && !selected.rejected && (
                      <div className="row gap-6 mt-8">
                        <button className="btn small primary flex-1" disabled={acting} onClick={() => apply(selected.id)}>
                          <Check size={12} /> 应用修改建议
                        </button>
                        <button className="btn small ghost" disabled={acting} onClick={() => reject(selected.id)}>
                          <X size={12} /> 忽略
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
