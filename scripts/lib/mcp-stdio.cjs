'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');

// Source and packaged smoke tests use the same public stdio protocol. Only the
// isolated runtime-session file can supply the API endpoint and token.
function createMcpClient(dataDir, entry = path.resolve(__dirname, '../../bin/mcp-server.js'), options = {}) {
  const args = [entry, '--data-dir', dataDir];
  if (options.api) args.push('--api', options.api);
  const proc = spawn(options.command || process.execPath, args, {
    cwd: dataDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...options.env, NODE_OPTIONS: '', MEO_ASSISTANT_DATA: dataDir, MEO_ASSISTANT_API: '', MEO_API_TOKEN: '' },
    ...(options.timeout ? { timeout: options.timeout } : {}),
  });
  const pending = new Map();
  let seq = 0, failure, stderr = '';
  const closed = new Promise(resolve => proc.once('close', resolve));
  function fail(error) {
    failure ||= error;
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(failure);
    }
    pending.clear();
  }
  proc.on('error', fail);
  proc.stdin.on('error', fail);
  proc.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-500); });
  proc.once('close', code => fail(Error('MCP exited ' + code + ' ' + stderr)));
  readline.createInterface({ input: proc.stdout }).on('line', line => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); }
    catch (error) { fail(error); return; }
    const item = pending.get(msg.id);
    if (!item) return;
    pending.delete(msg.id);
    clearTimeout(item.timer);
    if (msg.error) item.reject(new Error(msg.error.message || 'MCP error'));
    else item.resolve(msg.result);
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('MCP timeout on ' + method));
    }, 15000);
    pending.set(id, { resolve, reject, timer });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  async function callTool(name, args = {}) {
    const res = await rpc('tools/call', { name, arguments: args });
    const text = res.content?.find(c => c.type === 'text')?.text;
    if (!text) throw new Error('Empty MCP response from ' + name);
    return { raw: res, data: JSON.parse(text) };
  }
  async function close() {
    if (proc.stdin.writable) proc.stdin.end();
    const timer = setTimeout(() => proc.kill(), 1500);
    try { await closed; }
    finally { clearTimeout(timer); }
  }
  const notify = method => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  return { rpc, callTool, close, notify };
}

module.exports = { createMcpClient };
