'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { registerCustomNode, unregisterCustomNode } = require('../shared/nodes');
const { validateUserCode } = require('../engine/sandbox');
const { nowIso } = require('../shared/util');

function normalizeSlug(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/^custom\./, '').replace(/[^a-z0-9_]/g, '_');
  if (!s || !/^[a-z][a-z0-9_]{1,48}$/.test(s)) {
    throw new Error('自定义节点标识需以小写字母开头，仅含小写字母、数字和下划线（长度 2–49）');
  }
  return s;
}

function createCustomNodeStore(dataDir, { register = true } = {}) {
  const DIR = path.join(path.resolve(dataDir), 'custom-nodes');

  function ensureDir() {
    fs.mkdirSync(DIR, { recursive: true });
  }

  function filePathFor(typeOrSlug) {
    const slug = normalizeSlug(typeOrSlug);
    return { slug, type: `custom.${slug}`, fp: path.join(DIR, `${slug}.json`) };
  }

  function list() {
    ensureDir();
    const out = [];
    for (const name of fs.readdirSync(DIR)) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
        if (raw && raw.type) out.push(raw);
      } catch { /* ignore broken file */ }
    }
    out.sort((a, b) => String(a.title || a.type).localeCompare(String(b.title || b.type), 'zh-CN'));
    return out;
  }

  function loadAll() {
    const items = list();
    for (const def of items) {
      try { registerCustomNode(def); } catch { /* ignore invalid */ }
    }
    return items;
  }

  function get(typeOrSlug) {
    try {
      const { fp } = filePathFor(typeOrSlug);
      if (!fs.existsSync(fp)) return null;
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch {
      return null;
    }
  }

  function save(def) {
    if (!def || typeof def !== 'object') throw new Error('自定义节点定义无效');
    ensureDir();
    const { type, fp } = filePathFor(def.type || def.slug || '');
    const code = String(def.code || '');
    const syntax = validateUserCode(code, 'async');
    if (!syntax.ok) {
      const err = new Error(`代码语法错误${syntax.line ? ` (第 ${syntax.line} 行)` : ''}：${syntax.error}`);
      err.status = 400;
      throw err;
    }

    const existing = fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, 'utf8')) : null;
    const ts = nowIso();
    const payload = {
      type,
      title: String(def.title || type).trim(),
      category: String(def.category || '自定义节点').trim() || '自定义节点',
      description: String(def.description || ''),
      icon: String(def.icon || 'code-2'),
      color: String(def.color || '#ec4899'),
      execInput: def.execInput !== false,
      execOutputs: Array.isArray(def.execOutputs)
        ? def.execOutputs.filter((p) => p && p.id).map((p) => ({ id: String(p.id).trim(), label: String(p.label || p.id).trim() }))
        : (def.execInput === false ? [] : [{ id: 'then', label: '完成' }, { id: 'failed', label: '失败' }]),
      dataInputs: Array.isArray(def.dataInputs)
        ? def.dataInputs.filter((p) => p && p.id).map((p) => ({
          id: String(p.id).trim(), label: String(p.label || p.id).trim(),
          type: String(p.type || 'any'), default: p.default ?? null,
        }))
        : [],
      dataOutputs: Array.isArray(def.dataOutputs)
        ? def.dataOutputs.filter((p) => p && p.id).map((p) => ({
          id: String(p.id).trim(), label: String(p.label || p.id).trim(),
          type: String(p.type || 'any'),
        }))
        : [],
      props: Array.isArray(def.props)
        ? def.props.filter((p) => p && p.id).map((p) => ({
          id: String(p.id).trim(), label: String(p.label || p.id).trim(),
          type: String(p.type || 'text'), default: p.default ?? '',
          options: Array.isArray(p.options) ? p.options : [],
          help: String(p.help || ''),
        }))
        : [],
      longRunning: Boolean(def.longRunning),
      code,
      created_at: existing?.created_at || ts,
      updated_at: ts,
    };

    if (register) registerCustomNode(payload);
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    return payload;
  }

  function remove(typeOrSlug) {
    const { type, fp } = filePathFor(typeOrSlug);
    unregisterCustomNode(type);
    if (!fs.existsSync(fp)) return false;
    fs.unlinkSync(fp);
    return true;
  }

  return {
    DIR,
    loadAll,
    list,
    get,
    save,
    delete: remove,
  };
}

module.exports = { createCustomNodeStore, normalizeSlug };
