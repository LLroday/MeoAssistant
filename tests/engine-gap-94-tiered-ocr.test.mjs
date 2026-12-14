import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  VALID_OCR_PROFILES,
  normalizeOcrProfile,
  ocrVlmFile,
  ocrFile,
  getOcrStatus,
  shutdown: ocrShutdown,
} = require('../src/engine/ocr.js');
const visionBackend = require('../src/engine/vision-backend.js');

after(() => {
  try { ocrShutdown(); } catch { /* ignore */ }
  try { visionBackend.shutdownPro(); } catch { /* ignore */ }
});
const { createConfigStore } = require('../src/backend/config.js');
const { createMeoSdk } = require('../src/engine/sandbox.js');
const visionHandlers = require('../src/engine/handlers/vision.js');
const { searchSdk, getSdkDoc } = require('../src/shared/sdk-registry.js');
const { validate } = require('../src/shared/validation.js');

test('GAP-94: config.js persists ocr_model_dir_accurate and ocr_vlm with API key masking & __KEEP__', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap94-cfg-'));
  try {
    const store = createConfigStore(tmpDir);
    const saved = store.saveConfig({
      settings: {
        ocr_model_dir_accurate: 'C:\\models\\v5',
        ocr_vlm: {
          enabled: true,
          base_url: 'http://127.0.0.1:11434/v1/',
          api_key: 'sk-secret-vlm-1234567890',
          model: 'qwen2.5vl:7b',
          timeout_ms: 45000,
          max_tokens: 512,
        },
      },
    });
    assert.equal(saved.settings.ocr_model_dir_accurate, 'C:\\models\\v5');
    assert.equal(saved.settings.ocr_vlm.enabled, true);
    assert.equal(saved.settings.ocr_vlm.base_url, 'http://127.0.0.1:11434/v1');
    assert.equal(saved.settings.ocr_vlm.has_key, true);
    assert.ok(!saved.settings.ocr_vlm.api_key.includes('secret-vlm'), 'publicConfig must mask ocr_vlm.api_key');

    // __KEEP__ preserves raw secret key in config.json
    store.saveConfig({
      settings: {
        ocr_vlm: {
          enabled: true,
          api_key: '__KEEP__',
          model: 'qwen2.5vl:3b',
        },
      },
    });
    const raw = store.loadConfig();
    assert.equal(raw.settings.ocr_vlm.api_key, 'sk-secret-vlm-1234567890');
    assert.equal(raw.settings.ocr_vlm.model, 'qwen2.5vl:3b');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GAP-94: ocrVlmFile calls OpenAI-compatible multimodal endpoint and fails loud when unconfigured', async () => {
  const tmpFile = path.join(os.tmpdir(), `meo_gap94_vlm_${Date.now()}.png`);
  fs.writeFileSync(tmpFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  try {
    // Fail-Loud when disabled
    const dis = await ocrVlmFile(tmpFile, { enabled: false, base_url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5vl:7b' });
    assert.equal(dis.ok, false);
    assert.equal(dis.requested_profile, 'vlm');
    assert.equal(dis.actual_profile, 'unavailable');

    // Successful multimodal request with mocked fetch
    let capturedUrl = '';
    let capturedAuth = '';
    let capturedBody = null;
    const mockFetch = async (url, init) => {
      capturedUrl = url;
      capturedAuth = init.headers.Authorization || '';
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '```text\n云·蓝色星原\n建筑管理\nNO.1 工作台\n```' } }],
        }),
      };
    };

    const res = await ocrFile(tmpFile, {
      profile: 'vlm',
      prompt: '提取全部界面中文标题',
      vlm: {
        enabled: true,
        base_url: 'http://127.0.0.1:11434/v1',
        api_key: 'local-token',
        model: 'qwen2.5vl:7b',
      },
      fetchFn: mockFetch,
      keepFile: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.backend, 'vlm');
    assert.equal(res.requested_profile, 'vlm');
    assert.equal(res.actual_profile, 'vlm');
    assert.equal(capturedUrl, 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(capturedAuth, 'Bearer local-token');
    assert.equal(capturedBody.model, 'qwen2.5vl:7b');
    assert.equal(capturedBody.messages[0].content[0].text, '提取全部界面中文标题');
    assert.ok(capturedBody.messages[0].content[1].image_url.url.startsWith('data:image/png;base64,'));
    assert.deepEqual(res.lines.map((l) => l.text), ['云·蓝色星原', '建筑管理', 'NO.1 工作台']);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
});

