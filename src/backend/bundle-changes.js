'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { createStorage } = require('./storage');
const { createProjectStore } = require('./projects');
const { createCustomNodeStore } = require('./custom-nodes');
const { createAutoTaskManager } = require('./auto-tasks');
const { createSidecarStore } = require('./sidecars');
const { createUiGraphStore } = require('./ui-graphs');
const { importBundle, normalizeRelDataPath } = require('./bundles');
const { digest, limit, read, safeFile, commit, conflict, lastBundle } = require('./bundle-journal');
const { runBundleEnvCheck } = require('./bundle-env-check');

const previews = new WeakMap();
const ttl = 5 * 60 * 1000;
const bad = message => Object.assign(new Error(message), { status: 400 });
function validEncoded(input) {
  if (typeof input !== 'string') return false;
  const raw = input.replace(/^data:[^;]+;base64,/, '').replace(/\s/g, '');
  return raw.length > 0 && Buffer.from(raw, 'base64').toString('base64') === raw;
}
const fields = {
  flows: 'id', auto_tasks: 'id', custom_nodes: 'type', assets: 'name',
  sidecars: 'id', data_files: 'path', knowledge: 'title', ui_graphs: 'id',
};

function normalize(doc) {
  const light = doc?.format === 'meo-auto-task' || (!doc?.format && doc?.task && !doc?.flows);
  const bundle = light ? {
    format: 'meo-flow-bundle', name: doc.task?.name,
    auto_tasks: [doc.task, ...(doc.child_tasks || [])],
  } : doc;
  if (bundle?.format !== 'meo-flow-bundle') throw bad('请选择有效的任务流包或自动任务包');
  let count = 0;
  for (const [key, field] of Object.entries(fields)) {
    if (bundle[key] === undefined) continue;
    if (!Array.isArray(bundle[key])) throw bad(key + ' 必须是数组');
    const used = new Set();
    for (const item of bundle[key]) {
      const id = key === 'ui_graphs' ? (item?.graph || item)?.id : item?.[field];
      if (typeof id !== 'string' || !id.trim()) throw bad(key + ' 缺少 ' + field);
      const k = String(key === 'knowledge' ? item.id || count : id).toLowerCase();
      if (used.has(k)) throw bad(key + ' 重复 ' + id);
      used.add(k);
      if (key === 'flows' && (!/^[a-zA-Z0-9_.-]+$/.test(id) || id.includes('..') || id === '.')) throw bad('流程 ID 无效');
      if (key === 'assets' && !validEncoded(item.base64)) throw bad('素材内容无效 ' + id);
      if (key === 'data_files' && (typeof item.content !== 'string' || !['utf8','base64'].includes(item.encoding)
          || (item.encoding === 'base64' && (!validEncoded(item.content) || item.content.startsWith('data:'))))) {
        throw bad('缺少数据或编码无效 ' + id);
      }
      if (key === 'data_files' && (!normalizeRelDataPath(id).startsWith('user-data/') || normalizeRelDataPath(id) !== id)) throw bad('升级仅支持 user-data/ 下的数据文件 ' + id);
      if (key === 'ui_graphs' && item.ref_files) {
        for (const [name, b64] of Object.entries(item.ref_files)) {
          if (!/^[^\\/:]+$/.test(name) || name.includes('..') || !validEncoded(b64)) throw bad('图谱参考图无效');
        }
      }
      if (++count > 5000) throw bad('资源超过 5000 项，请分批导入');
    }
  }
  if (!count && !bundle.project) throw bad('包内没有可导入的内容');
  return bundle;
}

function *files(dir, prefix = '') {
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    if (entry.isDirectory()) yield *files(dir, prefix + entry.name + '/');
    else if (entry.isFile()) yield prefix + entry.name;
    else throw bad('暂存目录含非普通文件');
  }
}

