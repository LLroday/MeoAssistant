'use strict';

const { createActuator } = require('./locomotion');
const { StopRun, isStopError } = require('./primitives');
const { createHorizonController } = require('./nav/horizon-controller');
const { createAltitudeController } = require('./nav/altitude-controller');
const { createStuckDetector } = require('./nav/stuck-detector');
const { createRecoveryPlanner } = require('./nav/recovery-planner');
const { createElevationSampler } = require('./nav/terrain-grid');
const { loadYawProfile, saveYawProfile, sanitizeProfileKey } = require('./nav/yaw-calibrator');

function dist2d(x1, y1, x2, y2) {
  return Math.hypot((Number(x2) || 0) - (Number(x1) || 0), (Number(y2) || 0) - (Number(y1) || 0));
}

function bearingDeg(x1, y1, x2, y2) {
  // Clockwise from North (0 = up / -Y, 90 = right / +X, 180 = down / +Y, 270 = left / -X)
  const dx = (Number(x2) || 0) - (Number(x1) || 0);
  const dy = (Number(y2) || 0) - (Number(y1) || 0);
  const deg = Math.atan2(dx, -dy) * (180 / Math.PI);
  return ((deg % 360) + 360) % 360;
}

function angleDiffDeg(currentDeg, targetDeg) {
  // Shortest signed delta in (-180, 180]: positive = turn clockwise (right)
  let d = (((Number(targetDeg) || 0) - (Number(currentDeg) || 0)) % 360 + 540) % 360 - 180;
  if (d === -180) d = 180;
  return d;
}

function normalizeWaypoints(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const pt of raw) {
    if (Array.isArray(pt) && pt.length >= 2) {
      const x = Number(pt[0]), y = Number(pt[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        out.push({ x, y });
      }
    } else if (pt && typeof pt === 'object') {
      const x = Number(pt.x), y = Number(pt.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const wp = { x, y };
        if (Number.isFinite(Number(pt.heading))) wp.heading = Number(pt.heading);
        if (pt.z !== undefined && pt.z !== null && Number.isFinite(Number(pt.z))) wp.z = Math.round(Number(pt.z) * 10) / 10;
        if (pt.deltaZ !== undefined && pt.deltaZ !== null && Number.isFinite(Number(pt.deltaZ)) && Math.abs(Number(pt.deltaZ)) >= 0.1) {
          wp.deltaZ = Math.round(Number(pt.deltaZ) * 10) / 10;
        }
        if (Number(pt.climbMs) > 0) wp.climbMs = Math.round(Number(pt.climbMs));
        if (Number(pt.descendMs) > 0) wp.descendMs = Math.round(Number(pt.descendMs));
        if (pt.hover === true) wp.hover = true;
        if (pt.sprint === true) wp.sprint = true;
        if (Number(pt.pauseSec) > 0) wp.pauseSec = Number(pt.pauseSec);
        if (pt.tag) wp.tag = String(pt.tag);
        if (pt.note) wp.note = String(pt.note);
        out.push(wp);
      }
    }
  }
  return out;
}

function normalizePoints(raw) {
  return normalizeWaypoints(raw).map((wp) => [wp.x, wp.y]);
}

function hasWaypointMeta(wp) {
  return Boolean(wp && (Math.abs(Number(wp.deltaZ || 0)) >= 0.1 || wp.climbMs > 0 || wp.descendMs > 0 || wp.hover || wp.sprint || wp.pauseSec > 0 || wp.tag || wp.note || Number.isFinite(wp.heading)));
}

/**
 * Route geometric post-processor:
 * 1) Chaikin corner rounding for sharp turns (>= cornerRoundDeg) so high-speed 3D flight doesn't overshoot into walls/trees.
 * 2) Subdivide overly long straight segments (> maxSegmentPx) into intermediate waypoints for tighter tracking & recovery.
 * Preserves 3D waypoint metadata (climbMs, descendMs, pauseSec, tag, note).
 */
function smoothRoutePoints(rawPoints, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const wps = normalizeWaypoints(rawPoints);
  const inputHasObjects = Array.isArray(rawPoints) && rawPoints.some((p) => p && !Array.isArray(p) && typeof p === 'object');
  const returnObjects = o.preserveObjects !== undefined ? Boolean(o.preserveObjects) : inputHasObjects;

  if (wps.length <= 2) {
    if (wps.length === 2 && Number(o.maxSegmentPx ?? 120) > 0) {
      // Still subdivide a single long 2-point span if requested
    } else {
      return returnObjects ? wps.map((p) => ({ ...p })) : wps.map((p) => [p.x, p.y]);
    }
  }

  const cornerRoundDeg = Math.max(15, Math.min(170, Number(o.cornerRoundDeg ?? 50)));
  const cornerCutRatio = Math.max(0.1, Math.min(0.4, Number(o.cornerCutRatio ?? 0.25)));
  const maxCornerCutPx = Math.max(8, Number(o.maxCornerCutPx ?? 28));
  const passes = Math.max(0, Math.min(3, Math.round(Number(o.passes ?? 1))));
  const maxSegmentPx = Math.max(0, Number(o.maxSegmentPx ?? 120));

  let cur = wps.map((p) => ({ ...p }));

  for (let pass = 0; pass < passes; pass += 1) {
    if (cur.length < 3) break;
    const next = [{ ...cur[0] }];
    for (let i = 1; i < cur.length - 1; i += 1) {
      const prev = cur[i - 1];
      const p = cur[i];
      const nxt = cur[i + 1];
      const d1 = dist2d(prev.x, prev.y, p.x, p.y);
      const d2 = dist2d(p.x, p.y, nxt.x, nxt.y);
      if (d1 < 1e-3 || d2 < 1e-3) {
        next.push({ ...p });
        continue;
      }
      const b1 = bearingDeg(prev.x, prev.y, p.x, p.y);
      const b2 = bearingDeg(p.x, p.y, nxt.x, nxt.y);
      const turnDeg = Math.abs(angleDiffDeg(b1, b2));
      if (turnDeg >= cornerRoundDeg && d1 >= 12 && d2 >= 12) {
        const cut1 = Math.min(d1 * cornerCutRatio, maxCornerCutPx);
        const cut2 = Math.min(d2 * cornerCutRatio, maxCornerCutPx);
        const r1 = cut1 / d1;
        const r2 = cut2 / d2;
        const qIn = {
          x: Math.round((p.x + (prev.x - p.x) * r1) * 10) / 10,
          y: Math.round((p.y + (prev.y - p.y) * r1) * 10) / 10,
        };
        const qOut = {
          ...p,
          x: Math.round((p.x + (nxt.x - p.x) * r2) * 10) / 10,
          y: Math.round((p.y + (nxt.y - p.y) * r2) * 10) / 10,
        };
        next.push(qIn, qOut);
      } else {
        next.push({ ...p });
      }
    }
    next.push({ ...cur[cur.length - 1] });
    cur = next;
  }

  if (maxSegmentPx > 0 && cur.length >= 2) {
    const subdiv = [{ ...cur[0] }];
    for (let i = 1; i < cur.length; i += 1) {
      const a = cur[i - 1];
      const b = cur[i];
      const d = dist2d(a.x, a.y, b.x, b.y);
      if (d > maxSegmentPx) {
        const steps = Math.ceil(d / maxSegmentPx);
        for (let s = 1; s < steps; s += 1) {
          const t = s / steps;
          subdiv.push({
            x: Math.round((a.x + (b.x - a.x) * t) * 10) / 10,
            y: Math.round((a.y + (b.y - a.y) * t) * 10) / 10,
          });
        }
      }
      subdiv.push({ ...b });
    }
    cur = subdiv;
  }

  if (returnObjects || cur.some(hasWaypointMeta)) {
    return cur;
  }
  return cur.map((p) => [p.x, p.y]);
}

function computeUpcomingTurnDeg(points, wpIdx, lookSegments = 2) {
  const n = points.length;
  if (n < 3) return 0;
  let maxTurn = 0;
  const start = Math.max(1, Math.min(n - 2, wpIdx));
  const end = Math.min(n - 2, start + Math.max(0, lookSegments - 1));
  for (let i = start; i <= end; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    const c = points[i + 1];
    if (dist2d(a[0], a[1], b[0], b[1]) < 2 || dist2d(b[0], b[1], c[0], c[1]) < 2) continue;
    const b1 = bearingDeg(a[0], a[1], b[0], b[1]);
    const b2 = bearingDeg(b[0], b[1], c[0], c[1]);
    const t = Math.abs(angleDiffDeg(b1, b2));
    if (t > maxTurn) maxTurn = t;
  }
  return maxTurn;
}

function findLookaheadTarget(points, x, y, currentIdx, lookaheadDist) {
  const n = points.length;
  if (!n) return { index: 0, x, y, distToEnd: 0 };
  let idx = Math.max(0, Math.min(n - 1, currentIdx));

  // Advance waypoint index past waypoints we are already within/near
  while (idx < n - 1 && dist2d(x, y, points[idx][0], points[idx][1]) <= lookaheadDist * 0.7) {
    idx += 1;
  }

  // Search from furthest reachable segment backward so we always take the most-forward
  // lookahead intersection and NEVER pick a point behind the player's current projection.
  const startSeg = Math.max(0, idx - 1);
  const endSeg = Math.min(n - 2, idx + 4);
  for (let i = endSeg; i >= startSeg; i -= 1) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[i + 1];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const a = dx * dx + dy * dy;
    if (a < 1e-6) continue;
    const fx = x1 - x;
    const fy = y1 - y;
    const tProj = Math.max(0, Math.min(1, -(fx * dx + fy * dy) / a));
    const b = 2 * (fx * dx + fy * dy);
    const c = fx * fx + fy * fy - lookaheadDist * lookaheadDist;
    const disc = b * b - 4 * a * c;
    if (disc < 0) continue;
    const sqrtDisc = Math.sqrt(disc);
    const t2 = (-b + sqrtDisc) / (2 * a);
    const t1 = (-b - sqrtDisc) / (2 * a);
    const minT = i === startSeg ? tProj : 0;
    const t = (t2 >= minT && t2 <= 1) ? t2 : ((t1 >= minT && t1 <= 1) ? t1 : -1);
    if (t >= 0) {
      return {
        index: Math.max(idx, i + 1),
        x: x1 + t * dx,
        y: y1 + t * dy,
        distToEnd: dist2d(x, y, points[n - 1][0], points[n - 1][1]),
      };
    }
  }

  const target = points[idx];
  return {
    index: idx,
    x: target[0],
    y: target[1],
    distToEnd: dist2d(x, y, points[n - 1][0], points[n - 1][1]),
  };
}

