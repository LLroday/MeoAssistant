'use strict';

const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { windowsPowerShellEnv } = require('../shared/program-environment');
const { app, BrowserWindow, Menu, Tray, nativeImage, shell, ipcMain, dialog, screen, session } = require('electron');
const { startBackendServer } = require('../backend/server');
const { createAppUpdater, REPO_URL } = require('./updater');
const { createDesktopLifecycle } = require('./lifecycle');

const IS_PACKAGED = Boolean(app.isPackaged);
const ROOT_DIR = path.resolve(__dirname, '../..');
const RESOURCE_ROOT = IS_PACKAGED ? process.resourcesPath : ROOT_DIR;
const DATA_DIR = process.env.MEO_ASSISTANT_DATA
  ? path.resolve(process.env.MEO_ASSISTANT_DATA)
  : (IS_PACKAGED ? path.join(app.getPath('userData'), 'data') : path.join(ROOT_DIR, 'data'));
const NATIVE_DIR = path.join(RESOURCE_ROOT, 'native');
const UI_DIST_DIR = path.join(ROOT_DIR, 'dist/ui');
const ICON_PATH = fs.existsSync(path.join(RESOURCE_ROOT, 'assets/meo-assistant.ico'))
  ? path.join(RESOURCE_ROOT, 'assets/meo-assistant.ico')
  : path.join(ROOT_DIR, 'assets/meo-assistant.ico');
const TRAY_PNG_PATH = fs.existsSync(path.join(RESOURCE_ROOT, 'assets/meo-assistant.png'))
  ? path.join(RESOURCE_ROOT, 'assets/meo-assistant.png')
  : path.join(ROOT_DIR, 'assets/meo-assistant.png');

const IS_DEV = process.env.MEO_DEV === '1';
const DEV_URL = process.env.MEO_DEV_URL || '';
const BACKEND_PORT = Number(process.env.MEO_BACKEND_PORT || process.env.MEO_ASSISTANT_PORT || 8737);
const START_MINIMIZED_ARG = process.argv.some((a) => a === '--minimized' || a === '--autostart');
const SESSION_API_TOKEN = process.env.MEO_API_TOKEN || crypto.randomBytes(24).toString('hex');

app.setName('妙妙助手');
if (process.platform === 'win32') {
  app.setAppUserModelId('com.meo.assistant');
}

const ALLOW_MULTI = process.env.MEO_ALLOW_MULTI === '1';
const IS_ELEVATED_RELAUNCH = process.argv.includes('--elevated-relaunch');

function detectIsElevated() {
  if (process.platform !== 'win32') return false;
  try {
    const r = spawnSync('net', ['session'], { stdio: 'ignore', windowsHide: true, timeout: 2500 });
    return r.status === 0;
  } catch {
    return false;
  }
}

const IS_ELEVATED = detectIsElevated();

function acquireSingleInstanceLock() {
  if (ALLOW_MULTI) return true;
  if (app.requestSingleInstanceLock()) return true;
  if (!IS_ELEVATED_RELAUNCH) return false;
  // Wait briefly for the previous non-elevated instance to complete shutdown and release the lock and port
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    } catch { break; }
    if (app.requestSingleInstanceLock()) return true;
  }
  return false;
}

const GOT_SINGLE_INSTANCE_LOCK = acquireSingleInstanceLock();
if (!GOT_SINGLE_INSTANCE_LOCK) {
  app.quit();
}

let mainWindow = null;
let collectorWindow = null;
let uiGraphWindow = null;
let agentWindow = null;
let tray = null;
let trayHintShown = false;
let backendHandle = null;
let appUpdater = null;

function getDesktopPrefs() {
  const s = backendHandle?.services?.configStore?.getSettings?.() || {};
  let loginAuto = Boolean(s.auto_start);
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const li = app.getLoginItemSettings({ args: ['--minimized'] });
      if (typeof li?.openAtLogin === 'boolean') loginAuto = li.openAtLogin;
    }
  } catch { /* ignore */ }
  return {
    closeToTray: s.close_to_tray !== false,
    autoStart: loginAuto,
    startMinimized: s.start_minimized !== false,
    isElevated: IS_ELEVATED,
  };
}