// Seed only the metadata and exact flow records used by the ordinary importer.
// No live store writes, node registration, boot ticks or service launch during preview.
async function prepare(services, doc, work) {
  const dir = services.storage.DATA_DIR;
  const bundle = normalize(doc);
  const versions = new Map();
  let total = 0;
  function seed(rel) {
    if (versions.has(rel)) return;
    const bytes = read(dir, rel);
    versions.set(rel, digest(bytes));
    if (!bytes) return;
    total += bytes.length;
    if (total > limit) throw bad('原始数据超过 160 MB，请分批处理');
    if (rel.endsWith('.json')) JSON.parse(bytes.toString());
    const copy = safeFile(work, rel);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, bytes);
  }
  function seedJson(folder) {
    const base = safeFile(dir, folder);
    if (!fs.existsSync(base)) return;
    for (const name of fs.readdirSync(base)) if (name.endsWith('.json')) seed(folder + '/' + name);
  }
  seed('projects.json');
  if (bundle.auto_tasks?.length || bundle.flows?.length) {
    seed('auto-tasks.json');
    if (services.autoTaskManager) {
      const snap = services.autoTaskManager.getSnapshot();
      if (snap.storage_error || snap.active_executions.length) throw conflict('请先停止自动任务或修复存储异常');
      // Preserve effective next-run times. Boot recalculation can differ from the last disk save.
      if (bundle.auto_tasks?.length) fs.writeFileSync(path.join(work, 'auto-tasks.json'), JSON.stringify({ tasks: snap.tasks }));
    }
  }
  if (bundle.assets?.length) seed('assets/.meta.json');
  if (bundle.sidecars?.length) seed('sidecars.json');
  if (bundle.knowledge?.length || bundle.project) seedJson('knowledge');
  if (bundle.map_meta) seed('user-data/maps/maps.meta.json');
  for (const item of bundle.flows || []) seed('flows/' + item.id + '.json');
  if (bundle.flows?.length || bundle.custom_nodes?.length) seedJson('custom-nodes');

  const projectStore = createProjectStore(work);
  const storage = createStorage(work, { projectStore });
  storage.ensureDirs();
  const localList = storage.listFlows;
  const localLoad = storage.loadFlow;
  const localAssets = storage.listAssets;
  const current = await services.storage.listFlows();
  const assets = await services.storage.listAssets();
  storage.listFlows = async () => [...current, ...await localList()];
  storage.loadFlow = async id => (await localLoad(id)) || services.storage.loadFlow(id);
  storage.listAssets = async () => [...assets, ...await localAssets()];
  const autoTaskManager = createAutoTaskManager({
    dataDir: work, storage, runner: {}, autoStartTick: false, stagingImport: true,
    childSessionManager: services.childSession, configStore: services.configStore,
  });
  try {
    const customNodeStore = createCustomNodeStore(work, { register: false });
    const result = await importBundle({
      dataDir: work, storage, projectStore, autoTaskManager,
      customNodeStore,
      sidecarStore: createSidecarStore({ dataDir: work }), uiGraphStore: createUiGraphStore(work),
    }, { ...bundle, external_files: [] }, { conflict: 'upgrade_preserve_user', disableAutoTaskTriggers: true });
    const failures = result.warnings.filter(m => /失败|非法|越权/.test(m));
    if (failures.length) throw bad(failures.join('\n'));
    const { validate } = require('../shared/validation');
    const { customNodeMeta } = require('../shared/nodes/_define');
    const customNodes = new Map(customNodeStore.list().map(def => [def.type, customNodeMeta(def)]));
    const images = new Set((await storage.listAssets()).map(a => a.name));
    const ids = new Set((await storage.listFlows()).map(f => f.id));
    for (const id of result.imported.flows) {
      const flow = await storage.loadFlow(id);
      const checked = validate(flow, { customNodes, assetExists: name => images.has(name), flowExists: fid => ids.has(fid) });
      if (!checked.ok) result.dependency_warnings.push(...checked.errors.map(msg => id + ' · ' + msg));
    }
    const external = [];
    for (const item of bundle.external_files || []) {
      const clean = normalizeRelDataPath(item.path);
      const file = clean.startsWith('user-data/') && safeFile(dir, clean);
      const stat = file && fs.statSync(file, { throwIfNoEntry: false });
      let valid = stat && stat.isFile() && stat.size === item.size && /^[a-f0-9]{64}$/.test(item.sha256 || '');
      if (valid) {
        const hash = createHash('sha256');
        for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
        valid = hash.digest('hex') === item.sha256;
      }
      if (!valid) {
        result.missing_external_files.push({ path: item.path, size: item.size });
        result.warnings.push('外部数据缺失或校验失败 ' + item.path);
      } else external.push({ path: clean, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
    }
    for (const task of bundle.auto_tasks || []) {
      for (const step of task.steps || []) {
        if (step.flow_id && !current.some(f => f.id === step.flow_id) && !result.imported.flows.includes(step.flow_id)) {
          result.dependency_warnings.push('队列引用缺失的流程 ' + step.flow_id);
        }
      }
    }
    result.trigger_review = [];
    const affected = new Set(result.imported.auto_tasks);
    const all = autoTaskManager.list();
    let prior;
    do {
      prior = affected.size;
      for (const task of all) if (task.steps.some(s => affected.has(s.auto_task_id) || result.imported.flows.includes(s.flow_id))) affected.add(task.id);
    } while (affected.size !== prior);
    for (const id of affected) {
      const task = autoTaskManager.get(id);
      const preview = await autoTaskManager.preview(id);
      if (task.enabled && preview.issues.length) result.dependency_warnings.push(task.name + ' 存在未解决的队列问题，请先停用该调度并检查执行清单');
      if (task.steps.some(s => s.type === 'auto_task' && !autoTaskManager.get(s.auto_task_id))) {
        result.dependency_warnings.push(task.name + ' 缺少子队列');
      }
      result.trigger_review.push({
        id, name: task.name, enabled: task.enabled, trigger: task.trigger.type,
        next_run_at: task.state.next_run_at, stale: preview.stale, issues: preview.issues,
      });
    }
    if (services.runner) {
      const report = await runBundleEnvCheck({
        storage, projectStore, autoTaskManager, runner: services.runner, childSession: services.childSession,
      }, { projectId: result.project_id, flowIds: result.imported.flows, autoTaskIds: result.imported.auto_tasks, importResult: result });
      result.preflight = report.checks.filter(c => c.id !== 'bundle_integrity').map(({ id, title, status, summary }) => ({ id, title, status, summary }));
    }
    const changes = [];
    const diffs = [];
    total = 0;
    for (const rel of files(work)) {
      const bytes = read(work, rel);
      const original = read(dir, rel);
      const before = digest(original);
      const after = digest(bytes);
      if (versions.has(rel) && versions.get(rel) !== before) throw conflict('预览期间文件变化 ' + rel);
      if (after === before) continue;
      if (rel.startsWith('history/') && original) throw conflict('历史版本重名，请重新预览');
      total += bytes.length;
      if (total > limit || changes.length >= 10000) throw bad('包过大，请拆分后导入');
      const action = original ? 'update' : 'add';
      const entry = { path: rel, action, size: bytes.length };
      if (original && rel.startsWith('flows/')) {
        const old = JSON.parse(original);
        const next = JSON.parse(bytes);
        entry.fields = [...new Set([...Object.keys(old), ...Object.keys(next)])]
          .filter(k => k !== 'updated_at' && JSON.stringify(old[k]) !== JSON.stringify(next[k]));
      }
      changes.push({ ...entry, before, after, bytes });
      diffs.push(entry);
    }
    const blocked = !result.engine_compatible || result.missing_external_files.length > 0 || result.dependency_warnings.length > 0 || !changes.length;
    for (const change of changes) versions.delete(change.path);
    return { result, changes, diffs, guards: versions, external, blocked, expires: Date.now() + ttl, id: randomUUID() };
  } finally { autoTaskManager.shutdown(); }
}

async function previewBundle(services, bundle) {
  const work = fs.mkdtempSync(path.join(services.storage.DATA_DIR, '.bundle-work-'));
  try {
    const plan = await prepare(services, bundle, work);
    const previous = previews.get(services.storage);
    if (previous) clearTimeout(previous.timer);
    plan.timer = setTimeout(() => previews.delete(services.storage), ttl);
    plan.timer.unref?.();
    previews.set(services.storage, plan);
    return { ...plan.result, preview_id: plan.id, expires: plan.expires, changes: plan.diffs, blocked: plan.blocked };
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
}

async function applyBundle(services, previewId) {
  const plan = previews.get(services.storage);
  if (!plan || !previewId || plan.id !== previewId || Date.now() > plan.expires) throw conflict('请重新预览资源包');
  if (plan.blocked) throw conflict('没有变更或存在未解决的依赖');
  clearTimeout(plan.timer);
  previews.delete(services.storage);
  const { id, warnings } = await commit(services, plan);
  const result = plan.result;
  result.warnings.push(...warnings);
  try {
    if (services.runner) result.env_check = await runBundleEnvCheck(services, {
      projectId: result.project_id, flowIds: result.imported.flows, autoTaskIds: result.imported.auto_tasks, importResult: result,
    });
  } catch (e) { result.warnings.push('环境检查未能完成 ' + e.message); }
  return { ...result, rollback_id: id };
}

async function undoBundle(services, rollbackId) {
  if (!rollbackId) throw bad('请指定待回滚版本');
  const { warnings } = await commit(services, null, rollbackId);
  return { ok: true, warnings, rolled_back: rollbackId };
}

module.exports = { previewBundle, applyBundle, lastBundle, undoBundle };
