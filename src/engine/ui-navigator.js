'use strict';

/**
 * GAP-99: Universal Directed-Graph UI Navigator & Cutscene Settle Waiter (`meo.ui.navigateTo`)
 *
 * Strictly domain-agnostic multi-screen menu navigation kernel (zero game/application specifics).
 * It solves the recurring pain of desktop/game multi-level menus:
 *   - 2~4s black-screen / fade cutscene transitions where clicks get swallowed,
 *   - the same shortcut/hotkey meaning different things under different parent screens,
 *   - every flow re-writing hundreds of lines of fragile `ensureInScreen` / `if/else ESC` glue.
 *
 * Model:
 *   - `screens` declares a directed state graph: `{ [screenId]: { detect(ctx), transitions?, back?, backTo?, settleSec? } }`
 *     where `transitions: { [nextScreenId]: async (ctx) => void }` is the actuator for one edge.
 *   - `findScreenPath(screens, from, targets)` runs BFS over that graph and returns the shortest
 *     hop list (pure function, exported separately for unit tests).
 *   - `navigateTo(sdk, opts)` classifies the current screen (single-frame `detectCurrent` preferred,
 *     otherwise per-screen `detect`), plans the shortest path, runs each hop, then POLLS until the
 *     cutscene/loading state clears and verifies the expected next screen.
 *       * loading state  -> keep waiting (never consumes a retry, never re-clicks into a cutscene),
 *       * still on the same screen after the wait -> the click was swallowed -> auto re-send up to `stepRetries`,
 *       * diverted to another declared screen (unexpected popup) -> re-plan BFS from the new current screen,
 *       * unknown screen -> only recover through the caller's `onUnknown(ctx)`; without it, abort Fail-Loud
 *         (`reason: 'unknown_stuck'`) instead of blindly hammering ESC.
 */

const { StopRun } = require('./primitives');

function isStopError(err) {
  return Boolean(err && (err instanceof StopRun || err.name === 'StopRun'));
}

const PSEUDO_UNKNOWN = 'unknown';
const PSEUDO_LOADING = 'loading';

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

async function sleepMs(sdk, ms) {
  const wait = Math.max(0, Number(ms) || 0);
  if (!(wait > 0)) return;
  if (typeof sdk?.sleep === 'function') {
    await sdk.sleep(wait / 1000);
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, wait));
}

function normalizeTargets(target) {
  const missing = target === undefined || target === null
    || (typeof target === 'string' && !target.trim())
    || (Array.isArray(target) && target.length === 0);
  if (missing) {
    throw new Error('meo.ui.navigateTo 需要 target：目标界面 id（字符串）或目标界面 id 数组（支持多个合法目标态）');
  }
  const list = Array.isArray(target) ? target : [target];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new Error('meo.ui.navigateTo 的 target 必须是界面 id 字符串，或非空字符串数组（支持多个合法目标态）');
    }
    const id = raw.trim();
    if (!out.includes(id)) out.push(id);
  }
  if (out.length === 0) {
    throw new Error('meo.ui.navigateTo 需要 target：目标界面 id（字符串）或目标界面 id 数组');
  }
  return out;
}

/**
 * Normalize the declarative `back` escape hatch.
 * Accepts `async (ctx) => void` (needs `screen.backTo` to be a graph edge) or `{ to, run }`.
 */
function normalizeBack(screen, id) {
  const back = screen ? screen.back : null;
  if (!back) return null;
  const declaredTo = typeof screen.backTo === 'string' ? screen.backTo.trim() : '';
  if (typeof back === 'function') return { to: declaredTo || null, run: back, screenId: id };
  if (typeof back === 'object') {
    if (typeof back.run !== 'function') {
      throw new Error(`meo.ui.navigateTo 的 screens.${id}.back 是对象时必须含 run 回调：{ to?, run: async (ctx) => void }`);
    }
    const to = typeof back.to === 'string' && back.to.trim() ? back.to.trim() : (declaredTo || null);
    return { to, run: back.run, screenId: id };
  }
  throw new Error(`meo.ui.navigateTo 的 screens.${id}.back 非法：必须是 async (ctx) => void 函数，或 { to, run } 对象`);
}

/**
 * Fail-Loud validation of the screen graph declaration.
 */
