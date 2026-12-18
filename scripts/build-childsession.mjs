import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (process.platform !== 'win32') {
  console.log('Skipping childsession host build (Windows only).');
  process.exit(0);
}

const csc = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
if (!fs.existsSync(csc)) {
  console.error(`csc.exe not found at ${csc}`);
  process.exit(1);
}

fs.mkdirSync(path.join(root, 'native'), { recursive: true });

const outExe = path.join(root, 'native', 'meo-childsession-host.exe');
const tmpExe = path.join(root, 'native', 'meo-childsession-host.tmp.exe');
const oldExe = path.join(root, 'native', 'meo-childsession-host.old.exe');

try { if (fs.existsSync(oldExe)) fs.unlinkSync(oldExe); } catch { /* ignore */ }
try { if (fs.existsSync(tmpExe)) fs.unlinkSync(tmpExe); } catch { /* ignore */ }

const csDir = path.join(root, 'tools', 'childsession');
const csFiles = fs.readdirSync(csDir)
  .filter((f) => f.endsWith('.cs'))
  .sort()
  .map((f) => path.join('tools', 'childsession', f));

const iconPath = path.join(root, 'assets', 'meo-assistant.ico');
const iconArgs = fs.existsSync(iconPath) ? [`-win32icon:${iconPath}`] : [];

const res = spawnSync(
  csc,
  [
    '-nologo',
    '-target:exe',
    '-platform:x64',
    '-optimize+',
    ...iconArgs,
    `-out:${tmpExe}`,
    '-r:System.Drawing.dll',
    '-r:System.Windows.Forms.dll',
    '-r:System.Web.Extensions.dll',
    '-r:System.ServiceProcess.dll',
    '-r:System.Management.dll',
    '-r:System.Core.dll',
    ...csFiles,
  ],
  { cwd: root, stdio: 'inherit' },
);

if (res.status !== 0) {
  try { if (fs.existsSync(tmpExe)) fs.unlinkSync(tmpExe); } catch { /* ignore */ }
  process.exit(res.status ?? 1);
}

try {
  if (fs.existsSync(outExe)) {
    try {
      fs.unlinkSync(outExe);
    } catch {
      const backup = fs.existsSync(oldExe)
        ? path.join(root, 'native', `meo-childsession-host.old.${Date.now()}.exe`)
        : oldExe;
      fs.renameSync(outExe, backup);
    }
  }
  fs.renameSync(tmpExe, outExe);
} catch (e) {
  console.error(`Failed to replace meo-childsession-host.exe: ${e.message}`);
  process.exit(1);
}

console.log('Built native/meo-childsession-host.exe');
