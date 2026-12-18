'use strict';

const { assistantEvents } = require('../assistant');
const { TOOL_GROUPS } = require('../agent-tools');
const { sendJson, sendError } = require('../http/util');

function registerAiRoutes(router) {
  router.add('GET', '/api/ai/status', async (ctx) => {
    const { configStore, llm } = ctx.services;
    const provider = configStore.getAssistantProvider ? configStore.getAssistantProvider() : configStore.getProvider();
    sendJson(ctx.res, 200, {
      configured: llm.providerReady(provider),
      active: provider?.name || '',
      provider_id: provider?.id || '',
      model: provider?.model || '',
      kind: provider?.kind || '',
      supports_vision: provider ? llm.inferSupportsVision(provider) : false,
      context_window: provider ? llm.inferContextWindow(provider) : 128000,
    });
  });

  router.add('GET', '/api/ai/presets', async (ctx) => {
    const { llm, providerCatalog } = ctx.services;
    const cat = providerCatalog ? providerCatalog.listPresets() : { presets: llm.PROVIDER_PRESETS || [], synced: false, updated_at: '', source: 'builtin' };
    sendJson(ctx.res, 200, {
      presets: cat.presets,
      synced: cat.synced,
      updated_at: cat.updated_at,
      source: cat.source,
      tool_groups: Object.values(TOOL_GROUPS).map((g) => ({
        id: g.id,
        label: g.label,
        desc: g.desc,
        count: g.tools.length,
      })),
    });
  });

  router.add('POST', '/api/ai/catalog/sync', async (ctx) => {
    const { providerCatalog } = ctx.services;
    if (!providerCatalog) return sendError(ctx.res, 500, '模型目录服务未初始化');
    const res = await providerCatalog.syncFromGithub();
    if (!res.ok) return sendError(ctx.res, 502, res.error);
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', '/api/ai/test', async (ctx) => {
    const { configStore, llm } = ctx.services;
    const body = await ctx.body();
    const provider = configStore.resolveProviderInput(body.provider);
    if (body.model_id && provider) provider.model = String(body.model_id).trim();
    const result = await llm.testProvider(provider);
    sendJson(ctx.res, 200, result);
  });

  router.add('POST', '/api/ai/models', async (ctx) => {
    const { configStore, llm, providerCatalog } = ctx.services;
    const body = await ctx.body();
    const provider = body.provider
      ? configStore.resolveProviderInput(body.provider)
      : configStore.getProvider(body.provider_id || '');
    const result = await llm.listModels(provider, { catalog: providerCatalog });
    sendJson(ctx.res, 200, result);
  });

  // Durable Built-in Agent Sessions
  router.add('GET', '/api/agent/sessions', async (ctx) => {
    const { agentSessionStore } = ctx.services;
    if (!agentSessionStore) return sendJson(ctx.res, 200, { sessions: [] });
    const project_id = ctx.url.searchParams.get('project') || '';
    const limit = Number(ctx.url.searchParams.get('limit') || 60);
    sendJson(ctx.res, 200, { sessions: agentSessionStore.listSessions({ project_id, limit }) });
  });

  router.add('POST', '/api/agent/sessions', async (ctx) => {
    const { agentSessionStore, configStore } = ctx.services;
    const body = await ctx.body();
    const aCfg = configStore.loadConfig().assistant || {};
    const session = agentSessionStore.createSession({
      title: body.title || '',
      project_id: body.project_id || 'global',
      flow_id: body.flow_id || '',
      mode: body.mode || aCfg.default_mode || 'act',
      approval_policy: body.approval_policy || aCfg.approval_policy || 'auto_read_confirm_exec',
      provider_id: body.provider_id || aCfg.provider_id || '',
      model_id: body.model_id || aCfg.model_id || '',
      reasoning_effort: body.reasoning_effort || '',
    });
    sendJson(ctx.res, 200, { ok: true, session });
  });

  router.add('GET', '/api/agent/sessions/:id', async (ctx) => {
    const { agentSessionStore } = ctx.services;
    const session = agentSessionStore.getSessionMeta(ctx.params.id);
    if (!session) return sendError(ctx.res, 404, `会话不存在: ${ctx.params.id}`);
    const events = agentSessionStore.readEvents(session.id);
    sendJson(ctx.res, 200, { ok: true, session, events });
  });

  router.add('PATCH', '/api/agent/sessions/:id', async (ctx) => {
    const { agentSessionStore } = ctx.services;
    const body = await ctx.body();
    const session = agentSessionStore.updateSessionMeta(ctx.params.id, body || {});
    if (!session) return sendError(ctx.res, 404, `会话不存在: ${ctx.params.id}`);
    sendJson(ctx.res, 200, { ok: true, session });
  });

  router.add('DELETE', '/api/agent/sessions/:id', async (ctx) => {
    const { agentSessionStore, assistantController } = ctx.services;
    assistantController?.cancelRun(ctx.params.id);
    const res = agentSessionStore.deleteSession(ctx.params.id);
    if (!res.ok) return sendError(ctx.res, 404, res.error);
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', '/api/agent/sessions/:id/fork', async (ctx) => {
    const { agentSessionStore } = ctx.services;
    const body = await ctx.body();
    const res = agentSessionStore.forkSession(ctx.params.id, {
      upToEventId: body.up_to_event_id || '',
      title: body.title || '',
    });
    if (!res.ok) return sendError(ctx.res, 404, res.error);
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', '/api/agent/sessions/:id/compact', async (ctx) => {
    const { agentSessionStore, configStore, llm } = ctx.services;
    const meta = agentSessionStore.getSessionMeta(ctx.params.id);
    if (!meta) return sendError(ctx.res, 404, `会话不存在: ${ctx.params.id}`);
    const provider = configStore.getProvider(
      meta.provider_id || configStore.loadConfig().assistant?.provider_id || '',
      meta.model_id || configStore.loadConfig().assistant?.model_id || '',
    );
    const res = await agentSessionStore.compactSession(meta.id, { llm, provider });
    if (!res.ok) return sendError(ctx.res, 400, res.error);
    sendJson(ctx.res, 200, {
      ...res,
      session: agentSessionStore.getSessionMeta(meta.id),
    });
  });

  router.add('POST', '/api/agent/sessions/:id/rollback', async (ctx) => {
    const { agentSessionStore } = ctx.services;
    const body = await ctx.body();
    if (!body.checkpoint_id) return sendError(ctx.res, 400, '缺少 checkpoint_id');
    const res = await agentSessionStore.rollbackToCheckpoint(ctx.params.id, body.checkpoint_id, {
      rewindConversation: Boolean(body.rewind_conversation),
    });
    if (!res.ok) return sendError(ctx.res, 400, res.error);
    sendJson(ctx.res, 200, {
      ...res,
      session: agentSessionStore.getSessionMeta(ctx.params.id),
      events: agentSessionStore.readEvents(ctx.params.id),
    });
  });

  router.add('POST', '/api/agent/sessions/:id/respond', async (ctx) => {
    const { assistantController } = ctx.services;
    const body = await ctx.body();
    const res = assistantController.respondToInteraction(ctx.params.id, body || {});
    if (!res.ok) return sendError(ctx.res, 400, res.error);
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', '/api/agent/sessions/:id/cancel', async (ctx) => {
    const { assistantController } = ctx.services;
    const res = assistantController.cancelRun(ctx.params.id);
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', '/api/agent/sessions/:id/handoff', async (ctx) => {
    const { assistantController } = ctx.services;
    const body = await ctx.body().catch(() => ({}));
    const res = await assistantController.handoffSessionToExternal(ctx.params.id, body || {});
    if (!res.ok) return sendError(ctx.res, 400, res.error || '转交外置 Agent 失败');
    sendJson(ctx.res, 200, res);
  });

  // Streaming Built-in Agent Turn Endpoint (supports both session-based v2 and legacy stateless messages)
  router.add('POST', '/api/ai/assistant', async (ctx) => {
    const {
      storage, projectStore, uiGraphStore, collectionStore,
      configStore, llm, runner, toolkit, assistantController, agentSessionStore,
    } = ctx.services;
    const body = await ctx.body();
    const res = ctx.res;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const reqAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) reqAbort.abort(new Error('客户端断开连接'));
    };
    ctx.req.on('close', onClose);
    res.on('close', onClose);

    const stream = assistantController
      ? assistantController.runTurn({
        sessionId: body.session_id || '',
        userMessage: body.message || '',
        legacyMessages: Array.isArray(body.messages) ? body.messages : null,
        flowId: body.flow_id || '',
        projectId: body.project_id || '',
        mode: body.mode || '',
        approvalPolicy: body.approval_policy || '',
        providerId: body.provider_id || '',
        modelId: body.model_id || '',
        reasoningEffort: body.reasoning_effort || '',
        attachScreenshot: Boolean(body.attach_screenshot),
        extraImages: Array.isArray(body.extra_images)
          ? body.extra_images
          : (body.capture_name ? [{ capture_name: String(body.capture_name), caption: body.capture_caption || '附带现场截图' }] : []),
        collectionId: body.collection_id || '',
        signal: reqAbort.signal,
      })
      : assistantEvents({
        messages: body.messages || [],
        sessionId: body.session_id || '',
        userMessage: body.message || '',
        flowId: body.flow_id || null,
        projectId: body.project_id || null,
        mode: body.mode || '',
        approvalPolicy: body.approval_policy || '',
        providerId: body.provider_id || '',
        modelId: body.model_id || '',
        reasoningEffort: body.reasoning_effort || '',
        attachScreenshot: Boolean(body.attach_screenshot),
        extraImages: Array.isArray(body.extra_images)
          ? body.extra_images
          : (body.capture_name ? [{ capture_name: String(body.capture_name), caption: body.capture_caption || '附带现场截图' }] : []),
        collectionId: body.collection_id || '',
        storage,
        projectStore,
        uiGraphStore,
        collectionStore,
        configStore,
        llm,
        runner,
        toolkit,
        sessionStore: agentSessionStore,
        signal: reqAbort.signal,
      });

    try {
      for await (const ev of stream) {
        if (res.writableEnded) break;
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
    } catch (e) {
      if (!res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: 'error', message: e.message || String(e) })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'done' })}\n\n`);
      }
    } finally {
      ctx.req.removeListener('close', onClose);
      res.removeListener('close', onClose);
      if (!res.writableEnded) res.end();
    }
  });
}

module.exports = { registerAiRoutes };
