'use strict';

/**
 * Game-agnostic Resolution-Independent Bounding Box Geometry Primitive.
 *
 * Responsibility (Single Responsibility):
 *  - Provides ergonomic geometric manipulation over screen/client bounding boxes (`scale`, `copy`,
 *    `relativePoint`, `inBoundary`, `closestDistance`, `scaleForResolution`, `toRegionString`).
 *  - Converts cleanly to/from MeoAssistant region strings ("x,y,w,h") and click-through overlay boxes.
 */

class Box {
  constructor(x, y, width = 1, height = 1, confidence = 1.0, name = '') {
    this.x = Math.round(Number(x) || 0);
    this.y = Math.round(Number(y) || 0);
    this.width = Math.max(1, Math.round(Number(width) || 1));
    this.height = Math.max(1, Math.round(Number(height) || 1));
    this.confidence = Number.isFinite(Number(confidence)) ? Number(confidence) : 1.0;
    this.name = String(name || '');
  }

  get w() { return this.width; }
  get h() { return this.height; }
  get score() { return this.confidence; }
  get right() { return this.x + this.width; }
  get bottom() { return this.y + this.height; }

  area() {
    return this.width * this.height;
  }

  center() {
    return {
      x: Math.round(this.x + this.width * 0.5),
      y: Math.round(this.y + this.height * 0.5),
    };
  }

  relativePoint(rx = 0.5, ry = 0.5) {
    return {
      x: Math.round(this.x + this.width * Number(rx)),
      y: Math.round(this.y + this.height * Number(ry)),
    };
  }

  scale(widthRatio, heightRatio = widthRatio) {
    const wr = Math.max(0.01, Number(widthRatio) || 1);
    const hr = Math.max(0.01, Number(heightRatio) || wr);
    const cx = this.x + this.width * 0.5;
    const cy = this.y + this.height * 0.5;
    const nw = Math.max(1, Math.round(this.width * wr));
    const nh = Math.max(1, Math.round(this.height * hr));
    return new Box(
      Math.max(0, Math.round(cx - nw * 0.5)),
      Math.max(0, Math.round(cy - nh * 0.5)),
      nw,
      nh,
      this.confidence,
      this.name,
    );
  }

  copy(patch = {}) {
    const p = patch && typeof patch === 'object' ? patch : {};
    const nx = p.x !== undefined ? Number(p.x) : this.x + (Number(p.xOffset) || 0);
    const ny = p.y !== undefined ? Number(p.y) : this.y + (Number(p.yOffset) || 0);
    const nw = p.width !== undefined
      ? Number(p.width)
      : (p.w !== undefined ? Number(p.w) : this.width + (Number(p.widthOffset) || 0));
    const nh = p.height !== undefined
      ? Number(p.height)
      : (p.h !== undefined ? Number(p.h) : this.height + (Number(p.heightOffset) || 0));
    return new Box(
      Math.max(0, Math.round(nx)),
      Math.max(0, Math.round(ny)),
      Math.max(1, Math.round(nw)),
      Math.max(1, Math.round(nh)),
      p.confidence !== undefined ? p.confidence : this.confidence,
      p.name !== undefined ? p.name : this.name,
    );
  }

  scaleForResolution(baseW, baseH, curW, curH) {
    const bw = Math.max(1, Number(baseW) || 1);
    const bh = Math.max(1, Number(baseH) || 1);
    const cw = Math.max(1, Number(curW) || bw);
    const ch = Math.max(1, Number(curH) || bh);
    const sx = cw / bw;
    const sy = ch / bh;
    return new Box(
      Math.round(this.x * sx),
      Math.round(this.y * sy),
      Math.max(1, Math.round(this.width * sx)),
      Math.max(1, Math.round(this.height * sy)),
      this.confidence,
      this.name,
    );
  }

