'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { sendJson, sendError } = require('../http/util');

const MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function registerUiGraphRoutes(router) {
  // List all UI routing graphs (optionally filtered by project or unbound=1)
  router.add('GET', '/api/ui-graphs', async (ctx) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    const project = String(ctx.url.searchParams.get('project') || '').trim();
    const unboundOnly = ctx.url.searchParams.get('unbound') === '1';
    const includeUnbound = ctx.url.searchParams.get('include_unbound') === '1';
    sendJson(ctx.res, 200, { ok: true, graphs: store.list({ project, unboundOnly, includeUnbound }) });
  });

  // Freely create a new UI routing graph (unbound or bound to 1..N projects)
  router.add('POST', '/api/ui-graphs', async (ctx) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const body = await ctx.body();
      const created = store.createGraph(body || {});
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project: created.project, graph_id: created.id, created: true });
      sendJson(ctx.res, 200, { ok: true, graph: created });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Recorder status & controls (P2 Interactive Follow-Hand & Manual Recorder)
  router.add('GET', '/api/ui-graphs/recorder/status', async (ctx) => {
    const rec = ctx.services.uiGraphRecorder;
    if (!rec) return sendJson(ctx.res, 200, { ok: true, status: { recording: false, available: false } });
    sendJson(ctx.res, 200, { ok: true, status: rec.status(), context: ctx.services.uiGraphRecorderContext || null });
  });

  router.add('POST', '/api/ui-graphs/recorder/context', async (ctx) => {
    const rctx = ctx.services.uiGraphRecorderContext;
    if (!rctx) return sendError(ctx.res, 500, '录图上下文未启用');
    const body = await ctx.body().catch(() => ({}));
    if (body.project !== undefined) rctx.project = String(body.project || 'global').trim() || 'global';
    if (body.graph_id !== undefined) rctx.graph_id = String(body.graph_id || 'default').trim() || 'default';
    if (body.window_title !== undefined) rctx.window_title = String(body.window_title || '').trim();
    if (body.mode === 'auto' || body.mode === 'manual') rctx.mode = body.mode;
    if (body.max_settle_ms !== undefined) rctx.max_settle_ms = Math.max(1500, Math.min(30000, Number(body.max_settle_ms) || 8000));
    if (body.merge_into_existing !== undefined) rctx.merge_into_existing = Boolean(body.merge_into_existing);
    sendJson(ctx.res, 200, { ok: true, context: { ...rctx } });
  });

  router.add('POST', '/api/ui-graphs/recorder/start', async (ctx) => {
    const rec = ctx.services.uiGraphRecorder;
    if (!rec) return sendError(ctx.res, 500, '跟手录图服务未启用');
    try {
      const body = await ctx.body();
      const rctx = ctx.services.uiGraphRecorderContext;
      if (rctx && body && typeof body === 'object') {
        if (body.project) rctx.project = String(body.project).trim();
        if (body.graph_id) rctx.graph_id = String(body.graph_id).trim();
        if (body.window_title !== undefined) rctx.window_title = String(body.window_title || '').trim();
        if (body.mode === 'auto' || body.mode === 'manual') rctx.mode = body.mode;
        if (body.max_settle_ms !== undefined) rctx.max_settle_ms = Math.max(1500, Math.min(30000, Number(body.max_settle_ms) || 8000));
      }
      const res = await rec.start(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/ui-graphs/recorder/stop', async (ctx) => {
    const rec = ctx.services.uiGraphRecorder;
    if (!rec) return sendError(ctx.res, 500, '跟手录图服务未启用');
    try {
      const body = await ctx.body();
      const res = await rec.stop(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/ui-graphs/recorder/capture', async (ctx) => {
    const rec = ctx.services.uiGraphRecorder;
    if (!rec) return sendError(ctx.res, 500, '跟手录图服务未启用');
    try {
      const body = await ctx.body().catch(() => ({}));
      const res = await rec.captureCurrent({
        linkPrevious: body.link_previous !== false,
        forceBlank: Boolean(body.force_blank),
        label: String(body.label || '').trim(),
      });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/ui-graphs/recorder/undo', async (ctx) => {
    const rec = ctx.services.uiGraphRecorder;
    if (!rec) return sendError(ctx.res, 500, '跟手录图服务未启用');
    const res = rec.undoLast();
    sendJson(ctx.res, 200, res);
  });

  // Get a project's UI graph (creates empty default graph when create=1)
  router.add('GET', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    const project = decodeURIComponent(match[1]);
    const graphId = decodeURIComponent(match[2]);
    const createIfMissing = ctx.url.searchParams.get('create') === '1';
    const graph = createIfMissing ? store.getOrCreate(project, graphId) : store.get(project, graphId);
    if (!graph) return sendError(ctx.res, 404, `界面路由图不存在: ${project}/${graphId}`);
    sendJson(ctx.res, 200, { ok: true, graph });
  });

  // Save full UI graph (canvas layout / anchors / key_bindings / screens / edges)
  router.add('PUT', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const clientId = String(body?.client_id || '');
      const saved = store.save(project, { ...(body || {}), id: graphId, project });
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId, client_id: clientId });
      sendJson(ctx.res, 200, { ok: true, graph: saved });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('DELETE', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    const project = decodeURIComponent(match[1]);
    const graphId = decodeURIComponent(match[2]);
    const ok = store.remove(project, graphId);
    if (!ok) return sendError(ctx.res, 404, `界面路由图不存在: ${project}/${graphId}`);
    ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId, deleted: true });
    sendJson(ctx.res, 200, { ok: true, deleted: true });
  });

  // Update graph metadata & bound_projects without touching screens/edges
  router.add('PATCH', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/meta$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const graph = store.updateGraphMeta(project, graphId, body || {});
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
      sendJson(ctx.res, 200, { ok: true, graph });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Update canvas node positions & layout_custom without clobbering concurrent screen/edge edits
  router.add('PATCH', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/layout$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const clientId = String(body?.client_id || '');
      const graph = store.updateLayout(project, graphId, {
        positions: body?.positions || {},
        layout_custom: body?.layout_custom !== undefined ? Boolean(body.layout_custom) : true,
      });
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId, layout_only: true, client_id: clientId });
      sendJson(ctx.res, 200, { ok: true, graph });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Duplicate graph + reference screenshots
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/duplicate$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body().catch(() => ({}));
      const graph = store.duplicateGraph(project, graphId, body || {});
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project: graph.project, graph_id: graph.id, created: true });
      sendJson(ctx.res, 200, { ok: true, graph });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Batch delete selected screens (and clean up incident edges & ref images)
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/screens\/batch-delete$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const res = store.deleteScreensBatch(project, graphId, body?.screen_ids || []);
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Batch update selected screens (layer / settle_sec)
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/screens\/batch-update$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const res = store.batchUpdateScreens(project, graphId, body?.screen_ids || [], body?.patch || {});
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Merge duplicate screen into target screen (migrating all edges & refs)
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/screens\/merge$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const res = store.mergeScreens(project, graphId, body?.source_id, body?.target_id);
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Upsert / delete single screen
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/screens$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const res = store.upsertScreen(project, graphId, body || {});
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
      sendJson(ctx.res, 200, { ok: true, ...res });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('DELETE', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/screens\/([^/]+)$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    const project = decodeURIComponent(match[1]);
    const graphId = decodeURIComponent(match[2]);
    const screenId = decodeURIComponent(match[3]);
    const res = store.deleteScreen(project, graphId, screenId);
    if (!res.deleted) return sendError(ctx.res, 404, `界面节点不存在: ${screenId}`);
    ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
    sendJson(ctx.res, 200, res);
  });

  // Capture or upload reference screenshot for a screen
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/screens\/([^/]+)\/refs$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    const runner = ctx.services.runner;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const screenId = decodeURIComponent(match[3]);
      const body = await ctx.body();
      let base64 = String(body?.base64 || '').trim();
      let width = Number(body?.width || 0);
      let height = Number(body?.height || 0);
      let format = String(body?.format || 'jpg');
      let cursorLocked = body?.cursor_locked;
      if (!base64 && body?.capture_window && runner) {
        const shot = await runner.captureScreenshot(body.window_title || '', true, body.hwnd ? { hwnd: Number(body.hwnd) } : null, {});
        if (!shot?.ok || !shot.image_base64) throw new Error(shot?.error || '窗口截屏失败');
        base64 = shot.image_base64;
        width = Number(shot.capture?.original_width || shot.capture?.width || 0);
        height = Number(shot.capture?.original_height || shot.capture?.height || 0);
        format = 'jpg';
        try {
          const cur = await runner.winhelper.call('cursor_state', { hwnd: Number(shot.window?.hwnd || 0) }, 3000);
          if (cur?.ok) cursorLocked = Boolean(cur.pointerLocked);
        } catch { /* ignore */ }
      }
      if (body?.prevent_eviction && store.get(project, graphId)?.screens?.[screenId]?.refs?.length >= 12) {
        throw new Error('该界面的参考图已满，请先确认原有的 12 张截图');
      }
      const added = store.addScreenRef(project, graphId, screenId, {
        base64,
        format,
        width,
        height,
        cursor_locked: cursorLocked,
        note: body?.note || '',
      });
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
      sendJson(ctx.res, 200, { ok: true, ...added });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('DELETE', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/screens\/([^/]+)\/refs\/([^/]+)$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    const project = decodeURIComponent(match[1]);
    const graphId = decodeURIComponent(match[2]);
    const screenId = decodeURIComponent(match[3]);
    const refId = decodeURIComponent(match[4]);
    const res = store.deleteScreenRef(project, graphId, screenId, refId);
    if (!res.deleted) return sendError(ctx.res, 404, `参考图不存在: ${refId}`);
    ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
    sendJson(ctx.res, 200, res);
  });

  // Serve saved screen reference image
  router.add('GET', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/refs\/([^/]+)$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    const project = decodeURIComponent(match[1]);
    const graphId = decodeURIComponent(match[2]);
    const file = decodeURIComponent(match[3]);
    const fp = store.getRefFilePath(project, graphId, file);
    if (!fp || !fs.existsSync(fp)) return sendError(ctx.res, 404, '参考图不存在');
    const ext = path.extname(fp).toLowerCase();
    ctx.res.writeHead(200, {
      'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
      'Cache-Control': 'private, max-age=60',
    });
    fs.createReadStream(fp).pipe(ctx.res);
  });

  // Upsert / delete edge
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/edges$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const res = store.upsertEdge(project, graphId, body || {});
      ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
      sendJson(ctx.res, 200, { ok: true, ...res });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('DELETE', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/edges\/([^/]+)$/, async (ctx, match) => {
    const store = ctx.services.uiGraphStore;
    if (!store) return sendError(ctx.res, 500, 'UI 路由图服务未启用');
    const project = decodeURIComponent(match[1]);
    const graphId = decodeURIComponent(match[2]);
    const edgeId = decodeURIComponent(match[3]);
    const res = store.deleteEdge(project, graphId, edgeId);
    if (!res.deleted) return sendError(ctx.res, 404, `边不存在: ${edgeId}`);
    ctx.services.broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId });
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/adapt$/, async (ctx, match) => {
    try {
      const result = await require('../ui-graph-adaptation').adaptUiGraph(ctx.services, {
        ...await ctx.body(), project: decodeURIComponent(match[1]), graph_id: decodeURIComponent(match[2]),
      });
      sendJson(ctx.res, 200, result);
    } catch (e) {
      sendError(ctx.res, e.status === 409 ? 409 : 400, e.message || String(e));
    }
  });

  // Validate graph structure + optional offline confusion-matrix check across reference images
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/validate$/, async (ctx, match) => {
    const runner = ctx.services.runner;
    if (!runner) return sendError(ctx.res, 500, '运行引擎未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const res = await runner.validateUiGraph({
        project,
        graphId,
        runOfflineEval: body?.run_offline_eval !== false,
      });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  // Live or dry-run route test
  router.add('POST', /^\/api\/ui-graphs\/([^/]+)\/([^/]+)\/test-route$/, async (ctx, match) => {
    const runner = ctx.services.runner;
    if (!runner) return sendError(ctx.res, 500, '运行引擎未启用');
    try {
      const project = decodeURIComponent(match[1]);
      const graphId = decodeURIComponent(match[2]);
      const body = await ctx.body();
      const res = await runner.testUiRoute({
        project,
        graphId,
        target: body?.target,
        windowTitle: body?.window_title || '',
        executionMode: body?.execution_mode || 'local',
        dryRun: body?.dry_run === undefined ? true : body.dry_run,
        startScreen: body?.start_screen || '',
        maxSteps: body?.max_steps || 12,
        keyMap: body?.key_map || null,
        includeContextual: Boolean(body?.include_contextual),
      });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });
}

module.exports = { registerUiGraphRoutes };
