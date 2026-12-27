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
  const TRASH_FLOWS_DIR = path.join(DATA_DIR, '.trash', 'flows');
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
      await fsp.writeFile(outPath, JSON.stringify(record, null, 2), { encoding: 'utf8', flag: 'wx' });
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
    } catch (e) {
      if (snapshot === true) throw new Error('无法保留修改前快照，已取消写入：' + e.message, { cause: e });
      return null;
    }
  }

  async function saveFlow(flow, opts = {}) {
    ensureDirs();
    require('../shared/target-coordinates').coordinatesFor(flow.target || {});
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
      // Soft-backup into data/.trash/flows/ before unlinking so accidental deletions (e.g. full_auto) stay recoverable
      if (fs.existsSync(fp)) {
        try {
          fs.mkdirSync(TRASH_FLOWS_DIR, { recursive: true });
          const cleanId = cleanFlowId(flowId);
          const backupName = `${cleanId}.${formatHistoryTs()}.json`;
          await fsp.copyFile(fp, path.join(TRASH_FLOWS_DIR, backupName));
          const trashFiles = (await fsp.readdir(TRASH_FLOWS_DIR))
            .filter((f) => f.endsWith('.json'))
            .sort();
          while (trashFiles.length > 30) {
            const oldest = trashFiles.shift();
            if (oldest) await fsp.unlink(path.join(TRASH_FLOWS_DIR, oldest)).catch(() => {});
          }
        } catch { /* non-fatal backup */ }
      }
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

  async function validateFlow(flow, { forShare = false } = {}) {
    const { validate: liveValidate } = require('../shared/validation');
    const assetNames = new Set((await listAssets()).map((a) => a.name));
    const flowIds = new Set((await listFlows()).map((f) => f.id));
    return liveValidate(flow, { assetExists: n => assetNames.has(n), flowExists: id => flowIds.has(id), forShare });
  }

  const ASSET_META_PATH = path.join(ASSETS_DIR, '.meta.json');

  function readAssetMetaSync() {
    ensureDirs();
    if (!fs.existsSync(ASSET_META_PATH)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(ASSET_META_PATH, 'utf8'));
      const items = parsed && typeof parsed === 'object' ? (parsed.items || parsed) : {};
      return items && typeof items === 'object' && !Array.isArray(items) ? items : {};
    } catch {
      return {};
    }
  }

  function writeAssetMetaSync(items) {
    ensureDirs();
    const payload = { version: 1, updated_at: nowIso(), items: items || {} };
    const tmp = `${ASSET_META_PATH}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, ASSET_META_PATH);
  }

  function setAssetMeta(name, patch = {}) {
    const clean = safeName(name, '');
    if (!clean) return null;
    const all = readAssetMetaSync();
    const cur = (all[clean] && typeof all[clean] === 'object') ? all[clean] : {};
    const next = {
      ...cur,
      ...(patch.project !== undefined ? { project: String(patch.project || '').trim() } : {}),
      ...(patch.note !== undefined ? { note: String(patch.note || '').trim().slice(0, 240) } : {}),
      updated_at: nowIso(),
    };
    all[clean] = next;
    writeAssetMetaSync(all);
    return next;
  }

  async function listAssets() {
    ensureDirs();
    const metaMap = readAssetMetaSync();
    const entries = await fsp.readdir(ASSETS_DIR, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!IMAGE_EXTS.has(fileExt(entry.name))) continue;
      const full = path.join(ASSETS_DIR, entry.name);
      const stat = await fsp.stat(full);
      const meta = metaMap[entry.name] || {};
      items.push({
        name: entry.name,
        size: stat.size,
        mtime: stat.mtimeMs / 1000,
        url: `/media/assets/${encodeURIComponent(entry.name)}`,
        project: String(meta.project || '').trim(),
        project_explicit: Boolean(String(meta.project || '').trim()),
        note: String(meta.note || '').trim(),
      });
    }
    items.sort((a, b) => b.mtime - a.mtime);
    return items;
  }

  async function auditAssets({ uiGraphStore = null, projectStore: projStoreArg = null } = {}) {
    const baseAssets = await listAssets();
    if (!baseAssets.length) {
      return {
        assets: [],
        summary: { total: 0, in_use: 0, knowledge_only: 0, unused: 0, total_bytes: 0 },
      };
    }

    // 1. Read raw flow texts once
    const flowEntries = [];
    try {
      const files = await fsp.readdir(FLOWS_DIR, { withFileTypes: true });
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        try {
          const txt = await fsp.readFile(path.join(FLOWS_DIR, f.name), 'utf8');
          const parsed = JSON.parse(txt);
          flowEntries.push({
            id: parsed.id || f.name.replace(/\.json$/i, ''),
            name: parsed.name || f.name,
            project: parsed.project || 'global',
            txt,
          });
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }

    // 2. Read UI graphs once
    const screenEntries = [];
    if (uiGraphStore) {
      try {
        const graphs = uiGraphStore.list({});
        for (const gMeta of graphs) {
          const full = uiGraphStore.get(gMeta.project || 'global', gMeta.id);
          if (!full || !full.screens) continue;
          const gProj = (Array.isArray(full.bound_projects) && full.bound_projects.find((p) => p && p !== 'global'))
            || full.project
            || 'global';
          const edgesByFrom = new Map();
          for (const ed of (Array.isArray(full.edges) ? full.edges : [])) {
            const k = String(ed.from || '');
            if (!edgesByFrom.has(k)) edgesByFrom.set(k, []);
            edgesByFrom.get(k).push(ed);
          }
          for (const [sid, sc] of Object.entries(full.screens)) {
            screenEntries.push({
              project: gProj,
              graph_id: full.id,
              graph_name: full.name || full.id,
              screen_id: sid,
              name: sc.name || sid,
              txt: JSON.stringify({ detect: sc.detect || {}, edges: edgesByFrom.get(sid) || [] }),
            });
          }
        }
      } catch { /* ignore */ }
    }

    // 3. Read project knowledge asset links once
    const knowledgeEntries = [];
    const effProjectStore = projStoreArg || projectStore;
    if (effProjectStore && typeof effProjectStore.list === 'function' && typeof effProjectStore.listKnowledge === 'function') {
      try {
        for (const proj of effProjectStore.list()) {
          const knList = effProjectStore.listKnowledge(proj.id) || [];
          for (const kn of knList) {
            const linkedAssets = Array.isArray(kn.links?.assets) ? kn.links.assets : [];
            if (linkedAssets.length || kn.detail) {
              knowledgeEntries.push({
                project_id: proj.id,
                id: kn.id,
                title: kn.title || kn.id,
                linkedAssets: new Set(linkedAssets),
                detail: String(kn.detail || ''),
              });
            }
          }
        }
      } catch { /* ignore */ }
    }

    let inUseCount = 0;
    let knOnlyCount = 0;
    let unusedCount = 0;
    let totalBytes = 0;

    const enriched = baseAssets.map((a) => {
      totalBytes += a.size || 0;
      const refFlows = [];
      for (const fl of flowEntries) {
        if (fl.txt.includes(a.name)) {
          refFlows.push({ id: fl.id, name: fl.name, project: fl.project });
        }
      }
      const refScreens = [];
      for (const sc of screenEntries) {
        if (sc.txt.includes(a.name)) {
          refScreens.push({
            project: sc.project,
            graph_id: sc.graph_id,
            graph_name: sc.graph_name,
            screen_id: sc.screen_id,
            name: sc.name,
          });
        }
      }
      const refKnowledge = [];
      for (const kn of knowledgeEntries) {
        if (kn.linkedAssets.has(a.name) || kn.detail.includes(a.name)) {
          refKnowledge.push({ project_id: kn.project_id, id: kn.id, title: kn.title });
        }
      }

      const usageStatus = (refFlows.length > 0 || refScreens.length > 0)
        ? 'in_use'
        : (refKnowledge.length > 0 ? 'knowledge_only' : 'unused');
      if (usageStatus === 'in_use') inUseCount += 1;
      else if (usageStatus === 'knowledge_only') knOnlyCount += 1;
      else unusedCount += 1;

      let effectiveProject = a.project;
      if (!effectiveProject) {
        const flowProjs = [...new Set(refFlows.map((f) => f.project).filter(Boolean))];
        if (flowProjs.length === 1) effectiveProject = flowProjs[0];
        else if (flowProjs.length > 1) effectiveProject = 'global';
        else {
          const otherProjs = [...new Set([
            ...refScreens.map((s) => s.project),
            ...refKnowledge.map((k) => k.project_id),
          ].filter(Boolean))];
          if (otherProjs.length === 1) effectiveProject = otherProjs[0];
          else if (otherProjs.length > 1) effectiveProject = 'global';
        }
      }

      return {
        ...a,
        project: effectiveProject || '',
        usage_status: usageStatus,
        ref_count: refFlows.length + refScreens.length + refKnowledge.length,
        referenced_by: {
          flows: refFlows,
          screens: refScreens,
          knowledge: refKnowledge,
        },
      };
    });

    return {
      assets: enriched,
      summary: {
        total: enriched.length,
        in_use: inUseCount,
        knowledge_only: knOnlyCount,
        unused: unusedCount,
        total_bytes: totalBytes,
      },
    };
  }

  function cleanAssetName(name, fallback = 'asset.png') {
    const raw = safeName(name || fallback, fallback);
    return IMAGE_EXTS.has(fileExt(raw)) ? raw : `${raw}.png`;
  }

  async function saveAssetBuffer(name, buf, opts = {}) {
    ensureDirs();
    const clean = cleanAssetName(name, `asset_${Date.now()}.png`);
    const fp = path.join(ASSETS_DIR, clean);
    await fsp.writeFile(fp, buf);
    const metaPatch = {};
    if (opts && opts.project !== undefined) metaPatch.project = opts.project;
    if (opts && opts.note !== undefined) metaPatch.note = opts.note;
    if (Object.keys(metaPatch).length > 0) {
      setAssetMeta(clean, metaPatch);
    }
    const meta = readAssetMetaSync()[clean] || {};
    return {
      name: clean,
      size: buf.length,
      url: `/media/assets/${encodeURIComponent(clean)}`,
      mime: mimeOf(clean),
      project: String(meta.project || '').trim(),
      note: String(meta.note || '').trim(),
    };
  }

  async function saveAssetBase64(name, base64, opts = {}) {
    const stripped = String(base64 || '').replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(stripped, 'base64');
    return saveAssetBuffer(name, buf, opts);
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
      const all = readAssetMetaSync();
      if (Object.prototype.hasOwnProperty.call(all, clean)) {
        delete all[clean];
        writeAssetMetaSync(all);
      }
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
    auditAssets,
    setAssetMeta,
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
