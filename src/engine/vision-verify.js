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

function isList(v) {
  return Array.isArray(v) || Object.prototype.toString.call(v) === '[object Array]';
}

function parseRegion4(str) {
  const parts = String(str || '').split(',').map((s) => Number(s.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function getCoordSpace(sdk) {
  const cs = typeof sdk?.window?.getCoordSpace === 'function' ? sdk.window.getCoordSpace() : null;
  if (cs && cs.active && cs.refWidth > 0 && cs.refHeight > 0 && cs.sx > 0 && cs.sy > 0) return cs;
  return null;
}

function toPhysRegionStr(regionStr, cs, physW, physH) {
  if (!cs || !regionStr) return regionStr;
  const r = parseRegion4(regionStr);
  if (!r) return regionStr;
  const x = Math.max(0, Math.min(physW - 1, Math.round((cs.ox || 0) + r.x * cs.sx)));
  const y = Math.max(0, Math.min(physH - 1, Math.round((cs.oy || 0) + r.y * cs.sy)));
  const w = Math.max(4, Math.min(physW - x, Math.round(r.w * cs.sx)));
  const h = Math.max(4, Math.min(physH - y, Math.round(r.h * cs.sy)));
  return `${x},${y},${w},${h}`;
}

function compileRegex(raw) {
  if (!raw) return null;
  if (raw instanceof RegExp) return raw;
  if (Object.prototype.toString.call(raw) === '[object RegExp]') {
    return new RegExp(raw.source, raw.flags);
  }
  if (typeof raw.test === 'function' && typeof raw.source === 'string') {
    return new RegExp(raw.source, raw.flags || '');
  }
  return new RegExp(String(raw), 'i');
}

async function findIconVerified(sdk, template, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const fresh = o.fresh !== false;
  const threshold = Number(o.threshold ?? 0.65);
  const strongThreshold = Number(o.strongThreshold ?? Math.max(threshold, 0.78));
  const colorGates = isList(o.colorGates) ? Array.from(o.colorGates) : [];
  const excludeBoxes = isList(o.excludeBoxes) ? Array.from(o.excludeBoxes) : [];
  const ocrCheck = (o.ocrCheck && typeof o.ocrCheck === 'object') ? o.ocrCheck : null;
  const proposeByHsv = (o.proposeByHsv && typeof o.proposeByHsv === 'object') ? o.proposeByHsv : null;

  const cap = o.captureId
    ? { captureId: Number(o.captureId), width: Number(o.captureWidth || 1920), height: Number(o.captureHeight || 1080) }
    : await sdk.capture(fresh);
  if (!cap || !cap.captureId) {
    return { found: false, score: 0, reason: 'capture_failed', gates: {} };
  }
  const physW = Number(cap.width || 1920);
  const physH = Number(cap.height || 1080);
  const cs = getCoordSpace(sdk);
  const capW = cs ? Number(cs.refWidth) : physW;
  const capH = cs ? Number(cs.refHeight) : physH;
  const scaleAvg = cs ? ((cs.sx + cs.sy) * 0.5) : 1.0;

  let candidates = [];
  if (proposeByHsv) {
    const p = proposeByHsv;
    const scanRegPhys = toPhysRegionStr(String(p.region || o.region || ''), cs, physW, physH);
    const minAreaPhys = Math.max(1, Math.round(Number(p.minArea ?? 16) * scaleAvg * scaleAvg));
    const maxAreaPhys = p.maxArea ? Math.round(Number(p.maxArea) * scaleAvg * scaleAvg) : 0;
    const blobRes = await sdk.hsvBlobAnalyze({
      fresh: false,
      region: scanRegPhys,
      hsvSpace: p.hsvSpace || 'opencv',
      hMin: Number(p.hMin ?? 0),
      hMax: Number(p.hMax ?? 180),
      sMin: Number(p.sMin ?? 0),
      sMax: Number(p.sMax ?? 255),
      vMin: Number(p.vMin ?? 0),
      vMax: Number(p.vMax ?? 255),
      minArea: minAreaPhys,
      maxArea: maxAreaPhys,
      maxBlobs: Math.max(1, Math.min(32, Math.round(Number(p.maxBlobs ?? 16)))),
      computeHeading: false,
    });
    const minW = Number(p.minWidth ?? 0);
    const maxW = Number(p.maxWidth ?? 9999);
    const minH = Number(p.minHeight ?? 0);
    const maxH = Number(p.maxHeight ?? 9999);
    const defaultBoxW = Math.max(8, Number(p.boxWidth ?? o.defaultWidth ?? 44));
    const defaultBoxH = Math.max(8, Number(p.boxHeight ?? o.defaultHeight ?? 44));
    for (const b of (Array.isArray(blobRes?.blobs) ? blobRes.blobs : [])) {
      const bwPhys = Number(b.bbox?.width ?? b.width ?? 0);
      const bhPhys = Number(b.bbox?.height ?? b.height ?? 0);
      const bw = cs ? (bwPhys / cs.sx) : bwPhys;
      const bh = cs ? (bhPhys / cs.sy) : bhPhys;
      if (bw < minW || bw > maxW || bh < minH || bh > maxH) continue;
      const cx = cs ? Math.round((Number(b.x || 0) - (cs.ox || 0)) / cs.sx) : Math.round(Number(b.x || 0));
      const cy = cs ? Math.round((Number(b.y || 0) - (cs.oy || 0)) / cs.sy) : Math.round(Number(b.y || 0));
      const w = Math.max(defaultBoxW, Math.round(bw));
      const h = Math.max(defaultBoxH, Math.round(bh));
      candidates.push({
        x: Math.max(0, Math.round(cx - w * 0.5)),
        y: Math.max(0, Math.round(cy - h * 0.5)),
        centerX: cx,
        centerY: cy,
        width: w,
        height: h,
        score: Number(p.baseScore ?? 0.72),
        scale: 1,
        blobArea: Number(b.area || 0),
        source: 'hsv_proposal',
      });
    }
    if (!candidates.length) {
      return { found: false, score: 0, reason: 'hsv_proposal_miss', gates: {} };
    }
  } else {
    const wantMulti = Boolean(colorGates.length || ocrCheck || excludeBoxes.length);
    const maxResults = Math.max(1, Math.min(24, Math.round(Number(o.maxResults ?? (wantMulti ? 8 : 1)))));
    const hit = await sdk.findImage(template, {
      fresh: false,
      threshold,
      region: o.region || '',
      scales: o.scales,
      scale: o.scale,
      method: o.method,
      feature: o.feature,
      backend: o.backend,
      maxResults,
      minPeakDistance: o.minPeakDistance,
      maskAsset: o.maskAsset,
      maskBase64: o.maskBase64,
      maskKey: o.maskKey,
    });
    if (!hit || !hit.found) {
      return { found: false, score: Number(hit?.score || 0), reason: 'template_miss', gates: {} };
    }
    candidates = Array.isArray(hit.all) && hit.all.length ? hit.all : [hit];
  }

  let bestFail = null;

  for (const cand of candidates) {
    const w = Math.max(8, Number(cand.width || o.defaultWidth || 44));
    const h = Math.max(8, Number(cand.height || o.defaultHeight || 44));
    const cx = Number.isFinite(Number(cand.centerX))
      ? Number(cand.centerX)
      : (cand.source === 'hsv_proposal' ? Number(cand.x || 0) : Math.round(Number(cand.x || 0) + w * 0.5));
    const cy = Number.isFinite(Number(cand.centerY))
      ? Number(cand.centerY)
      : (cand.source === 'hsv_proposal' ? Number(cand.y || 0) : Math.round(Number(cand.y || 0) + h * 0.5));
    const score = Number(cand.score || 0);

    let excluded = false;
    for (const box of excludeBoxes) {
      if (pointInBox(cx, cy, box, capW, capH)) {
        excluded = true;
        break;
      }
    }
    if (excluded) {
      if (!bestFail) {
        bestFail = { found: false, score, x: cx, y: cy, centerX: cx, centerY: cy, width: w, height: h, reason: 'excluded_region', gates: {} };
      }
      continue;
    }

    // Evaluate declarative HSV color fingerprint gates normalized by matched box area
    const padX = Math.round(Number(o.gatePadX ?? Math.max(8, w * 0.25)));
    const padY = Math.round(Number(o.gatePadY ?? Math.max(8, h * 0.25)));
    const gx = Math.max(0, Math.round(cx - w * 0.5 - padX));
    const gy = Math.max(0, Math.round(cy - h * 0.5 - padY));
    const gw = Math.max(8, Math.min(capW - gx, Math.round(w + padX * 2)));
    const gh = Math.max(8, Math.min(capH - gy, Math.round(h + padY * 2)));
    const logicalGateRegion = `${gx},${gy},${gw},${gh}`;
    const physGateRegion = toPhysRegionStr(logicalGateRegion, cs, physW, physH);
    const physGateRect = parseRegion4(physGateRegion);
    const gateArea = Math.max(1, physGateRect ? (physGateRect.w * physGateRect.h) : (gw * gh));

    const gateResults = {};
    let allRequiredPassed = true;
    let failedGate = null;

    for (let i = 0; i < colorGates.length; i += 1) {
      const g = colorGates[i];
      if (!g || typeof g !== 'object') continue;
      const gName = String(g.name || `gate_${i}`);
      const regForGate = g.region ? toPhysRegionStr(g.region, cs, physW, physH) : physGateRegion;
      const blob = await sdk.hsvBlobAnalyze({
        fresh: false,
        region: regForGate,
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
      const areaForRatio = g.region
        ? Math.max(1, (() => { const gr = parseRegion4(regForGate); return gr ? gr.w * gr.h : gateArea; })())
        : gateArea;
      const ratio = matchedPixels / areaForRatio;
      const minRatio = Number(g.minRatio ?? 0);
      const maxRatio = g.maxRatio !== undefined ? Number(g.maxRatio) : 1.0;
      const minPixels = Math.round(Number(g.minPixels ?? 0) * scaleAvg * scaleAvg);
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

    // Optional neighborhood OCR verification (supports single or fallback array of preprocess modes!)
    let ocrText = '';
    let ocrMatch = null;
    let ocrPassed = true;
    if (ocrCheck && allRequiredPassed) {
      const ox = Math.max(0, Math.round(cx + Number(ocrCheck.offsetX ?? -w)));
      const oy = Math.max(0, Math.round(cy + Number(ocrCheck.offsetY ?? (h * 0.35))));
      const ow = Math.max(16, Math.min(capW - ox, Math.round(Number(ocrCheck.width ?? Math.max(96, w * 2.4)))));
      const oh = Math.max(16, Math.min(capH - oy, Math.round(Number(ocrCheck.height ?? Math.max(40, h * 1.1)))));
      const rx = compileRegex(ocrCheck.regex);
      const ppRaw = ocrCheck.preprocess;
      const ppList = isList(ppRaw) && ppRaw.length
        ? Array.from(ppRaw).map((v) => String(v || 'auto'))
        : [String(ppRaw || 'auto')];

      for (const pp of ppList) {
        const lines = await sdk.ocr(`${ox},${oy},${ow},${oh}`, {
          fresh: false,
          scale: Number(ocrCheck.scale ?? 2),
          ...(ocrCheck.pad !== undefined ? { pad: Number(ocrCheck.pad) } : {}),
          ...(ocrCheck.ocrProfile ? { ocrProfile: ocrCheck.ocrProfile } : {}),
          preprocess: pp,
        });
        const txt = (Array.isArray(lines) ? lines : []).map((l) => String(l?.text || '')).join(' ').trim();
        if (txt) ocrText = txt;
        if (rx) {
          const m = txt.match(rx);
          if (m) {
            ocrMatch = m[0];
            break;
          }
        } else if (txt) {
          break;
        }
      }
      if (rx && ocrCheck.requireMatch === true && !ocrMatch) {
        if (!(ocrCheck.strongBypass !== false && score >= strongThreshold)) {
          ocrPassed = false;
        }
      }
    }

    const found = allRequiredPassed && ocrPassed;
    const result = {
      found,
      score: Math.round(score * 10000) / 10000,
      x: cx,
      y: cy,
      centerX: cx,
      centerY: cy,
      left: Number(cand.x || 0),
      top: Number(cand.y || 0),
      width: w,
      height: h,
      scale: cand.scale,
      gates: gateResults,
      ocrText,
      ocrMatch,
      candidateCount: candidates.length,
      reason: found ? 'verified' : (!allRequiredPassed ? `color_gate_failed:${failedGate}` : 'ocr_check_failed'),
    };
    if (found) return result;
    if (!bestFail) bestFail = result;
  }

  return bestFail || { found: false, score: 0, reason: 'no_valid_candidate', gates: {} };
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
