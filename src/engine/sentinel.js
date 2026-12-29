'use strict';

/**
 * GAP-143: Sentinel Parallel Trigger Group (meo.rt.runSentinelGroup).
 *
 * Companion / multi-trigger orchestrator built for concurrent low-coupling observation:
 *   1. Shared Frame Bus (Frame Hub): captures at most ONE frame per tick and evaluates
 *      all enabled triggers' declarative sensors in a single batched native scan, with a
 *      per-tick memoization bag (`frame.memo(key, fn)`) so shared scene queries run once.
 *   2. Priority Input Lease Arbiter: multiple triggers observe concurrently, while only
 *      the highest-priority active exclusive trigger holds input ownership. A higher-
 *      priority trigger preempts a preemptible lower-priority lease cleanly (aborting its
 *      AbortController, releasing all held keys, and invoking `onPreempt`). Non-exclusive
 *      triggers (`exclusive: false`) run without blocking or competing for input.
 *   3. Human-Activity Yield Guard: skips dispatching `yieldToHuman` triggers whenever
 *      physical user input occurred within `humanYieldMs`, preventing input fights during
 *      manual play or desktop work.
 *   4. Independent Live Hot Toggles: every trigger can be toggled live via `ctrl.setEnabled`,
 *      dynamic `enabled: () => bool`, or runtime variable `sentinel.<id>.enabled`.
 *
 * Strictly generic — zero game-specific names, keys, or assumptions.
 */

const { isStopError, sdkSleep } = require('./primitives');
const { captureSource, sameCaptureSource, nextObservation, needsPixels } = require('./capture-source');
const { CAPTURE_MODES } = require('../shared/scan-contract');

const ALLOWED_CONFIG_KEYS = new Set([
  'name', 'hz', 'captureMode', 'ephemeral', 'region',
  'maxDurationSec', 'maxTicks', 'humanYieldMs', 'continueOnError',
  'triggers', 'onStart', 'onTick', 'onStateChange',
  'getHumanIdleMs', 'dryRun',
]);

const ALLOWED_TRIGGER_KEYS = new Set([
  'id', 'name', 'enabled', 'priority', 'intervalMs', 'cooldownMs',
  'sustainHits', 'exclusive', 'preemptible', 'yieldToHuman',
  'needsCapture', 'sensors', 'shouldTrigger', 'run',
  'onPreempt', 'onFinish',
]);

function checkNonNegative(val, label) {
  if (!Number.isFinite(val) || val < 0) {
    throw new Error(`meo.rt.runSentinelGroup: ${label} 必须为非负有限数字`);
  }
}

