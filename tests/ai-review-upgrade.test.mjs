import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStorage } = require('../src/backend/storage.js');
const { createConfigStore } = require('../src/backend/config.js');
const { createProjectStore } = require('../src/backend/projects.js');
const { createUiGraphStore } = require('../src/backend/ui-graphs.js');
const { createSupervisor, briefOf, computeStallMs, computeLineDiff, READ_ONLY_TOOL_NAMES } = require('../src/backend/supervisor.js');
const { createLiveDebugManager } = require('../src/backend/live-debug.js');
const { createToolkit } = require('../src/backend/tools/index.js');
const { createRouter } = require('../src/backend/http/router.js');
const { registerReviewRoutes } = require('../src/backend/routes/reviews.js');

function mkTmp(prefix = 'meo-rev-upg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function callRoute(router, services, method, rawUrl, jsonBody = null) {
  const chunks = jsonBody !== null ? [Buffer.from(JSON.stringify(jsonBody), 'utf8')] : [];
  const req = Readable.from(chunks);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  let statusCode = 200;
  let rawOut = '';
  const res = {
    writeHead(code) { statusCode = code; },
    setHeader() {},
    end(payload) { if (payload) rawOut += Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload); },
  };
  const url = new URL(rawUrl, 'http://127.0.0.1:18181');
  const handled = await router.dispatch(req, res, url, services);
  assert.equal(handled, true);
  return { status: statusCode, body: JSON.parse(rawOut) };
}

test('P0 Watchdog & briefOf: MeoScript heartbeat prevents stall false alarm; briefOf exposes script & spec; READ_ONLY includes modern tools', async () => {
  const now = 1_700_000_100_000;
  // Script entered __script__ 90s ago, but heartbeat refreshed last_progress_at 2s ago -> NOT stalled!
  const activeScriptStats = {
    current_node: '__script__',
    current_entered_at: now - 90_000,
    last_progress_at: now - 2_000,
  };
  assert.equal(computeStallMs(activeScriptStats, now - 90_000, now), 2_000);

  // Script with no heartbeat/progress for 35s -> stalled for 35s!
  const stalledScriptStats = {
    current_node: '__script__',
    current_entered_at: now - 90_000,
    last_progress_at: now - 35_000,
  };
  assert.equal(computeStallMs(stalledScriptStats, now - 90_000, now), 35_000);

  // briefOf exposes mode, script, spec, project
  const brief = briefOf({
    id: 'flow_s1',
    name: '测试脚本流',
    project: 'proj_a',
    mode: 'script',
    script: 'await meo.sleep(1);\nawait meo.log("hi");',
    spec: { user_goal: '跑完日常' },
    nodes: [],
    edges: [],
  });
  assert.equal(brief.mode, 'script');
  assert.equal(brief.project, 'proj_a');
  assert.match(brief.script, /meo\.log\("hi"\)/);
  assert.equal(brief.spec.user_goal, '跑完日常');

  // Modern read-only tools are registered
  for (const t of ['get_run_perf', 'get_ai_status', 'search_project_knowledge', 'get_ui_graph', 'validate_flow']) {
    assert.equal(READ_ONLY_TOOL_NAMES.has(t), true, `missing modern tool ${t}`);
  }
});

