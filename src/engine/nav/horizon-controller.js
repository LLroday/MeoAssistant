'use strict';

/**
 * Game-agnostic Closed-Loop Bounded Symmetric Visual Horizon Pitch Controller.
 *
 * Responsibility (Single Responsibility):
 *  - Tracks visual horizon pitch hints from a forward perception probe (`horizonPitchHint`, `pitchError`).
 *  - Applies strictly SYMMETRIC, bounded proportional vertical pitch corrections via `actuator.adjustPitch()`.
 *  - Enforces:
 *      1) Symmetric cumulative pixel budgets (`maxNetUpPx = 120`, `maxNetDownPx = 120`) so neither upward nor
 *         downward ratchet drift can ever occur.
 *      2) Time-based confirmation (`minConfirmMs`) so behavior stays invariant when probe Hz changes.
 *      3) Post-vertical-move grace window (`postVerticalGraceMs`) so climbing over obstacles or descending cliffs
 *         never tricks the controller into pitching the camera down/up from transient sky/ground views.
 *  - Zero dependency on minimap, route geometry, or game-specific keys.
 */
function createHorizonController(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const enabled = Boolean(o.enabled);
  // mode: 'visual_closed_loop' | 'hard_stop_reset' | 'hybrid'
  const mode = String(o.mode || 'visual_closed_loop').trim().toLowerCase();
  const stepDy = Math.max(15, Math.min(120, Math.round(Number(o.stepDy ?? 42))));
  const cooldownMs = Math.max(300, Number(o.cooldownMs ?? 1000));
  const upTriggerTicks = Math.max(1, Math.round(Number(o.upTriggerTicks ?? 3)));
  const downTriggerTicks = Math.max(1, Math.round(Number(o.downTriggerTicks ?? 3)));
  const minConfirmMs = Math.max(0, Number(o.minConfirmMs ?? 800));
  const postVerticalGraceMs = Math.max(0, Number(o.postVerticalGraceMs ?? 3000));
  const maxNetUpPx = Math.max(40, Math.round(Number(o.maxNetUpPx ?? 120)));
  const maxNetDownPx = Math.max(40, Math.round(Number(o.maxNetDownPx ?? 120)));

  // Deterministic hard-stop pitch reset parameters (push to physical stop -> pull back exact offset)
  const levelOffsetPx = Math.max(0, Math.round(Number(o.levelOffsetPx ?? 0)));
  const hardStopMaxDownPx = Math.max(400, Math.round(Number(o.hardStopMaxDownPx ?? 3120)));
  const hardStopMinDownPx = Math.max(0, Math.round(Number(o.hardStopMinDownPx ?? 1800)));
  const hardStopStepPx = Math.max(8, Math.min(200, Math.round(Number(o.hardStopStepPx ?? 24))));
  const hardStopIntervalMs = Math.max(0, Number(o.hardStopIntervalMs ?? 10));
  const hardStopCheckEvery = Math.max(1, Math.round(Number(o.hardStopCheckEvery ?? 10)));
  const hardStopStillThreshold = Math.max(0.1, Number(o.hardStopStillThreshold ?? 1.5));

  // Speed-degradation Pitch Drift Watchdog parameters
  const speedDriftEnabled = Boolean(o.speedDriftWatchdog ?? (mode === 'hard_stop_reset' || mode === 'hybrid'));
  const speedDriftRatio = Math.max(0.5, Math.min(0.99, Number(o.speedDriftRatio ?? 0.94)));
  const speedDriftDurationMs = Math.max(1000, Number(o.speedDriftSec ?? 4.0) * 1000);
  const speedDriftCooldownMs = Math.max(5000, Number(o.speedDriftCooldownMs ?? 30000));

  let pitchDownTicks = 0;
  let pitchUpTicks = 0;
  let pitchDownSince = 0;
  let pitchUpSince = 0;
  let netHorizonDy = 0; // negative = cumulative upward mouse pulls, positive = downward pulls
  let lastAdjAt = 0;
  let graceUntilMs = 0;
  let corrections = 0;
  let leveled = false;
  let hardStopResets = 0;

  // Pitch Drift Watchdog state
  let driftSinceMs = 0;
  let driftRefSpeed = 0;
  let driftPending = false;
  let lastDriftResetAt = -Infinity;

  return {
    get enabled() { return enabled; },
    get mode() { return mode; },
    get leveled() { return leveled; },
    get corrections() { return corrections; },
    get hardStopResets() { return hardStopResets; },
    get netHorizonDy() { return netHorizonDy; },
    get pitchDownTicks() { return pitchDownTicks; },
    get pitchUpTicks() { return pitchUpTicks; },

    /**
     * Notify controller that a vertical maneuver (evasion climb, cliff descent, bounce) occurred.
     * Clears transient pitch counters and enforces a grace window so post-climb sky does NOT pitch camera down!
     */
    notifyVerticalMove(now = Date.now(), extraGraceMs = null) {
      pitchDownTicks = 0;
      pitchUpTicks = 0;
      pitchDownSince = 0;
      pitchUpSince = 0;
      const g = extraGraceMs !== null && extraGraceMs !== undefined ? Math.max(0, Number(extraGraceMs)) : postVerticalGraceMs;
      graceUntilMs = Math.max(graceUntilMs, now + g);
    },

    /**
     * Feed a perception probe result into the pitch filter.
     * Returns { pitchHint } so callers (e.g. AltitudeController) can account for upward pitch climb.
     */
    observeProbe(probe, now = Date.now()) {
      const hpHint = Number(probe?.horizonPitchHint || 0);
      if (now < graceUntilMs) {
        pitchDownTicks = 0;
        pitchUpTicks = 0;
        pitchDownSince = 0;
        pitchUpSince = 0;
        return { pitchHint: hpHint };
      }
      if (hpHint > 0) {
        if (pitchDownTicks === 0) pitchDownSince = now;
        pitchDownTicks += 1;
        pitchUpTicks = 0;
        pitchUpSince = 0;
      } else if (hpHint < 0) {
        if (pitchUpTicks === 0) pitchUpSince = now;
        pitchUpTicks += 1;
        pitchDownTicks = 0;
        pitchDownSince = 0;
      } else {
        pitchDownTicks = 0;
        pitchUpTicks = 0;
        pitchDownSince = 0;
        pitchUpSince = 0;
        // Gently decay netHorizonDy toward 0 whenever horizon is confirmed level
        if (Math.abs(netHorizonDy) > 10) netHorizonDy = Math.round(netHorizonDy * 0.88);
        else netHorizonDy = 0;
      }
      return { pitchHint: hpHint };
    },

    /**
     * Execute a bounded symmetric proportional pitch adjustment if trigger ticks, confirmation time, & cooldown are met.
     * Returns { adjusted: boolean, recentered: boolean, actualDy: number }.
     */
    async maybeLevel({ now, inVerticalMove, lastProbe, actuator, onRecenter }) {
      if (!enabled || mode === 'hard_stop_reset' || inVerticalMove || now < graceUntilMs || (now - lastAdjAt) < cooldownMs) {
        return { adjusted: false, recentered: false, actualDy: 0 };
      }
      const pErrMag = Math.max(0.3, Math.min(1.0, Math.abs(Number(lastProbe?.pitchError || 0.75))));
      const propStep = Math.max(18, Math.min(stepDy, Math.round(pErrMag * stepDy)));

      const upConfirmed = pitchDownTicks >= upTriggerTicks && (minConfirmMs <= 0 || (now - pitchDownSince) >= minConfirmMs);
      const downConfirmed = pitchUpTicks >= downTriggerTicks && (minConfirmMs <= 0 || (now - pitchUpSince) >= minConfirmMs);

      if (upConfirmed) {
        const remainingUp = maxNetUpPx + netHorizonDy;
        if (remainingUp >= 10) {
          const actualDy = -Math.min(propStep, Math.round(remainingUp));
          await actuator.adjustPitch(actualDy, { durationSec: 0.06, steps: 4, hint: 1, error: lastProbe?.pitchError });
          netHorizonDy += actualDy;
          corrections += 1;
          lastAdjAt = now;
          pitchDownTicks = 0;
          pitchDownSince = 0;
          return { adjusted: true, recentered: false, actualDy };
        }
        if (typeof onRecenter === 'function') {
          const ok = await onRecenter();
          if (ok) return { adjusted: true, recentered: true, actualDy: 0 };
        }
      } else if (downConfirmed) {
        const remainingDown = maxNetDownPx - netHorizonDy;
        if (remainingDown >= 10) {
          const actualDy = Math.min(propStep, Math.round(remainingDown));
          await actuator.adjustPitch(actualDy, { durationSec: 0.06, steps: 4, hint: -1, error: lastProbe?.pitchError });
          netHorizonDy += actualDy;
          corrections += 1;
          lastAdjAt = now;
          pitchUpTicks = 0;
          pitchUpSince = 0;
          return { adjusted: true, recentered: false, actualDy };
        }
        if (typeof onRecenter === 'function') {
          const ok = await onRecenter();
          if (ok) return { adjusted: true, recentered: true, actualDy: 0 };
        }
      }
      return { adjusted: false, recentered: false, actualDy: 0 };
    },

    /**
     * Deterministic zero-drift camera pitch leveling:
     *  1) Halts forward motion via optional `stopHover()`.
     *  2) Pushes pitch downward in controlled pulses until peripheral side-band frame diff confirms
     *     the camera hit its physical bottom stop (after at least `hardStopMinDownPx` to prevent false stops).
     *  3) Pulls back upward by the exact calibrated `levelOffsetPx` in the same step size.
     */
    async hardStopReset({ actuator, stopHover, sampleSidesDiff, sleep, now = Date.now(), offsetPx = null }) {
      const targetUp = Math.max(0, Math.round(Number(offsetPx ?? levelOffsetPx)));
      if (!actuator || targetUp <= 0) {
        return { ok: false, reason: 'missing_actuator_or_offset', downPx: 0, pulledUpPx: 0, limitDetected: false };
      }
      leveled = false;
      if (typeof stopHover === 'function') await stopHover();
      const waitFn = typeof sleep === 'function'
        ? sleep
        : (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

      let pushed = 0;
      let quietStreak = 0;
      let limitDetected = false;
      let pulseIdx = 0;
      if (typeof sampleSidesDiff === 'function') {
        await sampleSidesDiff(true); // prime baseline frame
      }
      while (pushed < hardStopMaxDownPx) {
        const dy = Math.min(hardStopStepPx, hardStopMaxDownPx - pushed);
        await actuator.adjustPitch(dy, { durationSec: 0, steps: 1, hint: -1, mode: 'hard_stop_down' });
        pushed += dy;
        pulseIdx += 1;
        if (hardStopIntervalMs > 0) await waitFn(hardStopIntervalMs);
        if (typeof sampleSidesDiff === 'function' && (pulseIdx % hardStopCheckEvery === 0 || pushed >= hardStopMaxDownPx)) {
          const diff = Number(await sampleSidesDiff(false));
          if (Number.isFinite(diff) && diff < hardStopStillThreshold) quietStreak += 1;
          else quietStreak = 0;
          if (quietStreak >= 2 && pushed >= hardStopMinDownPx) {
            limitDetected = true;
            break;
          }
        }
      }

      let pulled = 0;
      while (pulled < targetUp) {
        const dy = Math.min(hardStopStepPx, targetUp - pulled);
        await actuator.adjustPitch(-dy, { durationSec: 0, steps: 1, hint: 1, mode: 'hard_stop_up' });
        pulled += dy;
        if (hardStopIntervalMs > 0) await waitFn(hardStopIntervalMs);
      }

      netHorizonDy = 0;
      pitchDownTicks = 0;
      pitchUpTicks = 0;
      pitchDownSince = 0;
      pitchUpSince = 0;
      leveled = true;
      hardStopResets += 1;
      corrections += 1;
      lastAdjAt = now;
      lastDriftResetAt = now;
      driftSinceMs = 0;
      driftRefSpeed = 0;
      driftPending = false;
      graceUntilMs = Math.max(graceUntilMs, now + postVerticalGraceMs);
      return { ok: true, downPx: pushed, pulledUpPx: pulled, limitDetected };
    },

    /**
     * Speed-degradation Pitch Drift Watchdog:
     * When straight-line cruise speed drops below `speedDriftRatio` (default 94%) of the rolling baseline
     * for `speedDriftDurationMs` (default 4s) under clean unblocked conditions, queues a deterministic re-level.
     * Returns null | 'pending' | 'relevel'.
     */
    observeCruiseSpeed({ now = Date.now(), groundSpeed, nominalSpeed, safe = true }) {
      if (!speedDriftEnabled || !Number.isFinite(groundSpeed) || !Number.isFinite(nominalSpeed) || nominalSpeed <= 0) {
        driftPending = false;
        driftSinceMs = 0;
        driftRefSpeed = 0;
        return null;
      }
      if (safe && (now - lastDriftResetAt) >= speedDriftCooldownMs) {
        if (driftPending) {
          driftPending = false;
          driftSinceMs = 0;
          driftRefSpeed = 0;
          lastDriftResetAt = now;
          return 'relevel';
        }
        const ref = driftSinceMs > 0 ? driftRefSpeed : nominalSpeed;
        if (groundSpeed < speedDriftRatio * ref) {
          if (driftSinceMs === 0) {
            driftSinceMs = now;
            driftRefSpeed = nominalSpeed;
          } else if ((now - driftSinceMs) >= speedDriftDurationMs) {
            driftPending = true;
            return 'pending';
          }
          return null;
        }
      }
      driftPending = false;
      driftSinceMs = 0;
      driftRefSpeed = 0;
      return null;
    },

    onCameraRecentered(now = Date.now()) {
      netHorizonDy = 0;
      pitchDownTicks = 0;
      pitchUpTicks = 0;
      pitchDownSince = 0;
      pitchUpSince = 0;
      leveled = true;
      corrections += 1;
      lastAdjAt = now;
    },

    resetTicks() {
      pitchDownTicks = 0;
      pitchUpTicks = 0;
      pitchDownSince = 0;
      pitchUpSince = 0;
      driftPending = false;
      driftSinceMs = 0;
      driftRefSpeed = 0;
    },
  };
}

module.exports = { createHorizonController };
