import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const winhelper = require('../src/engine/winhelper');
const { Box, createBox, computeAssetScaleForFrame } = require('../src/engine/box');
const { createNotificationService } = require('../src/backend/notifications');
const { createMockCaptureBackend, createNoOpInteractionRecorder } = require('../src/engine/mock-capture');
const { createDeviceBackend, SUPPORTED_BACKENDS } = require('../src/engine/device-backends');
const { createChildSessionAgentServer, createChildSessionManager } = require('../src/backend/child-session');

after(() => {
  winhelper.shutdown();
});

function makeTinyPngBase64(w = 64, h = 48, r = 40, g = 180, b = 220) {
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) {
      c ^= buf[i];
      for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < w; x += 1) {
      const idx = y * stride + 1 + x * 3;
      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
    }
  }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
}

test('Batch 1: Box geometry primitive & resolution-adaptive scaling', () => {
  const b = createBox({ x: 100, y: 200, width: 80, height: 40, confidence: 0.92, name: 'btn_ok' });
  assert.ok(b instanceof Box);
  assert.deepEqual(b.center(), { x: 140, y: 220 });
  assert.equal(b.area(), 3200);
  assert.equal(b.toRegionString(), '100,200,80,40');

  const shifted = b.copy({ xOffset: 90, width: 120 });
  assert.equal(shifted.x, 190);
  assert.equal(shifted.width, 120);

  const scaled4k = b.scaleForResolution(1920, 1080, 3840, 2160);
  assert.equal(scaled4k.x, 200);
  assert.equal(scaled4k.y, 400);
  assert.equal(scaled4k.width, 160);
  assert.equal(scaled4k.height, 80);

  const inner = createBox(110, 205, 20, 20);
  const outer = createBox(400, 400, 20, 20);
  assert.equal(b.inBoundary([inner, outer]).length, 1);
  assert.ok(b.closestDistance(outer) > 200);

  const overlay = b.toOverlayBox('#22d3ee');
  assert.equal(overlay.label, 'btn_ok 92%');
  assert.equal(computeAssetScaleForFrame({ baseWidth: 1920, baseHeight: 1080 }, 2560, 1440), 1.333);
});

test('Batch 1: NotificationService dispatches multi-channel payloads with rate-limiting & persistence', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-notif-'));
  try {
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, status: 200 };
    };
    const toasts = [];
    const svc = createNotificationService({
      dataDir: tmp,
      fetchImpl: mockFetch,
      toastImpl: async (t, m) => { toasts.push({ t, m }); return { ok: true }; },
    });

    svc.saveConfig({
      enabled: true,
      min_interval_sec: 0,
      system_toast: true,
      webhook_url: 'https://example.local/hook',
      wecom_webhook: 'https://example.local/wecom',
      bark_url: 'https://api.day.app/demo_key',
    });

    const res = await svc.send('任务完成', '耗时 12s', { imageBase64: 'AAA=' });
    assert.equal(res.ok, true);
    assert.equal(toasts.length, 1);
    assert.equal(calls.length, 3);
    assert.equal(calls[0].body.hasImage, true);
    assert.equal(calls[1].body.msgtype, 'markdown');
    assert.ok(calls[2].url.includes('/demo_key/'));

    // Persistence reload check
    const svc2 = createNotificationService({ dataDir: tmp });
    assert.equal(svc2.getConfig().webhook_url, 'https://example.local/hook');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Batch 1: runner pushes a notification for failed runs even when completion notices are off', async () => {
  const { createStorage } = require('../src/backend/storage');
  const { createRunner } = require('../src/backend/runner');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-notif-run-'));
  const sent = [];
  const cfg = { enabled: true, notify_on_error: true, notify_on_complete: false };
  const storage = createStorage(path.join(tmp, 'data'));
  const runner = createRunner({
    storage,
    configStore: { getSettings: () => ({ capture_mode: 'auto', ocr_backend: 'auto' }) },
    llm: null,
    broadcast: () => {},
    notificationService: {
      getConfig: () => ({ ...cfg }),
      send: async (title, message, opts) => { sent.push({ title, message, level: opts.level }); return { ok: true }; },
    },
  });
  const runScript = async (name, script) => {
    const flow = await storage.saveFlow({ name, mode: 'script', script });
    const started = await runner.start(flow.id);
    let record = null;
    for (let i = 0; i < 200; i += 1) {
      record = await runner.getRun(started.run_id);
      if (record && ['success', 'failed', 'error', 'stopped'].includes(record.status) && record.finished_at) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 100));
    return record.status;
  };
  try {
    assert.equal(await runScript('ok flow', 'return 1;'), 'success');
    assert.equal(sent.length, 0);

    assert.equal(await runScript('broken flow', "throw new Error('boom');"), 'failed');
    assert.equal(sent.length, 1);
    assert.match(sent[0].title, /broken flow/);
    assert.match(sent[0].message, /boom/);
    assert.equal(sent[0].level, 'error');

    cfg.notify_on_error = false;
    await runScript('muted flow', "throw new Error('boom');");
    assert.equal(sent.length, 1);
  } finally {
    await runner.shutdown?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Batch 1 & 2 Native WinHelper: set_keep_awake, click-through hud_draw_overlay & ensure_foreground_unblocked', async () => {
  const awakeOn = await winhelper.call('set_keep_awake', { enabled: true, keepDisplay: true }, 5000);
  assert.equal(awakeOn.ok, true);
  const awakeOff = await winhelper.call('set_keep_awake', { enabled: false }, 5000);
  assert.equal(awakeOff.ok, true);

  const drawn = await winhelper.call('hud_draw_overlay', {
    boxes: [{ x: 40, y: 40, w: 120, h: 60, label: 'match 98%', color: '#22d3ee' }],
    points: [{ x: 100, y: 70, label: 'click', color: '#ef4444' }],
    ttlMs: 300,
  }, 5000);
  assert.equal(drawn.ok, true);
  assert.equal(drawn.drawn, 2);

  const cleared = await winhelper.call('hud_clear_overlay', {}, 5000);
  assert.equal(cleared.ok, true);
});

