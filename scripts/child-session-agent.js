#!/usr/bin/env node
'use strict';

/**
 * Standalone MeoAssistant Child-Session Agent.
 * - Immediately strips our temporary launcher-injected __COMPAT_LAYER=RunAsInvoker so
 *   downstream apps/games launched via runProgram never inherit it.
 * - Queries kernel session identity FIRST (`--session-info`: ProcessIdToSessionId +
 *   WTSGetActiveConsoleSessionId) instead of blindly trusting inherited env SESSIONNAME,
 *   so cross-session launches with stale SESSIONNAME=Console never falsely exit(0).
 * - Writes bounded Fail-Loud diagnostics to `<dataDir>/child-session-agent.log` on every
 *   startup, guard exit, port conflict, and fatal error.
 */

if (process.env.MEO_CLEAR_COMPAT_LAYER === '1') {
  delete process.env.__COMPAT_LAYER;
  delete process.env.MEO_CLEAR_COMPAT_LAYER;
}

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const {
  createChildSessionAgentServer,
  loadValidatedAgentConfig,
  evaluateAgentSessionGuard,
} = require('../src/backend/child-session');

const args = process.argv.slice(2);
const force = args.includes('--force');
const cfgIdx = args.indexOf('--config');
const cfgPath = cfgIdx >= 0 && args[cfgIdx + 1]
  ? path.resolve(args[cfgIdx + 1])
  : path.resolve(__dirname, '../data/child-session.json');
const logPath = path.join(path.dirname(cfgPath), 'child-session-agent.log');

function appendAgentLog(level, message) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    try {
      const st = fs.statSync(logPath);
      if (st.size > 128 * 1024) fs.truncateSync(logPath, 0);
    } catch { /* file does not exist yet */ }
    const line = `[${new Date().toISOString()}] [pid=${process.pid}] [${level}] ${String(message || '').replace(/\r?\n/g, ' | ')}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  } catch { /* never break agent startup if log dir is read-only */ }
}

process.on('uncaughtException', (err) => {
  const msg = err?.stack || err?.message || String(err);
  appendAgentLog('ERROR', `uncaughtException: ${msg}`);
  try { process.stderr.write(`[meo-child-agent] uncaughtException: ${err?.message || err}\n`); } catch { /* ignore */ }
});
process.on('unhandledRejection', (reason) => {
  const msg = reason?.stack || reason?.message || String(reason);
  appendAgentLog('ERROR', `unhandledRejection: ${msg}`);
  try { process.stderr.write(`[meo-child-agent] unhandledRejection: ${reason?.message || reason}\n`); } catch { /* ignore */ }
});

const hostExe = process.env.MEO_NATIVE_DIR
  ? path.join(process.env.MEO_NATIVE_DIR, 'meo-childsession-host.exe')
  : path.resolve(__dirname, '../native/meo-childsession-host.exe');

const envSessionRaw = String(process.env.SESSIONNAME || '').trim();
appendAgentLog(
  'INFO',
  `boot force=${force} cfg=${cfgPath} hostExe=${hostExe} hostExists=${fs.existsSync(hostExe)} envSession=${envSessionRaw || '<empty>'}`,
);

const guard = evaluateAgentSessionGuard({
  force,
  envSession: envSessionRaw,
  requireKernel: process.platform === 'win32',
  probeKernel: (process.platform === 'win32')
    ? () => {
      if (!fs.existsSync(hostExe)) {
        throw new Error(`host_exe_missing:${hostExe}`);
      }
      const raw = execFileSync(hostExe, ['--session-info'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4000,
      });
      return JSON.parse(String(raw || '').trim());
    }
    : null,
});

const currentSessionId = guard.sessionId;
const sessionLabel = guard.sessionLabel;

if (!force) {
  if (guard.kernelProbed && guard.info) {
    appendAgentLog(
      'INFO',
      `session-info sid=${guard.sessionId} activeConsoleSid=${guard.activeConsoleSessionId} station=${guard.info.station || '<empty>'} isConsole=${Boolean(guard.info.isConsole)} envSession=${envSessionRaw || '<empty>'}`,
    );
  }
  if (!guard.allow) {
    appendAgentLog(
      guard.kernelProbed ? 'INFO' : 'WARN',
      `exit(0) reason=${guard.reason} sid=${guard.sessionId} activeConsoleSid=${guard.activeConsoleSessionId} envSession=${envSessionRaw || '<empty>'} probeError=${guard.kernelProbeError || 'none'}`,
    );
    process.exit(0);
  }
  if (guard.shouldOverrideEnvSession) {
    process.env.SESSIONNAME = sessionLabel;
  } else if (!guard.kernelProbed) {
    appendAgentLog('WARN', `kernel probe unavailable (${guard.kernelProbeError || 'non-win32'}), continuing with env SESSIONNAME=${sessionLabel}`);
  }
}

const loaded = loadValidatedAgentConfig(cfgPath);
if (!loaded.ok) {
  appendAgentLog('ERROR', `exit(1) reason=${loaded.reason} cfg=${cfgPath} err=${loaded.error}`);
  try { process.stderr.write(`[meo-child-agent] invalid config (${loaded.reason}): ${loaded.error}\n`); } catch { /* ignore */ }
  process.exit(1);
}
const clean = loaded.config;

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
    onShutdown: () => {
      appendAgentLog('INFO', 'exit(0) reason=shutdown_rpc');
      process.exit(0);
    },
  },
});

agent.start().then((addr) => {
  appendAgentLog('INFO', `listening on ${addr.host}:${addr.port} sid=${currentSessionId} session=${sessionLabel || 'forced'}`);
  process.stdout.write(`[meo-child-agent] listening on ${addr.host}:${addr.port} (session=${sessionLabel || 'forced'})\n`);
  if (!force) {
    // Rapid early sweeps during Explorer logon to catch CrossDeviceResume / CBS error popups immediately
    for (const ms of [100, 600, 1500, 3000, 5500, 8500]) {
      const includeApps = ms <= 3500;
      setTimeout(() => runDesktopSanitizer(includeApps), ms).unref?.();
    }
    // Gentle background dialog sweep every 4s (popups only, never kills user-launched apps later)
    setInterval(() => runDesktopSanitizer(false), 4000).unref?.();
  }
}).catch((err) => {
  if (err && err.code === 'EADDRINUSE') {
    appendAgentLog('INFO', `exit(0) reason=eaddrinuse host=${clean.host} port=${clean.port}`);
    process.exit(0);
  }
  appendAgentLog('ERROR', `exit(1) reason=listen_failed err=${err?.message || err}`);
  process.stderr.write(`[meo-child-agent] failed: ${err.message}\n`);
  process.exit(1);
});
