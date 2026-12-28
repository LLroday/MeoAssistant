import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  getEngineGuide,
  getSdkDoc,
  listRecipes,
  getRecipe,
  suggestSdkSymbol,
} = require('../src/shared/sdk-registry');
const { validate } = require('../src/shared/validation');
const { NODE_TYPES } = require('../src/shared/nodes');
const { inferFlowMinEngineVersion } = require('../src/backend/bundles');
const { TOOL_SCHEMAS, MUTATING } = require('../src/backend/tools/schemas');
const { createToolkit } = require('../src/backend/tools');
const { getToolRisk, TOOL_GROUPS } = require('../src/backend/agent-tools');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { runSentinelGroup } = require('../src/engine/sentinel');
const { createAutoTaskManager } = require('../src/backend/auto-tasks');
const { createStorage } = require('../src/backend/storage');

test('v1.2 No-Dark-Features: guide, rich SDK docs, hallucination hints, and valid recipes', () => {
  const guide = getEngineGuide('v1_2_universal_parity');
  assert.equal(guide.ok, true);
  assert.ok(guide.section.content.includes('meo.vision.runPipeline'));
  assert.ok(guide.section.content.includes('meo.rt.runSentinelGroup'));
  assert.ok(guide.section.content.includes('meo.ui.controlAction'));
  assert.ok(guide.section.content.includes('vision.ui_control_action'));
  assert.ok(guide.section.content.includes('wgc'));
  assert.ok(guide.section.content.includes('screencast'));
  assert.ok(guide.section.content.includes('profiles'));

  for (const sym of [
    'meo.vision.runPipeline',
    'meo.vision.matchTemplates',
    'meo.require',
    'meo.rt.runSentinelGroup',
    'meo.audio.setProcessMute',
    'meo.ui.controlAction',
  ]) {
    const doc = getSdkDoc(sym);
    assert.equal(doc.ok, true, sym);
    assert.ok(doc.item.gotchas && doc.item.gotchas.length > 10, `${sym} must document gotchas`);
  }
  const pipeDoc = getSdkDoc('meo.vision.runPipeline');
  const paramText = pipeDoc.item.params.map((p) => p.desc).join('\n');
  for (const kw of ['rgb_range', 'hsv_range', 'ring_mask', 'profile_1d', 'color_rects', 'text_on_white']) {
    assert.ok(paramText.includes(kw), `runPipeline doc must mention ${kw}`);
  }

  assert.ok(suggestSdkSymbol('pipeline').includes('runPipeline'));
  assert.ok(suggestSdkSymbol('clickControl').includes('controlAction'));

  const list = listRecipes('pipeline');
  assert.ok(list.recipes.some((r) => r.id === 'vision_pipeline_and_batch_match'));
  const sentinelList = listRecipes('sentinel');
  assert.ok(sentinelList.recipes.some((r) => r.id === 'sentinel_companion_group'));

  for (const rid of ['vision_pipeline_and_batch_match', 'sentinel_companion_group']) {
    const rec = getRecipe(rid);
    assert.equal(rec.ok, true, rid);
    const v = validate(rec.recipe.flow);
    assert.deepEqual(v.errors, [], `recipe ${rid} must validate with 0 errors: ${v.errors.join('; ')}`);
  }
});

