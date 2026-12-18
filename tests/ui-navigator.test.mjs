import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  navigateTo,
  findScreenPath,
  outgoingEdges,
  normalizeTargets,
  normalizeScreens,
} = require('../src/engine/ui-navigator.js');
const { searchSdk, getSdkDoc, VALID_MEO_SUB_PROPS } = require('../src/shared/sdk-registry.js');
const { validate } = require('../src/shared/validation.js');

/** Minimal fake SDK surface: the navigator only needs `log` / `checkStop`. */
function makeSdk(logs = []) {
  return {
    log: (msg, level) => { logs.push({ msg, level }); },
    checkStop: () => {},
  };
}

const noopEdge = (to, world, name) => async () => {
  world.clicks.push(name);
  world.screen = to;
};

// ─────────────────────────── BFS shortest path (pure) ───────────────────────────

test('GAP-99 findScreenPath: BFS finds the shortest hop list over the declared directed graph', () => {
  const f = async () => {};
  const screens = {
    world: { transitions: { esc_menu: f } },
    esc_menu: { transitions: { commission_home: f, chat: f, guild: f } },
    chat: { transitions: {} },
    guild: { transitions: { commission_home: f } },
    commission_home: { transitions: { daily_commission: f } },
    daily_commission: { transitions: {} },
  };

  assert.deepEqual(findScreenPath(screens, 'world', 'daily_commission'), [
    'world', 'esc_menu', 'commission_home', 'daily_commission',
  ]);
  // Target already satisfied => zero-hop path
  assert.deepEqual(findScreenPath(screens, 'esc_menu', 'esc_menu'), ['esc_menu']);
  // Multiple legal targets => the globally shortest one wins (chat is 1 hop, guild path is 2 hops)
  assert.deepEqual(findScreenPath(screens, 'esc_menu', ['guild', 'daily_commission', 'chat']), ['esc_menu', 'chat']);
  // Unreachable / unknown origins return null instead of silently inventing a route
  assert.equal(findScreenPath(screens, 'daily_commission', 'world'), null);
  assert.equal(findScreenPath(screens, 'ghost_screen', 'chat'), null);
  assert.equal(findScreenPath(screens, 'world', 'nonexistent_target'), null);
  assert.equal(findScreenPath(null, 'world', 'chat'), null);
});

test('GAP-99 findScreenPath: a cycle in the graph never loops forever and backTo/back forms a real edge', () => {
  const f = async () => {};
  const screens = {
    a: { transitions: { b: f } },
    b: { transitions: { a: f } }, // a <-> b cycle
    c: { transitions: { a: f } },
  };
  // Unreachable target through a cycle: BFS exhausts the reachable set and returns null
  assert.equal(findScreenPath(screens, 'a', 'c'), null);
  // ... and the reachable part still resolves
  assert.deepEqual(findScreenPath(screens, 'a', 'b'), ['a', 'b']);

  // `back` alone (no backTo) is a recovery action, NOT a graph edge
  const noDest = { x: { back: f, transitions: {} }, y: { transitions: {} } };
  assert.deepEqual(outgoingEdges(noDest, 'x').map((e) => e.to), []);
  assert.equal(findScreenPath(noDest, 'x', 'y'), null);

  // `back` + backTo declares the destination so BFS can use it
  const withDest = {
    x: { back: f, backTo: 'y', transitions: {} },
    y: { transitions: {} },
    // Object form is equivalent
    z: { back: { to: 'y', run: f } },
  };
  assert.deepEqual(outgoingEdges(withDest, 'x').map((e) => e.to), ['y']);
  assert.deepEqual(outgoingEdges(withDest, 'z').map((e) => e.to), ['y']);
  assert.deepEqual(findScreenPath(withDest, 'x', 'y'), ['x', 'y']);
});

// ─────────────────────────── multi-hop navigation ───────────────────────────

