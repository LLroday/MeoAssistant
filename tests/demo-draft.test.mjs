import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createDemoRecorder } = require('../src/backend/demo-recorder');
const { createStorage } = require('../src/backend/storage');
const { buildDemoDraft } = require('../src/backend/demo-draft');
const { RunRuntime, Executor } = require('../src/engine/executor');

const sensor = { kind: 'hsv_ratio', region: '4,5,40,40', hMin: 30, hMax: 50, minRatio: 0.2 };
const options = { demo_id: 'sample', steps: [{ event_idx: 0, sensor }] };
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-draft-'));
  const storage = createStorage(dataDir);
  const state = { matched: [2], releases: 0, windows: [] };
  const winhelper = {
    async call(k, a) {
      if (k === 'import_capture') return { captureId: Number(path.parse(a.filePath).name) };
      if (k === 'release_capture') state.releases++;
      if (k === 'scan') return { results: state.missing ? {} :
        Object.fromEntries(a.checks.map(c => [c.id, { matched: state.matched.includes(a.captureId) }])) };
      if (k === 'audio_analyze_wav') {
        state.windows.push(a.windowMs);
        return { frames: a.timestampsMs.map(t_ms => ({ t_ms, rms: 0.005 })) };
      }
      if (k === 'find_window') return { hwnd: 1, title: 'Example', client_width: 160, client_height: 120 };
      return { ok: true };
    },
  };
  const demoRecorder = createDemoRecorder({ dataDir, winhelper });
  t.after(async () => {
    try { await demoRecorder.shutdown(); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  });
  const demo = {
    id: 'sample', name: 'Example', project: 'one', window_title: 'Example',
    reference_width: 160, reference_height: 120, fps: 12,
    frames: [1, 2, 3, 4].map((idx, i) => ({ idx: i, file: idx + '.jpg', t_ms: i * 500 })),
    events: [{ idx: 0, key: 'x', t_ms: 550, hold_ms: 40, pre_frame: 0, at_frame: 1, post_frame: 2 }],
  };
  function write(id = 'sample', fields = {}) {
    const dir = path.join(demoRecorder.demosRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of demo.frames) fs.writeFileSync(path.join(dir, f.file), '');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...demo, ...fields, id }));
    return dir;
  }
  const dir = write();
  return { write, dir, demo, demoRecorder, state, storage, winhelper };
}

async function run(flow, allow, foreground) {
  const actions = [];
  const win = { hwnd: 5, title: 'Example', client_x: 0, client_y: 0, client_width: 320, client_height: 240 };
  const host = {
    findWindow: async () => win, windowInfo: async () => win,
    scan: async () => ({ results: { guard: { matched: true, isForeground: foreground }, cue: { matched: !actions.length } } }),
    key: async (...args) => actions.push(args), click: async (...args) => actions.push(args),
  };
  const rt = new RunRuntime({ runId: 'demo', flow, host, settings: {}, options: allow ? { allow_input: true } : {} });
  const result = await new Executor(rt, host).runTop(flow);
  return { result, actions };
}

test('demo draft uses held-out evidence, saves an editable guarded flow and verifies visual feedback', async t => {
  const fx = fixture(t);
  fx.write('validation');
  const pack = { ...options, validation_demo_id: 'validation' };
  const preview = await buildDemoDraft(fx, pack);
  assert.equal(preview.ok, true, JSON.stringify(preview.error));
  assert.equal(preview.saved, false);
  assert.equal(preview.evidence.length, 2);
  assert.equal(preview.evidence[0].steps[0].receipt, 'signal_cleared');
  assert.equal((await fx.storage.listFlows()).length, 0);
  const saved = await buildDemoDraft(fx, { ...pack, save: true });
  const flow = await fx.storage.loadFlow(saved.flow_id);
  assert.equal(flow.project, 'one');
  assert.equal(flow.target.reference_width, 160);
  assert.ok(flow.tags.includes('heuristic'));
  assert.deepEqual((await run(flow, false, true)).actions, []);
  const miss = await run(flow, true, false);
  assert.deepEqual(miss.actions, []);
  assert.equal(miss.result.status, 'failed');
  const hit = await run(flow, true, true);
  assert.equal(hit.result.status, 'success', JSON.stringify(hit));
  assert.equal(hit.actions.length, 1);
  assert.equal(hit.actions[0][0], 'x');
});