test('v1.2 validate_flow catches weak-Agent typos for GAP-141/143/145 and capture_mode', () => {
  const mkScript = (script, settings = {}) => ({
    id: 'f_lint', name: 'Lint', mode: 'script', script,
    target: { window_title: 'TargetApp' }, settings,
  });

  // 1. runPipeline output typo & invalid op / head.kind
  const vPipe = validate(mkScript('await meo.vision.runPipeline({ ops: [{ op: "ringMask" }], output: { kind: "mask_ratio" } });'));
  assert.ok(vPipe.errors.some((e) => e.includes('head') && e.includes('output')), JSON.stringify(vPipe.errors));
  assert.ok(vPipe.errors.some((e) => e.includes('ringMask')), JSON.stringify(vPipe.errors));

  const vHead = validate(mkScript('await meo.vision.runPipeline({ head: { kind: "bogus_head" } });'));
  assert.ok(vHead.errors.some((e) => e.includes('bogus_head')), JSON.stringify(vHead.errors));

  // 2. runSentinelGroup missing triggers & onTrigger typo
  const vSent = validate(mkScript('await meo.rt.runSentinelGroup({ hz: 10 });'));
  assert.ok(vSent.errors.some((e) => e.includes('triggers')), JSON.stringify(vSent.errors));

  const vSentTypo = validate(mkScript('await meo.rt.runSentinelGroup({ triggers: [{ id: "a", onTrigger: async () => {} }] });'));
  assert.ok(vSentTypo.errors.some((e) => e.includes('onTrigger')), JSON.stringify(vSentTypo.errors));

  // 3. ui.controlAction invalid action suggestion & missing fields
  const vUiAct = validate(mkScript('await meo.ui.controlAction({ action: "click", name: "OK" });'));
  assert.ok(vUiAct.errors.some((e) => e.includes('invoke')), JSON.stringify(vUiAct.errors));

  const vUiSel = validate(mkScript('await meo.ui.controlAction({ action: "select_item", controlType: "ComboBox" });'));
  assert.ok(vUiSel.errors.some((e) => e.includes('index 或 value')), JSON.stringify(vUiSel.errors));

  const vUiNoSel = validate(mkScript('await meo.ui.controlAction({ action: "invoke" });'));
  assert.ok(vUiNoSel.errors.some((e) => e.includes('automationId')), JSON.stringify(vUiNoSel.errors));

  // 4. settings.capture_mode validation
  const vBadCap = validate(mkScript('meo.log("hi");', { capture_mode: 'invalid_cap' }));
  assert.ok(vBadCap.errors.some((e) => e.includes('capture_mode')), JSON.stringify(vBadCap.errors));
  for (const goodCap of ['auto', 'fast_screen', 'wgc', 'wgc_hdr', 'screencast']) {
    const vGood = validate(mkScript('meo.log("hi");', { capture_mode: goodCap }));
    assert.deepEqual(vGood.errors, [], goodCap);
  }
});

test('v1.2 blueprint node vision.ui_control_action validates, bumps min_engine_version, and executes', async () => {
  assert.ok(NODE_TYPES['vision.ui_control_action'], 'vision.ui_control_action must exist in NODE_TYPES');

  const flow = {
    id: 'f_bp_uia',
    name: 'BP UIA Action',
    mode: 'blueprint',
    target: { window_title: 'TargetDialog' },
    settings: { execution_mode: 'local', input_mode: 'foreground' },
    nodes: [
      { id: 'n_start', type: 'control.start', values: {} },
      {
        id: 'n_act',
        type: 'vision.ui_control_action',
        values: { action: 'select_item', controlType: 'ComboBox', value: 'beta', includeChildDialogs: true },
      },
    ],
    edges: [{ id: 'e1', source: 'n_start', sourceHandle: 'out', target: 'n_act', targetHandle: 'in' }],
  };

  const validRes = validate(flow);
  assert.deepEqual(validRes.errors, [], JSON.stringify(validRes.errors));
  assert.equal(inferFlowMinEngineVersion(flow), '1.2.0');

  // Invalid in CDP mode
  const cdpBad = validate({ ...flow, settings: { execution_mode: 'local', input_mode: 'cdp' } });
  assert.ok(cdpBad.errors.some((e) => e.includes('非 CDP')));

  // Execute with mocked host.uiControlAction
  let received = null;
  const host = {
    findWindow: async () => ({ hwnd: 4242, pid: 99, title: 'TargetDialog', client_width: 800, client_height: 600, client_x: 0, client_y: 0 }),
    windowInfo: async () => ({ hwnd: 4242, pid: 99, title: 'TargetDialog', client_width: 800, client_height: 600, client_x: 0, client_y: 0 }),
    uiControlAction: async (args) => {
      received = args;
      return { ok: true, found: true, action: args.action, selectedIndex: 1, selectedValue: 'beta', items: ['alpha', 'beta'], method: 'win32_combobox', matchCount: 1 };
    },
  };
  const runtime = new RunRuntime({ runId: 'run_bp_1', flow, host, dryRun: false, executionMode: 'local', settings: {} });
  const executor = new Executor(runtime, host);
  await executor.runFlow(flow);
  assert.equal(received?.hwnd, 4242);
  assert.equal(received?.action, 'select_item');
  assert.equal(received?.value, 'beta');
  assert.equal(received?.includeChildDialogs, true);
});

