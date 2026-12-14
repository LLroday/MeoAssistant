import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { teleportToCoord } = require('../src/engine/nav/map-teleport');
const { followRoute } = require('../src/engine/route-follower');
const { getSdkDoc, VALID_MEO_SUB_PROPS, searchSdk } = require('../src/shared/sdk-registry.js');
const { validate } = require('../src/shared/validation.js');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { normalizeFlow } = require('../src/shared/flow');

// ─────────────────────────── teleportToCoord ───────────────────────────

function makeCallLog() {
  const log = [];
  return {
    log,
    sdk: {
      log: (m) => log.push(`log:${m}`),
      sleep: async () => {},
      checkStop: () => {},
    },
  };
}

test('GAP-100 teleportToCoord: full closed loop openMap -> switchRegion -> focusTarget -> confirm -> arrival -> verified', async () => {
  const { log, sdk } = makeCallLog();
  const events = [];
  const landed = { x: 1200, y: 3400 };

  const res = await teleportToCoord(sdk, {
    target: { x: 1180, y: 3410, name: '锚点A' },
    region: 'regionA',
    openMap: async (ctx) => { events.push(`openMap:${ctx.attempt}`); },
    switchRegion: async () => { events.push('switchRegion'); return true; },
    focusTarget: async (ctx) => { events.push(`focus:${ctx.target.x},${ctx.target.y}`); return true; },
    confirmTeleport: async () => { events.push('confirmTeleport'); return true; },
    waitArrival: async () => { events.push('waitArrival'); return { ok: true, pose: landed }; },
    mapTracker: { locate: async () => ({ found: true, x: landed.x, y: landed.y }) },
    arrivalTolerancePx: 200,
  });

  assert.equal(res.ok, true);
  assert.equal(res.attempts, 1);
  assert.equal(res.verified, true);
  assert.equal(res.region, 'regionA');
  assert.deepEqual(res.target, { x: 1180, y: 3410, name: '锚点A' });
  assert.ok(res.distancePx < 30, `landed distance should be small, got ${res.distancePx}`);
  assert.deepEqual(events, ['openMap:1', 'switchRegion', 'focus:1180,3410', 'confirmTeleport', 'waitArrival']);
  assert.ok(Array.isArray(log));
});

test('GAP-100 teleportToCoord: retries region switch failure then succeeds on the second attempt', async () => {
  const { sdk } = makeCallLog();
  let switchCalls = 0;

  const res = await teleportToCoord(sdk, {
    target: { x: 500, y: 500 },
    region: 'regionB',
    openMap: async () => {},
    switchRegion: async () => {
      switchCalls += 1;
      return switchCalls >= 2;
    },
    focusTarget: async () => true,
    confirmTeleport: async () => true,
    waitArrival: async () => true,
    maxAttempts: 3,
    betweenAttemptsSec: 0,
  });

  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(switchCalls, 2);
  assert.equal(res.verified, false, 'no mapTracker -> arrival stays unverified');
});

test('GAP-100 teleportToCoord: verifies the landed coordinate and retries when it misses arrivalTolerancePx', async () => {
  const { sdk } = makeCallLog();
  let locateCalls = 0;

  const res = await teleportToCoord(sdk, {
    target: { x: 1000, y: 1000 },
    openMap: async () => {},
    focusTarget: async () => true,
    confirmTeleport: async () => true,
    waitArrival: async () => true,
    mapTracker: {
      locate: async () => {
        locateCalls += 1;
        // First landing is 900px away from the target -> must retry; second is within tolerance.
        return locateCalls === 1
          ? { found: true, x: 1900, y: 1000 }
          : { found: true, x: 1030, y: 1010 };
      },
    },
    arrivalTolerancePx: 120,
    maxAttempts: 2,
    betweenAttemptsSec: 0,
  });

  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(locateCalls, 2);
  assert.equal(res.landed.x, 1030);
  assert.ok(res.distancePx < 40);
});

