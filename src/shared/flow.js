'use strict';

const { nowIso, newId, num } = require('./util');

const START_TYPE = 'control.start';
const VALID_KINDS = new Set(['main', 'sub', 'tool']);
const VALID_SPEC_PRIORITIES = ['accuracy', 'speed', 'stability', 'low_resource', 'stealth'];

function normalizeStringList(raw, maxItems = 30) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || '').trim()).filter(Boolean).slice(0, maxItems);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/\r?\n/).map((s) => s.replace(/^[-*•\d.)\s]+/, '').trim()).filter(Boolean).slice(0, maxItems);
  }
  return [];
}

function normalizeFlowSpec(raw) {
  const s = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const rawPriorities = Array.isArray(s.priorities)
    ? s.priorities
    : (typeof s.priorities === 'string' ? s.priorities.split(/[,\s，、]+/) : []);
  const priorities = [...new Set(
    rawPriorities
      .map((p) => String(p || '').trim().toLowerCase())
      .filter((p) => VALID_SPEC_PRIORITIES.includes(p)),
  )];
  const targetCycleSec = Number(s.target_cycle_sec);
  return {
    user_goal: String(s.user_goal || '').trim(),
    non_negotiables: normalizeStringList(s.non_negotiables, 30),
    priorities,
    target_cycle_sec: Number.isFinite(targetCycleSec) && targetCycleSec > 0 ? Math.round(targetCycleSec * 10) / 10 : 0,
    acceptance_criteria: normalizeStringList(s.acceptance_criteria, 30),
    strategy_notes: String(s.strategy_notes || '').trim(),
  };
}

function hasFlowSpec(spec) {
  const s = normalizeFlowSpec(spec);
  return Boolean(s.user_goal || s.non_negotiables.length > 0 || s.acceptance_criteria.length > 0);
}

function cleanFolder(folder) {
  return String(folder || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('/');
}

function newFlow(nameOrOpts = '未命名任务流', description = '', windowTitle = '') {
  const opts = (nameOrOpts && typeof nameOrOpts === 'object')
    ? nameOrOpts
    : { name: nameOrOpts, description, window_title: windowTitle };
  const ts = nowIso();
  const kind = VALID_KINDS.has(opts.kind) ? opts.kind : 'main';
  const flow = {
    schema_version: 2,
    id: newId('flow_'),
    name: String(opts.name || '未命名任务流'),
    description: String(opts.description || ''),
    spec: normalizeFlowSpec(opts.spec),
    project: String(opts.project || 'global').trim() || 'global',
    folder: cleanFolder(opts.folder || ''),
    kind,
    mode: opts.mode === 'script' ? 'script' : 'blueprint',
    script: typeof opts.script === 'string' ? opts.script : '',
    supports_child_session: opts.supports_child_session !== false,
    readonly: Boolean(opts.readonly),
    author_version: String(opts.author_version || ''),
    min_engine_version: String(opts.min_engine_version || '').trim(),
    tags: Array.isArray(opts.tags) ? opts.tags.map((t) => String(t).trim()).filter(Boolean) : [],
    bundle_files: Array.isArray(opts.bundle_files)
      ? opts.bundle_files.map((p) => String(p || '').replace(/\\/g, '/').trim()).filter(Boolean)
      : [],
    target: {
      window_title: String(opts.window_title || ''),
      hwnd: 0,
      ...(Number(opts.reference_width) > 0 && Number(opts.reference_height) > 0
        ? { reference_width: Math.round(Number(opts.reference_width)), reference_height: Math.round(Number(opts.reference_height)) }
        : {}),
    },
    options: Array.isArray(opts.options) ? opts.options : [],
    option_values: (opts.option_values && typeof opts.option_values === 'object' && !Array.isArray(opts.option_values))
      ? { ...opts.option_values } : {},
    option_presets: Array.isArray(opts.option_presets) ? opts.option_presets : [],
    params: Array.isArray(opts.params) ? opts.params : [],
    param_values: (opts.param_values && typeof opts.param_values === 'object' && !Array.isArray(opts.param_values))
      ? { ...opts.param_values } : {},
    param_presets: Array.isArray(opts.param_presets) ? opts.param_presets : [],
    supervisor: (opts.supervisor && typeof opts.supervisor === 'object' && !Array.isArray(opts.supervisor))
      ? { ...opts.supervisor } : {},
    watchers: Array.isArray(opts.watchers) ? opts.watchers : [],
    variables: [],
    nodes: [],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 0.9 },
    settings: {
      step_delay_ms: 0,
      input_mode: 'foreground',
      occlusion_policy: 'penetrate_msg',
      execution_mode: 'local',
      ...(opts.settings && typeof opts.settings === 'object' ? opts.settings : {}),
    },
    created_at: ts,
    updated_at: ts,
  };
  addNode(flow, START_TYPE, 80, 220, '开始');
  return flow;
}

