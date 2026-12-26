import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createProjectStore } = require('../src/backend/projects');
const { createRealtimeController } = require('../src/engine/realtime-controller');
const { createDemoRecorder } = require('../src/backend/demo-recorder');
const winhelper = require('../src/engine/winhelper');
const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas');
const { getEngineGuide } = require('../src/shared/sdk-registry');

test('GAP-49 Project Knowledge: verification levels, evidence, mechanics/strategy categories, and filtering', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo_gap49_'));
  try {
    const store = createProjectStore(tmpDir);
    const proj = store.create({ id: 'demo_app', name: 'Demo App', kind: 'app' });
    assert.equal(proj.id, 'demo_app');

    // User source defaults to verified_user; agent source defaults to hypothesis
    const r1 = store.upsertKnowledge('demo_app', {
      category: 'mechanics',
      title: 'Hold button charges bar',
      detail: 'Holding primary input charges gauge to 100%',
      source: 'user',
    });
    assert.equal(r1.item.verification, 'verified_user');
    assert.equal(r1.item.category, 'mechanics');

    const r2 = store.upsertKnowledge('demo_app', {
      category: 'strategy',
      title: 'Unverified key guess',
      detail: 'Maybe key X triggers bonus',
      source: 'agent',
    });
    assert.equal(r2.item.verification, 'hypothesis');

    const r3 = store.upsertKnowledge('demo_app', {
      category: 'controls',
      title: 'Key E triggers skill cooldown',
      detail: 'Confirmed by causal probe',
      source: 'probe',
      verification: 'verified_probe',
      evidence: 'probe_action_effect peak_full_mean_diff=14.2',
    });
    assert.equal(r3.item.verification, 'verified_probe');
    assert.equal(r3.item.evidence, 'probe_action_effect peak_full_mean_diff=14.2');

    const onlyHyp = store.listKnowledge('demo_app', { verification: 'hypothesis' });
    assert.equal(onlyHyp.length, 1);
    assert.equal(onlyHyp[0].title, 'Unverified key guess');

    const onlyMech = store.listKnowledge('demo_app', { category: 'mechanics' });
    assert.equal(onlyMech.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GAP-50 RealtimeController: rule efficacy verification & maturity audit flags dead/heuristic rules', async () => {
  let tick = 0;
  let skillReady = true;
  let cooldownUntilTick = 0;

  const mockSdk = {
    checkStop: () => {},
    sleep: async () => new Promise((r) => setTimeout(r, 15)),
    scan: async () => {
      tick += 1;
      if (tick >= cooldownUntilTick) skillReady = true;
      return {
        capture_ms: 2,
        total_ms: 3,
        width: 1920,
        height: 1080,
        results: {
          __meo_fg_guard: { matched: true, isForeground: true },
          skill_ready: { matched: skillReady, fillRatio: skillReady ? 1 : 0 },
          fake_cue: { matched: true, ratio: 0.2 },
        },
      };
    },
    key: async (k) => {
      if (k === 'e') {
        skillReady = false;
        cooldownUntilTick = tick + 4;
      }
      // key 'z' does nothing -> simulates an invalid/dead key
    },
    mouseButton: async () => {},
    click: async () => {},
    moveRelative: async () => {},
    combo: async () => {},
  };

  const ctrl = createRealtimeController(mockSdk, {
    hz: 50,
    maxTicks: 18,
    maxDurationSec: 5,
    sensors: [
      { id: 'skill_ready', kind: 'bar_fill' },
      { id: 'fake_cue', kind: 'hsv_ratio' },
    ],
    rules: [
      {
        id: 'verified_skill_e',
        priority: 80,
        cooldownMs: 30,
        confidence: 'verified',
        verifyAfterMs: 30,
        when: (s) => Boolean(s.scan.skill_ready?.matched),
        verifyEffect: (before, after) => Boolean(before.scan.skill_ready?.matched && !after.scan.skill_ready?.matched),
        steps: [{ type: 'key', key: 'e', holdMs: 10 }],
      },
      {
        id: 'dead_heuristic_key',
        priority: 40,
        cooldownMs: 30,
        confidence: 'heuristic',
        verifyAfterMs: 30,
        when: (s) => Boolean(s.scan.fake_cue?.matched),
        verifyEffect: (before, after) => Boolean(!after.scan.fake_cue?.matched), // never flips -> 0% effective
        steps: [{ type: 'key', key: 'z', holdMs: 10 }],
      },
    ],
  });

  const stats = await ctrl.run();
  assert.equal(stats.ok, true);
  assert.ok(stats.ruleEfficacy.verified_skill_e.verifiedSamples >= 2);
  assert.equal(stats.ruleEfficacy.verified_skill_e.efficacyRate, 1);
  assert.ok(stats.ruleEfficacy.dead_heuristic_key.verifiedSamples >= 2);
  assert.equal(stats.ruleEfficacy.dead_heuristic_key.efficacyRate, 0);
  assert.ok(stats.maturity.lowEfficacyRules.some((r) => r.id === 'dead_heuristic_key'));
  assert.ok(stats.maturity.heuristicRules.includes('dead_heuristic_key'));
  assert.ok(stats.maturity.verifiedRules.includes('verified_skill_e'));
});

test('GAP-51 & GAP-52 DemoRecorder offline sensor Precision/Recall evaluation + MCP & Guide exposure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo_gap52_'));
  try {
    const rec = createDemoRecorder({ dataDir: tmpDir, winhelper });
    const demoId = 'demo_synthetic_eval';
    const demoDir = path.join(rec.demosRoot, demoId);
    const framesDir = path.join(demoDir, 'frames');
    fs.mkdirSync(framesDir, { recursive: true });

    // Generate 8 synthetic 160x120 frames:
    // Frames 2 & 6 have a bright gold alert patch (true positives before human 'shift' at t=260ms & t=660ms);
    // Frame 4 has a stray gold patch with no human 'shift' (false positive);
    // All other frames are dark blue background (true negatives).
    const ps = `
Add-Type -AssemblyName System.Drawing
$dir = '${framesDir.replace(/\\/g, '\\\\')}'
for ($i = 0; $i -lt 8; $i++) {
  $bmp = New-Object System.Drawing.Bitmap 160, 120
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::FromArgb(20, 30, 50))
  if ($i -eq 2 -or $i -eq 4 -or $i -eq 6) {
    $b = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(250, 220, 40))
    $g.FillRectangle($b, 40, 30, 80, 60)
    $b.Dispose()
  }
  $bmp.Save((Join-Path $dir ("f_{0:D4}.png" -f $i)), [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}
`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });

    const manifest = {
      schema_version: 1,
      id: demoId,
      name: 'Synthetic Alert Eval',
      project: 'demo_app',
      window_title: 'Synthetic',
      reference_width: 160,
      reference_height: 120,
      fps: 10,
      duration_ms: 800,
      frames_count: 8,
      events_count: 2,
      key_summary: { shift: 2 },
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      frames: Array.from({ length: 8 }, (_, idx) => ({
        idx,
        t_ms: idx * 100,
        file: `frames/f_${String(idx).padStart(4, '0')}.png`,
      })),
      events: [
        { idx: 0, key: 'shift', t_ms: 260, hold_ms: 50, pre_frame: 2, at_frame: 3, post_frame: 3 },
        { idx: 1, key: 'shift', t_ms: 660, hold_ms: 50, pre_frame: 6, at_frame: 7, post_frame: 7 },
      ],
    };
    fs.writeFileSync(path.join(demoDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    const listed = rec.listDemos({ project: 'demo_app' });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, demoId);

    const detail = rec.getDemo(demoId, { include_event_frames: true, event_indices: [0], max_frames: 3 });
    assert.equal(detail.event_keyframes.length, 1);
    assert.ok(detail.event_keyframes[0].frames.pre_frame.image_base64.length > 50);

    const evalRes = await rec.evaluateSensors(demoId, {
      positive_keys: ['shift'],
      pre_window_ms: 80,
      post_window_ms: 0,
      sensors: [
        { id: 'gold_alert', kind: 'hsv_ratio', region: '20,20,120,80', hMin: 35, hMax: 65, sMin: 50, vMin: 70, minRatio: 0.2 },
      ],
    });
    assert.equal(evalRes.ok, true);
    assert.equal(evalRes.evaluated_frames, 8);
    const sRep = evalRes.sensors[0];
    assert.equal(sRep.classification.tp, 2);
    assert.equal(sRep.classification.fp, 1);
    assert.equal(sRep.classification.fn, 0);
    assert.equal(sRep.classification.event_recall, 1);
    assert.equal(sRep.classification.sample_false_positives.length, 1);
    assert.equal(sRep.classification.sample_false_positives[0].frame_idx, 4);

    // Discoverability checks for GAP-51/52 MCP tools & lightweight evidence guide
    const names = new Set(TOOL_SCHEMAS.map((t) => t.function?.name || t.name));
    for (const reqTool of [
      'probe_action_effect',
      'start_demo_recording',
      'stop_demo_recording',
      'get_demo_recording_status',
      'list_demo_recordings',
      'get_demo_recording',
      'evaluate_sensors_on_demo',
    ]) {
      assert.ok(names.has(reqTool), `missing MCP tool schema: ${reqTool}`);
    }
    const guide = getEngineGuide('evidence_and_iteration');
    assert.equal(guide.ok, true);
    assert.ok(JSON.stringify(guide).includes('probe_action_effect'));
    assert.ok(JSON.stringify(guide).includes('evaluate_sensors_on_demo'));
  } finally {
    winhelper.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
