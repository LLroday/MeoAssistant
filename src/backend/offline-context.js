'use strict';

const { ExecContext, Executor, RunRuntime } = require('../engine/executor');
const { createPerceptionHost } = require('./perception-host');
const { STATIC_SCAN_KINDS } = require('../shared/scan-contract');
const { updateCoordinates } = require('../shared/target-coordinates');
const wh = require('../engine/winhelper');

function coordinates(sample = {}, base = {}) {
  const target = { ...base };
  updateCoordinates(target, {
    ...sample, reference_width: sample.reference_width ?? sample.referenceWidth,
    reference_height: sample.reference_height ?? sample.referenceHeight,
  });
  return target;
}

function createOfflineContext({ storage, configStore, flow, frame, opts, logs = [] }) {
  const target = coordinates(opts, flow?.target);
  const model = { id: 'offline', project: 'global', settings: {}, ...flow, target };
  const win = frame ? {
    title: 'offline', hwnd: 0, client_width: frame.width, client_height: frame.height,
    width: frame.width, height: frame.height,
  } : null;
  const capture = () => {
    if (!frame?.captureId) throw new Error('[只读沙盒] 未绑定离线截图');
    return { ...win, captureId: frame.captureId };
  };
  const host = {
    ...createPerceptionHost({ storage, configStore, fixed: frame || null }),
    emit(event) {
      if (event.type === 'log' && logs.length < 100) logs.push({
        level: String(event.level || 'info'), message: String(event.message || '').slice(0, 600),
      });
    },
    async scan({ checks, region = '' }) {
      // buildScanChecks has already resolved names to native image bytes. Do not
      // re-interpret the payload as user input. scanFrame validates the reply.
      const unsupported = checks.find(c => !STATIC_SCAN_KINDS.includes(c.kind));
      if (unsupported) throw new Error(unsupported.id + ' 静态单帧不支持 ' + unsupported.kind);
      return wh.call('scan', { captureId: capture().captureId, checks, region, ephemeral: true }, 20000);
    },
  };
  const runtime = new RunRuntime({ runId: 'offline', flow: model, host, dryRun: true, settings: {}, inputMode: 'foreground' });
  const ctx = new ExecContext(new Executor(runtime, host), model, win);
  ctx.capture = ctx.captureFull = async () => capture();
  ctx.resolveWindow = ctx.requireWindow = async () => win;
  ctx.effectiveInputMode = () => 'foreground';
  const deny = () => { throw new Error('[只读沙盒] 禁止操控外部目标或写入数据'); };
  for (const method of ['saveCapture', 'focusTarget', 'withSession', 'runSubflow', 'dispatchClick', 'dispatchKey',
    'dispatchCombo', 'dispatchText', 'dispatchScroll', 'dispatchMouseButton', 'dispatchDrag', 'dispatchMove', 'dispatchMoveRelative']) {
    ctx[method] = deny;
  }
  return ctx;
}

module.exports = { createOfflineContext, coordinates };
