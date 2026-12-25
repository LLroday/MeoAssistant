import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { validate } = require('../src/shared/validation');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { createConfigStore } = require('../src/backend/config');
const { createStorage } = require('../src/backend/storage');
const { startBackendServer } = require('../src/backend/server');

function makeTestHost(subflows = {}) {
  const events = [];
  return {
    events,
    emit(ev) { events.push(ev); },
    async loadFlow(id) { return subflows[id] || null; },
    hasAi() { return false; },
    async llm() { return { error: 'no ai' }; },
  };
}

test('Engine: loop auto-loopback, variables, template interpolation, and break_loop', async () => {
  const flow = newFlow('循环测试');
  flow.variables = [{ name: 'sum', type: 'number', initial: 0 }, { name: 'msg', type: 'string', initial: '' }];
  const start = flow.nodes[0];
  const loop = addNode(flow, 'control.loop', 250, 200, '循环', { maxIterations: 5, interval: 0 });
  const addVar = addNode(flow, 'control.add_var', 500, 120, '累加', { name: 'sum', amount: 2 });
  const cmp = addNode(flow, 'logic.compare', 500, 320, '判断>=6', { op: '>=' });
  const getSum = addNode(flow, 'var.get', 250, 360, '读sum', { name: 'sum' });
  const branch = addNode(flow, 'control.branch', 700, 120, '是否跳出');
  const brk = addNode(flow, 'control.break_loop', 900, 80, '跳出');
  const fmt = addNode(flow, 'string.format', 260, 480, '格式化', { template: 'total={sum}' });
  const setMsg = addNode(flow, 'control.set_var', 500, 480, '记录文本', { name: 'msg' });
  const end = addNode(flow, 'control.end', 750, 480, '结束', { status: 'success' });

  addEdge(flow, start.id, 'out', loop.id, 'in');
  addEdge(flow, loop.id, 'body', addVar.id, 'in');
  addEdge(flow, addVar.id, 'then', branch.id, 'in');
  addEdge(flow, getSum.id, 'value', cmp.id, 'a');
  cmp.values.b = 6;
  addEdge(flow, cmp.id, 'result', branch.id, 'condition');
  addEdge(flow, branch.id, 'true', brk.id, 'in');
  addEdge(flow, loop.id, 'done', setMsg.id, 'in');
  addEdge(flow, fmt.id, 'text', setMsg.id, 'value');
  addEdge(flow, setMsg.id, 'then', end.id, 'in');

  const host = makeTestHost();
  const runtime = new RunRuntime({ runId: 'r1', flow, settings: { step_delay_ms: 0 }, dryRun: true, host });
  const executor = new Executor(runtime, host);
  const outcome = await executor.runTop(flow);

  assert.equal(outcome.status, 'success');
  assert.equal(runtime.variables.sum, 6);
  assert.equal(runtime.variables.msg, 'total=6');
});

test('Engine: control.switch multi-way branch and subflow', async () => {
  const sub = newFlow('子流程');
  const subStart = sub.nodes[0];
  const subAdd = addNode(sub, 'control.add_var', 240, 200, '加十', { name: 'x', amount: 10 });
  const subEnd = addNode(sub, 'control.end', 460, 200, '结束', { status: 'success' });
  addEdge(sub, subStart.id, 'out', subAdd.id, 'in');
  addEdge(sub, subAdd.id, 'then', subEnd.id, 'in');

  const flow = newFlow('主流程');
  flow.variables = [{ name: 'mode', type: 'string', initial: 'beta' }, { name: 'x', type: 'number', initial: 1 }];
  const start = flow.nodes[0];
  const getMode = addNode(flow, 'var.get', 120, 360, '读mode', { name: 'mode' });
  const sw = addNode(flow, 'control.switch', 260, 200, '多路分支', { case1: 'alpha', case2: 'beta' });
  const callSub = addNode(flow, 'control.subflow', 520, 200, '调用子流程', { flowId: sub.id });
  const end = addNode(flow, 'control.end', 760, 200, '结束', { status: 'success' });

  addEdge(flow, start.id, 'out', sw.id, 'in');
  addEdge(flow, getMode.id, 'value', sw.id, 'value');
  addEdge(flow, sw.id, 'case2', callSub.id, 'in');
  addEdge(flow, callSub.id, 'success', end.id, 'in');

  const host = makeTestHost({ [sub.id]: sub });
  const runtime = new RunRuntime({ runId: 'r2', flow, settings: { step_delay_ms: 0 }, dryRun: true, host });
  const executor = new Executor(runtime, host);
  const outcome = await executor.runTop(flow);

  assert.equal(outcome.status, 'success');
  assert.equal(runtime.variables.x, 11);
});