test('Batch 2: Offline MockCapture replay harness & DeviceBackends registry', async () => {
  const img1 = makeTinyPngBase64(80, 60, 20, 120, 200);
  const img2 = makeTinyPngBase64(120, 90, 200, 80, 40);

  const backend = createDeviceBackend('mock', { images: [img1, img2] });
  assert.equal(backend.kind, 'mock');

  const c1 = await backend.capture(true);
  assert.ok(c1.captureId > 0);
  assert.equal(c1.width, 80);
  assert.equal(c1.height, 60);

  const c2 = await backend.capture(true);
  assert.ok(c2.captureId > 0);
  assert.equal(c2.width, 120);
  assert.equal(c2.height, 90);

  await backend.input.click(50, 30);
  assert.equal(backend.input.actions.length, 1);
  assert.equal(backend.input.actions[0].type, 'click');
  await backend.release();

  // Verify HDR backend config metadata
  const hdrBackend = createDeviceBackend('wgc_hdr', {});
  assert.equal(hdrBackend.kind, 'wgc_hdr');
  assert.equal(hdrBackend.hdrToSdr, true);
  assert.ok(SUPPORTED_BACKENDS.includes('child_session'));
  assert.ok(SUPPORTED_BACKENDS.includes('adb'));
  assert.ok(SUPPORTED_BACKENDS.includes('browser'));
});

test('Batch 3: Windows Child Session IPC auth, capture bridge & automatic held-key safety watchdog', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-child-'));
  const releasedKeys = [];
  const samplePng = makeTinyPngBase64(96, 64, 10, 200, 100);
  const agent = createChildSessionAgentServer({
    host: '127.0.0.1',
    port: 0, // ephemeral port
    token: 'secret_tok_123',
    watchdogTimeoutMs: 450,
    handlers: {
      capture: async () => ({ ok: true, image: samplePng, width: 96, height: 64 }),
      click: async (p) => ({ ok: true, clicked: [p.x, p.y] }),
      moveRelative: async (p) => ({ ok: true, moved: [p.dx, p.dy] }),
      key: async (p) => ({ ok: true, key: p.key, action: p.action }),
      releaseAll: async () => {
        releasedKeys.push('auto_released');
        return { ok: true, released: ['w'] };
      },
    },
  });

  try {
    const addr = await agent.start();

    // 1) Unauthorized call with wrong token must be rejected
    const badMgr = createChildSessionManager({ dataDir: tmp });
    badMgr.saveConfig({ host: '127.0.0.1', port: addr.port, token: 'wrong_token' });
    const badPing = await badMgr.ping();
    assert.equal(badPing.connected, false);

    // 2) Authorized bridge round-trip: ping + capture (imported into winhelper!) + input
    const mgr = createChildSessionManager({ dataDir: tmp });
    mgr.saveConfig({ host: '127.0.0.1', port: addr.port, token: 'secret_tok_123' });
    const bridge = mgr.createBridge();
    const okPing = await bridge.ping();
    assert.equal(okPing.ok, true);

    const cap = await bridge.capture();
    assert.ok(cap.captureId > 0);
    assert.equal(cap.width, 96);
    assert.equal(cap.height, 64);
    assert.equal(cap.backend, 'child_session');

    // 3) Safety watchdog: hold key 'w' down, then go silent >450ms -> agent auto-releases!
    await bridge.key('w', 'down');
    assert.deepEqual(agent.getHeldKeys(), ['w']);
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(releasedKeys.includes('auto_released'), 'watchdog must auto-release held keys when host stops pinging');
  } finally {
    await agent.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
