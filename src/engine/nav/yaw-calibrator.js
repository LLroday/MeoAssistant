'use strict';

/**
 * GAP-83: Zero-Config Persistent Yaw & Heading-Model Auto-Calibration Profile (Engine Persistence + Calibration Layer).
 *
 * Solves a universal 3D / desktop automation problem:
 *   Users freely adjust in-app camera/steering mouse sensitivity or DPI without editing flow constants.
 *   Hardcoding `pxPerDeg` or `headingModel` breaks whenever user settings differ across machines.
 *
 * Capabilities:
 *   1. Persistent Calibration Profile (`data/user-data/nav_calibration/<key>.json`):
 *      - Automatically resolves a clean profile key (explicit `calibrationKey`, or project ID / sanitized window title).
 *      - Stores `{ pxPerDeg, headingModel, bodyLagTauMs, samples, updatedAt, source }`.
 *   2. Active 2-Second Zero-Config Probe (`probeYawProfile`):
 *      - Phase A (Static Model Probe, ~0.35s): sends a symmetric static camera pulse (`+probeDx` -> settle -> `-probeDx`).
 *        If the observed heading rotates proportionally, `headingModel = "body_direct"` AND `pxPerDeg` is immediately measured!
 *        If the observed heading stays virtually unchanged (`|delta| < 3°`), `headingModel = "camera_led"` (arrow = body heading).
 *      - Phase B (Walking Sensitivity Probe, ~1.4s, only for `camera_led`): holds `forwardKey` briefly while applying
 *        `+testDx` / `-testDx` pulses so the actor walks ~1-2m in place without drifting far, measuring exact `pxPerDeg`
 *        and estimating `bodyLagTauMs`.
 *   3. Seamless Runtime Self-Healing (`persistOnlineCalibration`):
 *      - When `HeadingEstimator` detects at runtime that the user changed sensitivity mid-session (online `calSamples >= 2`
 *        and `|new - saved| / saved >= 0.12`), automatically updates the persistent profile on disk so future runs start
 *        immediately with the user's new sensitivity — zero manual reconfiguration!
 *
 * Cross-genre check:
 *   - 3D 3rd-person open world (`camera_led`, e.g. body arrow lags camera while walking)
 *   - 3D 1st-person / tactical shooter (`body_direct`, view cone / arrow rotates while standing still)
 *   - Racing / vehicle / CAD 3D viewport (`camera_led` or `body_direct` depending on steering/orbit mode)
 */

const { angleDiffDeg } = require('./path-steering');

function sanitizeProfileKey(raw) {
  const s = String(raw || '').trim().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]+/g, '_').replace(/^_+|_+$/g, '');
  return s || 'default';
}

function profileRelPath(key) {
  return `nav_calibration/${sanitizeProfileKey(key)}.json`;
}