function applyDesktopPrefs(patch = {}) {
  const cur = getDesktopPrefs();
  const next = {
    closeToTray: patch.closeToTray !== undefined ? Boolean(patch.closeToTray) : cur.closeToTray,
    autoStart: patch.autoStart !== undefined ? Boolean(patch.autoStart) : cur.autoStart,
    startMinimized: patch.startMinimized !== undefined ? Boolean(patch.startMinimized) : cur.startMinimized,
  };
  try {
    backendHandle?.services?.configStore?.saveConfig?.({
      settings: {
        close_to_tray: next.closeToTray,
        auto_start: next.autoStart,
        start_minimized: next.startMinimized,
      },
    });
  } catch { /* ignore */ }
  try {
    if (process.platform === 'win32' || process.platform === 'darwin') {
      app.setLoginItemSettings({
        openAtLogin: next.autoStart,
        args: next.startMinimized ? ['--minimized'] : [],
      });
    }
  } catch { /* ignore */ }
  rebuildTrayMenu();
  return next;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    const targetUrl = DEV_URL || backendHandle?.baseUrl || `http://127.0.0.1:${BACKEND_PORT}`;
    mainWindow = createWindow(targetUrl, { startHidden: false });
    return;
  }
  try { mainWindow.setSkipTaskbar(false); } catch { /* ignore */ }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  if (typeof mainWindow.moveTop === 'function') mainWindow.moveTop();
  // On Windows, SetForegroundWindow can suppress focus after hide(); a brief
  // alwaysOnTop toggle reliably brings the restored window to the front.
  const wasAlwaysOnTop = mainWindow.isAlwaysOnTop();
  if (!wasAlwaysOnTop && process.platform === 'win32') {
    mainWindow.setAlwaysOnTop(true);
    mainWindow.show();
    mainWindow.focus();
    mainWindow.setAlwaysOnTop(false);
  } else {
    mainWindow.focus();
  }
  try { app.focus({ steal: true }); } catch { /* ignore */ }
}

function buildTrayMenu() {
  const prefs = getDesktopPrefs();
  const cs = backendHandle?.services?.childSession;
  const runner = backendHandle?.services?.runner;
  const csSt = cs?.getStatus?.() || {};
  const csOnline = Boolean(csSt.connected || csSt.rdpConnected || csSt.agentConnected);
  const activeCount = runner?.activeRuns?.()?.length || 0;

  return Menu.buildFromTemplate([
    {
      label: activeCount > 0 ? `妙妙助手（${activeCount} 个任务运行中）` : '妙妙助手 · 空闲待命',
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '打开主界面',
      click: () => showMainWindow(),
    },
    {
      label: csSt.previewVisible ? '隐藏子会话实时预览' : '打开子会话实时预览',
      enabled: csOnline,
      click: () => {
        if (cs) void cs.setPreview(!Boolean(cs.getStatus?.()?.previewVisible)).catch(() => {});
      },
    },
    {
      label: activeCount > 0 ? `停止全部运行中任务 (${activeCount})` : '停止全部运行中任务',
      enabled: activeCount > 0,
      click: () => {
        if (runner) void runner.stopAll().catch(() => {});
      },
    },
    { type: 'separator' },
    {
      label: '关闭窗口时最小化到托盘',
      type: 'checkbox',
      checked: prefs.closeToTray,
      click: (item) => applyDesktopPrefs({ closeToTray: item.checked }),
    },
    {
      label: '开机自启（静默驻留托盘）',
      type: 'checkbox',
      checked: prefs.autoStart,
      click: (item) => applyDesktopPrefs({ autoStart: item.checked }),
    },
    ...(process.platform === 'win32'
      ? [{
          label: IS_ELEVATED ? '当前已以管理员身份运行' : '以管理员身份重启（兼容管理员游戏窗口）',
          enabled: !IS_ELEVATED,
          click: () => { void relaunchAsAdmin().catch(() => {}); },
        }]
      : []),
    { type: 'separator' },
    {
      label: '检查版本更新',
      click: () => {
        showMainWindow();
        if (appUpdater) void appUpdater.checkForUpdates().catch(() => {});
      },
    },
    {
      label: '退出妙妙助手',
      click: () => {
        lifecycle.requestQuit();
      },
    },
  ]);
}

function rebuildTrayMenu() {
  if (!tray || tray.isDestroyed?.()) return;
  // On Windows we pop up a fresh dynamic menu directly inside right-click;
  // avoid calling setContextMenu + popUpContextMenu together (which causes
  // menu replacement races where clicks on "打开主界面" are silently dropped).
  if (process.platform !== 'win32') {
    tray.setContextMenu(buildTrayMenu());
  }
}

