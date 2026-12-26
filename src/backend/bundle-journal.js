'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { withFlowLock } = require('./locks');
const { unregisterCustomNode } = require('../shared/nodes');

const digest = bytes => bytes == null ? null : createHash('sha256').update(bytes).digest('hex');
const limit = 160 * 1024 * 1024;
const pointer = '.bundle-undo/latest.json';
const conflict = msg => Object.assign(new Error(msg), { status: 409 });

function safeFile(dir, rel) {
  let file = dir;
  for (const name of rel.split('/')) {
    if (!name || /[\\:\0]|[. ]$/.test(name) || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)) {
      throw new Error('资源包文件名无效 ' + rel);
    }
    file = path.join(file, name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('不能导入到链接 ' + rel);
  }
  return file;
}

function read(dir, rel) {
  const file = safeFile(dir, rel);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > limit) throw new Error('文件过大或不是普通文件 ' + rel);
  return fs.readFileSync(file);
}

function replace(dir, rel, bytes) {
  const file = safeFile(dir, rel);
  if (bytes === null) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', flush: true });
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
}

function latest(dir) {
  const data = read(dir, pointer);
  if (!data) return null;
  const record = JSON.parse(data);
  if (!/^[a-f0-9-]{36}$/.test(record.id) || !Array.isArray(record.changes)) throw new Error('回滚记录损坏');
  return record;
}

function lastBundle({ storage }) {
  const record = latest(storage.DATA_DIR);
  if (!record) return null;
  const { id, name, time, status, changes } = record;
  return { id, name, time, status, changes: changes.map(({ path, action }) => ({ path, action })) };
}

function assertIdle(services, changes) {
  const { runner, autoTaskManager, sidecarStore } = services;
  const snap = autoTaskManager?.getSnapshot();
  if (runner?.hasUnfinishedRuns?.() || runner?.activeRuns?.().length || snap?.active_executions.length || snap?.pending_shutdown || snap?.storage_error) {
    throw conflict('请先停止运行、取消待执行关机或修复任务存储错误');
  }
  if (changes.some(c => c.path === 'sidecars.json') && sidecarStore?.list().some(s => s.runtime.managed)) {
    throw conflict('请先停止正在运行的本地服务');
  }
}

function reload(services, changes) {
  if (services.recoveringBeforeStartup) return;
  const files = new Set(changes.map(c => c.path));
  if (files.has('auto-tasks.json')) services.autoTaskManager.reloadAfterImport();
  if (files.has('sidecars.json')) services.sidecarStore.reloadAfterImport();
  for (const file of files) {
    const slug = /^custom-nodes\/([^/]+)\.json$/.exec(file)?.[1];
    if (slug) unregisterCustomNode('custom.' + slug);
  }
  if (changes.some(c => c.path.startsWith('custom-nodes/'))) services.customNodeStore.loadAll();
}

function emit({ broadcast, autoTaskManager, runner }, changes) {
  for (const type of ['library_updated', 'node_types_updated', 'assets_updated', 'ui_graph_updated', 'knowledge_updated', 'sidecars_updated']) {
    broadcast?.({ type, source: 'bundle_change' });
  }
  for (const file of changes) {
    if (file.path.startsWith('flows/')) broadcast?.({ type: 'flow_updated', flow_id: path.basename(file.path, '.json'), source: 'bundle_change' });
  }
  if (autoTaskManager) broadcast?.({ type: 'auto_tasks_updated', ...autoTaskManager.getSnapshot() });
  return runner?.syncHotkeys?.();
}

