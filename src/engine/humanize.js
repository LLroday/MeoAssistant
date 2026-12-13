'use strict';

/**
 * Humanized / anti-detection input simulation utilities.
 *
 * Provides truncated Gaussian spatial jitter, timing variance, hold-duration
 * jitter, pre-action reaction delays, and cubic Bézier mouse paths.
 *
 * Global default mode is `'off'` so existing deterministic / calibrated pixel
 * flows remain 100% unchanged unless explicitly opted in globally or per-flow.
 */

const HUMANIZE_PRESETS = {
  off: {
    mode: 'off',
    jitterPx: 0,
    timingPct: 0,
    holdJitterPct: 0,
    preDelayMinMs: 0,
    preDelayMaxMs: 0,
    curveMove: false,
    curveDurationMs: 0,
    hoverApproach: false,
    hoverSteps: 0,
  },
  light: {
    mode: 'light',
    jitterPx: 3,
    timingPct: 12,
    holdJitterPct: 15,
    preDelayMinMs: 12,
    preDelayMaxMs: 40,
    curveMove: true,
    curveDurationMs: 120,
    hoverApproach: false,
    hoverSteps: 0,
  },
  medium: {
    mode: 'medium',
    jitterPx: 6,
    timingPct: 22,
    holdJitterPct: 25,
    preDelayMinMs: 25,
    preDelayMaxMs: 85,
    curveMove: true,
    curveDurationMs: 180,
    hoverApproach: true,
    hoverSteps: 2,
  },
  heavy: {
    mode: 'heavy',
    jitterPx: 10,
    timingPct: 35,
    holdJitterPct: 35,
    preDelayMinMs: 45,
    preDelayMaxMs: 160,
    curveMove: true,
    curveDurationMs: 260,
    hoverApproach: true,
    hoverSteps: 3,
  },
};

const DEFAULT_HUMANIZE = { ...HUMANIZE_PRESETS.off };

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function sanitizeHumanize(raw, allowInherit = false) {
  if (!raw || typeof raw !== 'object') {
    return allowInherit ? { mode: 'inherit' } : { ...DEFAULT_HUMANIZE };
  }
  const mode = String(raw.mode || (allowInherit ? 'inherit' : 'off')).trim().toLowerCase();
  if (allowInherit && (mode === 'inherit' || mode === '')) {
    return { mode: 'inherit' };
  }
  if (HUMANIZE_PRESETS[mode]) {
    return { ...HUMANIZE_PRESETS[mode] };
  }
  if (mode === 'custom') {
    const preMin = clamp(Math.round(Number(raw.preDelayMinMs) || 0), 0, 2000);
    const preMax = clamp(Math.round(Number(raw.preDelayMaxMs) || 0), preMin, 3000);
    return {
      mode: 'custom',
      jitterPx: clamp(Number(raw.jitterPx) || 0, 0, 60),
      timingPct: clamp(Number(raw.timingPct) || 0, 0, 80),
      holdJitterPct: clamp(Number(raw.holdJitterPct) || 0, 0, 80),
      preDelayMinMs: preMin,
      preDelayMaxMs: preMax,
      curveMove: !!raw.curveMove,
      curveDurationMs: clamp(Math.round(Number(raw.curveDurationMs) || 0), 0, 1500),
      hoverApproach: !!raw.hoverApproach,
      hoverSteps: clamp(Math.round(Number(raw.hoverSteps) || 0), 0, 6),
    };
  }
  return allowInherit ? { mode: 'inherit' } : { ...DEFAULT_HUMANIZE };
}

/**
 * Resolve effective humanize profile from global config and per-flow override.
 * Per-flow `mode: 'inherit'` (or absent) inherits global settings.
 */
function resolveHumanizeConfig(globalHumanize, flowHumanize) {
  const g = sanitizeHumanize(globalHumanize, false);
  const f = sanitizeHumanize(flowHumanize, true);
  if (!f || f.mode === 'inherit') return g;
  return f;
}

/**
 * Box-Muller standard normal sample truncated to [-1, 1] (roughly 2.5 sigma).
 */
function gaussianRandom(rng = Math.random) {
  let u1 = rng();
  let u2 = rng();
  while (u1 <= 1e-7) u1 = rng();
  const z = Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  return clamp(z / 2.5, -1, 1);
}

/**
 * Apply truncated Gaussian 2D radial jitter within `radiusPx`, optionally clamped
 * to `{ minX, minY, maxX, maxY }` or `{ width, height }`.
 */
