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
const { filterTrackJumps } = require('../engine/nav/track-filter');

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

function userDataMediaUrl(relPath) {
  const clean = normalizeRelPath(relPath);
  if (!clean) return '';
  const encoded = clean.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  return `/media/user-data/${encoded}`;
}

function normalizeWorldSize(raw, fallback = 8192) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.max(256, Math.round(raw));
  }
  if (raw && typeof raw === 'object') {
    const w = Number(raw.width ?? raw.w ?? 0);
    const h = Number(raw.height ?? raw.h ?? 0);
    const mx = Math.max(Number.isFinite(w) ? w : 0, Number.isFinite(h) ? h : 0);
    if (mx > 0) return Math.max(256, Math.round(mx));
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) return Math.max(256, Math.round(parsed));
  return Math.max(256, Number(fallback || 8192));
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
        label: String(s.label || s.name || `第 ${i + 1} 段`),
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
  const meta = (doc.meta && typeof doc.meta === 'object') ? { ...doc.meta } : {};
  if (doc.region && !meta.region) meta.region = String(doc.region);
  return {
    format: doc.format === 'meo-route' ? 'meo-route' : (doc.format || 'meo-route'),
    version: Number(doc.version || 1),
    name: String(doc.name || baseName),
    ...(doc.region ? { region: String(doc.region) } : {}),
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null,
    scope,
    worldSize: normalizeWorldSize(doc.worldSize, 8192),
    metersPerPixel: Math.max(0.01, Number(doc.metersPerPixel || 1)),
    map: (doc.map && typeof doc.map === 'object') ? { ...doc.map } : {},
    meta,
    noGoZones: Array.isArray(doc.noGoZones) ? doc.noGoZones : [],
    strokes,
  };
}

function inferRegionFromMapPath(mapPath = '') {
  const s = String(mapPath || '').trim();
  if (!s) return '';
  const base = path.posix.basename(s.replace(/\\/g, '/')).replace(/\.[a-z0-9]+$/i, '');
  const stripped = base
    .replace(/_z\d+_d\d+$/i, '')
    .replace(/_d\d+$/i, '')
    .replace(/_z\d+$/i, '')
    .replace(/_map$/i, '')
    .trim();
  return stripped;
}

/**
 * Drops localization jumps from freshly recorded strokes. `pointTimes` maps each point object to its sample time (ms).
 * Removed points are kept in the returned summary (stored in route meta) so a wrong call can be undone by hand.
 */
