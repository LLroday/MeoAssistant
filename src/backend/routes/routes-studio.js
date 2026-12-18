'use strict';

const { sendJson, sendError } = require('../http/util');

function registerRouteStudioRoutes(router) {
  router.add('GET', '/api/routes', async (ctx) => {
    try {
      const project = ctx.url.searchParams.get('project') || '';
      const flowId = ctx.url.searchParams.get('flowId') || '';
      const res = ctx.services.routeRecorder.listRoutes({ project, flowId });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 500, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/create', async (ctx) => {
    try {
      const body = await ctx.body();
      const res = ctx.services.routeRecorder.createRoute(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/delete', async (ctx) => {
    try {
      const body = await ctx.body();
      const relPath = String(body?.path || '').trim();
      if (!relPath) { sendError(ctx.res, 400, '缺少路线路径 path'); return; }
      const res = ctx.services.routeRecorder.deleteRoute(relPath);
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/maps/upload', async (ctx) => {
    try {
      const body = await ctx.body(60 * 1024 * 1024);
      const res = await ctx.services.routeRecorder.uploadMap(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/maps/meta', async (ctx) => {
    try {
      const body = await ctx.body();
      const id = String(body?.id || '').trim();
      if (!id) { sendError(ctx.res, 400, '缺少地图 id'); return; }
      const res = ctx.services.routeRecorder.updateMapMeta(id, body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/maps/delete', async (ctx) => {
    try {
      const body = await ctx.body();
      const id = String(body?.id || '').trim();
      if (!id) { sendError(ctx.res, 400, '缺少地图 id'); return; }
      const res = ctx.services.routeRecorder.deleteMap(id);
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('GET', '/api/routes/load', async (ctx) => {
    try {
      const relPath = ctx.url.searchParams.get('path') || '';
      if (!relPath) {
        sendError(ctx.res, 400, '缺少路线路径参数 path');
        return;
      }
      const res = ctx.services.routeRecorder.loadRoute(relPath);
      sendJson(ctx.res, 200, res);
    } catch (e) {
      const msg = e.message || String(e);
      sendError(ctx.res, msg.includes('不存在') ? 404 : 400, msg);
    }
  });

  router.add('POST', '/api/routes/save', async (ctx) => {
    try {
      const body = await ctx.body(20 * 1024 * 1024);
      const relPath = String(body?.path || '').trim();
      if (!relPath) {
        sendError(ctx.res, 400, '缺少保存路径 path');
        return;
      }
      const res = ctx.services.routeRecorder.saveRoute(relPath, body?.route || {}, {
        smooth: Boolean(body?.smooth),
        smoothOpts: body?.smoothOpts || null,
      });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/smooth', async (ctx) => {
    try {
      const body = await ctx.body();
      const relPath = String(body?.path || '').trim();
      if (!relPath) {
        sendError(ctx.res, 400, '缺少源路线路径 path');
        return;
      }
      const res = ctx.services.routeRecorder.smoothRouteFile(relPath, body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      const msg = e.message || String(e);
      sendError(ctx.res, msg.includes('不存在') ? 404 : 400, msg);
    }
  });

  router.add('GET', '/api/routes/record/status', async (ctx) => {
    const status = ctx.services.routeRecorder.getStatus();
    const activeRoute = ctx.services.routeRecorder.getActiveRoute();
    sendJson(ctx.res, 200, { ok: true, status, route: activeRoute });
  });

  router.add('POST', '/api/routes/record/probe', async (ctx) => {
    try {
      const body = await ctx.body();
      const res = await ctx.services.routeRecorder.probeLocation(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/record/pitch-lock', async (ctx) => {
    try {
      const body = await ctx.body();
      const res = await ctx.services.routeRecorder.setPitchLock(Boolean(body?.enabled));
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/record/start', async (ctx) => {
    try {
      const body = await ctx.body();
      const res = await ctx.services.routeRecorder.startRecording(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/record/pause', async (ctx) => {
    try {
      const res = await ctx.services.routeRecorder.pauseRecording();
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/record/resume', async (ctx) => {
    try {
      const res = await ctx.services.routeRecorder.resumeRecording();
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/record/mark', async (ctx) => {
    try {
      const body = await ctx.body();
      const res = await ctx.services.routeRecorder.markWaypoint(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/record/new-stroke', async (ctx) => {
    try {
      const body = await ctx.body();
      const res = await ctx.services.routeRecorder.newStroke(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('GET', '/api/routes/hotspots', async (ctx) => {
    try {
      const project = ctx.url.searchParams.get('project') || '';
      const flowId = ctx.url.searchParams.get('flowId') || '';
      const res = ctx.services.routeRecorder.getStuckHotspots({ project, flowId });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 500, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/optimize', async (ctx) => {
    try {
      const body = await ctx.body(20 * 1024 * 1024);
      const res = ctx.services.routeRecorder.optimizeRoute(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/routes/record/stop', async (ctx) => {
    try {
      const body = await ctx.body();
      const res = await ctx.services.routeRecorder.stopRecording(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });
}

module.exports = { registerRouteStudioRoutes };
