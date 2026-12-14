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
  const changelogPath = path.resolve(process.cwd(), 'CHANGELOG.md');
  assert.ok(fs.existsSync(changelogPath), 'CHANGELOG.md must exist at repo root');
  const md = fs.readFileSync(changelogPath, 'utf8');
  assert.ok(md.includes(`## [${pkg.version}]`), `CHANGELOG.md must document current version [${pkg.version}]`);
  assert.equal(compareSemver('1.1.0', '1.0.0') > 0, true);
  assert.equal(compareSemver('1.0.0', '1.1.0') < 0, true);
  assert.equal(compareSemver('1.1.0', '1.1.0'), 0);
});

test('Bundle forward-compatibility: exportBundle auto-infers min_engine_version and importBundle warns on older engines', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-bundle-ver-'));
  try {
    const storage = createStorage(tmpDir);

    // 1) Baseline flow stays compatible with 1.0.0
    const baseFlow = newFlow({ name: '基础流程', mode: 'script', script: 'await meo.sleep(0.1);' });
    await storage.saveFlow(baseFlow, { snapshot: false });
    const baseBundle = await exportBundle({ storage, dataDir: tmpDir }, { flowIds: [baseFlow.id] });
    assert.equal(baseBundle.engine_version, pkg.version);
    assert.equal(baseBundle.min_engine_version, '1.0.0');

    // 2) Flow using v1.1.0 primitives auto-infers min_engine_version = '1.1.0'
    const v11Flow = newFlow({
      name: '高阶分级 OCR 流程',
      mode: 'script',
      script: 'await meo.withOcrProfile("accurate", async () => { await meo.vision.countSlots({ region: "0,0,100,20", count: 5, color: "#ffbe0a" }); });',
    });
    assert.equal(inferFlowMinEngineVersion(v11Flow), '1.1.0');
    await storage.saveFlow(v11Flow, { snapshot: false });
    const v11Bundle = await exportBundle({ storage, dataDir: tmpDir }, { flowIds: [v11Flow.id] });
    assert.equal(v11Bundle.min_engine_version, '1.1.0');

    // 3) Importing v1.1.0 bundle into a simulated 1.0.0 engine emits explicit compatibility warning
    const impOld = await importBundle(
      { storage, dataDir: tmpDir },
      v11Bundle,
      { conflict: 'overwrite', currentEngineVersion: '1.0.0' },
    );
    assert.equal(impOld.ok, true);
    assert.equal(impOld.engine_compatible, false);
    assert.equal(impOld.min_engine_version, '1.1.0');
    assert.ok(impOld.dependency_warnings.some((w) => w.includes('>= 1.1.0') && w.includes('1.0.0')));

    // 4) Importing v1.1.0 bundle into current 1.1.0 engine is clean and compatible
    const impCur = await importBundle(
      { storage, dataDir: tmpDir },
      v11Bundle,
      { conflict: 'overwrite', currentEngineVersion: '1.1.0' },
    );
    assert.equal(impCur.ok, true);
    assert.equal(impCur.engine_compatible, true);
    assert.equal(impCur.dependency_warnings.length, 0);

    // 5) Explicit flow.min_engine_version is preserved across normalizeFlow & flowSummary
    const norm = normalizeFlow({ id: 'f_explicit', name: '显式版本', min_engine_version: '1.2.0' });
    assert.equal(norm.min_engine_version, '1.2.0');
    assert.equal(flowSummary(norm).min_engine_version, '1.2.0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
