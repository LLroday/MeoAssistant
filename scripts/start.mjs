import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const electronExe = require('electron');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uiIndex = path.join(ROOT, 'dist/ui/index.html');

if (!fs.existsSync(uiIndex)) {
  console.log('[meo-start] 未检测到构建产物 dist/ui，正在构建前端…');
  const viteBin = path.join(ROOT, 'node_modules/vite/bin/vite.js');
  const res = spawnSync(process.execPath, [viteBin, 'build', '--config', path.join(ROOT, 'vite.config.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

const child = spawn(electronExe, ['.'], {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env },
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
