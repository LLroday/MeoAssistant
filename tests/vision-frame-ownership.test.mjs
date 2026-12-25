import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wh = require('../src/engine/winhelper');
const vision = require('../src/engine/vision-backend');
const filePath = path.resolve('assets/meo-assistant.png');

async function withSample(run) {
  let cap;
  try {
    cap = await wh.call('import_capture', { filePath }, 8000);
    await run(cap);
  } finally {
    if (cap?.captureId) await wh.call('release_capture', { captureId: cap.captureId }, 3000).catch(() => {});
    vision.shutdownPro();
    wh.shutdown();
  }
}

test('source + template captures stay paired across opposite ordering, dimensions and parallel calls', async t => {
  if (!vision.isProAvailable()) return t.skip('Requires packaged VisionPro');
  await withSample(async ({ captureId, width, height }) => {
    const w = Math.floor(width / 2), h = Math.min(height, 256);
    const left = [0, 0, w, h].join(','), right = [w, 0, w, h].join(',');
    const a = [0, 0, w - 5, h - 5].join(','), b = [w, 0, w - 5, h - 5].join(',');
    const match = async (region, templateRegion) => (await vision.matchTemplate({
      captureId, region, templateCaptureId: captureId, templateRegion, threshold: .95,
    }, { mode: 'pro' })).found;
    assert.equal(await match(left, a), true);
    assert.equal(await match(right, a), false);
    assert.equal(await match(right, b), true);
    for (let i = 0; i < 20; i++) {
      const args = [[left,a,true], [right,a,false], [right,b,true], [left,b,false]];
      if (i % 2) args.reverse();
      const results = await Promise.all(args.map(([region, template]) => match(region, template)));
      assert.deepEqual(results, args.map(arg => arg[2]));
    }
    const stats = await wh.call('memory_stats');
    assert.equal(stats.shmActiveLeases, 0);
    assert.ok(stats.shmSlotCount > 0 && stats.shmSlotCount <= stats.shmSlotLimit);
    assert.ok(stats.shmSlotBytes <= stats.shmByteLimit);
  });
});

test('active frame leases survive trim, enforce capacity and reject stale releases', async () => {
  await withSample(async ({ captureId }) => {
    const acquire = () => wh.call('export_capture_shm', { captureId, region: '0,0,64,64', lease: true });
    const release = (frame, discard = false) => wh.call('release_capture_shm', { shmName: frame.shmName, leaseId: frame.leaseId, discard });
    const slots = [];
    const stats = await wh.call('memory_stats');
    assert.ok(stats.shmSlotLimit > 1 && stats.shmSlotLimit <= 16);
    for (let i = 0; i < stats.shmSlotLimit; i++) slots.push(await acquire());
    assert.equal(new Set(slots.map(s => s.shmName)).size, slots.length);
    await assert.rejects(acquire(), /shm_budget/);
    await wh.call('trim_memory', { keepCaptures: 1 });
    assert.equal((await wh.call('memory_stats')).shmActiveLeases, slots.length);
    const first = slots.pop();
    await release(first);
    const next = await acquire();
    assert.notEqual(first.leaseId, next.leaseId);
    assert.equal((await release(first)).released, false);
    assert.equal((await wh.call('memory_stats')).shmActiveLeases, stats.shmSlotLimit);
    await release(next, true);
    const last = await acquire();
    assert.notEqual(next.shmName, last.shmName);
    await Promise.all([...slots, last].map(frame => release(frame)));
    assert.equal((await wh.call('memory_stats')).shmActiveLeases, 0);
  });
});

test('native eviction, explicit trim and restart restore the oldest key on each backend', async () => {
  const image = require('node:fs').readFileSync(filePath, 'base64');
  try {
    for (const mode of vision.isProAvailable() ? ['builtin', 'pro'] : ['builtin']) {
      const opts = { mode };
      const key = mode + '-original';
      const check = async () => {
        const result = await vision.matchTemplate({ sourceKey: key, image, templateKey: mode + '-t', threshold: 0.8 }, opts);
        assert.equal(result.found, true);
      };
      await vision.registerImage({ key, image }, opts);
      await check();
      for (let i = 1; i <= 9; i++) await vision.registerImage({ key: mode + i, image }, opts);
      await check();
      if (mode === 'builtin') await wh.call('trim_memory', { clearCaches: true });
      else await vision.callPro('trim_memory', { clearCaches: true });
      await check();
      if (mode === 'builtin') wh.shutdown();
      else vision.shutdownPro();
      await check();
    }
  } finally { vision.shutdownPro(); wh.shutdown(); }
});

