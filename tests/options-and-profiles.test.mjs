import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { assetThumbnailUrl, normalizePriorityList, normalizeStrategyList } = require('../src/shared/options');
const { createAutoTaskManager, resolveTaskWithProfile } = require('../src/backend/auto-tasks');
const { exportBundle } = require('../src/backend/bundles');
const { createStorage } = require('../src/backend/storage');

test('GAP-146 option thumbnail URL sanitization and asset preservation in list normalizers', () => {
  assert.equal(assetThumbnailUrl('target_alpha.png'), '/media/assets/target_alpha.png');
  assert.equal(assetThumbnailUrl('图标_1.webp'), `/media/assets/${encodeURIComponent('图标_1.webp')}`);
  assert.equal(assetThumbnailUrl('invalid space.png'), '');
  assert.equal(assetThumbnailUrl('../escape.png'), '');
  assert.equal(assetThumbnailUrl('sub/dir.png'), '');
  assert.equal(assetThumbnailUrl('https://evil.test/x.png'), '');
  assert.equal(assetThumbnailUrl(''), '');

  const pl = normalizePriorityList([{ id: 'p1', name: 'Slot A', asset: 'slot_a.png' }]);
  assert.equal(pl[0].asset, 'slot_a.png');

  const sl = normalizeStrategyList([{ id: 's1', name: 'Strategy A', asset: 'strat_a.png' }]);
  assert.equal(sl[0].asset, 'strat_a.png');
});

