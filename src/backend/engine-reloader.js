'use strict';

const path = require('node:path');

// Stateful native/IPC process singletons whose require.cache entries MUST stay alive during JS hot-reload
// so elevated WinHelper / VisionPro / OCR / CDP worker child processes are never orphaned or restarted unnecessarily.
const PRESERVED_RELATIVE_PATHS = new Set([
  'src/engine/winhelper.js',
  'src/engine/vision-backend.js',
  'src/engine/ocr.js',
  'src/engine/cdp.js',
]);

function normalizeSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

/**
 * Hot-reloads all pure-JS engine & shared modules (`src/engine/*`, `src/shared/*`, excluding
 * stateful worker singletons) inside the currently running MeoAssistant backend process in ~15ms,
 * preserving the elevated process token and warm native helpers with zero UAC prompts.
 */
function hotReloadEngine({ runner = null, rootDir = '', onRestartRequest = null, fullRestart = false } = {}) {
  const t0 = Date.now();
  const active = runner && typeof runner.activeRuns === 'function' ? runner.activeRuns() : [];
  if (active.length > 0) {
    return {
      ok: false,
      status_code: 409,
      error: `当前有 ${active.length} 个任务流正在运行，请先停止后再重载引擎（active: ${active.map((r) => r.run_id).join(', ')}）`,
    };
  }

  if (fullRestart) {
    if (typeof onRestartRequest !== 'function') {
      return {
        ok: false,
        status_code: 400,
        error: '当前运行模式不支持整进程重启（仅桌面端可用），请使用默认热重载模式 full_restart=false',
      };
    }
    setTimeout(() => {
      onRestartRequest();
    }, 80);
    return {
      ok: true,
      mode: 'full_restart',
      restarting: true,
      elapsed_ms: Date.now() - t0,
      note: '已触发桌面端无感自重启（自动继承当前管理员权限令牌，无需重新点击 UAC），预计 2~3 秒恢复服务。',
    };
  }

  const baseRoot = normalizeSlashes(path.resolve(rootDir || path.resolve(__dirname, '../..'))).replace(/\/+$/, '');
  const enginePrefix = `${baseRoot}/src/engine/`;
  const sharedPrefix = `${baseRoot}/src/shared/`;
  const preservedAbs = new Set(
    [...PRESERVED_RELATIVE_PATHS].map((rel) => `${baseRoot}/${rel}`.toLowerCase()),
  );

  const evicted = [];
  for (const key of Object.keys(require.cache)) {
    const norm = normalizeSlashes(key);
    const normLower = norm.toLowerCase();
    const inScope = normLower.startsWith(enginePrefix.toLowerCase())
      || normLower.startsWith(sharedPrefix.toLowerCase());
    if (!inScope) continue;
    if (preservedAbs.has(normLower)) continue;
    delete require.cache[key];
    evicted.push(norm.slice(baseRoot.length + 1));
  }

  // Eagerly re-require core entrypoints so syntax/runtime load errors fail loud immediately!
  try {
    require('../engine/executor');
    require('../shared/validation');
    require('../shared/sdk-registry');
  } catch (e) {
    return {
      ok: false,
      status_code: 500,
      mode: 'hot_reload',
      reloaded_count: evicted.length,
      error: `热重载后模块加载失败：${e.message || e}`,
      stack: String(e.stack || '').split('\n').slice(0, 6).join('\n'),
    };
  }

  evicted.sort();
  return {
    ok: true,
    mode: 'hot_reload',
    reloaded_count: evicted.length,
    reloaded_modules: evicted,
    elapsed_ms: Date.now() - t0,
    note: `已在当前进程热重载 ${evicted.length} 个引擎/共享模块（保留管理员权限与原生 WinHelper 通道，零 UAC 弹窗）。`,
  };
}

module.exports = {
  hotReloadEngine,
  PRESERVED_RELATIVE_PATHS,
};
