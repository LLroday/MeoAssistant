'use strict';

/**
 * GAP-69: Declarative UI State Machine Primitive (meo.ui.runStateMachine)
 *
 * Solves common desktop/game UI automation pitfalls in a single generic loop:
 * - Single shared frame per tick (lazy cached capture / cursorState / scan / ocr)
 * - Priority-ordered state matching with automatic multi-state conflict detection
 * - Built-in per-state cooldown, stay-count guard, transition timeline & idle recovery
 */

function createTickFrame(sdk, opts = {}) {
  let captureObj = null;
  let cursorObj = null;
  const ocrCache = new Map();
  const scanCache = new Map();

  const ensureCapture = async () => {
    if (captureObj) return captureObj;
    captureObj = await sdk.capture(true);
    return captureObj;
  };

  return {
    get captureId() {
      return captureObj?.captureId || 0;
    },
    async capture() {
      return ensureCapture();
    },
    async cursorState() {
      if (cursorObj) return cursorObj;
      cursorObj = typeof sdk.cursorState === 'function'
        ? await sdk.cursorState().catch(() => ({ pointerLocked: false, showing: true }))
        : { pointerLocked: false, showing: true };
      return cursorObj;
    },
    async scan(checks, scanOpts = {}) {
      const hasExplicitCap = Boolean(scanOpts && scanOpts.captureId);
      const canReuse = Boolean(captureObj?.captureId > 0 && !hasExplicitCap && !scanOpts?.region);
      const effOpts = canReuse
        ? { ...scanOpts, captureId: captureObj.captureId }
        : { mode: opts.scanMode || 'fast_screen', ephemeral: true, ...scanOpts };
      const key = JSON.stringify([checks, effOpts]);
      if (scanCache.has(key)) return scanCache.get(key);
      const res = await sdk.scan(checks, effOpts);
      if (!captureObj && res?.captureId > 0) {
        captureObj = { captureId: res.captureId, width: res.width || 0, height: res.height || 0 };
      }
      scanCache.set(key, res);
      return res;
    },
    async findImage(assetName, findOpts = {}) {
      const cap = await ensureCapture();
      return sdk.findImage(assetName, { ...findOpts, fresh: false, captureId: cap?.captureId || undefined });
    },
    async findText(query, findOpts = {}) {
      const cap = await ensureCapture();
      return sdk.findText(query, { ...findOpts, fresh: false, captureId: cap?.captureId || undefined });
    },
    async detectOnnx(modelPath, detOpts = {}) {
      const cap = await ensureCapture();
      return sdk.detectOnnx(modelPath, { ...detOpts, fresh: false, captureId: cap?.captureId || undefined });
    },
    async runPipeline(spec, pipeOpts = {}) {
      const cap = await ensureCapture();
      return sdk.vision.runPipeline(spec, { ...pipeOpts, fresh: false, captureId: cap?.captureId || undefined });
    },
    async colorRatio(color, region = '', crOpts = {}) {
      const cap = await ensureCapture();
      return sdk.colorRatio(color, region, { ...crOpts, fresh: false, captureId: cap?.captureId || undefined });
    },
    async ocr(region = '', ocrOpts = {}) {
      const reg = String(region || '');
      const key = JSON.stringify([reg, ocrOpts]);
      if (ocrCache.has(key)) return ocrCache.get(key);
      const cap = await ensureCapture();
      const lines = await sdk.ocr(reg, {
        ...ocrOpts,
        fresh: false,
        captureId: cap?.captureId || undefined,
      });
      const text = String(lines?.text ?? (Array.isArray(lines) ? lines.map((l) => l.text).join('\n') : ''));
      const cleanText = text.replace(/\s+/g, '');
      const wrapped = { ok: true, lines: Array.isArray(lines) ? lines : [], text, cleanText };
      ocrCache.set(key, wrapped);
      return wrapped;
    },
    async ocrBatch(regions, batchOpts = {}) {
      const cap = await ensureCapture();
      return sdk.ocrBatch(regions, {
        ...batchOpts,
        fresh: false,
        captureId: cap?.captureId || undefined,
      });
    },
  };
}

/**
 * Run a declarative priority-ordered UI state machine.
 *
 * @param {object} sdk - MeoScript SDK instance
 * @param {Array<{
 *   id: string,
 *   priority?: number,
 *   when: (frame: object, state: object) => Promise<boolean|object> | boolean | object,
 *   act: (frame: object, ctrl: object) => Promise<any> | any,
 *   cooldownMs?: number,
 *   maxConsecutive?: number,
 *   settleSec?: number,
 *   exclusive?: boolean
 * }>} states
 * @param {object} opts
 */
