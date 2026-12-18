'use strict';

const { isStopError } = require('./primitives');
const {
  cycleKeyFor,
  safeCheckpointName,
  loadCheckpointJson,
  saveCheckpointJson,
} = require('./checkpoint');

/**
 * GAP-98: Universal Resumable Multi-Stage Pipeline & Quota Loop (`meo.pipeline.run` /
 * `meo.pipeline.runUntilQuota`).
 *
 * Strictly domain-agnostic orchestration layer (zero game/application specifics):
 *
 *  `run(opts)` — order-preserving stage pipeline with:
 *    - daily cycle rollover (`resetHour`, e.g. 4 => a "day" runs 04:00 → next 03:59, cycle key `YYYY-MM-DD`),
 *    - resumable checkpoint persisted through `sdk.readDataFile` / `sdk.writeDataFile`
 *      (skips stages already `completed` inside the same cycle when `resume !== false`),
 *    - per-stage `enabled`, `retries`, `timeoutSec`, `onError: 'continue'|'abort'`, `verifyDone()`,
 *    - unified summary report `{ ok, cycleKey, completed, skipped, failed, stages, durationMs }`.
 *
 *  `runUntilQuota(opts)` — generic quota / resource drain loop (stamina to zero, daily activity to
 *  target, N batches, queue empty ...) that re-reads REAL state every iteration, stops on
 *  `isDone(state)`, trips a circuit breaker after `stuckLimit` consecutive no-progress states
 *  (`reason: 'stuck'`) and honours `sdk.checkStop()`.
 */

function finiteOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function stableSignature(value) {
  const seen = new WeakSet();
  const walk = (v, depth) => {
    if (v === null || v === undefined) return null;
    const t = typeof v;
    if (t === 'number') return Number.isFinite(v) ? v : String(v);
    if (t === 'string' || t === 'boolean') return v;
    if (t === 'function') return '[fn]';
    if (Array.isArray(v)) {
      if (depth > 4) return `[array:${v.length}]`;
      return v.slice(0, 64).map((item) => walk(item, depth + 1));
    }
    if (t === 'object') {
      if (seen.has(v)) return '[circular]';
      seen.add(v);
      if (depth > 4) return '[object]';
      const out = {};
      for (const k of Object.keys(v).sort().slice(0, 64)) out[k] = walk(v[k], depth + 1);
      return out;
    }
    return String(v);
  };
  try {
    return JSON.stringify(walk(value, 0));
  } catch {
    return String(value);
  }
}

