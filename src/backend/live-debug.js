'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nowIso, newId } = require('../shared/util');
const { normalizeFlowSpec, hasFlowSpec } = require('../shared/flow');

const MAX_SESSIONS = 100;
const DEFAULT_STALE_ACTIVE_MS = 2 * 60 * 60 * 1000; // 2 hours idle without running flow/agent => auto-reap zombie active sessions
const VALID_REVIEW_MODES = new Set(['full', 'unblock', 'speed']);
const REVIEW_MODE_DEFAULT_GOAL = {
  full: '围绕需求契约（目标/红线/验收标准）与实机运行表现，进行四维全面审查与修复：策略对齐、实机跑通、性能提速剖析、健壮性加固，直到验收通过。',
  unblock: '聚焦极速修通：真实运行并盯屏定位卡死/报错点，以最小外科手术修复并复测直到跑通（严格遵守红线，不做多余架构重构）。',
  speed: '聚焦性能与速度优化：基于实机耗时画像（Top 慢节点 / 冗余延时 / 慢 OCR / 重试热点）压缩单轮耗时，并保留优化前后实机耗时对比（严禁破坏正确性与红线）。',
};

function cleanId(id) {
  return String(id || '').replace(/[^A-Za-z0-9_.-]/g, '');
}

function normalizeReviewMode(mode) {
  const m = String(mode || '').trim().toLowerCase();
  return VALID_REVIEW_MODES.has(m) ? m : 'full';
}

function compactPerfFromProfile(prof) {
  if (!prof || !prof.ok) return null;
  const status = String(prof.status || '').toLowerCase();
  const failedSteps = Number(prof.failed_steps || 0);
  const healthy = failedSteps === 0 && !['failed', 'error', 'stopped'].includes(status);
  return {
    run_id: prof.run_id || '',
    status,
    healthy,
    elapsed_ms: Number(prof.elapsed_ms || 0),
    total_steps: Number(prof.total_steps || 0),
    total_node_ms: Number(prof.total_node_ms || 0),
    delay_ms: Number(prof.delay_ms || 0),
    delay_share_pct: Number(prof.delay_share_pct || 0),
    vision_ms: Number(prof.vision_ms || 0),
    vision_share_pct: Number(prof.vision_share_pct || 0),
    failed_steps: failedSteps,
    timeout_steps: Number(prof.timeout_steps || 0),
    capture_avg_ms: Number(prof.capture_avg_ms || 0),
    top_slow_nodes: Array.isArray(prof.top_slow_nodes) ? prof.top_slow_nodes.slice(0, 5) : [],
    bottleneck_hints: Array.isArray(prof.bottleneck_hints) ? prof.bottleneck_hints.slice(0, 4) : [],
    ...(prof.script_breakdown ? { script_breakdown: prof.script_breakdown } : {}),
  };
}

function isPerfHealthy(perf, outcome = '') {
  if (!perf) return false;
  const out = String(outcome || '').trim().toLowerCase();
  if (['failed', 'error', 'stalled', 'stopped'].includes(out)) return false;
  if (perf.healthy === false) return false;
  if (Number(perf.failed_steps || 0) > 0) return false;
  if (['failed', 'error', 'stopped'].includes(String(perf.status || '').toLowerCase())) return false;
  return true;
}

function normalizeDimensionResults(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = ['intent_alignment', 'live_correctness', 'performance', 'robustness'];
  const allowed = new Set(['pass', 'warn', 'fail', 'skipped']);
  const out = {};
  let hasAny = false;
  for (const k of keys) {
    const item = raw[k];
    if (!item) continue;
    if (typeof item === 'string') {
      out[k] = { status: allowed.has(item) ? item : 'pass', note: '' };
      hasAny = true;
    } else if (typeof item === 'object') {
      const st = String(item.status || 'pass').trim().toLowerCase();
      out[k] = {
        status: allowed.has(st) ? st : 'pass',
        note: String(item.note || item.summary || '').trim(),
      };
      hasAny = true;
    }
  }
  return hasAny ? out : null;
}