function normalizeFlow(flow) {
  const f = flow && typeof flow === 'object' ? flow : {};
  f.schema_version = 2;
  if (!f.id) f.id = newId('flow_');
  if (!f.name) f.name = '未命名任务流';
  if (typeof f.description !== 'string') f.description = '';
  f.spec = normalizeFlowSpec(f.spec);
  f.project = String(f.project || 'global').trim() || 'global';
  f.folder = cleanFolder(f.folder || '');
  f.kind = VALID_KINDS.has(f.kind) ? f.kind : 'sub';
  f.mode = f.mode === 'script' ? 'script' : 'blueprint';
  if (typeof f.script !== 'string') f.script = '';
  f.supports_child_session = f.supports_child_session !== false;
  f.readonly = Boolean(f.readonly);
  f.author_version = typeof f.author_version === 'string' ? f.author_version : '';
  f.min_engine_version = typeof f.min_engine_version === 'string' ? f.min_engine_version.trim() : '';
  f.tags = Array.isArray(f.tags) ? f.tags.map((t) => String(t).trim()).filter(Boolean) : [];
  f.bundle_files = Array.isArray(f.bundle_files)
    ? f.bundle_files.map((p) => String(p || '').replace(/\\/g, '/').trim()).filter(Boolean)
    : [];
  if (!Array.isArray(f.options)) f.options = [];
  if (!f.option_values || typeof f.option_values !== 'object' || Array.isArray(f.option_values)) f.option_values = {};
  if (!Array.isArray(f.option_presets)) f.option_presets = [];
  if (!Array.isArray(f.params)) f.params = [];
  if (!f.param_values || typeof f.param_values !== 'object' || Array.isArray(f.param_values)) f.param_values = {};
  if (!Array.isArray(f.param_presets)) f.param_presets = [];
  if (!f.supervisor || typeof f.supervisor !== 'object' || Array.isArray(f.supervisor)) f.supervisor = {};
  if (!Array.isArray(f.watchers)) f.watchers = [];
  if (!f.target || typeof f.target !== 'object') f.target = { window_title: '', hwnd: 0 };
  if (Number(f.target.reference_width) > 0 && Number(f.target.reference_height) > 0) {
    f.target.reference_width = Math.round(Number(f.target.reference_width));
    f.target.reference_height = Math.round(Number(f.target.reference_height));
  } else {
    delete f.target.reference_width;
    delete f.target.reference_height;
  }
  if (!Array.isArray(f.variables)) f.variables = [];
  if (!Array.isArray(f.nodes)) f.nodes = [];
  if (!Array.isArray(f.edges)) f.edges = [];
  if (!f.viewport || typeof f.viewport !== 'object') f.viewport = { x: 0, y: 0, zoom: 0.9 };
  if (!f.settings || typeof f.settings !== 'object') f.settings = { step_delay_ms: 0 };
  if (!['local', 'child_session'].includes(f.settings.execution_mode)) {
    f.settings.execution_mode = 'local';
  }
  if (!f.supports_child_session && f.settings.execution_mode === 'child_session') {
    f.settings.execution_mode = 'local';
  }
  if (!f.created_at) f.created_at = nowIso();
  if (!f.updated_at) f.updated_at = nowIso();
  for (const n of f.nodes) {
    if (!n.values || typeof n.values !== 'object') n.values = {};
    if (typeof n.title !== 'string') n.title = '';
    n.x = num(n.x, 0);
    n.y = num(n.y, 0);
  }
  for (const e of f.edges) {
    if (!e.id) e.id = newId('e_');
  }
  return f;
}

function addNode(flow, typeId, x = 0, y = 0, title = null, values = null) {
  const node = {
    id: newId('n_'), type: typeId, x: num(x, 0), y: num(y, 0),
    title: title || '', values: { ...(values || {}) },
  };
  flow.nodes.push(node);
  flow.updated_at = nowIso();
  return node;
}

function findNode(flow, nodeId) {
  return (flow.nodes || []).find((n) => n.id === nodeId) || null;
}

function addEdge(flow, source, sourceHandle, target, targetHandle) {
  const edge = {
    id: newId('e_'), source, sourceHandle, target, targetHandle,
  };
  flow.edges.push(edge);
  flow.updated_at = nowIso();
  return edge;
}

