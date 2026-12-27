import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { makeOcrFixture } from '../scripts/lib/ocr-fixture.mjs';

const require = createRequire(import.meta.url);
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createToolkit } = require('../src/backend/tools');
const { createPerceptionHost } = require('../src/backend/perception-host');
const { ExecContext, Executor, RunRuntime } = require('../src/engine/executor');
const { runScriptBody } = require('../src/engine/sandbox');
const wh = require('../src/engine/winhelper');

test('the runtime perception host accepts stored names and rejects aliases before reading storage', async () => {
  const reads = [];
  const host = createPerceptionHost({ storage: { readAsset: name => reads.push(name) } });
  const longest = 'a'.repeat(116) + '.png';
  const names = ['marker.png', '标签-1.v2_04.PNG', 'a..b.jpg', longest];
  for (const name of names) await host.readAsset(name);
  for (const name of ['', null, '../marker.png', '..\\marker.png', 'marker.png.', 'a b.png', longest + 'b']) {
    await assert.rejects(host.readAsset(name), /素材名称无效/);
  }
  assert.deepEqual(reads, names);
});

test('eval_flow_snippet resolves named templates separately from the bound capture and applies the flow coordinates', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-snippet-assets-'));
  const storage = createStorage(dir);
  const configStore = createConfigStore(dir);
  const runner = createRunner({ storage, configStore, registerHotkeys: false });
  try {
    const { runTool } = createToolkit({ storage, configStore, runner });
    const flow = await storage.createFlow({ mode: 'script', project: 'sample' });
    flow.target = { reference_width: 960, reference_height: 336 };
    await storage.saveFlow(flow);

    // The 480×168 frame and its cropped template intentionally share a basename.
    const frame = fs.readFileSync(makeOcrFixture(dir), 'base64');
    const { name } = await storage.saveCaptureBase64(frame, 'marker.png');
    const saved = await runner.saveAssetFromCapture({
      capture_name: name, asset_name: name, project: flow.project, region: '24,16,154,54',
    });
    assert.equal(saved.ok, true, saved.error);

    const script = `return await meo.findImage(inputs.asset || 'marker.png', {
      threshold: 0.95, scales: '0.75,1,1.25', region: inputs.region || '0,0,440,162',
      backend: inputs.backend, sourceKey: inputs.sourceKey, maskAsset: inputs.maskAsset
    });`;
    const evaluate = async (inputs = {}) => {
      const result = await runTool('eval_flow_snippet', {
        capture_name: name, flow_id: flow.id, inputs, script,
      });
      assert.equal((await wh.call('memory_stats')).captureCount, 0);
      return result;
    };

    for (const backend of ['auto', 'builtin']) {
      const hit = await evaluate({ backend });
      assert.equal(hit.ok, true, hit.error);
      assert.equal(hit.result.found, true);
      assert.ok(hit.result.score > 0.99);
      assert.deepEqual([hit.result.width, hit.result.height], [308, 108]);
      const miss = await evaluate({ backend, region: '0,168,440,162' });
      assert.equal(miss.ok, true, miss.error);
      assert.equal(miss.result.found, false);
    }

    const invalidAssets = [
      [{ asset: '../marker.png' }, /素材名称无效/],
      [{ asset: '../ocr-target.png' }, /素材名称无效/],
      [{ asset: 'markr.png' }, /找不到素材图片.*markr\.png/],
      [{ maskAsset: '..\\marker.png' }, /素材名称无效/],
      [{ maskAsset: 'missing.png' }, /missing\.png/],
    ];
    for (const [inputs, error] of [
      ...invalidAssets,
      [{ sourceKey: 'other-frame' }, /只读沙盒/],
    ]) {
      const invalid = await evaluate(inputs);
      assert.equal(invalid.ok, false, JSON.stringify(invalid));
      assert.match(invalid.error, error);
    }

    // Replay the identical script through a normal runtime, supplying only its frame.
    const host = createPerceptionHost({ storage, configStore });
    const runtime = new RunRuntime({ flow, runId: 'comparison', host, dryRun: false });
    const cap = await wh.call('import_capture', { data: frame });
    try {
      const ctx = new ExecContext(new Executor(runtime, host), flow, cap);
      ctx.capture = async () => cap;
      const live = await runScriptBody(ctx, script);
      assert.equal(live.outputs.result.found, true);
      for (const [inputs, error] of invalidAssets) {
        await assert.rejects(runScriptBody(ctx, script, { inputs }), error);
      }
    } finally {
      await wh.call('release_capture', { captureId: cap.captureId });
    }

    // A successful match must not let a stale cache or the capture stand in for a deleted asset.
    await storage.deleteAsset(name);
    const missing = await evaluate();
    assert.equal(missing.ok, false);
    assert.match(missing.error, /找不到素材图片.*marker\.png/);
  } finally {
    await runner.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
