'use strict';

const { parse } = require('acorn');
const { isStopError } = require('../engine/primitives');

// A static inventory only. Dynamic options are reported as possible references.
// Never evaluate a user's script in order to inspect it.
function graphCalls(code) {
  if (!/navigateTo|detectScreen/.test(code)) return [];
  let tree;
  try { tree = parse(code, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, locations: true }); }
  catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return [{ dynamic: true, reason: '脚本存在语法错误' }];
  }
  const result = [], stack = [tree];
  const member = n => n?.computed ? n.property?.value : n?.property?.name;
  while (stack.length) {
    const node = stack.pop();
    if (!node?.type) continue;
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) { for (const item of child) if (item?.type) stack.push(item); }
      else if (child?.type) stack.push(child);
    }
    const fn = node.callee;
    if (node.type !== 'CallExpression' || fn?.object?.object?.name !== 'meo' || member(fn.object) !== 'ui') continue;
    const method = member(fn);
    if (method !== 'navigateTo' && method !== 'detectScreen') continue;
    const arg = node.arguments[0];
    const props = arg?.type === 'ObjectExpression' ? arg.properties : [];
    const dynamic = !!arg && (arg.type !== 'ObjectExpression' || props.some(p => p.type !== 'Property' || p.computed));
    const take = key => props.filter(p => (p.key?.name || p.key?.value) === key).at(-1)?.value;
    const g = take('graph'), p = take('project'), target = take('target');
    if (!dynamic && (g?.type === 'ObjectExpression' || (!g && method === 'navigateTo'))) continue;
    result.push({
      method, line: node.loc.start.line, target: typeof target?.value === 'string' ? target.value : undefined,
      graph: g?.value || 'default', project: p?.value,
      dynamic: dynamic || !!(g && typeof g.value !== 'string') || !!(p && typeof p.value !== 'string'),
    });
  }
  return result;
}

async function affectedUiFlows(storage, store, graph) {
  const items = [], warnings = [], projects = new Map();
  if (!storage?.listFlows || !storage?.loadFlow) return { items, warnings: ['任务库不可用，未检查关联任务'] };
  for (const info of await storage.listFlows()) {
    try {
      const flow = await storage.loadFlow(info.id);
      if (!flow) { warnings.push('无法读取任务 ' + info.id); continue; }
      const scripts = flow.mode === 'script' ? [[null, flow.script]] :
        flow.nodes.filter(n => n.type === 'code.script').map(n => [n.id, n.values?.code || '']);
      for (const [node, code] of scripts) {
        for (const call of graphCalls(code)) {
          if (!call.dynamic) {
            if (call.graph !== graph.id) continue;
            const project = call.project || flow.project;
            if (!projects.has(project)) projects.set(project, store.resolveGraph(call.graph, project)?.project);
            if (projects.get(project) !== graph.project) continue;
          }
          items.push({ flow_id: info.id, name: info.name, node_id: node, ...call });
        }
      }
    } catch (e) {
      if (isStopError(e)) throw e;
      warnings.push('无法检查任务 ' + info.id + '，' + e.message);
    }
  }
  return { items, warnings };
}

module.exports = { affectedUiFlows, graphCalls };