async function runStateMachine(sdk, states = [], opts = {}) {
  const stateList = (Array.isArray(states) ? states : [])
    .filter((s) => s && typeof s === 'object' && typeof s.when === 'function' && typeof s.act === 'function')
    .map((s, idx) => ({
      id: String(s.id || s.name || `state_${idx}`),
      priority: Number.isFinite(Number(s.priority)) ? Number(s.priority) : (100 - idx),
      when: s.when,
      act: s.act,
      cooldownMs: Math.max(0, Number(s.cooldownMs || 0)),
      maxConsecutive: Math.max(0, Number(s.maxConsecutive || 0)),
      settleSec: Math.max(0, Number(s.settleSec || 0)),
      exclusive: s.exclusive !== false,
    }))
    .sort((a, b) => b.priority - a.priority);

  if (stateList.length === 0) {
    throw new Error('meo.ui.runStateMachine 需要至少 1 个包含 when/act 的状态定义');
  }

  const maxDurationSec = Math.max(1, Number(opts.maxDurationSec ?? 120));
  const maxTicks = Math.max(0, Number(opts.maxTicks ?? 0));
  const tickIntervalSec = opts.tickIntervalMs !== undefined
    ? Math.max(0, Number(opts.tickIntervalMs) / 1000)
    : Math.max(0.02, Number(opts.tickIntervalSec ?? 0.25));
  const detectConflicts = opts.detectConflicts !== false;
  const maxIdleTicks = Math.max(0, Number(opts.maxIdleTicks ?? 0));
  const onIdle = typeof opts.onIdle === 'function' ? opts.onIdle : null;
  const onTransition = typeof opts.onTransition === 'function' ? opts.onTransition : null;

  const startMs = Date.now();
  const lastFiredAt = new Map();
  const transitions = [];
  const stateCounts = {};
  const conflicts = [];

  let ticks = 0;
  let idleTicks = 0;
  let lastStateId = '';
  let consecutiveSame = 0;
  let finished = false;
  let finishReason = 'timeout';
  let finishValue = undefined;
  const shared = (opts.initialData && typeof opts.initialData === 'object') ? { ...opts.initialData } : {};

  while (!finished) {
    if (typeof sdk.checkStop === 'function') sdk.checkStop();
    const elapsedSec = (Date.now() - startMs) / 1000;
    if (elapsedSec >= maxDurationSec) {
      finishReason = 'timeout';
      break;
    }
    if (maxTicks > 0 && ticks >= maxTicks) {
      finishReason = 'max_ticks';
      break;
    }
    ticks += 1;

    const frame = createTickFrame(sdk, opts);
    const now = Date.now();
    const matched = [];

    for (const st of stateList) {
      const prevAt = lastFiredAt.get(st.id) || 0;
      if (st.cooldownMs > 0 && (now - prevAt) < st.cooldownMs) continue;
      let predRes = false;
      try {
        predRes = await st.when(frame, {
          tick: ticks,
          elapsedSec,
          lastState: lastStateId,
          consecutiveSame,
          idleTicks,
          data: shared,
        });
      } catch (e) {
        sdk.log?.(`[StateMachine] 状态「${st.id}」when 异常: ${e?.message || e}`, 'warn');
        predRes = false;
      }
      if (predRes) {
        matched.push({ state: st, matchData: predRes });
        if (!detectConflicts) break;
      }
    }

    if (matched.length > 1 && detectConflicts) {
      const excl = matched.filter((m) => m.state.exclusive);
      if (excl.length > 1) {
        const pair = excl.map((m) => m.state.id).join(' vs ');
        conflicts.push({ tick: ticks, states: excl.map((m) => m.state.id) });
        sdk.log?.(`[StateMachine] 互斥状态冲突告警(tick=${ticks}): ${pair}，按优先级执行「${matched[0].state.id}」`, 'warn');
      }
    }

    if (matched.length === 0) {
      idleTicks += 1;
      if (onIdle) {
        const ctrl = {
          tick: ticks,
          idleTicks,
          elapsedSec,
          data: shared,
          finish: (val, reason = 'finished') => { finished = true; finishValue = val; finishReason = reason; },
        };
        await onIdle(frame, ctrl);
      }
      if (maxIdleTicks > 0 && idleTicks >= maxIdleTicks && !finished) {
        finishReason = 'idle_limit';
        break;
      }
      if (!finished) await sdk.sleep(tickIntervalSec);
      continue;
    }

    idleTicks = 0;
    const chosen = matched[0];
    const st = chosen.state;
    if (st.id === lastStateId) {
      consecutiveSame += 1;
    } else {
      const fromId = lastStateId;
      lastStateId = st.id;
      consecutiveSame = 1;
      const tr = { from: fromId || null, to: st.id, tick: ticks, elapsedMs: Date.now() - startMs };
      transitions.push(tr);
      if (transitions.length > 100) transitions.shift();
      if (onTransition) await onTransition(tr);
    }

    if (st.maxConsecutive > 0 && consecutiveSame > st.maxConsecutive) {
      sdk.log?.(`[StateMachine] 状态「${st.id}」连续停留超过上限(${st.maxConsecutive})，中止状态机`, 'warn');
      finishReason = `stuck:${st.id}`;
      break;
    }

    lastFiredAt.set(st.id, Date.now());
    stateCounts[st.id] = (stateCounts[st.id] || 0) + 1;

    const ctrl = {
      stateId: st.id,
      tick: ticks,
      elapsedSec,
      consecutive: consecutiveSame,
      match: chosen.matchData,
      data: shared,
      finish: (val, reason = 'finished') => { finished = true; finishValue = val; finishReason = reason; },
      abort: (reason = 'aborted') => { finished = true; finishReason = reason; },
    };

    const runAction = async () => st.act(frame, ctrl);
    if (typeof sdk.phase === 'function') {
      await sdk.phase(`sm:${st.id}`, runAction);
    } else {
      await runAction();
    }

    if (!finished) {
      const waitS = st.settleSec > 0 ? st.settleSec : tickIntervalSec;
      if (waitS > 0) await sdk.sleep(waitS);
    }
  }

  return {
    ok: finished && !String(finishReason).startsWith('abort') && !String(finishReason).startsWith('stuck'),
    reason: finishReason,
    value: finishValue,
    ticks,
    elapsedMs: Date.now() - startMs,
    lastState: lastStateId,
    stateCounts,
    transitions,
    conflicts,
    warnings: conflicts,
    data: shared,
  };
}

