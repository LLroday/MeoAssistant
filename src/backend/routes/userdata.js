'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sendJson, sendError, serveFile } = require('../http/util');
const { mimeOf } = require('../storage');
const visionBackend = require('../../engine/vision-backend');

function normalizeUserRel(raw) {
  const cleaned = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0') || /^[a-zA-Z]:/.test(cleaned)) {
    return '';
  }
  const stripped = cleaned.startsWith('user-data/') ? cleaned.slice('user-data/'.length) : cleaned;
  return stripped.replace(/^\/+/, '').trim();
}

function resolveInsideUserData(userDataDir, rawRel) {
  const rel = normalizeUserRel(rawRel);
  if (!rel) return null;
  const root = path.resolve(userDataDir);
  const full = path.resolve(root, rel);
  if (!full.startsWith(root + path.sep)) return null;
  return { rel, full };
}

function resolveOutputDirInsideUserData(userDataDir, rawDir) {
  const root = path.resolve(userDataDir);
  const cleaned = String(rawDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
  if (!cleaned) return { rel: '', full: root };
  if (cleaned.includes('..') || cleaned.includes('\0') || /^[a-zA-Z]:/.test(cleaned)) return null;
  const stripped = cleaned.startsWith('user-data/') ? cleaned.slice('user-data/'.length) : cleaned;
  if (!stripped) return { rel: '', full: root };
  const full = path.resolve(root, stripped);
  if (!full.startsWith(root + path.sep)) return null;
  return { rel: stripped, full };
}

function listUserDataRecursive(userDataDir, prefix = '') {
  const root = path.resolve(userDataDir);
  if (!fs.existsSync(root)) return [];
  const normPrefix = normalizeUserRel(prefix).toLowerCase();
  const files = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        const rel = path.relative(root, full).replace(/\\/g, '/');
        if (normPrefix && !rel.toLowerCase().startsWith(normPrefix)) continue;
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        const dir = path.posix.dirname(rel);
        files.push({
          path: rel,
          name: path.posix.basename(rel),
          dir: dir === '.' ? '' : dir,
          size: st.size,
          ext: path.extname(rel).toLowerCase(),
          mtime: st.mtime.toISOString(),
          url: `/api/user-data/file?path=${encodeURIComponent(rel)}`,
        });
      }
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

function pruneEmptyParents(startDir, stopDir) {
  let cur = path.resolve(startDir);
  const stop = path.resolve(stopDir);
  while (cur !== stop && cur.startsWith(stop + path.sep)) {
    try {
      const items = fs.readdirSync(cur);
      if (items.length > 0) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

function classifyUserDataFile(relPath, ext) {
  const low = String(relPath || '').toLowerCase();
  const e = String(ext || '').toLowerCase();
  if (/route\.json$/i.test(low) || /(?:^|\/)routes\//.test(low)) {
    return { category: 'routes', category_label: '路线轨迹' };
  }
  if (/(?:^|\/)(?:pipeline|nav_calibration)\//.test(low) || /checkpoint/i.test(low)) {
    return { category: 'runtime', category_label: '断点与校准缓存' };
  }
  if (
    /(?:^|\/)(?:maps|terrain)\//.test(low)
    || /\.(png|jpg|jpeg|webp|bmp)$/i.test(e)
    || /(?:elevation|teleport|boundary|pyramid)/i.test(low)
  ) {
    return { category: 'maps', category_label: '地图与地形底图' };
  }
  return { category: 'reports', category_label: '报告与数据表' };
}

function scanFlowReferencesForUserData(storage, projectStore) {
  const flows = [];
  try {
    const dir = storage?.FLOWS_DIR;
    if (dir && fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        try {
          const txt = fs.readFileSync(path.join(dir, f.name), 'utf8');
          const j = JSON.parse(txt);
          flows.push({
            id: j.id || f.name.replace(/\.json$/i, ''),
            name: j.name || f.name,
            project: j.project || 'global',
            txt,
          });
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  const projectIds = new Set(
    (projectStore && typeof projectStore.list === 'function' ? projectStore.list() : [])
      .map((p) => p.id)
      .filter((id) => id && id !== 'global' && id !== 'tools'),
  );
  return { flows, projectIds };
}

function enrichUserDataFiles(files, { flows, projectIds }) {
  // First pass: direct path matches & folder-level project ownership
  const topDirProjects = new Map();
  const initial = files.map((f) => {
    const cls = classifyUserDataFile(f.path, f.ext);
    const refs = [];
    for (const fl of flows) {
      if (fl.txt.includes(f.path) || (f.name.length >= 10 && !/^checkpoint\.json$/i.test(f.name) && fl.txt.includes(f.name))) {
        refs.push({ id: fl.id, name: fl.name, project: fl.project });
      }
    }
    let proj = '';
    const segs = f.path.split('/');
    for (const seg of segs) {
      const bare = seg.replace(/\.json$/i, '');
      if (projectIds.has(seg)) { proj = seg; break; }
      if (projectIds.has(bare)) { proj = bare; break; }
    }
    if (!proj && refs.length > 0) {
      const refProjs = [...new Set(refs.map((r) => r.project).filter(Boolean))];
      if (refProjs.length === 1) proj = refProjs[0];
      else if (refProjs.length > 1) proj = 'global';
    }
    const topDir = segs.length > 1 ? segs[0] : '';
    if (topDir && proj && proj !== 'global' && !['routes', 'pipeline', 'nav_calibration'].includes(topDir)) {
      if (!topDirProjects.has(topDir)) topDirProjects.set(topDir, new Set());
      topDirProjects.get(topDir).add(proj);
    }
    return {
      ...f,
      ...cls,
      project: proj,
      in_use: refs.length > 0,
      referenced_by: refs,
      is_image: /\.(png|jpg|jpeg|webp|gif|svg)$/i.test(f.ext || ''),
      preview_url: /\.(png|jpg|jpeg|webp|gif|svg)$/i.test(f.ext || '')
        ? `/media/user-data/${f.path.split('/').map(encodeURIComponent).join('/')}`
        : '',
    };
  });

  // Second pass: inherit single-owner topDir project for sibling files in the same project workspace folder
  return initial.map((f) => {
    if (f.project) return f;
    const topDir = f.path.includes('/') ? f.path.split('/')[0] : '';
    const owners = topDir ? topDirProjects.get(topDir) : null;
    if (owners && owners.size === 1) {
      return { ...f, project: [...owners][0] };
    }
    return f;
  });
}

function registerUserDataRoutes(router) {
  router.add('GET', '/api/user-data', async (ctx) => {
    const userDataDir = path.join(ctx.services.dataDir, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    const sp = ctx.url.searchParams;
    const prefix = sp.get('prefix') || '';
    const projectFilter = String(sp.get('project') || '').trim();
    const catFilter = String(sp.get('category') || '').trim();
    const q = String(sp.get('q') || '').trim().toLowerCase();

    const rawFiles = listUserDataRecursive(userDataDir, prefix);
    const refCtx = scanFlowReferencesForUserData(ctx.services.storage, ctx.services.projectStore);
    const allEnriched = enrichUserDataFiles(rawFiles, refCtx);

    const categoryCounts = { maps: 0, routes: 0, runtime: 0, reports: 0 };
    let projectScoped = allEnriched;
    if (projectFilter && projectFilter !== 'all') {
      if (projectFilter === 'unassigned') {
        projectScoped = allEnriched.filter((f) => !f.project);
      } else {
        projectScoped = allEnriched.filter((f) => f.project === projectFilter || f.project === 'global');
      }
    }
    for (const f of projectScoped) {
      if (categoryCounts[f.category] !== undefined) categoryCounts[f.category] += 1;
    }

    let files = projectScoped;
    if (catFilter && catFilter !== 'all') {
      files = files.filter((f) => f.category === catFilter);
    }
    if (q) {
      files = files.filter((f) => (
        f.path.toLowerCase().includes(q)
        || (f.referenced_by || []).some((r) => r.name.toLowerCase().includes(q))
      ));
    }

    const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
    sendJson(ctx.res, 200, {
      ok: true,
      root: 'user-data',
      count: files.length,
      total_count: allEnriched.length,
      total_bytes: totalBytes,
      category_counts: categoryCounts,
      files,
    });
  });

  router.add('GET', '/api/user-data/preview', async (ctx) => {
    const userDataDir = path.join(ctx.services.dataDir, 'user-data');
    const rawPath = ctx.url.searchParams.get('path') || '';
    const resolved = resolveInsideUserData(userDataDir, rawPath);
    if (!resolved) { sendError(ctx.res, 400, '无效的文件路径'); return; }
    if (!fs.existsSync(resolved.full) || !fs.statSync(resolved.full).isFile()) {
      sendError(ctx.res, 404, `文件不存在：${resolved.rel}`);
      return;
    }
    const ext = path.extname(resolved.rel).toLowerCase();
    const st = fs.statSync(resolved.full);
    if (/\.(png|jpg|jpeg|webp|gif|svg)$/i.test(ext)) {
      sendJson(ctx.res, 200, {
        ok: true,
        kind: 'image',
        path: resolved.rel,
        size: st.size,
        url: `/media/user-data/${resolved.rel.split('/').map(encodeURIComponent).join('/')}`,
      });
      return;
    }
    if (/\.(json|csv|txt|md|log|yaml|yml)$/i.test(ext)) {
      const raw = fs.readFileSync(resolved.full, 'utf8');
      let display = raw;
      if (ext === '.json' && raw.length <= 262144) {
        try { display = JSON.stringify(JSON.parse(raw), null, 2); } catch { /* keep raw */ }
      }
      const truncated = display.length > 65536;
      sendJson(ctx.res, 200, {
        ok: true,
        kind: 'text',
        path: resolved.rel,
        size: st.size,
        truncated,
        content: truncated ? `${display.slice(0, 65536)}\n…(已截断，完整大小 ${st.size} 字节)` : display,
      });
      return;
    }
    sendJson(ctx.res, 200, {
      ok: true,
      kind: 'binary',
      path: resolved.rel,
      size: st.size,
      note: '二进制数据文件（如模型/权重）不支持文本预览。',
    });
  });

  router.add('GET', '/api/user-data/file', async (ctx) => {
    const userDataDir = path.join(ctx.services.dataDir, 'user-data');
    const rawPath = ctx.url.searchParams.get('path') || '';
    const resolved = resolveInsideUserData(userDataDir, rawPath);
    if (!resolved) {
      sendError(ctx.res, 400, '无效的用户数据路径');
      return;
    }
    if (!fs.existsSync(resolved.full) || !fs.statSync(resolved.full).isFile()) {
      sendError(ctx.res, 404, `文件不存在：${resolved.rel}`);
      return;
    }
    await serveFile(ctx.res, resolved.full, mimeOf(resolved.full));
  });

  router.add('POST', '/api/user-data/upload', async (ctx) => {
    const userDataDir = path.join(ctx.services.dataDir, 'user-data');
    const body = await ctx.body(120 * 1024 * 1024);
    const rawPath = body?.path || body?.name || '';
    const resolved = resolveInsideUserData(userDataDir, rawPath);
    if (!resolved) {
      sendError(ctx.res, 400, '无效的上传目标路径（不能包含 .. 或绝对盘符）');
      return;
    }
    let buf = null;
    if (typeof body?.data_base64 === 'string' || typeof body?.data === 'string') {
      const b64 = String(body.data_base64 ?? body.data).replace(/^data:[^;]+;base64,/, '');
      buf = Buffer.from(b64, 'base64');
    } else if (typeof body?.text === 'string') {
      buf = Buffer.from(body.text, 'utf8');
    } else {
      sendError(ctx.res, 400, '缺少文件内容（需要 data_base64 或 text）');
      return;
    }
    fs.mkdirSync(path.dirname(resolved.full), { recursive: true });
    fs.writeFileSync(resolved.full, buf);
    const st = fs.statSync(resolved.full);
    const dir = path.posix.dirname(resolved.rel);
    const file = {
      path: resolved.rel,
      name: path.posix.basename(resolved.rel),
      dir: dir === '.' ? '' : dir,
      size: st.size,
      ext: path.extname(resolved.rel).toLowerCase(),
      mtime: st.mtime.toISOString(),
      url: `/api/user-data/file?path=${encodeURIComponent(resolved.rel)}`,
    };
    ctx.services.broadcast?.({ type: 'user_data_updated', action: 'upload', path: resolved.rel });
    sendJson(ctx.res, 200, { ok: true, file });
  });

  router.add('DELETE', '/api/user-data/file', async (ctx) => {
    const userDataDir = path.join(ctx.services.dataDir, 'user-data');
    const rawPath = ctx.url.searchParams.get('path') || '';
    const force = ctx.url.searchParams.get('force') === '1' || ctx.url.searchParams.get('force') === 'true';
    const resolved = resolveInsideUserData(userDataDir, rawPath);
    if (!resolved) {
      sendError(ctx.res, 400, '无效的文件路径');
      return;
    }
    if (!fs.existsSync(resolved.full) || !fs.statSync(resolved.full).isFile()) {
      sendError(ctx.res, 404, `文件不存在：${resolved.rel}`);
      return;
    }
    if (!force) {
      const refCtx = scanFlowReferencesForUserData(ctx.services.storage, ctx.services.projectStore);
      const hit = enrichUserDataFiles([{
        path: resolved.rel,
        name: path.posix.basename(resolved.rel),
        ext: path.extname(resolved.rel).toLowerCase(),
      }], refCtx)[0];
      if (hit?.in_use) {
        sendJson(ctx.res, 409, {
          ok: false,
          in_use: true,
          path: resolved.rel,
          referenced_by: hit.referenced_by,
          error: `数据文件「${resolved.rel}」正在被 ${hit.referenced_by.length} 个任务流引用，直接删除可能导致任务运行失败`,
        });
        return;
      }
    }
    fs.unlinkSync(resolved.full);
    pruneEmptyParents(path.dirname(resolved.full), userDataDir);
    ctx.services.broadcast?.({ type: 'user_data_updated', action: 'delete', path: resolved.rel });
    sendJson(ctx.res, 200, { ok: true, deleted: resolved.rel, forced: Boolean(force) });
  });

  router.add('POST', '/api/user-data/build-pyramid', async (ctx) => {
    const userDataDir = path.join(ctx.services.dataDir, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    const body = await ctx.body();

    const outDirResolved = resolveOutputDirInsideUserData(userDataDir, body?.output_dir ?? 'maps');
    if (!outDirResolved) {
      sendError(ctx.res, 400, '无效的输出目录（必须位于 user-data/ 内部）');
      return;
    }
    const prefixRaw = String(body?.prefix || 'map').trim();
    const prefix = prefixRaw.replace(/[^a-zA-Z0-9_.-]/g, '_');
    if (!prefix) {
      sendError(ctx.res, 400, '无效的输出前缀 prefix');
      return;
    }

    let sourcePath = '';
    const rawSrc = String(body?.source_path || '').trim();
    if (rawSrc) {
      if (path.isAbsolute(rawSrc) && fs.existsSync(rawSrc) && fs.statSync(rawSrc).isFile()) {
        sourcePath = path.resolve(rawSrc);
      } else {
        const inside = resolveInsideUserData(userDataDir, rawSrc);
        if (inside && fs.existsSync(inside.full) && fs.statSync(inside.full).isFile()) {
          sourcePath = inside.full;
        } else {
          sendError(ctx.res, 404, `源地图文件不存在：${rawSrc}`);
          return;
        }
      }
    }

    let tilesDir = '';
    const rawTiles = String(body?.tiles_dir || '').trim();
    if (!sourcePath && rawTiles) {
      if (path.isAbsolute(rawTiles) && fs.existsSync(rawTiles) && fs.statSync(rawTiles).isDirectory()) {
        tilesDir = path.resolve(rawTiles);
      } else {
        const insideDir = resolveOutputDirInsideUserData(userDataDir, rawTiles);
        if (insideDir && fs.existsSync(insideDir.full) && fs.statSync(insideDir.full).isDirectory()) {
          tilesDir = insideDir.full;
        } else {
          sendError(ctx.res, 404, `瓦片目录不存在：${rawTiles}`);
          return;
        }
      }
    }

    if (!sourcePath && !tilesDir) {
      sendError(ctx.res, 400, '需要提供 source_path（源地图文件）或 tiles_dir（瓦片目录）');
      return;
    }

    const factors = Array.isArray(body?.factors) && body.factors.length
      ? body.factors.map((v) => Math.max(1, Math.min(32, Math.round(Number(v) || 0)))).filter((v) => v >= 1)
      : [2, 8];
    const customPath = ctx.services.configStore?.getSettings()?.vision_pro_path || '';
    if (!visionBackend.isProAvailable(customPath)) {
      sendError(ctx.res, 503, '地图金字塔构建依赖专业视觉引擎 (Vision Pro)，当前未检测到可用二进制');
      return;
    }

    const res = await visionBackend.buildPyramid({
      sourcePath,
      tilesDir,
      outputDir: outDirResolved.full,
      prefix,
      factors,
      canvasSize: body?.canvas_size ? Number(body.canvas_size) : undefined,
      tileSize: body?.tile_size ? Number(body.tile_size) : undefined,
      tileOffset: body?.tile_offset !== undefined && body?.tile_offset !== '' ? Number(body.tile_offset) : undefined,
    }, { customPath });

    const rootResolved = path.resolve(userDataDir);
    const outputs = (res?.outputs || []).map((o) => {
      const rel = path.relative(rootResolved, path.resolve(o.path)).replace(/\\/g, '/');
      let size = 0;
      try { size = fs.statSync(o.path).size; } catch { /* ignore */ }
      return {
        factor: o.factor,
        width: o.width,
        height: o.height,
        size,
        path: rel,
        filename: o.filename,
        url: `/api/user-data/file?path=${encodeURIComponent(rel)}`,
      };
    });

    ctx.services.broadcast?.({ type: 'user_data_updated', action: 'build_pyramid', prefix });
    sendJson(ctx.res, 200, {
      ok: true,
      sourceWidth: res?.sourceWidth || 0,
      sourceHeight: res?.sourceHeight || 0,
      outputs,
      backend: res?.backend || 'pro',
    });
  });
}

module.exports = { registerUserDataRoutes, normalizeUserRel, resolveInsideUserData };
