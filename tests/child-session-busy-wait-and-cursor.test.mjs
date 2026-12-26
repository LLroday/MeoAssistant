import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAutoTaskManager } = require('../src/backend/auto-tasks');
const { createScheduler } = require('../src/backend/scheduler');
const {
  sanitizeChildConfig,
  createChildSessionAgentServer,
  createChildSessionManager,
  isProcessElevated,
  needsElevatedAgent,
} = require('../src/backend/child-session');
const { newFlow } = require('../src/shared/flow');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createRunner } = require('../src/backend/runner');
const winhelper = require('../src/engine/winhelper');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meo-cs-busy-'));
}

// Runner double: activeRuns() is driven by the test, start() records when a step was actually launched.
function makeBusyRunner({ onActiveRuns } = {}) {
  const starts = [];
  let seq = 0;
  let polls = 0;
  return {
    starts,
    get polls() { return polls; },
    active: [],
    activeRuns() {
      polls += 1;
      if (onActiveRuns) onActiveRuns(polls, this);
      return this.active;
    },
    async start(flowId, opts = {}) {
      const runId = `busy_run_${++seq}`;
      starts.push({ runId, flowId, opts, activeAtStart: this.active.length });
      return { run_id: runId, flow_id: flowId, status: 'running' };
    },
    async waitRun(runId) { return { run_id: runId, status: 'success', error: null }; },
    async stop() { return true; },
  };
}

function makeChildSessionStub(busyWaitMinutes) {
  return {
    getConfig: () => ({ busyWaitMinutes, autoConnectOnRun: true }),
    ping: async () => ({ connected: true }),
  };
}

const OTHER_CHILD_RUN = { run_id: 'other_run', flow_name: '另一个长任务', execution_mode: 'child_session', dry_run: false };

function childStepTask(mgr, name = '子会话步骤') {
  return mgr.create({
    name,
    steps: [{ type: 'flow', flow_id: 'flow_cs', flow_name: '子会话流程', execution_mode: 'child_session' }],
  });
}

test('sanitizeChildConfig clamps busyWaitMinutes (default 240, 0 allowed, max 1440)', () => {
  assert.equal(sanitizeChildConfig({}).busyWaitMinutes, 240);
  assert.equal(sanitizeChildConfig({ busyWaitMinutes: 0 }).busyWaitMinutes, 0);
  assert.equal(sanitizeChildConfig({ busyWaitMinutes: 90.4 }).busyWaitMinutes, 90);
  assert.equal(sanitizeChildConfig({ busyWaitMinutes: -5 }).busyWaitMinutes, 0);
  assert.equal(sanitizeChildConfig({ busyWaitMinutes: 99999 }).busyWaitMinutes, 1440);
  assert.equal(sanitizeChildConfig({ busyWaitMinutes: 'abc' }).busyWaitMinutes, 0);
});

