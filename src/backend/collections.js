'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { nowIso, newId, safeName } = require('../shared/util');

const VALID_ROLES = new Set(['', 'ui_explain', 'template_asset', 'data_extract', 'coord_probe']);
const VALID_INTENTS = new Set(['', 'understand_and_build', 'convert_assets', 'extract_config', 'custom']);
const VALID_SOURCES = new Set(['window_client', 'window_full', 'focused_window', 'desktop', 'clipboard', 'upload']);

function cleanId(id) {
  const clean = String(id || '').replace(/[^A-Za-z0-9_.-]/g, '');
  if (!clean) throw new Error('无效的素材集合 ID');
  return clean;
}

function stripDataUrl(data) {
  return String(data || '').replace(/^data:[^;]+;base64,/, '');
}

function sanitizeCrop(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Math.round(Number(raw.x) || 0);
  const y = Math.round(Number(raw.y) || 0);
  const w = Math.max(0, Math.round(Number(raw.w) || 0));
  const h = Math.max(0, Math.round(Number(raw.h) || 0));
  if (w <= 0 || h <= 0) return null;
  return {
    x,
    y,
    w,
    h,
    cx: Math.round(x + w / 2),
    cy: Math.round(y + h / 2),
  };
}

function sanitizePixelSamples(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => p && typeof p === 'object')
    .slice(0, 60)
    .map((p, idx) => ({
      index: Number.isFinite(Number(p.index)) ? Math.trunc(Number(p.index)) : idx + 1,
      x: Math.round(Number(p.x) || 0),
      y: Math.round(Number(p.y) || 0),
      hex: String(p.hex || '').trim().slice(0, 16),
      rgb: Array.isArray(p.rgb) ? p.rgb.slice(0, 3).map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0)))) : null,
      label: String(p.label || '').trim().slice(0, 120),
    }));
}

function sanitizeAnnotations(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((a) => a && typeof a === 'object' && a.type)
    .slice(0, 120)
    .map((a) => {
      const base = {
        type: String(a.type),
        color: String(a.color || '#ef4444').slice(0, 24),
        label: String(a.label || '').trim().slice(0, 160),
      };
      if (a.type === 'box') {
        return {
          ...base,
          x: Math.round(Number(a.x) || 0),
          y: Math.round(Number(a.y) || 0),
          w: Math.round(Number(a.w) || 0),
          h: Math.round(Number(a.h) || 0),
        };
      }
      if (a.type === 'arrow') {
        return {
          ...base,
          x1: Math.round(Number(a.x1) || 0),
          y1: Math.round(Number(a.y1) || 0),
          x2: Math.round(Number(a.x2) || 0),
          y2: Math.round(Number(a.y2) || 0),
        };
      }
      if (a.type === 'pin') {
        return {
          ...base,
          index: Math.trunc(Number(a.index) || 1),
          x: Math.round(Number(a.x) || 0),
          y: Math.round(Number(a.y) || 0),
          hex: String(a.hex || '').slice(0, 16),
          rgb: Array.isArray(a.rgb) ? a.rgb.slice(0, 3).map((v) => Math.round(Number(v) || 0)) : null,
        };
      }
      if (a.type === 'text') {
        return {
          ...base,
          x: Math.round(Number(a.x) || 0),
          y: Math.round(Number(a.y) || 0),
          text: String(a.text || a.label || '').slice(0, 200),
        };
      }
      return base;
    });
}

