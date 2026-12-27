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
const { spawn, spawnSync, exec, execFile } = require('node:child_process');
const winhelper = require('../engine/winhelper');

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
  busyWaitMinutes: 240,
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
    token: String(r.token || '').trim(),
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
    // Minutes a scheduled step waits for another child-session task to finish; 0 = fail at once.
    busyWaitMinutes: Math.max(0, Math.min(1440, Math.round(Number(r.busyWaitMinutes ?? 240) || 0))),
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

function runNativeCli(exePath, args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (!exePath || !fs.existsSync(exePath)) {
      reject(new Error('未找到子会话原生宿主程序 (native/meo-childsession-host.exe)，请先执行 npm run build:childsession'));
      return;
    }
    execFile(exePath, args, { windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout || '').trim();
      if (text) {
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try {
            resolve(JSON.parse(lines[i]));
            return;
          } catch { /* try previous line */ }
        }
      }
      if (err) {
        reject(new Error((stderr || err.message || '子会话原生工具执行失败').trim()));
        return;
      }
      reject(new Error('子会话原生工具未返回有效 JSON 输出'));
    });
  });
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
    const argListPs = fullArgs.map((a) => `'${String(a).replace(/'/g, "''")}'`).join(', ');
    const ps = `$p = Start-Process -FilePath '${exePath.replace(/'/g, "''")}' -ArgumentList @(${argListPs}) -Verb RunAs -WindowStyle Hidden -PassThru -Wait; exit $p.ExitCode`;
    execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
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
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, encoding: 'utf8', timeout: 5000 });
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
// Only an elevated token can list System32\\config, so this needs no helper process. null = unknown / not Windows.
function isProcessElevated() {
  if (process.platform !== 'win32') return null;
  try {
    fs.readdirSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'config'));
    return true;
  } catch (e) {
    return e?.code === 'EPERM' || e?.code === 'EACCES' ? false : null;
  }
}

