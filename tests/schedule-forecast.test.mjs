import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { createAutoTaskManager } = require('../src/backend/auto-tasks');
const { createScheduler } = require('../src/backend/scheduler');
const { createRunAdmission } = require('../src/backend/run-admission');
const { detectConflicts } = require('../src/backend/schedule-forecast');
const { blocked } = require('../src/backend/schedule-policy');
const handler = require('../src/engine/handlers/system')['system.schedule_run'];

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-forecast-'));
  const calls = [], effects = [];
  const now = new Date(2026, 7, 10, 10).getTime();
  const runner = {
    activeRuns: () => [],
    async start(id, opts) { calls.push({id, opts}); return {run_id: 'r' + calls.length}; },
    async waitRun() { return {status: 'success'}; },
  };
  const storage = { loadFlow: async id => ({id, target: { window_title: id }}) };
  const scheduler = createScheduler({ dataDir, runner, storage });
  const mgr = createAutoTaskManager({ dataDir, runner, storage, scheduler, autoStartTick: false,
    nowFn: () => now, systemActionImpl: async () => { effects.push(1); return {ok:true}; } });
  t.after(() => { scheduler.shutdown(); mgr.shutdown(); fs.rmSync(dataDir,{recursive:true,force:true}); });
  const task = (name, more={}) => mgr.create({ name, enabled:true,
    trigger:{ type:'interval', interval_minutes:60, max_runs:2 },
    steps:[{ flow_id:name }], post_action:{ type:'lock' }, ...more });
  return { now, calls, effects, runner, task, mgr, scheduler, dataDir };
}

test('Forecast shares recurrence, checkpoints and channels and performs no input or writes', async t => {
  const x = fixture(t);
  const a = x.task('a'), b = x.task('b'), c = x.task('c', {execution_mode:'child_session'});
  const d = x.task('d',{steps:[{ flow_id:'d',input_mode:'background_msg' }]});
  const e = x.task('e',{steps:[{ flow_id:'e',input_mode:'background_msg' }]});
  const s = await x.scheduler.schedule({flow_id:'one',input_mode:'background_msg',conflict_policy:'skip'});
  x.scheduler.get(s.id).run_at = x.now + 3600000;
  x.runner.activeRuns = () => [{run_id:'rx',flow_id:'z',dry_run:true,input_mode:'foreground'}];
  const files = () => fs.readdirSync(x.dataDir).map(p => fs.readFileSync(path.join(x.dataDir,p),'utf8'));
  const before = files();
  const report = await x.mgr.schedulePreview();
  assert.deepEqual(files(), before);
  assert.equal(report.to - report.from, 86400000);
  assert.equal(report.entries.length, 11);
  const find = task => report.entries.find(r=>r.id===task.id);
  assert.equal(find(a).conflicts[0].certainty, 'exclusive');
  assert.equal(find(b).conflicts[0].id, a.id);
  assert.equal(find(s).conflict_policy, 'skip');
  for (const row of [c,d,e,s]) assert.equal(find(row).conflicts.length, 0);
  assert.equal(find(c).end_at, null);
  assert.deepEqual(x.calls, []);
  assert.deepEqual(x.effects, []);
});

test('Time estimates are distinguished from unknown duration and pre-dispatch locks', async () => {
  const make = (id,run_at,end_at) => ({id,run_at,end_at,resources:['foreground:local'],immediate:['foreground:local'],conflicts:[]});
  const entries = detectConflicts([make('a',10,30),make('b',20,null),make('c',31,null)]);
  assert.equal(entries[0].conflicts[0].certainty,'estimated');
  assert.equal(entries[2].conflicts[0].certainty,'unknown');
  const admission = createRunAdmission(new Map([['id', {record:{flow_name:'active'},ownsResources:true,ownsForeground:true}]]));
  assert.throws(() => admission.checkOwnership({executionMode:'local',inputMode:'foreground'}), {code:'RESOURCE_BUSY'});
  await assert.rejects(admission.prepare({admissionDeadline:Date.now()-10}, () => assert.fail()), {code:'RESOURCE_BUSY'});
  assert.equal(blocked({conflict_policy:'wait'},'busy',500,500).status,'skipped');
});

