'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { newId } = require('../shared/util');

function createScheduler({ dataDir, runner, storage, broadcast }) {
  const FILE = path.join(dataDir, 'schedules.json');
  let items = [];
  let timer = null;
  let ticking = false;

  function load() {
    try {
      if (!fs.existsSync(FILE)) return [];
      const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      return Array.isArray(raw) ? raw : (Array.isArray(raw?.schedules) ? raw.schedules : []);
    } catch {
      return [];
    }
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const tmp = `${FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, schedules: items }, null, 2), 'utf8');
      fs.renameSync(tmp, FILE);
    } catch {
      /* ignore */
    }
  }

  function prune() {
    const pending = items.filter((s) => s.status === 'pending');
    const history = items
      .filter((s) => s.status !== 'pending')
      .sort((a, b) => (b.triggered_at || b.cancelled_at || b.created_at || 0) - (a.triggered_at || a.cancelled_at || a.created_at || 0))
      .slice(0, 15);
    items = [...pending.sort((a, b) => a.run_at - b.run_at), ...history];
  }

  function emitUpdate() {
    broadcast?.({ type: 'schedules_updated', schedules: list() });
  }

  function list() {
    return items.map((s) => ({
      ...s,
      remaining_ms: s.status === 'pending' ? Math.max(0, s.run_at - Date.now()) : 0,
    }));
  }

  function get(id) {
    return items.find((s) => s.id === id) || null;
  }

  async function schedule(payload = {}) {
    const flowId = String(payload.flowId || payload.flow_id || '').trim();
    if (!flowId) throw new Error('定时任务缺少 flowId');
    let flowName = String(payload.flowName || payload.flow_name || '').trim();
    if (!flowName && storage) {
      try {
        const f = await storage.loadFlow(flowId);
        if (f?.name) flowName = f.name;
      } catch { /* ignore */ }
    }
    const now = Date.now();
    const minDelayMs = Math.max(5000, (Number(payload.minDelaySeconds ?? payload.min_delay_sec) || 10) * 1000);
    let runAt = Number(payload.runAt || payload.run_at || payload.runAtMs || 0);
    if (!Number.isFinite(runAt) || runAt <= 0) {
      const delaySec = Math.max(5, Number(payload.delaySec ?? payload.delaySeconds ?? payload.delay_sec) || 60);
      runAt = now + delaySec * 1000;
    }
    if (runAt < now + minDelayMs) {
      runAt = now + minDelayMs;
    }
    const replaceExisting = payload.replaceExisting !== false && payload.replace_existing !== false;
    if (replaceExisting) {
      items = items.filter((s) => !(s.status === 'pending' && s.flow_id === flowId));
    }

    const entry = {
      id: newId('sched_'),
      flow_id: flowId,
      flow_name: flowName || flowId,
      run_at: Math.round(runAt),
      delay_sec: Math.max(1, Math.round((runAt - now) / 1000)),
      created_at: now,
      reason: String(payload.reason || '生产队列完成自动复跑').trim(),
      execution_mode: payload.executionMode === 'child_session' || payload.execution_mode === 'child_session' ? 'child_session' : 'local',
      input_mode: String(payload.inputMode || payload.input_mode || '').trim(),
      options: (payload.options && typeof payload.options === 'object' && !Array.isArray(payload.options))
        ? { ...payload.options } : {},
      params: (payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params))
        ? { ...payload.params } : {},
      status: 'pending',
      last_run_id: '',
      error: null,
    };

    items.push(entry);
    prune();
    save();
    emitUpdate();
    return { ...entry, remaining_ms: Math.max(0, entry.run_at - Date.now()) };
  }

  function cancel(id) {
    const item = items.find((s) => s.id === id && s.status === 'pending');
    if (!item) return false;
    item.status = 'cancelled';
    item.cancelled_at = Date.now();
    prune();
    save();
    emitUpdate();
    return true;
  }

  function cancelByFlow(flowId) {
    const fid = String(flowId || '').trim();
    if (!fid) return 0;
    let count = 0;
    const now = Date.now();
    for (const s of items) {
      if (s.status === 'pending' && s.flow_id === fid) {
        s.status = 'cancelled';
        s.cancelled_at = now;
        count += 1;
      }
    }
    if (count > 0) {
      prune();
      save();
      emitUpdate();
    }
    return count;
  }

  async function triggerItem(item) {
    if (!item || item.status !== 'pending') return { ok: false, error: '定时任务不存在或非等待状态' };
    const actives = typeof runner?.activeRuns === 'function' ? runner.activeRuns() : [];
    if (actives.some((r) => r.flow_id === item.flow_id)) {
      item.run_at = Date.now() + 15000;
      save();
      emitUpdate();
      return { ok: true, deferred: true, run_at: item.run_at };
    }
    item.status = 'triggered';
    item.triggered_at = Date.now();
    try {
      const started = await runner.start(item.flow_id, {
        dryRun: false,
        executionMode: item.execution_mode || 'local',
        inputMode: item.input_mode || '',
        options: item.options || {},
        params: item.params || {},
      });
      item.last_run_id = started?.run_id || '';
      item.error = null;
      prune();
      save();
      emitUpdate();
      return { ok: true, run_id: item.last_run_id, schedule: item };
    } catch (e) {
      item.status = 'failed';
      item.error = e?.message || String(e);
      prune();
      save();
      emitUpdate();
      return { ok: false, error: item.error, schedule: item };
    }
  }

  async function runNow(id) {
    const item = items.find((s) => s.id === id && s.status === 'pending');
    if (!item) return { ok: false, error: '定时任务不存在或已结束' };
    return triggerItem(item);
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const now = Date.now();
      const due = items.filter((s) => s.status === 'pending' && s.run_at <= now);
      for (const item of due) {
        await triggerItem(item);
      }
    } finally {
      ticking = false;
    }
  }

  items = load();
  prune();
  timer = setInterval(() => { void tick(); }, 1000);
  timer.unref?.();

  function shutdown() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    list,
    get,
    schedule,
    cancel,
    cancelByFlow,
    runNow,
    tick,
    shutdown,
  };
}

module.exports = { createScheduler };
