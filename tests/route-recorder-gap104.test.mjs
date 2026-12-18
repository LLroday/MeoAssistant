import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { normalizeRouteDoc, computeRouteStats } = require('../src/backend/route-recorder');
const { createActuator } = require('../src/engine/locomotion');
const { normalizeWaypoints, smoothRoutePoints, followRoute } = require('../src/engine/route-follower');
const winhelper = require('../src/engine/winhelper');

test('GAP-104: normalizeWaypoints, smoothRoutePoints, and normalizeRouteDoc preserve deltaZ/hover/sprint and legacy climbMs/descendMs', () => {
  const raw = [
    { x: 100, y: 100, deltaZ: 16.5, hover: true, heading: 90 },
    { x: 240, y: 100, sprint: true, deltaZ: -12.0 },
    { x: 380, y: 240, tag: 'landmark', pauseSec: 1.5, climbMs: 900 },
  ];
  const wps = normalizeWaypoints(raw);
  assert.equal(wps[0].deltaZ, 16.5);
  assert.equal(wps[0].hover, true);
  assert.equal(wps[1].deltaZ, -12);
  assert.equal(wps[1].sprint, true);
  assert.equal(wps[2].climbMs, 900);

  const smoothed = smoothRoutePoints(raw, { preserveObjects: true, passes: 0, maxSegmentPx: 140 });
  assert.ok(smoothed.some((p) => p.deltaZ === 16.5 && p.hover === true));
  assert.ok(smoothed.some((p) => p.deltaZ === -12 && p.sprint === true));

  const doc = normalizeRouteDoc({ name: 'test_rec', strokes: [{ label: 'S1', points: raw }] });
  assert.equal(doc.strokes[0].points[0].deltaZ, 16.5);
  assert.equal(doc.strokes[0].points[1].deltaZ, -12);
  assert.equal(computeRouteStats(doc).actionCount, 3);
});

test('GAP-104: Actuator changeAltitude adapts game-agnostic deltaZ across hold, multi_jump, and skill_combo modes', async () => {
  const keyLog = [];
  const mockSdk = {
    key: async (k, mode, ms) => { keyLog.push({ k, mode, ms }); },
    sleep: async () => {},
    moveRelative: async () => {},
  };

  // 1) Continuous flight hold mode (moving applies forwardClimbGain=1.5)
  const flightAct = createActuator(mockSdk, {
    preset: 'flight_3d',
    ascendKey: 'space',
    descendKey: 'ctrl',
    verticalProfile: { mode: 'hold', upRateMps: 8, downRateMps: 8, forwardClimbGain: 1.5 },
  });
  const rUpMoving = await flightAct.changeAltitude(12, { moving: true });
  assert.equal(rUpMoving.mode, 'hold');
  assert.equal(rUpMoving.durationMs, 1000); // 12m / (8 * 1.5) = 1.0s
  const rUpHover = await flightAct.changeAltitude(12, { moving: false });
  assert.equal(rUpHover.durationMs, 1500); // 12m / 8 = 1.5s
  const rDown = await flightAct.changeAltitude(-8, { moving: true });
  assert.equal(rDown.durationMs, 1000); // 8m / 8 = 1.0s

  // 2) Discrete multi_jump mode (e.g. ground/double-jump game)
  keyLog.length = 0;
  const jumpAct = createActuator(mockSdk, {
    preset: 'wasd_mouse',
    jumpKey: 'space',
    verticalProfile: { mode: 'multi_jump', jumpHeightM: 3.5, maxJumps: 3, jumpTapMs: 55, jumpIntervalMs: 10 },
  });
  const rJump = await jumpAct.changeAltitude(9.5); // ceil(9.5 / 3.5) = 3 jumps
  assert.equal(rJump.mode, 'multi_jump');
  assert.equal(rJump.jumps, 3);
  assert.equal(keyLog.filter((e) => e.k === 'space').length, 3);

  // 3) Skill combo mode (e.g. grapple/wind updraft)
  keyLog.length = 0;
  const skillAct = createActuator(mockSdk, {
    preset: 'wasd_mouse',
    verticalProfile: {
      mode: 'skill_combo',
      heightPerCycleM: 10,
      maxCycles: 4,
      climbSteps: [{ key: 'e', holdMs: 60, waitMs: 10 }, { key: 'space', holdMs: 50 }],
    },
  });
  const rSkill = await skillAct.changeAltitude(18); // ceil(18 / 10) = 2 cycles
  assert.equal(rSkill.mode, 'skill_combo');
  assert.equal(rSkill.cycles, 2);
  assert.equal(keyLog.filter((e) => e.k === 'e').length, 2);
  assert.equal(keyLog.filter((e) => e.k === 'space').length, 2);
});

