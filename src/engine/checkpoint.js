'use strict';

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Compute the daily cycle key (`YYYY-MM-DD`) anchored at `resetHour`.
 * With `resetHour = 4`, timestamps between 00:00 and 03:59 still belong to the previous day.
 */
function cycleKeyFor(now = Date.now(), resetHour = 4) {
  const d = new Date(now);
  const raw = Number(resetHour);
  const hour = Math.max(0, Math.min(23, Math.floor(Number.isFinite(raw) ? raw : 0)));
  if (d.getHours() < hour) d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function safeCheckpointName(name, fallback = 'default') {
  return String(name || fallback).replace(/[^A-Za-z0-9_.\u4e00-\u9fa5-]/g, '_').slice(0, 64) || fallback;
}

function loadCheckpointJson(sdk, checkpointPath) {
  if (typeof sdk?.readDataFile !== 'function') return null;
  try {
    const raw = sdk.readDataFile(checkpointPath);
    if (!raw) return null;
    const parsed = typeof raw === 'string' ? (raw.trim() ? JSON.parse(raw) : null) : raw;
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch {
    return null;
  }
}

function saveCheckpointJson(sdk, checkpointPath, state) {
  if (typeof sdk?.writeDataFile !== 'function') return { ok: false, error: 'sdk.writeDataFile 不可用' };
  try {
    sdk.writeDataFile(checkpointPath, JSON.stringify(state, null, 2));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

/**
 * Game-agnostic Engine-Native Resumable Checkpoint State Machine (GAP-05).
 *
 * Responsibility (Persistence Layer):
 *  - Gives any multi-stage / multi-segment / batch flow effortless resumable state persisted inside
 *    the controlled `data/user-data/` sandbox without manual JSON plumbing.
 *  - Optional daily cycle rollover (`resetHour` / `cycleKey`) auto-resets stale cycle state.
 *  - Cross-genre: open-world map sweeps, multi-chapter dungeon runs, batch desktop processing.
 */
function createCheckpoint(sdk, namespace = 'default', opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const enabled = o.enabled !== false;
  const safeNs = String(namespace || 'default').replace(/[^A-Za-z0-9_.-]/g, '_') || 'default';
  const filePath = String(o.path || `checkpoints/${safeNs}.json`).trim();
  const hasCycle = o.cycleKey !== undefined || o.resetHour !== undefined;
  const cycleKey = hasCycle
    ? String(o.cycleKey || cycleKeyFor(o.now !== undefined ? o.now : Date.now(), o.resetHour ?? 4))
    : null;

  const makeEmpty = () => ({
    version: 1,
    namespace: safeNs,
    ...(cycleKey ? { cycleKey } : {}),
    updatedAt: null,
    completed: {},
    meta: {},
  });

  let state = makeEmpty();

  const load = () => {
    if (!enabled) return state;
    const parsed = loadCheckpointJson(sdk, filePath);
    if (parsed) {
      const sameCycle = !cycleKey || String(parsed.cycleKey || '') === cycleKey;
      if (sameCycle) {
        state = {
          version: 1,
          namespace: safeNs,
          ...(cycleKey ? { cycleKey } : {}),
          updatedAt: parsed.updatedAt || null,
          completed: (parsed.completed && typeof parsed.completed === 'object') ? { ...parsed.completed } : {},
          meta: (parsed.meta && typeof parsed.meta === 'object') ? { ...parsed.meta } : {},
        };
      }
    }
    return state;
  };

  const save = () => {
    state.updatedAt = new Date().toISOString();
    if (!enabled) return false;
    return saveCheckpointJson(sdk, filePath, state).ok;
  };

  load();

  return {
    get path() { return filePath; },
    get enabled() { return enabled; },
    get cycleKey() { return cycleKey; },

    isDone(key) {
      const k = String(key || '');
      return Boolean(k && state.completed[k]?.done);
    },

    markDone(key, extra = {}) {
      const k = String(key || '');
      if (!k) return false;
      state.completed[k] = {
        done: true,
        at: new Date().toISOString(),
        ...(extra && typeof extra === 'object' ? extra : {}),
      };
      return save();
    },

    unmark(key) {
      const k = String(key || '');
      if (!k) return false;
      delete state.completed[k];
      return save();
    },

    get(key, fallback = null) {
      const k = String(key || '');
      return (k && Object.prototype.hasOwnProperty.call(state.meta, k)) ? state.meta[k] : fallback;
    },

    set(key, value) {
      const k = String(key || '');
      if (!k) return false;
      state.meta[k] = value;
      return save();
    },

    listDone() {
      return Object.keys(state.completed).filter((k) => state.completed[k]?.done);
    },

    reset() {
      state = { ...makeEmpty(), updatedAt: new Date().toISOString() };
      return save();
    },

    summary() {
      const doneKeys = Object.keys(state.completed).filter((k) => state.completed[k]?.done);
      return {
        namespace: safeNs,
        path: filePath,
        enabled,
        ...(cycleKey ? { cycleKey } : {}),
        doneCount: doneKeys.length,
        doneKeys,
        updatedAt: state.updatedAt,
      };
    },
  };
}

module.exports = {
  createCheckpoint,
  cycleKeyFor,
  safeCheckpointName,
  loadCheckpointJson,
  saveCheckpointJson,
};
