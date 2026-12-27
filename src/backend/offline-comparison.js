'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isStopError } = require('../engine/primitives');
const { normalizeFlow } = require('../shared/flow');
const { revisionOf } = require('./flow-revision');
const { prepareProjection, projectFrame } = require('./offline-projection');

const MAX_FRAME = 6 * 1024 * 1024;
const MAX_TOTAL = 16 * 1024 * 1024;
const imagePrefix = /^data:image\/(?:png|jpeg);base64,/i;

// The native decoder allocates a 32-bit surface even for very small compressed
// images. Read only the PNG IHDR or JPEG frame header before calling it.
function checkDimensions(raw) {
  let width, height;
  if (raw.length >= 33 && raw.subarray(0, 16).toString('hex') === '89504e470d0a1a0a0000000d49484452') {
    width = raw.readUInt32BE(16);
    height = raw.readUInt32BE(20);
  } else if (raw[0] === 0xff && raw[1] === 0xd8) {
    let pos = 2;
    while (pos < raw.length && raw[pos] === 0xff) {
      while (raw[pos] === 0xff) pos++;
      const marker = raw[pos++];
      if (marker === 0xda || marker === 0xd9 || pos + 2 > raw.length) break;
      const size = raw.readUInt16BE(pos);
      if (size < 2 || pos + size > raw.length) break;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && size >= 8) {
        height = raw.readUInt16BE(pos + 3);
        width = raw.readUInt16BE(pos + 5);
        break;
      }
      pos += size;
    }
  }
  if (!width || !height) throw new Error('无法读取 PNG 或 JPEG 图片尺寸');
  if (width > 8192 || height > 8192 || width * height > 16777216) throw new Error('单张图片不能超过 1677 万像素，单边最多 8192 像素');
  return { width, height };
}

function validateRequest(args) {
  if (typeof args?.flow_id !== 'string' || !/^[\w-][\w.-]*$/.test(args.flow_id)) throw new Error('缺少有效 flow_id');
  if (typeof args.baseline_ts !== 'string' || !/^[\w-][\w.-]*$/.test(args.baseline_ts)) throw new Error('请选择历史快照 baseline_ts');
  if (args.node_id !== undefined && (typeof args.node_id !== 'string' || !args.node_id.trim())) throw new Error('node_id 应为非空字符串');
  if (!Array.isArray(args.samples) || !args.samples.length || args.samples.length > 8) throw new Error('请选择 1–8 张离线样本');
  for (const s of args.samples) {
    if (!s || typeof s !== 'object' || Object.keys(s).some(k => !['run_id', 'image_base64', 'label', 'expected_match'].includes(k))) {
      throw new Error('样本只支持 run_id 或 image_base64，另可填写 label 与 expected_match');
    }
    if ((s.run_id !== undefined) === (s.image_base64 !== undefined)) throw new Error('run_id 和 image_base64 只能选择一项');
    if (s.run_id !== undefined && (typeof s.run_id !== 'string' || !/^run_[\w-]+$/.test(s.run_id))) throw new Error('无效的运行编号');
    if (s.image_base64 !== undefined && (typeof s.image_base64 !== 'string' || !s.image_base64.replace(imagePrefix, '').trim())) throw new Error('图片数据为空');
    if (s.expected_match !== undefined && (!args.node_id || typeof s.expected_match !== 'boolean')) throw new Error('标注 expected_match 需要指定 node_id 并使用布尔值');
  }
}

