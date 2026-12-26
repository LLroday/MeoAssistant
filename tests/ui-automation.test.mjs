import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wh = require('../src/engine/winhelper');
const { inspectUiControls, toClientControl } = require('../src/backend/ui-automation');
const { selectUiControl, selectorForControl } = require('../src/shared/ui-control');
const { RunRuntime, Executor, ExecContext } = require('../src/engine/executor');
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { StopRun } = require('../src/engine/primitives');

const win = { hwnd: 123, pid: 456, client_x: 250, client_y: 50, client_width: 800, client_height: 600 };
const item = { automationId: 'item', name: 'Item', controlType: 'Button', left: 400, top: 100, width: 100, height: 60 };
const sample = toClientControl(item, win);
const tree = { ok: true, hwnd: win.hwnd, process_id: win.pid, width: 800, height: 600, truncated: false, controls: [sample] };

test('control selectors resolve only exact, unique names and prefer stable identifiers', () => {
  assert.deepEqual(selectorForControl([sample], sample), { automationId: 'item', name: '', controlType: 'Button' });
  assert.equal(selectorForControl([sample, sample], sample), null);
  assert.equal(selectUiControl([sample], { name: 'item' }).found, false);
  assert.equal(selectUiControl([sample, sample], { name: 'Item' }).matchCount, 2);
  assert.throws(() => selectUiControl([], { controlType: 'Button' }), /automationId/);
  assert.equal(toClientControl({ ...item, left: 0 }, win), null);
  assert.equal(sample.x, 200);
  assert.equal(sample.y, 80);
});

test('bound controls reject stale windows and stop immediately on cancellation', async () => {
  const call = wh.call;
  const params = { hwnd: win.hwnd, process_id: win.pid };
  const readTree = async () => ({ controls: [item], truncated: false });
  try {
    wh.call = async () => win;
    await assert.rejects(inspectUiControls({ hwnd: 0 }, { readTree }), /hwnd/);
    await assert.rejects(inspectUiControls({ ...params, process_id: 457 }, { readTree }), /进程/);
    await assert.rejects(inspectUiControls(params, { signal: AbortSignal.abort(), readTree }), StopRun);
    await assert.rejects(inspectUiControls(params, { readTree: async () => { throw Object.assign(new Error(), { killed: true }); } }), /超时/);
    let reads = 0;
    wh.call = async () => ++reads === 1 ? win : { ...win, client_y: 300 };
    await assert.rejects(inspectUiControls(params, { readTree }), /变化/);
  } finally {
    wh.call = call;
    wh.shutdown();
  }
});

function context(overrides = {}, dryRun = false) {
  const flow = newFlow({ window_title: 'Fixture', target: { reference_width: 1600, reference_height: 1200 } });
  const probe = addNode(flow, 'vision.ui_control', 0, 0, '', { automationId: 'item' });
  const click = addNode(flow, 'input.click');
  addEdge(flow, probe.id, 'x', click.id, 'x');
  addEdge(flow, probe.id, 'y', click.id, 'y');
  const host = { windowInfo: async () => win, inspectUiControls: async () => ({ ...tree, ...overrides }), emit() {} };
  const runtime = new RunRuntime({ runId: 'sim', flow, settings: {}, dryRun, host });
  const executor = new Executor(runtime, host);
  const ctx = new ExecContext(executor, flow, win);
  return { ctx, executor, probe, click };
}

test('UIA coordinates use reference units and empty, ambiguous or truncated results never reach input', async () => {
  const good = context();
  assert.equal(await good.executor.evalPin(good.ctx, good.probe.id, 'x'), 400);
  assert.equal(await good.executor.evalPin(good.ctx, good.probe.id, 'y'), 160);
  for (const controls of [[], [sample, sample]]) {
    const { ctx, executor, probe, click } = context({ controls });
    let calls = 0;
    ctx.dispatchClick = () => { calls++; };
    assert.equal(await executor.evalPin(ctx, probe.id, 'found'), false);
    assert.equal(await executor.evalPin(ctx, probe.id, 'matchCount'), controls.length);
    await assert.rejects(executor.executeNode(ctx, click), /没有有效输出/);
    await assert.rejects(executor.evalPin(ctx, probe.id, 'y', true), /没有有效输出/);
    assert.equal(calls, 0);
  }
  const bad = context({ truncated: true });
  await assert.rejects(bad.executor.evalPin(bad.ctx, bad.probe.id, 'found'), /上限/);
  const dry = context({}, true);
  dry.ctx.host.inspectUiControls = () => assert.fail('dry-run must not inspect OS controls');
  assert.equal(await dry.executor.evalPin(dry.ctx, dry.probe.id, 'found'), false);
});

// A transparent non-activating fixture owned by this test only. No desktop
// enumeration, screenshots, focus changes, keyboard or mouse actions.
test('Windows probe sees a real WinForms button and excludes the password subtree', {
  skip: process.platform !== 'win32', timeout: 25000,
}, async () => {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
    "Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'",
    'public class Fixture : System.Windows.Forms.Form {',
    '  protected override bool ShowWithoutActivation { get { return true; } }',
    '  protected override System.Windows.Forms.CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000; return p; } }',
    '}',
    "'@",
    '$form = [Fixture]::new()',
    '$form.ShowInTaskbar = $false',
    '$form.Opacity = 0',
    '$form.ClientSize = [Drawing.Size]::new(300,150)',
    '$button = [Windows.Forms.Button]::new()',
    "$button.Text = 'Synthetic action'",
    "$button.AccessibleName = 'Synthetic action'",
    '$button.SetBounds(20,20,150,40)',
    '$form.Controls.Add($button)',
    '$password = [Windows.Forms.TextBox]::new()',
    '$password.UseSystemPasswordChar = $true',
    "$password.AccessibleName = 'RedactedMarker'",
    '$password.SetBounds(20,80,150,30)',
    '$form.Controls.Add($password)',
    '$timer = [Windows.Forms.Timer]::new()',
    '$timer.Interval = 15000',
    '$timer.add_Tick({ $form.Close() })',
    '$form.add_Shown({ [Console]::WriteLine($form.Handle.ToInt64()); $timer.Start() })',
    'try { [Windows.Forms.Application]::Run($form) } finally { $timer.Dispose(); $form.Dispose() }',
  ].join('\n');
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(exe, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
    windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  try {
    const lines = createInterface({ input: child.stdout });
    let ready;
    for await (const line of lines) {
      if (/^\d+$/.test(line)) { ready = Number(line); break; }
      errors += line;
    }
    assert.ok(ready > 0, 'fixture unavailable ' + errors);
    const result = await inspectUiControls({ hwnd: ready, process_id: child.pid });
    const button = result.controls.find(c => c.name === 'Synthetic action');
    assert.ok(button, JSON.stringify(result));
    assert.ok(button.controlType === 'Button' ||
      (button.controlType === 'Pane' && button.source === 'winforms_button_class'));
    if (button.source === 'winforms_button_class') assert.equal(button.automationId, '');
    assert.equal(result.truncated, false);
    assert.ok(button.x > 0 && button.x < result.width && button.y > 0 && button.y < result.height);
    assert.ok(!JSON.stringify(result).includes('RedactedMarker'));
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
    wh.shutdown();
  }
});