/** True when a non-elevated agent serves an elevated host: programs that need admin rights cannot start from it. */
function needsElevatedAgent({ agentInfo, hostElevated, elevate = true } = {}) {
  return Boolean(elevate && hostElevated === true && agentInfo?.elevated === false);
}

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
        encode: true,
        format: 'png',
      }, 20000);
      if (res?.captureId) await winhelper.call('release_capture', { captureId: res.captureId }, 3000);
      return {
        ok: true,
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
      const env = { ...process.env, MEO_EXECUTION_MODE: 'child_session' };
      // The agent itself runs with ELECTRON_RUN_AS_NODE=1; launched Electron apps (e.g. game launchers)
      // would inherit it, start as a bare Node runtime and exit at once.
      delete env.ELECTRON_RUN_AS_NODE;
      const meta = {
        session: 'child_session',
        rewritten: Boolean(resolved.rewritten),
        ...(resolved.kind ? { rewriteKind: resolved.kind } : {}),
        ...(resolved.resolvedUrl ? { resolvedUrl: resolved.resolvedUrl } : {}),
        ...(resolved.profileDir ? { profileDir: resolved.profileDir } : {}),
      };
      if (!wait) {
        // Do not pass SW_HIDE to launched apps: GUI programs such as Chromium-based game launchers honor the
        // initial show state and stay invisible (or quit). The child session desktop is off-screen anyway.
        const child = spawn(cmd, { shell: true, cwd, env, detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
        return { ok: true, exitCode: 0, stdout: '', stderr: '', ...meta };
      }
      const timeoutMs = Math.max(1000, Math.min(600000, Number(params?.timeout || 30) * 1000));
      return new Promise((resolve) => {
        exec(cmd, { cwd, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
          resolve({
            ok: !err,
            exitCode: err && typeof err.code === 'number' ? err.code : (err ? -1 : 0),
            stdout: String(stdout || '').slice(-10000),
            stderr: String(stderr || '').slice(-5000),
            ...meta,
          });
        });
      });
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
        execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, encoding: 'utf8', timeout: waitMs + 6000 }, (_err, stdout) => {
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
          try {
            let result;
            if (method === 'ping') {
              result = {
                ok: true,
                pid: process.pid,
                sessionId: Number(sessionId || 0) || null,
                sessionName: sessionName || process.env.SESSIONNAME || 'child-session',
                elevated: isProcessElevated(),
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

function createChildSessionManager({ dataDir, projectRoot, broadcast = () => {} } = {}) {
  const cfgPath = dataDir ? path.join(path.resolve(dataDir), 'child-session.json') : '';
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
  let hostBuf = '';
  let hostSeq = 0;
  const hostPending = new Map();
  let rdpConnected = false;
  let rdpConnecting = false;
  let ownedChildSession = false;
  let previewVisible = false;
  let childSessionId = null;
  let lastKnownChildSid = null;
  let lastError = '';
  let lastEnv = null;
  let lastGuardSummary = null;
  let agentPollTimer = null;
  let lastAgentConnected = false;
  let agentLaunchedForSid = 0;
  let agentLaunchAttemptAt = 0;
  let agentLaunchInFlight = false;
  let idleTimer = null;
  let idleScheduledAt = 0;
  let activeChildRuns = 0;

  function persist() {
    if (!cfgPath) return;
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), 'utf8');
  }

  function getConfig() {
    return { ...config };
  }

  function saveConfig(patch = {}) {
    config = sanitizeChildConfig({ ...config, ...(patch || {}) });
    if (!config.token) config.token = crypto.randomBytes(16).toString('hex');
    persist();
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

  /** Safe to ask again after a timeout: these only read window state. */
  const READ_ONLY_RPC = new Set(['findWindow', 'listWindows', 'windowInfo']);

  function rpcOnceHttp(method, params = {}, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({ method, params }), 'utf8');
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
      req.write(payload);
      req.end();
    });
  }

  async function rpc(method, params = {}, timeoutMs = 10000) {
    const isPingOrShutdown = method === 'ping' || method === 'shutdown';
    const maxAttempts = isPingOrShutdown ? 1 : 3;
    const nonIdempotent = NON_IDEMPOTENT_RPC.has(method);
    let revivedOnce = false;
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await rpcOnceHttp(method, params, timeoutMs);
      } catch (e) {
        lastErr = e;
        const code = String(e?.code || '').toUpperCase();
        const msg = String(e?.message || '');
        const isRefused = code === 'ECONNREFUSED';
        const isTransientNet = Boolean(e?.isTransportError) && (
          isRefused
          || code === 'ECONNRESET'
          || code === 'EPIPE'
          || /socket hang up|fetch failed|other side closed/i.test(msg)
        );
        // Never double-fire a non-idempotent click/key/runProgram after the agent accepted the socket
        // The agent uses the same time limit, so either side may be the one that reports the timeout.
        const isReadTimeout = attempt === 1 && READ_ONLY_RPC.has(method)
          && (code === 'ETIMEDOUT' || /响应超时/.test(msg));
        const canRetry = isReadTimeout || (!isPingOrShutdown && isTransientNet && (!nonIdempotent || isRefused));
        if (!canRetry || attempt >= maxAttempts) {
          throw e;
        }
        // Self-heal: if agent dropped while child session is still alive, relaunch agent once before retrying
        const activeSid = Number(childSessionId || lastKnownChildSid || 0);
        if (isRefused && !revivedOnce && activeSid > 1 && process.platform === 'win32') {
          revivedOnce = true;
          await launchAgentInSession(activeSid, { force: true }).catch(() => {});
          for (let waitTry = 0; waitTry < 10; waitTry += 1) {
            await new Promise((r) => setTimeout(r, 350));
            const alive = await rpcOnceHttp('ping', {}, 1200).then(() => true).catch(() => false);
            if (alive) break;
          }
        } else {
          await new Promise((r) => setTimeout(r, attempt * 200));
        }
      }
    }
    throw lastErr;
  }

  async function ping() {
    try {
      const info = await rpc('ping', {}, 1500);
      lastAgentConnected = true;
      if (info?.sessionId && Number(info.sessionId) > 1) {
        lastKnownChildSid = Number(info.sessionId);
        if (!childSessionId) childSessionId = Number(info.sessionId);
      }
      return { ok: true, connected: true, info };
    } catch (e) {
      lastAgentConnected = false;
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

  function ensureLauncherVbs() {
    persist();
    const vbsPath = getLauncherVbsPath();
    const agentScript = resolveAgentScriptPath();
    const rt = resolveAgentNodeRuntime({ scriptPath: agentScript });
    const safeCwd = resolveSafeWorkingDir();
    const nativeDir = process.env.MEO_NATIVE_DIR
      ? path.resolve(process.env.MEO_NATIVE_DIR)
      : path.dirname(nativeHostPath());
    const escVbs = (s) => String(s || '').replace(/"/g, '""');

    // Generate invisible VBScript wrapper that enforces ELECTRON_RUN_AS_NODE=1, MEO_NATIVE_DIR, and WindowStyle=0
    // (zero console flash, supports packaged app.asar without external Node.js, avoids Electron single-instance collision)
    const vbsContent = [
      'Option Explicit',
      'On Error Resume Next',
      'Dim sh, env, cmd',
      'Set sh = CreateObject("WScript.Shell")',
      'Set env = sh.Environment("PROCESS")',
      'env("ELECTRON_RUN_AS_NODE") = "1"',
      `env("MEO_NATIVE_DIR") = "${escVbs(nativeDir)}"`,
      `sh.CurrentDirectory = "${escVbs(safeCwd)}"`,
      `cmd = """${escVbs(rt.exe)}"" ""${escVbs(agentScript)}"" --config ""${escVbs(cfgPath)}"""`,
      'sh.Run cmd, 0, False',
      '',
    ].join('\r\n');
    fs.mkdirSync(path.dirname(vbsPath), { recursive: true });
    // wscript reads BOM-less files with the system ANSI code page (e.g. cp950/cp936), which garbles
    // non-ASCII paths such as "妙妙助手.exe"; UTF-16LE with BOM is read correctly on every locale.
    fs.writeFileSync(vbsPath, `\ufeff${vbsContent}`, 'utf16le');
    return { vbsPath, runtimeExe: rt.exe, agentScript, safeCwd, nativeDir };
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
    const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, encoding: 'utf8' });
    if (r.status !== 0) {
      throw new Error(`安装子会话启动项失败: ${(r.stderr || r.stdout || '').trim()}`);
    }
    return { ok: true, shortcutPath: lnk, launcherPath: vbsPath, runtimeExe, configPath: cfgPath };
  }

  async function launchAgentInSession(sid, { force = false } = {}) {
    const targetSid = Number(sid || 0);
    if (process.platform !== 'win32' || targetSid <= 1) return { ok: false, skipped: true };
    if (agentLaunchedForSid === targetSid && lastAgentConnected) return { ok: true, alreadyRunning: true };
    if (agentLaunchInFlight) return { ok: false, skipped: true, reason: 'in_flight' };
    const now = Date.now();
    if (!force && agentLaunchedForSid === targetSid && (now - agentLaunchAttemptAt) < 4000) {
      return { ok: false, skipped: true, reason: 'cooldown' };
    }
    agentLaunchInFlight = true;
    agentLaunchedForSid = targetSid;
    agentLaunchAttemptAt = now;
    try {
      const { vbsPath, safeCwd } = ensureLauncherVbs();
      const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
      const res = await hostCall('launch_in_session', {
        sessionId: targetSid,
        exe: wscriptExe,
        args: `//B //Nologo "${vbsPath}"`,
        cwd: safeCwd,
      }, 8000);
      if (res && res.ok) {
        return res;
      }
      agentLaunchedForSid = 0;
      // Fallback: install Startup shortcut if Task Scheduler RunEx is blocked by local policy
      try { if (!isAutostartInstalled()) installAutostart(); } catch { /* ignore */ }
      return res || { ok: false };
    } catch (e) {
      agentLaunchedForSid = 0;
      try { if (!isAutostartInstalled()) installAutostart(); } catch { /* ignore */ }
      return { ok: false, error: e.message || String(e) };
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
    const isTempTestDir = cfgPath && path.resolve(cfgPath).toLowerCase().startsWith(path.resolve(os.tmpdir()).toLowerCase());
    if (!isTempTestDir && process.platform === 'win32') {
      if (isAutostartInstalled()) installAutostart();
      if (isNativeHostAvailable()) {
        execFile(nativeHostPath(), ['--disarm-startup-guard'], { windowsHide: true, timeout: 4000 }, () => {});
      }
    }
  } catch { /* non-fatal */ }

  function emitStatusAsync() {
    void getStatus().then((st) => {
      broadcast({ type: 'child_session_updated', status: st });
    }).catch(() => {});
  }

  function stopAgentPoll() {
    if (agentPollTimer) {
      clearTimeout(agentPollTimer);
      agentPollTimer = null;
    }
  }

  function startAgentPoll() {
    stopAgentPoll();
    let tries = 0;
    const scheduleNext = () => {
      const delay = tries < 10 ? 350 : 1000;
      agentPollTimer = setTimeout(async () => {
        agentPollTimer = null;
        tries += 1;
        const p = await ping();
        if (p.connected) {
          emitStatusAsync();
          return;
        }
        if (!rdpConnected && !rdpConnecting) {
          return;
        }
        // Self-heal: if RDP is connected to a valid child session but agent still hasn't checked in, retry launch
        if (rdpConnected && childSessionId > 1 && (Date.now() - agentLaunchAttemptAt) >= 4500) {
          void launchAgentInSession(childSessionId);
        }
        if (tries >= 24) {
          emitStatusAsync();
          return;
        }
        scheduleNext();
      }, delay);
      agentPollTimer.unref?.();
    };
    scheduleNext();
  }

  function ensureHostDaemon() {
    if (hostProc && !hostProc.killed) return hostProc;
    const exe = nativeHostPath();
    if (!fs.existsSync(exe)) {
      throw new Error('未找到子会话原生宿主程序 (native/meo-childsession-host.exe)，请先构建或检查安装目录');
    }
    hostProc = spawn(exe, ['--host'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: false });
    hostBuf = '';
    hostProc.stdin.on('error', () => {});
    hostProc.stdout.setEncoding('utf8');
    hostProc.stdout.on('data', (chunk) => {
      hostBuf += chunk;
      let idx;
      while ((idx = hostBuf.indexOf('\n')) >= 0) {
        const line = hostBuf.slice(0, idx).trim();
        hostBuf = hostBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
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
    hostProc.stderr.setEncoding('utf8');
    hostProc.stderr.on('data', (chunk) => {
      const t = String(chunk).trim();
      if (t) process.stderr.write(`[childsession-host] ${t}\n`);
    });
    const proc = hostProc;
    proc.on('exit', () => {
      if (hostProc === proc) {
        hostProc = null;
        rdpConnected = false;
        rdpConnecting = false;
        previewVisible = false;
        childSessionId = null;
        stopAgentPoll();
        for (const item of hostPending.values()) {
          clearTimeout(item.timer);
          item.reject(new Error('子会话宿主进程已退出'));
        }
        hostPending.clear();
        emitStatusAsync();
      }
    });
    return hostProc;
  }

  function handleHostEvent(ev) {
    if (ev.event === 'connecting') {
      rdpConnecting = true;
      lastError = '';
      emitStatusAsync();
    } else if (ev.event === 'connected' || ev.event === 'login_complete') {
      rdpConnected = true;
      rdpConnecting = false;
      lastError = '';
      if (ev.childSessionId) {
        childSessionId = Number(ev.childSessionId);
        if (childSessionId > 1) lastKnownChildSid = childSessionId;
      }
      if (ev.previewVisible !== undefined) previewVisible = Boolean(ev.previewVisible);
      // Launch child-session agent directly into the child session via Task Scheduler RunEx (<0.6s, zero Startup delay)
      // Always force-relaunch on login_complete if agent hasn't connected yet (earlier `connected` event can fire before desktop token is ready)
      if (childSessionId && childSessionId > 1 && !lastAgentConnected) {
        if (ev.event === 'login_complete' || agentLaunchedForSid !== childSessionId) {
          void launchAgentInSession(childSessionId, { force: ev.event === 'login_complete' });
        }
      }
      startAgentPoll();
      emitStatusAsync();
    } else if (ev.event === 'disconnected') {
      rdpConnected = false;
      rdpConnecting = false;
      previewVisible = false;
      childSessionId = null;
      agentLaunchedForSid = 0;
      agentLaunchAttemptAt = 0;
      stopAgentPoll();
      if (ev.reason && Number(ev.reason) > 2) {
        lastError = String(ev.reasonText || `子会话断开 (错误码 ${ev.reason})`);
      }
      emitStatusAsync();
    } else if (ev.event === 'fatal_error' || ev.event === 'logon_error') {
      rdpConnecting = false;
      lastError = `子会话连接出错 (错误码 ${ev.errorCode ?? 'unknown'})`;
      emitStatusAsync();
    } else if (ev.event === 'startup_guard_armed') {
      lastGuardSummary = {
        hkcuGuarded: Boolean(ev.hkcuGuarded),
        hklmGuarded: Boolean(ev.hklmGuarded),
        startupFolderGuarded: Array.isArray(ev.startupFolderGuarded) ? ev.startupFolderGuarded : [],
        appxStartupGuarded: Array.isArray(ev.appxStartupGuarded) ? ev.appxStartupGuarded : [],
        guardedTasks: Array.isArray(ev.guardedTasks) ? ev.guardedTasks : [],
        ts: Date.now(),
      };
      emitStatusAsync();
    } else if (ev.event === 'preview_changed') {
      previewVisible = Boolean(ev.previewVisible);
      emitStatusAsync();
    }
  }

  function hostCall(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let proc;
      try { proc = ensureHostDaemon(); } catch (e) { reject(e); return; }
      const id = ++hostSeq;
      const timer = setTimeout(() => {
        if (hostPending.has(id)) {
          hostPending.delete(id);
          reject(new Error(`子会话宿主响应超时：${method}`));
        }
      }, timeoutMs);
      hostPending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (e) {
        clearTimeout(timer);
        hostPending.delete(id);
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
    const res = await runNativeCli(nativeHostPath(), ['--check-env']);
    lastEnv = res;
    if (res?.childSessionId && !childSessionId) {
      childSessionId = Number(res.childSessionId);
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

    const curEnv = await checkEnvironment().catch(() => null);
    let res;
    if (curEnv?.isAdmin) {
      res = await runNativeCli(exe, args, 30000);
    } else {
      res = await runNativeCliElevated(exe, args, 60000);
    }
    if (res?.env) lastEnv = res.env;
    else await checkEnvironment().catch(() => {});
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
    const res = curEnv?.isAdmin
      ? await runNativeCli(exe, args, 15000)
      : await runNativeCliElevated(exe, args, 45000);
    if (res?.env) lastEnv = res.env;
    else await checkEnvironment().catch(() => {});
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
    if (policy === 'keep' || activeChildRuns > 0 || (!rdpConnected && !lastAgentConnected)) return;
    const delayMs = Math.max(15000, Number(config.idleTimeoutSec || 300) * 1000);
    idleScheduledAt = Date.now() + delayMs;
    idleTimer = setTimeout(async () => {
      idleTimer = null;
      idleScheduledAt = 0;
      if (activeChildRuns > 0) return;
      try {
        if (policy === 'close_apps') {
          await closeSessionApps({ waitMs: 2500, force: false }).catch(() => {});
        } else if (policy === 'logoff') {
          await disconnect({ logoff: true }).catch(() => {});
        }
      } catch { /* non-fatal */ }
    }, delayMs);
    idleTimer.unref?.();
    emitStatusAsync();
  }

  function notifyRunStarted() {
    activeChildRuns += 1;
    cancelIdleTimer();
  }

  function notifyRunFinished() {
    activeChildRuns = Math.max(0, activeChildRuns - 1);
    if (activeChildRuns === 0) {
      scheduleIdlePolicyIfNeeded();
    }
  }

  async function closeSessionApps(opts = {}) {
    return rpc('closeSessionApps', {
      waitMs: Math.max(500, Math.min(6000, Number(opts?.waitMs || 2500))),
      force: Boolean(opts?.force),
    }, 10000);
  }

  /**
   * The Startup shortcut (never elevated) and Task Scheduler RunEx (elevated like the host) race for the agent port.
   * When the non-elevated one wins, replace it: UAC cannot prompt in a child session, so admin programs fail to start.
   */
  async function replaceNonElevatedAgent(info) {
    let current = info;
    const outdated = () => needsElevatedAgent({
      agentInfo: current, hostElevated: isProcessElevated(), elevate: config.elevate,
    });
    if (activeChildRuns > 0 || !outdated()) return current;
    const sid = Number(current.sessionId || childSessionId || 0);
    if (sid <= 1) return current;
    for (let attempt = 0; attempt < 2 && outdated(); attempt += 1) {
      const oldPid = current.pid;
      await rpc('shutdown', {}, 1500).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
      await launchAgentInSession(sid, { force: true });
      for (let i = 0; i < 20; i += 1) {
        await new Promise((r) => setTimeout(r, 300));
        const p = await ping();
        if (p.connected && p.info?.pid !== oldPid) {
          current = p.info;
          break;
        }
      }
    }
    if (outdated()) {
      lastError = '子会话代理未能以管理员权限启动，需要管理员权限的程序将无法在子会话中打开';
      console.warn(`[child-session] ${lastError}`);
    }
    return current;
  }

  async function ensureConnected({ timeoutMs = 30000 } = {}) {
    const p0 = await ping();
    const isRealWindowsSession = process.platform === 'win32' && isNativeHostAvailable() && Number(p0.info?.sessionId || 0) > 1;
    // GAP-38: If the child-session agent is alive inside a Disconnected Windows RDP session (e.g. after app restart or idle keep),
    // SendInput returns ERROR_ACCESS_DENIED (5) until the RDP host re-attaches and activates the session desktop!
    if (p0.connected && (!isRealWindowsSession || rdpConnected)) {
      const info = isRealWindowsSession ? await replaceNonElevatedAgent(p0.info) : p0.info;
      return { ok: true, alreadyConnected: true, info };
    }
    if (process.platform !== 'win32' || !isNativeHostAvailable()) {
      if (p0.connected) return { ok: true, alreadyConnected: true, info: p0.info };
      throw new Error('Windows 子会话代理未连接且当前环境不支持自动拉起子会话');
    }
    let didInitiateConnect = false;
    if (!rdpConnected && !rdpConnecting) {
      didInitiateConnect = true;
      await connect({ showPreview: false });
    } else if (rdpConnected && childSessionId > 1 && !p0.connected) {
      // Existing RDP session without agent: actively re-launch agent right away
      void launchAgentInSession(childSessionId, { force: true });
    }
    const deadline = Date.now() + Math.max(8000, Number(timeoutMs || 30000));
    let retryCount = 0;
    while (Date.now() < deadline) {
      const p = await ping();
      const realSid = Number(p.info?.sessionId || 0) > 1;
      if (p.connected && (!realSid || rdpConnected)) {
        const info = realSid ? await replaceNonElevatedAgent(p.info) : p.info;
        return { ok: true, autoConnected: true, reattachedRdp: Boolean(p0.connected), info };
      }
      if (!rdpConnected && !rdpConnecting && lastError) {
        throw new Error(`自动连接 Windows 子会话失败：${lastError}`);
      }
      if (rdpConnected && childSessionId > 1 && retryCount < 4 && (Date.now() - agentLaunchAttemptAt) >= 4500) {
        retryCount += 1;
        void launchAgentInSession(childSessionId, { force: true });
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    // Never leave an orphaned zombie RDP session hanging when auto-connect times out with no agent & no active runs
    if (rdpConnected && !lastAgentConnected && activeChildRuns === 0 && (didInitiateConnect || !previewVisible)) {
      await disconnect({ logoff: true }).catch(() => {});
    }
    throw new Error('自动连接 Windows 子会话超时（已自动清理空会话，请检查「子会话」页环境检测并重试）');
  }

  async function cleanSessionPopups() {
    return rpc('sanitizeDesktop', { closeApps: config.closeApps || [] }, 8000);
  }

  async function listStartupItems() {
    if (process.platform !== 'win32' || !isNativeHostAvailable()) {
      return { ok: true, isAdmin: false, logonTasks: [], hkcuRun: [], hklmRun: [], startupFolder: [], appxStartup: [] };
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
    const argListPs = cliArgs.map((a) => `'${String(a).replace(/'/g, "''")}'`).join(', ');
    const ps = `Start-Process -FilePath '${exe.replace(/'/g, "''")}' -ArgumentList @(${argListPs}) -Verb RunAs -WindowStyle Hidden`;
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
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

  async function connect({ resolution = '', fps = 0, showPreview = null, cleanStartup = null, guardAdminStartup = null } = {}) {
    if (process.platform !== 'win32') {
      throw new Error('Windows 子会话仅支持 Windows 平台');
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

    const curEnv = lastEnv || await checkEnvironment().catch(() => null);

    // Proactively suppress Win11 CrossDeviceResume multi-session logon error box (HKCU, zero UAC required)
    if (config.suppressCrossDevicePopup !== false && isNativeHostAvailable()) {
      try {
        if (curEnv?.hasCrossDeviceResume && curEnv?.crossDeviceResumeEnabled) {
          const supRes = await runNativeCli(nativeHostPath(), ['--set-cross-device-resume=0'], 8000);
          if (supRes?.env) lastEnv = supRes.env;
        }
      } catch { /* non-fatal */ }
    }

    // Optional elevated logon-window guard when user opted in and host is currently non-admin
    const excludedIds = Array.isArray(config.excludedStartupItems) ? config.excludedStartupItems : [];
    if (useCleanStartup && useAdminGuard && !curEnv?.isAdmin) {
      await launchElevatedGuardIfNeeded(excludedIds).catch(() => {});
    }

    // Prepare headless agent launcher script before connecting (launched instantly on login_complete via Task Scheduler RunEx)
    try {
      ensureLauncherVbs();
    } catch { /* non-fatal */ }

    const parsed = parseResolution(config.resolution);
    const wantPreview = showPreview !== null && showPreview !== undefined
      ? Boolean(showPreview)
      : Boolean(config.showPreviewOnConnect);

    lastError = '';
    lastGuardSummary = null;
    agentLaunchedForSid = 0;
    agentLaunchAttemptAt = 0;
    rdpConnecting = true;
    ownedChildSession = true;
    emitStatusAsync();

    try {
      const hostRes = await hostCall('connect', {
        width: parsed.width,
        height: parsed.height,
        showPreview: wantPreview,
        cleanShell: useCleanStartup,
        guardLogonTasks: config.guardLogonTasks !== false,
        excludedTaskPaths: excludedIds,
      }, 15000);
      if (hostRes?.connected) {
        rdpConnected = true;
        rdpConnecting = false;
      }
      if (hostRes?.childSessionId) {
        childSessionId = Number(hostRes.childSessionId);
        if (childSessionId > 1 && agentLaunchedForSid !== childSessionId) {
          void launchAgentInSession(childSessionId);
        }
      }
      previewVisible = Boolean(hostRes?.previewVisible);
      startAgentPoll();
      emitStatusAsync();
      return await getStatus();
    } catch (e) {
      rdpConnecting = false;
      lastError = e.message || String(e);
      emitStatusAsync();
      throw e;
    }
  }

  async function disconnect({ logoff = null } = {}) {
    stopAgentPoll();
    cancelIdleTimer();
    const doLogoff = logoff !== null && logoff !== undefined
      ? Boolean(logoff)
      : Boolean(config.logoffOnDisconnect);
    const sidToLogoff = Number(childSessionId || lastKnownChildSid || 0);
    // Best-effort release held keys, gracefully close session apps (flushing browser cookies), and stop agent on logoff
    if (doLogoff) {
      await rpc('closeSessionApps', { waitMs: 2200, force: false }, 6000).catch(() => {});
      await rpc('shutdown', {}, 1500).catch(() => rpc('releaseAll', {}, 1500).catch(() => {}));
    } else {
      await rpc('releaseAll', {}, 1500).catch(() => {});
    }
    if (hostProc && !hostProc.killed) {
      await hostCall('disconnect', { logoff: doLogoff }, 8000).catch(() => {});
    }
    // Guarantee exact WTS logoff even when RDP host was already disconnected or not spawned in this launch
    if (doLogoff && sidToLogoff > 1 && process.platform === 'win32' && isNativeHostAvailable()) {
      await runNativeCli(nativeHostPath(), [`--logoff-session=${sidToLogoff}`], 8000).catch(() => {});
    }
    rdpConnected = false;
    rdpConnecting = false;
    previewVisible = false;
    childSessionId = null;
    if (doLogoff) lastKnownChildSid = null;
    agentLaunchedForSid = 0;
    agentLaunchAttemptAt = 0;
    lastError = '';
    emitStatusAsync();
    return getStatus();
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
    if (childSessionId) args.push(`--keep-sid=${childSessionId}`);
    const res = await runNativeCli(nativeHostPath(), args, 15000);
    if (res?.env) lastEnv = res.env;
    emitStatusAsync();
    return res;
  }

  function createBridge() {
    return {
      name: 'child_session',
      ping: () => rpc('ping', {}, 2000),
      listWindows: () => rpc('listWindows', {}, 8000),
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
        return rpc('findWindow', q, 8000);
      },
      cursorState: params => rpc('winhelperCall', { cmd: 'cursor_state', params, timeoutMs: 4000 }, 5000),
      scan: params => rpc('winhelperCall', { cmd: 'scan', params: { ...params, ephemeral: true }, timeoutMs: 20000 }, 22000),
      resetScan: params => rpc('winhelperCall', { cmd: 'roi_diff_reset', params, timeoutMs: 4000 }, 5000),
      windowInfo: (hwnd) => rpc('windowInfo', { hwnd: Number(hwnd || 0) }, 5000),
      focusWindow: async (hwnd) => {
        const r = await rpc('focusWindow', { hwnd: Number(hwnd || 0) }, 5000);
        return Boolean(r?.ok ?? true);
      },
      resizeWindow: (hwnd, clientWidth, clientHeight, restore = true, noActivate = false) => rpc('resizeWindow', {
        hwnd, clientWidth, clientHeight, restore, noActivate: !!noActivate,
      }, 8000),
      sendToBack: async (hwnd) => {
        try {
          const r = await rpc('sendToBack', { hwnd: Number(hwnd || 0) }, 5000);
          return Boolean(r?.ok);
        } catch { return false; }
      },
      async capture(params = {}) {
        const res = await rpc('capture', params, 20000);
        if (!res?.image) throw new Error('Child Session 截屏返回空数据');
        const imported = await winhelper.call('import_capture', { data: res.image }, 15000);
        return {
          captureId: Number(imported.captureId || 0),
          width: Number(imported.width || res.width || 0),
          height: Number(imported.height || res.height || 0),
          client_width: Number(imported.width || res.width || 0),
          client_height: Number(imported.height || res.height || 0),
          title: res.title || '',
          backend: 'child_session',
        };
      },
      async captureFull(params = {}) {
        const res = await rpc('captureFull', params, 20000);
        if (!res?.image) throw new Error('Child Session 完整截屏返回空数据');
        const imported = await winhelper.call('import_capture', { data: res.image }, 15000);
        return {
          captureId: Number(imported.captureId || 0),
          width: Number(imported.width || res.width || 0),
          height: Number(imported.height || res.height || 0),
          title: res.title || '',
          backend: 'child_session',
        };
      },
      click: (x, y, opts = {}) => {
        const payload = { ...(opts || {}) };
        if (x !== null && x !== undefined && y !== null && y !== undefined) {
          payload.x = x;
          payload.y = y;
        }
        return rpc('click', payload, 8000);
      },
      mouseMove: (x, y, duration = 0, opts = {}) => rpc('mouseMove', { x, y, duration, ...(opts || {}) }, 6000),
      moveRelative: (dx, dy, opts = {}) => rpc('moveRelative', { dx, dy, ...(opts || {}) }, 6000),
      mouseButton: (button = 'left', mode = 'tap', opts = {}) => rpc('mouseButton', { button, mode, ...(opts || {}) }, 6000),
      drag: (x1, y1, x2, y2, duration, button, opts = {}) => rpc('drag', {
        x1, y1, x2, y2, duration, button, ...(opts || {}),
      }, 10000),
      scroll: (amount, horizontal = false, hwnd = 0) => rpc('scroll', { amount, horizontal, hwnd }, 5000),
      bgClick: (hwnd, x, y, button, double, hold, opts = {}) => rpc('bgClick', {
        hwnd, x, y, button, double, hold, activate: true, ...(opts || {}),
      }, 8000),
      bgMove: (hwnd, x, y, duration) => rpc('bgMove', { hwnd, x, y, duration }, 6000),
      bgDrag: (hwnd, x1, y1, x2, y2, duration, button, opts = {}) => rpc('bgDrag', {
        hwnd, x1, y1, x2, y2, duration, button, ...(opts || {}),
      }, 10000),
      bgScroll: (hwnd, amount, horizontal, x, y) => rpc('bgScroll', { hwnd, amount, horizontal, x, y }, 5000),
      bgKey: (hwnd, key, mode, hold, times) => rpc('bgKey', { hwnd, key, mode, hold, times }, 5000),
      bgCombo: (hwnd, combo, hold) => rpc('bgCombo', { hwnd, combo, hold }, 5000),
      bgText: (hwnd, text, interval) => rpc('bgText', { hwnd, text, interval }, 8000),
      key: (key, actionOrMode = 'press', hold = 0.05, times = 1, useScancode = true, hwnd = 0) => rpc('key', {
        key, hwnd,
        action: actionOrMode,
        mode: actionOrMode,
        hold,
        times,
        useScancode,
      }, 5000),
      combo: (combo, hold = 0.06, useScancode = true, hwnd = 0) => rpc('combo', { combo, hold, useScancode, hwnd }, 5000),
      typeText: (text, interval = 0.01, useScancode = true, hwnd = 0) => rpc('typeText', { text, interval, useScancode, hwnd }, 8000),
      getKeyStates: (keys) => rpc('getKeyStates', { keys: Array.isArray(keys) ? keys : [] }, 3000),
      ensureForegroundUnblocked: (params = {}) => rpc('ensureForegroundUnblocked', params, 5000),
      setClipboard: (text) => rpc('setClipboard', { text }, 4000),
      getClipboard: async () => {
        const r = await rpc('getClipboard', {}, 4000);
        return r?.text || '';
      },
      beep: () => rpc('beep', {}, 3000),
      hudUpdate: (params = {}) => rpc('hudUpdate', params, 4000),
      hudHide: () => rpc('hudHide', {}, 4000),
      drawOverlay: (params = {}) => rpc('drawOverlay', params, 4000),
      clearOverlay: () => rpc('clearOverlay', {}, 4000),
      runProgram: (params = {}) => {
        const wait = Boolean(params?.wait);
        const timeoutSec = Math.max(1, Number(params?.timeout || 30));
        const rpcTimeoutMs = wait ? Math.min(620000, (timeoutSec + 15) * 1000) : 10000;
        return rpc('runProgram', params || {}, rpcTimeoutMs);
      },
      releaseAll: () => rpc('releaseAll', {}, 3000),
    };
  }

  async function getStatus({ refreshEnv = false } = {}) {
    const [p, envRes] = await Promise.all([
      ping(),
      (refreshEnv || (!lastEnv && isNativeHostAvailable()))
        ? checkEnvironment().catch(() => lastEnv)
        : Promise.resolve(lastEnv),
    ]);
    const agentConnected = Boolean(p.connected);
    const activeSid = childSessionId || envRes?.childSessionId || null;
    const connectionState = rdpConnecting
      ? 'connecting'
      : ((rdpConnected || agentConnected) ? 'connected' : 'disconnected');
    return {
      ok: true,
      supported: process.platform === 'win32',
      nativeHostAvailable: isNativeHostAvailable(),
      autostartInstalled: isAutostartInstalled(),
      connected: agentConnected, // Backward compatible: true when child-session agent IPC is ready
      agentConnected,
      rdpConnected,
      rdpConnecting,
      connectionState,
      previewVisible,
      childSessionId: activeSid,
      lastError,
      lastGuardSummary,
      idleScheduledAt: idleScheduledAt || null,
      activeChildRuns,
      agentInfo: p.info || null,
      env: envRes || null,
      config: getConfig(),
      resolutions: VALID_RESOLUTIONS,
      fpsOptions: VALID_FPS,
    };
  }

  async function shutdown() {
    stopAgentPoll();
    cancelIdleTimer();
    if (config.logoffOnAppExit !== false && (ownedChildSession || rdpConnected)) {
      try {
        await disconnect({ logoff: true });
      } catch { /* ignore */ }
    }
    if (hostProc && !hostProc.killed) {
      try {
        await hostCall('quit', {}, 2500);
      } catch {
        try { hostProc?.kill(); } catch { /* ignore */ }
      }
      hostProc = null;
    }
    rdpConnected = false;
    rdpConnecting = false;
    previewVisible = false;
    childSessionId = null;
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
  isProcessElevated,
  needsElevatedAgent,
  createChildSessionAgentServer,
  createChildSessionManager,
};
