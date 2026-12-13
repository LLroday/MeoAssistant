'use strict';

const { sendJson, sendError } = require('../http/util');
const { validateUserCode } = require('../../engine/sandbox');

function registerCustomNodeRoutes(router) {
  router.add('GET', '/api/custom-nodes', async (ctx) => {
    sendJson(ctx.res, 200, { custom_nodes: ctx.services.customNodeStore.list() });
  });

  router.add('POST', '/api/custom-nodes', async (ctx) => {
    const { customNodeStore, broadcast } = ctx.services;
    const body = await ctx.body();
    const saved = customNodeStore.save(body || {});
    broadcast({ type: 'node_types_updated', node_type: saved.type });
    sendJson(ctx.res, 200, { ok: true, node: saved });
  });

  router.add('PUT', /^\/api\/custom-nodes\/([^/]+)$/, async (ctx, match) => {
    const { customNodeStore, broadcast } = ctx.services;
    const typeId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const saved = customNodeStore.save({ ...(body || {}), type: typeId });
    broadcast({ type: 'node_types_updated', node_type: saved.type });
    sendJson(ctx.res, 200, { ok: true, node: saved });
  });

  router.add('DELETE', /^\/api\/custom-nodes\/([^/]+)$/, async (ctx, match) => {
    const { customNodeStore, broadcast } = ctx.services;
    const typeId = decodeURIComponent(match[1]);
    const ok = customNodeStore.delete(typeId);
    if (!ok) { sendError(ctx.res, 404, '自定义节点不存在'); return; }
    broadcast({ type: 'node_types_updated', node_type: typeId });
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('POST', '/api/code/validate', async (ctx) => {
    const body = await ctx.body();
    const mode = body.mode === 'dsl' ? 'dsl' : 'async';
    const res = validateUserCode(body.code || '', mode);
    sendJson(ctx.res, 200, res);
  });
}

module.exports = { registerCustomNodeRoutes };
