import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { ExecContext, RunRuntime, Executor } = require('../src/engine/executor');
const { StopRun } = require('../src/engine/primitives');
const { createMeoSdk } = require('../src/engine/sandbox');
const ai = require('../src/engine/handlers/ai')['ai.execute'];
const click = require('../src/engine/handlers/input')['input.click'];
const subflow = require('../src/engine/handlers/control')['control.subflow'];

const win = { title: 'sample', hwnd: 1234, client_x: 100, client_y: 200, client_width: 800, client_height: 600 };
function context(host, mode = 'foreground', window = win) {
  const flow = { id: 'test', target: { window_title: window?.title || '', reference_width: 1600, reference_height: 1200 } };
  const runtime = new RunRuntime({ runId: 'test', flow, settings: {}, host, inputMode: mode });
  return new ExecContext(new Executor(runtime, host), flow, window);
}
test('invalid bound window never falls through to old coordinates or an untargeted action', async () => {
  for (const value of [null, new Error('gone'), { ...win, hwnd: 9 }]) {
    let clicks = 0, finds = 0;
    const ctx = context({
      async windowInfo() { if (value instanceof Error) throw value; return value; },
      async findWindow() { finds++; return { ...win, hwnd: 10 }; },
      async click() { clicks++; },
    });
    ctx.captureCache = { captureId: 9 };
    await assert.rejects(ctx.dispatchClick(100, 100, { fast: true }), /窗口|gone/);
    assert.equal(ctx.window, null);
    assert.equal(ctx.captureCache, null);
    assert.equal(finds, 0);
    assert.equal(clicks, 0);
    assert.equal((await ctx.requireWindow()).hwnd, 10);
  }
  let count = 0;
  await context({ click() { count++; } }, 'foreground', null).dispatchClick(null, null);
  assert.equal(count, 1);
});

test('missing backend never falls through to foreground, and stopping during refresh prevents dispatch', async () => {
  let calls = 0;
  for (const mode of ['cdp', 'background_msg']) {
    const ctx = context({ windowInfo: async () => win, key() { calls++; }, click() { calls++; } }, mode);
    await assert.rejects(ctx.dispatchKey('A'), /支持|不可用/);
    await assert.rejects(ctx.dispatchClick(10, 10), /支持|不可用/);
  }
  const ctx = context({ async windowInfo() { ctx.runtime.abort = true; return win; }, bgClick() { calls++; } }, 'background_msg');
  await assert.rejects(ctx.dispatchClick(10, 20), StopRun);
  assert.equal(calls, 0);
});

test('AI action uses the selected backend and maps encoded coordinates exactly once', async () => {
  const calls = [];
  const actions = [{ action: 'click', x: 40, y: 60 }, { action: 'key', key: 'A' }, { action: 'combo', combo: 'Ctrl+A' },
    { action: 'type', text: 'hello' }, { action: 'scroll', amount: 1 }, { action: 'done' }];
  const host = {
    windowInfo: async () => win, hasAi: () => true,
    captureClient: async () => ({ captureId: 11, width: 800, height: 600 }),
    encodeCapture: async () => ({ width: 400, height: 300, data: 'test' }),
    llm: async () => ({ text: JSON.stringify(actions.shift()) }),
  };
  for (const name of ['bgClick', 'bgKey', 'bgCombo', 'bgText', 'bgScroll', 'click', 'key', 'combo', 'typeText', 'scroll']) {
    host[name] = async (...args) => calls.push([name, ...args]);
  }
  const ctx = context(host, 'background_msg');
  ctx.sleep = async () => {};
  await ai(ctx, { id: 'decision' }, { goal: 'test', maxSteps: 6 }, {});
  assert.deepEqual(calls.map(c => c[0]), ['bgClick', 'bgKey', 'bgCombo', 'bgText', 'bgScroll']);
  assert.deepEqual(calls[0].slice(1, 4), [win.hwnd, 80, 120]);
});

test('AI checks stop after model response including a format retry and expired step', async () => {
  for (const when of ['first', 'retry', 'expired']) {
    let calls = 0, requests = 0;
    const ctx = context({
      windowInfo: async () => win, hasAi: () => true, key() { calls++; },
      captureClient: async () => ({ captureId: 1, width: 800, height: 600 }),
      encodeCapture: async () => ({ width: 800, height: 600, data: 'test' }),
      async llm() {
        if (++requests === 1 && when === 'retry') return { text: '?' };
        if (when === 'expired') {
          ctx.activeStepCancel.cancelled = true;
          ctx.activeStepCancel = null;
        } else ctx.runtime.abort = true;
        return { text: '{"action":"key","key":"A"}' };
      },
    });
    ctx.activeStepCancel = { cancelled: false };
    await assert.rejects(ai(ctx, { id: 'step' }, { goal: 'test', focus: false, maxSteps: 1 }, {}), /停止|超时/);
    assert.equal(calls, 0);
  }
});

test('stop signals escape failed output ports and cross-realm errors', async () => {
  const err = Object.assign(new Error('stopped'), { name: 'StopRun', status: 'stopped' });
  const ctx = { settings: {}, runtime: {}, dispatchClick: async () => ({}), sleep: async () => { throw err; }, log() {} };
  await assert.rejects(click(ctx, { id: 'n' }, { after: .1 }, { x: 1, y: 2 }), e => e === err);
  ctx.runSubflow = async () => ({ status: 'stopped' });
  await assert.rejects(subflow(ctx, {}, { flowId: 'a' }, {}), StopRun);
});

