'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nowIso, newId } = require('../shared/util');
const { cleanFolder } = require('../shared/flow');

const VALID_PROJECT_KINDS = new Set(['game', 'app', 'global', 'tools']);
const BUILTIN_IDS = new Set(['global', 'tools']);
const VALID_KNOWLEDGE_CATEGORIES = new Set(['controls', 'mechanics', 'ui_quirks', 'timing', 'pitfalls', 'workflow', 'strategy']);
const VALID_KNOWLEDGE_VERIFICATIONS = new Set(['verified_user', 'verified_doc', 'verified_probe', 'hypothesis']);

function normalizeKnowledgeItem(raw) {
  const it = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const title = String(it.title || '').trim();
  const detail = String(it.detail || '').trim();
  if (!title && !detail) return null;
  const cat = String(it.category || 'controls').trim().toLowerCase();
  const source = String(it.source || 'user').trim() || 'user';
  const rawVer = String(it.verification || '').trim().toLowerCase();
  const defaultVer = source === 'user' ? 'verified_user' : 'hypothesis';
  const verification = VALID_KNOWLEDGE_VERIFICATIONS.has(rawVer) ? rawVer : defaultVer;
  const evidence = String(it.evidence || '').trim();
  return {
    id: String(it.id || '').trim() || newId('kn_'),
    category: VALID_KNOWLEDGE_CATEGORIES.has(cat) ? cat : 'pitfalls',
    title: title || detail.slice(0, 48),
    detail: detail || title,
    source, // 'user' | 'agent' | 'live_debug' | 'probe' | 'demo'
    verification, // 'verified_user' | 'verified_doc' | 'verified_probe' | 'hypothesis'
    ...(evidence ? { evidence } : {}),
    updated_at: String(it.updated_at || nowIso()),
  };
}

function normalizeKnowledgeList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seenIds = new Set();
  for (const raw of list) {
    const item = normalizeKnowledgeItem(raw);
    if (!item) continue;
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    out.push(item);
    if (out.length >= 120) break;
  }
  return out;
}

function builtinProjects() {
  const ts = nowIso();
  return [
    {
      id: 'global',
      name: '全局通用',
      kind: 'global',
      description: '跨游戏通用的任务流与示例模板',
      icon: 'globe',
      color: '#38bdf8',
      window_title: '',
      folders: [],
      order: 900,
      created_at: ts,
      updated_at: ts,
    },
    {
      id: 'tools',
      name: '工具箱',
      kind: 'tools',
      description: '通用工具、探针与可复用辅助子流程',
      icon: 'wrench',
      color: '#94a3b8',
      window_title: '',
      folders: [],
      order: 910,
      created_at: ts,
      updated_at: ts,
    },
  ];
}

function slugifyId(name) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return slug || newId('proj_');
}

function normalizeProject(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  const ts = nowIso();
  const id = String(p.id || '').trim() || slugifyId(p.name);
  const kind = VALID_PROJECT_KINDS.has(p.kind) ? p.kind : (id === 'global' ? 'global' : (id === 'tools' ? 'tools' : 'game'));
  const folders = Array.isArray(p.folders)
    ? [...new Set(p.folders.map((f) => cleanFolder(f)).filter(Boolean))]
    : [];
  return {
    id,
    name: String(p.name || id),
    kind,
    description: String(p.description || ''),
    icon: String(p.icon || (kind === 'game' ? 'gamepad-2' : (kind === 'tools' ? 'wrench' : (kind === 'global' ? 'globe' : 'app-window')))),
    color: String(p.color || (kind === 'game' ? '#7c5cff' : (kind === 'tools' ? '#94a3b8' : '#38bdf8'))),
    window_title: String(p.window_title || ''),
    folders,
    knowledge: normalizeKnowledgeList(p.knowledge),
    order: Number.isFinite(Number(p.order)) ? Number(p.order) : 100,
    created_at: p.created_at || ts,
    updated_at: p.updated_at || ts,
  };
}

