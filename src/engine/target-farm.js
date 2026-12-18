'use strict';

/**
 * GAP-101: Universal Multi-Target Cooldown / Respawn Rotation Farm Scheduler
 * (`meo.pipeline.runTargetFarm`).
 *
 * Strictly domain-agnostic orchestration layer (zero game/application specifics):
 * many targets (world bosses, resource nodes, queue items ...) each own an independent quota
 * (e.g. 5 runs) and respawn cooldown (e.g. 60~180s). A naive nested loop wastes almost all of its
 * time idling in front of a single target that is on cooldown, and one unreachable target can
 * stall the whole batch.
 *
 * `runTargetFarm(opts)` instead:
 *   - keeps a per-target ledger `{ quota, consumed, remaining, status, failures, readyAt }`,
 *   - always picks the best READY target: `priority` desc → same region first (`preferSameRegion`)
 *     → nearest to the current position → earliest ready → declaration order,
 *   - rotates away from a cooling target instead of waiting in place (only when EVERY unfinished
 *     target is cooling does it sleep exactly `min(readyAt) - now`),
 *   - recalibrates the local quota from REAL state twice: the optional `readQuota(target, ctx)`
 *     pre-probe (`remaining <= 0` ⇒ mark completed, never travel there) and an explicit
 *     `remaining` returned by `executeTarget`,
 *   - circuit-breaks a single target after `maxTargetFailures` consecutive failures
 *     (status `abandoned`) and keeps farming the rest,
 *   - understands the generic "not ready yet" answer: when `executeTarget` returns
 *     `{ ok: false, retryAfterCooldown: true, cooldownSec, reason }` the target is NOT broken —
 *     it is merely busy/respawning (e.g. a boss that has not spawned back). Such a deferral is
 *     re-queued with `readyAt = now + cooldownSec * 1000` WITHOUT touching the failure counter,
 *     and is bounded by its own ceiling `maxCooldownDeferrals` (default 6) so a permanently
 *     busy target can never delay the batch forever,
 *   - persists a resumable checkpoint through `sdk.readDataFile` / `sdk.writeDataFile` keyed by
 *     the daily cycle from `pipeline.js`'s `cycleKeyFor` (`resetHour`, default 4 => a "day" runs
 *     04:00 → next 03:59), so an interrupted run resumes exactly the remaining targets/quota and a
 *     new cycle resets everything,
 *   - terminates loudly with a structured reason (`completed` / `partial` / `cooldown_exceeded` /
 *     `max_total_runs` / `dry_run`) plus a full per-target report.
 */

const {
  cycleKeyFor,
  safeCheckpointName,
  loadCheckpointJson,
  saveCheckpointJson,
} = require('./checkpoint');
const { isStopError, sdkSleep } = require('./primitives');

const REASON = {
  COMPLETED: 'completed',
  PARTIAL: 'partial',
  COOLDOWN_EXCEEDED: 'cooldown_exceeded',
  MAX_TOTAL_RUNS: 'max_total_runs',
  DRY_RUN: 'dry_run',
};

function finiteOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Normalize + Fail-Loud validate the target table.
 */
function normalizeTargets(targetsIn) {
  if (!Array.isArray(targetsIn) || targetsIn.length === 0) {
    throw new Error('meo.pipeline.runTargetFarm 需要非空的 targets 数组（每项 { id, name?, region?, x?, y?, quota?, cooldownSec?, priority?, enabled?, meta? }）');
  }
  const seen = new Set();
  return targetsIn.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`meo.pipeline.runTargetFarm 的 targets[${i}] 必须是对象`);
    }
    const id = String(raw.id ?? raw.key ?? '').trim();
    if (!id) {
      throw new Error(`meo.pipeline.runTargetFarm 的 targets[${i}] 缺少 id（断点续跑与配额台账都依赖它）`);
    }
    if (seen.has(id)) {
      throw new Error(`meo.pipeline.runTargetFarm 的 targets 中 id「${id}」重复，配额与断点状态会互相覆盖`);
    }
    seen.add(id);
    const quota = Math.max(0, Math.round(finiteOr(raw.quota, 1)));
    const estimatedTravelSec = Math.max(0, finiteOr(raw.estimatedTravelSec, 0));
    const rawPolicy = String(raw.cooldownPolicy || '').trim().toLowerCase();
    let cooldownPolicy = 'rotate';
    if (['auto', 'rotate', 'stay'].includes(rawPolicy)) {
      cooldownPolicy = rawPolicy;
    } else if (rawPolicy) {
      throw new Error(`meo.pipeline.runTargetFarm 的 targets[${i}].cooldownPolicy 无效（${raw.cooldownPolicy}），仅支持 "auto" / "rotate" / "stay"`);
    } else if (estimatedTravelSec > 0) {
      cooldownPolicy = 'auto';
    }
    return {
      id,
      name: String(raw.name || id),
      region: String(raw.region ?? ''),
      x: Number.isFinite(Number(raw.x)) ? Number(raw.x) : null,
      y: Number.isFinite(Number(raw.y)) ? Number(raw.y) : null,
      quota,
      cooldownSec: Math.max(0, finiteOr(raw.cooldownSec, 0)),
      cooldownPolicy,
      estimatedTravelSec,
      priority: finiteOr(raw.priority, 0),
      enabled: raw.enabled !== false,
      meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : null,
      index: i,
    };
  });
}

