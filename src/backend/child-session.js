'use strict';

/**
 * Game-agnostic Windows Child Session (Local RDP Isolated Virtual Desktop) Subsystem.
 *
 * Responsibility (Single Responsibility):
 *  - Manages the native Windows Child Session host (`native/meo-childsession-host.exe`):
 *      1) Environment diagnostics (`checkEnvironment`), elevated one-click repair (`repairEnvironment`),
 *         blank-password remote-login security toggle (`setBlankPasswordPolicy`), and closing stale sessions.
 *      2) Local loopback RDP session lifecycle (`connect`, `disconnect`, `setPreview`) with offscreen
 *         anti-blackscreen compositing and on-demand preview window.
 *  - Provides authenticated localhost HTTP+JSON IPC agent bridge (`createChildSessionAgentServer` & `createBridge`)
 *    that transparently proxies WinHelper window/capture/input/clipboard RPCs into the isolated child session,
 *    with an automatic held-key safety watchdog on disconnect/timeout.
 */

const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync, execFile } = require('node:child_process');
const { runProgramCommand } = require('../engine/program');
const { captureSource } = require('../engine/capture-source');
const { windowsPowerShellEnv } = require('../shared/program-environment');
const winhelper = require('../engine/winhelper');
const { terminateChildProcess } = require('../engine/process-exit');

const VALID_RESOLUTIONS = ['1920x1080', '1600x900', '1280x720', '2560x1440'];
const VALID_FPS = [30, 60];

const VALID_IDLE_POLICIES = ['keep', 'close_apps', 'logoff'];

const DEFAULT_CHILD_SESSION_CONFIG = {
  enabled: false,
  host: '127.0.0.1',
  port: 39642,
  token: '',
  resolution: '1920x1080',
  fps: 30,
  watchdogTimeoutMs: 2500,
  elevate: true,
  showPreviewOnConnect: false,
  cleanStartup: true,
  guardLogonTasks: true,
  guardAdminStartup: false,
  excludedStartupItems: [],
  autoConnectOnRun: true,
  idlePolicy: 'logoff',
  idleTimeoutSec: 300,
  logoffOnAppExit: true,
  logoffOnDisconnect: false,
  autoDismissSystemPopups: true,
  suppressCrossDevicePopup: true,
  closeApps: ['CrossDeviceResume.exe'],
};

function parseResolution(raw = '1920x1080') {
  const m = String(raw || '').trim().match(/^(\d{3,4})\s*[xX×]\s*(\d{3,4})$/);
  if (!m) return { width: 1920, height: 1080, text: '1920x1080' };
  const width = Math.max(800, Math.min(3840, Number(m[1]) || 1920));
  const height = Math.max(600, Math.min(2160, Number(m[2]) || 1080));
  return { width, height, text: `${width}x${height}` };
}

function sanitizeChildConfig(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const res = parseResolution(r.resolution || DEFAULT_CHILD_SESSION_CONFIG.resolution);
  const fpsNum = Number(r.fps);
  const fps = fpsNum >= 60 ? 60 : 30;
  return {
    enabled: Boolean(r.enabled),
    host: String(r.host || '127.0.0.1').trim() || '127.0.0.1',
    port: Math.max(1024, Math.min(65535, Math.round(Number(r.port || 39642)))),
    token: typeof r.token === 'string' ? r.token.trim() : '',
    resolution: res.text,
    fps,
    watchdogTimeoutMs: Math.max(800, Math.min(30000, Math.round(Number(r.watchdogTimeoutMs || 2500)))),
    elevate: r.elevate !== false,
    showPreviewOnConnect: Boolean(r.showPreviewOnConnect),
    cleanStartup: r.cleanStartup !== false,
    guardLogonTasks: r.guardLogonTasks !== false,
    guardAdminStartup: Boolean(r.guardAdminStartup),
    excludedStartupItems: Array.isArray(r.excludedStartupItems)
      ? Array.from(new Set(r.excludedStartupItems.map((s) => String(s || '').trim()).filter(Boolean)))
      : [],
    autoConnectOnRun: r.autoConnectOnRun !== false,
    idlePolicy: VALID_IDLE_POLICIES.includes(String(r.idlePolicy || '')) ? String(r.idlePolicy) : 'logoff',
    idleTimeoutSec: Math.max(15, Math.min(86400, Math.round(Number(r.idleTimeoutSec ?? 300)))),
    logoffOnAppExit: r.logoffOnAppExit !== false,
    logoffOnDisconnect: Boolean(r.logoffOnDisconnect),
    autoDismissSystemPopups: r.autoDismissSystemPopups !== false,
    suppressCrossDevicePopup: r.suppressCrossDevicePopup !== false,
    closeApps: Array.isArray(r.closeApps)
      ? r.closeApps.map((s) => String(s || '').trim()).filter(Boolean)
      : [...DEFAULT_CHILD_SESSION_CONFIG.closeApps],
  };
}

function getStartupShortcutPath() {
  const appData = process.env.APPDATA || '';
  if (!appData) return '';
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'MeoAssistantChildAgent.lnk');
}

function resolveAgentNodeRuntime(opts = {}) {
  const scriptPath = String(opts?.scriptPath || '');
  // Packaged Electron app.asar: external node.exe cannot read inside .asar archives;
  // always use the bundled Electron executable with ELECTRON_RUN_AS_NODE=1.
  if (/\.asar(?:[\\/]|$)/i.test(scriptPath)) {
    return { exe: process.execPath, isElectron: true };
  }
  if (process.env.MEO_NODE_EXE && fs.existsSync(process.env.MEO_NODE_EXE)) {
    return { exe: path.resolve(process.env.MEO_NODE_EXE), isElectron: false };
  }
  const base = path.basename(process.execPath || '').toLowerCase();
  if (!process.versions.electron && (base === 'node.exe' || base === 'node')) {
    return { exe: process.execPath, isElectron: false };
  }
  // Running inside Electron (dev/unpacked): prefer standalone node.exe if installed on PATH/Program Files,
  // otherwise fall back to Electron's binary with ELECTRON_RUN_AS_NODE=1
  if (process.platform === 'win32') {
    const candidates = [
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
    ];
    try {
      const w = spawnSync('where.exe', ['node'], { windowsHide: true, encoding: 'utf8', timeout: 3000 });
      if (w.status === 0 && w.stdout) {
        const first = String(w.stdout).split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (first) candidates.unshift(first);
      }
    } catch { /* ignore */ }
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return { exe: c, isElectron: false };
    }
  }
  return { exe: process.execPath, isElectron: true };
}

function resolveNativeHostExe(projectRoot = '') {
  if (process.env.MEO_NATIVE_DIR) {
    const p = path.join(process.env.MEO_NATIVE_DIR, 'meo-childsession-host.exe');
    if (fs.existsSync(p)) return p;
  }
  if (process.resourcesPath) {
    const p = path.join(process.resourcesPath, 'native', 'meo-childsession-host.exe');
    if (fs.existsSync(p)) return p;
  }
  const root = projectRoot ? path.resolve(projectRoot) : path.resolve(__dirname, '../..');
  return path.join(root, 'native', 'meo-childsession-host.exe');
}

function runNativeCli(exePath, args, timeoutMs = 20000, { onCancel = null } = {}) {
  return new Promise((resolve, reject) => {
    if (!exePath || !fs.existsSync(exePath)) {
      reject(new Error('未找到子会话原生宿主程序 (native/meo-childsession-host.exe)，请先执行 npm run build:childsession'));
      return;
    }
    let settled = false;
    const clearCancel = () => {
      if (typeof onCancel === 'function') {
        try { onCancel(null); } catch { /* ignore */ }
      }
    };
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearCancel();
      if (err) reject(err);
      else resolve(val);
    };
    const child = execFile(exePath, args, { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout || '').trim();
      if (text) {
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try {
            finish(null, JSON.parse(lines[i]));
            return;
          } catch { /* try previous line */ }
        }
      }
      if (err) {
        finish(new Error((stderr || err.message || '子会话原生工具执行失败').trim()));
        return;
      }
      finish(new Error('子会话原生工具未返回有效 JSON 输出'));
    });
    if (typeof onCancel === 'function') {
      try {
        onCancel({
          abort: (abortErr) => {
            try { child.kill(); } catch { /* ignore */ }
            finish(abortErr || new Error('子会话原生工具执行已取消'));
          },
        });
      } catch { /* ignore */ }
    }
  });
}

function quoteWindowsCliArg(raw) {
  const s = String(raw ?? '');
  if (s.length === 0) return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += '\\'.repeat(backslashes * 2);
  out += '"';
  return out;
}

function joinWindowsCliArgs(args) {
  return (Array.isArray(args) ? args : []).map(quoteWindowsCliArg).join(' ');
}

function runNativeCliElevated(exePath, args, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('Windows 子会话修复仅支持 Windows 平台'));
      return;
    }
    if (!exePath || !fs.existsSync(exePath)) {
      reject(new Error('未找到子会话原生宿主程序 (native/meo-childsession-host.exe)'));
      return;
    }
    const outFile = path.join(os.tmpdir(), `meo_cs_${process.pid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.json`);
    const fullArgs = [...args, `--out=${outFile}`];
    const argStringPs = joinWindowsCliArgs(fullArgs).replace(/'/g, "''");
    const ps = `$p = Start-Process -FilePath '${exePath.replace(/'/g, "''")}' -ArgumentList '${argStringPs}' -Verb RunAs -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode`;
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
      env: windowsPowerShellEnv(),
      windowsHide: true,
      encoding: 'utf8',
      timeout: timeoutMs,
    }, (err, _stdout, stderr) => {
      try {
        if (fs.existsSync(outFile)) {
          const raw = fs.readFileSync(outFile, 'utf8').trim();
          try { fs.unlinkSync(outFile); } catch { /* ignore */ }
          if (raw) {
            resolve(JSON.parse(raw));
            return;
          }
        }
      } catch (readErr) {
        reject(readErr);
        return;
      }
      if (err) {
        const msg = String(stderr || err.message || '').trim();
        if (/canceled by the user|用户已取消|1223/i.test(msg)) {
          reject(new Error('已取消管理员权限授权（UAC）'));
        } else {
          reject(new Error(`管理员提权执行失败：${msg || '未知错误'}`));
        }
        return;
      }
      reject(new Error('管理员提权执行完成，但未获取到结果输出'));
    });
  });
}

/**
 * Universal Chromium / PWA shortcut isolator for Windows Child Sessions (GAP-25).
 * When a Child Session launches a `.lnk` shortcut or Chromium browser command while
 * the user already has Chrome/Edge open in Session 1, Chromium's SingletonLock hijacks
 * the launch into Session 1 and leaves zero windows in the Child Session.
 * Rewrites such launches to invoke the real browser executable with an isolated
 * persistent `--user-data-dir` inside the Child Session (resolving PWA `--app-id` URLs).
 */
