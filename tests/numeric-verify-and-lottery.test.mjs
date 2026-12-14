import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RunRuntime, Executor } = require('../src/engine/executor');
const { newFlow, addNode, addEdge } = require('../src/shared/flow');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function makeWinInfo(title = 'Demo App') {
  return {
    hwnd: 12345,
    title,
    client_x: 0,
    client_y: 0,
    client_width: 1812,
    client_height: 1017,
    width: 1812,
    height: 1017,
  };
}

test('GAP-28 (RPG/Resource Genre): click_until number_decreased auto-samples baseline, retries swallowed click, and succeeds on single effective click', async () => {
  const flow = newFlow('Resource Spend Test');
  const start = flow.nodes[0];
  const click = addNode(flow, 'input.click_until', 200, 220, 'Spend Resource', {
    x: 400,
    y: 500,
    verify: 'number_decreased',
    verifyRegion: '100,20,80,30',
    threshold: 2,
    maxAttempts: 3,
    retryInterval: 0.25,
    afterClickWait: 0.02,
    settleDelay: 0.01,
    focus: false,
  });
  const okEnd = addNode(flow, 'control.end', 420, 180, 'OK', { status: 'success' });
  const failEnd = addNode(flow, 'control.end', 420, 280, 'Fail', { status: 'failed' });
  addEdge(flow, start.id, 'out', click.id, 'in');
  addEdge(flow, click.id, 'success', okEnd.id, 'in');
  addEdge(flow, click.id, 'failed', failEnd.id, 'in');

  let resource = 100;
  let clicks = 0;
  let capSeq = 0;
  const host = {
    emit() {},
    async findWindow() { return makeWinInfo('RPG Client'); },
    async windowInfo() { return makeWinInfo('RPG Client'); },
    async focusWindow() { return true; },
    async captureClient() { return { captureId: ++capSeq, width: 1812, height: 1017 }; },
    async click() {
      clicks += 1;
      // Simulate 1st click swallowed, 2nd click consumes 2 stamina/gold
      if (clicks >= 2) resource -= 2;
      return { ok: true };
    },
    async ocrCapture() {
      return { ok: true, lines: [{ text: String(resource), x: 140, y: 35, left: 110, top: 22, width: 40, height: 20, score: 1 }] };
    },
  };

  const rt = new RunRuntime({ runId: 'r_num_dec', flow, settings: { step_delay_ms: 0 }, dryRun: false, host });
  const ex = new Executor(rt, host);
  const res = await ex.runTop(flow);

  assert.equal(res.status, 'success');
  assert.equal(clicks, 2, 'should retry once after swallowed click and stop immediately after decrease');
  assert.equal(resource, 98);
});

test('GAP-28 (Desktop/Productivity Genre): click_until number_increased & number_changed with explicit baseline and transient occlusion grace', async () => {
  const flow = newFlow('Spreadsheet Page Counter Test');
  const start = flow.nodes[0];
  const click = addNode(flow, 'input.click_until', 200, 220, 'Next Page', {
    x: 220,
    y: 300,
    verify: 'number_increased',
    verifyRegion: '500,40,90,30',
    verifyValue: '10',
    threshold: 1,
    maxAttempts: 3,
    retryInterval: 0.25,
    afterClickWait: 0.02,
    settleDelay: 0.01,
    focus: false,
  });
  const okEnd = addNode(flow, 'control.end', 420, 180, 'OK', { status: 'success' });
  const failEnd = addNode(flow, 'control.end', 420, 280, 'Fail', { status: 'failed' });
  addEdge(flow, start.id, 'out', click.id, 'in');
  addEdge(flow, click.id, 'success', okEnd.id, 'in');
  addEdge(flow, click.id, 'failed', failEnd.id, 'in');

  let clicks = 0;
  let ocrPollsAfterClick = 0;
  let capSeq = 0;
  const host = {
    emit() {},
    async findWindow() { return makeWinInfo('Ledger App'); },
    async windowInfo() { return makeWinInfo('Ledger App'); },
    async focusWindow() { return true; },
    async captureClient() { return { captureId: ++capSeq, width: 1812, height: 1017 }; },
    async click() {
      clicks += 1;
      return { ok: true };
    },
    async ocrCapture() {
      ocrPollsAfterClick += 1;
      // Simulate transient modal/flash obscuring counter during the initial retryInterval,
      // then resolving inside the grace window so it MUST NOT double-click.
      if (ocrPollsAfterClick <= 4) {
        return { ok: true, lines: [] };
      }
      return { ok: true, lines: [{ text: '11', x: 540, y: 55, left: 510, top: 45, width: 30, height: 18, score: 1 }] };
    },
  };

  const rt = new RunRuntime({ runId: 'r_num_inc', flow, settings: { step_delay_ms: 0 }, dryRun: false, host });
  const ex = new Executor(rt, host);
  const res = await ex.runTop(flow);

  assert.equal(res.status, 'success');
  assert.equal(clicks, 1, 'transient OCR occlusion during grace window must not trigger a duplicate click');
});

