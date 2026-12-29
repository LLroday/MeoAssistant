'use strict';

const { clickRouteError } = require('../shared/input-contract');

// Shared by the flow host and the single-action probes. Never retry a dispatch:
// a timeout, old helper or missing reply can follow an actual button-down.
function clickReceipt(res, activate, hwnd) {
  if (!res || res.ok !== true || res.posted === false) {
    throw new Error(res?.error || '未收到可靠的后台点击投递回执，请核实目标状态，勿补点');
  }
  if (res.posted !== true) {
    return { ...res, posted: null, effect: 'unverified', warning: '当前助手未核实消息投递，请升级原生助手并核对目标状态，勿补点' };
  }
  if (res.activate !== activate || res.mode !== 'background_msg' || res.rootHwnd !== hwnd || !(res.targetHwnd > 0)) {
    throw new Error('后台点击回执与目标、通道或激活设置不符，请核对目标状态，勿补点');
  }
  return { ...res, effect: 'unverified' };
}

async function postBackgroundClick(winhelper, bridge, hwnd, x, y, button, double, hold, opts = {}) {
  const options = { activate: opts?.activate ?? true };
  if (opts?.hoverSteps) options.hoverSteps = opts.hoverSteps;
  if (opts?.fast) options.fast = true;
  if (opts?.settleMs >= 0) options.settleMs = opts.settleMs;
  if (opts?.doubleGapMs > 0) options.doubleGapMs = opts.doubleGapMs;
  const res = bridge
    ? await bridge.bgClick(hwnd, x, y, button, double, hold, options)
    : await winhelper.call('bg_click', { hwnd, x, y, button, double, hold, ...options });
  return clickReceipt(res, options.activate, hwnd);
}

function probeClickRoute(opts, action, executionMode) {
  const mode = opts.input_mode !== undefined ? opts.input_mode : (opts.inputMode !== undefined ? opts.inputMode : 'foreground');
  if (action === 'click' && [opts.execution_mode, opts.executionMode].some(value => value !== undefined && String(value).trim().toLowerCase() !== executionMode)) {
    return { error: '点击探针执行环境无效或冲突' };
  }
  if (opts.mode !== undefined || (opts.input_mode !== undefined && opts.inputMode !== undefined && opts.inputMode !== opts.input_mode)) {
    return { error: '探针请用 input_mode 指定唯一输入通道' };
  }
  if (mode === 'foreground' && opts.activate === undefined) return { background: false };
  if (mode !== 'background_msg' || executionMode !== 'local' || action !== 'click') {
    return { error: '探针后台点击要求 execution_mode=local、input_mode=background_msg、action=click' };
  }
  const error = clickRouteError(mode, opts.activate);
  if (error) return { error };
  if (opts.focus || opts.allow_screen) return { error: '后台点击不允许主动聚焦或回退到屏幕坐标' };
  if (!Number.isFinite(opts.x) || !Number.isFinite(opts.y)) return { error: '后台点击必须给定数值 x 和 y' };
  return { background: true };
}

function probeClickTargetError(win, x, y, requestedHwnd) {
  if (!win?.hwnd || (requestedHwnd && Number(requestedHwnd) !== Number(win.hwnd))) return '后台点击必须绑定明确的目标窗口';
  if (!(x >= 0 && y >= 0 && x < win.client_width && y < win.client_height)) return '后台点击坐标超出目标客户区';
  return '';
}

module.exports = { clickReceipt, postBackgroundClick, probeClickRoute, probeClickTargetError };
