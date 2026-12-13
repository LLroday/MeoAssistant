import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createNavigationModeArbiter } = require('../src/engine/nav/mode-arbiter.js');
const { scanOpenCorridor, tryVaultLowObstacle } = require('../src/engine/nav/wall-follower.js');
const { resolveProbeWindow, isExcludedHostWindow } = require('../src/backend/probe-window.js');
const { selectNearestMapPin, clusterNearbyPins } = require('../src/engine/ui-map-pin.js');
const { inspectSelectableCards } = require('../src/engine/ui-card-shelf.js');
const { traceGuidePath } = require('../src/engine/nav/guide-path-tracer.js');
const { findRingVerifiedBlob } = require('../src/engine/vision-verify.js');
const { rankCandidates, optimizePolyomino } = require('../src/engine/solver.js');
const { extractRatio } = require('../src/engine/ocr.js');
const { clickUntilChanged, reachState } = require('../src/engine/ui-state-machine.js');

test('DEBT-07 mode-arbiter: holds solid road across crosswalk dropout and rejects >=65deg off-road cliff snap', () => {
  const arb = createNavigationModeArbiter({ closeDistThreshold: 18, solidHoldMs: 1800 });
  const est = { known: true, yaw: 0, errorTo: (b) => b };

  const e1 = arb.evaluateGuide({
    nowMs: 1000,
    guide: { found: true, pathType: 'solid', worldBearing: 90, curvatureDeg: 10 },
    curDist: 100,
    est,
  });
  assert.equal(e1.isSolidRoad, true);

  // 600ms later crosswalk dropout -> solid hysteresis holds lastSolidWorldBearing = 90
  const e2 = arb.evaluateGuide({
    nowMs: 1600,
    guide: { found: true, pathType: 'dashed', worldBearing: 180 },
    curDist: 95,
    est,
  });
  assert.equal(e2.isSolidRoad, true);
  assert.equal(e2.effSteerWorldBearing, 90);

  // After solid hold expires, dashed cliff snap 110deg away from trueTargetWorldBearing 10deg is rejected
  const e3 = arb.evaluateGuide({
    nowMs: 4000,
    guide: { found: true, pathType: 'dashed', worldBearing: 110, targetWorldBearing: 10 },
    curDist: 100,
    est,
  });
  assert.equal(e3.isSolidRoad, false);
  assert.equal(e3.roadSnapDivergent, true);
  assert.equal(e3.effSteerWorldBearing, 10);
});

test('DEBT-07 wall-follower: scanOpenCorridor turns to highest openness step & tryVaultLowObstacle verifies flow recovery', async () => {
  const turns = [];
  let idx = 0;
  const opennessSeq = [0.2, 0.9, 0.3, 0.1];
  const sdk = {
    moveRelative: async (dx) => turns.push(dx),
    sleep: async () => {},
    key: async () => {},
    vision: {
      forwardProbe: async () => ({
        openness: { center: opennessSeq[idx++ % opennessSeq.length], left: 0.3, right: 0.3 },
        centerOccluded: false,
        stalledByFlow: false,
      }),
    },
  };
  const scan = await scanOpenCorridor(sdk, { steps: 4, fullTurnPx: 400, settleSec: 0.03 });
  assert.equal(scan.ok, true);
  assert.equal(scan.bestStep, 1);

  const vaulted = await tryVaultLowObstacle(sdk, { useForwardProbe: true, jumpKey: 'space' });
  assert.equal(vaulted, true);
});

