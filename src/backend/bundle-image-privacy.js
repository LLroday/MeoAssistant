'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { getImageDimensions } = require('./offline-comparison');
const { maskJpeg } = require('./bundle-image-privacy-jpeg');
const { maskPng } = require('./bundle-image-privacy-png');

const digest = b => createHash('sha256').update(b).digest('hex');
const maxFile = 2 * 1024 * 1024; // Same limit as exportProjectGraphs.

function checkRects(rects) {
  if (!Array.isArray(rects) || !rects.length || rects.length > 128) throw new Error('每张图片应指定 1 至 128 个遮挡矩形');
  for (const r of rects) {
    if (!Array.isArray(r) || r.length !== 4 || !r.every(n => Number.isFinite(n) && n >= 0 && n <= 1)
        || r[2] <= r[0] || r[3] <= r[1]) throw new Error('遮挡矩形应为 0 到 1 之间的 [左,上,右,下]，且不能空白或逆序');
  }
}

function maskBundleImage(bytes, rects) {
  checkRects(rects);
  if (!Buffer.isBuffer(bytes) || bytes.length > maxFile) throw new Error('遮挡仅支持 2 MiB 内的 PNG 或 JPEG 参考图');
  const size = getImageDimensions(bytes);
  const out = bytes[0] === 255 ? maskJpeg(bytes, rects) : maskPng(bytes, rects, size);
  if (out.length > maxFile) throw new Error('遮挡后的参考图超过 2 MiB，无法保证二次导出完整');
  return out;
}

function checkedMatrix(result) {
  const e = result?.offline_eval;
  if (!result?.structural?.ok || !e?.requested || !e.complete || e.invalid_refs || !e.planned_refs ||
      e.evaluated_refs !== e.planned_refs || e.matrix?.length !== e.planned_refs) {
    const failed = e?.matrix?.find(r => r.status !== 'evaluated');
    const detail = failed ? '，请复核 ' + failed.expected_screen + ' / ' + failed.ref_id : '';
    throw new Error('遮挡前后均需完整的离线评测，请检查图谱、参考图覆盖与识别服务' + detail);
  }
  return e.matrix;
}

// Compare per-reference winners and false positive sets, not just the totals.
// A preexisting miss is not caused by the mask and may be left unchanged.
function compareGraphEvaluation(before, after) {
  const old = checkedMatrix(before), next = checkedMatrix(after);
  if (old.length !== next.length) throw new Error('遮挡前后样本数不一致');
  const report = { evaluated_refs: old.length, before_misses: 0, after_misses: 0,
    before_collisions: 0, after_collisions: 0, regressions: [], changed: [] };
  for (let i = 0; i < old.length; i++) {
    const a = old[i], b = next[i], id = a.expected_screen;
    if (!id || a.expected_screen !== b.expected_screen || !a.ref_id || a.ref_id !== b.ref_id) throw new Error('遮挡前后样本标识不一致');
    for (const [key, row] of [['before',a], ['after',b]]) {
      if (row.status !== 'evaluated' || !Array.isArray(row.matched_screens) ||
          row.self_hit !== row.matched_screens.includes(id) || (row.winner || 'unknown') !== (row.matched_screens[0] || 'unknown')) {
        throw new Error('参考图评测结果无效');
      }
      if (!row.self_hit) report[key + '_misses']++;
      report[key + '_collisions'] += row.matched_screens.filter(s => s !== id).length;
    }
    const reasons = [];
    if (a.self_hit && !b.self_hit) reasons.push('新增漏判');
    if (b.matched_screens.some(x => x !== id && !a.matched_screens.includes(x))) reasons.push('新增误判');
    if (b.winner !== a.winner && b.matched_screens.length && b.winner !== id) reasons.push('首选识别错误');
    if (reasons.length) report.regressions.push({ screen_id: id, ref_id: a.ref_id, reasons });
    if (JSON.stringify(a.matched_screens) !== JSON.stringify(b.matched_screens)) {
      report.changed.push({ screen_id: id, ref_id: a.ref_id, before: a.matched_screens, after: b.matched_screens });
    }
  }
  return report;
}

function reviewedPlan(masks) {
  if (!Array.isArray(masks)) throw new Error('遮挡计划必须是数组');
  const plan = new Map();
  for (const row of masks) {
    if (typeof row?.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(row.sha256) ||
        Object.keys(row).some(k => !['sha256','rects'].includes(k))) throw new Error('遮挡计划只允许 sha256 和 rects');
    const sha = row.sha256.toLowerCase();
    if (plan.has(sha)) throw new Error('遮挡计划包含重复的图片摘要，请合并矩形');
    checkRects(row.rects);
    plan.set(sha, row.rects);
  }
  return plan;
}

