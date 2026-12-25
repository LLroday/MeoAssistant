'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createMcpClient } = require('../../scripts/lib/mcp-stdio.cjs');
const { TOOL_SCHEMAS } = require('./tools/schemas');

function mcpConfig(dataDir) {
  const script = path.resolve(__dirname, '../../bin/mcp-server.js');
  const packaged = /\.asar(?:[\\/]|$)/i.test(script);
  const unpacked = packaged && process.resourcesPath ? path.join(process.resourcesPath, 'mcp', 'mcp-server.cjs') : '';
  const standalone = unpacked && fs.existsSync(unpacked) ? unpacked : undefined;
  return {
    command: packaged ? process.execPath : 'node',
    args: [standalone || script, '--data-dir', dataDir],
    ...(packaged ? { env: { ELECTRON_RUN_AS_NODE: '1' }, standalone_entry: standalone } : {}),
    packaged,
  };
}

const pending = new WeakMap();
const last = new WeakMap();
async function checkMcp(services) {
  if (pending.has(services)) return pending.get(services);
  const request = runProbe(services)
    .catch(e => ({ ok: false, error: e.code === 'ENOENT' ? '找不到入口或运行信息，请检查本机命令和数据目录' : 'MCP 握手失败，请核对当前实例、数据目录和认证' }))
    .then(report => {
      const result = { ...report, checked_at: new Date().toISOString(), port: services.getPort() };
      last.set(services, result);
      return result;
    }).finally(() => pending.delete(services));
  pending.set(services, request);
  return request;
}

async function runProbe({ dataDir, getPort, toolkit, pkg }) {
  const config = mcpConfig(dataDir);
  const session = JSON.parse(fs.readFileSync(path.join(dataDir, '.runtime-session.json'), 'utf8'));
  const port = getPort();
  const allowed = ['127.0.0.1', 'localhost', '[::1]'].map(h => 'http://' + h + ':' + port);
  if (!allowed.includes(session.baseUrl) || session.pid !== process.pid || session.port !== port) {
    throw new Error('运行信息与当前实例不符。请核对数据目录和端口，再更新客户端配置。');
  }
  const client = createMcpClient(dataDir, config.args[0], { ...config, api: session.baseUrl, timeout: 12000 });
  try {
    const init = await client.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'meo-check', version: pkg.version } });
    client.notify('notifications/initialized');
    const tools = await client.rpc('tools/list');
    const info = init.serverInfo;
    const names = new Set(tools.tools.map(tool => tool.name));
    const missing = TOOL_SCHEMAS.map(t => t.function.name).filter(n => !names.has(n));
    const probe = (await client.callTool('get_handoff_context')).data;
    const matched = probe.ok && probe.instance_id === toolkit.instanceId;
    const mismatch = info.version !== pkg.version || missing.length;
    return {
      ok: Boolean(matched && !mismatch), version: info.version, expected_version: pkg.version,
      tool_count: names.size, missing, instance_id: matched ? probe.instance_id : null,
      error: !matched ? '本机回读失败，请检查认证、运行实例与入口版本' : mismatch ? '入口版本或工具集不一致，请重新构建或更新客户端配置' : '',
    };
  } finally {
    await client.close();
  }
}

module.exports = { mcpConfig, checkMcp, previousCheck: services => last.get(services) || null };