function createCollectionStore({ dataDir, storage, broadcast }) {
  const DATA_DIR = path.resolve(dataDir);
  const COLLECTIONS_DIR = path.join(DATA_DIR, 'collections');
  const CONFIGS_DIR = path.join(DATA_DIR, 'configs');
  fs.mkdirSync(COLLECTIONS_DIR, { recursive: true });
  fs.mkdirSync(CONFIGS_DIR, { recursive: true });

  function colDir(id) {
    return path.join(COLLECTIONS_DIR, cleanId(id));
  }

  function colFile(id) {
    return path.join(colDir(id), 'collection.json');
  }

  function decorateItem(colId, item) {
    const dir = colDir(colId);
    const rawFile = item.raw_file || '';
    const annFile = item.annotated_file || rawFile;
    return {
      ...item,
      raw_url: rawFile ? `/media/collections/${encodeURIComponent(colId)}/${encodeURIComponent(rawFile)}` : '',
      annotated_url: annFile ? `/media/collections/${encodeURIComponent(colId)}/${encodeURIComponent(annFile)}` : '',
      raw_path: rawFile ? path.join(dir, rawFile) : '',
      annotated_path: annFile ? path.join(dir, annFile) : '',
    };
  }

  function decorateCollection(col) {
    if (!col) return null;
    return {
      ...col,
      items: (col.items || []).map((it) => decorateItem(col.id, it)),
    };
  }

  function writeCollectionSync(col) {
    const dir = colDir(col.id);
    fs.mkdirSync(dir, { recursive: true });
    const fp = colFile(col.id);
    const tmp = `${fp}.tmp`;
    const clean = {
      id: col.id,
      name: col.name,
      project: col.project || 'global',
      flow_id: col.flow_id || '',
      goal: col.goal || '',
      intent: VALID_INTENTS.has(col.intent) ? col.intent : '',
      archived: Boolean(col.archived),
      archived_at: col.archived_at || null,
      created_at: col.created_at || nowIso(),
      updated_at: nowIso(),
      last_pushed_at: col.last_pushed_at || null,
      last_handoff_id: col.last_handoff_id || '',
      items: (col.items || []).map((it) => {
        const copy = { ...it };
        delete copy.raw_url;
        delete copy.annotated_url;
        delete copy.raw_path;
        delete copy.annotated_path;
        return copy;
      }),
    };
    fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    const decorated = decorateCollection(clean);
    broadcast?.({ type: 'collections_updated', collection_id: clean.id });
    return decorated;
  }

  function get(id) {
    try {
      const fp = colFile(id);
      if (!fs.existsSync(fp)) return null;
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      return decorateCollection(parsed);
    } catch {
      return null;
    }
  }

  function list({ project = '', includeArchived = false } = {}) {
    fs.mkdirSync(COLLECTIONS_DIR, { recursive: true });
    const entries = fs.readdirSync(COLLECTIONS_DIR, { withFileTypes: true });
    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const col = get(entry.name);
      if (!col) continue;
      if (project && col.project !== project) continue;
      if (!includeArchived && col.archived) continue;
      out.push({
        id: col.id,
        name: col.name,
        project: col.project,
        flow_id: col.flow_id,
        goal: col.goal,
        intent: col.intent || '',
        archived: Boolean(col.archived),
        archived_at: col.archived_at || null,
        item_count: col.items.length,
        preview_url: col.items[0]?.annotated_url || col.items[0]?.raw_url || '',
        created_at: col.created_at,
        updated_at: col.updated_at,
        last_pushed_at: col.last_pushed_at,
        last_handoff_id: col.last_handoff_id,
      });
    }
    out.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return out;
  }

  function create(payload = {}) {
    const id = newId('col_');
    const name = String(payload.name || '').trim() || `素材集 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    const col = {
      id,
      name,
      project: String(payload.project || 'global').trim() || 'global',
      flow_id: String(payload.flow_id || '').trim(),
      goal: String(payload.goal || '').trim(),
      intent: VALID_INTENTS.has(payload.intent) ? payload.intent : '',
      archived: false,
      archived_at: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      last_pushed_at: null,
      last_handoff_id: '',
      items: [],
    };
    return writeCollectionSync(col);
  }

  function update(id, patch = {}) {
    const col = get(id);
    if (!col) return null;
    if (patch.name !== undefined && String(patch.name).trim()) col.name = String(patch.name).trim().slice(0, 120);
    if (patch.project !== undefined) col.project = String(patch.project || 'global').trim() || 'global';
    if (patch.flow_id !== undefined) col.flow_id = String(patch.flow_id || '').trim();
    if (patch.goal !== undefined) col.goal = String(patch.goal || '').trim().slice(0, 4000);
    if (patch.intent !== undefined && VALID_INTENTS.has(patch.intent)) col.intent = patch.intent;
    if (patch.archived !== undefined) {
      col.archived = Boolean(patch.archived);
      col.archived_at = col.archived ? (col.archived_at || nowIso()) : null;
    }
    if (patch.last_pushed_at !== undefined) col.last_pushed_at = patch.last_pushed_at;
    if (patch.last_handoff_id !== undefined) col.last_handoff_id = String(patch.last_handoff_id || '');
    return writeCollectionSync(col);
  }

  function clearItems(id, { clearGoal = false } = {}) {
    const col = get(id);
    if (!col) return null;
    const dir = colDir(col.id);
    for (const it of col.items || []) {
      for (const f of new Set([it.raw_file, it.annotated_file].filter(Boolean))) {
        try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ }
      }
    }
    col.items = [];
    if (clearGoal) {
      col.goal = '';
      col.intent = '';
    }
    return writeCollectionSync(col);
  }

  function archive(id, { createNew = true } = {}) {
    const col = get(id);
    if (!col) return null;
    col.archived = true;
    col.archived_at = nowIso();
    const archivedCollection = writeCollectionSync(col);
    let nextCollection = null;
    if (createNew) {
      nextCollection = create({
        name: `素材集 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
        project: col.project || 'global',
        flow_id: col.flow_id || '',
        intent: '',
        goal: '',
      });
    }
    return { archived_collection: archivedCollection, next_collection: nextCollection };
  }

  function remove(id) {
    const dir = colDir(id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    broadcast?.({ type: 'collections_updated', collection_id: id, deleted: true });
    return true;
  }

  async function addItem(colId, payload = {}) {
    const col = get(colId);
    if (!col) throw new Error(`素材集合不存在: ${colId}`);
    const dir = colDir(col.id);
    await fsp.mkdir(dir, { recursive: true });

    const rawB64 = stripDataUrl(payload.raw_base64 || payload.image_base64 || '');
    const annB64 = stripDataUrl(payload.annotated_base64 || '');
    if (!rawB64 && !annB64) {
      throw new Error('缺少图片数据');
    }

    const itemId = newId('item_');
    const rawBuf = Buffer.from(rawB64 || annB64, 'base64');
    const rawFile = `${itemId}_raw.png`;
    await fsp.writeFile(path.join(dir, rawFile), rawBuf);

    let annotatedFile = rawFile;
    if (annB64 && annB64 !== rawB64) {
      annotatedFile = `${itemId}_annotated.png`;
      await fsp.writeFile(path.join(dir, annotatedFile), Buffer.from(annB64, 'base64'));
    }

    const role = VALID_ROLES.has(payload.role) ? payload.role : '';
    const sourceKind = VALID_SOURCES.has(payload.source_kind) ? payload.source_kind : 'window_client';
    const item = {
      id: itemId,
      title: String(payload.title || '').trim().slice(0, 120) || `画面 #${col.items.length + 1}`,
      role,
      note: String(payload.note || '').trim().slice(0, 4000),
      tags: Array.isArray(payload.tags)
        ? payload.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 20)
        : [],
      source_kind: sourceKind,
      window_title: String(payload.window_title || '').trim().slice(0, 240),
      window_size: payload.window_size && typeof payload.window_size === 'object'
        ? {
          width: Math.max(0, Math.round(Number(payload.window_size.width) || 0)),
          height: Math.max(0, Math.round(Number(payload.window_size.height) || 0)),
        }
        : null,
      width: Math.max(0, Math.round(Number(payload.width) || 0)),
      height: Math.max(0, Math.round(Number(payload.height) || 0)),
      crop: sanitizeCrop(payload.crop),
      annotations: sanitizeAnnotations(payload.annotations),
      pixel_samples: sanitizePixelSamples(payload.pixel_samples),
      ocr_text: String(payload.ocr_text || '').trim().slice(0, 6000),
      ocr_lines: Array.isArray(payload.ocr_lines)
        ? payload.ocr_lines.slice(0, 100).map((ln) => ({
          text: String(ln.text || ''),
          x: Math.round(Number(ln.x) || 0),
          y: Math.round(Number(ln.y) || 0),
          left: Math.round(Number(ln.left) || 0),
          top: Math.round(Number(ln.top) || 0),
          width: Math.round(Number(ln.width) || 0),
          height: Math.round(Number(ln.height) || 0),
        }))
        : [],
      raw_file: rawFile,
      annotated_file: annotatedFile,
      has_annotations: annotatedFile !== rawFile || (Array.isArray(payload.annotations) && payload.annotations.length > 0),
      promoted_asset: '',
      created_at: nowIso(),
    };

    col.items.push(item);
    const saved = writeCollectionSync(col);
    const savedItem = saved.items.find((x) => x.id === itemId);
    return { collection: saved, item: savedItem };
  }

  function updateItem(colId, itemId, patch = {}) {
    const col = get(colId);
    if (!col) return null;
    const item = col.items.find((x) => x.id === itemId);
    if (!item) return null;
    if (patch.title !== undefined && String(patch.title).trim()) item.title = String(patch.title).trim().slice(0, 120);
    if (patch.role !== undefined && VALID_ROLES.has(patch.role)) item.role = patch.role;
    if (patch.note !== undefined) item.note = String(patch.note || '').trim().slice(0, 4000);
    if (patch.tags !== undefined && Array.isArray(patch.tags)) {
      item.tags = patch.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 20);
    }
    if (patch.ocr_text !== undefined) item.ocr_text = String(patch.ocr_text || '').trim().slice(0, 6000);
    if (patch.promoted_asset !== undefined) item.promoted_asset = String(patch.promoted_asset || '').trim();
    const saved = writeCollectionSync(col);
    return { collection: saved, item: saved.items.find((x) => x.id === itemId) };
  }

  function removeItem(colId, itemId) {
    const col = get(colId);
    if (!col) return null;
    const idx = col.items.findIndex((x) => x.id === itemId);
    if (idx < 0) return null;
    const [removed] = col.items.splice(idx, 1);
    const dir = colDir(col.id);
    for (const f of new Set([removed.raw_file, removed.annotated_file].filter(Boolean))) {
      try { fs.unlinkSync(path.join(dir, f)); } catch { /* ignore */ }
    }
    return writeCollectionSync(col);
  }

  async function promoteItemToAsset(colId, itemId, assetName = '', useAnnotated = false) {
    const col = get(colId);
    if (!col) throw new Error(`素材集合不存在: ${colId}`);
    const item = col.items.find((x) => x.id === itemId);
    if (!item) throw new Error(`收集条目不存在: ${itemId}`);
    const srcPath = (useAnnotated && item.annotated_path) ? item.annotated_path : item.raw_path;
    if (!srcPath || !fs.existsSync(srcPath)) {
      throw new Error('条目对应的图片文件不存在');
    }
    const buf = await fsp.readFile(srcPath);
    const baseName = String(assetName || '').trim() || safeName(item.title || item.id, '.png');
    const savedAsset = await storage.saveAssetBuffer(baseName, buf, {
      project: col.project || '',
      note: item.note || item.title || '',
    });
    item.promoted_asset = savedAsset.name;
    writeCollectionSync(col);
    broadcast?.({ type: 'assets_updated', asset: savedAsset.name });
    return { ok: true, asset: savedAsset, item: get(colId)?.items.find((x) => x.id === itemId) };
  }

  async function readItemImageBase64(colId, itemId, variant = 'annotated') {
    const col = get(colId);
    if (!col) return null;
    const item = col.items.find((x) => x.id === itemId);
    if (!item) return null;
    const fp = variant === 'raw' ? item.raw_path : (item.annotated_path || item.raw_path);
    if (!fp || !fs.existsSync(fp)) return null;
    const buf = await fsp.readFile(fp);
    return {
      base64: buf.toString('base64'),
      mime: 'image/png',
      path: fp,
      size: buf.length,
    };
  }

  async function saveExtractedConfig({ filename, content, format = 'json', subdir = 'configs' } = {}) {
    const cleanSub = String(subdir || 'configs').replace(/[^A-Za-z0-9_-]/g, '') || 'configs';
    const targetDir = cleanSub === 'data' ? DATA_DIR : path.join(DATA_DIR, cleanSub);
    await fsp.mkdir(targetDir, { recursive: true });

    const fmt = ['json', 'csv', 'md', 'txt'].includes(String(format || '').toLowerCase())
      ? String(format).toLowerCase()
      : 'json';
    const rawFilename = String(filename || '').trim() || `extracted_${Date.now()}.${fmt}`;
    let cleanFile = safeName(rawFilename, `.${fmt}`);
    if (!/\.(json|csv|md|txt)$/i.test(cleanFile)) {
      cleanFile = `${cleanFile}.${fmt}`;
    }
    const fullPath = path.resolve(targetDir, cleanFile);
    if (!fullPath.startsWith(DATA_DIR + path.sep) && fullPath !== DATA_DIR) {
      throw new Error('非法保存路径');
    }

    let textOut = '';
    if (typeof content === 'string') {
      textOut = content;
    } else if (fmt === 'csv' && Array.isArray(content)) {
      const keys = [];
      const keySet = new Set();
      for (const row of content) {
        if (row && typeof row === 'object') {
          for (const k of Object.keys(row)) {
            if (!keySet.has(k)) { keySet.add(k); keys.push(k); }
          }
        }
      }
      const esc = (v) => {
        const s = v === null || v === undefined ? '' : String(v);
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const lines = [keys.map(esc).join(',')];
      for (const row of content) {
        lines.push(keys.map((k) => esc(row?.[k])).join(','));
      }
      textOut = `\uFEFF${lines.join('\n')}\n`;
    } else {
      textOut = `${JSON.stringify(content, null, 2)}\n`;
    }

    await fsp.writeFile(fullPath, textOut, 'utf8');
    return {
      ok: true,
      filename: cleanFile,
      path: fullPath,
      relative_path: path.relative(DATA_DIR, fullPath).replace(/\\/g, '/'),
      bytes: Buffer.byteLength(textOut, 'utf8'),
    };
  }

  return {
    COLLECTIONS_DIR,
    CONFIGS_DIR,
    list,
    get,
    create,
    update,
    clearItems,
    archive,
    remove,
    addItem,
    updateItem,
    removeItem,
    promoteItemToAsset,
    readItemImageBase64,
    saveExtractedConfig,
  };
}

module.exports = {
  VALID_ROLES,
  VALID_INTENTS,
  VALID_SOURCES,
  createCollectionStore,
};
