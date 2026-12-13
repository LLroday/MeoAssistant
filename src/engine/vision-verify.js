'use strict';

/**
 * Game-agnostic Multi-Cue Verified Icon / Target Matcher (GAP-02).
 *
 * Responsibility (Perception Layer):
 *  - Combines template matching (`findImage` / `matchTemplate`) with declarative secondary cues:
 *      1) `excludeBoxes` (normalized or pixel rects to suppress false hits on HUD / avatar)
 *      2) `colorGates` (multi-channel HSV pixel-ratio gates normalized to matched box area,
 *         eliminating false positives on similarly shaped/gray-edged background clutter!)
 *      3) Optional neighborhood `ocrCheck` (e.g. distance tag, level badge, quantity label)
 *  - Cross-genre: 3D rare target markers, 2D card rarity borders, status icons with alert badges.
 */

function pointInBox(x, y, box, capW, capH) {
  if (!box) return false;
  let x1, y1, x2, y2;
  if (Array.isArray(box) && box.length >= 4) {
    // [rx1, ry1, rx2, ry2] normalized if all <= 1.0, else pixel [x, y, w, h]
    const isNorm = box.every((v) => Number(v) >= 0 && Number(v) <= 1);
    if (isNorm) {
      x1 = box[0] * capW; y1 = box[1] * capH; x2 = box[2] * capW; y2 = box[3] * capH;
    } else {
      x1 = box[0]; y1 = box[1]; x2 = box[0] + box[2]; y2 = box[1] + box[3];
    }
  } else if (typeof box === 'object') {
    x1 = Number(box.x1 ?? box.x ?? 0);
    y1 = Number(box.y1 ?? box.y ?? 0);
    x2 = box.x2 !== undefined ? Number(box.x2) : x1 + Number(box.w ?? box.width ?? 0);
    y2 = box.y2 !== undefined ? Number(box.y2) : y1 + Number(box.h ?? box.height ?? 0);
  } else {
    return false;
  }
  return x >= x1 && x <= x2 && y >= y1 && y <= y2;
}