function withTimeout(promise, timeoutSec, label = 'stage') {
  const sec = finiteOr(timeoutSec, 0);
  if (!(sec > 0)) return promise;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（>${sec}s）`)), sec * 1000);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Normalize + Fail-Loud validate the stage table.
 */
function normalizeStages(stagesIn) {
  if (!Array.isArray(stagesIn) || stagesIn.length === 0) {
    throw new Error('meo.pipeline.run 需要非空的 stages 数组（每项 { id?, name?, run, enabled?, retries?, timeoutSec?, onError?, verifyDone? }）');
  }
  const seen = new Set();
  const normalized = stagesIn.map((raw, i) => {
    if (!raw || typeof raw !== 'object') {
      throw new Error(`meo.pipeline.run 的 stages[${i}] 必须是对象（含 run 函数）`);
    }
    const id = String(raw.id ?? raw.key ?? `stage_${i + 1}`).trim() || `stage_${i + 1}`;
    if (seen.has(id)) {
      throw new Error(`meo.pipeline.run 的 stages 中 id「${id}」重复，断点续跑会混淆阶段状态`);
    }
    seen.add(id);
    if (typeof raw.run !== 'function') {
      throw new Error(`meo.pipeline.run 的 stages[${i}]（id=${id}）缺少 run 回调函数`);
    }
    if (raw.verifyDone !== undefined && typeof raw.verifyDone !== 'function') {
      throw new Error(`meo.pipeline.run 的 stage「${id}」verifyDone 必须是函数 (async () => boolean)`);
    }
    const onError = raw.onError === undefined ? null : String(raw.onError).toLowerCase();
    if (onError && !['continue', 'abort'].includes(onError)) {
      throw new Error(`meo.pipeline.run 的 stage「${id}」onError 非法（收到 "${raw.onError}"），只能是 "continue" 或 "abort"`);
    }
    let dependsOn = [];
    if (raw.dependsOn !== undefined && raw.dependsOn !== null) {
      const list = Array.isArray(raw.dependsOn) ? raw.dependsOn : [raw.dependsOn];
      dependsOn = [...new Set(list.map((d) => String(d || '').trim()).filter(Boolean))];
    }
    return {
      id,
      name: String(raw.name || id),
      enabled: raw.enabled !== false,
      retries: Math.max(0, Math.min(5, Math.round(finiteOr(raw.retries, 0)))),
      timeoutSec: Math.max(0, finiteOr(raw.timeoutSec, 0)),
      onError,
      dependsOn,
      run: raw.run,
      verifyDone: raw.verifyDone || null,
      data: raw.data ?? null,
    };
  });
  for (const st of normalized) {
    for (const dep of st.dependsOn) {
      if (dep === st.id) {
        throw new Error(`meo.pipeline.run 的 stage「${st.id}」的 dependsOn 不能依赖自身`);
      }
      if (!seen.has(dep)) {
        throw new Error(`meo.pipeline.run 的 stage「${st.id}」的 dependsOn 引用了未声明阶段「${dep}」`);
      }
    }
  }
  return normalized;
}

async function runPipeline(sdk, opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {};
  const stages = normalizeStages(options.stages);
  const name = String(options.name || 'pipeline').trim() || 'pipeline';
  const resetHour = finiteOr(options.resetHour, 4);
  const resume = options.resume !== false;
  const stopOnError = options.stopOnError !== false;
  const throwOnFailure = Boolean(options.throwOnFailure);
  const now = finiteOr(options.now, Date.now());
  const cycleKey = String(options.cycleKey || cycleKeyFor(now, resetHour));
  const checkpointPath = String(
    options.checkpointPath || `pipeline/${safeCheckpointName(name, 'pipeline')}.json`,
  ).trim();
  const persistEnabled = options.persist !== false;
  const onStageStart = typeof options.onStageStart === 'function' ? options.onStageStart : null;
  const onStageEnd = typeof options.onStageEnd === 'function' ? options.onStageEnd : null;
  const log = (msg, level = 'info') => {
    if (typeof sdk?.log === 'function') sdk.log(`[Pipeline:${name}] ${msg}`, level);
  };

  const startedAt = Date.now();
  const loaded = (persistEnabled || resume) ? loadCheckpointJson(sdk, checkpointPath) : null;
  const sameCycle = Boolean(loaded && String(loaded.cycleKey || '') === cycleKey);
  const state = {
    version: 1,
    name,
    cycleKey,
    updatedAt: new Date(now).toISOString(),
    stages: sameCycle && loaded && typeof loaded.stages === 'object' && loaded.stages
      ? { ...loaded.stages }
      : {},
    meta: sameCycle && loaded && loaded.meta && typeof loaded.meta === 'object' ? { ...loaded.meta } : {},
  };
  if (loaded && !sameCycle) {
    log(`检测到新周期 ${cycleKey}（上一周期 ${loaded.cycleKey || '未知'}），已重置阶段断点`, 'info');
  }

  let checkpointError = '';
  const persist = () => {
    if (!persistEnabled) return;
    state.updatedAt = new Date().toISOString();
    const res = saveCheckpointJson(sdk, checkpointPath, state);
    if (!res.ok) {
      checkpointError = res.error || 'unknown';
      log(`断点写入失败：${checkpointError}`, 'warn');
    }
  };
  persist();

  const records = [];
  const completed = [];
  const skipped = [];
  const failed = [];
  const failedOrDepBlocked = new Set();
  const results = {};
  let aborted = false;
  let stageIndex = 0;

  for (; stageIndex < stages.length; stageIndex += 1) {
    const stage = stages[stageIndex];
    if (typeof sdk?.checkStop === 'function') sdk.checkStop();
    const prev = state.stages[stage.id] || null;
    const rec = {
      id: stage.id,
      name: stage.name,
      status: 'pending',
      reason: '',
      attempts: 0,
      elapsedMs: 0,
      error: '',
      result: results[stage.id] ?? null,
    };
    records.push(rec);

    if (!stage.enabled) {
      rec.status = 'skipped';
      rec.reason = 'disabled';
      skipped.push(stage.id);
      state.stages[stage.id] = { ...(prev || {}), status: 'skipped', reason: 'disabled' };
      persist();
      if (onStageEnd) await onStageEnd(rec, { cycleKey, state });
      continue;
    }
    const brokenDep = stage.dependsOn.find((dep) => failedOrDepBlocked.has(dep));
    if (brokenDep) {
      rec.status = 'skipped';
      rec.reason = `dependency_failed:${brokenDep}`;
      skipped.push(stage.id);
      failedOrDepBlocked.add(stage.id);
      log(`stage「${stage.id}」前置依赖「${brokenDep}」未成功，跳过执行且不写入完成断点`, 'warn');
      if (onStageEnd) await onStageEnd(rec, { cycleKey, state });
      continue;
    }
    if (resume && prev && prev.status === 'completed') {
      rec.status = 'skipped';
      rec.reason = 'already_completed';
      rec.result = prev.result ?? null;
      if (prev.result !== undefined) results[stage.id] = prev.result;
      skipped.push(stage.id);
      if (onStageEnd) await onStageEnd(rec, { cycleKey, state });
      continue;
    }
    if (resume && stage.verifyDone) {
      let done = false;
      try {
        done = Boolean(await stage.verifyDone({ id: stage.id, name: stage.name, cycleKey, sdk, log }));
      } catch (e) {
        if (isStopError(e)) throw e;
        log(`stage「${stage.id}」verifyDone 抛出异常，按未完成处理：${e?.message || e}`, 'warn');
      }
      if (done) {
        rec.status = 'skipped';
        rec.reason = 'verify_done';
        skipped.push(stage.id);
        state.stages[stage.id] = {
          ...(prev || {}),
          status: 'completed',
          reason: 'verify_done',
          finishedAt: new Date().toISOString(),
        };
        persist();
        if (onStageEnd) await onStageEnd(rec, { cycleKey, state });
        continue;
      }
    }

    if (onStageStart) await onStageStart({ ...rec }, { cycleKey, state });
    const stageStartedAt = Date.now();
    let stageOk = false;
    let stageError = '';
    for (let attempt = 1; attempt <= stage.retries + 1; attempt += 1) {
      rec.attempts = attempt;
      const ctx = {
        id: stage.id,
        name: stage.name,
        cycleKey,
        attempt,
        results,
        sdk,
        log,
        data: stage.data,
      };
      try {
        const out = await withTimeout(
          Promise.resolve().then(() => stage.run(ctx)),
          stage.timeoutSec,
          `stage「${stage.id}」`,
        );
        rec.result = out === undefined ? null : out;
        results[stage.id] = rec.result;
        stageOk = true;
        stageError = '';
        break;
      } catch (e) {
        if (isStopError(e)) throw e;
        stageError = String(e?.message || e);
        if (attempt <= stage.retries) log(`stage「${stage.id}」第 ${attempt} 次失败：${stageError}，重试中…`, 'warn');
      }
    }
    rec.elapsedMs = Date.now() - stageStartedAt;

    if (stageOk) {
      rec.status = 'completed';
      completed.push(stage.id);
      state.stages[stage.id] = {
        status: 'completed',
        attempts: rec.attempts,
        elapsedMs: rec.elapsedMs,
        startedAt: new Date(stageStartedAt).toISOString(),
        finishedAt: new Date().toISOString(),
        result: rec.result,
      };
      log(`✅ stage「${stage.id}」完成（${rec.elapsedMs}ms，尝试 ${rec.attempts} 次）`, 'success');
    } else {
      rec.status = 'failed';
      rec.error = stageError;
      failed.push(stage.id);
      failedOrDepBlocked.add(stage.id);
      state.stages[stage.id] = {
        status: 'failed',
        attempts: rec.attempts,
        elapsedMs: rec.elapsedMs,
        error: stageError,
        startedAt: new Date(stageStartedAt).toISOString(),
        finishedAt: new Date().toISOString(),
      };
      log(`❌ stage「${stage.id}」失败：${stageError}`, 'error');
    }
    persist();
    if (onStageEnd) await onStageEnd(rec, { cycleKey, state });

    if (!stageOk) {
      const policy = stage.onError || (stopOnError ? 'abort' : 'continue');
      if (policy === 'abort') {
        aborted = true;
        rec.reason = 'aborted_after_failure';
        log(`stage「${stage.id}」失败后按策略 abort，中止后续阶段`, 'error');
        break;
      }
    }
  }

  // Remaining stages after an abort are reported explicitly as pending（绝不静默消失）
  if (aborted) {
    for (let i = stageIndex + 1; i < stages.length; i += 1) {
      const st = stages[i];
      records.push({
        id: st.id,
        name: st.name,
        status: 'pending',
        reason: 'aborted_after_previous_failure',
        attempts: 0,
        elapsedMs: 0,
        error: '',
        result: null,
      });
    }
  }

  const report = {
    ok: failed.length === 0 && !aborted,
    name,
    cycleKey,
    completed,
    skipped,
    failed,
    aborted,
    stages: records,
    results,
    durationMs: Date.now() - startedAt,
    checkpointPath: persistEnabled ? checkpointPath : '',
    checkpointError,
  };
  if (throwOnFailure && !report.ok) {
    const failedSummary = records
      .filter((r) => r.status === 'failed')
      .map((r) => `${r.id}(${r.error || 'failed'})`)
      .join('; ');
    throw new Error(`Pipeline「${name}」存在失败阶段：${failedSummary || 'aborted'}`);
  }
  return report;
}

/**
 * Generic quota / resource drain loop.
 *
 * Each iteration: re-read REAL state → stop if `isDone(state)` → trip the circuit breaker when the
 * progress signature repeats `stuckLimit` times → run `step(state)`.
 */
async function runUntilQuota(sdk, opts = {}) {
  const options = (opts && typeof opts === 'object') ? opts : {};
  if (typeof options.readState !== 'function') {
    throw new Error('meo.pipeline.runUntilQuota 需要 readState() 回调：每次迭代前读取真实状态');
  }
  if (typeof options.isDone !== 'function') {
    throw new Error('meo.pipeline.runUntilQuota 需要 isDone(state) 回调：判定配额/目标是否已完成');
  }
  if (typeof options.step !== 'function') {
    throw new Error('meo.pipeline.runUntilQuota 需要 step(state, ctx) 回调：执行一次消耗/推进');
  }
  if (options.progressKey !== undefined && typeof options.progressKey !== 'function') {
    throw new Error('meo.pipeline.runUntilQuota 的 progressKey 必须是函数 (state) => string');
  }

  const name = String(options.name || 'quota').trim() || 'quota';
  const maxIterations = Math.max(1, Math.min(10000, Math.round(finiteOr(options.maxIterations, 20))));
  const stuckLimit = Math.max(1, Math.min(100, Math.round(finiteOr(options.stuckLimit, 3))));
  const onTick = typeof options.onTick === 'function' ? options.onTick : null;
  const progressKeyFn = options.progressKey || ((s) => stableSignature(s));
  const log = (msg, level = 'info') => {
    if (typeof sdk?.log === 'function') sdk.log(`[Quota:${name}] ${msg}`, level);
  };
  const startedAt = Date.now();

  let lastSig = null;
  let stuckStreak = 0;
  let progressCount = 0;
  let state = null;
  let iterations = 0;

  const finish = (reason, ok, extra = {}) => ({
    ok,
    name,
    reason,
    iterations,
    progressCount,
    stuckStreak,
    state,
    elapsedMs: Date.now() - startedAt,
    ...extra,
  });

  for (let i = 1; i <= maxIterations; i += 1) {
    if (typeof sdk?.checkStop === 'function') sdk.checkStop();
    iterations = i;
    state = await options.readState({ iteration: i, stuckStreak, progressCount });
    if (await options.isDone(state)) {
      log(`✅ 第 ${i} 轮检测到目标已完成，提前结束`, 'success');
      return finish('done', true);
    }
    const sig = String(progressKeyFn(state));
    if (lastSig !== null && sig === lastSig) {
      stuckStreak += 1;
      if (stuckStreak >= stuckLimit) {
        log(`⛔ 连续 ${stuckStreak} 轮状态无进展（stuckLimit=${stuckLimit}），熔断退出`, 'error');
        return finish('stuck', false);
      }
    } else {
      if (lastSig !== null) progressCount += 1;
      lastSig = sig;
      stuckStreak = 0;
    }
    if (onTick) await onTick({ iteration: i, state, stuckStreak, progressCount });
    await options.step(state, { iteration: i, stuckStreak, progressCount });
  }

  // Final verification after the last step so `maxIterations` is not off-by-one.
  if (typeof sdk?.checkStop === 'function') sdk.checkStop();
  state = await options.readState({ iteration: iterations, stuckStreak, progressCount, final: true });
  if (await options.isDone(state)) return finish('done', true);
  log(`已达最大迭代次数 ${maxIterations} 仍未达标`, 'warn');
  return finish('max_iterations', false);
}

module.exports = {
  runPipeline,
  runUntilQuota,
  cycleKeyFor,
  stableSignature,
  normalizeStages,
};
