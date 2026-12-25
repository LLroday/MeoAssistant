'use strict';

const vm = require('node:vm');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { updateCoordinates } = require('./target-coordinates');
const { NODE_TYPES } = require('./nodes');
const { newFlow, addNode, addEdge, findNode } = require('./flow');
const { autoLayout } = require('./layout');
const { num } = require('./util');

function compileBuilderDsl(dslCode, baseFlow = null, { timeoutMs = 2500 } = {}) {
  const code = String(dslCode || '');
  const flow = baseFlow
    ? {
      ...JSON.parse(JSON.stringify(baseFlow)),
      mode: 'blueprint',
      nodes: [],
      edges: [],
      variables: [],
      options: [],
      option_presets: [],
      params: [],
      param_presets: [],
    }
    : newFlow({ name: '代码构建任务流' });

  flow.nodes = [];
  flow.edges = [];
  const startNode = addNode(flow, 'control.start', 80, 100, '开始');

  const b = {
    start: startNode.id,
    meta(info = {}) {
      if (info.name) flow.name = String(info.name);
      if (info.description !== undefined) flow.description = String(info.description);
      flow.target ||= {};
      const title = info.window_title ?? info.target?.window_title;
      if (title !== undefined) flow.target.window_title = String(title);
      updateCoordinates(flow.target, info);
      if (info.project) flow.project = String(info.project);
      if (info.folder !== undefined) flow.folder = String(info.folder);
      if (info.kind) flow.kind = String(info.kind);
      return b;
    },
    option(key, spec = {}) {
      const k = String(key || '').trim();
      if (!k) throw new Error('b.option 缺少 key');
      flow.options = flow.options.filter((o) => o.key !== k);
      flow.options.push({ key: k, ...spec });
      return b;
    },
    preset(name, values = {}) {
      flow.option_presets.push({ name: String(name || '预设'), values: { ...(values || {}) } });
      return b;
    },
    param(key, spec = {}) {
      const k = String(key || '').trim();
      if (!k) throw new Error('b.param 缺少 key');
      flow.params = flow.params.filter((p) => p.key !== k);
      flow.params.push({ key: k, ...spec });
      return b;
    },
    paramPreset(name, values = {}) {
      flow.param_presets.push({ name: String(name || '预设'), values: { ...(values || {}) } });
      return b;
    },
    variable(name, type = 'number', initial = 0) {
      const n = String(name || '').trim();
      if (!n) throw new Error('b.variable 缺少变量名');
      flow.variables = flow.variables.filter((v) => v.name !== n);
      flow.variables.push({ name: n, type: String(type || 'number'), initial });
      return b;
    },
    node(typeId, title = '', values = {}, pos = null) {
      const t = String(typeId || '');
      const meta = NODE_TYPES[t];
      if (!meta) throw new Error(`未知节点类型: ${t}`);
      if (t === 'control.start') return startNode.id;
      const x = pos && pos.x !== undefined ? num(pos.x, 0) : 0;
      const y = pos && pos.y !== undefined ? num(pos.y, 0) : 0;
      const created = addNode(flow, t, x, y, String(title || ''), values && typeof values === 'object' ? values : {});
      return created.id;
    },
    connect(srcId, srcPort, dstId, dstPort) {
      const s = findNode(flow, String(srcId || ''));
      const d = findNode(flow, String(dstId || ''));
      if (!s || !d) throw new Error(`连线节点不存在: ${srcId} -> ${dstId}`);
      const sm = NODE_TYPES[s.type];
      const tm = NODE_TYPES[d.type];
      const sp = String(srcPort || '');
      let tp = String(dstPort || '');
      const execOuts = new Set((sm?.execOutputs || []).map((p) => p.id));
      const dataOuts = new Set((sm?.dataOutputs || []).map((p) => p.id));
      const dataIns = new Set((tm?.dataInputs || []).map((p) => p.id));
      if (execOuts.has(sp)) {
        if (!tm?.execInput) throw new Error(`目标节点「${tm?.title}」没有执行输入`);
        if (!tp) tp = 'in';
        flow.edges = flow.edges.filter((e) => !(e.source === s.id && e.sourceHandle === sp));
      } else if (dataOuts.has(sp)) {
        if (!dataIns.has(tp)) throw new Error(`目标节点「${tm?.title}」没有数据输入「${tp}」`);
        flow.edges = flow.edges.filter((e) => !(e.target === d.id && e.targetHandle === tp));
      } else {
        throw new Error(`源节点「${sm?.title}」没有输出端口「${sp}」`);
      }
      addEdge(flow, s.id, sp, d.id, tp);
      return b;
    },
  };

  const sandbox = vm.createContext({ b }, { microtaskMode: 'afterEvaluate' });
  try {
    const script = new vm.Script(`(function(b) { "use strict";\n${code}\n})(b)`, { filename: 'flow-dsl.js' });
    script.runInContext(sandbox, { timeout: Math.max(1, Math.trunc(timeoutMs)) });
  } catch (e) {
    return { ok: false, error: `蓝图代码编译失败：${e.message || String(e)}` };
  }

  autoLayout(flow, { onlyMissing: true });
  return { ok: true, flow };
}

