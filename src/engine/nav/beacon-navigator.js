'use strict';

const { createPathSteerer, angleDiffDeg } = require('./path-steering');
const { createHeadingEstimator } = require('./heading-estimator');
const { planMinimapPath } = require('./minimap-planner');
const { ensureYawCalibration, saveYawProfile, sanitizeProfileKey } = require('./yaw-calibrator');
const { createNavigationModeArbiter } = require('./mode-arbiter');
const { scanOpenCorridor, tryVaultLowObstacle, executeBug2WallFollow } = require('./wall-follower');

/**
 * GAP-70 & GAP-73: Universal 3D Open-World Obstacle-Aware Beacon Navigator,
 * Doorway Scanner, Bug2 Wall-Follower & Temporal Outlier Filter.
 *
 * Strictly domain-agnostic robotics/navigation primitives:
 * - createOutlierFilter: rejects single-frame OCR/sensor spikes while converging cleanly
 *   on N consecutive agreeing readings.
 * - extractMinimapHeading: computes target/path bearing from bright guide blobs inside a
 *   circular minimap ROI relative to the minimap center.
 * - scanOpenCorridor: rotates camera in crisp steps sampling `forwardProbe` visual openness
 *   (and optional minimap guide) to find the clearest doorway/exit corridor inside confined rooms.
 * - followBeacon: closed-loop 3D beacon + minimap-guide follower with:
 *     Tier 0: Dual-source steering (minimap GPS path priority around obstacles + PD 3D beacon yaw)
 *     Tier 1: Non-disruptive Vault/Jump over low street obstacles (keeps forward lock, zero target loss)
 *     Tier 2: Openness-guided sidestep & 360° doorway/exit scan in confined rooms
 *     Tier 3: Committed Bug2 Wall-Following contour along building facades to locate single-door entrances
 *     Tier 4: External unstuck/re-route hook (`onUnstuck`)
 */

function createOutlierFilter(opts = {}) {
  const maxStepDelta = Math.max(1, Number(opts.maxStepDelta ?? opts.maxJump ?? 35));
  const confirmStreak = Math.max(1, Math.round(Number(opts.confirmStreak ?? 2)));
  const agreeTolerance = Math.max(1, Number(opts.agreeTolerance ?? 15));
  const rawMin = opts.minValue ?? opts.minVal;
  const rawMax = opts.maxValue ?? opts.maxVal;
  const minValue = (rawMin !== undefined && rawMin !== null && Number.isFinite(Number(rawMin))) ? Number(rawMin) : -Infinity;
  const maxValue = (rawMax !== undefined && rawMax !== null && Number.isFinite(Number(rawMax))) ? Number(rawMax) : Infinity;

  let hasValue = false;
  let current = null;
  let pendingVal = null;
  let pendingStreak = 0;
  let rejectedCount = 0;

  return {
    reset(initialValue = null) {
      hasValue = Number.isFinite(Number(initialValue)) && initialValue !== null;
      current = hasValue ? Number(initialValue) : null;
      pendingVal = null;
      pendingStreak = 0;
      rejectedCount = 0;
    },
    get value() {
      return current;
    },
    get stats() {
      return { value: current, hasValue, pendingVal, pendingStreak, rejectedCount };
    },
    update(rawValue, dynamicMaxDelta = null) {
      const v = Number(rawValue);
      if (!Number.isFinite(v) || v < minValue || v > maxValue) {
        rejectedCount += 1;
        return { accepted: false, rejected: true, reason: 'out_of_bounds', value: current, raw: rawValue };
      }
      if (!hasValue) {
        hasValue = true;
        current = v;
        pendingVal = null;
        pendingStreak = 0;
        return { accepted: true, rejected: false, reason: 'initial', value: current, raw: v };
      }
      const limit = Number.isFinite(Number(dynamicMaxDelta)) && Number(dynamicMaxDelta) > 0
        ? Number(dynamicMaxDelta)
        : maxStepDelta;
      if (Math.abs(v - current) <= limit) {
        current = v;
        pendingVal = null;
        pendingStreak = 0;
        return { accepted: true, rejected: false, reason: 'normal', value: current, raw: v };
      }
      if (pendingVal !== null && Math.abs(v - pendingVal) <= agreeTolerance) {
        pendingStreak += 1;
      } else {
        pendingVal = v;
        pendingStreak = 1;
      }
      if (pendingStreak >= confirmStreak) {
        const prev = current;
        current = v;
        pendingVal = null;
        pendingStreak = 0;
        return { accepted: true, rejected: false, reason: 'confirmed_jump', previous: prev, value: current, raw: v };
      }
      rejectedCount += 1;
      return {
        accepted: false,
        rejected: true,
        reason: 'spike_rejected',
        value: current,
        raw: v,
        pendingStreak,
        neededStreak: confirmStreak,
      };
    },
  };
}

/**
 * Extract forward heading bearing (degrees: 0 = up/north, +90 = right/east, -90 = left/west)
 * from detected guide-line / waypoint blobs in a minimap ROI.
 */
function extractMinimapHeading(blobs = [], center = { x: 0, y: 0 }, opts = {}) {
  const cx0 = Number(center?.x || 0);
  const cy0 = Number(center?.y || 0);
  const minR = Math.max(0, Number(opts.minRadius ?? 8));
  const maxR = Math.max(minR + 1, Number(opts.maxRadius ?? 140));
  const lookR = Number(opts.preferLookaheadRadius ?? ((minR + maxR) * 0.55));

  const valid = (Array.isArray(blobs) ? blobs : [])
    .map((b) => {
      const bx = Number(b.cx ?? b.centerX ?? b.x ?? 0);
      const by = Number(b.cy ?? b.centerY ?? b.y ?? 0);
      const area = Math.max(1, Number(b.area ?? 1));
      const dx = bx - cx0;
      const dy = by - cy0;
      const radius = Math.hypot(dx, dy);
      return { bx, by, dx, dy, radius, area };
    })
    .filter((p) => p.radius >= minR && p.radius <= maxR);

  if (valid.length === 0) {
    return { found: false, bearingDeg: 0, distancePx: 0, target: null, count: 0 };
  }

  let sumWx = 0;
  let sumWy = 0;
  let sumW = 0;
  for (const p of valid) {
    const radialWeight = 1 / (1 + Math.abs(p.radius - lookR) / Math.max(10, lookR));
    const w = Math.sqrt(p.area) * radialWeight;
    sumWx += p.dx * w;
    sumWy += p.dy * w;
    sumW += w;
  }
  const avgDx = sumWx / Math.max(1e-6, sumW);
  const avgDy = sumWy / Math.max(1e-6, sumW);
  const bearingDeg = (Math.atan2(avgDx, -avgDy) * 180) / Math.PI;
  return {
    found: true,
    bearingDeg: Math.round(bearingDeg * 10) / 10,
    distancePx: Math.round(Math.hypot(avgDx, avgDy) * 10) / 10,
    target: { x: Math.round(cx0 + avgDx), y: Math.round(cy0 + avgDy) },
    count: valid.length,
  };
}

/**
 * Closed-loop 3D obstacle-aware beacon + minimap-guide follower with:
 * - Optical-flow stall & openness detection (`meo.vision.forwardProbe`)
 * - Non-disruptive Vault/Jump over low street obstacles (`jumpKey`)
 * - 360° doorway/open-corridor scan for confined rooms
 * - Committed Bug2 Wall-Following contour for targets behind walls / inside single-door rooms
 * - Outlier-filtered distance progress & optional sprint control
 */
