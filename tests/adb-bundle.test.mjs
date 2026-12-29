import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { inferFlowMinEngineVersion, exportBundle } = require('../src/backend/bundles');

function pack(flow, project = 'one') {
  const entry = { id: 'sample', project: 'one', ...flow };
  return exportBundle({
    storage: {
      listAssets: () => [{ name: 'asset.png' }, { name: 'other.png' }],
      readAsset: name => ({ name, base64: 'AA==' }),
      listFlows: () => [entry], loadFlow: () => entry,
    },
    dataDir: path.join(os.tmpdir(), randomUUID()), uiGraphStore: {},
    sidecarStore: { get: id => ({ id, project, command: 'tool --serial private-value',
      cwd: 'E:/private-value', env: { KEY: 'private-value' }, health_headers: { key: 'private-value' } }) },
  }, { flowIds: [entry.id] });
}

test('ADB bundle discovers adapter and templates, redacts local bindings on a copy', async () => {
  for (const format of [JSON.stringify, v => v]) {
    const target = format({ serial: 'private-value', userId: 0, packageName: 'org.example', physicalId: '445566778899',
      frameSource: 'adapter', adapterId: 'frames', adbPath: 'E:/private-value/adb.exe' });
    const args = format({ checks: [{ id: 'badge', when: { kind: 'template', image: 'asset.png' } }] });
    const flow = { nodes: [{ type: 'window.device', values: { target, args, action: 'scan' } }] };
    const bundle = await pack(flow);
    assert.equal(bundle.min_engine_version, '1.2.1');
    assert.deepEqual(bundle.sidecars.map(s => s.id), ['frames']);
    assert.deepEqual(bundle.assets.map(a => a.name), ['asset.png']);
    assert.doesNotMatch(JSON.stringify(bundle), /private-value|445566778899/);
    assert.match(JSON.stringify(flow), /private-value/);
    await assert.rejects(pack(flow, 'other'), /当前项目/);
  }
});

test('ADB bundle accepts parameter bindings but rejects hardcoded private script values without echoes', async () => {
  const flow = {
    script: 'meo.device.createBackend("adb", {serial: meo.param.serial, "adapterId": "frames", frameSource:"adapter"})',
    params: [{ key:'serial', default:'private-value' }], param_values: {serial:'private-value'},
  };
  const bundle = await pack(flow);
  assert.deepEqual(bundle.sidecars.map(s => s.id), ['frames']);
  assert.doesNotMatch(JSON.stringify(bundle), /private-value/);
  for (const code of ['serial:"private-value"', '"serial":\x60private-value\x60', 'adbPath:"E:/private-value/adb.exe"']) {
    await assert.rejects(pack({ script: 'meo.device.createBackend("adb", {' + code + '})' }),
      e => e.status === 400 && !e.message.includes('private-value'));
  }
});

test('ADB and source-frame capabilities require engine 1.2.1 without downgrading explicit floors', () => {
  for (const spec of [
    { nodes: [{ type: 'window.device' }] },
    { script: 'meo.device.createBackend("adb", opts)' },
    { script: 'meo.device.probeBackends({ transport: "server" })' },
    { nodes: [{ type: 'code.script', values: { code: 'return a.source_frame.reused' } }] },
    { nodes: [{ type: 'control.if', values: { condition: '=x.source_frame.seq' } }] },
    { edges: [{sourceHandle: 'source_frame'}] },
    { nodes: [{ id: 's1', type: 'vision.screenshot' }], edges: [{ source: 's1', sourceHandle: 'capture' }] },
    { nodes: [{ id: 'm1', type: 'vision.multi_check' }], edges: [{ source: 'm1', sourceHandle: 'capture' }] },
    { nodes: [{type:'input.click', values:{activate:false}}] },
    { nodes: [{type:'input.click', values:{activate:'=opt.activate'}}] },
  ]) {
    assert.equal(inferFlowMinEngineVersion(spec), '1.2.1');
    assert.equal(inferFlowMinEngineVersion({ ...spec, min_engine_version: '2.0.0' }), '2.0.0');
  }
  assert.equal(inferFlowMinEngineVersion({ nodes: [{ type: 'input.click', values: { activate: true } }] }), '0.1.0');
  assert.equal(inferFlowMinEngineVersion({ script: 'meo.device.createBackend("mock",{})' }), '0.1.0');
});
