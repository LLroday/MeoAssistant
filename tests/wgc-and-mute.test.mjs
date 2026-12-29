import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const { createMeoSdk } = require('../src/engine/sandbox');
const { RunRuntime } = require('../src/engine/executor');

test('GAP-144 WGC native window capture, scan mode:"wgc", and idle trim_memory release', async () => {
  if (process.platform !== 'win32') return;
  let capId = 0;
  try {
    const status = await winhelper.call('wgc_status', {}, 5000);
    assert.equal(status.ok, true);
    assert.equal(typeof status.supported, 'boolean');

    if (status.supported) {
      const wins = await winhelper.call('list_windows', {}, 8000);
      const list = Array.isArray(wins) ? wins : (Array.isArray(wins?.windows) ? wins.windows : []);
      const target = list.find((w) => w && w.hwnd && !w.minimized && w.client_width >= 120 && w.client_height >= 120);
      if (target) {
        let cap = null;
        try {
          cap = await winhelper.call('capture_client', { hwnd: target.hwnd, mode: 'wgc' }, 10000);
        } catch (err) {
          if (process.env.CI || process.env.GITHUB_ACTIONS) {
            // Headless Windows Server CI runners may lack DWM WGC frame delivery
            return;
          }
          throw err;
        }
        assert.ok(cap && cap.captureId > 0, 'WGC capture_client must return a valid captureId');
        assert.ok(cap.width > 0 && cap.height > 0);
        capId = cap.captureId;

        assert.equal(cap.requested_backend, 'wgc');
        if (cap.effective_backend !== 'wgc') {
          assert.equal(cap.effective_backend, 'printwindow');
          assert.ok(cap.fallback_reason);
          assert.equal(cap.source_frame, null);
          if (process.env.CI || process.env.GITHUB_ACTIONS) return;
        }
        const scan = mode => winhelper.call('scan', {
          hwnd: target.hwnd, mode,
          ephemeral: true,
          checks: [{ id: 'c0', kind: 'color_ratio', color: '#000000', region: '0,0,40,40', tolerance: 30 }],
        }, 10000);
        let sc;
        let afterPause;
        try {
          sc = await scan('wgc');
          assert.equal(typeof sc.results?.c0?.ratio, 'number');
          assert.equal(sc.effective_backend, 'wgc');
          assert.equal(sc.hdr_to_sdr, false);
          assert.ok(sc.source_frame?.session && sc.source_frame.seq >= 1 && sc.source_frame.timestamp_ms > 0);
          // A gap longer than the age cap can leave the frame pool packed with old frames.
          // First poll after the gap must not consume stale pixels or require caller retries.
          await new Promise(resolve => setTimeout(resolve, 1500));
          afterPause = await scan('wgc_hdr');
        } catch (err) {
          if (process.env.CI || process.env.GITHUB_ACTIONS) return;
          throw err;
        }
        assert.equal(afterPause.effective_backend, 'wgc');
        assert.equal(afterPause.requested_backend, 'wgc_hdr');
        assert.equal(afterPause.hdr_to_sdr, true);
        const fresh = afterPause.source_frame;
        assert.ok(fresh.timestamp_ms > sc.source_frame.timestamp_ms && fresh.age_ms < 1000);
        assert.equal(fresh.reused, false);
        if (fresh.session === sc.source_frame.session) {
          assert.ok(fresh.seq > sc.source_frame.seq);
        } else {
          assert.equal(fresh.cold_start, true);
        }

        const memBefore = await winhelper.call('memory_stats', {}, 5000);
        assert.equal(memBefore.wgcActive, true, 'WGC session should be active after capture');

        const trimmed = await winhelper.call('trim_memory', { releaseCaptureDevices: true, keepCaptures: 0 }, 8000);
        assert.equal(trimmed.ok, true);
        assert.equal(trimmed.releasedWgc, true, 'trim_memory must release WGC D3D11/WinRT resources');
        const memAfter = await winhelper.call('memory_stats', {}, 5000);
        assert.equal(memAfter.wgcActive, false);
        capId = 0;
      }
    }
  } finally {
    if (capId > 0) await winhelper.call('release_capture', { captureId: capId }, 3000).catch(() => {});
    winhelper.shutdown();
  }
});

test('GAP-144 WASAPI process mute RPC and RunRuntime auto-restore hook', async () => {
  if (process.platform === 'win32') {
    try {
      const res = await winhelper.call('audio_get_process_mute', { pid: process.pid }, 5000);
      assert.equal(res.ok, true);
      assert.equal(res.pid, process.pid);
      assert.equal(typeof res.found, 'boolean');
      assert.equal(typeof res.muted, 'boolean');
      await assert.rejects(() => winhelper.call('audio_set_process_mute', { muted: true }, 5000), /pid|hwnd/i);
    } finally {
      winhelper.shutdown();
    }
  }

  // Verify RunRuntime cleanup hook auto-restores previous mute state on exit/stop
  const calls = [];
  const runtime = new RunRuntime({ runId: 'run_mute_test', flow: { id: 'f1' }, host: {}, dryRun: false });
  const host = {
    audioSetProcessMute: async (opts) => {
      calls.push({ ...opts });
      if (opts.autoRestore !== false) {
        runtime.registerRunEndHook(`process_mute:${opts.pid}`, async () => {
          calls.push({ pid: opts.pid, muted: false, volume: 0.8, restored: true });
          return { ok: true };
        }, 'restore');
      }
      return { ok: true, found: true, pid: opts.pid, muted: opts.muted, previousMuted: false, previousVolume: 0.8 };
    },
    audioGetProcessMute: async (opts) => ({ ok: true, found: true, pid: opts.pid, muted: true, volume: 0.8 }),
  };
  const { sdk } = createMeoSdk({
    dryRun: false,
    settings: {},
    window: { hwnd: 1234 },
    checkStop: () => {},
    gate: async () => {},
    host,
  });

  const setRes = await sdk.audio.setProcessMute(true, { pid: 4242 });
  assert.equal(setRes.ok, true);
  assert.equal(setRes.muted, true);
  const getRes = await sdk.audio.getProcessMute({ pid: 4242 });
  assert.equal(getRes.muted, true);

  await runtime.runCleanupHooks('stopped');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].restored, true);
  assert.equal(calls[1].muted, false);
});
