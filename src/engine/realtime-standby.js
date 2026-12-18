'use strict';

/**
 * GAP-106: Generic Low-Overhead Standby Watcher & On-Demand Takeover (meo.rt.runOnDemand).
 *
 * Designed for asynchronous / background-mounted automation where an application
 * alternates between idle/manual periods and brief active engagement windows:
 *   - Standby phase: read-only low-frequency polling with adaptive backoff when
 *     unfocused/inactive (zero input, zero focus stealing, zero audio capture).
 *   - Debounced engagement: requires `sustainHits` consecutive positive polls
 *     before invoking `onEngage` to prevent spurious takeover.
 *   - Guaranteed teardown: `onDisengage` always runs in `finally` (even on error
 *     or StopRun) to release inputs, audio streams, and overlays, followed by a
 *     configurable `cooldownMs` before re-entering standby.
 *
 * Strictly generic — zero game-specific names, keys, or assumptions.
 */

const { isStopError, sdkSleep } = require('./primitives');

const ALLOWED_KEYS = new Set([
  'name', 'shouldEngage', 'onEngage', 'onDisengage', 'onStateChange',
  'idlePollMs', 'backoffPollMs', 'sustainHits', 'cooldownMs',
  'maxSessions', 'maxDurationSec', 'continueOnError', 'dryRun',
]);

function checkNonNegativeNumber(val, name) {
  if (!Number.isFinite(val) || val < 0) {
    throw new Error(`meo.rt.runOnDemand: ${name} 必须为非负有限数字`);
  }
}

function validateOptions(opts) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('meo.rt.runOnDemand: 配置必须是对象');
  }
  for (const key of Object.keys(opts)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`meo.rt.runOnDemand: 未知配置项「${key}」，可用项：${[...ALLOWED_KEYS].join(', ')}`);
    }
  }
  if (typeof opts.shouldEngage !== 'function') {
    throw new Error('meo.rt.runOnDemand: 缺少必填函数 shouldEngage(ctx)');
  }
  if (typeof opts.onEngage !== 'function') {
    throw new Error('meo.rt.runOnDemand: 缺少必填函数 onEngage(ctx)');
  }
  if (opts.onDisengage !== undefined && typeof opts.onDisengage !== 'function') {
    throw new Error('meo.rt.runOnDemand: onDisengage 必须是函数');
  }
  if (opts.onStateChange !== undefined && typeof opts.onStateChange !== 'function') {
    throw new Error('meo.rt.runOnDemand: onStateChange 必须是函数');
  }

  const idlePollMs = opts.idlePollMs === undefined ? 800 : Number(opts.idlePollMs);
  if (!Number.isFinite(idlePollMs) || idlePollMs < 50 || idlePollMs > 60000) {
    throw new Error('meo.rt.runOnDemand: idlePollMs 必须在 50~60000 毫秒之间');
  }
  const backoffPollMs = opts.backoffPollMs === undefined ? Math.max(idlePollMs, 2500) : Number(opts.backoffPollMs);
  if (!Number.isFinite(backoffPollMs) || backoffPollMs < idlePollMs || backoffPollMs > 120000) {
    throw new Error('meo.rt.runOnDemand: backoffPollMs 必须 >= idlePollMs 且不超过 120000 毫秒');
  }
  const sustainHits = opts.sustainHits === undefined ? 2 : Number(opts.sustainHits);
  if (!Number.isSafeInteger(sustainHits) || sustainHits < 1 || sustainHits > 20) {
    throw new Error('meo.rt.runOnDemand: sustainHits 必须是 1~20 的整数');
  }
  const cooldownMs = opts.cooldownMs === undefined ? 2500 : Number(opts.cooldownMs);
  checkNonNegativeNumber(cooldownMs, 'cooldownMs');

  const maxSessions = opts.maxSessions === undefined ? 0 : Number(opts.maxSessions);
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 0) {
    throw new Error('meo.rt.runOnDemand: maxSessions 必须是非负整数（0 表示不限次数）');
  }
  const maxDurationSec = opts.maxDurationSec === undefined ? 0 : Number(opts.maxDurationSec);
  checkNonNegativeNumber(maxDurationSec, 'maxDurationSec');

  return {
    name: String(opts.name || 'on_demand_watcher'),
    shouldEngage: opts.shouldEngage,
    onEngage: opts.onEngage,
    onDisengage: opts.onDisengage || null,
    onStateChange: opts.onStateChange || null,
    idlePollMs,
    backoffPollMs,
    sustainHits,
    cooldownMs,
    maxSessions,
    maxDurationSec,
    continueOnError: opts.continueOnError !== false,
    dryRun: Boolean(opts.dryRun),
  };
}

