'use strict';

const fs = require('node:fs');
const { createSchedulePersistence } = require('./schedule-persistence');

const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { cycleKeyFor } = require('../engine/checkpoint');
const { createTaskPlanner, resolveDecisions, subTaskMode } = require('./auto-task-plan');
const { startProgress } = require('./auto-task-progress');
const { startScheduled } = require('./schedule-policy');
const { forecastSchedule } = require('./schedule-forecast');
const { tableBatch, validateTableTask } = require('./table-batch');

const FORMAT_STORE = 'meo-auto-task-store';
const FORMAT_SINGLE = 'meo-auto-task';
const SCHEMA_VERSION = 1;
const MAX_HISTORY = 30;
const MAX_CALL_DEPTH = 8;

const {
  TRIGGER_TYPES, STEP_TYPES, TASK_EXECUTION_MODES, STEP_EXECUTION_MODES, ERROR_POLICIES, POST_ACTION_TYPES,
  validateTaskFields, parseTaskRunOptions, conflictSettings,
} = require('../shared/auto-task-contract');

function uid(prefix = 'at') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeWeekdays(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [0, 1, 2, 3, 4, 5, 6];
  const uniq = [...new Set(raw.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))];
  uniq.sort((a, b) => a - b);
  return uniq.length ? uniq : [0, 1, 2, 3, 4, 5, 6];
}

function normalizeTimeHHMM(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^(\d{1,2}):(\d{1,2})$/);
  if (!m) return '08:00';
  const hh = clampNum(Number(m[1]), 0, 23, 8);
  const mm = clampNum(Number(m[2]), 0, 59, 0);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function normalizeTrigger(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const type = src.type === 'weekly' ? 'daily' : (TRIGGER_TYPES.has(src.type) ? src.type : 'manual');
  return {
    type,
    delay_minutes: clampNum(src.delay_minutes, 0.1, 43200, 10),
    interval_minutes: clampNum(src.interval_minutes, 0.1, 43200, 60),
    max_runs: Math.floor(clampNum(src.max_runs, 0, 9999, 0)),
    time: normalizeTimeHHMM(src.time),
    weekdays: normalizeWeekdays(src.weekdays),
    run_at_iso: String(src.run_at_iso || '').trim(),
  };
}

function normalizeStep(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const type = STEP_TYPES.has(src.type) ? src.type : 'flow';
  const onError = ERROR_POLICIES.has(src.on_error) ? src.on_error : 'continue';
  const options = (src.options && typeof src.options === 'object' && !Array.isArray(src.options))
    ? { ...src.options }
    : {};
  const inputMode = ['foreground', 'background_msg', 'cdp'].includes(src.input_mode) ? src.input_mode : '';
  const stepExecMode = STEP_EXECUTION_MODES.has(src.execution_mode) ? src.execution_mode : 'inherit';
  return {
    id: String(src.id || '').trim() || uid('step'),
    ...(src.row_key ? { row_key: src.row_key } : {}),
    type,
    enabled: src.enabled !== false,
    label: String(src.label || '').trim(),
    execution_mode: type === 'delay' ? 'inherit' : (type === 'auto_task' && stepExecMode === 'flow' ? 'inherit' : stepExecMode),
    flow_id: type === 'flow' ? String(src.flow_id || '').trim() : '',
    flow_name: type === 'flow' ? String(src.flow_name || '').trim() : '',
    project: type === 'flow' ? String(src.project || '').trim() : '',
    input_mode: type === 'flow' ? inputMode : '',
    use_custom_options: type === 'flow' ? (src.use_custom_options !== false) : false,
    options: type === 'flow' ? options : {},
    auto_task_id: type === 'auto_task' ? String(src.auto_task_id || '').trim() : '',
    auto_task_name: type === 'auto_task' ? String(src.auto_task_name || '').trim() : '',
    delay_seconds: type === 'delay' ? clampNum(src.delay_seconds, 1, 86400, 30) : 0,
    repeat_count: Math.floor(clampNum(src.repeat_count, 1, 99, 1)),
    delay_before_sec: clampNum(src.delay_before_sec, 0, 86400, 0),
    delay_after_sec: clampNum(src.delay_after_sec, 0, 86400, 0),
    on_error: onError,
    retry_count: Math.floor(clampNum(src.retry_count, 1, 5, 1)),
  };
}

function normalizePostAction(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const type = POST_ACTION_TYPES.has(src.type) ? src.type : 'none';
  return {
    type,
    only_on_success: Boolean(src.only_on_success),
    countdown_sec: Math.floor(clampNum(src.countdown_sec, 10, 600, 60)),
    notify_message: String(src.notify_message || '').trim(),
    next_auto_task_id: type === 'run_auto_task' ? String(src.next_auto_task_id || '').trim() : '',
  };
}

function normalizeCheckpoint(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  return {
    enabled: Boolean(src.enabled),
    reset_hour: Math.floor(clampNum(src.reset_hour, 0, 23, 4)),
  };
}

function normalizeState(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const dc = (src.daily_checkpoint && typeof src.daily_checkpoint === 'object') ? src.daily_checkpoint : {};
  const completedIds = Array.isArray(dc.completed_step_ids)
    ? [...new Set(dc.completed_step_ids.map((x) => String(x || '').trim()).filter(Boolean))]
    : [];
  return {
    run_count: Math.max(0, Math.floor(Number(src.run_count) || 0)),
    next_run_at: (Number.isFinite(Number(src.next_run_at)) && Number(src.next_run_at) > 0) ? Number(src.next_run_at) : null,
    last_run_at: (Number.isFinite(Number(src.last_run_at)) && Number(src.last_run_at) > 0) ? Number(src.last_run_at) : null,
    last_finished_at: (Number.isFinite(Number(src.last_finished_at)) && Number(src.last_finished_at) > 0) ? Number(src.last_finished_at) : null,
    last_status: String(src.last_status || ''),
    last_error: String(src.last_error || ''),
    execution_progress: src.execution_progress && typeof src.execution_progress === 'object' ? src.execution_progress : null,
    daily_checkpoint: {
      cycle_key: String(dc.cycle_key || '').trim(),
      completed_step_ids: completedIds,
    },
  };
}

function normalizeProfile(raw = {}) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const stepOverrides = {};
  if (src.step_overrides && typeof src.step_overrides === 'object' && !Array.isArray(src.step_overrides)) {
    for (const [sid, rawOv] of Object.entries(src.step_overrides)) {
      const key = String(sid || '').trim();
      if (!key || !rawOv || typeof rawOv !== 'object' || Array.isArray(rawOv)) continue;
      const ov = {};
      if (rawOv.enabled !== undefined) ov.enabled = Boolean(rawOv.enabled);
      if (rawOv.execution_mode !== undefined && STEP_EXECUTION_MODES.has(rawOv.execution_mode)) {
        ov.execution_mode = rawOv.execution_mode;
      }
      if (rawOv.input_mode !== undefined && ['', 'foreground', 'background_msg', 'cdp'].includes(rawOv.input_mode)) {
        ov.input_mode = rawOv.input_mode;
      }
      if (rawOv.repeat_count !== undefined) {
        ov.repeat_count = Math.floor(clampNum(rawOv.repeat_count, 1, 99, 1));
      }
      if (rawOv.use_custom_options !== undefined) {
        ov.use_custom_options = Boolean(rawOv.use_custom_options);
      }
      if (rawOv.options && typeof rawOv.options === 'object' && !Array.isArray(rawOv.options)) {
        ov.options = { ...rawOv.options };
      }
      stepOverrides[key] = ov;
    }
  }
  const execMode = TASK_EXECUTION_MODES.has(src.execution_mode) ? src.execution_mode : '';
  return {
    id: String(src.id || '').trim() || uid('prof'),
    name: String(src.name || '未命名方案').trim() || '未命名方案',
    description: String(src.description || '').trim(),
    execution_mode: execMode,
    step_overrides: stepOverrides,
  };
}

function normalizeProfiles(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const p = normalizeProfile(item);
    if (seen.has(p.id)) p.id = uid('prof');
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

function resolveTaskWithProfile(task, explicitProfile = '') {
  if (!task || typeof task !== 'object') return { task, profile: null };
  const profiles = Array.isArray(task.profiles) ? task.profiles : [];
  const requested = String(explicitProfile || '').trim();
  const activeKey = requested || String(task.active_profile || '').trim();
  if (!activeKey) return { task, profile: null };
  const prof = profiles.find((p) => p.id === activeKey || p.name === activeKey) || null;
  if (!prof) {
    if (requested) throw new Error(`找不到配置预设「${requested}」`);
    return { task, profile: null };
  }
  const overrides = prof.step_overrides || {};
  const mergedSteps = (Array.isArray(task.steps) ? task.steps : []).map((s) => {
    const ov = overrides[s.id];
    if (!ov) return { ...s, options: { ...(s.options || {}) } };
    const nextOptions = ov.options ? { ...(s.options || {}), ...ov.options } : { ...(s.options || {}) };
    const hasCustomOpts = ov.use_custom_options !== undefined
      ? ov.use_custom_options
      : (ov.options && Object.keys(ov.options).length > 0 ? true : s.use_custom_options);
    return {
      ...s,
      ...(ov.enabled !== undefined ? { enabled: ov.enabled } : {}),
      ...(ov.execution_mode !== undefined ? { execution_mode: ov.execution_mode } : {}),
      ...(ov.input_mode !== undefined ? { input_mode: ov.input_mode } : {}),
      ...(ov.repeat_count !== undefined ? { repeat_count: ov.repeat_count } : {}),
      use_custom_options: hasCustomOpts,
      options: nextOptions,
    };
  });
  return {
    task: {
      ...task,
      execution_mode: prof.execution_mode && TASK_EXECUTION_MODES.has(prof.execution_mode)
        ? prof.execution_mode
        : task.execution_mode,
      active_profile: prof.id,
      steps: mergedSteps,
    },
    profile: prof,
  };
}

function normalizeTask(raw = {}, now = Date.now()) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  const kind = src.kind === 'sub' ? 'sub' : 'main';
  const steps = Array.isArray(src.steps) ? src.steps.map(normalizeStep) : [];
  const profiles = normalizeProfiles(src.profiles);
  const rawActiveProfile = String(src.active_profile || '').trim();
  const matchedProfile = rawActiveProfile
    ? profiles.find((p) => p.id === rawActiveProfile || p.name === rawActiveProfile)
    : null;
  const active_profile = matchedProfile ? matchedProfile.id : '';
  const history = Array.isArray(src.history) ? src.history.slice(0, MAX_HISTORY) : [];
  let project = String(src.project || '').trim();
  if (!project) {
    const firstProjStep = steps.find((s) => s.type === 'flow' && s.project);
    if (firstProjStep) project = firstProjStep.project;
  }
  return {
    id: String(src.id || '').trim() || uid('autotask'),
    name: String(src.name || '未命名自动任务').trim() || '未命名自动任务',
    description: String(src.description || '').trim(),
    project,
    kind,
    parent_id: String(src.parent_id || '').trim(),
    color: String(src.color || '#6d4aff').trim() || '#6d4aff',
    enabled: Boolean(src.enabled),
    execution_mode: TASK_EXECUTION_MODES.has(src.execution_mode) ? src.execution_mode : 'local',
    ...conflictSettings(src),
    trigger: normalizeTrigger(src.trigger),
    ...(src.table_batch ? { table_batch: src.table_batch } : {}),
    checkpoint: normalizeCheckpoint(src.checkpoint),
    steps,
    profiles,
    active_profile,
    post_action: normalizePostAction(src.post_action),
    state: normalizeState(src.state),
    history,
    created_at: Number(src.created_at) || now,
    updated_at: Number(src.updated_at) || now,
  };
}

