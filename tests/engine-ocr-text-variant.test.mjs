import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const OCR_MODULE = require.resolve('../src/engine/ocr.js');

function loadOcrWithVariant(variant) {
  delete require.cache[OCR_MODULE];
  if (variant === undefined) delete process.env.MEO_OCR_TEXT_VARIANT;
  else process.env.MEO_OCR_TEXT_VARIANT = variant;
  try {
    const mod = require(OCR_MODULE);
    mod.normalizeText('warm-up'); // the converter is resolved lazily on first use
    return mod;
  } finally {
    delete process.env.MEO_OCR_TEXT_VARIANT;
  }
}

test('OCR text is left untouched when MEO_OCR_TEXT_VARIANT is unset', () => {
  const { normalizeText } = loadOcrWithVariant(undefined);
  assert.equal(normalizeText('家園 中樞'), '家園中樞');
  assert.equal(normalizeText('開始旅程'), '開始旅程');
});

test('MEO_OCR_TEXT_VARIANT=zh-Hans converts Traditional OCR text to Simplified', () => {
  const { normalizeText } = loadOcrWithVariant('zh-Hans');
  assert.equal(normalizeText('家園 中樞'), '家园中枢');
  assert.equal(normalizeText('祖靈戰歌'), '祖灵战歌');
  assert.equal(normalizeText('啟動遊戲'), '启动游戏');
  assert.equal(normalizeText('日常委託 AppVer 1.0.2'), '日常委托 AppVer 1.0.2');
  // Simplified input and non-CJK text pass through unchanged.
  assert.equal(normalizeText('开始旅程'), '开始旅程');
  assert.equal(normalizeText('UID:1234567890123'), 'UID:1234567890123');
});

test('MEO_OCR_DEFAULT_PROFILE replaces the implicit auto OCR profile', () => {
  const { normalizeOcrProfile } = loadOcrWithVariant(undefined);
  try {
    assert.equal(normalizeOcrProfile(''), 'auto');
    process.env.MEO_OCR_DEFAULT_PROFILE = 'accurate';
    assert.equal(normalizeOcrProfile(''), 'accurate');
    assert.equal(normalizeOcrProfile('auto'), 'accurate');
    assert.equal(normalizeOcrProfile('fast'), 'fast');
    process.env.MEO_OCR_DEFAULT_PROFILE = 'bogus';
    assert.equal(normalizeOcrProfile('auto'), 'auto');
  } finally {
    delete process.env.MEO_OCR_DEFAULT_PROFILE;
  }
});

test('unknown MEO_OCR_TEXT_VARIANT values are ignored', () => {
  const { normalizeText } = loadOcrWithVariant('klingon');
  assert.equal(normalizeText('家園中樞'), '家園中樞');
});

function withEnv(name, value, fn) {
  const prev = process.env[name];
  process.env[name] = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env[name];
    else process.env[name] = prev;
  }
}

test('getTextVariantStatus reports unset, active and unrecognized variants', () => {
  const unset = loadOcrWithVariant(undefined);
  assert.deepEqual(unset.getTextVariantStatus(), { requested: '', variant: '', active: false, ok: true, error: '' });

  const active = loadOcrWithVariant('zh-Hans');
  const st = withEnv('MEO_OCR_TEXT_VARIANT', 'zh-Hans', () => active.getTextVariantStatus());
  assert.equal(st.active, true);
  assert.equal(st.variant, 'zh-Hans');
  assert.equal(st.ok, true);

  const bogus = loadOcrWithVariant('klingon');
  const bad = withEnv('MEO_OCR_TEXT_VARIANT', 'klingon', () => bogus.getTextVariantStatus());
  assert.equal(bad.active, false);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /无法识别的 MEO_OCR_TEXT_VARIANT="klingon"/);
});

test('a failing opencc-js load is reported instead of only written to stderr', () => {
  const openccPath = require.resolve('opencc-js');
  const realEntry = require.cache[openccPath];
  require.cache[openccPath] = {
    id: openccPath,
    filename: openccPath,
    loaded: true,
    exports: { Converter() { throw new Error('simulated opencc failure'); } },
  };
  const origWrite = process.stderr.write;
  process.stderr.write = () => true; // keep the expected warning out of the test output
  try {
    const mod = loadOcrWithVariant('zh-Hans');
    const st = withEnv('MEO_OCR_TEXT_VARIANT', 'zh-Hans', () => mod.getTextVariantStatus());
    assert.equal(st.requested, 'zh-Hans');
    assert.equal(st.active, false);
    assert.equal(st.ok, false);
    assert.match(st.error, /opencc-js 加载失败：simulated opencc failure/);
    // Text is left unconverted rather than throwing.
    assert.equal(mod.normalizeText('家園'), '家園');
  } finally {
    process.stderr.write = origWrite;
    if (realEntry) require.cache[openccPath] = realEntry;
    else delete require.cache[openccPath];
    delete require.cache[OCR_MODULE];
  }
});

test('healthInfo lists an inactive text variant as an ocr_text_variant degradation', async () => {
  delete require.cache[OCR_MODULE];
  const { createRunner } = require('../src/backend/runner.js');
  const fakeStorage = { DATA_DIR: process.cwd(), FLOWS_DIR: process.cwd(), loadFlow: async () => null, listFlows: async () => [] };
  const fakeWinhelper = { call: async (m) => (m === 'ping' ? { ok: true } : { ok: false }), shutdown: () => {} };
  const runner = createRunner({
    storage: fakeStorage,
    winhelper: fakeWinhelper,
    configStore: { getSettings: () => ({ vision_backend: 'builtin', ocr_backend: 'winrt' }) },
  });
  try {
    const ok = await runner.healthInfo();
    assert.equal(ok.readiness.degradations.some((d) => d.area === 'ocr_text_variant'), false);
    assert.equal(ok.readiness.ocr_text_variant?.ok, true);

    // healthInfo reads the variable after awaiting the OCR probes, so keep it set until it resolves.
    process.env.MEO_OCR_TEXT_VARIANT = 'klingon';
    let h;
    try { h = await runner.healthInfo(); } finally { delete process.env.MEO_OCR_TEXT_VARIANT; }
    const deg = h.readiness.degradations.find((d) => d.area === 'ocr_text_variant');
    assert.ok(deg, 'inactive text variant must surface as a degradation');
    assert.equal(deg.severity, 'warn');
    assert.equal(h.readiness.status, 'degraded');
    assert.equal(h.readiness.ocr_text_variant.ok, false);
  } finally {
    await runner.shutdown?.();
  }
});