function validateConfig(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('meo.rt.runSentinelGroup: 配置必须是对象');
  }
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_CONFIG_KEYS.has(k)) {
      throw new Error(`meo.rt.runSentinelGroup: 未知配置项「${k}」，可用项：${[...ALLOWED_CONFIG_KEYS].join(', ')}`);
    }
  }
  if (!Array.isArray(raw.triggers) || raw.triggers.length === 0) {
    throw new Error('meo.rt.runSentinelGroup: triggers 必须是非空数组');
  }

  const hz = raw.hz === undefined ? 10 : Number(raw.hz);
  if (!Number.isFinite(hz) || hz < 0.5 || hz > 60) {
    throw new Error('meo.rt.runSentinelGroup: hz 必须在 0.5~60 之间');
  }
  const maxDurationSec = raw.maxDurationSec === undefined ? 0 : Number(raw.maxDurationSec);
  checkNonNegative(maxDurationSec, 'maxDurationSec');
  const maxTicks = raw.maxTicks === undefined ? 0 : Number(raw.maxTicks);
  if (!Number.isSafeInteger(maxTicks) || maxTicks < 0) {
    throw new Error('meo.rt.runSentinelGroup: maxTicks 必须是非负整数');
  }
  const humanYieldMs = raw.humanYieldMs === undefined ? 450 : Number(raw.humanYieldMs);
  checkNonNegative(humanYieldMs, 'humanYieldMs');

  const seenIds = new Set();
  const triggers = raw.triggers.map((t, idx) => {
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      throw new Error(`meo.rt.runSentinelGroup: triggers[${idx}] 必须是对象`);
    }
    for (const tk of Object.keys(t)) {
      if (!ALLOWED_TRIGGER_KEYS.has(tk)) {
        throw new Error(`meo.rt.runSentinelGroup: triggers[${idx}] 含未知字段「${tk}」`);
      }
    }
    const id = String(t.id || '').trim();
    if (!id) throw new Error(`meo.rt.runSentinelGroup: triggers[${idx}] 缺少 id`);
    if (seenIds.has(id)) throw new Error(`meo.rt.runSentinelGroup: 重复的触发器 id「${id}」`);
    seenIds.add(id);

    if (typeof t.run !== 'function') {
      throw new Error(`meo.rt.runSentinelGroup: 触发器「${id}」缺少必填执行函数 run(match, ctx)`);
    }
    const hasSensors = Array.isArray(t.sensors) && t.sensors.length > 0;
    if (t.shouldTrigger !== undefined && typeof t.shouldTrigger !== 'function') {
      throw new Error(`meo.rt.runSentinelGroup: 触发器「${id}」的 shouldTrigger 必须是函数`);
    }
    if (!hasSensors && typeof t.shouldTrigger !== 'function') {
      throw new Error(`meo.rt.runSentinelGroup: 触发器「${id}」必须提供 shouldTrigger 函数或 sensors 数组`);
    }

    const priority = t.priority === undefined ? 50 : Number(t.priority);
    if (!Number.isFinite(priority)) throw new Error(`meo.rt.runSentinelGroup: 触发器「${id}」的 priority 必须是数字`);
    const intervalMs = t.intervalMs === undefined ? 0 : Number(t.intervalMs);
    checkNonNegative(intervalMs, `triggers[${id}].intervalMs`);
    const cooldownMs = t.cooldownMs === undefined ? 0 : Number(t.cooldownMs);
    checkNonNegative(cooldownMs, `triggers[${id}].cooldownMs`);
    const sustainHits = t.sustainHits === undefined ? 1 : Number(t.sustainHits);
    if (!Number.isSafeInteger(sustainHits) || sustainHits < 1 || sustainHits > 30) {
      throw new Error(`meo.rt.runSentinelGroup: 触发器「${id}」的 sustainHits 必须是 1~30 的整数`);
    }

    return {
      id,
      name: String(t.name || id),
      enabledSpec: t.enabled === undefined ? true : t.enabled,
      priority,
      intervalMs,
      cooldownMs,
      sustainHits,
      exclusive: t.exclusive !== false,
      preemptible: t.preemptible !== false,
      yieldToHuman: t.yieldToHuman !== false,
      needsCapture: Boolean(t.needsCapture),
      sensors: hasSensors ? t.sensors : [],
      shouldTrigger: t.shouldTrigger || null,
      run: t.run,
      onPreempt: typeof t.onPreempt === 'function' ? t.onPreempt : null,
      onFinish: typeof t.onFinish === 'function' ? t.onFinish : null,
    };
  });

  const captureMode = String(raw.captureMode || 'fast_screen').trim().toLowerCase();
  if (!CAPTURE_MODES.includes(captureMode)) throw new Error('未知 captureMode ' + captureMode);
  // Sort evaluation order by priority descending so highest priority wins ties deterministically
  triggers.sort((a, b) => b.priority - a.priority);

  return {
    name: String(raw.name || 'sentinel_group'),
    hz,
    captureMode,
    ephemeral: raw.ephemeral !== false,
    region: String(raw.region || ''),
    maxDurationSec,
    maxTicks,
    humanYieldMs,
    continueOnError: raw.continueOnError !== false,
    triggers,
    onStart: typeof raw.onStart === 'function' ? raw.onStart : null,
    onTick: typeof raw.onTick === 'function' ? raw.onTick : null,
    onStateChange: typeof raw.onStateChange === 'function' ? raw.onStateChange : null,
    getHumanIdleMs: typeof raw.getHumanIdleMs === 'function' ? raw.getHumanIdleMs : null,
    dryRun: Boolean(raw.dryRun),
  };
}

