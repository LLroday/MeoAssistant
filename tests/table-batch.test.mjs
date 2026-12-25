import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const require = createRequire(import.meta.url);
const { createAutoTaskManager } = require('../src/backend/auto-tasks');
const { parseTable, formatRows } = require('../src/backend/table-data');

const args = {
  flow_id: 'f', format: 'csv', key_column: 'ID',
  content: '\ufeffID,Text,Count,Active,Extra\r\n001,"A,B",1,true,unused-column\r\n002,"a""b\nc",2,false,\r\n003,end,3,1,',
  mapping: { msg: 'Text', n: 'Count', enable: 'Active' },
};
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'meo-table-'));
  const flow = { id:'f',name:'Test',project:'p',
    params:[{key:'msg',type:'string'},{key:'n',type:'number',min:1,max:5},{key:'password',type:'string'}],
    options:[{key:'enable',type:'boolean'}] };
  const calls = [];
  const runner = {
    async start(id,opts){ calls.push(opts); return {run_id:'run_' + calls.length}; },
    async waitRun(id){ return {status:id === 'run_2' ? 'error' : 'success'}; },
    getArtifacts(id){ return [{ id:'art',kind:'record',title:'=unsafe',summary:'row ' + id,data:{private:'hidden'} }]; },
  };
  const options = { dataDir, runner, autoStartTick:false, storage:{loadFlow: async () => flow} };
  let mgr = createAutoTaskManager(options);
  t.after(() => { mgr.shutdown(); fs.rmSync(dataDir,{force:true,recursive:true}); });
  const preview = (extra={}) => mgr.tableBatch({ ...args, action:'preview', ...extra });
  const create = (preview_id, extra={}) => mgr.tableBatch({ ...args, action:'create', preview_id, ...extra });
  const output = async (id, action='export_results') => JSON.parse((await mgr.tableBatch({action,task_id:id})).content);
  return {dataDir,flow,calls,runner,preview,create,output,get mgr(){return mgr;},
    restart(){mgr.shutdown();mgr = createAutoTaskManager(options);} };
}

test('Preview CSV quoting, typed mapping and unique keys without a write; changed flows and stale previews fail closed', async t => {
  const x = fixture(t);
  const p = await x.preview();
  assert.deepEqual(p.first,{row_key:'001',options:{msg:'A,B',n:1,enable:true}});
  assert.equal(p.total,3);
  assert.deepEqual(p.errors,[]);
  assert.ok(!p.fields.some(s=>s.key==='password'));
  for (const content of [args.content.replace('002','001'), args.content.replace('end,3,1','end,13,1'),
      args.content.replace('1,true','1,yes')]) {
    const result = await x.preview({content});
    assert.ok(result.errors[0].row);
    assert.equal(result.preview_id,'');
  }
  assert.equal((await x.preview({mapping:{typo:'Count'}})).preview_id,'');
  await assert.rejects(x.create(p.preview_id,{content:args.content.replace('end','other')}),/变更/);
  x.flow.params[0].label = 'Changed';
  await assert.rejects(x.create(p.preview_id),/变更/);
  await assert.rejects(x.preview({dryRun:true}),/dryRun/);
  assert.deepEqual(fs.readdirSync(x.dataDir),[]);
  assert.deepEqual(x.calls,[]);
});

