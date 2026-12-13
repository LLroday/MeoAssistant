'use strict';

/**
 * GAP-82 / DEBT-07: Safe Window Resolution & Disambiguation for MCP / CLI Probes.
 * Prevents short substring queries (e.g. a 2-char app title) from accidentally hijacking
 * MeoAssistant itself or IDE / terminal windows whose titles mention the same project name.
 */

const EXCLUDED_HOST_PROCESSES = new Set([
  'code', 'code.exe',
  'cursor', 'cursor.exe',
  'windsurf', 'windsurf.exe',
  'antigravity', 'antigravity.exe',
  'devenv', 'devenv.exe',
  'idea64', 'idea64.exe',
  'webstorm64', 'webstorm64.exe',
  'pycharm64', 'pycharm64.exe',
  'rider64', 'rider64.exe',
  'goland64', 'goland64.exe',
  'windowsterminal', 'windowsterminal.exe',
  'powershell', 'powershell.exe',
  'pwsh', 'pwsh.exe',
  'cmd', 'cmd.exe',
  'conhost', 'conhost.exe',
]);

const SELF_TITLE_RE = /妙妙助手|meo-?assistant/i;
const IDE_TITLE_RE = /visual studio code|\bvscode\b|\bcursor\b|\bwindsurf\b|\bantigravity\b|intellij idea|webstorm|pycharm|windows powershell|命令提示符/i;

function normalizeProcessName(raw) {
  return String(raw || '').trim().toLowerCase();
}

function isExcludedHostWindow(win, opts = {}) {
  if (!win || typeof win !== 'object') return false;
  if (opts.allowIdeWindows === true) return false;
  // Explicit hwnd / process_name / class_name bypasses generic IDE exclusion if caller intentionally targets it
  if (Number(opts.hwnd || 0) > 0) return false;
  const reqProc = normalizeProcessName(opts.process_name || opts.processName);
  const proc = normalizeProcessName(win.process_name || win.processName);
  if (reqProc && proc && (proc === reqProc || proc === `${reqProc}.exe` || `${proc}.exe` === reqProc)) {
    return false;
  }
  const title = String(win.title || '').trim();
  const reqTitle = String(opts.title || opts.window_title || '').trim();
  if (Number(win.pid || 0) > 0 && Number(win.pid) === process.pid) return true;
  if (SELF_TITLE_RE.test(title) && !SELF_TITLE_RE.test(reqTitle)) return true;
  if (proc && EXCLUDED_HOST_PROCESSES.has(proc)) return true;
  if (IDE_TITLE_RE.test(title) && !IDE_TITLE_RE.test(reqTitle)) return true;
  return false;
}

function matchesWindowQuery(win, query = {}) {
  if (!win || !win.hwnd) return false;
  const reqHwnd = Number(query.hwnd || 0) || 0;
  if (reqHwnd > 0 && Number(win.hwnd) !== reqHwnd) return false;

  const reqClass = String(query.class_name || query.className || '').trim().toLowerCase();
  if (reqClass) {
    const cls = String(win.class_name || win.className || '').trim().toLowerCase();
    if (!cls || cls !== reqClass) return false;
  }

  const reqProc = normalizeProcessName(query.process_name || query.processName);
  if (reqProc) {
    const proc = normalizeProcessName(win.process_name || win.processName);
    if (!proc || !(proc === reqProc || proc === `${reqProc}.exe` || `${proc}.exe` === reqProc)) return false;
  }

  const reqTitle = String(query.title || query.window_title || '').trim();
  if (reqTitle) {
    const t = String(win.title || '').trim();
    if (query.exact_title === true || query.exactTitle === true) {
      if (t.toLowerCase() !== reqTitle.toLowerCase()) return false;
    } else if (!t.toLowerCase().includes(reqTitle.toLowerCase())) {
      return false;
    }
  }
  return true;
}

