import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { newPolicy, newPolicyRule, compilePolicy, readPolicy } = require('../src/shared/realtime-policy');
const { newFlow } = require('../src/shared/flow');
const { validate } = require('../src/shared/validation');
const { RunRuntime, Executor } = require('../src/engine/executor');

const target = { window_title: 'Test', reference_width: 160, reference_height: 120 };
function spec() {
  const policy = newPolicy(target);
  policy.maxDurationSec = 1;
  const r = policy.rules[0];
  r.action.key = 'x';
  r.cue.points = '19,20,#112233,10';
  r.verifyWindowMs = [20, 150];
  return policy;
}

async function execute(policy, match, { foreground = true, width = 160, dryRun = false } = {}) {
  const flow = newFlow({ ...target, mode: 'script', script: compilePolicy(policy), settings: { script_timeout: 5 } });
  const validation = validate(flow);
  assert.equal(validation.ok, true, JSON.stringify(validation));
  const actions = [], artifacts = [], ticks = [];
  const win = { hwnd: 1, title: 'Test', client_width: 160, client_height: 120, client_x: 0, client_y: 0 };
  const host = {
    findWindow: async () => win, windowInfo: async () => win,
    scan: async ({ checks, ephemeral, mode }) => {
      ticks.push({ checks, ephemeral, mode });
      return { width, height: 120, results: Object.fromEntries(checks.map(c => [c.id, c.kind === 'cursor_state'
        ? { matched: true, isForeground: foreground } : { matched: match(c.id, ticks.length, actions) }])) };
    },
    emitArtifact: art => artifacts.push(art),
    key: async (key, mode) => actions.push([key, mode]),
    click: async (x, y) => actions.push([x, y]),
  };
  const rt = new RunRuntime({ runId: 'policy', flow, host, settings: {}, dryRun });
  const result = await new Executor(rt, host).runTop(flow);
  return { actions, ticks, result, data: artifacts[0]?.data };
}

test('policy round trip preserves surrounding MeoScript and refuses edited or duplicate blocks', () => {
  const p = spec();
  p.rules[0].name = '"}\n// </meo-realtime-v1>';
  const script = compilePolicy(p, 'meo.log("other");');
  assert.deepEqual(readPolicy(script).spec, p);
  p.rules[0].priority++;
  const next = compilePolicy(p, '// first\n' + script);
  assert.ok(next.startsWith('// first\n'));
  assert.ok(next.endsWith('meo.log("other");'));
  assert.equal(readPolicy(next).spec.rules[0].priority, 11);
  assert.throws(() => compilePolicy(p, script + script), /重复/);
  assert.throws(() => compilePolicy(p, script.replace('const observeOnly', 'let observeOnly')), /手动修改/);
  assert.throws(() => compilePolicy({ ...p, hz: 0 }), /采样/);
  assert.throws(() => compilePolicy({ ...p, maxDurationSec: 0 }), /最长/);
  assert.throws(() => compilePolicy({ ...p, reference_width: 8 }), /超出/);
  assert.throws(() => compilePolicy({ ...p, rules: [{ ...p.rules[0], cue: { kind: 'always' } }] }), /触发/);
  assert.throws(() => compilePolicy({ ...p, rules: [{ ...p.rules[0], interupt: true }] }), /未知策略字段/);
});

test('observe-only and dry runs never issue inputs or claim confirmations', async () => {
  for (const dryRun of [false, true]) {
    const out = await execute({ ...spec(), allowInput: dryRun }, () => true, { dryRun });
    assert.equal(out.result.status, 'success', JSON.stringify(out.result));
    assert.deepEqual(out.actions, []);
    assert.equal(out.data.observeOnly, true);
    assert.ok(out.data.observed.r1.eligibleFrames > 0);
    assert.deepEqual(out.data.receipts, []);
    assert.equal(out.data.maturity.overallEfficacyRate, null);
    assert.ok(out.ticks.every(t => t.mode === 'fast_screen' && t.ephemeral));
  }
});

test('scan-cued action yields one confirmation after release, stops on failed verification', async () => {
  const p = { ...spec(), allowInput: true };
  const ok = await execute(p, (_, tick, actions) => !actions.length);
  assert.equal(ok.result.status, 'success', JSON.stringify(ok.result));
  assert.deepEqual(ok.actions, [['x', 'down'], ['x', 'up']]);
  assert.equal(ok.data.receipts[0].status, 'confirmed');
  assert.equal(ok.data.ruleEfficacy.r1.confidence, 'heuristic');
  p.rules[0].limit = 3;
  p.rules[0].cooldownMs = 0;
  p.rules[0].verifyMode = 'hold';
  const missed = await execute(p, () => true);
  assert.equal(missed.result.status, 'failed');
  assert.equal(missed.data.failure, 'hold_failed');
  assert.equal(missed.actions.length, 2);
});

test('higher priority rule preempts a held key, releases it, and records both terminal outcomes', async () => {
  const p = { ...spec(), allowInput: true };
  p.rules[0].action.holdMs = 500;
  const high = newPolicyRule('r2');
  high.cue.points = '10,10,#cccccc';
  high.action = { type: 'click', x: 12, y: 18, button: 'left', holdMs: 20, jitterPx: 0 };
  high.priority = 99;
  high.interrupt = 'self';
  high.effect = { kind: 'pixels', points: '13,25,#ffffff' };
  high.verifyWindowMs = [20, 150];
  p.rules.push(high);
  const out = await execute(p, (id, tick, actions) => id === 'r1_cue' || (id === 'r2_cue' ? tick >= 2 : actions.length === 3));
  assert.deepEqual(out.actions, [['x', 'down'], ['x', 'up'], [12, 18]]);
  assert.deepEqual(out.data.receipts.map(r => r.reason), ['preempted', 'effect_verified']);
  assert.equal(out.data.preemptions, 1);
  assert.equal(out.data.failure, 'incomplete_receipts');
});

test('foreground, missing results and size mismatches block dispatch', async () => {
  for (const options of [{ foreground: false }, { width: 320 }, { missing: true }]) {
    const out = await execute({ ...spec(), allowInput: true }, () => options.missing ? undefined : true, options);
    assert.equal(out.result.status, 'failed', JSON.stringify(out.result));
    assert.deepEqual(out.actions, []);
    assert.ok(out.data.failure);
  }
});