function normalizeCriteriaChecks(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x) => x && typeof x === 'object')
    .map((x) => ({
      criterion: String(x.criterion || x.name || '').trim(),
      passed: Boolean(x.passed),
      evidence: String(x.evidence || x.note || '').trim(),
    }))
    .filter((x) => x.criterion);
}

function computePerfComparison(baseline, finalPerf, custom = null) {
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    return {
      baseline_elapsed_ms: Number(custom.baseline_elapsed_ms ?? baseline?.elapsed_ms ?? 0),
      final_elapsed_ms: Number(custom.final_elapsed_ms ?? finalPerf?.elapsed_ms ?? 0),
      delta_ms: Number(custom.delta_ms ?? ((Number(custom.final_elapsed_ms ?? finalPerf?.elapsed_ms ?? 0)) - (Number(custom.baseline_elapsed_ms ?? baseline?.elapsed_ms ?? 0)))),
      speedup_pct: Number(custom.speedup_pct ?? 0),
      note: String(custom.note || '').trim(),
    };
  }
  if (!baseline || !finalPerf || baseline.elapsed_ms <= 0) return null;
  const baseHealthy = isPerfHealthy(baseline);
  const finalHealthy = isPerfHealthy(finalPerf);
  if (!baseHealthy && finalHealthy) {
    return {
      comparable: false,
      baseline_elapsed_ms: baseline.elapsed_ms,
      final_elapsed_ms: finalPerf.elapsed_ms,
      delta_ms: finalPerf.elapsed_ms - baseline.elapsed_ms,
      speedup_pct: null,
      note: `基线轮次提前异常中断（${(baseline.elapsed_ms / 1000).toFixed(1)}s, failed_steps=${baseline.failed_steps || 0}），不与完整健康运行（${(finalPerf.elapsed_ms / 1000).toFixed(1)}s）直接计算提速比`,
    };
  }
  if (baseline.run_id && baseline.run_id === finalPerf.run_id) {
    return {
      comparable: true,
      baseline_elapsed_ms: baseline.elapsed_ms,
      final_elapsed_ms: finalPerf.elapsed_ms,
      delta_ms: 0,
      speedup_pct: 0,
      note: `首轮完整健康基线耗时 ${(finalPerf.elapsed_ms / 1000).toFixed(1)}s（后续优化轮将以此为基准计算提速）`,
    };
  }
  const deltaMs = finalPerf.elapsed_ms - baseline.elapsed_ms;
  const speedupPct = Math.round(((-deltaMs) / baseline.elapsed_ms) * 1000) / 10;
  return {
    comparable: true,
    baseline_elapsed_ms: baseline.elapsed_ms,
    final_elapsed_ms: finalPerf.elapsed_ms,
    delta_ms: deltaMs,
    speedup_pct: speedupPct,
    note: deltaMs < 0
      ? `实机耗时从 ${(baseline.elapsed_ms / 1000).toFixed(1)}s 降至 ${(finalPerf.elapsed_ms / 1000).toFixed(1)}s（提速 ${speedupPct}%）`
      : `基线 ${(baseline.elapsed_ms / 1000).toFixed(1)}s → 最终 ${(finalPerf.elapsed_ms / 1000).toFixed(1)}s`,
  };
}

/**
 * LiveDebugManager — Persistent orchestrator for Autonomous Live-Run Observe -> Diagnose -> Fix -> Re-run Loops.
 *
 * Strictly generic across all desktop/game automation scenarios:
 * - Tracks multi-round verification sessions (dbg_xxxx)
 * - Enforces round-budget guard (max_rounds) so weak Agents cannot infinite-loop
 * - Takes an automatic baseline flow snapshot before debugging starts for 1-click rollback
 * - Broadcasts live timeline updates to UI over WebSocket
 */
