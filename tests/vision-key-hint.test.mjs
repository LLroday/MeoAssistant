import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeKeyToken, readKeyHint } = require('../src/engine/vision-key-hint');
const { searchSdk, VALID_MEO_SUB_PROPS } = require('../src/shared/sdk-registry');
const { startBackendServer } = require('../src/backend/server');

test('GAP-102 normalizeKeyToken: accepts standard keys/aliases and rejects CJK noise', () => {
  assert.equal(normalizeKeyToken('T'), 't');
  assert.equal(normalizeKeyToken('[V]'), 'v');
  assert.equal(normalizeKeyToken('F5'), 'f5');
  assert.equal(normalizeKeyToken('Space'), 'space');
  assert.equal(normalizeKeyToken('Ctrt'), 'ctrl');
  assert.equal(normalizeKeyToken('Escape'), 'esc');
  assert.equal(normalizeKeyToken('总'), '');
  assert.equal(normalizeKeyToken('骑乘'), '');
  assert.equal(normalizeKeyToken('LMB'), '');
  assert.equal(normalizeKeyToken('LMB', { allowMouse: true }), 'mouse_left');
});

test('GAP-102 readKeyHint: extracts inline and neighbor key hints in one OCR pass', async () => {
  let ocrCalls = 0;
  const sdkInline = {
    ocr: async () => {
      ocrCalls += 1;
      return [{ text: 'Interact [F]', x: 1200, y: 540, width: 120, height: 18, score: 0.96 }];
    },
  };
  const r1 = await readKeyHint(sdkInline, /Interact/, { region: '1000,480,400,200' });
  assert.equal(r1.found, true);
  assert.equal(r1.key, 'f');
  assert.equal(r1.source, 'inline');
  assert.equal(ocrCalls, 1);

  let nbCalls = 0;
  const sdkNeighbor = {
    ocr: async () => {
      nbCalls += 1;
      return [
        { text: 'Action', x: 1780, y: 726, left: 1750, top: 718, width: 60, height: 16, score: 0.98 },
        { text: 'G', x: 1848, y: 726, left: 1842, top: 720, width: 14, height: 14, score: 0.99 },
      ];
    },
  };
  const r2 = await readKeyHint(sdkNeighbor, 'Action', { region: '1500,600,400,260', side: 'right' });
  assert.equal(r2.found, true);
  assert.equal(r2.key, 'g');
  assert.equal(r2.source, 'neighbor');
  assert.equal(nbCalls, 1);
});

test('GAP-102 readKeyHint: tight-crop fallback recovers dropped single-char keycap on same frame', async () => {
  const calls = [];
  const sdk = {
    ocr: async (region, opts) => {
      calls.push({ region, opts });
      if (calls.length === 1) {
        // Wide pass detects label + other rows, but drops bright rounded badge [T]
        return [
          { text: 'Mount', x: 1802, y: 652, left: 1785, top: 644, width: 34, height: 16, score: 0.98 },
          { text: 'Open Wheel Hold', x: 1745, y: 689, left: 1674, top: 684, width: 143, height: 12, score: 0.97 },
          { text: 'Skill', x: 1785, y: 727, left: 1753, top: 721, width: 65, height: 13, score: 0.99 },
          { text: 'G', x: 1850, y: 727, left: 1844, top: 721, width: 12, height: 12, score: 0.99 },
        ];
      }
      // Tight crop immediately right of label on cached capture (fresh: false) recovers 'T'
      assert.equal(opts.fresh, false);
      assert.equal(opts.scale, 3);
      return [{ text: 'T', x: 1849, y: 652, left: 1842, top: 645, width: 14, height: 14, score: 0.97 }];
    },
  };
  const res = await readKeyHint(sdk, [/^Mount$/, /Open Wheel/], {
    region: '1560,600,340,260',
    side: 'right',
    fallbackKey: 'v',
  });
  assert.equal(res.found, true);
  assert.equal(res.key, 't');
  assert.equal(res.source, 'tight_crop');
  assert.equal(calls.length, 2);
});