test('missing, unsupported and non-discriminating evidence cannot save an input', async t => {
  const fx = fixture(t);
  const save = () => buildDemoDraft(fx, { ...options, save: true });
  fx.state.matched = [1,2,3,4];
  assert.equal((await save()).ok, false);
  fx.state.missing = true;
  await assert.rejects(save, /缺少检测结果/);
  assert.equal(fx.state.releases, 5);
  fx.state.missing = false;
  await assert.rejects(buildDemoDraft(fx, { ...options, steps: [{ event_idx: 0, sensor: { kind: 'always' } }] }), /触发条件/);
  fs.unlinkSync(path.join(fx.dir, '2.jpg'));
  const invalid = await save();
  assert.equal(invalid.ok, false);
  assert.equal(invalid.invalid_frames, 1);
  assert.equal(invalid.sensors[0].classification.fn, 0);
  assert.equal((await fx.storage.listFlows()).length, 0);
});

test('demo mouse action requires a captured client point and respects scaling', async t => {
  const fx = fixture(t);
  const event = { ...fx.demo.events[0], key: 'mouse_left' };
  fx.write('sample', { events: [event] });
  await assert.rejects(buildDemoDraft(fx, options), /客户区坐标/);
  fx.write('sample', { events: [{ ...event, point: { x: 12, y: 20 } }] });
  const result = await buildDemoDraft(fx, options);
  const hit = await run(result.flow, true, true);
  assert.equal(hit.result.status, 'success', JSON.stringify(hit));
  assert.deepEqual(hit.actions[0].slice(0, 2), [24, 40]);
});

