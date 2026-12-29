import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws');
const cdp = require('../src/engine/cdp');
const { performUiControlAction } = require('../src/backend/ui-automation');
const { createMeoSdk } = require('../src/engine/sandbox');

test('GAP-145 performUiControlAction enforces strict Fail-Loud validation and delegates validated payloads', async () => {
  await assert.rejects(() => performUiControlAction({ action: 'bogus', hwnd: 1, name: 'OK' }), /未知控件动作/);
  await assert.rejects(() => performUiControlAction({ action: 'invoke', hwnd: 0, name: 'OK' }), /hwnd/);
  await assert.rejects(() => performUiControlAction({ action: 'invoke', hwnd: 123 }), /automationId/);
  await assert.rejects(() => performUiControlAction({ action: 'select_item', hwnd: 123, controlType: 'ComboBox' }), /index 或 value/);
  await assert.rejects(() => performUiControlAction({ action: 'set_value', hwnd: 123, controlType: 'Edit' }), /value/);

  // SDK dryRun & cdp/child_session guard
  const { sdk: drySdk } = createMeoSdk({
    dryRun: true, settings: {}, checkStop: () => {}, gate: async () => {}, host: {},
  });
  const dryRes = await drySdk.ui.controlAction({ action: 'list_items', controlType: 'ComboBox' });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);

  const { sdk: cdpSdk } = createMeoSdk({
    dryRun: false, settings: {}, checkStop: () => {}, gate: async () => {},
    effectiveInputMode: () => 'cdp', host: {},
  });
  await assert.rejects(() => cdpSdk.ui.controlAction({ action: 'invoke', name: 'OK' }), /本机非 CDP/);
});

