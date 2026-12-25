'use strict';

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Rewrite opt.<key> <-> param.<key> references across a flow (mutates flow in place).
 */
function rewriteConfigRef(flow, key, fromPrefix, toPrefix) {
  const k = String(key || '').trim();
  if (!flow || !k || !fromPrefix || !toPrefix || fromPrefix === toPrefix) return flow;
  const escaped = escapeRegExp(k);
  const fromGetter = fromPrefix === 'opt' ? 'getOpt' : 'getParam';
  const toGetter = toPrefix === 'opt' ? 'getOpt' : 'getParam';
  const member = new RegExp('(?<![\\w$.\\u4e00-\\u9fa5])((?:meo\\s*\\.\\s*)?)' +
    escapeRegExp(fromPrefix) + '(?=\\s*(?:\\??\\.\\s*' + escaped +
    '(?![\\w$\\u4e00-\\u9fa5])|\\[\\s*(["\\x27])' + escaped + '\\2\\s*\\]))', 'gu');
  const getter = new RegExp('(?<![\\w$.])(meo\\s*\\.\\s*)' + fromGetter +
    '(?=\\s*\\(\\s*(["\\x27])' + escaped + '\\2\\s*[,\\)])', 'gu');
  const rewrite = value => {
    if (typeof value === 'string') {
      return value.replace(member, '$1' + toPrefix).replace(getter, '$1' + toGetter);
    }
    if (Array.isArray(value)) return value.map(rewrite);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewrite(item)]));
  };

  if (Array.isArray(flow.nodes)) {
    for (const node of flow.nodes) {
      if (!node || typeof node !== 'object') continue;
      if (node.values && typeof node.values === 'object') {
        node.values = rewrite(node.values);
      }
      if (fromPrefix === 'opt' && toPrefix === 'param' && node.type === 'var.option' && String(node.values?.key || '').trim() === k) {
        node.type = 'var.param';
      } else if (fromPrefix === 'param' && toPrefix === 'opt' && node.type === 'var.param' && String(node.values?.key || '').trim() === k) {
        node.type = 'var.option';
      }
    }
  }
  if (flow.target && typeof flow.target.window_title === 'string') {
    flow.target.window_title = rewrite(flow.target.window_title);
  }
  if (typeof flow.script === 'string') {
    flow.script = rewrite(flow.script);
  }
  if (Array.isArray(flow.watchers)) {
    for (const w of flow.watchers) {
      if (w && w.when && typeof w.when === 'object') {
        w.when = rewrite(w.when);
      }
    }
  }
  return flow;
}

/**
 * Move a schema item between flow.options (运行策略) and flow.params (流程参数),
 * moving saved default values and rewriting references throughout the flow.
 */
function reclassifyFlowConfig(flow, key, toTier) {
  const k = String(key || '').trim();
  if (!flow || !k) return { ok: false, error: '缺少 key' };
  if (!['param', 'option'].includes(toTier)) return { ok: false, error: '目标层级应为 option 或 param' };
  const target = toTier;
  const destination = target === 'param' ? flow.params : flow.options;
  if (destination?.some(o => String(o?.key || '').trim() === k)) {
    return { ok: false, error: '目标层已有同名配置项 ' + k + '，请先处理重复键' };
  }
  flow.options = Array.isArray(flow.options) ? flow.options : [];
  flow.params = Array.isArray(flow.params) ? flow.params : [];
  flow.option_values = (flow.option_values && typeof flow.option_values === 'object' && !Array.isArray(flow.option_values))
    ? flow.option_values : {};
  flow.param_values = (flow.param_values && typeof flow.param_values === 'object' && !Array.isArray(flow.param_values))
    ? flow.param_values : {};

  if (target === 'param') {
    const idx = flow.options.findIndex((o) => String(o?.key || '').trim() === k);
    if (idx < 0) return { ok: false, error: `运行策略中不存在 ${k}` };
    const [item] = flow.options.splice(idx, 1);
    flow.params = flow.params.filter((p) => String(p?.key || '').trim() !== k);
    flow.params.push(item);
    if (Object.prototype.hasOwnProperty.call(flow.option_values, k)) {
      flow.param_values[k] = flow.option_values[k];
      delete flow.option_values[k];
    }
    rewriteConfigRef(flow, k, 'opt', 'param');
    return { ok: true, item, from: 'option', to: 'param' };
  }

  const idx = flow.params.findIndex((p) => String(p?.key || '').trim() === k);
  if (idx < 0) return { ok: false, error: `流程参数中不存在 ${k}` };
  const [item] = flow.params.splice(idx, 1);
  flow.options = flow.options.filter((o) => String(o?.key || '').trim() !== k);
  flow.options.push(item);
  if (Object.prototype.hasOwnProperty.call(flow.param_values, k)) {
    flow.option_values[k] = flow.param_values[k];
    delete flow.param_values[k];
  }
  rewriteConfigRef(flow, k, 'param', 'opt');
  return { ok: true, item, from: 'param', to: 'option' };
}

module.exports = { rewriteConfigRef, reclassifyFlowConfig };