function createProjectStore(dataDir) {
  const DATA_DIR = path.resolve(dataDir);
  const FILE_PATH = path.join(DATA_DIR, 'projects.json');

  function ensureDir() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  function writeAll(projects) {
    ensureDir();
    const payload = { version: 2, projects };
    const tmp = `${FILE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, FILE_PATH);
  }

  function loadRaw() {
    ensureDir();
    let list = [];
    let dirty = false;
    if (fs.existsSync(FILE_PATH)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(FILE_PATH, 'utf8'));
        if (parsed && Array.isArray(parsed.projects)) {
          list = parsed.projects.map(normalizeProject);
        } else {
          dirty = true;
        }
      } catch {
        dirty = true;
      }
    } else {
      dirty = true;
    }

    const byId = new Map(list.map((p) => [p.id, p]));
    for (const def of builtinProjects()) {
      if (!byId.has(def.id)) {
        list.push(def);
        byId.set(def.id, def);
        dirty = true;
      }
    }

    list.sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, 'zh-CN'));
    if (dirty) writeAll(list);
    return list;
  }

  function list() {
    return loadRaw();
  }

  function get(id) {
    const target = String(id || '').trim();
    return loadRaw().find((p) => p.id === target) || null;
  }

  function create(payload = {}) {
    const projects = loadRaw();
    const name = String(payload.name || '').trim();
    if (!name) throw new Error('项目名称不能为空');
    let id = String(payload.id || '').trim().replace(/[^A-Za-z0-9_-]/g, '');
    if (!id) id = slugifyId(name);
    if (projects.some((p) => p.id === id)) {
      id = `${id}_${Math.random().toString(16).slice(2, 6)}`;
    }
    const nonBuiltins = projects.filter((p) => !BUILTIN_IDS.has(p.id));
    const maxOrder = nonBuiltins.reduce((m, p) => Math.max(m, p.order || 0), 0);
    const ts = nowIso();
    const project = normalizeProject({
      ...payload,
      id,
      name,
      kind: VALID_PROJECT_KINDS.has(payload.kind) && !BUILTIN_IDS.has(payload.kind) ? payload.kind : 'game',
      order: payload.order !== undefined ? Number(payload.order) : maxOrder + 10,
      created_at: ts,
      updated_at: ts,
    });
    projects.push(project);
    projects.sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, 'zh-CN'));
    writeAll(projects);
    return project;
  }

  function update(id, patch = {}) {
    const projects = loadRaw();
    const idx = projects.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    const cur = projects[idx];
    const next = normalizeProject({
      ...cur,
      ...patch,
      id: cur.id,
      kind: BUILTIN_IDS.has(cur.id) ? cur.kind : (patch.kind ?? cur.kind),
      created_at: cur.created_at,
      updated_at: nowIso(),
    });
    projects[idx] = next;
    projects.sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, 'zh-CN'));
    writeAll(projects);
    return next;
  }

  function remove(id) {
    if (BUILTIN_IDS.has(id)) {
      const err = new Error('内置项目（全局通用 / 工具箱）不可删除');
      err.status = 400;
      throw err;
    }
    const projects = loadRaw();
    const next = projects.filter((p) => p.id !== id);
    if (next.length === projects.length) return false;
    writeAll(next);
    return true;
  }

  function ensureFolder(projectId, folder) {
    const clean = cleanFolder(folder);
    if (!clean) return;
    const proj = get(projectId);
    if (!proj) return;
    if (!proj.folders.includes(clean)) {
      update(projectId, { folders: [...proj.folders, clean] });
    }
  }

  function listKnowledge(projectId, { category = '', verification = '' } = {}) {
    const proj = get(projectId);
    if (!proj) return null;
    const cat = String(category || '').trim().toLowerCase();
    const ver = String(verification || '').trim().toLowerCase();
    let items = Array.isArray(proj.knowledge) ? proj.knowledge : [];
    if (cat) items = items.filter((it) => it.category === cat);
    if (ver) items = items.filter((it) => it.verification === ver);
    return items;
  }

  function extractTopicTokens(textStr) {
    const s = String(textStr || '').toLowerCase();
    const tokens = new Set();
    const enMatches = s.match(/[a-z0-9_]{2,}/g) || [];
    for (const w of enMatches) tokens.add(w);
    const zhSeqs = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const seq of zhSeqs) {
      for (let i = 0; i < seq.length - 1; i += 1) {
        tokens.add(seq.slice(i, i + 2));
      }
    }
    return tokens;
  }

  function upsertKnowledge(projectId, payload = {}) {
    const projects = loadRaw();
    const idx = projects.findIndex((p) => p.id === projectId);
    if (idx < 0) return null;
    const item = normalizeKnowledgeItem({ ...payload, updated_at: nowIso() });
    if (!item) throw new Error('知识条目必须包含 title 或 detail');
    const cur = projects[idx];
    let list = Array.isArray(cur.knowledge) ? [...cur.knowledge] : [];

    // GAP-57: Optional `supersedes` list removes outdated/overridden hypothesis entries atomically
    const supersedes = Array.isArray(payload.supersedes)
      ? payload.supersedes.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const removedSuperseded = [];
    if (supersedes.length > 0) {
      const supSet = new Set(supersedes);
      list = list.filter((x) => {
        if (supSet.has(x.id)) {
          removedSuperseded.push(x.id);
          return false;
        }
        return true;
      });
    }

    const byId = payload.id ? list.findIndex((x) => x.id === String(payload.id).trim()) : -1;
    const byTitle = byId < 0
      ? list.findIndex((x) => x.title.toLowerCase() === item.title.toLowerCase())
      : -1;
    const matchIdx = byId >= 0 ? byId : byTitle;
    let savedItem = item;
    if (matchIdx >= 0) {
      savedItem = { ...item, id: list[matchIdx].id };
      list[matchIdx] = savedItem;
    } else {
      list.push(savedItem);
    }

    // Detect potential conflicts with remaining unverified hypotheses (or same-category items)
    const potentialConflicts = [];
    const newTokens = extractTopicTokens(`${savedItem.title} ${savedItem.detail}`);
    if (newTokens.size >= 2) {
      for (const other of list) {
        if (other.id === savedItem.id) continue;
        const isHypothesis = other.verification === 'hypothesis';
        const isNewVerified = String(savedItem.verification || '').startsWith('verified_');
        if (!isHypothesis && other.category !== savedItem.category) continue;
        const oTokens = extractTopicTokens(`${other.title} ${other.detail}`);
        let overlap = 0;
        const shared = [];
        for (const t of newTokens) {
          if (oTokens.has(t)) {
            overlap += 1;
            if (shared.length < 6) shared.push(t);
          }
        }
        const minSize = Math.max(1, Math.min(newTokens.size, oTokens.size));
        const ratio = overlap / minSize;
        if ((overlap >= 3 && ratio >= 0.25) || (isNewVerified && isHypothesis && overlap >= 2 && ratio >= 0.18)) {
          potentialConflicts.push({
            id: other.id,
            title: other.title,
            verification: other.verification,
            shared_tokens: shared,
            suggestion: isNewVerified && isHypothesis
              ? '该旧条目为待核实假设，建议核对后传入 supersedes 替换或删除，并同步检查任务流中是否残留旧规则'
              : '存在主题重叠，请确认两者无策略冲突',
          });
        }
      }
    }

    projects[idx] = normalizeProject({ ...cur, knowledge: list, updated_at: nowIso() });
    writeAll(projects);
    return {
      item: savedItem,
      knowledge: projects[idx].knowledge,
      project: projects[idx],
      removed_superseded: removedSuperseded,
      potential_conflicts: potentialConflicts,
    };
  }

  function deleteKnowledge(projectId, itemId) {
    const projects = loadRaw();
    const idx = projects.findIndex((p) => p.id === projectId);
    if (idx < 0) return null;
    const cur = projects[idx];
    const before = Array.isArray(cur.knowledge) ? cur.knowledge : [];
    const next = before.filter((x) => x.id !== String(itemId || '').trim());
    if (next.length === before.length) return { deleted: false, knowledge: before };
    projects[idx] = normalizeProject({ ...cur, knowledge: next, updated_at: nowIso() });
    writeAll(projects);
    return { deleted: true, knowledge: projects[idx].knowledge, project: projects[idx] };
  }

  return {
    FILE_PATH,
    BUILTIN_IDS,
    list,
    get,
    create,
    update,
    delete: remove,
    ensureFolder,
    listKnowledge,
    upsertKnowledge,
    deleteKnowledge,
  };
}

module.exports = {
  createProjectStore,
  BUILTIN_IDS,
  VALID_PROJECT_KINDS,
  VALID_KNOWLEDGE_CATEGORIES,
  VALID_KNOWLEDGE_VERIFICATIONS,
  normalizeKnowledgeItem,
  normalizeKnowledgeList,
};
