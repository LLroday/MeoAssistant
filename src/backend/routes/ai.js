'use strict';

const { assistantEvents } = require('../assistant');
const { sendJson } = require('../http/util');

function registerAiRoutes(router) {
  router.add('GET', '/api/ai/status', async (ctx) => {
    const { configStore, llm } = ctx.services;
    const provider = configStore.getProvider();
    sendJson(ctx.res, 200, {
      configured: llm.providerReady(provider),
      active: provider?.name || '',
      model: provider?.model || '',
      kind: provider?.kind || '',
    });
  });

  router.add('POST', '/api/ai/test', async (ctx) => {
    const { configStore, llm } = ctx.services;
    const body = await ctx.body();
    const provider = configStore.resolveProviderInput(body.provider);
    const result = await llm.testProvider(provider);
    sendJson(ctx.res, 200, result);
  });

  router.add('POST', '/api/ai/assistant', async (ctx) => {
    const { storage, projectStore, configStore, llm, runner, toolkit } = ctx.services;
    const body = await ctx.body();
    const res = ctx.res;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const stream = assistantEvents({
      messages: body.messages || [],
      flowId: body.flow_id || null,
      projectId: body.project_id || null,
      attachScreenshot: !!body.attach_screenshot,
      storage,
      projectStore,
      configStore,
      llm,
      runner,
      toolkit,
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
      if (!res.writableEnded) res.end();
    }
  });
}

module.exports = { registerAiRoutes };