test('GAP-145 CDP Page.startScreencast streams hot frames, auto-acks, and stops cleanly', async (t) => {
  let screenshotCalls = 0;
  let startCalls = 0;
  let stopCalls = 0;
  let ackedSessions = [];
  let wsClient = null;

  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const addr = server.address();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{
        id: 'tab_stream_1',
        type: 'page',
        title: 'Stream Target',
        url: 'https://example.test/app',
        webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/tab_stream_1`,
      }]));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ server, path: '/devtools/page/tab_stream_1' });
  wss.on('connection', (ws) => {
    wsClient = ws;
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.method === 'Page.getFrameTree') {
        ws.send(JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: 'f1', loaderId: 'l1' } } } }));
      } else if (msg.method === 'Page.startScreencast') {
        startCalls += 1;
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
        // Emit two screencast frames asynchronously
        setTimeout(() => {
          ws.send(JSON.stringify({
            method: 'Page.screencastFrame',
            params: { data: Buffer.from('frame_1_bytes').toString('base64'), sessionId: 101, metadata: { deviceWidth: 1280, deviceHeight: 720 } },
          }));
        }, 15);
      } else if (msg.method === 'Page.screencastFrameAck') {
        ackedSessions.push(msg.params.sessionId);
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === 'Page.stopScreencast') {
        stopCalls += 1;
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      } else if (msg.method === 'Page.captureScreenshot') {
        screenshotCalls += 1;
        ws.send(JSON.stringify({ id: msg.id, result: { data: Buffer.from('slow_png').toString('base64') } }));
      } else {
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    cdp.closeAll();
    wsClient?.close();
    await new Promise((r) => wss.close(r));
    await new Promise((r) => server.close(r));
  });

  const port = server.address().port;
  const sess = await cdp.getSession(`http://127.0.0.1:${port}`, 'Stream Target');
  const cap1 = await sess.verifiedScreencastCapture({ format: 'jpeg', quality: 80 });
  assert.equal(cap1.screencast, true);
  assert.equal(Buffer.from(cap1.data, 'base64').toString('utf8'), 'frame_1_bytes');
  assert.equal(startCalls, 1);
  assert.equal(screenshotCalls, 0, 'screencast path must bypass slow Page.captureScreenshot');

  // Hot cached frame within maxAgeMs returns immediately without waiting
  const t0 = Date.now();
  const cap2 = await sess.verifiedScreencastCapture({ maxAgeMs: 500 });
  assert.equal(cap2.screencast, true);
  assert.ok((Date.now() - t0) < 100);

  await sess.stopScreencast();
  assert.equal(stopCalls, 1);
  assert.equal(sess.screencastActive, false);
  assert.ok(ackedSessions.includes(101), 'session must auto-ack screencastFrame sessionId');
});

test('GAP-145 live Windows Win32/WinForms & WPF UIAutomation select_item/list_items/set_value/invoke', async () => {
  if (process.platform !== 'win32') return;
  const { spawn } = require('node:child_process');
  const winhelper = require('../src/engine/winhelper');
  const title = `MeoUiaTest_${process.pid}_${Date.now()}`;
  const psScript = `
    Add-Type -AssemblyName System.Windows.Forms,System.Drawing
    $form = New-Object System.Windows.Forms.Form
    $form.Text = '${title}'
    $form.Width = 320; $form.Height = 200
    $form.StartPosition = 'Manual'; $form.Location = New-Object System.Drawing.Point(80, 80)
    $combo = New-Object System.Windows.Forms.ComboBox
    $combo.Name = 'AccountCombo'; $combo.DropDownStyle = 'DropDownList'
    [void]$combo.Items.AddRange(@('alpha', 'beta', 'gamma'))
    $combo.SelectedIndex = 0
    $combo.Location = New-Object System.Drawing.Point(16, 16); $combo.Width = 240
    $edit = New-Object System.Windows.Forms.TextBox
    $edit.Name = 'NoteEdit'; $edit.Location = New-Object System.Drawing.Point(16, 56); $edit.Width = 240
    $btn = New-Object System.Windows.Forms.Button
    $btn.Name = 'ApplyBtn'; $btn.Text = 'Apply'; $btn.Location = New-Object System.Drawing.Point(16, 96)
    $btn.Add_Click({
      [Console]::WriteLine('CLICKED=' + $combo.SelectedItem + '|' + $edit.Text)
      [Console]::Out.Flush()
    })
    $form.Controls.AddRange(@($combo, $edit, $btn))
    $form.Add_Shown({ [Console]::WriteLine('HWND=' + $form.Handle.ToInt64()); [Console]::Out.Flush() })
    [System.Windows.Forms.Application]::Run($form)
  `;
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  let stdoutBuf = '';
  const clickedPromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WinForms button click callback not observed')), 15000);
    child.stdout.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      const cm = /CLICKED=([^\r\n]+)/.exec(stdoutBuf);
      if (cm) { clearTimeout(t); resolve(cm[1]); }
    });
  });
  try {
    const hwnd = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WinForms test dialog timed out')), 15000);
      const check = () => {
        const m = /HWND=(\d+)/.exec(stdoutBuf);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      };
      child.stdout.on('data', check);
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('WinForms exited early: ' + code)); });
    });

    const listRes = await performUiControlAction({ hwnd, action: 'list_items', controlType: 'ComboBox' });
    assert.equal(listRes.ok, true, JSON.stringify(listRes));
    assert.equal(listRes.method, 'win32_combobox');
    assert.deepEqual(listRes.items, ['alpha', 'beta', 'gamma']);
    assert.equal(listRes.selectedValue, 'alpha');

    const selRes = await performUiControlAction({ hwnd, action: 'select_item', controlType: 'ComboBox', value: 'gamma' });
    assert.equal(selRes.ok, true, JSON.stringify(selRes));
    assert.equal(selRes.selectedIndex, 2);
    assert.equal(selRes.selectedValue, 'gamma');

    const valRes = await performUiControlAction({ hwnd, action: 'set_value', controlType: 'Edit', value: 'hello_uia' });
    assert.equal(valRes.ok, true, JSON.stringify(valRes));
    assert.equal(valRes.value, 'hello_uia');

    const invRes = await performUiControlAction({ hwnd, action: 'invoke', controlType: 'Button', name: 'Apply' });
    assert.equal(invRes.ok, true, JSON.stringify(invRes));

    const clickedState = await clickedPromise;
    assert.equal(clickedState, 'gamma|hello_uia', 'Win32 actions must actually trigger target app handlers');
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    winhelper.shutdown();
  }
});

