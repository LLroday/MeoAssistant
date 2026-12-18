#!/usr/bin/env node
/**
 * Ensure local ONNX PP-OCRv4 (fast) and PP-OCRv5 (accurate) model weights exist under native/ocr-models/.
 *
 * - Local dev with weights already present: 0ms instant skip.
 * - GitHub Actions CI or fresh developer clone: downloads the pinned meo-ocr-models-v1.zip asset
 *   from the repository's permanent non-app release tag `assets-ocr-models-v1`, verifies SHA-256 strictly,
 *   and extracts cleanly into native/ocr-models/ so every release installer ships 100% full-power out of the box.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_DIR = path.join(ROOT, 'native', 'ocr-models');

const ASSET_TAG = process.env.MEO_OCR_MODELS_TAG || 'assets-ocr-models-v1';
const ASSET_FILE = 'meo-ocr-models-v1.zip';
const ASSET_URL = process.env.MEO_OCR_MODELS_URL
  || `https://github.com/LLroday/MeoAssistant/releases/download/${ASSET_TAG}/${ASSET_FILE}`;
const EXPECTED_SHA256 = (process.env.MEO_OCR_MODELS_SHA256
  || 'a40410d44450d31359e6f36ce65f580914be59080f9cfb15f6fd5b9ad5d74f8a').toLowerCase();

const REQUIRED_FILES = [
  'ch_PP-OCRv4_det_infer.onnx',
  'ch_PP-OCRv4_rec_infer.onnx',
  'ppocr_keys_v1.txt',
  'accurate/det.onnx',
  'accurate/rec.onnx',
  'accurate/dict.txt',
];

function listMissing() {
  return REQUIRED_FILES.filter((rel) => {
    const fp = path.join(TARGET_DIR, rel);
    return !fs.existsSync(fp) || fs.statSync(fp).size <= 0;
  });
}

async function downloadWithSha256(url, destPath) {
  const headers = { 'User-Agent': 'MeoAssistant-OcrFetcher/1.0' };
  const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  if (ghToken && /^https:\/\/(?:github\.com|objects\.githubusercontent\.com|api\.github\.com)\//i.test(url)) {
    headers.Authorization = `Bearer ${ghToken}`;
  }
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }
  const total = Number(res.headers.get('content-length') || 0);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const hash = crypto.createHash('sha256');
  const ws = fs.createWriteStream(destPath);
  let received = 0;
  let lastPct = -1;
  for await (const chunk of res.body) {
    hash.update(chunk);
    ws.write(chunk);
    received += chunk.length;
    if (total > 0) {
      const pct = Math.floor((received * 100) / total);
      if (pct >= lastPct + 10 || pct === 100) {
        lastPct = pct;
        console.log(`  [fetch:ocr-models] ${pct}% (${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB)`);
      }
    }
  }
  await new Promise((resolve, reject) => {
    ws.on('finish', resolve);
    ws.on('error', reject);
    ws.end();
  });
  return hash.digest('hex').toLowerCase();
}

function extractZip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    // Prefer built-in bsdtar (C:\Windows\System32\tar.exe) — avoids PowerShell 5.1/7 PSModulePath
    // conflicts with Expand-Archive on GitHub Actions windows-latest and extracts ~5x faster.
    const tarRes = spawnSync('tar.exe', ['-xf', zipPath, '-C', destDir], { stdio: 'inherit' });
    if (tarRes.status === 0) return;

    // Fallback: PowerShell 7 (pwsh) or .NET ZipFile via Windows PowerShell (no Archive module)
    const psCmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}', $true)`;
    const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', psCmd], { stdio: 'inherit' });
    if (pwsh.status === 0) return;

    const ps5Cmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}'); try { foreach ($e in $z.Entries) { $out = Join-Path '${destDir.replace(/'/g, "''")}' $e.FullName; if (-not $e.Name) { New-Item -ItemType Directory -Force -Path $out | Out-Null } else { New-Item -ItemType Directory -Force -Path (Split-Path $out -Parent) | Out-Null; [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $out, $true) } } } finally { $z.Dispose() }`;
    const ps5 = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps5Cmd], { stdio: 'inherit' });
    if (ps5.status !== 0) {
      throw new Error(`Zip extraction failed (tar=${tarRes.status}, pwsh=${pwsh.status}, ps5=${ps5.status})`);
    }
    return;
  }
  const uz = spawnSync('unzip', ['-o', zipPath, '-d', destDir], { stdio: 'inherit' });
  if (uz.status !== 0) {
    throw new Error(`unzip failed with exit code ${uz.status}`);
  }
}

async function main() {
  const force = process.argv.includes('--force');
  const missingBefore = listMissing();
  if (!force && missingBefore.length === 0) {
    console.log('[fetch:ocr-models] OK — PP-OCRv4 (fast) and PP-OCRv5 (accurate) weights already present in native/ocr-models/.');
    return;
  }

  console.log(`[fetch:ocr-models] Missing weights (${missingBefore.join(', ')}); downloading ${ASSET_URL} ...`);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-ocr-fetch-'));
  const zipPath = path.join(tmpDir, ASSET_FILE);
  try {
    const actualSha = await downloadWithSha256(ASSET_URL, zipPath);
    if (EXPECTED_SHA256 && actualSha !== EXPECTED_SHA256) {
      throw new Error(`SHA-256 mismatch! expected=${EXPECTED_SHA256}, actual=${actualSha}`);
    }
    console.log(`[fetch:ocr-models] SHA-256 verified (${actualSha.slice(0, 12)}...). Extracting to native/ocr-models/ ...`);
    extractZip(zipPath, TARGET_DIR);

    const missingAfter = listMissing();
    if (missingAfter.length > 0) {
      throw new Error(`Extraction completed but required files are still missing: ${missingAfter.join(', ')}`);
    }
    console.log('[fetch:ocr-models] PASSED — all PP-OCRv4 & PP-OCRv5 weights are ready.');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[fetch:ocr-models] FAILED:', err.message || err);
  process.exit(1);
});