test('GAP-104: followRoute faithfully plays back deltaZ (hover vs flying) and respects recorded-action grace window', async () => {
  const events = [];
  let x = 0;
  let moving = false;

  const mockSdk = {
    log: () => {},
    sleep: async () => {},
    key: async () => {},
    moveRelative: async () => {},
    runLoop: async (_hz, tickFn) => {
      let stopped = false;
      let reason = 'completed';
      let ticks = 0;
      const state = { tick: 0, stop: (r = 'stopped') => { stopped = true; reason = r; } };
      for (let i = 0; i < 40 && !stopped; i += 1) {
        ticks += 1;
        state.tick = ticks;
        if (moving) x += 40;
        await tickFn(state);
      }
      return { ok: true, ticks, elapsedSec: ticks * 0.1, reason };
    },
  };

  const mockActuator = {
    preset: 'flight_3d',
    setForward: async (want) => { moving = Boolean(want); events.push({ op: 'forward', want: moving, x }); return { ok: true }; },
    steerYaw: async () => {},
    adjustPitch: async () => {},
    ascend: async (opts) => { events.push({ op: 'ascend', ...opts, wasMoving: moving, x }); },
    descend: async (opts) => { events.push({ op: 'descend', ...opts, wasMoving: moving, x }); },
    changeAltitude: async (dz, opts) => { events.push({ op: 'changeAltitude', dz, ...opts, wasMoving: moving, x }); },
    reverse: async () => {},
    releaseAll: async () => { moving = false; },
  };

  const route = [
    { x: 0, y: 0 },
    { x: 120, y: 0, deltaZ: 14, hover: true }, // stationary hover climb (+14m)
    { x: 260, y: 0, deltaZ: 18 },              // flying climb (+18m, moving stays true!)
    { x: 420, y: 0 },
  ];

  const res = await followRoute(mockSdk, route, {
    flightMode: true,
    hz: 10,
    arriveRadiusPx: 45,
    headingSource: 'visual',
    actuator: mockActuator,
    altitudeControl: false,
    sampleElevation: () => 100,
    demTargetAglM: 15,
    demDescendMarginM: 10,
    getPose: async () => ({ found: true, x, y: 0, heading: 90 }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'arrived');
  const altCalls = events.filter((e) => e.op === 'changeAltitude' && e.reason === 'waypoint');
  assert.equal(altCalls.length, 2, 'both deltaZ waypoint actions should execute');
  assert.equal(altCalls[0].dz, 14);
  assert.equal(altCalls[0].wasMoving, false, 'hover: true deltaZ must pause forward movement');
  assert.equal(altCalls[1].dz, 18);
  assert.equal(altCalls[1].wasMoving, true, 'flying deltaZ must execute while moving forward');
  assert.equal(res.demDescents, 0, 'DEM must not immediately undo explicit recorded vertical moves during grace window');
});

test('GAP-104 Native WinHelper: Raw Input set_mouse_axis_lock registers and cleanly unregisters RIDEV_INPUTSINK', async () => {
  try {
    const on = await winhelper.call('set_mouse_axis_lock', {
      enabled: true,
      lockY: true,
      lockX: false,
      onlyWhenPointerLocked: true,
    }, 5000);
    assert.equal(on.ok, true);
    assert.equal(on.mode, 'raw_input_cancel');
    assert.equal(on.enabled, true);
    assert.equal(on.lockY, true);
    assert.equal(on.lockX, false);

    const st = await winhelper.call('get_mouse_axis_lock', {}, 3000);
    assert.equal(st.ok, true);
    assert.equal(st.mode, 'raw_input_cancel');
    assert.equal(st.enabled, true);

    const off = await winhelper.call('set_mouse_axis_lock', { enabled: false }, 5000);
    assert.equal(off.ok, true);
    assert.equal(off.enabled, false);
  } finally {
    await winhelper.call('set_mouse_axis_lock', { enabled: false }, 2000).catch(() => {});
    await winhelper.shutdown();
  }
});
