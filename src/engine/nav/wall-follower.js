'use strict';

/**
 * GAP-73 / DEBT-07: Decoupled 3D obstacle recovery & doorway exploration primitives.
 * - `scanOpenCorridor`: 360° visual doorway/open-corridor scanner using `forwardProbe`
 * - `tryVaultLowObstacle`: non-disruptive forward jump/vault recovery
 * - `executeBug2WallFollow`: committed Bug2 wall-contour following + expanding storefront strafe-slide
 */

async function scanOpenCorridor(sdk, opts = {}) {
  const steps = Math.max(3, Math.min(12, Math.round(Number(opts.steps ?? 6))));
  const fullTurnPx = Math.max(400, Number(opts.fullTurnPx ?? 2400));
  const stepDx = Math.round(fullTurnPx / steps);
  const probeSlot = String(opts.probeSlot || 'nav_corridor_scan');
  const settleSec = Math.max(0.03, Number(opts.settleSec ?? 0.08));
  const scoreExtra = typeof opts.scoreExtra === 'function' ? opts.scoreExtra : null;
  const onTurn = typeof opts.onTurn === 'function' ? opts.onTurn : null;
  const turn = async (dx, o2) => { await sdk.moveRelative(dx, 0, o2); if (onTurn) onTurn(dx); };

  const samples = [];
  for (let i = 0; i < steps; i += 1) {
    if (typeof sdk.checkStop === 'function') sdk.checkStop();
    if (i > 0) {
      await turn(stepDx, { duration: 0.09, steps: 4 });
      await sdk.sleep(settleSec);
    }
    let opennessCenter = 0.5;
    let opennessSide = 0.5;
    let centerOccluded = false;
    if (sdk.vision && typeof sdk.vision.forwardProbe === 'function') {
      const fp = await sdk.vision.forwardProbe({ slot: probeSlot, reset: i === 0 }).catch(() => null);
      if (fp && fp.openness) {
        opennessCenter = Number(fp.openness.center ?? 0.5);
        opennessSide = (Number(fp.openness.left ?? 0.5) + Number(fp.openness.right ?? 0.5)) * 0.5;
        centerOccluded = Boolean(fp.centerOccluded);
      }
    }
    const extra = scoreExtra ? Number(await scoreExtra({ step: i, angleDeg: (i * 360) / steps })) || 0 : 0;
    const score = (centerOccluded ? -0.5 : 0) + opennessCenter * 1.4 + opennessSide * 0.35 + extra;
    samples.push({ step: i, angleDeg: Math.round((i * 360) / steps), opennessCenter, centerOccluded, score });
  }

  samples.sort((a, b) => b.score - a.score);
  const best = samples[0] || { step: 0, angleDeg: 0, opennessCenter: 0.5, score: 0 };

  const curStep = steps - 1;
  let deltaSteps = best.step - curStep;
  if (deltaSteps > steps / 2) deltaSteps -= steps;
  if (deltaSteps < -steps / 2) deltaSteps += steps;
  const turnPx = Math.round(deltaSteps * stepDx);
  if (Math.abs(turnPx) >= 20) {
    await turn(turnPx, { duration: 0.14, steps: 5 });
    await sdk.sleep(settleSec);
  }

  return {
    ok: true,
    bestStep: best.step,
    bestAngleDeg: best.angleDeg,
    bestScore: Math.round(best.score * 1000) / 1000,
    opennessCenter: Math.round(best.opennessCenter * 1000) / 1000,
    samples,
  };
}

async function tryVaultLowObstacle(sdk, ctx = {}) {
  const {
    jumpKey = 'space',
    vaultDoubleTap = false,
    useForwardProbe = false,
    probeSlot = 'nav_beacon_fp',
    pressForward,
    vaultCount = 1,
  } = ctx;

  sdk.log?.(`[Nav] 低矮障碍翻越 #${vaultCount} (保持前进 + ${String(jumpKey).toUpperCase()} 跳跃翻越)`);
  if (typeof pressForward === 'function') await pressForward();
  await sdk.key(jumpKey, { mode: 'press', hold: 0.08 });
  if (vaultDoubleTap) {
    await sdk.sleep(0.22);
    await sdk.key(jumpKey, { mode: 'press', hold: 0.08 });
  }
  await sdk.sleep(0.38);
  if (useForwardProbe && sdk.vision && typeof sdk.vision.forwardProbe === 'function') {
    const fp = await sdk.vision.forwardProbe({ slot: probeSlot }).catch(() => null);
    if (fp && !fp.stalledByFlow) return true;
  }
  return false;
}

