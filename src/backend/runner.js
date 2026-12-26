'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { exec, spawn } = require('node:child_process');
const winhelper = require('../engine/winhelper');
const visionBackend = require('../engine/vision-backend');
const cdp = require('../engine/cdp');
const { loadApCatalog } = require('../shared/ap-catalog');
const { ocrPng, ocrFile, ocrShm, getOcrStatus, ocrAvailable, shutdown: ocrShutdown } = require('../engine/ocr');
const { Executor, RunRuntime } = require('../engine/executor');
const { safeValue, renderTemplate } = require('../shared/util');
const { isExpr, exprSource, evaluate } = require('../shared/expr');
const { effectiveOptions, effectiveParams, splitOverrides } = require('../shared/options');
const { createMockCaptureBackend } = require('../engine/mock-capture');
const { computeCoordScale, toPhysicalPoint, toLogicalPoint, toPhysicalRegion, toLogicalOcrLines } = require('../engine/coord-space');
const { buildScanChecks, scaleScanResults } = require('../engine/scan-utils');
const { createGridBoard } = require('../engine/ui-grid-board');
const { runScriptBody } = require('../engine/sandbox');
const { StopRun } = require('../engine/primitives');
const { resolveProbeWindow } = require('./probe-window');

const IMMEDIATE_EVENT_TYPES = new Set(['run_started', 'run_finished', 'paused', 'resumed', 'queued']);
const COALESCE_EVENT_TYPES = new Set(['node_enter', 'node_exit', 'edge']);

