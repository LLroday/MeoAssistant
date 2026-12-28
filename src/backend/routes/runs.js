'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sendJson, sendError } = require('../http/util');
const { isStopError } = require('../../engine/primitives');
const { compareFlowOffline } = require('../offline-comparison');
const { inspectUiControls } = require('../ui-automation');

function toUserDataMediaUrl(rel) {
  const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!clean) return '';
  return `/media/user-data/${clean.split('/').map((s) => encodeURIComponent(s)).join('/')}`;
}

function findMapPreviewForRegion(userDataDir, mapDataPath = '', region = '') {
  const clean = String(mapDataPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (clean && !clean.includes('..')) {
    const full = path.resolve(userDataDir, clean);
    if (full.startsWith(path.resolve(userDataDir) + path.sep) && fs.existsSync(full)) {
      return toUserDataMediaUrl(clean);
    }
  }
  const reg = String(region || '').trim().toLowerCase();
  if (!reg || !fs.existsSync(userDataDir)) return '';
  const stack = [path.resolve(userDataDir)];
  let best = '';
  let bestScore = 0;
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) stack.push(full);
      else if (ent.isFile() && /\.(png|jpg|jpeg|webp)$/i.test(ent.name)) {
        const rel = path.relative(userDataDir, full).replace(/\\/g, '/');
        const low = rel.toLowerCase();
        if (!low.includes(reg)) continue;
        let score = 2;
        if (low.includes('_d8.')) score += 6;
        else if (low.includes('_d4.')) score += 4;
        if (score > bestScore) { bestScore = score; best = rel; }
      }
    }
  }
  return best ? toUserDataMediaUrl(best) : '';
}