test('GAP-99 navigateTo: single-frame detectCurrent drives multi-hop navigation without per-screen detect', async () => {
  const world = { screen: 'world', clicks: [] };
  const logs = [];
  let detectCalls = 0;
  let perScreenDetectCalls = 0;

  const res = await navigateTo(makeSdk(logs), {
    target: 'daily_commission',
    detectCurrent: () => { detectCalls += 1; return world.screen; },
    screens: {
      world: { transitions: { esc_menu: noopEdge('esc_menu', world, 'esc') } },
      esc_menu: { detect: () => { perScreenDetectCalls += 1; return false; }, transitions: { commission_home: noopEdge('commission_home', world, 'commission') } },
      commission_home: { detect: () => { perScreenDetectCalls += 1; return false; }, transitions: { daily_commission: noopEdge('daily_commission', world, 'daily') } },
      daily_commission: {},
    },
    pollIntervalMs: 10,
    transitionTimeoutSec: 0.3,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'reached');
  assert.equal(res.startScreen, 'world');
  assert.equal(res.reached, 'daily_commission');
  assert.equal(res.stepsTaken, 3);
  assert.deepEqual(res.path, ['world', 'esc_menu', 'commission_home', 'daily_commission']);
  assert.deepEqual(world.clicks, ['esc', 'commission', 'daily']);
  assert.equal(res.retries, 0);
  assert.equal(res.loadingWaits, 0);
  assert.equal(res.dryRun, false);
  assert.ok(Number.isFinite(res.elapsedMs));
  // Single-frame classifier: exactly one classification per decisive observation (start + 3 settles)
  assert.equal(detectCalls, 4);
  // detectCurrent takes priority => per-screen detect must never be consulted
  assert.equal(perScreenDetectCalls, 0);
});

test('GAP-99 navigateTo: without detectCurrent it falls back to per-screen detect in declaration order', async () => {
  const world = { screen: 'home', clicks: [] };
  const res = await navigateTo(makeSdk(), {
    target: ['settings'],
    screens: {
      home: { detect: () => world.screen === 'home', transitions: { settings: noopEdge('settings', world, 'enter_settings') } },
      settings: { detect: () => world.screen === 'settings' },
    },
    pollIntervalMs: 10,
    transitionTimeoutSec: 0.3,
  });
  assert.equal(res.ok, true);
  assert.equal(res.reached, 'settings');
  assert.equal(res.stepsTaken, 1);
  assert.deepEqual(world.clicks, ['enter_settings']);
});

// ─────────────────────────── cutscene / loading settle ───────────────────────────

test('GAP-99 navigateTo: isLoading cutscene black-screen is waited out without consuming retries or re-clicking', async () => {
  const world = { screen: 'commission_home', clicks: [] };
  const logs = [];
  let loadingPollsLeft = 0;
  let classifyWhileLoading = 0;

  const res = await navigateTo(makeSdk(logs), {
    target: 'dungeon_entry',
    isLoading: () => {
      if (loadingPollsLeft > 0) {
        loadingPollsLeft -= 1;
        classifyWhileLoading += 1;
        return true;
      }
      return false;
    },
    detectCurrent: () => world.screen,
    screens: {
      commission_home: {
        // The click starts a 2~4s cutscene: the screen flips only after the loading phase drains
        transitions: {
          dungeon_entry: async () => {
            world.clicks.push('enter_dungeon');
            loadingPollsLeft = 4;
            world.screen = 'dungeon_entry';
          },
        },
      },
      dungeon_entry: {},
    },
    pollIntervalMs: 10,
    transitionTimeoutSec: 0.4,
    stepRetries: 3,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'reached');
  assert.equal(res.stepsTaken, 1);
  // The click must have been issued exactly once despite 4 loading polls
  assert.deepEqual(world.clicks, ['enter_dungeon']);
  assert.equal(res.retries, 0, 'loading state must never consume a retry budget');
  assert.ok(res.loadingWaits >= 4, `expected loadingWaits >= 4, got ${res.loadingWaits}`);
  assert.equal(classifyWhileLoading, 4);
  assert.ok(logs.some((l) => /过场\/加载态/.test(l.msg)));
});

test('GAP-99 navigateTo: a click swallowed during a cutscene is auto re-sent until the screen actually leaves', async () => {
  const world = { screen: 'esc_menu', clicks: [] };
  const logs = [];
  let invokes = 0;

  const res = await navigateTo(makeSdk(logs), {
    target: 'commission_home',
    detectCurrent: () => world.screen,
    screens: {
      esc_menu: {
        transitions: {
          commission_home: async () => {
            invokes += 1;
            world.clicks.push(`click_${invokes}`);
            // First click silently swallowed (still on esc_menu), the re-send works
            if (invokes >= 2) world.screen = 'commission_home';
          },
        },
      },
      commission_home: {},
    },
    pollIntervalMs: 20,
    transitionTimeoutSec: 0.2,
    stepRetries: 2,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'reached');
  assert.equal(res.stepsTaken, 1, 'a retried hop still counts as one step');
  assert.equal(res.retries, 1);
  assert.equal(invokes, 2);
  assert.deepEqual(world.clicks, ['click_1', 'click_2']);
  assert.ok(logs.some((l) => l.level === 'warn' && /自动重发/.test(l.msg)));
});

test('GAP-99 navigateTo: Fail-Loud when a hop never takes effect after exhausting stepRetries', async () => {
  const world = { screen: 'esc_menu', clicks: [] };
  const logs = [];
  let invokes = 0;
  const res = await navigateTo(makeSdk(logs), {
    target: 'commission_home',
    detectCurrent: () => world.screen,
    screens: {
      esc_menu: { transitions: { commission_home: async () => { invokes += 1; world.clicks.push('click'); } } }, // dead button
      commission_home: {},
    },
    pollIntervalMs: 20,
    transitionTimeoutSec: 0.2,
    stepRetries: 2,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'transition_failed');
  assert.equal(invokes, 3, '1 initial attempt + 2 retries');
  assert.equal(res.stepsTaken, 1);
  assert.deepEqual(res.path, ['esc_menu']);
  assert.ok(logs.some((l) => l.level === 'error' && /仍未生效/.test(l.msg)));
});

// ─────────────────────────── dynamic re-planning ───────────────────────────

test('GAP-99 navigateTo: an unexpected popup diverts the hop and triggers BFS re-planning from the new screen', async () => {
  const world = { screen: 'esc_menu', clicks: [] };
  const logs = [];

  const res = await navigateTo(makeSdk(logs), {
    target: 'commission_home',
    detectCurrent: () => world.screen,
    screens: {
      esc_menu: {
        transitions: {
          // Planned 1-hop edge, but it actually pops an announcement dialog first
          commission_home: async () => { world.clicks.push('open_commission'); world.screen = 'announcement_popup'; },
        },
      },
      announcement_popup: {
        transitions: {
          commission_home: async () => { world.clicks.push('close_popup'); world.screen = 'commission_home'; },
        },
      },
      commission_home: {},
    },
    pollIntervalMs: 10,
    transitionTimeoutSec: 0.3,
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'reached');
  assert.equal(res.stepsTaken, 2, 'one diverted hop + one re-planned hop');
  assert.deepEqual(res.path, ['esc_menu', 'announcement_popup', 'commission_home']);
  assert.deepEqual(world.clicks, ['open_commission', 'close_popup']);
  assert.equal(res.retries, 0, 'a diversion is not a retry');
  assert.ok(logs.some((l) => l.level === 'warn' && /重新寻路/.test(l.msg)));
});

// ─────────────────────────── circuit breakers ───────────────────────────

test('GAP-99 navigateTo: unknown screens never blindly press ESC -> Fail-Loud unknown_stuck without onUnknown', async () => {
  const logs = [];
  const res = await navigateTo(makeSdk(logs), {
    target: 'commission_home',
    detectCurrent: () => 'unknown',
    screens: { commission_home: {} },
    pollIntervalMs: 10,
    maxUnknownStreak: 3,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'unknown_stuck');
  assert.equal(res.stepsTaken, 0);
  assert.equal(res.path[0], 'unknown');
  assert.ok(logs.some((l) => l.level === 'error' && /unknown_stuck|严禁无脑按 ESC/.test(l.msg)));
});

test('GAP-99 navigateTo: onUnknown recovery is attempted but still bounded (unknown_exhausted)', async () => {
  const world = { screen: 'unknown' };
  const logs = [];
  let recoveries = 0;
  const res = await navigateTo(makeSdk(logs), {
    target: 'commission_home',
    detectCurrent: () => world.screen,
    screens: { commission_home: {} },
    onUnknown: async () => { recoveries += 1; },
    pollIntervalMs: 10,
    maxUnknownStreak: 3,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'unknown_exhausted');
  assert.equal(recoveries, 2, 'recovery runs only while the streak is below maxUnknownStreak');
});

test('GAP-99 navigateTo: a reachable-looking but planless screen is a no_path Fail-Loud, and maxSteps is enforced', async () => {
  const logs = [];
  const chain = {
    a: { transitions: { b: async () => {} } },
    b: { transitions: { c: async () => {} } },
    c: { transitions: { d: async () => {} } },
    d: { transitions: {} },
    island: { transitions: {} },
  };

  // island can never reach d
  const noPath = await navigateTo(makeSdk(logs), {
    target: 'd',
    detectCurrent: () => 'island',
    screens: chain,
    pollIntervalMs: 10,
    transitionTimeoutSec: 0.2,
  });
  assert.equal(noPath.ok, false);
  assert.equal(noPath.reason, 'no_path');
  assert.equal(noPath.stepsTaken, 0);

  // Longer chain than maxSteps must stop with max_steps instead of running away
  const world = { screen: 'a', clicks: [] };
  const screens = {
    a: { transitions: { b: noopEdge('b', world, 'a->b') } },
    b: { transitions: { c: noopEdge('c', world, 'b->c') } },
    c: { transitions: { d: noopEdge('d', world, 'c->d') } },
    d: {},
  };
  const bounded = await navigateTo(makeSdk(logs), {
    target: 'd',
    detectCurrent: () => world.screen,
    screens,
    maxSteps: 2,
    pollIntervalMs: 10,
    transitionTimeoutSec: 0.2,
  });
  assert.equal(bounded.ok, false);
  assert.equal(bounded.reason, 'max_steps');
  assert.equal(bounded.stepsTaken, 2);
  assert.deepEqual(world.clicks, ['a->b', 'b->c']);
});

// ─────────────────────────── dryRun ───────────────────────────

test('GAP-99 navigateTo dryRun: validates graph connectivity, returns the shortest plan and performs zero input', async () => {
  const world = { screen: 'world', clicks: [] };
  const logs = [];
  const screens = {
    world: { transitions: { esc_menu: noopEdge('esc_menu', world, 'esc') } },
    esc_menu: { transitions: { commission_home: noopEdge('commission_home', world, 'commission') } },
    commission_home: {},
    orphan: { transitions: {} },
  };

  const res = await navigateTo(makeSdk(logs), {
    target: 'commission_home',
    screens,
    dryRun: true,
    startScreen: 'world',
  });
  assert.equal(res.dryRun, true);
  assert.equal(res.ok, true);
  assert.equal(res.reason, 'dry_run');
  assert.equal(res.reached, 'commission_home');
  assert.deepEqual(res.path, ['world', 'esc_menu', 'commission_home']);
  assert.equal(res.stepsTaken, 0);
  assert.deepEqual(world.clicks, [], 'dryRun must never execute any input');
  // `orphan` can never reach a target; being the target itself counts as trivially reachable
  assert.deepEqual(res.unreachableScreens, ['orphan']);

  // dryRun without startScreen classifies once (perception only) and still never clicks
  const classified = await navigateTo(makeSdk(logs), {
    target: 'commission_home',
    screens,
    detectCurrent: () => world.screen,
    dryRun: true,
  });
  assert.equal(classified.startScreen, 'world');
  assert.equal(classified.ok, true);
  assert.deepEqual(world.clicks, []);

  // Unknown start screen => connectivity check reports failure explicitly
  const broken = await navigateTo(makeSdk(logs), {
    target: 'commission_home',
    screens,
    dryRun: true,
    startScreen: 'not_declared',
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.reason, 'dry_run_unreachable');
  assert.deepEqual(broken.path, []);
});

// ─────────────────────────── Fail-Loud argument validation ───────────────────────────

test('GAP-99 navigateTo: Fail-Loud on missing/malformed target, screens, transitions, back and callbacks', async () => {
  const f = async () => {};
  const okScreens = { home: { transitions: { away: f } }, away: {} };
  const sdk = makeSdk();

  await assert.rejects(() => navigateTo(sdk, { screens: okScreens }), /需要 target/);
  await assert.rejects(() => navigateTo(sdk, { target: '', screens: okScreens }), /需要 target/);
  await assert.rejects(() => navigateTo(sdk, { target: [], screens: okScreens }), /需要 target/);
  await assert.rejects(() => navigateTo(sdk, { target: 123, screens: okScreens }), /target 必须是界面 id 字符串/);

  await assert.rejects(() => navigateTo(sdk, { target: 'home' }), /需要 screens/);
  await assert.rejects(() => navigateTo(sdk, { target: 'home', screens: [] }), /需要 screens/);
  await assert.rejects(() => navigateTo(sdk, { target: 'home', screens: {} }), /不能为空/);
  await assert.rejects(() => navigateTo(sdk, { target: 'home', screens: { home: 'nope' } }), /必须是对象/);

  // target must be declared in screens
  await assert.rejects(
    () => navigateTo(sdk, { target: 'ghost', screens: okScreens, detectCurrent: () => 'home' }),
    /target「ghost」未在 screens 中声明/,
  );

  // every screen needs detect() unless a unified detectCurrent is supplied
  await assert.rejects(() => navigateTo(sdk, { target: 'away', screens: okScreens }), /缺少 detect\(ctx\)/);
  await assert.rejects(
    () => navigateTo(sdk, { target: 'away', screens: { away: { detect: 'yes' } } }),
    /detect 必须是函数/,
  );

  // transitions must be a map of functions, and may not dangle to undeclared screens
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: { home: { detect: () => true, transitions: [] } } }),
    /transitions 必须是对象映射/,
  );
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: { home: { detect: () => true, transitions: { away: 'click()' } }, away: {} } }),
    /必须是 async \(ctx\) => void 函数/,
  );
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: { home: { detect: () => true, transitions: { typo_screen: f } } } }),
    /指向了未声明的界面「typo_screen」/,
  );
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: { home: { detect: () => true, back: f, backTo: 'typo_back' } } }),
    /back 目标「typo_back」未在 screens 中声明/,
  );
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: { home: { detect: () => true, back: { run: 'nope' } } } }),
    /back 是对象时必须含 run 回调/,
  );
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: { home: { detect: () => true, back: 42 } } }),
    /back 非法/,
  );

  // optional callbacks must be functions when supplied
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: okScreens, detectCurrent: 'x' }),
    /detectCurrent 必须是函数/,
  );
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: okScreens, isLoading: true }),
    /isLoading 必须是函数/,
  );
  await assert.rejects(
    () => navigateTo(sdk, { target: 'home', screens: { home: { detect: () => true } }, onUnknown: 'x' }),
    /onUnknown 必须是函数/,
  );

  // Pure helpers are directly unit-testable
  assert.deepEqual(normalizeTargets(['a', 'a', 'b']), ['a', 'b']);
  assert.deepEqual(normalizeTargets('a'), ['a']);
  assert.deepEqual(Object.keys(normalizeScreens({ x: { detect: () => true } }, false).screens), ['x']);
});

