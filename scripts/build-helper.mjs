import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (process.platform !== 'win32') {
  console.log('Skipping winhelper build (Windows only).');
  process.exit(0);
}

const csc = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe';
if (!fs.existsSync(csc)) {
  console.error(`csc.exe not found at ${csc}`);
  process.exit(1);
}

fs.mkdirSync(path.join(root, 'native'), { recursive: true });

const outExe = path.join(root, 'native', 'winhelper.exe');
const tmpExe = path.join(root, 'native', 'winhelper.tmp.exe');
const oldExe = path.join(root, 'native', 'winhelper.old.exe');

try { if (fs.existsSync(oldExe)) fs.unlinkSync(oldExe); } catch { /* ignore if still running */ }
try { if (fs.existsSync(tmpExe)) fs.unlinkSync(tmpExe); } catch { /* ignore */ }

const csDir = path.join(root, 'tools', 'winhelper');
const csFiles = fs.readdirSync(csDir)
  .filter((f) => f.endsWith('.cs'))
  .sort()
  .map((f) => path.join('tools', 'winhelper', f));

const res = spawnSync(
  csc,
  [
    '-nologo',
    '-target:exe',
    '-platform:x64',
    '-optimize+',
    `-out:${tmpExe}`,
    '-r:System.Drawing.dll',
    '-r:System.Windows.Forms.dll',
    '-r:System.Web.Extensions.dll',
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
      // Running winhelper.exe is locked for deletion/overwrite on Windows, but NTFS allows renaming it.
      const backup = fs.existsSync(oldExe) ? path.join(root, 'native', `winhelper.old.${Date.now()}.exe`) : oldExe;
      fs.renameSync(outExe, backup);
    }
  }
  fs.renameSync(tmpExe, outExe);
} catch (e) {
  console.error(`Failed to replace winhelper.exe: ${e.message}`);
  process.exit(1);
}

console.log('Built native/winhelper.exe');
