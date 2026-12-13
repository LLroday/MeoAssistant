import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startBackendServer } = require('../src/backend/server');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createProjectStore } = require('../src/backend/projects');
const { createCustomNodeStore } = require('../src/backend/custom-nodes');
const { createSidecarStore } = require('../src/backend/sidecars');
const { exportBundle, importBundle } = require('../src/backend/bundles');
const { createMapTracker } = require('../src/engine/map-tracker');
const { findEmptyRegion } = require('../src/engine/vision-utils');
const { followRoute, calibrateTurnSensitivity } = require('../src/engine/route-follower');
const visionBackend = require('../src/engine/vision-backend');
const winHelper = require('../src/engine/winhelper');

test.after(async () => {
  try { await visionBackend.shutdownPro(); } catch {}
  try { await winHelper.shutdown?.(); } catch {}
});

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

// Helper: generate a deterministic textured PNG (using Vision Pro build_pyramid or pure minimal valid PNG)
function writeMinimalPng(filePath, width = 64, height = 64) {
  const zlib = require('node:zlib');
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const body = Buffer.concat([t, data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 3;
      raw[p] = (x * 7 + y * 3) & 255;
      raw[p + 1] = ((x ^ y) * 5) & 255;
      raw[p + 2] = (y * 9 + ((x >> 2) * 31)) & 255;
    }
  }
  const idat = zlib.deflateSync(raw);
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, png);
  return png;
}

test('Gap #1: Flow Bundle supports bundle_files globs, dynamic path discovery, and external_files manifest', async () => {
  const dataDir = makeTempDir('meo-bundle-polish-');
  const projectStore = createProjectStore(dataDir);
  projectStore.list();
  const storage = createStorage(dataDir, { projectStore });
  const customNodeStore = createCustomNodeStore(dataDir);
  const sidecarStore = createSidecarStore({ dataDir, broadcast: () => {} });

  // Populate user-data files: routes, teleports, small map, and an oversized file (> maxFileBytes)
  const ud = path.join(dataDir, 'user-data');
  fs.mkdirSync(path.join(ud, 'demo_sweep/routes'), { recursive: true });
  fs.mkdirSync(path.join(ud, 'demo_sweep/maps'), { recursive: true });
  fs.writeFileSync(path.join(ud, 'demo_sweep/routes/r1.json'), JSON.stringify({ name: 'r1', points: [[1, 2]] }));
  fs.writeFileSync(path.join(ud, 'demo_sweep/routes/r2.json'), JSON.stringify({ name: 'r2', points: [[3, 4]] }));
  fs.writeFileSync(path.join(ud, 'demo_sweep/teleports.json'), JSON.stringify({ xysg: [{ name: 'T1', x: 10, y: 20 }] }));
  fs.writeFileSync(path.join(ud, 'demo_sweep/maps/big_d2.bin'), Buffer.alloc(24 * 1024, 0x41)); // 24KB > 16KB custom limit

  const flow = {
    schema_version: 2,
    id: 'flow_bundle_gap1',
    name: 'Gap1 Bundle Test',
    project: 'global',
    kind: 'main',
    mode: 'script',
    bundle_files: ['demo_sweep/routes/*'],
    script: `
      const META = { tp: 'demo_sweep/teleports.json', big: 'demo_sweep/maps/big_d2.bin' };
      meo.log(META.tp);
    `,
    nodes: [{ id: 'n_1', type: 'control.start', x: 0, y: 0, title: '开始', values: {} }],
    edges: [],
  };
  await storage.saveFlow(flow);

  const bundle = await exportBundle(
    { storage, customNodeStore, sidecarStore, projectStore, dataDir },
    { flowIds: ['flow_bundle_gap1'], maxFileBytes: 16 * 1024 },
  );

  const bundledPaths = bundle.data_files.map((d) => d.path).sort();
  assert.ok(bundledPaths.includes('user-data/demo_sweep/routes/r1.json'), 'glob r1.json should be bundled');
  assert.ok(bundledPaths.includes('user-data/demo_sweep/routes/r2.json'), 'glob r2.json should be bundled');
  assert.ok(bundledPaths.includes('user-data/demo_sweep/teleports.json'), 'dynamic script literal teleports.json should be bundled');
  assert.equal(bundle.external_files.length, 1, 'oversized file should be listed in external_files');
  assert.equal(bundle.external_files[0].path, 'user-data/demo_sweep/maps/big_d2.bin');
  assert.equal(bundle.summary.external_files, 1);

  // Import into a clean dataDir -> should restore inline files and warn about missing external_files
  const dataDir2 = makeTempDir('meo-bundle-import-');
  const projectStore2 = createProjectStore(dataDir2);
  projectStore2.list();
  const storage2 = createStorage(dataDir2, { projectStore: projectStore2 });
  const res = await importBundle(
    { storage: storage2, customNodeStore: createCustomNodeStore(dataDir2), sidecarStore: createSidecarStore({ dataDir: dataDir2, broadcast: () => {} }), projectStore: projectStore2, dataDir: dataDir2 },
    bundle,
  );
  assert.equal(res.ok, true);
  assert.ok(fs.existsSync(path.join(dataDir2, 'user-data/demo_sweep/routes/r1.json')));
  assert.ok(fs.existsSync(path.join(dataDir2, 'user-data/demo_sweep/teleports.json')));
  assert.equal(res.missing_external_files.length, 1);
  assert.ok(res.warnings.some((w) => w.includes('big_d2.bin')), 'import should warn about missing external file');

  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(dataDir2, { recursive: true, force: true });
});

