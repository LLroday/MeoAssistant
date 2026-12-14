'use strict';

const { sendJson } = require('../http/util');
const { exportBundle, importBundle } = require('../bundles');

function registerBundleRoutes(router) {
  router.add('POST', '/api/bundles/export', async (ctx) => {
    const body = await ctx.body();
    const { storage, customNodeStore, sidecarStore, projectStore, dataDir } = ctx.services;
    const bundle = await exportBundle(
      { storage, customNodeStore, sidecarStore, projectStore, dataDir },
      {
        flowIds: Array.isArray(body?.flow_ids) ? body.flow_ids : (body?.flow_id ? [body.flow_id] : []),
        projectId: body?.project_id || '',
        includeDataFiles: Array.isArray(body?.include_data_files) ? body.include_data_files : [],
        includeSidecars: body?.include_sidecars !== false,
        maxFileBytes: body?.max_file_bytes,
        includeLargeFiles: !!body?.include_large_files,
        name: body?.name || '',
        description: body?.description || '',
        minEngineVersion: body?.min_engine_version || '',
      },
    );
    sendJson(ctx.res, 200, bundle);
  });

  router.add('POST', '/api/bundles/import', async (ctx) => {
    const body = await ctx.body(120 * 1024 * 1024);
    const { storage, customNodeStore, sidecarStore, projectStore, dataDir, broadcast } = ctx.services;
    const bundle = body?.bundle && typeof body.bundle === 'object' ? body.bundle : body;
    const result = await importBundle(
      { storage, customNodeStore, sidecarStore, projectStore, dataDir },
      bundle,
      {
        targetProject: body?.target_project || '',
        conflict: body?.conflict || 'overwrite',
      },
    );
    broadcast({ type: 'library_updated', source: 'bundle_import' });
    if (result.imported.custom_nodes.length) {
      broadcast({ type: 'node_types_updated' });
    }
    if (result.imported.assets.length) {
      broadcast({ type: 'assets_updated' });
    }
    sendJson(ctx.res, 200, result);
  });
}

module.exports = { registerBundleRoutes };