function initTray() {
  if (tray && !tray.isDestroyed?.()) return tray;
  let img = null;
  if (fs.existsSync(TRAY_PNG_PATH)) img = nativeImage.createFromPath(TRAY_PNG_PATH);
  else if (fs.existsSync(ICON_PATH)) img = nativeImage.createFromPath(ICON_PATH);
  else img = nativeImage.createEmpty();

  tray = new Tray(img);
  tray.setToolTip('妙妙助手 · Meo Assistant（单击或双击打开主界面）');
  tray.on('click', () => showMainWindow());
  tray.on('double-click', () => showMainWindow());
  tray.on('right-click', () => {
    tray.popUpContextMenu(buildTrayMenu());
  });
  if (process.platform !== 'win32') {
    tray.setContextMenu(buildTrayMenu());
  }
  return tray;
}

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开数据目录',
          click: () => { void shell.openPath(DATA_DIR); },
        },
        {
          label: '重新加载界面',
          accelerator: 'CmdOrCtrl+R',
          click: () => { mainWindow?.webContents.reload(); },
        },
        { type: 'separator' },
        {
          label: '退出妙妙助手',
          accelerator: 'Alt+F4',
          click: () => {
            lifecycle.requestQuit();
          },
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '刷新', role: 'reload' },
        { label: '强制刷新', role: 'forceReload' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '开发者工具', accelerator: 'F12', role: 'toggleDevTools' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '快速上手与使用帮助',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            showMainWindow();
            mainWindow.webContents.send('meo:openGuide');
          },
        },
        { type: 'separator' },
        {
          label: '检查版本更新',
          click: () => {
            if (appUpdater) void appUpdater.checkForUpdates().catch(() => {});
          },
        },
        {
          label: '打开 GitHub 开源仓库',
          click: () => { void shell.openExternal(REPO_URL); },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function appendRendererLog(tag, detail) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const logPath = path.join(DATA_DIR, 'renderer-errors.log');
    try {
      const st = fs.statSync(logPath);
      if (st.size > 256 * 1024) fs.truncateSync(logPath, 0);
    } catch { /* ignore */ }
    const line = `[${new Date().toISOString()}] [${tag}] ${String(detail || '').replace(/\r?\n/g, ' | ')}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  } catch { /* ignore */ }
}

function attachRendererDiagnostics(win, label = 'main', reloadUrl = '') {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  let retryCount = 0;
  wc.on('console-message', (_ev, level, message, line, sourceId) => {
    if (level >= 3 || (level === 2 && !String(message || '').includes('Electron Security Warning'))) {
      appendRendererLog(`${label}:console:${level}`, `${message} (${sourceId || ''}:${line || 0})`);
    }
  });
  wc.on('did-fail-load', (_ev, errorCode, errorDescription, validatedURL, isMainFrame) => {
    appendRendererLog(`${label}:did-fail-load`, `code=${errorCode} desc=${errorDescription} url=${validatedURL} main=${isMainFrame}`);
    if (isMainFrame && errorCode !== -3 && retryCount < 3 && !win.isDestroyed()) {
      retryCount += 1;
      const target = reloadUrl || validatedURL;
      if (target) {
        setTimeout(() => {
          if (!win.isDestroyed()) void win.loadURL(target);
        }, 500 * retryCount);
      }
    }
  });
  wc.on('did-finish-load', () => { retryCount = 0; });
  wc.on('render-process-gone', (_ev, details) => {
    appendRendererLog(`${label}:render-process-gone`, JSON.stringify(details || {}));
  });
  wc.on('preload-error', (_ev, preloadPath, err) => {
    appendRendererLog(`${label}:preload-error`, `${preloadPath}: ${err?.stack || err?.message || err}`);
  });
}

function createWindow(startUrl, { startHidden = false } = {}) {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    title: '妙妙助手 · Meo Assistant',
    backgroundColor: '#f3f5f9',
    autoHideMenuBar: true,
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  attachRendererDiagnostics(win, 'main', startUrl);
  lifecycle.attachWindow(win);

  win.once('ready-to-show', () => {
    if (!win.isDestroyed() && !startHidden) win.show();
  });

  win.on('close', (ev) => {
    const prefs = getDesktopPrefs();
    if (!lifecycle.isQuitting() && prefs.closeToTray && tray) {
      ev.preventDefault();
      win.hide();
      rebuildTrayMenu();
      if (!trayHintShown && process.platform === 'win32') {
        trayHintShown = true;
        try {
          tray.displayBalloon({
            title: '妙妙助手已最小化到系统托盘',
            content: '定时自动任务与子会话将继续在后台运行；双击托盘图标可重新打开，右键可退出。',
          });
        } catch { /* ignore */ }
      }
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  void win.loadURL(startUrl);
  return win;
}

function openOrFocusCollectorWindow(opts = {}) {
  const baseUrl = DEV_URL || backendHandle?.baseUrl || `http://127.0.0.1:${BACKEND_PORT}`;
  const params = new URLSearchParams({ view: 'collector' });
  if (opts.collectionId) params.set('collection', String(opts.collectionId));
  if (opts.projectId) params.set('project', String(opts.projectId));
  if (opts.flowId) params.set('flow', String(opts.flowId));
  if (opts.windowTitle) params.set('window', String(opts.windowTitle));
  const targetUrl = `${baseUrl.replace(/\/+$/, '')}/?${params.toString()}`;

  if (collectorWindow && !collectorWindow.isDestroyed()) {
    if (collectorWindow.isMinimized()) collectorWindow.restore();
    collectorWindow.show();
    collectorWindow.focus();
    try {
      collectorWindow.webContents.send('meo:collectorFocus', opts);
    } catch { /* ignore */ }
    return { ok: true, reused: true };
  }

  let width = 1520;
  let height = 940;
  try {
    const wa = screen.getPrimaryDisplay().workAreaSize;
    width = Math.max(1120, Math.min(1600, wa.width - 80));
    height = Math.max(720, Math.min(980, wa.height - 60));
  } catch { /* ignore */ }

  const win = new BrowserWindow({
    width,
    height,
    minWidth: 1080,
    minHeight: 680,
    title: '妙妙助手 · 素材快速收集台',
    backgroundColor: '#f3f5f9',
    autoHideMenuBar: true,
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  lifecycle.attachWindow(win);

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });

  win.on('closed', () => {
    if (collectorWindow === win) collectorWindow = null;
  });

  collectorWindow = win;
  void win.loadURL(targetUrl);
  return { ok: true, reused: false };
}