test('Validation: catches missing start node and port mismatch', () => {
  const flow = newFlow('校验测试');
  flow.nodes = [];
  const n1 = addNode(flow, 'control.log', 100, 100, '日志');
  const n2 = addNode(flow, 'control.end', 300, 100, '结束');
  addEdge(flow, n1.id, 'then', n2.id, 'wrong_port');

  const report = validate(flow);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((e) => e.includes('开始')));
});

test('Storage & Config: flow CRUD, duplicate, and API key masking / __KEEP__', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-test-'));
  try {
    const cfgStore = createConfigStore(tmpDir);
    const savedCfg = cfgStore.saveConfig({
      providers: [
        { id: 'p1', name: 'OpenAI', kind: 'openai', base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', api_key: 'sk-1234567890abcdef' },
      ],
      active_provider: 'p1',
    });
    assert.equal(savedCfg.providers[0].has_key, true);
    assert.ok(savedCfg.providers[0].api_key.includes('****'));

    // Save again with __KEEP__
    cfgStore.saveConfig({
      providers: [
        { id: 'p1', name: 'OpenAI', kind: 'openai', base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', api_key: '__KEEP__' },
      ],
    });
    assert.equal(cfgStore.getProvider('p1').api_key, 'sk-1234567890abcdef');

    // Clear key
    cfgStore.saveConfig({
      providers: [
        { id: 'p1', name: 'OpenAI', kind: 'openai', base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', _clear_key: true },
      ],
    });
    assert.equal(cfgStore.getProvider('p1').api_key, '');

    const storage = createStorage(tmpDir);
    await storage.seedIfNeeded();
    const list1 = await storage.listFlows();
    assert.equal(list1.length, 2);

    const created = await storage.createFlow('测试流程', '说明', 'Notepad');
    const dup = await storage.duplicateFlowById(created.id, '测试流程副本');
    assert.ok(dup && dup.id !== created.id);
    assert.equal((await storage.listFlows()).length, 4);
    assert.equal(await storage.deleteFlow(dup.id), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Backend HTTP/WS & MCP stdio integration + 16 isolated fixtures', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-srv-'));
  let srvTmp = null;
  let ws = null;
  let mcp = null;
  try {
    // Never start the scheduler, hotkeys or auto-tasks with a user's data directory.
    srvTmp = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir: tmpDir });
    for (let i = 0; i < 16; i++) await srvTmp.services.storage.createFlow({ name: 'fixture-' + i });
    const healthRes = await fetch(`${srvTmp.baseUrl}/api/health`).then((r) => r.json());
    assert.equal(healthRes.app, 'MeoAssistant');
    assert.equal(healthRes.display_name, '妙妙助手');
    assert.equal(healthRes.ocr.ready, true);
    assert.equal(healthRes.helper.ready, true);

    const typesRes = await fetch(`${srvTmp.baseUrl}/api/node-types`).then((r) => r.json());
    const typeIds = new Set(typesRes.types.map((t) => t.type));
    for (const reqType of ['control.switch', 'input.click_until', 'vision.detect_state', 'window.resize', 'ai.judge']) {
      assert.ok(typeIds.has(reqType), `Missing node type ${reqType}`);
    }
    const aiJudge = typesRes.types.find((t) => t.type === 'ai.judge');
    assert.ok(aiJudge.props.some((p) => p.id === 'providerId'));

    const flowsRes = await fetch(`${srvTmp.baseUrl}/api/flows`).then((r) => r.json());
    const flowsDir = path.join(tmpDir, 'flows');
    const expectedFlowCount = fs.existsSync(flowsDir)
      ? fs.readdirSync(flowsDir).filter((f) => f.endsWith('.json')).length
      : 0;
    assert.equal(flowsRes.flows.length, expectedFlowCount);

    const winRes = await fetch(`${srvTmp.baseUrl}/api/windows`).then((r) => r.json());
    assert.ok(Array.isArray(winRes.windows));

    // Mutating + WebSocket + MCP stdio check on the same isolated server
    const wsEvents = [];
    ws = new WebSocket(`ws://127.0.0.1:${srvTmp.port}/ws`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      try { wsEvents.push(JSON.parse(String(data))); } catch { /* ignore */ }
    });

    await fetch(`${srvTmp.baseUrl}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'WS广播测试' }),
    });
    await new Promise((r) => setTimeout(r, 150));
    ws.close();
    assert.ok(wsEvents.some((e) => e.type === 'flow_created'));

    // MCP stdio test
    mcp = spawn(process.execPath, [path.resolve(process.cwd(), 'bin/mcp-server.js'), '--api', srvTmp.baseUrl], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const mcpResponses = [];
    let buf = '';
    mcp.stdout.setEncoding('utf8');
    mcp.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) mcpResponses.push(JSON.parse(line));
      }
    });

    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_flows', arguments: {} } })}\n`);

    const deadline = Date.now() + 8000;
    while (mcpResponses.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((resolve) => {
      const timeout = setTimeout(() => { mcp.kill(); resolve(); }, 1500);
      mcp.once('exit', () => { clearTimeout(timeout); resolve(); });
      mcp.stdin.end();
    });

    assert.equal(mcpResponses.length, 3);
    assert.equal(mcpResponses[0].result.serverInfo.name, 'meo-assistant');
    assert.ok(mcpResponses[1].result.tools.length >= 22);
    const callPayload = JSON.parse(mcpResponses[2].result.content[0].text);
    assert.equal(callPayload.ok, true);
    assert.ok(callPayload.flows.some((f) => f.name === 'WS广播测试'));
  } finally {
    if (mcp && mcp.exitCode === null && !mcp.killed) mcp.kill();
    ws?.terminate();
    if (srvTmp) await srvTmp.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GAP-37: vision.detect_state batches >=4 distinct text ROIs into single full-frame OCR and slices accurately by region', async () => {
  const f = newFlow('GAP-37 Detect State Single-Pass OCR');
  const nStart = f.nodes[0];
  const nDetect = addNode(f, 'vision.detect_state', 200, 100);
  nDetect.values.timeout = 0;
  nDetect.values.rules = [
    { name: 'screen_a', checks: [{ type: 'text', query: 'Alpha', region: '100,100,200,80' }] },
    { name: 'screen_b', checks: [{ type: 'text', query: 'Beta', region: '400,100,200,80' }] },
    { name: 'screen_c', checks: [{ type: 'text', query: 'Touch Screen', region: '550,220,750,280' }] },
    { name: 'screen_d', checks: [{ type: 'text', query: 'Delta', region: '900,800,300,100' }] },
  ];
  const nSave = addNode(f, 'control.set_var', 420, 100, '记录', { name: 'matched_state' });
  const nEnd = addNode(f, 'control.end', 640, 100);
  addEdge(f, nStart.id, 'out', nDetect.id, 'in');
  addEdge(f, nDetect.id, 'matched', nSave.id, 'in');
  addEdge(f, nDetect.id, 'state', nSave.id, 'value');
  addEdge(f, nSave.id, 'then', nEnd.id, 'in');

  let ocrCalls = 0;
  f.target = { window_title: 'MockGame', hwnd: 100 };
  const host = {
    ...makeTestHost(),
    async findWindow() { return { hwnd: 100, title: 'MockGame', client_x: 0, client_y: 0, client_width: 1812, client_height: 1017 }; },
    async windowInfo() { return { hwnd: 100, title: 'MockGame', client_x: 0, client_y: 0, client_width: 1812, client_height: 1017 }; },
    async captureClient() { return { captureId: 1, width: 1812, height: 1017 }; },
    async ocrCapture(_capId, region) {
      ocrCalls += 1;
      assert.equal(region, '', 'GAP-37 should invoke one full-frame OCR instead of N per-region calls');
      return {
        ok: true,
        lines: [
          { text: 'Please Touch Screen', x: 920, y: 310, left: 820, top: 295, width: 200, height: 30, score: 0.99 },
        ],
      };
    },
  };
  const runtime = new RunRuntime({ runId: 'gap37', flow: f, settings: { step_delay_ms: 0 }, dryRun: false, host });
  const ex = new Executor(runtime, host);
  const res = await ex.runTop(f);
  assert.equal(res.status, 'success');
  assert.equal(runtime.variables.matched_state, 'screen_c');
  assert.equal(ocrCalls, 1);
});

test('ephemeral listener rebinds a fetch-blocked port before publishing its address', async () => {
  const { listenHttp } = require('../src/backend/http/listen');
  const { EventEmitter } = require('node:events');
  const server = new EventEmitter();
  const slots = [6000, 10080, 32123];
  let closes = 0;
  server.listen = (port, host, ready) => { server.port = port || slots.shift(); ready(); };
  server.address = () => ({ port: server.port });
  server.close = done => { closes++; done(); };
  assert.equal(await listenHttp(server, '127.0.0.1', 0), 32123);
  assert.equal(closes, 2);
  assert.equal(server.listenerCount('error'), 0);
  assert.equal(await listenHttp(server, '127.0.0.1', 8737), 8737);
  assert.equal(closes, 2);
  server.address = () => ({ port: 5060 });
  await assert.rejects(listenHttp(server, '127.0.0.1'), /临时 HTTP 端口/);
  assert.equal(closes, 10);
});