test('GAP-28 (SDK Bugfix): meo.readNumber forwards custom pattern and min/max options to extractNumber', async () => {
  const flow = {
    schema_version: 2,
    id: 'flow_readnum_test',
    name: 'ReadNumber Pattern Test',
    project: 'global',
    kind: 'main',
    mode: 'script',
    script: `
      const price = await meo.readNumber('10,10,200,40', { pattern: '\\\\d+(?:\\\\.\\\\d+)?', min: 100, max: 999 });
      meo.setVar('price', price);
    `,
    nodes: [{ id: 'n_1', type: 'control.start', x: 0, y: 0, title: '开始', values: {} }],
    edges: [],
  };

  const host = {
    emit() {},
    async findWindow() { return makeWinInfo('Shop UI'); },
    async windowInfo() { return makeWinInfo('Shop UI'); },
    async captureClient() { return { captureId: 1, width: 1812, height: 1017 }; },
    async ocrCapture() {
      return {
        ok: true,
        lines: [
          { text: 'Lv 5', x: 20, y: 20, left: 10, top: 10, width: 30, height: 20, score: 1 },
          { text: 'Price 249.50', x: 100, y: 20, left: 60, top: 10, width: 80, height: 20, score: 1 },
        ],
      };
    },
  };

  const rt = new RunRuntime({ runId: 'r_readnum', flow, settings: { step_delay_ms: 0 }, dryRun: false, host });
  const ex = new Executor(rt, host);
  const res = await ex.runTop(flow);

  assert.equal(res.status, 'success');
  assert.equal(rt.variables.price, 249.5);
});

