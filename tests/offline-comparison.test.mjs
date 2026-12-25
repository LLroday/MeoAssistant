import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { compareFlowOffline } = require('../src/backend/offline-comparison');
const { prepareProjection, projectFrame } = require('../src/backend/offline-projection');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { newFlow, addEdge, addNode } = require('../src/shared/flow');
const wh = require('../src/engine/winhelper');
const image = fs.readFileSync(path.resolve('assets/meo-assistant.png'));
const color = { kind: 'color_ratio', minRatio: 0.01, minCount: 1, color: '#ffffff' };

test('projection lists missing context and previews exclusive actions without evaluation', () => {
  const flow = newFlow();
  addNode(flow, 'control.reactor', 0, 0, '', { rules: [
    { when: color, action: { kind: 'key', key: 'F1' }, exclusive: true },
    { when: color, action: { kind: 'exit' } },
  ] });
  addNode(flow, 'vision.multi_check', 0, 0, '', { checks: [{ kind: 'roi_diff' }] });
  addNode(flow, 'vision.multi_check', 0, 0, '', { checks: [{ kind: 'expr', expr: 'invalid' }] });
  addNode(flow, 'code.script');
  const plan = prepareProjection(flow);
  assert.equal(plan.gaps.length, 3);
  assert.equal(plan.nodes.length, 1);
  const [result] = projectFrame(plan, { c0: { matched: true }, c1: { matched: true } });
  assert.deepEqual(result.actions, ['key key=F1']);
  assert.equal(result.branch, 'continue');
  assert.throws(() => projectFrame(plan, {}), /缺少条件/);
  assert.equal(prepareProjection(newFlow({ mode: 'script' })).nodes.length, 0);
});

test('invalid inputs never request live captures or accept unscoped image paths', async () => {
  const base = { flow_id: 'f', baseline_ts: 'ts' };
  for (const s of [{}, { run_id: '../bad' }, { run_id: 'run_x', image_base64: 'x' }, { capture_name: 'x' },
    { image_base64: '' }, { image_base64: 'x', expected_match: false }]) {
    await assert.rejects(compareFlowOffline({}, { ...base, samples: [s] }), /run_id|样本|编号|图片|expected_match/);
  }
});

test('same-frame comparison runs only import/scan/release and leaves history and reports unchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-frame-regression-'));
  const storage = createStorage(dir);
  const flow = newFlow();
  const check = addNode(flow, 'vision.multi_check', 0, 0, '', { checks: [{ id: 'white', when: color }] });
  const click = addNode(flow, 'input.click', 0, 0, '', { x: 3, y: 7 });
  const key = addNode(flow, 'input.key', 0, 0, '', { key: 'A' });
  addEdge(flow, check.id, 'matched', click.id, 'in');
  addEdge(flow, check.id, 'none', key.id, 'in');
  const original = wh.call;
  const calls = [];
  let runner;
  try {
    await storage.saveFlow(flow);
    check.values.checks[0].when = { ...color, negate: true };
    await storage.saveFlow(flow, { snapshot: true });
    const [{ ts }] = await storage.listHistory(flow.id);
    const run = path.join(dir, 'runs', 'run_a');
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(run, 'report.json'), JSON.stringify({ run_id: 'run_a', flow_id: flow.id, status: 'failed' }));
    fs.writeFileSync(path.join(run, 'error_frame.jpg'), image);
    wh.call = (method, params, ...rest) => {
      calls.push(method);
      if (!['import_capture', 'release_capture', 'memory_stats', 'scan'].includes(method)) throw new Error('unexpected ' + method);
      if (method === 'scan') assert.ok(params.ephemeral && params.captureId);
      return original(method, params, ...rest);
    };
    runner = createRunner({ storage, registerHotkeys: false, configStore: { getSettings: () => ({}) } });
    const args = { flow_id: flow.id, baseline_ts: ts, node_id: check.id, samples: [
      { run_id: 'run_a', expected_match: true }, { image_base64: image.toString('base64'), expected_match: false },
      { run_id: 'run_unavailable', expected_match: false },
    ] };
    const before = fs.readdirSync(dir, { recursive: true }).map(f => [f, fs.statSync(path.join(dir, f)).mtimeMs]);
    const huge = Buffer.from(image);
    huge.writeUInt32BE(100000, 16);
    const invalid = await compareFlowOffline({ runner, storage }, { ...args, samples: [
      { image_base64: huge.toString('base64') },
      { image_base64: Buffer.from('ffd8ffe00000', 'hex').toString('base64') },
      { image_base64: Buffer.from('ffd8ffc2000808ffffffff00', 'hex').toString('base64') },
    ] });
    assert.equal(invalid.ok, false);
    assert.ok(invalid.samples.every(row => /像素|尺寸/.test(row.error)));
    assert.equal(calls.length, 0);
    const result = await compareFlowOffline({ runner, storage }, args);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.summary.comparable, 2);
    assert.equal(result.summary.changed_branches, 2);
    assert.equal(result.summary.changed_actions, 2);
    assert.equal(result.summary.baseline.correct, 1);
    assert.equal(result.summary.current.missing, 1);
    assert.equal(result.samples[0].image_sha256, result.samples[1].image_sha256);
    assert.deepEqual(result.samples[0].differences, result.samples[1].differences);
    assert.equal((await wh.call('memory_stats', {}, 4000)).captureCount, 0);
    assert.equal(calls.filter(c => c === 'release_capture').length, 4);
    assert.deepEqual(fs.readdirSync(dir, { recursive: true }).map(f => [f, fs.statSync(path.join(dir, f)).mtimeMs]), before);
  } finally {
    wh.call = original;
    await runner?.shutdown();
    wh.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
