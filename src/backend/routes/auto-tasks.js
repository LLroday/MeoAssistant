'use strict';

const { sendJson, sendError } = require('../http/util');
const { parseTaskRunOptions } = require('../../shared/auto-task-contract');

function registerAutoTaskRoutes(router) {
  router.add('POST', '/api/auto-tasks/table', async (ctx) => {
    const manager = ctx.services.autoTaskManager;
    try {
      const body = await ctx.body();
      const result = await manager.tableBatch(body);
      sendJson(ctx.res, 200, { ok: true, ...result, ...(body.action === 'create' ? manager.getSnapshot() : {}) });
    } catch (e) {
      sendError(ctx.res, e.status || 400, e.message || String(e));
    }
  });

  router.add('GET', '/api/auto-tasks/schedule-preview', async (ctx) => {
    sendJson(ctx.res, 200, await ctx.services.autoTaskManager.schedulePreview());
  });

  router.add('GET', '/api/auto-tasks', async (ctx) => {
    const { autoTaskManager } = ctx.services;
    sendJson(ctx.res, 200, autoTaskManager.getSnapshot());
  });

  router.add('POST', '/api/auto-tasks', async (ctx) => {
    const { autoTaskManager } = ctx.services;
    const body = await ctx.body();
    const task = autoTaskManager.create(body || {});
    sendJson(ctx.res, 201, { ok: true, task, ...autoTaskManager.getSnapshot() });
  });

  router.add('POST', '/api/auto-tasks/import', async (ctx) => {
    const { autoTaskManager } = ctx.services;
    const body = await ctx.body();
    const task = autoTaskManager.importTask(body || {});
    sendJson(ctx.res, 201, { ok: true, task, ...autoTaskManager.getSnapshot() });
  });

  router.add('POST', '/api/auto-tasks/cancel-shutdown', async (ctx) => {
    const { autoTaskManager } = ctx.services;
    const result = await autoTaskManager.cancelSystemShutdown();
    sendJson(ctx.res, result.ok ? 200 : 502, { ...result, ...autoTaskManager.getSnapshot() });
  });

  router.add('POST', '/api/auto-tasks/stop-all', async (ctx) => {
    const { autoTaskManager } = ctx.services;
    const count = await autoTaskManager.stopAll();
    sendJson(ctx.res, 200, { ok: true, stopped: count, ...autoTaskManager.getSnapshot() });
  });

  router.add('GET', /^\/api\/auto-tasks\/([^/]+)\/export$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const doc = autoTaskManager.exportTask(id);
    sendJson(ctx.res, 200, doc);
  });

  router.add('POST', /^\/api\/auto-tasks\/([^/]+)\/duplicate$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body().catch(() => ({}));
    const task = autoTaskManager.duplicate(id, body?.name || '');
    sendJson(ctx.res, 201, { ok: true, task, ...autoTaskManager.getSnapshot() });
  });

  router.add('POST', /^\/api\/auto-tasks\/([^/]+)\/run$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const task = autoTaskManager.get(id);
    if (!task) { sendError(ctx.res, 404, '自动任务不存在'); return; }
    try {
      const body = await ctx.body();
      if (Object.hasOwn(body || {}, 'task_id') && body.task_id !== id) throw new Error('自动任务 ID 不匹配');
      const result = await autoTaskManager.launch(id, { ...parseTaskRunOptions(body), source: 'manual' });
      if (result.plan_only) return sendJson(ctx.res, 200, { ok: true, ...result });
      sendJson(ctx.res, 200, { ok: true, ...result, ...autoTaskManager.getSnapshot() });
    } catch (e) {
      sendError(ctx.res, e.status || 400, e.message || String(e));
    }
  });

  router.add('POST', /^\/api\/auto-tasks\/([^/]+)\/reset-checkpoint$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const task = autoTaskManager.resetCheckpoint(id);
    if (!task) { sendError(ctx.res, 404, '自动任务不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, task, ...autoTaskManager.getSnapshot() });
  });

  router.add('POST', /^\/api\/auto-tasks\/([^/]+)\/profile$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    try {
      const body = await ctx.body();
      const task = autoTaskManager.setActiveProfile(id, body?.profile_id ?? body?.profile ?? '');
      if (!task) { sendError(ctx.res, 404, '自动任务不存在'); return; }
      sendJson(ctx.res, 200, { ok: true, task, ...autoTaskManager.getSnapshot() });
    } catch (e) {
      sendError(ctx.res, e.status || 400, e.message || String(e));
    }
  });

  router.add('POST', /^\/api\/auto-tasks\/([^/]+)\/stop$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const ok = await autoTaskManager.stop(id);
    sendJson(ctx.res, 200, { ok, ...autoTaskManager.getSnapshot() });
  });

  router.add('GET', /^\/api\/auto-tasks\/([^/]+)$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const task = autoTaskManager.get(id);
    if (!task) { sendError(ctx.res, 404, '自动任务不存在'); return; }
    sendJson(ctx.res, 200, { task });
  });

  router.add('PUT', /^\/api\/auto-tasks\/([^/]+)$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const task = autoTaskManager.update(id, body || {});
    sendJson(ctx.res, 200, { ok: true, task, ...autoTaskManager.getSnapshot() });
  });

  router.add('DELETE', /^\/api\/auto-tasks\/([^/]+)$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const ok = autoTaskManager.remove(id);
    if (!ok) { sendError(ctx.res, 404, '自动任务不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, ...autoTaskManager.getSnapshot() });
  });
}

module.exports = { registerAutoTaskRoutes };