async function simulateHeroLotteryFlow({
  startCoins = 746,
  startSlots = 1,
  reloadResetsSlots = true,
  pullOutcomes = ['miss', 'miss', 'miss'], // 'miss' | 'great'
  swallowClicks = [], // 1-based click indices that are swallowed (no coin deduction)
  flashPollsOnPull = {}, // 1-based pull index -> number of empty OCR frames before coin appears
}) {
  const flowPath = path.join(repoRoot, 'data', 'flows', 'flow_45aa5bbeec.json');
  const flow = JSON.parse(fs.readFileSync(flowPath, 'utf8'));
  // Speed up waits for deterministic test execution without changing logic
  for (const n of flow.nodes) {
    if (n.id === 'n_45aa_67') {
      n.values.retryInterval = 0.25;
      n.values.afterClickWait = 0.02;
      n.values.settleDelay = 0.01;
    } else if (n.id === 'n_45aa_69') {
      n.values.timeout = 0.2;
      n.values.interval = 0.02;
    } else if (n.type === 'control.loop') {
      n.values.interval = 0.01;
    }
  }

  let coins = startCoins;
  let yellowSlots = startSlots;
  let enhancementClicks = 0;
  let actualPulls = 0;
  let flashRemaining = 0;
  let roundFinishedBySubflow = false;
  let capSeq = 0;
  const subflowCalls = [];
  const logs = [];

  const swallowSet = new Set(swallowClicks);

  const host = {
    emit(ev) {
      if (ev.type === 'log') logs.push(ev);
    },
    async findWindow() { return makeWinInfo('Switching Heroes'); },
    async windowInfo() { return makeWinInfo('Switching Heroes'); },
    async resizeWindow() { return true; },
    async focusWindow() { return true; },
    async captureClient() { return { captureId: ++capSeq, width: 1812, height: 1017 }; },
    async regionDiff() { return { meanDiff: 0.2 }; },
    async checkPixels() { return { matched: true, matchedCount: 4, totalCount: 4, samples: [] }; },
    async colorRatio(_capId, _color, _tol, region) {
      const reg = String(region);
      const slots2to10Yellow = yellowSlots >= 2;
      if (reg === '778,638,354,32' || reg === '788,650,357,26') {
        return { found: slots2to10Yellow, ratio: slots2to10Yellow ? 0.15 : 0, count: slots2to10Yellow ? 600 : 0 };
      }
      if (reg === '1044,446,38,32') {
        return { found: true, ratio: 0.18, count: 180 };
      }
      // Individual probability slot ROI from n_45aa_187: `${Math.round(746 + i * 40.5)},636,24,32`
      const m = /^(\d+),636,24,32$/.exec(reg);
      if (m) {
        const rx = Number(m[1]);
        const idx = Math.round((rx - 746) / 40.5);
        const active = idx >= 0 && idx < yellowSlots;
        return { found: active, ratio: active ? 0.55 : 0.01, count: active ? 420 : 5 };
      }
      return { found: false, ratio: 0, count: 0 };
    },
    async click(sx, sy) {
      // Enhancement button at (940, 825) (legacy 949, 838)
      if (Math.abs(sx - 940) <= 25 && Math.abs(sy - 825) <= 25) {
        enhancementClicks += 1;
        if (!swallowSet.has(enhancementClicks)) {
          actualPulls += 1;
          coins = Math.max(0, coins - 2);
          const outcome = pullOutcomes[actualPulls - 1] || 'miss';
          yellowSlots = outcome === 'great' ? 1 : Math.min(10, yellowSlots + 1);
          flashRemaining = Number(flashPollsOnPull[actualPulls] || 0);
        }
      }
      return { ok: true };
    },
    async ocrCapture(_capId, region) {
      const reg = String(region);
      // Match all coin ROIs (borderless inner ROI 1104,95,77,20 + padded/legacy fallback ROIs)
      const rm = /^(\d+),(\d+),(\d+),(\d+)$/.exec(reg);
      if (rm) {
        const rx = Number(rm[1]);
        const ry = Number(rm[2]);
        if (rx >= 1070 && rx <= 1120 && ry >= 80 && ry <= 105) {
          if (flashRemaining > 0) {
            flashRemaining -= 1;
            return { ok: true, lines: [] };
          }
          return { ok: true, lines: [{ text: String(coins), x: 1120, y: 110, left: 1090, top: 96, width: 55, height: 28, score: 1 }] };
        }
        if (reg === '726,722,124,38') {
          return { ok: true, lines: [{ text: `${yellowSlots * 10}%`, x: 780, y: 740, left: 730, top: 724, width: 80, height: 30, score: 1 }] };
        }
      }
      return { ok: true, lines: [] };
    },
    async loadFlow(flowId) {
      subflowCalls.push(flowId);
      // Initial baseline save (`flow_6aa47df411` before any pulls) or pre-pull reload returns success.
      // After at least 1 pull, record the save or reload subflow call and drop coins to 0
      // so the outer loop terminates cleanly after 1 full round.
      if (actualPulls > 0) {
        roundFinishedBySubflow = true;
        coins = 0;
        yellowSlots = 1;
      } else if (flowId === 'flow_4a50102b35' && reloadResetsSlots) {
        yellowSlots = 1;
      }
      return {
        schema_version: 2,
        id: flowId,
        name: `Stub ${flowId}`,
        mode: 'script',
        script: 'return { port: "then" };',
        nodes: [{ id: 's1', type: 'control.start', x: 0, y: 0, values: {} }],
        edges: [],
      };
    },
  };

  const rt = new RunRuntime({
    runId: `r_hero_${Date.now()}`,
    flow,
    settings: { step_delay_ms: 0 },
    dryRun: false,
    host,
    options: { pulls_per_round: 3, coins_per_pull: 2, bg_preference: 'foreground' },
  });
  const ex = new Executor(rt, host);
  const res = await ex.runTop(flow);
  return {
    status: res.status,
    vars: rt.variables,
    enhancementClicks,
    actualPulls,
    subflowCalls,
    roundFinishedBySubflow,
    logs,
  };
}

