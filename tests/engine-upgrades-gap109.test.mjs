import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const { followBeacon } = require('../src/engine/nav/beacon-navigator');
const { navigateTo } = require('../src/engine/ui-navigator');
const { validateGraphStructure } = require('../src/shared/ui-graph-schema');
const { selectDropdown } = require('../src/engine/ui-dropdown');
const { readKeyHint, areConfusableKeys } = require('../src/engine/vision-key-hint');
const { runPipeline } = require('../src/engine/pipeline');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { validate: validateFlow } = require('../src/shared/validation');
const { VALID_MEO_SUB_PROPS, searchSdk } = require('../src/shared/sdk-registry');

test('GAP-109 followBeacon align_first + IBVS self-calibrates high mouse sensitivity in 1 turn and never walks while misaligned', async () => {
  // Simulate a 3D client whose real mouse sensitivity is 2.0 mousePx per 1 screenPx (much higher than default 6.5 ppd!)
  let beaconX = 1560; // +600px off center (centerX = 960)
  const keyLog = [];
  const turnLog = [];
  let walkedWhileMisaligned = false;
  let wHeld = false;
  let dist = 10;

  const sdk = {
    sleep: async () => {},
    checkStop: () => {},
    log: () => {},
    key: async (k, opts) => {
      const mode = typeof opts === 'object' ? opts.mode : opts;
      if (k === 'w') wHeld = mode === 'down';
      keyLog.push({ k, mode, beaconX });
    },
    moveRelative: async (dx) => {
      if (wHeld && Math.abs(beaconX - 960) > 135) walkedWhileMisaligned = true;
      turnLog.push(dx);
      // Real physics: 2.0 mousePx moves beaconX by -1 screenPx
      beaconX -= dx / 2.0;
    },
  };

  const res = await followBeacon(sdk, {
    steeringPolicy: 'align_first',
    centerX: 960,
    tickSec: 0.02,
    maxDurationSec: 5,
    findBeacon: async () => {
      if (wHeld) dist = Math.max(0, dist - 4);
      return { found: true, x: beaconX, y: 480 };
    },
    checkInterrupt: async () => {
      if (dist <= 2) return { stop: true, reason: 'arrived_target' };
      return null;
    },
  });

  assert.equal(res.reason, 'arrived_target');
  assert.equal(walkedWhileMisaligned, false, 'align_first must NEVER hold W while beacon is misaligned');
  assert.ok(res.screenGain.samples >= 1, `expected IBVS screenGain samples >= 1, got ${JSON.stringify(res.screenGain)}`);
  assert.ok(Math.abs(res.screenGain.pxPerScreenPx - 2.0) < 0.25, `expected measured screenGain ~2.0, got ${res.screenGain.pxPerScreenPx}`);
  assert.ok(res.ticks <= 10, `expected fast IBVS convergence <= 10 ticks, got ${res.ticks}`);
});

