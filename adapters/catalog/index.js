'use strict';

const fs = require('node:fs');
const path = require('node:path');

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inQuotes) throw new Error('CSV 引号未闭合');
  out.push(cur.trim());
  return out;
}

function parseCsv(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) return [];
  const headers = parseCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = parseCsvLine(lines[i]);
    if (!cols.some(Boolean)) continue;
    const obj = Object.create(null);
    for (let j = 0; j < headers.length; j += 1) {
      obj[headers[j]] = cols[j] !== undefined ? cols[j] : '';
    }
    rows.push(obj);
  }
  return rows;
}

function isTruthyCn(v, def = false) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return def;
  return ['是', 'true', '1', 'yes', 'y', '启用'].includes(s);
}

function toNum(v, def = 0) {
  const n = Number(String(v ?? '').trim());
  return Number.isFinite(n) ? n : def;
}

function resolveApCatalogPaths(dataDir, customProductsPath = '', customBuildingsPath = '') {
  const baseDir = path.resolve(dataDir);
  const rawProd = String(customProductsPath || '').trim();
  const prodPath = rawProd
    ? (path.isAbsolute(rawProd) ? path.resolve(rawProd) : path.resolve(baseDir, rawProd))
    : path.join(baseDir, 'ap_products_catalog.csv');

  const rawBldg = String(customBuildingsPath || '').trim();
  let bldgPath = rawBldg
    ? (path.isAbsolute(rawBldg) ? path.resolve(rawBldg) : path.resolve(baseDir, rawBldg))
    : path.join(path.dirname(prodPath), 'ap_buildings_catalog.csv');

  if (!rawBldg && !fs.existsSync(bldgPath)) {
    bldgPath = path.join(baseDir, 'ap_buildings_catalog.csv');
  }
  return { buildings: bldgPath, products: prodPath };
}

function loadApCatalog(dataDir, opts = {}) {
  const options = typeof opts === 'string' ? { productsPath: opts } : (opts || {});
  const files = resolveApCatalogPaths(
    dataDir,
    options.productsPath || options.products_path || '',
    options.buildingsPath || options.buildings_path || '',
  );
  const bldgPath = files.buildings;
  const prodPath = files.products;
  const buildingsByType = Object.create(null);
  const productsByType = Object.create(null);

  if (fs.existsSync(bldgPath)) {
    const rows = parseCsv(fs.readFileSync(bldgPath, 'utf8'));
    for (const r of rows) {
      const type = String(r['建筑类型'] || '').trim();
      if (!type) continue;
      const defaultNos = String(r['默认编号列表'] || '')
        .split(/[,，\s]+/)
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isFinite(n) && n > 0);
      buildingsByType[type] = {
        type,
        isProduction: isTruthyCn(r['是否生产建筑'], false),
        layout: String(r['面板布局'] || 'rect_2col').trim() || 'rect_2col',
        subTab: String(r['二级栏目'] || '无').trim() || '无',
        count: Math.max(1, toNum(r['可建数量'], 1)),
        defaultNos,
        template: String(r['建筑模板素材'] || '').trim(),
        note: String(r['说明'] || '').trim(),
      };
    }
  }

  if (fs.existsSync(prodPath)) {
    const rows = parseCsv(fs.readFileSync(prodPath, 'utf8'));
    for (const r of rows) {
      const bType = String(r['建筑类型'] || '').trim();
      const name = String(r['产物名称'] || '').trim();
      if (!bType || !name) continue;
      const item = {
        buildingType: bType,
        subTab: String(r['二级栏目'] || '无').trim() || '无',
        name,
        detailAlias: String(r['详情标题别名'] || '').trim(),
        maxQueueCount: Math.max(1, toNum(r['单队列最大生产数量'] ?? r['单队列最大生产数'], 500)),
        defaultEnabled: isTruthyCn(r['默认启用'], true),
      };
      if (!productsByType[bType]) productsByType[bType] = [];
      productsByType[bType].push(item);
    }
  }

  return {
    buildingsByType,
    productsByType,
    files: {
      buildings: bldgPath,
      products: prodPath,
      products_exists: fs.existsSync(prodPath),
      buildings_exists: fs.existsSync(bldgPath),
    },
  };
}

function mergeCatalogIntoStrategy(savedList, catalogProducts) {
  const existing = Array.isArray(savedList) ? savedList : [];
  const catalog = (Array.isArray(catalogProducts) ? catalogProducts : []).filter((cp) => cp && cp.name);
  const validNames = new Set(catalog.map((cp) => String(cp.name).trim()));
  const seen = new Set();
  const merged = [];
  // Keep only items still in this version of the source table,
  // while preserving the user's priority order and per-product strategy settings.
  for (const it of existing) {
    if (!it || !it.name) continue;
    const name = String(it.name).trim();
    if (!validNames.has(name) || seen.has(name)) continue;
    seen.add(name);
    merged.push(it);
  }
  for (const cp of catalog) {
    const name = String(cp.name).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    merged.push({
      id: `cat_${name}`,
      name,
      enabled: cp.defaultEnabled !== false,
      requireFullQueue: false,
      minMaterialCount: 0,
      maxProductStock: 0,
    });
  }
  return merged;
}

module.exports = {
  parseCsv,
  resolveApCatalogPaths,
  loadApCatalog,
  mergeCatalogIntoStrategy,
};

const manifest = require('./manifest');
function read(dataDir, file) {
  const data = loadApCatalog(dataDir, { productsPath: file });
  if (!data.files.products_exists) throw Object.assign(new Error('找不到目录文件：' + data.files.products), { status: 404 });
  if (!Object.keys(data.productsByType).length) throw Object.assign(new Error('目录为空或表头不匹配，请检查建筑类型、产物名称'), { status: 400 });
  return data;
}

function changes(flow, data) {
  const edits = [];
  const skipped = [];
  const next = structuredClone(flow);
  function merge(key, group, field, owner, prop) {
    const before = owner[prop];
    if (before != null && !Array.isArray(before)) throw new Error('策略值不是数组：' + key);
    const after = mergeCatalogIntoStrategy(before, data.productsByType[group]);
    if (JSON.stringify(before) === JSON.stringify(after)) return;
    const oldNames = (before || []).map(item => item?.name || '');
    const newNames = after.map(item => item.name);
    const removed = oldNames.filter((s, i) => !newNames.includes(s) || oldNames.indexOf(s) !== i);
    edits.push({ key, group, field, added: newNames.filter(s => !oldNames.includes(s)), removed });
    owner[prop] = after;
  }
  for (const { key, group } of manifest.bindings(next)) {
    if (!data.productsByType[group]) {
      skipped.push({ key, group, reason: '目录缺少分组，保留原值' });
      continue;
    }
    const opt = next.options.find(o => o.key === key);
    merge(key, group, 'default', opt, 'default');
    if (Object.hasOwn(next.option_values || {}, key)) merge(key, group, 'option_values', next.option_values, key);
  }
  return { edits, skipped, next };
}

Object.assign(module.exports, { ...manifest, read, changes, resolve: (dir, file) => resolveApCatalogPaths(dir, file).products });
