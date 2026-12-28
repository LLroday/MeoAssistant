'use strict';

const { execFile } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const { windowsPowerShellEnv } = require('../shared/program-environment');
const wh = require('../engine/winhelper');
const { isStopError, StopRun } = require('../engine/primitives');

const execute = promisify(execFile);
const bounds = ['client_x', 'client_y', 'client_width', 'client_height'];
let active = 0;

async function readControlTree(hwnd, pid, limit, signal) {
  if (process.platform !== 'win32') throw new Error('控件识别仅支持本机 Windows');
  const program = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const source = readFileSync(path.join(__dirname, 'ui-automation-reader.ps1'), 'utf8');
  // The script is constant, including in packaged builds. The provider can
  // block synchronously, so place it in a disposable process with a deadline.
  const { stdout } = await execute(program, ['-NoProfile', '-NonInteractive', '-MTA', '-Command', source], {
    timeout: 5500, signal, windowsHide: true, maxBuffer: 256 * 1024, encoding: 'utf8',
    env: { ...windowsPowerShellEnv(), MEO_UIA_HWND: String(hwnd), MEO_UIA_PID: String(pid), MEO_UIA_LIMIT: String(limit) },
  });
  return JSON.parse(stdout);
}

function toClientControl(c, win) {
  if (![c.left, c.top, c.width, c.height].every(Number.isFinite) || c.width < 1 || c.height < 1) return null;
  const left = Math.round(c.left - win.client_x), top = Math.round(c.top - win.client_y);
  const width = Math.round(c.width), height = Math.round(c.height);
  if (left < 0 || top < 0 || left + width > win.client_width || top + height > win.client_height) return null;
  return {
    automationId: c.automationId || '', name: c.name || '', controlType: c.controlType,
    source: c.buttonClass ? 'winforms_button_class' : 'uia',
    x: left + Math.floor(width / 2), y: top + Math.floor(height / 2), width, height,
  };
}

async function inspectUiControls(args, { signal, readTree = readControlTree } = {}) {
  const { hwnd, process_id: pid, max_results: limit = 50 } = args || {};
  if (!Number.isSafeInteger(hwnd) || hwnd < 1 || (pid !== undefined && (!Number.isSafeInteger(pid) || pid < 1))) {
    throw new Error('必须明确指定有效 hwnd，process_id 可选且须为正整数');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('max_results 应为 1–100 的整数');
  if (active >= 2) throw new Error('控件探针繁忙，请稍后重试');
  active++;
  try {
    signal?.throwIfAborted();
    const win = await wh.call('window_info', { hwnd }, 2500);
    if (win?.hwnd !== hwnd || !(win.pid > 0) || (pid !== undefined && win.pid !== pid)) throw new Error('目标窗口已失效或进程不匹配');
    if (win.minimized || win.uipi_blocked || !bounds.every(k => Number.isFinite(win[k])) || win.client_width <= 0 || win.client_height <= 0) {
      throw new Error('目标窗口已最小化、权限不足或客户区无效');
    }
    let tree;
    try {
      tree = await readTree(hwnd, win.pid, limit, signal);
    } catch (e) {
      if (isStopError(e)) throw e;
      if (signal?.aborted) throw new StopRun('stopped', '已取消控件探测');
      throw new Error(e.killed ? '控件树读取超时，已终止探针' : '无法读取控件树，请检查窗口、权限与 UI Automation 支持');
    }
    signal?.throwIfAborted();
    const after = await wh.call('window_info', { hwnd }, 2500);
    if (!after || after.minimized || after.uipi_blocked || ['hwnd', 'pid', ...bounds].some(k => after[k] !== win[k])) {
      throw new Error('探测期间窗口移动、尺寸或进程发生变化，请重新识别');
    }
    if (!Array.isArray(tree?.controls) || tree.controls.length > limit || typeof tree.truncated !== 'boolean') {
      throw new Error('控件探针返回了无效结果');
    }
    const controls = tree.controls.map(c => toClientControl(c, win)).filter(Boolean);
    return {
      ok: true, hwnd, process_id: win.pid, width: win.client_width, height: win.client_height,
      truncated: tree.truncated, visited: tree.visited, controls,
    };
  } catch (e) {
    if (isStopError(e)) throw e;
    if (signal?.aborted) throw new StopRun('stopped', '已取消控件探测');
    throw e;
  } finally {
    active--;
  }
}

module.exports = { inspectUiControls, toClientControl };
