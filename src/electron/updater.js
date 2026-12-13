'use strict';

const { app, BrowserWindow } = require('electron');

const REPO_URL = 'https://github.com/LLroday/MeoAssistant';
const RELEASES_URL = `${REPO_URL}/releases`;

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

function createAppUpdater({ getSettings, prepareForInstall } = {}) {
  const currentVersion = app.getVersion();
  const isPackaged = Boolean(app.isPackaged);
  let autoUpdater = null;
  let initialized = false;
  let lastMirrorUrl = null;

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
      ({ autoUpdater } = require('electron-updater'));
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
      patchState({
        status: 'downloaded',
        latestVersion: info?.version || state.latestVersion,
        percent: 100,
        error: '',
      });
    });

    autoUpdater.on('error', (err) => {
      patchState({
        status: 'error',
        error: err?.message ? String(err.message) : String(err || '未知更新错误'),
        checkedAt: Date.now(),
      });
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

  async function installUpdate() {
    if (!isPackaged || !autoUpdater) return { ok: false, error: '当前没有待安装的更新' };
    if (state.status !== 'downloaded') return { ok: false, error: '更新尚未下载完成' };
    try {
      if (typeof prepareForInstall === 'function') {
        await prepareForInstall();
      }
      autoUpdater.quitAndInstall(false, true);
      return { ok: true };
    } catch (e) {
      const msg = e?.message ? String(e.message) : String(e);
      patchState({ status: 'error', error: msg });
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
    scheduleStartupCheck,
  };
}

module.exports = { createAppUpdater, REPO_URL, RELEASES_URL };
