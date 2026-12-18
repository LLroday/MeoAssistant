'use strict';

const { MUTATING } = require('./tools');
const { computeLineDiff } = require('./supervisor');
const {
  TOOL_GROUPS,
  FLOW_MUTATING_TOOLS,
  getActiveToolSchemas,
  checkToolPermission,
  toolGroupCatalogPrompt,
} = require('./agent-tools');
const { newId } = require('../shared/util');

const INTERACTION_TIMEOUT_MS = 10 * 60 * 1000;
const NORMAL_SAFETY_MAX_ROUNDS = 250;
// Tools that observe live changing world/run state legitimately repeat with identical args
const STATEFUL_POLL_TOOLS = new Set([
  'capture_screenshot', 'explore_action', 'watch_run', 'get_run', 'run_flow',
  'probe_action_effect', 'list_windows', 'ask_user', 'get_live_debug_session',
]);

function stableToolSignature(name, args) {
  try {
    const keys = args && typeof args === 'object' ? Object.keys(args).sort() : [];
    const norm = {};
    for (const k of keys) norm[k] = args[k];
    return `${name}:${JSON.stringify(norm)}`;
  } catch {
    return `${name}:?`;
  }
}

function trimValue(value, n = 220) {
  if (typeof value === 'string') {
    return value.length <= n ? value : `${value.slice(0, n)}…`;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 16).map((v) => trimValue(v, n));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 24)) {
      if (k === 'image_base64' || k === 'data' || k === '_images') continue;
      out[k] = trimValue(v, n);
    }
    return out;
  }
  return value;
}

function summarizeFlowContext(flow) {
  if (!flow) return '（当前未指定焦点任务流；如需创建新流或修改已有流，请先 list_flows / get_flow）';
  const isScript = flow.mode === 'script';
  const obj = {
    id: flow.id,
    name: flow.name,
    project: flow.project || 'global',
    folder: flow.folder || '',
    kind: flow.kind || 'main',
    mode: isScript ? 'script' : 'blueprint',
    description: flow.description || '',
    spec: flow.spec || null,
    target: flow.target || {},
    options_count: Array.isArray(flow.options) ? flow.options.length : 0,
    params_count: Array.isArray(flow.params) ? flow.params.length : 0,
    ...(isScript
      ? { script_lines: String(flow.script || '').split(/\r?\n/).length }
      : { nodes_count: (flow.nodes || []).length, edges_count: (flow.edges || []).length }),
  };
  return JSON.stringify(obj);
}

function buildSystemPrompt({
  mode = 'act',
  flow = null,
  projects = [],
  currentProjectId = 'global',
  projectKnowledge = [],
  uiGraphs = [],
  activeGroups = [],
  supportsVision = true,
}) {
  const projSummary = (projects || [])
    .slice(0, 20)
    .map((p) => `${p.id}(${p.name}, win="${p.window_title || ''}")`)
    .join('；');

  const verifiedKn = (projectKnowledge || []).filter((k) => k.verification && k.verification !== 'hypothesis');
  const knSummary = projectKnowledge.length
    ? `当前项目已沉淀 **${projectKnowledge.length}** 条知识（已证实 ${verifiedKn.length} 条）。前 8 条标题：${projectKnowledge.slice(0, 8).map((k) => `[${k.category}] ${k.title}`).join('；')}。写脚本/调参数前务必先调用 \`search_project_knowledge\` / \`get_project_knowledge\` 精读！`
    : '当前项目暂无知识库记录；实机确认新机制后请用 `upsert_project_knowledge` 沉淀。';

  const ugSummary = (uiGraphs || []).length
    ? uiGraphs.map((g) => `${g.id}("${g.name}", ${g.screen_count || 0} 界面 / ${g.edge_count || 0} 边)`).join('；')
    : '暂无已录制界面路由图。';

  const modeRule = mode === 'plan'
    ? '【当前模式：规划模式 (Plan · 只读调研)】严禁调用任何修改任务流或操控窗口的工具！你只能查阅代码、知识库、界面图、截图与窗口信息；调研清楚后输出清晰的分步方案与风险点，必要时调用 `ask_user` 澄清不确定的游戏机制，待用户切换到「执行模式 (Act)」或「Goal 模式」再动手实现。'
    : (mode === 'goal'
      ? [
          '【当前模式：🎯 Goal 持久自主模式（无轮次兜底上限 · 持续推进直至目标彻底达成）】',
          '- **绝不半途而废**：系统对本模式不设工具调用轮次上限；只要目标尚未通过严格验收，就必须持续自主拆解、排查、局部修补、复测推进，切忌做完一半停下来询问“是否继续”或把未验证的初稿报成已完成。',
          '- **证据驱动的严格验收**：宣布达成目标前，必须拿出硬核证据（`validate_flow` 0 error、离线正负样本 `test_vision_offline` / 沙盒 `eval_flow_snippet` 通过、或实机 `run_flow` + `watch_run(include_screenshot=true)` 亲眼核对终态截图与日志数据），如实报告任何剩余未验项。',
          '- **遇阻自主诊断换路**：遇到坐标偏差、OCR 变体、界面卡点或脚本报错，立刻切换实机探针/离线批测定位根因，优先用 `patch_flow_script` 精准局部手术修复并复测；仅在必须向用户获取外部业务信息/账号操作或遇到不可绕过的环境权限阻断时才调用 `ask_user`。',
          '- **长程续航与阶段汇报**：长任务触发自动上下文折叠后会保留核心上下文继续执行；每完成一个关键里程碑，可在响应中用 1–2 句话简明汇报进展与下一步。',
        ].join('\n')
      : '【当前模式：执行模式 (Act · 可读写与实机测试)】可以直接创建/修改任务流并调用 `validate_flow` 校验；所有修改都会自动打检查点供用户一键回滚。实机运行/按键探索等操作会按用户权限策略请求放行。');

  return [
    '你是「妙妙助手（Meo Assistant）」的内置桌面自动化架构师与调试 Agent，专精于帮助用户构建、调试和优化 Windows 桌面/游戏自动化任务流（MeoScript 异步脚本与可视化蓝图）。',
    '',
    modeRule,
    '',
    '核心工作原则：',
    '1. **拒绝闭门造车与盲猜**：严禁编造 `meo.*` API、节点属性或未证实的游戏机制/坐标！动笔前先用 `search_sdk` / `get_engine_guide` / `list_recipes` 查精确签名，用 `search_project_knowledge` 查已证实规律，用 `list_ui_graphs` / `get_ui_graph` 复用已有界面路由图；遇到不确定机制时用 `ask_user` 向用户核实或加载 `explore_vision` 组实机取证。',
    '2. **按需加载工具组**：为节省 Token 与提升工具准确率，默认仅加载核心工具。如需实机运行/盯屏/回滚、实机探针切图、界面图编辑、蓝图细粒度节点、自动任务队列或示教录制，先调用 `load_tool_group({ groups: [...] })` 激活对应组。',
    '3. **大脚本优先分段读 + 局部 Patch，离线先测再实机**：查看已有大脚本时先用 `read_flow_script`（支持 `outline_only=true` / `search` / 行号切片），修改已有脚本时强烈优先用 `patch_flow_script` 做精准局部替换（避免整份 `update_flow_script` 截断）；新建脚本流用 `create_script_flow`，蓝图流用 `build_flow` / `apply_ops`（必须通过 `validate_flow` 消除全部 error）。调 OCR / 模板阈值 / 几何解析时，加载 `explore_vision` 组优先使用 `test_vision_offline`（多图正负样本批测）和 `eval_flow_snippet`（只读沙盒试跑）。',
    '4. **严格区分三层数据模型**：`options` 仅放高频运行策略开关（呈现在运行台主卡片）；`params` 放低频校准常量/窗口标题/阈值；`variables` 放运行期状态变量。',
    '5. **实机盯屏闭环**：用户要求实机调试时，加载 `live_run` 工具组，遵循 `run_flow` → `watch_run(include_screenshot=true)` 看图验证 → 发现偏差 15~20s 内及时止损定位修复 → `validate_flow` → 复测；严禁仅凭文本日志盲跑。',
    supportsVision
      ? '6. **视觉能力已启用**：`capture_screenshot`、`watch_run` 等工具返回的画面会直接传入你的视觉视野（系统自动保留最近数张原图并折叠更早截图以控成本）。'
      : '6. **当前为纯文本模型**：工具截图不会作为图片输入，请优先调用 `capture_screenshot(include_ocr=true)` 与 `inspect_screen_region` 获取精确 OCR 文字、坐标和颜色采样数据。',
    '',
    '可按需通过 `load_tool_group` 激活的扩展工具组：',
    toolGroupCatalogPrompt(activeGroups),
    '',
    `当前选中项目：${currentProjectId || 'global'}（全部项目：${projSummary || 'global'}）`,
    `项目知识库：${knSummary}`,
    `项目界面路由图：${ugSummary}`,
    `当前焦点任务流：${summarizeFlowContext(flow)}`,
  ].join('\n');
}

