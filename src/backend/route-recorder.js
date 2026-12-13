'use strict';

const fs = require('node:fs');
const path = require('node:path');
const winhelper = require('../engine/winhelper');
const visionBackend = require('../engine/vision-backend');
const { createMapTracker } = require('../engine/map-tracker');
const {
  dist2d,
  bearingDeg,
  angleDiffDeg,
  normalizeWaypoints,
  smoothRoutePoints,
} = require('../engine/route-follower');
const {
  clusterStuckHotspots,
  optimizeRouteWithAvoidZones,
} = require('../engine/nav/route-planner');

function normalizeRelPath(raw) {
  const cleaned = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0') || /^[a-zA-Z]:/.test(cleaned)) {
    return '';
  }
  const stripped = cleaned.startsWith('user-data/') ? cleaned.slice('user-data/'.length) : cleaned;
  return stripped.replace(/^\/+/, '').trim();
}

function resolveUserDataFile(userDataDir, rawRel) {
  const rel = normalizeRelPath(rawRel);
  if (!rel) return null;
  const root = path.resolve(userDataDir);
  const full = path.resolve(root, rel);
  if (!full.startsWith(root + path.sep)) return null;
  return { rel, full };
}

function sanitizeFileName(name, fallback = 'recorded_route') {
  const cleaned = String(name || '')
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 80);
  return cleaned || fallback;
}

function normalizeRouteDoc(raw, relPath = '') {
  const doc = (raw && typeof raw === 'object') ? raw : {};
  const rawStrokes = Array.isArray(doc.strokes) ? doc.strokes : [];
  const strokes = [];
  for (let i = 0; i < rawStrokes.length; i += 1) {
    const s = rawStrokes[i];
    if (Array.isArray(s)) {
      const pts = normalizeWaypoints(s);
      strokes.push({ label: `第 ${i + 1} 段`, points: pts });
    } else if (s && typeof s === 'object' && Array.isArray(s.points)) {
      const pts = normalizeWaypoints(s.points);
      strokes.push({
        label: String(s.label || `第 ${i + 1} 段`),
        points: pts,
        ...(s.startTeleport ? { startTeleport: s.startTeleport } : {}),
        ...(s.note ? { note: String(s.note) } : {}),
      });
    }
  }
  // Single flat points array fallback
  if (strokes.length === 0 && Array.isArray(doc.points)) {
    strokes.push({ label: '第 1 段', points: normalizeWaypoints(doc.points) });
  }

  const baseName = relPath ? path.posix.basename(relPath).replace(/\.[a-z0-9_-]*route\.json$/i, '') : '未命名路线';
  const rawScope = (doc.scope && typeof doc.scope === 'object') ? doc.scope : {};
  const scope = {
    project: String(rawScope.project || doc.project || '').trim(),
    flowId: String(rawScope.flowId || doc.flowId || '').trim(),
  };
  return {
    format: doc.format === 'meo-route' ? 'meo-route' : (doc.format || 'meo-route'),
    version: Number(doc.version || 1),
    name: String(doc.name || baseName),
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
    scope,
    worldSize: Math.max(256, Number(doc.worldSize || 8192)),
    metersPerPixel: Math.max(0.01, Number(doc.metersPerPixel || 1)),
    map: (doc.map && typeof doc.map === 'object') ? { ...doc.map } : {},
    meta: (doc.meta && typeof doc.meta === 'object') ? { ...doc.meta } : {},
    noGoZones: Array.isArray(doc.noGoZones) ? doc.noGoZones : [],
    strokes,
  };
}

function computeRouteStats(route) {
  const strokes = Array.isArray(route?.strokes) ? route.strokes : [];
  let waypointCount = 0;
  let totalLengthPx = 0;
  let maxSegmentPx = 0;
  let sharpTurnCount = 0;
  let actionCount = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

  for (const s of strokes) {
    const pts = Array.isArray(s?.points) ? s.points : [];
    waypointCount += pts.length;
    for (let i = 0; i < pts.length; i += 1) {
      const p = pts[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
      if ((p.climbMs || 0) > 0 || (p.descendMs || 0) > 0 || (p.pauseSec || 0) > 0 || p.tag) {
        actionCount += 1;
      }
      if (i > 0) {
        const d = dist2d(pts[i - 1].x, pts[i - 1].y, p.x, p.y);
        totalLengthPx += d;
        if (d > maxSegmentPx) maxSegmentPx = d;
      }
      if (i > 0 && i < pts.length - 1) {
        const b1 = bearingDeg(pts[i - 1].x, pts[i - 1].y, p.x, p.y);
        const b2 = bearingDeg(p.x, p.y, pts[i + 1].x, pts[i + 1].y);
        if (Math.abs(angleDiffDeg(b1, b2)) >= 60) sharpTurnCount += 1;
      }
    }
  }

  return {
    strokeCount: strokes.length,
    waypointCount,
    totalLengthPx: Math.round(totalLengthPx * 10) / 10,
    maxSegmentPx: Math.round(maxSegmentPx * 10) / 10,
    sharpTurnCount,
    actionCount,
    bounds: Number.isFinite(minX)
      ? { minX: Math.round(minX), minY: Math.round(minY), maxX: Math.round(maxX), maxY: Math.round(maxY) }
      : null,
  };
}

function listAllUserFiles(userDataDir) {
  const root = path.resolve(userDataDir);
  if (!fs.existsSync(root)) return [];
  const files = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile()) {
        files.push({
          rel: path.relative(root, full).replace(/\\/g, '/'),
          full,
        });
      }
    }
  }
  return files;
}

