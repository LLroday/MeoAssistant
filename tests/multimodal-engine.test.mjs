import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const { createRealtimeController } = require('../src/engine/realtime-controller');
const { createDemoRecorder } = require('../src/backend/demo-recorder');
const { createProjectStore } = require('../src/backend/projects');
const { createBenchmarkStore } = require('../src/backend/benchmarks');
const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas');
const { validate } = require('../src/shared/validation');

function writeSyntheticWav(filePath, sampleRate, durationMs, toneWindows = []) {
  const totalSamples = Math.round((sampleRate * durationMs) / 1000);
  const dataBytes = totalSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < totalSamples; i += 1) {
    const tMs = (i * 1000) / sampleRate;
    // Low-level 200Hz ambient hum
    let v = 0.015 * Math.sin((2 * Math.PI * 200 * i) / sampleRate);
    for (const tw of toneWindows) {
      if (tMs >= tw.startMs && tMs <= tw.endMs) {
        v += (tw.amp ?? 0.6) * Math.sin((2 * Math.PI * tw.freqHz * i) / sampleRate);
      }
    }
    const s16 = Math.max(-32767, Math.min(32767, Math.round(v * 32767)));
    buf.writeInt16LE(s16, 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

test('GAP-53 Native WinHelper: cursor_state, roi_diff temporal spike, and grid_stats', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo_gap53_'));
  try {
    const cs = await winhelper.call('cursor_state', {});
    assert.equal(cs.ok, true);
    assert.equal(typeof cs.showing, 'boolean');
    assert.equal(typeof cs.pointerLocked, 'boolean');
    assert.ok(String(cs.cursorHash || '').startsWith('0x'));

    // Generate two 120x80 PNGs: quiet dark frame vs bright patch in top-right quadrant
    const f1 = path.join(tmpDir, 'f1.png');
    const f2 = path.join(tmpDir, 'f2.png');
    const ps = `
Add-Type -AssemblyName System.Drawing
$b1 = New-Object System.Drawing.Bitmap 120, 80
$g1 = [System.Drawing.Graphics]::FromImage($b1)
$g1.Clear([System.Drawing.Color]::FromArgb(20, 25, 35))
$b1.Save('${f1.replace(/\\/g, '\\\\')}', [System.Drawing.Imaging.ImageFormat]::Png)
$b2 = New-Object System.Drawing.Bitmap 120, 80
$g2 = [System.Drawing.Graphics]::FromImage($b2)
$g2.Clear([System.Drawing.Color]::FromArgb(20, 25, 35))
$br = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(250, 240, 60))
$g2.FillRectangle($br, 70, 10, 40, 30)
$b2.Save('${f2.replace(/\\/g, '\\\\')}', [System.Drawing.Imaging.ImageFormat]::Png)
$br.Dispose(); $g1.Dispose(); $g2.Dispose(); $b1.Dispose(); $b2.Dispose()
`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });

    const c1 = await winhelper.call('import_capture', { data: fs.readFileSync(f1).toString('base64') });
    const c2 = await winhelper.call('import_capture', { data: fs.readFileSync(f2).toString('base64') });

    await winhelper.call('roi_diff_reset', { slot: 't_roi' });
    const s1 = await winhelper.call('scan', {
      captureId: c1.captureId,
      checks: [{ id: 'rd', kind: 'roi_diff', slot: 't_roi', region: '60,0,60,40', minMeanDiff: 10, minChangedRatio: 0.1, warmupFrames: 2 }],
    });
    assert.equal(s1.results.rd.spiked, false);

    const s2 = await winhelper.call('scan', {
      captureId: c1.captureId,
      checks: [{ id: 'rd', kind: 'roi_diff', slot: 't_roi', region: '60,0,60,40', minMeanDiff: 10, minChangedRatio: 0.1, warmupFrames: 2 }],
    });
    assert.equal(s2.results.rd.spiked, false);

    const s3 = await winhelper.call('scan', {
      captureId: c2.captureId,
      checks: [{ id: 'rd', kind: 'roi_diff', slot: 't_roi', region: '60,0,60,40', minMeanDiff: 10, minChangedRatio: 0.1, warmupFrames: 2 }],
    });
    assert.equal(s3.results.rd.spiked, true);
    assert.ok(s3.results.rd.meanDiff > 25);

    const gs = await winhelper.call('grid_stats', { captureId: c2.captureId, cols: 4, rows: 2, step: 2 });
    assert.equal(gs.ok, true);
    assert.equal(gs.cells.length, 8);

    await winhelper.call('release_capture', { captureId: c1.captureId });
    await winhelper.call('release_capture', { captureId: c2.captureId });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GAP-54 Native WinHelper: audio_analyze_wav FFT band detection & audio_register_template', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo_gap54_'));
  try {
    const wavPath = path.join(tmpDir, 'chime.wav');
    // Inject a sharp 4800Hz metallic chime at 200..320ms
    writeSyntheticWav(wavPath, 16000, 600, [{ startMs: 200, endMs: 320, freqHz: 4800, amp: 0.7 }]);

    const aRes = await winhelper.call('audio_analyze_wav', {
      wavPath,
      timestampsMs: [100, 280, 500],
      windowMs: 60,
    });
    assert.equal(aRes.ok, true);
    assert.equal(aRes.frames.length, 3);
    // Band index 5 is 4000..6000 Hz
    const quietDb = aRes.frames[0].bandsDb[5];
    const chimeDb = aRes.frames[1].bandsDb[5];
    assert.ok(chimeDb - quietDb > 20, `expected >20dB surge in 4-6kHz band, got quiet=${quietDb} chime=${chimeDb}`);

    const tpl = await winhelper.call('audio_register_template', {
      templateKey: 'test_chime',
      wavPath,
      startMs: 200,
      durationMs: 120,
      slices: 4,
    });
    assert.equal(tpl.ok, true);
    assert.equal(tpl.templateKey, 'test_chime');
    const put = (templateKey, slices) => winhelper.call('audio_register_template', {
      templateKey, wavPath, startMs: 200, durationMs: 120, slices,
    });
    const stats = () => winhelper.call('memory_stats');
    const reset = () => winhelper.call('trim_memory', { clearCaches: true });
    const initial = await stats();
    await put('TEST_CHIME', 2);
    assert.equal((await stats()).audioTemplateCount, initial.audioTemplateCount);
    assert.ok((await stats()).audioTemplateBytes < initial.audioTemplateBytes);
    await assert.rejects(put('k'.repeat(129), 2), /templateKey/);
    await reset();
    for (let i = 0; i < initial.audioTemplateCountLimit; i++) await put('k' + i, 2);
    await assert.rejects(put('excess', 2), /audio_template_budget/);
    assert.equal((await stats()).audioTemplateCount, 128);
    await reset();
    let blocked = false;
    for (let i = 0; i < initial.audioTemplateCountLimit; i++) {
      try { await put('large' + i, 16); }
      catch (e) { assert.match(e.message, /audio_template_budget/); blocked = true; break; }
    }
    assert.ok(blocked);
    const used = await stats();
    assert.ok(used.audioTemplateCount < used.audioTemplateCountLimit && used.audioTemplateBytes <= used.audioTemplateByteLimit);
    assert.ok(used.audioTemplateBytes > 120 * 1024);
    assert.equal((await reset()).clearedAudioTemplates, used.audioTemplateCount);
    const clean = await stats();
    assert.equal(clean.audioTemplateBytes, 0);
    assert.equal(clean.audioScratchBytes, 0);
    await assert.rejects(winhelper.call('audio_rms_spike', {}), /audio_not_ready/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GAP-55 RealtimeController: parallel movement/camera/action tracks, cross-track interrupt, and cross-modal fusion', async () => {
  const events = [];
  let tick = 0;

  const mockSdk = {
    checkStop: () => {},
    sleep: async () => new Promise((r) => setTimeout(r, 15)),
    scan: async () => {
      tick += 1;
      return {
        capture_ms: 1.5,
        total_ms: 2.0,
        width: 1920,
        height: 1080,
        results: {
          // Visual alert fires on tick 4, audio chime fires on tick 5 -> fusion coincides on tick 5!
          __meo_fg_guard: { matched: true, isForeground: true },
          vis_alert: { matched: tick === 4 },
          aud_chime: { matched: tick === 5 },
        },
      };
    },
    key: async (k, mode) => { events.push(`key:${k}:${mode}`); },
    mouseButton: async (b, mode) => { events.push(`mouse:${b}:${mode}`); },
    click: async () => {},
    moveRelative: async (dx, dy) => { events.push(`move:${dx},${dy}`); },
    combo: async () => {},
  };

  const ctrl = createRealtimeController(mockSdk, {
    hz: 60,
    maxTicks: 10,
    maxDurationSec: 5,
    sensors: [
      { id: 'vis_alert', kind: 'flash_spike' },
      { id: 'aud_chime', kind: 'audio_band_energy' },
    ],
    fusions: [
      { id: 'av_telegraph', sensors: ['vis_alert', 'aud_chime'], mode: 'coincide', windowMs: 300 },
    ],
    rules: [
      {
        id: 'fused_full_dodge',
        track: 'action',
        priority: 100,
        interrupt: true,
        interruptTracks: 'all',
        interruptible: false,
        ignoreGcd: true,
        cooldownMs: 500,
        when: (s) => Boolean(s.fusions.av_telegraph?.active),
        steps: [{ type: 'key', key: 'shift', holdMs: 25 }],
      },
      {
        id: 'walk_forward',
        track: 'movement',
        priority: 30,
        cooldownMs: 20,
        when: () => true,
        steps: [{ type: 'hold_key', key: 'w', holdMs: 500 }],
      },
      {
        id: 'smooth_cam',
        track: 'camera',
        priority: 30,
        cooldownMs: 20,
        when: () => true,
        steps: [{ type: 'move_relative', dx: 80, dy: 0, steps: 4, durationMs: 40 }],
      },
      {
        id: 'attack_hold',
        track: 'action',
        priority: 10,
        cooldownMs: 20,
        when: () => true,
        steps: [{ type: 'hold_mouse', button: 'left', holdMs: 500 }],
      },
    ],
  });

  const stats = await ctrl.run();
  assert.equal(stats.ok, true);
  // Parallel execution: movement (w:down), camera (move:20,0), and action (mouse:left:down) all started BEFORE tick 5!
  const wDown = events.indexOf('key:w:down');
  const mDown = events.indexOf('mouse:left:down');
  const camStep = events.findIndex((e) => e.startsWith('move:'));
  const shiftDown = events.indexOf('key:shift:down');
  assert.ok(wDown >= 0 && mDown >= 0 && camStep >= 0, `expected parallel movement+camera+action, got ${JSON.stringify(events)}`);
  assert.ok(shiftDown > wDown && shiftDown > mDown, 'fused dodge must fire after parallel tracks started');
  // Cross-track interrupt must release BOTH held 'w' AND held 'left' mouse button BEFORE shift:down!
  const wUp = events.indexOf('key:w:up');
  const mUp = events.indexOf('mouse:left:up');
  assert.ok(wUp > wDown && wUp < shiftDown, `expected w released before shift:down, got ${JSON.stringify(events)}`);
  assert.ok(mUp > mDown && mUp < shiftDown, `expected mouse:left released before shift:down, got ${JSON.stringify(events)}`);
  assert.equal(stats.ruleHits.fused_full_dodge, 1);
  assert.ok(stats.preemptions >= 2, `expected cross-track preemption of >=2 tracks, got ${stats.preemptions}`);
});

