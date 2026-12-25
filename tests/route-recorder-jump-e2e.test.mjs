import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('recording with vertical actions drops localization jumps on stop', async () => {
  const winhelper = require('../src/engine/winhelper');
  const trackerModule = require('../src/engine/map-tracker');
  const originalCall = winhelper.call;
  const originalTracker = trackerModule.createMapTracker;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-rec-jump-'));

  let samples = 0;
  winhelper.call = async (method) => {
    if (method === 'find_window') return { hwnd: 1, title: 'demo' };
    if (method === 'capture_client') return { captureId: 1, width: 1920, height: 1080 };
    // Hold the climb key while the last pose is not a recorded point yet, so the key loop adds its own anchor point
    if (method === 'get_key_states') return { states: { w: true, space: samples % 8 === 2 } };
    return { ok: true };
  };
  trackerModule.createMapTracker = async () => ({
    locate: async () => {
      samples += 1;
      if (samples === 15 || samples === 16) return { found: true, x: 7000, y: 7000 + samples * 15, score: 0.9 };
      return { found: true, x: 1000 + samples * 15, y: 1000, score: 0.9 };
    },
    reset: () => {},
  });

  try {
    delete require.cache[require.resolve('../src/backend/route-recorder')];
    const { createRouteRecorder } = require('../src/backend/route-recorder');
    const points = [];
    const recorder = createRouteRecorder({
      dataDir: tmp,
      broadcast: (m) => { if (m.type === 'route_record_point') points.push(m.point); },
    });
    await recorder.startRecording({
      windowTitle: 'demo',
      coarseDataPath: 'maps/demo.png',
      minimapRegion: '10,10,200,200',
      worldScales: '1.0',
      hz: 8,
      name: 'jump-demo',
    });
    const deadline = Date.now() + 15000;
    while (samples < 32 && Date.now() < deadline) await new Promise((r) => { setTimeout(r, 25); });
    const res = await recorder.stopRecording({ save: true });

    assert.ok(points.some((p) => Math.abs(p.x - 7000) < 1), 'the jump was recorded live');
    assert.deepEqual(res.jumpFilter.skipped, []);
    assert.ok(res.jumpFilter.removedCount >= 1);
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'user-data', res.path), 'utf8'));
    assert.equal(saved.strokes.length, 1);
    assert.ok(saved.strokes[0].points.length >= 8);
    assert.ok(saved.strokes[0].points.every((p) => p.y === 1000));
    assert.equal(saved.meta.jumpFilter.removedCount, res.jumpFilter.removedCount);
  } finally {
    winhelper.call = originalCall;
    trackerModule.createMapTracker = originalTracker;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
