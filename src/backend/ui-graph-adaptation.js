'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { revisionOf } = require('./flow-revision');
const { translateUiGraph } = require('./ui-graph-translation');
const { affectedUiFlows } = require('./ui-graph-references');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validSlug = value => typeof value === 'string' && /^[\w-][\w.-]{0,63}$/.test(value) && !value.includes('..');
const restoreName = /^[0-9a-f-]{36}$/;

function conflict() {
  throw Object.assign(new Error('图谱、样本或校准内容已变化，请重新预览，未覆盖现有数据'), { status: 409 });
}

function scope(graph, targets) {
  const result = structuredClone(graph);
  const selected = new Map(targets.map(t => [t.screen_id, t.ref_id]));
  for (const screen of Object.values(result.screens)) {
    if (selected.has(screen.id)) screen.refs = screen.refs.filter(ref => ref.id === selected.get(screen.id));
    for (const item of ['all', 'any', 'not'].flatMap(k => screen.detect?.[k] || [])) {
      if (item.kind === 'cursor_state' && item.expectShowing !== undefined) {
        throw new Error(screen.id + ' 参考图不支持独立判断系统光标可见性');
      }
    }
  }
  return result;
}

function samplesFingerprint(store, graph) {
  const images = [];
  let bytes = 0;
  for (const screen of Object.values(graph.screens)) {
    for (const ref of screen.refs) {
      if (images.length >= 64) throw new Error('一次最多评测 64 张参考图，请拆分图谱');
      if (!/^[\w.-]+\.(?:jpe?g|png|webp)$/i.test(ref.file) || ref.file.includes('..')) throw new Error('无效的参考图文件名');
      const file = store.getRefFilePath(graph.project, graph.id, ref.file);
      if (!file || !fs.existsSync(file)) { images.push([ref.id, null]); continue; }
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024 || (bytes += stat.size) > 64 * 1024 * 1024) {
        throw new Error('仅支持常规参考图文件，单图最多 8 MiB，合计最多 64 MiB');
      }
      images.push([ref.id, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
    }
  }
  return digest(images);
}

function summarize(before, after, targets, evidence) {
  const selected = new Set(targets.map(t => t.screen_id));
  const problems = [...after.structural.errors], warnings = [...evidence.warnings, ...after.structural.warnings];
  const oldRows = before.offline_eval.matrix;
  const newRows = after.offline_eval.matrix;
  if (oldRows.length !== newRows.length || newRows.length < targets.length) throw new Error('离线评估没有返回完整样本');
  const rows = newRows.map((row, i) => {
    const old = oldRows[i];
    const id = row.expected_screen;
    if (old.ref_id !== row.ref_id || old.expected_screen !== id) throw new Error('新旧样本不对应');
    if (row.status !== 'evaluated' || old.status !== 'evaluated') {
      problems.push(id + ' · ' + (row.error || old.error || '无法评测参考图'));
    } else {
      if (selected.has(id) && !row.self_hit) problems.push(id + ' 的新参考图未命中校准后的识别条件');
      if (row.matched_screens.some(other => other !== id && (selected.has(other) || selected.has(id)))) {
        problems.push(id + ' 的参考图发生误命中，请调整识别特征');
      }
    }
    return { screen_id: id, ref_id: row.ref_id, selected: selected.has(id), before: old, after: row };
  });
  const negatives = rows.filter(row => !row.selected && row.after.status === 'evaluated').length;
  if (!negatives && selected.size === 1) warnings.push('缺少独立负例，无法估计误报率');
  if (after.offline_eval.uncovered_screens.length) warnings.push('缺少参考图 ' + after.offline_eval.uncovered_screens.join('、'));
  return {
    rows, problems: [...new Set(problems)], warnings, negatives,
    before_collisions: before.offline_eval.collisions, after_collisions: after.offline_eval.collisions,
    before_misses: before.offline_eval.self_misses, after_misses: after.offline_eval.self_misses,
  };
}

function historyDir(store, graph) {
  return path.join(store.ROOT_DIR, '.adaptations', graph.project, graph.id);
}

function history(store, graph) {
  const dir = historyDir(store, graph);
  if (!fs.existsSync(dir)) return [];
  const current = revisionOf(graph);
  return fs.readdirSync(dir).filter(name => name.endsWith('.json') && restoreName.test(name.slice(0, -5))).map(name => {
    const { restore_id, created_at, after_revision, targets, dx, dy } = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    return { restore_id, created_at, targets, dx, dy, can_restore: current === after_revision };
  }).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

function restore(store, graph, restoreId) {
  if (typeof restoreId !== 'string' || !restoreName.test(restoreId)) throw new Error('缺少有效的 restore_id');
  const file = path.join(historyDir(store, graph), restoreId + '.json');
  if (!fs.existsSync(file)) throw new Error('当前图谱没有对应的恢复点');
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (snapshot.restore_id !== restoreId || snapshot.before.project !== graph.project || snapshot.before.id !== graph.id
    || revisionOf(snapshot.before) !== snapshot.before_revision || revisionOf(graph) !== snapshot.after_revision
    || samplesFingerprint(store, scope(graph, snapshot.targets)) !== snapshot.images) conflict();
  return store.save(graph.project, snapshot.before);
}

function commit(store, graph, candidate, args, images) {
  const dir = historyDir(store, graph);
  fs.mkdirSync(dir, { recursive: true });
  const restore_id = randomUUID();
  const record = {
    restore_id, created_at: new Date().toISOString(), images, targets: args.targets, dx: args.dx, dy: args.dy,
    before: graph, before_revision: revisionOf(graph), after_revision: revisionOf(candidate),
  };
  // The snapshot must be durable before the synchronous atomic graph replacement.
  // No await is allowed between the final revision check and the save.
  const file = path.join(dir, restore_id + '.json');
  fs.writeFileSync(file, JSON.stringify(record), { flag: 'wx', flush: true });
  if (JSON.parse(fs.readFileSync(file, 'utf8')).before_revision !== record.before_revision) throw new Error('校准恢复点写入失败');
  return { restore_id, graph: store.save(graph.project, candidate) };
}

async function adaptUiGraph({ uiGraphStore: store, runner, storage, broadcast }, args = {}) {
  const { project, graph_id: graphId, mode = 'preview' } = args;
  if (!store || !validSlug(project) || !validSlug(graphId)) throw new Error('需要实际存储位置的 project 和 graph_id');
  const fields = ['mode', 'project', 'graph_id'];
  if (mode === 'apply' || mode === 'preview') fields.push('dx', 'dy', 'include_actions', 'targets');
  if (mode === 'apply') fields.push('preview_token');
  if (mode === 'restore') fields.push('restore_id');
  for (const key of Object.keys(args)) if (!fields.includes(key)) throw new Error('未知适配字段 ' + key);
  const graph = store.get(project, graphId);
  if (!graph || graph.id !== graphId || graph.project !== project) throw new Error('找不到指定图谱');
  const changed = () => broadcast?.({ type: 'ui_graph_updated', project, graph_id: graphId, source: 'adaptation' });
  if (mode === 'history') return { ok: true, history: history(store, graph) };
  if (mode === 'restore') {
    const restored = restore(store, graph, args.restore_id);
    changed();
    return { ok: true, restored: true, graph: restored };
  }
  if (!['preview', 'apply'].includes(mode)) throw new Error('未知适配操作模式');
  if (mode === 'apply' && !/^[0-9a-f]{64}$/.test(args.preview_token || '')) throw new Error('请先预览并提供 preview_token');
  const { candidate, changes, warnings } = translateUiGraph(graph, args);
  const original = scope(graph, args.targets);
  const images = samplesFingerprint(store, original);
  const deadline = Date.now() + 60000;
  const evaluate = graphOverride => runner.validateUiGraph({
    project, graphId, graphOverride, strictReferenceSize: true, deadline, runOfflineEval: true,
  });
  const before = await evaluate(original);
  const after = await evaluate(scope(candidate, args.targets));
  const affected = await affectedUiFlows(storage, store, graph);
  const summary = summarize(before, after, args.targets, { warnings: warnings.concat(affected.warnings) });
  const current = store.get(project, graphId);
  if (!current || digest(current) !== digest(graph) || samplesFingerprint(store, original) !== images) conflict();
  const token = digest([graph, images, candidate, args.targets.map(t => [t.screen_id, t.ref_id]), args.include_actions ?? true, summary.rows, affected.items]);
  const can_apply = !summary.problems.length;
  const report = { ok: true, can_apply, changes, affected_flows: affected.items, ...summary };
  if (mode === 'preview') {
    const overlay = Object.fromEntries(args.targets.map(({ screen_id: id }) => {
      const screen = candidate.screens[id];
      return [id, {
        detect: screen.detect, dismiss: screen.dismiss,
        actions: candidate.edges.filter(e => e.from === id).map(e => ({ id: e.id, action: e.action })),
      }];
    }));
    return { ...report, overlay, shared_anchors: candidate.shared_anchors, preview_token: can_apply ? token : null };
  }
  if (token !== args.preview_token) conflict();
  if (!can_apply) throw new Error(summary.problems.join('，'));
  const saved = commit(store, graph, candidate, args, images);
  changed();
  return { ...report, ...saved, applied: true };
}

module.exports = { adaptUiGraph };
