'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TOOL_SCHEMAS, toolResultText } = require('./tools');
const { nowIso, newId, trimValue } = require('../shared/util');

const MAX_REVIEWS = 200;
const READ_ONLY_TOOL_NAMES = new Set([
  'get_flow', 'list_flows', 'list_node_types', 'list_assets', 'capture_screenshot', 'get_run_report',
]);

const SUPERVISOR_SPECIAL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'propose_change',
      description: '提出针对指定任务流的原子化修复/优化建议（使用 apply_ops 格式）。可调用多次以覆盖前一次建议。',
      parameters: {
        type: 'object',
        properties: {
          flow_id: { type: 'string', description: '需要修改的任务流 ID（可以是主流程或正在卡住的子流程）' },
          summary: { type: 'string', description: '简洁中文修改摘要' },
          ops: {
            type: 'array',
            description: 'apply_ops 操作数组（add_node / update_node / delete_node / connect / delete_edge / set_variable / set_options / set_params / reclassify_config / update_flow）',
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
  return {
    id: flow.id,
    name: flow.name,
    description: flow.description,
    target: flow.target,
    options: flow.options || [],
    option_values: flow.option_values || {},
    params: flow.params || [],
    param_values: flow.param_values || {},
    variables: flow.variables || [],
    nodes: (flow.nodes || []).slice(0, 160).map((n) => ({
      id: n.id, type: n.type, title: n.title || '', values: trimValue(n.values || {}, 160),
    })),
    edges: (flow.edges || []).slice(0, 320).map((e) => ({
      id: e.id, from: `${e.source}.${e.sourceHandle}`, to: `${e.target}.${e.targetHandle}`,
    })),
  };
}

function createSupervisor({ storage, configStore, llm, runner, toolkit, broadcast, dataDir, agentBridge = null }) {
  const REVIEWS_DIR = path.join(path.resolve(dataDir), 'reviews');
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

  function listReviews({ flow_id = '', run_id = '' } = {}) {
    fs.mkdirSync(REVIEWS_DIR, { recursive: true });
    const items = [];
    for (const f of fs.readdirSync(REVIEWS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(REVIEWS_DIR, f), 'utf8'));
        if (flow_id && rec.flow_id !== flow_id) continue;
        if (run_id && rec.run_id !== run_id) continue;
        items.push(rec);
      } catch { /* ignore */ }
    }
    items.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return items;
  }

  function mergedConfig(flow) {
    const globalCfg = configStore.getSupervisorConfig ? configStore.getSupervisorConfig() : {};
    const flowCfg = (flow && flow.supervisor && typeof flow.supervisor === 'object') ? flow.supervisor : {};
    return configStore.sanitizeSupervisor
      ? configStore.sanitizeSupervisor({ ...globalCfg, ...flowCfg })
      : { ...globalCfg, ...flowCfg };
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
    rec.applied = true;
    rec.applied_at = nowIso();
    rec.rejected = false;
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
    const resolvedFlowId = flow_id || active?.flow_id || '';
    const resolvedRunId = run_id || active?.run_id || '';
    if (!resolvedFlowId) {
      return { ok: false, status: 'error', error: '缺少 flow_id，无法发起审查' };
    }

    const flow = await storage.loadFlow(resolvedFlowId);
    if (!flow) {
      return { ok: false, status: 'error', error: `任务流不存在: ${resolvedFlowId}` };
    }
    const cfg = mergedConfig(flow);
    const provider = configStore.getProvider(cfg.provider_id || configStore.loadConfig().assistant?.provider_id || '');
    const useAgent = shouldUseAgentBackend(cfg, provider);

    if (!useAgent && !llm.providerReady(provider)) {
      return { ok: false, status: 'error', error: '尚未配置可用的 AI 模型，且未启用本机 Agent 协作服务' };
    }

    const rec = {
      id: newId('rev_'),
      run_id: resolvedRunId,
      flow_id: resolvedFlowId,
      reason: String(reason || source || 'manual'),
      note: String(note || ''),
      source: String(source || 'manual'),
      mode: cfg.mode,
      backend: useAgent ? 'agent' : 'api',
      status: useAgent ? 'awaiting_agent' : 'running',
      created_at: nowIso(),
      finished_at: null,
      diagnosis: useAgent ? '已打包现场截图、运行日志与任务流上下文，等待本机 Agent 审查并回写结论…' : '',
      severity: 'info',
      decision: 'continue',
      proposal: null,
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
      const runInfo = resolvedRunId ? runner.getRun(resolvedRunId) : null;
      const stats = runInfo?.stats || (resolvedRunId ? runner.getStats(resolvedRunId) : null);
      const execFlowId = stats?.current_exec_flow_id;
      let execSubflow = null;
      if (execFlowId && execFlowId !== resolvedFlowId) {
        try { execSubflow = await storage.loadFlow(execFlowId); } catch { execSubflow = null; }
      }
      const logs = (runInfo?.history || [])
        .filter((e) => e.type === 'log')
        .slice(-80)
        .map((e) => ({ ts: e.ts, level: e.level, node_id: e.node_id, message: e.message }));

      const winTitle = stats?.last_window_title || flow.target?.window_title || '';
      let shot = null;
      try {
        if (typeof runner.captureRunScreenshot === 'function') {
          shot = await runner.captureRunScreenshot(resolvedRunId, {
            includeImage: true,
            windowTitle: winTitle,
            executionMode: runInfo?.execution_mode || '',
          });
        } else if ((runInfo?.input_mode || flow.settings?.input_mode) === 'cdp' && typeof runner.captureCdpScreenshot === 'function') {
          shot = await runner.captureCdpScreenshot(flow);
        } else {
          shot = await runner.captureScreenshot(winTitle, true);
        }
      } catch { shot = null; }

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
          } : null,
          stats,
          logs,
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
          runInfo,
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

        pendingWaiters.set(rec.id, waiterMeta);
        return rec;
      }

      const contextObj = {
        trigger: { reason: rec.reason, note: rec.note, source: rec.source, mode: cfg.mode },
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
        logs,
      };

      const systemPrompt = [
        '你是「妙妙助手（Meo Assistant）」的 AI 运行监督与故障诊断专家。',
        '你的任务是审查正在运行或异常中止的游戏自动化任务流：分析当前画面截图、节点执行轨迹、变量与日志，找出卡住/报错/死循环/识别偏移的根因。',
        '工作规则：',
        '1. 如需查看更多信息，可调用只读工具（get_flow / list_flows / list_node_types / list_assets / capture_screenshot / get_run_report）。',
        '2. 如果发现明确可修复的问题（如超时太短、阈值/容差不合理、遗漏弹窗处理、表达式错误等），调用 propose_change 提交原子化 ops 修改建议。',
        '3. 务必在最后调用 final_report 给出 diagnosis、severity（info/warn/critical）和 decision（continue/retry/pause/stop/restart）。',
        '4. 若画面正常且无需修改，直接调用 final_report(decision="continue")。',
      ].join('\n');

      const userText = `请审查以下任务流运行现场并给出诊断与决策：\n${JSON.stringify(contextObj).slice(0, 28000)}`;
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

      for (let round = 0; round < 12; round += 1) {
        const resp = await llm.chat(provider, conversation, tools, { temperature: 0.2, maxTokens: 3000 });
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

      // Auto-apply proposal in auto mode
      let appliedFix = false;
      if (cfg.mode === 'auto' && rec.proposal && rec.proposal.ops.length) {
        const applyRes = await applyReview(rec.id);
        if (applyRes.ok) {
          appliedFix = true;
          rec.applied = true;
          rec.applied_at = applyRes.review?.applied_at || nowIso();
        }
      }

      // Apply run lifecycle decision if this was an active run and not called inline from a node
      if (resolvedRunId && source !== 'node') {
        const shouldRestart = rec.decision === 'restart' || (appliedFix && cfg.restart_after_fix);
        if (shouldRestart && cfg.mode !== 'observe') {
          const prevOptions = runInfo?.options || {};
          const prevDryRun = !!runInfo?.dry_run;
          await runner.stop(resolvedRunId);
          await runner.start(resolvedFlowId, { dryRun: prevDryRun, force: false, options: prevOptions });
        } else if (rec.decision === 'stop' && cfg.mode !== 'observe') {
          await runner.stop(resolvedRunId);
        } else if (pausedBySupervisor && (rec.decision === 'continue' || rec.decision === 'retry')) {
          runner.resume(resolvedRunId);
        }
      }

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
      // 1. Stall check
      if (cfg.stall_seconds > 0) {
        const stallMs = cfg.stall_seconds * 1000;
        const nodeStuck = stats.current_entered_at && (now - stats.current_entered_at >= stallMs);
        const noExit = stats.last_progress_at && (now - stats.last_progress_at >= stallMs);
        if (nodeStuck || noExit) {
          triggered = await triggerWatchdogReview(active, 'stall', `节点「${stats.current_title || stats.current_node || '未知'}」超过 ${cfg.stall_seconds}s 无进展`);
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

  return {
    review,
    submitReviewResult,
    listReviews,
    getReview,
    applyReview,
    rejectReview,
    checkNow,
    shutdown,
  };
}

module.exports = { createSupervisor };
