import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  extractNumber,
  matchFuzzyNumber,
  defaultPadForRegion,
  normalizeDigitConfusions,
} = require('../src/engine/ocr.js');
const { buildSlotRegions, countSlots } = require('../src/engine/slot-bar.js');
const { evalVerify } = require('../src/engine/handlers/common.js');
const visionHandlers = require('../src/engine/handlers/vision.js');
const { createMeoSdk } = require('../src/engine/sandbox.js');
const { createRunner } = require('../src/backend/runner.js');
const { searchSdk, getSdkDoc } = require('../src/shared/sdk-registry.js');
const { validate } = require('../src/shared/validation.js');

test('GAP-90: ocr.js extended digit confusions, fuzzy matching, defaultPadForRegion, and expected/maxDelta bounds', () => {
  assert.equal(defaultPadForRegion('1104,95,77,20'), 16);
  assert.equal(defaultPadForRegion('0,0,400,200'), 0);

  // Extended confusion fixes on numeric-only tokens
  assert.equal(normalizeDigitConfusions('7SB', { extended: true }), '758');
  assert.equal(normalizeDigitConfusions('T$g', { extended: true }), '758');
  assert.equal(normalizeDigitConfusions('Q!Z', { extended: true }), '012');

  const extRes = extractNumber([{ text: '75&' }], { pattern: '[\\d,]+' });
  assert.equal(extRes.found, true);
  assert.equal(extRes.value, 758);

  // matchFuzzyNumber: substring (prefix/suffix) and 1-digit Hamming distance
  assert.equal(matchFuzzyNumber(83, 838), true);
  assert.equal(matchFuzzyNumber(58, 758), true);
  assert.equal(matchFuzzyNumber(158, 758), true);
  assert.equal(matchFuzzyNumber(750, 758), true);
  assert.equal(matchFuzzyNumber(999, 758), false);
  assert.equal(matchFuzzyNumber(8, 838), false); // single digit must not match arbitrary 3-digit

  // expected + maxDelta rejects 838->83 truncation while preserving allCandidates
  const trunc = extractNumber([{ text: '83' }], { expected: 840, maxDelta: 12 });
  assert.equal(trunc.found, false);
  assert.deepEqual(trunc.allCandidates, [83]);

  const good = extractNumber([{ text: '838' }], { expected: 840, maxDelta: 12 });
  assert.equal(good.found, true);
  assert.equal(good.value, 838);
});

test('GAP-90: evalVerify number_decreased rejects implausible truncation when maxDelta is set', async () => {
  const makeCtx = (ocrText) => ({
    capture: async () => ({ captureId: 10, width: 1812, height: 1017 }),
    ocr: async () => [{ text: ocrText }],
    getCoordScale: () => null,
    host: {},
  });

  // 838 -> truncated to 83 (delta = -755, exceeds maxDelta = 6) => MUST NOT report ok!
  const bad = await evalVerify(
    makeCtx('83'),
    { verify: 'number_decreased', verifyRegion: '1104,95,77,20', verifyValue: '838', threshold: 1, maxDelta: 6 },
    null,
    { number: 838 },
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.implausible, true);

  // 838 -> 836 (delta = -2, within [1, 6]) => ok!
  const good = await evalVerify(
    makeCtx('836'),
    { verify: 'number_decreased', verifyRegion: '1104,95,77,20', verifyValue: '838', threshold: 1, maxDelta: 6 },
    null,
    { number: 838 },
  );
  assert.equal(good.ok, true);
  assert.equal(good.value, 836);
});