test('child_session step waits for the busy child session, shows what it waits for, then starts', async () => {
  const dir = makeTmpDir();
  let mgr;
  const seenWhileWaiting = [];
  const runner = makeBusyRunner({
    onActiveRuns(polls, self) {
      const exec = mgr?.getActiveExecutions?.()[0];
      if (exec) seenWhileWaiting.push({ waiting_for: exec.waiting_for, label: exec.current_step_label });
      if (polls >= 3) self.active = [];
    },
  });
  runner.active = [OTHER_CHILD_RUN];
  mgr = createAutoTaskManager({
    dataDir: dir,
    runner,
    childSessionManager: makeChildSessionStub(240),
    autoStartTick: false,
    childSessionBusyPollMs: 5,
  });
  try {
    const task = childStepTask(mgr);
    const rec = await mgr.runNow(task.id);
    assert.equal(rec.status, 'success', rec.error);
    assert.equal(runner.starts.length, 1);
    assert.equal(runner.starts[0].activeAtStart, 0, 'the step must start only after the other child-session run ended');
    assert.ok(runner.polls >= 3);
    const during = seenWhileWaiting.find((s) => s.waiting_for);
    assert.ok(during, 'the public execution snapshot must expose waiting_for while waiting');
    assert.match(during.waiting_for, /另一个长任务/);
    assert.match(during.label, /子会话忙碌/);
    assert.equal(mgr.getActiveExecutions().length, 0);
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('busy-wait ignores dry runs and local runs', async () => {
  const dir = makeTmpDir();
  const runner = makeBusyRunner();
  runner.active = [
    { run_id: 'dry', flow_name: '试运行', execution_mode: 'child_session', dry_run: true },
    { run_id: 'loc', flow_name: '本机任务', execution_mode: 'local', dry_run: false },
  ];
  const mgr = createAutoTaskManager({
    dataDir: dir,
    runner,
    childSessionManager: makeChildSessionStub(240),
    autoStartTick: false,
    childSessionBusyPollMs: 5,
  });
  try {
    const rec = await mgr.runNow(childStepTask(mgr).id);
    assert.equal(rec.status, 'success', rec.error);
    assert.equal(runner.starts.length, 1);
    assert.equal(runner.polls, 1, 'no polling loop when nothing real occupies the child session');
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('busyWaitMinutes=0 keeps the old behaviour: no waiting at all', async () => {
  const dir = makeTmpDir();
  const runner = makeBusyRunner();
  runner.active = [OTHER_CHILD_RUN];
  const mgr = createAutoTaskManager({
    dataDir: dir,
    runner,
    childSessionManager: makeChildSessionStub(0),
    autoStartTick: false,
    childSessionBusyPollMs: 5,
  });
  try {
    await mgr.runNow(childStepTask(mgr).id);
    assert.equal(runner.polls, 0);
    assert.equal(runner.starts.length, 1);
    assert.equal(runner.starts[0].activeAtStart, 1, 'the step is handed to runner.start() immediately');
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('busy-wait fails the step with a clear error once busyWaitMinutes is exceeded', async () => {
  const dir = makeTmpDir();
  let fakeNow = 1_700_000_000_000;
  const runner = makeBusyRunner({
    onActiveRuns() { fakeNow += 61 * 60 * 1000; },
  });
  runner.active = [OTHER_CHILD_RUN];
  const mgr = createAutoTaskManager({
    dataDir: dir,
    runner,
    childSessionManager: makeChildSessionStub(60),
    autoStartTick: false,
    childSessionBusyPollMs: 5,
    nowFn: () => fakeNow,
  });
  try {
    const rec = await mgr.runNow(childStepTask(mgr).id);
    assert.equal(runner.starts.length, 0, 'the step must never be launched after timing out');
    assert.notEqual(rec.status, 'success');
    const step = rec.steps[0];
    assert.match(step.error, /等待子会话空闲超时（60 分钟）/);
    assert.match(step.error, /另一个长任务/);
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stopping the task while it waits returns promptly without launching the step', async () => {
  const dir = makeTmpDir();
  const runner = makeBusyRunner();
  runner.active = [OTHER_CHILD_RUN];
  const mgr = createAutoTaskManager({
    dataDir: dir,
    runner,
    childSessionManager: makeChildSessionStub(240),
    autoStartTick: false,
    childSessionBusyPollMs: 60_000,
  });
  try {
    const task = childStepTask(mgr);
    const pending = mgr.runNow(task.id);
    for (let i = 0; i < 100 && !mgr.getActiveExecutions()[0]?.waiting_for; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(mgr.getActiveExecutions()[0]?.waiting_for, 'task should be waiting for the child session');
    const t0 = Date.now();
    assert.equal(await mgr.stop(task.id), true);
    const rec = await pending;
    assert.ok(Date.now() - t0 < 5000, 'stop must interrupt the 60s poll sleep');
    assert.equal(runner.starts.length, 0);
    assert.notEqual(rec.status, 'success');
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const busyError = () => Object.assign(new Error('子会话仍在收尾'), { code: 'RESOURCE_BUSY' });

test('a run that is still cleaning up refuses the start; the default policy waits it out, skip does not', async () => {
  const dir = makeTmpDir();
  const runner = makeBusyRunner();
  const start = runner.start.bind(runner);
  let refusals = 1;
  runner.start = async (...args) => {
    if (refusals-- > 0) throw busyError();
    return start(...args);
  };
  const mgr = createAutoTaskManager({
    dataDir: dir, runner, childSessionManager: makeChildSessionStub(240), autoStartTick: false, childSessionBusyPollMs: 5,
  });
  try {
    const rec = await mgr.runNow(childStepTask(mgr).id);
    assert.equal(rec.status, 'success', rec.error);
    assert.equal(runner.starts.length, 1);

    refusals = 1;
    const skipping = childStepTask(mgr, '跳过');
    mgr.update(skipping.id, { conflict_policy: 'skip' });
    assert.equal((await mgr.runNow(skipping.id, { source: 'schedule' })).status, 'skipped');
    assert.equal(runner.starts.length, 1);
  } finally {
    mgr.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('one-shot schedules: "fail" keeps deferring and retrying, an explicit skip does neither', async () => {
  const dir = makeTmpDir();
  const runner = makeBusyRunner();
  const sched = createScheduler({ dataDir: dir, runner, storage: null });
  const add = (flowId, conflict_policy) => sched.schedule({ flowId, delaySec: 300, executionMode: 'child_session', conflict_policy });
  try {
    // The schedule node always sends its default "fail", so it must behave like an unset policy.
    const kept = await add('flow_kept', 'fail');
    const skipped = await add('flow_skipped', 'skip');
    runner.start = async () => { throw busyError(); };
    assert.equal((await sched.runNow(kept.id)).deferred, true);
    assert.equal(sched.get(kept.id).status, 'pending');
    assert.equal(sched.get(kept.id).attempts, undefined);
    assert.equal((await sched.runNow(skipped.id)).skipped, true);

    runner.start = async () => { throw new Error('连接失败'); };
    await sched.runNow(kept.id);
    assert.equal(sched.get(kept.id).attempts, 1);
    const failed = await add('flow_failed', 'skip');
    await sched.runNow(failed.id);
    assert.equal(sched.get(failed.id).status, 'failed');
  } finally {
    sched.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('meo.cursorState() is answered inside the child session in child_session mode', async () => {
  const tmp = makeTmpDir();
  const calls = [];
  const agent = createChildSessionAgentServer({
    host: '127.0.0.1',
    port: 0,
    token: 'cursor_tok',
    watchdogTimeoutMs: 5000,
    handlers: {
      findWindow: async (p) => ({ hwnd: 4242, title: p.title || 'CursorApp', client_x: 0, client_y: 0, client_width: 64, client_height: 48 }),
      windowInfo: async (p) => ({ hwnd: p.hwnd, title: 'CursorApp', client_x: 0, client_y: 0, client_width: 64, client_height: 48 }),
      winhelperCall: async (p) => {
        calls.push([p.cmd, p.params]);
        if (p.cmd === 'cursor_state') return { ok: true, visible: false, locked: true, origin: 'child_session_agent' };
        return { ok: true };
      },
      releaseAll: async () => ({ ok: true, released: [] }),
    },
  });
  try {
    const addr = await agent.start();
    const storage = createStorage(tmp);
    const configStore = createConfigStore(tmp);
    const csMgr = createChildSessionManager({ dataDir: tmp, projectRoot: process.cwd() });
    csMgr.saveConfig({ host: '127.0.0.1', port: addr.port, token: 'cursor_tok' });
    const runner = createRunner({
      storage,
      configStore,
      llm: { providerReady: () => false },
      broadcast() {},
      childSessionManager: csMgr,
    });

    const flow = newFlow({
      name: '子会话光标状态',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: 'CursorApp', hwnd: 0 },
    });
    flow.script = [
      'const s = await meo.cursorState();',
      'meo.setVar("origin", s.origin);',
      'meo.setVar("locked", s.locked);',
    ].join('\n');
    await storage.saveFlow(flow, { snapshot: false });

    const started = await runner.start(flow.id, { dryRun: false, executionMode: 'child_session' });
    const fin = await runner.waitRun(started.run_id);
    assert.equal(fin.status, 'success', fin.error);
    assert.equal(fin.variables.origin, 'child_session_agent', 'cursor state must come from the child session agent, not the host winhelper');
    assert.equal(fin.variables.locked, true);
    assert.ok(calls.some((c) => c[0] === 'cursor_state'));
  } finally {
    await agent.stop().catch(() => {});
    winhelper.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a start rejected by a busy child session does not leak the child-run counter', async () => {
  const tmp = makeTmpDir();
  let active = 0;
  const bridge = {
    ping: async () => ({ connected: true }),
    findWindow: async () => null,
    releaseAll: async () => ({ ok: true }),
  };
  const storage = createStorage(tmp);
  const runner = createRunner({
    storage,
    configStore: createConfigStore(tmp),
    llm: { providerReady: () => false },
    broadcast: () => {},
    childSessionManager: {
      getConfig: () => ({}),
      ping: async () => ({ connected: true }),
      createBridge: () => bridge,
      notifyRunStarted: () => { active += 1; },
      notifyRunFinished: () => { active -= 1; },
    },
  });
  try {
    const flow = newFlow({
      name: '占用子会话',
      mode: 'script',
      supports_child_session: true,
      settings: { execution_mode: 'child_session' },
      script: 'await meo.sleep(0.6);',
    });
    await storage.saveFlow(flow, { snapshot: false });
    const first = await runner.start(flow.id);
    assert.equal(active, 1);
    await assert.rejects(runner.start(flow.id), /子会话内已有任务/);
    assert.equal(active, 1, 'rejected start must not be counted');
    await runner.waitRun(first.run_id);
    assert.equal(active, 0, 'counter must return to zero so the idle policy can fire');
  } finally {
    winhelper.shutdown?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('a non-elevated agent is replaced only when the host is elevated', () => {
  const agentInfo = { elevated: false };
  assert.equal(needsElevatedAgent({ agentInfo, hostElevated: true }), true);
  assert.equal(needsElevatedAgent({ agentInfo, hostElevated: false }), false);
  assert.equal(needsElevatedAgent({ agentInfo, hostElevated: true, elevate: false }), false);
  assert.equal(needsElevatedAgent({ agentInfo: { elevated: true }, hostElevated: true }), false);
  // Agents from an older build, or other platforms, do not report elevation.
  assert.equal(needsElevatedAgent({ agentInfo: {}, hostElevated: true }), false);
  assert.equal(needsElevatedAgent({ agentInfo: { elevated: null }, hostElevated: null }), false);
});

test('agent ping reports whether the agent is elevated', async () => {
  const agent = createChildSessionAgentServer({ port: 0, token: 't' });
  const addr = await agent.start();
  try {
    const res = await fetch(`http://${addr.host}:${addr.port}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
      body: JSON.stringify({ method: 'ping', params: {} }),
    });
    const data = await res.json();
    assert.equal(data.result.elevated, isProcessElevated());
  } finally {
    await agent.stop();
  }
});
