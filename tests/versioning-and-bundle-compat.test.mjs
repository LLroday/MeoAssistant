import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');
const { newFlow, normalizeFlow, flowSummary } = require('../src/shared/flow.js');
const { createStorage } = require('../src/backend/storage.js');
const {
  ENGINE_VERSION,
  compareSemver,
  inferFlowMinEngineVersion,
  exportBundle,
  importBundle,
} = require('../src/backend/bundles.js');

test('Versioning: package.json uses SemVer and CHANGELOG.md documents the current release version', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(ENGINE_VERSION, pkg.version);
  const lock = require('../package-lock.json');
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
  const changelogPath = path.resolve(process.cwd(), 'CHANGELOG.md');
  assert.ok(fs.existsSync(changelogPath), 'CHANGELOG.md must exist at repo root');
  const md = fs.readFileSync(changelogPath, 'utf8');
  assert.ok(md.includes(`## [${pkg.version}]`), `CHANGELOG.md must document current version [${pkg.version}]`);
  assert.equal(compareSemver('0.2.0', '0.1.0') > 0, true);
  assert.equal(compareSemver('0.1.0', '0.2.0') < 0, true);
  assert.equal(compareSemver('0.2.0', '0.2.0'), 0);
});

test('1.0 flow features raise the compatibility floor without changing older or stricter requirements', () => {
  const spec = { acceptance_rules: [{ id: 'review', type: 'manual', label: '复核结果' }] };
  assert.equal(inferFlowMinEngineVersion(newFlow({ spec })), '1.0.0');
  assert.equal(inferFlowMinEngineVersion({ nodes: [{ type: 'vision.ui_control' }] }), '1.0.0');
  assert.equal(inferFlowMinEngineVersion({ spec: { acceptance_rules: [] } }), '0.1.0');
  assert.equal(inferFlowMinEngineVersion({ spec, min_engine_version: '1.1.0' }), '1.1.0');
});

test('1.1 bridge features raise the minimum only for flows using the new contracts', () => {
  const http = values => ({ nodes: [{ type: 'system.http', values }] });
  const sidecar = { id: 'service', type: 'system.sidecar' };
  for (const flow of [
    { script: 'await meo.window.toScreen(1, 2)' },
    { script: 'await meo.sidecar.onRunEnd("service", "/close")' },
    { script: 'await meo.sidecar.ensure("service", { on_run_end_url: "/close" })' },
    { nodes: [{ type: 'code.script', values: { code: 'await meo.http({url: endpoint})' } }] },
    { nodes: [sidecar], edges: [{ source: 'service', sourceHandle: 'url' }] },
    http({ silent: true }), http({ timeout: 0.25 }), http({ body: '{"x":{target_x}}' }),
  ]) {
    assert.equal(inferFlowMinEngineVersion(flow), '1.1.0');
    assert.equal(inferFlowMinEngineVersion({ ...flow, min_engine_version: '2.0.0' }), '2.0.0');
  }
  assert.equal(inferFlowMinEngineVersion({ nodes: [sidecar], script: 'await meo.http(endpoint, {method:"GET"})' }), '0.1.0');
  assert.equal(inferFlowMinEngineVersion(http({ timeout: 15, silent: false, body: '{"x":1}' })), '0.1.0');
});

test('1.2 universal parity features raise the minimum engine floor to 1.2.0', () => {
  for (const script of [
    'await meo.vision.runPipeline({ ops: [], output: { kind: "mask_ratio" } })',
    'await meo.vision.matchTemplates([{ asset: "a.png" }])',
    'const mod = meo.require("shared/helper");',
    'await meo.rt.runSentinelGroup({ triggers: [] })',
    'await meo.audio.setProcessMute(true)',
    'await meo.ui.controlAction({ action: "invoke", name: "OK" })',
  ]) {
    assert.equal(inferFlowMinEngineVersion({ script }), '1.2.0', script);
  }
});

