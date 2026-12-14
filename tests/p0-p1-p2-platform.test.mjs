import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { startBackendServer } = require('../src/backend/server');
const { createConfigStore } = require('../src/backend/config');
const { createStorage } = require('../src/backend/storage');
const { exportBundle, importBundle, compareSemver } = require('../src/backend/bundles');
const { newFlow, normalizeFlow, flowSummary, addNode } = require('../src/shared/flow');
const visionBackend = require('../src/engine/vision-backend');
const ocr = require('../src/engine/ocr');
const winhelper = require('../src/engine/winhelper');
const WebSocket = require('ws');

function rawHttpRequest({ port, path: reqPath = '/api/health', method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('P0: Backend enforces loopback Host/Origin & per-boot X-Meo-Token auth (HTTP + WS)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-sec-test-'));
  const token = 'test-secret-token-abc123';
  const srv = await startBackendServer({ port: 0, dataDir: tmpDir, authToken: token });
  try {
    // 1. DNS rebinding guard: spoofed Host header -> 403
    const badHost = await rawHttpRequest({
      port: srv.port,
      path: '/api/health',
      headers: { Host: 'evil.attacker.com', 'X-Meo-Token': token },
    });
    assert.equal(badHost.status, 403);

    // 2. Cross-origin CSRF guard: non-loopback Origin -> 403
    const badOrigin = await rawHttpRequest({
      port: srv.port,
      path: '/api/health',
      headers: { Origin: 'https://evil.example.com', 'X-Meo-Token': token },
    });
    assert.equal(badOrigin.status, 403);

    // 3. Missing API token -> 401
    const noToken = await rawHttpRequest({
      port: srv.port,
      path: '/api/health',
    });
    assert.equal(noToken.status, 401);

    // 4. Valid loopback Origin + valid X-Meo-Token -> 200, CORS echoes exact origin (never '*')
    const okRes = await rawHttpRequest({
      port: srv.port,
      path: '/api/health',
      headers: { Origin: 'http://127.0.0.1:5173', 'X-Meo-Token': token },
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers['access-control-allow-origin'], 'http://127.0.0.1:5173');
    assert.notEqual(okRes.headers['access-control-allow-origin'], '*');

    // 5. /api/ocr/status & /api/devices/backends respond cleanly
    const ocrRes = await rawHttpRequest({
      port: srv.port,
      path: '/api/ocr/status',
      headers: { 'X-Meo-Token': token },
    });
    assert.equal(ocrRes.status, 200);
    const ocrJson = JSON.parse(ocrRes.body);
    assert.ok(['auto', 'onnx', 'winrt'].includes(ocrJson.mode));
    assert.ok(ocrJson.winrt && typeof ocrJson.winrt.ready === 'boolean');

    const devRes = await rawHttpRequest({
      port: srv.port,
      path: '/api/devices/backends',
      headers: { 'X-Meo-Token': token },
    });
    assert.equal(devRes.status, 200);
    const devJson = JSON.parse(devRes.body);
    assert.equal(devJson.ok, true);
    assert.ok(devJson.backends && 'adb' in devJson.backends && 'browser' in devJson.backends);

    // 6. WebSocket rejects missing token and accepts valid ?token=
    const wsBadRejected = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => resolve(401));
      ws.on('open', () => { ws.close(); resolve(200); });
    });
    assert.equal(wsBadRejected, 401);

    const wsGoodOpened = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws?token=${encodeURIComponent(token)}`);
      ws.on('open', () => { ws.close(); resolve(true); });
      ws.on('error', () => resolve(false));
    });
    assert.equal(wsGoodOpened, true);

    // 7. Regression: EADDRINUSE rejects cleanly instead of crashing via unhandled WebSocketServer error
    const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-sec-dup-'));
    try {
      await assert.rejects(
        () => startBackendServer({ port: srv.port, dataDir: tmpDir2 }),
        (err) => err && err.code === 'EADDRINUSE',
      );
    } finally {
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }
  } finally {
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P0: Config store sanitizes desktop tray, autostart, and OCR settings', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cfg-test-'));
  try {
    const store = createConfigStore(tmpDir);
    const def = store.getSettings();
    assert.equal(def.close_to_tray, true);
    assert.equal(def.auto_start, false);
    assert.equal(def.start_minimized, true);
    assert.equal(def.ocr_backend, 'auto');
    assert.equal(def.ocr_model_dir, '');

    store.saveConfig({
      settings: {
        close_to_tray: false,
        auto_start: true,
        start_minimized: false,
        ocr_backend: 'onnx',
        ocr_model_dir: 'D:\\ocr_models',
      },
    });
    const next = store.getSettings();
    assert.equal(next.close_to_tray, false);
    assert.equal(next.auto_start, true);
    assert.equal(next.start_minimized, false);
    assert.equal(next.ocr_backend, 'onnx');
    assert.equal(next.ocr_model_dir, 'D:\\ocr_models');

    // Invalid ocr_backend falls back to 'auto'
    store.saveConfig({ settings: { ocr_backend: 'invalid_backend' } });
    assert.equal(store.getSettings().ocr_backend, 'auto');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1: VisionPro ONNX OCR status RPC & ocr.js auto fallback', async () => {
  const proSt = await visionBackend.ocrOnnxStatus('');
  assert.equal(proSt.available, true);
  assert.equal(proSt.engine, 'onnx');
  assert.equal(typeof proSt.ready, 'boolean');

  const autoSt = await ocr.getOcrStatus({ backend: 'auto', force: true });
  assert.equal(autoSt.ok, true);
  assert.ok(['onnx', 'winrt'].includes(autoSt.effective_backend));
  visionBackend.shutdownPro();
});

test('P1: Lossless bundle upgrade preserves user option_values, param_values & execution_mode and reports dependency warnings', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-bundle-upg-'));
  try {
    const storage = createStorage(tmpDir);
    const v1 = newFlow({
      name: '每日任务 v1',
      project: 'demo_proj',
      kind: 'main',
      options: [
        { key: 'mode', label: '模式', type: 'select', default: 'fast' },
        { key: 'legacy_opt', label: '旧项', type: 'boolean', default: false },
      ],
      option_values: { mode: 'deep', legacy_opt: true },
      params: [
        { key: 'retry_limit', label: '重试上限', type: 'number', default: 3 },
      ],
      param_values: { retry_limit: 9 },
      settings: { execution_mode: 'child_session' },
    });
    await storage.saveFlow(v1);

    // Author releases v2: adds a new node, keeps 'mode' option, drops 'legacy_opt', adds 'new_opt', sets readonly=true
    const v2 = normalizeFlow({
      ...JSON.parse(JSON.stringify(v1)),
      name: '每日任务 v2',
      description: '作者升级版逻辑',
      readonly: true,
      author_version: '2.0.0',
      options: [
        { key: 'mode', label: '模式', type: 'select', default: 'fast' },
        { key: 'new_opt', label: '新增选项', type: 'boolean', default: true },
      ],
      option_values: { mode: 'fast', new_opt: true },
      param_values: { retry_limit: 3 },
      settings: { execution_mode: 'local' },
    });
    addNode(v2, 'control.subflow', 400, 220, '缺失子流程测试', { flowId: 'flow_missing_dep_999' });
    assert.equal(flowSummary(v2).readonly, true);

    const bundle = {
      format: 'meo-flow-bundle',
      schema_version: 1,
      min_engine_version: '99.0.0',
      flows: [v2],
      custom_nodes: [],
      assets: [],
      data_files: [],
      sidecars: [],
    };

    const res = await importBundle({ storage, dataDir: tmpDir }, bundle, {
      conflict: 'upgrade_preserve_user',
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.upgraded_flows, [v1.id]);
    assert.ok(res.preserved_user_configs >= 3);
    assert.ok(res.dependency_warnings.some((w) => w.includes('99.0.0')));
    assert.ok(res.dependency_warnings.some((w) => w.includes('flow_missing_dep_999')));

    const loaded = await storage.loadFlow(v1.id);
    assert.equal(loaded.name, '每日任务 v2');
    assert.equal(loaded.readonly, true);
    assert.equal(loaded.author_version, '2.0.0');
    // User customizations preserved!
    assert.equal(loaded.option_values.mode, 'deep');
    assert.equal(loaded.option_values.new_opt, true);
    assert.equal('legacy_opt' in loaded.option_values, false);
    assert.equal(loaded.param_values.retry_limit, 9);
    assert.equal(loaded.settings.execution_mode, 'child_session');

    // Also verify exportBundle stamps engine_version
    const exported = await exportBundle({ storage, dataDir: tmpDir }, { flowIds: [v1.id] });
    assert.ok(exported.engine_version && compareSemver(exported.engine_version, '0.1.0') >= 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1/P2: Packaging preflight, split native binaries, and Vite code-split chunks (<500 KB) all pass', async () => {
  // 1. Packaging preflight exits cleanly
  const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/verify-package.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.match(out, /PASSED/);

  // 2. Split native winhelper.exe works
  const ping = await winhelper.call('ping', {}, 5000);
  assert.equal(ping.ok, true);
  winhelper.shutdown();

  // 3. Split native meo-childsession-host.exe --check-env returns valid JSON
  const csOut = execFileSync(path.join(ROOT, 'native/meo-childsession-host.exe'), ['--check-env'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15000,
  });
  const csJson = JSON.parse(csOut.trim().split(/\r?\n/).pop());
  assert.equal(typeof csJson.is64Bit, 'boolean');

  // 4. Vite code-split assets: multiple JS chunks and every chunk < 500 KB
  const assetsDir = path.join(ROOT, 'dist/ui/assets');
  const jsChunks = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
  assert.ok(jsChunks.length >= 8, `Expected >= 8 split JS chunks, got ${jsChunks.length}`);
  for (const chunk of jsChunks) {
    const bytes = fs.statSync(path.join(assetsDir, chunk)).size;
    assert.ok(bytes < 500 * 1024, `Chunk ${chunk} exceeds 500 KB (${(bytes / 1024).toFixed(1)} KB)`);
  }
});
