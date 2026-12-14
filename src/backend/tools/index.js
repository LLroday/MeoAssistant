'use strict';

const { NODE_TYPES, nodeTypes } = require('../../shared/nodes');
const { newFlow, addNode, findNode, addEdge, normalizeFlowSpec } = require('../../shared/flow');
const { autoLayout } = require('../../shared/layout');
const { compileBuilderDsl } = require('../../shared/dsl');
const { reclassifyFlowConfig } = require('../../shared/options');
const { validateUserCode } = require('../../engine/sandbox');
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
  storage, projectStore = null, customNodeStore = null, collectionStore = null, agentBridge = null,
  runner, configStore, llm, broadcast, childSession = null, autoTaskManager = null, liveDebug = null, demoRecorder = null, benchmarkStore = null, rootDir = '', onRestartRequest = null, getSupervisor = null,
}) {
  function notifyFlowUpdated(flowId, source = 'ai') {
    if (typeof broadcast === 'function') {
      broadcast({ type: 'flow_updated', flow_id: flowId, source });
      broadcast({ type: 'library_updated', source });
    }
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
      if (name === 'list_auto_tasks') {
        if (!autoTaskManager) return { ok: true, tasks: [], active_executions: [] };
        return { ok: true, ...autoTaskManager.getSnapshot() };
      }
      if (name === 'create_auto_task') {
        if (!autoTaskManager) return { ok: false, error: '自动任务管理器未初始化' };
        const task = autoTaskManager.create({
          name: a.name,
          description: a.description || '',
          execution_mode: a.execution_mode || 'child_session',
          enabled: Boolean(a.enabled),
          trigger: a.trigger || { type: 'manual' },
          steps: Array.isArray(a.steps) ? a.steps : [],
          post_action: a.post_action || { type: 'notify' },
        });
        return { ok: true, task_id: task.id, task };
      }
      if (name === 'update_auto_task') {
        if (!autoTaskManager) return { ok: false, error: '自动任务管理器未初始化' };
        const patch = {};
        for (const k of ['name', 'description', 'execution_mode', 'enabled', 'trigger', 'steps', 'post_action']) {
          if (a[k] !== undefined) patch[k] = a[k];
        }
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
        const started = autoTaskManager.runNow(a.task_id, {
          executionMode: a.execution_mode || '',
          dryRun: Boolean(a.dry_run),
          source: 'ai',
        });
        return { ok: true, started: true, ...started };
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
        const knowledge = projectStore.listKnowledge(a.project_id, {
          category: a.category || '',
          verification: a.verification || '',
        });
        if (knowledge === null) return { ok: false, error: `项目不存在: ${a.project_id}` };
        const verifiedCount = knowledge.filter((k) => String(k.verification || '').startsWith('verified_')).length;
        const hypothesisCount = knowledge.length - verifiedCount;
        return {
          ok: true,
          project_id: a.project_id,
          count: knowledge.length,
          verified_count: verifiedCount,
          hypothesis_count: hypothesisCount,
          knowledge,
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
          category: srcEntry.category || 'controls',
          title: srcEntry.title || '',
          detail: detailVal,
          source: srcEntry.source || saveSource || 'agent',
          verification: srcEntry.verification || '',
          evidence: srcEntry.evidence || '',
          supersedes: Array.isArray(srcEntry.supersedes) ? srcEntry.supersedes : [],
        });
        if (!res) return { ok: false, error: `项目不存在: ${projId}` };
        broadcast?.({ type: 'library_updated', source: saveSource });
        return {
          ok: true,
          project_id: projId,
          item: res.item,
          count: res.knowledge.length,
          removed_superseded: res.removed_superseded || [],
          potential_conflicts: res.potential_conflicts || [],
          knowledge: res.knowledge,
        };
      }

      if (name === 'delete_project_knowledge') {
        if (!projectStore) return { ok: false, error: '项目存储未初始化' };
        const res = projectStore.deleteKnowledge(a.project_id, a.item_id);
        if (!res) return { ok: false, error: `项目不存在: ${a.project_id}` };
        if (res.deleted) broadcast?.({ type: 'library_updated', source: saveSource });
        return { ok: true, deleted: res.deleted, count: res.knowledge.length, knowledge: res.knowledge };
      }

      if (name === 'list_flows') {
        let flows = await storage.listFlows();
        const projFilter = a.project || a.project_id || '';
        if (projFilter) flows = flows.filter((f) => f.project === projFilter);
        return { ok: true, flows };
      }

      if (name === 'get_flow') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        return { ok: true, flow, validation: await storage.validateFlow(flow) };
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
          reference_width: Number(effRefW) > 0 ? Number(effRefW) : 0,
          reference_height: Number(effRefH) > 0 ? Number(effRefH) : 0,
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
          reference_width: Number(a.reference_width) > 0 ? Number(a.reference_width) : 0,
          reference_height: Number(a.reference_height) > 0 ? Number(a.reference_height) : 0,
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
            if (op.name) draft.name = String(op.name);
            if (op.description !== undefined) draft.description = String(op.description);
            if (op.spec && typeof op.spec === 'object') draft.spec = normalizeFlowSpec({ ...(draft.spec || {}), ...op.spec });
            if (op.supports_child_session !== undefined) draft.supports_child_session = Boolean(op.supports_child_session);
            const tObj = (op.target && typeof op.target === 'object') ? op.target : {};
            const wt = op.window_title !== undefined ? op.window_title : tObj.window_title;
            const rwIn = op.reference_width !== undefined ? op.reference_width : tObj.reference_width;
            const rhIn = op.reference_height !== undefined ? op.reference_height : tObj.reference_height;
            if (wt !== undefined || rwIn !== undefined || rhIn !== undefined) {
              draft.target = draft.target || {};
              if (wt !== undefined) draft.target.window_title = String(wt);
              if (rwIn !== undefined) {
                const rw = Number(rwIn);
                if (rw > 0) draft.target.reference_width = Math.round(rw);
                else delete draft.target.reference_width;
              }
              if (rhIn !== undefined) {
                const rh = Number(rhIn);
                if (rh > 0) draft.target.reference_height = Math.round(rh);
                else delete draft.target.reference_height;
              }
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
        const rwIn = a.reference_width !== undefined ? a.reference_width : tObj.reference_width;
        const rhIn = a.reference_height !== undefined ? a.reference_height : tObj.reference_height;
        if (wt !== undefined || rwIn !== undefined || rhIn !== undefined) {
          flow.target = flow.target || {};
          if (wt !== undefined) flow.target.window_title = String(wt || '');
          if (rwIn !== undefined) {
            const rw = Number(rwIn);
            if (rw > 0) flow.target.reference_width = Math.round(rw);
            else delete flow.target.reference_width;
          }
          if (rhIn !== undefined) {
            const rh = Number(rhIn);
            if (rh > 0) flow.target.reference_height = Math.round(rh);
            else delete flow.target.reference_height;
          }
        }
        const saved = await storage.saveFlow(flow, { source: saveSource, reason: 'AI 更新流程信息' });
        notifyFlowUpdated(saved.id, saveSource);
        return { ok: true, flow_id: saved.id, flow: saved };
      }

      if (name === 'set_flow_spec') {
        const flow = await storage.loadFlow(a.flow_id);
        if (!flow) return { ok: false, error: `任务流不存在: ${a.flow_id}` };
        const patch = (a.spec && typeof a.spec === 'object') ? a.spec : a;
        const merged = { ...(flow.spec || {}) };
        for (const k of ['user_goal', 'non_negotiables', 'priorities', 'target_cycle_sec', 'acceptance_criteria', 'strategy_notes']) {
          if (patch[k] !== undefined) merged[k] = patch[k];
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
        const report = await storage.validateFlow(flow);
        return { ok: true, valid: report.ok, errors: report.errors, warnings: report.warnings, issues: report.issues };
      }

      if (name === 'run_flow') {
        const started = await runner.start(a.flow_id, {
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
          outcome: a.outcome || 'fixed',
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
          status: a.status || 'verified',
          summary: a.summary || '',
          final_run_id: a.final_run_id || '',
          dimension_results: a.dimension_results || null,
          criteria_checks: a.criteria_checks || null,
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
        const run = runner.getRun(a.run_id || '');
        if (!run) return { ok: true, report: null, message: '当前没有运行记录' };
        const logs = (run.history || [])
          .filter((e) => e.type === 'log')
          .slice(-80)
          .map((e) => ({ ts: e.ts, level: e.level, node_id: e.node_id, message: e.message }));
        return {
          ok: true,
          report: {
            run_id: run.run_id,
            flow_id: run.flow_id,
            flow_name: run.flow_name,
            status: run.status,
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
        return runner.inspectScreenRegion(a);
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
        return out;
      }

      if (name === 'evaluate_sensors_on_demo') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        return demoRecorder.evaluateSensors(a.demo_id, a);
      }

      if (name === 'analyze_demo_triggers') {
        if (!demoRecorder) return { ok: false, error: '示教录帧服务未启用' };
        return demoRecorder.analyzeDemoTriggers(a.demo_id, a);
      }

      if (name === 'save_baseline_benchmark') {
        if (!benchmarkStore) return { ok: false, error: '基准对比服务未启用' };
        const saved = benchmarkStore.save(a);
        return { ok: true, benchmark: saved };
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
          if (runRec) {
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
        const cmp = benchmarkStore.compare(a.baseline_id, merged, { lower_is_better: a.lower_is_better });
        if (runTimeoutWarn && cmp && cmp.ok) {
          cmp.verdict = 'incomplete_timeout';
          cmp.warning = runTimeoutWarn;
          cmp.summary = `⚠️ ${runTimeoutWarn}（原始对比：${cmp.summary || ''}）`;
        }
        return cmp;
      }

      if (name === 'probe_window_background') {
        return runner.probeWindow({ hwnd: a.hwnd || 0, window_title: a.window_title || '' });
      }

      if (name === 'list_cdp_targets') {
        const targets = await runner.listCdpTargets(a.endpoint || '');
        return { ok: true, targets };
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
        const assets = await storage.listAssets();
        return {
          ok: true,
          assets: assets.map((item) => ({ name: item.name, size: item.size, mtime: item.mtime })),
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
        const syn = validateUserCode(a.script || '', 'async');
        if (!syn.ok) return { ok: false, error: `脚本语法错误：${syn.error}` };
        const effWinTitle = a.window_title !== undefined ? a.window_title : (a.target?.window_title || '');
        const effRefW = a.reference_width !== undefined ? a.reference_width : a.target?.reference_width;
        const effRefH = a.reference_height !== undefined ? a.reference_height : a.target?.reference_height;
        const flow = await storage.createFlow({
          name: a.name || '未命名脚本任务流',
          description: a.description || '',
          spec: a.spec ? normalizeFlowSpec(a.spec) : undefined,
          window_title: effWinTitle || '',
          reference_width: Number(effRefW) > 0 ? Number(effRefW) : 0,
          reference_height: Number(effRefH) > 0 ? Number(effRefH) : 0,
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
        const compiled = compileBuilderDsl(a.dsl || '', base);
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
        return agentBridge.getTaskDetailForAgent(a.task_id, {
          includeImages: a.include_images !== false,
          markInProgress: true,
        });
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

      return { ok: false, error: `未知工具: ${name}` };
    } catch (e) {
      return { ok: false, error: `${e.name || 'Error'}: ${e.message}` };
    }
  }

  async function runTool(name, args = {}) {
    const a = args || {};
    if (MUTATING.has(name) && a.flow_id) {
      return withFlowLock(a.flow_id, () => runToolUnlocked(name, a));
    }
    return runToolUnlocked(name, a);
  }

  return { runTool, MUTATING };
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
