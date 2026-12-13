'use strict';

/**
 * Game-agnostic Bidirectional Sensor-Fusion Stuck Detector.
 *
 * Responsibility (Single Responsibility):
 *  - Fuses world-position displacement history (`posHistory`) with forward visual optical-flow probes
 *    (`flowStallTicks`, `occludedTicks`) to distinguish REAL obstacle collisions from:
 *      (a) stale held/weak localization poses,
 *      (b) open-air grassland/canopy false positives,
 *      (c) transient high-speed minimap lag while visual optical flow proves free flight.
 *  - Zero dependency on actuation keys or route geometry.
 */
function dist2d(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

function bearingDeg(ax, ay, bx, by) {
  return ((Math.atan2(bx - ax, -(by - ay)) * 180) / Math.PI + 360) % 360;
}

function angleDiffDeg(a, b) {
  let d = ((a - b) % 360 + 540) % 360 - 180;
  if (d <= -180) d += 360;
  return d;
}

function medianOf(vals) {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) * 0.5;
}

function createStuckDetector(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const visualAvoidance = Boolean(o.visualAvoidance);
  const flowStallThreshold = Math.max(1, Math.round(Number(o.flowStallThreshold ?? 3)));
  const visualMinimapMaxMovePx = Math.max(2, Number(o.visualMinimapMaxMovePx ?? 6));
  const stuckWindowSec = Math.max(0.5, Number(o.stuckWindowSec ?? 2.5));
  const stuckMinDistPx = Math.max(2, Number(o.stuckMinDistPx ?? 10));
  const lagRelockCooldownMs = Math.max(500, Number(o.lagRelockCooldownMs ?? 1800));
  const maxLagHistoryResets = Math.max(1, Math.round(Number(o.maxLagHistoryResets ?? 2)));

  // VMG (Velocity Made Good), Slip-Angle & Multi-Column Background Motion separation
  const vmgEnabled = Boolean(o.vmgEnabled ?? false);
  const vmgMinRatio = Math.max(0.1, Math.min(0.8, Number(o.vmgMinRatio ?? 0.35)));
  const vmgStallMs = Math.max(400, Number(o.vmgStallSec ?? 1.0) * 1000);
  const slipEnabled = Boolean(o.slipEnabled ?? false);
  const slipAngleDeg = Math.max(15, Math.min(85, Number(o.slipAngleDeg ?? 38)));
  const slipStallMs = Math.max(400, Number(o.slipStallSec ?? 1.2) * 1000);
  const defaultNominalSpeedPx = Math.max(5, Number(o.nominalSpeedPx ?? 30));
  const sceneMotionThreshold = Math.max(0.5, Number(o.sceneMotionThreshold ?? 2.5));

  let flowStallTicks = 0;
  let occludedTicks = 0;
  let lastMinimapLagRelockAt = 0;
  let minimapLagRelocks = 0;
  let lowVmgSince = 0;
  let slipSince = 0;
  let lastVmgEta = null;
  let lastGroundSpeedPx = null;
  const posHistory = [];
  const speedSamples = [];

  const getNominalSpeedPx = (now) => {
    while (speedSamples.length && (now - speedSamples[0].ts) > 20000) speedSamples.shift();
    if (!speedSamples.length) return defaultNominalSpeedPx;
    return Math.max(defaultNominalSpeedPx * 0.4, medianOf(speedSamples.map((s) => s.speed)));
  };

  return {
    get flowStallTicks() { return flowStallTicks; },
    get occludedTicks() { return occludedTicks; },
    get hasVisualAlert() { return flowStallTicks > 0 || occludedTicks > 0; },
    get lastVmgEta() { return lastVmgEta; },
    get lastGroundSpeedPx() { return lastGroundSpeedPx; },
    getNominalSpeedPx(now = Date.now()) { return getNominalSpeedPx(now); },

    observeVisualProbe({ probe, moving, recentMinimapMoved }) {
      const minimapMoving = recentMinimapMoved >= visualMinimapMaxMovePx;
      if (moving && probe?.hasPrev && probe.stalledByFlow && !minimapMoving) {
        flowStallTicks += 1;
      } else if (probe?.hasPrev && (!probe.stalledByFlow || minimapMoving)) {
        flowStallTicks = 0;
      }
      if (probe?.centerOccluded && !minimapMoving) {
        occludedTicks += 1;
      } else {
        occludedTicks = 0;
      }
    },

    isVisualStuck({ lastProbe, moving, inVerticalMove }) {
      if (!visualAvoidance || !lastProbe || !moving || inVerticalMove) return false;
      const effectiveFlowThresh = lastProbe.centerOccluded
        ? Math.max(2, flowStallThreshold - 1)
        : flowStallThreshold;
      return flowStallTicks >= effectiveFlowThresh;
    },

    /**
     * Evaluate position-based stuck detection fused with visual optical flow, VMG forward efficiency,
     * slip-angle wall-slide detection, and 5-column background motion vs localization freeze separation.
     * Returns { status: 'ok' | 'moving' | 'minimap_lag' | 'stuck', reason?, moved?, groundSpeedPx?, vmgEta? }.
     */
    evaluatePosition({ now, px, py, heading = null, aligned, isHeldPose, lastProbe }) {
      if (isHeldPose) {
        posHistory.length = 0;
        lowVmgSince = 0;
        slipSince = 0;
        return { status: 'ok' };
      }
      if (!aligned) {
        lowVmgSince = 0;
        slipSince = 0;
        return { status: 'ok' };
      }

      posHistory.push({ ts: now, x: px, y: py });

      // Multi-column upper background motion check (when available from VisionPro) separates real motion from ambient flicker
      const has5Col = lastProbe && lastProbe.hasPrev && lastProbe.sceneMotion5Col !== undefined && lastProbe.sceneMotion5Col !== null;
      const sceneMoving5Col = has5Col ? Number(lastProbe.sceneMotion5Col) >= sceneMotionThreshold : null;
      const strongVisualMotion = Boolean(
        visualAvoidance && lastProbe && lastProbe.hasPrev
        && (sceneMoving5Col !== null
          ? sceneMoving5Col
          : (Number(lastProbe.flowMag || 0) >= 1.2
            && Number(lastProbe.flowP85 ?? lastProbe.flowMag ?? 0) >= 2.2
            && Number(lastProbe.movingRatio || 0) >= 0.60)),
      );

      // Compute short-window (1s) VMG & Slip Angle whenever heading is available
      const nominalSpeed = getNominalSpeedPx(now);
      let ref1s = null;
      for (let i = posHistory.length - 2; i >= 0; i -= 1) {
        if ((now - posHistory[i].ts) >= 900) {
          ref1s = posHistory[i];
          break;
        }
      }
      if (ref1s && heading !== null && heading !== undefined && Number.isFinite(Number(heading))) {
        const dt1 = (now - ref1s.ts) / 1000;
        if (dt1 >= 0.8 && dt1 <= 3.0) {
          const dx = px - ref1s.x;
          const dy = py - ref1s.y;
          const d = Math.hypot(dx, dy);
          const gSpeed = d / dt1;
          lastGroundSpeedPx = Math.round(gSpeed * 100) / 100;
          const hRad = (Number(heading) * Math.PI) / 180;
          // World coord convention: 0 deg = North (-Y), 90 deg = East (+X)
          const vAlong = (dx * Math.sin(hRad) - dy * Math.cos(hRad)) / dt1;
          const eta = vAlong / Math.max(1e-3, nominalSpeed);
          lastVmgEta = Math.round(eta * 1000) / 1000;

          if (vmgEnabled) {
            if (eta < vmgMinRatio) {
              if (!lowVmgSince) lowVmgSince = now;
              if ((now - lowVmgSince) >= vmgStallMs) {
                lowVmgSince = 0;
                return { status: 'stuck', reason: 'low_vmg', moved: d, groundSpeedPx: gSpeed, vmgEta: lastVmgEta };
              }
            } else {
              lowVmgSince = 0;
              if (gSpeed >= defaultNominalSpeedPx * 0.35) {
                speedSamples.push({ ts: now, speed: gSpeed });
              }
            }
          } else if (gSpeed >= defaultNominalSpeedPx * 0.35) {
            speedSamples.push({ ts: now, speed: gSpeed });
          }

          if (slipEnabled) {
            if (d > 1.5 && gSpeed < 0.6 * nominalSpeed) {
              const trackDeg = bearingDeg(ref1s.x, ref1s.y, px, py);
              const slip = Math.abs(angleDiffDeg(trackDeg, Number(heading)));
              if (slip > slipAngleDeg) {
                if (!slipSince) slipSince = now;
                if ((now - slipSince) >= slipStallMs) {
                  slipSince = 0;
                  return { status: 'stuck', reason: 'slip_wall_slide', moved: d, groundSpeedPx: gSpeed, slipDeg: Math.round(slip) };
                }
              } else {
                slipSince = 0;
              }
            } else {
              slipSince = 0;
            }
          }
        }
      }

      const effectiveStuckWindowMs = (strongVisualMotion ? stuckWindowSec * 3.0 : stuckWindowSec) * 1000;
      while (posHistory.length > 2 && (now - posHistory[0].ts) > effectiveStuckWindowMs) {
        posHistory.shift();
      }
      if (posHistory.length < 2 || (now - posHistory[0].ts) < stuckWindowSec * 1000 * 0.9) {
        return { status: 'ok', groundSpeedPx: lastGroundSpeedPx, vmgEta: lastVmgEta };
      }

      const moved = dist2d(posHistory[0].x, posHistory[0].y, px, py);
      if (moved >= stuckMinDistPx) {
        minimapLagRelocks = 0;
        return { status: 'moving', moved, groundSpeedPx: lastGroundSpeedPx, vmgEta: lastVmgEta };
      }

      if (strongVisualMotion && (now - posHistory[0].ts) < effectiveStuckWindowMs * 0.92) {
        if ((now - lastMinimapLagRelockAt) >= lagRelockCooldownMs) {
          lastMinimapLagRelockAt = now;
          minimapLagRelocks += 1;
          if (minimapLagRelocks <= maxLagHistoryResets) {
            posHistory.length = 0;
          }
          return { status: 'minimap_lag', reason: 'localization_frozen', moved, groundSpeedPx: lastGroundSpeedPx };
        }
        return { status: 'ok', moved, groundSpeedPx: lastGroundSpeedPx };
      }

      return { status: 'stuck', reason: sceneMoving5Col === false ? 'static_wall_stall' : 'position_stall', moved, groundSpeedPx: lastGroundSpeedPx };
    },

    clearHistory() {
      posHistory.length = 0;
      lowVmgSince = 0;
      slipSince = 0;
    },

    resetAll() {
      posHistory.length = 0;
      speedSamples.length = 0;
      flowStallTicks = 0;
      occludedTicks = 0;
      lowVmgSince = 0;
      slipSince = 0;
      lastVmgEta = null;
      lastGroundSpeedPx = null;
    },
  };
}

module.exports = { createStuckDetector };
