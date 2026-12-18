'use strict';

const { sendJson, sendError } = require('../http/util');

function registerReviewRoutes(router) {
  router.add('GET', '/api/reviews', async (ctx) => {
    const { supervisor } = ctx.services;
    const flowId = ctx.url.searchParams.get('flow_id') || '';
    const runId = ctx.url.searchParams.get('run_id') || '';
    const project = ctx.url.searchParams.get('project') || '';
    const status = ctx.url.searchParams.get('status') || '';
    sendJson(ctx.res, 200, { reviews: supervisor.listReviews({ flow_id: flowId, run_id: runId, project, status }) });
  });

  router.add('POST', '/api/reviews/cleanup', async (ctx) => {
    const body = await ctx.body().catch(() => ({}));
    const res = ctx.services.supervisor.cleanupReviews({ keepActive: body?.keep_active !== false });
    sendJson(ctx.res, 200, res);
  });

  router.add('GET', /^\/api\/reviews\/([^/]+)\/diff$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const res = await ctx.services.supervisor.previewProposalDiff(id);
    if (!res.ok) { sendError(ctx.res, 404, res.error || '审查记录不存在'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/reviews\/([^/]+)\/cancel$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body().catch(() => ({}));
    const res = ctx.services.supervisor.cancelReview(id, body?.reason || '');
    if (!res.ok) { sendError(ctx.res, 404, res.error || '审查记录不存在'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('DELETE', /^\/api\/reviews\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const res = ctx.services.supervisor.deleteReview(id);
    if (!res.ok) { sendError(ctx.res, 404, res.error || '审查记录不存在'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('GET', /^\/api\/reviews\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const rev = ctx.services.supervisor.getReview(id);
    if (!rev) { sendError(ctx.res, 404, '审查记录不存在'); return; }
    sendJson(ctx.res, 200, { review: rev });
  });

  router.add('POST', '/api/reviews', async (ctx) => {
    const body = await ctx.body();
    const rev = await ctx.services.supervisor.review({
      flow_id: body.flow_id || '',
      run_id: body.run_id || '',
      reason: body.reason || '手动请求审查',
      note: body.note || '',
      source: 'manual',
      dispatch: body.dispatch,
      delivery: body.delivery || '',
      agent_id: body.agent_id || '',
      hwnd: body.hwnd || 0,
      auto_submit: body.auto_submit,
    });
    sendJson(ctx.res, 200, { ok: rev.status !== 'error', review: rev });
  });

  router.add('POST', /^\/api\/reviews\/([^/]+)\/submit$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const res = await ctx.services.supervisor.submitReviewResult(id, body || {});
    if (!res.ok) { sendError(ctx.res, 404, res.error || '审查记录不存在'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/reviews\/([^/]+)\/apply$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const res = await ctx.services.supervisor.applyReview(id);
    if (!res.ok) { sendError(ctx.res, 400, res.error || '应用建议失败'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/reviews\/([^/]+)\/reject$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const res = ctx.services.supervisor.rejectReview(id);
    if (!res.ok) { sendError(ctx.res, 404, res.error || '审查记录不存在'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/reviews\/([^/]+)\/takeover$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body().catch(() => ({}));
    const res = await ctx.services.supervisor.takeoverInBuiltinAgent(id, body || {});
    if (!res.ok) { sendError(ctx.res, 400, res.error || '内置 Agent 接管失败'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('GET', '/api/supervisor/config', async (ctx) => {
    sendJson(ctx.res, 200, { supervisor: ctx.services.configStore.getSupervisorConfig() });
  });

  router.add('PUT', '/api/supervisor/config', async (ctx) => {
    const body = await ctx.body();
    const saved = ctx.services.configStore.saveConfig({ supervisor: body.supervisor || body });
    sendJson(ctx.res, 200, { ok: true, supervisor: saved.supervisor });
  });

  // ── Live Debug Sessions (Autonomous Observe -> Fix -> Re-run Loops) ──
  router.add('GET', '/api/live-debug/sessions', async (ctx) => {
    const { liveDebug } = ctx.services;
    const flowId = ctx.url.searchParams.get('flow_id') || '';
    const status = ctx.url.searchParams.get('status') || '';
    const limit = Number(ctx.url.searchParams.get('limit')) || 30;
    sendJson(ctx.res, 200, { ok: true, sessions: liveDebug ? liveDebug.listSessions({ flow_id: flowId, status, limit }) : [] });
  });

  router.add('POST', '/api/live-debug/sessions/cleanup', async (ctx) => {
    const body = await ctx.body().catch(() => ({}));
    const res = ctx.services.liveDebug.cleanupSessions({ keepActive: body?.keep_active !== false });
    sendJson(ctx.res, 200, res);
  });

  router.add('GET', /^\/api\/live-debug\/sessions\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const s = ctx.services.liveDebug?.getSession(id);
    if (!s) { sendError(ctx.res, 404, '实机调试会话不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, session: s });
  });

  router.add('POST', '/api/live-debug/sessions', async (ctx) => {
    const body = await ctx.body();
    const res = await ctx.services.liveDebug.startSession({
      flow_id: body.flow_id || '',
      goal: body.goal || '',
      review_mode: body.review_mode || 'full',
      spec_override: body.spec_override || null,
      execution_mode: body.execution_mode || '',
      executor: body.executor || '',
      max_rounds: body.max_rounds,
      stall_seconds: body.stall_seconds,
      options: body.options || {},
      params: body.params || {},
      auto_dispatch: body.auto_dispatch !== false,
      delivery: body.delivery || '',
      agent_id: body.agent_id || '',
      hwnd: body.hwnd || 0,
      auto_submit: body.auto_submit,
    });
    if (!res.ok) { sendError(ctx.res, 400, res.error || '启动实机调试会话失败'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/live-debug\/sessions\/([^/]+)\/takeover$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body().catch(() => ({}));
    const res = await ctx.services.liveDebug.takeoverInBuiltinAgent(id, body || {});
    if (!res.ok) { sendError(ctx.res, 400, res.error || '内置 Agent 接管失败'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/live-debug\/sessions\/([^/]+)\/stop$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const res = await ctx.services.liveDebug.stopSession(id);
    if (!res.ok) { sendError(ctx.res, 404, res.error || '实机调试会话不存在'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/live-debug\/sessions\/([^/]+)\/complete$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body().catch(() => ({}));
    const res = ctx.services.liveDebug.completeSession(id, body || {});
    if (!res.ok) { sendError(ctx.res, 404, res.error || '实机调试会话不存在'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/live-debug\/sessions\/([^/]+)\/rollback$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const res = await ctx.services.liveDebug.rollbackSession(id);
    if (!res.ok) { sendError(ctx.res, 400, res.error || '回滚基线快照失败'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('DELETE', /^\/api\/live-debug\/sessions\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const ok = ctx.services.liveDebug.deleteSession(id);
    if (!ok) { sendError(ctx.res, 404, '实机调试会话不存在'); return; }
    sendJson(ctx.res, 200, { ok: true });
  });
}

module.exports = { registerReviewRoutes };