/**
 * Universal Pure Pursuit + PD Relative-Mouse Steering + Detach-First 3D Flight Evasion
 * + Optional Native OpenCV Optical-Flow / Canopy Visual Avoidance controller.
 */
async function followRoute(sdk, rawPoints, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  let waypoints = normalizeWaypoints(rawPoints);
  if (o.smoothRoute) {
    const smOpts = (typeof o.smoothRoute === 'object') ? { ...o.smoothRoute, preserveObjects: true } : { preserveObjects: true };
    waypoints = normalizeWaypoints(smoothRoutePoints(waypoints, smOpts));
  }
  const points = waypoints.map((wp) => [wp.x, wp.y]);
  if (points.length === 0) {
    return { ok: false, reason: 'empty_route', waypoints: 0, ticks: 0, stuckRecoveries: 0 };
  }
  if (typeof o.getPose !== 'function') {
    throw new Error('followRoute 需要提供 getPose() 回调返回 { found, x, y, heading }');
  }

  const hz = Math.max(1, Math.min(60, Number(o.hz || 10)));
  const lookaheadPx = Math.max(8, Number(o.lookaheadPx || 35));
  const arriveRadiusPx = Math.max(4, Number(o.arriveRadiusPx || 18));
  // GAP-114: Reuse GAP-83 persistent yaw calibration profile + online EMA self-calibration
  const autoCalibrateYaw = Boolean(o.autoCalibrateYaw);
  const calibrationKey = sanitizeProfileKey(o.calibrationKey || o.windowTitle || 'default');
  const cachedYawProfile = autoCalibrateYaw ? loadYawProfile(sdk, calibrationKey) : null;
  const initialPxPerDeg = Number(o.pxPerDeg || 3.2);
  let pxPerDeg = (cachedYawProfile && o.preferCachedYaw !== false)
    ? cachedYawProfile.pxPerDeg
    : initialPxPerDeg;
  let yawCalSamples = 0;
  let lastYawTurnCmd = null;
  const checkInterrupt = typeof o.checkInterrupt === 'function' ? o.checkInterrupt : null;
  const interruptIntervalMs = Math.max(0, Number(o.interruptIntervalMs ?? 0));
  let lastInterruptCheckAt = 0;
  let interrupted = false;
  let interruptData = null;
  const kp = Number(o.kp ?? 0.65);
  const kd = Number(o.kd ?? 0.12);
  const maxTurnStepPx = Math.max(10, Number(o.maxTurnStepPx || 180));
  const turnOnlyAngleDeg = Math.max(10, Math.min(180, Number(o.turnOnlyAngleDeg ?? 50)));
  const turnDurationSec = Math.max(0, Number(o.turnDurationSec ?? 0.02));
  const headingSource = String(o.headingSource || 'auto').trim().toLowerCase(); // 'auto' | 'visual' | 'velocity'
  const minVelDistPx = Math.max(2, Number(o.minVelDistPx ?? 10));
  const moveKey = String(o.moveKey || 'w').trim();
  const sprintKey = String(o.sprintKey || '').trim();
  const cornerSlowdown = o.cornerSlowdown !== false;
  const cornerSlowdownDeg = Math.max(15, Number(o.cornerSlowdownDeg ?? 40));
  const jumpKey = String(o.jumpKey || 'space').trim();
  const jumpHoldMs = Math.max(20, Math.min(1500, Number(o.jumpHoldMs ?? 50)));
  const flightMode = Boolean(o.flightMode);
  const climbKey = String(o.climbKey || jumpKey || 'space').trim();
  const climbHoldMs = Math.max(100, Math.min(3000, Number(o.climbHoldMs ?? (flightMode ? 1000 : jumpHoldMs))));
  const reverseHoldMs = Math.max(150, Math.min(1500, Number(o.reverseHoldMs ?? 520)));
  const descendKey = String(o.descendKey ?? 'ctrl').trim();
  const descendHoldMs = Math.max(80, Math.min(1500, Number(o.descendHoldMs ?? 280)));
  // Default pitchUpDy to 0 when visual horizon leveling is active (open-loop pitch pulses ratchet downward when clamped by terrain!)
  const pitchUpDy = Number(o.pitchUpDy ?? (o.visualAvoidance ? 0 : -90));
  const autoLevelHorizon = o.autoLevelHorizon !== undefined ? Boolean(o.autoLevelHorizon) : Boolean(flightMode && (o.visualAvoidance || typeof o.forwardProbe === 'function'));
  const horizonStepDy = Math.max(15, Math.min(120, Math.round(Number(o.horizonStepDy ?? 42))));
  const horizonCooldownMs = Math.max(300, Number(o.horizonCooldownMs ?? 1000));
  const horizonUpTriggerTicks = Math.max(1, Math.round(Number(o.horizonUpTriggerTicks ?? o.horizonTriggerTicks ?? 3)));
  const horizonDownTriggerTicks = Math.max(1, Math.round(Number(o.horizonDownTriggerTicks ?? o.horizonTriggerTicks ?? 3)));
  const horizonMinConfirmMs = o.horizonMinConfirmMs !== undefined ? Math.max(0, Number(o.horizonMinConfirmMs)) : (o.horizonTriggerTicks !== undefined ? 0 : 800);
  const horizonPostVerticalGraceMs = Math.max(0, Number(o.horizonPostVerticalGraceMs ?? 3000));
  const maxNetHorizonUpPx = Math.max(40, Math.round(Number(o.maxNetHorizonUpPx ?? 120)));
  const maxNetHorizonDownPx = Math.max(40, Math.round(Number(o.maxNetHorizonDownPx ?? 120)));
  const recenterCameraKey = String(o.recenterCameraKey || '').trim().toLowerCase();
  const stopBrakeKey = String(o.stopBrakeKey ?? '').trim();
  const stopBrakeMs = o.stopBrakeMs;
  const stopBrakeWaitMs = o.stopBrakeWaitMs;
  const readSpeed = typeof o.readSpeed === 'function' ? o.readSpeed : undefined;
  // Decoupled Locomotion Actuator: separates navigation policy from game-specific key/mouse/glide inputs!
  const actuatorSpec = (o.actuator && typeof o.actuator === 'object')
    ? {
      flightMode,
      moveKey,
      sprintKey,
      jumpKey,
      jumpHoldMs,
      ascendKey: climbKey,
      descendKey,
      recenterCameraKey,
      stopBrakeKey,
      stopBrakeMs,
      stopBrakeWaitMs,
      readSpeed,
      pxPerDeg,
      verticalProfile: o.verticalProfile,
      upRateMps: o.upRateMps,
      downRateMps: o.downRateMps,
      forwardClimbGain: o.forwardClimbGain,
      descentLagMs: o.descentLagMs,
      ...o.actuator,
    }
    : (typeof o.actuator === 'string'
      ? {
        preset: o.actuator,
        flightMode,
        moveKey,
        sprintKey,
        jumpKey,
        jumpHoldMs,
        ascendKey: climbKey,
        descendKey,
        recenterCameraKey,
        stopBrakeKey,
        stopBrakeMs,
        stopBrakeWaitMs,
        readSpeed,
        pxPerDeg,
        verticalProfile: o.verticalProfile,
        upRateMps: o.upRateMps,
        downRateMps: o.downRateMps,
        forwardClimbGain: o.forwardClimbGain,
        descentLagMs: o.descentLagMs,
      }
      : {
        preset: flightMode ? 'flight_3d' : 'wasd_mouse',
        flightMode,
        moveKey,
        sprintKey,
        jumpKey,
        jumpHoldMs,
        ascendKey: climbKey,
        descendKey,
        recenterCameraKey,
        stopBrakeKey,
        stopBrakeMs,
        stopBrakeWaitMs,
        readSpeed,
        pxPerDeg,
        verticalProfile: o.verticalProfile,
        upRateMps: o.upRateMps,
        downRateMps: o.downRateMps,
        forwardClimbGain: o.forwardClimbGain,
        descentLagMs: o.descentLagMs,
      });
  const actuator = (o.actuator && typeof o.actuator === 'object'
    && typeof o.actuator.setForward === 'function'
    && typeof o.actuator.steerYaw === 'function'
    && typeof o.actuator.ascend === 'function'
    && typeof o.actuator.descend === 'function')
    ? o.actuator
    : createActuator(sdk, actuatorSpec);

  // Decoupled Sub-Controllers (Single Responsibility):
  //  1) HorizonController  -> Closed-loop bounded symmetric visual horizon pitch leveling
  //  2) AltitudeController -> Monocular AGL terrain-following & hover-stop descent/bounce
  //  3) StuckDetector      -> Bidirectional world-position + optical-flow sensor fusion
  const visualAvoidance = Boolean(o.visualAvoidance || typeof o.forwardProbe === 'function')
    && (typeof o.forwardProbe === 'function' || typeof sdk?.vision?.forwardProbe === 'function');
  const horizonCtrl = createHorizonController({
    enabled: autoLevelHorizon,
    mode: o.horizonMode,
    levelOffsetPx: o.horizonLevelOffsetPx,
    hardStopStepPx: o.horizonHardStopStepPx,
    hardStopMaxDownPx: o.horizonHardStopMaxDownPx,
    hardStopMinDownPx: o.horizonHardStopMinDownPx,
    speedDriftWatchdog: o.pitchDriftWatchdog,
    speedDriftRatio: o.pitchDriftSpeedRatio,
    speedDriftSec: o.pitchDriftSec,
    stepDy: horizonStepDy,
    cooldownMs: horizonCooldownMs,
    upTriggerTicks: horizonUpTriggerTicks,
    downTriggerTicks: horizonDownTriggerTicks,
    minConfirmMs: horizonMinConfirmMs,
    postVerticalGraceMs: horizonPostVerticalGraceMs,
    maxNetUpPx: maxNetHorizonUpPx,
    maxNetDownPx: maxNetHorizonDownPx,
  });
  const altitudeStrategy = String(o.altitudeStrategy || 'balanced').trim().toLowerCase();
  const altitudeControl = o.altitudeControl !== undefined
    ? Boolean(o.altitudeControl)
    : Boolean(flightMode && (descendKey || typeof o.actuator?.descend === 'function' || actuator.preset === 'pitch_glide') && visualAvoidance);
  const altitudeCtrl = createAltitudeController({
    enabled: altitudeControl,
    strategy: altitudeStrategy,
    aglHighThreshold: o.aglHighThreshold,
    aglMaxEffectiveThreshold: o.aglMaxEffectiveThreshold,
    groundCloseBotFlowMag: o.groundCloseBotFlowMag,
    triggerTicks: o.altitudeTriggerTicks,
    hoverDescend: o.hoverDescend !== undefined ? Boolean(o.hoverDescend) : (actuator.preset !== 'pitch_glide'),
    hoverDescendStepMs: o.hoverDescendStepMs,
    hoverDescendMaxSteps: o.hoverDescendMaxSteps,
    hoverBounceAscendMs: o.hoverBounceAscendMs,
    descendHoldMs: o.altitudeDescendHoldMs,
    cooldownMs: o.altitudeDescendCooldownMs,
    maxCruiseClimbMs: o.maxCruiseClimbMs,
    maxUncheckedHighSec: o.maxUncheckedHighSec,
    targetAltitudeM: o.targetAltitudeM,
    upRateMps: o.upRateMps,
    downRateMps: o.downRateMps,
    forwardClimbGain: o.forwardClimbGain,
    descentLagMs: o.descentLagMs,
    visualHeightScale: o.visualHeightScale,
    highVisualThresholdM: o.highVisualThresholdM,
    demTargetAglM: o.demTargetAglM,
    demClimbMarginM: o.demClimbMarginM,
    demDescendMarginM: o.demDescendMarginM,
    demDescendAheadGuardM: o.demDescendAheadGuardM,
    demCooldownMs: o.demCooldownMs,
    demMinStepMs: o.demMinStepMs,
    demMaxStepClimbMs: o.demMaxStepClimbMs,
    demMaxStepDescendMs: o.demMaxStepDescendMs,
    initialAglM: o.initialAglM,
    visualPreClimb: o.visualPreClimb,
    visualPreClimbMs: o.visualPreClimbMs,
    visualPreClimbTicks: o.visualPreClimbTicks,
    visualPreClimbCooldownMs: o.visualPreClimbCooldownMs,
    visualPreClimbCenterMax: o.visualPreClimbCenterMax,
    visualPreClimbTopMin: o.visualPreClimbTopMin,
  });
  // GAP-103: Optional DEM Elevation Sampler (accepts createElevationSampler result, raw grid/cells, or custom callback)
  const demLookaheadPx = (Array.isArray(o.demLookaheadPx) || Object.prototype.toString.call(o.demLookaheadPx) === '[object Array]')
    ? Array.from(o.demLookaheadPx).map(Number).filter((d) => Number.isFinite(d) && d > 0)
    : [80, 180, 300];
  let elevationSampler = null;
  if (o.elevationSampler && typeof o.elevationSampler === 'object') {
    elevationSampler = (typeof o.elevationSampler.sampleAlongPath === 'function')
      ? o.elevationSampler
      : createElevationSampler(o.elevationSampler);
  } else if (typeof o.sampleElevation === 'function') {
    const fn = o.sampleElevation;
    elevationSampler = {
      sample(x, y) {
        const z = Number(fn(x, y));
        return Number.isFinite(z) ? { found: true, z, spread: 0, distPx: 0, samples: 1 } : { found: false, z: null, spread: 0, distPx: Infinity, samples: 0 };
      },
      sampleAlongPath(wps, startIdx, posX, posY, dists = demLookaheadPx) {
        const z0 = Number(fn(posX, posY));
        const has0 = Number.isFinite(z0);
        let zMax = has0 ? z0 : -Infinity;
        let zMin = has0 ? z0 : Infinity;
        let curX = posX;
        let curY = posY;
        let traveled = 0;
        const sortedD = [...dists].sort((a, b) => a - b);
        const maxD = sortedD.length ? sortedD[sortedD.length - 1] : 300;
        let di = 0;
        for (let i = startIdx; i < wps.length && traveled < maxD; i += 1) {
          const p = wps[i];
          const segLen = dist2d(curX, curY, p[0], p[1]);
          if (segLen < 1e-6) continue;
          const segEnd = traveled + segLen;
          while (di < sortedD.length && sortedD[di] <= segEnd) {
            const t = (sortedD[di] - traveled) / segLen;
            const zs = Number(fn(curX + (p[0] - curX) * t, curY + (p[1] - curY) * t));
            if (Number.isFinite(zs)) {
              if (zs > zMax) zMax = zs;
              if (zs < zMin) zMin = zs;
            }
            di += 1;
          }
          if (segEnd <= maxD) {
            const zv = Number(fn(p[0], p[1]));
            if (Number.isFinite(zv)) {
              if (zv > zMax) zMax = zv;
              if (zv < zMin) zMin = zv;
            }
          }
          curX = p[0];
          curY = p[1];
          traveled = segEnd;
        }
        const zNowVal = has0 ? z0 : (Number.isFinite(zMax) ? zMax : null);
        return {
          found: zNowVal !== null,
          zNow: zNowVal,
          zMaxAhead: Number.isFinite(zMax) ? zMax : zNowVal,
          zMinAhead: Number.isFinite(zMin) ? zMin : zNowVal,
        };
      },
    };
  }
  const cruiseLevelIntervalSec = Math.max(0, Number(o.cruiseLevelIntervalSec ?? (flightMode ? 12 : 0)));
  const periodicDescendAfterClimbs = Math.max(0, Math.round(Number(o.periodicDescendAfterClimbs ?? 0)));
  const periodicCfg = (o.periodicKeys && typeof o.periodicKeys === 'object' && Array.isArray(o.periodicKeys.keys) && o.periodicKeys.keys.length)
    ? {
      keys: o.periodicKeys.keys.map((k) => String(k || '').trim()).filter(Boolean),
      intervalSec: Math.max(0.5, Number(o.periodicKeys.intervalSec ?? 3.0)),
      tapHoldMs: Math.max(20, Math.min(200, Number(o.periodicKeys.tapHoldMs ?? 45))),
      pauseDuringRecovery: o.periodicKeys.pauseDuringRecovery !== false,
    }
    : null;
  const stuckWindowSec = Math.max(0.6, Number(o.stuckWindowSec ?? (flightMode ? 1.4 : 2.5)));
  const stuckMinDistPx = Math.max(1, Number(o.stuckMinDistPx ?? 6));
  const maxStuckRetries = Math.max(1, Number(o.maxStuckRetries ?? 3));
  const maxLostTicks = Math.max(2, Number(o.maxLostTicks ?? 20));
  const maxDurationSec = Math.max(0, Number(o.maxDurationSec ?? 0));
  const skipOnStuck = o.skipOnStuck !== false;
  // GAP-100 hopeless-stuck takeover: after `hopelessStuckCycles` consecutive total local-escape
  // failures, raise every input safely and hand control to the caller's upper-layer self-heal hook
  // (e.g. teleport back to the nearest anchor and jump to the nearest remaining waypoint).
  const onHopelessStuck = typeof o.onHopelessStuck === 'function' ? o.onHopelessStuck : null;
  const hopelessStuckCycles = Math.max(1, Math.round(Number(o.hopelessStuckCycles ?? 3)));

  // Phase 2: Visual forward obstacle & optical-flow probe configuration
  const customForwardProbe = typeof o.forwardProbe === 'function' ? o.forwardProbe : null;
  const visualProbeEvery = Math.max(1, Math.round(Number(o.visualProbeEvery ?? 2)));
  const visualProbeRegion = String(o.visualProbeRegion || '').trim();
  const visualProbeSlot = String(o.visualProbeSlot || 'route_nav').trim();
  const visualAvoidWeight = Math.max(0, Math.min(1.5, Number(o.visualAvoidWeight ?? 0.55)));
  const visualStallFlowMag = Math.max(0.05, Number(o.visualStallFlowMag ?? 0.42));
  const visualStallP85 = Math.max(0.1, Number(o.visualStallP85 ?? 0.95));
  const visualSceneProfile = String(o.visualSceneProfile || '').trim();

  const stuckDet = createStuckDetector({
    visualAvoidance,
    flowStallThreshold: o.flowStallThreshold,
    visualMinimapMaxMovePx: o.visualMinimapMaxMovePx,
    stuckWindowSec,
    stuckMinDistPx,
    vmgEnabled: o.vmgEnabled,
    vmgMinRatio: o.vmgMinRatio,
    vmgStallSec: o.vmgStallSec,
    slipEnabled: o.slipEnabled,
    slipAngleDeg: o.slipAngleDeg,
    slipStallSec: o.slipStallSec,
    nominalSpeedPx: o.nominalSpeedPx,
    sceneMotionThreshold: o.sceneMotionThreshold,
  });
  const recoveryPlanner = createRecoveryPlanner({
    tabooRadiusPx: o.tabooRadiusPx,
    baseDetourPx: o.baseDetourPx,
    maxDetourPx: o.maxDetourPx,
    tabooTtlMs: o.tabooTtlMs,
    maxDetoursPerWaypoint: o.maxDetoursPerWaypoint,
  });
  const trailRetreatEnabled = Boolean(o.trailRetreat);
  const tabooDetourEnabled = Boolean(o.tabooDetour);
  const usePhaseCorrelateTouchdown = Boolean(o.usePhaseCorrelateTouchdown && typeof sdk?.vision?.verticalMotionProbe === 'function');
  let activeDetourTarget = null;
  let lastKnownPos = null;

  let wpIdx = Math.max(0, Math.min(points.length - 1, Number(o.startIndex || 0)));
  let executedActionIdx = wpIdx - 1;
  let moving = false;
  let sprinting = false;
  let inVerticalMove = false;
  let prevDelta = 0;
  let lostTicks = 0;
  let stuckCount = 0;
  let stuckRecoveries = 0;
  let visualRecoveries = 0;
  let hopelessStreak = 0;
  let hopelessTakeovers = 0;
  let periodicIdx = 0;
  let periodicCount = 0;
  let lastPeriodicAt = 0;
  let estPitchPx = 0;
  let climbCountSinceLevel = 0;
  let lastCruiseLevelAt = Date.now();
  let lastRecoveryAt = 0;
  let lastWaypointVerticalAt = 0;
  let lastProbeAt = 0;
  let finishReason = 'completed';
  let estHeading = null;
  let lastOpenSide = 0; // +1 right more open, -1 left more open, 0 unknown
  let detourBiasDeg = 0;
  let detourUntilMs = 0;
  let needFlowReset = visualAvoidance;
  let lastProbe = null;
  let probeTick = 0;
  const velHistory = []; // { ts, x, y } short window for velocity-fused heading (flushed on turns)
  const speedHistory = []; // { ts, x, y } dedicated unflushed window for ground speed (AGL estimation)

  const setMoving = async (wantMove, wantSprint = false, opts = {}) => {
    const res = await actuator.setForward(wantMove, wantSprint, opts);
    moving = Boolean(wantMove);
    sprinting = Boolean(wantMove && wantSprint && (sprintKey || actuator.isSprinting?.()));
    return res;
  };

  const triggerCameraRecenter = async () => {
    const ok = await actuator.recenterCamera?.();
    if (!ok) return false;
    estPitchPx = 0;
    horizonCtrl.onCameraRecentered(Date.now());
    needFlowReset = visualAvoidance;
    return true;
  };

  const executeWaypointActionsUpTo = async (targetIdx) => {
    const endIdx = Math.min(waypoints.length - 1, targetIdx);
    while (executedActionIdx < endIdx) {
      executedActionIdx += 1;
      const wp = waypoints[executedActionIdx];
      if (!wp) continue;
      const deltaZ = Number(wp.deltaZ) || 0;
      const hasDeltaZ = Math.abs(deltaZ) >= 0.25;
      const climbMs = !hasDeltaZ ? (Number(wp.climbMs) || 0) : 0;
      const descendMs = !hasDeltaZ ? (Number(wp.descendMs) || 0) : 0;
      const pauseSec = Number(wp.pauseSec) || 0;
      if (!hasDeltaZ && climbMs <= 0 && descendMs <= 0 && pauseSec <= 0) continue;

      inVerticalMove = true;
      const wantHover = Boolean(wp.hover) && (hasDeltaZ || climbMs > 0 || descendMs > 0);
      const wasMovingBeforeHover = moving;
      try {
        if (wantHover && wasMovingBeforeHover) {
          await setMoving(false, false);
        }
        if (hasDeltaZ) {
          if (typeof actuator.changeAltitude === 'function') {
            await actuator.changeAltitude(deltaZ, { moving: !wantHover && moving, hover: wantHover, reason: 'waypoint' });
          } else if (deltaZ > 0) {
            const ms = Math.max(120, Math.min(4000, Math.round((deltaZ / 8) * 1000)));
            await actuator.ascend({ durationMs: ms, reason: 'waypoint' });
          } else {
            const ms = Math.max(120, Math.min(4000, Math.round((Math.abs(deltaZ) / 8) * 1000)));
            await actuator.descend({ durationMs: ms, reason: 'waypoint' });
          }
          altitudeCtrl.recordDeltaZ(deltaZ);
          lastWaypointVerticalAt = Date.now();
          horizonCtrl.notifyVerticalMove(lastWaypointVerticalAt);
        } else {
          if (climbMs > 0) {
            const ms = Math.min(4000, Math.round(climbMs));
            await actuator.ascend({ durationMs: ms, reason: 'waypoint' });
            altitudeCtrl.recordClimb(ms, { moving: !wantHover && moving });
            lastWaypointVerticalAt = Date.now();
            horizonCtrl.notifyVerticalMove(lastWaypointVerticalAt);
          }
          if (descendMs > 0) {
            const ms = Math.min(4000, Math.round(descendMs));
            await actuator.descend({ durationMs: ms, reason: 'waypoint' });
            altitudeCtrl.recordDescend(ms);
            lastWaypointVerticalAt = Date.now();
            horizonCtrl.notifyVerticalMove(lastWaypointVerticalAt);
          }
        }
        if (wantHover && wasMovingBeforeHover && pauseSec <= 0) {
          await setMoving(true, sprinting);
        }
        if (pauseSec > 0) {
          const wasMoving = moving;
          if (wasMoving) await setMoving(false, false);
          await sdk.sleep(Math.min(10, pauseSec));
          if (wasMoving || (wantHover && wasMovingBeforeHover)) await setMoving(true, false);
        }
      } finally {
        inVerticalMove = false;
        lastPeriodicAt = Math.max(lastPeriodicAt, Date.now() - (periodicCfg ? periodicCfg.intervalSec * 500 : 0));
      }
    }
  };

  const runRecovery = async (level, trigger = 'minimap') => {
    stuckRecoveries += 1;
    if (trigger === 'visual') visualRecoveries += 1;
    inVerticalMove = true;
    // Prefer the visually more open side; alternate if unknown
    const turnSign = lastOpenSide !== 0 ? lastOpenSide : ((stuckRecoveries % 2 === 1) ? 1 : -1);
    try {
      if (flightMode) {
        // Phase 1 Detach-First 3D Flight Evasion delegated cleanly via decoupled Actuator!
        const sendPitch = async (dxVal, dyVal, dur = 0.06, steps = 4) => {
          const rdx = Math.round(dxVal || 0);
          const rdy = Math.round(dyVal || 0);
          if (rdx && rdy) {
            await sdk.moveRelative(rdx, rdy, { duration: dur, steps });
            estPitchPx += rdy;
          } else if (rdx) {
            await actuator.steerYaw(rdx / Math.max(0.1, pxPerDeg), { dxPx: rdx, durationSec: dur, steps });
          } else if (rdy) {
            await actuator.adjustPitch(rdy, { durationSec: dur, steps });
            estPitchPx += rdy;
          }
        };
        await setMoving(false, false);

        if (level === 1) {
          if (tabooDetourEnabled && lastKnownPos) {
            const { detourPx } = recoveryPlanner.markBlocked(lastKnownPos.x, lastKnownPos.y, Date.now());
            const goalPt = points[Math.min(points.length - 1, wpIdx)];
            const retreatPt = trailRetreatEnabled ? recoveryPlanner.getRetreatTarget(lastKnownPos.x, lastKnownPos.y) : null;
            const backPt = retreatPt || lastKnownPos;
            const det = recoveryPlanner.chooseLateralDetour({
              now: Date.now(),
              stuckX: lastKnownPos.x,
              stuckY: lastKnownPos.y,
              backX: backPt.x,
              backY: backPt.y,
              goalX: goalPt[0],
              goalY: goalPt[1],
              detourPx,
              isEdgeAllowed: typeof o.isEdgeAllowed === 'function' ? o.isEdgeAllowed : null,
            });
            if (det) activeDetourTarget = { x: det.x, y: det.y, expiresAt: Date.now() + 25000 };
          }
          await actuator.reverse({ durationMs: reverseHoldMs });
          if (pitchUpDy) await sendPitch(0, pitchUpDy, 0.06, 4);
          await actuator.ascend({ durationMs: climbHoldMs, reason: 'evasion_l1' });
          climbCountSinceLevel += 1;
          altitudeCtrl.recordClimb(climbHoldMs, { moving: false, isObstacleAvoidance: true });
          await sdk.sleep(0.18);
          if (pitchUpDy) await sendPitch(0, -pitchUpDy * 0.7, 0.06, 4);
          detourBiasDeg = turnSign * 28;
          detourUntilMs = Date.now() + 2200;
        } else if (level === 2) {
          await actuator.reverse({ durationMs: Math.min(850, Math.round(reverseHoldMs * 1.35)) });
          await actuator.strafe({ dir: turnSign, durationMs: 550 });
          if (pitchUpDy) await sendPitch(0, pitchUpDy, 0.06, 4);
          const h2 = Math.min(2000, Math.round(climbHoldMs * 1.4));
          await actuator.ascend({ durationMs: h2, reason: 'evasion_l2' });
          climbCountSinceLevel += 1;
          altitudeCtrl.recordClimb(h2);
          await sendPitch(turnSign * 48 * pxPerDeg, -pitchUpDy * 0.65, 0.08, 6);
          if (estHeading !== null) estHeading = ((estHeading + turnSign * 48) % 360 + 360) % 360;
          detourBiasDeg = turnSign * 40;
          detourUntilMs = Date.now() + 2800;
        } else {
          await actuator.reverse({ durationMs: Math.min(900, Math.round(reverseHoldMs * 1.45)) });
          const h3 = Math.min(2200, Math.round(climbHoldMs * 1.6));
          await actuator.ascend({ durationMs: h3, reason: 'evasion_l3' });
          climbCountSinceLevel += 1;
          altitudeCtrl.recordClimb(h3);
          await sendPitch(turnSign * 68 * pxPerDeg, pitchUpDy * 0.45, 0.1, 6);
          if (estHeading !== null) estHeading = ((estHeading + turnSign * 68) % 360 + 360) % 360;
          await setMoving(true, false);
          await sdk.sleep(0.55);
          await setMoving(false, false);
          detourBiasDeg = turnSign * 45;
          detourUntilMs = Date.now() + 3000;
        }
        lastCruiseLevelAt = Date.now();
      } else if (level === 1) {
        await actuator.jump({ durationMs: jumpHoldMs });
        await actuator.strafe({ dir: turnSign, durationMs: 350 });
        detourBiasDeg = turnSign * 22;
        detourUntilMs = Date.now() + 1800;
      } else {
        await setMoving(false, false);
        await actuator.reverse({ durationMs: 450 });
        await actuator.steerYaw(turnSign * 45, { dxPx: Math.round(turnSign * 45 * pxPerDeg), durationSec: 0.08, steps: 6 });
        if (estHeading !== null) estHeading = ((estHeading + turnSign * 45) % 360 + 360) % 360;
        await setMoving(true, false);
        await actuator.jump({ durationMs: jumpHoldMs });
        await sdk.sleep(0.6);
        await setMoving(false, false);
        detourBiasDeg = turnSign * 35;
        detourUntilMs = Date.now() + 2400;
      }
    } finally {
      inVerticalMove = false;
      lastRecoveryAt = Date.now();
      stuckDet.resetAll();
      horizonCtrl.notifyVerticalMove(lastRecoveryAt);
      needFlowReset = visualAvoidance;
      // Push back periodic timer slightly after vertical climb so Space/Ctrl settle cleanly
      lastPeriodicAt = Math.max(lastPeriodicAt, Date.now() - (periodicCfg ? periodicCfg.intervalSec * 500 : 0));
      velHistory.length = 0;
      speedHistory.length = 0;
    }
  };

  // Safely release every held input (movement / sprint / vertical keys) before any upper-layer takeover.
  const releaseAllInputs = async () => {
    try {
      await setMoving(false, false, { forceStop: true, verifyStop: true });
    } catch { /* best effort: never let a release failure mask the takeover */ }
    try {
      if (typeof actuator.releaseAll === 'function') await actuator.releaseAll();
    } catch { /* best effort */ }
    moving = false;
    sprinting = false;
  };

  /**
   * GAP-100 upper-layer takeover hook. Returns true when the caller handled the hopeless state and
   * the follow loop should keep going, false when the legacy behaviour must run unchanged.
   */
  const tryHopelessStuckTakeover = async ({ trigger, pose, probe, px, py }) => {
    if (!onHopelessStuck) return false;
    hopelessStreak += 1;
    if (hopelessStreak < hopelessStuckCycles) return false;

    const curIdx = Math.max(0, Math.min(points.length - 1, wpIdx));
    const curTarget = points[curIdx];
    await releaseAllInputs();

    let res;
    try {
      res = await onHopelessStuck({
        pos: { x: px, y: py },
        target: { x: curTarget[0], y: curTarget[1], index: curIdx },
        index: curIdx,
        waypoints: points.map((p) => ({ x: p[0], y: p[1] })),
        stuckCycles: hopelessStreak,
        reason: trigger,
        pose,
        probe,
      });
    } catch (e) {
      if (isStopError(e)) throw e;
      sdk.log?.(`[RouteFollower] onHopelessStuck 钩子抛错（按未处理继续）：${e?.message || e}`, 'warn');
      return false;
    }

    const action = typeof res === 'string'
      ? res
      : (res && typeof res === 'object' ? String(res.action || '') : '');
    if (action !== 'continue' && action !== 'skip_to') {
      if (action) sdk.log?.(`[RouteFollower] onHopelessStuck 返回未知动作 "${action}"，按 abort 继续原流程`, 'warn');
      return false;
    }

    if (action === 'skip_to') {
      const rawNext = Number(res?.nextIndex);
      if (Number.isFinite(rawNext)) {
        wpIdx = Math.max(0, Math.min(points.length - 1, Math.round(rawNext)));
        // Never replay the 3D waypoint actions of the waypoints we just skipped over.
        executedActionIdx = Math.max(executedActionIdx, wpIdx - 1);
      } else {
        sdk.log?.('[RouteFollower] onHopelessStuck 返回 skip_to 但缺少 nextIndex，按 continue 原地续跑', 'warn');
      }
    }
    const resetPos = res?.resetPos;
    if (resetPos && Number.isFinite(Number(resetPos.x)) && Number.isFinite(Number(resetPos.y))) {
      lastKnownPos = { x: Number(resetPos.x), y: Number(resetPos.y) };
      recoveryPlanner.recordPose(lastKnownPos.x, lastKnownPos.y, Date.now());
    }
    if (action === 'skip_to' || resetPos) {
      altitudeCtrl.resetElevationAnchor(null);
    }

    hopelessStreak = 0;
    hopelessTakeovers += 1;
    stuckCount = 0;
    activeDetourTarget = null;
    stuckDet.resetAll();
    velHistory.length = 0;
    speedHistory.length = 0;
    needFlowReset = visualAvoidance;
    lastRecoveryAt = Date.now();
    if (typeof o.onHopelessStuckHandled === 'function') {
      await o.onHopelessStuckHandled({ action, waypointIndex: wpIdx, stuckCycles: hopelessTakeovers });
    }
    return true;
  };

  const loopRes = await sdk.runLoop(hz, async (state) => {
    const pose = await o.getPose({ ...state, waypointIndex: wpIdx, totalWaypoints: points.length });
    if (!pose || !pose.found || !Number.isFinite(Number(pose.x)) || !Number.isFinite(Number(pose.y))) {
      await setMoving(false, false);
      lostTicks += 1;
      stuckDet.clearHistory();
      needFlowReset = visualAvoidance;
      if (lostTicks >= maxLostTicks) {
        if (typeof o.onLost === 'function') {
          const act = await o.onLost({ pose, lostTicks, waypointIndex: wpIdx, stop: state.stop });
          if (act === 'continue') { lostTicks = 0; return; }
        }
        finishReason = 'pose_lost';
        state.stop('pose_lost');
      }
      return;
    }
    lostTicks = 0;

    const px = Number(pose.x);
    const py = Number(pose.y);
    const prevWpIdx = wpIdx;
    const isPoseHeldPre = Boolean(pose.held || pose.state === 'weak');
    if (!isPoseHeldPre) {
      lastKnownPos = { x: px, y: py };
      recoveryPlanner.recordPose(px, py, Date.now());
    }
    if (activeDetourTarget && (Date.now() >= activeDetourTarget.expiresAt || dist2d(px, py, activeDetourTarget.x, activeDetourTarget.y) <= Math.max(arriveRadiusPx, 28))) {
      activeDetourTarget = null;
    }
    const target = activeDetourTarget
      ? { x: activeDetourTarget.x, y: activeDetourTarget.y, index: wpIdx }
      : findLookaheadTarget(points, px, py, wpIdx, lookaheadPx);
    wpIdx = target.index;

    // Play back recorded 3D waypoint actions (climbMs/descendMs/pauseSec) as waypoints are passed
    if (wpIdx > prevWpIdx) {
      recoveryPlanner.onWaypointChanged();
      await executeWaypointActionsUpTo(wpIdx - 1);
    }

    const finalPt = points[points.length - 1];
    const distToGoal = dist2d(px, py, finalPt[0], finalPt[1]);

    // GAP-114: Early-exit interrupt hook (symmetric with beacon-navigator checkInterrupt)
    if (checkInterrupt && (interruptIntervalMs <= 0 || (Date.now() - lastInterruptCheckAt) >= interruptIntervalMs)) {
      lastInterruptCheckAt = Date.now();
      const ir = await checkInterrupt({
        sdk,
        tick: state.tick,
        elapsedSec: state.elapsedSec,
        pose,
        pos: { x: px, y: py },
        heading: Number.isFinite(Number(pose.heading)) ? Number(pose.heading) : estHeading,
        waypointIndex: wpIdx,
        totalWaypoints: points.length,
        distToGoalPx: distToGoal,
      });
      if (ir && ir.stop) {
        await setMoving(false, false);
        interrupted = true;
        interruptData = ir.data !== undefined ? ir.data : null;
        finishReason = String(ir.reason || 'interrupted');
        state.stop(finishReason);
        return;
      }
    }

    if (wpIdx >= points.length - 1 && distToGoal <= arriveRadiusPx) {
      await executeWaypointActionsUpTo(points.length - 1);
      await setMoving(false, false);
      finishReason = 'arrived';
      state.stop('arrived');
      return;
    }

    const now = Date.now();
    const isPoseHeldNow = Boolean(pose.held || pose.state === 'weak');
    if (moving) {
      velHistory.push({ ts: now, x: px, y: py });
      while (velHistory.length > 2 && (now - velHistory[0].ts) > 1100) velHistory.shift();
      if (!isPoseHeldNow) {
        speedHistory.push({ ts: now, x: px, y: py });
        while (speedHistory.length > 2 && (now - speedHistory[0].ts) > 1400) speedHistory.shift();
      }
    } else {
      velHistory.length = 0;
      speedHistory.length = 0;
    }

    // Phase 2: Visual forward obstacle & optical-flow probe -> feeds decoupled sub-controllers
    let probe = null;
    if (visualAvoidance) {
      probeTick += 1;
      const shouldProbe = needFlowReset || stuckDet.hasVisualAlert || (probeTick % visualProbeEvery === 0);
      if (shouldProbe) {
        try {
          if (customForwardProbe) {
            probe = await customForwardProbe({
              ...state,
              pose,
              moving,
              reset: needFlowReset,
              slot: visualProbeSlot,
              region: visualProbeRegion,
            });
          } else {
            const probeOpts = {
              fresh: false,
              slot: visualProbeSlot,
              reset: needFlowReset,
              region: visualProbeRegion,
              stallThreshold: visualStallFlowMag,
              stallP85Threshold: visualStallP85,
            };
            if (visualSceneProfile) probeOpts.sceneProfile = visualSceneProfile;
            probe = await sdk.vision.forwardProbe(probeOpts);
          }
          needFlowReset = false;
          const probeDtSec = lastProbeAt > 0 ? Math.max(0.08, Math.min(0.8, (now - lastProbeAt) / 1000)) : (visualProbeEvery / hz);
          lastProbeAt = now;
          if (probe && probe.ok !== false) {
            lastProbe = probe;
            const openL = Number(probe.openness?.left ?? 0.5);
            const openR = Number(probe.openness?.right ?? 0.5);
            if (Math.abs(openR - openL) >= 0.05) {
              lastOpenSide = openR >= openL ? 1 : -1;
            }
            let recentMinimapMoved = 0;
            let recentMinimapDtSec = 0;
            const spdSrc = speedHistory.length >= 2 ? speedHistory : velHistory;
            if (spdSrc.length >= 2) {
              const ref = spdSrc[0];
              recentMinimapMoved = dist2d(ref.x, ref.y, px, py);
              recentMinimapDtSec = Math.max(0.08, (now - ref.ts) / 1000);
            }
            stuckDet.observeVisualProbe({ probe, moving, recentMinimapMoved });
            const { pitchHint } = horizonCtrl.observeProbe(probe, now);
            if (pitchHint < 0 && moving) {
              altitudeCtrl.recordClimb(Math.round(probeDtSec * 550));
            }
            altitudeCtrl.observeProbe({
              probe,
              moving,
              inVerticalMove,
              now,
              probeDtSec,
              recentMinimapMoved,
              recentMinimapDtSec,
              lastRecoveryAt,
            });
          }
        } catch { /* non-fatal: fall back cleanly to minimap stuck detection */ }
      }
    }

    // Closed-Loop Bounded Symmetric Proportional Visual Horizon Leveling (delegated to HorizonController)
    const hRes = await horizonCtrl.maybeLevel({
      now,
      inVerticalMove,
      lastProbe,
      actuator,
      onRecenter: recenterCameraKey ? triggerCameraRecenter : null,
    });
    if (hRes.adjusted) {
      needFlowReset = visualAvoidance;
    }

    // GAP-103: Smooth mid-flight DEM Elevation Feedforward + Visual Pre-Climb Anticipation
    // Respect explicit recorded 3D waypoint actions for 2.2s so auto-altitude never fights them.
    let didProactiveAlt = false;
    const withinRecordedActionGrace = (now - lastWaypointVerticalAt) < 2200;
    if (flightMode && elevationSampler && !inVerticalMove && !withinRecordedActionGrace) {
      const elevProfile = elevationSampler.sampleAlongPath(points, wpIdx, px, py, demLookaheadPx);
      if (elevProfile && elevProfile.found) {
        const demPlan = altitudeCtrl.evaluateFeedforward({
          zNow: elevProfile.zNow,
          zAheadMax: elevProfile.zMaxAhead,
          moving,
          inVerticalMove,
          stuckCount,
          now,
          lastRecoveryAt,
        });
        if (demPlan) {
          inVerticalMove = true;
          didProactiveAlt = true;
          try {
            if (demPlan.action === 'dem_climb') {
              await actuator.ascend({ durationMs: demPlan.durationMs, reason: 'dem_feedforward' });
            } else {
              await actuator.descend({ durationMs: demPlan.durationMs, reason: 'dem_feedforward' });
            }
            altitudeCtrl.recordDemAction(demPlan.action, demPlan.durationMs, Date.now());
            horizonCtrl.notifyVerticalMove(Date.now());
            needFlowReset = visualAvoidance;
            if (typeof o.onAltitudeAdjust === 'function') {
              await o.onAltitudeAdjust({
                ...demPlan,
                holdMs: demPlan.durationMs,
                estWorldZAfter: altitudeCtrl.estWorldZ,
                waypointIndex: wpIdx,
              });
            }
          } finally {
            inVerticalMove = false;
            lastPeriodicAt = Math.max(lastPeriodicAt, Date.now() - (periodicCfg ? periodicCfg.intervalSec * 500 : 0));
          }
        }
      }
    }

    if (flightMode && !didProactiveAlt && !inVerticalMove) {
      const vpPlan = altitudeCtrl.evaluateVisualPreClimb({
        moving,
        inVerticalMove,
        stuckCount,
        now,
        lastRecoveryAt,
      });
      if (vpPlan) {
        inVerticalMove = true;
        try {
          await actuator.ascend({ durationMs: vpPlan.durationMs, reason: 'visual_pre_climb' });
          altitudeCtrl.recordVisualPreClimb(vpPlan.durationMs, Date.now());
          horizonCtrl.notifyVerticalMove(Date.now());
          needFlowReset = visualAvoidance;
          if (typeof o.onAltitudeAdjust === 'function') {
            await o.onAltitudeAdjust({
              ...vpPlan,
              holdMs: vpPlan.durationMs,
              openCenter: lastProbe?.openness?.center ?? null,
              openTop: lastProbe?.openness?.top ?? null,
              estWorldZAfter: altitudeCtrl.estWorldZ,
              waypointIndex: wpIdx,
            });
          }
        } finally {
          inVerticalMove = false;
          lastPeriodicAt = Math.max(lastPeriodicAt, Date.now() - (periodicCfg ? periodicCfg.intervalSec * 500 : 0));
        }
      }
    }

    // Closed-Loop Terrain-Following Altitude Regulation (delegated to AltitudeController)
    if (altitudeCtrl.shouldTrigger({ moving, inVerticalMove, stuckCount, now, lastRecoveryAt })) {
      inVerticalMove = true;
      try {
        const runHoverProbe = async (resetFlag = false) => {
          try {
            if (customForwardProbe) {
              return await customForwardProbe({
                ...state,
                pose,
                moving: false,
                descending: true,
                reset: resetFlag,
                slot: visualProbeSlot,
                region: visualProbeRegion,
              });
            }
            const probeOpts = {
              fresh: true,
              slot: visualProbeSlot,
              reset: resetFlag,
              region: visualProbeRegion,
              stallThreshold: visualStallFlowMag,
              stallP85Threshold: visualStallP85,
            };
            if (visualSceneProfile) probeOpts.sceneProfile = visualSceneProfile;
            return await sdk.vision.forwardProbe(probeOpts);
          } catch {
            return null;
          }
        };
        const runVerticalProbe = usePhaseCorrelateTouchdown
          ? async (resetFlag = false) => {
            try {
              return await sdk.vision.verticalMotionProbe({
                fresh: true,
                slot: `${visualProbeSlot}_vert`,
                reset: resetFlag,
              });
            } catch {
              return null;
            }
          }
          : null;
        const dRes = await altitudeCtrl.executeDescent({
          actuator,
          stopHover: () => setMoving(false, false, { forceStop: true, verifyStop: true }),
          runHoverProbe,
          runVerticalProbe,
          visualAvoidance,
          waypointIndex: wpIdx,
          onAltitudeAdjust: o.onAltitudeAdjust,
        });
        if (dRes.resetHistories) {
          stuckDet.clearHistory();
          velHistory.length = 0;
          speedHistory.length = 0;
        }
        needFlowReset = visualAvoidance;
        horizonCtrl.notifyVerticalMove(Date.now());
      } finally {
        inVerticalMove = false;
        lastPeriodicAt = Math.max(lastPeriodicAt, Date.now() - (periodicCfg ? periodicCfg.intervalSec * 500 : 0));
      }
    }

    // Immediate visual collision evasion (delegated to StuckDetector)
    if (stuckDet.isVisualStuck({ lastProbe, moving, inVerticalMove })) {
      stuckCount += 1;
      if (stuckCount < maxStuckRetries) {
        if (typeof o.onRecovery === 'function') {
          await o.onRecovery({ level: stuckCount, trigger: 'visual_flow', probe: lastProbe, pose, waypointIndex: wpIdx });
        }
        await runRecovery(stuckCount, 'visual');
      } else {
        // GAP-100: hand hopeless repeated-escape failures to the caller's upper-layer takeover hook.
        if (await tryHopelessStuckTakeover({ trigger: 'visual', pose, probe: lastProbe, px, py })) return;
        let handled = false;
        if (typeof o.onStuck === 'function') {
          const res = await o.onStuck({
            pose,
            stuckCount,
            trigger: 'visual',
            probe: lastProbe,
            waypointIndex: wpIdx,
            skipWaypoint: (n = 1) => { wpIdx = Math.min(points.length - 1, wpIdx + Math.max(1, n)); },
            stop: state.stop,
          });
          if (res === 'handled' || res === 'continue') handled = true;
        }
        if (handled) {
          stuckCount = 0;
          hopelessStreak = 0;
          stuckDet.resetAll();
          velHistory.length = 0;
          needFlowReset = visualAvoidance;
          lastRecoveryAt = Date.now();
        } else {
          await runRecovery(maxStuckRetries, 'visual');
          if (skipOnStuck && wpIdx < points.length - 1) {
            wpIdx = Math.min(points.length - 1, wpIdx + 1);
            stuckCount = 0;
          }
        }
      }
      return;
    }

    let velHeading = null;
    if (velHistory.length >= 2) {
      for (let i = 0; i < velHistory.length - 1; i += 1) {
        const ref = velHistory[i];
        const d = dist2d(ref.x, ref.y, px, py);
        if (d >= minVelDistPx) {
          velHeading = bearingDeg(ref.x, ref.y, px, py);
          break;
        }
      }
    }

    let desiredAngle = bearingDeg(px, py, target.x, target.y);
    // Apply temporary lateral detour bias after evasion so flyer clears obstacle before curving back
    if (now < detourUntilMs && detourBiasDeg) {
      const remRatio = Math.max(0, Math.min(1, (detourUntilMs - now) / 2200));
      desiredAngle = ((desiredAngle + detourBiasDeg * remRatio) % 360 + 360) % 360;
    } else if (detourBiasDeg) {
      detourBiasDeg = 0;
    }
    // Apply proactive open-space visual steering bias when a near-field obstacle is on one side
    if (visualAvoidance && lastProbe && !lastProbe.stalledByFlow && Math.abs(Number(lastProbe.steerHintDeg || 0)) >= 4) {
      const visualBias = Number(lastProbe.steerHintDeg) * visualAvoidWeight;
      desiredAngle = ((desiredAngle + visualBias) % 360 + 360) % 360;
    }

    const hasVisualHeading = pose.heading !== null && pose.heading !== undefined && Number.isFinite(Number(pose.heading));
    const visHeading = hasVisualHeading ? Number(pose.heading) : null;

    let activeHeading = null;
    let usingVel = false;
    if (headingSource === 'visual') {
      activeHeading = visHeading;
    } else if (headingSource === 'velocity') {
      // Never trust an unverified symmetric arrow on tick 1: wait for first real displacement
      if (velHeading !== null) {
        activeHeading = velHeading;
        usingVel = true;
      } else if (estHeading !== null) {
        activeHeading = estHeading;
        usingVel = true;
      }
    } else {
      // 'auto': fuse visual heading with ground-truth velocity heading (with 180° disambiguation)
      if (velHeading !== null) {
        if (visHeading !== null) {
          const d0 = Math.abs(angleDiffDeg(velHeading, visHeading));
          const visFlip = (visHeading + 180) % 360;
          const d180 = Math.abs(angleDiffDeg(velHeading, visFlip));
          if (d0 <= 28) activeHeading = visHeading;
          else if (d180 <= 22) activeHeading = visFlip;
          else { activeHeading = velHeading; usingVel = true; }
        } else {
          activeHeading = velHeading;
          usingVel = true;
        }
      } else if (visHeading !== null) {
        activeHeading = visHeading;
      } else {
        activeHeading = estHeading;
      }
    }

    const hasHeading = activeHeading !== null && Number.isFinite(activeHeading);

    // GAP-114: Online EMA yaw-gain self-calibration from real steering response
    if (autoCalibrateYaw && hasHeading && lastYawTurnCmd && (now - lastYawTurnCmd.atMs) <= 1200) {
      const observedDeg = angleDiffDeg(lastYawTurnCmd.prevHeading, activeHeading);
      const sameSign = (observedDeg > 0 && lastYawTurnCmd.dx > 0) || (observedDeg < 0 && lastYawTurnCmd.dx < 0);
      if (sameSign && Math.abs(observedDeg) >= 4 && Math.abs(observedDeg) <= 130) {
        const samplePpd = Math.max(1.5, Math.min(80, Math.abs(lastYawTurnCmd.dx) / Math.abs(observedDeg)));
        const alpha = yawCalSamples === 0 ? 0.45 : 0.25;
        pxPerDeg = Math.max(1.5, Math.min(80, pxPerDeg * (1 - alpha) + samplePpd * alpha));
        yawCalSamples += 1;
      }
      lastYawTurnCmd = null;
    }

    const deltaDeg = hasHeading ? angleDiffDeg(activeHeading, desiredAngle) : 0;

    if (hasHeading) {
      estHeading = activeHeading;
      const deriv = deltaDeg - prevDelta;
      prevDelta = deltaDeg;
      const rawTurn = (deltaDeg * kp + deriv * kd) * pxPerDeg;
      const mouseDx = Math.max(-maxTurnStepPx, Math.min(maxTurnStepPx, Math.round(rawTurn)));
      if (Math.abs(mouseDx) >= 1) {
        if (autoCalibrateYaw && Math.abs(mouseDx) >= 24) {
          lastYawTurnCmd = { dx: mouseDx, prevHeading: activeHeading, atMs: now };
        }
        const steerRes = await actuator.steerYaw(deltaDeg, {
          dxPx: mouseDx,
          durationSec: turnDurationSec,
          steps: Math.abs(mouseDx) > 30 ? 4 : 1,
        });
        const turnedDeg = Number.isFinite(Number(steerRes?.turnedDeg))
          ? Number(steerRes.turnedDeg)
          : (mouseDx / Math.max(0.1, pxPerDeg));
        estHeading = ((estHeading + turnedDeg) % 360 + 360) % 360;
        // Flush pre-turn velocity window on significant turn so next tick doesn't oversteer on stale displacement
        if (usingVel && Math.abs(mouseDx) >= Math.max(12, pxPerDeg * 5)) {
          velHistory.length = 0;
        }
      }
    }

    const upcomingTurnDeg = cornerSlowdown ? computeUpcomingTurnDeg(points, wpIdx, 2) : 0;
    const aligned = !hasHeading || Math.abs(deltaDeg) <= turnOnlyAngleDeg;
    const allowSprint = aligned
      && Math.abs(deltaDeg) <= (cornerSlowdown ? 16 : 22)
      && (!cornerSlowdown || upcomingTurnDeg < cornerSlowdownDeg)
      && !stuckDet.hasVisualAlert
      && now >= detourUntilMs
      && (now - lastRecoveryAt) > 3000;
    await setMoving(aligned, allowSprint);

    // World-position sliding-window stuck detection fused with visual optical flow, VMG & slip-angle
    const isHeldPose = Boolean(pose.held || pose.state === 'weak');
    const stuckEval = stuckDet.evaluatePosition({ now, px, py, heading: activeHeading, aligned, isHeldPose, lastProbe });
    if (horizonCtrl.mode !== 'visual_closed_loop' && aligned && stuckCount === 0 && !inVerticalMove && stuckEval.groundSpeedPx) {
      const driftAct = horizonCtrl.observeCruiseSpeed({
        now,
        groundSpeed: stuckEval.groundSpeedPx,
        nominalSpeed: stuckDet.getNominalSpeedPx(now),
        safe: stuckEval.status === 'moving' && !isHeldPose,
      });
      if (driftAct === 'relevel') {
        inVerticalMove = true;
        try {
          await horizonCtrl.hardStopReset({
            actuator,
            stopHover: () => setMoving(false, false, { forceStop: true, verifyStop: true }),
            sleep: (ms) => sdk.sleep(ms / 1000),
            now: Date.now(),
          });
          needFlowReset = visualAvoidance;
        } finally {
          inVerticalMove = false;
        }
      }
    }
    if (stuckEval.status === 'moving') {
      stuckCount = 0;
      hopelessStreak = 0;
    } else if (stuckEval.status === 'minimap_lag') {
      if (typeof o.onMinimapLag === 'function') {
        await o.onMinimapLag({ pose, probe: lastProbe, waypointIndex: wpIdx });
      }
    } else if (stuckEval.status === 'stuck') {
      stuckCount += 1;
      if (stuckCount < maxStuckRetries) {
        if (typeof o.onRecovery === 'function') {
          await o.onRecovery({ level: stuckCount, trigger: 'minimap', probe: lastProbe, pose, waypointIndex: wpIdx });
        }
        await runRecovery(stuckCount, 'minimap');
      } else {
        // GAP-100: hand hopeless repeated-escape failures to the caller's upper-layer takeover hook
        // instead of declaring the whole route failed (100% legacy behaviour when no hook is given).
        if (await tryHopelessStuckTakeover({ trigger: 'minimap', pose, probe: lastProbe, px, py })) {
          return;
        }
        let handled = false;
        if (typeof o.onStuck === 'function') {
          const res = await o.onStuck({
            pose,
            stuckCount,
            trigger: 'minimap',
            probe: lastProbe,
            waypointIndex: wpIdx,
            skipWaypoint: (n = 1) => { wpIdx = Math.min(points.length - 1, wpIdx + Math.max(1, n)); },
            stop: state.stop,
          });
          if (res === 'handled' || res === 'continue') handled = true;
        }
        if (handled) {
          stuckCount = 0;
          hopelessStreak = 0;
          stuckDet.resetAll();
          velHistory.length = 0;
          needFlowReset = visualAvoidance;
          lastRecoveryAt = Date.now();
        } else if (skipOnStuck && wpIdx < points.length - 1) {
          wpIdx = Math.min(points.length - 1, wpIdx + 1);
          stuckCount = 0;
          stuckDet.clearHistory();
        } else {
          await setMoving(false, false);
          finishReason = 'stuck';
          state.stop('stuck');
          return;
        }
      }
    }

    // 3D flight cruise attitude balance: gently return residual climb pitch to level
    if (flightMode && aligned && stuckCount === 0 && !inVerticalMove && cruiseLevelIntervalSec > 0
        && (now - lastCruiseLevelAt) >= cruiseLevelIntervalSec * 1000) {
      let adjusted = false;
      if (Math.abs(estPitchPx) >= 8) {
        const corrDy = Math.max(-45, Math.min(45, Math.round(-estPitchPx)));
        await actuator.adjustPitch(corrDy, { durationSec: 0.05, steps: 3 });
        estPitchPx += corrDy;
        adjusted = true;
      }
      if (periodicDescendAfterClimbs > 0 && climbCountSinceLevel >= periodicDescendAfterClimbs) {
        inVerticalMove = true;
        try {
          await actuator.descend({ durationMs: descendHoldMs, reason: 'periodic_level' });
          climbCountSinceLevel = 0;
          altitudeCtrl.recordDescend(descendHoldMs);
          adjusted = true;
        } finally {
          inVerticalMove = false;
          lastPeriodicAt = Math.max(lastPeriodicAt, Date.now() - (periodicCfg ? periodicCfg.intervalSec * 500 : 0));
        }
      }
      if (adjusted) lastCruiseLevelAt = Date.now();
    }

    // Safe periodic key cycling (e.g. 1/2/3 every 3s to reset 100m scan CD) — NEVER fires during vertical climb/recovery!
    let periodicKeyFired = null;
    if (periodicCfg && periodicCfg.keys.length && !inVerticalMove && (!periodicCfg.pauseDuringRecovery || stuckCount === 0)) {
      if (lastPeriodicAt === 0 || (now - lastPeriodicAt) >= periodicCfg.intervalSec * 1000) {
        const k = periodicCfg.keys[periodicIdx % periodicCfg.keys.length];
        periodicIdx += 1;
        periodicCount += 1;
        lastPeriodicAt = now;
        await sdk.key(k, 'press', periodicCfg.tapHoldMs);
        periodicKeyFired = k;
      }
    }

    if (typeof o.onTick === 'function') {
      const keep = await o.onTick({
        ...state,
        pose,
        waypointIndex: wpIdx,
        totalWaypoints: points.length,
        target: { x: target.x, y: target.y },
        estHeading: estHeading !== null ? Math.round(estHeading * 10) / 10 : null,
        estPitchPx: Math.round(estPitchPx),
        desiredAngle: Math.round(desiredAngle * 10) / 10,
        deltaDeg: Math.round(deltaDeg * 10) / 10,
        upcomingTurnDeg: Math.round(upcomingTurnDeg * 10) / 10,
        distToGoal: Math.round(distToGoal * 10) / 10,
        sprinting,
        stuckCount,
        inVerticalMove,
        periodicKeyFired,
        aglIndex: altitudeCtrl.lastAglIndex,
        estimatedHeightM: altitudeCtrl.estimatedHeightM,
        cruiseHeightM: altitudeCtrl.cruiseHeightM,
        estWorldZ: altitudeCtrl.estWorldZ,
        groundZ: altitudeCtrl.groundZ,
        vmgEta: stuckDet.lastVmgEta,
        activeDetour: activeDetourTarget ? { x: activeDetourTarget.x, y: activeDetourTarget.y } : null,
        probe: lastProbe,
      });
      if (keep === false) {
        finishReason = 'stopped_by_tick';
        state.stop('stopped_by_tick');
      }
    }
  }, { maxDurationSec, releaseKeysOnExit: true });

  if (autoCalibrateYaw && yawCalSamples >= 2) {
    const baseRef = cachedYawProfile ? cachedYawProfile.pxPerDeg : initialPxPerDeg;
    if (!baseRef || Math.abs(pxPerDeg - baseRef) / Math.max(0.5, baseRef) >= 0.12) {
      saveYawProfile(sdk, calibrationKey, {
        pxPerDeg,
        headingModel: cachedYawProfile?.headingModel || 'auto',
        bodyLagTauMs: cachedYawProfile?.bodyLagTauMs || 130,
        samples: (cachedYawProfile?.samples || 0) + yawCalSamples,
        source: 'route_online',
      });
    }
  }

  return {
    ok: finishReason === 'arrived' || finishReason === 'stopped_by_tick' || interrupted,
    interrupted,
    interruptData,
    reason: loopRes.reason === 'timeout' ? 'timeout' : finishReason,
    pxPerDeg: Math.round(pxPerDeg * 100) / 100,
    yawCalSamples,
    waypointIndex: wpIdx,
    totalWaypoints: points.length,
    ticks: loopRes.ticks,
    elapsedSec: loopRes.elapsedSec,
    stuckRecoveries,
    visualRecoveries,
    hopelessTakeovers,
    horizonCorrections: horizonCtrl.corrections,
    altitudeDescents: altitudeCtrl.descents,
    demClimbs: altitudeCtrl.demClimbs,
    demDescents: altitudeCtrl.demDescents,
    visualPreClimbs: altitudeCtrl.visualPreClimbs,
    estWorldZ: altitudeCtrl.estWorldZ,
    groundZ: altitudeCtrl.groundZ,
    lastAglIndex: altitudeCtrl.lastAglIndex,
    periodicCount,
  };
}

