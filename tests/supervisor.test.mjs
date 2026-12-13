import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createProjectStore } = require('../src/backend/projects');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createToolkit } = require('../src/backend/tools');
const { createSupervisor } = require('../src/backend/supervisor');

function makeFakeLlm(targetNodeId) {
  let step = 0;
  return {
    providerReady: () => true,
    async chat() {
      step += 1;
      if (step % 2 === 1) {
        return {
          text: '检测到延时过短，建议调整为 2 秒。',
          tool_calls: [{
            id: `tc_${step}`,
            name: 'propose_change',
            arguments: {
              summary: '将节点延时调整为 2 秒',
              ops: [{ op: 'update_node', node_id: targetNodeId, values: { seconds: 2 } }],
            },
          }],
        };
      }
      return {
        text: '',
        tool_calls: [{
          id: `tc_${step}`,
          name: 'final_report',
          arguments: {
            diagnosis: '节点超时导致卡顿，已提出延时优化建议。',
            severity: 'warn',
            decision: 'continue',
          },
        }],
      };
    },
  };
}

test('Supervisor: stall trigger, suggest mode + manual apply with history snapshot, and auto mode', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-sup-'));
  let sup = null;
  try {
    const projectStore = createProjectStore(tmpDir);
    const storage = createStorage(tmpDir, { projectStore });
    const configStore = createConfigStore(tmpDir);
    configStore.saveConfig({
      providers: [{ id: 'p1', name: 'Fake', kind: 'openai', base_url: 'http://fake', api_key: 'sk-1', model: 'm1' }],
      active_provider: 'p1',
      supervisor: { enabled: true, mode: 'suggest', stall_seconds: 10, cooldown_seconds: 5, pause_during_review: true },
    });

    const flow = await storage.createFlow({ name: '监督测试流', project: 'global' });
    const delayNode = { id: 'n_delay', type: 'control.delay', x: 320, y: 180, title: '等待', values: { seconds: 1 } };
    flow.nodes.push(delayNode);
    flow.edges.push({ id: 'e1', source: flow.nodes[0].id, sourceHandle: 'out', target: 'n_delay', targetHandle: 'in' });
    await storage.saveFlow(flow);

    let paused = false;
    let resumed = false;
    const fakeRunSummary = {
      run_id: 'run_stuck_1',
      flow_id: flow.id,
      flow_name: flow.name,
      status: 'running',
      dry_run: true,
      started_at: Date.now() - 30000,
      steps: 1,
      variables: {},
      options: {},
    };
    const fakeStats = {
      nodes: {},
      steps_per_sec: 0,
      captures: 0,
      capture_avg_ms: 0,
      last_progress_at: Date.now() - 25000,
      var_changed_at: {},
      trail: [],
      current_node: 'n_delay',
      current_title: '等待',
      current_entered_at: Date.now() - 25000,
      current_exec_flow_id: flow.id,
      last_window_title: '',
      error_timestamps: [],
    };
    const fakeRunner = {
      activeSummary: () => fakeRunSummary,
      getStats: () => fakeStats,
      getRun: () => ({ ...fakeRunSummary, stats: fakeStats, history: [] }),
      pause: () => { paused = true; return true; },
      resume: () => { resumed = true; return true; },
      stop: async () => true,
      start: async () => ({ run_id: 'run_2' }),
      captureScreenshot: async () => ({ ok: false, error: 'headless' }),
      onEvent: () => () => {},
    };

    const fakeLlm = makeFakeLlm('n_delay');
    const broadcasts = [];
    const toolkit = createToolkit({
      storage, projectStore, runner: fakeRunner, configStore, llm: fakeLlm,
      broadcast: (e) => broadcasts.push(e),
      getSupervisor: () => sup,
    });
    sup = createSupervisor({
      storage, configStore, llm: fakeLlm, runner: fakeRunner, toolkit,
      broadcast: (e) => broadcasts.push(e),
      dataDir: tmpDir,
    });

    // 1. Stall trigger in suggest mode -> stores proposal without applying
    const rev1 = await sup.checkNow();
    assert.ok(rev1, 'watchdog should trigger review on stall');
    assert.equal(rev1.status, 'done');
    assert.equal(rev1.reason, 'stall');
    assert.equal(rev1.applied, false);
    assert.equal(rev1.proposal.ops.length, 1);
    assert.equal(paused, true);
    assert.equal(resumed, true);
    assert.ok(broadcasts.some((b) => b.type === 'review_updated'));

    // Flow is still unchanged (seconds === 1)
    const beforeApply = await storage.loadFlow(flow.id);
    assert.equal(beforeApply.nodes.find((n) => n.id === 'n_delay').values.seconds, 1);

    // 2. Apply review -> modifies node and creates history snapshot
    const applyRes = await sup.applyReview(rev1.id);
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.review.applied, true);
    const afterApply = await storage.loadFlow(flow.id);
    assert.equal(afterApply.nodes.find((n) => n.id === 'n_delay').values.seconds, 2);
    const hist = await storage.listHistory(flow.id);
    assert.ok(hist.length >= 1, 'applying supervisor review must create a history snapshot');

    // 3. Auto mode -> applies immediately
    await storage.saveFlow({ ...afterApply, supervisor: { mode: 'auto' } });
    // Reset value back to 1 first
    const resetFlow = await storage.loadFlow(flow.id);
    resetFlow.nodes.find((n) => n.id === 'n_delay').values.seconds = 1;
    await storage.saveFlow(resetFlow);

    const rev2 = await sup.review({ run_id: 'run_stuck_1', flow_id: flow.id, reason: 'manual', source: 'manual' });
    assert.equal(rev2.status, 'done');
    assert.equal(rev2.applied, true);
    const afterAuto = await storage.loadFlow(flow.id);
    assert.equal(afterAuto.nodes.find((n) => n.id === 'n_delay').values.seconds, 2);
  } finally {
    sup?.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