function normalizeScreens(screensIn, hasDetectCurrent) {
  if (!screensIn || typeof screensIn !== 'object' || Array.isArray(screensIn)) {
    throw new Error('meo.ui.navigateTo 需要 screens 对象映射：{ [screenId]: { detect(ctx), transitions?, back?, backTo?, settleSec? } }');
  }
  const ids = Object.keys(screensIn);
  if (ids.length === 0) {
    throw new Error('meo.ui.navigateTo 的 screens 不能为空，至少声明 1 个界面状态');
  }
  const out = {};
  for (const id of ids) {
    const screen = screensIn[id];
    if (!screen || typeof screen !== 'object') {
      throw new Error(`meo.ui.navigateTo 的 screens.${id} 必须是对象（含 detect 回调与 transitions 映射）`);
    }
    if (screen.detect !== undefined && typeof screen.detect !== 'function') {
      throw new Error(`meo.ui.navigateTo 的 screens.${id}.detect 必须是函数 (ctx) => boolean | string`);
    }
    if (!hasDetectCurrent && typeof screen.detect !== 'function') {
      throw new Error(`meo.ui.navigateTo 的 screens.${id} 缺少 detect(ctx) 回调，且未提供顶层统一单帧分类器 detectCurrent(ctx)`);
    }
    const transitions = {};
    if (screen.transitions !== undefined) {
      if (!screen.transitions || typeof screen.transitions !== 'object' || Array.isArray(screen.transitions)) {
        throw new Error(`meo.ui.navigateTo 的 screens.${id}.transitions 必须是对象映射 { [nextScreenId]: async (ctx) => void }`);
      }
      for (const nextId of Object.keys(screen.transitions)) {
        const run = screen.transitions[nextId];
        if (typeof run !== 'function') {
          throw new Error(`meo.ui.navigateTo 的 screens.${id}.transitions["${nextId}"] 必须是 async (ctx) => void 函数（收到 ${typeof run}）`);
        }
        transitions[nextId] = run;
      }
    }
    const settleSec = finiteOr(screen.settleSec, 0);
    out[id] = {
      detect: typeof screen.detect === 'function' ? screen.detect : null,
      transitions,
      back: screen.back,
      backTo: screen.backTo,
      settleSec: settleSec > 0 ? settleSec : 0,
    };
  }
  // Dangling edge detection (Fail-Loud: a typo would otherwise silently break BFS routing)
  const known = new Set(Object.keys(out));
  for (const id of Object.keys(out)) {
    for (const nextId of Object.keys(out[id].transitions)) {
      if (!known.has(nextId)) {
        throw new Error(`meo.ui.navigateTo 的 screens.${id}.transitions 指向了未声明的界面「${nextId}」（已声明：${[...known].join(' / ')}）`);
      }
    }
    const back = normalizeBack(out[id], id);
    if (back && back.to && !known.has(back.to)) {
      throw new Error(`meo.ui.navigateTo 的 screens.${id} 的 back 目标「${back.to}」未在 screens 中声明（已声明：${[...known].join(' / ')}）`);
    }
  }
  return { screens: out, ids: Object.keys(out) };
}

/**
 * Directed outgoing edges of one screen (transitions + optional `back` when it declares a destination).
 */
function outgoingEdges(screens, id) {
  const screen = screens ? screens[id] : null;
  if (!screen || typeof screen !== 'object') return [];
  const edges = [];
  const transitions = screen.transitions;
  if (transitions && typeof transitions === 'object') {
    for (const to of Object.keys(transitions)) {
      const run = transitions[to];
      if (typeof run === 'function') edges.push({ to, run, kind: 'transition' });
    }
  }
  const back = screen.back;
  if (typeof back === 'function') {
    const to = typeof screen.backTo === 'string' ? screen.backTo.trim() : '';
    if (to && !edges.some((e) => e.to === to)) edges.push({ to, run: back, kind: 'back' });
  } else if (back && typeof back === 'object' && typeof back.run === 'function') {
    const to = typeof back.to === 'string' && back.to.trim()
      ? back.to.trim()
      : (typeof screen.backTo === 'string' ? screen.backTo.trim() : '');
    if (to && !edges.some((e) => e.to === to)) edges.push({ to, run: back.run, kind: 'back' });
  }
  return edges;
}

/**
 * BFS shortest path over the declared screen graph.
 *
 * @param {object} screens `{ [screenId]: { transitions?, back?, backTo? } }`
 * @param {string} from current screen id
 * @param {string|string[]} targets one or more acceptable destination screen ids
 * @returns {string[]|null} `[from, ..., target]` or `null` when unreachable
 */
