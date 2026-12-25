import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluateAgainstBaseline, checkLayerBoundaries } = require('../scripts/check-architecture-purity.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const baselinePath = path.join(repoRoot, 'tests', 'architecture-debt-baseline.json');

test('Architecture Purity Gate: zero new game-specific leaks in src/ or tools/ & strict layer boundaries', () => {
  const res = evaluateAgainstBaseline(repoRoot, baselinePath);
  if (res.regressions.length > 0) {
    const details = res.regressions
      .map((r) => `  - ${r.key}: actual=${r.actual} > baseline=${r.allowed}`)
      .join('\n');
    assert.fail(`New game-specific leaks detected in engine code (violates AGENTS.md):\n${details}`);
  }
  if (res.boundaryViolations.length > 0) {
    const details = res.boundaryViolations
      .map((v) => `  - ${v.file}: ${v.desc}`)
      .join('\n');
    assert.fail(`Engine layer decoupling violations detected:\n${details}`);
  }
  assert.equal(res.ok, true);
});

test('Architecture Purity PreToolUse Hook: blocks game-specific leak in src/ and allows clean engine code', () => {
  const hookScript = path.join(repoRoot, '.agents', 'scripts', 'pre-edit-purity-hook.js');
  const runHook = (payload) => JSON.parse(
    execFileSync(process.execPath, [hookScript], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
    }),
  );
  const bad = runHook({
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(repoRoot, 'src', 'engine', 'example.js'),
        Replacement: 'const exporter = "APbetterMap";',
      },
    },
  });
  assert.equal(bad.decision, 'deny');
  assert.match(bad.reason, /Engine Purity Guard/);

  const good = runHook({
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(repoRoot, 'src', 'engine', 'example.js'),
        Replacement: 'const exporter = "meomarks";',
      },
    },
  });
  assert.equal(good.decision, 'allow');

  // Non-engine data/tests paths are allowed
  const testEdit = runHook({
    toolCall: {
      name: 'edit_file',
      args: {
        Path: path.join(repoRoot, 'data', 'flows', 'flow_sample.json'),
        Replacement: 'const x = "APbetterMap";',
      },
    },
  });
  assert.equal(testEdit.decision, 'allow');
});

