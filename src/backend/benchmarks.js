'use strict';

/**
 * GAP-57: Universal Baseline Benchmark Store & A/B Comparison Engine.
 *
 * Strictly generic — stores objective baseline metrics (e.g. from human demonstration,
 * an app's built-in automation mode, or a previous flow run) and compares candidate runs
 * against baselines so real quality/speed gains are measured objectively rather than guessed.
 */

const fs = require('node:fs');
const path = require('node:path');
const { nowIso, newId } = require('../shared/util');

const VALID_SOURCES = new Set(['human_demo', 'builtin_auto', 'flow_run', 'manual']);

function createBenchmarkStore({ dataDir } = {}) {
  const filePath = path.join(path.resolve(dataDir || '.'), 'benchmarks.json');

  function loadAll() {
    if (!fs.existsSync(filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return Array.isArray(parsed?.benchmarks) ? parsed.benchmarks : (Array.isArray(parsed) ? parsed : []);
    } catch {
      return [];
    }
  }

  function saveAll(items) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ version: 1, benchmarks: items }, null, 2), 'utf8');
  }

  function list({ project = '', flow_id = '' } = {}) {
    const p = String(project || '').trim();
    const f = String(flow_id || '').trim();
    let items = loadAll();
    if (p) items = items.filter((b) => b.project === p);
    if (f) items = items.filter((b) => b.flow_id === f);
    return items.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  }

  function get(id) {
    const target = String(id || '').trim();
    if (!target) return null;
    return loadAll().find((b) => b.id === target) || null;
  }

  function save(payload = {}) {
    const items = loadAll();
    const label = String(payload.label || payload.name || '').trim();
    if (!label) throw new Error('基准记录缺少 label 名称');
    const src = String(payload.source || 'manual').trim().toLowerCase();
    const metrics = (payload.metrics && typeof payload.metrics === 'object' && !Array.isArray(payload.metrics))
      ? payload.metrics
      : {};
    const entry = {
      id: String(payload.id || '').trim() || newId('bm_'),
      project: String(payload.project || 'global').trim() || 'global',
      flow_id: String(payload.flow_id || '').trim(),
      label,
      source: VALID_SOURCES.has(src) ? src : 'manual',
      demo_id: String(payload.demo_id || '').trim(),
      run_id: String(payload.run_id || '').trim(),
      notes: String(payload.notes || '').trim(),
      metrics: {
        duration_sec: Number.isFinite(Number(metrics.duration_sec)) ? Number(metrics.duration_sec) : null,
        actions_per_min: Number.isFinite(Number(metrics.actions_per_min)) ? Number(metrics.actions_per_min) : null,
        efficacy_rate: Number.isFinite(Number(metrics.efficacy_rate)) ? Number(metrics.efficacy_rate) : null,
        ...metrics,
      },
      updated_at: nowIso(),
    };
    const idx = items.findIndex((b) => b.id === entry.id);
    if (idx >= 0) items[idx] = entry;
    else items.push(entry);
    saveAll(items);
    return entry;
  }

  function remove(id) {
    const target = String(id || '').trim();
    const items = loadAll();
    const next = items.filter((b) => b.id !== target);
    if (next.length === items.length) return false;
    saveAll(next);
    return true;
  }

  /**
   * Compare a candidate metrics object (or extracted from a run/demo) against a saved baseline.
   * For `duration_sec` and `damage_taken` / `error_count` lower is better; for `efficacy_rate`,
   * `score`, `throughput`, `actual_hz` higher is better.
   */
  function compare(baselineId, candidateMetrics = {}, opts = {}) {
    const base = get(baselineId);
    if (!base) return { ok: false, error: `找不到基准记录: ${baselineId}` };
    const lowerIsBetter = new Set(['duration_sec', 'elapsed_sec', 'damage_taken', 'errors', 'error_count', 'stalls', ...(Array.isArray(opts.lower_is_better) ? opts.lower_is_better : [])]);

    const bM = base.metrics || {};
    const cM = (candidateMetrics && typeof candidateMetrics === 'object') ? candidateMetrics : {};
    const allKeys = [...new Set([...Object.keys(bM), ...Object.keys(cM)])];

    const diffs = [];
    let betterCount = 0;
    let worseCount = 0;

    for (const k of allKeys) {
      if (['success', 'dry_run', 'acceptance_status'].includes(k)) continue;
      const bv = bM[k];
      const cv = cM[k];
      if (typeof bv !== 'number' || typeof cv !== 'number' || !Number.isFinite(bv) || !Number.isFinite(cv)) continue;
      if (['elapsed_sec', 'duration_sec'].includes(k) && (bv <= 0 || cv <= 0)) continue;
      const delta = Math.round((cv - bv) * 1000) / 1000;
      const pct = Math.abs(bv) > 1e-9 ? Math.round(((cv - bv) / Math.abs(bv)) * 1000) / 10 : null;
      const lowerGood = lowerIsBetter.has(k);
      let status = 'equal';
      if (Math.abs(delta) > 1e-6) {
        const improved = lowerGood ? (cv < bv) : (cv > bv);
        status = improved ? 'better' : 'worse';
        if (improved) betterCount += 1;
        else worseCount += 1;
      }
      diffs.push({
        metric: k,
        baseline: bv,
        candidate: cv,
        delta,
        delta_pct: pct,
        direction: lowerGood ? 'lower_is_better' : 'higher_is_better',
        status,
      });
    }

    // An interrupted task often looks deceptively fast. Retain the measurements
    // for diagnosis without claiming a win or a speedup for an unverified run.
    const baseline = { id: base.id, label: base.label, source: base.source, project: base.project };
    const blockers = [];
    const quality = diffs.some(d => ['score', 'efficacy_rate', 'throughput'].includes(d.metric));
    if (!diffs.length) blockers.push('没有双方共同的有效数值指标');
    for (const [label, metrics] of [['基准', bM], ['候选', cM]]) {
      if (metrics.dry_run) blockers.push(label + '为试运行');
      if (metrics.success !== undefined && metrics.success !== true) blockers.push(label + '未成功完成');
      if (metrics.acceptance_status !== undefined && metrics.acceptance_status !== 'passed') blockers.push(label + '缺少通过目标验收的证据');
      else if (!quality && metrics.success !== true && metrics.acceptance_status !== 'passed') blockers.push(label + '缺少完成状态或共同质量指标');
    }
    if (blockers.length) {
      return {
        ok: true, baseline, comparable: false, verdict: 'inconclusive', speedup_pct: null,
        better_metrics: 0, worse_metrics: 0, diffs: diffs.map(d => ({ ...d, status: 'unchecked' })),
        summary: blockers.join('；'), reasons: blockers,
      };
    }

    let verdict = 'comparable';
    if (betterCount > worseCount && worseCount === 0) verdict = 'outperforms';
    else if (worseCount > betterCount) verdict = 'behind_baseline';
    else if (betterCount > 0 && worseCount > 0) verdict = 'mixed';

    const durDiff = diffs.find((d) => d.metric === 'duration_sec');
    return {
      ok: true,
      baseline, comparable: true,
      verdict,
      better_metrics: betterCount,
      worse_metrics: worseCount,
      speedup_pct: durDiff && durDiff.delta_pct !== null ? Math.round(-durDiff.delta_pct * 10) / 10 : null,
      diffs,
      summary: `对比基准「${base.label}」(${base.source})：结论 ${verdict}（优于基准 ${betterCount} 项，落后 ${worseCount} 项）`,
    };
  }

  return {
    list,
    get,
    save,
    remove,
    compare,
    filePath,
  };
}

module.exports = {
  createBenchmarkStore,
  VALID_SOURCES,
};
