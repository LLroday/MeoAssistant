'use strict';

/**
 * GAP-79: Camera-Led Heading Estimator (Policy/Estimation layer, domain-agnostic).
 *
 * Many 3rd-person / vehicle control schemes expose TWO different yaws:
 *   - the CONTROLLED yaw (camera / steering input), which responds instantly to mouse `moveRelative`;
 *   - the OBSERVED yaw (character body / vehicle heading shown on a minimap arrow), which only follows
 *     the controlled yaw while the actor is MOVING, with a first-order lag (tau ~ 100-200ms).
 * Closing a steering loop on the lagged observed yaw (or turning the camera while standing still and
 * waiting for an arrow that never moves) causes slow, oscillating alignment and "drive forward at 100deg
 * error" failures. This estimator keeps a dead-reckoned controlled yaw from commanded mouse deltas and
 * corrects it with lag-compensated observations (complementary filter), rejects single-frame ~180deg
 * symmetric-pointer flips, auto-detects whether the observed arrow is camera-driven or body-driven, and
 * self-calibrates the mouse px-per-degree sensitivity online (fail-loud warning when the configured value
 * is far off).
 *
 * Cross-genre: 3rd-person open world (camera-led body), racing/driving (steering-led vehicle heading),
 * twin-stick / top-down (aim-led body), first-person (degenerate: observed == controlled, lag 0).
 */