test('GAP-146 AutoTask multi-profile presets: validation, switching, preview, execution, duplication', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-profiles-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const runsLog = [];
  let seq = 0;
  const mockRunner = {
    start: async (flowId, opts) => {
      const runId = `run_${++seq}`;
      runsLog.push({ runId, flowId, opts });
      return { run_id: runId };
    },
    waitRun: async (runId) => ({ run_id: runId, status: 'success', acceptance: { status: 'unchecked' } }),
    stop: async () => true,
    getRun: () => null,
  };
  const storage = createStorage(tmpDir);
  await storage.saveFlow({
    id: 'flow_step_1',
    name: 'Step One Flow',
    mode: 'script',
    script: 'return {};',
    options: [
      { key: 'slot', type: 'select', default: 'a', choices: [{ value: 'a', label: 'A', asset: 'choice_a.png' }, { value: 'b', label: 'B', asset: 'choice_b.png' }] },
      { key: 'local_path', type: 'string', default: '' },
    ],
  });
  await storage.saveFlow({
    id: 'flow_step_2',
    name: 'Step Two Flow',
    mode: 'script',
    script: 'return {};',
    options: [{ key: 'mode', type: 'string', default: 'std' }],
  });

  const mgr = createAutoTaskManager({
    dataDir: tmpDir,
    runner: mockRunner,
    storage,
    autoStartTick: false,
  });
  t.after(() => mgr.shutdown());

  // Fail-Loud validation on malformed profiles
  assert.throws(() => mgr.create({
    name: 'Bad Profile',
    steps: [{ id: 's1', type: 'flow', flow_id: 'flow_step_1' }],
    profiles: [{ id: 'p1', name: '' }],
  }), /缺少 name/);

  assert.throws(() => mgr.create({
    name: 'Dup Profile',
    steps: [{ id: 's1', type: 'flow', flow_id: 'flow_step_1' }],
    profiles: [{ id: 'dup', name: 'A' }, { id: 'dup', name: 'B' }],
  }), /ID 重复/);

  const task = mgr.create({
    name: 'Multi-Profile Queue',
    steps: [
      { id: 'st_1', type: 'flow', flow_id: 'flow_step_1', repeat_count: 1, options: { slot: 'a' } },
      { id: 'st_2', type: 'flow', flow_id: 'flow_step_2', repeat_count: 1, options: { mode: 'std' } },
    ],
    profiles: [
      {
        id: 'prof_fast',
        name: 'Fast Preset',
        description: 'Skip step 2 and use slot b',
        step_overrides: {
          st_1: { options: { slot: 'b', local_path: 'C:\\Users\\Alice\\secret.txt' }, repeat_count: 2 },
          st_2: { enabled: false },
        },
      },
      {
        id: 'prof_alt',
        name: 'Alt Preset',
        step_overrides: {
          st_2: { options: { mode: 'turbo' } },
        },
      },
    ],
  });

  // Base preview: both steps enabled, slot=a
  const basePlan = await mgr.preview(task.id);
  assert.equal(basePlan.profile_id, '');
  assert.equal(basePlan.items.length, 2);
  assert.equal(basePlan.items[0].options.slot, 'a');
  assert.equal(basePlan.items[1].status, 'pending');

  // Explicit profile preview without mutating saved active_profile
  const fastPlan = await mgr.preview(task.id, { profile: 'prof_fast' });
  assert.equal(fastPlan.profile_id, 'prof_fast');
  assert.equal(fastPlan.profile_name, 'Fast Preset');
  assert.notEqual(fastPlan.fingerprint, basePlan.fingerprint);
  assert.equal(fastPlan.items.filter((x) => x.step_id === 'st_1').length, 2);
  assert.equal(fastPlan.items[0].options.slot, 'b');
  assert.equal(fastPlan.items.find((x) => x.step_id === 'st_2').status, 'disabled');

  // Unknown explicit profile must Fail-Loud
  await assert.rejects(() => mgr.preview(task.id, { profile: 'missing_prof' }), /找不到配置预设/);
  assert.throws(() => mgr.setActiveProfile(task.id, 'missing_prof'), /找不到配置预设/);

  // Switch active profile & verify run uses it
  const switched = mgr.setActiveProfile(task.id, 'prof_fast');
  assert.equal(switched.active_profile, 'prof_fast');

  const res = await mgr.launch(task.id, { wait: true });
  assert.equal(res.status, 'success');
  assert.equal(res.record.profile_id, 'prof_fast');
  assert.equal(res.record.profile_name, 'Fast Preset');
  assert.equal(runsLog.length, 2, 'st_1 repeats twice and st_2 is disabled in prof_fast');
  assert.equal(runsLog[0].opts.options.slot, 'b');

  // Explicit per-run profile override overrides active_profile cleanly
  runsLog.length = 0;
  const resAlt = await mgr.launch(task.id, { wait: true, profile: 'Alt Preset' });
  assert.equal(resAlt.status, 'success');
  assert.equal(resAlt.record.profile_id, 'prof_alt');
  assert.equal(runsLog.length, 2);
  assert.equal(runsLog[0].opts.options.slot, 'a');
  assert.equal(runsLog[1].opts.options.mode, 'turbo');

  // Duplication remaps step_overrides keys and active_profile ID
  const dup = mgr.duplicate(task.id, 'Cloned Queue');
  assert.notEqual(dup.steps[0].id, 'st_1');
  assert.ok(dup.active_profile && dup.active_profile !== 'prof_fast');
  const resolvedDup = resolveTaskWithProfile(dup);
  assert.equal(resolvedDup.profile?.name, 'Fast Preset');
  assert.equal(resolvedDup.task.steps[0].options.slot, 'b');
  assert.equal(resolvedDup.task.steps[0].repeat_count, 2);
  assert.equal(resolvedDup.task.steps[1].enabled, false);

  // Reset to base profile
  const reset = mgr.setActiveProfile(task.id, '');
  assert.equal(reset.active_profile, '');

  // Bundle export collects option choice thumbnail assets AND strips local paths in profiles
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(storage.ASSETS_DIR, 'choice_a.png'), pngBytes);
  fs.writeFileSync(path.join(storage.ASSETS_DIR, 'choice_b.png'), pngBytes);

  const exported = await exportBundle({
    storage,
    autoTaskManager: mgr,
    dataDir: tmpDir,
  }, {
    autoTaskIds: [task.id],
    privacyMode: 'standard',
    sanitize: true,
    stripLocalPaths: true,
  });
  const bundledAssets = (exported?.assets || []).map((a) => a.name);
  assert.ok(bundledAssets.includes('choice_a.png'), 'choice thumbnail asset must be bundled');
  assert.ok(bundledAssets.includes('choice_b.png'), 'choice thumbnail asset must be bundled');
  const exportedTask = (exported?.auto_tasks || []).find((x) => x.id === task.id);
  const exportedProf = exportedTask.profiles.find((p) => p.id === 'prof_fast');
  assert.equal(exportedProf.step_overrides.st_1.options.local_path, '', 'local paths inside profile step_overrides must be stripped on export');
});
