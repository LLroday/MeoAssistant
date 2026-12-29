import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDeviceBackend } = require('../src/engine/device-backends');
const { createConfigStore } = require('../src/backend/config');
const { validate } = require('../src/shared/validation');
const { NODE_TYPES } = require('../src/shared/nodes');
const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas');
const { captureSource, observeCapture, cachedCapture, nextObservation } = require('../src/engine/capture-source');
const { describeReadiness } = require('../src/engine/readiness');
const { runSentinelGroup } = require('../src/engine/sentinel');
const { createRealtimeController } = require('../src/engine/realtime-controller');
const { scanFrame } = require('../src/engine/scan-utils');
const vision = require('../src/engine/handlers/vision');
const wh = require('../src/engine/winhelper');
const { RunRuntime, ExecContext, Executor } = require('../src/engine/executor');

function frame(seq, reused = false, session = 'a') {
  return {
    requested_backend: 'wgc', effective_backend: 'wgc', fallback_reason: '', hdr_to_sdr: false,
    source_frame: { seq, session, timestamp_ms: seq * 16, age_ms: 3, reused, cold_start: seq === 1 && !reused },
  };
}

test('GAP-149 Windows device sends the actual requested native mode and releases its owned captures', async () => {
  let n = 0;
  const released = [];
  const host = {
    async captureClient(hwnd, mode, region, options) {
      assert.equal(hwnd, 73);
      assert.equal(mode, n === 0 ? 'wgc' : 'wgc_hdr');
      assert.equal(options.hdrToSdr, n === 1);
      return { ...frame(++n), requested_backend: mode, hdr_to_sdr: options.hdrToSdr, captureId: n };
    },
    async releaseDeviceCaptures(ids) { released.push(...ids); },
  };
  for (const mode of ['wgc', 'wgc_hdr']) {
    const backend = createDeviceBackend(mode, { hwnd: 73 }, host);
    try {
      assert.equal(backend.kind, mode);
      const cap = await backend.capture();
      assert.equal(cap.effective_backend, 'wgc');
      assert.equal(cap.hdr_to_sdr, mode === 'wgc_hdr');
      assert.equal(cap.source_frame.seq, n);
    } finally { await backend.release(); }
  }
  assert.deepEqual(released, [1, 2]);
  await assert.rejects(createDeviceBackend('wgc', {}, host).capture(), /hwnd/);
});

test('GAP-149 script worker routes native capture and release through the owning parent', async () => {
  const { runScriptWorker } = require('../src/engine/script-host');
  const calls = [];
  const host = {
    async captureClient(hwnd, mode, _region, opts) {
      calls.push([hwnd, mode, opts.hdrToSdr]);
      return { ...frame(8), captureId: 8, requested_backend: mode, hdr_to_sdr: opts.hdrToSdr };
    },
    async releaseDeviceCaptures(ids) { calls.push(ids); },
  };
  const flow = { id: 'worker', settings: {} };
  const runtime = new RunRuntime({ runId: 'worker', flow, settings: {}, host });
  const ctx = new ExecContext(new Executor(runtime, host), flow);
  const sample = await runScriptWorker(ctx, `
    const backend = meo.device.createBackend('wgc_hdr', { hwnd: 123 });
    try { return await backend.capture(); } finally { await backend.release(); }
  `, { timeoutMs: 5000 });
  assert.deepEqual(calls, [[123, 'wgc_hdr', true], [8]]);
  assert.equal(sample.source_frame.seq, 8);
  assert.equal(sample.effective_backend, 'wgc');
  assert.equal(sample.hdr_to_sdr, true);
});

