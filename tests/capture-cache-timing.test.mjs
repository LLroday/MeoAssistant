import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { RunRuntime, Executor } = require('../src/engine/executor');
const { newFlow } = require('../src/shared/flow');

// Regression: the capture cache TTL (data_cache_ms) must be measured from when the frame is ready.
// A slow capture (child session ~500ms) used to be stamped with the request start time, so the very
// next fresh:false read was already "expired" and recaptured — e.g. findEmptyRegion took ~21s.
test('capture cache survives a slow capture: fresh:false right after reuses the frame', async () => {
  let captures = 0;
  const flow = newFlow({ name: 'Slow Capture Cache', window_title: 'Game' });
  flow.mode = 'script';
  flow.script = `
    const a = await meo.capture(true);
    const b = await meo.capture(false);
    const c = await meo.capture(false);
    meo.setVar('ids', [a.captureId, b.captureId, c.captureId].join(','));
  `;
  const win = { hwnd: 91, title: 'Game', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080, width: 1920, height: 1080 };
  const host = {
    emit() {},
    async findWindow() { return win; },
    async windowInfo() { return win; },
    async captureClient() {
      captures += 1;
      await new Promise((r) => setTimeout(r, 300));
      return { captureId: captures, width: 1920, height: 1080 };
    },
  };
  const runtime = new RunRuntime({ runId: 'test_slow_cap', flow, settings: { humanize: { mode: 'off' }, data_cache_ms: 120 }, dryRun: false, host });
  const executor = new Executor(runtime, host);
  const outcome = await executor.runTop(flow);
  assert.equal(outcome.status, 'success');
  assert.equal(captures, 1, 'fresh:false within data_cache_ms of a completed capture must not recapture');
  assert.equal(runtime.variables?.ids ?? executor.runtime?.variables?.ids, '1,1,1');
});

test('capture cache still expires after data_cache_ms once the frame is old', async () => {
  let captures = 0;
  const flow = newFlow({ name: 'Cache Expiry', window_title: 'Game' });
  flow.mode = 'script';
  flow.script = `
    await meo.capture(true);
    await meo.sleep(0.25);
    await meo.capture(false);
  `;
  const win = { hwnd: 92, title: 'Game', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080, width: 1920, height: 1080 };
  const host = {
    emit() {},
    async findWindow() { return win; },
    async windowInfo() { return win; },
    async captureClient() {
      captures += 1;
      return { captureId: captures, width: 1920, height: 1080 };
    },
  };
  const runtime = new RunRuntime({ runId: 'test_cap_expiry', flow, settings: { humanize: { mode: 'off' }, data_cache_ms: 120 }, dryRun: false, host });
  const outcome = await new Executor(runtime, host).runTop(flow);
  assert.equal(outcome.status, 'success');
  assert.equal(captures, 2, 'a frame older than data_cache_ms must be recaptured');
});
