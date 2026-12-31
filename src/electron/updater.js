'use strict';

const fs = require('node:fs');

const REPO_URL = 'https://github.com/LLroday/MeoAssistant';
const RELEASES_URL = `${REPO_URL}/releases`;

function getDefaultElectron() {
  return require('electron');
}

function normalizeMirrorUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) return '';
  return s.replace(/\/+$/, '');
}

function formatReleaseNotes(notes) {
  if (!notes) return '';
  if (typeof notes === 'string') return notes;
  if (Array.isArray(notes)) {
    return notes
      .map((n) => (typeof n === 'string' ? n : `${n.version ? `### v${n.version}\n` : ''}${n.note || ''}`))
      .filter(Boolean)
      .join('\n\n');
  }
  return String(notes);
}

function createAppUpdater({
  getSettings,
  prepareForInstall,
  onInstallError,
  electronModule,
  loadAutoUpdater,
} = {}) {
  const { app, BrowserWindow } = electronModule || getDefaultElectron();
  const currentVersion = app.getVersion();
  const isPackaged = Boolean(app.isPackaged);
  let autoUpdater = null;
  let initialized = false;
  let lastMirrorUrl = null;
  let phase = 'idle'; // 'idle' | 'preparing' | 'dispatching'
  let activeInstallError = null;
  let downloadedFilePath = '';

  let state = {
    status: isPackaged ? 'idle' : 'dev',
    currentVersion,
    latestVersion: '',
    releaseName: '',
    releaseNotes: '',
    releaseDate: '',
    percent: 0,
    bytesPerSecond: 0,
    transferred: 0,
    total: 0,
    error: '',
    checkedAt: 0,
    packaged: isPackaged,
    repoUrl: REPO_URL,
    releasesUrl: RELEASES_URL,
  };

  function broadcast() {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        try {
          win.webContents.send('meo:updateState', { ...state });
        } catch { /* ignore */ }
      }
    }
  }

  function patchState(patch) {
    state = { ...state, ...patch };
    broadcast();
    return { ...state };
  }

  function applyFeedIfNeeded(overrideMirror) {
    if (!autoUpdater) return;
    const settings = typeof getSettings === 'function' ? (getSettings() || {}) : {};
    const mirror = normalizeMirrorUrl(overrideMirror !== undefined ? overrideMirror : settings.update_mirror_url);
    if (mirror === lastMirrorUrl) return;
    lastMirrorUrl = mirror;
    if (mirror) {
      autoUpdater.setFeedURL({
        provider: 'generic',
        url: mirror,
      });
    } else {
      autoUpdater.setFeedURL({
        provider: 'github',
        owner: 'LLroday',
        repo: 'MeoAssistant',
      });
    }
  }

  function ensureInit() {
    if (initialized || !isPackaged) return Boolean(autoUpdater);
    initialized = true;
    try {
      autoUpdater = typeof loadAutoUpdater === 'function'
        ? loadAutoUpdater()
        : require('electron-updater').autoUpdater;
    } catch (e) {
      patchState({ status: 'error', error: `自动更新模块未加载：${e.message || e}` });
      return false;
    }

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = null;

    autoUpdater.on('checking-for-update', () => {
      patchState({ status: 'checking', error: '', percent: 0 });
    });

    autoUpdater.on('update-available', (info) => {
      patchState({
        status: 'available',
        latestVersion: info?.version || '',
        releaseName: info?.releaseName || '',
        releaseNotes: formatReleaseNotes(info?.releaseNotes),
        releaseDate: info?.releaseDate || '',
        checkedAt: Date.now(),
        error: '',
      });
    });

    autoUpdater.on('update-not-available', (info) => {
      patchState({
        status: 'not-available',
        latestVersion: info?.version || currentVersion,
        checkedAt: Date.now(),
        error: '',
      });
    });

    autoUpdater.on('download-progress', (progress) => {
      patchState({
        status: 'downloading',
        percent: Number(progress?.percent || 0),
        bytesPerSecond: Number(progress?.bytesPerSecond || 0),
        transferred: Number(progress?.transferred || 0),
        total: Number(progress?.total || 0),
        error: '',
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      downloadedFilePath = String(info?.downloadedFile || autoUpdater?.downloadedUpdateHelper?.file || '');
      patchState({
        status: 'downloaded',
        latestVersion: info?.version || state.latestVersion,
        percent: 100,
        error: '',
      });
    });

    autoUpdater.on('error', (err) => {
      const msg = err?.message ? String(err.message) : String(err || '未知更新错误');
      if (phase === 'preparing') {
        // Ignore unrelated background errors during controlled shutdown/preparation;
        // do not trigger premature recovery before preparation finishes.
        return;
      }
      const wasDispatching = phase === 'dispatching';
      if (wasDispatching) {
        phase = 'idle';
        activeInstallError = msg;
      }
      patchState({
        status: 'error',
        error: msg,
        checkedAt: Date.now(),
      });
      if (wasDispatching && typeof onInstallError === 'function') {
        try { onInstallError(err, msg); } catch { /* ignore */ }
      }
    });

    return true;
  }

  async function checkForUpdates(opts = {}) {
    if (!isPackaged) {
      return patchState({
        status: 'dev',
        checkedAt: Date.now(),
        error: '',
      });
    }
    if (!ensureInit()) return { ...state };
    try {
      applyFeedIfNeeded(opts.mirrorUrl);
      await autoUpdater.checkForUpdates();
      return { ...state };
    } catch (e) {
      return patchState({
        status: 'error',
        error: e?.message ? String(e.message) : String(e),
        checkedAt: Date.now(),
      });
    }
  }

  async function downloadUpdate() {
    if (!isPackaged) return { ok: false, error: '开发模式下不支持自动下载更新' };
    if (!ensureInit()) return { ok: false, error: state.error || '自动更新不可用' };
    try {
      patchState({ status: 'downloading', percent: 0, error: '' });
      await autoUpdater.downloadUpdate();
      return { ok: true, state: { ...state } };
    } catch (e) {
      const msg = e?.message ? String(e.message) : String(e);
      patchState({ status: 'error', error: msg });
      return { ok: false, error: msg };
    }
  }

  function suppressAutoInstallOnQuit() {
    if (autoUpdater) {
      autoUpdater.autoInstallOnAppQuit = false;
    }
  }

  async function installUpdate() {
    if (!isPackaged || !autoUpdater) return { ok: false, error: '当前没有待安装的更新' };
    if (state.status !== 'downloaded') return { ok: false, error: '更新尚未下载完成' };
    if (phase !== 'idle') return { ok: true, alreadyInstalling: true };

    // Preflight downloaded artifact before tearing down UI/backend so a missing
    // installer (NsisUpdater ENOENT -> shell.openPath silent quit) cannot exit cleanly without installing.
    const candidateFile = downloadedFilePath || String(autoUpdater?.downloadedUpdateHelper?.file || '');
    if (candidateFile && !fs.existsSync(candidateFile)) {
      const msg = `已下载的更新安装包不存在或已被清理，请重新下载更新：${candidateFile}`;
      patchState({ status: 'error', error: msg });
      return { ok: false, error: msg };
    }

    phase = 'preparing';
    activeInstallError = null;
    try {
      if (typeof prepareForInstall === 'function') {
        await prepareForInstall();
      }
    } catch (e) {
      const msg = e?.message ? String(e.message) : String(e);
      phase = 'idle';
      if (e && (e.cancelled || e.busy)) {
        return { ok: false, ...(e.cancelled ? { cancelled: true } : { busy: true }), error: msg };
      }
      patchState({ status: 'error', error: msg });
      if (typeof onInstallError === 'function') {
        try { onInstallError(e, msg); } catch { /* ignore */ }
      }
      return { ok: false, error: msg };
    }

    // Revalidate downloaded artifact immediately before dispatch (it could have been removed during teardown;
    // electron-updater's NsisUpdater ENOENT fallback via shell.openPath resolves without triggering 'error').
    const postPrepFile = downloadedFilePath || String(autoUpdater?.downloadedUpdateHelper?.file || '');
    if (postPrepFile && !fs.existsSync(postPrepFile)) {
      const msg = `更新安装包在准备阶段丢失或不可用，无法启动安装：${postPrepFile}`;
      phase = 'idle';
      patchState({ status: 'error', error: msg });
      if (typeof onInstallError === 'function') {
        try { onInstallError(new Error(msg), msg); } catch { /* ignore */ }
      }
      return { ok: false, error: msg };
    }

    phase = 'dispatching';
    try {
      autoUpdater.quitAndInstall(false, true);
      if (activeInstallError) {
        return { ok: false, error: activeInstallError };
      }
      return { ok: true };
    } catch (e) {
      const msg = e?.message ? String(e.message) : String(e);
      const wasDispatching = phase === 'dispatching';
      phase = 'idle';
      patchState({ status: 'error', error: msg });
      if (wasDispatching && typeof onInstallError === 'function') {
        try { onInstallError(e, msg); } catch { /* ignore */ }
      }
      return { ok: false, error: msg };
    }
  }

  function scheduleStartupCheck(delayMs = 8000) {
    if (!isPackaged) return;
    const settings = typeof getSettings === 'function' ? (getSettings() || {}) : {};
    if (settings.auto_check_updates === false) return;
    setTimeout(() => {
      void checkForUpdates().catch(() => {});
    }, delayMs);
  }

  return {
    getState: () => ({ ...state }),
    checkForUpdates,
    downloadUpdate,
    installUpdate,
    suppressAutoInstallOnQuit,
    scheduleStartupCheck,
  };
}

module.exports = { createAppUpdater, REPO_URL, RELEASES_URL };