const HAS_LOCAL_LOTTERY_FLOW = fs.existsSync(path.join(repoRoot, 'data', 'flows', 'flow_45aa5bbeec.json'));
const HAS_LOCAL_GPG_FLOWS = ['flow_26f4966a86', 'flow_cf37669e8d', 'flow_de4fda4625', 'flow_eef92b4760']
  .every((fid) => fs.existsSync(path.join(repoRoot, 'data', 'flows', `${fid}.json`)));

test('flow_45aa5bbeec (3-pull strategy): Pull #1 Great Success -> 1 click, recognized, and saved immediately', { skip: !HAS_LOCAL_LOTTERY_FLOW && 'Local flow fixture not present' }, async () => {
  const r = await simulateHeroLotteryFlow({ pullOutcomes: ['great'] });
  assert.equal(r.actualPulls, 1);
  assert.equal(r.enhancementClicks, 1);
  assert.equal(r.vars.wins, 1);
  assert.equal(r.vars.reloads, 0);
  assert.equal(r.vars.recoveries, 0);
  // First call is baseline save, second call is Great Success save
  assert.deepEqual(r.subflowCalls, ['flow_6aa47df411', 'flow_6aa47df411']);
});

test('flow_45aa5bbeec (3-pull strategy): Pull #2 Great Success -> 2 clicks, recognized, and saved immediately', { skip: !HAS_LOCAL_LOTTERY_FLOW && 'Local flow fixture not present' }, async () => {
  const r = await simulateHeroLotteryFlow({ pullOutcomes: ['miss', 'great'] });
  assert.equal(r.actualPulls, 2);
  assert.equal(r.enhancementClicks, 2);
  assert.equal(r.vars.wins, 1);
  assert.equal(r.vars.reloads, 0);
  assert.equal(r.vars.recoveries, 0);
  assert.deepEqual(r.subflowCalls, ['flow_6aa47df411', 'flow_6aa47df411']);
});

test('flow_45aa5bbeec (3-pull strategy): Pull #3 Great Success -> 3 clicks, recognized, and saved immediately', { skip: !HAS_LOCAL_LOTTERY_FLOW && 'Local flow fixture not present' }, async () => {
  const r = await simulateHeroLotteryFlow({ pullOutcomes: ['miss', 'miss', 'great'] });
  assert.equal(r.actualPulls, 3);
  assert.equal(r.enhancementClicks, 3);
  assert.equal(r.vars.wins, 1);
  assert.equal(r.vars.reloads, 0);
  assert.equal(r.vars.recoveries, 0);
  assert.deepEqual(r.subflowCalls, ['flow_6aa47df411', 'flow_6aa47df411']);
});

