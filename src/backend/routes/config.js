'use strict';

const { sendJson } = require('../http/util');

function registerConfigRoutes(router) {
  router.add('GET', '/api/config', async (ctx) => {
    sendJson(ctx.res, 200, ctx.services.configStore.publicConfig());
  });

  router.add('PUT', '/api/config', async (ctx) => {
    const body = await ctx.body();
    const saved = ctx.services.configStore.saveConfig(body);
    try { await ctx.services.runner?.syncHotkeys?.(); } catch { /* ignore */ }
    try { ctx.services.broadcast?.({ type: 'config_updated', config: saved }); } catch { /* ignore */ }
    sendJson(ctx.res, 200, { ok: true, config: saved });
  });
}

module.exports = { registerConfigRoutes };
