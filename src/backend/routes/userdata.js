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

function registerUserDataRoutes(router) {
  router.add('GET', '/api/user-data', async (ctx) => {
    const userDataDir = path.join(ctx.services.dataDir, 'user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    const prefix = ctx.url.searchParams.get('prefix') || '';
    const files = listUserDataRecursive(userDataDir, prefix);
    const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
    sendJson(ctx.res, 200, {
      ok: true,
      root: 'user-data',
      count: files.length,
      total_bytes: totalBytes,
      files,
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
    const resolved = resolveInsideUserData(userDataDir, rawPath);
    if (!resolved) {
      sendError(ctx.res, 400, '无效的文件路径');
      return;
    }
    if (!fs.existsSync(resolved.full) || !fs.statSync(resolved.full).isFile()) {
      sendError(ctx.res, 404, `文件不存在：${resolved.rel}`);
      return;
    }
    fs.unlinkSync(resolved.full);
    pruneEmptyParents(path.dirname(resolved.full), userDataDir);
    ctx.services.broadcast?.({ type: 'user_data_updated', action: 'delete', path: resolved.rel });
    sendJson(ctx.res, 200, { ok: true, deleted: resolved.rel });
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
