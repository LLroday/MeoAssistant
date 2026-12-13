'use strict';

/**
 * Game-agnostic 3D Spatial Coverage Ledger.
 *
 * Responsibility (Single Responsibility):
 *  - Verifies whether target points of interest actually fell inside the agent's effective 3D
 *    sensor/action sphere (horizontal_dist^2 + altitude^2 <= radius^2) for a minimum continuous dwell time,
 *    rather than assuming "waypoint visited == area covered".
 *  - Tracks CONFIRMED (trusted altitude), ESTIMATED (unverified altitude), and UNCOVERED targets.
 *  - Emits structured summaries compatible with universal Run Reports.
 */

function dist2d(ax, ay, bx, by) {
  return Math.hypot(bx - ax, by - ay);
}

function createCoverageLedger(targets = [], opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const radius = Math.max(1, Number(o.radius ?? 100));
  const positionError = Math.max(0, Number(o.positionError ?? 0));
  const minDwellMs = Math.max(0, Number(o.minDwellSec ?? 1.5) * 1000);
  const maxGapMs = Math.max(200, Number(o.maxGapSec ?? 1.5) * 1000);
  const defaultScale = Math.max(1e-4, Number(o.metersPerPixel ?? 1));

  const targetMap = new Map();
  if (Array.isArray(targets)) {
    targets.forEach((t, idx) => {
      if (!t || typeof t !== 'object') return;
      const x = Number(t.x);
      const y = Number(t.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      const id = String(t.id ?? `target_${idx + 1}`);
      targetMap.set(id, {
        id,
        x,
        y,
        z: Number.isFinite(Number(t.z)) ? Number(t.z) : 0,
        label: String(t.label || t.name || id),
      });
    });
  }

  const confirmed = new Set();
  const estimated = new Set();
  const confirmedSince = new Map();
  const estimatedSince = new Map();
  const skippedWaypoints = [];
  let lastObserveTs = null;

  const updateChannel = ({ now, x, y, altitude, scale, rad, err, doneSet, sinceMap }) => {
    for (const [id, pt] of targetMap.entries()) {
      if (doneSet.has(id)) continue;
      const dHoriz = dist2d(x, y, pt.x, pt.y) * scale + err;
      const dz = Math.abs(altitude - pt.z);
      if ((dHoriz * dHoriz + dz * dz) > (rad * rad)) {
        sinceMap.delete(id);
        continue;
      }
      if (!sinceMap.has(id)) sinceMap.set(id, now);
      if ((now - sinceMap.get(id)) >= minDwellMs) {
        doneSet.add(id);
        sinceMap.delete(id);
      }
    }
  };

  return {
    get totalTargets() { return targetMap.size; },
    get confirmedCount() { return confirmed.size; },
    get estimatedCount() { return estimated.size; },

    interrupt() {
      confirmedSince.clear();
      estimatedSince.clear();
      lastObserveTs = null;
    },

    observe({
      now = Date.now(),
      x,
      y,
      altitude = 0,
      estimatedAltitude = null,
      altitudeTrusted = true,
      metersPerPixel = defaultScale,
    }) {
      if (lastObserveTs === null || now < lastObserveTs || (now - lastObserveTs) > maxGapMs) {
        confirmedSince.clear();
        estimatedSince.clear();
      }
      lastObserveTs = now;

      const px = Number(x);
      const py = Number(y);
      const scale = Number(metersPerPixel);
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(scale) || scale <= 0) {
        confirmedSince.clear();
        estimatedSince.clear();
        return;
      }

      const estAlt = estimatedAltitude !== null && estimatedAltitude !== undefined
        ? Number(estimatedAltitude)
        : Number(altitude);
      if (Number.isFinite(estAlt) && estAlt >= 0) {
        updateChannel({
          now, x: px, y: py, altitude: estAlt, scale, rad: radius, err: 0,
          doneSet: estimated, sinceMap: estimatedSince,
        });
      } else {
        estimatedSince.clear();
      }

      const alt = Number(altitude);
      if (altitudeTrusted && Number.isFinite(alt) && alt >= 0) {
        updateChannel({
          now, x: px, y: py, altitude: alt, scale, rad: radius, err: positionError,
          doneSet: confirmed, sinceMap: confirmedSince,
        });
      } else {
        confirmedSince.clear();
      }
    },

    recordSkippedWaypoint(wp) {
      if (!wp || typeof wp !== 'object') return;
      skippedWaypoints.push({
        x: Number(wp.x) || 0,
        y: Number(wp.y) || 0,
        index: wp.index ?? null,
        reason: String(wp.reason || 'skipped'),
        ts: Date.now(),
      });
    },

    getRows() {
      const rows = [];
      for (const pt of targetMap.values()) {
        const status = confirmed.has(pt.id)
          ? 'CONFIRMED'
          : (estimated.has(pt.id) ? 'ESTIMATED' : 'UNCOVERED');
        rows.push({ id: pt.id, label: pt.label, x: pt.x, y: pt.y, z: pt.z, status });
      }
      return rows;
    },

    getUncovered() {
      return this.getRows().filter((r) => r.status !== 'CONFIRMED');
    },

    getSummary() {
      const total = targetMap.size;
      const rows = this.getRows();
      const confirmedCnt = rows.filter((r) => r.status === 'CONFIRMED').length;
      const estimatedOnlyCnt = rows.filter((r) => r.status === 'ESTIMATED').length;
      const uncoveredCnt = rows.filter((r) => r.status === 'UNCOVERED').length;
      return {
        total,
        confirmed: confirmedCnt,
        estimatedOnly: estimatedOnlyCnt,
        uncovered: uncoveredCnt,
        confirmedRate: total > 0 ? Math.round((confirmedCnt / total) * 1000) / 1000 : 1,
        skippedWaypoints: skippedWaypoints.slice(),
        rows,
      };
    },

    toArtifact(title = '3D 空间覆盖率账本') {
      const s = this.getSummary();
      return {
        kind: 'coverage_ledger',
        title,
        summary: `已确认 ${s.confirmed}/${s.total} (${Math.round(s.confirmedRate * 100)}%) · 仅估算 ${s.estimatedOnly} · 未覆盖 ${s.uncovered}`,
        data: s,
      };
    },
  };
}

module.exports = { createCoverageLedger };
