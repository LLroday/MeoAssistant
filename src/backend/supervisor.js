'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TOOL_SCHEMAS, toolResultText } = require('./tools');
const { nowIso, newId, trimValue } = require('../shared/util');

const MAX_REVIEWS = 200;
const PENDING_WAITER_TTL_MS = 30 * 60 * 1000; // 30 min auto-expiry for non-node pending waiters
const READ_ONLY_TOOL_NAMES = new Set([
  'get_flow',
  'read_flow_script',
  'list_flows',
  'list_node_types',
  'list_assets',
  'capture_screenshot',
  'get_run_report',
  'get_run_perf',
  'get_ai_status',
  'get_ocr_status',
  'search_project_knowledge',
  'get_project_knowledge',
  'list_ui_graphs',
  'get_ui_graph',
  'validate_ui_graph',
  'inspect_screen_region',
  'test_vision_offline',
  'eval_flow_snippet',
  'list_baseline_benchmarks',
  'compare_run_with_baseline',
  'validate_flow',
]);

const SUPERVISOR_SPECIAL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'propose_change',
      description: '提出针对指定任务流的原子化修复/优化建议（使用 apply_ops 格式，支持蓝图节点操作及 MeoScript 脚本流的 set_script）。可调用多次以覆盖前一次建议。',
      parameters: {
        type: 'object',
        properties: {
          flow_id: { type: 'string', description: '需要修改的任务流 ID（可以是主流程或正在卡住的子流程）' },
          summary: { type: 'string', description: '简洁中文修改摘要' },
          ops: {
            type: 'array',
            description: 'apply_ops 操作数组（set_script / add_node / update_node / delete_node / connect / delete_edge / set_variable / set_options / set_params / reclassify_config / update_flow）',
          },
        },
        required: ['flow_id', 'summary', 'ops'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'final_report',
      description: '提交最终审查诊断报告与执行决策，调用后结束本次审查。',
      parameters: {
        type: 'object',
        properties: {
          diagnosis: { type: 'string', description: '清晰的中文根因分析与结论' },
          severity: { type: 'string', enum: ['info', 'warn', 'critical'], description: '严重程度' },
          decision: {
            type: 'string',
            enum: ['continue', 'retry', 'pause', 'stop', 'restart'],
            description: '对当前运行的决策：continue（继续）/ retry（重试当前步骤）/ pause（保持暂停待人工）/ stop（停止任务）/ restart（重启任务流）',
          },
          knowledge_proposals: {
            type: 'array',
            description: '可选：审查中发现的可沉淀应用机制草案 [{ category, title, detail, verification?, evidence? }]',
          },
          ui_graph_hints: {
            type: 'array',
            description: '可选：排查出的界面路由图异常节点或边线索 [{ project?, graph_id?, screen_id, note? }]',
          },
        },
        required: ['diagnosis', 'severity', 'decision'],
      },
    },
  },
];

function supervisorTools() {
  return [
    ...TOOL_SCHEMAS.filter((t) => READ_ONLY_TOOL_NAMES.has(t.function?.name)),
    ...SUPERVISOR_SPECIAL_TOOLS,
  ];
}

function briefOf(flow) {
  if (!flow) return null;
  const mode = flow.mode === 'script' ? 'script' : 'blueprint';
  const scriptStr = typeof flow.script === 'string' ? flow.script : '';
  return {
    id: flow.id,
    name: flow.name,
    project: flow.project || 'global',
    mode,
    description: flow.description,
    spec: flow.spec || null,
    target: flow.target,
    options: flow.options || [],
    option_values: flow.option_values || {},
    params: flow.params || [],
    param_values: flow.param_values || {},
    variables: flow.variables || [],
    ...(mode === 'script' ? {
      script_length: scriptStr.length,
      script: scriptStr.slice(0, 14000),
      script_truncated: scriptStr.length > 14000,
    } : {}),
    nodes: (flow.nodes || []).slice(0, 160).map((n) => ({
      id: n.id, type: n.type, title: n.title || '', values: trimValue(n.values || {}, 160),
    })),
    edges: (flow.edges || []).slice(0, 320).map((e) => ({
      id: e.id, from: `${e.source}.${e.sourceHandle}`, to: `${e.target}.${e.targetHandle}`,
    })),
  };
}

/**
 * Compute effective stall duration (ms) consistently with runner.watchRun (GAP-47 / GAP-66):
 * MeoScript flows stay inside a single `__script__` node and refresh `last_progress_at` via
 * heartbeat/script_metric events, so stall MUST measure from the MOST RECENT activity signal.
 */
function computeStallMs(stats, startedAt = 0, now = Date.now()) {
  if (!stats || typeof stats !== 'object') return 0;
  const refAt = Math.max(
    Number(stats.current_entered_at || 0),
    Number(stats.last_progress_at || 0),
    Number(stats.last_log_at || 0),
    Number(startedAt || 0),
  );
  if (refAt <= 0) return 0;
  return Math.max(0, Number(now) - refAt);
}

/**
 * Compact line-level unified diff generator for MeoScript review proposals.
 * Uses bounded LCS for small/medium scripts and falls back to prefix/suffix diff for very large files.
 */
