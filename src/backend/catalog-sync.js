'use strict';

const { withFlowLock } = require('./locks');
const { revisionOf } = require('./flow-revision');
const { extension } = require('../shared/catalog-extension');

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function adapter() {
  if (!extension) fail(503, '未安装目录适配器');
  return require('../../adapters/catalog');
}

function projectId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!id || ['*', '__proto__', 'constructor', 'prototype'].includes(id)) {
    fail(400, '请明确指定单个项目 project，不能跨项目同步');
  }
  return id;
}

function selectedPath(settings, project, flow, requested) {
  const paths = settings.catalog_paths || {};
  const saved = Object.hasOwn(paths, project) ? paths[project] : '';
  const file = String(requested || saved || adapter().fallbackPath(settings, flow) || '').trim();
  if (!file || !/\.csv$/i.test(file)) fail(400, '请指定有效的 CSV 文件');
  return file;
}

function readCatalog(storage, configStore, project, flow) {
  const id = projectId(project);
  const file = selectedPath(configStore.getSettings(), id, flow);
  return adapter().read(storage.DATA_DIR, file);
}

async function describeCatalog({ storage, configStore }, input, legacyRead = false) {
  const project = legacyRead && input.project == null ? 'global' : projectId(input.project);
  const flow = input.flow_id ? await storage.loadFlow(input.flow_id) : null;
  if (input.flow_id && (!flow || flow.project !== project)) fail(409, '任务流与选定项目不一致');
  const path = selectedPath(configStore.getSettings(), project, flow, adapter().requestedPath(input));
  return { project, configured_path: path, path: adapter().resolve(storage.DATA_DIR, path) };
}

function savePath({ configStore, broadcast }, project, file) {
  const map = configStore.getSettings().catalog_paths || {};
  if (map[project] === file) return;
  const config = configStore.saveConfig({ settings: { catalog_paths: { ...map, [project]: file } } });
  broadcast?.({ type: 'config_updated', config });
}

async function configureCatalog(services, input) {
  if (!String(adapter().requestedPath(input) || '').trim()) fail(400, '请输入目录路径');
  const info = await describeCatalog(services, input);
  adapter().read(services.storage.DATA_DIR, info.configured_path);
  savePath(services, info.project, info.configured_path);
  return { ok: true, ...info };
}

// Acquire the same locks as PUT and MCP in a stable order. Recompute the plan
// inside the locks and validate all revisions before writing even one flow.
function locked(ids, fn, i = 0) {
  return i === ids.length ? fn() : withFlowLock(ids[i], () => locked(ids, fn, i + 1));
}

async function syncCatalog(services, input = {}) {
  const { storage, configStore, broadcast } = services;
  const project = projectId(input.project);
  if (input.confirm != null && typeof input.confirm !== 'boolean') fail(400, 'confirm 必须是布尔值');
  if (input.confirm && !input.preview_id) fail(400, '请先预览同步差异，再提供 preview_id 确认');
  const ids = (await storage.listFlows()).filter(item => item.project === project && item.has_catalog_strategy)
    .map(item => item.id).sort();
  if (!ids.length) fail(404, '指定项目没有可同步的策略目录');
  return locked(ids, async () => {
    const info = await describeCatalog(services, input);
    const storedPath = configStore.getSettings().catalog_paths?.[project] || '';
    const data = adapter().read(storage.DATA_DIR, info.configured_path);
    const revisions = [], changes = [], skipped = [], pending = [];
    for (const id of ids) {
      const flow = await storage.loadFlow(id);
      if (!flow || flow.id !== id || flow.project !== project) fail(409, '项目内容已变化，请重新预览');
      revisions.push([id, revisionOf(flow)]);
      const { edits, next, skipped: unchanged } = adapter().changes(flow, data);
      const summary = { flow_id: id, name: flow.name };
      for (const row of unchanged) skipped.push({ ...summary, ...row });
      if (!edits.length) continue;
      changes.push({ ...summary, edits });
      pending.push({ flow, next });
    }
    const preview_id = revisionOf({ project, path: info.path, storedPath, data, revisions, changes });
    const preview = { ok: true, ...info, changes, skipped, preview_id, updated_flows: 0 };
    if (!input.confirm) return { ...preview, preview: true };
    if (input.preview_id !== preview_id) fail(409, '目录或任务流已变更，请重新预览并确认');
    if (!pending.length) return { ...preview, preview: false };
    const written = [];
    try {
      for (const { flow, next } of pending) {
        await storage.saveFlow(next, { snapshot: true, source: 'catalog_sync', reason: '同步项目目录前' });
        written.push(flow);
      }
      savePath(services, project, info.configured_path);
    } catch (error) {
      const failed = [];
      for (const original of written.reverse()) {
        try { await storage.saveFlow(original, { snapshot: false }); }
        catch (e) { failed.push(original.id + ' (' + e.message + ')'); }
      }
      if (failed.length) fail(500, error.message + '。以下流程回滚失败，请用历史快照恢复：' + failed.join('、'));
      fail(500, '未完成同步，已撤回本批变更：' + error.message);
    }
    for (const flow of written) broadcast?.({ type: 'flow_updated', flow_id: flow.id, source: 'catalog_sync' });
    broadcast?.({ type: 'library_updated', source: 'catalog_sync' });
    return { ...preview, preview: false, updated_flows: written.length };
  });
}

module.exports = { adapter, describeCatalog, configureCatalog, readCatalog, syncCatalog };
