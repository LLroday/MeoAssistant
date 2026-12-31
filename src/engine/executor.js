'use strict';

const { refreshWindow, resolveWindowTitleExpr } = require('./window-target');

const { NODE_TYPES } = require('../shared/nodes');
const { num, integer, boolean, text, renderTemplate } = require('../shared/util');
const { isExpr, unescapeExpr, exprSource, evaluate } = require('../shared/expr');
const { effectiveOptions, effectiveParams, splitOverrides } = require('../shared/options');
const { NodeError, StopRun, Result, ok, isStopError, sdkSleep, scheduleDeadline } = require('./primitives');
const { createStep, runInStep, currentStep, cancelStep, isCancelled } = require('./step-scope');
const { createInputOwner } = require('./input-owner');
const { HANDLERS } = require('./handlers');
const { cachedCapture } = require('./capture-source');
const { CAPTURE_MODES } = require('../shared/scan-contract');
const { buildScanChecks, evalWhen, scanFrame } = require('./scan-utils');
const { runScriptBody } = require('./sandbox');
const {
  computeCoordScale,
  toPhysicalPoint,
  toPhysicalRegion,
  toLogicalOcrLines,
} = require('./coord-space');
const {
  resolveHumanizeConfig,
  jitterPoint,
  jitterDurationSec,
  jitterHoldSec,
  randomPreDelaySec,
} = require('./humanize');

class RunRuntime {
  constructor({ runId, flow, settings, dryRun, host, options = null, params = null, inputMode = '', bgFallback = false, executionMode = 'local' }) {
    this.runId = runId;
    this.flow = flow;
    this.flowId = flow.id;
    this.flowName = flow.name || '';
    this.dryRun = !!dryRun;
    this.settings = settings || {};
    this.executionMode = String(executionMode || 'local').trim().toLowerCase() === 'child_session' ? 'child_session' : 'local';
    this.inputMode = String(inputMode || '').trim();
    this.bgFallback = this.executionMode === 'child_session' ? false : !!bgFallback;
    this.options = (options && typeof options === 'object' && !Array.isArray(options)) ? { ...options } : {};
    this.params = (params && typeof params === 'object' && !Array.isArray(params)) ? { ...params } : {};
    this.host = host;
    this.variables = {};
    this.abort = false;
    this.stopController = new AbortController();
    this.inputOwners = new Set();
    this.runEndHooks = new Map();
    this._runEndPromise = null;
    this._runEndFired = false;
    this._executorManaged = false;
    this.stopController.signal.addEventListener('abort', () => {
      this.releaseInputs();
      void this.runCleanupHooks('stopped');
    }, { once: true });
    this.running = true;
    this.steps = 0;
    this.startedAt = Date.now();
    this.status = 'running';
    this.lastError = null;
    this._resumeResolvers = [];
    this.nodeTimedOut = false;
  }

  emit(event) {
    try {
      this.host.emit({ run_id: this.runId, flow_id: this.flowId, ts: Date.now() / 1000, ...event });
    } catch (e) {
      if (isStopError(e)) throw e;
    }
  }

  requestStop(reason = new StopRun('stopped', '用户停止了任务')) {
    this.abort = true;
    this.stopController.abort(reason);
    this.setRunning(true);
  }

  releaseInputs() {
    for (const release of this.inputOwners) {
      void release().catch(e => {
        if (isStopError(e)) this.requestStop(e);
        else this.emit({ type: 'log', level: 'error', message: '释放输入失败：' + e.message });
      });
    }
  }

  registerRunEndHook(key, fn, label = '') {
    const k = String(key || '').trim();
    if (!k || typeof fn !== 'function') return;
    // Stop can race an outstanding service activation. Only a previously
    // unseen endpoint may need cleanup after the original snapshot was taken.
    if (this._runEndFired && this.runEndHooks.has(k)) return;
    const entry = { key: k, fn, label: String(label || k) };
    this.runEndHooks.set(k, entry);
    if (this._runEndFired) {
      void Promise.resolve().then(() => entry.fn('stopped')).catch((e) => {
        this.emit({ type: 'log', level: 'warn', message: `外部服务清理回调（${entry.label}）失败：${e?.message || e}` });
      });
    }
  }

  runCleanupHooks(reason = 'finished') {
    if (this._runEndPromise) return this._runEndPromise;
    this._runEndFired = true;
    const entries = [...this.runEndHooks.values()];
    if (!entries.length) {
      this._runEndPromise = Promise.resolve([]);
      return this._runEndPromise;
    }
    this._runEndPromise = Promise.allSettled(entries.map(async (entry) => {
      try {
        const res = await entry.fn(reason);
        if (res && res.ok === false) {
          this.emit({
            type: 'log',
            level: 'warn',
            message: `外部服务结束清理回调（${entry.label}）未成功：${res.error || `HTTP ${res.status || 0}`}`,
          });
        }
        return res;
      } catch (e) {
        this.emit({
          type: 'log',
          level: 'warn',
          message: `外部服务结束清理回调（${entry.label}）异常：${e?.message || e}`,
        });
        return { ok: false, error: e?.message || String(e) };
      }
    }));
    return this._runEndPromise;
  }

  setRunning(running) {
    this.running = running;
    if (!running) this.releaseInputs();
    if (running) {
      const list = this._resumeResolvers;
      this._resumeResolvers = [];
      for (const resolve of list) resolve();
    }
  }

  waitResume() {
    if (this.running) return Promise.resolve();
    return new Promise((resolve) => this._resumeResolvers.push(resolve));
  }

  checkStop() {
    if (!this.abort) return;
    const reason = this.stopController.signal.reason;
    if (isStopError(reason)) throw reason;
    throw new StopRun('stopped', '用户停止了任务');
  }

  async gate() {
    this.checkStop();
    if (!this.running) {
      this.emit({ type: 'paused' });
      await this.waitResume();
      this.checkStop();
      this.emit({ type: 'resumed' });
    }
    this.checkStop();
  }

  sleep(seconds, stopCheck = null) {
    const check = typeof stopCheck === 'function' ? stopCheck : () => this.checkStop();
    const total = Math.max(0, Number(seconds) || 0) * 1000;
    const end = Date.now() + total;
    return (async () => {
      for (;;) {
        check();
        await this.gate();
        const left = end - Date.now();
        if (left <= 0) return;
        await sdkSleep(null, Math.min(100, left) / 1000);
      }
    })();
  }
}

class ExecContext {
  constructor(executor, flow, windowInfo = null, inheritWindow = false, frame = null, cancelToken = null, opts = null, params = null, inheritedCoordRef = null, sessionMode = '') {
    this.executor = executor;
    this.runtime = executor.runtime;
    this.host = executor.host;
    this.flow = flow;
    this.frame = frame;
    this.cancelToken = cancelToken;
    this.activeStepCancel = cancelToken;
    this.window = windowInfo;
    this.inheritWindow = inheritWindow;
    const rawSess = String(sessionMode || executor.runtime.executionMode || 'local').trim().toLowerCase();
    this._sessionMode = rawSess === 'child_session' ? 'child_session' : 'local';
    this.coordRef = null;
    const flowRefW = Number(flow?.target?.reference_width || 0);
    const flowRefH = Number(flow?.target?.reference_height || 0);
    const flowFit = flow?.target?.coord_fit ? String(flow.target.coord_fit) : undefined;
    const flowInset = (flow?.target?.coord_inset && typeof flow.target.coord_inset === 'object') ? { ...flow.target.coord_inset } : undefined;
    if (flowRefW > 0 && flowRefH > 0) {
      this.coordRef = {
        refW: Math.round(flowRefW),
        refH: Math.round(flowRefH),
        hwnd: Number(windowInfo?.hwnd || 0),
        source: 'flow_target',
        ...(flowFit ? { fit: flowFit } : {}),
        ...(flowInset ? { inset: flowInset } : {}),
      };
    } else if (
      inheritedCoordRef
      && Number(inheritedCoordRef.refW) > 0
      && Number(inheritedCoordRef.refH) > 0
      && (!inheritedCoordRef.hwnd || !windowInfo?.hwnd || Number(inheritedCoordRef.hwnd) === Number(windowInfo.hwnd))
    ) {
      this.coordRef = { ...inheritedCoordRef };
    }
    this.settings = executor.runtime.settings;
    this.inputs = createInputOwner(this);
    this.vars = executor.runtime.variables;
    this.opts = (opts && typeof opts === 'object') ? opts : effectiveOptions(flow, {});
    this.params = (params && typeof params === 'object') ? params : effectiveParams(flow, {});
    this.targetWindowTitle = resolveWindowTitleExpr((flow.target || {}).window_title, this.vars, this.opts, this.params);
    this.dryRun = executor.runtime.dryRun;
    this.nodeOutputs = {};
    this.dataCache = new Map();
    this.dataStack = [];
    this.captureCache = null;
    this.captureAt = 0;
    this.fullCache = null;
    this.fullAt = 0;
    this.ocrCache = new Map();
    this.dataIn = new Map();
    this.execOut = new Map();
    this.nodeMap = new Map();
    const metaMap = {};
    for (const n of flow.nodes || []) {
      this.nodeMap.set(n.id, n);
      metaMap[n.id] = NODE_TYPES[n.type] || null;
    }
    for (const e of flow.edges || []) {
      const sm = metaMap[e.source];
      const tm = metaMap[e.target];
      if (sm && sm.execOutputs.some((p) => p.id === e.sourceHandle)) {
        this.execOut.set(`${e.source}\u0000${e.sourceHandle}`, e);
      }
      if (tm && tm.dataInputs.some((p) => p.id === e.targetHandle)) {
        this.dataIn.set(`${e.target}\u0000${e.targetHandle}`, e);
      }
    }
  }

  get currentFrame() { return this.frame || this.executor.frames[this.executor.frames.length - 1]; }
  emit(event) { this.runtime.emit(event); }

