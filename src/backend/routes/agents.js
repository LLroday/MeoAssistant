'use strict';

const { sendJson, sendError } = require('../http/util');

function registerAgentRoutes(router) {
  router.add('GET', '/api/agents/discover', async (ctx) => {
    const forceCli = ctx.url.searchParams.get('force') === '1';
    const res = await ctx.services.agentBridge.discoverAgents({ forceCli });
    sendJson(ctx.res, 200, res);
  });

  router.add('GET', '/api/agents/handoffs', async (ctx) => {
    const status = ctx.url.searchParams.get('status') || '';
    const kind = ctx.url.searchParams.get('kind') || '';
    const limit = Number(ctx.url.searchParams.get('limit')) || 50;
    const tasks = ctx.services.agentBridge.listTasks({ status, kind, limit });
    sendJson(ctx.res, 200, { tasks });
  });

  router.add('POST', '/api/agents/handoffs', async (ctx) => {
    const body = await ctx.body();
    const { agentBridge } = ctx.services;
    const task = await agentBridge.createHandoff({
      kind: body.kind || (body.flow_id ? 'edit_flow' : 'create_flow'),
      title: body.title || '',
      project: body.project || 'global',
      folder: body.folder || '',
      flow_kind: body.flow_kind || 'main',
      flow_id: body.flow_id || '',
      collection_id: body.collection_id || '',
      goal: body.goal || '',
      intent: body.intent || '',
      delivery: body.delivery,
      attach_screenshot: Boolean(body.attach_screenshot),
      window_title: body.window_title || '',
    });
    const dispatched = await agentBridge.dispatchHandoff(task.id, {
      delivery: body.delivery,
      agent_id: body.agent_id,
      hwnd: body.hwnd,
      window_title: body.target_window_title,
      auto_submit: body.auto_submit,
      command: body.command,
      webhook_url: body.webhook_url,
    });
    sendJson(ctx.res, 200, {
      ok: Boolean(dispatched.ok),
      ...dispatched,
      task: dispatched.task || task,
    });
  });

  router.add('GET', /^\/api\/agents\/handoffs\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const task = ctx.services.agentBridge.getTask(id);
    if (!task) { sendError(ctx.res, 404, '协作任务不存在'); return; }
    sendJson(ctx.res, 200, {
      task,
      brief: ctx.services.agentBridge.readBrief(id),
    });
  });

  router.add('POST', /^\/api\/agents\/handoffs\/([^/]+)\/dispatch$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const res = await ctx.services.agentBridge.dispatchHandoff(id, body || {});
    if (!res.ok) { sendError(ctx.res, 400, res.error || '推送失败'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/agents\/handoffs\/([^/]+)\/complete$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const res = ctx.services.agentBridge.completeTask(id, body || {});
    if (!res.ok) { sendError(ctx.res, 404, res.error || '任务不存在'); return; }
    sendJson(ctx.res, 200, res);
  });

  router.add('DELETE', /^\/api\/agents\/handoffs\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const ok = ctx.services.agentBridge.deleteTask(id);
    if (!ok) { sendError(ctx.res, 404, '协作任务不存在'); return; }
    sendJson(ctx.res, 200, { ok: true });
  });
}

module.exports = { registerAgentRoutes };
