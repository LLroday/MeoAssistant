import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const humanize = require('../src/engine/humanize');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { createConfigStore, DEFAULT_HOTKEYS, DEFAULT_HUMANIZE } = require('../src/backend/config');
const { createRunner } = require('../src/backend/runner');
const { createStorage } = require('../src/backend/storage');
const { createProjectStore } = require('../src/backend/projects');

test('humanize math: jitterPoint respects radius & bounds, bezierPoints lands exact', () => {
  for (let i = 0; i < 200; i += 1) {
    const pt = humanize.jitterPoint(100, 100, 8, { width: 105, height: 105 });
    assert.ok(pt.x >= 0 && pt.x <= 104, `x out of bounds: ${pt.x}`);
    assert.ok(pt.y >= 0 && pt.y <= 104, `y out of bounds: ${pt.y}`);
    assert.ok(Math.hypot(pt.x - 100, pt.y - 100) <= 9.5, 'radius exceeded');
  }
  const exact = humanize.jitterPoint(50, 60, 0);
  assert.deepEqual(exact, { x: 50, y: 60 });

  const pts = humanize.bezierPoints(10, 20, 310, 220, 12);
  assert.equal(pts.length, 12);
  assert.deepEqual(pts[pts.length - 1], { x: 310, y: 220 });

  const dur = humanize.jitterDurationSec(1.0, 20);
  assert.ok(dur >= 0.75 && dur <= 1.25);

  const pre = humanize.randomPreDelaySec(20, 60);
  assert.ok(pre >= 0.02 && pre <= 0.06);

  const inherited = humanize.resolveHumanizeConfig({ mode: 'light' }, { mode: 'inherit' });
  assert.equal(inherited.mode, 'light');
  assert.equal(inherited.jitterPx, 3);

  const overridden = humanize.resolveHumanizeConfig({ mode: 'heavy' }, { mode: 'off' });
  assert.equal(overridden.mode, 'off');
  assert.equal(overridden.jitterPx, 0);
});

test('executor applies humanize spatial jitter, hoverSteps, and respects jitterPx=0 opt-out', async () => {
  const clicks = [];
  const host = {
    async findWindow() {
      return { hwnd: 1234, title: 'TestGame', client_x: 0, client_y: 0, client_width: 800, client_height: 600 };
    },
    async windowInfo() {
      return { hwnd: 1234, title: 'TestGame', client_x: 0, client_y: 0, client_width: 800, client_height: 600 };
    },
    async bgClick(hwnd, x, y, button, dbl, hold, opts) {
      clicks.push({ hwnd, x, y, hold, opts });
      return { ok: true };
    },
  };

  const flow = {
    id: 'f_hu',
    name: 'Humanize Test',
    target: { window_title: 'TestGame' },
    settings: {
      input_mode: 'background_msg',
      humanize: {
        mode: 'custom',
        jitterPx: 12,
        timingPct: 0,
        holdJitterPct: 20,
        preDelayMinMs: 0,
        preDelayMaxMs: 0,
        curveMove: false,
        hoverApproach: true,
        hoverSteps: 3,
      },
    },
    nodes: [
      { id: 'n_start', type: 'control.start', values: {} },
      { id: 'n_c1', type: 'input.click', values: { x: 200, y: 200, jitterPx: -1 } },
      { id: 'n_c2', type: 'input.click', values: { x: 200, y: 200, jitterPx: 0 } },
      { id: 'n_end', type: 'control.end', values: { status: 'success' } },
    ],
    edges: [
      { id: 'e1', source: 'n_start', sourceHandle: 'out', target: 'n_c1', targetHandle: 'in' },
      { id: 'e2', source: 'n_c1', sourceHandle: 'then', target: 'n_c2', targetHandle: 'in' },
      { id: 'e3', source: 'n_c2', sourceHandle: 'then', target: 'n_end', targetHandle: 'in' },
    ],
  };

  const runtime = new RunRuntime({ runId: 'r_hu', flow, settings: {}, dryRun: false, host });
  const executor = new Executor(runtime, host);
  const res = await executor.runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(clicks.length, 2);
  // First click inherits jitterPx=12 and hoverSteps=3
  assert.ok(Math.hypot(clicks[0].x - 200, clicks[0].y - 200) <= 13);
  assert.equal(clicks[0].opts?.hoverSteps, 3);
  // Second click has jitterPx=0 => exact (200, 200)
  assert.equal(clicks[1].x, 200);
  assert.equal(clicks[1].y, 200);
});

test('configStore persists and sanitizes hotkeys & humanize settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cfg-hk-'));
  try {
    const store = createConfigStore(dir);
    const initial = store.loadConfig();
    assert.deepEqual(initial.settings.hotkeys, DEFAULT_HOTKEYS);
    assert.deepEqual(initial.settings.humanize, DEFAULT_HUMANIZE);

    store.saveConfig({
      settings: {
        hotkeys: { enabled: true, toggle_pause: 'F8', stop_active: 'F9', stop_all: 'Ctrl+Shift+F9' },
        humanize: { mode: 'medium' },
      },
    });
    const reloaded = store.loadConfig();
    assert.equal(reloaded.settings.hotkeys.toggle_pause, 'F8');
    assert.equal(reloaded.settings.hotkeys.stop_all, 'Ctrl+Shift+F9');
    assert.equal(reloaded.settings.humanize.mode, 'medium');
    assert.equal(reloaded.settings.humanize.jitterPx, 6);
    assert.equal(reloaded.settings.humanize.hoverSteps, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runner.triggerHotkeyAction handles toggle_pause, stop_active and stop_all', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-run-hk-'));
  const broadcasts = [];
  const configStore = createConfigStore(dir);
  const projectStore = createProjectStore(dir);
  projectStore.list();
  const storage = createStorage(dir, { projectStore });
  const runner = createRunner({
    storage,
    configStore,
    llm: null,
    broadcast: (msg) => broadcasts.push(msg),
  });

  try {
    const f1 = await storage.createFlow({
      name: 'Slow Loop 1',
      mode: 'script',
      script: 'for (let i = 0; i < 40; i++) { await meo.sleep(0.05); }',
    });
    const f2 = await storage.createFlow({
      name: 'Slow Loop 2',
      mode: 'script',
      script: 'for (let i = 0; i < 40; i++) { await meo.sleep(0.05); }',
    });

    const r1 = await runner.start(f1.id, { dryRun: true });
    const r2 = await runner.start(f2.id, { dryRun: true });
    assert.equal(runner.activeRuns().length, 2);

    const p1 = await runner.triggerHotkeyAction('toggle_pause', 'F9');
    assert.equal(p1.ok, true);
    assert.equal(runner.getRun(r2.run_id).status, 'paused');

    const p2 = await runner.triggerHotkeyAction('toggle_pause', 'F9');
    assert.equal(p2.ok, true);
    assert.equal(runner.getRun(r2.run_id).status, 'running');

    const s1 = await runner.triggerHotkeyAction('stop_active', 'F10');
    assert.equal(s1.ok, true);
    assert.equal(runner.activeRuns().length, 1);

    const sAll = await runner.triggerHotkeyAction('stop_all', 'Ctrl+F10');
    assert.equal(sAll.ok, true);
    assert.equal(runner.activeRuns().length, 0);

    const hkBroadcasts = broadcasts.filter((b) => b.type === 'hotkey_triggered');
    assert.ok(hkBroadcasts.length >= 4);
    assert.equal(r1.flow_id, f1.id);
  } finally {
    await runner.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