  containsBox(other) {
    if (!other) return false;
    const ox = Number(other.x) || 0;
    const oy = Number(other.y) || 0;
    const ow = Number(other.width ?? other.w ?? 0);
    const oh = Number(other.height ?? other.h ?? 0);
    return this.x <= ox && this.y <= oy && this.right >= ox + ow && this.bottom >= oy + oh;
  }

  inBoundary(boxes = []) {
    return (Array.isArray(boxes) ? boxes : []).filter((b) => this.containsBox(b));
  }

  closestDistance(other) {
    if (!other) return Infinity;
    const ox = Number(other.x) || 0;
    const oy = Number(other.y) || 0;
    const or = ox + Number(other.width ?? other.w ?? 0);
    const ob = oy + Number(other.height ?? other.h ?? 0);
    const dx = Math.max(0, Math.max(this.x, ox) - Math.min(this.right, or));
    const dy = Math.max(0, Math.max(this.y, oy) - Math.min(this.bottom, ob));
    return Math.hypot(dx, dy);
  }

  centerDistance(other) {
    if (!other) return Infinity;
    const c1 = this.center();
    const c2 = typeof other.center === 'function'
      ? other.center()
      : { x: (Number(other.x) || 0) + Number(other.width ?? other.w ?? 0) * 0.5, y: (Number(other.y) || 0) + Number(other.height ?? other.h ?? 0) * 0.5 };
    return Math.hypot(c2.x - c1.x, c2.y - c1.y);
  }

  toRegionString() {
    return `${this.x},${this.y},${this.width},${this.height}`;
  }

  toNormalizedRegion(frameW, frameH) {
    const fw = Math.max(1, Number(frameW) || 1);
    const fh = Math.max(1, Number(frameH) || 1);
    const f = (v) => Math.max(0, Math.min(1, v)).toFixed(4);
    return `${f(this.x / fw)},${f(this.y / fh)},${f(this.width / fw)},${f(this.height / fh)}`;
  }

  toOverlayBox(color = '#22d3ee') {
    const scoreStr = Number.isFinite(this.confidence) ? ` ${Math.round(this.confidence * 100)}%` : '';
    return {
      x: this.x,
      y: this.y,
      w: this.width,
      h: this.height,
      label: `${this.name || 'box'}${scoreStr}`.trim(),
      color,
    };
  }
}

function createBox(a, b, c, d, opts = {}) {
  if (a instanceof Box) return a.copy();
  if (typeof a === 'string') {
    const parts = a.split(',').map((s) => Number(s.trim()));
    if (parts.length >= 4 && parts.every(Number.isFinite)) {
      return new Box(parts[0], parts[1], parts[2], parts[3], b?.confidence ?? 1.0, b?.name ?? '');
    }
  }
  if (a && typeof a === 'object') {
    const w = a.width ?? a.w ?? (a.toX !== undefined ? a.toX - a.x : 1);
    const h = a.height ?? a.h ?? (a.toY !== undefined ? a.toY - a.y : 1);
    return new Box(a.x, a.y, w, h, a.confidence ?? a.score ?? 1.0, a.name ?? a.label ?? '');
  }
  return new Box(a, b, c, d, opts?.confidence ?? 1.0, opts?.name ?? '');
}

/**
 * Compute adaptive resolution scale factor when an asset carries reference dimensions (`baseWidth`/`baseHeight`).
 */
function computeAssetScaleForFrame(assetMeta, frameW, frameH) {
  const bw = Number(assetMeta?.baseWidth || assetMeta?.refWidth || 0);
  const bh = Number(assetMeta?.baseHeight || assetMeta?.refHeight || 0);
  const fw = Number(frameW || 0);
  const fh = Number(frameH || 0);
  if (bw <= 0 || bh <= 0 || fw <= 0 || fh <= 0) return 1.0;
  const ratio = fh / bh;
  if (!Number.isFinite(ratio) || Math.abs(ratio - 1.0) < 0.02) return 1.0;
  return Math.max(0.25, Math.min(4.0, Math.round(ratio * 1000) / 1000));
}

module.exports = { Box, createBox, computeAssetScaleForFrame };