test('Gap #2: User-Data REST API (upload/list/download/delete/path-traversal) & Map Pyramid Builder', async () => {
  const dataDir = makeTempDir('meo-userdata-api-');
  const server = await startBackendServer({ port: 0, dataDir });
  try {
    const base = server.baseUrl;

    // Upload JSON text
    const up1 = await fetchJson(`${base}/api/user-data/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'routes/test_route.json', text: JSON.stringify({ ok: true, n: 42 }) }),
    });
    assert.equal(up1.status, 200);
    assert.equal(up1.data.file.path, 'routes/test_route.json');

    // Path traversal blocked
    const bad = await fetchJson(`${base}/api/user-data/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: '../config.json', text: '{}' }),
    });
    assert.equal(bad.status, 400);

    // Upload a 128x128 PNG map source
    const srcTmp = path.join(dataDir, 'tmp_src.png');
    const pngBuf = writeMinimalPng(srcTmp, 128, 128);
    const upImg = await fetchJson(`${base}/api/user-data/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'maps/source_map.png', data_base64: pngBuf.toString('base64') }),
    });
    assert.equal(upImg.status, 200);

    // List files
    const list = await fetchJson(`${base}/api/user-data`);
    assert.equal(list.status, 200);
    assert.ok(list.data.files.some((f) => f.path === 'routes/test_route.json'));
    assert.ok(list.data.files.some((f) => f.path === 'maps/source_map.png'));

    // Build pyramid (d2 & d8) if Vision Pro is available
    if (visionBackend.isProAvailable()) {
      const pyr = await fetchJson(`${base}/api/user-data/build-pyramid`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source_path: 'maps/source_map.png',
          output_dir: 'maps/out',
          prefix: 'unit_z7',
          factors: [2, 8],
        }),
      });
      assert.equal(pyr.status, 200, `build-pyramid failed: ${JSON.stringify(pyr.data)}`);
      assert.equal(pyr.data.sourceWidth, 128);
      assert.equal(pyr.data.outputs.length, 2);
      const d2 = pyr.data.outputs.find((o) => o.factor === 2);
      const d8 = pyr.data.outputs.find((o) => o.factor === 8);
      assert.equal(d2.width, 64);
      assert.equal(d8.width, 16);
      assert.ok(fs.existsSync(path.join(dataDir, 'user-data', d2.path)));
      assert.ok(fs.existsSync(path.join(dataDir, 'user-data', d8.path)));
    }

    // Delete file
    const del = await fetchJson(`${base}/api/user-data/file?path=${encodeURIComponent('routes/test_route.json')}`, {
      method: 'DELETE',
    });
    assert.equal(del.status, 200);
    const list2 = await fetchJson(`${base}/api/user-data`);
    assert.ok(!list2.data.files.some((f) => f.path === 'routes/test_route.json'));
  } finally {
    await server.shutdown();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Gap #3: MapTracker native Dual-Level Pyramid (coarse -> fine) returns unified world coordinates', async () => {
  const registered = new Map();
  const matchCalls = [];

  const mockSdk = {
    async capture() {
      return { width: 1920, height: 1080 };
    },
    async registerImage(key, opts) {
      const isCoarse = key.includes('coarse');
      const info = { key, width: isCoarse ? 1024 : 4096, height: isCoarse ? 1024 : 4096, dataPath: opts.dataPath };
      registered.set(key, info);
      return info;
    },
    async matchInImage(sourceKey, opts) {
      matchCalls.push({ sourceKey, opts });
      if (sourceKey.includes('coarse')) {
        // World (2640, 5240) on d8 is (330, 655)
        return { found: true, centerX: 330, centerY: 655, scale: 0.2175, score: 0.82, margin: 0.25, backend: 'pro' };
      }
      // On d2 (factor 2), world (2638, 5242) is (1319, 2621)
      return { found: true, centerX: 1319, centerY: 2621, scale: 0.87, score: 0.94, margin: 0.42, backend: 'pro' };
    },
    async hsvBlobAnalyze() {
      return { found: true, headingValid: true, angleDeg: 135.5 };
    },
  };

  const tracker = await createMapTracker(mockSdk, {
    maps: {
      xysg: {
        coarseDataPath: 'maps/xysg_d8.png',
        fineDataPath: 'maps/xysg_d2.png',
        coarseFactor: 8,
        fineFactor: 2,
        metersPerPixel: 2100 / 8192,
      },
    },
    minimapRegion: '20,20,220,220',
    worldScales: [1.74],
    heading: { enabled: true },
    trackRadiusPx: 180,
  });

  // 1st call: coarse global lock -> same-frame fine refinement (fresh: false) -> unified world coords!
  const pose1 = await tracker.locate({ fresh: true });
  assert.equal(pose1.found, true);
  assert.equal(pose1.region, 'xysg');
  assert.equal(pose1.level, 'fine');
  assert.equal(pose1.x, 2638);
  assert.equal(pose1.y, 5242);
  assert.equal(pose1.heading, 135.5);
  assert.equal(matchCalls.length, 2, '1st locate should do coarse then same-frame fine');
  assert.ok(matchCalls[0].sourceKey.includes('coarse'));
  assert.ok(matchCalls[1].sourceKey.includes('fine'));
  assert.equal(matchCalls[1].opts.fresh, false, 'same-frame fine refine must reuse capture (fresh: false)');
  assert.ok(matchCalls[1].opts.region, 'fine refine must search local ROI around coarse projection');

  // 2nd call: already locked on fine -> single local fine match directly!
  const pose2 = await tracker.locate({ fresh: true });
  assert.equal(pose2.found, true);
  assert.equal(pose2.state, 'tracking');
  assert.equal(pose2.level, 'fine');
  assert.equal(matchCalls.length, 3, 'warm tracking should only invoke fine level once');
  assert.ok(matchCalls[2].sourceKey.includes('fine'));
});

test('Gap #4 & #6: calibrateTurnSensitivity converges accurately under simulated 3D turn physics', async () => {
  const TRUE_PX_PER_DEG = 3.5;
  let simHeading = 40;
  const mockSdk = {
    async moveRelative(dx) {
      simHeading = ((simHeading + dx / TRUE_PX_PER_DEG) % 360 + 360) % 360;
    },
    async sleep() {},
  };
  const res = await calibrateTurnSensitivity(mockSdk, {
    getHeading: async () => simHeading,
    testDx: 175,
    samples: 3,
    settleSec: 0.01,
    duration: 0.01,
  });
  assert.equal(res.ok, true);
  assert.ok(Math.abs(res.pxPerDeg - TRUE_PX_PER_DEG) < 0.05, `expected ~3.5, got ${res.pxPerDeg}`);
  assert.equal(res.samples, 6);
  assert.equal(res.detail.length, 6);
});

test('Gap #4: meo.pauseSelf releases held keys, pauses run cleanly, and resumes on runner.resume()', async () => {
  const dataDir = makeTempDir('meo-pauseself-');
  const projectStore = createProjectStore(dataDir);
  projectStore.list();
  const storage = createStorage(dataDir, { projectStore });
  const configStore = createConfigStore(dataDir);
  const events = [];
  const collectEv = (payload) => {
    if (payload?.type === 'events' && Array.isArray(payload.events)) events.push(...payload.events);
    else if (payload?.type === 'event' && payload.event) events.push(payload.event);
    else if (payload) events.push(payload);
  };
  const runner = createRunner({
    storage,
    configStore,
    llm: null,
    broadcast: collectEv,
  });

  const flow = {
    schema_version: 2,
    id: 'flow_pause_self_test',
    name: 'PauseSelf Test',
    project: 'global',
    kind: 'main',
    mode: 'script',
    script: `
      meo.setVar('stage', 'before_pause');
      meo.setVar('run_id_seen', meo.runId);
      meo.notify('测试通知', '即将自暂停', 'info');
      await meo.pauseSelf('等待人工处理');
      meo.setVar('stage', 'after_resume');
      return { resumed: true, runId: meo.runId };
    `,
    nodes: [{ id: 'n_1', type: 'control.start', x: 0, y: 0, title: '开始', values: {} }],
    edges: [],
  };
  await storage.saveFlow(flow);

  const started = await runner.start(flow.id, { dryRun: false });
  const runId = started.run_id;

  // Wait until paused
  let paused = false;
  for (let i = 0; i < 60; i++) {
    const st = runner.getRun(runId);
    if (st && st.status === 'paused') { paused = true; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(paused, true, `run should enter paused state via meo.pauseSelf(), got ${JSON.stringify(runner.getRun(runId))}`);
  await new Promise((r) => setTimeout(r, 120)); // allow batched broadcast flush
  assert.ok(events.some((e) => e.type === 'notify' && e.title === '测试通知'), 'meo.notify should broadcast notify event');

  // Resume run
  const resumed = runner.resume(runId);
  assert.equal(resumed, true);

  // Wait until succeeded
  let finalRec = null;
  for (let i = 0; i < 60; i++) {
    const st = runner.getRun(runId);
    if (st && st.status !== 'running' && st.status !== 'paused') { finalRec = st; break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(finalRec?.status, 'success', `expected success, got ${finalRec?.status}: ${finalRec?.error}`);
  assert.equal(finalRec.variables.stage, 'after_resume');
  assert.equal(finalRec.variables.run_id_seen, runId);

  await runner.shutdown();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('Gap #5 & #6: Native SHM capture bridge, lazy Tier 0 registration, and HUD overlay RPC smoke test', async () => {
  if (process.platform !== 'win32') return;

  // 1. HUD show & hide smoke test (non-activating topmost window)
  const hudOn = await winHelper.call('hud_update', {
    title: 'MeoHUD Smoke Test',
    lines: ['Line 1: OK', 'Line 2: 0ms'],
    badge: 'TEST',
    accent: '#22d3ee',
    anchor: 'top_right',
    width: 280,
  });
  assert.equal(hudOn.ok, true);

  const hudOff = await winHelper.call('hud_hide', {});
  assert.equal(hudOff.ok, true);

  // 2. Lazy Tier 0 registration + SHM capture export & Pro match
  if (visionBackend.isProAvailable()) {
    const tmpDir = makeTempDir('meo-shm-test-');
    try {
      const mapFile = path.join(tmpDir, 'test_map.png');
      writeMinimalPng(mapFile, 256, 256);

      const reg = await visionBackend.registerImage({
        key: 'unit_shm_map',
        path: mapFile,
      }, { backend: 'auto' });
      assert.equal(reg.ok, true);
      assert.equal(reg.builtinLazy, true, 'auto mode with Pro available should defer Tier 0 decoding lazily');

      // Import deterministic 256x256 capture into winhelper and export a 64x64 ROI via Windows Shared Memory (MMF)
      const capPng = fs.readFileSync(mapFile);
      const cap = await winHelper.call('import_capture', { data: capPng.toString('base64') });
      assert.ok(cap && cap.captureId > 0, 'import_capture should succeed');
      const shm = await winHelper.call('export_capture_shm', {
        captureId: cap.captureId,
        region: '16,16,64,64',
        slot: 'unit_test',
      });
      assert.equal(shm.ok, true);
      assert.ok(shm.shmName && shm.shmName.startsWith('Local\\MeoShm_'));
      assert.equal(shm.width, 64);
      assert.equal(shm.height, 64);

      // Verify Vision Pro reads directly from SHM without Base64 AND matches exact position (48, 48)
      const proRes = await visionBackend.callPro('hsv_blob_analyze', {
        sourceShm: shm.shmName,
        hsvSpace: 'opencv',
        hMin: 0, hMax: 180, sMin: 0, sMax: 255, vMin: 0, vMax: 255,
        minArea: 1,
        computeHeading: false,
      });
      assert.equal(proRes.backend, 'pro');
      assert.equal(proRes.matchedPixels, 64 * 64);

      const mRes = await visionBackend.matchTemplate({
        sourceKey: 'unit_shm_map',
        templateCaptureId: cap.captureId,
        templateRegion: '16,16,64,64',
        scales: '0.6,0.7,0.8,0.9,1.0',
        threshold: 0.3,
        feature: 'color',
      }, { backend: 'auto' });
      assert.equal(mRes.found, true);
      assert.equal(mRes.backend, 'pro');
      assert.equal(mRes.scale, 1.0, 'multi-scale match must not cap out on earlier low-score scales');
      assert.ok(mRes.margin > 0.1, `expected positive per-scale margin, got ${mRes.margin}`);
      assert.ok(Math.abs(mRes.centerX - 48) <= 1.5, `expected centerX ~48, got ${mRes.centerX}`);
      assert.ok(Math.abs(mRes.centerY - 48) <= 1.5, `expected centerY ~48, got ${mRes.centerY}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('Live-Test Fix: RouteFollower velocity-fused heading navigates 90° corner cleanly even when visual arrow flips 180°', async () => {
  let simX = 0, simY = 0, simHeading = 90; // starts facing East
  let wDown = false;
  const mockSdk = {
    async key(k, act) {
      if (k === 'w' && act === 'down') wDown = true;
      if (k === 'w' && act === 'up') wDown = false;
    },
    async moveRelative(dx) {
      simHeading = ((simHeading + dx / 4.0) % 360 + 360) % 360;
    },
    async sleep() {},
    async runLoop(hz, fn, opts) {
      for (let tick = 1; tick <= 120; tick++) {
        if (wDown) {
          const rad = (simHeading * Math.PI) / 180;
          simX += Math.sin(rad) * 14;
          simY -= Math.cos(rad) * 14;
        }
        let stopped = false;
        const ret = await fn({ tick, elapsedSec: tick / hz, stop: () => { stopped = true; } });
        if (stopped || ret === false) return { ticks: tick, elapsedSec: tick / hz };
      }
      return { ticks: 120, elapsedSec: 120 / hz };
    },
  };

  // Route: East to (120, 0), then turn 90° South to (120, 120)
  const res = await followRoute(mockSdk, [[0, 0], [120, 0], [120, 120]], {
    hz: 10,
    lookaheadPx: 40,
    arriveRadiusPx: 20,
    pxPerDeg: 4.0,
    headingSource: 'velocity',
    minVelDistPx: 8,
    turnOnlyAngleDeg: 105,
    // Deliberately feed 180°-flipped visual heading to prove total immunity!
    getPose: async () => ({ found: true, x: simX, y: simY, heading: (simHeading + 180) % 360 }),
  });

  assert.equal(res.ok, true, `expected arrival despite 180° flipped arrow, got ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'arrived');
  assert.ok(Math.hypot(simX - 120, simY - 120) <= 22);
});

test('3D Flight Evasion & Safe periodicKeys: cycles 1/2/3 without ever interrupting Space climb recovery', async () => {
  let simX = 0, simY = 0, simH = 0;
  let wDown = false;
  let cliffBlocking = true; // remains blocked until 3D flight climb clears it!
  let pitchMoves = 0;
  let climbPresses = 0;
  let inClimb = false;
  let interruptedClimb = false;
  const firedPeriodic = [];

  const mockSdk = {
    async key(k, act) {
      if (k === 'w' && act === 'down') wDown = true;
      if (k === 'w' && act === 'up') wDown = false;
      if (k === 'space' && act === 'press') {
        inClimb = true;
        climbPresses += 1;
        await new Promise((r) => setTimeout(r, 15));
        cliffBlocking = false; // climbed over the cliff!
        inClimb = false;
      }
      if (['1', '2', '3'].includes(k) && act === 'press') {
        if (inClimb) interruptedClimb = true;
        firedPeriodic.push(k);
      }
    },
    async moveRelative(dx, dy) {
      if (dy !== 0) pitchMoves += 1;
      if (dx !== 0) simH = ((simH + dx / 4.0) % 360 + 360) % 360;
    },
    async sleep(sec) { await new Promise((r) => setTimeout(r, Math.min(20, sec * 20))); },
    async runLoop(hz, fn) {
      for (let tick = 1; tick <= 120; tick++) {
        await new Promise((r) => setTimeout(r, 25));
        if (wDown && !cliffBlocking) {
          const rad = (simH * Math.PI) / 180;
          simX += Math.sin(rad) * 10;
          simY -= Math.cos(rad) * 10;
        }
        let stopped = false;
        const ret = await fn({ tick, elapsedSec: tick / hz, stop: () => { stopped = true; } });
        if (stopped || ret === false) return { ticks: tick, elapsedSec: tick / hz };
      }
      return { ticks: 120, elapsedSec: 120 / hz };
    },
  };

  const res = await followRoute(mockSdk, [[0, 0], [0, -420]], {
    hz: 10,
    lookaheadPx: 40,
    arriveRadiusPx: 20,
    pxPerDeg: 4.0,
    headingSource: 'visual',
    flightMode: true,
    climbKey: 'space',
    climbHoldMs: 500,
    pitchUpDy: -90,
    stuckWindowSec: 0.8,
    stuckMinDistPx: 5,
    periodicKeys: { keys: ['1', '2', '3'], intervalSec: 0.5, pauseDuringRecovery: true },
    getPose: async () => ({ found: true, x: simX, y: simY, heading: simH }),
  });

  assert.equal(res.ok, true, `expected arrival after 3D climb recovery, got ${JSON.stringify(res)}`);
  assert.equal(res.reason, 'arrived');
  assert.ok(climbPresses >= 1, 'should trigger Space climb evasion');
  assert.ok(pitchMoves >= 2, 'flightMode should pitch up during climb and level back after');
  assert.equal(interruptedClimb, false, 'periodicKeys must NEVER interrupt Space climb');
  assert.ok(firedPeriodic.length >= 3, `expected at least 3 periodic switches, got ${firedPeriodic.length}`);
  assert.deepEqual(firedPeriodic.slice(0, 3), ['1', '2', '3']);
});

test('Engine Polish: detect_game_viewport, OCR preprocess, findEmptyRegion, and 3D flight cruise pitch leveling', async () => {
  if (process.platform === 'win32') {
    // 1. Build a 320x240 PNG with a 36px uniform blue-purple embedded titlebar on top + textured game scene below
    const zlib = require('node:zlib');
    const tmpDir = makeTempDir('meo-vp-test-');
    try {
      const w = 320, h = 240, barH = 36;
      const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
      const crcTable = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
      }
      const crc32 = (buf) => {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
        return (c ^ 0xffffffff) >>> 0;
      };
      const chunk = (type, data) => {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
        const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
        return Buffer.concat([len, body, crc]);
      };
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
      const raw = Buffer.alloc((w * 3 + 1) * h);
      for (let y = 0; y < h; y++) {
        const row = y * (w * 3 + 1);
        raw[row] = 0;
        for (let x = 0; x < w; x++) {
          const p = row + 1 + x * 3;
          if (y < barH) {
            raw[p] = 100; raw[p + 1] = 104; raw[p + 2] = 238; // solid PWA titlebar
          } else {
            raw[p] = ((x * 17 + y * 5) ^ 0x55) & 255;
            raw[p + 1] = ((x * 3 + y * 13) ^ 0xaa) & 255;
            raw[p + 2] = ((x * 11 ^ y * 7)) & 255;
          }
        }
      }
      const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
      const imp = await winHelper.call('import_capture', { data: png.toString('base64') });
      const vp = await winHelper.call('detect_game_viewport', { captureId: imp.captureId });
      assert.equal(vp.ok, true);
      assert.equal(vp.isEmbeddedTitlebar, true);
      assert.equal(vp.topOffset, barH);
      assert.equal(vp.gameH, h - barH);

      // 2. Verify save_ocr_crop preprocess='invert_contrast' produces valid PNG
      const crop = await winHelper.call('save_ocr_crop', {
        captureId: imp.captureId,
        region: '40,60,120,40',
        scale: 2,
        preprocess: 'invert_contrast',
      });
      assert.equal(crop.ok, true);
      assert.ok(fs.existsSync(crop.path));
      try { fs.unlinkSync(crop.path); } catch {}
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 3. Verify findEmptyRegion avoids icon-heavy center and respects drag travel
  const mockEmptySdk = {
    async capture() { return { width: 1000, height: 800 }; },
    async hsvBlobAnalyze({ region }) {
      const [rx, ry] = region.split(',').map(Number);
      // Simulate dense bubble icons around center (x ~ 420..560, y ~ 320..480)
      const nearCenter = rx >= 380 && rx <= 560 && ry >= 280 && ry <= 480;
      return { matchedPixels: nearCenter ? 500 : 0 };
    },
  };
  const empty = await findEmptyRegion(mockEmptySdk, { dragDx: -300, dragDy: 120, boxSize: 80 });
  assert.equal(empty.ok, true);
  assert.equal(empty.best.iconPx, 0, 'must choose 0-icon-pixel empty terrain');
  assert.ok(empty.best.actualLen >= 250, 'must preserve requested drag travel distance');

  // 4. Verify 3D flight cruise pitch leveling + periodic descend after climbs
  let simY = 0;
  let wDown = false;
  let blocked = true;
  let netPitch = 0;
  let ctrlCount = 0;
  const mockFlightSdk = {
    async key(k, act) {
      if (k === 'w' && act === 'down') wDown = true;
      if (k === 'w' && act === 'up') wDown = false;
      if (k === 'space' && act === 'press') blocked = false;
      if (k === 'ctrl' && act === 'press') ctrlCount += 1;
    },
    async moveRelative(dx, dy) { netPitch += dy; },
    async sleep(sec) { await new Promise((r) => setTimeout(r, Math.min(15, sec * 15))); },
    async runLoop(hz, fn) {
      for (let tick = 1; tick <= 120; tick++) {
        await new Promise((r) => setTimeout(r, 20));
        if (wDown && !blocked) simY -= 6;
        let stopped = false;
        const ret = await fn({ tick, elapsedSec: tick / hz, stop: () => { stopped = true; } });
        if (stopped || ret === false) return { ticks: tick, elapsedSec: tick / hz };
      }
      return { ticks: 120, elapsedSec: 120 / hz };
    },
  };
  const fRes = await followRoute(mockFlightSdk, [[0, 0], [0, -320]], {
    hz: 10,
    lookaheadPx: 40,
    arriveRadiusPx: 20,
    headingSource: 'visual',
    flightMode: true,
    pitchUpDy: -90,
    stuckWindowSec: 0.8,
    cruiseLevelIntervalSec: 0.3,
    periodicDescendAfterClimbs: 1,
    descendKey: 'ctrl',
    getPose: async () => ({ found: true, x: 0, y: simY, heading: 0 }),
  });
  assert.equal(fRes.ok, true);
  assert.ok(Math.abs(netPitch) <= 5, `expected residual pitch leveled back near 0, got ${netPitch}`);
  assert.ok(ctrlCount >= 1, `expected periodic Ctrl altitude guard after climb, got ${ctrlCount}`);
});