function openOrFocusUiGraphWindow(opts = {}) {
  const baseUrl = DEV_URL || backendHandle?.baseUrl || `http://127.0.0.1:${BACKEND_PORT}`;
  const params = new URLSearchParams({ view: 'uigraph' });
  if (opts.projectId) params.set('project', String(opts.projectId));
  if (opts.graphId) params.set('graph', String(opts.graphId));
  if (opts.screenId) params.set('screen', String(opts.screenId));
  if (opts.windowTitle) params.set('window', String(opts.windowTitle));
  const targetUrl = `${baseUrl.replace(/\/+$/, '')}/?${params.toString()}`;

  if (uiGraphWindow && !uiGraphWindow.isDestroyed()) {
    if (uiGraphWindow.isMinimized()) uiGraphWindow.restore();
    uiGraphWindow.show();
    uiGraphWindow.focus();
    try {
      uiGraphWindow.webContents.send('meo:uiGraphFocus', opts);
    } catch { /* ignore */ }
    return { ok: true, reused: true };
  }

  let width = 1480;
  let height = 900;
  try {
    const wa = screen.getPrimaryDisplay().workAreaSize;
    width = Math.max(1040, Math.min(1560, wa.width - 80));
    height = Math.max(680, Math.min(940, wa.height - 60));
  } catch { /* ignore */ }

  const win = new BrowserWindow({
    width,
    height,
    minWidth: 920,
    minHeight: 600,
    title: '妙妙助手 · 界面路由图谱工作台',
    backgroundColor: '#f3f5f9',
    autoHideMenuBar: true,
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  lifecycle.attachWindow(win);

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });

  win.on('closed', () => {
    if (uiGraphWindow === win) uiGraphWindow = null;
  });

  uiGraphWindow = win;
  void win.loadURL(targetUrl);
  return { ok: true, reused: false };
}

