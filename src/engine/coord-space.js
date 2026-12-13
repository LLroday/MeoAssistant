'use strict';

/**
 * GAP-29: Transparent Bidirectional Virtual Coordinate Space
 *
 * Allows flows authored at a reference client resolution (e.g. 1812x1017 or 1920x1080)
 * to run transparently on any actual window/session resolution (e.g. a 1280x720 low-overhead
 * Child Session where `window.resize` clamped the window aspect-preservingly to fit the work area).
 *
 * - Logical -> Physical: input clicks/moves/drags/scrolls, vision regions, pixel probe points,
 *   template matching scale factors, and area/pixel-count thresholds.
 * - Physical -> Logical: OCR line boxes/centers, template match boxes/centers, color centers,
 *   blob centroids, and ONNX detection boxes.
 *
 * Inactive (no-op identity transform) whenever no coordRef is configured or actual size already
 * matches refW x refH within +-2 px, guaranteeing zero double-scaling for flows that compute
 * proportional coordinates manually.
 */

function computeCoordScale(coordRef, frameOrWin) {
  const refW = Number(coordRef?.refW || coordRef?.width || 0);
  const refH = Number(coordRef?.refH || coordRef?.height || 0);
  const actualW = Number(frameOrWin?.client_width ?? frameOrWin?.width ?? 0);
  const actualH = Number(frameOrWin?.client_height ?? frameOrWin?.height ?? 0);
  if (!(refW > 0) || !(refH > 0) || !(actualW > 0) || !(actualH > 0)) {
    return { active: false, sx: 1, sy: 1, refW: 0, refH: 0, actualW: actualW || 0, actualH: actualH || 0 };
  }
  const active = Math.abs(actualW - refW) > 2 || Math.abs(actualH - refH) > 2;
  if (!active) {
    return { active: false, sx: 1, sy: 1, refW, refH, actualW, actualH };
  }
  return {
    active: true,
    sx: actualW / refW,
    sy: actualH / refH,
    refW,
    refH,
    actualW,
    actualH,
  };
}

function clampInt(v, lo, hi) {
  const n = Math.round(Number(v) || 0);
  if (hi < lo) return lo;
  return Math.max(lo, Math.min(hi, n));
}

function toPhysicalPoint(x, y, sc) {
  const nx = Number(x || 0);
  const ny = Number(y || 0);
  if (!sc || !sc.active) return { x: nx, y: ny };
  const px = sc.actualW > 0 ? clampInt(nx * sc.sx, 0, sc.actualW - 1) : Math.round(nx * sc.sx);
  const py = sc.actualH > 0 ? clampInt(ny * sc.sy, 0, sc.actualH - 1) : Math.round(ny * sc.sy);
  return { x: px, y: py };
}

function toLogicalPoint(x, y, sc) {
  const nx = Number(x || 0);
  const ny = Number(y || 0);
  if (!sc || !sc.active || !(sc.sx > 0) || !(sc.sy > 0)) return { x: nx, y: ny };
  return {
    x: Math.round(nx / sc.sx),
    y: Math.round(ny / sc.sy),
  };
}

function toPhysicalRegion(region, sc) {
  if (!region) return '';
  const str = typeof region === 'string'
    ? region.trim()
    : (Array.isArray(region)
      ? region.slice(0, 4).join(',')
      : (typeof region === 'object' ? `${region.x ?? 0},${region.y ?? 0},${region.w ?? 0},${region.h ?? 0}` : String(region).trim()));
  if (!str) return '';
  if (!sc || !sc.active) return str;
  const parts = str.split(/[,\s]+/).filter(Boolean).map(Number);
  if (parts.length < 4 || parts.slice(0, 4).some((n) => !Number.isFinite(n))) return str;
  const [rx, ry, rw, rh] = parts;
  // Preserve fractional [0..1] normalized regions untouched if ever used.
  if (rx >= 0 && ry >= 0 && rw > 0 && rh > 0 && rx <= 1 && ry <= 1 && rw <= 1 && rh <= 1) {
    return str;
  }
  const maxW = Math.max(1, Math.round(sc.actualW));
  const maxH = Math.max(1, Math.round(sc.actualH));
  const px = Math.max(0, Math.min(maxW - 1, Math.floor(rx * sc.sx)));
  const py = Math.max(0, Math.min(maxH - 1, Math.floor(ry * sc.sy)));
  const pw = Math.max(1, Math.min(maxW - px, Math.ceil(rw * sc.sx)));
  const ph = Math.max(1, Math.min(maxH - py, Math.ceil(rh * sc.sy)));
  return `${px},${py},${pw},${ph}`;
}

function toPhysicalPointsSpec(pointsSpec, sc) {
  if (!pointsSpec || !sc || !sc.active) return pointsSpec;
  if (typeof pointsSpec === 'string') {
    const rawLines = pointsSpec.split(/[\r\n;]+/);
    const out = [];
    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('#') && !line.includes(',')) {
        out.push(line);
        continue;
      }
      const parts = line.split(/[,\s\t]+/).filter(Boolean);
      if (parts.length < 3) {
        out.push(line);
        continue;
      }
      const lx = Number(parts[0]);
      const ly = Number(parts[1]);
      if (!Number.isFinite(lx) || !Number.isFinite(ly)) {
        out.push(line);
        continue;
      }
      const pt = toPhysicalPoint(lx, ly, sc);
      out.push(`${pt.x},${pt.y},${parts.slice(2).join(',')}`);
    }
    return out.join(';');
  }
  if (Array.isArray(pointsSpec)) {
    return pointsSpec.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const pt = toPhysicalPoint(item.x, item.y, sc);
      return { ...item, x: pt.x, y: pt.y };
    });
  }
  return pointsSpec;
}