  touchActivity(kind = 'sdk', detail = '') {
    const now = Date.now();
    if (!this._lastHeartbeatAt || (now - this._lastHeartbeatAt) >= 350) {
      this._lastHeartbeatAt = now;
      this.emit({ type: 'heartbeat', source: 'script', kind: String(kind || 'sdk'), detail: String(detail || '') });
    }
  }

  recordScriptMetric(category = 'other', ms = 0, phase = '') {
    const now = Date.now();
    this._lastHeartbeatAt = now;
    this.emit({
      type: 'script_metric',
      category: String(category || 'other'),
      ms: Math.max(0, Number(ms) || 0),
      phase: String(phase || ''),
    });
  }

  log(message, level = 'info', nodeId = null, extra = {}) {
    this.emit({ type: 'log', level, message: String(message), node_id: nodeId, ...extra });
  }

  checkStop(token = currentStep()) {
    this.runtime.checkStop?.();
    if (isCancelled(token) || isCancelled(this.cancelToken) || isCancelled(this.activeStepCancel)) {
      throw new NodeError('节点执行超时');
    }
  }
  gate() { return this.runtime.gate(); }
  sleep(seconds) { return this.runtime.sleep(seconds, () => this.checkStop()); }
  beginStep() { this.dataCache.clear(); }

  windowTitle() {
    return this.targetWindowTitle;
  }

  invalidateChangedWindow(info) {
    const prev = this.window;
    if (!prev || !['hwnd', 'pid', 'client_width', 'client_height', 'width', 'height', 'minimized']
      .some(key => prev[key] !== info[key])) return;
    this.captureCache = this.fullCache = null;
    this.captureAt = this.fullAt = 0;
    this.ocrCache.clear();
    this._detectStateStreaks?.clear();
  }

  setTargetWindow(info) {
    if (!info) return;
    const prevHwnd = Number(this.window?.hwnd || 0);
    const nextHwnd = Number(info.hwnd || 0);
    this.invalidateChangedWindow(info);
    this.window = info;
    this.lostBinding = false;
    this.targetWindowTitle = String(info.title || '').trim();
    if (nextHwnd && prevHwnd && nextHwnd !== prevHwnd) {
      if (this.coordRef && this.coordRef.hwnd && Number(this.coordRef.hwnd) !== nextHwnd) {
        if (this.coordRef.source === 'resize') {
          const flowRefW = Number(this.flow?.target?.reference_width || 0);
          const flowRefH = Number(this.flow?.target?.reference_height || 0);
          const ownTitle = resolveWindowTitleExpr((this.flow.target || {}).window_title, this.vars, this.opts, this.params);
          const matchesOwn = !ownTitle || this.targetWindowTitle.toLowerCase().includes(ownTitle.toLowerCase());
          const flowFit = this.flow?.target?.coord_fit ? String(this.flow.target.coord_fit) : undefined;
          const flowInset = (this.flow?.target?.coord_inset && typeof this.flow.target.coord_inset === 'object') ? { ...this.flow.target.coord_inset } : undefined;
          this.coordRef = (flowRefW > 0 && flowRefH > 0 && matchesOwn)
            ? {
              refW: Math.round(flowRefW),
              refH: Math.round(flowRefH),
              hwnd: nextHwnd,
              source: 'flow_target',
              ...(flowFit ? { fit: flowFit } : {}),
              ...(flowInset ? { inset: flowInset } : {}),
            }
            : null;
        } else if (this.coordRef.source === 'flow_target') {
          this.coordRef = { ...this.coordRef, hwnd: nextHwnd };
        }
      }
    } else if (nextHwnd && this.coordRef && !this.coordRef.hwnd) {
      this.coordRef = { ...this.coordRef, hwnd: nextHwnd };
    }
  }

  /** Drop a cached window when an app replaces its host window during launch. */
  clearTargetWindow() {
    this.window = null;
    this.captureCache = null;
    this.captureAt = 0;
    this.fullCache = null;
    this.fullAt = 0;
    this.ocrCache.clear();
    this._detectStateStreaks?.clear();
    this.targetWindowTitle = resolveWindowTitleExpr((this.flow.target || {}).window_title, this.vars, this.opts, this.params);
  }

  setCoordReference(refW, refH, hwndOrOpts = 0, source = 'resize', optsArg = null) {
    const rw = Math.round(Number(refW || 0));
    const rh = Math.round(Number(refH || 0));
    let hwnd = 0;
    let opts = optsArg;
    let src = source;
    if (hwndOrOpts && typeof hwndOrOpts === 'object') {
      opts = hwndOrOpts;
      src = String(opts.source || 'script');
    } else {
      hwnd = Number(hwndOrOpts || 0);
    }
    if (rw > 0 && rh > 0) {
      const next = { refW: rw, refH: rh, hwnd: Number(hwnd || this.window?.hwnd || 0), source: src };
      if (opts && typeof opts === 'object') {
        if (opts.fit) next.fit = String(opts.fit);
        if (opts.inset && typeof opts.inset === 'object') next.inset = { ...opts.inset };
      }
      this.coordRef = next;
    } else {
      this.coordRef = null;
    }
    return this.coordRef;
  }

  clearCoordReference() {
    this.coordRef = null;
  }

  getCoordScale(frameOrWin = null) {
    const hasDim = frameOrWin && (
      Number(frameOrWin.client_width ?? frameOrWin.width ?? 0) > 0
      && Number(frameOrWin.client_height ?? frameOrWin.height ?? 0) > 0
    );
    let target = hasDim ? frameOrWin : null;
    if (!target && frameOrWin?.captureId && this.captureCache && Number(this.captureCache.captureId) === Number(frameOrWin.captureId)) {
      target = this.captureCache;
    }
    if (!target) target = this.window;
    if (!this.coordRef) return computeCoordScale(null, target);
    const activeHwnd = Number(this.window?.hwnd || 0);
    if (this.coordRef.source === 'resize' && this.coordRef.hwnd && activeHwnd && Number(this.coordRef.hwnd) !== activeHwnd) {
      return computeCoordScale(null, target);
    }
    return computeCoordScale(this.coordRef, target);
  }

  mapPointToPhysical(x, y, frameOrWin = null) {
    return toPhysicalPoint(x, y, this.getCoordScale(frameOrWin));
  }

  mapRegionToPhysical(region, frameOrWin = null) {
    return toPhysicalRegion(region, this.getCoordScale(frameOrWin));
  }

  async resolveWindow() {
    if (this.window) return this.window;
    const title = this.windowTitle();
    if (!title && this.lostBinding) throw new NodeError('目标窗口已失效，请显式重新绑定窗口');
    const info = await this.host.findWindow(title || null);
    this.checkStop();
    if (info) this.setTargetWindow(info);
    return info;
  }

  async requireWindow() {
    this.checkStop();
    if (this.window?.hwnd) {
      const current = await refreshWindow(this, this.window);
      this.invalidateChangedWindow(current);
      this.window = current;
      return this.window;
    }
    const info = await this.resolveWindow();
    if (!info?.hwnd) throw new NodeError('找不到目标窗口，请先打开并绑定目标窗口');
    return info;
  }

  async verifyBoundWindow() {
    if (this.window || this.windowTitle() || this.lostBinding) await this.requireWindow();
    this.checkStop();
    return this.window?.hwnd || 0;
  }

  requireInputRoute(mode, name) {
    this.checkStop();
    const m = this.effectiveInputMode(mode);
    const method = m === 'cdp' ? 'cdp' + name : m === 'background_msg' ? 'bg' + name : '';
    if ((method && typeof this.host[method] !== 'function') || (!method && m !== 'foreground')) {
      throw new NodeError('当前宿主不支持 ' + m + ' 的 ' + name + ' 输入');
    }
    if (m === 'foreground' && !this.isChildSession) this.host.claimForeground?.();
    return m;
  }

  get executionMode() {
    return this._sessionMode === 'child_session' ? 'child_session' : 'local';
  }

  get isChildSession() {
    return this.executionMode === 'child_session';
  }

  async restoreSession(mode) {
    if (typeof this.host.ensureSessionMode !== 'function') return;
    try {
      await this.host.ensureSessionMode(mode);
    } catch (e) {
      // The actuator may still point to the other desktop. A failed restore
      // must block further dispatch even if caller code handles the error.
      const stop = isStopError(e) ? e : new StopRun('error', '恢复执行环境失败：' + e.message);
      this.runtime.requestStop(stop);
      throw stop;
    }
  }

  async withSession(targetMode, fn) {
    if (typeof fn !== 'function') throw new NodeError('withSession 需要回调函数');
    const desired = String(targetMode || '').trim().toLowerCase();
    if (!['', 'inherit', 'local', 'child_session'].includes(desired)) throw new NodeError('未知执行环境：' + desired);
    const nextMode = desired === 'child_session'
      ? 'child_session'
      : (desired === 'local' ? 'local' : this.executionMode);
    if (nextMode === this.executionMode) {
      return fn();
    }
    const prevMode = this._sessionMode;
    const prevWindow = this.window;
    const prevTitle = this.targetWindowTitle;
    const prevCoordRef = this.coordRef;
    const prevCapture = this.captureCache;
    const prevCaptureAt = this.captureAt;
    const prevFull = this.fullCache;
    const prevFullAt = this.fullAt;
    if (typeof this.host.ensureSessionMode === 'function') {
      await this.host.ensureSessionMode(nextMode);
    }
    this._sessionMode = nextMode;
    this.window = null;
    this.coordRef = null;
    this.captureCache = null;
    this.captureAt = 0;
    this.fullCache = null;
    this.fullAt = 0;
    this.ocrCache.clear();
    try {
      return await fn();
    } finally {
      try {
        await this.restoreSession(prevMode);
      } finally {
        this._sessionMode = prevMode;
        this.window = prevWindow;
        this.targetWindowTitle = prevTitle;
        this.coordRef = prevCoordRef;
        this.captureCache = prevCapture;
        this.captureAt = prevCaptureAt;
        this.fullCache = prevFull;
        this.fullAt = prevFullAt;
        this.ocrCache.clear();
      }
    }
  }

