import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronExe = require('electron');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VITE_PORT = 5173;
const BACKEND_PORT = Number(process.env.MEO_BACKEND_PORT || process.env.MEO_ASSISTANT_PORT || 8737);
const DEV_URL = `http://127.0.0.1:${VITE_PORT}`;
const DEV_API_TOKEN = process.env.MEO_API_TOKEN || crypto.randomBytes(24).toString('hex');

let viteProc = null;
let electronProc = null;
let shuttingDownAll = false;
let restarting = false;
let electronTimer = null;
let helperTimer = null;
const watchers = [];

function log(msg) {
  console.log(`[meo-dev ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`);
}

async function waitForUrl(url, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return true;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`等待 Vite 开发服务器超时: ${url}`);
}

function startVite() {
  const viteBin = path.join(ROOT, 'node_modules/vite/bin/vite.js');
  viteProc = spawn(process.execPath, [viteBin, '--config', path.join(ROOT, 'vite.config.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      MEO_BACKEND_PORT: String(BACKEND_PORT),
    },
  });
  viteProc.on('exit', (code) => {
    if (!shuttingDownAll) {
      log(`Vite 意外退出 (code=${code})，正在关闭开发环境…`);
      void shutdownAll(code || 1);
    }
  });
}

function startElectron() {
  if (shuttingDownAll) return;
  log('正在启动妙妙助手桌面端…');
  const child = spawn(electronExe, ['.'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      MEO_DEV: '1',
      MEO_DEV_URL: DEV_URL,
      MEO_BACKEND_PORT: String(BACKEND_PORT),
      MEO_API_TOKEN: DEV_API_TOKEN,
      MEO_ALLOW_MULTI: '1',
    },
  });
  electronProc = child;
  child.on('exit', (code) => {
    if (electronProc === child) electronProc = null;
    if (!shuttingDownAll && !restarting) {
      log(`桌面窗口已关闭 (code=${code ?? 0})，退出开发模式。`);
      void shutdownAll(0);
    }
  });
}

async function stopElectron() {
  const proc = electronProc;
  if (!proc) return;
  try {
    await fetch(`http://127.0.0.1:${BACKEND_PORT}/api/shutdown`, {
      method: 'POST',
      headers: { 'X-Meo-Token': DEV_API_TOKEN },
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // ignore
  }
  await new Promise((resolve) => {
    if (!electronProc || electronProc !== proc || proc.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          proc.kill('SIGKILL');
        }
      } catch { /* ignore */ }
      resolve();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  electronProc = null;
}

async function restartElectron(reason) {
  if (shuttingDownAll || restarting) return;
  restarting = true;
  try {
    log(`检测到变更 (${reason})，正在热重启桌面端…`);
    await stopElectron();
    await new Promise((r) => setTimeout(r, 150));
    startElectron();
  } finally {
    restarting = false;
  }
}

async function rebuildHelperAndRestart() {
  if (shuttingDownAll || restarting) return;
  restarting = true;
  try {
    log('检测到 Program.cs 变更，先停止桌面端以释放 winhelper.exe…');
    await stopElectron();
    log('正在重新编译 native/winhelper.exe…');
    const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts/build-helper.mjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (res.status === 0) {
      log('winhelper.exe 编译成功，正在重启桌面端…');
    } else {
      log(`winhelper.exe 编译失败 (code=${res.status})，仍尝试重启桌面端…`);
    }
    startElectron();
  } finally {
    restarting = false;
  }
}

function watchDir(relPath, onChange, filter = null) {
  const abs = path.join(ROOT, relPath);
  if (!fs.existsSync(abs)) return;
  try {
    const w = fs.watch(abs, { recursive: true }, (_eventType, filename) => {
      const name = filename ? String(filename).replace(/\\/g, '/') : '';
      if (name.endsWith('.tmp') || name.endsWith('.log')) return;
      if (filter && !filter(name)) return;
      onChange(`${relPath}${name ? `/${name}` : ''}`);
    });
    watchers.push(w);
  } catch (e) {
    log(`监听目录失败 ${relPath}: ${e.message}`);
  }
}

function setupWatchers() {
  const scheduleElectronRestart = (label) => {
    clearTimeout(electronTimer);
    electronTimer = setTimeout(() => {
      void restartElectron(label);
    }, 350);
  };

  for (const dir of ['src/electron', 'src/backend', 'src/shared', 'src/engine']) {
    watchDir(dir, scheduleElectronRestart);
  }
  watchDir('native', scheduleElectronRestart, (name) => name.endsWith('.ps1'));

  watchDir('tools/winhelper', () => {
    clearTimeout(helperTimer);
    helperTimer = setTimeout(() => {
      void rebuildHelperAndRestart();
    }, 500);
  }, (name) => !name || name.endsWith('.cs'));
}

async function shutdownAll(code = 0) {
  if (shuttingDownAll) return;
  shuttingDownAll = true;
  clearTimeout(electronTimer);
  clearTimeout(helperTimer);
  for (const w of watchers) {
    try { w.close(); } catch { /* ignore */ }
  }
  await stopElectron();
  if (viteProc && viteProc.exitCode === null) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(viteProc.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        viteProc.kill('SIGTERM');
      }
    } catch { /* ignore */ }
  }
  process.exit(code);
}

process.on('SIGINT', () => { void shutdownAll(0); });
process.on('SIGTERM', () => { void shutdownAll(0); });

async function main() {
  log('正在启动 Vite 前端开发服务器 (HMR)…');
  startVite();
  await waitForUrl(DEV_URL);
  log(`Vite 已就绪: ${DEV_URL}`);
  setupWatchers();
  startElectron();
  log('热更新监听已开启：修改 src/ui 秒级 HMR；修改后端/引擎/主进程/Program.cs 自动热重启。');
}

main().catch((e) => {
  console.error('[meo-dev] 启动失败:', e);
  void shutdownAll(1);
});