/**
 * Pure schedule calculator for Auto Tasks.
 * Computes the next trigger timestamp (epoch ms) strictly after `now`, or null if none.
 */
function computeNextRunAt(task, now = Date.now(), { appStartedAt = now, isBoot = false } = {}) {
  if (!task || !task.enabled) return null;
  const tr = normalizeTrigger(task.trigger);
  const runCount = Math.max(0, Math.floor(Number(task.state?.run_count) || 0));

  if (tr.type === 'manual') return null;

  if (tr.type === 'on_startup') {
    return isBoot ? now + 1500 : null;
  }

  if (tr.type === 'after_startup') {
    if (!isBoot) {
      const target = appStartedAt + Math.round(tr.delay_minutes * 60_000);
      return target > now ? target : null;
    }
    return appStartedAt + Math.round(tr.delay_minutes * 60_000);
  }

  if (tr.type === 'delay_once') {
    return now + Math.round(tr.delay_minutes * 60_000);
  }

  if (tr.type === 'interval') {
    if (tr.max_runs > 0 && runCount >= tr.max_runs) return null;
    return now + Math.round(tr.interval_minutes * 60_000);
  }

  if (tr.type === 'daily') {
    if (tr.max_runs > 0 && runCount >= tr.max_runs) return null;
    const [hh, mm] = tr.time.split(':').map((n) => Number(n));
    const allowed = new Set(tr.weekdays);
    const base = new Date(now);
    for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
      const cand = new Date(
        base.getFullYear(),
        base.getMonth(),
        base.getDate() + dayOffset,
        hh,
        mm,
        0,
        0,
      );
      if (cand.getTime() <= now) continue;
      if (allowed.has(cand.getDay())) {
        return cand.getTime();
      }
    }
    return null;
  }

  if (tr.type === 'once_at') {
    if (!tr.run_at_iso) return null;
    const parsed = Date.parse(tr.run_at_iso);
    if (!Number.isFinite(parsed) || parsed <= now) return null;
    return parsed;
  }

  return null;
}