// ─────────────────────────── No Dark Features ───────────────────────────

test('GAP-99 No Dark Features: sdk-registry discovery, VALID_MEO_SUB_PROPS.ui and validation.js pitfall lints', () => {
  const doc = getSdkDoc('meo.ui.navigateTo');
  assert.equal(doc.ok, true);
  assert.match(doc.item.signature, /meo\.ui\.navigateTo/);
  assert.match(doc.item.summary, /GAP-99/);
  assert.ok(doc.item.params.some((p) => p.name === 'detectCurrent'));
  assert.ok(doc.item.params.some((p) => p.name === 'isLoading'));
  assert.ok(doc.item.params.some((p) => p.name === 'onUnknown'));
  assert.ok(doc.item.returns.includes('unknown_stuck'));
  assert.ok(VALID_MEO_SUB_PROPS.ui.has('navigateTo'));

  const found = searchSdk('navigateTo');
  assert.ok(found.items.some((x) => x.name === 'meo.ui.navigateTo'));

  // Valid usage passes cleanly
  const good = validate({
    id: 'f_nav_ok',
    name: 'nav_ok',
    mode: 'script',
    script: 'const nav = await meo.ui.navigateTo({ target: "home", detectCurrent: () => "esc", isLoading: () => false, screens: { esc: { transitions: { home: async () => meo.click(1, 2) } }, home: {} }, transitionTimeoutSec: 10 });',
    nodes: [],
    edges: [],
  });
  assert.equal(good.errors.filter((e) => /navigateTo/.test(e)).length, 0, `unexpected navigateTo errors: ${good.errors}`);

  // Missing target / screens is a hard error for inline calls
  const noTarget = validate({
    id: 'f_nav_bad1',
    name: 'bad',
    mode: 'script',
    script: 'const nav = await meo.ui.navigateTo({ screens: { home: { detect: () => true } } });',
    nodes: [],
    edges: [],
  });
  assert.ok(noTarget.errors.some((e) => /navigateTo 必须提供 target/.test(e)));

  const noScreens = validate({
    id: 'f_nav_bad2',
    name: 'bad',
    mode: 'script',
    script: 'const nav = await meo.ui.navigateTo({ target: "home" });',
    nodes: [],
    edges: [],
  });
  assert.ok(noScreens.errors.some((e) => /navigateTo 必须提供 screens/.test(e)));

  // screens without any detect/detectCurrent callback is flagged
  const noDetect = validate({
    id: 'f_nav_bad3',
    name: 'bad',
    mode: 'script',
    script: 'const nav = await meo.ui.navigateTo({ target: "home", screens: { home: { transitions: {} } } });',
    nodes: [],
    edges: [],
  });
  assert.ok(noDetect.errors.some((e) => /没有任何 detect\(ctx\) 判定回调/.test(e)));

  // Non-function transition values are rejected
  const badTransition = validate({
    id: 'f_nav_bad4',
    name: 'bad',
    mode: 'script',
    script: 'const nav = await meo.ui.navigateTo({ target: "home", detectCurrent: () => "x", screens: { x: { transitions: { home: "meo.click(1,2)" } }, home: {} } });',
    nodes: [],
    edges: [],
  });
  assert.ok(badTransition.errors.some((e) => /transitions\["home"\] 必须是 async \(ctx\) => void/.test(e)));

  // Invalid `back` declaration is rejected
  const badBack = validate({
    id: 'f_nav_bad5',
    name: 'bad',
    mode: 'script',
    script: 'const nav = await meo.ui.navigateTo({ target: "home", detectCurrent: () => "x", screens: { x: { back: 3, transitions: { home: async () => {} } }, home: {} } });',
    nodes: [],
    edges: [],
  });
  assert.ok(badBack.errors.some((e) => /back 必须是 async \(ctx\) => void/.test(e)));

  // Regression: the legitimate `back: async () => {}` / `back: { to, run }` / `back: myFn` forms
  // MUST NOT be flagged (the lint regex used to backtrack its `\s*` and flag `back: async`).
  for (const backForm of [
    'back: async () => { await meo.key("esc", "tap", 60); }',
    'back: function () { return 1; }',
    'back: { to: "home", run: async () => {} }',
  ]) {
    const goodBack = validate({
      id: 'f_nav_good_back',
      name: 'good',
      mode: 'script',
      script: `const nav = await meo.ui.navigateTo({ target: "home", detectCurrent: () => "x", isLoading: () => false, screens: { x: { ${backForm}, transitions: { home: async () => {} } }, home: {} } });`,
      nodes: [],
      edges: [],
    });
    assert.equal(
      goodBack.errors.filter((e) => /back 必须是 async/.test(e)).length,
      0,
      `legal back form must not be flagged: ${backForm} -> ${goodBack.errors}`,
    );
  }

  // No cutscene tolerance declared => warn (this is exactly the swallowed-click pitfall)
  const noCutscene = validate({
    id: 'f_nav_warn',
    name: 'warn',
    mode: 'script',
    script: 'const nav = await meo.ui.navigateTo({ target: "home", screens: { home: { detect: () => true } } });',
    nodes: [],
    edges: [],
  });
  assert.ok(noCutscene.warnings.some((w) => /isLoading 或 transitionTimeoutSec/.test(w)));
});