function unwrapWindow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.hwnd) return raw;
  if (raw.found && raw.window && raw.window.hwnd) return raw.window;
  if (raw.window && raw.window.hwnd) return raw.window;
  return null;
}

/**
 * Resolve a target window for MCP/CLI probes while refusing accidental self/IDE hijacks.
 */
async function resolveProbeWindow({
  mode = 'local',
  bridge = null,
  winhelper = null,
  query = {},
  allowIdeWindows = false,
} = {}) {
  const q = {
    title: String(query.title || query.window_title || '').trim(),
    ...(query.class_name || query.className ? { class_name: String(query.class_name || query.className).trim() } : {}),
    ...(query.process_name || query.processName ? { process_name: String(query.process_name || query.processName).trim() } : {}),
    ...(Number(query.hwnd || 0) > 0 ? { hwnd: Number(query.hwnd) } : {}),
    ...(query.exact_title || query.exactTitle ? { exact_title: true } : {}),
  };
  const hasFilter = Boolean(q.title || q.class_name || q.process_name || q.hwnd);
  if (!hasFilter) return { found: false, window: null, excludedMatch: null };

  const callFind = async () => {
    if (mode === 'child_session' && bridge) {
      return unwrapWindow(await bridge.findWindow(q).catch(() => null));
    }
    if (winhelper) {
      return unwrapWindow(await winhelper.call('find_window', q, 10000).catch(() => null));
    }
    return null;
  };

  const callList = async () => {
    if (mode === 'child_session' && bridge && typeof bridge.listWindows === 'function') {
      const res = await bridge.listWindows().catch(() => []);
      return Array.isArray(res) ? res : (Array.isArray(res?.windows) ? res.windows : []);
    }
    if (winhelper) {
      const res = await winhelper.call('list_windows', {}, 10000).catch(() => []);
      return Array.isArray(res) ? res : (Array.isArray(res?.windows) ? res.windows : []);
    }
    return [];
  };

  const first = await callFind();
  if (first && !isExcludedHostWindow(first, { ...q, allowIdeWindows })) {
    return { found: true, window: first, excludedMatch: null };
  }

  // Initial hit was either null or an excluded IDE/MeoAssistant window -> scan full window list for genuine target
  const all = await callList();
  const candidates = all.filter((w) => matchesWindowQuery(w, q) && !isExcludedHostWindow(w, { ...q, allowIdeWindows }));
  if (candidates.length > 0) {
    // Prefer exact trimmed title match, then largest client area
    const reqLower = q.title.toLowerCase();
    candidates.sort((a, b) => {
      const aExact = reqLower && String(a.title || '').trim().toLowerCase() === reqLower ? 1 : 0;
      const bExact = reqLower && String(b.title || '').trim().toLowerCase() === reqLower ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aArea = Number(a.client_width || a.width || 0) * Number(a.client_height || a.height || 0);
      const bArea = Number(b.client_width || b.width || 0) * Number(b.client_height || b.height || 0);
      return bArea - aArea;
    });
    return { found: true, window: candidates[0], excludedMatch: first || null };
  }

  return {
    found: false,
    window: null,
    excludedMatch: first || null,
    error: first
      ? `未找到目标窗口「${q.title || q.class_name || q.process_name}」（已自动跳过 IDE/自身宿主窗口「${first.title}」[${first.process_name || 'unknown'}]，防止误截或误操作；如确需操作该窗口请显式传 allow_ide_windows=true 或精确 process_name）`
      : (q.title
        ? `未找到标题包含「${q.title}」的匹配窗口（class_name=${q.class_name || '-'}, process_name=${q.process_name || '-'}）`
        : `未找到匹配窗口（class_name=${q.class_name || '-'}, process_name=${q.process_name || '-'}）`),
  };
}

module.exports = {
  EXCLUDED_HOST_PROCESSES,
  isExcludedHostWindow,
  matchesWindowQuery,
  resolveProbeWindow,
};
