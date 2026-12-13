'use strict';

function parseRegion4(raw) {
  const parts = String(raw || '').split(/[,;\s]+/).map(Number).filter((n) => Number.isFinite(n));
  if (parts.length !== 4) return null;
  return { x: Math.round(parts[0]), y: Math.round(parts[1]), w: Math.round(parts[2]), h: Math.round(parts[3]) };
}

function clampRect(x, y, w, h, maxW, maxH) {
  const x0 = Math.max(0, Math.min(maxW - 1, Math.round(x)));
  const y0 = Math.max(0, Math.min(maxH - 1, Math.round(y)));
  const x1 = Math.max(x0 + 1, Math.min(maxW, Math.round(x + w)));
  const y1 = Math.max(y0 + 1, Math.min(maxH, Math.round(y + h)));
  return `${x0},${y0},${x1 - x0},${y1 - y0}`;
}

function normalizeScales(arr, fallback = [1.0]) {
  if (!Array.isArray(arr) || !arr.length) return fallback;
  const out = arr.map(Number).filter((n) => Number.isFinite(n) && n > 0.05 && n <= 4.0);
  return out.length ? out : fallback;
}

/**
 * Universal game-agnostic minimap localization & tracking state machine.
 * Supports both single-level maps and native Dual-Level Pyramid (coarse -> fine)
 * with automatic full-resolution world coordinate scaling (`coordScale` / `coarseFactor` / `fineFactor`).
 */