async function readSample(storage, flowId, sample) {
  let raw;
  if (sample.run_id) {
    const dir = path.join(storage.DATA_DIR, 'runs', sample.run_id);
    const report = JSON.parse(await fs.readFile(path.join(dir, 'report.json'), 'utf8'));
    if (report.run_id !== sample.run_id || report.flow_id !== flowId || !['failed', 'error'].includes(report.status) || report.dry_run) {
      throw new Error('只能选择本流程的实跑失败帧');
    }
    const file = path.join(dir, 'error_frame.jpg');
    if ((await fs.stat(file)).size > MAX_FRAME) throw new Error('失败截图超过 6 MiB');
    raw = await fs.readFile(file);
  } else {
    const base64 = sample.image_base64.replace(imagePrefix, '').trim();
    if (base64.length > MAX_FRAME * 4 / 3 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw new Error('图片编码无效或超过 6 MiB');
    raw = Buffer.from(base64, 'base64');
  }
  checkDimensions(raw);
  return raw;
}

async function evaluate(plan, sample, runner) {
  if (!plan.checks.length) return { nodes: [], error: '没有可判定的静态条件' };
  try {
    // Deliberately use only the offline API, with a fixed image and no target,
    // file path, control script or live-capture fallback.
    const result = await runner.testVisionOffline({ ...plan.target, samples: [sample], checks: plan.checks });
    const row = result.samples?.[0];
    if (!row?.ok || row.checks_evaluated !== plan.checks.length) throw new Error(row?.error || result.error || '未返回全部检查结果');
    return { nodes: projectFrame(plan, row.scan), image_size: row.image_size, elapsed_ms: row.elapsed_ms };
  } catch (e) {
    if (isStopError(e)) throw e;
    return { nodes: [], error: e.message };
  }
}

function differences(a, b) {
  const left = new Map(a.nodes.map(n => [n.id, n]));
  const right = new Map(b.nodes.map(n => [n.id, n]));
  return [...new Set([...left.keys(), ...right.keys()])].map(id => {
    const baseline = left.get(id) || null, current = right.get(id) || null;
    const fields = baseline && current
      ? ['type', 'conditions', 'branch', 'actions'].filter(key => JSON.stringify(baseline[key]) !== JSON.stringify(current[key]))
      : ['missing'];
    return { id, baseline, current, fields };
  });
}

function scores(samples, key) {
  const labeled = samples.filter(s => s.expected_match !== undefined);
  const valid = labeled.filter(s => typeof s[key]?.nodes[0]?.matched === 'boolean');
  const wrong = valid.filter(s => s[key].nodes[0].matched !== s.expected_match);
  return {
    labeled: labeled.length, evaluated: valid.length, missing: labeled.length - valid.length,
    correct: valid.length - wrong.length, false_positives: wrong.filter(s => !s.expected_match).length,
    false_negatives: wrong.filter(s => s.expected_match).length,
  };
}

async function compareFlowOffline({ storage, runner }, args) {
  validateRequest(args);
  const { flow_id: flowId, baseline_ts: ts, samples, node_id: nodeId } = args;
  const current = await storage.loadFlow(flowId);
  if (!current) throw new Error('找不到当前任务流');
  const saved = JSON.parse(await fs.readFile(path.join(storage.HISTORY_DIR, flowId, ts + '.json'), 'utf8'));
  const baseline = normalizeFlow(saved.flow || saved);
  if (baseline.id !== flowId || (saved.ts && saved.ts !== ts)) throw new Error('快照与当前任务流不匹配');
  const previous = prepareProjection(baseline, nodeId);
  const latest = prepareProjection(current, nodeId);
  const rows = [];
  let total = 0;
  const deadline = Date.now() + 60000;
  for (const [i, s] of samples.entries()) {
    const row = { label: String(s.label || s.run_id || '样本 ' + (i + 1)).slice(0, 100), expected_match: s.expected_match };
    rows.push(row);
    try {
      if (Date.now() > deadline) throw new Error('超出本批回放时间预算，请减少样本或节点数量');
      const raw = await readSample(storage, flowId, s);
      total += raw.length;
      if (total > MAX_TOTAL) throw new Error('样本总量超过 16 MiB');
      row.image_sha256 = createHash('sha256').update(raw).digest('hex');
      const sample = { image_base64: raw.toString('base64') };
      row.baseline = await evaluate(previous, sample, runner);
      row.current = await evaluate(latest, sample, runner);
      row.differences = differences(row.baseline, row.current);
      row.comparable = row.differences.some(d => d.baseline && d.current);
      if (!row.comparable) row.error = '两个版本没有共同完成判定的节点';
    } catch (e) {
      if (isStopError(e)) throw e;
      row.error = e.code === 'ENOENT' ? '失败帧或报告缺失' : e.message;
      row.comparable = false;
    }
  }
  const comparable = rows.filter(r => r.comparable);
  const changes = comparable.flatMap(r => r.differences).filter(d => d.fields.length && d.current && d.baseline);
  const gaps = { baseline: previous.gaps, current: latest.gaps };
  return {
    ok: comparable.length > 0, flow_id: flowId, baseline_ts: ts,
    baseline_revision: revisionOf(baseline), current_revision: revisionOf(current), samples: rows, gaps,
    scope: '同一静态图像独立评估每个节点，仅预测直接分支和首帧拟动作。不会执行流程、脚本、输入或数据写入。无法证明流程可达性、时序、冷却或实机结果。历史截图可能压缩或缩放，两个版本使用当前模板素材。',
    summary: {
      total: rows.length, comparable: comparable.length, missing: rows.length - comparable.length,
      changed_nodes: changes.length, changed_branches: changes.filter(d => d.fields.includes('branch')).length,
      changed_actions: changes.filter(d => d.fields.includes('actions')).length,
      baseline: scores(rows, 'baseline'), current: scores(rows, 'current'),
    },
  };
}

module.exports = { compareFlowOffline, getImageDimensions: checkDimensions };
