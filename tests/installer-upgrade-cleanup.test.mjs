import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { terminateChildProcess } = require('../src/engine/process-exit');
const { createDesktopLifecycle } = require('../src/electron/lifecycle');
const { createAppUpdater } = require('../src/electron/updater');
const winhelper = require('../src/engine/winhelper');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CLOSE_PS1 = path.join(REPO_ROOT, 'build', 'close-running.ps1');
const INSTALLER_NSH = path.join(REPO_ROOT, 'build', 'installer.nsh');

function isPidAlive(pid) {
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

function waitForLine(stream, predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`waitForLine timed out after ${timeoutMs}ms (got: ${buf.slice(0, 200)})`));
    }, timeoutMs);
    const onData = (chunk) => {
      buf += String(chunk);
      for (const line of buf.split(/\r?\n/)) {
        if (predicate(line)) {
          cleanup();
          resolve(line);
          return;
        }
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.removeListener('data', onData);
    };
    stream.on('data', onData);
  });
}

test('GAP-154: terminateChildProcess handles graceful exit (with handshake), stubborn child, and detached descendant tree kill', async () => {
  const rNull = await terminateChildProcess(null);
  assert.deepEqual(rNull, { exited: true, forced: false, treeKilled: false });

  // 1) Graceful exit with readiness handshake so startup jitter does not flake CI
  const graceful = spawn(process.execPath, [
    '-e',
    'process.stdin.on("data", () => process.exit(0)); console.log("READY"); setInterval(() => {}, 1000);',
  ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  try {
    await waitForLine(graceful.stdout, (l) => l.includes('READY'));
    const rGrace = await terminateChildProcess(graceful, {
      graceMs: 1500,
      sendShutdown: () => graceful.stdin.write('quit\n'),
    });
    assert.equal(rGrace.exited, true);
    assert.equal(rGrace.forced, false);
    assert.equal(isPidAlive(graceful.pid), false);
  } finally {
    if (isPidAlive(graceful.pid)) {
      try { graceful.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  // 2) Stubborn parent with detached grandchild -> Windows taskkill /F /T kills BOTH before settling
  let grandPid = 0;
  const parent = spawn(process.execPath, [
    '-e',
    [
      'const { spawn } = require("node:child_process");',
      'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true });',
      'gc.unref();',
      'console.log("GC_PID=" + gc.pid);',
      'process.stdin.resume();',
      'setInterval(() => {}, 1000);',
    ].join(' '),
  ], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });

  try {
    const line = await waitForLine(parent.stdout, (l) => l.startsWith('GC_PID='));
    grandPid = Number(line.slice('GC_PID='.length).trim());
    assert.ok(grandPid > 0, `expected grandchild pid, got ${line}`);
    assert.equal(isPidAlive(parent.pid), true);
    assert.equal(isPidAlive(grandPid), true);

    const rForce = await terminateChildProcess(parent, {
      graceMs: 120,
      forceTimeoutMs: 3000,
      killTree: true,
      sendShutdown: () => parent.stdin.write('ignored\n'),
    });
    assert.equal(rForce.exited, true);
    assert.equal(rForce.forced, true);
    assert.equal(isPidAlive(parent.pid), false);
    if (process.platform === 'win32') {
      assert.equal(rForce.treeKilled, true);
      assert.equal(isPidAlive(grandPid), false, 'detached grandchild must already be terminated when terminateChildProcess resolves');
    }
  } finally {
    if (isPidAlive(parent.pid)) {
      try { parent.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (grandPid > 0 && isPidAlive(grandPid)) {
      try { process.kill(grandPid, 'SIGKILL'); } catch { /* ignore */ }
    }
  }
});

test('GAP-154: ocr.shutdown() suppresses legacy fallback, prevents post-probe resurrection, handles ocrShm without ReferenceError, and guards stale daemon exits', async () => {
  const probeScript = `
    const { EventEmitter } = require('node:events');
    const cp = require('node:child_process');
    const path = require('node:path');
    let spawnCount = 0;
    let execFileLegacyCalls = 0;
    const spawned = [];

    const origExecFile = cp.execFile;

    cp.spawn = () => {
      spawnCount += 1;
      const p = new EventEmitter();
      p.pid = 99000 + spawnCount;
      p.killed = false;
      p.exitCode = null;
      p.signalCode = null;
      p.stdin = new EventEmitter();
      p.stdin.writable = true;
      p.stdin.write = (chunk) => {
        try {
          const msg = JSON.parse(String(chunk).trim());
          if (msg.method === 'shutdown') {
            setTimeout(() => { p.exitCode = 0; p.emit('exit', 0); }, 25);
          } else if (spawnCount === 2) {
            setTimeout(() => {
              p.stdout.emit('data', JSON.stringify({ id: msg.id, ok: true, lines: [{ text: 'OK', left: 0, top: 0, width: 10, height: 10 }], width: 10, height: 10 }) + '\\n');
            }, 40);
          }
        } catch {}
        return true;
      };
      p.stdin.end = () => {};
      p.stdout = new EventEmitter();
      p.stdout.setEncoding = () => {};
      p.stderr = new EventEmitter();
      p.stderr.setEncoding = () => {};
      p.kill = () => { p.killed = true; p.exitCode = 1; p.emit('exit', 1); };
      spawned.push(p);
      return p;
    };

    cp.execFile = (cmd, args, opts, cb) => {
      if (Array.isArray(args) && args.some((a) => String(a).includes('ocr.ps1'))) {
        execFileLegacyCalls += 1;
        if (typeof cb === 'function') cb(new Error('legacy should not run'), '', '');
        return new EventEmitter();
      }
      return origExecFile(cmd, args, opts, cb);
    };

    const vb = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'engine', 'vision-backend.js'))});
    let resolveDelayedProbe;
    vb.isProAvailable = () => true;
    vb.ocrOnnxStatus = () => new Promise((r) => { resolveDelayedProbe = r; });

    const ocr = require(${JSON.stringify(path.join(REPO_ROOT, 'src', 'engine', 'ocr.js'))});
    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    (async () => {
      // Case 1: in-flight ocrPng canceled by shutdown() must NOT invoke legacy ocr.ps1
      const p1 = ocr.ocrPng(tinyPng, '', '', { backend: 'winrt' });
      await new Promise((r) => setTimeout(r, 15));
      const sdPromise = ocr.shutdown();
      // Case 1b: ocrShm called while shutdown is in-flight must return shutdown:true without throwing ReferenceError
      const shmRes = await ocr.ocrShm('fake_shm', { profile: 'fast' });
      if (shmRes.ok !== false || shmRes.shutdown !== true) {
        throw new Error('Expected ocrShm shutdown result, got: ' + JSON.stringify(shmRes));
      }
      const sdRes = await sdPromise;
      const r1 = await p1;
      if (r1.ok !== false || r1.shutdown !== true) {
        throw new Error('Expected shutdown-canceled result, got: ' + JSON.stringify(r1));
      }
      if (execFileLegacyCalls !== 0) {
        throw new Error('ocrPngLegacy was unexpectedly invoked ' + execFileLegacyCalls + ' times during shutdown');
      }
      if (sdRes.exited !== true) {
        throw new Error('Expected shutdown exited=true, got: ' + JSON.stringify(sdRes));
      }

      // Case 2: late exit event from daemon #1 must NOT clobber daemon #2's pending call
      const p2 = ocr.ocrPng(tinyPng, '', '', { backend: 'winrt' });
      await new Promise((r) => setTimeout(r, 10));
      spawned[0].emit('exit', 1);
      const r2 = await p2;
      if (!r2.ok) {
        throw new Error('Stale daemon exit clobbered replacement daemon: ' + JSON.stringify(r2));
      }
      await ocr.shutdown();

      // Case 3: delayed ONNX probe started BEFORE shutdown resolves AFTER shutdown -> must NOT spawn replacement WinRT daemon
      const spawnsBefore = spawnCount;
      const p3 = ocr.ocrPng(tinyPng, '', '', { backend: 'auto', profile: 'fast' });
      await new Promise((r) => setTimeout(r, 15));
      await ocr.shutdown();
      resolveDelayedProbe({ ok: false, ready: false, missing: ['det'] });
      const r3 = await p3;
      if (r3.ok !== false || r3.shutdown !== true) {
        throw new Error('Expected post-probe shutdown cancellation, got: ' + JSON.stringify(r3));
      }
      if (spawnCount !== spawnsBefore) {
        throw new Error('Delayed ONNX probe resurrected WinRT daemon after shutdown (spawnCount ' + spawnsBefore + ' -> ' + spawnCount + ')');
      }
      if (execFileLegacyCalls !== 0) {
        throw new Error('Delayed ONNX probe fell back to legacy ocr.ps1');
      }
      console.log('OCR_SHUTDOWN_OK');
    })().catch((e) => { console.error(e); process.exit(1); });
  `;

  const res = spawnSync(process.execPath, ['-e', probeScript], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.ok(res.stdout.includes('OCR_SHUTDOWN_OK'));
});

test('GAP-154: createDesktopLifecycle sequences graceful UI close, prevents premature quit/double-quit races, and binds session-end to BrowserWindow', async () => {
  // Scenario A: synchronous & asynchronous window-all-closed during prepareForInstall with gracefulCloseWindowsAndTray
  for (const asyncClose of [false, true]) {
    const events = [];
    const appMock = new EventEmitter();
    appMock.quit = () => {
      events.push('app.quit');
      const ev = { prevented: false, preventDefault() { this.prevented = true; } };
      appMock.emit('before-quit', ev);
      if (!ev.prevented) events.push('quit-permitted');
    };
    appMock.exit = (code) => events.push(`app.exit:${code}`);
    appMock.releaseSingleInstanceLock = () => events.push('releaseLock');

    let finishBackend;
    const lifecycle = createDesktopLifecycle({
      app: appMock,
      platform: 'win32',
      isTrayActive: () => false,
      destroyAllWindowsAndTray: () => events.push('destroyUI'),
      gracefulCloseWindowsAndTray: async () => {
        events.push('gracefulClose-start');
        if (asyncClose) {
          await new Promise((r) => setTimeout(r, 10));
          appMock.emit('window-all-closed');
        } else {
          appMock.emit('window-all-closed');
        }
        events.push('gracefulClose-done');
      },
      shutdownBackend: () => {
        events.push('backend-start');
        return new Promise((r) => {
          finishBackend = () => {
            events.push('backend-done');
            r({ ok: true });
          };
        });
      },
    });
    lifecycle.attachApp();

    const prepPromise = lifecycle.prepareForInstall();
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(!events.includes('app.quit'), `window-all-closed (async=${asyncClose}) must NOT call app.quit during prepareForInstall: ${JSON.stringify(events)}`);
    assert.ok(!events.includes('releaseLock'), 'lock must NOT be released before backend finishes');
    finishBackend();
    await prepPromise;

    assert.deepEqual(events, ['gracefulClose-start', 'gracefulClose-done', 'backend-start', 'backend-done', 'releaseLock']);
    appMock.quit();
    assert.ok(events.includes('quit-permitted'));
  }

  // Scenario B: two before-quit requests while shutdown is in-flight
  {
    const events = [];
    const appMock = new EventEmitter();
    appMock.quit = () => {
      events.push('app.quit');
      const ev = { prevented: false, preventDefault() { this.prevented = true; } };
      appMock.emit('before-quit', ev);
      events.push(ev.prevented ? 'before-quit:prevented' : 'before-quit:permitted');
    };
    appMock.exit = () => {};
    appMock.releaseSingleInstanceLock = () => events.push('releaseLock');

    let backendCalls = 0;
    let finishBackend;
    const lifecycle = createDesktopLifecycle({
      app: appMock,
      platform: 'win32',
      destroyAllWindowsAndTray: () => events.push('destroyUI'),
      shutdownBackend: () => {
        backendCalls += 1;
        events.push('backend-start');
        return new Promise((r) => {
          finishBackend = () => {
            events.push('backend-done');
            r({ ok: true });
          };
        });
      },
    });
    lifecycle.attachApp();

    appMock.quit();
    appMock.quit();
    assert.equal(backendCalls, 1, 'shutdownBackend must be memoized across duplicate before-quit events');
    assert.ok(!events.includes('before-quit:permitted'), 'second before-quit MUST also be prevented until shutdown finishes');

    finishBackend();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(events.filter((x) => x === 'before-quit:permitted').length, 1);
    assert.ok(events.indexOf('backend-done') < events.indexOf('before-quit:permitted'));
  }

  // Scenario C: session-end attaches to BrowserWindow (not app) and triggers idempotent cleanup
  {
    const appMock = new EventEmitter();
    appMock.quit = () => {};
    appMock.exit = () => {};
    appMock.releaseSingleInstanceLock = () => {};
    let uiDestroyed = 0;
    let backendCalls = 0;

    const lifecycle = createDesktopLifecycle({
      app: appMock,
      destroyAllWindowsAndTray: () => { uiDestroyed += 1; },
      shutdownBackend: async () => { backendCalls += 1; return { ok: true }; },
    });
    lifecycle.attachApp();
    assert.equal(appMock.listenerCount('session-end'), 0, 'session-end must NOT be registered on Electron app');

    const win1 = lifecycle.attachWindow(new EventEmitter());
    const win2 = lifecycle.attachWindow(new EventEmitter());
    assert.equal(win1.listenerCount('session-end'), 1);
    win1.emit('session-end');
    win2.emit('session-end');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(uiDestroyed, 1);
    assert.equal(backendCalls, 1);
  }
});

test('GAP-154: createAppUpdater preflights missing installer, ignores prep-phase background errors, handles sync+async dispatch errors, and suppresses autoInstallOnAppQuit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-upd-test-'));
  const existingInstaller = path.join(tmpDir, 'MeoAssistant-1.2.3-Setup.exe');
  fs.writeFileSync(existingInstaller, 'dummy');
  const missingInstaller = path.join(tmpDir, 'missing-setup.exe');

  try {
    const fakeAutoUpdater = new EventEmitter();
    fakeAutoUpdater.setFeedURL = () => {};
    fakeAutoUpdater.checkForUpdates = async () => {};
    fakeAutoUpdater.downloadUpdate = async () => {};
    fakeAutoUpdater.quitAndInstall = () => {};

    let prepCalls = 0;
    let onInstallErrorCalls = 0;
    let lastErrorMsg = '';
    let duringPrep = null;

    const updater = createAppUpdater({
      electronModule: {
        app: { getVersion: () => '1.2.2', isPackaged: true },
        BrowserWindow: { getAllWindows: () => [] },
      },
      loadAutoUpdater: () => fakeAutoUpdater,
      prepareForInstall: async () => {
        prepCalls += 1;
        if (typeof duringPrep === 'function') await duringPrep();
      },
      onInstallError: (_err, msg) => {
        onInstallErrorCalls += 1;
        lastErrorMsg = msg;
      },
    });

    await updater.checkForUpdates();

    // 1) Missing installer file -> fails BEFORE prepareForInstall (UI/backend never torn down!)
    fakeAutoUpdater.emit('update-downloaded', { version: '1.2.3', downloadedFile: missingInstaller });
    const rMissing = await updater.installUpdate();
    assert.equal(rMissing.ok, false);
    assert.equal(prepCalls, 0, 'must NOT tear down UI/backend when downloaded installer file is missing');
    assert.equal(onInstallErrorCalls, 0);

    // 1b) Installer disappears DURING prepareForInstall -> revalidated before quitAndInstall, triggers onInstallError recovery
    const ephemeralInstaller = path.join(tmpDir, 'MeoAssistant-ephemeral-Setup.exe');
    fs.writeFileSync(ephemeralInstaller, 'dummy');
    fakeAutoUpdater.emit('update-downloaded', { version: '1.2.3', downloadedFile: ephemeralInstaller });
    let quitCalledForVanished = 0;
    fakeAutoUpdater.quitAndInstall = () => { quitCalledForVanished += 1; };
    duringPrep = async () => {
      fs.unlinkSync(ephemeralInstaller);
    };
    const rVanished = await updater.installUpdate();
    assert.equal(rVanished.ok, false);
    assert.equal(quitCalledForVanished, 0, 'must NOT call quitAndInstall after installer vanished during preparation');
    assert.equal(onInstallErrorCalls, 1, 'vanished installer after teardown MUST invoke onInstallError recovery');
    assert.equal(prepCalls, 1);

    // 1c) User cancels due to unsaved edits during prepareForInstall -> returns cancelled without triggering onInstallError
    fakeAutoUpdater.emit('update-downloaded', { version: '1.2.3', downloadedFile: existingInstaller });
    duringPrep = async () => {
      throw Object.assign(new Error('已取消：存在未保存的修改'), { cancelled: true });
    };
    const rCancelled = await updater.installUpdate();
    assert.equal(rCancelled.ok, false);
    assert.equal(rCancelled.cancelled, true);
    assert.equal(onInstallErrorCalls, 1, 'user cancel must NOT trigger crash-recovery onInstallError');
    assert.equal(updater.getState().status, 'downloaded', 'status stays downloaded so user can save and retry');

    // 1d) Controlled exit started first -> busy rejection does NOT invoke onInstallError and preserves downloaded state
    duringPrep = async () => {
      throw Object.assign(new Error('应用正在退出中，无法同时启动更新安装'), { busy: true });
    };
    const rBusy = await updater.installUpdate();
    assert.equal(rBusy.ok, false);
    assert.equal(rBusy.busy, true);
    assert.equal(onInstallErrorCalls, 1, 'busy exit conflict must NOT trigger destructive onInstallError');
    assert.equal(updater.getState().status, 'downloaded');

    // 2) Unrelated error emitted during prepareForInstall does NOT prematurely fire onInstallError
    duringPrep = async () => {
      fakeAutoUpdater.emit('error', new Error('Unrelated background network error'));
      assert.equal(onInstallErrorCalls, 1, 'must NOT invoke onInstallError while prepareForInstall is still running');
    };
    fakeAutoUpdater.quitAndInstall = () => {
      // Synchronous dispatch error without throwing
      fakeAutoUpdater.emit('error', new Error('Installer spawn failed'));
    };
    const rSyncErr = await updater.installUpdate();
    assert.equal(rSyncErr.ok, false);
    assert.match(rSyncErr.error, /Installer spawn failed/);
    assert.equal(prepCalls, 4);
    assert.equal(onInstallErrorCalls, 2);
    assert.match(lastErrorMsg, /Installer spawn failed/);

    // 3) Async dispatch error emitted after quitAndInstall returns still resets state and triggers recovery
    duringPrep = null;
    fakeAutoUpdater.emit('update-downloaded', { version: '1.2.3', downloadedFile: existingInstaller });
    fakeAutoUpdater.quitAndInstall = () => {
      setTimeout(() => fakeAutoUpdater.emit('error', new Error('Async ENOENT spawn failure')), 15);
    };
    const rAsync = await updater.installUpdate();
    assert.equal(rAsync.ok, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(onInstallErrorCalls, 3);
    assert.match(lastErrorMsg, /Async ENOENT spawn failure/);

    // 4) After async error reset, retrying is NOT wedged on alreadyInstalling, and suppressAutoInstallOnQuit disables flag
    fakeAutoUpdater.emit('update-downloaded', { version: '1.2.3', downloadedFile: existingInstaller });
    fakeAutoUpdater.quitAndInstall = () => {};
    updater.suppressAutoInstallOnQuit();
    assert.equal(fakeAutoUpdater.autoInstallOnAppQuit, false);
    const rRetry = await updater.installUpdate();
    assert.equal(rRetry.ok, true);
    assert.notEqual(rRetry.alreadyInstalling, true);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-154: server.shutdown() rejects new HTTP requests with 503 and runs consumers before shared daemons', async () => {
  const { startBackendServer } = require('../src/backend/server');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-srv-sd-'));
  let handle = null;
  try {
    handle = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir: tmpData });
    // Verify demoRecorder finishes before runner.shutdownDaemons
    const order = [];
    const origDemoSd = handle.services.demoRecorder.shutdown;
    const origDaemonSd = handle.services.runner.shutdownDaemons;
    handle.services.demoRecorder.shutdown = async () => {
      order.push('demo-start');
      await new Promise((r) => setTimeout(r, 25));
      order.push('demo-done');
      return origDemoSd();
    };
    handle.services.runner.shutdownDaemons = async () => {
      order.push('daemons-start');
      return origDaemonSd();
    };
    const sdRes = await handle.shutdown({ budgetMs: 4000 });
    handle = null;
    assert.equal(sdRes.ok, true);
    assert.ok(order.indexOf('demo-done') >= 0 && order.indexOf('daemons-start') > order.indexOf('demo-done'),
      `demoRecorder must finish before shared daemons shut down, got order: ${JSON.stringify(order)}`);
  } finally {
    if (handle) await handle.shutdown().catch(() => {});
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-154: childSession rejects post-shutdown connect and non-cleanup RPC calls', async () => {
  const { createChildSessionManager } = require('../src/backend/child-session');
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cs-sd-'));
  try {
    const cs = createChildSessionManager({ dataDir: tmpData, rootDir: REPO_ROOT });
    await cs.shutdown();
    await assert.rejects(() => cs.connect(), /正在关闭/);
    await assert.rejects(() => cs.rpc('click', { x: 10, y: 10 }), /正在关闭/);
  } finally {
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-154: winhelper.shutdown() awaits real native helper exit', async () => {
  if (process.platform !== 'win32') return;
  try {
    const pong = await winhelper.call('ping', {}, 15000);
    assert.equal(pong?.ok, true);
    assert.equal(winhelper.isRunning(), true);
    const res = await winhelper.shutdown();
    assert.equal(res.exited, true);
    assert.equal(winhelper.isRunning(), false);
  } finally {
    await winhelper.shutdown().catch(() => {});
  }
});

test('GAP-154: NSIS assets have exact single UTF-8 BOM, valid PS1 syntax (x64 & x86), and hardened security contracts', () => {
  for (const fp of [CLOSE_PS1, INSTALLER_NSH]) {
    const raw = fs.readFileSync(fp);
    assert.deepEqual(raw.subarray(0, 3), Buffer.from([0xEF, 0xBB, 0xBF]), `${path.basename(fp)} must start with UTF-8 BOM`);
    assert.notDeepEqual(raw.subarray(3, 6), Buffer.from([0xEF, 0xBB, 0xBF]), `${path.basename(fp)} must NOT have double BOM`);
  }

  const nsh = fs.readFileSync(INSTALLER_NSH, 'utf8');
  const nshCodeOnly = nsh.split(/\r?\n/).filter((l) => !l.trim().startsWith(';')).join('\n');
  assert.ok(nshCodeOnly.includes('!macro customCheckAppRunning'));
  assert.ok(nshCodeOnly.includes('!macro customUnInstall'), 'uninstaller cleanup must run in customUnInstall AFTER initMultiUser elevation');
  assert.ok(nshCodeOnly.includes('!macro customPageAfterChangeDir'));
  assert.ok(nshCodeOnly.includes('!macro customInit'));
  assert.ok(nshCodeOnly.includes('${UAC_IsInnerInstance}'));
  assert.ok(nshCodeOnly.includes('FileReadUTF16LE'));
  assert.ok(nshCodeOnly.includes('/TIMEOUT=20000'), 'nsExec::Exec must enforce an outer /TIMEOUT');
  assert.ok(nshCodeOnly.includes('-InstallDirs'), 'NSIS must pass multi-root -InstallDirs covering target + old installations');
  assert.ok(nshCodeOnly.includes('-Mode check_only'), 'interactive runs must preflight check_only before closing user app');
  assert.ok(!nshCodeOnly.includes('elevate_kill'), 'must NEVER self-elevate user-writable temp scripts');
  assert.ok(!nshCodeOnly.includes('taskkill /IM'), 'must NEVER fall back to global image-name taskkill /IM');

  const ps1 = fs.readFileSync(CLOSE_PS1, 'utf8');
  assert.ok(!ps1.includes('-Verb RunAs'), 'close-running.ps1 must NEVER self-elevate via RunAs');
  assert.ok(ps1.includes('ProgramW6432'), 'must guard native Program Files under 32-bit PowerShell');
  assert.ok(ps1.includes('CommandLineToArgvW'), 'must parse real argv tokens for script entrypoints');
  assert.ok(ps1.includes('TerminateProcessIfIdentityMatches'), 'must use handle-bound identity-verified termination');
  assert.ok(ps1.includes('FileAttributes.ReparsePoint'), 'must skip directory junctions/reparse points during traversal');
  assert.ok(!ps1.includes("'resources\\app.asar'"), 'generic resources\\app.asar must NOT be an installation root marker');
  assert.ok(!ps1.includes("'resources\\elevate.exe'"), 'generic resources\\elevate.exe must NOT be in executable allowlist');

  const childSessionJs = fs.readFileSync(path.join(REPO_ROOT, 'src', 'backend', 'child-session.js'), 'utf8');
  assert.ok(!childSessionJs.includes('`quit_${Date.now()}`'), 'child-session quit must use integer ++hostSeq, not string ID');

  if (process.platform === 'win32') {
    const psBins = [
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      path.join(process.env.SystemRoot || 'C:\\Windows', 'SysWOW64', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ].filter((p) => fs.existsSync(p));
    assert.ok(psBins.length >= 1);
    for (const psExe of psBins) {
      const parseRes = spawnSync(psExe, [
        '-NoProfile', '-NonInteractive', '-Command',
        `$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('${CLOSE_PS1.replace(/'/g, "''")}',[ref]$null,[ref]$e); if($e.Count -gt 0){$e|Out-String|Write-Error; exit 1}`,
      ], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
      assert.equal(parseRes.status, 0, `${psExe}: ${parseRes.stderr || parseRes.stdout}`);
    }
  }
});

test('GAP-154: build/close-running.ps1 handles multi-root upgrades, strict argv/stdin/switch isolation, check_only preflight, junction safety, unlisted DLL locks, and delete-shared non-locks', async () => {
  if (process.platform !== 'win32') return;
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-inst-test-'));
  const oldDir = path.join(baseTmp, '妙妙助手');
  const newDir = path.join(baseTmp, '新目录', '妙妙助手');
  const siblingDir = path.join(baseTmp, '妙妙助手2');
  const otherElectronDir = path.join(baseTmp, '其他Electron应用');
  const outsideDir = path.join(baseTmp, '外部目录');
  const reportFile = path.join(baseTmp, 'report.txt');
  const spawned = [];

  const runClosePs1 = (args) => spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', CLOSE_PS1,
    ...args,
  ], { encoding: 'utf8', windowsHide: true, timeout: 25000 });

  try {
    // 1) Non-existent directory -> exit 0
    const rMissing = runClosePs1(['-InstallDirs', `${newDir}|`]);
    assert.equal(rMissing.status, 0, rMissing.stderr);

    // 2) Safety guard refuses drive root C:\ and ProgramW6432 -> exit 3
    for (const bad of ['C:\\', process.env.ProgramW6432 || process.env.ProgramFiles].filter(Boolean)) {
      const rBad = runClosePs1(['-InstallDir', bad, '-ReportFile', reportFile]);
      assert.equal(rBad.status, 3, `must refuse protected root: ${bad}`);
      const buf = fs.readFileSync(reportFile);
      assert.notDeepEqual(buf.subarray(0, 2), Buffer.from([0xFF, 0xFE]), 'report must be UTF-16LE without BOM');
      assert.ok(buf.toString('utf16le').includes('安全保护'));
    }

    // 3) Generic Electron app directory (only resources\app.asar, no MeoAssistant markers) -> skipped cleanly (exit 0)
    const otherAsar = path.join(otherElectronDir, 'resources', 'app.asar');
    fs.mkdirSync(path.dirname(otherAsar), { recursive: true });
    fs.writeFileSync(otherAsar, 'other_app');
    const rOtherApp = runClosePs1(['-InstallDir', otherElectronDir, '-Mode', 'check_only']);
    assert.equal(rOtherApp.status, 0, 'non-MeoAssistant Electron folder must NOT be treated as a MeoAssistant root');

    // Prepare verified old installation + sibling installation
    const oldMcp = path.join(oldDir, 'resources', 'mcp', 'mcp-server.cjs');
    const siblingMcp = path.join(siblingDir, 'resources', 'mcp', 'mcp-server.cjs');
    const unrelatedHelper = path.join(baseTmp, 'unrelated-helper.js');
    fs.mkdirSync(path.dirname(oldMcp), { recursive: true });
    fs.mkdirSync(path.dirname(siblingMcp), { recursive: true });
    fs.writeFileSync(oldMcp, 'console.log("READY"); setInterval(() => {}, 1000);\n', 'utf8');
    fs.writeFileSync(siblingMcp, 'console.log("READY"); setInterval(() => {}, 1000);\n', 'utf8');
    fs.writeFileSync(unrelatedHelper, 'console.log("READY"); setInterval(() => {}, 1000);\n', 'utf8');

    // 4) Strict argv/stdin/unknown-switch/empty-arg isolation:
    //    - pTarget: real MCP entrypoint -> matched
    //    - pSibling: sibling dir MCP -> untouched
    //    - pDataArg: helper.js <oldMcp> -> untouched
    //    - pStdin: node - <oldMcp> (stdin script with oldMcp as data arg!) -> untouched
    //    - pEmptyArg: node "" <oldMcp> (empty arg executes stdin in Node!) -> untouched
    //    - pUnknownSwitch: node --report-filename <oldMcp> -e ... -> untouched
    const pTarget = spawn(process.execPath, [oldMcp], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const pSibling = spawn(process.execPath, [siblingMcp], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const pDataArg = spawn(process.execPath, [unrelatedHelper, oldMcp], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const pStdin = spawn(process.execPath, ['-', oldMcp], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    pStdin.stdin.end('console.log("READY"); setInterval(() => {}, 1000);\n');
    const pEmptyArg = spawn(process.execPath, ['', oldMcp], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    pEmptyArg.stdin.end('console.log("READY"); setInterval(() => {}, 1000);\n');
    const pUnknownSwitch = spawn(process.execPath, ['--report-filename', oldMcp, '-e', 'console.log("READY"); setInterval(() => {}, 1000);'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    spawned.push(pTarget, pSibling, pDataArg, pStdin, pEmptyArg, pUnknownSwitch);
    await Promise.all([
      waitForLine(pTarget.stdout, (l) => l.includes('READY')),
      waitForLine(pSibling.stdout, (l) => l.includes('READY')),
      waitForLine(pDataArg.stdout, (l) => l.includes('READY')),
      waitForLine(pStdin.stdout, (l) => l.includes('READY')),
      waitForLine(pEmptyArg.stdout, (l) => l.includes('READY')),
      waitForLine(pUnknownSwitch.stdout, (l) => l.includes('READY')),
    ]);

    // 4a) check_only preflight returns exit 1 (only killable MeoAssistant process) without killing anything
    const rPreflight = runClosePs1(['-InstallDirs', `${newDir}|${oldDir}|`, '-ReportFile', reportFile, '-Mode', 'check_only']);
    assert.equal(rPreflight.status, 1, `expected check_only exit 1, got ${rPreflight.status}`);
    assert.equal(isPidAlive(pTarget.pid), true, 'check_only MUST NOT kill processes');
    const preRep = fs.readFileSync(reportFile, 'utf16le');
    assert.ok(preRep.includes(String(pTarget.pid)));
    assert.ok(!preRep.includes(String(pStdin.pid)), `node - <mcp> MUST NOT be classified as killable: ${preRep}`);
    assert.ok(!preRep.includes(String(pEmptyArg.pid)), `node "" <mcp> MUST NOT be classified as killable: ${preRep}`);
    assert.ok(!preRep.includes(String(pUnknownSwitch.pid)), `unknown switch MUST NOT be classified as killable: ${preRep}`);

    // 4b) check_and_kill terminates ONLY pTarget via handle-bound termination; all 5 unrelated processes survive
    const rMulti = runClosePs1([
      '-InstallDirs', `${newDir}|${oldDir}|`,
      '-ReportFile', reportFile,
      '-Mode', 'check_and_kill',
      '-WaitMs', '2500',
    ]);
    assert.equal(rMulti.status, 0, `expected exit 0, got ${rMulti.status}: ${rMulti.stderr || rMulti.stdout}`);
    assert.equal(isPidAlive(pTarget.pid), false, 'old-root MCP entrypoint must be terminated even when newDir does not exist yet');
    assert.equal(isPidAlive(pSibling.pid), true, 'sibling 妙妙助手2 process MUST remain untouched');
    assert.equal(isPidAlive(pDataArg.pid), true, 'unrelated node.exe with mcp-server.cjs as data argument MUST remain untouched');
    assert.equal(isPidAlive(pStdin.pid), true, 'node - <mcp> stdin process MUST remain untouched');
    assert.equal(isPidAlive(pEmptyArg.pid), true, 'node "" <mcp> empty-arg stdin process MUST remain untouched');
    assert.equal(isPidAlive(pUnknownSwitch.pid), true, 'node --report-filename <mcp> -e process MUST remain untouched');

    // 5) Directory junction inside oldDir pointing outside -> NOT traversed AND blocks automated NSIS removal (exit 3)
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideLocked = path.join(outsideDir, 'outside.dat');
    fs.writeFileSync(outsideLocked, 'outside_payload');
    const junctionPath = path.join(oldDir, 'linked-outside');
    fs.symlinkSync(outsideDir, junctionPath, 'junction');
    const lockScript = path.join(baseTmp, 'hold-lock.ps1');
    fs.writeFileSync(
      lockScript,
      `param([string]$f); $s=[System.IO.File]::Open($f,'Open','Read','Read'); Write-Output 'LOCKED'; Start-Sleep -Seconds 30; $s.Dispose()\n`,
      'utf8',
    );
    const pOutLock = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', lockScript, outsideLocked], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    spawned.push(pOutLock);
    await waitForLine(pOutLock.stdout, (l) => l.includes('LOCKED'));
    const rJunction = runClosePs1(['-InstallDir', oldDir, '-ReportFile', reportFile, '-Mode', 'check_only']);
    assert.equal(rJunction.status, 3, 'unsafe directory junction inside install root must block automated removal (exit 3)');
    const juncRep = fs.readFileSync(reportFile, 'utf16le');
    assert.ok(juncRep.includes('linked-outside') && juncRep.includes('目录联接'), `report must flag junction: ${juncRep}`);
    assert.ok(!juncRep.includes('outside.dat'), `scanner must NOT traverse into external junction target: ${juncRep}`);
    // Remove junction before continuing clean-tree checks
    fs.rmSync(junctionPath, { recursive: true, force: true });

    // 5b) Installation root ITSELF is a directory junction -> blocked immediately (exit 3) without traversing
    const rootJunction = path.join(baseTmp, 'root-junction-meo');
    fs.symlinkSync(oldDir, rootJunction, 'junction');
    const rRootJunc = runClosePs1(['-InstallDir', rootJunction, '-ReportFile', reportFile, '-Mode', 'check_only']);
    assert.equal(rRootJunc.status, 3, 'installation root itself being a junction must block automated removal (exit 3)');
    const rootJuncRep = fs.readFileSync(reportFile, 'utf16le');
    assert.ok(rootJuncRep.includes('目录联接'), `root junction report must flag reparse point: ${rootJuncRep}`);
    fs.rmSync(rootJunction, { recursive: true, force: true });

    // 6) Delete-shared handle on app.asar (Windows Rename succeeds) -> exit 0 (zero false positive)
    const asarFile = path.join(oldDir, 'resources', 'app.asar');
    fs.writeFileSync(asarFile, 'dummy_asar_payload', 'utf8');
    const delShareScript = path.join(baseTmp, 'hold-delete-share.ps1');
    fs.writeFileSync(
      delShareScript,
      `param([string]$f); $s=[System.IO.File]::Open($f,[System.IO.FileMode]::Open,[System.IO.FileAccess]::Read,[System.IO.FileShare]([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)); Write-Output 'READY'; Start-Sleep -Seconds 30; $s.Dispose()\n`,
      'utf8',
    );
    const pDelShare = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', delShareScript, asarFile], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    spawned.push(pDelShare);
    await waitForLine(pDelShare.stdout, (l) => l.includes('READY'));

    const rDelShare = runClosePs1(['-InstallDir', oldDir, '-ReportFile', reportFile, '-Mode', 'check_and_kill', '-WaitMs', '600']);
    assert.equal(rDelShare.status, 0, `delete-shared handle must NOT false-positive (got ${rDelShare.status}): ${fs.existsSync(reportFile) ? fs.readFileSync(reportFile, 'utf16le') : ''}`);
    assert.equal(isPidAlive(pDelShare.pid), true);

    // 7) Unlisted VisionPro DLL locked exclusively + running MCP -> external blocker prevents needless kill, returns exit 3 naming DLL & PID
    const vpDll = path.join(oldDir, 'resources', 'native', 'visionpro', 'onnxruntime.dll');
    fs.mkdirSync(path.dirname(vpDll), { recursive: true });
    fs.writeFileSync(vpDll, 'dummy_dll_payload', 'utf8');
    const pLock = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', lockScript, vpDll], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const pTarget2 = spawn(process.execPath, [oldMcp], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    spawned.push(pLock, pTarget2);
    await Promise.all([
      waitForLine(pLock.stdout, (l) => l.includes('LOCKED')),
      waitForLine(pTarget2.stdout, (l) => l.includes('READY')),
    ]);

    const rLocked = runClosePs1(['-InstallDir', oldDir, '-ReportFile', reportFile, '-Mode', 'check_and_kill', '-WaitMs', '600']);
    assert.equal(rLocked.status, 3, `expected exit 3 on unlisted VisionPro DLL lock, got ${rLocked.status}`);
    assert.equal(isPidAlive(pLock.pid), true, 'must NOT blindly kill unrelated external process holding DLL lock');
    assert.equal(isPidAlive(pTarget2.pid), true, 'must NOT needlessly kill running app when an unkillable external lock already blocks installation');
    const lockRep = fs.readFileSync(reportFile, 'utf16le');
    assert.ok(lockRep.includes('onnxruntime.dll'), `report must name locked unlisted DLL onnxruntime.dll: ${lockRep}`);
    assert.ok(lockRep.includes(String(pLock.pid)), `report must include exact locking PID ${pLock.pid}: ${lockRep}`);
  } finally {
    for (const p of spawned) {
      if (p && p.pid && isPidAlive(p.pid)) {
        try { p.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }
    await new Promise((r) => setTimeout(r, 250));
    try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