test('GAP-108 adaptive loading wait: mid-transition transient unknown waits up to transitionTimeoutSec without burning retries and runs settleSec POST-arrival', async () => {
  const events = [];
  let unknownPollsRemaining = 0;
  let screen = 'esc_menu';
  const sdk = {
    log: () => {},
    sleep: async (sec) => { events.push(`sleep:${sec}`); },
  };
  const res = await navigateTo(sdk, {
    target: 'homestead',
    pollIntervalMs: 15,
    transitionTimeoutSec: 0.5,
    stepRetries: 2,
    detectCurrent: async () => {
      if (unknownPollsRemaining > 0) {
        unknownPollsRemaining -= 1;
        events.push('poll:unknown');
        return 'unknown';
      }
      events.push(`poll:${screen}`);
      return screen;
    },
    screens: {
      esc_menu: {
        transitions: {
          homestead: async () => {
            events.push('click:homestead');
            unknownPollsRemaining = 5; // 5 frames of colorful loading splash NOT matched by isLoading
            screen = 'homestead';
          },
        },
      },
      homestead: { settleSec: 0.35 },
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.reason, 'reached');
  assert.equal(res.retries, 0, 'transient mid-transition unknown must NOT trigger re-clicks or burn retries');
  assert.equal(events.filter((e) => e === 'click:homestead').length, 1);
  // Verify settleSec (0.35) happened AFTER `poll:homestead` arrival, NOT before polling!
  const arrivedIdx = events.indexOf('poll:homestead');
  const postSettleIdx = events.indexOf('sleep:0.35');
  assert.ok(arrivedIdx > 0 && postSettleIdx > arrivedIdx, `post-arrival settle must run after arrival: ${JSON.stringify(events)}`);

  // If unknown truly never resolves past transitionTimeoutSec, Fail-Loud unknown_stuck still triggers!
  let stuckStep = 0;
  const stuckRes = await navigateTo(makeSdk([]), {
    target: 'homestead',
    pollIntervalMs: 10,
    transitionTimeoutSec: 0.04,
    maxUnknownStreak: 2,
    detectCurrent: () => (stuckStep === 0 ? 'esc_menu' : 'unknown'),
    screens: {
      esc_menu: { transitions: { homestead: async () => { stuckStep = 1; } } },
      homestead: {},
    },
  });
  assert.equal(stuckRes.ok, false);
  assert.equal(stuckRes.reason, 'unknown_stuck');
});
