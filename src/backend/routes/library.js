'use strict';

const { withFlowLock } = require('../locks');
const { sendJson, sendError } = require('../http/util');

function registerLibraryRoutes(router) {
  router.add('GET', '/api/library', async (ctx) => {
    const { projectStore, storage, runner } = ctx.services;
    const [projects, flows] = await Promise.all([
      Promise.resolve(projectStore.list()),
      storage.listFlows(),
    ]);
    const counts = new Map();
    for (const f of flows) {
      const pid = f.project || 'global';
      counts.set(pid, (counts.get(pid) || 0) + 1);
    }
    const enriched = projects.map((p) => ({
      ...p,
      flow_count: counts.get(p.id) || 0,
    }));
    sendJson(ctx.res, 200, {
      projects: enriched,
      flows,
      active_run: runner.activeSummary(),
    });
  });

  router.add('GET', '/api/projects', async (ctx) => {
    const { projectStore, storage } = ctx.services;
    const projects = projectStore.list();
    const flows = await storage.listFlows();
    const counts = new Map();
    for (const f of flows) counts.set(f.project || 'global', (counts.get(f.project || 'global') || 0) + 1);
    sendJson(ctx.res, 200, {
      projects: projects.map((p) => ({ ...p, flow_count: counts.get(p.id) || 0 })),
    });
  });

  router.add('POST', '/api/projects', async (ctx) => {
    const { projectStore, broadcast } = ctx.services;
    const body = await ctx.body();
    const project = projectStore.create(body || {});
    broadcast({ type: 'library_updated', source: 'ui' });
    sendJson(ctx.res, 200, { ok: true, project });
  });

  router.add('PUT', /^\/api\/projects\/([^/]+)$/, async (ctx, match) => {
    const { projectStore, broadcast } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const updated = projectStore.update(id, body || {});
    if (!updated) { sendError(ctx.res, 404, '项目不存在'); return; }
    broadcast({ type: 'library_updated', source: 'ui' });
    sendJson(ctx.res, 200, { ok: true, project: updated });
  });

  router.add('DELETE', /^\/api\/projects\/([^/]+)$/, async (ctx, match) => {
    const { projectStore, storage, broadcast } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const moveTo = String(ctx.url.searchParams.get('move_to') || 'global').trim() || 'global';
    if (moveTo === id) { sendError(ctx.res, 400, '目标项目不能与待删除项目相同'); return; }
    if (!projectStore.get(moveTo)) { sendError(ctx.res, 404, `目标项目不存在: ${moveTo}`); return; }
    const deleted = projectStore.delete(id);
    if (!deleted) { sendError(ctx.res, 404, '项目不存在'); return; }
    const moved = await storage.reassignProject(id, moveTo);
    broadcast({ type: 'library_updated', source: 'ui' });
    sendJson(ctx.res, 200, { ok: true, moved_flows: moved });
  });

  router.add('GET', /^\/api\/projects\/([^/]+)\/knowledge$/, async (ctx, match) => {
    const { projectStore } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const category = ctx.url.searchParams.get('category') || '';
    const knowledge = projectStore.listKnowledge(id, { category });
    if (knowledge === null) { sendError(ctx.res, 404, '项目不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, project_id: id, knowledge });
  });

  router.add('POST', /^\/api\/projects\/([^/]+)\/knowledge$/, async (ctx, match) => {
    const { projectStore, broadcast } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    try {
      const res = projectStore.upsertKnowledge(id, body || {});
      if (!res) { sendError(ctx.res, 404, '项目不存在'); return; }
      broadcast({ type: 'library_updated', source: 'ui' });
      sendJson(ctx.res, 200, { ok: true, project_id: id, item: res.item, knowledge: res.knowledge });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('DELETE', /^\/api\/projects\/([^/]+)\/knowledge\/([^/]+)$/, async (ctx, match) => {
    const { projectStore, broadcast } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const itemId = decodeURIComponent(match[2]);
    const res = projectStore.deleteKnowledge(id, itemId);
    if (!res) { sendError(ctx.res, 404, '项目不存在'); return; }
    if (res.deleted) broadcast({ type: 'library_updated', source: 'ui' });
    sendJson(ctx.res, 200, { ok: true, deleted: res.deleted, knowledge: res.knowledge });
  });

  router.add('PUT', /^\/api\/flows\/([^/]+)\/meta$/, async (ctx, match) => {
    const { storage, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const saved = await withFlowLock(flowId, () => storage.moveFlow(flowId, body || {}));
    if (!saved) { sendError(ctx.res, 404, '任务流不存在'); return; }
    broadcast({ type: 'flow_updated', flow_id: saved.id, source: 'ui' });
    broadcast({ type: 'library_updated', source: 'ui' });
    sendJson(ctx.res, 200, { ok: true, flow: saved });
  });

  router.add('GET', /^\/api\/flows\/([^/]+)\/history$/, async (ctx, match) => {
    const { storage } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const flow = await storage.loadFlow(flowId);
    if (!flow) { sendError(ctx.res, 404, '任务流不存在'); return; }
    const history = await storage.listHistory(flowId);
    sendJson(ctx.res, 200, { ok: true, flow_id: flowId, history });
  });

  router.add('POST', /^\/api\/flows\/([^/]+)\/history\/([^/]+)\/restore$/, async (ctx, match) => {
    const { storage, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const ts = decodeURIComponent(match[2]);
    const restored = await withFlowLock(flowId, () => storage.restoreHistory(flowId, ts));
    if (!restored) { sendError(ctx.res, 404, '历史版本不存在'); return; }
    broadcast({ type: 'flow_updated', flow_id: restored.id, source: 'restore' });
    broadcast({ type: 'library_updated', source: 'restore' });
    sendJson(ctx.res, 200, {
      ok: true,
      flow: restored,
      validation: await storage.validateFlow(restored),
    });
  });
}

module.exports = { registerLibraryRoutes };
