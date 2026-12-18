'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nowIso, newId } = require('../shared/util');
const {
  cleanSlug,
  cleanScreenId,
  normalizeGraph,
  normalizeScreen,
  normalizeEdge,
  ensureScreenPositions,
  DYNAMIC_BACK,
  GLOBAL_FROM,
} = require('../shared/ui-graph-schema');

function stripDataUrl(raw) {
  return String(raw || '').replace(/^data:[^;]+;base64,/i, '').trim();
}

function createUiGraphStore(dataDir) {
  const DATA_DIR = path.resolve(dataDir);
  const ROOT_DIR = path.join(DATA_DIR, 'ui-graphs');

  function projectDir(project) {
    return path.join(ROOT_DIR, cleanSlug(project, 'global'));
  }

  function graphFilePath(project, graphId = 'default') {
    return path.join(projectDir(project), `${cleanSlug(graphId, 'default')}.json`);
  }

  function refsDirPath(project, graphId = 'default') {
    return path.join(projectDir(project), `${cleanSlug(graphId, 'default')}_refs`);
  }

  function safeRefPath(project, graphId, fileName) {
    const base = path.basename(String(fileName || '').trim());
    if (!base || base.includes('..') || base.includes('/') || base.includes('\\')) return '';
    const dir = refsDirPath(project, graphId);
    const full = path.resolve(dir, base);
    if (!full.startsWith(path.resolve(dir) + path.sep)) return '';
    return full;
  }

  function writeGraphFile(project, graph) {
    const dir = projectDir(project);
    fs.mkdirSync(dir, { recursive: true });
    const fp = graphFilePath(project, graph.id);
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(graph, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    return graph;
  }

  function get(project = 'global', graphId = 'default') {
    const fp = graphFilePath(project, graphId);
    if (!fs.existsSync(fp)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      return ensureScreenPositions(normalizeGraph(parsed, { project, id: graphId }));
    } catch {
      return null;
    }
  }

  function getOrCreate(project = 'global', graphId = 'default', defaults = {}) {
    const existing = get(project, graphId);
    if (existing) return existing;
    const created = ensureScreenPositions(normalizeGraph({
      ...defaults,
      id: graphId,
      project,
    }, { project, id: graphId }));
    return writeGraphFile(project, created);
  }

  function list({ project = '', unboundOnly = false, includeUnbound = false } = {}) {
    if (!fs.existsSync(ROOT_DIR)) return [];
    const rawFilter = String(project || '').trim();
    const projFilter = (!rawFilter || rawFilter === 'all' || rawFilter === '*') ? '' : cleanSlug(rawFilter, '');
    const out = [];
    const projDirs = fs.readdirSync(ROOT_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const d of projDirs) {
      const pDir = path.join(ROOT_DIR, d.name);
      const files = fs.readdirSync(pDir).filter((f) => f.endsWith('.json'));
      for (const f of files) {
        const gid = f.slice(0, -5);
        const g = get(d.name, gid);
        if (!g) continue;
        const bound = Array.isArray(g.bound_projects) ? g.bound_projects : [];
        if (unboundOnly) {
          if (bound.length > 0) continue;
        } else if (projFilter) {
          if (projFilter === 'global' || projFilter === 'unbound') {
            if (bound.length > 0 && g.project !== 'global') continue;
          } else {
            const isBound = bound.includes(projFilter);
            const isUnboundAllowed = includeUnbound && bound.length === 0;
            if (!isBound && !isUnboundAllowed) continue;
          }
        }
        out.push({
          id: g.id,
          project: g.project,
          bound_projects: bound,
          name: g.name,
          description: g.description,
          coord_fit: g.coord_fit || 'edge_auto',
          reference_width: g.reference_width,
          reference_height: g.reference_height,
          screen_count: Object.keys(g.screens).length,
          edge_count: g.edges.length,
          updated_at: g.updated_at,
        });
      }
    }
    out.sort((a, b) => (a.id === 'default' && b.id !== 'default' ? -1 : b.id === 'default' && a.id !== 'default' ? 1 : a.name.localeCompare(b.name) || a.project.localeCompare(b.project) || a.id.localeCompare(b.id)));
    return out;
  }

  /**
   * Smart runtime graph resolver:
   *   1. Graph bound to `project` with matching `graphId` (prefers same storage namespace)
   *   2. Exact storage `(project, graphId)`
   *   3. Global/independent `('global', graphId)`
   *   4. Unique match by non-default `graphId` across workspace
   */
  function resolveGraph(graphId = 'default', project = '') {
    const gid = cleanSlug(graphId || 'default', 'default');
    const pid = project ? cleanSlug(project, '') : '';

    if (pid && pid !== 'global') {
      const exact = get(pid, gid);
      if (exact && (!Array.isArray(exact.bound_projects) || exact.bound_projects.includes(pid))) {
        return exact;
      }
      const boundMatches = list({ project: pid }).filter((item) => item.id === gid);
      if (boundMatches.length > 0) {
        return get(boundMatches[0].project, boundMatches[0].id);
      }
      if (exact) return exact;
    }

    const globalHit = get('global', gid);
    if (globalHit) return globalHit;

    if (gid !== 'default') {
      const allMatches = list({}).filter((item) => item.id === gid);
      if (allMatches.length === 1) {
        return get(allMatches[0].project, allMatches[0].id);
      }
    }
    return null;
  }

  function createGraph(raw = {}) {
    const bound = Array.isArray(raw.bound_projects)
      ? [...new Set(raw.bound_projects.map((p) => cleanSlug(p, '')).filter((p) => p && p !== 'global'))]
      : (raw.project && cleanSlug(raw.project, 'global') !== 'global' ? [cleanSlug(raw.project, 'global')] : []);
    const storageProject = raw.project
      ? cleanSlug(raw.project, 'global')
      : (bound.length === 1 ? bound[0] : 'global');
    const nameStr = String(raw.name || '').trim().slice(0, 80);
    const asciiBase = nameStr
      .replace(/[^A-Za-z0-9_.-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toLowerCase()
      .slice(0, 32);
    let baseId = raw.id ? cleanSlug(raw.id, '') : (asciiBase || `graph_${newId('').slice(-6)}`);
    if (!baseId) baseId = `graph_${newId('').slice(-6)}`;
    let gid = baseId;
    let n = 2;
    while (get(storageProject, gid)) {
      if (raw.id) throw new Error(`界面路由图 ID「${gid}」已存在，请换一个名称或 ID`);
      gid = `${baseId}_${n++}`;
    }
    const created = ensureScreenPositions(normalizeGraph({
      ...raw,
      id: gid,
      project: storageProject,
      bound_projects: bound,
      name: nameStr || gid,
      created_at: nowIso(),
      updated_at: nowIso(),
    }, { project: storageProject, id: gid }));
    return writeGraphFile(storageProject, created);
  }

  function updateGraphMeta(project = 'global', graphId = 'default', patch = {}) {
    const prev = get(project, graphId);
    if (!prev) throw new Error(`界面路由图不存在: ${project}/${graphId}`);
    const next = {
      ...prev,
      ...(patch.name !== undefined ? { name: String(patch.name || '').trim() || prev.name } : {}),
      ...(patch.description !== undefined ? { description: String(patch.description || '').trim() } : {}),
      ...(patch.coord_fit !== undefined ? { coord_fit: patch.coord_fit } : {}),
      ...(patch.reference_width !== undefined ? { reference_width: Number(patch.reference_width) || prev.reference_width } : {}),
      ...(patch.reference_height !== undefined ? { reference_height: Number(patch.reference_height) || prev.reference_height } : {}),
      ...(Array.isArray(patch.bound_projects) ? { bound_projects: patch.bound_projects } : {}),
      updated_at: nowIso(),
    };
    return save(project, next);
  }

  function updateLayout(project = 'global', graphId = 'default', { positions = {}, layout_custom = true } = {}) {
    const prev = get(project, graphId);
    if (!prev) throw new Error(`界面路由图不存在: ${project}/${graphId}`);
    const posObj = (positions && typeof positions === 'object' && !Array.isArray(positions)) ? positions : {};
    const nextScreens = { ...prev.screens };
    for (const [sid, rawPos] of Object.entries(posObj)) {
      if (!nextScreens[sid] || !rawPos || typeof rawPos !== 'object') continue;
      const x = Number(rawPos.x);
      const y = Number(rawPos.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      nextScreens[sid] = {
        ...nextScreens[sid],
        position: { x: Math.round(x), y: Math.round(y) },
      };
    }
    const next = normalizeGraph({
      ...prev,
      layout_custom: Boolean(layout_custom),
      screens: nextScreens,
      updated_at: nowIso(),
    }, { project, id: graphId });
    return writeGraphFile(project, next);
  }

  function duplicateGraph(project = 'global', graphId = 'default', opts = {}) {
    const src = get(project, graphId);
    if (!src) throw new Error(`界面路由图不存在: ${project}/${graphId}`);
    const bound = Array.isArray(opts.bound_projects) ? opts.bound_projects : [...(src.bound_projects || [])];
    const storageProject = opts.project
      ? cleanSlug(opts.project, 'global')
      : (bound.length === 1 ? bound[0] : 'global');
    const created = createGraph({
      ...src,
      id: opts.id || '',
      name: String(opts.name || `${src.name} (副本)`).trim(),
      project: storageProject,
      bound_projects: bound,
    });
    const srcRefsDir = refsDirPath(project, graphId);
    if (fs.existsSync(srcRefsDir)) {
      const dstRefsDir = refsDirPath(created.project, created.id);
      fs.mkdirSync(dstRefsDir, { recursive: true });
      for (const fname of fs.readdirSync(srcRefsDir)) {
        const sfp = path.join(srcRefsDir, fname);
        const dfp = path.join(dstRefsDir, fname);
        try {
          if (fs.statSync(sfp).isFile()) fs.copyFileSync(sfp, dfp);
        } catch { /* ignore */ }
      }
    }
    return created;
  }

  function save(project = 'global', rawGraph = {}) {
    const gid = cleanSlug(rawGraph?.id || 'default', 'default');
    const prev = get(project, gid);
    const norm = ensureScreenPositions(normalizeGraph({
      ...rawGraph,
      id: gid,
      project,
      bound_projects: rawGraph?.bound_projects !== undefined
        ? rawGraph.bound_projects
        : (prev?.bound_projects !== undefined ? prev.bound_projects : undefined),
      created_at: prev?.created_at || rawGraph?.created_at || nowIso(),
      updated_at: nowIso(),
    }, { project, id: gid }));
    return writeGraphFile(project, norm);
  }

  function remove(project = 'global', graphId = 'default') {
    const fp = graphFilePath(project, graphId);
    if (!fs.existsSync(fp)) return false;
    try { fs.unlinkSync(fp); } catch { return false; }
    const rDir = refsDirPath(project, graphId);
    if (fs.existsSync(rDir)) {
      try { fs.rmSync(rDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return true;
  }

  function upsertScreen(project = 'global', graphId = 'default', rawScreen = {}) {
    const graph = getOrCreate(project, graphId);
    const sid = cleanScreenId(rawScreen.id);
    if (!sid) throw new Error('界面节点缺少合法 id（字母/数字/下划线/短横线）');
    const prev = graph.screens[sid] || null;
    const merged = {
      ...(prev || {}),
      ...rawScreen,
      id: sid,
      refs: rawScreen.refs !== undefined ? rawScreen.refs : (prev?.refs || []),
      position: rawScreen.position !== undefined ? rawScreen.position : prev?.position,
      updated_at: nowIso(),
    };
    const norm = normalizeScreen(merged, sid);
    if (!norm) throw new Error(`非法的界面节点定义: ${sid}`);
    graph.screens[sid] = norm;
    ensureScreenPositions(graph);
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    return { graph, screen: norm, created: !prev };
  }

  function deleteScreen(project = 'global', graphId = 'default', screenId = '') {
    const graph = get(project, graphId);
    const sid = cleanScreenId(screenId);
    if (!graph || !sid || !graph.screens[sid]) return { ok: false, deleted: false };
    const oldRefs = graph.screens[sid].refs || [];
    delete graph.screens[sid];
    // Clean up edges attached to deleted screen
    const beforeEdges = graph.edges.length;
    graph.edges = graph.edges
      .filter((e) => e.from !== sid && e.to !== sid)
      .map((e) => {
        if (Array.isArray(e.possible_targets) && e.possible_targets.includes(sid)) {
          return { ...e, possible_targets: e.possible_targets.filter((t) => t !== sid) };
        }
        return e;
      });
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    for (const ref of oldRefs) {
      const fp = safeRefPath(project, graphId, ref.file);
      if (fp && fs.existsSync(fp)) {
        try { fs.unlinkSync(fp); } catch { /* ignore */ }
      }
    }
    return { ok: true, deleted: true, removed_edges: beforeEdges - graph.edges.length, graph };
  }

  function deleteScreensBatch(project = 'global', graphId = 'default', screenIds = []) {
    const graph = get(project, graphId);
    if (!graph) throw new Error(`界面路由图不存在: ${project}/${graphId}`);
    const ids = [...new Set((Array.isArray(screenIds) ? screenIds : []).map(cleanScreenId).filter((id) => id && graph.screens[id]))];
    if (ids.length === 0) return { ok: true, deleted_ids: [], removed_edges: 0, graph };
    const idSet = new Set(ids);
    const oldRefs = [];
    for (const sid of ids) {
      oldRefs.push(...(graph.screens[sid]?.refs || []));
      delete graph.screens[sid];
    }
    const beforeEdges = graph.edges.length;
    graph.edges = graph.edges
      .filter((e) => !idSet.has(e.from) && !idSet.has(e.to))
      .map((e) => {
        if (Array.isArray(e.possible_targets) && e.possible_targets.some((t) => idSet.has(t))) {
          return { ...e, possible_targets: e.possible_targets.filter((t) => !idSet.has(t)) };
        }
        return e;
      });
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    for (const ref of oldRefs) {
      const fp = safeRefPath(project, graphId, ref.file);
      if (fp && fs.existsSync(fp)) {
        try { fs.unlinkSync(fp); } catch { /* ignore */ }
      }
    }
    return { ok: true, deleted_ids: ids, removed_edges: beforeEdges - graph.edges.length, graph };
  }

  function batchUpdateScreens(project = 'global', graphId = 'default', screenIds = [], patch = {}) {
    const graph = get(project, graphId);
    if (!graph) throw new Error(`界面路由图不存在: ${project}/${graphId}`);
    const ids = [...new Set((Array.isArray(screenIds) ? screenIds : []).map(cleanScreenId).filter((id) => id && graph.screens[id]))];
    if (ids.length === 0) return { ok: true, updated_ids: [], graph };
    const safePatch = (patch && typeof patch === 'object') ? patch : {};
    for (const sid of ids) {
      const merged = {
        ...graph.screens[sid],
        ...(safePatch.layer !== undefined ? { layer: safePatch.layer } : {}),
        ...(safePatch.settle_sec !== undefined ? { settle_sec: safePatch.settle_sec } : {}),
        updated_at: nowIso(),
      };
      const norm = normalizeScreen(merged, sid);
      if (norm) graph.screens[sid] = norm;
    }
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    return { ok: true, updated_ids: ids, graph };
  }

  /**
   * Merge duplicate screen `sourceId` into `targetId`, migrating all incoming/outgoing/$back edges
   * and reference images cleanly while deduplicating identical edges and dropping self-loops.
   */
  function mergeScreens(project = 'global', graphId = 'default', sourceId = '', targetId = '') {
    const graph = get(project, graphId);
    const srcId = cleanScreenId(sourceId);
    const dstId = cleanScreenId(targetId);
    if (!graph) throw new Error(`界面路由图不存在: ${project}/${graphId}`);
    if (!srcId || !dstId || srcId === dstId) throw new Error('请选择两个不同的界面节点进行合并');
    const src = graph.screens[srcId];
    const dst = graph.screens[dstId];
    if (!src) throw new Error(`源界面不存在: ${srcId}`);
    if (!dst) throw new Error(`目标界面不存在: ${dstId}`);

    // Merge refs (keep up to 12)
    const existingRefFiles = new Set((dst.refs || []).map((r) => r.file));
    const mergedRefs = [...(dst.refs || [])];
    for (const r of (src.refs || [])) {
      if (!existingRefFiles.has(r.file)) {
        existingRefFiles.add(r.file);
        mergedRefs.push(r);
      }
    }
    dst.refs = mergedRefs.slice(-12);

    // If destination has no detect predicates yet, inherit source's predicates
    const dstHasPred = (dst.detect?.all?.length || 0) + (dst.detect?.any?.length || 0) > 0;
    const srcHasPred = (src.detect?.all?.length || 0) + (src.detect?.any?.length || 0) > 0;
    if (!dstHasPred && srcHasPred) {
      dst.detect = src.detect;
    }
    dst.settle_sec = Math.max(Number(dst.settle_sec || 0), Number(src.settle_sec || 0));
    dst.updated_at = nowIso();

    // Rewrite all edges pointing from/to srcId -> dstId and deduplicate
    const seenEdgeKeys = new Set();
    const nextEdges = [];
    let migratedEdges = 0;
    let droppedEdges = 0;
    for (const e of (graph.edges || [])) {
      const nextFrom = e.from === srcId ? dstId : e.from;
      const nextTo = e.to === srcId ? dstId : e.to;
      if (nextFrom === nextTo && nextFrom !== GLOBAL_FROM && nextTo !== DYNAMIC_BACK) {
        droppedEdges += 1;
        continue;
      }
      const nextPossible = Array.isArray(e.possible_targets)
        ? [...new Set(e.possible_targets.map((t) => (t === srcId ? dstId : t)).filter((t) => t !== nextFrom))]
        : undefined;
      const nextExclude = Array.isArray(e.exclude_from)
        ? [...new Set(e.exclude_from.map((t) => (t === srcId ? dstId : t)))]
        : undefined;
      const dedupKey = `${nextFrom}|${nextTo}|${JSON.stringify(e.action || {})}`;
      if (seenEdgeKeys.has(dedupKey)) {
        droppedEdges += 1;
        continue;
      }
      seenEdgeKeys.add(dedupKey);
      if (e.from === srcId || e.to === srcId) migratedEdges += 1;
      nextEdges.push({
        ...e,
        from: nextFrom,
        to: nextTo,
        ...(nextPossible && nextPossible.length ? { possible_targets: nextPossible } : {}),
        ...(nextExclude && nextExclude.length ? { exclude_from: nextExclude } : {}),
        updated_at: nowIso(),
      });
    }
    graph.edges = nextEdges;
    delete graph.screens[srcId];
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    return { ok: true, merged_from: srcId, merged_into: dstId, migrated_edges: migratedEdges, dropped_edges: droppedEdges, graph };
  }

  function upsertEdge(project = 'global', graphId = 'default', rawEdge = {}) {
    const graph = getOrCreate(project, graphId);
    const norm = normalizeEdge(rawEdge);
    if (!norm) throw new Error('边定义非法：必须提供 from、to（界面 id 或 "$back"）以及合法 action');
    if (norm.from !== GLOBAL_FROM && !graph.screens[norm.from]) {
      throw new Error(`边的起点界面「${norm.from}」不存在，请先添加该界面节点`);
    }
    if (norm.to !== DYNAMIC_BACK && !graph.screens[norm.to]) {
      throw new Error(`边的终点界面「${norm.to}」不存在，请先添加该界面节点`);
    }
    const idx = graph.edges.findIndex((e) => e.id === norm.id);
    const created = idx < 0;
    if (idx >= 0) {
      graph.edges[idx] = {
        ...graph.edges[idx],
        ...norm,
        stats: norm.stats || graph.edges[idx].stats,
        updated_at: nowIso(),
      };
    } else {
      graph.edges.push(norm);
    }
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    return { graph, edge: idx >= 0 ? graph.edges[idx] : norm, created };
  }

  function deleteEdge(project = 'global', graphId = 'default', edgeId = '') {
    const graph = get(project, graphId);
    const eid = String(edgeId || '').trim();
    if (!graph || !eid) return { ok: false, deleted: false };
    const before = graph.edges.length;
    graph.edges = graph.edges.filter((e) => e.id !== eid);
    if (graph.edges.length === before) return { ok: false, deleted: false };
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    return { ok: true, deleted: true, graph };
  }

  function addScreenRef(project = 'global', graphId = 'default', screenId = '', {
    base64 = '',
    format = 'jpg',
    width = 0,
    height = 0,
    cursor_locked = undefined,
    note = '',
  } = {}) {
    const graph = get(project, graphId);
    const sid = cleanScreenId(screenId);
    if (!graph || !graph.screens[sid]) throw new Error(`界面节点不存在: ${sid}`);
    const cleanB64 = stripDataUrl(base64);
    if (!cleanB64) throw new Error('缺少参考图 base64 数据');
    const ext = ['png', 'jpg', 'jpeg', 'webp'].includes(String(format || '').toLowerCase())
      ? (String(format).toLowerCase() === 'jpeg' ? 'jpg' : String(format).toLowerCase())
      : 'jpg';
    const refId = newId('ref_');
    const file = `${sid}_${refId}.${ext}`;
    const dir = refsDirPath(project, graphId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), Buffer.from(cleanB64, 'base64'));
    const ref = {
      id: refId,
      file,
      width: Math.max(0, Math.round(Number(width) || 0)),
      height: Math.max(0, Math.round(Number(height) || 0)),
      ...(cursor_locked !== undefined && cursor_locked !== null ? { cursor_locked: Boolean(cursor_locked) } : {}),
      note: String(note || '').trim().slice(0, 160),
      created_at: nowIso(),
    };
    const sc = graph.screens[sid];
    sc.refs = [...(sc.refs || []), ref].slice(-12);
    sc.updated_at = nowIso();
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    return { graph, screen: sc, ref };
  }

  function deleteScreenRef(project = 'global', graphId = 'default', screenId = '', refId = '') {
    const graph = get(project, graphId);
    const sid = cleanScreenId(screenId);
    if (!graph || !graph.screens[sid]) return { ok: false, deleted: false };
    const sc = graph.screens[sid];
    const target = (sc.refs || []).find((r) => r.id === refId || r.file === refId);
    if (!target) return { ok: false, deleted: false };
    sc.refs = (sc.refs || []).filter((r) => r.id !== target.id);
    const fp = safeRefPath(project, graphId, target.file);
    if (fp && fs.existsSync(fp)) {
      try { fs.unlinkSync(fp); } catch { /* ignore */ }
    }
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    return { ok: true, deleted: true, graph };
  }

  function recordEdgeOutcome(project = 'global', graphId = 'default', edgeId = '', { ok = true, elapsedMs = 0 } = {}) {
    const graph = get(project, graphId);
    if (!graph) return null;
    const edge = graph.edges.find((e) => e.id === edgeId);
    if (!edge) return null;
    const prev = edge.stats || { hits: 0, fails: 0, avg_ms: 0, last_verified_at: '' };
    const totalPrev = prev.hits + prev.fails;
    const hits = prev.hits + (ok ? 1 : 0);
    const fails = prev.fails + (ok ? 0 : 1);
    const ms = Math.max(0, Math.round(Number(elapsedMs) || 0));
    const avgMs = totalPrev > 0 ? Math.round((prev.avg_ms * totalPrev + ms) / (totalPrev + 1)) : ms;
    edge.stats = {
      hits,
      fails,
      avg_ms: avgMs,
      last_verified_at: ok ? nowIso() : prev.last_verified_at,
    };
    if (ok) edge.verification = 'verified_live';
    graph.updated_at = nowIso();
    writeGraphFile(project, graph);
    return edge;
  }

  function exportProjectGraphs(project = 'global', { includeRefs = true } = {}) {
    const summaries = list({ project });
    const items = [];
    for (const sum of summaries) {
      const g = get(sum.project, sum.id);
      if (!g) continue;
      const refFiles = {};
      if (includeRefs) {
        for (const sc of Object.values(g.screens)) {
          for (const ref of (sc.refs || [])) {
            const fp = safeRefPath(g.project, g.id, ref.file);
            if (fp && fs.existsSync(fp)) {
              try {
                const buf = fs.readFileSync(fp);
                if (buf.length <= 2 * 1024 * 1024) {
                  refFiles[ref.file] = buf.toString('base64');
                }
              } catch { /* ignore */ }
            }
          }
        }
      }
      items.push({ graph: g, ref_files: refFiles });
    }
    return items;
  }

  function importProjectGraphs(project = 'global', items = [], { overwrite = true } = {}) {
    const imported = [];
    if (!Array.isArray(items)) return imported;
    for (const entry of items) {
      const rawG = entry?.graph || entry;
      if (!rawG || typeof rawG !== 'object') continue;
      const gid = cleanSlug(rawG.id || 'default', 'default');
      if (!overwrite && get(project, gid)) continue;
      const targetProj = cleanSlug(project, 'global');
      const saved = save(targetProj, {
        ...rawG,
        id: gid,
        project: targetProj,
        bound_projects: targetProj !== 'global' ? [targetProj] : [],
      });
      const refFiles = (entry?.ref_files && typeof entry.ref_files === 'object') ? entry.ref_files : {};
      const rDir = refsDirPath(project, gid);
      const keys = Object.keys(refFiles);
      if (keys.length > 0) {
        fs.mkdirSync(rDir, { recursive: true });
        for (const fname of keys) {
          const safe = safeRefPath(project, gid, fname);
          if (!safe) continue;
          const b64 = stripDataUrl(refFiles[fname]);
          if (b64) {
            try { fs.writeFileSync(safe, Buffer.from(b64, 'base64')); } catch { /* ignore */ }
          }
        }
      }
      imported.push(saved.id);
    }
    return imported;
  }

  return {
    ROOT_DIR,
    list,
    get,
    resolveGraph,
    getOrCreate,
    createGraph,
    updateGraphMeta,
    updateLayout,
    duplicateGraph,
    save,
    remove,
    upsertScreen,
    deleteScreen,
    deleteScreensBatch,
    batchUpdateScreens,
    mergeScreens,
    upsertEdge,
    deleteEdge,
    addScreenRef,
    deleteScreenRef,
    getRefFilePath: safeRefPath,
    recordEdgeOutcome,
    exportProjectGraphs,
    importProjectGraphs,
  };
}

module.exports = { createUiGraphStore };