/**
 * GAP-89: Closed-loop click with automatic unfocused-window / highlight-swallow retry.
 * Clicks (x, y) and verifies effect via custom `verify(attempt)` predicate OR `regionDiff(verifyRegion) >= minDiff`.
 */
async function clickUntilChanged(sdk, x, y, opts = {}) {
  const maxTries = Math.max(1, Math.min(8, Math.round(Number(opts.maxTries ?? 3))));
  const afterSec = Math.max(0.05, Number(opts.after ?? opts.afterSec ?? 0.65));
  const verifyFn = typeof opts.verify === 'function' ? opts.verify : null;
  const verifyRegion = String(opts.verifyRegion || '').trim();
  const minDiff = Math.max(0.2, Number(opts.minDiff ?? 2.0));
  const clickOpts = { ...(opts.clickOpts || {}), after: afterSec };

  if (verifyFn && typeof verifyFn !== 'function') {
    throw new Error('meo.ui.clickUntilChanged: verify 必须是函数');
  }

  let lastDiff = 0;
  for (let attempt = 1; attempt <= maxTries; attempt += 1) {
    if (typeof sdk.checkStop === 'function') sdk.checkStop();
    let beforeCap = null;
    if (!verifyFn && verifyRegion && typeof sdk.capture === 'function' && typeof sdk.regionDiff === 'function') {
      beforeCap = await sdk.capture({ mode: opts.captureMode || 'fast_screen' }).catch(() => null);
    }
    await sdk.click(x, y, clickOpts);
    if (verifyFn) {
      const ok = Boolean(await verifyFn({ attempt, x, y }));
      if (ok) return { ok: true, attempts: attempt, diff: null };
    } else if (beforeCap && verifyRegion) {
      const afterCap = await sdk.capture({ mode: opts.captureMode || 'fast_screen' }).catch(() => null);
      if (afterCap) {
        const diffRes = await sdk.regionDiff(beforeCap, afterCap, verifyRegion).catch(() => null);
        lastDiff = Number(diffRes?.meanDiff ?? diffRes?.diff ?? 0);
        if (lastDiff >= minDiff) {
          return { ok: true, attempts: attempt, diff: Math.round(lastDiff * 100) / 100 };
        }
      }
    } else {
      return { ok: true, attempts: attempt, diff: null };
    }
  }
  return { ok: false, attempts: maxTries, diff: Math.round(lastDiff * 100) / 100 };
}

/**
 * GAP-89: Declarative menu-navigation convergence helper built on `runStateMachine`.
 * Automatically injects a top-priority target state that finishes cleanly once `isTarget(frame)` matches.
 */
async function reachState(sdk, targetId, opts = {}) {
  const id = String(targetId || 'target');
  if (typeof opts.isTarget !== 'function') {
    throw new Error('meo.ui.reachState 需要 isTarget(frame) 目标态判定函数');
  }
  const routes = Array.isArray(opts.routes) ? opts.routes : (Array.isArray(opts.states) ? opts.states : []);
  const targetState = {
    id,
    priority: Number(opts.targetPriority ?? 1000),
    when: opts.isTarget,
    act: async (_f, ctrl) => {
      ctrl.finish(ctrl.match === true ? id : ctrl.match, 'reached');
    },
  };
  const res = await runStateMachine(sdk, [targetState, ...routes], {
    maxDurationSec: Number(opts.maxDurationSec ?? 45),
    maxTicks: Number(opts.maxTicks ?? 18),
    tickIntervalSec: Number(opts.tickIntervalSec ?? 0.45),
    onIdle: opts.onIdle,
    onTransition: opts.onTransition,
  });
  return {
    ...res,
    reached: Boolean(res.ok && res.reason === 'reached'),
  };
}

module.exports = {
  createTickFrame,
  runStateMachine,
  clickUntilChanged,
  reachState,
};