function findScreenPath(screens, from, targets) {
  if (!screens || typeof screens !== 'object') return null;
  if (typeof from !== 'string' || !from.trim()) return null;
  const start = from.trim();
  const goal = new Set((Array.isArray(targets) ? targets : [targets])
    .filter((t) => typeof t === 'string' && t.trim())
    .map((t) => t.trim()));
  if (goal.size === 0) return null;
  if (!Object.prototype.hasOwnProperty.call(screens, start)) return null;
  if (goal.has(start)) return [start];

  const queue = [[start]];
  const seen = new Set([start]);
  while (queue.length > 0) {
    const path = queue.shift();
    const node = path[path.length - 1];
    for (const edge of outgoingEdges(screens, node)) {
      const next = edge.to;
      if (seen.has(next)) continue;
      if (!Object.prototype.hasOwnProperty.call(screens, next)) continue;
      const nextPath = path.concat(next);
      if (goal.has(next)) return nextPath;
      seen.add(next);
      queue.push(nextPath);
    }
  }
  return null;
}

/**
 * Navigate the current UI to one of the `target` screens through the declared directed graph.
 *
 * @param {object} sdk sandbox SDK surface (`log`, `checkStop` are used when present)
 * @param {object} opts see the `meo.ui.navigateTo` registry entry for the full schema
 * @returns {Promise<{ ok: boolean, target: string|string[], targets: string[], reached: string|null,
 *   startScreen: string, stepsTaken: number, path: string[], retries: number, loadingWaits: number,
 *   reason: string, elapsedMs: number }>}
 */