function inferMapAssetsForRoute(userDataDir, relPath, route) {
  const all = listAllUserFiles(userDataDir);
  const mapImages = all
    .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f.rel))
    .map((f) => f.rel);

  let coarseDataPath = route?.map?.coarseDataPath || '';
  let fineDataPath = route?.map?.fineDataPath || '';

  if (!coarseDataPath && relPath) {
    // Match by shared stem tokens (e.g. "gzhzr-xysg-1" -> "gzhzr_xysg_1_d8.png")
    const base = path.posix.basename(relPath).toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const tokens = base.split('_').filter((t) => t.length >= 2 && !/^(full|json|route|smooth|[a-z0-9_-]*route)$/i.test(t));
    let bestCoarse = '';
    let bestScore = 0;
    for (const img of mapImages) {
      const low = img.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (low.includes(tok)) score += tok.length;
      }
      if (low.includes('_d8.')) score += 5;
      else if (low.includes('_d4.')) score += 3;
      if (score > bestScore) {
        bestScore = score;
        bestCoarse = img;
      }
    }
    if (bestCoarse && bestScore >= 4) {
      coarseDataPath = bestCoarse;
      const candFine = bestCoarse.replace(/_d8(\.[a-z]+)$/i, '_d2$1');
      if (candFine !== bestCoarse && mapImages.includes(candFine)) {
        fineDataPath = candFine;
      }
    }
  }

  return { coarseDataPath, fineDataPath };
}

function readMapMetaStore(userDataDir) {
  const fp = path.join(userDataDir, 'maps', 'maps.meta.json');
  if (!fs.existsSync(fp)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  } catch {
    return {};
  }
}

function writeMapMetaStore(userDataDir, store) {
  const dir = path.join(userDataDir, 'maps');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'maps.meta.json'), JSON.stringify(store || {}, null, 2), 'utf8');
}

function listAvailableMapPresets(userDataDir, filter = {}) {
  const all = listAllUserFiles(userDataDir);
  const metaStore = readMapMetaStore(userDataDir);
  const byPrefix = new Map();
  for (const f of all) {
    const m = f.rel.match(/^(.+)_d(\d+)\.(png|jpg|jpeg|webp)$/i);
    if (!m) continue;
    const prefix = m[1];
    const factor = Number(m[2]);
    if (!byPrefix.has(prefix)) byPrefix.set(prefix, { prefix, levels: [] });
    byPrefix.get(prefix).levels.push({ factor, path: f.rel });
  }
  const presets = [];
  const seenIds = new Set();
  for (const [prefix, info] of byPrefix.entries()) {
    info.levels.sort((a, b) => b.factor - a.factor);
    const coarse = info.levels[0];
    const fine = info.levels.length > 1 ? info.levels[info.levels.length - 1] : null;
    const m = metaStore[prefix] || {};
    seenIds.add(prefix);
    presets.push({
      id: prefix,
      name: String(m.name || path.posix.basename(prefix)),
      scope: {
        project: String(m.project || m.scope?.project || '').trim(),
        flowId: String(m.flowId || m.scope?.flowId || '').trim(),
      },
      worldSize: Math.max(256, Number(m.worldSize || 8192)),
      metersPerPixel: Math.max(0.01, Number(m.metersPerPixel || 1)),
      coarseDataPath: coarse.path,
      coarseFactor: coarse.factor,
      fineDataPath: fine && fine.factor < coarse.factor ? fine.path : '',
      fineFactor: fine && fine.factor < coarse.factor ? fine.factor : 0,
      previewUrl: `/api/user-data/file?path=${encodeURIComponent(coarse.path)}`,
      finePreviewUrl: fine && fine.factor < coarse.factor
        ? `/api/user-data/file?path=${encodeURIComponent(fine.path)}`
        : '',
    });
  }
  // Include single-image uploaded maps registered in maps.meta.json (without _d8/_d2 suffix)
  for (const [id, m] of Object.entries(metaStore)) {
    if (seenIds.has(id) || !m || !m.coarseDataPath) continue;
    const resolved = resolveUserDataFile(userDataDir, m.coarseDataPath);
    if (!resolved || !fs.existsSync(resolved.full)) continue;
    presets.push({
      id,
      name: String(m.name || path.posix.basename(id)),
      scope: {
        project: String(m.project || m.scope?.project || '').trim(),
        flowId: String(m.flowId || m.scope?.flowId || '').trim(),
      },
      worldSize: Math.max(256, Number(m.worldSize || 8192)),
      metersPerPixel: Math.max(0.01, Number(m.metersPerPixel || 1)),
      coarseDataPath: m.coarseDataPath,
      coarseFactor: Math.max(1, Number(m.coarseFactor || 1)),
      fineDataPath: String(m.fineDataPath || ''),
      fineFactor: Math.max(0, Number(m.fineFactor || 0)),
      previewUrl: `/api/user-data/file?path=${encodeURIComponent(m.coarseDataPath)}`,
      finePreviewUrl: m.fineDataPath
        ? `/api/user-data/file?path=${encodeURIComponent(m.fineDataPath)}`
        : '',
    });
  }

  const filterProj = String(filter?.project || '').trim();
  const filterFlow = String(filter?.flowId || '').trim();
  const filtered = presets.filter((p) => {
    if (filterProj && p.scope.project && p.scope.project !== filterProj) return false;
    if (filterFlow && p.scope.flowId && p.scope.flowId !== filterFlow) return false;
    return true;
  });
  filtered.sort((a, b) => a.id.localeCompare(b.id));
  return filtered;
}

