'use strict';

/**
 * Game-agnostic Engine-Native Resumable Checkpoint State Machine (GAP-05).
 *
 * Responsibility (Persistence Layer):
 *  - Gives any multi-stage / multi-segment / batch flow effortless resumable state persisted inside
 *    the controlled `data/user-data/` sandbox without manual JSON plumbing.
 *  - Cross-genre: open-world map sweeps, multi-chapter dungeon runs, batch desktop processing.
 */
function createCheckpoint(sdk, namespace = 'default', opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const enabled = o.enabled !== false;
  const safeNs = String(namespace || 'default').replace(/[^A-Za-z0-9_.-]/g, '_') || 'default';
  const filePath = String(o.path || `checkpoints/${safeNs}.json`).trim();

  let state = { version: 1, namespace: safeNs, updatedAt: null, completed: {}, meta: {} };

  const load = () => {
    if (!enabled) return state;
    try {
      const raw = sdk.readDataFile(filePath);
      const parsed = typeof raw === 'string' ? (raw.trim() ? JSON.parse(raw) : null) : raw;
      if (parsed && typeof parsed === 'object') {
        state = {
          version: 1,
          namespace: safeNs,
          updatedAt: parsed.updatedAt || null,
          completed: (parsed.completed && typeof parsed.completed === 'object') ? { ...parsed.completed } : {},
          meta: (parsed.meta && typeof parsed.meta === 'object') ? { ...parsed.meta } : {},
        };
      }
    } catch { /* start fresh */ }
    return state;
  };

  const save = () => {
    state.updatedAt = new Date().toISOString();
    if (!enabled) return false;
    try {
      sdk.writeDataFile(filePath, JSON.stringify(state, null, 2));
      return true;
    } catch {
      return false;
    }
  };

  load();

  return {
    get path() { return filePath; },
    get enabled() { return enabled; },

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
      state = { version: 1, namespace: safeNs, updatedAt: new Date().toISOString(), completed: {}, meta: {} };
      return save();
    },

    summary() {
      const doneKeys = Object.keys(state.completed).filter((k) => state.completed[k]?.done);
      return {
        namespace: safeNs,
        path: filePath,
        enabled,
        doneCount: doneKeys.length,
        doneKeys,
        updatedAt: state.updatedAt,
      };
    },
  };
}

module.exports = { createCheckpoint };