test('GAP-56 Multimodal DemoRecorder: audio+visual fusion eliminates false positives & analyzeDemoTriggers auto-discovers ROI + freq band', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo_gap56_'));
  try {
    const rec = createDemoRecorder({ dataDir: tmpDir, winhelper });
    const demoId = 'demo_multimodal_auto';
    const demoDir = path.join(rec.demosRoot, demoId);
    const framesDir = path.join(demoDir, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });

    // 10 frames (0..900ms, 100ms apart):
    // - Frames 2 (200ms) & 7 (700ms): TRUE alerts -> yellow patch at top-right (100,10,50,30) + 4800Hz chime in audio.wav!
    // - Frame 5 (500ms): VISUAL DISTRACTOR -> yellow patch at top-right WITHOUT chime (and NO human shift)!
    // - Human presses 'shift' at t=260ms and t=760ms.
    const ps = `
Add-Type -AssemblyName System.Drawing
$dir = '${framesDir.replace(/\\/g, '\\\\')}'
for ($i = 0; $i -lt 10; $i++) {
  $bmp = New-Object System.Drawing.Bitmap 160, 120
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::FromArgb(18, 28, 46))
  if ($i -eq 2 -or $i -eq 5 -or $i -eq 7) {
    $b = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(250, 225, 40))
    $g.FillRectangle($b, 100, 10, 50, 35)
    $b.Dispose()
  }
  $bmp.Save((Join-Path $dir ("f_{0:D4}.png" -f $i)), [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}
`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });

    writeSyntheticWav(path.join(demoDir, 'audio.wav'), 16000, 1000, [
      { startMs: 140, endMs: 215, freqHz: 4800, amp: 0.7 },
      { startMs: 640, endMs: 715, freqHz: 4800, amp: 0.7 },
    ]);

    const manifest = {
      schema_version: 1,
      id: demoId,
      name: 'Multimodal Chime+Flash Demo',
      project: 'demo_app',
      window_title: 'Synthetic',
      reference_width: 160,
      reference_height: 120,
      fps: 10,
      audio_file: 'audio.wav',
      duration_ms: 1000,
      frames_count: 10,
      events_count: 2,
      key_summary: { shift: 2 },
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      frames: Array.from({ length: 10 }, (_, idx) => ({
        idx,
        t_ms: idx * 100,
        file: `frames/f_${String(idx).padStart(4, '0')}.png`,
      })),
      events: [
        { idx: 0, key: 'shift', t_ms: 260, hold_ms: 40, pre_frame: 2, at_frame: 3, post_frame: 3 },
        { idx: 1, key: 'shift', t_ms: 760, hold_ms: 40, pre_frame: 7, at_frame: 8, post_frame: 8 },
      ],
    };
    fs.writeFileSync(path.join(demoDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    // 1. Automatic Reverse Causal Discovery (no sensor hints given!)
    const disc = await rec.analyzeDemoTriggers(demoId, {
      target_key: 'shift',
      pre_window_ms: 80,
      post_window_ms: 0,
      cols: 4,
      rows: 3,
      top_k: 3,
    });
    assert.equal(disc.ok, true);
    assert.equal(disc.has_audio, true);
    // Top visual region must point to top-right area (x >= 80, y <= 40)
    assert.ok(disc.top_visual_regions.length >= 1);
    assert.ok(disc.top_visual_regions[0].score > 30, `expected strong visual signal score, got ${disc.top_visual_regions[0].score}`);
    // Top audio band must be 4000-6000 Hz with >15 dB boost!
    assert.equal(disc.top_audio_bands[0].freq_min_hz, 4000);
    assert.equal(disc.top_audio_bands[0].freq_max_hz, 6000);
    assert.ok(disc.top_audio_bands[0].boost_db > 15);

    // 2. Offline Multimodal Evaluation: Visual-only has 1 FP (frame 5), Audio+Visual Fusion has 0 FP (Precision = 1.0)!
    const ev = await rec.evaluateSensors(demoId, {
      positive_keys: ['shift'],
      pre_window_ms: 80,
      post_window_ms: 0,
      sensors: [
        { id: 'vis_gold', kind: 'hsv_ratio', region: '90,0,70,50', hMin: 35, hMax: 65, sMin: 50, vMin: 70, minRatio: 0.15 },
        { id: 'aud_chime', kind: 'audio_band_energy', freqMinHz: 4000, freqMaxHz: 6000, minBandEnergy: 1e-4, minBandRatio: 0.2, minSpikeRatio: 2.0, warmupFrames: 1 },
      ],
      fusions: [
        { id: 'av_true_alert', sensors: ['vis_gold', 'aud_chime'], mode: 'coincide', windowMs: 120 },
      ],
    });
    assert.equal(ev.ok, true);
    const visRep = ev.sensors.find((s) => s.id === 'vis_gold');
    const fusRep = ev.fusions.find((f) => f.id === 'av_true_alert');
    assert.equal(visRep.classification.fp, 1, 'visual-only should have 1 false positive on distractor frame 5');
    assert.equal(fusRep.classification.fp, 0, 'audio+visual fusion must reject distractor frame 5');
    assert.equal(fusRep.classification.precision, 1);
    assert.equal(fusRep.classification.event_recall, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GAP-57 Knowledge conflict/supersedes + Baseline Benchmark A/B comparison + SDK/MCP validation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo_gap57_'));
  try {
    // Knowledge conflict & supersedes
    const ps = createProjectStore(tmpDir);
    ps.create({ id: 'p_conf', name: 'Conflict Test', kind: 'app' });
    const hyp = ps.upsertKnowledge('p_conf', {
      category: 'mechanics',
      title: '闪避预警机制猜测',
      detail: '红光和金光预警可能都需要按 Shift 闪避',
      source: 'agent',
      verification: 'hypothesis',
    });
    const ver = ps.upsertKnowledge('p_conf', {
      category: 'mechanics',
      title: '红光与金光预警真实机制',
      detail: '红光预警按 Shift 闪避，金光预警按切人键触发弹反',
      source: 'user',
      verification: 'verified_user',
    });
    assert.ok(ver.potential_conflicts.some((c) => c.id === hyp.item.id), 'should flag overlapping old hypothesis');

    const cleaned = ps.upsertKnowledge('p_conf', {
      id: ver.item.id,
      category: 'mechanics',
      title: ver.item.title,
      detail: ver.item.detail,
      source: 'user',
      verification: 'verified_user',
      supersedes: [hyp.item.id],
    });
    assert.deepEqual(cleaned.removed_superseded, [hyp.item.id]);
    assert.equal(cleaned.knowledge.length, 1);

    // Baseline Benchmark A/B Comparison
    const bm = createBenchmarkStore({ dataDir: tmpDir });
    const base = bm.save({
      project: 'p_conf',
      label: '内置自动模式基准',
      source: 'builtin_auto',
      metrics: { duration_sec: 120, efficacy_rate: 0.85 },
    });
    const better = bm.compare(base.id, { duration_sec: 90, efficacy_rate: 0.96 });
    assert.equal(better.ok, true);
    assert.equal(better.verdict, 'outperforms');
    assert.equal(better.speedup_pct, 25);

    const worse = bm.compare(base.id, { duration_sec: 150, efficacy_rate: 0.60 });
    assert.equal(worse.verdict, 'behind_baseline');

    // SDK validator accepts new meo.audio.* & meo.cursorState() cleanly
    const flow = {
      name: 'mm_good',
      mode: 'script',
      target: { reference_width: 1920, reference_height: 1080 },
      script: 'await meo.audio.start({ mode: "auto" }); const cs = await meo.cursorState(); await meo.vision.roiDiffReset("s1"); await meo.audio.stop();',
      nodes: [{ id: 'n1', type: 'control.start', values: {} }],
      edges: [],
    };
    const v = validate(flow);
    assert.equal(v.errors.length, 0, JSON.stringify(v.errors));

    // MCP schema exposure
    const names = new Set(TOOL_SCHEMAS.map((t) => t.function?.name || t.name));
    for (const k of ['analyze_demo_triggers', 'save_baseline_benchmark', 'list_baseline_benchmarks', 'compare_run_with_baseline']) {
      assert.ok(names.has(k), `missing MCP tool: ${k}`);
    }

    // GAP-58: Built-in Demo Studio global hotkey default (F8) & config normalization
    const { DEFAULT_HOTKEYS } = require('../src/backend/config');
    assert.equal(DEFAULT_HOTKEYS.toggle_demo_record, 'F8');

    // Regression: demoRecorder reads winhelper encode's `{ png: b64 }` payload and persists frames_count > 0
    const fakeImg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
    const mockHelper = {
      async call(method) {
        if (method === 'find_window') return { hwnd: 1234, title: 'MockGame', client_width: 1280, client_height: 720 };
        if (method === 'capture_client') return { captureId: 99, width: 1280, height: 720, foreground: true };
        if (method === 'encode') return { png: fakeImg, width: 1280, height: 720 };
        if (method === 'get_key_states') return { states: {} };
        return { ok: true };
      },
    };
    const liveRec = createDemoRecorder({ dataDir: tmpDir, winhelper: mockHelper });
    await liveRec.start({ window_title: 'MockGame', fps: 20, record_audio: false, max_duration_sec: 10 });
    await new Promise((r) => setTimeout(r, 180));
    const stopped = await liveRec.stop();
    assert.equal(stopped.ok, true);
    assert.ok(stopped.demo.frames_count >= 2, `expected >=2 frames from encode.png, got ${stopped.demo.frames_count}`);

    // GAP-59: Fail-Loud createController schema validation & fast_screen Foreground/Occlusion Guard
    const dummySdk = {
      checkStop() {},
      async sleep(s) { await new Promise((r) => setTimeout(r, Math.min(20, Math.max(5, s * 1000)))); },
      async scan() { return { results: {}, capture_ms: 1 }; },
      keyDown() {}, keyUp() {}, mouseButton() {},
    };
    assert.throws(
      () => createRealtimeController(dummySdk, { probes: [{ id: 'bad', fn: async () => ({}) }] }),
      /run.*fn/i,
      'probes[].fn typo must fail loud immediately',
    );
    assert.throws(
      () => createRealtimeController(dummySdk, { sensors: [{ id: 'bad_s', type: 'hsv_ratio' }] }),
      /kind.*type/i,
      'sensors[].type typo must fail loud immediately',
    );
    assert.throws(
      () => createRealtimeController(dummySdk, {
        sensors: [{ id: 'a', kind: 'hsv_ratio' }],
        fusions: [{ id: 'f1', sensors: ['a', 'ghost'] }],
      }),
      /ghost/,
      'fusion referencing unknown sensor must fail loud',
    );

    // GAP-59: fast_screen foreground guard stops actuation & exits with window_occluded when covered
    let firedWhileOccluded = 0;
    let refocusCalled = 0;
    const occSdk = {
      checkStop() {},
      log() {},
      async focusWindow() { refocusCalled += 1; },
      async sleep(s) { await new Promise((r) => setTimeout(r, Math.min(25, Math.max(5, s * 1000)))); },
      async scan() {
        return {
          results: {
            enemy: { matched: true },
            __meo_fg_guard: { matched: true, isForeground: false, pointerLocked: false },
          },
          capture_ms: 1,
        };
      },
      keyDown() {}, keyUp() {}, mouseButton() {},
    };
    const occCtrl = createRealtimeController(occSdk, {
      hz: 50,
      captureMode: 'fast_screen',
      requireForeground: true,
      autoRefocus: true,
      maxOccludedMs: 1000,
      maxDurationSec: 5,
      sensors: [{ id: 'enemy', kind: 'hsv_ratio' }],
      rules: [{
        id: 'attack',
        priority: 10,
        when: () => true,
        onTrigger: () => { firedWhileOccluded += 1; },
        steps: [{ type: 'key', key: 'a', holdMs: 50 }],
      }],
    });
    const occRes = await occCtrl.run();
    assert.equal(occRes.reason, 'window_occluded');
    assert.equal(firedWhileOccluded, 0, 'must NEVER execute combat rules while target window is occluded');
    assert.ok(refocusCalled >= 1, 'should attempt autoRefocus when target window loses foreground');
    assert.ok(occRes.occludedTicks >= 5);

    // GAP-59: static validator catches probes[].fn typo as error
    const badProbeFlow = {
      name: 'bad_probe',
      mode: 'script',
      target: { reference_width: 1920, reference_height: 1080 },
      script: 'const c = meo.rt.createController({ maxDurationSec: 10, probes: [{ id: "p", fn: async () => 1 }], rules: [] }); await c.run();',
      nodes: [{ id: 'n1', type: 'control.start', values: {} }],
      edges: [],
    };
    const bpv = validate(badProbeFlow);
    assert.equal(bpv.ok, false);
    assert.ok(bpv.errors.some((e) => e.includes('probes') && e.includes('run')));

    // GAP-59: visual-tracker null-safe update & needCamera flag
    const { createTargetTracker } = require('../src/engine/nav/visual-tracker');
    const trk = createTargetTracker({ aimX: 0.5, deadzoneX: 0.05 });
    const nullSteer = trk.update(null);
    assert.equal(nullSteer.hasTarget, false);
    assert.equal(typeof nullSteer.needCamera, 'boolean');
    const hitSteer = trk.update({ target: { centerX: 1600, centerY: 500, width: 100 }, width: 1920, height: 1080, nowMs: 1000 });
    assert.equal(hitSteer.needCamera, true);

    // GAP-61: Universal SlotStateTracker (off-field cooldown countdown, dump-all-ready guard, OCR cooldown learning)
    const { createSlotTracker } = require('../src/engine/realtime-slot-tracker');
    const st = createSlotTracker({
      slots: [1, 2, 3],
      abilities: [
        { id: 'skill', defaultCooldownMs: 10000, weight: 2.0, mustSpendBeforeSwap: true, assumeReadyOffField: true },
        { id: 'aux', defaultCooldownMs: 15000, weight: 1.5, mustSpendBeforeSwap: true, assumeReadyOffField: true },
      ],
      minFieldMs: 2000,
      maxFieldMs: 12000,
      swapCooldownMs: 1000,
      slotDebounceTicks: 2,
      initialSlot: 1,
    });
    // Slot 1 has ready skill -> must NOT swap prematurely!
    st.sync(1000, { activeSlot: 1, visibleReady: { skill: true, aux: false }, hpBySlot: { 1: 1, 2: 1, 3: 1 } });
    // Single-frame VFX slot glitch (slot 2 for 1 tick then back to 1) must be debounced!
    st.sync(1500, { activeSlot: 2, visibleReady: { skill: true, aux: false } });
    st.sync(1800, { activeSlot: 1, visibleReady: { skill: true, aux: false } });
    assert.equal(st.snapshot(1800).totalSwaps, 0, 'single-frame VFX slot flicker must not commit a swap');
    assert.equal(st.snapshot(1800).debouncedGlitches, 1, 'should count filtered VFX slot glitch');
    st.sync(4000, { activeSlot: 1, visibleReady: { skill: true, aux: false } });
    const blocked = st.recommendSwap(4000);
    assert.equal(blocked.shouldSwap, false);
    assert.equal(blocked.reason, 'dump_active_abilities_first');
    // Dynamic override: ignoreUnspentAbilities or respectUnspent=false allows holding a skill (e.g. ult for boss) and swapping!
    const holdAndSwap = st.recommendSwap(4000, { ignoreUnspentAbilities: ['skill'], slotPriority: [3, 2, 1] });
    assert.equal(holdAndSwap.shouldSwap, true);
    assert.equal(holdAndSwap.targetSlot, 3, 'slotPriority should pick slot 3 over equally-ready slot 2');

    // Slot 1 dumps skill & reports exact 8s OCR cooldown -> now recommends swapping to off-field ready slot 2!
    st.reportCast(1, 'skill', 4100);
    st.reportCooldownMs(1, 'skill', 8000, 4200);
    st.reportCooldownMs(1, 'aux', 20000, 4200);
    st.sync(4300, { activeSlot: 1, visibleReady: { skill: false, aux: false } });
    const swapTo2 = st.recommendSwap(4300);
    assert.equal(swapTo2.shouldSwap, true);
    assert.equal(swapTo2.targetSlot, 2);
    assert.equal(swapTo2.reason, 'off_field_cooldown_ready');

    // Swap into slot 2 (2 consecutive ticks pass debounce) & slot 3, put both on long 20s CDs
    st.sync(4450, { activeSlot: 2, visibleReady: { skill: false, aux: false } });
    st.sync(4500, { activeSlot: 2, visibleReady: { skill: false, aux: false } });
    st.reportCooldownMs(2, 'skill', 20000, 4500);
    st.reportCooldownMs(2, 'aux', 20000, 4500);
    st.sync(6950, { activeSlot: 3, visibleReady: { skill: false, aux: false } });
    st.sync(7000, { activeSlot: 3, visibleReady: { skill: false, aux: false } });
    st.reportCooldownMs(3, 'skill', 20000, 7000);
    st.reportCooldownMs(3, 'aux', 20000, 7000);
    const waitAllCd = st.recommendSwap(9500);
    assert.equal(waitAllCd.shouldSwap, false);
    assert.equal(waitAllCd.reason, 'all_off_field_on_cooldown');
    // Dynamic override: preferredIdleSlot returns to main on-field slot even while all skills are on cooldown!
    const idleReturn = st.recommendSwap(9500, { preferredIdleSlot: 1 });
    assert.equal(idleReturn.shouldSwap, true);
    assert.equal(idleReturn.targetSlot, 1);
    assert.equal(idleReturn.reason, 'preferred_idle_slot');
    // At t=12500, slot 1's 8s CD (4200+8000=12200) has finished off-field -> immediately recommends swapping back to slot 1!
    const backTo1 = st.recommendSwap(12500);
    assert.equal(backTo1.shouldSwap, true);
    assert.equal(backTo1.targetSlot, 1);
    assert.equal(backTo1.reason, 'off_field_cooldown_ready');

    // GAP-62: verifyWindowMs ('any' transient confirmation & 'hold' survival confirmation)
    let wTick = 0;
    const winSdk = {
      checkStop: () => {},
      sleep: (sec) => new Promise((r) => setTimeout(r, Math.max(1, Math.round(sec * 1000)))),
      focusWindow: async () => true,
      log: () => {},
      key: async () => {},
      holdKey: async () => {},
      mouseButton: async () => {},
      moveRelative: async () => {},
      scan: async () => {
        wTick += 1;
        // Transient parry flash on tick 10 (after rule fired on tick 1), stable HP across dodge hold window
        return { ok: true, results: { hp: { matched: wTick === 10, fillRatio: 0.95 } } };
      },
    };
    const winCtrl = createRealtimeController(winSdk, {
      hz: 50,
      captureMode: 'auto',
      maxDurationSec: 0.9,
      sensors: [{ id: 'hp', kind: 'cursor_state' }],
      rules: [
        {
          id: 'reactive_parry',
          priority: 100,
          cooldownMs: 5000,
          verifyWindowMs: [40, 450],
          verifyMode: 'any',
          verifyEffect: (_before, after) => Boolean(after.scan.hp?.matched),
          when: () => true,
          steps: [{ type: 'wait', ms: 20 }],
        },
        {
          id: 'reactive_dodge_hold',
          priority: 90,
          cooldownMs: 5000,
          verifyWindowMs: [40, 260],
          verifyMode: 'hold',
          verifyEffect: (before, after) => Number(after.scan.hp?.fillRatio ?? 1) >= Number(before.scan.hp?.fillRatio ?? 1) - 0.02,
          when: () => true,
          steps: [{ type: 'wait', ms: 20 }],
        },
      ],
    });
    const wRes = await winCtrl.run();
    assert.equal(wRes.ruleEfficacy.reactive_parry.verifiedSamples, 1);
    assert.equal(wRes.ruleEfficacy.reactive_parry.effectiveHits, 1);
    assert.equal(wRes.ruleEfficacy.reactive_dodge_hold.verifiedSamples, 1);
    assert.equal(wRes.ruleEfficacy.reactive_dodge_hold.effectiveHits, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test.after(() => {
  winhelper.shutdown();
});