function computeLineDiff(beforeText = '', afterText = '', { contextLines = 3, maxOutputLines = 220 } = {}) {
  const a = String(beforeText || '').replace(/\r\n/g, '\n').split('\n');
  const b = String(afterText || '').replace(/\r\n/g, '\n').split('\n');

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < (a.length - prefix)
    && suffix < (b.length - prefix)
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  if (aMid.length === 0 && bMid.length === 0) {
    return { changed: false, added: 0, removed: 0, lines: [], truncated: false };
  }

  const rawOps = [];
  for (let i = 0; i < prefix; i += 1) rawOps.push({ type: 'ctx', lineA: i + 1, lineB: i + 1, text: a[i] });

  if (aMid.length * bMid.length <= 240000) {
    const m = aMid.length;
    const n = bMid.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        rawOps.push({ type: 'ctx', lineA: prefix + i + 1, lineB: prefix + j + 1, text: aMid[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rawOps.push({ type: 'del', lineA: prefix + i + 1, lineB: null, text: aMid[i] });
        i += 1;
      } else {
        rawOps.push({ type: 'add', lineA: null, lineB: prefix + j + 1, text: bMid[j] });
        j += 1;
      }
    }
    while (i < m) {
      rawOps.push({ type: 'del', lineA: prefix + i + 1, lineB: null, text: aMid[i] });
      i += 1;
    }
    while (j < n) {
      rawOps.push({ type: 'add', lineA: null, lineB: prefix + j + 1, text: bMid[j] });
      j += 1;
    }
  } else {
    for (let i = 0; i < aMid.length; i += 1) rawOps.push({ type: 'del', lineA: prefix + i + 1, lineB: null, text: aMid[i] });
    for (let j = 0; j < bMid.length; j += 1) rawOps.push({ type: 'add', lineA: null, lineB: prefix + j + 1, text: bMid[j] });
  }

  for (let s = 0; s < suffix; s += 1) {
    const idxA = a.length - suffix + s;
    const idxB = b.length - suffix + s;
    rawOps.push({ type: 'ctx', lineA: idxA + 1, lineB: idxB + 1, text: a[idxA] });
  }

  // Keep only changed lines +/- contextLines with hunk separators
  const keep = new Uint8Array(rawOps.length);
  let added = 0;
  let removed = 0;
  for (let idx = 0; idx < rawOps.length; idx += 1) {
    if (rawOps[idx].type !== 'ctx') {
      if (rawOps[idx].type === 'add') added += 1;
      else removed += 1;
      const lo = Math.max(0, idx - contextLines);
      const hi = Math.min(rawOps.length - 1, idx + contextLines);
      for (let k = lo; k <= hi; k += 1) keep[k] = 1;
    }
  }

  const lines = [];
  let skipping = false;
  let truncated = false;
  for (let idx = 0; idx < rawOps.length; idx += 1) {
    if (!keep[idx]) {
      skipping = true;
      continue;
    }
    if (skipping && lines.length > 0) {
      lines.push({ type: 'sep', text: '···' });
    }
    skipping = false;
    lines.push(rawOps[idx]);
    if (lines.length >= maxOutputLines) {
      truncated = true;
      break;
    }
  }
  return { changed: true, added, removed, lines, truncated };
}

function normalizeKnowledgeProposals(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x) => x && typeof x === 'object' && (x.title || x.detail))
    .slice(0, 12)
    .map((x) => ({
      category: String(x.category || 'pitfalls').trim(),
      title: String(x.title || '').trim().slice(0, 140),
      detail: String(x.detail || '').trim().slice(0, 2000),
      verification: String(x.verification || 'hypothesis').trim(),
      evidence: String(x.evidence || '').trim().slice(0, 400),
    }))
    .filter((x) => x.title || x.detail);
}

function normalizeUiGraphHints(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x) => x && typeof x === 'object' && (x.screen_id || x.graph_id))
    .slice(0, 12)
    .map((x) => ({
      project: String(x.project || '').trim(),
      graph_id: String(x.graph_id || 'default').trim(),
      screen_id: String(x.screen_id || '').trim(),
      note: String(x.note || '').trim().slice(0, 300),
    }));
}