test('Decoupled Nav Controllers: HorizonController, AltitudeController, StuckDetector work independently without RouteFollower', async () => {
  const { createHorizonController } = require('../src/engine/nav/horizon-controller.js');
  const { createAltitudeController } = require('../src/engine/nav/altitude-controller.js');
  const { createStuckDetector } = require('../src/engine/nav/stuck-detector.js');

  // 1) HorizonController standalone: symmetric budget + postVerticalGraceMs prevents post-climb pitch-down drift!
  const hc = createHorizonController({
    enabled: true, upTriggerTicks: 2, downTriggerTicks: 2, minConfirmMs: 600,
    postVerticalGraceMs: 3000, cooldownMs: 300, maxNetUpPx: 120, maxNetDownPx: 120,
  });
  const pitchMoves = [];
  const fakeAct = { adjustPitch: async (dy) => { pitchMoves.push(dy); } };
  // Simulate evasion climb at t=1000 -> grace window lasts until t=4000; open-sky probes inside grace MUST NOT pitch down!
  hc.notifyVerticalMove(1000);
  hc.observeProbe({ horizonPitchHint: -1, pitchError: -0.9 }, 1500);
  hc.observeProbe({ horizonPitchHint: -1, pitchError: -0.9 }, 2200);
  const rGrace = await hc.maybeLevel({ now: 2200, inVerticalMove: false, lastProbe: { pitchError: -0.9 }, actuator: fakeAct });
  assert.equal(rGrace.adjusted, false, 'post-climb grace period must suppress downward pitch from transient open sky');
  assert.equal(pitchMoves.length, 0);

  // After grace window expires (t >= 4000) and sustained >= 600ms, downward correction fires cleanly and stays bounded <= 120px
  hc.observeProbe({ horizonPitchHint: -1, pitchError: -0.8 }, 4100);
  hc.observeProbe({ horizonPitchHint: -1, pitchError: -0.8 }, 4800);
  const r1 = await hc.maybeLevel({ now: 4800, inVerticalMove: false, lastProbe: { pitchError: -0.8 }, actuator: fakeAct });
  assert.equal(r1.adjusted, true);
  assert.ok(pitchMoves[0] > 0 && pitchMoves[0] <= 42, 'staring up after grace must push pitch down smoothly');

  // 2) StuckDetector standalone
  const sd = createStuckDetector({ visualAvoidance: true, flowStallThreshold: 2, stuckWindowSec: 1.0, stuckMinDistPx: 10 });
  sd.observeVisualProbe({ probe: { hasPrev: true, stalledByFlow: true, centerOccluded: false }, moving: true, recentMinimapMoved: 1 });
  assert.equal(sd.isVisualStuck({ lastProbe: { centerOccluded: false }, moving: true, inVerticalMove: false }), false);
  sd.observeVisualProbe({ probe: { hasPrev: true, stalledByFlow: true, centerOccluded: false }, moving: true, recentMinimapMoved: 1 });
  assert.equal(sd.isVisualStuck({ lastProbe: { centerOccluded: false }, moving: true, inVerticalMove: false }), true);

  // 3) AltitudeController standalone
  const ac = createAltitudeController({ enabled: true, strategy: 'low_scan', triggerTicks: 1, aglHighThreshold: 7.0 });
  ac.observeProbe({
    probe: { hasPrev: true, botFlowMag: 0.4, flowMag: 1.5, centerOccluded: false, horizonPitchHint: 0 },
    moving: true, inVerticalMove: false, now: 5000, probeDtSec: 0.25,
    recentMinimapMoved: 25, recentMinimapDtSec: 0.5, lastRecoveryAt: 0,
  });
  assert.equal(ac.shouldTrigger({ moving: true, inVerticalMove: false, stuckCount: 0, now: 5000, lastRecoveryAt: 0 }), true);
});

test('实际 hooks.json 从仓库和配置目录解析，能拦截相对路径中的专用表格字段', () => {
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, '.agents/hooks.json'), 'utf8'));
  const group = config['engine-purity-guard'];
  assert.ok(group.enabled);
  const entry = group.PreToolUse.find(rule => new RegExp(rule.matcher).test('write_file'));
  const hook = entry.hooks.find(item => item.type === 'command');
  const [program, script] = hook.command.trim().split(/\s+/);
  assert.equal(program, 'node');
  for (const cwd of [repoRoot, path.join(repoRoot, '.agents')]) {
    const invoke = file => JSON.parse(execFileSync(process.execPath, [script], {
      input: JSON.stringify({ toolCall: { name: 'write_file', args: { Path: file, Content: 'const buildingType = "建筑类型";' } } }),
      encoding: 'utf8', cwd, timeout: hook.timeout * 1000,
    }));
    assert.equal(invoke('src/shared/table.js').decision, 'deny');
    assert.equal(invoke('tools/visionpro/Table.cs').decision, 'deny');
    assert.equal(invoke('adapters/catalog/manifest.js').decision, 'allow');
  }
});

test('分层检查识别带扩展名的嵌套导入、动态导入和共享层反向依赖，忽略注释', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-layers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of [
    ['engine/nav/nested/x.js', 'const load = () => import("../../../backend/tools/index.js")'],
    ['engine/map-tracker.js', 'const a = require("./locomotion.js")'],
    ['engine/locomotion.js', 'export { x } from "./route-follower.js"'],
    ['shared/check.mjs', 'import x from "../engine/logic.js"'],
    ['shared/good.js', '// require("../engine/executor.js")'],
    ['ui/view.jsx', 'import api from "../backend/runner.js"; const a = <p>hello</p>'],
  ]) {
    const file = path.join(dir, 'src', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  const violations = checkLayerBoundaries(dir);
  assert.equal(violations.length, 5);
  assert.ok(violations.every(v => !v.file.includes('good') && !v.desc.includes('Cannot check')));
});