  effectiveInputMode(overrideMode = '') {
    const ov = String(overrideMode || '').trim();
    let resolved = '';
    if (ov && ov !== 'inherit') resolved = ov;
    else if (this.runtime.inputMode && this.runtime.inputMode !== 'inherit') resolved = this.runtime.inputMode;
    else resolved = String(this.flow.settings?.input_mode || this.settings?.default_input_mode || 'foreground').trim() || 'foreground';
    // Inside an isolated Windows Child Session, physical foreground input IS true zero-interference background execution;
    // never downgrade to legacy background_msg (WM_LBUTTONDOWN) when running in child_session mode.
    if (this.isChildSession && resolved === 'background_msg') return 'foreground';
    return resolved;
  }

  setInputMode(mode = '') {
    const m = String(mode || '').trim();
    if (!require('../shared/input-contract').inputModes.includes(m)) throw new NodeError('未知输入模式：' + m);
    this.runtime.inputMode = (this.isChildSession && m === 'background_msg') ? 'foreground' : m;
    return this.effectiveInputMode();
  }

  setBgFallback(enabled = false) {
    this.runtime.bgFallback = this.isChildSession ? false : !!enabled;
    return this.runtime.bgFallback;
  }

  isBgFallbackEnabled() {
    return !!this.runtime.bgFallback;
  }

  effectiveOcclusionPolicy() {
    return String(this.flow.settings?.occlusion_policy || this.settings?.occlusion_policy || 'penetrate_msg').trim() || 'penetrate_msg';
  }

  isBackgroundMode(overrideMode = '') {
    return this.effectiveInputMode(overrideMode) !== 'foreground';
  }

  cdpConfig() {
    return {
      endpoint: String(this.flow.settings?.cdp_endpoint || this.settings?.cdp_endpoint || 'http://127.0.0.1:9222').trim(),
      target: String(this.flow.settings?.cdp_target || this.windowTitle() || '').trim(),
    };
  }

  humanizeProfile() {
    const profile = resolveHumanizeConfig(this.settings?.humanize, this.flow.settings?.humanize);
    if (this.dryRun && !this.settings?.allowDryRunHumanize) {
      return { ...profile, preDelayMinMs: 0, preDelayMaxMs: 0, timingPct: 0, holdJitterPct: 0 };
    }
    return profile;
  }

  applyPointJitter(cx, cy, jitterOverride = -1) {
    if (cx === null || cx === undefined || cy === null || cy === undefined) {
      return { x: cx, y: cy };
    }
    const ov = Number(jitterOverride);
    let radius = 0;
    if (Number.isFinite(ov) && ov === 0) {
      radius = 0;
    } else if (Number.isFinite(ov) && ov > 0) {
      radius = ov;
    } else {
      const hu = this.humanizeProfile();
      radius = hu.mode !== 'off' ? (hu.jitterPx || 0) : 0;
    }
    if (radius <= 0) return { x: Math.round(Number(cx)), y: Math.round(Number(cy)) };
    const bounds = this.window && this.window.client_width > 0 && this.window.client_height > 0
      ? { width: this.window.client_width, height: this.window.client_height }
      : null;
    return jitterPoint(cx, cy, radius, bounds);
  }

  jitterWait(baseSec) {
    const hu = this.humanizeProfile();
    if (hu.mode === 'off' || !hu.timingPct) return Math.max(0, Number(baseSec) || 0);
    return jitterDurationSec(baseSec, hu.timingPct, 0.01);
  }

  async applyPreActionDelay(fromReactor = false) {
    if (fromReactor) return;
    const hu = this.humanizeProfile();
    if (hu.mode === 'off') return;
    const sec = randomPreDelaySec(hu.preDelayMinMs, hu.preDelayMaxMs);
    if (sec > 0.002) await this.sleep(sec);
  }

  async focusTarget(overrideMode = '') {
    if (this.dryRun) return true;
    if (this.isBackgroundMode(overrideMode)) return true;
    try {
      const info = await this.requireWindow();
      this.checkStop();
      this.host.claimForeground?.();
      const okFocus = await this.host.focusWindow(info.hwnd);
      if (okFocus) {
        await this.requireWindow();
      }
      return okFocus;
    } catch (e) {
      if (isStopError(e) || this.lostBinding) throw e;
      this.checkStop();
      return false;
    }
  }

  async toScreen(x, y) {
    const info = await this.requireWindow();
    this.checkStop();
    return [Math.round(info.client_x + Number(x || 0)), Math.round(info.client_y + Number(y || 0))];
  }