test('no overlapping recorders, empty recordings fail and do not publish a demo', async t => {
  const { demoRecorder: rec } = fixture(t);
  const attempt = () => rec.start({ window_title: 'Example', record_audio: false });
  const results = await Promise.allSettled([attempt(), attempt()]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  await assert.rejects(rec.stop(), /0 帧/);
  assert.match(rec.status().error, /0 帧/);
  assert.equal(rec.listDemos().length, 1);
});

test('demo never picks a background window or encodes a frame without foreground evidence', async t => {
  const { demoRecorder: rec, winhelper, state } = fixture(t);
  const base = winhelper.call;
  let encoded = 0;
  winhelper.call = async (name, args) => {
    if (name === 'list_windows') return [{ hwnd: 1, title: 'Example', foreground: false }];
    if (name === 'capture_client') return { captureId: 321, width: 160, height: 120 };
    if (name === 'encode') encoded++;
    return base(name, args);
  };
  await assert.rejects(rec.start({ record_audio: false }), /前台目标/);
  await assert.rejects(rec.start({ window_title: 'Example', capture_mode: 'typo' }), /capture_mode/);
  await rec.start({ window_title: 'Example', record_audio: false, fps: 30 });
  for (let i = 0; i < 20 && !state.releases; i++) await new Promise(r => setTimeout(r, 20));
  await assert.rejects(rec.stop(), /0 帧.*前台/);
  assert.equal(encoded, 0);
  assert.ok(state.releases > 0);
});

test('missing audio is never scored as a negative, different windows are analyzed separately', async t => {
  const fx = fixture(t);
  const options = { sensors: [30, 300].map(windowMs => ({ kind: 'audio_rms_spike', windowMs })) };
  const evaluate = () => fx.demoRecorder.evaluateSensors('sample', options);
  assert.equal((await evaluate()).ok, false);
  fs.writeFileSync(path.join(fx.dir, 'audio.wav'), '');
  assert.equal((await evaluate()).ok, true);
  assert.deepEqual(fx.state.windows, [30, 300]);
});

test('manual frames take precedence over event windows, count unknowns separately and retain signal scope', async t => {
  const fx = fixture(t);
  const request = {
    sensors: [{ ...sensor, id: 'cue' }], positive_keys: ['x'], pre_window_ms: 450, post_window_ms: 0,
    fusions: [{ id: 'pair', mode: 'any', sensors: ['cue'] }],
    frame_labels: [{ frame_idx: 1, label: 'negative', sensor_id: 'cue' }, { frame_idx: 2, label: 'unknown' }],
  };
  const r = await fx.demoRecorder.evaluateSensors('sample', request);
  const c = r.sensors[0].classification;
  assert.equal(c.manual_false_positives, 1);
  assert.equal(c.tp, 0);
  assert.equal(c.unknown_frames, 1);
  assert.equal(c.scored_frames, 3);
  assert.equal(c.unscored_events, 1);
  assert.equal(c.event_recall, null);
  assert.equal(r.fusions[0].classification.tp, 1);
  const onlyMarks = await fx.demoRecorder.evaluateSensors('sample', {
    sensors: request.sensors, stride: 20, frame_labels: [{ frame_idx: 1, label: 'positive' }],
  });
  assert.equal(onlyMarks.evaluated_frames, 2);
  assert.equal(onlyMarks.sensors[0].classification.tp, 1);
  assert.equal(onlyMarks.sensors[0].classification.unknown_frames, 1);
  await assert.rejects(fx.demoRecorder.evaluateSensors('sample', { ...request, frame_labels: [{ frame_idx: 2, label: 'positve' }] }), /frame_labels/);
  const marked = await buildDemoDraft(fx, { ...options, save: true, steps: [{ ...options.steps[0],
    frame_labels: [{ frame_idx: 1, label: 'negative' }, { frame_idx: 3, label: 'positive' }] }] });
  assert.equal(marked.saved, false);
  assert.match(marked.error, /禁止触发帧/);
  const post = await buildDemoDraft(fx, { ...options, steps: [{ ...options.steps[0], frame_labels: [{ frame_idx: 2, label: 'unknown' }] }] });
  assert.equal(post.evidence[0].steps[0].receipt, 'unverified');
  assert.equal(post.flow.nodes.at(-1).values.status, 'stopped');
});

test('synthetic practice uses real offline scan, detects a false positive and saves a branch with zero device calls', { skip: process.platform !== 'win32' }, async () => {
  const native = require('../src/engine/winhelper');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-practice-'));
  const storage = createStorage(dataDir);
  const winhelper = { call: (name, ...args) => {
    assert.ok(['import_capture', 'scan', 'release_capture'].includes(name), name);
    return native.call(name, ...args);
  } };
  const demoRecorder = createDemoRecorder({ dataDir, winhelper });
  try {
    const demo_id = 'practice_v1';
    const demo = demoRecorder.getDemo(demo_id, { include_event_frames: true, frame_indices: [0, 1] });
    assert.equal(demo.sample_frames[0].mime, 'image/png');
    assert.equal(demo.event_keyframes[0].event.idx, 0);
    const found = await demoRecorder.analyzeDemoTriggers(demo_id, { target_key: 'space' });
    const cue = found.top_visual_regions[0].suggested_sensor;
    const generate = minRatio => buildDemoDraft({ storage, demoRecorder }, { demo_id, save: true, steps: [{
      event_idx: 0, sensor: { ...cue, minRatio }, frame_labels: [{ frame_idx: 0, label: 'negative' }],
    }] });
    const wrong = await generate(0.25);
    assert.equal(wrong.saved, false);
    assert.equal(wrong.evidence[0].steps[0].manual_false_positives, 1);
    const good = await generate(0.75);
    assert.equal(good.saved, true, JSON.stringify(good));
    assert.equal(good.evidence[0].steps[0].fp, 0);
    assert.equal(good.evidence[0].steps[0].tp, 3);
    const flow = await storage.loadFlow(good.flow_id);
    assert.ok(flow.nodes.every(n => ['control.start','control.branch','control.log','control.end'].includes(n.type)));
    for (const sample_ratio of [0.35, 1]) {
      const host = {};
      const rt = new RunRuntime({ runId: 'practice', flow, host, settings: {}, options: { sample_ratio, allow_input: true } });
      const run = await new Executor(rt, host).runTop(flow);
      assert.equal(run.status, 'success', JSON.stringify(run));
    }
    assert.equal(demoRecorder.listDemos().length, 0);
    assert.equal((await native.call('memory_stats', {}, 5000)).captureCount, 0);
  } finally {
    try { await demoRecorder.shutdown(); native.shutdown(); }
    finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  }
});
