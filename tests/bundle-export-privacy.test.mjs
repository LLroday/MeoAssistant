import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { exportBundle } = require('../src/backend/bundles');
const { practicePng } = require('../src/backend/demo-practice');
const { inspectBundle, scanText, verifyReviews, checkBundleSize } = require('../src/backend/bundle-privacy');
const { shareProblem } = require('../src/shared/bundle-privacy');
const { startBackendServer } = require('../src/backend/server');
const { createMcpClient } = require('../scripts/lib/mcp-stdio.cjs');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bundle-review-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function fixture(t) {
  const dataDir=workspace(t);
  const user=path.join(dataDir,'user-data');
  fs.mkdirSync(path.join(user,'routes'),{recursive:true});
  fs.writeFileSync(path.join(user,'routes','private.meoroute.json'),JSON.stringify({project:'office',points:[1,2,3]}));
  fs.writeFileSync(path.join(user,'catalog.csv'),'item,count');
  const id='sample',rows=[{path:'routes/private.meoroute.json',enabled:true}];
  const flow={id,project:'office',script:'return 1',nodes:[],description:'a'.repeat(250),
    bundle_files:['routes/*','catalog.csv'],spec:{inputs:['D:/private/demo.exe']},
    options:[{key:'destinations',type:'plan_list',source:{kind:'routes'},default:rows}],
    option_values:{destinations:rows},option_presets:[{values:{destinations:rows}}],
    params:[{key:'custom_route_path',default:'routes/private.meoroute.json'}],
    param_presets:[{values:{custom_route_path:'routes/private.meoroute.json',nested:{path:'E:/private/f.txt'}}}]};
  const task={id:'task',name:'demo',enabled:true,history:[1],state:{completed:true},checkpoint:{enabled:true,reset_hour:6,private_state:7},
    steps:[{type:'flow',flow_id:id,options:{destinations:rows}}]};
  const entry={graph:{id:'graph',screens:{a:{refs:[{file:'a.png'},{file:'b.png'}]}}},
    ref_files:{'a.png':practicePng(2),'b.png':practicePng(2)}};
  const services={dataDir,
    projectStore:{get:()=>({id:'office'}),listKnowledge:()=>[{id:'rule',title:'rule',detail:flow.description,evidence:'run_1234567890123_1'}]},
    storage:{listFlows:async()=>[flow],loadFlow:async()=>flow,listAssets:async()=>[]},
    autoTaskManager:{collectTaskTree:()=>[task]},
    uiGraphStore:{exportProjectGraphs:()=>[structuredClone(entry)]}};
  return {flow,task,entry,services,opts:{autoTaskIds:['task']}};
}
const approvals = list=>list.map(({sha256})=>({sha256,approved:true,rects:[]}));

test('export budget uses final serialized UTF-8 bytes including metadata',()=>{
  const b={title:'示例'};
  const n=Buffer.byteLength(JSON.stringify(b));
  assert.equal(checkBundleSize(b,n),b);
  assert.throws(()=>checkBundleSize(b,n-1),/139 MiB/);
});