  async resolveScreenPoint(x, y) {
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
      throw new NodeError('meo.window.toScreen 需要有效的数值坐标 x、y');
    }
    const info = await this.requireWindow();
    this.checkStop();
    const mapped = this.mapPointToPhysical(nx, ny, info);
    const clientX = Math.round(mapped.x);
    const clientY = Math.round(mapped.y);
    const windowX = Math.round(Number(info.client_x || 0));
    const windowY = Math.round(Number(info.client_y || 0));
    const clientWidth = Math.max(0, Math.round(Number(info.client_width || 0)));
    const clientHeight = Math.max(0, Math.round(Number(info.client_height || 0)));
    return {
      x: windowX + clientX,
      y: windowY + clientY,
      clientX,
      clientY,
      windowX,
      windowY,
      clientWidth,
      clientHeight,
      rx: clientWidth > 0 ? Math.round((clientX / clientWidth) * 1000000) / 1000000 : 0,
      ry: clientHeight > 0 ? Math.round((clientY / clientHeight) * 1000000) / 1000000 : 0,
      hwnd: Number(info.hwnd || 0),
    };
  }

  async registerSidecarRunEnd(idOrSpec, hookSpec = null, opts = {}) {
    const optional = Boolean(opts?.optional);
    const overrides = opts?.overrides ?? null;
    const sc = this.host?.sidecar;
    let desc = null;
    if (typeof sc?.resolveRunEndHook === 'function') {
      try {
        desc = sc.resolveRunEndHook(idOrSpec, hookSpec, { optional, overrides });
      } catch (e) {
        if (isStopError(e)) throw e;
        if (optional) return { ok: false, registered: false, error: e.message };
        throw new NodeError(e.message || String(e));
      }
    } else {
      const { buildRunEndHookDescriptor } = require('../shared/sidecar-contract');
      let spec = null;
      if (typeof idOrSpec === 'string') {
        const key = idOrSpec.trim();
        spec = typeof sc?.get === 'function' ? sc.get(key) : null;
        if (!spec) {
          if (optional) return { ok: false, registered: false };
          throw new NodeError(`找不到本地服务配置: ${key}`);
        }
      } else if (idOrSpec && typeof idOrSpec === 'object') {
        spec = idOrSpec;
      } else {
        if (optional) return { ok: false, registered: false };
        throw new NodeError('缺少本地服务 ID 或配置');
      }
      if (overrides && typeof overrides === 'object') spec = { ...spec, ...overrides, id: spec.id };
      try {
        desc = buildRunEndHookDescriptor(spec, hookSpec, { optional });
      } catch (e) {
        if (isStopError(e)) throw e;
        if (optional) return { ok: false, registered: false, error: e.message };
        throw new NodeError(e.message || String(e));
      }
    }
    if (!desc) return { ok: false, registered: false };
    if (this.dryRun) {
      return {
        ok: true,
        registered: false,
        dryRun: true,
        sidecarId: desc.sidecarId,
        url: desc.url,
        method: desc.method,
        timeoutMs: desc.timeoutMs,
      };
    }
    this.runtime.registerRunEndHook(desc.key, async (reason) => {
      const meta = {
        runId: this.runtime.runId,
        flowId: this.runtime.flowId,
        reason,
        status: reason === 'stopped' ? 'stopped' : this.runtime.status,
      };
      if (typeof sc?.triggerRunEnd === 'function') {
        return sc.triggerRunEnd(desc, meta);
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), desc.timeoutMs);
      try {
        const headers = { ...(desc.headers || {}) };
        const init = { method: desc.method, headers, signal: controller.signal };
        if (!['GET', 'HEAD'].includes(desc.method) && desc.body !== null) {
          const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
          if (desc.hasBody) {
            if (desc.body !== undefined && typeof desc.body === 'object') {
              init.body = JSON.stringify(desc.body);
              if (!hasCt) headers['Content-Type'] = 'application/json';
            } else if (desc.body !== undefined) {
              init.body = String(desc.body);
            }
          } else {
            init.body = JSON.stringify({
              event: 'run_end',
              sidecar_id: desc.sidecarId,
              run_id: meta.runId || '',
              flow_id: meta.flowId || '',
              reason: meta.reason || 'finished',
              status: meta.status || '',
            });
            if (!hasCt) headers['Content-Type'] = 'application/json';
          }
        }
        const resp = await fetch(desc.url, init);
        return { ok: resp.status >= 200 && resp.status < 400, status: resp.status, url: desc.url };
      } finally {
        clearTimeout(timer);
      }
    }, desc.name || desc.sidecarId);
    return {
      ok: true,
      registered: true,
      sidecarId: desc.sidecarId,
      url: desc.url,
      method: desc.method,
      timeoutMs: desc.timeoutMs,
    };
  }

  async dispatchClick(cx, cy, { button = 'left', double = false, hold = 0.04, mode = '', activate = true, jitterPx = -1, fromReactor = false, occlusionPolicy = '', restoreBackground = false, fast = false, settleMs = -1, doubleGapMs = 0 } = {}) {
    const routeError = require('../shared/input-contract').clickRouteError(this.effectiveInputMode(mode), activate);
    if (routeError) throw new NodeError(routeError);
    const m = this.requireInputRoute(mode, 'Click');
    const hu = this.humanizeProfile();
    const isFast = Boolean(fast);
    await this.applyPreActionDelay(fromReactor || isFast);
    this.checkStop();
    const effHold = (!isFast && hu.mode !== 'off' && hu.holdJitterPct > 0) ? jitterHoldSec(hold, hu.holdJitterPct) : hold;
    const hoverSteps = (!isFast && hu.mode !== 'off' && hu.hoverApproach) ? (hu.hoverSteps || 2) : 0;
    const effJitter = (jitterPx !== -1) ? jitterPx : (isFast ? 0 : -1);
    const effSettleMs = (settleMs !== undefined && settleMs !== null && Number(settleMs) >= 0)
      ? Math.round(Number(settleMs))
      : (isFast ? 8 : -1);
    const effDoubleGapMs = Number(doubleGapMs) > 0 ? Math.round(Number(doubleGapMs)) : 0;

    if (m === 'cdp') {
      const mapped = (cx !== null && cx !== undefined && cy !== null && cy !== undefined)
        ? this.mapPointToPhysical(cx, cy)
        : { x: 0, y: 0 };
      const pt = this.applyPointJitter(mapped.x, mapped.y, effJitter);
      this.checkStop();
      return this.host.cdpClick(this.cdpConfig(), pt.x, pt.y, button, double, effHold, { hoverSteps, fast: isFast });
    }
    if (m === 'background_msg') {
      if (!activate && !this.window?.hwnd && !this.windowTitle()) throw new NodeError('关闭模拟激活前需先绑定目标窗口');
      const info = await this.requireWindow();
      const mapped = (cx !== null && cx !== undefined && cy !== null && cy !== undefined)
        ? this.mapPointToPhysical(cx, cy, info)
        : { x: Math.round((info.client_width || 0) / 2), y: Math.round((info.client_height || 0) / 2) };
      const pt = this.applyPointJitter(Math.round(mapped.x), Math.round(mapped.y), effJitter);
      this.checkStop();
      const receipt = await this.host.bgClick(info.hwnd, pt.x, pt.y, button, double, effHold, {
        activate,
        hoverSteps,
        fast: isFast,
        ...(effSettleMs >= 0 ? { settleMs: effSettleMs } : {}),
        ...(effDoubleGapMs > 0 ? { doubleGapMs: effDoubleGapMs } : {}),
      });
      if (receipt?.ok === false || receipt?.posted === false) throw new NodeError(receipt.error || '后台点击投递失败，请核实目标状态，勿补点');
      return receipt;
    }
    let sx = null, sy = null, jx = cx, jy = cy;
    if (cx !== null && cx !== undefined && cy !== null && cy !== undefined) {
      const info = await this.requireWindow();
      const mapped = this.mapPointToPhysical(cx, cy, info);
      const pt = this.applyPointJitter(mapped.x, mapped.y, effJitter);
      jx = pt.x;
      jy = pt.y;
      sx = Math.round(info.client_x + jx);
      sy = Math.round(info.client_y + jy);
    } else {
      await this.verifyBoundWindow();
    }
    const moveDuration = (!fromReactor && !isFast && hu.mode !== 'off' && hu.curveMove && hu.curveDurationMs > 0)
      ? jitterDurationSec(hu.curveDurationMs / 1000, hu.timingPct || 15, 0.04)
      : 0;
    const meta = {
      hwnd: this.window?.hwnd || 0,
      clientX: jx !== null && jx !== undefined ? Math.round(Number(jx)) : undefined,
      clientY: jy !== null && jy !== undefined ? Math.round(Number(jy)) : undefined,
      occlusionPolicy: occlusionPolicy || this.effectiveOcclusionPolicy(),
      restoreBackground: !!restoreBackground,
      moveDuration,
      curve: !fromReactor && !isFast && hu.mode !== 'off' && !!hu.curveMove,
      hoverSteps,
      ...(isFast ? { fast: true } : {}),
      ...(effSettleMs >= 0 ? { settleMs: effSettleMs } : {}),
      ...(effDoubleGapMs > 0 ? { doubleGapMs: effDoubleGapMs } : {}),
    };
    this.checkStop();
    const res = await this.host.click(sx, sy, button, double, effHold, meta);
    return { ...(res && typeof res === 'object' ? res : {}), screenX: sx ?? 0, screenY: sy ?? 0, clientX: jx ?? 0, clientY: jy ?? 0 };
  }

  async dispatchMove(cx, cy, duration = 0.2, mode = '', jitterPx = -1) {
    const m = this.requireInputRoute(mode, 'Move');
    const hu = this.humanizeProfile();
    await this.applyPreActionDelay(false);
    this.checkStop();
    const effDur = hu.mode !== 'off' && hu.timingPct > 0 ? jitterDurationSec(duration, hu.timingPct, 0.02) : duration;
    if (m === 'cdp' && typeof this.host.cdpMove === 'function') {
      const mapped = this.mapPointToPhysical(cx, cy);
      const pt = this.applyPointJitter(mapped.x, mapped.y, jitterPx);
      this.checkStop();
      return this.host.cdpMove(this.cdpConfig(), pt.x, pt.y, effDur);
    }
    if (m === 'background_msg' && typeof this.host.bgMove === 'function') {
      const info = await this.requireWindow();
      const mapped = this.mapPointToPhysical(cx, cy, info);
      const pt = this.applyPointJitter(mapped.x, mapped.y, jitterPx);
      this.checkStop();
      return this.host.bgMove(info.hwnd, pt.x, pt.y, effDur);
    }
    const info = await this.requireWindow();
    const mapped = this.mapPointToPhysical(cx, cy, info);
    const pt = this.applyPointJitter(mapped.x, mapped.y, jitterPx);
    const sx = Math.round(info.client_x + pt.x), sy = Math.round(info.client_y + pt.y);
    this.checkStop();
    const res = await this.host.mouseMove(sx, sy, effDur, { hwnd: info.hwnd, curve: hu.mode !== 'off' && !!hu.curveMove });
    return { ...(res && typeof res === 'object' ? res : {}), screenX: sx, screenY: sy };
  }

  async dispatchMoveRelative(dx, dy, opts = {}) {
    const o = (opts && typeof opts === 'object') ? opts : {};
    const rdx = Math.round(Number(dx) || 0);
    const rdy = Math.round(Number(dy) || 0);
    const duration = Math.max(0, Number(o.duration) || 0);
    const steps = Math.max(0, Math.round(Number(o.steps) || 0));
    if (typeof this.host.mouseRelative !== 'function') {
      throw new NodeError('当前宿主不支持相对鼠标位移 (mouseRelative)');
    }
    if (this.requireInputRoute(o.inputMode, 'MouseRelative') !== 'foreground') throw new NodeError('相对位移仅支持前台输入');
    const hwnd = await this.verifyBoundWindow();
    this.checkStop();
    return this.host.mouseRelative(rdx, rdy, { duration, steps }, hwnd);
  }

  async dispatchDrag(x1, y1, x2, y2, duration = 0.4, button = 'left', mode = '', jitterPx = -1, extra = {}) {
    const m = this.requireInputRoute(mode, 'Drag');
    const hu = this.humanizeProfile();
    await this.applyPreActionDelay(false);
    this.checkStop();
    const ex = (extra && typeof extra === 'object') ? extra : {};
    const exactLinear = Boolean(ex.linear) || Number(jitterPx) === 0;
    const effJitter = exactLinear ? 0 : jitterPx;
    const effDur = (!exactLinear && hu.mode !== 'off' && hu.timingPct > 0)
      ? jitterDurationSec(duration, hu.timingPct, 0.05)
      : duration;
    const curve = !exactLinear && hu.mode !== 'off' && !!hu.curveMove;
    const holdEndMs = Math.max(0, Number(ex.holdEndMs) || 0);
    if (m === 'cdp' && typeof this.host.cdpDrag === 'function') {
      const m1 = this.mapPointToPhysical(x1, y1);
      const m2 = this.mapPointToPhysical(x2, y2);
      const p1 = this.applyPointJitter(m1.x, m1.y, effJitter);
      const p2 = this.applyPointJitter(m2.x, m2.y, effJitter);
      this.checkStop();
      return this.host.cdpDrag(this.cdpConfig(), p1.x, p1.y, p2.x, p2.y, effDur, button, { curve, holdEndMs });
    }
    if (m === 'background_msg' && typeof this.host.bgDrag === 'function') {
      const info = await this.requireWindow();
      const m1 = this.mapPointToPhysical(x1, y1, info);
      const m2 = this.mapPointToPhysical(x2, y2, info);
      const p1 = this.applyPointJitter(m1.x, m1.y, effJitter);
      const p2 = this.applyPointJitter(m2.x, m2.y, effJitter);
      this.checkStop();
      return this.host.bgDrag(info.hwnd, p1.x, p1.y, p2.x, p2.y, effDur, button, holdEndMs > 0 ? { holdEndMs } : undefined);
    }
    const info = await this.requireWindow();
    const m1 = this.mapPointToPhysical(x1, y1, info);
    const m2 = this.mapPointToPhysical(x2, y2, info);
    const p1 = this.applyPointJitter(m1.x, m1.y, effJitter);
    const p2 = this.applyPointJitter(m2.x, m2.y, effJitter);
    const sx1 = Math.round(info.client_x + p1.x), sy1 = Math.round(info.client_y + p1.y);
    const sx2 = Math.round(info.client_x + p2.x), sy2 = Math.round(info.client_y + p2.y);
    const moveDuration = curve && hu.curveDurationMs > 0 ? jitterDurationSec(hu.curveDurationMs / 1000, hu.timingPct || 15, 0.04) : 0;
    this.checkStop();
    return this.host.drag(sx1, sy1, sx2, sy2, effDur, button, {
      hwnd: this.window?.hwnd || 0,
      occlusionPolicy: ex.occlusionPolicy || this.effectiveOcclusionPolicy(),
      restoreBackground: !!ex.restoreBackground,
      curve,
      moveDuration,
      ...(holdEndMs > 0 ? { holdEndMs } : {}),
    });
  }

  async dispatchScroll(amount, horizontal = false, cx = null, cy = null, mode = '') {
    const m = this.requireInputRoute(mode, 'Scroll');
    await this.applyPreActionDelay(false);
    this.checkStop();
    if (m === 'cdp' && typeof this.host.cdpScroll === 'function') {
      const mapped = (cx !== null && cx !== undefined && cy !== null && cy !== undefined)
        ? this.mapPointToPhysical(cx, cy)
        : { x: 400, y: 300 };
      this.checkStop();
      return this.host.cdpScroll(this.cdpConfig(), amount, horizontal, mapped.x, mapped.y);
    }
    if (m === 'background_msg' && typeof this.host.bgScroll === 'function') {
      const info = await this.requireWindow();
      const mapped = (cx !== null && cx !== undefined && cy !== null && cy !== undefined)
        ? this.mapPointToPhysical(cx, cy, info)
        : { x: cx, y: cy };
      this.checkStop();
      return this.host.bgScroll(info.hwnd, amount, horizontal, mapped.x, mapped.y);
    }
    if (cx !== null && cx !== undefined && cy !== null && cy !== undefined) {
      const info = await this.requireWindow();
      const mapped = this.mapPointToPhysical(cx, cy, info);
      const sx = Math.round(info.client_x + mapped.x), sy = Math.round(info.client_y + mapped.y);
      this.checkStop();
      await this.host.mouseMove(sx, sy, 0, { hwnd: info.hwnd });
    }
    const hwnd = await this.verifyBoundWindow();
    this.checkStop();
    return this.host.scroll(amount, horizontal, hwnd);
  }

  async dispatchMouseButton(button = 'left', btnMode = 'tap', opts = {}, bindRelease = null) {
    const o = opts || {};
    const hold = Math.max(0, num(o.hold, 0.035));
    const mode = this.effectiveInputMode(o.inputMode);
    if (btnMode === 'tap' && (mode !== 'foreground' || typeof this.host.mouseButton !== 'function')) {
      return this.dispatchClick(o.x, o.y, { button, hold, mode });
    }
    if (mode !== 'foreground' || typeof this.host.mouseButton !== 'function') {
      throw new NodeError('当前输入通道不支持独立鼠标按下/释放：' + mode);
    }
    this.checkStop();
    if (!this.isChildSession) this.host.claimForeground?.();
    let sx = null, sy = null;
    if (o.x != null && o.y != null) {
      const info = await this.requireWindow();
      const mapped = this.mapPointToPhysical(num(o.x, 0), num(o.y, 0), info);
      sx = Math.round(info.client_x + mapped.x);
      sy = Math.round(info.client_y + mapped.y);
    } else if (btnMode !== 'up') await this.verifyBoundWindow();
    this.checkStop();
    bindRelease?.(this.host.bindRelease?.('mouse', button, mode) || (() => this.host.mouseButton(button, 'up', {})));
    return this.host.mouseButton(button, btnMode, { hold, x: sx, y: sy, hwnd: this.window?.hwnd || 0 });
  }

  async dispatchKey(key, keyMode = 'tap', hold = 0.05, times = 1, mode = '', fromReactor = false, bindRelease = null) {
    const m = this.requireInputRoute(mode, 'Key');
    const hu = this.humanizeProfile();
    await this.applyPreActionDelay(fromReactor);
    this.checkStop();
    const effHold = hu.mode !== 'off' && hu.holdJitterPct > 0 ? jitterHoldSec(hold, hu.holdJitterPct) : hold;
    if (m === 'cdp' && typeof this.host.cdpKey === 'function') {
      this.checkStop();
      const cfg = this.cdpConfig();
      // The real CDP host binds the verified session immediately before dispatch.
      // Legacy embedders without that callback only receive a release on success.
      let bound = false;
      const result = await this.host.cdpKey(cfg, key, keyMode, effHold, times,
        bindRelease && (release => { bound = true; bindRelease(release); }));
      if (!bound && result?.ok !== false) bindRelease?.(() => this.host.cdpKey(cfg, key, 'up', 0, 1));
      return result;
    }
    if (m === 'background_msg' && typeof this.host.bgKey === 'function') {
      const info = await this.requireWindow();
      this.checkStop();
      bindRelease?.(this.host.bindRelease?.('key', key, m, info.hwnd) || (() => this.host.bgKey(info.hwnd, key, 'up', 0, 1)));
      return this.host.bgKey(info.hwnd, key, keyMode, effHold, times);
    }
    const hwnd = await this.verifyBoundWindow();
    this.checkStop();
    const scan = boolean(this.settings.use_scancode, true);
    bindRelease?.(this.host.bindRelease?.('key', key, m, hwnd, scan) || (() => this.host.key(key, 'up', 0, 1, scan)));
    return this.host.key(key, keyMode, effHold, times, scan, hwnd);
  }

  async dispatchCombo(combo, hold = 0.06, mode = '', fromReactor = false) {
    const m = this.requireInputRoute(mode, 'Combo');
    const hu = this.humanizeProfile();
    await this.applyPreActionDelay(fromReactor);
    this.checkStop();
    const effHold = hu.mode !== 'off' && hu.holdJitterPct > 0 ? jitterHoldSec(hold, hu.holdJitterPct) : hold;
    if (m === 'cdp' && typeof this.host.cdpCombo === 'function') {
      this.checkStop();
      return this.host.cdpCombo(this.cdpConfig(), combo, effHold);
    }
    if (m === 'background_msg' && typeof this.host.bgCombo === 'function') {
      const info = await this.requireWindow();
      this.checkStop();
      return this.host.bgCombo(info.hwnd, combo, effHold);
    }
    const hwnd = await this.verifyBoundWindow();
    this.checkStop();
    return this.host.combo(combo, effHold, boolean(this.settings.use_scancode, true), hwnd);
  }

  async dispatchText(content, interval = 0.01, mode = '') {
    const m = this.requireInputRoute(mode, 'Text');
    const hu = this.humanizeProfile();
    await this.applyPreActionDelay(false);
    this.checkStop();
    const effInterval = hu.mode !== 'off' && hu.timingPct > 0 ? jitterDurationSec(Math.max(interval, 0.015), hu.timingPct, 0.005) : interval;
    if (m === 'cdp' && typeof this.host.cdpText === 'function') {
      this.checkStop();
      return this.host.cdpText(this.cdpConfig(), content, effInterval);
    }
    if (m === 'background_msg' && typeof this.host.bgText === 'function') {
      const info = await this.requireWindow();
      this.checkStop();
      return this.host.bgText(info.hwnd, content, effInterval);
    }
    const hwnd = await this.verifyBoundWindow();
    this.checkStop();
    return this.host.typeText(content, effInterval, boolean(this.settings.use_scancode, true), hwnd);
  }

  async capture(fresh = false, opts = null) {
    const o = (opts && typeof opts === 'object') ? opts : null;
    const requestedMode = o && o.mode ? String(o.mode).trim().toLowerCase() : '';
    if (requestedMode && !CAPTURE_MODES.includes(requestedMode)) {
      throw new NodeError('未知采集模式 ' + requestedMode);
    }
    const ttl = Math.max(0, Number(this.settings.data_cache_ms ?? 120));
    const now = Date.now();
    if (!fresh && !requestedMode && this.captureCache && now - this.captureAt <= ttl) {
      const cached = cachedCapture(this.captureCache, now - this.captureAt);
      if (cached) return cached;
    }

    if (this.effectiveInputMode() === 'cdp' && typeof this.host.cdpCapture === 'function') {
      const cdpCapMode = requestedMode || String(this.flow.settings?.capture_mode || this.settings.capture_mode || '').trim();
      const cap = await this.host.cdpCapture(this.cdpConfig(), cdpCapMode ? { mode: cdpCapMode } : {});
      if (!cap) throw new NodeError('CDP 后台截取页面失败');
      this.captureCache = cap;
      this.captureAt = now;
      return cap;
    }

    if (this.dryRun && !this.window && !this.windowTitle()) return null;
    const info = await this.requireWindow();
    let capMode = requestedMode || this.flow.settings?.capture_mode || this.settings.capture_mode || 'auto';
    if (!requestedMode) {
      if (this.effectiveInputMode() === 'background_msg' && capMode === 'auto') {
        capMode = 'background';
      } else if (this.effectiveInputMode() === 'foreground' && this.runtime.inputMode === 'foreground' && capMode === 'background') {
        capMode = 'auto';
      }
    }
    const cap = await this.host.captureClient(info.hwnd, capMode);
    if (!cap) throw new NodeError(`截取窗口失败：${info.title}（游戏可能使用了独占全屏、已最小化或受保护渲染）`);
    this.captureCache = cap;
    this.captureAt = now;
    return cap;
  }

  async releaseCapture(captureId) {
    const id = Math.trunc(Number(captureId || 0));
    if (!(id > 0)) return false;
    if (this.captureCache && Number(this.captureCache.captureId) === id) {
      this.captureCache = null;
      this.captureAt = 0;
    }
    const prefix = `${id}|`;
    for (const k of this.ocrCache.keys()) {
      if (k.startsWith(prefix)) this.ocrCache.delete(k);
    }
    if (typeof this.host?.releaseCapture === 'function') {
      return Boolean(await this.host.releaseCapture(id));
    }
    return false;
  }

  async ocr(capture, region = '', scale = 0, pad = undefined, lang = '', preprocessOpts = null) {
    if (!capture || !capture.captureId) throw new NodeError('没有可用画面');
    const reg = region ? String(region) : '';
    const sc = this.getCoordScale(capture);
    const physReg = sc.active ? toPhysicalRegion(reg, sc) : reg;
    let effScale = Number(scale) || 0;
    if (sc.active) {
      const minRatio = Math.min(sc.sx, sc.sy);
      if (minRatio < 0.85) {
        if (physReg) {
          effScale = Math.min(4, Math.max(effScale, Math.ceil((effScale > 0 ? effScale : 2) / minRatio)));
        } else if (effScale <= 0 && minRatio < 0.75) {
          effScale = 2;
        }
      }
    }
    const baseOpts = (preprocessOpts && typeof preprocessOpts === 'object') ? preprocessOpts : {};
    const effProfile = String(baseOpts.profile || this.activeOcrProfile || '').trim().toLowerCase();
    const effPrompt = String(baseOpts.prompt || '').trim();
    const effStrict = Boolean(baseOpts.strictProfile);
    const mergedOpts = (effProfile || effPrompt || effStrict || (preprocessOpts && typeof preprocessOpts === 'object'))
      ? { ...baseOpts, ...(effProfile ? { profile: effProfile } : {}), ...(effPrompt ? { prompt: effPrompt } : {}), ...(effStrict ? { strictProfile: true } : {}) }
      : null;
    const ppKey = mergedOpts
      ? `${mergedOpts.preprocess || ''}:${mergedOpts.invert ? 1 : 0}:${Number(mergedOpts.contrast) || 0}:${effProfile}:${effStrict ? 1 : 0}:${effPrompt.slice(0, 48)}:${mergedOpts.singleLine ? 1 : 0}`
      : '';
    const scaleTag = sc.active ? `${sc.refW}x${sc.refH}` : '';
    const key = `${capture.captureId}|${physReg}|${effScale}|${pad ?? 'auto'}|${lang || ''}|${ppKey}|${scaleTag}`;
    if (this.ocrCache.has(key)) return this.ocrCache.get(key);
    const ocr = await this.host.ocrCapture(capture.captureId, physReg, effScale, pad, lang, mergedOpts);
    if (!ocr || !ocr.ok) throw new NodeError(ocr?.error || 'OCR 识别失败');
    const rawLines = ocr.lines || [];
    const lines = sc.active ? toLogicalOcrLines(rawLines, sc) : rawLines;
    this.ocrCache.set(key, lines);
    if (this.ocrCache.size > 24) {
      const oldest = this.ocrCache.keys().next().value;
      this.ocrCache.delete(oldest);
    }
    return lines;
  }

  async captureFull(fresh = false) {
    const ttl = Math.max(0, Number(this.settings.data_cache_ms ?? 120));
    const now = Date.now();
    if (!fresh && this.fullCache && now - this.fullAt <= ttl) {
      const cached = cachedCapture(this.fullCache, now - this.fullAt);
      if (cached) return cached;
    }
    if (this.effectiveInputMode() === 'cdp' && typeof this.host.cdpCapture === 'function') {
      const cap = await this.host.cdpCapture(this.cdpConfig());
      if (!cap) throw new NodeError('CDP 后台截取页面失败');
      this.fullCache = cap;
      this.fullAt = now;
      return cap;
    }
    if (this.dryRun && !this.window && !this.windowTitle()) return null;
    const info = await this.requireWindow();
    let capMode = this.flow.settings?.capture_mode || this.settings.capture_mode || 'auto';
    if (this.effectiveInputMode() === 'background_msg' && capMode === 'auto') {
      capMode = 'background';
    } else if (this.effectiveInputMode() === 'foreground' && this.runtime.inputMode === 'foreground' && capMode === 'background') {
      capMode = 'auto';
    }
    const cap = await this.host.captureFull(info.hwnd, capMode);
    if (!cap) throw new NodeError('截取窗口失败（窗口可能已最小化）');
    this.fullCache = cap;
    this.fullAt = now;
    return cap;
  }

  async imageBlock(capture, region = '', maxWidth = 1400) {
    const physReg = region ? this.mapRegionToPhysical(region, capture) : '';
    const res = await this.host.encodeCapture(capture.captureId, physReg, maxWidth, 'jpeg', 72);
    return { type: 'image', mime: 'image/jpeg', data: res.data };
  }

  async saveCapture(capture, region, name) {
    // 走 JPEG + 限宽，避免截图 base64 超过 Node→主逻辑页的单行 1MB 上限。
    const physReg = region ? this.mapRegionToPhysical(region, capture) : '';
    const res = await this.host.encodeCapture(capture.captureId, physReg, 1280, 'jpeg', 80);
    return this.host.saveCapture(res.data, name);
  }

  emitArtifact(artifact = {}, nodeId = null) {
    if (typeof this.host.emitArtifact === 'function') {
      return this.host.emitArtifact({
        ...(artifact && typeof artifact === 'object' ? artifact : { title: String(artifact ?? '') }),
        node_id: nodeId || artifact?.node_id || null,
        flow_id: this.flow?.id || '',
      });
    }
    const item = {
      id: `art_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      ts: Date.now(),
      kind: String(artifact?.kind || 'record'),
      title: String(artifact?.title || '运行成果'),
      summary: String(artifact?.summary || ''),
      data: artifact?.data ?? null,
      tags: Array.isArray(artifact?.tags) ? artifact.tags.map(String) : [],
      node_id: nodeId || null,
      flow_id: this.flow?.id || '',
    };
    this.emit({ type: 'run_artifact', artifact: item });
    return item;
  }

  async asset(name) {
    return this.host.readAsset(String(name || ''));
  }

  async inputValue(node, pinId, force = false) {
    const edge = this.dataIn.get(`${node.id}\u0000${pinId}`);
    const meta = NODE_TYPES[node.type];
    let def = null;
    if (meta) {
      const p = meta.dataInputs.find((x) => x.id === pinId);
      if (p) def = p.default;
    }
    if (!edge) return (node.values || {})[pinId] ?? def;
    if (force) this.dataCache.clear();
    return this.executor.evalPin(this, edge.source, edge.sourceHandle, force);
  }

  getVar(name, def = null) {
    return Object.prototype.hasOwnProperty.call(this.vars, name) ? this.vars[name] : def;
  }

  setVar(name, value) {
    this.vars[name] = value;
    this.emit({ type: 'variable', name, value });
  }

  evalScope(extra = null) {
    const base = {
      ...this.vars,
      vars: this.vars,
      opt: this.opts || {},
      param: this.params || {},
      exec_mode: this.executionMode,
      is_child_session: this.isChildSession,
    };
    return extra ? { ...base, ...extra } : base;
  }

  evalValue(raw) {
    if (isExpr(raw)) {
      try {
        return evaluate(exprSource(raw), this.evalScope());
      } catch (e) {
        if (isStopError(e)) throw e;
        throw new NodeError(`表达式错误：${e.message}`);
      }
    }
    return unescapeExpr(raw);
  }

  render(template) { return renderTemplate(template, this.vars, this.opts, this.params); }

  async runSubflow(flowId, optionOverrides = null, opts = null) {
    if (this.executor.depth >= 12) return { status: 'failed', error: '子流程递归深度超过 12 层', steps: 0 };
    const sub = await this.host.loadFlow(flowId);
    if (!sub) return { status: 'failed', error: `子流程不存在: ${flowId}`, steps: 0 };
    const evaluatedOverrides = {};
    if (optionOverrides && typeof optionOverrides === 'object' && !Array.isArray(optionOverrides)) {
      for (const [k, raw] of Object.entries(optionOverrides)) {
        if (isExpr(raw)) {
          evaluatedOverrides[k] = this.evalValue(raw);
        } else if (typeof raw === 'string' && raw.includes('{')) {
          evaluatedOverrides[k] = this.render(raw);
        } else {
          evaluatedOverrides[k] = unescapeExpr(raw);
        }
      }
    }
    const { optionOverrides: childOptOv, paramOverrides: childParamOv } = splitOverrides(sub, evaluatedOverrides);
    const childOpts = effectiveOptions(sub, childOptOv);
    const childParams = effectiveParams(sub, childParamOv);
    const parentCancel = this.activeStepCancel || this.cancelToken || null;

    const rawSubMode = String(opts?.executionMode || opts?.execution_mode || 'inherit').trim().toLowerCase();
    const targetMode = (rawSubMode === 'local' || rawSubMode === 'child_session') ? rawSubMode : this.executionMode;
    const crossSession = targetMode !== this.executionMode;
    if (targetMode === 'child_session' && sub.supports_child_session === false) {
      return { status: 'failed', error: `子流程「${sub.name || flowId}」未开启子会话支持，无法在子会话中运行`, steps: 0 };
    }

    const prevMode = this.executionMode;
    if (crossSession && typeof this.host.ensureSessionMode === 'function') {
      await this.host.ensureSessionMode(targetMode);
    }
    let res;
    try {
      res = await this.executor.runFlow(
        sub,
        this.executor.depth + 1,
        crossSession ? null : this.window,
        parentCancel,
        childOpts,
        childParams,
        crossSession ? null : this.coordRef,
        targetMode,
      );
    } finally {
      if (crossSession) await this.restoreSession(prevMode);
    }
    this.captureCache = null;
    this.fullCache = null;
    this.ocrCache.clear();
    if (!crossSession && res && res.window) {
      const ownTitle = resolveWindowTitleExpr((this.flow.target || {}).window_title, this.vars, this.opts, this.params);
      const subTitle = String(res.window.title || '').trim();
      if (!ownTitle || subTitle.toLowerCase().includes(ownTitle.toLowerCase())) {
        this.setTargetWindow(res.window);
        if (
          res.coordRef
          && Number(res.coordRef.refW) > 0
          && Number(res.coordRef.refH) > 0
          && (!res.coordRef.hwnd || !res.window.hwnd || Number(res.coordRef.hwnd) === Number(res.window.hwnd))
        ) {
          this.coordRef = { ...res.coordRef };
        }
      }
    }
    return { status: res.status, error: res.error, steps: res.steps, result: res.result ?? null };
  }

  hasAi(providerId = '') {
    return typeof this.host.hasAi === 'function' ? !!this.host.hasAi(providerId) : false;
  }

  async llm(messages, opts = {}) {
    if (typeof this.host.llm !== 'function') {
      return { error: '当前运行环境未接入 AI 服务' };
    }
    const token = currentStep() || this.activeStepCancel;
    this.checkStop(token);
    try {
      return await this.host.llm(messages, { ...opts, signal: token?.signal || this.runtime.stopController?.signal });
    } finally {
      this.checkStop(token);
    }
  }

  async aiOneshot(payload) {
    return this.host.aiOneshot ? this.host.aiOneshot(payload) : { ok: false, message: '未接入 AI' };
  }

  async aiDecision(payload) {
    return this.host.aiDecision ? this.host.aiDecision(payload) : { ok: false, message: '未接入 AI' };
  }
}

class Executor {
  constructor(runtime, host) {
    this.runtime = runtime;
    this.host = host;
    this.frames = [];
    this.depth = 0;
  }

  execEdge(ctx, nodeId, port) {
    if (!port) return null;
    return ctx.execOut.get(`${nodeId}\u0000${port}`) || null;
  }

  nodeTimeout() {
    return Math.max(0.05, Number(this.runtime.settings.node_timeout || 300));
  }

  async runTop(flow) {
    const split = splitOverrides(flow, this.runtime.options);
    const topOpts = effectiveOptions(flow, split.optionOverrides);
    const topParams = effectiveParams(flow, { ...split.paramOverrides, ...this.runtime.params });
    return this.runFlow(flow, 0, null, null, topOpts, topParams);
  }

  async runFlow(flow, depth = 0, inheritedWindow = null, parentCancel = null, opts = null, params = null, inheritedCoordRef = null, sessionMode = '') {
    const prevDepth = this.depth;
    this.depth = depth;
    const frame = { flow, loops: new Map(), frames: [] };
    this.frames.push(frame);
    const nodes = {};
    for (const n of flow.nodes || []) nodes[n.id] = n;
    const start = (flow.nodes || []).find((n) => n.type === 'control.start') || null;
    const top = depth === 0;
    const resolvedOpts = (opts && typeof opts === 'object') ? opts : effectiveOptions(flow, top ? this.runtime.options : {});
    const resolvedParams = (params && typeof params === 'object') ? params : effectiveParams(flow, top ? this.runtime.params : {});
    const title = resolveWindowTitleExpr((flow.target || {}).window_title, this.runtime.variables, resolvedOpts, resolvedParams);
    // An explicitly targeted subflow must bind to its own window rather than
    // inheriting a stale or different parent handle (game -> Play Games).
    let windowInfo = title ? null : inheritedWindow;
    if (title) windowInfo = await this.host.findWindow(title);
    const inheritWindow = !!(inheritedWindow && !title);
    const ctx = new ExecContext(this, flow, windowInfo, inheritWindow, frame, parentCancel, resolvedOpts, resolvedParams, inheritedCoordRef, sessionMode);
    this.initVariables(ctx);
    const startSteps = this.runtime.steps;
    let status = 'success';
    let error = null;

    if (top) {
      this.runtime._executorManaged = true;
      this.runtime.emit({
        type: 'run_started', flow_name: flow.name || '',
        target: title || '当前前台窗口', dry_run: this.runtime.dryRun,
        input_mode: ctx.effectiveInputMode(),
      });
    }

    // Script-mode task flow execution (MeoScript)
    if (flow.mode === 'script') {
      const t0 = Date.now();
      this.runtime.steps += 1;
      const stepCancel = createStep(ctx.cancelToken, this.runtime);
      ctx.activeStepCancel = stepCancel;
      this.runtime.emit({
        type: 'node_enter', node_id: '__script__', node_type: 'flow.script',
        title: `${flow.name || '脚本任务流'} (MeoScript)`, depth, exec_flow_id: flow.id,
      });
      let scriptResult = null;
      try {
        const rawScriptTimeout = flow.settings?.script_timeout;
        const timeoutSec = rawScriptTimeout === 0
          ? 0
          : Math.max(this.nodeTimeout(), Number(rawScriptTimeout || 3600));
        const scriptOut = await this.withTimeout(
          runInStep(stepCancel, () => runScriptBody(ctx, flow.script || '', { inputs: {}, props: { ...ctx.params, ...ctx.opts }, nodeId: '__script__', timeoutMs: timeoutSec * 1000 })),
          timeoutSec,
          stepCancel,
        );
        scriptResult = scriptOut?.outputs?.result ?? null;
      } catch (e) {
        if (isStopError(e)) {
          status = e.status;
          error = e.message || e.status;
        } else {
          status = e instanceof NodeError ? 'failed' : 'error';
          error = e.message || String(e);
        }
      } finally {
        ctx.activeStepCancel = ctx.cancelToken;
        this.runtime.emit({
          type: 'node_exit', node_id: '__script__', node_type: 'flow.script',
          title: `${flow.name || '脚本任务流'} (MeoScript)`, port: status === 'success' ? 'then' : 'failed',
          outputs: {}, duration_ms: Date.now() - t0, error: error || undefined, depth, exec_flow_id: flow.id,
        });
        const idx = this.frames.lastIndexOf(frame);
        if (idx >= 0) this.frames.splice(idx, 1);
        this.depth = prevDepth;
      }
      const steps = this.runtime.steps - startSteps;
      const outcome = { status, error, steps, result: scriptResult, window: ctx.window, coordRef: ctx.coordRef };
      if (top) {
        this.runtime.status = status;
        await this.runtime.runCleanupHooks(status);
        if (error) this.runtime.emit({ type: 'log', level: 'error', message: error });
        this.runtime.emit({
          type: 'run_finished', status, error, steps,
          duration_ms: Date.now() - this.runtime.startedAt,
        });
        return outcome;
      }
      this.runtime.emit({ type: 'subflow_finished', flow_id: flow.id, status, steps, error });
      return { ...outcome, window: ctx.window, coordRef: ctx.coordRef };
    }

    if (!start) {
      if (top) {
        this.runtime.status = 'error';
        this.runtime.emit({ type: 'run_finished', status: 'error', error: '任务流缺少开始节点', steps: 0, duration_ms: 0 });
      }
      this.frames.pop();
      this.depth = prevDepth;
      return { status: 'error', error: '任务流缺少开始节点', steps: 0 };
    }

    let currentId = start.id;
    const maxSteps = Number(this.runtime.settings.max_steps || 200000);
    const stepDelay = Math.max(0, Number(this.runtime.settings.step_delay_ms || 0)) / 1000;
    const watchers = top && Array.isArray(flow.watchers)
      ? flow.watchers.filter((w) => w && w.enabled !== false)
      : [];
    const watcherState = new Map();

    try {
      while (currentId) {
        this.runtime.steps += 1;
        if (this.runtime.steps > maxSteps) {
          throw new StopRun('error', `执行步数超过上限 ${maxSteps}，任务可能存在死循环`);
        }
        ctx.checkStop();
        await this.runtime.gate();

        // Depth-0 interrupt watchers (checked between steps)
        if (watchers.length && typeof this.host.scan === 'function') {
          const now = Date.now();
          const due = [];
          for (let wi = 0; wi < watchers.length; wi += 1) {
            const w = watchers[wi];
            const wid = String(w.id || `w_${wi}`);
            const st = watcherState.get(wid) || { lastCheckedAt: 0, lastFiredAt: 0 };
            const intervalMs = Math.max(200, Number(w.interval_ms) || 1000);
            const cooldownMs = Math.max(0, Number(w.cooldown_ms) || 0);
            if (now - st.lastCheckedAt < intervalMs) continue;
            if (cooldownMs > 0 && st.lastFiredAt > 0 && now - st.lastFiredAt < cooldownMs) continue;
            st.lastCheckedAt = now;
            watcherState.set(wid, st);
            due.push({ id: wid, watcher: w, when: w.when || {} });
          }
          if (due.length) {
            try {
              const { nativeChecks, specList } = await buildScanChecks(ctx, due);
              const scanRes = await scanFrame(ctx, nativeChecks, { ephemeral: true });
              const scope = ctx.evalScope({ scan: scanRes.results || {} });
              for (const spec of specList) {
                if (evalWhen(spec, scanRes.results || {}, scope)) {
                  const w = spec.item.watcher;
                  const st = watcherState.get(spec.id) || { lastCheckedAt: now, lastFiredAt: 0 };
                  st.lastFiredAt = Date.now();
                  watcherState.set(spec.id, st);
                  ctx.log(`中断监视器触发：${w.name || spec.id}`, 'warn', null, { watcher_id: spec.id });
                  if (w.handler_flow_id) {
                    await ctx.runSubflow(w.handler_flow_id);
                  }
                  if (w.then === 'stop') {
                    throw new StopRun('stopped', `中断监视器「${w.name || spec.id}」要求停止任务`);
                  }
                  break;
                }
              }
            } catch (we) {
              if (isStopError(we)) throw we;
              ctx.log(`中断监视器检测异常：${we.message}`, 'warn');
            }
          }
        }

        const node = nodes[currentId];
        if (!node) throw new StopRun('error', `执行到不存在的节点: ${currentId}`);
        const meta = NODE_TYPES[node.type];
        if (!meta) throw new StopRun('error', `未知节点类型: ${node.type}`);
        ctx.beginStep();

        if (meta.type === 'control.loop') {
          const st = frame.loops.get(node.id);
          if (st && st.phase === 'body') {
            // A loop reached through an explicit edge still has its own frame on
            // the stack. A loop reached by the implicit end-of-body return has
            // already had that frame popped by the fallthrough handler. In that
            // case, do not pop parent loops while searching for a missing frame.
            const loopIndex = frame.frames.lastIndexOf(node.id);
            if (loopIndex >= 0) {
              const abandoned = frame.frames.splice(loopIndex);
              for (const loopId of abandoned) {
                if (loopId !== node.id) frame.loops.delete(loopId);
              }
            }
          }
        }

        this.runtime.emit({
          type: 'node_enter', node_id: node.id, node_type: node.type,
          title: node.title || meta.title, depth, exec_flow_id: ctx.flow.id,
        });
        const t0 = Date.now();
        const stepCancel = createStep(ctx.cancelToken, this.runtime);
        ctx.activeStepCancel = stepCancel;
        let timeoutSec = this.nodeTimeout();
        if (meta.type === 'control.subflow') {
          timeoutSec = Math.max(0.05, Number(this.runtime.settings.subflow_timeout ?? Math.max(this.nodeTimeout(), 600)));
        } else if (meta.type === 'control.reactor') {
          const maxDur = Number(node.values?.maxDuration || 0);
          timeoutSec = maxDur > 0 ? maxDur + 30 : 86400;
        } else if (meta.longRunning) {
          timeoutSec = Math.max(this.nodeTimeout(), Number(node.values?.timeout || 0) + 30, 300);
        }
        let result;
        try {
          result = await this.withTimeout(runInStep(stepCancel, () => this.executeNode(ctx, node)), timeoutSec, stepCancel);
          if (!(result instanceof Result)) result = new Result(meta.execOutputs[0]?.id || null);
        } catch (e) {
          if (isStopError(e)) throw e;
          if (e instanceof NodeError) {
            const msg = e.message;
            this.runtime.lastError = msg;
            ctx.log(msg, 'error', node.id);
            if (!meta.execOutputs.some((p) => p.id === 'failed')) throw new StopRun('failed', msg);
            result = new Result('failed', { error: msg });
          } else {
            const msg = `${e.name || 'Error'}: ${e.message}`;
            this.runtime.lastError = msg;
            ctx.log(msg, 'error', node.id);
            if (!meta.execOutputs.some((p) => p.id === 'failed')) throw new StopRun('error', msg);
            result = new Result('failed', { error: msg });
          }
        } finally {
          ctx.activeStepCancel = ctx.cancelToken;
        }

        ctx.nodeOutputs[node.id] = result.outputs;
        const duration = Date.now() - t0;
        this.runtime.emit({
          type: 'node_exit', node_id: node.id, node_type: node.type,
          title: node.title || meta.title, port: result.port,
          outputs: result.outputs, duration_ms: duration,
          error: result.outputs?.error, depth, exec_flow_id: ctx.flow.id,
        });

        if (result.jump) {
          const jump = result.jump;
          if ('stop' in jump) {
            status = text(jump.stop, 'success');
            break;
          }
          if ('loop_break' in jump) {
            const loopId = jump.loop_break;
            if (frame.frames.includes(loopId)) {
              while (frame.frames.length) {
                const fid = frame.frames.pop();
                frame.loops.delete(fid);
                if (fid === loopId) break;
              }
            }
            frame.loops.delete(loopId);
            const edge = this.execEdge(ctx, loopId, 'done');
            if (edge) {
              this.runtime.emit({
                type: 'edge', source: loopId, sourceHandle: 'done',
                target: edge.target, targetHandle: edge.targetHandle,
              });
              currentId = edge.target;
              continue;
            }
            if (frame.frames.length) {
              const lid = frame.frames.pop();
              const st = frame.loops.get(lid);
              if (st) st.phase = 'body';
              currentId = lid;
              continue;
            }
            break;
          }
        }

        const edge = this.execEdge(ctx, node.id, result.port);
        if (edge && !result.jump) {
          this.runtime.emit({
            type: 'edge', source: node.id, sourceHandle: result.port,
            target: edge.target, targetHandle: edge.targetHandle,
          });
          currentId = edge.target;
          if (meta.type === 'control.loop' && result.port === 'body') frame.frames.push(node.id);
          if (stepDelay > 0) await ctx.sleep(stepDelay);
          continue;
        }

        if (frame.frames.length) {
          // Return to the innermost loop whose body just ended, keeping parent
          // loop frames intact. Each loop consumes its own frame on re-entry.
          let loopIndex = frame.frames.length - 1;
          let loopId = frame.frames[loopIndex];
          while (loopIndex >= 0 && !frame.loops.has(loopId)) {
            loopIndex -= 1;
            loopId = frame.frames[loopIndex];
          }
          if (loopIndex < 0) {
            frame.frames.length = 0;
            break;
          }
          frame.frames.splice(loopIndex, 1);
          const st = frame.loops.get(loopId);
          if (st) { st.phase = 'body'; st.broken = false; }
          currentId = loopId;
          if (stepDelay > 0) await ctx.sleep(stepDelay);
          continue;
        }
        break;
      }
    } catch (e) {
      if (isStopError(e)) {
        status = e.status;
        error = e.message || e.status;
      } else {
        status = 'error';
        error = `${e.name || 'Error'}: ${e.message}`;
      }
    } finally {
      try {
        await ctx.inputs.cleanup();
      } catch (e) {
        if (isStopError(e)) throw e;
        ctx.log('释放输入失败：' + e.message, 'error');
        if (status !== 'stopped') { status = 'error'; error = e.message; }
      } finally {
        const idx = this.frames.lastIndexOf(frame);
        if (idx >= 0) this.frames.splice(idx, 1);
        this.depth = prevDepth;
      }
    }

    if (status === 'failed' && !error) error = '任务执行到了失败结束节点';
    const steps = this.runtime.steps - startSteps;
    const outcome = { status, error, steps };
    if (top) {
      this.runtime.status = status;
      await this.runtime.runCleanupHooks(status);
      if (error) this.runtime.emit({ type: 'log', level: 'error', message: error });
      this.runtime.emit({
        type: 'run_finished', status, error, steps,
        duration_ms: Date.now() - this.runtime.startedAt,
      });
      return outcome;
    }
    this.runtime.emit({ type: 'subflow_finished', flow_id: flow.id, status, steps, error });
    return { ...outcome, window: ctx.window, coordRef: ctx.coordRef };
  }

  withTimeout(promise, seconds, cancelToken = null) {
    if (!Number.isFinite(seconds) || seconds <= 0) return promise;
    return new Promise((resolve, reject) => {
      let expired = false;
      let cancelGrace;
      const timeout = () => reject(new NodeError(`节点执行超时（>${seconds} 秒）`));
      const cancelDeadline = scheduleDeadline(seconds * 1000, () => {
        expired = true;
        cancelStep(cancelToken);
        // Allow the original operation to unwind and release inputs first.
        cancelGrace = scheduleDeadline(300, timeout);
      });
      function finish(handler, value) {
        cancelDeadline();
        cancelGrace?.();
        if (expired && !(handler === reject && isStopError(value))) timeout();
        else handler(value);
      }
      Promise.resolve(promise).then(v => finish(resolve, v), e => finish(reject, e));
    });
  }

  async executeNode(ctx, node) {
    const meta = NODE_TYPES[node.type];
    const handler = HANDLERS[node.type] || (meta && meta.isCustom
      ? async (c, n, pr, inp) => {
        const allowed = (meta.execOutputs || []).map((p) => p.id);
        const out = await runScriptBody(c, meta.code || '', {
          inputs: inp, props: pr, nodeId: n.id, allowedPorts: allowed.length ? allowed : null,
        });
        return new Result(meta.execInput ? out.port : null, out.outputs);
      }
      : null);
    if (!meta || !handler) throw new NodeError(`节点类型不可用: ${node.type}`);
    const values = node.values || {};
    const props = {};
    for (const pr of meta.props) {
      const raw = values[pr.id] !== undefined ? values[pr.id] : pr.default;
      props[pr.id] = (pr.type === 'subflow_options' || pr.type === 'code') ? raw : ctx.evalValue(raw);
    }
    const inputs = {};
    for (const pin of meta.dataInputs) {
      const edge = ctx.dataIn.get(`${node.id}\u0000${pin.id}`);
      if (edge) inputs[pin.id] = await this.evalPin(ctx, edge.source, edge.sourceHandle);
      else {
        const raw = values[pin.id] !== undefined ? values[pin.id] : pin.default;
        inputs[pin.id] = ctx.evalValue(raw);
      }
    }
    let result = await handler(ctx, node, props, inputs);
    if (result === undefined || result === null) {
      result = new Result(meta.execOutputs[0]?.id || null);
    }
    return result;
  }

  readDataPort(meta, outputs, port) {
    const value = outputs?.[port];
    if (meta.strictOutputs && value == null) {
      const error = new NodeError('「' + meta.title + '」没有有效输出 ' + port + '，请先检查唯一匹配条件');
      error.strictOutput = true;
      throw error;
    }
    return value;
  }

  async evalPin(ctx, nodeId, port, fresh = false) {
    const node = ctx.nodeMap.get(nodeId) || null;
    if (!node) return null;
    const meta = NODE_TYPES[node.type];
    if (!meta) return null;
    if (meta.execInput) return (ctx.nodeOutputs[nodeId] || {})[port];
    if (!fresh && ctx.dataCache.has(nodeId)) return this.readDataPort(meta, ctx.dataCache.get(nodeId), port);
    if (ctx.dataStack.includes(nodeId)) {
      ctx.log(`检测到数据节点循环引用：${node.title || meta.title}`, 'warn', nodeId);
      return null;
    }
    ctx.dataStack.push(nodeId);
    try {
      const result = await this.withTimeout(this.executeNode(ctx, node), this.nodeTimeout(), ctx.activeStepCancel);
      const outputs = result.outputs || {};
      ctx.nodeOutputs[nodeId] = outputs;
      ctx.dataCache.set(nodeId, outputs);
      return this.readDataPort(meta, outputs, port);
    } catch (e) {
      if (isStopError(e)) throw e;
      // A missing required coordinate must never reach an actuator as a null
      // value (which can otherwise mean "use the current pointer position").
      if (e.strictOutput) throw e;
      if (meta.strictOutputs) {
        const error = new NodeError('「' + meta.title + '」读取失败 · ' + e.message);
        error.strictOutput = true;
        throw error;
      }
      ctx.log(`数据节点「${node.title || meta.title}」失败：${e.message}`, 'warn', nodeId);
      return null;
    } finally {
      ctx.dataStack.pop();
    }
  }

  initVariables(ctx) {
    for (const v of ctx.flow.variables || []) {
      const name = text(v.name).trim();
      if (!name || Object.prototype.hasOwnProperty.call(this.runtime.variables, name)) continue;
      let initial = v.initial;
      if (v.type === 'number') initial = num(initial, 0);
      else if (v.type === 'boolean') initial = boolean(initial);
      else if (v.type === 'string') initial = text(initial);
      this.runtime.variables[name] = initial;
    }
  }
}

module.exports = {
  RunRuntime, ExecContext, Executor, NodeError, StopRun, Result, ok,
  integer, boolean, text, num,
};
