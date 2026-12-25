import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createStorage } = require('../src/backend/storage');
const { createAutoTaskManager } = require('../src/backend/auto-tasks');
const { createProjectStore } = require('../src/backend/projects');
const { createToolkit } = require('../src/backend/tools');
const { previewBundle, applyBundle, undoBundle, lastBundle } = require('../src/backend/bundle-changes');

async function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-version-'));
  const projectStore = createProjectStore(dataDir);
  const storage = createStorage(dataDir, { projectStore });
  const autoTaskManager = createAutoTaskManager({ dataDir, storage, autoStartTick: false });
  t.after(() => { autoTaskManager.shutdown(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const services = { dataDir, storage, projectStore, autoTaskManager };
  const flow = await storage.createFlow({ name: '旧版', mode: 'script', script: 'return 1;' });
  const task = autoTaskManager.create({ name: '原任务', enabled: true, trigger: { type: 'interval', interval_minutes: 5 },
    steps: [{ id: 'one', type: 'flow', flow_id: flow.id, options: { count: 10 } }] });
  const doc = { format: 'meo-flow-bundle', name: '新版', flows: [{ ...flow, name: '新版', script: 'return 2;' }],
    auto_tasks: [{ ...task, enabled: false, steps: [{ ...task.steps[0], options: { count: 42 } }] }],
    data_files: [{ path: 'user-data/report.txt', encoding:'utf8', content: 'new' }] };
  return { services, doc, flow, task, file: path.join(dataDir, 'user-data/report.txt') };
}

test('upgrade stages changes without side effects, preserves per-step identity and local settings, durable undo', async t => {
  const { services: s, doc, flow, task, file } = await setup(t);
  const a = s.autoTaskManager;
  const plan = await previewBundle(s, doc);
  assert.equal(plan.blocked, false);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await s.storage.loadFlow(flow.id)).name, '旧版');
  assert.equal(lastBundle(s), null);
  const version = await applyBundle(s, plan.preview_id);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new');
  assert.equal((await s.storage.loadFlow(flow.id)).name, '新版');
  assert.equal(a.get(task.id).steps[0].id, task.steps[0].id);
  assert.equal(a.get(task.id).steps[0].options.count, 10);
  assert.equal(a.get(task.id).enabled, true);
  assert.equal(a.get(task.id).state.next_run_at, task.state.next_run_at);
  assert.equal(lastBundle({storage: createStorage(s.dataDir)}).id, version.rollback_id);
  await undoBundle(s, version.rollback_id);
  assert.equal(lastBundle(s), null);
  assert.equal((await s.storage.loadFlow(flow.id)).name, '旧版');
  assert.equal(fs.existsSync(file), false);
  assert.equal(a.get(task.id).name, '原任务');
});

test('stop on stale preview, changed progress, active run, invalid schema and protected file', async t => {
  const { services: s, doc, flow, task, file } = await setup(t);
  await assert.rejects(previewBundle(s, { ...doc, data_files: [{ path: '.bundle-undo/latest.json',encoding:'utf8',content:'x' }] }), /user-data/);
  await assert.rejects(previewBundle(s, { ...doc, data_files: [{ path:'user-data/report.txt',encoding:'utf8' }] }), /编码无效/);
  await assert.rejects(previewBundle(s, { ...doc, data_files: [{ path:'user-data/report.txt',encoding:'base64',content:'??' }] }), /编码无效/);
  await assert.rejects(previewBundle(s, { ...doc, flows: [{ id: '..' }] }), /ID/);
  const p = await previewBundle(s, doc);
  await s.storage.saveFlow({ ...flow, name: '期间编辑' });
  await assert.rejects(applyBundle(s, p.preview_id), /文件已变更/);
  assert.equal(fs.existsSync(file), false);
  const p2 = await previewBundle(s, doc);
  s.runner = {activeRuns: () => [{}]};
  await assert.rejects(applyBundle(s, p2.preview_id), /停止/);
  delete s.runner;
  const v = await applyBundle(s, (await previewBundle(s,doc)).preview_id);
  s.autoTaskManager.update(task.id, { name: '新进度' });
  await assert.rejects(undoBundle(s, v.rollback_id), /文件已变更/);
  assert.equal(s.autoTaskManager.get(task.id).name, '新进度');
  assert.equal(fs.existsSync(file), true);
});

test('atomic write failure midway restores original state without consuming the last good rollback point', async t => {
  const { services: s, doc, flow, file } = await setup(t);
  const original = fs.renameSync;
  const p = await previewBundle(s, doc);
  fs.renameSync = function(src, dest) {
    if (dest === file) throw new Error('simulated disk full');
    return original(src, dest);
  };
  try { await assert.rejects(applyBundle(s, p.preview_id), /disk full/); }
  finally { fs.renameSync = original; }
  assert.equal(lastBundle(s), null);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await s.storage.loadFlow(flow.id)).name, '旧版');
});