async function navigateTo(sdk, opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {};
  const targets = normalizeTargets(options.target);
  // Optional callbacks are type-checked before the graph so a typo is never masked by a graph error
  if (options.detectCurrent !== undefined && typeof options.detectCurrent !== 'function') {
    throw new Error('meo.ui.navigateTo 的 detectCurrent 必须是函数 (ctx) => string（返回当前 screenId 或 "unknown" / "loading"）');
  }
  if (options.isLoading !== undefined && typeof options.isLoading !== 'function') {
    throw new Error('meo.ui.navigateTo 的 isLoading 必须是函数 (ctx) => boolean（过场/黑屏/加载态判定）');
  }
  if (options.onUnknown !== undefined && typeof options.onUnknown !== 'function') {
    throw new Error('meo.ui.navigateTo 的 onUnknown 必须是函数 (ctx) => void（未知界面恢复策略）');
  }
  const detectCurrent = typeof options.detectCurrent === 'function' ? options.detectCurrent : null;
  const dryRun = Boolean(options.dryRun);
  const declaredStart = typeof options.startScreen === 'string' ? options.startScreen.trim() : '';
  // In dryRun with an explicit startScreen no classifier is needed (pure graph connectivity check)
  const { screens } = normalizeScreens(options.screens, Boolean(detectCurrent) || (dryRun && Boolean(declaredStart)));
  const screenIds = Object.keys(screens);

  for (const t of targets) {
    if (!Object.prototype.hasOwnProperty.call(screens, t)) {
      throw new Error(`meo.ui.navigateTo 的 target「${t}」未在 screens 中声明（已声明：${screenIds.join(' / ')}）`);
    }
  }

  const isLoading = typeof options.isLoading === 'function' ? options.isLoading : null;
  const onUnknown = typeof options.onUnknown === 'function' ? options.onUnknown : null;
  const maxSteps = Math.max(1, Math.min(100, Math.round(finiteOr(options.maxSteps, 12))));
  const stepRetries = Math.max(0, Math.min(6, Math.round(finiteOr(options.stepRetries, 2))));
  const transitionTimeoutSec = Math.max(0.2, Math.min(300, finiteOr(options.transitionTimeoutSec, 8)));
  const pollIntervalMs = Math.max(20, Math.min(5000, Math.round(finiteOr(options.pollIntervalMs, 250))));
  const maxUnknownStreak = Math.max(1, Math.min(50, Math.round(finiteOr(options.maxUnknownStreak, 3))));

  const log = (msg, level = 'info') => {
    if (typeof sdk?.log === 'function') sdk.log(`[UiNavigator] ${msg}`, level);
  };
  const pollsPerTransition = Math.max(1, Math.ceil((transitionTimeoutSec * 1000) / pollIntervalMs));
  const loadingBudget = Math.max(4, maxSteps * pollsPerTransition);

  const startedAt = Date.now();
  let stepsTaken = 0;
  let retries = 0;
  let loadingWaits = 0;
  let warnedUndeclared = false;

  const ctx = {
    sdk,
    target: targets.length === 1 ? targets[0] : targets.slice(),
    targets: targets.slice(),
    screens,
    step: 0,
    attempt: 0,
    phase: 'classify',
    current: null,
    from: null,
    to: null,
    dryRun,
    log,
  };

  /** Single classification pass. Honors `isLoading` first so cutscenes never look like "stuck". */
  const classifyOnce = async (phase) => {
    ctx.phase = phase;
    if (isLoading) {
      const loading = await isLoading(ctx);
      if (loading) return PSEUDO_LOADING;
    }
    if (detectCurrent) {
      const raw = await detectCurrent(ctx);
      const id = (typeof raw === 'string' && raw.trim()) ? raw.trim() : PSEUDO_UNKNOWN;
      if (id === PSEUDO_LOADING || id === PSEUDO_UNKNOWN) return id;
      if (Object.prototype.hasOwnProperty.call(screens, id)) return id;
      if (!warnedUndeclared) {
        warnedUndeclared = true;
        log(`detectCurrent 返回了未声明的界面 id「${id}」，按 unknown 处理`, 'warn');
      }
      return PSEUDO_UNKNOWN;
    }
    for (const id of screenIds) {
      const detect = screens[id].detect;
      if (typeof detect !== 'function') continue;
      const hit = await detect(ctx);
      if (hit) return id;
    }
    return PSEUDO_UNKNOWN;
  };

  // ── dryRun: validate graph connectivity & return the shortest planned path without any input ──
  if (dryRun) {
    let startScreen = declaredStart;
    if (!startScreen) {
      try {
        startScreen = await classifyOnce('classify');
      } catch (e) {
        if (isStopError(e)) throw e;
        log(`dryRun 分类失败（按 unknown 处理）：${String(e?.message || e)}`, 'warn');
        startScreen = PSEUDO_UNKNOWN;
      }
    }
    const planned = Object.prototype.hasOwnProperty.call(screens, startScreen)
      ? findScreenPath(screens, startScreen, targets)
      : null;
    const unreachable = screenIds.filter((id) => !findScreenPath(screens, id, targets));
    if (!planned) {
      log(`dryRun 图连通性校验失败：从「${startScreen}」无法到达目标 ${targets.join(' / ')}`, 'error');
    }
    return {
      ok: Boolean(planned),
      dryRun: true,
      target: ctx.target,
      targets: targets.slice(),
      reached: planned ? planned[planned.length - 1] : null,
      startScreen,
      stepsTaken: 0,
      path: planned || [],
      retries: 0,
      loadingWaits: 0,
      reason: planned ? 'dry_run' : 'dry_run_unreachable',
      unreachableScreens: unreachable,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const recordScreen = (id, list) => {
    if (typeof id !== 'string' || !id) return;
    if (list.length === 0 || list[list.length - 1] !== id) list.push(id);
  };

  /**
   * Poll until the cutscene/loading state clears and report what screen we ended up on.
   *  - `arrived` : the expected next screen is on screen,
   *  - `diverted`: an unexpected (but declared) screen appeared -> caller re-plans,
   *  - `stuck`   : still on the origin screen after the timeout -> the click was swallowed,
   *  - `loading_timeout`: cutscene/loading never ended within the global budget.
   */
  const waitSettled = async (expect, prev) => {
    let deadline = Date.now() + transitionTimeoutSec * 1000;
    for (;;) {
      if (typeof sdk?.checkStop === 'function') sdk.checkStop();
      const seen = await classifyOnce('settle');
      if (seen === PSEUDO_LOADING) {
        loadingWaits += 1;
        if (loadingWaits > loadingBudget) return { state: 'loading_timeout', seen };
        log(`检测到过场/加载态（第 ${loadingWaits} 次静候），继续等待而不消耗重试、不重发点击`, 'info');
        deadline = Date.now() + transitionTimeoutSec * 1000;
        await sleepMs(sdk, pollIntervalMs);
        continue;
      }
      if (seen === expect) return { state: 'arrived', seen };
      if (seen !== prev) return { state: 'diverted', seen };
      if (Date.now() >= deadline) return { state: 'stuck', seen };
      await sleepMs(sdk, pollIntervalMs);
    }
  };

  let current = await classifyOnce('classify');
  const startScreen = current;
  const path = [];
  recordScreen(current, path);
  ctx.current = current;

  let unknownStreak = 0;
  let reached = null;
  let reason = 'max_steps';

  for (;;) {
    if (typeof sdk?.checkStop === 'function') sdk.checkStop();
    ctx.current = current;

    if (targets.includes(current)) {
      reached = current;
      reason = 'reached';
      break;
    }

    if (current === PSEUDO_LOADING) {
      loadingWaits += 1;
      if (loadingWaits > loadingBudget) {
        reason = 'loading_timeout';
        log(`过场/加载态等待超过预算 ${loadingBudget} 次，Fail-Loud 中止`, 'error');
        break;
      }
      await sleepMs(sdk, pollIntervalMs);
      const next = await classifyOnce('classify');
      if (next !== current) {
        current = next;
        recordScreen(current, path);
      }
      continue;
    }

    const known = Object.prototype.hasOwnProperty.call(screens, current);
    const plan = known ? findScreenPath(screens, current, targets) : null;

    if (!plan) {
      if (!known) {
        unknownStreak += 1;
        log(`当前界面未知（连续第 ${unknownStreak}/${maxUnknownStreak} 次），不私自按 ESC`, 'warn');
        if (unknownStreak >= maxUnknownStreak) {
          reason = onUnknown ? 'unknown_exhausted' : 'unknown_stuck';
          log(onUnknown
            ? `onUnknown 连续 ${unknownStreak} 次恢复后仍处于未知界面，Fail-Loud 中止`
            : `未提供 onUnknown 恢复策略且连续 ${unknownStreak} 次处于未知界面，Fail-Loud 中止（严禁无脑按 ESC）`, 'error');
          break;
        }
        if (onUnknown) {
          ctx.phase = 'unknown';
          await onUnknown(ctx);
        }
        await sleepMs(sdk, pollIntervalMs);
        const next = await classifyOnce('classify');
        if (next !== current) {
          current = next;
          recordScreen(current, path);
        }
        if (current !== PSEUDO_UNKNOWN) unknownStreak = 0;
        continue;
      }
      reason = 'no_path';
      log(`从界面「${current}」无法通过已声明转移到达目标 ${targets.join(' / ')}，Fail-Loud 中止`, 'error');
      break;
    }

    if (stepsTaken >= maxSteps) {
      reason = 'max_steps';
      log(`已达最大步数 ${maxSteps} 仍未抵达目标 ${targets.join(' / ')}，Fail-Loud 中止`, 'error');
      break;
    }

    unknownStreak = 0;
    const expect = plan[1];
    const edge = outgoingEdges(screens, current).find((e) => e.to === expect);
    if (!edge) {
      reason = 'no_path';
      log(`寻路给出「${current}」→「${expect}」但未找到对应的转移回调，Fail-Loud 中止`, 'error');
      break;
    }

    ctx.from = current;
    ctx.to = expect;
    stepsTaken += 1;
    ctx.step = stepsTaken;

    let hopOk = false;
    let observed = current;
    let loadingStalled = false;

    for (let attempt = 0; attempt <= stepRetries; attempt += 1) {
      ctx.attempt = attempt;
      ctx.phase = 'transition';
      await edge.run(ctx);
      const settleSec = screens[expect].settleSec;
      if (settleSec > 0) await sleepMs(sdk, settleSec * 1000);
      const settled = await waitSettled(expect, current);
      if (settled.state === 'loading_timeout') {
        reason = 'loading_timeout';
        loadingStalled = true;
        break;
      }
      if (settled.state === 'arrived' || settled.state === 'diverted') {
        hopOk = true;
        observed = settled.seen;
        if (settled.state === 'diverted') {
          log(`转移「${current}」→「${expect}」意外落到了「${observed}」，基于新当前态重新寻路`, 'warn');
        }
        break;
      }
      // state === 'stuck' : still on the origin screen -> the click was swallowed by a cutscene / first-click highlight
      if (attempt < stepRetries) {
        retries += 1;
        log(`转移「${current}」→「${expect}」未生效（仍在「${current}」），第 ${attempt + 1} 次自动重发`, 'warn');
      }
    }

    if (loadingStalled) break;
    if (!hopOk) {
      reason = 'transition_failed';
      log(`转移「${current}」→「${expect}」在 ${stepRetries + 1} 次尝试后仍未生效，Fail-Loud 中止`, 'error');
      break;
    }

    current = observed;
    recordScreen(current, path);
    ctx.current = current;
  }

  const ok = reason === 'reached';
  log(ok
    ? `✅ 已抵达目标「${reached}」（${stepsTaken} 步 / 重试 ${retries} 次 / 过场静候 ${loadingWaits} 次）`
    : `❌ 导航未抵达目标（reason=${reason}，${stepsTaken} 步，路径 ${path.join('→')}）`, ok ? 'success' : 'error');

  return {
    ok,
    dryRun: false,
    target: ctx.target,
    targets: targets.slice(),
    reached,
    startScreen,
    stepsTaken,
    path,
    retries,
    loadingWaits,
    reason,
    elapsedMs: Date.now() - startedAt,
  };
}

module.exports = {
  navigateTo,
  findScreenPath,
  outgoingEdges,
  normalizeTargets,
  normalizeScreens,
  PSEUDO_UNKNOWN,
  PSEUDO_LOADING,
};