test('GAP-100 teleportToCoord: Fail-Loud when retries are exhausted (out of tolerance / arrival timeout / confirm failure)', async () => {
  const { sdk } = makeCallLog();

  await assert.rejects(
    () => teleportToCoord(sdk, {
      target: { x: 0, y: 0 },
      openMap: async () => {},
      focusTarget: async () => true,
      confirmTeleport: async () => true,
      waitArrival: async () => true,
      mapTracker: { locate: async () => ({ found: true, x: 999, y: 999 }) },
      arrivalTolerancePx: 100,
      maxAttempts: 2,
      betweenAttemptsSec: 0,
    }),
    (err) => {
      assert.match(err.message, /传送失败/);
      assert.match(err.message, /arrival_out_of_tolerance/);
      assert.equal(err.result.reason, 'arrival_out_of_tolerance');
      assert.equal(err.result.attempt, 2);
      return true;
    },
  );

  await assert.rejects(
    () => teleportToCoord(sdk, {
      target: { x: 0, y: 0 },
      openMap: async () => {},
      focusTarget: async () => true,
      confirmTeleport: async () => false,
      waitArrival: async () => true,
      maxAttempts: 2,
      betweenAttemptsSec: 0,
    }),
    /confirm_failed/,
  );

  await assert.rejects(
    () => teleportToCoord(sdk, {
      target: { x: 0, y: 0 },
      openMap: async () => {},
      focusTarget: async () => true,
      confirmTeleport: async () => true,
      waitArrival: async () => false,
      maxAttempts: 1,
    }),
    /arrival_timeout/,
  );

  // An exception thrown by a callback is retried, then surfaced with the original message
  await assert.rejects(
    () => teleportToCoord(sdk, {
      target: { x: 0, y: 0 },
      openMap: async () => { throw new Error('地图没打开'); },
      confirmTeleport: async () => true,
      waitArrival: async () => true,
      maxAttempts: 2,
      betweenAttemptsSec: 0,
    }),
    /地图没打开/,
  );
});

test('GAP-100 teleportToCoord: Fail-Loud on missing / contradictory configuration', async () => {
  const { sdk } = makeCallLog();
  await assert.rejects(() => teleportToCoord(sdk, { target: { x: 1, y: 2 }, confirmTeleport: async () => {}, waitArrival: async () => true }), /openMap/);
  await assert.rejects(() => teleportToCoord(sdk, { target: { x: 1, y: 2 }, openMap: async () => {}, waitArrival: async () => true }), /confirmTeleport/);
  await assert.rejects(() => teleportToCoord(sdk, { target: { x: 1, y: 2 }, openMap: async () => {}, confirmTeleport: async () => {} }), /waitArrival/);
  await assert.rejects(
    () => teleportToCoord(sdk, {
      target: { x: 1, y: 2 }, openMap: async () => {}, confirmTeleport: async () => {}, waitArrival: async () => true,
      region: 'regionA',
    }),
    /switchRegion/,
  );
  await assert.rejects(
    () => teleportToCoord(sdk, {
      openMap: async () => {}, confirmTeleport: async () => {}, waitArrival: async () => true,
      pinPreds: [{ hMin: 0, sMin: 0, vMin: 200 }],
    }),
    /verifyPin/,
  );
  await assert.rejects(
    () => teleportToCoord(sdk, { openMap: async () => {}, confirmTeleport: async () => {}, waitArrival: async () => true }),
    /target/,
  );
});

