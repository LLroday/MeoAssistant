'use strict';

const { sendJson, sendError } = require('../http/util');

function registerBenchmarkRoutes(router) {
  router.add('GET', '/api/benchmarks', async (ctx) => {
    const store = ctx.services.benchmarkStore;
    if (!store) return sendError(ctx.res, 500, '基准对比服务未启用');
    const project = String(ctx.url.searchParams.get('project') || '').trim();
    const flow_id = String(ctx.url.searchParams.get('flow_id') || '').trim();
    sendJson(ctx.res, 200, { ok: true, benchmarks: store.list({ project, flow_id }) });
  });

  router.add('POST', '/api/benchmarks', async (ctx) => {
    const store = ctx.services.benchmarkStore;
    if (!store) return sendError(ctx.res, 500, '基准对比服务未启用');
    try {
      const body = await ctx.body();
      const saved = store.save(body || {});
      sendJson(ctx.res, 200, { ok: true, benchmark: saved });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', /^\/api\/benchmarks\/([^/]+)\/compare$/, async (ctx, match) => {
    const store = ctx.services.benchmarkStore;
    if (!store) return sendError(ctx.res, 500, '基准对比服务未启用');
    try {
      const id = decodeURIComponent(match[1]);
      const body = await ctx.body();
      const res = store.compare(id, body?.metrics || body || {}, body || {});
      sendJson(ctx.res, res.ok ? 200 : 400, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('DELETE', /^\/api\/benchmarks\/([^/]+)$/, async (ctx, match) => {
    const store = ctx.services.benchmarkStore;
    if (!store) return sendError(ctx.res, 500, '基准对比服务未启用');
    const id = decodeURIComponent(match[1]);
    const deleted = store.remove(id);
    if (!deleted) return sendError(ctx.res, 404, `基准记录不存在: ${id}`);
    sendJson(ctx.res, 200, { ok: true, deleted: true, id });
  });
}

module.exports = { registerBenchmarkRoutes };
