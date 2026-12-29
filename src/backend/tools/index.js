'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { coordinatesFor, updateCoordinates } = require('../../shared/target-coordinates');
const { pickTaskFields } = require('../../shared/auto-task-contract');
const { NODE_TYPES, nodeTypes } = require('../../shared/nodes');
const { newFlow, addNode, findNode, addEdge, normalizeFlowSpec } = require('../../shared/flow');
const { autoLayout } = require('../../shared/layout');
const { compileBuilderDslAsync } = require('../../shared/dsl');
const { revisionOf, requireRevision } = require('../flow-revision');
const { reclassifyFlowConfig } = require('../../shared/options');
const { validateUserCode } = require('../../engine/sandbox');
const {
  projectAnchoredPoint,
  unprojectAnchoredPoint,
  projectAnchoredRegion,
} = require('../../engine/coord-space');
const { cleanSlug: cleanGraphSlug } = require('../../shared/ui-graph-schema');
const {
  getEngineGuide,
  searchSdk,
  listRecipes,
  getRecipe,
  suggestClosest,
} = require('../../shared/sdk-registry');
const { num } = require('../../shared/util');
const { withFlowLock } = require('../locks');
const { TOOL_SCHEMAS, MUTATING } = require('./schemas');
const { hotReloadEngine } = require('../engine-reloader');
const { readFlowScriptSlice, applyScriptEdits } = require('./script-patch');
const { safeWebFetch } = require('./web-fetch');

const UI_REF_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function probeImageMeta(buf, fallbackExt = 'jpg') {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return { format: fallbackExt || 'jpg', width: 0, height: 0 };
  }
  // PNG
  if (
    buf.length >= 24
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 3 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      while (i < buf.length && buf[i] === 0xff) i += 1;
      if (i >= buf.length) break;
      const marker = buf[i];
      i += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (i + 1 >= buf.length) break;
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2 || i + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (i + 7 <= buf.length) {
          return { format: 'jpg', height: buf.readUInt16BE(i + 3), width: buf.readUInt16BE(i + 5) };
        }
        break;
      }
      i += segLen;
    }
    return { format: 'jpg', width: 0, height: 0 };
  }
  // WebP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { format: 'webp', width: w, height: h };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { format: 'webp', width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { format: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    return { format: 'webp', width: 0, height: 0 };
  }
  const cleanExt = String(fallbackExt || 'jpg').replace(/^\./, '').toLowerCase();
  return { format: cleanExt === 'jpeg' ? 'jpg' : (['png', 'jpg', 'webp'].includes(cleanExt) ? cleanExt : 'jpg'), width: 0, height: 0 };
}

function catalog(category) {
  const out = [];
  for (const m of nodeTypes()) {
    if (category && !m.category.includes(category) && m.type !== category) continue;
    out.push({
      type: m.type,
      title: m.title,
      category: m.category,
      description: m.description,
      longRunning: !!m.longRunning,
      isCustom: !!m.isCustom,
      ...(m.isCustom ? { code: m.code || '' } : {}),
      execInput: m.execInput,
      execOutputs: m.execOutputs.map((p) => ({ id: p.id, label: p.label })),
      dataInputs: m.dataInputs.map((p) => ({ id: p.id, label: p.label, type: p.type, default: p.default })),
      dataOutputs: m.dataOutputs.map((p) => ({ id: p.id, label: p.label, type: p.type })),
      props: m.props.map((p) => ({
        id: p.id,
        label: p.label,
        type: p.type,
        default: p.default,
        options: p.options || [],
        help: p.help || '',
      })),
      hint: m.aiHint || m.doc || '',
    });
  }
  return out;
}

function cleanNodeValues(meta, values) {
  const allowedList = [...meta.props.map((p) => p.id), ...meta.dataInputs.map((p) => p.id)];
  const allowed = new Set(allowedList);
  const clean = {};
  const ignored = [];
  const ignoredHints = [];
  if (values && typeof values === 'object') {
    for (const [k, v] of Object.entries(values)) {
      if (allowed.has(k)) clean[k] = v;
      else {
        ignored.push(k);
        const sug = suggestClosest(k, allowedList, 4);
        ignoredHints.push(sug ? `${k} -> 猜你想填 "${sug}"` : `${k} (合法属性: ${allowedList.join(', ')})`);
      }
    }
  }
  return { clean, ignored, ignoredHints };
}

function connectInMemory(flow, srcId, sp, dstId, tpRaw) {
  const src = findNode(flow, srcId);
  const dst = findNode(flow, dstId);
  if (!src || !dst) return { ok: false, error: `源节点(${srcId})或目标节点(${dstId})不存在` };
  const sm = NODE_TYPES[src.type];
  const tm = NODE_TYPES[dst.type];
  if (!sm || !tm) return { ok: false, error: '节点类型未知' };
  let tp = String(tpRaw || '');
  const execOuts = new Set(sm.execOutputs.map((p) => p.id));
  const dataOuts = new Set(sm.dataOutputs.map((p) => p.id));
  const dataIns = new Set(tm.dataInputs.map((p) => p.id));
  let replaced = null;
  if (execOuts.has(sp)) {
    if (!tm.execInput) return { ok: false, error: `目标节点「${tm.title}」没有执行输入` };
    if (tp !== 'in') tp = 'in';
    for (const e of [...flow.edges]) {
      if (e.source === src.id && e.sourceHandle === sp) {
        flow.edges = flow.edges.filter((x) => x !== e);
        replaced = e.id;
      }
    }
  } else if (dataOuts.has(sp)) {
    if (!dataIns.has(tp)) {
      return { ok: false, error: `目标节点「${tm.title}」没有数据输入「${tp}」`, available_inputs: [...dataIns].sort() };
    }
    for (const e of [...flow.edges]) {
      if (e.target === dst.id && e.targetHandle === tp) {
        flow.edges = flow.edges.filter((x) => x !== e);
        replaced = e.id;
      }
    }
  } else {
    return { ok: false, error: `源节点「${sm.title}」没有输出端口「${sp}」`, available_outputs: [...execOuts, ...dataOuts].sort() };
  }
  const edge = addEdge(flow, src.id, sp, dst.id, tp);
  return { ok: true, edge, replaced };
}

function parseEndpoint(spec, refMap) {
  const s = String(spec || '').trim();
  const dot = s.lastIndexOf('.');
  if (dot <= 0 || dot === s.length - 1) return null;
  const nodeRef = s.slice(0, dot).trim();
  const port = s.slice(dot + 1).trim();
  const nodeId = (refMap && refMap.get(nodeRef)) || nodeRef;
  return { nodeId, port };
}

const VALID_APPLY_OPS = [
  'add_node', 'update_node', 'delete_node',
  'connect', 'delete_edge',
  'set_variable', 'delete_variable',
  'set_options', 'set_params', 'reclassify_config',
  'set_script', 'update_flow',
];

const APPLY_OP_HINTS = {
  set_flow_spec: 'update_flow',
  set_spec: 'update_flow',
  set_meta: 'update_flow',
  update_meta: 'update_flow',
  update_script: 'set_script',
  set_code: 'set_script',
  add_edge: 'connect',
  connect_nodes: 'connect',
  remove_node: 'delete_node',
  remove_edge: 'delete_edge',
  add_variable: 'set_variable',
  remove_variable: 'delete_variable',
  set_flow_options: 'set_options',
  set_flow_params: 'set_params',
};

function suggestApplyOp(rawKind) {
  const k = String(rawKind || '').trim().toLowerCase();
  if (!k) return VALID_APPLY_OPS[0];
  if (APPLY_OP_HINTS[k]) return APPLY_OP_HINTS[k];
  let best = '';
  let bestDist = Infinity;
  for (const cand of VALID_APPLY_OPS) {
    const m = k.length;
    const n = cand.length;
    const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
    for (let i = 0; i <= m; i += 1) dp[i][0] = i;
    for (let j = 0; j <= n; j += 1) dp[0][j] = j;
    for (let i = 1; i <= m; i += 1) {
      for (let j = 1; j <= n; j += 1) {
        const cost = k[i - 1] === cand[j - 1] ? 0 : 1;
        dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      }
    }
    if (dp[m][n] < bestDist) {
      bestDist = dp[m][n];
      best = cand;
    }
  }
  return bestDist <= Math.max(4, Math.floor(k.length * 0.6)) ? best : '';
}