function registerRunRoutes(router) {
  router.add('GET', '/api/artifacts/recent', async (ctx) => {
    const dataDir = ctx.services.dataDir;
    const userDataDir = path.join(dataDir, 'user-data');
    const runsDir = path.join(dataDir, 'runs');
    const byRunId = new Map();

    // 1. Load persisted runs/*/artifacts.json from disk
    if (fs.existsSync(runsDir)) {
      let dirs = [];
      try { dirs = fs.readdirSync(runsDir, { withFileTypes: true }); } catch { dirs = []; }
      for (const ent of dirs) {
        if (!ent.isDirectory()) continue;
        const fp = path.join(runsDir, ent.name, 'artifacts.json');
        if (!fs.existsSync(fp)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
          const arts = Array.isArray(parsed?.artifacts) ? parsed.artifacts : [];
          if (!arts.length) continue;
          const rid = String(parsed.run_id || ent.name);
          byRunId.set(rid, {
            run_id: rid,
            flow_id: String(parsed.flow_id || arts[0]?.flow_id || ''),
            flow_name: String(parsed.flow_name || ''),
            updated_at: Number(parsed.updated_at || arts[arts.length - 1]?.ts || 0),
            artifacts: arts,
          });
        } catch { /* skip corrupt */ }
      }
    }

    // 2. Merge live in-memory runs (may be newer than disk)
    for (const r of (ctx.services.runner.listRuns?.() || [])) {
      const arts = ctx.services.runner.getArtifacts?.(r.run_id) || [];
      if (!arts.length) continue;
      byRunId.set(r.run_id, {
        run_id: r.run_id,
        flow_id: r.flow_id || '',
        flow_name: r.flow_name || '',
        updated_at: Number(arts[arts.length - 1]?.ts || r.finished_at || r.started_at || Date.now()),
        artifacts: arts,
      });
    }

    // 3. Enrich pin artifacts with offline map preview URLs & flow names
    const flowNameCache = new Map();
    const mapPreviewCache = new Map();
    const runs = [...byRunId.values()].map((entry) => {
      let flowName = entry.flow_name;
      if (!flowName && entry.flow_id) {
        if (!flowNameCache.has(entry.flow_id)) {
          try {
            const f = ctx.services.storage.loadFlow(entry.flow_id);
            flowNameCache.set(entry.flow_id, f?.name || entry.flow_id);
          } catch {
            flowNameCache.set(entry.flow_id, entry.flow_id);
          }
        }
        flowName = flowNameCache.get(entry.flow_id);
      }
      let pinCount = 0;
      const enriched = entry.artifacts.map((a) => {
        const d = (a?.data && typeof a.data === 'object') ? a.data : null;
        if (d && Number.isFinite(Number(d.x)) && Number.isFinite(Number(d.y))) {
          pinCount += 1;
          const cacheKey = `${d.mapDataPath || ''}|${d.region || ''}`;
          if (!mapPreviewCache.has(cacheKey)) {
            mapPreviewCache.set(cacheKey, findMapPreviewForRegion(userDataDir, d.mapDataPath, d.region));
          }
          const mapPreviewUrl = mapPreviewCache.get(cacheKey);
          return { ...a, mapPreviewUrl };
        }
        return a;
      });
      return {
        run_id: entry.run_id,
        flow_id: entry.flow_id,
        flow_name: flowName || entry.run_id,
        updated_at: entry.updated_at,
        count: enriched.length,
        pinCount,
        artifacts: enriched,
      };
    });

    runs.sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
    const limited = runs.slice(0, 40);
    const totalArtifacts = limited.reduce((acc, r) => acc + r.count, 0);
    sendJson(ctx.res, 200, { ok: true, count: limited.length, totalArtifacts, runs: limited });
  });
  router.add('GET', '/api/runs/history', async (ctx) => {
    const dataDir = ctx.services.dataDir;
    const runsDir = path.join(dataDir, 'runs');
    const filterProject = String(ctx.url.searchParams.get('project') || '').trim();
    const filterFlowId = String(ctx.url.searchParams.get('flowId') || '').trim();
    const filterStatus = String(ctx.url.searchParams.get('status') || '').trim();
    const limit = Math.max(1, Math.min(200, Number(ctx.url.searchParams.get('limit') || 80)));

    const flowMetaMap = new Map();
    try {
      const allFlows = await ctx.services.storage.listFlows();
      for (const f of allFlows) flowMetaMap.set(f.id, f);
    } catch { /* ignore */ }

    const byRunId = new Map();

    // 1) Persisted disk runs (report.json preferred; fallback to legacy artifacts.json)
    if (fs.existsSync(runsDir)) {
      let dirs = [];
      try { dirs = fs.readdirSync(runsDir, { withFileTypes: true }); } catch { dirs = []; }
      for (const ent of dirs) {
        if (!ent.isDirectory()) continue;
        const reportFp = path.join(runsDir, ent.name, 'report.json');
        const artFp = path.join(runsDir, ent.name, 'artifacts.json');
        if (fs.existsSync(reportFp)) {
          try {
            const r = JSON.parse(fs.readFileSync(reportFp, 'utf8'));
            const fid = String(r.flow_id || '');
            const fm = flowMetaMap.get(fid);
            const logs = Array.isArray(r.logs) ? r.logs : [];
            const arts = Array.isArray(r.artifacts) ? r.artifacts : [];
            const pinCount = arts.filter((a) => a?.data && Number.isFinite(Number(a.data.x)) && Number.isFinite(Number(a.data.y))).length;
            byRunId.set(String(r.run_id || ent.name), {
              run_id: String(r.run_id || ent.name),
              flow_id: fid,
              flow_name: String(r.flow_name || fm?.name || fid || ent.name),
              project: String(r.project || fm?.project || 'global'),
              flow_kind: String(r.flow_kind || fm?.kind || 'sub'),
              status: String(r.status || 'unknown'),
              dry_run: Boolean(r.dry_run),
              acceptance_status: r.acceptance?.status || 'unchecked',
              has_error_frame: arts.some(a => a.kind === 'error_frame'),
              started_at: Number(r.started_at || 0),
              finished_at: Number(r.finished_at || 0),
              duration_ms: Number(r.duration_ms || 0),
              steps: Number(r.steps || 0),
              error: r.error || null,
              logCount: logs.length,
              errorCount: logs.filter((l) => l.level === 'error').length,
              warnCount: logs.filter((l) => l.level === 'warn').length,
              artifactCount: arts.length,
              pinCount,
              report_config: r.report_config || null,
            });
          } catch { /* skip corrupt */ }
        } else if (fs.existsSync(artFp)) {
          try {
            const p = JSON.parse(fs.readFileSync(artFp, 'utf8'));
            const arts = Array.isArray(p.artifacts) ? p.artifacts : [];
            const fid = String(p.flow_id || arts[0]?.flow_id || '');
            const fm = flowMetaMap.get(fid);
            const pinCount = arts.filter((a) => a?.data && Number.isFinite(Number(a.data.x)) && Number.isFinite(Number(a.data.y))).length;
            byRunId.set(String(p.run_id || ent.name), {
              run_id: String(p.run_id || ent.name),
              flow_id: fid,
              flow_name: String(p.flow_name || fm?.name || fid || ent.name),
              project: String(fm?.project || 'global'),
              flow_kind: String(fm?.kind || 'sub'),
              status: 'unknown',
              acceptance_status: 'unchecked',
              started_at: Number(p.updated_at || arts[0]?.ts || 0),
              finished_at: Number(p.updated_at || 0),
              duration_ms: 0,
              steps: 0,
              error: null,
              logCount: 0,
              errorCount: 0,
              warnCount: 0,
              artifactCount: arts.length,
              pinCount,
              report_config: null,
            });
          } catch { /* skip corrupt */ }
        }
      }
    }

    // 2) Merge live in-memory runs (always fresher for active/recent runs)
    for (const r of (ctx.services.runner.listRuns?.(100) || [])) {
      const full = ctx.services.runner.getRun?.(r.run_id);
      const hist = Array.isArray(full?.history) ? full.history : [];
      const logs = hist.filter((h) => h && (h.type === 'log' || h.message || h.type === 'node_error'));
      const arts = ctx.services.runner.getArtifacts?.(r.run_id) || [];
      const pinCount = arts.filter((a) => a?.data && Number.isFinite(Number(a.data.x)) && Number.isFinite(Number(a.data.y))).length;
      const fm = flowMetaMap.get(r.flow_id);
      const vars = r.variables && typeof r.variables === 'object' ? r.variables : {};
      byRunId.set(r.run_id, {
        run_id: r.run_id,
        flow_id: r.flow_id || '',
        flow_name: String(r.flow_name || fm?.name || r.flow_id || r.run_id),
        project: String(r.project || fm?.project || 'global'),
        flow_kind: String(r.flow_kind || fm?.kind || 'sub'),
        status: String(r.status || 'running'),
        dry_run: Boolean(r.dry_run),
        acceptance_status: r.acceptance?.status || 'unchecked',
        has_error_frame: arts.some(a => a.kind === 'error_frame'),
        started_at: Number(r.started_at || 0),
        finished_at: Number(r.finished_at || 0),
        duration_ms: r.finished_at && r.started_at ? Math.max(0, r.finished_at - r.started_at) : (r.started_at ? Math.max(0, Date.now() - r.started_at) : 0),
        steps: Number(r.steps || 0),
        error: r.error || null,
        logCount: logs.length,
        errorCount: logs.filter((l) => l.level === 'error' || l.type === 'node_error').length,
        warnCount: logs.filter((l) => l.level === 'warn').length,
        artifactCount: arts.length,
        pinCount,
        report_config: (vars.__report_config__ && typeof vars.__report_config__ === 'object') ? vars.__report_config__ : null,
      });
    }

    let list = [...byRunId.values()];
    if (filterProject && filterProject !== 'all') list = list.filter((r) => r.project === filterProject);
    if (filterFlowId) list = list.filter((r) => r.flow_id === filterFlowId);
    if (filterStatus && filterStatus !== 'all') {
      list = list.filter(r => filterStatus === 'error' ? ['error', 'failed'].includes(r.status) : r.status === filterStatus);
    }
    list.sort((a, b) => (b.started_at || b.finished_at || 0) - (a.started_at || a.finished_at || 0));

    // Read user-customized report templates per flow
    const tplPath = path.join(runsDir, 'report-templates.json');
    let templates = {};
    if (fs.existsSync(tplPath)) {
      try { templates = JSON.parse(fs.readFileSync(tplPath, 'utf8')) || {}; } catch { templates = {}; }
    }

    sendJson(ctx.res, 200, {
      ok: true,
      count: Math.min(limit, list.length),
      total: list.length,
      runs: list.slice(0, limit),
      templates,
    });
  });

  router.add('GET', '/api/runs/report-templates', async (ctx) => {
    const tplPath = path.join(ctx.services.dataDir, 'runs', 'report-templates.json');
    let templates = {};
    if (fs.existsSync(tplPath)) {
      try { templates = JSON.parse(fs.readFileSync(tplPath, 'utf8')) || {}; } catch { templates = {}; }
    }
    sendJson(ctx.res, 200, { ok: true, templates });
  });

  router.add('PUT', '/api/runs/report-templates', async (ctx) => {
    const body = await ctx.body();
    const flowId = String(body?.flow_id || body?.flowId || '').trim();
    if (!flowId) { sendError(ctx.res, 400, '缺少 flow_id'); return; }
    const runsDir = path.join(ctx.services.dataDir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const tplPath = path.join(runsDir, 'report-templates.json');
    let templates = {};
    if (fs.existsSync(tplPath)) {
      try { templates = JSON.parse(fs.readFileSync(tplPath, 'utf8')) || {}; } catch { templates = {}; }
    }
    templates[flowId] = {
      template: String(body?.template || 'auto'),
      customSchema: (body?.customSchema && typeof body.customSchema === 'object') ? body.customSchema : null,
      exportFormat: String(body?.exportFormat || 'json'),
      updated_at: new Date().toISOString(),
    };
    fs.writeFileSync(tplPath, JSON.stringify(templates, null, 2), 'utf8');
    sendJson(ctx.res, 200, { ok: true, flow_id: flowId, config: templates[flowId] });
  });

  router.add('POST', /^\/api\/runs\/([^/]+)\/acceptance$/, async (ctx, match) => {
    const result = ctx.services.runner.submitManualAcceptance(decodeURIComponent(match[1]), await ctx.body());
    if (!result.ok) { sendError(ctx.res, result.code, result.error); return; }
    sendJson(ctx.res, 200, result);
  });

  router.add('GET', /^\/api\/runs\/([^/]+)\/report$/, async (ctx, match) => {
    const runId = decodeURIComponent(match[1]);
    const dataDir = ctx.services.dataDir;
    const userDataDir = path.join(dataDir, 'user-data');
    const runsDir = path.join(dataDir, 'runs');
    const safeId = runId.replace(/[^A-Za-z0-9_.-]/g, '');

    let report = null;
    const live = ctx.services.runner.getRun?.(runId);
    if (live) {
      const hist = Array.isArray(live.history) ? live.history : [];
      const logs = hist
        .filter((h) => h && (h.type === 'log' || h.message || h.type === 'node_error'))
        .map((h) => ({
          ts: Number(h.ts || Date.now()),
          level: String(h.level || (h.type === 'node_error' ? 'error' : 'info')),
          message: String(h.message || h.error || ''),
          node_id: h.node_id || null,
          title: h.title || '',
        }));
      const arts = ctx.services.runner.getArtifacts?.(runId) || [];
      report = {
        run_id: live.run_id,
        flow_id: live.flow_id || '',
        flow_revision: live.flow_revision,
        flow_name: live.flow_name || live.run_id,
        project: live.project || 'global',
        flow_kind: live.flow_kind || 'sub',
        status: live.status,
        dry_run: Boolean(live.dry_run),
        acceptance: live.acceptance,
        started_at: live.started_at,
        finished_at: live.finished_at,
        duration_ms: live.finished_at && live.started_at ? Math.max(0, live.finished_at - live.started_at) : (live.started_at ? Math.max(0, Date.now() - live.started_at) : 0),
        steps: live.steps || 0,
        error: live.error || null,
        warnings: live.warnings || [],
        variables: live.variables || {},
        report_config: live.variables?.__report_config__ || null,
        logs,
        artifacts: arts,
      };
    } else {
      const reportFp = path.join(runsDir, safeId, 'report.json');
      const artFp = path.join(runsDir, safeId, 'artifacts.json');
      if (fs.existsSync(reportFp)) {
        try { report = JSON.parse(fs.readFileSync(reportFp, 'utf8')); } catch { report = null; }
      } else if (fs.existsSync(artFp)) {
        try {
          const p = JSON.parse(fs.readFileSync(artFp, 'utf8'));
          report = {
            run_id: String(p.run_id || safeId),
            flow_id: String(p.flow_id || ''),
            flow_name: String(p.flow_name || p.run_id || safeId),
            project: 'global',
            flow_kind: 'sub',
            status: 'unknown',
            started_at: Number(p.updated_at || 0),
            finished_at: Number(p.updated_at || 0),
            duration_ms: 0,
            steps: 0,
            error: null,
            warnings: [],
            variables: {},
            report_config: null,
            logs: [],
            artifacts: Array.isArray(p.artifacts) ? p.artifacts : [],
          };
        } catch { report = null; }
      }
    }

    if (!report) { sendError(ctx.res, 404, '运行报告不存在'); return; }

    // Enrich spatial artifacts with mapPreviewUrl
    const mapPreviewCache = new Map();
    const enrichedArtifacts = (Array.isArray(report.artifacts) ? report.artifacts : []).map((a) => {
      const d = (a?.data && typeof a.data === 'object') ? a.data : null;
      if (d && Number.isFinite(Number(d.x)) && Number.isFinite(Number(d.y))) {
        const cacheKey = `${d.mapDataPath || ''}|${d.region || ''}`;
        if (!mapPreviewCache.has(cacheKey)) {
          mapPreviewCache.set(cacheKey, findMapPreviewForRegion(userDataDir, d.mapDataPath, d.region));
        }
        return { ...a, mapPreviewUrl: mapPreviewCache.get(cacheKey) };
      }
      return a;
    });
    report.artifacts = enrichedArtifacts;
    report.acceptance ??= { status: 'unchecked', checks: [] };
    sendJson(ctx.res, 200, { ok: true, report });
  });

  router.add('GET', /^\/api\/runs\/([^/]+)\/report\/export$/, async (ctx, match) => {
    const runId = decodeURIComponent(match[1]);
    const format = String(ctx.url.searchParams.get('format') || 'json').toLowerCase();
    const safeId = runId.replace(/[^A-Za-z0-9_.-]/g, '');
    const reportFp = path.join(ctx.services.dataDir, 'runs', safeId, 'report.json');
    let report = null;
    const live = ctx.services.runner.getRun?.(runId);
    if (live) {
      const logs = (live.history || [])
        .filter((h) => h && (h.type === 'log' || h.message || h.type === 'node_error'))
        .map((h) => ({ ts: Number(h.ts || 0), level: h.level || 'info', message: h.message || h.error || '' }));
      report = {
        run_id: live.run_id,
        flow_id: live.flow_id,
        flow_revision: live.flow_revision,
        flow_name: live.flow_name,
        status: live.status,
        dry_run: Boolean(live.dry_run),
        acceptance: live.acceptance,
        started_at: live.started_at,
        finished_at: live.finished_at,
        error: live.error,
        variables: live.variables || {},
        logs,
        artifacts: ctx.services.runner.getArtifacts?.(runId) || [],
      };
    } else if (fs.existsSync(reportFp)) {
      try { report = JSON.parse(fs.readFileSync(reportFp, 'utf8')); } catch { report = null; }
    }
    if (!report) { sendError(ctx.res, 404, '运行报告不存在'); return; }

    report.acceptance ??= { status: 'unchecked', checks: [] };
    if (format === 'markdown' || format === 'md') {
      const lines = [
        `# 运行报告：${report.flow_name || report.run_id}`,
        '',
        `- **运行 ID**: \`${report.run_id}\``,
        `- **状态**: \`${report.status}\``,
        `- **开始时间**: ${report.started_at ? new Date(report.started_at).toISOString() : '-'}`,
        `- **错误**: ${report.error || '无'}`,
        `- **日志数**: ${(report.logs || []).length} · **成果数**: ${(report.artifacts || []).length}`,
        '',
        '## 目标验收 · ' + report.acceptance.status,
        ...(report.flow_revision ? ['流程版本 ' + report.flow_revision] : []),
        report.dry_run ? '试运行，不作为实跑证据' : report.acceptance.reason || '',
        ...(report.acceptance.checks || []).map(c => '- [' + c.status + '] ' + c.label + ' · ' + (c.evidence || '待核实') + (c.reviewed_at ? ' · ' + c.reviewed_at : '')),
        '',
        '## 执行日志',
        ...(report.logs || []).map((l) => `- [${String(l.level || 'info').toUpperCase()}] ${l.message}`),
      ];
      ctx.res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeId}_report.md"`,
      });
      ctx.res.end(lines.join('\n'));
      return;
    }
    sendJson(ctx.res, 200, report);
  });

  router.add('GET', '/api/runs', async (ctx) => {
    const { runner } = ctx.services;
    sendJson(ctx.res, 200, {
      active_runs: runner.activeRuns(),
      runs: runner.listRuns(),
    });
  });

  router.add('POST', '/api/runs/stop-all', async (ctx) => {
    const ok = await ctx.services.runner.stopAll();
    sendJson(ctx.res, 200, { ok });
  });

  router.add('POST', '/api/runs/stop', async (ctx) => {
    const ok = await ctx.services.runner.stop('');
    sendJson(ctx.res, 200, { ok });
  });

  router.add('POST', '/api/runs/hotkey', async (ctx) => {
    const body = await ctx.body();
    const res = await ctx.services.runner.triggerHotkeyAction(body?.action || '', body?.combo || '');
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/runs\/([^/]+)\/sentinel-toggle$/, async (ctx, match) => {
    const runId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const res = ctx.services.runner.toggleSentinelTrigger(runId, body?.trigger_id, body?.enabled);
    sendJson(ctx.res, res.ok ? 200 : 400, res);
  });

  router.add('POST', /^\/api\/runs\/([^/]+)\/(stop|pause|resume)$/, async (ctx, match) => {
    const { runner } = ctx.services;
    const runId = decodeURIComponent(match[1]);
    const action = match[2];
    if (action === 'stop') { sendJson(ctx.res, 200, { ok: await runner.stop(runId) }); return; }
    if (action === 'pause') { sendJson(ctx.res, 200, { ok: runner.pause(runId) }); return; }
    if (action === 'resume') { sendJson(ctx.res, 200, { ok: runner.resume(runId) }); }
  });

  router.add('GET', /^\/api\/runs\/([^/]+)\/artifacts$/, async (ctx, match) => {
    const runId = decodeURIComponent(match[1]);
    const artifacts = ctx.services.runner.getArtifacts(runId);
    sendJson(ctx.res, 200, { run_id: runId, artifacts });
  });

  router.add('GET', /^\/api\/runs\/([^/]+)\/artifacts\/export$/, async (ctx, match) => {
    const runId = decodeURIComponent(match[1]);
    const format = String(ctx.url.searchParams.get('format') || 'json').toLowerCase();
    const artifacts = ctx.services.runner.getArtifacts(runId);
    if (format === 'csv') {
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const header = ['id', 'ts', 'kind', 'title', 'summary', 'tags', 'data'].join(',');
      const rows = artifacts.map((a) => [
        esc(a.id),
        esc(new Date(a.ts || 0).toISOString()),
        esc(a.kind),
        esc(a.title),
        esc(a.summary),
        esc((a.tags || []).join(';')),
        esc(a.data === null || a.data === undefined ? '' : JSON.stringify(a.data)),
      ].join(','));
      const csv = `\uFEFF${[header, ...rows].join('\r\n')}`;
      ctx.res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${runId}_artifacts.csv"`,
      });
      ctx.res.end(csv);
      return;
    }
    if (format === 'meomarks' || format === 'pins' || format === 'geojson') {
      const markers = [];
      for (const a of artifacts) {
        const d = a?.data && typeof a.data === 'object' ? a.data : null;
        if (!d) continue;
        const x = Number(d.x);
        const y = Number(d.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        markers.push({
          id: a.id,
          region: String(d.region || 'default'),
          name: String(d.name || a.title || '标记点'),
          note: String(d.note || a.summary || ''),
          x: Math.round(x * 10) / 10,
          y: Math.round(y * 10) / 10,
        });
      }
      if (format === 'geojson') {
        sendJson(ctx.res, 200, {
          type: 'FeatureCollection',
          exported_at: new Date().toISOString(),
          features: markers.map((m) => ({
            type: 'Feature',
            id: m.id,
            geometry: { type: 'Point', coordinates: [m.x, m.y] },
            properties: { region: m.region, name: m.name, note: m.note },
          })),
        });
        return;
      }
      const appTag = String((typeof ctx.query?.get === 'function' ? ctx.query.get('app') : ctx.query?.app) || 'MeoAssistant').trim() || 'MeoAssistant';
      sendJson(ctx.res, 200, {
        format: 'meomarks',
        app: appTag,
        kind: 'markers',
        version: 1,
        exported_at: new Date().toISOString(),
        markers,
      });
      return;
    }
    sendJson(ctx.res, 200, { run_id: runId, count: artifacts.length, artifacts });
  });

  router.add('POST', '/api/runs/ui-controls', async (ctx) => {
    try {
      sendJson(ctx.res, 200, await inspectUiControls(await ctx.body()));
    } catch (e) {
      if (isStopError(e)) throw e;
      sendError(ctx.res, 400, e.message);
    }
  });

  router.add('POST', '/api/runs/compare-offline', async (ctx) => {
    try {
      sendJson(ctx.res, 200, await compareFlowOffline(ctx.services, await ctx.body(24 * 1024 * 1024)));
    } catch (e) {
      if (isStopError(e)) throw e;
      sendError(ctx.res, 400, e.code === 'ENOENT' ? '找不到对应的历史版本' : e.message);
    }
  });

  router.add('POST', '/api/runs/replay', async (ctx) => {
    try {
      const body = await ctx.body(40 * 1024 * 1024);
      const flowId = String(body?.flow_id || body?.flowId || '').trim();
      const images = Array.isArray(body?.images) ? body.images : [];
      if (!flowId) { sendError(ctx.res, 400, '缺少 flow_id'); return; }
      if (!images.length) { sendError(ctx.res, 400, '离线回放至少需要 1 张图片'); return; }
      const started = await ctx.services.runner.start(flowId, {
        dryRun: true,
        force: Boolean(body?.force),
        options: body?.options || {},
        params: body?.params || {},
        replayImages: images,
      });
      sendJson(ctx.res, 200, { ok: true, replay: true, ...started });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('GET', /^\/api\/runs\/([^/]+)\/error-frame$/, async (ctx, match) => {
    const runId = decodeURIComponent(match[1]);
    if (!runId || runId.includes('..') || runId.includes('/') || runId.includes('\\')) {
      sendError(ctx.res, 400, '非法 runId');
      return;
    }
    const fp = path.join(ctx.services.dataDir, 'runs', runId, 'error_frame.jpg');
    if (!fs.existsSync(fp)) {
      sendError(ctx.res, 404, '未找到该次运行的报错现场截帧');
      return;
    }
    ctx.res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
    fs.createReadStream(fp).pipe(ctx.res);
  });

  router.add('GET', /^\/api\/runs\/([^/]+)\/perf$/, async (ctx, match) => {
    const runId = decodeURIComponent(match[1]);
    const prof = ctx.services.runner.getRunPerfProfile?.(runId);
    if (!prof || !prof.ok) { sendError(ctx.res, 404, prof?.error || '运行记录不存在'); return; }
    sendJson(ctx.res, 200, prof);
  });

  router.add('GET', /^\/api\/runs\/([^/]+)$/, async (ctx, match) => {
    const runId = decodeURIComponent(match[1]);
    const run = ctx.services.runner.getRun(runId);
    if (!run) { sendError(ctx.res, 404, '运行记录不存在'); return; }
    sendJson(ctx.res, 200, run);
  });
}

module.exports = { registerRunRoutes };
