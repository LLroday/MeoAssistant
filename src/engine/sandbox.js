'use strict';

const { validateUserCode } = require('../shared/script-syntax');
const { resolveClickRoute } = require('../shared/input-contract');
// A script runs in a disposable worker. Leave optional engines unloaded until
// their first call. Keep constructors and native classes as direct imports.
function lazyFunctions(load) {
  return new Proxy(Object.create(null), {
    get(_target, name) {
      let fn;
      return (...args) => (fn ||= load()[name])(...args);
    },
  });
}

const { runProgramCommand } = lazyFunctions(() => require('./program'));
const { NodeError, StopRun, isStopError } = require('./primitives');
const { num, integer, boolean, text } = require('../shared/util');
const { buildScanChecks, evalWhen, scanFrame } = lazyFunctions(() => require('./scan-utils'));
const { validatePipelineSpec, validateMatchTemplatesSpec } = require('../shared/vision-pipeline-contract');
const { createModuleLoader } = lazyFunctions(() => require('./script-modules'));
const {
  normalizeOcrProfile,
  extractNumber,
  matchFuzzyNumber,
  defaultPadForRegion,
  extractRatio,
  extractRatiosByDenoms,
  stripWhitespace,
  fuzzySubstringSimilarity,
  parseRegionRect,
  sliceLinesByRegions,
} = lazyFunctions(() => require('./ocr'));
const {
  toPhysicalPoint,
  toLogicalPoint,
  toPhysicalRegion,
  toPhysicalPointsSpec,
  scaleAreaThreshold,
  adaptScalesParam,
  toLogicalBoxResult,
} = require('./coord-space');
const { createMapTracker } = lazyFunctions(() => require('./map-tracker'));
const { findEmptyRegion } = lazyFunctions(() => require('./vision-utils'));
const { findIconVerified, findRingVerifiedBlob } = lazyFunctions(() => require('./vision-verify'));
const { readKeyHint } = lazyFunctions(() => require('./vision-key-hint'));
const { countSlots } = lazyFunctions(() => require('./slot-bar'));
const { panAndFind } = lazyFunctions(() => require('./ui-canvas'));
const { runStateMachine, clickUntilChanged, reachState } = lazyFunctions(() => require('./ui-state-machine'));
const { createGridBoard } = lazyFunctions(() => require('./ui-grid-board'));
const { scanPaginatedList } = lazyFunctions(() => require('./ui-paginated-list'));
const { selectNearestMapPin } = lazyFunctions(() => require('./ui-map-pin'));
const { inspectSelectableCards } = lazyFunctions(() => require('./ui-card-shelf'));
const { sweepGridShop } = lazyFunctions(() => require('./ui-grid-sweeper'));
const { selectDropdown } = lazyFunctions(() => require('./ui-dropdown'));
const { navigateTo } = lazyFunctions(() => require('./ui-navigator'));
const { evaluateGraphFrame } = lazyFunctions(() => require('./ui-graph-runtime'));
const { createTickFrame } = lazyFunctions(() => require('./ui-state-machine'));
const { beamSearch, anneal, optimizePolyomino, rankCandidates } = lazyFunctions(() => require('./solver'));
const { createCheckpoint } = lazyFunctions(() => require('./checkpoint'));
const { runPipeline, runUntilQuota } = lazyFunctions(() => require('./pipeline'));
const { runTargetFarm } = lazyFunctions(() => require('./target-farm'));
const { createActuator } = lazyFunctions(() => require('./locomotion'));
const { projectTarget, createSpatialDeduplicator } = lazyFunctions(() => require('./nav/spatial-targets'));
const { createCoverageLedger } = lazyFunctions(() => require('./nav/coverage-ledger'));
const { createRecoveryPlanner } = lazyFunctions(() => require('./nav/recovery-planner'));
const { createNoGoField, optimizeRouteWithAvoidZones } = lazyFunctions(() => require('./nav/route-planner'));
const {
  buildTerrainGrid,
  planFlatCoverageRoute,
  evaluateRouteTerrain,
  planTerrainPath,
  pickCheapestAnchor,
} = lazyFunctions(() => require('./nav/coverage-planner'));
const { createElevationSampler } = lazyFunctions(() => require('./nav/terrain-grid'));
const { teleportToCoord } = lazyFunctions(() => require('./nav/map-teleport'));
const { focusMapCoord } = lazyFunctions(() => require('./nav/map-focus'));
const { createTargetTracker } = lazyFunctions(() => require('./nav/visual-tracker'));
const { createOutlierFilter, extractMinimapHeading, scanOpenCorridor, followBeacon } = lazyFunctions(() => require('./nav/beacon-navigator'));
const { analyzeGuideGrid, analyzeOdometryShift, resetGuideOdometry, traceGuidePath } = lazyFunctions(() => require('./nav/guide-path-tracer'));
const { createPathSteerer } = lazyFunctions(() => require('./nav/path-steering'));
const { createHeadingEstimator } = lazyFunctions(() => require('./nav/heading-estimator'));
const { planMinimapPath, buildOccupancyRules, occupancyFromResults, planFromOccupancy, renderOccupancyAscii } = lazyFunctions(() => require('./nav/minimap-planner'));
const { ensureYawCalibration, loadYawProfile, saveYawProfile, probeYawProfile } = lazyFunctions(() => require('./nav/yaw-calibrator'));
const { createRealtimeController } = lazyFunctions(() => require('./realtime-controller'));
const { createSlotTracker } = lazyFunctions(() => require('./realtime-slot-tracker'));
const { runOnDemand } = lazyFunctions(() => require('./realtime-standby'));
const { runSentinelGroup } = lazyFunctions(() => require('./sentinel'));
const { Box, createBox, computeAssetScaleForFrame } = require('./box');
const { createDeviceBackend, probeAvailableBackends } = lazyFunctions(() => require('./device-backends'));
const {
  dist2d, bearingDeg, angleDiffDeg, smoothRoutePoints, findLookaheadTarget, followRoute, calibrateTurnSensitivity,
} = lazyFunctions(() => require('./route-follower'));

const DEFAULT_SCRIPT_TEMPLATE = [
  '// MeoScript 代码块：可使用 async/await 与 meo.* SDK',
  '// 输入引脚：inputs.a / inputs.b / inputs.c；运行策略：meo.opt；流程参数：meo.param；状态变量：meo.vars',
  'meo.log(`当前输入 a=${inputs.a ?? ""}`);',
  'return { result: inputs.a ?? null };',
].join('\n');

const DEFAULT_FLOW_SCRIPT_TEMPLATE = [
  '// MeoScript 脚本任务流：可自由使用 async/await 调用 meo.* 全套能力',
  '// 支持 meo.opt（运行策略）、meo.param（流程参数/校准常量）、meo.vars（状态变量）、meo.runSubflow（调用子流程）',
  'meo.log("脚本任务流开始执行");',
  'await meo.sleep(0.2);',
  'meo.setVar("done", true);',
  'meo.log("脚本任务流执行完成", "success");',
].join('\n');

const { createInputOwner } = require('./input-owner');