function createRunner({ storage, configStore, llm, broadcast, sidecarStore = null, notificationService = null, childSessionManager = null, uiGraphStore = null }) {
  const runs = new Map();
  let activeRunId = null;
  let runCounter = 0;
  const eventListeners = new Set();
  let reviewHandler = null;
  let schedulerRef = null;
  let sidecarRef = sidecarStore || null;
  let notificationsRef = notificationService || null;
  let childSessionRef = childSessionManager || null;
  let uiGraphRef = uiGraphStore || null;
  let customHotkeyHandler = null;
  let shuttingDown = false;
  let keepAwakeActive = false;
  let idleTrimTimer = null;
  // Keep up to 10 recent captures during an active run (strictly under winhelper's MaxCaptureCount=12 / 128MB cap)
  // so scripts holding a beforeCap across multi-slot OCR probes before regionDiff never hit premature eviction,
  // while releaseRunCaptures() still releases 100% of captures as soon as the run finishes.
  const MAX_RUN_RECENT_CAPTURES = 10;
  // Remember original window client dimensions for downscaled cap_*.jpg files (bounded LRU <= 128)
  const captureOriginalSizes = new Map();
  function rememberCaptureOriginalSize(name, origW, origH, encW = 0, encH = 0) {
    const base = path.basename(String(name || ''));
    const ow = Math.round(Number(origW) || 0);
    const oh = Math.round(Number(origH) || 0);
    if (!base || !(ow > 0) || !(oh > 0)) return;
    if (captureOriginalSizes.size >= 128) {
      const oldest = captureOriginalSizes.keys().next().value;
      if (oldest) captureOriginalSizes.delete(oldest);
    }
    captureOriginalSizes.set(base, {
      width: ow,
      height: oh,
      encodedWidth: Math.round(Number(encW) || 0) || ow,
      encodedHeight: Math.round(Number(encH) || 0) || oh,
    });
  }

  // Template & source image cache tracking per winhelper process lifecycle
  let sentTemplateKeys = new Set();
  let sentSourceKeys = new Set();
  let lastHelperRestart = winhelper.restartCount();

  function trackRunCapture(run, capId) {
    const id = Number(capId || 0);
    if (!run || id <= 0) return;
    run.lastCaptureId = id;
    if (run.mockCapture || !Array.isArray(run.recentCaptureIds)) return;
    if (run.recentCaptureIds[run.recentCaptureIds.length - 1] !== id) {
      run.recentCaptureIds.push(id);
    }
    while (run.recentCaptureIds.length > MAX_RUN_RECENT_CAPTURES) {
      const oldId = run.recentCaptureIds.shift();
      if (oldId > 0 && oldId !== run.lastCaptureId) {
        void winhelper.call('release_capture', { captureId: oldId }, 2000).catch(() => {});
      }
    }
  }

  function releaseRunCaptures(run) {
    if (!run) return;
    const ids = new Set();
    if (Array.isArray(run.recentCaptureIds)) {
      for (const cid of run.recentCaptureIds) {
        if (Number(cid) > 0) ids.add(Number(cid));
      }
      run.recentCaptureIds.length = 0;
    }
    if (Number(run.lastCaptureId) > 0) ids.add(Number(run.lastCaptureId));
    run.lastCaptureId = 0;
    if (run.mockCapture || shuttingDown) return;
    for (const cid of ids) {
      void winhelper.call('release_capture', { captureId: cid }, 2000).catch(() => {});
    }
  }

  function cancelIdleMemoryTrim() {
    if (idleTrimTimer) {
      clearTimeout(idleTrimTimer);
      idleTrimTimer = null;
    }
  }

  async function trimMemory(opts = {}) {
    if (shuttingDown) return { ok: false, skipped: true };
    const clearCaches = Boolean(opts.clearCaches);
    const keepCaptures = Math.max(0, Number(opts.keepCaptures || 0));
    const releaseCaptureDevices = opts.releaseCaptureDevices !== false;
    const helperRes = await winhelper.call('trim_memory', {
      keepCaptures,
      clearCaches,
      clearFftCache: opts.clearFftCache !== false,
      releaseCaptureDevices,
      compactLoh: opts.compactLoh !== false,
      trimWorkingSet: opts.trimWorkingSet !== false,
    }, 8000).catch((e) => ({ ok: false, error: e?.message || String(e) }));
    if (clearCaches) {
      sentTemplateKeys = new Set();
      sentSourceKeys = new Set();
    }
    const proRes = visionBackend.isProRunning()
      ? await visionBackend.trimProMemory({
        clearCaches,
        unloadModels: Boolean(opts.unloadModels),
        compactLoh: opts.compactLoh !== false,
        trimWorkingSet: opts.trimWorkingSet !== false,
      }).catch((e) => ({ ok: false, error: e?.message || String(e) }))
      : { ok: true, skipped: true, running: false };
    return { ok: true, winhelper: helperRes, visionpro: proRes };
  }

  function scheduleIdleMemoryTrim(delayMs = 2500) {
    cancelIdleMemoryTrim();
    if (shuttingDown) return;
    idleTrimTimer = setTimeout(() => {
      idleTrimTimer = null;
      if (shuttingDown) return;
      if (activeRunObjects().length > 0) return;
      void trimMemory({ keepCaptures: 0, clearCaches: false, clearFftCache: true, releaseCaptureDevices: true });
    }, Math.max(200, Number(delayMs) || 2500));
    idleTrimTimer.unref?.();
  }

  function syncTemplateCache() {
    const cur = winhelper.restartCount();
    if (cur !== lastHelperRestart) {
      sentTemplateKeys = new Set();
      sentSourceKeys = new Set();
      lastHelperRestart = cur;
    }
  }

  function resolveUserDataBase() {
    const baseDir = storage.DATA_DIR || path.resolve(storage.FLOWS_DIR, '..');
    return { baseDir: path.resolve(baseDir), userDir: path.resolve(baseDir, 'user-data') };
  }

  function resolveWritableUserPath(relPath) {
    const { userDir } = resolveUserDataBase();
    let cleaned = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (cleaned.toLowerCase().startsWith('user-data/')) cleaned = cleaned.slice('user-data/'.length);
    if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
      throw new Error(`非法数据文件路径: ${relPath}`);
    }
    const full = path.resolve(userDir, cleaned);
    if (full !== userDir && !full.startsWith(userDir + path.sep)) {
      throw new Error(`路径越界: ${relPath}`);
    }
    return { full, rel: `user-data/${cleaned}`, userDir };
  }

  function persistRunArtifacts(run) {
    try {
      const { baseDir } = resolveUserDataBase();
      const dir = path.join(baseDir, 'runs', run.record.run_id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'artifacts.json'), JSON.stringify({
        run_id: run.record.run_id,
        flow_id: run.record.flow_id,
        flow_name: run.record.flow_name,
        updated_at: Date.now(),
        artifacts: run.artifacts,
      }, null, 2), 'utf8');
    } catch { /* ignore persistence failure */ }
  }

  function persistRunReport(run) {
    if (!run || !run.record) return;
    try {
      const { baseDir } = resolveUserDataBase();
      const dir = path.join(baseDir, 'runs', run.record.run_id);
      fs.mkdirSync(dir, { recursive: true });
      const logs = (Array.isArray(run.logRing) && run.logRing.length > 0)
        ? run.logRing.slice(-500)
        : (run.history || [])
          .filter((h) => h && (h.type === 'log' || h.message || h.type === 'node_error'))
          .slice(-500)
          .map((h) => ({
            ts: Number(h.ts || Date.now()),
            level: String(h.level || (h.type === 'node_error' ? 'error' : 'info')),
            message: String(h.message || h.error || ''),
            node_id: h.node_id || null,
            title: h.title || '',
          }));
      const keyLogs = Array.isArray(run.keyLogRing) ? run.keyLogRing.slice(-150) : [];
      const vars = run.record.variables && typeof run.record.variables === 'object' ? run.record.variables : {};
      const reportConfig = (vars.__report_config__ && typeof vars.__report_config__ === 'object')
        ? vars.__report_config__
        : (run.record.report_config || null);
      const durationMs = run.record.finished_at && run.record.started_at
        ? Math.max(0, run.record.finished_at - run.record.started_at)
        : 0;
      fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
        version: 1,
        run_id: run.record.run_id,
        flow_id: run.record.flow_id,
        flow_name: run.record.flow_name,
        project: run.record.project || 'global',
        flow_kind: run.record.flow_kind || 'sub',
        status: run.record.status,
        dry_run: Boolean(run.record.dry_run),
        execution_mode: run.record.execution_mode || 'local',
        started_at: run.record.started_at,
        finished_at: run.record.finished_at,
        duration_ms: durationMs,
        steps: run.record.steps || 0,
        error: run.record.error || null,
        warnings: run.record.warnings || [],
        variables: vars,
        report_config: reportConfig,
        logs,
        key_logs: keyLogs,
        artifacts: run.artifacts || [],
      }, null, 2), 'utf8');
    } catch { /* ignore persistence failure */ }
  }

  // Event batching queue (50 ms)
  let eventQueue = [];
  let flushTimer = null;

  function flushEvents() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!eventQueue.length) return;
    let batch = eventQueue;
    eventQueue = [];

    if (batch.length > 300) {
      const kept = [];
      const latestNodeEvent = new Map();
      for (const ev of batch) {
        if (COALESCE_EVENT_TYPES.has(ev.type)) {
          const key = `${ev.type}:${ev.node_id || ev.source || ''}`;
          latestNodeEvent.set(key, ev);
        } else {
          kept.push(ev);
        }
      }
      batch = [...kept, ...latestNodeEvent.values()];
    }

    broadcast({ type: 'events', events: batch });
  }

  function queueBroadcastEvent(event) {
    eventQueue.push(event);
    if (IMMEDIATE_EVENT_TYPES.has(event.type)) {
      flushEvents();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(flushEvents, 50);
      flushTimer.unref?.();
    }
  }

  function initStats(startedAt) {
    return {
      nodes: {},
      steps_per_sec: 0,
      step_timestamps: [],
      captures: 0,
      capture_total_ms: 0,
      capture_avg_ms: 0,
      last_progress_at: startedAt,
      var_changed_at: {},
      trail: [],
      current_node: null,
      current_title: '',
      current_entered_at: null,
      current_exec_flow_id: null,
      last_window_title: '',
      error_timestamps: [],
      occluded_penetrations: 0,
      script_metrics: {
        ocr: { calls: 0, ms: 0 },
        scan: { calls: 0, ms: 0 },
        sleep: { calls: 0, ms: 0 },
        input: { calls: 0, ms: 0 },
        subflow: { calls: 0, ms: 0 },
        other: { calls: 0, ms: 0 },
        phases: {},
      },
    };
  }

  function publicStats(st) {
    if (!st) return null;
    const now = Date.now();
    while (st.step_timestamps.length && now - st.step_timestamps[0] > 1000) {
      st.step_timestamps.shift();
    }
    st.steps_per_sec = st.step_timestamps.length;
    return {
      nodes: st.nodes,
      steps_per_sec: st.steps_per_sec,
      captures: st.captures,
      capture_avg_ms: st.captures > 0 ? Math.round((st.capture_total_ms / st.captures) * 10) / 10 : 0,
      last_progress_at: st.last_progress_at,
      var_changed_at: st.var_changed_at,
      trail: st.trail,
      current_node: st.current_node,
      current_title: st.current_title,
      current_entered_at: st.current_entered_at,
      current_exec_flow_id: st.current_exec_flow_id,
      last_window_title: st.last_window_title,
      error_timestamps: st.error_timestamps,
      occluded_penetrations: st.occluded_penetrations || 0,
    };
  }

  function recordCaptureTiming(run, ms) {
    if (!run || !run.stats) return;
    run.stats.captures += 1;
    run.stats.capture_total_ms += Math.max(0, Number(ms) || 0);
    run.stats.capture_avg_ms = Math.round((run.stats.capture_total_ms / run.stats.captures) * 10) / 10;
  }

  function publicRun(record) {
    if (!record) return null;
    return {
      run_id: record.run_id,
      flow_id: record.flow_id,
      flow_name: record.flow_name,
      project: record.project || 'global',
      flow_kind: record.flow_kind || 'sub',
      status: record.status,
      dry_run: record.dry_run,
      started_at: record.started_at,
      finished_at: record.finished_at,
      steps: record.steps,
      error: record.error,
      current_node: record.current_node,
      title: record.title,
      warnings: record.warnings || [],
      variables: record.variables || {},
      options: record.options || {},
      params: record.params || {},
      execution_mode: record.execution_mode || 'local',
      input_mode: record.input_mode || 'foreground',
      occlusion_policy: record.occlusion_policy || 'penetrate_msg',
      target_window: record.target_window || '',
      artifacts_count: record.artifacts_count || 0,
    };
  }

  function activeRunObjects() {
    const out = [];
    for (const run of runs.values()) {
      if (['running', 'paused', 'stopping'].includes(run.record.status)) out.push(run);
    }
    out.sort((a, b) => a.record.started_at - b.record.started_at);
    return out;
  }

  function activeRuns() {
    return activeRunObjects().map((r) => publicRun(r.record));
  }

  function listRuns(limit = 20) {
    const arr = [...runs.values()].map((r) => publicRun(r.record));
    arr.sort((a, b) => b.started_at - a.started_at);
    return arr.slice(0, limit);
  }

  function currentRun() {
    const actives = activeRunObjects();
    if (actives.length) return actives[actives.length - 1];
    if (activeRunId && runs.has(activeRunId)) return runs.get(activeRunId);
    let latest = null;
    for (const run of runs.values()) {
      if (!latest || run.record.started_at > latest.record.started_at) latest = run;
    }
    return latest;
  }

  function activeSummary() {
    const r = currentRun();
    return r ? publicRun(r.record) : null;
  }

  function getStats(runId = '') {
    const run = runId ? runs.get(runId) : currentRun();
    if (!run) return null;
    return publicStats(run.stats);
  }

  function getRun(runId = '') {
    const run = runId ? runs.get(runId) : currentRun();
    if (!run) return null;
    return {
      ...publicRun(run.record),
      stats: publicStats(run.stats),
      artifacts: run.artifacts || [],
      history: run.history.slice(-300),
      recent_logs: Array.isArray(run.logRing) ? run.logRing.slice(-100) : [],
      key_logs: Array.isArray(run.keyLogRing) ? run.keyLogRing.slice(-60) : [],
    };
  }

  function getArtifacts(runId = '') {
    const run = runId ? runs.get(runId) : currentRun();
    if (run) return run.artifacts || [];
    if (runId) {
      const { baseDir } = resolveUserDataBase();
      const fp = path.join(baseDir, 'runs', String(runId).replace(/[^A-Za-z0-9_.-]/g, ''), 'artifacts.json');
      if (fs.existsSync(fp)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (Array.isArray(parsed?.artifacts)) return parsed.artifacts;
        } catch { /* ignore */ }
      }
    }
    return [];
  }

  function onEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    eventListeners.add(listener);
    return () => eventListeners.delete(listener);
  }

  function stopStatsTimer(run) {
    if (run && run.statsTimer) {
      clearInterval(run.statsTimer);
      run.statsTimer = null;
    }
  }

  function emitEvent(run, event) {
    const rec = run.record;
    const st = run.stats;
    const now = Date.now();

    // Lightweight realtime/script liveness heartbeat (GAP-47 / GAP-66): refresh progress without history/SSE spam
    if (event.type === 'heartbeat') {
      st.last_progress_at = now;
      return;
    }

    // GAP-66: Lightweight MeoScript SDK per-API & phase performance telemetry + activity heartbeat
    if (event.type === 'script_metric') {
      st.last_progress_at = now;
      if (!st.script_metrics) {
        st.script_metrics = {
          ocr: { calls: 0, ms: 0 },
          scan: { calls: 0, ms: 0 },
          sleep: { calls: 0, ms: 0 },
          input: { calls: 0, ms: 0 },
          subflow: { calls: 0, ms: 0 },
          other: { calls: 0, ms: 0 },
          phases: {},
        };
      }
      const dur = Math.max(0, Number(event.ms) || 0);
      if (event.phase) {
        const pName = String(event.phase);
        if (!st.script_metrics.phases[pName]) {
          st.script_metrics.phases[pName] = { calls: 0, total_ms: 0, max_ms: 0 };
        }
        st.script_metrics.phases[pName].calls += 1;
        st.script_metrics.phases[pName].total_ms += dur;
        if (dur > st.script_metrics.phases[pName].max_ms) st.script_metrics.phases[pName].max_ms = dur;
      } else {
        const cat = String(event.category || 'other');
        const bucket = st.script_metrics[cat] || st.script_metrics.other;
        bucket.calls += 1;
        bucket.ms += dur;
      }
      return;
    }

    if (event.type === 'run_started') {
      rec.status = 'running';
      rec.flow_name = event.flow_name || rec.flow_name;
      rec.dry_run = !!event.dry_run;
      if (event.target && event.target !== '当前前台窗口') {
        st.last_window_title = event.target;
      }
    } else if (event.type === 'node_enter') {
      rec.current_node = event.node_id;
      rec.title = event.title || '';
      st.current_node = event.node_id;
      st.current_title = event.title || '';
      st.current_entered_at = now;
      st.current_exec_flow_id = event.exec_flow_id || rec.flow_id;
    } else if (event.type === 'node_exit') {
      if (run.runtime) rec.steps = run.runtime.steps;
      st.last_progress_at = now;
      st.step_timestamps.push(now);
      while (st.step_timestamps.length && now - st.step_timestamps[0] > 1000) {
        st.step_timestamps.shift();
      }
      st.steps_per_sec = st.step_timestamps.length;

      const nid = event.node_id;
      if (nid) {
        const execFid = event.exec_flow_id || rec.flow_id;
        const nType = String(event.node_type || '');
        const nTitle = String(event.title || '');
        if (!st.nodes[nid]) {
          st.nodes[nid] = {
            node_id: nid,
            title: nTitle,
            node_type: nType,
            exec_flow_id: execFid,
            visits: 0,
            errors: 0,
            timeouts: 0,
            total_ms: 0,
            max_ms: 0,
          };
        }
        const ns = st.nodes[nid];
        if (nTitle && !ns.title) ns.title = nTitle;
        if (nType && !ns.node_type) ns.node_type = nType;
        if (execFid && !ns.exec_flow_id) ns.exec_flow_id = execFid;
        const dur = Math.max(0, Number(event.duration_ms) || 0);
        ns.visits += 1;
        ns.total_ms += dur;
        if (dur > ns.max_ms) ns.max_ms = dur;
        if (event.port === 'timeout') ns.timeouts = (ns.timeouts || 0) + 1;
        if (event.error || event.port === 'failed') {
          ns.errors += 1;
          ns.last_error = String(event.error || 'failed').slice(0, 240);
          st.error_timestamps.push(now);
          if (st.error_timestamps.length > 200) st.error_timestamps.splice(0, 50);
        }
      }
      st.trail.push({
        node_id: event.node_id,
        title: event.title || '',
        port: event.port || '',
        ms: Math.max(0, Number(event.duration_ms) || 0),
        exec_flow_id: event.exec_flow_id || rec.flow_id,
        ts: now,
      });
      if (st.trail.length > 200) st.trail.splice(0, st.trail.length - 200);
    } else if (event.type === 'variable') {
      rec.variables = { ...(rec.variables || {}), [event.name]: safeValue(event.value) };
      st.var_changed_at[event.name] = now;
    } else if (event.type === 'run_finished') {
      rec.status = event.status;
      rec.finished_at = now;
      rec.error = event.error || null;
      rec.steps = event.steps ?? rec.steps;
      rec.current_node = null;
      st.current_node = null;
      st.current_entered_at = null;
      stopStatsTimer(run);
      if (activeRunId === event.run_id) activeRunId = null;
    }

    // GAP-92: Maintain dedicated log rings independent of noisy node_enter/node_exit/edge history
    if (event.type === 'log' || event.type === 'node_error') {
      const logLevel = String(event.level || (event.type === 'node_error' ? 'error' : 'info'));
      const logEntry = {
        ts: Number(event.ts || now / 1000),
        level: logLevel,
        message: String(event.message || event.error || ''),
        node_id: event.node_id || null,
        title: event.title || '',
      };
      if (!Array.isArray(run.logRing)) run.logRing = [];
      run.logRing.push(logEntry);
      if (run.logRing.length > 500) run.logRing.splice(0, run.logRing.length - 500);
      if (logLevel === 'warn' || logLevel === 'error' || logLevel === 'success' || event.type === 'node_error') {
        if (!Array.isArray(run.keyLogRing)) run.keyLogRing = [];
        run.keyLogRing.push(logEntry);
        if (run.keyLogRing.length > 150) run.keyLogRing.splice(0, run.keyLogRing.length - 150);
        if (event.node_id && st.nodes[event.node_id] && (logLevel === 'warn' || logLevel === 'error' || event.type === 'node_error')) {
          st.nodes[event.node_id].last_error = logEntry.message.slice(0, 240);
        }
      }
    }

    run.history.push(event);
    if (run.history.length > 2000) run.history.splice(0, 500);
    queueBroadcastEvent(event);

    for (const fn of eventListeners) {
      try { fn(event, run); } catch { /* ignore */ }
    }
  }

  async function ensureChildBridgeForRun(run) {
    if (run.childBridge) return run.childBridge;
    if (!childSessionRef) {
      throw new Error('引擎未初始化 Windows 子会话管理器，无法切换至子会话模式');
    }
    const activeList = activeRunObjects().filter((r) => !r.record.dry_run && r !== run);
    const csOther = activeList.find((r) => Boolean(r.childBridge) || (r.record.execution_mode || 'local') === 'child_session');
    if (csOther) {
      throw new Error(`Windows 子会话内已有任务「${csOther.record.flow_name}」正在运行（同一时刻子会话仅支持串行执行一个任务）`);
    }
    const pingRes = await childSessionRef.ping().catch(() => ({ connected: false }));
    const csCfg = childSessionRef.getConfig?.() || {};
    if (csCfg.autoConnectOnRun !== false && typeof childSessionRef.ensureConnected === 'function') {
      if (!pingRes?.connected) {
        emitEvent(run, { type: 'log', level: 'info', message: '检测到跨会话协作需要子会话，正在自动连接 Windows 子会话…' });
      }
      // Needed even when the agent answers: it can be alive inside a disconnected session, where capture
      // and input fail. ensureConnected() re-attaches it, and returns at once when already attached.
      await childSessionRef.ensureConnected({ timeoutMs: 22000 });
    } else if (!pingRes?.connected) {
      throw new Error('Windows 子会话代理未连接，请先前往「子会话」页面检测环境并连接子会话');
    }
    run.childBridge = childSessionRef.createBridge();
    if (typeof childSessionRef.notifyRunStarted === 'function') {
      childSessionRef.notifyRunStarted();
    }
    if (!run.childHeartbeatTimer && !run.record.dry_run) {
      run.childHeartbeatTimer = setInterval(() => {
        if (!['running', 'paused'].includes(run.record.status)) {
          if (run.childHeartbeatTimer) { clearInterval(run.childHeartbeatTimer); run.childHeartbeatTimer = null; }
          return;
        }
        void run.childBridge?.ping?.().catch(() => {});
      }, 900);
      run.childHeartbeatTimer.unref?.();
    }
    return run.childBridge;
  }

  function makeHost(run) {
    let cs = (run.activeSessionMode || run.record.execution_mode) === 'child_session'
      ? (run.childBridge || null)
      : null;
    return {
      async ensureSessionMode(targetMode = 'local') {
        const mode = String(targetMode || 'local').trim().toLowerCase() === 'child_session'
          ? 'child_session'
          : 'local';
        if (mode === 'child_session') {
          if (!run.record.dry_run) {
            await ensureChildBridgeForRun(run);
          }
          cs = run.childBridge || null;
        } else {
          cs = null;
        }
        run.activeSessionMode = mode;
        return { ok: true, mode };
      },
      emit(event) {
        emitEvent(run, event);
      },
      async findWindow(titleOrOpts, minWidth = 0, minHeight = 0) {
        const q = (titleOrOpts && typeof titleOrOpts === 'object')
          ? {
            title: String(titleOrOpts.title || ''),
            minWidth: Number(titleOrOpts.minWidth ?? minWidth) || 0,
            minHeight: Number(titleOrOpts.minHeight ?? minHeight) || 0,
            ...(titleOrOpts.hwnd ? { hwnd: Number(titleOrOpts.hwnd) } : {}),
            ...(titleOrOpts.class_name ? { class_name: String(titleOrOpts.class_name) } : {}),
            ...(titleOrOpts.process_name ? { process_name: String(titleOrOpts.process_name) } : {}),
            ...(titleOrOpts.exact_title ? { exact_title: true } : {}),
          }
          : {
            title: titleOrOpts || '',
            minWidth: Number(minWidth) || 0,
            minHeight: Number(minHeight) || 0,
          };
        const res = cs
          ? await cs.findWindow(q)
          : await winhelper.call('find_window', q);
        if (res && res.title) {
          run.stats.last_window_title = res.title;
          run.record.target_window = res.title;
        }
        if (res && res.hwnd && !run.record.dry_run) {
          const nextKey = cs ? `child:hwnd:${res.hwnd}` : `hwnd:${res.hwnd}`;
          for (const other of activeRunObjects()) {
            if (other !== run && !other.record.dry_run && other.resourceKey === nextKey) {
              throw new Error(`目标窗口「${res.title}」正由并行任务「${other.record.flow_name}」操控中`);
            }
          }
          if (!cs) run.resourceKey = nextKey;
        }
        return res;
      },
      async windowInfo(hwnd) {
        const res = cs ? await cs.windowInfo(hwnd) : await winhelper.call('window_info', { hwnd });
        if (res && res.title) run.stats.last_window_title = res.title;
        return res;
      },
      async focusWindow(hwnd) {
        if (cs) return cs.focusWindow(hwnd);
        const res = await winhelper.call('focus_window', { hwnd });
        return !!res.ok;
      },
      async resizeWindow(hwnd, clientWidth, clientHeight, restore = true, noActivate = false) {
        if (cs) return cs.resizeWindow(hwnd, clientWidth, clientHeight, restore, !!noActivate);
        return winhelper.call('resize_window', { hwnd, clientWidth, clientHeight, restore, noActivate: !!noActivate });
      },
      async sendToBack(hwnd) {
        if (cs) return cs.sendToBack(hwnd);
        try {
          const r = await winhelper.call('send_to_back', { hwnd });
          return !!r?.ok;
        } catch {
          return false;
        }
      },
      async captureClient(hwnd, mode, region = '') {
        const t0 = Date.now();
        try {
          if (run.mockCapture) {
            const mres = await run.mockCapture.capture(true);
            recordCaptureTiming(run, Date.now() - t0);
            if (mres && mres.captureId) run.lastCaptureId = mres.captureId;
            return mres;
          }
          const cfgSettings = configStore.getSettings?.() || {};
          let effMode = String(mode || cfgSettings.capture_mode || 'auto');
          // Inside an isolated Windows Child Session, foreground desktop is unobstructed;
          // upgrade 'background' and default 'auto' to 'fast_screen' (DXGI -> fast DIBSection, 1-5ms)
          // instead of slow PrintWindow (20-45ms) that also risks DX12/Vulkan black frames.
          if (cs && (effMode === 'background' || effMode === 'auto')) effMode = 'fast_screen';
          const hdrToSdr = Boolean(cfgSettings.hdr_to_sdr || effMode === 'wgc_hdr' || effMode === 'hdr');
          const params = { hwnd, mode: effMode, hdrToSdr };
          if (region) params.region = region;
          const res = cs
            ? await cs.capture(params)
            : await winhelper.call('capture_client', params, 30000);
          recordCaptureTiming(run, Date.now() - t0);
          if (res && res.title) run.stats.last_window_title = res.title;
          if (res && res.captureId) trackRunCapture(run, res.captureId);
          return res;
        } catch (e) {
          // Report why: callers only see a null capture.
          emitEvent(run, { type: 'log', level: 'warn', message: `截屏失败（${cs ? 'child_session' : 'local'} · hwnd=${hwnd}）：${e?.message || e}` });
          return null;
        }
      },
      async captureFull(hwnd, mode) {
        const t0 = Date.now();
        try {
          const res = cs
            ? await cs.captureFull({ hwnd, mode: mode || 'auto' })
            : await winhelper.call('capture_full', { hwnd, mode: mode || 'auto' }, 30000);
          recordCaptureTiming(run, Date.now() - t0);
          return res;
        } catch {
          return null;
        }
      },
      async scan(params = {}) {
        syncTemplateCache();
        const t0 = Date.now();
        let scanParams = params;
        let ephemeralCsCapId = 0;
        if (cs && !params.captureId) {
          const cap = await this.captureClient(params.hwnd || 0, params.mode || 'auto');
          if (!cap || !cap.captureId) throw new Error('子会话截屏失败，无法执行画面检测');
          scanParams = { ...params, captureId: cap.captureId, hwnd: 0 };
          if (params.ephemeral !== false) ephemeralCsCapId = cap.captureId;
        }
        const origChecks = Array.isArray(scanParams.checks) ? scanParams.checks : [];
        const strippedChecks = origChecks.map((c) => {
          if (c && c.kind === 'template' && c.templateKey && sentTemplateKeys.has(c.templateKey)) {
            const copy = { ...c };
            delete copy.image;
            return copy;
          }
          return c;
        });
        // In child-session mode the frame is scanned by the host's winhelper, whose cursor_state would
        // report the console session's cursor. Evaluate those checks inside the child session instead.
        const childCursorChecks = (cs && typeof cs.cursorState === 'function')
          ? origChecks.filter((c) => c && c.kind === 'cursor_state' && c.id)
          : [];
        const overrideChildCursor = async (res) => {
          if (!childCursorChecks.length || !res || typeof res !== 'object') return res;
          res.results = res.results && typeof res.results === 'object' ? res.results : {};
          for (const c of childCursorChecks) {
            try {
              const r = await cs.cursorState({ ...c, hwnd: Number(params.hwnd || c.hwnd || 0) });
              if (r && r.ok !== false) res.results[c.id] = r;
            } catch { /* keep the host result */ }
          }
          return res;
        };
        try {
          const res = await overrideChildCursor(await winhelper.call('scan', { ...scanParams, checks: strippedChecks }, 30000));
          for (const c of origChecks) {
            if (c && c.kind === 'template' && c.templateKey && c.image) {
              sentTemplateKeys.add(c.templateKey);
            }
          }
          recordCaptureTiming(run, res?.capture_ms ?? (Date.now() - t0));
          return res;
        } catch (e) {
          if (String(e?.message || '').includes('template_not_cached')) {
            for (const c of origChecks) {
              if (c && c.templateKey) sentTemplateKeys.delete(c.templateKey);
            }
            const res = await overrideChildCursor(await winhelper.call('scan', { ...scanParams, checks: origChecks }, 30000));
            for (const c of origChecks) {
              if (c && c.kind === 'template' && c.templateKey && c.image) {
                sentTemplateKeys.add(c.templateKey);
              }
            }
            recordCaptureTiming(run, res?.capture_ms ?? (Date.now() - t0));
            return res;
          }
          throw e;
        } finally {
          if (ephemeralCsCapId > 0) {
            void winhelper.call('release_capture', { captureId: ephemeralCsCapId }, 2000).catch(() => {});
          }
        }
      },
      async encodeCapture(captureId, region, maxWidth, format, quality) {
        const res = await winhelper.call('encode', {
          captureId,
          region: region || '',
          maxWidth: maxWidth || 0,
          format: format || 'png',
          quality: quality || 90,
        }, 30000);
        return { data: res.png, width: res.width, height: res.height };
      },
      async saveCapture(base64, name) {
        const saved = await storage.saveCaptureBase64(base64, name || '');
        return { ok: true, ...saved };
      },
      async readAsset(name) {
        return storage.readAsset(name);
      },
      async loadFlow(flowId) {
        return storage.loadFlow(flowId);
      },
      hasAi(providerId = '') {
        const p = configStore.getProvider(providerId);
        return llm.providerReady(p);
      },
      async llm(messages, opts = {}) {
        const p = configStore.getProvider(opts.providerId || '');
        return llm.chat(p, messages, opts.tools || null, {
          temperature: opts.temperature,
          maxTokens: opts.maxTokens,
        });
      },
      async requestReview(payload = {}) {
        if (typeof reviewHandler !== 'function') {
          return { ok: false, error: 'AI 监督服务未就绪' };
        }
        return reviewHandler({
          run_id: run.record.run_id,
          flow_id: run.record.flow_id,
          source: 'node',
          ...payload,
        });
      },
      async ocrPng(base64, region, opts = null) {
        const cfgSettings = configStore.getSettings?.() || {};
        const extra = (opts && typeof opts === 'object') ? opts : {};
        return ocrPng(base64, region, extra.lang || '', {
          backend: cfgSettings.ocr_backend || 'auto',
          modelDir: cfgSettings.ocr_model_dir || '',
          accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
          visionProPath: cfgSettings.vision_pro_path || '',
          vlm: cfgSettings.ocr_vlm || null,
          profile: extra.profile || 'auto',
          prompt: extra.prompt || '',
          strictProfile: Boolean(extra.strictProfile),
        });
      },
      async saveOcrCrop(captureId, region = '', scale = 0, pad = undefined, outPath = '', preprocessOpts = null) {
        const params = { captureId, region: region || '', scale: Number(scale) || 0 };
        if (pad !== undefined && pad !== null && pad !== '') params.pad = Number(pad);
        if (outPath) params.outPath = outPath;
        if (preprocessOpts && typeof preprocessOpts === 'object') {
          if (preprocessOpts.preprocess) params.preprocess = String(preprocessOpts.preprocess);
          if (preprocessOpts.invert) params.invert = true;
          if (Number(preprocessOpts.contrast) > 0) params.contrast = Number(preprocessOpts.contrast);
        }
        return winhelper.call('save_ocr_crop', params, 30000);
      },
      async ocrCapture(captureId, region = '', scale = 0, pad = undefined, lang = '', preprocessOpts = null) {
        const cfgSettings = configStore.getSettings?.() || {};
        const pp = (preprocessOpts && typeof preprocessOpts === 'object') ? preprocessOpts : {};
        const reqProfile = String(pp.profile || 'auto').trim().toLowerCase();
        const ocrBackend = String(cfgSettings.ocr_backend || 'auto').trim().toLowerCase();

        // GAP-95: Zero-copy Shared Memory path for local ONNX OCR (avoids temp PNG encode/disk I/O)
        if (!cs && ocrBackend !== 'winrt' && reqProfile !== 'vlm' && visionBackend.isProAvailable(cfgSettings.vision_pro_path || '')) {
          try {
            const shm = await winhelper.call('export_capture_shm', {
              captureId: Number(captureId) || 0,
              region: String(region || ''),
              slot: 'ocr',
            }, 8000);
            if (shm && shm.ok && shm.shmName) {
              const regParts = String(region || '').split(/[,;\s]+/).map(Number).filter(Number.isFinite);
              const ox = regParts.length === 4 ? Math.round(regParts[0]) : 0;
              const oy = regParts.length === 4 ? Math.round(regParts[1]) : 0;
              const effScale = Number(scale) > 0 ? Number(scale) : (regParts.length === 4 && Math.min(shm.width, shm.height) < 60 ? 2 : 1);
              const effPad = (pad !== undefined && pad !== null && pad !== '') ? Number(pad) : (regParts.length === 4 ? 8 : 0);
              const shmRes = await ocrShm(shm.shmName, {
                offsetX: ox,
                offsetY: oy,
                scale: effScale,
                pad: effPad,
                lang: lang || '',
                backend: ocrBackend,
                modelDir: cfgSettings.ocr_model_dir || '',
                accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
                visionProPath: cfgSettings.vision_pro_path || '',
                profile: reqProfile,
                strictProfile: Boolean(pp.strictProfile),
                preprocess: pp.preprocess || '',
                invert: Boolean(pp.invert),
                contrast: Number(pp.contrast) || 0,
              });
              if (shmRes && shmRes.ok) return shmRes;
              if (shmRes && !shmRes.skipped && pp.strictProfile) return shmRes;
            }
          } catch { /* fall through cleanly to disk crop + ocrFile */ }
        }

        const cropRes = await this.saveOcrCrop(captureId, region, scale, pad, '', pp);
        return ocrFile(cropRes.path, {
          offsetX: cropRes.offsetX,
          offsetY: cropRes.offsetY,
          scale: cropRes.scale,
          pad: cropRes.pad,
          lang: lang || '',
          keepFile: false,
          backend: ocrBackend,
          modelDir: cfgSettings.ocr_model_dir || '',
          accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
          visionProPath: cfgSettings.vision_pro_path || '',
          vlm: cfgSettings.ocr_vlm || null,
          profile: reqProfile,
          prompt: pp.prompt || '',
          strictProfile: Boolean(pp.strictProfile),
        });
      },
      async detectGameViewport(captureId) {
        return winhelper.call('detect_game_viewport', { captureId }, 10000);
      },
      async click(x, y, button, double, hold, meta = null) {
        const params = { button, double, hold };
        if (x !== null && y !== null) { params.x = x; params.y = y; }
        if (meta && meta.hwnd) params.hwnd = meta.hwnd;
        if (meta && meta.clientX !== undefined) params.clientX = meta.clientX;
        if (meta && meta.clientY !== undefined) params.clientY = meta.clientY;
        if (meta && meta.occlusionPolicy) params.occlusionPolicy = meta.occlusionPolicy;
        if (meta && meta.restoreBackground) params.restoreBackground = true;
        if (meta && meta.moveDuration) params.moveDuration = meta.moveDuration;
        if (meta && meta.curve) params.curve = true;
        if (meta && meta.hoverSteps) params.hoverSteps = meta.hoverSteps;
        if (meta && meta.fast) params.fast = true;
        if (meta && meta.settleMs !== undefined && meta.settleMs >= 0) params.settleMs = meta.settleMs;
        if (meta && meta.doubleGapMs > 0) params.doubleGapMs = meta.doubleGapMs;
        const res = cs ? await cs.click(x, y, params) : await winhelper.call('click', params);
        if (res && res.penetrated) {
          run.stats.occluded_penetrations = (run.stats.occluded_penetrations || 0) + 1;
          emitEvent(run, {
            type: 'log',
            level: 'info',
            message: `检测到上方遮挡窗口${res.occluder ? `「${res.occluder}」` : ''}，已自动穿透投递到目标窗口`,
          });
        }
        return res;
      },
      async mouseMove(x, y, duration, opts = null) {
        const params = { x, y, duration };
        if (opts && opts.curve) params.curve = true;
        if (cs) return cs.mouseMove(x, y, duration, opts || {});
        return winhelper.call('mouse_move', params);
      },
      async mouseRelative(dx, dy, opts = null) {
        const params = {
          dx: Math.round(Number(dx) || 0),
          dy: Math.round(Number(dy) || 0),
          duration: Math.max(0, Number(opts?.duration) || 0),
          steps: Math.max(0, Math.round(Number(opts?.steps) || 0)),
        };
        if (cs) return cs.moveRelative(params.dx, params.dy, { duration: params.duration, steps: params.steps });
        return winhelper.call('mouse_relative', params);
      },
      async mouseButton(button = 'left', mode = 'tap', opts = null) {
        const params = {
          button: String(button || 'left'),
          mode: String(mode || 'tap'),
          hold: Math.max(0, Number(opts?.hold ?? 0.035)),
        };
        if (opts && opts.x !== null && opts.x !== undefined && opts.y !== null && opts.y !== undefined) {
          params.x = Math.round(Number(opts.x));
          params.y = Math.round(Number(opts.y));
        }
        if (cs && typeof cs.mouseButton === 'function') return cs.mouseButton(params.button, params.mode, params);
        return winhelper.call('mouse_button', params);
      },
      async flashSpikeReset(slot = '') {
        return winhelper.call('flash_spike_reset', { slot: String(slot || '') }, 5000);
      },
      async roiDiffReset(slot = '') {
        return winhelper.call('roi_diff_reset', { slot: String(slot || '') }, 5000);
      },
      async cursorState(opts = {}) {
        if (cs && typeof cs.cursorState === 'function') return cs.cursorState(opts || {});
        return winhelper.call('cursor_state', opts || {}, 4000);
      },
      async audioStart(opts = {}) {
        return winhelper.call('audio_start', opts || {}, 8000);
      },
      async audioStop(opts = {}) {
        return winhelper.call('audio_stop', opts || {}, 6000);
      },
      async audioStatus() {
        return winhelper.call('audio_status', {}, 4000);
      },
      async audioReset(slot = '') {
        return winhelper.call('audio_reset', { slot: String(slot || '') }, 4000);
      },
      async audioRegisterTemplate(opts = {}) {
        return winhelper.call('audio_register_template', opts || {}, 8000);
      },
      async audioCheck(method, opts = {}) {
        return winhelper.call(String(method || 'audio_rms_spike'), opts || {}, 5000);
      },
      async drag(x1, y1, x2, y2, duration, button, meta = null) {
        const params = { x1, y1, x2, y2, duration, button };
        if (meta && meta.hwnd) params.hwnd = meta.hwnd;
        if (meta && meta.occlusionPolicy) params.occlusionPolicy = meta.occlusionPolicy;
        if (meta && meta.restoreBackground) params.restoreBackground = true;
        if (meta && meta.curve) params.curve = true;
        if (meta && meta.moveDuration) params.moveDuration = meta.moveDuration;
        if (meta && meta.holdEndMs > 0) params.holdEndMs = meta.holdEndMs;
        const res = cs ? await cs.drag(x1, y1, x2, y2, duration, button, params) : await winhelper.call('drag', params);
        if (res && res.penetrated) {
          run.stats.occluded_penetrations = (run.stats.occluded_penetrations || 0) + 1;
        }
        return res;
      },
      async bgClick(hwnd, x, y, button, double, hold, opts = null) {
        const params = { hwnd, x, y, button, double, hold, activate: true };
        if (opts && opts.hoverSteps) params.hoverSteps = opts.hoverSteps;
        if (opts && opts.fast) params.fast = true;
        if (opts && opts.settleMs !== undefined && opts.settleMs >= 0) params.settleMs = opts.settleMs;
        if (opts && opts.doubleGapMs > 0) params.doubleGapMs = opts.doubleGapMs;
        if (cs) return cs.bgClick(hwnd, x, y, button, double, hold, opts || {});
        return winhelper.call('bg_click', params);
      },
      async bgMove(hwnd, x, y, duration) {
        if (cs) return cs.bgMove(hwnd, x, y, duration);
        return winhelper.call('bg_move', { hwnd, x, y, duration });
      },
      async bgDrag(hwnd, x1, y1, x2, y2, duration, button, opts = null) {
        const params = { hwnd, x1, y1, x2, y2, duration, button };
        if (opts && opts.holdEndMs > 0) params.holdEndMs = opts.holdEndMs;
        if (cs) return cs.bgDrag(hwnd, x1, y1, x2, y2, duration, button, opts || {});
        return winhelper.call('bg_drag', params);
      },
      async bgScroll(hwnd, amount, horizontal, x, y) {
        if (cs) return cs.bgScroll(hwnd, amount, horizontal, x, y);
        const params = { hwnd, amount, horizontal };
        if (x !== null && x !== undefined && y !== null && y !== undefined) {
          params.x = Math.round(Number(x));
          params.y = Math.round(Number(y));
        }
        return winhelper.call('bg_scroll', params);
      },
      async bgKey(hwnd, key, mode, hold, times) {
        if (cs) return cs.bgKey(hwnd, key, mode, hold, times);
        return winhelper.call('bg_key', { hwnd, key, mode, hold, times });
      },
      async bgCombo(hwnd, combo, hold) {
        if (cs) return cs.bgCombo(hwnd, combo, hold);
        return winhelper.call('bg_combo', { hwnd, combo, hold });
      },
      async bgText(hwnd, text, interval) {
        if (cs) return cs.bgText(hwnd, text, interval);
        return winhelper.call('bg_text', { hwnd, text, interval });
      },
      async cdpCapture(cfg) {
        const t0 = Date.now();
        const sess = await cdp.getSession(cfg.endpoint, cfg.target, run.cdpTarget || null);
        run.cdpTarget = sess.target;
        if (sess.target?.title) {
          run.stats.last_window_title = sess.target.title;
          run.record.target_window = sess.target.title;
        }
        const shot = await sess.captureScreenshot();
        const imp = await winhelper.call('import_capture', { data: shot.data }, 30000);
        if (imp?.captureId) trackRunCapture(run, imp.captureId);
        recordCaptureTiming(run, Date.now() - t0);
        return {
          captureId: imp.captureId,
          width: imp.width,
          height: imp.height,
          client_width: imp.width,
          client_height: imp.height,
          title: sess.target?.title || '',
          cdp: true,
        };
      },
      async cdpScan(cfg, scanParams = {}) {
        const cap = await this.cdpCapture(cfg);
        try {
          return await this.scan({ ...scanParams, captureId: cap.captureId, hwnd: 0 });
        } finally {
          if (cap?.captureId && scanParams.ephemeral !== false) {
            void winhelper.call('release_capture', { captureId: cap.captureId }, 2000).catch(() => {});
          }
        }
      },
      async cdpClick(cfg, x, y, button, double, hold, opts = null) {
        const sess = await cdp.getSession(cfg.endpoint, cfg.target, run.cdpTarget || null);
        run.cdpTarget = sess.target;
        return sess.click(x, y, button, double, hold, opts || {});
      },
      async cdpMove(cfg, x, y, duration) {
        const sess = await cdp.getSession(cfg.endpoint, cfg.target, run.cdpTarget || null);
        run.cdpTarget = sess.target;
        return sess.move(x, y, duration);
      },
      async cdpDrag(cfg, x1, y1, x2, y2, duration, button, opts = null) {
        const sess = await cdp.getSession(cfg.endpoint, cfg.target, run.cdpTarget || null);
        run.cdpTarget = sess.target;
        return sess.drag(x1, y1, x2, y2, duration, button, opts || {});
      },
      async cdpScroll(cfg, amount, horizontal, x, y) {
        const sess = await cdp.getSession(cfg.endpoint, cfg.target, run.cdpTarget || null);
        run.cdpTarget = sess.target;
        return sess.scroll(amount, horizontal, x, y);
      },
      async cdpKey(cfg, key, mode, hold, times) {
        const sess = await cdp.getSession(cfg.endpoint, cfg.target, run.cdpTarget || null);
        run.cdpTarget = sess.target;
        return sess.key(key, mode, hold, times);
      },
      async cdpCombo(cfg, combo, hold) {
        const sess = await cdp.getSession(cfg.endpoint, cfg.target, run.cdpTarget || null);
        run.cdpTarget = sess.target;
        return sess.combo(combo, hold);
      },
      async cdpText(cfg, text, interval) {
        const sess = await cdp.getSession(cfg.endpoint, cfg.target, run.cdpTarget || null);
        run.cdpTarget = sess.target;
        return sess.typeText(text, interval);
      },
      async key(key, mode, hold, times, useScancode) {
        if (cs) return cs.key(key, mode, hold, times, useScancode);
        return winhelper.call('key', { key, mode, hold, times, useScancode });
      },
      async getKeyStates(keys) {
        if (cs) return cs.getKeyStates(keys);
        return winhelper.call('get_key_states', { keys: Array.isArray(keys) ? keys : [] }, 3000);
      },
      async combo(combo, hold, useScancode) {
        if (cs) return cs.combo(combo, hold, useScancode);
        return winhelper.call('combo', { combo, hold, useScancode });
      },
      async typeText(text, interval, useScancode) {
        if (cs) return cs.typeText(text, interval, useScancode);
        return winhelper.call('text', { text, interval, useScancode });
      },
      async scroll(amount, horizontal) {
        if (cs) return cs.scroll(amount, horizontal);
        return winhelper.call('scroll', { amount, horizontal });
      },
      async registerImage(params) {
        syncTemplateCache();
        const key = String(params?.key || params?.sourceKey || '').trim();
        if (!key) throw new Error('registerImage 缺少 key');
        const payload = { key };
        if (params?.dataPath) {
          const { baseDir } = resolveUserDataBase();
          const cleaned = String(params.dataPath).replace(/\\/g, '/').replace(/^\/+/, '');
          if (!cleaned || cleaned.includes('..')) throw new Error(`非法图像路径: ${params.dataPath}`);
          let full = path.resolve(baseDir, cleaned);
          if (!full.startsWith(baseDir + path.sep) || !fs.existsSync(full)) {
            const alt = path.resolve(baseDir, 'user-data', cleaned);
            if (alt.startsWith(baseDir + path.sep) && fs.existsSync(alt)) full = alt;
            else throw new Error(`找不到图像文件: ${params.dataPath}`);
          }
          payload.path = full;
        } else if (params?.path) {
          const { baseDir } = resolveUserDataBase();
          const full = path.resolve(params.path);
          if (!full.startsWith(baseDir + path.sep)) throw new Error('仅允许加载 data 目录内的图像文件');
          payload.path = full;
        } else if (params?.image) {
          payload.image = params.image;
        }
        const cfgSettings = configStore.getSettings?.() || {};
        const vOpts = {
          mode: params?.backend || cfgSettings.vision_backend || 'auto',
          customPath: cfgSettings.vision_pro_path || '',
        };
        const res = await visionBackend.registerImage(payload, vOpts);
        if (res && res.ok) sentSourceKeys.add(key);
        return res;
      },
      async hsvBlobAnalyze(params) {
        const cfgSettings = configStore.getSettings?.() || {};
        const vOpts = {
          mode: params?.backend || cfgSettings.vision_backend || 'auto',
          customPath: cfgSettings.vision_pro_path || '',
        };
        return visionBackend.hsvBlobAnalyze(params || {}, vOpts);
      },
      async featureMatch(params) {
        const cfgSettings = configStore.getSettings?.() || {};
        return visionBackend.featureMatch(params || {}, { customPath: cfgSettings.vision_pro_path || '' });
      },
      async detectOnnx(params) {
        const cfgSettings = configStore.getSettings?.() || {};
        const payload = { ...(params || {}) };
        if (payload.modelPath && !path.isAbsolute(payload.modelPath)) {
          const { baseDir } = resolveUserDataBase();
          const cleaned = String(payload.modelPath).replace(/\\/g, '/').replace(/^\/+/, '');
          if (cleaned.includes('..')) throw new Error(`非法模型路径: ${payload.modelPath}`);
          let full = path.resolve(baseDir, cleaned);
          if (!fs.existsSync(full)) {
            const alt = path.resolve(baseDir, 'user-data', cleaned);
            if (fs.existsSync(alt)) full = alt;
          }
          payload.modelPath = full;
        }
        return visionBackend.detectOnnx(payload, { customPath: cfgSettings.vision_pro_path || '' });
      },
      async visionStatus() {
        const cfgSettings = configStore.getSettings?.() || {};
        return visionBackend.getStatus({
          mode: cfgSettings.vision_backend || 'auto',
          customPath: cfgSettings.vision_pro_path || '',
        });
      },
      async forwardProbe(params) {
        const cfgSettings = configStore.getSettings?.() || {};
        return visionBackend.forwardProbe(params || {}, { customPath: cfgSettings.vision_pro_path || '' });
      },
      async forwardProbeReset(slot = '') {
        const cfgSettings = configStore.getSettings?.() || {};
        return visionBackend.forwardProbeReset(slot, { customPath: cfgSettings.vision_pro_path || '' });
      },
      async estimateGroundHeight(params) {
        const cfgSettings = configStore.getSettings?.() || {};
        return visionBackend.estimateGroundHeight(params || {}, { customPath: cfgSettings.vision_pro_path || '' });
      },
      async verticalMotionProbe(params) {
        const cfgSettings = configStore.getSettings?.() || {};
        return visionBackend.verticalMotionProbe(params || {}, { customPath: cfgSettings.vision_pro_path || '' });
      },
      async drawOverlay(params = {}) {
        run.usedOverlay = true;
        if (cs) return cs.drawOverlay(params || {}).catch(() => ({ ok: false }));
        return winhelper.call('hud_draw_overlay', params || {}, 3000).catch(() => ({ ok: false }));
      },
      async clearOverlay() {
        run.usedOverlay = false;
        if (cs) return cs.clearOverlay().catch(() => ({ ok: false }));
        return winhelper.call('hud_clear_overlay', {}, 3000).catch(() => ({ ok: false }));
      },
      async ensureForegroundUnblocked(hwnd, pt = null, opts = {}) {
        const payload = {
          hwnd: Number(hwnd || 0),
          ...(pt && pt.x !== undefined && pt.y !== undefined ? { x: Math.round(pt.x), y: Math.round(pt.y) } : {}),
          dismissDialogs: opts?.dismissDialogs !== false,
          attempts: opts?.attempts || 3,
        };
        if (cs) return cs.ensureForegroundUnblocked(payload);
        return winhelper.call('ensure_foreground_unblocked', payload, 5000);
      },
      async setKeepAwake(enabled = true) {
        return winhelper.call('set_keep_awake', { enabled: Boolean(enabled) }, 3000).catch(() => ({ ok: false }));
      },
      async cropBase64(captureId, region = '', opts = null) {
        const format = String(opts?.format || 'png').trim().toLowerCase();
        const quality = Math.max(10, Math.min(100, Number(opts?.quality) || 90));
        const maxWidth = Math.max(0, Number(opts?.maxWidth) || 0);
        const res = await winhelper.call('encode', {
          captureId: Number(captureId) || 0,
          region: String(region || ''),
          format,
          quality,
          maxWidth,
        }, 30000);
        const mime = (format === 'jpg' || format === 'jpeg') ? 'image/jpeg' : 'image/png';
        return {
          base64: res?.png || '',
          format: res?.format || format,
          mime,
          width: Number(res?.width || 0),
          height: Number(res?.height || 0),
          dataUrl: res?.png ? `data:${mime};base64,${res.png}` : '',
        };
      },
      async matchTemplate(params) {
        syncTemplateCache();
        const cfgSettings = configStore.getSettings?.() || {};
        const vOpts = {
          mode: params?.backend || cfgSettings.vision_backend || 'auto',
          customPath: cfgSettings.vision_pro_path || '',
        };
        const key = params?.templateKey;
        const payload = { ...(params || {}) };
        if (payload.sourceKey && payload.sourceImage && sentSourceKeys.has(payload.sourceKey)) {
          delete payload.sourceImage;
        }
        if (key && sentTemplateKeys.has(key) && vOpts.mode === 'builtin') {
          const stripped = { ...payload };
          delete stripped.image;
          try {
            const res = await visionBackend.matchTemplate(stripped, vOpts);
            if (payload.sourceKey && params?.sourceImage) sentSourceKeys.add(payload.sourceKey);
            return res;
          } catch (e) {
            if (!String(e?.message || '').includes('template_not_cached')) throw e;
            sentTemplateKeys.delete(key);
          }
        }
        const res = await visionBackend.matchTemplate(payload, vOpts);
        if (key && params?.image) sentTemplateKeys.add(key);
        if (payload.sourceKey && params?.sourceImage) sentSourceKeys.add(payload.sourceKey);
        return res;
      },
      async detectCardStrip(params) {
        syncTemplateCache();
        const tpls = Array.isArray(params?.templates) ? params.templates : [];
        const sentNow = [];
        const compactTpls = tpls.map((t) => {
          const k = t?.templateKey;
          if (k && sentTemplateKeys.has(k)) {
            const copy = { ...t };
            delete copy.image;
            return copy;
          }
          if (k && t?.image) sentNow.push(k);
          return t;
        });
        const payload = { ...(params || {}), templates: compactTpls };
        try {
          const res = await winhelper.call('detect_card_strip', payload, 30000);
          for (const k of sentNow) sentTemplateKeys.add(k);
          return res;
        } catch (e) {
          if (!String(e?.message || '').includes('template_not_cached')) throw e;
          for (const t of tpls) { if (t?.templateKey) sentTemplateKeys.delete(t.templateKey); }
          const res = await winhelper.call('detect_card_strip', params, 30000);
          for (const t of tpls) { if (t?.templateKey && t?.image) sentTemplateKeys.add(t.templateKey); }
          return res;
        }
      },
      async detectSlotOccupancy(params) {
        const payload = (params && typeof params === 'object') ? params : { captureId: params };
        return winhelper.call('detect_slot_occupancy', payload, 15000);
      },
      async findColor(captureId, color, tolerance, region) {
        return winhelper.call('find_color', { captureId, color, tolerance, region });
      },
      async colorRatio(captureId, color, tolerance, region, minRatio, minCount) {
        return winhelper.call('color_ratio', { captureId, color, tolerance, region, minRatio, minCount });
      },
      async checkPixels(captureId, points, mode = 'all') {
        return winhelper.call('check_pixels', { captureId, points, mode });
      },
      async readPixel(captureId, x, y) {
        return winhelper.call('read_pixel', { captureId, x, y });
      },
      async compare(captureId, image, region) {
        return winhelper.call('compare', { captureId, image, region });
      },
      async regionDiff(captureId, otherCaptureId, region) {
        return winhelper.call('region_diff', { captureId, otherCaptureId, region });
      },
      async setClipboard(text) {
        if (cs) return cs.setClipboard(text);
        return winhelper.call('clipboard_set', { text });
      },
      async getClipboard() {
        if (cs) return cs.getClipboard();
        const r = await winhelper.call('clipboard_get', {});
        return r.text || '';
      },
      async beep() {
        if (cs) return cs.beep();
        return winhelper.call('beep', {});
      },
      async runProgram(params = {}) {
        const cmd = String(params?.command || '').trim();
        if (!cmd) throw new Error('runProgram 缺少命令行');
        const cwd = String(params?.cwd || '').trim() || undefined;
        const wait = Boolean(params?.wait);
        const timeout = Math.max(1, Number(params?.timeout || 30));
        if (cs && typeof cs.runProgram === 'function') {
          return cs.runProgram({ command: cmd, cwd, wait, timeout });
        }
        const env = { ...process.env, MEO_EXECUTION_MODE: 'local' };
        if (!wait) {
          const child = spawn(cmd, { shell: true, cwd, env, detached: true, stdio: 'ignore', windowsHide: true });
          child.unref();
          return { ok: true, exitCode: 0, stdout: '', stderr: '', session: 'local' };
        }
        return new Promise((resolve) => {
          exec(cmd, { cwd, env, timeout: timeout * 1000, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
            resolve({
              ok: !err,
              exitCode: err && typeof err.code === 'number' ? err.code : (err ? -1 : 0),
              stdout: String(stdout || '').slice(-10000),
              stderr: String(stderr || '').slice(-5000),
              session: 'local',
            });
          });
        });
      },
      async hudUpdate(text, opts = null) {
        run.usedHud = true;
        const payload = {
          text: String(text || ''),
          color: String(opts?.color || '#22c55e'),
          ttlMs: Math.max(0, Number(opts?.ttlMs ?? 6000) || 0),
          anchor: String(opts?.anchor || 'top-center'),
        };
        if (cs) return cs.hudUpdate(payload);
        return winhelper.call('hud_update', payload, 5000);
      },
      async hudHide() {
        run.usedHud = false;
        if (cs) return cs.hudHide().catch(() => ({ ok: false }));
        return winhelper.call('hud_hide', {}, 5000).catch(() => ({ ok: false }));
      },
      notify(payload = {}) {
        const title = String(payload.title || '通知');
        const message = String(payload.message || '');
        const level = String(payload.level || 'info');
        queueBroadcastEvent({
          type: 'notify',
          run_id: run.record.run_id,
          flow_id: run.record.flow_id,
          title,
          message,
          level,
        });
        if (notificationsRef && !run.record.dry_run) {
          void (async () => {
            let imageBase64 = String(payload.imageBase64 || '');
            if (!imageBase64 && payload.attachScreen && run.lastCaptureId && !shuttingDown) {
              try {
                const enc = await winhelper.call('encode', { captureId: run.lastCaptureId, format: 'jpg', quality: 80, maxWidth: 1280 }, 5000);
                if (enc?.png) imageBase64 = enc.png;
              } catch { /* ignore */ }
            }
            await notificationsRef.send(title, message, { level, imageBase64 });
          })();
        }
      },
      pauseSelf(reason = '') {
        if (!run.runtime || run.record.status !== 'running') return false;
        run.runtime.setRunning(false);
        run.record.status = 'paused';
        queueBroadcastEvent({
          type: 'paused',
          run_id: run.record.run_id,
          flow_id: run.record.flow_id,
          reason: String(reason || ''),
        });
        return true;
      },
      async scheduleRun(payload = {}) {
        if (!schedulerRef) throw new Error('定时调度服务未就绪');
        const targetFlowId = String(payload.flowId || payload.flow_id || run.record.flow_id || '').trim();
        const isSelf = !payload.flowId || targetFlowId === run.record.flow_id;
        return schedulerRef.schedule({
          ...payload,
          flowId: targetFlowId,
          flowName: payload.flowName || (isSelf ? run.record.flow_name : ''),
          options: payload.options !== undefined ? payload.options : (isSelf ? run.record.options : {}),
          params: payload.params !== undefined ? payload.params : (isSelf ? run.record.params : {}),
          inputMode: payload.inputMode !== undefined ? payload.inputMode : (isSelf ? run.record.input_mode : ''),
          executionMode: payload.executionMode ?? payload.execution_mode ?? (isSelf ? run.record.execution_mode : ''),
        });
      },
      cancelSchedule(flowIdOrId = '') {
        if (!schedulerRef) return false;
        const target = String(flowIdOrId || run.record.flow_id || '').trim();
        if (target.startsWith('sched_')) return schedulerRef.cancel(target);
        return schedulerRef.cancelByFlow(target) > 0;
      },
      readDataFile(relPath = '') {
        const { baseDir, userDir } = resolveUserDataBase();
        const cleaned = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
        if (!cleaned || cleaned.includes('..')) return null;
        const full = path.resolve(baseDir, cleaned);
        if (full.startsWith(baseDir + path.sep) && fs.existsSync(full) && fs.statSync(full).isFile()) {
          return fs.readFileSync(full, 'utf8');
        }
        if (!cleaned.toLowerCase().startsWith('user-data/')) {
          const alt = path.resolve(userDir, cleaned);
          if (alt.startsWith(userDir + path.sep) && fs.existsSync(alt) && fs.statSync(alt).isFile()) {
            return fs.readFileSync(alt, 'utf8');
          }
        }
        return null;
      },
      writeDataFile(relPath = '', content = '', opts = null) {
        const { full, rel } = resolveWritableUserPath(relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const textVal = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
        if (opts && opts.append) {
          fs.appendFileSync(full, textVal, 'utf8');
        } else {
          const tmp = `${full}.tmp`;
          fs.writeFileSync(tmp, textVal, 'utf8');
          fs.renameSync(tmp, full);
        }
        return { ok: true, path: rel, bytes: Buffer.byteLength(textVal, 'utf8') };
      },
      listDataFiles(relDir = '') {
        const { userDir } = resolveUserDataBase();
        let cleaned = String(relDir || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
        if (cleaned.toLowerCase().startsWith('user-data/')) cleaned = cleaned.slice('user-data/'.length);
        if (cleaned.includes('..') || cleaned.includes('\0')) return [];
        const dir = cleaned ? path.resolve(userDir, cleaned) : userDir;
        if (dir !== userDir && !dir.startsWith(userDir + path.sep)) return [];
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
        return fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({
          name: e.name,
          isDir: e.isDirectory(),
          path: cleaned ? `user-data/${cleaned}/${e.name}` : `user-data/${e.name}`,
        }));
      },
      deleteDataFile(relPath = '') {
        const { full } = resolveWritableUserPath(relPath);
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
        fs.unlinkSync(full);
        return true;
      },
      emitArtifact(payload = {}) {
        const item = {
          id: `art_${Date.now()}_${run.artifacts.length + 1}`,
          ts: Date.now(),
          kind: String(payload?.kind || 'record').trim() || 'record',
          title: String(payload?.title || '运行成果').trim() || '运行成果',
          summary: String(payload?.summary || '').trim(),
          data: payload?.data !== undefined ? payload.data : null,
          tags: Array.isArray(payload?.tags) ? payload.tags.map((t) => String(t)).slice(0, 12) : [],
          node_id: payload?.node_id || null,
          flow_id: payload?.flow_id || run.record.flow_id,
        };
        if (run.artifacts.length >= 500) run.artifacts.shift();
        run.artifacts.push(item);
        run.record.artifacts_count = run.artifacts.length;
        persistRunArtifacts(run);
        emitEvent(run, { type: 'run_artifact', artifact: item });
        return item;
      },
      sidecar: {
        list: (project = '') => (sidecarRef ? sidecarRef.list(project) : []),
        get: (id) => (sidecarRef ? sidecarRef.get(id) : null),
        health: (idOrSpec, overrides = null) => (sidecarRef ? sidecarRef.checkHealth(idOrSpec, overrides) : Promise.resolve({ ok: false, error: 'Sidecar 管理器未启用' })),
        start: (idOrSpec, overrides = null) => (sidecarRef ? sidecarRef.start(idOrSpec, overrides) : Promise.resolve({ ok: false, error: 'Sidecar 管理器未启用' })),
        ensure: (idOrSpec, overrides = null) => (sidecarRef ? sidecarRef.ensure(idOrSpec, overrides) : Promise.resolve({ ok: false, error: 'Sidecar 管理器未启用' })),
        stop: (id) => (sidecarRef ? sidecarRef.stop(id) : Promise.resolve({ ok: false, error: 'Sidecar 管理器未启用' })),
        logs: (id, limit = 100) => (sidecarRef ? sidecarRef.logs(id, limit) : []),
      },
      loadUiGraph(graphId = 'default', project = '') {
        if (!uiGraphRef) return null;
        return uiGraphRef.resolveGraph
          ? uiGraphRef.resolveGraph(graphId || 'default', project || run.record.project || 'global')
          : uiGraphRef.get(project || run.record.project || 'global', graphId || 'default');
      },
      recordUiGraphEdgeOutcome(project, graphId, edgeId, outcome) {
        if (!uiGraphRef) return null;
        return uiGraphRef.recordEdgeOutcome(project || run.record.project || 'global', graphId || 'default', edgeId, outcome);
      },
      loadApCatalog() {
        const baseDir = storage.DATA_DIR || path.resolve(storage.FLOWS_DIR, '..');
        const customPath = configStore.getSettings?.()?.ap_products_catalog_path || '';
        return loadApCatalog(baseDir, { productsPath: customPath });
      },
    };
  }

  async function finalizeRunLifecycle(run, status, errorMsg = null) {
    const record = run.record;
    record.status = status || 'error';
    record.finished_at = Date.now();
    const fallbackErr = (record.status === 'failed' && run.runtime?.lastError && (!errorMsg || errorMsg === '任务执行到了失败结束节点'))
      ? run.runtime.lastError
      : errorMsg;
    record.error = fallbackErr || null;
    record.steps = run.runtime?.steps || 0;
    record.current_node = null;
    stopStatsTimer(run);

    // Auto-capture last known frame on runtime error OR failed end so Run Reports always has visual forensics!
    let errorImgB64 = '';
    if (!shuttingDown && (record.status === 'error' || record.status === 'failed') && run.lastCaptureId && !record.dry_run) {
      try {
        const enc = await winhelper.call('encode', { captureId: run.lastCaptureId, format: 'jpg', quality: 82, maxWidth: 1280 }, 5000);
        if (enc?.png) {
          errorImgB64 = enc.png;
          const runDir = path.join(storage.DATA_DIR || path.resolve(storage.FLOWS_DIR, '..'), 'runs', record.run_id);
          fs.mkdirSync(runDir, { recursive: true });
          const fp = path.join(runDir, 'error_frame.jpg');
          fs.writeFileSync(fp, Buffer.from(enc.png, 'base64'));
          run.artifacts.push({
            id: `err_frame_${Date.now()}`,
            ts: Date.now(),
            kind: 'error_frame',
            title: '报错现场截帧',
            summary: String(record.error || '任务异常终止').slice(0, 180),
            tags: ['error', 'auto_forensics'],
            data: { file: fp, url: `/api/runs/${encodeURIComponent(record.run_id)}/error-frame` },
          });
          record.artifacts_count = run.artifacts.length;
        }
      } catch { /* non-fatal */ }
    }

    persistRunReport(run);
    releaseRunCaptures(run);
    if (run.childHeartbeatTimer) {
      clearInterval(run.childHeartbeatTimer);
      run.childHeartbeatTimer = null;
    }
    if (run.childBridge && !record.dry_run) {
      await run.childBridge.releaseAll().catch(() => {});
      if (childSessionRef && typeof childSessionRef.notifyRunFinished === 'function') {
        childSessionRef.notifyRunFinished();
      }
    }
    if (run.mockCapture) {
      await run.mockCapture.releaseAll().catch(() => {});
      run.mockCapture = null;
    }
    if (!shuttingDown && run.usedHud) {
      run.usedHud = false;
      void (run.childBridge ? run.childBridge.hudHide() : winhelper.call('hud_hide', {}, 3000)).catch(() => {});
    }
    if (!shuttingDown && run.usedOverlay) {
      run.usedOverlay = false;
      void (run.childBridge ? run.childBridge.clearOverlay() : winhelper.call('hud_clear_overlay', {}, 3000)).catch(() => {});
    }
    if (activeRunId === record.run_id) activeRunId = null;

    const stillActive = activeRunObjects().some((r) => !r.record.dry_run && r.record.run_id !== record.run_id);
    if (!shuttingDown && keepAwakeActive && !stillActive && !record.dry_run) {
      keepAwakeActive = false;
      void winhelper.call('set_keep_awake', { enabled: false }, 3000).catch(() => {});
    }
    if (!shuttingDown && !stillActive && !record.dry_run) {
      scheduleIdleMemoryTrim();
    }

    if (notificationsRef && !record.dry_run) {
      const nCfg = notificationsRef.getConfig();
      if (nCfg.enabled) {
        if ((record.status === 'error' || record.status === 'failed') && nCfg.notify_on_error) {
          void notificationsRef.send(
            `任务异常：${record.flow_name || record.flow_id}`,
            String(record.error || '执行失败'),
            { level: 'error', imageBase64: errorImgB64 },
          );
        } else if (record.status === 'success' && nCfg.notify_on_complete) {
          void notificationsRef.send(
            `任务完成：${record.flow_name || record.flow_id}`,
            `耗时 ${Math.round((record.finished_at - record.started_at) / 1000)}s · 产出 ${record.artifacts_count} 项`,
            { level: 'success' },
          );
        }
      }
    }
    for (const w of run.waiters.splice(0)) w();
  }

  async function start(flowId, dryRunOrOpts = false, forceArg = false) {
    const optsObj = (dryRunOrOpts && typeof dryRunOrOpts === 'object')
      ? dryRunOrOpts
      : { dryRun: !!dryRunOrOpts, force: !!forceArg, options: {} };
    const replayImages = Array.isArray(optsObj.replayImages) && optsObj.replayImages.length ? optsObj.replayImages : null;
    const dryRun = !!optsObj.dryRun || Boolean(replayImages);
    const force = !!optsObj.force;
    const runOptions = (optsObj.options && typeof optsObj.options === 'object' && !Array.isArray(optsObj.options))
      ? { ...optsObj.options } : {};
    const runParams = (optsObj.params && typeof optsObj.params === 'object' && !Array.isArray(optsObj.params))
      ? { ...optsObj.params } : {};

    const flow = await storage.loadFlow(flowId);
    if (!flow) throw new Error(`任务流不存在: ${flowId}`);
    const report = await storage.validateFlow(flow);
    if (!report.ok && !force) {
      throw new Error(`任务流校验失败：${report.errors.slice(0, 5).join('；')}`);
    }

    const settings = { ...configStore.getSettings() };
    if (flow.settings && flow.settings.step_delay_ms !== undefined && flow.settings.step_delay_ms !== null) {
      settings.step_delay_ms = flow.settings.step_delay_ms;
    }
    if (flow.settings && flow.settings.capture_mode) {
      settings.capture_mode = flow.settings.capture_mode;
    }
    if (flow.settings && flow.settings.node_timeout) {
      settings.node_timeout = flow.settings.node_timeout;
    }

    const split = splitOverrides(flow, runOptions);
    const resolvedOpts = effectiveOptions(flow, split.optionOverrides);
    const resolvedParams = effectiveParams(flow, { ...split.paramOverrides, ...runParams });

    const rawExecMode = String(
      optsObj.executionMode || optsObj.execution_mode || flow.settings?.execution_mode || 'local',
    ).trim().toLowerCase();
    const executionMode = rawExecMode === 'child_session' ? 'child_session' : 'local';

    if (executionMode === 'child_session' && flow.supports_child_session === false) {
      throw new Error(`任务流「${flow.name || flow.id}」未开启子会话支持，请使用本机运行模式或在任务流属性中启用子会话支持`);
    }

    let childBridge = null;
    if (executionMode === 'child_session' && !dryRun) {
      if (!childSessionRef) {
        throw new Error('引擎未初始化 Windows 子会话管理器，无法在子会话模式下运行');
      }
      const csCfg = childSessionRef.getConfig?.() || {};
      if (csCfg.autoConnectOnRun !== false && typeof childSessionRef.ensureConnected === 'function') {
        // Not gated on ping(): the agent can answer from a disconnected session (see ensureChildBridgeForRun).
        await childSessionRef.ensureConnected({ timeoutMs: 32000 });
      } else {
        const pingRes = await childSessionRef.ping();
        if (!pingRes?.connected) {
          throw new Error('Windows 子会话代理未连接，请先前往「子会话」页面检测环境并连接子会话');
        }
      }
      childBridge = childSessionRef.createBridge();
    }

    const bgPref = String(resolvedOpts.bg_preference || '').trim();
    const prefInputMode = bgPref === 'foreground'
      ? 'foreground'
      : (['bg_first', 'bg_strict', 'background_msg'].includes(bgPref) ? 'background_msg' : '');
    let inputMode = String(
      (optsObj.inputMode && optsObj.inputMode !== 'inherit' ? optsObj.inputMode : '')
      || prefInputMode
      || flow.settings?.input_mode
      || settings.default_input_mode
      || 'foreground',
    ).trim() || 'foreground';
    if (executionMode === 'child_session' && inputMode !== 'cdp') {
      // Inside an isolated Windows Child Session, standard foreground input IS true zero-interference background execution
      inputMode = 'foreground';
    }
    const bgFallback = executionMode === 'local' && inputMode === 'background_msg' && bgPref === 'bg_first';
    const occlusionPolicy = String(flow.settings?.occlusion_policy || settings.occlusion_policy || 'penetrate_msg').trim();

    let resolvedTitle = String(flow.target?.window_title || '').trim();
    if (resolvedTitle) {
      if (isExpr(resolvedTitle)) {
        try {
          resolvedTitle = String(evaluate(exprSource(resolvedTitle), { opt: resolvedOpts, param: resolvedParams, vars: {} }) ?? '').trim();
        } catch { resolvedTitle = ''; }
      } else if (resolvedTitle.includes('{')) {
        resolvedTitle = renderTemplate(resolvedTitle, {}, resolvedOpts, resolvedParams).trim();
      }
    }

    let resourceKey = '';
    let targetWindowLabel = resolvedTitle;
    let initialCdpTarget = null;
    if (!dryRun) {
      const activeList = activeRunObjects().filter((r) => !r.record.dry_run);
      if (executionMode === 'child_session') {
        const csOther = activeList.find((r) => (r.record.execution_mode || 'local') === 'child_session');
        if (csOther) {
          throw new Error(`Windows 子会话内已有任务「${csOther.record.flow_name}」正在运行（同一时刻子会话仅支持串行执行一个任务）`);
        }
        resourceKey = 'session:child';
        if (resolvedTitle && childBridge) {
          try {
            const found = await childBridge.findWindow(resolvedTitle);
            if (found?.title) targetWindowLabel = found.title;
          } catch { /* window may be launched later by flow */ }
        }
      } else {
        if (inputMode === 'cdp') {
          const ep = String(flow.settings?.cdp_endpoint || settings.cdp_endpoint || 'http://127.0.0.1:9222').trim();
          const q = String(flow.settings?.cdp_target || resolvedTitle || '').trim();
          try {
            initialCdpTarget = await cdp.findTarget(ep, q);
            resourceKey = `cdp:${cdp.normalizeEndpoint(ep)}:${initialCdpTarget.id}`;
            targetWindowLabel = initialCdpTarget.title || initialCdpTarget.url || q;
          } catch {
            // Browser may be launched by Step 1 of the flow; defer CDP attachment lazily
            initialCdpTarget = null;
            resourceKey = `cdp_pending:${cdp.normalizeEndpoint(ep)}:${q.toLowerCase()}`;
            targetWindowLabel = q || 'CDP 待连接';
          }
        } else if (resolvedTitle) {
          try {
            const found = await winhelper.call('find_window', { title: resolvedTitle }, 5000);
            if (found && found.hwnd) {
              resourceKey = `hwnd:${found.hwnd}`;
              targetWindowLabel = found.title || resolvedTitle;
            } else {
              resourceKey = `title:${resolvedTitle.toLowerCase()}`;
            }
          } catch {
            resourceKey = `title:${resolvedTitle.toLowerCase()}`;
          }
        } else {
          resourceKey = `flow:${flow.id}`;
        }

        if (inputMode === 'foreground') {
          const fgOther = activeList.find((r) => (r.record.execution_mode || 'local') === 'local' && (r.record.input_mode || 'foreground') === 'foreground');
          if (fgOther) {
            throw new Error(`已有本机前台物理键鼠任务「${fgOther.record.flow_name}」正在运行；如需并行互不干扰，可使用「子会话模式」运行另一项任务`);
          }
        }
        if (resourceKey) {
          const sameTarget = activeList.find((r) => (r.record.execution_mode || 'local') === 'local' && r.resourceKey && r.resourceKey === resourceKey);
          if (sameTarget) {
            throw new Error(`目标窗口/页面「${targetWindowLabel || flow.name}」正由任务「${sameTarget.record.flow_name}」操控中`);
          }
        }
      }
    }

    const runId = `run_${Date.now()}_${++runCounter}`;
    const startedAt = Date.now();
    const record = {
      run_id: runId,
      flow_id: flow.id,
      flow_name: flow.name || '',
      project: flow.project || 'global',
      flow_kind: flow.kind === 'main' ? 'main' : 'sub',
      status: 'running',
      dry_run: dryRun,
      execution_mode: executionMode,
      started_at: startedAt,
      finished_at: null,
      steps: 0,
      error: null,
      current_node: null,
      title: '',
      warnings: report.warnings || [],
      variables: {},
      options: resolvedOpts,
      params: resolvedParams,
      input_mode: inputMode,
      occlusion_policy: occlusionPolicy,
      target_window: targetWindowLabel,
      artifacts_count: 0,
    };
    const run = {
      record: { ...record, replay: Boolean(replayImages) },
      resourceKey,
      cdpTarget: initialCdpTarget,
      activeSessionMode: executionMode,
      childBridge,
      childHeartbeatTimer: null,
      stats: initStats(startedAt),
      artifacts: [],
      runtime: null,
      history: [],
      logRing: [],
      keyLogRing: [],
      waiters: [],
      statsTimer: null,
      lastCaptureId: 0,
      recentCaptureIds: [],
      usedOverlay: false,
      mockCapture: replayImages ? createMockCaptureBackend(replayImages) : null,
    };
    if (childBridge && !dryRun) {
      run.childHeartbeatTimer = setInterval(() => {
        if (!['running', 'paused'].includes(run.record.status)) {
          if (run.childHeartbeatTimer) { clearInterval(run.childHeartbeatTimer); run.childHeartbeatTimer = null; }
          return;
        }
        void childBridge.ping().catch(() => {});
      }, 900);
      run.childHeartbeatTimer.unref?.();
    }
    const { Executor: LiveExecutor, RunRuntime: LiveRunRuntime } = require('../engine/executor');
    const host = makeHost(run);
    const runtime = new LiveRunRuntime({ runId, flow, settings, dryRun, host, options: runOptions, params: runParams, inputMode, bgFallback, executionMode });
    run.runtime = runtime;
    runs.set(runId, run);
    activeRunId = runId;
    // Count the run only once it is registered: a rejected start never reaches finalizeRunLifecycle,
    // so counting earlier would leak the counter and block the child-session idle policy.
    if (childBridge && typeof childSessionRef.notifyRunStarted === 'function') {
      childSessionRef.notifyRunStarted();
    }
    cancelIdleMemoryTrim();
    if (!dryRun && !shuttingDown) {
      keepAwakeActive = true;
      void winhelper.call('set_keep_awake', { enabled: true }, 3000).catch(() => {});
    }

    run.statsTimer = setInterval(() => {
      if (!['running', 'paused'].includes(run.record.status)) {
        stopStatsTimer(run);
        return;
      }
      broadcast({
        type: 'run_stats',
        run_id: runId,
        flow_id: flow.id,
        stats: publicStats(run.stats),
      });
    }, 1000);
    run.statsTimer.unref?.();

    runtime.emit({
      type: 'queued',
      run_id: runId,
      flow_id: flow.id,
      flow_name: flow.name || '',
    });

    const executor = new LiveExecutor(runtime, host);
    executor.runTop(flow).then((outcome) => {
      void finalizeRunLifecycle(run, outcome.status || 'error', outcome.error || null);
    }).catch((e) => {
      const errMsg = `${e.name || 'Error'}: ${e.message}`;
      void finalizeRunLifecycle(run, 'error', errMsg);
      runtime.emit({
        type: 'run_finished',
        status: 'error',
        error: errMsg,
        steps: runtime.steps,
        duration_ms: Date.now() - runtime.startedAt,
      });
    });

    return {
      run_id: runId,
      flow_id: flow.id,
      status: 'running',
      flow_name: flow.name || '',
      execution_mode: executionMode,
      input_mode: inputMode,
      target_window: targetWindowLabel,
    };
  }

  async function stopAll() {
    const actives = activeRunObjects();
    if (!actives.length) return false;
    await Promise.all(actives.map((r) => stop(r.record.run_id)));
    return true;
  }

  async function stop(runId = '') {
    const id = runId || activeRunId;
    const run = id ? runs.get(id) : currentRun();
    if (!run || !['running', 'paused', 'stopping'].includes(run.record.status)) {
      return false;
    }
    run.runtime.abort = true;
    run.runtime.setRunning(true);
    run.record.status = 'stopping';
    await Promise.race([
      new Promise((resolve) => run.waiters.push(resolve)),
      new Promise((resolve) => setTimeout(resolve, 6000)),
    ]);
    if (run.record.status === 'stopping') {
      run.record.status = 'stopped';
      run.record.finished_at = Date.now();
      run.record.error = '用户停止了任务';
      run.record.current_node = null;
      stopStatsTimer(run);
      persistRunReport(run);
      if (activeRunId === run.record.run_id) activeRunId = null;
      queueBroadcastEvent({ ...publicRun(run.record), type: 'run_finished', run_id: run.record.run_id });
    }
    return true;
  }

  function pause(runId = '') {
    const id = runId || activeRunId;
    const run = id ? runs.get(id) : currentRun();
    if (!run || run.record.status !== 'running') return false;
    run.runtime.setRunning(false);
    run.record.status = 'paused';
    queueBroadcastEvent({ type: 'paused', run_id: run.record.run_id, flow_id: run.record.flow_id });
    return true;
  }

  function resume(runId = '') {
    const id = runId || activeRunId;
    const run = id ? runs.get(id) : currentRun();
    if (!run || run.record.status !== 'paused') return false;
    run.runtime.setRunning(true);
    run.record.status = 'running';
    queueBroadcastEvent({ type: 'resumed', run_id: run.record.run_id, flow_id: run.record.flow_id });
    return true;
  }

  async function triggerHotkeyAction(action, combo = '') {
    const act = String(action || '').trim().toLowerCase();
    let ok = false;
    let detail = '';
    if (act === 'toggle_pause') {
      const actives = activeRunObjects();
      const target = actives.length ? actives[actives.length - 1] : null;
      if (target) {
        if (target.record.status === 'running') {
          ok = pause(target.record.run_id);
          detail = ok ? `已暂停「${target.record.flow_name}」` : '';
        } else if (target.record.status === 'paused') {
          ok = resume(target.record.run_id);
          detail = ok ? `已继续「${target.record.flow_name}」` : '';
        }
      }
    } else if (act === 'stop_active') {
      const actives = activeRunObjects();
      const target = actives.length ? actives[actives.length - 1] : null;
      if (target) {
        const name = target.record.flow_name;
        ok = await stop(target.record.run_id);
        detail = ok ? `已停止「${name}」` : '';
      }
    } else if (act === 'stop_all') {
      const count = activeRunObjects().length;
      ok = await stopAll();
      detail = ok ? `已紧急停止全部 ${count} 个任务` : '';
    } else if (typeof customHotkeyHandler === 'function') {
      const res = await customHotkeyHandler(act, combo);
      if (res && typeof res === 'object') {
        ok = Boolean(res.ok);
        detail = String(res.detail || '');
      }
    }
    if (ok) {
      broadcast({ type: 'hotkey_triggered', action: act, combo, ok: true, detail });
    }
    return { ok, action: act, detail };
  }

  async function syncHotkeys() {
    try {
      const hk = configStore.getSettings()?.hotkeys;
      if (hk) return await winhelper.setHotkeys(hk);
    } catch { /* ignore */ }
    return { ok: false };
  }

  const offHotkey = winhelper.onHotkey(({ action, combo }) => {
    void triggerHotkeyAction(action, combo);
  });

  async function probeWindow({ hwnd = 0, window_title = '' } = {}) {
    return winhelper.call('probe_window', { hwnd: Number(hwnd) || 0, title: String(window_title || '') }, 15000);
  }

  async function captureCdpScreenshot(flow) {
    const ep = String(flow?.settings?.cdp_endpoint || configStore.getSettings().cdp_endpoint || 'http://127.0.0.1:9222').trim();
    const q = String(flow?.settings?.cdp_target || flow?.target?.window_title || '').trim();
    const sess = await cdp.getSession(ep, q);
    const shot = await sess.captureScreenshot();
    return { ok: true, image_base64: shot.data, mime: 'image/png', window: { title: sess.target?.title || q } };
  }

  async function captureScreenshot(windowTitle = '', includeImage = false, findOpts = null, extraOpts = null) {
    const query = (findOpts && typeof findOpts === 'object')
      ? { title: windowTitle || '', ...findOpts }
      : { title: windowTitle || '' };
    const ex = (extraOpts && typeof extraOpts === 'object') ? extraOpts : {};
    const gridOverlay = Boolean(ex.gridOverlay);
    const gridStep = Math.max(20, Math.min(1000, Number(ex.gridStep || 100)));
    const allowIde = Boolean(ex.allowIdeWindows || query.allow_ide_windows);
    const hasFilter = Boolean(query.title || query.class_name || query.process_name || Number(query.hwnd || 0) > 0);
    let info = null;
    if (hasFilter) {
      const resolved = await resolveProbeWindow({ mode: 'local', winhelper, query, allowIdeWindows: allowIde });
      if (!resolved.found) return { ok: false, error: resolved.error || `找不到窗口${windowTitle ? `：${windowTitle}` : ''}` };
      info = resolved.window;
    } else {
      info = await winhelper.call('find_window', query);
      if (!info) return { ok: false, error: '找不到当前前台窗口' };
    }
    const cap = await winhelper.call('capture_client', {
      hwnd: info.hwnd,
      mode: configStore.getSettings().capture_mode || 'auto',
      encode: true,
      maxWidth: 1200,
      format: 'jpeg',
      quality: 80,
      gridOverlay,
      gridStep,
    }, 30000);
    if (!cap || !cap.png) {
      if (cap?.captureId > 0) void winhelper.call('release_capture', { captureId: cap.captureId }, 2000).catch(() => {});
      return { ok: false, error: '截取窗口失败' };
    }
    let cleanB64 = '';
    try {
      if (gridOverlay && ex.needCleanForOcr && cap.captureId > 0) {
        const cleanEnc = await winhelper.call('encode', {
          captureId: cap.captureId,
          maxWidth: 1200,
          format: 'jpeg',
          quality: 80,
          gridOverlay: false,
        }, 10000).catch(() => null);
        if (cleanEnc?.png) cleanB64 = cleanEnc.png;
      }
    } finally {
      if (cap.captureId > 0) void winhelper.call('release_capture', { captureId: cap.captureId }, 2000).catch(() => {});
    }
    const saved = await storage.saveCaptureBase64(cap.png, '');
    rememberCaptureOriginalSize(saved.name, cap.width, cap.height, cap.encodedWidth || cap.width, cap.encodedHeight || cap.height);
    const out = {
      ok: true,
      window: {
        hwnd: info.hwnd,
        title: info.title,
        x: info.x,
        y: info.y,
        client_x: info.client_x,
        client_y: info.client_y,
        client_width: info.client_width,
        client_height: info.client_height,
      },
      capture: {
        name: saved.name,
        width: cap.encodedWidth || cap.width,
        height: cap.encodedHeight || cap.height,
        original_width: cap.width,
        original_height: cap.height,
        ...(gridOverlay ? { grid_overlay: true, grid_step: gridStep } : {}),
      },
      note: gridOverlay
        ? `图片已叠加 ${gridStep}px 逻辑坐标网格（对应 window.client_width x client_height 原始像素坐标系）`
        : '图片是窗口客户区，坐标以客户区左上角为原点；图片可能已缩放，按 window.client_width/client_height 换算',
    };
    if (includeImage) {
      out.image_base64 = cap.png;
      out.mime = 'image/jpeg';
    }
    if (cleanB64) {
      Object.defineProperty(out, '_ocr_image_base64', { value: cleanB64, enumerable: false, configurable: true });
    }
    if (ex.includeOcr) {
      const cfgSettings = configStore.getSettings?.() || {};
      const ocrSrc = cleanB64 || cap.png;
      try {
        const ocrRes = await ocrPng(ocrSrc, '', '', {
          backend: cfgSettings.ocr_backend || 'auto',
          modelDir: cfgSettings.ocr_model_dir || '',
          accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
          visionProPath: cfgSettings.vision_pro_path || '',
          vlm: cfgSettings.ocr_vlm || null,
          profile: ex.ocrProfile || 'auto',
          prompt: ex.vlmPrompt || '',
          strictProfile: Boolean(ex.strictProfile),
        });
        if (ocrRes?.ok) {
          const origW = Number(cap.width || info.client_width || 0);
          const origH = Number(cap.height || info.client_height || 0);
          const encW = Number(cap.encodedWidth || cap.width || 0);
          const encH = Number(cap.encodedHeight || cap.height || 0);
          const sx = (origW > 0 && encW > 0) ? (origW / encW) : 1;
          const sy = (origH > 0 && encH > 0) ? (origH / encH) : 1;
          out.ocr_lines = (ocrRes.lines || []).slice(0, 60).map((l) => ({
            text: l.text,
            x: Math.round(Number(l.x || 0) * sx),
            y: Math.round(Number(l.y || 0) * sy),
            left: Math.round(Number(l.left || 0) * sx),
            top: Math.round(Number(l.top || 0) * sy),
            width: Math.round(Number(l.width || 0) * sx),
            height: Math.round(Number(l.height || 0) * sy),
          }));
          out.ocr_text = (ocrRes.lines || []).map((l) => l.text).join('\n');
          out.ocr_backend = ocrRes.backend || '';
          out.ocr_profile_requested = ocrRes.requested_profile || ex.ocrProfile || 'auto';
          out.ocr_profile_actual = ocrRes.actual_profile || ocrRes.backend || '';
          if (ocrRes.fallback_reason) out.ocr_fallback_reason = ocrRes.fallback_reason;
          if (ocrRes.vlm_text) out.ocr_vlm_text = ocrRes.vlm_text;
          out.ocr_coord_space = (origW > 0 && origH > 0) ? `${origW}x${origH}` : `${encW}x${encH}`;
        } else if (ocrRes?.error) {
          out.ocr_error = ocrRes.error;
          out.ocr_profile_requested = ocrRes.requested_profile || ex.ocrProfile || 'auto';
          out.ocr_profile_actual = ocrRes.actual_profile || 'unavailable';
        }
      } catch (e) {
        out.ocr_error = e?.message || String(e);
      }
    }
    return out;
  }

  async function captureRunScreenshot(runId = '', {
    includeImage = true,
    includeOcr = false,
    ocrProfile = 'auto',
    vlmPrompt = '',
    strictProfile = false,
    windowTitle = '',
    hwnd = 0,
    executionMode = '',
    gridOverlay = false,
    gridStep = 100,
  } = {}) {
    const run = runId ? runs.get(runId) : (activeRunId ? runs.get(activeRunId) : null);
    const rec = run?.record || null;
    const st = run?.stats || null;
    const effMode = executionMode || rec?.execution_mode || 'local';
    const effTitle = String(windowTitle || st?.last_window_title || '').trim();
    const cfgSettings = configStore.getSettings?.() || {};
    const useGrid = Boolean(gridOverlay);
    const effGridStep = Math.max(20, Math.min(1000, Number(gridStep || 100)));

    const attachOcr = async (result) => {
      const ocrSource = result?._ocr_image_base64 || result?.image_base64;
      if (!includeOcr || !result?.ok || !ocrSource) return result;
      try {
        const ocrRes = await ocrPng(ocrSource, '', '', {
          backend: cfgSettings.ocr_backend || 'auto',
          modelDir: cfgSettings.ocr_model_dir || '',
          accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
          visionProPath: cfgSettings.vision_pro_path || '',
          vlm: cfgSettings.ocr_vlm || null,
          profile: ocrProfile || 'auto',
          prompt: vlmPrompt || '',
          strictProfile: Boolean(strictProfile),
        });
        if (ocrRes?.ok) {
          // GAP-59: Rescale OCR boxes from downscaled JPEG back to true window client pixel space
          // so coordinates returned by capture_screenshot / explore_action map 1:1 to click(x, y)!
          const origW = Number(result.capture?.original_width || result.window?.client_width || 0);
          const origH = Number(result.capture?.original_height || result.window?.client_height || 0);
          const encW = Number(result.capture?.width || 0);
          const encH = Number(result.capture?.height || 0);
          const sx = (origW > 0 && encW > 0) ? (origW / encW) : 1;
          const sy = (origH > 0 && encH > 0) ? (origH / encH) : 1;
          result.ocr_lines = (ocrRes.lines || []).slice(0, 50).map((l) => ({
            text: l.text,
            x: Math.round(Number(l.x || 0) * sx),
            y: Math.round(Number(l.y || 0) * sy),
            left: Math.round(Number(l.left || 0) * sx),
            top: Math.round(Number(l.top || 0) * sy),
            width: Math.round(Number(l.width || 0) * sx),
            height: Math.round(Number(l.height || 0) * sy),
          }));
          result.ocr_text = (ocrRes.lines || []).map((l) => l.text).join('\n');
          result.ocr_backend = ocrRes.backend || '';
          result.ocr_profile_requested = ocrRes.requested_profile || ocrProfile || 'auto';
          result.ocr_profile_actual = ocrRes.actual_profile || ocrRes.backend || '';
          if (ocrRes.fallback_reason) result.ocr_fallback_reason = ocrRes.fallback_reason;
          if (ocrRes.vlm_text) result.ocr_vlm_text = ocrRes.vlm_text;
          result.ocr_coord_space = (origW > 0 && origH > 0) ? `${origW}x${origH}` : `${encW}x${encH}`;
        } else if (ocrRes?.error) {
          result.ocr_error = ocrRes.error;
        }
      } catch { /* ignore ocr failure */ }
      return result;
    };

    // 1. Child Session live capture (routes through Child Session Agent!)
    if (effMode === 'child_session' && (run?.childBridge || childSessionRef)) {
      try {
        const bridge = run?.childBridge || childSessionRef.createBridge?.() || childSessionRef.createRunnerBridge?.();
        if (bridge) {
          let win = null;
          if (effTitle && typeof bridge.findWindow === 'function') {
            win = await bridge.findWindow(effTitle).catch(() => null);
          }
          const cap = win
            ? await bridge.capture({ hwnd: win.hwnd, title: win.title })
            : await bridge.captureFull({});
          if (cap && cap.captureId > 0) {
            const enc = await winhelper.call('encode', {
              captureId: cap.captureId,
              format: 'jpeg',
              quality: 80,
              maxWidth: 1200,
              gridOverlay: useGrid,
              gridStep: effGridStep,
            }, 15000);
            if (enc && enc.png) {
              let cleanB64 = '';
              if (useGrid && includeOcr) {
                const cleanEnc = await winhelper.call('encode', {
                  captureId: cap.captureId,
                  format: 'jpeg',
                  quality: 80,
                  maxWidth: 1200,
                  gridOverlay: false,
                }, 10000).catch(() => null);
                if (cleanEnc?.png) cleanB64 = cleanEnc.png;
              }
              const saved = await storage.saveCaptureBase64(enc.png, '');
              rememberCaptureOriginalSize(saved.name, cap.width, cap.height, enc.encodedWidth || cap.width, enc.encodedHeight || cap.height);
              const out = {
                ok: true,
                execution_mode: 'child_session',
                window: win || { title: cap.title || 'Windows 子会话桌面', client_width: cap.width, client_height: cap.height },
                capture: {
                  name: saved.name,
                  width: enc.encodedWidth || cap.width,
                  height: enc.encodedHeight || cap.height,
                  original_width: cap.width,
                  original_height: cap.height,
                  ...(useGrid ? { grid_overlay: true, grid_step: effGridStep } : {}),
                },
                note: '实时画面来自 Windows 子会话隔离桌面',
                ...(includeImage ? { image_base64: enc.png, mime: 'image/jpeg' } : {}),
              };
              if (cleanB64) {
                Object.defineProperty(out, '_ocr_image_base64', { value: cleanB64, enumerable: false, configurable: true });
              }
              return attachOcr(out);
            }
          }
        }
      } catch (e) {
        return { ok: false, execution_mode: 'child_session', error: `子会话实时截屏失败：${e.message || e}` };
      }
    }

    // 2. CDP capture
    if (rec?.input_mode === 'cdp') {
      try {
        const flow = rec.flow_id ? await storage.loadFlow(rec.flow_id).catch(() => null) : null;
        if (flow) {
          const cdpShot = await captureCdpScreenshot(flow);
          if (cdpShot?.ok) return attachOcr(cdpShot);
        }
      } catch { /* fall through */ }
    }

    // 3. Local target window capture (with full-screen fallback so Agent is never blind!)
    const localFindOpts = hwnd ? { hwnd: Number(hwnd) } : null;
    const localShot = await captureScreenshot(effTitle, includeImage, localFindOpts, {
      gridOverlay: useGrid,
      gridStep: effGridStep,
      needCleanForOcr: includeOcr,
    });
    if (localShot?.ok) {
      localShot.execution_mode = 'local';
      return attachOcr(localShot);
    }

    try {
      const scr = await winhelper.call('capture_screen', {
        encode: true,
        maxWidth: 1200,
        format: 'jpeg',
        quality: 80,
        gridOverlay: useGrid,
        gridStep: effGridStep,
      }, 15000);
      if (scr?.captureId > 0) void winhelper.call('release_capture', { captureId: scr.captureId }, 2000).catch(() => {});
      if (scr && scr.png) {
        const saved = await storage.saveCaptureBase64(scr.png, '');
        const out = {
          ok: true,
          execution_mode: 'local',
          fallback_screen: true,
          window: { title: '本机全屏（未找到目标窗口）', client_width: scr.width, client_height: scr.height },
          capture: {
            name: saved.name,
            width: scr.encodedWidth || scr.width,
            height: scr.encodedHeight || scr.height,
            original_width: scr.width,
            original_height: scr.height,
          },
          note: `未找到窗口「${effTitle}」，已自动回退截取本机全屏供排查`,
          ...(includeImage ? { image_base64: scr.png, mime: 'image/jpeg' } : {}),
        };
        return attachOcr(out);
      }
    } catch { /* ignore */ }
    return localShot;
  }

  function rgbToHsvDeg(r, g, b) {
    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const d = max - min;
    let h = 0;
    if (d !== 0) {
      if (max === rn) h = 60 * (((gn - bn) / d) % 6);
      else if (max === gn) h = 60 * (((bn - rn) / d) + 2);
      else h = 60 * (((rn - gn) / d) + 4);
    }
    if (h < 0) h += 360;
    const s = max === 0 ? 0 : (d / max) * 100;
    const v = max * 100;
    return { h: Math.round(h), s: Math.round(s), v: Math.round(v) };
  }

  function parseExploreRegion(raw) {
    if (!raw) return null;
    if (typeof raw === 'object' && !Array.isArray(raw)) {
      const x = Math.round(Number(raw.x));
      const y = Math.round(Number(raw.y));
      const w = Math.round(Number(raw.w ?? raw.width));
      const h = Math.round(Number(raw.h ?? raw.height));
      if (Number.isFinite(x) && Number.isFinite(y) && w > 0 && h > 0) return { x, y, w, h, str: `${x},${y},${w},${h}` };
      return null;
    }
    const parts = String(raw).trim().split(/[\s,]+/).map(Number);
    if (parts.length >= 4 && parts.slice(0, 4).every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      const [x, y, w, h] = parts.map((n) => Math.round(n));
      return { x, y, w, h, str: `${x},${y},${w},${h}` };
    }
    return null;
  }

  async function listSessionWindows(executionMode = 'local') {
    const mode = String(executionMode || 'local').trim().toLowerCase() === 'child_session' ? 'child_session' : 'local';
    if (mode === 'child_session') {
      if (!childSessionRef) return { ok: false, execution_mode: 'child_session', error: 'Windows 子会话管理器未初始化', windows: [] };
      const p = await childSessionRef.ping().catch(() => ({ connected: false }));
      if (!p?.connected) return { ok: false, execution_mode: 'child_session', error: 'Windows 子会话代理未连接，请先调用 connect_child_session', windows: [] };
      const bridge = childSessionRef.createBridge?.();
      const res = await bridge.listWindows();
      return { ok: true, execution_mode: 'child_session', windows: res?.windows || [] };
    }
    const res = await winhelper.call('list_windows', {}, 15000);
    return { ok: true, execution_mode: 'local', windows: res?.windows || [] };
  }

  async function acquireExploreCapture({
    windowTitle = '',
    className = '',
    processName = '',
    hwnd = 0,
    exactTitle = false,
    allowIdeWindows = false,
    executionMode = 'local',
    allowScreen = false,
    imageBase64 = '',
    captureName = '',
    filePath = '',
  } = {}) {
    const cleanFilePath = String(filePath || '').trim();
    if (cleanFilePath) {
      if (!fs.existsSync(cleanFilePath)) {
        throw new Error(`指定的离线截图文件不存在: ${cleanFilePath}`);
      }
      const imp = await winhelper.call('import_capture', { filePath: cleanFilePath }, 15000);
      if (!imp || !imp.captureId) throw new Error(`导入离线截图文件失败: ${cleanFilePath}`);
      return {
        mode: 'offline',
        bridge: null,
        win: { title: path.basename(cleanFilePath), hwnd: 0, client_x: 0, client_y: 0, client_width: imp.width, client_height: imp.height },
        captureId: Number(imp.captureId),
        width: Number(imp.width || 0),
        height: Number(imp.height || 0),
        source: 'file_path',
      };
    }
    const cleanCapName = String(captureName || '').trim();
    if (cleanCapName) {
      const base = path.basename(cleanCapName);
      const capDir = storage?.CAPTURES_DIR || '';
      const capPath = capDir ? path.join(capDir, base) : '';
      if (!capPath || !fs.existsSync(capPath)) {
        throw new Error(`未找到已保存截图: ${base}（位于 data/captures/）`);
      }
      const imp = await winhelper.call('import_capture', { filePath: capPath }, 15000);
      if (!imp || !imp.captureId) throw new Error(`导入截图帧失败: ${base}`);
      return {
        mode: 'offline',
        bridge: null,
        win: { title: base, hwnd: 0, client_x: 0, client_y: 0, client_width: imp.width, client_height: imp.height },
        captureId: Number(imp.captureId),
        width: Number(imp.width || 0),
        height: Number(imp.height || 0),
        source: 'capture_name',
      };
    }
    const rawImg = String(imageBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
    if (rawImg) {
      const imp = await winhelper.call('import_capture', { data: rawImg }, 15000);
      if (!imp || !imp.captureId) throw new Error('导入图片帧失败');
      return {
        mode: 'offline',
        bridge: null,
        win: { title: '静态输入图像', hwnd: 0, client_x: 0, client_y: 0, client_width: imp.width, client_height: imp.height },
        captureId: Number(imp.captureId),
        width: Number(imp.width || 0),
        height: Number(imp.height || 0),
        source: 'image_base64',
      };
    }
    const mode = String(executionMode || 'local').trim().toLowerCase() === 'child_session' ? 'child_session' : 'local';
    const query = {
      title: String(windowTitle || '').trim(),
      ...(className ? { class_name: String(className).trim() } : {}),
      ...(processName ? { process_name: String(processName).trim() } : {}),
      ...(Number(hwnd || 0) > 0 ? { hwnd: Number(hwnd) } : {}),
      ...(exactTitle ? { exact_title: true } : {}),
    };
    const hasFilter = Boolean(query.title || query.class_name || query.process_name || query.hwnd);
    if (mode === 'child_session') {
      if (!childSessionRef) throw new Error('Windows 子会话管理器未初始化');
      const p = await childSessionRef.ping().catch(() => ({ connected: false }));
      if (!p?.connected) throw new Error('Windows 子会话代理未连接，请先调用 connect_child_session');
      const bridge = childSessionRef.createBridge();
      let win = null;
      if (hasFilter) {
        const res = await resolveProbeWindow({ mode: 'child_session', bridge, query, allowIdeWindows });
        if (!res.found && !allowScreen) throw new Error(res.error || `子会话中未找到标题包含「${query.title}」的窗口`);
        win = res.window;
      }
      const cap = win
        ? await bridge.capture({ hwnd: win.hwnd, title: win.title })
        : await bridge.captureFull({});
      if (!cap || !cap.captureId) throw new Error('子会话截屏失败');
      return {
        mode,
        bridge,
        win: win || { title: cap.title || 'Windows 子会话桌面', hwnd: 0, client_x: 0, client_y: 0, client_width: cap.width, client_height: cap.height },
        captureId: cap.captureId,
        width: cap.width,
        height: cap.height,
      };
    }

    let win = null;
    if (hasFilter) {
      const res = await resolveProbeWindow({ mode: 'local', winhelper, query, allowIdeWindows });
      if (!res.found && !allowScreen) throw new Error(res.error || `本机未找到标题包含「${query.title}」的窗口`);
      win = res.window;
    }
    if (win) {
      const cap = await winhelper.call('capture_client', { hwnd: win.hwnd, mode: 'auto' }, 15000);
      if (!cap || !cap.captureId) throw new Error('目标窗口截屏失败');
      return { mode, bridge: null, win, captureId: cap.captureId, width: cap.width, height: cap.height };
    }
    const scr = await winhelper.call('capture_screen', { encode: false }, 15000);
    if (!scr || !scr.captureId) throw new Error('全屏截取失败');
    return {
      mode,
      bridge: null,
      win: { title: '本机全屏', hwnd: 0, client_x: 0, client_y: 0, client_width: scr.width, client_height: scr.height },
      captureId: Number(scr.captureId),
      width: Number(scr.width || 0),
      height: Number(scr.height || 0),
    };
  }

  async function exploreAction(opts = {}) {
    const mode = String(opts.execution_mode || opts.executionMode || 'local').trim().toLowerCase() === 'child_session'
      ? 'child_session'
      : 'local';
    const action = String(opts.action || 'capture').trim().toLowerCase();
    if (!['capture', 'click', 'key', 'combo', 'drag', 'scroll', 'wait'].includes(action)) {
      return { ok: false, error: `不支持的探索动作: ${action}（支持 capture/click/key/combo/drag/scroll/wait）` };
    }
    const title = String(opts.window_title || opts.windowTitle || '').trim();
    const classFilter = String(opts.class_name || opts.className || '').trim();
    const procFilter = String(opts.process_name || opts.processName || '').trim();
    const reqHwnd = Number(opts.hwnd || 0) || 0;
    const findQuery = {
      title,
      ...(classFilter ? { class_name: classFilter } : {}),
      ...(procFilter ? { process_name: procFilter } : {}),
      ...(reqHwnd > 0 ? { hwnd: reqHwnd } : {}),
    };
    const hasFilter = Boolean(title || classFilter || procFilter || reqHwnd > 0);
    const afterMs = Math.max(0, Math.min(15000, Number(opts.after_ms ?? (action === 'capture' ? 0 : 700))));
    const includeImage = opts.include_image !== false;
    const includeOcr = opts.include_ocr !== false;
    const allowScreen = Boolean(opts.allow_screen);
    const gridOverlay = Boolean(opts.grid_overlay || opts.gridOverlay);
    const gridStep = Math.max(20, Math.min(1000, Number(opts.grid_step || opts.gridStep || 100)));

    const allowIde = Boolean(opts.allow_ide_windows || opts.allowIdeWindows);
    let win = null;
    let bridge = null;
    let resolveErr = '';
    if (mode === 'child_session') {
      if (!childSessionRef) return { ok: false, error: 'Windows 子会话管理器未初始化' };
      const p = await childSessionRef.ping().catch(() => ({ connected: false }));
      if (!p?.connected) return { ok: false, error: 'Windows 子会话代理未连接，请先调用 connect_child_session' };
      bridge = childSessionRef.createBridge();
      if (hasFilter) {
        const res = await resolveProbeWindow({ mode: 'child_session', bridge, query: findQuery, allowIdeWindows: allowIde });
        win = res.window;
        if (!res.found) resolveErr = res.error || '';
      }
    } else if (hasFilter) {
      const res = await resolveProbeWindow({ mode: 'local', winhelper, query: findQuery, allowIdeWindows: allowIde });
      win = res.window;
      if (!res.found) resolveErr = res.error || '';
    }

    if (hasFilter && !win && !allowScreen) {
      return {
        ok: false,
        error: resolveErr || `未找到标题包含「${title}」的目标窗口（为防止误截/误点无关窗口，explore_action 默认要求命中目标窗口；可先调 list_windows 确认窗口标题）`,
      };
    }
    if (!['capture', 'wait'].includes(action) && !win && !allowScreen) {
      return {
        ok: false,
        error: '执行交互动作（click/key/drag/scroll）前请提供 window_title（或显式 allow_screen=true）',
      };
    }

    if (!['capture', 'wait'].includes(action) && win?.uipi_blocked) {
      return {
        ok: false,
        execution_mode: mode,
        uipi_blocked: true,
        window: win,
        error: `权限不匹配（UIPI 拦截）：目标窗口「${win.title}」（PID ${win.pid || '?'}）以管理员权限运行，而当前妙妙助手为普通权限，Windows 会静默丢弃全部 SendInput 键鼠操作！请以管理员身份重启妙妙助手后再试。`,
      };
    }

    const toScreen = (cx, cy) => {
      const rx = Math.round(Number(cx) || 0);
      const ry = Math.round(Number(cy) || 0);
      if (!win) return { sx: rx, sy: ry };
      const cw = Math.max(1, Number(win.client_width || win.width || 1920));
      const ch = Math.max(1, Number(win.client_height || win.height || 1080));
      const clampedX = Math.max(0, Math.min(rx, cw - 1));
      const clampedY = Math.max(0, Math.min(ry, ch - 1));
      return { sx: Math.round((win.client_x || 0) + clampedX), sy: Math.round((win.client_y || 0) + clampedY) };
    };

    const actionDetail = { action };
    let beforeClickCapId = 0;
    let clickEffect = null;
    try {
      if (action === 'wait') {
        const waitMs = Math.max(50, Math.min(15000, Number(opts.ms || opts.after_ms || 1000)));
        await new Promise((r) => setTimeout(r, waitMs));
        actionDetail.waited_ms = waitMs;
      } else if (action !== 'capture') {
        if (win?.hwnd) {
          if (bridge) await bridge.focusWindow(win.hwnd).catch(() => {});
          else await winhelper.call('focus_window', { hwnd: win.hwnd }, 5000).catch(() => {});
          await new Promise((r) => setTimeout(r, 120));
        }
        if (action === 'click') {
          if (mode === 'local' && win?.hwnd && !opts.skip_click_effect) {
            const pre = await winhelper.call('capture_client', {
              hwnd: win.hwnd,
              mode: configStore.getSettings().capture_mode || 'auto',
              encode: false,
            }, 8000).catch(() => null);
            if (pre?.captureId > 0) beforeClickCapId = Number(pre.captureId);
          }
          const { sx, sy } = toScreen(opts.x, opts.y);
          const btn = String(opts.button || 'left');
          const double = Boolean(opts.double);
          const hold = Math.max(0.02, Math.min(2, Number(opts.hold || 0.06)));
          if (bridge) await bridge.click(sx, sy, { button: btn, double, hold });
          else await winhelper.call('click', { x: sx, y: sy, button: btn, double, hold }, 8000);
          actionDetail.client = { x: Math.round(Number(opts.x) || 0), y: Math.round(Number(opts.y) || 0) };
          actionDetail.screen = { x: sx, y: sy };
        } else if (action === 'key') {
          const key = String(opts.key || '').trim();
          if (!key) return { ok: false, error: 'action="key" 缺少 key 参数（如 Escape / Enter / Space / w）' };
          const hold = Math.max(0.02, Math.min(3, Number(opts.hold || 0.06)));
          if (bridge) await bridge.key(key, 'press', hold, 1, true);
          else await winhelper.call('key', { key, mode: 'tap', hold, times: 1, useScancode: true }, 6000);
          actionDetail.key = key;
        } else if (action === 'combo') {
          const combo = String(opts.combo || opts.key || '').trim();
          if (!combo) return { ok: false, error: 'action="combo" 缺少 combo 参数（如 Ctrl+L / Alt+Tab）' };
          if (bridge) await bridge.combo(combo, 0.06, true);
          else await winhelper.call('combo', { combo, hold: 0.06, useScancode: true }, 6000);
          actionDetail.combo = combo;
        } else if (action === 'drag') {
          const p1 = toScreen(opts.x1 ?? opts.x, opts.y1 ?? opts.y);
          const p2 = toScreen(opts.x2, opts.y2);
          const dur = Math.max(0.1, Math.min(5, Number(opts.duration || 0.45)));
          if (bridge) await bridge.drag(p1.sx, p1.sy, p2.sx, p2.sy, dur, String(opts.button || 'left'), { linear: true });
          else await winhelper.call('drag', { x1: p1.sx, y1: p1.sy, x2: p2.sx, y2: p2.sy, duration: dur, button: String(opts.button || 'left') }, 10000);
          actionDetail.from = p1;
          actionDetail.to = p2;
        } else if (action === 'scroll') {
          const amt = Number(opts.amount || -3);
          const pos = (opts.x !== undefined && opts.y !== undefined) ? toScreen(opts.x, opts.y) : null;
          if (pos) {
            if (bridge) await bridge.mouseMove(pos.sx, pos.sy, 0);
            else await winhelper.call('mouse_move', { x: pos.sx, y: pos.sy, duration: 0 }, 5000);
          }
          if (bridge) await bridge.scroll(amt, Boolean(opts.horizontal));
          else await winhelper.call('scroll', { amount: amt, horizontal: Boolean(opts.horizontal) }, 6000);
          actionDetail.amount = amt;
        } else {
          return { ok: false, error: `不支持的探索动作: ${action}（支持 capture/click/key/combo/drag/scroll/wait）` };
        }
        if (afterMs > 0) await new Promise((r) => setTimeout(r, afterMs));
        if (action === 'click' && beforeClickCapId > 0 && win?.hwnd) {
          let afterCapId = 0;
          try {
            const post = await winhelper.call('capture_client', {
              hwnd: win.hwnd,
              mode: configStore.getSettings().capture_mode || 'auto',
              encode: false,
            }, 8000).catch(() => null);
            if (post?.captureId > 0) {
              afterCapId = Number(post.captureId);
              const cw = Math.max(1, Number(post.width || win.client_width || 1920));
              const ch = Math.max(1, Number(post.height || win.client_height || 1080));
              const cx = Math.max(0, Math.min(cw - 1, Math.round(Number(opts.x) || 0)));
              const cy = Math.max(0, Math.min(ch - 1, Math.round(Number(opts.y) || 0)));
              const half = 48;
              const rx = Math.max(0, cx - half);
              const ry = Math.max(0, cy - half);
              const rw = Math.max(1, Math.min(cw - rx, half * 2));
              const rh = Math.max(1, Math.min(ch - ry, half * 2));
              const localRegion = `${rx},${ry},${rw},${rh}`;
              try {
                const [locDiff, globDiff] = await Promise.all([
                  winhelper.call('region_diff', { captureId: beforeClickCapId, otherCaptureId: afterCapId, region: localRegion }, 5000),
                  winhelper.call('region_diff', { captureId: beforeClickCapId, otherCaptureId: afterCapId, region: '' }, 5000),
                ]);
                const localMeanDiff = Math.round(Number(locDiff?.meanDiff || 0) * 100) / 100;
                const globalMeanDiff = Math.round(Number(globDiff?.meanDiff || 0) * 100) / 100;
                const changed = localMeanDiff >= 2.0 || globalMeanDiff >= 1.2;
                clickEffect = {
                  ok: true,
                  local_mean_diff: localMeanDiff,
                  global_mean_diff: globalMeanDiff,
                  changed,
                  local_region: localRegion,
                  ...(changed ? {} : {
                    hint: '点击前后局部与全屏画面均几乎无变化（可能坐标偏移、按钮被遮挡/禁用或需要更长 after_ms），建议传 grid_overlay=true 复核像素坐标',
                  }),
                };
              } catch (diffErr) {
                clickEffect = {
                  ok: false,
                  changed: null,
                  error: diffErr?.message || String(diffErr),
                  local_region: localRegion,
                  hint: 'click_effect 差分计算失败（已显式暴露错误，不再静默归零）',
                };
              }
            }
          } finally {
            if (beforeClickCapId > 0) void winhelper.call('release_capture', { captureId: beforeClickCapId }, 2000).catch(() => {});
            if (afterCapId > 0) void winhelper.call('release_capture', { captureId: afterCapId }, 2000).catch(() => {});
          }
        }
      }
    } catch (e) {
      if (beforeClickCapId > 0) void winhelper.call('release_capture', { captureId: beforeClickCapId }, 2000).catch(() => {});
      return { ok: false, execution_mode: mode, action: actionDetail, error: `探索操作失败：${e.message || e}` };
    }

    const shot = await captureRunScreenshot('', {
      windowTitle: win?.title || title,
      hwnd: win?.hwnd || reqHwnd || 0,
      includeImage,
      includeOcr,
      executionMode: mode,
      gridOverlay,
      gridStep,
    });
    return {
      ...shot,
      action: actionDetail,
      ...(clickEffect ? { click_effect: clickEffect } : {}),
      reference_width: Number(shot?.capture?.original_width || shot?.window?.client_width || 0),
      reference_height: Number(shot?.capture?.original_height || shot?.window?.client_height || 0),
    };
  }

  async function inspectScreenRegion(opts = {}) {
    const mode = String(opts.execution_mode || opts.executionMode || 'local').trim().toLowerCase() === 'child_session'
      ? 'child_session'
      : 'local';
    const title = String(opts.window_title || opts.windowTitle || '').trim();
    const reg = parseExploreRegion(opts.region);
    const hasPoint = opts.x !== undefined && opts.y !== undefined && Number.isFinite(Number(opts.x)) && Number.isFinite(Number(opts.y));
    const includeOcr = opts.include_ocr !== false;
    const color = String(opts.color || '').trim();
    const tolerance = Math.max(0, Math.min(120, Number(opts.tolerance ?? 30)));
    const cfgSettings = configStore.getSettings?.() || {};

    let capInfo;
    try {
      capInfo = await acquireExploreCapture({
        windowTitle: title,
        className: opts.class_name || opts.className || '',
        processName: opts.process_name || opts.processName || '',
        hwnd: opts.hwnd || 0,
        exactTitle: Boolean(opts.exact_title || opts.exactTitle),
        allowIdeWindows: Boolean(opts.allow_ide_windows || opts.allowIdeWindows),
        executionMode: mode,
        allowScreen: Boolean(opts.allow_screen),
        imageBase64: opts.image_base64 || opts.image || '',
        captureName: opts.capture_name || opts.captureName || '',
        filePath: opts.file_path || opts.filePath || '',
      });
    } catch (e) {
      return { ok: false, execution_mode: mode, error: e.message || String(e) };
    }

    try {
      const capNameBase = path.basename(String(opts.capture_name || opts.captureName || ''));
      const rememberedOrig = capNameBase ? (captureOriginalSizes.get(capNameBase) || null) : null;
      const explicitRefW = Number(opts.reference_width || opts.referenceWidth || 0);
      const explicitRefH = Number(opts.reference_height || opts.referenceHeight || 0);
      let refW = explicitRefW > 0 ? explicitRefW : capInfo.width;
      let refH = explicitRefH > 0 ? explicitRefH : capInfo.height;
      let coordAutoScaled = false;

      // If inspecting a downscaled cap_*.jpg without explicit reference_width/height, and the caller passed
      // coordinates exceeding the downscaled image bounds but within the original window client bounds,
      // auto-adopt the original window resolution instead of silently clamping x/y to image edges!
      if (!(explicitRefW > 0 && explicitRefH > 0) && rememberedOrig
        && (rememberedOrig.width > capInfo.width || rememberedOrig.height > capInfo.height)) {
        const ptExceeds = hasPoint && (Number(opts.x) >= capInfo.width || Number(opts.y) >= capInfo.height);
        const regExceeds = Boolean(reg) && (reg.x + reg.w > capInfo.width + 2 || reg.y + reg.h > capInfo.height + 2);
        const withinOrig = (!hasPoint || (Number(opts.x) <= rememberedOrig.width && Number(opts.y) <= rememberedOrig.height))
          && (!reg || (reg.x < rememberedOrig.width && reg.y < rememberedOrig.height));
        if ((ptExceeds || regExceeds) && withinOrig) {
          refW = rememberedOrig.width;
          refH = rememberedOrig.height;
          coordAutoScaled = true;
        }
      }

      const sc = computeCoordScale(
        { refW, refH, fit: opts.coord_fit || opts.coordFit || 'stretch' },
        { width: capInfo.width, height: capInfo.height },
      );
      const physRegStr = reg ? (sc?.active ? toPhysicalRegion(reg.str, sc) : reg.str) : '';
      const physReg = physRegStr ? parseExploreRegion(physRegStr) : null;

      const readPt = async (px, py) => {
        const mapped = sc?.active ? toPhysicalPoint(px, py, sc) : { x: Number(px), y: Number(py) };
        const cx = Math.max(0, Math.min(Math.round(mapped.x), Math.max(0, capInfo.width - 1)));
        const cy = Math.max(0, Math.min(Math.round(mapped.y), Math.max(0, capInfo.height - 1)));
        const pr = await winhelper.call('read_pixel', { captureId: capInfo.captureId, x: cx, y: cy }, 5000);
        const logPt = sc?.active ? toLogicalPoint(cx, cy, sc) : { x: cx, y: cy };
        return {
          x: Math.round(logPt.x),
          y: Math.round(logPt.y),
          r: pr.r,
          g: pr.g,
          b: pr.b,
          hex: pr.hex,
          hsv: rgbToHsvDeg(pr.r, pr.g, pr.b),
        };
      };

      const pixelSamples = [];
      if (hasPoint) {
        pixelSamples.push({ label: 'point', ...(await readPt(Number(opts.x), Number(opts.y))) });
      }
      if (reg) {
        const pts = [
          ['center', reg.x + reg.w * 0.5, reg.y + reg.h * 0.5],
          ['top_left', reg.x + reg.w * 0.2, reg.y + reg.h * 0.2],
          ['top_right', reg.x + reg.w * 0.8, reg.y + reg.h * 0.2],
          ['bottom_left', reg.x + reg.w * 0.2, reg.y + reg.h * 0.8],
          ['bottom_right', reg.x + reg.w * 0.8, reg.y + reg.h * 0.8],
        ];
        for (const [label, px, py] of pts) {
          pixelSamples.push({ label, ...(await readPt(px, py)) });
        }
      }

      let colorRatioRes = null;
      if (color) {
        colorRatioRes = await winhelper.call('color_ratio', {
          captureId: capInfo.captureId,
          color,
          tolerance,
          region: physReg ? physReg.str : '',
          minRatio: 0,
          minCount: 1,
        }, 8000).catch(() => null);
      }

      let ocrResult = null;
      if (includeOcr && (physReg || String(opts.ocr_profile || opts.ocrProfile || '').trim())) {
        const reqProfile = String(opts.ocr_profile || opts.ocrProfile || 'auto').trim();
        const vlmPrompt = String(opts.vlm_prompt || opts.vlmPrompt || '').trim();
        const strictProfile = Boolean(opts.strict_profile || opts.strictProfile);
        const cropRes = await winhelper.call('save_ocr_crop', {
          captureId: capInfo.captureId,
          region: physReg ? physReg.str : '',
          scale: physReg ? Number(opts.scale || 2) : 1,
        }, 15000).catch(() => null);
        if (cropRes && cropRes.path) {
          const ocr = await ocrFile(cropRes.path, {
            offsetX: cropRes.offsetX,
            offsetY: cropRes.offsetY,
            scale: cropRes.scale,
            pad: cropRes.pad,
            keepFile: false,
            backend: cfgSettings.ocr_backend || 'auto',
            modelDir: cfgSettings.ocr_model_dir || '',
            accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
            visionProPath: cfgSettings.vision_pro_path || '',
            vlm: cfgSettings.ocr_vlm || null,
            profile: reqProfile,
            prompt: vlmPrompt,
            strictProfile,
          }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
          if (ocr && ocr.ok) {
            const rawLines = (ocr.lines || []).slice(0, 50);
            const scaledLines = sc?.active ? toLogicalOcrLines(rawLines, sc) : rawLines;
            ocrResult = {
              text: scaledLines.map((l) => l.text).join('\n'),
              lines: scaledLines,
              backend: ocr.backend || '',
              requested_profile: ocr.requested_profile || reqProfile,
              actual_profile: ocr.actual_profile || ocr.backend || '',
              ...(ocr.fallback_reason ? { fallback_reason: ocr.fallback_reason } : {}),
              ...(ocr.vlm_text ? { vlm_text: ocr.vlm_text } : {}),
            };
          } else if (ocr && ocr.error) {
            ocrResult = {
              ok: false,
              error: ocr.error,
              requested_profile: ocr.requested_profile || reqProfile,
              actual_profile: ocr.actual_profile || 'unavailable',
            };
          }
        }
      }

      const colorCenter = colorRatioRes && sc?.active
        ? toLogicalPoint(Number(colorRatioRes.centerX || 0), Number(colorRatioRes.centerY || 0), sc)
        : (colorRatioRes ? { x: Number(colorRatioRes.centerX || 0), y: Number(colorRatioRes.centerY || 0) } : null);
      const downscaledUnscaled = Boolean(rememberedOrig && !sc?.active
        && (rememberedOrig.width > capInfo.width || rememberedOrig.height > capInfo.height));

      return {
        ok: true,
        execution_mode: mode,
        window: {
          title: capInfo.win.title,
          hwnd: capInfo.win.hwnd || 0,
          client_width: capInfo.width,
          client_height: capInfo.height,
        },
        image_size: { width: capInfo.width, height: capInfo.height },
        reference_width: refW,
        reference_height: refH,
        scaled: Boolean(sc?.active),
        ...(coordAutoScaled ? { coord_auto_scaled: true } : {}),
        ...(downscaledUnscaled ? {
          original_size: { width: rememberedOrig.width, height: rememberedOrig.height },
          coord_hint: `该已保存截图已从 ${rememberedOrig.width}x${rememberedOrig.height} 缩放为 ${capInfo.width}x${capInfo.height}；若传入原窗口基准坐标，请同时传 reference_width=${rememberedOrig.width}, reference_height=${rememberedOrig.height}`,
        } : {}),
        region: reg ? reg.str : '',
        pixel_samples: pixelSamples,
        ...(colorRatioRes ? {
          color_ratio: {
            color,
            tolerance,
            ratio: Number(colorRatioRes.ratio || 0),
            count: Number(colorRatioRes.count || 0),
            center_x: Math.round(colorCenter.x),
            center_y: Math.round(colorCenter.y),
          },
        } : {}),
        ...(ocrResult ? { ocr: ocrResult } : {}),
      };
    } finally {
      if (capInfo?.captureId > 0) {
        void winhelper.call('release_capture', { captureId: capInfo.captureId }, 3000).catch(() => {});
      }
    }
  }

  /**
   * GAP-125: Offline batch `meo.scan` & declarative grid-matrix evaluator on a saved capture, local image,
   * UI graph reference, or live window frame. Reuses the exact native `winhelper.scan` + `buildScanChecks` +
   * `createGridBoard.cellSubRegion` kernels so offline calibration matches runtime `meo.scan` bit-for-bit.
   */
  async function evaluateScanOnCapture(opts = {}) {
    const mode = String(opts.execution_mode || opts.executionMode || 'local').trim().toLowerCase() === 'child_session'
      ? 'child_session'
      : 'local';
    const rawChecks = Array.isArray(opts.checks) ? opts.checks : [];
    const gridCfg = (opts.grid && typeof opts.grid === 'object') ? opts.grid : null;
    if (rawChecks.length === 0 && !gridCfg) {
      return { ok: false, error: '至少需要提供 checks 数组或 grid 网格矩阵配置之一' };
    }

    let capInfo;
    try {
      capInfo = await acquireExploreCapture({
        windowTitle: String(opts.window_title || opts.windowTitle || '').trim(),
        className: opts.class_name || opts.className || '',
        processName: opts.process_name || opts.processName || '',
        hwnd: opts.hwnd || 0,
        exactTitle: Boolean(opts.exact_title || opts.exactTitle),
        allowIdeWindows: Boolean(opts.allow_ide_windows || opts.allowIdeWindows),
        executionMode: mode,
        allowScreen: Boolean(opts.allow_screen),
        imageBase64: opts.image_base64 || opts.image || '',
        captureName: opts.capture_name || opts.captureName || '',
        filePath: opts.file_path || opts.filePath || '',
      });
    } catch (e) {
      return { ok: false, execution_mode: mode, error: e.message || String(e) };
    }

    try {
      const refW = Number(opts.reference_width || opts.referenceWidth || 0) || capInfo.width;
      const refH = Number(opts.reference_height || opts.referenceHeight || 0) || capInfo.height;
      const sc = computeCoordScale(
        { refW, refH, fit: opts.coord_fit || 'stretch' },
        { width: capInfo.width, height: capInfo.height },
      );

      const allChecks = [...rawChecks];
      let gridMeta = null;
      const gridCellCheckIds = new Set();

      if (gridCfg) {
        const preds = (gridCfg.predicates && typeof gridCfg.predicates === 'object')
          ? Object.entries(gridCfg.predicates)
          : [];
        if (preds.length === 0) {
          return { ok: false, error: 'grid.predicates 不能为空（请至少声明一个网格采样谓词，如 intact / target）' };
        }
        const board = createGridBoard(null, gridCfg);
        const defaultSz = Math.max(6, Math.round(Number(gridCfg.cellSampleSize ?? gridCfg.sampleSize ?? 28)));
        const GEOM_KEYS = new Set(['subRect', 'anchorX', 'anchorY', 'sampleSize', 'offsetX', 'offsetY', 'dx', 'dy', 'w', 'h', 'width', 'height']);
        const cellList = Array.isArray(gridCfg.cells)
          ? gridCfg.cells
          : (() => {
            const arr = [];
            for (let r = 0; r < board.rows; r += 1) {
              for (let c = 0; c < board.cols; c += 1) arr.push([r, c]);
            }
            return arr;
          })();

        for (const [r, c] of cellList) {
          for (const [tag, spec] of preds) {
            const id = `__grid_${tag}_${r}_${c}`;
            const reg = board.cellSubRegion(r, c, spec, defaultSz);
            const cleanSpec = {};
            for (const [k, v] of Object.entries(spec || {})) {
              if (!GEOM_KEYS.has(k)) cleanSpec[k] = v;
            }
            allChecks.push({
              id,
              kind: spec?.kind || 'hsv_ratio',
              region: reg,
              minRatio: Number(spec?.minRatio ?? spec?.threshold ?? 0.12),
              ...cleanSpec,
            });
            gridCellCheckIds.add(id);
          }
        }
        gridMeta = { rows: board.rows, cols: board.cols, preds, cellList };
      }

      const evalCtx = {
        window: { client_width: capInfo.width, client_height: capInfo.height },
        getCoordScale: () => sc,
        asset: async (name) => (typeof storage?.getAsset === 'function' ? storage.getAsset(name) : null),
      };
      const { nativeChecks } = await buildScanChecks(evalCtx, allChecks);
      if (nativeChecks.length === 0) {
        return { ok: false, error: '没有可执行的原生视觉规则（请检查 checks/grid 的 kind 与参数）' };
      }

      const t0 = Date.now();
      const rawRes = await winhelper.call('scan', {
        captureId: capInfo.captureId,
        checks: nativeChecks,
      }, 20000);
      const evalMs = Date.now() - t0;
      const scaledResults = scaleScanResults(rawRes?.results || {}, sc);

      let gridSummary = null;
      if (gridMeta) {
        gridSummary = {};
        const topK = Math.max(1, Math.min(20, Math.round(Number(opts.top_k ?? 5))));
        for (const [tag, spec] of gridMeta.preds) {
          const minR = Number(spec?.minRatio ?? spec?.threshold ?? 0.12);
          const matrix = Array.from({ length: gridMeta.rows }, () => Array(gridMeta.cols).fill(null));
          const entries = [];
          let matchedCount = 0;
          let sum = 0;
          for (const [r, c] of gridMeta.cellList) {
            const item = scaledResults[`__grid_${tag}_${r}_${c}`] || {};
            const hasNum = item.ratio !== undefined && item.ratio !== null && Number.isFinite(Number(item.ratio));
            const ratio = hasNum ? Math.round(Number(item.ratio) * 10000) / 10000 : (item.matched ? 1 : 0);
            const matched = hasNum ? ratio >= minR : Boolean(item.matched ?? item.found);
            if (matched) matchedCount += 1;
            matrix[r][c] = Math.round(ratio * 1000) / 1000;
            sum += ratio;
            entries.push({ r, c, ratio, matched });
          }
          const sorted = [...entries].sort((a, b) => b.ratio - a.ratio);
          const asc = [...sorted].reverse();
          const mid = Math.floor(asc.length / 2);
          const p50 = asc.length === 0 ? 0 : (asc.length % 2 === 1 ? asc[mid].ratio : Math.round(((asc[mid - 1].ratio + asc[mid].ratio) / 2) * 10000) / 10000);
          gridSummary[tag] = {
            rows: gridMeta.rows,
            cols: gridMeta.cols,
            total_cells: entries.length,
            matched_count: matchedCount,
            threshold: minR,
            min: asc.length ? asc[0].ratio : 0,
            max: sorted.length ? sorted[0].ratio : 0,
            p50,
            mean: entries.length ? Math.round((sum / entries.length) * 10000) / 10000 : 0,
            top: sorted.slice(0, topK),
            bottom: asc.slice(0, topK),
            matrix,
          };
        }
      }

      const includeCellResults = Boolean(opts.include_cell_results);
      const outResults = {};
      for (const [k, v] of Object.entries(scaledResults)) {
        if (!includeCellResults && gridCellCheckIds.has(k)) continue;
        outResults[k] = v;
      }

      return {
        ok: true,
        source: capInfo.source || mode,
        image_size: { width: capInfo.width, height: capInfo.height },
        reference_size: { width: refW, height: refH },
        scaled: Boolean(sc?.active),
        checks_evaluated: nativeChecks.length,
        eval_ms: evalMs,
        ...(Object.keys(outResults).length > 0 ? { results: outResults } : {}),
        ...(gridSummary ? { grid_summary: gridSummary } : {}),
      };
    } finally {
      if (capInfo?.captureId > 0) {
        void winhelper.call('release_capture', { captureId: capInfo.captureId }, 3000).catch(() => {});
      }
    }
  }

  /**
   * P1 Offline Batch Vision & OCR Regression Lab:
   * Evaluates native template/HSV/color/grid checks and/or OCR ROIs across up to 16 offline
   * positive & negative screenshots in a single call, reporting pass_rate, FP/FN counts & timings.
   */
  async function testVisionOffline(opts = {}) {
    const rawSamples = Array.isArray(opts.samples) ? opts.samples : [];
    if (rawSamples.length === 0) {
      return { ok: false, error: 'samples 不能为空，请提供至少 1 张离线截屏/图片样本（支持正负样本混测）' };
    }
    if (rawSamples.length > 16) {
      return { ok: false, error: `单次离线批测最多 16 张样本，当前 ${rawSamples.length} 张` };
    }
    const checks = Array.isArray(opts.checks) ? opts.checks : [];
    const grid = (opts.grid && typeof opts.grid === 'object') ? opts.grid : null;
    const ocrRegions = Array.isArray(opts.ocr_regions) ? opts.ocr_regions : [];
    if (checks.length === 0 && !grid && ocrRegions.length === 0) {
      return { ok: false, error: '至少需要提供 checks、grid 或 ocr_regions 中的一种评测规则' };
    }

    const cfgSettings = configStore.getSettings?.() || {};
    const sampleResults = [];
    let passedSamples = 0;
    let failedSamples = 0;
    let falsePositives = 0;
    let falseNegatives = 0;
    let totalMs = 0;

    for (let i = 0; i < rawSamples.length; i += 1) {
      const s = rawSamples[i] || {};
      const label = String(s.label || s.capture_name || (s.file_path ? path.basename(s.file_path) : `sample_${i + 1}`));
      if (!s.capture_name && !s.file_path && !s.image_base64) {
        sampleResults.push({ index: i, label, ok: false, error: '样本缺少 capture_name / file_path / image_base64' });
        failedSamples += 1;
        continue;
      }

      const t0 = Date.now();
      let scanRes = null;
      if (checks.length > 0 || grid) {
        scanRes = await evaluateScanOnCapture({
          capture_name: s.capture_name || '',
          file_path: s.file_path || '',
          image_base64: s.image_base64 || '',
          reference_width: s.reference_width || opts.reference_width || 0,
          reference_height: s.reference_height || opts.reference_height || 0,
          coord_fit: opts.coord_fit || 'stretch',
          checks,
          grid,
          top_k: opts.top_k,
        });
      }

      const ocrOut = [];
      let ocrAllMatched = true;
      if (ocrRegions.length > 0) {
        let capInfo = null;
        try {
          capInfo = await acquireExploreCapture({
            captureName: s.capture_name || '',
            filePath: s.file_path || '',
            imageBase64: s.image_base64 || '',
          });
          const refW = Number(s.reference_width || opts.reference_width || 0) || capInfo.width;
          const refH = Number(s.reference_height || opts.reference_height || 0) || capInfo.height;
          const sc = computeCoordScale({ refW, refH, fit: opts.coord_fit || 'stretch' }, { width: capInfo.width, height: capInfo.height });

          for (let rIdx = 0; rIdx < ocrRegions.length; rIdx += 1) {
            const rSpec = ocrRegions[rIdx] || {};
            const rid = String(rSpec.id || `ocr_${rIdx + 1}`);
            const parsedReg = parseExploreRegion(rSpec.region);
            let physReg = '';
            if (parsedReg) {
              const rx = sc?.active ? Math.round(parsedReg.x * sc.sx + (sc.ox || 0)) : parsedReg.x;
              const ry = sc?.active ? Math.round(parsedReg.y * sc.sy + (sc.oy || 0)) : parsedReg.y;
              const rw = sc?.active ? Math.max(1, Math.round(parsedReg.w * sc.sx)) : parsedReg.w;
              const rh = sc?.active ? Math.max(1, Math.round(parsedReg.h * sc.sy)) : parsedReg.h;
              physReg = `${rx},${ry},${rw},${rh}`;
            }
            const cropRes = await winhelper.call('save_ocr_crop', {
              captureId: capInfo.captureId,
              region: physReg,
              scale: Number(rSpec.scale || (physReg ? 2 : 1)),
            }, 15000).catch(() => null);

            if (!cropRes?.path) {
              ocrAllMatched = false;
              ocrOut.push({ id: rid, ok: false, matched: false, error: 'OCR 区域裁剪失败' });
              continue;
            }
            const ocr = await ocrFile(cropRes.path, {
              offsetX: cropRes.offsetX,
              offsetY: cropRes.offsetY,
              scale: cropRes.scale,
              pad: cropRes.pad,
              keepFile: false,
              backend: cfgSettings.ocr_backend || 'auto',
              modelDir: cfgSettings.ocr_model_dir || '',
              accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
              visionProPath: cfgSettings.vision_pro_path || '',
              vlm: cfgSettings.ocr_vlm || null,
              profile: String(rSpec.profile || 'auto'),
            }).catch((e) => ({ ok: false, error: e?.message || String(e) }));

            const textJoined = ocr?.ok ? (ocr.lines || []).map((l) => l.text).join(' ').trim() : '';
            let matched = Boolean(ocr?.ok && textJoined.length > 0);
            if (matched && rSpec.expect_contains) {
              matched = textJoined.toLowerCase().includes(String(rSpec.expect_contains).toLowerCase());
            }
            if (matched && rSpec.expect_regex) {
              try {
                matched = new RegExp(String(rSpec.expect_regex), 'i').test(textJoined);
              } catch {
                matched = false;
              }
            }
            if (!matched) ocrAllMatched = false;
            ocrOut.push({
              id: rid,
              ok: Boolean(ocr?.ok),
              matched,
              text: textJoined,
              lines: (ocr?.lines || []).slice(0, 15).map((l) => ({ text: l.text, score: l.score })),
              ...(ocr?.error ? { error: ocr.error } : {}),
            });
          }
        } catch (e) {
          ocrAllMatched = false;
          ocrOut.push({ id: 'capture', ok: false, matched: false, error: e.message || String(e) });
        } finally {
          if (capInfo?.captureId > 0) {
            void winhelper.call('release_capture', { captureId: capInfo.captureId }, 3000).catch(() => {});
          }
        }
      }

      const elapsedMs = Date.now() - t0;
      totalMs += elapsedMs;

      const scanMatchedList = scanRes?.ok && scanRes.results
        ? Object.values(scanRes.results).map((v) => Boolean(v?.matched ?? v?.found))
        : [];
      const scanAllMatched = scanRes ? (Boolean(scanRes.ok) && (scanMatchedList.length === 0 || scanMatchedList.every(Boolean))) : true;
      const overallMatched = scanAllMatched && ocrAllMatched;

      let passed = Boolean((!scanRes || scanRes.ok) && overallMatched);
      if (s.expected_match === true || s.expected_match === false) {
        passed = overallMatched === s.expected_match;
        if (s.expected_match === false && overallMatched === true) falsePositives += 1;
        if (s.expected_match === true && overallMatched === false) falseNegatives += 1;
      }
      if (passed) passedSamples += 1;
      else failedSamples += 1;

      sampleResults.push({
        index: i,
        label,
        ok: !scanRes || Boolean(scanRes.ok),
        matched: overallMatched,
        ...(s.expected_match !== undefined ? { expected_match: Boolean(s.expected_match) } : {}),
        passed,
        elapsed_ms: elapsedMs,
        ...(scanRes ? { scan: scanRes.results || scanRes.grid_summary || null, image_size: scanRes.image_size, ...(scanRes.error ? { scan_error: scanRes.error } : {}) } : {}),
        ...(ocrRegions.length > 0 ? { ocr: ocrOut } : {}),
      });
    }

    return {
      ok: true,
      summary: {
        total_samples: rawSamples.length,
        passed_samples: passedSamples,
        failed_samples: failedSamples,
        false_positives: falsePositives,
        false_negatives: falseNegatives,
        pass_rate: rawSamples.length ? Math.round((passedSamples / rawSamples.length) * 1000) / 10 : 0,
        avg_ms: rawSamples.length ? Math.round(totalMs / rawSamples.length) : 0,
      },
      samples: sampleResults,
    };
  }

  /**
   * P1 Read-Only Offline Script Snippet Sandbox:
   * Runs a short MeoScript snippet inside sandbox.js's isolated vm.Context with dryRun=true
   * and an optional static offline capture bound to meo.ocr / meo.scan / meo.findImage / meo.getColor.
   * Zero real desktop input, zero filesystem writes, zero child_process execution, strict timeout.
   */
  async function evalFlowSnippet(opts = {}) {
    const code = String(opts.script || '').trim();
    if (!code) return { ok: false, error: '缺少 script 脚本代码片段' };
    const timeoutMs = Math.max(500, Math.min(15000, Math.trunc(Number(opts.timeout_ms || 8000))));
    const cfgSettings = configStore.getSettings?.() || {};

    let flow = null;
    if (opts.flow_id && storage?.loadFlow) {
      try { flow = await storage.loadFlow(opts.flow_id); } catch { flow = null; }
    }

    let capInfo = null;
    const hasStaticImage = Boolean(opts.capture_name || opts.file_path || opts.image_base64);
    if (hasStaticImage) {
      try {
        capInfo = await acquireExploreCapture({
          captureName: opts.capture_name || '',
          filePath: opts.file_path || '',
          imageBase64: opts.image_base64 || '',
        });
      } catch (e) {
        return { ok: false, error: `加载离线截图失败：${e.message || e}` };
      }
    }

    const logs = [];
    const vars = {};
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; }, timeoutMs);
    if (timer.unref) timer.unref();

    const refW = Number(opts.reference_width || flow?.reference_width || capInfo?.width || 1920);
    const refH = Number(opts.reference_height || flow?.reference_height || capInfo?.height || 1080);
    const sc = capInfo
      ? computeCoordScale({ refW, refH, fit: opts.coord_fit || 'stretch' }, { width: capInfo.width, height: capInfo.height })
      : null;

    const staticCapObj = capInfo ? {
      captureId: capInfo.captureId,
      width: capInfo.width,
      height: capInfo.height,
      client_width: capInfo.width,
      client_height: capInfo.height,
    } : null;

    const denyActuator = () => {
      throw new Error('[只读沙盒] eval_flow_snippet 仅允许只读视觉、OCR 与逻辑计算，禁止实机键鼠操控或外部命令');
    };

    const readonlyHost = {
      scan: async (params = {}) => {
        if (!capInfo) throw new Error('[只读沙盒] 未绑定离线截图（请传 capture_name / file_path / ui_graph_ref）');
        return winhelper.call('scan', { captureId: capInfo.captureId, checks: params.checks || [] }, timeoutMs);
      },
      checkPixels: async (captureId, points, mode) => {
        if (!capInfo) throw new Error('[只读沙盒] 未绑定离线截图');
        return winhelper.call('check_pixels', { captureId: captureId || capInfo.captureId, points, mode }, timeoutMs);
      },
      getColor: async (captureId, x, y) => {
        if (!capInfo) throw new Error('[只读沙盒] 未绑定离线截图');
        return winhelper.call('get_color', { captureId: captureId || capInfo.captureId, x, y }, timeoutMs);
      },
      colorRatio: async (captureId, optsIn = {}) => {
        if (!capInfo) throw new Error('[只读沙盒] 未绑定离线截图');
        return winhelper.call('color_ratio', { captureId: captureId || capInfo.captureId, ...optsIn }, timeoutMs);
      },
      hsvColorRatio: async (captureId, optsIn = {}) => {
        if (!capInfo) throw new Error('[只读沙盒] 未绑定离线截图');
        return winhelper.call('hsv_ratio', { captureId: captureId || capInfo.captureId, ...optsIn }, timeoutMs);
      },
      matchTemplate: async (captureId, asset, threshold, region, extra = {}) => {
        if (!capInfo) throw new Error('[只读沙盒] 未绑定离线截图');
        const assetPath = typeof asset === 'string' ? asset : (asset?.path || '');
        if (!assetPath) return { found: false, score: 0, error: '素材不存在' };
        return winhelper.call('match_template', {
          captureId: captureId || capInfo.captureId,
          templatePath: assetPath,
          threshold: Number(threshold ?? 0.8),
          region: region || '',
          ...extra,
        }, timeoutMs);
      },
      ocr: async (captureId, region = '', lang = '', extra = {}) => {
        if (!capInfo) throw new Error('[只读沙盒] 未绑定离线截图');
        const cropRes = await winhelper.call('save_ocr_crop', {
          captureId: captureId || capInfo.captureId,
          region: region || '',
          scale: Number(extra?.scale || (region ? 2 : 1)),
        }, timeoutMs);
        if (!cropRes?.path) return { ok: false, text: '', lines: [] };
        const ocr = await ocrFile(cropRes.path, {
          offsetX: cropRes.offsetX,
          offsetY: cropRes.offsetY,
          scale: cropRes.scale,
          pad: cropRes.pad,
          keepFile: false,
          backend: cfgSettings.ocr_backend || 'auto',
          modelDir: cfgSettings.ocr_model_dir || '',
          accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
          visionProPath: cfgSettings.vision_pro_path || '',
          vlm: cfgSettings.ocr_vlm || null,
          profile: String(extra?.profile || 'auto'),
        });
        return {
          ok: Boolean(ocr?.ok),
          text: (ocr?.lines || []).map((l) => l.text).join('\n'),
          lines: ocr?.lines || [],
        };
      },
      runProgram: denyActuator,
      exec: denyActuator,
      focusWindow: denyActuator,
      key: denyActuator,
      click: denyActuator,
    };

    const readonlyCtx = {
      dryRun: true,
      executionMode: 'local',
      isChildSession: false,
      flow: flow || { id: 'snippet', project: opts.project || 'global', settings: {} },
      settings: cfgSettings,
      opts: flow ? effectiveOptions(flow) : {},
      params: flow ? effectiveParams(flow) : {},
      vars,
      window: staticCapObj ? { title: 'offline-capture', hwnd: 0, client_width: capInfo.width, client_height: capInfo.height } : null,
      runtime: { runId: 'eval_snippet' },
      host: readonlyHost,
      checkStop: () => { if (timedOut) throw new StopRun(`沙盒执行超时 (${timeoutMs}ms)`); },
      gate: async () => { if (timedOut) throw new StopRun(`沙盒执行超时 (${timeoutMs}ms)`); },
      getVar: (k, def = null) => (Object.prototype.hasOwnProperty.call(vars, k) ? vars[k] : def),
      setVar: (k, v) => { vars[k] = v; },
      log: (msg, level = 'info') => {
        if (logs.length < 100) logs.push({ level: String(level || 'info'), message: String(msg ?? '').slice(0, 600) });
      },
      capture: async () => staticCapObj,
      resolveWindow: async () => readonlyCtx.window,
      getCoordScale: () => sc,
      effectiveInputMode: () => 'foreground',
      isBgFallbackEnabled: () => false,
      asset: async (name) => (typeof storage?.getAsset === 'function' ? storage.getAsset(name) : null),
      evalScope: (extra = {}) => ({ vars, opt: readonlyCtx.opts, param: readonlyCtx.params, ...extra }),
      dispatchClick: denyActuator,
      dispatchKey: denyActuator,
      dispatchCombo: denyActuator,
      dispatchText: denyActuator,
      dispatchScroll: denyActuator,
      dispatchMouseButton: denyActuator,
    };

    const t0 = Date.now();
    try {
      const out = await runScriptBody(readonlyCtx, code, {
        inputs: (opts.inputs && typeof opts.inputs === 'object') ? opts.inputs : {},
      });
      return {
        ok: true,
        result: safeValue(out?.outputs?.result ?? null),
        data: safeValue(out?.outputs?.data ?? null),
        vars: safeValue(vars),
        logs,
        elapsed_ms: Date.now() - t0,
        ...(capInfo ? { image_size: { width: capInfo.width, height: capInfo.height } } : {}),
      };
    } catch (e) {
      return {
        ok: false,
        error: e?.message || String(e),
        logs,
        elapsed_ms: Date.now() - t0,
      };
    } finally {
      clearTimeout(timer);
      if (capInfo?.captureId > 0) {
        void winhelper.call('release_capture', { captureId: capInfo.captureId }, 3000).catch(() => {});
      }
    }
  }

  async function saveAssetFromCapture(opts = {}) {
    const mode = String(opts.execution_mode || opts.executionMode || 'local').trim().toLowerCase() === 'child_session'
      ? 'child_session'
      : 'local';
    const title = String(opts.window_title || opts.windowTitle || '').trim();
    const rawName = String(opts.asset_name || opts.name || '').trim();
    if (!rawName) return { ok: false, error: '缺少 asset_name（素材文件名，如 btn_claim.png）' };
    const assetName = /\.(png|jpg|jpeg|webp)$/i.test(rawName) ? rawName : `${rawName}.png`;
    const reg = parseExploreRegion(opts.region);
    if (!reg) return { ok: false, error: '缺少合法的裁剪区域 region（格式 "x,y,w,h" 或 {x,y,w,h}）' };

    let capInfo;
    try {
      capInfo = await acquireExploreCapture({
        windowTitle: title,
        className: opts.class_name || opts.className || '',
        processName: opts.process_name || opts.processName || '',
        hwnd: opts.hwnd || 0,
        exactTitle: Boolean(opts.exact_title || opts.exactTitle),
        allowIdeWindows: Boolean(opts.allow_ide_windows || opts.allowIdeWindows),
        executionMode: mode,
        allowScreen: Boolean(opts.allow_screen),
        imageBase64: opts.image_base64 || opts.image || '',
        captureName: opts.capture_name || opts.captureName || '',
        filePath: opts.file_path || opts.filePath || '',
      });
    } catch (e) {
      return { ok: false, execution_mode: mode, error: e.message || String(e) };
    }

    try {
      const enc = await winhelper.call('encode', { captureId: capInfo.captureId, format: 'png', maxWidth: 0 }, 15000);
      if (!enc || !enc.png) return { ok: false, error: '无损 PNG 编码失败' };
      const cropped = await winhelper.call('crop_image', {
        image: enc.png,
        x: reg.x,
        y: reg.y,
        w: reg.w,
        h: reg.h,
        format: 'png',
      }, 10000);
      if (!cropped || !cropped.image) return { ok: false, error: '裁剪素材失败' };
      const saved = await storage.saveAssetBase64(assetName, cropped.image, {
        project: String(opts.project || '').trim(),
        note: String(opts.note || '').trim(),
      });
      broadcast({ type: 'assets_updated', name: saved.name });
      return {
        ok: true,
        execution_mode: mode,
        asset: saved,
        region: reg.str,
        width: cropped.width || reg.w,
        height: cropped.height || reg.h,
        reference_width: capInfo.width,
        reference_height: capInfo.height,
        ...(opts.include_preview !== false ? { image_base64: cropped.image, mime: 'image/png' } : {}),
      };
    } finally {
      if (capInfo?.captureId > 0) {
        void winhelper.call('release_capture', { captureId: capInfo.captureId }, 3000).catch(() => {});
      }
    }
  }

  /**
   * GAP-51: Generic Action-Effect Causal Probe.
   * Captures a baseline frame, executes a single candidate input action (key / hold_key / combo / click /
   * mouse_button / hold_mouse / move_relative / noop), samples post-action frames at 5-30 FPS, and quantifies
   * full-frame & per-ROI pixel deltas, onset/peak latency, and optional sensor before->after transitions.
   */
  async function probeActionEffect(opts = {}) {
    const mode = String(opts.execution_mode || opts.executionMode || 'local').trim().toLowerCase() === 'child_session'
      ? 'child_session'
      : 'local';
    const title = String(opts.window_title || opts.windowTitle || '').trim();
    const action = String(opts.action || 'key').trim().toLowerCase();
    const observeMs = Math.max(150, Math.min(4000, Number(opts.observe_ms ?? 900)));
    const fps = Math.max(5, Math.min(30, Number(opts.fps ?? 15)));
    const diffThreshold = Math.max(0.2, Math.min(80, Number(opts.diff_threshold ?? 2.5)));
    const includeKeyframes = opts.include_keyframes !== false;
    const captureMode = mode === 'child_session' ? 'auto' : String(opts.capture_mode || 'fast_screen').trim().toLowerCase();

    const refW = Math.max(0, Math.round(Number(opts.reference_width || 0)));
    const refH = Math.max(0, Math.round(Number(opts.reference_height || 0)));

    let bridge = null;
    if (mode === 'child_session') {
      if (!childSessionRef || !childSessionRef.getStatus().connected) {
        return { ok: false, execution_mode: mode, error: '子会话未连接，无法执行因果探针' };
      }
      bridge = childSessionRef.getBridge();
    }

    const probeQuery = {
      title,
      ...(opts.class_name || opts.className ? { class_name: String(opts.class_name || opts.className).trim() } : {}),
      ...(opts.process_name || opts.processName ? { process_name: String(opts.process_name || opts.processName).trim() } : {}),
      ...(Number(opts.hwnd || 0) > 0 ? { hwnd: Number(opts.hwnd) } : {}),
      ...(opts.exact_title || opts.exactTitle ? { exact_title: true } : {}),
    };
    const hasProbeFilter = Boolean(probeQuery.title || probeQuery.class_name || probeQuery.process_name || probeQuery.hwnd);
    const allowIde = Boolean(opts.allow_ide_windows || opts.allowIdeWindows);
    let win = null;
    let probeResolveErr = '';
    if (hasProbeFilter) {
      const res = await resolveProbeWindow({
        mode: bridge ? 'child_session' : 'local',
        bridge,
        winhelper,
        query: probeQuery,
        allowIdeWindows: allowIde,
      });
      win = res.window;
      if (!res.found) probeResolveErr = res.error || '';
    } else if (!bridge) {
      const list = await winhelper.call('list_windows', {}, 8000);
      win = Array.isArray(list) ? list[0] : null;
    }
    if (!win || !win.hwnd) {
      return { ok: false, execution_mode: mode, error: probeResolveErr || `未找到目标窗口「${title || '(前台窗口)'}」` };
    }
    if (action !== 'noop' && win.uipi_blocked) {
      return {
        ok: false,
        execution_mode: mode,
        uipi_blocked: true,
        window: win,
        error: `权限不匹配（UIPI 拦截）：目标窗口「${win.title}」（PID ${win.pid || '?'}）以管理员权限运行，而当前妙妙助手为普通权限，Windows 会静默丢弃全部 SendInput 键鼠操作！请以管理员身份重启妙妙助手后再试。`,
      };
    }

    const cw = Number(win.client_width || win.width || 1920);
    const ch = Number(win.client_height || win.height || 1080);
    const sx = (refW > 0 && cw > 0) ? (cw / refW) : 1;
    const sy = (refH > 0 && ch > 0) ? (ch / refH) : 1;

    function scaleRegionStr(rawReg) {
      const parsed = parseExploreRegion(rawReg);
      if (!parsed) return '';
      const x = Math.max(0, Math.min(cw - 1, Math.round(parsed.x * sx)));
      const y = Math.max(0, Math.min(ch - 1, Math.round(parsed.y * sy)));
      const w = Math.max(1, Math.min(cw - x, Math.round(parsed.w * sx)));
      const h = Math.max(1, Math.min(ch - y, Math.round(parsed.h * sy)));
      return `${x},${y},${w},${h}`;
    }

    const watchRegions = (Array.isArray(opts.watch_regions) ? opts.watch_regions : [])
      .map((r, idx) => {
        if (typeof r === 'string') {
          const str = scaleRegionStr(r);
          return str ? { id: `roi_${idx + 1}`, region: str } : null;
        }
        if (r && typeof r === 'object') {
          const str = scaleRegionStr(r.region || r);
          return str ? { id: String(r.id || r.name || `roi_${idx + 1}`), region: str } : null;
        }
        return null;
      })
      .filter(Boolean);

    const rawSensors = Array.isArray(opts.sensors) ? opts.sensors : [];
    const sensors = rawSensors.map((s, idx) => {
      const check = { ...(s || {}), id: String(s?.id || `s_${idx + 1}`) };
      if (check.region) check.region = scaleRegionStr(check.region) || check.region;
      if (Number.isFinite(Number(check.cx)) && sx !== 1) check.cx = Math.round(Number(check.cx) * sx);
      if (Number.isFinite(Number(check.cy)) && sy !== 1) check.cy = Math.round(Number(check.cy) * sy);
      return check;
    });

    async function grabFrame() {
      if (bridge) {
        const cap = await bridge.captureClient(win.hwnd, 'auto');
        if (!cap?.ok || !cap.image) throw new Error('子会话抓帧失败');
        const imp = await winhelper.call('import_capture', { data: cap.image || cap.data }, 8000);
        return { captureId: Number(imp.captureId || 0), width: Number(imp.width || cw), height: Number(imp.height || ch) };
      }
      const cap = await winhelper.call('capture_client', { hwnd: win.hwnd, mode: captureMode }, 8000);
      if (!cap || !cap.captureId) throw new Error('目标窗口抓帧失败');
      return { captureId: Number(cap.captureId), width: Number(cap.width || cw), height: Number(cap.height || ch) };
    }

    async function releaseId(id) {
      if (id > 0) await winhelper.call('release_capture', { captureId: id }, 3000).catch(() => {});
    }

    if (opts.focus !== false) {
      if (bridge) await bridge.focusWindow(win.hwnd).catch(() => {});
      else await winhelper.call('focus_window', { hwnd: win.hwnd }, 4000).catch(() => {});
      await new Promise((r) => setTimeout(r, 90));
    }

    let beforeCap = null;
    let peakCapId = 0;
    let lastCapId = 0;
    const heldReleaseFns = [];

    try {
      beforeCap = await grabFrame();
      let beforeSensors = null;
      if (sensors.length > 0) {
        const scRes = await winhelper.call('scan', { captureId: beforeCap.captureId, checks: sensors }, 8000).catch(() => null);
        beforeSensors = scRes?.results || null;
      }

      const t0 = Date.now();
      const actionDetail = { action };

      // Dispatch candidate action
      if (action === 'key' || action === 'hold_key') {
        const key = String(opts.key || '').trim();
        if (!key) return { ok: false, error: 'action="key"/"hold_key" 缺少 key 参数' };
        const holdSec = Math.max(0.02, Math.min(3.0, Number(opts.hold_ms ?? (action === 'hold_key' ? 450 : 60)) / 1000));
        actionDetail.key = key;
        actionDetail.hold_ms = Math.round(holdSec * 1000);
        if (bridge) {
          await bridge.key(key, 'press', holdSec, 1, true);
        } else if (action === 'hold_key') {
          await winhelper.call('key', { key, mode: 'down', useScancode: true }, 4000);
          heldReleaseFns.push(() => winhelper.call('key', { key, mode: 'up', useScancode: true }, 4000).catch(() => {}));
          await new Promise((r) => setTimeout(r, Math.round(holdSec * 1000)));
          await winhelper.call('key', { key, mode: 'up', useScancode: true }, 4000);
          heldReleaseFns.length = 0;
        } else {
          await winhelper.call('key', { key, mode: 'tap', hold: holdSec, times: 1, useScancode: true }, 6000);
        }
      } else if (action === 'combo') {
        const combo = String(opts.combo || opts.keys || '').trim();
        if (!combo) return { ok: false, error: 'action="combo" 缺少 combo 参数' };
        const holdSec = Math.max(0.02, Math.min(1.5, Number(opts.hold_ms ?? 60) / 1000));
        actionDetail.combo = combo;
        if (bridge) await bridge.combo(combo, holdSec, true);
        else await winhelper.call('combo', { combo, hold: holdSec, useScancode: true }, 6000);
      } else if (action === 'mouse_button' || action === 'hold_mouse') {
        const btn = String(opts.button || 'left').trim().toLowerCase();
        const holdMs = Math.max(20, Math.min(3000, Number(opts.hold_ms ?? (action === 'hold_mouse' ? 480 : 50))));
        actionDetail.button = btn;
        actionDetail.hold_ms = holdMs;
        if (bridge) {
          await bridge.mouseButton(btn, 'down');
          heldReleaseFns.push(() => bridge.mouseButton(btn, 'up').catch(() => {}));
          await new Promise((r) => setTimeout(r, holdMs));
          await bridge.mouseButton(btn, 'up');
          heldReleaseFns.length = 0;
        } else {
          await winhelper.call('mouse_button', { button: btn, mode: 'down' }, 4000);
          heldReleaseFns.push(() => winhelper.call('mouse_button', { button: btn, mode: 'up' }, 4000).catch(() => {}));
          await new Promise((r) => setTimeout(r, holdMs));
          await winhelper.call('mouse_button', { button: btn, mode: 'up' }, 4000);
          heldReleaseFns.length = 0;
        }
      } else if (action === 'click') {
        const lx = Number(opts.x ?? Math.round((refW || cw) / 2));
        const ly = Number(opts.y ?? Math.round((refH || ch) / 2));
        const px = Math.round(lx * sx);
        const py = Math.round(ly * sy);
        const screenX = Math.round(Number(win.client_x || win.x || 0) + px);
        const screenY = Math.round(Number(win.client_y || win.y || 0) + py);
        const btn = String(opts.button || 'left');
        const holdSec = Math.max(0.02, Math.min(1.5, Number(opts.hold_ms ?? 60) / 1000));
        actionDetail.x = lx;
        actionDetail.y = ly;
        if (bridge) await bridge.click(screenX, screenY, { button: btn, hold: holdSec });
        else await winhelper.call('click', { x: screenX, y: screenY, button: btn, hold: holdSec, hwnd: win.hwnd, occlusionPolicy: 'topmost_raise' }, 8000);
      } else if (action === 'move_relative') {
        const dx = Math.round(Number(opts.dx || 0));
        const dy = Math.round(Number(opts.dy || 0));
        const steps = Math.max(1, Math.min(20, Math.round(Number(opts.steps || 4))));
        const duration = Math.max(0, Math.min(1, Number(opts.duration ?? 0.04)));
        actionDetail.dx = dx;
        actionDetail.dy = dy;
        if (bridge) await bridge.moveRelative(dx, dy, { steps, duration });
        else await winhelper.call('mouse_relative', { dx, dy, steps, duration }, 6000);
      } else if (action !== 'noop') {
        return { ok: false, error: `不支持的探针动作: ${action}（支持 key/hold_key/combo/click/mouse_button/hold_mouse/move_relative/noop）` };
      }

      // Sample post-action visual timeline
      const intervalMs = Math.max(30, Math.round(1000 / fps));
      const timeline = [];
      let peakFullDiff = -1;
      let peakMs = 0;
      let onsetMs = null;

      const roiStats = {};
      for (const wr of watchRegions) {
        roiStats[wr.id] = { id: wr.id, region: wr.region, peakMeanDiff: 0, peakMs: 0, onsetMs: null };
      }

      const deadline = Date.now() + observeMs;
      while (Date.now() <= deadline) {
        const loopStart = Date.now();
        const cur = await grabFrame();
        const tMs = Date.now() - t0;

        const fullDiffRes = await winhelper.call('region_diff', {
          captureId: beforeCap.captureId,
          otherCaptureId: cur.captureId,
        }, 4000).catch(() => ({ meanDiff: 0 }));
        const fullDiff = Number(fullDiffRes?.meanDiff || 0);
        if (onsetMs === null && fullDiff >= diffThreshold) onsetMs = tMs;

        const roiEntry = {};
        for (const wr of watchRegions) {
          const rDiffRes = await winhelper.call('region_diff', {
            captureId: beforeCap.captureId,
            otherCaptureId: cur.captureId,
            region: wr.region,
          }, 4000).catch(() => ({ meanDiff: 0 }));
          const rd = Number(rDiffRes?.meanDiff || 0);
          roiEntry[wr.id] = rd;
          const st = roiStats[wr.id];
          if (st.onsetMs === null && rd >= diffThreshold) st.onsetMs = tMs;
          if (rd > st.peakMeanDiff) {
            st.peakMeanDiff = rd;
            st.peakMs = tMs;
          }
        }

        timeline.push({ t_ms: tMs, meanDiff: fullDiff, ...(watchRegions.length ? { rois: roiEntry } : {}) });

        if (fullDiff > peakFullDiff) {
          if (peakCapId > 0 && peakCapId !== lastCapId) await releaseId(peakCapId);
          peakFullDiff = fullDiff;
          peakMs = tMs;
          peakCapId = cur.captureId;
        }
        if (lastCapId > 0 && lastCapId !== peakCapId) {
          await releaseId(lastCapId);
        }
        lastCapId = cur.captureId;

        const rem = intervalMs - (Date.now() - loopStart);
        if (rem > 5) await new Promise((r) => setTimeout(r, rem));
      }

      // Run sensors on peak & final frame for before->after causal comparison
      let afterSensors = null;
      const evalCapId = lastCapId || peakCapId;
      if (sensors.length > 0 && evalCapId > 0) {
        const scAfter = await winhelper.call('scan', { captureId: evalCapId, checks: sensors }, 8000).catch(() => null);
        afterSensors = scAfter?.results || null;
      }

      const sensorDeltas = [];
      let anySensorChanged = false;
      for (const s of sensors) {
        const b = beforeSensors?.[s.id] || null;
        const a = afterSensors?.[s.id] || null;
        const bMatch = Boolean(b?.matched ?? b?.found);
        const aMatch = Boolean(a?.matched ?? a?.found);
        const bVal = Number(b?.fillRatio ?? b?.ratio ?? 0);
        const aVal = Number(a?.fillRatio ?? a?.ratio ?? 0);
        const changed = (bMatch !== aMatch) || Math.abs(aVal - bVal) >= 0.08;
        if (changed) anySensorChanged = true;
        sensorDeltas.push({
          id: s.id,
          before_matched: bMatch,
          after_matched: aMatch,
          before_value: Math.round(bVal * 1000) / 1000,
          after_value: Math.round(aVal * 1000) / 1000,
          changed,
        });
      }

      const regionDeltas = Object.values(roiStats);
      const anyRoiChanged = regionDeltas.some((r) => r.peakMeanDiff >= diffThreshold);
      const effectDetected = (peakFullDiff >= diffThreshold) || anyRoiChanged || anySensorChanged;

      let beforeImg = null;
      let peakImg = null;
      if (includeKeyframes) {
        const bEnc = await winhelper.call('encode', { captureId: beforeCap.captureId, format: 'jpeg', maxWidth: 960, quality: 80 }, 8000).catch(() => null);
        beforeImg = bEnc?.png || bEnc?.jpeg || bEnc?.image || null;
        if (peakCapId > 0) {
          const pEnc = await winhelper.call('encode', { captureId: peakCapId, format: 'jpeg', maxWidth: 960, quality: 80 }, 8000).catch(() => null);
          peakImg = pEnc?.png || pEnc?.jpeg || pEnc?.image || null;
        }
      }

      return {
        ok: true,
        execution_mode: mode,
        window: { title: win.title, hwnd: win.hwnd, client_width: cw, client_height: ch },
        action: actionDetail,
        effect_detected: effectDetected,
        diff_threshold: diffThreshold,
        onset_ms: onsetMs,
        peak_ms: peakMs,
        peak_full_mean_diff: Math.max(0, Math.round(peakFullDiff * 100) / 100),
        samples: timeline.length,
        region_deltas: regionDeltas,
        sensor_deltas: sensorDeltas,
        timeline: timeline.slice(0, 40),
        verdict: effectDetected
          ? `检测到明确因果响应（首次变化 ${onsetMs ?? peakMs}ms，峰值全图变化 ${Math.max(0, peakFullDiff).toFixed(2)} @ ${peakMs}ms）`
          : `未检测到显著画面或传感器变化（峰值全图变化 ${Math.max(0, peakFullDiff).toFixed(2)} < 阈值 ${diffThreshold}），该按键/操作在当前状态下可能无效`,
        ...(beforeImg ? { before_image_base64: beforeImg, mime: 'image/jpeg' } : {}),
        ...(peakImg ? { peak_image_base64: peakImg } : {}),
      };
    } finally {
      for (const rel of heldReleaseFns) {
        try { await rel(); } catch { /* ignore */ }
      }
      await releaseId(beforeCap?.captureId || 0);
      await releaseId(peakCapId);
      if (lastCapId !== peakCapId) await releaseId(lastCapId);
    }
  }

  function getRunPerfProfile(runId = '') {
    const targetId = runId || activeRunId || [...runs.keys()].pop() || '';
    const run = targetId ? runs.get(targetId) : null;
    if (!run) return { ok: false, error: `找不到运行记录: ${runId || '(无活动运行)'}` };
    const rec = run.record;
    const st = run.stats || initStats(rec.started_at || Date.now());
    const now = Date.now();
    const elapsedMs = Math.max(0, (rec.finished_at || now) - (rec.started_at || now));
    const entries = Object.entries(st.nodes || {}).map(([nid, ns]) => {
      const visits = Math.max(1, Number(ns.visits || 0));
      const totalMs = Math.max(0, Number(ns.total_ms || 0));
      const maxMs = Math.max(0, Number(ns.max_ms || 0));
      const nType = String(ns.node_type || '');
      return {
        node_id: ns.node_id || nid,
        title: ns.title || nid,
        node_type: nType,
        exec_flow_id: ns.exec_flow_id || rec.flow_id,
        calls: visits,
        total_ms: Math.round(totalMs),
        avg_ms: Math.round(totalMs / visits),
        max_ms: Math.round(maxMs),
        errors: Number(ns.errors || 0),
        timeouts: Number(ns.timeouts || 0),
      };
    });

    const leafEntries = entries.filter((e) => e.node_type !== 'control.subflow');
    const totalNodeMs = leafEntries.reduce((acc, e) => acc + e.total_ms, 0);
    const denom = Math.max(1, totalNodeMs || elapsedMs);

    let delayMs = 0;
    let visionMs = 0;
    let inputMs = 0;
    let scriptMs = 0;
    let failedSteps = 0;
    let timeoutSteps = 0;
    for (const e of leafEntries) {
      failedSteps += e.errors;
      timeoutSteps += e.timeouts;
      if (e.node_type === 'control.delay') delayMs += e.total_ms;
      else if (e.node_type.startsWith('vision.')) visionMs += e.total_ms;
      else if (e.node_type.startsWith('input.')) inputMs += e.total_ms;
      else if (e.node_type === 'code.script' || e.node_type === 'flow.script') scriptMs += e.total_ms;
    }

    const sm = st.script_metrics || null;
    const smOcrMs = Number(sm?.ocr?.ms || 0);
    const smScanMs = Number(sm?.scan?.ms || 0);
    const smSleepMs = Number(sm?.sleep?.ms || 0);
    const smInputMs = Number(sm?.input?.ms || 0);
    const smSubflowMs = Number(sm?.subflow?.ms || 0);
    const smOtherMs = Number(sm?.other?.ms || 0);
    const hasScriptMetrics = Boolean(
      sm && ((sm.ocr?.calls || 0) + (sm.scan?.calls || 0) + (sm.sleep?.calls || 0)
        + (sm.input?.calls || 0) + (sm.subflow?.calls || 0) + (sm.other?.calls || 0)
        + Object.keys(sm.phases || {}).length > 0),
    );
    if (hasScriptMetrics) {
      delayMs += smSleepMs;
      visionMs += smOcrMs + smScanMs;
      inputMs += smInputMs;
    }

    const effDenom = Math.max(1, elapsedMs || totalNodeMs);
    const pct = (ms) => Math.round((ms / (hasScriptMetrics ? effDenom : denom)) * 1000) / 10;
    const fmtBucket = (b) => {
      const calls = Number(b?.calls || 0);
      const ms = Math.round(Number(b?.ms || 0));
      return {
        calls,
        total_ms: ms,
        avg_ms: calls > 0 ? Math.round(ms / calls) : 0,
        share_pct: pct(ms),
      };
    };
    const scriptBreakdown = hasScriptMetrics ? {
      ocr: fmtBucket(sm.ocr),
      scan: fmtBucket(sm.scan),
      sleep: fmtBucket(sm.sleep),
      input: fmtBucket(sm.input),
      subflow: fmtBucket(sm.subflow),
      other: fmtBucket(sm.other),
      phases: Object.entries(sm.phases || {})
        .map(([name, ps]) => ({
          name,
          calls: Number(ps.calls || 0),
          total_ms: Math.round(Number(ps.total_ms || 0)),
          avg_ms: ps.calls > 0 ? Math.round(Number(ps.total_ms || 0) / ps.calls) : 0,
          max_ms: Math.round(Number(ps.max_ms || 0)),
          share_pct: pct(Number(ps.total_ms || 0)),
        }))
        .sort((a, b) => b.total_ms - a.total_ms)
        .slice(0, 10),
    } : null;

    const topSlowNodes = [...leafEntries]
      .sort((a, b) => b.total_ms - a.total_ms)
      .slice(0, 8)
      .map((e) => ({ ...e, share_pct: pct(e.total_ms) }));

    const retryHotspots = [...leafEntries]
      .filter((e) => e.errors > 0 || e.timeouts > 0 || (e.calls >= 3 && e.avg_ms >= 1500))
      .sort((a, b) => (b.errors + b.timeouts) - (a.errors + a.timeouts) || b.total_ms - a.total_ms)
      .slice(0, 6);

    const bottleneckHints = [];
    const delayShare = pct(delayMs);
    const visionShare = pct(visionMs);
    const captureAvgMs = st.captures > 0 ? Math.round((st.capture_total_ms / st.captures) * 10) / 10 : 0;
    if (delayShare >= 20) {
      bottleneckHints.push(`固定延时（control.delay / meo.sleep）占有效耗时 ${delayShare}%（${(delayMs / 1000).toFixed(1)}s），建议改用事件驱动等待（wait_stable / click_until / runStateMachine）或压缩冗余等待。`);
    }
    if (visionShare >= 40) {
      bottleneckHints.push(`视觉/OCR 占有效耗时 ${visionShare}%（${(visionMs / 1000).toFixed(1)}s），建议优先用毫秒级 meo.scan / hsv_ratio 替代 OCR，并使用 meo.ocrBatch 单帧批量识别。`);
    }
    if (scriptBreakdown && scriptBreakdown.ocr.calls >= 15 && scriptBreakdown.ocr.share_pct >= 30) {
      bottleneckHints.push(`脚本 OCR 调用密集：共 ${scriptBreakdown.ocr.calls} 次、均值 ${scriptBreakdown.ocr.avg_ms}ms、占比 ${scriptBreakdown.ocr.share_pct}%，建议合并为 meo.ocrBatch(regions) 单帧多区识别或单次宽框切片。`);
    }
    if (retryHotspots.length > 0) {
      const topR = retryHotspots[0];
      bottleneckHints.push(`热点重试/超时节点「${topR.title}」(${topR.node_id})：执行 ${topR.calls} 次、失败 ${topR.errors} 次、超时 ${topR.timeouts} 次、累计 ${(topR.total_ms / 1000).toFixed(1)}s，优先排查判定条件或交互偏移。`);
    }
    if (captureAvgMs >= 180) {
      bottleneckHints.push(`平均单次截屏耗时 ${captureAvgMs}ms（共 ${st.captures} 次），可减少同轮内 fresh=true 重复截屏次数。`);
    }

    return {
      ok: true,
      run_id: rec.run_id,
      flow_id: rec.flow_id,
      flow_name: rec.flow_name,
      status: rec.status,
      elapsed_ms: elapsedMs,
      total_steps: rec.steps || 0,
      total_node_ms: Math.round(totalNodeMs),
      delay_ms: Math.round(delayMs),
      delay_share_pct: delayShare,
      vision_ms: Math.round(visionMs),
      vision_share_pct: visionShare,
      input_ms: Math.round(inputMs),
      input_share_pct: pct(inputMs),
      script_ms: Math.round(scriptMs),
      script_share_pct: pct(scriptMs),
      ...(scriptBreakdown ? { script_breakdown: scriptBreakdown } : {}),
      failed_steps: failedSteps,
      timeout_steps: timeoutSteps,
      capture_count: st.captures || 0,
      capture_avg_ms: captureAvgMs,
      top_slow_nodes: topSlowNodes,
      retry_hotspots: retryHotspots,
      bottleneck_hints: bottleneckHints,
    };
  }

  async function watchRun(runId = '', opts = {}) {
    const targetId = runId || activeRunId || [...runs.keys()].pop() || '';
    const run = targetId ? runs.get(targetId) : null;
    if (!run) {
      return { ok: false, error: `找不到运行记录: ${runId || '(无活动运行)'}` };
    }

    const timeoutSec = Math.max(1, Math.min(120, Number(opts.timeout_sec ?? 25) || 25));
    const stallSeconds = Math.max(0, Math.min(600, Number(opts.stall_seconds ?? 15)));
    const errorBurstCount = Math.max(0, Math.min(50, Number(opts.error_burst_count ?? 3)));
    const pauseOnIssue = opts.pause_on_issue !== false;
    const includeScreenshot = opts.include_screenshot !== false;
    const includeOcr = Boolean(opts.include_ocr);
    const gridOverlay = Boolean(opts.grid_overlay || opts.gridOverlay);
    const gridStep = Math.max(20, Math.min(1000, Number(opts.grid_step || opts.gridStep || 100)));

    const buildSnapshot = async (eventKind, detailReason = '') => {
      const rec = run.record;
      const st = run.stats;
      const now = Date.now();
      const elapsedMs = Math.max(0, (rec.finished_at || now) - (rec.started_at || now));
      const stalledMs = rec.status === 'running'
        ? Math.max(0, now - Math.max(st.current_entered_at || 0, st.last_progress_at || 0, rec.started_at || 0))
        : 0;
      const recentLogs = (Array.isArray(run.logRing) && run.logRing.length > 0)
        ? run.logRing.slice(-30)
        : (run.history || [])
          .filter((e) => e && (e.type === 'log' || e.type === 'node_error'))
          .slice(-30)
          .map((e) => ({
            ts: e.ts,
            level: e.level || (e.type === 'node_error' ? 'error' : 'info'),
            node_id: e.node_id || null,
            message: e.message || e.error || '',
          }));
      const keyLogs = Array.isArray(run.keyLogRing) ? run.keyLogRing.slice(-20) : [];
      const recentTrail = (st.trail || []).slice(-15);

      let nextStep = '';
      if (eventKind === 'finished' && rec.status === 'success') {
        nextStep = '本轮任务流已完整运行成功！若处于实机调试会话中，请调用 record_debug_round(outcome="verified") 与 complete_live_debug(status="verified") 结束验收。';
      } else if (eventKind === 'finished') {
        nextStep = '任务流异常结束。请结合截图、error、recent_trail 与 recent_logs 定位根因（若卡在子流程，用 get_flow 读取 current_exec_flow_id），通过 apply_ops / update_flow_script 修复并 validate_flow，然后 record_debug_round 并再次 run_flow + watch_run 复测！';
      } else if (eventKind === 'stalled' || eventKind === 'error_burst') {
        nextStep = `检测到运行异常（${detailReason}）${rec.status === 'paused' ? '并已自动暂停冻结现场' : ''}。请查看附带实时截图与 current_node/current_exec_flow_id，排查卡住原因后修复流程，调用 stop_run 结束本轮、record_debug_round 记录修复，再重新 run_flow + watch_run 验证！`;
      } else if (eventKind === 'paused') {
        nextStep = '任务流当前处于暂停状态。可查看截图诊断后决定 resume_run 继续，或修复流程后 stop_run + 重新 run_flow。';
      } else {
        nextStep = '任务流仍在正常推进中（观测窗口已到达）。请检查附带实时画面：若进展正常请再次调用 watch_run 继续盯屏；若发现逻辑跑偏/误点可立即 pause_run 或 stop_run 介入修复。';
      }

      const perfFull = getRunPerfProfile(rec.run_id);
      const perfSummary = perfFull.ok ? {
        elapsed_ms: perfFull.elapsed_ms,
        delay_share_pct: perfFull.delay_share_pct,
        vision_share_pct: perfFull.vision_share_pct,
        failed_steps: perfFull.failed_steps,
        timeout_steps: perfFull.timeout_steps,
        capture_avg_ms: perfFull.capture_avg_ms,
        top_slow_nodes: perfFull.top_slow_nodes.slice(0, 5),
        ...(perfFull.script_breakdown ? { script_breakdown: perfFull.script_breakdown } : {}),
        bottleneck_hints: perfFull.bottleneck_hints,
      } : null;

      const out = {
        ok: true,
        event: eventKind,
        detail: detailReason || '',
        run_id: rec.run_id,
        flow_id: rec.flow_id,
        flow_name: rec.flow_name,
        execution_mode: rec.execution_mode || 'local',
        dry_run: Boolean(rec.dry_run),
        status: rec.status,
        steps: rec.steps || 0,
        elapsed_ms: elapsedMs,
        error: rec.error || null,
        current_node: st.current_node || rec.current_node || null,
        current_title: st.current_title || rec.title || '',
        current_exec_flow_id: st.current_exec_flow_id || rec.flow_id,
        stalled_ms: stalledMs,
        recent_trail: recentTrail,
        recent_logs: recentLogs,
        key_logs: keyLogs,
        perf_summary: perfSummary,
        variables: rec.variables || {},
        recommended_next_step: nextStep,
      };

      if (includeScreenshot && !rec.dry_run) {
        const shot = await captureRunScreenshot(rec.run_id, {
          includeImage: true,
          includeOcr,
          gridOverlay,
          gridStep,
        }).catch(() => null);
        if (shot && shot.ok) {
          out.window = shot.window;
          if (shot.image_base64) {
            out.image_base64 = shot.image_base64;
            out.mime = shot.mime || 'image/jpeg';
          }
          if (shot.ocr_text !== undefined) {
            out.ocr_text = shot.ocr_text;
            out.ocr_lines = shot.ocr_lines;
          }
        }
      }
      return out;
    };

    // Already terminal or paused? Return immediately!
    if (!['running', 'stopping'].includes(run.record.status)) {
      const kind = run.record.status === 'paused' ? 'paused' : 'finished';
      return buildSnapshot(kind, kind === 'paused' ? '运行已暂停' : `运行已结束 (${run.record.status})`);
    }

    const wakeInfo = await new Promise((resolve) => {
      let settled = false;
      const watchStartedAt = Date.now();
      const finish = (eventKind, detailReason) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(pollTimer);
        try { off(); } catch { /* ignore */ }
        resolve({ eventKind, detailReason });
      };

      const off = onEvent((ev, evRun) => {
        if (evRun !== run) return;
        if (ev.type === 'run_finished') {
          finish('finished', `运行结束 (${ev.status})`);
        } else if (ev.type === 'paused') {
          finish('paused', ev.reason || '任务已暂停');
        }
      });

      const pollTimer = setInterval(() => {
        const rec = run.record;
        const st = run.stats;
        if (!['running', 'stopping'].includes(rec.status)) {
          finish(rec.status === 'paused' ? 'paused' : 'finished', `状态变更: ${rec.status}`);
          return;
        }
        const now = Date.now();
        // Stall check (only evaluate after watching at least 1s, comparing against node enter / last progress / script log heartbeat)
        if (stallSeconds > 0 && st.current_node) {
          let lastLogMs = 0;
          if (st.current_node === '__script__' && Array.isArray(run.history) && run.history.length > 0) {
            for (let li = run.history.length - 1; li >= Math.max(0, run.history.length - 10); li -= 1) {
              const ev = run.history[li];
              if (ev && ev.type === 'log' && ev.ts) {
                lastLogMs = ev.ts > 1e12 ? ev.ts : ev.ts * 1000;
                break;
              }
            }
          }
          const refAt = Math.max(st.current_entered_at || 0, st.last_progress_at || 0, lastLogMs, rec.started_at || 0);
          if (refAt > 0 && (now - refAt) >= stallSeconds * 1000) {
            if (pauseOnIssue) pause(rec.run_id);
            finish('stalled', `节点「${st.current_title || st.current_node}」已停滞 ${Math.round((now - refAt) / 1000)}s（超过阈值 ${stallSeconds}s）`);
            return;
          }
        }
        // Error burst check (last 30s)
        if (errorBurstCount > 0 && Array.isArray(st.error_timestamps)) {
          const recentErrs = st.error_timestamps.filter((t) => (now - t) <= 30000 && t >= watchStartedAt - 5000).length;
          if (recentErrs >= errorBurstCount) {
            if (pauseOnIssue) pause(rec.run_id);
            finish('error_burst', `30 秒内连续出现 ${recentErrs} 次节点异常`);
          }
        }
      }, 400);
      pollTimer.unref?.();

      const timeoutTimer = setTimeout(() => {
        finish('checkpoint', `已观测 ${timeoutSec}s，任务仍在运行中`);
      }, timeoutSec * 1000);
      timeoutTimer.unref?.();
    });

    return buildSnapshot(wakeInfo.eventKind, wakeInfo.detailReason);
  }

  async function visionStatus() {
    const cfgSettings = configStore.getSettings?.() || {};
    return visionBackend.getStatus({
      mode: cfgSettings.vision_backend || 'auto',
      customPath: cfgSettings.vision_pro_path || '',
    });
  }

  async function ocrStatus(force = false) {
    const cfgSettings = configStore.getSettings?.() || {};
    return getOcrStatus({
      backend: cfgSettings.ocr_backend || 'auto',
      modelDir: cfgSettings.ocr_model_dir || '',
      accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
      visionProPath: cfgSettings.vision_pro_path || '',
      vlm: cfgSettings.ocr_vlm || null,
      force: Boolean(force),
    });
  }

  async function healthInfo() {
    let helperOk = false;
    try {
      const p = await winhelper.call('ping', {}, 4000);
      helperOk = !!p.ok;
    } catch {
      helperOk = false;
    }
    const cfgSettings = configStore.getSettings?.() || {};
    const proAvail = visionBackend.isProAvailable(cfgSettings.vision_pro_path || '');
    const [ocrSt, visSt] = await Promise.all([
      ocrStatus(false).catch(() => null),
      visionStatus().catch(() => null),
    ]);
    const proInfo = visSt?.tier1?.info || null;
    const vision = {
      mode: cfgSettings.vision_backend || 'auto',
      pro_available: proAvail,
      pro_running: Boolean(visSt?.tier1?.running),
      pro_idle_released: Boolean(visSt?.tier1?.idle_released),
      effective_backend: visSt?.effective_backend || (proAvail ? 'pro' : 'builtin'),
      match_backend: (cfgSettings.vision_backend !== 'builtin' && proAvail) ? 'pro' : 'builtin',
      onnx_directml_compiled: Boolean(proInfo?.onnx_directml_compiled),
      shm_ocr: Boolean(Array.isArray(proInfo?.capabilities) && proInfo.capabilities.includes('shm_ocr')),
      active_onnx_providers: proInfo?.active_onnx_providers || {},
    };
    const degradations = [];
    if (!helperOk) {
      degradations.push({ area: 'helper', severity: 'error', reason: 'winhelper 未就绪', hint: '请检查 native/winhelper.exe' });
    }
    if (!proAvail || vision.effective_backend !== 'pro') {
      degradations.push({
        area: 'vision_pro',
        severity: 'warn',
        reason: 'OpenCV/ONNX 高速内核未启用，找图与视觉回退至基础 C# CPU 通道',
        hint: '运行 npm run build:visionpro 并将 vision_backend 保持 auto/pro',
      });
    }
    if (ocrSt) {
      if (ocrSt.effective_backend !== 'onnx') {
        degradations.push({
          area: 'ocr_fast',
          severity: 'warn',
          reason: `OCR 当前已降级为 ${ocrSt.effective_backend || 'unavailable'}（未启用本地 ONNX PP-OCR）`,
          hint: `将 PP-OCRv4 模型（det.onnx/rec.onnx/keys.txt）放入 ${ocrSt.profiles?.fast?.modelDir || 'native/ocr-models'}`,
        });
      }
      if (!ocrSt.profiles?.accurate?.ready) {
        degradations.push({
          area: 'ocr_accurate',
          severity: 'info',
          reason: '高精度档位 accurate（PP-OCRv5）模型未安装，请求 accurate 时将降级至 fast',
          hint: `将 PP-OCRv5 模型放入 ${ocrSt.profiles?.accurate?.modelDir || 'native/ocr-models/accurate'}`,
        });
      }
      if (ocrSt.text_variant && ocrSt.text_variant.ok === false) {
        degradations.push({
          area: 'ocr_text_variant',
          severity: 'warn',
          reason: `已设置 MEO_OCR_TEXT_VARIANT 但繁转简未生效，OCR 结果保持原字形：${ocrSt.text_variant.error}`,
          hint: '执行 npm install 确认 opencc-js 已安装，或把 MEO_OCR_TEXT_VARIANT 改为 zh-Hans；修改后需重启',
        });
      }
    }
    const hasBlockingDeg = degradations.some((d) => d.severity === 'error' || d.severity === 'warn');
    const readiness = {
      status: hasBlockingDeg ? 'degraded' : 'full_power',
      ocr_effective_backend: ocrSt?.effective_backend || (ocrAvailable() ? 'winrt' : 'unavailable'),
      ocr_engine: ocrSt?.engine || (ocrAvailable() ? 'Windows WinRT 本地 OCR（中英文）' : 'OCR 不可用'),
      ocr_profiles: ocrSt?.profiles || null,
      ocr_default_profile: ocrSt?.default_profile || 'auto',
      ocr_text_variant: ocrSt?.text_variant || null,
      ocr_shm_enabled: vision.shm_ocr,
      vision_effective_backend: vision.effective_backend,
      match_backend: vision.match_backend,
      onnx_directml_compiled: vision.onnx_directml_compiled,
      onnx_providers: vision.active_onnx_providers,
      capture_mode: cfgSettings.capture_mode || 'auto',
      degradations,
    };
    return {
      helper: helperOk,
      ocr: ocrAvailable(),
      ocr_detail: ocrSt,
      vision,
      readiness,
    };
  }

  async function shutdown() {
    shuttingDown = true;
    keepAwakeActive = false;
    cancelIdleMemoryTrim();
    try { offHotkey?.(); } catch { /* ignore */ }
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    for (const run of runs.values()) {
      stopStatsTimer(run);
      if (run.runtime) run.runtime.abort = true;
    }
    try { await stopAll(); } catch { /* ignore */ }
    try { cdp.closeAll(); } catch { /* ignore */ }
    try { ocrShutdown(); } catch { /* ignore */ }
    try { visionBackend.shutdownPro(); } catch { /* ignore */ }
    try { winhelper.shutdown(); } catch { /* ignore */ }
  }

  function waitRun(runId) {
    const run = runs.get(runId);
    if (!run) return Promise.resolve(null);
    if (!['running', 'paused', 'stopping'].includes(run.record.status)) {
      return Promise.resolve(publicRun(run.record));
    }
    return new Promise((resolve) => {
      run.waiters.push(() => resolve(publicRun(run.record)));
    });
  }

  async function validateUiGraph({ project = 'global', graphId = 'default', runOfflineEval = true } = {}) {
    if (!uiGraphRef) throw new Error('UI 路由图存储未启用');
    const graph = uiGraphRef.resolveGraph ? uiGraphRef.resolveGraph(graphId, project) : uiGraphRef.get(project, graphId);
    if (!graph) throw new Error(`未找到界面路由图: ${project}/${graphId}`);
    const { evaluateGraphOffline } = require('../engine/ui-graph-runtime');
    const cfgSettings = configStore.getSettings?.() || {};
    const ocrCaptureFn = async (captureId, region = '', ocrOpts = {}) => {
      const ocrBackend = String(cfgSettings.ocr_backend || 'auto').toLowerCase();
      const proPath = cfgSettings.vision_pro_path || '';
      if (ocrBackend !== 'winrt' && visionBackend.isProAvailable(proPath)) {
        try {
          const shm = await winhelper.call('export_capture_shm', { captureId, region: region || '', slot: 'uigraph_ocr' }, 8000);
          if (shm?.ok && shm.shmName) {
            const res = await ocrShm(shm.shmName, {
              backend: ocrBackend,
              modelDir: cfgSettings.ocr_model_dir || '',
              accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
              visionProPath: proPath,
              scale: ocrOpts.scale || 2,
              preprocess: ocrOpts.preprocess || '',
              profile: ocrOpts.profile || 'auto',
            });
            if (res?.ok) return Array.isArray(res.lines) ? res.lines : [];
          }
        } catch { /* fallback below */ }
      }
      const crop = await winhelper.call('save_ocr_crop', { captureId, region: region || '', scale: ocrOpts.scale || 2, preprocess: ocrOpts.preprocess || '' }, 10000);
      if (!crop?.path) return [];
      try {
        const res = await ocrFile(crop.path, {
          backend: ocrBackend,
          modelDir: cfgSettings.ocr_model_dir || '',
          accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
          visionProPath: proPath,
          profile: ocrOpts.profile || 'auto',
        });
        return Array.isArray(res?.lines) ? res.lines : [];
      } finally {
        try { fs.unlinkSync(crop.path); } catch { /* ignore */ }
      }
    };
    const findTemplateOnCaptureFn = async (captureId, assetName, imgOpts = {}) => {
      const b64 = await storage.readAssetBase64(assetName).catch(() => '');
      if (!b64) return { found: false };
      return visionBackend.matchTemplate({
        captureId,
        image: b64,
        templateKey: `asset:${assetName}`,
        region: imgOpts.region || '',
        threshold: imgOpts.threshold ?? 0.82,
        grayscale: Boolean(imgOpts.grayscale),
      }, { mode: cfgSettings.vision_backend || 'auto', customPath: cfgSettings.vision_pro_path || '' });
    };
    return evaluateGraphOffline(graph, {
      resolveRefPath: runOfflineEval ? ((file) => uiGraphRef.getRefFilePath(graph.project, graph.id, file)) : null,
      winhelper: runOfflineEval ? winhelper : null,
      ocrCaptureFn,
      findTemplateOnCaptureFn,
    });
  }

  async function testUiRoute({
    project = 'global',
    graphId = 'default',
    target = '',
    windowTitle = '',
    executionMode = 'local',
    dryRun = false,
    startScreen = '',
    maxSteps = 12,
    keyMap = null,
    includeContextual = false,
  } = {}) {
    if (!uiGraphRef) throw new Error('UI 路由图存储未启用');
    const graph = uiGraphRef.resolveGraph ? uiGraphRef.resolveGraph(graphId, project) : uiGraphRef.get(project, graphId);
    if (!graph) throw new Error(`未找到界面路由图: ${project}/${graphId}`);
    const logs = [];
    const ephemeralRun = {
      record: {
        run_id: `ui_route_test_${Date.now()}`,
        flow_id: '__ui_route_test__',
        flow_name: `界面路由测试: ${graph.name}`,
        project,
        status: 'running',
        dry_run: Boolean(dryRun),
        execution_mode: executionMode === 'child_session' ? 'child_session' : 'local',
        input_mode: 'foreground',
        options: {},
        params: {},
        variables: {},
      },
      childBridge: null,
      stats: initStats(Date.now()),
      artifacts: [],
      runtime: null,
      history: [],
      logRing: [],
      keyLogRing: [],
      waiters: [],
      statsTimer: null,
      lastCaptureId: 0,
      recentCaptureIds: [],
      usedOverlay: false,
      mockCapture: null,
    };
    const host = makeHost(ephemeralRun);
    const { RunRuntime: LiveRunRuntime, Executor: LiveExecutor, ExecContext: LiveExecContext } = require('../engine/executor');
    const { createMeoSdk } = require('../engine/sandbox');
    const { navigateTo } = require('../engine/ui-navigator');
    const settings = { ...configStore.getSettings() };
    const syntheticFlow = {
      id: '__ui_route_test__',
      name: `界面路由测试: ${graph.name}`,
      project,
      mode: 'script',
      target: {
        window_title: String(windowTitle || '').trim(),
        reference_width: graph.reference_width || 1920,
        reference_height: graph.reference_height || 1080,
      },
      settings: { input_mode: 'foreground', execution_mode: ephemeralRun.record.execution_mode },
      nodes: [],
      edges: [],
    };
    const runtime = new LiveRunRuntime({
      runId: ephemeralRun.record.run_id,
      flow: syntheticFlow,
      settings,
      dryRun: Boolean(dryRun),
      host,
      inputMode: 'foreground',
      executionMode: ephemeralRun.record.execution_mode,
    });
    ephemeralRun.runtime = runtime;
    const executor = new LiveExecutor(runtime, host);
    const ctx = new LiveExecContext(executor, syntheticFlow);
    const origLog = typeof ctx.log === 'function' ? ctx.log.bind(ctx) : null;
    ctx.log = (msg, level = 'info', nodeId = null, extra = null) => {
      logs.push({ ts: Date.now(), level, message: String(msg || '') });
      if (origLog) return origLog(msg, level, nodeId, extra);
    };
    const { sdk, cleanup } = createMeoSdk(ctx, '__ui_route_test__');
    try {
      if (syntheticFlow.target.window_title && !dryRun) {
        await sdk.findWindow({ title: syntheticFlow.target.window_title }).catch(() => null);
      }
      const res = await navigateTo(sdk, {
        graph,
        target,
        dryRun: Boolean(dryRun),
        startScreen: String(startScreen || '').trim(),
        maxSteps: Number(maxSteps || 12),
        keyMap: keyMap && typeof keyMap === 'object' ? keyMap : null,
        includeContextual: Boolean(includeContextual),
      });
      return { ...res, logs };
    } finally {
      await cleanup().catch(() => {});
      releaseRunCaptures(ephemeralRun);
    }
  }

  return {
    start,
    stop,
    stopAll,
    pause,
    resume,
    waitRun,
    triggerHotkeyAction,
    syncHotkeys,
    getRun,
    getArtifacts,
    getStats,
    onEvent,
    setReviewHandler: (fn) => { reviewHandler = fn; },
    setScheduler: (s) => { schedulerRef = s; },
    setSidecarStore: (s) => { sidecarRef = s; },
    setNotificationService: (n) => { notificationsRef = n; },
    setChildSessionManager: (c) => { childSessionRef = c; },
    setCustomHotkeyHandler: (fn) => { customHotkeyHandler = fn; },
    activeSummary,
    activeRuns,
    listRuns,
    probeWindow,
    listCdpTargets: (endpoint = '') => cdp.listTargets(endpoint),
    captureScreenshot,
    captureCdpScreenshot,
    captureRunScreenshot,
    watchRun,
    getRunPerfProfile,
    listSessionWindows,
    exploreAction,
    inspectScreenRegion,
    evaluateScanOnCapture,
    testVisionOffline,
    evalFlowSnippet,
    saveAssetFromCapture,
    probeActionEffect,
    winhelper,
    healthInfo,
    visionStatus,
    ocrStatus,
    trimMemory,
    validateUiGraph,
    testUiRoute,
    shutdown,
    listWindows: () => winhelper.call('list_windows', {}, 30000),
    findWindow: (title) => winhelper.call('find_window', { title: title || '' }, 30000),
    focusWindow: (hwnd) => winhelper.call('focus_window', { hwnd: Number(hwnd) || 0 }, 10000),
    setClipboard: (text) => winhelper.call('clipboard_set', { text: String(text || '') }, 10000),
    sendCombo: (combo, hold = 0.05) => winhelper.call('combo', { combo: String(combo || ''), hold, useScancode: false }, 10000),
    sendKey: (key, hold = 0.05) => winhelper.call('key', { key: String(key || ''), mode: 'tap', hold, times: 1, useScancode: false }, 10000),
    beep: () => winhelper.call('beep', {}, 3000).catch(() => ({ ok: false })),
    captureWindow: (params) => winhelper.call('capture_full', params, 30000),
    captureClient: (params) => winhelper.call('capture_client', params, 30000),
    captureScreen: (params) => winhelper.call('capture_screen', params || {}, 30000),
    cropImage: (params) => winhelper.call('crop_image', params, 30000),
    benchCapture: (params) => winhelper.call('bench', params, 30000),
    ocrBase64: (base64, region = '', lang = '', extraOpts = null) => {
      const cfgSettings = configStore.getSettings?.() || {};
      const extra = (extraOpts && typeof extraOpts === 'object') ? extraOpts : {};
      return ocrPng(String(base64 || '').replace(/^data:[^;]+;base64,/, ''), region, lang, {
        backend: cfgSettings.ocr_backend || 'auto',
        modelDir: cfgSettings.ocr_model_dir || '',
        accurateModelDir: cfgSettings.ocr_model_dir_accurate || '',
        visionProPath: cfgSettings.vision_pro_path || '',
        vlm: cfgSettings.ocr_vlm || null,
        profile: extra.profile || 'auto',
        prompt: extra.prompt || '',
        strictProfile: Boolean(extra.strictProfile),
      });
    },
  };
}

module.exports = { createRunner };
