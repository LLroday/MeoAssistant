import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { listenHttp } = require('../src/backend/http/listen');
const winhelper = require('../src/engine/winhelper');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { normalizeFlow } = require('../src/shared/flow');
const { startBackendServer } = require('../src/backend/server');

/* ───────────────────── Minimal PNG encoder for vision tests ───────────────────── */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function makePngBase64(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
}

function makeArrowImage(direction) {
  // 41x41 dark image with an asymmetric golden arrow pointing N / E / S / W
  const w = 41, h = 41;
  const rgba = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    rgba[i * 4] = 20; rgba[i * 4 + 1] = 24; rgba[i * 4 + 2] = 30; rgba[i * 4 + 3] = 255;
  }
  const setGold = (x, y) => {
    if (x < 0 || x >= w || y < 0 || y >= h) return;
    const i = (y * w + x) * 4;
    rgba[i] = 255; rgba[i + 1] = 210; rgba[i + 2] = 40; rgba[i + 3] = 255;
  };
  // Local arrow pointing UP (tip at y=-11, wide base at y=+3..+6)
  for (let ly = -11; ly <= 6; ly += 1) {
    const halfW = ly < -7 ? Math.max(0, Math.round((ly + 11) * 0.45))
      : (ly <= 1 ? Math.round((ly + 11) * 0.42) : Math.max(2, 7 - (ly - 1)));
    for (let lx = -halfW; lx <= halfW; lx += 1) {
      let rx = lx, ry = ly;
      if (direction === 'E') { rx = -ly; ry = lx; }
      else if (direction === 'S') { rx = -lx; ry = -ly; }
      else if (direction === 'W') { rx = ly; ry = -lx; }
      setGold(20 + rx, 20 + ry);
    }
  }
  return makePngBase64(w, h, rgba);
}

function angleDiff(a, b) {
  const d = Math.abs(((a - b + 540) % 360) - 180);
  return d;
}

/* ───────────────────── Test 1: Native winhelper HSV Blob + PCA Heading ───────────────────── */

test('Native winhelper: hsv_blob_analyze detects golden arrow and PCA heading for N/E/S/W', async () => {
  const cases = [
    { dir: 'N', expected: 0 },
    { dir: 'E', expected: 90 },
    { dir: 'S', expected: 180 },
    { dir: 'W', expected: 270 },
  ];
  for (const c of cases) {
    const b64 = makeArrowImage(c.dir);
    const imp = await winhelper.call('import_capture', { data: b64 }, 10000);
    const res = await winhelper.call('hsv_blob_analyze', {
      captureId: imp.captureId,
      hsvSpace: 'opencv',
      hMin: 12,
      hMax: 42,
      sMin: 100,
      sMax: 255,
      vMin: 185,
      vMax: 255,
      minArea: 24,
      computeHeading: true,
    }, 10000);
    await winhelper.call('release_capture', { captureId: imp.captureId }, 5000);
    assert.equal(res.found, true, `Direction ${c.dir} should find arrow blob`);
    assert.equal(res.headingValid, true, `Direction ${c.dir} heading should be valid`);
    assert.ok(
      angleDiff(res.angleDeg, c.expected) <= 8,
      `Direction ${c.dir}: expected ~${c.expected}°, got ${res.angleDeg}°`,
    );
  }
});

/* ───────────────────── Test 2: Native winhelper register_image + masked cross-image match ───────────────────── */

