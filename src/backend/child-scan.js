'use strict';

const wh = require('../engine/winhelper');
const { captureSource } = require('../engine/capture-source');
const { createScanScope } = require('../engine/scan-scope');

// A child HWND has meaning only inside its source desktop. Prefer processing
// there so the cursor and pixels belong to the same scan without transporting a PNG.
async function scanChild({ run, bridge, params, host }) {
  const { hwnd, checks = [] } = params;
  if (!(Number(hwnd) > 0)) throw new Error('子会话画面检测缺少目标窗口句柄');
  const needsLocal = checks.some(c => c.kind === 'diff' || c.kind.startsWith('audio_'));
  if (params.ephemeral !== false && bridge.scan && !needsLocal) {
    run.childScanScope ||= createScanScope({ call: (_method, opts) => bridge.resetScan(opts) });
    const mode = !params.mode || ['auto', 'background'].includes(params.mode) ? 'fast_screen' : params.mode;
    const res = await bridge.scan(run.childScanScope.stamp({ ...params, mode }, 'child:' + hwnd));
    if (!res?.results || res.ok === false) throw new Error(res?.error || '子会话未返回检测结果');
    return { ...res, source: 'child_session' };
  }
  const cursor = {};
  const local = checks.filter(c => c.kind !== 'cursor_state');
  for (const c of checks) {
    if (c.kind !== 'cursor_state') continue;
    if (!bridge.cursorState) throw new Error('子会话无法验证前景状态');
    const state = await bridge.cursorState({ ...c, hwnd });
    if (typeof state?.isForeground !== 'boolean') throw new Error('子会话前景信号缺失');
    cursor[c.id] = state;
  }
  const cap = await bridge.capture({ hwnd, mode: params.mode || 'auto', region: params.region || '' });
  if (!cap?.captureId) throw new Error('子会话导入截图失败');
  let retained = false;
  try {
    const out = await host.scan({ ...params, checks: local, captureId: cap.captureId, hwnd: 0, region: '', childTarget: hwnd });
    retained = params.ephemeral === false;
    return { ...out, ...captureSource(cap), results: { ...out.results, ...cursor }, captureId: retained ? cap.captureId : 0, source: 'child_session' };
  } finally {
    if (!retained && wh.isRunning()) await wh.call('release_capture', { captureId: cap.captureId }, 3000);
  }
}

module.exports = { scanChild };
