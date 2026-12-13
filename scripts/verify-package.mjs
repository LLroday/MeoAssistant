#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const REQUIRED_FILES = [
  'package.json',
  'LICENSE',
  'electron-builder.json',
  'build/installer.nsh',
  'src/electron/main.js',
  'src/electron/preload.js',
  'src/electron/updater.js',
  'src/backend/server.js',
  'bin/mcp-server.js',
  'dist/mcp/mcp-server.cjs',
  'scripts/child-session-agent.js',
  'dist/ui/index.html',
  'assets/meo-assistant.ico',
  'assets/meo-assistant.png',
  'native/winhelper.exe',
  'native/meo-childsession-host.exe',
  'dist/visionpro/meo-vision-pro.exe',
  'dist/visionpro/coreclr.dll',
  'native/ocr.ps1',
  'native/ocr-server.ps1',
];

let failed = false;
console.log('[verify-package] Checking packaged release prerequisites...');

for (const rel of REQUIRED_FILES) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) {
    console.error(`  [MISSING] ${rel}`);
    failed = true;
    continue;
  }
  const st = fs.statSync(full);
  const kb = (st.size / 1024).toFixed(1);
  console.log(`  [OK]      ${rel} (${kb} KB)`);
}

// Clean any unlocked stale .old.exe / .tmp.exe binaries in native/
const nativeDir = path.join(ROOT, 'native');
if (fs.existsSync(nativeDir)) {
  const junk = fs.readdirSync(nativeDir).filter((f) => /\.(old|tmp)(\.[^.]+)?\.exe$/i.test(f));
  const remaining = [];
  for (const f of junk) {
    try { fs.unlinkSync(path.join(nativeDir, f)); } catch { remaining.push(f); }
  }
  if (remaining.length > 0) {
    console.log(`  [NOTE]    Locked runtime backup in native/: ${remaining.join(', ')} (excluded by electron-builder.json filter)`);
  } else {
    console.log('  [OK]      native/ directory is clean (no stale .old/.tmp binaries)');
  }
}

// Verify electron-builder.json is valid JSON
try {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron-builder.json'), 'utf8'));
  if (!cfg.appId || !cfg.win || !Array.isArray(cfg.extraResources) || !Array.isArray(cfg.publish)) {
    throw new Error('electron-builder.json missing required fields (appId/win/extraResources/publish)');
  }
  console.log(`  [OK]      electron-builder.json valid (appId=${cfg.appId}, productName=${cfg.productName}, publish=${cfg.publish[0]?.provider})`);
} catch (e) {
  console.error(`  [ERROR]   ${e.message}`);
  failed = true;
}

if (failed) {
  console.error('[verify-package] FAILED — please build missing artifacts before packaging.');
  process.exit(1);
}
console.log('[verify-package] PASSED — all release prerequisites are present and verified.');
