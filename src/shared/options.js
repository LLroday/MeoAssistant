'use strict';

const { num, boolean, text, isAssetName } = require('./util');

function assetThumbnailUrl(asset) {
  const clean = String(asset || '').trim();
  if (!clean || !isAssetName(clean)) return '';
  return `/media/assets/${encodeURIComponent(clean)}`;
}

const { strategyValues } = require('./catalog-extension');

const VALID_OPTION_TYPES = new Set([
  'select', 'number', 'boolean', 'string', 'text', 'region', 'key', 'flow', 'asset',
  'priority_list', 'strategy_list', 'plan_list',
]);

function evalShowIf(cond, values) {
  if (!cond) return true;
  if (Array.isArray(cond)) return cond.every((c) => evalShowIf(c, values));
  if (typeof cond !== 'object' || !cond.key) return true;
  const v = values?.[cond.key];
  if (Object.prototype.hasOwnProperty.call(cond, 'equals')) return v === cond.equals || String(v) === String(cond.equals);
  if (Object.prototype.hasOwnProperty.call(cond, 'notEquals')) return v !== cond.notEquals && String(v) !== String(cond.notEquals);
  if (cond.truthy) return Boolean(v);
  return true;
}

function normalizePriorityList(raw, fallback) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = null; }
  }
  if (!Array.isArray(list)) {
    list = Array.isArray(fallback) ? fallback : [];
  }
  return list
    .map((item, idx) => {
      if (typeof item === 'string') {
        const name = item.trim();
        return name ? { id: `p_${idx}_${name}`, name, enabled: true } : null;
      }
      if (!item || typeof item !== 'object') return null;
      const name = String(item.name || item.label || item.id || '').trim();
      if (!name) return null;
      return {
        id: String(item.id || `p_${idx}_${name}`),
        name,
        enabled: item.enabled !== false,
        ...(item.asset ? { asset: String(item.asset) } : {}),
        ...(item.tag ? { tag: String(item.tag) } : {}),
      };
    })
    .filter(Boolean);
}

function normalizeStrategyList(raw, fallback) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = null; }
  }
  if (!Array.isArray(list)) {
    list = Array.isArray(fallback) ? fallback : [];
  }
  return list
    .map((item, idx) => {
      if (typeof item === 'string') {
        const name = item.trim();
        return name ? {
          id: `s_${idx}_${name}`,
          name,
          enabled: true,
          ...strategyValues(),
        } : null;
      }
      if (!item || typeof item !== 'object') return null;
      const name = String(item.name || item.label || item.id || '').trim();
      if (!name) return null;
      return {
        id: String(item.id || `s_${idx}_${name}`),
        name,
        enabled: item.enabled !== false,
        ...strategyValues(item),
        ...(item.asset ? { asset: String(item.asset) } : {}),
        ...(item.category ? { category: String(item.category) } : {}),
      };
    })
    .filter(Boolean);
}

function planRows(raw, schema = null) {
  let list = raw;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch { list = null; }
  }
  const fallback = schema && Array.isArray(schema.default) ? schema.default : [];
  return Array.isArray(list) ? list : fallback;
}

function normalizePlanList(raw, schema = null) {
  const list = planRows(raw, schema);
  const cols = Array.isArray(schema?.columns) ? schema.columns : [];
  return list
    .map((item, idx) => {
      if (typeof item === 'string') {
        const name = item.trim();
        if (!name) return null;
        const base = { id: `plan_${idx}_${name}`, name, enabled: true };
        for (const col of cols) {
          if (!col?.key) continue;
          if (col.type === 'number') base[col.key] = num(col.default, 0);
          else if (col.type === 'boolean') base[col.key] = boolean(col.default, false);
          else base[col.key] = col.default !== undefined ? col.default : '';
        }
        return base;
      }
      if (!item || typeof item !== 'object') return null;
      const name = String(item.name || item.label || item.path || item.id || '').trim();
      if (!name) return null;
      const out = {
        ...item,
        id: String(item.id || item.path || `plan_${idx}_${name}`),
        name,
        enabled: item.enabled !== false,
      };
      for (const col of cols) {
        if (!col?.key) continue;
        const k = col.key;
        const v = item[k] !== undefined ? item[k] : col.default;
        if (col.type === 'number') {
          let n = num(v, num(col.default, 0));
          if (col.min !== undefined && col.min !== null && col.min !== '') n = Math.max(Number(col.min), n);
          if (col.max !== undefined && col.max !== null && col.max !== '') n = Math.min(Number(col.max), n);
          out[k] = n;
        } else if (col.type === 'boolean') {
          out[k] = boolean(v, boolean(col.default, false));
        } else if (col.type === 'select') {
          const choices = Array.isArray(col.choices) ? col.choices : [];
          const hit = choices.find((c) => c && (c.value === v || String(c.value) === String(v)));
          if (hit) {
            out[k] = hit.value;
          } else if (choices.length > 0 && !col.dynamicChoices) {
            out[k] = col.default !== undefined ? col.default : (choices[0]?.value ?? '');
          } else {
            out[k] = v !== undefined && v !== null ? v : (col.default ?? '');
          }
        } else if (v !== undefined) {
          out[k] = String(v);
        }
      }
      return out;
    })
    .filter(Boolean);
}

