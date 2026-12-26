'use strict';

const { inspectChecks } = require('../shared/scan-contract');
const { coordinatesFor } = require('../shared/target-coordinates');

// Translate only the static subset whose predicates correspond to the shared scan
// kernel. No handler, expression, user script or actuator is invoked here.
function nodeChecks(node, edges) {
  const p = node.values || {};
  if (edges.some(e => e.target === node.id && e.targetHandle === 'region')) throw new Error('识别区域依赖运行时连线');
  if (node.type === 'control.reactor' && (p.exitExpr || p.region)) throw new Error('动态退出或局部截屏需要运行上下文');
  if (node.type === 'vision.multi_check' && p.mode && !['all', 'any'].includes(p.mode)) throw new Error('无效的多条件模式');
  if (Object.values(p).some(v => typeof v === 'string' && v.trim().startsWith('='))) throw new Error('动态参数需要运行上下文');
  let checks;
  switch (node.type) {
    case 'control.reactor': checks = p.rules; break;
    case 'vision.multi_check': checks = p.checks; break;
    case 'vision.check_pixels': checks = [{ kind: 'pixels', points: p.points, mode: p.mode || 'all' }]; break;
    case 'vision.find_color': checks = [{ kind: 'find_color', color: p.color ?? '#22c55e', tolerance: p.tolerance, region: p.region }]; break;
    case 'vision.color_ratio':
      checks = [{ kind: 'color_ratio', color: p.color ?? '#ffbe00', tolerance: p.tolerance, region: p.region, minCount: p.minCount, minRatio: p.minRatio }];
      break;
    default: throw new Error('暂不支持该节点的单帧判定');
  }
  if (typeof checks === 'string') checks = JSON.parse(checks);
  const problems = inspectChecks(checks, { still: true });
  if (problems.length) throw new Error(problems.join('，'));
  const enabled = checks.map((c, index) => ({ ...c, id: String(c.id ?? 'chk_' + index) })).filter(c => c.enabled !== false);
  if (!enabled.length) throw new Error('没有已启用的识别条件');
  for (const c of enabled) {
    const when = c.when || c;
    if (['always', 'expr'].includes(String(when.kind || when.type).toLowerCase()) ||
      Object.values(when).some(v => typeof v === 'string' && v.trim().startsWith('='))) {
      throw new Error('常量或动态表达式缺少独立图像证据');
    }
  }
  return enabled;
}

function prepareProjection(flow, selected = '') {
  const checks = [], nodes = [], gaps = [];
  const byId = new Map(flow.nodes.map(n => [n.id, n]));
  const target = coordinatesFor(flow.target);
  if (flow.mode === 'script') gaps.push({ id: '__script__', reason: '离线对照不执行脚本' });
  else for (const node of flow.nodes) {
    if (selected && selected !== node.id) continue;
    if (!selected && !node.type.startsWith('vision.') && !['control.reactor', 'code.script', 'control.subflow'].includes(node.type)) continue;
    try {
      const rules = nodeChecks(node, flow.edges);
      if (checks.length + rules.length > 128) throw new Error('超过单版本 128 个条件的预算，请选择单个节点');
      const ids = rules.map(rule => {
        const id = 'c' + checks.length;
        checks.push({ id, when: rule.when || rule });
        return id;
      });
      nodes.push({ node, rules, ids });
    } catch (e) {
      gaps.push({ id: node.id, type: node.type, reason: e.message });
    }
  }
  if (selected && !byId.has(selected)) gaps.push({ id: selected, reason: '该版本没有此节点' });
  if (flow.watchers?.length) gaps.push({ id: 'watchers', reason: '不模拟监视器和后台运行状态' });
  if (!nodes.length && !gaps.length) gaps.push({ id: 'flow', reason: '没有可比较的静态视觉条件' });
  return { checks, nodes, gaps, edges: flow.edges, byId, target };
}

// Only expose directly connected action kinds and simple parameters. Never include
// text contents, variables, scripts or application data from the downstream nodes.
function describeAction(kind, params) {
  if (typeof kind !== 'string' || !kind) return 'none';
  const parts = [kind];
  for (const key of ['key', 'combo', 'button', 'x', 'y', 'double', 'hold_ms']) {
    const value = params?.[key];
    if (value != null && ['string', 'boolean', 'number'].includes(typeof value)) {
      const raw = String(value);
      parts.push(key + '=' + (raw.startsWith('=') ? '动态' : raw.slice(0, 50)));
    }
  }
  return parts.join(' ');
}

function directActions(plan, nodeId, branch) {
  const targets = plan.edges.filter(e => e.source === nodeId && e.sourceHandle === branch);
  return targets.map(edge => {
    const n = plan.byId.get(edge.target);
    if (!n) return '缺少下游节点';
    if (!n.type.startsWith('input.')) return '进入 ' + n.type;
    const params = { ...n.values };
    for (const e of plan.edges.filter(e => e.target === n.id && e.targetHandle !== 'in')) params[e.targetHandle] = '=connected';
    return describeAction(n.type, params);
  });
}

function projectFrame(plan, scan) {
  return plan.nodes.map(({ node, rules, ids }) => {
    const conditions = ids.map((id, index) => {
      if (typeof scan?.[id]?.matched !== 'boolean') throw new Error('缺少条件结果 ' + node.id + '/' + rules[index].id);
      return { id: rules[index].id, matched: scan[id].matched };
    });
    const matched = node.type === 'vision.multi_check' && node.values.mode === 'all'
      ? conditions.every(c => c.matched) : conditions.some(c => c.matched);
    const actions = [];
    let branch;
    if (node.type === 'control.reactor') {
      branch = 'continue';
      for (const [i, rule] of rules.entries()) {
        if (!conditions[i].matched) continue;
        const kind = String(rule.action?.kind || 'none').toLowerCase();
        if (kind === 'exit') {
          branch = 'exit';
          actions.push(...directActions(plan, node.id, branch));
          break;
        }
        if (kind !== 'none') actions.push(describeAction(kind, rule.action));
        if (rule.exclusive) break;
      }
    } else if (node.type === 'vision.multi_check') {
      branch = matched ? 'matched' : 'none';
      actions.push(...directActions(plan, node.id, branch));
    } else {
      const branches = plan.edges.filter(e => e.source === node.id && ['found', 'matched'].includes(e.sourceHandle)
        && e.targetHandle === 'condition' && plan.byId.get(e.target)?.type === 'control.branch');
      branch = branches.length ? String(matched) : null;
      for (const edge of branches) actions.push(...directActions(plan, edge.target, branch));
    }
    return { id: node.id, type: node.type, title: node.title || node.type, matched, branch, actions, conditions };
  });
}

module.exports = { prepareProjection, projectFrame };
