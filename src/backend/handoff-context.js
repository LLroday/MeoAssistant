'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { revisionOf } = require('./flow-revision');

async function storedRun(storage, id) {
  if (!storage?.DATA_DIR || !/^run_[\w-]+$/.test(id)) return null;
  try {
    const file = path.join(storage.DATA_DIR, 'runs', id, 'report.json');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('报告过大或不可读');
    const r = JSON.parse(await fs.readFile(file, 'utf8'));
    if (r.run_id !== id) throw new Error('运行编号与报告不一致');
    return r;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// Deliberately avoid forwarding raw logs, parameters, captures and per-device paths.
async function handoffContext({ storage, runner, instanceId }, flowId) {
  const base = { ok: true, instance_id: instanceId,
    capabilities: { background_click_probe: runner?.supportsBackgroundClickProbe === true } };
  if (!flowId) return base;
  const flow = await storage.loadFlow(flowId);
  if (!flow || flow.id !== flowId) throw new Error('没有找到指定的任务流');
  const revision = revisionOf(flow);
  const runs = new Map();
  let unreadable = 0;
  let truncated = false;
  if (storage.DATA_DIR) {
    let items;
    try { items = await fs.readdir(path.join(storage.DATA_DIR, 'runs'), { withFileTypes: true }); }
    catch (e) { if (e.code !== 'ENOENT') throw e; items = []; }
    const sorted = items.filter(t => t.isDirectory() && /^run_\d+_\d+$/.test(t.name)).sort((a,b) => b.name.localeCompare(a.name, 'en', { numeric: true }));
    truncated = sorted.length > 100;
    for (const d of sorted.slice(0, 100)) {
      try {
        const r = await storedRun(storage, d.name);
        if (r?.flow_id === flowId && r.dry_run === false) runs.set(r.run_id, r);
        if (r?.flow_id === flowId && r.dry_run === false && r.flow_revision === revision && r.status === 'success' && r.acceptance?.status === 'passed') break;
      } catch { unreadable++; }
    }
  }
  for (const r of runner?.listRuns?.(100) || []) {
    if (r.flow_id === flowId && r.dry_run === false) runs.set(r.run_id, r);
  }
  const list = [...runs.values()].sort((a,b) => b.started_at - a.started_at);
  const latest = list[0];
  const matched = list.find(r => r.flow_revision === revision && r.finished_at && r.status === 'success' && r.acceptance?.status === 'passed');
  const spec = flow.spec || {};
  const outstanding = [];
  if (!spec.user_goal) outstanding.push('待明确本次目标');
  if (!spec.acceptance_rules?.length) outstanding.push('缺少可检查的验收规则');
  if (!matched) outstanding.push('未找到与当前流程修订匹配的通过证据');
  if (latest && latest.flow_revision !== revision) outstanding.push('最近实跑版本与当前流程不同');
  const same = latest?.flow_revision === revision;
  if (same) for (const c of latest.acceptance?.checks || []) if (c.status !== 'passed') outstanding.push(c.label + ' · ' + c.status);
  const next = !spec.user_goal || !spec.acceptance_rules?.length ? '先确认目标和验收条件，补全 set_flow_spec'
    : !same ? '先 validate_flow，再用已知正负样本检查改动'
    : !latest.finished_at ? '查看现有运行状态，禁止重复启动'
    : latest.acceptance?.status === 'pending' ? '请用户在运行报告中核实待验收项'
    : latest.run_id === matched?.run_id ? '核对本次参数、目标对象与通过凭据的适用范围'
    : '先读取最近运行报告，定位第一项失败证据并在离线样本上复测';
  const summary = r => r ? {
    run_id: r.run_id, status: r.status, finished_at: r.finished_at,
    revision_match: r.flow_revision === revision, acceptance: r.acceptance?.status || 'unchecked',
    checks: (r.acceptance?.checks || []).map(({ id, label, status, type }) => ({ id, label, status, type })),
  } : null;
  return { ...base, flow_id: flowId, revision, goal: spec.user_goal, constraints: spec.non_negotiables || [],
    criteria: spec.acceptance_criteria || [], outstanding, latest_real_run: summary(latest), last_passed: summary(matched),
    next_check: next, search: { latest_limit: 100, truncated, unreadable, scope: '仅比对任务流修订，参数、依赖版本和现场对象仍需核实' } };
}

module.exports = { handoffContext, storedRun };
