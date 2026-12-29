'use strict';

const inputModes = Object.freeze(['', 'foreground', 'background_msg', 'cdp']);
const deviceBackends = Object.freeze(['auto', 'win32', 'bitblt', 'wgc', 'wgc_hdr', 'mock', 'adb', 'browser', 'child_session']);

// Only a local PostMessage route may promise to omit the activation messages.
// Resolve inheritance at dispatch time, before claiming the physical mouse.
function clickRouteError(mode, activate) {
  if (activate !== undefined && typeof activate !== 'boolean') return 'activate 必须是布尔值 true 或 false';
  if (mode !== undefined && mode !== 'inherit' && !inputModes.includes(mode)) return '未知点击通道，请使用 inherit / foreground / background_msg / cdp';
  if (activate === false && mode && mode !== 'inherit' && mode !== 'background_msg') {
    return 'activate:false 仅支持本机 background_msg，拒绝切换到其他输入通道';
  }
  return '';
}

// Older scripts use the blueprint spelling or the flow settings spelling.
// Never let precedence hide a typo or an explicit conflicting route.
function resolveClickRoute({ mode, inputMode, input_mode, activate }) {
  let selected;
  for (const value of [mode, inputMode, input_mode]) {
    if (value === undefined) continue;
    const error = clickRouteError(value, undefined);
    if (error) return { error };
    const normalized = value || 'inherit';
    if (selected !== undefined && selected !== normalized) return { error: 'mode、inputMode、input_mode 存在冲突，请指定同一点击通道' };
    selected = normalized;
  }
  return { mode: selected || 'inherit', error: clickRouteError(selected, activate) };
}

module.exports = { inputModes, deviceBackends, clickRouteError, resolveClickRoute };
