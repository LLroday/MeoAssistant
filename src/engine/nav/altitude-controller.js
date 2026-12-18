'use strict';

/**
 * Game-agnostic Monocular AGL (Above-Ground-Level) Terrain-Following Altitude Controller.
 *
 * Responsibility (Single Responsibility):
 *  - Estimates relative height-above-ground from Ground Speed / Lower-Band Mean Optical Flow (`V_map / botFlowMagRate`)
 *    plus cumulative climb/pitch ledger.
 *  - Immune to flapping foreground noise (uses lower-band MEAN flow `botFlowMag` instead of P85 for close-ground veto,
 *    and coherent vertical flow `|flowYMean|` for touchdown detection).
 *  - Supports declarative strategies: `'balanced'` | `'low_scan'` (prefer hugging optimal scan altitude with auto-bounce).
 *  - Delegates all physical actuation strictly through the injected `actuator` (`descend`, `ascend`) and `stopHover` callback.
 */
function createAltitudeController(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const strategy = String(o.strategy || 'balanced').trim().toLowerCase();
  const isLowScan = strategy === 'low_scan';
  const enabled = Boolean(o.enabled);

  const aglHighThreshold = Math.max(2.0, Number(o.aglHighThreshold ?? (isLowScan ? 7.2 : 7.8)));
  const aglMaxEffectiveThreshold = Math.max(aglHighThreshold, Number(o.aglMaxEffectiveThreshold ?? (isLowScan ? 8.5 : 10.0)));
  const groundCloseBotFlowMag = Math.max(1.2, Number(o.groundCloseBotFlowMag ?? (isLowScan ? 2.3 : 2.2)));
  const triggerTicks = Math.max(1, Math.round(Number(o.triggerTicks ?? 3)));
  const hoverDescend = o.hoverDescend !== undefined ? Boolean(o.hoverDescend) : true;
  const hoverDescendStepMs = Math.max(250, Math.min(2000, Math.round(Number(o.hoverDescendStepMs ?? (isLowScan ? 650 : 750)))));
  const hoverDescendMaxSteps = Math.max(1, Math.min(12, Math.round(Number(o.hoverDescendMaxSteps ?? (isLowScan ? 8 : 6)))));
  const hoverBounceAscendMs = Math.max(0, Math.min(1800, Math.round(Number(o.hoverBounceAscendMs ?? (isLowScan ? 900 : 750)))));
  const descendHoldMs = Math.max(200, Math.min(2200, Math.round(Number(o.descendHoldMs ?? 950))));
  const cooldownMs = Math.max(800, Number(o.cooldownMs ?? 3500));
  const maxCruiseClimbMs = Math.max(0, Number(o.maxCruiseClimbMs ?? (isLowScan ? 1600 : 2400)));
  const maxUncheckedHighSec = Math.max(0, Number(o.maxUncheckedHighSec ?? (isLowScan ? 22 : 0)));

  // Vertical kinematics, lag compensation, visual metric height & EMA residual bias model
  const targetAltitudeM = Math.max(5, Number(o.targetAltitudeM ?? 40));
  const upRateMps = Math.max(0.5, Number(o.upRateMps ?? 8.0));
  const downRateMps = Math.max(0.5, Number(o.downRateMps ?? 8.0));
  const forwardClimbGain = Math.max(0.5, Math.min(3.0, Number(o.forwardClimbGain ?? 1.5)));
  const descentLagMs = Math.max(0, Math.min(3000, Math.round(Number(o.descentLagMs ?? 0))));
  const maxClimbCreditM = Math.max(0, Number(o.maxClimbCreditM ?? 24));
  const maxRefundStepM = Math.max(1, Number(o.maxRefundStepM ?? 8));
  const visualHeightScale = Math.max(0.2, Math.min(3.0, Number(o.visualHeightScale ?? 1.0)));
  const highVisualThresholdM = Math.max(20, Number(o.highVisualThresholdM ?? 95));
  const cruiseBiasLimitM = Math.max(5, Number(o.cruiseBiasLimitM ?? 30));
  const cruiseBiasFullHeightM = Math.max(cruiseBiasLimitM + 5, Number(o.cruiseBiasFullHeightM ?? 40));

  // GAP-103: DEM Terrain-Elevation Feedforward & Visual Pre-Climb Anticipation parameters
  const demTargetAglM = Math.max(5, Math.min(120, Number(o.demTargetAglM ?? 22)));
  const demClimbMarginM = Math.max(2, Math.min(60, Number(o.demClimbMarginM ?? 8)));
  const demDescendMarginM = Math.max(4, Math.min(80, Number(o.demDescendMarginM ?? 16)));
  const demDescendAheadGuardM = Math.max(2, Math.min(40, Number(o.demDescendAheadGuardM ?? 6)));
  const demCooldownMs = Math.max(300, Math.min(10000, Number(o.demCooldownMs ?? 1400)));
  const demMinStepMs = Math.max(80, Math.min(1000, Math.round(Number(o.demMinStepMs ?? 200))));
  const demMaxStepClimbMs = Math.max(demMinStepMs, Math.min(2500, Math.round(Number(o.demMaxStepClimbMs ?? 950))));
  const demMaxStepDescendMs = Math.max(demMinStepMs, Math.min(2200, Math.round(Number(o.demMaxStepDescendMs ?? 750))));
  const initialAglM = Math.max(0, Math.min(120, Number(o.initialAglM ?? 14)));
  const visualPreClimb = Boolean(o.visualPreClimb);
  const visualPreClimbMs = Math.max(180, Math.min(1500, Math.round(Number(o.visualPreClimbMs ?? 480))));
  const visualPreClimbTicks = Math.max(1, Math.min(8, Math.round(Number(o.visualPreClimbTicks ?? 2))));
  const visualPreClimbCooldownMs = Math.max(400, Math.min(10000, Number(o.visualPreClimbCooldownMs ?? 1600)));
  const visualPreClimbCenterMax = Math.max(0.1, Math.min(0.65, Number(o.visualPreClimbCenterMax ?? 0.36)));
  const visualPreClimbTopMin = Math.max(0.35, Math.min(0.95, Number(o.visualPreClimbTopMin ?? 0.58)));

  let estAltitudeMs = 0;
  let estimatedHeightM = 0;
  let estWorldZ = null;
  let lastGroundZ = null;
  let climbCreditM = 0;
  let lastDescendAt = 0;
  let lastDemAdjustAt = 0;
  let lastVisualPreClimbAt = 0;
  let lastGroundConfirmedAt = Date.now();
  let highAltTicks = 0;
  let visualPreClimbStreak = 0;
  let lastHighAltReason = 'agl_cliff';
  let lastAglIndex = null;
  let lowAglRef = null;
  let postBounceCalibTicks = 0;
  let descents = 0;
  let demClimbs = 0;
  let demDescents = 0;
  let visualPreClimbs = 0;
  let biasContext = 'default';
  const cruiseBiasByContext = new Map();
  const visualHeightWindow = [];
  const aglSamples = [];

  const medianOf = (arr) => {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) * 0.5;
  };

  const getCruiseHeightM = () => {
    const bias = cruiseBiasByContext.get(biasContext) || 0;
    return Math.max(0, estimatedHeightM + bias * Math.min(1, estimatedHeightM / cruiseBiasFullHeightM));
  };

  const computeEffectiveHighAgl = () => (lowAglRef
    ? Math.min(aglMaxEffectiveThreshold, Math.max(aglHighThreshold, lowAglRef * 1.48))
    : aglHighThreshold);

  return {
    get enabled() { return enabled; },
    get strategy() { return strategy; },
    get descents() { return descents; },
    get demClimbs() { return demClimbs; },
    get demDescents() { return demDescents; },
    get visualPreClimbs() { return visualPreClimbs; },
    get estWorldZ() { return estWorldZ !== null ? Math.round(estWorldZ * 10) / 10 : null; },
    get groundZ() { return lastGroundZ !== null ? Math.round(lastGroundZ * 10) / 10 : null; },
    get lastAglIndex() { return lastAglIndex; },
    get estAltitudeMs() { return estAltitudeMs; },
    get estimatedHeightM() { return Math.round(estimatedHeightM * 100) / 100; },
    get cruiseHeightM() { return Math.round(getCruiseHeightM() * 100) / 100; },
    get climbCreditM() { return Math.round(climbCreditM * 100) / 100; },
    get highAltTicks() { return highAltTicks; },
    get descentLagMs() { return descentLagMs; },

    /**
     * GAP-103: Reset or re-anchor absolute world-Z altitude estimate (e.g. after teleport / rescue).
     * Passing `null`/`undefined` clears the anchor so the next valid DEM sample re-initializes it.
     */
    resetElevationAnchor(zGround = null, aglM = initialAglM) {
      if (zGround === null || zGround === undefined) {
        estWorldZ = null;
        lastGroundZ = null;
        visualPreClimbStreak = 0;
        return;
      }
      const zg = Number(zGround);
      if (!Number.isFinite(zg)) return;
      const agl = Math.max(0, Number(aglM) || 0);
      lastGroundZ = zg;
      estWorldZ = zg + agl;
      estimatedHeightM = agl;
      visualPreClimbStreak = 0;
    },

    setBiasContext(ctxKey) {
      biasContext = String(ctxKey || 'default');
    },

    getCruiseBias(ctxKey = biasContext) {
      return Math.round((cruiseBiasByContext.get(String(ctxKey || 'default')) || 0) * 100) / 100;
    },

    computeLagCompensatedDescendMs(effectiveMs) {
      const eff = Math.max(0, Number(effectiveMs) || 0);
      return eff > 0 ? Math.round(eff + descentLagMs) : 0;
    },

    recordClimb(ms, optsClimb = {}) {
      const dur = Math.max(0, Number(ms) || 0);
      estAltitudeMs += dur;
      const gain = optsClimb && optsClimb.moving ? forwardClimbGain : 1.0;
      const deltaM = (dur / 1000) * upRateMps * gain;
      estimatedHeightM += deltaM;
      if (estWorldZ !== null) {
        estWorldZ += deltaM;
      }
      if (optsClimb && optsClimb.isObstacleAvoidance) {
        climbCreditM = Math.min(maxClimbCreditM, climbCreditM + deltaM);
      }
    },

    recordDescend(ms, optsDesc = {}) {
      const rawDur = Math.max(0, Number(ms) || 0);
      const effDur = optsDesc && optsDesc.lagged ? Math.max(0, rawDur - descentLagMs) : rawDur;
      estAltitudeMs = Math.max(0, estAltitudeMs - effDur);
      const deltaM = (effDur / 1000) * downRateMps;
      estimatedHeightM = Math.max(0, estimatedHeightM - deltaM);
      if (estWorldZ !== null) {
        estWorldZ = lastGroundZ !== null ? Math.max(lastGroundZ, estWorldZ - deltaM) : (estWorldZ - deltaM);
      }
      climbCreditM = Math.max(0, climbCreditM - deltaM);
      return { effectiveMs: effDur, deltaM };
    },

    /**
     * GAP-104: Directly apply a known physical metric vertical displacement (`deltaMeters`: +up / -down).
     */
    recordDeltaZ(deltaMeters) {
      const dz = Number(deltaMeters);
      if (!Number.isFinite(dz) || Math.abs(dz) < 1e-4) return;
      if (dz > 0) {
        estimatedHeightM += dz;
        if (estWorldZ !== null) estWorldZ += dz;
      } else {
        const drop = Math.abs(dz);
        estimatedHeightM = Math.max(0, estimatedHeightM - drop);
        if (estWorldZ !== null) {
          estWorldZ = lastGroundZ !== null ? Math.max(lastGroundZ, estWorldZ - drop) : (estWorldZ - drop);
        }
        climbCreditM = Math.max(0, climbCreditM - drop);
      }
    },

    /**
     * Feed a monocular projective metric ground-height reading (e.g. from VisionPro.estimate_ground_height).
     */
    observeVisualHeight({ now = Date.now(), height, confidence = 0, horizonNorm = null }) {
      const h = Number(height);
      if (!Number.isFinite(h) || h <= 0 || Number(confidence) < 0.45) return null;
      if (horizonNorm !== null && horizonNorm !== undefined && Number(horizonNorm) > 0.55) return null;
      const scaled = h * visualHeightScale;
      visualHeightWindow.push({ ts: now, meters: scaled });
      while (visualHeightWindow.length > 20 || (visualHeightWindow.length > 0 && (now - visualHeightWindow[0].ts) > 10000)) {
        visualHeightWindow.shift();
      }
      const recent = visualHeightWindow.map((s) => s.meters);
      const med = medianOf(recent);
      if (recent.length >= 4 && med !== null && med >= highVisualThresholdM) {
        lastHighAltReason = 'visual_metric_high';
        highAltTicks += 1;
      }
      return med;
    },

    getRecentVisualHeightM(now = Date.now(), minSamples = 3, maxAgeMs = 10000) {
      const vals = visualHeightWindow.filter((s) => (now - s.ts) <= maxAgeMs).map((s) => s.meters);
      return vals.length >= minSamples ? medianOf(vals) : null;
    },

    /**
     * Inject an external absolute height anchor (e.g. from landmark slant-range, telemetry, or HUD altitude gauge).
     */
    injectAnchor({ heightM, confidence = 0.8, now = Date.now() }) {
      const h = Number(heightM);
      if (!Number.isFinite(h) || h < 0) return false;
      const conf = Math.max(0, Math.min(1, Number(confidence)));
      if (conf >= 0.99) {
        estimatedHeightM = h;
      } else {
        const diff = h - getCruiseHeightM();
        const step = Math.max(-3.0, Math.min(3.0, 0.35 * conf * diff));
        estimatedHeightM = Math.max(0, estimatedHeightM + step);
      }
      if (h <= targetAltitudeM * 0.85) {
        lastGroundConfirmedAt = now;
      }
      return true;
    },

    /**
     * Smoothly refund temporary obstacle-climb altitude credit once ahead is clear and visual height confirms margin.
     */
    computeCreditRefund({ now = Date.now(), clearAhead = true, marginM = 20, minSamples = 3 } = {}) {
      if (!clearAhead || climbCreditM <= 0.5) return 0;
      const visMed = this.getRecentVisualHeightM(now, minSamples, 10000);
      if (visMed === null) return 0;
      const availableMargin = visMed - targetAltitudeM - Math.max(0, Number(marginM) || 0);
      if (availableMargin <= 0) return 0;
      return Math.round(Math.min(maxRefundStepM, climbCreditM, availableMargin) * 100) / 100;
    },

    /**
     * Online EMA bias calibration after a confirmed touchdown probe.
     */
    learnTouchdown(rawEstimateM, truthM, ctxKey = biasContext) {
      const raw = Number(rawEstimateM);
      const truth = Number(truthM);
      if (!Number.isFinite(raw) || !Number.isFinite(truth) || raw < 0 || truth < 0) return null;
      const key = String(ctxKey || 'default');
      const prev = cruiseBiasByContext.get(key) || 0;
      const updated = Math.max(-cruiseBiasLimitM, Math.min(cruiseBiasLimitM, 0.8 * prev + 0.2 * (truth - raw)));
      cruiseBiasByContext.set(key, updated);
      return Math.round(updated * 100) / 100;
    },

    /**
     * Observe a forward perception probe & ground-truth map speed.
     */
    observeProbe({ probe, moving, inVerticalMove, now, probeDtSec, recentMinimapMoved, recentMinimapDtSec, lastRecoveryAt }) {
      // Track visual pre-climb anticipation independently of monocular AGL descent enabled flag
      if (visualPreClimb) {
        if (!moving || inVerticalMove || !probe) {
          visualPreClimbStreak = 0;
        } else {
          const openCenter = probe.openness && Number.isFinite(Number(probe.openness.center)) ? Number(probe.openness.center) : null;
          const openTop = probe.openness && Number.isFinite(Number(probe.openness.top)) ? Number(probe.openness.top) : null;
          const wallAheadSkyOpen = Boolean(
            probe.climbHint === true
            || (probe.centerOccluded && openTop !== null && openTop >= visualPreClimbTopMin)
            || (openCenter !== null && openTop !== null && openCenter <= visualPreClimbCenterMax && openTop >= visualPreClimbTopMin),
          );
          visualPreClimbStreak = wallAheadSkyOpen ? (visualPreClimbStreak + 1) : 0;
        }
      }

      if (!enabled) return;
      if (!moving) {
        highAltTicks = 0;
        return;
      }
      if (inVerticalMove || !probe?.hasPrev) return;

      let agl = null;
      let effectiveHighAgl = computeEffectiveHighAgl();
      const botMag = Number(probe.botFlowMag ?? probe.flowMag ?? 0);

      if (recentMinimapDtSec >= 0.25) {
        const vMap = recentMinimapMoved / recentMinimapDtSec;
        if (vMap >= 14) {
          const botFlow = Math.max(0.06, botMag || Number(probe.botFlowP85 ?? 0));
          const botFlowRate = botFlow / probeDtSec;
          agl = vMap / Math.max(1.0, botFlowRate);
          lastAglIndex = Math.round(agl * 100) / 100;

          if (postBounceCalibTicks > 0 && agl >= 1.0 && agl <= 7.2) {
            aglSamples.push(agl);
            postBounceCalibTicks -= 1;
            if (aglSamples.length >= 2) {
              const sorted = [...aglSamples].sort((a, b) => a - b);
              lowAglRef = Math.max(2.0, Math.min(5.8, sorted[Math.floor(sorted.length * 0.5)]));
              effectiveHighAgl = computeEffectiveHighAgl();
            }
          } else if (aglSamples.length < 16 && agl >= 1.0 && agl <= 6.2) {
            aglSamples.push(agl);
            if (aglSamples.length >= 4) {
              const sorted = [...aglSamples].sort((a, b) => a - b);
              lowAglRef = Math.max(2.0, Math.min(5.4, sorted[Math.floor(sorted.length * 0.25)]));
              effectiveHighAgl = computeEffectiveHighAgl();
            }
          }
        }
      }

      const groundConfirmedClose = Boolean(
        botMag >= groundCloseBotFlowMag
        || (agl !== null && agl <= effectiveHighAgl * 0.68),
      );
      if (groundConfirmedClose) {
        lastGroundConfirmedAt = now;
        if (estWorldZ !== null && lastGroundZ !== null) {
          const closeAnchorZ = lastGroundZ + Math.min(demTargetAglM, 18);
          if (estWorldZ > closeAnchorZ + 4) {
            estWorldZ += (closeAnchorZ - estWorldZ) * 0.25;
          }
        }
      }

      const groundCloseVeto = Boolean(
        probe.centerOccluded
        || Number(probe.horizonPitchHint || 0) > 0
        || botMag >= groundCloseBotFlowMag
        || (agl !== null && agl <= effectiveHighAgl * 0.68),
      );
      if (groundCloseVeto) {
        highAltTicks = 0;
        if (groundConfirmedClose) estAltitudeMs = 0;
        return;
      }

      const demConfirmsReasonableAgl = Boolean(
        estWorldZ !== null && lastGroundZ !== null
        && (estWorldZ - lastGroundZ) <= (demTargetAglM + demDescendMarginM * 0.75),
      );
      const tooHighByAgl = agl !== null && agl >= effectiveHighAgl;
      const tooHighByHaze = agl !== null && Number(probe.botGradMean ?? 99) < 12.5
        && Number(probe.upperSkyRatio || 0) >= 0.40 && agl >= effectiveHighAgl * 0.80;
      const tooHighByClimbs = !demConfirmsReasonableAgl && maxCruiseClimbMs > 0 && estAltitudeMs >= maxCruiseClimbMs
        && (now - lastRecoveryAt) >= 4000 && (agl === null || agl >= effectiveHighAgl * 0.78);
      const tooHighByTimeout = maxUncheckedHighSec > 0
        && (now - lastGroundConfirmedAt) >= maxUncheckedHighSec * 1000
        && (now - lastDescendAt) >= maxUncheckedHighSec * 1000
        && (agl === null || agl >= effectiveHighAgl * 0.68);

      if (tooHighByAgl || tooHighByHaze || tooHighByClimbs || tooHighByTimeout) {
        lastHighAltReason = tooHighByAgl ? 'agl_cliff'
          : (tooHighByTimeout ? 'altitude_timeout' : (tooHighByClimbs ? 'climb_budget' : 'haze'));
        highAltTicks += 1;
      } else {
        highAltTicks = Math.max(0, highAltTicks - 1);
      }
    },

    /**
     * GAP-103: DEM Terrain-Elevation Feedforward decision (smooth mid-flight climb/descent).
     * Never descends if upcoming terrain rises back up (hysteresis guard).
     */
    evaluateFeedforward({ zNow, zAheadMax, moving, inVerticalMove, stuckCount = 0, now = Date.now(), lastRecoveryAt = 0 }) {
      const zn = Number(zNow);
      if (!Number.isFinite(zn)) return null;
      lastGroundZ = zn;
      if (estWorldZ === null) {
        estWorldZ = zn + Math.max(estimatedHeightM, initialAglM);
      } else if (estWorldZ < zn + 2) {
        // Cannot fly underground; soft-floor world Z above local ground.
        estWorldZ = zn + 2;
      }
      if (!moving || inVerticalMove || stuckCount > 0) return null;
      if ((now - lastDemAdjustAt) < demCooldownMs || (now - lastRecoveryAt) < 1200) return null;

      const za = Number.isFinite(Number(zAheadMax)) ? Math.max(zn, Number(zAheadMax)) : zn;
      const targetWorldZ = za + demTargetAglM;
      const climbDeficitM = targetWorldZ - estWorldZ;

      if (climbDeficitM >= demClimbMarginM) {
        const rawMs = (climbDeficitM / (upRateMps * forwardClimbGain)) * 1000;
        const durationMs = Math.max(demMinStepMs, Math.min(demMaxStepClimbMs, Math.round(rawMs)));
        return {
          action: 'dem_climb',
          reason: 'dem_ahead_rise',
          durationMs,
          deficitM: Math.round(climbDeficitM * 10) / 10,
          zNow: Math.round(zn * 10) / 10,
          zAheadMax: Math.round(za * 10) / 10,
          estWorldZ: Math.round(estWorldZ * 10) / 10,
          targetWorldZ: Math.round(targetWorldZ * 10) / 10,
        };
      }

      const excessNowM = estWorldZ - zn - demTargetAglM;
      const excessAheadM = estWorldZ - za - demTargetAglM;
      if (excessNowM >= demDescendMarginM && excessAheadM >= demDescendAheadGuardM) {
        const dropM = Math.min(excessNowM, excessAheadM);
        const rawMs = (dropM / downRateMps) * 1000;
        const durationMs = Math.max(demMinStepMs, Math.min(demMaxStepDescendMs, Math.round(rawMs)));
        return {
          action: 'dem_descend',
          reason: 'dem_valley_drop',
          durationMs,
          excessM: Math.round(dropM * 10) / 10,
          zNow: Math.round(zn * 10) / 10,
          zAheadMax: Math.round(za * 10) / 10,
          estWorldZ: Math.round(estWorldZ * 10) / 10,
          targetWorldZ: Math.round(targetWorldZ * 10) / 10,
        };
      }

      return null;
    },

    recordDemAction(action, durationMs, now = Date.now()) {
      lastDemAdjustAt = now;
      if (action === 'dem_climb') {
        demClimbs += 1;
        this.recordClimb(durationMs, { moving: true });
      } else if (action === 'dem_descend') {
        demDescents += 1;
        this.recordDescend(durationMs);
      }
    },

    /**
     * GAP-103: Visual Pre-Climb Anticipation when center field is occluded by an approaching slope/ridge
     * while the upper sky band remains open (smooth climb BEFORE collision stall occurs).
     */
    evaluateVisualPreClimb({ moving, inVerticalMove, stuckCount = 0, now = Date.now(), lastRecoveryAt = 0 }) {
      if (!visualPreClimb || !moving || inVerticalMove || stuckCount > 0) return null;
      if (visualPreClimbStreak < visualPreClimbTicks) return null;
      if ((now - lastVisualPreClimbAt) < visualPreClimbCooldownMs || (now - lastRecoveryAt) < 1200) return null;
      return {
        action: 'visual_pre_climb',
        reason: 'center_occluded_top_open',
        durationMs: visualPreClimbMs,
        streak: visualPreClimbStreak,
      };
    },

    recordVisualPreClimb(durationMs, now = Date.now()) {
      lastVisualPreClimbAt = now;
      visualPreClimbStreak = 0;
      visualPreClimbs += 1;
      this.recordClimb(durationMs, { moving: true, isObstacleAvoidance: true });
    },

    shouldTrigger({ moving, inVerticalMove, stuckCount, now, lastRecoveryAt }) {
      return Boolean(
        enabled && moving && !inVerticalMove && stuckCount === 0
        && highAltTicks >= triggerTicks
        && (now - lastDescendAt) >= cooldownMs
        && (now - lastRecoveryAt) >= 2500,
      );
    },

    /**
     * Execute either hover-stop continuous closed-loop descent (with multi-patch phase-correlate or flowYMean
     * touchdown detection + auto-bounce + online EMA bias learning) or lag-compensated forward glide descent.
     */
    async executeDescent({ actuator, stopHover, runHoverProbe, runVerticalProbe, visualAvoidance, waypointIndex, onAltitudeAdjust }) {
      const effectiveHighAgl = computeEffectiveHighAgl();
      const aglVal = Number(lastAglIndex || effectiveHighAgl);

      if (hoverDescend) {
        const stopInfo = await stopHover();
        const speedAfterBrake = stopInfo && stopInfo.speedAfter !== undefined ? stopInfo.speedAfter : null;
        const plannedSteps = isLowScan
          ? hoverDescendMaxSteps
          : Math.max(2, Math.min(hoverDescendMaxSteps, Math.ceil((aglVal / Math.max(3, effectiveHighAgl)) * 2.5)));

        const preDescentRawM = estimatedHeightM;
        let totalDescendMs = 0;
        let touchedGround = false;
        let stepsDone = 0;
        let lastVertFlowY = null;
        let lastVertFlowMag = null;
        let lastVertDyP75 = null;
        let seenDescentMotion = false;
        let vertStillStreak = 0;

        const useVertPhase = typeof runVerticalProbe === 'function';
        if (useVertPhase) await runVerticalProbe(true);
        else if (visualAvoidance && typeof runHoverProbe === 'function') await runHoverProbe(true);

        for (let s = 0; s < plannedSteps; s += 1) {
          const stepHold = s === 0 && descentLagMs > 0 ? hoverDescendStepMs + descentLagMs : hoverDescendStepMs;
          await actuator.descend({ durationMs: stepHold, reason: 'hover_terrain_following', step: s + 1 });
          totalDescendMs += stepHold;
          stepsDone += 1;

          if (useVertPhase) {
            const vp = await runVerticalProbe(false);
            if (vp && vp.ok !== false && vp.hasPrev && vp.valid) {
              const dyP75 = Number(vp.dyP75 ?? 0);
              lastVertDyP75 = Math.round(dyP75 * 100) / 100;
              if (dyP75 >= 5.0) seenDescentMotion = true;
              if (vp.isStill || dyP75 < 1.2) vertStillStreak += 1;
              else vertStillStreak = 0;
              if ((seenDescentMotion && vertStillStreak >= 2) || (stepsDone >= 2 && vertStillStreak >= 3)) {
                touchedGround = true;
                break;
              }
            }
          } else if (visualAvoidance && typeof runHoverProbe === 'function') {
            const sp = await runHoverProbe(false);
            if (sp && sp.ok !== false && sp.hasPrev) {
              const vertFlowMag = Number(sp.flowMag ?? 0);
              const hasVertY = sp.flowYMean !== undefined && sp.flowYMean !== null && Number.isFinite(Number(sp.flowYMean));
              const vertFlowY = hasVertY ? Math.abs(Number(sp.flowYMean)) : null;
              lastVertFlowMag = Math.round(vertFlowMag * 100) / 100;
              lastVertFlowY = vertFlowY !== null ? Math.round(Number(sp.flowYMean) * 100) / 100 : null;
              if (sp.stalledByFlow || sp.centerOccluded || vertFlowMag < 0.55
                  || (vertFlowY !== null && vertFlowY < 0.25 && vertFlowMag < 1.5)) {
                touchedGround = true;
                break;
              }
            }
          }
        }

        if (touchedGround) {
          const effectiveDescSec = Math.max(0, (totalDescendMs - descentLagMs) / 1000);
          const truthHeightM = effectiveDescSec * downRateMps;
          if (preDescentRawM >= 10) {
            this.learnTouchdown(preDescentRawM, truthHeightM);
          }
          estimatedHeightM = 0;
          climbCreditM = 0;
          visualHeightWindow.length = 0;
          if (lastGroundZ !== null) {
            estWorldZ = lastGroundZ;
          }
        } else if (totalDescendMs > 0) {
          const effSec = Math.max(0, (totalDescendMs - descentLagMs) / 1000);
          const deltaM = effSec * downRateMps;
          estimatedHeightM = Math.max(0, estimatedHeightM - deltaM);
          if (estWorldZ !== null) {
            estWorldZ = lastGroundZ !== null ? Math.max(lastGroundZ, estWorldZ - deltaM) : (estWorldZ - deltaM);
          }
        }

        if (touchedGround && hoverBounceAscendMs > 0) {
          await actuator.ascend({ durationMs: hoverBounceAscendMs, reason: 'ground_clearance_bounce' });
          const bounceM = (hoverBounceAscendMs / 1000) * upRateMps;
          estimatedHeightM = bounceM;
          if (lastGroundZ !== null) {
            estWorldZ = lastGroundZ + bounceM;
          }
          postBounceCalibTicks = 4;
          aglSamples.length = 0;
        }
        if (typeof onAltitudeAdjust === 'function') {
          await onAltitudeAdjust({
            action: 'hover_descend',
            reason: lastHighAltReason,
            aglIndex: lastAglIndex,
            estAltitudeMs: Math.round(estAltitudeMs),
            estimatedHeightM: Math.round(estimatedHeightM * 10) / 10,
            holdMs: totalDescendMs,
            steps: stepsDone,
            touchedGround,
            bounceMs: touchedGround ? hoverBounceAscendMs : 0,
            speedAfterBrake,
            lastVertFlowMag,
            lastVertFlowY,
            lastVertDyP75,
            waypointIndex,
          });
        }
        descents += 1;
        estAltitudeMs = 0;
        lastDescendAt = Date.now();
        lastGroundConfirmedAt = Date.now();
        highAltTicks = 0;
        return { mode: 'hover_descend', touchedGround, resetHistories: true };
      }

      // Non-hovering actuator (e.g. pitch_glide) with optional startup lag compensation
      const veryHigh = aglVal >= effectiveHighAgl * 1.45;
      const baseHoldMs = veryHigh ? Math.min(1800, Math.round(descendHoldMs * 1.4)) : descendHoldMs;
      const holdMs = baseHoldMs + descentLagMs;
      if (typeof onAltitudeAdjust === 'function') {
        await onAltitudeAdjust({
          action: 'descend',
          reason: lastHighAltReason,
          aglIndex: lastAglIndex,
          estAltitudeMs: Math.round(estAltitudeMs),
          holdMs,
          effectiveHoldMs: baseHoldMs,
          waypointIndex,
        });
      }
      await actuator.descend({ durationMs: holdMs, reason: 'terrain_following' });
      descents += 1;
      this.recordDescend(holdMs, { lagged: descentLagMs > 0 });
      lastDescendAt = Date.now();
      highAltTicks = 0;
      return { mode: 'descend', touchedGround: false, resetHistories: false };
    },
  };
}

module.exports = { createAltitudeController };