test('Native winhelper: register_image + masked cross-image match_template locates distracted ROI on offline map', async () => {
  const mw = 160, mh = 160;
  const mapRgba = Buffer.alloc(mw * mh * 4);
  for (let y = 0; y < mh; y += 1) {
    for (let x = 0; x < mw; x += 1) {
      const i = (y * mw + x) * 4;
      // Rich non-repeating pseudo-terrain pattern
      const r = (Math.sin(x * 0.13) * 60 + Math.cos(y * 0.17) * 50 + ((x * 7 + y * 13) % 41) + 120) & 255;
      const g = (Math.cos(x * 0.19 + y * 0.09) * 60 + ((x * 11 ^ y * 5) % 47) + 115) & 255;
      const b = (Math.sin((x + y) * 0.11) * 55 + ((x * 3 + y * 17) % 37) + 110) & 255;
      mapRgba[i] = Math.max(0, Math.min(255, Math.round(r)));
      mapRgba[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      mapRgba[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
      mapRgba[i + 3] = 255;
    }
  }
  const mapB64 = makePngBase64(mw, mh, mapRgba);

  // Extract 32x32 patch from (74, 52) and corrupt its 12x12 center with bright white HUD overlay
  const tx0 = 74, ty0 = 52, tw = 32, th = 32;
  const patchRgba = Buffer.alloc(tw * th * 4);
  const maskRgba = Buffer.alloc(tw * th * 4);
  for (let y = 0; y < th; y += 1) {
    for (let x = 0; x < tw; x += 1) {
      const si = ((ty0 + y) * mw + (tx0 + x)) * 4;
      const di = (y * tw + x) * 4;
      const inCenter = x >= 10 && x < 22 && y >= 10 && y < 22;
      if (inCenter) {
        patchRgba[di] = 255; patchRgba[di + 1] = 255; patchRgba[di + 2] = 255; patchRgba[di + 3] = 255;
        maskRgba[di] = 0; maskRgba[di + 1] = 0; maskRgba[di + 2] = 0; maskRgba[di + 3] = 255;
      } else {
        patchRgba[di] = mapRgba[si];
        patchRgba[di + 1] = mapRgba[si + 1];
        patchRgba[di + 2] = mapRgba[si + 2];
        patchRgba[di + 3] = 255;
        maskRgba[di] = 255; maskRgba[di + 1] = 255; maskRgba[di + 2] = 255; maskRgba[di + 3] = 255;
      }
    }
  }

  const reg = await winhelper.call('register_image', { key: 'test_map_01', image: mapB64 }, 10000);
  assert.equal(reg.ok, true);
  assert.equal(reg.width, mw);

  const cap = await winhelper.call('import_capture', { data: makePngBase64(tw, th, patchRgba) }, 10000);
  const res = await winhelper.call('match_template', {
    sourceKey: 'test_map_01',
    templateCaptureId: cap.captureId,
    mask: makePngBase64(tw, th, maskRgba),
    maskKey: 'test_ring_mask_01',
    region: '40,30,90,90',
    threshold: 0.85,
    grayscale: true,
  }, 10000);
  await winhelper.call('release_capture', { captureId: cap.captureId }, 5000);

  assert.equal(res.found, true);
  assert.equal(res.x, tx0);
  assert.equal(res.y, ty0);
  assert.ok(res.score >= 0.98, `Expected masked NCC >= 0.98, got ${res.score}`);
});

/* ───────────────────── Test 3: Executor + SDK (moveRelative, runLoop, releaseAllKeys, data files, HTTP >50KB & SSE) ───────────────────── */

test('Engine & SDK: moveRelative, runLoop auto key release, data file sandbox, HTTP >50KB, and SSE streaming', async () => {
  // Start local mock HTTP + SSE server
  const bigArray = Array.from({ length: 2500 }, (_, i) => ({ id: i, name: `point_${i}`, x: i * 2, y: i * 3 }));
  const bigJson = JSON.stringify({ items: bigArray });
  assert.ok(bigJson.length > 80000, 'Test payload must exceed old 50KB cap');

  const mockSrv = http.createServer((req, res) => {
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(bigJson);
      return;
    }
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
      res.write('event: state\ndata: {"x":100,"y":200,"heading":45}\n\n');
      setTimeout(() => {
        res.write('event: state\ndata: {"x":110,"y":210,"notice":"附近有特殊奇波"}\n\n');
      }, 30);
      setTimeout(() => {
        try { res.end(); } catch { /* ignore */ }
      }, 150);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await listenHttp(mockSrv, '127.0.0.1');
  const port = mockSrv.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-openworld-'));
  const relMoves = [];
  const keyLog = [];
  const artifacts = [];

  try {
    const userDir = path.join(tmpDir, 'user-data');
    const host = {
      async mouseRelative(dx, dy, opts) {
        relMoves.push({ dx, dy, opts });
        return { ok: true, dx, dy, steps: opts?.steps || 1 };
      },
      async key(k, mode) { keyLog.push({ k, mode }); return { ok: true }; },
      async findWindow() { return { hwnd: 1, title: 'Game', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 1280, client_height: 720 }; },
      async windowInfo() { return { hwnd: 1, title: 'Game', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 1280, client_height: 720 }; },
      async focusWindow() { return true; },
      readDataFile(rel) {
        const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!clean || clean.includes('..')) return null;
        const p1 = path.resolve(tmpDir, clean);
        if (fs.existsSync(p1)) return fs.readFileSync(p1, 'utf8');
        const p2 = path.resolve(userDir, clean);
        if (fs.existsSync(p2)) return fs.readFileSync(p2, 'utf8');
        return null;
      },
      writeDataFile(rel, content, opts = {}) {
        const clean = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!clean || clean.includes('..')) throw new Error('path_traversal_blocked');
        const full = path.resolve(userDir, clean);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const txt = typeof content === 'string' ? content : JSON.stringify(content);
        if (opts.append) fs.appendFileSync(full, txt, 'utf8');
        else fs.writeFileSync(full, txt, 'utf8');
        return { ok: true, path: `user-data/${clean}`, bytes: Buffer.byteLength(txt) };
      },
      emitArtifact(art) {
        artifacts.push(art);
        return { id: `art_${artifacts.length}`, ...art };
      },
    };

    const flow = normalizeFlow({
      id: 'flow_sdk_upgrade_test',
      name: 'SDK Upgrade Test',
      mode: 'script',
      target: { window_title: 'Game' },
      script: `
        const loopRes = await meo.runLoop(50, async ({ tick, stop }) => {
          if (tick === 1) await meo.key('w', 'down');
          await meo.moveRelative(15, -2, { duration: 0.01, steps: 2 });
          if (tick >= 3) stop('reached');
        }, { maxDurationSec: 5 });
        meo.setVar('loopTicks', loopRes.ticks);
        meo.setVar('loopVal', loopRes.value);

        const big = await meo.http('http://127.0.0.1:${port}/big');
        meo.setVar('bigCount', big.json?.items?.length || 0);

        const sseHits = [];
        await meo.httpSse('http://127.0.0.1:${port}/events', (ev) => {
          sseHits.push(ev.json);
          if (ev.json?.notice) return false;
        }, { timeoutMs: 5000 });
        meo.setVar('sseCount', sseHits.length);

        meo.writeDataFile('scan/kibo.json', { hits: sseHits });
        const readBack = JSON.parse(meo.readDataFile('scan/kibo.json'));
        meo.setVar('readBackCount', readBack.hits.length);

        let blocked = false;
        try { meo.writeDataFile('../escape.txt', 'bad'); } catch { blocked = true; }
        meo.setVar('traversalBlocked', blocked);

        meo.emitArtifact({ kind: 'pin', title: '特殊奇波', summary: '测试发现', data: { region: 'xysg', x: 110, y: 210 } });
      `,
    });

    const rt = new RunRuntime({ runId: 'run_t3', flow, settings: {}, dryRun: false, host });
    const ex = new Executor(rt, host);
    const out = await ex.runTop(flow);

    assert.equal(out.status, 'success', out.error || '');
    assert.equal(rt.variables.loopTicks, 3);
    assert.equal(rt.variables.loopVal, 'reached');
    assert.equal(relMoves.length, 3);
    assert.deepEqual(relMoves[0], { dx: 15, dy: -2, opts: { duration: 0.01, steps: 2 } });
    // W key must have been released automatically when runLoop exited
    assert.ok(keyLog.some((e) => e.k === 'w' && e.mode === 'down'));
    assert.ok(keyLog.some((e) => e.k === 'w' && e.mode === 'up'));
    assert.equal(rt.variables.bigCount, 2500);
    assert.equal(rt.variables.sseCount, 2);
    assert.equal(rt.variables.readBackCount, 2);
    assert.equal(rt.variables.traversalBlocked, true);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].kind, 'pin');
  } finally {
    mockSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ───────────────────── Test 4: Backend Integration — Sidecar lifecycle, Run Artifacts export, Flow Bundle round-trip ───────────────────── */

test('Backend Integration: Managed Sidecar, Run Artifacts export (JSON/CSV/meomarks/GeoJSON), and Flow Bundle export/import', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-srv-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-srv-b-'));
  const srvA = await startBackendServer({ port: 0, dataDir: dirA });
  const srvB = await startBackendServer({ port: 0, dataDir: dirB });

  const reqJson = async (baseUrl, method, p, body) => {
    const r = await fetch(`${baseUrl}${p}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: r.status, text, json };
  };

  try {
    // 1. Register a real managed Node HTTP sidecar script
    const sidecarPort = 19000 + Math.floor(Math.random() * 5000);
    const sidecarScript = path.join(dirA, 'mock_sidecar.js');
    fs.writeFileSync(sidecarScript, `
      const http = require('node:http');
      const s = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, region: 'xysg', x: 2636, y: 5244, heading: 90 }));
      });
      s.listen(${sidecarPort}, '127.0.0.1', () => console.log('SIDE_READY'));
    `, 'utf8');

    const scSave = await reqJson(srvA.baseUrl, 'POST', '/api/sidecars', {
      id: 'sidecar_mock_map',
      name: 'Mock Map Sidecar',
      project: 'global',
      command: `"${process.execPath}" "${sidecarScript}"`,
      health_url: `http://127.0.0.1:${sidecarPort}/api/state`,
      startup_timeout_ms: 8000,
    });
    assert.equal(scSave.status, 200);
    assert.equal(scSave.json.id, 'sidecar_mock_map');

    const scEnsure = await reqJson(srvA.baseUrl, 'POST', '/api/sidecars/sidecar_mock_map/ensure', {});
    assert.equal(scEnsure.status, 200);
    assert.equal(scEnsure.json.ok, true);
    assert.ok(scEnsure.json.pid > 0);

    const scLogs = await reqJson(srvA.baseUrl, 'GET', '/api/sidecars/sidecar_mock_map/logs');
    assert.equal(scLogs.status, 200);
    assert.ok(scLogs.json.logs.some((l) => l.line.includes('SIDE_READY')));

    // 2. Create custom node, asset, data file, subflow, and main script flow referencing all of them
    const cnRes = await reqJson(srvA.baseUrl, 'POST', '/api/custom-nodes', {
      slug: 'test_pin_helper',
      title: '测试标记助手',
      code: 'meo.log("custom pin"); return { result: true };',
    });
    assert.equal(cnRes.status, 200);

    const tinyImg = makeArrowImage('N');
    const assetRes = await reqJson(srvA.baseUrl, 'POST', '/api/assets/upload', {
      name: 'special_kibo_test.png',
      data: tinyImg,
    });
    assert.equal(assetRes.status, 200);

    fs.mkdirSync(path.join(dirA, 'user-data', 'routes'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'user-data', 'routes', 'xysg-full.json'), JSON.stringify({
      region: 'xysg',
      strokes: [{ label: '1', points: [[2636, 5244], [2700, 5100]] }],
    }), 'utf8');

    const subFlowRes = await reqJson(srvA.baseUrl, 'POST', '/api/flows', {
      name: '扫图子流程',
      project: 'global',
      kind: 'sub',
    });
    const subId = subFlowRes.json.flow.id;
    const subPut = await reqJson(srvA.baseUrl, 'PUT', `/api/flows/${subId}`, {
      ...subFlowRes.json.flow,
      nodes: [
        { id: 'n_start', type: 'control.start', title: '开始', values: {} },
        { id: 'n_cn', type: 'custom.test_pin_helper', title: '测试标记助手', values: {} },
      ],
      edges: [
        { id: 'e1', source: 'n_start', sourceHandle: 'out', target: 'n_cn', targetHandle: 'in' },
      ],
    });
    assert.equal(subPut.status, 200);

    const mainFlowRes = await reqJson(srvA.baseUrl, 'POST', '/api/flows', {
      name: '自动扫图主流程',
      project: 'global',
      kind: 'main',
      mode: 'script',
      script: `
        const sc = await meo.sidecar.ensure('sidecar_mock_map');
        const st = await meo.http('http://127.0.0.1:${sidecarPort}/api/state');
        const route = JSON.parse(meo.readDataFile('routes/xysg-full.json'));
        await meo.runSubflow('${subId}');
        const tpl = 'special_kibo_test.png';
        meo.writeDataFile('scan/out.json', { points: route.strokes[0].points.length, tpl });
        meo.emitArtifact({
          kind: 'pin',
          title: '特殊奇波 #1',
          summary: '自动扫图命中',
          data: { region: st.json.region, x: st.json.x, y: st.json.y, name: '特殊奇波 #1' },
          tags: ['special_kibo', 'xysg'],
        });
      `,
    });
    const mainId = mainFlowRes.json.flow.id;

    // 3. Run main flow and verify Run Artifacts + JSON / CSV / apbmarks exports
    const runStart = await reqJson(srvA.baseUrl, 'POST', `/api/flows/${mainId}/run`, {});
    assert.equal(runStart.status, 200);
    const runId = runStart.json.run_id || runStart.json.run?.run_id;
    assert.ok(runId, `Expected run_id in response: ${runStart.text}`);

    let runStatus = null;
    for (let i = 0; i < 40; i += 1) {
      const r = await reqJson(srvA.baseUrl, 'GET', `/api/runs/${runId}`);
      runStatus = r.json;
      if (['success', 'error', 'stopped'].includes(runStatus.status)) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(runStatus.status, 'success', runStatus.error || '');

    const artRes = await reqJson(srvA.baseUrl, 'GET', `/api/runs/${runId}/artifacts`);
    assert.equal(artRes.status, 200);
    assert.equal(artRes.json.artifacts.length, 1);
    assert.equal(artRes.json.artifacts[0].title, '特殊奇波 #1');

    const csvRes = await reqJson(srvA.baseUrl, 'GET', `/api/runs/${runId}/artifacts/export?format=csv`);
    assert.equal(csvRes.status, 200);
    assert.ok(csvRes.text.includes('特殊奇波 #1'));

    const marksRes = await reqJson(srvA.baseUrl, 'GET', `/api/runs/${runId}/artifacts/export?format=meomarks`);
    assert.equal(marksRes.status, 200);
    assert.equal(marksRes.json.format, 'meomarks');
    assert.equal(marksRes.json.app, 'MeoAssistant');
    assert.equal(marksRes.json.markers.length, 1);
    assert.equal(marksRes.json.markers[0].x, 2636);
    assert.equal(marksRes.json.markers[0].y, 5244);

    const geoRes = await reqJson(srvA.baseUrl, 'GET', `/api/runs/${runId}/artifacts/export?format=geojson`);
    assert.equal(geoRes.status, 200);
    assert.equal(geoRes.json.type, 'FeatureCollection');
    assert.equal(geoRes.json.features.length, 1);
    assert.deepEqual(geoRes.json.features[0].geometry.coordinates, [2636, 5244]);

    // 4. Export Flow Bundle from Server A and import into fresh Server B
    const expRes = await reqJson(srvA.baseUrl, 'POST', '/api/bundles/export', { flow_id: mainId });
    assert.equal(expRes.status, 200);
    const bundle = expRes.json;
    assert.equal(bundle.format, 'meo-flow-bundle');
    assert.equal(bundle.summary.flows, 2);
    assert.equal(bundle.summary.custom_nodes, 1);
    assert.equal(bundle.summary.assets, 1);
    assert.ok(bundle.summary.data_files >= 1);
    assert.equal(bundle.summary.sidecars, 1);

    const impRes = await reqJson(srvB.baseUrl, 'POST', '/api/bundles/import', { bundle, conflict: 'overwrite' });
    assert.equal(impRes.status, 200);
    assert.equal(impRes.json.imported.flows.length, 2);
    assert.equal(impRes.json.imported.custom_nodes.length, 1);
    assert.equal(impRes.json.imported.assets.length, 1);
    assert.ok(impRes.json.imported.data_files.length >= 1);
    assert.equal(impRes.json.imported.sidecars.length, 1);

    // Verify Server B actually persisted route data file, custom node, asset, and sidecar
    assert.ok(fs.existsSync(path.join(dirB, 'user-data', 'routes', 'xysg-full.json')));
    const bSidecars = await reqJson(srvB.baseUrl, 'GET', '/api/sidecars');
    assert.ok(bSidecars.json.sidecars.some((s) => s.id === 'sidecar_mock_map'));

    // Stop sidecar explicitly
    const scStop = await reqJson(srvA.baseUrl, 'POST', '/api/sidecars/sidecar_mock_map/stop', {});
    assert.equal(scStop.status, 200);
    assert.equal(scStop.json.stopped, true);
  } finally {
    await srvA.shutdown();
    await srvB.shutdown();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test.after(() => {
  winhelper.shutdown();
});