test('source cache accounts for replacement and LRU eviction, retries no more than once per missing asset', async () => {
  const { ImageCache, invokeImageOperation } = require('../src/engine/image-cache');
  const lru = new ImageCache(2, 300);
  const add = key => lru.add(key, { image: 'value', ignored: 'a'.repeat(5000) }, 'builtin');
  add('a'); add('b'); add('a'); add('c');
  assert.equal(lru.has('b'), false);
  assert.equal(lru.size, 2);
  assert.equal(lru.bytes, 280);
  assert.equal(lru.add('b', { image: 'x'.repeat(100) }), false);
  assert.equal(lru.size, 2);
  const sequence = [];
  await assert.rejects(invokeImageOperation({
    invoke: async method => {
      sequence.push(method);
      if (method !== 'register_image') throw new Error('source_not_cached');
      return { ok: true };
    },
    method: 'match_template', payload: {}, source: lru.get('a'), backend: 'builtin',
  }), /source_not_cached/);
  assert.deepEqual(sequence, ['match_template', 'register_image', 'match_template']);
  lru.clear();
  assert.equal(lru.bytes, 0);
});

test('temporal baselines reset on target, region, step and scope boundaries, retain unrelated runs and stay bounded', async () => {
  const { createScanScope } = require('../src/engine/scan-scope');
  await withSample(async ({ captureId }) => {
    const a = createScanScope(wh), b = createScanScope(wh);
    const frames = async (scope, { target = 'one', region = '0,0,64,64', slot = 'shared', step = 2 } = {}) => {
      const checks = [{ id: 'signal', kind: 'roi_diff', region, slot, step }];
      const res = await wh.call('scan', scope.stamp({ captureId, checks }, target));
      return res.results.signal.frames;
    };
    assert.equal(await frames(a), 1);
    assert.equal(await frames(a), 2);
    assert.equal(await frames(b), 1);
    assert.equal(await frames(a, { region: '64,0,64,64' }), 1);
    assert.equal(await frames(a, { region: '64,0,64,64', target: 'two' }), 1);
    assert.equal(await frames(a, { region: '64,0,64,64', target: 'two', step: 1 }), 1);
    await a.reset('shared');
    assert.equal(await frames(b), 2);
    assert.equal(await frames(a), 1);
    const stats = await wh.call('memory_stats');
    for (let i = 0; i < stats.roiDiffSlotLimit + 3; i++) {
      await frames(a, { region: '', slot: String(i), step: 1 });
    }
    const peak = await wh.call('memory_stats');
    assert.ok(peak.roiDiffCount > 0 && peak.roiDiffCount <= peak.roiDiffSlotLimit);
    assert.ok(peak.roiDiffBytes > 0 && peak.roiDiffBytes <= peak.roiDiffByteLimit);
    await a.reset(); await b.reset();
    assert.equal((await wh.call('memory_stats')).roiDiffBytes, 0);
    await assert.rejects(wh.call('scan', { captureId: 1234567890, hwnd: 99, checks: [] }), /截图|capture/i);
  });
});

test('timed-out or disconnected native consumers retire their leases even after a caught error', async t => {
  if (!vision.isProAvailable()) return t.skip('Requires packaged VisionPro');
  const { withCaptureFrames } = require('../src/engine/frame-lease');
  await withSample(async ({ captureId }) => {
    const retired = new Set();
    for (const cause of ['timeout', 'shutdown']) {
      vision.shutdownPro();
      await withCaptureFrames(async borrow => {
        const frame = await borrow(captureId, '0,0,64,64');
        assert.ok(!retired.has(frame.shmName));
        retired.add(frame.shmName);
        const pending = vision.callPro('ping', { sourceShm: frame.shmName }, cause === 'timeout' ? 1 : 10000);
        if (cause === 'shutdown') vision.shutdownPro();
        await assert.rejects(pending, cause === 'timeout' ? /超时/ : /已关闭/);
        // A consumer may recover via fallback and return normally.
      });
      const stats = await wh.call('memory_stats');
      assert.equal(stats.shmActiveLeases, 0);
      assert.equal(stats.shmSlotCount, 0);
    }
    const result = await vision.matchTemplate({
      captureId, region: '0,0,256,256', templateCaptureId: captureId, templateRegion: '10,10,130,130', threshold: .98,
    }, { mode: 'pro' });
    assert.equal(result.found, true);
    assert.equal((await wh.call('memory_stats')).shmActiveLeases, 0);
  });
});