test('GAP-100 teleportToCoord: pin searching delegates to selectNearestMapPin and dryRun issues zero input', async () => {
  const { log, sdk } = makeCallLog();
  let scanCalls = 0;
  const clicked = [];
  sdk.scan = async () => {
    scanCalls += 1;
    return { results: { __map_pin_0: { blobs: [{ cx: 700, cy: 400 }, { cx: 720, cy: 430 }] } } };
  };
  sdk.click = async (x, y) => { clicked.push([x, y]); };

  const res = await teleportToCoord(sdk, {
    target: { x: 3000, y: 4000 },
    openMap: async () => {},
    confirmTeleport: async () => true,
    waitArrival: async () => true,
    pinPreds: [{ hMin: 200, hMax: 260, sMin: 80, vMin: 120 }],
    verifyPin: async () => ({ valid: true, confirmPoint: { x: 880, y: 900 } }),
    pinSelect: { zoomPasses: 1, centerX: 800, centerY: 450 },
    maxAttempts: 1,
  });

  assert.equal(res.ok, true);
  assert.equal(scanCalls, 1);
  assert.ok(res.pin && res.pin.ok === true, 'pin selection result must be returned');
  assert.ok(clicked.length >= 1, 'the pin must be clicked');
  assert.ok(clicked.some(([x, y]) => x === 880 && y === 900), 'confirmPoint must be clicked');
  assert.ok(Array.isArray(log));

  // dryRun: config validated, zero callbacks executed, plan returned
  const { sdk: drySdk } = makeCallLog();
  let touched = 0;
  const dry = await teleportToCoord(drySdk, {
    target: { x: 10, y: 20 },
    region: 'regionA',
    openMap: async () => { touched += 1; },
    switchRegion: async () => { touched += 1; },
    focusTarget: async () => { touched += 1; },
    confirmTeleport: async () => { touched += 1; },
    waitArrival: async () => { touched += 1; },
    mapTracker: { locate: async () => { touched += 1; return { found: true, x: 10, y: 20 }; } },
    dryRun: true,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(touched, 0, 'dryRun must never touch inputs');
  assert.deepEqual(dry.plan, ['openMap', 'switchRegion(regionA)', 'focusTarget', 'confirmTeleport', 'waitArrival', 'verifyArrival']);
});

// ─────────────────────────── RouteFollower onHopelessStuck ───────────────────────────

function createFakeSdk() {
  const events = [];
  const held = new Set();
  const sdk = {
    events,
    log: (m) => events.push({ type: 'log', msg: String(m) }),
    key: async (k, mode = 'press') => {
      events.push({ type: 'key', key: k, mode });
      if (mode === 'down') held.add(k);
      else if (mode === 'up') held.delete(k);
    },
    moveRelative: async (dx, dy) => { events.push({ type: 'moveRelative', dx, dy }); },
    sleep: async () => {},
    runLoop: async (hz, fn, opts = {}) => {
      let stopped = false;
      let reason = 'completed';
      let tick = 0;
      const stop = (r = 'stopped') => { stopped = true; reason = r; };
      const t0 = Date.now();
      while (!stopped && tick < 60) {
        tick += 1;
        await fn({ tick, elapsedSec: (Date.now() - t0) / 1000, stop });
      }
      if (opts.releaseKeysOnExit) {
        for (const k of [...held]) await sdk.key(k, 'up');
      }
      return { ticks: tick, reason, elapsedSec: (Date.now() - t0) / 1000 };
    },
  };
  return sdk;
}

/** Minimal fake locomotion actuator that records every call (incl. releaseAll). */
function createFakeActuator(log) {
  const rec = (name) => async (...args) => {
    log.push({ act: name, args });
    return { ok: true };
  };
  return {
    preset: 'wasd_mouse',
    setForward: rec('setForward'),
    steerYaw: rec('steerYaw'),
    adjustPitch: rec('adjustPitch'),
    ascend: rec('ascend'),
    descend: rec('descend'),
    reverse: rec('reverse'),
    strafe: rec('strafe'),
    jump: rec('jump'),
    recenterCamera: rec('recenterCamera'),
    releaseAll: rec('releaseAll'),
    isSprinting: () => false,
  };
}

test('GAP-100 RouteFollower: onHopelessStuck fires after consecutive local failures, raises all inputs first, and skip_to resumes the route', async () => {
  const sdk = createFakeSdk();
  const actLog = [];
  const shared = [];
  const origNow = Date.now;
  let fakeTime = 100000;
  Date.now = () => fakeTime;

  try {
    const route = [
      { x: 0, y: 0 },
      { x: 0, y: -100 },
      { x: 0, y: -200 },
      { x: 0, y: -300 },
      { x: 0, y: -400 },
    ];
    let hookCalls = 0;
    let hookArgs = null;
    let teleported = false;

    const act = createFakeActuator(actLog);
    const baseSetForward = act.setForward;
    act.setForward = async (wantMove, wantSprint, opts) => {
      shared.push(`setForward:${wantMove}`);
      return baseSetForward(wantMove, wantSprint, opts);
    };
    const baseRelease = act.releaseAll;
    act.releaseAll = async () => {
      shared.push('releaseAll');
      return baseRelease();
    };

    const res = await followRoute(sdk, route, {
      hz: 10,
      lookaheadPx: 30,
      arriveRadiusPx: 12,
      headingSource: 'visual',
      actuator: act,
      maxStuckRetries: 1,
      stuckWindowSec: 1.0,
      stuckMinDistPx: 12,
      hopelessStuckCycles: 2,
      skipOnStuck: true,
      getPose: async () => {
        fakeTime += 250;
        // Frozen at y=-50 until the upper layer "teleports" us onto the remaining waypoints
        return { found: true, state: 'tracking', x: 0, y: teleported ? -395 : -50, heading: 0 };
      },
      onHopelessStuck: async (args) => {
        hookCalls += 1;
        hookArgs = args;
        shared.push('onHopelessStuck');
        teleported = true;
        return { action: 'skip_to', nextIndex: 4, resetPos: { x: 0, y: -390 } };
      },
    });

    assert.ok(hookCalls >= 1, `onHopelessStuck must fire, called ${hookCalls} times`);
    assert.equal(hookArgs.stuckCycles, 2, 'the hook must only fire after hopelessStuckCycles consecutive failures');
    assert.equal(hookArgs.reason, 'minimap');
    assert.equal(hookArgs.waypoints.length, 5);
    assert.ok(Number.isInteger(hookArgs.index) && hookArgs.index >= 0 && hookArgs.index < 5);
    assert.ok(Number.isFinite(hookArgs.pos.x) && Number.isFinite(hookArgs.pos.y));
    assert.ok(Number.isFinite(hookArgs.target.x) && Number.isFinite(hookArgs.target.y));
    assert.deepEqual(hookArgs.waypoints[4], { x: 0, y: -400 });

    // Inputs were safely raised BEFORE the hook ran
    const hookIdx = shared.indexOf('onHopelessStuck');
    assert.ok(hookIdx > 0, 'a release action must precede the takeover hook');
    const beforeHook = shared.slice(0, hookIdx);
    assert.ok(
      beforeHook.includes('setForward:false') || beforeHook.includes('releaseAll'),
      `inputs must be released before the hook, got ${JSON.stringify(beforeHook)}`,
    );
    assert.ok(actLog.some((a) => a.act === 'releaseAll'), 'actuator.releaseAll must have been called');

    assert.equal(res.ok, true, `skip_to takeover must let the route finish, got reason=${res.reason}`);
    assert.equal(res.reason, 'arrived');
    assert.ok(res.hopelessTakeovers >= 1, 'hopelessTakeovers counter must be reported');
  } finally {
    Date.now = origNow;
  }
});

test('GAP-100 RouteFollower: without onHopelessStuck the legacy stuck failure is 100% preserved', async () => {
  const sdk = createFakeSdk();
  const origNow = Date.now;
  let fakeTime = 200000;
  Date.now = () => fakeTime;

  try {
    const res = await followRoute(sdk, [{ x: 0, y: 0 }, { x: 0, y: -400 }], {
      hz: 10,
      lookaheadPx: 30,
      arriveRadiusPx: 12,
      headingSource: 'visual',
      maxStuckRetries: 1,
      stuckWindowSec: 1.0,
      stuckMinDistPx: 12,
      hopelessStuckCycles: 1,
      skipOnStuck: false,
      getPose: async () => {
        fakeTime += 250;
        return { found: true, state: 'tracking', x: 0, y: -50, heading: 0 };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'stuck', `legacy behaviour must still report stuck, got ${res.reason}`);
    assert.equal(res.hopelessTakeovers, 0);
  } finally {
    Date.now = origNow;
  }
});

test('GAP-100 RouteFollower: hook returning abort (or an unknown action) falls back to the legacy failure path', async () => {
  const origNow = Date.now;
  let fakeTime = 300000;
  Date.now = () => fakeTime;

  try {
    for (const action of ['abort', 'nonsense']) {
      const sdk = createFakeSdk();
      let hookCalls = 0;
      const res = await followRoute(sdk, [{ x: 0, y: 0 }, { x: 0, y: -400 }], {
        hz: 10,
        lookaheadPx: 30,
        arriveRadiusPx: 12,
        headingSource: 'visual',
        maxStuckRetries: 1,
        stuckWindowSec: 1.0,
        stuckMinDistPx: 12,
        hopelessStuckCycles: 1,
        skipOnStuck: false,
        getPose: async () => {
          fakeTime += 250;
          return { found: true, state: 'tracking', x: 0, y: -50, heading: 0 };
        },
        onHopelessStuck: async () => {
          hookCalls += 1;
          return { action };
        },
      });
      assert.ok(hookCalls >= 1, `hook must be invoked for action=${action}`);
      assert.equal(res.ok, false);
      assert.equal(res.reason, 'stuck', `action=${action} must fall back to the legacy stuck failure`);
      assert.equal(res.hopelessTakeovers, 0, `action=${action} must not count as a handled takeover`);
    }
  } finally {
    Date.now = origNow;
  }
});

test('GAP-100 RouteFollower: a throwing onHopelessStuck hook never crashes the loop', async () => {
  const sdk = createFakeSdk();
  const origNow = Date.now;
  let fakeTime = 400000;
  Date.now = () => fakeTime;

  try {
    let hookCalls = 0;
    const res = await followRoute(sdk, [{ x: 0, y: 0 }, { x: 0, y: -400 }], {
      hz: 10,
      lookaheadPx: 30,
      arriveRadiusPx: 12,
      headingSource: 'visual',
      maxStuckRetries: 1,
      stuckWindowSec: 1.0,
      stuckMinDistPx: 12,
      hopelessStuckCycles: 1,
      skipOnStuck: false,
      getPose: async () => {
        fakeTime += 250;
        return { found: true, state: 'tracking', x: 0, y: -50, heading: 0 };
      },
      onHopelessStuck: async () => {
        hookCalls += 1;
        throw new Error('传送原语炸了');
      },
    });
    assert.ok(hookCalls >= 1);
    assert.equal(res.reason, 'stuck');
  } finally {
    Date.now = origNow;
  }
});

test('GAP-100 RouteFollower: continue action clears stuck counters and keeps following the same waypoint', async () => {
  const sdk = createFakeSdk();
  const origNow = Date.now;
  let fakeTime = 500000;
  Date.now = () => fakeTime;

  try {
    let hookCalls = 0;
    let movedAfterHook = false;
    const res = await followRoute(sdk, [{ x: 0, y: 0 }, { x: 0, y: -400 }], {
      hz: 10,
      lookaheadPx: 30,
      arriveRadiusPx: 12,
      headingSource: 'visual',
      maxStuckRetries: 1,
      stuckWindowSec: 1.0,
      stuckMinDistPx: 12,
      hopelessStuckCycles: 1,
      skipOnStuck: false,
      getPose: async () => {
        fakeTime += 250;
        // Once the hook says continue, the character starts moving again and reaches the goal.
        if (movedAfterHook) {
          return { found: true, state: 'tracking', x: 0, y: Math.max(-400, -50 - (hookCalls * 200)), heading: 0 };
        }
        return { found: true, state: 'tracking', x: 0, y: -50, heading: 0 };
      },
      onHopelessStuck: async () => {
        hookCalls += 1;
        movedAfterHook = true;
        return { action: 'continue' };
      },
    });
    assert.ok(hookCalls >= 1, 'hook must be invoked');
    assert.equal(res.ok, true, `continue takeover must let the run finish, got ${res.reason}`);
    assert.equal(res.reason, 'arrived');
    assert.ok(res.hopelessTakeovers >= 1);
  } finally {
    Date.now = origNow;
  }
});

// ─────────────────────────── sandbox wiring ───────────────────────────

test('GAP-100 sandbox wiring: meo.nav.teleportToCoord is live inside a script flow and honours dryRun', async () => {
  const flow = normalizeFlow({
    id: 'flow_gap100_sandbox',
    name: 'GAP-100 sandbox wiring',
    mode: 'script',
    script: `
      const res = await meo.nav.teleportToCoord({
        target: { x: 100, y: 200 },
        openMap: async () => { throw new Error('dryRun 不应该执行任何回调'); },
        confirmTeleport: async () => true,
        waitArrival: async () => true,
        dryRun: true,
      });
      meo.setVar('tpRes', res);
    `,
  });
  const host = {
    async findWindow() { return { hwnd: 1, title: 'Fake', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 1280, client_height: 720 }; },
    async windowInfo() { return { hwnd: 1, title: 'Fake', x: 0, y: 0, client_x: 0, client_y: 0, client_width: 1280, client_height: 720 }; },
    emitArtifact() { return { id: 'art_1' }; },
  };
  const rt = new RunRuntime({ runId: 'run_gap100', flow, settings: {}, dryRun: false, host });
  const out = await new Executor(rt, host).runTop(flow);
  assert.equal(out.status, 'success', out.error || '');
  assert.equal(rt.variables.tpRes.ok, true);
  assert.equal(rt.variables.tpRes.dryRun, true);
  assert.deepEqual(rt.variables.tpRes.target, { x: 100, y: 200 });
  assert.deepEqual(rt.variables.tpRes.plan, ['openMap', 'confirmTeleport', 'waitArrival']);
});

// ─────────────────────────── No Dark Features ───────────────────────────

test('GAP-100 No Dark Features: sdk-registry discovery, VALID_MEO_SUB_PROPS.nav and validation.js pitfall lints', () => {
  const doc = getSdkDoc('meo.nav.teleportToCoord');
  assert.equal(doc.ok, true);
  assert.match(doc.item.summary, /GAP-100/);
  for (const key of ['openMap', 'confirmTeleport', 'waitArrival', 'mapTracker', 'arrivalTolerancePx']) {
    assert.ok(doc.item.params.some((p) => p.name.includes(key)), `teleportToCoord doc must document ${key}`);
  }
  assert.ok(doc.item.returns.includes('arrivalTolerancePx'));
  assert.ok(VALID_MEO_SUB_PROPS.nav.has('teleportToCoord'));
  assert.ok(searchSdk('teleportToCoord').items.some((x) => x.name === 'meo.nav.teleportToCoord'));

  const mk = (script) => ({ id: 'f_gap100', name: 'gap100', mode: 'script', script, nodes: [], edges: [] });

  const good = validate(mk(
    'await meo.nav.teleportToCoord({ target: { x: 1, y: 2 }, openMap: async () => {}, confirmTeleport: async () => {}, waitArrival: async () => true });',
  ));
  assert.equal(good.errors.filter((e) => /teleportToCoord/.test(e)).length, 0, `unexpected errors: ${good.errors}`);

  const missingCallbacks = validate(mk('await meo.nav.teleportToCoord({ target: { x: 1, y: 2 } });'));
  assert.ok(missingCallbacks.errors.some((e) => /openMap/.test(e)));
  assert.ok(missingCallbacks.errors.some((e) => /confirmTeleport/.test(e)));
  assert.ok(missingCallbacks.errors.some((e) => /waitArrival/.test(e)));

  const regionNoSwitch = validate(mk(
    'await meo.nav.teleportToCoord({ target: { x: 1, y: 2 }, region: "regionA", openMap: async () => {}, confirmTeleport: async () => {}, waitArrival: async () => true });',
  ));
  assert.ok(regionNoSwitch.errors.some((e) => /switchRegion/.test(e)));

  const pinNoVerify = validate(mk(
    'await meo.nav.teleportToCoord({ pinPreds: [{ hMin: 0, sMin: 0, vMin: 200 }], openMap: async () => {}, confirmTeleport: async () => {}, waitArrival: async () => true });',
  ));
  assert.ok(pinNoVerify.errors.some((e) => /verifyPin/.test(e)));

  // Helper-factory pattern: the options object is built elsewhere in the script, so the linter must
  // fall back to a whole-script check instead of blaming the call site for callbacks it cannot read.
  const factoryOk = validate(mk(
    'function buildTeleportOpts(regId, tp) {\n'
    + '  return { target: { x: tp.x, y: tp.y }, region: regId, openMap: async () => {}, switchRegion: async () => true,\n'
    + '    focusTarget: async () => true, confirmTeleport: async () => true, waitArrival: async () => true };\n'
    + '}\n'
    + 'await meo.nav.teleportToCoord(buildTeleportOpts("regionA", { x: 1, y: 2 }));',
  ));
  assert.equal(
    factoryOk.errors.filter((e) => /teleportToCoord|openMap|confirmTeleport|waitArrival|switchRegion/.test(e)).length,
    0,
    `helper-factory wiring must not be reported as missing callbacks: ${factoryOk.errors}`,
  );

  // …but a helper factory that never defines the callbacks is still Fail-Loud.
  const factoryMissing = validate(mk(
    'function buildTeleportOpts(regId, tp) { return { target: { x: tp.x, y: tp.y }, region: regId }; }\n'
    + 'await meo.nav.teleportToCoord(buildTeleportOpts("regionA", { x: 1, y: 2 }));',
  ));
  assert.ok(factoryMissing.errors.some((e) => /openMap/.test(e)));
  assert.ok(factoryMissing.errors.some((e) => /confirmTeleport/.test(e)));
  assert.ok(factoryMissing.errors.some((e) => /waitArrival/.test(e)));
  assert.ok(factoryMissing.errors.some((e) => /switchRegion/.test(e)));
});
