import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Never delete or replace a different build's staging file. The normal path
// atomically renames the compiled file. A locked Windows image can sometimes
// only be renamed, so retain the previous image until publication succeeds.
export function publishNative(staged, target) {
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) throw new Error('Linked output: ' + target);
  try {
    fs.renameSync(staged, target);
    return;
  } catch (e) {
    if (!['EBUSY', 'EPERM', 'EACCES', 'EEXIST'].includes(e.code) || !fs.existsSync(target)) throw e;
  }
  const backup = target.slice(0, -4) + '.old.' + randomUUID() + '.exe';
  fs.renameSync(target, backup);
  try {
    fs.renameSync(staged, target);
  } catch (error) {
    fs.renameSync(backup, target);
    throw error;
  }
  try { fs.unlinkSync(backup); }
  catch (error) { console.warn('Retained previous native binary:', backup, error.code); }
}

export function buildNative(source, name, refs = [], icon = false) {
  if (process.platform !== 'win32') {
    console.log('Skipping ' + name + ' (Windows only).');
    return;
  }
  const csc = path.join(process.env.SystemRoot || 'C:/Windows', 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
  const tools = path.join(root, 'tools', source);
  const sources = fs.readdirSync(tools).filter(f => f.endsWith('.cs')).sort().map(f => path.join(tools, f));
  const output = path.join(root, 'native');
  fs.mkdirSync(output, { recursive: true });
  const stage = fs.mkdtempSync(path.join(output, '.' + source + '-build-'));
  const tmp = path.join(stage, name);
  try {
    const args = ['-nologo', '-target:exe', '-platform:x64', '-optimize+', '-out:' + tmp];
    if (icon) args.push('-win32icon:' + path.join(root, 'assets', 'meo-assistant.ico'));
    const assemblies = ['System.Drawing', 'System.Windows.Forms', 'System.Web.Extensions', 'System.Core', ...refs];
    const result = spawnSync(csc, [...args, ...assemblies.map(r => '-r:' + r + '.dll'), ...sources], {
      cwd: root, stdio: 'inherit', windowsHide: true, timeout: 90000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0 || !fs.statSync(tmp).size) throw new Error('Native build failed: ' + name);
    publishNative(tmp, path.join(output, name));
    console.log('Built native/' + name);
  } finally {
    fs.rmSync(stage, { recursive: true, maxRetries: 3 });
  }
}