async function executeBug2WallFollow(sdk, ctx = {}) {
  const {
    contourSign = 1,
    curDist = null,
    onSolidRoad = false,
    wallFollowCount = 1,
    closeDistThreshold = 18,
    falseOpeningStreak = 0,
    pxPerDeg = 6,
    dropClimbKey = '',
    backKey = 's',
    strafeLeftKey = 'a',
    strafeRightKey = 'd',
    jumpKey = 'space',
    sprintKey = '',
    allowVault = true,
    useForwardProbe = false,
    probeSlot = 'nav_beacon_fp',
    checkClimbing = null,
    checkInterrupt = null,
    readMinimapGuide = null,
    readDistance = null,
    distFilter = null,
    getTicks = () => 0,
    getElapsedSec = () => 0,
    getWDown = () => false,
    setSprintDown = null,
    getSprintDown = () => false,
    onOpenness = null,
    releaseAll,
    pressForward,
    turnCam,
    turnDeg,
    scanCorridor,
  } = ctx;

  const isClose = curDist !== null && curDist <= closeDistThreshold;
  const extraReach = isClose ? Math.min(20, falseOpeningStreak * 6) : 0;
  const segTicks = isClose ? (11 + extraReach) : (onSolidRoad ? 14 : 30);
  const turnPx = Math.round(contourSign * pxPerDeg * 90);
  const useStrafeSlide = Boolean(isClose && (falseOpeningStreak >= 1 || curDist >= 15));
  sdk.log?.(`[Nav] Bug2 沿墙寻门/绕楼 #${wallFollowCount} (方向=${contourSign > 0 ? '右' : '左'}, 模式=${useStrafeSlide ? '侧移扫门' : '转角沿墙'}, dist=${curDist ?? '?'}m, 步数=${segTicks}${extraReach > 0 ? ', 扩距+' + extraReach : ''})`);

  await releaseAll();
  if (dropClimbKey && checkClimbing && await checkClimbing().catch(() => false)) {
    await sdk.key(dropClimbKey, { after: 0.7 });
  }
  if (typeof sdk.holdKey === 'function') {
    await sdk.holdKey(backKey, isClose ? 500 : 480);
  } else {
    await sdk.key(backKey, { mode: 'down' });
    await sdk.sleep(isClose ? 0.50 : 0.48);
    await sdk.key(backKey, { mode: 'up' });
  }
  if (useStrafeSlide) {
    const sKey = contourSign > 0 ? strafeRightKey : strafeLeftKey;
    const slideSec = Math.min(3.0, 1.15 + Math.min(4, falseOpeningStreak) * 0.55);
    await sdk.key(sKey, { mode: 'down' });
    await sdk.sleep(slideSec);
    await sdk.key(sKey, { mode: 'up' });
    await pressForward();
    await sdk.sleep(0.75);
    await releaseAll();
    return { stop: false, foundOpening: true, hitDeadEnd: false, strafeSlide: true };
  }
  await turnCam(turnPx, { duration: 0.14, steps: 5 });

  if (useForwardProbe && sdk.vision && typeof sdk.vision.forwardProbe === 'function') {
    await sdk.vision.forwardProbe({ slot: probeSlot, reset: true }).catch(() => null);
  }

  let movedTicks = 0;
  let blockedInWall = 0;
  let hitDeadEnd = false;
  await pressForward();
  if (!isClose && sprintKey && !getSprintDown()) {
    await sdk.key(sprintKey, { mode: 'down' }).catch(() => {});
    if (setSprintDown) setSprintDown(true);
  }
  try {
    for (let t = 0; t < segTicks; t += 1) {
      if (typeof sdk.checkStop === 'function') sdk.checkStop();
      await sdk.sleep(0.11);

      if (checkInterrupt) {
        const intr = await checkInterrupt({
          tick: getTicks(),
          elapsedSec: getElapsedSec(),
          distance: distFilter ? distFilter.value : curDist,
          wDown: getWDown(),
          wallFollowing: true,
        });
        if (intr && intr.stop) {
          return { stop: true, reason: String(intr.reason || 'interrupted'), interrupt: intr };
        }
      }

      let fpNow = null;
      if (useForwardProbe && sdk.vision && typeof sdk.vision.forwardProbe === 'function') {
        fpNow = await sdk.vision.forwardProbe({ slot: probeSlot }).catch(() => null);
        if (fpNow && fpNow.openness) {
          if (onOpenness) onOpenness(fpNow.openness);
          const wallSideOpen = contourSign > 0 ? Number(fpNow.openness.left || 0) : Number(fpNow.openness.right || 0);
          const openThresh = isClose
            ? (falseOpeningStreak >= 1 ? 0.68 : 0.54)
            : (falseOpeningStreak >= 1 ? 0.78 : 0.64);
          const minTicks = (isClose ? 5 : 6) + Math.min(20, falseOpeningStreak * 6);
          if (t >= minTicks && movedTicks >= Math.max(3, minTicks - 1) && !fpNow.centerOccluded && wallSideOpen >= openThresh) {
            sdk.log?.(`[Nav] 沿墙检测到侧方门洞/路口豁口 (open=${wallSideOpen.toFixed(2)})，向目标侧切入！`);
            await releaseAll();
            await turnCam(Math.round(-contourSign * pxPerDeg * (isClose ? 76 : 68)), { duration: 0.12, steps: 4 });
            return { stop: false, foundOpening: true, hitDeadEnd: false };
          }
        }
        if (fpNow && fpNow.stalledByFlow) {
          blockedInWall += 1;
          if (blockedInWall >= 3) {
            if (allowVault && !fpNow.centerOccluded && blockedInWall === 3) {
              await sdk.key(jumpKey, { mode: 'press', hold: 0.08 });
              await sdk.sleep(0.25);
            } else {
              hitDeadEnd = true;
              sdk.log?.('[Nav] 沿墙触及墙角/死胡同，执行 360° 出口扫描并切换轮廓方向');
              break;
            }
          }
        } else {
          movedTicks += 1;
          blockedInWall = 0;
        }
      } else {
        movedTicks += 1;
      }

      if (readMinimapGuide && !isClose && t >= 8 && movedTicks >= 6 && t % 4 === 0 && (!fpNow || !fpNow.centerOccluded)) {
        const mg = await readMinimapGuide({ tick: getTicks(), wallFollowing: true }).catch(() => null);
        const isSolidGuide = String(mg?.pathType || '') === 'solid';
        const rejoinedRoad = !onSolidRoad || Math.abs(Number(mg?.ctePx || 0)) <= 10;
        if (mg && mg.found && isSolidGuide && rejoinedRoad && mg.headingValid !== false && Number.isFinite(Number(mg.bearingDeg)) && Math.abs(Number(mg.bearingDeg)) <= 28) {
          sdk.log?.(`[Nav] 沿墙寻门命中开阔地图引导通路 (bearing=${mg.bearingDeg}°)，切回主追踪！`);
          return { stop: false, foundOpening: true, hitDeadEnd: false };
        }
      }
    }
  } finally {
    await releaseAll();
  }

  if (hitDeadEnd && useForwardProbe && typeof scanCorridor === 'function') {
    await scanCorridor();
    await pressForward();
    await sdk.sleep(0.75);
    await releaseAll();
    return { stop: false, foundOpening: false, hitDeadEnd: true };
  }

  if (readDistance && distFilter) {
    const rawAfter = await readDistance({ tick: getTicks(), wallFollowing: true }).catch(() => null);
    if (rawAfter !== null && rawAfter !== undefined && Number.isFinite(Number(rawAfter))) {
      distFilter.update(Number(rawAfter));
    }
  }

  await turnDeg(-contourSign * 45, { duration: 0.13, steps: 5 });
  return { stop: false, foundOpening: movedTicks >= 8, hitDeadEnd: false };
}

module.exports = {
  scanOpenCorridor,
  tryVaultLowObstacle,
  executeBug2WallFollow,
};