test('Table uses ordinary manual queue, exports known failures only, and replays only explicitly selected rows after restart', async t => {
  const x = fixture(t);
  const result = await x.create((await x.preview()).preview_id);
  const id = result.task_id;
  const task = x.mgr.get(id);
  assert.equal(task.enabled,false);
  assert.equal(task.trigger.type,'manual');
  assert.equal(task.steps[1].options.msg,'a"b\nc');
  assert.ok(!JSON.stringify(task).includes('unused-column'));
  assert.deepEqual(x.calls,[]);
  assert.equal((await x.mgr.runNow(id)).status,'partial');
  assert.deepEqual(x.calls.map(c=>c.options.n),[1,2,3]);
  x.restart();
  const rows = await x.output(id);
  assert.deepEqual(rows.map(r=>r.status),['success','error','success']);
  assert.deepEqual(rows.map(r=>r.row_key),['001','002','003']);
  assert.equal(rows[1].artifacts[0].summary,'row run_2');
  assert.ok(!JSON.stringify(rows).includes('hidden'));
  const failed = await x.output(id,'export_failed');
  assert.deepEqual(failed,[{ID:'002',Text:'a"b\nc',Count:2,Active:false}]);
  const corrected = {format:'json',content:JSON.stringify([{...failed[0],Count:4}])};
  const correctedTask = await x.create((await x.preview(corrected)).preview_id,corrected);
  assert.equal(x.mgr.get(correctedTask.task_id).steps.length,1);
  assert.equal(x.mgr.get(correctedTask.task_id).steps[0].id,task.steps[1].id);
  assert.throws(()=>x.mgr.update(id,{steps:task.steps.slice(0,2)}),/映射/);
  await assert.rejects(x.mgr.runNow(id),/核实/);
  const plan = await x.mgr.preview(id);
  assert.equal(plan.items[1].row_key,'002');
  await x.mgr.runNow(id,{resume_plan_id:plan.plan_id,decisions:[{item_id:plan.items[1].item_id,action:'retry'}]});
  assert.deepEqual(x.calls.map(c=>c.options.n),[1,2,3,2]);
  assert.deepEqual(await x.output(id,'export_failed'),[]);
  await assert.rejects(x.mgr.runNow(id,{ignore_checkpoint:true}),/核实/);
  x.flow.id = 'changed';
  await assert.rejects(x.mgr.runNow(correctedTask.task_id),/流程版本/);
});

test('Missing receipts and not-started rows cannot be treated as known failures', async t => {
  const x = fixture(t);
  x.runner.waitRun = async () => { throw new Error('response lost'); };
  const {task_id} = await x.create((await x.preview()).preview_id);
  await x.mgr.runNow(task_id);
  assert.deepEqual((await x.output(task_id)).map(r=>r.status),['unknown','pending','pending']);
  assert.deepEqual(await x.output(task_id,'export_failed'),[]);
  assert.equal(x.calls.length,1);
});

test('Sharing omits private row trees and rejects explicit exports including indirect calls', async t => {
  const x = fixture(t);
  const {task_id} = await x.create((await x.preview()).preview_id);
  const parent = x.mgr.create({name:'caller',steps:[{type:'auto_task',auto_task_id:task_id}]});
  const independent = x.mgr.create({name:'ordinary',steps:[{flow_id:'f'}]});
  assert.throws(()=>x.mgr.exportTask(task_id),/单独分享基础流程/);
  assert.throws(()=>x.mgr.exportTask(parent.id),/单独分享基础流程/);
  const nodes = x.mgr.collectTaskTree([task_id,parent.id,independent.id],{includeAncestors:true});
  assert.deepEqual(nodes.map(t=>t.id),[independent.id]);
  assert.ok(!JSON.stringify(nodes).includes('A,B'));
});

test('Strict input boundaries and formula neutralization for spreadsheet export', () => {
  for (const s of ['A,A\n1,2','A,B\n1','A\n"open','A\nx"y','A\n"x"y','__proto__\n1']) assert.throws(()=>parseTable(s,'csv'));
  assert.throws(()=>parseTable('[null]','json'));
  assert.throws(()=>parseTable('x\n'+'a\n'.repeat(501),'csv'));
  const csv = formatRows([{ '=key':' =1+2', title:'\t@call', value:'-4', note:'"x",y' }],'csv');
  assert.match(csv,/"'=key"/);
  assert.match(csv,/"' =1\+2"/);
  assert.match(csv,/"'\t@call"/);
  assert.match(csv,/"'-4"/);
  assert.match(csv,/"""x"",y"/);
});
