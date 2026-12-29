'use strict';

const { win32 } = require('node:path');

// pwsh normally filters its own module directories when it launches powershell.exe.
// With Node/Electron in between, PS 5 can find a Core-only manifest first and lose
// even built-in cmdlets. Give its own modules precedence only in the child's copy.
function windowsPowerShellEnv(parent = process.env, platform = process.platform) {
  const env = { ...parent };
  if (platform !== 'win32') return env;
  const keys = Object.keys(env);
  const key = keys.find(k => k.toLowerCase() === 'psmodulepath');
  const root = env[keys.find(k => k.toLowerCase() === 'systemroot')];
  // Absent/empty PSModulePath lets Windows PowerShell initialize its own defaults.
  if (!key || !env[key] || !root || !win32.isAbsolute(root)) return env;
  const modules = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
  const normalize = dir => win32.normalize(dir.trim().replace(/^"|"$/g, '')).replace(/\\+$/, '').toLowerCase();
  const system = normalize(modules);
  env[key] = [modules, ...env[key].split(';').filter(dir => normalize(dir) !== system)].join(';');
  return env;
}

function programEnv(command, session, parent = process.env, platform = process.platform) {
  // Only identify the executable. Never rewrite or re-quote an arbitrary shell command.
  const token = /^\s*(?:"([^"]+)"|(\S+))/.exec(command);
  const exe = win32.basename(token?.[1] || token?.[2] || '');
  const env = /^powershell(?:\.exe)?$/i.test(exe)
    ? windowsPowerShellEnv(parent, platform) : { ...parent };
  env.MEO_EXECUTION_MODE = session;
  // The child-session agent itself runs with ELECTRON_RUN_AS_NODE=1; launched Electron apps (e.g. launchers)
  // would inherit it, start as a bare Node runtime and exit at once.
  if (session === 'child_session') delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

module.exports = { windowsPowerShellEnv, programEnv };
