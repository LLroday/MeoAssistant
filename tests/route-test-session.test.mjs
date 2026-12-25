import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createRunner } = require('../src/backend/runner');
const wh = require('../src/engine/winhelper');

test('route tests require the requested session, own foreground and release it', async () => {
  const graph = {
    id:'default', project:'demo', screens:{
      a:{id:'a',detect:{all:[{kind:'cursor_state',expectPointerLocked:true}]}},
      b:{id:'b',detect:{all:[{kind:'cursor_state',expectPointerLocked:false}]}},
    }, edges:[{id:'e',from:'a',to:'b',action:{kind:'key',key:'x',times:3}}],
  };
  const window = {hwnd:99,title:'Fixture',client_width:1920,client_height:1080};
  const old = wh.call, keys = [];
  let unblock, ready;
  const gate = new Promise(r=>{unblock=r;});
  const entered = new Promise(r=>{ready=r;});
  wh.call = async (method, args) => {
    if (method === 'find_window' || method === 'window_info') return window;
    if (method === 'scan') {
      ready(); await gate;
      return {results:Object.fromEntries(args.checks.map((c,i)=>[c.id,{matched:(i===0)!==!!keys.length}]))};
    }
    if (method === 'key') {keys.push(args.times); return {ok:true};}
    throw Error('unexpected '+method);
  };
  const runner=createRunner({registerHotkeys:false,storage:{},configStore:{getSettings:()=>({})},uiGraphStore:{get:()=>graph}});
  try {
    const args={windowTitle:'Fixture',target:'b',dryRun:false,maxSteps:1};
    await assert.rejects(runner.testUiRoute({...args,executionMode:'child_session'}),/子会话/);
    await assert.rejects(runner.testUiRoute({...args,dryRun:'false'}),/布尔/);
    assert.equal(keys.length,0);
    const first=runner.testUiRoute(args);
    await Promise.race([entered,first]);
    await assert.rejects(runner.testUiRoute(args),/前台/);
    unblock();
    assert.equal((await first).ok,true);
    assert.deepEqual(keys,[3]);
    assert.equal(runner.activeRuns().length,0);
  } finally {unblock();await runner.shutdown();wh.call=old;}
});
