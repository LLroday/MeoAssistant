#!/usr/bin/env node
'use strict';

/**
 * Standalone MeoAssistant Child-Session Agent.
 * - Exits immediately when launched inside the primary interactive Console session.
 * - Inside a Windows Child Session / RDP session (or when `--force` is passed):
 *     1) Starts the authenticated localhost IPC bridge with held-key safety watchdog.
 *     2) Runs a lightweight Desktop Sanitizer that automatically dismisses Windows multi-session
 *        system startup error popups (e.g., `CrossDeviceResume.exe` / CBS `#32770` error dialogs)
 *        and cleans configured startup nuisance processes strictly within this Child Session.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { createChildSessionAgentServer, sanitizeChildConfig } = require('../src/backend/child-session');

process.on('uncaughtException', (err) => {
  try { process.stderr.write(`[meo-child-agent] uncaughtException: ${err?.message || err}\n`); } catch { /* ignore */ }
});
process.on('unhandledRejection', (reason) => {
  try { process.stderr.write(`[meo-child-agent] unhandledRejection: ${reason?.message || reason}\n`); } catch { /* ignore */ }
});

const args = process.argv.slice(2);
const force = args.includes('--force');
const cfgIdx = args.indexOf('--config');
const cfgPath = cfgIdx >= 0 && args[cfgIdx + 1]
  ? path.resolve(args[cfgIdx + 1])
  : path.resolve(__dirname, '../data/child-session.json');

const hostExe = process.env.MEO_NATIVE_DIR
  ? path.join(process.env.MEO_NATIVE_DIR, 'meo-childsession-host.exe')
  : path.resolve(__dirname, '../native/meo-childsession-host.exe');

let sessionLabel = String(process.env.SESSIONNAME || '').trim();
let currentSessionId = 0;
if (!force) {
  if (sessionLabel.toLowerCase() === 'console') {
    process.exit(0);
  }
  if (process.platform === 'win32' && fs.existsSync(hostExe)) {
    try {
      const raw = execFileSync(hostExe, ['--session-info'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4000,
      });
      const info = JSON.parse(String(raw || '').trim());
      if (info && info.ok && Number(info.sessionId) > 0) {
        currentSessionId = Number(info.sessionId);
        if (!sessionLabel && !info.isConsole) {
          sessionLabel = info.station || `session-${info.sessionId}`;
        }
        if (info.isConsole) {
          process.exit(0);
        }
      }
    } catch {
      // ignore if probe fails when SESSIONNAME was already set
    }
  }
  if (!sessionLabel && currentSessionId <= 1) {
    process.exit(0);
  }
}

let cfg = {};
if (fs.existsSync(cfgPath)) {
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { /* ignore */ }
}
const clean = sanitizeChildConfig(cfg);

function runDesktopSanitizer(includeCloseApps = false) {
  if (force || process.platform !== 'win32' || !fs.existsSync(hostExe)) return;
  if (clean.autoDismissSystemPopups === false) return;
  const cliArgs = ['--clean-session-popups'];
  if (includeCloseApps && Array.isArray(clean.closeApps) && clean.closeApps.length > 0) {
    cliArgs.push(`--close-apps=${clean.closeApps.join(',')}`);
  }
  execFile(hostExe, cliArgs, { windowsHide: true, timeout: 6000 }, () => {});
}

const agent = createChildSessionAgentServer({
  host: clean.host,
  port: clean.port,
  token: clean.token,
  watchdogTimeoutMs: clean.watchdogTimeoutMs,
  sessionName: sessionLabel || (force ? 'forced' : 'child-session'),
  sessionId: currentSessionId,
  profileBaseDir: path.join(path.dirname(cfgPath), 'child-session-profiles'),
  handlers: {
    onShutdown: () => process.exit(0),
  },
});

agent.start().then((addr) => {
  process.stdout.write(`[meo-child-agent] listening on ${addr.host}:${addr.port} (session=${sessionLabel || 'forced'})\n`);
  if (!force) {
    // Rapid early sweeps during Explorer logon to catch CrossDeviceResume / CBS error popups immediately.
    // closeApps keeps sweeping for ~40s: Windows 11 delays Startup-folder / Run items by ~10s+ after logon,
    // so a 3.5s window missed apps started from shell:startup (a second copy then fought the main-session one).
    for (const ms of [100, 600, 1500, 3000, 5500, 8500, 12000, 16000, 22000, 30000, 40000]) {
      setTimeout(() => runDesktopSanitizer(true), ms).unref?.();
    }
    // Gentle background dialog sweep every 4s (popups only, never kills user-launched apps later)
    setInterval(() => runDesktopSanitizer(false), 4000).unref?.();
  }
}).catch((err) => {
  if (err && err.code === 'EADDRINUSE') {
    // Another healthy agent instance is already listening in this session
    process.exit(0);
  }
  process.stderr.write(`[meo-child-agent] failed: ${err.message}\n`);
  process.exit(1);
});
