'use strict';

/**
 * GAP-100: Universal World-Map Coordinate Teleport Primitive (`meo.nav.teleportToCoord`).
 *
 * Responsibility (Single Responsibility):
 *  - Closed-loop orchestration of "open big map -> optional region switch -> pan/zoom onto the target
 *    world coordinate (or nearest teleport pin) -> verify popup -> confirm teleport -> wait for the
 *    scene to load & land -> optionally verify the landed world coordinate with a map tracker".
 *  - Pure orchestration: every game/application specific perception & input step is injected by the
 *    caller (`openMap` / `switchRegion` / `focusTarget` / `selectPin` / `confirmTeleport` /
 *    `waitArrival` / `mapTracker`), so this module contains zero game-specific knowledge.
 *  - Fail-Loud on missing/misspelled callbacks, on teleport failure after all retries, and on a
 *    landed position that misses `arrivalTolerancePx`.
 */

const { selectNearestMapPin } = require('../ui-map-pin');
const { StopRun } = require('../primitives');

function isStopError(err) {
  return Boolean(err && (err instanceof StopRun || err.name === 'StopRun'));
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function dist2d(ax, ay, bx, by) {
  return Math.hypot(Number(bx) - Number(ax), Number(by) - Number(ay));
}

function normalizeTarget(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const out = { x, y };
  if (raw.name) out.name = String(raw.name);
  if (raw.id !== undefined && raw.id !== null) out.id = raw.id;
  return out;
}

/**
 * Teleport to a world map coordinate / nearest teleport pin.
 *
 * @param {object} sdk  MeoAssistant sandbox SDK (injected by sandbox.js / callers)
 * @param {object} opts
 * @param {{ x: number, y: number, name?: string }} [opts.target]   Target world coordinate
 * @param {string} [opts.region]                                    Optional region/zone id to switch to
 * @param {Function} opts.openMap                                   `async (ctx) => void` open the big map
 * @param {Function} [opts.switchRegion]                            `async (ctx) => void|boolean` switch zone
 * @param {Function} [opts.focusTarget]                             `async (ctx) => void|boolean` pan/zoom to the target
 * @param {object[]} [opts.pinPreds]                                HSV pin rules for `selectNearestMapPin`
 * @param {Function} [opts.verifyPin]                               `verifyPin` callback for `selectNearestMapPin`
 * @param {Function} [opts.confirmTeleport]                         `async (ctx) => void|boolean` confirm & teleport
 * @param {Function} [opts.waitArrival]                             `async (ctx) => boolean|{ ok, pose? }` wait for landing
 * @param {object} [opts.mapTracker]                                `{ locate: async () => pose }` arrival verification
 * @param {number} [opts.arrivalTolerancePx=240]                    Max allowed |landed - target| distance
 * @param {number} [opts.maxAttempts=2]                             Retry budget
 * @param {number} [opts.betweenAttemptsSec=0.6]                    Cooldown between attempts
 * @param {boolean} [opts.dryRun=false]                             Validate config only, issue zero input
 */
async function teleportToCoord(sdk, opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};

  // ── Fail-Loud static validation ──────────────────────────────────────────
  const openMap = typeof o.openMap === 'function' ? o.openMap : null;
  if (!openMap) {
    throw new Error('meo.nav.teleportToCoord 必须提供 openMap(ctx) 回调（打开大地图的感知/输入步骤由调用方注入）');
  }
  const confirmTeleport = typeof o.confirmTeleport === 'function' ? o.confirmTeleport : null;
  if (!confirmTeleport) {
    throw new Error('meo.nav.teleportToCoord 必须提供 confirmTeleport(ctx) 回调（点击传送按钮/弹窗确认）');
  }
  const waitArrival = typeof o.waitArrival === 'function' ? o.waitArrival : null;
  if (!waitArrival) {
    throw new Error('meo.nav.teleportToCoord 必须提供 waitArrival(ctx) 回调（等待场景加载并落地）');
  }

  const target = normalizeTarget(o.target);
  const usePinSelect = Array.isArray(o.pinPreds) && o.pinPreds.length > 0;
  if (usePinSelect && typeof o.verifyPin !== 'function') {
    throw new Error('meo.nav.teleportToCoord 传入 pinPreds 时必须同时提供 verifyPin(ctx) 回调');
  }
  const focusTarget = typeof o.focusTarget === 'function' ? o.focusTarget : null;
  if (!target && !usePinSelect && !focusTarget) {
    throw new Error('meo.nav.teleportToCoord 需要 target({ x, y }) 世界坐标，或 pinPreds（找最近传送针），或 focusTarget 回调');
  }
  if (o.region !== undefined && o.region !== null && typeof o.switchRegion !== 'function') {
    throw new Error('meo.nav.teleportToCoord 指定了 region 但未提供 switchRegion(ctx) 回调（切区步骤不能静默跳过）');
  }

  const switchRegion = typeof o.switchRegion === 'function' ? o.switchRegion : null;
  const mapTracker = (o.mapTracker && typeof o.mapTracker.locate === 'function') ? o.mapTracker : null;
  const arrivalTolerancePx = Math.max(1, num(o.arrivalTolerancePx, 240));
  const maxAttempts = Math.max(1, Math.round(num(o.maxAttempts, 2)));
  const betweenAttemptsSec = Math.max(0, num(o.betweenAttemptsSec, 0.6));
  const settleMs = Math.max(0, num(o.settleMs, 0));
  const dryRun = Boolean(o.dryRun);
  const startedAt = Date.now();

  const logs = [];
  const log = (msg) => {
    logs.push(msg);
    try { sdk?.log?.(msg); } catch { /* logging must never break navigation */ }
  };

  if (dryRun) {
    const plan = [
      'openMap',
      switchRegion ? `switchRegion(${o.region})` : null,
      focusTarget ? 'focusTarget' : (usePinSelect ? 'selectNearestMapPin' : null),
      'confirmTeleport',
      'waitArrival',
      mapTracker ? 'verifyArrival' : null,
    ].filter(Boolean);
    return {
      ok: true,
      dryRun: true,
      attempts: 0,
      target,
      region: o.region ? String(o.region) : null,
      plan,
      arrivalTolerancePx,
      elapsedMs: Date.now() - startedAt,
    };
  }

  let lastResult = null;
  let attempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    attempts = attempt;
    const ctx = {
      attempt,
      maxAttempts,
      target,
      region: o.region ? String(o.region) : null,
      sdk,
      log,
    };
    let pin = null;
    try {
      if (typeof sdk?.checkStop === 'function') sdk.checkStop();

      // 1) Open the world map
      await openMap(ctx);

      // 2) Optional region / zone switch
      if (switchRegion) {
        const sw = await switchRegion(ctx);
        if (sw === false) {
          lastResult = { ok: false, reason: 'switch_region_failed', attempt };
          log(`[Teleport] 第 ${attempt} 次切区 ${ctx.region} 失败`);
          if (attempt < maxAttempts) await sleepSec(sdk, betweenAttemptsSec);
          continue;
        }
      }

      // 3) Focus / pan onto the target coordinate, or select the nearest clickable teleport pin
      if (focusTarget) {
        const fr = await focusTarget(ctx);
        if (fr === false) {
          lastResult = { ok: false, reason: 'focus_target_failed', attempt };
          log(`[Teleport] 第 ${attempt} 次无法把地图聚焦到目标坐标`);
          if (attempt < maxAttempts) await sleepSec(sdk, betweenAttemptsSec);
          continue;
        }
      } else if (usePinSelect) {
        pin = await selectNearestMapPin(sdk, {
          ...(o.pinSelect || {}),
          pinPreds: o.pinPreds,
          verifyPin: o.verifyPin,
          targetPred: o.pinSelect?.targetPred,
        });
        if (!pin || pin.ok !== true) {
          lastResult = { ok: false, reason: 'pin_not_found', attempt, pin };
          log(`[Teleport] 第 ${attempt} 次未找到可点击的传送针（${pin?.reason || 'no_valid_pin'}）`);
          if (attempt < maxAttempts) await sleepSec(sdk, betweenAttemptsSec);
          continue;
        }
        ctx.pin = pin;
      }

      if (settleMs > 0) await sleepSec(sdk, settleMs / 1000);

      // 4) Confirm teleport (button / popup)
      const confirmed = await confirmTeleport(ctx);
      if (confirmed === false) {
        lastResult = { ok: false, reason: 'confirm_failed', attempt, pin };
        log(`[Teleport] 第 ${attempt} 次点击确认传送未生效`);
        if (attempt < maxAttempts) await sleepSec(sdk, betweenAttemptsSec);
        continue;
      }

      // 5) Wait for the scene to load & the character to land
      const arrival = await waitArrival(ctx);
      const arrived = (arrival === true) || (arrival && arrival.ok === true);
      if (!arrived) {
        lastResult = {
          ok: false,
          reason: 'arrival_timeout',
          attempt,
          pin,
          arrival: arrival && typeof arrival === 'object' ? arrival : null,
        };
        log(`[Teleport] 第 ${attempt} 次等待落地超时或被中断`);
        if (attempt < maxAttempts) await sleepSec(sdk, betweenAttemptsSec);
        continue;
      }

      // 6) Optional landed-coordinate verification
      if (mapTracker) {
        const pose = await mapTracker.locate();
        const found = pose && pose.found !== false
          && Number.isFinite(Number(pose.x)) && Number.isFinite(Number(pose.y));
        if (!found) {
          lastResult = { ok: false, reason: 'arrival_pose_lost', attempt, pin, arrival: pose || null };
          log(`[Teleport] 第 ${attempt} 次落地后无法定位当前坐标`);
          if (attempt < maxAttempts) await sleepSec(sdk, betweenAttemptsSec);
          continue;
        }
        const landed = { x: Number(pose.x), y: Number(pose.y) };
        const distPx = target ? dist2d(landed.x, landed.y, target.x, target.y) : 0;
        if (target && distPx > arrivalTolerancePx) {
          lastResult = {
            ok: false,
            reason: 'arrival_out_of_tolerance',
            attempt,
            pin,
            landed,
            distancePx: Math.round(distPx * 10) / 10,
            arrivalTolerancePx,
          };
          log(`[Teleport] 第 ${attempt} 次落地坐标偏差 ${Math.round(distPx)}px > 容差 ${arrivalTolerancePx}px`);
          if (attempt < maxAttempts) await sleepSec(sdk, betweenAttemptsSec);
          continue;
        }
        return {
          ok: true,
          attempts,
          target,
          region: ctx.region,
          pin: pin || null,
          landed,
          distancePx: Math.round(distPx * 10) / 10,
          arrivalTolerancePx,
          verified: true,
          elapsedMs: Date.now() - startedAt,
          logs,
        };
      }

      return {
        ok: true,
        attempts,
        target,
        region: ctx.region,
        pin: pin || null,
        landed: (arrival && typeof arrival === 'object' && arrival.pose) ? arrival.pose : null,
        verified: false,
        arrivalTolerancePx,
        elapsedMs: Date.now() - startedAt,
        logs,
      };
    } catch (e) {
      if (isStopError(e)) throw e;
      lastResult = {
        ok: false,
        reason: 'exception',
        attempt,
        pin,
        error: e?.message || String(e),
      };
      log(`[Teleport] 第 ${attempt} 次传送抛错：${e?.message || e}`);
      if (attempt < maxAttempts) await sleepSec(sdk, betweenAttemptsSec);
    }
  }

  const err = new Error(
    `meo.nav.teleportToCoord 传送失败（重试 ${attempts} 次后放弃）：${lastResult?.reason || 'unknown'}`
    + `${lastResult?.error ? ` — ${lastResult.error}` : ''}`,
  );
  err.result = lastResult || { ok: false, reason: 'unknown', attempts };
  err.logs = logs;
  throw err;
}

async function sleepSec(sdk, sec) {
  if (!(sec > 0)) return;
  if (typeof sdk?.sleep === 'function') {
    await sdk.sleep(sec);
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, sec * 1000));
}

module.exports = {
  teleportToCoord,
  normalizeTarget,
};