// HTTP and MCP use a separate worker so a busy builder cannot block stop/health.
async function compileBuilderDslAsync(code, baseFlow = null, { timeoutMs = 2500 } = {}) {
  const custom = Object.values(NODE_TYPES).filter(n => n.isCustom);
  let worker, timer;
  try {
    worker = new Worker(path.join(__dirname, 'dsl-worker.js'), { workerData: { code, baseFlow, custom, timeoutMs } });
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => resolve({ ok: false, error: '蓝图代码编译超时' }), timeoutMs);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', () => resolve({ ok: false, error: '蓝图编译线程提前退出' }));
    });
  } catch (e) {
    return { ok: false, error: '蓝图代码编译失败：' + e.message };
  } finally {
    clearTimeout(timer);
    await worker?.terminate();
  }
}

function safeIdent(prefix, idx) {
  return `${prefix}${idx}`;
}

function flowToBuilderDsl(flow) {
  const lines = [
    '// FlowBuilder 蓝图构建代码（可直接编辑并点击「编译更新到蓝图」）',
    `b.meta(${JSON.stringify({
      name: flow.name || '',
      description: flow.description || '',
      window_title: flow.target?.window_title || '',
      reference_width: flow.target?.reference_width,
      reference_height: flow.target?.reference_height,
      coord_fit: flow.target?.coord_fit,
      coord_inset: flow.target?.coord_inset,
    })});`,
    '',
  ];

  for (const opt of flow.options || []) {
    const { key, ...rest } = opt;
    if (key) lines.push(`b.option(${JSON.stringify(key)}, ${JSON.stringify(rest)});`);
  }
  for (const p of flow.option_presets || []) {
    lines.push(`b.preset(${JSON.stringify(p.name)}, ${JSON.stringify(p.values || {})});`);
  }
  if ((flow.options || []).length || (flow.option_presets || []).length) lines.push('');

  for (const prm of flow.params || []) {
    const { key, ...rest } = prm;
    if (key) lines.push(`b.param(${JSON.stringify(key)}, ${JSON.stringify(rest)});`);
  }
  for (const pp of flow.param_presets || []) {
    lines.push(`b.paramPreset(${JSON.stringify(pp.name)}, ${JSON.stringify(pp.values || {})});`);
  }
  if ((flow.params || []).length || (flow.param_presets || []).length) lines.push('');

  for (const v of flow.variables || []) {
    lines.push(`b.variable(${JSON.stringify(v.name)}, ${JSON.stringify(v.type || 'number')}, ${JSON.stringify(v.initial ?? 0)});`);
  }
  if ((flow.variables || []).length) lines.push('');

  const varByNodeId = new Map();
  let nIdx = 1;
  for (const n of flow.nodes || []) {
    if (n.type === 'control.start') {
      varByNodeId.set(n.id, 'b.start');
      continue;
    }
    const vName = safeIdent('n', nIdx++);
    varByNodeId.set(n.id, vName);
    const vals = n.values && Object.keys(n.values).length ? JSON.stringify(n.values) : '{}';
    lines.push(`const ${vName} = b.node(${JSON.stringify(n.type)}, ${JSON.stringify(n.title || '')}, ${vals});`);
  }
  lines.push('');

  for (const e of flow.edges || []) {
    const sv = varByNodeId.get(e.source);
    const tv = varByNodeId.get(e.target);
    if (!sv || !tv) continue;
    lines.push(`b.connect(${sv}, ${JSON.stringify(e.sourceHandle)}, ${tv}, ${JSON.stringify(e.targetHandle)});`);
  }

  return `${lines.join('\n')}\n`;
}

module.exports = {
  compileBuilderDsl,
  compileBuilderDslAsync,
  flowToBuilderDsl,
};
