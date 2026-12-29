import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow } = require('../src/shared/flow');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createRunner } = require('../src/backend/runner');
const { createAutoTaskManager } = require('../src/backend/auto-tasks');
const winhelper = require('../src/engine/winhelper');

/**
 * The agent answers ping() while the Windows session itself is detached, as after an app crash.
 * Capture and input fail in that state, so a run must re-attach the session before it starts.
 */
async function setup({ autoConnectOnRun = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-reattach-'));
  const state = { attached: false, ensureCalls: 0, attachedAtRunStart: [] };
  const childSessionManager = {
    getConfig: () => ({ autoConnectOnRun }),
    ping: async () => ({ ok: true, connected: true, info: { sessionId: 7 } }),
    ensureConnected: async () => {
      state.ensureCalls += 1;
      state.attached = true;
      return { ok: true };
    },
    createBridge: () => ({
      ping: async () => ({ ok: true }),
      releaseAll: async () => ({ ok: true, released: [] }),
    }),
    notifyRunStarted: () => { state.attachedAtRunStart.push(state.attached); },
    notifyRunFinished: () => {},
  };
  const storage = createStorage(tmp);
  const runner = createRunner({
    storage,
    configStore: createConfigStore(tmp),
    llm: { providerReady: () => false },
    broadcast: () => {},
    childSessionManager,
  });
  const saveScript = async (executionMode, script) => {
    const flow = newFlow({
      name: 'reattach', mode: 'script', supports_child_session: true, settings: { execution_mode: executionMode }, script,
    });
    await storage.saveFlow(flow, { snapshot: false });
    return flow;
  };
  return { tmp, state, storage, runner, childSessionManager, saveScript };
}

function cleanup(tmp) {
  winhelper.shutdown();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

test('a child session run re-attaches a detached session although the agent answers', async () => {
  const { tmp, state, runner, saveScript } = await setup();
  try {
    const flow = await saveScript('child_session', 'meo.setVar("done", 1);');
    const started = await runner.start(flow.id, { executionMode: 'child_session' });
    const finished = await runner.waitRun(started.run_id);
    assert.equal(finished.status, 'success', finished.error);
    assert.equal(state.ensureCalls, 1);
    assert.deepEqual(state.attachedAtRunStart, [true]);
  } finally {
    cleanup(tmp);
  }
});

test('withSession("child_session") in a local run re-attaches a detached session', async () => {
  const { tmp, state, runner, saveScript } = await setup();
  try {
    const flow = await saveScript('local', 'await meo.withSession("child_session", async () => { meo.setVar("done", 1); });');
    const started = await runner.start(flow.id, { executionMode: 'local' });
    const finished = await runner.waitRun(started.run_id);
    assert.equal(finished.status, 'success', finished.error);
    assert.equal(state.ensureCalls, 1);
    assert.deepEqual(state.attachedAtRunStart, [true]);
  } finally {
    cleanup(tmp);
  }
});

test('an auto task step re-attaches a detached session before the step runs', async () => {
  const { tmp, state, storage, childSessionManager, saveScript } = await setup();
  let manager = null;
  try {
    const flow = await saveScript('child_session', 'meo.setVar("done", 1);');
    let attachedAtStep = null;
    manager = createAutoTaskManager({
      dataDir: tmp,
      storage,
      childSessionManager,
      autoStartTick: false,
      runner: {
        start: async () => { attachedAtStep = state.attached; return { run_id: 'r1' }; },
        waitRun: async () => ({ run_id: 'r1', status: 'success' }),
        getRun: () => ({ run_id: 'r1', status: 'success' }),
        activeRuns: () => [],
        stop: () => {},
      },
    });
    const task = manager.create({
      name: 'reattach task',
      execution_mode: 'child_session',
      steps: [{ type: 'flow', flow_id: flow.id, flow_name: flow.name, execution_mode: 'child_session' }],
    });
    const rec = await manager.runNow(task.id);
    assert.equal(rec.status, 'success', rec.error);
    assert.equal(attachedAtStep, true);
  } finally {
    manager?.shutdown();
    cleanup(tmp);
  }
});

test('auto-connect turned off never connects the session by itself', async () => {
  const { tmp, state, runner, saveScript } = await setup({ autoConnectOnRun: false });
  try {
    const flow = await saveScript('child_session', 'meo.setVar("done", 1);');
    const started = await runner.start(flow.id, { executionMode: 'child_session' });
    const finished = await runner.waitRun(started.run_id);
    assert.equal(finished.status, 'success', finished.error);
    assert.equal(state.ensureCalls, 0);
  } finally {
    cleanup(tmp);
  }
});