function createAssistantController({
  storage,
  projectStore = null,
  uiGraphStore = null,
  collectionStore = null,
  agentBridge = null,
  configStore,
  llm,
  runner,
  toolkit,
  sessionStore,
  broadcast = null,
}) {
  // Active runs & pending human-in-the-loop interactions keyed by sessionId
  const activeControllers = new Map(); // sessionId -> AbortController
  const pendingInteractions = new Map(); // interactionId -> { sessionId, kind, resolve, timer }
  const sessionApprovals = new Map(); // sessionId -> { tools: Set, categories: Set }
  const backgroundRuns = new Map(); // sessionId -> live state snapshot for MCP/API supervision

  function getSessionApprovals(sessionId) {
    let entry = sessionApprovals.get(sessionId);
    if (!entry) {
      entry = { tools: new Set(), categories: new Set() };
      sessionApprovals.set(sessionId, entry);
    }
    return entry;
  }

  function cancelRun(sessionId) {
    const ctrl = activeControllers.get(sessionId);
    if (ctrl) {
      try { ctrl.abort(new Error('用户已停止本次生成')); } catch { /* ignore */ }
    }
    for (const [iid, item] of pendingInteractions.entries()) {
      if (item.sessionId === sessionId) {
        pendingInteractions.delete(iid);
        if (item.timer) clearTimeout(item.timer);
        try { item.resolve({ cancelled: true }); } catch { /* ignore */ }
      }
    }
    return { ok: true, aborted: Boolean(ctrl) };
  }

  function respondToInteraction(sessionId, payload = {}) {
    const iid = String(payload.interaction_id || '').trim();
    let entry = iid ? pendingInteractions.get(iid) : null;
    if (!entry && sessionId) {
      for (const [k, v] of pendingInteractions.entries()) {
        if (v.sessionId === sessionId) {
          entry = v;
          pendingInteractions.delete(k);
          break;
        }
      }
    } else if (entry) {
      pendingInteractions.delete(iid);
    }
    if (!entry) return { ok: false, error: '当前没有等待回复的交互请求（可能已超时或取消）' };
    if (entry.timer) clearTimeout(entry.timer);
    entry.resolve(payload || {});
    return { ok: true, interaction_id: entry.id };
  }

  function waitForInteraction(sessionId, interactionId, kind, signal) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ cancelled: true });
        return;
      }
      const onAbort = () => {
        const cur = pendingInteractions.get(interactionId);
        if (cur) {
          pendingInteractions.delete(interactionId);
          if (cur.timer) clearTimeout(cur.timer);
          resolve({ cancelled: true });
        }
      };
      const timer = setTimeout(() => {
        const cur = pendingInteractions.get(interactionId);
        if (cur) {
          pendingInteractions.delete(interactionId);
          signal?.removeEventListener?.('abort', onAbort);
          resolve({ timedOut: true });
        }
      }, INTERACTION_TIMEOUT_MS);
      if (timer.unref) timer.unref();
      signal?.addEventListener?.('abort', onAbort, { once: true });
      pendingInteractions.set(interactionId, {
        id: interactionId,
        sessionId,
        kind,
        timer,
        resolve: (val) => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve(val);
        },
      });
    });
  }

  async function extractAndPersistToolImages(name, result) {
    if (!result || typeof result !== 'object') return { cleanResult: result, savedImages: [] };
    const clone = { ...result };
    const rawImgs = [];
    if (typeof clone.image_base64 === 'string' && clone.image_base64) {
      rawImgs.push({
        data: clone.image_base64,
        mime: clone.mime || 'image/jpeg',
        caption: clone.window?.title ? `${name} · ${clone.window.title}` : name,
      });
      delete clone.image_base64;
    }
    if (Array.isArray(clone._images)) {
      for (const im of clone._images.slice(0, 6)) {
        if (im?.data) {
          rawImgs.push({
            data: im.data,
            mime: im.mime || im.mimeType || 'image/jpeg',
            caption: im.label || im.caption || name,
          });
        }
      }
      delete clone._images;
    }
    const savedImages = [];
    for (let i = 0; i < rawImgs.length; i += 1) {
      const im = rawImgs[i];
      if (typeof storage?.saveCaptureBase64 === 'function') {
        try {
          const ext = String(im.mime || '').includes('png') ? 'png' : 'jpg';
          const saved = await storage.saveCaptureBase64(im.data, `ag_${Date.now()}_${i}.${ext}`);
          savedImages.push({
            capture_name: saved.name,
            url: saved.url,
            mime: im.mime || 'image/jpeg',
            caption: im.caption || name,
          });
          continue;
        } catch { /* fallback below */ }
      }
      savedImages.push({
        capture_name: '',
        url: '',
        mime: im.mime || 'image/jpeg',
        caption: im.caption || name,
      });
    }
    return { cleanResult: clone, savedImages };
  }

  async function* runTurn({
    sessionId = '',
    userMessage = '',
    legacyMessages = null,
    flowId = '',
    projectId = '',
    mode = '',
    approvalPolicy = '',
    providerId = '',
    modelId = '',
    reasoningEffort = '',
    attachScreenshot = false,
    extraImages = [],
    collectionId = '',
    signal: externalSignal = null,
  }) {
    const cfg = configStore.loadConfig();
    const assistantCfg = cfg.assistant || {};
    const provider = configStore.getProvider(
      providerId || assistantCfg.provider_id || '',
      modelId || assistantCfg.model_id || '',
    );
    if (!llm.providerReady(provider)) {
      yield { type: 'error', message: '尚未配置可用的 AI 模型，请先到「模型与供应商」配置 API Key（或本地 Ollama）。' };
      yield { type: 'done' };
      return;
    }

    const rawPromptText = String(
      userMessage || (Array.isArray(legacyMessages) ? legacyMessages[legacyMessages.length - 1]?.content : '') || '',
    ).trim();
    const goalSlashMatch = rawPromptText.match(/^\/goal(?:\s+([\s\S]*))?$/i);
    const requestedMode = goalSlashMatch ? 'goal' : mode;
    const promptText = goalSlashMatch ? String(goalSlashMatch[1] || '').trim() : rawPromptText;

    // Resolve or auto-create durable session
    let meta = sessionId ? sessionStore.getSessionMeta(sessionId) : null;
    if (!meta) {
      meta = sessionStore.createSession({
        title: String(promptText || rawPromptText || '新对话').slice(0, 32),
        project_id: projectId || 'global',
        flow_id: flowId || '',
        mode: requestedMode || assistantCfg.default_mode || 'act',
        approval_policy: approvalPolicy || assistantCfg.approval_policy || 'auto_read_confirm_exec',
        provider_id: provider.id || '',
        model_id: provider.model || '',
        reasoning_effort: String(reasoningEffort || provider.default_effort || '').trim(),
      });
      // Seed legacy stateless history if provided
      if (Array.isArray(legacyMessages) && legacyMessages.length > 1) {
        for (const lm of legacyMessages.slice(0, -1)) {
          if (lm?.role === 'user' && typeof lm.content === 'string') {
            sessionStore.appendEvent(meta.id, { type: 'user_msg', content: lm.content });
          } else if (lm?.role === 'assistant' && typeof lm.content === 'string') {
            sessionStore.appendEvent(meta.id, { type: 'assistant_turn', turn_id: newId('turn_'), text: lm.content, tool_calls: [] });
          }
        }
      }
    } else {
      const metaPatch = {};
      if (projectId && projectId !== meta.project_id) metaPatch.project_id = projectId;
      if (flowId !== undefined && flowId !== meta.flow_id) metaPatch.flow_id = flowId || '';
      if (requestedMode && ['plan', 'act', 'goal'].includes(requestedMode) && requestedMode !== meta.mode) metaPatch.mode = requestedMode;
      if (approvalPolicy && approvalPolicy !== meta.approval_policy) metaPatch.approval_policy = approvalPolicy;
      if (providerId && providerId !== meta.provider_id) metaPatch.provider_id = providerId;
      if (modelId && modelId !== meta.model_id) metaPatch.model_id = modelId;
      if (reasoningEffort !== undefined && reasoningEffort !== '' && reasoningEffort !== meta.reasoning_effort) {
        metaPatch.reasoning_effort = String(reasoningEffort).trim();
      }
      if (Object.keys(metaPatch).length) meta = sessionStore.updateSessionMeta(meta.id, metaPatch) || meta;
    }

    const effectiveMode = meta.mode || 'act';
    const isGoalMode = effectiveMode === 'goal';
    const effectivePolicy = meta.approval_policy || 'auto_read_confirm_exec';
    const effectiveProjectId = meta.project_id || 'global';
    const effectiveFlowId = meta.flow_id || '';
    const effectiveEffort = String(reasoningEffort || meta.reasoning_effort || provider.default_effort || '').trim();
    const supportsVision = llm.inferSupportsVision(provider);
    const contextWindow = llm.inferContextWindow(provider);
    const maxInlineImages = Number(assistantCfg.max_inline_images || 3);
    const autoCompactRatio = Number(provider.auto_compact_ratio || assistantCfg.auto_compact_ratio || 0.75);
    // Modern mature-agent guardrails:
    // - Goal mode: truly unbounded rounds (runs autonomously until goal verified, user stops, or doom-loop trips)
    // - Normal Plan/Act mode: extreme hidden safety fuse (250 rounds; upgrades legacy <=60 default automatically)
    const cfgRounds = Number(assistantCfg.max_tool_rounds || 0);
    const maxRounds = isGoalMode
      ? Number.POSITIVE_INFINITY
      : Math.max(NORMAL_SAFETY_MAX_ROUNDS, Math.min(500, cfgRounds > 60 ? cfgRounds : NORMAL_SAFETY_MAX_ROUNDS));

    if (!promptText) {
      if (goalSlashMatch) {
        yield { type: 'start', session_id: meta.id, mode: 'goal', goal_mode: true };
        yield { type: 'message', content: '已切换到 **🎯 Goal 持久自主模式**（不设轮次上限，将持续自主推进直至目标严格验收完成）。请直接输入你的目标任务，或使用 `/goal <具体目标>` 立即启动。' };
        yield { type: 'done', session_id: meta.id };
        return;
      }
      yield { type: 'error', message: '请输入对话指令。' };
      yield { type: 'done' };
      return;
    }

    // Cancel any previous in-flight run on this session and bind fresh AbortController
    if (activeControllers.has(meta.id)) {
      cancelRun(meta.id);
    }
    const runController = new AbortController();
    activeControllers.set(meta.id, runController);
    const onExtAbort = () => runController.abort(externalSignal.reason || new Error('Client disconnected'));
    externalSignal?.addEventListener?.('abort', onExtAbort, { once: true });

    let flow = null;
    if (effectiveFlowId) {
      try { flow = await storage.loadFlow(effectiveFlowId); } catch { flow = null; }
    }

    // Optional live window screenshot & collection bag attachments for the user message
    const userImages = Array.isArray(extraImages)
      ? extraImages.filter((im) => im && (im.capture_name || im.url)).map((im) => ({
        capture_name: String(im.capture_name || ''),
        url: String(im.url || (im.capture_name ? `/media/captures/${encodeURIComponent(im.capture_name)}` : '')),
        mime: String(im.mime || 'image/jpeg'),
        caption: String(im.caption || '附带现场截图'),
      }))
      : [];
    let enrichedUserText = promptText;
    if (attachScreenshot && typeof runner?.captureScreenshot === 'function') {
      const winTitle = String(
        flow?.target?.window_title
        || projectStore?.get?.(effectiveProjectId)?.window_title
        || '',
      ).trim();
      try {
        const shot = await runner.captureScreenshot(winTitle && !winTitle.startsWith('=') ? winTitle : '', true);
        if (shot?.ok && shot.image_base64 && typeof storage?.saveCaptureBase64 === 'function') {
          const saved = await storage.saveCaptureBase64(shot.image_base64, `usr_${Date.now()}.jpg`);
          userImages.push({
            capture_name: saved.name,
            url: saved.url,
            mime: shot.mime || 'image/jpeg',
            caption: shot.window?.title ? `用户附带实时窗口：${shot.window.title}` : '用户附带实时窗口截图',
          });
        } else {
          enrichedUserText += `\n（注：附带实时截图失败：${shot?.error || '未找到目标窗口'}）`;
        }
      } catch (e) {
        enrichedUserText += `\n（注：附带实时截图失败：${e.message || e}）`;
      }
    }

    if (collectionId && collectionStore) {
      try {
        const col = collectionStore.get(collectionId);
        if (col) {
          enrichedUserText += `\n\n[附带素材收集袋：${col.name} (id=${col.id}, 共 ${col.items?.length || 0} 项)；如需读取素材截图与标注，请加载 explore_vision 工具组后调用 get_collection({ collection_id: "${col.id}", include_images: true })]`;
        }
      } catch { /* ignore */ }
    }

    const userEv = sessionStore.appendEvent(meta.id, {
      type: 'user_msg',
      content: enrichedUserText,
      images: userImages,
      flow_id: effectiveFlowId,
      project_id: effectiveProjectId,
    });

    const activeGroups = new Set(Array.isArray(meta.active_tool_groups) ? meta.active_tool_groups : []);
    const approvals = getSessionApprovals(meta.id);
    const turnId = newId('turn_');
    const turnPreSnapshots = new Map(); // flowId -> { flow_id, flow_name, pre_snapshot_ts, existed }
    let turnCheckpointId = '';
    const touchedFlows = new Set();

    yield {
      type: 'start',
      session_id: meta.id,
      turn_id: turnId,
      user_event: userEv,
      mode: effectiveMode,
      goal_mode: isGoalMode,
      approval_policy: effectivePolicy,
      provider: {
        id: provider.id,
        name: provider.name,
        model: provider.model,
        kind: provider.kind,
        supports_vision: supportsVision,
        context_window: contextWindow,
      },
      active_tool_groups: [...activeGroups],
    };

    let lastRepeatSig = '';
    let identicalRepeatStreak = 0;
    let consecutiveAllErrorRounds = 0;
    const maxIdenticalRepeats = isGoalMode ? 8 : 5;
    const maxConsecutiveErrorRounds = isGoalMode ? 12 : 7;

    try {
      for (let round = 0; isGoalMode || round < maxRounds; round += 1) {
        if (runController.signal.aborted) break;

        // Refresh latest flow/knowledge/ui-graphs context cleanly
        if (effectiveFlowId) {
          try { flow = await storage.loadFlow(effectiveFlowId); } catch { /* keep last */ }
        }
        const projects = projectStore ? projectStore.list() : [];
        let projectKnowledge = [];
        try {
          if (typeof projectStore?.listKnowledge === 'function') {
            const knRes = projectStore.listKnowledge(effectiveProjectId);
            projectKnowledge = Array.isArray(knRes) ? knRes : (Array.isArray(knRes?.items) ? knRes.items : []);
          } else {
            const projInfo = projectStore?.get ? projectStore.get(effectiveProjectId) : null;
            projectKnowledge = Array.isArray(projInfo?.knowledge) ? projInfo.knowledge : [];
          }
        } catch { projectKnowledge = []; }
        const uiGraphs = uiGraphStore?.list ? uiGraphStore.list({ project: effectiveProjectId }) : [];

        const toolSchemas = getActiveToolSchemas({
          mode: effectiveMode,
          activeGroups: [...activeGroups],
          enableWebFetch: Boolean(assistantCfg.enable_web_fetch),
        });
        const systemPrompt = buildSystemPrompt({
          mode: effectiveMode,
          flow,
          projects,
          currentProjectId: effectiveProjectId,
          projectKnowledge,
          uiGraphs,
          activeGroups: [...activeGroups],
          supportsVision,
        });

        let events = sessionStore.readEvents(meta.id);
        let projected = sessionStore.buildModelMessages(events, { maxInlineImages, supportsVision });
        let ctxUsage = sessionStore.estimateContextUsage({
          systemPrompt,
          toolSchemas,
          modelMessages: projected.messages,
        });

        // Auto Folding & Shadowing Compaction before hitting context ceiling
        if (ctxUsage.total > Math.floor(contextWindow * autoCompactRatio) && projected.stats.active_events >= 6) {
          yield { type: 'compacting', est_tokens: ctxUsage.total, context_window: contextWindow };
          const compRes = await sessionStore.compactSession(meta.id, {
            llm,
            provider,
            signal: runController.signal,
          });
          if (compRes.ok) {
            events = sessionStore.readEvents(meta.id);
            projected = sessionStore.buildModelMessages(events, { maxInlineImages, supportsVision });
            ctxUsage = sessionStore.estimateContextUsage({ systemPrompt, toolSchemas, modelMessages: projected.messages });
            yield {
              type: 'compacted',
              compaction: compRes.compaction,
              est_tokens_before: compRes.est_tokens_before,
              est_tokens_after: compRes.est_tokens_after,
            };
          }
        }

        yield {
          type: 'context_stats',
          round: round + 1,
          goal_mode: isGoalMode,
          est_tokens: ctxUsage.total,
          context_window: contextWindow,
          breakdown: ctxUsage,
          evicted_images: projected.stats.evicted_images,
          active_tool_groups: [...activeGroups],
          tool_count: toolSchemas.length,
        };

        const fullMessages = [{ role: 'system', content: systemPrompt }, ...projected.messages];
        const deltaQueue = [];
        let streamDone = false;
        let wakeConsumer = null;
        const pushDelta = (d) => {
          deltaQueue.push(d);
          if (wakeConsumer) {
            const w = wakeConsumer;
            wakeConsumer = null;
            w();
          }
        };

        const isReasoningActive = Boolean(provider.reasoning || (effectiveEffort && effectiveEffort !== 'off'));
        const modelMaxOut = Number(provider.max_output_tokens || 0);
        const requestedMaxTokens = isReasoningActive
          ? (modelMaxOut >= 8192 ? Math.min(65536, Math.max(32768, modelMaxOut)) : 65536)
          : Math.min(32768, Math.max(16384, Number(modelMaxOut || provider.max_tokens || 16384)));

        const llmPromise = llm.chatStream(provider, fullMessages, toolSchemas, {
          reasoningEffort: effectiveEffort,
          maxTokens: requestedMaxTokens,
          signal: runController.signal,
          onDelta: pushDelta,
        }).finally(() => {
          streamDone = true;
          if (wakeConsumer) {
            const w = wakeConsumer;
            wakeConsumer = null;
            w();
          }
        });

        // Drain live streaming deltas in real time while LLM request runs
        while (!streamDone || deltaQueue.length > 0) {
          if (deltaQueue.length > 0) {
            const d = deltaQueue.shift();
            yield d;
          } else if (!streamDone) {
            await new Promise((r) => { wakeConsumer = r; });
          }
        }

        const resp = await llmPromise;
        if (resp.aborted || runController.signal.aborted) {
          yield { type: 'aborted', message: '已停止本次生成' };
          yield { type: 'done', session_id: meta.id, aborted: true };
          return;
        }
        if (resp.error) {
          yield { type: 'error', message: resp.error };
          yield { type: 'done', session_id: meta.id };
          return;
        }

        const text = String(resp.text || '').trim();
        const thinking = String(resp.thinking || '').trim();
        const calls = Array.isArray(resp.tool_calls) ? resp.tool_calls : [];
        const truncatedByLength = /^(length|max_tokens|MAX_TOKENS)$/i.test(String(resp.stop_reason || ''));

        if (!calls.length && !text && truncatedByLength) {
          const rTok = Number(resp.usage?.reasoning_tokens || resp.usage?.output_tokens || 0);
          yield {
            type: 'error',
            message: `本轮输出达到上限（max_tokens=${requestedMaxTokens}，其中思考占用 ${rTok} tokens）被提前截断，未产出正文或工具调用；可尝试调低思考档位或拆分指令后重试。`,
          };
          yield { type: 'done', session_id: meta.id };
          return;
        }

        const finalText = (!calls.length && truncatedByLength && text)
          ? `${text}\n\n> ⚠️ 本轮输出达到最大长度上限（${requestedMaxTokens} tokens）被截断，可发送「继续」接续生成。`
          : text;

        sessionStore.appendEvent(meta.id, {
          type: 'assistant_turn',
          turn_id: turnId,
          text: finalText,
          thinking,
          tool_calls: calls,
          usage: resp.usage || null,
          mode: effectiveMode,
        });

        if (resp.usage) {
          yield {
            type: 'usage',
            usage: resp.usage,
            session_totals: sessionStore.getSessionMeta(meta.id)?.usage_totals || null,
          };
        }

        if (!calls.length) {
          yield {
            type: 'message',
            content: finalText || '（模型未返回正文内容，请检查模型配置或重试）',
            thinking,
            checkpoint_id: turnCheckpointId || '',
            touched_flows: [...touchedFlows],
          };
          yield { type: 'done', session_id: meta.id };
          return;
        }

        // Execute each tool call in sequence with Plan/Act/Goal & approval gates + Doom-Loop guard
        let roundToolCount = 0;
        let roundOkCount = 0;
        let doomLoopTripped = '';
        for (const call of calls) {
          if (runController.signal.aborted) break;
          roundToolCount += 1;
          const name = call.name || '';
          const args = call.arguments || {};
          const callId = call.id || newId('tc_');
          const t0 = Date.now();

          // Semantic identical-call streak tracking (ignores stateful live pollers)
          let repeatNudge = '';
          if (!STATEFUL_POLL_TOOLS.has(name)) {
            const sig = stableToolSignature(name, args);
            if (sig === lastRepeatSig) {
              identicalRepeatStreak += 1;
              if (identicalRepeatStreak === 3) {
                repeatNudge = `⚠️ [防空转检测] 你已连续 3 次以完全相同的参数调用 ${name}，请停止原地重复，重新分析根因或更换工具/策略。`;
              } else if (identicalRepeatStreak >= maxIdenticalRepeats) {
                doomLoopTripped = `检测到连续 ${identicalRepeatStreak} 次以完全相同参数重复调用「${name}」且无新进展，已触发死循环语义熔断并安全中止（可检查最后一步原因或调整目标后继续）。`;
                break;
              }
            } else {
              lastRepeatSig = sig;
              identicalRepeatStreak = 1;
            }
          } else {
            lastRepeatSig = '';
            identicalRepeatStreak = 0;
          }

          // 0. Fail-Loud guard for malformed / length-truncated tool call JSON
          if (args && typeof args._raw === 'string' && Object.keys(args).length === 1) {
            const errMsg = `工具 ${name} 的参数 JSON 解析失败（可能因单轮输出过长被截断，原始内容长度 ${args._raw.length}），未执行任何操作；请缩短单次参数体积或分步输出合法完整 JSON 后重试。`;
            const errText = JSON.stringify({ ok: false, malformed_arguments: true, error: errMsg });
            sessionStore.appendEvent(meta.id, {
              type: 'tool_result',
              turn_id: turnId,
              tool_call_id: callId,
              name,
              args: { _raw_length: args._raw.length },
              ok: false,
              error: errMsg,
              text: errText,
              duration_ms: 0,
              images: [],
            });
            yield {
              type: 'tool_result',
              tool_call_id: callId,
              name,
              ok: false,
              error: errMsg,
              preview: errMsg,
            };
            continue;
          }

          // 1. Meta-tool: load_tool_group
          if (name === 'load_tool_group') {
            yield { type: 'tool_start', tool_call_id: callId, name, args };
            const requested = Array.isArray(args.groups) ? args.groups : [];
            const loaded = [];
            const invalid = [];
            for (const gid of requested) {
              if (TOOL_GROUPS[gid]) {
                activeGroups.add(gid);
                loaded.push({ id: gid, label: TOOL_GROUPS[gid].label, count: TOOL_GROUPS[gid].tools.length });
              } else {
                invalid.push(gid);
              }
            }
            sessionStore.updateSessionMeta(meta.id, { active_tool_groups: [...activeGroups] });
            const resObj = {
              ok: loaded.length > 0,
              loaded_groups: loaded,
              ...(invalid.length ? { invalid_groups: invalid } : {}),
              active_groups: [...activeGroups],
            };
            if (resObj.ok) roundOkCount += 1;
            const resText = JSON.stringify(resObj);
            sessionStore.appendEvent(meta.id, {
              type: 'tool_result',
              turn_id: turnId,
              tool_call_id: callId,
              name,
              args,
              ok: resObj.ok,
              text: resText,
              duration_ms: Date.now() - t0,
              images: [],
            });
            yield {
              type: 'tool_result',
              tool_call_id: callId,
              name,
              ok: resObj.ok,
              duration_ms: Date.now() - t0,
              preview: resText,
              active_tool_groups: [...activeGroups],
            };
            continue;
          }

          // 2. Meta-tool: ask_user (human-in-the-loop pause/resume)
          if (name === 'ask_user') {
            const interactionId = newId('ask_');
            const question = String(args.question || '请确认下一步方向').trim();
            const options = Array.isArray(args.options)
              ? args.options.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
              : [];
            yield { type: 'tool_start', tool_call_id: callId, name, args: { question, options } };
            yield {
              type: 'question_request',
              interaction_id: interactionId,
              session_id: meta.id,
              tool_call_id: callId,
              question,
              options,
            };
            const reply = await waitForInteraction(meta.id, interactionId, 'question', runController.signal);
            if (reply?.cancelled || runController.signal.aborted) {
              yield { type: 'aborted', message: '已取消等待提问' };
              yield { type: 'done', session_id: meta.id, aborted: true };
              return;
            }
            const answer = reply?.timedOut
              ? '（等待用户回复超时，请暂缓假设并给出清晰下一步建议）'
              : String(reply?.answer || '继续').trim();
            const resObj = { ok: !reply?.timedOut, answer };
            if (resObj.ok) roundOkCount += 1;
            const resText = JSON.stringify(resObj);
            sessionStore.appendEvent(meta.id, {
              type: 'tool_result',
              turn_id: turnId,
              tool_call_id: callId,
              name,
              args: { question, options },
              ok: resObj.ok,
              text: resText,
              duration_ms: Date.now() - t0,
              images: [],
            });
            yield {
              type: 'tool_result',
              tool_call_id: callId,
              name,
              ok: resObj.ok,
              duration_ms: Date.now() - t0,
              preview: `用户回复：${answer}`,
            };
            continue;
          }

          // 3. Permission & Plan/Act gate
          const perm = checkToolPermission({
            name,
            args,
            mode: effectiveMode,
            approvalPolicy: effectivePolicy,
            sessionApprovedCategories: approvals.categories,
            sessionApprovedTools: approvals.tools,
          });

          if (!perm.allowed && !perm.needsApproval) {
            const blockedText = JSON.stringify({ ok: false, blocked: true, error: perm.reason });
            sessionStore.appendEvent(meta.id, {
              type: 'tool_result',
              turn_id: turnId,
              tool_call_id: callId,
              name,
              args: trimValue(args, 300),
              ok: false,
              error: perm.reason,
              text: blockedText,
              duration_ms: 0,
              images: [],
            });
            yield {
              type: 'tool_result',
              tool_call_id: callId,
              name,
              ok: false,
              error: perm.reason,
              preview: perm.reason,
            };
            continue;
          }

          if (perm.needsApproval) {
            const interactionId = newId('appr_');
            yield {
              type: 'approval_request',
              interaction_id: interactionId,
              session_id: meta.id,
              tool_call_id: callId,
              name,
              risk: perm.risk,
              reason: perm.reason,
              args: trimValue(args, 360),
            };
            const decisionPayload = await waitForInteraction(meta.id, interactionId, 'approval', runController.signal);
            if (decisionPayload?.cancelled || runController.signal.aborted) {
              yield { type: 'aborted', message: '已取消本次审批与执行' };
              yield { type: 'done', session_id: meta.id, aborted: true };
              return;
            }
            const dec = String(decisionPayload?.decision || 'deny');
            if (dec === 'allow_session_tool') approvals.tools.add(name);
            else if (dec === 'allow_session_category' && perm.risk !== 'destructive') approvals.categories.add(perm.risk);
            else if (dec !== 'allow_once') {
              const denyMsg = decisionPayload?.note
                ? `用户拒绝执行 ${name}：${decisionPayload.note}`
                : `用户拒绝执行 ${name}（请调整方案或向用户确认）`;
              const denyText = JSON.stringify({ ok: false, denied_by_user: true, error: denyMsg });
              sessionStore.appendEvent(meta.id, {
                type: 'tool_result',
                turn_id: turnId,
                tool_call_id: callId,
                name,
                args: trimValue(args, 300),
                ok: false,
                error: denyMsg,
                text: denyText,
                duration_ms: Date.now() - t0,
                images: [],
              });
              yield {
                type: 'tool_result',
                tool_call_id: callId,
                name,
                ok: false,
                error: denyMsg,
                preview: denyMsg,
              };
              continue;
            }
          }

          // 4. Pre-mutation Flow Checkpoint & Pre-Script capture for inline Diff
          let preFlow = null;
          const targetFlowId = String(args.flow_id || '').trim();
          if (FLOW_MUTATING_TOOLS.has(name) && targetFlowId) {
            try {
              preFlow = await storage.loadFlow(targetFlowId);
              if (preFlow && !turnPreSnapshots.has(targetFlowId)) {
                await storage.saveFlow(preFlow, { snapshot: true, reason: `Agent 检查点 (${meta.id})` });
                const hist = await storage.listHistory(targetFlowId);
                turnPreSnapshots.set(targetFlowId, {
                  flow_id: targetFlowId,
                  flow_name: preFlow.name || targetFlowId,
                  pre_snapshot_ts: hist?.[0]?.ts || '',
                  existed: true,
                });
              }
            } catch { /* non-fatal */ }
          }

          // 5. Execute actual engine tool
          const execArgs = name === 'handoff_to_external_agent'
            ? {
              session_id: meta.id,
              project_id: effectiveProjectId,
              ...(effectiveFlowId ? { flow_id: effectiveFlowId } : {}),
              ...args,
            }
            : args;
          yield { type: 'tool_start', tool_call_id: callId, name, args: trimValue(execArgs, 400) };
          const rawResult = await toolkit.runTool(name, execArgs);
          const durationMs = Date.now() - t0;
          const { cleanResult, savedImages } = await extractAndPersistToolImages(name, rawResult);

          // Compute inline script diff if script changed, and record checkpoint event once per turn
          let scriptDiff = null;
          const resultFlowId = String(cleanResult?.flow_id || cleanResult?.flow?.id || targetFlowId || '').trim();
          if (cleanResult?.ok && FLOW_MUTATING_TOOLS.has(name) && resultFlowId) {
            const isFirstTouchForFlow = !touchedFlows.has(resultFlowId);
            touchedFlows.add(resultFlowId);
            if (!turnPreSnapshots.has(resultFlowId)) {
              turnPreSnapshots.set(resultFlowId, {
                flow_id: resultFlowId,
                flow_name: cleanResult?.flow?.name || resultFlowId,
                pre_snapshot_ts: '',
                existed: false,
              });
            }
            if (!turnCheckpointId || isFirstTouchForFlow) {
              const cpId = turnCheckpointId || newId('cp_');
              if (!turnCheckpointId) turnCheckpointId = cpId;
              const cpEv = sessionStore.appendEvent(meta.id, {
                type: 'checkpoint',
                checkpoint_id: cpId,
                turn_id: turnId,
                flows: [turnPreSnapshots.get(resultFlowId)],
              });
              yield { type: 'checkpoint', checkpoint: cpEv };
            }
            if (preFlow && typeof preFlow.script === 'string' && ['update_flow_script', 'patch_flow_script', 'apply_ops'].includes(name)) {
              try {
                const postFlow = await storage.loadFlow(resultFlowId);
                if (postFlow && typeof postFlow.script === 'string' && postFlow.script !== preFlow.script) {
                  scriptDiff = computeLineDiff(preFlow.script, postFlow.script, { contextLines: 2, maxOutputLines: 120 });
                }
              } catch { /* ignore */ }
            }
            yield { type: 'flow_updated', flow_id: resultFlowId };
          } else if (cleanResult?.ok && MUTATING.has(name) && resultFlowId) {
            touchedFlows.add(resultFlowId);
            yield { type: 'flow_updated', flow_id: resultFlowId };
          }

          if (cleanResult?.ok) roundOkCount += 1;
          const finalResultObj = (repeatNudge && cleanResult && typeof cleanResult === 'object')
            ? { _loop_guard_hint: repeatNudge, ...cleanResult }
            : cleanResult;

          let resultText;
          try { resultText = JSON.stringify(finalResultObj); } catch { resultText = String(finalResultObj); }

          sessionStore.appendEvent(meta.id, {
            type: 'tool_result',
            turn_id: turnId,
            tool_call_id: callId,
            name,
            args: trimValue(args, 320),
            ok: Boolean(cleanResult?.ok),
            error: cleanResult?.error || '',
            text: resultText.slice(0, 32000),
            duration_ms: durationMs,
            images: savedImages,
            ...(resultFlowId ? { flow_id: resultFlowId } : {}),
            ...(scriptDiff ? { diff: scriptDiff } : {}),
          });

          yield {
            type: 'tool_result',
            tool_call_id: callId,
            name,
            ok: Boolean(cleanResult?.ok),
            error: cleanResult?.error || '',
            duration_ms: durationMs,
            preview: resultText.slice(0, 360),
            images: savedImages,
            ...(resultFlowId ? { flow_id: resultFlowId } : {}),
            ...(scriptDiff ? { diff: scriptDiff } : {}),
          };
        }

        if (doomLoopTripped) {
          yield { type: 'error', message: doomLoopTripped };
          yield { type: 'done', session_id: meta.id };
          return;
        }

        if (roundToolCount > 0 && roundOkCount === 0) {
          consecutiveAllErrorRounds += 1;
          if (consecutiveAllErrorRounds >= maxConsecutiveErrorRounds) {
            yield {
              type: 'error',
              message: `已连续 ${consecutiveAllErrorRounds} 轮全部工具调用均失败，触发连续报错熔断保护以避免死循环空转；请检查窗口/权限/参数后重试。`,
            };
            yield { type: 'done', session_id: meta.id };
            return;
          }
        } else if (roundOkCount > 0) {
          consecutiveAllErrorRounds = 0;
        }
      }

      yield {
        type: 'message',
        content: `已触发极端安全兜底熔断（连续执行 ${maxRounds} 轮）。${touchedFlows.size ? `已修改任务流：${[...touchedFlows].join('、')}。` : ''}如需继续推进，请回复「继续」，或切换到 🎯 Goal 模式（/goal）进行无上限持续自主运行。`,
        checkpoint_id: turnCheckpointId || '',
        touched_flows: [...touchedFlows],
      };
      yield { type: 'done', session_id: meta.id };
    } finally {
      externalSignal?.removeEventListener?.('abort', onExtAbort);
      if (activeControllers.get(meta.id) === runController) {
        activeControllers.delete(meta.id);
      }
      broadcast?.({ type: 'agent_sessions_updated', session_id: meta.id });
    }
  }

  async function startBackgroundTurn(opts = {}) {
    const waitSec = Math.max(0, Math.min(120, Number(opts.waitSec ?? opts.wait_sec ?? 0) || 0));
    let resolvedSid = String(opts.sessionId || opts.session_id || '').trim();
    const initTracker = (sid) => {
      const existing = backgroundRuns.get(sid);
      const tracker = {
        session_id: sid,
        status: 'running',
        mode: existing?.mode || opts.mode || 'act',
        goal_mode: (opts.mode === 'goal') || /^\/goal\b/i.test(String(opts.userMessage || opts.message || '').trim()),
        started_at: Date.now(),
        finished_at: 0,
        round: 0,
        tool_count: 0,
        touched_flows: [],
        recent_diffs: [],
        pending_interaction: null,
        last_message: '',
        last_error: '',
        provider: null,
      };
      backgroundRuns.set(sid, tracker);
      return tracker;
    };

    let tracker = resolvedSid ? initTracker(resolvedSid) : null;
    let firstEventResolve = null;
    const firstEventPromise = new Promise((r) => { firstEventResolve = r; });
    let settledResolve = null;
    const settledPromise = new Promise((r) => { settledResolve = r; });
    let firstResolved = false;
    let settled = false;
    const markFirst = () => { if (!firstResolved) { firstResolved = true; firstEventResolve?.(); } };
    const markSettled = () => { if (!settled) { settled = true; markFirst(); settledResolve?.(); } };

    // Kick off async turn consumer detached from caller HTTP/MCP request
    (async () => {
      try {
        for await (const ev of runTurn({
          sessionId: opts.sessionId || opts.session_id || '',
          userMessage: opts.userMessage || opts.message || '',
          flowId: opts.flowId || opts.flow_id || '',
          projectId: opts.projectId || opts.project_id || 'global',
          mode: opts.mode || '',
          approvalPolicy: opts.approvalPolicy || opts.approval_policy || '',
          providerId: opts.providerId || opts.provider_id || '',
          modelId: opts.modelId || opts.model_id || '',
          reasoningEffort: opts.reasoningEffort || opts.reasoning_effort || '',
          attachScreenshot: Boolean(opts.attachScreenshot || opts.attach_screenshot),
          extraImages: opts.extraImages || [],
          collectionId: opts.collectionId || opts.collection_id || '',
        })) {
          if (ev.session_id && !resolvedSid) {
            resolvedSid = ev.session_id;
            tracker = initTracker(resolvedSid);
          }
          if (ev.type === 'start') {
            if (!tracker && ev.session_id) {
              resolvedSid = ev.session_id;
              tracker = initTracker(resolvedSid);
            }
            if (tracker) {
              tracker.mode = ev.mode || tracker.mode;
              tracker.goal_mode = Boolean(ev.goal_mode || ev.mode === 'goal');
              tracker.provider = ev.provider || tracker.provider;
            }
            markFirst();
          } else if (ev.type === 'context_stats' && tracker) {
            tracker.round = Number(ev.round || tracker.round);
          } else if (ev.type === 'tool_start' && tracker) {
            tracker.tool_count += 1;
            tracker.pending_interaction = null;
            tracker.status = 'running';
          } else if (ev.type === 'tool_result' && tracker) {
            if (ev.diff) {
              tracker.recent_diffs.push({
                tool: ev.name,
                flow_id: ev.flow_id || '',
                added: ev.diff.added || 0,
                removed: ev.diff.removed || 0,
              });
              if (tracker.recent_diffs.length > 20) tracker.recent_diffs.shift();
            }
          } else if (ev.type === 'flow_updated' && tracker && ev.flow_id) {
            if (!tracker.touched_flows.includes(ev.flow_id)) tracker.touched_flows.push(ev.flow_id);
          } else if (ev.type === 'approval_request' && tracker) {
            tracker.status = 'waiting_approval';
            tracker.pending_interaction = {
              kind: 'approval',
              interaction_id: ev.interaction_id,
              name: ev.name,
              risk: ev.risk,
              reason: ev.reason,
              args: ev.args,
            };
            markSettled();
          } else if (ev.type === 'question_request' && tracker) {
            tracker.status = 'waiting_question';
            tracker.pending_interaction = {
              kind: 'question',
              interaction_id: ev.interaction_id,
              question: ev.question,
              options: ev.options || [],
            };
            markSettled();
          } else if (ev.type === 'message' && tracker) {
            tracker.last_message = String(ev.content || '');
            if (Array.isArray(ev.touched_flows)) {
              for (const fid of ev.touched_flows) {
                if (!tracker.touched_flows.includes(fid)) tracker.touched_flows.push(fid);
              }
            }
          } else if (ev.type === 'error') {
            if (!tracker) {
              tracker = {
                session_id: resolvedSid,
                status: 'error',
                last_error: String(ev.message || '执行失败'),
                finished_at: Date.now(),
              };
            } else {
              tracker.status = 'error';
              tracker.last_error = String(ev.message || '执行失败');
              tracker.finished_at = Date.now();
            }
            markSettled();
          } else if (ev.type === 'aborted' && tracker) {
            tracker.status = 'aborted';
            tracker.last_error = String(ev.message || '已中止');
            tracker.finished_at = Date.now();
            markSettled();
          } else if (ev.type === 'done') {
            if (tracker && tracker.status === 'running') {
              tracker.status = 'done';
              tracker.finished_at = Date.now();
            }
            if (tracker) tracker.pending_interaction = null;
            markSettled();
          }
        }
      } catch (e) {
        if (tracker) {
          tracker.status = 'error';
          tracker.last_error = e?.message || String(e);
          tracker.finished_at = Date.now();
        }
        markSettled();
      }
    })();

    // Always wait briefly (<= 2.5s) to receive session_id / immediate validation error
    await Promise.race([
      firstEventPromise,
      new Promise((r) => { const t = setTimeout(r, 2500); t.unref?.(); }),
    ]);

    if (waitSec > 0 && !settled) {
      await Promise.race([
        settledPromise,
        new Promise((r) => { const t = setTimeout(r, waitSec * 1000); t.unref?.(); }),
      ]);
    }

    const snap = resolvedSid ? backgroundRuns.get(resolvedSid) : tracker;
    if (snap?.status === 'error' && !resolvedSid) {
      return { ok: false, error: snap.last_error || '内置 Agent 启动失败' };
    }
    return {
      ok: snap?.status !== 'error',
      session_id: resolvedSid,
      status: snap?.status || 'running',
      mode: snap?.mode || opts.mode || 'act',
      goal_mode: Boolean(snap?.goal_mode),
      provider: snap?.provider || null,
      round: snap?.round || 0,
      tool_count: snap?.tool_count || 0,
      touched_flows: snap?.touched_flows || [],
      recent_diffs: snap?.recent_diffs || [],
      pending_interaction: snap?.pending_interaction || null,
      last_message: snap?.last_message || '',
      ...(snap?.last_error ? { error: snap.last_error } : {}),
    };
  }

  function getSessionSnapshot(sessionId = '', { tailEvents = 24 } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) {
      const sessions = sessionStore.listSessions({ limit: 30 }).map((s) => {
        const live = backgroundRuns.get(s.id) || null;
        return {
          ...s,
          live_status: activeControllers.has(s.id) ? (live?.status || 'running') : (live?.status || 'idle'),
          pending_interaction: live?.pending_interaction || null,
        };
      });
      return { ok: true, count: sessions.length, sessions };
    }
    const meta = sessionStore.getSessionMeta(sid);
    if (!meta) return { ok: false, error: `内置 Agent 会话不存在: ${sid}` };
    const events = sessionStore.readEvents(sid);
    const live = backgroundRuns.get(sid) || null;
    const isRunning = activeControllers.has(sid);
    const recentTools = events
      .filter((e) => e.type === 'tool_result')
      .slice(-Math.max(1, Math.min(60, Number(tailEvents) || 24)))
      .map((e) => ({
        name: e.name,
        ok: Boolean(e.ok),
        duration_ms: e.duration_ms || 0,
        error: e.error || '',
        preview: String(e.text || '').slice(0, 260),
        flow_id: e.flow_id || '',
        diff: e.diff ? { added: e.diff.added, removed: e.diff.removed } : null,
        images_count: Array.isArray(e.images) ? e.images.length : 0,
      }));
    const lastAssistant = [...events].reverse().find((e) => e.type === 'assistant_turn' && e.text);
    const touchedFlows = [...new Set(events.filter((e) => e.flow_id).map((e) => e.flow_id))];
    return {
      ok: true,
      session: meta,
      live_status: isRunning ? (live?.status || 'running') : (live?.status || 'idle'),
      round: live?.round || 0,
      tool_count: live?.tool_count || recentTools.length,
      pending_interaction: isRunning ? (live?.pending_interaction || null) : null,
      touched_flows: touchedFlows,
      last_assistant_message: live?.last_message || lastAssistant?.text || '',
      last_error: live?.last_error || '',
      recent_tools: recentTools,
    };
  }

  async function handoffSessionToExternal(sessionId = '', opts = {}) {
    if (!agentBridge || typeof agentBridge.createHandoff !== 'function') {
      return { ok: false, error: '当前服务未启用外置 Agent 协作桥（agentBridge）' };
    }
    const sid = String(sessionId || '').trim();
    const meta = sid ? sessionStore.getSessionMeta(sid) : null;
    const events = sid ? sessionStore.readEvents(sid) : [];
    const projectId = String(opts.project_id || opts.project || meta?.project_id || 'global').trim() || 'global';
    const flowId = String(opts.flow_id || meta?.flow_id || '').trim();
    const title = String(opts.title || (meta?.title ? `内置 Agent 转交 · ${meta.title}` : '内置 Agent 疑难转交')).trim();

    const recentUserMsgs = events.filter((e) => e.type === 'user_msg').slice(-3).map((e) => String(e.content || '').slice(0, 600));
    const recentErrors = events.filter((e) => e.type === 'tool_result' && !e.ok).slice(-6).map((e) => `- ${e.name}: ${e.error || String(e.text || '').slice(0, 200)}`);
    const lastAssistant = [...events].reverse().find((e) => e.type === 'assistant_turn' && e.text);
    const touchedFlows = [...new Set(events.filter((e) => e.flow_id).map((e) => e.flow_id))];

    const noteParts = [];
    if (opts.reason) noteParts.push(`【转交原因】${opts.reason}`);
    if (opts.summary) noteParts.push(`【当前阶段摘要】${opts.summary}`);
    if (Array.isArray(opts.blockers) && opts.blockers.length) {
      noteParts.push(`【阻塞点】\n${opts.blockers.map((b) => `- ${b}`).join('\n')}`);
    }
    if (Array.isArray(opts.tried_steps) && opts.tried_steps.length) {
      noteParts.push(`【已尝试方案】\n${opts.tried_steps.map((s) => `- ${s}`).join('\n')}`);
    }
    if (sid) noteParts.push(`【关联内置 Agent 会话】${sid}（可调用 get_builtin_agent_session 查看完整时间线）`);
    if (touchedFlows.length) noteParts.push(`【涉及任务流】${touchedFlows.join('、')}`);
    if (recentUserMsgs.length) noteParts.push(`【用户原始需求】\n${recentUserMsgs.join('\n---\n')}`);
    if (lastAssistant?.text) noteParts.push(`【内置 Agent 最新分析】\n${String(lastAssistant.text).slice(0, 1200)}`);
    if (recentErrors.length) noteParts.push(`【最近失败工具记录】\n${recentErrors.join('\n')}`);

    // Reuse latest screenshot from session or capture live if requested
    let screenshotB64 = '';
    let screenshotMime = 'image/jpeg';
    const lastImgEv = [...events].reverse().find((e) => Array.isArray(e.images) && e.images.length > 0);
    const capName = lastImgEv?.images?.[lastImgEv.images.length - 1]?.capture_name || '';
    if (capName && typeof storage?.readCaptureBase64 === 'function') {
      try {
        const img = await storage.readCaptureBase64(capName);
        if (img?.base64) {
          screenshotB64 = img.base64;
          screenshotMime = img.mime || 'image/jpeg';
        }
      } catch { /* ignore */ }
    }
    if (!screenshotB64 && opts.include_screenshot && typeof runner?.captureScreenshot === 'function') {
      try {
        const shot = await runner.captureScreenshot('', true);
        if (shot?.ok && shot.image_base64) {
          screenshotB64 = shot.image_base64;
          screenshotMime = shot.mime || 'image/jpeg';
        }
      } catch { /* ignore */ }
    }

    const task = await agentBridge.createHandoff({
      kind: 'custom',
      title,
      project: projectId,
      flow_id: flowId,
      intent: 'diagnose_fix',
      note: noteParts.join('\n\n'),
      screenshot_base64: screenshotB64,
      screenshot_mime: screenshotMime,
    });

    const bridgeCfg = configStore?.getAgentBridgeConfig ? configStore.getAgentBridgeConfig() : {};
    const delivery = String(opts.delivery || bridgeCfg.default_delivery || 'mcp_queue');
    let dispatchRes = null;
    if (typeof agentBridge.dispatchHandoff === 'function') {
      dispatchRes = await agentBridge.dispatchHandoff(task.id, {
        delivery,
        agent_id: opts.agent_id || bridgeCfg.target_agent_id || '',
        auto_submit: opts.auto_submit !== undefined ? Boolean(opts.auto_submit) : Boolean(bridgeCfg.auto_submit_window),
      }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
    }

    return {
      ok: true,
      task_id: task.id,
      brief_path: task.brief_path || '',
      delivery,
      dispatch_message: dispatchRes?.message || dispatchRes?.error || '已写入外置 Agent MCP 协作队列',
      session_id: sid,
    };
  }

  return {
    runTurn,
    startBackgroundTurn,
    getSessionSnapshot,
    handoffSessionToExternal,
    cancelRun,
    respondToInteraction,
    sessionStore,
  };
}

// Backwards-compatible legacy generator wrapper (used if any caller invokes assistantEvents directly)
async function* assistantEvents(opts) {
  const { createAgentSessionStore } = require('./agent-sessions');
  const sessionStore = opts.sessionStore || createAgentSessionStore({
    dataDir: opts.configStore?.DATA_DIR || process.cwd(),
    storage: opts.storage,
  });
  const ctrl = createAssistantController({ ...opts, sessionStore });
  const msgs = Array.isArray(opts.messages) ? opts.messages : [];
  const lastUser = [...msgs].reverse().find((m) => m?.role === 'user')?.content || '';
  yield* ctrl.runTurn({
    sessionId: opts.sessionId || '',
    userMessage: opts.userMessage || lastUser,
    legacyMessages: msgs,
    flowId: opts.flowId || '',
    projectId: opts.projectId || 'global',
    mode: opts.mode || '',
    approvalPolicy: opts.approvalPolicy || '',
    providerId: opts.providerId || '',
    attachScreenshot: Boolean(opts.attachScreenshot),
    collectionId: opts.collectionId || '',
    signal: opts.signal || null,
  });
}

module.exports = {
  createAssistantController,
  assistantEvents,
  buildSystemPrompt,
};
