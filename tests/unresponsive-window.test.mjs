import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const { createChildSessionManager } = require('../src/backend/child-session');

const HANG_MS = 9000;
// Off-screen, never activated, not on the taskbar: the test must not disturb the desktop it runs on.
const FROZEN_WINDOW = `
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System; using System.Drawing; using System.Threading; using System.Windows.Forms;
public class FrozenForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { var c = base.CreateParams; c.ExStyle |= 0x08000080; return c; } }
  public static void Start(int hangMs) {
    var f = new FrozenForm { Text = "meo-frozen-window", FormBorderStyle = FormBorderStyle.None, BackColor = Color.Teal,
      StartPosition = FormStartPosition.Manual, Location = new Point(-15000, -15000), Size = new Size(400, 300), ShowInTaskbar = false };
    // A plain window would be discarded as a blank capture.
    for (int i = 0; i < 8; i++) f.Controls.Add(new Panel { Left = i * 50, Width = 25, Height = 300, BackColor = i % 2 == 0 ? Color.White : Color.Black });
    f.Shown += (s, e) => { Console.WriteLine("HWND " + f.Handle.ToInt64()); Console.Out.Flush(); };
    var input = new Thread(() => { Console.ReadLine(); f.BeginInvoke((Action)(() => { Console.WriteLine("FROZEN"); Console.Out.Flush(); Thread.Sleep(hangMs); f.Close(); })); });
    input.IsBackground = true;
    f.Load += (s, e) => input.Start();
    Application.Run(f);
  }
}
'@
[FrozenForm]::Start(${HANG_MS})
`;

test('a frozen window does not stall captures, focus or later window queries', { skip: process.platform !== 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-frozen-'));
  const script = path.join(tmp, 'window.ps1');
  fs.writeFileSync(script, FROZEN_WINDOW);
  const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true });
  try {
    const lines = readline.createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    const hwnd = Number((await lines.next()).value.split(' ')[1]);
    assert.ok(hwnd > 0);

    // The first frames can still be unpainted, which the helper reports as a failed capture.
    let healthy = null;
    for (let i = 0; i < 20 && !healthy; i += 1) {
      healthy = await winhelper.call('capture_client', { hwnd, mode: 'printwindow' }, 8000).catch(() => null);
      if (!healthy) await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy?.width, 400, 'a responsive window is still captured with PrintWindow');

    proc.stdin.write('\n');
    assert.equal((await lines.next()).value, 'FROZEN');
    const t0 = Date.now();
    // The first request arrives within the 5 s in which Windows does not yet report the window as hung.
    const [, info] = await Promise.all([
      winhelper.call('capture_client', { hwnd, mode: 'auto' }, 20000).catch(() => null),
      winhelper.call('window_info', { hwnd }, 20000),
      winhelper.call('focus_window', { hwnd }, 20000),
    ]);
    const elapsed = Date.now() - t0;
    assert.equal(info.title, 'meo-frozen-window');
    assert.ok(elapsed < 5000, `requests waited ${elapsed} ms for a window frozen for ${HANG_MS} ms`);
  } finally {
    proc.kill();
    winhelper.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** Agent stand-in that answers with whatever the test returns; `null` leaves the request hanging. */
async function withAgent(reply, run) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-rpc-retry-'));
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { method } = JSON.parse(body);
      seen.push(method);
      const out = reply(method, seen.filter((m) => m === method).length);
      if (!out) return;
      res.writeHead(out.ok ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const mgr = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
  try {
    mgr.saveConfig({ host: '127.0.0.1', port: server.address().port, token: 'retry_test' });
    await run(mgr.createBridge(), seen);
  } finally {
    await mgr.shutdown();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const count = (seen, method) => seen.filter((m) => m === method).length;

test('a window query that times out is asked once more', async () => {
  await withAgent((method, n) => (n === 1 ? null : { ok: true, result: { hwnd: 5 } }), async (bridge, seen) => {
    assert.equal((await bridge.windowInfo(5)).hwnd, 5);
    assert.equal(count(seen, 'windowInfo'), 2);
  });
});

test('a timeout reported by the agent is retried once, then surfaces', async () => {
  await withAgent(() => ({ ok: false, error: '本机助手响应超时：find_window' }), async (bridge, seen) => {
    await assert.rejects(bridge.findWindow('x'), /响应超时/);
    assert.equal(count(seen, 'findWindow'), 2);
  });
});

test('other errors and non-read requests are not retried', async () => {
  await withAgent((method) => ({ ok: false, error: method === 'windowInfo' ? '窗口不存在' : '本机助手响应超时：click' }), async (bridge, seen) => {
    await assert.rejects(bridge.windowInfo(5), /窗口不存在/);
    await assert.rejects(bridge.click(1, 1), /响应超时/);
    assert.equal(count(seen, 'windowInfo'), 1);
    assert.equal(count(seen, 'click'), 1);
  });
});
