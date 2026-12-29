'use strict';

const { isStopError } = require('./primitives');
const { captureSource, sameCaptureSource, nextObservation, needsPixels } = require('./capture-source');
const { CAPTURE_MODES } = require('../shared/scan-contract');
const { compileRealtimePlan } = require('./realtime-plan');
const { createReceipts, checkVerification } = require('./realtime-receipts');
const { checkFields, checkCallbacks, checkInputSteps } = require('../shared/realtime-schema');

/**
 * Generic Real-Time Preemptive Action Scheduler & Priority Reactive Controller (GAP-43).
 *
 * Strict Layered Architecture:
 *   1. Perception: Single-frame native Scan() at 20-60Hz+ + non-blocking periodic async probes
 *   2. Signal Processing: Sustain/release debounce, rising-edge detection, EMA smoothing
 *   3. Policy Arbitration: Priority-sorted rules with independent cooldowns, group cooldowns, shared GCD
 *   4. Preemptive Non-Blocking Sequencer: Tick-stepped multi-step action sequences that NEVER sleep-block
 *      the perception loop; higher-priority interrupt rules immediately preempt lower-priority sequences
 *      and safely release all held keys & mouse buttons on the exact same tick.
 *   5. Telemetry & Throttled Tactical HUD / Screen Overlay
 *
 * Strictly generic — zero game-specific names, keys, or assumptions.
 */

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return Math.round(sorted[idx] * 100) / 100;
}