function openOrFocusAgentWindow(opts = {}) {
  const baseUrl = DEV_URL || backendHandle?.baseUrl || `http://127.0.0.1:${BACKEND_PORT}`;
  const params = new URLSearchParams({ view: 'agent' });
  if (opts.projectId) params.set('project', String(opts.projectId));
  if (opts.flowId) params.set('flow', String(opts.flowId));
  if (opts.tab) params.set('tab', String(opts.tab));
  if (opts.sessionId) params.set('session', String(opts.sessionId));
  const targetUrl = `${baseUrl.replace(/\/+$/, '')}/?${params.toString()}`;

  if (agentWindow && !agentWindow.isDestroyed()) {
    if (agentWindow.isMinimized()) agentWindow.restore();
    agentWindow.show();
    agentWindow.focus();
    try {
      agentWindow.webContents.send('meo:agentFocus', opts);
    } catch { /* ignore */ }
    return { ok: true, reused: true };
  }

  let width = 1380;
  let height = 880;
  try {
    const wa = screen.getPrimaryDisplay().workAreaSize;
    width = Math.max(1020, Math.min(1480, wa.width - 100));
    height = Math.max(680, Math.min(920, wa.height - 70));
  } catch { /* ignore */ }

  const win = new BrowserWindow({
    width,
    height,
    minWidth: 940,
    minHeight: 620,
    title: '妙妙助手 · AI Agent 工作台',
    backgroundColor: '#f8fafc',
    autoHideMenuBar: true,
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  attachRendererDiagnostics(win, 'agent', targetUrl);
  lifecycle.attachWindow(win);

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url && /^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('closed', () => {
    if (agentWindow === win) agentWindow = null;
  });

  agentWindow = win;
  void win.loadURL(targetUrl);
  return { ok: true, reused: false };
}

function destroyAllWindowsAndTray() {
  if (tray) {
    try { tray.destroy(); } catch { /* ignore */ }
    tray = null;
  }
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch { /* ignore */ }
  }
  mainWindow = null;
  collectorWindow = null;
  uiGraphWindow = null;
  agentWindow = null;
}

async function gracefulCloseWindowsAndTray({ interactiveConfirm = true, graceMs = 1200 } = {}) {
  const openWins = BrowserWindow.getAllWindows().filter((w) => w && !w.isDestroyed());
  let cancelled = false;
  const cleanupFns = [];

  if (openWins.length > 0) {
    const waiters = openWins.map((win) => new Promise((resolve) => {
      const wc = win.webContents;
      const onPreventUnload = (ev) => {
        if (cancelled) {
          resolve();
          return;
        }
        if (interactiveConfirm) {
          let choice = 1;
          try {
            choice = dialog.showMessageBoxSync(win, {
              type: 'warning',
              buttons: ['放弃未保存修改并继续', '取消'],
              defaultId: 1,
              cancelId: 1,
              noLink: true,
              title: '存在未保存的修改',
              message: '检测到当前窗口有未保存的流程编辑或正在写入的配置。',
              detail: '点击「取消」返回保存，或点击「放弃未保存修改并继续」退出/安装更新。',
            });
          } catch { choice = 1; }
          if (choice === 0) {
            ev.preventDefault();
          } else {
            cancelled = true;
            resolve();
          }
        } else {
          ev.preventDefault();
        }
      };
      if (wc && typeof wc.once === 'function') {
        wc.once('will-prevent-unload', onPreventUnload);
        cleanupFns.push(() => {
          try { if (!win.isDestroyed()) wc.removeListener('will-prevent-unload', onPreventUnload); } catch { /* ignore */ }
        });
      }
      win.once('closed', resolve);
      try { win.close(); } catch { resolve(); }
    }));

    let timer = null;
    try {
      await Promise.race([
        Promise.all(waiters),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(200, Number(graceMs) || 1200));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      for (const fn of cleanupFns) fn();
    }
  }

  if (cancelled) {
    throw Object.assign(new Error('已取消：存在未保存的修改'), { cancelled: true });
  }
  destroyAllWindowsAndTray();
}

async function shutdownBackend(timeoutMs = 6500) {
  if (!backendHandle) return { ok: true };
  const h = backendHandle;
  backendHandle = null;
  const ceiling = Math.max(1500, Number(timeoutMs) || 6500);
  const innerBudget = Math.max(1000, ceiling - 800);
  let timer = null;
  let timedOut = false;
  let result = null;
  try {
    result = await Promise.race([
      Promise.resolve().then(() => h.shutdown({ budgetMs: innerBudget })),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve({ ok: false, timedOut: true });
        }, ceiling);
        timer.unref?.();
      }),
    ]);
  } catch (e) {
    result = { ok: false, error: e?.message || String(e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (timedOut || result?.ok === false) {
    try { await h.forceCleanupDaemons?.(1200); } catch { /* ignore */ }
  }
  return result || { ok: !timedOut };
}

const lifecycle = createDesktopLifecycle({
  app,
  destroyAllWindowsAndTray,
  gracefulCloseWindowsAndTray,
  shutdownBackend,
  isTrayActive: () => Boolean(tray),
  shutdownTimeoutMs: 6500,
  onInstallError: (_err, msg) => {
    appUpdater?.suppressAutoInstallOnQuit?.();
    try {
      dialog.showErrorBox(
        '妙妙助手更新安装失败',
        `自动安装更新时发生错误，应用将重新启动：\n${msg || '未知错误'}`,
      );
    } catch { /* ignore */ }
    if (IS_PACKAGED) {
      try { app.releaseSingleInstanceLock(); } catch { /* ignore */ }
      try { app.relaunch(); } catch { /* ignore */ }
      app.exit(0);
    }
  },
});

async function relaunchAsAdmin() {
  if (process.platform !== 'win32') {
    return { ok: false, error: '仅 Windows 支持管理员身份重启' };
  }
  if (IS_ELEVATED) {
    return { ok: true, alreadyElevated: true };
  }
  const exePath = process.execPath;
  const relaunchArgs = IS_PACKAGED
    ? ['--elevated-relaunch']
    : [ROOT_DIR, '--elevated-relaunch'];
  const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const argExpr = `@(${relaunchArgs.map(psQuote).join(', ')})`;
  const psCmd = `Start-Process -FilePath ${psQuote(exePath)} -ArgumentList ${argExpr} -WorkingDirectory ${psQuote(IS_PACKAGED ? path.dirname(exePath) : ROOT_DIR)} -Verb RunAs`;

  const ok = await new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
      env: windowsPowerShellEnv(),
      windowsHide: true,
      stdio: 'ignore',
    });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });

  if (!ok) {
    return { ok: false, cancelled: true, error: '已取消管理员授权或提权失败' };
  }

  appUpdater?.suppressAutoInstallOnQuit?.();
  const exitRes = await lifecycle.prepareForControlledExit(6500, { interactiveConfirm: false });
  if (exitRes && exitRes.ok === false) {
    return exitRes;
  }
  app.exit(0);
  return { ok: true };
}

