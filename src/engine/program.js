'use strict';

const { exec, spawn } = require('node:child_process');
const { programEnv } = require('../shared/program-environment');

// The local host, session agent and standalone script/blueprint hosts share this
// dispatch path. Session selection and shortcut resolution stay upstream.
function runProgramCommand(command, { cwd, wait, timeout = 30, session = 'local' }) {
  const options = { cwd, env: programEnv(command, session), windowsHide: true };
  return new Promise(resolve => {
    function finish(err, stdout, stderr) {
      // Never echo err.message here. Node may include the command and arguments.
      const reason = err?.killed ? 'timeout' : err?.code || 'unknown';
      resolve({
        ok: !err,
        exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        stdout: String(stdout || '').slice(-10000),
        stderr: String(stderr || (err ? 'runProgram: ' + reason : '')).slice(-5000),
        session,
      });
    }
    if (wait) {
      exec(command, { ...options, timeout: timeout * 1000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, finish);
      return;
    }
    // GUI programs may honor the initial SW_HIDE and stay invisible (or quit). The child session desktop is
    // off-screen anyway, so do not hide apps launched there.
    const windowsHide = session !== 'child_session';
    const child = spawn(command, { ...options, windowsHide, shell: true, detached: true, stdio: 'ignore' });
    child.once('error', finish);
    child.once('spawn', () => {
      child.unref();
      finish();
    });
  });
}

module.exports = { runProgramCommand };