async function createMapTracker(sdk, config = {}) {
  const cfg = (config && typeof config === 'object') ? config : {};
  const rawMaps = (cfg.maps && typeof cfg.maps === 'object') ? cfg.maps : {};
  const mapEntries = new Map();

  for (const [regionId, spec] of Object.entries(rawMaps)) {
    if (!spec || typeof spec !== 'object') continue;
    const isDual = Boolean(spec.coarseDataPath || spec.coarsePath || spec.coarseBase64 || spec.coarseAsset)
      && Boolean(spec.fineDataPath || spec.finePath || spec.fineBase64 || spec.fineAsset);

    if (isDual) {
      const cKey = String(spec.coarseKey || `maptracker_${regionId}_coarse`).trim();
      const fKey = String(spec.fineKey || `maptracker_${regionId}_fine`).trim();
      const regC = await sdk.registerImage(cKey, {
        dataPath: spec.coarseDataPath || '',
        path: spec.coarsePath || '',
        asset: spec.coarseAsset || '',
        base64: spec.coarseBase64 || '',
      });
      const regF = await sdk.registerImage(fKey, {
        dataPath: spec.fineDataPath || '',
        path: spec.finePath || '',
        asset: spec.fineAsset || '',
        base64: spec.fineBase64 || '',
      });
      const coarseFactor = Math.max(1, Number(spec.coarseFactor || 8));
      const fineFactor = Math.max(1, Number(spec.fineFactor || 2));
      mapEntries.set(regionId, {
        region: regionId,
        dual: true,
        coarse: {
          sourceKey: cKey,
          width: Number(regC?.width || spec.coarseWidth || 0),
          height: Number(regC?.height || spec.coarseHeight || 0),
          factor: coarseFactor,
        },
        fine: {
          sourceKey: fKey,
          width: Number(regF?.width || spec.fineWidth || 0),
          height: Number(regF?.height || spec.fineHeight || 0),
          factor: fineFactor,
        },
        metersPerPixel: Number(spec.metersPerPixel || 1.0),
      });
    } else {
      const key = String(spec.sourceKey || `maptracker_${regionId}`).trim();
      const reg = await sdk.registerImage(key, {
        dataPath: spec.dataPath || '',
        path: spec.path || '',
        asset: spec.asset || '',
        base64: spec.base64 || spec.image || '',
      });
      const factor = Math.max(1, Number(spec.coordScale || spec.factor || 1));
      const level = {
        sourceKey: key,
        width: Number(reg?.width || spec.width || 0),
        height: Number(reg?.height || spec.height || 0),
        factor,
      };
      mapEntries.set(regionId, {
        region: regionId,
        dual: false,
        coarse: level,
        fine: level,
        metersPerPixel: Number(spec.metersPerPixel || 1.0),
      });
    }
  }

  if (mapEntries.size === 0) {
    throw new Error('createMapTracker 需要至少注册一张地图 (maps)');
  }

  const minimapRegion = String(cfg.minimapRegion || '').trim();
  const baseScales = normalizeScales(cfg.scales, [1.0]);
  const worldScales = Array.isArray(cfg.worldScales) && cfg.worldScales.length
    ? cfg.worldScales.map(Number).filter((n) => Number.isFinite(n) && n > 0.05)
    : null;
  const explicitCoarseScales = Array.isArray(cfg.coarseScales) && cfg.coarseScales.length ? normalizeScales(cfg.coarseScales) : null;
  const explicitFineScales = Array.isArray(cfg.fineScales) && cfg.fineScales.length ? normalizeScales(cfg.fineScales) : null;

  const feature = String(cfg.feature || 'gradient').trim().toLowerCase();
  const autoMask = cfg.autoMask !== undefined
    ? cfg.autoMask
    : { ringInnerRatio: 0.16, ringOuterRatio: 0.39, excludeBright: true, excludeGold: true, excludeDarkFog: true };
  const maskAsset = String(cfg.maskAsset || '').trim();
  const maskBase64 = String(cfg.maskBase64 || '').trim();

  // Radii & jump limits are expressed in fine-level pixels (or world pixels when trackRadiusWorldPx is given)
  const trackRadiusPx = Math.max(30, Number(cfg.trackRadiusPx || 160));
  const strongScore = Math.max(0.2, Number(cfg.strongScore ?? 0.56));
  const strongMargin = Math.max(0.0, Number(cfg.strongMargin ?? 0.05));
  const trackScore = Math.max(0.2, Number(cfg.trackScore ?? 0.45));
  const weakScore = Math.max(0.15, Number(cfg.weakScore ?? 0.38));
  const holdSeconds = Math.max(0, Number(cfg.holdSeconds ?? 2.0));
  const maxJumpPx = Math.max(20, Number(cfg.maxJumpPx || 240));
  const headingCfg = (cfg.heading && typeof cfg.heading === 'object') ? cfg.heading : null;

  // All fix coordinates are stored in UNIFIED WORLD SPACE (rawX * level.factor)!
  let lastFix = null; // { region, x, y, fineScale, score, margin, ts, backend }
  let confirmedFix = null;
  let candidateFix = null;
  let activeRegion = String(cfg.defaultRegion || [...mapEntries.keys()][0]);

  function scalesFor(entry, which) {
    if (which === 'coarse' && explicitCoarseScales) return explicitCoarseScales;
    if (which === 'fine' && explicitFineScales) return explicitFineScales;
    const lvl = which === 'coarse' ? entry.coarse : entry.fine;
    if (worldScales) {
      return normalizeScales(worldScales.map((ws) => Number((ws / lvl.factor).toFixed(4))));
    }
    return baseScales;
  }

  function computeHeadingRegion() {
    if (!headingCfg || headingCfg.enabled === false) return '';
    if (headingCfg.region) return String(headingCfg.region);
    const mm = parseRegion4(minimapRegion);
    if (!mm) return '';
    const box = Math.max(11, Math.round(Number(headingCfg.centerSize || 29)));
    const cx = mm.x + Math.floor(mm.w / 2);
    const cy = mm.y + Math.floor(mm.h / 2);
    return `${Math.max(0, cx - Math.floor(box / 2))},${Math.max(0, cy - Math.floor(box / 2))},${box},${box}`;
  }

  async function estimateHeading(fresh = false) {
    if (!headingCfg || headingCfg.enabled === false) return null;
    const hReg = computeHeadingRegion();
    const regObj = parseRegion4(hReg);
    const res = await sdk.hsvBlobAnalyze({
      fresh,
      region: hReg,
      hsvSpace: headingCfg.hsvSpace || 'opencv',
      hMin: headingCfg.hMin ?? 12,
      hMax: headingCfg.hMax ?? 42,
      sMin: headingCfg.sMin ?? 100,
      sMax: headingCfg.sMax ?? 255,
      vMin: headingCfg.vMin ?? 185,
      vMax: headingCfg.vMax ?? 255,
      minArea: headingCfg.minArea ?? 20,
      maxArea: headingCfg.maxArea ?? 300,
      nearX: regObj ? regObj.w / 2 : undefined,
      nearY: regObj ? regObj.h / 2 : undefined,
      computeHeading: true,
    });
    if (res?.found && (res.headingValid || (Number(res.best?.eigenRatio) >= 1.35 && Number(res.best?.asymmetry) >= 0.05))) {
      return Number(res.angleDeg);
    }
    return null;
  }

  async function runMatchOnLevel(entry, level, searchRegion, scaleList, threshold) {
    const res = await sdk.matchInImage(level.sourceKey, {
      fresh: false,
      templateRegion: minimapRegion,
      region: searchRegion,
      scales: scaleList.join(','),
      threshold,
      feature,
      grayscale: feature !== 'color',
      autoMask,
      maskAsset: maskAsset || undefined,
      maskBase64: maskBase64 || undefined,
      maxResults: 2,
    });
    if (!res || !res.found) return null;
    const rawX = Number(res.centerX ?? (Number(res.x || 0) + Number(res.width || 0) / 2));
    const rawY = Number(res.centerY ?? (Number(res.y || 0) + Number(res.height || 0) / 2));
    return {
      region: entry.region,
      x: rawX * level.factor,
      y: rawY * level.factor,
      score: Number(res.score || 0),
      margin: Number(res.margin || 0),
      scale: Number(res.scale || scaleList[0] || 1.0),
      factor: level.factor,
      backend: res.backend || 'builtin',
    };
  }

  function formatPose(fix, state, heading, elapsedMs) {
    if (!fix) {
      return {
        found: false,
        state: 'lost',
        region: activeRegion,
        x: null,
        y: null,
        heading,
        score: 0,
        margin: 0,
        scale: baseScales[0],
        metersPerPixel: mapEntries.get(activeRegion)?.metersPerPixel || 1.0,
        elapsedMs,
        backend: '',
      };
    }
    const entry = mapEntries.get(fix.region);
    const level = fix.level || (entry?.dual ? (fix.factor === entry.fine.factor ? 'fine' : 'coarse') : 'single');
    return {
      found: true,
      state,
      level,
      region: fix.region,
      x: Math.round(fix.x * 10) / 10,
      y: Math.round(fix.y * 10) / 10,
      heading,
      score: Math.round(fix.score * 10000) / 10000,
      margin: Math.round((fix.margin || 0) * 10000) / 10000,
      scale: fix.fineScale ?? fix.scale ?? 1.0,
      metersPerPixel: entry?.metersPerPixel || 1.0,
      elapsedMs,
      backend: fix.backend || 'builtin',
    };
  }

  return {
    regions: [...mapEntries.keys()],

    reset() {
      lastFix = null;
      confirmedFix = null;
      candidateFix = null;
    },

    // Clears stale local tracking without throwing away confirmedFix spatial anchor,
    // allowing wide local reacquire on FINE d2 before falling back to global d8 search!
    softReset() {
      lastFix = null;
      candidateFix = null;
    },

    setHint(region, worldX, worldY, fineScale = null) {
      if (!mapEntries.has(region)) return false;
      activeRegion = region;
      const entry = mapEntries.get(region);
      const fScales = scalesFor(entry, 'fine');
      const fix = {
        region,
        x: Number(worldX) || 0,
        y: Number(worldY) || 0,
        fineScale: fineScale || fScales[Math.floor(fScales.length / 2)] || 1.0,
        score: 1.0,
        margin: 1.0,
        ts: Date.now(),
        backend: 'hint',
      };
      lastFix = fix;
      confirmedFix = fix;
      candidateFix = null;
      return true;
    },

    async locate(opts = {}) {
      const t0 = Date.now();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const fresh = o.fresh !== false;
      const regionHint = String(o.region || '').trim();
      if (regionHint && mapEntries.has(regionHint)) activeRegion = regionHint;

      await sdk.capture(fresh);
      const heading = await estimateHeading(false);
      const now = Date.now();

      // 1. Fast local tracking on the FINE level around lastFix
      if (lastFix && mapEntries.has(lastFix.region) && (!regionHint || regionHint === lastFix.region)) {
        const entry = mapEntries.get(lastFix.region);
        const fine = entry.fine;
        const dtSec = Math.max(0.05, (now - lastFix.ts) / 1000);
        const radFine = Math.min(trackRadiusPx * 2.5, Math.max(trackRadiusPx, trackRadiusPx + dtSec * 45));
        const fx = lastFix.x / fine.factor;
        const fy = lastFix.y / fine.factor;
        const searchReg = clampRect(fx - radFine, fy - radFine, radFine * 2, radFine * 2, fine.width, fine.height);
        const fScales = lastFix.fineScale ? [lastFix.fineScale] : scalesFor(entry, 'fine');
        const hit = await runMatchOnLevel(entry, fine, searchReg, fScales, weakScore);
        if (hit) {
          const jumpFine = Math.hypot(hit.x - lastFix.x, hit.y - lastFix.y) / fine.factor;
          if (hit.score >= trackScore && jumpFine <= Math.max(maxJumpPx, radFine)) {
            const locked = { ...hit, fineScale: hit.scale, ts: now };
            lastFix = locked;
            confirmedFix = locked;
            activeRegion = locked.region;
            return formatPose(locked, 'tracking', heading, Date.now() - t0);
          }
        }
        if (dtSec <= holdSeconds) {
          return { ...formatPose(lastFix, 'weak', heading, Date.now() - t0), held: true };
        }
        lastFix = null;
      }

      // 2. Local reacquire on FINE level around recent confirmedFix before paying full-map cost
      if (confirmedFix && mapEntries.has(confirmedFix.region) && (now - confirmedFix.ts) <= 18000
          && (!regionHint || regionHint === confirmedFix.region)) {
        const entry = mapEntries.get(confirmedFix.region);
        const fine = entry.fine;
        const radFine = trackRadiusPx * 2.8;
        const fx = confirmedFix.x / fine.factor;
        const fy = confirmedFix.y / fine.factor;
        const searchReg = clampRect(fx - radFine, fy - radFine, radFine * 2, radFine * 2, fine.width, fine.height);
        const hit = await runMatchOnLevel(entry, fine, searchReg, scalesFor(entry, 'fine'), trackScore);
        if (hit && hit.score >= trackScore) {
          const locked = { ...hit, fineScale: hit.scale, ts: now };
          lastFix = locked;
          confirmedFix = locked;
          activeRegion = locked.region;
          return formatPose(locked, 'tracking', heading, Date.now() - t0);
        }
      }

      // 3. Global search on COARSE level across candidate regions & scales
      const searchList = regionHint && mapEntries.has(regionHint)
        ? [mapEntries.get(regionHint)]
        : [
          ...(mapEntries.has(activeRegion) ? [mapEntries.get(activeRegion)] : []),
          ...[...mapEntries.values()].filter((e) => e.region !== activeRegion),
        ];

      let bestGlobal = null;
      for (const entry of searchList) {
        const hit = await runMatchOnLevel(entry, entry.coarse, '', scalesFor(entry, 'coarse'), weakScore);
        if (hit && (!bestGlobal || hit.score > bestGlobal.score)) {
          bestGlobal = hit;
        }
        if (hit && hit.score >= strongScore && hit.margin >= strongMargin) break;
      }

      if (bestGlobal) {
        const entry = mapEntries.get(bestGlobal.region);
        const strongOk = bestGlobal.score >= strongScore && bestGlobal.margin >= strongMargin;
        const continuityOk = candidateFix
          && candidateFix.region === bestGlobal.region
          && (now - candidateFix.ts) <= 4500
          && (Math.hypot(bestGlobal.x - candidateFix.x, bestGlobal.y - candidateFix.y) / entry.fine.factor) <= maxJumpPx * 1.4
          && bestGlobal.score >= weakScore;
        const nearConfirmedOk = confirmedFix
          && confirmedFix.region === bestGlobal.region
          && (now - confirmedFix.ts) <= 20000
          && Math.hypot(bestGlobal.x - confirmedFix.x, bestGlobal.y - confirmedFix.y) <= 550
          && bestGlobal.score >= weakScore;

        if (strongOk || continuityOk || nearConfirmedOk) {
          // If dual-level pyramid, immediately refine on FINE level in the SAME frame (0 extra capture!)
          let finalHit = { ...bestGlobal, fineScale: scalesFor(entry, 'fine')[0], ts: now };
          if (entry.dual) {
            const fine = entry.fine;
            const fx = bestGlobal.x / fine.factor;
            const fy = bestGlobal.y / fine.factor;
            const radFine = Math.max(trackRadiusPx, 180);
            const searchReg = clampRect(fx - radFine, fy - radFine, radFine * 2, radFine * 2, fine.width, fine.height);
            const refined = await runMatchOnLevel(entry, fine, searchReg, scalesFor(entry, 'fine'), weakScore);
            if (refined && refined.score >= trackScore) {
              finalHit = { ...refined, fineScale: refined.scale, ts: now };
            }
          }
          lastFix = finalHit;
          confirmedFix = finalHit;
          candidateFix = null;
          activeRegion = finalHit.region;
          return formatPose(finalHit, 'tracking', heading, Date.now() - t0);
        }
        candidateFix = { ...bestGlobal, ts: now };
      }

      return formatPose(null, 'lost', heading, Date.now() - t0);
    },
  };
}

module.exports = { createMapTracker };
