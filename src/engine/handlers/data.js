'use strict';

const { NodeError, Result, ok } = require('../primitives');
const { num, integer, boolean, text, parseRegion, safeName, extractJson } = require('../../shared/util');
const { findText: matchText, extractNumber } = require('../ocr');
const {
  regionOf, regionToStr, fmtImageResult, coordsOf,
  focusIfNeeded, requireAsset, captureOrThrow, tryCapture, ocrCapture, evalVerify,
} = require('./common');

const HANDLERS = {};

/* ───────────────────────── 数据运算 ───────────────────────── */

HANDLERS['var.get'] = async (ctx, node, p) => {
  const name = text(p.name).trim();
  return new Result(null, {
    value: Object.prototype.hasOwnProperty.call(ctx.vars, name) ? ctx.vars[name] : null,
    exists: Object.prototype.hasOwnProperty.call(ctx.vars, name),
  });
};

HANDLERS['var.option'] = async (ctx, node, p) => {
  const key = text(p.key).trim();
  const opts = ctx.opts || {};
  const params = ctx.params || {};
  const value = Object.prototype.hasOwnProperty.call(opts, key)
    ? opts[key]
    : (Object.prototype.hasOwnProperty.call(params, key) ? params[key] : null);
  return new Result(null, { value });
};

HANDLERS['var.param'] = async (ctx, node, p) => {
  const key = text(p.key).trim();
  const params = ctx.params || {};
  const opts = ctx.opts || {};
  const value = Object.prototype.hasOwnProperty.call(params, key)
    ? params[key]
    : (Object.prototype.hasOwnProperty.call(opts, key) ? opts[key] : null);
  return new Result(null, { value });
};

