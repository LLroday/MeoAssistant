'use strict';

const cdp = require('../engine/cdp');
const wh = require('../engine/winhelper');
const { StopRun, NodeError } = require('../engine/primitives');
const { currentStep, isCancelled } = require('../engine/step-scope');

async function readPageCursor(session, checks, frame) {
  const results = {};
  if (!checks.length) return results;
  if (checks.some(c => c.expectHash || c.expectShowing != null)) {
    throw new NodeError('CDP 页面没有系统光标外观信号，请改用 expectPointerLocked');
  }
  const { result } = await session.send('Runtime.evaluate', {
    expression: 'Boolean(document.pointerLockElement)', returnByValue: true,
  }, 3000);
  if (typeof result?.value !== 'boolean') throw new NodeError('CDP 页面未返回指针锁定状态');
  for (const check of checks) {
    const matched = check.expectPointerLocked == null || check.expectPointerLocked === result.value;
    results[check.id] = {
      found: matched, matched, pointerLocked: result.value, source: 'cdp', targetVerified: true,
      targetId: session.target.id, frameId: frame.id, loaderId: frame.loaderId,
    };
  }
  return results;
}

function createCdpHost({ run, admission, trackRunCapture, recordCaptureTiming }) {
  function operate(cfg, fn) {
    const step = currentStep();
    const check = () => {
      if (run.runtime?.abort || run.ownsResources === false && !run.record.dry_run) throw new StopRun();
      if (isCancelled(step)) throw new NodeError('原步骤已取消，拒绝发送 CDP 请求');
    };
    return cdp.guarded({ check, sleep: seconds => run.runtime.sleep(seconds, check) }, async () => {
      check();
      const endpoint = cdp.normalizeEndpoint(cfg.endpoint);
      if (run.cdpEndpoint && run.cdpEndpoint !== endpoint) throw new NodeError('运行中不能切换 CDP 端点');
      const sess = await cdp.getSession(endpoint, cfg.target, run.cdpTarget || null);
      check();
      const expected = run.cdpTarget?.id || sess.target?.id;
      await sess.verifyTarget(expected);
      check();
      if (run.cdpTarget && sess.target.id !== run.cdpTarget.id) throw new NodeError('CDP 页面目标已更换');
      const key = 'cdp:' + endpoint + ':' + expected;
      if (!run.record.dry_run) {
        admission.checkOwnership({ resourceKey: key, label: sess.target.title || expected }, run);
        run.cdpResourceKey = key;
      }
      run.cdpEndpoint = endpoint;
      run.cdpTarget = sess.target;
      return fn(sess, check);
    });
  }

  async function confirmFrame(session, frame) {
    const current = await session.frameIdentity();
    if (!frame?.id || !frame.loaderId || current.id !== frame.id || current.loaderId !== frame.loaderId) {
      throw new NodeError('CDP 页面帧已过期，请重新采样');
    }
  }

  function dispatch(cfg, fn) {
    const observed = run.cdpFrame;
    return operate(cfg, async (session, check) => {
      if (observed) await confirmFrame(session, observed);
      check();
      return fn(session);
    });
  }

  async function capture(session, check, retain, opts = {}) {
    const started = Date.now();
    const useScreencast = String(opts?.mode || '').toLowerCase() === 'screencast' || session.screencastActive;
    if (useScreencast && !session.screencastActive) {
      await session.startScreencast(opts);
      run.runtime?.registerRunEndHook?.(`cdp_screencast:${session.wsUrl}`, async () => {
        await session.stopScreencast().catch(() => {});
        return { ok: true };
      }, '停止 CDP Screencast');
    }
    const shot = useScreencast ? await session.verifiedScreencastCapture(opts) : await session.verifiedCapture();
    check();
    if (!shot?.data || shot.target?.id !== run.cdpTarget.id) throw new NodeError('CDP 返回了无效截图或错误页面');
    const imp = await wh.call('import_capture', { data: shot.data }, 30000);
    try {
      check();
      if (!(imp?.captureId > 0 && imp.width > 0 && imp.height > 0)) throw new NodeError('CDP 导入帧失败');
      const title = shot.target.title || '';
      if (title) {
        run.stats.last_window_title = title;
        run.record.target_window = title;
      }
      run.cdpFrame = shot.frame;
      if (retain) trackRunCapture(run, imp.captureId);
      recordCaptureTiming(run, Date.now() - started);
      return {
        captureId: imp.captureId, width: imp.width, height: imp.height,
        client_width: imp.width, client_height: imp.height, title, cdp: true,
        targetId: run.cdpTarget.id, frame: shot.frame,
      };
    } catch (e) {
      if (imp?.captureId && wh.isRunning()) await wh.call('release_capture', { captureId: imp.captureId }, 3000).catch(() => {});
      throw e;
    }
  }

  return {
    cdpCapture: (cfg, opts = {}) => operate(cfg, (session, check) => capture(session, check, true, opts)),
    cdpScreencastStart: (cfg, opts = {}) => operate(cfg, async (session) => {
      const res = await session.startScreencast(opts);
      run.runtime?.registerRunEndHook?.(`cdp_screencast:${session.wsUrl}`, async () => {
        await session.stopScreencast().catch(() => {});
        return { ok: true };
      }, '停止 CDP Screencast');
      return res;
    }),
    cdpScreencastStop: (cfg) => operate(cfg, (session) => session.stopScreencast()),
    cdpCursorState: (cfg, opts = {}) => operate(cfg, async (session, check) => {
      const frame = await session.frameIdentity();
      const { cursor } = await readPageCursor(session, [{ ...opts, id: 'cursor' }], frame);
      await confirmFrame(session, frame);
      check();
      run.cdpFrame = frame;
      return cursor;
    }),
    async cdpScan(cfg, params = {}) {
      return operate(cfg, async (session, check) => {
        const reuseId = Number(params.captureId || 0);
        const cap = reuseId > 0
          ? { captureId: reuseId, frame: run.cdpFrame || await session.frameIdentity(), width: 0, height: 0 }
          : await capture(session, check, params.ephemeral === false, { mode: params.mode });
        try {
          const cursorChecks = params.checks.filter(c => c.kind === 'cursor_state');
          const checks = params.checks.filter(c => c.kind !== 'cursor_state');
          const out = checks.length ? await this.scan({ ...params, checks, captureId: cap.captureId, hwnd: 0 })
            : { results: {}, width: cap.width, height: cap.height, captureId: cap.captureId };
          const cursor = await readPageCursor(session, cursorChecks, cap.frame);
          if (reuseId <= 0 || cursorChecks.length > 0) await confirmFrame(session, cap.frame);
          check();
          const outCapId = reuseId > 0 ? reuseId : (params.ephemeral === false ? cap.captureId : 0);
          return { ...out, captureId: outCapId, results: { ...out.results, ...cursor } };
        } finally {
          if (reuseId <= 0 && params.ephemeral !== false && wh.isRunning()) {
            await wh.call('release_capture', { captureId: cap.captureId }, 3000);
          }
        }
      });
    },
    cdpClick: (cfg, ...args) => dispatch(cfg, session => session.click(...args)),
    cdpMove: (cfg, ...args) => dispatch(cfg, session => session.move(...args)),
    cdpDrag: (cfg, ...args) => dispatch(cfg, session => session.drag(...args)),
    cdpScroll: (cfg, ...args) => dispatch(cfg, session => session.scroll(...args)),
    cdpKey: (cfg, key, mode, hold, times, bindRelease) => dispatch(cfg, session => {
      bindRelease?.(() => session.key(key, 'up', 0, 1));
      return session.key(key, mode, hold, times);
    }),
    cdpCombo: (cfg, ...args) => dispatch(cfg, session => session.combo(...args)),
    cdpText: (cfg, ...args) => dispatch(cfg, session => session.typeText(...args)),
  };
}

module.exports = { createCdpHost };