test('GAP-149 explicit capture modes survive save/reload, SDK and blueprint typos fail loud', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-grab-'));
  try {
    const config = createConfigStore(dir);
    for (const capture_mode of ['wgc', 'wgc_hdr', 'fast_screen']) {
      config.saveConfig({ settings: { capture_mode } });
      assert.equal(createConfigStore(dir).getSettings().capture_mode, capture_mode);
    }
    assert.throws(() => config.saveConfig({ settings: { capture_mode: 'wgcc' } }), /capture_mode/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const lint = opts => validate({ id: 'a', name: 'a', mode: 'script', settings: {},
    target: { window_title: 'Test' }, script: 'const opt=' + opts + '; await meo.scan([], opt)' });
  assert.deepEqual(lint('{mode:"wgc"}').errors, []);
  assert.ok(lint('{mode:"wgcc"}').errors.some(e => e.includes('wgcc')));
  assert.ok(lint('{capture_mode:"wgc"}').errors.some(e => e.includes('meo.scan')));
  for (const name of ['createController', 'runSentinelGroup']) {
    const config = { id: 'a', name: 'a', mode: 'script', target: { window_title: 'Test' },
      script: 'const o={captureMode:"wgcc"}; meo.rt.' + name + '(o)' };
    assert.ok(validate(config).errors.some(e => e.includes('wgcc')));
  }
  for (const type of ['vision.screenshot', 'vision.multi_check']) {
    assert.match(JSON.stringify(NODE_TYPES[type]), /capture/);
  }
  const tool = name => TOOL_SCHEMAS.find(t => t.function.name === name).function;
  assert.match(tool('get_ai_status').description, /readiness.capture/);
  assert.match(tool('capture_screenshot').description, /source_frame/);
});

test('GAP-149 passive capture diagnostics report failed routes and fallback without retaining image or waking helper', () => {
  const generation = wh.restartCount();
  wh.captureStatus();
  assert.equal(wh.restartCount(), generation);
  const fallback = observeCapture('wgc', {
    requested_backend: 'wgc', effective_backend: 'printwindow', source_frame: null,
    fallback_reason: 'WGC device unavailable', png: 'private', title: 'private',
  });
  assert.equal(fallback.effective_backend, 'printwindow');
  assert.doesNotMatch(JSON.stringify(fallback), /private/);
  const summary = captureStatus => describeReadiness({ settings: {}, ocr: {}, status: {}, captureStatus }).readiness;
  assert.ok(summary(fallback).degradations.some(d => d.area === 'capture' && d.reason.includes('printwindow')));
  assert.equal(observeCapture('wgc', null, 'WGC 黑帧').effective_backend, 'unavailable');
  assert.equal(observeCapture('wgc', {}, '').effective_backend, 'unknown');
  assert.ok(!summary(observeCapture('wgc', frame(2))).degradations.some(d => d.area === 'capture'));
  assert.equal(observeCapture('wgc', {}, 'template_not_cached'), null);
  assert.deepEqual(captureSource(null), {});
});

test('GAP-149 long script TTL, resizing, rebinding and a new process cannot revive stale samples', async () => {
  let observed = { hwnd: 7, pid: 1, client_width: 80, client_height: 90 };
  let id = 0;
  const capture = async () => ({ ...frame(++id), captureId: id });
  const host = { windowInfo: () => observed, captureClient: capture, captureFull: capture };
  const flow = { id: 'a', settings: { capture_mode: 'wgc' } };
  const runtime = new RunRuntime({ runId: 'a', flow, settings: { data_cache_ms: 5000 }, host });
  const ctx = new ExecContext(new Executor(runtime, host), flow, observed);
  assert.equal((await ctx.capture()).captureId, 1);
  assert.equal((await ctx.capture()).source_frame.reused, true);
  ctx.captureAt -= 1100;
  assert.equal((await ctx.capture()).captureId, 2);
  assert.equal((await ctx.captureFull()).captureId, 3);
  observed = { ...observed, client_width: 100 };
  await ctx.requireWindow();
  assert.equal((await ctx.captureFull()).captureId, 4);
  assert.equal((await ctx.capture()).captureId, 5);
  ctx.setTargetWindow(observed = { ...observed, hwnd: 8 });
  assert.equal((await ctx.capture()).captureId, 6);
  ctx.setTargetWindow(observed = { ...observed, pid: 2 });
  assert.equal((await ctx.capture()).captureId, 7);
});

test('GAP-149 repeated frames and new sessions cannot supply independent evidence', async () => {
  const a = frame(1);
  const repeat = cachedCapture(a, 40);
  assert.equal(repeat.source_frame.reused, true);
  assert.equal(repeat.source_frame.age_ms, 43);
  assert.equal(a.source_frame.reused, false);
  assert.equal(nextObservation(a, repeat), false);
  assert.equal(nextObservation(a, frame(2, false, 'b')), false);
  assert.equal(nextObservation(a, frame(2)), true);
  const sequence = [a, repeat, frame(2), frame(1, false, 'b'), frame(2, false, 'b')];
  let id = 0;
  const ctx = {
    checkStop() {}, log() {}, async sleep() {}, async capture() {
      assert.ok(id < sequence.length); return { ...sequence[id++], captureId: id };
    },
    getCoordScale() { return null; }, ocrCache: new Map(), async ocr() { return [{ text: 'ok' }]; },
    host: { regionDiff: async (first, second) => {
      assert.deepEqual([first, second], [4, 5]); return { meanDiff: 0 };
    } },
  };
  const counts = [];
  for (const _frame of sequence) {
    const hit = await vision['vision.detect_state'](ctx, { id: 'state' },
      { rules: [{ name: 'yes', checks: [{ type: 'text', query: 'ok' }] }] });
    counts.push(hit.outputs.consecutiveCount);
  }
  assert.deepEqual(counts, [1, 1, 2, 1, 2]);
  sequence[2] = frame(1, true);
  id = 0;
  const ret = await vision['vision.wait_stable'](ctx, { id: 'stable' }, { interval: 0.1 }, {});
  assert.equal(ret.port, 'stable');
});

test('GAP-149 duplicate WGC samples do not advance sentinel, controller or scan evidence', async () => {
  let n = 0;
  const sdk = { checkStop() {}, async sleep() {}, log() {}, async releaseAllKeys() {},
    async scan(sensors) {
      ++n;
      return { ...frame(1, n > 1), results: Object.fromEntries(sensors.map(q => [q.id, { matched: true }])) };
    },
  };
  const sensors = [{ id: 'a', kind: 'color_ratio' }];
  let fires = 0;
  await runSentinelGroup(sdk, { maxTicks: 3, humanYieldMs: 0, captureMode: 'wgc',
    triggers: [{ id: 'test', sensors, sustainHits: 2, run: async () => { fires++; } }] });
  assert.equal(n, 3);
  assert.equal(fires, 0);
  n = 0;
  const calls = [], observations = [];
  await createRealtimeController(sdk, { maxTicks: 3, captureMode: 'wgc', sensors,
    onTick: state => observations.push([state.signals.a.streak, state.signals.a.rising]),
    rules: [{ id: 'test', steps: [], when: state => { calls.push(state.captureSource.source_frame.seq); return false; } }],
  }).run();
  assert.deepEqual(calls, [1]);
  assert.deepEqual(observations, [[1, true], [1, false], [1, false]]);
  const ctx = { resolveWindow: () => ({ hwnd: 99 }),
    host: { scan: async params => sdk.scan(params.checks) } };
  await assert.rejects(scanFrame(ctx, sensors, { mode: 'wgcc' }), /wgcc/);
  await assert.rejects(scanFrame(ctx, [], { mode: 'wgcc' }), /wgcc/);
  const scan = await scanFrame(ctx, sensors, { mode: 'wgc' });
  assert.equal(scan.source_frame.reused, true);
});