function asNumber(v) {
  if (typeof v === 'boolean') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v ?? '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

HANDLERS['logic.compare'] = async (ctx, node, p, inputs) => {
  const a = inputs.a, b = inputs.b;
  const op = text(p.op, '==');
  const na = asNumber(a), nb = asNumber(b);
  let res;
  if (op === 'contains') res = text(a).includes(text(b));
  else if (op === 'starts') res = text(a).startsWith(text(b));
  else if (op === 'ends') res = text(a).endsWith(text(b));
  else if (na !== null && nb !== null) {
    res = { '==': na === nb, '!=': na !== nb, '>': na > nb, '>=': na >= nb, '<': na < nb, '<=': na <= nb }[op] || false;
  } else if (op === '==' || op === '!=') {
    res = (text(a) === text(b)) === (op === '==');
  } else {
    const sa = text(a), sb = text(b);
    res = { '>': sa > sb, '>=': sa >= sb, '<': sa < sb, '<=': sa <= sb }[op] || false;
  }
  return new Result(null, { result: !!res });
};

HANDLERS['logic.and'] = async (ctx, node, p, inputs) => new Result(null, { result: boolean(inputs.a) && boolean(inputs.b) });
HANDLERS['logic.or'] = async (ctx, node, p, inputs) => new Result(null, { result: boolean(inputs.a) || boolean(inputs.b) });
HANDLERS['logic.not'] = async (ctx, node, p, inputs) => new Result(null, { result: !boolean(inputs.value) });
HANDLERS['logic.bool'] = async (ctx, node, p) => new Result(null, { value: boolean(p.value, true) });
HANDLERS['math.number'] = async (ctx, node, p) => new Result(null, { value: num(p.value, 0) });

HANDLERS['math.calc'] = async (ctx, node, p, inputs) => {
  const a = num(inputs.a, 0), b = num(inputs.b, 0);
  const op = text(p.op, '+');
  let res = 0;
  try {
    if (op === '+') res = a + b;
    else if (op === '-') res = a - b;
    else if (op === '*') res = a * b;
    else if (op === '/') res = b ? a / b : 0;
    else if (op === '%') res = b ? a % b : 0;
    else if (op === 'min') res = Math.min(a, b);
    else if (op === 'max') res = Math.max(a, b);
    else if (op === 'pow') res = a ** b;
  } catch { res = 0; }
  return new Result(null, { result: res });
};

HANDLERS['math.random'] = async (ctx, node, p) => {
  let lo = num(p.min, 0), hi = num(p.max, 100);
  if (hi < lo) [lo, hi] = [hi, lo];
  const v = boolean(p.integer, true)
    ? Math.floor(Math.random() * (Math.floor(hi) - Math.floor(lo) + 1)) + Math.floor(lo)
    : Math.random() * (hi - lo) + lo;
  return new Result(null, { value: v });
};

HANDLERS['string.format'] = async (ctx, node, p, inputs) => {
  let out = text(p.template);
  out = out.replace('{0}', text(inputs.a)).replace('{1}', text(inputs.b)).replace('{2}', text(inputs.c));
  out = ctx.render(out);
  return new Result(null, { text: out });
};

HANDLERS['string.contains'] = async (ctx, node, p, inputs) => {
  let hay = text(inputs.text), needle = text(inputs.search);
  if (!boolean(p.caseSensitive)) { hay = hay.toLowerCase(); needle = needle.toLowerCase(); }
  return new Result(null, { result: hay.includes(needle) });
};

HANDLERS['string.replace'] = async (ctx, node, p, inputs) => {
  const src = text(inputs.text), old = text(inputs.search), neu = text(inputs.replace);
  if (!old) return new Result(null, { text: src });
  return new Result(null, {
    text: boolean(p.all, true) ? src.split(old).join(neu) : src.replace(old, neu),
  });
};

function strftime(fmt) {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const map = {
    '%Y': String(d.getFullYear()), '%y': pad(d.getFullYear() % 100),
    '%m': pad(d.getMonth() + 1), '%d': pad(d.getDate()),
    '%H': pad(d.getHours()), '%M': pad(d.getMinutes()), '%S': pad(d.getSeconds()),
    '%%': '%',
  };
  return String(fmt || '').replace(/%[YymdHMS%]/g, (m) => map[m] ?? m);
}

HANDLERS['time.now'] = async (ctx, node, p) => {
  const now = new Date();
  let formatted;
  try { formatted = strftime(text(p.format, '%Y-%m-%d %H:%M:%S')); }
  catch { formatted = now.toISOString(); }
  return new Result(null, { text: formatted, timestamp: Date.now() / 1000 });
};

HANDLERS['json.parse'] = async (ctx, node, p, inputs) => {
  try {
    return new Result(null, { value: JSON.parse(text(inputs.text)), ok: true });
  } catch {
    return new Result(null, { value: null, ok: false });
  }
};

HANDLERS['json.stringify'] = async (ctx, node, p, inputs) => {
  try {
    const v = boolean(p.pretty) ? JSON.stringify(inputs.value, null, 2) : JSON.stringify(inputs.value);
    return new Result(null, { text: v ?? 'null' });
  } catch {
    return new Result(null, { text: 'null' });
  }
};

HANDLERS['data.read_file'] = async (ctx, node, p, inputs) => {
  const rel = ctx.render(text(inputs.path || p.path)).trim();
  if (!rel || typeof ctx.host.readDataFile !== 'function') {
    return new Result(null, { found: false, text: '', json: null });
  }
  const content = ctx.host.readDataFile(rel);
  if (content === null || content === undefined) {
    return new Result(null, { found: false, text: '', json: null });
  }
  let parsed = null;
  try { parsed = JSON.parse(content); } catch { parsed = null; }
  return new Result(null, { found: true, text: String(content), json: parsed });
};

HANDLERS['data.write_file'] = async (ctx, node, p, inputs) => {
  const rel = ctx.render(text(inputs.path || p.path)).trim();
  if (!rel) throw new NodeError('写入路径不能为空');
  if (ctx.dryRun) return ok('then', { path: rel, bytes: 0 });
  if (typeof ctx.host.writeDataFile !== 'function') {
    return ok('failed', { path: '', bytes: 0, error: '宿主不支持 writeDataFile' });
  }
  const raw = inputs.content !== undefined && inputs.content !== null && inputs.content !== ''
    ? inputs.content
    : ctx.render(text(p.content, ''));
  try {
    const res = ctx.host.writeDataFile(rel, raw, { append: boolean(p.append, false) });
    return ok('then', { path: res?.path || rel, bytes: Number(res?.bytes || 0) });
  } catch (e) {
    ctx.log(`写入数据文件失败: ${e.message}`, 'error', node.id);
    return ok('failed', { path: '', bytes: 0, error: e.message });
  }
};

HANDLERS['data.emit_artifact'] = async (ctx, node, p, inputs) => {
  const title = ctx.render(text(inputs.title || p.title, '运行成果')).trim();
  const summary = ctx.render(text(inputs.summary || p.summary, '')).trim();
  const tags = text(p.tags, '').split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  const item = ctx.emitArtifact({
    kind: text(p.kind, 'record'),
    title,
    summary,
    data: inputs.data !== undefined ? inputs.data : null,
    tags,
  }, node.id);
  return ok('then', { id: item?.id || '' });
};

module.exports = HANDLERS;
