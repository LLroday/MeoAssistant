'use strict';

const { sendJson, sendError } = require('../http/util');

function registerScheduleRoutes(router) {
  router.add('GET', '/api/schedules', async (ctx) => {
    const { scheduler } = ctx.services;
    sendJson(ctx.res, 200, { ok: true, schedules: scheduler ? scheduler.list() : [], storage_error: scheduler?.storageError || null });
  });

  router.add('POST', '/api/schedules', async (ctx) => {
    const { scheduler } = ctx.services;
    if (!scheduler) { sendError(ctx.res, 500, '定时调度服务未就绪'); return; }
    const body = await ctx.body();
    let created;
    try { created = await scheduler.schedule(body || {}); }
    catch (e) {
      if (scheduler.storageError) throw e;
      sendError(ctx.res, 400, e.message);
      return;
    }
    sendJson(ctx.res, 200, { ok: true, schedule: created, schedules: scheduler.list() });
  });

  router.add('POST', /^\/api\/schedules\/([^/]+)\/run-now$/, async (ctx, match) => {
    const { scheduler } = ctx.services;
    if (!scheduler) { sendError(ctx.res, 500, '定时调度服务未就绪'); return; }
    const id = decodeURIComponent(match[1]);
    const res = await scheduler.runNow(id);
    if (!res.ok) { sendError(ctx.res, 400, res.error || '触发定时任务失败'); return; }
    sendJson(ctx.res, 200, { ...res, schedules: scheduler.list() });
  });

  router.add('DELETE', '/api/schedules', async (ctx) => {
    const { scheduler } = ctx.services;
    if (!scheduler) { sendError(ctx.res, 500, '定时调度服务未就绪'); return; }
    const flowId = ctx.url.searchParams.get('flow_id') || '';
    const count = scheduler.cancelByFlow(flowId);
    sendJson(ctx.res, 200, { ok: true, cancelled: count, schedules: scheduler.list() });
  });

  router.add('DELETE', /^\/api\/schedules\/([^/]+)$/, async (ctx, match) => {
    const { scheduler } = ctx.services;
    if (!scheduler) { sendError(ctx.res, 500, '定时调度服务未就绪'); return; }
    const id = decodeURIComponent(match[1]);
    const ok = scheduler.cancel(id);
    sendJson(ctx.res, 200, { ok, schedules: scheduler.list() });
  });
}

module.exports = { registerScheduleRoutes };