function summarizeMs(samples) {
  if (!samples.length) return { avg: 0, p50: 0, p95: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    avg: Math.round((sum / sorted.length) * 100) / 100,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

function normalizeStep(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || raw.kind || '').trim().toLowerCase();
  if (!type) return null;
  return { ...raw, type };
}

function createRealtimeController(sdk, config = {}, hooks = {}) {
  if (!sdk || typeof sdk.scan !== 'function') {
    throw new Error('createRealtimeController 需要有效的 meo SDK 实例');
  }
  checkFields(config, 'config', 'createRealtimeController');
  checkCallbacks(config, ['onTick', 'stopWhen'], 'createRealtimeController');
  if (config.rules !== undefined && !Array.isArray(config.rules)) throw new Error('rules 必须是数组');
  const onHeartbeat = typeof hooks?.onHeartbeat === 'function' ? hooks.onHeartbeat : null;
  const heartbeatIntervalMs = Math.max(500, Number(hooks?.heartbeatIntervalMs ?? 3000));

  const hz = Math.max(1, Math.min(120, Number(config.hz ?? 30)));
  const tickBudgetMs = 1000 / hz;
  const captureMode = String(config.captureMode || 'fast_screen').trim().toLowerCase();
  if (!CAPTURE_MODES.includes(captureMode)) throw new Error('未知 captureMode ' + captureMode);
  const ephemeral = config.ephemeral !== false;
  const maxDurationSec = Math.max(0, Number(config.maxDurationSec ?? 120));
  const maxTicks = Math.max(0, Math.floor(Number(config.maxTicks ?? 0)));
  const gcdMs = Math.max(0, Number(config.gcdMs ?? 0));
  const sensors = Array.isArray(config.sensors) ? config.sensors : [];
  // GAP-59 Fail-Loud Schema Validation: catch misspelled keys immediately instead of silent no-ops!
  const sensorIdSet = new Set();
  for (let i = 0; i < sensors.length; i += 1) {
    const s = sensors[i];
    if (!s || typeof s !== 'object' || !String(s.id || '').trim()) {
      throw new Error(`createRealtimeController: sensors[${i}] 缺少必填字段 id`);
    }
    const kind = String(s.kind || '').trim();
    if (!kind) {
      const hint = s.type ? `（检测到写了 type:"${s.type}"，请改为 kind:"${s.type}"）` : '';
      throw new Error(`createRealtimeController: sensors[${i}] ("${s.id}") 缺少必填字段 kind${hint}`);
    }
    if (sensorIdSet.has(String(s.id)) || String(s.id) === '__meo_fg_guard') throw new Error('传感器 id 重复或保留 ' + s.id);
    sensorIdSet.add(String(s.id));
  }
  const signalSpecs = (config.signals && typeof config.signals === 'object') ? config.signals : {};
  const fusionSpecs = (Array.isArray(config.fusions) ? config.fusions : [])
    .filter((f) => f && f.id && Array.isArray(f.sensors) && f.sensors.length > 0)
    .map((f, idx) => {
      const sids = f.sensors.map((s) => String(s));
      for (const sid of sids) {
        if (!sensorIdSet.has(sid)) {
          throw new Error(`createRealtimeController: fusions[${idx}] ("${f.id}") 引用了未定义的传感器 "${sid}"`);
        }
      }
      return {
        id: String(f.id),
        sensors: sids,
        mode: String(f.mode || 'coincide').trim().toLowerCase(),
        windowMs: Math.max(20, Math.min(10000, Number(f.windowMs ?? 250))),
        minCount: Math.max(1, Math.min(sids.length, Math.floor(Number(f.minCount ?? sids.length)))),
      };
    });
  const probes = Array.isArray(config.probes) ? config.probes : [];
  for (let i = 0; i < probes.length; i += 1) {
    const p = probes[i];
    if (!p || typeof p.run !== 'function') {
      const hint = typeof p?.fn === 'function' ? '（检测到写了 fn，请改为 run: async (state) => ...）' : '';
      throw new Error(`createRealtimeController: probes[${i}] ("${p?.id || i}") 缺少可执行函数 run${hint}`);
    }
  }
  const requireForeground = config.requireForeground !== undefined
    ? Boolean(config.requireForeground)
    : ['fast_screen', 'fast', 'dxgi'].includes(captureMode);
  const autoRefocus = config.autoRefocus !== false;
  const maxOccludedMs = Math.max(1000, Number(config.maxOccludedMs ?? 8000));
  const existingCursorSensor = sensors.find((s) => String(s.kind || '').toLowerCase() === 'cursor_state');
  const fgGuardSensorId = existingCursorSensor ? String(existingCursorSensor.id) : '__meo_fg_guard';
  const effectiveSensors = (requireForeground && !existingCursorSensor)
    ? [...sensors, { id: fgGuardSensorId, kind: 'cursor_state' }]
    : sensors;
  const hudCfg = (config.hud && typeof config.hud === 'object') ? config.hud : null;
  const onTick = typeof config.onTick === 'function' ? config.onTick : null;
  const stopWhen = typeof config.stopWhen === 'function' ? config.stopWhen : null;

  if (hudCfg) checkCallbacks(hudCfg, ['formatLines', 'overlayBoxes'], 'hud');
  const rawRules = Array.isArray(config.rules) ? config.rules : [];
  for (let i = 0; i < rawRules.length; i += 1) {
    const r = rawRules[i];
    const path = `rules[${i}]`;
    checkFields(r, 'rule', path);
    if (r.enabled === false) continue;
    checkCallbacks(r, ['onTrigger', 'verifyEffect', 'onReceipt'], path);
    checkVerification(r, path);
    if (typeof r.when !== 'function') {
      throw new Error(`createRealtimeController: rules[${i}] ("${r.id || r.name || i}") 的 when 必须是函数`);
    }
  }
  const rules = rawRules
    .filter((r) => r && r.enabled !== false)
    .map((r, idx) => ({
      id: String(r.id || r.name || `rule_${idx}`),
      name: String(r.name || r.id || `rule_${idx}`),
      track: String(r.track || 'action').trim() || 'action',
      priority: Number(r.priority ?? 0),
      cooldownMs: Math.max(0, Number(r.cooldownMs ?? 0)),
      group: String(r.group || ''),
      groupCooldownMs: Math.max(0, Number(r.groupCooldownMs ?? 0)),
      ignoreGcd: Boolean(r.ignoreGcd),
      interrupt: Boolean(r.interrupt),
      interruptible: r.interruptible !== false,
      interruptTracks: r.interruptTracks || 'self', // 'self' | 'all' | string[]
      when: typeof r.when === 'function' ? r.when : () => false,
      steps: r.steps,
      onTrigger: typeof r.onTrigger === 'function' ? r.onTrigger : null,
      confidence: ['verified', 'heuristic'].includes(String(r.confidence || '').trim().toLowerCase())
        ? String(r.confidence).trim().toLowerCase()
        : '',
      verifyEffect: typeof r.verifyEffect === 'function' ? r.verifyEffect : null,
      onReceipt: r.onReceipt,
      verifyAfterMs: r.verifyAfterMs ?? 280,
      verifyWindowMs: r.verifyWindowMs?.slice(),
      maxVerifyStaleMs: r.maxVerifyStaleMs ?? Math.max(250, tickBudgetMs * 4),
      verifyMode: String(r.verifyMode || 'any').trim().toLowerCase() === 'hold' ? 'hold' : 'any',
      order: idx,
    }))
    .sort((a, b) => (b.priority - a.priority) || (a.order - b.order));

  if (new Set(rules.map(rule => rule.id)).size !== rules.length) throw new Error('rules 中的规则 id 不能重复');
  const planSpec = config.plan === undefined ? null : compileRealtimePlan(config.plan, rules);
  for (const rule of rules) {
    rule.tracked = Boolean(rule.onReceipt || planSpec?.members.has(rule.id));
    if (rule.tracked) {
      if (typeof rule.steps !== 'function') checkInputSteps(rule.steps, rule.id);
    } else {
      // Preserve the original single-point and window bounds for legacy audits.
      rule.verifyAfterMs = Math.max(30, Math.min(4000, rule.verifyAfterMs));
      if (rule.verifyWindowMs) {
        const [start, end] = rule.verifyWindowMs;
        const min = Math.max(20, Math.min(4000, start));
        rule.verifyWindowMs = [min, Math.max(min + 40, Math.min(6000, Math.max(60, end)))];
      }
    }
  }
  let lastAttemptId = 0;

  // Signal conditioning state per sensor
  const sigState = new Map();
  function processSignals(scanResults, repeat) {
    const out = {};
    for (const sensor of sensors) {
      const sid = String(sensor.id || '');
      if (!sid) continue;
      const raw = (scanResults && scanResults[sid]) || {};
      const spec = signalSpecs[sid] || {};
      const sustainTicks = Math.max(1, Math.floor(Number(spec.sustainTicks ?? 1)));
      const releaseTicks = Math.max(1, Math.floor(Number(spec.releaseTicks ?? 1)));
      const emaAlpha = Number.isFinite(Number(spec.emaAlpha)) ? Math.max(0.01, Math.min(1, Number(spec.emaAlpha))) : 0;
      const valueKey = String(spec.valueKey || (raw.fillRatio !== undefined ? 'fillRatio' : (raw.ratio !== undefined ? 'ratio' : '')));

      let st = sigState.get(sid);
      if (!st) {
        st = { active: false, trueStreak: 0, falseStreak: 0, prevActive: false, ema: null };
        sigState.set(sid, st);
      }

      const rawMatched = Boolean(raw.matched ?? raw.found);
      if (repeat && needsPixels(sensor)) {
        out[sid] = {
          active: st.active, raw: rawMatched, rising: false, falling: false,
          streak: st.active ? st.trueStreak : st.falseStreak,
          value: st.ema ?? (valueKey && Number.isFinite(Number(raw[valueKey])) ? Number(raw[valueKey]) : null),
        };
        continue;
      }
      if (rawMatched) {
        st.trueStreak += 1;
        st.falseStreak = 0;
      } else {
        st.falseStreak += 1;
        st.trueStreak = 0;
      }

      st.prevActive = st.active;
      if (!st.active && st.trueStreak >= sustainTicks) st.active = true;
      else if (st.active && st.falseStreak >= releaseTicks) st.active = false;

      const rising = st.active && !st.prevActive;
      const falling = !st.active && st.prevActive;

      let value = valueKey && Number.isFinite(Number(raw[valueKey])) ? Number(raw[valueKey]) : null;
      if (value !== null && emaAlpha > 0) {
        st.ema = st.ema === null ? value : (st.ema + (value - st.ema) * emaAlpha);
        value = Math.round(st.ema * 10000) / 10000;
      }

      out[sid] = {
        active: st.active,
        raw: rawMatched,
        rising,
        falling,
        streak: st.active ? st.trueStreak : st.falseStreak,
        value,
      };
    }
    return out;
  }

  // Track held inputs for guaranteed safe release on preemption / stop / error
  const heldKeys = new Set();
  const heldButtons = new Set();

  async function keyDown(k) {
    const key = String(k || '').trim().toLowerCase();
    if (!key) return;
    heldKeys.add(key);
    await sdk.key(key, 'down', 0);
  }

  async function keyUp(k) {
    const key = String(k || '').trim().toLowerCase();
    if (!key) return;
    await sdk.key(key, 'up', 0);
    heldKeys.delete(key);
  }

  async function mouseDown(btn) {
    const b = String(btn || 'left').trim().toLowerCase();
    heldButtons.add(b);
    if (typeof sdk.mouseButton !== 'function') throw new Error('当前 SDK 缺少 mouseButton，无法派发鼠标输入');
    await sdk.mouseButton(b, 'down');
  }

  async function mouseUp(btn) {
    const b = String(btn || 'left').trim().toLowerCase();
    if (typeof sdk.mouseButton === 'function') {
      await sdk.mouseButton(b, 'up');
    }
    heldButtons.delete(b);
  }

  async function releaseInputs(keys, buttons) {
    const results = await Promise.allSettled([...Array.from(keys, keyUp), ...Array.from(buttons, mouseUp)]);
    const failure = results.find(result => isStopError(result.reason)) || results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  function releaseAllInputs() {
    return releaseInputs(heldKeys, heldButtons);
  }

  function releaseOwnedInputs(seq) {
    return releaseInputs(seq.ownedKeys, seq.ownedButtons);
  }

  // Cross-modal temporal sensor fusion state (GAP-55)
  const sensorLastActiveAt = new Map();
  const fusionPrevActive = new Map();
  function processFusions(signals, nowMs) {
    for (const [sid, sig] of Object.entries(signals || {})) {
      if (sig && sig.active) sensorLastActiveAt.set(sid, nowMs);
    }
    const out = {};
    for (const f of fusionSpecs) {
      const matchedSensors = [];
      const times = [];
      let allNow = true;
      let anyNow = false;
      for (const sid of f.sensors) {
        const lastAt = sensorLastActiveAt.get(sid) || 0;
        const within = lastAt > 0 && (nowMs - lastAt) <= f.windowMs;
        if (within) {
          matchedSensors.push(sid);
          times.push(lastAt);
        }
        if (signals?.[sid]?.active) anyNow = true;
        else allNow = false;
      }
      let active = false;
      if (f.mode === 'all') {
        active = allNow;
      } else if (f.mode === 'any') {
        active = matchedSensors.length >= 1;
      } else if (f.mode === 'sequence') {
        if (anyNow && matchedSensors.length === f.sensors.length && times.length === f.sensors.length) {
          let ordered = true;
          for (let i = 1; i < times.length; i += 1) {
            if (times[i] < times[i - 1]) { ordered = false; break; }
          }
          const span = times[times.length - 1] - times[0];
          active = ordered && span <= f.windowMs && (nowMs - times[times.length - 1]) <= f.windowMs;
        }
      } else {
        // 'coincide' (default): >= minCount sensors active within windowMs AND at least one active on current tick (no stale tail)
        active = anyNow && matchedSensors.length >= f.minCount;
      }
      const prev = Boolean(fusionPrevActive.get(f.id));
      fusionPrevActive.set(f.id, active);
      out[f.id] = {
        active,
        risingEdge: active && !prev,
        matchedSensors,
        matchedCount: matchedSensors.length,
        lastAt: times.length ? Math.max(...times) : 0,
      };
    }
    return out;
  }

  // Multi-track non-blocking step sequencer (GAP-55)
  // Keyed by track name (default 'action'; supports 'movement', 'camera', etc. running in parallel!)
  const activeSeqs = new Map(); // A trailing wait can still reserve a track after input completes.

  async function startSequence(rule, steps, nowMs, state, attempt, receipts) {
    if (rule.tracked && typeof rule.steps === 'function') checkInputSteps(steps, rule.id);
    const cleanSteps = (Array.isArray(steps) ? steps : []).map(normalizeStep).filter(Boolean);
    if (!cleanSteps.length) return;
    const track = rule.track || 'action';
    const seq = {
      track,
      rule,
      attempt,
      receipts,
      steps: cleanSteps,
      lastInputIdx: cleanSteps.findLastIndex(step => step.type !== 'wait'),
      index: 0,
      phase: 'enter', // 'enter' | 'waiting' | 'stepping_move'
      deadlineMs: nowMs,
      ownedKeys: new Set(),
      ownedButtons: new Set(),
      moveState: null,
    };
    activeSeqs.set(track, seq);
    await advanceSequence(track, nowMs, state);
  }

  async function advanceSequence(track, nowMs, state) {
    let guardSteps = 0;
    while (activeSeqs.has(track)) {
      const seq = activeSeqs.get(track);
      if (!seq) return;
      const finished = seq.index >= seq.steps.length;
      if (finished) {
        await releaseOwnedInputs(seq);
        activeSeqs.delete(track);
      }
      // Only the remaining inputs can be interrupted. A trailing wait owns no receipt.
      if (seq.attempt && seq.index > seq.lastInputIdx) {
        seq.receipts.complete(seq.attempt, nowMs);
        seq.attempt = null;
      }
      if (finished) return;
      if (++guardSteps > 16) return;
      const step = seq.steps[seq.index];

      if (seq.phase === 'stepping_move' && seq.moveState) {
        if (nowMs < seq.deadlineMs) return;
        const ms = seq.moveState;
        const isLast = ms.sent + 1 >= ms.totalSteps;
        const stepDx = isLast ? (ms.totalDx - ms.accDx) : Math.round(ms.totalDx / ms.totalSteps);
        const stepDy = isLast ? (ms.totalDy - ms.accDy) : Math.round(ms.totalDy / ms.totalSteps);
        ms.accDx += stepDx;
        ms.accDy += stepDy;
        ms.sent += 1;
        if (stepDx !== 0 || stepDy !== 0) {
          seq.receipts.dispatch(seq.attempt, state);
          await sdk.moveRelative(stepDx, stepDy, { duration: 0, steps: 1 });
        }
        if (ms.sent >= ms.totalSteps) {
          seq.moveState = null;
          seq.index += 1;
          seq.phase = 'enter';
          continue;
        }
        seq.deadlineMs = nowMs + ms.intervalMs;
        return;
      }

      if (seq.phase === 'waiting') {
        if (nowMs < seq.deadlineMs) return; // Still waiting — yield back to perception loop!
        // Hold finished: release key or mouse button if this step was holding one
        if (step.type === 'key' || step.type === 'hold_key') {
          const k = String(step.key || '').trim().toLowerCase();
          if (k) {
            seq.ownedKeys.delete(k);
            await keyUp(k);
          }
        } else if (step.type === 'mouse_button' || step.type === 'hold_mouse') {
          const b = String(step.button || 'left').trim().toLowerCase();
          seq.ownedButtons.delete(b);
          await mouseUp(b);
        }
        seq.index += 1;
        seq.phase = 'enter';
        continue;
      }

      // phase === 'enter'
      if (step.type === 'wait') {
        const ms = Math.max(0, Number(step.ms ?? (Number(step.sec || 0) * 1000)));
        if (ms <= 0) {
          seq.index += 1;
          continue;
        }
        seq.deadlineMs = nowMs + ms;
        seq.phase = 'waiting';
        return;
      }

      if (step.type === 'key' || step.type === 'hold_key') {
        const k = String(step.key || '').trim().toLowerCase();
        const holdMs = Math.max(15, Number(step.holdMs ?? (step.type === 'hold_key' ? 250 : 40)));
        if (k) {
          seq.ownedKeys.add(k);
          seq.receipts.dispatch(seq.attempt, state);
          await keyDown(k);
          seq.deadlineMs = nowMs + holdMs;
          seq.phase = 'waiting';
          return;
        }
        seq.index += 1;
        continue;
      }

      if (step.type === 'key_down') {
        const k = String(step.key || '').trim().toLowerCase();
        if (k) {
          if (step.persistent !== true) seq.ownedKeys.add(k);
          seq.receipts.dispatch(seq.attempt, state);
          await keyDown(k);
        }
        seq.index += 1;
        continue;
      }

      if (step.type === 'key_up') {
        const k = String(step.key || '').trim().toLowerCase();
        if (k) {
          seq.ownedKeys.delete(k);
          seq.receipts.dispatch(seq.attempt, state);
          await keyUp(k);
        }
        seq.index += 1;
        continue;
      }

      if (step.type === 'mouse_button' || step.type === 'hold_mouse') {
        const b = String(step.button || 'left').trim().toLowerCase();
        const holdMs = Math.max(15, Number(step.holdMs ?? (step.type === 'hold_mouse' ? 350 : 35)));
        seq.ownedButtons.add(b);
        seq.receipts.dispatch(seq.attempt, state);
        await mouseDown(b);
        seq.deadlineMs = nowMs + holdMs;
        seq.phase = 'waiting';
        return;
      }

      if (step.type === 'mouse_down') {
        const b = String(step.button || 'left').trim().toLowerCase();
        if (step.persistent !== true) seq.ownedButtons.add(b);
        seq.receipts.dispatch(seq.attempt, state);
        await mouseDown(b);
        seq.index += 1;
        continue;
      }

      if (step.type === 'mouse_up') {
        const b = String(step.button || 'left').trim().toLowerCase();
        seq.ownedButtons.delete(b);
        seq.receipts.dispatch(seq.attempt, state);
        await mouseUp(b);
        seq.index += 1;
        continue;
      }

      if (step.type === 'click') {
        seq.receipts.dispatch(seq.attempt, state);
        await sdk.click(Number(step.x || 0), Number(step.y || 0), {
          button: step.button || 'left',
          hold: Number(step.holdMs || 40) / 1000,
          jitterPx: step.jitterPx ?? 0,
        });
        seq.index += 1;
        continue;
      }

      if (step.type === 'move_relative') {
        const dx = Math.round(Number(step.dx || 0));
        const dy = Math.round(Number(step.dy || 0));
        const nSteps = Math.max(1, Math.min(20, Math.round(Number(step.steps || 1))));
        const durMs = Number(step.durationMs ?? (Number(step.duration || 0) * 1000));
        if (dx !== 0 || dy !== 0) {
          if (!step.sync && nSteps > 1 && durMs > 0) {
            // Non-blocking per-tick micro-stepping (never blocks perception loop!)
            const intervalMs = Math.max(4, Math.round(durMs / nSteps));
            seq.moveState = { totalDx: dx, totalDy: dy, accDx: 0, accDy: 0, sent: 0, totalSteps: nSteps, intervalMs };
            seq.phase = 'stepping_move';
            seq.deadlineMs = nowMs;
            continue;
          }
          seq.receipts.dispatch(seq.attempt, state);
          await sdk.moveRelative(dx, dy, { duration: Number(step.duration || 0), steps: nSteps });
        }
        seq.index += 1;
        continue;
      }

      if (step.type === 'combo') {
        if (step.combo) {
          seq.receipts.dispatch(seq.attempt, state);
          await sdk.combo(String(step.combo), Number(step.holdMs || 50) / 1000);
        }
        seq.index += 1;
        continue;
      }

      if (step.type === 'fn' && typeof step.run === 'function') {
        seq.receipts.dispatch(seq.attempt, state);
        await step.run(state);
        seq.index += 1;
        continue;
      }

      if (seq.attempt?.tracked) throw new Error(`规则「${seq.rule.id}」含无效步骤「${step.type}」`);
      seq.index += 1;
    }
  }

  async function run(initialContext = {}) {
    const startMs = Date.now();
    const ruleCooldowns = new Map();
    const groupCooldowns = new Map();
    const trackGcdAt = new Map();
    const ruleHits = {};
    const captureSamples = [];
    const tickSamples = [];
    let preemptions = 0;
    let lastHudAt = -Infinity;
    let ticks = 0;
    let prevTickMs = startMs;
    let stopReason = 'completed';

    // Periodic async probe scheduler (non-blocking)
    const probeResults = {};
    const probeMeta = probes.map((p, i) => ({
      id: String(p.id || `probe_${i}`),
      intervalMs: Math.max(100, Number(p.intervalMs ?? 1000)),
      run: p.run,
      lastStartedAt: 0,
      inFlight: false,
    }));

    const sharedContext = { ...(initialContext || {}) };
    const plan = planSpec?.create();
    const ruleEffStats = Object.create(null);
    const receipts = createReceipts(ruleEffStats, plan, () => ++lastAttemptId);
    let lastState = { nowMs: startMs, context: sharedContext };
    let previousSource;
    const usesPixels = sensors.some(needsPixels);
    for (const rule of rules) {
      ruleEffStats[rule.id] = {
        hits: 0,
        verifiedSamples: 0,
        effectiveHits: 0,
        confidence: rule.confidence || '',
      };
    }
    let lastHeartbeatAt = 0;

    function buildEfficacyReport() {
      const ruleEfficacy = {};
      let totalVerifiedSamples = 0;
      let totalEffectiveHits = 0;
      const lowEfficacyRules = [];
      const heuristicRules = [];
      const verifiedRules = [];
      for (const rule of rules) {
        const st = ruleEffStats[rule.id] || { hits: 0, verifiedSamples: 0, effectiveHits: 0, confidence: rule.confidence || '' };
        const rate = st.verifiedSamples > 0 ? Math.round((st.effectiveHits / st.verifiedSamples) * 1000) / 1000 : null;
        ruleEfficacy[rule.id] = {
          hits: st.hits,
          verifiedSamples: st.verifiedSamples,
          effectiveHits: st.effectiveHits,
          efficacyRate: rate,
          confidence: st.confidence || 'unspecified',
        };
        if (st.confidence === 'heuristic') heuristicRules.push(rule.id);
        else if (st.confidence === 'verified') verifiedRules.push(rule.id);
        if (st.verifiedSamples > 0) {
          totalVerifiedSamples += st.verifiedSamples;
          totalEffectiveHits += st.effectiveHits;
          if (st.verifiedSamples >= 2 && rate < 0.35) {
            lowEfficacyRules.push({ id: rule.id, hits: st.hits, verifiedSamples: st.verifiedSamples, effectiveHits: st.effectiveHits, efficacyRate: rate });
          }
        }
      }
      const overallEfficacyRate = totalVerifiedSamples > 0
        ? Math.round((totalEffectiveHits / totalVerifiedSamples) * 1000) / 1000
        : null;
      const notes = [];
      if (overallEfficacyRate !== null) notes.push(`已校验规则综合有效率 ${Math.round(overallEfficacyRate * 100)}% (${totalEffectiveHits}/${totalVerifiedSamples})`);
      if (lowEfficacyRules.length) notes.push(`疑似空转/低效规则: ${lowEfficacyRules.map((x) => `${x.id}(${Math.round(x.efficacyRate * 100)}%)`).join(', ')}`);
      if (heuristicRules.length) notes.push(`仍属启发式假设规则(${heuristicRules.length}): ${heuristicRules.join(', ')}`);
      return {
        ruleEfficacy,
        maturity: {
          overallEfficacyRate,
          totalVerifiedSamples,
          totalEffectiveHits,
          lowEfficacyRules,
          heuristicRules,
          verifiedRules,
          summary: notes.join(' | ') || '未配置规则效验或启发式标记',
        },
      };
    }

    let occludedSince = null;
    let occludedTicks = 0;
    let lastOccludedWarnAt = 0;
    let lastRefocusAt = 0;
    let refocusAttempts = 0;

    try {
      for (;;) {
        sdk.checkStop();
        const tickStartMs = Date.now();
        if (onHeartbeat && (tickStartMs - lastHeartbeatAt >= heartbeatIntervalMs)) {
          lastHeartbeatAt = tickStartMs;
          try { onHeartbeat({ ticks, elapsedSec: (tickStartMs - startMs) / 1000 }); } catch (err) {
            if (isStopError(err)) throw err;
          }
        }
        const elapsedSec = (tickStartMs - startMs) / 1000;
        const dtSec = Math.max(0.001, (tickStartMs - prevTickMs) / 1000);
        prevTickMs = tickStartMs;

        if (maxDurationSec > 0 && elapsedSec >= maxDurationSec) {
          stopReason = 'timeout';
          break;
        }
        if (maxTicks > 0 && ticks >= maxTicks) {
          stopReason = 'max_ticks';
          break;
        }

        // 1. Single-frame native perception scan
        let scanOut = { results: {}, capture_ms: 0, total_ms: 0, width: 0, height: 0 };
        if (effectiveSensors.length > 0) {
          scanOut = await sdk.scan(effectiveSensors, {
            mode: captureMode,
            ephemeral,
            fresh: true,
          });
        }
        if (Number.isFinite(Number(scanOut?.capture_ms))) {
          captureSamples.push(Number(scanOut.capture_ms));
          if (captureSamples.length > 500) captureSamples.shift();
        }

        // 1b. GAP-59 fast_screen Foreground / Occlusion Guard: NEVER act on another window's pixels!
        const scanResults = scanOut?.results || {};
        if (requireForeground && !sdk.dryRun) {
          const fgInfo = scanResults[fgGuardSensorId];
          const cdpPage = fgInfo?.source === 'cdp';
          if (cdpPage && !(fgInfo.targetVerified === true && fgInfo.targetId && fgInfo.frameId && fgInfo.loaderId)) {
            throw new Error('CDP 目标页面或主帧身份缺失，停止实时控制');
          }
          if (!cdpPage && typeof fgInfo?.isForeground !== 'boolean') {
            throw new Error('前景遮挡守卫缺少来源窗口的 isForeground 信号，停止实时控制');
          }
          if (!cdpPage && !fgInfo.isForeground) {
            occludedTicks += 1;
            occludedSince ??= tickStartMs;
            lastState = { ...lastState, nowMs: tickStartMs, scan: {}, signals: {}, fusions: {}, occluded: true };
            plan?.attach(lastState);
            plan?.occluded();
            await releaseAllInputs();
            for (const [track, seq] of activeSeqs) {
              activeSeqs.delete(track);
              await receipts.interrupt(seq.attempt, lastState, 'window_occluded');
            }
            if (plan?.aborted) { stopReason = 'plan_aborted'; break; }
            if (tickStartMs - lastOccludedWarnAt >= 2000) {
              lastOccludedWarnAt = tickStartMs;
              sdk.log?.('⚠️ fast_screen 前景遮挡守卫触发：目标窗口已失去前台焦点或被其他窗口覆盖，已暂停输出防误操作', 'warn');
            }
            if (autoRefocus && refocusAttempts < 3 && (tickStartMs - lastRefocusAt >= 1500)) {
              lastRefocusAt = tickStartMs;
              refocusAttempts += 1;
              try { await sdk.focusWindow?.(); } catch (err) {
                if (isStopError(err)) throw err;
              }
            }
            if ((tickStartMs - occludedSince) >= maxOccludedMs) {
              stopReason = 'window_occluded';
              sdk.log?.(`🛑 目标窗口连续失焦/被遮挡超过 ${Math.round(maxOccludedMs / 1000)}s，自动中止实时控制器防误操作`, 'error');
              break;
            }
            const ocSleepMs = Math.max(20, tickBudgetMs - (Date.now() - tickStartMs));
            await sdk.sleep(ocSleepMs / 1000);
            continue;
          } else {
            occludedSince = null;
            refocusAttempts = 0;
          }
        }

        // 2. Signal conditioning + Cross-Modal Temporal Fusion (GAP-55)
        const source = captureSource(scanOut);
        const sameStream = previousSource && sameCaptureSource(previousSource, source);
        if (previousSource && !sameStream) {
          sigState.clear();
          sensorLastActiveAt.clear();
          fusionPrevActive.clear();
        }
        const repeat = usesPixels && (source.source_frame?.reused || (sameStream && !nextObservation(previousSource, source)));
        previousSource = source;
        const signals = processSignals(scanResults, repeat);
        const fusions = repeat
          ? Object.fromEntries(fusionSpecs.map(({ id }) => [id, {
              active: false, matchedSensors: [], matchedCount: 0, lastAt: 0,
              ...(sameStream ? lastState.fusions?.[id] : null), risingEdge: false,
            }]))
          : processFusions(signals, tickStartMs);

        ticks += 1;
        const primarySeq = activeSeqs.get('action') || [...activeSeqs.values()][0] || null;
        const activeTracks = {};
        for (const [tr, sq] of activeSeqs.entries()) activeTracks[tr] = sq.rule.id;
        const state = {
          tick: ticks,
          nowMs: tickStartMs,
          dtSec,
          elapsedSec,
          width: Number(scanOut?.width || 0),
          height: Number(scanOut?.height || 0),
          scan: scanResults,
          captureSource: source,
          signals,
          fusions,
          probes: probeResults,
          context: sharedContext,
          activeRule: primarySeq ? primarySeq.rule.id : null,
          activePriority: primarySeq ? primarySeq.rule.priority : -Infinity,
          activeTracks,
          preemptions,
          ruleHits,
        };

        // 3. Derive context from this scan before evaluating the plan or sampling effects.
        lastState = state;
        plan?.attach(state);
        if (onTick) await onTick(state);
        if (!repeat) {
          plan?.tick(state);
          await receipts.sample(state);
        }
        if (plan?.aborted) { stopReason = 'plan_aborted'; break; }
        if (stopWhen) {
          const stopVal = await stopWhen(state);
          if (stopVal) {
            stopReason = typeof stopVal === 'string' ? stopVal : 'stop_condition';
            break;
          }
        }

        // 4. Fire non-blocking periodic slow probes
        for (const pm of probeMeta) {
          if (typeof pm.run !== 'function' || pm.inFlight) continue;
          if (pm.lastStartedAt > 0 && (tickStartMs - pm.lastStartedAt) < pm.intervalMs) continue;
          pm.inFlight = true;
          pm.lastStartedAt = tickStartMs;
          Promise.resolve()
            .then(() => pm.run(state))
            .then((val) => { probeResults[pm.id] = val; })
            .catch((err) => { probeResults[pm.id] = { error: err?.message || String(err) }; })
            .finally(() => { pm.inFlight = false; });
        }

        // 5. Advance ALL currently active parallel track sequences first
        for (const tr of [...activeSeqs.keys()]) {
          await advanceSequence(tr, tickStartMs, state);
        }

        // Continue servicing timed releases above; repeated pixel evidence cannot start another action.
        if (repeat) {
          await sdk.sleep(Math.max(1, tickBudgetMs - (Date.now() - tickStartMs)) / 1000);
          continue;
        }
        plan?.select(state);
        if (plan?.aborted) { stopReason = 'plan_aborted'; break; }

        // 6. Multi-track priority rule arbitration (parallel tracks + intra/cross-track preemption!)
        const launchedTracks = new Set();
        for (const rule of rules) {
          const track = rule.track || 'action';
          if (launchedTracks.has(track) || (plan && !plan.allows(rule.id))) continue;

          // Determine which currently active sequences this rule would need to preempt
          const trackSeq = activeSeqs.get(track) || null;
          const targetsToPreempt = [];
          if (rule.interrupt) {
            if (rule.interruptTracks === 'all') {
              for (const [tr, sq] of activeSeqs.entries()) {
                if (sq) targetsToPreempt.push([tr, sq]);
              }
            } else if (Array.isArray(rule.interruptTracks)) {
              const wanted = new Set([track, ...rule.interruptTracks]);
              for (const tr of wanted) {
                const sq = activeSeqs.get(tr);
                if (sq) targetsToPreempt.push([tr, sq]);
              }
            } else if (trackSeq) {
              targetsToPreempt.push([track, trackSeq]);
            }
            // Every track can veto interruption. Numeric priorities are local to a track.
            let blocked = false;
            for (const [tr, sq] of targetsToPreempt) {
              if (!sq.rule.interruptible) { blocked = true; break; }
              if (tr === track && rule.priority <= sq.rule.priority) { blocked = true; break; }
            }
            if (blocked) continue;
          } else if (trackSeq) {
            continue; // Track is busy and rule is non-interrupting
          }

          // Check independent cooldown
          if (rule.cooldownMs > 0) {
            const last = ruleCooldowns.get(rule.id);
            if (last !== undefined && (tickStartMs - last) < rule.cooldownMs) continue;
          }
          // Check group cooldown
          if (rule.group && rule.groupCooldownMs > 0) {
            const gLast = groupCooldowns.get(rule.group);
            if (gLast !== undefined && (tickStartMs - gLast) < rule.groupCooldownMs) continue;
          }
          // Check per-track shared GCD
          const prevTrackGcd = trackGcdAt.get(track);
          if (gcdMs > 0 && !rule.ignoreGcd && prevTrackGcd !== undefined && (tickStartMs - prevTrackGcd) < gcdMs) {
            continue;
          }

          let matched = false;
          try {
            matched = Boolean(rule.when(state));
          } catch (err) {
            if (isStopError(err)) throw err;
            if (plan?.owns(rule.id) || rule.onReceipt) throw err;
            matched = false;
          }
          if (!matched) continue;

          // Rule matched! Preempt lower-priority active sequence(s) if needed
          if (targetsToPreempt.length > 0) {
            for (const [tr, sq] of targetsToPreempt) {
              await releaseOwnedInputs(sq);
              activeSeqs.delete(tr);
              launchedTracks.add(tr);
              preemptions += 1;
              await receipts.interrupt(sq.attempt, state, 'preempted');
            }
          }

          ruleCooldowns.set(rule.id, tickStartMs);
          if (rule.group) groupCooldowns.set(rule.group, tickStartMs);
          if (!rule.ignoreGcd) trackGcdAt.set(track, tickStartMs);
          ruleHits[rule.id] = (ruleHits[rule.id] || 0) + 1;
          if (ruleEffStats[rule.id]) ruleEffStats[rule.id].hits += 1;
          const attempt = receipts.request(rule, state);
          if (rule.onTrigger) await rule.onTrigger(state);
          const resolvedSteps = typeof rule.steps === 'function' ? rule.steps(state) : rule.steps;
          await startSequence(rule, resolvedSteps, tickStartMs, state, attempt, receipts);
          launchedTracks.add(track);
          if (plan?.aborted || (rule.interrupt && rule.interruptTracks === 'all')) break;
        }
        if (plan?.aborted) { stopReason = 'plan_aborted'; break; }

        const tickElapsedMs = Date.now() - tickStartMs;
        tickSamples.push(tickElapsedMs);
        if (tickSamples.length > 500) tickSamples.shift();

        // 7. Throttled tactical HUD & screen box overlay (zero impact on fast ticks)
        if (hudCfg && hudCfg.enabled !== false) {
          const hudInterval = Math.max(120, Number(hudCfg.intervalMs ?? 250));
          if (tickStartMs - lastHudAt >= hudInterval) {
            lastHudAt = tickStartMs;
            const liveElapsed = Math.max(0.05, (Date.now() - startMs) / 1000);
            const livePrimary = activeSeqs.get('action') || [...activeSeqs.values()][0] || null;
            const liveTelemetry = {
              actualHz: Math.round((ticks / liveElapsed) * 10) / 10,
              captureMs: summarizeMs(captureSamples.slice(-40)),
              tickMs: summarizeMs(tickSamples.slice(-40)),
              preemptions,
              ruleHits,
              activeRule: livePrimary ? livePrimary.rule.id : 'idle',
              activeTracks: Object.fromEntries([...activeSeqs.entries()].map(([tr, sq]) => [tr, sq.rule.id])),
            };
            if (typeof hudCfg.formatLines === 'function' && typeof sdk.hud === 'function') {
              const lines = hudCfg.formatLines(state, liveTelemetry) || [];
              void sdk.hud({
                title: String(hudCfg.title || '实时控制器'),
                lines,
                badge: `${liveTelemetry.actualHz}Hz`,
                accent: hudCfg.accent || '#38bdf8',
                anchor: hudCfg.anchor || 'top-center',
                ttlMs: Math.max(1200, hudInterval * 3),
              }).catch(() => {});
            }
            if (typeof hudCfg.overlayBoxes === 'function' && sdk.debug && typeof sdk.debug.drawBoxes === 'function') {
              const boxes = hudCfg.overlayBoxes(state) || [];
              if (boxes.length > 0) {
                void sdk.debug.drawBoxes(boxes, { ttlMs: Math.max(400, hudInterval + 250) }).catch(() => {});
              }
            }
          }
        }

        // 8. Maintain target loop frequency without oversleeping
        const remMs = tickBudgetMs - (Date.now() - tickStartMs);
        if (remMs >= 2) {
          await sdk.sleep(remMs / 1000);
        } else {
          // Yield micro-tick so stop signals / probe promises flush promptly
          await new Promise((r) => setImmediate(r));
        }
      }
    } finally {
      activeSeqs.clear();
      const cleanup = [releaseAllInputs()];
      if (hudCfg && hudCfg.enabled !== false && hudCfg.hideOnExit !== false) {
        cleanup.push(Promise.resolve().then(() => sdk.hudHide?.()));
        cleanup.push(Promise.resolve().then(() => sdk.debug?.clearOverlay?.()));
      }
      const results = await Promise.allSettled(cleanup);
      const finalState = { ...lastState, nowMs: prevTickMs };
      plan?.attach(finalState);
      const cancelled = receipts.cancelAll(finalState,
        stopReason === 'completed' ? 'controller_stopped' : stopReason);
      const settled = results.concat(await Promise.allSettled(cancelled));
      const stop = settled.find(item => isStopError(item.reason));
      if (stop) throw stop.reason;
      for (const result of settled) {
        if (result.status === 'rejected') sdk.log?.(`实时控制器退出清理失败：${result.reason}`, 'warn');
      }
    }

    const totalElapsedSec = Math.max(0.001, (Date.now() - startMs) / 1000);
    const { ruleEfficacy, maturity } = buildEfficacyReport();
    return {
      ok: !plan?.aborted,
      reason: stopReason,
      ...(plan && { plan: plan.snapshot() }),
      ticks,
      elapsedSec: Math.round(totalElapsedSec * 100) / 100,
      actualHz: Math.round((ticks / totalElapsedSec) * 10) / 10,
      captureMs: summarizeMs(captureSamples),
      tickMs: summarizeMs(tickSamples),
      ruleHits,
      ruleEfficacy,
      maturity,
      preemptions,
      occludedTicks,
      probes: probeResults,
      context: sharedContext,
    };
  }

  return {
    run,
    releaseAllInputs,
  };
}

module.exports = {
  createRealtimeController,
};
