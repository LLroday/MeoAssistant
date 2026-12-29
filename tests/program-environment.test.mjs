import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { windowsPowerShellEnv, programEnv } = require('../src/shared/program-environment');
const { runProgramCommand } = require('../src/engine/program');
const { createMeoSdk } = require('../src/engine/sandbox');
const runNode = require('../src/engine/handlers/system')['system.run_program'];
const { validate } = require('../src/shared/validation');
const { newFlow } = require('../src/shared/flow');
const { searchSdk } = require('../src/shared/sdk-registry');
const { NODE_TYPES } = require('../src/shared/nodes');

test('Windows PowerShell gets its own built-ins once, keeping custom paths and the parent environment', () => {
  const system = 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules';
  const custom = 'D:\\PowerShell\\7\\Modules;D:\\Custom Modules';
  const env = Object.freeze({ SYSTEMROOT: 'D:\\Windows', psmodulepath: custom + ';' + system.toUpperCase() + '\\', Other: 'test' });
  for (const command of ['powershell -File a.ps1', 'PowerShell.EXE', '"D:\\Program Files\\PowerShell.exe" -NoProfile']) {
    const child = programEnv(command, 'child_session', env, 'win32');
    assert.deepEqual(child, { ...env, psmodulepath: system + ';' + custom, MEO_EXECUTION_MODE: 'child_session' });
    assert.deepEqual(windowsPowerShellEnv(child, 'win32'), child);
  }
  for (const command of ['pwsh.exe', 'echo powershell.exe', 'powershell.exe.cmd', 'runpowershell.exe', '"D:\\Apps\\Editor.exe"']) {
    assert.deepEqual(programEnv(command, 'local', env, 'win32'), { ...env, MEO_EXECUTION_MODE: 'local' });
  }
  assert.deepEqual(windowsPowerShellEnv(env, 'linux'), env);
  for (const PSModulePath of [undefined, '']) {
    const defaults = { SystemRoot: 'D:\\Windows', PSModulePath };
    assert.deepEqual(windowsPowerShellEnv(defaults, 'win32'), defaults);
  }
});

test('PowerShell 5 resolves Get-FileHash despite a conflicting Core manifest via script and blueprint', { skip: process.platform !== 'win32' }, async () => {
  const prev = process.env.PSModulePath;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-program-'));
  const moduleDir = path.join(tmp, 'Microsoft.PowerShell.Utility');
  const ctx = { host: {}, gate() {}, checkStop() {}, log() {} };
  const { sdk, cleanup } = createMeoSdk(ctx);
  try {
    // A manifest declaring the same cmdlet but requiring PS 7 shadows the PS 5 module.
    fs.mkdirSync(moduleDir);
    fs.writeFileSync(path.join(moduleDir, 'Microsoft.PowerShell.Utility.psd1'),
      "@{ ModuleVersion='7.0.0'; PowerShellVersion='7.1'; CmdletsToExport=@('Get-FileHash'); CompatiblePSEditions=@('Core') }");
    fs.writeFileSync(path.join(tmp, 'fixture.txt'), 'ok');
    const system = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
    const inherited = tmp + ';' + system;
    process.env.PSModulePath = inherited;
    const command = 'powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference=\'Stop\'; [Console]::WriteLine($env:MEO_EXECUTION_MODE + \'/\' + (Get-FileHash -LiteralPath fixture.txt).Algorithm)"';
    const options = { cwd: tmp, wait: true, timeout: 12 };
    const result = await sdk.runProgram(command, options);
    assert.equal(result.ok, true, result.stderr);
    assert.equal(result.stdout.trim(), 'local/SHA256');
    const bp = await runNode(ctx, { id: 'probe' }, { command, ...options }, {});
    assert.equal(bp.port, 'then', bp.outputs.stderr);
    assert.equal(bp.outputs.stdout.trim(), 'local/SHA256');
    const child = await runProgramCommand(command, { ...options, session: 'child_session' });
    assert.equal(child.stdout.trim(), 'child_session/SHA256');
    assert.equal(process.env.PSModulePath, inherited);
  } finally {
    if (prev === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
    await cleanup();
  }
});

test('apps launched in the child session do not inherit the agent\'s ELECTRON_RUN_AS_NODE', () => {
  const env = Object.freeze({ ELECTRON_RUN_AS_NODE: '1', Other: 'test' });
  assert.deepEqual(programEnv('launcher.exe', 'child_session', env, 'win32'), { Other: 'test', MEO_EXECUTION_MODE: 'child_session' });
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
});

test('detached launches are hidden locally but not in the child session', async () => {
  const cp = require('node:child_process');
  const file = require.resolve('../src/engine/program');
  const original = cp.spawn;
  const seen = [];
  cp.spawn = (command, options) => {
    seen.push(options.windowsHide);
    const child = { once: (event, fn) => { if (event === 'spawn') setImmediate(fn); return child; }, unref() {} };
    return child;
  };
  delete require.cache[file];
  try {
    const { runProgramCommand: run } = require(file);
    assert.equal((await run('app.exe', { wait: false, session: 'child_session' })).ok, true);
    assert.equal((await run('app.exe', { wait: false })).ok, true);
    assert.deepEqual(seen, [false, true]);
  } finally {
    cp.spawn = original;
    delete require.cache[file];
  }
});

test('failed shell dispatch is reported without echoing the command, even for detached launches', async () => {
  const cwd = path.join(os.tmpdir(), 'missing-meo-program-' + process.pid);
  for (const wait of [false, true]) {
    const result = await runProgramCommand('echo PRIVATE-ARGUMENT', { cwd, wait, timeout: 3 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, -1);
    assert.match(result.stderr, /ENOENT/);
    assert.doesNotMatch(result.stderr, /PRIVATE-ARGUMENT/);
  }
});

test('SDK search, node help and validation expose the same launch contract', () => {
  assert.ok(searchSdk('PSModulePath').items.some(item => item.name === 'meo.runProgram'));
  assert.match(NODE_TYPES['system.run_program'].props.find(p => p.id === 'command').help, /PSModulePath/);
  const flow = newFlow({ name: 'Program', mode: 'script' });
  flow.script = 'await meo.runProgram(" ");';
  assert.match(validate(flow).errors.join(' '), /runProgram/);
  flow.script = 'await meo.runProgram("echo ok", { env: {} });';
  assert.match(validate(flow).warnings.join(' '), /PSModulePath/);
  flow.script = 'await meo.runProgram("echo ok", { wait: true, timeout: 5 });';
  assert.equal(validate(flow).ok, true);
  const bp = newFlow({ name: 'Node', mode: 'blueprint' });
  bp.nodes.push({ id: 'rp', type: 'system.run_program', values: { command: '' } });
  assert.match(validate(bp).errors.join(' '), /命令行/);
});