test('GAP-145 live Windows WPF native UIA AutomationId patterns (Invoke/Value/SelectionItem)', async () => {
  if (process.platform !== 'win32') return;
  const { spawn } = require('node:child_process');
  const winhelper = require('../src/engine/winhelper');
  const psScript = `
    Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase
    $win = New-Object System.Windows.Window
    $win.Title = 'MeoWpfUiaTest'; $win.Width = 320; $win.Height = 200
    $win.WindowStartupLocation = 'Manual'; $win.Left = 100; $win.Top = 100
    $panel = New-Object System.Windows.Controls.StackPanel
    $combo = New-Object System.Windows.Controls.ComboBox
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($combo, 'WpfProfileCombo')
    [void]$combo.Items.Add('slot_a'); [void]$combo.Items.Add('slot_b'); [void]$combo.Items.Add('slot_c')
    $combo.SelectedIndex = 0
    $tb = New-Object System.Windows.Controls.TextBox
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($tb, 'WpfNoteBox')
    $btn = New-Object System.Windows.Controls.Button
    $btn.Content = 'Confirm'
    [System.Windows.Automation.AutomationProperties]::SetAutomationId($btn, 'WpfConfirmBtn')
    $btn.Add_Click({
      [Console]::WriteLine('WPF_CLICKED=' + $combo.SelectedItem + '|' + $tb.Text)
      [Console]::Out.Flush()
    })
    [void]$panel.Children.Add($combo); [void]$panel.Children.Add($tb); [void]$panel.Children.Add($btn)
    $win.Content = $panel
    $win.Add_ContentRendered({
      $h = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
      [Console]::WriteLine('HWND=' + $h.ToInt64()); [Console]::Out.Flush()
    })
    $app = New-Object System.Windows.Application
    [void]$app.Run($win)
  `;
  const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  let stdoutBuf = '';
  const clickedPromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WPF click callback not observed')), 15000);
    child.stdout.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      const cm = /WPF_CLICKED=([^\r\n]+)/.exec(stdoutBuf);
      if (cm) { clearTimeout(t); resolve(cm[1]); }
    });
  });
  try {
    const hwnd = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WPF test window timed out')), 15000);
      const check = () => {
        const m = /HWND=(\d+)/.exec(stdoutBuf);
        if (m) { clearTimeout(timer); resolve(Number(m[1])); }
      };
      child.stdout.on('data', check);
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error('WPF exited early: ' + code)); });
    });

    const listRes = await performUiControlAction({ hwnd, action: 'list_items', automationId: 'WpfProfileCombo' });
    assert.equal(listRes.ok, true, JSON.stringify(listRes));
    assert.equal(listRes.method, 'uia_list');
    assert.deepEqual(listRes.items, ['slot_a', 'slot_b', 'slot_c']);

    const selRes = await performUiControlAction({ hwnd, action: 'select_item', automationId: 'WpfProfileCombo', value: 'slot_c' });
    assert.equal(selRes.ok, true, JSON.stringify(selRes));
    assert.equal(selRes.method, 'uia_selection_item');
    assert.equal(selRes.selectedIndex, 2);

    const valRes = await performUiControlAction({ hwnd, action: 'set_value', automationId: 'WpfNoteBox', value: 'wpf_ok' });
    assert.equal(valRes.ok, true, JSON.stringify(valRes));
    assert.equal(valRes.method, 'uia_value');

    const invRes = await performUiControlAction({ hwnd, action: 'invoke', automationId: 'WpfConfirmBtn' });
    assert.equal(invRes.ok, true, JSON.stringify(invRes));
    assert.equal(invRes.method, 'uia_invoke');

    const clickedState = await clickedPromise;
    assert.equal(clickedState, 'slot_c|wpf_ok', 'WPF UIA patterns must update real controls and fire InvokePattern');
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    winhelper.shutdown();
  }
});