test('missing resources and invalid graphs never become active', async t => {
  const { services:s, doc, flow } = await setup(t);
  const first = await previewBundle(s, { ...doc, external_files: [{ path:'user-data/file.bin' }] });
  assert.equal(first.blocked,true);
  await assert.rejects(applyBundle(s, first.preview_id), /依赖/);
  fs.mkdirSync(path.join(s.dataDir,'user-data'), { recursive:true });
  fs.writeFileSync(path.join(s.dataDir,'user-data/file.bin'),'x');
  const wrong = await previewBundle(s,{...doc,external_files:[{path:'user-data/file.bin',size:1,sha256:'0'.repeat(64)}]});
  assert.equal(wrong.blocked,true);
  const invalid = await previewBundle(s,{...doc, flows:[{...flow,mode:'blueprint',nodes:[],edges:[]}]});
  assert.equal(invalid.blocked,true);
  assert.match(invalid.dependency_warnings.join(), /开始/);
});

test('compatible presets are preserved without reviving removed configuration keys', () => {
  const { mergeUserConfigOnUpgrade } = require('../src/backend/bundles');
  const opt = {key:'limit',type:'number'};
  const res = mergeUserConfigOnUpgrade({ options:[opt], option_presets:[{name:'Work',values:{limit:7,removed:5}}] },
    { options:[opt], option_presets:[{name:'Work',values:{limit:1}},{name:'Alt',values:{limit:2}}] });
  assert.equal(res.preservedPresets,1);
  assert.deepEqual(res.flow.option_presets.map(p=>p.values), [{limit:7},{limit:2}]);
  assert.equal(res.dropped.length,1);
});

test('valid flow ID cannot deadlock import and a crash marker is resolved before a new scheduler starts', { timeout: 5000 }, async t => {
  const { services:s, doc, file, flow } = await setup(t);
  doc.flows.push({...flow,id:'__bundle_change__'});
  const preview = await previewBundle(s, doc);
  const version = await applyBundle(s,preview.preview_id);
  const journal = path.join(s.dataDir,'.bundle-undo','latest.json');
  const marker = JSON.parse(fs.readFileSync(journal));
  fs.writeFileSync(journal,JSON.stringify({...marker,status:'pending'}));
  fs.unlinkSync(file);
  const { recoverInterruptedBundle } = require('../src/backend/bundle-journal');
  assert.equal(recoverInterruptedBundle(s.dataDir), version.rollback_id);
  assert.equal(lastBundle(s), null);
  assert.equal((await s.storage.loadFlow(flow.id)).name,'旧版');
  assert.equal(await s.storage.loadFlow('__bundle_change__'),null);
});

test('undo does not re-arm stale deadlines from before startup', async t => {
  const { services:s, doc, task } = await setup(t);
  s.autoTaskManager.shutdown();
  const disk = path.join(s.dataDir,'auto-tasks.json');
  const state = JSON.parse(fs.readFileSync(disk));
  state.tasks[0].state.next_run_at = Date.now()-600000;
  fs.writeFileSync(disk,JSON.stringify(state));
  s.autoTaskManager = createAutoTaskManager({dataDir:s.dataDir,storage:s.storage,autoStartTick:false});
  try {
    const next = s.autoTaskManager.get(task.id).state.next_run_at;
    assert.ok(next > Date.now());
    const version = await applyBundle(s,(await previewBundle(s,doc)).preview_id);
    await undoBundle(s,version.rollback_id);
    assert.equal(s.autoTaskManager.get(task.id).state.next_run_at,next);
  } finally { s.autoTaskManager.shutdown(); }
});

test('partial readiness and missing secondary targets cannot produce a green preflight', async () => {
  const { runBundleEnvCheck } = require('../src/backend/bundle-env-check');
  const result = await runBundleEnvCheck({
    storage:{loadFlow:async id => ({id,target:{window_title:id}})},
    runner:{
      healthInfo:async () => ({readiness:{status:'degraded',degradations:[{severity:'error',reason:'helper offline'}]},
        vision:{pro_available:true,effective_backend:'pro'},ocr_detail:{effective_backend:'onnx',profiles:{fast:{ready:true},accurate:{ready:true}}}}),
      listWindows: async () => [{title:'First',self_elevated:true,client_width:800,client_height:600}],
    },
  }, {flowIds:['First','Second']});
  assert.equal(result.overall,'error');
  assert.match(result.checks.find(c => c.id === 'other_windows').summary,/Second/);
});

test('MCP requires explicit confirmation and disables imported lightweight schedules', async t => {
  const { services: s, task } = await setup(t);
  const { runTool } = createToolkit(s);
  const preview = await runTool('preview_bundle', { bundle: { format:'meo-auto-task', task: { ...task, id:'second' } } });
  assert.ok(preview.preview_id, preview.error);
  assert.equal((await runTool('apply_bundle', {preview_id: preview.preview_id})).ok, false);
  const result = await runTool('apply_bundle', { preview_id: preview.preview_id, confirm: true });
  assert.ok(result.ok, result.error);
  assert.equal(s.autoTaskManager.get('second').enabled, false);
  const last = await runTool('get_bundle_rollback');
  assert.equal(last.version.id, result.rollback_id);
  assert.equal((await runTool('undo_bundle', { rollback_id: last.version.id, confirm: true })).ok, true);
  assert.ok(!s.autoTaskManager.get('second'));
});
