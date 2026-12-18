import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runOnDemand } = require('../src/engine/realtime-standby');
const { readKeyHint } = require('../src/engine/vision-key-hint');
const { StopRun } = require('../src/engine/primitives');
const { Executor } = require('../src/engine/executor');
const { searchSdk, VALID_MEO_SUB_PROPS } = require('../src/shared/sdk-registry');
const { validate } = require('../src/shared/validation');

test('GAP-106 runOnDemand: adaptive backoff, sustainHits debounce, guaranteed onDisengage & cooldown', async () => {
  const sleeps = [];
  const phases = [];
  let disengaged = 0;
  let pollIdx = 0;
  // Poll sequence:
  // 1: backedOff -> sleep 2500
  // 2: single false alarm (engage=true) -> short confirm sleep
  // 3: drop back (engage=false) -> falseAlarms=1, sleep 800
  // 4, 5: two sustained hits -> engage session #1!
  // 6, 7: two sustained hits -> engage session #2 (throws error, continues, disengages!) -> hits maxSessions=2
  const probes = [
    { engage: false, backedOff: true },
    { engage: true },
    { engage: false, backedOff: false },
    { engage: true, detail: { wave: 1 } },
    { engage: true, detail: { wave: 1 } },
    { engage: true, detail: { wave: 2 } },
    { engage: true, detail: { wave: 2 } },
  ];
  const sdk = {
    checkStop() {},
    log() {},
    sleep: async (sec) => { sleeps.push(Math.round(sec * 1000)); },
  };
  const res = await runOnDemand(sdk, {
    name: 'test_standby',
    idlePollMs: 800,
    backoffPollMs: 2500,
    sustainHits: 2,
    cooldownMs: 1500,
    maxSessions: 2,
    onStateChange: (ev) => phases.push(ev.phase),
    shouldEngage: async () => probes[pollIdx++] || { engage: false },
    onEngage: async (ctx) => {
      if (ctx.session === 2) throw new Error('transient_session_error');
      return { cleared: true };
    },
    onDisengage: async () => { disengaged += 1; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'max_sessions');
  assert.equal(res.sessions, 2);
  assert.equal(res.succeededSessions, 1);
  assert.equal(res.failedSessions, 1);
  assert.equal(res.falseAlarms, 1);
  assert.equal(disengaged, 2);
  assert.equal(sleeps[0], 2500); // backedOff sleep
  assert.ok(sleeps.includes(800)); // normal standby sleep
  assert.ok(sleeps.includes(1500)); // cooldown after session 1
  assert.deepEqual(phases, ['standby', 'active', 'cooldown', 'standby', 'active', 'stopped']);
});

test('GAP-106 runOnDemand: StopRun propagates cleanly while still running onDisengage', async () => {
  const stop = new StopRun('stopped', 'user_stop');
  let disengaged = false;
  const sdk = { checkStop() {}, log() {}, sleep: async () => {} };
  await assert.rejects(
    runOnDemand(sdk, {
      sustainHits: 1,
      shouldEngage: async () => true,
      onEngage: async () => { throw stop; },
      onDisengage: async () => { disengaged = true; },
    }),
    (err) => err === stop,
  );
  assert.equal(disengaged, true);
});

test('GAP-106 runOnDemand: dryRun, Fail-Loud validation, and No Dark Features', async () => {
  const sdk = { checkStop() {}, sleep: async () => {} };
  await assert.rejects(runOnDemand(sdk, { onEngage: async () => {} }), /shouldEngage/);
  await assert.rejects(runOnDemand(sdk, { shouldEngage: async () => false }), /onEngage/);
  await assert.rejects(
    runOnDemand(sdk, { shouldEngage: async () => false, onEngage: async () => {}, badKey: 1 }),
    /未知配置项/,
  );

  const dry = await runOnDemand(sdk, {
    dryRun: true,
    idlePollMs: 600,
    backoffPollMs: 2000,
    sustainHits: 3,
    shouldEngage: async () => { throw new Error('must not poll in dryRun'); },
    onEngage: async () => { throw new Error('must not engage in dryRun'); },
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.plan.sustainHits, 3);

  assert.ok(VALID_MEO_SUB_PROPS.rt.has('runOnDemand'));
  assert.ok(searchSdk('runOnDemand').items.some((x) => x.name === 'meo.rt.runOnDemand'));

  const badReport = validate({
    name: 'bad_standby',
    mode: 'script',
    target: { reference_width: 1920, reference_height: 1080 },
    nodes: [{ id: 's', type: 'control.start', values: {} }],
    edges: [],
    script: 'await meo.rt.runOnDemand({ idlePollMs: 800 });',
  });
  assert.equal(badReport.ok, false);
  assert.match(badReport.errors.join(' '), /shouldEngage/);
});

test('GAP-102 direct keycap mode: readKeyHint(null, { region }) reads keycap with invert_contrast retry & fallback', async () => {
  const calls = [];
  const sdk = {
    ocr: async (region, opts) => {
      calls.push({ region, fresh: opts.fresh, preprocess: opts.preprocess, scale: opts.scale });
      if (opts.preprocess === 'auto') return [];
      return [{ text: '[Q]', score: 0.92, x: 10, y: 10, width: 12, height: 14 }];
    },
  };
  const hit = await readKeyHint(sdk, null, { region: '1620,1024,48,34', fallbackKey: 'r', fresh: true });
  assert.equal(hit.found, true);
  assert.equal(hit.key, 'q');
  assert.equal(hit.source, 'direct_crop');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].fresh, true);
  assert.equal(calls[1].fresh, false);

  await assert.rejects(readKeyHint(sdk, null, {}), /必须传入 region/);
});

test('Executor withTimeout(promise, 0) disables timeout for unlimited standby flows', async () => {
  const ex = new Executor({});
  const val = await ex.withTimeout(Promise.resolve('unlimited_ok'), 0);
  assert.equal(val, 'unlimited_ok');
});