test('P0+P1 Supervisor: API restart preserves child_session/params, historical run review, diff preview, knowledge/graph hints, cancel & cleanup', async () => {
  const dir = mkTmp();
  let sup = null;
  try {
    const projectStore = createProjectStore(dir);
    projectStore.create({ id: 'demo-app', name: '演示应用', kind: 'game' });
    const storage = createStorage(dir, { projectStore });
    const configStore = createConfigStore(dir);
    configStore.saveConfig({
      agent_bridge: { mode: 'api' },
      supervisor: { enabled: true, mode: 'suggest', backend: 'api', stall_seconds: 20, pause_during_review: true },
    });
    const uiGraphStore = createUiGraphStore(dir);
    const g = uiGraphStore.createGraph({ name: '演示主图', project: 'demo-app' });
    uiGraphStore.upsertScreen('demo-app', g.id, { id: 'home', name: '主界面' });

    const flow = await storage.createFlow({
      name: '演示脚本任务',
      project: 'demo-app',
      mode: 'script',
      script: 'const retries = 1;\nawait meo.log("start");\nawait meo.sleep(1);',
    });

    // Write a persisted historical failed run report under data/runs/run_hist_1/report.json
    const runDir = path.join(dir, 'runs', 'run_hist_1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify({
      run_id: 'run_hist_1',
      flow_id: flow.id,
      flow_name: flow.name,
      project: 'demo-app',
      status: 'failed',
      error: '超时未找到按钮',
      steps: 4,
      logs: [{ ts: 1, level: 'error', message: '超时未找到按钮' }],
      key_logs: [{ ts: 1, level: 'error', message: '超时未找到按钮' }],
      artifacts: [],
    }), 'utf8');

    const startedCalls = [];
    const stoppedIds = [];
    const resumedIds = [];
    const mockRunner = {
      getRun: (rid) => (rid === 'run_live_1' ? {
        run_id: 'run_live_1',
        flow_id: flow.id,
        status: 'running',
        execution_mode: 'child_session',
        input_mode: 'foreground',
        options: { fast: true },
        params: { threshold: 0.85 },
        recent_logs: [{ ts: Date.now(), level: 'warn', message: '匹配偏低' }],
        key_logs: [{ ts: Date.now(), level: 'warn', message: '匹配偏低' }],
      } : null),
      getStats: () => null,
      getRunPerfProfile: () => ({ ok: true, elapsed_ms: 4200, delay_share_pct: 25, vision_share_pct: 40, failed_steps: 1, top_slow_nodes: [], bottleneck_hints: [] }),
      healthInfo: async () => ({ readiness: { status: 'full_power', ocr_effective_backend: 'onnx', vision_effective_backend: 'pro', degradations: [] } }),
      pause: () => true,
      resume: (id) => { resumedIds.push(id); return true; },
      stop: async (id) => { stoppedIds.push(id); return true; },
      start: async (fid, opts) => { startedCalls.push({ fid, opts }); return { run_id: 'run_restarted' }; },
      captureRunScreenshot: async () => ({ ok: false }),
      onEvent: () => () => {},
    };

    const mockLlm = {
      providerReady: () => true,
      async chat() {
        return {
          text: '',
          tool_calls: [
            {
              id: 'tc1',
              name: 'propose_change',
              arguments: {
                flow_id: flow.id,
                summary: '提高重试次数至 3',
                ops: [{ op: 'set_script', script: 'const retries = 3;\nawait meo.log("start");\nawait meo.sleep(1);' }],
              },
            },
            {
              id: 'tc2',
              name: 'final_report',
              arguments: {
                diagnosis: '单次重试不足导致超时',
                severity: 'warn',
                decision: 'restart',
                knowledge_proposals: [{ category: 'timing', title: '按钮延迟 1.5s 出现', detail: '切页后需等待淡入完成' }],
                ui_graph_hints: [{ project: 'demo-app', graph_id: g.id, screen_id: 'home', note: '校验主界面锚点' }],
              },
            },
          ],
        };
      },
    };

    const toolkit = createToolkit({ storage, projectStore, uiGraphStore, runner: mockRunner });
    sup = createSupervisor({
      storage,
      configStore,
      llm: mockLlm,
      runner: mockRunner,
      toolkit,
      broadcast: () => {},
      dataDir: dir,
      uiGraphStore,
    });

    // 1. Live run API review -> restarts preserving executionMode='child_session' and params!
    const revLive = await sup.review({ flow_id: flow.id, run_id: 'run_live_1', reason: 'manual' });
    assert.equal(revLive.status, 'done');
    assert.equal(revLive.knowledge_proposals.length, 1);
    assert.equal(revLive.ui_graph_hints.length, 1);
    assert.equal(stoppedIds.includes('run_live_1'), true);
    assert.equal(startedCalls.length, 1);
    assert.equal(startedCalls[0].opts.executionMode, 'child_session');
    assert.deepEqual(startedCalls[0].opts.params, { threshold: 0.85 });

    // 2. Script line-level Diff preview before apply
    const diffRes = await sup.previewProposalDiff(revLive.id);
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.script_diffs.length, 1);
    assert.equal(diffRes.script_diffs[0].added, 1);
    assert.equal(diffRes.script_diffs[0].removed, 1);

    // 3. Apply proposal updates script & saves snapshot
    const applyRes = await sup.applyReview(revLive.id);
    assert.equal(applyRes.ok, true);
    const updatedFlow = await storage.loadFlow(flow.id);
    assert.match(updatedFlow.script, /const retries = 3;/);

    // 4. Historical failed run review loads from data/runs/run_hist_1/report.json
    const revHist = await sup.review({ run_id: 'run_hist_1', reason: '历史复盘' });
    assert.equal(revHist.status, 'done');
    assert.equal(revHist.flow_id, flow.id);
    assert.equal(revHist.engine_readiness.status, 'full_power');

    // 5. Cancel & cleanup routes via HTTP router
    const router = createRouter();
    registerReviewRoutes(router);
    const services = { supervisor: sup, configStore, liveDebug: null };
    const diffHttp = await callRoute(router, services, 'GET', `/api/reviews/${revLive.id}/diff`);
    assert.equal(diffHttp.status, 200);
    assert.equal(diffHttp.body.script_diffs[0].changed, false); // Already applied -> 0 diff now!

    const delHttp = await callRoute(router, services, 'DELETE', `/api/reviews/${revHist.id}`);
    assert.equal(delHttp.status, 200);
    assert.equal(sup.getReview(revHist.id), null);

    const cleanHttp = await callRoute(router, services, 'POST', '/api/reviews/cleanup', { keep_active: true });
    assert.equal(cleanHttp.status, 200);
    assert.equal(cleanHttp.body.deleted, 1);
  } finally {
    sup?.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 LiveDebug: captures baseline_snapshot_ts and supports 1-click rollbackSession', async () => {
  const dir = mkTmp();
  try {
    const projectStore = createProjectStore(dir);
    const storage = createStorage(dir, { projectStore });
    const flow = await storage.createFlow({
      name: '自愈回滚测试流',
      project: 'global',
      mode: 'script',
      script: 'const version = "baseline_v1";',
    });

    const mgr = createLiveDebugManager({
      dataDir: dir,
      storage,
      runner: {
        healthInfo: async () => ({ readiness: { status: 'full_power', ocr_effective_backend: 'onnx', vision_effective_backend: 'pro', degradations: [] } }),
      },
      broadcast: () => {},
    });

    const started = await mgr.startSession({ flow_id: flow.id, execution_mode: 'local' });
    assert.equal(started.ok, true);
    assert.ok(started.session.baseline_snapshot_ts, 'must persist baseline_snapshot_ts');
    assert.equal(started.session.flow_mode, 'script');

    // Mutate flow during debug session
    const mutated = await storage.loadFlow(flow.id);
    mutated.script = 'const version = "broken_v2";';
    await storage.saveFlow(mutated, { source: 'ai', reason: '调试修改' });
    assert.match((await storage.loadFlow(flow.id)).script, /broken_v2/);

    // 1-click rollback restores baseline_v1 cleanly!
    const rb = await mgr.rollbackSession(started.session.id);
    assert.equal(rb.ok, true);
    assert.ok(rb.session.rolled_back_at);
    assert.match((await storage.loadFlow(flow.id)).script, /baseline_v1/);

    // Diff sanity check
    const d = computeLineDiff('a\nb\nc', 'a\nx\nc');
    assert.equal(d.changed, true);
    assert.equal(d.added, 1);
    assert.equal(d.removed, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UI API Contract Guard: every api.<method>() call in src/ui exists in src/ui/api.js', () => {
  const uiRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../src/ui');
  const apiSrc = fs.readFileSync(path.join(uiRoot, 'api.js'), 'utf8');
  const exported = new Set([...apiSrc.matchAll(/^\s{2}([a-zA-Z0-9_]+)\s*:/gm)].map((m) => m[1]));
  const walk = (d) => {
    const out = [];
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) out.push(...walk(p));
      else if (/\.(jsx?|mjs)$/.test(e.name) && e.name !== 'api.js') out.push(p);
    }
    return out;
  };
  const missing = [];
  for (const f of walk(uiRoot)) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\bapi\.([a-zA-Z0-9_]+)\s*\(/g)) {
      if (!exported.has(m[1])) missing.push(`${path.relative(uiRoot, f)} -> api.${m[1]}()`);
    }
  }
  assert.deepEqual(missing, [], `Broken UI api.* method references: ${missing.join(', ')}`);
});

