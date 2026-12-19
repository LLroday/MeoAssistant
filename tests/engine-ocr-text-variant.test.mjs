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
