#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CSPROJ = path.join(ROOT, 'tools/visionpro/MeoVisionPro.csproj');
const DIST_OUT_DIR = path.join(ROOT, 'dist/visionpro');
const NATIVE_OUT_DIR = path.join(ROOT, 'native/visionpro');

if (!fs.existsSync(CSPROJ)) {
  console.error('Missing project file:', CSPROJ);
  process.exit(1);
}

// Publish to a clean staging directory (dist/visionpro) so builds never fail when a running
// elevated MeoAssistant instance holds a lock on native/visionpro/meo-vision-pro.exe.
fs.rmSync(DIST_OUT_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_OUT_DIR, { recursive: true });

console.log('[build:visionpro] Building MeoVisionPro (self-contained .NET 8 + OpenCV + ONNX Runtime)...');
const res = spawnSync('dotnet', [
  'publish',
  CSPROJ,
  '-c', 'Release',
  '-r', 'win-x64',
  '--self-contained', 'true',
  '-p:DebugType=None',
  '-p:DebugSymbols=false',
  '-o', DIST_OUT_DIR,
], { stdio: 'inherit', cwd: ROOT });

if (res.status !== 0) {
  console.error('[build:visionpro] dotnet publish failed.');
  process.exit(res.status || 1);
}

// Remove dev-only artifacts (.pdb / .lib) that should never ship in releases
for (const name of fs.readdirSync(DIST_OUT_DIR)) {
  if (/\.(pdb|lib)$/i.test(name)) {
    try { fs.unlinkSync(path.join(DIST_OUT_DIR, name)); } catch { /* ignore */ }
  }
}

const distExe = path.join(DIST_OUT_DIR, 'meo-vision-pro.exe');
if (!fs.existsSync(distExe)) {
  console.error('[build:visionpro] Expected executable not found:', distExe);
  process.exit(1);
}
console.log('[build:visionpro] Built self-contained release bundle:', path.relative(ROOT, DIST_OUT_DIR));

// Best-effort sync to native/visionpro for local dev mode
if (process.platform === 'win32') {
  spawnSync('taskkill', ['/IM', 'meo-vision-pro.exe', '/F'], { stdio: 'ignore' });
}
try {
  fs.mkdirSync(NATIVE_OUT_DIR, { recursive: true });
  fs.cpSync(DIST_OUT_DIR, NATIVE_OUT_DIR, { recursive: true, force: true });
  console.log('[build:visionpro] Synced to', path.relative(ROOT, NATIVE_OUT_DIR));
} catch (e) {
  console.log(`[build:visionpro] [NOTE] Skipped syncing native/visionpro (locked by running app: ${e.code || e.message}); dist/visionpro is ready for packaging.`);
}