test('down/up followed by hold sends a fresh down, retaining the exact input route for up', async () => {
  const keys = [], mouse = [];
  const { sdk, cleanup } = createMeoSdk({
    settings: {}, host: {}, gate: async () => {}, checkStop() {},
    async dispatchKey(k, m, h, t, route) { keys.push([m, route]); },
    async dispatchMouseButton(b, m) { mouse.push(m); },
  });
  try {
    await sdk.key('x', { mode: 'down', inputMode: 'background_msg' });
    await sdk.key('x', 'up');
    await sdk.holdKey('x', 500);
    await sdk.mouseButton('left', 'down');
    await sdk.mouseButton('left', 'up');
    await sdk.holdMouse('left', 500);
  } finally { await cleanup(); }
  assert.deepEqual(keys.map(k => k[0]), ['down', 'up', 'down', 'up']);
  assert.deepEqual(mouse, ['down', 'up', 'down', 'up']);
  assert.equal(keys[1][1], 'background_msg');
});

test('cleanup uses original window, bypasses pause and stop, retries failed releases and deduplicates hold', async () => {
  const events = [];
  let fail = true;
  const ctx = context({
    windowInfo: async id => ({ ...win, hwnd: id }),
    async bgKey(hwnd, key, mode) {
      events.push([hwnd, mode]);
      if (mode === 'up' && fail) { fail = false; throw new Error('failed release'); }
    },
    async key() { throw new Error('unexpected foreground'); },
  }, 'background_msg');
  const { sdk, cleanup } = createMeoSdk(ctx);
  await sdk.holdKey('a', 500);
  await sdk.holdKey('a', 700);
  ctx.setInputMode('foreground');
  ctx.setTargetWindow({ ...win, hwnd: 222 });
  ctx.runtime.setRunning(false);
  await delay(15);
  ctx.runtime.abort = true;
  await cleanup();
  await cleanup();
  assert.deepEqual(events, [[1234, 'down'], [1234, 'up'], [1234, 'up']]);
});

test('timed release, explicit up and cleanup cannot race a subsequent press', async () => {
  const events = [];
  const ctx = context({ async key(k, m) { events.push(m); if (m === 'up') await delay(30); } }, 'foreground', null);
  const { sdk, cleanup } = createMeoSdk(ctx);
  await sdk.holdKey('a', 20);
  await delay(30);
  await sdk.holdKey('a', 500);
  ctx.runtime.abort = true;
  await cleanup();
  assert.deepEqual(events, ['down', 'up', 'down', 'up']);
});

test('lost press acknowledgments still release on the original actuator, preflight failures do not', async () => {
  const events = [];
  let valid = true;
  const ctx = context({
    windowInfo: async () => valid ? win : null,
    async bgKey(hwnd, key, mode) {
      events.push([hwnd, key, mode]);
      if (mode === 'down') throw new Error('lost reply');
    },
  }, 'background_msg');
  const { sdk, cleanup } = createMeoSdk(ctx);
  try {
    await assert.rejects(sdk.holdKey('x', 500), /lost reply/);
    valid = false;
    await assert.rejects(sdk.holdKey('y', 500), /窗口/);
  } finally { await cleanup(); }
  assert.deepEqual(events, [[1234, 'x', 'down'], [1234, 'x', 'up']]);
});

test('stop survives timed release and releases a paused gate without manual resume', async () => {
  for (const paused of [false, true]) {
    const stop = new StopRun('stopped', 'release cancelled');
    let attempts = 0;
    const ctx = context({ async key(k, action) {
      if (action === 'up' && !attempts++) throw stop;
    } }, 'foreground', null);
    const { sdk, cleanup } = createMeoSdk(ctx);
    const watchdog = new AbortController();
    try {
      await sdk.holdKey('a', paused ? 3000 : 15);
      if (paused) ctx.runtime.setRunning(false);
      const stopped = paused ? ctx.gate() : new Promise((resolve, reject) => {
        ctx.runtime.stopController.signal.addEventListener('abort', () => reject(ctx.runtime.stopController.signal.reason), { once: true });
      });
      const guard = delay(1500, 'missed cancellation', { signal: watchdog.signal });
      await assert.rejects(Promise.race([stopped, guard]), e => e === stop);
      assert.throws(() => ctx.checkStop(), e => e === stop);
      assert.equal(ctx.runtime.stopController.signal.aborted, true);
    } finally {
      watchdog.abort();
      await cleanup();
    }
  }
});

test('data pins and cross-session restoration propagate stop and restore local context', async () => {
  const stop = new StopRun('stopped', 'cancelled while restoring');
  const ctx = context({ async ensureSessionMode(mode) { if (mode === 'local') throw stop; } });
  ctx.nodeMap.set('data', { id: 'data', type: 'var.get' });
  ctx.executor.executeNode = async () => { throw stop; };
  await assert.rejects(ctx.executor.evalPin(ctx, 'data', 'value'), e => e === stop);
  assert.equal(ctx.dataStack.length, 0);
  await assert.rejects(ctx.withSession('child_session', async () => {}), e => e === stop);
  assert.equal(ctx.executionMode, 'local');
  assert.equal(ctx.window.hwnd, win.hwnd);
});

test('a failed session restore stops subsequent dispatch on an ambiguous device', async () => {
  let sent = 0;
  const ctx = context({
    async ensureSessionMode(mode) { if (mode === 'local') throw new Error('lost bridge'); },
    async key() { sent++; },
  }, 'foreground', null);
  await assert.rejects(ctx.withSession('child_session', async () => {}), /lost bridge/);
  await assert.rejects(ctx.dispatchKey('x'), StopRun);
  assert.equal(sent, 0);
});