function createToolkit({
  sidecarStore = null,
  storage, projectStore = null, customNodeStore = null, collectionStore = null, agentBridge = null,
  runner, configStore, llm, broadcast, childSession = null, autoTaskManager = null, liveDebug = null, demoRecorder = null, benchmarkStore = null, uiGraphStore = null, uiGraphRecorder = null, rootDir = '', onRestartRequest = null, getSupervisor = null, getAssistantController = null,
}) {
  function notifyFlowUpdated(flowId, source = 'ai') {
    if (typeof broadcast === 'function') {
      broadcast({ type: 'flow_updated', flow_id: flowId, source });
      broadcast({ type: 'library_updated', source });
    }
  }
  const instanceId = require('node:crypto').randomUUID();
  const context = flowId => require('../handoff-context').handoffContext({ storage, runner, instanceId }, flowId);

  function resolveUiGraphTarget(args = {}, { allowCreate = false, strictProjectForMutation = false } = {}) {
    const reqProjRaw = String(args?.project || '').trim();
    const reqProj = reqProjRaw ? cleanGraphSlug(reqProjRaw, 'global') : '';
    const reqGid = String(args?.graph_id || 'default').trim() || 'default';
    if (!uiGraphStore) return { ok: false, error: 'UI 路由图服务未启用' };
    const existing = uiGraphStore.resolveGraph
      ? uiGraphStore.resolveGraph(reqGid, reqProj)
      : uiGraphStore.get(reqProj || 'global', reqGid);
    if (existing) {
      const boundList = Array.isArray(existing.bound_projects) ? existing.bound_projects : [];
      const projectMatches = !reqProj
        || reqProj === 'global'
        || existing.project === reqProj
        || boundList.includes(reqProj);
      if (!strictProjectForMutation || projectMatches) {
        return { ok: true, project: existing.project, graphId: existing.id, graph: existing };
      }
    }
    if (allowCreate) {
      return { ok: true, project: reqProj || 'global', graphId: reqGid, graph: null };
    }
    return { ok: false, error: `未找到 UI 路由图: ${reqProj || 'global'}/${reqGid}` };
  }

  async function runToolUnlocked(name, args = {}) {
    const a = args || {};
    const saveSource = a._source || 'ai';
    try {
      if (name === 'reload_engine') {
        return hotReloadEngine({
          runner,
          rootDir,
          onRestartRequest,
          fullRestart: Boolean(a.full_restart),
        });
      }
      if (name === 'get_engine_guide') return require('../../shared/sdk-registry').getEngineGuide(a.topic || '');
      if (name === 'search_sdk') return require('../../shared/sdk-registry').searchSdk(a.query || '', a.category || '');
      if (name === 'list_recipes') return require('../../shared/sdk-registry').listRecipes(a.query || '', a.mode || '');
      if (name === 'get_recipe') return require('../../shared/sdk-registry').getRecipe(a.id || '');
      if (name === 'get_child_session_status') {
        if (!childSession) return { ok: true, available: false, connected: false, detail: '子会话管理器未初始化' };
        return { ok: true, ...(await childSession.getStatus()) };
      }
      if (name === 'connect_child_session') {
        if (!childSession) return { ok: false, error: '子会话管理器未初始化' };
        if (a.resolution || a.fps) {
          childSession.saveConfig?.({
            ...(a.resolution ? { resolution: a.resolution } : {}),
            ...(a.fps ? { fps: Number(a.fps) } : {}),
          });
        }
        if (a.show_preview) {
          await childSession.connect({ showPreview: true, resolution: a.resolution || '', fps: Number(a.fps || 0) });
        }
        const timeoutMs = Math.max(8000, Math.min(90000, Number(a.timeout_sec || 32) * 1000));
        const res = await childSession.ensureConnected({ timeoutMs });
        return { ok: true, ...res, status: await childSession.getStatus() };
      }
      if (name === 'get_ocr_status') {
        if (!runner?.ocrStatus) return { ok: false, error: 'OCR 状态查询接口不可用' };
        return await runner.ocrStatus(true);
      }
      if (name === 'get_handoff_context') return await context(a.flow_id);
      if (name === 'table_batch') {
        const { _source, ...input } = a;
        return { ok: true, ...await autoTaskManager.tableBatch(input) };
      }
      if (name === 'compare_flow_offline') return await require('../offline-comparison').compareFlowOffline({ storage, runner }, a);
      if (name === 'adapt_ui_graph') {
        const { _source, ...input } = a;
        return await require('../ui-graph-adaptation').adaptUiGraph({ uiGraphStore, runner, storage, broadcast }, input);
      }
      if (name === 'inspect_ui_controls') return await require('../ui-automation').inspectUiControls(a);
      if (name === 'ui_control_action') return await require('../ui-automation').performUiControlAction(a);
      if (name === 'toggle_sentinel_trigger') {
        if (!runner || typeof runner.toggleSentinelTrigger !== 'function') {
          return { ok: false, error: '当前运行器不支持哨兵触发器热开关' };
        }
        return runner.toggleSentinelTrigger(a.run_id, a.trigger_id, Boolean(a.enabled));
      }
      if (name === 'review_bundle_export' || name === 'export_bundle') {
        return await require('../bundle-export-tool').exportTool(
          {storage,runner,autoTaskManager,projectStore,customNodeStore,sidecarStore,uiGraphStore},name,a);
      }
      if (['preview_bundle', 'apply_bundle', 'get_bundle_rollback', 'undo_bundle'].includes(name)) {
        const services = { storage, runner, autoTaskManager, projectStore, customNodeStore, sidecarStore, childSession, broadcast, configStore };
        const change = require('../bundle-changes');
        if (name === 'preview_bundle') return await change.previewBundle(services, a.bundle);
        if (name === 'get_bundle_rollback') return { ok: true, version: change.lastBundle(services) };
        if (a.confirm !== true) throw new Error('请先确认变更清单并明确授权');
        if (name === 'apply_bundle') return await change.applyBundle(services, a.preview_id);
        return await change.undoBundle(services, a.rollback_id);
      }
      if (name === 'list_auto_tasks') {
        if (!autoTaskManager) return { ok: true, tasks: [], active_executions: [] };
        const schedule = a.include_schedule === true ? await autoTaskManager.schedulePreview() : undefined;
        return { ok: true, ...autoTaskManager.getSnapshot(), ...(schedule ? { schedule } : {}) };
      }
      if (name === 'create_auto_task') {
        if (!autoTaskManager) return { ok: false, error: '自动任务管理器未初始化' };
        const task = autoTaskManager.create({
          execution_mode: 'child_session', enabled: false, trigger: { type: 'manual' },
          post_action: { type: 'notify' }, ...pickTaskFields(a),
        });
        return { ok: true, task_id: task.id, task };
      }
      if (name === 'update_auto_task') {
        if (!autoTaskManager) return { ok: false, error: '自动任务管理器未初始化' };
        const patch = pickTaskFields(a);
        const task = autoTaskManager.update(a.task_id, patch);
        if (!task) return { ok: false, error: `自动任务不存在: ${a.task_id}` };
        return { ok: true, task_id: task.id, task };
      }
      if (name === 'delete_auto_task') {
        if (!autoTaskManager) return { ok: false, error: '自动任务管理器未初始化' };
        const deleted = autoTaskManager.remove(a.task_id);
        return { ok: deleted, deleted };
      }
      if (name === 'run_auto_task') {
        if (!autoTaskManager) return { ok: false, error: '自动任务管理器未初始化' };
        const { _source, ...input } = a;
        const options = require('../../shared/auto-task-contract').parseTaskRunOptions(input);
        const started = await autoTaskManager.launch(a.task_id, { ...options, source: 'ai' });
        return { ok: true, ...started };
      }
      if (name === 'set_auto_task_profile') {
        if (!autoTaskManager) return { ok: false, error: '自动任务管理器未初始化' };
        const task = autoTaskManager.setActiveProfile(a.task_id, a.profile_id ?? '');
        if (!task) return { ok: false, error: `自动任务不存在: ${a.task_id}` };
        return { ok: true, task_id: task.id, active_profile: task.active_profile || '', task };
      }

      if (name === 'list_node_types') return { ok: true, nodes: catalog(a.category) };

      if (name === 'list_projects') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const projects = projectStore.list();
        const flows = await storage.listFlows();
        const counts = new Map();
        for (const f of flows) counts.set(f.project || 'global', (counts.get(f.project || 'global') || 0) + 1);
        return {
          ok: true,
          projects: projects.map((p) => ({ ...p, flow_count: counts.get(p.id) || 0 })),
        };
      }

      if (name === 'create_project') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const project = projectStore.create(a);
        broadcast?.({ type: 'library_updated', source: saveSource });
        return { ok: true, project_id: project.id, project };
      }

      if (name === 'update_project') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const updated = projectStore.update(a.project_id, a);
        if (!updated) return { ok: false, error: `项目不存在: ${a.project_id}` };
        broadcast?.({ type: 'library_updated', source: saveSource });
        return { ok: true, project_id: updated.id, project: updated };
      }

      if (name === 'list_project_knowledge') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const { toSummary } = require('../knowledge-store');
        const knowledge = projectStore.listKnowledge(a.project_id, {
          category: a.category || '',
          verification: a.verification || '',
          tag: a.tag || '',
          linked_screen: a.linked_screen || '',
          linked_flow: a.linked_flow || '',
          locked: a.locked,
        });
        if (knowledge === null) return { ok: false, error: `项目不存在: ${a.project_id}` };
        const summaryOnly = Boolean(a.summary_only);
        const health = projectStore.knowledgeHealth(a.project_id);
        return {
          ok: true,
          project_id: a.project_id,
          summary_only: summaryOnly,
          count: knowledge.length,
          verified_count: health?.verified_count ?? 0,
          hypothesis_count: health?.hypothesis_count ?? 0,
          locked_count: health?.locked_count ?? 0,
          pending_proposals_count: health?.pending_proposals_count ?? 0,
          tags: projectStore.knowledgeTags(a.project_id) || [],
          knowledge: summaryOnly ? knowledge.map(toSummary) : knowledge,
        };
      }

      if (name === 'search_project_knowledge') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const sr = projectStore.searchKnowledge(a.project_id, {
          query: a.query || a.q || '',
          category: a.category || '',
          verification: a.verification || '',
          tags: Array.isArray(a.tags) ? a.tags : (a.tag ? [a.tag] : []),
          linked_screen: a.linked_screen || '',
          linked_flow: a.linked_flow || '',
          linked_asset: a.linked_asset || '',
          linked_config: a.linked_config || '',
          top_k: a.top_k,
          summary_only: Boolean(a.summary_only),
        });
        if (sr === null) return { ok: false, error: `项目不存在: ${a.project_id}` };
        return {
          ok: true,
          project_id: a.project_id,
          query: a.query || a.q || '',
          total_matched: sr.total_matched,
          count: sr.results.length,
          results: sr.results,
        };
      }

      if (name === 'get_project_knowledge') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const ids = Array.isArray(a.ids) && a.ids.length
          ? a.ids
          : (a.item_id ? [a.item_id] : (a.id ? [a.id] : []));
        if (!ids.length) return { ok: false, error: '请提供 ids 或 item_id' };
        const items = projectStore.getKnowledgeByIds(a.project_id, ids);
        if (items === null) return { ok: false, error: `项目不存在: ${a.project_id}` };
        return {
          ok: true,
          project_id: a.project_id,
          count: items.length,
          items,
          item: items[0] || null,
        };
      }

      if (name === 'upsert_project_knowledge') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const projId = a.project_id || a.project || '';
        const srcEntry = (a.entry && typeof a.entry === 'object' && !Array.isArray(a.entry))
          ? { ...a.entry, ...a }
          : a;
        const detailVal = srcEntry.detail !== undefined && srcEntry.detail !== ''
          ? srcEntry.detail
          : (srcEntry.content ?? srcEntry.body ?? srcEntry.description ?? '');
        const res = projectStore.upsertKnowledge(projId, {
          id: srcEntry.id || '',
          category: srcEntry.category || '',
          title: srcEntry.title || '',
          detail: detailVal,
          tags: srcEntry.tags,
          links: srcEntry.links,
          images: srcEntry.images,
          source: srcEntry.source || (srcEntry.id ? '' : (saveSource || 'agent')),
          verification: srcEntry.verification || '',
          evidence: srcEntry.evidence !== undefined ? srcEntry.evidence : undefined,
          reason: srcEntry.reason || '',
          supersedes: Array.isArray(srcEntry.supersedes) ? srcEntry.supersedes : [],
        }, { actor: 'agent' });
        if (!res) return { ok: false, error: `项目不存在: ${projId}` };
        broadcast?.({ type: 'library_updated', source: saveSource, knowledge_project: projId });
        return {
          ok: true,
          project_id: projId,
          item: res.item,
          blocked_by_lock: Boolean(res.blocked_by_lock),
          proposal_saved: Boolean(res.proposal_saved),
          ...(res.proposal ? { proposal: res.proposal } : {}),
          ...(res.blocked_by_lock ? { note: '目标条目已被用户锁定（locked=true），本次修订已保存为待审建议等待用户在知识库工作台确认。' } : {}),
          count: res.knowledge.length,
          removed_superseded: res.removed_superseded || [],
          skipped_locked_supersedes: res.skipped_locked_supersedes || [],
          potential_conflicts: res.potential_conflicts || [],
        };
      }

      if (name === 'delete_project_knowledge') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const res = projectStore.deleteKnowledge(a.project_id, a.item_id, { actor: 'agent' });
        if (!res) return { ok: false, error: `项目不存在: ${a.project_id}` };
        if (res.blocked_by_lock) {
          return {
            ok: false,
            blocked_by_lock: true,
            error: `条目 ${a.item_id} 已被用户锁定（locked=true），禁止 Agent 直接删除，请提示用户在知识库工作台确认。`,
          };
        }
        if (res.deleted) broadcast?.({ type: 'library_updated', source: saveSource, knowledge_project: a.project_id });
        return { ok: true, deleted: res.deleted, count: res.knowledge.length };
      }

      if (name === 'list_flows') {
        let flows = await storage.listFlows();
        const projFilter = a.project || a.project_id || '';
        if (projFilter) flows = flows.filter((f) => f.project === projFilter);
        return { ok: true, flows };
      }

      if (name === 'sync_catalog') {
        return await require('../catalog-sync').syncCatalog({ storage, configStore, broadcast }, a);
      }
      if (name === 'get_flow') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        return { ok: true, flow, revision: revisionOf(flow), validation: await storage.validateFlow(flow) };
      }

      if (name === 'create_flow') {
        const effProject = a.project || a.project_id || 'global';
        const effWinTitle = a.window_title !== undefined ? a.window_title : (a.target?.window_title);
        const effRefW = a.reference_width !== undefined ? a.reference_width : a.target?.reference_width;
        const effRefH = a.reference_height !== undefined ? a.reference_height : a.target?.reference_height;
        if (a.recipe_id) {
          const rec = getRecipe(a.recipe_id);
          if (!rec.ok) return rec;
          const tpl = rec.recipe.template;
          if (tpl.mode === 'script') {
            return runToolUnlocked('create_script_flow', {
              ...tpl,
              name: a.name || tpl.name,
              description: a.description !== undefined ? a.description : tpl.description,
              window_title: effWinTitle !== undefined ? effWinTitle : (tpl.target?.window_title || ''),
              reference_width: effRefW !== undefined ? effRefW : tpl.target?.reference_width,
              reference_height: effRefH !== undefined ? effRefH : tpl.target?.reference_height,
              coord_fit: a.coord_fit ?? a.target?.coord_fit ?? tpl.target?.coord_fit,
              coord_inset: a.coord_inset ?? a.target?.coord_inset ?? tpl.target?.coord_inset,
              supports_child_session: a.supports_child_session !== undefined ? a.supports_child_session : tpl.supports_child_session,
              execution_mode: a.execution_mode || tpl.settings?.execution_mode || 'local',
              project: effProject,
              folder: a.folder || '',
              kind: a.kind || tpl.kind || 'main',
              _source: saveSource,
            });
          }
          return runToolUnlocked('build_flow', {
            ...tpl,
            name: a.name || tpl.name,
            description: a.description !== undefined ? a.description : tpl.description,
            window_title: effWinTitle !== undefined ? effWinTitle : (tpl.target?.window_title || ''),
            reference_width: effRefW !== undefined ? effRefW : tpl.target?.reference_width,
            reference_height: effRefH !== undefined ? effRefH : tpl.target?.reference_height,
            coord_fit: a.coord_fit ?? a.target?.coord_fit ?? tpl.target?.coord_fit,
            coord_inset: a.coord_inset ?? a.target?.coord_inset ?? tpl.target?.coord_inset,
            supports_child_session: a.supports_child_session !== undefined ? a.supports_child_session : tpl.supports_child_session,
            execution_mode: a.execution_mode || tpl.settings?.execution_mode || 'local',
            project: effProject,
            folder: a.folder || '',
            kind: a.kind || tpl.kind || 'main',
            _source: saveSource,
          });
        }
        const flow = await storage.createFlow({
          name: a.name || '未命名任务流',
          description: a.description || '',
          spec: a.spec ? normalizeFlowSpec(a.spec) : undefined,
          window_title: effWinTitle || '',
          ...coordinatesFor(a),
          supports_child_session: a.supports_child_session !== false,
          settings: a.execution_mode ? { execution_mode: a.execution_mode } : undefined,
          project: effProject,
          folder: a.folder || '',
          kind: a.kind || 'main',
          mode: a.mode === 'script' ? 'script' : 'blueprint',
          script: typeof a.script === 'string' ? a.script : '',
        });
        broadcast?.({ type: 'flow_created', flow_id: flow.id, source: saveSource });
        broadcast?.({ type: 'library_updated', source: saveSource });
        return { ok: true, flow_id: flow.id, flow };
      }

      if (name === 'build_flow') {
        const projectId = String(a.project || a.project_id || 'global').trim() || 'global';
        let winTitle = String(a.window_title ?? a.target?.window_title ?? '');
        if (!winTitle && projectStore) {
          const proj = projectStore.get(projectId);
          if (proj && proj.window_title) winTitle = proj.window_title;
        }
        const flow = newFlow({
          name: a.name || '未命名任务流',
          description: a.description || '',
          spec: a.spec ? normalizeFlowSpec(a.spec) : undefined,
          window_title: winTitle,
          ...coordinatesFor(a),
          supports_child_session: a.supports_child_session !== false,
          settings: a.execution_mode ? { execution_mode: a.execution_mode } : undefined,
          project: projectId,
          folder: a.folder || '',
          kind: a.kind || 'main',
          options: Array.isArray(a.options) ? a.options : [],
          option_presets: Array.isArray(a.option_presets) ? a.option_presets : [],
          params: Array.isArray(a.params) ? a.params : [],
          param_presets: Array.isArray(a.param_presets) ? a.param_presets : [],
        });
        // Reset start node so we can honor explicit start in a.nodes or create default
        flow.nodes = [];
        flow.edges = [];
        if (Array.isArray(a.variables)) {
          flow.variables = a.variables.map((v) => ({
            name: String(v.name || '').trim(),
            type: String(v.type || 'number'),
            initial: v.initial !== undefined ? v.initial : (v.type === 'number' ? 0 : (v.type === 'boolean' ? false : '')),
          })).filter((v) => v.name);
        }

        const refMap = new Map();
        const nodeSpecs = Array.isArray(a.nodes) ? a.nodes : [];
        const ignoredValueHints = [];
        let hasStart = false;
        for (let i = 0; i < nodeSpecs.length; i += 1) {
          const ns = nodeSpecs[i];
          if (!ns || typeof ns !== 'object') return { ok: false, error: `nodes[${i}] 无效` };
          const typeId = String(ns.type || ns.node_type || '');
          const meta = NODE_TYPES[typeId];
          if (!meta) return { ok: false, error: `nodes[${i}] 未知节点类型: ${typeId}` };
          if (typeId === 'control.start') {
            if (hasStart) return { ok: false, error: '任务流不能包含多个 control.start 节点' };
            hasStart = true;
          }
          const { clean, ignoredHints } = cleanNodeValues(meta, ns.values);
          if (ignoredHints.length) {
            ignoredValueHints.push({ ref: String(ns.ref || `n${i}`), type: typeId, hints: ignoredHints });
          }
          const created = addNode(flow, typeId, num(ns.x, 0), num(ns.y, 0), ns.title || null, clean);
          const ref = String(ns.ref || (typeId === 'control.start' ? 'start' : `n${i}`));
          refMap.set(ref, created.id);
        }
        if (!hasStart) {
          const startNode = addNode(flow, 'control.start', 80, 100, '开始');
          flow.nodes.unshift(flow.nodes.pop());
          refMap.set('start', startNode.id);
        }

        const edgeSpecs = Array.isArray(a.edges) ? a.edges : [];
        for (let i = 0; i < edgeSpecs.length; i += 1) {
          const es = edgeSpecs[i];
          let fromEp = null;
          let toEp = null;
          if (Array.isArray(es) && es.length >= 2) {
            fromEp = parseEndpoint(es[0], refMap);
            toEp = parseEndpoint(es[1], refMap);
          } else if (es && typeof es === 'object') {
            fromEp = es.from ? parseEndpoint(es.from, refMap) : { nodeId: refMap.get(es.source) || es.source, port: es.source_port || es.sourceHandle };
            toEp = es.to ? parseEndpoint(es.to, refMap) : { nodeId: refMap.get(es.target) || es.target, port: es.target_port || es.targetHandle };
          }
          if (!fromEp || !toEp) return { ok: false, error: `edges[${i}] 格式错误，应为 ["refA.port","refB.port"]` };
          const cRes = connectInMemory(flow, fromEp.nodeId, fromEp.port, toEp.nodeId, toEp.port);
          if (!cRes.ok) return { ok: false, error: `edges[${i}] 连线失败：${cRes.error}` };
        }

        autoLayout(flow, { onlyMissing: true });
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 一键构建任务流' });
        broadcast?.({ type: 'flow_created', flow_id: saved.id, source: saveSource });
        broadcast?.({ type: 'library_updated', source: saveSource });
        const validation = await storage.validateFlow(saved);
        return {
          ok: true,
          flow_id: saved.id,
          refs: Object.fromEntries(refMap.entries()),
          ...(ignoredValueHints.length ? { ignored_value_hints: ignoredValueHints } : {}),
          validation,
        };
      }

      if (name === 'apply_ops') {
        const current = await storage.loadFlow(a.flow_id);
        if (!current) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        requireRevision(current, a.expected_revision);
        const ops = Array.isArray(a.ops) ? a.ops : [];
        if (!ops.length) return { ok: false, error: 'ops 不能为空' };

        const draft = JSON.parse(JSON.stringify(current));
        const refMap = new Map();
        const ignoredValueHints = [];

        for (let i = 0; i < ops.length; i += 1) {
          const op = ops[i];
          if (!op || typeof op !== 'object') {
            return { ok: false, failed_index: i, error: '操作对象无效' };
          }
          const kind = String(op.op || op.type || '').trim();
          if (kind === 'add_node') {
            const typeId = String(op.node_type || op.nodeType || '');
            const meta = NODE_TYPES[typeId];
            if (!meta) return { ok: false, failed_index: i, error: `未知节点类型: ${typeId}` };
            if (typeId === 'control.start' && draft.nodes.some((n) => n.type === 'control.start')) {
              return { ok: false, failed_index: i, error: '任务流已有开始节点' };
            }
            const { clean, ignoredHints } = cleanNodeValues(meta, op.values);
            if (ignoredHints.length) ignoredValueHints.push({ op_index: i, type: typeId, hints: ignoredHints });
            const x = op.x !== undefined ? num(op.x, 0) : Math.max(0, ...draft.nodes.map((n) => num(n.x, 0))) + 300;
            const y = op.y !== undefined ? num(op.y, 180) : 180;
            const created = addNode(draft, typeId, x, y, op.title || null, clean);
            if (op.ref) refMap.set(String(op.ref), created.id);
          } else if (kind === 'update_node') {
            const nid = refMap.get(op.node_id) || op.node_id;
            const node = findNode(draft, nid);
            if (!node) return { ok: false, failed_index: i, error: `节点不存在: ${op.node_id}` };
            const meta = NODE_TYPES[node.type];
            if (op.title !== undefined) node.title = String(op.title || '');
            if (op.x !== undefined && op.x !== null) node.x = num(op.x, node.x);
            if (op.y !== undefined && op.y !== null) node.y = num(op.y, node.y);
            if (op.values && typeof op.values === 'object') {
              const { clean, ignoredHints } = meta ? cleanNodeValues(meta, op.values) : { clean: op.values, ignoredHints: [] };
              if (ignoredHints.length) ignoredValueHints.push({ op_index: i, node_id: node.id, type: node.type, hints: ignoredHints });
              node.values = { ...(node.values || {}), ...clean };
            }
          } else if (kind === 'delete_node') {
            const nid = refMap.get(op.node_id) || op.node_id;
            const node = findNode(draft, nid);
            if (!node) return { ok: false, failed_index: i, error: `节点不存在: ${op.node_id}` };
            if (node.type === 'control.start') return { ok: false, failed_index: i, error: '不能删除开始节点' };
            draft.nodes = draft.nodes.filter((n) => n.id !== node.id);
            draft.edges = draft.edges.filter((e) => e.source !== node.id && e.target !== node.id);
          } else if (kind === 'connect') {
            let fromEp = null;
            let toEp = null;
            if (op.from && op.to) {
              fromEp = parseEndpoint(op.from, refMap);
              toEp = parseEndpoint(op.to, refMap);
            } else {
              fromEp = { nodeId: refMap.get(op.source_node) || op.source_node, port: op.source_port };
              toEp = { nodeId: refMap.get(op.target_node) || op.target_node, port: op.target_port };
            }
            if (!fromEp || !toEp) return { ok: false, failed_index: i, error: 'connect 端口格式无效' };
            const cRes = connectInMemory(draft, fromEp.nodeId, fromEp.port, toEp.nodeId, toEp.port);
            if (!cRes.ok) return { ok: false, failed_index: i, error: cRes.error };
          } else if (kind === 'delete_edge') {
            const before = draft.edges.length;
            draft.edges = draft.edges.filter((e) => e.id !== op.edge_id);
            if (draft.edges.length === before) return { ok: false, failed_index: i, error: `连线不存在: ${op.edge_id}` };
          } else if (kind === 'set_variable') {
            const vname = String(op.name || '').trim();
            if (!vname) return { ok: false, failed_index: i, error: '变量名不能为空' };
            draft.variables = draft.variables || [];
            const existing = draft.variables.find((v) => v.name === vname);
            const vtype = String(op.var_type || op.type_name || existing?.type || 'number');
            const initial = op.initial !== undefined ? op.initial : (existing ? existing.initial : 0);
            if (existing) { existing.type = vtype; existing.initial = initial; }
            else draft.variables.push({ name: vname, type: vtype, initial });
          } else if (kind === 'delete_variable') {
            draft.variables = (draft.variables || []).filter((v) => v.name !== op.name);
          } else if (kind === 'set_options') {
            if (Array.isArray(op.options)) draft.options = op.options;
            if (Array.isArray(op.option_presets)) draft.option_presets = op.option_presets;
          } else if (kind === 'set_params') {
            if (Array.isArray(op.params)) draft.params = op.params;
            if (Array.isArray(op.param_presets)) draft.param_presets = op.param_presets;
          } else if (kind === 'reclassify_config') {
            const res = reclassifyFlowConfig(draft, op.key, op.to);
            if (!res.ok) return { ok: false, failed_index: i, error: res.error };
          } else if (kind === 'set_script') {
            if (typeof op.script !== 'string') return { ok: false, failed_index: i, error: 'set_script 缺少 script 字符串' };
            const syn = validateUserCode(op.script, 'async');
            if (!syn.ok) return { ok: false, failed_index: i, error: `脚本语法错误：${syn.error}` };
            draft.script = op.script;
            if (op.mode === 'script' || op.mode === 'blueprint') draft.mode = op.mode;
          } else if (kind === 'update_flow') {
            const nested = (op.updates && typeof op.updates === 'object' && !Array.isArray(op.updates)) ? op.updates : {};
            const u = { ...nested, ...op };
            let appliedFields = 0;
            if (u.name !== undefined && String(u.name).trim()) { draft.name = String(u.name); appliedFields += 1; }
            if (u.description !== undefined) { draft.description = String(u.description); appliedFields += 1; }
            if (u.project !== undefined && String(u.project).trim()) { draft.project = String(u.project).trim(); appliedFields += 1; }
            if (u.folder !== undefined) { draft.folder = String(u.folder); appliedFields += 1; }
            if (u.kind !== undefined && ['main', 'sub', 'tool'].includes(String(u.kind))) { draft.kind = String(u.kind); appliedFields += 1; }
            if (Array.isArray(u.tags)) { draft.tags = u.tags.map((t) => String(t)).filter(Boolean); appliedFields += 1; }
            if (u.spec && typeof u.spec === 'object') { draft.spec = normalizeFlowSpec({ ...(draft.spec || {}), ...u.spec }); appliedFields += 1; }
            if (u.supports_child_session !== undefined) { draft.supports_child_session = Boolean(u.supports_child_session); appliedFields += 1; }
            if (u.settings && typeof u.settings === 'object' && !Array.isArray(u.settings)) {
              draft.settings = { ...(draft.settings || {}), ...u.settings };
              appliedFields += 1;
            }
            const tObj = {
              ...((nested.target && typeof nested.target === 'object') ? nested.target : {}),
              ...((op.target && typeof op.target === 'object') ? op.target : {}),
            };
            const wt = u.window_title !== undefined ? u.window_title : tObj.window_title;
            draft.target ||= {};
            if (updateCoordinates(draft.target, { ...u, target: tObj })) appliedFields += 1;
            const hwndIn = u.hwnd !== undefined ? u.hwnd : tObj.hwnd;
            const clsIn = u.class_name !== undefined ? u.class_name : tObj.class_name;
            const procIn = u.process_name !== undefined ? u.process_name : tObj.process_name;
            if (wt !== undefined || hwndIn !== undefined || clsIn !== undefined || procIn !== undefined) {
              draft.target = draft.target || {};
              if (wt !== undefined) { draft.target.window_title = String(wt); appliedFields += 1; }
              if (hwndIn !== undefined) { draft.target.hwnd = Number(hwndIn) || 0; appliedFields += 1; }
              if (clsIn !== undefined) { draft.target.class_name = String(clsIn || ''); appliedFields += 1; }
              if (procIn !== undefined) { draft.target.process_name = String(procIn || ''); appliedFields += 1; }
            }
            if (appliedFields === 0) {
              return {
                ok: false,
                failed_index: i,
                error: 'apply_ops.update_flow 未提供任何可识别的有效字段（支持 window_title/reference_width/reference_height/target/name/description/spec/supports_child_session/settings/project/folder/kind/tags，可直接平铺或放在 updates 对象内）',
              };
            }
          } else {
            const suggested = suggestApplyOp(kind);
            return {
              ok: false,
              failed_index: i,
              error: `未知操作类型: ${kind}${suggested ? `（你是不是想用 "${suggested}"？）` : ''}。支持的操作：${VALID_APPLY_OPS.join(', ')}`,
              ...(suggested ? { did_you_mean: suggested } : {}),
              valid_ops: VALID_APPLY_OPS,
            };
          }
        }

        const saved = await storage.saveFlow(draft, {
          snapshot: saveSource === 'supervisor' ? true : undefined,
          source: saveSource,
          reason: String(a.reason || (saveSource === 'supervisor' ? 'AI 监督修复' : 'AI 批量修改')),
        });
        notifyFlowUpdated(saved.id, saveSource);
        return {
          ok: true,
          flow_id: saved.id,
          applied: ops.length,
          refs: Object.fromEntries(refMap.entries()),
          ...(ignoredValueHints.length ? { ignored_value_hints: ignoredValueHints } : {}),
          validation: await storage.validateFlow(saved),
        };
      }

      if (name === 'move_flow') {
        const saved = await storage.moveFlow(a.flow_id, a);
        if (!saved) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, flow: saved };
      }

      if (name === 'set_flow_options') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        flow.options = Array.isArray(a.options) ? a.options : [];
        if (Array.isArray(a.option_presets)) flow.option_presets = a.option_presets;
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 更新配置项定义' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, options: saved.options, validation: await storage.validateFlow(saved) };
      }

      if (name === 'set_option_values') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        if (a.values && typeof a.values === 'object' && !Array.isArray(a.values)) {
          flow.option_values = { ...(flow.option_values || {}), ...a.values };
        }
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 更新默认运行策略值' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, option_values: saved.option_values };
      }

      if (name === 'set_flow_params') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        flow.params = Array.isArray(a.params) ? a.params : [];
        if (Array.isArray(a.param_presets)) flow.param_presets = a.param_presets;
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 更新流程参数定义' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, params: saved.params, validation: await storage.validateFlow(saved) };
      }

      if (name === 'set_param_values') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        if (a.values && typeof a.values === 'object' && !Array.isArray(a.values)) {
          flow.param_values = { ...(flow.param_values || {}), ...a.values };
        }
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 更新默认流程参数值' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, param_values: saved.param_values };
      }

      if (name === 'update_flow_settings') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        if (a.supports_child_session !== undefined) {
          flow.supports_child_session = Boolean(a.supports_child_session);
        }
        if (a.settings && typeof a.settings === 'object') {
          flow.settings = { ...(flow.settings || {}), ...a.settings };
        }
        if (a.supervisor && typeof a.supervisor === 'object') {
          flow.supervisor = { ...(flow.supervisor || {}), ...a.supervisor };
        }
        if (Array.isArray(a.watchers)) {
          flow.watchers = a.watchers;
        }
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 更新流程设置' });
        notifyFlowUpdated(saved.id, saveSource);
        return {
          ok: true,
          flow_id: saved.id,
          supports_child_session: saved.supports_child_session,
          settings: saved.settings,
          supervisor: saved.supervisor,
          watchers: saved.watchers,
        };
      }

      if (name === 'update_flow') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        requireRevision(flow, a.expected_revision);
        if (a.name) flow.name = String(a.name);
        if (a.description !== undefined) flow.description = String(a.description);
        if (a.spec && typeof a.spec === 'object') {
          flow.spec = normalizeFlowSpec({ ...(flow.spec || {}), ...a.spec });
        }
        if (a.supports_child_session !== undefined) {
          flow.supports_child_session = Boolean(a.supports_child_session);
        }
        const tObj = (a.target && typeof a.target === 'object') ? a.target : {};
        const wt = a.window_title !== undefined ? a.window_title : tObj.window_title;
        flow.target ||= {};
        if (wt !== undefined) flow.target.window_title = String(wt || '');
        updateCoordinates(flow.target, a);
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 更新流程信息' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, flow: saved };
      }

      if (name === 'set_flow_spec') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const patch = (a.spec && typeof a.spec === 'object') ? a.spec : a;
        const merged = { ...(flow.spec || {}) };
        for (const k of ['user_goal', 'non_negotiables', 'priorities', 'target_cycle_sec', 'acceptance_criteria', 'acceptance_rules', 'strategy_notes']) {
          if (patch[k] !== undefined) merged[k] = patch[k];
        }
        if (merged.acceptance_rules !== undefined) {
          const errors = require('../../shared/acceptance').validateAcceptanceRules(merged.acceptance_rules);
          if (errors.length) throw new Error(errors.join(' / '));
        }
        flow.spec = normalizeFlowSpec(merged);
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 更新任务流需求契约 (Flow Spec)' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, spec: saved.spec, validation: await storage.validateFlow(saved) };
      }

      if (name === 'duplicate_flow') {
        const flow = await storage.duplicateFlowById(a.flow_id, a.name || null);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        broadcast?.({ type: 'flow_created', flow_id: flow.id, source: saveSource });
        broadcast?.({ type: 'library_updated', source: saveSource });
        return { ok: true, flow_id: flow.id, flow };
      }

      if (name === 'delete_flow') {
        const active = runner.activeSummary();
        if (active && active.flow_id === a.flow_id && ['running', 'paused', 'stopping'].includes(active.status)) {
          return { ok: false, error: '任务流正在运行，无法删除' };
        }
        const deleted = await storage.deleteFlow(a.flow_id);
        if (deleted) {
          broadcast?.({ type: 'flow_deleted', flow_id: a.flow_id, source: saveSource });
          broadcast?.({ type: 'library_updated', source: saveSource });
        }
        return { ok: deleted, deleted };
      }

      if (name === 'add_node') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const typeId = String(a.node_type || '');
        const meta = NODE_TYPES[typeId];
        if (!meta) return { ok: false, error: `未知节点类型: ${typeId}` };
        if (typeId === 'control.start' && flow.nodes.some((n) => n.type === 'control.start')) {
          return { ok: false, error: '任务流已有开始节点' };
        }
        let x = a.x;
        let y = a.y;
        if (x === null || x === undefined) x = Math.max(0, ...flow.nodes.map((n) => num(n.x, 0))) + 300;
        if (y === null || y === undefined) y = 180;
        const { clean, ignored } = cleanNodeValues(meta, a.values);
        const node = addNode(flow, typeId, Number(x) || 0, Number(y) || 0, a.title || null, clean);
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 添加节点' });
        notifyFlowUpdated(saved.id, saveSource);
        const out = { ok: true, flow_id: saved.id, node_id: node.id, node };
        if (ignored.length) out.ignored_values = ignored;
        return out;
      }

      if (name === 'update_node') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const node = findNode(flow, a.node_id);
        if (!node) return { ok: false, error: '节点不存在' };
        const meta = NODE_TYPES[node.type];
        if (a.title !== undefined) node.title = String(a.title || '');
        if (a.x !== null && a.x !== undefined) node.x = Number(a.x) || 0;
        if (a.y !== null && a.y !== undefined) node.y = Number(a.y) || 0;
        if (a.values && typeof a.values === 'object') {
          const allowed = meta ? new Set([...meta.props.map((p) => p.id), ...meta.dataInputs.map((p) => p.id)]) : new Set();
          node.values = node.values || {};
          for (const [k, v] of Object.entries(a.values)) {
            if (allowed.has(k)) node.values[k] = v;
          }
        }
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 修改节点' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, node };
      }

      if (name === 'delete_node') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const node = findNode(flow, a.node_id);
        if (!node) return { ok: false, error: '节点不存在' };
        if (node.type === 'control.start') return { ok: false, error: '不能删除开始节点；请删除整个任务流' };
        flow.nodes = flow.nodes.filter((n) => n.id !== node.id);
        flow.edges = flow.edges.filter((e) => e.source !== node.id && e.target !== node.id);
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 删除节点' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id };
      }

      if (name === 'connect_nodes') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const res = connectInMemory(flow, a.source_node, String(a.source_port || ''), a.target_node, String(a.target_port || ''));
        if (!res.ok) return res;
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 连接节点' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, edge_id: res.edge.id, replaced_edge: res.replaced };
      }

      if (name === 'delete_edge') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const before = flow.edges.length;
        flow.edges = flow.edges.filter((e) => e.id !== a.edge_id);
        if (flow.edges.length === before) return { ok: false, error: '连线不存在' };
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 删除连线' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id };
      }

      if (name === 'add_variable') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const vname = String(a.name || '').trim();
        if (!vname) return { ok: false, error: '变量名不能为空' };
        if ((flow.variables || []).some((v) => v.name === vname)) return { ok: false, error: `变量已存在: ${vname}` };
        const vtype = String(a.type || 'number');
        const initial = a.initial !== undefined
          ? a.initial
          : (vtype === 'number' ? 0 : (vtype === 'boolean' ? false : ''));
        flow.variables = flow.variables || [];
        flow.variables.push({ name: vname, type: vtype, initial });
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 添加变量' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, variables: saved.variables };
      }

      if (name === 'delete_variable') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const before = (flow.variables || []).length;
        flow.variables = (flow.variables || []).filter((v) => v.name !== a.name);
        if (flow.variables.length === before) return { ok: false, error: '变量不存在' };
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 删除变量' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id };
      }

      if (name === 'validate_flow') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        requireRevision(flow, a.expected_revision);
        const report = await storage.validateFlow(flow, {forShare:a.for_share === true});
        return { ok: true, revision: revisionOf(flow), valid: report.ok, errors: report.errors, warnings: report.warnings, issues: report.issues };
      }

      if (name === 'run_flow') {
        const started = await runner.start(a.flow_id, {
          expectedRevision: a.expected_revision,
          dryRun: !!a.dry_run,
          force: !!a.force,
          executionMode: a.execution_mode || '',
          inputMode: a.input_mode || '',
          options: a.options || {},
          params: a.params || {},
        });
        return { ok: true, ...started };
      }

      if (name === 'watch_run') {
        if (typeof runner.watchRun !== 'function') return { ok: false, error: '当前运行器不支持 watch_run' };
        return runner.watchRun(a.run_id || '', {
          timeout_sec: a.timeout_sec,
          stall_seconds: a.stall_seconds,
          error_burst_count: a.error_burst_count,
          pause_on_issue: a.pause_on_issue,
          include_screenshot: a.include_screenshot,
          include_ocr: a.include_ocr,
          grid_overlay: a.grid_overlay,
          grid_step: a.grid_step,
        });
      }

      if (name === 'capture_run_screenshot') {
        if (typeof runner.captureRunScreenshot !== 'function') return { ok: false, error: '当前运行器不支持 capture_run_screenshot' };
        return runner.captureRunScreenshot(a.run_id || '', {
          windowTitle: a.window_title || '',
          executionMode: a.execution_mode || '',
          includeImage: a.include_image !== false,
          includeOcr: Boolean(a.include_ocr),
          gridOverlay: Boolean(a.grid_overlay),
          gridStep: a.grid_step,
        });
      }

      if (name === 'pause_run') {
        const ok = runner.pause(a.run_id || '');
        return { ok, paused: ok };
      }

      if (name === 'resume_run') {
        const ok = runner.resume(a.run_id || '');
        return { ok, resumed: ok };
      }

      if (name === 'start_live_debug') {
        if (!liveDebug) return { ok: false, error: '实机调试管理器未初始化' };
        return liveDebug.startSession({
          flow_id: a.flow_id,
          review_mode: a.review_mode || 'full',
          goal: a.goal || '',
          spec_override: a.spec_override || null,
          execution_mode: a.execution_mode || '',
          max_rounds: a.max_rounds,
          stall_seconds: a.stall_seconds,
          options: a.options || {},
          params: a.params || {},
          auto_dispatch: false,
        });
      }

      if (name === 'get_live_debug_session') {
        if (!liveDebug) return { ok: true, sessions: [] };
        if (a.session_id) {
          const session = liveDebug.getSession(a.session_id);
          if (!session) return { ok: false, error: `实机调试会话不存在: ${a.session_id}` };
          return { ok: true, session };
        }
        return { ok: true, sessions: liveDebug.listSessions({ flow_id: a.flow_id || '' }) };
      }

      if (name === 'record_debug_round') {
        if (!liveDebug) return { ok: false, error: '实机调试管理器未初始化' };
        return liveDebug.recordRound(a.session_id, {
          run_id: a.run_id || '',
          outcome: a.outcome ?? 'fixed',
          criteria_checks: a.criteria_checks ?? null,
          dimension_results: a.dimension_results ?? null,
          category: a.category || '',
          root_cause_node: a.root_cause_node || '',
          diagnosis: a.diagnosis || '',
          fix_summary: a.fix_summary || '',
          touched_flows: a.touched_flows || [],
        });
      }

      if (name === 'complete_live_debug') {
        if (!liveDebug) return { ok: false, error: '实机调试管理器未初始化' };
        return liveDebug.completeSession(a.session_id, {
          status: a.status ?? 'verified',
          summary: a.summary || '',
          final_run_id: a.final_run_id || '',
          dimension_results: a.dimension_results ?? null,
          criteria_checks: a.criteria_checks ?? null,
          perf_comparison: a.perf_comparison || null,
        });
      }

      if (name === 'get_run') {
        const run = runner.getRun(a.run_id || '');
        const active_runs = typeof runner.activeRuns === 'function' ? runner.activeRuns() : [];
        if (!run) return { ok: true, run: null, active_runs, message: '当前没有运行中的任务' };
        return { ok: true, run, active_runs };
      }

      if (name === 'get_run_perf') {
        if (typeof runner.getRunPerfProfile !== 'function') {
          return { ok: false, error: '当前运行器未启用性能剖析' };
        }
        return runner.getRunPerfProfile(a.run_id || '');
      }

      if (name === 'get_run_report') {
        const run = runner.getRun(a.run_id || '') || (a.run_id && await require('../handoff-context').storedRun(storage, a.run_id));
        if (!run) return { ok: true, report: null, message: '当前没有运行记录' };
          const logs = (run.history || run.logs || [])
          .filter((e) => e.type === 'log')
          .slice(-80)
          .map((e) => ({ ts: e.ts, level: e.level, node_id: e.node_id, message: e.message }));
        return {
          ok: true,
          report: {
            run_id: run.run_id,
              flow_revision: run.flow_revision,
            flow_id: run.flow_id,
            flow_name: run.flow_name,
            status: run.status,
            acceptance: run.acceptance || { status: 'unchecked', checks: [] },
            dry_run: Boolean(run.dry_run),
            steps: run.steps,
            error: run.error,
            options: run.options,
            params: run.params,
            variables: run.variables,
            stats: run.stats,
            logs,
          },
        };
      }

      if (name === 'stop_run') {
        const stopped = a.all ? await runner.stopAll() : await runner.stop(a.run_id || '');
        return { ok: stopped };
      }

      if (name === 'list_flow_history') {
        const history = await storage.listHistory(a.flow_id);
        return { ok: true, flow_id: a.flow_id, history };
      }

      if (name === 'restore_flow_history') {
        const restored = await storage.restoreHistory(a.flow_id, a.ts);
        if (!restored) return { ok: false, error: '历史版本不存在' };
        notifyFlowUpdated(restored.id, 'restore');
        return { ok: true, flow_id: restored.id, flow: restored };
      }

      if (name === 'request_review') {
        const sup = typeof getSupervisor === 'function' ? getSupervisor() : null;
        if (!sup) return { ok: false, error: 'AI 监督服务未启用' };
        const rev = await sup.review({
          flow_id: a.flow_id,
          run_id: a.run_id || '',
          reason: a.reason || '手动请求审查',
          source: 'manual',
        });
        return { ok: true, review: rev };
      }

      if (name === 'list_reviews') {
        const sup = typeof getSupervisor === 'function' ? getSupervisor() : null;
        if (!sup) return { ok: true, reviews: [] };
        return { ok: true, reviews: sup.listReviews({ flow_id: a.flow_id, run_id: a.run_id }) };
      }

      if (name === 'apply_review') {
        const sup = typeof getSupervisor === 'function' ? getSupervisor() : null;
        if (!sup) return { ok: false, error: 'AI 监督服务未启用' };
        return sup.applyReview(a.review_id);
      }

      if (name === 'list_windows') {
        if (a.execution_mode === 'child_session' && typeof runner.listSessionWindows === 'function') {
          return runner.listSessionWindows('child_session');
        }
        const res = await runner.listWindows();
        return { ok: true, execution_mode: 'local', windows: res.windows || [] };
      }

      if (name === 'explore_action') {
        if (typeof runner.exploreAction !== 'function') return { ok: false, error: '当前运行器未启用交互式探索原语' };
        return runner.exploreAction(a);
      }

      if (name === 'inspect_screen_region') {
        if (typeof runner.inspectScreenRegion !== 'function') return { ok: false, error: '当前运行器未启用区域采样原语' };
        if (a.ui_graph_ref && typeof a.ui_graph_ref === 'object' && !a.image_base64) {
          const refSpec = a.ui_graph_ref;
          const target = resolveUiGraphTarget({
            project: refSpec.project || a.project || '',
            graph_id: refSpec.graph_id || a.graph_id || 'default',
          }, { allowCreate: false });
          if (!target.ok) return { ok: false, error: target.error };
          const sid = String(refSpec.screen_id || '').trim();
          const sc = target.graph.screens?.[sid];
          if (!sc) return { ok: false, error: `界面节点不存在: ${sid}` };
          const refs = Array.isArray(sc.refs) ? sc.refs : [];
          if (refs.length === 0) return { ok: false, error: `界面「${sid}」暂无已保存参考截图，请先调用 save_ui_screen_ref 录入` };
          const chosen = refSpec.ref_id
            ? refs.find((r) => r.id === refSpec.ref_id || r.file === refSpec.ref_id)
            : refs[refs.length - 1];
          if (!chosen) return { ok: false, error: `界面「${sid}」中未找到参考图: ${refSpec.ref_id}` };
          const fp = uiGraphStore.getRefFilePath(target.project, target.graphId, chosen.file);
          if (!fp || !fs.existsSync(fp)) return { ok: false, error: `参考截图文件缺失: ${chosen.file}` };
          const buf = fs.readFileSync(fp);
          const meta = probeImageMeta(buf, path.extname(fp));
          const refW = Number(target.graph.reference_width || 1920);
          const refH = Number(target.graph.reference_height || 1080);
          const imgW = Number(meta.width || chosen.width || refW);
          const imgH = Number(meta.height || chosen.height || refH);
          const fit = target.graph.coord_fit || 'edge_auto';
          const needsScale = imgW > 0 && imgH > 0 && (imgW !== refW || imgH !== refH);
          const nextArgs = { ...a, image_base64: buf.toString('base64') };
          delete nextArgs.ui_graph_ref;
          if (needsScale && a.region) {
            const regStr = typeof a.region === 'object'
              ? `${a.region.x},${a.region.y},${a.region.w ?? a.region.width},${a.region.h ?? a.region.height}`
              : String(a.region);
            nextArgs.region = projectAnchoredRegion(regStr, refW, refH, imgW, imgH, fit, a.layout_anchor || 'auto');
          }
          if (needsScale && a.x !== undefined && a.y !== undefined && Number.isFinite(Number(a.x)) && Number.isFinite(Number(a.y))) {
            const pt = projectAnchoredPoint(Number(a.x), Number(a.y), refW, refH, imgW, imgH, fit, a.layout_anchor || 'auto');
            nextArgs.x = pt.x;
            nextArgs.y = pt.y;
          }
          const res = await runner.inspectScreenRegion(nextArgs);
          if (res && res.ok) {
            if (needsScale) {
              const mapPtBack = (px, py) => unprojectAnchoredPoint(Number(px || 0), Number(py || 0), refW, refH, imgW, imgH, fit, a.layout_anchor || 'auto');
              if (Array.isArray(res.pixel_samples)) {
                res.pixel_samples = res.pixel_samples.map((s) => {
                  const p = mapPtBack(s.x, s.y);
                  return { ...s, x: p.x, y: p.y };
                });
              }
              if (res.color_ratio && (res.color_ratio.center_x || res.color_ratio.center_y)) {
                const c = mapPtBack(res.color_ratio.center_x, res.color_ratio.center_y);
                res.color_ratio.center_x = c.x;
                res.color_ratio.center_y = c.y;
              }
              if (res.ocr && Array.isArray(res.ocr.lines)) {
                const sx = refW / imgW;
                const sy = refH / imgH;
                res.ocr.lines = res.ocr.lines.map((l) => {
                  const center = mapPtBack(l.x, l.y);
                  const tl = mapPtBack(l.left, l.top);
                  return {
                    ...l,
                    x: center.x,
                    y: center.y,
                    left: tl.x,
                    top: tl.y,
                    width: Math.round(Number(l.width || 0) * sx),
                    height: Math.round(Number(l.height || 0) * sy),
                  };
                });
              }
              res.reference_width = refW;
              res.reference_height = refH;
              if (a.region) res.region = typeof a.region === 'string' ? a.region : nextArgs.region;
            }
            res.ui_graph_ref = {
              project: target.project,
              graph_id: target.graphId,
              screen_id: sid,
              ref_id: chosen.id,
              ref_file: chosen.file,
              cursor_locked: chosen.cursor_locked ?? null,
              image_actual_width: imgW,
              image_actual_height: imgH,
              graph_coord_space: `${refW}x${refH}`,
            };
          }
          return res;
        }
        return runner.inspectScreenRegion(a);
      }

      if (['evaluate_scan_on_capture', 'test_vision_offline', 'eval_flow_snippet'].includes(name)) {
        const resolveImage = sample => {
          if (!sample?.ui_graph_ref || sample.image_base64 || sample.file_path || sample.capture_name) return sample;
          const spec = sample.ui_graph_ref;
          const target = resolveUiGraphTarget({
            project: spec.project || a.project || '',
            graph_id: spec.graph_id || a.graph_id || 'default',
          }, { allowCreate: false });
          if (!target.ok) throw new Error(target.error);
          const sid = String(spec.screen_id || '').trim();
          const screen = target.graph.screens?.[sid];
          if (!screen) throw new Error('界面节点不存在 ' + sid);
          const refs = Array.isArray(screen.refs) ? screen.refs : [];
          const found = spec.ref_id
            ? refs.find(r => r.id === spec.ref_id || r.file === spec.ref_id)
            : refs[refs.length - 1];
          if (!found) throw new Error('找不到参考图 ' + (spec.ref_id || sid));
          const file = uiGraphStore.getRefFilePath(target.project, target.graphId, found.file);
          if (!file || !fs.existsSync(file)) throw new Error('参考截图文件缺失 ' + found.file);
          return {
            ...sample, file_path: file, label: sample.label || sid + '/' + found.id,
            reference_width: Number(sample.reference_width || target.graph.reference_width || 0),
            reference_height: Number(sample.reference_height || target.graph.reference_height || 0),
            ui_graph_ref: { project: target.project, graph_id: target.graphId, screen_id: sid, ref_id: found.id },
          };
        };
        if (name === 'test_vision_offline') {
          const samples = (Array.isArray(a.samples) ? a.samples : []).map(s => {
            try { return resolveImage(s); }
            catch (e) { return { ...s, source_error: e.message }; }
          });
          return runner.testVisionOffline({ ...a, samples });
        }
        let args;
        try { args = resolveImage(a); } catch (e) { return { ok: false, error: e.message }; }
        if (name === 'eval_flow_snippet') return runner.evalFlowSnippet(args);
        const result = await runner.evaluateScanOnCapture(args);
        if (result.ok && args.ui_graph_ref) result.ui_graph_ref = args.ui_graph_ref;
        return result;
      }

      if (name === 'web_fetch') {
        const allowFetch = Boolean(configStore?.loadConfig?.()?.assistant?.enable_web_fetch);
        if (!allowFetch) {
          return { ok: false, error: '只读网页抓取 (web_fetch) 默认关闭；请在「Agent 策略与权限」中开启「允许只读网页抓取」后再试。' };
        }
        return safeWebFetch(a.url, { maxChars: a.max_chars });
      }

      if (name === 'save_asset_from_capture') {
        if (typeof runner.saveAssetFromCapture !== 'function') return { ok: false, error: '当前运行器未启用切图入库原语' };
        return runner.saveAssetFromCapture(a);
      }

      if (name === 'probe_action_effect') {
        if (typeof runner.probeActionEffect !== 'function') return { ok: false, error: '当前运行器未启用动作因果探针' };
        const res = await runner.probeActionEffect(a);
        if (res && res.ok) {
          const imgs = [];
          if (res.before_image_base64) {
            imgs.push({ data: res.before_image_base64, mimeType: res.mime || 'image/jpeg', caption: 'before' });
            delete res.before_image_base64;
          }
          if (res.peak_image_base64) {
            imgs.push({ data: res.peak_image_base64, mimeType: res.mime || 'image/jpeg', caption: `peak@${res.peak_ms}ms` });
            delete res.peak_image_base64;
          }
          if (imgs.length) res._images = imgs;
        }
        return res;
      }

      if (name === 'start_demo_recording') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        return demoRecorder.start(a);
      }

      if (name === 'stop_demo_recording') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        return demoRecorder.stop();
      }

      if (name === 'get_demo_recording_status') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        return { ok: true, status: demoRecorder.status() };
      }

      if (name === 'list_demo_recordings') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        const demos = demoRecorder.listDemos({ project: a.project || '' });
        return { ok: true, count: demos.length, demos };
      }

      if (name === 'get_demo_recording') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        const demo = demoRecorder.getDemo(a.demo_id, {
          include_event_frames: Boolean(a.include_event_frames),
          event_indices: a.event_indices,
          frame_indices: a.frame_indices,
          max_frames: a.max_frames,
        });
        if (!demo) return { ok: false, error: `示教片段不存在: ${a.demo_id}` };
        const out = { ok: true, demo: { ...demo } };
        if (Array.isArray(demo.event_keyframes) && demo.event_keyframes.length) {
          const imgs = [];
          const slimKf = demo.event_keyframes.map((bundle) => {
            const roles = {};
            for (const [role, f] of Object.entries(bundle.frames || {})) {
              roles[role] = { frame_idx: f.frame_idx, t_ms: f.t_ms };
              if (f.image_base64) {
                imgs.push({ data: f.image_base64, mimeType: f.mime || 'image/jpeg', caption: `ev#${bundle.event.idx} ${bundle.event.key} ${role} (${f.t_ms}ms)` });
              }
            }
            return { event: bundle.event, frames: roles };
          });
          out.demo.event_keyframes = slimKf;
          if (imgs.length) out._images = imgs;
        }
        if (demo.sample_frames?.length) {
          out._images ||= [];
          out.demo.sample_frames = demo.sample_frames.map(({ image_base64, ...frame }) => {
            if (image_base64) out._images.push({
              data: image_base64, mime: frame.mime || 'image/jpeg', label: 'frame ' + frame.frame_idx + ' · ' + frame.t_ms + 'ms',
            });
            return frame;
          });
        }
        return out;
      }

      if (name === 'evaluate_sensors_on_demo') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        return await demoRecorder.evaluateSensors(a.demo_id, a);
      }

      if (name === 'analyze_demo_triggers') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        return await demoRecorder.analyzeDemoTriggers(a.demo_id, a);
      }

      if (name === 'save_baseline_benchmark') {
        if (!benchmarkStore) return { ok: false, error: '基准对比服务未启用' };
        const saved = benchmarkStore.save(a);
        return { ok: true, benchmark: saved };
      }

      if (name === 'generate_flow_from_demo') {
        return await require('../demo-draft').buildDemoDraft({ demoRecorder, storage, broadcast }, a);
      }
      if (name === 'list_baseline_benchmarks') {
        if (!benchmarkStore) return { ok: false, error: '基准对比服务未启用' };
        const benchmarks = benchmarkStore.list({ project: a.project || '', flow_id: a.flow_id || '' });
        return { ok: true, count: benchmarks.length, benchmarks };
      }

      if (name === 'compare_run_with_baseline') {
        if (!benchmarkStore) return { ok: false, error: '基准对比服务未启用' };
        const merged = { ...(a.metrics && typeof a.metrics === 'object' ? a.metrics : {}) };
        let runTimeoutWarn = '';
        if (a.run_id && runner) {
          const runRec = runner.getRun?.(a.run_id) || runner.listRuns?.().find((x) => x.run_id === a.run_id);
          if (!runRec) return { ok: false, error: '找不到该运行，无法确认结果' };
          if (runRec) {
            merged.success = runRec.status === 'success';
            merged.dry_run = Boolean(runRec.dry_run);
            merged.acceptance_status = runRec.acceptance?.status || 'unchecked';
            if (runRec.status && runRec.status !== 'success') {
              return {
                ok: false,
                verdict: 'invalid_run',
                run_status: runRec.status,
                error: `运行 ${a.run_id} 状态为 ${runRec.status}（未成功完成），禁止与基准做胜负对比`,
              };
            }
            const lastArt = Array.isArray(runRec.artifacts) ? runRec.artifacts[runRec.artifacts.length - 1] : null;
            const endReason = String(lastArt?.data?.reason || '').trim().toLowerCase();
            if (['timeout', 'window_occluded', 'exit_dialog_interrupted', 'aborted', 'stopped', 'error'].includes(endReason)) {
              runTimeoutWarn = `该次实时控制因 ${endReason} 提前中断（未完成目标），不得将截断时长判为优于基准`;
            }
            if (merged.duration_sec === undefined) {
              if (Number.isFinite(Number(lastArt?.data?.elapsedSec)) && Number(lastArt.data.elapsedSec) > 0) {
                merged.duration_sec = Number(lastArt.data.elapsedSec);
              } else if (runRec.started_at && runRec.finished_at) {
                merged.duration_sec = Math.round(((runRec.finished_at - runRec.started_at) / 1000) * 100) / 100;
              }
            }
            const vars = runRec.variables || {};
            if (merged.actual_hz === undefined && Number.isFinite(Number(vars.actual_hz))) {
              merged.actual_hz = Number(vars.actual_hz);
            }
            if (merged.efficacy_rate === undefined && Number.isFinite(Number(lastArt?.data?.maturity?.overallEfficacyRate))) {
              merged.efficacy_rate = Number(lastArt.data.maturity.overallEfficacyRate);
            }
          }
        }
        if (runTimeoutWarn) merged.success = false;
        const cmp = benchmarkStore.compare(a.baseline_id, merged, { lower_is_better: a.lower_is_better });
        if (runTimeoutWarn && cmp && cmp.ok) {
          cmp.verdict = 'incomplete_timeout';
          cmp.warning = runTimeoutWarn;
          cmp.summary = `⚠️ ${runTimeoutWarn}（原始对比：${cmp.summary || ''}）`;
        }
        return cmp;
      }

      if (name === 'probe_window_background') {
        const probe = await runner.probeWindow({ hwnd: a.hwnd || 0, window_title: a.window_title || '' });
        return probe?.ok ? { ...probe, input_test_recipe: 'background_click_once' } : probe;
      }

      if (name === 'probe_adb_target') {
        const { _source, ...options } = a;
        const { checkField, normalizeAdbOptions } = require('../../shared/adb-contract');
        const { createAdbBackend, listAdbDevices } = require('../../engine/backends/adb-backend');
        for (const key of Object.keys(options)) {
          if (['adbPath', 'frameSource', 'adapterId'].includes(key)) throw new Error('只读探测不支持 ' + key);
          checkField(key, options[key]);
        }
        if (Object.keys(options).every(k => ['transport', 'timeoutMs'].includes(k))) return await listAdbDevices('adb', options);
        const device = createAdbBackend(normalizeAdbOptions(options));
        try { return await device.inspect(); }
        finally { await device.close(); }
      }

      if (name === 'list_cdp_targets') {
        const targets = await runner.listCdpTargets(a.endpoint || '');
        return { ok: true, targets, guard: 'CDP 核验 targetId、frameId、loaderId。页面导航后重新采样。' };
      }

      if (name === 'capture_screenshot') {
        const findOpts = {
          ...(a.class_name ? { class_name: String(a.class_name) } : {}),
          ...(a.process_name ? { process_name: String(a.process_name) } : {}),
          ...(Number(a.hwnd || 0) > 0 ? { hwnd: Number(a.hwnd) } : {}),
          ...(a.exact_title ? { exact_title: true } : {}),
        };
        return runner.captureScreenshot(a.window_title || '', !!a.include_image, findOpts, {
          gridOverlay: Boolean(a.grid_overlay),
          gridStep: a.grid_step,
          allowIdeWindows: Boolean(a.allow_ide_windows),
          includeOcr: Boolean(a.include_ocr),
          ocrProfile: a.ocr_profile || 'auto',
          vlmPrompt: a.vlm_prompt || '',
          strictProfile: Boolean(a.strict_profile),
          needCleanForOcr: Boolean(a.include_ocr),
        });
      }

      if (name === 'list_assets') {
        const audit = typeof storage.auditAssets === 'function'
          ? await storage.auditAssets({ uiGraphStore, projectStore })
          : { assets: await storage.listAssets(), summary: null };
        let items = audit.assets || [];
        const projFilter = String(a.project || '').trim();
        const usageFilter = String(a.usage || '').trim().toLowerCase();
        if (projFilter && projFilter !== 'all') {
          items = projFilter === 'unassigned'
            ? items.filter((it) => !it.project)
            : items.filter((it) => it.project === projFilter);
        }
        if (usageFilter && usageFilter !== 'all') {
          items = items.filter((it) => it.usage_status === usageFilter);
        }
        return {
          ok: true,
          summary: audit.summary || null,
          assets: items.map((item) => ({
            name: item.name,
            size: item.size,
            mtime: item.mtime,
            project: item.project || '',
            usage_status: item.usage_status || 'unused',
            ref_count: item.ref_count || 0,
            referenced_by: item.referenced_by || [],
            note: item.note || '',
          })),
        };
      }

      if (name === 'get_ai_status') {
        const provider = configStore.getProvider();
        const bridgeCfg = configStore.getAgentBridgeConfig ? configStore.getAgentBridgeConfig() : { mode: 'local_agent' };
        const h = await runner.healthInfo();
        const pendingTasks = agentBridge ? agentBridge.listTasks({ status: 'pending', limit: 20 }).length : 0;
        return {
          ok: true,
          mode: bridgeCfg.mode || 'local_agent',
          configured: bridgeCfg.mode === 'local_agent' || llm.providerReady(provider),
          api_configured: llm.providerReady(provider),
          active_provider: provider ? { id: provider.id, name: provider.name, kind: provider.kind, model: provider.model } : null,
          agent_bridge: {
            mode: bridgeCfg.mode || 'local_agent',
            default_delivery: bridgeCfg.default_delivery || 'window_paste',
            pending_tasks: pendingTasks,
          },
          ocr: {
            ready: Boolean(h.ocr_detail ? h.ocr_detail.ok : h.ocr),
            effective_backend: h.ocr_detail?.effective_backend || (h.ocr ? 'winrt' : 'unavailable'),
            engine: h.ocr_detail?.engine || (h.ocr ? 'Windows WinRT 本地 OCR（中英文）' : 'OCR 不可用'),
            profiles: h.ocr_detail?.profiles || null,
          },
          vision: h.vision || null,
          readiness: h.readiness || null,
        };
      }

      if (name === 'list_custom_nodes') {
        if (!customNodeStore) return { ok: true, custom_nodes: [] };
        return { ok: true, custom_nodes: customNodeStore.list() };
      }

      if (name === 'save_custom_node') {
        if (!customNodeStore) return { ok: false, error: '自定义节点存储未初始化' };
        const saved = customNodeStore.save(a);
        broadcast?.({ type: 'node_types_updated', node_type: saved.type });
        return { ok: true, type: saved.type, node: saved };
      }

      if (name === 'delete_custom_node') {
        if (!customNodeStore) return { ok: false, error: '自定义节点存储未初始化' };
        const deleted = customNodeStore.delete(a.type);
        if (deleted) broadcast?.({ type: 'node_types_updated', node_type: a.type });
        return { ok: deleted, deleted };
      }

      if (name === 'create_script_flow') {
        if (typeof a.script !== 'string' || !a.script.trim()) {
          return { ok: false, error: 'create_script_flow 缺少非空的 script 脚本代码（未创建任务流）' };
        }
        const syn = validateUserCode(a.script, 'async');
        if (!syn.ok) return { ok: false, error: `脚本语法错误：${syn.error}` };
        const effWinTitle = a.window_title !== undefined ? a.window_title : (a.target?.window_title || '');
        const flow = await storage.createFlow({
          name: a.name || '未命名脚本任务流',
          description: a.description || '',
          spec: a.spec ? normalizeFlowSpec(a.spec) : undefined,
          window_title: effWinTitle || '',
          ...coordinatesFor(a),
          supports_child_session: a.supports_child_session !== false,
          settings: a.execution_mode ? { execution_mode: a.execution_mode } : undefined,
          project: a.project || a.project_id || 'global',
          folder: a.folder || '',
          kind: a.kind || 'main',
          mode: 'script',
          script: String(a.script || ''),
          options: Array.isArray(a.options) ? a.options : [],
          params: Array.isArray(a.params) ? a.params : [],
        });
        if (Array.isArray(a.variables)) {
          flow.variables = a.variables;
          await storage.saveFlow(flow, { source: saveSource, reason: 'AI 创建脚本任务流' });
        }
        broadcast?.({ type: 'flow_created', flow_id: flow.id, source: saveSource });
        broadcast?.({ type: 'library_updated', source: saveSource });
        return { ok: true, flow_id: flow.id, validation: await storage.validateFlow(flow) };
      }

      if (name === 'read_flow_script') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const sliced = readFlowScriptSlice(flow.script || '', {
          start_line: a.start_line,
          end_line: a.end_line,
          search: a.search,
          context_lines: a.context_lines,
          outline_only: Boolean(a.outline_only),
        });
        if (!sliced.ok) return sliced;
        return {
          ...sliced,
          flow_id: flow.id,
          name: flow.name,
          mode: flow.mode || 'blueprint',
        };
      }

      if (name === 'patch_flow_script') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const patched = applyScriptEdits(flow.script || '', a.edits);
        if (!patched.ok) return patched;
        const syn = validateUserCode(patched.script, 'async');
        if (!syn.ok) {
          return { ok: false, error: `补丁后脚本语法错误${syn.line ? ` (第 ${syn.line} 行)` : ''}：${syn.error}（已回退，未修改原任务流）` };
        }
        flow.script = patched.script;
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: a.reason || `AI 局部补丁修改 (${patched.applied_edits} 处)` });
        notifyFlowUpdated(saved.id, saveSource);
        return {
          ok: true,
          flow_id: saved.id,
          applied_edits: patched.applied_edits,
          changed: patched.changed,
          total_lines: patched.total_lines,
          touched_lines: patched.touched_lines,
          validation: await storage.validateFlow(saved),
        };
      }

      if (name === 'update_flow_script') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const syn = validateUserCode(a.script || '', 'async');
        if (!syn.ok) return { ok: false, error: `脚本语法错误：${syn.error}` };
        flow.script = String(a.script || '');
        if (a.mode === 'script' || a.mode === 'blueprint') flow.mode = a.mode;
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: a.reason || 'AI 更新脚本代码' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, validation: await storage.validateFlow(saved) };
      }

      if (name === 'compile_flow_dsl') {
        let base = null;
        if (a.flow_id) {
          base = await storage.loadFlow(a.flow_id);
          if (!base) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        }
        const compiled = await compileBuilderDslAsync(a.dsl || '', base);
        if (!compiled.ok) return { ok: false, error: compiled.error };
        if (!base) {
          if (a.project) compiled.flow.project = a.project;
          if (a.folder !== undefined) compiled.flow.folder = a.folder;
          if (a.kind) compiled.flow.kind = a.kind;
        }
        const saved = await storage.saveFlow(compiled.flow, {
          snapshot: Boolean(base),
          source: saveSource,
          reason: 'AI 通过 FlowBuilder DSL 编译蓝图',
        });
        if (base) notifyFlowUpdated(saved.id, saveSource);
        else {
          broadcast?.({ type: 'flow_created', flow_id: saved.id, source: saveSource });
          broadcast?.({ type: 'library_updated', source: saveSource });
        }
        return { ok: true, flow_id: saved.id, validation: await storage.validateFlow(saved) };
      }

      if (name === 'list_agent_tasks') {
        if (!agentBridge) return { ok: true, tasks: [] };
        return {
          ok: true,
          tasks: agentBridge.listTasks({
            status: a.status || '',
            kind: a.kind || '',
            limit: Number(a.limit) || 30,
          }),
        };
      }

      if (name === 'get_agent_task') {
        if (!agentBridge) return { ok: false, error: '本机 Agent 协作桥未启用' };
        const detail = await agentBridge.getTaskDetailForAgent(a.task_id, {
          includeImages: a.include_images !== false,
          markInProgress: true,
        });
        if (detail?.task?.flow_id) detail.handoff_context = await context(detail.task.flow_id).catch(e => ({ ok: false, error: e.message }));
        return detail;
      }

      if (name === 'complete_agent_task') {
        if (!agentBridge) return { ok: false, error: '本机 Agent 协作桥未启用' };
        return agentBridge.completeTask(a.task_id, {
          summary: a.summary || '',
          status: a.status || 'completed',
          artifacts: Array.isArray(a.artifacts) ? a.artifacts : [],
        });
      }

      if (name === 'submit_review_result') {
        const sup = typeof getSupervisor === 'function' ? getSupervisor() : null;
        if (!sup || typeof sup.submitReviewResult !== 'function') {
          return { ok: false, error: 'AI 监督服务未启用' };
        }
        return sup.submitReviewResult(a.review_id, {
          diagnosis: a.diagnosis || '',
          severity: a.severity || 'info',
          decision: a.decision || 'continue',
          proposal: a.proposal || null,
          knowledge_proposals: Array.isArray(a.knowledge_proposals) ? a.knowledge_proposals : [],
          ui_graph_hints: Array.isArray(a.ui_graph_hints) ? a.ui_graph_hints : [],
          agent_name: a.agent_name || 'Local Agent (MCP)',
        });
      }

      if (name === 'list_collections') {
        if (!collectionStore) return { ok: true, collections: [] };
        return { ok: true, collections: collectionStore.list({ project: a.project || '' }) };
      }

      if (name === 'get_collection') {
        if (!collectionStore) return { ok: false, error: '素材收集存储未启用' };
        const col = collectionStore.get(a.collection_id);
        if (!col) return { ok: false, error: `素材集合不存在: ${a.collection_id}` };
        const out = { ok: true, collection: col };
        if (a.include_images) {
          const imgs = [];
          for (const it of (col.items || []).slice(0, 16)) {
            const img = await collectionStore.readItemImageBase64(col.id, it.id, 'annotated');
            if (img && img.base64) {
              imgs.push({ label: `${it.title} (${it.role})`, mime: img.mime, data: img.base64 });
            }
          }
          out._images = imgs;
        }
        return out;
      }

      if (name === 'promote_collection_item') {
        if (!collectionStore) return { ok: false, error: '素材收集存储未启用' };
        return collectionStore.promoteItemToAsset(
          a.collection_id,
          a.item_id,
          a.asset_name || '',
          Boolean(a.use_annotated),
        );
      }

      if (name === 'save_extracted_config') {
        if (!collectionStore) return { ok: false, error: '素材收集存储未启用' };
        return collectionStore.saveExtractedConfig({
          filename: a.filename,
          format: a.format || 'json',
          content: a.content,
          subdir: a.subdir || 'configs',
        });
      }

      if (name === 'list_ui_graphs') {
        if (!uiGraphStore) return { ok: true, graphs: [] };
        return {
          ok: true,
          graphs: uiGraphStore.list({
            project: a.project || '',
            unboundOnly: Boolean(a.unbound_only),
          }),
        };
      }

      if (name === 'create_ui_graph') {
        if (!uiGraphStore) return { ok: false, error: 'UI 路由图服务未启用' };
        const graph = uiGraphStore.createGraph({
          id: a.id || '',
          name: a.name || '',
          description: a.description || '',
          project: a.project || '',
          bound_projects: Array.isArray(a.bound_projects) ? a.bound_projects : undefined,
          reference_width: a.reference_width,
          reference_height: a.reference_height,
          coord_fit: a.coord_fit,
        });
        broadcast?.({ type: 'ui_graph_updated', project: graph.project, graph_id: graph.id, created: true });
        return { ok: true, graph };
      }

      if (name === 'update_ui_graph') {
        const target = resolveUiGraphTarget(a, { allowCreate: false, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        const graph = uiGraphStore.updateGraphMeta(target.project, target.graphId, {
          ...(a.name !== undefined ? { name: a.name } : {}),
          ...(a.description !== undefined ? { description: a.description } : {}),
          ...(Array.isArray(a.bound_projects) ? { bound_projects: a.bound_projects } : {}),
          ...(a.coord_fit !== undefined ? { coord_fit: a.coord_fit } : {}),
        });
        broadcast?.({ type: 'ui_graph_updated', project: target.project, graph_id: target.graphId });
        return { ok: true, graph };
      }

      if (name === 'delete_ui_graph') {
        const target = resolveUiGraphTarget(a, { allowCreate: false, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        const ok = uiGraphStore.remove(target.project, target.graphId);
        if (!ok) return { ok: false, error: `删除失败: ${target.project}/${target.graphId}` };
        broadcast?.({ type: 'ui_graph_updated', project: target.project, graph_id: target.graphId, deleted: true });
        return { ok: true, deleted: true, project: target.project, graph_id: target.graphId };
      }

      if (name === 'get_ui_graph') {
        const target = resolveUiGraphTarget(a, { allowCreate: false });
        if (!target.ok) return { ok: false, error: target.error };
        const graph = target.graph;
        const out = { ok: true, graph };
        if (a.include_images) {
          const maxImgs = Math.max(1, Math.min(24, Number(a.max_images || 16)));
          const reqScreenIds = Array.isArray(a.screen_ids)
            ? a.screen_ids.map((s) => String(s || '').trim()).filter((s) => s && graph.screens[s])
            : Object.keys(graph.screens);
          const singleScreenMode = Array.isArray(a.screen_ids) && reqScreenIds.length === 1;
          const imgs = [];
          let omitted = 0;
          for (const sid of reqScreenIds) {
            const sc = graph.screens[sid];
            const refs = Array.isArray(sc?.refs) ? sc.refs : [];
            if (refs.length === 0) continue;
            const picked = singleScreenMode ? refs : [refs[refs.length - 1]];
            for (const ref of picked) {
              if (imgs.length >= maxImgs) {
                omitted += 1;
                continue;
              }
              const fp = uiGraphStore.getRefFilePath(graph.project, graph.id, ref.file);
              if (!fp || !fs.existsSync(fp)) continue;
              try {
                const buf = fs.readFileSync(fp);
                const ext = path.extname(fp).toLowerCase();
                const lockStr = ref.cursor_locked === true ? 'locked' : (ref.cursor_locked === false ? 'free' : 'unknown');
                imgs.push({
                  label: `${sid} (${sc.name || sid}) [${ref.width || '?'}x${ref.height || '?'}, cursor=${lockStr}, ref=${ref.id}]`,
                  mime: UI_REF_MIME[ext] || 'image/jpeg',
                  data: buf.toString('base64'),
                });
              } catch { /* ignore unreadable ref */ }
            }
          }
          out.images_returned = imgs.length;
          if (omitted > 0) out.images_omitted = omitted;
          if (imgs.length > 0) out._images = imgs;
        }
        return out;
      }

      if (name === 'upsert_ui_screen') {
        const target = resolveUiGraphTarget(a, { allowCreate: true, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        const proj = target.project;
        const gid = target.graphId;
        if (a.shared_anchors || a.key_bindings || a.reference_width || a.reference_height || a.coord_fit) {
          const cur = uiGraphStore.getOrCreate(proj, gid);
          uiGraphStore.save(proj, {
            ...cur,
            ...(a.reference_width ? { reference_width: Number(a.reference_width) } : {}),
            ...(a.reference_height ? { reference_height: Number(a.reference_height) } : {}),
            ...(a.coord_fit ? { coord_fit: String(a.coord_fit) } : {}),
            shared_anchors: { ...(cur.shared_anchors || {}), ...(a.shared_anchors || {}) },
            key_bindings: { ...(cur.key_bindings || {}), ...(a.key_bindings || {}) },
          });
        }
        const res = uiGraphStore.upsertScreen(proj, gid, a.screen || {});
        broadcast?.({ type: 'ui_graph_updated', project: proj, graph_id: gid });
        return { ok: true, project: proj, graph_id: gid, created: res.created, screen: res.screen, screen_count: Object.keys(res.graph.screens).length };
      }

      if (name === 'save_ui_screen_ref') {
        const target = resolveUiGraphTarget(a, { allowCreate: false, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        const sid = String(a.screen_id || '').trim();
        if (!sid || !target.graph.screens?.[sid]) {
          return { ok: false, error: `界面节点不存在: ${sid || '(空)'}（请先用 upsert_ui_screen 创建节点）` };
        }
        let base64 = String(a.base64 || '').trim();
        let format = String(a.format || '').trim().toLowerCase();
        let width = Number(a.width || 0);
        let height = Number(a.height || 0);
        let cursorLocked = a.cursor_locked;
        let sourceKind = 'base64';

        if (!base64 && a.capture_name) {
          if (!storage?.resolveImageBase64) return { ok: false, error: '截图存储读取不可用' };
          const cleanCap = path.basename(String(a.capture_name).trim());
          const resolved = await storage.resolveImageBase64(cleanCap);
          if (!resolved?.base64) return { ok: false, error: `未找到缓存截图: ${cleanCap}` };
          base64 = resolved.base64;
          if (!format) format = path.extname(cleanCap).replace(/^\./, '').toLowerCase();
          sourceKind = 'capture_name';
        } else if (!base64 && a.file_path) {
          const fp = path.resolve(String(a.file_path).trim());
          if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
            return { ok: false, error: `参考图文件不存在: ${a.file_path}` };
          }
          const ext = path.extname(fp).toLowerCase();
          if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
            return { ok: false, error: `不支持的图片格式: ${ext || '(无扩展名)'}（仅支持 png/jpg/jpeg/webp）` };
          }
          const buf = fs.readFileSync(fp);
          base64 = buf.toString('base64');
          const meta = probeImageMeta(buf, ext);
          if (!format) format = meta.format;
          if (!width && meta.width) width = meta.width;
          if (!height && meta.height) height = meta.height;
          sourceKind = 'file_path';
        } else if (!base64 && a.capture_window !== false) {
          if (!runner?.captureScreenshot) return { ok: false, error: '当前运行器未启用实时截窗' };
          const findOpts = {
            ...(a.class_name ? { class_name: String(a.class_name) } : {}),
            ...(a.process_name ? { process_name: String(a.process_name) } : {}),
            ...(Number(a.hwnd || 0) > 0 ? { hwnd: Number(a.hwnd) } : {}),
            ...(a.exact_title ? { exact_title: true } : {}),
          };
          const shot = await runner.captureScreenshot(a.window_title || '', true, Object.keys(findOpts).length ? findOpts : null, {});
          if (!shot?.ok || !shot.image_base64) {
            return { ok: false, error: shot?.error || '实时截取目标窗口失败' };
          }
          base64 = shot.image_base64;
          if (!format) format = 'jpg';
          if (!width) width = Number(shot.capture?.original_width || shot.window?.client_width || shot.capture?.width || 0);
          if (!height) height = Number(shot.capture?.original_height || shot.window?.client_height || shot.capture?.height || 0);
          if (cursorLocked === undefined && runner.winhelper && Number(shot.window?.hwnd || 0) > 0) {
            try {
              const cur = await runner.winhelper.call('cursor_state', { hwnd: Number(shot.window.hwnd) }, 3000);
              if (cur?.ok) cursorLocked = Boolean(cur.pointerLocked);
            } catch { /* ignore */ }
          }
          sourceKind = 'live_window';
        }

        if (!base64) {
          return { ok: false, error: '缺少图片来源：请提供 window_title（默认截窗）、capture_name、file_path 或 base64' };
        }
        const rawBuf = Buffer.from(String(base64).replace(/^data:[^;]+;base64,/i, '').trim(), 'base64');
        const probed = probeImageMeta(rawBuf, format || 'jpg');
        if (!format) format = probed.format;
        if (!width && probed.width) width = probed.width;
        if (!height && probed.height) height = probed.height;

        if (a.replace_refs) {
          const prevRefs = [...(target.graph.screens[sid]?.refs || [])];
          for (const old of prevRefs) {
            uiGraphStore.deleteScreenRef(target.project, target.graphId, sid, old.id);
          }
        }
        const added = uiGraphStore.addScreenRef(target.project, target.graphId, sid, {
          base64,
          format: format || 'jpg',
          width,
          height,
          cursor_locked: cursorLocked,
          note: a.note || '',
        });
        broadcast?.({ type: 'ui_graph_updated', project: target.project, graph_id: target.graphId });
        return {
          ok: true,
          project: target.project,
          graph_id: target.graphId,
          screen_id: sid,
          source: sourceKind,
          ref: added.ref,
          ref_count: (added.screen?.refs || []).length,
        };
      }

      if (name === 'merge_ui_screens') {
        const target = resolveUiGraphTarget(a, { allowCreate: false, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        const dstId = String(a.target_id || '').trim();
        if (!dstId) return { ok: false, error: '缺少 target_id（保留的目标界面 ID）' };
        const rawSources = [
          ...(Array.isArray(a.source_ids) ? a.source_ids : []),
          ...(a.source_id ? [a.source_id] : []),
        ].map((s) => String(s || '').trim()).filter((s) => s && s !== dstId);
        const sources = [...new Set(rawSources)];
        if (sources.length === 0) {
          return { ok: false, error: '请提供至少一个不同于 target_id 的 source_id 或 source_ids' };
        }
        let totalMigrated = 0;
        let totalDropped = 0;
        let lastGraph = target.graph;
        const mergedSources = [];
        for (const srcId of sources) {
          const res = uiGraphStore.mergeScreens(target.project, target.graphId, srcId, dstId);
          totalMigrated += Number(res.migrated_edges || 0);
          totalDropped += Number(res.dropped_edges || 0);
          lastGraph = res.graph;
          mergedSources.push(srcId);
        }
        broadcast?.({ type: 'ui_graph_updated', project: target.project, graph_id: target.graphId });
        return {
          ok: true,
          project: target.project,
          graph_id: target.graphId,
          target_id: dstId,
          merged_sources: mergedSources,
          migrated_edges: totalMigrated,
          dropped_edges: totalDropped,
          screen_count: Object.keys(lastGraph.screens || {}).length,
          edge_count: (lastGraph.edges || []).length,
        };
      }

      if (name === 'delete_ui_screen') {
        const target = resolveUiGraphTarget(a, { allowCreate: false, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        const batchIds = Array.isArray(a.screen_ids)
          ? a.screen_ids.map((s) => String(s || '').trim()).filter(Boolean)
          : [];
        if (batchIds.length > 0) {
          const res = uiGraphStore.deleteScreensBatch(target.project, target.graphId, batchIds);
          if (res.deleted_ids.length > 0) {
            broadcast?.({ type: 'ui_graph_updated', project: target.project, graph_id: target.graphId });
          }
          return {
            ok: true,
            project: target.project,
            graph_id: target.graphId,
            deleted: res.deleted_ids.length > 0,
            deleted_ids: res.deleted_ids,
            removed_edges: res.removed_edges,
            screen_count: Object.keys(res.graph.screens || {}).length,
          };
        }
        const sid = String(a.screen_id || '').trim();
        if (!sid) return { ok: false, error: '请提供 screen_id 或 screen_ids' };
        const res = uiGraphStore.deleteScreen(target.project, target.graphId, sid);
        if (res.deleted) broadcast?.({ type: 'ui_graph_updated', project: target.project, graph_id: target.graphId });
        return { ...res, project: target.project, graph_id: target.graphId };
      }

      if (name === 'upsert_ui_edge') {
        const target = resolveUiGraphTarget(a, { allowCreate: true, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        const res = uiGraphStore.upsertEdge(target.project, target.graphId, a.edge || {});
        broadcast?.({ type: 'ui_graph_updated', project: target.project, graph_id: target.graphId });
        return { ok: true, project: target.project, graph_id: target.graphId, created: res.created, edge: res.edge, edge_count: res.graph.edges.length };
      }

      if (name === 'delete_ui_edge') {
        const target = resolveUiGraphTarget(a, { allowCreate: false, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        const res = uiGraphStore.deleteEdge(target.project, target.graphId, a.edge_id || '');
        if (res.deleted) broadcast?.({ type: 'ui_graph_updated', project: target.project, graph_id: target.graphId });
        return { ...res, project: target.project, graph_id: target.graphId };
      }

      if (name === 'validate_ui_graph') {
        if (!runner?.validateUiGraph) return { ok: false, error: 'UI 路由图校验服务未启用' };
        const target = resolveUiGraphTarget(a, { allowCreate: false });
        if (!target.ok) return { ok: false, error: target.error };
        return runner.validateUiGraph({
          project: target.project,
          graphId: target.graphId,
          runOfflineEval: a.run_offline_eval !== false,
        });
      }

      if (name === 'test_ui_route') {
        if (!runner?.testUiRoute) return { ok: false, error: 'UI 路由图测试服务未启用' };
        const target = resolveUiGraphTarget(a, { allowCreate: false });
        if (!target.ok) return { ok: false, error: target.error };
        return await runner.testUiRoute({
          project: target.project,
          graphId: target.graphId,
          target: a.target,
          windowTitle: a.window_title || '',
          executionMode: a.execution_mode || 'local',
          dryRun: a.dry_run === undefined ? true : a.dry_run,
          startScreen: a.start_screen || '',
          maxSteps: Number(a.max_steps || 12),
        });
      }

      if (name === 'start_ui_graph_recording') {
        if (!uiGraphRecorder) return { ok: false, error: '跟手录图服务未启用' };
        const target = resolveUiGraphTarget(a, { allowCreate: true, strictProjectForMutation: true });
        if (!target.ok) return { ok: false, error: target.error };
        return uiGraphRecorder.start({
          project: target.project,
          graph_id: target.graphId,
          window_title: a.window_title || '',
          mode: a.mode === 'manual' ? 'manual' : 'auto',
          max_settle_ms: a.max_settle_ms,
          merge_into_existing: a.merge_into_existing !== false,
        });
      }

      if (name === 'stop_ui_graph_recording') {
        if (!uiGraphRecorder) return { ok: false, error: '跟手录图服务未启用' };
        return uiGraphRecorder.stop({ apply_to_graph: a.apply_to_graph !== false });
      }

      // ── External <-> Built-in Agent Bidirectional Bridge ──
      if (name === 'run_builtin_agent') {
        const assistant = typeof getAssistantController === 'function' ? getAssistantController() : null;
        if (!assistant || typeof assistant.startBackgroundTurn !== 'function') {
          return { ok: false, error: '内置 Agent 服务未初始化' };
        }
        const msg = String(a.message || '').trim();
        if (!msg) return { ok: false, error: 'run_builtin_agent 缺少非空的 message 指令' };
        return assistant.startBackgroundTurn({
          sessionId: a.session_id || '',
          userMessage: msg,
          projectId: a.project_id || 'global',
          flowId: a.flow_id || '',
          mode: a.mode || '',
          approvalPolicy: a.approval_policy || '',
          providerId: a.provider_id || '',
          modelId: a.model_id || '',
          reasoningEffort: a.reasoning_effort || '',
          attachScreenshot: Boolean(a.attach_screenshot),
          waitSec: Number(a.wait_sec || 0),
        });
      }

      if (name === 'get_builtin_agent_session') {
        const assistant = typeof getAssistantController === 'function' ? getAssistantController() : null;
        if (!assistant || typeof assistant.getSessionSnapshot !== 'function') {
          return { ok: false, error: '内置 Agent 服务未初始化' };
        }
        return assistant.getSessionSnapshot(a.session_id || '', { tailEvents: Number(a.tail_events || 24) });
      }

      if (name === 'respond_builtin_agent') {
        const assistant = typeof getAssistantController === 'function' ? getAssistantController() : null;
        if (!assistant) return { ok: false, error: '内置 Agent 服务未初始化' };
        const sid = String(a.session_id || '').trim();
        if (!sid) return { ok: false, error: 'respond_builtin_agent 缺少 session_id' };
        if (a.cancel) {
          return assistant.cancelRun(sid);
        }
        return assistant.respondToInteraction(sid, {
          interaction_id: a.interaction_id || '',
          decision: a.decision || '',
          answer: a.answer || '',
          note: a.note || '',
        });
      }

      if (name === 'handoff_to_external_agent') {
        const assistant = typeof getAssistantController === 'function' ? getAssistantController() : null;
        if (assistant && typeof assistant.handoffSessionToExternal === 'function') {
          return assistant.handoffSessionToExternal(a.session_id || '', {
            title: a.title || '',
            reason: a.reason || '',
            summary: a.summary || '',
            flow_id: a.flow_id || '',
            project_id: a.project_id || '',
            blockers: Array.isArray(a.blockers) ? a.blockers : [],
            tried_steps: Array.isArray(a.tried_steps) ? a.tried_steps : [],
            include_screenshot: a.include_screenshot !== false,
            delivery: a.delivery || 'mcp_queue',
          });
        }
        if (!agentBridge || typeof agentBridge.createHandoff !== 'function') {
          return { ok: false, error: '外置 Agent 协作桥未启用' };
        }
        const task = await agentBridge.createHandoff({
          kind: 'custom',
          title: String(a.title || '内置 Agent 疑难转交'),
          project: String(a.project_id || 'global'),
          flow_id: String(a.flow_id || ''),
          intent: 'diagnose_fix',
          note: [a.reason, a.summary].filter(Boolean).join('\n\n'),
        });
        return { ok: true, task_id: task.id, brief_path: task.brief_path || '', delivery: 'mcp_queue' };
      }

      return { ok: false, error: `未知工具: ${name}` };
    } catch (e) {
      return { ok: false, error: `${e.name || 'Error'}: ${e.message}` };
    }
  }

  async function runTool(name, args = {}) {
    const a = args || {};
    if (!['sync_catalog', 'apply_bundle', 'undo_bundle','export_bundle'].includes(name) && MUTATING.has(name) && a.flow_id) {
      return withFlowLock(a.flow_id, () => runToolUnlocked(name, a));
    }
    return runToolUnlocked(name, a);
  }

  return { runTool, MUTATING, instanceId };
}

function toolResultText(result) {
  try { return JSON.stringify(result); } catch { return String(result); }
}

module.exports = {
  TOOL_SCHEMAS,
  MUTATING,
  catalog,
  createToolkit,
  toolResultText,
};
