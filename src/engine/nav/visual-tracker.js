'use strict';

/**
 * Generic 2D/3D Visual Target Tracker & Camera Servo Controller (GAP-44).
 *
 * Pure Policy layer — zero keybindings, zero game-specific knowledge.
 * Consumes an abstract target bounding box (e.g. from hsv_blobs / detectOnnx / template)
 * and outputs smooth PD camera steering deltas (dx, dy), distance state, and lost-target search sweep.
 */

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function createTargetTracker(opts = {}) {
  const cfg = {
    aimX: Number.isFinite(Number(opts.aimX)) ? Number(opts.aimX) : 0.50,
    aimY: Number.isFinite(Number(opts.aimY)) ? Number(opts.aimY) : 0.45,
    deadzoneX: Math.max(0, Number(opts.deadzoneX ?? 0.055)),
    deadzoneY: Math.max(0, Number(opts.deadzoneY ?? 0.075)),
    kpYaw: Number(opts.kpYaw ?? 420),
    kdYaw: Number(opts.kdYaw ?? 65),
    kpPitch: Number(opts.kpPitch ?? 0),
    kdPitch: Number(opts.kdPitch ?? 0),
    maxStepX: Math.max(1, Number(opts.maxStepX ?? 140)),
    maxStepY: Math.max(1, Number(opts.maxStepY ?? 60)),
    emaAlpha: clamp(Number(opts.emaAlpha ?? 0.45), 0.05, 1.0),
    minTargetWidthRatio: Number(opts.minTargetWidthRatio ?? 0.05),
    maxTargetWidthRatio: Number(opts.maxTargetWidthRatio ?? 0.28),
    searchDelayMs: Math.max(0, Number(opts.searchDelayMs ?? 450)),
    searchSweepStepX: Math.max(1, Number(opts.searchSweepStepX ?? 90)),
    searchMaxMs: Math.max(500, Number(opts.searchMaxMs ?? 4000)),
    searchContinuous: Boolean(opts.searchContinuous),
  };

  let prevErrX = 0;
  let prevErrY = 0;
  let smoothX = null;
  let smoothY = null;
  let lastSeenAt = 0;
  let lastSeenSide = 1; // -1 = left, +1 = right
  let lostSince = 0;
  let hasEverSeen = false;

  function reset() {
    prevErrX = 0;
    prevErrY = 0;
    smoothX = null;
    smoothY = null;
    lastSeenAt = 0;
    lostSince = 0;
    hasEverSeen = false;
  }

  function update(rawInput = {}) {
    const input = (rawInput && typeof rawInput === 'object') ? rawInput : {};
    const now = Number(input.nowMs || Date.now());
    const dtSec = clamp(Number(input.dtSec || 0.033), 0.005, 0.5);
    const vpW = Math.max(1, Number(input.viewportWidth || input.width || 1920));
    const vpH = Math.max(1, Number(input.viewportHeight || input.height || 1080));
    const locked = Boolean(input.locked);
    const t = input.target || null;
    const found = Boolean(t && (t.found !== false) && Number.isFinite(Number(t.centerX)) && Number(t.centerX) > 0);

    if (found) {
      const normX = clamp(Number(t.centerX) / vpW, 0, 1);
      const normY = clamp(Number(t.centerY) / vpH, 0, 1);
      if (smoothX === null) {
        smoothX = normX;
        smoothY = normY;
      } else {
        smoothX = smoothX + (normX - smoothX) * cfg.emaAlpha;
        smoothY = smoothY + (normY - smoothY) * cfg.emaAlpha;
      }
      const errX = smoothX - cfg.aimX;
      const errY = smoothY - cfg.aimY;
      if (Math.abs(errX) > 0.02) lastSeenSide = errX >= 0 ? 1 : -1;
      lastSeenAt = now;
      lostSince = 0;
      hasEverSeen = true;

      let dx = 0;
      let dy = 0;
      if (!locked) {
        if (Math.abs(errX) > cfg.deadzoneX) {
          const dErrX = (errX - prevErrX) / dtSec;
          dx = Math.round(clamp(cfg.kpYaw * errX + cfg.kdYaw * dErrX * 0.05, -cfg.maxStepX, cfg.maxStepX));
        }
        if (cfg.kpPitch !== 0 && Math.abs(errY) > cfg.deadzoneY) {
          const dErrY = (errY - prevErrY) / dtSec;
          dy = Math.round(clamp(cfg.kpPitch * errY + cfg.kdPitch * dErrY * 0.05, -cfg.maxStepY, cfg.maxStepY));
        }
      }
      prevErrX = errX;
      prevErrY = errY;

      const widthRatio = Number(t.width || 0) / vpW;
      let distanceState = 'in_range';
      if (widthRatio > 0 && widthRatio < cfg.minTargetWidthRatio) distanceState = 'far';
      else if (widthRatio > 0 && widthRatio > cfg.maxTargetWidthRatio) distanceState = 'close';

      const centered = Math.abs(errX) <= cfg.deadzoneX * 1.8;
      return {
        hasTarget: true,
        locked,
        centered,
        dx,
        dy,
        needCamera: Math.abs(dx) > 0 || Math.abs(dy) > 0,
        errX: Math.round(errX * 1000) / 1000,
        errY: Math.round(errY * 1000) / 1000,
        normX: Math.round(smoothX * 1000) / 1000,
        normY: Math.round(smoothY * 1000) / 1000,
        widthRatio: Math.round(widthRatio * 1000) / 1000,
        distanceState,
        searching: false,
        lostMs: 0,
        lastSeenSide,
        shouldLockOn: !locked && centered,
      };
    }

    // Target not found in current frame
    if (!lostSince) lostSince = now;
    const lostMs = now - lostSince;
    smoothX = null;
    smoothY = null;
    prevErrX = 0;
    prevErrY = 0;

    let searching = false;
    let dx = 0;
    const withinWindow = cfg.searchContinuous || lostMs <= cfg.searchDelayMs + cfg.searchMaxMs;
    if (!locked && lostMs >= cfg.searchDelayMs && withinWindow) {
      searching = true;
      dx = Math.round(lastSeenSide * cfg.searchSweepStepX);
    }

    return {
      hasTarget: false,
      locked,
      centered: false,
      dx,
      dy: 0,
      needCamera: Math.abs(dx) > 0,
      errX: 0,
      errY: 0,
      normX: 0.5,
      normY: 0.5,
      widthRatio: 0,
      distanceState: 'lost',
      searching,
      lostMs,
      lastSeenSide,
      hasEverSeen,
      lastSeenAt,
      shouldLockOn: false,
    };
  }

  return {
    update,
    reset,
    getState: () => ({ lastSeenSide, lastSeenAt, lostSince, hasEverSeen }),
  };
}

module.exports = { createTargetTracker };
