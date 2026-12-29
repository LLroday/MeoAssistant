import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { validate } = require('../src/shared/validation');
const { createDeviceScope, deviceHandle, deviceStatus } = require('../src/engine/device-session');
const { createFrameAdapter } = require('../src/engine/backends/frame-adapter');
const { createToolkit, TOOL_SCHEMAS } = require('../src/backend/tools');
const { validateDeviceTarget } = require('../src/shared/adb-contract');
const { getRecipe, getEngineGuide, searchSdk } = require('../src/shared/sdk-registry');
const { ExecContext, Executor, RunRuntime } = require('../src/engine/executor');
const { runScriptBody } = require('../src/engine/sandbox');
const { getMeta } = require('../src/shared/nodes');
const { HANDLERS } = require('../src/engine/handlers');
const { parseDeviceAction } = require('../src/shared/device-action');
const target = { serial: 'device-1', userId: 0, packageName: 'org.example', transport: 'server' };
const source = { ...target, taskId: 15, displayId: 3, physicalId: '16000000000000000' };
const checks = [{ id: 'a', kind: 'pixels', points: '1,1,#333333,20' }];
function validateScript(script) {
  return validate({ ...newFlow('device'), mode: 'script', script });
}

test('device options, catalogue, MCP, recipe, typo lint and blueprint runtime use one contract', async () => {
  assert.equal(validateDeviceTarget({ ...target, activity: '.Main' }).activity, 'org.example.Main');
  for (const bad of [{ userId: '0' }, { userId: -1 }, { serial: '' }, { serial: 'x y' },
    { physicalId: 0 }, { physicalId: '18446744073709551616' }, { displayId: -2 }, { adapterId: 'x' },
    { transport: 'auto' }, { frameSource: 'adapter' }, { adbPath: 'adb' }, { serial: 'dev;echo' }, { timeotMs: 500 }]) {
    const opts = { ...target, ...bad };
    assert.throws(() => validateDeviceTarget(opts));
    const v = validateScript('const cfg=' + JSON.stringify(opts) + '; const d = meo.device.createBackend("adb", cfg);');
    assert.equal(v.ok, false, JSON.stringify(bad));
  }
  const recipe = getRecipe('adb_bound_scan');
  for (const cfg of [{transpor:'cli'}, {transport:'server',adbPath:'adb'}, {cdpPort:0}, {cdpHost:'http://localhost'}, {transport:'invalid'}]) {
    const code = 'const p=' + JSON.stringify(cfg) + '; await meo.device.probeBackends(p)';
    assert.equal(validateScript(code).ok, false, JSON.stringify(cfg));
    await assert.rejects(require('../src/engine/device-backends').probeAvailableBackends(cfg));
  }
  assert.equal(validateScript('await meo.device.probeBackends({transport:"server",cdpPort:9222})').ok, true);
  assert.equal(recipe.ok, true);
  assert.equal(validateScript(recipe.recipe.template.script).ok, true);
  assert.match(getEngineGuide('devices').section.content, /adapterId/);
  assert.ok(searchSdk('ADB').items.some(x => x.name === 'meo.device.createBackend'));
  assert.match(getMeta('window.device').props[0].help, /probe_adb_target/);
  const tool = TOOL_SCHEMAS.find(x => x.function.name === 'probe_adb_target');
  assert.ok(tool.function.parameters.properties.physicalId);
  assert.equal(tool.function.parameters.properties.adbPath, undefined);
  const tk = createToolkit({ storage: {}, runner: {} });
  for (const request of [{ userId: 0 }, { ...target, adbPath: 'adb' }, { ...target, action: 'click' }]) {
    const result = await tk.runTool('probe_adb_target', request);
    assert.equal(result.ok, false);
  }
  const flow = newFlow('bound');
  const read = addNode(flow, 'window.device', 100, 0, 'read', { action: 'scan', target: JSON.stringify(target), args: JSON.stringify({ checks }) });
  const write = addNode(flow, 'window.device', 350, 0, 'write', { action: 'click', target, args: { x: 1, y: 2 } });
  addEdge(flow, flow.nodes[0].id, 'out', read.id, 'in');
  addEdge(flow, read.id, 'then', write.id, 'in');
  assert.match(validate(flow).errors.join(), /expected/);
  addEdge(flow, read.id, 'source', write.id, 'expected');
  assert.deepEqual(validate(flow).errors, []);
  const execute = HANDLERS['window.device'];
  assert.equal((await execute({dryRun:true}, write, write.values, {})).outputs.receipt.executed, false);
  await assert.rejects(execute({}, write, write.values, {}), /source/);
  assert.throws(() => parseDeviceAction({ action:'drag', target, args:{x1:0,y1:0,x2:1,y2:1,durationMs:0} }));
  assert.throws(() => parseDeviceAction({ action:'scan', target, args:{checks:[{id:'f',kind:'audio_rms_spike'}]} }));
  write.values.target = { ...target, userId: -1 };
  assert.equal(validate(flow).ok, false);
});