async function findIconVerified(sdk, template, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const fresh = o.fresh !== false;
  const threshold = Number(o.threshold ?? 0.65);
  const strongThreshold = Number(o.strongThreshold ?? Math.max(threshold, 0.78));
  const colorGates = Array.isArray(o.colorGates) ? o.colorGates : [];
  const excludeBoxes = Array.isArray(o.excludeBoxes) ? o.excludeBoxes : [];
  const ocrCheck = (o.ocrCheck && typeof o.ocrCheck === 'object') ? o.ocrCheck : null;

  const cap = o.captureId
    ? { captureId: Number(o.captureId), width: Number(o.captureWidth || 1920), height: Number(o.captureHeight || 1080) }
    : await sdk.capture(fresh);
  if (!cap || !cap.captureId) {
    return { found: false, score: 0, reason: 'capture_failed', gates: {} };
  }
  const capW = Number(cap.width || 1920);
  const capH = Number(cap.height || 1080);

  const hit = await sdk.findImage(template, {
    fresh: false,
    threshold,
    region: o.region || '',
    scales: o.scales,
    scale: o.scale,
    method: o.method,
    feature: o.feature,
    backend: o.backend,
  });
  if (!hit || !hit.found) {
    return { found: false, score: Number(hit?.score || 0), reason: 'template_miss', gates: {} };
  }

  const x = Number(hit.x || 0);
  const y = Number(hit.y || 0);
  const w = Math.max(8, Number(hit.width || o.defaultWidth || 44));
  const h = Math.max(8, Number(hit.height || o.defaultHeight || 44));
  const score = Number(hit.score || 0);

  for (const box of excludeBoxes) {
    if (pointInBox(x, y, box, capW, capH)) {
      return { found: false, score, x, y, width: w, height: h, reason: 'excluded_region', gates: {} };
    }
  }

  // Evaluate declarative HSV color fingerprint gates normalized by matched box area
  const padX = Math.round(Number(o.gatePadX ?? Math.max(8, w * 0.25)));
  const padY = Math.round(Number(o.gatePadY ?? Math.max(8, h * 0.25)));
  const gx = Math.max(0, Math.round(x - w * 0.5 - padX));
  const gy = Math.max(0, Math.round(y - h * 0.5 - padY));
  const gw = Math.max(8, Math.min(capW - gx, Math.round(w + padX * 2)));
  const gh = Math.max(8, Math.min(capH - gy, Math.round(h + padY * 2)));
  const gateRegion = `${gx},${gy},${gw},${gh}`;
  const gateArea = Math.max(1, gw * gh);

  const gateResults = {};
  let allRequiredPassed = true;
  let failedGate = null;

  for (let i = 0; i < colorGates.length; i += 1) {
    const g = colorGates[i];
    if (!g || typeof g !== 'object') continue;
    const gName = String(g.name || `gate_${i}`);
    const blob = await sdk.hsvBlobAnalyze({
      fresh: false,
      region: g.region || gateRegion,
      hsvSpace: g.hsvSpace || 'opencv',
      hMin: Number(g.hMin ?? 0),
      hMax: Number(g.hMax ?? 180),
      sMin: Number(g.sMin ?? 0),
      sMax: Number(g.sMax ?? 255),
      vMin: Number(g.vMin ?? 0),
      vMax: Number(g.vMax ?? 255),
      minArea: Math.max(1, Number(g.minArea ?? 4)),
      computeHeading: false,
    });
    const matchedPixels = Number(blob?.matchedPixels || 0);
    const ratio = matchedPixels / gateArea;
    const minRatio = Number(g.minRatio ?? 0);
    const maxRatio = g.maxRatio !== undefined ? Number(g.maxRatio) : 1.0;
    const minPixels = Number(g.minPixels ?? 0);
    const passed = ratio >= minRatio && ratio <= maxRatio && matchedPixels >= minPixels;
    gateResults[gName] = {
      passed,
      matchedPixels,
      ratio: Math.round(ratio * 10000) / 10000,
    };
    if (!passed && g.optional !== true) {
      allRequiredPassed = false;
      if (!failedGate) failedGate = gName;
    }
  }

  // Optional neighborhood OCR verification (e.g. distance tag "27m", level badge, price)
  let ocrText = '';
  let ocrMatch = null;
  let ocrPassed = true;
  if (ocrCheck && allRequiredPassed) {
    const ox = Math.max(0, Math.round(x + Number(ocrCheck.offsetX ?? -w)));
    const oy = Math.max(0, Math.round(y + Number(ocrCheck.offsetY ?? (h * 0.35))));
    const ow = Math.max(16, Math.min(capW - ox, Math.round(Number(ocrCheck.width ?? Math.max(96, w * 2.4)))));
    const oh = Math.max(16, Math.min(capH - oy, Math.round(Number(ocrCheck.height ?? Math.max(40, h * 1.1)))));
    const lines = await sdk.ocr(`${ox},${oy},${ow},${oh}`, {
      fresh: false,
      scale: Number(ocrCheck.scale ?? 2),
      preprocess: ocrCheck.preprocess || 'auto',
    });
    ocrText = (Array.isArray(lines) ? lines : []).map((l) => String(l?.text || '')).join(' ').trim();
    if (ocrCheck.regex) {
      const rx = (ocrCheck.regex instanceof RegExp || typeof ocrCheck.regex.test === 'function')
        ? ocrCheck.regex
        : new RegExp(String(ocrCheck.regex), 'i');
      const m = ocrText.match(rx);
      ocrMatch = m ? m[0] : null;
      if (ocrCheck.requireMatch === true && !m) {
        // Two-tier bypass: allow strong template + passed color gates if strongBypass !== false
        if (!(ocrCheck.strongBypass !== false && score >= strongThreshold)) {
          ocrPassed = false;
        }
      }
    }
  }

  const found = allRequiredPassed && ocrPassed;
  return {
    found,
    score: Math.round(score * 10000) / 10000,
    x,
    y,
    width: w,
    height: h,
    scale: hit.scale,
    gates: gateResults,
    ocrText,
    ocrMatch,
    reason: found ? 'verified' : (!allRequiredPassed ? `color_gate_failed:${failedGate}` : 'ocr_check_failed'),
  };
}

/**
 * GAP-87: Ring-verified HSV blob detector with declarative UI excludeRegions.
 * Detects bright/colored icon cores via `hsv_blobs`, filters out UI mask rectangles & aspect bounds,
 * then verifies surrounding contrast ring (e.g. dark outer halo) in a single batched scan.
 */