test('flow_45aa5bbeec (3-pull strategy): 3 misses -> strictly 3 pulls (never 4), triggers A/B reload', { skip: !HAS_LOCAL_LOTTERY_FLOW && 'Local flow fixture not present' }, async () => {
  const r = await simulateHeroLotteryFlow({ pullOutcomes: ['miss', 'miss', 'miss', 'miss'] });
  assert.equal(r.actualPulls, 3, 'must strictly stop at 3 pulls and never perform a 4th pull');
  assert.equal(r.enhancementClicks, 3);
  assert.equal(r.vars.wins, 0);
  assert.equal(r.vars.reloads, 1);
  assert.equal(r.vars.recoveries, 0);
  assert.deepEqual(r.subflowCalls, ['flow_6aa47df411', 'flow_4a50102b35']);
});

test('flow_45aa5bbeec (3-pull strategy): Great Success with transient flash occlusion -> no double-click, saved properly', { skip: !HAS_LOCAL_LOTTERY_FLOW && 'Local flow fixture not present' }, async () => {
  const r = await simulateHeroLotteryFlow({
    pullOutcomes: ['great', 'miss'],
    flashPollsOnPull: { 1: 3 },
  });
  assert.equal(r.actualPulls, 1);
  assert.equal(r.enhancementClicks, 1);
  assert.equal(r.vars.wins, 1);
  assert.equal(r.vars.reloads, 0);
  assert.equal(r.vars.recoveries, 0);
});

test('flow_45aa5bbeec (3-pull strategy): Swallowed 1st click retries cleanly and recognizes Great Success on effective pull', { skip: !HAS_LOCAL_LOTTERY_FLOW && 'Local flow fixture not present' }, async () => {
  const r = await simulateHeroLotteryFlow({
    pullOutcomes: ['great'],
    swallowClicks: [1],
  });
  assert.equal(r.enhancementClicks, 2);
  assert.equal(r.actualPulls, 1);
  assert.equal(r.vars.wins, 1);
  assert.equal(r.vars.reloads, 0);
  assert.equal(r.vars.recoveries, 0);
});

test('input.click_until recovers cleanly from transient SendInput error 5 on early attempt', async () => {
  const flow = newFlow('Transient SendInput Retry');
  const start = flow.nodes[0];
  const click = addNode(flow, 'input.click_until', 200, 220, 'Retry Click', {
    x: 400,
    y: 300,
    verify: 'window_appear',
    verifyValue: 'Target App',
    maxAttempts: 3,
    retryInterval: 0.2,
    afterClickWait: 0.02,
    settleDelay: 0.01,
    focus: false,
  });
  const okEnd = addNode(flow, 'control.end', 420, 180, 'OK', { status: 'success' });
  const failEnd = addNode(flow, 'control.end', 420, 280, 'Fail', { status: 'failed' });
  addEdge(flow, start.id, 'out', click.id, 'in');
  addEdge(flow, click.id, 'success', okEnd.id, 'in');
  addEdge(flow, click.id, 'failed', failEnd.id, 'in');

  let clicks = 0;
  let spawned = false;
  const host = {
    emit() {},
    async findWindow(title) {
      if (String(title || '').includes('Target App')) return spawned ? makeWinInfo('Target App') : null;
      return makeWinInfo('Launcher');
    },
    async windowInfo() { return makeWinInfo('Launcher'); },
    async focusWindow() { return true; },
    async captureClient() { return { captureId: 1, width: 1897, height: 1028 }; },
    async click() {
      clicks += 1;
      if (clicks === 1) throw new Error('Windows accepted 0 of 1 input events (SendInput, last error 5)');
      spawned = true;
      return { ok: true };
    },
  };

  const rt = new RunRuntime({ runId: 'r_sendinput_retry', flow, settings: { step_delay_ms: 0 }, dryRun: false, host });
  const ex = new Executor(rt, host);
  const res = await ex.runTop(flow);

  assert.equal(res.status, 'success');
  assert.equal(clicks, 2);
});