function createRouteRecorder({ dataDir, configStore, broadcast } = {}) {
  const userDataDir = path.join(dataDir, 'user-data');

  let session = null;

  function getVisionOpts() {
    const cfg = configStore?.getSettings?.() || {};
    return {
      mode: cfg.vision_backend || 'auto',
      customPath: cfg.vision_pro_path || '',
    };
  }

  function makeRecorderSdk(hwnd) {
    let lastCap = null;
    const captureFresh = async (fresh = true) => {
      if (!fresh && lastCap) return lastCap;
      const prevId = lastCap?.captureId || 0;
      const cap = await winhelper.call('capture_client', { hwnd }, 10000);
      if (prevId && prevId !== cap?.captureId) {
        winhelper.call('release_capture', { captureId: prevId }, 3000).catch(() => {});
      }
      lastCap = cap;
      return cap;
    };

    const sdk = {
      log: () => {},
      capture: captureFresh,
      registerImage: async (key, opts = {}) => {
        const vOpts = getVisionOpts();
        const payload = { key: String(key || '').trim() };
        if (opts.dataPath) {
          const resolved = resolveUserDataFile(userDataDir, opts.dataPath);
          if (!resolved || !fs.existsSync(resolved.full)) {
            throw new Error(`找不到离线地图文件: ${opts.dataPath}`);
          }
          payload.path = resolved.full;
        } else if (opts.path) {
          payload.path = opts.path;
        }
        return visionBackend.registerImage(payload, vOpts);
      },
      matchInImage: async (sourceKey, opts = {}) => {
        const vOpts = getVisionOpts();
        const cap = await captureFresh(opts.fresh !== false);
        if (!cap || !cap.captureId) return { found: false, score: 0, x: 0, y: 0 };
        const params = {
          sourceKey: String(sourceKey || ''),
          templateCaptureId: cap.captureId,
          templateRegion: String(opts.templateRegion || ''),
          threshold: Number(opts.threshold ?? 0.55),
          region: String(opts.region || ''),
          scales: String(opts.scales || '1.0'),
          grayscale: opts.grayscale !== false,
          feature: String(opts.feature || ''),
          autoMask: opts.autoMask,
          maxResults: 1,
        };
        return visionBackend.matchTemplate(params, vOpts);
      },
      hsvBlobAnalyze: async (opts = {}) => {
        const vOpts = getVisionOpts();
        const cap = await captureFresh(opts.fresh !== false);
        if (!cap || !cap.captureId) return { found: false, blobs: [] };
        return visionBackend.hsvBlobAnalyze({
          captureId: cap.captureId,
          region: String(opts.region || ''),
          hsvSpace: String(opts.hsvSpace || 'deg'),
          hMin: Number(opts.hMin ?? 0),
          hMax: Number(opts.hMax ?? 360),
          sMin: Number(opts.sMin ?? 0),
          sMax: Number(opts.sMax ?? 100),
          vMin: Number(opts.vMin ?? 0),
          vMax: Number(opts.vMax ?? 100),
          minArea: Number(opts.minArea ?? 10),
          maxArea: Number(opts.maxArea ?? 0),
          maxBlobs: Number(opts.maxBlobs ?? 6),
          computeHeading: opts.computeHeading !== false,
          sortBy: String(opts.sortBy || ''),
          ...(opts.nearX !== undefined ? { nearX: Number(opts.nearX) } : {}),
          ...(opts.nearY !== undefined ? { nearY: Number(opts.nearY) } : {}),
        }, vOpts);
      },
      release: () => {
        if (lastCap?.captureId) {
          winhelper.call('release_capture', { captureId: lastCap.captureId }, 3000).catch(() => {});
          lastCap = null;
        }
      },
      captureFresh,
    };
    return sdk;
  }

  function buildStatus() {
    if (!session) {
      return {
        recording: false,
        paused: false,
        name: '',
        savePath: '',
        windowTitle: '',
        strokeIndex: 0,
        strokeCount: 0,
        waypointCount: 0,
        lastPose: null,
        keyStates: {},
        pendingClimbMs: 0,
        pendingDescendMs: 0,
        startedAt: null,
        elapsedSec: 0,
        map: {},
        worldSize: 8192,
      };
    }
    const strokes = session.route.strokes || [];
    const waypointCount = strokes.reduce((acc, s) => acc + (s.points?.length || 0), 0);
    return {
      recording: true,
      paused: Boolean(session.paused),
      name: session.route.name,
      savePath: session.savePath,
      windowTitle: session.windowTitle,
      strokeIndex: Math.max(0, strokes.length - 1),
      strokeCount: strokes.length,
      waypointCount,
      lastPose: session.lastPose,
      keyStates: { ...session.keyStates },
      pendingClimbMs: Math.round(session.pendingClimbMs),
      pendingDescendMs: Math.round(session.pendingDescendMs),
      startedAt: session.startedAt,
      elapsedSec: Math.round((Date.now() - session.startedAtMs) / 100) / 10,
      map: session.route.map,
      worldSize: session.route.worldSize,
      lastError: session.lastError || '',
    };
  }

  function emitStatus() {
    broadcast?.({ type: 'route_record_status', status: buildStatus() });
  }

  async function updateHud() {
    if (!session) return;
    try {
      const st = buildStatus();
      const stateTag = st.paused ? '⏸ 已暂停' : '🔴 3D 录制中';
      const poseStr = st.lastPose?.found
        ? `(${Math.round(st.lastPose.x)}, ${Math.round(st.lastPose.y)})`
        : '定位中...';
      const vTag = st.keyStates.space ? ' · ⬆爬升' : (st.keyStates.ctrl ? ' · ⬇下降' : '');
      await winhelper.call('hud_update', {
        title: `${stateTag} · ${st.name}`,
        text: `第 ${st.strokeCount} 段 · ${st.waypointCount} 路点 · ${poseStr}${vTag}`,
        accent: st.paused ? '#f59e0b' : '#ef4444',
      }, 2000);
    } catch { /* non-fatal */ }
  }

  function listRoutes(filter = {}) {
    fs.mkdirSync(userDataDir, { recursive: true });
    const all = listAllUserFiles(userDataDir);
    const filterProj = String(filter?.project || '').trim();
    const filterFlow = String(filter?.flowId || '').trim();
    const routes = [];
    for (const f of all) {
      if (!/\.[a-z0-9_-]*route\.json$/i.test(f.rel)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(f.full, 'utf8'));
        const doc = normalizeRouteDoc(raw, f.rel);
        if (filterProj && doc.scope.project && doc.scope.project !== filterProj) continue;
        if (filterFlow && doc.scope.flowId && doc.scope.flowId !== filterFlow) continue;
        const inferred = inferMapAssetsForRoute(userDataDir, f.rel, doc);
        if (inferred.coarseDataPath && !doc.map.coarseDataPath) doc.map.coarseDataPath = inferred.coarseDataPath;
        if (inferred.fineDataPath && !doc.map.fineDataPath) doc.map.fineDataPath = inferred.fineDataPath;
        const stats = computeRouteStats(doc);
        const st = fs.statSync(f.full);
        routes.push({
          path: f.rel,
          name: doc.name,
          scope: doc.scope,
          format: f.rel.toLowerCase().endsWith('.meoroute.json') ? 'meo-route' : 'imported-route',
          size: st.size,
          mtime: st.mtime.toISOString(),
          worldSize: doc.worldSize,
          metersPerPixel: doc.metersPerPixel,
          map: doc.map,
          previewUrl: doc.map.coarseDataPath
            ? `/api/user-data/file?path=${encodeURIComponent(doc.map.coarseDataPath)}`
            : '',
          finePreviewUrl: doc.map.fineDataPath
            ? `/api/user-data/file?path=${encodeURIComponent(doc.map.fineDataPath)}`
            : '',
          stats,
        });
      } catch { /* skip malformed */ }
    }
    routes.sort((a, b) => b.mtime.localeCompare(a.mtime));
    return {
      ok: true,
      count: routes.length,
      routes,
      mapPresets: listAvailableMapPresets(userDataDir, filter),
    };
  }

  function createRoute(opts = {}) {
    const o = (opts && typeof opts === 'object') ? opts : {};
    const name = String(o.name || '').trim() || `新建路线_${Date.now().toString().slice(-4)}`;
    const project = String(o.project || o.scope?.project || '').trim();
    const flowId = String(o.flowId || o.scope?.flowId || '').trim();
    const folder = project ? `routes/${sanitizeFileName(project, 'default')}` : 'routes';
    const relPath = String(o.path || '').trim() || `${folder}/${sanitizeFileName(name)}.meoroute.json`;
    const route = {
      format: 'meo-route',
      version: 1,
      name,
      scope: { project, flowId },
      worldSize: Math.max(256, Number(o.worldSize || 8192)),
      metersPerPixel: Math.max(0.01, Number(o.metersPerPixel || 1)),
      map: {
        coarseDataPath: String(o.coarseDataPath || '').trim(),
        fineDataPath: String(o.fineDataPath || '').trim(),
        coarseFactor: Math.max(1, Number(o.coarseFactor || 8)),
        fineFactor: Math.max(0, Number(o.fineFactor || 2)),
      },
      strokes: [{ label: '第 1 段', points: [] }],
    };
    return saveRoute(relPath, route);
  }

  function deleteRoute(rawRel) {
    const resolved = resolveUserDataFile(userDataDir, rawRel);
    if (!resolved) throw new Error('无效的路线路径');
    if (!fs.existsSync(resolved.full)) throw new Error(`路线文件不存在: ${resolved.rel}`);
    fs.unlinkSync(resolved.full);
    return { ok: true, deleted: resolved.rel };
  }

  async function uploadMap(opts = {}) {
    const o = (opts && typeof opts === 'object') ? opts : {};
    const b64Raw = String(o.imageBase64 || o.base64 || o.data || '').trim();
    if (!b64Raw) throw new Error('缺少地图图片数据 (imageBase64)');
    const stripped = b64Raw.includes(',') && b64Raw.startsWith('data:') ? b64Raw.slice(b64Raw.indexOf(',') + 1) : b64Raw;
    const buf = Buffer.from(stripped, 'base64');
    if (!buf.length) throw new Error('地图图片数据为空');

    const origName = String(o.filename || o.name || 'map.png').trim();
    const extMatch = origName.match(/\.(png|jpg|jpeg|webp)$/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : 'png';
    const stem = sanitizeFileName(String(o.name || origName.replace(/\.[^.]+$/, '')), 'custom_map');
    const project = String(o.project || o.scope?.project || '').trim();
    const flowId = String(o.flowId || o.scope?.flowId || '').trim();
    const subDir = project ? `maps/${sanitizeFileName(project, 'default')}` : 'maps';
    const outDir = path.join(userDataDir, subDir);
    fs.mkdirSync(outDir, { recursive: true });

    const srcRel = `${subDir}/${stem}_src.${ext}`;
    const srcFull = path.join(userDataDir, srcRel);
    fs.writeFileSync(srcFull, buf);

    const wantPyramid = o.buildPyramid !== false;
    const factors = Array.isArray(o.factors) && o.factors.length
      ? o.factors.map(Number).filter((n) => Number.isFinite(n) && n >= 1 && n <= 32)
      : [8, 2];

    let coarseDataPath = srcRel;
    let coarseFactor = 1;
    let fineDataPath = '';
    let fineFactor = 0;
    let pyramidBuilt = false;
    let sourceWidth = 0;
    let sourceHeight = 0;

    if (wantPyramid && typeof visionBackend.buildPyramid === 'function') {
      try {
        const pyr = await visionBackend.buildPyramid({
          sourcePath: srcFull,
          outputDir: outDir,
          prefix: stem,
          factors,
        }, getVisionOpts());
        if (pyr && pyr.ok && Array.isArray(pyr.outputs) && pyr.outputs.length) {
          pyramidBuilt = true;
          sourceWidth = Number(pyr.sourceWidth || 0);
          sourceHeight = Number(pyr.sourceHeight || 0);
          const sorted = [...pyr.outputs].sort((a, b) => Number(b.factor) - Number(a.factor));
          coarseDataPath = `${subDir}/${sorted[0].filename}`;
          coarseFactor = Number(sorted[0].factor);
          if (sorted.length > 1) {
            fineDataPath = `${subDir}/${sorted[sorted.length - 1].filename}`;
            fineFactor = Number(sorted[sorted.length - 1].factor);
          }
          // Remove redundant raw source copy if pyramid outputs exist and caller didn't request keeping raw
          if (o.keepSource !== true) {
            try { fs.unlinkSync(srcFull); } catch { /* ignore */ }
          }
        }
      } catch { /* graceful fallback to single-level map */ }
    }

    const id = `${subDir}/${stem}`;
    const worldSize = Math.max(256, Number(o.worldSize || Math.max(sourceWidth, sourceHeight) || 8192));
    const metersPerPixel = Math.max(0.01, Number(o.metersPerPixel || 1));
    const store = readMapMetaStore(userDataDir);
    store[id] = {
      id,
      name: String(o.name || stem),
      project,
      flowId,
      coarseDataPath,
      coarseFactor,
      fineDataPath,
      fineFactor,
      worldSize,
      metersPerPixel,
      pyramidBuilt,
      updatedAt: new Date().toISOString(),
    };
    writeMapMetaStore(userDataDir, store);
    return {
      ok: true,
      map: {
        ...store[id],
        scope: { project, flowId },
        previewUrl: `/api/user-data/file?path=${encodeURIComponent(coarseDataPath)}`,
      },
    };
  }

  function updateMapMeta(id, patch = {}) {
    const key = normalizeRelPath(id);
    if (!key) throw new Error('缺少地图 ID');
    const store = readMapMetaStore(userDataDir);
    const cur = store[key] || { id: key };
    store[key] = {
      ...cur,
      ...(patch.name !== undefined ? { name: String(patch.name).trim() || cur.name } : {}),
      ...(patch.project !== undefined ? { project: String(patch.project || '').trim() } : {}),
      ...(patch.flowId !== undefined ? { flowId: String(patch.flowId || '').trim() } : {}),
      ...(patch.worldSize !== undefined ? { worldSize: Math.max(256, Number(patch.worldSize || 8192)) } : {}),
      ...(patch.metersPerPixel !== undefined ? { metersPerPixel: Math.max(0.01, Number(patch.metersPerPixel || 1)) } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeMapMetaStore(userDataDir, store);
    return { ok: true, id: key, meta: store[key] };
  }

  function deleteMap(id) {
    const key = normalizeRelPath(id);
    if (!key) throw new Error('缺少地图 ID');
    const store = readMapMetaStore(userDataDir);
    const cur = store[key];
    const removedFiles = [];
    const candidates = new Set();
    if (cur?.coarseDataPath) candidates.add(cur.coarseDataPath);
    if (cur?.fineDataPath) candidates.add(cur.fineDataPath);
    for (const f of listAllUserFiles(userDataDir)) {
      if (f.rel === key || f.rel.startsWith(`${key}_d`) || f.rel.startsWith(`${key}_src.`)) {
        candidates.add(f.rel);
      }
    }
    for (const rel of candidates) {
      const resolved = resolveUserDataFile(userDataDir, rel);
      if (resolved && fs.existsSync(resolved.full)) {
        try { fs.unlinkSync(resolved.full); removedFiles.push(resolved.rel); } catch { /* ignore */ }
      }
    }
    delete store[key];
    writeMapMetaStore(userDataDir, store);
    return { ok: true, id: key, removedFiles };
  }

  function loadRoute(rawRel) {
    const resolved = resolveUserDataFile(userDataDir, rawRel);
    if (!resolved) throw new Error('无效的路线路径');
    if (!fs.existsSync(resolved.full)) throw new Error(`路线文件不存在: ${resolved.rel}`);
    const raw = JSON.parse(fs.readFileSync(resolved.full, 'utf8'));
    const route = normalizeRouteDoc(raw, resolved.rel);
    const inferred = inferMapAssetsForRoute(userDataDir, resolved.rel, route);
    if (inferred.coarseDataPath && !route.map.coarseDataPath) route.map.coarseDataPath = inferred.coarseDataPath;
    if (inferred.fineDataPath && !route.map.fineDataPath) route.map.fineDataPath = inferred.fineDataPath;
    return {
      ok: true,
      path: resolved.rel,
      route,
      stats: computeRouteStats(route),
      previewUrl: route.map.coarseDataPath
        ? `/api/user-data/file?path=${encodeURIComponent(route.map.coarseDataPath)}`
        : '',
      finePreviewUrl: route.map.fineDataPath
        ? `/api/user-data/file?path=${encodeURIComponent(route.map.fineDataPath)}`
        : '',
    };
  }

  function saveRoute(rawRel, routeInput, { smooth = false, smoothOpts = null } = {}) {
    const resolved = resolveUserDataFile(userDataDir, rawRel);
    if (!resolved) throw new Error('无效的保存路径（不能包含 .. 或绝对盘符）');
    let rel = resolved.rel;
    let full = resolved.full;
    if (!rel.toLowerCase().endsWith('.json')) {
      rel = `${rel}.meoroute.json`;
      full = path.resolve(userDataDir, rel);
    }
    const route = normalizeRouteDoc(routeInput, rel);
    if (smooth) {
      const sOpts = (smoothOpts && typeof smoothOpts === 'object') ? { ...smoothOpts, preserveObjects: true } : { preserveObjects: true };
      route.strokes = route.strokes.map((s) => ({
        ...s,
        points: normalizeWaypoints(smoothRoutePoints(s.points, sOpts)),
      }));
    }
    const nowIso = new Date().toISOString();
    route.format = 'meo-route';
    route.version = 1;
    if (!route.createdAt) route.createdAt = nowIso;
    route.updatedAt = nowIso;

    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, JSON.stringify(route, null, 2), 'utf8');
    broadcast?.({ type: 'user_data_updated', action: 'save_route', path: rel });
    return {
      ok: true,
      path: rel,
      route,
      stats: computeRouteStats(route),
    };
  }

  function smoothRouteFile(rawRel, opts = {}) {
    const loaded = loadRoute(rawRel);
    const sOpts = {
      maxSegmentPx: Number(opts.maxSegmentPx ?? opts.max_segment_px ?? 110),
      cornerRoundDeg: Number(opts.cornerRoundDeg ?? opts.corner_round_deg ?? 50),
      cornerCutRatio: Number(opts.cornerCutRatio ?? opts.corner_cut_ratio ?? 0.25),
      maxCornerCutPx: Number(opts.maxCornerCutPx ?? opts.max_corner_cut_px ?? 28),
      passes: Number(opts.passes ?? 1),
      preserveObjects: true,
    };
    const beforeStats = loaded.stats;
    const smoothedStrokes = loaded.route.strokes.map((s) => ({
      ...s,
      points: normalizeWaypoints(smoothRoutePoints(s.points, sOpts)),
    }));
    const nextRoute = {
      ...loaded.route,
      name: opts.name || (loaded.route.name.includes('平滑') ? loaded.route.name : `${loaded.route.name} (平滑)`),
      strokes: smoothedStrokes,
      meta: {
        ...(loaded.route.meta || {}),
        smoothedFrom: loaded.path,
        smoothOpts: sOpts,
      },
    };
    const defaultOut = loaded.path
      .replace(/\.[a-z0-9_-]*route\.json$/i, '')
      .replace(/_smooth$/i, '') + '_smooth.meoroute.json';
    const saveAs = String(opts.saveAs || opts.save_as || defaultOut).trim();
    const saved = saveRoute(saveAs, nextRoute);
    return {
      ok: true,
      sourcePath: loaded.path,
      path: saved.path,
      beforeStats,
      afterStats: saved.stats,
      route: saved.route,
    };
  }

  async function startRecording(opts = {}) {
    if (session) {
      throw new Error('当前已有正在进行的 3D 路线录制，请先停止后再开始新的录制');
    }
    const o = (opts && typeof opts === 'object') ? opts : {};
    const windowTitle = String(o.windowTitle || o.window_title || '').trim();
    let win = null;
    if (windowTitle) {
      win = await winhelper.call('find_window', {
        title: windowTitle,
        minWidth: 320,
        minHeight: 240,
      }, 5000);
    } else {
      try {
        const fg = await winhelper.call('get_foreground_window', {}, 3000);
        if (fg && fg.hwnd && Number(fg.client_width || fg.width || 0) >= 320) win = fg;
      } catch { /* fallback to find_window */ }
      if (!win) {
        win = await winhelper.call('find_window', { title: '', minWidth: 320, minHeight: 240 }, 5000);
      }
    }
    if (!win || !win.hwnd) {
      throw new Error(`未找到目标窗口${windowTitle ? `「${windowTitle}」` : '（请先选择游戏窗口或保持目标窗口打开）'}`);
    }

    const coarseDataPath = String(o.coarseDataPath || o.coarse_data_path || '').trim();
    if (!coarseDataPath) {
      throw new Error('请选择或上传离线底图 / 地图金字塔（coarseDataPath）');
    }
    const fineDataPath = String(o.fineDataPath || o.fine_data_path || '').trim();
    const coarseFactor = Math.max(1, Number(o.coarseFactor || o.coarse_factor || 8));
    const fineFactor = Math.max(1, Number(o.fineFactor || o.fine_factor || 2));
    const worldSize = Math.max(256, Number(o.worldSize || o.world_size || 8192));
    const metersPerPixel = Math.max(0.01, Number(o.metersPerPixel || o.meters_per_pixel || 1));

    const sdk = makeRecorderSdk(win.hwnd);
    let minimapRegion = String(o.minimapRegion || o.minimap_region || '').trim();

    // Auto-detect gameplay viewport & minimap ROI if caller didn't explicitly pass minimapRegion
    let cap = null;
    if (!minimapRegion) {
      cap = await sdk.captureFresh(true);
      let vp = { gameX: 0, gameY: 0, gameW: cap.width, gameH: cap.height };
      try {
        const det = await winhelper.call('detect_game_viewport', { captureId: cap.captureId }, 5000);
        if (det && det.ok && det.gameW > 100 && det.gameH > 100) vp = det;
      } catch { /* fallback to full client */ }
      const mSize = Math.round(Math.min(vp.gameW, vp.gameH) * 0.165);
      const mx = Math.round(vp.gameX + vp.gameW * 0.022);
      const my = Math.round(vp.gameY + vp.gameH * 0.032);
      minimapRegion = `${mx},${my},${mSize},${mSize}`;
    }

    const rawWorldScales = Array.isArray(o.worldScales)
      ? o.worldScales
      : String(o.worldScales || o.minimapScales || o.minimap_scales || '1.5,1.74,2.0')
        .split(/[,;\s]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0.05);
    const mapSpec = fineDataPath
      ? { coarseDataPath, fineDataPath, coarseFactor, fineFactor, metersPerPixel }
      : { dataPath: coarseDataPath, coordScale: coarseFactor, metersPerPixel };
    const tracker = await createMapTracker(sdk, {
      maps: { default: mapSpec },
      minimapRegion,
      worldScales: rawWorldScales.length ? rawWorldScales : [1.5, 1.74, 2.0],
      feature: String(o.feature || 'color'),
      autoMask: o.autoMask !== false ? { ringInnerRatio: 0.16, ringOuterRatio: 0.39, excludeBright: true, excludeGold: true, excludeDarkFog: true } : false,
      trackRadiusPx: Number(o.localRadius ?? 260),
      strongScore: Number(o.threshold ?? 0.44),
      trackScore: Number(o.trackScore ?? 0.36),
    });

    const routeName = String(o.name || '').trim() || `录制路线_${new Date().toLocaleTimeString('zh-CN', { hour12: false }).replace(/:/g, '')}`;
    const project = String(o.project || o.scope?.project || '').trim();
    const flowId = String(o.flowId || o.scope?.flowId || '').trim();
    const folder = project ? `routes/${sanitizeFileName(project, 'default')}` : 'routes';
    const defaultRel = `${folder}/${sanitizeFileName(routeName)}.meoroute.json`;
    const savePath = normalizeRelPath(o.savePath || o.save_path || defaultRel) || defaultRel;
    const hz = Math.max(0.5, Math.min(8, Number(o.hz || 2.5)));
    const minDistPx = Math.max(5, Number(o.minDistPx || o.min_dist_px || 26));
    const minAngleDeg = Math.max(8, Number(o.minAngleDeg || o.min_angle_deg || 24));
    const climbKey = String(o.climbKey || 'space').trim().toLowerCase();
    const descendKey = String(o.descendKey || 'ctrl').trim().toLowerCase();
    const trackKeys = Array.from(new Set([climbKey, descendKey, 'shift'].filter(Boolean)));

    const route = {
      format: 'meo-route',
      version: 1,
      name: routeName,
      scope: { project, flowId },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      worldSize,
      metersPerPixel,
      map: {
        coarseDataPath,
        fineDataPath,
        coarseFactor,
        fineFactor,
        minimapRegion,
      },
      meta: {
        recordedFromWindow: win.title,
        climbKey,
        descendKey,
      },
      strokes: [{ label: '第 1 段', points: [] }],
    };

    session = {
      hwnd: win.hwnd,
      windowTitle: win.title,
      sdk,
      tracker,
      route,
      savePath,
      hz,
      minDistPx,
      minAngleDeg,
      climbKey,
      descendKey,
      trackKeys,
      paused: false,
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      lastPose: null,
      lastPoint: null,
      lastHeading: null,
      keyStates: {},
      pendingClimbMs: 0,
      pendingDescendMs: 0,
      lastKeyPollMs: Date.now(),
      lastError: '',
      keyTimer: null,
      poseTimer: null,
      pollingPose: false,
      pollingKeys: false,
    };

    // High-frequency (10Hz) non-intrusive key-state accumulator for Space/Ctrl vertical durations
    session.keyTimer = setInterval(async () => {
      if (!session || session.paused || session.pollingKeys) return;
      session.pollingKeys = true;
      try {
        const now = Date.now();
        const dt = Math.min(250, Math.max(0, now - session.lastKeyPollMs));
        session.lastKeyPollMs = now;
        const res = await winhelper.call('get_key_states', { keys: session.trackKeys }, 1500);
        if (res && res.states) {
          session.keyStates = res.states;
          if (res.states[session.climbKey]) session.pendingClimbMs += dt;
          if (res.states[session.descendKey]) session.pendingDescendMs += dt;
        }
      } catch { /* ignore transient poll errors */ }
      finally {
        if (session) session.pollingKeys = false;
      }
    }, 100);
    session.keyTimer.unref?.();

    // Pose sampling loop (2-3Hz)
    const poseIntervalMs = Math.max(120, Math.round(1000 / hz));
    session.poseTimer = setInterval(async () => {
      if (!session || session.paused || session.pollingPose) return;
      session.pollingPose = true;
      try {
        const pose = await session.tracker.locate({ fresh: true });
        if (!session) return;
        session.lastPose = pose;
        session.lastError = '';
        if (pose && pose.found && Number.isFinite(pose.x) && Number.isFinite(pose.y)) {
          const curStroke = session.route.strokes[session.route.strokes.length - 1];
          const prev = session.lastPoint;
          const x = Math.round(pose.x * 10) / 10;
          const y = Math.round(pose.y * 10) / 10;
          const d = prev ? dist2d(prev.x, prev.y, x, y) : Infinity;
          let heading = prev && d >= 6 ? Math.round(bearingDeg(prev.x, prev.y, x, y) * 10) / 10 : null;
          const angleChanged = (heading !== null && session.lastHeading !== null)
            ? Math.abs(angleDiffDeg(session.lastHeading, heading)) >= session.minAngleDeg
            : false;
          const hasClimb = session.pendingClimbMs >= 200;
          const hasDescend = session.pendingDescendMs >= 200;
          const shouldRecord = !prev
            || d >= session.minDistPx
            || (angleChanged && d >= 10)
            || hasClimb
            || hasDescend;

          if (shouldRecord) {
            const pt = { x, y };
            if (heading !== null) pt.heading = heading;
            if (hasClimb) {
              pt.climbMs = Math.round(session.pendingClimbMs);
              session.pendingClimbMs = 0;
            }
            if (hasDescend) {
              pt.descendMs = Math.round(session.pendingDescendMs);
              session.pendingDescendMs = 0;
            }
            curStroke.points.push(pt);
            session.lastPoint = pt;
            if (heading !== null) session.lastHeading = heading;
            broadcast?.({
              type: 'route_record_point',
              strokeIndex: session.route.strokes.length - 1,
              pointIndex: curStroke.points.length - 1,
              point: pt,
              status: buildStatus(),
            });
          }
        }
        await updateHud();
      } catch (e) {
        if (session) session.lastError = e.message || String(e);
      } finally {
        if (session) session.pollingPose = false;
      }
    }, poseIntervalMs);
    session.poseTimer.unref?.();

    await updateHud();
    emitStatus();
    return { ok: true, status: buildStatus(), route: session.route };
  }

  async function pauseRecording() {
    if (!session) throw new Error('当前没有进行中的录制');
    session.paused = true;
    await updateHud();
    emitStatus();
    return { ok: true, status: buildStatus() };
  }

  async function resumeRecording() {
    if (!session) throw new Error('当前没有进行中的录制');
    session.paused = false;
    session.lastKeyPollMs = Date.now();
    await updateHud();
    emitStatus();
    return { ok: true, status: buildStatus() };
  }

  async function markWaypoint(opts = {}) {
    if (!session) throw new Error('当前没有进行中的录制');
    const o = (opts && typeof opts === 'object') ? opts : {};
    let pose = session.lastPose;
    if (!pose || !pose.found || o.fresh !== false) {
      try {
        const fresh = await session.tracker.locate({ fresh: true });
        if (fresh && fresh.found) {
          pose = fresh;
          session.lastPose = fresh;
        }
      } catch { /* use last known pose */ }
    }
    if (!pose || !pose.found) {
      throw new Error('尚未获取到有效定位坐标，无法打标');
    }
    const curStroke = session.route.strokes[session.route.strokes.length - 1];
    const pt = {
      x: Math.round(pose.x * 10) / 10,
      y: Math.round(pose.y * 10) / 10,
      tag: String(o.tag || 'mark').trim() || 'mark',
    };
    const climbMs = Number(o.climbMs ?? session.pendingClimbMs) || 0;
    const descendMs = Number(o.descendMs ?? session.pendingDescendMs) || 0;
    if (climbMs >= 100) { pt.climbMs = Math.round(climbMs); session.pendingClimbMs = 0; }
    if (descendMs >= 100) { pt.descendMs = Math.round(descendMs); session.pendingDescendMs = 0; }
    if (o.note) pt.note = String(o.note).trim();
    if (Number(o.pauseSec) > 0) pt.pauseSec = Number(o.pauseSec);

    curStroke.points.push(pt);
    session.lastPoint = pt;
    broadcast?.({
      type: 'route_record_point',
      strokeIndex: session.route.strokes.length - 1,
      pointIndex: curStroke.points.length - 1,
      point: pt,
      status: buildStatus(),
    });
    await updateHud();
    return { ok: true, point: pt, status: buildStatus() };
  }

  async function newStroke(opts = {}) {
    if (!session) throw new Error('当前没有进行中的录制');
    const strokes = session.route.strokes;
    const label = String(opts?.label || '').trim() || `第 ${strokes.length + 1} 段`;
    // Don't create consecutive empty strokes
    if (strokes.length > 0 && strokes[strokes.length - 1].points.length === 0) {
      strokes[strokes.length - 1].label = label;
    } else {
      strokes.push({ label, points: [] });
    }
    session.lastPoint = null;
    session.lastHeading = null;
    session.pendingClimbMs = 0;
    session.pendingDescendMs = 0;
    session.tracker.reset?.();
    await updateHud();
    emitStatus();
    return { ok: true, strokeIndex: strokes.length - 1, status: buildStatus() };
  }

  async function stopRecording(opts = {}) {
    if (!session) {
      return { ok: true, saved: false, status: buildStatus() };
    }
    const cur = session;
    session = null;
    if (cur.keyTimer) clearInterval(cur.keyTimer);
    if (cur.poseTimer) clearInterval(cur.poseTimer);
    try { cur.sdk.release(); } catch { /* ignore */ }
    try { await winhelper.call('hud_hide', {}, 2000); } catch { /* ignore */ }

    // Filter out completely empty strokes
    cur.route.strokes = cur.route.strokes.filter((s) => Array.isArray(s.points) && s.points.length > 0);
    const shouldSave = opts?.save !== false && cur.route.strokes.length > 0;
    let saved = null;
    if (shouldSave) {
      const targetPath = String(opts?.savePath || cur.savePath || '').trim();
      saved = saveRoute(targetPath, cur.route, {
        smooth: Boolean(opts?.smooth),
        smoothOpts: opts?.smoothOpts || null,
      });
    }
    emitStatus();
    return {
      ok: true,
      saved: Boolean(saved),
      path: saved?.path || '',
      route: saved?.route || cur.route,
      stats: saved?.stats || computeRouteStats(cur.route),
      status: buildStatus(),
    };
  }

  function getStuckHotspots(filter = {}) {
    const runsDir = path.join(dataDir, 'runs');
    const hotspots = clusterStuckHotspots(runsDir, {
      project: filter?.project || '',
      flowId: filter?.flowId || '',
      clusterRadiusPx: filter?.clusterRadiusPx,
      minScore: filter?.minScore,
      avoidRadiusPx: filter?.avoidRadiusPx,
    });
    return { ok: true, count: hotspots.length, hotspots };
  }

  function optimizeRoute(opts = {}) {
    const o = (opts && typeof opts === 'object') ? opts : {};
    let route;
    let relPath = String(o.path || '').trim();
    if (o.route && typeof o.route === 'object') {
      route = normalizeRouteDoc(o.route, relPath);
    } else if (relPath) {
      const loaded = loadRoute(relPath);
      route = loaded.route;
      relPath = loaded.path;
    } else {
      throw new Error('optimizeRoute 需要提供 route 或 path');
    }

    const beforeStats = computeRouteStats(route);
    const avoidZones = [];
    if (Array.isArray(route.noGoZones)) avoidZones.push(...route.noGoZones);
    if (Array.isArray(o.noGoZones)) avoidZones.push(...o.noGoZones);
    if (o.includeHotspots) {
      const hs = getStuckHotspots({ project: route.scope?.project || o.project || '' });
      avoidZones.push(...(hs.hotspots || []));
    }

    let totalDetours = 0;
    let totalShifted = 0;
    const stepPx = Math.max(12, Number(o.stepPx ?? 40));
    const twoOpt = Boolean(o.twoOpt);

    route.strokes = (route.strokes || []).map((s) => {
      const res = optimizeRouteWithAvoidZones(s.points || [], avoidZones, { stepPx, twoOpt });
      totalDetours += res.detoursAdded;
      totalShifted += res.shiftedWaypoints;
      return { ...s, points: normalizeWaypoints(res.points) };
    });

    const afterStats = computeRouteStats(route);
    if (o.save && relPath) {
      const saved = saveRoute(relPath, route);
      return {
        ok: true,
        saved: true,
        path: saved.path,
        route: saved.route,
        beforeStats,
        afterStats: saved.stats,
        detoursAdded: totalDetours,
        shiftedWaypoints: totalShifted,
        zonesUsed: avoidZones.length,
      };
    }

    return {
      ok: true,
      saved: false,
      path: relPath,
      route,
      beforeStats,
      afterStats,
      detoursAdded: totalDetours,
      shiftedWaypoints: totalShifted,
      zonesUsed: avoidZones.length,
    };
  }

  function shutdown() {
    if (!session) return;
    if (session.keyTimer) clearInterval(session.keyTimer);
    if (session.poseTimer) clearInterval(session.poseTimer);
    try { session.sdk.release(); } catch { /* ignore */ }
    session = null;
  }

  return {
    listRoutes,
    loadRoute,
    saveRoute,
    createRoute,
    deleteRoute,
    uploadMap,
    updateMapMeta,
    deleteMap,
    smoothRouteFile,
    getStuckHotspots,
    optimizeRoute,
    getStatus: buildStatus,
    startRecording,
    pauseRecording,
    resumeRecording,
    markWaypoint,
    newStroke,
    stopRecording,
    shutdown,
    getActiveRoute: () => (session ? session.route : null),
  };
}

module.exports = {
  createRouteRecorder,
  normalizeRouteDoc,
  computeRouteStats,
};