test('GAP-82 probe-window: excludes IDE & MeoAssistant self windows by default and fails loud when game closed', async () => {
  const ideWin = { hwnd: 101, title: 'AppName Task Review - Visual Studio Code', process_name: 'Code.exe', client_width: 1920, client_height: 1080 };
  const selfWin = { hwnd: 102, title: '妙妙助手', process_name: 'electron.exe', client_width: 1200, client_height: 800 };
  const gameWin = { hwnd: 202, title: 'AppName  ', process_name: 'GameClient.exe', class_name: 'UnrealWindow', client_width: 1600, client_height: 900 };

  assert.equal(isExcludedHostWindow(ideWin, { title: 'AppName' }), true);
  assert.equal(isExcludedHostWindow(selfWin, { title: 'AppName' }), true);
  assert.equal(isExcludedHostWindow(gameWin, { title: 'AppName' }), false);

  // When game is closed and only IDE matches substring -> Fail-Loud instead of hijacking IDE!
  const mockClosedWh = {
    call: async (op) => (op === 'find_window' ? ideWin : [ideWin, selfWin]),
  };
  const resClosed = await resolveProbeWindow({ mode: 'local', winhelper: mockClosedWh, query: { title: 'AppName' } });
  assert.equal(resClosed.found, false);
  assert.match(resClosed.error, /已自动跳过 IDE\/自身宿主窗口/);

  // When game is open -> skips IDE hit and picks genuine game window!
  const mockOpenWh = {
    call: async (op) => (op === 'find_window' ? ideWin : [ideWin, gameWin]),
  };
  const resOpen = await resolveProbeWindow({ mode: 'local', winhelper: mockOpenWh, query: { title: 'AppName' } });
  assert.equal(resOpen.found, true);
  assert.equal(resOpen.window.hwnd, 202);
});

test('GAP-86 selectNearestMapPin: merges split ring blobs, sorts nearest to target, and respects skipValid', async () => {
  const merged = clusterNearbyPins([{ x: 500, y: 300 }, { x: 500, y: 320 }, { x: 700, y: 300 }], 30);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].y, 310);

  const clicked = [];
  const sdk = {
    scan: async () => ({
      results: {
        __map_target: { blobs: [{ cx: 800, cy: 450, area: 80 }] },
        __map_pin_0: { blobs: [{ cx: 840, cy: 450 }, { cx: 840, cy: 468 }, { cx: 920, cy: 450 }] },
      },
    }),
    click: async (x, y) => clicked.push([x, y]),
    log: () => {},
  };

  const res = await selectNearestMapPin(sdk, {
    pinPreds: [{ region: '100,100,1400,700', hMin: 330, hMax: 20 }],
    targetPred: { region: '100,100,1400,700', hMin: 170, hMax: 200 },
    skipValid: 1,
    verifyPin: async ({ pin }) => ({ valid: true, confirmPoint: { x: 1300, y: 800 }, title: `Pin@${pin.x}` }),
  });
  assert.equal(res.ok, true);
  assert.equal(res.pin.x, 920); // skipped nearest pin @840, confirmed 2nd valid @920
});

test('GAP-87 traceGuidePath targetHsv & findRingVerifiedBlob: single-frame target fusion and UI-masked ring verify', async () => {
  let scanCalls = 0;
  const sdkGuide = {
    scan: async (checks) => {
      scanCalls += 1;
      assert.equal(checks.length, 2);
      return {
        results: {
          guide_native: { nativeGuide: true, found: true, pathType: 'dashed', stanleyBearingDeg: 110 },
          guide_target: { blobs: [{ cx: 124, cy: 60, area: 35 }] }, // due North (0 deg) of center (124, 110)
        },
      };
    },
  };
  const gps = await traceGuidePath(sdkGuide, {
    region: '40,26,168,168',
    centerX: 124,
    centerY: 110,
    radiusPx: 76,
    native: true,
    targetHsv: { hMin: 168, hMax: 206, minRadiusPx: 20, maxRadiusPx: 88 },
  });
  assert.equal(scanCalls, 1);
  assert.equal(gps.targetFound, true);
  assert.equal(gps.targetWorldBearing, 0);

  const sdkBeacon = {
    scan: async (checks) => {
      if (checks[0].id === '__rv_core') {
        return {
          results: {
            __rv_core: {
              blobs: [
                { cx: 100, cy: 100, width: 16, height: 16, area: 90 }, // inside UI exclude rect
                { cx: 790, cy: 430, width: 18, height: 18, area: 95 }, // valid beacon with dark ring
                { cx: 900, cy: 430, width: 18, height: 18, area: 95 }, // bright glare without dark ring
              ],
            },
          },
        };
      }
      return {
        results: {
          __rv_ring_0: { ratio: 0.42 },
          __rv_ring_1: { ratio: 0.04 },
        },
      };
    },
  };
  const bHit = await findRingVerifiedBlob(sdkBeacon, {
    region: '90,140,1420,580',
    coreHsv: { hMin: 168, hMax: 204 },
    excludeRegions: [[0, 0, 215, 205]],
    ringHsv: { vMax: 46 },
    minRingRatio: 0.2,
  });
  assert.equal(bHit.found, true);
  assert.equal(bHit.x, 790);
});