function createLiveDebugManager({
  dataDir,
  storage,
  runner,
  agentBridge = null,
  uiGraphStore = null,
  configStore = null,
  getAssistantController = null,
  staleActiveMs = DEFAULT_STALE_ACTIVE_MS,
  broadcast = null,
}) {
  const SESSIONS_DIR = path.join(path.resolve(dataDir), 'debug-sessions');
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  const STALE_ACTIVE_MS = Math.max(1000, Number(staleActiveMs) || DEFAULT_STALE_ACTIVE_MS);

  function sessionPath(id) {
    return path.join(SESSIONS_DIR, `${cleanId(id)}.json`);
  }

  function isSessionActuallyRunning(session) {
    if (!session || session.status !== 'active') return false;
    if (session.last_run_id && runner && typeof runner.getRun === 'function') {
      try {
        const r = runner.getRun(session.last_run_id);
        if (r && ['running', 'paused'].includes(String(r.status || '').toLowerCase())) {
          return true;
        }
      } catch { /* ignore */ }
    }
    if (session.agent_session_id && typeof getAssistantController === 'function') {
      try {
        const assistant = getAssistantController();
        const snap = assistant?.getSessionSnapshot?.(session.agent_session_id);
        if (snap && (snap.running || snap.pending_approval || snap.pending_question)) {
          return true;
        }
      } catch { /* ignore */ }
    }
    return false;
  }

  function writeSessionFileQuiet(next) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    const fp = sessionPath(next.id);
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
  }

  function reapIfStale(session) {
    if (!session || session.status !== 'active') return { session, reaped: false };
    const refTs = Date.parse(session.updated_at || session.created_at || '');
    if (!Number.isFinite(refTs)) return { session, reaped: false };
    const ageMs = Date.now() - refTs;
    if (ageMs < STALE_ACTIVE_MS) return { session, reaped: false };
    if (isSessionActuallyRunning(session)) return { session, reaped: false };
    const endedAt = nowIso();
    const hours = Math.max(1, Math.round((STALE_ACTIVE_MS / (60 * 60 * 1000)) * 10) / 10);
    const next = {
      ...session,
      status: 'stopped',
      stale_reaped: true,
      finished_at: session.finished_at || endedAt,
      updated_at: endedAt,
      final_summary: session.final_summary || `超过 ${hours} 小时未收到 Agent 回报且无运行中任务，已自动结束僵尸会话`,
    };
    try { writeSessionFileQuiet(next); } catch { /* ignore */ }
    return { session: next, reaped: true };
  }

  function reapStaleSessions({ silent = false } = {}) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    let reaped = 0;
    for (const f of fs.readdirSync(SESSIONS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
        const res = reapIfStale(s);
        if (res.reaped) reaped += 1;
      } catch { /* ignore */ }
    }
    if (reaped > 0 && !silent) {
      broadcast?.({ type: 'live_debug_updated', reaped });
    }
    return reaped;
  }

  // Auto-reap stale active zombie sessions on manager startup
  reapStaleSessions({ silent: true });

  function pruneSessions() {
    try {
      const files = fs.readdirSync(SESSIONS_DIR)
        .filter((f) => f.endsWith('.json'))
        .map((f) => ({ f, mtime: fs.statSync(path.join(SESSIONS_DIR, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length > MAX_SESSIONS) {
        for (const item of files.slice(MAX_SESSIONS)) {
          try { fs.unlinkSync(path.join(SESSIONS_DIR, item.f)); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  function saveSession(session) {
    const next = { ...session, updated_at: nowIso() };
    writeSessionFileQuiet(next);
    pruneSessions();
    broadcast?.({ type: 'live_debug_updated', session: next });
    return next;
  }

  function getSession(id) {
    const clean = cleanId(id);
    if (!clean) return null;
    const fp = sessionPath(clean);
    if (!fs.existsSync(fp)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      return reapIfStale(parsed).session;
    } catch {
      return null;
    }
  }

  function listSessions({ flow_id = '', status = '', limit = 30 } = {}) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    const items = [];
    for (const f of fs.readdirSync(SESSIONS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8'));
        const s = reapIfStale(raw).session;
        if (flow_id && s.flow_id !== flow_id) continue;
        if (status && s.status !== status) continue;
        items.push(s);
      } catch { /* ignore */ }
    }
    items.sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')));
    return items.slice(0, Math.max(1, Math.min(100, Number(limit) || 30)));
  }

  function buildBuiltinDebugPrompt(session, flow) {
    const modeLabel = session.review_mode === 'unblock'
      ? '极速修通'
      : (session.review_mode === 'speed' ? '性能提速' : '全面四维实机验收');
    const sp = session.spec_snapshot || {};
    const lines = [
      `请作为实机盯屏自愈 Agent，执行「${modeLabel}」会话 \`${session.id}\`（目标任务流：\`${session.flow_id}\`「${session.flow_name || flow?.name || session.flow_id}」，模式：${session.flow_mode === 'script' ? 'MeoScript 脚本流' : '蓝图流'}）。`,
      `- **核心目标**：${session.goal || REVIEW_MODE_DEFAULT_GOAL[session.review_mode || 'full']}`,
      `- **运行配置**：执行环境 \`${session.execution_mode || 'local'}\` · 预算最多 \`${session.max_rounds || 5}\` 轮 · 卡死判定 \`${session.stall_seconds || 20}s\`（已自动留存调试前基线快照 \`${session.baseline_snapshot_ts || '自动'}\` 供一键回滚）`,
    ];
    if (sp.user_goal) lines.push(`- **需求契约目标**：${sp.user_goal}`);
    if (Array.isArray(sp.non_negotiables) && sp.non_negotiables.length) {
      lines.push(`- **绝对红线（严禁违反）**：${sp.non_negotiables.join('；')}`);
    }
    if (Array.isArray(sp.acceptance_criteria) && sp.acceptance_criteria.length) {
      lines.push(`- **验收清单**：${sp.acceptance_criteria.map((c, i) => `${i + 1}) ${c}`).join('；')}`);
    }
    if (sp.target_cycle_sec > 0) {
      lines.push(`- **性能目标**：单轮期望耗时 <= ${sp.target_cycle_sec}s`);
    }
    if (session.engine_readiness && session.engine_readiness.status !== 'full_power') {
      lines.push(`- **⚠️ 引擎降级告警**：${JSON.stringify(session.engine_readiness.degradations || session.engine_readiness.status)}（先核查满血状态，避免把引擎降级误判为脚本 bug）`);
    }
    lines.push(
      '',
      '请严格按实机闭环节奏执行：',
      '1. 先调用 `load_tool_group({ groups: ["live_run", "explore_vision"] })` 载入实机运行与离线视觉探针工具；读取任务流（`read_flow_script` / `get_flow`）与项目知识库（`search_project_knowledge`），核查代码与目标窗口状态。',
      `2. 调用 \`run_flow\` 启动实机运行，并使用 \`watch_run(include_screenshot=true, stall_seconds=${session.stall_seconds || 20})\` 盯屏观察真实画面与日志——若画面跑偏或卡死超过 15~20s 立即 \`stop_run\` 止损，严禁盲等文本日志。`,
      '3. 定位根因后，优先用 `patch_flow_script`（或 `apply_ops`）做精准外科修复，并过 `validate_flow`（0 errors）；每轮修复/复测后调用 `record_debug_round(session_id="' + session.id + '", ...)` 落盘时间线。',
      '4. 验收通过或达到轮次上限后，务必调用 `complete_live_debug(session_id="' + session.id + '", status=..., summary=..., final_run_id=..., dimension_results=...)` 正式结案（避免会话长期停留在进行中）。',
    );
    return lines.join('\n');
  }

  async function takeoverInBuiltinAgent(sessionId, {
    mode = 'act',
    auto_run = false,
    force_new = false,
    approval_policy = '',
  } = {}) {
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: `实机调试会话不存在: ${sessionId}` };
    const assistant = typeof getAssistantController === 'function' ? getAssistantController() : null;
    if (!assistant || !assistant.sessionStore) {
      return { ok: false, error: '内置 Agent 服务未初始化' };
    }

    const effMode = ['plan', 'act', 'goal'].includes(mode) ? mode : 'act';
    const flow = await storage.loadFlow(session.flow_id).catch(() => null);
    const takeoverPrompt = buildBuiltinDebugPrompt(session, flow);

    let agentSession = (!force_new && session.agent_session_id)
      ? assistant.sessionStore.getSessionMeta(session.agent_session_id)
      : null;

    if (!agentSession) {
      const cfg = configStore?.loadConfig ? configStore.loadConfig() : {};
      const assistantCfg = cfg.assistant || {};
      const modePrefix = session.review_mode === 'unblock'
        ? '极速修通'
        : (session.review_mode === 'speed' ? '性能提速' : '实机自愈');
      agentSession = assistant.sessionStore.createSession({
        title: `${modePrefix} · ${session.flow_name || session.flow_id}`.slice(0, 36),
        project_id: session.project || 'global',
        flow_id: session.flow_id || '',
        mode: effMode,
        approval_policy: approval_policy || assistantCfg.approval_policy || 'auto_read_confirm_exec',
        provider_id: assistantCfg.provider_id || '',
        model_id: assistantCfg.model_id || '',
      });
    }

    session.executor = 'builtin_agent';
    session.agent_session_id = agentSession.id;
    session.prompt = takeoverPrompt;
    session.dispatch_message = `已关联内置 Agent 自愈会话（${agentSession.id}）`;
    const saved = saveSession(session);

    let bgStart = null;
    if (auto_run && typeof assistant.startBackgroundTurn === 'function') {
      bgStart = await assistant.startBackgroundTurn({
        sessionId: agentSession.id,
        userMessage: takeoverPrompt,
        flowId: session.flow_id || '',
        projectId: session.project || 'global',
        mode: effMode,
        approvalPolicy: approval_policy || '',
      });
    }

    return {
      ok: true,
      session: saved,
      agent_session: agentSession,
      takeover_prompt: takeoverPrompt,
      started: Boolean(auto_run),
      ...(bgStart ? { run: bgStart } : {}),
    };
  }

  async function startSession({
    flow_id,
    goal = '',
    review_mode = 'full',
    spec_override = null,
    execution_mode = '',
    executor = 'external_agent', // 'builtin_agent' | 'external_agent'
    max_rounds = 5,
    stall_seconds = 20,
    options = {},
    params = {},
    auto_dispatch = false,
    delivery = '',
    agent_id = '',
    hwnd = 0,
    auto_submit = undefined,
  } = {}) {
    const fid = String(flow_id || '').trim();
    if (!fid) return { ok: false, error: '缺少 flow_id，无法启动实机盯屏自愈调试' };
    const flow = await storage.loadFlow(fid);
    if (!flow) return { ok: false, error: `任务流不存在: ${fid}` };

    const effMode = ['local', 'child_session'].includes(execution_mode)
      ? execution_mode
      : ((flow.supports_child_session !== false && flow.settings?.execution_mode === 'child_session') ? 'child_session' : 'local');
    if (effMode === 'child_session' && flow.supports_child_session === false) {
      return { ok: false, error: `任务流「${flow.name}」未开启子会话支持，请选择本机运行模式` };
    }

    const effReviewMode = normalizeReviewMode(review_mode);
    const baseSpec = normalizeFlowSpec(flow.spec);
    const mergedSpec = (spec_override && typeof spec_override === 'object')
      ? normalizeFlowSpec({ ...baseSpec, ...spec_override })
      : baseSpec;

    // Save a clean pre-debug snapshot so the user can always roll back in 1 click
    let baselineSnapshotTs = '';
    try {
      await storage.saveFlow(flow, { snapshot: true, source: 'live_debug', reason: '实机盯屏调试前基线快照' });
      const hist = await storage.listHistory(flow.id);
      baselineSnapshotTs = hist?.[0]?.ts || '';
    } catch { /* ignore */ }

    let engineReadiness = null;
    if (runner && typeof runner.healthInfo === 'function') {
      try {
        const h = await runner.healthInfo();
        if (h?.readiness) {
          engineReadiness = {
            status: h.readiness.status,
            ocr_effective_backend: h.readiness.ocr_effective_backend,
            vision_effective_backend: h.readiness.vision_effective_backend,
            degradations: h.readiness.degradations || [],
          };
        }
      } catch { /* ignore */ }
    }
    const uiGraphs = uiGraphStore && typeof uiGraphStore.list === 'function'
      ? (() => { try { return uiGraphStore.list({ project: flow.project || 'global' }); } catch { return []; } })()
      : [];

    const effExecutor = String(executor || '').trim().toLowerCase() === 'builtin_agent'
      ? 'builtin_agent'
      : 'external_agent';

    const session = saveSession({
      id: newId('dbg_'),
      flow_id: flow.id,
      flow_name: flow.name,
      flow_mode: flow.mode === 'script' ? 'script' : 'blueprint',
      project: flow.project || 'global',
      review_mode: effReviewMode, // 'full' | 'unblock' | 'speed'
      executor: effExecutor, // 'builtin_agent' | 'external_agent'
      agent_session_id: '',
      goal: String(goal || REVIEW_MODE_DEFAULT_GOAL[effReviewMode]).trim(),
      spec_snapshot: mergedSpec,
      spec_missing: !hasFlowSpec(mergedSpec),
      baseline_snapshot_ts: baselineSnapshotTs,
      rolled_back_at: null,
      engine_readiness: engineReadiness,
      ui_graph_count: uiGraphs.length,
      execution_mode: effMode,
      max_rounds: Math.max(1, Math.min(15, Number(max_rounds) || 5)),
      stall_seconds: Math.max(5, Math.min(300, Number(stall_seconds) || 20)),
      options: (options && typeof options === 'object' && !Array.isArray(options)) ? options : {},
      params: (params && typeof params === 'object' && !Array.isArray(params)) ? params : {},
      status: 'active', // 'active' | 'verified' | 'partial' | 'stopped' | 'failed'
      current_round: 0,
      last_run_id: '',
      rounds: [],
      baseline_perf: null,
      final_perf: null,
      perf_comparison: null,
      dimension_results: null,
      criteria_checks: [],
      handoff_id: '',
      prompt: '',
      brief_path: '',
      dispatch_message: '',
      final_summary: '',
      created_at: nowIso(),
      finished_at: null,
    });

    if (effExecutor === 'builtin_agent') {
      const tk = await takeoverInBuiltinAgent(session.id, { mode: 'act', auto_run: false });
      if (!tk.ok) {
        session.status = 'failed';
        session.finished_at = nowIso();
        session.final_summary = tk.error || '内置 Agent 启动失败';
        saveSession(session);
        return { ok: false, error: tk.error || '内置 Agent 启动失败', session: getSession(session.id) || session };
      }
      return {
        ok: true,
        session: tk.session,
        agent_session: tk.agent_session,
        takeover_prompt: tk.takeover_prompt,
      };
    }

    if (auto_dispatch && agentBridge) {
      const modeTitlePrefix = effReviewMode === 'unblock'
        ? '极速修通'
        : (effReviewMode === 'speed' ? '实机提速优化' : '全面四维实机验收');
      const task = await agentBridge.createHandoff({
        kind: 'live_debug',
        title: `${modeTitlePrefix}：${flow.name}`,
        project: flow.project || 'global',
        flow_id: flow.id,
        goal: session.goal,
        debug_session: session,
        engine_readiness: engineReadiness,
        ui_graphs: uiGraphs,
      });
      session.handoff_id = task.id;
      session.prompt = task.prompt || '';
      session.brief_path = task.brief_path || '';
      const dRes = await agentBridge.dispatchHandoff(task.id, {
        delivery: delivery || undefined,
        agent_id: agent_id || undefined,
        hwnd: hwnd || 0,
        auto_submit,
      });
      session.dispatch_message = dRes.message || dRes.error || '';
      saveSession(session);
    }

    return { ok: true, session: getSession(session.id) || session };
  }

  function recordRound(sessionId, payload = {}) {
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: `实机调试会话不存在: ${sessionId}` };

    const roundNum = (session.rounds?.length || 0) + 1;
    const runId = String(payload.run_id || '');
    const perfProf = (runId && runner && typeof runner.getRunPerfProfile === 'function')
      ? compactPerfFromProfile(runner.getRunPerfProfile(runId))
      : null;

    const allowedCat = new Set(['bugfix', 'strategy_alignment', 'speed_opt', 'robustness', 'verified']);
    const rawCat = String(payload.category || '').trim().toLowerCase();
    const category = allowedCat.has(rawCat)
      ? rawCat
      : (payload.outcome === 'verified' ? 'verified' : 'bugfix');

    const entry = {
      round: roundNum,
      run_id: runId,
      outcome: String(payload.outcome || 'fixed'), // 'verified' | 'fixed' | 'stalled' | 'failed' | 'no_fix'
      category,
      root_cause_node: String(payload.root_cause_node || ''),
      diagnosis: String(payload.diagnosis || '').trim(),
      fix_summary: String(payload.fix_summary || '').trim(),
      touched_flows: Array.isArray(payload.touched_flows) ? payload.touched_flows.map(String) : [],
      perf_summary: perfProf,
      ts: nowIso(),
    };
    session.rounds = [...(session.rounds || []), entry];
    session.current_round = roundNum;
    if (entry.run_id) session.last_run_id = entry.run_id;
    if (perfProf) {
      const curHealthy = isPerfHealthy(perfProf, entry.outcome);
      const tagged = { ...perfProf, healthy: curHealthy };
      if (!session.baseline_perf) {
        session.baseline_perf = tagged;
      } else if (!isPerfHealthy(session.baseline_perf) && curHealthy) {
        // GAP-72: Promote the first healthy run to baseline_perf so an early crash never skews speedup metrics
        if (!session.first_unhealthy_perf) session.first_unhealthy_perf = session.baseline_perf;
        session.baseline_perf = tagged;
      }
      session.final_perf = tagged;
      session.perf_comparison = computePerfComparison(session.baseline_perf, session.final_perf);
    }

    const budgetExhausted = roundNum >= session.max_rounds && entry.outcome !== 'verified';
    if (entry.outcome === 'verified') {
      session.status = 'verified';
      session.finished_at = nowIso();
      session.final_summary = entry.diagnosis || `第 ${roundNum} 轮实机运行验收通过`;
    }
    const saved = saveSession(session);
    return {
      ok: true,
      session: saved,
      round: entry,
      rounds_remaining: Math.max(0, saved.max_rounds - roundNum),
      budget_exhausted: budgetExhausted,
    };
  }

  function completeSession(sessionId, {
    status = 'verified',
    summary = '',
    final_run_id = '',
    dimension_results = null,
    criteria_checks = null,
    perf_comparison = null,
  } = {}) {
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: `实机调试会话不存在: ${sessionId}` };
    const allowed = new Set(['verified', 'partial', 'stopped', 'failed']);
    session.status = allowed.has(status) ? status : 'verified';
    session.final_summary = String(summary || session.final_summary || '实机盯屏自愈会话已结束').trim();
    if (final_run_id) {
      session.last_run_id = String(final_run_id);
      if (runner && typeof runner.getRunPerfProfile === 'function') {
        const fp = compactPerfFromProfile(runner.getRunPerfProfile(session.last_run_id));
        if (fp) {
          const curHealthy = isPerfHealthy(fp, session.status);
          const tagged = { ...fp, healthy: curHealthy };
          if (!session.baseline_perf) {
            session.baseline_perf = tagged;
          } else if (!isPerfHealthy(session.baseline_perf) && curHealthy) {
            if (!session.first_unhealthy_perf) session.first_unhealthy_perf = session.baseline_perf;
            session.baseline_perf = tagged;
          }
          session.final_perf = tagged;
        }
      }
    }
    const normDims = normalizeDimensionResults(dimension_results);
    if (normDims) session.dimension_results = normDims;
    const normCrit = normalizeCriteriaChecks(criteria_checks);
    if (normCrit.length) session.criteria_checks = normCrit;
    const comp = computePerfComparison(session.baseline_perf, session.final_perf, perf_comparison);
    if (comp) session.perf_comparison = comp;

    session.finished_at = nowIso();
    const saved = saveSession(session);

    if (saved.handoff_id && agentBridge) {
      try {
        agentBridge.completeTask(saved.handoff_id, {
          summary: `[${saved.status} · ${saved.review_mode || 'full'} · 共 ${saved.rounds.length} 轮] ${saved.final_summary}`,
          status: saved.status === 'failed' ? 'error' : 'completed',
        });
      } catch { /* ignore */ }
    }
    return { ok: true, session: saved };
  }

  async function stopSession(sessionId) {
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: `实机调试会话不存在: ${sessionId}` };
    if (session.last_run_id && runner) {
      try { await runner.stop(session.last_run_id); } catch { /* ignore */ }
    }
    return completeSession(sessionId, {
      status: 'stopped',
      summary: '用户手动停止了实机盯屏自愈会话',
    });
  }

  async function rollbackSession(sessionId) {
    const session = getSession(sessionId);
    if (!session) return { ok: false, error: `实机调试会话不存在: ${sessionId}` };
    if (!session.baseline_snapshot_ts) {
      return { ok: false, error: '该会话未记录调试前基线快照时间戳（可在编辑器「历史版本」手动恢复）' };
    }
    const restored = await storage.restoreHistory(session.flow_id, session.baseline_snapshot_ts);
    if (!restored) {
      return { ok: false, error: `基线快照不存在或已被轮转清理: ${session.baseline_snapshot_ts}` };
    }
    session.rolled_back_at = nowIso();
    const saved = saveSession(session);
    broadcast?.({ type: 'flow_updated', flow_id: restored.id, source: 'restore' });
    broadcast?.({ type: 'library_updated', source: 'restore' });
    return { ok: true, session: saved, flow_id: restored.id, snapshot_ts: session.baseline_snapshot_ts };
  }

  function deleteSession(sessionId) {
    const fp = sessionPath(sessionId);
    if (!fs.existsSync(fp)) return false;
    try { fs.unlinkSync(fp); } catch { return false; }
    broadcast?.({ type: 'live_debug_updated', session_id: sessionId, deleted: true });
    return true;
  }

  function cleanupSessions({ keepActive = true } = {}) {
    reapStaleSessions({ silent: true });
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    let deleted = 0;
    for (const f of fs.readdirSync(SESSIONS_DIR)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(SESSIONS_DIR, f);
      try {
        const s = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (keepActive && s.status === 'active') continue;
        fs.unlinkSync(fp);
        deleted += 1;
      } catch { /* ignore */ }
    }
    if (deleted > 0) {
      broadcast?.({ type: 'live_debug_updated', cleaned: deleted });
    }
    return { ok: true, deleted };
  }

  return {
    startSession,
    getSession,
    listSessions,
    recordRound,
    completeSession,
    stopSession,
    rollbackSession,
    deleteSession,
    cleanupSessions,
    reapStaleSessions,
    takeoverInBuiltinAgent,
    shutdown: () => {},
  };
}

module.exports = { createLiveDebugManager };
