'use strict';

/**
 * GAP-77 Unified 10Hz Road & Waypoint Path-Steering Kernel (Policy Layer).
 *
 * Consolidates the battle-tested `RouteFollower` closed-loop PD + stop-before-turn alignment
 * (`turnOnlyAngleDeg` with hysteresis) + corner slowdown + online `pxPerDeg` yaw-sensitivity
 * self-calibration into a clean, domain-agnostic controller shared across static-route and
 * live GPS road-following navigators.
 */

function angleDiffDeg(currentDeg, targetDeg) {
  let d = (((Number(targetDeg) || 0) - (Number(currentDeg) || 0)) % 360 + 540) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

function createPathSteerer(opts = {}) {
  const kp = Number(opts.kp ?? 0.62);
  const kd = Number(opts.kd ?? 0.12);
  const maxTurnStepPx = Math.max(20, Number(opts.maxTurnStepPx ?? 165));
  const maxAlignStepPx = Math.max(maxTurnStepPx, Number(opts.maxAlignStepPx ?? 210));
  const turnOnlyAngleDeg = Math.max(12, Math.min(120, Number(opts.turnOnlyAngleDeg ?? 35)));
  const alignResumeDeg = Math.max(5, Math.min(turnOnlyAngleDeg - 4, Number(opts.alignResumeDeg ?? Math.min(20, turnOnlyAngleDeg * 0.6))));
  const deadzoneDeg = Math.max(1, Number(opts.deadzoneDeg ?? 4));
  const sprintMaxDeg = Math.max(4, Number(opts.sprintMaxDeg ?? 14));
  const cornerSlowdownDeg = Math.max(12, Number(opts.cornerSlowdownDeg ?? 26));
  const maxSprintCtePx = Math.max(2, Number(opts.maxSprintCtePx ?? 8));
  const onlineCalibrate = opts.onlineCalibrate !== false;

  const basePxPerDeg = Math.max(0.8, Number(opts.pxPerDeg ?? 3.6));
  const minPxPerDeg = Math.max(0.8, Number(opts.minPxPerDeg ?? (basePxPerDeg * 0.52)));
  let effPxPerDeg = basePxPerDeg;
  let aligning = false;
  let prevDelta = 0;
  let hasPrevDelta = false;
  let pendingCal = null; // { startHeading, dx, ts }

  const observeHeading = (headingDeg, now = Date.now()) => {
    if (!onlineCalibrate || !Number.isFinite(Number(headingDeg))) return;
    const h = Number(headingDeg);
    if (pendingCal && (now - pendingCal.ts) <= 2200 && Math.abs(pendingCal.dx) >= 35) {
      const actualDelta = angleDiffDeg(pendingCal.startHeading, h);
      if (Math.abs(actualDelta) >= 10 && Math.abs(actualDelta) <= 172 && Math.sign(actualDelta) === Math.sign(pendingCal.dx)) {
        const measured = Math.max(minPxPerDeg, Math.min(20, Math.abs(pendingCal.dx) / Math.abs(actualDelta)));
        effPxPerDeg = Math.round((effPxPerDeg * 0.55 + measured * 0.45) * 100) / 100;
      }
      pendingCal = null;
    }
  };

  const recordTurn = (dx, startHeading, now = Date.now()) => {
    if (!onlineCalibrate || !Number.isFinite(Number(startHeading)) || Math.abs(Number(dx)) < 35) return;
    pendingCal = { startHeading: Number(startHeading), dx: Number(dx), ts: now };
  };

  const reset = () => {
    aligning = false;
    prevDelta = 0;
    hasPrevDelta = false;
    pendingCal = null;
  };

  /**
   * Computes one closed-loop control step given either `(headingDeg, desiredBearingDeg)`
   * or a pre-computed signed `deltaDeg`.
   */
  const step = ({
    headingDeg = null,
    desiredBearingDeg = null,
    deltaDeg = null,
    curvatureDeg = 0,
    ctePx = 0,
    occluded = false,
    now = Date.now(),
  } = {}) => {
    if (headingDeg !== null && Number.isFinite(Number(headingDeg))) {
      observeHeading(Number(headingDeg), now);
    }

    let err = Number.isFinite(Number(deltaDeg))
      ? Number(deltaDeg)
      : ((headingDeg !== null && desiredBearingDeg !== null && Number.isFinite(Number(headingDeg)) && Number.isFinite(Number(desiredBearingDeg)))
        ? angleDiffDeg(Number(headingDeg), Number(desiredBearingDeg))
        : 0);

    const absErr = Math.abs(err);
    if (aligning) {
      if (absErr <= alignResumeDeg) aligning = false;
    } else if (absErr > turnOnlyAngleDeg) {
      aligning = true;
    }

    const deriv = hasPrevDelta ? (err - prevDelta) : 0;
    // Anti-oscillation overshoot damping: if aligning reverses sign across large errors, cut gain immediately!
    if (onlineCalibrate && aligning && hasPrevDelta && Math.abs(err) >= 25 && Math.abs(prevDelta) >= 25 && Math.sign(err) !== Math.sign(prevDelta)) {
      effPxPerDeg = Math.round(Math.max(minPxPerDeg, effPxPerDeg * 0.72) * 100) / 100;
    }
    prevDelta = err;
    hasPrevDelta = true;

    let mouseDx = 0;
    if (aligning) {
      // Damped stop-before-turn alignment step (overshoot-proof even before effPxPerDeg converges!)
      const dampedDeg = Math.sign(err) * Math.min(90, absErr * 0.55);
      mouseDx = Math.max(-maxAlignStepPx, Math.min(maxAlignStepPx, Math.round(dampedDeg * effPxPerDeg)));
    } else if (absErr > deadzoneDeg) {
      const rawTurn = (err * kp + deriv * kd) * effPxPerDeg;
      mouseDx = Math.max(-maxTurnStepPx, Math.min(maxTurnStepPx, Math.round(rawTurn)));
    }

    const wantMove = !aligning;
    const wantSprint = wantMove
      && !occluded
      && absErr <= sprintMaxDeg
      && Math.abs(Number(curvatureDeg || 0)) < cornerSlowdownDeg
      && Math.abs(Number(ctePx || 0)) <= maxSprintCtePx;

    return {
      deltaDeg: Math.round(err * 10) / 10,
      mouseDx,
      wantMove,
      wantSprint,
      alignOnly: aligning,
      effPxPerDeg,
    };
  };

  return {
    step,
    observeHeading,
    recordTurn,
    reset,
    getEffPxPerDeg: () => effPxPerDeg,
    // GAP-79: external authoritative sensitivity (e.g. camera-led HeadingEstimator online calibration)
    setPxPerDeg: (v) => {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) effPxPerDeg = Math.round(n * 100) / 100;
    },
    isAligning: () => aligning,
  };
}

module.exports = {
  createPathSteerer,
  angleDiffDeg,
};