test('GAP-88 & GAP-81: inspectSelectableCards multi-pick, rankCandidates budget/replace & optimizePolyomino maxEvaluations', async () => {
  const clicks = [];
  const sdk = {
    click: async (x, y) => clicks.push([x, y]),
  };
  const pack = await inspectSelectableCards(sdk, {
    pickCount: 2,
    minAcceptScore: 100,
    slots: [{ x: 500, y: 400 }, { x: 700, y: 400 }, { x: 900, y: 400 }],
    readCard: async ({ index }) => ({ score: [80, 210, 180][index], name: `Card${index}` }),
    evaluate: (info) => info,
    confirmPoint: { x: 1395, y: 755 },
  });
  assert.equal(pack.action, 'selected');
  assert.deepEqual(pack.selected.map((s) => s.cardInfo.name), ['Card1', 'Card2']);
  // Each inspected card clicked twice (read + unselect), then 2 winners clicked once, then confirm clicked once = 6 + 2 + 1 = 9
  assert.equal(clicks.length, 9);

  // GAP-81/88 rankCandidates with budget, reserve & sell-weakest replacement
  const plan = rankCandidates({
    candidates: [
      { id: 'epic', price: 8, ev: 260 },
      { id: 'mid', price: 6, ev: 130 },
    ],
    evaluate: (c) => ({ score: c.ev }),
    budget: 6,
    reserve: 0,
    maxSlots: 0,
    ownedItems: [{ id: 'weak_econ', score: 50, refund: 3 }],
    replaceDelta: 65,
  });
  assert.equal(plan.selected.length, 1);
  assert.equal(plan.selected[0].candidate.id, 'epic');
  assert.equal(plan.replacements.length, 1);
  assert.equal(plan.replacements[0].sell.id, 'weak_econ');
  assert.equal(plan.remainingBudget, 1); // 6 + 3 refund - 8 cost

  // GAP-81 optimizePolyomino deterministic maxEvaluations cap
  const sol = optimizePolyomino({
    grid: { width: 5, height: 5 },
    pieces: [{ id: 'A', w: 2, h: 1 }, { id: 'B', w: 1, h: 1 }, { id: 'C', w: 2, h: 2 }],
    evaluate: (placed) => placed.length * 10,
    maxEvaluations: 15,
    timeBudgetMs: 2000,
  });
  assert.equal(sol.ok, true);
  assert.ok(sol.evaluations <= 20, `expected bounded evaluations near 15, got ${sol.evaluations}`);
});

test('GAP-89: extractRatio handles thousands commas & spaces, clickUntilChanged retries focus-swallow & reachState converges', async () => {
  const rComma = extractRatio([{ text: 'Score: 0 / 1,200' }], { minTotal: 50 });
  assert.equal(rComma.found, true);
  assert.equal(rComma.total, 1200);

  const rSpace = extractRatio([{ text: '752 / 1 800' }], { minTotal: 50 });
  assert.equal(rSpace.found, true);
  assert.equal(rSpace.current, 752);
  assert.equal(rSpace.total, 1800);

  let clickCnt = 0;
  const sdk = {
    click: async () => { clickCnt += 1; },
    sleep: async () => {},
  };
  const clk = await clickUntilChanged(sdk, 1320, 580, {
    maxTries: 3,
    after: 0.05,
    verify: async ({ attempt }) => attempt >= 2,
  });
  assert.equal(clk.ok, true);
  assert.equal(clk.attempts, 2);

  let step = 0;
  const nav = await reachState(sdk, 'hub', {
    maxTicks: 5,
    tickIntervalSec: 0.01,
    isTarget: async () => step >= 2,
    routes: [
      { id: 'menu', priority: 50, when: async () => step < 2, act: async () => { step += 1; } },
    ],
  });
  assert.equal(nav.reached, true);
  assert.equal(step, 2);
});
