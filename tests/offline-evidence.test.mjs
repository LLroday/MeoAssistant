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
const { assertCheckResults, inspectChecks, STATIC_SCAN_KINDS } = require('../src/shared/scan-contract');
const { createToolkit } = require('../src/backend/tools');
const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas');
const { newFlow, addNode } = require('../src/shared/flow');
const { validate } = require('../src/shared/validation');
const { scanFrame } = require('../src/engine/scan-utils');
const { StopRun } = require('../src/engine/primitives');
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
    storage, configStore, registerHotkeys: false,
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

test('an invalid rule cannot prove a negative, alone or beside a valid rule, through both tool entry points', () => lab(async ({ runner, storage, configStore }) => {
  const { runTool } = createToolkit({ runner, storage, configStore });
  const { name } = await storage.saveCaptureBase64(fs.readFileSync(icon, 'base64'), 'frame.png');
  const negative = { capture_name: name, expected_match: false };
  const typo = { id: 'bad', kind: 'pixels_typo', points: '0,0,#fff' };
  const miss = { ...template, negate: true };
  const checks = [miss, { id: 'second', when: { type: 'template', image: 'logo.png' } }];
  const valid = await runTool('test_vision_offline', { samples: [negative], checks });
  assert.equal(valid.ok, true, JSON.stringify(valid));
  assert.equal(valid.samples[0].matched, false);
  assert.equal(valid.samples[0].checks_requested, 2);
  assert.equal(valid.samples[0].checks_evaluated, 2);
  assert.deepEqual(valid.samples[0].evaluated_ids, ['icon', 'second']);
  for (const rules of [
    [typo], [miss, typo], [miss, { ...typo, enabled: false }], [miss, { ...typo, when: { kind: 'always' } }],
    [miss, { id: 'bad', kind: 'expr', expr: 'scan.absent.matched' }], [miss, { ...template, id: 'bad', asset: 'absent.png' }],
    [miss, { ...template, id: 'bad', threshlod: 0.9 }], [miss, { ...template, id: 'bad', scales: '1,nope' }],
    [miss, { ...ratio, id: 'bad', minRatio: 'oops' }], [miss, { id: 'bad', kind: 'color_ratio', colour: '#fff' }],
    [miss, { id: 'bad', kind: 'pixels', points: '0,0,#fff;999999999999,1,#fff' }],
    [{ id: 'bad', kind: 'pixels', points: '999999999999,0,#fff' }], [{ id: 'bad', kind: 'pixels', points: '-1,0,#fff' }],
  ]) {
    const one = await runTool('evaluate_scan_on_capture', { capture_name: name, checks: rules });
    assert.equal(one.ok, false, JSON.stringify(rules));
    assert.match(one.error, /bad/);
    assert.equal(one.checks_requested, rules.length);
    assert.equal(one.checks_evaluated, 0);
    const result = await runTool('test_vision_offline', { samples: [negative, sample], checks: rules });
    assert.equal(result.ok, false, JSON.stringify(rules));
    const s = result.summary;
    assert.deepEqual([s.invalid_samples, s.valid_samples, s.passed_samples, s.failed_samples, s.false_positives, s.false_negatives, s.pass_rate],
      [2, 0, 0, 0, 0, 0, 0]);
    for (const row of result.samples) {
      assert.deepEqual([row.ok, row.status, row.passed, row.matched], [false, 'invalid', false, null]);
      assert.match(row.error, /bad/);
    }
  }
  const script = 'return await meo.scan(inputs.checks)';
  const invalid = await runTool('eval_flow_snippet', { capture_name: name, script, inputs: { checks: [miss, typo] } });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /pixels_typo/);
  const liveRules = await runTool('eval_flow_snippet', {
    capture_name: name, script, inputs: { checks: [miss, { ...typo, enabled: false }, { id: 'ready', kind: 'always' }] },
  });
  assert.equal(liveRules.ok, true, liveRules.error);
  assert.equal(liveRules.result.results.ready.matched, true);
  assert.deepEqual(Object.keys(liveRules.result.results), ['icon', 'ready']);
}));

test('grid predicates cannot replace generated cell identity, coordinates or the static check', () => lab(async ({ runner }) => {
  for (const field of [{ id: '' }, { region: '1,2,3,4' }, { when: { kind: 'always' } }, { kind: 'pixels_typo' }]) {
    const grid = { rows: 1, cols: 1, predicates: { empty: field }, assertions: [{ tag: 'empty', matched_count: 0 }] };
    const r = await runner.testVisionOffline({ samples: [{ ...sample, expected_match: false }], checks: [template], grid });
    assert.equal(r.samples[0].status, 'invalid');
    assert.match(r.samples[0].error, /empty/);
  }
}));

test('native failure, dropped points, incomplete and unrelated results cannot be negated into matches', async () => {
  const pixels = { id: 'p', kind: 'pixels', points: '# note;0,0,#fff;1,1,#fff', negate: true };
  const run = reply => scanFrame({ host: { scan: async () => reply } }, [pixels], { requirePixelCount: true });
  const p = { matched: false, totalCount: 2 };
  await run({ results: { p } });
  for (const reply of [
    { error: 'capture failed', results: { p } }, { results: {} }, { results: [] }, { results: { p, extra: p } },
    { results: { p: { matched: false } } }, { results: { p: { ...p, totalCount: 0 } } },
    { results: { p: { ...p, totalCount: 1 } } }, { results: { p: { ...p, samples: [] } } },
  ]) await assert.rejects(run(reply), /capture failed|检测结果|像素采样/);
  const stop = new StopRun('stop');
  await assert.rejects(scanFrame({ host: { scan: async () => { throw stop; } } }, [pixels]), e => e === stop);
});

test('MCP and blueprint validation share static kinds and reject malformed points and missing assets', () => {
  for (const name of ['test_vision_offline', 'evaluate_scan_on_capture']) {
    const { items } = TOOL_SCHEMAS.find(t => t.function.name === name).function.parameters.properties.checks;
    assert.equal(items.type, 'object');
    assert.deepEqual(items.properties.kind.enum, STATIC_SCAN_KINDS);
    assert.ok(!STATIC_SCAN_KINDS.includes('expr') && STATIC_SCAN_KINDS.includes('template'));
  }
  const flow = newFlow({ name: 'check' });
  const node = addNode(flow, 'vision.multi_check', 260, 140, 'scan', { checks: [
    template, { id: 'bad', kind: 'pixels', points: '0,0,#fff,256', mode: 'some' },
  ] });
  const errors = validate(flow, new Set()).errors.join(' ');
  assert.match(errors, /logo\.png/);
  assert.match(errors, /pixels\.points/);
  assert.match(errors, /pixels\.mode/);
  node.values.checks = [template];
  assert.doesNotMatch(validate(flow, new Set(['logo.png'])).errors.join(' '), /logo\.png/);
});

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
  screen.detect.all = [{ ...template, asset: '../logo.png' }];
  const alias = await evaluate(true);
  assert.equal(alias.ok, false);
  assert.equal(alias.offline_eval.error_refs, 1);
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
