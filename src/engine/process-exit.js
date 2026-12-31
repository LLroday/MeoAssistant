'use strict';

const path = require('node:path');
const { execFile } = require('node:child_process');
const { isStopError, scheduleDeadline } = require('./primitives');

const TASKKILL_EXE = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  : 'taskkill.exe';

/**
 * Gracefully ask a child daemon to exit, then wait for actual OS process exit
 * with a bounded force-kill fallback (including process tree on Windows) so
 * upgrades and app quit never leave orphaned native helpers holding file locks.
 *
 * On Windows with killTree=true, `taskkill.exe /PID <pid> /F /T` is awaited
 * BEFORE falling back to `proc.kill('SIGKILL')` and BEFORE settling, so the
 * root process does not vanish before `taskkill` enumerates and terminates its
 * descendants.
 */
function terminateChildProcess(proc, {
  sendShutdown = null,
  graceMs = 700,
  forceTimeoutMs = 1500,
  killTree = true,
} = {}) {
  if (!proc) return Promise.resolve({ exited: true, forced: false, treeKilled: false });
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve({ exited: true, forced: false, treeKilled: false });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let forced = false;
    let treeKillPending = false;
    let treeKilled = false;
    let cancelGrace = null;
    let cancelForce = null;
    let tkChild = null;

    const isRootGone = () => proc.exitCode !== null || proc.signalCode !== null;

    const cleanupListeners = () => {
      if (cancelGrace) { cancelGrace(); cancelGrace = null; }
      if (cancelForce) { cancelForce(); cancelForce = null; }
      proc.removeListener('exit', onExit);
      proc.removeListener('close', onExit);
      proc.removeListener('error', onError);
    };

    const finish = (exited) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve({ exited: Boolean(exited), forced, treeKilled });
    };

    const killRootDirect = () => {
      if (isRootGone()) return;
      try {
        proc.kill('SIGKILL');
      } catch {
        try { proc.kill(); } catch { /* process already exited */ }
      }
    };

    const onExit = () => {
      if (treeKillPending) return;
      finish(true);
    };

    const onError = () => {
      if (!treeKillPending && isRootGone()) finish(true);
    };

    proc.once('exit', onExit);
    proc.once('close', onExit);
    proc.once('error', onError);

    const forceKill = () => {
      if (settled) return;
      if (isRootGone()) {
        finish(true);
        return;
      }
      forced = true;
      const boundedForceMs = Math.max(300, Number(forceTimeoutMs) || 1500);
      const pid = Number(proc.pid || 0);

      cancelForce = scheduleDeadline(boundedForceMs, () => {
        if (settled) return;
        treeKillPending = false;
        if (tkChild && tkChild.exitCode === null && tkChild.signalCode === null) {
          try { tkChild.kill('SIGKILL'); } catch { /* ignore */ }
        }
        killRootDirect();
        finish(isRootGone());
      });

      if (process.platform === 'win32' && killTree && pid > 0) {
        treeKillPending = true;
        const tkTimeoutMs = Math.max(150, boundedForceMs - 150);
        try {
          tkChild = execFile(
            TASKKILL_EXE,
            ['/PID', String(pid), '/F', '/T'],
            { windowsHide: true, timeout: tkTimeoutMs },
            (err) => {
              tkChild = null;
              treeKillPending = false;
              if (settled) return;
              if (!err) {
                treeKilled = true;
              }
              if (isRootGone()) {
                finish(true);
                return;
              }
              // Fall back to direct root kill only AFTER taskkill /T has finished.
              killRootDirect();
              if (isRootGone()) finish(true);
            },
          );
          return;
        } catch {
          tkChild = null;
          treeKillPending = false;
        }
      }

      killRootDirect();
      if (isRootGone()) finish(true);
    };

    if (typeof sendShutdown === 'function') {
      try {
        const ret = sendShutdown();
        if (ret && typeof ret.then === 'function') {
          ret.catch((err) => {
            if (isStopError(err)) {
              cleanupListeners();
              if (!settled) { settled = true; reject(err); }
            }
          });
        }
      } catch (err) {
        if (isStopError(err)) {
          cleanupListeners();
          settled = true;
          reject(err);
          return;
        }
      }
    }
    try { proc.stdin?.end?.(); } catch { /* stdin may already be closed */ }

    if (isRootGone()) {
      finish(true);
      return;
    }

    cancelGrace = scheduleDeadline(Math.max(50, Number(graceMs) || 700), forceKill);
  });
}

module.exports = { terminateChildProcess };
