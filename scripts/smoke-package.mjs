#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeOcrFixture } from './lib/ocr-fixture.mjs';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const config = require('../electron-builder.json');
const executable = config.productName + '.exe';

function run(cmd, args, { cwd, env, timeout }) {
  const result = spawnSync(cmd, args, { cwd, env, timeout, windowsHide: true, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(path.basename(cmd) + ' failed with status ' + result.status);
}

// Compare all installed resources, including small metadata files. No cleanup,
// repairs or downloads are performed in the distribution being checked.
function fingerprint(dir) {
  const hash = createHash('sha256');
  function read(folder) {
    for (const item of fs.readdirSync(folder, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
      const name = path.join(folder, item.name);
      hash.update(path.relative(dir, name));
      if (item.isDirectory()) read(name);
      else if (item.isFile()) hash.update(fs.readFileSync(name));
      else throw new Error('Unexpected link or device in installed layout: ' + name);
    }
  }
  read(dir);
  return hash.digest('hex');
}

export function smokePackage(installedDir = '') {
  if (process.platform !== 'win32') throw new Error('Windows is required to verify this Windows release');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-package-'));
  const out = path.join(work, 'distribution');
  const installed = installedDir ? path.resolve(installedDir) : path.join(out, 'win-unpacked');
  try {
    if (!installedDir) {
      console.log('[smoke] Staging isolated Windows layout with local Electron');
      const electronDist = path.dirname(require('electron'));
      run(process.execPath, [
        require.resolve('electron-builder/cli.js'), '--dir', '--win', '--x64', '--publish', 'never',
        '--config.directories.output=' + out, '--config.electronDist=' + electronDist,
        '--config.npmRebuild=false', '--config.win.signAndEditExecutable=false',
      ], { cwd: root, env: { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }, timeout: 180000 });
    }
    const binary = path.join(installed, executable);
    const before = fingerprint(installed);
    const fixture = makeOcrFixture(work);
    const env = {
      ...process.env, ELECTRON_RUN_AS_NODE: '1', MEO_ASSISTANT_API: '', MEO_API_TOKEN: '',
      MEO_ASSISTANT_DATA: path.join(work, 'data'), MEO_NATIVE_DIR: path.join(installed, 'resources/native'),
      MEO_VISIONPRO_DIR: '', MEO_VISIONPRO_IDLE_MS: '180000', NODE_PATH: '',
      TEMP: work, TMP: work, TMPDIR: work,
    };
    run(binary, [path.join(root, 'scripts/lib/installed-probe.cjs'), fixture], { cwd: work, env, timeout: 90000 });
    assert.equal(fingerprint(installed), before, 'Installed files changed during the smoke test');
    console.log('[smoke] Installed file tree unchanged, SHA-256 ' + before);
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) smokePackage(process.argv[2]);
