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

function normalizeInset(raw) {
  if (!raw || typeof raw !== 'object') return { left: 0, top: 0, right: 0, bottom: 0 };
  const n = (v) => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? x : 0;
  };
  return {
    left: n(raw.left),
    top: n(raw.top),
    right: n(raw.right),
    bottom: n(raw.bottom),
  };
}

function computeCoordScale(coordRef, frameOrWin) {
  const refW = Number(coordRef?.refW || coordRef?.width || 0);
  const refH = Number(coordRef?.refH || coordRef?.height || 0);
  const actualW = Number(frameOrWin?.client_width ?? frameOrWin?.width ?? 0);
  const actualH = Number(frameOrWin?.client_height ?? frameOrWin?.height ?? 0);
  const fit = String(coordRef?.fit || 'stretch').trim().toLowerCase() === 'contain' ? 'contain' : 'stretch';
  const inset = normalizeInset(coordRef?.inset);
  if (!(refW > 0) || !(refH > 0) || !(actualW > 0) || !(actualH > 0)) {
    return { active: false, fit, ox: 0, oy: 0, sx: 1, sy: 1, refW: 0, refH: 0, actualW: actualW || 0, actualH: actualH || 0, inset };
  }
  const vpX = Math.min(actualW - 1, inset.left);
  const vpY = Math.min(actualH - 1, inset.top);
  const vpW = Math.max(1, actualW - inset.left - inset.right);
  const vpH = Math.max(1, actualH - inset.top - inset.bottom);

  let sx;
  let sy;
  let ox;
  let oy;
  if (fit === 'contain') {
    const s = Math.min(vpW / refW, vpH / refH);
    sx = s;
    sy = s;
    ox = vpX + (vpW - refW * s) / 2;
    oy = vpY + (vpH - refH * s) / 2;
  } else {
    sx = vpW / refW;
    sy = vpH / refH;
    ox = vpX;
    oy = vpY;
  }

  const hasOffset = Math.abs(ox) > 1 || Math.abs(oy) > 1;
  const hasScale = Math.abs(refW * sx - refW) > 2 || Math.abs(refH * sy - refH) > 2;
  const active = hasOffset || hasScale;
  if (!active) {
    return { active: false, fit, ox: 0, oy: 0, sx: 1, sy: 1, refW, refH, actualW, actualH, inset };
  }
  return {
    active: true,
    fit,
    ox,
    oy,
    sx,
    sy,
    refW,
    refH,
    actualW,
    actualH,
    inset,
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
  const ox = Number(sc.ox || 0);
  const oy = Number(sc.oy || 0);
  const px = sc.actualW > 0 ? clampInt(ox + nx * sc.sx, 0, sc.actualW - 1) : Math.round(ox + nx * sc.sx);
  const py = sc.actualH > 0 ? clampInt(oy + ny * sc.sy, 0, sc.actualH - 1) : Math.round(oy + ny * sc.sy);
  return { x: px, y: py };
}

function toLogicalPoint(x, y, sc) {
  const nx = Number(x || 0);
  const ny = Number(y || 0);
  if (!sc || !sc.active || !(sc.sx > 0) || !(sc.sy > 0)) return { x: nx, y: ny };
  const ox = Number(sc.ox || 0);
  const oy = Number(sc.oy || 0);
  return {
    x: Math.round((nx - ox) / sc.sx),
    y: Math.round((ny - oy) / sc.sy),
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
  const ox = Number(sc.ox || 0);
  const oy = Number(sc.oy || 0);
  const px = Math.max(0, Math.min(maxW - 1, Math.floor(ox + rx * sc.sx)));
  const py = Math.max(0, Math.min(maxH - 1, Math.floor(oy + ry * sc.sy)));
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
  const ox = Number(sc.ox || 0);
  const oy = Number(sc.oy || 0);
  return lines.map((ln) => {
    if (!ln || typeof ln !== 'object') return ln;
    const copy = { ...ln };
    if (Number.isFinite(Number(copy.x))) copy.x = Math.round((Number(copy.x) - ox) / sc.sx);
    if (Number.isFinite(Number(copy.y))) copy.y = Math.round((Number(copy.y) - oy) / sc.sy);
    if (copy.left !== undefined && Number.isFinite(Number(copy.left))) copy.left = Math.round((Number(copy.left) - ox) / sc.sx);
    if (copy.top !== undefined && Number.isFinite(Number(copy.top))) copy.top = Math.round((Number(copy.top) - oy) / sc.sy);
    if (copy.w !== undefined && Number.isFinite(Number(copy.w))) copy.w = Math.round(Number(copy.w) / sc.sx);
    if (copy.h !== undefined && Number.isFinite(Number(copy.h))) copy.h = Math.round(Number(copy.h) / sc.sy);
    if (copy.width !== undefined && Number.isFinite(Number(copy.width))) copy.width = Math.round(Number(copy.width) / sc.sx);
    if (copy.height !== undefined && Number.isFinite(Number(copy.height))) copy.height = Math.round(Number(copy.height) / sc.sy);
    return copy;
  });
}

function toLogicalBoxResult(res, sc) {
  if (!res || typeof res !== 'object' || !sc || !sc.active || !(sc.sx > 0) || !(sc.sy > 0)) return res;
  const ox = Number(sc.ox || 0);
  const oy = Number(sc.oy || 0);
  const out = { ...res };
  if (out.x !== undefined && Number.isFinite(Number(out.x))) out.x = Math.round((Number(out.x) - ox) / sc.sx);
  if (out.y !== undefined && Number.isFinite(Number(out.y))) out.y = Math.round((Number(out.y) - oy) / sc.sy);
  if (out.centerX !== undefined && Number.isFinite(Number(out.centerX))) out.centerX = Math.round((Number(out.centerX) - ox) / sc.sx);
  if (out.centerY !== undefined && Number.isFinite(Number(out.centerY))) out.centerY = Math.round((Number(out.centerY) - oy) / sc.sy);
  if (out.width !== undefined && Number.isFinite(Number(out.width))) out.width = Math.round(Number(out.width) / sc.sx);
  if (out.height !== undefined && Number.isFinite(Number(out.height))) out.height = Math.round(Number(out.height) / sc.sy);
  if (out.w !== undefined && Number.isFinite(Number(out.w))) out.w = Math.round(Number(out.w) / sc.sx);
  if (out.h !== undefined && Number.isFinite(Number(out.h))) out.h = Math.round(Number(out.h) / sc.sy);
  if (out.area !== undefined && Number.isFinite(Number(out.area))) out.area = Math.round(Number(out.area) / (sc.sx * sc.sy));
  if (Array.isArray(out.all)) out.all = out.all.map(m => toLogicalBoxResult(m, sc));
  if (Array.isArray(out.matches)) out.matches = out.matches.map((m) => toLogicalBoxResult(m, sc));
  if (Array.isArray(out.boxes)) out.boxes = out.boxes.map((b) => toLogicalBoxResult(b, sc));
  if (Array.isArray(out.rects)) out.rects = out.rects.map((r) => toLogicalBoxResult(r, sc));
  if (Array.isArray(out.lines)) out.lines = out.lines.map((l) => toLogicalBoxResult(l, sc));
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

const VALID_ANCHORS = new Set([
  'auto',
  'top-left', 'top-center', 'top-right',
  'middle-left', 'center', 'middle-right',
  'bottom-left', 'bottom-center', 'bottom-right',
]);

const VALID_COORD_FITS = new Set(['stretch', 'contain', 'edge_auto']);

function normalizeAnchor(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
  return VALID_ANCHORS.has(s) ? s : 'auto';
}

function normalizeCoordFit(raw, fallback = 'stretch') {
  const s = String(raw || '').trim().toLowerCase().replace(/-/g, '_');
  return VALID_COORD_FITS.has(s) ? s : fallback;
}

/**
 * Infer a 9-slice HUD anchor from a logical point (x, y) in reference dimensions (refW x refH).
 * Corners/edges within 24% of the screen border anchor to that edge; interior points anchor to center.
 */
function inferAnchorFromPoint(x, y, refW, refH) {
  const rx = Number(x || 0) / Math.max(1, Number(refW || 1920));
  const ry = Number(y || 0) / Math.max(1, Number(refH || 1080));
  const h = rx < 0.24 ? 'left' : (rx > 0.76 ? 'right' : 'center');
  const v = ry < 0.24 ? 'top' : (ry > 0.76 ? 'bottom' : 'middle');
  if (h === 'center' && v === 'middle') return 'center';
  return `${v}-${h}`;
}

function parseAnchorAxes(anchor) {
  const a = normalizeAnchor(anchor);
  if (a === 'center') return { v: 'middle', h: 'center' };
  const parts = a.split('-');
  return { v: parts[0] || 'middle', h: parts[1] || 'center' };
}

/**
 * Project a logical point (x, y) from reference space (refW x refH) to actual physical space (actualW x actualH)
 * supporting `stretch`, `contain`, and 9-slice `edge_auto` (uniform short-edge scale + corner/edge pinning).
 * Identical to proportional scaling whenever actual aspect ratio matches ref aspect ratio within 2%.
 */
function projectAnchoredPoint(x, y, refW, refH, actualW, actualH, fit = 'edge_auto', anchor = 'auto') {
  const nx = Number(x || 0);
  const ny = Number(y || 0);
  const rw = Number(refW || 0);
  const rh = Number(refH || 0);
  const aw = Number(actualW || 0);
  const ah = Number(actualH || 0);
  if (!(rw > 0) || !(rh > 0) || !(aw > 0) || !(ah > 0)) {
    return { x: Math.round(nx), y: Math.round(ny), anchor: normalizeAnchor(anchor) };
  }
  const normFit = normalizeCoordFit(fit, 'edge_auto');
  const normAnchor = normalizeAnchor(anchor);
  const refAspect = rw / rh;
  const actAspect = aw / ah;
  const aspectDelta = Math.abs(actAspect - refAspect) / refAspect;

  if (normFit === 'stretch' || (aspectDelta <= 0.02 && normAnchor === 'auto')) {
    return {
      x: clampInt(nx * (aw / rw), 0, aw - 1),
      y: clampInt(ny * (ah / rh), 0, ah - 1),
      anchor: normAnchor === 'auto' ? inferAnchorFromPoint(nx, ny, rw, rh) : normAnchor,
    };
  }

  const s = Math.min(aw / rw, ah / rh);
  if (normFit === 'contain') {
    const ox = (aw - rw * s) / 2;
    const oy = (ah - rh * s) / 2;
    return {
      x: clampInt(ox + nx * s, 0, aw - 1),
      y: clampInt(oy + ny * s, 0, ah - 1),
      anchor: 'center',
    };
  }

  // `edge_auto` 9-slice projection
  const resolved = normAnchor === 'auto' ? inferAnchorFromPoint(nx, ny, rw, rh) : normAnchor;
  const { v, h } = parseAnchorAxes(resolved);
  let px;
  if (h === 'left') px = nx * s;
  else if (h === 'right') px = aw - (rw - nx) * s;
  else px = aw / 2 + (nx - rw / 2) * s;

  let py;
  if (v === 'top') py = ny * s;
  else if (v === 'bottom') py = ah - (rh - ny) * s;
  else py = ah / 2 + (ny - rh / 2) * s;

  return {
    x: clampInt(px, 0, aw - 1),
    y: clampInt(py, 0, ah - 1),
    anchor: resolved,
  };
}

/**
 * Inverse projection from physical window point (px, py) back to logical reference space (refW x refH).
 */
function unprojectAnchoredPoint(px, py, refW, refH, actualW, actualH, fit = 'edge_auto', anchor = 'auto') {
  const x = Number(px || 0);
  const y = Number(py || 0);
  const rw = Number(refW || 0);
  const rh = Number(refH || 0);
  const aw = Number(actualW || 0);
  const ah = Number(actualH || 0);
  if (!(rw > 0) || !(rh > 0) || !(aw > 0) || !(ah > 0)) {
    return { x: Math.round(x), y: Math.round(y), anchor: normalizeAnchor(anchor) };
  }
  const normFit = normalizeCoordFit(fit, 'edge_auto');
  const normAnchor = normalizeAnchor(anchor);
  const refAspect = rw / rh;
  const actAspect = aw / ah;
  const aspectDelta = Math.abs(actAspect - refAspect) / refAspect;

  if (normFit === 'stretch' || (aspectDelta <= 0.02 && normAnchor === 'auto')) {
    const lx = clampInt((x * rw) / aw, 0, rw - 1);
    const ly = clampInt((y * rh) / ah, 0, rh - 1);
    return { x: lx, y: ly, anchor: normAnchor === 'auto' ? inferAnchorFromPoint(lx, ly, rw, rh) : normAnchor };
  }

  const s = Math.min(aw / rw, ah / rh);
  if (normFit === 'contain') {
    const ox = (aw - rw * s) / 2;
    const oy = (ah - rh * s) / 2;
    return {
      x: clampInt((x - ox) / s, 0, rw - 1),
      y: clampInt((y - oy) / s, 0, rh - 1),
      anchor: 'center',
    };
  }

  const resolved = normAnchor === 'auto' ? inferAnchorFromPoint(x, y, aw, ah) : normAnchor;
  const { v, h } = parseAnchorAxes(resolved);
  let lx;
  if (h === 'left') lx = x / s;
  else if (h === 'right') lx = rw - (aw - x) / s;
  else lx = rw / 2 + (x - aw / 2) / s;

  let ly;
  if (v === 'top') ly = y / s;
  else if (v === 'bottom') ly = rh - (ah - y) / s;
  else ly = rh / 2 + (y - ah / 2) / s;

  return {
    x: clampInt(lx, 0, rw - 1),
    y: clampInt(ly, 0, rh - 1),
    anchor: resolved,
  };
}

/**
 * Project a logical region "x,y,w,h" into physical dimensions honoring `stretch`, `contain`, or `edge_auto`.
 */
function projectAnchoredRegion(region, refW, refH, actualW, actualH, fit = 'edge_auto', anchor = 'auto') {
  if (!region) return '';
  const str = typeof region === 'string'
    ? region.trim()
    : (Array.isArray(region) ? region.join(',') : `${region.x ?? 0},${region.y ?? 0},${region.w ?? region.width ?? 0},${region.h ?? region.height ?? 0}`);
  const parts = str.split(',').map((v) => Number(String(v).trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return str;
  const [rx, ry, rwBox, rhBox] = parts;
  const rw = Number(refW || 0);
  const rh = Number(refH || 0);
  const aw = Number(actualW || 0);
  const ah = Number(actualH || 0);
  if (!(rw > 0) || !(rh > 0) || !(aw > 0) || !(ah > 0)) return str;

  const normFit = normalizeCoordFit(fit, 'edge_auto');
  const refAspect = rw / rh;
  const actAspect = aw / ah;
  const aspectDelta = Math.abs(actAspect - refAspect) / refAspect;
  const s = (normFit === 'stretch' || aspectDelta <= 0.02)
    ? { sx: aw / rw, sy: ah / rh }
    : { sx: Math.min(aw / rw, ah / rh), sy: Math.min(aw / rw, ah / rh) };

  const cx = rx + rwBox / 2;
  const cy = ry + rhBox / 2;
  const pc = projectAnchoredPoint(cx, cy, rw, rh, aw, ah, normFit, anchor);
  const pw = Math.max(1, Math.round(rwBox * s.sx));
  const ph = Math.max(1, Math.round(rhBox * s.sy));
  const px = clampInt(pc.x - pw / 2, 0, Math.max(0, aw - 1));
  const py = clampInt(pc.y - ph / 2, 0, Math.max(0, ah - 1));
  const clampedW = Math.max(1, Math.min(pw, aw - px));
  const clampedH = Math.max(1, Math.min(ph, ah - py));
  return `${px},${py},${clampedW},${clampedH}`;
}

function projectAnchoredPointsSpec(pointsSpec, refW, refH, actualW, actualH, fit = 'edge_auto', anchor = 'auto') {
  if (!pointsSpec || typeof pointsSpec !== 'string') return pointsSpec;
  return pointsSpec
    .split(';')
    .map((entry) => {
      const s = entry.trim();
      if (!s) return '';
      const parts = s.split(',').map((t) => t.trim());
      if (parts.length < 3) return s;
      const x = Number(parts[0]);
      const y = Number(parts[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return s;
      const p = projectAnchoredPoint(x, y, refW, refH, actualW, actualH, fit, anchor);
      return [p.x, p.y, ...parts.slice(2)].join(',');
    })
    .filter(Boolean)
    .join(';');
}

function toLogicalRegion(region, sc) {
  if (!region || !sc || !sc.active || !(sc.sx > 0) || !(sc.sy > 0)) return region;
  const str = typeof region === 'string' ? region.trim() : String(region);
  const parts = str.split(',').map((v) => Number(String(v).trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return str;
  const [px, py, pw, ph] = parts;
  const ox = Number(sc.ox || 0);
  const oy = Number(sc.oy || 0);
  const lx = Math.round((px - ox) / sc.sx);
  const ly = Math.round((py - oy) / sc.sy);
  const lw = Math.max(1, Math.round(pw / sc.sx));
  const lh = Math.max(1, Math.round(ph / sc.sy));
  return `${lx},${ly},${lw},${lh}`;
}

module.exports = {
  VALID_ANCHORS,
  VALID_COORD_FITS,
  normalizeAnchor,
  normalizeCoordFit,
  inferAnchorFromPoint,
  projectAnchoredPoint,
  unprojectAnchoredPoint,
  projectAnchoredRegion,
  projectAnchoredPointsSpec,
  computeCoordScale,
  toPhysicalPoint,
  toLogicalPoint,
  toPhysicalRegion,
  toLogicalRegion,
  toPhysicalPointsSpec,
  scaleAreaThreshold,
  adaptScalesParam,
  toLogicalOcrLines,
  toLogicalBoxResult,
};
