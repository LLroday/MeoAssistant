'use strict';

/**
 * GAP-86: Universal World-Map Nearest Pin / Fast-Travel Selector (`meo.ui.selectNearestMapPin`).
 *
 * Domain-agnostic primitive for open-world maps:
 *  1. Optional multi-pass zoom-out search around a target anchor (`targetPred` or screen center);
 *  2. Enforces `sortBy: 'center'` + `maxBlobs >= 24` to prevent distant large icons from truncating nearby small pins;
 *  3. Clusters split icon rings/halves within `mergeRadiusPx` into their geometric centroid;
 *  4. Sorts candidate pins by ascending distance to the target anchor, supports `skipValid` for retry teleports;
 *  5. Calls caller-supplied `verifyPin(ctx)` to inspect popup/drawer white/blacklists, then confirms via `confirmPin(ctx)`.
 */

function dist2D(ax, ay, bx, by) {
  return Math.hypot(ax - bx, ay - by);
}

function blobCenter(b, fallbackX = 800, fallbackY = 450) {
  return {
    x: Math.round(Number(b?.cx ?? b?.centerX ?? b?.x ?? fallbackX)),
    y: Math.round(Number(b?.cy ?? b?.centerY ?? b?.y ?? fallbackY)),
    area: Number(b?.area ?? 0),
  };
}

function clusterNearbyPins(pins, mergeRadiusPx = 30) {
  const merged = [];
  for (const p of (pins || [])) {
    const near = merged.find((u) => dist2D(u.x, u.y, p.x, p.y) < mergeRadiusPx);
    if (near) {
      near.x = Math.round((near.x + p.x) * 0.5);
      near.y = Math.round((near.y + p.y) * 0.5);
      near.count = (near.count || 1) + 1;
    } else {
      merged.push({ ...p, count: 1 });
    }
  }
  return merged;
}

