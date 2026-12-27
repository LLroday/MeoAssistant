'use strict';

const { sendJson } = require('../http/util');
const { exportBundle, importBundle } = require('../bundles');
const { runBundleEnvCheck } = require('../bundle-env-check');
const { MAX_BUNDLE_BODY_BYTES } = require('../../shared/bundle-privacy');

function registerBundleRoutes(router) {
  const change = require('../bundle-changes');
  router.add('POST', '/api/bundles/preview', async ctx => {
    const body = await ctx.body(MAX_BUNDLE_BODY_BYTES);
    sendJson(ctx.res, 200, await change.previewBundle(ctx.services, body.bundle));
  });
  router.add('GET', '/api/bundles/last', async ctx => {
    sendJson(ctx.res, 200, { ok: true, version: change.lastBundle(ctx.services) });
  });
  router.add('POST', '/api/bundles/apply', async ctx => {
    sendJson(ctx.res, 200, await change.applyBundle(ctx.services, (await ctx.body()).preview_id));
  });
  router.add('POST', '/api/bundles/undo', async ctx => {
    sendJson(ctx.res, 200, await change.undoBundle(ctx.services, (await ctx.body()).rollback_id));
  });
  router.add('POST', '/api/bundles/export', async (ctx) => {
    const body = await ctx.body();
    const {
      storage, customNodeStore, sidecarStore, projectStore, uiGraphStore, autoTaskManager, dataDir,
    } = ctx.services;
    const autoTaskIds = Array.isArray(body?.auto_task_ids)
      ? body.auto_task_ids
      : (body?.auto_task_id ? [body.auto_task_id] : []);
    const bundle = await exportBundle(
      { storage, customNodeStore, sidecarStore, projectStore, uiGraphStore, autoTaskManager, dataDir, runner: ctx.services.runner },
      {
        privacyMode: body.privacy_mode,
        imageReviews: body.image_reviews,
        includeRoutes: body.include_routes,
        flowIds: Array.isArray(body?.flow_ids) ? body.flow_ids : (body?.flow_id ? [body.flow_id] : []),
        projectId: body?.project_id || '',
        autoTaskIds,
        includeAutoTasks: body?.include_auto_tasks !== false,
        includeKnowledge: body?.include_knowledge !== false,
        sanitize: body?.sanitize !== false,
        stripLocalPaths: body?.strip_local_paths !== false,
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
    const body = await ctx.body(MAX_BUNDLE_BODY_BYTES);
    const {
      storage, customNodeStore, sidecarStore, projectStore, uiGraphStore,
      autoTaskManager, runner, childSession, dataDir, broadcast,
    } = ctx.services;
    const bundle = body?.bundle && typeof body.bundle === 'object' ? body.bundle : body;
    const result = await importBundle(
      { storage, customNodeStore, sidecarStore, projectStore, uiGraphStore, autoTaskManager, dataDir },
      bundle,
      {
        targetProject: body?.target_project || '',
        conflict: body?.conflict || 'overwrite',
        disableAutoTaskTriggers: body?.disable_auto_task_triggers !== false,
      },
    );
    broadcast?.({ type: 'library_updated', source: 'bundle_import' });
    if (result.imported.ui_graphs?.length) {
      broadcast?.({ type: 'ui_graph_updated', source: 'bundle_import' });
    }
    if (result.imported.custom_nodes?.length) {
      broadcast?.({ type: 'node_types_updated' });
    }
    if (result.imported.assets?.length) {
      broadcast?.({ type: 'assets_updated' });
    }
    if (result.imported.auto_tasks?.length && autoTaskManager?.getSnapshot) {
      broadcast?.({ type: 'auto_tasks_updated', ...autoTaskManager.getSnapshot() });
    }
    if (result.imported.knowledge?.length) {
      broadcast?.({ type: 'knowledge_updated', project_id: result.project_id });
    }

    let envCheck = null;
    if (body?.run_env_check !== false) {
      envCheck = await runBundleEnvCheck(
        { runner, childSession, storage, projectStore, autoTaskManager },
        {
          projectId: result.project_id,
          flowIds: result.imported.flows,
          autoTaskIds: result.imported.auto_tasks,
          importResult: result,
        },
      ).catch(() => null);
    }

    sendJson(ctx.res, 200, {
      ...result,
      ...(envCheck ? { env_check: envCheck } : {}),
    });
  });

  router.add('POST', '/api/bundles/env-check', async (ctx) => {
    const body = await ctx.body();
    const { runner, childSession, storage, projectStore, autoTaskManager } = ctx.services;
    const envCheck = await runBundleEnvCheck(
      { runner, childSession, storage, projectStore, autoTaskManager },
      {
        projectId: String(body?.project_id || '').trim(),
        flowIds: Array.isArray(body?.flow_ids) ? body.flow_ids : [],
        autoTaskIds: Array.isArray(body?.auto_task_ids) ? body.auto_task_ids : [],
        importResult: body?.import_result || null,
      },
    );
    sendJson(ctx.res, 200, { ok: true, env_check: envCheck });
  });
}

module.exports = { registerBundleRoutes };