test('v1.2 MCP tools ui_control_action, toggle_sentinel_trigger, set_auto_task_profile registered and runnable', async (t) => {
  const names = new Set(TOOL_SCHEMAS.map((s) => s.function.name));
  for (const toolName of ['ui_control_action', 'toggle_sentinel_trigger', 'set_auto_task_profile']) {
    assert.ok(names.has(toolName), `${toolName} must be in TOOL_SCHEMAS`);
    assert.ok(MUTATING.has(toolName), `${toolName} must be in MUTATING`);
  }
  assert.ok(TOOL_GROUPS.explore_vision.tools.includes('ui_control_action'));
  assert.ok(TOOL_GROUPS.live_run.tools.includes('toggle_sentinel_trigger'));
  assert.ok(TOOL_GROUPS.auto_tasks.tools.includes('set_auto_task_profile'));
  assert.equal(getToolRisk('ui_control_action', {}), 'live_exec');
  assert.equal(getToolRisk('toggle_sentinel_trigger', {}), 'live_exec');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-v12-tools-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const storage = createStorage(tmpDir);
  let toggled = null;
  const runner = {
    toggleSentinelTrigger: (runId, triggerId, enabled) => {
      toggled = { runId, triggerId, enabled };
      return { ok: true, run_id: runId, trigger_id: triggerId, enabled };
    },
  };
  const autoTaskManager = createAutoTaskManager({ dataDir: tmpDir, storage, runner, autoStartTick: false });
  t.after(() => autoTaskManager.shutdown());

  const task = autoTaskManager.create({
    name: 'Tool Profile Test',
    steps: [{ id: 's1', type: 'delay', delay_seconds: 1 }],
    profiles: [{ id: 'p_alt', name: 'Alt', step_overrides: { s1: { enabled: false } } }],
  });

  const toolkit = createToolkit({ storage, runner, autoTaskManager });
  const rTog = await toolkit.runTool('toggle_sentinel_trigger', { run_id: 'run_1', trigger_id: 'watch_a', enabled: false });
  assert.equal(rTog.ok, true);
  assert.deepEqual(toggled, { runId: 'run_1', triggerId: 'watch_a', enabled: false });

  const rProf = await toolkit.runTool('set_auto_task_profile', { task_id: task.id, profile_id: 'p_alt' });
  assert.equal(rProf.ok, true);
  assert.equal(rProf.active_profile, 'p_alt');
});

test('v1.2 sentinel publishes sentinel._triggers to shared vars and syncs ctrl.setEnabled with live var overrides', async () => {
  const vars = {};
  const sdk = {
    checkStop: () => {},
    sleep: async () => {},
    releaseAllKeys: async () => {},
    getVar: (k, def = null) => (Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : def),
    setVar: (k, v) => { vars[k] = v; return v; },
  };
  let seenMetaDuringRun = null;
  let fires = 0;
  await runSentinelGroup(sdk, {
    hz: 40,
    maxTicks: 4,
    humanYieldMs: 0,
    onTick: (frame, ctrl) => {
      if (frame.tick === 1) {
        seenMetaDuringRun = vars['sentinel._triggers'];
        ctrl.setEnabled('t1', false);
        assert.equal(vars['sentinel.t1.enabled'], false, 'ctrl.setEnabled must update shared var');
      } else if (frame.tick === 2) {
        // Simulate external UI/REST/MCP toggle turning it back on
        vars['sentinel.t1.enabled'] = true;
      }
    },
    triggers: [
      {
        id: 't1',
        name: 'Watcher One',
        priority: 60,
        shouldTrigger: () => true,
        run: async () => { fires += 1; },
      },
    ],
  });
  assert.ok(Array.isArray(seenMetaDuringRun) && seenMetaDuringRun.length === 1);
  assert.equal(seenMetaDuringRun[0].id, 't1');
  assert.equal(seenMetaDuringRun[0].name, 'Watcher One');
  assert.ok(fires >= 1, 'external var toggle must re-enable trigger after ctrl.setEnabled(false)');
  assert.deepEqual(vars['sentinel._triggers'], [], 'sentinel._triggers must be cleared on exit');
});