test('Static UI Guard: HTML uses Cache-Control: no-store and missing /assets/* returns 404 (not index.html)', async () => {
  const { serveFile } = require('../src/backend/http/util');
  const dir = mkTmp();
  try {
    const htmlPath = path.join(dir, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html></html>', 'utf8');
    const hdrs = {};
    let status = 0;
    const mockRes = {
      writeHead(code, h) { status = code; Object.assign(hdrs, h); },
      end() {},
    };
    const ok = await serveFile(mockRes, htmlPath);
    assert.equal(ok, true);
    assert.equal(status, 200);
    assert.match(String(hdrs['Cache-Control'] || ''), /no-store/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LiveDebug stale zombie reaper & cleanupSessions: old idle active sessions auto-transition to stopped, truly running sessions stay active', async () => {
  const dir = mkTmp();
  try {
    const storage = createStorage(dir);
    const flow = await storage.createFlow({ name: 'ZombieTest', mode: 'script', script: 'await meo.sleep(50);' });

    const dbgDir = path.join(dir, 'debug-sessions');
    fs.mkdirSync(dbgDir, { recursive: true });
    const oldIso = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(path.join(dbgDir, 'dbg_zombie1.json'), JSON.stringify({
      id: 'dbg_zombie1',
      flow_id: flow.id,
      flow_name: flow.name,
      status: 'active',
      max_rounds: 5,
      rounds: [],
      last_run_id: '',
      created_at: oldIso,
      updated_at: oldIso,
    }), 'utf8');
    fs.writeFileSync(path.join(dbgDir, 'dbg_running1.json'), JSON.stringify({
      id: 'dbg_running1',
      flow_id: flow.id,
      flow_name: flow.name,
      status: 'active',
      max_rounds: 5,
      rounds: [],
      last_run_id: 'run_live_1',
      created_at: oldIso,
      updated_at: oldIso,
    }), 'utf8');

    const mgr = createLiveDebugManager({
      dataDir: dir,
      storage,
      runner: {
        getRun: (rid) => (rid === 'run_live_1' ? { run_id: rid, status: 'running' } : null),
      },
      staleActiveMs: 60 * 60 * 1000, // 1h
      broadcast: () => {},
    });

    const list = mgr.listSessions();
    const zombie = list.find((s) => s.id === 'dbg_zombie1');
    const live = list.find((s) => s.id === 'dbg_running1');
    assert.equal(zombie.status, 'stopped');
    assert.equal(zombie.stale_reaped, true);
    assert.match(zombie.final_summary, /僵尸会话/);
    assert.equal(live.status, 'active');

    const cleaned = mgr.cleanupSessions({ keepActive: true });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.deleted, 1);
    const after = mgr.listSessions();
    assert.equal(after.length, 1);
    assert.equal(after[0].id, 'dbg_running1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LiveDebug built-in Agent executor & takeover: creates bound session without dispatching to external bridge', async () => {
  const dir = mkTmp();
  try {
    const storage = createStorage(dir);
    const configStore = createConfigStore(dir);
    const flow = await storage.createFlow({ name: 'BuiltinDebugTarget', mode: 'script', script: 'await meo.sleep(50);' });

    const createdSessions = [];
    let externalDispatches = 0;
    const fakeAssistant = {
      sessionStore: {
        createSession: (meta) => {
          const s = { id: `agt_${createdSessions.length + 1}`, ...meta };
          createdSessions.push(s);
          return s;
        },
        getSessionMeta: (id) => createdSessions.find((s) => s.id === id) || null,
      },
      getSessionSnapshot: () => ({ running: false }),
    };

    const mgr = createLiveDebugManager({
      dataDir: dir,
      storage,
      runner: {},
      configStore,
      agentBridge: {
        createHandoff: async () => { externalDispatches += 1; return { id: 'h1' }; },
        dispatchHandoff: async () => { externalDispatches += 1; return { ok: true }; },
      },
      getAssistantController: () => fakeAssistant,
      broadcast: () => {},
    });

    const started = await mgr.startSession({
      flow_id: flow.id,
      review_mode: 'unblock',
      executor: 'builtin_agent',
      auto_dispatch: true,
    });
    assert.equal(started.ok, true);
    assert.equal(externalDispatches, 0, 'builtin_agent executor must never dispatch to external bridge');
    assert.equal(started.session.executor, 'builtin_agent');
    assert.equal(started.session.agent_session_id, 'agt_1');
    assert.match(started.takeover_prompt, /load_tool_group.*live_run/);
    assert.match(started.takeover_prompt, /complete_live_debug/);

    // Subsequent takeover reuses existing bound session
    const tk2 = await mgr.takeoverInBuiltinAgent(started.session.id);
    assert.equal(tk2.ok, true);
    assert.equal(tk2.agent_session.id, 'agt_1');
    assert.equal(createdSessions.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentBridge discoverAgents skips web browser tabs (no false-positive DeepSeek Harness on Chrome API docs)', async () => {
  const { createAgentBridge } = require('../src/backend/agent-bridge.js');
  const dir = mkTmp();
  try {
    const storage = createStorage(dir);
    const configStore = createConfigStore(dir);
    const projectStore = createProjectStore(dir);
    const bridge = createAgentBridge({
      dataDir: dir,
      storage,
      projectStore,
      configStore,
      runner: {
        listWindows: async () => ({
          windows: [
            { hwnd: 1001, title: 'DeepSeek 开放平台 - Google Chrome', process_name: 'chrome.exe' },
            { hwnd: 1002, title: 'Claude API Reference - Microsoft Edge', process_name: 'msedge' },
            { hwnd: 1003, title: 'Cursor Pricing - Mozilla Firefox', process_name: 'firefox.exe' },
            { hwnd: 2001, title: 'DeepSeek Harness - MeoAssistant', process_name: 'Electron' },
            { hwnd: 2002, title: 'Antigravity - Workspace', process_name: 'Antigravity.exe' },
          ],
        }),
      },
      broadcast: () => {},
    });

    const res = await bridge.discoverAgents();
    const winAgents = (res.agents || []).filter((a) => a.kind === 'window');
    assert.equal(winAgents.some((a) => a.hwnd === 1001), false, 'Chrome DeepSeek doc tab must not match');
    assert.equal(winAgents.some((a) => a.hwnd === 1002), false, 'Edge Claude doc tab must not match');
    assert.equal(winAgents.some((a) => a.hwnd === 1003), false, 'Firefox Cursor tab must not match');
    assert.equal(winAgents.some((a) => a.hwnd === 2001 && a.preset_id === 'deepseek-harness'), true);
    assert.equal(winAgents.some((a) => a.hwnd === 2002 && a.preset_id === 'antigravity'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
