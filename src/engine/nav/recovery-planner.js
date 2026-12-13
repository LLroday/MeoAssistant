'use strict';

/**
 * Game-agnostic Spatial Recovery Planner (Trail Retreat + Runtime TabooZones Lateral Detour).
 *
 * Responsibility (Single Responsibility):
 *  - Maintains a compact traversed position trail so when an entity gets stuck (e.g. under an overhang,
 *    corner, or dead-end), it can retreat along its actual known-clear path before climbing or detouring.
 *  - Maintains runtime TTL TabooZones around recent obstruction spots (expanding radius 1.6x on repeated
 *    hits) and synthesizes symmetric left/right lateral detour waypoints that clear all active taboo zones.
 *  - Zero dependency on game keys, UI, or specific map formats.
 */

function dist2d(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

function pointToSegmentDist(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-9) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function createRecoveryPlanner(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const maxTrail = Math.max(8, Math.round(Number(o.maxTrail ?? 48)));
  const minTrailSpacingPx = Math.max(1, Number(o.minTrailSpacingPx ?? 8));
  const tabooRadiusPx = Math.max(5, Number(o.tabooRadiusPx ?? 90));
  const baseDetourPx = Math.max(10, Number(o.baseDetourPx ?? 120));
  const maxDetourPx = Math.max(baseDetourPx, Number(o.maxDetourPx ?? 420));
  const tabooTtlMs = Math.max(5000, Number(o.tabooTtlMs ?? 60000));
  const maxDetoursPerWaypoint = Math.max(1, Math.round(Number(o.maxDetoursPerWaypoint ?? 2)));

  const trail = [];
  let zones = [];
  let detoursForCurrentWp = 0;

  const pruneZones = (now) => {
    zones = zones.filter((z) => now < z.expiresAt);
    return zones;
  };

  return {
    get trailLength() { return trail.length; },
    get detoursForCurrentWp() { return detoursForCurrentWp; },

    onWaypointChanged() {
      detoursForCurrentWp = 0;
    },

    recordPose(x, y, now = Date.now()) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      if (trail.length > 0) {
        const last = trail[trail.length - 1];
        if (dist2d(last.x, last.y, x, y) < minTrailSpacingPx) return;
      }
      trail.push({ x, y, ts: now });
      if (trail.length > maxTrail) trail.shift();
    },

    clearTrail() {
      trail.length = 0;
    },

    /**
     * Find a known-clear retreat point along the traversed trail within [minDistPx, maxDistPx] from (curX, curY).
     */
    getRetreatTarget(curX, curY, { minDistPx = 35, maxDistPx = 90 } = {}) {
      for (let i = trail.length - 1; i >= 0; i -= 1) {
        const p = trail[i];
        const d = dist2d(curX, curY, p.x, p.y);
        if (d >= minDistPx && d <= maxDistPx) {
          return { x: p.x, y: p.y, distPx: Math.round(d * 10) / 10 };
        }
      }
      // Fallback: pick farthest trail point if all are closer than minDistPx but >= 12px away
      let best = null;
      let bestD = 0;
      for (let i = trail.length - 1; i >= 0; i -= 1) {
        const p = trail[i];
        const d = dist2d(curX, curY, p.x, p.y);
        if (d > bestD && d <= maxDistPx) {
          best = p;
          bestD = d;
        }
      }
      if (best && bestD >= Math.min(12, minDistPx * 0.4)) {
        return { x: best.x, y: best.y, distPx: Math.round(bestD * 10) / 10 };
      }
      return null;
    },

    getActiveZones(now = Date.now()) {
      return pruneZones(now).map((z) => ({
        x: z.x,
        y: z.y,
        radiusPx: z.radiusPx,
        detourPx: z.detourPx,
        ttlMs: Math.max(0, z.expiresAt - now),
      }));
    },

    /**
     * Mark an obstruction spot as a temporary TabooZone.
     * Overlapping hits escalate the detour radius by 1.6x (capped at maxDetourPx).
     */
    markBlocked(x, y, now = Date.now()) {
      const active = pruneZones(now);
      const overlaps = active
        .filter((z) => dist2d(x, y, z.x, z.y) <= z.radiusPx)
        .map((z) => z.detourPx);
      const detourPx = overlaps.length > 0
        ? Math.min(maxDetourPx, Math.round(1.6 * Math.max(...overlaps)))
        : baseDetourPx;
      zones.push({
        x,
        y,
        radiusPx: tabooRadiusPx,
        detourPx,
        expiresAt: now + tabooTtlMs,
      });
      return { detourPx, activeCount: zones.length };
    },

    /**
     * Synthesize a left or right lateral detour waypoint perpendicular to (back -> goal)
     * that avoids all active TabooZones and satisfies optional edge/hazard predicates.
     */
    chooseLateralDetour({
      now = Date.now(),
      stuckX,
      stuckY,
      backX,
      backY,
      goalX,
      goalY,
      detourPx = baseDetourPx,
      isEdgeAllowed = null,
      isHazard = null,
    }) {
      if (detoursForCurrentWp >= maxDetoursPerWaypoint) return null;
      const dx = goalX - backX;
      const dy = goalY - backY;
      const len = Math.hypot(dx, dy);
      if (len < 1e-6) return null;

      const active = pruneZones(now);
      const isClear = (ax, ay, bx, by, exiting = false) => {
        for (const z of active) {
          if (exiting && dist2d(ax, ay, z.x, z.y) <= z.radiusPx) {
            if (dist2d(bx, by, z.x, z.y) <= z.radiusPx) return false;
            continue; // allow exiting the taboo circle we just retreated inside
          }
          if (pointToSegmentDist(z.x, z.y, ax, ay, bx, by) <= z.radiusPx) return false;
        }
        if (typeof isEdgeAllowed === 'function' && !isEdgeAllowed({ x: ax, y: ay }, { x: bx, y: by })) {
          return false;
        }
        return true;
      };

      const candidates = [];
      for (const [sign, side] of [[1, 'left'], [-1, 'right']]) {
        const nx = (dy / len) * sign;
        const ny = (-dx / len) * sign;
        const cx = Math.round((stuckX + nx * detourPx) * 10) / 10;
        const cy = Math.round((stuckY + ny * detourPx) * 10) / 10;
        if (isClear(backX, backY, cx, cy, true) && isClear(cx, cy, goalX, goalY, false)) {
          const hazardPenalty = typeof isHazard === 'function' && isHazard(cx, cy) ? 1 : 0;
          candidates.push({ x: cx, y: cy, side, detourPx, hazardPenalty });
        }
      }
      if (!candidates.length) return null;
      candidates.sort((a, b) => a.hazardPenalty - b.hazardPenalty);
      detoursForCurrentWp += 1;
      return candidates[0];
    },

    reset() {
      trail.length = 0;
      zones = [];
      detoursForCurrentWp = 0;
    },
  };
}

module.exports = { createRecoveryPlanner, pointToSegmentDist };