function coerceOptionValue(schema, raw) {
  if (raw === undefined) raw = schema.default;
  const t = schema.type || 'string';
  if (t === 'number') {
    let v = num(raw, num(schema.default, 0));
    if (schema.min !== null && schema.min !== undefined && schema.min !== '') v = Math.max(Number(schema.min), v);
    if (schema.max !== null && schema.max !== undefined && schema.max !== '') v = Math.min(Number(schema.max), v);
    return v;
  }
  if (t === 'boolean') {
    return boolean(raw, boolean(schema.default, false));
  }
  if (t === 'select') {
    const choices = Array.isArray(schema.choices) ? schema.choices : [];
    const hit = choices.find((c) => c && (c.value === raw || String(c.value) === String(raw)));
    if (hit) return hit.value;
    if (raw !== undefined && raw !== null && raw !== '') return raw;
    return schema.default !== undefined ? schema.default : (choices[0]?.value ?? '');
  }
  if (t === 'priority_list') {
    return normalizePriorityList(raw, schema.default);
  }
  if (t === 'strategy_list') {
    return normalizeStrategyList(raw, schema.default);
  }
  if (t === 'plan_list') {
    return normalizePlanList(raw, schema);
  }
  return raw === null || raw === undefined ? text(schema.default, '') : String(raw);
}

function resolveSchemaValues(schemas, saved, overrides = null) {
  const out = {};
  const list = Array.isArray(schemas) ? schemas : [];
  const baseSaved = (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
  const ov = (overrides && typeof overrides === 'object' && !Array.isArray(overrides)) ? overrides : {};

  // First include any extra overrides/saved keys so ad-hoc keys also pass through
  for (const [k, v] of Object.entries(baseSaved)) out[k] = v;
  for (const [k, v] of Object.entries(ov)) {
    if (v !== undefined) out[k] = v;
  }

  for (const schema of list) {
    if (!schema || !schema.key) continue;
    const key = String(schema.key).trim();
    if (!key) continue;
    let raw;
    if (Object.prototype.hasOwnProperty.call(ov, key) && ov[key] !== undefined) raw = ov[key];
    else if (Object.prototype.hasOwnProperty.call(baseSaved, key) && baseSaved[key] !== undefined) raw = baseSaved[key];
    else raw = schema.default;
    out[key] = coerceOptionValue(schema, raw);
  }
  return out;
}

function effectiveOptions(flow, overrides = null) {
  return resolveSchemaValues(flow?.options, flow?.option_values, overrides);
}

function effectiveParams(flow, overrides = null) {
  return resolveSchemaValues(flow?.params, flow?.param_values, overrides);
}

function splitOverrides(flow, overrides = null) {
  const optionOverrides = {};
  const paramOverrides = {};
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return { optionOverrides, paramOverrides };
  }
  const optKeys = new Set((Array.isArray(flow?.options) ? flow.options : []).map((o) => String(o?.key || '').trim()).filter(Boolean));
  const paramKeys = new Set((Array.isArray(flow?.params) ? flow.params : []).map((p) => String(p?.key || '').trim()).filter(Boolean));

  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) continue;
    const inOpt = optKeys.has(k);
    const inParam = paramKeys.has(k);
    if (inOpt && !inParam) optionOverrides[k] = v;
    else if (inParam && !inOpt) paramOverrides[k] = v;
    else {
      optionOverrides[k] = v;
      paramOverrides[k] = v;
    }
  }
  return { optionOverrides, paramOverrides };
}

const { rewriteConfigRef, reclassifyFlowConfig } = require('./config-tier');

module.exports = {
  VALID_OPTION_TYPES,
  assetThumbnailUrl,
  evalShowIf,
  normalizePriorityList,
  normalizeStrategyList,
  planRows,
  normalizePlanList,
  coerceOptionValue,
  effectiveOptions,
  effectiveParams,
  splitOverrides,
  rewriteConfigRef,
  reclassifyFlowConfig,
};
