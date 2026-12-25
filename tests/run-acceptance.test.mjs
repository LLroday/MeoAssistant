import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { validateAcceptanceRules, evaluateAcceptance } = require('../src/shared/acceptance');
const { newFlow, normalizeFlowSpec, hasFlowSpec, addNode, addEdge } = require('../src/shared/flow');
const { createAcceptanceSnapshot, trackArtifact, finishAcceptance, createRunAcceptanceStore } = require('../src/backend/run-acceptance');
const { createLiveDebugManager } = require('../src/backend/live-debug');
const { createBenchmarkStore } = require('../src/backend/benchmarks');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { registerFlowRoutes } = require('../src/backend/routes/flows');
const { revisionOf } = require('../src/backend/flow-revision');
const wh = require('../src/engine/winhelper');

const variable = { id: 'count', label: '条目数', type: 'variable', variable: 'count', op: 'gte', value: 2 };
const artifact = { id: 'out', label: '有输出', type: 'artifact', kind: 'record', min_count: 2 };
const manual = { id: 'review', label: '核对条目', type: 'manual' };
const ok = { status: 'success', variables: { count: 3 } };

async function isolated(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-acceptance-'));
  try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('strict rule validation survives normalization and distinguishes no evidence', () => {
  assert.equal(hasFlowSpec({ acceptance_rules: [manual] }), true);
  assert.deepEqual(validateAcceptanceRules([variable, artifact, manual]), []);
  for (const invalid of [null, {}, [null], [manual, manual], [{ ...manual, typ: 'oops' }], [{ ...artifact, min_count: 0 }],
    [{ ...variable, op: 'oops' }], [{ ...variable, value: '2' }], [{ ...variable, value: Infinity }]]) {
    assert.ok(validateAcceptanceRules(normalizeFlowSpec({ acceptance_rules: invalid }).acceptance_rules).length);
    assert.equal(evaluateAcceptance(invalid, ok).status, 'failed');
  }
  for (const record of [{ ...ok, dry_run: true }, { ...ok, replay: true }, { ...ok, status: 'failed' }]) {
    assert.equal(evaluateAcceptance([variable], record).status, 'unchecked');
  }
  assert.equal(evaluateAcceptance([], ok).status, 'unchecked');
  assert.equal(evaluateAcceptance([variable], ok).status, 'passed');
  assert.equal(evaluateAcceptance([{ ...variable, op: 'ne', value: '5' }], ok).status, 'failed');
  assert.equal(evaluateAcceptance([variable], { ...ok, variables: {} }, new Map(), ok.variables).status, 'failed');
});

test('artifact totals include evicted entries and rules are frozen at launch', () => {
  const original = [{ ...artifact, min_count: 501 }, { id: 'all', type: 'artifact', label: '总数', min_count: 502 }];
  const acceptanceSnapshot = createAcceptanceSnapshot(original);
  original[0].kind = 'other';
  for (let i = 0; i < 501; i++) trackArtifact(acceptanceSnapshot, 'record');
  const run = { record: { ...ok }, acceptanceSnapshot };
  assert.equal(finishAcceptance(run).status, 'failed');
  trackArtifact(acceptanceSnapshot, 'other');
  assert.equal(finishAcceptance(run).status, 'passed');
  assert.equal(run.record.status, 'success');
});

test('spec edits reject malformed rules or stale revisions before saving', async () => {
  const flow = newFlow({ spec: { acceptance_rules: [manual] } });
  const handlers = [];
  registerFlowRoutes({ add(method, pattern, handler) {
    if (method === 'PUT' && pattern.test('/api/flows/selected/spec')) handlers.push(handler);
  } });
  assert.equal(handlers.length, 1);
  let writes = 0, result;
  const services = { broadcast() {}, storage: {
    loadFlow: async () => structuredClone(flow),
    saveFlow: async v => { writes++; return v; },
    validateFlow: async () => ({ ok: true }),
  } };
  const res = { writeHead: code => assert.equal(code, 200), end: text => { result = JSON.parse(text); } };
  const edit = body => handlers[0]({ services, res, body: async () => body }, [null, flow.id]);
  await assert.rejects(edit({ spec: { acceptance_rules: [manual, manual] } }), { status: 400 });
  await assert.rejects(edit({ spec: null }), { status: 400 });
  await assert.rejects(edit({ expected_revision: 'old', acceptance_rules: [] }), { status: 409 });
  assert.equal(writes, 0);
  await edit({ expected_revision: revisionOf(flow), spec: { user_goal: 'review' } });
  assert.equal(writes, 1);
  assert.deepEqual(result.spec.acceptance_rules, [manual]);
  assert.notEqual(result.revision, revisionOf(flow));
});

test('runner, watch and persisted report distinguish execution and one-time review', () => isolated(async dir => {
  const flow = newFlow({ spec: { acceptance_rules: [variable, manual] } });
  const set = addNode(flow, 'control.set_var', 0, 0, '', { name: 'count', value: 3 });
  const end = addNode(flow, 'control.end', 0, 0, '', { status: 'success' });
  addEdge(flow, flow.nodes[0].id, 'out', set.id, 'in');
  addEdge(flow, set.id, 'then', end.id, 'in');
  const storage = createStorage(dir);
  const saved = await storage.saveFlow(flow);
  const bad = await storage.validateFlow({ ...saved, spec: { acceptance_rules: [{ ...manual, typo: 1 }] } });
  assert.equal(bad.ok, false);
  const call = wh.call, calls = [];
  wh.call = async name => { calls.push(name); return {}; };
  let runner;
  try {
    runner = createRunner({ registerHotkeys: false, storage, configStore: { getSettings: () => ({}) } });
    const dry = await runner.start(flow.id, { dryRun: true });
    assert.equal((await runner.waitRun(dry.run_id)).acceptance.status, 'unchecked');
    const { run_id: id } = await runner.start(flow.id);
    const result = await runner.waitRun(id);
    assert.equal(result.status, 'success');
    assert.equal(result.acceptance.status, 'pending');
    assert.equal(runner.getRunPerfProfile(id).acceptance_status, 'pending');
    assert.equal((await runner.watchRun(id, { include_screenshot: false })).acceptance.status, 'pending');
    const review = { rule_id: manual.id, passed: true, evidence: '已核对三项输出' };
    assert.equal(runner.submitManualAcceptance(id, { ...review, passed: 'false' }).code, 400);
    assert.equal(runner.submitManualAcceptance(id, { ...review, evidence: ' ' }).code, 400);
    assert.equal(runner.submitManualAcceptance(id, { ...review, rule_id: variable.id }).code, 409);
    assert.equal(runner.submitManualAcceptance(id, review).acceptance.status, 'passed');
    assert.equal(runner.getRun(id).acceptance.checks[1].evidence, review.evidence);
    const reopened = createRunAcceptanceStore({ runs: new Map(), resolveUserDataBase: () => ({ baseDir: dir }) });
    assert.equal(reopened.getRunAcceptance(id).status, 'passed');
    assert.equal(reopened.submitManualAcceptance(id, { ...review, passed: false }).code, 409);
    assert.equal(reopened.submitManualAcceptance('../bad', review).code, 400);
    assert.ok(calls.every(c => c === 'set_keep_awake'), calls.join(','));
  } finally {
    await runner?.shutdown();
    wh.shutdown();
    wh.call = call;
  }
}));

test('live debug requires matching successful evidence and cannot invent speedup', () => isolated(async dataDir => {
  const flow = newFlow({ spec: { acceptance_rules: [variable], acceptance_criteria: ['checked'] } });
  const run = { ...ok, flow_id: flow.id, run_id: 'run_1', acceptance: evaluateAcceptance([variable], ok) };
  const runner = {
    getRun: id => id === run.run_id ? run : null,
    getRunPerfProfile: id => id === run.run_id ? { ok: true, ...run, elapsed_ms: 350, acceptance_status: run.acceptance.status } : null,
  };
  const storage = { loadFlow: async () => flow, saveFlow: async () => {}, listHistory: async () => [] };
  const debug = createLiveDebugManager({ dataDir, storage, runner });
  const { session } = await debug.startSession({ flow_id: flow.id });
  const valid = { final_run_id: run.run_id, status: 'verified', criteria_checks: [{ criterion: 'checked', passed: true, evidence: 'observed' }] };
  const complete = args => debug.completeSession(session.id, { ...valid, ...args }).session;
  assert.equal(debug.recordRound(session.id, { run_id: 'unknown', outcome: ['verified'] }).ok, false);
  const failed = debug.recordRound(session.id, { run_id: run.run_id, outcome: 'verified', criteria_checks: [{ criterion: 'checked', passed: false }] });
  assert.equal(failed.session.status, 'partial');
  assert.notEqual(failed.round.outcome, 'verified');
  assert.equal(debug.recordRound(session.id, { run_id: run.run_id, outcome: 'fixed' }).session.status, 'active');
  for (const args of [{ final_run_id: 'unknown' }, { criteria_checks: [] }, { criteria_checks: [{ criterion: 'checked', passed: 'false', evidence: 'x' }] },
    { criteria_checks: [{ criterion: 'checked', passed: true, evidence: ' ' }] }, { dimension_results: { robustness: 'fail' } }]) {
    assert.equal(complete(args).status, 'partial');
  }
  assert.equal(complete({ dimension_results: { performance: 'pass' } }).status, 'partial');
  const dimensions = { dimension_results: { robustness: 'pass' } };
  for (const patch of [{ dry_run: true }, { flow_id: 'foreign' }, { status: 'failed' }, { acceptance: evaluateAcceptance([manual], ok) },
    { acceptance: evaluateAcceptance([{ ...variable, value: 1 }], ok) }]) {
    const prev = { ...run };
    Object.assign(run, patch);
    const actual = complete({ ...dimensions, perf_comparison: { speedup_pct: 5000 } });
    assert.equal(actual.status, 'partial');
    assert.equal(actual.perf_comparison?.speedup_pct, null);
    Object.assign(run, prev, { dry_run: false });
  }
  assert.equal(complete(dimensions).status, 'verified');
  assert.equal(complete({ criteria_checks: [...valid.criteria_checks, { criterion: 'extra', passed: false }] }).status, 'partial');
  assert.equal(complete({}).status, 'partial');
  assert.equal(complete({ criteria_checks: [...valid.criteria_checks, { criterion: 'extra', passed: true, evidence: 'corrected' }] }).status, 'verified');
}));

test('missing metrics, failed runs and unverified timing cannot beat a benchmark', () => isolated(dataDir => {
  const store = createBenchmarkStore({ dataDir });
  const base = store.save({ label: 'baseline', metrics: { duration_sec: 20, success: true } });
  for (const metrics of [{}, { score: 20 }, { duration_sec: 10 }, { duration_sec: 10, success: false },
    { duration_sec: 10, success: true, dry_run: true }, { duration_sec: 10, success: true, acceptance_status: 'unchecked' }]) {
    const result = store.compare(base.id, metrics);
    assert.equal(result.comparable, false);
    assert.equal(result.speedup_pct, null);
    assert.equal(result.verdict, 'inconclusive');
  }
  assert.equal(store.compare(base.id, { duration_sec: 10, success: true, acceptance_status: 'passed' }).speedup_pct, 50);
  const manualBase = store.save({ label: 'efficacy', metrics: { duration_sec: 120, efficacy_rate: 0.85 } });
  assert.equal(store.compare(manualBase.id, { duration_sec: 90, efficacy_rate: 0.96 }).verdict, 'outperforms');
}));
