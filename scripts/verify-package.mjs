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

const strictOcr = process.argv.includes('--strict-ocr') || process.env.MEO_STRICT_OCR === '1';
let failed = false;
console.log(`[verify-package] Checking packaged release prerequisites...${strictOcr ? ' (strict-ocr enabled)' : ''}`);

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

// Check bundled ONNX PP-OCR model weights (fast v4 + accurate v5)
const OCR_MODEL_CHECKS = [
  { label: 'PP-OCRv4 (fast)', dir: 'native/ocr-models', files: ['ch_PP-OCRv4_det_infer.onnx', 'ch_PP-OCRv4_rec_infer.onnx', 'ppocr_keys_v1.txt'] },
  { label: 'PP-OCRv5 (accurate)', dir: 'native/ocr-models/accurate', files: ['det.onnx', 'rec.onnx', 'dict.txt'] },
];
for (const chk of OCR_MODEL_CHECKS) {
  const dirFull = path.join(ROOT, chk.dir);
  const present = chk.files.filter((f) => fs.existsSync(path.join(dirFull, f)));
  if (present.length === chk.files.length) {
    const totalMb = present.reduce((sum, f) => sum + fs.statSync(path.join(dirFull, f)).size, 0) / (1024 * 1024);
    console.log(`  [OK]      ${chk.dir} [${chk.label}] (${totalMb.toFixed(1)} MB)`);
  } else {
    const missing = chk.files.filter((f) => !present.includes(f));
    if (strictOcr) {
      console.error(`  [MISSING] ${chk.dir} [${chk.label}] missing: ${missing.join(', ')} (run "npm run fetch:ocr-models" before packaging)`);
      failed = true;
    } else {
      console.warn(`  [WARN]    ${chk.dir} [${chk.label}] missing: ${missing.join(', ')} (installer will fall back to WinRT/v4 unless weights are placed here before packaging)`);
    }
  }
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
