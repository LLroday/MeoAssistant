'use strict';

/**
 * GAP-84 / DEBT-07: Pure-policy 3-mode navigation hysteresis arbiter.
 * Zero I/O, zero game-specific constants.
 *
 * Strictly arbitrates between:
 *  - Mode 1 (`solid`): Far-range continuous mapped road (with hold window across crosswalk dropouts)
 *  - Mode 2 (`plan`):  Off-road local occupancy A* detour around buildings (with EMA smoothing & sparse-terrain guard)
 *  - Mode 3 (`beacon`): Direct 3D screen beacon / close-range approach
 */

const { angleDiffDeg } = require('./guide-path-tracer');

function createNavigationModeArbiter(opts = {}) {
  const closeDistThreshold = Math.max(4, Number(opts.closeDistThreshold ?? 18));
  const planMinDist = Math.max(0, Number(opts.planMinDist ?? 12));
  const centerX = Number(opts.centerX ?? 800);
  const edgePinMarginPx = Math.max(0, Number(opts.edgePinMarginPx ?? 80));
  const solidHoldMs = Math.max(0, Number(opts.solidHoldMs ?? 1800));
  const planHoldMs = Math.max(0, Number(opts.planHoldMs ?? 2200));
  const divergentRoadSnapDeg = Math.max(30, Number(opts.divergentRoadSnapDeg ?? 65));
  const sparseWalkableRatio = Math.max(0.05, Math.min(0.6, Number(opts.sparseWalkableRatio ?? 0.22)));

  let activeMode = 'beacon';
  let solidCommitUntil = 0;
  let lastSolidWorldBearing = NaN;
  let lastSolidCurvature = 0;
  let lastTrueTargetWorldBearing = NaN;
  let planCommitUntil = 0;
  let planSteerTicks = 0;
  let lastPathType = 'none';
  let lastGuideCtePx = 0;
  let lastGuideBearingDeg = 0;

  const reset = ({ keepMode = false } = {}) => {
    if (!keepMode) activeMode = 'beacon';
    solidCommitUntil = 0;
    lastSolidWorldBearing = NaN;
    lastSolidCurvature = 0;
    planCommitUntil = 0;
    planSteerTicks = 0;
  };

  const smoothPlanBearing = (prevSmoothedBrg, rawBearingDeg) => {
    const rawB = Number(rawBearingDeg);
    if (!Number.isFinite(rawB)) return NaN;
    if (prevSmoothedBrg !== null && Number.isFinite(Number(prevSmoothedBrg)) && Math.abs(angleDiffDeg(prevSmoothedBrg, rawB)) <= 55) {
      return ((Number(prevSmoothedBrg) + angleDiffDeg(Number(prevSmoothedBrg), rawB) * 0.45) % 360 + 360) % 360;
    }
    return rawB;
  };

  const commitPlanDetour = (nowMs = Date.now()) => {
    planCommitUntil = nowMs + planHoldMs;
  };

  /**
   * Stage A: evaluate road lock, true target bearing, road-snap divergence & whether A* planning is eligible.
   */
  const evaluateGuide = ({
    nowMs = Date.now(),
    guide = null,
    freshGuide = false,
    beacon = null,
    hasBeacon = false,
    curDist = null,
    fp = null,
    est = null,
    guideCooldownTicks = 0,
    solidRoadTicks = 0,
    prevNonSolidStreak = 0,
  } = {}) => {
    const guidePathType = String(guide?.pathType || (guide?.found ? 'solid' : 'none'));
    if (guide && guide.found) lastPathType = guidePathType;

    const worldBearing = Number.isFinite(Number(guide?.worldBearing ?? guide?.lookaheadBearingDeg))
      ? Number(guide.worldBearing ?? guide.lookaheadBearingDeg)
      : NaN;

    const rawSolidRoad = Boolean(guide && guide.found && guidePathType === 'solid');
    const farEnoughForRoad = curDist === null || curDist > closeDistThreshold;
    if (rawSolidRoad && farEnoughForRoad) {
      solidCommitUntil = nowMs + solidHoldMs;
      if (Number.isFinite(worldBearing)) lastSolidWorldBearing = worldBearing;
      lastSolidCurvature = Math.abs(Number(guide?.curvatureDeg || 0));
    }
    const isSolidRoad = rawSolidRoad || (farEnoughForRoad && nowMs < solidCommitUntil && Number.isFinite(lastSolidWorldBearing));

    const beaconEdgePinnedNow = hasBeacon && (Number(beacon.x) <= edgePinMarginPx || Number(beacon.x) >= (centerX * 2 - edgePinMarginPx));
    const explicitTargetBrg = Number.isFinite(Number(guide?.targetWorldBearing)) ? Number(guide.targetWorldBearing) : NaN;
    const projectedBeaconBrg = (hasBeacon && !beaconEdgePinnedNow && est?.known)
      ? (((est.yaw + ((Number(beacon.x) - centerX) / Math.max(1, centerX)) * 45) % 360) + 360) % 360
      : NaN;
    const trueTargetWorldBearing = Number.isFinite(explicitTargetBrg) ? explicitTargetBrg : projectedBeaconBrg;
    if (Number.isFinite(trueTargetWorldBearing)) lastTrueTargetWorldBearing = trueTargetWorldBearing;

    const roadSnapDivergent = !isSolidRoad
      && Number.isFinite(trueTargetWorldBearing)
      && Number.isFinite(worldBearing)
      && Math.abs(angleDiffDeg(worldBearing, trueTargetWorldBearing)) >= divergentRoadSnapDeg;

    const effSteerWorldBearing = isSolidRoad
      ? ((!rawSolidRoad && Number.isFinite(lastSolidWorldBearing)) ? lastSolidWorldBearing : worldBearing)
      : (roadSnapDivergent || !Number.isFinite(worldBearing) ? trueTargetWorldBearing : worldBearing);

    let guideDeg = NaN;
    if (Number.isFinite(effSteerWorldBearing) && est?.known && ((guide && guide.found) || isSolidRoad || Number.isFinite(trueTargetWorldBearing))) {
      guideDeg = Math.round(est.errorTo(effSteerWorldBearing) * 10) / 10;
    } else if (guide && guide.found && Number.isFinite(Number(guide.bearingDeg)) && guide.headingValid !== false) {
      guideDeg = Number(guide.bearingDeg);
    }

    const rawGuideCurvature = Math.abs(Number(guide?.curvatureDeg || 0));
    const guideCurvature = (!rawSolidRoad && isSolidRoad)
      ? Math.max(rawGuideCurvature, lastSolidCurvature)
      : rawGuideCurvature;
    const guideCtePx = Number(guide?.ctePx || 0);
    if (guide && guide.found) {
      if (Number.isFinite(guideCtePx)) lastGuideCtePx = guideCtePx;
      if (Number.isFinite(guideDeg)) lastGuideBearingDeg = guideDeg;
    }

    const guideSane = guideCooldownTicks === 0 && Number.isFinite(guideDeg)
      && (isSolidRoad || !(hasBeacon && (!fp || !fp.centerOccluded) && Math.abs(Number(beacon.x) - centerX) <= 220 && Math.abs(guideDeg) >= 145));

    const nonSolidStreakNow = isSolidRoad ? 0 : (prevNonSolidStreak + (freshGuide ? 1 : 0));
    const planEligible = !isSolidRoad
      && farEnoughForRoad
      && (nonSolidStreakNow >= 3 || solidRoadTicks === 0)
      && Boolean(est?.known)
      && (curDist === null || curDist > planMinDist);

    return {
      guidePathType,
      worldBearing,
      rawSolidRoad,
      farEnoughForRoad,
      isSolidRoad,
      beaconEdgePinnedNow,
      trueTargetWorldBearing,
      roadSnapDivergent,
      effSteerWorldBearing,
      guideDeg,
      guideCurvature,
      guideCtePx,
      guideSane,
      nonSolidStreakNow,
      planEligible,
    };
  };

  /**
   * Stage B: arbitrate final active mode (`solid` | `plan` | `beacon`) once local A* plan is refreshed.
   */
  const selectMode = ({
    evalRes,
    cachedPlan = null,
    est = null,
    hasBeacon = false,
    fp = null,
    guideCooldownTicks = 0,
  } = {}) => {
    const effPlanBrg = Number(cachedPlan?._smoothedBearingDeg ?? cachedPlan?.bearingDeg);
    const planGoalRef = Number.isFinite(Number(cachedPlan?._goalRefBearing))
      ? Number(cachedPlan._goalRefBearing)
      : (Number.isFinite(evalRes.trueTargetWorldBearing) ? evalRes.trueTargetWorldBearing : evalRes.effSteerWorldBearing);

    const sparseTerrainUnmapped = Boolean(
      cachedPlan
      && Number(cachedPlan.walkableRatio ?? 1) < sparseWalkableRatio
      && (
        Number(cachedPlan.pathLengthPx ?? 999) <= 18
        || (Number.isFinite(effPlanBrg) && Number.isFinite(planGoalRef) && Math.abs(angleDiffDeg(effPlanBrg, planGoalRef)) >= 55)
      ),
    );

    let planDeg = NaN;
    if (evalRes.planEligible && cachedPlan && cachedPlan.found && Number.isFinite(effPlanBrg) && !sparseTerrainUnmapped && est?.known) {
      planDeg = Math.round(est.errorTo(effPlanBrg) * 10) / 10;
    }

    const usePlanSteering = Number.isFinite(planDeg) && guideCooldownTicks === 0;
    if (usePlanSteering) planSteerTicks += 1;
    else planSteerTicks = 0;

    const useGuideSteering = Boolean(
      !usePlanSteering
      && evalRes.guideSane && (
        (evalRes.isSolidRoad && evalRes.farEnoughForRoad)
        || (!hasBeacon && Number.isFinite(evalRes.guideDeg))
        || (fp && fp.centerOccluded && evalRes.guidePathType === 'solid')
      ),
    );

    const nextMode = useGuideSteering ? 'solid' : (usePlanSteering ? 'plan' : 'beacon');
    const modeChanged = nextMode !== activeMode;
    if (modeChanged) activeMode = nextMode;

    return {
      effPlanBrg,
      sparseTerrainUnmapped,
      planDeg,
      usePlanSteering,
      useGuideSteering,
      nextMode,
      modeChanged,
      planSteerTicks,
    };
  };

  return {
    evaluateGuide,
    selectMode,
    smoothPlanBearing,
    commitPlanDetour,
    reset,
    getState: () => ({
      activeMode,
      solidCommitUntil,
      lastSolidWorldBearing,
      lastSolidCurvature,
      lastTrueTargetWorldBearing,
      planCommitUntil,
      planSteerTicks,
      lastPathType,
      lastGuideCtePx,
      lastGuideBearingDeg,
    }),
  };
}

module.exports = {
  createNavigationModeArbiter,
};