function distOf(a, b) {
  if (a.x === null || a.y === null || b.x === null || b.y === null) return 0;
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * Greedy nearest-neighbour ordering inside one region (deterministic, used by `dryRun` planning
 * and by the runtime picker's distance tie-break). Targets without coordinates keep their
 * declaration order behind the located ones.
 */
function planRegionOrder(list, origin) {
  const rest = list.slice();
  const sequence = [];
  let cursor = origin && origin.x !== null && origin.y !== null ? { x: origin.x, y: origin.y } : null;
  let first = true;
  while (rest.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < rest.length; i += 1) {
      const cand = rest[i];
      const d = (cursor && cand.x !== null && cand.y !== null) ? distOf(cursor, cand) : Infinity;
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    const picked = rest.splice(bestIdx, 1)[0];
    const step = {
      id: picked.id,
      name: picked.name,
      stepPx: Number.isFinite(bestDist) ? Math.round(bestDist * 10) / 10 : null,
      first: first && sequence.length === 0,
    };
    sequence.push(step);
    if (picked.x !== null && picked.y !== null) cursor = { x: picked.x, y: picked.y };
    first = false;
  }
  return sequence;
}

async function runTargetFarm(sdk, opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {};
  const targets = normalizeTargets(options.targets);
  if (typeof options.executeTarget !== 'function') {
    throw new Error('meo.pipeline.runTargetFarm 需要 executeTarget(target, ctx) 回调：执行单次目标任务并返回 { ok, consumed?, remaining?, cooldownSec?, retryAfterCooldown?, reason? }');
  }
  if (options.readQuota !== undefined && typeof options.readQuota !== 'function') {
    throw new Error('meo.pipeline.runTargetFarm 的 readQuota 必须是函数 (async (target, ctx) => { remaining, total? })');
  }
  if (options.onProgress !== undefined && typeof options.onProgress !== 'function') {
    throw new Error('meo.pipeline.runTargetFarm 的 onProgress 必须是函数 (summary) => void');
  }
  if (options.clock !== undefined && typeof options.clock !== 'function') {
    throw new Error('meo.pipeline.runTargetFarm 的 clock 必须是函数 () => epochMs');
  }
  if (options.sleep !== undefined && typeof options.sleep !== 'function') {
    throw new Error('meo.pipeline.runTargetFarm 的 sleep 必须是函数 async (ms) => void');
  }

  const name = String(options.name || 'target_farm').trim() || 'target_farm';
  const resetHour = finiteOr(options.resetHour, 4);
  const resume = options.resume !== false;
  const dryRun = options.dryRun === true;
  const preferSameRegion = options.preferSameRegion !== false;
  const maxTargetFailures = Math.max(1, Math.min(100, Math.round(finiteOr(options.maxTargetFailures, 3))));
  // Deferrals (`retryAfterCooldown: true`) are "not ready yet", never failures — but a target that
  // keeps answering "not ready" forever must still be released, so it gets its own independent cap.
  const maxCooldownDeferrals = Math.max(1, Math.min(1000, Math.round(finiteOr(options.maxCooldownDeferrals, 6))));
  const maxWaitCooldownSec = Math.max(0, finiteOr(options.maxWaitCooldownSec, 600));
  const stayTravelRatio = Math.max(0.1, Math.min(2.0, finiteOr(options.stayTravelRatio, 0.55)));
  const maxTotalRunsRaw = finiteOr(options.maxTotalRuns, 500);
  const maxTotalRuns = maxTotalRunsRaw === Infinity ? Infinity : Math.max(1, Math.round(maxTotalRunsRaw));
  const readQuota = typeof options.readQuota === 'function' ? options.readQuota : null;
  const probeMode = String(options.probeMode || 'eager').trim().toLowerCase();
  if (!['eager', 'lazy', 'per_region'].includes(probeMode)) {
    throw new Error(`meo.pipeline.runTargetFarm 的 probeMode 无效（${probeMode}），仅支持 "eager" / "lazy" / "per_region"`);
  }
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const checkpointPath = String(
    options.checkpointPath || `pipeline/${safeCheckpointName(name, 'target_farm')}.json`,
  ).trim();
  const persistEnabled = options.persist !== false;

  const clock = typeof options.clock === 'function'
    ? options.clock
    : () => Date.now();
  const sleepFn = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => sdkSleep(sdk, ms / 1000);
  const log = (msg, level = 'info') => {
    if (typeof sdk?.log === 'function') sdk.log(`[TargetFarm:${name}] ${msg}`, level);
  };

  const startedAt = clock();
  const cycleKey = String(options.cycleKey || cycleKeyFor(startedAt, resetHour));

  // ── 1. Per-target ledger (restored from the checkpoint of the same daily cycle) ──
  const loaded = (persistEnabled || resume) ? loadCheckpointJson(sdk, checkpointPath) : null;
  const sameCycle = Boolean(loaded && String(loaded.cycleKey || '') === cycleKey);
  const checkpointValid = Boolean(loaded && typeof loaded.targets === 'object' && loaded.targets);
  const restore = (resume && sameCycle && checkpointValid) ? loaded.targets : {};
  const restoreCount = resume && sameCycle && checkpointValid ? Object.keys(restore).length : 0;
  if (loaded && !sameCycle) {
    log(`检测到新周期 ${cycleKey}（上一周期 ${loaded.cycleKey || '未知'}），已重置目标配额台账`, 'info');
  }

  const ledger = targets.map((t) => {
    const prev = restore[t.id] && typeof restore[t.id] === 'object' ? restore[t.id] : null;
    const consumedPrev = prev ? Math.max(0, Math.round(finiteOr(prev.consumed, 0))) : 0;
    const remainingPrev = prev && Number.isFinite(Number(prev.remaining))
      ? Math.max(0, Math.min(t.quota, Math.round(Number(prev.remaining))))
      : Math.max(0, t.quota - consumedPrev);
    const statusFromPrev = prev ? String(prev.status || '') : '';
    let status = 'pending';
    if (statusFromPrev === 'abandoned') status = 'abandoned';
    else if (statusFromPrev === 'skipped') status = 'skipped';
    else if (statusFromPrev === 'completed' || remainingPrev <= 0) status = remainingPrev <= 0 ? 'completed' : statusFromPrev;
    if (!t.enabled) status = 'disabled';
    return {
      target: t,
      got: 0,
      consumed: consumedPrev,
      remaining: remainingPrev,
      failures: prev ? Math.max(0, Math.round(finiteOr(prev.failures, 0))) : 0,
      deferrals: prev ? Math.max(0, Math.round(finiteOr(prev.deferrals, 0))) : 0,
      readyAt: prev ? finiteOr(prev.readyAt, startedAt) : startedAt,
      lastRunAt: prev ? finiteOr(prev.lastRunAt, 0) : 0,
      lastReason: prev ? String(prev.lastReason || '') : '',
      lastError: prev ? String(prev.lastError || '') : '',
      quotaProbed: false,
      status,
    };
  });

  let checkpointError = '';
  const persist = () => {
    if (!persistEnabled || dryRun) return;
    const state = {
      version: 1,
      name,
      cycleKey,
      updatedAt: new Date(clock()).toISOString(),
      targets: {},
    };
    for (const row of ledger) {
      state.targets[row.target.id] = {
        id: row.target.id,
        consumed: row.consumed,
        remaining: row.remaining,
        status: row.status,
        failures: row.failures,
        deferrals: row.deferrals,
        readyAt: row.readyAt,
        lastRunAt: row.lastRunAt,
        lastReason: row.lastReason,
        lastError: row.lastError,
      };
    }
    const res = saveCheckpointJson(sdk, checkpointPath, state);
    if (!res.ok) {
      checkpointError = res.error || 'unknown';
      log(`断点写入失败：${checkpointError}`, 'warn');
    }
  };

  const snapshotTargets = () => ledger.map((row) => ({
    id: row.target.id,
    name: row.target.name,
    region: row.target.region,
    status: row.status,
    quota: row.target.quota,
    consumed: row.consumed,
    remaining: row.remaining,
    failures: row.failures,
    deferrals: row.deferrals,
    runs: row.got,
    priority: row.target.priority,
    cooldownSec: row.target.cooldownSec,
    readyAt: row.readyAt,
    lastReason: row.lastReason,
    lastError: row.lastError,
    meta: row.target.meta,
  }));

  const countByStatus = (status) => ledger.filter((r) => r.status === status).length;

  // ── 2. dryRun: plan the whole farm without any side effect ──
  if (dryRun) {
    const regionBuckets = new Map();
    for (const t of targets) {
      if (!t.enabled) continue;
      const key = t.region || '';
      if (!regionBuckets.has(key)) regionBuckets.set(key, []);
      regionBuckets.get(key).push(t);
    }
    const origin = options.origin && typeof options.origin === 'object'
      ? { x: finiteOr(options.origin.x, null), y: finiteOr(options.origin.y, null) }
      : null;
    const regions = [];
    for (const [region, list] of regionBuckets) {
      const sequence = planRegionOrder(list, origin);
      regions.push({
        region,
        targetCount: list.length,
        totalQuota: list.reduce((s, t) => s + t.quota, 0),
        sequence,
      });
    }
    const plan = {
      strategy: preferSameRegion ? 'same_region_then_nearest' : 'nearest_only',
      ordering: 'priority desc → same region → distance → readyAt → declaration order',
      regions,
      maxTargetFailures,
      maxCooldownDeferrals,
      maxWaitCooldownSec,
      maxTotalRuns,
    };
    const report = {
      ok: true,
      dryRun: true,
      name,
      cycleKey,
      reason: REASON.DRY_RUN,
      totalTargets: targets.length,
      enabledTargets: targets.filter((t) => t.enabled).length,
      completedTargets: countByStatus('completed'),
      skippedTargets: countByStatus('skipped'),
      abandonedTargets: countByStatus('abandoned'),
      totalRuns: 0,
      totalConsumed: 0,
      totalDeferrals: 0,
      totalCooldownWaitSec: 0,
      estimatedExecutions: targets.filter((t) => t.enabled).reduce((s, t) => s + t.quota, 0),
      targets: snapshotTargets(),
      plan,
      checkpoint: {
        path: checkpointPath,
        exists: Boolean(loaded),
        valid: checkpointValid,
        sameCycle,
        restoredTargets: restoreCount,
      },
      elapsedMs: clock() - startedAt,
      checkpointPath: persistEnabled ? checkpointPath : '',
      checkpointError,
    };
    log(`🧪 干跑规划：${targets.length} 个目标 / ${regions.length} 个区域 / 预计执行 ${report.estimatedExecutions} 次`
      + `（断点 ${checkpointPath} ${loaded ? (sameCycle ? '同周期可续跑' : '跨周期将重置') : '不存在'}）`, 'info');
    return report;
  }

  // ── 3. Real state quota probe helper (supports eager / lazy / per_region) ──
  const ctxBase = { name, cycleKey, sdk, log };
  const probedRegions = new Set();

  const probeRowQuota = async (row, extra = {}) => {
    if (!readQuota || row.status !== 'pending' || row.quotaProbed) return;
    if (typeof sdk?.checkStop === 'function') sdk.checkStop();
    let probe = null;
    try {
      probe = await readQuota(row.target, {
        ...ctxBase,
        remaining: row.remaining,
        index: row.target.index,
        probeMode,
        ...extra,
      });
    } catch (e) {
      if (isStopError(e)) throw e;
      row.lastReason = 'quota_probe_error';
      row.lastError = String(e?.message || e);
      log(`⚠️ 目标「${row.target.name}」剩余次数探针失败：${row.lastError}（按本地配额继续）`, 'warn');
      return;
    }
    const remainingRaw = probe && (probe.remaining !== undefined ? probe.remaining : probe.count);
    const remaining = Number(remainingRaw);
    row.quotaProbed = true;
    if (!Number.isFinite(remaining)) {
      row.lastReason = 'quota_probe_invalid';
      log(`⚠️ 目标「${row.target.name}」剩余次数探针返回无效值（${String(remainingRaw)}），按本地配额继续`, 'warn');
      return;
    }
    const clamped = Math.max(0, Math.min(row.target.quota, Math.round(remaining)));
    if (clamped !== row.remaining) {
      log(`🔎 目标「${row.target.name}」实测剩余次数 ${clamped}/${row.target.quota}，已校准本地配额（原 ${row.remaining}）`, 'info');
    }
    row.remaining = clamped;
    if (clamped <= 0) {
      row.status = 'completed';
      row.lastReason = 'quota_exhausted';
      log(`⏭ 目标「${row.target.name}」实测剩余次数 0/${row.target.quota}，直接标记完成并跳过`, 'success');
    }
  };

  if (readQuota && probeMode === 'eager') {
    for (const row of ledger) {
      await probeRowQuota(row);
    }
    persist();
  }

  // ── 4. Main rotation loop ──
  let totalRuns = 0;
  let totalConsumed = 0;
  let totalDeferrals = 0;
  let totalCooldownWaitMs = 0;
  let lastExecutedTargetId = null;
  let currentRegion = options.startRegion !== undefined && options.startRegion !== null
    ? String(options.startRegion)
    : null;
  let cursor = options.origin && typeof options.origin === 'object'
    ? { x: finiteOr(options.origin.x, null), y: finiteOr(options.origin.y, null) }
    : null;
  let reason = REASON.COMPLETED;

  const unfinished = () => ledger.filter((r) => r.status === 'pending');
  const isReady = (row, now) => row.readyAt <= now;

  const shouldStayOnRow = (row, now) => {
    if (!row || row.status !== 'pending' || row.remaining <= 0) return false;
    const pol = row.target.cooldownPolicy || 'rotate';
    if (pol === 'rotate') return false;
    const waitSec = Math.max(0, (row.readyAt - now) / 1000);
    if (waitSec > maxWaitCooldownSec) return false;
    if (pol === 'stay') return true;
    // pol === 'auto': stay when travel cost exceeds stayTravelRatio of cooldown (switching loses time + risks nav failures)
    const travel = Number(row.target.estimatedTravelSec || 0);
    const refCooldown = Math.max(waitSec, Number(row.target.cooldownSec || 0));
    return travel > 0 && refCooldown > 0 && travel >= refCooldown * stayTravelRatio;
  };

  const pickNext = (now) => {
    const pool = unfinished();
    if (pool.length === 0) return null;
    const readyPool = pool.filter((r) => isReady(r, now));
    if (readyPool.length === 0) return null;
    const scored = readyPool.map((row) => {
      const sameRegion = preferSameRegion && currentRegion !== null
        ? (row.target.region === currentRegion ? 0 : 1)
        : 0;
      // PreferSameRegion runs BEFORE distance so a ready target in the current region always wins
      // over one on the other side of the map, however close the far one looks on paper.
      const d = cursor ? distOf(cursor, row.target) : 0;
      return { row, sameRegion, d };
    });
    scored.sort((a, b) => {
      if (b.row.target.priority !== a.row.target.priority) return b.row.target.priority - a.row.target.priority;
      if (a.sameRegion !== b.sameRegion) return a.sameRegion - b.sameRegion;
      if (a.d !== b.d) return a.d - b.d;
      if (a.row.readyAt !== b.row.readyAt) return a.row.readyAt - b.row.readyAt;
      return a.row.target.index - b.row.target.index;
    });
    return scored[0].row;
  };

  let guard = 0;
  const hardGuard = Math.max(1000, targets.length * 200);
  for (;;) {
    if (typeof sdk?.checkStop === 'function') sdk.checkStop();
    guard += 1;
    if (guard > hardGuard * 10) {
      // Absolute belt-and-braces stop: the loop can never run away silently.
      reason = REASON.MAX_TOTAL_RUNS;
      log('⛔ 调度循环触发硬护栏上限，安全终止', 'error');
      break;
    }
    if (totalRuns >= maxTotalRuns) {
      // Checked AFTER the "everything unfinished is done" test below, so a farm that finishes
      // exactly on its last allowed run is reported as completed, never as a hard-cap trip.
      const nowCap = clock();
      const leftCap = unfinished();
      if (leftCap.length === 0) {
        reason = countByStatus('abandoned') > 0 ? REASON.PARTIAL : REASON.COMPLETED;
        break;
      }
      const nextReadyAt = leftCap.some((r) => isReady(r, nowCap)) ? null : Math.min(...leftCap.map((r) => r.readyAt));
      reason = REASON.MAX_TOTAL_RUNS;
      log(`⛔ 已达全局执行次数硬上限 maxTotalRuns=${maxTotalRuns}，安全终止`
        + `（剩余 ${leftCap.length} 个未完目标${nextReadyAt === null ? '' : `，最早冷却完成还需 ${Math.round((nextReadyAt - nowCap) / 1000)}s`}）`, 'warn');
      break;
    }
    const now = clock();
    const pool = unfinished();
    if (pool.length === 0) {
      reason = countByStatus('abandoned') > 0 ? REASON.PARTIAL : REASON.COMPLETED;
      break;
    }

    // GAP-122: per-target mixed rotate/stay policy — when already on-site at a high-travel-cost target
    // (cooldownPolicy='stay' or 'auto' with travel >= cooldown * stayTravelRatio), camp respawn until
    // its quota finishes rather than burning 40~60s re-traveling!
    let row = null;
    if (lastExecutedTargetId) {
      const currentRow = pool.find((r) => r.target.id === lastExecutedTargetId);
      if (currentRow && shouldStayOnRow(currentRow, now)) {
        const waitMs = Math.max(0, currentRow.readyAt - now);
        if (waitMs <= 0) {
          row = currentRow;
        } else {
          const waitSec = Math.round(waitMs / 100) / 10;
          log(`🏕️ 目标「${currentRow.target.name}」采用原地蹲守（策略=${currentRow.target.cooldownPolicy}`
            + (currentRow.target.estimatedTravelSec > 0 ? `，换场约 ${currentRow.target.estimatedTravelSec}s` : '')
            + `），静候 ${waitSec}s 刷新后继续（剩余 ${currentRow.remaining} 次）`, 'info');
          let remainingMs = waitMs;
          const chunkCap = 1000;
          while (remainingMs > 0) {
            if (typeof sdk?.checkStop === 'function') sdk.checkStop();
            const chunk = Math.min(chunkCap, remainingMs);
            await sleepFn(chunk);
            remainingMs -= chunk;
            totalCooldownWaitMs += chunk;
          }
          continue;
        }
      }
    }

    if (!row) row = pickNext(now);
    if (!row) {
      // Every unfinished target is on cooldown → sleep exactly until the earliest one is ready.
      const minReadyAt = Math.min(...pool.map((r) => r.readyAt));
      const waitMs = Math.max(0, minReadyAt - now);
      const waitSec = Math.round(waitMs / 100) / 10;
      if (waitMs <= 0) {
        row = pool.slice().sort((a, b) => a.readyAt - b.readyAt)[0];
      } else if (waitMs / 1000 > maxWaitCooldownSec) {
        reason = REASON.COOLDOWN_EXCEEDED;
        log(`⛔ 全部 ${pool.length} 个未完目标均在冷却中，最早可刷还需 ${waitSec}s > 上限 ${maxWaitCooldownSec}s，安全终止`, 'warn');
        break;
      } else {
        log(`⏳ 全部 ${pool.length} 个未完目标均在冷却中，精确休眠 ${waitSec}s 等待最早就绪目标`, 'info');
        let remainingMs = waitMs;
        const chunkCap = 1000;
        while (remainingMs > 0) {
          if (typeof sdk?.checkStop === 'function') sdk.checkStop();
          const chunk = Math.min(chunkCap, remainingMs);
          await sleepFn(chunk);
          remainingMs -= chunk;
          totalCooldownWaitMs += chunk;
        }
        continue;
      }
    }

    // GAP-115: lazy / per_region quota probing right before entering a target or region
    if (readQuota && probeMode === 'lazy' && !row.quotaProbed) {
      await probeRowQuota(row, { batchIndex: 0, batchTotal: 1 });
      persist();
      if (row.status !== 'pending') continue;
    } else if (readQuota && probeMode === 'per_region' && !probedRegions.has(row.target.region)) {
      const regKey = row.target.region;
      probedRegions.add(regKey);
      const regRows = ledger.filter((r) => r.status === 'pending' && !r.quotaProbed && r.target.region === regKey);
      const regTargets = regRows.map((r) => r.target);
      for (let bi = 0; bi < regRows.length; bi += 1) {
        await probeRowQuota(regRows[bi], {
          regionBatch: true,
          regionTargets: regTargets,
          batchIndex: bi,
          batchTotal: regRows.length,
        });
      }
      persist();
      if (row.status !== 'pending') continue;
    }

    const t = row.target;
    const sameAsLastTarget = Boolean(lastExecutedTargetId && lastExecutedTargetId === t.id);
    const attemptNow = clock();
    totalRuns += 1;
    row.got += 1;
    row.lastRunAt = attemptNow;
    if (preferSameRegion) currentRegion = t.region;
    if (t.x !== null && t.y !== null) cursor = { x: t.x, y: t.y };

    const ctx = {
      ...ctxBase,
      attempt: row.failures + 1,
      runIndex: totalRuns,
      remaining: row.remaining,
      consumed: row.consumed,
      failures: row.failures,
      sameAsLastTarget,
      lastTargetId: lastExecutedTargetId,
      target: t,
    };

    let res = null;
    let threw = null;
    try {
      res = await options.executeTarget(t, ctx);
    } catch (e) {
      if (isStopError(e)) throw e;
      threw = e;
    }

    if (threw) {
      row.failures += 1;
      lastExecutedTargetId = null;
      row.lastReason = 'exception';
      row.lastError = String(threw?.message || threw);
      if (row.failures >= maxTargetFailures) {
        row.status = 'abandoned';
        log(`⛔ 目标「${t.name}」连续失败 ${row.failures} 次（${row.lastError}），熔断标记 abandoned 并继续刷其余目标`, 'error');
      } else {
        row.readyAt = attemptNow + Math.round(t.cooldownSec * 1000);
        log(`⚠️ 目标「${t.name}」第 ${row.failures}/${maxTargetFailures} 次执行抛错：${row.lastError}`, 'warn');
      }
    } else if (!res || typeof res !== 'object') {
      row.failures += 1;
      row.lastReason = 'invalid_result';
      row.lastError = 'executeTarget 未返回对象结果（应返回 { ok, consumed?, remaining?, cooldownSec?, retryAfterCooldown?, reason? }）';
      if (row.failures >= maxTargetFailures) {
        row.status = 'abandoned';
        log(`⛔ 目标「${t.name}」连续失败 ${row.failures} 次（无效返回值），熔断标记 abandoned`, 'error');
      } else {
        row.readyAt = attemptNow + Math.round(t.cooldownSec * 1000);
        log(`⚠️ 目标「${t.name}」${row.lastError}`, 'warn');
      }
    } else if (res.retryAfterCooldown === true) {
      // GAP-101 cooldown deferral: the target is alive but NOT READY yet (respawning / busy /
      // temporarily unavailable). That is neither a success nor a failure: re-queue it after its
      // own cooldown, keep `failures` untouched, and only give up after `maxCooldownDeferrals`
      // deferrals so a permanently busy target cannot delay the batch forever.
      const deferCooldown = Math.max(0, finiteOr(res.cooldownSec, t.cooldownSec));
      row.deferrals += 1;
      row.lastReason = String(res.reason || 'not_ready');
      row.lastError = '';
      // A deferral consumed no quota, so it must not eat into `maxTotalRuns` or the run tally.
      totalRuns = Math.max(0, totalRuns - 1);
      row.got = Math.max(0, row.got - 1);
      totalDeferrals += 1;
      if (row.deferrals > maxCooldownDeferrals) {
        row.status = 'abandoned';
        log(`⛔ 目标「${t.name}」冷却延后达上限 ${maxCooldownDeferrals} 次（最后原因 ${row.lastReason}），标记 abandoned 并继续刷其余目标`, 'error');
      } else {
        row.readyAt = attemptNow + Math.round(deferCooldown * 1000);
        log(`🕒 目标「${t.name}」暂未就绪（${row.lastReason}），延后 ${deferCooldown}s 重试`
          + `（延后 ${row.deferrals}/${maxCooldownDeferrals}，不计入失败熔断）`, 'info');
      }
    } else if (res.skipTarget === true) {
      // GAP-115: Permanent cycle-level skip/preserve (e.g. rare/protected spawn) without failure penalty or retry
      row.status = 'skipped';
      row.failures = 0;
      row.lastError = '';
      row.lastReason = String(res.reason || 'skipped_by_policy');
      lastExecutedTargetId = null;
      log(`🛡️ 目标「${t.name}」按策略跳过保留（${row.lastReason}），本周期不再重复访问并继续其余目标`, 'warn');
    } else if (res.ok !== true) {
      row.failures += 1;
      lastExecutedTargetId = null;
      row.lastReason = String(res.reason || 'target_failed');
      row.lastError = String(res.reason || 'executeTarget 返回 ok !== true');
      const cooldown = Math.max(0, finiteOr(res.cooldownSec, t.cooldownSec));
      if (row.failures >= maxTargetFailures) {
        row.status = 'abandoned';
        log(`⛔ 目标「${t.name}」连续失败 ${row.failures} 次（${row.lastReason}），熔断标记 abandoned 并继续刷其余目标`, 'error');
      } else {
        row.readyAt = attemptNow + Math.round(cooldown * 1000);
        log(`⚠️ 目标「${t.name}」执行失败 ${row.failures}/${maxTargetFailures}：${row.lastReason}`, 'warn');
      }
    } else {
      const consumed = Math.max(0, Math.round(finiteOr(res.consumed, 1)));
      const cooldown = Math.max(0, finiteOr(res.cooldownSec, t.cooldownSec));
      row.failures = 0;
      row.lastError = '';
      row.lastReason = String(res.reason || 'ok');
      row.consumed += consumed;
      totalConsumed += consumed;
      // Explicit `remaining` from the caller is REAL state (e.g. read off a 0/5 panel) and wins.
      if (res.remaining !== undefined && res.remaining !== null && Number.isFinite(Number(res.remaining))) {
        const realRemaining = Math.max(0, Math.min(t.quota, Math.round(Number(res.remaining))));
        if (realRemaining !== row.remaining - consumed) {
          log(`🔎 目标「${t.name}」实测剩余 ${realRemaining}/${t.quota}，已覆盖本地推算值 ${Math.max(0, row.remaining - consumed)}`, 'info');
        }
        row.remaining = realRemaining;
      } else {
        row.remaining = Math.max(0, row.remaining - consumed);
      }
      row.readyAt = attemptNow + Math.round(cooldown * 1000);
      lastExecutedTargetId = t.id;
      if (row.remaining <= 0) {
        row.status = 'completed';
        log(`✅ 目标「${t.name}」配额刷空（累计 ${row.consumed}/${t.quota} 次），剩余冷却 ${cooldown}s 交给调度器切下一个`, 'success');
      } else {
        log(`✅ 目标「${t.name}」完成一次（剩余 ${row.remaining}/${t.quota}，冷却 ${cooldown}s）`, 'success');
      }
    }

    persist();
    if (onProgress) {
      const nextPool = unfinished();
      const nowAfter = clock();
      const nextReadyInSec = nextPool.length === 0
        ? 0
        : Math.max(0, Math.round((Math.min(...nextPool.map((r) => r.readyAt)) - nowAfter) / 100) / 10);
      await onProgress({
        cycleKey,
        totalRuns,
        totalConsumed,
        totalDeferrals,
        totalTargets: targets.length,
        completedTargets: countByStatus('completed'),
        skippedTargets: countByStatus('skipped'),
        abandonedTargets: countByStatus('abandoned'),
        pendingTargets: nextPool.length,
        nextReadyInSec,
        target: {
          id: t.id,
          name: t.name,
          region: t.region,
          status: row.status,
          remaining: row.remaining,
          consumed: row.consumed,
          failures: row.failures,
          deferrals: row.deferrals,
          lastReason: row.lastReason,
        },
      });
    }
  }

  persist();

  const report = {
    ok: reason === REASON.COMPLETED || reason === REASON.PARTIAL,
    dryRun: false,
    name,
    cycleKey,
    reason,
    totalTargets: targets.length,
    completedTargets: countByStatus('completed'),
    skippedTargets: countByStatus('skipped'),
    abandonedTargets: countByStatus('abandoned'),
    pendingTargets: countByStatus('pending'),
    totalRuns,
    totalConsumed,
    totalDeferrals,
    totalCooldownWaitSec: Math.round(totalCooldownWaitMs / 100) / 10,
    targets: snapshotTargets(),
    checkpoint: {
      path: checkpointPath,
      exists: Boolean(loaded),
      valid: checkpointValid,
      sameCycle,
      restoredTargets: restoreCount,
    },
    elapsedMs: clock() - startedAt,
    checkpointPath: persistEnabled ? checkpointPath : '',
    checkpointError,
  };

  log(`${report.ok ? '🏁' : '⛔'} 多目标轮转刷取结束：reason=${reason}，完成 ${report.completedTargets}/${report.totalTargets}`
    + `（熔断 ${report.abandonedTargets}），执行 ${totalRuns} 次，消耗 ${totalConsumed}，`
    + `冷却延后 ${totalDeferrals} 次，冷却等待 ${report.totalCooldownWaitSec}s`, report.ok ? 'success' : 'warn');

  return report;
}

module.exports = {
  runTargetFarm,
  normalizeTargets,
  planRegionOrder,
  TARGET_FARM_REASONS: REASON,
};
