import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { startBackendServer } = require('../src/backend/server');
const { createMcpClient } = require('../scripts/lib/mcp-stdio.cjs');
const { revisionOf } = require('../src/backend/flow-revision');
const { getToolRisk } = require('../src/backend/agent-tools');
const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas');

test('fresh authenticated stdio client discovers lifecycle, checks instance and recovers revision-bound handoff', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-lifecycle-'));
  const token = randomUUID();
  const srv = await startBackendServer({port: 0, dataDir, authToken: token, registerHotkeys: false});
  const mcp = createMcpClient(dataDir);
  try {
    const post = async (route, body) => {
      const response = await fetch(srv.baseUrl + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Meo-Token': token },
        body: JSON.stringify(body || {}), signal: AbortSignal.timeout(18000) });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result).slice(0,400));
      assert.equal(JSON.stringify(result).includes(token), false);
      return result;
    };
    const check = await post('/api/mcp/check');
    assert.ok(check.ok, JSON.stringify(check));
    assert.equal(check.tool_count, TOOL_SCHEMAS.length);
    assert.equal(check.instance_id, srv.services.toolkit.instanceId);
    const names = (await mcp.rpc('tools/list')).tools.map(t => t.name);
    const guide = (await mcp.callTool('get_engine_guide', {topic:'task_lifecycle'})).data;
    for (const name of ['get_handoff_context','generate_flow_from_demo','get_run_report','run_auto_task','list_auto_tasks',
      'compare_flow_offline','adapt_ui_graph','preview_bundle','apply_bundle','undo_bundle','table_batch','inspect_ui_controls']) {
      assert.ok(names.includes(name), name);
      assert.ok(JSON.stringify(guide).includes(name), name);
    }
    const demo = await mcp.callTool('get_demo_recording', { demo_id:'practice_v1', frame_indices:[0,1] });
    assert.equal(demo.data.demo.sample_frames.length,2);
    assert.equal(demo.raw.content.filter(block => block.type === 'image').length,2);
    assert.equal(demo.data.demo.sample_frames[0].image_base64,undefined);
    const s = srv.services.storage;
    const flow = await s.createFlow({name:'Isolated report',mode:'script',script:'return 1;',params:[{key:'msg',type:'string'}],spec:{
      user_goal:'Inspect evidence',non_negotiables:['No input'],acceptance_rules:[{id:'ok',label:'Valid',type:'manual'}],
    }});
    const flow_id = flow.id;
    const revision = revisionOf(await s.loadFlow(flow_id));
    for (const [i, dry_run] of [false,true].entries()) {
      const run_id = 'run_1000_' + i;
      const folder = path.join(dataDir, 'runs', run_id);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'report.json'), JSON.stringify({ run_id, flow_id, status:'success', dry_run, started_at:1+i,
        finished_at:10+i, flow_revision: revision, acceptance:{ status:'passed', checks:[] }, variables:{secret:'hidden-test'} }));
    }
    const read = async () => (await mcp.callTool('get_handoff_context', {flow_id})).data;
    const record = await read();
    assert.equal(record.instance_id, check.instance_id);
    assert.equal(record.last_passed?.run_id, 'run_1000_0', JSON.stringify(record));
    assert.ok(!JSON.stringify(record).includes('hidden-test'));
    assert.equal((await mcp.callTool('get_run_report', {run_id:'run_1000_0'})).data.report.flow_revision, revision);
    const preview = await post('/api/bundles/preview', { bundle:{ format:'meo-flow-bundle', flows:[{ ...flow, name:'Revised' }] } });
    assert.ok(preview.preflight.length);
    const validate = s.validateFlow;
    const { runner } = srv.services;
    let release, entered;
    const holding = new Promise(resolve => { release = resolve; });
    const pending = new Promise(resolve => { entered = resolve; });
    s.validateFlow = async input => { entered(); await holding; return validate(input); };
    const start = runner.start(flow_id, { dryRun:true });
    try {
      await pending;
      assert.equal(runner.hasUnfinishedRuns(),true);
      const blocked = await mcp.callTool('apply_bundle', {preview_id:preview.preview_id,confirm:true});
      assert.equal(blocked.data.ok,false);
      assert.match(blocked.data.error,/请先停止/);
    } finally { release(); s.validateFlow = validate; }
    await runner.waitRun((await start).run_id);
    const updated = await post('/api/bundles/preview', { bundle:{ format:'meo-flow-bundle', flows:[{ ...flow, name:'Revised' }] } });
    const applied = await post('/api/bundles/apply', { preview_id: updated.preview_id });
    assert.equal((await read()).last_passed, null);
    await post('/api/bundles/undo', { rollback_id: applied.rollback_id });
    assert.equal((await read()).last_passed?.run_id, 'run_1000_0');
    assert.ok((await mcp.callTool('list_auto_tasks', { include_schedule: true })).data.schedule);
    const table = { flow_id, format:'csv', content:'ID,Text\n001,First\n002,Second', key_column:'ID', mapping:{msg:'Text'} };
    const peek = await mcp.callTool('table_batch', { ...table, action: 'preview' });
    assert.ok(peek.data.preview_id && !peek.raw.isError, JSON.stringify(peek.data));
    const made = await mcp.callTool('table_batch', { ...table, action:'create', preview_id:peek.data.preview_id });
    assert.ok(made.data.task_id && !made.data.started && !made.raw.isError, JSON.stringify(made.data));
    const plan = await mcp.callTool('run_auto_task', { task_id: made.data.task_id, plan_only: true });
    assert.ok(!plan.raw.isError && plan.data.ok, JSON.stringify(plan.data));
    assert.equal(srv.services.runner.activeRuns().length, 0);
    const stateFile = path.join(dataDir,'.runtime-session.json');
    fs.writeFileSync(stateFile, JSON.stringify({port:1,pid:process.pid,baseUrl:'http://127.0.0.1:1'}));
    assert.equal((await post('/api/mcp/check')).ok, false);
  } finally {
    await mcp.close();
    await srv.shutdown();
    fs.rmSync(dataDir, {recursive:true,force:true});
  }
});

test('write and observation policies remain distinct', () => {
  for (const t of ['preview_bundle','get_bundle_rollback','get_handoff_context','compare_flow_offline']) assert.equal(getToolRisk(t),'read');
  for (const t of ['apply_bundle','undo_bundle']) assert.equal(getToolRisk(t),'destructive');
  assert.equal(getToolRisk('run_auto_task', {plan_only:true}), 'read');
  assert.equal(getToolRisk('generate_flow_from_demo', {save:true}), 'write');
  assert.equal(getToolRisk('adapt_ui_graph', {mode:'apply'}), 'destructive');
  assert.equal(getToolRisk('table_batch',{action:'create'}), 'write');
});
