import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runScriptWorker } = require('../src/engine/script-host');
const { validate } = require('../src/shared/validation');
const { newFlow } = require('../src/shared/flow');
const { validateModuleSpecifier } = require('../src/shared/script-module-contract');
const { createStorage } = require('../src/backend/storage');
const { exportBundle, importBundle } = require('../src/backend/bundles');

function makeWorkerCtx(files) {
  const vars = {};
  const logs = [];
  return {
    vars,
    logs,
    opts: {},
    params: {},
    settings: {},
    flow: { id: 'flow_mod_test', project: 'test', target: {}, settings: {} },
    runtime: { runId: 'run_mod', setRunning() {}, runCleanupHooks: async () => {} },
    dryRun: false,
    checkStop() {},
    gate: async () => {},
    touchActivity() {},
    recordScriptMetric() {},
    setVar(k, v) { vars[k] = v; },
    log(msg, level) { logs.push({ msg, level }); },
    emit() {},
    emitArtifact() {},
    getCoordScale() { return null; },
    effectiveInputMode() { return 'foreground'; },
    host: {
      readDataFile(relPath) {
        const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        return Object.hasOwn(files, clean) ? files[clean] : null;
      },
    },
  };
}

test('GAP-142 script-module-contract rejects path escapes, schemes, and unsupported extensions', () => {
  assert.equal(validateModuleSpecifier('combat/core').ok, true);
  assert.equal(validateModuleSpecifier('./sub/unit', 'combat').ok, true);
  assert.equal(validateModuleSpecifier('../shared/util', 'combat/units').ok, true);
  assert.equal(validateModuleSpecifier('../escape', '').ok, false);
  assert.equal(validateModuleSpecifier('../../escape', 'combat').ok, false);
  assert.equal(validateModuleSpecifier('node:fs').ok, false);
  assert.equal(validateModuleSpecifier('C:/Windows/win.ini').ok, false);
  assert.equal(validateModuleSpecifier('/etc/passwd').ok, false);
  assert.equal(validateModuleSpecifier('notes.txt').ok, false);
});

test('GAP-142 meo.require runs JS/JSON modules, nested relative requires, caching, and cycles inside isolated worker', async () => {
  const files = {
    'scripts/config/thresholds.json': JSON.stringify({ minScore: 0.82, maxSteps: 5 }),
    'scripts/lib/math.js': [
      'let loadCount = 0;',
      'loadCount += 1;',
      'exports.loadCount = () => loadCount;',
      'exports.clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));',
    ].join('\n'),
    'scripts/strategy/runner.js': [
      'const cfg = require("../config/thresholds");',
      'const { clamp, loadCount } = require("../lib/math");',
      'module.exports = {',
      '  evaluate(score) {',
      '    meo.setVar("evaluated", true);',
      '    return { pass: clamp(score, 0, 1) >= cfg.minScore, loads: loadCount(), file: __filename, dir: __dirname };',
      '  },',
      '};',
    ].join('\n'),
    'scripts/cycle/a.js': [
      'exports.a1 = 1;',
      'const b = require("./b");',
      'exports.fromB = b.b1;',
      'exports.a2 = 2;',
    ].join('\n'),
    'scripts/cycle/b.js': [
      'exports.b1 = 10;',
      'const a = require("./a");',
      'exports.seenA1 = a.a1;',
    ].join('\n'),
  };

  const ctx = makeWorkerCtx(files);
  const result = await runScriptWorker(ctx, `
    const runner = meo.require('strategy/runner');
    const math1 = meo.require('lib/math');
    const math2 = meo.require('scripts/lib/math.js');
    const cyc = meo.require('cycle/a');
    return {
      evalRes: runner.evaluate(0.9),
      sameInstance: math1 === math2,
      loads: math1.loadCount(),
      cycle: { a1: cyc.a1, a2: cyc.a2, fromB: cyc.fromB },
    };
  `, { timeoutMs: 15000 });

  assert.equal(result.evalRes.pass, true);
  assert.equal(result.evalRes.file, 'scripts/strategy/runner.js');
  assert.equal(result.evalRes.dir, 'strategy');
  assert.equal(result.sameInstance, true);
  assert.equal(result.loads, 1);
  assert.deepEqual(result.cycle, { a1: 1, a2: 2, fromB: 10 });
  assert.equal(ctx.vars.evaluated, true);

  // Security rejection inside worker
  await assert.rejects(
    () => runScriptWorker(makeWorkerCtx(files), 'return meo.require("../secrets.json");', { timeoutMs: 10000 }),
    /越界|跳出/,
  );
  await assert.rejects(
    () => runScriptWorker(makeWorkerCtx(files), 'return meo.require("node:fs");', { timeoutMs: 10000 }),
    /禁止加载/,
  );
});

test('GAP-142 static validation catches bad meo.require literals and bundle export packs transitive modules', async (t) => {
  const badFlow = { ...newFlow('bad require'), mode: 'script', script: 'const x = meo.require("node:child_process");' };
  const badRes = validate(badFlow);
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => /meo\.require/.test(String(e?.message || e))));

  const goodFlow = { ...newFlow('good require'), mode: 'script', script: 'const x = meo.require("strategy/entry");' };
  assert.deepEqual(validate(goodFlow).errors, []);

  // End-to-end bundle export & import with transitive script modules
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-mod-src-'));
  const dstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-mod-dst-'));
  t.after(() => {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dstDir, { recursive: true, force: true });
  });

  const srcStorage = createStorage(srcDir);
  const dstStorage = createStorage(dstDir);
  const scriptsRoot = path.join(srcDir, 'user-data', 'scripts');
  fs.mkdirSync(path.join(scriptsRoot, 'strategy'), { recursive: true });
  fs.mkdirSync(path.join(scriptsRoot, 'shared'), { recursive: true });
  fs.writeFileSync(path.join(scriptsRoot, 'strategy', 'entry.js'), 'const cfg = require("../shared/data"); module.exports = cfg;\n');
  fs.writeFileSync(path.join(scriptsRoot, 'shared', 'data.json'), JSON.stringify({ version: 1 }));

  const flow = await srcStorage.saveFlow({
    ...newFlow('Modular Flow'),
    project: 'mod_proj',
    mode: 'script',
    script: 'const m = meo.require("strategy/entry"); meo.log(JSON.stringify(m));',
  });

  const exported = await exportBundle({ storage: srcStorage, dataDir: srcDir }, { flowIds: [flow.id] });
  assert.equal(exported.min_engine_version, '1.2.0');
  const bundledPaths = exported.data_files.map((f) => f.path).sort();
  assert.deepEqual(bundledPaths, [
    'user-data/scripts/shared/data.json',
    'user-data/scripts/strategy/entry.js',
  ]);

  await importBundle({ storage: dstStorage, dataDir: dstDir }, exported);
  assert.equal(fs.existsSync(path.join(dstDir, 'user-data', 'scripts', 'strategy', 'entry.js')), true);
  assert.equal(fs.existsSync(path.join(dstDir, 'user-data', 'scripts', 'shared', 'data.json')), true);
});
