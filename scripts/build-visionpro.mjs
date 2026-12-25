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

// Build into a private sibling. An in-use bundle stays valid throughout publication.
const distParent = path.dirname(DIST_OUT_DIR);
fs.mkdirSync(distParent, { recursive: true });
const stage = fs.mkdtempSync(path.join(distParent, '.visionpro-build-'));

function installBundle(staged, target) {
  const old = staged + '-previous';
  if (fs.existsSync(target)) {
    if (fs.lstatSync(target).isSymbolicLink()) throw new Error('Refusing to replace a linked directory: ' + target);
    fs.renameSync(target, old);
  }
  try {
    fs.renameSync(staged, target);
  } catch (e) {
    if (fs.existsSync(old)) fs.renameSync(old, target);
    throw e;
  }
  if (fs.existsSync(old)) {
    try { fs.rmSync(old, { recursive: true }); }
    catch (e) { console.warn('[build:visionpro] Still in use, retained previous build:', old, e.code); }
  }
}

try {
  console.log('[build:visionpro] Building MeoVisionPro (self-contained .NET 8 + OpenCV + ONNX Runtime)...');
  const res = spawnSync('dotnet', [
    'publish',
    CSPROJ,
    '-c', 'Release',
    '-r', 'win-x64',
    '--self-contained', 'true',
    '-p:DebugType=None',
    '-p:DebugSymbols=false',
    '-p:UseSharedCompilation=false',
    '-o', stage,
  ], { stdio: 'inherit', cwd: ROOT, timeout: 600000 });

  if (res.status !== 0) {
    console.error('[build:visionpro] dotnet publish failed.');
    throw new Error(res.error?.message || 'dotnet publish failed');
  }

  // Remove dev-only artifacts (.pdb / .lib) that should never ship in releases
  for (const name of fs.readdirSync(stage)) {
    if (/\.(pdb|lib)$/i.test(name)) {
      try { fs.unlinkSync(path.join(stage, name)); } catch { /* ignore */ }
    }
  }

  const distExe = path.join(stage, 'meo-vision-pro.exe');
  if (!fs.existsSync(distExe)) {
    console.error('[build:visionpro] Expected executable not found:', distExe);
    throw new Error('Expected executable not found');
  }
  installBundle(stage, DIST_OUT_DIR);
} finally {
  if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true });
}
console.log('[build:visionpro] Built self-contained release bundle:', path.relative(ROOT, DIST_OUT_DIR));

// Never terminate other app instances. A locked development copy can stay on its previous version.
let local;
try {
  fs.mkdirSync(path.dirname(NATIVE_OUT_DIR), { recursive: true });
  local = fs.mkdtempSync(path.join(path.dirname(NATIVE_OUT_DIR), '.visionpro-sync-'));
  if (fs.existsSync(NATIVE_OUT_DIR)) {
    fs.cpSync(NATIVE_OUT_DIR, local, { recursive: true, verbatimSymlinks: true });
  }
  fs.cpSync(DIST_OUT_DIR, local, { recursive: true });
  installBundle(local, NATIVE_OUT_DIR);
  console.log('[build:visionpro] Synced to', path.relative(ROOT, NATIVE_OUT_DIR));
} catch (e) {
  console.warn('[build:visionpro] Skipped local sync, dist/visionpro is ready. Close the owning instance and rebuild to sync.', e.message);
} finally {
  if (local && fs.existsSync(local)) fs.rmSync(local, { recursive: true });
}
