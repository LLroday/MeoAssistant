'use strict';

/**
 * GAP-61: Universal Multi-Slot Off-Field Cooldown & Readiness Tracker.
 *
 * General-purpose state memory for any multi-unit / party-switching real-time
 * application or action game (zero app/game-specific assumptions):
 *  - Tracks active slot, dwell time, and health per slot.
 *  - Auto-learns per-slot ability cooldowns empirically from ready->cd->ready transitions.
 *  - Accepts exact cooldown readings from optional async OCR/value probes (reportCooldownMs).
 *  - Prevents premature swaps while the active slot still has unspent ready abilities.
 *  - Recommends swapping back to an off-field slot the moment its cooldown finishes.
 */

function createSlotTracker(opts = {}) {
  const rawSlots = Array.isArray(opts.slots) && opts.slots.length > 0 ? opts.slots : [1, 2, 3];
  const slotIds = rawSlots.map((s) => Number(s)).filter((n) => Number.isFinite(n));
  if (!slotIds.length) throw new Error('createSlotTracker: slots 必须为非空数字数组');

  const rawAbilities = Array.isArray(opts.abilities) && opts.abilities.length > 0
    ? opts.abilities
    : [
      { id: 'skill', defaultCooldownMs: 12000, weight: 2.0, mustSpendBeforeSwap: true, assumeReadyOffField: true },
      { id: 'aux', defaultCooldownMs: 16000, weight: 1.5, mustSpendBeforeSwap: true, assumeReadyOffField: true },
      { id: 'ult', defaultCooldownMs: 25000, weight: 3.0, mustSpendBeforeSwap: true, assumeReadyOffField: false },
    ];

  const abilities = rawAbilities.map((ab) => {
    if (typeof ab === 'string') {
      return { id: ab, defaultCooldownMs: 12000, weight: 1.5, mustSpendBeforeSwap: true, assumeReadyOffField: true };
    }
    return {
      id: String(ab.id || '').trim(),
      defaultCooldownMs: Math.max(500, Number(ab.defaultCooldownMs ?? 12000)),
      weight: Math.max(0.1, Number(ab.weight ?? 1.5)),
      mustSpendBeforeSwap: ab.mustSpendBeforeSwap !== false,
      assumeReadyOffField: ab.assumeReadyOffField !== false,
    };
  }).filter((ab) => ab.id);

  const defaultMinFieldMs = Math.max(0, Number(opts.minFieldMs ?? 2400));
  const defaultMaxFieldMs = Math.max(defaultMinFieldMs + 500, Number(opts.maxFieldMs ?? 14000));
  const defaultSwapCdMs = Math.max(0, Number(opts.swapCooldownMs ?? 1600));
  const slotDebounceTicks = Math.max(1, Math.min(12, Math.floor(Number(opts.slotDebounceTicks ?? 3))));
  const initialActive = slotIds.includes(Number(opts.initialSlot)) ? Number(opts.initialSlot) : slotIds[0];

  const slotMap = new Map();
  for (const sid of slotIds) {
    const abMap = new Map();
    for (const ab of abilities) {
      abMap.set(ab.id, {
        id: ab.id,
        weight: ab.weight,
        mustSpendBeforeSwap: ab.mustSpendBeforeSwap,
        assumeReadyOffField: ab.assumeReadyOffField,
        learnedCooldownMs: ab.defaultCooldownMs,
        learnedSamples: 0,
        lastVisibleReady: null,
        cdStartedAt: 0,
        cdReadyAt: ab.assumeReadyOffField ? 0 : Infinity,
        lastCastAt: 0,
        lastOcrAt: 0,
      });
    }
    slotMap.set(sid, {
      slot: sid,
      hp: 1.0,
      enteredFieldAt: 0,
      leftFieldAt: 0,
      totalFieldMs: 0,
      swapsIn: 0,
      abilities: abMap,
    });
  }

  let activeSlot = initialActive;
  let lastSyncAt = 0;
  let lastSwapAt = 0;
  let totalSwaps = 0;
  let offFieldReadySwaps = 0;
  let blockedPrematureSwaps = 0;
  let candidateSlot = null;
  let candidateStreak = 0;
  let debouncedGlitches = 0;

  function ensureSlot(sid) {
    const st = slotMap.get(Number(sid));
    if (!st) throw new Error(`createSlotTracker: 未知槽位 ${sid}`);
    return st;
  }

  function sync(nowMs, input = {}) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const prevSync = lastSyncAt || now;
    const dtMs = Math.max(0, Math.min(5000, now - prevSync));
    lastSyncAt = now;

    // 1. Update active slot & dwell times (with configurable multi-tick VFX glitch debounce)
    const nextSlot = input.activeSlot !== undefined ? Number(input.activeSlot) : activeSlot;
    const forceSlotSwitch = Boolean(input.forceSlotSwitch);
    if (slotMap.has(nextSlot)) {
      const curSt = slotMap.get(activeSlot);
      if (curSt) {
        if (!curSt.enteredFieldAt) curSt.enteredFieldAt = now;
        curSt.totalFieldMs += dtMs;
      }
      if (nextSlot !== activeSlot) {
        if (forceSlotSwitch || slotDebounceTicks <= 1) {
          candidateSlot = null;
          candidateStreak = 0;
          if (curSt) curSt.leftFieldAt = now;
          activeSlot = nextSlot;
          const incoming = slotMap.get(activeSlot);
          incoming.enteredFieldAt = now;
          incoming.swapsIn += 1;
          lastSwapAt = now;
          totalSwaps += 1;
        } else {
          if (candidateSlot === nextSlot) {
            candidateStreak += 1;
          } else {
            if (candidateSlot !== null) debouncedGlitches += 1;
            candidateSlot = nextSlot;
            candidateStreak = 1;
          }
          if (candidateStreak >= slotDebounceTicks) {
            candidateSlot = null;
            candidateStreak = 0;
            if (curSt) curSt.leftFieldAt = now;
            activeSlot = nextSlot;
            const incoming = slotMap.get(activeSlot);
            incoming.enteredFieldAt = now;
            incoming.swapsIn += 1;
            lastSwapAt = now;
            totalSwaps += 1;
          }
        }
      } else if (candidateSlot !== null) {
        // Reverted back to activeSlot before reaching debounce threshold -> filtered VFX glitch!
        debouncedGlitches += 1;
        candidateSlot = null;
        candidateStreak = 0;
      }
    }

    // 2. Update HP map if provided
    if (input.hpBySlot && typeof input.hpBySlot === 'object') {
      for (const [k, v] of Object.entries(input.hpBySlot)) {
        const st = slotMap.get(Number(k));
        if (st && Number.isFinite(Number(v))) {
          st.hp = Math.max(0, Math.min(1, Number(v)));
        }
      }
    }

    // 3. Synchronize visible ready states for the active slot + empirical cooldown learning
    const cur = slotMap.get(activeSlot);
    const vis = input.visibleReady && typeof input.visibleReady === 'object' ? input.visibleReady : null;
    if (cur && vis) {
      const dwellMs = now - (cur.enteredFieldAt || now);
      for (const ab of abilities) {
        if (vis[ab.id] === undefined) continue;
        const readyNow = Boolean(vis[ab.id]);
        const ast = cur.abilities.get(ab.id);
        const prevReady = ast.lastVisibleReady;

        if (readyNow) {
          // If it just transitioned false -> true while staying on-field, learn empirical cooldown!
          if (prevReady === false && ast.cdStartedAt > 0 && dwellMs >= 300) {
            const observedMs = now - ast.cdStartedAt;
            if (observedMs >= 1500 && observedMs <= 90000) {
              ast.learnedCooldownMs = ast.learnedSamples === 0
                ? observedMs
                : Math.round(ast.learnedCooldownMs * 0.65 + observedMs * 0.35);
              ast.learnedSamples += 1;
            }
          }
          ast.cdStartedAt = 0;
          ast.cdReadyAt = now;
        } else {
          // Transitioned true -> false while on-field: ability just entered cooldown!
          if (prevReady === true && dwellMs >= 180) {
            ast.cdStartedAt = now;
            ast.lastCastAt = now;
            ast.cdReadyAt = now + ast.learnedCooldownMs;
          } else if (ast.cdReadyAt <= now) {
            // Visually on CD right now, push ready estimate forward slightly until OCR/ready confirms
            ast.cdReadyAt = now + Math.min(2500, Math.round(ast.learnedCooldownMs * 0.25));
          }
        }
        ast.lastVisibleReady = readyNow;
      }
    }

    return getSlotState(activeSlot, now);
  }

  function reportCast(slot, abilityId, nowMs, explicitCooldownMs) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const st = ensureSlot(slot);
    const ast = st.abilities.get(String(abilityId));
    if (!ast) return false;
    ast.lastCastAt = now;
    ast.cdStartedAt = now;
    const cd = Number.isFinite(Number(explicitCooldownMs)) && Number(explicitCooldownMs) > 0
      ? Number(explicitCooldownMs)
      : ast.learnedCooldownMs;
    ast.cdReadyAt = now + cd;
    return true;
  }

  function reportCooldownMs(slot, abilityId, remainingMs, nowMs) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const rem = Math.max(0, Number(remainingMs || 0));
    const st = ensureSlot(slot);
    const ast = st.abilities.get(String(abilityId));
    if (!ast) return false;
    ast.lastOcrAt = now;
    if (rem <= 0) {
      ast.cdReadyAt = now;
      return true;
    }
    ast.cdReadyAt = now + rem;
    // If observed shortly after cast (within 3s), refine learned full cooldown!
    if (ast.lastCastAt > 0 && (now - ast.lastCastAt) <= 3500) {
      const fullEst = (now - ast.lastCastAt) + rem;
      if (fullEst >= 2000 && fullEst <= 90000) {
        ast.learnedCooldownMs = ast.learnedSamples === 0
          ? Math.round(fullEst)
          : Math.round(ast.learnedCooldownMs * 0.5 + fullEst * 0.5);
        ast.learnedSamples += 1;
      }
    } else if (rem > ast.learnedCooldownMs) {
      ast.learnedCooldownMs = Math.round(rem);
    }
    return true;
  }

  function getSlotState(slot, nowMs) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const st = ensureSlot(slot);
    const isActive = st.slot === activeSlot;
    const readyAbilities = [];
    const pendingCooldowns = {};
    let readyScore = 0;
    let hasUnspentReady = false;

    for (const ab of abilities) {
      const ast = st.abilities.get(ab.id);
      let isReady = false;
      let remMs = 0;
      if (isActive && ast.lastVisibleReady !== null) {
        isReady = ast.lastVisibleReady === true;
        remMs = isReady ? 0 : Math.max(0, ast.cdReadyAt - now);
      } else {
        isReady = Number.isFinite(ast.cdReadyAt) && ast.cdReadyAt <= now;
        remMs = isReady ? 0 : (Number.isFinite(ast.cdReadyAt) ? Math.max(0, ast.cdReadyAt - now) : null);
      }
      if (isReady) {
        readyAbilities.push(ab.id);
        readyScore += ab.weight;
        if (ab.mustSpendBeforeSwap) hasUnspentReady = true;
      } else {
        pendingCooldowns[ab.id] = remMs !== null ? Math.round(remMs) : null;
      }
    }

    return {
      slot: st.slot,
      isActive,
      hp: Math.round(st.hp * 1000) / 1000,
      onFieldMs: isActive && st.enteredFieldAt ? Math.max(0, now - st.enteredFieldAt) : 0,
      offFieldMs: !isActive && st.leftFieldAt ? Math.max(0, now - st.leftFieldAt) : 0,
      totalFieldMs: Math.round(st.totalFieldMs),
      readyAbilities,
      pendingCooldowns,
      readyScore: Math.round(readyScore * 100) / 100,
      hasUnspentReady,
    };
  }

  function getAllSlots(nowMs) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    return slotIds.map((sid) => getSlotState(sid, now));
  }

  function hasUnspentAbilities(nowMs, abilityIds) {
    const cur = getSlotState(activeSlot, nowMs);
    if (Array.isArray(abilityIds) && abilityIds.length > 0) {
      return cur.readyAbilities.some((id) => abilityIds.includes(id));
    }
    return cur.hasUnspentReady;
  }

  function recommendSwap(nowMs, recOpts = {}) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const minFieldMs = Math.max(0, Number(recOpts.minFieldMs ?? defaultMinFieldMs));
    const maxFieldMs = Math.max(minFieldMs + 500, Number(recOpts.maxFieldMs ?? defaultMaxFieldMs));
    const swapCooldownMs = Math.max(0, Number(recOpts.swapCooldownMs ?? defaultSwapCdMs));
    const lowHpRatio = Number(recOpts.lowHpRatio ?? 0.32);
    const minAliveHp = Number(recOpts.minAliveHp ?? 0.14);
    const respectUnspent = recOpts.respectUnspent !== false;
    const ignoreUnspentSet = new Set(Array.isArray(recOpts.ignoreUnspentAbilities) ? recOpts.ignoreUnspentAbilities.map(String) : []);
    const preferredIdleSlot = Number.isFinite(Number(recOpts.preferredIdleSlot)) ? Number(recOpts.preferredIdleSlot) : null;
    const slotPriority = Array.isArray(recOpts.slotPriority) ? recOpts.slotPriority.map(Number).filter(Number.isFinite) : [];
    const excludeSet = new Set(Array.isArray(recOpts.excludeSlots) ? recOpts.excludeSlots.map(Number) : []);

    const all = getAllSlots(now);
    const active = all.find((x) => x.isActive) || all[0];
    const candidates = all.filter((x) => !x.isActive && !excludeSet.has(x.slot) && x.hp > minAliveHp);

    if (!candidates.length) {
      return { shouldSwap: false, targetSlot: null, reason: 'no_healthy_candidate', activeHasUnspent: active.hasUnspentReady };
    }

    // 1. Emergency low-HP rescue bypasses ability-dump guard
    if (active.hp > 0.02 && active.hp < lowHpRatio) {
      candidates.sort((a, b) => (b.hp - a.hp) || (b.readyScore - a.readyScore));
      return {
        shouldSwap: true,
        targetSlot: candidates[0].slot,
        reason: 'low_hp_rescue',
        score: candidates[0].readyScore,
        readyAbilities: candidates[0].readyAbilities,
        activeHasUnspent: active.hasUnspentReady,
      };
    }

    // 2. Respect global swap cooldown
    if (lastSwapAt > 0 && (now - lastSwapAt) < swapCooldownMs) {
      return { shouldSwap: false, targetSlot: null, reason: 'swap_cooldown', activeHasUnspent: active.hasUnspentReady };
    }

    // 3. Ability-dump guard (default on for universal zero-waste floor; dynamically overridable via respectUnspent / ignoreUnspentAbilities)
    const blockingAbilities = respectUnspent
      ? active.readyAbilities.filter((abId) => {
        if (ignoreUnspentSet.has(abId)) return false;
        const def = abilities.find((a) => a.id === abId);
        return Boolean(def && def.mustSpendBeforeSwap);
      })
      : [];
    if (blockingAbilities.length > 0 && active.onFieldMs < maxFieldMs) {
      blockedPrematureSwaps += 1;
      return {
        shouldSwap: false,
        targetSlot: null,
        reason: 'dump_active_abilities_first',
        activeReadyAbilities: blockingAbilities,
        activeHasUnspent: true,
      };
    }

    // 4. Respect minimum field dwell time so animations/combos land cleanly
    if (active.onFieldMs < minFieldMs) {
      return { shouldSwap: false, targetSlot: null, reason: 'min_field_time', activeHasUnspent: blockingAbilities.length > 0 };
    }

    // 5. Rank off-field candidates by ready-ability score + optional slotPriority + off-field freshness tie-breaker
    const prioLen = slotPriority.length;
    const ranked = candidates.map((c) => {
      const pIdx = prioLen > 0 ? slotPriority.indexOf(c.slot) : -1;
      const prioBonus = pIdx >= 0 ? ((prioLen - pIdx) / Math.max(1, prioLen)) * 0.45 : 0;
      return {
        ...c,
        rankScore: c.readyScore + prioBonus + Math.min(0.4, (c.offFieldMs || 0) / 45000),
      };
    }).sort((a, b) => b.rankScore - a.rankScore);

    const best = ranked[0];
    if (best.readyScore > 0) {
      offFieldReadySwaps += 1;
      return {
        shouldSwap: true,
        targetSlot: best.slot,
        reason: 'off_field_cooldown_ready',
        score: best.readyScore,
        readyAbilities: best.readyAbilities,
        activeHasUnspent: blockingAbilities.length > 0,
      };
    }

    // 6. All off-field candidates are on cooldown: optionally return to caller's preferredIdleSlot (e.g. main DPS)
    if (preferredIdleSlot !== null && preferredIdleSlot !== active.slot) {
      const idleCand = candidates.find((c) => c.slot === preferredIdleSlot);
      if (idleCand) {
        return {
          shouldSwap: true,
          targetSlot: idleCand.slot,
          reason: 'preferred_idle_slot',
          score: idleCand.readyScore,
          readyAbilities: idleCand.readyAbilities,
          activeHasUnspent: blockingAbilities.length > 0,
        };
      }
    }

    // 7. Fallback maxFieldMs rotation when no preferredIdleSlot is specified
    if (active.onFieldMs >= maxFieldMs) {
      return {
        shouldSwap: true,
        targetSlot: best.slot,
        reason: 'max_field_rotation',
        score: best.readyScore,
        readyAbilities: best.readyAbilities,
        activeHasUnspent: blockingAbilities.length > 0,
      };
    }

    // Compute soonest off-field cooldown completion
    let nextReadyInMs = Infinity;
    for (const c of candidates) {
      for (const rem of Object.values(c.pendingCooldowns)) {
        if (typeof rem === 'number' && rem < nextReadyInMs) nextReadyInMs = rem;
      }
    }

    return {
      shouldSwap: false,
      targetSlot: null,
      reason: 'all_off_field_on_cooldown',
      nextReadyInMs: Number.isFinite(nextReadyInMs) ? nextReadyInMs : null,
      activeHasUnspent: blockingAbilities.length > 0,
    };
  }

  function snapshot(nowMs) {
    const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const learnedCooldownsMs = {};
    for (const [sid, st] of slotMap.entries()) {
      learnedCooldownsMs[sid] = {};
      for (const [abId, ast] of st.abilities.entries()) {
        learnedCooldownsMs[sid][abId] = {
          ms: ast.learnedCooldownMs,
          samples: ast.learnedSamples,
        };
      }
    }
    return {
      activeSlot,
      totalSwaps,
      offFieldReadySwaps,
      blockedPrematureSwaps,
      debouncedGlitches,
      slots: getAllSlots(now),
      learnedCooldownsMs,
    };
  }

  return {
    sync,
    reportCast,
    reportCooldownMs,
    getSlotState,
    getAllSlots,
    hasUnspentAbilities,
    recommendSwap,
    snapshot,
  };
}

module.exports = {
  createSlotTracker,
};