async function evaluatePair(runner, graph, before, after, deadline) {
  // Both snapshots come from the candidate bundle. File names are generated
  // locally. The resolver can never fall through to the live project library.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-bundle-eval-'));
  try {
    let serial = 0;
    const evaluate = async files => {
      const staged = new Map();
      for (const [file, base64] of Object.entries(files)) {
        const name = path.join(dir, String(++serial) + path.extname(file));
        fs.writeFileSync(name, base64, { encoding: 'base64', flag: 'wx', mode: 0o600 });
        staged.set(file, name);
      }
      return runner.validateUiGraph({
        graphId: graph.id, project: graph.project, graphOverride: graph, runOfflineEval: true, deadline,
      }, file => staged.get(file));
    };
    const baseline = await evaluate(before);
    checkedMatrix(baseline);
    const result = compareGraphEvaluation(baseline, await evaluate(after));
    const expected = Object.values(graph.screens).reduce((n, screen) => n + (screen.refs?.length || 0), 0);
    if (result.evaluated_refs !== expected) throw new Error('离线评测未覆盖所有待导出的参考图');
    const first = result.regressions[0];
    if (first) throw new Error('遮挡影响界面识别，已拦截导出。' + graph.id + ' / ' + first.screen_id +
      ' / ' + first.ref_id + ' ' + first.reasons.join('、') + '，共 ' + result.regressions.length + ' 份退化，请调整遮挡区域');
    return { graph_id: graph.id, ...result };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function applyBundleImageMasks(bundle, masks, { runner } = {}) {
  const plan = reviewedPlan(masks), patches = [], replacements = new Map();
  const report = { images: 0, masked: 0, graphs: [] };
  if (!plan.size) return report;
  if (typeof runner?.validateUiGraph !== 'function') throw new Error('缺少遮挡后离线评测服务');
  for (const item of [...(bundle.assets || []), ...(bundle.data_files || []).filter(d => d.encoding === 'base64')]) {
    if (plan.has(digest(Buffer.from(item.base64 || item.content || '', 'base64')))) {
      throw new Error('参考图同时用作识别素材或数据，遮挡前请先拆分资源');
    }
  }
  for (const entry of bundle.ui_graphs || []) {
    const { graph, ref_files: files = {} } = entry;
    const required = new Set(Object.values(graph.screens).flatMap(screen => (screen.refs || []).map(ref => ref.file)));
    const candidate = { ...files };
    if (required.size !== Object.keys(files).length) throw new Error('图谱存在缺失或未引用的参考图');
    let changed = false, total = 0;
    for (const file of required) {
      if (typeof file !== 'string' || !/^[^\\/:*?"<>|\0]+\.(?:png|jpe?g|webp)$/i.test(file) ||
          file.includes('..') || !Object.hasOwn(files,file)) throw new Error('图谱缺图或参考图文件名无效');
      const raw = files[file];
      if (typeof raw !== 'string' || !raw || raw.length > 4 * Math.ceil(maxFile / 3)) throw new Error('参考图缺失或超过 2 MiB');
      const bytes = Buffer.from(raw, 'base64');
      if (bytes.length > maxFile || bytes.toString('base64') !== raw) throw new Error('无效的参考图数据');
      total += bytes.length;
      const hash = digest(bytes);
      report.images++;
      if (!plan.has(hash)) continue;
      if (!replacements.has(hash)) replacements.set(hash, maskBundleImage(bytes, plan.get(hash)).toString('base64'));
      candidate[file] = replacements.get(hash);
      report.masked++;
      changed = true;
    }
    if (changed) {
      if (total > 64 * 1024 * 1024) throw new Error('单张图谱离线评测图片总量不能超过 64 MiB');
      patches.push({ entry, files, candidate });
    }
  }
  if (plan.size !== replacements.size) throw new Error('部分遮挡对象已变化或丢失，请重新预览');
  const deadline = Date.now() + 120000;
  for (const { entry, files, candidate } of patches) {
    report.graphs.push(await evaluatePair(runner, entry.graph, files, candidate, deadline));
  }
  for (const { entry, candidate } of patches) entry.ref_files = candidate;
  return report;
}

module.exports = { getImageDimensions, maskBundleImage, applyBundleImageMasks, compareGraphEvaluation };