test('device scope owns one input lease, batches frame checks and closes forgotten handles', async () => {
  let closed = 0, sent = 0;
  const fake = (_, opts, host) => ({
    release: async () => { closed++; },
    status: () => ({ effective_backend: 'server', readiness: {status:'full_power'} }),
    scan: async rules => {
      assert.equal(rules.length, 1);
      assert.equal(rules[0].points, checks[0].points);
      return { results: {a:{matched:true,totalCount:1}} };
    },
    input: { click: async () => { host.beforeInput(source); sent++; return { ok:true }; } },
  });
  const stop = new AbortController();
  const a = createDeviceScope({}, stop.signal, fake);
  const b = createDeviceScope({}, null, fake);
  try {
    const first = deviceHandle(a.request, 1, target), second = deviceHandle(b.request, 1, target);
    const r = await first.scan(checks);
    assert.ok(r.results.a.matched);
    await first.input.click(1, 1);
    await assert.rejects(second.input.click(1, 1), /占用/);
    assert.equal(deviceStatus().readiness.status, 'degraded');
    assert.equal(sent, 1);
    await first.release();
    await assert.rejects(first.inspect(), /已释放/);
    await second.input.click(1, 1);
    assert.equal(sent, 2);
    assert.equal(deviceStatus().readiness.status, 'full_power');
    assert.ok(!JSON.stringify(deviceStatus()).includes(target.serial));
    stop.abort();
    await assert.rejects(a.request(2, target, 'inspect'), {name:'StopRun'});
  } finally { await a.close(); await b.close(); }
  assert.equal(closed, 2);
});

test('releasing an unused handle does not open a transport and a pause during inspection blocks dispatch', async () => {
  const ctx = { runtime: { running:true } };
  let opened = 0, sent = 0;
  const scope = createDeviceScope(ctx, null, (_, opts, host) => {
    opened++;
    return {
      release() {}, status() { return {}; },
      input: { async click() { ctx.runtime.running = false; host.beforeInput(source); sent++; } },
    };
  });
  try {
    const unused = deviceHandle(scope.request, 1, target);
    await assert.rejects(unused.release(1), /未创建/);
    await unused.release();
    assert.equal(opened, 0);
    await assert.rejects(deviceHandle(scope.request, 2, target).input.click(1, 2), /已暂停/);
    assert.equal(sent, 0);
  } finally { await scope.close(); }
});

test('device worker routes through parent and always releases on return, timeout or throw', async () => {
  const backend = require('../src/engine/backends/adb-backend');
  const original = backend.createAdbBackend;
  let released = 0;
  backend.createAdbBackend = () => ({inspect: async () => ({source}), status: () => ({}), close: () => { released++; }});
  const key = require.resolve('../src/engine/device-backends');
  const session = require.resolve('../src/engine/device-session');
  const cached = [require.cache[key], require.cache[session]];
  delete require.cache[key]; delete require.cache[session];
  try {
    const host = { emit() {} };
    const flow = newFlow('worker');
    const runtime = new RunRuntime({ host, flow, settings: {}, runId: 'device' });
    const ctx = new ExecContext(new Executor(runtime, host), flow);
    const code = 'const d=meo.device.createBackend("adb",props);const r=await d.inspect();';
    const result = await runScriptBody(ctx, code + 'return r.source.displayId;', { props:target });
    assert.equal(result.outputs.result, 3);
    await assert.rejects(runScriptBody(ctx, code + 'throw Error("fixture")', { props:target }), /fixture/);
    await assert.rejects(runScriptBody(ctx, code + 'await new Promise(()=>{});', { props:target, timeoutMs:2000 }), /超时/);
    assert.equal(released, 3);
  } finally {
    backend.createAdbBackend = original;
    [require.cache[key], require.cache[session]] = cached;
  }
});

test('render adapter requires an exact project, service and response nonce, handles abort and does not follow redirects', async () => {
  let behavior = 'valid', calls = 0;
  const server = http.createServer(async (req, res) => {
    calls++;
    let json = '';
    for await (const chunk of req) json += chunk;
    const {requestId,source: frame} = JSON.parse(json);
    assert.equal(req.url, '/v1/frame');
    if (behavior === 'hang') return;
    if (behavior === 'redirect') { res.writeHead(302, {Location:'/other'}); res.end(); return; }
    res.writeHead(200, {
      'Content-Type':'image/png','Content-Length':24,
      'X-Meo-Request': behavior === 'valid' ? requestId : 'stale',
      'X-Meo-Source': Buffer.from(JSON.stringify(frame)).toString('base64url'),
    });
    res.end(Buffer.alloc(24));
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  const config = { id:'renderer',project:'sandbox',base_url:'http://127.0.0.1:' + server.address().port };
  const ctx = { flow:{project:'sandbox'},host:{sidecar:{get:()=>config}} };
  const adapter = createFrameAdapter(ctx,'renderer');
  try {
    assert.throws(() => createFrameAdapter({...ctx,flow:{project:'other'}},'renderer'));
    const actual = await adapter.captureFrame(source,{timeoutMs:1000});
    assert.deepEqual(actual.source,source);
    for (behavior of ['stale','redirect','hang']) {
      await assert.rejects(adapter.captureFrame(source,{timeoutMs:behavior === 'hang' ? 500 : 3000}),
        behavior === 'hang' ? /超时/ : /回执/);
    }
    config.base_url = 'http://example.invalid:9010';
    await assert.rejects(adapter.captureFrame(source,{timeoutMs:1000}), /回环/);
    assert.equal(calls,4);
  } finally { adapter.close(); server.closeAllConnections(); server.close(); }
});
