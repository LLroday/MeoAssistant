import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { listenHttp } from '../src/backend/http/listen.js';
import { createMcpClient } from '../scripts/lib/mcp-stdio.cjs';
import { checkConnectionArg, createToolTransport, resolveConnection } from '../bin/runtime-connection.js';
import { TOOL_SCHEMAS } from '../src/backend/tools/index.js';

test('MCP clients infer an array of operation objects rather than strings', () => {
  const ops = TOOL_SCHEMAS.find(t => t.function.name === 'apply_ops').function.parameters.properties.ops;
  assert.equal(ops.items.type, 'object');
  assert.equal(ops.items.properties.op.type, 'string');
  assert.equal(ops.items.additionalProperties, true);
  assert.equal(ops.minItems, 1);
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-mcp-connection-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.runtime-session.json');
  const publish = (port, token, options = {}) => {
    fs.writeFileSync(file, JSON.stringify({
      pid: process.pid, port, baseUrl: 'http://127.0.0.1:' + port, token, ...options,
    }));
  };
  return { dir, file, publish };
}

test('MCP and CLI never guess a port or borrow an unrelated runtime credential', t => {
  const a = fixture(t), b = fixture(t);
  const dirs = [a.dir, b.dir];
  assert.throws(() => checkConnectionArg('--data-dir', '--api'), /缺少参数/);
  assert.throws(() => checkConnectionArg('--token'), /缺少参数/);
  assert.throws(() => resolveConnection({}, dirs), /未找到/);
  b.publish(5566, 'b');
  assert.throws(() => resolveConnection({ dataDir: a.dir }, dirs), /未找到.*--data-dir/);
  assert.equal(resolveConnection({}, dirs).dataDir, b.dir);
  assert.equal(resolveConnection({ api: 'http://127.0.0.1:7788' }, dirs).token, '');
  assert.equal(resolveConnection({ api: 'http://127.0.0.1:7788', token: 'explicit' }, dirs).token, 'explicit');
  assert.throws(() => resolveConnection({ dataDir: b.dir, api: 'http://127.0.0.1:7788' }, dirs), /不一致/);
  a.publish(7788, 'a');
  assert.throws(() => resolveConnection({}, dirs), /多个运行会话/);
  assert.equal(resolveConnection({ api: 'http://127.0.0.1:7788/' }, dirs).token, 'a');
  a.publish(7788, 'a', { baseUrl: 'http://example.invalid:7788' });
  assert.throws(() => resolveConnection({ dataDir: a.dir }, dirs), /信息无效/);
  a.publish(7788, 'a', { port: 1234 });
  assert.throws(() => resolveConnection({ dataDir: a.dir }, dirs), /信息无效/);
  fs.writeFileSync(a.file, '{broken-private-content');
  assert.throws(() => resolveConnection({ dataDir: a.dir }, dirs), e =>
    e.message.includes('无法读取') && !e.message.includes('private-content'));
});

test('stdio checks background click probe capability against the active instance before each dispatch', async t => {
  const { dir, publish } = fixture(t);
  let supported = false;
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const { name } = JSON.parse(text);
    calls.push(name);
    if (name === 'get_handoff_context') {
      return res.end(JSON.stringify({ ok: true, capabilities: { background_click_probe: supported } }));
    }
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listenHttp(server, '127.0.0.1');
  publish(port, 'test');
  const client = createMcpClient(dir);
  try {
    const args = { action: 'click', input_mode: 'background_msg', activate: false, hwnd: 42, x: 4, y: 5 };
    for (const name of ['probe_action_effect', 'explore_action']) {
      calls.length = 0;
      supported = false;
      const blocked = await client.callTool(name, args);
      assert.match(blocked.data.error, /background_click_probe/);
      assert.deepEqual(calls, ['get_handoff_context']);
      supported = true;
      const accepted = await client.callTool(name, args);
      assert.equal(accepted.data.ok, true);
      assert.deepEqual(calls, ['get_handoff_context', 'get_handoff_context', name]);
    }
  } finally {
    await client.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('one stdio client can precede startup, follow a restart and retry only a changed 401 session', async t => {
  const { dir, file, publish } = fixture(t);
  let requests = 0, dispatches = 0, action;
  const server = http.createServer((req, res) => {
    requests++;
    req.resume();
    if (action === 'drop') return req.socket.destroy();
    if (action === 'redirect') {
      res.writeHead(307, { location: '/another-target' });
      return res.end();
    }
    if (action === 'open') {
      return res.end(JSON.stringify({ ok: true, sentHeader: 'x-meo-token' in req.headers }));
    }
    if (req.headers['x-meo-token'] !== 'current') {
      if (action === 'rotate') publish(port, 'current');
      res.writeHead(401);
      return res.end('private-response');
    }
    dispatches++;
    res.end(JSON.stringify({ ok: true }));
  });
  const port = await listenHttp(server, '127.0.0.1', 0);
  const client = createMcpClient(dir);
  const call = async () => (await client.callTool('get_handoff_context')).data;
  try {
    assert.ok((await client.rpc('tools/list')).tools.length);
    assert.match((await call()).error, /未找到.*--data-dir/);
    publish(port, 'old');
    const denied = await call();
    assert.match(denied.error, /401/);
    assert.doesNotMatch(denied.error, /private-response/);
    assert.equal(requests, 1);
    action = 'rotate';
    assert.equal((await call()).ok, true);
    assert.equal(requests, 3);
    assert.equal(dispatches, 1);
    fs.unlinkSync(file);
    assert.match((await call()).error, /未找到/);
    publish(port, 'current');
    assert.equal((await call()).ok, true);
    assert.equal(dispatches, 2);
    const explicit = createToolTransport({ dataDir: dir, token: 'wrong' });
    await assert.rejects(explicit('/api/tools/execute', '{}', AbortSignal.timeout(5000)), /401.*--token/);
    assert.equal(requests, 5);
    action = 'redirect';
    assert.equal((await call()).ok, false);
    assert.equal(requests, 6);
    action = 'drop';
    assert.equal((await call()).ok, false);
    assert.equal(requests, 7);
    assert.equal(dispatches, 2);
    action = 'open';
    publish(port, '');
    assert.deepEqual(await call(), { ok: true, sentHeader: false });
    // The desktop may pick another port after a restart.
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    const rebound = await listenHttp(server, '127.0.0.1', 0);
    action = '';
    publish(rebound, 'current');
    assert.equal((await call()).ok, true);
    assert.equal(dispatches, 3);
  } finally {
    await client.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
});