test('GAP-90: meo.vision.readNumber supports auto-pad, fallbackRegions, expected/maxDelta, and fuzzyExpected', async () => {
  const calls = [];
  const fakeCtx = {
    checkStop: () => {},
    gate: async () => {},
    capture: async () => ({ captureId: 1, width: 1812, height: 1017 }),
    ocr: async (_cap, region, scale, pad, _lang, ppOpts) => {
      calls.push({ region, scale, pad, pp: ppOpts?.preprocess || 'none' });
      if (region === '1098,86,98,42') return [{ text: '83' }];
      if (region === '1104,95,77,20') return [{ text: '838' }];
      return [{ text: '158' }];
    },
    emit: () => {},
    log: () => {},
    vars: {},
    options: {},
    params: {},
    host: {},
  };
  const { sdk } = createMeoSdk(fakeCtx, { id: 'n_test', title: 'test' }, () => {});

  // 1) Primary ROI returns truncated '83' -> rejected by expected+maxDelta -> fallbackRegions reads '838' cleanly on same capture!
  const v1 = await sdk.vision.readNumber('1098,86,98,42', {
    scale: 3,
    expected: 840,
    maxDelta: 10,
    fallbackRegions: ['1104,95,77,20'],
  });
  assert.equal(v1, 838);
  assert.ok(calls.some((c) => c.region === '1104,95,77,20' && c.pad === 16), 'tight region should auto-pad 16px');

  // 2) All regions misread 758 as 158 -> fuzzyExpected: true recovers 758 cleanly!
  const v2 = await sdk.vision.readNumber('1200,95,77,20', {
    scale: 3,
    expected: 758,
    maxDelta: 10,
    fuzzyExpected: true,
  });
  assert.equal(v2, 758);
});

test('GAP-91: meo.vision.countSlots divides region, counts contiguous/total in 1 scan batch, retries transient 0, and fails loud on bad config', async () => {
  const regs = buildSlotRegions('738,636,405,32', 10, { insetRatio: 0.2, crossInsetRatio: 0.05 });
  assert.equal(regs.length, 10);

  let scanCalls = 0;
  let sleepCalls = 0;
  const fakeSdk = {
    scan: async (checks) => {
      scanCalls += 1;
      assert.equal(checks.length, 10);
      // First scan simulates transition frame (0 active); second scan has slots 0,1,2 active + stray spark on slot 6!
      const results = {};
      for (let i = 0; i < 10; i += 1) {
        const active = scanCalls >= 2 && (i < 3 || i === 6);
        results[`s${i}`] = { found: active, ratio: active ? 0.54 : 0.01 };
      }
      return { ok: true, results };
    },
    sleep: async () => { sleepCalls += 1; },
  };

  const res = await countSlots(fakeSdk, {
    region: '738,636,405,32',
    count: 10,
    color: '#ffbe0a',
    tolerance: 42,
    minRatio: 0.18,
    mode: 'contiguous',
    retries: 2,
  });
  assert.equal(scanCalls, 2, 'should retry once after transient 0-slot frame');
  assert.equal(sleepCalls, 1);
  assert.equal(res.count, 3, 'contiguous mode must ignore stray particle at slot 6');
  assert.equal(res.contiguousActive, 3);
  assert.equal(res.totalActive, 4);
  assert.deepEqual(res.activeIndices, [0, 1, 2, 6]);

  // Fail-Loud on missing color/hsv
  await assert.rejects(
    () => countSlots(fakeSdk, { region: '738,636,405,32', count: 10 }),
    /color.*hsv/i,
  );
});

test('GAP-93: vision.detect_state tracks consecutiveCount per node and resets on state change or unknown', async () => {
  let currentLabel = 'popup_promo';
  const ctx = {
    dryRun: false,
    checkStop: () => {},
    capture: async () => ({ captureId: Math.floor(Math.random() * 100000), width: 1280, height: 720 }),
    ocr: async () => (currentLabel ? [{ text: currentLabel, x: 640, y: 360, left: 600, top: 340, width: 80, height: 40 }] : []),
    ocrCache: new Map(),
    getCoordScale: () => null,
    log: () => {},
    sleep: async () => {},
    host: {},
  };
  const node = { id: 'n_detect_1', title: 'state_router' };
  const params = {
    timeout: 0,
    rules: [
      { name: 'promo', match: 'all', checks: [{ type: 'text', query: 'popup_promo' }] },
      { name: 'home', match: 'all', checks: [{ type: 'text', query: 'home_screen' }] },
    ],
  };

  const r1 = await visionHandlers['vision.detect_state'](ctx, node, params);
  assert.equal(r1.outputs.state, 'promo');
  assert.equal(r1.outputs.consecutiveCount, 1);

  const r2 = await visionHandlers['vision.detect_state'](ctx, node, params);
  assert.equal(r2.outputs.state, 'promo');
  assert.equal(r2.outputs.consecutiveCount, 2);

  currentLabel = 'home_screen';
  const r3 = await visionHandlers['vision.detect_state'](ctx, node, params);
  assert.equal(r3.outputs.state, 'home');
  assert.equal(r3.outputs.consecutiveCount, 1);

  currentLabel = '';
  const r4 = await visionHandlers['vision.detect_state'](ctx, node, params);
  assert.equal(r4.port, 'unknown');
  assert.equal(r4.outputs.consecutiveCount, 0);
});