function cleanRecordedStrokes(strokes, pointTimes, { minDistPx = 28 } = {}) {
  const out = [];
  const summary = { removedCount: 0, splitCount: 0, removedPoints: [], skipped: [] };
  for (const stroke of strokes) {
    const pts = stroke.points || [];
    const res = filterTrackJumps(pts, pts.map((p) => pointTimes.get(p)), { slackPx: Math.max(20, minDistPx) });
    if (res.skippedReason) summary.skipped.push({ label: stroke.label, reason: res.skippedReason });
    for (const i of res.removed) summary.removedPoints.push({ label: stroke.label, index: i, ...pts[i] });
    res.segments.forEach((segPts, k) => {
      out.push({ ...stroke, label: k === 0 ? stroke.label : `${stroke.label}-${k + 1}`, points: segPts });
    });
    summary.splitCount += Math.max(0, res.segments.length - 1);
  }
  summary.removedCount = summary.removedPoints.length;
  return { strokes: out, summary };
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
      if (Math.abs(p.deltaZ || 0) >= 0.25 || (p.climbMs || 0) > 0 || (p.descendMs || 0) > 0 || (p.pauseSec || 0) > 0 || p.tag) {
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

  if (!coarseDataPath && (relPath || route?.region || route?.meta?.region)) {
    // Match by shared stem tokens + explicit route region (e.g. "ap_flat_xysg_full" / region="xysg" -> "xysg_z7_d8.png")
    const base = path.posix.basename(relPath || '').toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const tokens = base.split('_').filter((t) => t.length >= 2 && !/^(full|json|route|smooth|[a-z0-9_-]*route)$/i.test(t));
    const regionTok = String(route?.region || route?.meta?.region || '').trim().toLowerCase();
    if (regionTok && !tokens.includes(regionTok)) tokens.unshift(regionTok);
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
      previewUrl: userDataMediaUrl(coarse.path),
      finePreviewUrl: fine && fine.factor < coarse.factor
        ? userDataMediaUrl(fine.path)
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
      previewUrl: userDataMediaUrl(m.coarseDataPath),
      finePreviewUrl: m.fineDataPath
        ? userDataMediaUrl(m.fineDataPath)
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
      const cap = await winhelper.call('capture_client', { hwnd, mode: 'auto' }, 10000);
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
          // CRITICAL: MapTracker needs maxResults >= 2 to compute top1-top2 margin for single-frame strong locks!
          maxResults: Math.max(1, Number(opts.maxResults ?? 2)),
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
      encodeRegionPreview: async (regionStr) => {
        if (!lastCap?.captureId) return '';
        try {
          const enc = await winhelper.call('encode', {
            captureId: lastCap.captureId,
            region: String(regionStr || ''),
            format: 'jpeg',
            quality: 85,
            maxWidth: 240,
          }, 4000);
          return enc?.png ? `data:image/jpeg;base64,${enc.png}` : '';
        } catch {
          return '';
        }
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

  async function resolveTargetWindow(windowTitle) {
    const title = String(windowTitle || '').trim();
    let win = null;
    if (title) {
      win = await winhelper.call('find_window', {
        title,
        minWidth: 320,
        minHeight: 240,
      }, 5000);
    } else {
      try {
        const fg = await winhelper.call('get_foreground_window', {}, 3000);
        if (fg && fg.hwnd && Number(fg.client_width || fg.width || 0) >= 320) win = fg;
      } catch { /* fallback */ }
      if (!win) {
        win = await winhelper.call('find_window', { title: '', minWidth: 320, minHeight: 240 }, 5000);
      }
    }
    if (!win || !win.hwnd) {
      throw new Error(`未找到目标窗口${title ? `「${title}」` : '（请先选择游戏窗口或保持目标窗口打开）'}`);
    }
    return win;
  }

  /**
   * Aspect-aware circular minimap geometry detection + centered player-arrow calibration.
   * Works across 720p / 1080p / 1440p / 4K / ultrawide / browser-inset viewports.
   */
  async function detectMinimapGeometryForRecorder(sdk, cap, explicitRegion = '') {
    const explicit = String(explicitRegion || '').trim();
    if (explicit) {
      const parts = explicit.split(/[,;\s]+/).map(Number).filter(Number.isFinite);
      if (parts.length === 4 && parts[2] >= 24 && parts[3] >= 24) {
        const [x, y, w, h] = parts.map((v) => Math.round(v));
        const r = Math.max(16, Math.round(Math.min(w, h) / 2));
        return {
          region: `${x},${y},${w},${h}`,
          rect: { x, y, w, h },
          radiusPx: r,
          scaleNorm: r / 123,
          source: 'manual',
          gameW: cap.width,
          gameH: cap.height,
        };
      }
    }

    let vp = { gameX: 0, gameY: 0, gameW: cap.width, gameH: cap.height, topOffset: 0 };
    try {
      const det = await winhelper.call('detect_game_viewport', { captureId: cap.captureId }, 5000);
      if (det && det.ok && det.gameW > 100 && det.gameH > 100) {
        vp = {
          gameX: Number(det.gameX ?? det.leftOffset ?? 0),
          gameY: Number(det.gameY ?? det.topOffset ?? 0),
          gameW: Number(det.gameW),
          gameH: Number(det.gameH),
          topOffset: Number(det.topOffset ?? det.gameY ?? 0),
        };
      }
    } catch { /* fallback to full client */ }

    const baseDim = Math.min(vp.gameH, vp.gameW * 9 / 16);
    const isNarrow = (vp.gameW / Math.max(1, vp.gameH)) < 1.45;
    let cx = Math.round(vp.gameX + (isNarrow ? 0.1849 : 0.1338) * baseDim);
    let cy = Math.round(vp.gameY + (isNarrow ? 0.1568 : 0.1144) * baseDim);
    const r = Math.max(24, Math.round((isNarrow ? 0.1065 : 0.0855) * baseDim));
    let source = 'prior';

    // Generic centered bright warm-marker refinement (snaps center onto player arrow if present)
    const scanX = Math.max(0, Math.round(cx - r * 0.45));
    const scanY = Math.max(vp.gameY, Math.round(cy - r * 0.45));
    const scanW = Math.min(cap.width - scanX, Math.round(r * 0.90));
    const scanH = Math.min(cap.height - scanY, Math.round(r * 0.90));
    if (scanW >= 36 && scanH >= 36) {
      try {
        const arrow = await sdk.hsvBlobAnalyze({
          fresh: false,
          region: `${scanX},${scanY},${scanW},${scanH}`,
          hsvSpace: 'opencv',
          hMin: 12, hMax: 42, sMin: 100, sMax: 255, vMin: 185, vMax: 255,
          minArea: 8, maxArea: 600,
          nearX: cx - scanX, nearY: cy - scanY, sortBy: 'near',
          computeHeading: false,
        });
        if (arrow && arrow.found && dist2d(arrow.x, arrow.y, cx, cy) <= r * 0.35) {
          cx = Math.round(arrow.x);
          cy = Math.round(arrow.y);
          source = 'arrow_calibrated';
        }
      } catch { /* keep prior */ }
    }

    const left = Math.max(0, cx - r);
    const top = Math.max(vp.gameY, cy - r);
    const mw = Math.min(cap.width - left, r * 2);
    const mh = Math.min(cap.height - top, r * 2);
    return {
      region: `${left},${top},${mw},${mh}`,
      rect: { x: left, y: top, w: mw, h: mh },
      radiusPx: r,
      scaleNorm: r / 123,
      source,
      gameW: vp.gameW,
      gameH: vp.gameH,
    };
  }

  /**
   * Universal resolution- & zoom-adaptive worldScale discovery on the coarse map level.
   * Eliminates hardcoded 1440p scale mismatch (e.g. 1080p needs ~2.33, 720p needs ~3.48).
   */
  async function discoverWorldScales(sdk, { coarseDataPath, coarseFactor, minimapRegion, geom, feature, autoMask, explicitScales }) {
    if (explicitScales && explicitScales.length > 0) {
      return {
        worldScales: explicitScales,
        lockedWorldScale: explicitScales[Math.floor(explicitScales.length / 2)],
        probeScore: null,
        testedScales: explicitScales,
      };
    }

    const priorScale = Number(Math.max(0.5, Math.min(5.0, 1.74 / Math.max(0.25, geom.scaleNorm || 0.75))).toFixed(3));
    const coarseKey = 'rec_scale_probe_coarse';
    const testedSet = new Set();
    let bestWorldScale = priorScale;
    let bestScore = 0;

    try {
      await sdk.registerImage(coarseKey, { dataPath: coarseDataPath });
      const toCoarseStr = (wsList) => wsList
        .map((ws) => Number((ws / Math.max(1, coarseFactor)).toFixed(4)))
        .filter((s) => s > 0.05 && s <= 4.0)
        .join(',');

      // Pass 1: fast tight probe around resolution-normalized prior (covers both 2100m & 2500m map zooms in <250ms)
      const fastList = [0.92, 1.0, 1.08, 1.15].map((k) => Number((priorScale * k).toFixed(3)));
      fastList.forEach((s) => testedSet.add(s));
      const fastHit = await sdk.matchInImage(coarseKey, {
        fresh: false,
        templateRegion: minimapRegion,
        scales: toCoarseStr(fastList),
        threshold: 0.32,
        feature,
        grayscale: feature !== 'color',
        autoMask,
        maxResults: 2,
      });
      if (fastHit && fastHit.found && Number(fastHit.score || 0) > bestScore) {
        bestScore = Number(fastHit.score || 0);
        bestWorldScale = Number((Number(fastHit.scale || (priorScale / coarseFactor)) * coarseFactor).toFixed(3));
      }

      // Pass 2: wide geometric sweep if fast pass didn't lock strongly (handles arbitrary games/zooms!)
      if (bestScore < 0.48) {
        const wideList = [0.8, 1.0, 1.25, 1.5, 1.75, 2.05, 2.33, 2.65, 3.05, 3.55, 4.1]
          .filter((ws) => (ws / Math.max(1, coarseFactor)) > 0.06 && (ws / Math.max(1, coarseFactor)) <= 3.9);
        wideList.forEach((s) => testedSet.add(s));
        const wideHit = await sdk.matchInImage(coarseKey, {
          fresh: false,
          templateRegion: minimapRegion,
          scales: toCoarseStr(wideList),
          threshold: 0.30,
          feature,
          grayscale: feature !== 'color',
          autoMask,
          maxResults: 2,
        });
        if (wideHit && wideHit.found && Number(wideHit.score || 0) > bestScore) {
          bestScore = Number(wideHit.score || 0);
          bestWorldScale = Number((Number(wideHit.scale || (priorScale / coarseFactor)) * coarseFactor).toFixed(3));
        }
      }
    } catch { /* fall back gracefully to resolution-adapted prior */ }

    const worldScales = bestScore >= 0.36
      ? [0.94, 1.0, 1.06].map((k) => Number((bestWorldScale * k).toFixed(3)))
      : Array.from(new Set([
        Number((priorScale * 0.94).toFixed(3)),
        priorScale,
        Number((priorScale * 1.06).toFixed(3)),
        1.74,
        2.33,
      ]));

    return {
      worldScales,
      lockedWorldScale: bestWorldScale,
      probeScore: Math.round(bestScore * 1000) / 1000,
      testedScales: Array.from(testedSet).sort((a, b) => a - b),
    };
  }

  async function applyPitchLockSafe(enabled, hwnd = 0) {
    try {
      const res = await winhelper.call('set_mouse_axis_lock', {
        enabled: Boolean(enabled),
        lockY: true,
        lockX: false,
        hwnd: Number(hwnd || 0),
        onlyWhenPointerLocked: true,
      }, 2500);
      return {
        ok: true,
        mode: String(res?.mode || 'raw_input_cancel'),
        enabled: Boolean(res?.enabled),
        activeNow: Boolean(res?.activeNow),
        clampedEvents: Number(res?.clampedEvents || 0),
        canceledDy: Number(res?.canceledDy || 0),
        error: '',
      };
    } catch (e) {
      return {
        ok: false,
        mode: 'raw_input_cancel',
        enabled: false,
        activeNow: false,
        clampedEvents: 0,
        canceledDy: 0,
        error: e.message || String(e),
      };
    }
  }

  function burstToDeltaZ(s, b) {
    if (!s || !b) return 0;
    const vc = s.verticalCalib || { mode: 'hold', upRateMps: 8, downRateMps: 8, forwardClimbGain: 1.5, jumpHeightM: 3.5 };
    if (vc.mode === 'multi_jump' && b.kind === 'climb') {
      const taps = Math.max(1, Number(b.taps || 1));
      return Math.round(taps * vc.jumpHeightM * 10) / 10;
    }
    const sec = Math.max(0, Number(b.ms || 0)) / 1000;
    const movingRatio = b.totalTicks > 0 ? (b.movingTicks / b.totalTicks) : 1;
    if (b.kind === 'climb') {
      const effRate = vc.upRateMps * (movingRatio >= 0.35 ? vc.forwardClimbGain : 1.0);
      return Math.round(sec * effRate * 10) / 10;
    }
    return -Math.round(sec * vc.downRateMps * 10) / 10;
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
        lastScore: 0,
        locateAttempts: 0,
        locateHits: 0,
        minimapRegion: '',
        minimapSource: '',
        lockedWorldScale: null,
        keyStates: {},
        pendingDeltaZ: 0,
        pendingClimbMs: 0,
        pendingDescendMs: 0,
        pitchLock: { enabled: false, activeNow: false, clampedEvents: 0, canceledDy: 0, error: '' },
        startedAt: null,
        elapsedSec: 0,
        map: {},
        worldSize: 8192,
      };
    }
    const strokes = session.route.strokes || [];
    const waypointCount = strokes.reduce((acc, s) => acc + (s.points?.length || 0), 0);
    const liveDeltaZ = session.activeBurst
      ? burstToDeltaZ(session, session.activeBurst)
      : (session.pendingDeltaZ || 0);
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
      lastScore: Number(session.lastPose?.score || 0),
      locateAttempts: session.locateAttempts || 0,
      locateHits: session.locateHits || 0,
      minimapRegion: session.minimapRegion || '',
      minimapSource: session.minimapSource || '',
      lockedWorldScale: session.lockedWorldScale || null,
      keyStates: { ...session.keyStates },
      pendingDeltaZ: Math.round(liveDeltaZ * 10) / 10,
      pendingClimbMs: Math.round(session.activeBurst?.kind === 'climb' ? session.activeBurst.ms : session.pendingClimbMs),
      pendingDescendMs: Math.round(session.activeBurst?.kind === 'descend' ? session.activeBurst.ms : session.pendingDescendMs),
      pitchLock: { ...(session.pitchLockState || { enabled: false, activeNow: false, clampedEvents: 0, canceledDy: 0, error: '' }) },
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
        ? `(${Math.round(st.lastPose.x)}, ${Math.round(st.lastPose.y)}) [${Math.round((st.lastPose.score || 0) * 100)}%]`
        : `定位中...(${st.locateAttempts}次)`;
      const vTag = st.pendingDeltaZ > 0
        ? ` · ⬆+${st.pendingDeltaZ}m`
        : (st.pendingDeltaZ < 0 ? ` · ⬇${st.pendingDeltaZ}m` : '');
      const lockTag = st.pitchLock?.enabled ? ' · 🔒垂直锁定' : '';
      await winhelper.call('hud_update', {
        title: `${stateTag} · ${st.name}`,
        text: `第 ${st.strokeCount} 段 · ${st.waypointCount} 点 · ${poseStr}${vTag}${lockTag} | Alt+P暂停 Alt+M打标 Alt+N新段 Alt+L锁视角`,
        accent: st.paused ? '#f59e0b' : (st.lastPose?.found ? '#10b981' : '#ef4444'),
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
        const region = String(doc.region || doc.meta?.region || inferRegionFromMapPath(doc.map?.coarseDataPath || doc.map?.fineDataPath) || '').trim();
        routes.push({
          path: f.rel,
          name: doc.name,
          region,
          scope: doc.scope,
          format: f.rel.toLowerCase().endsWith('.meoroute.json') ? 'meo-route' : 'imported-route',
          size: st.size,
          mtime: st.mtime.toISOString(),
          worldSize: doc.worldSize,
          metersPerPixel: doc.metersPerPixel,
          map: doc.map,
          strokes: doc.strokes.map((s, idx) => ({
            index: idx + 1,
            id: s.id || `stroke_${idx + 1}`,
            label: s.label || `第 ${idx + 1} 段`,
            pointCount: Array.isArray(s.points) ? s.points.length : 0,
          })),
          previewUrl: doc.map.coarseDataPath
            ? userDataMediaUrl(doc.map.coarseDataPath)
            : '',
          finePreviewUrl: doc.map.fineDataPath
            ? userDataMediaUrl(doc.map.fineDataPath)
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
        ? userDataMediaUrl(route.map.coarseDataPath)
        : '',
      finePreviewUrl: route.map.fineDataPath
        ? userDataMediaUrl(route.map.fineDataPath)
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

  /**
   * Pre-record 1-click localization probe: captures target window, calibrates minimap ROI,
   * auto-discovers worldScale, attempts immediate MapTracker lock, and returns cropped minimap preview.
   */
  async function probeLocation(opts = {}) {
    const t0 = Date.now();
    const o = (opts && typeof opts === 'object') ? opts : {};
    const win = await resolveTargetWindow(o.windowTitle || o.window_title);
    const coarseDataPath = String(o.coarseDataPath || o.coarse_data_path || '').trim();
    if (!coarseDataPath) {
      throw new Error('请选择或上传离线底图 / 地图金字塔（coarseDataPath）');
    }
    const fineDataPath = String(o.fineDataPath || o.fine_data_path || '').trim();
    const coarseFactor = Math.max(1, Number(o.coarseFactor || o.coarse_factor || 8));
    const fineFactor = Math.max(1, Number(o.fineFactor || o.fine_factor || 2));
    const metersPerPixel = Math.max(0.01, Number(o.metersPerPixel || o.meters_per_pixel || 1));
    const feature = String(o.feature || 'color').trim().toLowerCase() || 'color';
    const autoMask = o.autoMask !== false
      ? { ringInnerRatio: 0.16, ringOuterRatio: 0.39, excludeBright: true, excludeGold: true, excludeDarkFog: true }
      : false;
    const explicitScales = Array.isArray(o.worldScales)
      ? o.worldScales.map(Number).filter((n) => Number.isFinite(n) && n > 0.05)
      : (String(o.worldScales || o.minimapScales || o.minimap_scales || '').trim()
        ? String(o.worldScales || o.minimapScales || o.minimap_scales).split(/[,;\s]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0.05)
        : []);

    const sdk = makeRecorderSdk(win.hwnd);
    try {
      const cap = await sdk.captureFresh(true);
      if (!cap || !cap.captureId) {
        throw new Error('抓取游戏窗口画面失败，请确认目标窗口未最小化');
      }
      const geom = await detectMinimapGeometryForRecorder(sdk, cap, o.minimapRegion || o.minimap_region);
      const scaleInfo = await discoverWorldScales(sdk, {
        coarseDataPath,
        coarseFactor,
        minimapRegion: geom.region,
        geom,
        feature,
        autoMask,
        explicitScales,
      });

      const mapSpec = fineDataPath
        ? { coarseDataPath, fineDataPath, coarseFactor, fineFactor, metersPerPixel }
        : { dataPath: coarseDataPath, coordScale: coarseFactor, metersPerPixel };
      const tracker = await createMapTracker(sdk, {
        maps: { default: mapSpec },
        minimapRegion: geom.region,
        worldScales: scaleInfo.worldScales,
        feature,
        autoMask,
        heading: { enabled: true },
        trackRadiusPx: Number(o.localRadius ?? 260),
        strongScore: Number(o.threshold ?? 0.44),
        trackScore: Number(o.trackScore ?? 0.36),
        weakScore: 0.30,
      });
      const pose = await tracker.locate({ fresh: false });
      const minimapPreview = await sdk.encodeRegionPreview(geom.region);

      let diagnostic = '';
      if (pose?.found) {
        diagnostic = `定位成功：(${Math.round(pose.x)}, ${Math.round(pose.y)})，匹配度 ${Math.round((pose.score || 0) * 100)}%，比例 ${scaleInfo.lockedWorldScale}`;
      } else if ((scaleInfo.probeScore || 0) < 0.36) {
        diagnostic = `未在当前底图上匹配到小地图（最高分 ${Math.round((scaleInfo.probeScore || 0) * 100)}%）：请确认选对了对应地图、游戏正处于大世界界面且左上小地图未被遮挡`;
      } else {
        diagnostic = `粗匹配得分 ${Math.round((scaleInfo.probeScore || 0) * 100)}% 但精匹配区分度不足，可微调小地图框或在开阔地形重试`;
      }

      return {
        ok: true,
        found: Boolean(pose?.found),
        window: { hwnd: win.hwnd, title: win.title, width: cap.width, height: cap.height },
        minimapRegion: geom.region,
        minimapSource: geom.source,
        minimapPreview,
        pose,
        lockedWorldScale: scaleInfo.lockedWorldScale,
        worldScales: scaleInfo.worldScales,
        probeScore: scaleInfo.probeScore,
        testedScales: scaleInfo.testedScales,
        feature,
        elapsedMs: Date.now() - t0,
        diagnostic,
      };
    } finally {
      sdk.release();
    }
  }

  // Every recorded point needs its sample time: jump filtering is skipped for strokes with untimed points
  function appendPoint(s, stroke, pt, sampledAtMs) {
    stroke.points.push(pt);
    s.pointTimes.set(pt, sampledAtMs || Date.now());
    s.lastPoint = pt;
  }

  function flushActiveBurst(s) {
    if (!s || !s.activeBurst) return;
    const b = s.activeBurst;
    s.activeBurst = null;
    const vc = s.verticalCalib || { mode: 'hold' };
    if (!b.point) return;
    if (vc.mode !== 'multi_jump' && b.ms < 120) return;
    const dz = burstToDeltaZ(s, b);
    if (Math.abs(dz) >= 0.4) {
      b.point.deltaZ = dz;
    }
    if (vc.mode !== 'multi_jump' && b.totalTicks >= 3 && (b.movingTicks / b.totalTicks) < 0.35) {
      b.point.hover = true;
    }
  }

  async function startRecording(opts = {}) {
    if (session) {
      throw new Error('当前已有正在进行的 3D 路线录制，请先停止后再开始新的录制');
    }
    const o = (opts && typeof opts === 'object') ? opts : {};
    const win = await resolveTargetWindow(o.windowTitle || o.window_title);

    const coarseDataPath = String(o.coarseDataPath || o.coarse_data_path || '').trim();
    if (!coarseDataPath) {
      throw new Error('请选择或上传离线底图 / 地图金字塔（coarseDataPath）');
    }
    const fineDataPath = String(o.fineDataPath || o.fine_data_path || '').trim();
    const coarseFactor = Math.max(1, Number(o.coarseFactor || o.coarse_factor || 8));
    const fineFactor = Math.max(1, Number(o.fineFactor || o.fine_factor || 2));
    const worldSize = Math.max(256, Number(o.worldSize || o.world_size || 8192));
    const metersPerPixel = Math.max(0.01, Number(o.metersPerPixel || o.meters_per_pixel || 1));
    const feature = String(o.feature || 'color').trim().toLowerCase() || 'color';
    const autoMask = o.autoMask !== false
      ? { ringInnerRatio: 0.16, ringOuterRatio: 0.39, excludeBright: true, excludeGold: true, excludeDarkFog: true }
      : false;

    const sdk = makeRecorderSdk(win.hwnd);
    const cap = await sdk.captureFresh(true);
    if (!cap || !cap.captureId) {
      sdk.release();
      throw new Error('抓取游戏窗口画面失败，请确认目标窗口未最小化');
    }

    const geom = await detectMinimapGeometryForRecorder(sdk, cap, o.minimapRegion || o.minimap_region);
    const minimapRegion = geom.region;

    const explicitScales = Array.isArray(o.worldScales)
      ? o.worldScales.map(Number).filter((n) => Number.isFinite(n) && n > 0.05)
      : (String(o.worldScales || o.minimapScales || o.minimap_scales || '').trim()
        ? String(o.worldScales || o.minimapScales || o.minimap_scales).split(/[,;\s]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0.05)
        : []);

    const scaleInfo = await discoverWorldScales(sdk, {
      coarseDataPath,
      coarseFactor,
      minimapRegion,
      geom,
      feature,
      autoMask,
      explicitScales,
    });

    const mapSpec = fineDataPath
      ? { coarseDataPath, fineDataPath, coarseFactor, fineFactor, metersPerPixel }
      : { dataPath: coarseDataPath, coordScale: coarseFactor, metersPerPixel };
    const tracker = await createMapTracker(sdk, {
      maps: { default: mapSpec },
      minimapRegion,
      worldScales: scaleInfo.worldScales,
      feature,
      autoMask,
      heading: { enabled: true },
      trackRadiusPx: Number(o.localRadius ?? 260),
      strongScore: Number(o.threshold ?? 0.44),
      trackScore: Number(o.trackScore ?? 0.36),
      weakScore: 0.30,
    });

    const routeName = String(o.name || '').trim() || `录制路线_${new Date().toLocaleTimeString('zh-CN', { hour12: false }).replace(/:/g, '')}`;
    const project = String(o.project || o.scope?.project || '').trim();
    const flowId = String(o.flowId || o.scope?.flowId || '').trim();
    const folder = project ? `routes/${sanitizeFileName(project, 'default')}` : 'routes';
    const defaultRel = `${folder}/${sanitizeFileName(routeName)}.meoroute.json`;
    const savePath = normalizeRelPath(o.savePath || o.save_path || defaultRel) || defaultRel;
    const hz = Math.max(1, Math.min(8, Number(o.hz || 3)));
    const minDistPx = Math.max(5, Number(o.minDistPx || o.min_dist_px || 26));
    const minAngleDeg = Math.max(8, Number(o.minAngleDeg || o.min_angle_deg || 22));
    const moveKey = String(o.moveKey || 'w').trim().toLowerCase() || 'w';
    const climbKey = String(o.climbKey || 'space').trim().toLowerCase();
    const descendKey = String(o.descendKey || 'ctrl').trim().toLowerCase();
    const sprintKey = String(o.sprintKey || 'shift').trim().toLowerCase();
    const verticalCalib = {
      mode: String(o.verticalMode || o.vertical_mode || 'hold').trim().toLowerCase() === 'multi_jump' ? 'multi_jump' : 'hold',
      upRateMps: Math.max(0.5, Number(o.upRateMps ?? o.up_rate_mps ?? 8.0)),
      downRateMps: Math.max(0.5, Number(o.downRateMps ?? o.down_rate_mps ?? 8.0)),
      forwardClimbGain: Math.max(0.5, Math.min(3.0, Number(o.forwardClimbGain ?? o.forward_climb_gain ?? 1.5))),
      jumpHeightM: Math.max(0.5, Number(o.jumpHeightM ?? o.jump_height_m ?? 3.5)),
    };
    const wantPitchLock = Boolean(o.lockVerticalPitch ?? o.lock_vertical_pitch);
    const trackKeys = Array.from(new Set([moveKey, climbKey, descendKey, sprintKey, 'alt', 'p', 'm', 'n', 'l'].filter(Boolean)));

    const pitchLockState = wantPitchLock
      ? await applyPitchLockSafe(true, win.hwnd)
      : { ok: true, mode: 'raw_input_cancel', enabled: false, activeNow: false, clampedEvents: 0, canceledDy: 0, error: '' };

    const route = {
      format: 'meo-route',
      version: 2,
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
        recordedWindowSize: { width: cap.width, height: cap.height },
        minimapSource: geom.source,
        lockedWorldScale: scaleInfo.lockedWorldScale,
        feature,
        moveKey,
        climbKey,
        descendKey,
        sprintKey,
        verticalCalibration: verticalCalib,
        pitchLocked: Boolean(pitchLockState.enabled),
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
      moveKey,
      climbKey,
      descendKey,
      sprintKey,
      verticalCalib,
      trackKeys,
      minimapRegion,
      minimapSource: geom.source,
      lockedWorldScale: scaleInfo.lockedWorldScale,
      wantPitchLock,
      pitchLockState,
      paused: false,
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      lastPose: null,
      lastPoint: null,
      pointTimes: new WeakMap(),
      lastHeading: null,
      locateAttempts: 0,
      locateHits: 0,
      keyStates: {},
      prevClimbDown: false,
      prevHotkeys: { p: false, m: false, n: false, l: false },
      activeBurst: null, // { kind: 'climb'|'descend', point, ms, taps, startX, startY, movingTicks, totalTicks }
      pendingDeltaZ: 0,
      pendingClimbMs: 0,
      pendingDescendMs: 0,
      lastKeyPollMs: Date.now(),
      lastError: '',
      keyTimer: null,
      poseTimer: null,
      pollingPose: false,
      pollingKeys: false,
    };

    const ensureAnchorPointForBurst = (kind) => {
      if (!session) return null;
      const curStroke = session.route.strokes[session.route.strokes.length - 1];
      const lp = session.lastPose;
      if (lp && lp.found && Number.isFinite(lp.x) && Number.isFinite(lp.y)) {
        const x = Math.round(lp.x * 10) / 10;
        const y = Math.round(lp.y * 10) / 10;
        const prev = session.lastPoint;
        if (prev && dist2d(prev.x, prev.y, x, y) <= 10 && !prev.climbMs && !prev.descendMs) {
          return prev;
        }
        const pt = { x, y };
        if (lp.heading !== null && lp.heading !== undefined && Number.isFinite(Number(lp.heading))) {
          pt.heading = Math.round(Number(lp.heading) * 10) / 10;
        }
        if (session.keyStates[session.sprintKey]) pt.sprint = true;
        appendPoint(session, curStroke, pt, session.lastPoseAt);
        broadcast?.({
          type: 'route_record_point',
          strokeIndex: session.route.strokes.length - 1,
          pointIndex: curStroke.points.length - 1,
          point: pt,
          status: buildStatus(),
        });
        return pt;
      }
      return session.lastPoint || null;
    };

    // High-frequency (20Hz / 50ms) key-state accumulator + continuous vertical burst anchoring + in-game hotkeys
    session.keyTimer = setInterval(async () => {
      if (!session || session.pollingKeys) return;
      session.pollingKeys = true;
      try {
        const now = Date.now();
        const dt = Math.min(200, Math.max(0, now - session.lastKeyPollMs));
        session.lastKeyPollMs = now;
        const res = await winhelper.call('get_key_states', { keys: session.trackKeys }, 1500);
        if (!session || !res || !res.states) return;
        const st = res.states;
        session.keyStates = st;

        // In-game recording hotkeys (Alt + P / M / N / L — zero conflict with F1..F6, F8..F10, WASD!)
        const altDown = Boolean(st.alt);
        const hkP = altDown && Boolean(st.p);
        const hkM = altDown && Boolean(st.m);
        const hkN = altDown && Boolean(st.n);
        const hkL = altDown && Boolean(st.l);
        if (hkP && !session.prevHotkeys.p) {
          session.prevHotkeys.p = true;
          winhelper.call('beep', {}, 1000).catch(() => {});
          if (session.paused) void resumeRecording().catch(() => {});
          else void pauseRecording().catch(() => {});
          return;
        }
        if (hkM && !session.prevHotkeys.m && !session.paused) {
          session.prevHotkeys.m = true;
          winhelper.call('beep', {}, 1000).catch(() => {});
          void markWaypoint({ tag: 'landmark' }).catch(() => {});
        }
        if (hkN && !session.prevHotkeys.n && !session.paused) {
          session.prevHotkeys.n = true;
          winhelper.call('beep', {}, 1000).catch(() => {});
          void newStroke({}).catch(() => {});
        }
        if (hkL && !session.prevHotkeys.l) {
          session.prevHotkeys.l = true;
          winhelper.call('beep', {}, 1000).catch(() => {});
          void setPitchLock(!session.wantPitchLock).catch(() => {});
        }
        if (!hkP) session.prevHotkeys.p = false;
        if (!hkM) session.prevHotkeys.m = false;
        if (!hkN) session.prevHotkeys.n = false;
        if (!hkL) session.prevHotkeys.l = false;

        if (session.paused) return;

        const climbDown = Boolean(st[session.climbKey]);
        const descendDown = Boolean(st[session.descendKey]);
        const moveDown = Boolean(st[session.moveKey]);
        const climbRising = climbDown && !session.prevClimbDown;
        session.prevClimbDown = climbDown;

        if (session.verticalCalib.mode === 'multi_jump') {
          if (climbRising) {
            if (session.activeBurst && session.activeBurst.kind === 'climb' && (now - (session.activeBurst.lastTapAt || 0)) <= 1400) {
              session.activeBurst.taps += 1;
              session.activeBurst.lastTapAt = now;
              session.activeBurst.point.deltaZ = burstToDeltaZ(session, session.activeBurst);
            } else {
              flushActiveBurst(session);
              const anchorPt = ensureAnchorPointForBurst('climb');
              if (anchorPt) {
                session.activeBurst = {
                  kind: 'climb',
                  point: anchorPt,
                  ms: 150,
                  taps: 1,
                  lastTapAt: now,
                  startX: anchorPt.x,
                  startY: anchorPt.y,
                  movingTicks: moveDown ? 1 : 0,
                  totalTicks: 1,
                };
                anchorPt.deltaZ = burstToDeltaZ(session, session.activeBurst);
              } else {
                session.pendingDeltaZ = Math.round(((session.pendingDeltaZ || 0) + session.verticalCalib.jumpHeightM) * 10) / 10;
              }
            }
          } else if (session.activeBurst && (now - (session.activeBurst.lastTapAt || 0)) > 1400) {
            flushActiveBurst(session);
          }
          return;
        }

        const activeKind = climbDown ? 'climb' : (descendDown ? 'descend' : '');
        if (activeKind) {
          if (!session.activeBurst || session.activeBurst.kind !== activeKind) {
            flushActiveBurst(session);
            const anchorPt = ensureAnchorPointForBurst(activeKind);
            if (anchorPt) {
              session.activeBurst = {
                kind: activeKind,
                point: anchorPt,
                ms: dt,
                taps: 1,
                startX: anchorPt.x,
                startY: anchorPt.y,
                movingTicks: moveDown ? 1 : 0,
                totalTicks: 1,
              };
            } else if (activeKind === 'climb') {
              session.pendingClimbMs += dt;
            } else {
              session.pendingDescendMs += dt;
            }
          } else {
            session.activeBurst.ms += dt;
            session.activeBurst.totalTicks += 1;
            if (moveDown) session.activeBurst.movingTicks += 1;
            // Live-update anchor waypoint with physical deltaZ (meters)
            if (session.activeBurst.ms >= 150) {
              session.activeBurst.point.deltaZ = burstToDeltaZ(session, session.activeBurst);
            }
          }
        } else if (session.activeBurst) {
          flushActiveBurst(session);
        }
      } catch { /* ignore transient poll errors */ }
      finally {
        if (session) session.pollingKeys = false;
      }
    }, 50);
    session.keyTimer.unref?.();

    // Pose sampling loop (default 3Hz)
    const poseIntervalMs = Math.max(120, Math.round(1000 / hz));
    session.poseTimer = setInterval(async () => {
      if (!session || session.paused || session.pollingPose) return;
      session.pollingPose = true;
      try {
        session.locateAttempts += 1;
        const sampledAt = Date.now();
        const pose = await session.tracker.locate({ fresh: true });
        if (!session) return;
        session.lastPose = pose;
        session.lastPoseAt = sampledAt;
        session.lastError = '';

        // Refresh live pitch-lock telemetry periodically when enabled
        if (session.pitchLockState?.enabled && (session.locateAttempts % 3 === 0)) {
          try {
            const lk = await winhelper.call('get_mouse_axis_lock', {}, 1000);
            if (lk && lk.ok) {
              session.pitchLockState = {
                ok: true,
                mode: String(lk.mode || 'raw_input_cancel'),
                enabled: Boolean(lk.enabled),
                activeNow: Boolean(lk.activeNow),
                clampedEvents: Number(lk.clampedEvents || 0),
                canceledDy: Number(lk.canceledDy || 0),
                error: '',
              };
            }
          } catch { /* ignore */ }
        }

        if (pose && pose.found && Number.isFinite(pose.x) && Number.isFinite(pose.y)) {
          session.locateHits += 1;
          const curStroke = session.route.strokes[session.route.strokes.length - 1];
          const prev = session.lastPoint;
          const x = Math.round(pose.x * 10) / 10;
          const y = Math.round(pose.y * 10) / 10;
          const d = prev ? dist2d(prev.x, prev.y, x, y) : Infinity;
          let heading = prev && d >= 6
            ? Math.round(bearingDeg(prev.x, prev.y, x, y) * 10) / 10
            : (pose.heading !== null && pose.heading !== undefined && Number.isFinite(Number(pose.heading))
              ? Math.round(Number(pose.heading) * 10) / 10
              : null);
          const angleChanged = (heading !== null && session.lastHeading !== null)
            ? Math.abs(angleDiffDeg(session.lastHeading, heading)) >= session.minAngleDeg
            : false;
          const hasPendingDz = Math.abs(Number(session.pendingDeltaZ || 0)) >= 0.4;
          const hasPendingClimb = session.pendingClimbMs >= 180;
          const hasPendingDescend = session.pendingDescendMs >= 180;
          const shouldRecord = !prev
            || d >= session.minDistPx
            || (angleChanged && d >= 10)
            || hasPendingDz
            || hasPendingClimb
            || hasPendingDescend;

          // If a long vertical burst spans > 3x minDistPx or a sharp corner, roll over cleanly
          if (session.activeBurst && (dist2d(session.activeBurst.startX, session.activeBurst.startY, x, y) >= Math.max(90, session.minDistPx * 3) || angleChanged)) {
            const contKind = session.activeBurst.kind;
            flushActiveBurst(session);
            // Keep rolling over on next key poll
            session.activeBurst = null;
            if (contKind === 'climb') session.pendingClimbMs = 0;
            else session.pendingDescendMs = 0;
          }

          if (shouldRecord) {
            const pt = { x, y };
            if (heading !== null) pt.heading = heading;
            if (session.keyStates[session.sprintKey]) pt.sprint = true;
            if (hasPendingDz) {
              pt.deltaZ = Math.round(session.pendingDeltaZ * 10) / 10;
              session.pendingDeltaZ = 0;
            } else if (hasPendingClimb) {
              pt.deltaZ = Math.round((session.pendingClimbMs / 1000) * session.verticalCalib.upRateMps * session.verticalCalib.forwardClimbGain * 10) / 10;
              session.pendingClimbMs = 0;
            } else if (hasPendingDescend) {
              pt.deltaZ = -Math.round((session.pendingDescendMs / 1000) * session.verticalCalib.downRateMps * 10) / 10;
              session.pendingDescendMs = 0;
            }
            appendPoint(session, curStroke, pt, sampledAt);
            if (heading !== null) session.lastHeading = heading;
            broadcast?.({
              type: 'route_record_point',
              strokeIndex: session.route.strokes.length - 1,
              pointIndex: curStroke.points.length - 1,
              point: pt,
              status: buildStatus(),
            });
          } else {
            emitStatus();
          }
        } else {
          // Always broadcast failed locate attempts so UI shows live diagnostics!
          emitStatus();
        }
        await updateHud();
      } catch (e) {
        if (session) {
          session.lastError = e.message || String(e);
          emitStatus();
        }
      } finally {
        if (session) session.pollingPose = false;
      }
    }, poseIntervalMs);
    session.poseTimer.unref?.();

    await updateHud();
    emitStatus();
    return { ok: true, status: buildStatus(), route: session.route };
  }

  async function setPitchLock(enabled) {
    if (!session) {
      const st = await applyPitchLockSafe(false, 0);
      return { ok: true, pitchLock: st, status: buildStatus() };
    }
    session.wantPitchLock = Boolean(enabled);
    session.pitchLockState = await applyPitchLockSafe(session.wantPitchLock && !session.paused, session.hwnd);
    session.route.meta.pitchLocked = Boolean(session.wantPitchLock);
    await updateHud();
    emitStatus();
    return { ok: true, pitchLock: session.pitchLockState, status: buildStatus() };
  }

  async function pauseRecording() {
    if (!session) throw new Error('当前没有进行中的录制');
    flushActiveBurst(session);
    session.paused = true;
    if (session.pitchLockState?.enabled) {
      session.pitchLockState = await applyPitchLockSafe(false, session.hwnd);
    }
    await updateHud();
    emitStatus();
    return { ok: true, status: buildStatus() };
  }

  async function resumeRecording() {
    if (!session) throw new Error('当前没有进行中的录制');
    session.paused = false;
    session.lastKeyPollMs = Date.now();
    if (session.wantPitchLock) {
      session.pitchLockState = await applyPitchLockSafe(true, session.hwnd);
    }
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
          session.lastPoseAt = Date.now();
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
    const explicitDz = Number(o.deltaZ);
    if (Number.isFinite(explicitDz) && Math.abs(explicitDz) >= 0.25) {
      pt.deltaZ = Math.round(explicitDz * 10) / 10;
    } else {
      const climbMs = Number(o.climbMs ?? session.pendingClimbMs) || 0;
      const descendMs = Number(o.descendMs ?? session.pendingDescendMs) || 0;
      if (climbMs >= 100) {
        pt.deltaZ = Math.round((climbMs / 1000) * session.verticalCalib.upRateMps * 10) / 10;
        session.pendingClimbMs = 0;
      } else if (descendMs >= 100) {
        pt.deltaZ = -Math.round((descendMs / 1000) * session.verticalCalib.downRateMps * 10) / 10;
        session.pendingDescendMs = 0;
      }
    }
    if (o.note) pt.note = String(o.note).trim();
    if (Number(o.pauseSec) > 0) pt.pauseSec = Number(o.pauseSec);

    appendPoint(session, curStroke, pt, Date.now());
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
    flushActiveBurst(session);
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
      await applyPitchLockSafe(false, 0);
      return { ok: true, saved: false, status: buildStatus() };
    }
    const cur = session;
    flushActiveBurst(cur);
    session = null;
    if (cur.keyTimer) clearInterval(cur.keyTimer);
    if (cur.poseTimer) clearInterval(cur.poseTimer);
    await applyPitchLockSafe(false, cur.hwnd);
    try { cur.sdk.release(); } catch { /* ignore */ }
    try { await winhelper.call('hud_hide', {}, 2000); } catch { /* ignore */ }

    // Filter out completely empty strokes
    cur.route.strokes = cur.route.strokes.filter((s) => Array.isArray(s.points) && s.points.length > 0);
    const cleaned = cleanRecordedStrokes(cur.route.strokes, cur.pointTimes, { minDistPx: cur.minDistPx });
    cur.route.strokes = cleaned.strokes;
    const jumpFilter = cleaned.summary;
    if (jumpFilter.removedCount || jumpFilter.splitCount || jumpFilter.skipped.length) {
      cur.route.meta = { ...(cur.route.meta || {}), jumpFilter };
    }
    const hasVerticalActions = cur.route.strokes.some((st) => (st.points || []).some((pt) => Math.abs(Number(pt.deltaZ || 0)) >= 0.25 || (pt.climbMs || 0) > 0 || (pt.descendMs || 0) > 0));
    cur.route.meta = { ...(cur.route.meta || {}), hasVerticalActions };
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
      jumpFilter,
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
    void applyPitchLockSafe(false, session.hwnd);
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
    probeLocation,
    setPitchLock,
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
  cleanRecordedStrokes,
};