test('GAP-111 ui-navigator confirmFrames=2 rejects single-frame transient flicker during loading', async () => {
  // Sequence: start on menu -> click -> loading flicker hits target for 1 frame, drops back to unknown, then truly settles for 2 frames!
  const seq = ['menu', 'target', 'unknown', 'unknown', 'target', 'target'];
  let idx = 0;
  let clicks = 0;
  const sdk = { sleep: async () => {}, checkStop: () => {}, log: () => {} };

  const res = await navigateTo(sdk, {
    target: 'target',
    confirmFrames: 2,
    pollIntervalMs: 20,
    transitionTimeoutSec: 3,
    detectCurrent: async () => {
      const s = seq[Math.min(idx, seq.length - 1)];
      idx += 1;
      return s;
    },
    screens: {
      menu: { transitions: { target: async () => { clicks += 1; } } },
      target: { transitions: {} },
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reached, 'target');
  assert.equal(clicks, 1);
  assert.ok(idx >= 6, `confirmFrames=2 should have waited past the 1-frame flicker (polls=${idx})`);
});

test('GAP-111 validateGraphStructure emits advisory for bare cursor_state(true) base screen without breaking warnings', () => {
  const rep = validateGraphStructure({
    id: 'g1',
    project: 'demo',
    screens: {
      base_world: { id: 'base_world', name: '主场景', layer: 'base', detect: { all: [{ kind: 'cursor_state', expectPointerLocked: true }] } },
      menu: { id: 'menu', name: '菜单', layer: 'screen', detect: { all: [{ kind: 'ocr', region: '0,0,100,40', includes: 'Menu' }] } },
    },
    edges: [{ from: 'base_world', to: 'menu', action: { kind: 'key', key: 'escape' } }],
  });
  assert.equal(rep.ok, true);
  assert.equal(rep.warnings.length, 0);
  assert.equal(rep.advisories.length, 1);
  assert.match(rep.advisories[0], /cursor_state/);
});

test('GAP-110 selectDropdown recovers from dim-gray OCR misread ("3" -> "5") via targetIndex and verifies header', async () => {
  let headerText = 'Consume 1x';
  const clicks = [];
  const sdk = {
    sleep: async () => {},
    checkStop: () => {},
    click: async (x, y) => {
      clicks.push({ x, y });
      if (y === 599) headerText = 'Consume 3x';
    },
    ocr: async (region) => {
      if (region === '1130,380,260,65') return [{ text: headerText, x: 1200, y: 410, score: 0.99 }];
      // Simulate dim-gray row 3 misread as "5x"
      return [
        { text: 'Consume 1x', x: 1230, y: 480, score: 0.95 },
        { text: 'Consume 2x', x: 1230, y: 540, score: 0.95 },
        { text: 'Consume 5x', x: 1230, y: 599, score: 0.80 },
      ];
    },
  };

  const res = await selectDropdown(sdk, {
    trigger: { x: 1231, y: 416 },
    menuRegion: '1120,445,280,270',
    itemPattern: /Consume\s*\d+x/i,
    targetText: /Consume\s*3x/i,
    targetIndex: 2,
    verifyRegion: '1130,380,260,65',
    verifyPattern: /Consume\s*3x/i,
    openWaitSec: 0.05,
    settleSec: 0.05,
  });

  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  assert.equal(res.selectedVia, 'ocr_index_2');
  assert.equal(clicks.length, 2);

  // Second call should skip with 0 clicks because header already matches
  const res2 = await selectDropdown(sdk, {
    trigger: { x: 1231, y: 416 },
    menuRegion: '1120,445,280,270',
    targetText: /Consume\s*3x/i,
    targetIndex: 2,
    verifyRegion: '1130,380,260,65',
    verifyPattern: /Consume\s*3x/i,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.alreadySelected, true);
  assert.equal(clicks.length, 2);
});

test('GAP-111 readKeyHint guards Q/O confusable misread via same-frame recheck and supports multi-frame voting', async () => {
  assert.equal(areConfusableKeys('q', 'o'), true);
  assert.equal(areConfusableKeys('q', 'e'), false);

  // Case A: fast pass misreads Q as O (score 0.86 < 0.97), accurate recheck recovers Q
  const ocrCalls = [];
  const sdkA = {
    ocr: async (_region, opts) => {
      ocrCalls.push(opts);
      if (opts.ocrProfile === 'accurate') return [{ text: 'Q', score: 0.96, x: 10, y: 10, width: 12, height: 14 }];
      return [{ text: 'O', score: 0.86, x: 10, y: 10, width: 12, height: 14 }];
    },
  };
  const rA = await readKeyHint(sdkA, null, { region: '1620,1024,48,34', fallbackKey: 'q' });
  assert.equal(rA.key, 'q');
  assert.equal(rA.confusableGuarded, true);
  assert.equal(rA.recoveredFrom, 'o');
  assert.equal(rA.source, 'confusable_recheck');
  assert.ok(ocrCalls.some((c) => c.ocrProfile === 'accurate' && c.fresh === false));

  // Case B: ultra-high-confidence genuine rebind (O at 0.99 >= 0.97) is respected!
  const sdkB = {
    ocr: async () => [{ text: 'O', score: 0.99, x: 10, y: 10, width: 12, height: 14 }],
  };
  const rB = await readKeyHint(sdkB, null, { region: '1620,1024,48,34', fallbackKey: 'q' });
  assert.equal(rB.key, 'o');
  assert.equal(rB.confusableGuarded, undefined);

  // Case C: multi-frame voting (samples: 3) picks majority key across noisy frames
  const frameKeys = ['e', 'f', 'e'];
  let fi = 0;
  const sdkC = {
    sleep: async () => {},
    ocr: async () => [{ text: frameKeys[fi++ % frameKeys.length], score: 0.95, x: 10, y: 10, width: 12, height: 14 }],
  };
  const rC = await readKeyHint(sdkC, null, { region: '1718,1024,48,34', fallbackKey: 'e', samples: 3, sampleIntervalMs: 20 });
  assert.equal(rC.key, 'e');
  assert.equal(rC.sampleCount, 3);
  assert.deepEqual(rC.votes, { e: 2, f: 1 });
});

test('GAP-112 pipeline.run dependsOn skips dependent stages without dirty checkpoint and throwOnFailure fails loud', async () => {
  const files = new Map();
  const sdk = {
    readDataFile: (p) => files.get(p) || '',
    writeDataFile: (p, v) => { files.set(p, v); },
    log: () => {},
    checkStop: () => {},
  };
  const ran = [];

  await assert.rejects(
    () => runPipeline(sdk, {
      name: 'dep_test',
      checkpointPath: 'pipeline/dep_test.json',
      stopOnError: false,
      throwOnFailure: true,
      stages: [
        { id: 's1', run: async () => { ran.push('s1'); throw new Error('boom'); } },
        { id: 's2', dependsOn: ['s1'], run: async () => { ran.push('s2'); return 'should_not_run'; } },
        { id: 's3', dependsOn: ['s2'], run: async () => { ran.push('s3'); return 'transitive_skip'; } },
        { id: 's4', run: async () => { ran.push('s4'); return 'independent_ok'; } },
      ],
    }),
    /存在失败阶段.*s1\(boom\)/,
  );

  assert.deepEqual(ran, ['s1', 's4']);
  const saved = JSON.parse(files.get('pipeline/dep_test.json'));
  assert.equal(saved.stages.s1.status, 'failed');
  assert.equal(saved.stages.s2, undefined, 'dependency-skipped stage must NOT write a dirty completed checkpoint');
  assert.equal(saved.stages.s4.status, 'completed');
});

test('GAP-112 runSubflow propagates script return payload directly on res.result (while keeping res.vars)', async () => {
  const childFlow = {
    id: 'flow_child_ret',
    name: 'Child Script',
    kind: 'sub',
    mode: 'script',
    script: 'meo.setVar("legacy_flag", 42); return { claimed: 3, cost: 90 };',
    options: [],
    params: [],
    variables: [],
    nodes: [],
    edges: [],
  };
  const parentFlow = {
    id: 'flow_parent_ret',
    name: 'Parent Script',
    kind: 'main',
    mode: 'script',
    script: 'const r = await meo.runSubflow("flow_child_ret"); meo.setVar("got_result", r.result); meo.setVar("got_var", r.vars.legacy_flag); return r.result;',
    options: [],
    params: [],
    variables: [],
    nodes: [],
    edges: [],
  };
  const host = {
    loadFlow: async (id) => (id === 'flow_child_ret' ? childFlow : null),
    findWindow: async () => null,
    emit: () => {},
  };
  const runtime = new RunRuntime({
    runId: 'r_sub_ret',
    flow: parentFlow,
    settings: { step_delay_ms: 0 },
    dryRun: true,
    host,
  });
  const exec = new Executor(runtime, host);
  const out = await exec.runTop(parentFlow);
  assert.equal(out.status, 'success');
  assert.deepEqual({ ...runtime.variables.got_result }, { claimed: 3, cost: 90 });
  assert.equal(runtime.variables.got_var, 42);
  assert.deepEqual({ ...out.result }, { claimed: 3, cost: 90 });
});

test('No Dark Features: GAP-109..112 exposed in sdk-registry, VALID_MEO_SUB_PROPS and validation.js', () => {
  assert.equal(VALID_MEO_SUB_PROPS.ui.has('selectDropdown'), true);
  const found = searchSdk('selectDropdown');
  assert.ok(found.items.some((i) => i.name === 'meo.ui.selectDropdown'));

  // align_first suppresses pxPerDeg warning in validateFlow
  const okAlign = validateFlow({
    id: 'f_align',
    name: 'Align First',
    mode: 'script',
    target: { window_title: 'TestApp' },
    script: 'await meo.nav.followBeacon({ steeringPolicy: "align_first", findBeacon: async () => ({ found: false }) });',
  });
  assert.equal(okAlign.ok, true);
  assert.equal(okAlign.warnings.length, 0);

  // selectDropdown missing trigger fails validation loud
  const badDd = validateFlow({
    id: 'f_bad_dd',
    name: 'Bad Dropdown',
    mode: 'script',
    target: { window_title: 'TestApp' },
    script: 'await meo.ui.selectDropdown({ menuRegion: "0,0,100,100" });',
  });
  assert.equal(badDd.ok, false);
  assert.ok(badDd.errors.some((e) => e.includes('trigger')));
});