function createAbortSignal() {
  const listeners = new Set();
  const sig = {
    aborted: false,
    abort() {
      if (sig.aborted) return;
      sig.aborted = true;
      for (const fn of listeners) {
        try { fn(); } catch { /* ignore */ }
      }
      listeners.clear();
    },
    onAbort(fn) {
      if (sig.aborted) {
        try { fn(); } catch { /* ignore */ }
        return () => {};
      }
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  return sig;
}

async function untilAborted(promise, signal) {
  let off;
  const cancelled = new Promise(resolve => { off = signal.onAbort(() => resolve(null)); });
  try { return await Promise.race([promise, cancelled]); }
  finally { off(); }
}

function cancellableSleep(ms, signal) {
  const dur = Math.max(0, Math.round(Number(ms) || 0));
  if (dur <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let off = null;
    const timer = setTimeout(() => {
      if (off) off();
      resolve();
    }, dur);
    if (signal?.onAbort) {
      off = signal.onAbort(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

function defaultSystemAction(action, params = {}) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, skipped: true, reason: '非 Windows 平台暂不支持此系统电源操作' });
  }
  return new Promise((resolve) => {
    let cmd = '';
    let args = [];
    if (action === 'shutdown') {
      const sec = Math.floor(clampNum(params.countdown_sec, 10, 600, 60));
      cmd = 'shutdown.exe';
      args = ['/s', '/t', String(sec), '/c', '妙妙助手自动任务已完成，即将关机（可在应用内点击取消）'];
    } else if (action === 'cancel_shutdown') {
      cmd = 'shutdown.exe';
      args = ['/a'];
    } else if (action === 'hibernate') {
      cmd = 'shutdown.exe';
      args = ['/h'];
    } else if (action === 'sleep') {
      cmd = 'rundll32.exe';
      args = ['powrprof.dll,SetSuspendState', '0,1,0'];
    } else if (action === 'lock') {
      cmd = 'rundll32.exe';
      args = ['user32.dll,LockWorkStation'];
    } else {
      resolve({ ok: false, error: '没有可用的系统动作处理器: ' + action });
      return;
    }
    execFile(cmd, args, { windowsHide: true }, (err) => {
      if (err) resolve({ ok: false, error: err.message || String(err) });
      else resolve({ ok: true, action });
    });
  });
}

function createAutoTaskManager({
  dataDir,
  runner,
  storage,
  scheduler = null,
  configStore = null,
  notificationService = null,
  childSessionManager = null,
  broadcast = () => {},
  onCloseApp = null,
  systemActionImpl = defaultSystemAction,
  tickMs = 1000,
  autoStartTick = true,
  stagingImport = false,
  nowFn = () => Date.now(),
  childSessionBusyPollMs = 15000,
} = {}) {
  const filePath = path.join(dataDir, 'auto-tasks.json');
  const appStartedAt = nowFn();
  const tasks = new Map();
  const activeExecutions = new Map(); // taskId -> execution context
  let pendingShutdown = null; // { scheduled_at, execute_at, task_id, task_name }
  let tickTimer = null;
  let startupTimer = null;
  let closed = false;
  let loadError = '';

  function load() {
    try {
      if (!fs.existsSync(filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : parsed?.tasks;
      if (!Array.isArray(list)) throw new Error('自动任务数据格式错误');
      const now = nowFn();
      for (const raw of list) {
        const task = normalizeTask(raw, now);
        if (task.state.last_status === 'running') {
          task.state.last_status = 'stopped';
        }
        // Recalculate next_run_at for enabled recurring/boot schedules on load
        if (stagingImport) { tasks.set(task.id, task); continue; }
        if (task.enabled) {
          const tType = task.trigger.type;
          if (tType === 'on_startup' || tType === 'after_startup') {
            task.state.next_run_at = computeNextRunAt(task, now, { appStartedAt, isBoot: true });
          } else if (tType === 'daily' || tType === 'once_at') {
            task.state.next_run_at = computeNextRunAt(task, now, { appStartedAt });
          } else if (tType === 'interval' || tType === 'delay_once') {
            if (!task.state.next_run_at || task.state.next_run_at <= now) {
              task.state.next_run_at = computeNextRunAt(task, now, { appStartedAt });
            }
          } else {
            task.state.next_run_at = null;
          }
        } else {
          task.state.next_run_at = null;
        }
        tasks.set(task.id, task);
      }
    } catch (e) {
      loadError = '读取自动任务失败，' + e.message;
    }
  }

  function save() { persistence.save(); }

  function readFlowMetaSync(flowId) {
    if (!flowId || !storage?.FLOWS_DIR) {
      return { exists: false, supports: true, flowExecMode: 'local', name: '' };
    }
    const clean = String(flowId).replace(/[^A-Za-z0-9_.-]/g, '');
    if (!clean) return { exists: false, supports: true, flowExecMode: 'local', name: '' };
    const fp = path.join(storage.FLOWS_DIR, `${clean}.json`);
    try {
      if (!fs.existsSync(fp)) return { exists: false, supports: true, flowExecMode: 'local', name: '' };
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const supports = parsed.supports_child_session !== false;
      const flowExecMode = (supports && parsed.settings?.execution_mode === 'child_session') ? 'child_session' : 'local';
      return {
        exists: true,
        supports,
        flowExecMode,
        name: String(parsed.name || clean),
      };
    } catch {
      return { exists: false, supports: true, flowExecMode: 'local', name: '' };
    }
  }

  function resolveStepModeFromMeta(step, taskDefaultMode, flowMeta) {
    const rawStepMode = STEP_EXECUTION_MODES.has(step?.execution_mode) ? step.execution_mode : 'inherit';
    if (rawStepMode === 'local') return 'local';
    if (rawStepMode === 'child_session') return 'child_session';
    if (rawStepMode === 'flow' || taskDefaultMode === 'follow_flow') {
      return flowMeta?.flowExecMode === 'child_session' ? 'child_session' : 'local';
    }
    return taskDefaultMode === 'child_session' ? 'child_session' : 'local';
  }

  function inspectExecutionPlanSync(rawTask, overrideMode = '', visited = new Set(), metaCache = new Map(), profileId = '') {
    const task = rawTask ? resolveTaskWithProfile(rawTask, profileId).task : rawTask;
    const baseTaskMode = TASK_EXECUTION_MODES.has(overrideMode)
      ? overrideMode
      : (TASK_EXECUTION_MODES.has(task?.execution_mode) ? task.execution_mode : 'local');
    if (!task || visited.has(task.id)) {
      return {
        supports_child_session: true,
        child_session_unsupported_flows: [],
        invalid_child_session_steps: [],
        effective_execution_mode: baseTaskMode === 'child_session' ? 'child_session' : 'local',
        uses_local: baseTaskMode !== 'child_session',
        uses_child_session: baseTaskMode === 'child_session',
        step_modes: [],
      };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(task.id);
    const unsupportedAll = [];
    const invalidResolved = [];
    let usesLocal = false;
    let usesChild = false;
    const stepModes = [];

    for (const s of task.steps || []) {
      if (s.enabled === false) {
        stepModes.push('skipped');
        continue;
      }
      if (s.type === 'flow' && s.flow_id) {
        if (!metaCache.has(s.flow_id)) metaCache.set(s.flow_id, readFlowMetaSync(s.flow_id));
        const info = metaCache.get(s.flow_id);
        const eff = resolveStepModeFromMeta(s, baseTaskMode, info);
        stepModes.push(eff);
        if (eff === 'child_session') usesChild = true;
        else usesLocal = true;
        if (info.exists && !info.supports) {
          const fname = info.name || s.flow_name || s.flow_id;
          unsupportedAll.push(fname);
          if (eff === 'child_session') invalidResolved.push(fname);
        }
      } else if (s.type === 'auto_task' && s.auto_task_id) {
        const sub = tasks.get(s.auto_task_id);
        const subOverride = s.execution_mode === 'local'
          ? 'local'
          : (s.execution_mode === 'child_session' ? 'child_session' : (overrideMode || (task.execution_mode === 'follow_flow' ? '' : baseTaskMode)));
        if (sub) {
          const subPlan = inspectExecutionPlanSync(sub, subOverride, nextVisited, metaCache);
          stepModes.push(subPlan.effective_execution_mode);
          if (subPlan.uses_local) usesLocal = true;
          if (subPlan.uses_child_session) usesChild = true;
          for (const n of subPlan.child_session_unsupported_flows) unsupportedAll.push(n);
          for (const n of subPlan.invalid_child_session_steps) invalidResolved.push(n);
        } else {
          const fallback = subOverride === 'child_session' ? 'child_session' : 'local';
          stepModes.push(fallback);
          if (fallback === 'child_session') usesChild = true;
          else usesLocal = true;
        }
      } else {
        stepModes.push('delay');
      }
    }

    let effectiveMode = baseTaskMode === 'child_session' ? 'child_session' : 'local';
    if (usesLocal && usesChild) effectiveMode = 'mixed';
    else if (usesChild) effectiveMode = 'child_session';
    else if (usesLocal) effectiveMode = 'local';

    const uniqUnsupported = [...new Set(unsupportedAll)];
    const uniqInvalid = [...new Set(invalidResolved)];
    return {
      supports_child_session: uniqUnsupported.length === 0,
      child_session_unsupported_flows: uniqUnsupported,
      invalid_child_session_steps: uniqInvalid,
      effective_execution_mode: effectiveMode,
      uses_local: usesLocal,
      uses_child_session: usesChild,
      step_modes: stepModes,
    };
  }

  const defaultInputMode = () => configStore?.getSettings?.()?.default_input_mode || 'foreground';
  const buildPlan = createTaskPlanner({ tasks, runner, storage, nowFn, defaultInputMode, readFlowMetaSync, resolveStepModeFromMeta, maxDepth: MAX_CALL_DEPTH });

  async function schedulePreview() {
    return forecastSchedule({ tasks, runner, scheduler, storage, defaultInputMode, buildPlan,
      executions: getActiveExecutions(), computeNextRunAt, now: nowFn(), storageError: persistence.error });
  }

  async function preview(id, opts = {}) {
    const rawTask = tasks.get(id);
    if (!rawTask) throw new Error('自动任务不存在 ' + id);
    const { task, profile } = resolveTaskWithProfile(rawTask, opts.profile || opts.profile_id || opts.profileId || '');
    const plan = await buildPlan(task, opts.execution_mode || opts.executionMode || '');
    plan.profile_id = profile?.id || '';
    plan.profile_name = profile?.name || '';
    if (activeExecutions.has(id)) {
      plan.can_resume = false;
      plan.issues.push('自动任务仍在执行，请等待结束后重新预演');
    }
    if (plan.usesChild && !childSessionManager) {
      plan.can_resume = false;
      plan.issues.push('子会话管理器不可用');
    }
    return plan;
  }


  function inspectChildSessionSupportSync(task, visited = new Set()) {
    return inspectExecutionPlanSync(task, '', visited);
  }

  function publicExecution(exec) {
    if (!exec) return null;
    return {
      exec_id: exec.exec_id,
      task_id: exec.task_id,
      task_name: exec.task_name,
      profile_id: exec.profile_id || '',
      profile_name: exec.profile_name || '',
      trigger_source: exec.trigger_source,
      execution_mode: exec.execution_mode || 'local',
      status: exec.status,
      started_at: exec.started_at,
      current_step_index: exec.current_step_index,
      total_steps: exec.total_steps,
      current_step_label: exec.current_step_label,
      current_run_id: exec.current_run_id,
      waiting_for: exec.waiting_for || '', waiting_until: exec.waiting_until || null,
      step_results: exec.step_results.map((s) => ({ ...s })),
    };
  }

  function computeCycleProgress(task) {
    const cp = normalizeCheckpoint(task?.checkpoint);
    const resetHour = cp.reset_hour;
    const curKey = cycleKeyFor(nowFn(), resetHour);
    const dc = task?.state?.daily_checkpoint;
    const activeSteps = (task?.steps || []).filter((s) => s.enabled !== false && s.type !== 'delay');
    const validIds = new Set(activeSteps.map((s) => s.id));
    const completedIds = (dc && dc.cycle_key === curKey && Array.isArray(dc.completed_step_ids))
      ? dc.completed_step_ids.filter((id) => validIds.has(id))
      : [];
    return {
      enabled: cp.enabled,
      reset_hour: resetHour,
      cycle_key: curKey,
      completed_step_ids: completedIds,
      completed_count: completedIds.length,
      total_count: activeSteps.length,
    };
  }

  function list() {
    return [...tasks.values()]
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'main' ? -1 : 1;
        return (a.created_at || 0) - (b.created_at || 0);
      })
      .map((t) => ({
        ...t,
        ...inspectChildSessionSupportSync(t),
        cycle_progress: computeCycleProgress(t),
        active_execution: publicExecution(activeExecutions.get(t.id)),
      }));
  }

  function getActiveExecutions() {
    return [...activeExecutions.values()].map(publicExecution);
  }

  function getPendingShutdown() {
    if (pendingShutdown && pendingShutdown.execute_at <= nowFn()) {
      pendingShutdown = null;
    }
    return pendingShutdown ? { ...pendingShutdown } : null;
  }

  function getSnapshot() {
    return {
      tasks: list(),
      active_executions: getActiveExecutions(),
      pending_shutdown: getPendingShutdown(),
      storage_error: persistence.error || null,
    };
  }

  function emitUpdate() {
    broadcast({
      type: 'auto_tasks_updated',
      ...getSnapshot(),
    });
  }

  // A row change does not change the table definition. Avoid broadcasting
  // all mapped inputs and all historical reports on every accepted run.
  function emitStepUpdate(exec) {
    if (!tasks.get(exec.task_id)?.table_batch) return emitUpdate();
    broadcast({ type: 'auto_task_progress', execution: publicExecution(exec) });
  }

  function get(id) {
    const t = tasks.get(id);
    if (!t) return null;
    return {
      ...t,
      ...inspectChildSessionSupportSync(t),
      cycle_progress: computeCycleProgress(t),
      active_execution: publicExecution(activeExecutions.get(t.id)),
    };
  }

  function resetCheckpoint(id) {
    const t = tasks.get(id);
    if (!t) return null;
    if (activeExecutions.has(id)) throw new Error('请先停止自动任务，再重置进度');
    if (!t.state) t.state = normalizeState({});
    t.state.execution_progress = null;
    t.state.daily_checkpoint = { cycle_key: '', completed_step_ids: [] };
    t.updated_at = nowFn();
    save();
    emitUpdate();
    return get(id);
  }

  function setActiveProfile(id, profileId = '') {
    const t = tasks.get(id);
    if (!t) return null;
    if (activeExecutions.has(id)) throw new Error('自动任务运行中，请先停止再切换配置预设');
    const target = String(profileId || '').trim();
    if (!target) {
      t.active_profile = '';
    } else {
      const hit = (t.profiles || []).find((p) => p.id === target || p.name === target);
      if (!hit) throw new Error(`找不到配置预设「${target}」`);
      t.active_profile = hit.id;
    }
    t.updated_at = nowFn();
    save();
    emitUpdate();
    return get(id);
  }

  function hasParentCycle(taskId, candidateParentId) {
    if (!candidateParentId) return false;
    if (candidateParentId === taskId) return true;
    const seen = new Set([taskId]);
    let cur = candidateParentId;
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = tasks.get(cur)?.parent_id || '';
    }
    return false;
  }

  function create(payload = {}) {
    validateTaskFields(payload);
    const now = nowFn();
    const task = normalizeTask({ ...payload, id: payload.id || uid('autotask') }, now);
    validateTableTask(task);
    if (tasks.has(task.id)) throw new Error('自动任务 ID 已存在: ' + task.id);
    if (task.parent_id && (!tasks.has(task.parent_id) || hasParentCycle(task.id, task.parent_id))) {
      task.parent_id = '';
    }
    task.state.run_count = 0;
    task.state.next_run_at = task.enabled ? computeNextRunAt(task, now, { appStartedAt }) : null;
    tasks.set(task.id, task);
    save();
    emitUpdate();
    return get(task.id);
  }

  function update(id, patch = {}) {
    const existing = tasks.get(id);
    if (!existing) throw new Error(`自动任务不存在: ${id}`);
    const now = nowFn();
    const wasEnabled = existing.enabled;
    const prevTriggerJson = JSON.stringify(existing.trigger);

    validateTaskFields({ ...patch, ...(patch.trigger ? { trigger: { ...existing.trigger, ...patch.trigger } } : {}) });
    const merged = normalizeTask({
      ...existing,
      ...patch,
      id: existing.id,
      trigger: patch.trigger !== undefined ? { ...existing.trigger, ...patch.trigger } : existing.trigger,
      checkpoint: patch.checkpoint !== undefined ? { ...(existing.checkpoint || {}), ...patch.checkpoint } : existing.checkpoint,
      post_action: patch.post_action !== undefined ? { ...existing.post_action, ...patch.post_action } : existing.post_action,
      steps: patch.steps !== undefined ? patch.steps : existing.steps,
      state: existing.state,
      history: existing.history,
      created_at: existing.created_at,
      updated_at: now,
    }, now);

    if (existing.table_batch) merged.table_batch = existing.table_batch;
    validateTableTask(merged);
    if (merged.parent_id && (!tasks.has(merged.parent_id) || hasParentCycle(merged.id, merged.parent_id))) {
      merged.parent_id = '';
    }

    const triggerChanged = JSON.stringify(merged.trigger) !== prevTriggerJson;
    if (merged.enabled) {
      if (!wasEnabled || triggerChanged) {
        if (!wasEnabled) merged.state.run_count = 0;
        merged.state.next_run_at = computeNextRunAt(merged, now, { appStartedAt });
      }
    } else {
      merged.state.next_run_at = null;
    }

    if (activeExecutions.has(id)) Object.assign(existing, merged);
    else tasks.set(id, merged);
    save();
    emitUpdate();
    return get(id);
  }

  function remove(id) {
    if (!tasks.has(id)) return false;
    if (activeExecutions.has(id)) {
      void stop(id);
    }
    tasks.delete(id);
    // Detach children whose parent was deleted
    for (const t of tasks.values()) {
      if (t.parent_id === id) t.parent_id = '';
    }
    save();
    emitUpdate();
    return true;
  }

  function duplicate(id, customName = '') {
    const src = tasks.get(id);
    if (!src) throw new Error(`自动任务不存在: ${id}`);
    const now = nowFn();
    const stepIdMap = new Map();
    const clonedSteps = src.steps.map((s) => {
      const nid = uid('step');
      stepIdMap.set(s.id, nid);
      return { ...s, id: nid, options: { ...(s.options || {}) } };
    });
    const profIdMap = new Map();
    const clonedProfiles = (src.profiles || []).map((p) => {
      const npid = uid('prof');
      profIdMap.set(p.id, npid);
      const remappedOv = {};
      for (const [oldSid, ov] of Object.entries(p.step_overrides || {})) {
        const mappedSid = stepIdMap.get(oldSid) || oldSid;
        remappedOv[mappedSid] = { ...ov, ...(ov.options ? { options: { ...ov.options } } : {}) };
      }
      return { ...p, id: npid, step_overrides: remappedOv };
    });
    const cloned = normalizeTask({
      ...src,
      id: uid('autotask'),
      name: String(customName || '').trim() || `${src.name} (副本)`,
      enabled: false,
      steps: clonedSteps,
      profiles: clonedProfiles,
      active_profile: src.active_profile ? (profIdMap.get(src.active_profile) || '') : '',
      state: { run_count: 0, next_run_at: null, last_run_at: null, last_finished_at: null, last_status: '', last_error: '' },
      history: [],
      created_at: now,
      updated_at: now,
    }, now);
    tasks.set(cloned.id, cloned);
    save();
    emitUpdate();
    return get(cloned.id);
  }

  function stripRuntimeFromTask(src) {
    if (src.table_batch || src.steps.some(s => s.row_key)) throw new Error('表格行仅保存在本机，请单独分享基础流程');
    const { history: _h, state: _s, ...def } = src;
    return {
      ...def,
      steps: (Array.isArray(src.steps) ? src.steps : []).map((s) => ({
        ...s,
        options: { ...(s.options || {}) },
      })),
    };
  }

  function collectTaskTree(rootIds = [], { includeAncestors = false } = {}) {
    // Keep private row data and any queue that depends on it out of bundles.
    const privateIds = new Set();
    const links = new Map();
    for (const task of tasks.values()) {
      if (task.table_batch || task.steps.some(s => s.row_key)) privateIds.add(task.id);
      for (const id of [task.parent_id, task.post_action.next_auto_task_id, ...task.steps.map(s => s.auto_task_id)]) {
        if (!id || !tasks.has(id)) continue;
        if (!links.has(id)) links.set(id, new Set());
        if (!links.has(task.id)) links.set(task.id, new Set());
        links.get(id).add(task.id);
        links.get(task.id).add(id);
      }
    }
    for (const id of privateIds) for (const related of links.get(id) || []) privateIds.add(related);
    const visited = new Set();
    const queue = [];
    for (const rid of (Array.isArray(rootIds) ? rootIds : [rootIds])) {
      const id = String(rid || '').trim();
      if (privateIds.has(id)) {
        if (includeAncestors) continue;
        throw Object.assign(new Error('此队列关联本地表格行，请单独分享基础流程'), { status: 400 });
      }
      if (id && tasks.has(id) && !visited.has(id)) {
        visited.add(id);
        queue.push(id);
      }
    }
    while (queue.length > 0) {
      const curId = queue.shift();
      const cur = tasks.get(curId);
      if (!cur) continue;
      if (includeAncestors && cur.parent_id && tasks.has(cur.parent_id) && !visited.has(cur.parent_id)) {
        visited.add(cur.parent_id);
        queue.push(cur.parent_id);
      }
      // Children via parent_id
      for (const t of tasks.values()) {
        if (t.parent_id === curId && !visited.has(t.id)) {
          visited.add(t.id);
          queue.push(t.id);
        }
      }
      // Referenced sub auto-tasks via step.auto_task_id
      for (const s of (cur.steps || [])) {
        if (s.type === 'auto_task' && s.auto_task_id && tasks.has(s.auto_task_id) && !visited.has(s.auto_task_id)) {
          visited.add(s.auto_task_id);
          queue.push(s.auto_task_id);
        }
      }
    }
    // Topological sort: parents before children
    const ordered = [];
    const placed = new Set();
    const pending = [...visited];
    let guard = pending.length * pending.length + 10;
    while (pending.length > 0 && guard-- > 0) {
      const id = pending.shift();
      const t = tasks.get(id);
      if (!t) continue;
      if (t.parent_id && visited.has(t.parent_id) && !placed.has(t.parent_id)) {
        pending.push(id);
        continue;
      }
      placed.add(id);
      ordered.push(stripRuntimeFromTask(t));
    }
    for (const id of pending) {
      if (!placed.has(id) && tasks.has(id)) ordered.push(stripRuntimeFromTask(tasks.get(id)));
    }
    return ordered;
  }

  function exportTask(id) {
    const src = tasks.get(id);
    if (!src) throw new Error(`自动任务不存在: ${id}`);
    const tree = collectTaskTree([id]);
    const root = tree.find((t) => t.id === id) || stripRuntimeFromTask(src);
    const children = tree.filter((t) => t.id !== id);
    return {
      format: FORMAT_SINGLE,
      version: SCHEMA_VERSION,
      exported_at: nowFn(),
      task: root,
      ...(children.length > 0 ? { child_tasks: children } : {}),
    };
  }

  function importBatch(rawTasks = [], {
    conflict = 'overwrite',
    flowIdMap = null,
    disableTriggers = false,
    appendRenameSuffix = true,
  } = {}) {
    const listIn = (Array.isArray(rawTasks) ? rawTasks : []).filter((t) => t && typeof t === 'object' && (t.name || Array.isArray(t.steps)));
    if (!listIn.length) {
      return { imported: [], skipped: [], taskIdMap: new Map(), disabled_triggers: 0 };
    }
    const now = nowFn();
    for (const item of listIn) validateTaskFields({ ...item, checkpoint: item.checkpoint ?? undefined });
    const preserveUser = conflict === 'upgrade_preserve_user' || conflict === 'upgrade';
    const rawById = new Map();
    for (const r of listIn) {
      if (r.id) rawById.set(String(r.id), r);
    }
    // Topological order: parents before children
    const ordered = [];
    const placed = new Set();
    const pending = [...listIn];
    let guard = pending.length * pending.length + 10;
    while (pending.length > 0 && guard-- > 0) {
      const r = pending.shift();
      const pid = String(r.parent_id || '').trim();
      if (pid && rawById.has(pid) && !placed.has(pid)) {
        pending.push(r);
        continue;
      }
      if (r.id) placed.add(String(r.id));
      ordered.push(r);
    }
    for (const r of pending) ordered.push(r);

    // Pre-assign IDs so cross-references (parent_id / step.auto_task_id) resolve in one pass
    const taskIdMap = new Map();
    const skipIds = new Set();
    for (const r of ordered) {
      const oldId = String(r.id || '').trim();
      const exists = Boolean(oldId && tasks.has(oldId));
      if (exists && conflict === 'skip') {
        skipIds.add(oldId);
        taskIdMap.set(oldId, oldId);
      } else if (exists && conflict === 'rename') {
        taskIdMap.set(oldId, uid('autotask'));
      } else if (oldId) {
        taskIdMap.set(oldId, oldId);
      }
    }

    for (const [oldId, id] of taskIdMap) {
      if (!skipIds.has(oldId) && activeExecutions.has(id)) throw new Error('请先停止正在运行的自动任务再覆盖导入: ' + id);
    }
    const imported = [];
    const skipped = [];
    let disabledTriggers = 0;

    for (const r of ordered) {
      const oldId = String(r.id || '').trim();
      if (oldId && skipIds.has(oldId)) {
        skipped.push(oldId);
        continue;
      }
      const nextId = (oldId && taskIdMap.has(oldId)) ? taskIdMap.get(oldId) : uid('autotask');
      const existing = tasks.get(nextId) || null;
      const mappedParentRaw = r.parent_id ? (taskIdMap.get(String(r.parent_id)) || String(r.parent_id)) : '';
      const mappedSteps = (Array.isArray(r.steps) ? r.steps : []).map((s) => {
        const nextStep = {
          ...s,
          id: String(s.id || '').trim() || uid('step'),
          options: { ...(s.options || {}) },
        };
        if (nextStep.type === 'flow' && nextStep.flow_id && flowIdMap instanceof Map && flowIdMap.has(nextStep.flow_id)) {
          nextStep.flow_id = flowIdMap.get(nextStep.flow_id);
        }
        if (nextStep.type === 'auto_task' && nextStep.auto_task_id && taskIdMap.has(nextStep.auto_task_id)) {
          nextStep.auto_task_id = taskIdMap.get(nextStep.auto_task_id);
        }
        const previous = preserveUser && existing?.steps.find(step => step.id === nextStep.id);
        if (previous) {
          const incoming = normalizeStep(nextStep);
          if (['type', 'flow_id', 'auto_task_id', 'repeat_count', 'delay_seconds'].some(key => previous[key] !== incoming[key])) {
            nextStep.id = uid('step');
          } else {
            nextStep.options = { ...nextStep.options, ...previous.options };
            nextStep.use_custom_options = previous.use_custom_options;
            nextStep.execution_mode = previous.execution_mode;
            nextStep.input_mode = previous.input_mode;
          }
        }
        return nextStep;
      });
      if (new Set(mappedSteps.map(step => step.id)).size !== mappedSteps.length) throw new Error('导入队列步骤 ID 重复');

      let nextEnabled = Boolean(r.enabled);
      let nextTrigger = r.trigger;
      let nextPostAction = r.post_action;
      if (nextPostAction?.next_auto_task_id && taskIdMap.has(nextPostAction.next_auto_task_id)) {
        nextPostAction = { ...nextPostAction, next_auto_task_id: taskIdMap.get(nextPostAction.next_auto_task_id) };
      }
      let nextExecMode = r.execution_mode;
      if (preserveUser && existing) {
        nextEnabled = Boolean(existing.enabled);
        nextTrigger = existing.trigger;
        nextPostAction = existing.post_action;
        nextExecMode = existing.execution_mode;
      } else if (disableTriggers && nextEnabled) {
        nextEnabled = false;
        disabledTriggers += 1;
      }

      const candidate = normalizeTask({
        ...r,
        id: nextId,
        name: (appendRenameSuffix && oldId && nextId !== oldId) ? `${r.name || oldId} (导入)` : r.name,
        parent_id: mappedParentRaw,
        enabled: nextEnabled,
        trigger: nextTrigger,
        post_action: nextPostAction,
        execution_mode: nextExecMode,
        steps: mappedSteps,
        checkpoint: (preserveUser && existing) ? existing.checkpoint : r.checkpoint,
        state: (preserveUser && existing)
          ? existing.state
          : { run_count: 0, next_run_at: null, last_run_at: null, last_finished_at: null, last_status: '', last_error: '' },
        history: (preserveUser && existing) ? existing.history : [],
        created_at: existing?.created_at || now,
        updated_at: now,
      }, now);

      if (candidate.parent_id && !tasks.has(candidate.parent_id) && !taskIdMap.has(String(r.parent_id || ''))) {
        candidate.parent_id = '';
      }
      validateTableTask(candidate);
      if (preserveUser && existing) {
        candidate.state.next_run_at = existing.state.next_run_at;
        candidate.conflict_policy = existing.conflict_policy;
        candidate.wait_limit_sec = existing.wait_limit_sec;
      } else candidate.state.next_run_at = candidate.enabled ? computeNextRunAt(candidate, now, { appStartedAt }) : null;
      tasks.set(candidate.id, candidate);
      imported.push(candidate.id);
    }

    if (imported.length > 0) {
      save();
      emitUpdate();
    }
    return { imported, skipped, taskIdMap, disabled_triggers: disabledTriggers };
  }

  function importTask(doc = {}) {
    if (!doc || typeof doc !== 'object') throw new Error('无效的自动任务导入文件');
    const raw = doc.task && typeof doc.task === 'object' ? doc.task : doc;
    if (!raw.name && !Array.isArray(raw.steps)) {
      throw new Error('导入文件缺少有效的自动任务定义（name / steps）');
    }
    const children = Array.isArray(doc.child_tasks) ? doc.child_tasks : [];
    const res = importBatch([raw, ...children], {
      conflict: 'rename',
      disableTriggers: true,
      appendRenameSuffix: false,
    });
    const rootId = res.imported[0] || '';
    return get(rootId);
  }

  // The child session runs one task at a time and runner.start() rejects a second one outright.
  // A scheduled step that lands while another child-session task is still running (e.g. a long
  // daily task overrunning into the next slot) waits for it here instead of failing immediately.
  // How long is the child-session setting busyWaitMinutes; 0 keeps the old fail-at-once behaviour.
  // Only the default policy ("fail") waits here: a task that asks for skip or wait keeps that choice.
  async function waitForChildSessionFree(exec, signal, waitMin) {
    if (typeof runner.activeRuns !== 'function') return;
    const busyRun = () => (runner.activeRuns() || []).find((r) => !r.dry_run && (r.execution_mode || 'local') === 'child_session');
    let busy = busyRun();
    if (!busy) return;
    const deadline = nowFn() + waitMin * 60 * 1000;
    const prevLabel = exec.current_step_label;
    exec.waiting_for = `子会话忙碌：等待「${busy.flow_name || busy.run_id}」结束`;
    exec.current_step_label = `${prevLabel || ''}（${exec.waiting_for}…）`;
    emitUpdate();
    try {
      while (busy && !signal?.aborted) {
        if (nowFn() > deadline) {
          throw new Error(`等待子会话空闲超时（${waitMin} 分钟）：「${busy.flow_name || busy.run_id}」仍在运行`);
        }
        await cancellableSleep(childSessionBusyPollMs, signal);
        busy = busyRun();
      }
    } finally {
      delete exec.waiting_for;
      exec.current_step_label = prevLabel;
      emitUpdate();
    }
  }

  async function runSingleFlowOnce(step, exec, signal, { dryRun, executionMode, item, attempt }) {
    if (signal.aborted || closed) return { status: 'stopped' };
    const startOpts = { dryRun, executionMode, inputMode: item.input_mode, expectedRevision: item.flow_revision };
    if (step.use_custom_options !== false && Object.keys(step.options || {}).length) {
      startOpts.options = { ...step.options };
    }
    let policy = exec.policy;
    const busyWaitMin = Number(childSessionManager?.getConfig?.()?.busyWaitMinutes ?? 240);
    const waitsForChild = !dryRun && executionMode === 'child_session' && policy.conflict_policy === 'fail' && busyWaitMin > 0;
    if (waitsForChild) {
      try {
        await waitForChildSessionFree(exec, signal, busyWaitMin);
      } catch (e) {
        return { status: 'failed', error: e.message, dispatch: 'rejected', conflict: true };
      }
      if (signal.aborted || closed) return { status: 'stopped' };
      // A finished run leaves activeRuns() before its cleanup gives up the child session.
      policy = { conflict_policy: 'wait', wait_limit_sec: 60 };
    }
    const launch = await startScheduled({
      start: ticket => runner.start(step.flow_id, { ...startOpts, signal: ticket }),
      policy, signal, sleep: cancellableSleep,
      onWait: result => {
        exec.waiting_for = result?.error || '';
        exec.waiting_until = result?.until || null;
        emitStepUpdate(exec);
      },
    });
    if (launch.status) {
      const status = waitsForChild && launch.status === 'skipped' ? 'failed' : launch.status;
      return { ...launch, status, dispatch: 'rejected', conflict: true };
    }
    const started = launch.started;
    const runId = started?.run_id || '';
    if (!runId) throw new Error('任务流未返回运行 ID');
    exec.current_run_id = runId;
    const offAbort = signal.onAbort(() => {
      exec.stopping = Promise.resolve(runner.stop(runId)).catch(() => false);
    });
    try {
      try { attempt.accepted(runId); }
      catch (e) { signal.abort(); await exec.stopping; throw e; }
      emitStepUpdate(exec);
      const finished = await runner.waitRun?.(runId);
      const status = finished?.status;
      const acceptance = finished?.acceptance?.status || 'unchecked';
      const pending = acceptance === 'pending';
      const failed = acceptance === 'failed';
      const known = ['success', 'stopped', 'error', 'failed'].includes(status);
      return {
        run_id: runId, execution_status: status || 'unknown', acceptance,
        status: signal.aborted || status === 'stopped' ? 'stopped'
          : !known || pending ? 'unknown' : failed ? 'failed' : status,
        error: finished?.error || (pending ? '目标仍需人工验收' : failed ? '目标验收未通过' : !known ? '未取得运行回执' : ''),
      };
    } finally {
      offAbort();
      if (exec.current_run_id === runId) exec.current_run_id = '';
    }
  }


  async function executePostAction(task, execSummary, visited, depth, signal) {
    const pa = normalizePostAction(task.post_action);
    if (pa.type === 'none') return '';
    if (closed || signal?.aborted || execSummary.status === 'stopped') return '';
    if (pa.only_on_success && execSummary.status !== 'success') {
      return `skipped(${pa.type}:not_all_success)`;
    }

    // A preview may notify the local UI, but never invokes a system, network or queue action.
    if (execSummary.dry_run) {
      execSummary.post_action_preview = pa;
      if (pa.type !== 'notify') return '';
    }
    if (pa.type === 'notify') {
      const preview = Boolean(execSummary.dry_run);
      const title = `${preview ? '试运行 · ' : ''}自动任务完成：${task.name}`;
      const msg = pa.notify_message || `状态 ${execSummary.status} · 成功 ${execSummary.succeeded_steps}/${execSummary.total_steps} 步 · 耗时 ${Math.round(execSummary.duration_ms / 1000)}s`;
      const level = execSummary.status === 'success' ? 'success' : 'warn';
      broadcast({ type: 'notify', title, message: msg, level, preview });
      if (!preview && notificationService) {
        const result = await notificationService.send(title, msg, { level, signal });
        if (result?.ok === false) return 'error:' + (result.error || '通知发送失败');
      }
      return 'notify';
    }

    if (pa.type === 'run_auto_task') {
      if (!pa.next_auto_task_id || !tasks.has(pa.next_auto_task_id)) {
        return 'error:next_task_not_found';
      }
      if (visited.has(pa.next_auto_task_id) || depth >= MAX_CALL_DEPTH) {
        return 'error:cycle_detected';
      }
      // Reserve the successor in this turn so stopAll cannot miss a detached timer.
      try {
        await startExecution(pa.next_auto_task_id, {
          source: 'post_action', _visited: visited, _depth: depth + 1, _parentSignal: signal,
        });
      } catch (e) {
        return 'error:' + (e.message || String(e));
      }
      return `run_auto_task:${pa.next_auto_task_id}`;
    }

    if (pa.type === 'close_app') {
      broadcast({ type: 'notify', title: '自动任务完成', message: `「${task.name}」执行完毕，即将退出应用`, level: 'info' });
      if (typeof onCloseApp === 'function') {
        await cancellableSleep(300, signal);
        if (closed || signal.aborted) return '';
        await onCloseApp();
      } else {
        const res = await systemActionImpl('close_app', { task_id: task.id, task_name: task.name });
        if (res?.ok !== true) return 'error:' + (res?.error || '未确认应用退出');
      }
      return 'close_app';
    }

    if (pa.type === 'shutdown') {
      const sec = pa.countdown_sec || 60;
      const now = nowFn();
      const res = await systemActionImpl('shutdown', { countdown_sec: sec, task_id: task.id, task_name: task.name });
      if (res?.ok === true) {
        pendingShutdown = {
          scheduled_at: now,
          execute_at: now + sec * 1000,
          countdown_sec: sec,
          task_id: task.id,
          task_name: task.name,
        };
        broadcast({
          type: 'notify',
          title: '系统即将自动关机',
          message: `自动任务「${task.name}」已完成，系统将在 ${sec} 秒后关机，可在自动任务页面点击「取消关机」`,
          level: 'warn',
        });
        emitUpdate();
      }
      return res?.ok !== true ? `error:${res?.error || 'shutdown_failed'}` : `shutdown(${sec}s)`;
    }

    if (pa.type === 'sleep' || pa.type === 'hibernate' || pa.type === 'lock') {
      const res = await systemActionImpl(pa.type, { task_id: task.id, task_name: task.name });
      return res?.ok !== true ? `error:${res?.error || pa.type}` : pa.type;
    }

    return '';
  }

  async function executeTaskInternal(taskId, {
    source = 'manual',
    dryRun = false,
    executionMode = '',
    profile = '',
    ignoreCheckpoint = false,
    visited = new Set(),
    depth = 0,
    parentSignal = null,
    onStarted = null,
    resumePlanId = '', decisions = [], expectedFingerprint = '', inheritedPolicy = null,
  } = {}) {
    const live = tasks.get(taskId);
    // Keep the accepted plan stable. UI edits apply to the next invocation only.
    const rawSnapshot = live && structuredClone({ ...live, history: [], state: undefined });
    if (closed) throw new Error('自动任务管理器已关闭');
    if (!rawSnapshot) throw new Error(`自动任务不存在: ${taskId}`);
    const { task, profile: resolvedProfile } = resolveTaskWithProfile(rawSnapshot, profile);
    if (visited.has(taskId)) {
      throw new Error(`检测到自动任务循环调用：${task.name} (${taskId})`);
    }
    if (depth > MAX_CALL_DEPTH) {
      throw new Error(`自动任务嵌套深度超过上限 (${MAX_CALL_DEPTH})`);
    }
    if (activeExecutions.has(taskId)) {
      throw new Error(`自动任务「${task.name}」已在运行中`);
    }

    const overrideTaskMode = TASK_EXECUTION_MODES.has(executionMode) ? executionMode : '';
    const baseTaskMode = overrideTaskMode || (TASK_EXECUTION_MODES.has(task.execution_mode) ? task.execution_mode : 'local');
    const syncPlan = inspectExecutionPlanSync(task, overrideTaskMode);
    const nextVisited = new Set(visited);
    nextVisited.add(taskId);
    const signal = createAbortSignal();
    let offParent = null;
    if (parentSignal?.onAbort) {
      offParent = parentSignal.onAbort(() => signal.abort());
    }

    const startedAt = nowFn();
    const exec = {
      exec_id: uid('atexec'),
      task_id: task.id,
      task_name: task.name,
      profile_id: resolvedProfile?.id || '',
      profile_name: resolvedProfile?.name || '',
      trigger_source: source,
      policy: inheritedPolicy || (['schedule', 'startup'].includes(source) ? conflictSettings(task) : { conflict_policy: 'fail' }),
      execution_mode: syncPlan.effective_execution_mode,
      status: 'starting',
      started_at: startedAt,
      current_step_index: 0,
      total_steps: task.steps.length,
      current_step_label: '',
      current_run_id: '',
      signal,
      step_results: task.steps.map((s, idx) => ({
        step_id: s.id,
        type: s.type,
        flow_id: s.flow_id,
        auto_task_id: s.auto_task_id,
        attempts: [],
        label: s.label || s.flow_name || s.auto_task_name || (s.type === 'delay' ? `等待 ${s.delay_seconds} 秒` : s.flow_id || s.auto_task_id || '步骤'),
        execution_mode: syncPlan.step_modes[idx] || (s.type === 'delay' ? 'delay' : 'local'),
        status: s.enabled === false ? 'skipped' : 'pending',
        duration_ms: 0,
        run_id: '',
        error: '',
      })),
    };

    activeExecutions.set(taskId, exec);
    // Own the task from the first asynchronous lookup through all post actions.
    try {
      const plan = await untilAborted(buildPlan(task, overrideTaskMode, { signal, ancestors: [...visited] }), signal);
      if (!signal.aborted && expectedFingerprint && expectedFingerprint !== plan.fingerprint) {
        throw new Error('子队列目标或配置已改变，请重新预演');
      }
      const choices = signal.aborted ? null : resolveDecisions(plan, resumePlanId, decisions);
      if (!signal.aborted && task.table_batch) {
        validateTableTask(task);
        if (plan.items.some(item => item.flow_revision !== task.table_batch.flow_revision)) {
          throw new Error('表格绑定的流程版本已变更，请重新预览表格后再创建队列');
        }
        if (!dryRun && !choices && live.state.execution_progress) {
          throw new Error('表格已有实跑记录，请打开执行清单核实后补跑。若要重做全部行，请先明确重置进度');
        }
      }
      if (!signal.aborted && !dryRun && !choices) {
        const guarded = plan.items.some(row => row.needs_decision && (
          row.status === 'unknown' || row.repeat_count > 1 || row.type === 'auto_task' || row.acceptance !== 'unchecked'
        ));
        if ((plan.stale && (live.state.execution_progress?.incomplete || (task.checkpoint.enabled && !ignoreCheckpoint)))
            || (plan.can_resume && !plan.needs_review && plan.items.some(row => row.status === 'success' && (row.repeat_count > 1 || row.acceptance === 'passed')))
            || (plan.needs_review && guarded)) {
          throw new Error('存在待核实的执行结果或配置变更，请先打开执行清单预演并核实，避免重复操作');
        }
      }

      if (!signal.aborted && plan?.invalid.length) {
        throw new Error(`自动任务「${task.name}」中有配置为子会话运行的步骤不支持子会话（${plan.invalid.join('、')}），请将这些步骤改为「本机运行」或关闭子会话模式`);
      }
      exec.execution_mode = plan?.usesLocal && plan?.usesChild ? 'mixed'
        : plan?.usesChild ? 'child_session' : plan?.usesLocal ? 'local' : syncPlan.effective_execution_mode;
      if (!signal.aborted && plan?.usesChild && !dryRun && !childSessionManager) throw new Error('子会话管理器不可用，未启动任务');
      if (!signal.aborted && plan?.usesChild && !dryRun && childSessionManager?.getConfig?.()?.autoConnectOnRun === false) {
        const ping = await untilAborted(childSessionManager.ping().catch(() => null), signal);
        if (!signal.aborted && !ping?.connected) throw new Error('Windows 子会话代理未连接且已关闭自动连接');
      }
      return await runReserved(live, task, exec, { dryRun, plan, choices, baseTaskMode, overrideTaskMode, ignoreCheckpoint, nextVisited, depth, onStarted });
    } finally {
      offParent?.();
      if (persistence.error && tasks.get(taskId)?.state.last_status === 'running') {
        tasks.get(taskId).state.last_status = 'error';
        tasks.get(taskId).state.last_error = persistence.error;
      }
      if (activeExecutions.get(taskId) === exec) activeExecutions.delete(taskId);
      emitUpdate();
    }
  }

  async function runReserved(live, task, exec, { dryRun, plan, choices, baseTaskMode, overrideTaskMode, ignoreCheckpoint, nextVisited, depth, onStarted }) {
    const { signal, started_at: startedAt, trigger_source: source, execution_mode: effExecutionMode } = exec;
    const cpCfg = normalizeCheckpoint(task.checkpoint);
    const useDailyCheckpoint = Boolean(cpCfg.enabled && !ignoreCheckpoint && !dryRun);
    const activeCycleKey = cycleKeyFor(startedAt, cpCfg.reset_hour);
    if (!live.state.daily_checkpoint) {
      live.state.daily_checkpoint = { cycle_key: '', completed_step_ids: [] };
    }
    if (useDailyCheckpoint && live.state.daily_checkpoint.cycle_key !== activeCycleKey) {
      live.state.daily_checkpoint = { cycle_key: activeCycleKey, completed_step_ids: [] };
    }
    const alreadyDoneSet = new Set(
      useDailyCheckpoint && live.state.daily_checkpoint.cycle_key === activeCycleKey
        ? live.state.daily_checkpoint.completed_step_ids
        : [],
    );

    if (choices && (activeCycleKey !== plan.cycle_key || cycleKeyFor(nowFn(), cpCfg.reset_hour) !== plan.cycle_key)) {
      throw new Error('已跨周期，请重新预演');
    }
    const progress = startProgress({ live, exec, plan, choices, daily: useDailyCheckpoint, dryRun, save, nowFn });
    if (!dryRun && plan) live.state.execution_progress = progress.ledger;
    exec.status = signal.aborted ? 'stopping' : 'running';
    live.state.last_run_at = startedAt;
    live.state.last_status = 'running';
    live.state.last_error = '';
    save();
    emitUpdate();

    if (!signal.aborted) onStarted?.({ accepted: true, started: true, status: 'running', task_id: task.id, exec_id: exec.exec_id, execution_mode: effExecutionMode, dry_run: dryRun });
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    let rejected = '';
    let fatalError = '';

    for (let i = 0; i < task.steps.length; i += 1) {
      const step = task.steps[i];
      const resRec = exec.step_results[i];
      if (signal.aborted) {
        resRec.status = 'skipped';
        skipped += 1;
        continue;
      }
      if (step.enabled === false) {
        resRec.status = 'skipped';
        skipped += 1;
        continue;
      }
      if (useDailyCheckpoint && step.type !== 'delay' && alreadyDoneSet.has(step.id)) {
        resRec.status = 'skipped';
        resRec.skipped_reason = 'daily_checkpoint';
        skipped += 1;
        emitUpdate();
        continue;
      }

      const rows = progress.groups.get(step.id);
      if (!rows?.length) throw new Error('队列步骤缺少计划 ' + step.id);
      if (progress.continuing && (choices || step.type !== 'delay') && rows.every(item => ['success', 'confirmed'].includes(item.status))) {
        resRec.status = 'skipped';
        resRec.skipped_reason = 'already_completed';
        skipped++;
        continue;
      }
      exec.current_step_index = i;
      exec.current_step_label = resRec.label;
      resRec.status = 'running';
      emitStepUpdate(exec);

      const stepStart = nowFn();
      if (step.delay_before_sec > 0) {
        await cancellableSleep(step.delay_before_sec * 1000, signal);
        if (signal.aborted) {
          resRec.status = 'stopped';
          resRec.duration_ms = nowFn() - stepStart;
          break;
        }
      }

      let stepOk = true;
      let stepErr = '';
      let lastRunId = '';
      const repeats = Math.max(1, step.repeat_count || 1);

      for (let rep = 0; rep < repeats; rep += 1) {
        if (signal.aborted) {
          stepOk = false;
          stepErr = '任务队列已手动停止';
          break;
        }

        const item = rows[rep];
        if (progress.skip(item, resRec)) continue;
        const maxAttempts = choices ? 1 : item.max_attempts;
        let attemptOk = false;
        let attemptErr = '';
        for (let attemptNo = 1; attemptNo <= maxAttempts && !signal.aborted; attemptNo++) {
          if (choices && cycleKeyFor(nowFn(), cpCfg.reset_hour) !== plan.cycle_key) {
            attemptErr = '补跑已跨周期，停止派发';
            break;
          }
          resRec.execution_mode = item.execution_mode;
          exec.current_step_label = resRec.label + (repeats > 1 ? ' · ' + (rep + 1) + '/' + repeats : '');
          const attempt = progress.open(item, resRec, attemptNo);
          let outcome;
          try {
            if (step.type === 'delay') {
              await cancellableSleep(step.delay_seconds * 1000, signal);
              outcome = { status: signal.aborted ? 'stopped' : 'success', dispatch: 'none' };
            } else if (step.type === 'flow') {
              if (item.execution_mode === 'child_session' && !dryRun) {
                const ping = await untilAborted(childSessionManager.ping().catch(() => null), signal);
                const canConnect = childSessionManager.getConfig?.()?.autoConnectOnRun !== false && childSessionManager.ensureConnected;
                if (!signal.aborted && canConnect) {
                  if (!ping?.connected) {
                    exec.current_step_label = resRec.label + '（正在自动连接子会话…）';
                    emitStepUpdate(exec);
                  }
                  // Needed even when the agent answers: it can be alive inside a disconnected session.
                  await untilAborted(childSessionManager.ensureConnected({ timeoutMs: 32000 }), signal);
                  exec.current_step_label = resRec.label;
                } else if (!signal.aborted && !ping?.connected) {
                  throw new Error('Windows 子会话代理未连接');
                }
              }
              outcome = await runSingleFlowOnce(step, exec, signal, { dryRun, executionMode: item.execution_mode, item, attempt });
            } else {
              const sub = await executeTaskInternal(step.auto_task_id, {
                source: 'parent_task', dryRun, visited: nextVisited, depth: depth + 1, parentSignal: signal,
                executionMode: subTaskMode(step, overrideTaskMode, baseTaskMode),
                expectedFingerprint: item.child_fingerprint,
                inheritedPolicy: exec.policy,
                onStarted: subRun => attempt.accepted(subRun.exec_id),
              });
              outcome = { status: sub.status, error: sub.error, child_exec_id: sub.exec_id, conflict: sub.conflict };
            }
          } catch (error) {
            if (persistence.error) throw error;
            outcome = { status: 'unknown', error: error.message || String(error) };
          }
          if (outcome.status === 'stopped') signal.abort();
          if (outcome.conflict) rejected = outcome.conflict === true ? outcome.status : outcome.conflict;
          const unknown = signal.aborted || outcome.status === 'unknown';
          attemptOk = outcome.status === 'success' && !unknown;
          attemptErr = attemptOk ? '' : outcome.error || (unknown ? '停止或未收到回执，请核实结果' : '步骤执行失败');
          const { status, ...details } = outcome;
          attempt.finish(attemptOk ? 'success' : unknown ? 'unknown' : details.dispatch === 'rejected' ? 'skipped' : 'error', { ...details, error: attemptErr });
          lastRunId = resRec.attempts.at(-1).run_id || lastRunId;
          if (attemptOk || unknown || rejected || step.type === 'auto_task' || outcome.acceptance === 'failed') break;
          if (attemptNo < maxAttempts) await cancellableSleep(1000, signal);
        }


        if (!attemptOk) {
          stepOk = false;
          stepErr = attemptErr || '步骤执行失败';
          break;
        }
      }

      resRec.duration_ms = nowFn() - stepStart;
      resRec.run_id = lastRunId;

      if (signal.aborted) {
        resRec.status = 'stopped';
        resRec.error = stepErr || '已手动停止';
        emitUpdate();
        break;
      }

      if (stepOk) {
        resRec.status = 'success';
        succeeded += 1;
        if (useDailyCheckpoint && step.type !== 'delay') {
          alreadyDoneSet.add(step.id);
          live.state.daily_checkpoint = {
            cycle_key: activeCycleKey,
            completed_step_ids: [...alreadyDoneSet],
          };
          save();
        }
        if (step.delay_after_sec > 0) {
          await cancellableSleep(step.delay_after_sec * 1000, signal);
        }
      } else {
        resRec.status = rejected === 'skipped' ? 'skipped' : 'error';
        resRec.error = stepErr;
        if (resRec.status === 'skipped') skipped += 1;
        else failed += 1;
        if (rejected || step.on_error === 'stop' || choices || resRec.attempts.at(-1)?.status === 'unknown') {
          fatalError = stepErr;
          // Mark remaining steps as skipped
          for (let j = i + 1; j < exec.step_results.length; j += 1) {
            if (exec.step_results[j].status === 'pending') {
              exec.step_results[j].status = 'skipped';
              skipped += 1;
            }
          }
          emitUpdate();
          break;
        }
      }
      emitStepUpdate(exec);
    }

    if (signal.aborted) {
      for (const step of exec.step_results) {
        if (step.status === 'pending') { step.status = 'skipped'; skipped++; }
      }
    }
    const finishedAt = nowFn();
    const finalStatus = signal.aborted
      ? 'stopped'
      : rejected === 'skipped' ? (succeeded || failed ? 'partial' : 'skipped')
      : (failed === 0 ? 'success' : (succeeded > 0 ? 'partial' : 'error'));
    const finalError = signal.aborted
      ? '用户手动停止了自动任务'
      : (fatalError || (failed > 0 ? `${failed} 个步骤执行失败` : ''));

    const record = {
      exec_id: exec.exec_id,
      profile_id: exec.profile_id || '',
      profile_name: exec.profile_name || '',
      cycle_key: activeCycleKey,
      fingerprint: plan?.fingerprint || '',
      resume_of: choices ? plan.previous_exec_id : '',
      trigger_source: source,
      execution_mode: effExecutionMode,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: Math.max(0, finishedAt - startedAt),
      status: finalStatus,
      conflict: rejected,
      total_steps: task.steps.length,
      succeeded_steps: succeeded,
      failed_steps: failed,
      skipped_steps: skipped,
      dry_run: Boolean(dryRun),
      post_action_preview: null,
      post_action_executed: '',
      error: finalError,
      steps: exec.step_results.map((s) => ({ ...s })),
    };

    // Execute post-action only for top-level invocation (or if explicitly run)
    const unconfirmed = record.steps.some(s => s.attempts.at(-1)?.status === 'unknown');
    if (!dryRun && plan) {
      progress.ledger.incomplete = finalStatus !== 'success';
      progress.commit();
    }
    if (depth === 0 && !choices && !unconfirmed && !rejected) {
      try {
        record.post_action_executed = await executePostAction(task, record, nextVisited, depth, signal);
      } catch (error) {
        record.post_action_executed = 'error:' + (error?.message || String(error));
      }
      if (!signal.aborted && record.post_action_executed.startsWith('error:')) {
        const message = '收尾失败：' + record.post_action_executed.slice(6);
        record.status = 'error';
        record.error = [record.error, message].filter(Boolean).join(' · ');
        broadcast({ type: 'notify', title: task.name, level: 'error', message });
      }
    }

    if (signal.aborted) {
      record.status = 'stopped';
      record.error = '用户手动停止了自动任务';
    }
    record.finished_at = nowFn();
    record.duration_ms = Math.max(0, record.finished_at - startedAt);
    live.state.last_finished_at = record.finished_at;
    live.state.last_status = record.status;
    live.state.last_error = record.error;
    live.history = [record, ...(live.history || [])].slice(0, MAX_HISTORY);

    rearm(live, task, source, record.finished_at);
    save();
    emitUpdate();
    return record;
  }

  // A preflight rejection consumes its own trigger without stranding later ones.
  function rearm(live, task, source, finishedAt) {
    if ((source === 'schedule' || source === 'startup') && !live.state.next_run_at
      && JSON.stringify(live.trigger) === JSON.stringify(task.trigger)) {
      const tr = live.trigger;
      if (tr.type === 'on_startup' || tr.type === 'after_startup') {
        live.state.next_run_at = null;
      } else if (tr.type === 'delay_once' || tr.type === 'once_at') {
        live.enabled = false;
        live.state.next_run_at = null;
      } else if (tr.type === 'interval' || tr.type === 'daily') {
        if (tr.max_runs > 0 && live.state.run_count >= tr.max_runs) {
          live.enabled = false;
          live.state.next_run_at = null;
        } else if (live.enabled) {
          live.state.next_run_at = computeNextRunAt(live, finishedAt, { appStartedAt });
        }
      }
    }
  }

  // Completion is always observed, even when the HTTP/MCP caller only waits for admission.
  function startExecution(id, opts = {}) {
    return new Promise((resolve, reject) => {
      let started = false;
      const completion = runNow(id, { ...opts, _onStarted: result => { started = true; resolve(result); } });
      completion.then(record => {
        if (!started) reject(new Error(record.error || '启动已取消'));
      }, error => {
        if (!started) return reject(error);
        if (!persistence.error) broadcast({ type: 'notify', title: '自动任务异常结束', level: 'error', message: error?.message || String(error) });
      });
    });
  }

  async function launch(id, opts = {}) {
    if (opts?.plan_only || opts?.planOnly || opts?.wait) {
      const record = await runNow(id, opts);
      if (record.plan_only) return record;
      return { accepted: true, started: true, completed: true, status: record.status, task_id: id, exec_id: record.exec_id, execution_mode: record.execution_mode, record };
    }
    return startExecution(id, opts);
  }

  async function runNow(id, opts = {}) {
    const { source, _onStarted, _visited, _depth, _parentSignal, ...external } = opts;
    const parsed = parseTaskRunOptions(external);
    if (parsed.plan_only) return preview(id, parsed);

    const task = tasks.get(id);
    if (!task) throw new Error(`自动任务不存在: ${id}`);
    if (activeExecutions.has(id)) throw new Error(`自动任务「${task.name}」已在运行中`);
    const rawOverride = parsed.execution_mode || '';
    if (rawOverride && !TASK_EXECUTION_MODES.has(rawOverride)) throw new Error('无效的 execution_mode: ' + rawOverride);
    const overrideMode = rawOverride;
    const reqProfile = String(parsed.profile || '').trim();
    const plan = inspectExecutionPlanSync(task, overrideMode, new Set(), new Map(), reqProfile);
    if (plan.invalid_child_session_steps.length > 0) {
      throw new Error(`自动任务「${task.name}」包含不支持子会话的任务流（${plan.invalid_child_session_steps.join('、')}），请将对应步骤设为「本机运行」或使用本机运行模式`);
    }
    const p = executeTaskInternal(id, {
      source: source || 'manual',
      dryRun: parsed.dry_run === true,
      executionMode: overrideMode,
      profile: reqProfile,
      ignoreCheckpoint: parsed.ignore_checkpoint === true,
      resumePlanId: parsed.resume_plan_id,
      decisions: parsed.decisions,
      visited: _visited || new Set(),
      depth: _depth || 0,
      parentSignal: _parentSignal || null,
      onStarted: _onStarted,

    });
    return p;
  }

  async function stop(id) {
    const exec = activeExecutions.get(id);
    if (!exec) return false;
    exec.status = 'stopping';
    exec.signal.abort();
    if (exec.stopping) await exec.stopping;
    emitUpdate();
    return true;
  }

  async function stopAll() {
    const ids = [...activeExecutions.keys()];
    await Promise.all(ids.map((id) => stop(id)));
    return ids.length;
  }

  async function cancelSystemShutdown() {
    const scheduled = pendingShutdown;
    let res;
    try {
      res = await systemActionImpl('cancel_shutdown', {});
    } catch (e) {
      res = { ok: false, error: e.message || String(e) };
    }
    if (res?.ok !== true) {
      const error = res?.error || res?.reason || '系统未确认取消关机，请核实倒计时并重试';
      if (scheduled && pendingShutdown === scheduled) scheduled.cancel_error = error;
      broadcast({ type: 'notify', title: '取消自动关机失败', message: error, level: 'error' });
      emitUpdate();
      return { ok: false, error };
    }
    if (pendingShutdown === scheduled) pendingShutdown = null;
    broadcast({ type: 'notify', title: '已取消自动关机', message: '系统关机倒计时已取消', level: 'info' });
    emitUpdate();
    return res;
  }

  function tick() {
    if (closed || persistence.error) return;
    const now = nowFn();
    for (const task of tasks.values()) {
      if (!task.enabled) continue;
      if (activeExecutions.has(task.id)) continue;
      const nextAt = task.state.next_run_at;
      if (!nextAt || nextAt > now) continue;

      // Consume this trigger slot immediately to prevent double-firing
      task.state.next_run_at = null;
      task.state.run_count = (task.state.run_count || 0) + 1;
      const source = (task.trigger.type === 'on_startup' || task.trigger.type === 'after_startup')
        ? 'startup'
        : 'schedule';
      save();
      const trigger = task.trigger;
      void executeTaskInternal(task.id, { source }).catch((e) => {
        if (persistence.error) return;
        task.state.last_status = 'error';
        task.state.last_error = e?.message || String(e);
        rearm(task, { trigger }, source, nowFn());
        try { save(); } catch { return; } // persistence reports the failure and suspends ticks
        emitUpdate();
      });
    }
  }

  function fireStartupTriggers() {
    if (closed || persistence.error) return;
    const now = nowFn();
    let changed = false;
    for (const task of tasks.values()) {
      if (!task.enabled) continue;
      if (task.trigger.type === 'on_startup' || task.trigger.type === 'after_startup') {
        task.state.next_run_at = computeNextRunAt(task, now, { appStartedAt, isBoot: true });
        changed = true;
      }
    }
    if (changed) {
      save();
      emitUpdate();
    }
  }

  function shutdown() {
    closed = true;
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    for (const exec of activeExecutions.values()) {
      exec.signal.abort();
    }
    activeExecutions.clear();
  }

  load();
  const persistence = createSchedulePersistence({
    file: filePath, label: '自动任务', broadcast, loadError,
    snapshot: () => ({ format: FORMAT_STORE, version: SCHEMA_VERSION, updated_at: nowFn(), tasks: [...tasks.values()] }),
    restore: doc => {
      const previous = new Map(tasks);
      tasks.clear();
      for (const item of doc.tasks) {
        // Keep live task references valid if an unrelated edit rolls back.
        const task = Object.assign(previous.get(item.id) || {}, item);
        if (!activeExecutions.has(item.id) && task.state.last_status === 'running') task.state.last_status = 'stopped';
        tasks.set(item.id, task);
      }
    },
  });
  function scheduled(callback) {
    try { callback(); }
    catch (e) {
      if (!persistence.error) broadcast({ type: 'notify', title: '自动任务调度失败', level: 'error', message: e.message });
    }
  }
  if (autoStartTick) {
    tickTimer = setInterval(() => scheduled(tick), Math.max(200, tickMs));
    tickTimer.unref?.();
    startupTimer = setTimeout(() => scheduled(fireStartupTriggers), 500);
    startupTimer.unref?.();
  }

  return {
    list,
    get,
    getSnapshot,
    getActiveExecutions,
    getPendingShutdown,
    create,
    update,
    remove,
    duplicate,
    collectTaskTree,
    exportTask,
    importTask,
    importBatch,
    reloadAfterImport() {
      if (activeExecutions.size) throw new Error('自动任务运行中，无法载入新版本');
      const doc = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : [];
      const loaded = (Array.isArray(doc) ? doc : doc.tasks).map(raw => {
        const next = normalizeTask(raw, nowFn());
        const current = tasks.get(next.id);
        // Boot recalculation may have replaced an expired disk deadline only in memory.
        if (next.enabled && current?.enabled && JSON.stringify(next.trigger) === JSON.stringify(current.trigger)) {
          next.state.next_run_at = current.state.next_run_at;
        }
        return next;
      });
      persistence.adopt({ tasks: loaded });
    },
    runNow,
    launch,
    preview,
    schedulePreview,
    tableBatch: args => tableBatch({ args, storage, runner, get, create }),
    resetCheckpoint,
    setActiveProfile,
    stop,
    stopAll,
    cancelSystemShutdown,
    tick,
    fireStartupTriggers,
    shutdown,
  };
}

module.exports = {
  FORMAT_STORE,
  FORMAT_SINGLE,
  SCHEMA_VERSION,
  normalizeTask,
  normalizeProfile,
  normalizeProfiles,
  resolveTaskWithProfile,
  normalizeStep,
  normalizeTrigger,
  normalizePostAction,
  computeNextRunAt,
  createAutoTaskManager,
};
