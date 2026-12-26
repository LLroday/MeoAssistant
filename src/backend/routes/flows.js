'use strict';

const { revisionOf, requireRevision } = require('../flow-revision');
const { withFlowLock } = require('../locks');
const { sendJson, sendError } = require('../http/util');
const { compileBuilderDslAsync, flowToBuilderDsl } = require('../../shared/dsl');
const { DEFAULT_FLOW_SCRIPT_TEMPLATE } = require('../../engine/sandbox');
const { normalizeFlowSpec } = require('../../shared/flow');
const { validateAcceptanceRules } = require('../../shared/acceptance');

function registerFlowRoutes(router) {
  router.add('GET', '/api/flows', async (ctx) => {
    const { storage, runner } = ctx.services;
    sendJson(ctx.res, 200, {
      flows: await storage.listFlows(),
      active_run: runner.activeSummary(),
      active_runs: runner.activeRuns(),
    });
  });

  router.add('POST', '/api/flows', async (ctx) => {
    const { storage, broadcast, toolkit } = ctx.services;
    const body = await ctx.body();
    if (body.recipe_id && toolkit) {
      const res = await toolkit.runTool('create_flow', { ...body, _source: 'ui' });
      if (!res.ok) { sendError(ctx.res, 400, res.error || '从配方创建任务流失败'); return; }
      const flow = res.flow || await storage.loadFlow(res.flow_id);
      sendJson(ctx.res, 200, { ok: true, flow, validation: res.validation });
      return;
    }
    const mode = body.mode === 'script' ? 'script' : 'blueprint';
    const flow = await storage.createFlow({
      name: String(body.name || '未命名任务流'),
      description: String(body.description || ''),
      spec: body.spec ? normalizeFlowSpec(body.spec) : undefined,
      window_title: String(body.window_title || ''),
      ...require('../../shared/target-coordinates').coordinatesFor(body),
      project: body.project || 'global',
      folder: body.folder || '',
      kind: body.kind || 'main',
      mode,
      script: typeof body.script === 'string' ? body.script : (mode === 'script' ? DEFAULT_FLOW_SCRIPT_TEMPLATE : ''),
      supports_child_session: body.supports_child_session !== false,
      tags: body.tags || [],
    });
    broadcast({ type: 'flow_created', flow_id: flow.id, source: 'ui' });
    broadcast({ type: 'library_updated', source: 'ui' });
    sendJson(ctx.res, 200, { ok: true, flow });
  });

  router.add('GET', /^\/api\/flows\/([^/]+)$/, async (ctx, match) => {
    const { storage, runner } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const flow = await storage.loadFlow(flowId);
    if (!flow) { sendError(ctx.res, 404, '任务流不存在'); return; }
    sendJson(ctx.res, 200, {
      flow,
      revision: revisionOf(flow),
      validation: await storage.validateFlow(flow),
      active_run: runner.activeSummary(),
    });
  });

  router.add('PUT', /^\/api\/flows\/([^/]+)$/, async (ctx, match) => {
    const { storage, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const result = await withFlowLock(flowId, async () => {
      const current = await storage.loadFlow(flowId);
      if (!current) return null;
      const { expected_revision, resolve_conflict, ...draft } = body;
      requireRevision(current, expected_revision);
      const next = { ...draft, id: flowId, created_at: current.created_at };
      if (!next.name) next.name = current.name;
      if (next.option_values === undefined && current.option_values) next.option_values = current.option_values;
      if (next.param_values === undefined && current.param_values) next.param_values = current.param_values;
      if (next.spec === undefined && current.spec) next.spec = current.spec;
      if (next.nodes !== undefined && !Array.isArray(next.nodes)) {
        const err = new Error('nodes 必须是数组');
        err.status = 400;
        throw err;
      }
      if (next.edges !== undefined && !Array.isArray(next.edges)) {
        const err = new Error('edges 必须是数组');
        err.status = 400;
        throw err;
      }
      const saved = await storage.saveFlow(next, { source: 'ui', snapshot: resolve_conflict === true, reason: resolve_conflict ? '解决编辑冲突前' : '界面保存' });
      broadcast({ type: 'flow_updated', flow_id: saved.id, source: 'ui' });
      broadcast({ type: 'library_updated', source: 'ui' });
      return { ok: true, flow: saved, revision: revisionOf(saved), validation: await storage.validateFlow(saved) };
    });
    if (!result) { sendError(ctx.res, 404, '任务流不存在'); return; }
    sendJson(ctx.res, 200, result);
  });

  router.add('PUT', /^\/api\/flows\/([^/]+)\/spec$/, async (ctx, match) => {
    const { storage, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const result = await withFlowLock(flowId, async () => {
      const current = await storage.loadFlow(flowId);
      if (!current) return null;
      const incoming = body?.spec !== undefined ? body.spec : body;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        throw Object.assign(new Error('spec 必须是对象'), { status: 400 });
      }
      requireRevision(current, body.expected_revision);
      const errors = validateAcceptanceRules(incoming.acceptance_rules);
      if (errors.length) throw Object.assign(new Error(errors.join('；')), { status: 400 });
      current.spec = normalizeFlowSpec({ ...current.spec, ...incoming });
      const saved = await storage.saveFlow(current, { source: 'ui', reason: '更新任务流需求契约 (Flow Spec)' });
      broadcast({ type: 'flow_updated', flow_id: saved.id, source: 'ui' });
      broadcast({ type: 'library_updated', source: 'ui' });
      return { ok: true, flow_id: saved.id, revision: revisionOf(saved), spec: saved.spec, validation: await storage.validateFlow(saved) };
    });
    if (!result) { sendError(ctx.res, 404, '任务流不存在'); return; }
    sendJson(ctx.res, 200, result);
  });

  router.add('DELETE', /^\/api\/flows\/([^/]+)$/, async (ctx, match) => {
    const { storage, runner, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const actives = runner.activeRuns();
    if (actives.some((r) => r.flow_id === flowId)) {
      sendError(ctx.res, 409, '任务流正在运行，无法删除');
      return;
    }
    const ok = await withFlowLock(flowId, () => storage.deleteFlow(flowId));
    if (!ok) { sendError(ctx.res, 404, '任务流不存在'); return; }
    broadcast({ type: 'flow_deleted', flow_id: flowId, source: 'ui' });
    broadcast({ type: 'library_updated', source: 'ui' });
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('POST', /^\/api\/flows\/([^/]+)\/(duplicate|validate|run)$/, async (ctx, match) => {
    const { storage, runner, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const action = match[2];
    const body = await ctx.body();
    if (action === 'duplicate') {
      const copy = await storage.duplicateFlowById(flowId, body.name || null);
      if (!copy) { sendError(ctx.res, 404, '任务流不存在'); return; }
      broadcast({ type: 'flow_created', flow_id: copy.id, source: 'ui' });
      broadcast({ type: 'library_updated', source: 'ui' });
      sendJson(ctx.res, 200, { ok: true, flow: copy });
      return;
    }
    if (action === 'validate') {
      const flow = await storage.loadFlow(flowId);
      if (!flow) { sendError(ctx.res, 404, '任务流不存在'); return; }
      requireRevision(flow, body.expected_revision);
      sendJson(ctx.res, 200, await storage.validateFlow(flow));
      return;
    }
    if (action === 'run') {
      const started = await runner.start(flowId, {
        expectedRevision: body.expected_revision,
        dryRun: !!body.dry_run,
        force: !!body.force,
        options: body.options || {},
        params: body.params || {},
        inputMode: body.input_mode || '',
        executionMode: body.execution_mode || body.executionMode || '',
      });
      broadcast({ type: 'run_started', ...started });
      sendJson(ctx.res, 200, { ok: true, ...started });
    }
  });

  router.add('PUT', /^\/api\/flows\/([^/]+)\/option-values$/, async (ctx, match) => {
    const { storage, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const values = (body && typeof body.values === 'object' && !Array.isArray(body.values)) ? body.values : {};
    const saved = await withFlowLock(flowId, async () => {
      const flow = await storage.loadFlow(flowId);
      if (!flow) return null;
      flow.option_values = { ...(flow.option_values || {}), ...values };
      return storage.saveFlow(flow, { source: 'ui', reason: '更新默认运行策略' });
    });
    if (!saved) { sendError(ctx.res, 404, '任务流不存在'); return; }
    broadcast({ type: 'flow_updated', flow_id: saved.id, source: 'ui' });
    sendJson(ctx.res, 200, { ok: true, flow: saved, option_values: saved.option_values });
  });

  router.add('PUT', /^\/api\/flows\/([^/]+)\/param-values$/, async (ctx, match) => {
    const { storage, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const values = (body && typeof body.values === 'object' && !Array.isArray(body.values)) ? body.values : {};
    const saved = await withFlowLock(flowId, async () => {
      const flow = await storage.loadFlow(flowId);
      if (!flow) return null;
      flow.param_values = { ...(flow.param_values || {}), ...values };
      return storage.saveFlow(flow, { source: 'ui', reason: '更新默认流程参数' });
    });
    if (!saved) { sendError(ctx.res, 404, '任务流不存在'); return; }
    broadcast({ type: 'flow_updated', flow_id: saved.id, source: 'ui' });
    sendJson(ctx.res, 200, { ok: true, flow: saved, param_values: saved.param_values });
  });

  router.add('GET', /^\/api\/flows\/([^/]+)\/dsl$/, async (ctx, match) => {
    const flowId = decodeURIComponent(match[1]);
    const flow = await ctx.services.storage.loadFlow(flowId);
    if (!flow) { sendError(ctx.res, 404, '任务流不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, dsl: flowToBuilderDsl(flow), revision: revisionOf(flow) });
  });

  router.add('POST', /^\/api\/flows\/([^/]+)\/dsl$/, async (ctx, match) => {
    const { storage, broadcast } = ctx.services;
    const flowId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const result = await withFlowLock(flowId, async () => {
      const current = await storage.loadFlow(flowId);
      if (!current) return null;
      requireRevision(current, body.expected_revision);
      const compiled = await compileBuilderDslAsync(body.dsl || '', current);
      if (!compiled.ok) {
        const err = new Error(compiled.error);
        err.status = 400;
        throw err;
      }
      const saved = await storage.saveFlow(compiled.flow, { snapshot: true, source: 'ui', reason: '从蓝图代码编译' });
      broadcast({ type: 'flow_updated', flow_id: saved.id, source: 'dsl' });
      broadcast({ type: 'library_updated', source: 'dsl' });
      return { ok: true, flow: saved, revision: revisionOf(saved), validation: await storage.validateFlow(saved) };
    });
    if (!result) { sendError(ctx.res, 404, '任务流不存在'); return; }
    sendJson(ctx.res, 200, result);
  });

}

module.exports = { registerFlowRoutes };
