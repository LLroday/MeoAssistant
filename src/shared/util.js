'use strict';

function num(v, def = 0) {
  if (v === null || v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function integer(v, def = 0) {
  const n = Math.trunc(num(v, def));
  return Number.isFinite(n) ? n : def;
}

function boolean(v, def = false) {
  if (v === null || v === undefined || v === '') return def;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  return ['1', 'true', 'yes', 'y', 'on', '是', '真', '通过'].includes(s);
}

function text(v, def = '') {
  if (v === null || v === undefined) return def;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return String(v);
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function nowIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function randomHex(n = 12) {
  let out = '';
  const chars = '0123456789abcdef';
  for (let i = 0; i < n; i += 1) out += chars[Math.floor(Math.random() * 16)];
  return out;
}

function newId(prefix) {
  return `${prefix}${randomHex(10)}`;
}

function safeName(name, defaultExt = '.png') {
  let base = String(name || '').trim();
  base = base.replace(/[^0-9A-Za-z_\-\u4e00-\u9fa5.]+/g, '_');
  base = base.replace(/^[._]+|[._]+$/g, '');
  if (!base) base = `asset_${Date.now()}`;
  if (!/\.[A-Za-z0-9]+$/.test(base)) base += defaultExt;
  return base.slice(0, 120);
}

// Asset lookups must not silently turn a path or typo into a different stored name.
function isAssetName(name) {
  return typeof name === 'string' && name.length > 0 && safeName(name, '') === name;
}

/** 解析 "x,y,w,h" / {x,y,w,h} / [x,y,w,h]，裁剪到图像范围。 */
function parseRegion(value, width, height) {
  let x = 0, y = 0, w = width, h = height;
  if (value) {
    try {
      if (typeof value === 'object' && !Array.isArray(value)) {
        x = Math.trunc(num(value.x, 0));
        y = Math.trunc(num(value.y, 0));
        w = Math.trunc(num(value.w, width));
        h = Math.trunc(num(value.h, height));
      } else if (Array.isArray(value) && value.length >= 4) {
        [x, y, w, h] = value.slice(0, 4).map((v) => Math.trunc(num(v, 0)));
      } else if (typeof value === 'string' && value.trim()) {
        const parts = value.trim().split(/[,\s]+/).filter(Boolean);
        if (parts.length >= 4) {
          x = Math.trunc(num(parts[0], 0));
          y = Math.trunc(num(parts[1], 0));
          w = Math.trunc(num(parts[2], width));
          h = Math.trunc(num(parts[3], height));
        }
      }
    } catch {
      x = 0; y = 0; w = width; h = height;
    }
  }
  x = clamp(x, 0, Math.max(0, width - 1));
  y = clamp(y, 0, Math.max(0, height - 1));
  w = clamp(w, 1, width - x);
  h = clamp(h, 1, height - y);
  return { x, y, w, h };
}

function renderTemplate(template, vars, opts = {}, params = {}) {
  const src = String(template || '');
  if (!src.includes('{')) return src;
  const { evaluate } = require('./expr');
  const v = vars || {};
  const o = opts || {};
  const p = params || {};
  const scope = { ...v, vars: v, opt: o, param: p };
  // 1. Inline expressions {= ... }
  let out = src.replace(/\{=\s*([^}]+?)\s*\}/g, (m, expr) => {
    try {
      const val = evaluate(expr, scope);
      return val === null || val === undefined ? '' : text(val);
    } catch {
      return m;
    }
  });
  // 2. Option placeholders {opt.key}
  out = out.replace(/\{opt\.([^\W\d][\w\u4e00-\u9fa5]*)\}/gu, (m, key) => {
    if (Object.prototype.hasOwnProperty.call(o, key)) return text(o[key]);
    if (Object.prototype.hasOwnProperty.call(p, key)) return text(p[key]);
    return m;
  });
  // 3. Flow parameter placeholders {param.key}
  out = out.replace(/\{param\.([^\W\d][\w\u4e00-\u9fa5]*)\}/gu, (m, key) => {
    if (Object.prototype.hasOwnProperty.call(p, key)) return text(p[key]);
    if (Object.prototype.hasOwnProperty.call(o, key)) return text(o[key]);
    return m;
  });
  // 4. Variable placeholders {name}
  out = out.replace(/\{([^\W\d][\w\u4e00-\u9fa5]*)\}/gu, (m, key) => {
    if (Object.prototype.hasOwnProperty.call(v, key)) return text(v[key]);
    return m;
  });
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 把任意值裁剪成可序列化、可广播的体积。 */
function safeValue(obj, depth = 0) {
  if (depth > 6) return String(obj).slice(0, 200);
  if (obj === null || typeof obj === 'boolean' || typeof obj === 'number') return obj;
  if (typeof obj === 'string') return obj.length <= 20000 ? obj : `${obj.slice(0, 20000)}…`;
  if (Array.isArray(obj)) return obj.slice(0, 200).map((v) => safeValue(v, depth + 1));
  if (typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj).slice(0, 80)) out[String(k)] = safeValue(v, depth + 1);
    return out;
  }
  return String(obj).slice(0, 1000);
}

function trimValue(value, n = 200) {
  if (typeof value === 'string') return value.length <= n ? value : `${value.slice(0, n)}…`;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => trimValue(v, n));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) out[k] = trimValue(v, n);
    return out;
  }
  return value;
}

function stripFences(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  return s;
}

function extractJson(raw) {
  const s = stripFences(raw);
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const obj = JSON.parse(s.slice(start, end + 1));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

module.exports = {
  num, integer, boolean, text, clamp, nowIso, newId, safeName, isAssetName, parseRegion,
  renderTemplate, sleep, safeValue, trimValue, stripFences, extractJson,
};