test('strict share keeps knowledge and reset policy, strips routes from matching presets, overrides, and discovery',async t=>{
  const {services,flow,task,opts}=fixture(t);
  const review=await exportBundle(services,{...opts,privacyMode:'review'});
  assert.deepEqual(review.issues,[]);
  assert.equal(review.images.length,1);
  assert.equal(review.images[0].count,2);
  const bundle=await exportBundle(services,{...opts,privacyMode:'strict',imageReviews:approvals(review.images)});
  assert.equal(bundle.knowledge[0].detail,flow.description);
  assert.equal(bundle.flows[0].description,flow.description);
  assert.deepEqual(bundle.auto_tasks[0].checkpoint,{enabled:true,reset_hour:6});
  assert.equal(bundle.auto_tasks[0].enabled,false);
  assert.equal(bundle.sanitized.privacy.excluded_routes,1);
  assert.deepEqual(bundle.data_files.map(f=>f.path),['user-data/catalog.csv']);
  assert.doesNotMatch(JSON.stringify(bundle),/private|1234567890123|[DE]:\//);
  assert.equal(task.enabled,true);
  assert.equal(flow.option_values.destinations.length,1);
  const optIn=await exportBundle(services,{...opts,includeRoutes:true,privacyMode:'strict',imageReviews:approvals(review.images)});
  assert.equal(optIn.flows[0].option_values.destinations.length,1);
  assert.equal(optIn.data_files.length,2);
});

test('unmasked images cannot carry invisible data or alternate previews',async t=>{
  const {services,entry,opts}=fixture(t);
  const raw = Buffer.from(entry.ref_files['a.png'],'base64');
  const { pngChunk } = require('../src/backend/bundle-image-privacy-png');
  entry.ref_files['a.png']=Buffer.concat([raw,Buffer.from('extra')]).toString('base64');
  entry.ref_files['b.png']=Buffer.concat([raw.subarray(0,33),pngChunk('iTXt',Buffer.from('hidden')),raw.subarray(33)]).toString('base64');
  const review=await exportBundle(services,{...opts,privacyMode:'review'});
  assert.deepEqual(review.issues.map(i=>i.code),['hidden_image_data','hidden_image_data']);
});

test('review blocks unapproved, stale, missing, orphaned and dual-use image edits',async t=>{
  const {services,entry,opts}=fixture(t);
  const preview=await exportBundle(services,{...opts,privacyMode:'review'});
  const reviews=approvals(preview.images);
  assert.throws(()=>verifyReviews(preview.images,[]));
  assert.throws(()=>verifyReviews(preview.images,[{...reviews[0],approved:false}]));
  assert.throws(()=>verifyReviews(preview.images,[{...reviews[0],rects:[[0,1,1,1]]}]));
  const b=await exportBundle(services,opts);
  b.assets.push({name:'same.png',base64:entry.ref_files['a.png']});
  const pair=inspectBundle(b,false,false);
  assert.equal(pair.images[0].can_mask,false);
  assert.throws(()=>verifyReviews(pair.images,[{...reviews[0],rects:[[0,0,1,1]]}]));
  entry.ref_files['a.png']=practicePng(7);
  entry.ref_files['b.png']=practicePng(7);
  await assert.rejects(exportBundle(services,{...opts,privacyMode:'strict',imageReviews:reviews}),/变化/);
  delete entry.ref_files['b.png'];
  entry.ref_files['extra.png']=practicePng(1);
  const changed=await exportBundle(services,{...opts,privacyMode:'review'});
  assert.deepEqual(changed.issues.map(i=>i.code),['missing_reference','orphan_reference']);
  await assert.rejects(exportBundle(services,{...opts,privacyMode:'strict',imageReviews:reviews}),/缺失/);
  await assert.rejects(exportBundle(services,{...opts,privacyMode:'review',sanitize:false}),/净化/);
});

test('route sources in parameter schemas, step overrides and nested calls do not escape by using arbitrary keys',async t=>{
  const {services,flow,task,opts}=fixture(t);
  const data=[{id:'private-recording',strokes:[{points:[[42,65]]}]}];
  flow.params.push({key:'trips',type:'plan_list',source:{kind:'routes'},default:data});
  flow.param_values={trips:data};
  flow.param_presets[0].values.trips=data;
  flow.nodes.push({type:'control.subflow',values:{flowId:flow.id,params:{trips:data}}});
  task.steps[0].params={trips:data};
  const review=await exportBundle(services,{...opts,privacyMode:'review'});
  const bundle=await exportBundle(services,{...opts,privacyMode:'strict',imageReviews:approvals(review.images)});
  assert.doesNotMatch(JSON.stringify(bundle),/private-recording|strokes/);
  assert.equal(flow.param_values.trips.length,1);
});

test('sensitive fields report locations only, code and nested JSON are checked without execution',async t=>{
  const {services,flow,opts}=fixture(t);
  flow.script='return "E:/private/file.exe"';
  const result=await exportBundle(services,{...opts,privacyMode:'review'});
  assert(result.issues.some(i=>i.location.endsWith('.script')));
  assert(!JSON.stringify(result.issues).includes('private'));
  assert(shareProblem('\\\\server\\home\\my file'));
  assert.equal(shareProblem('new RegExp("count\\\\s*value\\\\s*")'),'');
  const reasons=[];
  scanText({data:JSON.stringify({uid:12345,route_queue:[1],nested:{api_key:'example'}})},false,(code)=>reasons.push(code));
  assert(reasons.includes('route_value')&&reasons.includes('private_field'));
});

test('public API and authenticated stdio agree on review, export, and preview above generic 25 MiB',async t=>{
  const dataDir=workspace(t);
  const authToken=randomUUID();
  const app=await startBackendServer({port:0,dataDir,authToken,registerHotkeys:false});
  const mcp=createMcpClient(dataDir);
  try {
    const flow=await app.services.storage.createFlow({name:'Test',mode:'script',script:'return 1;'});
    const args={flow_id:flow.id};
    const names=(await mcp.rpc('tools/list')).tools.map(t=>t.name);
    assert(names.includes('review_bundle_export')&&names.includes('export_bundle'));
    const review=(await mcp.callTool('review_bundle_export',args)).data;
    assert.equal(review.ok,true);
    const resp=await fetch(app.baseUrl+'/api/bundles/export',{method:'POST',headers:{'X-Meo-Token':authToken,'Content-Type':'application/json'},
      body:JSON.stringify({...args,privacy_mode:'review'}),signal:AbortSignal.timeout(5000)});
    const preview=await resp.json();
    assert.deepEqual(preview.summary,review.summary);
    assert.equal((await mcp.callTool('export_bundle',{...args,image_reviews:[]})).data.ok,false);
    const r=(await mcp.callTool('export_bundle',{...args,confirm:true,image_reviews:[]})).data;
    assert.equal(r.ok,true);
    assert.equal(path.dirname(r.file_path),path.join(dataDir,'.bundle-exports'));
    const pack=JSON.parse(fs.readFileSync(r.file_path));
    pack.data_files=[{path:'user-data/catalog.txt',encoding:'utf8',content:'A'.repeat(25*1024*1024+1)}];
    const plan=(await mcp.callTool('preview_bundle',{bundle:pack})).data;
    assert.equal(plan.ok,true,plan.error);
    assert(plan.preview_id);
    assert(!fs.existsSync(path.join(dataDir,'user-data','catalog.txt')));
  } finally {await mcp.close();await app.shutdown();}
});
