'use strict';

const { sendJson, sendError } = require('../http/util');

function registerAutoTaskRoutes(router) {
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
    sendJson(ctx.res, 200, { ...result, ...autoTaskManager.getSnapshot() });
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
    const { autoTaskManager, childSession } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body().catch(() => ({}));
    const task = autoTaskManager.get(id);
    if (!task) { sendError(ctx.res, 404, '自动任务不存在'); return; }
    const reqMode = String(body?.execution_mode || body?.executionMode || '').trim();
    const validReqMode = ['local', 'child_session', 'follow_flow'].includes(reqMode) ? reqMode : '';
    const usesChild = validReqMode === 'child_session'
      || (!validReqMode && (task.uses_child_session || task.effective_execution_mode === 'child_session' || task.effective_execution_mode === 'mixed'));
    if (usesChild && !body?.dry_run && childSession) {
      const p = await childSession.ping().catch(() => ({ connected: false }));
      if (!p?.connected) {
        const csCfg = childSession.getConfig?.() || {};
        if (csCfg.autoConnectOnRun === false) {
          sendError(ctx.res, 400, 'Windows 子会话代理未连接且已关闭自动连接，请先前往「子会话」页面连接或开启自动连接');
          return;
        }
      }
    }
    let promise;
    try {
      promise = autoTaskManager.runNow(id, {
        source: 'manual',
        dryRun: Boolean(body?.dry_run),
        executionMode: validReqMode,
        ignoreCheckpoint: Boolean(body?.ignore_checkpoint || body?.ignoreCheckpoint),
      });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
      return;
    }
    const effMode = validReqMode || task.effective_execution_mode || task.execution_mode || 'local';
    if (body?.wait) {
      const record = await promise;
      sendJson(ctx.res, 200, { ok: true, record, ...autoTaskManager.getSnapshot() });
      return;
    }
    promise.catch(() => {});
    sendJson(ctx.res, 200, { ok: true, started: true, execution_mode: effMode, ...autoTaskManager.getSnapshot() });
  });

  router.add('POST', /^\/api\/auto-tasks\/([^/]+)\/reset-checkpoint$/, async (ctx, match) => {
    const { autoTaskManager } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const task = autoTaskManager.resetCheckpoint(id);
    if (!task) { sendError(ctx.res, 404, '自动任务不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, task, ...autoTaskManager.getSnapshot() });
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
