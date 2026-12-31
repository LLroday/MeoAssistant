'use strict';

/**
 * Coordinates desktop window/tray teardown, backend shutdown, single-instance
 * lock release, session-end handling, and updater installation sequencing so:
 *  - Windows are given a graceful close opportunity (with explicit user confirmation
 *    if a renderer vetoes unload due to unsaved edits) before destructive fallback;
 *  - Destroying windows during quit or update preparation never triggers a
 *    premature `window-all-closed -> app.quit()` race;
 *  - Explicit update installation and controlled restart are serialized;
 *  - Multiple `before-quit` events share one memoized shutdown promise and
 *    cannot bypass cleanup before `allowFinalQuit` is armed;
 *  - `session-end` is bound to `BrowserWindow` instances (Electron 33 API);
 *  - Update-install failures reset state and trigger visible recovery instead
 *    of leaving an invisible zombie process.
 */
function createDesktopLifecycle({
  app,
  destroyAllWindowsAndTray,
  gracefulCloseWindowsAndTray = null,
  shutdownBackend,
  onInstallError = null,
  isTrayActive = () => false,
  platform = process.platform,
  shutdownTimeoutMs = 6500,
  failsafeExitMs = 2500,
} = {}) {
  let quitting = false;
  let preparingInstall = false;
  let allowFinalQuit = false;
  let shutdownPromise = null;
  let finalQuitScheduled = false;
  let sessionEnded = false;

  function ensureShutdown(timeoutMs = shutdownTimeoutMs) {
    if (!shutdownPromise) {
      try {
        const res = typeof shutdownBackend === 'function' ? shutdownBackend(timeoutMs) : null;
        shutdownPromise = Promise.resolve(res).catch(() => null);
      } catch {
        shutdownPromise = Promise.resolve(null);
      }
    }
    return shutdownPromise;
  }

  function releaseLockSafe() {
    try { app?.releaseSingleInstanceLock?.(); } catch { /* ignore */ }
  }

  function destroyUiSafe() {
    try { destroyAllWindowsAndTray?.(); } catch { /* ignore */ }
  }

  async function closeUiGracefullySafe(opts = {}) {
    if (typeof gracefulCloseWindowsAndTray === 'function') {
      try {
        await gracefulCloseWindowsAndTray(opts);
        return { cancelled: false };
      } catch (e) {
        if (e && e.cancelled) {
          return { cancelled: true, error: e };
        }
        // Non-cancellation error -> fall through to hard destroy
      }
    }
    destroyUiSafe();
    return { cancelled: false };
  }

  function requestQuit() {
    quitting = true;
    app?.quit?.();
  }

  async function prepareForControlledExit(timeoutMs = shutdownTimeoutMs, opts = {}) {
    if (preparingInstall) {
      return { ok: false, busy: true, error: '正在准备安装更新，无法同时执行重启' };
    }
    if (finalQuitScheduled) {
      return { ok: false, busy: true, error: '应用正在退出中' };
    }
    quitting = true;
    finalQuitScheduled = true;
    allowFinalQuit = false;
    const uiRes = await closeUiGracefullySafe({ interactiveConfirm: opts.interactiveConfirm !== false });
    if (uiRes.cancelled) {
      quitting = false;
      finalQuitScheduled = false;
      allowFinalQuit = false;
      return { ok: false, cancelled: true, error: uiRes.error?.message || '已取消退出' };
    }
    await ensureShutdown(timeoutMs);
    releaseLockSafe();
    allowFinalQuit = true;
    return { ok: true };
  }

  async function prepareForInstall() {
    if (finalQuitScheduled && !preparingInstall) {
      throw Object.assign(new Error('应用正在退出中，无法同时启动更新安装'), { busy: true });
    }
    quitting = true;
    preparingInstall = true;
    allowFinalQuit = false;
    const uiRes = await closeUiGracefullySafe({ interactiveConfirm: true });
    if (uiRes.cancelled) {
      quitting = false;
      preparingInstall = false;
      allowFinalQuit = false;
      throw uiRes.error || Object.assign(new Error('已取消：存在未保存的修改'), { cancelled: true });
    }
    await ensureShutdown(shutdownTimeoutMs);
    releaseLockSafe();
    allowFinalQuit = true;
  }

  function handleInstallError(err, message) {
    preparingInstall = false;
    allowFinalQuit = false;
    quitting = false;
    finalQuitScheduled = false;
    shutdownPromise = null;
    if (typeof onInstallError === 'function') {
      onInstallError(err, message);
    }
  }

  function handleSessionEnd() {
    if (sessionEnded) return;
    sessionEnded = true;
    quitting = true;
    allowFinalQuit = true;
    destroyUiSafe();
    void ensureShutdown(Math.min(3500, shutdownTimeoutMs)).finally(() => {
      releaseLockSafe();
    });
  }

  function attachWindow(win) {
    if (!win || typeof win.on !== 'function') return win;
    win.on('session-end', () => {
      handleSessionEnd();
    });
    return win;
  }

  function onBeforeQuit(ev) {
    if (allowFinalQuit) return;
    quitting = true;
    if (ev && typeof ev.preventDefault === 'function') {
      ev.preventDefault();
    }
    if (preparingInstall) {
      // Explicit installUpdate() owns shutdown + quitAndInstall().
      return;
    }
    if (finalQuitScheduled) return;
    finalQuitScheduled = true;

    const finishQuit = () => {
      releaseLockSafe();
      allowFinalQuit = true;
      const failsafe = setTimeout(() => {
        try { app?.exit?.(0); } catch { /* ignore */ }
      }, Math.max(200, Number(failsafeExitMs) || 2500));
      failsafe.unref?.();
      try { app?.quit?.(); } catch { /* ignore */ }
    };

    if (typeof gracefulCloseWindowsAndTray !== 'function') {
      destroyUiSafe();
      void ensureShutdown(shutdownTimeoutMs).finally(finishQuit);
      return;
    }

    void closeUiGracefullySafe({ interactiveConfirm: true }).then((uiRes) => {
      if (uiRes.cancelled) {
        quitting = false;
        finalQuitScheduled = false;
        allowFinalQuit = false;
        return;
      }
      return ensureShutdown(shutdownTimeoutMs).finally(finishQuit);
    });
  }

  function onWindowAllClosed() {
    if (preparingInstall || finalQuitScheduled || shutdownPromise) {
      return;
    }
    if (platform !== 'darwin' && (!isTrayActive() || quitting)) {
      app?.quit?.();
    }
  }

  function attachApp() {
    if (!app || typeof app.on !== 'function') return;
    app.on('before-quit', onBeforeQuit);
    app.on('window-all-closed', onWindowAllClosed);
  }

  return {
    attachApp,
    attachWindow,
    requestQuit,
    prepareForControlledExit,
    prepareForInstall,
    handleInstallError,
    handleSessionEnd,
    ensureShutdown,
    onBeforeQuit,
    onWindowAllClosed,
    isQuitting: () => quitting,
    isPreparingInstall: () => preparingInstall,
    isAllowFinalQuit: () => allowFinalQuit,
    setQuitting: (v) => { quitting = Boolean(v); },
  };
}

module.exports = { createDesktopLifecycle };
