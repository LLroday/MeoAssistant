'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  VALID_KINDS, cleanFolder, newFlow, normalizeFlow, flowSummary, duplicateFlow, demoFlow, demoAiFlow,
} = require('../shared/flow');
const { nowIso, safeName } = require('../shared/util');
const { validate } = require('../shared/validation');

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'bmp', 'webp', 'gif']);
const MAX_HISTORY_PER_FLOW = 30;
const UI_SNAPSHOT_THROTTLE_MS = 5 * 60 * 1000;
const AI_SNAPSHOT_THROTTLE_MS = 60 * 1000;

function fileExt(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function mimeOf(name) {
  const ext = fileExt(name);
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'bmp') return 'image/bmp';
  return 'image/png';
}

function formatHistoryTs(d = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(d.getMilliseconds(), 3)}`;
}

function createStorage(dataDir, { projectStore = null } = {}) {
  const DATA_DIR = path.resolve(dataDir);
  const FLOWS_DIR = path.join(DATA_DIR, 'flows');
  const ASSETS_DIR = path.join(DATA_DIR, 'assets');
  const CAPTURES_DIR = path.join(DATA_DIR, 'captures');
  const HISTORY_DIR = path.join(DATA_DIR, 'history');
  const SEED_FILE = path.join(DATA_DIR, 'seeded.json');
  const lastSnapshotAt = new Map();

  function ensureDirs() {
    fs.mkdirSync(FLOWS_DIR, { recursive: true });
    fs.mkdirSync(ASSETS_DIR, { recursive: true });
    fs.mkdirSync(CAPTURES_DIR, { recursive: true });
    fs.mkdirSync(HISTORY_DIR, { recursive: true });
  }

  function cleanFlowId(flowId) {
    const clean = String(flowId || '').replace(/[^A-Za-z0-9_.-]/g, '');
    if (!clean) throw new Error('无效的任务流 ID');
    return clean;
  }

  function flowPath(flowId) {
    return path.join(FLOWS_DIR, `${cleanFlowId(flowId)}.json`);
  }

  function flowHistoryDir(flowId) {
    return path.join(HISTORY_DIR, cleanFlowId(flowId));
  }

  async function seedIfNeeded() {
    ensureDirs();
    if (fs.existsSync(SEED_FILE)) return;
    const existing = await listFlows();
    if (!existing.length) {
      await saveFlow(demoFlow());
      await saveFlow(demoAiFlow());
    }
    await fsp.writeFile(SEED_FILE, JSON.stringify({ seeded: true, at: nowIso() }, null, 2), 'utf8');
  }

  async function listFlows() {
    ensureDirs();
    const entries = await fsp.readdir(FLOWS_DIR, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const raw = await fsp.readFile(path.join(FLOWS_DIR, entry.name), 'utf8');
        const flow = normalizeFlow(JSON.parse(raw));
        items.push(flowSummary(flow, entry.name.replace(/\.json$/i, '')));
      } catch {
        // ignore broken json file
      }
    }
    items.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return items;
  }

  async function loadFlow(flowId) {
    ensureDirs();
    const fp = flowPath(flowId);
    try {
      const raw = await fsp.readFile(fp, 'utf8');
      return normalizeFlow(JSON.parse(raw));
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw e;
    }
  }

  async function maybeSnapshot(flowId, fp, opts = {}) {
    const { snapshot = false, reason = '', source = '' } = opts || {};
    let throttleMs = null;
    if (snapshot === true) {
      throttleMs = 0;
    } else if (snapshot === false && !source) {
      return null;
    } else if (source === 'ui') {
      throttleMs = UI_SNAPSHOT_THROTTLE_MS;
    } else if (source === 'ai' || source === 'tool') {
      throttleMs = AI_SNAPSHOT_THROTTLE_MS;
    } else if (source === 'supervisor' || source === 'restore') {
      throttleMs = 0;
    } else {
      return null;
    }

    if (!fs.existsSync(fp)) return null;
    const now = Date.now();
    const prevAt = lastSnapshotAt.get(flowId) || 0;
    if (throttleMs > 0 && now - prevAt < throttleMs) return null;

    try {
      const prevRaw = await fsp.readFile(fp, 'utf8');
      const prevFlow = JSON.parse(prevRaw);
      const hdir = flowHistoryDir(flowId);
      await fsp.mkdir(hdir, { recursive: true });
      let ts = formatHistoryTs(new Date(now));
      let outPath = path.join(hdir, `${ts}.json`);
      let bump = 0;
      while (fs.existsSync(outPath) && bump < 50) {
        bump += 1;
        ts = `${formatHistoryTs(new Date(now))}_${bump}`;
        outPath = path.join(hdir, `${ts}.json`);
      }
      const record = {
        ts,
        saved_at: nowIso(),
        reason: String(reason || (source === 'ui' ? '界面保存' : (source === 'ai' ? 'AI 修改' : '自动快照'))),
        flow: prevFlow,
      };
      await fsp.writeFile(outPath, JSON.stringify(record, null, 2), 'utf8');
      lastSnapshotAt.set(flowId, now);

      // Prune beyond MAX_HISTORY_PER_FLOW
      const files = (await fsp.readdir(hdir)).filter((f) => f.endsWith('.json')).sort();
      if (files.length > MAX_HISTORY_PER_FLOW) {
        const toDelete = files.slice(0, files.length - MAX_HISTORY_PER_FLOW);
        for (const f of toDelete) {
          await fsp.unlink(path.join(hdir, f)).catch(() => {});
        }
      }
      return ts;
    } catch {
      return null;
    }
  }

  async function saveFlow(flow, opts = {}) {
    ensureDirs();
    const norm = normalizeFlow(flow);
    norm.updated_at = nowIso();
    const fp = flowPath(norm.id);
    await maybeSnapshot(norm.id, fp, opts);
    const tmp = `${fp}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(norm, null, 2), 'utf8');
    await fsp.rename(tmp, fp);
    if (projectStore && norm.folder) {
      projectStore.ensureFolder(norm.project, norm.folder);
    }
    return norm;
  }

  async function createFlow(nameOrOpts = '未命名任务流', description = '', windowTitle = '') {
    const opts = (nameOrOpts && typeof nameOrOpts === 'object')
      ? { ...nameOrOpts }
      : { name: nameOrOpts, description, window_title: windowTitle };
    const projectId = String(opts.project || 'global').trim() || 'global';
    if (!opts.window_title && projectStore) {
      const proj = projectStore.get(projectId);
      if (proj && proj.window_title) opts.window_title = proj.window_title;
    }
    const flow = newFlow({ ...opts, project: projectId });
    return saveFlow(flow);
  }

  async function moveFlow(flowId, patch = {}) {
    const flow = await loadFlow(flowId);
    if (!flow) return null;
    if (patch.project !== undefined) {
      flow.project = String(patch.project || 'global').trim() || 'global';
    }
    if (patch.folder !== undefined) {
      flow.folder = cleanFolder(patch.folder || '');
    }
    if (patch.kind !== undefined && VALID_KINDS.has(patch.kind)) {
      flow.kind = patch.kind;
    }
    if (patch.tags !== undefined && Array.isArray(patch.tags)) {
      flow.tags = patch.tags.map((t) => String(t).trim()).filter(Boolean);
    }
    if (patch.name !== undefined && String(patch.name).trim()) {
      flow.name = String(patch.name).trim();
    }
    if (patch.description !== undefined) {
      flow.description = String(patch.description || '');
    }
    if (patch.supports_child_session !== undefined) {
      flow.supports_child_session = patch.supports_child_session !== false;
    }
    return saveFlow(flow);
  }

  async function reassignProject(fromProjectId, toProjectId = 'global') {
    const summaries = await listFlows();
    const moved = [];
    for (const item of summaries) {
      if (item.project === fromProjectId) {
        const updated = await moveFlow(item.id, { project: toProjectId });
        if (updated) moved.push(updated.id);
      }
    }
    return moved;
  }

  async function listHistory(flowId) {
    ensureDirs();
    const hdir = flowHistoryDir(flowId);
    if (!fs.existsSync(hdir)) return [];
    const entries = await fsp.readdir(hdir, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const raw = await fsp.readFile(path.join(hdir, entry.name), 'utf8');
        const rec = JSON.parse(raw);
        const f = rec.flow || rec;
        items.push({
          ts: rec.ts || entry.name.replace(/\.json$/i, ''),
          saved_at: rec.saved_at || f.updated_at || '',
          reason: rec.reason || '',
          name: f.name || '',
          nodes: Array.isArray(f.nodes) ? f.nodes.length : 0,
          edges: Array.isArray(f.edges) ? f.edges.length : 0,
        });
      } catch {
        // ignore corrupt snapshot
      }
    }
    items.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
    return items;
  }

  async function restoreHistory(flowId, ts) {
    ensureDirs();
    const cleanTs = String(ts || '').replace(/[^A-Za-z0-9_.-]/g, '');
    if (!cleanTs) throw new Error('无效的历史版本标识');
    const fp = path.join(flowHistoryDir(flowId), `${cleanTs}.json`);
    if (!fs.existsSync(fp)) return null;
    const raw = await fsp.readFile(fp, 'utf8');
    const rec = JSON.parse(raw);
    const snapFlow = rec.flow || rec;
    snapFlow.id = cleanFlowId(flowId);
    return saveFlow(snapFlow, { snapshot: true, reason: `恢复历史版本 ${cleanTs}` });
  }

  async function deleteFlow(flowId) {
    ensureDirs();
    const fp = flowPath(flowId);
    try {
      await fsp.unlink(fp);
      return true;
    } catch (e) {
      if (e && e.code === 'ENOENT') return false;
      throw e;
    }
  }

  async function duplicateFlowById(flowId, name = null) {
    const src = await loadFlow(flowId);
    if (!src) return null;
    const copy = duplicateFlow(src, name);
    return saveFlow(copy);
  }

  async function validateFlow(flow) {
    const { validate: liveValidate } = require('../shared/validation');
    const assetNames = new Set((await listAssets()).map((a) => a.name));
    const flowIds = new Set((await listFlows()).map((f) => f.id));
    return liveValidate(flow, assetNames, flowIds);
  }

  async function listAssets() {
    ensureDirs();
    const entries = await fsp.readdir(ASSETS_DIR, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!IMAGE_EXTS.has(fileExt(entry.name))) continue;
      const full = path.join(ASSETS_DIR, entry.name);
      const stat = await fsp.stat(full);
      items.push({
        name: entry.name,
        size: stat.size,
        mtime: stat.mtimeMs / 1000,
        url: `/media/assets/${encodeURIComponent(entry.name)}`,
      });
    }
    items.sort((a, b) => b.mtime - a.mtime);
    return items;
  }

  function cleanAssetName(name, fallback = 'asset.png') {
    const raw = safeName(name || fallback, fallback);
    return IMAGE_EXTS.has(fileExt(raw)) ? raw : `${raw}.png`;
  }

  async function saveAssetBuffer(name, buf) {
    ensureDirs();
    const clean = cleanAssetName(name, `asset_${Date.now()}.png`);
    const fp = path.join(ASSETS_DIR, clean);
    await fsp.writeFile(fp, buf);
    return {
      name: clean,
      size: buf.length,
      url: `/media/assets/${encodeURIComponent(clean)}`,
      mime: mimeOf(clean),
    };
  }

  async function saveAssetBase64(name, base64) {
    const stripped = String(base64 || '').replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(stripped, 'base64');
    return saveAssetBuffer(name, buf);
  }

  async function readAsset(name) {
    ensureDirs();
    const clean = safeName(name, '');
    if (!clean) throw new Error('素材名称无效');
    const fp = path.join(ASSETS_DIR, clean);
    try {
      const [buf, stat] = await Promise.all([fsp.readFile(fp), fsp.stat(fp)]);
      return {
        name: clean,
        base64: buf.toString('base64'),
        mime: mimeOf(clean),
        mtime: Math.trunc(stat.mtimeMs),
      };
    } catch (e) {
      if (e && e.code === 'ENOENT') throw new Error(`找不到素材图片: ${clean}`);
      throw e;
    }
  }

  async function deleteAsset(name) {
    ensureDirs();
    const clean = safeName(name, '');
    if (!clean) return false;
    const fp = path.join(ASSETS_DIR, clean);
    try {
      await fsp.unlink(fp);
      return true;
    } catch (e) {
      if (e && e.code === 'ENOENT') return false;
      throw e;
    }
  }

  async function saveCaptureBase64(base64, name = '') {
    ensureDirs();
    const clean = name
      ? cleanAssetName(name, `cap_${Date.now()}.jpg`)
      : `cap_${Date.now()}_${Math.random().toString(16).slice(2, 6)}.jpg`;
    const stripped = String(base64 || '').replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(stripped, 'base64');
    const fp = path.join(CAPTURES_DIR, clean);
    await fsp.writeFile(fp, buf);
    return {
      name: clean,
      size: buf.length,
      path: fp,
      url: `/media/captures/${encodeURIComponent(clean)}`,
    };
  }

  async function resolveImageBase64(source) {
    const s = String(source || '').trim();
    if (!s) return null;
    if (s.startsWith('data:')) {
      const comma = s.indexOf(',');
      return { base64: comma >= 0 ? s.slice(comma + 1) : s, name: '' };
    }
    const base = path.basename(s);
    const capPath = path.join(CAPTURES_DIR, base);
    if (fs.existsSync(capPath)) {
      const buf = await fsp.readFile(capPath);
      return { base64: buf.toString('base64'), name: base };
    }
    const assetPath = path.join(ASSETS_DIR, base);
    if (fs.existsSync(assetPath)) {
      const buf = await fsp.readFile(assetPath);
      return { base64: buf.toString('base64'), name: base };
    }
    return null;
  }

  return {
    DATA_DIR,
    FLOWS_DIR,
    ASSETS_DIR,
    CAPTURES_DIR,
    HISTORY_DIR,
    ensureDirs,
    seedIfNeeded,
    listFlows,
    loadFlow,
    saveFlow,
    createFlow,
    moveFlow,
    reassignProject,
    listHistory,
    restoreHistory,
    deleteFlow,
    duplicateFlowById,
    validateFlow,
    listAssets,
    saveAssetBuffer,
    saveAssetBase64,
    readAsset,
    deleteAsset,
    saveCaptureBase64,
    resolveImageBase64,
    mimeOf,
  };
}

module.exports = { createStorage, mimeOf };