/**
 * Automated 3D camera sensitivity calibrator: sends calibrated +/- relative mouse pulses,
 * observes resulting minimap heading deltas, and computes median pxPerDeg.
 */
async function calibrateTurnSensitivity(sdk, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  if (typeof o.getHeading !== 'function') {
    throw new Error('calibrateTurnSensitivity 需要提供 getHeading() 回调');
  }
  const testDx = Math.max(20, Math.round(Number(o.testDx || 180)));
  const samples = Math.max(1, Math.min(8, Math.round(Number(o.samples || 3))));
  const settleSec = Math.max(0.05, Number(o.settleSec ?? 0.22));
  const duration = Math.max(0.02, Number(o.duration ?? 0.08));
  const nudgeKey = String(o.nudgeKey || '').trim();
  const nudgeMs = Math.max(50, Math.min(800, Math.round(Number(o.nudgeMs || 220))));
  // GAP-79: camera-led actors (body arrow follows camera only while moving) need the forward key HELD for the
  // whole trial and a settle time >= ~4x body lag; short nudges under-measure the turn by 15-40%.
  const walking = o.mode === 'walking' || o.holdForward === true;
  const walkKey = String(o.forwardKey || nudgeKey || 'w');
  const walkSettleSec = Math.max(0.3, Number(o.settleSec ?? 0.7));
  const ratios = [];
  const detail = [];

  if (walking) {
    try {
      await sdk.key(walkKey, { mode: 'down' });
      await sdk.sleep(walkSettleSec);
      for (let i = 0; i < samples; i += 1) {
        for (const sign of [1, -1]) {
          const h0 = await o.getHeading();
          await sdk.moveRelative(sign * testDx, 0, { duration, steps: 6 });
          await sdk.sleep(walkSettleSec);
          const h1 = await o.getHeading();
          if (Number.isFinite(h0) && Number.isFinite(h1)) {
            const d = angleDiffDeg(h0, h1) * sign;
            if (Math.abs(d) >= 3 && Math.abs(d) <= 165 && d > 0) {
              ratios.push(Math.abs(testDx / d));
              detail.push({ sample: i + 1, dir: sign > 0 ? '+' : '-', dx: sign * testDx, deg: Math.round(d * sign * 10) / 10 });
            }
          }
        }
      }
    } finally {
      await sdk.key(walkKey, { mode: 'up' }).catch(() => {});
    }
  }

  const sampleHeading = async () => {
    if (nudgeKey && typeof sdk.holdKey === 'function') {
      await sdk.holdKey(nudgeKey, nudgeMs);
      await sdk.sleep(0.12);
    }
    return o.getHeading();
  };

  for (let i = 0; !walking && i < samples; i += 1) {
    const h0 = await o.getHeading();
    await sdk.moveRelative(testDx, 0, { duration, steps: 6 });
    await sdk.sleep(settleSec);
    const h1 = await sampleHeading();
    await sdk.moveRelative(-testDx, 0, { duration, steps: 6 });
    await sdk.sleep(settleSec);
    const h2 = await sampleHeading();

    if (Number.isFinite(h0) && Number.isFinite(h1)) {
      const d1 = angleDiffDeg(h0, h1);
      if (Math.abs(d1) >= 3 && Math.abs(d1) <= 165) {
        ratios.push(Math.abs(testDx / d1));
        detail.push({ sample: i + 1, dir: '+', dx: testDx, deg: Math.round(d1 * 10) / 10 });
      }
    }
    if (Number.isFinite(h1) && Number.isFinite(h2)) {
      const d2 = -angleDiffDeg(h1, h2);
      if (Math.abs(d2) >= 3 && Math.abs(d2) <= 165) {
        ratios.push(Math.abs(testDx / d2));
        detail.push({ sample: i + 1, dir: '-', dx: -testDx, deg: Math.round(d2 * 10) / 10 });
      }
    }
  }

  if (!ratios.length) {
    return { ok: false, pxPerDeg: null, samples: 0, detail, error: '未能检测到有效视角偏转，请确认游戏在前台且处于大世界锁鼠标视角' };
  }
  ratios.sort((a, b) => a - b);
  const mid = Math.floor(ratios.length / 2);
  const median = ratios.length % 2 === 1 ? ratios[mid] : (ratios[mid - 1] + ratios[mid]) / 2;
  return {
    ok: true,
    pxPerDeg: Math.round(median * 100) / 100,
    samples: ratios.length,
    detail,
  };
}

module.exports = {
  dist2d,
  bearingDeg,
  angleDiffDeg,
  normalizeWaypoints,
  normalizePoints,
  smoothRoutePoints,
  computeUpcomingTurnDeg,
  findLookaheadTarget,
  followRoute,
  calibrateTurnSensitivity,
};