function angleDiffDeg(currentDeg, targetDeg) {
  let d = (((Number(targetDeg) || 0) - (Number(currentDeg) || 0)) % 360 + 540) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

function norm360(deg) {
  return ((Number(deg) % 360) + 360) % 360;
}

// Pick the 360deg-equivalent of `got` closest to the expected (commanded) rotation (handles >180deg turns).
function unwrapToward(got, expect) {
  let best = got;
  for (const k of [-1, 1]) {
    const c = got + 360 * k;
    if (Math.abs(c - expect) < Math.abs(best - expect)) best = c;
  }
  return best;
}

const HEADING_MODELS = ['auto', 'camera_led', 'body_direct'];

function createHeadingEstimator(opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const model0 = String(o.headingModel ?? o.model ?? 'auto');
  if (!HEADING_MODELS.includes(model0)) {
    throw new Error(`createHeadingEstimator: headingModel 必须是 ${HEADING_MODELS.join(' / ')}，收到 "${model0}"`);
  }
  const configuredPxPerDeg = Math.max(0.3, Number(o.pxPerDeg ?? 6.5));
  const lagTauMs = Math.max(0, Number(o.bodyLagTauMs ?? o.lagTauMs ?? 130));
  const settleMs = Math.max(0, Number(o.settleMs ?? Math.max(250, lagTauMs * 4)));
  const correctionGain = Math.max(0, Math.min(1, Number(o.correctionGain ?? 0.35)));
  const flipRejectDeg = Math.max(60, Math.min(179, Number(o.flipRejectDeg ?? 120)));
  const flipConfirm = Math.max(1, Math.round(Number(o.flipConfirm ?? 3)));
  const calibrate = o.calibrate !== false;
  const minPxPerDeg = Math.max(0.2, Number(o.minPxPerDeg ?? configuredPxPerDeg / 6));
  const maxPxPerDeg = Math.max(minPxPerDeg + 0.1, Number(o.maxPxPerDeg ?? configuredPxPerDeg * 6));
  const mismatchWarnRatio = Math.max(1.1, Number(o.mismatchWarnRatio ?? 1.6));
  const onWarn = typeof o.onWarn === 'function' ? o.onWarn : null;

  let model = model0;
  let pxPerDeg = configuredPxPerDeg;
  let yaw = null;            // controlled (camera) yaw estimate
  let bodyPred = null;       // predicted observed yaw (lag model)
  let lastObs = null;        // last accepted observation
  let flipCand = null;       // { value, count }
  let coneFlipCand = null;   // { value, count } rejects 1-2 frame bright minimap icon spikes on view-cone
  let flipsRejected = 0;
  let moving = false;
  let movingSince = 0;
  let lastTurnAt = 0;
  let lastStepAt = 0;
  let calAnchor = null;      // { obs, px } settled anchor for online calibration
  let calSamples = 0;
  let warnedMismatch = false;
  let stalledMotion = false; // GAP-83: suspend online calibration when forward motion is blocked against a wall!
  let staticProbe = null;    // { startObs, px, at } for auto model detection
  let turnSinceObsDeg = 0;   // commanded yaw since the previous observation (legit large arrow jumps)
  let coneCalAnchor = null;  // { yaw, px } direct controlled-yaw calibration anchor (immune to body lag!)
  let hasControlAnchor = false; // true once yaw has been anchored by movement settlement or direct control-yaw sensor
  const autoVotes = { camera_led: 0, body_direct: 0 };

  const warn = (msg) => { if (onWarn) { try { onWarn(msg); } catch (_) { /* ignore */ } } };

  const advanceLag = (now) => {
    if (bodyPred === null || yaw === null) { lastStepAt = now; return; }
    const dt = Math.max(0, now - (lastStepAt || now));
    lastStepAt = now;
    if (!moving || model === 'body_direct') {
      if (model === 'body_direct') bodyPred = yaw;
      return;
    }
    const a = lagTauMs <= 0 ? 1 : (1 - Math.exp(-dt / lagTauMs));
    bodyPred = norm360(bodyPred + angleDiffDeg(bodyPred, yaw) * a);
  };

  const setMoving = (isMoving, now = Date.now()) => {
    advanceLag(now);
    const m = Boolean(isMoving);
    if (m && !moving) movingSince = now;
    moving = m;
  };

  const recordTurn = (dx, now = Date.now()) => {
    const px = Number(dx);
    if (!Number.isFinite(px) || px === 0) return;
    advanceLag(now);
    if (yaw !== null) yaw = norm360(yaw + px / pxPerDeg);
    turnSinceObsDeg += px / pxPerDeg;
    lastTurnAt = now;
    if (calAnchor) calAnchor.px += px;
    if (coneCalAnchor) coneCalAnchor.px += px;
    if (!moving && model === 'auto' && lastObs !== null && Math.abs(px) / pxPerDeg >= 12) {
      staticProbe = staticProbe
        ? { ...staticProbe, px: staticProbe.px + px, at: now }
        : { startObs: lastObs, px, at: now };
    }
  };

  const setStalled = (isStalled) => {
    stalledMotion = Boolean(isStalled);
    if (stalledMotion) calAnchor = null; // discard corrupted turn-vs-heading accumulator!
  };

  const tryCalibrate = (obs) => {
    if (!calibrate || stalledMotion) { calAnchor = null; return; }
    if (!calAnchor) { calAnchor = { obs, px: 0 }; return; }
    const cmdPx = calAnchor.px;
    const actual = unwrapToward(angleDiffDeg(calAnchor.obs, obs), cmdPx / pxPerDeg);
    calAnchor = { obs, px: 0 };
    if (Math.abs(cmdPx) / pxPerDeg < 15 || Math.abs(actual) < 10 || Math.abs(actual) > 350) return;
    if (Math.sign(actual) !== Math.sign(cmdPx)) return;
    const measured = Math.abs(cmdPx / actual);
    if (measured < minPxPerDeg || measured > maxPxPerDeg) return;
    pxPerDeg = calSamples === 0 ? (pxPerDeg * 0.3 + measured * 0.7) : (pxPerDeg * 0.6 + measured * 0.4);
    pxPerDeg = Math.round(pxPerDeg * 100) / 100;
    calSamples += 1;
    const ratio = Math.max(pxPerDeg, configuredPxPerDeg) / Math.min(pxPerDeg, configuredPxPerDeg);
    if (!warnedMismatch && calSamples >= 2 && ratio >= mismatchWarnRatio) {
      warnedMismatch = true;
      warn(`[HeadingEstimator] 配置 pxPerDeg=${configuredPxPerDeg} 与实测 ${pxPerDeg} 相差 ${ratio.toFixed(1)} 倍，已在线改用实测值；请把流程参数更新为实测值（或用 meo.nav.calibrateTurnSensitivity 标定）`);
    }
  };

  /**
   * Feed an observed yaw (e.g. minimap arrow). `moving`: whether forward input is held.
   * Returns { accepted, reason, yaw }.
   */
  const observe = (headingDeg, { moving: mv = undefined, now = Date.now() } = {}) => {
    if (mv !== undefined) setMoving(mv, now); else advanceLag(now);
    const h = Number(headingDeg);
    if (!Number.isFinite(h)) return { accepted: false, reason: 'invalid', yaw };
    const obs = norm360(h);
    const commandedJump = Math.abs(turnSinceObsDeg) >= 25;
    turnSinceObsDeg = 0;

    // 1) Symmetric-pointer ~180deg single-frame flip rejection (arrow sensors confuse head/tail mid-rotation)
    if (lastObs !== null && !commandedJump) {
      const jump = Math.abs(angleDiffDeg(lastObs, obs));
      const sinceTurn = now - lastTurnAt;
      const plausibleFast = moving && sinceTurn <= settleMs * 2 && bodyPred !== null
        && Math.abs(angleDiffDeg(bodyPred, obs)) < 45;
      if (jump >= flipRejectDeg && !plausibleFast) {
        if (flipCand && Math.abs(angleDiffDeg(flipCand.value, obs)) <= 20) flipCand.count += 1;
        else flipCand = { value: obs, count: 1 };
        if (flipCand.count < flipConfirm) {
          flipsRejected += 1;
          return { accepted: false, reason: 'flip_rejected', yaw };
        }
      }
    }
    flipCand = null;

    // 2) Auto model detection from STATIONARY evidence only (unambiguous regardless of pxPerDeg error):
    //    the arrow rotates after a static camera turn  => arrow is camera-driven (body_direct);
    //    the arrow stays put >=120ms after a static turn => arrow is body-driven (camera_led).
    if (model === 'auto' && staticProbe && !moving) {
      const expect = staticProbe.px / pxPerDeg;
      const got = unwrapToward(angleDiffDeg(staticProbe.startObs, obs), expect);
      let voted = false;
      if (Math.abs(got) >= 5 && Math.sign(got) === Math.sign(expect)) { autoVotes.body_direct += 1; voted = true; }
      else if ((now - staticProbe.at) >= 120 && Math.abs(got) < 3) { autoVotes.camera_led += 1; voted = true; }
      if (voted) {
        staticProbe = null;
        if (autoVotes.body_direct >= 2 || autoVotes.camera_led >= 2) {
          model = autoVotes.body_direct >= 2 ? 'body_direct' : 'camera_led';
          warn(`[HeadingEstimator] 自动判定朝向模型 = ${model}（${model === 'camera_led' ? '箭头=身体朝向，静止转镜头箭头不动' : '箭头=镜头朝向'}）`);
        }
      }
    } else if (staticProbe && moving) {
      staticProbe = null;
    }
    lastObs = obs;

    // 3) Fuse
    const effModel = model === 'auto'
      ? (autoVotes.body_direct > autoVotes.camera_led ? 'body_direct' : 'camera_led')
      : model;
    if (yaw === null) {
      yaw = obs;
      bodyPred = obs;
      if (moving || effModel === 'body_direct') hasControlAnchor = true;
      return { accepted: true, reason: 'init', yaw };
    }
    if (effModel === 'body_direct') {
      tryCalibrate(obs);
      yaw = obs;
      bodyPred = obs;
      hasControlAnchor = true;
      return { accepted: true, reason: 'direct', yaw };
    }
    if (!moving) {
      // Stationary camera-led: the arrow does NOT reflect the camera; only keep body prediction honest.
      bodyPred = obs;
      return { accepted: true, reason: 'stationary_body', yaw };
    }
    const settled = (now - lastTurnAt) >= settleMs && (now - movingSince) >= settleMs;
    const resid = angleDiffDeg(bodyPred, obs);
    if (settled) {
      // Body has caught up with the camera -> observation is a direct camera measurement
      tryCalibrate(obs);
      const r2 = angleDiffDeg(yaw, obs);
      yaw = norm360(yaw + r2 * (Math.abs(r2) >= 35 ? 1 : 0.6));
      bodyPred = obs;
      hasControlAnchor = true;
      return { accepted: true, reason: 'settled', yaw };
    }
    if (Math.abs(resid) <= 40) {
      yaw = norm360(yaw + resid * correctionGain);
      bodyPred = norm360(bodyPred + resid * 0.5);
    }
    return { accepted: true, reason: 'lag_fused', yaw };
  };

  /** Absolute controlled-yaw measurement from any independent source (translucent white view cone, beacon projection...). */
  const observeControlYaw = (yawDeg, { weight = 0.72, calibrateFromCone = true, now = Date.now() } = {}) => {
    const v = Number(yawDeg);
    if (!Number.isFinite(v)) return yaw;
    const obsYaw = norm360(v);
    advanceLag(now);
    if (yaw === null || !hasControlAnchor) {
      yaw = obsYaw;
      if (bodyPred === null) bodyPred = yaw;
      hasControlAnchor = true;
      coneFlipCand = null;
      if (calibrate && calibrateFromCone && !coneCalAnchor) coneCalAnchor = { yaw: obsYaw, px: 0 };
      return yaw;
    }
    const resid = angleDiffDeg(yaw, obsYaw);
    // Reject 1-2 frame view-cone false spikes (e.g. an opaque white minimap landmark icon passing through r=15..33px behind the player):
    // scale plausibility gate with commanded turn since last cone anchor so 4x uncalibrated turns still calibrate immediately while uncommanded >52° spikes are rejected!
    const cmdDegSinceCone = coneCalAnchor ? (Math.abs(coneCalAnchor.px) / Math.max(0.2, pxPerDeg)) : 0;
    const coneSpikeGateDeg = Math.max(52, Math.min(135, cmdDegSinceCone * 0.85 + 25));
    if (Math.abs(resid) >= coneSpikeGateDeg) {
      if (coneFlipCand && Math.abs(angleDiffDeg(coneFlipCand.value, obsYaw)) <= 24) coneFlipCand.count += 1;
      else coneFlipCand = { value: obsYaw, count: 1 };
      if (coneFlipCand.count < flipConfirm) {
        flipsRejected += 1;
        return yaw;
      }
      coneFlipCand = null;
      coneCalAnchor = { yaw: obsYaw, px: 0 };
      yaw = obsYaw;
      return yaw;
    }
    coneFlipCand = null;
    if (calibrate && calibrateFromCone && !stalledMotion) {
      if (!coneCalAnchor) {
        coneCalAnchor = { yaw: obsYaw, px: 0 };
      } else if (Math.abs(coneCalAnchor.px) / pxPerDeg >= 16) {
        const actual = unwrapToward(angleDiffDeg(coneCalAnchor.yaw, obsYaw), coneCalAnchor.px / pxPerDeg);
        const cmdPx = coneCalAnchor.px;
        coneCalAnchor = { yaw: obsYaw, px: 0 };
        if (Math.abs(actual) >= 10 && Math.abs(actual) <= 340 && Math.sign(actual) === Math.sign(cmdPx)) {
          const measured = Math.abs(cmdPx / actual);
          if (measured >= minPxPerDeg && measured <= maxPxPerDeg) {
            pxPerDeg = Math.round((pxPerDeg * 0.55 + measured * 0.45) * 100) / 100;
            calSamples += 1;
          }
        }
      }
    }
    yaw = norm360(yaw + resid * Math.max(0, Math.min(1, Number(weight))));
    return yaw;
  };

  const errorTo = (targetDeg) => (yaw === null ? null : angleDiffDeg(yaw, targetDeg));
  const turnPxTo = (targetDeg, { maxDeg = 180 } = {}) => {
    const e = errorTo(targetDeg);
    if (e === null) return 0;
    const lim = Math.max(1, Math.min(180, Number(maxDeg)));
    return Math.round(Math.max(-lim, Math.min(lim, e)) * pxPerDeg);
  };

  const reset = ({ keepCalibration = true } = {}) => {
    yaw = null;
    bodyPred = null;
    lastObs = null;
    flipCand = null;
    coneFlipCand = null;
    calAnchor = null;
    coneCalAnchor = null;
    hasControlAnchor = false;
    staticProbe = null;
    if (!keepCalibration) { pxPerDeg = configuredPxPerDeg; calSamples = 0; warnedMismatch = false; }
  };

  return {
    observe,
    observeControlYaw,
    recordTurn,
    setMoving,
    setStalled,
    errorTo,
    turnPxTo,
    reset,
    get yaw() { return yaw; },
    get known() { return yaw !== null; },
    get pxPerDeg() { return pxPerDeg; },
    get model() { return model; },
    get settled() { return moving && (Date.now() - lastTurnAt) >= settleMs && (Date.now() - movingSince) >= settleMs; },
    stats() {
      return {
        yaw: yaw === null ? null : Math.round(yaw * 10) / 10,
        bodyPred: bodyPred === null ? null : Math.round(bodyPred * 10) / 10,
        model,
        pxPerDeg,
        configuredPxPerDeg,
        calSamples,
        flipsRejected,
        moving,
      };
    },
  };
}

module.exports = {
  createHeadingEstimator,
  HEADING_MODELS,
};