function backupPath(id, i) { return '.bundle-undo/' + id + '/' + i + '.bin'; }
function removeBackups(dir, record) {
  if (!record) return;
  for (const [i, entry] of record.changes.entries()) {
    if (entry.before !== null) replace(dir, backupPath(record.id, i), null);
  }
  const folder = safeFile(dir, '.bundle-undo/' + record.id);
  if (fs.existsSync(folder) && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
}

// No await between the final revision check, durable recovery marker and publication.
function publish(services, plan, undoId) {
  const dir = services.storage.DATA_DIR;
  const old = latest(dir);
  const undo = Boolean(undoId);
  if (undo && old?.id !== undoId) throw conflict('无此回滚版本，请刷新');
  if (!undo && old?.status === 'pending') throw conflict('上次导入中断，请先回滚恢复');
  const record = undo ? old : {
    id: randomUUID(), name: plan.result.bundle_name, time: Date.now(), status: 'pending',
    changes: plan.changes.map(({ bytes, ...entry }) => entry),
  };
  assertIdle(services, record.changes);
  if (!undo) for (const entry of plan.external || []) {
    const stat = fs.statSync(safeFile(dir, entry.path), { throwIfNoEntry: false });
    if (!stat || ['size','mtimeMs','ctimeMs'].some(k => stat[k] !== entry[k])) throw conflict('外部文件已变更 ' + entry.path);
  }
  if (!undo) for (const [rel, version] of plan.guards || []) {
    if (digest(read(dir, rel)) !== version) throw conflict('依赖文件已变更，请重新预览 ' + rel);
  }
  if (!undo && Date.now() > plan.expires) throw conflict('预览已过期，请重新选择文件');
  const before = [];
  const after = [];
  let size = 0;
  for (const [i, entry] of record.changes.entries()) {
    if (!/^(?:flows\/|history\/|custom-nodes\/|ui-graphs\/|knowledge\/|assets\/|user-data\/|(?:projects|auto-tasks|sidecars)\.json$)/.test(entry.path)) throw new Error('不支持回滚该路径');
    const bytes = read(dir, entry.path);
    const version = digest(bytes);
    const recovery = undo && record.status === 'pending' && version === entry.before;
    if (!recovery && version !== (undo ? entry.after : entry.before)) throw conflict('文件已变更，已阻止覆盖 ' + entry.path);
    size += bytes?.length || 0;
    // A crash can leave a mix of the old and new sets, each bounded separately.
    if (size > (record.status === 'pending' && undo ? limit * 2 : limit)) throw new Error('回滚数据超过容量上限，请分批导入');
    before.push(bytes);
    const next = undo ? (entry.before === null ? null : read(dir, backupPath(record.id, i))) : plan.changes[i].bytes;
    if (digest(next) !== (undo ? entry.before : entry.after)) throw new Error('版本校验失败 ' + entry.path);
    after.push(next);
  }
  const mark = item => replace(dir, pointer, item ? JSON.stringify(item) : null);
  if (!undo) {
    try {
      for (const [i, bytes] of before.entries()) if (bytes) replace(dir, backupPath(record.id, i), bytes);
    } catch (e) { removeBackups(dir, record); throw e; }
  }
  mark({ ...record, status: 'pending' });
  let n = 0;
  try {
    for (; n < after.length; n++) replace(dir, record.changes[n].path, after[n]);
    reload(services, record.changes);
    mark(undo ? null : { ...record, status: 'applied' });
  } catch (error) {
    while (n > 0) { n--; replace(dir, record.changes[n].path, before[n]); }
    reload(services, record.changes);
    mark(old);
    if (!undo) removeBackups(dir, record);
    throw error;
  }
  const warnings = [];
  try { removeBackups(dir, old); } catch (e) { warnings.push('旧备份未清理 ' + e.message); }
  return { id: record.id, changes: record.changes, warnings };
}

async function commit(services, plan, undoId) {
  const changes = plan?.changes || latest(services.storage.DATA_DIR)?.changes || [];
  const flows = changes.filter(c => c.path.startsWith('flows/')).map(c => path.basename(c.path, '.json')).sort();
  const locked = i => i < flows.length ? withFlowLock(flows[i], () => locked(i + 1)) : publish(services, plan, undoId);
  const outcome = await withFlowLock('bundle:change', () => locked(0));
  try { await emit(services, outcome.changes); }
  catch (e) { outcome.warnings.push('已写盘，刷新失败 ' + e.message); }
  return outcome;
}

function recoverInterruptedBundle(dataDir) {
  const marker = latest(dataDir);
  if (marker?.status !== 'pending') return;
  publish({ storage: { DATA_DIR: dataDir }, recoveringBeforeStartup: true }, null, marker.id);
  return marker.id;
}

module.exports = { digest, limit, read, safeFile, lastBundle, commit, conflict, recoverInterruptedBundle };