test('GAP-90/91 No Dark Features: sdk-registry discovery & validation.js pitfall lints', () => {
  const docSlots = getSdkDoc('vision.countSlots');
  assert.equal(docSlots.ok, true);
  assert.match(docSlots.item.signature, /countSlots/);

  const searchRes = searchSdk('maxDelta');
  assert.ok(searchRes.items.some((x) => x.name === 'meo.vision.readNumber'));

  // Static validator accepts meo.vision.countSlots when properly configured, and flags missing color/hsv
  const badFlow = {
    id: 'f_test',
    name: 'test',
    mode: 'script',
    script: 'const b = await meo.vision.countSlots({ region: "0,0,100,20", count: 5 });\nconst n = await meo.vision.readNumber("0,0,50,20", { fuzzyExpected: true });',
    nodes: [],
    edges: [],
  };
  const vBad = validate(badFlow);
  assert.ok(vBad.errors.some((e) => /countSlots/.test(e)), 'must error when countSlots misses color/hsv');
  assert.ok(vBad.warnings.some((w) => /fuzzyExpected/.test(w)), 'must warn when fuzzyExpected lacks expected');

  // Blueprint vision.read_number with maxDelta but no expected warns
  const bpWarn = validate({
    id: 'f_bp',
    name: 'bp',
    nodes: [
      { id: 'n1', type: 'control.start', values: {} },
      { id: 'n2', type: 'vision.read_number', values: { region: '0,0,60,20', maxDelta: 10 } },
    ],
    edges: [{ id: 'e1', source: 'n1', sourceHandle: 'out', target: 'n2', targetHandle: 'in' }],
  });
  assert.ok(bpWarn.warnings.some((w) => /maxDelta/.test(w)), 'must warn when vision.read_number sets maxDelta without expected');
});

test('GAP-92: runner maintains dedicated logRing and keyLogRing immune to high-frequency node_enter/edge flooding', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-gap92-'));
  const flow = {
    id: 'flow_log_ring_test',
    name: 'GAP-92 Log Ring Test',
    mode: 'script',
    script: `
      meo.log('early milestone success', 'success');
      meo.log('early warning signal', 'warn');
      for (let i = 0; i < 360; i += 1) {
        meo.setVar('tick', i);
      }
      meo.log('final milestone', 'info');
    `,
    nodes: [],
    edges: [],
    variables: [{ name: 'tick', type: 'number', initial: 0 }],
    options: [],
    params: [],
  };
  const fakeStorage = {
    DATA_DIR: tmpDir,
    FLOWS_DIR: tmpDir,
    loadFlow: async (id) => (id === flow.id ? flow : null),
    validateFlow: async () => ({ ok: true, errors: [], warnings: [] }),
    listFlows: async () => [flow],
  };
  const fakeWinhelper = { call: async () => ({ ok: true }), shutdown: () => {} };
  const fakeConfig = { getSettings: () => ({ step_delay_ms: 0 }) };
  const runner = createRunner({
    storage: fakeStorage,
    winhelper: fakeWinhelper,
    configStore: fakeConfig,
  });
  try {
    const startRes = await runner.start(flow.id, { dryRun: true });
    await runner.waitRun(startRes.run_id);
    const snap = runner.getRun(startRes.run_id);
    assert.ok(Array.isArray(snap.recent_logs) && snap.recent_logs.length >= 3, 'recent_logs must preserve logs even after >300 flooding events');
    assert.ok(snap.recent_logs.some((l) => l.message.includes('early milestone success')));
    assert.ok(Array.isArray(snap.key_logs) && snap.key_logs.length >= 2, 'key_logs must retain warn/success entries');
    assert.ok(snap.key_logs.some((l) => l.level === 'warn' && l.message.includes('early warning signal')));
  } finally {
    await runner.shutdown?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
