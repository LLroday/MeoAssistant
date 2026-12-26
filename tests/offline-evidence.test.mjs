import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { makeOcrFixture } from '../scripts/lib/ocr-fixture.mjs';

const require = createRequire(import.meta.url);
const wh = require('../src/engine/winhelper');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createPerceptionHost } = require('../src/backend/perception-host');
const { RunRuntime, ExecContext, Executor } = require('../src/engine/executor');
const { runScriptBody } = require('../src/engine/sandbox');
const { assertCheckResults, inspectChecks } = require('../src/shared/scan-contract');
const icon = path.resolve('assets/meo-assistant.png');
const sample = { file_path: icon };
const template = { id: 'icon', kind: 'template', asset: 'logo.png', threshold: 0.8 };
const ratio = { id: 'white', kind: 'color_ratio', color: '#ffffff', minRatio: 0.01 };

async function lab(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-evidence-'));
  const storage = createStorage(dir), configStore = createConfigStore(dir);
  const graph = { id: 'g', project: 'global', screens: { one: {
    detect: { all: [template] }, refs: [{ id: 'ok', file: 'one.png' }],
  } } };
  const runner = createRunner({
    storage, configStore,
    uiGraphStore: { resolveGraph: () => graph, getRefFilePath: (_p, _g, f) => f === 'one.png' ? icon : path.join(dir, f) },
  });
  try {
    await storage.saveAssetBase64('logo.png', fs.readFileSync(icon, 'base64'));
    await fn({ runner, storage, configStore, dir, graph });
    assert.equal((await wh.call('memory_stats')).captureCount, 0);
  } finally { await runner.shutdown(); wh.shutdown(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('invalid samples and failed assertions are distinct and only valid comparisons count as FP / FN', () => lab(async ({ runner, dir }) => {
  const res = await runner.testVisionOffline({
    checks: [template], samples: [sample, { ...sample, expected_match: false },
      { file_path: path.join(dir, 'unavailable.png'), expected_match: false }, {}, { file_path: '   ' }],
  });
  assert.equal(res.ok, false);
  assert.equal(res.summary.invalid_samples, 3);
  assert.equal(res.summary.valid_samples, 2);
  assert.equal(res.summary.false_negatives, 0);
  assert.equal(res.summary.false_positives, 1);
  assert.equal(res.summary.pass_rate, 20);
  assert.deepEqual(res.samples.map(r => r.status), ['passed','failed','invalid','invalid','invalid']);
  assert.equal(res.samples[2].matched, null);
  assert.equal(res.samples[2].passed, false);
  const ocrFailure = await runner.testVisionOffline({
    samples: [{ ...sample, expected_match: false }], ocr_regions: [{ id: 'label', expect_regex: '[' }],
  });
  assert.equal(ocrFailure.summary.invalid_samples, 1);
  assert.equal(ocrFailure.summary.false_positives, 0);
}));

test('grid-only notes cannot pass, exact and bounded cell assertions participate in scoring', () => lab(async ({ runner }) => {
  const grid = { rows: 2, cols: 2, originX: 20, originY: 20, stepX: 10, stepY: 10,
    predicates: { rare: { kind: 'color_ratio', color: '#f61fab', tolerance: 0, minRatio: 1 } } };
  const stats = await runner.testVisionOffline({ samples: [sample], grid });
  assert.equal(stats.ok, false);
  assert.equal(stats.samples[0].scan.rare.matched_count, 0);
  assert.equal(stats.summary.invalid_samples, 1);
  grid.assertions = [{ tag: 'rare', min_matches: 1 }];
  const scored = await runner.testVisionOffline({ samples: [sample, { ...sample, expected_match: false },
    { ...sample, grid_assertions: [{ tag: 'rare', matched_count: 0 }] }], grid });
  assert.equal(scored.summary.false_negatives, 1);
  assert.equal(scored.summary.passed_samples, 2);
  const typo = await runner.testVisionOffline({ samples: [sample], grid: { ...grid, assertions: [{ tag: 'rare', min_match: 0 }] } });
  assert.equal(typo.summary.invalid_samples, 1);
}));

test('batch scan accounts for every requested ID, including template errors, missing results and negation', () => lab(async ({ runner }) => {
  const result = await runner.evaluateScanOnCapture({ ...sample, checks: [template, ratio] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.evaluated_ids.sort(), ['icon','white']);
  for (const bad of [{ id: 'b', kind: 'typo' }, { kind: 'always' }, { ...ratio, id: 'icon' },
    { id: 'b', kind: 'template', asset: 'absent.png' }, { id: 'b', kind: 'pixels' }, { id: 'b', kind: 'roi_diff' }]) {
    const result = await runner.evaluateScanOnCapture({ ...sample, checks: [template, bad] });
    assert.equal(result.ok, false);
    assert.ok(result.error);
  }
  assert.throws(() => assertCheckResults([template, ratio], { icon: { matched: true } }), /white/);
  assert.throws(() => assertCheckResults([template], { icon: { error: 'failure', matched: false } }), /failure/);
  assert.ok(inspectChecks([ratio, ratio, { id: 'bad', kind: 'typo' }]).length >= 2);
  assert.equal((await runner.testVisionOffline({
    samples: [{ ...sample, expected_match: false }], checks: [{ ...template, negate: true }],
  })).ok, true);
}));

test('graph evaluation includes missing references and failed templates without scoring them as misses', () => lab(async ({ runner, graph }) => {
  const evaluate = runOfflineEval => runner.validateUiGraph({ graphId: 'g', runOfflineEval });
  const good = await evaluate(true);
  assert.equal(good.ok, true, JSON.stringify(good.offline_eval));
  const screen = graph.screens.one;
  screen.refs.push({ file: 'missing.png', id: 'bad' });
  const incomplete = await evaluate(true);
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.offline_eval.planned_refs, 2);
  assert.equal(incomplete.offline_eval.missing_refs, 1);
  assert.equal(incomplete.offline_eval.evaluated_refs, 1);
  screen.detect.all = [{ kind: 'template', asset: 'absent.png' }];
  const invalid = await evaluate(true);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.offline_eval.error_refs, 1);
  assert.equal(invalid.offline_eval.self_misses.length, 0);
  assert.equal(invalid.offline_eval.evaluated_refs, 0);
  screen.refs = [];
  assert.equal((await evaluate(true)).ok, false);
  assert.equal((await evaluate(false)).ok, true);
}));

test('read-only and runtime SDKs agree on the same real frame, and a snippet cannot switch to other frames', () => lab(async ({ dir, runner, storage, configStore }) => {
  const file = makeOcrFixture(dir);
  await storage.saveAssetBase64('text.png', fs.readFileSync(file, 'base64'));
  const flow = await storage.createFlow({ name: 'offline', mode: 'script' });
  const host = createPerceptionHost({ storage, configStore });
  const runtime = new RunRuntime({ flow, runId: 'comparison', host, dryRun: false });
  const cap = await wh.call('import_capture', { filePath: file });
  const ctx = new ExecContext(new Executor(runtime, host), flow, cap);
  ctx.capture = async () => cap;
  const script = `const px=await meo.readPixel(0,0);
    const color=await meo.colorRatio('#ffffff','0,0,20,10');
    const image=await meo.findImage('text.png');
    const words=(await meo.ocr()).text;
    return {pixel:px.hex,ratio:color.ratio,found:image.found,words};`;
  try {
    const live = await runScriptBody(ctx, script, { timeoutMs: 12000 });
    const offline = await runner.evalFlowSnippet({ file_path: file, script });
    assert.equal(offline.ok, true, offline.error);
    assert.deepEqual(offline.result, live.outputs.result);
    assert.equal(offline.result.ratio, 1);
    assert.equal(offline.result.found, true);
    assert.match(offline.result.words, /12345/);
    assert.match(offline.result.words, /67890/);
    const denied = await runner.evalFlowSnippet({ file_path: file, script: 'return await meo.ocr("",{captureId:' + cap.captureId + '});' });
    assert.equal(denied.ok, false);
    const unset = await runner.evalFlowSnippet({ script: 'return await meo.readPixel(0,0);' });
    assert.equal(unset.ok, false);
    flow.target = { reference_width: 960, reference_height: 336 };
    await storage.saveFlow(flow);
    const mapped = await runner.evalFlowSnippet({ flow_id: flow.id, file_path: file, script: 'return meo.window.getCoordSpace();' });
    assert.equal(mapped.result.sx, 0.5);
  } finally { await wh.call('release_capture', { captureId: cap.captureId }); }
}));
