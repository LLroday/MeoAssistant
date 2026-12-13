'use strict';

const { sendJson, sendError } = require('../http/util');

function registerSidecarRoutes(router) {
  router.add('GET', '/api/sidecars', async (ctx) => {
    const { sidecarStore } = ctx.services;
    const project = ctx.url.searchParams.get('project') || '';
    sendJson(ctx.res, 200, { sidecars: sidecarStore.list(project) });
  });

  router.add('POST', '/api/sidecars', async (ctx) => {
    const body = await ctx.body();
    const saved = ctx.services.sidecarStore.save(body);
    sendJson(ctx.res, 200, saved);
  });

  router.add('GET', /^\/api\/sidecars\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const item = ctx.services.sidecarStore.get(id);
    if (!item) { sendError(ctx.res, 404, '本地服务不存在'); return; }
    sendJson(ctx.res, 200, item);
  });

  router.add('PUT', /^\/api\/sidecars\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const saved = ctx.services.sidecarStore.save({ ...(body || {}), id });
    sendJson(ctx.res, 200, saved);
  });

  router.add('DELETE', /^\/api\/sidecars\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const ok = await ctx.services.sidecarStore.remove(id);
    if (!ok) { sendError(ctx.res, 404, '本地服务不存在'); return; }
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('POST', /^\/api\/sidecars\/([^/]+)\/(start|stop|restart|ensure|health)$/, async (ctx, match) => {
    const { sidecarStore } = ctx.services;
    const id = decodeURIComponent(match[1]);
    const action = match[2];
    const body = await ctx.body().catch(() => ({}));
    if (action === 'health') {
      sendJson(ctx.res, 200, await sidecarStore.checkHealth(id, body?.overrides || null));
      return;
    }
    if (action === 'start') {
      sendJson(ctx.res, 200, await sidecarStore.start(id, body?.overrides || null));
      return;
    }
    if (action === 'ensure') {
      sendJson(ctx.res, 200, await sidecarStore.ensure(id, body?.overrides || null));
      return;
    }
    if (action === 'stop') {
      sendJson(ctx.res, 200, await sidecarStore.stop(id));
      return;
    }
    if (action === 'restart') {
      sendJson(ctx.res, 200, await sidecarStore.restart(id));
    }
  });

  router.add('GET', /^\/api\/sidecars\/([^/]+)\/logs$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const limit = Number(ctx.url.searchParams.get('limit') || 100);
    sendJson(ctx.res, 200, { id, logs: ctx.services.sidecarStore.logs(id, limit) });
  });
}

module.exports = { registerSidecarRoutes };
