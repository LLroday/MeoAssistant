'use strict';

const { TOOL_SCHEMAS } = require('../tools');
const { sendJson } = require('../http/util');

function registerToolRoutes(router) {
  router.add('GET', '/api/tools', async (ctx) => {
    sendJson(ctx.res, 200, { tools: TOOL_SCHEMAS });
  });

  router.add('POST', '/api/tools/execute', async (ctx) => {
    const body = await ctx.body();
    const result = await ctx.services.toolkit.runTool(String(body.name || ''), body.args || {});
    sendJson(ctx.res, 200, result);
  });
}

module.exports = { registerToolRoutes };