function normalizeProbeResult(raw) {
  if (raw && typeof raw === 'object') {
    return {
      engage: Boolean(raw.engage ?? raw.active ?? raw.matched),
      backedOff: Boolean(raw.backedOff ?? raw.backoff ?? raw.inactive),
      detail: raw.detail !== undefined ? raw.detail : raw,
    };
  }
  return { engage: Boolean(raw), backedOff: false, detail: raw };
}

async function runOnDemand(sdk, rawOpts = {}, hooks = {}) {
  const cfg = validateOptions(rawOpts);
  const onHeartbeat = typeof hooks?.onHeartbeat === 'function' ? hooks.onHeartbeat : null;
  const heartbeatIntervalMs = Math.max(1000, Number(hooks?.heartbeatIntervalMs ?? 5000));

  if (cfg.dryRun) {
    return {
      ok: true,
      dryRun: true,
      name: cfg.name,
      reason: 'dry_run',
      sessions: 0,
      succeededSessions: 0,
      failedSessions: 0,
      standbyPolls: 0,
      falseAlarms: 0,
      totalStandbyMs: 0,
      totalActiveMs: 0,
      elapsedMs: 0,
      plan: {
        idlePollMs: cfg.idlePollMs,
        backoffPollMs: cfg.backoffPollMs,
        sustainHits: cfg.sustainHits,
        cooldownMs: cfg.cooldownMs,
        maxSessions: cfg.maxSessions,
        maxDurationSec: cfg.maxDurationSec,
      },
    };
  }

  const startedAt = Date.now();
  let lastHeartbeatAt = 0;
  let sessions = 0;
  let succeededSessions = 0;
  let failedSessions = 0;
  let standbyPolls = 0;
  let falseAlarms = 0;
  let totalStandbyMs = 0;
  let totalActiveMs = 0;
  let streak = 0;
  let phase = 'standby';
  let stopReason = 'completed';
  let lastSession = null;
  let standbyWindowStart = startedAt;

  const emitPhase = (nextPhase, extra = {}) => {
    if (phase === nextPhase && !extra.force) return;
    phase = nextPhase;
    if (!cfg.onStateChange) return;
    try {
      cfg.onStateChange({
        phase: nextPhase,
        name: cfg.name,
        sessions,
        standbyPolls,
        nowMs: Date.now(),
        ...extra,
      });
    } catch (err) {
      if (isStopError(err)) throw err;
    }
  };

  emitPhase('standby', { force: true });

  for (;;) {
    sdk?.checkStop?.();
    const now = Date.now();
    if (onHeartbeat && (now - lastHeartbeatAt >= heartbeatIntervalMs)) {
      lastHeartbeatAt = now;
      try { onHeartbeat({ phase, sessions, standbyPolls, elapsedSec: (now - startedAt) / 1000 }); } catch (err) {
        if (isStopError(err)) throw err;
      }
    }
    if (cfg.maxDurationSec > 0 && ((now - startedAt) / 1000) >= cfg.maxDurationSec) {
      stopReason = 'max_duration';
      break;
    }
    if (cfg.maxSessions > 0 && sessions >= cfg.maxSessions) {
      stopReason = 'max_sessions';
      break;
    }

    standbyPolls += 1;
    let probe;
    try {
      const raw = await cfg.shouldEngage({
        poll: standbyPolls,
        sessions,
        streak,
        elapsedSec: (now - startedAt) / 1000,
        nowMs: now,
      });
      probe = normalizeProbeResult(raw);
    } catch (err) {
      if (isStopError(err)) throw err;
      if (!cfg.continueOnError) throw err;
      sdk?.log?.(`⚠️ [${cfg.name}] 待机探针异常，退避重试：${err?.message || err}`, 'warn');
      probe = { engage: false, backedOff: true, detail: null };
    }

    if (probe.engage) {
      streak += 1;
      if (streak < cfg.sustainHits) {
        await sdkSleep(sdk, Math.min(cfg.idlePollMs, 250) / 1000);
        continue;
      }
      // Confirmed sustained engagement!
      streak = 0;
      const engageAt = Date.now();
      totalStandbyMs += Math.max(0, engageAt - standbyWindowStart);
      sessions += 1;
      emitPhase('active', { session: sessions, detail: probe.detail });

      let sessionResult = null;
      let sessionError = null;
      try {
        sessionResult = await cfg.onEngage({
          session: sessions,
          detail: probe.detail,
          startedAt: engageAt,
          elapsedSec: (engageAt - startedAt) / 1000,
        });
        succeededSessions += 1;
      } catch (err) {
        sessionError = err;
        if (!isStopError(err)) failedSessions += 1;
      } finally {
        const disengageAt = Date.now();
        totalActiveMs += Math.max(0, disengageAt - engageAt);
        lastSession = {
          session: sessions,
          ok: !sessionError,
          durationMs: Math.max(0, disengageAt - engageAt),
          result: sessionResult,
          error: sessionError ? (sessionError.message || String(sessionError)) : null,
        };
        if (cfg.onDisengage) {
          try {
            await cfg.onDisengage({
              session: sessions,
              detail: probe.detail,
              durationMs: lastSession.durationMs,
            }, sessionResult, sessionError);
          } catch (disErr) {
            if (isStopError(disErr)) throw disErr;
            sdk?.log?.(`⚠️ [${cfg.name}] 退出接管清理异常：${disErr?.message || disErr}`, 'warn');
          }
        }
      }

      if (sessionError) {
        if (isStopError(sessionError)) throw sessionError;
        if (!cfg.continueOnError) throw sessionError;
        sdk?.log?.(`⚠️ [${cfg.name}] 第 ${sessions} 次接管异常结束，返回静默待机：${sessionError?.message || sessionError}`, 'warn');
      }

      if (cfg.maxSessions > 0 && sessions >= cfg.maxSessions) {
        stopReason = 'max_sessions';
        break;
      }
      if (cfg.cooldownMs > 0) {
        emitPhase('cooldown', { session: sessions, cooldownMs: cfg.cooldownMs });
        await sdkSleep(sdk, cfg.cooldownMs / 1000);
      }
      standbyWindowStart = Date.now();
      emitPhase('standby', { session: sessions });
      continue;
    }

    if (streak > 0) {
      falseAlarms += 1;
      streak = 0;
    }
    const sleepMs = probe.backedOff ? cfg.backoffPollMs : cfg.idlePollMs;
    await sdkSleep(sdk, sleepMs / 1000);
  }

  const endedAt = Date.now();
  if (phase === 'standby') {
    totalStandbyMs += Math.max(0, endedAt - standbyWindowStart);
  }
  emitPhase('stopped', { reason: stopReason });

  return {
    ok: true,
    dryRun: false,
    name: cfg.name,
    reason: stopReason,
    sessions,
    succeededSessions,
    failedSessions,
    standbyPolls,
    falseAlarms,
    totalStandbyMs,
    totalActiveMs,
    elapsedMs: Math.max(0, endedAt - startedAt),
    lastSession,
  };
}

module.exports = {
  runOnDemand,
};
