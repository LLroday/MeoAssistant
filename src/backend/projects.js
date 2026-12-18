'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nowIso, newId } = require('../shared/util');
const { cleanFolder } = require('../shared/flow');
const {
  createKnowledgeStore,
  VALID_KNOWLEDGE_CATEGORIES,
  VALID_KNOWLEDGE_VERIFICATIONS,
  normalizeKnowledgeItem,
  normalizeKnowledgeList,
} = require('./knowledge-store');

const VALID_PROJECT_KINDS = new Set(['game', 'app', 'global', 'tools']);
const BUILTIN_IDS = new Set(['global', 'tools']);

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
    order: Number.isFinite(Number(p.order)) ? Number(p.order) : 100,
    created_at: p.created_at || ts,
    updated_at: p.updated_at || ts,
  };
}

function createProjectStore(dataDir) {
  const DATA_DIR = path.resolve(dataDir);
  const FILE_PATH = path.join(DATA_DIR, 'projects.json');
  const knowledgeStore = createKnowledgeStore(DATA_DIR);

  function ensureDir() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  function writeAll(projects) {
    ensureDir();
    const cleaned = projects.map((p) => {
      const { knowledge, knowledge_count, knowledge_health, flow_count, ...rest } = p;
      return rest;
    });
    const payload = { version: 3, projects: cleaned };
    const tmp = `${FILE_PATH}.tmp.${process.pid}.${Date.now()}`;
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
          for (const rawProj of parsed.projects) {
            const norm = normalizeProject(rawProj);
            // GAP-123: Seamlessly migrate legacy inline projects.json knowledge arrays into data/knowledge/<project>.json
            if (Array.isArray(rawProj?.knowledge) && rawProj.knowledge.length > 0) {
              knowledgeStore.migrateFromLegacy(norm.id, rawProj.knowledge);
              dirty = true;
            } else if (rawProj && Object.prototype.hasOwnProperty.call(rawProj, 'knowledge')) {
              dirty = true;
            }
            list.push(norm);
          }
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

  function enrichLight(proj) {
    const health = knowledgeStore.health(proj.id);
    return {
      ...proj,
      knowledge_count: health.total,
      knowledge_health: {
        total: health.total,
        verified_count: health.verified_count,
        hypothesis_count: health.hypothesis_count,
        locked_count: health.locked_count,
        pending_proposals_count: health.pending_proposals_count,
        corrupted_count: health.corrupted_count,
        linked_count: health.linked_count,
      },
    };
  }

  function list() {
    return loadRaw().map(enrichLight);
  }

  function get(id) {
    const target = String(id || '').trim();
    const proj = loadRaw().find((p) => p.id === target) || null;
    if (!proj) return null;
    const knowledge = knowledgeStore.list(proj.id);
    const enriched = enrichLight(proj);
    return { ...enriched, knowledge };
  }

  function hasProject(id) {
    const target = String(id || '').trim();
    return loadRaw().some((p) => p.id === target);
  }

  function touchProject(id) {
    const projects = loadRaw();
    const idx = projects.findIndex((p) => p.id === id);
    if (idx < 0) return null;
    projects[idx] = { ...projects[idx], updated_at: nowIso() };
    writeAll(projects);
    return projects[idx];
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
    if (Array.isArray(payload.knowledge) && payload.knowledge.length > 0) {
      knowledgeStore.migrateFromLegacy(project.id, payload.knowledge);
    }
    projects.push(project);
    projects.sort((a, b) => (a.order - b.order) || a.name.localeCompare(b.name, 'zh-CN'));
    writeAll(projects);
    return enrichLight(project);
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
    return enrichLight(next);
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
    const proj = loadRaw().find((p) => p.id === projectId);
    if (!proj) return;
    if (!proj.folders.includes(clean)) {
      update(projectId, { folders: [...proj.folders, clean] });
    }
  }

  function listKnowledge(projectId, opts = {}) {
    if (!hasProject(projectId)) return null;
    return knowledgeStore.list(projectId, opts);
  }

  function getKnowledgeByIds(projectId, ids) {
    if (!hasProject(projectId)) return null;
    return knowledgeStore.getByIds(projectId, ids);
  }

  function searchKnowledge(projectId, opts = {}) {
    if (!hasProject(projectId)) return null;
    return knowledgeStore.search(projectId, opts);
  }

  function upsertKnowledge(projectId, payload = {}, opts = {}) {
    if (!hasProject(projectId)) return null;
    const res = knowledgeStore.upsert(projectId, payload, opts);
    const project = touchProject(projectId);
    return { ...res, project: project ? enrichLight(project) : null };
  }

  function deleteKnowledge(projectId, itemId, opts = {}) {
    if (!hasProject(projectId)) return null;
    const res = knowledgeStore.delete(projectId, itemId, opts);
    const project = res.deleted ? touchProject(projectId) : null;
    return { ...res, project: project ? enrichLight(project) : null };
  }

  function resolveKnowledgeProposal(projectId, itemId, proposalId, action = 'accept') {
    if (!hasProject(projectId)) return null;
    const res = knowledgeStore.resolveProposal(projectId, itemId, proposalId, action);
    if (res?.ok) touchProject(projectId);
    return res;
  }

  function saveKnowledgeMedia(projectId, payload = {}) {
    if (!hasProject(projectId)) return null;
    return knowledgeStore.saveMediaBase64(projectId, payload);
  }

  function exportKnowledgeMarkdown(projectId) {
    const proj = loadRaw().find((p) => p.id === projectId);
    if (!proj) return null;
    return knowledgeStore.exportMarkdown(projectId, proj);
  }

  function importKnowledgeMarkdown(projectId, markdownText, opts = {}) {
    if (!hasProject(projectId)) return null;
    const res = knowledgeStore.importMarkdown(projectId, markdownText, opts);
    touchProject(projectId);
    return res;
  }

  function knowledgeHealth(projectId) {
    if (!hasProject(projectId)) return null;
    return knowledgeStore.health(projectId);
  }

  function knowledgeTags(projectId) {
    if (!hasProject(projectId)) return null;
    return knowledgeStore.allTags(projectId);
  }

  return {
    FILE_PATH,
    KNOWLEDGE_DIR: knowledgeStore.KNOWLEDGE_DIR,
    knowledgeStore,
    BUILTIN_IDS,
    list,
    get,
    create,
    update,
    delete: remove,
    ensureFolder,
    listKnowledge,
    getKnowledgeByIds,
    searchKnowledge,
    upsertKnowledge,
    deleteKnowledge,
    resolveKnowledgeProposal,
    saveKnowledgeMedia,
    exportKnowledgeMarkdown,
    importKnowledgeMarkdown,
    knowledgeHealth,
    knowledgeTags,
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