function createMeoSdk(ctx, nodeId = null) {
  const { press, release, cleanup } = ctx.scriptInputs || createInputOwner(ctx);

  const requireHost = key => {
    if (typeof ctx.host[key] !== 'function') throw new NodeError('当前宿主未提供 ' + key);
  };
  const feedbackError = e => {
    if (isStopError(e)) throw e;
    ctx.log?.(e.message, 'warn', nodeId);
    return { ok: false, error: e.message };
  };
  const guard = async () => {
    ctx.checkStop();
    await ctx.gate();
    ctx.checkStop();
    if (typeof ctx.touchActivity === 'function') ctx.touchActivity('sdk');
  };

  const recordMetric = (category, startMs, phaseName = '') => {
    if (typeof ctx.recordScriptMetric === 'function') {
      ctx.recordScriptMetric(category, Math.max(0, Date.now() - startMs), phaseName);
    }
  };

  const resolveFrameCapture = async (o, apiName, defaultFresh = true) => {
    const hasCapId = o && o.captureId !== undefined && o.captureId !== null && o.captureId !== '' && o.captureId !== 0;
    if (hasCapId) {
      const cid = integer(o.captureId, 0);
      if (cid <= 0) throw new NodeError(`${apiName} 的 captureId 必须为正整数`);
      const cached = (ctx.captureCache && integer(ctx.captureCache.captureId, 0) === cid)
        ? ctx.captureCache
        : null;
      const win = ctx.window || null;
      const capMeta = cached || {
        captureId: cid,
        width: Number(win?.client_width ?? win?.width ?? 0),
        height: Number(win?.client_height ?? win?.height ?? 0),
      };
      const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(capMeta) : null;
      return { captureId: cid, cap: capMeta, sc };
    }
    const fresh = o && o.fresh !== undefined ? Boolean(o.fresh) : defaultFresh;
    const capOpts = (o && o.mode) ? { mode: text(o.mode, '') } : null;
    const cap = capOpts ? await ctx.capture(fresh, capOpts) : await ctx.capture(fresh);
    if (!cap) return null;
    const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
    return { captureId: cap.captureId, cap, sc };
  };

  const varsProxy = new Proxy(ctx.vars || {}, {
    get(target, prop) {
      return target[prop];
    },
    set(target, prop, value) {
      if (typeof prop === 'string') {
        ctx.setVar(prop, value);
        return true;
      }
      target[prop] = value;
      return true;
    },
  });

  const optBase = Object.freeze({ ...(ctx.opts || {}) });
  const paramBase = Object.freeze({ ...(ctx.params || {}) });
  const optProxy = new Proxy(optBase, {
    get(target, prop) {
      if (typeof prop === 'string' && !Object.prototype.hasOwnProperty.call(target, prop) && Object.prototype.hasOwnProperty.call(paramBase, prop)) {
        return paramBase[prop];
      }
      return target[prop];
    },
    set() { return false; },
  });
  const paramProxy = new Proxy(paramBase, {
    get(target, prop) {
      if (typeof prop === 'string' && !Object.prototype.hasOwnProperty.call(target, prop) && Object.prototype.hasOwnProperty.call(optBase, prop)) {
        return optBase[prop];
      }
      return target[prop];
    },
    set() { return false; },
  });

  let moduleLoader = null;
  const ensureModuleLoader = () => {
    if (!moduleLoader) {
      moduleLoader = createModuleLoader({
        readModuleText: (relPath) => {
          requireHost('readDataFile');
          return ctx.host.readDataFile(relPath);
        },
        getSdk: () => sdk,
        getVmContext: () => ctx.vmContext || null,
        getConsole: () => ctx.scriptConsole || null,
        getDeadline: () => ctx.scriptDeadline || 0,
        checkStop: () => ctx.checkStop?.(),
      });
    }
    return moduleLoader;
  };

  const sdk = {
    require: (specifier) => ensureModuleLoader().require(specifier),
    vars: varsProxy,
    opt: optProxy,
    param: paramProxy,
    runId: String(ctx.runtime?.runId || ''),
    dryRun: Boolean(ctx.dryRun),
    get executionMode() { return ctx.executionMode || 'local'; },
    get isChildSession() { return Boolean(ctx.isChildSession); },

    getOpt: (key, def = null) => {
      const k = String(key || '');
      if (Object.prototype.hasOwnProperty.call(optBase, k)) return optBase[k];
      if (Object.prototype.hasOwnProperty.call(paramBase, k)) return paramBase[k];
      return def;
    },
    getParam: (key, def = null) => {
      const k = String(key || '');
      if (Object.prototype.hasOwnProperty.call(paramBase, k)) return paramBase[k];
      if (Object.prototype.hasOwnProperty.call(optBase, k)) return optBase[k];
      return def;
    },
    getVar: (name, def = null) => ctx.getVar(String(name || ''), def),
    setVar: (name, val) => { ctx.setVar(String(name || ''), val); return val; },
    addVar: (name, delta = 1) => {
      const k = String(name || '');
      const next = num(ctx.getVar(k, 0), 0) + num(delta, 1);
      ctx.setVar(k, next);
      return next;
    },
    log: (msg, level = 'info') => {
      ctx.log(typeof msg === 'object' ? JSON.stringify(msg) : String(msg ?? ''), text(level, 'info'), nodeId);
    },
    beep: async () => {
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('beep');
      return ctx.host.beep().catch(feedbackError);
    },
    setClipboard: async (str = '') => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('setClipboard');
      return ctx.host.setClipboard(String(str ?? ''));
    },
    getClipboard: async () => {
      await guard();
      if (ctx.dryRun) return '';
      requireHost('getClipboard');
      return ctx.host.getClipboard();
    },
    hud: async (message = '', opts = {}) => {
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('hudUpdate');
      let hudText = '';
      let o = (typeof opts === 'object' && opts) ? opts : {};
      if (message && typeof message === 'object') {
        o = { ...message, ...o };
        const header = [o.badge ? `[${o.badge}]` : '', o.title || ''].filter(Boolean).join(' ');
        const lines = Array.isArray(o.lines) ? o.lines.map((l) => String(l ?? '')) : (o.text ? [String(o.text)] : []);
        hudText = [header, ...lines].filter(Boolean).join('\n');
      } else {
        hudText = String(message ?? '');
      }
      const normAnchor = text(o.anchor, 'top-center').replace(/_/g, '-');
      return ctx.host.hudUpdate(hudText, {
        color: text(o.accent || o.color, '#22c55e'),
        ttlMs: integer(o.ttlMs, 6000),
        anchor: normAnchor,
      }).catch(feedbackError);
    },
    hudHide: async () => {
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('hudHide');
      return ctx.host.hudHide().catch(feedbackError);
    },
    notify: async (titleOrMsg = '', bodyOrOpts = {}, levelArg = '') => {
      let title = '';
      let msg = '';
      let o = {};
      if (typeof bodyOrOpts === 'string') {
        title = String(titleOrMsg ?? '');
        msg = bodyOrOpts;
        o = { level: levelArg || 'success' };
      } else {
        o = (typeof bodyOrOpts === 'object' && bodyOrOpts) ? bodyOrOpts : {};
        msg = typeof titleOrMsg === 'object' ? JSON.stringify(titleOrMsg) : String(titleOrMsg ?? '');
        title = text(o.title, '');
      }
      const fullMsg = title ? `${title}：${msg}` : msg;
      const lvl = text(o.level, 'success');
      ctx.log(fullMsg, lvl, nodeId);
      if (!ctx.dryRun && typeof ctx.host.notify === 'function') {
        ctx.host.notify({
          title: title || '通知',
          message: msg,
          level: lvl,
          attachScreen: Boolean(o.attachScreen),
          imageBase64: o.imageBase64 || '',
        });
      }
      if (o.beep && !ctx.dryRun && typeof ctx.host.beep === 'function') {
        await ctx.host.beep().catch(feedbackError);
      }
      if (o.hud && !ctx.dryRun && typeof ctx.host.hudUpdate === 'function') {
        await ctx.host.hudUpdate(fullMsg, {
          color: text(o.color, '#f59e0b'),
          ttlMs: integer(o.ttlMs, 8000),
          anchor: text(o.anchor, 'top-center').replace(/_/g, '-'),
        }).catch(feedbackError);
      }
      return { ok: true };
    },
    pauseSelf: async (reason = '脚本主动暂停，按 F9 或点击继续恢复') => {
      await cleanup();
      const msg = text(reason, '脚本主动暂停，按 F9 或点击继续恢复');
      ctx.log(`⏸ ${msg}`, 'warn', nodeId);
      if (ctx.dryRun) return { ok: true, dryRun: true };
      if (typeof ctx.host.hudUpdate === 'function') {
        await ctx.host.hudUpdate(`⏸ ${msg}`, { color: '#f59e0b', ttlMs: 0, anchor: 'top-center' }).catch(feedbackError);
      }
      if (typeof ctx.host.pauseSelf === 'function') {
        ctx.host.pauseSelf(msg);
      } else if (ctx.runtime?.setRunning) {
        ctx.runtime.setRunning(false);
      }
      await ctx.gate();
      ctx.checkStop();
      ctx.log('▶ 已由用户恢复继续执行', 'info', nodeId);
      return { ok: true, resumed: true };
    },
    checkStop: () => ctx.checkStop(),
    phase: async (name, fn) => {
      await guard();
      const label = text(name, '').trim() || 'unnamed_phase';
      if (typeof fn !== 'function') throw new NodeError(`meo.phase("${label}", fn) 需要异步回调函数`);
      const t0 = Date.now();
      try {
        return await fn();
      } finally {
        recordMetric('phase', t0, label);
      }
    },
    sleep: async (sec = 0.1) => {
      await guard();
      const t0 = Date.now();
      const s = Math.max(0, Math.min(3600, num(sec, 0)));
      await ctx.sleep(ctx.dryRun ? Math.min(s, 0.05) : s);
      recordMetric('sleep', t0);
    },

    // Input (automatically routes through foreground / background_msg / cdp)
    click: async (x, y, opts = {}) => {
      await guard();
      const t0 = Date.now();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const route = resolveClickRoute(o);
      if (route.error) throw new NodeError('meo.click ' + route.error);
      if (ctx.dryRun) {
        recordMetric('input', t0);
        return { ok: true, dryRun: true };
      }
      const isFast = Boolean(o.fast);
      const res = await ctx.dispatchClick(num(x, 0), num(y, 0), {
        button: text(o.button, 'left'),
        double: Boolean(o.double),
        hold: o.hold !== undefined ? num(o.hold, 0.03) : (isFast ? 0.015 : 0.03),
        mode: route.mode,
        activate: o.activate,
        jitterPx: o.jitterPx !== undefined ? num(o.jitterPx, -1) : -1,
        occlusionPolicy: text(o.occlusionPolicy, ''),
        restoreBackground: Boolean(o.restoreBackground),
        fast: isFast,
        settleMs: o.settleMs !== undefined ? num(o.settleMs, -1) : -1,
        doubleGapMs: o.doubleGapMs !== undefined ? num(o.doubleGapMs, 0) : 0,
      });
      recordMetric('input', t0);
      const afterSec = num(o.after, 0);
      if (afterSec > 0) {
        const ts = Date.now();
        await ctx.sleep(Math.min(60, afterSec));
        recordMetric('sleep', ts);
      }
      return res;
    },
    move: async (x, y, duration = 0) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      return ctx.dispatchMove(num(x, 0), num(y, 0), num(duration, 0));
    },
    moveRelative: async (dx, dy, opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dx: Math.round(num(dx, 0)), dy: Math.round(num(dy, 0)), steps: 1, dryRun: true };
      const o = (typeof opts === 'object' && opts) ? opts : { duration: num(opts, 0) };
      return ctx.dispatchMoveRelative(num(dx, 0), num(dy, 0), {
        duration: num(o.duration, 0),
        steps: integer(o.steps, 0),
      });
    },
    releaseAllKeys: async () => {
      await cleanup();
      return { ok: true };
    },
    runLoop: async (hz, tickFn, opts = {}) => {
      if (typeof tickFn !== 'function') throw new NodeError('meo.runLoop 需要回调函数');
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const clampedHz = Math.max(1, Math.min(120, num(hz, 10)));
      const periodMs = 1000 / clampedHz;
      const maxDurationSec = Math.max(0, num(o.maxDurationSec, 0));
      const maxTicks = Math.max(0, integer(o.maxTicks, 0));
      const releaseOnExit = o.releaseKeysOnExit !== false;
      const startMs = Date.now();
      let lastTickMs = startMs;
      let tick = 0;
      let stopped = false;
      let stopValue = undefined;
      let reason = 'completed';

      try {
        for (;;) {
          await guard();
          const now = Date.now();
          const elapsedSec = (now - startMs) / 1000;
          if (maxDurationSec > 0 && elapsedSec >= maxDurationSec) {
            reason = 'timeout';
            break;
          }
          if (maxTicks > 0 && tick >= maxTicks) {
            reason = 'max_ticks';
            break;
          }
          tick += 1;
          const dtSec = Math.max(0, (now - lastTickMs) / 1000);
          lastTickMs = now;
          const state = {
            tick,
            elapsedSec,
            dtSec,
            stop: (val) => { stopped = true; stopValue = val; reason = 'stopped_by_callback'; },
          };
          const ret = await tickFn(state);
          if (stopped || ret === false) {
            if (!stopped && ret === false) reason = 'stopped_by_callback';
            break;
          }
          const spentMs = Date.now() - now;
          const waitMs = periodMs - spentMs;
          if (waitMs > 1) {
            await ctx.sleep(ctx.dryRun ? Math.min(waitMs / 1000, 0.02) : waitMs / 1000);
          }
        }
      } finally {
        if (releaseOnExit) await cleanup();
      }
      return {
        ok: true,
        ticks: tick,
        elapsedSec: Math.round(((Date.now() - startMs) / 1000) * 1000) / 1000,
        reason,
        value: stopValue,
      };
    },
    drag: async (x1, y1, x2, y2, duration = 0.35, button = 'left', opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      const o = (typeof opts === 'object' && opts) ? opts : {};
      return ctx.dispatchDrag(
        num(x1, 0), num(y1, 0), num(x2, 0), num(y2, 0),
        num(duration, 0.35), text(button, 'left'),
        text(o.mode, 'inherit'), o.jitterPx !== undefined ? num(o.jitterPx, -1) : -1,
        {
          holdEndMs: o.holdEndMs !== undefined ? num(o.holdEndMs, 0) : 0,
          linear: Boolean(o.linear),
        },
      );
    },
    mouseButton: async (button = 'left', mode = 'tap', opts = {}) => {
      const b = text(button, 'left').trim().toLowerCase() || 'left';
      const m = text(mode, 'tap').trim().toLowerCase() || 'tap';
      const o = (opts && typeof opts === 'object') ? opts : {};
      if (m === 'up') {
        await release('mouse', b, { inputMode: o.inputMode });
        return { ok: true, button: b, mode: 'up' };
      }
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, button: b, mode: m };
      const args = {
        hold: o.holdMs !== undefined ? num(o.holdMs, 35) / 1000 : num(o.hold, 0.035),
        x: o.x, y: o.y, inputMode: o.inputMode,
      };
      if (m === 'down') return press('mouse', b, args);
      if (m !== 'tap' && m !== 'press') throw new NodeError('未知鼠标动作：' + m);
      return ctx.dispatchMouseButton(b, 'tap', args);
    },
    holdMouse: async (button = 'left', holdMs = 300) => {
      await guard();
      const b = text(button, 'left').trim().toLowerCase() || 'left';
      const ms = Math.max(20, num(holdMs, 300));
      if (ctx.dryRun) return { ok: true, dryRun: true };
      await press('mouse', b, {}, ms);
      return { ok: true, button: b, holdMs: ms };
    },
    key: async (key, modeOrOpts = 'press', holdMs = 40, opts = {}) => {
      const k = text(key, '').trim();
      if (!k) return { ok: false };
      let m = 'press';
      let holdSec = num(holdMs, 40) / 1000;
      let times = 1;
      let afterSec = 0;
      let inputMode = 'inherit';
      if (modeOrOpts && typeof modeOrOpts === 'object') {
        const rawM = text(modeOrOpts.mode, 'press').trim().toLowerCase();
        m = rawM === 'tap' ? 'press' : (rawM || 'press');
        if (modeOrOpts.holdMs !== undefined) holdSec = num(modeOrOpts.holdMs, 40) / 1000;
        else if (modeOrOpts.hold !== undefined) holdSec = num(modeOrOpts.hold, 0.04);
        times = Math.max(1, integer(modeOrOpts.times, 1));
        afterSec = Math.max(0, num(modeOrOpts.after, 0));
        inputMode = text(modeOrOpts.inputMode, 'inherit');
      } else {
        const rawM = text(modeOrOpts, 'press').trim().toLowerCase();
        m = rawM === 'tap' ? 'press' : (rawM || 'press');
        if (opts && typeof opts === 'object') {
          inputMode = text(opts.inputMode || opts.mode, 'inherit');
          times = Math.max(1, integer(opts.times, 1));
          afterSec = Math.max(0, num(opts.after, 0));
        }
      }
      if (m === 'up') {
        await release('key', k, { inputMode });
        if (afterSec > 0 && !ctx.dryRun) await ctx.sleep(Math.min(60, afterSec));
        return { ok: true };
      }
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      const res = m === 'down' ? await press('key', k, { inputMode }) : await ctx.dispatchKey(k, m, holdSec, times, inputMode);
      if (afterSec > 0) await ctx.sleep(Math.min(60, afterSec));
      return res;
    },
    holdKey: async (key, holdMs = 200) => {
      await guard();
      const k = text(key, '').trim();
      if (!k) return { ok: false };
      const ms = Math.max(20, num(holdMs, 200));
      if (ctx.dryRun) return { ok: true, dryRun: true };
      await press('key', k, {}, ms);
      return { ok: true };
    },
    combo: async (combo, holdMs = 40) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      return ctx.dispatchCombo(text(combo, ''), num(holdMs, 40) / 1000);
    },
    typeText: async (str, interval = 0.01) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      return ctx.dispatchText(text(str, ''), num(interval, 0.01));
    },
    scroll: async (amount = 3, horizontal = false, x = null, y = null, opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      const inputMode = (opts && typeof opts === 'object') ? text(opts.mode, 'inherit') : 'inherit';
      return ctx.dispatchScroll(num(amount, 3), Boolean(horizontal), x, y, inputMode);
    },
    setInputMode: (mode = '') => (typeof ctx.setInputMode === 'function' ? ctx.setInputMode(mode) : mode),
    getInputMode: () => (typeof ctx.effectiveInputMode === 'function' ? ctx.effectiveInputMode() : 'foreground'),
    setBgFallback: (enabled = false) => (typeof ctx.setBgFallback === 'function' ? ctx.setBgFallback(enabled) : Boolean(enabled)),
    getBgFallback: () => (typeof ctx.isBgFallbackEnabled === 'function' ? ctx.isBgFallbackEnabled() : false),

    // Vision
    capture: async (fresh = true, opts = null) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : null;
      return o ? ctx.capture(Boolean(fresh), o) : ctx.capture(Boolean(fresh));
    },
    withFrame: async (optsOrFn, fnArg) => {
      await guard();
      const fn = typeof optsOrFn === 'function' ? optsOrFn : fnArg;
      if (typeof fn !== 'function') {
        throw new NodeError('meo.withFrame([opts], fn) 需要异步回调函数');
      }
      const o = (typeof optsOrFn === 'object' && optsOrFn) ? optsOrFn : {};
      const hasExternalCap = o.captureId !== undefined && o.captureId !== null && o.captureId !== '' && o.captureId !== 0;
      const resolved = await resolveFrameCapture(o, 'meo.withFrame', true);
      if (!resolved || !(resolved.captureId > 0)) {
        throw new NodeError('meo.withFrame 抓帧失败：未取得有效画面帧');
      }
      const cid = resolved.captureId;
      const capObj = resolved.cap || { captureId: cid, width: 0, height: 0 };
      let released = false;
      const assertAlive = () => {
        if (released) throw new NodeError('该单帧句柄已释放，请勿在 meo.withFrame 回调外复用');
      };
      const withCid = (extra) => {
        assertAlive();
        return { ...(extra && typeof extra === 'object' ? extra : {}), captureId: cid, fresh: false };
      };
      const frame = {
        captureId: cid,
        width: Number(capObj.width ?? capObj.client_width ?? 0),
        height: Number(capObj.height ?? capObj.client_height ?? 0),
        capture: capObj,
        get released() { return released; },
        scan: async (checks = [], scanOpts = {}) => sdk.scan(checks, withCid(scanOpts)),
        findImage: async (assetName, findOpts = {}) => sdk.findImage(assetName, withCid(findOpts)),
        ocr: async (region = '', ocrOpts = {}) => sdk.ocr(region, withCid(ocrOpts)),
        ocrBatch: async (regions = {}, batchOpts = {}) => sdk.ocrBatch(regions, withCid(batchOpts)),
        findText: async (query, findOpts = {}) => sdk.findText(query, withCid(findOpts)),
        readNumber: async (region = '', patternOrOpts = '[\\d,]+') => {
          assertAlive();
          const isObj = patternOrOpts && typeof patternOrOpts === 'object' && !(patternOrOpts instanceof RegExp);
          const merged = isObj
            ? { ...patternOrOpts, captureId: cid, fresh: false }
            : { pattern: patternOrOpts, captureId: cid, fresh: false };
          return sdk.readNumber(region, merged);
        },
        readRatio: async (region = '', ratioOpts = {}) => sdk.readRatio(region, withCid(ratioOpts)),
        detectOnnx: async (modelPath, detOpts = {}) => sdk.detectOnnx(modelPath, withCid(detOpts)),
        runPipeline: async (spec = {}, pipeOpts = {}) => sdk.vision.runPipeline(spec, withCid(pipeOpts)),
        matchTemplates: async (templates = [], tplOpts = {}) => sdk.vision.matchTemplates(templates, withCid(tplOpts)),
        colorRatio: async (color, region = '', crOpts = {}) => sdk.colorRatio(color, region, withCid(crOpts)),
        checkPixels: async (points, modeOrOpts = 'all', pxOpts = {}) => {
          assertAlive();
          if (modeOrOpts && typeof modeOrOpts === 'object') {
            return sdk.checkPixels(points, { ...modeOrOpts, captureId: cid, fresh: false });
          }
          return sdk.checkPixels(points, modeOrOpts, { ...(pxOpts && typeof pxOpts === 'object' ? pxOpts : {}), captureId: cid, fresh: false });
        },
        findColor: async (color, region = '', tolOrOpts = 20, fcOpts = {}) => {
          assertAlive();
          if (tolOrOpts && typeof tolOrOpts === 'object') {
            return sdk.findColor(color, region, { ...tolOrOpts, captureId: cid, fresh: false });
          }
          return sdk.findColor(color, region, tolOrOpts, { ...(fcOpts && typeof fcOpts === 'object' ? fcOpts : {}), captureId: cid, fresh: false });
        },
        readPixel: async (x, y, rpOpts = {}) => sdk.readPixel(x, y, withCid(rpOpts)),
        cropBase64: async (region = '', cropOpts = {}) => sdk.cropBase64(region, withCid(cropOpts)),
        hsvBlobAnalyze: async (hsvOpts = {}) => sdk.hsvBlobAnalyze(withCid(hsvOpts)),
        featureMatch: async (assetName, fmOpts = {}) => sdk.featureMatch(assetName, withCid(fmOpts)),
      };
      try {
        return await fn(frame);
      } finally {
        released = true;
        if (!hasExternalCap && o.release !== false && typeof ctx.releaseCapture === 'function') {
          try { await ctx.releaseCapture(cid); } catch { /* ignore cleanup error */ }
        }
      }
    },
    scan: async (checks = [], opts = {}) => {
      await guard();
      const t0 = Date.now();
      opts = (opts && typeof opts === 'object') ? opts : {};
      const { nativeChecks, specList } = await buildScanChecks(ctx, checks, { captureId: opts.captureId });
      const { results: rawResults, ...meta } = await scanFrame(ctx, nativeChecks, {
        ...opts, ephemeral: opts.ephemeral !== false,
      });
      const scope = ctx.evalScope({ scan: rawResults });
      const results = {};
      for (const spec of specList) {
        results[spec.id] = { ...(rawResults[spec.id] || {}), matched: evalWhen(spec, rawResults, scope) };
      }
      recordMetric('scan', t0);
      return { results, ...meta };
    },
    checkPixels: async (points, modeOrOpts = 'all', opts = {}) => {
      await guard();
      const isObj = modeOrOpts && typeof modeOrOpts === 'object';
      const o = isObj ? modeOrOpts : ((opts && typeof opts === 'object') ? opts : {});
      const mode = isObj ? text(o.mode, 'all') : text(modeOrOpts, 'all');
      const frame = await resolveFrameCapture(o, 'meo.checkPixels', true);
      if (!frame) return { matched: false, matchedCount: 0, totalCount: 0 };
      const raw = await ctx.host.checkPixels(frame.captureId, toPhysicalPointsSpec(points, frame.sc), mode);
      return toLogicalBoxResult(raw, frame.sc);
    },
    colorRatio: async (color, region = '', opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const frame = await resolveFrameCapture(o, 'meo.colorRatio', true);
      if (!frame) return { found: false, ratio: 0, count: 0 };
      const raw = await ctx.host.colorRatio(
        frame.captureId, text(color, '#ffffff'),
        integer(o.tolerance, 25), toPhysicalRegion(text(region, ''), frame.sc),
        num(o.minRatio, 0.05), scaleAreaThreshold(integer(o.minCount, 10), frame.sc, 1),
      );
      return toLogicalBoxResult(raw, frame.sc);
    },
    findColor: async (color, region = '', toleranceOrOpts = 20, opts = {}) => {
      await guard();
      const isObj = toleranceOrOpts && typeof toleranceOrOpts === 'object';
      const o = isObj ? toleranceOrOpts : ((opts && typeof opts === 'object') ? opts : {});
      const tol = isObj ? integer(o.tolerance, 20) : integer(toleranceOrOpts, 20);
      const frame = await resolveFrameCapture(o, 'meo.findColor', true);
      if (!frame) return { found: false, count: 0, x: 0, y: 0 };
      const raw = await ctx.host.findColor(frame.captureId, text(color, '#ffffff'), tol, toPhysicalRegion(text(region, ''), frame.sc));
      return toLogicalBoxResult(raw, frame.sc);
    },
    readPixel: async (x, y, opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const frame = await resolveFrameCapture(o, 'meo.readPixel', true);
      if (!frame) return { r: 0, g: 0, b: 0, hex: '#000000' };
      const pt = toPhysicalPoint(integer(x, 0), integer(y, 0), frame.sc);
      return ctx.host.readPixel(frame.captureId, pt.x, pt.y);
    },
    saveCapture: async (name = '', opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, name: '', path: '', url: '' };
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const cap = o.fullWindow ? await ctx.captureFull() : await ctx.capture(o.fresh !== false);
      if (!cap) return { ok: false, name: '', path: '', url: '' };
      const saved = await ctx.saveCapture(cap, text(o.region, ''), text(name, ''));
      return { ok: true, name: saved?.name || '', path: saved?.name || '', url: saved?.url || '' };
    },
    cropBase64: async (region = '', opts = {}) => {
      await guard();
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const frame = await resolveFrameCapture(o, 'meo.cropBase64', true);
      if (!frame || typeof ctx.host.cropBase64 !== 'function') {
        return { base64: '', format: 'png', mime: 'image/png', width: 0, height: 0, dataUrl: '' };
      }
      return ctx.host.cropBase64(frame.captureId, toPhysicalRegion(text(region, ''), frame.sc), {
        format: text(o.format, 'png'),
        quality: integer(o.quality, 90),
        maxWidth: integer(o.maxWidth, 0),
      });
    },
    registerImage: async (key, opts = {}) => {
      await guard();
      if (typeof ctx.host.registerImage !== 'function') {
        throw new NodeError('当前宿主不支持 registerImage');
      }
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const payload = { key: text(key, '').trim() };
      if (o.asset) {
        const asset = await ctx.asset(String(o.asset));
        if (!asset || !asset.base64) throw new NodeError(`找不到素材图片: ${o.asset}`);
        payload.image = asset.base64;
      } else if (o.base64 || o.image) {
        payload.image = String(o.base64 || o.image).replace(/^data:[^;]+;base64,/, '');
      } else if (o.dataPath) {
        payload.dataPath = text(o.dataPath, '');
      } else if (o.path) {
        payload.path = text(o.path, '');
      }
      return ctx.host.registerImage(payload);
    },
    hsvBlobAnalyze: async (opts = {}) => {
      await guard();
      if (typeof ctx.host.hsvBlobAnalyze !== 'function') {
        return { found: false, matchedPixels: 0, ratio: 0, count: 0, blobs: [] };
      }
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const rawSpace = text(o.hsvSpace, 'deg');
      const hsvSpace = rawSpace === 'std' ? 'deg' : rawSpace;
      const params = {
        region: text(o.region, ''),
        hsvSpace,
        hMin: num(o.hMin, 0),
        hMax: num(o.hMax, hsvSpace === 'opencv' ? 180 : 360),
        sMin: num(o.sMin, 0),
        sMax: num(o.sMax, hsvSpace === 'opencv' ? 255 : 100),
        vMin: num(o.vMin, 0),
        vMax: num(o.vMax, hsvSpace === 'opencv' ? 255 : 100),
        minArea: integer(o.minArea, 10),
        maxArea: integer(o.maxArea, 0),
        maxBlobs: integer(o.maxBlobs, 10),
        computeHeading: o.computeHeading !== false,
        sortBy: text(o.sortBy, ''),
      };
      if (o.nearX !== undefined && o.nearX !== null) params.nearX = num(o.nearX, 0);
      if (o.nearY !== undefined && o.nearY !== null) params.nearY = num(o.nearY, 0);
      let sc = null;
      if (o.sourceKey) {
        params.sourceKey = text(o.sourceKey, '');
      } else {
        const frame = await resolveFrameCapture(o, 'meo.hsvBlobAnalyze', true);
        if (!frame) return { found: false, matchedPixels: 0, ratio: 0, count: 0, blobs: [] };
        params.captureId = frame.captureId;
        sc = frame.sc;
        if (sc?.active) {
          params.region = toPhysicalRegion(params.region, sc);
          params.minArea = scaleAreaThreshold(params.minArea, sc, 1);
          params.maxArea = scaleAreaThreshold(params.maxArea, sc, 0);
          if (params.nearX !== undefined && params.nearY !== undefined) {
            const np = toPhysicalPoint(params.nearX, params.nearY, sc);
            params.nearX = np.x;
            params.nearY = np.y;
          }
        }
      }
      const raw = await ctx.host.hsvBlobAnalyze(params);
      const res = toLogicalBoxResult(raw, sc);
      if (res && typeof res === 'object' && res.angleDeg !== undefined && res.headingDeg === undefined) {
        res.headingDeg = res.angleDeg;
      }
      return res;
    },
    findImage: async (assetName, opts = {}) => {
      await guard();
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const params = {
        threshold: num(o.threshold, 0.8),
        region: text(o.region, ''),
        scales: text(o.scales, '1.0'),
        grayscale: Boolean(o.grayscale),
        feature: text(o.feature, ''),
        minPeakDistance: integer(o.minPeakDistance, 0),
        maxResults: integer(o.maxResults, 1),
      };
      if (o.backend) params.backend = text(o.backend, '');
      if (o.autoMask !== undefined) params.autoMask = o.autoMask;
      let sc = null;
      if (o.sourceKey) {
        params.sourceKey = text(o.sourceKey, '');
      } else {
        const frame = await resolveFrameCapture(o, 'meo.findImage', true);
        if (!frame) return { found: false, score: 0, x: 0, y: 0 };
        params.captureId = frame.captureId;
        sc = frame.sc;
        if (sc?.active) {
          params.region = toPhysicalRegion(params.region, sc);
          params.scales = adaptScalesParam(params.scales, sc);
        }
      }
      const asset = await ctx.asset(String(assetName || ''));
      if (!asset || !asset.base64) throw new NodeError(`找不到素材图片: ${assetName}`);
      params.image = asset.base64;
      params.templateKey = `${asset.name}:${asset.mtime || 0}`;
      if (o.maskAsset) {
        const ma = await ctx.asset(String(o.maskAsset));
        if (!ma || !ma.base64) throw new NodeError(`找不到掩膜素材: ${o.maskAsset}`);
        params.mask = ma.base64;
        params.maskKey = `${ma.name}:${ma.mtime || 0}`;
      } else if (o.maskBase64) {
        params.mask = String(o.maskBase64).replace(/^data:[^;]+;base64,/, '');
        if (o.maskKey) params.maskKey = text(o.maskKey, '');
      }
      const raw = await ctx.host.matchTemplate(params);
      return toLogicalBoxResult(raw, sc);
    },
    matchInImage: async (sourceKey, opts = {}) => {
      await guard();
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const params = {
        sourceKey: text(sourceKey, ''),
        threshold: num(o.threshold, 0.65),
        region: text(o.region, ''),
        scales: text(o.scales, '1.0'),
        grayscale: o.grayscale !== false,
        feature: text(o.feature, ''),
        minPeakDistance: integer(o.minPeakDistance, 0),
        maxResults: integer(o.maxResults, 1),
      };
      if (o.backend) params.backend = text(o.backend, '');
      if (o.autoMask !== undefined) params.autoMask = o.autoMask;
      if (o.asset) {
        const asset = await ctx.asset(String(o.asset));
        if (!asset || !asset.base64) throw new NodeError(`找不到素材图片: ${o.asset}`);
        params.image = asset.base64;
        params.templateKey = `${asset.name}:${asset.mtime || 0}`;
      } else {
        const cap = await ctx.capture(o.fresh !== false);
        if (!cap) return { found: false, score: 0, x: 0, y: 0 };
        params.templateCaptureId = cap.captureId;
        params.templateRegion = text(o.templateRegion, '');
      }
      if (o.maskAsset) {
        const ma = await ctx.asset(String(o.maskAsset));
        if (!ma || !ma.base64) throw new NodeError(`找不到掩膜素材: ${o.maskAsset}`);
        params.mask = ma.base64;
        params.maskKey = `${ma.name}:${ma.mtime || 0}`;
      } else if (o.maskBase64) {
        params.mask = String(o.maskBase64).replace(/^data:[^;]+;base64,/, '');
        if (o.maskKey) params.maskKey = text(o.maskKey, '');
      }
      return ctx.host.matchTemplate(params);
    },
    featureMatch: async (assetName, opts = {}) => {
      await guard();
      if (typeof ctx.host.featureMatch !== 'function') {
        throw new NodeError('当前宿主不支持 featureMatch（需要 Tier 1 Pro 视觉内核）');
      }
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const params = {
        region: text(o.region, ''),
        algorithm: text(o.algorithm, 'orb'),
        maxFeatures: integer(o.maxFeatures, 1200),
        ratioTest: num(o.ratioTest, 0.75),
        minInliers: integer(o.minInliers, 10),
      };
      let sc = null;
      if (o.sourceKey) {
        params.sourceKey = text(o.sourceKey, '');
      } else {
        const frame = await resolveFrameCapture(o, 'meo.featureMatch', true);
        if (!frame) return { found: false, inliers: 0 };
        params.captureId = frame.captureId;
        sc = frame.sc;
        if (sc?.active) {
          params.region = toPhysicalRegion(params.region, sc);
        }
      }
      if (o.templateRegion) {
        const cap = await ctx.capture(o.fresh !== false);
        params.templateCaptureId = cap.captureId;
        params.templateRegion = text(o.templateRegion, '');
      } else {
        const asset = await ctx.asset(String(assetName || ''));
        if (!asset || !asset.base64) throw new NodeError(`找不到素材图片: ${assetName}`);
        params.image = asset.base64;
        params.templateKey = `${asset.name}:${asset.mtime || 0}`;
      }
      const raw = await ctx.host.featureMatch(params);
      const out = toLogicalBoxResult(raw, sc);
      if (sc?.active && out && Array.isArray(out.corners)) {
        out.corners = out.corners.map((pt) => {
          if (!Array.isArray(pt) || pt.length < 2) return pt;
          const lp = toLogicalPoint(pt[0], pt[1], sc);
          return [lp.x, lp.y];
        });
      }
      return out;
    },
    detectOnnx: async (modelPath, opts = {}) => {
      await guard();
      const mp = text(modelPath, '').trim();
      if (!mp) {
        throw new NodeError('meo.detectOnnx 需要提供 modelPath（相对 data/ 或 data/user-data/ 的 .onnx 路径）');
      }
      if (typeof ctx.host.detectOnnx !== 'function') {
        throw new NodeError('当前宿主不支持 detectOnnx（需要 Tier 1 Pro 视觉内核）');
      }
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const params = {
        modelPath: mp,
        region: text(o.region, ''),
        confidence: num(o.confidence, 0.35),
        iou: num(o.iou, 0.45),
        imgSize: integer(o.imgSize, 640),
        maxResults: integer(o.maxResults, 50),
        labels: Array.isArray(o.labels) ? o.labels : [],
      };
      let sc = null;
      if (o.sourceKey) {
        params.sourceKey = text(o.sourceKey, '');
      } else {
        const frame = await resolveFrameCapture(o, 'meo.detectOnnx', true);
        if (!frame) return { found: false, count: 0, boxes: [] };
        params.captureId = frame.captureId;
        sc = frame.sc;
      }
      if (sc?.active) {
        params.region = toPhysicalRegion(params.region, sc);
      }
      const raw = await ctx.host.detectOnnx(params);
      return toLogicalBoxResult(raw, sc);
    },
    ocr: async (region = '', opts = {}) => {
      await guard();
      const t0 = Date.now();
      const wrapOcr = (arr) => {
        const out = Array.isArray(arr) ? arr : [];
        Object.defineProperties(out, {
          ok: { value: true, enumerable: false, configurable: true },
          lines: { value: out, enumerable: false, configurable: true },
          text: { value: out.map((l) => String(l?.text || '')).join('\n'), enumerable: false, configurable: true },
        });
        return out;
      };
      const o = (opts && typeof opts === 'object') ? opts : {};
      const frame = await resolveFrameCapture(o, 'meo.ocr', true);
      const cap = frame?.cap || null;
      if (!cap) {
        recordMetric('ocr', t0);
        return wrapOcr([]);
      }
      const reg = text(region, '');
      const scale = num(o.scale, 0);
      const lang = text(o.lang, '');
      const pp = text(o.preprocess, '').trim().toLowerCase();
      const profile = text(o.profile || o.ocrProfile, '').trim().toLowerCase();
      const prompt = text(o.prompt || o.vlmPrompt, '').trim();
      const strictProfile = Boolean(o.strictProfile);
      const baseExtra = (profile || prompt || strictProfile || o.singleLine)
        ? { singleLine: Boolean(o.singleLine), ...(profile ? { profile } : {}), ...(prompt ? { prompt } : {}), ...(strictProfile ? { strictProfile: true } : {}) }
        : null;
      try {
        if (pp === 'auto' && profile !== 'vlm') {
          const lines = await ctx.ocr(cap, reg, scale, o.pad, lang, baseExtra);
          if (lines.length > 0) return wrapOcr(lines);
          const altScale = reg && scale <= 1 ? 2 : scale;
          return wrapOcr(await ctx.ocr(cap, reg, altScale, o.pad, lang, { ...(baseExtra || {}), preprocess: 'invert_contrast' }));
        }
        const ppOpts = (pp || o.invert || Number(o.contrast) > 0 || baseExtra)
          ? { ...(baseExtra || {}), ...(pp ? { preprocess: pp } : {}), ...(o.invert ? { invert: true } : {}), ...(Number(o.contrast) > 0 ? { contrast: num(o.contrast, 0) } : {}) }
          : null;
        return wrapOcr(await ctx.ocr(cap, reg, scale, o.pad, lang, ppOpts));
      } finally {
        recordMetric('ocr', t0);
      }
    },
    withOcrProfile: async (profile, fn) => {
      await guard();
      if (typeof fn !== 'function') throw new NodeError('meo.withOcrProfile(profile, fn) 需要异步回调函数');
      const normalized = normalizeOcrProfile(profile, { strict: true });
      const prev = ctx.activeOcrProfile || '';
      ctx.activeOcrProfile = normalized === 'auto' ? '' : normalized;
      try {
        return await fn();
      } finally {
        ctx.activeOcrProfile = prev;
      }
    },
    ocrBatch: async (regions = {}, opts = {}) => {
      await guard();
      const t0 = Date.now();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const frame = await resolveFrameCapture(o, 'meo.ocrBatch', true);
      const cap = frame?.cap || null;
      const entries = [];
      if (Array.isArray(regions)) {
        for (let i = 0; i < regions.length; i += 1) {
          const item = regions[i];
          if (typeof item === 'string') entries.push({ id: String(i), region: item });
          else if (item && typeof item === 'object') {
            entries.push({
              id: text(item.id, String(i)),
              region: text(item.region, ''),
              scale: item.scale !== undefined ? num(item.scale, 0) : num(o.scale, 0),
              pad: item.pad !== undefined ? item.pad : o.pad,
              lang: text(item.lang, text(o.lang, '')),
              preprocess: text(item.preprocess, text(o.preprocess, '')),
            });
          }
        }
      } else if (regions && typeof regions === 'object') {
        for (const [k, v] of Object.entries(regions)) {
          if (typeof v === 'string') {
            entries.push({ id: k, region: v, scale: num(o.scale, 0), pad: o.pad, lang: text(o.lang, ''), preprocess: text(o.preprocess, '') });
          } else if (v && typeof v === 'object') {
            entries.push({
              id: k,
              region: text(v.region, ''),
              scale: v.scale !== undefined ? num(v.scale, 0) : num(o.scale, 0),
              pad: v.pad !== undefined ? v.pad : o.pad,
              lang: text(v.lang, text(o.lang, '')),
              preprocess: text(v.preprocess, text(o.preprocess, '')),
            });
          }
        }
      }
      const wrapOcr = (arr) => {
        const out = Array.isArray(arr) ? arr : [];
        Object.defineProperties(out, {
          ok: { value: true, enumerable: false, configurable: true },
          lines: { value: out, enumerable: false, configurable: true },
          text: { value: out.map((l) => String(l?.text || '')).join('\n'), enumerable: false, configurable: true },
        });
        return out;
      };
      const out = {};
      if (!cap || entries.length === 0) {
        for (const e of entries) out[e.id] = wrapOcr([]);
        recordMetric('ocr', t0);
        return out;
      }
      const batchProfile = text(o.profile || o.ocrProfile, '').trim().toLowerCase();
      const batchExtra = (batchProfile || o.strictProfile)
        ? { ...(batchProfile ? { profile: batchProfile } : {}), ...(o.strictProfile ? { strictProfile: true } : {}) }
        : null;
      try {
        const canSinglePass = o.singlePass !== false
          && entries.length > 1
          && entries.every((e) => !e.preprocess && e.lang === entries[0].lang && Number(e.scale || 0) === Number(entries[0].scale || 0));
        if (canSinglePass) {
          const parsedRects = entries.map((e) => ({ e, rect: parseRegionRect(e.region) }));
          const hasFull = parsedRects.some((p) => !p.rect);
          let unionReg = '';
          if (!hasFull) {
            const x1 = Math.min(...parsedRects.map((p) => p.rect.x1));
            const y1 = Math.min(...parsedRects.map((p) => p.rect.y1));
            const x2 = Math.max(...parsedRects.map((p) => p.rect.x2));
            const y2 = Math.max(...parsedRects.map((p) => p.rect.y2));
            unionReg = `${x1},${y1},${x2 - x1},${y2 - y1}`;
          }
          const allLines = await ctx.ocr(cap, unionReg, entries[0].scale || 0, o.pad, entries[0].lang || '', batchExtra);
          const regionMap = {};
          for (const e of entries) regionMap[e.id] = e.region;
          const sliced = sliceLinesByRegions(allLines, regionMap);
          for (const e of entries) out[e.id] = wrapOcr(sliced[e.id]?.lines || []);
          return out;
        }
        // Per-region OCR reusing the single shared captureId
        for (const e of entries) {
          const pp = text(e.preprocess, '').trim().toLowerCase();
          const ppOpts = ((pp && pp !== 'auto') || batchExtra)
            ? { ...(batchExtra || {}), ...(pp && pp !== 'auto' ? { preprocess: pp } : {}) }
            : null;
          let lines = await ctx.ocr(cap, e.region, e.scale || 0, e.pad, e.lang || '', ppOpts);
          if (!lines.length && pp === 'auto') {
            const altScale = e.region && (e.scale || 0) <= 1 ? 2 : (e.scale || 0);
            lines = await ctx.ocr(cap, e.region, altScale, e.pad, e.lang || '', { ...(batchExtra || {}), preprocess: 'invert_contrast' });
          }
          out[e.id] = wrapOcr(lines);
        }
        return out;
      } finally {
        recordMetric('ocr', t0);
      }
    },
    findText: async (query, opts = {}) => {
      await guard();
      const t0 = Date.now();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const frame = await resolveFrameCapture(o, 'meo.findText', true);
      const cap = frame?.cap || null;
      if (!cap) {
        recordMetric('ocr', t0);
        return { found: false, line: null, text: '', x: 0, y: 0, fuzzyScore: 0, lines: [] };
      }
      const reg = text(o.region, '');
      const scale = num(o.scale, 0);
      const lang = text(o.lang, '');
      const isFast = Boolean(o.fast);
      const pp = text(o.preprocess, isFast ? 'none' : 'auto').trim().toLowerCase();
      const maxRetries = o.maxRetries !== undefined
        ? Math.max(0, integer(o.maxRetries, 0))
        : (isFast ? 0 : 2);
      const normalizeWs = o.normalizeWhitespace !== false;
      const fuzzyThreshold = Math.max(0, Math.min(1, num(o.fuzzy, 0)));
      // Cross-realm safe RegExp check (VM sandbox RegExp fails host `instanceof RegExp`!)
      const isRegex = query instanceof RegExp
        || Object.prototype.toString.call(query) === '[object RegExp]'
        || (query && typeof query === 'object' && typeof query.test === 'function');
      const queries = Array.isArray(query) ? query.map((q) => String(q || '')).filter(Boolean) : [query];
      const matchLines = (arr) => {
        // 1) Exact / regex / whitespace-normalized substring pass
        for (const l of (arr || [])) {
          const raw = String(l?.text || '');
          const norm = normalizeWs ? stripWhitespace(raw) : raw;
          for (const q of queries) {
            if (isRegex) {
              if (q.test(raw) || (normalizeWs && q.test(norm))) return { line: l, score: 1 };
            } else {
              const qs = String(q || '');
              if (!qs) continue;
              if (raw.toLowerCase().includes(qs.toLowerCase())) return { line: l, score: 1 };
              if (normalizeWs && norm.toLowerCase().includes(stripWhitespace(qs).toLowerCase())) return { line: l, score: 1 };
            }
          }
        }
        // 2) Optional sliding-window Levenshtein fuzzy pass
        if (!isRegex && fuzzyThreshold > 0) {
          let bestLine = null;
          let bestScore = 0;
          for (const l of (arr || [])) {
            const raw = String(l?.text || '');
            for (const q of queries) {
              const sc = fuzzySubstringSimilarity(raw, String(q || ''), { normalizeWhitespace: normalizeWs });
              if (sc >= fuzzyThreshold && sc > bestScore) {
                bestScore = sc;
                bestLine = l;
              }
            }
          }
          if (bestLine) return { line: bestLine, score: bestScore };
        }
        return null;
      };

      const ftProfile = text(o.profile || o.ocrProfile, '').trim().toLowerCase();
      const ftPrompt = text(o.prompt || o.vlmPrompt, '').trim();
      const ftExtra = (ftProfile || ftPrompt || o.strictProfile)
        ? { ...(ftProfile ? { profile: ftProfile } : {}), ...(ftPrompt ? { prompt: ftPrompt } : {}), ...(o.strictProfile ? { strictProfile: true } : {}) }
        : null;
      try {
        const initOpts = ((pp && pp !== 'auto' && pp !== 'none') || ftExtra)
          ? { ...(ftExtra || {}), ...(pp && pp !== 'auto' && pp !== 'none' ? { preprocess: pp } : {}) }
          : null;
        let lines = await ctx.ocr(cap, reg, scale, o.pad, lang, initOpts);
        let matched = matchLines(lines);
        if (!matched && pp === 'auto' && maxRetries > 0 && ftProfile !== 'vlm') {
          const altScale = reg && scale <= 1 ? 2 : scale;
          for (const fallbackPp of ['invert_contrast', 'contrast'].slice(0, maxRetries)) {
            const altLines = await ctx.ocr(cap, reg, altScale, o.pad, lang, { ...(ftExtra || {}), preprocess: fallbackPp });
            const altMatched = matchLines(altLines);
            if (altMatched) {
              lines = altLines;
              matched = altMatched;
              break;
            }
          }
        }
        const hit = matched ? matched.line : null;
        return {
          found: Boolean(hit),
          line: hit || null,
          text: hit ? String(hit.text || '') : '',
          x: hit ? Number(hit.x || 0) : 0,
          y: hit ? Number(hit.y || 0) : 0,
          fuzzyScore: matched ? Math.round(matched.score * 1000) / 1000 : 0,
          lines,
        };
      } finally {
        recordMetric('ocr', t0);
      }
    },
    readNumber: async (region = '', patternOrOpts = '[\\d,]+') => {
      await guard();
      const t0 = Date.now();
      const isOpts = patternOrOpts && typeof patternOrOpts === 'object' && !(patternOrOpts instanceof RegExp);
      const o = isOpts ? patternOrOpts : { pattern: patternOrOpts };
      const pattern = text(o.pattern, '[\\d,]+');
      const scale = num(o.scale, 0);
      const lang = text(o.lang, '');
      const pp = text(o.preprocess, isOpts ? 'auto' : '').trim().toLowerCase();
      const frame = await resolveFrameCapture(o, 'meo.readNumber', true);
      const cap = frame?.cap || null;
      if (!cap) {
        recordMetric('ocr', t0);
        return o.defaultValue !== undefined ? o.defaultValue : null;
      }
      const hasExpected = o.expected !== undefined && o.expected !== null && o.expected !== '' && Number.isFinite(Number(o.expected));
      const expectedNum = hasExpected ? Number(o.expected) : null;
      const hasMaxDelta = o.maxDelta !== undefined && o.maxDelta !== null && o.maxDelta !== '' && Number.isFinite(Number(o.maxDelta)) && Number(o.maxDelta) > 0;
      const maxDeltaNum = hasMaxDelta ? Number(o.maxDelta) : null;
      let effMin = (o.min !== undefined && o.min !== null && o.min !== '' && Number.isFinite(Number(o.min))) ? Number(o.min) : -Infinity;
      let effMax = (o.max !== undefined && o.max !== null && o.max !== '' && Number.isFinite(Number(o.max))) ? Number(o.max) : Infinity;
      if (hasExpected && hasMaxDelta) {
        effMin = Math.max(effMin, expectedNum - maxDeltaNum);
        effMax = Math.min(effMax, expectedNum + maxDeltaNum);
      }
      const regionsToTry = [text(region, '')];
      if (Array.isArray(o.fallbackRegions)) {
        for (const r of o.fallbackRegions) {
          const rs = text(r, '').trim();
          if (rs && !regionsToTry.includes(rs)) regionsToTry.push(rs);
        }
      }
      const rnProfile = text(o.profile || o.ocrProfile, '').trim().toLowerCase();
      const rnExtra = (rnProfile || o.strictProfile)
        ? { ...(rnProfile ? { profile: rnProfile } : {}), ...(o.strictProfile ? { strictProfile: true } : {}) }
        : null;
      const observedAll = [];
      const tryReadRegion = async (regStr, ppOpts, sc) => {
        const pad = (o.pad !== undefined && o.pad !== null && o.pad !== '')
          ? Number(o.pad)
          : (defaultPadForRegion(regStr) || undefined);
        const merged = (ppOpts || rnExtra) ? { ...(rnExtra || {}), ...(ppOpts || {}) } : null;
        const lines = await ctx.ocr(cap, regStr, sc, pad, lang, merged);
        const res = extractNumber(lines, {
          pattern,
          minValue: Number.isFinite(effMin) ? effMin : undefined,
          maxValue: Number.isFinite(effMax) ? effMax : undefined,
          ignoreLeadingZeroIcon: o.ignoreLeadingZeroIcon !== false,
          minX: o.minX,
          preferLast: Boolean(o.preferLast),
          preferLongest: Boolean(o.preferLongest),
        });
        if (Array.isArray(res?.allCandidates)) {
          for (const c of res.allCandidates) observedAll.push(c);
        }
        return res && res.found ? res.value : null;
      };
      try {
        let val = null;
        for (const regStr of regionsToTry) {
          if (pp === 'auto') {
            val = await tryReadRegion(regStr, null, scale);
            if (val === null) {
              const altScale = regStr && scale <= 1 ? 2 : scale;
              val = await tryReadRegion(regStr, { preprocess: 'invert_contrast' }, altScale);
            }
          } else {
            const ppOpts = pp && pp !== 'none' ? { preprocess: pp } : null;
            val = await tryReadRegion(regStr, ppOpts, scale);
          }
          if (val !== null) break;
        }
        if (val === null && o.fuzzyExpected && hasExpected && observedAll.length > 0) {
          const hit = observedAll.find((c) => matchFuzzyNumber(c, expectedNum));
          if (hit !== undefined) {
            val = expectedNum;
          }
        }
        if (val !== null) {
          if (o.integer) val = Math.round(val);
          if (Number.isFinite(effMin) && val < effMin) val = null;
          if (val !== null && Number.isFinite(effMax) && val > effMax) val = null;
        }
        return val !== null ? val : (o.defaultValue !== undefined ? o.defaultValue : null);
      } finally {
        recordMetric('ocr', t0);
      }
    },
    readRatio: async (region = '', opts = {}) => {
      await guard();
      const t0 = Date.now();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const scale = num(o.scale, 0);
      const lang = text(o.lang, '');
      const pp = text(o.preprocess, 'auto').trim().toLowerCase();
      const frame = await resolveFrameCapture(o, 'meo.readRatio', true);
      const cap = frame?.cap || null;
      const empty = { found: false, current: 0, total: 0, ratio: 0, raw: '', lines: [] };
      if (!cap) {
        recordMetric('ocr', t0);
        return empty;
      }
      const tryParse = async (ppOpts, sc) => {
        const lines = await ctx.ocr(cap, text(region, ''), sc, o.pad, lang, ppOpts);
        if (Array.isArray(o.denoms) && o.denoms.length > 0) {
          const map = extractRatiosByDenoms(lines, o.denoms);
          const firstKey = Object.keys(map)[0];
          const first = firstKey ? map[firstKey] : null;
          return {
            found: Boolean(first),
            current: first ? first.current : 0,
            total: first ? first.total : 0,
            ratio: first ? first.ratio : 0,
            raw: first ? first.raw : '',
            byDenom: map,
            lines,
          };
        }
        const r = extractRatio(lines, { expectedTotal: o.expectedTotal, minTotal: o.minTotal, maxTotal: o.maxTotal });
        return { ...r, lines };
      };
      try {
        let res = await tryParse((pp && pp !== 'auto') ? { preprocess: pp } : null, scale);
        if (!res.found && pp === 'auto') {
          const altScale = region && scale <= 1 ? 2 : scale;
          const alt = await tryParse({ preprocess: 'invert_contrast' }, altScale);
          if (alt.found) res = alt;
        }
        return res;
      } finally {
        recordMetric('ocr', t0);
      }
    },
    regionDiff: async (capId1, capId2, region = '') => {
      await guard();
      if (ctx.dryRun && !ctx.host.regionDiff) return { dryRun: true, meanDiff: 0 };
      requireHost('regionDiff');
      const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(ctx.captureCache || ctx.window) : null;
      return ctx.host.regionDiff(integer(capId1, 0), integer(capId2, 0), toPhysicalRegion(text(region, ''), sc));
    },
    getKeyStates: async (keys = []) => {
      await guard();
      if (ctx.dryRun) {
        const states = {};
        for (const k of (Array.isArray(keys) ? keys : [])) states[String(k)] = false;
        return { ok: true, states };
      }
      requireHost('getKeyStates');
      return ctx.host.getKeyStates(Array.isArray(keys) ? keys : []);
    },
    scheduleRun: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      require('../shared/auto-task-contract').conflictSettings(o);
      const now = Date.now();
      const bufferSec = Math.max(0, num(o.bufferSeconds, 15));
      const minDelaySec = Math.max(5, num(o.minDelaySeconds, 30));
      let targetMs = num(o.runAtMs || o.runAt, 0);
      if (targetMs > now) targetMs += bufferSec * 1000;
      else if (num(o.delaySeconds || o.delaySec, 0) > 0) targetMs = now + (num(o.delaySeconds || o.delaySec, 0) + bufferSec) * 1000;
      else return { ok: false, skipped: true, reason: '未提供有效的延迟秒数或目标时间戳' };
      if (targetMs < now + minDelaySec * 1000) targetMs = now + minDelaySec * 1000;
      if (ctx.dryRun) {
        return { ok: true, dryRun: true, id: 'dry_run', run_at: Math.round(targetMs), delay_sec: Math.round((targetMs - now) / 1000) };
      }
      if (typeof ctx.host.scheduleRun !== 'function') {
        return { ok: false, error: '当前运行宿主不支持定时任务调度' };
      }
      const res = await ctx.host.scheduleRun({
        flowId: text(o.flowId, ''),
        runAt: Math.round(targetMs),
        minDelaySeconds: minDelaySec,
        replaceExisting: o.replaceExisting !== false,
        conflict_policy: o.conflict_policy, wait_limit_sec: o.wait_limit_sec,
        options: o.options, params: o.params,
        reason: text(o.reason, '生产队列完成自动复跑'),
      });
      return { ok: true, ...res };
    },
    cancelSchedule: (flowId = '') => {
      if (ctx.dryRun) return false;
      requireHost('cancelSchedule');
      return ctx.host.cancelSchedule(text(flowId, ''));
    },
    readDataFile: (relPath = '') => {
      if (typeof ctx.host.readDataFile !== 'function') return null;
      return ctx.host.readDataFile(text(relPath, ''));
    },
    writeDataFile: (relPath = '', content = '', opts = {}) => {
      if (ctx.dryRun) return { ok: true, dryRun: true, path: text(relPath, ''), bytes: 0 };
      if (typeof ctx.host.writeDataFile !== 'function') {
        throw new NodeError('当前宿主不支持 writeDataFile');
      }
      return ctx.host.writeDataFile(text(relPath, ''), content, opts || {});
    },
    appendDataFile: (relPath = '', content = '') => {
      if (ctx.dryRun) return { ok: true, dryRun: true, path: text(relPath, ''), bytes: 0 };
      if (typeof ctx.host.writeDataFile !== 'function') {
        throw new NodeError('当前宿主不支持 appendDataFile');
      }
      return ctx.host.writeDataFile(text(relPath, ''), content, { append: true });
    },
    listDataFiles: (relDir = '') => {
      if (typeof ctx.host.listDataFiles !== 'function') return [];
      return ctx.host.listDataFiles(text(relDir, ''));
    },
    deleteDataFile: (relPath = '') => {
      if (ctx.dryRun) return true;
      if (typeof ctx.host.deleteDataFile !== 'function') return false;
      return ctx.host.deleteDataFile(text(relPath, ''));
    },
    emitArtifact: (artifact = {}) => ctx.emitArtifact(artifact, nodeId),
    sidecar: {
      list: (project = '') => (ctx.host.sidecar?.list ? ctx.host.sidecar.list(text(project, '')) : []),
      status: (id) => (ctx.host.sidecar?.get ? ctx.host.sidecar.get(text(id, '')) : null),
      health: async (idOrSpec, overrides = null) => {
        await guard();
        if (ctx.dryRun) return { ok: true, dryRun: true };
        if (!ctx.host.sidecar?.health) return { ok: false, error: 'Sidecar 管理器未启用' };
        const res = await ctx.host.sidecar.health(idOrSpec, overrides);
        if (res?.ok && typeof ctx.registerSidecarRunEnd === 'function') {
          await ctx.registerSidecarRunEnd(idOrSpec, null, { optional: true, overrides });
        }
        return res;
      },
      ensure: async (idOrSpec, overrides = null) => {
        await guard();
        if (ctx.dryRun) return { ok: true, url: '', dryRun: true, already_running: true };
        if (!ctx.host.sidecar?.ensure) return { ok: false, error: 'Sidecar 管理器未启用' };
        const res = await ctx.host.sidecar.ensure(idOrSpec, overrides);
        if (res?.ok && typeof ctx.registerSidecarRunEnd === 'function') {
          await ctx.registerSidecarRunEnd(idOrSpec, null, { optional: true, overrides });
        }
        return res;
      },
      start: async (idOrSpec, overrides = null) => {
        await guard();
        if (ctx.dryRun) return { ok: true, url: '', dryRun: true };
        if (!ctx.host.sidecar?.start) return { ok: false, error: 'Sidecar 管理器未启用' };
        const res = await ctx.host.sidecar.start(idOrSpec, overrides);
        if (res?.ok && typeof ctx.registerSidecarRunEnd === 'function') {
          await ctx.registerSidecarRunEnd(idOrSpec, null, { optional: true, overrides });
        }
        return res;
      },
      stop: async (id) => {
        await guard();
        if (ctx.dryRun) return { ok: true, dryRun: true };
        if (!ctx.host.sidecar?.stop) return { ok: false, error: 'Sidecar 管理器未启用' };
        return ctx.host.sidecar.stop(text(id, ''));
      },
      logs: (id, limit = 100) => (ctx.host.sidecar?.logs ? ctx.host.sidecar.logs(text(id, ''), integer(limit, 100)) : []),
      onRunEnd: async (idOrSpec, endpointOrOpts = null) => {
        await guard();
        if (typeof ctx.registerSidecarRunEnd === 'function') {
          return ctx.registerSidecarRunEnd(idOrSpec, endpointOrOpts, { optional: false });
        }
        if (ctx.dryRun) return { ok: true, registered: false, dryRun: true };
        throw new NodeError('当前宿主不支持 Sidecar 结束清理钩子');
      },
    },
    ...require('../shared/catalog-extension').bindCatalogSdk(ctx),
    runProgram: async (command, opts = {}) => {
      await guard();
      const cmd = text(command, '').trim();
      if (!cmd) throw new NodeError('runProgram 缺少命令行');
      if (ctx.dryRun) return { ok: true, dryRun: true, exitCode: 0, stdout: '', stderr: '' };
      const o = (opts && typeof opts === 'object') ? opts : {};
      const cwd = text(o.cwd, '').trim() || undefined;
      const wait = Boolean(o.wait);
      const timeoutSec = Math.max(1, num(o.timeout, 30));
      if (typeof ctx.host.runProgram === 'function') {
        return ctx.host.runProgram({ command: cmd, cwd, wait, timeout: timeoutSec });
      }
      return runProgramCommand(cmd, { cwd, wait, timeout: timeoutSec });
    },

    // Subflow, Session, Window, AI & HTTP
    runSubflow: async (flowId, optionOverrides = null, opts = null) => {
      await guard();
      const t0 = Date.now();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const throwOnFail = o.throwOnFail !== false;
      let res;
      try {
        res = await ctx.runSubflow(String(flowId || ''), optionOverrides, opts);
      } catch (err) {
        recordMetric('subflow', t0);
        if (isStopError(err) || throwOnFail) throw err;
        return { ok: false, status: 'failed', error: String(err?.message || err), result: null, vars: ctx.vars };
      }
      recordMetric('subflow', t0);
      const st = String(res?.status || '');
      const ok = st === 'success' || st === 'completed' || st === 'ok';
      const out = {
        ...(res && typeof res === 'object' ? res : {}),
        ok,
        result: (res && Object.prototype.hasOwnProperty.call(res, 'result')) ? res.result : null,
        vars: ctx.vars,
      };
      if (!ok && throwOnFail) {
        const errMsg = res?.error ? String(res.error) : `状态=${st || 'unknown'}`;
        if (st === 'stopped') {
          throw new StopRun('stopped', `子流程「${flowId}」已停止：${errMsg}`);
        }
        throw new NodeError(`子流程「${flowId}」执行失败：${errMsg}`);
      }
      return out;
    },
    withSession: async (targetMode, fn) => {
      await guard();
      if (typeof ctx.withSession !== 'function') return fn();
      return ctx.withSession(String(targetMode || 'local'), fn);
    },
    session: {
      current: () => ctx.executionMode || 'local',
      isChildSession: () => Boolean(ctx.isChildSession),
      withMode: async (targetMode, fn) => {
        await guard();
        if (typeof ctx.withSession !== 'function') return fn();
        return ctx.withSession(String(targetMode || 'local'), fn);
      },
    },
    findWindow: async (titleOrOpts = '') => {
      await guard();
      const query = (titleOrOpts && typeof titleOrOpts === 'object')
        ? {
          title: text(titleOrOpts.title, ''),
          ...(titleOrOpts.class_name ? { class_name: text(titleOrOpts.class_name, '') } : {}),
          ...(titleOrOpts.process_name ? { process_name: text(titleOrOpts.process_name, '') } : {}),
          ...(titleOrOpts.hwnd ? { hwnd: Number(titleOrOpts.hwnd) } : {}),
          ...(titleOrOpts.exact_title ? { exact_title: true } : {}),
          ...(titleOrOpts.minWidth ? { minWidth: Number(titleOrOpts.minWidth) } : {}),
          ...(titleOrOpts.minHeight ? { minHeight: Number(titleOrOpts.minHeight) } : {}),
        }
        : text(titleOrOpts, '');
      const found = await ctx.host.findWindow(query);
      const qTitle = typeof query === 'string' ? query : query.title;
      if (found && (!ctx.window || typeof query === 'object' || !qTitle || String(ctx.windowTitle() || '').toLowerCase() === qTitle.toLowerCase())) {
        ctx.setTargetWindow(found);
      }
      return found;
    },
    focusWindow: async () => {
      await guard();
      if (ctx.dryRun) return true;
      return ctx.focusTarget();
    },
    resizeWindow: async (w, h) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      const mode = ctx.effectiveInputMode?.() || 'foreground';
      if (mode === 'cdp') throw new NodeError('CDP 页面不支持调整 Windows 客户区');
      requireHost('resizeWindow');
      const win = await ctx.requireWindow();
      const targetW = integer(w, 1280);
      const targetH = integer(h, 720);
      if (mode === 'foreground') await ctx.host.claimForeground?.();
      ctx.checkStop();
      const res = await ctx.host.resizeWindow(win.hwnd, targetW, targetH, true, mode === 'background_msg');
      ctx.checkStop();
      if (res?.ok !== true) throw new NodeError(res?.error || '窗口缩放未确认');
      const fresh = await ctx.requireWindow();
      if (typeof ctx.setCoordReference === 'function') {
        ctx.setCoordReference(targetW, targetH, fresh.hwnd, 'resize');
      }
      return res;
    },
    requestReview: async (reason = '脚本请求 AI 审查') => {
      await guard();
      if (ctx.dryRun) return { ok: true, decision: 'continue', diagnosis: 'dry-run' };
      if (typeof ctx.host.requestReview !== 'function') return { ok: false, error: 'AI 监督未启用' };
      return ctx.host.requestReview({ reason: String(reason || ''), node_id: nodeId });
    },
    http: async (urlOrOpts, init = {}) => {
      await guard();
      const optsObj = (urlOrOpts && typeof urlOrOpts === 'object' && !Array.isArray(urlOrOpts) && !(urlOrOpts instanceof URL))
        ? urlOrOpts
        : null;
      const targetUrl = optsObj ? text(optsObj.url, '').trim() : text(urlOrOpts, '').trim();
      if (!targetUrl) throw new NodeError('meo.http 缺少有效的 url');
      const rawInit = optsObj
        ? { ...optsObj, ...(init && typeof init === 'object' ? init : {}) }
        : ((init && typeof init === 'object') ? { ...init } : {});
      if (ctx.dryRun) return { status: 200, ok: true, text: '', body: '', json: null, dryRun: true };
      const timeoutMsRaw = Number(rawInit.timeoutMs);
      const timeoutSecRaw = Number(rawInit.timeout);
      const effectiveTimeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0
        ? timeoutMsRaw
        : (Number.isFinite(timeoutSecRaw) && timeoutSecRaw > 0 ? timeoutSecRaw * 1000 : 15000);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.max(50, Math.min(300000, effectiveTimeoutMs)));
      const maxBytes = Math.max(1024, Math.min(5 * 1024 * 1024, integer(rawInit.maxBytes, 512 * 1024)));
      const headers = (rawInit.headers && typeof rawInit.headers === 'object' && !Array.isArray(rawInit.headers))
        ? { ...rawInit.headers }
        : {};
      const fetchInit = { ...rawInit, headers, signal: controller.signal };
      delete fetchInit.url;
      delete fetchInit.timeout;
      delete fetchInit.timeoutMs;
      delete fetchInit.maxBytes;
      delete fetchInit.binary;
      delete fetchInit.json;
      const hasContentType = () => Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
      const isRawBinaryBody = (val) => (
        val instanceof Uint8Array
        || Buffer.isBuffer(val)
        || val instanceof ArrayBuffer
        || val instanceof URLSearchParams
        || (typeof FormData !== 'undefined' && val instanceof FormData)
      );
      if (rawInit.json !== undefined && rawInit.body === undefined) {
        fetchInit.body = JSON.stringify(rawInit.json);
        if (!hasContentType()) headers['Content-Type'] = 'application/json';
      } else if (rawInit.body !== undefined && rawInit.body !== null && typeof rawInit.body === 'object' && !isRawBinaryBody(rawInit.body)) {
        fetchInit.body = JSON.stringify(rawInit.body);
        if (!hasContentType()) headers['Content-Type'] = 'application/json';
      }
      try {
        const resp = await fetch(targetUrl, fetchInit);
        const buf = Buffer.from(await resp.arrayBuffer());
        const sliced = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
        if (rawInit.binary) {
          return {
            status: resp.status,
            ok: resp.ok,
            base64: sliced.toString('base64'),
            bytes: sliced.length,
            truncated: buf.length > maxBytes,
            contentType: resp.headers.get('content-type') || '',
          };
        }
        const bodyText = sliced.toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(bodyText); } catch { parsed = null; }
        return {
          status: resp.status,
          ok: resp.ok,
          text: bodyText,
          body: bodyText,
          json: parsed,
          bytes: sliced.length,
          truncated: buf.length > maxBytes,
        };
      } finally {
        clearTimeout(timer);
      }
    },
    httpSse: async (url, onEvent, opts = {}) => {
      await guard();
      if (typeof onEvent !== 'function') throw new NodeError('meo.httpSse 需要 onEvent 回调');
      if (ctx.dryRun) return { ok: true, events: 0, reason: 'dry_run' };
      const o = (typeof opts === 'object' && opts) ? opts : {};
      const timeoutMs = Math.max(1000, num(o.timeoutMs, 30000));
      const maxEvents = Math.max(0, integer(o.maxEvents, 0));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let count = 0;
      let reason = 'closed';
      try {
        const resp = await fetch(String(url), {
          method: 'GET',
          headers: { Accept: 'text/event-stream', ...(o.headers || {}) },
          signal: controller.signal,
        });
        if (!resp.ok || !resp.body) {
          return { ok: false, status: resp.status, events: 0, reason: `HTTP ${resp.status}` };
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          ctx.checkStop();
          await ctx.gate();
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
          let sep;
          while ((sep = buffer.indexOf('\n\n')) >= 0) {
            const rawChunk = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            if (!rawChunk.trim()) continue;
            let eventName = 'message';
            const dataLines = [];
            for (const line of rawChunk.split('\n')) {
              if (line.startsWith(':')) continue;
              if (line.startsWith('event:')) eventName = line.slice(6).trim() || 'message';
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            const dataText = dataLines.join('\n');
            let parsed = null;
            try { parsed = JSON.parse(dataText); } catch { parsed = null; }
            count += 1;
            const keepGoing = await onEvent({ event: eventName, data: dataText, json: parsed, index: count });
            if (keepGoing === false || (maxEvents > 0 && count >= maxEvents)) {
              reason = keepGoing === false ? 'stopped_by_callback' : 'max_events';
              controller.abort();
              return { ok: true, status: resp.status, events: count, reason };
            }
          }
        }
        return { ok: true, status: resp.status, events: count, reason };
      } catch (e) {
        if (isStopError(e) || e instanceof NodeError) throw e;
        if (e && e.name === 'AbortError') return { ok: true, events: count, reason: 'timeout' };
        throw new NodeError(`SSE 连接失败: ${e.message || e}`);
      } finally {
        clearTimeout(timer);
      }
    },
  };

  sdk.vision = {
    createMapTracker: (cfg = {}) => createMapTracker(sdk, cfg),
    findEmptyRegion: (opts = {}) => findEmptyRegion(sdk, opts),
    runPipeline: async (spec = {}, opts = {}) => {
      await guard();
      const s = (spec && typeof spec === 'object') ? spec : {};
      const o = (opts && typeof opts === 'object') ? opts : {};
      const errs = validatePipelineSpec(s);
      if (errs.length) throw new NodeError(`vision.runPipeline 配置无效：${errs.join('；')}`);
      if (ctx.dryRun) {
        return {
          ok: true, dryRun: true, kind: String(s.head.kind || s.head.type || '').toLowerCase(),
          found: false, matched: false,
        };
      }
      requireHost('visionPipeline');
      const params = {
        region: text(s.region !== undefined ? s.region : o.region, ''),
        ops: Array.isArray(s.ops) ? s.ops : [],
        head: { ...s.head },
      };
      let sc = null;
      const sourceKey = text(o.sourceKey || s.sourceKey, '');
      if (sourceKey) {
        params.sourceKey = sourceKey;
      } else {
        const frame = await resolveFrameCapture(o, 'meo.vision.runPipeline', true);
        if (!frame || !frame.captureId) {
          return { ok: false, kind: String(params.head.kind || params.head.type || '').toLowerCase(), found: false, matched: false };
        }
        params.captureId = frame.captureId;
        sc = frame.sc;
        if (sc?.active) {
          params.region = toPhysicalRegion(params.region, sc);
          if (params.head.scales) params.head.scales = adaptScalesParam(text(params.head.scales, '1.0'), sc);
        }
      }
      const resolveTplEntry = async (entry, idx) => {
        if (typeof entry === 'string') entry = { id: entry, name: entry, asset: entry };
        const out = { ...entry };
        if (out.asset) {
          const a = await ctx.asset(String(out.asset));
          if (!a || !a.base64) throw new NodeError(`找不到模板素材: ${out.asset}`);
          out.image = a.base64;
          out.templateKey = `${a.name}:${a.mtime || 0}`;
          if (!out.id) out.id = a.name;
          if (!out.name) out.name = a.name;
          delete out.asset;
        }
        if (out.maskAsset) {
          const ma = await ctx.asset(String(out.maskAsset));
          if (!ma || !ma.base64) throw new NodeError(`找不到掩膜素材: ${out.maskAsset}`);
          out.mask = ma.base64;
          out.maskKey = `${ma.name}:${ma.mtime || 0}`;
          delete out.maskAsset;
        }
        if (!out.id) out.id = `tpl_${idx}`;
        return out;
      };
      if (Array.isArray(params.head.templates)) {
        const resolvedList = [];
        for (let i = 0; i < params.head.templates.length; i += 1) {
          resolvedList.push(await resolveTplEntry(params.head.templates[i], i));
        }
        params.head.templates = resolvedList;
      } else if (params.head.asset || params.head.maskAsset) {
        const one = await resolveTplEntry(params.head, 0);
        Object.assign(params.head, one);
      }
      const raw = await ctx.host.visionPipeline(params);
      return toLogicalBoxResult(raw, sc);
    },
    matchTemplates: async (templates = [], opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const errs = validateMatchTemplatesSpec(templates, o);
      if (errs.length) throw new NodeError(`vision.matchTemplates 配置无效：${errs.join('；')}`);
      if (ctx.dryRun) {
        return { ok: true, dryRun: true, found: false, matched: false, count: 0, evaluated: 0, best: null, matches: [] };
      }
      requireHost('matchTemplates');
      const params = {
        region: text(o.region, ''),
        ops: Array.isArray(o.ops) ? o.ops : [],
        applyOpsToTemplates: Boolean(o.applyOpsToTemplates),
        feature: text(o.feature, ''),
        grayscale: Boolean(o.grayscale),
        threshold: num(o.threshold, 0.72),
        scales: text(o.scales, '1.0'),
        topK: integer(o.topK, 5),
        earlyStopScore: num(o.earlyStopScore, 0),
        templates: [],
      };
      let sc = null;
      if (o.sourceKey) {
        params.sourceKey = text(o.sourceKey, '');
      } else {
        const frame = await resolveFrameCapture(o, 'meo.vision.matchTemplates', true);
        if (!frame || !frame.captureId) {
          return { ok: false, found: false, matched: false, count: 0, evaluated: 0, best: null, matches: [] };
        }
        params.captureId = frame.captureId;
        sc = frame.sc;
        if (sc?.active) {
          params.region = toPhysicalRegion(params.region, sc);
          params.scales = adaptScalesParam(params.scales, sc);
        }
      }
      for (let i = 0; i < templates.length; i += 1) {
        const rawItem = typeof templates[i] === 'string'
          ? { id: templates[i], name: templates[i], asset: templates[i] }
          : { ...templates[i] };
        if (rawItem.asset) {
          const a = await ctx.asset(String(rawItem.asset));
          if (!a || !a.base64) throw new NodeError(`找不到模板素材: ${rawItem.asset}`);
          rawItem.image = a.base64;
          rawItem.templateKey = `${a.name}:${a.mtime || 0}`;
          if (!rawItem.id) rawItem.id = a.name;
          if (!rawItem.name) rawItem.name = a.name;
          delete rawItem.asset;
        }
        if (rawItem.maskAsset) {
          const ma = await ctx.asset(String(rawItem.maskAsset));
          if (!ma || !ma.base64) throw new NodeError(`找不到掩膜素材: ${rawItem.maskAsset}`);
          rawItem.mask = ma.base64;
          rawItem.maskKey = `${ma.name}:${ma.mtime || 0}`;
          delete rawItem.maskAsset;
        }
        if (!rawItem.id) rawItem.id = `tpl_${i}`;
        params.templates.push(rawItem);
      }
      const raw = await ctx.host.matchTemplates(params);
      return toLogicalBoxResult(raw, sc);
    },
    readKeyHint: (labelPattern, opts = {}) => {
      const o = (opts && typeof opts === 'object') ? opts : {};
      return readKeyHint(sdk, labelPattern, (ctx.dryRun === true) ? { ...o, dryRun: true } : o);
    },
    forwardProbe: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      if (!ctx.dryRun) requireHost('forwardProbe');
      if (ctx.dryRun) {
        return {
          ok: true,
          hasPrev: false,
          flowMag: 0,
          movingRatio: 0,
          stalledByFlow: false,
          centerOccluded: false,
          openness: { left: 0.5, center: 0.5, right: 0.5, top: 0.5 },
          steerHintDeg: 0,
          climbHint: false,
        };
      }
      const params = {
        slot: text(o.slot, 'default'),
        reset: Boolean(o.reset),
        region: text(o.region, ''),
        excludeAvatar: o.excludeAvatar !== false,
        stallThreshold: num(o.stallThreshold, 0.42),
        stallP85Threshold: num(o.stallP85Threshold, 0.95),
        movingPixThreshold: num(o.movingPixThreshold, 0.45),
      };
      if (o.sceneProfile) params.sceneProfile = text(o.sceneProfile, '');
      for (const k of ['foliageHMin', 'foliageHMax', 'foliageSMin', 'foliageVMin', 'foliageVMax', 'skyHMin', 'skyHMax', 'skySMin', 'skyMinV', 'skyNeutralMaxS', 'skyNeutralMinV', 'darkWallMaxV']) {
        if (o[k] !== undefined) params[k] = integer(o[k], 0);
      }
      if (o.captureId) {
        params.captureId = integer(o.captureId, 0);
      } else {
        const cap = await ctx.capture(o.fresh !== false);
        if (!cap || !cap.captureId) {
          return {
            ok: false,
            hasPrev: false,
            flowMag: 0,
            movingRatio: 0,
            stalledByFlow: false,
            centerOccluded: false,
            openness: { left: 0.5, center: 0.5, right: 0.5, top: 0.5 },
            steerHintDeg: 0,
            climbHint: false,
          };
        }
        params.captureId = cap.captureId;
      }
      return ctx.host.forwardProbe(params);
    },
    forwardProbeReset: async (slot = '') => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, cleared: slot || 'all' };
      requireHost('forwardProbeReset');
      return ctx.host.forwardProbeReset(text(slot, ''));
    },
    estimateGroundHeight: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      if (!ctx.dryRun) requireHost('estimateGroundHeight');
      if (ctx.dryRun) {
        return { ok: true, hasPrev: false, valid: false, reason: 'dry_run' };
      }
      const params = {
        slot: text(o.slot, 'default'),
        reset: Boolean(o.reset),
        distance: num(o.distance, 0),
        hfov: num(o.hfov, 90),
        cropFraction: num(o.cropFraction, 1.0),
        width: integer(o.width, 640),
      };
      for (const k of ['bandY0', 'bandY1', 'leftX0', 'leftX1', 'rightX0', 'rightX1', 'prevPath', 'prevImage', 'sourcePath', 'sourceImage']) {
        if (o[k] !== undefined) params[k] = o[k];
      }
      if (!params.sourcePath && !params.sourceImage) {
        const cap = o.captureId ? { captureId: integer(o.captureId, 0) } : await ctx.capture(o.fresh !== false);
        if (!cap?.captureId) return { ok: false, hasPrev: false, valid: false, reason: 'capture_failed' };
        params.captureId = cap.captureId;
      }
      return ctx.host.estimateGroundHeight(params);
    },
    verticalMotionProbe: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      if (!ctx.dryRun) requireHost('verticalMotionProbe');
      if (ctx.dryRun) {
        return { ok: true, hasPrev: false, valid: false, isStill: false, direction: 'still' };
      }
      const params = {
        slot: text(o.slot, 'default'),
        reset: Boolean(o.reset),
        scale: num(o.scale, 0.5),
        gridRows: integer(o.gridRows, 3),
        gridCols: integer(o.gridCols, 2),
        minResponse: num(o.minResponse, 0.10),
        stillPx: num(o.stillPx, 1.2),
      };
      if (Array.isArray(o.regions)) params.regions = o.regions;
      for (const k of ['prevPath', 'prevImage', 'sourcePath', 'sourceImage']) {
        if (o[k] !== undefined) params[k] = o[k];
      }
      if (!params.sourcePath && !params.sourceImage) {
        const cap = o.captureId ? { captureId: integer(o.captureId, 0) } : await ctx.capture(o.fresh !== false);
        if (!cap?.captureId) return { ok: false, hasPrev: false, valid: false, isStill: false, direction: 'unknown' };
        params.captureId = cap.captureId;
      }
      return ctx.host.verticalMotionProbe(params);
    },
    detectCardStrip: async (catalog = [], opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const cap = o.captureId
        ? { captureId: integer(o.captureId, 0) }
        : await ctx.capture(o.fresh !== false);
      if (!cap || typeof ctx.host.detectCardStrip !== 'function') return [];
      const templates = [];
      for (const item of (Array.isArray(catalog) ? catalog : [])) {
        if (!item || !item.asset) continue;
        const asset = await ctx.asset(String(item.asset));
        if (!asset || !asset.base64) continue;
        templates.push({
          name: String(item.name || ''),
          orderIndex: integer(item.orderIndex, 0),
          image: asset.base64,
          templateKey: `${asset.name}:${asset.mtime || 0}`,
        });
      }
      const payload = { captureId: cap.captureId, templates };
      for (const k of ['baseW', 'baseH', 'xMinBase', 'xMaxBase', 'ySearchMinRatio', 'ySearchMaxRatio']) {
        if (o[k] !== undefined) payload[k] = Number(o[k]);
      }
      const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
      const useCoord = Boolean(sc && sc.active && (o.baseW === undefined || Math.abs(Number(o.baseW) - sc.refW) <= 2));
      if (useCoord && cap.width > 0 && cap.height > 0) {
        payload.baseW = cap.width;
        payload.baseH = cap.height;
        const ox = Number(sc.ox || 0);
        const oy = Number(sc.oy || 0);
        if (o.xMinBase !== undefined) payload.xMinBase = Math.max(0, Math.round(ox + Number(o.xMinBase) * sc.sx));
        if (o.xMaxBase !== undefined) payload.xMaxBase = Math.min(cap.width, Math.round(ox + Number(o.xMaxBase) * sc.sx));
        if (o.ySearchMinRatio !== undefined) {
          payload.ySearchMinRatio = Math.max(0, Math.min(1, (oy + Number(o.ySearchMinRatio) * sc.refH * sc.sy) / cap.height));
        }
        if (o.ySearchMaxRatio !== undefined) {
          payload.ySearchMaxRatio = Math.max(0, Math.min(1, (oy + Number(o.ySearchMaxRatio) * sc.refH * sc.sy) / cap.height));
        }
      }
      const res = await ctx.host.detectCardStrip(payload);
      const cards = Array.isArray(res?.cards) ? res.cards : [];
      if (useCoord && cards.length > 0) {
        return cards.map((c) => {
          const lp = toLogicalPoint(c.cx ?? c.cxBase ?? 0, c.cy ?? c.cyBase ?? 0, sc);
          return { ...c, cx: lp.x, cy: lp.y, cxBase: lp.x, cyBase: lp.y };
        });
      }
      return cards;
    },
    detectSlotOccupancy: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const cap = o.captureId
        ? { captureId: integer(o.captureId, 0) }
        : await ctx.capture(o.fresh !== false);
      const total = Math.max(1, integer(o.rows, 2)) * Math.max(1, integer(o.cols, 6));
      if (!cap || typeof ctx.host.detectSlotOccupancy !== 'function') {
        return { ok: true, total, occupied: 0, empty: total, slots: [] };
      }
      const payload = { captureId: cap.captureId };
      for (const k of ['rows', 'cols', 'originX', 'originY', 'stepX', 'stepY', 'boxSize', 'baseW', 'baseH', 'darkSumMax', 'darkRatioMin', 'satDiffMin', 'satRatioMin']) {
        if (o[k] !== undefined) payload[k] = Number(o[k]);
      }
      const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(cap) : null;
      const useCoord = Boolean(sc && sc.active && (o.baseW === undefined || Math.abs(Number(o.baseW) - sc.refW) <= 2));
      if (useCoord && cap.width > 0 && cap.height > 0) {
        const ox = Number(sc.ox || 0);
        const oy = Number(sc.oy || 0);
        payload.baseW = cap.width;
        payload.baseH = cap.height;
        if (payload.originX !== undefined) payload.originX = ox + payload.originX * sc.sx;
        if (payload.originY !== undefined) payload.originY = oy + payload.originY * sc.sy;
        if (payload.stepX !== undefined) payload.stepX = payload.stepX * sc.sx;
        if (payload.stepY !== undefined) payload.stepY = payload.stepY * sc.sy;
        if (payload.boxSize !== undefined) payload.boxSize = Math.max(8, payload.boxSize * ((sc.sx + sc.sy) / 2));
      }
      return ctx.host.detectSlotOccupancy(payload);
    },
    findIconVerified: (template, opts = {}) => findIconVerified(sdk, template, opts),
    findRingVerifiedBlob: (opts = {}) => findRingVerifiedBlob(sdk, opts),
    readNumber: (region = '', opts = {}) => sdk.readNumber(region, opts),
    readText: async (region = '', opts = {}) => {
      const o = (opts && typeof opts === 'object') ? opts : {};
      const lines = await sdk.ocr(region, o);
      return {
        ok: true,
        text: lines.text || lines.map((l) => String(l?.text || '')).join('\n'),
        lines: Array.from(lines),
        profile: text(o.profile || o.ocrProfile || ctx.activeOcrProfile || 'auto', 'auto'),
      };
    },
    countSlots: (opts = {}) => countSlots(sdk, opts),
    readRatio: (region = '', opts = {}) => sdk.readRatio(region, opts),
    ocrBatch: (regions = {}, opts = {}) => sdk.ocrBatch(regions, opts),
    createOutlierFilter: (opts = {}) => createOutlierFilter(opts),
    measureBar: async (region = '', opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const res = await sdk.scan([{ id: 'bar', kind: 'bar_fill', region, ...o }], {
        mode: o.mode || 'fast_screen',
        ephemeral: true,
      });
      return res.results.bar || { found: false, matched: false, active: false, fillRatio: 0 };
    },
    measureRadial: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const res = await sdk.scan([{ id: 'rad', kind: 'radial_fill', ...o }], {
        mode: o.mode || 'fast_screen',
        ephemeral: true,
      });
      return res.results.rad || { found: false, matched: false, fillRatio: 0, full: false };
    },
    hsvRatio: async (region = '', opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const res = await sdk.scan([{ id: 'hsv', kind: 'hsv_ratio', region, ...o }], {
        mode: o.mode || 'fast_screen',
        ephemeral: true,
      });
      return res.results.hsv || { found: false, matched: false, ratio: 0, count: 0 };
    },
    flashSpikeReset: async (slot = '') => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, slot: text(slot, '') };
      requireHost('flashSpikeReset');
      return ctx.host.flashSpikeReset(text(slot, ''));
    },
    roiDiffReset: async (slot = '') => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, slot: text(slot, '') };
      requireHost('roiDiffReset');
      return ctx.host.roiDiffReset(text(slot, ''));
    },
    status: async () => {
      await guard();
      requireHost('visionStatus');
      return ctx.host.visionStatus();
    },
  };
  sdk.cursorState = async (opts = {}) => {
    await guard();
    const o = (opts && typeof opts === 'object') ? opts : {};
    if (ctx.dryRun) {
      return { ok: true, showing: true, pointerLocked: false, cursorHash: '0x0', matched: true };
    }
    if (ctx.effectiveInputMode?.() === 'cdp') {
      if (!ctx.host.cdpCursorState) throw new NodeError('当前浏览器宿主没有页面光标信号');
      return ctx.host.cdpCursorState(ctx.cdpConfig(), o);
    }
    if (typeof ctx.host.cursorState !== 'function') throw new NodeError('当前宿主未提供光标信号');
    const win = o.hwnd || ctx.window?.hwnd ? ctx.window : await ctx.resolveWindow?.();
    return ctx.host.cursorState({ ...o, hwnd: Number(o.hwnd || win?.hwnd || 0) });
  };
  sdk.lastInputAgeMs = async () => {
    await guard();
    if (ctx.dryRun) return { ok: true, lastInputAgeMs: 999999, humanIdleMs: 999999, humanActive: false, dryRun: true };
    requireHost('lastInputInfo');
    return ctx.host.lastInputInfo();
  };
  sdk.audio = {
    start: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      if (ctx.dryRun) return { ok: true, dryRun: true, mode: 'dry_run' };
      requireHost('audioStart');
      return ctx.host.audioStart({ hwnd: Number(o.hwnd || ctx.window?.hwnd || 0), ...o });
    },
    stop: async (opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('audioStop');
      return ctx.host.audioStop(opts || {});
    },
    status: async () => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, running: false };
      requireHost('audioStatus');
      return ctx.host.audioStatus();
    },
    reset: async (slot = '') => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, slot: text(slot, '') };
      requireHost('audioReset');
      return ctx.host.audioReset(text(slot, ''));
    },
    registerTemplate: async (opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('audioRegisterTemplate');
      return ctx.host.audioRegisterTemplate(opts || {});
    },
    rmsSpike: async (opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, matched: false, rms: 0 };
      requireHost('audioCheck');
      return ctx.host.audioCheck('audio_rms_spike', opts || {});
    },
    bandEnergy: async (opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, matched: false, bandEnergy: 0 };
      requireHost('audioCheck');
      return ctx.host.audioCheck('audio_band_energy', opts || {});
    },
    templateMatch: async (opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true, matched: false, score: 0 };
      requireHost('audioCheck');
      return ctx.host.audioCheck('audio_template_match', opts || {});
    },
    setProcessMute: async (muted = true, opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      if (ctx.dryRun) return { ok: true, dryRun: true, found: false, muted: Boolean(muted) };
      requireHost('audioSetProcessMute');
      const payload = {
        muted: Boolean(muted),
        hwnd: Number(o.hwnd || ctx.window?.hwnd || 0),
        ...(o.pid ? { pid: integer(o.pid, 0) } : {}),
        ...(o.volume !== undefined ? { volume: num(o.volume, 1) } : {}),
        autoRestore: o.autoRestore !== false,
      };
      return ctx.host.audioSetProcessMute(payload);
    },
    getProcessMute: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      if (ctx.dryRun) return { ok: true, dryRun: true, found: false, muted: false };
      requireHost('audioGetProcessMute');
      const payload = {
        hwnd: Number(o.hwnd || ctx.window?.hwnd || 0),
        ...(o.pid ? { pid: integer(o.pid, 0) } : {}),
      };
      return ctx.host.audioGetProcessMute(payload);
    },
  };
  sdk.rt = {
    createController: (config = {}) => createRealtimeController(sdk, config, {
      onHeartbeat: () => {
        if (typeof ctx.emit === 'function') {
          ctx.emit({ type: 'heartbeat', source: 'realtime_controller' });
        }
      },
    }),
    createTargetTracker: (opts = {}) => createTargetTracker(opts),
    createSlotTracker: (opts = {}) => createSlotTracker(opts),
    runOnDemand: (opts = {}) => {
      const o = (opts && typeof opts === 'object') ? opts : {};
      return runOnDemand(sdk, (ctx.dryRun === true) ? { ...o, dryRun: true } : o, {
        onHeartbeat: (hb) => {
          if (typeof ctx.emit === 'function') {
            ctx.emit({ type: 'heartbeat', source: 'realtime_standby', ...hb });
          }
        },
      });
    },
    runSentinelGroup: (config = {}) => {
      const c = (config && typeof config === 'object') ? config : {};
      return runSentinelGroup(sdk, (ctx.dryRun === true) ? { ...c, dryRun: true } : c, {
        onHeartbeat: (hb) => {
          if (typeof ctx.emit === 'function') {
            ctx.emit({ type: 'heartbeat', source: 'sentinel_group', ...hb });
          }
        },
      });
    },
  };
  sdk.ui = {
    panAndFind: (opts = {}) => panAndFind(sdk, opts),
    runStateMachine: (states = [], opts = {}) => runStateMachine(sdk, states, opts),
    clickUntilChanged: (x, y, opts = {}) => clickUntilChanged(sdk, x, y, opts),
    reachState: (targetId, opts = {}) => reachState(sdk, targetId, opts),
    createGridBoard: (cfg = {}) => createGridBoard(sdk, cfg),
    scanPaginatedList: (opts = {}) => scanPaginatedList(sdk, opts),
    selectNearestMapPin: (opts = {}) => selectNearestMapPin(sdk, opts),
    inspectSelectableCards: (opts = {}) => inspectSelectableCards(sdk, opts),
    sweepGridShop: (opts = {}) => {
      const o = (opts && typeof opts === 'object') ? opts : {};
      return sweepGridShop(sdk, (ctx.dryRun === true) ? { ...o, dryRun: true } : o);
    },
    selectDropdown: (opts = {}) => {
      const o = (opts && typeof opts === 'object') ? opts : {};
      return selectDropdown(sdk, (ctx.dryRun === true) ? { ...o, dryRun: true } : o);
    },
    navigateTo: (opts = {}) => {
      const o = (opts && typeof opts === 'object') ? opts : {};
      return navigateTo(sdk, (ctx.dryRun === true) ? { ...o, dryRun: true } : o);
    },
    controlAction: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const action = text(o.action, '').trim().toLowerCase();
      if (!['invoke', 'select_item', 'set_value', 'list_items'].includes(action)) {
        throw new NodeError('ui.controlAction 的 action 仅支持 invoke / select_item / set_value / list_items');
      }
      if (ctx.isChildSession || ctx.effectiveInputMode?.() === 'cdp') {
        throw new NodeError('ui.controlAction 仅支持本机非 CDP 原生桌面窗口');
      }
      if (ctx.dryRun) {
        return { ok: true, dryRun: true, found: false, action };
      }
      requireHost('uiControlAction');
      let hwnd = Number(o.hwnd || ctx.window?.hwnd || 0);
      if (!(hwnd > 0)) {
        const w = await ctx.requireWindow();
        hwnd = Number(w?.hwnd || 0);
      }
      return ctx.host.uiControlAction({ ...o, action, hwnd });
    },
    detectScreen: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      let graphObj = o.graph || 'default';
      if (typeof graphObj === 'string') {
        if (typeof sdk._loadUiGraph !== 'function') {
          throw new Error(`meo.ui.detectScreen({ graph: "${graphObj}" }) 需要运行宿主提供项目 UI 路由图加载能力`);
        }
        graphObj = await sdk._loadUiGraph(graphObj, o.project || '');
        if (!graphObj) {
          throw new Error(`未找到项目的界面路由图「${o.graph || 'default'}」`);
        }
      }
      const prevCoordRef = sdk._snapshotCoordRef();
      const appliedCoordRef = Boolean(graphObj.reference_width > 0 && graphObj.reference_height > 0 && o.applyCoordRef !== false);
      if (appliedCoordRef) {
        const fitArg = graphObj.coord_fit === 'contain' ? { fit: 'contain' } : { fit: 'stretch' };
        sdk.window.setCoordReference(graphObj.reference_width, graphObj.reference_height, fitArg);
      }
      try {
        const frame = createTickFrame(sdk, { scanMode: o.scanMode || 'fast_screen' });
        return await evaluateGraphFrame(graphObj, frame, sdk, {
          scanMode: o.scanMode || 'fast_screen',
          evalAll: Boolean(o.evalAll),
        });
      } finally {
        if (appliedCoordRef) sdk._restoreCoordRef(prevCoordRef);
      }
    },
  };
  Object.defineProperty(sdk, '_snapshotCoordRef', {
    value: () => (ctx.coordRef ? { ...ctx.coordRef, ...(ctx.coordRef.inset ? { inset: { ...ctx.coordRef.inset } } : {}) } : null),
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(sdk, '_restoreCoordRef', {
    value: (snap) => {
      ctx.coordRef = snap ? { ...snap, ...(snap.inset ? { inset: { ...snap.inset } } : {}) } : null;
      ctx.restoreCoord?.(ctx.coordRef);
    },
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(sdk, '_loadUiGraph', {
    value: async (graphId = 'default', project = '') => {
      if (typeof ctx.host?.loadUiGraph !== 'function') return null;
      return ctx.host.loadUiGraph(graphId, project || ctx.flow?.project || 'global');
    },
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(sdk, '_recordUiGraphEdgeOutcome', {
    value: async (project, graphId, edgeId, outcome) => {
      if (typeof ctx.host?.recordUiGraphEdgeOutcome !== 'function') return null;
      return ctx.host.recordUiGraphEdgeOutcome(project, graphId, edgeId, outcome);
    },
    enumerable: false,
    configurable: true,
  });
  sdk.pipeline = {
    run: (opts = {}) => runPipeline(sdk, opts),
    runUntilQuota: (opts = {}) => runUntilQuota(sdk, opts),
    // GAP-101: dry-run is inherited from the run so a `dry_run:true` execution can never reach
    // executeTarget() and touch real inputs.
    runTargetFarm: (opts = {}) => {
      const o = (opts && typeof opts === 'object') ? opts : {};
      return runTargetFarm(sdk, (ctx.dryRun === true) ? { ...o, dryRun: true } : o);
    },
  };
  sdk.solver = {
    beamSearch: (opts = {}) => beamSearch(opts),
    anneal: (opts = {}) => anneal(opts),
    optimizePolyomino: (opts = {}) => optimizePolyomino(opts),
    rankCandidates: (opts = {}) => rankCandidates(opts),
  };
  sdk.checkpoint = (namespace = 'default', opts = {}) => createCheckpoint(sdk, namespace, opts);
  sdk.box = createBox;
  sdk.Box = Box;
  sdk.computeAssetScaleForFrame = computeAssetScaleForFrame;
  sdk.debug = {
    drawBoxes: async (boxes = [], opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('drawOverlay');
      const o = (opts && typeof opts === 'object') ? opts : {};
      const normBoxes = (Array.isArray(boxes) ? boxes : []).map((b) => (
        typeof b?.toOverlayBox === 'function' ? b.toOverlayBox(o.color) : b
      ));
      return ctx.host.drawOverlay({
        hwnd: Number(o.hwnd || ctx.window?.hwnd || 0),
        boxes: normBoxes,
        points: Array.isArray(o.points) ? o.points : [],
        ttlMs: Math.max(200, integer(o.ttlMs, 2500)),
      });
    },
    clearOverlay: async () => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('clearOverlay');
      return ctx.host.clearOverlay();
    },
  };
  let deviceKey = 0;
  let localDevices;
  sdk.device = {
    createBackend: (kind = 'auto', opts = {}) => {
      ctx.checkStop?.();
      if (ctx.dryRun) throw new NodeError('干跑与只读沙盒禁止直接创建设备后端');
      if (typeof kind !== 'string') throw new NodeError('设备后端名称需要字符串');
      if (kind.trim().toLowerCase() === 'adb') {
        if (ctx.isChildSession) throw new NodeError('直连设备仅支持本机实跑');
        const { createDeviceScope, deviceHandle } = require('./device-session');
        if (!ctx.deviceRequest && !localDevices) {
          localDevices = createDeviceScope(ctx, ctx.runtime?.stopController?.signal);
          ctx.runtime?.registerRunEndHook?.('devices:' + require('node:crypto').randomUUID(), () => localDevices.close(), '设备清理');
        }
        return deviceHandle(ctx.deviceRequest || localDevices.request, ++deviceKey, opts);
      }
      return createDeviceBackend(kind, opts, ctx.host);
    },
    probeBackends: async (opts = {}) => {
      await guard();
      if (ctx.dryRun) throw new NodeError('干跑与只读沙盒禁止探测外部设备');
      if (ctx.isChildSession) throw new NodeError('设备探测仅支持本机实跑');
      return ctx.deviceProbe ? ctx.deviceProbe(opts) : probeAvailableBackends(opts, ctx.runtime?.stopController?.signal);
    },
  };
  sdk.window = {
    getGameViewport: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const cap = await ctx.capture(o.fresh === true);
      const w = Number(cap?.width || 1920);
      const h = Number(cap?.height || 1080);
      if (ctx.dryRun) {
        return {
          ok: true, width: w, height: h,
          topOffset: 0, bottomOffset: 0, leftOffset: 0, rightOffset: 0,
          gameX: 0, gameY: 0, gameW: w, gameH: h,
          aspectRatio: Math.round((w / Math.max(1, h)) * 10000) / 10000,
          isEmbeddedTitlebar: false,
        };
      }
      requireHost('detectGameViewport');
      if (!cap?.captureId) throw new NodeError('没有可用于检测客户区的截图');
      return ctx.host.detectGameViewport(cap.captureId);
    },
    engagePointerLock: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      const vp = await sdk.window.getGameViewport({ fresh: Boolean(o.fresh) });
      const rx = Number.isFinite(Number(o.rx)) ? Number(o.rx) : 0.5;
      const ry = Number.isFinite(Number(o.ry)) ? Number(o.ry) : 0.52;
      let clickX;
      let clickY;
      if (o.x !== undefined || o.y !== undefined) {
        clickX = Math.round(Number(o.x ?? (vp.gameX + vp.gameW * rx)));
        clickY = Math.round(Number(o.y ?? (vp.gameY + vp.gameH * ry)));
      } else {
        const physX = Math.round(vp.gameX + vp.gameW * rx);
        const physY = Math.round(vp.gameY + vp.gameH * ry);
        const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale({ width: vp.width, height: vp.height }) : null;
        const lp = (sc && sc.active) ? toLogicalPoint(physX, physY, sc) : { x: physX, y: physY };
        clickX = lp.x;
        clickY = lp.y;
      }
      if (!ctx.dryRun) {
        await sdk.click(clickX, clickY, { button: text(o.button, 'left'), hold: num(o.hold, 0.04) });
        await sdk.sleep(Math.max(0.05, num(o.settleSec, 0.25)));
      }
      return { ok: true, x: clickX, y: clickY, viewport: vp };
    },
    ensureUnblocked: async (pt = null, opts = {}) => {
      await guard();
      if (ctx.dryRun) return { ok: true, unblocked: false, dryRun: true };
      requireHost('ensureForegroundUnblocked');
      if (ctx.effectiveInputMode?.() === 'cdp') throw new NodeError('CDP 页面不支持系统窗口遮挡处理');
      const o = (opts && typeof opts === 'object') ? opts : {};
      const win = await ctx.requireWindow();
      if (!win?.hwnd || (o.hwnd != null && Number(o.hwnd) !== Number(win.hwnd))) throw new NodeError('遮挡处理的目标窗口与当前绑定不一致');
      if (pt != null && (!Number.isFinite(pt.x) || !Number.isFinite(pt.y))) throw new NodeError('遮挡检测点需要有效的 x、y');
      const point = pt == null ? null : toPhysicalPoint(pt.x, pt.y, ctx.getCoordScale?.(win));
      ctx.checkStop();
      return ctx.host.ensureForegroundUnblocked(win.hwnd, point, o);
    },
    setKeepAwake: async (enabled = true) => {
      await guard();
      if (ctx.dryRun) return { ok: true, dryRun: true };
      requireHost('setKeepAwake');
      return ctx.host.setKeepAwake(Boolean(enabled));
    },
    setCoordReference: (refW, refH, opts = null) => (
      typeof ctx.setCoordReference === 'function' ? ctx.setCoordReference(refW, refH, opts || 0, 'script') : null
    ),
    getCoordSpace: () => (
      typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(ctx.captureCache || ctx.window) : { active: false, sx: 1, sy: 1 }
    ),
    toScreen: async (x, y) => {
      await guard();
      const nx = Number(x);
      const ny = Number(y);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        throw new NodeError('meo.window.toScreen 需要有效的数值坐标 x、y');
      }
      if (ctx.dryRun) {
        const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(ctx.window) : null;
        const mapped = (sc && sc.active) ? toPhysicalPoint(nx, ny, sc) : { x: Math.round(nx), y: Math.round(ny) };
        const clientX = Math.round(mapped.x);
        const clientY = Math.round(mapped.y);
        const windowX = Math.round(Number(ctx.window?.client_x || 0));
        const windowY = Math.round(Number(ctx.window?.client_y || 0));
        const clientWidth = Math.max(0, Math.round(Number(ctx.window?.client_width || 0)));
        const clientHeight = Math.max(0, Math.round(Number(ctx.window?.client_height || 0)));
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
          hwnd: Number(ctx.window?.hwnd || 0),
          dryRun: true,
        };
      }
      if (typeof ctx.resolveScreenPoint === 'function') {
        return ctx.resolveScreenPoint(nx, ny);
      }
      const win = typeof ctx.requireWindow === 'function' ? await ctx.requireWindow() : ctx.window;
      if (!win) throw new NodeError('找不到目标窗口，请先打开并绑定目标窗口');
      const sc = typeof ctx.getCoordScale === 'function' ? ctx.getCoordScale(win) : null;
      const mapped = (sc && sc.active) ? toPhysicalPoint(nx, ny, sc) : { x: Math.round(nx), y: Math.round(ny) };
      const clientX = Math.round(mapped.x);
      const clientY = Math.round(mapped.y);
      const windowX = Math.round(Number(win.client_x || 0));
      const windowY = Math.round(Number(win.client_y || 0));
      const clientWidth = Math.max(0, Math.round(Number(win.client_width || 0)));
      const clientHeight = Math.max(0, Math.round(Number(win.client_height || 0)));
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
        hwnd: Number(win.hwnd || 0),
      };
    },
  };
  sdk.nav = {
    dist2d,
    bearingDeg,
    angleDiffDeg,
    smoothRoutePoints,
    findLookaheadTarget,
    projectTarget,
    createSpatialDeduplicator,
    createCoverageLedger,
    createRecoveryPlanner,
    createNoGoField,
    optimizeRoute: (points, avoidZones = [], opts = {}) => optimizeRouteWithAvoidZones(points, avoidZones, opts),
    buildTerrainGrid: (opts = {}) => buildTerrainGrid(opts),
    createElevationSampler: (source, opts = {}) => createElevationSampler(source, opts),
    planFlatCoverageRoute: (opts = {}) => planFlatCoverageRoute(opts),
    evaluateRouteTerrain: (route, terrainGrid, opts = {}) => evaluateRouteTerrain(route, terrainGrid, opts),
    planTerrainPath: (opts = {}) => planTerrainPath(opts),
    pickCheapestAnchor: (opts = {}) => pickCheapestAnchor(opts),
    focusMapCoord: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      return focusMapCoord(sdk, { ...o, dryRun: Boolean(ctx.dryRun || o.dryRun) });
    },
    teleportToCoord: async (opts = {}) => {
      await guard();
      const o = (opts && typeof opts === 'object') ? opts : {};
      return teleportToCoord(sdk, { ...o, dryRun: Boolean(ctx.dryRun || o.dryRun) });
    },
    createActuator: (spec = {}) => createActuator(sdk, spec),
    followRoute: (points, opts = {}) => {
      const o = (opts && typeof opts === 'object') ? opts : {};
      const autoKey = o.calibrationKey || ctx.flow?.project || ctx.window?.title || 'default';
      return followRoute(sdk, points, { calibrationKey: autoKey, ...o });
    },
    calibrateTurnSensitivity: (opts = {}) => calibrateTurnSensitivity(sdk, opts),
    createOutlierFilter: (opts = {}) => createOutlierFilter(opts),
    extractMinimapHeading: (blobs = [], center = { x: 0, y: 0 }, opts = {}) => extractMinimapHeading(blobs, center, opts),
    analyzeGuideGrid: (grid = [], opts = {}) => analyzeGuideGrid(grid, opts),
    analyzeOdometryShift: (prevGrid = [], currGrid = [], opts = {}) => analyzeOdometryShift(prevGrid, currGrid, opts),
    resetGuideOdometry: (slot = null) => resetGuideOdometry(slot),
    traceGuidePath: (opts = {}) => traceGuidePath(sdk, opts),
    createPathSteerer: (opts = {}) => createPathSteerer(opts),
    createHeadingEstimator: (opts = {}) => createHeadingEstimator({ onWarn: (m) => sdk.log?.(m), ...opts }),
    ensureYawCalibration: (opts = {}) => {
      const autoKey = opts.key || opts.calibrationKey || ctx.flow?.project || ctx.window?.title || 'default';
      return ensureYawCalibration(sdk, { ...opts, key: autoKey });
    },
    probeYawProfile: (opts = {}) => probeYawProfile(sdk, opts),
    loadYawProfile: (key = '') => loadYawProfile(sdk, key || ctx.flow?.project || ctx.window?.title || 'default'),
    saveYawProfile: (key = '', data = {}) => saveYawProfile(sdk, key || ctx.flow?.project || ctx.window?.title || 'default', data),
    planMinimapPath: (opts = {}) => planMinimapPath(sdk, opts),
    planOnOccupancy: (layoutOpts = {}, results = {}, goal = {}, opts = {}) => {
      const layout = buildOccupancyRules(layoutOpts);
      const occ = occupancyFromResults(layout, results, opts);
      const plan = planFromOccupancy(layout, occ, goal, opts);
      if (opts.debugAscii) plan.ascii = renderOccupancyAscii(layout, occ, plan);
      return plan;
    },
    scanOpenCorridor: (opts = {}) => scanOpenCorridor(sdk, opts),
    followBeacon: (opts = {}) => {
      const autoKey = opts.calibrationKey || ctx.flow?.project || ctx.window?.title || 'default';
      return followBeacon(sdk, { calibrationKey: autoKey, ...opts });
    },
  };

  return { sdk, cleanup };
}