function loadYawProfile(sdk, key) {
  if (!sdk || typeof sdk.readDataFile !== 'function') return null;
  const safeKey = sanitizeProfileKey(key);
  try {
    const raw = sdk.readDataFile(profileRelPath(safeKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !Number.isFinite(Number(parsed.pxPerDeg)) || Number(parsed.pxPerDeg) <= 0.2) return null;
    return {
      key: safeKey,
      pxPerDeg: Number(parsed.pxPerDeg),
      headingModel: ['camera_led', 'body_direct', 'auto'].includes(parsed.headingModel) ? parsed.headingModel : 'auto',
      bodyLagTauMs: Number.isFinite(Number(parsed.bodyLagTauMs)) ? Number(parsed.bodyLagTauMs) : 130,
      samples: Number(parsed.samples || 0),
      source: String(parsed.source || 'cached'),
      updatedAt: parsed.updatedAt || null,
    };
  } catch {
    return null;
  }
}

function saveYawProfile(sdk, key, data = {}) {
  if (!sdk || typeof sdk.writeDataFile !== 'function') return null;
  const safeKey = sanitizeProfileKey(key);
  const px = Number(data.pxPerDeg);
  if (!Number.isFinite(px) || px <= 0.2 || px > 200) return null;
  const payload = {
    key: safeKey,
    pxPerDeg: Math.round(px * 100) / 100,
    headingModel: ['camera_led', 'body_direct', 'auto'].includes(data.headingModel) ? data.headingModel : 'auto',
    bodyLagTauMs: Number.isFinite(Number(data.bodyLagTauMs)) ? Math.round(Number(data.bodyLagTauMs)) : 130,
    samples: Number(data.samples || 1),
    source: String(data.source || 'auto_probe'),
    updatedAt: new Date().toISOString(),
  };
  try {
    sdk.writeDataFile(profileRelPath(safeKey), JSON.stringify(payload, null, 2));
    return payload;
  } catch {
    return null;
  }
}

function medianOf(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

/**
 * Active 2-phase probe: detects `headingModel` (`camera_led` vs `body_direct`) AND `pxPerDeg`
 * directly from live input-heading causality without requiring any hardcoded game settings.
 */
async function probeYawProfile(sdk, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const getHeading = o.getHeading;
  if (typeof getHeading !== 'function') {
    throw new Error('ensureYawCalibration / probeYawProfile 需要 getHeading() 朝向读取回调');
  }

  const testDx = Math.max(80, Math.min(900, Math.round(Number(o.testDx ?? 320))));
  const samples = Math.max(1, Math.min(5, Math.round(Number(o.samples ?? 1))));
  const forwardKey = String(o.forwardKey || 'w');
  const staticSettleSec = Math.max(0.12, Number(o.staticSettleSec ?? 0.22));
  const walkSettleSec = Math.max(0.35, Number(o.walkSettleSec ?? 0.62));
  const duration = Math.max(0.03, Number(o.duration ?? 0.09));

  const hInit = Number(await getHeading());
  if (!Number.isFinite(hInit)) {
    return {
      ok: false,
      reason: 'heading_unavailable',
      error: '当前画面未读到有效朝向（如小地图被遮挡或不在可移动场景），跳过主动标定并等待运行期在线自校准',
    };
  }

  const detail = [];
  const staticRatios = [];

  // Phase A: Static camera turn probe — zero character movement!
  await sdk.moveRelative(testDx, 0, { duration, steps: 5 });
  await sdk.sleep(staticSettleSec);
  const hStaticPlus = Number(await getHeading());
  await sdk.moveRelative(-testDx, 0, { duration, steps: 5 });
  await sdk.sleep(staticSettleSec);
  const hStaticBack = Number(await getHeading());

  let detectedModel = 'camera_led';
  if (Number.isFinite(hStaticPlus)) {
    const dPlus = angleDiffDeg(hInit, hStaticPlus);
    detail.push({ phase: 'static+', dx: testDx, deg: Math.round(dPlus * 10) / 10 });
    if (dPlus >= 4 && dPlus <= 165) {
      staticRatios.push(Math.abs(testDx / dPlus));
    }
    if (Number.isFinite(hStaticBack)) {
      const dMinus = -angleDiffDeg(hStaticPlus, hStaticBack);
      detail.push({ phase: 'static-', dx: -testDx, deg: Math.round(-dMinus * 10) / 10 });
      if (dMinus >= 4 && dMinus <= 165) {
        staticRatios.push(Math.abs(testDx / dMinus));
      }
    }
  }

  if (staticRatios.length >= 1) {
    detectedModel = 'body_direct';
    // Optional extra static samples if requested
    for (let i = 1; i < samples; i += 1) {
      const h0 = Number(await getHeading());
      await sdk.moveRelative(testDx, 0, { duration, steps: 5 });
      await sdk.sleep(staticSettleSec);
      const h1 = Number(await getHeading());
      await sdk.moveRelative(-testDx, 0, { duration, steps: 5 });
      await sdk.sleep(staticSettleSec);
      const h2 = Number(await getHeading());
      if (Number.isFinite(h0) && Number.isFinite(h1)) {
        const d1 = angleDiffDeg(h0, h1);
        if (d1 >= 4 && d1 <= 165) staticRatios.push(Math.abs(testDx / d1));
      }
      if (Number.isFinite(h1) && Number.isFinite(h2)) {
        const d2 = -angleDiffDeg(h1, h2);
        if (d2 >= 4 && d2 <= 165) staticRatios.push(Math.abs(testDx / d2));
      }
    }
    const med = Math.round(medianOf(staticRatios) * 100) / 100;
    return {
      ok: true,
      pxPerDeg: med,
      headingModel: detectedModel,
      bodyLagTauMs: 0,
      samples: staticRatios.length,
      source: 'active_static_probe',
      detail,
    };
  }

  // Phase B: `camera_led` confirmed (arrow stayed put during static camera turn).
  // Hold forwardKey briefly and execute symmetric +/- turns so net heading change is ~0 and travel is minimal (~1.5s).
  const walkRatios = [];
  let lagTauEst = 125;
  try {
    await sdk.key(forwardKey, { mode: 'down' });
    await sdk.sleep(Math.min(0.42, walkSettleSec * 0.75));
    for (let i = 0; i < samples; i += 1) {
      for (const sign of [1, -1]) {
        if (typeof sdk.checkStop === 'function') sdk.checkStop();
        const h0 = Number(await getHeading());
        await sdk.moveRelative(sign * testDx, 0, { duration, steps: 5 });
        await sdk.sleep(0.14);
        const hMid = Number(await getHeading());
        await sdk.sleep(Math.max(0.22, walkSettleSec - 0.14));
        const h1 = Number(await getHeading());
        if (Number.isFinite(h0) && Number.isFinite(h1)) {
          const signedDeg = angleDiffDeg(h0, h1) * sign;
          detail.push({ phase: `walk${sign > 0 ? '+' : '-'}`, dx: sign * testDx, deg: Math.round(signedDeg * sign * 10) / 10 });
          if (signedDeg >= 4 && signedDeg <= 165) {
            walkRatios.push(Math.abs(testDx / signedDeg));
            if (Number.isFinite(hMid)) {
              const midFrac = (angleDiffDeg(h0, hMid) * sign) / signedDeg;
              if (midFrac > 0.18 && midFrac < 0.92) {
                const tau = Math.round(-140 / Math.log(1 - midFrac));
                if (tau >= 40 && tau <= 400) lagTauEst = Math.round(lagTauEst * 0.5 + tau * 0.5);
              }
            }
          }
        }
      }
    }
  } finally {
    await sdk.key(forwardKey, { mode: 'up' }).catch(() => {});
  }

  if (walkRatios.length === 0) {
    return {
      ok: false,
      headingModel: 'camera_led',
      reason: 'walk_turn_blocked',
      detail,
      error: '静止探针确认箭头=身体朝向(camera_led)，但行走脉冲期间未能测出有效角度变化（可能正贴墙受阻），将由运行期在线自校准接管',
    };
  }

  const med = Math.round(medianOf(walkRatios) * 100) / 100;
  return {
    ok: true,
    pxPerDeg: med,
    headingModel: 'camera_led',
    bodyLagTauMs: lagTauEst,
    samples: walkRatios.length,
    source: 'active_walk_probe',
    detail,
  };
}

/**
 * High-level zero-config entry point:
 *   1. Loads cached profile from `nav_calibration/<key>.json` unless `force: true` or expired (`maxAgeHours`).
 *   2. If missing/forced, runs `probeYawProfile` (~0.4-1.6s) and persists the result to disk!
 *   3. Returns `{ ok, cached, key, pxPerDeg, headingModel, bodyLagTauMs, ... }`.
 */
async function ensureYawCalibration(sdk, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const key = sanitizeProfileKey(o.key || o.calibrationKey || 'default');
  const force = Boolean(o.force);
  const maxAgeHours = Number(o.maxAgeHours ?? 0);

  if (!force) {
    const cached = loadYawProfile(sdk, key);
    if (cached) {
      let expired = false;
      if (maxAgeHours > 0 && cached.updatedAt) {
        const ageMs = Date.now() - Date.parse(cached.updatedAt);
        if (Number.isFinite(ageMs) && ageMs > maxAgeHours * 3600 * 1000) expired = true;
      }
      if (!expired) {
        return { ok: true, cached: true, ...cached };
      }
    }
  }

  const probed = await probeYawProfile(sdk, o);
  if (probed.ok) {
    const saved = saveYawProfile(sdk, key, probed);
    sdk.log?.(`[NavCalib] 自动标定完成并已持久化 (${key}): model=${probed.headingModel}, pxPerDeg=${probed.pxPerDeg}, tau=${probed.bodyLagTauMs}ms (${probed.samples}样本)`);
    return {
      ok: true,
      cached: false,
      ...(saved || { key, ...probed }),
      detail: probed.detail,
    };
  }

  sdk.log?.(`[NavCalib] ${probed.error || '主动标定未完成，回退在线标定'}`);
  return {
    ok: false,
    cached: false,
    key,
    pxPerDeg: Number.isFinite(Number(o.fallbackPxPerDeg)) ? Number(o.fallbackPxPerDeg) : 6.5,
    headingModel: probed.headingModel || 'auto',
    bodyLagTauMs: 130,
    reason: probed.reason,
    error: probed.error,
    detail: probed.detail,
  };
}

module.exports = {
  sanitizeProfileKey,
  profileRelPath,
  loadYawProfile,
  saveYawProfile,
  probeYawProfile,
  ensureYawCalibration,
};