test('default sharing removes private sidecar fields from referenced and project services without mutating either', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-bridge-export-'));
  try {
    const storage = createStorage(dir);
    const flow = newFlow({ name: 'bridge', mode: 'script', script: 'await meo.sidecar.ensure("one")' });
    flow.project = 'test';
    await storage.saveFlow(flow, { snapshot: false });
    const services = ['one', 'two'].map(id => ({
      id, project: flow.project, base_url: 'http://127.0.0.1:8060', env: { KEY: 'private-value' },
      health_headers: { Authorization: 'private-header' }, health_url: 'https://user:private-password@example.com/health',
      runtime: { logs: ['private-log'] }, url: 'http://localhost/?key=private-alias', on_run_end_url: '/close?key=private-query',
    }));
    const sidecarStore = { get: id => services.find(s => s.id === id), list: () => services };
    const bundle = await exportBundle({ storage, sidecarStore, dataDir: dir }, { projectId: flow.project });
    assert.equal(bundle.min_engine_version, '1.1.0');
    assert.equal(bundle.summary.sidecars, 2);
    assert.equal(bundle.sanitized.stripped_sidecar_fields.length, 2);
    assert.doesNotMatch(JSON.stringify(bundle), /private-/);
    assert.equal(services[0].env.KEY, 'private-value');
    const full = await exportBundle({ storage, sidecarStore, dataDir: dir }, { flowIds: [flow.id], sanitize: false });
    assert.equal(full.sidecars[0].env.KEY, 'private-value');
    assert.equal(full.sidecars[0].on_run_end_url, services[0].on_run_end_url);
    assert.equal(full.sidecars[0].runtime, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Bundle forward-compatibility: exportBundle auto-infers min_engine_version and importBundle warns on older engines', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-bundle-ver-'));
  try {
    const storage = createStorage(tmpDir);

    // 1) Baseline flow stays compatible with 0.1.0
    const baseFlow = newFlow({ name: '基础流程', mode: 'script', script: 'await meo.sleep(0.1);' });
    await storage.saveFlow(baseFlow, { snapshot: false });
    const baseBundle = await exportBundle({ storage, dataDir: tmpDir }, { flowIds: [baseFlow.id] });
    assert.equal(baseBundle.engine_version, pkg.version);
    assert.equal(baseBundle.min_engine_version, '0.1.0');

    // 2) Flow using v0.2.0 primitives auto-infers min_engine_version = '0.2.0'
    const v02Flow = newFlow({
      name: '高阶分级 OCR 流程',
      mode: 'script',
      script: 'await meo.withOcrProfile("accurate", async () => { await meo.vision.countSlots({ region: "0,0,100,20", count: 5, color: "#ffbe0a" }); });',
    });
    assert.equal(inferFlowMinEngineVersion(v02Flow), '0.2.0');
    await storage.saveFlow(v02Flow, { snapshot: false });
    const v02Bundle = await exportBundle({ storage, dataDir: tmpDir }, { flowIds: [v02Flow.id] });
    assert.equal(v02Bundle.min_engine_version, '0.2.0');

    // 3) Importing v0.2.0 bundle into a simulated 0.1.0 engine emits explicit compatibility warning
    const impOld = await importBundle(
      { storage, dataDir: tmpDir },
      v02Bundle,
      { conflict: 'overwrite', currentEngineVersion: '0.1.0' },
    );
    assert.equal(impOld.ok, true);
    assert.equal(impOld.engine_compatible, false);
    assert.equal(impOld.min_engine_version, '0.2.0');
    assert.ok(impOld.dependency_warnings.some((w) => w.includes('>= 0.2.0') && w.includes('0.1.0')));

    // 4) Importing v0.2.0 bundle into current 0.2.0 engine is clean and compatible
    const impCur = await importBundle(
      { storage, dataDir: tmpDir },
      v02Bundle,
      { conflict: 'overwrite', currentEngineVersion: '0.2.0' },
    );
    assert.equal(impCur.ok, true);
    assert.equal(impCur.engine_compatible, true);
    assert.equal(impCur.dependency_warnings.length, 0);

    // 5) Flow using v0.3.0 primitives or plan_list option auto-infers min_engine_version = '0.3.0'
    const v03Flow = newFlow({
      name: '界面路由与计划策略流程',
      mode: 'script',
      script: 'await meo.ui.navigateGraph({ graph: "default", target: "shop" });',
      options: [{ key: 'plan', label: '计划', type: 'plan_list', default: [] }],
    });
    assert.equal(inferFlowMinEngineVersion(v03Flow), '0.3.0');
    const v03Bundle = await exportBundle({ storage, dataDir: tmpDir }, {
      flowIds: [baseFlow.id],
    });
    assert.equal(v03Bundle.engine_version, pkg.version);

    // 6) Explicit flow.min_engine_version is preserved across normalizeFlow & flowSummary
    const norm = normalizeFlow({ id: 'f_explicit', name: '显式版本', min_engine_version: '0.3.0' });
    assert.equal(norm.min_engine_version, '0.3.0');
    assert.equal(flowSummary(norm).min_engine_version, '0.3.0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