async function runSentinelGroup(sdk, rawConfig = {}, hooks = {}) {
  const cfg = validateConfig(rawConfig);
  const onHeartbeat = typeof hooks?.onHeartbeat === 'function' ? hooks.onHeartbeat : null;
  const heartbeatIntervalMs = Math.max(1000, Number(hooks?.heartbeatIntervalMs ?? 3000));

  if (cfg.dryRun) {
    return {
      ok: true,
      dryRun: true,
      name: cfg.name,
      reason: 'dry_run',
      ticks: 0,
      elapsedMs: 0,
      triggers: Object.fromEntries(cfg.triggers.map((t) => [t.id, {
        name: t.name, priority: t.priority, exclusive: t.exclusive,
        fires: 0, successes: 0, failures: 0, preemptions: 0, suppressed: 0, yielded: 0,
      }])),
      plan: {
        hz: cfg.hz,
        captureMode: cfg.captureMode,
        humanYieldMs: cfg.humanYieldMs,
        triggerOrder: cfg.triggers.map((t) => ({ id: t.id, priority: t.priority, exclusive: t.exclusive, intervalMs: t.intervalMs })),
      },
    };
  }

  const startedAt = Date.now();
  const tickPeriodMs = 1000 / cfg.hz;
  let lastHeartbeatAt = 0;
  let ticks = 0;
  let stopRequested = false;
  let stopReason = 'completed';
  let fatalError = null;

  // Per-trigger live state & telemetry
  const enabledOverrides = new Map();
  const stateById = new Map();
  for (const t of cfg.triggers) {
    stateById.set(t.id, {
      lastCheckedAt: 0,
      lastFinishedAt: 0,
      streak: 0,
      running: false,
      fires: 0,
      successes: 0,
      failures: 0,
      preemptions: 0,
      suppressed: 0,
      yielded: 0,
      totalRunMs: 0,
      lastError: '',
    });
  }

  let activeLease = null; // { trigger, controller, preempted, promise, startedAt }
  const backgroundTasks = new Set();

  function isTriggerEnabled(t) {
    if (enabledOverrides.has(t.id)) return enabledOverrides.get(t.id);
    const varOverride = sdk?.getVar?.(`sentinel.${t.id}.enabled`, null);
    if (typeof varOverride === 'boolean') return varOverride;
    if (typeof t.enabledSpec === 'function') {
      try { return Boolean(t.enabledSpec()); } catch (e) { if (isStopError(e)) throw e; return false; }
    }
    return Boolean(t.enabledSpec);
  }

  const hasSharedVars = typeof sdk?.setVar === 'function' && typeof sdk?.getVar === 'function';
  if (hasSharedVars) {
    try {
      sdk.setVar('sentinel._triggers', cfg.triggers.map((t) => ({
        id: t.id,
        name: t.name,
        priority: t.priority,
        exclusive: t.exclusive,
      })));
      for (const t of cfg.triggers) {
        if (typeof sdk.getVar(`sentinel.${t.id}.enabled`, null) !== 'boolean') {
          sdk.setVar(`sentinel.${t.id}.enabled`, isTriggerEnabled(t));
        }
      }
    } catch { /* ignore */ }
  }

  function snapshotTelemetry() {
    const out = {};
    for (const t of cfg.triggers) {
      const s = stateById.get(t.id);
      out[t.id] = {
        name: t.name,
        enabled: isTriggerEnabled(t),
        priority: t.priority,
        exclusive: t.exclusive,
        running: s.running,
        fires: s.fires,
        successes: s.successes,
        failures: s.failures,
        preemptions: s.preemptions,
        suppressed: s.suppressed,
        yielded: s.yielded,
        avgMs: s.fires > 0 ? Math.round(s.totalRunMs / s.fires) : 0,
        ...(s.lastError ? { lastError: s.lastError } : {}),
      };
    }
    return out;
  }

  const ctrl = {
    setEnabled(id, enabled) {
      if (!stateById.has(id)) throw new Error(`meo.rt.runSentinelGroup: 未知触发器 id「${id}」`);
      const next = Boolean(enabled);
      if (hasSharedVars) {
        enabledOverrides.delete(id);
        try { sdk.setVar(`sentinel.${id}.enabled`, next); } catch { enabledOverrides.set(id, next); }
      } else {
        enabledOverrides.set(id, next);
      }
      if (cfg.onStateChange) {
        try { cfg.onStateChange({ type: 'toggle', triggerId: id, enabled: next, nowMs: Date.now() }); }
        catch (e) { if (isStopError(e)) throw e; }
      }
      return next;
    },
    isEnabled(id) {
      const t = cfg.triggers.find((x) => x.id === id);
      return t ? isTriggerEnabled(t) : false;
    },
    getStats() {
      return {
        name: cfg.name,
        ticks,
        elapsedMs: Date.now() - startedAt,
        activeLeaseOwner: activeLease ? activeLease.trigger.id : null,
        triggers: snapshotTelemetry(),
      };
    },
    stop(reason = 'stopped_by_trigger') {
      stopRequested = true;
      stopReason = String(reason || 'stopped_by_trigger');
    },
  };

  async function preemptActiveLease(reason = 'preempted') {
    const lease = activeLease;
    if (!lease) return;
    lease.preempted = true;
    try { lease.controller.abort(reason); } catch { /* ignore */ }
    const st = stateById.get(lease.trigger.id);
    if (st) st.preemptions += 1;
    try { await sdk?.releaseAllKeys?.(); } catch (e) { if (isStopError(e)) throw e; }
    if (lease.trigger.onPreempt) {
      try { await lease.trigger.onPreempt({ reason, triggerId: lease.trigger.id, ctrl }); }
      catch (e) { if (isStopError(e)) throw e; }
    }
    try { await lease.promise; } catch (e) { if (isStopError(e)) throw e; }
    if (activeLease === lease) activeLease = null;
  }

  function launchTrigger(t, match, frame) {
    const st = stateById.get(t.id);
    const controller = new AbortController();
    const runStartedAt = Date.now();
    st.running = true;
    st.fires += 1;
    st.streak = 0;

    const entry = {
      trigger: t,
      controller,
      preempted: false,
      startedAt: runStartedAt,
      promise: null,
    };

    const runCtx = {
      triggerId: t.id,
      signal: controller.signal,
      isPreempted: () => entry.preempted || controller.signal.aborted,
      frame,
      setEnabled: ctrl.setEnabled,
      isEnabled: ctrl.isEnabled,
      getStats: ctrl.getStats,
      stop: ctrl.stop,
      releaseLease: () => {
        if (activeLease === entry) activeLease = null;
      },
    };

    if (t.exclusive) {
      activeLease = entry;
      if (cfg.onStateChange) {
        try { cfg.onStateChange({ type: 'lease_acquired', triggerId: t.id, priority: t.priority, nowMs: runStartedAt }); }
        catch (e) { if (isStopError(e)) throw e; }
      }
    }

    const p = (async () => {
      let okRun = true;
      try {
        await t.run(match, runCtx);
        st.successes += 1;
      } catch (e) {
        okRun = false;
        if (isStopError(e)) {
          fatalError = e;
          stopRequested = true;
          stopReason = e.status || 'stopped';
          return;
        }
        if (entry.preempted || controller.signal.aborted) {
          return;
        }
        st.failures += 1;
        st.lastError = String(e?.message || e);
        sdk?.log?.(`[Sentinel:${t.id}] 执行异常：${st.lastError}`, 'warn');
        if (!cfg.continueOnError) {
          fatalError = e;
          stopRequested = true;
          stopReason = 'error';
        }
      } finally {
        const elapsed = Date.now() - runStartedAt;
        st.totalRunMs += elapsed;
        st.running = false;
        st.lastFinishedAt = Date.now();
        if (t.exclusive) {
          try { await sdk?.releaseAllKeys?.(); } catch (e) { if (isStopError(e)) fatalError = e; }
          if (activeLease === entry) {
            activeLease = null;
            if (cfg.onStateChange) {
              try { cfg.onStateChange({ type: 'lease_released', triggerId: t.id, ok: okRun, elapsedMs: elapsed, nowMs: Date.now() }); }
              catch (e) { if (isStopError(e)) fatalError = e; }
            }
          }
        }
        if (t.onFinish) {
          try { await t.onFinish({ ok: okRun, preempted: entry.preempted, elapsedMs: elapsed, ctrl }); }
          catch (e) { if (isStopError(e)) fatalError = e; }
        }
      }
    })();

    entry.promise = p;
    backgroundTasks.add(p);
    p.finally(() => backgroundTasks.delete(p));
    return entry;
  }

  async function readHumanIdleMs() {
    if (cfg.getHumanIdleMs) {
      const val = await cfg.getHumanIdleMs();
      return Number.isFinite(Number(val)) ? Number(val) : 999999;
    }
    if (typeof sdk?.lastInputAgeMs === 'function') {
      const res = await sdk.lastInputAgeMs();
      const n = typeof res === 'number' ? res : Number(res?.humanIdleMs ?? res?.lastInputAgeMs ?? 999999);
      return Number.isFinite(n) ? n : 999999;
    }
    return 999999;
  }

  if (cfg.onStart) {
    await cfg.onStart(ctrl);
  }

  let prevTickAt = Date.now();
  try {
    for (;;) {
      sdk?.checkStop?.();
      if (fatalError) throw fatalError;
      if (stopRequested) break;

      const tickStart = Date.now();
      if (cfg.maxDurationSec > 0 && ((tickStart - startedAt) / 1000) >= cfg.maxDurationSec) {
        stopReason = 'max_duration';
        break;
      }
      if (cfg.maxTicks > 0 && ticks >= cfg.maxTicks) {
        stopReason = 'max_ticks';
        break;
      }

      if (onHeartbeat && (tickStart - lastHeartbeatAt >= heartbeatIntervalMs)) {
        lastHeartbeatAt = tickStart;
        try {
          onHeartbeat({
            name: cfg.name,
            ticks,
            activeLeaseOwner: activeLease ? activeLease.trigger.id : null,
            elapsedSec: (tickStart - startedAt) / 1000,
          });
        } catch (e) {
          if (isStopError(e)) throw e;
        }
      }

      ticks += 1;
      const dtSec = Math.max(0.001, (tickStart - prevTickAt) / 1000);
      prevTickAt = tickStart;

      // 1) Determine due enabled triggers for this tick
      const dueTriggers = [];
      const batchedChecks = [];
      let needsCapture = false;
      for (const t of cfg.triggers) {
        const st = stateById.get(t.id);
        if (!isTriggerEnabled(t)) {
          st.streak = 0;
          continue;
        }
        if (st.running) continue;
        if (t.intervalMs > 0 && st.lastCheckedAt > 0 && (tickStart - st.lastCheckedAt) < t.intervalMs) continue;
        if (t.cooldownMs > 0 && st.lastFinishedAt > 0 && (tickStart - st.lastFinishedAt) < t.cooldownMs) continue;
        dueTriggers.push(t);
        if (t.needsCapture) needsCapture = true;
        for (const sensor of t.sensors) {
          batchedChecks.push({ ...sensor, id: `${t.id}::${sensor.id}` });
        }
      }

      // 2) Single shared perception pass (1 scan and/or 1 capture shared by all due triggers)
      let sharedScan = {}, scanSource = {};
      let sharedCapture = null;
      if (batchedChecks.length > 0 && typeof sdk?.scan === 'function') {
        const scanOut = await sdk.scan(batchedChecks, {
          mode: cfg.captureMode,
          ephemeral: cfg.ephemeral,
          ...(cfg.region ? { region: cfg.region } : {}),
        });
        sharedScan = scanOut?.results || {};
        scanSource = captureSource(scanOut);
      }
      if (needsCapture && typeof sdk?.capture === 'function') {
        sharedCapture = await sdk.capture(true);
      }

      // 3) Per-tick memoized scene bag + human idle sample
      const memoCache = new Map();
      const memo = async (key, fn) => {
        if (memoCache.has(key)) return memoCache.get(key);
        const val = await fn();
        memoCache.set(key, val);
        return val;
      };
      const needsHumanCheck = cfg.humanYieldMs > 0 && dueTriggers.some((t) => t.exclusive && t.yieldToHuman);
      const humanIdleMs = needsHumanCheck ? await readHumanIdleMs() : 999999;

      const baseFrame = {
        tick: ticks,
        nowMs: tickStart,
        dtSec,
        captureId: sharedCapture?.captureId || 0,
        width: sharedCapture?.width || 0,
        height: sharedCapture?.height || 0,
        sharedScan,
        scanSource,
        captureSource: captureSource(sharedCapture),
        humanIdleMs,
        activeLeaseOwner: activeLease ? activeLease.trigger.id : null,
        memo,
      };

      if (cfg.onTick) {
        await cfg.onTick(baseFrame, ctrl);
      }

      // 4) Evaluate due triggers in priority order
      for (const t of dueTriggers) {
        sdk?.checkStop?.();
        if (fatalError || stopRequested) break;
        const st = stateById.get(t.id);
        st.lastCheckedAt = tickStart;
        const usesPixels = t.sensors.some(needsPixels);
        const sample = usesPixels ? scanSource : t.needsCapture ? baseFrame.captureSource : null;
        if (sample) {
          if (st.sample && !sameCaptureSource(st.sample, sample)) st.streak = 0;
          if (sample.source_frame?.reused || (st.sample && sameCaptureSource(st.sample, sample) && !nextObservation(st.sample, sample))) continue;
          st.sample = sample;
        }

        const ownScan = {};
        for (const sensor of t.sensors) {
          ownScan[sensor.id] = sharedScan[`${t.id}::${sensor.id}`] || { found: false, matched: false };
        }
        const trigFrame = { ...baseFrame, scan: ownScan };

        let match = false;
        if (t.shouldTrigger) {
          try {
            match = await t.shouldTrigger(trigFrame, ctrl);
          } catch (e) {
            if (isStopError(e)) throw e;
            st.failures += 1;
            st.lastError = String(e?.message || e);
            sdk?.log?.(`[Sentinel:${t.id}] 判定异常：${st.lastError}`, 'warn');
            if (!cfg.continueOnError) throw e;
            match = false;
          }
        } else {
          // Default declarative sensor matching: all declared sensors matched
          const vals = Object.values(ownScan);
          match = vals.length > 0 && vals.every((r) => Boolean(r?.matched ?? r?.found)) ? ownScan : false;
        }

        if (!match) {
          st.streak = 0;
          continue;
        }

        st.streak += 1;
        if (st.streak < t.sustainHits) continue;

        // Non-exclusive triggers execute immediately without acquiring input lease
        if (!t.exclusive) {
          launchTrigger(t, match, trigFrame);
          continue;
        }

        // Human-activity yield guard
        if (t.yieldToHuman && cfg.humanYieldMs > 0 && humanIdleMs < cfg.humanYieldMs) {
          st.yielded += 1;
          st.streak = 0;
          continue;
        }

        // Priority Input Lease Arbitration
        if (activeLease) {
          if (t.priority > activeLease.trigger.priority && activeLease.trigger.preemptible) {
            await preemptActiveLease(`preempted_by:${t.id}`);
          } else {
            st.suppressed += 1;
            continue;
          }
        }

        launchTrigger(t, match, trigFrame);
      }

      // 5) Rate-limit loop cleanly with interruptible sdkSleep
      const spent = Date.now() - tickStart;
      const waitMs = Math.max(1, tickPeriodMs - spent);
      await sdkSleep(sdk, waitMs / 1000);
    }
  } finally {
    if (activeLease) {
      await preemptActiveLease('sentinel_shutdown').catch((e) => { if (isStopError(e)) fatalError ||= e; });
    }
    if (backgroundTasks.size > 0) {
      await Promise.allSettled([...backgroundTasks]);
    }
    try { await sdk?.releaseAllKeys?.(); } catch { /* ignore */ }
    if (hasSharedVars) {
      try { sdk.setVar('sentinel._triggers', []); } catch { /* ignore */ }
    }
  }

  if (fatalError) throw fatalError;
  return {
    ok: true,
    name: cfg.name,
    reason: stopReason,
    ticks,
    elapsedMs: Date.now() - startedAt,
    triggers: snapshotTelemetry(),
  };
}

module.exports = { runSentinelGroup, validateConfig };
