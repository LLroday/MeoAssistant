import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const native = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../native');
// Resolves every P/Invoke without calling it: the compiler does not notice a wrong DLL or function name.
const PRELINK = `
$ErrorActionPreference = 'Stop'
$checked = 0; $missing = @()
foreach ($type in [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($env:MEO_TEST_EXE)).GetTypes()) {
  foreach ($m in $type.GetMethods('Static,Public,NonPublic,DeclaredOnly')) {
    if (-not ($m.Attributes -band [Reflection.MethodAttributes]::PinvokeImpl)) { continue }
    $checked++
    try { [Runtime.InteropServices.Marshal]::Prelink($m) } catch { $missing += $type.Name + '.' + $m.Name }
  }
}
"$checked|$($missing -join ',')"
`;

for (const name of ['winhelper.exe', 'meo-childsession-host.exe']) {
  const exe = path.join(native, name);
  const skip = process.platform !== 'win32' || !fs.existsSync(exe);
  test(`every system function declared by ${name} exists`, { skip }, () => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PRELINK], {
      env: { ...process.env, MEO_TEST_EXE: exe }, encoding: 'utf8', windowsHide: true, timeout: 60000,
    });
    assert.equal(r.status, 0, r.stderr);
    const [checked, missing] = r.stdout.trim().split('|');
    assert.ok(Number(checked) > 0, 'the declarations were found');
    assert.equal(missing, '');
  });
}
