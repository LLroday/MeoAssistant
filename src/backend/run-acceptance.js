'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { summarizeChecks, evaluateAcceptance } = require('../shared/acceptance');

// Count just the selected categories, independent of the rolling artifact history.
function createAcceptanceSnapshot(rules) {
  const counts = new Map();
  if (Array.isArray(rules) && rules.length <= 30) {
    for (const r of rules) if (r?.type === 'artifact') counts.set(r.kind || '', 0);
  }
  return { rules: structuredClone(rules), counts };
}

function trackArtifact(snapshot, kind) {
  if (!snapshot?.counts.size) return;
  for (const key of ['', kind]) {
    if (snapshot.counts.has(key)) snapshot.counts.set(key, snapshot.counts.get(key) + 1);
  }
}

function finishAcceptance(run) {
  const { record, acceptanceSnapshot: snapshot } = run;
  record.acceptance = evaluateAcceptance(snapshot?.rules, record, snapshot?.counts, run.runtime?.variables);
  return record.acceptance;
}

function createRunAcceptanceStore({ runs, resolveUserDataBase }) {
  function reportFile(runId) {
    if (typeof runId !== 'string' || !/^run_[A-Za-z0-9_-]{1,100}$/.test(runId)) return null;
    return path.join(resolveUserDataBase().baseDir, 'runs', runId, 'report.json');
  }

  function getRunAcceptance(runId) {
    const run = runs.get(runId);
    if (run) return run.record.acceptance;
    const file = reportFile(runId);
    if (!file || !fs.existsSync(file)) return null;
    const report = JSON.parse(fs.readFileSync(file, 'utf8'));
    return report.run_id === runId ? report.acceptance || null : null;
  }

  // Single synchronous read/modify/rename prevents concurrent UI submissions from
  // overwriting each other. A failed write must leave the in-memory result unchanged.
  function submitManualAcceptance(runId, body) {
    const file = reportFile(runId);
    const evidence = typeof body?.evidence === 'string' ? body.evidence.trim() : '';
    if (!file || typeof body?.rule_id !== 'string' || typeof body?.passed !== 'boolean' || !evidence || evidence.length > 500) {
      return { ok: false, code: 400, error: '请指定运行和人工验收项，选择通过或未通过，并填写 1–500 字的证据' };
    }
    const run = runs.get(runId);
    if (run && !run.finalized) return { ok: false, code: 409, error: '运行仍在收尾，请稍后重试' };
    if (!fs.existsSync(file)) return { ok: false, code: 404, error: '运行报告尚未保存或不存在' };
    const report = JSON.parse(fs.readFileSync(file, 'utf8'));
    const acceptance = report.acceptance;
    const check = acceptance?.checks?.find(c => c.id === body.rule_id);
    if (report.run_id !== runId || report.status !== 'success' || report.dry_run || report.replay ||
      check?.type !== 'manual' || check.status !== 'pending') {
      return { ok: false, code: 409, error: '只能核实本次成功实跑中待确认的人工项，请刷新运行报告' };
    }
    check.status = body.passed ? 'passed' : 'failed';
    check.evidence = evidence;
    check.reviewed_at = new Date().toISOString();
    acceptance.status = summarizeChecks(acceptance.checks);
    const tmp = file + '.tmp.' + process.pid + '.' + Date.now();
    try {
      fs.writeFileSync(tmp, JSON.stringify(report, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    if (run) run.record.acceptance = acceptance;
    return { ok: true, run_id: runId, acceptance };
  }

  return { getRunAcceptance, submitManualAcceptance };
}

module.exports = { createAcceptanceSnapshot, trackArtifact, finishAcceptance, createRunAcceptanceStore };