function createSupervisor({
  storage,
  configStore,
  llm,
  runner,
  toolkit,
  broadcast,
  dataDir,
  agentBridge = null,
  uiGraphStore = null,
  getAssistantController = null,
}) {
  const DATA_DIR = path.resolve(dataDir);
  const REVIEWS_DIR = path.join(DATA_DIR, 'reviews');
  const RUNS_DIR = path.join(DATA_DIR, 'runs');
  fs.mkdirSync(REVIEWS_DIR, { recursive: true });

  const runTracking = new Map(); // runId -> { count, lastReviewAt, inFlight }
  const pendingWaiters = new Map(); // reviewId -> { resolve, timer, pausedBySupervisor, resolvedRunId, resolvedFlowId, cfg, source, runInfo }
  let watchdogTimer = null;
  let unsubEvent = null;

  function reviewPath(id) {
    const clean = String(id || '').replace(/[^A-Za-z0-9_.-]/g, '');
    return path.join(REVIEWS_DIR, `${clean}.json`);
  }

  function saveRecord(rec) {
    fs.mkdirSync(REVIEWS_DIR, { recursive: true });
    const fp = reviewPath(rec.id);
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    pruneReviews();
    broadcast?.({ type: 'review_updated', review: rec });
    return rec;
  }

  function pruneReviews() {
    try {
      const files = fs.readdirSync(REVIEWS_DIR)
        .filter((f) => f.endsWith('.json'))
        .map((f) => ({ f, mtime: fs.statSync(path.join(REVIEWS_DIR, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (files.length > MAX_REVIEWS) {
        for (const item of files.slice(MAX_REVIEWS)) {
          try { fs.unlinkSync(path.join(REVIEWS_DIR, item.f)); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  function getReview(id) {
    const fp = reviewPath(id);
    if (!fs.existsSync(fp)) return null;
    try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
  }

  function listReviews({ flow_id = '', run_id = '', project = '', status = '' } = {}) {
    fs.mkdirSync(REVIEWS_DIR, { recursive: true });
    const items = [];
    for (const f of fs.readdirSync(REVIEWS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(REVIEWS_DIR, f), 'utf8'));
        if (flow_id && rec.flow_id !== flow_id) continue;
        if (run_id && rec.run_id !== run_id) continue;
        if (project && project !== 'all' && (rec.project || 'global') !== project) continue;
        if (status && status !== 'all' && rec.status !== status) continue;
        items.push(rec);
      } catch { /* ignore */ }
    }
    items.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return items;
  }

  function loadPersistedRunReport(runId) {
    const clean = String(runId || '').replace(/[^A-Za-z0-9_.-]/g, '');
    if (!clean) return null;
    const fp = path.join(RUNS_DIR, clean, 'report.json');
    if (!fs.existsSync(fp)) return null;
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch {
      return null;
    }
  }

  function mergedConfig(flow) {
    const globalCfg = configStore.getSupervisorConfig ? configStore.getSupervisorConfig() : {};
    const flowCfg = (flow && flow.supervisor && typeof flow.supervisor === 'object') ? flow.supervisor : {};
    return configStore.sanitizeSupervisor
      ? configStore.sanitizeSupervisor({ ...globalCfg, ...flowCfg })
      : { ...globalCfg, ...flowCfg };
  }

  async function previewProposalDiff(reviewId) {
    const rec = getReview(reviewId);
    if (!rec) return { ok: false, error: `审查记录不存在: ${reviewId}` };
    const ops = Array.isArray(rec.proposal?.ops) ? rec.proposal.ops : [];
    const targetFlowId = rec.proposal?.flow_id || rec.flow_id;
    const flow = targetFlowId ? await storage.loadFlow(targetFlowId).catch(() => null) : null;
    const scriptDiffs = [];
    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i];
      const kind = String(op?.op || op?.type || '');
      if (kind === 'set_script' && typeof op.script === 'string') {
        const diff = computeLineDiff(flow?.script || '', op.script);
        scriptDiffs.push({
          op_index: i,
          flow_id: targetFlowId,
          flow_name: flow?.name || targetFlowId,
          ...diff,
        });
      }
    }
    return {
      ok: true,
      review_id: rec.id,
      flow_id: targetFlowId,
      ops_count: ops.length,
      script_diffs: scriptDiffs,
    };
  }

  async function applyReview(reviewId) {
    const rec = getReview(reviewId);
    if (!rec) return { ok: false, error: `审查记录不存在: ${reviewId}` };
    if (!rec.proposal || !Array.isArray(rec.proposal.ops) || !rec.proposal.ops.length) {
      return { ok: false, error: '该审查记录没有可应用的修改建议' };
    }
    const targetFlowId = rec.proposal.flow_id || rec.flow_id;
    const res = await toolkit.runTool('apply_ops', {
      flow_id: targetFlowId,
      ops: rec.proposal.ops,
      reason: `AI 监督修复: ${rec.proposal.summary || rec.reason || rec.id}`,
      _source: 'supervisor',
    });
    if (!res.ok) return res;
    let snapshotTs = '';
    try {
      const hist = await storage.listHistory(targetFlowId);
      snapshotTs = hist?.[0]?.ts || '';
    } catch { /* ignore */ }
    rec.applied = true;
    rec.applied_at = nowIso();
    rec.rejected = false;
    if (snapshotTs) rec.pre_apply_snapshot_ts = snapshotTs;
    if (res.validation) rec.apply_validation = res.validation;
    saveRecord(rec);
    return { ok: true, review: rec, result: res };
  }

  function rejectReview(reviewId) {
    const rec = getReview(reviewId);
    if (!rec) return { ok: false, error: `审查记录不存在: ${reviewId}` };
    rec.rejected = true;
    saveRecord(rec);
    return { ok: true, review: rec };
  }

  function cancelReview(reviewId, reason = '用户已取消等待审查') {
    const rec = getReview(reviewId);
    if (!rec) return { ok: false, error: `审查记录不存在: ${reviewId}` };
    const waiter = pendingWaiters.get(rec.id);
    if (waiter) {
      pendingWaiters.delete(rec.id);
      if (waiter.timer) clearTimeout(waiter.timer);
    }
    if (rec.paused_by_supervisor && rec.run_id) {
      try { runner.resume?.(rec.run_id); } catch { /* ignore */ }
      rec.paused_by_supervisor = false;
    }
    if (rec.status === 'awaiting_agent' || rec.status === 'running') {
      rec.status = 'cancelled';
      rec.finished_at = nowIso();
      rec.diagnosis = String(reason || '已取消等待审查');
      saveRecord(rec);
    }
    if (rec.handoff_id && agentBridge) {
      try {
        agentBridge.completeTask(rec.handoff_id, { summary: rec.diagnosis, status: 'cancelled' });
      } catch { /* ignore */ }
    }
    if (waiter && typeof waiter.resolve === 'function') {
      try { waiter.resolve(rec); } catch { /* ignore */ }
    }
    return { ok: true, review: rec };
  }

  function deleteReview(reviewId) {
    const fp = reviewPath(reviewId);
    if (!fs.existsSync(fp)) return { ok: false, error: `审查记录不存在: ${reviewId}` };
    const rec = getReview(reviewId);
    if (rec && (rec.status === 'awaiting_agent' || rec.status === 'running')) {
      cancelReview(reviewId, '记录已删除');
    }
    try { fs.unlinkSync(fp); } catch { /* ignore */ }
    broadcast?.({ type: 'review_updated', deleted_id: reviewId });
    return { ok: true, deleted: reviewId };
  }

  function cleanupReviews({ keepActive = true } = {}) {
    fs.mkdirSync(REVIEWS_DIR, { recursive: true });
    let deleted = 0;
    for (const f of fs.readdirSync(REVIEWS_DIR)) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(REVIEWS_DIR, f);
      try {
        const rec = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (keepActive && (rec.status === 'awaiting_agent' || rec.status === 'running')) continue;
        fs.unlinkSync(fp);
        deleted += 1;
      } catch { /* ignore */ }
    }
    if (deleted > 0) broadcast?.({ type: 'review_updated', cleaned: deleted });
    return { ok: true, deleted };
  }

  function shouldUseAgentBackend(cfg, provider) {
    if (!agentBridge) return false;
    if (cfg.backend === 'agent') return true;
    if (cfg.backend === 'api') return false;
    const bridgeCfg = configStore.getAgentBridgeConfig ? configStore.getAgentBridgeConfig() : { mode: 'local_agent' };
    if (bridgeCfg.mode === 'local_agent') return true;
    return !llm.providerReady(provider);
  }

  async function finalizeRunLifecycle(rec, { resolvedRunId, resolvedFlowId, source, cfg, pausedBySupervisor, runInfo }) {
    let appliedFix = false;
    if (cfg.mode === 'auto' && rec.proposal && Array.isArray(rec.proposal.ops) && rec.proposal.ops.length && !rec.applied) {
      const applyRes = await applyReview(rec.id);
      if (applyRes.ok) {
        appliedFix = true;
        rec.applied = true;
        rec.applied_at = applyRes.review?.applied_at || nowIso();
      }
    }
    if (resolvedRunId && source !== 'node') {
      const shouldRestart = rec.decision === 'restart' || (appliedFix && cfg.restart_after_fix);
      if (shouldRestart && cfg.mode !== 'observe') {
        const prevOptions = runInfo?.options || {};
        const prevParams = runInfo?.params || {};
        const prevDryRun = !!runInfo?.dry_run;
        const prevExecMode = runInfo?.execution_mode || '';
        const prevInputMode = runInfo?.input_mode || '';
        await runner.stop(resolvedRunId);
        await runner.start(resolvedFlowId, {
          dryRun: prevDryRun,
          force: false,
          executionMode: prevExecMode,
          inputMode: prevInputMode,
          options: prevOptions,
          params: prevParams,
        });
      } else if (rec.decision === 'stop' && cfg.mode !== 'observe') {
        await runner.stop(resolvedRunId);
      } else if (pausedBySupervisor && (rec.decision === 'continue' || rec.decision === 'retry')) {
        runner.resume(resolvedRunId);
      }
    }
  }

  async function submitReviewResult(reviewId, payload = {}) {
    const rec = getReview(reviewId);
    if (!rec) return { ok: false, error: `审查记录不存在: ${reviewId}` };

    const p = payload || {};
    rec.diagnosis = String(p.diagnosis || '本机 Agent 已完成审查').trim();
    rec.severity = ['info', 'warn', 'critical'].includes(p.severity) ? p.severity : 'info';
    rec.decision = ['continue', 'retry', 'pause', 'stop', 'restart'].includes(p.decision) ? p.decision : 'continue';
    if (p.proposal && typeof p.proposal === 'object' && Array.isArray(p.proposal.ops) && p.proposal.ops.length) {
      rec.proposal = {
        flow_id: String(p.proposal.flow_id || rec.flow_id),
        summary: String(p.proposal.summary || '本机 Agent 建议修改'),
        ops: p.proposal.ops,
      };
    }
    const knProps = normalizeKnowledgeProposals(p.knowledge_proposals);
    if (knProps.length > 0) rec.knowledge_proposals = knProps;
    const ugHints = normalizeUiGraphHints(p.ui_graph_hints);
    if (ugHints.length > 0) rec.ui_graph_hints = ugHints;
    if (p.agent_name) rec.agent_name = String(p.agent_name).trim();
    rec.status = 'done';
    rec.finished_at = nowIso();
    saveRecord(rec);

    if (rec.handoff_id && agentBridge) {
      try {
        agentBridge.completeTask(rec.handoff_id, {
          summary: `[${rec.severity} · ${rec.decision}] ${rec.diagnosis}`,
          status: 'completed',
        });
      } catch { /* ignore */ }
    }

    const waiter = pendingWaiters.get(rec.id);
    if (waiter) {
      pendingWaiters.delete(rec.id);
      if (waiter.timer) clearTimeout(waiter.timer);
      await finalizeRunLifecycle(rec, waiter);
      if (typeof waiter.resolve === 'function') waiter.resolve(rec);
    } else if (rec.flow_id) {
      const flow = await storage.loadFlow(rec.flow_id).catch(() => null);
      const cfg = mergedConfig(flow);
      const runInfo = rec.run_id ? runner.getRun(rec.run_id) : null;
      await finalizeRunLifecycle(rec, {
        resolvedRunId: rec.run_id || '',
        resolvedFlowId: rec.flow_id,
        source: rec.source || 'manual',
        cfg,
        pausedBySupervisor: Boolean(rec.paused_by_supervisor),
        runInfo,
      });
    }

    return { ok: true, review: getReview(rec.id) || rec };
  }

  async function review({
    run_id = '', flow_id = '', reason = 'manual', note = '', source = 'manual', timeout = 180,
    dispatch = undefined, delivery = '', agent_id = '', hwnd = 0, auto_submit = undefined,
  } = {}) {
    const active = run_id ? runner.getRun(run_id) : runner.getRun('');
    const persistedRun = (!active && run_id) ? loadPersistedRunReport(run_id) : null;
    const resolvedFlowId = flow_id || active?.flow_id || persistedRun?.flow_id || '';
    const resolvedRunId = run_id || active?.run_id || persistedRun?.run_id || '';
    if (!resolvedFlowId) {
      return { ok: false, status: 'error', error: '缺少 flow_id，无法发起审查' };
    }

    const flow = await storage.loadFlow(resolvedFlowId);
    if (!flow) {
      return { ok: false, status: 'error', error: `任务流不存在: ${resolvedFlowId}` };
    }
    const cfg = mergedConfig(flow);
    const assistantCfg = configStore.loadConfig().assistant || {};
    const resolvedProvId = cfg.provider_id || assistantCfg.provider_id || '';
    const resolvedModelId = cfg.model_id || assistantCfg.model_id || '';
    const provider = (typeof configStore.getAssistantProvider === 'function'
      ? configStore.getAssistantProvider(resolvedProvId, resolvedModelId)
      : null) || configStore.getProvider(resolvedProvId);
    const useAgent = shouldUseAgentBackend(cfg, provider);

    if (!useAgent && !llm.providerReady(provider)) {
      return { ok: false, status: 'error', error: '尚未配置可用的 AI 模型，且未启用本机 Agent 协作服务' };
    }

    const rec = {
      id: newId('rev_'),
      run_id: resolvedRunId,
      flow_id: resolvedFlowId,
      flow_name: flow.name || resolvedFlowId,
      flow_mode: flow.mode === 'script' ? 'script' : 'blueprint',
      project: flow.project || 'global',
      reason: String(reason || source || 'manual'),
      note: String(note || ''),
      source: String(source || 'manual'),
      mode: cfg.mode,
      backend: useAgent ? 'agent' : 'api',
      status: useAgent ? 'awaiting_agent' : 'running',
      created_at: nowIso(),
      finished_at: null,
      diagnosis: useAgent ? '已打包现场截图、运行日志与引擎状态上下文，等待本机 Agent 审查并回写结论…' : '',
      severity: 'info',
      decision: 'continue',
      proposal: null,
      knowledge_proposals: [],
      ui_graph_hints: [],
      screenshot_url: '',
      engine_readiness: null,
      perf_summary: null,
      handoff_id: '',
      paused_by_supervisor: false,
      applied: false,
      applied_at: null,
      rejected: false,
    };
    saveRecord(rec);

    let pausedBySupervisor = false;
    const isActiveRun = active && active.run_id === resolvedRunId && active.status === 'running';
    if (isActiveRun && cfg.pause_during_review && cfg.mode !== 'observe' && source !== 'node') {
      pausedBySupervisor = runner.pause(resolvedRunId);
      rec.paused_by_supervisor = pausedBySupervisor;
    }

    try {
      const liveRunInfo = resolvedRunId ? runner.getRun(resolvedRunId) : null;
      const runInfo = liveRunInfo || persistedRun;
      const stats = liveRunInfo?.stats || (resolvedRunId && typeof runner.getStats === 'function' ? runner.getStats(resolvedRunId) : null);
      const perfProfile = (resolvedRunId && typeof runner.getRunPerfProfile === 'function')
        ? (() => { try { const p = runner.getRunPerfProfile(resolvedRunId); return p?.ok ? p : null; } catch { return null; } })()
        : null;
      const execFlowId = stats?.current_exec_flow_id;
      let execSubflow = null;
      if (execFlowId && execFlowId !== resolvedFlowId) {
        try { execSubflow = await storage.loadFlow(execFlowId); } catch { execSubflow = null; }
      }

      // Read logs cleanly from logRing / persisted logs / legacy history
      let logs = [];
      if (Array.isArray(liveRunInfo?.recent_logs) && liveRunInfo.recent_logs.length > 0) {
        logs = liveRunInfo.recent_logs.slice(-80);
      } else if (Array.isArray(persistedRun?.logs) && persistedRun.logs.length > 0) {
        logs = persistedRun.logs.slice(-80);
      } else if (Array.isArray(liveRunInfo?.history)) {
        logs = liveRunInfo.history
          .filter((e) => e.type === 'log' || e.type === 'node_error')
          .slice(-80)
          .map((e) => ({ ts: e.ts, level: e.level || (e.type === 'node_error' ? 'error' : 'info'), node_id: e.node_id, message: e.message || e.error || '' }));
      }
      const keyLogs = Array.isArray(liveRunInfo?.key_logs)
        ? liveRunInfo.key_logs.slice(-40)
        : (Array.isArray(persistedRun?.key_logs) ? persistedRun.key_logs.slice(-40) : []);

      // Gather engine readiness & project UI graphs summary (fail-soft)
      let engineReadiness = null;
      if (typeof runner.healthInfo === 'function') {
        try {
          const h = await runner.healthInfo();
          if (h?.readiness) engineReadiness = h.readiness;
        } catch { /* ignore */ }
      }
      const uiGraphs = uiGraphStore && typeof uiGraphStore.list === 'function'
        ? (() => { try { return uiGraphStore.list({ project: flow.project || 'global' }); } catch { return []; } })()
        : [];

      // Capture live screenshot (only if active/manual on live desktop; for historical runs, also pull latest run artifact screenshot)
      const winTitle = stats?.last_window_title || (flow.target?.window_title && !String(flow.target.window_title).startsWith('=') ? flow.target.window_title : '') || '';
      let shot = null;
      const runArtifacts = Array.isArray(persistedRun?.artifacts)
        ? persistedRun.artifacts
        : (resolvedRunId && typeof runner.getArtifacts === 'function' ? (runner.getArtifacts(resolvedRunId) || []) : []);

      if (!persistedRun || isActiveRun) {
        try {
          if (typeof runner.captureRunScreenshot === 'function') {
            shot = await runner.captureRunScreenshot(resolvedRunId, {
              includeImage: true,
              windowTitle: winTitle,
              executionMode: liveRunInfo?.execution_mode || '',
            });
          } else if ((liveRunInfo?.input_mode || flow.settings?.input_mode) === 'cdp' && typeof runner.captureCdpScreenshot === 'function') {
            shot = await runner.captureCdpScreenshot(flow);
          } else if (typeof runner.captureScreenshot === 'function') {
            shot = await runner.captureScreenshot(winTitle, true);
          }
        } catch { shot = null; }
      }

      // Save review screenshot for UI preview (or reuse latest image artifact from historical run)
      if (shot?.ok && shot.image_base64 && typeof storage.saveCaptureBase64 === 'function') {
        try {
          const savedCap = await storage.saveCaptureBase64(shot.image_base64, `rev_${rec.id}.jpg`);
          rec.screenshot_url = savedCap.url || '';
        } catch { /* ignore */ }
      } else if (runArtifacts.length > 0) {
        const lastImgArt = [...runArtifacts].reverse().find((a) => a && (a.url || a.image_url) && /\.(png|jpg|jpeg|webp)$/i.test(String(a.url || a.image_url || a.file || '')));
        if (lastImgArt) rec.screenshot_url = lastImgArt.url || lastImgArt.image_url || '';
      }
      rec.engine_readiness = engineReadiness ? {
        status: engineReadiness.status,
        ocr_effective_backend: engineReadiness.ocr_effective_backend,
        vision_effective_backend: engineReadiness.vision_effective_backend,
        degradations: engineReadiness.degradations || [],
      } : null;
      rec.perf_summary = perfProfile ? {
        elapsed_ms: perfProfile.elapsed_ms,
        delay_share_pct: perfProfile.delay_share_pct,
        vision_share_pct: perfProfile.vision_share_pct,
        failed_steps: perfProfile.failed_steps,
        top_slow_nodes: (perfProfile.top_slow_nodes || []).slice(0, 5),
        bottleneck_hints: (perfProfile.bottleneck_hints || []).slice(0, 4),
        ...(perfProfile.script_breakdown ? { script_breakdown: perfProfile.script_breakdown } : {}),
      } : null;
      saveRecord(rec);

      if (useAgent && agentBridge) {
        const task = await agentBridge.createHandoff({
          kind: 'runtime_review',
          title: `${flow.name} · ${rec.reason}`,
          project: flow.project || 'global',
          flow_id: resolvedFlowId,
          review_id: rec.id,
          review: rec,
          subflow_brief: execSubflow ? briefOf(execSubflow) : null,
          run_info: runInfo ? {
            run_id: runInfo.run_id,
            status: runInfo.status,
            steps: runInfo.steps,
            error: runInfo.error,
            options: runInfo.options,
            variables: runInfo.variables,
            current_node: runInfo.current_node,
            title: runInfo.title,
            historical: Boolean(persistedRun && !liveRunInfo),
          } : null,
          stats,
          perf_summary: rec.perf_summary,
          engine_readiness: rec.engine_readiness,
          ui_graphs: uiGraphs,
          logs,
          key_logs: keyLogs,
          artifacts: runArtifacts.slice(-10),
          screenshot_base64: shot?.ok ? shot.image_base64 : '',
          screenshot_mime: shot?.mime || 'image/jpeg',
        });

        rec.handoff_id = task.id;
        rec.brief_path = task.brief_path;
        rec.prompt = task.prompt;
        saveRecord(rec);

        const bridgeCfg = configStore.getAgentBridgeConfig ? configStore.getAgentBridgeConfig() : {};
        if (bridgeCfg.notify_on_review !== false) {
          void runner.beep?.();
        }

        const shouldAutoDispatch = dispatch !== undefined
          ? Boolean(dispatch)
          : (source === 'manual' ? false : Boolean(bridgeCfg.auto_dispatch_review));

        if (shouldAutoDispatch) {
          const dRes = await agentBridge.dispatchHandoff(task.id, {
            delivery: delivery || bridgeCfg.default_delivery || 'mcp_queue',
            agent_id,
            hwnd,
            auto_submit,
          });
          rec.dispatch_message = dRes.message || dRes.error || '';
          saveRecord(rec);
        } else if (source !== 'manual') {
          await agentBridge.dispatchHandoff(task.id, { delivery: 'mcp_queue' });
        }

        const waiterMeta = {
          pausedBySupervisor,
          resolvedRunId,
          resolvedFlowId,
          cfg,
          source,
          runInfo: liveRunInfo || runInfo,
          resolve: null,
          timer: null,
        };

        if (source === 'node') {
          const waitMs = Math.max(15000, Math.min(600000, Number(timeout || 180) * 1000));
          return await new Promise((resolve) => {
            waiterMeta.resolve = resolve;
            waiterMeta.timer = setTimeout(() => {
              if (!pendingWaiters.has(rec.id)) return;
              pendingWaiters.delete(rec.id);
              const cur = getReview(rec.id) || rec;
              if (cur.status === 'awaiting_agent') {
                cur.status = 'error';
                cur.finished_at = nowIso();
                cur.diagnosis = `等待本机 Agent 审查超时（${Math.round(waitMs / 1000)}s），可通过 MCP submit_review_result 继续处理`;
                saveRecord(cur);
              }
              resolve(cur);
            }, waitMs);
            waiterMeta.timer.unref?.();
            pendingWaiters.set(rec.id, waiterMeta);
          });
        }

        // Non-node awaiting_agent waiters auto-expire after TTL to prevent memory leaks & permanently stuck pauses
        waiterMeta.timer = setTimeout(() => {
          if (!pendingWaiters.has(rec.id)) return;
          pendingWaiters.delete(rec.id);
        }, PENDING_WAITER_TTL_MS);
        waiterMeta.timer.unref?.();
        pendingWaiters.set(rec.id, waiterMeta);
        return rec;
      }

      const contextObj = {
        trigger: { reason: rec.reason, note: rec.note, source: rec.source, mode: cfg.mode },
        engine_readiness: rec.engine_readiness,
        ui_graphs: uiGraphs.map((g) => ({ id: g.id, name: g.name, screen_count: g.screen_count, edge_count: g.edge_count })),
        flow: briefOf(flow),
        executing_subflow: execSubflow ? briefOf(execSubflow) : null,
        run: runInfo ? {
          run_id: runInfo.run_id,
          status: runInfo.status,
          steps: runInfo.steps,
          error: runInfo.error,
          options: runInfo.options,
          variables: runInfo.variables,
          current_node: runInfo.current_node,
          title: runInfo.title,
        } : null,
        stats,
        perf_summary: rec.perf_summary,
        key_logs: keyLogs,
        logs,
      };

      const systemPrompt = [
        '你是「妙妙助手（Meo Assistant）」的 AI 运行监督与故障诊断专家。',
        '你的任务是审查正在运行或异常中止的自动化任务流：分析现场截图、引擎满血状态、性能画像、脚本/蓝图代码、变量与日志，找出卡住/报错/死循环/识别偏移的根因。',
        '工作规则：',
        '1. 先检查 engine_readiness 是否存在降级（如 WinRT 降级或权限拦截），避免误判为脚本 bug。',
        '2. 如需查看更多信息，可调用只读工具（get_flow / get_run_perf / search_project_knowledge / get_ui_graph / inspect_screen_region / capture_screenshot / validate_flow 等）。',
        '3. 针对蓝图流用节点 ops，针对 MeoScript 脚本流（mode="script"）用 set_script 提交修复建议（propose_change）。',
        '4. 务必在最后调用 final_report 给出 diagnosis、severity（info/warn/critical）和 decision（continue/retry/pause/stop/restart）；如发现新机制或界面图问题可附带 knowledge_proposals / ui_graph_hints。',
        '5. 若画面正常且无需修改，直接调用 final_report(decision="continue")。',
      ].join('\n');

      const userText = `请审查以下任务流运行现场并给出诊断与决策：\n${JSON.stringify(contextObj).slice(0, 32000)}`;
      const userContent = (shot && shot.ok && shot.image_base64)
        ? [
          { type: 'text', text: userText },
          { type: 'image', mime: shot.mime || 'image/jpeg', data: shot.image_base64 },
        ]
        : userText;

      const conversation = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ];
      const tools = supervisorTools();
      let finalized = false;

      const isReasoning = Boolean(provider?.reasoning || provider?.default_effort);
      const reviewMaxTokens = isReasoning
        ? Math.min(32768, Math.max(16384, Number(provider?.max_output_tokens || 16384)))
        : 4096;

      for (let round = 0; round < 12; round += 1) {
        const resp = await llm.chat(provider, conversation, tools, {
          ...(isReasoning ? {} : { temperature: 0.2 }),
          ...(provider?.default_effort ? { reasoningEffort: provider.default_effort } : {}),
          maxTokens: reviewMaxTokens,
        });
        if (resp.error) {
          throw new Error(resp.error);
        }
        const text = String(resp.text || '').trim();
        const calls = resp.tool_calls || [];
        if (!calls.length) {
          if (!rec.diagnosis) rec.diagnosis = text || 'AI 审查完成（未调用 final_report）';
          break;
        }
        conversation.push({ role: 'assistant', content: text, tool_calls: calls });
        for (const call of calls) {
          const cname = call.name || '';
          const cargs = call.arguments || {};
          let result;
          if (cname === 'propose_change') {
            rec.proposal = {
              flow_id: String(cargs.flow_id || resolvedFlowId),
              summary: String(cargs.summary || 'AI 建议修改'),
              ops: Array.isArray(cargs.ops) ? cargs.ops : [],
            };
            result = { ok: true, recorded: true, ops_count: rec.proposal.ops.length };
          } else if (cname === 'final_report') {
            rec.diagnosis = String(cargs.diagnosis || text || '审查完成');
            rec.severity = ['info', 'warn', 'critical'].includes(cargs.severity) ? cargs.severity : 'info';
            rec.decision = ['continue', 'retry', 'pause', 'stop', 'restart'].includes(cargs.decision) ? cargs.decision : 'continue';
            const knProps = normalizeKnowledgeProposals(cargs.knowledge_proposals);
            if (knProps.length) rec.knowledge_proposals = knProps;
            const ugHints = normalizeUiGraphHints(cargs.ui_graph_hints);
            if (ugHints.length) rec.ui_graph_hints = ugHints;
            finalized = true;
            result = { ok: true, finalized: true };
          } else if (READ_ONLY_TOOL_NAMES.has(cname)) {
            result = await toolkit.runTool(cname, cargs);
          } else {
            result = { ok: false, error: `监督模式不允许直接调用工具: ${cname}` };
          }
          conversation.push({
            role: 'tool',
            tool_call_id: call.id || '',
            name: cname,
            content: toolResultText(result).slice(0, 20000),
          });
        }
        if (finalized) break;
      }

      rec.status = 'done';
      rec.finished_at = nowIso();
      if (!rec.diagnosis) rec.diagnosis = 'AI 监督审查已完成。';
      saveRecord(rec);

      // Unified run lifecycle handler (preserves executionMode, inputMode, params & options on restart!)
      await finalizeRunLifecycle(rec, {
        resolvedRunId,
        resolvedFlowId,
        source,
        cfg,
        pausedBySupervisor,
        runInfo: liveRunInfo || runInfo,
      });

      return rec;
    } catch (e) {
      rec.status = 'error';
      rec.finished_at = nowIso();
      rec.diagnosis = `审查失败：${e.message || String(e)}`;
      rec.severity = 'warn';
      saveRecord(rec);
      if (pausedBySupervisor) {
        try { runner.resume(resolvedRunId); } catch { /* ignore */ }
      }
      return rec;
    }
  }

  async function triggerWatchdogReview(runSummary, reason, note) {
    const rid = runSummary.run_id;
    let track = runTracking.get(rid);
    if (!track) {
      track = { count: 0, lastReviewAt: 0, inFlight: false };
      runTracking.set(rid, track);
    }
    const flow = await storage.loadFlow(runSummary.flow_id);
    if (!flow) return null;
    const cfg = mergedConfig(flow);
    if (!cfg.enabled) return null;
    if (track.inFlight) return null;
    if (track.count >= cfg.max_reviews_per_run) return null;
    const now = Date.now();
    if (reason !== 'failure' && track.lastReviewAt > 0 && now - track.lastReviewAt < cfg.cooldown_seconds * 1000) {
      return null;
    }
    track.inFlight = true;
    track.count += 1;
    track.lastReviewAt = now;
    try {
      return await review({
        run_id: rid,
        flow_id: runSummary.flow_id,
        reason,
        note,
        source: 'watchdog',
      });
    } finally {
      track.inFlight = false;
    }
  }

  async function checkNow() {
    const actives = typeof runner.activeRuns === 'function'
      ? runner.activeRuns().filter((r) => r && r.status === 'running')
      : (() => {
        const a = runner.activeSummary();
        return a && a.status === 'running' ? [a] : [];
      })();
    if (!actives.length) return null;
    let firstTriggered = null;
    for (const active of actives) {
      const stats = runner.getStats(active.run_id);
      if (!stats) continue;
      const flow = await storage.loadFlow(active.flow_id);
      if (!flow) continue;
      const cfg = mergedConfig(flow);
      if (!cfg.enabled) continue;

      const now = Date.now();
      let triggered = null;
      // 1. Stall check (unified with runner.watchRun — respects MeoScript heartbeats & script_metric!)
      if (cfg.stall_seconds > 0) {
        const stallMs = cfg.stall_seconds * 1000;
        const stalledForMs = computeStallMs(stats, active.started_at, now);
        if (stalledForMs >= stallMs) {
          triggered = await triggerWatchdogReview(
            active,
            'stall',
            `节点「${stats.current_title || stats.current_node || '脚本执行'}」已连续 ${Math.round(stalledForMs / 1000)}s 无进展（阈值 ${cfg.stall_seconds}s）`,
          );
        }
      }
      // 2. No progress vars check
      if (!triggered && cfg.no_progress_seconds > 0 && cfg.progress_vars.length > 0) {
        const limitMs = cfg.no_progress_seconds * 1000;
        const latestChange = cfg.progress_vars.reduce((mx, v) => Math.max(mx, stats.var_changed_at?.[v] || active.started_at || 0), active.started_at || 0);
        if (now - latestChange >= limitMs) {
          triggered = await triggerWatchdogReview(active, 'no_progress', `关键变量 [${cfg.progress_vars.join(', ')}] 超过 ${cfg.no_progress_seconds}s 未变化`);
        }
      }
      // 3. Error burst check
      if (!triggered && cfg.error_burst_count > 0) {
        const winMs = Math.max(5, cfg.error_burst_window) * 1000;
        const recentErrors = (stats.error_timestamps || []).filter((t) => now - t <= winMs);
        if (recentErrors.length >= cfg.error_burst_count) {
          triggered = await triggerWatchdogReview(active, 'error_burst', `${cfg.error_burst_window}s 内发生 ${recentErrors.length} 次节点异常`);
        }
      }
      // 4. Periodic check
      if (!triggered && cfg.periodic_minutes > 0) {
        const track = runTracking.get(active.run_id);
        const baseAt = track?.lastReviewAt || active.started_at || now;
        if (now - baseAt >= cfg.periodic_minutes * 60 * 1000) {
          triggered = await triggerWatchdogReview(active, 'periodic', `定时巡检（每 ${cfg.periodic_minutes} 分钟）`);
        }
      }
      if (triggered && !firstTriggered) firstTriggered = triggered;
    }
    return firstTriggered;
  }

  // Listen for failed/error run finishes
  if (typeof runner.onEvent === 'function') {
    unsubEvent = runner.onEvent((event, runObj) => {
      if (event.type === 'run_finished' && ['failed', 'error'].includes(event.status)) {
        const rec = runObj?.record;
        if (!rec) return;
        storage.loadFlow(rec.flow_id).then((flow) => {
          if (!flow) return;
          const cfg = mergedConfig(flow);
          if (cfg.enabled && cfg.on_failure) {
            void triggerWatchdogReview(rec, 'failure', `任务异常结束：${event.error || event.status}`);
          }
        }).catch(() => {});
      }
    });
  }

  watchdogTimer = setInterval(() => { void checkNow(); }, 2000);
  watchdogTimer.unref?.();

  function shutdown() {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (typeof unsubEvent === 'function') {
      unsubEvent();
      unsubEvent = null;
    }
    for (const w of pendingWaiters.values()) {
      if (w.timer) clearTimeout(w.timer);
      if (typeof w.resolve === 'function') {
        try { w.resolve({ ok: false, status: 'error', diagnosis: '服务关闭' }); } catch { /* ignore */ }
      }
    }
    pendingWaiters.clear();
  }

  async function takeoverInBuiltinAgent(reviewId, {
    mode = 'act',
    auto_run = false,
    force_new = false,
    approval_policy = '',
  } = {}) {
    const rec = getReview(reviewId);
    if (!rec) return { ok: false, error: `审查记录不存在: ${reviewId}` };
    const assistant = typeof getAssistantController === 'function' ? getAssistantController() : null;
    if (!assistant || !assistant.sessionStore) {
      return { ok: false, error: '内置 Agent 服务未初始化' };
    }

    const effMode = ['plan', 'act', 'goal'].includes(mode) ? mode : 'act';
    const captureName = rec.screenshot_url
      ? decodeURIComponent(path.basename(String(rec.screenshot_url).split('?')[0]))
      : '';
    const extraImages = captureName
      ? [{ capture_name: captureName, url: rec.screenshot_url, mime: 'image/jpeg', caption: `审查现场截图 (${rec.id})` }]
      : [];

    const persistedRun = rec.run_id ? loadPersistedRunReport(rec.run_id) : null;
    const keyLogs = Array.isArray(persistedRun?.logs)
      ? persistedRun.logs.slice(-25).map((l) => `[${l.level || 'info'}] ${l.message || ''}`).join('\n')
      : '';

    const promptLines = [
      `请接管并深入修复 AI 审查工单 \`${rec.id}\`（目标任务流：\`${rec.flow_id}\`「${rec.flow_name || rec.flow_id}」）。`,
      `- **触发原因**：${rec.reason || rec.source || '异常审查'}${rec.note ? `（备注：${rec.note}）` : ''}`,
      `- **当前诊断摘要**：${rec.diagnosis || '待深度诊断'}`,
    ];
    if (rec.run_id) promptLines.push(`- **关联运行 ID**：\`${rec.run_id}\`（可调用 \`get_run_report\` / \`get_run_perf\` 查阅完整报告）`);
    if (rec.engine_readiness && rec.engine_readiness.status !== 'full_power') {
      promptLines.push(`- **⚠️ 引擎降级告警**：${JSON.stringify(rec.engine_readiness.degradations || rec.engine_readiness.status)}`);
    }
    if (rec.perf_summary) {
      promptLines.push(`- **耗时画像**：总耗时 ${((rec.perf_summary.elapsed_ms || 0) / 1000).toFixed(1)}s，延时占比 ${rec.perf_summary.delay_share_pct || 0}%，失败步数 ${rec.perf_summary.failed_steps || 0}`);
    }
    if (rec.proposal?.ops?.length) {
      promptLines.push(`- **已有初步修改建议**：${rec.proposal.summary || ''}（含 ${rec.proposal.ops.length} 项操作，请结合代码与现场画面复核后再决定采用或重构）`);
    }
    if (keyLogs) {
      promptLines.push('', '近期运行日志：', '```text', keyLogs.slice(0, 3000), '```');
    }
    promptLines.push(
      '',
      '请你：1）用 `read_flow_script` / `get_flow` 与项目知识库定位根因；2）优先用 `patch_flow_script`（或 `apply_ops`）做精准局部修复并过 `validate_flow`（0 error）；3）按需调用 `load_tool_group({ groups: ["live_run", "explore_vision"] })`，结合离线真图 `test_vision_offline` 或实机 `run_flow` + `watch_run(include_screenshot=true)` 验证修通。',
    );
    const takeoverPrompt = promptLines.join('\n');

    let session = (!force_new && rec.agent_session_id)
      ? assistant.sessionStore.getSessionMeta(rec.agent_session_id)
      : null;
    if (!session) {
      const cfg = configStore.loadConfig();
      const assistantCfg = cfg.assistant || {};
      session = assistant.sessionStore.createSession({
        title: `审查接管 · ${rec.flow_name || rec.flow_id}`.slice(0, 36),
        project_id: rec.project || 'global',
        flow_id: rec.flow_id || '',
        mode: effMode,
        approval_policy: approval_policy || assistantCfg.approval_policy || 'auto_read_confirm_exec',
        provider_id: assistantCfg.provider_id || '',
        model_id: assistantCfg.model_id || '',
      });
      rec.agent_session_id = session.id;
      saveRecord(rec);
    }

    let bgStart = null;
    if (auto_run && typeof assistant.startBackgroundTurn === 'function') {
      bgStart = await assistant.startBackgroundTurn({
        sessionId: session.id,
        userMessage: takeoverPrompt,
        flowId: rec.flow_id || '',
        projectId: rec.project || 'global',
        mode: effMode,
        approvalPolicy: approval_policy || '',
        extraImages,
      });
    }

    return {
      ok: true,
      session,
      review: getReview(rec.id) || rec,
      takeover_prompt: takeoverPrompt,
      screenshot_capture_name: captureName,
      started: Boolean(auto_run),
      ...(bgStart ? { run: bgStart } : {}),
    };
  }

  return {
    review,
    takeoverInBuiltinAgent,
    submitReviewResult,
    listReviews,
    getReview,
    previewProposalDiff,
    applyReview,
    rejectReview,
    cancelReview,
    deleteReview,
    cleanupReviews,
    checkNow,
    shutdown,
  };
}

module.exports = {
  createSupervisor,
  briefOf,
  computeStallMs,
  computeLineDiff,
  READ_ONLY_TOOL_NAMES,
};