async function selectNearestMapPin(sdk, opts = {}) {
  const pinPreds = Array.isArray(opts.pinPreds) ? opts.pinPreds : [];
  if (pinPreds.length === 0) {
    throw new Error('meo.ui.selectNearestMapPin 需要非空 pinPreds 数组（地图传送点 HSV 检测规则）');
  }
  if (typeof opts.verifyPin !== 'function') {
    throw new Error('meo.ui.selectNearestMapPin 需要 verifyPin({ pin, index, zoomPass }) 校验回调');
  }

  const centerX = Number(opts.centerX ?? 800);
  const centerY = Number(opts.centerY ?? 450);
  const targetPred = (opts.targetPred && typeof opts.targetPred === 'object') ? opts.targetPred : null;
  const requireTargetOnOpen = Boolean(opts.requireTargetOnOpen);
  const maxAnchorDriftPx = Number(opts.maxAnchorDriftPx ?? 65);
  const minTargetDistPx = Math.max(0, Number(opts.minTargetDistPx ?? 18));
  const maxRadiusPx = Math.max(40, Number(opts.maxRadiusPx ?? 600));
  const zoomedMaxRadiusPx = Math.max(maxRadiusPx, Number(opts.zoomedMaxRadiusPx ?? 760));
  const mergeRadiusPx = Math.max(4, Number(opts.mergeRadiusPx ?? 30));
  const zoomPasses = Math.max(1, Math.min(4, Math.round(Number(opts.zoomPasses ?? 2))));
  const skipValid = Math.max(0, Math.round(Number(opts.skipValid ?? 0)));
  const maxCandidates = Math.max(1, Math.min(30, Math.round(Number(opts.maxCandidates ?? 12))));
  const clickAfterSec = Math.max(0.05, Number(opts.clickAfterSec ?? 0.5));
  const onZoomOut = typeof opts.onZoomOut === 'function' ? opts.onZoomOut : null;
  const dismissPin = typeof opts.dismissPin === 'function' ? opts.dismissPin : null;
  const confirmPin = typeof opts.confirmPin === 'function' ? opts.confirmPin : null;
  const scanMode = opts.mode || 'fast_screen';

  let validSeen = 0;
  let fallbackCandidate = null;
  let totalInspected = 0;

  for (let zoomPass = 0; zoomPass < zoomPasses; zoomPass += 1) {
    if (typeof sdk.checkStop === 'function') sdk.checkStop();
    if (zoomPass > 0 && onZoomOut) {
      await onZoomOut({ zoomPass });
    }

    const checks = [];
    if (targetPred) {
      checks.push({
        id: '__map_target',
        kind: 'hsv_blobs',
        step: 1,
        maxBlobs: Math.max(24, Number(targetPred.maxBlobs ?? 32)),
        sortBy: targetPred.sortBy || 'center',
        ...targetPred,
      });
    }
    pinPreds.forEach((pred, idx) => {
      checks.push({
        id: `__map_pin_${idx}`,
        kind: 'hsv_blobs',
        step: 1,
        maxBlobs: Math.max(24, Number(pred.maxBlobs ?? 32)),
        sortBy: pred.sortBy || 'center',
        ...pred,
      });
    });

    const scanRes = await sdk.scan(checks, { mode: scanMode, ephemeral: true });
    const results = scanRes?.results || {};

    let tx = centerX;
    let ty = centerY;
    if (targetPred) {
      const targetBlobs = (results.__map_target?.blobs || []).map((b) => blobCenter(b, centerX, centerY));
      if (targetBlobs.length === 0 && requireTargetOnOpen) {
        sdk.log?.(`[MapPin] 第 ${zoomPass + 1} 轮缩放未发现目标锚点，继续扩大视野...`);
        continue;
      }
      if (targetBlobs.length > 0) {
        targetBlobs.sort((a, b) => dist2D(a.x, a.y, centerX, centerY) - dist2D(b.x, b.y, centerX, centerY));
        if (requireTargetOnOpen || dist2D(targetBlobs[0].x, targetBlobs[0].y, centerX, centerY) <= maxAnchorDriftPx) {
          tx = targetBlobs[0].x;
          ty = targetBlobs[0].y;
        }
      }
    }

    const rawPins = [];
    for (let idx = 0; idx < pinPreds.length; idx += 1) {
      const blobs = results[`__map_pin_${idx}`]?.blobs || [];
      for (const b of blobs) rawPins.push(blobCenter(b, centerX, centerY));
    }

    const maxR = zoomPass === 0 ? maxRadiusPx : zoomedMaxRadiusPx;
    const filtered = rawPins
      .filter((p) => {
        const d = dist2D(p.x, p.y, tx, ty);
        return d > minTargetDistPx && d < maxR;
      })
      .sort((a, b) => dist2D(a.x, a.y, tx, ty) - dist2D(b.x, b.y, tx, ty));

    const candidates = clusterNearbyPins(filtered, mergeRadiusPx);
    sdk.log?.(`[MapPin] 扫描(pass=${zoomPass}, 候选点=${candidates.length}个, 目标=(${tx},${ty}))`);

    for (let i = 0; i < Math.min(maxCandidates, candidates.length); i += 1) {
      if (typeof sdk.checkStop === 'function') sdk.checkStop();
      const pin = candidates[i];
      totalInspected += 1;
      await sdk.click(pin.x, pin.y, { after: clickAfterSec });

      const v = await opts.verifyPin({
        pin,
        index: i,
        zoomPass,
        target: { x: tx, y: ty },
        distancePx: Math.round(dist2D(pin.x, pin.y, tx, ty)),
      });

      if (v && v.valid) {
        if (validSeen < skipValid) {
          validSeen += 1;
          if (dismissPin) await dismissPin({ pin, verifyResult: v });
          continue;
        }
        if (confirmPin) {
          await confirmPin({ pin, verifyResult: v });
        } else if (v.confirmPoint && Number.isFinite(Number(v.confirmPoint.x))) {
          await sdk.click(v.confirmPoint.x, v.confirmPoint.y, { after: 0.6 });
        }
        return {
          ok: true,
          usedFallback: false,
          pin,
          target: { x: tx, y: ty },
          zoomPass,
          inspected: totalInspected,
          verifyResult: v,
        };
      }

      if (v && v.fallback && !fallbackCandidate && zoomPass === 0) {
        fallbackCandidate = { pin, verifyResult: v };
      }
      if (dismissPin) await dismissPin({ pin, verifyResult: v || null });
    }
  }

  if (fallbackCandidate && skipValid === 0) {
    const { pin, verifyResult } = fallbackCandidate;
    await sdk.click(pin.x, pin.y, { after: clickAfterSec });
    const recheck = await opts.verifyPin({ pin, index: 0, zoomPass: 0, isFallbackRetry: true });
    if (recheck && (recheck.valid || recheck.fallback)) {
      if (confirmPin) await confirmPin({ pin, verifyResult: recheck });
      else if (recheck.confirmPoint) await sdk.click(recheck.confirmPoint.x, recheck.confirmPoint.y, { after: 0.6 });
      return {
        ok: true,
        usedFallback: true,
        pin,
        zoomPass: 0,
        inspected: totalInspected,
        verifyResult: recheck || verifyResult,
      };
    }
  }

  return {
    ok: false,
    usedFallback: false,
    pin: null,
    inspected: totalInspected,
    reason: 'no_valid_pin',
  };
}

module.exports = {
  clusterNearbyPins,
  selectNearestMapPin,
};
