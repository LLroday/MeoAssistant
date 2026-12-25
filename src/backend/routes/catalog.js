'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { sendJson } = require('../http/util');
const { extension } = require('../../shared/catalog-extension');
const { describeCatalog, configureCatalog, adapter, syncCatalog } = require('../catalog-sync');

function registerCatalogRoutes(router) {
  const base = '/api/catalog';
  for (const prefix of [base, extension?.legacyRoute].filter(Boolean)) {
    router.add('GET', prefix, async ctx => {
      const info = await describeCatalog(ctx.services, Object.fromEntries(ctx.url.searchParams), prefix !== base);
      const legacy = prefix !== base ? adapter().read(ctx.services.dataDir, info.configured_path) : {};
      sendJson(ctx.res, 200, { ok: true, ...info, ...legacy });
    });
    router.add('POST', prefix + '/open', async ctx => {
      const info = await describeCatalog(ctx.services, await ctx.body(), prefix !== base);
      const exists = fs.existsSync(info.path);
      if (process.platform === 'win32') {
        const folder = path.dirname(info.path);
        const target = exists ? '/select,' + info.path : fs.existsSync(folder) ? folder : ctx.services.dataDir;
        const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: false });
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
        child.unref();
      }
      sendJson(ctx.res, 200, { ok: true, ...info, exists });
    });
    router.add('POST', prefix + '/sync', async ctx => {
      sendJson(ctx.res, 200, await syncCatalog(ctx.services, await ctx.body()));
    });
  }
  router.add('PUT', base + '/path', async ctx => {
    sendJson(ctx.res, 200, await configureCatalog(ctx.services, await ctx.body()));
  });
}

module.exports = { registerCatalogRoutes };
