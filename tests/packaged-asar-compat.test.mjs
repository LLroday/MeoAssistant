import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveAgentNodeRuntime } = require('../src/backend/child-session');
const { startBackendServer } = require('../src/backend/server');

test('GAP-39: resolveAgentNodeRuntime forces bundled Electron runtime when scriptPath is inside app.asar', () => {
  const rt = resolveAgentNodeRuntime({
    scriptPath: 'C:\\Program Files\\妙妙助手\\resources\\app.asar\\scripts\\child-session-agent.js',
  });
  assert.equal(rt.isElectron, true);
  assert.equal(rt.exe, process.execPath);
});

test('GAP-39: /api/health exposes mcp_config with --data-dir and valid MCP server entrypoint', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap39-'));
  let srv = null;
  try {
    srv = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir: tmpDir });
    const health = await fetch(`${srv.baseUrl}/api/health`).then((r) => r.json());
    assert.ok(health.mcp_config, 'health should include mcp_config');
    assert.ok(typeof health.mcp_config.command === 'string' && health.mcp_config.command.length > 0);
    assert.ok(Array.isArray(health.mcp_config.args));
    assert.ok(health.mcp_config.args[0].endsWith(path.join('bin', 'mcp-server.js')));
    assert.equal(health.mcp_config.args[1], '--data-dir');
    assert.equal(health.mcp_config.args[2], tmpDir);
  } finally {
    if (srv) await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