test('GAP-94: ocrFile enforces strictProfile Fail-Loud and invalid profile rejection', async () => {
  assert.deepEqual(VALID_OCR_PROFILES, ['auto', 'fast', 'accurate', 'vlm']);
  assert.throws(() => normalizeOcrProfile('v5', { strict: true }), /无效的 OCR 档位/);

  const tmpFile = path.join(os.tmpdir(), `meo_gap94_strict_${Date.now()}.png`);
  const missingDir = path.join(os.tmpdir(), `meo_nonexistent_v5_${Date.now()}`);
  fs.writeFileSync(tmpFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
  try {
    const badProf = await ocrFile(tmpFile, { profile: 'v5', keepFile: true });
    assert.equal(badProf.ok, false);
    assert.match(badProf.error, /无效的 OCR 档位/);

    const strictMiss = await ocrFile(tmpFile, {
      profile: 'accurate',
      accurateModelDir: missingDir,
      strictProfile: true,
      keepFile: true,
    });
    assert.equal(strictMiss.ok, false);
    assert.equal(strictMiss.requested_profile, 'accurate');
    assert.equal(strictMiss.actual_profile, 'unavailable');

    const st = await getOcrStatus({
      accurateModelDir: missingDir,
      vlm: { enabled: true, base_url: 'http://127.0.0.1:11434/v1', model: 'qwen2.5vl:7b' },
      force: true,
    });
    assert.ok(st.profiles && st.profiles.fast && st.profiles.accurate && st.profiles.vlm);
    assert.equal(st.profiles.accurate.ready, false);
    assert.equal(st.profiles.vlm.ready, true);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
  }
});

test('GAP-94: meo.withOcrProfile scopes profile safely & meo.vision.readText + blueprint nodes forward ocrProfile', async () => {
  const seen = [];
  const fakeCtx = {
    activeOcrProfile: '',
    dryRun: false,
    checkStop: () => {},
    gate: async () => {},
    capture: async () => ({ captureId: 42, width: 1280, height: 720 }),
    ocr: async (_cap, region, _scale, _pad, _lang, ppOpts) => {
      seen.push({ region, active: fakeCtx.activeOcrProfile, ppOpts });
      return [{ text: '建筑管理', x: 100, y: 50, left: 60, top: 30, width: 80, height: 40, score: 0.99 }];
    },
    log: () => {},
    sleep: async () => {},
    host: {},
  };

  const { sdk } = createMeoSdk(fakeCtx, { id: 'n_ocr_scope', title: 'test' }, () => {});

  // 1) withOcrProfile sets activeOcrProfile inside scope and restores after completion or error
  const out = await sdk.withOcrProfile('accurate', async () => {
    assert.equal(fakeCtx.activeOcrProfile, 'accurate');
    const r = await sdk.vision.readText('0,0,400,200', { prompt: '只输出标题' });
    return r;
  });
  assert.equal(fakeCtx.activeOcrProfile, '');
  assert.equal(out.ok, true);
  assert.equal(out.text, '建筑管理');
  assert.equal(out.profile, 'accurate');
  assert.equal(seen[0].active, 'accurate');
  assert.equal(seen[0].ppOpts?.prompt, '只输出标题');

  await assert.rejects(() => sdk.withOcrProfile('accurate', async () => {
    assert.equal(fakeCtx.activeOcrProfile, 'accurate');
    throw new Error('boom');
  }), /boom/);
  assert.equal(fakeCtx.activeOcrProfile, '', 'activeOcrProfile must restore after thrown error');

  await assert.rejects(() => sdk.withOcrProfile('v5', async () => {}), /无效的 OCR 档位/);

  // 2) Blueprint vision.find_text forwards ocrProfile="accurate"
  const bpRes = await visionHandlers['vision.find_text'](
    fakeCtx,
    { id: 'n_ft', title: 'find_text' },
    { query: '建筑管理', ocrProfile: 'accurate' },
    {},
  );
  assert.equal(bpRes.outputs.found, true);
  assert.equal(seen[seen.length - 1].ppOpts?.profile, 'accurate');
});

test('GAP-94 No Dark Features: sdk-registry discovery and validation.js profile/VLM-loop lints', () => {
  assert.equal(getSdkDoc('withOcrProfile').ok, true);
  assert.equal(getSdkDoc('vision.readText').ok, true);
  const s = searchSdk('ocrProfile');
  assert.ok(s.items.some((x) => x.name === 'meo.ocr'));

  const badScript = validate({
    id: 'f_ocr_lint',
    name: 'lint',
    mode: 'script',
    script: `
      await meo.withOcrProfile('v5', async () => {
        while (true) {
          meo.checkStop();
          await meo.vision.readText('', { profile: 'vlm' });
          await meo.sleep(1);
        }
      });
    `,
    nodes: [],
    edges: [],
  });
  assert.ok(badScript.errors.some((e) => /withOcrProfile/.test(e)), 'must error on invalid profile "v5"');
  assert.ok(badScript.warnings.some((w) => /vlm/i.test(w)), 'must warn when using vlm inside a loop');

  const bpVlmLoop = validate({
    id: 'f_bp_vlm',
    name: 'bp_vlm',
    nodes: [
      { id: 'n1', type: 'control.start', values: {} },
      { id: 'n2', type: 'vision.wait_text', values: { query: '开始', ocrProfile: 'vlm' } },
    ],
    edges: [{ id: 'e1', source: 'n1', sourceHandle: 'out', target: 'n2', targetHandle: 'in' }],
  });
  assert.ok(bpVlmLoop.warnings.some((w) => /vlm/i.test(w)), 'must warn when vision.wait_text uses ocrProfile="vlm"');
});
