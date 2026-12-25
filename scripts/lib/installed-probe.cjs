'use strict';

// Invoked with the staged Electron executable in its Node mode. Do not import
// application modules from the checkout, even as a fallback.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createMcpClient } = require('./mcp-stdio.cjs');

const resources = process.resourcesPath;
assert.ok(resources && process.versions.electron, 'Run through smoke-package.mjs');
const root = path.join(resources, 'app.asar');
const native = path.join(resources, 'native');
const dataDir = path.resolve(process.env.MEO_ASSISTANT_DATA);
const fixture = path.resolve(process.argv[2]);
assert.equal(path.dirname(dataDir), path.dirname(fixture));
assert.equal(fs.existsSync(dataDir), false, 'Smoke tests require an empty, isolated data directory');
const load = rel => require(path.join(root, rel));
const { startBackendServer } = load('src/backend/server');
const vision = load('src/engine/vision-backend');
const ocr = load('src/engine/ocr');
const helper = load('src/engine/winhelper');
const authToken = crypto.randomBytes(24).toString('hex');

async function main() {
  let server, mcp;
  try {
    server = await startBackendServer({ port: 0, dataDir, nativeDir: native, authToken, registerHotkeys: false });
    const fetchLocal = async url => {
      const response = await fetch(server.baseUrl + url, {
        headers: { 'X-Meo-Token': authToken }, signal: AbortSignal.timeout(15000),
      });
      assert.equal(response.status, 200, url);
      return response;
    };
    const health = async () => {
      const state = await (await fetchLocal('/api/health')).json();
      assert.equal(state.readiness?.status, 'full_power', JSON.stringify(state.readiness?.degradations));
      assert.equal(state.ocr.effective_backend, 'onnx');
      assert.ok(state.readiness.ocr_shm_enabled);
      return state;
    };
    assert.equal(vision.resolveProExePath(), path.join(native, 'visionpro', 'meo-vision-pro.exe'));
    assert.match(await (await fetchLocal('/')).text(), /<script[^>]+src=/);
    assert.ok((await health()).helper.ready);
    const check = await fetch(server.baseUrl + '/api/mcp/check', {
      method: 'POST', headers: { 'X-Meo-Token': authToken }, signal: AbortSignal.timeout(18000),
    }).then(r => r.json());
    assert.ok(check.ok, JSON.stringify(check));
    assert.equal(check.instance_id, server.services.toolkit.instanceId);
    assert.ok(fs.existsSync(path.join(root, 'src/backend/ui-automation-reader.ps1')));
    const dsl = await load('src/shared/dsl').compileBuilderDslAsync('b.meta({ name: "smoke" });');
    assert.equal(dsl.ok, true, dsl.error);
    assert.equal(dsl.flow.name, 'smoke');
    console.log('[smoke] ASAR backend, UI, DSL worker and native readiness passed');

    mcp = createMcpClient(dataDir, path.join(resources, 'mcp/mcp-server.cjs'));
    const init = await mcp.rpc('initialize', { protocolVersion: '2024-11-05' });
    assert.ok(init.capabilities.tools && init.capabilities.resources);
    const tools = await mcp.rpc('tools/list');
    for (const name of ['get_ocr_status', 'eval_flow_snippet', 'search_sdk', 'sync_catalog', 'adapt_ui_graph',
      'generate_flow_from_demo', 'compare_flow_offline', 'inspect_ui_controls', 'table_batch', 'preview_bundle', 'get_handoff_context']) {
      assert.ok(tools.tools.some(t => t.name === name), 'Missing MCP tool ' + name);
    }
    const doc = await mcp.rpc('resources/read', { uri: 'meo://sdk/catalog' });
    const catalog = JSON.parse(doc.contents[0].text);
    const registry = load('src/shared/sdk-registry');
    assert.deepEqual(catalog.items, JSON.parse(JSON.stringify(registry.SDK_CATALOG)), 'Stale MCP bundle');
    const adapter = load('adapters/catalog/manifest');
    for (const symbol of ['window.ensureUnblocked', 'Box', 'box', adapter.sdkName]) {
      const query = 'meo.' + symbol;
      const { data } = await mcp.callTool('search_sdk', { query });
      assert.equal(data.items[0].name, query);
    }
    const { data } = await mcp.callTool('eval_flow_snippet', {
      script: 'return meo.nav.dist2d(0,0,3,4);', timeout_ms: 5000,
    });
    assert.equal(data.ok, true, data.error);
    assert.equal(data.result, 5);
    console.log('[smoke] MCP handshake, ' + catalog.items.length + ' SDK entries and script worker passed');

    async function recognize(profile) {
      const result = await ocr.ocrFile(fixture, { backend: 'onnx', profile, strictProfile: true });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.backend, 'onnx');
      assert.equal(result.actual_profile, profile);
      assert.ok(result.lines.some(line => line.text.includes('12345')), profile + ' first line missing');
      assert.ok(result.lines.some(line => line.text.includes('67890')), profile + ' second line missing');
      assert.ok(vision.isProRunning());
      console.log('[smoke] ' + profile + ' OCR recognized both fixture lines');
    }
    await recognize('fast');
    await recognize('accurate');
    vision.setIdleTimeoutMs(800);
    const deadline = Date.now() + 6000;
    while (vision.isProRunning() && Date.now() < deadline) {
      await delay(100);
      await health();
    }
    assert.equal(vision.isProRunning(), false, 'Health polling blocked idle release');
    const idle = await health();
    assert.equal(idle.vision.pro_idle_released, true);
    assert.equal(idle.vision.pro_running, false);
    assert.equal(vision.isProRunning(), false, 'Health polling restarted the daemon');
    vision.setIdleTimeoutMs(180000);
    await recognize('fast');
    console.log('[smoke] Passive health, idle release and OCR cold restart passed');
  } finally {
    try { await mcp?.close(); }
    finally {
      try { await server?.shutdown(); }
      finally { helper.shutdown(); vision.shutdownPro(); }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
