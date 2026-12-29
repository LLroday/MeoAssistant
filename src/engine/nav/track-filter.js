'use strict';

const { dist2d, bearingDeg } = require('../route-follower');

/**
 * Removes localization jumps from a recorded, time-stamped track.
 *
 * A map tracker can briefly lock onto the wrong part of the map. Such wrong fixes often form short
 * self-consistent clusters, so a per-point distance check is not enough. Instead this finds the longest
 * chain of points in which every link is reachable at a plausible speed (learned from the track itself);
 * whatever is not on that chain is a jump.
 *
 * - A long consistent run before/after the chain (e.g. a real fast-travel while recording) is kept as its own segment.
 * - Vertical displacement of removed points really happened, so it is carried over to the next kept point.
 * - If too much would be removed, nothing is, and `skippedReason` says why.
 */
function filterTrackJumps(points, times, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const slackPx = Math.max(1, Number(o.slackPx ?? 28));
  const speedFactor = Math.max(1, Number(o.speedFactor ?? 2));
  const lookback = Math.max(10, Math.round(Number(o.lookback ?? 240)));
  const minSegmentPoints = Math.max(3, Math.round(Number(o.minSegmentPoints ?? 20)));
  const minSegmentMs = Math.max(0, Number(o.minSegmentMs ?? 10000));
  const maxRemovedRatio = Math.max(0, Math.min(1, Number(o.maxRemovedRatio ?? 0.3)));

  const src = Array.isArray(points) ? points : [];
  const n = src.length;
  const untouched = (skippedReason = '') => ({ segments: n ? [src] : [], removed: [], skippedReason });
  if (n < 5) return untouched();
  if (!Array.isArray(times) || times.length !== n || !times.every((t) => Number.isFinite(t))) {
    return untouched('missing_timestamps');
  }

  const dtSec = (a, b) => Math.max(0.05, (times[b] - times[a]) / 1000);
  const dist = (a, b) => dist2d(src[a].x, src[a].y, src[b].x, src[b].y);
  const speeds = [];
  for (let i = 1; i < n; i += 1) {
    const d = dist(i - 1, i);
    if (d > 0) speeds.push(d / dtSec(i - 1, i));
  }
  if (!speeds.length) return untouched();
  speeds.sort((a, b) => a - b);
  const maxSpeed = speeds[Math.floor((speeds.length - 1) * 0.9)] * speedFactor;
  const reachable = (a, b) => dist(a, b) <= slackPx + maxSpeed * dtSec(a, b);

  const longestChain = (from, to) => {
    const len = new Array(to - from + 1).fill(1);
    const prev = new Array(to - from + 1).fill(-1);
    let best = from;
    for (let i = from; i <= to; i += 1) {
      for (let j = i - 1; j >= Math.max(from, i - lookback); j -= 1) {
        if (len[j - from] + 1 > len[i - from] && reachable(j, i)) {
          len[i - from] = len[j - from] + 1;
          prev[i - from] = j;
        }
      }
      if (len[i - from] > len[best - from]) best = i;
    }
    const chain = [];
    for (let i = best; i >= 0; i = prev[i - from]) chain.push(i);
    return chain.reverse();
  };

  const collect = (from, to) => {
    if (to - from + 1 < minSegmentPoints) return [];
    const chain = longestChain(from, to);
    const first = chain[0];
    const last = chain[chain.length - 1];
    if (chain.length < minSegmentPoints || times[last] - times[first] < minSegmentMs) return [];
    return [...collect(from, first - 1), chain, ...collect(last + 1, to)];
  };

  const main = longestChain(0, n - 1);
  const chains = [...collect(0, main[0] - 1), main, ...collect(main[main.length - 1] + 1, n - 1)];
  const keptCount = chains.reduce((sum, c) => sum + c.length, 0);
  if (keptCount === n && chains.length === 1) return untouched();
  if ((n - keptCount) / n > maxRemovedRatio) return untouched('too_many_jumps');

  const kept = new Set(chains.flat());
  const removed = [];
  for (let i = 0; i < n; i += 1) if (!kept.has(i)) removed.push(i);

  const segments = chains.map((chain) => {
    const out = [];
    for (let k = 0; k < chain.length; k += 1) {
      const pt = { ...src[chain[k]] };
      const prevIdx = k > 0 ? chain[k - 1] : chain[k];
      if (k > 0 && chain[k] - prevIdx > 1) {
        let carried = Number(pt.deltaZ) || 0;
        for (let i = prevIdx + 1; i < chain[k]; i += 1) carried += Number(src[i].deltaZ) || 0;
        carried = Math.round(carried * 10) / 10;
        if (Math.abs(carried) >= 0.1) pt.deltaZ = carried;
        else delete pt.deltaZ;
        // The recorded heading pointed from the jump, not from the last good point
        const from = src[prevIdx];
        if (dist2d(from.x, from.y, pt.x, pt.y) >= 6) {
          pt.heading = Math.round(bearingDeg(from.x, from.y, pt.x, pt.y) * 10) / 10;
        } else {
          delete pt.heading;
        }
      }
      out.push(pt);
    }
    return out;
  });

  return { segments, removed, skippedReason: '' };
}

module.exports = { filterTrackJumps };
