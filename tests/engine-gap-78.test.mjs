import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { hotReloadEngine } = require('../src/backend/engine-reloader');

test('GAP-78: hotReloadEngine fails loud when any flow is currently running', () => {
  const mockRunner = { activeRuns: () => [{ run_id: 'run_active_1' }] };
  const res = hotReloadEngine({ runner: mockRunner });
  assert.equal(res.ok, false);
  assert.equal(res.status_code, 409);
  assert.match(res.error, /正在运行/);
});

test('GAP-78: hotReloadEngine evicts and reloads src/engine & src/shared modules while preserving winhelper singleton', () => {
  const winhelperBefore = require('../src/engine/winhelper');
  const beaconBefore = require('../src/engine/nav/beacon-navigator');
  const guideBefore = require('../src/engine/nav/guide-path-tracer');
  assert.ok(winhelperBefore && beaconBefore && guideBefore);

  const mockRunner = { activeRuns: () => [] };
  const res = hotReloadEngine({ runner: mockRunner });
  assert.equal(res.ok, true, `hotReloadEngine failed: ${res.error}`);
  assert.equal(res.mode, 'hot_reload');
  assert.ok(res.reloaded_count >= 2, `expected >= 2 reloaded modules, got ${res.reloaded_count}`);
  assert.ok(res.reloaded_modules.some((m) => m.includes('beacon-navigator.js')));
  assert.ok(res.reloaded_modules.some((m) => m.includes('guide-path-tracer.js')));

  const winhelperAfter = require('../src/engine/winhelper');
  const beaconAfter = require('../src/engine/nav/beacon-navigator');
  assert.strictEqual(winhelperAfter, winhelperBefore, 'winhelper native process singleton must be preserved');
  assert.notStrictEqual(beaconAfter, beaconBefore, 'beacon-navigator module must be freshly reloaded from disk');
});

test('GAP-78: hotReloadEngine fullRestart triggers sanctioned desktop relaunch callback', async () => {
  let called = false;
  const res = hotReloadEngine({
    runner: { activeRuns: () => [] },
    fullRestart: true,
    onRestartRequest: () => { called = true; },
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'full_restart');
  assert.equal(res.restarting, true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(called, true);
});