async function findRingVerifiedBlob(sdk, opts = {}) {
  const o = opts || {};
  const region = String(o.region || '').trim();
  if (!region) throw new Error('meo.vision.findRingVerifiedBlob 需要 region 区域');
  const coreHsv = o.coreHsv || o.hsv || {};
  const excludeRegions = Array.isArray(o.excludeRegions) ? o.excludeRegions : [];
  const minAspect = Number(o.minAspect ?? 0.5);
  const maxAspect = Number(o.maxAspect ?? 2.0);
  const maxWidth = Number(o.maxWidth ?? 9999);
  const maxHeight = Number(o.maxHeight ?? 9999);
  const maxVerify = Math.max(1, Math.min(32, Math.round(Number(o.maxVerify ?? 24))));
  const mode = o.mode || 'fast_screen';

  const coreScan = await sdk.scan([
    {
      id: '__rv_core',
      kind: 'hsv_blobs',
      step: Number(o.step ?? 1),
      maxBlobs: Math.max(16, Number(o.maxBlobs ?? 48)),
      sortBy: o.sortBy || 'area',
      region,
      hMin: Number(coreHsv.hMin ?? 0),
      hMax: Number(coreHsv.hMax ?? 360),
      sMin: Number(coreHsv.sMin ?? 0),
      sMax: Number(coreHsv.sMax ?? 100),
      vMin: Number(coreHsv.vMin ?? 50),
      vMax: Number(coreHsv.vMax ?? 100),
      minArea: Number(coreHsv.minArea ?? o.minArea ?? 16),
      maxArea: Number(coreHsv.maxArea ?? o.maxArea ?? 1000),
    },
  ], { mode, ephemeral: true });

  const inRect = (x, y, box) => {
    if (Array.isArray(box) && box.length >= 4) {
      return x >= box[0] && x <= box[0] + box[2] && y >= box[1] && y <= box[1] + box[3];
    }
    if (box && typeof box === 'object') {
      if (box.x1 !== undefined && box.x2 !== undefined) {
        return x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2;
      }
      return x >= (box.x || 0) && x <= (box.x || 0) + (box.w || 0) && y >= (box.y || 0) && y <= (box.y || 0) + (box.h || 0);
    }
    return false;
  };

  const candidates = (coreScan?.results?.__rv_core?.blobs || [])
    .map((b) => ({
      x: Math.round(Number(b.cx ?? b.centerX ?? b.x ?? 0)),
      y: Math.round(Number(b.cy ?? b.centerY ?? b.y ?? 0)),
      w: Number(b.width ?? b.w ?? 16),
      h: Number(b.height ?? b.h ?? 16),
      area: Number(b.area ?? 0),
    }))
    .filter((b) => {
      for (const ex of excludeRegions) {
        if (inRect(b.x, b.y, ex)) return false;
      }
      const asp = b.w / Math.max(1, b.h);
      return asp >= minAspect && asp <= maxAspect && b.w <= maxWidth && b.h <= maxHeight;
    });

  if (candidates.length === 0) return { found: false, candidates: [] };

  let verified = candidates;
  if (o.ringHsv && typeof o.ringHsv === 'object') {
    const rPx = Math.max(4, Math.round(Number(o.ringRadiusPx ?? 11)));
    const minRingRatio = Number(o.minRingRatio ?? 0.2);
    const slice = candidates.slice(0, maxVerify);
    const ringChecks = slice.map((b, idx) => ({
      id: `__rv_ring_${idx}`,
      kind: 'hsv_ratio',
      region: `${Math.max(0, b.x - rPx)},${Math.max(0, b.y - rPx)},${rPx * 2},${rPx * 2}`,
      hMin: Number(o.ringHsv.hMin ?? 0),
      hMax: Number(o.ringHsv.hMax ?? 360),
      sMin: Number(o.ringHsv.sMin ?? 0),
      sMax: Number(o.ringHsv.sMax ?? 100),
      vMin: Number(o.ringHsv.vMin ?? 0),
      vMax: Number(o.ringHsv.vMax ?? 46),
    }));
    const ringScan = await sdk.scan(ringChecks, { mode, ephemeral: true });
    verified = [];
    for (let i = 0; i < slice.length; i += 1) {
      const ringRatio = Number(ringScan?.results?.[`__rv_ring_${i}`]?.ratio ?? 0);
      if (ringRatio >= minRingRatio) {
        verified.push({ ...slice[i], ringRatio: Math.round(ringRatio * 1000) / 1000 });
      }
    }
    if (verified.length === 0) return { found: false, candidates: [] };
  }

  const scoreFn = typeof o.scoreFn === 'function' ? o.scoreFn : null;
  if (scoreFn) {
    verified.sort((a, b) => Number(scoreFn(b)) - Number(scoreFn(a)));
  } else {
    const cx = Number(o.preferX ?? 800);
    const cy = Number(o.preferY ?? 450);
    verified.sort((a, b) => (
      (Math.abs(a.y - cy) * 1.4 + Math.abs(a.x - cx) - (a.ringRatio || 0) * 180 - Math.min(80, a.area))
      - (Math.abs(b.y - cy) * 1.4 + Math.abs(b.x - cx) - (b.ringRatio || 0) * 180 - Math.min(80, b.area))
    ));
  }

  return {
    found: true,
    x: verified[0].x,
    y: verified[0].y,
    w: verified[0].w,
    h: verified[0].h,
    area: verified[0].area,
    ringRatio: verified[0].ringRatio ?? null,
    candidates: verified,
  };
}

module.exports = { findIconVerified, findRingVerifiedBlob };