test('GAP-102 readKeyHint: fallbackKey, dryRun, Fail-Loud validation & No Dark Features', async () => {
  const emptySdk = { ocr: async () => [] };
  const fb = await readKeyHint(emptySdk, /Missing/, { fallbackKey: 'v' });
  assert.equal(fb.found, false);
  assert.equal(fb.key, 'v');
  assert.equal(fb.source, 'fallback');

  const dry = await readKeyHint(emptySdk, /Mount/, { dryRun: true, fallbackKey: 'v' });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.key, 'v');

  await assert.rejects(() => readKeyHint(emptySdk, ''), /labelPattern/);
  await assert.rejects(() => readKeyHint(emptySdk, 'Mount', { side: 'diagonal' }), /无效的 side/);

  assert.equal(VALID_MEO_SUB_PROPS.vision.has('readKeyHint'), true);
  const hits = searchSdk('readKeyHint');
  const list = Array.isArray(hits) ? hits : (hits?.items || []);
  assert.ok(list.some((h) => h.name === 'meo.vision.readKeyHint'));

  // Cross-realm VM RegExp & Array literal support (node:vm scripts)
  const vm = require('node:vm');
  const vmPatterns = vm.runInNewContext('[/^Mount$/, /Open Wheel/]');
  const vmDry = await readKeyHint(emptySdk, vmPatterns, { dryRun: true, fallbackKey: 't' });
  assert.equal(vmDry.dryRun, true);
  assert.equal(vmDry.key, 't');
});

test('Route Studio regression: object worldSize normalizes to number and /media/user-data serves map preview under authToken', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-map-preview-'));
  const mapsDir = path.join(tmpData, 'user-data', 'demo_sweep', 'maps');
  const routesDir = path.join(tmpData, 'user-data', 'demo_sweep', 'routes');
  fs.mkdirSync(mapsDir, { recursive: true });
  fs.mkdirSync(routesDir, { recursive: true });
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(mapsDir, 'zonea_z7_d8.png'), pngBuf);
  fs.writeFileSync(path.join(routesDir, 'flat_zonea_full.meoroute.json'), JSON.stringify({
    format: 'meoroute',
    version: 1,
    name: 'ZoneA Flat Route',
    region: 'zonea',
    worldSize: { width: 8192, height: 8192 },
    metersPerPixel: 0.25,
    strokes: [{ id: 's1', name: 'Anchor 1', points: [{ x: 100, y: 200 }, { x: 300, y: 400 }] }],
  }));

  const srv = await startBackendServer({ dataDir: tmpData, port: 0, host: '127.0.0.1', authToken: 'secret-tok-123' });
  try {
    const authHeaders = { 'X-Meo-Token': 'secret-tok-123' };
    const listRes = await fetch(`${srv.baseUrl}/api/routes`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(listRes.ok, true);
    assert.equal(listRes.routes.length, 1);
    assert.equal(listRes.routes[0].worldSize, 8192);
    assert.ok(listRes.routes[0].previewUrl.startsWith('/media/user-data/'));

    const loadRes = await fetch(
      `${srv.baseUrl}/api/routes/load?path=${encodeURIComponent(listRes.routes[0].path)}`,
      { headers: authHeaders },
    ).then((r) => r.json());
    assert.equal(loadRes.ok, true);
    assert.equal(loadRes.route.worldSize, 8192);
    assert.equal(loadRes.route.strokes[0].label, 'Anchor 1');

    // <img src={previewUrl}> sends NO auth header -> MUST still load 200 OK
    const imgResp = await fetch(`${srv.baseUrl}${loadRes.previewUrl}`);
    assert.equal(imgResp.status, 200);
    assert.equal(imgResp.headers.get('content-type'), 'image/png');

    // Non-image files under /media/user-data/ MUST be blocked with 403
    const jsonResp = await fetch(`${srv.baseUrl}/media/user-data/demo_sweep/routes/flat_zonea_full.meoroute.json`);
    assert.equal(jsonResp.status, 403);
  } finally {
    await srv.shutdown();
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