function resolveChromiumPwaStartUrl(browserKey, profileName, appId) {
  if (!appId || process.platform !== 'win32') return '';
  const localAppData = process.env.LOCALAPPDATA || '';
  if (!localAppData) return '';
  const userDataBase = browserKey === 'msedge'
    ? path.join(localAppData, 'Microsoft', 'Edge', 'User Data')
    : browserKey === 'brave'
      ? path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data')
      : path.join(localAppData, 'Google', 'Chrome', 'User Data');
  const profDir = path.join(userDataBase, profileName || 'Default');

  // 1) Scan Sync Data / LevelDB (.log / .ldb) for the PWA start_url associated with appId
  const ldbDir = path.join(profDir, 'Sync Data', 'LevelDB');
  if (fs.existsSync(ldbDir)) {
    try {
      const files = fs.readdirSync(ldbDir)
        .filter((f) => /\.(log|ldb)$/i.test(f))
        .map((f) => {
          const fp = path.join(ldbDir, f);
          return { fp, mtime: fs.statSync(fp).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const item of files) {
        try {
          const txt = fs.readFileSync(item.fp).toString('latin1');
          let idx = txt.indexOf(appId);
          while (idx >= 0) {
            const slice = txt.slice(Math.max(0, idx - 220), idx + 450);
            const urls = slice.match(/https?:\/\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+/g) || [];
            const clean = urls.find((u) => !/\.(png|ico|jpg|jpeg|webp|svg|css|js)(\?|$)/i.test(u) && !u.includes('favicon'));
            if (clean) return clean.replace(/["'<>\\]+$/g, '');
            idx = txt.indexOf(appId, idx + appId.length);
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }

  // 2) Fallback: check Preferences web_apps / daily_metrics / extensions
  for (const fname of ['Preferences', 'Secure Preferences']) {
    const fp = path.join(profDir, fname);
    if (!fs.existsSync(fp)) continue;
    try {
      const txt = fs.readFileSync(fp, 'utf8');
      const idx = txt.indexOf(appId);
      if (idx >= 0) {
        const slice = txt.slice(idx, idx + 800);
        const m = slice.match(/https?:\/\/[a-zA-Z0-9._~:/?#[\]@!$&'()*+,;=%-]+/);
        if (m && m[0]) return m[0];
      }
    } catch { /* ignore */ }
  }
  return '';
}

function resolveWindowsShortcut(lnkPath) {
  if (process.platform !== 'win32' || !lnkPath || !fs.existsSync(lnkPath)) return null;
  try {
    const esc = String(lnkPath).replace(/'/g, "''");
    const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${esc}'); [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; @{target=$s.TargetPath;args=$s.Arguments;cwd=$s.WorkingDirectory} | ConvertTo-Json -Compress`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { env: windowsPowerShellEnv(), windowsHide: true, encoding: 'utf8', timeout: 5000 });
    if (r.status === 0 && r.stdout) {
      const parsed = JSON.parse(String(r.stdout).trim());
      if (parsed && parsed.target) return parsed;
    }
  } catch { /* ignore */ }
  return null;
}

function resolveChildSessionLaunchCommand(command, profileBaseDir = '') {
  const raw = String(command || '').trim();
  if (process.platform !== 'win32' || !raw) return { command: raw, rewritten: false };
  if (/--user-data-dir\s*=/i.test(raw)) return { command: raw, rewritten: false };

  let targetExe = '';
  let argsText = '';
  let resolvedFromLnk = false;

  // Match: explorer.exe "C:\...\something.lnk" OR "C:\...\something.lnk"
  const lnkMatch = /^(?:(?:cmd(?:\.exe)?\s+\/c\s+start\s+""\s+|explorer(?:\.exe)?\s+))?["']?([^"'\r\n]+\.lnk)["']?(?:\s+(.*))?$/i.exec(raw);
  if (lnkMatch && lnkMatch[1]) {
    const lnkInfo = resolveWindowsShortcut(lnkMatch[1].trim());
    if (lnkInfo && lnkInfo.target) {
      targetExe = String(lnkInfo.target).trim();
      argsText = [String(lnkInfo.args || '').trim(), String(lnkMatch[2] || '').trim()].filter(Boolean).join(' ');
      resolvedFromLnk = true;
    }
  } else {
    const exeMatch = /^"([^"]+\.exe)"(?:\s+(.*))?$|^(\S+\.exe)(?:\s+(.*))?$/i.exec(raw);
    if (exeMatch) {
      targetExe = String(exeMatch[1] || exeMatch[3] || '').trim();
      argsText = String(exeMatch[2] || exeMatch[4] || '').trim();
    }
  }

  if (!targetExe) return { command: raw, rewritten: false };
  const baseName = path.basename(targetExe).toLowerCase();
  const isChrome = baseName === 'chrome.exe' || baseName === 'chrome_proxy.exe';
  const isEdge = baseName === 'msedge.exe' || baseName === 'msedge_proxy.exe';
  const isBrave = baseName === 'brave.exe';
  if (!isChrome && !isEdge && !isBrave) {
    // Non-Chromium .lnk shortcut: launch target exe directly instead of explorer.exe shell proxy inside Child Session
    if (resolvedFromLnk && fs.existsSync(targetExe)) {
      const directCmd = argsText ? `"${targetExe}" ${argsText}` : `"${targetExe}"`;
      return { command: directCmd, rewritten: true, kind: 'shortcut_direct', targetExe };
    }
    return { command: raw, rewritten: false };
  }

  // Resolve chrome_proxy.exe -> chrome.exe, msedge_proxy.exe -> msedge.exe
  let realExe = targetExe;
  if (baseName === 'chrome_proxy.exe') {
    const candidate = path.join(path.dirname(targetExe), 'chrome.exe');
    if (fs.existsSync(candidate)) realExe = candidate;
  } else if (baseName === 'msedge_proxy.exe') {
    const candidate = path.join(path.dirname(targetExe), 'msedge.exe');
    if (fs.existsSync(candidate)) realExe = candidate;
  }

  const browserKey = isEdge ? 'msedge' : (isBrave ? 'brave' : 'chrome');
  const rootProfiles = profileBaseDir
    ? path.resolve(profileBaseDir)
    : path.resolve(__dirname, '../../data/child-session-profiles');
  const isolatedProfileDir = path.join(rootProfiles, browserKey);
  try { fs.mkdirSync(isolatedProfileDir, { recursive: true }); } catch { /* ignore */ }

  let finalArgs = argsText;
  let resolvedUrl = '';
  const appIdM = /--app-id=([a-z0-9]+)/i.exec(argsText);
  if (appIdM && appIdM[1]) {
    const profM = /--profile-directory=(?:"([^"]+)"|(\S+))/i.exec(argsText);
    const profName = profM ? (profM[1] || profM[2] || 'Default') : 'Default';
    resolvedUrl = resolveChromiumPwaStartUrl(browserKey, profName, appIdM[1]);
    if (resolvedUrl) {
      // Strip --app-id & --profile-directory and launch the exact frameless PWA URL in our isolated profile
      finalArgs = argsText
        .replace(/--app-id=\S+/ig, '')
        .replace(/--profile-directory=(?:"[^"]+"|\S+)/ig, '')
        .trim();
      finalArgs = `--app="${resolvedUrl}" ${finalArgs}`.trim();
    }
  }

  const isolatedCmd = `"${realExe}" --user-data-dir="${isolatedProfileDir}" --no-first-run --no-default-browser-check --disable-session-crashed-bubble --hide-crash-restore-bubble ${finalArgs}`.trim();
  return {
    command: isolatedCmd,
    rewritten: true,
    kind: 'chromium_isolated',
    browser: browserKey,
    profileDir: isolatedProfileDir,
    resolvedUrl,
  };
}

/**
 * Isolated Child-Session Agent HTTP+JSON IPC Server with Input Safety Watchdog.
 * Runs inside the Windows Child Session (or in-process for integration testing) and proxies
 * all window/capture/input/clipboard operations to its local-session WinHelper instance.
 */
function createChildSessionAgentServer({
  host = '127.0.0.1',
  port = 39642,
  token = '',
  watchdogTimeoutMs = 2500,
  sessionName = '',
  sessionId = 0,
  profileBaseDir = '',
  handlers = null,
} = {}) {
  const heldKeys = new Set();
  const heldButtons = new Set();
  let lastActivityAt = Date.now();
  let watchdogTimer = null;
  let server = null;

  const trackInput = (method, params = {}) => {
    const mouse = method === 'mouseButton' || method === 'mouse_button';
    const held = mouse ? heldButtons : heldKeys;
    const k = String(mouse ? (params.button || 'left') : (params.key || '')).trim();
    const act = String(params?.action || params?.mode || 'press').toLowerCase();
    if (k && act === 'down') held.add(k);
    if (k && act === 'up') held.delete(k);
  };

  const defaultOps = {
    listWindows: async () => winhelper.call('list_windows', {}, 8000),
    findWindow: async (params) => winhelper.call('find_window', params || {}, 8000),
    windowInfo: async (params) => winhelper.call('window_info', params || {}, 5000),
    focusWindow: async (params) => winhelper.call('focus_window', params || {}, 5000),
    resizeWindow: async (params) => winhelper.call('resize_window', params || {}, 8000),
    sendToBack: async (params) => winhelper.call('send_to_back', params || {}, 5000),
    capture: async (params) => {
      const res = await winhelper.call('capture_client', {
        hwnd: Number(params?.hwnd || 0),
        mode: String(params?.mode || 'auto'),
        region: params?.region || undefined,
        hdrToSdr: Boolean(params?.hdrToSdr),
        hdrExposure: params?.hdrExposure,
        encode: true,
        format: 'png',
      }, 20000);
      if (res?.captureId) await winhelper.call('release_capture', { captureId: res.captureId }, 3000);
      return {
        ok: true,
        ...captureSource(res),
        image: res?.png || '',
        width: Number(res?.width || 0),
        height: Number(res?.height || 0),
        title: res?.title || '',
      };
    },
    captureFull: async (params) => {
      const res = await winhelper.call('capture_full', {
        hwnd: Number(params?.hwnd || 0),
        mode: String(params?.mode || 'auto'),
        encode: true,
        format: 'png',
      }, 20000);
      if (res?.captureId) await winhelper.call('release_capture', { captureId: res.captureId }, 3000);
      return {
        ok: true,
        ...captureSource(res),
        image: res?.png || '',
        width: Number(res?.width || 0),
        height: Number(res?.height || 0),
        title: res?.title || '',
      };
    },
    click: async (params) => {
      if (params?.hwnd && !params?.skipUnblock) {
        await winhelper.call('ensure_foreground_unblocked', {
          hwnd: params.hwnd,
          ...(params.x !== undefined && params.y !== undefined ? { x: params.x, y: params.y } : {}),
        }, 4000).catch(() => {});
      }
      return winhelper.call('click', params || {}, 8000);
    },
    mouseMove: async (params) => winhelper.call('mouse_move', params || {}, 6000),
    moveRelative: async (params) => winhelper.call('mouse_relative', params || {}, 6000),
    mouseButton: async (params) => winhelper.call('mouse_button', params || {}, 6000),
    drag: async (params) => winhelper.call('drag', params || {}, 10000),
    scroll: async (params) => winhelper.call('scroll', params || {}, 5000),
    bgClick: async (params) => winhelper.call('bg_click', params || {}, 8000),
    bgMove: async (params) => winhelper.call('bg_move', params || {}, 6000),
    bgDrag: async (params) => winhelper.call('bg_drag', params || {}, 10000),
    bgScroll: async (params) => winhelper.call('bg_scroll', params || {}, 5000),
    bgKey: async (params) => winhelper.call('bg_key', params || {}, 5000),
    bgCombo: async (params) => winhelper.call('bg_combo', params || {}, 5000),
    bgText: async (params) => winhelper.call('bg_text', params || {}, 8000),
    key: async (params) => {
      const payload = { ...(params || {}) };
      if (!payload.mode && payload.action) payload.mode = payload.action;
      return winhelper.call('key', payload, 5000);
    },
    combo: async (params) => winhelper.call('combo', params || {}, 5000),
    typeText: async (params) => winhelper.call('text', params || {}, 8000),
    getKeyStates: async (params) => winhelper.call('get_key_states', params || {}, 3000),
    ensureForegroundUnblocked: async (params) => winhelper.call('ensure_foreground_unblocked', params || {}, 5000),
    setClipboard: async (params) => winhelper.call('clipboard_set', params || {}, 4000),
    getClipboard: async () => winhelper.call('clipboard_get', {}, 4000),
    beep: async () => winhelper.call('beep', {}, 3000),
    hudUpdate: async (params) => winhelper.call('hud_update', params || {}, 4000),
    hudHide: async () => winhelper.call('hud_hide', {}, 4000),
    drawOverlay: async (params) => winhelper.call('hud_draw_overlay', params || {}, 4000),
    clearOverlay: async () => winhelper.call('hud_clear_overlay', {}, 4000),
    sanitizeDesktop: async (params) => {
      const exe = resolveNativeHostExe();
      if (!fs.existsSync(exe)) return { ok: false, skipped: true, reason: 'native_host_missing' };
      const apps = Array.isArray(params?.closeApps) ? params.closeApps.join(',') : String(params?.closeApps || '');
      const args = ['--clean-session-popups'];
      if (apps) args.push(`--close-apps=${apps}`);
      return runNativeCli(exe, args, 8000);
    },
    runProgram: async (params) => {
      const rawCmd = String(params?.command || '').trim();
      if (!rawCmd) throw new Error('runProgram 缺少命令行');
      const resolved = resolveChildSessionLaunchCommand(rawCmd, profileBaseDir);
      const cmd = resolved.command || rawCmd;
      const cwd = String(params?.cwd || '').trim() || undefined;
      const wait = Boolean(params?.wait);
      const timeout = Math.max(1, Math.min(600, Number(params?.timeout || 30)));
      const result = await runProgramCommand(cmd, { cwd, wait, timeout, session: 'child_session' });
      return {
        ...result,
        rewritten: Boolean(resolved.rewritten),
        ...(resolved.kind ? { rewriteKind: resolved.kind } : {}),
        ...(resolved.resolvedUrl ? { resolvedUrl: resolved.resolvedUrl } : {}),
        ...(resolved.profileDir ? { profileDir: resolved.profileDir } : {}),
      };
    },
    closeSessionApps: async (params) => {
      // Gracefully close user applications strictly within THIS Child Session (WM_CLOSE via CloseMainWindow,
      // waiting briefly so browsers flush persistent Cookies/LocalStorage cleanly before exit/logoff).
      if (process.platform !== 'win32') return { ok: true, closed: [], skipped: true };
      const waitMs = Math.max(500, Math.min(6000, Number(params?.waitMs || 2500)));
      const forceRemaining = Boolean(params?.force);
      const myPid = process.pid;
      const ps = [
        `$curSid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId;`,
        `if ($curSid -le 1) { '{"ok":false,"skipped":true,"reason":"refuse_console"}'; exit 0 }`,
        `$skip = @('explorer','dwm','sihost','shellhost','startmenuexperiencehost','searchhost','textinputhost','applicationframehost','csrss','winlogon','conhost','ctfmon','chsime','tabtip','taskhostw','runtimebroker','rdpclip','svchost','fontdrvhost','node','winhelper','meo-childsession-host','nvcontainer','nvdisplay.container','defendersessionhelper','smartscreen','dllhost','crashpad_handler','powershell');`,
        `$targets = @(Get-Process | Where-Object { $_.SessionId -eq $curSid -and $_.Id -ne ${myPid} -and $_.MainWindowHandle -ne 0 -and ($skip -notcontains $_.ProcessName.ToLowerInvariant()) });`,
        `$closed = @();`,
        `foreach ($p in $targets) { try { if ($p.CloseMainWindow()) { $closed += ($p.ProcessName + '#' + $p.Id) } } catch {} }`,
        `if ($closed.Count -gt 0) { Start-Sleep -Milliseconds ${Math.round(waitMs)} }`,
        forceRemaining
          ? `foreach ($p in $targets) { try { if (-not $p.HasExited) { $p.Kill() } } catch {} }`
          : '',
        `@{ ok = $true; sessionId = $curSid; closed = $closed } | ConvertTo-Json -Compress`,
      ].filter(Boolean).join(' ');
      return new Promise((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-Command', ps], { env: windowsPowerShellEnv(), windowsHide: true, encoding: 'utf8', timeout: waitMs + 6000 }, (_err, stdout) => {
          try {
            const parsed = JSON.parse(String(stdout || '').trim());
            resolve(parsed);
          } catch {
            resolve({ ok: true, closed: [] });
          }
        });
      });
    },
    winhelperCall: async (params) => {
      const cmd = String(params?.cmd || '').trim();
      if (!cmd) throw new Error('winhelperCall 缺少 cmd');
      const result = await winhelper.call(cmd, params?.params || {}, Number(params?.timeoutMs || 15000));
      if ((cmd === 'key' || cmd === 'mouse_button') && result?.ok !== false) trackInput(cmd, params.params);
      return result;
    },
    releaseAll: async () => {
      const released = [...heldKeys];
      const results = await Promise.allSettled([
        ...released.map(key => ops.key({ key, mode: 'up', action: 'up' })),
        ...Array.from(heldButtons, button => ops.mouseButton({ button, mode: 'up' })),
      ]);
      const failure = results.find(r => r.status === 'rejected' || r.value?.ok === false);
      if (failure) throw failure.reason || new Error('子会话输入释放失败');
      return { ok: true, released };
    },
  };

  const ops = handlers ? { ...defaultOps, ...handlers } : defaultOps;

  async function releaseHeldKeys() {
    const res = await ops.releaseAll();
    if (res?.ok === false) throw new Error(res.error || '子会话输入释放失败');
    heldKeys.clear();
    heldButtons.clear();
    return res?.released || [];
  }

  function start() {
    return new Promise((resolve, reject) => {
      server = http.createServer(async (req, res) => {
        const auth = String(req.headers.authorization || '');
        if (token && auth !== `Bearer ${token}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
          return;
        }
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          lastActivityAt = Date.now();
          let body = {};
          try {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (raw) body = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
            return;
          }
          const method = String(body.method || '').trim();
          const params = body.params && typeof body.params === 'object' ? body.params : {};
          const expectedSid = Number(body.expectedSessionId || 0);
          if (method !== 'ping' && expectedSid > 0) {
            const actualSid = Number(sessionId || 0);
            if (!Number.isInteger(actualSid) || actualSid !== expectedSid) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({
                ok: false,
                error: 'session_id_mismatch',
                expectedSessionId: expectedSid,
                actualSessionId: actualSid || null,
              }));
              return;
            }
          }
          try {
            let result;
            if (method === 'ping') {
              result = {
                ok: true,
                pid: process.pid,
                sessionId: Number(sessionId || 0) || null,
                sessionName: sessionName || process.env.SESSIONNAME || 'child-session',
                heldKeys: [...heldKeys],
                ts: Date.now(),
              };
            } else if (method === 'shutdown') {
              const released = await releaseHeldKeys();
              result = { ok: true, released, shuttingDown: true };
              setTimeout(() => {
                stop().finally(() => {
                  if (typeof handlers?.onShutdown === 'function') handlers.onShutdown();
                });
              }, 30).unref?.();
            } else if (method === 'releaseAll') {
              const released = await releaseHeldKeys();
              result = { ok: true, released };
            } else if (method === 'key' || method === 'mouseButton') {
              result = await ops[method](params);
              if (result?.ok !== false) trackInput(method, params);
            } else if (typeof ops[method] === 'function') {
              result = await ops[method](params);
            } else {
              throw new Error(`Unknown child-session method: ${method}`);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, result }));
          } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e.message || String(e) }));
          }
        });
      });

      server.keepAliveTimeout = 65000;
      server.headersTimeout = 66000;
      server.requestTimeout = 0;
      server.on('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        watchdogTimer = setInterval(() => {
          if ((heldKeys.size || heldButtons.size) && (Date.now() - lastActivityAt) >= watchdogTimeoutMs) {
            releaseHeldKeys().catch(() => {});
          }
        }, Math.max(200, Math.min(1000, Math.floor(watchdogTimeoutMs / 3))));
        watchdogTimer.unref?.();
        resolve({ host: addr.address, port: addr.port });
      });
    });
  }

  function stop() {
    if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
    return new Promise((resolve) => {
      if (!server) { resolve(); return; }
      const s = server;
      server = null;
      s.close(() => resolve());
    });
  }

  return {
    start,
    stop,
    getHeldKeys: () => [...heldKeys],
  };
}

function readRecentLogTail(filePath, maxLines = 3, opts = {}) {
  let fd = null;
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    fd = fs.openSync(filePath, 'r');
    const st = fs.fstatSync(fd);
    const size = Number(st.size || 0);
    if (size <= 0) return '';
    const maxBytes = Math.max(512, Math.min(256 * 1024, Number(opts?.maxBytes || 16384)));
    let fromOffset = Math.max(0, Number(opts?.fromOffset || 0));
    // If log file rotated/truncated since offset was recorded, read from start
    if (fromOffset > size) fromOffset = 0;
    if (fromOffset === size) return '';

    const bomBuf = Buffer.alloc(Math.min(2, size));
    fs.readSync(fd, bomBuf, 0, bomBuf.length, 0);
    const isUtf16Le = bomBuf.length >= 2 && bomBuf[0] === 0xFF && bomBuf[1] === 0xFE;

    let readStart = Math.max(fromOffset, size - maxBytes);
    if (isUtf16Le) {
      if (readStart < 2) readStart = 2;
      else if (readStart % 2 === 1) readStart += 1;
    }
    const readLen = size - readStart;
    if (readLen <= 0) return '';
    const slice = Buffer.alloc(readLen);
    const bytesRead = fs.readSync(fd, slice, 0, readLen, readStart);
    const chunk = slice.subarray(0, bytesRead);
    const text = isUtf16Le
      ? chunk.toString('utf16le')
      : chunk.toString('utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.slice(-maxLines).join(' | ');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function getFileSizeSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return 0;
    return Number(fs.statSync(filePath).size || 0);
  } catch {
    return 0;
  }
}

function buildLauncherVbsContent({ runtimeExe, agentScript, cfgPath, safeCwd, nativeDir, launcherLogPath }) {
  const escVbs = (s) => String(s || '').replace(/"/g, '""');
  return [
    'Option Explicit',
    'Dim sh, fso, env, cmd, logPath, errNum, errDesc, hint',
    'Set sh = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    `logPath = "${escVbs(launcherLogPath)}"`,
    'Sub WriteLog(msg)',
    '  On Error Resume Next',
    '  Dim f',
    '  If fso.FileExists(logPath) Then',
    '    If fso.GetFile(logPath).Size > 131072 Then fso.OpenTextFile(logPath, 2, True, -1).Close',
    '  End If',
    '  Set f = fso.OpenTextFile(logPath, 8, True, -1)',
    '  f.WriteLine "[" & Now() & "] " & msg',
    '  f.Close',
    'End Sub',
    'On Error Resume Next',
    'Set env = sh.Environment("PROCESS")',
    'env("ELECTRON_RUN_AS_NODE") = "1"',
    `env("MEO_NATIVE_DIR") = "${escVbs(nativeDir)}"`,
    'env("__COMPAT_LAYER") = "RunAsInvoker"',
    'env("MEO_CLEAR_COMPAT_LAYER") = "1"',
    'If LCase(Trim(env("SESSIONNAME"))) = "console" Then env.Remove("SESSIONNAME")',
    'Err.Clear',
    `sh.CurrentDirectory = "${escVbs(safeCwd)}"`,
    'If Err.Number <> 0 Then',
    '  WriteLog "WARN set cwd failed err=" & Err.Number & " desc=" & Err.Description',
    '  Err.Clear',
    'End If',
    `cmd = """${escVbs(runtimeExe)}"" ""${escVbs(agentScript)}"" --config ""${escVbs(cfgPath)}"""`,
    'sh.Run cmd, 0, False',
    'If Err.Number <> 0 Then',
    '  errNum = Err.Number',
    '  errDesc = Err.Description',
    '  hint = ""',
    '  If errNum = -2147024156 Or (errNum And &HFFFF) = 740 Then hint = " [ERROR_ELEVATION_REQUIRED(740): 请检查并清理妙妙助手.exe属性中的以管理员身份运行兼容性标记]"',
    '  WriteLog "ERROR launch failed err=" & errNum & " (0x" & Hex(errNum) & ") desc=" & errDesc & hint & " cmd=" & cmd',
    '  WScript.Quit 1',
    'Else',
    '  WriteLog "INFO dispatched agent process cwd=" & sh.CurrentDirectory',
    'End If',
    '',
  ].join('\r\n');
}

function encodeUtf16LeWithBom(text) {
  return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(String(text || ''), 'utf16le')]);
}

function loadValidatedAgentConfig(cfgPath) {
  if (!cfgPath || !fs.existsSync(cfgPath)) {
    return {
      ok: false,
      reason: 'config_missing',
      error: `配置文件不存在: ${cfgPath || '<empty>'}`,
    };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return {
      ok: false,
      reason: 'config_malformed',
      error: '配置文件 JSON 语法无效',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      reason: 'config_invalid_shape',
      error: '配置文件根节点必须是 JSON 对象',
    };
  }
  if (typeof parsed.token !== 'string') {
    return {
      ok: false,
      reason: 'config_invalid_token_type',
      error: '配置文件 token 字段必须是字符串，拒绝启动子会话代理',
    };
  }
  const clean = sanitizeChildConfig(parsed);
  if (!clean.token) {
    return {
      ok: false,
      reason: 'config_missing_token',
      error: '配置文件缺少有效的鉴权 token，拒绝以无鉴权模式启动子会话代理',
    };
  }
  return { ok: true, config: clean };
}

function evaluateAgentSessionGuard({ force = false, envSession = '', probeKernel = null, requireKernel = true } = {}) {
  const envSessionRaw = String(envSession || '').trim();
  if (force) {
    return {
      allow: true,
      kernelProbed: false,
      kernelProbeError: '',
      sessionId: 0,
      activeConsoleSessionId: -1,
      sessionLabel: envSessionRaw || 'forced',
      shouldOverrideEnvSession: false,
      reason: 'forced',
      info: null,
    };
  }

  let kernelProbeError = '';
  if (typeof probeKernel === 'function') {
    try {
      const info = probeKernel();
      const hasValidFields = Boolean(
        info
        && info.ok === true
        && typeof info.isConsole === 'boolean'
        && typeof info.sessionId === 'number'
        && Number.isInteger(info.sessionId)
        && typeof info.activeConsoleSessionId === 'number'
        && Number.isInteger(info.activeConsoleSessionId),
      );
      if (hasValidFields) {
        const sid = Number(info.sessionId);
        const activeConsoleSessionId = Number.isFinite(Number(info.activeConsoleSessionId))
          ? Number(info.activeConsoleSessionId)
          : -1;
        // Process authoritative native rejection BEFORE checking positive sessionId (so Session 0 never falls through)
        if (info.isConsole === true) {
          return {
            allow: false,
            kernelProbed: true,
            kernelProbeError: '',
            sessionId: sid,
            activeConsoleSessionId,
            sessionLabel: String(info.station || '').trim() || envSessionRaw,
            shouldOverrideEnvSession: false,
            reason: sid === 0 ? 'kernel_session_0' : 'kernel_console_session',
            info,
          };
        }
        if (sid <= 0) {
          return {
            allow: false,
            kernelProbed: true,
            kernelProbeError: '',
            sessionId: sid,
            activeConsoleSessionId,
            sessionLabel: String(info.station || '').trim() || envSessionRaw,
            shouldOverrideEnvSession: false,
            reason: sid === 0 ? 'kernel_session_0' : 'kernel_invalid_session_id',
            info,
          };
        }
        if (activeConsoleSessionId > 0 && sid === activeConsoleSessionId) {
          return {
            allow: false,
            kernelProbed: true,
            kernelProbeError: '',
            sessionId: sid,
            activeConsoleSessionId,
            sessionLabel: String(info.station || '').trim() || envSessionRaw,
            shouldOverrideEnvSession: false,
            reason: 'kernel_console_session',
            info,
          };
        }
        const sessionLabel = String(info.station || '').trim() || `session-${sid}`;
        return {
          allow: true,
          kernelProbed: true,
          kernelProbeError: '',
          sessionId: sid,
          activeConsoleSessionId,
          sessionLabel,
          shouldOverrideEnvSession: envSessionRaw.toLowerCase() === 'console' || !envSessionRaw,
          reason: 'kernel_child_session',
          info,
        };
      }
      kernelProbeError = `invalid_payload:${JSON.stringify(info ?? null).slice(0, 160)}`;
    } catch (e) {
      kernelProbeError = e?.message || String(e);
    }

    // Fail-closed when kernel probe was requested (Windows managed environment) and failed
    if (requireKernel) {
      return {
        allow: false,
        kernelProbed: false,
        kernelProbeError,
        sessionId: 0,
        activeConsoleSessionId: -1,
        sessionLabel: envSessionRaw,
        shouldOverrideEnvSession: false,
        reason: 'kernel_probe_failed',
        info: null,
      };
    }
  } else if (requireKernel) {
    return {
      allow: false,
      kernelProbed: false,
      kernelProbeError: 'kernel_probe_unavailable',
      sessionId: 0,
      activeConsoleSessionId: -1,
      sessionLabel: envSessionRaw,
      shouldOverrideEnvSession: false,
      reason: 'kernel_probe_unavailable',
      info: null,
    };
  }

  const lowerEnv = envSessionRaw.toLowerCase();
  if (!envSessionRaw || lowerEnv === 'console' || lowerEnv === 'services') {
    return {
      allow: false,
      kernelProbed: false,
      kernelProbeError,
      sessionId: 0,
      activeConsoleSessionId: -1,
      sessionLabel: envSessionRaw,
      shouldOverrideEnvSession: false,
      reason: 'fallback_console_or_unverified',
      info: null,
    };
  }

  return {
    allow: true,
    kernelProbed: false,
    kernelProbeError,
    sessionId: 0,
    activeConsoleSessionId: -1,
    sessionLabel: envSessionRaw,
    shouldOverrideEnvSession: false,
    reason: 'fallback_env_session',
    info: null,
  };
}

function createChildSessionManager({
  dataDir,
  projectRoot,
  broadcast = () => {},
  spawnHost = null,
  runCli = null,
  autostartInstaller = null,
} = {}) {
  function execNativeCli(exePath, args, timeoutMs = 20000, opts = {}) {
    if (typeof runCli !== 'function') {
      return runNativeCli(exePath, args, timeoutMs, opts);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const clearCancel = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (typeof opts?.onCancel === 'function') {
          try { opts.onCancel(null); } catch { /* ignore */ }
        }
      };
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearCancel();
        if (err) reject(err);
        else resolve(val);
      };
      if (Number(timeoutMs) > 0 && Number.isFinite(Number(timeoutMs))) {
        timer = setTimeout(() => {
          finish(new Error(`子会话原生工具响应超时 (${timeoutMs}ms)`));
        }, Math.max(50, Number(timeoutMs)));
        timer.unref?.();
      }
      if (typeof opts?.onCancel === 'function') {
        try {
          opts.onCancel({
            abort: (abortErr) => finish(abortErr || new Error('子会话原生工具执行已取消')),
          });
        } catch { /* ignore */ }
      }
      Promise.resolve()
        .then(() => runCli(exePath, args, timeoutMs, opts))
        .then((res) => finish(null, res), (err) => finish(err));
    });
  }
  const cfgPath = dataDir ? path.join(path.resolve(dataDir), 'child-session.json') : '';
  const isTempTestDir = Boolean(
    cfgPath && path.resolve(cfgPath).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase()),
  );
  const rootDir = projectRoot ? path.resolve(projectRoot) : path.resolve(__dirname, '../..');
  let config = { ...DEFAULT_CHILD_SESSION_CONFIG };
  if (cfgPath && fs.existsSync(cfgPath)) {
    try {
      config = sanitizeChildConfig(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
    } catch { /* use defaults */ }
  }
  if (!config.token) {
    config.token = crypto.randomBytes(16).toString('hex');
  }

  // Native RDP host daemon state
  let hostProc = null;
  let hostInstanceSeq = 0;
  let hostSeq = 0;
  const hostPending = new Map();
  let rdpConnected = false;
  let rdpConnecting = false;
  let ownedChildSession = false;
  let previewVisible = false;
  let childSessionId = null;
  let hostOwnedChildSid = null;
  let retainedChildSessionId = null;
  let envDiscoveredChildSid = null;
  let discoveredAgentSessionId = null;
  let connGen = 0;
  let endpointGen = 0;
  let launchGen = 0;
  let pingSeq = 0;
  let lastAppliedPingSeq = 0;
  let lastVerifiedHandshakeSeq = 0;
  let lastReplacementGen = 0;
  let runActivityGen = 0;
  let broadcastSeq = 0;
  let lastBroadcastSeq = 0;
  let tearingDown = false;
  let shutdownTeardownDeadlineAt = 0;
  let activeConnectPromise = null;
  let activeSidRefreshPromise = null;
  let activeSidRefreshGen = -1;
  let activeDisconnectPromise = null;
  let activeDisconnectLogoff = false;
  let activeTeardownControl = null;
  let lastDisconnectEndGen = 0;
  let agentLaunchState = 'idle'; // 'idle' | 'starting' | 'online' | 'failed' | 'timeout'
  let lastRdpError = '';
  let lastAgentError = '';
  let lastLaunchResult = null;
  let pendingDispatchUncertain = false;
  let lastAgentDiagnostics = '';
  let launcherLogStartOffset = 0;
  let agentLogStartOffset = 0;
  let lastEnv = null;
  let lastGuardSummary = null;
  let agentPollTimer = null;
  let agentPollSeq = 0;
  let lastAgentConnected = false;
  let agentLaunchedForSid = 0;
  let agentLaunchAttemptAt = 0;
  let agentLaunchInFlight = false;
  let idleTimer = null;
  let idleScheduledAt = 0;
  let runSeq = 0;
  const activeRuns = new Map(); // id -> { id, gen, epGen, sid }
  let shuttingDown = false;

  function hasNativeSessionConflict(res) {
    if (!res || typeof res !== 'object') return false;
    if (res.sessionIdConflict === true) return true;
    const cached = Number(res.cachedChildSessionId || 0);
    const live = Number(res.liveChildSessionId || 0);
    return Number.isInteger(cached) && cached > 1 && Number.isInteger(live) && live > 1 && cached !== live;
  }

  function getCurrentSessionRunCount() {
    let count = 0;
    for (const entry of activeRuns.values()) {
      if (entry.gen === connGen && entry.epGen === endpointGen) count += 1;
    }
    return count;
  }

  function isAutoCleanupSuperseded(opts = {}) {
    if (opts?.requireNoActiveRuns && getCurrentSessionRunCount() > 0) return true;
    if (opts?.expectedRunActivityGen !== undefined && opts?.expectedRunActivityGen !== null && opts.expectedRunActivityGen !== runActivityGen) {
      return true;
    }
    return false;
  }

  function applyVerifiedAgentHandshake(info, { managed = rdpConnected, appliedPingSeq = 0 } = {}) {
    lastAppliedPingSeq = appliedPingSeq > 0
      ? Math.max(lastAppliedPingSeq, appliedPingSeq)
      : ++pingSeq;
    lastVerifiedHandshakeSeq = lastAppliedPingSeq;
    lastAgentConnected = true;
    // Verified same-session handshake completes the prior dispatch lifecycle, clearing uncertain-dispatch suppression
    // so any future genuine agent crash CAN be automatically recovered!
    pendingDispatchUncertain = false;
    if (managed || agentLaunchState !== 'idle') {
      agentLaunchState = 'online';
    }
    lastAgentError = '';
    lastAgentDiagnostics = '';
    // Keep discovered agent SID strictly diagnostic — NEVER authorize childSessionId or native logoff from ping()
    const actualSid = Number(info?.sessionId || 0);
    if (Number.isInteger(actualSid) && actualSid > 1) {
      discoveredAgentSessionId = actualSid;
    }
  }

  function effectiveLastError() {
    return lastRdpError || lastAgentError || '';
  }

  function snapshotLogOffsets() {
    launcherLogStartOffset = getFileSizeSafe(getLauncherLogPath());
    agentLogStartOffset = getFileSizeSafe(getAgentLogPath());
  }

  function resetAgentLaunchDiagnostics({ nextState = 'idle' } = {}) {
    agentLaunchState = nextState;
    lastAgentError = '';
    lastLaunchResult = null;
    pendingDispatchUncertain = false;
    lastAgentDiagnostics = '';
    snapshotLogOffsets();
  }

  function persist() {
    if (!cfgPath) return;
    const dir = path.dirname(cfgPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `.child-session.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), 'utf8');
      fs.renameSync(tmpPath, cfgPath);
    } catch (e) {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw e;
    }
  }

  function getConfig() {
    return { ...config };
  }

  function saveConfig(patch = {}) {
    const cleanPatch = patch && typeof patch === 'object' ? { ...patch } : {};
    if (Object.prototype.hasOwnProperty.call(cleanPatch, 'token')) {
      if (cleanPatch.token === undefined) {
        delete cleanPatch.token;
      } else if (typeof cleanPatch.token !== 'string') {
        throw new Error('token 必须是字符串');
      }
    }
    const prevHost = config.host;
    const prevPort = config.port;
    const prevToken = config.token;
    config = sanitizeChildConfig({ ...config, ...cleanPatch });
    if (!config.token) config.token = crypto.randomBytes(16).toString('hex');
    // Endpoint or credential changes invalidate pre-existing bridges/in-flight probes immediately
    // WITHOUT incrementing connGen (so in-flight connect() or agent startup is never stranded!)
    const endpointChanged = (config.host !== prevHost || config.port !== prevPort || config.token !== prevToken);
    if (endpointChanged) {
      endpointGen += 1;
      lastAppliedPingSeq = ++pingSeq;
      lastAgentConnected = false;
      cancelIdleTimer();
      if (rdpConnected && !shuttingDown && !tearingDown) {
        if (agentLaunchState === 'online') agentLaunchState = 'starting';
        startAgentPoll(connGen, launchGen);
      }
    }
    persist();
    if (endpointChanged && (rdpConnected || rdpConnecting)) emitStatusAsync();
    return getConfig();
  }

  function nativeHostPath() {
    return resolveNativeHostExe(rootDir);
  }

  function isNativeHostAvailable() {
    return process.platform === 'win32' && fs.existsSync(nativeHostPath());
  }

  const NON_IDEMPOTENT_RPC = new Set([
    'click', 'bgClick', 'drag', 'bgDrag', 'key', 'bgKey', 'combo', 'bgCombo',
    'typeText', 'bgText', 'scroll', 'bgScroll', 'runProgram', 'closeSessionApps',
  ]);

  function rpcOnceHttp(method, params = {}, timeoutMs = 10000, { expectedSessionId = 0, onRequest = null } = {}) {
    return new Promise((resolve, reject) => {
      const bodyObj = (method !== 'ping' && Number(expectedSessionId || 0) > 0)
        ? { method, params, expectedSessionId: Number(expectedSessionId) }
        : { method, params };
      const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
        Connection: 'close',
      };
      if (config.token) headers.Authorization = `Bearer ${config.token}`;
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        if (typeof onRequest === 'function') {
          try { onRequest(null); } catch { /* ignore */ }
        }
        if (err) reject(err);
        else resolve(val);
      };
      const req = http.request({
        hostname: config.host,
        port: config.port,
        path: '/',
        method: 'POST',
        headers,
        agent: false,
        timeout: Math.max(500, Number(timeoutMs) || 10000),
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try { data = raw ? JSON.parse(raw) : null; } catch { /* handled below */ }
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300 || !data?.ok) {
            const err = new Error(data?.error || `Child Session IPC 失败 (HTTP ${res.statusCode || 0})`);
            err.httpStatus = res.statusCode || 0;
            if (res.statusCode === 409 || data?.error === 'session_id_mismatch') {
              err.isSessionMismatch = true;
            }
            done(err);
            return;
          }
          done(null, data.result);
        });
        res.on('error', (err) => {
          err.isTransportError = true;
          done(err);
        });
      });
      req.on('timeout', () => {
        const err = new Error(`Child Session IPC 超时 (${method}, ${timeoutMs}ms)`);
        err.code = 'ETIMEDOUT';
        err.isTransportError = true;
        req.destroy(err);
      });
      req.on('error', (err) => {
        err.isTransportError = true;
        done(err);
      });
      if (typeof onRequest === 'function') {
        try {
          onRequest({
            abort: (abortErr) => {
              const err = abortErr || new Error('Child Session IPC 请求已中止');
              err.isTransportError = true;
              try { req.destroy(err); } catch { /* ignore */ }
              done(err);
            },
          });
        } catch { /* ignore */ }
      }
      req.write(payload);
      req.end();
    });
  }

  const SHUTDOWN_ALLOWED_RPC = new Set(['closeSessionApps', 'shutdown', 'releaseAll']);

  async function rpc(method, params = {}, timeoutMs = 10000, opts = {}) {
    if (shuttingDown && !SHUTDOWN_ALLOWED_RPC.has(method)) {
      throw new Error('子会话正在关闭');
    }
    const hasExpectedGen = opts?.expectedGen !== undefined && opts?.expectedGen !== null;
    const callGen = hasExpectedGen ? opts.expectedGen : connGen;
    if (callGen !== connGen) {
      throw new Error('子会话连接代际已过期，拒绝发送跨会话请求');
    }
    const hasExpectedEndpointGen = opts?.expectedEndpointGen !== undefined && opts?.expectedEndpointGen !== null;
    const callEndpointGen = hasExpectedEndpointGen ? opts.expectedEndpointGen : endpointGen;
    if (callEndpointGen !== endpointGen) {
      throw new Error('子会话端点配置已变更，拒绝使用旧桥接发送请求');
    }
    const isPingOrShutdown = method === 'ping' || method === 'shutdown';
    const maxAttempts = (isPingOrShutdown || shuttingDown || tearingDown) ? 1 : 3;
    const nonIdempotent = NON_IDEMPOTENT_RPC.has(method);
    const explicitSid = Number(opts?.expectedSessionId || 0);
    const activeHostSid = Number(childSessionId || 0);
    const managedMode = ownedChildSession || rdpConnected || rdpConnecting || activeHostSid > 1;
    let boundSid = 0;
    if (method !== 'ping') {
      if (managedMode || explicitSid > 0) {
        if ((rdpConnecting || !rdpConnected) && !opts?.allowDuringTeardown) {
          throw new Error(rdpConnecting
            ? '子会话正在连接中，拒绝发送未绑定会话的请求'
            : '子会话 RDP 未连接，拒绝发送未绑定会话的请求');
        }
        if (explicitSid > 0 && activeHostSid > 1 && explicitSid !== activeHostSid) {
          throw new Error('子会话会话 ID 已变更，拒绝发送跨会话请求');
        }
        boundSid = explicitSid > 0 ? explicitSid : activeHostSid;
        if (boundSid <= 1) {
          throw new Error('子会话宿主身份尚未确认，拒绝发送未绑定会话的请求');
        }
      }
    }
    let revivedOnce = false;
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (shuttingDown && !SHUTDOWN_ALLOWED_RPC.has(method)) {
        throw new Error('子会话正在关闭');
      }
      // Unconditionally check connection AND endpoint generation before EVERY attempt/retry
      if (callGen !== connGen) {
        throw new Error('子会话连接代际已过期，拒绝发送跨会话请求');
      }
      if (callEndpointGen !== endpointGen) {
        throw new Error('子会话端点配置已变更，拒绝使用旧桥接发送请求');
      }
      if (isAutoCleanupSuperseded(opts)) {
        const skipErr = new Error('检测到新的活动子会话任务，已取消自动清理');
        skipErr.skipped = true;
        skipErr.reason = 'active_runs_present';
        throw skipErr;
      }
      try {
        return await rpcOnceHttp(method, params, timeoutMs, {
          expectedSessionId: boundSid,
          onRequest: opts?.onRequest || null,
        });
      } catch (e) {
        lastErr = e;
        const stillCurrent = (callGen === connGen && callEndpointGen === endpointGen && !shuttingDown && !tearingDown);
        if (e?.isSessionMismatch) {
          if (method !== 'ping' && stillCurrent) {
            lastAgentConnected = false;
            if (rdpConnected && (revivedOnce || agentLaunchState === 'starting' || agentLaunchState === 'online')) {
              agentLaunchState = 'failed';
              const mismatchMsg = `子会话代理会话 ID 不匹配（${e.message || 'HTTP 409'}）`;
              lastAgentError = mismatchMsg;
              const tail = collectAgentDiagnosticsSummary();
              lastAgentDiagnostics = tail ? `${mismatchMsg}；${tail}` : mismatchMsg;
              emitStatusAsync();
            }
          }
          throw e;
        }
        const code = String(e?.code || '').toUpperCase();
        const msg = String(e?.message || '');
        const isRefused = code === 'ECONNREFUSED';
        // Never mutate ping-owned lastAgentConnected inside generic rpc() for method==='ping':
        // ping() exclusively commits state AFTER checking full probe-generation & sequence ordering!
        if (method !== 'ping' && (isRefused || (revivedOnce && e?.isTransportError)) && stillCurrent) {
          lastAgentConnected = false;
        }
        if (shuttingDown || tearingDown || callGen !== connGen || callEndpointGen !== endpointGen) throw e;
        if (isAutoCleanupSuperseded(opts)) {
          const skipErr = new Error('检测到新的活动子会话任务，已取消自动清理');
          skipErr.skipped = true;
          skipErr.reason = 'active_runs_present';
          throw skipErr;
        }
        const isTransientNet = Boolean(e?.isTransportError) && (
          isRefused
          || code === 'ECONNRESET'
          || code === 'EPIPE'
          || /socket hang up|fetch failed|other side closed/i.test(msg)
        );
        // Never double-fire a non-idempotent click/key/runProgram after the agent accepted the socket
        const canRetry = !isPingOrShutdown && isTransientNet && (!nonIdempotent || isRefused);
        if (!canRetry || attempt >= maxAttempts) {
          // If a recovery attempt previously ran and retries still exhausted, finalize terminal failure state
          if (revivedOnce && stillCurrent && rdpConnected && !lastAgentConnected && (agentLaunchState === 'starting' || agentLaunchState === 'online')) {
            agentLaunchState = 'failed';
            lastAgentError = `子会话代理恢复后仍无法响应（${e?.message || '连接失败'}），可点击「重试拉起代理」`;
            lastAgentDiagnostics = collectAgentDiagnosticsSummary() || lastAgentError;
            emitStatusAsync();
          }
          throw e;
        }
        // Self-heal: if agent dropped while child session is still alive, relaunch agent once before retrying.
        // Goes through shared launchAgentInSession (which enforces pendingDispatchUncertain & advances probe barrier),
        // updates shared verified-handshake state with sequence checks on recovery, and establishes terminal failure/timeout on exhaustion.
        const activeSid = Number(childSessionId || 0);
        if (isRefused && !revivedOnce && rdpConnected && activeSid > 1 && process.platform === 'win32' && stillCurrent) {
          revivedOnce = true;
          const reviveGen = callGen;
          const reviveEpGen = callEndpointGen;
          const reviveLGen = launchGen;
          const launchRes = await launchAgentInSession(activeSid, { force: true, gen: reviveGen, lGen: reviveLGen }).catch((err) => ({
            ok: false,
            error: err?.message || String(err),
          }));
          if (isAutoCleanupSuperseded(opts)) {
            const skipErr = new Error('检测到新的活动子会话任务，已取消自动清理');
            skipErr.skipped = true;
            skipErr.reason = 'active_runs_present';
            throw skipErr;
          }
          let revivedInfo = null;
          let revivedProbeSeq = 0;
          for (let waitTry = 0; waitTry < 10; waitTry += 1) {
            if (shuttingDown || tearingDown || reviveGen !== connGen || reviveEpGen !== endpointGen || reviveLGen !== launchGen) {
              throw new Error('子会话正在关闭');
            }
            if (isAutoCleanupSuperseded(opts)) {
              const skipErr = new Error('检测到新的活动子会话任务，已取消自动清理');
              skipErr.skipped = true;
              skipErr.reason = 'active_runs_present';
              throw skipErr;
            }
            await new Promise((r) => setTimeout(r, 350));
            if (shuttingDown || tearingDown || reviveGen !== connGen || reviveEpGen !== endpointGen || reviveLGen !== launchGen) {
              throw new Error('子会话正在关闭');
            }
            if (isAutoCleanupSuperseded(opts)) {
              const skipErr = new Error('检测到新的活动子会话任务，已取消自动清理');
              skipErr.skipped = true;
              skipErr.reason = 'active_runs_present';
              throw skipErr;
            }
            const probeSeq = ++pingSeq;
            const pingInfo = await rpcOnceHttp('ping', {}, 1200).catch(() => null);
            if (isAutoCleanupSuperseded(opts)) {
              const skipErr = new Error('检测到新的活动子会话任务，已取消自动清理');
              skipErr.skipped = true;
              skipErr.reason = 'active_runs_present';
              throw skipErr;
            }
            if (probeSeq < lastAppliedPingSeq) continue;
            if (pingInfo && Number(pingInfo?.sessionId || 0) === activeSid) {
              revivedInfo = pingInfo;
              revivedProbeSeq = probeSeq;
              break;
            }
          }
          if (isAutoCleanupSuperseded(opts)) {
            const skipErr = new Error('检测到新的活动子会话任务，已取消自动清理');
            skipErr.skipped = true;
            skipErr.reason = 'active_runs_present';
            throw skipErr;
          }
          if (!revivedInfo) {
            if (reviveGen === connGen && reviveEpGen === endpointGen && reviveLGen === launchGen && !shuttingDown && !tearingDown) {
              const launchFailed = Boolean(launchRes && launchRes.ok === false && !launchRes.skipped);
              agentLaunchState = launchFailed ? 'failed' : 'timeout';
              lastAgentDiagnostics = collectAgentDiagnosticsSummary()
                || '自动重拉子会话代理后未在限定时间内恢复上线，请点击「重试拉起代理」';
              lastAgentError = (launchFailed && launchRes.error)
                ? `子会话代理自动恢复失败：${launchRes.error}`
                : '子会话代理自动恢复超时（可点击「重试拉起代理」或先「断开并注销」后重试）';
              emitStatusAsync();
            }
            throw lastErr;
          }
          if (reviveGen === connGen && reviveEpGen === endpointGen && reviveLGen === launchGen && revivedProbeSeq >= lastAppliedPingSeq && !shuttingDown && !tearingDown) {
            applyVerifiedAgentHandshake(revivedInfo, { managed: true, appliedPingSeq: revivedProbeSeq });
            emitStatusAsync();
          }
        } else {
          await new Promise((r) => setTimeout(r, attempt * 200));
        }
        if (shuttingDown || tearingDown || callGen !== connGen || callEndpointGen !== endpointGen) {
          throw new Error('子会话正在关闭');
        }
        if (isAutoCleanupSuperseded(opts)) {
          const skipErr = new Error('检测到新的活动子会话任务，已取消自动清理');
          skipErr.skipped = true;
          skipErr.reason = 'active_runs_present';
          throw skipErr;
        }
      }
    }
    throw lastErr;
  }

  async function ping() {
    const myPingSeq = ++pingSeq;
    const gen = connGen;
    const epGen = endpointGen;
    const lGen = launchGen;
    const isProbeCurrent = () => (
      gen === connGen
      && epGen === endpointGen
      && lGen === launchGen
      && myPingSeq >= lastAppliedPingSeq
      && !shuttingDown
      && !tearingDown
    );
    if (rdpConnecting) {
      return {
        ok: false,
        connected: false,
        awaitingHostSessionId: true,
        error: '子会话正在连接中，等待宿主确认会话 ID',
      };
    }
    if (ownedChildSession && !rdpConnected) {
      if (isProbeCurrent()) lastAgentConnected = false;
      return {
        ok: false,
        connected: false,
        disconnectedManagedSession: true,
        error: '子会话 RDP 已断开，请重新连接子会话',
      };
    }
    const managedRdpBefore = rdpConnected;
    const expectedSidBefore = (rdpConnected && Number(childSessionId || 0) > 1) ? Number(childSessionId) : 0;
    if (managedRdpBefore && expectedSidBefore <= 0) {
      if (isProbeCurrent()) lastAgentConnected = false;
      return {
        ok: false,
        connected: false,
        awaitingHostSessionId: true,
        error: '等待宿主确认子会话 ID',
      };
    }
    try {
      const info = await rpc('ping', {}, 1500, { expectedGen: gen, expectedEndpointGen: epGen });
      // Validate connGen, endpointGen, launchGen, AND monotonic probe order BEFORE mutating ANY shared state!
      if (!isProbeCurrent()) {
        return { ok: false, connected: false, stale: true, error: '连接代际已变更' };
      }
      if (rdpConnecting) {
        return {
          ok: false,
          connected: false,
          awaitingHostSessionId: true,
          error: '子会话正在连接中，等待宿主确认会话 ID',
        };
      }
      if (ownedChildSession && !rdpConnected) {
        lastAppliedPingSeq = myPingSeq;
        lastAgentConnected = false;
        return {
          ok: false,
          connected: false,
          disconnectedManagedSession: true,
          error: '子会话 RDP 已断开，请重新连接子会话',
        };
      }
      const managedRdpNow = rdpConnected;
      const expectedSidNow = (managedRdpNow && Number(childSessionId || 0) > 1) ? Number(childSessionId) : 0;
      if (managedRdpNow && expectedSidNow <= 0) {
        lastAppliedPingSeq = myPingSeq;
        lastAgentConnected = false;
        return {
          ok: false,
          connected: false,
          awaitingHostSessionId: true,
          error: '等待宿主确认子会话 ID',
        };
      }
      const actualSid = Number(info?.sessionId || 0);
      if (expectedSidNow > 0) {
        if (!Number.isInteger(actualSid) || actualSid !== expectedSidNow) {
          lastAppliedPingSeq = myPingSeq;
          const mismatchErr = `子会话代理会话 ID 不匹配（期望子会话 #${expectedSidNow}，实际响应 #${actualSid || '未知'}）`;
          lastAgentConnected = false;
          if (agentLaunchState === 'online') {
            agentLaunchState = 'failed';
          }
          lastAgentError = mismatchErr;
          const tail = collectAgentDiagnosticsSummary();
          lastAgentDiagnostics = tail ? `${mismatchErr}；${tail}` : mismatchErr;
          return {
            ok: false,
            connected: false,
            sessionMismatch: true,
            expectedSessionId: expectedSidNow,
            actualSessionId: actualSid || null,
            error: mismatchErr,
          };
        }
      }
      applyVerifiedAgentHandshake(info, { managed: managedRdpNow, appliedPingSeq: myPingSeq });
      return { ok: true, connected: true, info };
    } catch (e) {
      if (!isProbeCurrent()) {
        return { ok: false, connected: false, stale: true, error: e.message || String(e) };
      }
      lastAppliedPingSeq = myPingSeq;
      lastAgentConnected = false;
      if (rdpConnected && agentLaunchState === 'online') {
        agentLaunchState = 'failed';
        lastAgentError = `子会话代理已离线（${e.message || '连接被拒绝'}），可点击「重试拉起代理」恢复`;
        const diag = collectAgentDiagnosticsSummary();
        if (diag) lastAgentDiagnostics = diag;
      }
      return { ok: false, connected: false, error: e.message || String(e) };
    }
  }

  function isAutostartInstalled() {
    const lnk = getStartupShortcutPath();
    return Boolean(lnk && fs.existsSync(lnk));
  }

  function getLauncherVbsPath() {
    if (cfgPath) return path.join(path.dirname(cfgPath), 'child-session-launcher.vbs');
    return path.join(rootDir, 'data', 'child-session-launcher.vbs');
  }

  function resolveAgentScriptPath() {
    const codeRoot = path.resolve(__dirname, '../..');
    const fromCode = path.join(codeRoot, 'scripts', 'child-session-agent.js');
    if (fs.existsSync(fromCode)) return fromCode;
    return path.join(rootDir, 'scripts', 'child-session-agent.js');
  }

  function resolveSafeWorkingDir() {
    if (cfgPath) {
      const d = path.dirname(cfgPath);
      if (!/\.asar(?:[\\/]|$)/i.test(d)) return d;
    }
    if (!/\.asar(?:[\\/]|$)/i.test(rootDir) && fs.existsSync(rootDir)) return rootDir;
    return path.dirname(process.execPath);
  }

  function getLauncherLogPath() {
    if (cfgPath) return path.join(path.dirname(cfgPath), 'child-session-launcher.log');
    return path.join(rootDir, 'data', 'child-session-launcher.log');
  }

  function getAgentLogPath() {
    if (cfgPath) return path.join(path.dirname(cfgPath), 'child-session-agent.log');
    return path.join(rootDir, 'data', 'child-session-agent.log');
  }

  function collectAgentDiagnosticsSummary() {
    const parts = [];
    if (lastLaunchResult) {
      if (lastLaunchResult.ok) {
        parts.push(`拉起方式=${lastLaunchResult.method || 'ok'}${lastLaunchResult.state ? `(${lastLaunchResult.state})` : ''}${lastLaunchResult.taskSchedulerError ? ` (TaskScheduler 回退原因: ${lastLaunchResult.taskSchedulerError})` : ''}`);
      } else if (lastLaunchResult.error) {
        parts.push(`跨会话拉起失败: ${lastLaunchResult.error}`);
      }
    }
    const vbsTail = readRecentLogTail(getLauncherLogPath(), 2, { fromOffset: launcherLogStartOffset });
    if (vbsTail) parts.push(`启动器日志: ${vbsTail}`);
    const agentTail = readRecentLogTail(getAgentLogPath(), 2, { fromOffset: agentLogStartOffset });
    if (agentTail) parts.push(`代理日志: ${agentTail}`);
    return parts.join('；');
  }

  function resolveAppExeArg() {
    if (process.platform !== 'win32') return '';
    if (process.versions?.electron) {
      return `--app-exe=${process.execPath}`;
    }
    return '';
  }

  function ensureLauncherVbs() {
    persist();
    const vbsPath = getLauncherVbsPath();
    const launcherLogPath = getLauncherLogPath();
    const agentScript = resolveAgentScriptPath();
    const rt = resolveAgentNodeRuntime({ scriptPath: agentScript });
    const safeCwd = resolveSafeWorkingDir();
    const resolvedCfgPath = cfgPath || path.join(rootDir, 'data', 'child-session.json');
    const nativeDir = process.env.MEO_NATIVE_DIR
      ? path.resolve(process.env.MEO_NATIVE_DIR)
      : path.dirname(nativeHostPath());

    // Generate invisible VBScript wrapper encoded as UTF-16LE with BOM so wscript.exe preserves
    // Unicode paths (e.g. packaged "妙妙助手.exe" or Chinese Windows usernames) without CP936 mojibake:
    //  1) Sets ELECTRON_RUN_AS_NODE=1, MEO_NATIVE_DIR, and temporary __COMPAT_LAYER=RunAsInvoker
    //     (cleared immediately inside child-session-agent.js via MEO_CLEAR_COMPAT_LAYER=1 so
    //      user-set RUNASADMIN compatibility flags never break child-session agent launch with Win32 740);
    //  2) Scrubs inherited SESSIONNAME=Console so stale Console env never poisons child-session detection;
    //  3) Captures and logs exact Err.Number / Err.Description to child-session-launcher.log (Fail-Loud).
    const vbsContent = buildLauncherVbsContent({
      runtimeExe: rt.exe,
      agentScript,
      cfgPath: resolvedCfgPath,
      safeCwd,
      nativeDir,
      launcherLogPath,
    });
    fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
    fs.writeFileSync(vbsPath, encodeUtf16LeWithBom(vbsContent));
    return { vbsPath, launcherLogPath, runtimeExe: rt.exe, agentScript, safeCwd, nativeDir };
  }

  function installAutostart() {
    if (process.platform !== 'win32') {
      throw new Error('Windows Child Session 仅支持 Windows 平台');
    }
    const lnk = getStartupShortcutPath();
    const { vbsPath, runtimeExe, safeCwd } = ensureLauncherVbs();

    const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
    const wscriptArgs = `//B //Nologo "${vbsPath}"`;
    const ps = [
      '$ws = New-Object -ComObject WScript.Shell;',
      `$s = $ws.CreateShortcut('${lnk.replace(/'/g, "''")}');`,
      `$s.TargetPath = '${wscriptExe.replace(/'/g, "''")}';`,
      `$s.Arguments = '${wscriptArgs.replace(/'/g, "''")}';`,
      `$s.WorkingDirectory = '${safeCwd.replace(/'/g, "''")}';`,
      '$s.WindowStyle = 7;',
      "$s.Description = 'MeoAssistant Child Session Agent (headless node wrapper, exits outside child/RDP session)';",
      '$s.Save();',
    ].join(' ');
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { env: windowsPowerShellEnv(), windowsHide: true, encoding: 'utf8' });
    if (r.status !== 0) {
      throw new Error(`安装子会话启动项失败: ${(r.stderr || r.stdout || '').trim()}`);
    }
    return { ok: true, shortcutPath: lnk, launcherPath: vbsPath, runtimeExe, configPath: cfgPath };
  }

  function installAutostartFallbackIfSafe() {
    if (shuttingDown || tearingDown) return;
    if (typeof autostartInstaller === 'function') {
      try { autostartInstaller(); } catch { /* ignore */ }
      return;
    }
    // Never mutate the real Windows user Startup folder from temp/mocked test directories
    if (isTempTestDir || typeof spawnHost === 'function') return;
    try { if (!isAutostartInstalled()) installAutostart(); } catch { /* ignore */ }
  }

  async function launchAgentInSession(sid, { force = false, manual = false, gen = connGen, lGen = null } = {}) {
    const targetSid = Number(sid || 0);
    if (process.platform !== 'win32' || targetSid <= 1) return { ok: false, skipped: true };
    const isLaunchStale = () => (
      shuttingDown
      || tearingDown
      || gen !== connGen
      || (lGen !== null && lGen !== undefined && lGen !== launchGen)
    );
    if (isLaunchStale()) {
      return { ok: false, skipped: true, reason: 'stale_or_shutting_down' };
    }
    if (!manual && !force && agentLaunchedForSid === targetSid && lastAgentConnected && lastVerifiedHandshakeSeq > 0) {
      return { ok: true, alreadyRunning: true };
    }
    if (agentLaunchInFlight) return { ok: false, skipped: true, reason: 'in_flight' };
    // Enforce per-dispatch uncertainty guard centrally across ALL automatic callers (poll, ensureConnected,
    // login_complete, RPC self-heal) until a verified handshake clears it or the user explicitly retries.
    if (!manual && pendingDispatchUncertain) {
      return { ok: false, skipped: true, reason: 'dispatch_outcome_uncertain' };
    }
    const now = Date.now();
    if (!force && !manual && agentLaunchedForSid === targetSid && (now - agentLaunchAttemptAt) < 4000) {
      return { ok: false, skipped: true, reason: 'cooldown' };
    }
    agentLaunchInFlight = true;
    pendingDispatchUncertain = true;
    // Clear stale pre-launch online flag and advance probe barrier on EVERY real launch (automatic OR manual)
    // so ONLY a brand-new verified handshake strictly AFTER launchBarrierSeq can clear dispatch uncertainty!
    const launchBarrierSeq = ++pingSeq;
    lastAppliedPingSeq = launchBarrierSeq;
    lastAgentConnected = false;
    agentLaunchedForSid = targetSid;
    agentLaunchAttemptAt = now;
    snapshotLogOffsets();
    if (agentLaunchState !== 'timeout') agentLaunchState = 'starting';
    try {
      const { vbsPath, safeCwd } = ensureLauncherVbs();
      const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
      const res = await hostCall('launch_in_session', {
        sessionId: targetSid,
        exe: wscriptExe,
        args: `//B //Nologo "${vbsPath}"`,
        cwd: safeCwd,
      }, 12000);
      if (isLaunchStale()) {
        return { ok: false, skipped: true, reason: 'stale_or_shutting_down' };
      }
      if (lastAgentConnected && lastVerifiedHandshakeSeq > launchBarrierSeq) {
        pendingDispatchUncertain = false;
        return { ok: true, alreadyRunning: true };
      }
      lastLaunchResult = { ...(res || { ok: false }), attemptGen: gen, ts: Date.now() };
      if (res && res.ok) {
        // Keep pendingDispatchUncertain=true until verified ping() confirms this launch completed its lifecycle
        pendingDispatchUncertain = true;
        return res;
      }
      agentLaunchedForSid = 0;
      const errMsg = res?.error || '未知原因';
      const confirmedSafeToRetry = Boolean(res && res.safeToRetry === true);
      pendingDispatchUncertain = !confirmedSafeToRetry;
      lastAgentDiagnostics = collectAgentDiagnosticsSummary();
      // Never revert an already-terminal 'timeout' state back to indefinite 'starting'
      if (agentLaunchState === 'timeout') {
        lastAgentError = `子会话代理上线超时（${errMsg}）`;
      } else if (confirmedSafeToRetry) {
        agentLaunchState = 'failed';
        lastAgentError = `子会话代理跨会话拉起失败：${errMsg}`;
      } else {
        agentLaunchState = 'starting';
        lastAgentError = `子会话代理派发状态未确认（正在继续探测上线状态，为避免重复拉起暂不自动重派）：${errMsg}`;
      }
      emitStatusAsync();
      installAutostartFallbackIfSafe();
      return res || { ok: false };
    } catch (e) {
      if (isLaunchStale() || (lastAgentConnected && lastVerifiedHandshakeSeq > launchBarrierSeq)) {
        return { ok: false, skipped: true, reason: 'stale_or_recovered' };
      }
      agentLaunchedForSid = 0;
      const msg = e?.message || String(e);
      // Host timeout leaves dispatch outcome uncertain -> suppress automatic duplicate launch
      const isTimeout = /超时|timeout/i.test(msg);
      pendingDispatchUncertain = isTimeout;
      lastLaunchResult = { ok: false, error: msg, safeToRetry: !isTimeout, attemptGen: gen, ts: Date.now() };
      lastAgentDiagnostics = collectAgentDiagnosticsSummary();
      if (agentLaunchState !== 'timeout') {
        agentLaunchState = isTimeout ? 'starting' : 'failed';
      }
      lastAgentError = `子会话代理拉起异常：${msg}`;
      emitStatusAsync();
      installAutostartFallbackIfSafe();
      return { ok: false, error: msg };
    } finally {
      agentLaunchInFlight = false;
    }
  }

  function removeAutostart() {
    const lnk = getStartupShortcutPath();
    const vbsPath = getLauncherVbsPath();
    let removed = false;
    if (lnk && fs.existsSync(lnk)) {
      fs.unlinkSync(lnk);
      removed = true;
    }
    if (vbsPath && fs.existsSync(vbsPath)) {
      try { fs.unlinkSync(vbsPath); } catch { /* ignore */ }
    }
    return { ok: true, removed };
  }

  // Self-heal legacy electron.exe shortcuts and recover any stale crash-guarded startup keys (skip ephemeral temp test dirs)
  try {
    if (!isTempTestDir && typeof spawnHost !== 'function' && process.platform === 'win32') {
      if (isAutostartInstalled()) installAutostart();
      if (isNativeHostAvailable()) {
        execFile(nativeHostPath(), ['--disarm-startup-guard'], { windowsHide: true, timeout: 4000 }, () => {});
      }
    }
  } catch { /* non-fatal */ }

  function emitStatusAsync() {
    const seq = ++broadcastSeq;
    const gen = connGen;
    const epGen = endpointGen;
    void getStatus({ _skipResample: true }).then((st) => {
      // Discard stale or out-of-order broadcasts so an older Session 3 status query can NEVER overwrite
      // a newer Session 4 online snapshot.
      if (seq < lastBroadcastSeq) return;
      if (gen !== connGen || epGen !== endpointGen) return;
      if (st?.stale) return;
      lastBroadcastSeq = seq;
      broadcast({ type: 'child_session_updated', status: st });
    }).catch(() => {});
  }

  function stopAgentPoll() {
    agentPollSeq += 1;
    if (agentPollTimer) {
      clearTimeout(agentPollTimer);
      agentPollTimer = null;
    }
  }

  async function refreshHostSessionId(gen = connGen) {
    if (gen !== connGen || shuttingDown || tearingDown || !rdpConnected) return Number(childSessionId || 0);
    if (Number(childSessionId || 0) > 1) return Number(childSessionId);
    if (!hostProc || hostProc.killed) return 0;
    // Coalesce concurrent SID discovery calls for the same connection generation
    if (activeSidRefreshPromise && activeSidRefreshGen === gen) {
      return activeSidRefreshPromise;
    }
    const p = (async () => {
      try {
        const hs = await hostCall('status', {}, 3000);
        // Require an established native connection AND verify no newer authoritative event already populated childSessionId
        if (gen !== connGen || shuttingDown || tearingDown || !rdpConnected || Number(childSessionId || 0) > 1) {
          return Number(childSessionId || 0);
        }
        if (hs?.connected !== true || hasNativeSessionConflict(hs)) return 0;
        const liveSid = Number(hs?.childSessionId || 0);
        if (Number.isInteger(liveSid) && liveSid > 1) {
          childSessionId = liveSid;
          retainedChildSessionId = liveSid;
          if (ownedChildSession) hostOwnedChildSid = liveSid;
          return liveSid;
        }
      } catch { /* non-fatal */ }
      return Number(childSessionId || 0);
    })().finally(() => {
      if (activeSidRefreshPromise === p) {
        activeSidRefreshPromise = null;
        activeSidRefreshGen = -1;
      }
    });
    activeSidRefreshPromise = p;
    activeSidRefreshGen = gen;
    return p;
  }

  function startAgentPoll(gen = connGen, lGen = launchGen) {
    stopAgentPoll();
    const pollId = agentPollSeq;
    let tries = 0;
    const isPollCurrent = () => (
      pollId === agentPollSeq && gen === connGen && lGen === launchGen && !shuttingDown && !tearingDown
    );
    const scheduleNext = () => {
      if (!isPollCurrent()) return;
      const delay = tries < 10 ? 350 : 1000;
      agentPollTimer = setTimeout(async () => {
        agentPollTimer = null;
        if (!isPollCurrent()) return;
        tries += 1;
        // Recover delayed Windows child SID from native host status if connect/login_complete arrived early
        if (rdpConnected && !(Number(childSessionId || 0) > 1)) {
          const recoveredSid = await refreshHostSessionId(gen);
          if (!isPollCurrent()) return;
          if (recoveredSid > 1 && !lastAgentConnected && agentLaunchedForSid !== recoveredSid && !pendingDispatchUncertain) {
            void launchAgentInSession(recoveredSid, { gen, lGen });
          }
        }
        const p = await ping();
        if (!isPollCurrent()) return;
        if (p.connected) {
          emitStatusAsync();
          return;
        }
        if (!rdpConnected && !rdpConnecting) {
          return;
        }
        if (p.sessionMismatch) {
          emitStatusAsync();
        }
        // Self-heal: shared launchAgentInSession enforces pendingDispatchUncertain
        if (rdpConnected && childSessionId > 1 && tries < 24 && !pendingDispatchUncertain && (Date.now() - agentLaunchAttemptAt) >= 4500) {
          void launchAgentInSession(childSessionId, { gen, lGen });
        }
        // After ~5s of waiting with RDP connected, surface Fail-Loud launcher/agent log diagnostics to UI
        if (rdpConnected && tries >= 12 && tries < 24) {
          const diag = collectAgentDiagnosticsSummary();
          if (diag) {
            lastAgentDiagnostics = diag;
            if (!lastAgentError) {
              lastAgentError = '子会话已连接，但代理尚未上线（正在重试，请查看下方诊断信息）';
            }
            emitStatusAsync();
          }
        }
        if (tries >= 24) {
          if (rdpConnected && !lastAgentConnected) {
            const diag = collectAgentDiagnosticsSummary();
            agentLaunchState = agentLaunchState === 'failed' ? 'failed' : 'timeout';
            lastAgentDiagnostics = diag || '本次连接未检测到启动器或代理日志输出（可能被安全软件拦截、任务计划服务异常或可执行文件权限受限）';
            if (!lastAgentError || /正在重试|正在继续探测/.test(lastAgentError)) {
              lastAgentError = '子会话代理上线超时（可点击「重试拉起代理」或先「断开并注销」后重试）';
            }
          }
          emitStatusAsync();
          return;
        }
        scheduleNext();
      }, delay);
      agentPollTimer.unref?.();
    };
    scheduleNext();
  }

  async function retryAgentLaunch() {
    if (process.platform !== 'win32') {
      throw new Error('Windows 子会话仅支持 Windows 平台');
    }
    if (shuttingDown || tearingDown) {
      throw new Error('子会话正在关闭');
    }
    if (!rdpConnected) {
      throw new Error('当前未连接到有效的 Windows 子会话，请先点击「连接子会话」');
    }
    // Never invalidate connGen/launchGen while a launch for this session is already in flight: coalesce cleanly
    if (agentLaunchInFlight) {
      if (!agentPollTimer) startAgentPoll(connGen, launchGen);
      return { ok: true, inFlight: true, status: await getStatus() };
    }
    const baseGen = connGen;
    const entryLaunchAttemptAt = agentLaunchAttemptAt;
    const entryLaunchGen = launchGen;
    let sid = Number(childSessionId || 0);
    if (sid <= 1) {
      sid = await refreshHostSessionId(baseGen);
      if (baseGen !== connGen || shuttingDown || tearingDown || !rdpConnected) {
        throw new Error('子会话连接状态已变更');
      }
      // Recheck launch ownership AFTER awaiting SID discovery: if automatic polling already started
      // or dispatched a new launch during our await, coalesce cleanly instead of resetting diagnostics & double-launching!
      if (agentLaunchInFlight || agentLaunchAttemptAt !== entryLaunchAttemptAt || launchGen !== entryLaunchGen) {
        if (!agentPollTimer) startAgentPoll(connGen, launchGen);
        return { ok: true, inFlight: true, coalesced: true, status: await getStatus() };
      }
      if (lastAgentConnected) {
        return { ok: true, alreadyRunning: true, status: await getStatus() };
      }
    }
    if (sid <= 1) {
      throw new Error('尚未获取到有效的 Windows 子会话 ID，请稍候或先「断开并注销」后重新连接');
    }
    // Bump launchGen (NOT connGen) and advance pingSeq so stale pre-retry probes cannot clear
    // dispatch suppression while concurrent ensureConnected() on the same session continues smoothly!
    launchGen += 1;
    lastAppliedPingSeq = ++pingSeq;
    const gen = connGen;
    const lGen = launchGen;
    stopAgentPoll();
    agentLaunchedForSid = 0;
    agentLaunchAttemptAt = 0;
    resetAgentLaunchDiagnostics({ nextState: 'starting' });
    emitStatusAsync();
    const res = await launchAgentInSession(sid, { force: true, manual: true, gen, lGen });
    if (gen === connGen && lGen === launchGen && !shuttingDown && !tearingDown) {
      startAgentPoll(gen, lGen);
    }
    return { ok: Boolean(res?.ok), launch: res, status: await getStatus() };
  }

  function ensureHostDaemon() {
    if (hostProc && !hostProc.killed) return hostProc;
    if (shuttingDown) {
      throw new Error('子会话正在关闭');
    }
    const exe = nativeHostPath();
    if (typeof spawnHost !== 'function' && !fs.existsSync(exe)) {
      throw new Error('未找到子会话原生宿主程序 (native/meo-childsession-host.exe)，请先构建或检查安装目录');
    }
    const proc = typeof spawnHost === 'function'
      ? spawnHost(exe, ['--host'])
      : spawn(exe, ['--host'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false });
    proc._meoHostInstanceId = ++hostInstanceSeq;
    hostProc = proc;
    // Per-process stdout parsing buffer & current-host guard so late buffered stdout from an
    // exited host A can NEVER corrupt or supersede its replacement host B!
    let procBuf = '';
    proc.stdin.on('error', () => {});
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (hostProc !== proc) return;
      procBuf += chunk;
      let idx;
      while ((idx = procBuf.indexOf('\n')) >= 0) {
        if (hostProc !== proc) return;
        const line = procBuf.slice(0, idx).trim();
        procBuf = procBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (hostProc !== proc) return;
        if (msg.event) {
          handleHostEvent(msg);
          continue;
        }
        const item = hostPending.get(msg.id);
        if (!item) continue;
        hostPending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.ok) item.resolve(msg.result);
        else item.reject(new Error(msg.error || '子会话宿主调用失败'));
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      if (hostProc !== proc) return;
      const t = String(chunk).trim();
      if (t) process.stderr.write(`[childsession-host] ${t}\n`);
    });
    proc.on('exit', () => {
      if (hostProc === proc) {
        hostProc = null;
        for (const item of hostPending.values()) {
          clearTimeout(item.timer);
          item.reject(new Error('子会话宿主进程已退出'));
        }
        hostPending.clear();
        rdpConnected = false;
        rdpConnecting = false;
        lastAgentConnected = false;
        lastVerifiedHandshakeSeq = 0;
        previewVisible = false;
        if (tearingDown) {
          // Do not bump connGen or wipe hostOwnedChildSid mid-teardown so --logoff-session still completes!
          return;
        }
        connGen += 1;
        launchGen += 1;
        lastAppliedPingSeq = ++pingSeq;
        cancelIdleTimer();
        if (Number(childSessionId || 0) > 1) {
          retainedChildSessionId = Number(childSessionId);
          if (ownedChildSession) hostOwnedChildSid = Number(childSessionId);
        }
        childSessionId = null;
        discoveredAgentSessionId = null;
        agentLaunchState = 'idle';
        stopAgentPoll();
        emitStatusAsync();
      }
    });
    return hostProc;
  }

  function handleHostEvent(ev) {
    if (ev.event === 'connecting') {
      rdpConnecting = true;
      lastRdpError = '';
      emitStatusAsync();
    } else if (ev.event === 'connected' || ev.event === 'login_complete') {
      // Treat BOTH active tearingDown AND an in-flight disconnect precheck (activeDisconnectPromise)
      // as teardown-pending so any replacement event (even missing SID) invalidates teardown & old SID!
      const teardownPending = Boolean(tearingDown || activeDisconnectPromise);
      lastReplacementGen += 1;
      rdpConnected = true;
      rdpConnecting = false;
      lastRdpError = '';
      let supersededGen = false;
      if (ev.childSessionId) {
        const nextSid = Number(ev.childSessionId);
        if (Number.isInteger(nextSid) && nextSid > 1) {
          // Authoritative positive SID change or replacement arriving during teardown invalidates prior generation
          if (teardownPending || (Number(childSessionId || 0) > 1 && nextSid !== Number(childSessionId))) {
            connGen += 1;
            launchGen += 1;
            lastAppliedPingSeq = ++pingSeq;
            lastVerifiedHandshakeSeq = 0;
            supersededGen = true;
            cancelIdleTimer();
            lastAgentConnected = false;
            agentLaunchedForSid = 0;
            agentLaunchAttemptAt = 0;
            resetAgentLaunchDiagnostics({ nextState: 'starting' });
          }
          childSessionId = nextSid;
          retainedChildSessionId = nextSid;
          if (ownedChildSession) hostOwnedChildSid = nextSid;
        }
      }
      if (teardownPending && !supersededGen) {
        connGen += 1;
        launchGen += 1;
        lastAppliedPingSeq = ++pingSeq;
        lastVerifiedHandshakeSeq = 0;
        cancelIdleTimer();
        // Clear obsolete active/owned SID when a replacement event arrives without a positive SID,
        // forcing fresh host discovery after teardown unlocks instead of relaunching the old session!
        childSessionId = null;
        hostOwnedChildSid = null;
        discoveredAgentSessionId = null;
        lastAgentConnected = false;
        agentLaunchedForSid = 0;
        agentLaunchAttemptAt = 0;
        resetAgentLaunchDiagnostics({ nextState: 'starting' });
      }
      const gen = connGen;
      const lGen = launchGen;
      if (ev.previewVisible !== undefined) previewVisible = Boolean(ev.previewVisible);
      if (lastAgentConnected) agentLaunchState = 'online';
      else if (agentLaunchState === 'idle') agentLaunchState = 'starting';
      // Launch child-session agent directly into the child session via Task Scheduler RunEx (<0.6s, zero Startup delay)
      if (!teardownPending && childSessionId && childSessionId > 1 && !lastAgentConnected && !pendingDispatchUncertain) {
        if (ev.event === 'login_complete' || agentLaunchedForSid !== childSessionId) {
          void launchAgentInSession(childSessionId, { force: ev.event === 'login_complete', gen, lGen });
        }
      }
      if (!teardownPending) startAgentPoll(gen, lGen);
      emitStatusAsync();
    } else if (ev.event === 'disconnected') {
      rdpConnected = false;
      rdpConnecting = false;
      lastAgentConnected = false;
      lastVerifiedHandshakeSeq = 0;
      previewVisible = false;
      if (tearingDown) {
        // COM Disconnect emits 'disconnected' while runTeardown() is still executing: do NOT bump connGen
        // or wipe hostOwnedChildSid so the in-flight logoff/cleanup finishes cleanly.
        return;
      }
      connGen += 1;
      launchGen += 1;
      lastAppliedPingSeq = ++pingSeq;
      cancelIdleTimer();
      // Preserve verified retained & host-owned SID after ordinary host disconnection so subsequent
      // closeOtherSessions(), disconnect({logoff:true}), and shutdown() still know which SID belongs to us!
      if (Number(childSessionId || 0) > 1) {
        retainedChildSessionId = Number(childSessionId);
        if (ownedChildSession) hostOwnedChildSid = Number(childSessionId);
      }
      childSessionId = null;
      discoveredAgentSessionId = null;
      agentLaunchedForSid = 0;
      agentLaunchAttemptAt = 0;
      stopAgentPoll();
      resetAgentLaunchDiagnostics({ nextState: 'idle' });
      if (ev.reason && Number(ev.reason) > 2) {
        lastRdpError = String(ev.reasonText || `子会话断开 (错误码 ${ev.reason})`);
      }
      emitStatusAsync();
    } else if (ev.event === 'fatal_error' || ev.event === 'logon_error') {
      rdpConnecting = false;
      lastRdpError = `子会话连接出错 (错误码 ${ev.errorCode ?? 'unknown'})`;
      emitStatusAsync();
    } else if (ev.event === 'startup_guard_armed') {
      lastGuardSummary = {
        hkcuGuarded: Boolean(ev.hkcuGuarded),
        hklmGuarded: Boolean(ev.hklmGuarded),
        guardedTasks: Array.isArray(ev.guardedTasks) ? ev.guardedTasks : [],
        ts: Date.now(),
      };
      emitStatusAsync();
    } else if (ev.event === 'preview_changed') {
      previewVisible = Boolean(ev.previewVisible);
      emitStatusAsync();
    }
  }

  function hostCall(method, params = {}, timeoutMs = 15000, { onCancel = null } = {}) {
    return new Promise((resolve, reject) => {
      let proc;
      try { proc = ensureHostDaemon(); } catch (e) { reject(e); return; }
      const id = ++hostSeq;
      const clearCancel = () => {
        if (typeof onCancel === 'function') {
          try { onCancel(null); } catch { /* ignore */ }
        }
      };
      const timer = setTimeout(() => {
        if (hostPending.has(id)) {
          hostPending.delete(id);
          clearCancel();
          reject(new Error(`子会话宿主响应超时：${method}`));
        }
      }, timeoutMs);
      timer.unref?.();
      hostPending.set(id, {
        resolve: (val) => { clearCancel(); resolve(val); },
        reject: (err) => { clearCancel(); reject(err); },
        timer,
      });
      if (typeof onCancel === 'function') {
        try {
          onCancel({
            abort: (abortErr) => {
              if (hostPending.has(id)) {
                hostPending.delete(id);
                clearTimeout(timer);
                clearCancel();
                reject(abortErr || new Error(`子会话宿主调用已取消：${method}`));
              }
            },
          });
        } catch { /* ignore */ }
      }
      try {
        proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (e) {
        clearTimeout(timer);
        hostPending.delete(id);
        clearCancel();
        reject(e);
      }
    });
  }

  async function checkEnvironment() {
    if (process.platform !== 'win32') {
      lastEnv = {
        ok: false,
        unsupported: true,
        osVersion: process.platform,
        is64Bit: process.arch === 'x64' || process.arch === 'arm64',
        isHome: false,
        wtsChildSessionsEnabled: false,
        rdpGpuEnabled: false,
        termService: { exists: false, running: false, status: 'Unsupported' },
        scheduleService: { exists: false, running: false, status: 'Unsupported' },
        childSessionId: null,
        allowBlankPasswordRdp: false,
        configuredFps: config.fps,
        isAdmin: false,
        otherSessions: [],
        allPassed: false,
        canConnect: false,
        issues: ['Windows 子会话仅支持 Windows 平台'],
      };
      return lastEnv;
    }
    const envGen = connGen;
    const checkArgs = ['--check-env', '--no-recover-guard'];
    const appExeArg = resolveAppExeArg();
    if (appExeArg) checkArgs.push(appExeArg);
    const res = await execNativeCli(nativeHostPath(), checkArgs);
    if (envGen === connGen) {
      // Keep environment snapshot SIDs strictly diagnostic & protective (for --keep-sid), NEVER promote
      // authoritative childSessionId or hostOwnedChildSid from a non-authoritative environment snapshot!
      lastEnv = res;
      const envSid = Number(res?.childSessionId || 0);
      if (Number.isInteger(envSid) && envSid > 1) {
        envDiscoveredChildSid = envSid;
      }
    }
    return res;
  }

  async function repairEnvironment({ allowBlankPassword = null, fps = null } = {}) {
    if (process.platform !== 'win32') {
      throw new Error('Windows 子会话一键修复仅支持 Windows 平台');
    }
    const exe = nativeHostPath();
    const args = ['--repair'];
    if (allowBlankPassword !== null && allowBlankPassword !== undefined) {
      args.push(`--allow-blank-password=${allowBlankPassword ? '1' : '0'}`);
    }
    const targetFps = fps ? (Number(fps) >= 60 ? 60 : 30) : config.fps;
    if (targetFps) args.push(`--fps=${targetFps}`);
    const appExeArg = resolveAppExeArg();
    if (appExeArg) args.push(appExeArg);

    const curEnv = await checkEnvironment().catch(() => null);
    let res;
    if (curEnv?.isAdmin) {
      res = await runNativeCli(exe, args, 30000);
    } else {
      // Elevated UAC process may run under a DIFFERENT admin account (Admin B approving for standard User A):
      // restrict elevated repair strictly to HKLM (--scope=hklm), never cache Admin B's env, then run all
      // per-user HKCU updates & final environment refresh exclusively under initiating User A's identity.
      const elevatedArgs = [...args, '--scope=hklm'];
      res = await runNativeCliElevated(exe, elevatedArgs, 60000);
      res = { ...(res || {}) };
      delete res.env;
      if (!Array.isArray(res.actions)) res.actions = [];
      if (!Array.isArray(res.errors)) res.errors = [];
      const userArgs = [
        '--repair-user',
        `--suppress-cdr=${config.suppressCrossDevicePopup !== false ? '1' : '0'}`,
      ];
      if (appExeArg) userArgs.push(appExeArg);
      try {
        const userRes = await runNativeCli(exe, userArgs, 10000);
        if (userRes?.actions?.length) res.actions.push(...userRes.actions);
        if (userRes?.errors?.length) {
          res.errors.push(...userRes.errors);
          res.ok = false;
        }
        res.env = userRes?.env || null;
      } catch (userErr) {
        res.errors.push(`当前用户 HKCU 环境修复/刷新失败: ${userErr?.message || String(userErr)}`);
        res.ok = false;
        res.env = await checkEnvironment().catch(() => null);
      }
    }
    if (res?.env) lastEnv = res.env;
    else lastEnv = await checkEnvironment().catch(() => null);
    // Also ensure autostart shortcut is installed so child session agent auto-connects on login
    try {
      if (!isAutostartInstalled()) installAutostart();
    } catch { /* non-fatal */ }
    emitStatusAsync();
    return res;
  }

  async function setBlankPasswordPolicy(allow = false) {
    if (process.platform !== 'win32') {
      throw new Error('仅支持 Windows 平台');
    }
    const exe = nativeHostPath();
    const args = [`--set-blank-password=${allow ? '1' : '0'}`];
    const curEnv = lastEnv || await checkEnvironment().catch(() => null);
    let res;
    if (curEnv?.isAdmin) {
      res = await execNativeCli(exe, args, 15000);
      if (res?.env) lastEnv = res.env;
      else lastEnv = await checkEnvironment().catch(() => lastEnv);
    } else {
      // Never cache elevated Admin B's environment under standard User A's session
      res = { ...(await runNativeCliElevated(exe, args, 45000) || {}) };
      delete res.env;
      res.env = await checkEnvironment().catch(() => null);
      if (res.env) lastEnv = res.env;
    }
    emitStatusAsync();
    return res;
  }

  async function applyFpsSetting(fps = 30) {
    const clamped = Number(fps) >= 60 ? 60 : 30;
    saveConfig({ fps: clamped });
    if (process.platform !== 'win32' || !isNativeHostAvailable()) {
      return { ok: true, fps: clamped, appliedToRegistry: false };
    }
    const curEnv = lastEnv || await checkEnvironment().catch(() => null);
    if (curEnv?.isAdmin) {
      const res = await runNativeCli(nativeHostPath(), [`--set-fps=${clamped}`], 10000).catch(() => null);
      if (res?.env) lastEnv = res.env;
      return { ok: true, fps: clamped, appliedToRegistry: Boolean(res?.ok) };
    }
    return { ok: true, fps: clamped, appliedToRegistry: false, needsRepairOrAdmin: true };
  }

  async function setCrossDeviceResume(enabled = false) {
    if (process.platform !== 'win32') {
      throw new Error('仅支持 Windows 平台');
    }
    const res = await runNativeCli(nativeHostPath(), [`--set-cross-device-resume=${enabled ? '1' : '0'}`], 10000);
    if (res?.env) lastEnv = res.env;
    else await checkEnvironment().catch(() => {});
    saveConfig({ suppressCrossDevicePopup: !enabled });
    emitStatusAsync();
    return res;
  }

  function cancelIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    idleScheduledAt = 0;
  }

  function scheduleIdlePolicyIfNeeded() {
    cancelIdleTimer();
    const policy = String(config.idlePolicy || 'keep');
    if (policy === 'keep' || getCurrentSessionRunCount() > 0 || (!rdpConnected && !lastAgentConnected)) return;
    const idleGen = connGen;
    const idleEndpointGen = endpointGen;
    const idleRunActivityGen = runActivityGen;
    const idleSid = Number(hostOwnedChildSid || 0);
    const delayMs = Math.max(15000, Number(config.idleTimeoutSec || 300) * 1000);
    idleScheduledAt = Date.now() + delayMs;
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      idleScheduledAt = 0;
      if (
        getCurrentSessionRunCount() > 0
        || idleRunActivityGen !== runActivityGen
        || idleGen !== connGen
        || idleEndpointGen !== endpointGen
        || shuttingDown
        || tearingDown
      ) return;
      try {
        if (policy === 'close_apps') {
          await closeSessionApps({
            waitMs: 2500,
            force: false,
            expectedGen: idleGen,
            expectedEndpointGen: idleEndpointGen,
            expectedRunActivityGen: idleRunActivityGen,
            expectedSessionId: idleSid,
            requireNoActiveRuns: true,
          }).catch(() => {});
        } else if (policy === 'logoff') {
          await disconnect({
            logoff: true,
            expectedGen: idleGen,
            expectedEndpointGen: idleEndpointGen,
            expectedRunActivityGen: idleRunActivityGen,
            expectedSessionId: idleSid,
            requireNoActiveRuns: true,
          }).catch(() => {});
        }
      } catch { /* non-fatal */ }
    }, delayMs);
    idleTimer.unref?.();
    emitStatusAsync();
  }

  function notifyRunStarted(binding = null) {
    const meta = binding?.bridgeMeta || binding || null;
    const hasBoundGen = meta && meta.expectedGen !== undefined && meta.expectedGen !== null;
    const boundGen = hasBoundGen ? Number(meta.expectedGen) : connGen;
    const hasBoundEpGen = meta && meta.expectedEndpointGen !== undefined && meta.expectedEndpointGen !== null;
    const boundEpGen = hasBoundEpGen ? Number(meta.expectedEndpointGen) : endpointGen;
    const boundSid = Number(meta?.expectedSessionId || 0);
    const currentSid = Number(hostOwnedChildSid || childSessionId || 0);
    // Reject stale connection OR stale endpoint bridge registration!
    if (hasBoundGen && boundGen !== connGen) {
      return null;
    }
    if (hasBoundEpGen && boundEpGen !== endpointGen) {
      return null;
    }
    if (boundSid > 1 && currentSid > 1 && boundSid !== currentSid) {
      return null;
    }
    const id = ++runSeq;
    runActivityGen += 1;
    activeRuns.set(id, { id, gen: boundGen, epGen: boundEpGen, sid: boundSid > 1 ? boundSid : currentSid });
    cancelIdleTimer();
    return id;
  }

  function notifyRunFinished(runToken) {
    let entry = null;
    if (arguments.length > 0) {
      // Explicit token supplied: delete ONLY that exact registered run (ignore null/unknown/duplicate tokens!)
      if (runToken === null || runToken === undefined || !activeRuns.has(runToken)) {
        return;
      }
      entry = activeRuns.get(runToken);
      activeRuns.delete(runToken);
    } else if (activeRuns.size > 0) {
      // Zero-argument backward-compatible callers ONLY: pop the oldest registered run (FIFO)
      const first = activeRuns.values().next().value;
      if (first) {
        entry = first;
        activeRuns.delete(first.id);
      }
    }
    if (!entry) return;
    runActivityGen += 1;
    const currentSid = Number(hostOwnedChildSid || childSessionId || 0);
    const sameSession = (entry.gen === connGen)
      && (entry.epGen === endpointGen)
      && (entry.sid <= 1 || currentSid === entry.sid);
    if (sameSession && getCurrentSessionRunCount() === 0) {
      scheduleIdlePolicyIfNeeded();
    }
  }

  async function closeSessionApps(opts = {}) {
    const autoGuardOpts = {
      requireNoActiveRuns: Boolean(opts?.requireNoActiveRuns),
      expectedRunActivityGen: opts?.expectedRunActivityGen ?? null,
    };
    if (isAutoCleanupSuperseded(autoGuardOpts)) {
      return { ok: false, skipped: true, reason: 'active_runs_present' };
    }
    const rpcOpts = {};
    if (opts?.expectedGen !== undefined && opts?.expectedGen !== null) rpcOpts.expectedGen = opts.expectedGen;
    if (opts?.expectedEndpointGen !== undefined && opts?.expectedEndpointGen !== null) rpcOpts.expectedEndpointGen = opts.expectedEndpointGen;
    if (Number(opts?.expectedSessionId || 0) > 0) rpcOpts.expectedSessionId = Number(opts.expectedSessionId);
    if (opts?.requireNoActiveRuns) rpcOpts.requireNoActiveRuns = true;
    if (opts?.expectedRunActivityGen !== undefined && opts?.expectedRunActivityGen !== null) {
      rpcOpts.expectedRunActivityGen = opts.expectedRunActivityGen;
    }
    try {
      return await rpc('closeSessionApps', {
        waitMs: Math.max(500, Math.min(6000, Number(opts?.waitMs || 2500))),
        force: Boolean(opts?.force),
      }, 10000, rpcOpts);
    } catch (err) {
      if (err?.reason === 'active_runs_present') {
        return { ok: false, skipped: true, reason: 'active_runs_present' };
      }
      throw err;
    }
  }

  async function ensureConnected({ timeoutMs = 30000 } = {}) {
    // Capture generation BEFORE the initial ping so any concurrent connect/disconnect invalidates this attempt immediately
    const initialGen = connGen;
    const p0 = await ping();
    if (connGen !== initialGen || shuttingDown || tearingDown) {
      throw new Error('子会话连接状态已变更');
    }
    const isRealWindowsSession = process.platform === 'win32' && (isNativeHostAvailable() || typeof spawnHost === 'function') && Number(p0.info?.sessionId || 0) > 1;
    // GAP-38: If the child-session agent is alive inside a Disconnected Windows RDP session (e.g. after app restart or idle keep),
    // SendInput returns ERROR_ACCESS_DENIED (5) until the RDP host re-attaches and activates the session desktop!
    if (p0.connected && (!isRealWindowsSession || rdpConnected)) {
      return { ok: true, alreadyConnected: true, info: p0.info };
    }
    if (process.platform !== 'win32' || (!isNativeHostAvailable() && typeof spawnHost !== 'function')) {
      if (p0.connected) return { ok: true, alreadyConnected: true, info: p0.info };
      throw new Error('Windows 子会话代理未连接且当前环境不支持自动拉起子会话');
    }
    let didInitiateConnect = false;
    let trackedGen = initialGen;
    if (!rdpConnected && !rdpConnecting) {
      didInitiateConnect = true;
      await connect({ showPreview: false, _onGenReserved: (g) => { trackedGen = g; } });
      if (!trackedGen || connGen !== trackedGen || shuttingDown || tearingDown) {
        throw new Error('子会话连接状态已变更');
      }
    } else if (rdpConnected && childSessionId > 1 && !p0.connected) {
      // Existing RDP session without agent: actively re-launch agent (shared guard enforces pendingDispatchUncertain)
      void launchAgentInSession(childSessionId, { force: true, gen: trackedGen });
    }
    const deadline = Date.now() + Math.max(200, Number(timeoutMs || 30000));
    let retryCount = 0;
    while (Date.now() < deadline) {
      if (shuttingDown || tearingDown || connGen !== trackedGen) {
        throw new Error('子会话连接状态已变更');
      }
      if (rdpConnected && !(Number(childSessionId || 0) > 1)) {
        await refreshHostSessionId(trackedGen);
        if (shuttingDown || tearingDown || connGen !== trackedGen) {
          throw new Error('子会话连接状态已变更');
        }
      }
      const p = await ping();
      if (shuttingDown || tearingDown || connGen !== trackedGen) {
        throw new Error('子会话连接状态已变更');
      }
      const realSid = Number(p.info?.sessionId || 0) > 1;
      if (p.connected && (!realSid || rdpConnected)) {
        return { ok: true, autoConnected: true, reattachedRdp: Boolean(p0.connected), info: p.info };
      }
      const errNow = effectiveLastError();
      if (!rdpConnected && !rdpConnecting && errNow) {
        throw new Error(`自动连接 Windows 子会话失败：${errNow}`);
      }
      if (rdpConnected && childSessionId > 1 && !pendingDispatchUncertain && retryCount < 4 && (Date.now() - agentLaunchAttemptAt) >= 4500) {
        retryCount += 1;
        void launchAgentInSession(childSessionId, { force: true, gen: trackedGen });
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    if (shuttingDown || tearingDown || connGen !== trackedGen) {
      throw new Error('子会话连接状态已变更');
    }
    const diagHint = lastAgentDiagnostics || effectiveLastError();
    const timedOutSid = Number(hostOwnedChildSid || 0);
    // Always finalize terminal state on timeout even if we keep a preview-visible session open
    if (rdpConnected && !lastAgentConnected) {
      agentLaunchState = agentLaunchState === 'failed' ? 'failed' : 'timeout';
      if (!lastAgentDiagnostics) {
        lastAgentDiagnostics = collectAgentDiagnosticsSummary()
          || '自动连接等待子会话代理上线超时，请点击「重试拉起代理」或检查任务计划服务';
      }
      if (!lastAgentError) {
        lastAgentError = '子会话代理上线超时（可点击「重试拉起代理」或先「断开并注销」后重试）';
      }
      emitStatusAsync();
    }
    // Never leave an orphaned zombie RDP session hanging when THIS connection attempt times out with no agent & no active runs
    if (connGen === trackedGen && rdpConnected && !lastAgentConnected && getCurrentSessionRunCount() === 0 && (didInitiateConnect || !previewVisible)) {
      await disconnect({
        logoff: timedOutSid > 1,
        expectedGen: trackedGen,
        expectedSessionId: timedOutSid,
        requireNoActiveRuns: true,
        requireAgentOffline: true,
      }).catch(() => {});
    }
    throw new Error(`自动连接 Windows 子会话超时（${(didInitiateConnect || !previewVisible) ? '已自动清理空会话' : '已保留预览会话'}${diagHint ? `；诊断：${diagHint}` : '，请检查「子会话」页环境检测并重试'}）`);
  }

  async function cleanSessionPopups() {
    return rpc('sanitizeDesktop', { closeApps: config.closeApps || [] }, 8000);
  }

  async function listStartupItems() {
    if (process.platform !== 'win32' || !isNativeHostAvailable()) {
      return { ok: true, isAdmin: false, logonTasks: [], hkcuRun: [], hklmRun: [] };
    }
    return runNativeCli(nativeHostPath(), ['--list-startup-items'], 12000);
  }

  async function launchElevatedGuardIfNeeded(excludedItems = []) {
    if (process.platform !== 'win32' || !isNativeHostAvailable()) return { ok: false, skipped: true };
    const exe = nativeHostPath();
    const readyFile = path.join(os.tmpdir(), `meo_guard_ready_${process.pid}_${Date.now()}.json`);
    const cliArgs = ['--elevated-guard', '--duration-ms=22000', `--ready-file=${readyFile}`];
    if (Array.isArray(excludedItems) && excludedItems.length > 0) {
      cliArgs.push(`--exclude=${excludedItems.join('|')}`);
    }
    const argStringPs = joinWindowsCliArgs(cliArgs).replace(/'/g, "''");
    const ps = `Start-Process -FilePath '${exe.replace(/'/g, "''")}' -ArgumentList '${argStringPs}' -Verb RunAs -WindowStyle Hidden`;
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
        env: windowsPowerShellEnv(),
        windowsHide: true,
        timeout: 15000,
      }, (err) => {
        if (err) {
          resolve({ ok: false, canceled: /canceled|取消|1223/i.test(String(err.message || '')) });
          return;
        }
        const deadline = Date.now() + 8000;
        const poll = () => {
          if (fs.existsSync(readyFile)) {
            let info = null;
            try { info = JSON.parse(fs.readFileSync(readyFile, 'utf8')); } catch { /* ignore */ }
            try { fs.unlinkSync(readyFile); } catch { /* ignore */ }
            resolve({ ok: true, info });
            return;
          }
          if (Date.now() >= deadline) {
            resolve({ ok: false, timeout: true });
            return;
          }
          setTimeout(poll, 120);
        };
        poll();
      });
    });
  }

  async function connect({ resolution = '', fps = 0, showPreview = null, cleanStartup = null, guardAdminStartup = null, _onGenReserved = null } = {}) {
    if (process.platform !== 'win32') {
      throw new Error('Windows 子会话仅支持 Windows 平台');
    }
    if (shuttingDown || tearingDown) {
      throw new Error('子会话正在关闭');
    }
    const useCleanStartup = cleanStartup !== null && cleanStartup !== undefined
      ? Boolean(cleanStartup)
      : config.cleanStartup !== false;
    const useAdminGuard = guardAdminStartup !== null && guardAdminStartup !== undefined
      ? Boolean(guardAdminStartup)
      : Boolean(config.guardAdminStartup);

    if (resolution || fps || (cleanStartup !== null && cleanStartup !== undefined) || (guardAdminStartup !== null && guardAdminStartup !== undefined)) {
      saveConfig({
        ...(resolution ? { resolution } : {}),
        ...(fps ? { fps } : {}),
        ...(cleanStartup !== null && cleanStartup !== undefined ? { cleanStartup: useCleanStartup } : {}),
        ...(guardAdminStartup !== null && guardAdminStartup !== undefined ? { guardAdminStartup: useAdminGuard } : {}),
      });
    } else {
      persist();
    }

    // Preserve existing connection & dispatch-uncertainty state across equivalent same-session connect() calls
    if (rdpConnected && hostProc && !hostProc.killed) {
      if (typeof _onGenReserved === 'function') _onGenReserved(connGen);
      if (showPreview !== null && showPreview !== undefined && Boolean(showPreview) !== previewVisible) {
        await setPreview(Boolean(showPreview)).catch(() => {});
      }
      if (!lastAgentConnected && !agentPollTimer) {
        startAgentPoll(connGen, launchGen);
      }
      return await getStatus();
    }
    if (rdpConnecting && activeConnectPromise) {
      if (typeof _onGenReserved === 'function') _onGenReserved(connGen);
      return await activeConnectPromise;
    }

    // Reserve generation BEFORE the first async boundary and clear previous ownership/timers cleanly
    connGen += 1;
    launchGen += 1;
    lastReplacementGen += 1;
    lastAppliedPingSeq = ++pingSeq;
    lastVerifiedHandshakeSeq = 0;
    const gen = connGen;
    const lGen = launchGen;
    if (typeof _onGenReserved === 'function') _onGenReserved(gen);
    stopAgentPoll();
    cancelIdleTimer();
    lastRdpError = '';
    lastGuardSummary = null;
    agentLaunchedForSid = 0;
    agentLaunchAttemptAt = 0;
    lastAgentConnected = false;
    rdpConnected = false;
    childSessionId = null;
    hostOwnedChildSid = null;
    discoveredAgentSessionId = null;
    resetAgentLaunchDiagnostics({ nextState: 'starting' });
    rdpConnecting = true;
    ownedChildSession = true;
    emitStatusAsync();

    const assertStillCurrent = () => {
      if (shuttingDown || tearingDown || gen !== connGen) {
        throw new Error('子会话连接已取消或已被新连接取代');
      }
    };

    const runConnect = async () => {
      try {
        const curEnv = lastEnv || (typeof spawnHost === 'function' ? null : await checkEnvironment().catch(() => null));
        assertStillCurrent();

        // Proactively suppress Win11 CrossDeviceResume multi-session logon error box (HKCU, zero UAC required)
        if (config.suppressCrossDevicePopup !== false && isNativeHostAvailable() && typeof spawnHost !== 'function') {
          try {
            if (curEnv?.hasCrossDeviceResume && curEnv?.crossDeviceResumeEnabled) {
              const supRes = await runNativeCli(nativeHostPath(), ['--set-cross-device-resume=0'], 8000);
              if (gen === connGen && supRes?.env) lastEnv = supRes.env;
            }
          } catch { /* non-fatal */ }
        }
        assertStillCurrent();

        // Optional elevated logon-window guard when user opted in and host is currently non-admin
        const excludedIds = Array.isArray(config.excludedStartupItems) ? config.excludedStartupItems : [];
        if (useCleanStartup && useAdminGuard && !curEnv?.isAdmin && typeof spawnHost !== 'function') {
          await launchElevatedGuardIfNeeded(excludedIds).catch(() => {});
        }
        assertStillCurrent();

        // Prepare headless agent launcher script before connecting (launched instantly on login_complete via Task Scheduler RunEx)
        try {
          ensureLauncherVbs();
        } catch { /* non-fatal */ }

        const parsed = parseResolution(config.resolution);
        const wantPreview = showPreview !== null && showPreview !== undefined
          ? Boolean(showPreview)
          : Boolean(config.showPreviewOnConnect);

        const hostRes = await hostCall('connect', {
          width: parsed.width,
          height: parsed.height,
          showPreview: wantPreview,
          cleanShell: useCleanStartup,
          guardLogonTasks: config.guardLogonTasks !== false,
          excludedTaskPaths: excludedIds,
        }, 15000);
        // Stale attempt MUST NOT touch shared flags or active poll timers belonging to a newer generation
        assertStillCurrent();
        const existingAuthoritativeSid = Number(childSessionId || 0);
        if (hostRes?.connected === true) {
          rdpConnected = true;
          rdpConnecting = false;
          const resSid = Number(hostRes?.childSessionId || 0);
          // Never accept conflicting native snapshots or overwrite an authoritative positive SID from login_complete!
          if (!hasNativeSessionConflict(hostRes) && existingAuthoritativeSid <= 1 && Number.isInteger(resSid) && resSid > 1) {
            childSessionId = resSid;
            retainedChildSessionId = resSid;
            hostOwnedChildSid = resSid;
            if (agentLaunchedForSid !== childSessionId && !pendingDispatchUncertain) {
              void launchAgentInSession(childSessionId, { gen, lGen });
            }
          }
        }
        if (existingAuthoritativeSid <= 1 || hostRes?.previewVisible !== undefined) {
          previewVisible = Boolean(hostRes?.previewVisible);
        }
        if (!lastAgentConnected) {
          startAgentPoll(gen, lGen);
        }
        emitStatusAsync();
        return await getStatus();
      } catch (e) {
        if (gen === connGen && !shuttingDown && !tearingDown) {
          rdpConnecting = false;
          if (!rdpConnected) agentLaunchState = 'idle';
          lastRdpError = e.message || String(e);
          emitStatusAsync();
        }
        throw e;
      }
    };

    const p = runConnect().finally(() => {
      if (activeConnectPromise === p) activeConnectPromise = null;
    });
    activeConnectPromise = p;
    return p;
  }

  async function disconnect({
    logoff = null,
    budgetMs = 0,
    deadlineAt = 0,
    cancelToken = null,
    expectedGen = null,
    expectedEndpointGen = null,
    expectedRunActivityGen = null,
    expectedSessionId = 0,
    requireNoActiveRuns = false,
    requireAgentOffline = false,
  } = {}) {
    const autoGuardOpts = { requireNoActiveRuns, expectedRunActivityGen };
    const isEndpointStale = () => (
      expectedEndpointGen !== null && expectedEndpointGen !== undefined && expectedEndpointGen !== endpointGen
    );
    if (expectedGen !== null && expectedGen !== undefined && expectedGen !== connGen) {
      return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_generation' };
    }
    if (isEndpointStale()) {
      return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_endpoint' };
    }
    if (isAutoCleanupSuperseded(autoGuardOpts)) {
      return { ...(await getStatus()), ok: false, skipped: true, reason: 'active_runs_present' };
    }
    if (requireAgentOffline && lastAgentConnected) {
      return { ...(await getStatus()), ok: false, skipped: true, reason: 'agent_recovered' };
    }
    const currentKnownSid = Number(childSessionId || hostOwnedChildSid || retainedChildSessionId || 0);
    if (expectedSessionId > 0 && currentKnownSid > 1 && currentKnownSid !== Number(expectedSessionId)) {
      return { ...(await getStatus()), ok: false, skipped: true, reason: 'session_id_mismatch' };
    }
    const doLogoff = logoff !== null && logoff !== undefined
      ? Boolean(logoff)
      : Boolean(config.logoffOnDisconnect);

    const effectiveCallerDeadline = (() => {
      const cands = [];
      if (Number(deadlineAt) > 0) cands.push(Number(deadlineAt));
      else if (Number(budgetMs) > 0) cands.push(Date.now() + Number(budgetMs));
      if (shutdownTeardownDeadlineAt > 0) cands.push(shutdownTeardownDeadlineAt);
      return cands.length > 0 ? Math.min(...cands) : 0;
    })();

    // Serialize/coalesce concurrent disconnects so a slower teardown can never clear tearingDown or
    // disconnect a replacement session started after a faster disconnect finished.
    while (activeDisconnectPromise) {
      if (!doLogoff || activeDisconnectLogoff) {
        if (effectiveCallerDeadline > 0 && activeTeardownControl) {
          activeTeardownControl.applyDeadline(effectiveCallerDeadline);
        }
        return activeDisconnectPromise;
      }
      const prevRes = await activeDisconnectPromise.catch(() => null);
      if (prevRes && (prevRes.reason === 'stale_generation' || prevRes.reason === 'session_id_mismatch')) {
        return prevRes;
      }
      if (expectedGen !== null && expectedGen !== undefined && expectedGen !== connGen) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_generation' };
      }
      if (isEndpointStale()) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_endpoint' };
      }
      // If a brand-new connect() already incremented connGen after the prior disconnect finished, do not kill it
      if (connGen !== lastDisconnectEndGen) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_generation' };
      }
      if (isAutoCleanupSuperseded(autoGuardOpts)) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'active_runs_present' };
      }
      if (requireAgentOffline && lastAgentConnected) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'agent_recovered' };
      }
      if (!rdpConnected && !rdpConnecting && !hostOwnedChildSid) {
        // Explicit logoff requested without verified host ownership: report downgrade honestly!
        return {
          ...(await getStatus()),
          ok: false,
          skipped: false,
          logoffConfirmed: false,
          logoffDowngraded: true,
          reason: 'unverified_session_ownership',
        };
      }
    }

    const initialDeadlineAt = (() => {
      const cands = [];
      if (Number(deadlineAt) > 0) cands.push(Number(deadlineAt));
      else if (Number(budgetMs) > 0) cands.push(Date.now() + Number(budgetMs));
      if (shutdownTeardownDeadlineAt > 0) cands.push(shutdownTeardownDeadlineAt);
      return cands.length > 0 ? Math.min(...cands) : 0;
    })();

    const teardownCtrl = {
      skipRpc: false,
      activePreCheck: null,
      activeReq: null,
      activeHostDisc: null,
      activeCli: null,
      deadlineAt: initialDeadlineAt,
      nativeReserveMs: 0,
      cliReserveMs: 0,
      nonNativeTimer: null,
      hostDiscTimer: null,
      cliTimer: null,
      clearTimers() {
        if (this.nonNativeTimer) { clearTimeout(this.nonNativeTimer); this.nonNativeTimer = null; }
        if (this.hostDiscTimer) { clearTimeout(this.hostDiscTimer); this.hostDiscTimer = null; }
        if (this.cliTimer) { clearTimeout(this.cliTimer); this.cliTimer = null; }
      },
      remainingMs() {
        return this.deadlineAt > 0 ? Math.max(0, this.deadlineAt - Date.now()) : Infinity;
      },
      nonNativeRemainingMs() {
        if (this.deadlineAt <= 0) return Infinity;
        return Math.max(0, (this.deadlineAt - this.nativeReserveMs) - Date.now());
      },
      abortNonNative() {
        this.skipRpc = true;
        if (this.activePreCheck) {
          try { this.activePreCheck.abort(new Error('teardown_precheck_budget_reached')); } catch { /* ignore */ }
          this.activePreCheck = null;
        }
        if (this.activeReq) {
          try { this.activeReq.abort(new Error('teardown_cleanup_budget_reached')); } catch { /* ignore */ }
          this.activeReq = null;
        }
      },
      abortHostDisconnect() {
        if (this.activeHostDisc) {
          try { this.activeHostDisc.abort(new Error('teardown_host_disconnect_budget_reached')); } catch { /* ignore */ }
          this.activeHostDisc = null;
        }
      },
      abortCli() {
        if (this.activeCli) {
          try { this.activeCli.abort(new Error('teardown_cli_budget_reached')); } catch { /* ignore */ }
          this.activeCli = null;
        }
      },
      applyDeadline(newDeadlineAt, { abortForUpgrade = false } = {}) {
        if (!newDeadlineAt || newDeadlineAt <= 0) return;
        const effectiveDeadline = this.deadlineAt > 0 ? Math.min(this.deadlineAt, newDeadlineAt) : newDeadlineAt;
        this.deadlineAt = effectiveDeadline;
        const totalRem = Math.max(0, effectiveDeadline - Date.now());
        // Never extend past effectiveDeadline: strictly partition totalRem into non-native, host disconnect, and CLI!
        if (abortForUpgrade) {
          this.nativeReserveMs = totalRem;
          this.cliReserveMs = 0;
        } else {
          this.nativeReserveMs = Math.min(totalRem, Math.max(Math.floor(totalRem * 0.55), Math.min(totalRem, 420)));
          this.cliReserveMs = Math.min(this.nativeReserveMs, Math.max(Math.floor(this.nativeReserveMs * 0.55), Math.min(this.nativeReserveMs, 240)));
        }
        this.clearTimers();
        const nonNativeCutoff = Math.max(0, (effectiveDeadline - this.nativeReserveMs) - Date.now());
        if (nonNativeCutoff === 0) {
          this.abortNonNative();
        } else {
          this.nonNativeTimer = setTimeout(() => {
            this.nonNativeTimer = null;
            this.abortNonNative();
          }, nonNativeCutoff);
          this.nonNativeTimer.unref?.();
        }
        const hostDiscCutoff = Math.max(0, (effectiveDeadline - this.cliReserveMs) - Date.now());
        if (hostDiscCutoff === 0) {
          this.abortHostDisconnect();
        } else {
          this.hostDiscTimer = setTimeout(() => {
            this.hostDiscTimer = null;
            this.abortHostDisconnect();
          }, hostDiscCutoff);
          this.hostDiscTimer.unref?.();
        }
        const cliCutoff = Math.max(0, effectiveDeadline - Date.now());
        if (cliCutoff === 0) {
          this.abortCli();
        } else {
          this.cliTimer = setTimeout(() => {
            this.cliTimer = null;
            this.abortCli();
          }, cliCutoff);
          this.cliTimer.unref?.();
        }
      },
    };
    if (teardownCtrl.deadlineAt > 0) {
      teardownCtrl.applyDeadline(teardownCtrl.deadlineAt);
    }

    const runTeardown = async () => {
      // Snapshot generation, endpointGen, host identity, replacementGen, and target SID BEFORE the first await!
      const entryGen = connGen;
      const entryEndpointGen = endpointGen;
      const entryHostInstanceId = hostProc?._meoHostInstanceId || 0;
      const entryReplacementGen = lastReplacementGen;
      const entryActiveHostSid = Number(childSessionId || 0);
      const entryOwnedSidToLogoff = expectedSessionId > 0
        ? (Number(hostOwnedChildSid || 0) === Number(expectedSessionId) ? Number(expectedSessionId) : 0)
        : Number(hostOwnedChildSid || 0);
      const targetOwnershipSid = expectedSessionId > 0
        ? Number(expectedSessionId)
        : (entryActiveHostSid > 1 ? entryActiveHostSid : entryOwnedSidToLogoff);

      // Revalidate native host ownership BEFORE bumping connGen or issuing ANY destructive agent RPC
      if (hostProc && !hostProc.killed && targetOwnershipSid > 1 && !teardownCtrl.skipRpc) {
        const nonNativeRem = teardownCtrl.nonNativeRemainingMs();
        const preCheckTimeoutMs = Number.isFinite(nonNativeRem)
          ? Math.min(350, Math.max(100, Math.floor(nonNativeRem * 0.4)))
          : 1500;
        if (nonNativeRem >= 80) {
          const preHostSt = await hostCall('status', {}, preCheckTimeoutMs, {
            onCancel: (h) => { teardownCtrl.activePreCheck = h; },
          }).catch(() => null);
          if (preHostSt && preHostSt.connected === true) {
            const liveHostSid = Number(preHostSt.childSessionId || 0);
            if (hasNativeSessionConflict(preHostSt) || (Number.isInteger(liveHostSid) && liveHostSid > 1 && liveHostSid !== targetOwnershipSid)) {
              return {
                ...(await getStatus()),
                ok: false,
                skipped: true,
                reason: 'session_id_mismatch',
                expectedSessionId: targetOwnershipSid,
                actualSessionId: liveHostSid || null,
              };
            }
          }
        }
      }

      // Narrowly validated fallback: if the exact entry host disconnected and/or exited during status precheck
      // with ZERO replacement events (connect/connected/login_complete) and verified hostOwnedChildSid intact,
      // proceed directly to CLI logoff for that original verified SID!
      const hostExitedDuringPreCheck = Boolean(
        entryHostInstanceId > 0
        && !hostProc
        && lastReplacementGen === entryReplacementGen
        && entryOwnedSidToLogoff > 1
        && Number(hostOwnedChildSid || 0) === entryOwnedSidToLogoff
        && (expectedGen === null || expectedGen === undefined || expectedGen === entryGen),
      );

      // Unconditionally revalidate generation, endpoint, target SID, and automatic-cleanup eligibility after async pre-check!
      if (!hostExitedDuringPreCheck && (connGen !== entryGen || (expectedGen !== null && expectedGen !== undefined && expectedGen !== connGen))) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_generation' };
      }
      if (isEndpointStale()) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_endpoint' };
      }
      const postCheckSid = Number(childSessionId || hostOwnedChildSid || 0);
      if (targetOwnershipSid > 1 && postCheckSid > 1 && postCheckSid !== targetOwnershipSid) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'session_id_mismatch' };
      }
      if (isAutoCleanupSuperseded(autoGuardOpts)) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'active_runs_present' };
      }
      if (requireAgentOffline && lastAgentConnected) {
        return { ...(await getStatus()), ok: false, skipped: true, reason: 'agent_recovered' };
      }

      const teardownGen = ++connGen;
      launchGen += 1;
      lastAppliedPingSeq = ++pingSeq;
      tearingDown = true;
      stopAgentPoll();
      cancelIdleTimer();
      try {
        const isCancelled = () => (
          Boolean(cancelToken && cancelToken.cancelled)
          || teardownGen !== connGen
          || isEndpointStale()
          || isAutoCleanupSuperseded(autoGuardOpts)
        );
        const activeHostSid = entryActiveHostSid;
        const ownedSidToLogoff = entryOwnedSidToLogoff;

        // Never send destructive cleanup RPCs to an unverified, mismatched, host-exited, or reconfigured endpoint!
        const wasManagedSession = ownedChildSession || rdpConnected || rdpConnecting || activeHostSid > 1;
        const canSendCleanupRpc = !hostExitedDuringPreCheck && (
          wasManagedSession
            ? (lastAgentConnected && activeHostSid > 1)
            : lastAgentConnected
        );
        const rpcBindOpts = {
          expectedGen: teardownGen,
          expectedEndpointGen: entryEndpointGen,
          allowDuringTeardown: true,
          onRequest: (req) => { teardownCtrl.activeReq = req; },
          ...(activeHostSid > 1 ? { expectedSessionId: activeHostSid } : {}),
        };
        const canRunCleanupRpcNow = () => (
          !isCancelled()
          && !teardownCtrl.skipRpc
          && endpointGen === entryEndpointGen
          && teardownCtrl.nonNativeRemainingMs() >= 100
        );
        if (canSendCleanupRpc && canRunCleanupRpcNow()) {
          if (doLogoff) {
            const nnRem1 = teardownCtrl.nonNativeRemainingMs();
            const closeAppsTimeoutMs = Number.isFinite(nnRem1) ? Math.min(450, Math.max(120, Math.floor(nnRem1 * 0.6))) : 6000;
            const closeAppsWaitMs = Number.isFinite(nnRem1) ? Math.min(300, Math.max(80, closeAppsTimeoutMs - 100)) : 2200;
            await rpc('closeSessionApps', { waitMs: closeAppsWaitMs, force: false }, closeAppsTimeoutMs, rpcBindOpts).catch(() => {});
            if (canRunCleanupRpcNow()) {
              const nnRem2 = teardownCtrl.nonNativeRemainingMs();
              const stopTimeoutMs = Number.isFinite(nnRem2) ? Math.min(260, Math.max(100, Math.floor(nnRem2 * 0.55))) : 1500;
              await rpc('shutdown', {}, stopTimeoutMs, rpcBindOpts).catch(() => {
                if (!canRunCleanupRpcNow()) return;
                const nnRem3 = teardownCtrl.nonNativeRemainingMs();
                const relTimeoutMs = Number.isFinite(nnRem3) ? Math.min(220, Math.max(100, nnRem3)) : 1500;
                return rpc('releaseAll', {}, relTimeoutMs, rpcBindOpts).catch(() => {});
              });
            }
          } else {
            const nnRem = teardownCtrl.nonNativeRemainingMs();
            const relTimeoutMs = Number.isFinite(nnRem) ? Math.min(300, Math.max(100, nnRem)) : 1500;
            await rpc('releaseAll', {}, relTimeoutMs, rpcBindOpts).catch(() => {});
          }
        }
        // Revalidate stale endpoint & active runs immediately BEFORE destructive native disconnect/logoff!
        if (isEndpointStale()) {
          return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_endpoint' };
        }
        if (isAutoCleanupSuperseded(autoGuardOpts)) {
          return { ...(await getStatus()), ok: false, skipped: true, reason: 'active_runs_present' };
        }
        // Require a positive verified host-owned SID before requesting native logoff (treat missing ownership as disconnect-only)
        const effectiveLogoff = doLogoff && ownedSidToLogoff > 1;
        const remForHostDisc = teardownCtrl.remainingMs();
        const hostDiscSlice = Number.isFinite(remForHostDisc) ? Math.max(0, remForHostDisc - teardownCtrl.cliReserveMs) : 8000;
        const hostDiscTimeoutMs = Number.isFinite(remForHostDisc)
          ? Math.max(80, Math.min(1200, hostDiscSlice))
          : 8000;
        let nativeRefusedMismatch = false;
        let hostDiscRes = null;
        if (!isCancelled() && hostProc && !hostProc.killed && (!Number.isFinite(remForHostDisc) || hostDiscSlice >= 60)) {
          hostDiscRes = await hostCall('disconnect', {
            logoff: effectiveLogoff,
            expectedSessionId: effectiveLogoff ? ownedSidToLogoff : (expectedSessionId > 0 ? Number(expectedSessionId) : (activeHostSid > 1 ? activeHostSid : 0)),
          }, hostDiscTimeoutMs, {
            onCancel: (h) => { teardownCtrl.activeHostDisc = h; },
          }).catch(() => null);
          if (hostDiscRes && hostDiscRes.skipped && hostDiscRes.reason === 'session_id_mismatch') {
            nativeRefusedMismatch = true;
          }
        }
        // Honor explicit native mismatch refusal: abort destructive fallback, preserve current state, and surface skipped outcome
        if (nativeRefusedMismatch) {
          return { ...(await getStatus()), ok: false, skipped: true, reason: 'session_id_mismatch' };
        }
        const hostConfirmedLogoff = Boolean(
          effectiveLogoff
          && hostDiscRes
          && hostDiscRes.ok !== false
          && hostDiscRes.logoffConfirmed === true,
        );
        // Guarantee exact WTS logoff strictly for host-verified owned child sessions when native host did not already confirm it
        let cliLogoffRes = null;
        if (!isCancelled() && effectiveLogoff && !hostConfirmedLogoff && process.platform === 'win32' && (isNativeHostAvailable() || typeof runCli === 'function')) {
          const remForCli = teardownCtrl.remainingMs();
          if (!Number.isFinite(remForCli) || remForCli >= 50) {
            const logoffCliTimeoutMs = Number.isFinite(remForCli) ? Math.max(80, Math.min(1500, remForCli)) : 8000;
            cliLogoffRes = await execNativeCli(nativeHostPath(), [`--logoff-session=${ownedSidToLogoff}`], logoffCliTimeoutMs, {
              onCancel: (h) => { teardownCtrl.activeCli = h; },
            }).catch((err) => ({
              ok: false,
              error: err?.message || String(err),
            }));
          }
        }
        const cliConfirmedLogoff = Boolean(
          effectiveLogoff
          && cliLogoffRes
          && cliLogoffRes.ok === true
          && !cliLogoffRes.skipped,
        );
        const logoffConfirmed = Boolean(!isCancelled() && effectiveLogoff && (hostConfirmedLogoff || cliConfirmedLogoff));

        // If a replacement session superseded this teardown mid-flight, refuse cleanly (do NOT claim ok:true!)
        if (teardownGen !== connGen) {
          return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_generation' };
        }
        if (isEndpointStale()) {
          return { ...(await getStatus()), ok: false, skipped: true, reason: 'stale_endpoint' };
        }
        if (isAutoCleanupSuperseded(autoGuardOpts)) {
          return { ...(await getStatus()), ok: false, skipped: true, reason: 'active_runs_present' };
        }

        rdpConnected = false;
        rdpConnecting = false;
        lastAgentConnected = false;
        lastVerifiedHandshakeSeq = 0;
        previewVisible = false;
        if (!logoffConfirmed && activeHostSid > 1) {
          retainedChildSessionId = activeHostSid;
        }
        childSessionId = null;
        discoveredAgentSessionId = null;
        // Release managed ownership ONLY upon affirmative native logoff acknowledgement!
        // A downgraded, skipped, failed, or unconfirmed logoff preserves managed-disconnected state
        // so subsequent ping()/createBridge() NEVER accept an unrelated Session 4 agent.
        if (logoffConfirmed) {
          hostOwnedChildSid = null;
          retainedChildSessionId = null;
          ownedChildSession = false;
        }
        agentLaunchedForSid = 0;
        agentLaunchAttemptAt = 0;
        lastRdpError = '';
        resetAgentLaunchDiagnostics({ nextState: 'idle' });
        emitStatusAsync();

        const finalStatus = await getStatus();
        if (doLogoff && !logoffConfirmed) {
          const wasSkipped = Boolean(cliLogoffRes?.skipped || hostDiscRes?.logoffSkipped);
          const logoffDowngraded = !effectiveLogoff;
          const win32Error = cliLogoffRes?.win32Error ?? hostDiscRes?.logoffWin32Error ?? null;
          const failReason = logoffDowngraded
            ? 'unverified_session_ownership'
            : (
              cliLogoffRes?.reason
              || hostDiscRes?.logoffReason
              || cliLogoffRes?.error
              || hostDiscRes?.logoffError
              || (win32Error !== null ? `win32_${win32Error}` : 'logoff_unconfirmed')
            );
          return {
            ...finalStatus,
            ok: false,
            skipped: wasSkipped,
            logoffConfirmed: false,
            logoffDowngraded,
            ...(win32Error !== null ? { win32Error } : {}),
            reason: failReason,
          };
        }
        return {
          ...finalStatus,
          logoffConfirmed,
        };
      } finally {
        teardownCtrl.clearTimers();
        if (teardownGen === connGen) {
          lastDisconnectEndGen = teardownGen;
          tearingDown = false;
        }
      }
    };

    activeDisconnectLogoff = doLogoff;
    activeTeardownControl = teardownCtrl;
    const p = runTeardown().finally(() => {
      teardownCtrl.clearTimers();
      if (activeDisconnectPromise === p) {
        activeDisconnectPromise = null;
        activeDisconnectLogoff = false;
        activeTeardownControl = null;
        tearingDown = false;
        // If a replacement session connected while teardown was locked, restart bounded launch & polling now!
        if (!shuttingDown && rdpConnected && !lastAgentConnected) {
          const liveSid = Number(childSessionId || 0);
          const curGen = connGen;
          const curLGen = launchGen;
          if (liveSid > 1 && agentLaunchedForSid !== liveSid && !pendingDispatchUncertain && !agentLaunchInFlight) {
            void launchAgentInSession(liveSid, { force: true, gen: curGen, lGen: curLGen });
          }
          startAgentPoll(curGen, curLGen);
        }
      }
    });
    activeDisconnectPromise = p;
    return p;
  }

  async function setPreview(show = true) {
    if (!hostProc || hostProc.killed || (!rdpConnected && !rdpConnecting)) {
      throw new Error('请先连接 Windows 子会话后再打开预览');
    }
    const res = await hostCall('set_preview', { show: Boolean(show) }, 8000);
    previewVisible = Boolean(res?.previewVisible);
    emitStatusAsync();
    return getStatus();
  }

  async function closeOtherSessions() {
    if (process.platform !== 'win32') {
      throw new Error('仅支持 Windows 平台');
    }
    const args = ['--close-other-sessions'];
    // Protect any active, host-owned, retained, env-discovered (cold restart), or agent-discovered child session
    const keepSid = Number(
      childSessionId
      || hostOwnedChildSid
      || retainedChildSessionId
      || lastEnv?.childSessionId
      || envDiscoveredChildSid
      || discoveredAgentSessionId
      || 0,
    );
    if (keepSid > 1) args.push(`--keep-sid=${keepSid}`);
    const res = await execNativeCli(nativeHostPath(), args, 15000);
    if (res?.env) lastEnv = res.env;
    emitStatusAsync();
    return res;
  }

  function createBridge() {
    // Bind each bridge to its originating connection generation, endpoint config generation, & verified host SID
    // so stale bridges can NEVER dispatch commands into a replacement child session or after host/port/token changes.
    const bridgeGen = connGen;
    const bridgeEndpointGen = endpointGen;
    const bridgeSid = (rdpConnected && Number(childSessionId || 0) > 1) ? Number(childSessionId) : 0;
    const bridgeOpts = {
      expectedGen: bridgeGen,
      expectedEndpointGen: bridgeEndpointGen,
      ...(bridgeSid > 0 ? { expectedSessionId: bridgeSid } : {}),
    };
    const bridgeRpc = (method, params = {}, timeoutMs = 10000) => rpc(method, params, timeoutMs, bridgeOpts);
    return {
      name: 'child_session',
      bridgeMeta: Object.freeze({ expectedGen: bridgeGen, expectedEndpointGen: bridgeEndpointGen, expectedSessionId: bridgeSid }),
      ping: () => rpc('ping', {}, 2000, { expectedGen: bridgeGen, expectedEndpointGen: bridgeEndpointGen }),
      listWindows: () => bridgeRpc('listWindows', {}, 8000),
      findWindow: (titleOrOpts = '', minWidth = 0, minHeight = 0) => {
        const q = (titleOrOpts && typeof titleOrOpts === 'object')
          ? {
            title: String(titleOrOpts.title || ''),
            minWidth: Number(titleOrOpts.minWidth ?? minWidth) || 0,
            minHeight: Number(titleOrOpts.minHeight ?? minHeight) || 0,
            ...(titleOrOpts.hwnd ? { hwnd: Number(titleOrOpts.hwnd) } : {}),
            ...(titleOrOpts.class_name ? { class_name: String(titleOrOpts.class_name) } : {}),
            ...(titleOrOpts.process_name ? { process_name: String(titleOrOpts.process_name) } : {}),
            ...(titleOrOpts.exact_title ? { exact_title: true } : {}),
          }
          : {
            title: titleOrOpts || '',
            minWidth: Number(minWidth) || 0,
            minHeight: Number(minHeight) || 0,
          };
        return bridgeRpc('findWindow', q, 8000);
      },
      cursorState: params => bridgeRpc('winhelperCall', { cmd: 'cursor_state', params, timeoutMs: 4000 }, 5000),
      scan: params => bridgeRpc('winhelperCall', { cmd: 'scan', params: { ...params, ephemeral: true }, timeoutMs: 20000 }, 22000),
      resetScan: params => bridgeRpc('winhelperCall', { cmd: 'roi_diff_reset', params, timeoutMs: 4000 }, 5000),
      windowInfo: (hwnd) => bridgeRpc('windowInfo', { hwnd: Number(hwnd || 0) }, 5000),
      focusWindow: async (hwnd) => {
        const r = await bridgeRpc('focusWindow', { hwnd: Number(hwnd || 0) }, 5000);
        return Boolean(r?.ok ?? true);
      },
      resizeWindow: (hwnd, clientWidth, clientHeight, restore = true, noActivate = false) => bridgeRpc('resizeWindow', {
        hwnd, clientWidth, clientHeight, restore, noActivate: !!noActivate,
      }, 8000),
      sendToBack: async (hwnd) => {
        try {
          const r = await bridgeRpc('sendToBack', { hwnd: Number(hwnd || 0) }, 5000);
          return Boolean(r?.ok);
        } catch { return false; }
      },
      async capture(params = {}) {
        const res = await bridgeRpc('capture', params, 20000);
        if (!res?.image) throw new Error('Child Session 截屏返回空数据');
        const imported = await winhelper.call('import_capture', { data: res.image }, 15000);
        return {
          captureId: Number(imported.captureId || 0),
          width: Number(imported.width || res.width || 0),
          height: Number(imported.height || res.height || 0),
          client_width: Number(imported.width || res.width || 0),
          client_height: Number(imported.height || res.height || 0),
          title: res.title || '',
          ...captureSource(res),
          backend: 'child_session',
        };
      },
      async captureFull(params = {}) {
        const res = await bridgeRpc('captureFull', params, 20000);
        if (!res?.image) throw new Error('Child Session 完整截屏返回空数据');
        const imported = await winhelper.call('import_capture', { data: res.image }, 15000);
        return {
          captureId: Number(imported.captureId || 0),
          width: Number(imported.width || res.width || 0),
          height: Number(imported.height || res.height || 0),
          title: res.title || '',
          ...captureSource(res),
          backend: 'child_session',
        };
      },
      click: (x, y, opts = {}) => {
        const payload = { ...(opts || {}) };
        if (x !== null && x !== undefined && y !== null && y !== undefined) {
          payload.x = x;
          payload.y = y;
        }
        return bridgeRpc('click', payload, 8000);
      },
      mouseMove: (x, y, duration = 0, opts = {}) => bridgeRpc('mouseMove', { x, y, duration, ...(opts || {}) }, 6000),
      moveRelative: (dx, dy, opts = {}) => bridgeRpc('moveRelative', { dx, dy, ...(opts || {}) }, 6000),
      mouseButton: (button = 'left', mode = 'tap', opts = {}) => bridgeRpc('mouseButton', { button, mode, ...(opts || {}) }, 6000),
      drag: (x1, y1, x2, y2, duration, button, opts = {}) => bridgeRpc('drag', {
        x1, y1, x2, y2, duration, button, ...(opts || {}),
      }, 10000),
      scroll: (amount, horizontal = false, hwnd = 0) => bridgeRpc('scroll', { amount, horizontal, hwnd }, 5000),
      bgClick: (hwnd, x, y, button, double, hold, opts = {}) => bridgeRpc('bgClick', {
        hwnd, x, y, button, double, hold, activate: true, ...(opts || {}),
      }, 8000),
      bgMove: (hwnd, x, y, duration) => bridgeRpc('bgMove', { hwnd, x, y, duration }, 6000),
      bgDrag: (hwnd, x1, y1, x2, y2, duration, button, opts = {}) => bridgeRpc('bgDrag', {
        hwnd, x1, y1, x2, y2, duration, button, ...(opts || {}),
      }, 10000),
      bgScroll: (hwnd, amount, horizontal, x, y) => bridgeRpc('bgScroll', { hwnd, amount, horizontal, x, y }, 5000),
      bgKey: (hwnd, key, mode, hold, times) => bridgeRpc('bgKey', { hwnd, key, mode, hold, times }, 5000),
      bgCombo: (hwnd, combo, hold) => bridgeRpc('bgCombo', { hwnd, combo, hold }, 5000),
      bgText: (hwnd, text, interval) => bridgeRpc('bgText', { hwnd, text, interval }, 8000),
      key: (key, actionOrMode = 'press', hold = 0.05, times = 1, useScancode = true, hwnd = 0) => bridgeRpc('key', {
        key, hwnd,
        action: actionOrMode,
        mode: actionOrMode,
        hold,
        times,
        useScancode,
      }, 5000),
      combo: (combo, hold = 0.06, useScancode = true, hwnd = 0) => bridgeRpc('combo', { combo, hold, useScancode, hwnd }, 5000),
      typeText: (text, interval = 0.01, useScancode = true, hwnd = 0) => bridgeRpc('typeText', { text, interval, useScancode, hwnd }, 8000),
      getKeyStates: (keys) => bridgeRpc('getKeyStates', { keys: Array.isArray(keys) ? keys : [] }, 3000),
      ensureForegroundUnblocked: (params = {}) => bridgeRpc('ensureForegroundUnblocked', params, 5000),
      setClipboard: (text) => bridgeRpc('setClipboard', { text }, 4000),
      getClipboard: async () => {
        const r = await bridgeRpc('getClipboard', {}, 4000);
        return r?.text || '';
      },
      beep: () => bridgeRpc('beep', {}, 3000),
      hudUpdate: (params = {}) => bridgeRpc('hudUpdate', params, 4000),
      hudHide: () => bridgeRpc('hudHide', {}, 4000),
      drawOverlay: (params = {}) => bridgeRpc('drawOverlay', params, 4000),
      clearOverlay: () => bridgeRpc('clearOverlay', {}, 4000),
      runProgram: (params = {}) => {
        const wait = Boolean(params?.wait);
        const timeoutSec = Math.max(1, Number(params?.timeout || 30));
        const rpcTimeoutMs = wait ? Math.min(620000, (timeoutSec + 15) * 1000) : 10000;
        return bridgeRpc('runProgram', params || {}, rpcTimeoutMs);
      },
      releaseAll: () => bridgeRpc('releaseAll', {}, 3000),
    };
  }

  async function getStatus({ refreshEnv = false, _resampled = false, _skipResample = false } = {}) {
    const statusGen = connGen;
    const statusEpGen = endpointGen;
    const [p, envRes] = await Promise.all([
      ping(),
      (!shuttingDown && !tearingDown && (refreshEnv || (!lastEnv && isNativeHostAvailable() && typeof spawnHost !== 'function')))
        ? checkEnvironment().catch(() => lastEnv)
        : Promise.resolve(lastEnv),
    ]);
    // Revalidate generation & host SID consistency after Promise.all() so a delayed env/ping query
    // can never pair an earlier generation's Session 3 probe with the current Session 4 host state.
    const sameGen = (statusGen === connGen && statusEpGen === endpointGen);
    if (!sameGen && !_resampled && !_skipResample && !shuttingDown) {
      return getStatus({ refreshEnv: false, _resampled: true });
    }
    const currentHostSid = Number(childSessionId || 0);
    const pingSid = Number(p?.info?.sessionId || 0);
    const sidMatchesCurrentHost = !rdpConnected
      || (currentHostSid > 1 && Number.isInteger(pingSid) && pingSid === currentHostSid);
    const agentConnected = Boolean(sameGen && p.connected && sidMatchesCurrentHost);
    const agentInfo = agentConnected ? (p.info || null) : null;
    const activeSid = childSessionId || (sameGen ? (envRes?.childSessionId || null) : null);
    const connectionState = rdpConnecting
      ? 'connecting'
      : ((rdpConnected || agentConnected) ? 'connected' : 'disconnected');
    // Never emit a contradictory { agentConnected: false, agentLaunchState: 'online' } snapshot
    const effectiveLaunchState = agentConnected
      ? 'online'
      : (agentLaunchState === 'online' ? (rdpConnected ? 'starting' : 'idle') : agentLaunchState);
    return {
      ok: true,
      stale: !sameGen,
      supported: process.platform === 'win32',
      nativeHostAvailable: isNativeHostAvailable(),
      autostartInstalled: isAutostartInstalled(),
      connected: agentConnected, // Backward compatible: true when child-session agent IPC is ready
      agentConnected,
      rdpConnected,
      rdpConnecting,
      connectionState,
      agentLaunchState: effectiveLaunchState,
      previewVisible,
      childSessionId: activeSid,
      discoveredAgentSessionId,
      lastError: effectiveLastError(),
      lastRdpError,
      lastAgentError,
      lastLaunchResult,
      lastAgentDiagnostics,
      lastGuardSummary,
      idleScheduledAt: idleScheduledAt || null,
      activeChildRuns: getCurrentSessionRunCount(),
      agentInfo,
      env: (sameGen ? envRes : lastEnv) || null,
      config: getConfig(),
      resolutions: VALID_RESOLUTIONS,
      fpsOptions: VALID_FPS,
    };
  }

  async function shutdown({ budgetMs = 4500 } = {}) {
    shuttingDown = true;
    stopAgentPoll();
    cancelIdleTimer();
    const totalBudget = Math.max(1500, Number(budgetMs) || 4500);
    const reserveHostKillMs = Math.min(1800, Math.floor(totalBudget * 0.45));
    const disconnectBudgetMs = Math.max(700, totalBudget - reserveHostKillMs);
    const cancelToken = { cancelled: false };
    const wantLogoff = config.logoffOnAppExit !== false && (ownedChildSession || rdpConnected || Number(hostOwnedChildSid || 0) > 1);
    const shutdownOriginSid = Number(childSessionId || hostOwnedChildSid || 0);
    if (activeDisconnectPromise || wantLogoff) {
      let discTimer = null;
      const teardownStart = Date.now();
      const teardownDeadlineAt = teardownStart + disconnectBudgetMs;
      shutdownTeardownDeadlineAt = teardownDeadlineAt;
      const observedCtrls = new Set();
      const trackAndApply = (ctrl, dl, opts) => {
        if (!ctrl) return;
        observedCtrls.add(ctrl);
        ctrl.applyDeadline(dl, opts);
      };
      try {
        const teardownTask = async () => {
          // Recheck active teardown across EVERY join so queued logoffs inherit the single absolute deadline!
          while (activeDisconnectPromise) {
            const wasLoggingOff = activeDisconnectLogoff;
            if (!wasLoggingOff && wantLogoff) {
              const remNow = Math.max(0, teardownDeadlineAt - Date.now());
              const upgradeReserveMs = Math.min(Math.floor(remNow * 0.65), Math.max(420, Math.floor(remNow * 0.55)));
              const joinedCutoffAt = Math.max(Date.now() + 60, teardownDeadlineAt - upgradeReserveMs);
              trackAndApply(activeTeardownControl, joinedCutoffAt, { abortForUpgrade: true });
            } else {
              trackAndApply(activeTeardownControl, teardownDeadlineAt);
            }
            const joinedRes = await activeDisconnectPromise.catch(() => null);
            if (wasLoggingOff || !wantLogoff) return;
            // Reject escalation to logoff if the joined disconnect was superseded by a replacement session or refused!
            if (joinedRes && (joinedRes.reason === 'stale_generation' || joinedRes.reason === 'session_id_mismatch')) {
              return;
            }
            // If a queued logoff already claimed activeDisconnectPromise while we awaited, loop to apply deadline & await it!
            if (activeDisconnectPromise) {
              if (activeTeardownControl) trackAndApply(activeTeardownControl, teardownDeadlineAt);
              continue;
            }
            if (lastDisconnectEndGen > 0 && connGen !== lastDisconnectEndGen) {
              return;
            }
            const postJoinSid = Number(hostOwnedChildSid || childSessionId || 0);
            if (shutdownOriginSid > 1 && postJoinSid > 1 && postJoinSid !== shutdownOriginSid) {
              return;
            }
          }
          if (teardownDeadlineAt - Date.now() < 60) return;
          if (wantLogoff && (ownedChildSession || rdpConnected || Number(hostOwnedChildSid || 0) > 1)) {
            await disconnect({
              logoff: true,
              deadlineAt: teardownDeadlineAt,
              cancelToken,
              expectedGen: connGen,
              ...(shutdownOriginSid > 1 ? { expectedSessionId: shutdownOriginSid } : {}),
            });
          }
        };
        await Promise.race([
          teardownTask(),
          new Promise((resolve) => {
            discTimer = setTimeout(() => {
              cancelToken.cancelled = true;
              if (activeTeardownControl) observedCtrls.add(activeTeardownControl);
              for (const c of observedCtrls) {
                c.abortNonNative();
                c.abortHostDisconnect();
                c.abortCli();
              }
              resolve();
            }, disconnectBudgetMs);
            discTimer.unref?.();
          }),
        ]);
      } catch { /* ignore */ } finally {
        cancelToken.cancelled = true;
        shutdownTeardownDeadlineAt = 0;
        if (activeTeardownControl) observedCtrls.add(activeTeardownControl);
        for (const c of observedCtrls) c.abortCli();
        if (discTimer) clearTimeout(discTimer);
      }
    }
    // Only invalidate connGen AFTER teardown finished (so in-flight logoff completes cleanly)
    connGen += 1;
    launchGen += 1;
    activeRuns.clear();
    for (const item of hostPending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('子会话宿主正在关闭'));
    }
    hostPending.clear();
    let hostExitResult = { exited: true, forced: false, treeKilled: false };
    if (hostProc) {
      const ref = hostProc;
      hostProc = null;
      const quitId = ++hostSeq;
      hostExitResult = await terminateChildProcess(ref, {
        graceMs: Math.min(1200, Math.floor(reserveHostKillMs * 0.5)),
        forceTimeoutMs: Math.max(500, reserveHostKillMs - 600),
        sendShutdown: () => {
          try {
            if (ref.stdin && ref.stdin.writable) {
              ref.stdin.write(`${JSON.stringify({ id: quitId, method: 'quit', params: {} })}\n`);
            }
          } catch { /* ignore */ }
        },
      });
    }
    rdpConnected = false;
    rdpConnecting = false;
    lastAgentConnected = false;
    previewVisible = false;
    childSessionId = null;
    hostOwnedChildSid = null;
    retainedChildSessionId = null;
    ownedChildSession = false;
    return hostExitResult;
  }

  return {
    getConfig,
    saveConfig,
    getStatus,
    checkEnvironment,
    repairEnvironment,
    setBlankPasswordPolicy,
    setCrossDeviceResume,
    cleanSessionPopups,
    closeSessionApps,
    listStartupItems,
    applyFpsSetting,
    connect,
    ensureConnected,
    retryAgentLaunch,
    disconnect,
    setPreview,
    closeOtherSessions,
    notifyRunStarted,
    notifyRunFinished,
    ping,
    installAutostart,
    removeAutostart,
    createBridge,
    rpc,
    shutdown,
  };
}

module.exports = {
  DEFAULT_CHILD_SESSION_CONFIG,
  VALID_RESOLUTIONS,
  VALID_FPS,
  parseResolution,
  sanitizeChildConfig,
  resolveAgentNodeRuntime,
  resolveChildSessionLaunchCommand,
  quoteWindowsCliArg,
  joinWindowsCliArgs,
  readRecentLogTail,
  buildLauncherVbsContent,
  encodeUtf16LeWithBom,
  loadValidatedAgentConfig,
  evaluateAgentSessionGuard,
  createChildSessionAgentServer,
  createChildSessionManager,
};