ipcMain.on('meo:getApiToken', (ev) => {
  ev.returnValue = SESSION_API_TOKEN;
});
ipcMain.handle('meo:getDesktopPrefs', () => getDesktopPrefs());
ipcMain.handle('meo:setDesktopPrefs', (_ev, patch) => applyDesktopPrefs(patch || {}));
ipcMain.handle('meo:openDataDir', () => shell.openPath(DATA_DIR));
ipcMain.handle('meo:openExternal', (_ev, url) => {
  if (url && /^https?:\/\//i.test(String(url))) {
    return shell.openExternal(String(url));
  }
  return false;
});
ipcMain.handle('meo:getBackendInfo', () => ({
  port: backendHandle?.port || BACKEND_PORT,
  baseUrl: backendHandle?.baseUrl || `http://127.0.0.1:${BACKEND_PORT}`,
  dataDir: DATA_DIR,
  packaged: IS_PACKAGED,
  isElevated: IS_ELEVATED,
}));
ipcMain.handle('meo:relaunchAsAdmin', () => relaunchAsAdmin());
ipcMain.handle('meo:openCollectorWindow', (_ev, opts) => openOrFocusCollectorWindow(opts || {}));
ipcMain.handle('meo:setCollectorAlwaysOnTop', (_ev, flag) => {
  if (collectorWindow && !collectorWindow.isDestroyed()) {
    collectorWindow.setAlwaysOnTop(Boolean(flag));
    return { ok: true, alwaysOnTop: Boolean(flag) };
  }
  return { ok: false };
});
ipcMain.handle('meo:openUiGraphWindow', (_ev, opts) => openOrFocusUiGraphWindow(opts || {}));
ipcMain.handle('meo:openAgentWindow', (_ev, opts) => openOrFocusAgentWindow(opts || {}));
ipcMain.handle('meo:setAgentAlwaysOnTop', (_ev, flag) => {
  if (agentWindow && !agentWindow.isDestroyed()) {
    agentWindow.setAlwaysOnTop(Boolean(flag));
    return { ok: true, alwaysOnTop: Boolean(flag) };
  }
  return { ok: false };
});
ipcMain.handle('meo:openFlowInMain', (_ev, flowId) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showMainWindow();
    try {
      mainWindow.webContents.send('meo:openFlowInMain', { flowId: String(flowId || '') });
    } catch { /* ignore */ }
    return { ok: true };
  }
  return { ok: false };
});
ipcMain.handle('meo:openKnowledgeInMain', (_ev, opts) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    try {
      mainWindow.webContents.send('meo:knowledgeFocus', opts || {});
    } catch { /* ignore */ }
    return { ok: true };
  }
  return { ok: false };
});
ipcMain.handle('meo:setUiGraphAlwaysOnTop', (_ev, flag) => {
  if (uiGraphWindow && !uiGraphWindow.isDestroyed()) {
    uiGraphWindow.setAlwaysOnTop(Boolean(flag));
    return { ok: true, alwaysOnTop: Boolean(flag) };
  }
  return { ok: false };
});
ipcMain.handle('meo:getUpdateState', () => (appUpdater ? appUpdater.getState() : null));
ipcMain.handle('meo:checkForUpdates', (_ev, opts) => (appUpdater ? appUpdater.checkForUpdates(opts || {}) : null));
ipcMain.handle('meo:downloadUpdate', () => (appUpdater ? appUpdater.downloadUpdate() : { ok: false, error: '更新器未初始化' }));
ipcMain.handle('meo:installUpdate', () => (appUpdater ? appUpdater.installUpdate() : { ok: false, error: '更新器未初始化' }));