async function followBeacon(sdk, opts = {}) {
  const findBeacon = opts.findBeacon || opts.detectBeacon;
  if (typeof findBeacon !== 'function') {
    throw new Error('meo.nav.followBeacon 需要 findBeacon(ctx) 回调函数');
  }

  const steeringPolicy = String(opts.steeringPolicy || 'default').trim().toLowerCase();
  if (!['default', 'align_first'].includes(steeringPolicy)) {
    throw new Error(`meo.nav.followBeacon 的 steeringPolicy 无效（收到 "${opts.steeringPolicy}"），仅支持 "default" 或 "align_first"`);
  }
  const isAlignFirst = steeringPolicy === 'align_first';
  const autoCalibrateScreenGain = opts.autoCalibrateScreenGain !== undefined
    ? Boolean(opts.autoCalibrateScreenGain)
    : isAlignFirst;

  const centerX = Number(opts.centerX ?? opts.screenCenterX ?? 800);
  const deadzonePx = Math.max(5, Number(opts.deadzonePx ?? 45));
  const yawGain = Number(opts.yawGain ?? (isAlignFirst ? 0.72 : 0.45));
  const kdYaw = Number(opts.kdYaw ?? (isAlignFirst ? 0.08 : 0.12));
  const pxPerDeg = Math.max(1, Number(opts.pxPerDeg ?? 6.5));
  const maxStepDx = Math.max(20, Number(opts.maxStepDx ?? (isAlignFirst ? 420 : 240)));
  const walkMaxErrPx = Math.max(deadzonePx + 20, Number(opts.walkMaxErrPx ?? (isAlignFirst ? 135 : 380)));
  const forwardKey = String(opts.forwardKey ?? 'w');
  const backKey = String(opts.backKey ?? 's');
  const strafeLeftKey = String(opts.strafeLeftKey ?? 'a');
  const strafeRightKey = String(opts.strafeRightKey ?? 'd');
  const jumpKey = opts.jumpKey !== undefined ? String(opts.jumpKey) : (isAlignFirst ? '' : 'space');
  const dropClimbKey = opts.dropClimbKey ? String(opts.dropClimbKey) : '';
  const sprintKey = opts.sprintKey ? String(opts.sprintKey) : '';
  const sprintMaxErrPx = Math.max(deadzonePx, Number(opts.sprintMaxErrPx ?? (isAlignFirst ? 95 : 120)));
  // GAP-116/117: Universal Aerial Overflight Assist (vertical clearance + beacon-Y pitch climb + overhead-drop glide)
  const ascendKey = opts.ascendKey ? String(opts.ascendKey).trim() : '';
  const initialAscendMs = ascendKey ? Math.max(0, Math.min(15000, Math.round(Number(opts.initialAscendMs ?? 0)))) : 0;
  const climbAboveBeaconY = Number(opts.climbAboveBeaconY ?? 390);
  const maxCruiseBeaconY = Number(opts.maxCruiseBeaconY ?? 680);
  const cruiseAscendIntervalSec = ascendKey ? Math.max(0, Number(opts.cruiseAscendIntervalSec ?? 0)) : 0;
  const ascendPulseMs = Math.max(80, Math.min(2000, Math.round(Number(opts.ascendPulseMs ?? 320))));
  const dropBelowY = ascendKey ? Number(opts.dropBelowY ?? 780) : Infinity;
  const overheadGlideSec = ascendKey ? Math.max(0, Math.min(15, Number(opts.overheadGlideSec ?? 0))) : 0;
  const maxDurationSec = Math.max(5, Number(opts.maxDurationSec ?? 180));
  const closeGraceSec = Math.max(0, Number(opts.closeGraceSec ?? 35));
  const closeDistThreshold = Math.max(1, Number(opts.closeDistThreshold ?? 22));
  const arriveDistance = Math.max(0, Number(opts.arriveDistance ?? opts.arriveDist ?? 4));
  const sweepStepDx = Math.max(80, Number(opts.sweepStepDx ?? (isAlignFirst ? 480 : 380)));
  const tickSec = opts.tickMs !== undefined
    ? Math.max(0.005, Number(opts.tickMs) / 1000)
    : Math.max(0.02, Number(opts.tickSec ?? (isAlignFirst ? 0.05 : 0.1)));
  const distanceIntervalMs = Math.max(300, Number(opts.distanceIntervalMs ?? 1500));
  const climbCheckIntervalMs = Math.max(300, Number(opts.climbCheckIntervalMs ?? 1500));
  const guideIntervalMs = opts.guideIntervalMs !== undefined ? Math.max(0, Number(opts.guideIntervalMs)) : 100;
  const turnOnlyAngleDeg = Math.max(15, Math.min(110, Number(opts.turnOnlyAngleDeg ?? 35)));
  const alignResumeDeg = Math.max(6, Math.min(turnOnlyAngleDeg - 4, Number(opts.alignResumeDeg ?? 18)));
  const alignPulseMs = Math.max(40, Math.min(350, Number(opts.alignPulseMs ?? 175)));
  const alignSettleMs = Math.max(0, Math.min(250, Number(opts.alignSettleMs ?? 80)));
  const stuckThreshold = Math.max(1, Number(opts.stuckThreshold ?? 2));
  const maxDetours = Math.max(0, Number(opts.maxDetours ?? (isAlignFirst ? 0 : 12)));
  const useForwardProbe = (opts.useForwardProbe !== undefined ? Boolean(opts.useForwardProbe) : !isAlignFirst)
    && Boolean(sdk.vision && typeof sdk.vision.forwardProbe === 'function');
  const probeSlot = String(opts.probeSlot || 'nav_beacon_fp');
  const allowVault = (opts.allowVault !== undefined ? Boolean(opts.allowVault) : !isAlignFirst) && Boolean(jumpKey);
  // Single jump by default: rapid double-SPACE in 3D ARPGs often deploys gliders / aerial hover transformations!
  const vaultDoubleTap = Boolean(opts.vaultDoubleTap);
  const fixedFullTurnPx = opts.fullTurnPx !== undefined ? Math.max(600, Number(opts.fullTurnPx)) : null;
  const edgePinMarginPx = Math.max(40, Number(opts.edgePinMarginPx ?? 120));

  const readDistance = typeof opts.readDistance === 'function' ? opts.readDistance : null;
  const readMinimapGuide = typeof opts.readMinimapGuide === 'function' ? opts.readMinimapGuide : null;
  const checkClimbing = typeof opts.checkClimbing === 'function' ? opts.checkClimbing : null;
  const checkInterrupt = typeof opts.checkInterrupt === 'function' ? opts.checkInterrupt : null;
  const onDetour = typeof opts.onDetour === 'function' ? opts.onDetour : null;
  const onUnstuck = typeof opts.onUnstuck === 'function' ? opts.onUnstuck : null;

  // GAP-83: Zero-config persistent yaw & heading-model auto-calibration (eliminates manual pxPerDeg / game settings dependence)
  const autoCalCfg = opts.autoCalibrateYaw === true
    ? {}
    : (opts.autoCalibrateYaw && typeof opts.autoCalibrateYaw === 'object' ? opts.autoCalibrateYaw : null);
  let resolvedCalProfile = null;
  const calProfileKey = sanitizeProfileKey(opts.calibrationKey || autoCalCfg?.key || autoCalCfg?.calibrationKey || '');
  if (autoCalCfg && readMinimapGuide) {
    resolvedCalProfile = await ensureYawCalibration(sdk, {
      key: calProfileKey || 'default',
      force: Boolean(opts.forceRecalibrateYaw || autoCalCfg.force),
      maxAgeHours: autoCalCfg.maxAgeHours,
      testDx: autoCalCfg.testDx,
      samples: autoCalCfg.samples,
      forwardKey,
      fallbackPxPerDeg: opts.pxPerDeg ?? 6.5,
      getHeading: autoCalCfg.getHeading || (async () => {
        const g = await readMinimapGuide({ tick: 0, calibrating: true }).catch(() => null);
        return (g && g.headingValid !== false && Number.isFinite(Number(g.playerHeadingDeg))) ? Number(g.playerHeadingDeg) : NaN;
      }),
    });
  }
  const initPxPerDeg = (resolvedCalProfile && Number.isFinite(Number(resolvedCalProfile.pxPerDeg)))
    ? Number(resolvedCalProfile.pxPerDeg)
    : pxPerDeg;
  const initHeadingModel = opts.headingModel
    ?? ((resolvedCalProfile && resolvedCalProfile.headingModel && resolvedCalProfile.headingModel !== 'auto') ? resolvedCalProfile.headingModel : 'auto');
  const initBodyLagTauMs = opts.bodyLagTauMs ?? resolvedCalProfile?.bodyLagTauMs;
  // GAP-80 / GAP-84 / DEBT-07: decoupled 3-mode hysteresis arbiter (solid / plan / beacon)
  const readLocalPlan = typeof opts.readLocalPlan === 'function' ? opts.readLocalPlan : null;
  const plannerCfg = (opts.minimapPlanner && typeof opts.minimapPlanner === 'object') ? opts.minimapPlanner : null;
  const planIntervalMs = Math.max(150, Number(opts.planIntervalMs ?? 450));
  const planMinDist = Math.max(0, Number(opts.planMinDist ?? 10));
  let lastPlanAt = 0;
  let cachedPlan = null;
  const arbiter = createNavigationModeArbiter({
    closeDistThreshold,
    planMinDist,
    centerX,
    edgePinMarginPx,
    solidHoldMs: 1800,
    planHoldMs: 2200,
  });

  const distFilter = createOutlierFilter({
    maxStepDelta: Number(opts.maxDistDelta ?? 35),
    confirmStreak: Number(opts.confirmDistStreak ?? 2),
    agreeTolerance: Number(opts.distAgreeTolerance ?? 15),
    minValue: 0,
    maxValue: 99999,
  });

  let wDown = false;
  let sprintDown = false;
  let missCount = 0;
  let lastBeaconSign = 1; // +1 right, -1 left: remembers last seen 3D beacon side so search sweeps NEVER turn away from it!
  let noWalkTicks = 0;    // consecutive ticks unable to advance forward -> prevents infinite stationary limit cycles!
  let flowStallTicks = 0;
  let stuckCount = 0;
  let detourCount = 0;
  let detoursSinceProgress = 0;
  let distAtLastDetour = Infinity;
  let vaultCount = 0;
  let vaultsSinceProgress = 0;
  let roadLaneChanges = 0;
  let wallFollowCount = 0;
  let climbFollowsSinceProgress = 0;
  let lastVaultAt = 0;
  let lastDistCheckAt = 0;
  let lastClimbCheckAt = 0;
  let lastGuideCheckAt = 0;
  let cachedGuide = null;
  let lastPathType = 'none';
  let lastGuideCtePx = 0;
  let lastGuideBearingDeg = 0;
  let lastGuideDeg = null;
  let frozenGuideTicks = 0;
  let guideCooldownTicks = 0;
  let lastAlignStartH = null;
  let lastAlignDx = 0;
  let alignStuckStreak = 0;
  let alignConsecutiveTicks = 0;
  let climbStreak = 0;
  // GAP-79: Camera-led heading estimator. The controlled yaw (camera) responds instantly to mouse deltas while the
  // observed minimap arrow (body) only follows it while moving. All yaw math (alignment, PD, 90/180deg turns,
  // 360deg scans) uses the estimator's controlled yaw + online-calibrated pxPerDeg instead of the lagged arrow.
  const est = (opts.headingEstimator && typeof opts.headingEstimator.observe === 'function')
    ? opts.headingEstimator
    : createHeadingEstimator({
      pxPerDeg: initPxPerDeg,
      headingModel: initHeadingModel,
      bodyLagTauMs: initBodyLagTauMs,
      calibrate: opts.calibrateYaw !== false,
      onWarn: (m) => sdk.log?.(m),
    });
  const ppd = () => est.pxPerDeg;
  const fullTurnPx = () => fixedFullTurnPx ?? Math.round(ppd() * 360);
  const turnCam = async (dx, o2 = {}) => {
    const px = Math.round(Number(dx) || 0);
    if (px === 0) return;
    await sdk.moveRelative(px, 0, o2);
    est.recordTurn(px);
  };
  const turnDeg = (deg, o2 = {}) => turnCam(Math.round(Number(deg) * ppd()), o2);
  const scanCorridor = () => scanOpenCorridor(sdk, { steps: 6, fullTurnPx: fullTurnPx(), probeSlot, onTurn: (dx) => est.recordTurn(dx) });
  // Unified 10Hz Path-Steering Kernel (consolidated from RouteFollower: PD + stop-before-turn + corner slowdown)
  const roadSteerer = createPathSteerer({
    pxPerDeg: initPxPerDeg,
    onlineCalibrate: false,
    kp: Number(opts.roadKp ?? 0.62),
    kd: Number(opts.roadKd ?? 0.12),
    maxTurnStepPx: maxStepDx,
    maxAlignStepPx: Math.max(maxStepDx, Math.round(initPxPerDeg * 92)),
    turnOnlyAngleDeg,
    alignResumeDeg,
    deadzoneDeg: Number(opts.roadDeadzoneDeg ?? 4),
    sprintMaxDeg: Number(opts.roadSprintMaxDeg ?? 14),
    cornerSlowdownDeg: Number(opts.cornerSlowdownDeg ?? 26),
    maxSprintCtePx: Number(opts.maxSprintCtePx ?? 8),
  });
  let solidRoadTicks = 0;
  let lastProgressAt = Date.now();
  let movingMsSinceProgress = 0;
  let lastTickAt = Date.now();
  let bestDist = Infinity;
  let prevErrX = 0;
  // IBVS (Image-Based Visual Servoing) online screen-Jacobian estimator:
  // measures real `mouseDx / (prevBeaconX - curBeaconX)` during stationary turns so 3D screen-beacon
  // alignment adapts automatically to ANY mouse sensitivity / DPI / FOV without manual pxPerDeg tuning!
  let screenGainPxPerScreenPx = null;
  let screenGainSamples = 0;
  let lastStationaryBeaconTurn = null;
  const effectiveSweepStepDx = () => {
    if (screenGainPxPerScreenPx !== null) {
      const impliedPpd = Math.max(2, Math.min(40, screenGainPxPerScreenPx * (Math.max(200, centerX) / 39)));
      return Math.max(120, Math.min(900, Math.round(impliedPpd * 42)));
    }
    return sweepStepDx;
  };
  let lastOpenness = { left: 0.5, center: 0.5, right: 0.5, top: 0.5 };
  let wallContourSign = 1; // +1 right-hand wall follow, -1 left-hand wall follow
  let wallContourSeeded = false;
  let sameSideContourCount = 0;
  let falseOpeningStreak = 0;
  let ticks = 0;
  let reason = 'timeout';
  let interruptPayload = null;
  let ascendDown = false;
  let ascendTicks = 0;
  let overheadGlideTicks = 0;
  let overheadGlideStartAt = 0;
  let lastCruiseAscendAt = 0;
  let lastBeacon = null;
  const startMs = Date.now();

  const releaseAll = async () => {
    if (ascendDown && ascendKey) {
      await sdk.key(ascendKey, { mode: 'up' }).catch(() => {});
      ascendDown = false;
    }
    if (sprintDown && sprintKey) {
      await sdk.key(sprintKey, { mode: 'up' }).catch(() => {});
      sprintDown = false;
    }
    if (wDown) {
      await sdk.key(forwardKey, { mode: 'up' }).catch(() => {});
      wDown = false;
    }
    est.setMoving(false);
  };

  const pressForward = async () => {
    if (!wDown) {
      await sdk.key(forwardKey, { mode: 'down' });
      wDown = true;
    }
    est.setMoving(true);
  };

  /**
   * Tier 1: Non-disruptive Vault/Jump while maintaining forward motion & beacon lock.
   */
  const tryVaultObstacle = async () => {
    vaultCount += 1;
    vaultsSinceProgress += 1;
    lastVaultAt = Date.now();
    const ok = await tryVaultLowObstacle(sdk, {
      jumpKey,
      vaultDoubleTap,
      useForwardProbe,
      probeSlot,
      pressForward,
      vaultCount,
    });
    if (ok) {
      flowStallTicks = 0;
      stuckCount = 0;
    }
    return ok;
  };

  /**
   * Tier 3: Committed Bug2 Wall-Following contour (delegated to nav/wall-follower.js).
   */
  const executeWallFollow = async (contourSign, curDist, onSolidRoad = false) => {
    wallFollowCount += 1;
    return executeBug2WallFollow(sdk, {
      contourSign,
      curDist,
      onSolidRoad,
      wallFollowCount,
      closeDistThreshold,
      falseOpeningStreak,
      pxPerDeg: ppd(),
      dropClimbKey,
      backKey,
      strafeLeftKey,
      strafeRightKey,
      jumpKey,
      sprintKey,
      allowVault,
      useForwardProbe,
      probeSlot,
      checkClimbing,
      checkInterrupt,
      readMinimapGuide,
      readDistance,
      distFilter,
      getTicks: () => ticks,
      getElapsedSec: () => (Date.now() - startMs) / 1000,
      getWDown: () => wDown,
      getSprintDown: () => sprintDown,
      setSprintDown: (v) => { sprintDown = v; },
      onOpenness: (op) => { lastOpenness = op; },
      releaseAll,
      pressForward,
      turnCam,
      turnDeg,
      scanCorridor,
    });
  };

  const applyDistUpdate = (upd, prevDist) => {
    if (!upd || !upd.accepted) return false;
    if (upd.reason === 'confirmed_jump') {
      // Initial OCR spike corrected (e.g. 2m -> 285m) or teleported: re-anchor baseline!
      bestDist = upd.value;
      distAtLastDetour = Infinity;
      lastProgressAt = Date.now();
      movingMsSinceProgress = 0;
      stuckCount = 0;
      vaultsSinceProgress = 0;
      detoursSinceProgress = 0;
      climbFollowsSinceProgress = 0;
      sameSideContourCount = 0;
      falseOpeningStreak = 0;
    } else if (upd.value < bestDist - 3) {
      if (upd.value <= distAtLastDetour - 15) detoursSinceProgress = 0;
      bestDist = upd.value;
      lastProgressAt = Date.now();
      movingMsSinceProgress = 0;
      stuckCount = 0;
      vaultsSinceProgress = 0;
      climbFollowsSinceProgress = 0;
      sameSideContourCount = 0;
      falseOpeningStreak = 0;
      roadLaneChanges = 0;
    } else if (prevDist !== null && upd.value < prevDist - 2) {
      // Actively closing distance again after a detour
      if (upd.value <= distAtLastDetour - 15) detoursSinceProgress = 0;
      lastProgressAt = Date.now();
      movingMsSinceProgress = 0;
      stuckCount = 0;
    } else if (prevDist !== null && wDown && upd.value >= prevDist - 1.5) {
      stuckCount += 1;
    }
    return arriveDistance > 0 && upd.value <= arriveDistance;
  };

  if (useForwardProbe) {
    await sdk.vision.forwardProbe({ slot: probeSlot, reset: true }).catch(() => null);
  }

  try {
    if (ascendKey && initialAscendMs > 0) {
      await sdk.key(ascendKey, { mode: 'down' });
      ascendDown = true;
      await sdk.sleep(initialAscendMs / 1000);
      await sdk.key(ascendKey, { mode: 'up' });
      ascendDown = false;
      ascendTicks += 1;
      lastCruiseAscendAt = Date.now();
    }
    for (;;) {
      if (typeof sdk.checkStop === 'function') sdk.checkStop();
      const curDist = distFilter.value;
      const effMaxSec = (curDist !== null && curDist <= closeDistThreshold)
        ? (maxDurationSec + closeGraceSec)
        : maxDurationSec;
      const elapsedSec = (Date.now() - startMs) / 1000;
      if (elapsedSec >= effMaxSec) {
        reason = 'timeout';
        break;
      }
      ticks += 1;
      const nowMs = Date.now();
      if (wDown) movingMsSinceProgress += Math.min(2000, Math.max(0, nowMs - lastTickAt));
      lastTickAt = nowMs;

      if (checkInterrupt) {
        const intr = await checkInterrupt({ tick: ticks, elapsedSec, distance: curDist, wDown, beacon: lastBeacon });
        if (intr && intr.stop) {
          reason = String(intr.reason || 'interrupted');
          interruptPayload = intr;
          break;
        }
      }

      // 1) Forward optical-flow + openness sensing (fast, ~8-15ms)
      let fp = null;
      if (useForwardProbe) {
        fp = await sdk.vision.forwardProbe({ slot: probeSlot }).catch(() => null);
        if (fp && fp.openness) lastOpenness = fp.openness;
        if (wDown && fp && fp.hasPrev && fp.stalledByFlow) {
          flowStallTicks += 1;
          est.setStalled?.(true);
        } else if ((curDist !== null && curDist <= 12) || movingMsSinceProgress >= 2500) {
          // Freeze online body-arrow pxPerDeg self-calibration when close-range indoors or making no distance progress
          // (idle character/wing animations can produce fake optical flow while physically blocked against furniture!)
          if (fp && fp.hasPrev && !fp.stalledByFlow) flowStallTicks = 0;
          est.setStalled?.(true);
        } else if (fp && fp.hasPrev && !fp.stalledByFlow) {
          flowStallTicks = 0;
          est.setStalled?.(false);
        }
      }

      // 2) Distance progress check
      if (readDistance && (Date.now() - lastDistCheckAt) >= distanceIntervalMs) {
        lastDistCheckAt = Date.now();
        const prevDist = distFilter.value;
        const rawD = await readDistance({ tick: ticks, elapsedSec, prevDist });
        if (rawD !== null && rawD !== undefined && Number.isFinite(Number(rawD))) {
          const upd = distFilter.update(Number(rawD));
          if (applyDistUpdate(upd, prevDist)) {
            reason = 'arrived_distance';
            break;
          }
        }
      }

      // 3) Throttled unintended wall-climbing check (never run OCR every tick!)
      let climbingWall = false;
      if (checkClimbing && (Date.now() - lastClimbCheckAt) >= climbCheckIntervalMs) {
        lastClimbCheckAt = Date.now();
        const rawClimb = Boolean(await checkClimbing().catch(() => false));
        if (rawClimb) {
          est.setStalled?.(true);
          climbStreak += 1;
          // Within destination neighborhood (<= 45m), OR whenever off-road (`lastPathType !== 'solid'`, i.e. city blocks /
          // dashed ray where vertical facades are skyscrapers/storefronts rather than highway retaining walls):
          // drop IMMEDIATELY so we never climb onto a 2nd-floor balcony or AC unit!
          const isBuildingZone = (curDist !== null && curDist <= Math.max(45, closeDistThreshold)) || (lastPathType === 'dashed');
          if (isBuildingZone || climbStreak >= 3) {
            climbingWall = true;
            climbStreak = 0;
          } else {
            sdk.log?.(`[Nav] 远距攀爬低墙/挡土墙中 (${climbStreak}/2)，允许顺势翻上路面...`);
            await pressForward();
            if (allowVault) await sdk.key(jumpKey, { mode: 'press', hold: 0.08 });
          }
        } else {
          climbStreak = 0;
        }
      }

      // 4) Tiered Obstacle Recovery Ladder — ONLY count motion stalls while actually moving forward!
      // Featureless open terrain guard (sand beaches, snowfields, smooth plazas): low center optical flow in 4 ticks (~0.35s)
      // ONLY indicates an immediate wall collision when the front horizon is actually occluded (`centerOccluded` or openness < 0.35);
      // when the front horizon is wide open, require sustained stall or lack of distance progress instead of phantom Bug2 turns on open sand!
      const frontPhysicallyBlocked = !fp || Boolean(fp.centerOccluded) || Number(fp.openness?.center ?? 0) < 0.35;
      const flowStallLimit = frontPhysicallyBlocked ? 4 : 18;
      const stallLimitMs = (curDist !== null && curDist <= closeDistThreshold) ? 6500 : 11000;
      const stalledNow = climbingWall
        || (wDown && flowStallTicks >= flowStallLimit)
        || ((wDown || alignStuckStreak >= 2 || alignConsecutiveTicks >= 8) && stuckCount >= stuckThreshold)
        || (wDown && bestDist < Infinity && movingMsSinceProgress >= stallLimitMs);

      // Guard: on an open solid road (center NOT occluded & flow NOT stalled), never fire Bug2 wall-follow
      // into buildings/planters merely because the road curves away from straight-line distance (e.g. U-turn / overpass)!
      const openHighwayCruising = Boolean(
        lastPathType === 'solid'
        && (curDist === null || curDist > closeDistThreshold)
        && !climbingWall
        && fp && !fp.centerOccluded && !fp.stalledByFlow
        && Number(fp.openness?.center ?? 0) >= 0.38
        && flowStallTicks < 3
        && alignStuckStreak < 2
        && alignConsecutiveTicks < 8,
      );

      if (stalledNow && openHighwayCruising) {
        stuckCount = 0;
        movingMsSinceProgress = 0;
        lastProgressAt = Date.now();
      } else if (stalledNow) {
        const onSolidRoadNow = (lastPathType === 'solid') && (curDist === null || curDist > closeDistThreshold);
        // Immediate climb recovery: if clinging to a vertical building wall, drop off FIRST!
        // 1) If target is BEHIND us (|bearing| >= 115°), turn 180° directly away from the wall;
        // 2) If repeated climbs happen with no progress (3-sided dead-end courtyard/alcove!), run a full 360°
        //    visual openness exit scan + sustained escape sprint out of the alcove;
        // 3) Otherwise execute Bug2 sideways wall-follow to round the building / find the door.
        if (climbingWall && dropClimbKey) {
          climbFollowsSinceProgress += 1;
          sdk.log?.(`[Nav] 检测到意外爬墙(#${climbFollowsSinceProgress})，立即按 ${dropClimbKey.toUpperCase()} 松手落地！`);
          await releaseAll();
          await sdk.key(dropClimbKey, { after: 0.85 });
          // GAP-84: If already climbed multiple times without progress (e.g. trapped on a high-rise balcony / roof!),
          // check external `onUnstuck` (map teleport!) BEFORE looping another futile street turn on a rooftop!
          if (onUnstuck && climbFollowsSinceProgress >= 3) {
            const uRes = await onUnstuck({ detourCount, detoursSinceProgress: Math.max(detoursSinceProgress, climbFollowsSinceProgress), climbFollowsSinceProgress, distance: distFilter.value, wallFollowCount });
            if (uRes && uRes.stop) {
              reason = String(uRes.reason || 'unstuck_stop');
              break;
            }
            if (uRes && uRes.handled) {
              est.reset({ keepCalibration: true });
              stuckCount = 0;
              flowStallTicks = 0;
              vaultsSinceProgress = 0;
              detoursSinceProgress = 0;
              climbFollowsSinceProgress = 0;
              distAtLastDetour = Infinity;
              bestDist = Infinity;
              distFilter.reset(null);
              cachedGuide = null;
              cachedPlan = null;
              arbiter.reset();
              lastGuideCheckAt = 0;
              lastPlanAt = 0;
              movingMsSinceProgress = 0;
              lastProgressAt = Date.now();
              continue;
            }
          }
          // GAP-80: On the FIRST 2 climbs (street-level facade), if minimap occupancy A* sees an explicit street route out,
          // turn directly to that street bearing (unless on sparse unmapped natural terrain like a beach/cliff where A* would pull back into the cliff!);
          if (climbFollowsSinceProgress <= 2 && (curDist === null || curDist > closeDistThreshold) && est.known && (plannerCfg || readLocalPlan)) {
            const gBrg = (!onSolidRoadNow && Number.isFinite(arbiter.getState().lastTrueTargetWorldBearing))
              ? arbiter.getState().lastTrueTargetWorldBearing
              : (Number.isFinite(Number(cachedGuide?.worldBearing)) ? Number(cachedGuide.worldBearing) : 0);
            let escPlan = cachedPlan;
            if (!escPlan || !escPlan.found) {
              escPlan = plannerCfg
                ? await planMinimapPath(sdk, { ...plannerCfg, goal: { bearingDeg: gBrg } }).catch(() => null)
                : null;
            }
            const escBrg = Number(escPlan?.bearingDeg);
            const sparseTerrainPull = escPlan && Number(escPlan.walkableRatio ?? 1) < 0.22 && Number.isFinite(escBrg) && Math.abs(angleDiffDeg(escBrg, gBrg)) >= 55;
            const chosenEscBrg = sparseTerrainPull ? gBrg : (escPlan && escPlan.found && Number.isFinite(escBrg) ? escBrg : NaN);
            if (Number.isFinite(chosenEscBrg)) {
              const turnToStreet = est.turnPxTo(chosenEscBrg);
              sdk.log?.(`[Nav] 爬墙落地后按${sparseTerrainPull ? '开阔目标方位' : '小地图 A* 通路'} (${Math.round(chosenEscBrg)}°) 直接转身撤离墙面！`);
              if (typeof sdk.holdKey === 'function') await sdk.holdKey(backKey, 350);
              if (Math.abs(turnToStreet) >= 2) await turnCam(turnToStreet, { duration: 0.14, steps: 5 });
              await pressForward();
              await sdk.sleep(1.3);
              await releaseAll();
              cachedGuide = null;
              cachedPlan = null;
              arbiter.reset();
              lastGuideCheckAt = 0;
              lastPlanAt = 0;
              stuckCount = 0;
              flowStallTicks = 0;
              movingMsSinceProgress = 0;
              lastProgressAt = Date.now();
              continue;
            }
          }
          const roadBear = Number.isFinite(Number(cachedGuide?.bearingDeg)) ? Number(cachedGuide.bearingDeg) : lastGuideBearingDeg;
          const calPx = ppd();
          if (Math.abs(roadBear) >= 115 && (curDist === null || curDist > closeDistThreshold)) {
            sdk.log?.(`[Nav] 爬墙时目标在身后 (偏差=${Math.round(roadBear)}°)，直接 180° 转身离墙！`);
            await turnCam(Math.round((roadBear >= 0 ? 1 : -1) * calPx * Math.min(175, Math.abs(roadBear))), { duration: 0.16, steps: 6 });
            await pressForward();
            await sdk.sleep(1.2);
            await releaseAll();
            cachedGuide = null;
            lastGuideCheckAt = 0;
            stuckCount = 0;
            flowStallTicks = 0;
            movingMsSinceProgress = 0;
            lastProgressAt = Date.now();
            continue;
          }
          if (climbFollowsSinceProgress >= 2 && climbFollowsSinceProgress % 2 === 0 && (curDist === null || curDist > closeDistThreshold)) {
            // 3-sided dead-end alcove escape: textured shutters/blinds can fool edge-density openness scans,
            // so deterministically rotate OUT the rear hemisphere (+145° -> -145° -> +180°) away from the
            // blocking wall and sprint 2.5s cleanly back onto the open city street!
            const escapeAngles = [145, -145, 180];
            const escDeg = escapeAngles[(Math.floor(climbFollowsSinceProgress / 2) - 1) % escapeAngles.length];
            sdk.log?.(`[Nav] 连续无进度爬墙（三面围墙死胡同），定向转身 ${escDeg > 0 ? '+' : ''}${escDeg}° 并长距冲刺撤出死胡同！`);
            if (typeof sdk.holdKey === 'function') await sdk.holdKey(backKey, 500);
            await turnCam(Math.round(Math.sign(escDeg) * calPx * Math.abs(escDeg)), { duration: 0.16, steps: 6 });
            await pressForward();
            if (sprintKey) await sdk.key(sprintKey, { mode: 'down' }).catch(() => {});
            await sdk.sleep(2.5);
            if (sprintKey) await sdk.key(sprintKey, { mode: 'up' }).catch(() => {});
            await releaseAll();
            cachedGuide = null;
            lastGuideCheckAt = 0;
            stuckCount = 0;
            flowStallTicks = 0;
            movingMsSinceProgress = 0;
            lastProgressAt = Date.now();
            continue;
          }
          const roadCte = Number(cachedGuide?.ctePx ?? lastGuideCtePx ?? 0);
          if (onSolidRoadNow && sameSideContourCount < 2 && (Math.abs(roadBear) >= 25 || Math.abs(roadCte) >= 8)) {
            // Pull back toward the open road direction instead of turning further into the adjacent building wall!
            wallContourSign = Math.abs(roadBear) >= 25 ? (roadBear < 0 ? -1 : 1) : (roadCte < 0 ? 1 : -1);
            wallContourSeeded = true;
            falseOpeningStreak = 0;
          } else if (!wallContourSeeded) {
            wallContourSign = (lastOpenness.right >= lastOpenness.left) ? 1 : -1;
            wallContourSeeded = true;
          } else if (sameSideContourCount >= 2) {
            wallContourSign = -wallContourSign;
            sameSideContourCount = 0;
            falseOpeningStreak = 0;
          }
          sameSideContourCount += 1;
          const distBeforeWf = distFilter.value;
          const wf = await executeWallFollow(wallContourSign, distBeforeWf, onSolidRoadNow);
          if (wf.stop) {
            reason = wf.reason;
            interruptPayload = wf.interrupt || null;
            break;
          }
          if (wf.foundOpening) falseOpeningStreak += 1;
          else falseOpeningStreak = 0;
          if (wf.strafeSlide) {
            // Bidirectional expanding storefront door scan: alternate left/right while keeping expanding width!
            wallContourSign = -wallContourSign;
          } else if (wf.hitDeadEnd || (distBeforeWf !== null && distBeforeWf <= closeDistThreshold && distFilter.value !== null && distFilter.value > distBeforeWf + 3)) {
            wallContourSign = -wallContourSign;
            sameSideContourCount = 0;
            falseOpeningStreak = 0;
          }
          stuckCount = 0;
          flowStallTicks = 0;
          movingMsSinceProgress = 0;
          lastProgressAt = Date.now();
          continue;
        }
        // Tier 1: Try instant Vault/Jump FIRST when off-road / dashed / rejoining from park/sidewalk
        // (SKIP only when ALREADY physically ON the solid highway, !offRoad, so we never vault over highway guardrails, and skip within 14m of building facades!)
        const onHighwayCenter = onSolidRoadNow && !Boolean(cachedGuide?.offRoad);
        const canVaultNow = allowVault
          && !climbingWall
          && !onHighwayCenter
          && vaultsSinceProgress < 2
          && (Date.now() - lastVaultAt) >= 3500
          && (curDist === null || curDist > 14);
        if (canVaultNow) {
          const vaulted = await tryVaultObstacle();
          if (vaulted) continue;
        }

        // Tier 1.5: Solid-Road Rejoin & Lane-Change Avoidance:
        // When off-road beside a solid highway (`offRoad=true` or `|ctePx|>=10`, e.g. teleported into a fenced booth/sidewalk),
        // turn camera directly toward the highway rejoin bearing (`rejoinBearingDeg` / `worldBearing`) instead of strafing deeper into the building!
        if (onSolidRoadNow && !climbingWall && roadLaneChanges < 2) {
          roadLaneChanges += 1;
          const roadCte = Number(cachedGuide?.ctePx || 0);
          const isOffHighway = Boolean(cachedGuide?.offRoad) || Math.abs(roadCte) >= 10;
        if (isOffHighway && est.known && Number.isFinite(Number(cachedGuide?.rejoinBearingDeg ?? cachedGuide?.worldBearing))) {
          // Aim halfway between the closest road seed (`rejoinBearingDeg`) and the forward road (`worldBearing`)
          // so we approach the highway obliquely (~45°) and vault cleanly onto the asphalt instead of colliding head-on into trees!
          const rawRejoin = Number(cachedGuide.rejoinBearingDeg ?? cachedGuide.worldBearing);
          const fwdBrg = Number.isFinite(Number(cachedGuide?.worldBearing)) ? Number(cachedGuide.worldBearing) : rawRejoin;
          const blendBrg = ((rawRejoin + angleDiffDeg(rawRejoin, fwdBrg) * 0.42) % 360 + 360) % 360;
          const dxRejoin = est.turnPxTo(blendBrg);
          sdk.log?.(`[Nav] 路侧障碍/护栏外回归主路 #${roadLaneChanges} (CTE=${roadCte}px -> 斜切上路 ${Math.round(blendBrg)}°)`);
          await releaseAll();
          if (typeof sdk.holdKey === 'function') await sdk.holdKey(backKey, 280);
          if (Math.abs(dxRejoin) >= 2) await turnCam(dxRejoin, { duration: 0.12, steps: 5 });
          await pressForward();
          if (allowVault) {
            await sdk.sleep(0.18);
            await sdk.key(jumpKey, { mode: 'press', hold: 0.08 });
            if (vaultDoubleTap) {
              await sdk.sleep(0.22);
              await sdk.key(jumpKey, { mode: 'press', hold: 0.08 });
            }
          }
          await sdk.sleep(0.55);
          await releaseAll();
          } else {
            const prefRight = Math.abs(roadCte) >= 6 ? (roadCte < 0) : (lastOpenness.right >= lastOpenness.left);
            const goRight = (Math.abs(roadCte) >= 6 || roadLaneChanges % 2 === 1) ? prefRight : !prefRight;
            const sKey = goRight ? strafeRightKey : strafeLeftKey;
            sdk.log?.(`[Nav] 道路障碍变道避让 #${roadLaneChanges} (${goRight ? '右' : '左'}移回中心线并保持道路航向)`);
            await releaseAll();
            if (typeof sdk.holdKey === 'function') {
              await sdk.holdKey(backKey, 240);
            } else {
              await sdk.key(backKey, { mode: 'down' });
              await sdk.sleep(0.24);
              await sdk.key(backKey, { mode: 'up' });
            }
            await sdk.key(sKey, { mode: 'down' });
            await pressForward();
            await sdk.sleep(0.68);
            await sdk.key(sKey, { mode: 'up' });
          }
          stuckCount = 0;
          flowStallTicks = 0;
          movingMsSinceProgress = 0;
          lastProgressAt = Date.now();
          continue;
        }

        // Tier 4: External unstuck hook (e.g. map teleport / re-track) ONLY when repeatedly trapped without net progress
        detourCount += 1;
        detoursSinceProgress += 1;
        if (distFilter.value !== null && Number.isFinite(distFilter.value)) {
          if (detoursSinceProgress === 1 || distFilter.value < distAtLastDetour) {
            distAtLastDetour = distFilter.value;
          }
        }
        if (onUnstuck && detoursSinceProgress >= 3 && detoursSinceProgress % 2 === 1) {
          await releaseAll();
          const uRes = await onUnstuck({ detourCount, detoursSinceProgress, distance: distFilter.value, wallFollowCount });
          if (uRes && uRes.stop) {
            reason = String(uRes.reason || 'unstuck_stop');
            break;
          }
          if (uRes && uRes.handled) {
            est.reset({ keepCalibration: true });
            stuckCount = 0;
            flowStallTicks = 0;
            vaultsSinceProgress = 0;
            detoursSinceProgress = 0;
            distAtLastDetour = Infinity;
            bestDist = Infinity;
            distFilter.reset(null);
            cachedGuide = null;
            cachedPlan = null;
            solidCommitUntil = 0;
            lastSolidWorldBearing = NaN;
            planCommitUntil = 0;
            lastGuideCheckAt = 0;
            lastPlanAt = 0;
            movingMsSinceProgress = 0;
            lastProgressAt = Date.now();
            continue;
          }
        }

        if (detoursSinceProgress <= maxDetours) {
          if (onDetour) {
            await releaseAll();
            const dirSign = (lastOpenness.right >= lastOpenness.left) ? 1 : -1;
            const handled = await onDetour({ detourCount, dirSign, distance: distFilter.value, openness: lastOpenness });
            if (handled && handled.stop) {
              reason = String(handled.reason || 'detour_stop');
              break;
            }
          } else if (fp && fp.centerOccluded && lastOpenness.left < 0.32 && lastOpenness.right < 0.32) {
            // Tier 2: Confined room! Scan 360° for the actual doorway / exit corridor!
            await releaseAll();
            sdk.log?.('[Nav] 检测到狭小封闭空间（左/中/右均受遮挡），启动 360° 视觉出口/门洞扫描...');
            await scanCorridor();
            await pressForward();
            await sdk.sleep(0.65);
          } else {
            // Tier 3: True Committed Bug2 Wall-Following — stay committed to one side for up to 5 long sprint segments
            // until we round the building corner, and flip immediately on dead-end!
            const roadCte = Number(cachedGuide?.ctePx ?? lastGuideCtePx ?? 0);
            const roadBear = Number.isFinite(Number(cachedGuide?.bearingDeg)) ? Number(cachedGuide.bearingDeg) : lastGuideBearingDeg;
            const maxSameSide = (curDist !== null && curDist <= closeDistThreshold) ? 3 : 5;
            if (onSolidRoadNow && sameSideContourCount < 2 && (Math.abs(roadBear) >= 25 || Math.abs(roadCte) >= 8)) {
              wallContourSign = Math.abs(roadBear) >= 25 ? (roadBear < 0 ? -1 : 1) : (roadCte < 0 ? 1 : -1);
              wallContourSeeded = true;
              falseOpeningStreak = 0;
            } else if (!wallContourSeeded) {
              wallContourSign = (lastOpenness.right >= lastOpenness.left) ? 1 : -1;
              wallContourSeeded = true;
            } else if (sameSideContourCount >= maxSameSide) {
              wallContourSign = -wallContourSign;
              sameSideContourCount = 0;
              falseOpeningStreak = 0;
            }
            sameSideContourCount += 1;
            const distBeforeWf = distFilter.value;
            const wf = await executeWallFollow(wallContourSign, distBeforeWf, onSolidRoadNow);
            if (wf.stop) {
              reason = wf.reason;
              interruptPayload = wf.interrupt || null;
              break;
            }
            if (wf.foundOpening) falseOpeningStreak += 1;
            else falseOpeningStreak = 0;
            if (wf.strafeSlide) {
              // Bidirectional expanding storefront door scan: alternate left/right while keeping expanding width!
              wallContourSign = -wallContourSign;
            } else if (wf.hitDeadEnd || (distBeforeWf !== null && distBeforeWf <= closeDistThreshold && distFilter.value !== null && distFilter.value > distBeforeWf + 3)) {
              wallContourSign = -wallContourSign;
              sameSideContourCount = 0;
              falseOpeningStreak = 0;
            }
          }
          stuckCount = 0;
          flowStallTicks = 0;
          movingMsSinceProgress = 0;
          lastProgressAt = Date.now();
          continue;
        }
      }

      // 5) Dual-source heading acquisition (throttled minimap guide + fast 3D screen beacon)
      let freshGuide = false;
      if (readMinimapGuide && (Date.now() - lastGuideCheckAt) >= guideIntervalMs) {
        lastGuideCheckAt = Date.now();
        cachedGuide = await readMinimapGuide({ tick: ticks, elapsedSec, distance: distFilter.value }).catch(() => null);
        freshGuide = true;
      }
      const guide = cachedGuide;
      const beacon = await findBeacon({ tick: ticks, elapsedSec, distance: distFilter.value });
      const hasBeacon = Boolean(beacon && beacon.found !== false && Number.isFinite(Number(beacon.x)));

      // Support inline distance returned directly by findBeacon ({ found, x, y, dist / distance })
      if (hasBeacon) {
        const inlineDist = beacon.dist ?? beacon.distance;
        if (inlineDist !== null && inlineDist !== undefined && Number.isFinite(Number(inlineDist))) {
          const prevDist = distFilter.value;
          const upd = distFilter.update(Number(inlineDist));
          if (applyDistUpdate(upd, prevDist)) {
            reason = 'arrived_distance';
            break;
          }
        }
      }

      // Decision: 2-Layer Hierarchical City+Indoor Arbitration (GAP-77)
      // - Layer 0 (Macro Road Network): When minimap guide detects a continuous SOLID road (`pathType === 'solid'`)
      //   and target is beyond close-range (`curDist > closeDistThreshold`), Pure Pursuit strictly follows the road
      //   around skyscrapers, overpasses, and hairpin turns (with automatic corner slowdown and dead-reckoned heading).
      // - Layer 1 (Micro Off-Road / Doorway / Single-Door Room): When path becomes DASHED, absent, or close-range,
      //   seamlessly hand off to 3D screen beacon + Tier-1 Vault + Tier-2 360° Doorway Scan + Tier-3 Bug2 Wall-Follow.
      if (guideCooldownTicks > 0) guideCooldownTicks -= 1;

      const reportedHeading = Number.isFinite(Number(guide?.playerHeadingDeg)) ? Number(guide.playerHeadingDeg) : NaN;
      const reportedCameraHeading = (guide?.cameraConeFound && Number.isFinite(Number(guide?.cameraHeadingDeg)))
        ? Number(guide.cameraHeadingDeg)
        : NaN;
      if (freshGuide) {
        if (Number.isFinite(reportedCameraHeading)) {
          est.observeControlYaw(reportedCameraHeading, { weight: 0.78, calibrateFromCone: !flowStallTicks });
        }
        if (Number.isFinite(reportedHeading) && guide?.headingValid !== false) {
          est.observe(reportedHeading, { moving: wDown });
        }
      }
      roadSteerer.setPxPerDeg(ppd());

      const evalRes = arbiter.evaluateGuide({
        nowMs: Date.now(),
        guide,
        freshGuide,
        beacon,
        hasBeacon,
        curDist,
        fp,
        est,
        guideCooldownTicks,
        solidRoadTicks,
        prevNonSolidStreak: cachedPlan?._nonSolidStreak || 0,
      });
      const {
        guidePathType,
        rawSolidRoad,
        farEnoughForRoad,
        isSolidRoad,
        trueTargetWorldBearing,
        roadSnapDivergent,
        effSteerWorldBearing,
        guideDeg,
        guideCurvature,
        guideCtePx,
        nonSolidStreakNow,
        planEligible,
      } = evalRes;
      if (guide && guide.found) {
        lastPathType = guidePathType;
        if (Number.isFinite(guideCtePx)) lastGuideCtePx = guideCtePx;
        if (Number.isFinite(guideDeg)) lastGuideBearingDeg = guideDeg;
      }

      if (isSolidRoad && farEnoughForRoad && !Number.isFinite(guideDeg) && !est.known && (!fp || !fp.centerOccluded)) {
        await pressForward();
        await sdk.sleep(tickSec);
        continue;
      }

      if (planEligible && (readLocalPlan || plannerCfg) && (Date.now() - lastPlanAt) >= Math.max(650, planIntervalMs)) {
        lastPlanAt = Date.now();
        const prevSmoothedBrg = Number.isFinite(Number(cachedPlan?._smoothedBearingDeg)) ? Number(cachedPlan._smoothedBearingDeg) : null;
        const goalBearing = roadSnapDivergent
          ? trueTargetWorldBearing
          : (Number.isFinite(effSteerWorldBearing) ? effSteerWorldBearing : null);
        const goalEndpoint = (!roadSnapDivergent && guide && guide.found && Array.isArray(guide.waypoints) && guide.waypoints.length >= 2)
          ? guide.waypoints[guide.waypoints.length - 1]
          : null;
        try {
          if (readLocalPlan) {
            cachedPlan = await readLocalPlan({ tick: ticks, distance: curDist, goalBearingDeg: goalBearing, goalXY: goalEndpoint, yawDeg: est.yaw, guide });
          } else if (goalEndpoint && Number.isFinite(Number(goalEndpoint.x)) && Number.isFinite(Number(goalEndpoint.y))) {
            cachedPlan = await planMinimapPath(sdk, { ...plannerCfg, goal: { x: Number(goalEndpoint.x), y: Number(goalEndpoint.y) } });
          } else if (goalBearing !== null) {
            cachedPlan = await planMinimapPath(sdk, { ...plannerCfg, goal: { bearingDeg: goalBearing } });
          } else {
            cachedPlan = null;
          }
        } catch (e) {
          cachedPlan = null;
          sdk.log?.(`[Nav] 小地图局部规划失败：${e.message}`);
        }
        if (cachedPlan) {
          cachedPlan._nonSolidStreak = nonSolidStreakNow;
          cachedPlan._goalRefBearing = goalBearing;
          if (cachedPlan.found && Number.isFinite(Number(cachedPlan.bearingDeg))) {
            cachedPlan._smoothedBearingDeg = arbiter.smoothPlanBearing(prevSmoothedBrg, cachedPlan.bearingDeg);
            if (cachedPlan.directBlocked) arbiter.commitPlanDetour(Date.now());
          }
        }
      } else if (!planEligible) {
        cachedPlan = null;
      }

      const modeRes = arbiter.selectMode({
        evalRes,
        cachedPlan,
        est,
        hasBeacon,
        fp,
        guideCooldownTicks,
      });
      const { effPlanBrg, planDeg, usePlanSteering, useGuideSteering, modeChanged, planSteerTicks } = modeRes;
      if (usePlanSteering && cachedPlan?.directBlocked && (planSteerTicks === 1 || ticks % 25 === 0)) {
        sdk.log?.(`[Nav] 小地图避障规划：直线受阻，平滑绕行航向 ${Math.round(effPlanBrg)}° (直线 ${cachedPlan.directBearingDeg}°, 路长 ${cachedPlan.pathLengthPx}px)`);
      }
      if (modeChanged) {
        roadSteerer.reset();
        prevErrX = 0;
        alignConsecutiveTicks = 0;
      }

      if (useGuideSteering || usePlanSteering) {
        missCount = 0;
        const deg = usePlanSteering ? planDeg : guideDeg;
        if (isSolidRoad) solidRoadTicks += 1;
        if (guideCooldownTicks === 0) {
          const cmd = roadSteerer.step({
            deltaDeg: deg,
            curvatureDeg: guideCurvature,
            ctePx: guideCtePx,
            occluded: Boolean(fp && fp.centerOccluded),
          });

          // Damped stop-before-turn alignment: rotate 80% of estimated error (max 110deg per step) to completely eliminate overshoot/whiplash!
          if (cmd.alignOnly && alignConsecutiveTicks < 5) {
            alignConsecutiveTicks += 1;
            await releaseAll();
            const targetAlignBrg = usePlanSteering ? effPlanBrg : effSteerWorldBearing;
            const rawAlignDx = (est.known && Number.isFinite(targetAlignBrg))
              ? Math.round(est.turnPxTo(targetAlignBrg, { maxDeg: 115 }) * 0.82)
              : cmd.mouseDx;
            if (Math.abs(rawAlignDx) >= 4) await turnCam(rawAlignDx, { duration: 0.13, steps: 6 });
            if (alignSettleMs > 0) await sdk.sleep(alignSettleMs / 1000);
            if (alignConsecutiveTicks >= 4) {
              // repeated re-alignment without being able to drive -> count toward stuck detection
              movingMsSinceProgress += 300;
              stuckCount += 1;
            }
            cachedGuide = null;
            lastGuideCheckAt = 0;
            continue;
          }
          alignConsecutiveTicks = 0;
          lastAlignStartH = null;
          lastAlignDx = 0;
          alignStuckStreak = 0;

          // Aligned with road centerline -> smooth 10Hz closed-loop PD driving on the camera yaw + corner slowdown
          await pressForward();
          if (sprintKey) {
            const shouldRoadSprint = (isSolidRoad || usePlanSteering) && cmd.wantSprint;
            if (shouldRoadSprint && !sprintDown) {
              await sdk.key(sprintKey, { mode: 'down' }).catch(() => {});
              sprintDown = true;
            } else if (!shouldRoadSprint && sprintDown) {
              await sdk.key(sprintKey, { mode: 'up' }).catch(() => {});
              sprintDown = false;
            }
          }
          if (Math.abs(cmd.mouseDx) >= 2) {
            await turnCam(cmd.mouseDx, { duration: 0.04, steps: 2 });
          }
          await sdk.sleep(Math.min(tickSec, 0.08));
          continue;
        }
      } else {
        frozenGuideTicks = 0;
        lastGuideDeg = null;
        roadSteerer.reset();
      }

      if (!hasBeacon) {
        lastStationaryBeaconTurn = null;
        // GAP-117: Aerial Overhead-Drop Glide — when cruising high above a forward target and its 3D beacon
        // drops below the lower viewport edge (`dropBelowY`), hold straight forward (without stopping/360-sweeping)
        // for up to `overheadGlideSec` so `checkInterrupt` (e.g. minimap overlap) triggers smoothly overhead!
        const forwardCorridorHalfW = Math.max(walkMaxErrPx * 2.2, 320);
        const canOverheadGlide = Boolean(
          ascendKey
          && overheadGlideSec > 0
          && lastBeacon
          && lastBeacon.y !== null
          && lastBeacon.y >= dropBelowY
          && Math.abs(lastBeacon.x - centerX) <= forwardCorridorHalfW
        );
        if (canOverheadGlide) {
          if (!overheadGlideStartAt) overheadGlideStartAt = Date.now();
          if ((Date.now() - overheadGlideStartAt) < overheadGlideSec * 1000) {
            if (ascendDown) {
              await sdk.key(ascendKey, { mode: 'up' }).catch(() => {});
              ascendDown = false;
            }
            if (sprintDown && sprintKey) {
              await sdk.key(sprintKey, { mode: 'up' }).catch(() => {});
              sprintDown = false;
            }
            await pressForward();
            overheadGlideTicks += 1;
            await sdk.sleep(tickSec);
            continue;
          }
          // Glide window elapsed without interrupt -> clear lastBeacon.y so we fall back to search sweep
          overheadGlideStartAt = 0;
          lastBeacon = { ...lastBeacon, y: null };
        }
        missCount += 1;
        noWalkTicks += 1;
        if (noWalkTicks >= 32) {
          stuckCount += 1;
          noWalkTicks = 0;
        }
        if (missCount < (isAlignFirst ? 2 : 5) && wDown) {
          await sdk.sleep(tickSec);
          continue;
        }
        await releaseAll();
        // If surrounded/lost repeatedly in confined space, scan for doorway instead of blind spinning
        if (missCount === 6 && useForwardProbe && fp && fp.centerOccluded) {
          await scanCorridor();
          missCount = 0;
        } else {
          // GAP-84: Sweep toward the side where the 3D beacon was LAST seen (`lastBeaconSign`), NEVER blindly +right!
          await turnCam(lastBeaconSign * effectiveSweepStepDx(), { duration: 0.10, steps: 4 });
        }
        await sdk.sleep(tickSec);
        continue;
      }
      missCount = 0;
      overheadGlideStartAt = 0;

      // Online IBVS screen-Jacobian update from the immediately preceding stationary turn
      const curBeaconX = Number(beacon.x);
      const curBeaconY = Number.isFinite(Number(beacon.y)) ? Number(beacon.y) : null;
      lastBeacon = { found: true, x: curBeaconX, y: curBeaconY, dist: beacon.dist ?? curDist };
      if (
        autoCalibrateScreenGain
        && lastStationaryBeaconTurn
        && (ticks - lastStationaryBeaconTurn.tick) === 1
        && !wDown
        && Math.abs(lastStationaryBeaconTurn.dx) >= 25
      ) {
        const observedShift = lastStationaryBeaconTurn.prevX - curBeaconX;
        if (Math.sign(observedShift) === Math.sign(lastStationaryBeaconTurn.dx) && Math.abs(observedShift) >= 10) {
          const sampleK = Math.max(0.12, Math.min(8.0, lastStationaryBeaconTurn.dx / observedShift));
          screenGainPxPerScreenPx = screenGainPxPerScreenPx === null
            ? sampleK
            : (screenGainPxPerScreenPx * 0.55 + sampleK * 0.45);
          screenGainSamples += 1;
        }
      }
      lastStationaryBeaconTurn = null;

      // PD horizontal steering toward 3D beacon (scale-normalized so screen-pixel error maps cleanly to camera angle!)
      const errX = curBeaconX - centerX;
      if (Math.abs(errX) > 12) lastBeaconSign = errX >= 0 ? 1 : -1;
      const dErr = errX - prevErrX;
      prevErrX = errX;
      const isEdgePinned = curBeaconX <= edgePinMarginPx || curBeaconX >= (centerX * 2 - edgePinMarginPx);
      const opennessBias = (fp && fp.centerOccluded && Math.abs(Number(fp.steerHintDeg || 0)) > 8)
        ? Math.round(Number(fp.steerHintDeg) * ppd() * 0.22)
        : 0;
      if (isEdgePinned) {
        // Off-screen waypoint arrow pinned to screen edge -> smooth turn scaled by IBVS gain or pxPerDeg
        const edgePpd = screenGainPxPerScreenPx !== null
          ? Math.max(2, Math.min(40, screenGainPxPerScreenPx * (Math.max(200, centerX) / 39)))
          : ppd();
        const snapDx = Math.sign(errX || 1) * Math.min(Math.max(480, maxStepDx), Math.max(maxStepDx, Math.round(edgePpd * 42)));
        await releaseAll();
        await turnCam(snapDx, { duration: 0.10, steps: 4 });
        lastStationaryBeaconTurn = { prevX: curBeaconX, dx: snapDx, tick: ticks };
        await sdk.sleep(0.06);
        continue;
      }

      const willWalk = Math.abs(errX) <= walkMaxErrPx;
      if (!willWalk) {
        // Strict stop-before-turn: release forward movement BEFORE rotating when misaligned!
        await releaseAll();
      }
      let sentDx = 0;
      if (Math.abs(errX) > deadzonePx || Math.abs(opennessBias) >= 18) {
        if (autoCalibrateScreenGain && screenGainPxPerScreenPx !== null) {
          // IBVS direct proportional-derivative control using empirically measured screen Jacobian
          const ibvsGain = Math.min(0.85, Math.max(0.55, yawGain));
          const rawDx = Math.round((errX * ibvsGain + dErr * kdYaw) * screenGainPxPerScreenPx) + opennessBias;
          sentDx = Math.max(-maxStepDx, Math.min(maxStepDx, rawDx));
        } else {
          // Approx 3D FOV ~78 deg across 2*centerX screen width => errDeg ≈ errX * 39 / centerX
          const errDeg = (errX / Math.max(200, centerX)) * 39;
          const dErrDeg = (dErr / Math.max(200, centerX)) * 39;
          const gainCap = isAlignFirst ? 0.85 : 0.68;
          const rawDx = Math.round((errDeg * Math.min(gainCap, yawGain * 1.1) + dErrDeg * kdYaw) * ppd()) + opennessBias;
          const stepCap = isAlignFirst ? maxStepDx : Math.min(maxStepDx, Math.round(ppd() * 18));
          sentDx = Math.max(-stepCap, Math.min(stepCap, rawDx));
        }
        if (Math.abs(sentDx) >= 2) {
          await turnCam(sentDx, { duration: 0.05, steps: 3 });
          if (!willWalk && !wDown) {
            lastStationaryBeaconTurn = { prevX: curBeaconX, dx: sentDx, tick: ticks };
          }
        }
      }

      if (willWalk) {
        noWalkTicks = 0;
        await pressForward();
        if (ascendKey) {
          const needPitchClimb = curBeaconY !== null && curBeaconY < climbAboveBeaconY;
          const releasePitchClimb = curBeaconY === null || curBeaconY >= (climbAboveBeaconY + 60);
          if (needPitchClimb && !ascendDown) {
            await sdk.key(ascendKey, { mode: 'down' });
            ascendDown = true;
            ascendTicks += 1;
          } else if (ascendDown && releasePitchClimb) {
            await sdk.key(ascendKey, { mode: 'up' });
            ascendDown = false;
          } else if (
            !ascendDown
            && cruiseAscendIntervalSec > 0
            && (Date.now() - lastCruiseAscendAt) >= cruiseAscendIntervalSec * 1000
            && (curBeaconY === null || curBeaconY <= maxCruiseBeaconY)
            && (distFilter.value === null || distFilter.value > closeDistThreshold)
          ) {
            lastCruiseAscendAt = Date.now();
            await sdk.key(ascendKey, { mode: 'down' });
            ascendDown = true;
            await sdk.sleep(ascendPulseMs / 1000);
            await sdk.key(ascendKey, { mode: 'up' });
            ascendDown = false;
            ascendTicks += 1;
          }
        }
        if (sprintKey) {
          const shouldSprint = Math.abs(errX) <= sprintMaxErrPx
            && (distFilter.value === null || distFilter.value > closeDistThreshold)
            && (!fp || !fp.centerOccluded);
          if (shouldSprint && !sprintDown) {
            await sdk.key(sprintKey, { mode: 'down' });
            sprintDown = true;
          } else if (!shouldSprint && sprintDown) {
            await sdk.key(sprintKey, { mode: 'up' });
            sprintDown = false;
          }
        }
      } else {
        noWalkTicks += 1;
        if (noWalkTicks >= 32) {
          stuckCount += 1;
          noWalkTicks = 0;
        }
        await releaseAll();
      }

      await sdk.sleep(tickSec);
    }
  } finally {
    await releaseAll();
    // GAP-83: If online calibration observed that user changed sensitivity mid-session (>= 12% drift across >= 2 samples),
    // automatically update the persistent profile on disk so future runs start immediately with the new sensitivity!
    if ((autoCalCfg || opts.calibrationKey) && typeof sdk.writeDataFile === 'function') {
      const hStats = est.stats();
      const allowOverwriteActiveProbe = opts.selfHealCalibration === true || resolvedCalProfile?.source !== 'active_probe';
      if (allowOverwriteActiveProbe && hStats.calSamples >= 3 && Number.isFinite(hStats.pxPerDeg)) {
        const drift = Math.abs(hStats.pxPerDeg - initPxPerDeg) / Math.max(0.5, initPxPerDeg);
        if (!resolvedCalProfile || !resolvedCalProfile.ok || (drift >= 0.12 && drift <= 0.85)) {
          const saved = saveYawProfile(sdk, calProfileKey || 'default', {
            pxPerDeg: hStats.pxPerDeg,
            headingModel: hStats.model,
            bodyLagTauMs: initBodyLagTauMs ?? 130,
            samples: hStats.calSamples,
            source: 'online_self_heal',
          });
          if (saved && drift >= 0.12) {
            sdk.log?.(`[NavCalib] 检测到鼠标灵敏度变化 (${initPxPerDeg} -> ${saved.pxPerDeg} px/°)，已自动更新持久化标定档案 (${saved.key})`);
          }
        }
      }
    }
  }

  return {
    ok: reason === 'arrived_distance' || reason === 'arrived' || reason === 'interrupted' || Boolean(interruptPayload),
    arrived: reason === 'arrived_distance' || reason === 'arrived',
    reason,
    ticks,
    elapsedMs: Date.now() - startMs,
    distance: distFilter.value,
    detourCount,
    vaultCount,
    wallFollowCount,
    solidRoadTicks,
    ascendTicks,
    overheadGlideTicks,
    planSteerTicksLast: arbiter.getState().planSteerTicks,
    heading: est.stats(),
    screenGain: {
      pxPerScreenPx: screenGainPxPerScreenPx !== null ? Math.round(screenGainPxPerScreenPx * 1000) / 1000 : null,
      samples: screenGainSamples,
      steeringPolicy,
    },
    calibration: resolvedCalProfile,
    interrupt: interruptPayload,
  };
}

module.exports = {
  createOutlierFilter,
  extractMinimapHeading,
  scanOpenCorridor,
  followBeacon,
};
