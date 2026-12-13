import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { normalizeFlow } = require('../src/shared/flow');
const {
  extractNumber,
  extractRatio,
  extractRatiosByDenoms,
  fuzzySubstringSimilarity,
  sliceLinesByRegions,
} = require('../src/engine/ocr');
const { createOutlierFilter, extractMinimapHeading, followBeacon } = require('../src/engine/nav/beacon-navigator');
const { runStateMachine } = require('../src/engine/ui-state-machine');
const { createLiveDebugManager } = require('../src/backend/live-debug');
const { createStorage } = require('../src/backend/storage');
const { createProjectStore } = require('../src/backend/projects');
const { createToolkit } = require('../src/backend/tools');
const { createConfigStore } = require('../src/backend/config');
const { createRunner } = require('../src/backend/runner');

/* ── Minimal PNG helper for winhelper gridOverlay test ── */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}
function makeSolidPngBase64(width, height, r = 20, g = 30, b = 45) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const off = row + 1 + x * 4;
      raw[off] = r; raw[off + 1] = g; raw[off + 2] = b; raw[off + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeScriptHost(overrides = {}) {
  let capSeq = 1;
  return {
    emit() {},
    findWindow: async () => ({ hwnd: 1001, title: 'MockApp', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 }),
    focusWindow: async () => true,
    captureClient: async () => ({ captureId: capSeq++, width: 1920, height: 1080 }),
    ocr: async () => [],
    click: async () => ({ ok: true }),
    key: async () => ({ ok: true }),
    mouseRelative: async () => ({ ok: true }),
    loadFlow: async () => null,
    ...overrides,
  };
}

/* ───────────────────────── GAP-66: Script Heartbeat & Phase Telemetry ───────────────────────── */

test('GAP-66: MeoScript SDK emits heartbeat + script_metric + meo.phase telemetry into getRunPerfProfile', async () => {
  const tmpDir = makeTempDir('meo-gap66-');
  const storage = createStorage(tmpDir);
  const configStore = createConfigStore(tmpDir);
  const runner = createRunner({ storage, configStore, broadcast: () => {} });
  try {
    const flow = await storage.createFlow({
      name: 'GAP66 Script Telemetry',
      mode: 'script',
      script: [
        'await meo.phase("boot_phase", async () => {',
        '  await meo.sleep(0.04);',
        '  await meo.click(100, 100);',
        '});',
        'await meo.phase("work_phase", async () => {',
        '  await meo.sleep(0.03);',
        '});',
        'meo.setVar("finished", true);',
      ].join('\n'),
    });
    const started = await runner.start(flow.id, { dryRun: true, force: true });
    assert.ok(started.run_id);
    // Wait for completion
    for (let i = 0; i < 60; i += 1) {
      const r = runner.getRun(started.run_id);
      if (r && !['running', 'stopping'].includes(r.status)) break;
      await new Promise((res) => setTimeout(res, 25));
    }
    const run = runner.getRun(started.run_id);
    assert.equal(run.status, 'success');
    assert.equal(run.variables.finished, true);

    const prof = runner.getRunPerfProfile(started.run_id);
    assert.equal(prof.ok, true);
    assert.ok(prof.script_breakdown, 'script_breakdown should be populated');
    assert.ok(prof.script_breakdown.sleep.calls >= 2);
    assert.ok(prof.script_breakdown.input.calls >= 1);
    const phaseNames = prof.script_breakdown.phases.map((p) => p.name);
    assert.ok(phaseNames.includes('boot_phase'), `expected boot_phase in ${phaseNames}`);
    assert.ok(phaseNames.includes('work_phase'), `expected work_phase in ${phaseNames}`);
  } finally {
    await runner.shutdown?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* ───────────────────────── GAP-67: Fail-Loud meo.runSubflow ───────────────────────── */

test('GAP-67: meo.runSubflow throws on subflow failure by default and returns { ok: false } when throwOnFail: false', async () => {
  const failingSub = normalizeFlow({
    id: 'flow_fail_sub',
    name: 'Failing Sub',
    mode: 'script',
    script: 'throw new Error("boom_inside_sub");',
  });
  const okSub = normalizeFlow({
    id: 'flow_ok_sub',
    name: 'OK Sub',
    mode: 'script',
    script: 'meo.setVar("sub_ran", 42);',
  });
  const flows = { flow_fail_sub: failingSub, flow_ok_sub: okSub };

  // 1) Default throwOnFail=true must fail the parent run
  const parentStrict = normalizeFlow({
    id: 'flow_parent_strict',
    name: 'Parent Strict',
    mode: 'script',
    script: [
      'await meo.runSubflow("flow_fail_sub");',
      'meo.setVar("should_not_reach", true);',
    ].join('\n'),
  });
  const host1 = makeScriptHost({ loadFlow: async (id) => flows[id] || null });
  const rt1 = new RunRuntime({ runId: 'r_strict', flow: parentStrict, settings: {}, dryRun: true, host: host1 });
  const ex1 = new Executor(rt1, host1);
  const res1 = await ex1.runTop(parentStrict);
  assert.notEqual(res1.status, 'success');
  assert.match(String(res1.error || ''), /boom_inside_sub/);
  assert.equal(rt1.variables.should_not_reach, undefined);

  // 2) throwOnFail: false must return structured { ok: false, status, error, vars } and continue
  const parentSoft = normalizeFlow({
    id: 'flow_parent_soft',
    name: 'Parent Soft',
    mode: 'script',
    script: [
      'const bad = await meo.runSubflow("flow_fail_sub", {}, { throwOnFail: false });',
      'meo.setVar("bad_ok", bad.ok);',
      'meo.setVar("bad_err", bad.error || "");',
      'const good = await meo.runSubflow("flow_ok_sub");',
      'meo.setVar("good_ok", good.ok);',
      'meo.setVar("from_sub", good.vars.sub_ran);',
    ].join('\n'),
  });
  const host2 = makeScriptHost({ loadFlow: async (id) => flows[id] || null });
  const rt2 = new RunRuntime({ runId: 'r_soft', flow: parentSoft, settings: {}, dryRun: true, host: host2 });
  const ex2 = new Executor(rt2, host2);
  const res2 = await ex2.runTop(parentSoft);
  assert.equal(res2.status, 'success');
  assert.equal(rt2.variables.bad_ok, false);
  assert.match(String(rt2.variables.bad_err), /boom_inside_sub/);
  assert.equal(rt2.variables.good_ok, true);
  assert.equal(rt2.variables.from_sub, 42);
});

/* ───────────────────────── GAP-68: High-Efficiency OCR Suite ───────────────────────── */

test('GAP-68: ocrBatch singlePass slicing, fuzzy/whitespace findText, icon-resistant readNumber & readRatio', async () => {
  // Pure unit checks on src/engine/ocr.js helpers
  const scoreFuzzy = fuzzySubstringSimilarity('曲目 安 諛 曲 挑战', '安魂曲');
  assert.ok(scoreFuzzy >= 0.65, `expected fuzzy similarity >= 0.65, got ${scoreFuzzy}`);

  // Icon-zero skip: "0 27" should extract 27, not 0!
  const numRes = extractNumber([{ text: '0 27', left: 10, x: 30 }]);
  assert.equal(numRes.found, true);
  assert.equal(numRes.value, 27);

  // Ratio parsing with OCR digit confusion ("13/1S" -> 13/15) & multi-denom extraction
  const ratioRes = extractRatio([{ text: '进度 13/1S' }]);
  assert.equal(ratioRes.found, true);
  assert.equal(ratioRes.current, 13);
  assert.equal(ratioRes.total, 15);

  const byDenom = extractRatiosByDenoms([
    { text: '阶段一 14/15' },
    { text: '累计 22/3O' },
  ], [15, 30]);
  assert.equal(byDenom[15].current, 14);
  assert.equal(byDenom[30].current, 22);

  // Spatial slicing
  const sliced = sliceLinesByRegions([
    { text: '顶部标题', x: 150, y: 50 },
    { text: '底部按钮', x: 1500, y: 950 },
  ], { top: '0,0,400,200', bottom: '1200,850,500,200' });
  assert.equal(sliced.top.lines.length, 1);
  assert.equal(sliced.top.lines[0].text, '顶部标题');
  assert.equal(sliced.bottom.lines.length, 1);
  assert.equal(sliced.bottom.lines[0].text, '底部按钮');

  // End-to-end inside MeoScript sandbox: ocrBatch only calls host.ocr ONCE in singlePass mode
  let ocrCalls = 0;
  let captureCalls = 0;
  const host = makeScriptHost({
    captureClient: async () => { captureCalls += 1; return { captureId: captureCalls, width: 1920, height: 1080 }; },
    ocrCapture: async (_capId, reg) => {
      ocrCalls += 1;
      if (reg === '100,100,1500,900') {
        return {
          ok: true,
          lines: [
            { text: '头部 标 题', x: 200, y: 150, left: 160, top: 130, width: 80, height: 30 },
            { text: '确认 领 取', x: 1450, y: 950, left: 1400, top: 930, width: 100, height: 30 },
          ],
        };
      }
      if (reg === '500,500,300,100') {
        return { ok: true, lines: [{ text: '安 諛 曲', x: 620, y: 540 }] };
      }
      if (reg === '600,600,300,100') {
        return { ok: true, lines: [{ text: '0 27' }, { text: '完成 13/1S  累计 21/30' }] };
      }
      return { ok: true, lines: [] };
    },
  });

  const flow = normalizeFlow({
    id: 'flow_ocr_suite',
    name: 'OCR Suite',
    mode: 'script',
    script: [
      'const batch = await meo.ocrBatch({ head: "100,100,300,100", foot: "1300,900,300,100" });',
      'meo.setVar("head_text", batch.head.text);',
      'meo.setVar("foot_text", batch.foot.text);',
      'const fz = await meo.findText("安魂曲", { region: "500,500,300,100", fuzzy: 0.65, preprocess: "none" });',
      'meo.setVar("fz_found", fz.found);',
      'meo.setVar("fz_score", fz.fuzzyScore);',
      'const n = await meo.vision.readNumber("600,600,300,100", { preprocess: "none" });',
      'meo.setVar("num_val", n);',
      'const r = await meo.readRatio("600,600,300,100", { denoms: [15, 30], preprocess: "none" });',
      'meo.setVar("r15", r.byDenom[15]?.current);',
      'meo.setVar("r30", r.byDenom[30]?.current);',
    ].join('\n'),
  });
  const rt = new RunRuntime({ runId: 'r_ocr', flow, settings: {}, dryRun: false, host });
  const ex = new Executor(rt, host);
  const res = await ex.runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.head_text, '头部 标 题');
  assert.equal(rt.variables.foot_text, '确认 领 取');
  assert.equal(rt.variables.fz_found, true);
  assert.ok(rt.variables.fz_score >= 0.65);
  assert.equal(rt.variables.num_val, 27);
  assert.equal(rt.variables.r15, 13);
  assert.equal(rt.variables.r30, 21);
  // 1 for ocrBatch singlePass + 1 for findText + 1 for readNumber + 1 for readRatio = 4
  assert.equal(ocrCalls, 4);
});

/* ───────────────────────── GAP-69: Declarative UI State Machine ───────────────────────── */

test('GAP-69: meo.ui.runStateMachine shares single-frame capture, enforces priority, warns multi-match & stuck guard', async () => {
  let step = 0;
  let capCount = 0;
  const mockSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    capture: async () => { capCount += 1; return { captureId: capCount, width: 1920, height: 1080 }; },
    ocr: async (_reg, opts) => {
      assert.ok(opts.captureId > 0, 'state machine frame.ocr should reuse shared captureId');
      if (step === 0) return Object.assign([{ text: 'POPUP_AND_MENU' }], { text: 'POPUP_AND_MENU' });
      return Object.assign([{ text: 'DONE_SCREEN' }], { text: 'DONE_SCREEN' });
    },
  };

  const res = await runStateMachine(mockSdk, [
    {
      name: 'menu',
      priority: 10,
      when: async (f) => (await f.ocr('0,0,100,100')).text.includes('POPUP_AND_MENU'),
      act: async () => { throw new Error('lower priority should not run when popup matches'); },
    },
    {
      name: 'popup',
      priority: 100,
      when: async (f) => (await f.ocr('0,0,100,100')).text.includes('POPUP_AND_MENU'),
      act: async () => { step = 1; },
    },
    {
      name: 'done',
      priority: 50,
      when: async (f) => (await f.ocr('0,0,100,100')).text.includes('DONE_SCREEN'),
      act: async (_f, ctrl) => ctrl.finish({ ok: true }, 'all_done'),
    },
  ], { tickIntervalMs: 1, maxTicks: 10 });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'all_done');
  assert.deepEqual(res.value, { ok: true });
  assert.equal(capCount, 2, 'should capture exactly once per tick across all states');
  assert.ok(res.warnings.length >= 1, 'should warn when popup and menu both matched on tick 1');

  // Stuck guard check (maxConsecutive)
  const stuckRes = await runStateMachine(mockSdk, [
    { name: 'forever', priority: 10, maxConsecutive: 3, when: () => true, act: async () => {} },
  ], { tickIntervalMs: 1, maxTicks: 20 });
  assert.equal(stuckRes.ok, false);
  assert.equal(stuckRes.reason, 'stuck:forever');
  assert.equal(stuckRes.lastState, 'forever');
});

/* ───────────────────────── GAP-70: 3D Beacon Navigator & Outlier Filter ───────────────────────── */

test('GAP-70: createOutlierFilter, extractMinimapHeading, and followBeacon closed-loop navigation', async () => {
  // 1) Outlier filter rejects 1-frame spike, converges after 2 consecutive consistent readings
  const f = createOutlierFilter({ maxJump: 40, confirmStreak: 2, minVal: 0, maxVal: 5000 });
  assert.equal(f.update(100).value, 100);
  const spike = f.update(850);
  assert.equal(spike.rejected, true);
  assert.equal(spike.value, 100);
  assert.equal(f.update(95).value, 95);
  // Genuine teleport jump (2 consecutive readings around 300)
  assert.equal(f.update(300).rejected, true);
  const converged = f.update(302);
  assert.equal(converged.accepted, true);
  assert.equal(converged.value, 302);

  // 2) Minimap heading extraction (north=0, east=+90, west=-90)
  const east = extractMinimapHeading([{ x: 180, y: 100, area: 60 }], { x: 100, y: 100 });
  assert.equal(east.found, true);
  assert.equal(Math.round(east.bearingDeg), 90);

  // 3) followBeacon steers towards off-center beacon and arrives cleanly
  let beaconX = 1260;
  let dist = 30;
  let yawMoved = 0;
  let keysPressed = [];
  const navSdk = {
    checkStop: () => {},
    sleep: async () => {},
    log: () => {},
    moveRelative: async (dx) => { yawMoved += dx; beaconX -= dx * 2; },
    key: async (k, modeOrOpts) => {
      const m = (modeOrOpts && typeof modeOrOpts === 'object') ? modeOrOpts.mode : modeOrOpts;
      keysPressed.push(`${k}:${m}`);
    },
  };
  const navRes = await followBeacon(navSdk, {
    detectBeacon: async () => {
      dist = Math.max(4, dist - 7);
      return { found: true, x: beaconX, y: 400, dist };
    },
    arriveDist: 6,
    screenCenterX: 960,
    tickMs: 1,
    maxDurationSec: 5,
  });
  assert.equal(navRes.ok, true);
  assert.equal(navRes.arrived, true);
  assert.ok(yawMoved > 0, 'should steer right toward x=1260 > 960');
  assert.ok(keysPressed.includes('w:down'));
  assert.ok(keysPressed.includes('w:up'), 'must release forward key on exit');
});

/* ───────────────────────── GAP-71: Winhelper Grid Overlay & Official CLI ───────────────────────── */

test('GAP-71: winhelper encode gridOverlay renders annotated image & bin/meo-cli.js --help / list-tools work', async () => {
  const pngB64 = makeSolidPngBase64(320, 240, 18, 22, 30);
  let capId = 0;
  try {
    const imp = await winhelper.call('import_capture', { data: pngB64 }, 10000);
    assert.ok(imp.captureId > 0);
    capId = imp.captureId;

    const cleanEnc = await winhelper.call('encode', {
      captureId: capId, format: 'jpeg', quality: 85, gridOverlay: false,
    }, 10000);
    const gridEnc = await winhelper.call('encode', {
      captureId: capId, format: 'jpeg', quality: 85, gridOverlay: true, gridStep: 100, gridRefW: 1920, gridRefH: 1080,
    }, 10000);

    assert.equal(gridEnc.gridOverlay, true);
    assert.ok(gridEnc.png && gridEnc.png.length > 200);
    assert.notEqual(gridEnc.png, cleanEnc.png, 'gridOverlay must visually annotate the encoded frame');
  } finally {
    if (capId > 0) await winhelper.call('release_capture', { captureId: capId }, 3000).catch(() => {});
    await winhelper.shutdown?.();
  }

  // Official CLI smoke test
  const cliPath = path.resolve(process.cwd(), 'bin', 'meo-cli.js');
  const helpOut = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8', timeout: 10000 });
  assert.match(helpOut, /MeoAssistant Official CLI/);

  const listOut = execFileSync(process.execPath, [cliPath, 'list-tools', '--filter', 'explore_action'], { encoding: 'utf8', timeout: 10000 });
  const parsed = JSON.parse(listOut);
  assert.equal(parsed.ok, true);
  assert.ok(parsed.tools.some((t) => t.name === 'explore_action'));
});

/* ───────────────────────── GAP-72: Weak-Agent-Proof Tool Guidance & Baseline Hygiene ───────────────────────── */

test('GAP-72: apply_ops did_you_mean, alias normalization (project_id/target/content), and LiveDebug healthy baseline promotion', async () => {
  const tmpDir = makeTempDir('meo-gap72-');
  const storage = createStorage(tmpDir);
  const projectStore = createProjectStore(tmpDir);
  const configStore = createConfigStore(tmpDir);
  const toolkit = createToolkit({
    storage,
    projectStore,
    configStore,
    runner: { activeSummary: () => null },
    llm: { providerReady: () => false },
    broadcast: () => {},
  });

  try {
    const proj = projectStore.create({ name: 'GAP72 Project' });

    // 1) create_flow accepts project_id + nested target
    const cf = await toolkit.runTool('create_flow', {
      name: 'Alias Flow',
      project_id: proj.id,
      target: { window_title: 'TargetWin', reference_width: 1920, reference_height: 1080 },
    });
    assert.equal(cf.ok, true);
    assert.equal(cf.flow.project, proj.id);
    assert.equal(cf.flow.target.window_title, 'TargetWin');
    assert.equal(cf.flow.target.reference_width, 1920);

    // 2) update_flow accepts nested target
    const uf = await toolkit.runTool('update_flow', {
      flow_id: cf.flow_id,
      target: { window_title: 'UpdatedWin', reference_width: 1280, reference_height: 720 },
    });
    assert.equal(uf.ok, true);
    assert.equal(uf.flow.target.window_title, 'UpdatedWin');
    assert.equal(uf.flow.target.reference_width, 1280);

    // 3) apply_ops unknown op returns did_you_mean + valid_ops
    const badOp = await toolkit.runTool('apply_ops', {
      flow_id: cf.flow_id,
      ops: [{ op: 'set_flow_spec', spec: {} }],
    });
    assert.equal(badOp.ok, false);
    assert.equal(badOp.did_you_mean, 'update_flow');
    assert.ok(Array.isArray(badOp.valid_ops) && badOp.valid_ops.includes('update_flow'));

    // 4) upsert_project_knowledge accepts nested entry + content alias
    const kb = await toolkit.runTool('upsert_project_knowledge', {
      project_id: proj.id,
      entry: { title: 'Shortcut Key', content: 'Press F4 to open panel', category: 'controls' },
    });
    assert.equal(kb.ok, true);
    assert.equal(kb.item.title, 'Shortcut Key');
    assert.equal(kb.item.detail, 'Press F4 to open panel');

    // 5) Live Debug baseline hygiene: Round 1 early crash should be replaced by Round 2 healthy baseline
    const fakeProfiles = {
      run_crash: { ok: true, run_id: 'run_crash', status: 'failed', elapsed_ms: 4200, failed_steps: 1, total_steps: 1 },
      run_ok_1: { ok: true, run_id: 'run_ok_1', status: 'completed', elapsed_ms: 52000, failed_steps: 0, total_steps: 5 },
      run_ok_2: { ok: true, run_id: 'run_ok_2', status: 'completed', elapsed_ms: 39000, failed_steps: 0, total_steps: 5 },
    };
    const liveDebug = createLiveDebugManager({
      dataDir: tmpDir,
      storage,
      runner: { getRunPerfProfile: (id) => fakeProfiles[id] || null },
    });
    const sessRes = await liveDebug.startSession({ flow_id: cf.flow_id, review_mode: 'full' });
    assert.equal(sessRes.ok, true);
    const sid = sessRes.session.id;

    // Round 1 crashes at 4.2s
    const r1 = liveDebug.recordRound(sid, { run_id: 'run_crash', outcome: 'failed', diagnosis: 'crashed early' });
    assert.equal(r1.session.baseline_perf.run_id, 'run_crash');
    assert.equal(r1.session.baseline_perf.healthy, false);

    // Round 2 succeeds in 52s -> must promote baseline_perf to run_ok_1 (not report -1138% slowdown!)
    const r2 = liveDebug.recordRound(sid, { run_id: 'run_ok_1', outcome: 'fixed', diagnosis: 'first clean run' });
    assert.equal(r2.session.baseline_perf.run_id, 'run_ok_1');
    assert.equal(r2.session.first_unhealthy_perf.run_id, 'run_crash');
    assert.equal(r2.session.perf_comparison.speedup_pct, 0);

    // Round 3 optimizes to 39s -> +25% speedup relative to first healthy run!
    const r3 = liveDebug.recordRound(sid, { run_id: 'run_ok_2', outcome: 'verified', diagnosis: 'optimized' });
    assert.equal(r3.session.baseline_perf.run_id, 'run_ok_1');
    assert.equal(r3.session.final_perf.run_id, 'run_ok_2');
    assert.equal(r3.session.perf_comparison.comparable, true);
    assert.equal(r3.session.perf_comparison.speedup_pct, 25);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