function flowSummary(flow, fallbackId = '') {
  return {
    id: flow.id || fallbackId,
    name: flow.name || fallbackId,
    description: flow.description || '',
    has_spec: hasFlowSpec(flow.spec),
    spec_priorities: normalizeFlowSpec(flow.spec).priorities,
    project: flow.project || 'global',
    folder: flow.folder || '',
    kind: VALID_KINDS.has(flow.kind) ? flow.kind : 'sub',
    mode: flow.mode === 'script' ? 'script' : 'blueprint',
    tags: Array.isArray(flow.tags) ? flow.tags : [],
    options_count: Array.isArray(flow.options) ? flow.options.length : 0,
    params_count: Array.isArray(flow.params) ? flow.params.length : 0,
    has_catalog_strategy: Array.isArray(flow.options) && flow.options.some((o) => o && o.type === 'strategy_list' && Boolean(o.buildingType)),
    supports_child_session: flow.supports_child_session !== false,
    readonly: Boolean(flow.readonly),
    author_version: flow.author_version || '',
    min_engine_version: flow.min_engine_version || '',
    execution_mode: (flow.settings && flow.settings.execution_mode === 'child_session' && flow.supports_child_session !== false) ? 'child_session' : 'local',
    input_mode: (flow.settings && flow.settings.input_mode) || 'foreground',
    occlusion_policy: (flow.settings && flow.settings.occlusion_policy) || 'penetrate_msg',
    window_title: (flow.target || {}).window_title || '',
    nodes: (flow.nodes || []).length,
    edges: (flow.edges || []).length,
    created_at: flow.created_at || '',
    updated_at: flow.updated_at || '',
  };
}

function duplicateFlow(src, name = null) {
  const copy = JSON.parse(JSON.stringify(src));
  copy.id = newId('flow_');
  copy.name = name || `${src.name || '任务流'} 副本`;
  copy.created_at = nowIso();
  copy.updated_at = nowIso();
  return copy;
}

/** 示例任务流：循环 → 等待「过关」 → 计数 → 结束。 */
function demoFlow() {
  const flow = newFlow({
    name: '示例：自动刷副本框架',
    description: '演示循环、OCR 检测「过关」、计数与失败分支。把识别关键词和坐标改成你的游戏即可。',
    window_title: '',
    project: 'global',
    folder: '示例',
    kind: 'main',
  });
  const start = flow.nodes[0];
  const loop = addNode(flow, 'control.loop', 360, 180, '循环刷本', { maxIterations: 5, interval: 0.2 });
  const wait = addNode(flow, 'vision.wait_text', 700, 140, '等待过关文字', {
    query: '过关', timeout: 60, interval: 1.2, mode: 'contains',
  });
  const count = addNode(flow, 'control.add_var', 1060, 90, '完成次数 +1', { name: 'runs' });
  const delay = addNode(flow, 'control.delay', 1060, 330, '等待结算', { seconds: 2 });
  const log = addNode(flow, 'control.log', 360, 470, '输出统计', { message: '已完成 {runs} 次' });
  const endOk = addNode(flow, 'control.end', 700, 560, '结束', { status: 'success' });
  const endFail = addNode(flow, 'control.end', 700, 760, '超时失败', { status: 'failed' });
  flow.variables = [{ name: 'runs', type: 'number', initial: 0 }];
  addEdge(flow, start.id, 'out', loop.id, 'in');
  addEdge(flow, loop.id, 'body', wait.id, 'in');
  addEdge(flow, wait.id, 'found', count.id, 'in');
  addEdge(flow, count.id, 'then', delay.id, 'in');
  addEdge(flow, wait.id, 'timeout', endFail.id, 'in');
  addEdge(flow, loop.id, 'done', log.id, 'in');
  addEdge(flow, log.id, 'then', endOk.id, 'in');
  return flow;
}

/** 示例：用妙妙助手的 AI 审查当前画面。 */
function demoAiFlow() {
  const flow = newFlow({
    name: '示例：AI 画面审查',
    description: '演示使用内置 AI 模型审查画面；可在设置中配置 OpenAI 兼容 / Anthropic / Gemini 模型。',
    window_title: '',
    project: 'global',
    folder: '示例',
    kind: 'main',
  });
  const start = flow.nodes[0];
  const judge = addNode(flow, 'ai.judge', 360, 180, 'AI 审查画面', {
    prompt: '判断当前画面是否正常：没有卡死、报错、掉线弹窗，游戏/应用仍在正常响应。出现异常则判为不通过。',
    attachScreenshot: true,
  });
  const log = addNode(flow, 'control.log', 700, 120, '记录结果', { message: 'AI 审查完成' });
  const end = addNode(flow, 'control.end', 1000, 180, '结束', { status: 'success' });
  addEdge(flow, start.id, 'out', judge.id, 'in');
  addEdge(flow, judge.id, 'pass', log.id, 'in');
  addEdge(flow, judge.id, 'fail', end.id, 'in');
  addEdge(flow, log.id, 'then', end.id, 'in');
  return flow;
}

module.exports = {
  START_TYPE,
  VALID_KINDS,
  VALID_SPEC_PRIORITIES,
  cleanFolder,
  normalizeFlowSpec,
  hasFlowSpec,
  newFlow,
  normalizeFlow,
  addNode,
  findNode,
  addEdge,
  flowSummary,
  duplicateFlow,
  demoFlow,
  demoAiFlow,
};