test('GPG dynamic Play button locator (flow_26f4966a86 & flow_cf37669e8d): hits exact DPI-independent button and validates all 4 flows', { skip: !HAS_LOCAL_GPG_FLOWS && 'Local flow fixtures not present' }, async () => {
  const { validate } = require('../src/shared/validation');
  for (const fid of ['flow_26f4966a86', 'flow_cf37669e8d', 'flow_de4fda4625', 'flow_eef92b4760']) {
    const f = JSON.parse(fs.readFileSync(path.join(repoRoot, 'data', 'flows', `${fid}.json`), 'utf8'));
    const issues = validate(f);
    const errors = (Array.isArray(issues) ? issues : (issues.errors || [])).filter((x) => (x?.level || 'error') === 'error');
    assert.equal(errors.length, 0, `${fid} validation errors: ${JSON.stringify(errors)}`);
  }

  // Test flow_26f4966a86 n_26f4_19 dynamic OCR+HSV locator at 100% DPI (Child Session: Play @ 1401,225)
  const fHome = JSON.parse(fs.readFileSync(path.join(repoRoot, 'data', 'flows', 'flow_26f4966a86.json'), 'utf8'));
  const n19 = fHome.nodes.find((n) => n.id === 'n_26f4_19');
  assert.equal(n19.type, 'code.script');

  const mini = newFlow('Test n_26f4_19');
  const start = mini.nodes[0];
  const node = { ...n19, id: 'n_test_19', values: { ...n19.values, code: n19.values.code.replace('12000', '400').replace('sleep(2.0)', 'sleep(0.02)').replace('sleep(1.5)', 'sleep(0.01)').replace('sleep(0.5)', 'sleep(0.02)') } };
  mini.nodes.push(node);
  const okEnd = addNode(mini, 'control.end', 420, 180, 'OK', { status: 'success' });
  const failEnd = addNode(mini, 'control.end', 420, 280, 'Fail', { status: 'failed' });
  addEdge(mini, start.id, 'out', node.id, 'in');
  addEdge(mini, node.id, 'true', okEnd.id, 'in');
  addEdge(mini, node.id, 'failed', failEnd.id, 'in');

  const clickedPoints = [];
  let gameLaunched = false;
  const host = {
    emit() {},
    async findWindow(title) {
      if (String(title || '').includes('Switching Heroes')) return gameLaunched ? makeWinInfo('Switching Heroes') : null;
      return { ...makeWinInfo('Google Play 游戏'), client_width: 1897, client_height: 1028 };
    },
    async windowInfo() { return { ...makeWinInfo('Google Play 游戏'), client_width: 1897, client_height: 1028 }; },
    async focusWindow() { return true; },
    async captureClient() { return { captureId: 1, width: 1897, height: 1028 }; },
    async ocrCapture() {
      return {
        ok: true,
        lines: [{ text: 'Switching Heroes', left: 732, top: 179, width: 187, height: 25, x: 825, y: 191, score: 1 }],
      };
    },
    async hsvBlobAnalyze(params) {
      // Verify ROI covers the exact row of Switching Heroes to the right of title
      const [rx, ry, rw, rh] = String(params.region).split(',').map(Number);
      assert.ok(rx <= 1401 && rx + rw >= 1401, `ROI X [${rx}, ${rx + rw}] must include 1401`);
      assert.ok(ry <= 225 && ry + rh >= 225, `ROI Y [${ry}, ${ry + rh}] must include 225`);
      return { found: true, count: 1, x: 1401.3, y: 225.2, area: 95 };
    },
    async click(sx, sy) {
      clickedPoints.push([sx, sy]);
      if (Math.abs(sx - 1401) <= 5 && Math.abs(sy - 225) <= 5) gameLaunched = true;
      return { ok: true };
    },
  };

  const rt = new RunRuntime({ runId: 'r_gpg_play', flow: mini, settings: { step_delay_ms: 0 }, dryRun: false, host, executionMode: 'child_session' });
  const ex = new Executor(rt, host);
  const res = await ex.runTop(mini);

  assert.equal(res.status, 'success');
  assert.deepEqual(clickedPoints, [[1401, 225]]);
});