function scaleAreaThreshold(countOrArea, sc, minFloor = 1) {
  const v = Number(countOrArea || 0);
  if (!sc || !sc.active || !(v > 0)) return v;
  return Math.max(minFloor, Math.round(v * sc.sx * sc.sy));
}

function adaptScalesParam(scalesStr, sc) {
  const raw = String(scalesStr ?? '1.0').trim() || '1.0';
  if (!sc || !sc.active) return raw;
  const tokens = raw.split(/[,\s]+/).filter(Boolean);
  // Only auto-adapt when caller left the default single 1.0 scale.
  const isDefaultOne = tokens.length === 0 || (tokens.length === 1 && Math.abs(Number(tokens[0]) - 1) < 1e-4);
  if (!isDefaultOne) return raw;
  const mid = (sc.sx + sc.sy) / 2;
  const cands = [mid, mid * 0.97, mid * 1.03]
    .map((v) => Math.max(0.25, Math.min(3.0, v)))
    .map((v) => Number(v.toFixed(3)));
  return [...new Set(cands)].join(',');
}

function toLogicalOcrLines(lines, sc) {
  if (!Array.isArray(lines) || !sc || !sc.active || !(sc.sx > 0) || !(sc.sy > 0)) return lines;
  return lines.map((ln) => {
    if (!ln || typeof ln !== 'object') return ln;
    const copy = { ...ln };
    if (Number.isFinite(Number(copy.x))) copy.x = Math.round(Number(copy.x) / sc.sx);
    if (Number.isFinite(Number(copy.y))) copy.y = Math.round(Number(copy.y) / sc.sy);
    if (copy.left !== undefined && Number.isFinite(Number(copy.left))) copy.left = Math.round(Number(copy.left) / sc.sx);
    if (copy.top !== undefined && Number.isFinite(Number(copy.top))) copy.top = Math.round(Number(copy.top) / sc.sy);
    if (copy.w !== undefined && Number.isFinite(Number(copy.w))) copy.w = Math.round(Number(copy.w) / sc.sx);
    if (copy.h !== undefined && Number.isFinite(Number(copy.h))) copy.h = Math.round(Number(copy.h) / sc.sy);
    if (copy.width !== undefined && Number.isFinite(Number(copy.width))) copy.width = Math.round(Number(copy.width) / sc.sx);
    if (copy.height !== undefined && Number.isFinite(Number(copy.height))) copy.height = Math.round(Number(copy.height) / sc.sy);
    return copy;
  });
}

function toLogicalBoxResult(res, sc) {
  if (!res || typeof res !== 'object' || !sc || !sc.active || !(sc.sx > 0) || !(sc.sy > 0)) return res;
  const out = { ...res };
  if (out.x !== undefined && Number.isFinite(Number(out.x))) out.x = Math.round(Number(out.x) / sc.sx);
  if (out.y !== undefined && Number.isFinite(Number(out.y))) out.y = Math.round(Number(out.y) / sc.sy);
  if (out.centerX !== undefined && Number.isFinite(Number(out.centerX))) out.centerX = Math.round(Number(out.centerX) / sc.sx);
  if (out.centerY !== undefined && Number.isFinite(Number(out.centerY))) out.centerY = Math.round(Number(out.centerY) / sc.sy);
  if (out.width !== undefined && Number.isFinite(Number(out.width))) out.width = Math.round(Number(out.width) / sc.sx);
  if (out.height !== undefined && Number.isFinite(Number(out.height))) out.height = Math.round(Number(out.height) / sc.sy);
  if (out.w !== undefined && Number.isFinite(Number(out.w))) out.w = Math.round(Number(out.w) / sc.sx);
  if (out.h !== undefined && Number.isFinite(Number(out.h))) out.h = Math.round(Number(out.h) / sc.sy);
  if (out.area !== undefined && Number.isFinite(Number(out.area))) out.area = Math.round(Number(out.area) / (sc.sx * sc.sy));
  if (Array.isArray(out.matches)) out.matches = out.matches.map((m) => toLogicalBoxResult(m, sc));
  if (Array.isArray(out.boxes)) out.boxes = out.boxes.map((b) => toLogicalBoxResult(b, sc));
  if (Array.isArray(out.blobs)) out.blobs = out.blobs.map((b) => toLogicalBoxResult(b, sc));
  if (out.best && typeof out.best === 'object') out.best = toLogicalBoxResult(out.best, sc);
  if (Array.isArray(out.samples)) {
    out.samples = out.samples.map((s) => {
      if (!s || typeof s !== 'object') return s;
      const p = toLogicalPoint(s.x, s.y, sc);
      return { ...s, x: p.x, y: p.y };
    });
  }
  return out;
}

module.exports = {
  computeCoordScale,
  toPhysicalPoint,
  toLogicalPoint,
  toPhysicalRegion,
  toPhysicalPointsSpec,
  scaleAreaThreshold,
  adaptScalesParam,
  toLogicalOcrLines,
  toLogicalBoxResult,
};