test('Only an explicit pre-admission refusal can wait, skip or expire. No dispatch replay after acceptance', async t => {
  const x = fixture(t);
  const busy = () => Object.assign(new Error('busy'), {code:'RESOURCE_BUSY'});
  let starts = 0;
  x.runner.start = async () => { starts++; throw busy(); };
  const skip = x.task('skip',{conflict_policy:'skip'});
  const missed = await x.mgr.runNow(skip.id,{source:'schedule'});
  assert.equal(missed.status,'skipped');
  assert.equal(missed.steps[0].attempts[0].dispatch,'rejected');
  assert.equal(starts,1);
  assert.deepEqual(x.effects,[]);
  const wait = x.task('wait',{conflict_policy:'wait',wait_limit_sec:1});
  const result = await x.mgr.runNow(wait.id,{source:'schedule'});
  assert.equal(result.status,'skipped');
  assert.match(result.error,/过期/);
  const held = x.task('held',{conflict_policy:'wait',wait_limit_sec:10});
  const done = x.mgr.runNow(held.id,{source:'schedule'});
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(x.mgr.getActiveExecutions()[0].waiting_until);
  await x.mgr.stop(held.id);
  assert.equal((await done).status,'stopped');
  let n = 0;
  x.runner.start = async () => {
    if (++n === 1) throw busy();
    return {run_id:'one'};
  };
  x.runner.waitRun = async () => { throw busy(); };
  const retried = await x.mgr.runNow(x.task('retry',{conflict_policy:'wait',wait_limit_sec:5}).id,{source:'schedule'});
  assert.equal(n,2);
  assert.equal(retried.steps[0].attempts[0].status,'unknown');
  assert.equal(retried.steps[0].attempts[0].run_id,'one');
  assert.deepEqual(x.effects,[]);
});

test('One-shot schedules preserve bounded wait across restart, can be cancelled, and expire safely', async t => {
  const x = fixture(t);
  const payload = {flow_id:'a',conflict_policy:'wait',wait_limit_sec:20};
  const s = await x.scheduler.schedule(payload);
  await assert.rejects(x.scheduler.schedule({...payload,wait_limit_sec:0}),/wait_limit_sec/);
  x.runner.activeRuns = () => [{flow_id:'a'}];
  const waiting = await x.scheduler.runNow(s.id);
  assert.ok(waiting.deferred);
  assert.ok(waiting.schedule.waiting_until);
  x.scheduler.shutdown();
  const reload = createScheduler({dataDir:x.dataDir,runner:x.runner});
  try {
    const restored = reload.get(s.id);
    assert.equal(restored.waiting_until, waiting.schedule.waiting_until);
    restored.waiting_until = Date.now() - 1;
    x.runner.activeRuns = () => [];
    assert.equal((await reload.runNow(s.id)).skipped,true);
    x.runner.start = async () => { throw Object.assign(new Error('busy'), {code:'RESOURCE_BUSY'}); };
    const next = await reload.schedule(payload);
    assert.ok((await reload.runNow(next.id)).deferred);
    assert.equal(reload.cancel(next.id),true);
    assert.equal((await reload.runNow(next.id)).ok,false);
    const skip = await reload.schedule({...payload,conflict_policy:'skip'});
    assert.ok((await reload.runNow(skip.id)).skipped);
    assert.deepEqual(x.calls,[]);
  } finally { reload.shutdown(); }
});

test('Blueprint schedule node passes policy and rejects invalid wait even on dry run', async () => {
  let sent;
  const ctx = {log(){},render:s=>s,host:{scheduleRun:async p => {sent=p;return {id:'x'};}}};
  const props = {delaySeconds:60,conflict_policy:'wait',wait_limit_sec:42};
  await handler(ctx,{id:'n'},props,{});
  assert.equal(sent.wait_limit_sec,42);
  assert.equal(sent.conflict_policy,'wait');
  await assert.rejects(handler({...ctx,dryRun:true},{id:'n'},{...props,wait_limit_sec:0},{}),/wait_limit_sec/);
});
