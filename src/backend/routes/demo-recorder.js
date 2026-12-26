'use strict';

const { sendJson, sendError } = require('../http/util');
const { buildDemoDraft } = require('../demo-draft');

function registerDemoRecorderRoutes(router) {
  router.add('GET', '/api/demos/context', async (ctx) => {
    sendJson(ctx.res, 200, { ok: true, context: ctx.services.demoContext || {} });
  });

  router.add('POST', '/api/demos/context', async (ctx) => {
    const body = await ctx.body();
    const dc = ctx.services.demoContext;
    if (dc && body && typeof body === 'object') {
      if (body.window_title !== undefined) dc.window_title = String(body.window_title || '').trim();
      if (body.project !== undefined) dc.project = String(body.project || 'global').trim() || 'global';
      if (body.fps !== undefined) dc.fps = Math.max(4, Math.min(30, Number(body.fps) || 12));
      if (body.max_duration_sec !== undefined) dc.max_duration_sec = Math.max(5, Math.min(300, Number(body.max_duration_sec) || 90));
      if (body.record_audio !== undefined) dc.record_audio = Boolean(body.record_audio);
    }
    sendJson(ctx.res, 200, { ok: true, context: dc || {} });
  });

  router.add('GET', '/api/demos/status', async (ctx) => {
    const rec = ctx.services.demoRecorder;
    if (!rec) return sendError(ctx.res, 500, '示教录帧服务未启用');
    sendJson(ctx.res, 200, { ok: true, status: rec.status() });
  });

  router.add('GET', '/api/demos', async (ctx) => {
    const rec = ctx.services.demoRecorder;
    if (!rec) return sendError(ctx.res, 500, '示教录帧服务未启用');
    const project = String(ctx.url.searchParams.get('project') || '').trim();
    sendJson(ctx.res, 200, { ok: true, demos: rec.listDemos({ project }) });
  });

  router.add('POST', '/api/demos/start', async (ctx) => {
    const rec = ctx.services.demoRecorder;
    if (!rec) return sendError(ctx.res, 500, '示教录帧服务未启用');
    try {
      const body = await ctx.body();
      const res = await rec.start(body || {});
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/demos/stop', async (ctx) => {
    const rec = ctx.services.demoRecorder;
    if (!rec) return sendError(ctx.res, 500, '示教录帧服务未启用');
    try {
      const res = await rec.stop();
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('GET', /^\/api\/demos\/([^/]+)$/, async (ctx, match) => {
    const rec = ctx.services.demoRecorder;
    if (!rec) return sendError(ctx.res, 500, '示教录帧服务未启用');
    const id = decodeURIComponent(match[1]);
    const includeEventFrames = ctx.url.searchParams.get('include_event_frames') === 'true';
    const index = ctx.url.searchParams.get('event_idx');
    const frame = ctx.url.searchParams.get('frame_idx');
    const demo = rec.getDemo(id, { includeEventFrames, ...(index !== null && { event_indices: [Number(index)], max_frames: 3 }),
      ...(frame !== null && { frame_indices: [Number(frame)] }) });
    if (!demo) return sendError(ctx.res, 404, `示教片段不存在: ${id}`);
    sendJson(ctx.res, 200, { ok: true, demo });
  });

  router.add('POST', /^\/api\/demos\/([^/]+)\/draft$/, async (ctx, match) => {
    try {
      const result = await buildDemoDraft(ctx.services, { ...await ctx.body(), demo_id: decodeURIComponent(match[1]) });
      sendJson(ctx.res, result.ok ? 200 : 400, result);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', /^\/api\/demos\/([^/]+)\/evaluate$/, async (ctx, match) => {
    const rec = ctx.services.demoRecorder;
    if (!rec) return sendError(ctx.res, 500, '示教录帧服务未启用');
    try {
      const id = decodeURIComponent(match[1]);
      const body = await ctx.body();
      const res = await rec.evaluateSensors(id, body || {});
      sendJson(ctx.res, res.ok ? 200 : 400, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', /^\/api\/demos\/([^/]+)\/analyze$/, async (ctx, match) => {
    const rec = ctx.services.demoRecorder;
    if (!rec) return sendError(ctx.res, 500, '示教录帧服务未启用');
    try {
      const id = decodeURIComponent(match[1]);
      const body = await ctx.body();
      const res = await rec.analyzeDemoTriggers(id, body || {});
      sendJson(ctx.res, res.ok ? 200 : 400, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('DELETE', /^\/api\/demos\/([^/]+)$/, async (ctx, match) => {
    const rec = ctx.services.demoRecorder;
    if (!rec) return sendError(ctx.res, 500, '示教录帧服务未启用');
    try {
      const id = decodeURIComponent(match[1]);
      const deleted = rec.deleteDemo(id);
      if (!deleted) return sendError(ctx.res, 404, `示教片段不存在: ${id}`);
      sendJson(ctx.res, 200, { ok: true, deleted: true, id });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });
}

module.exports = { registerDemoRecorderRoutes };