if (GOT_SINGLE_INSTANCE_LOCK) {
  app.on('second-instance', () => {
    if (lifecycle.isQuitting() || lifecycle.isPreparingInstall()) return;
    showMainWindow();
  });

  app.whenReady().then(async () => {
    // Purge stale HTTP disk cache on startup so rebuilt/updated Vite bundles never serve outdated index.html hashes.
    try { await session.defaultSession.clearCache(); } catch { /* ignore */ }
    buildMenu();
    const startOpts = {
      host: '127.0.0.1',
      port: BACKEND_PORT,
      dataDir: DATA_DIR,
      nativeDir: NATIVE_DIR,
      uiDistDir: UI_DIST_DIR,
      projectRoot: RESOURCE_ROOT,
      authToken: SESSION_API_TOKEN,
      onShutdownRequest: () => {
        lifecycle.requestQuit();
      },
      onRestartRequest: () => {
        // Suppress electron-updater's autoInstallOnAppQuit during controlled relaunches
        // and release backend port & single-instance lock BEFORE relaunching.
        appUpdater?.suppressAutoInstallOnQuit?.();
        lifecycle.prepareForControlledExit(6500, { interactiveConfirm: false }).then((res) => {
          if (res && res.ok === false) return;
          app.relaunch();
          app.exit(0);
        });
      },
    };
    try {
      backendHandle = await startBackendServer(startOpts);
    } catch (e) {
      if (e && e.code === 'EADDRINUSE' && !DEV_URL) {
        try {
          backendHandle = await startBackendServer({ ...startOpts, port: 0 });
        } catch (e2) {
          dialog.showErrorBox('妙妙助手启动失败', `本地服务启动失败（端口 ${BACKEND_PORT} 已被占用且回退失败）：\n${e2.message || e2}`);
          app.quit();
          return;
        }
      } else {
        dialog.showErrorBox('妙妙助手启动失败', `本地服务启动失败（端口 ${BACKEND_PORT}）：\n${e.message || e}`);
        app.quit();
        return;
      }
    }

    initTray();
    appUpdater = createAppUpdater({
      getSettings: () => backendHandle?.services?.configStore?.getSettings?.() || {},
      prepareForInstall: () => lifecycle.prepareForInstall(),
      onInstallError: (err, msg) => lifecycle.handleInstallError(err, msg),
    });
    const targetUrl = DEV_URL || backendHandle.baseUrl;
    const prefs = getDesktopPrefs();
    mainWindow = createWindow(targetUrl, { startHidden: START_MINIMIZED_ARG && prefs.startMinimized });
    appUpdater.scheduleStartupCheck(8000);
    if (IS_DEV && process.env.MEO_OPEN_DEVTOOLS === '1') {
      mainWindow.webContents.openDevTools({ mode: 'detach' });
    }
  });
}

if (GOT_SINGLE_INSTANCE_LOCK) {
  lifecycle.attachApp();
}