async function runScriptBody(ctx, code, { inputs = {}, props = {}, nodeId = null, allowedPorts = null, timeoutMs } = {}) {
  const check = validateUserCode(code, 'async');
  if (!check.ok) {
    throw new NodeError(`脚本语法错误${check.line ? ` (第 ${check.line} 行)` : ''}：${check.error}`);
  }
  try {
    const { runScriptWorker } = require('./script-host');
    const ret = await runScriptWorker(ctx, code, { inputs, props, nodeId, timeoutMs });

    let port = 'then';
    let outputs = { result: null, data: null };
    if (typeof ret === 'boolean') {
      port = ret ? 'true' : 'false';
      outputs = { result: ret, data: null };
    } else if (ret && typeof ret === 'object' && ('port' in ret || 'outputs' in ret)) {
      port = text(ret.port, 'then');
      outputs = (ret.outputs && typeof ret.outputs === 'object')
        ? ret.outputs
        : { result: ret.result ?? null, data: ret.data ?? null };
    } else if (ret !== undefined) {
      outputs = { result: ret, data: (ret && typeof ret === 'object') ? ret : null };
    }
    if (Array.isArray(allowedPorts) && allowedPorts.length && !allowedPorts.includes(port)) {
      port = allowedPorts[0];
    }
    return { port, outputs };
  } catch (e) {
    if (isStopError(e) || e instanceof NodeError) throw e;
    throw new NodeError(`脚本执行出错：${e.message || String(e)}`);
  }
}

module.exports = {
  DEFAULT_SCRIPT_TEMPLATE,
  DEFAULT_FLOW_SCRIPT_TEMPLATE,
  validateUserCode,
  createMeoSdk,
  runScriptBody,
};