function jitterPoint(x, y, radiusPx, bounds = null, rng = Math.random) {
  const rx = Number(x) || 0;
  const ry = Number(y) || 0;
  const r = Number(radiusPx) || 0;
  if (r <= 0) return { x: Math.round(rx), y: Math.round(ry) };

  const dx = gaussianRandom(rng) * r;
  const dy = gaussianRandom(rng) * r;
  const dist = Math.hypot(dx, dy);
  const scale = dist > r && dist > 0 ? r / dist : 1;
  let nx = Math.round(rx + dx * scale);
  let ny = Math.round(ry + dy * scale);

  if (bounds && typeof bounds === 'object') {
    const minX = Number.isFinite(bounds.minX) ? bounds.minX : 0;
    const minY = Number.isFinite(bounds.minY) ? bounds.minY : 0;
    const maxX = Number.isFinite(bounds.maxX)
      ? bounds.maxX
      : Number.isFinite(bounds.width)
        ? Math.max(minX, bounds.width - 1)
        : Infinity;
    const maxY = Number.isFinite(bounds.maxY)
      ? bounds.maxY
      : Number.isFinite(bounds.height)
        ? Math.max(minY, bounds.height - 1)
        : Infinity;
    nx = clamp(nx, minX, maxX);
    ny = clamp(ny, minY, maxY);
  }
  return { x: nx, y: ny };
}

/**
 * Apply symmetric Gaussian timing jitter of +/- pct% around baseSec.
 */
function jitterDurationSec(baseSec, pct, minSec = 0.01, rng = Math.random) {
  const base = Number(baseSec) || 0;
  const p = Number(pct) || 0;
  if (base <= 0 || p <= 0) return Math.max(0, base);
  const factor = 1 + gaussianRandom(rng) * (p / 100);
  return Math.max(minSec, base * factor);
}

/**
 * Apply hold-duration jitter around baseSec (clamped to >= 0.015s).
 */
function jitterHoldSec(baseSec, pct, rng = Math.random) {
  const base = Number(baseSec) || 0;
  const p = Number(pct) || 0;
  if (base <= 0 || p <= 0) return Math.max(0, base);
  return jitterDurationSec(base, p, 0.015, rng);
}

/**
 * Sample a human reaction pre-action delay in seconds between [minMs, maxMs].
 */
function randomPreDelaySec(minMs, maxMs, rng = Math.random) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || 0);
  if (hi <= 0) return 0;
  if (lo === hi) return lo / 1000;
  const t = (rng() + rng()) / 2;
  return (lo + t * (hi - lo)) / 1000;
}

/**
 * Generate a natural cubic Bézier trajectory from (x1, y1) to (x2, y2) with
 * slight perpendicular bow, ease-out pacing, and exact endpoint landing.
 */
function bezierPoints(x1, y1, x2, y2, steps = 12, rng = Math.random) {
  const n = Math.max(2, Math.round(Number(steps) || 12));
  const dx = x2 - x1;
  const dy = y2 - y1;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return [{ x: Math.round(x2), y: Math.round(y2) }];

  const px = -dy / dist;
  const py = dx / dist;
  const bow = Math.min(48, Math.max(4, dist * (0.06 + rng() * 0.1))) * (rng() < 0.5 ? -1 : 1);

  const cx1 = x1 + dx * (0.25 + rng() * 0.15) + px * bow * (0.6 + rng() * 0.5);
  const cy1 = y1 + dy * (0.25 + rng() * 0.15) + py * bow * (0.6 + rng() * 0.5);
  const cx2 = x1 + dx * (0.65 + rng() * 0.15) + px * bow * (0.3 + rng() * 0.4);
  const cy2 = y1 + dy * (0.65 + rng() * 0.15) + py * bow * (0.3 + rng() * 0.4);

  const pts = [];
  for (let i = 1; i <= n; i += 1) {
    const rawT = i / n;
    const t = 1 - Math.pow(1 - rawT, 2.2);
    const u = 1 - t;
    const x = u * u * u * x1 + 3 * u * u * t * cx1 + 3 * u * t * t * cx2 + t * t * t * x2;
    const y = u * u * u * y1 + 3 * u * u * t * cy1 + 3 * u * t * t * cy2 + t * t * t * y2;
    if (i === n) {
      pts.push({ x: Math.round(x2), y: Math.round(y2) });
    } else {
      const tremorX = dist > 20 ? (rng() - 0.5) * 2 : 0;
      const tremorY = dist > 20 ? (rng() - 0.5) * 2 : 0;
      pts.push({ x: Math.round(x + tremorX), y: Math.round(y + tremorY) });
    }
  }
  return pts;
}

module.exports = {
  HUMANIZE_PRESETS,
  DEFAULT_HUMANIZE,
  sanitizeHumanize,
  resolveHumanizeConfig,
  gaussianRandom,
  jitterPoint,
  jitterDurationSec,
  jitterHoldSec,
  randomPreDelaySec,
  bezierPoints,
};
