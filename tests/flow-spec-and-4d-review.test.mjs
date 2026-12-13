import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startBackendServer } = require('../src/backend/server');
const { normalizeFlowSpec, hasFlowSpec } = require('../src/shared/flow');

function makeTmpDir(prefix = 'meo-gap33-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function httpJson(baseUrl, token, method, route, body) {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-Meo-Token': token,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

test('GAP-33: Flow Spec normalization, set_flow_spec MCP/REST, and validation lint', async () => {
  const dir = makeTmpDir();
  const token = crypto.randomBytes(16).toString('hex');
  const srv = await startBackendServer({ dataDir: dir, port: 0, host: '127.0.0.1', authToken: token });
  try {
    const baseUrl = srv.baseUrl;

    // 1. Normalization handles string lists & invalid priority filtering
    const sp = normalizeFlowSpec({
      user_goal: '自动批量处理任务列表',
      non_negotiables: '1. 严禁重复提交\n2. 严禁删除原始数据',
      priorities: ['speed', 'accuracy', 'invalid_prio'],
      target_cycle_sec: 12.5,
      acceptance_criteria: ['单轮耗时 <= 12.5s', '无重复提交'],
    });
    assert.equal(sp.user_goal, '自动批量处理任务列表');
    assert.deepEqual(sp.non_negotiables, ['严禁重复提交', '严禁删除原始数据']);
    assert.deepEqual(sp.priorities, ['speed', 'accuracy']);
    assert.equal(sp.target_cycle_sec, 12.5);
    assert.equal(hasFlowSpec(sp), true);

    // 2. Create a valid main flow without spec -> validation emits friendly info hint
    const c1 = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'create_flow',
      args: { name: '无契约主流程', kind: 'main', mode: 'script', script: 'return { port: "then" };' },
    });
    assert.equal(c1.status, 200);
    assert.equal(c1.data.ok, true);
    const fid = c1.data.flow_id;

    const vBefore = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'validate_flow',
      args: { flow_id: fid },
    });
    assert.equal(vBefore.data.valid, true);
    assert.ok((vBefore.data.issues || []).some((i) => i.level === 'info' && i.message.includes('需求契约')));

    // 3. Populate spec via set_flow_spec MCP tool -> info hint disappears
    const setRes = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'set_flow_spec',
      args: {
        flow_id: fid,
        user_goal: '快速遍历表单并提交结果',
        non_negotiables: ['严禁跳过校验步骤'],
        priorities: ['accuracy', 'speed'],
        target_cycle_sec: 10,
        acceptance_criteria: ['全部条目提交成功', '单轮耗时 <= 10s'],
      },
    });
    assert.equal(setRes.status, 200);
    assert.equal(setRes.data.ok, true);
    assert.equal(setRes.data.spec.target_cycle_sec, 10);
    assert.ok(!(setRes.data.validation.issues || []).some((i) => i.message.includes('需求契约')));

    // 4. REST PUT /api/flows/:id/spec also works cleanly
    const restRes = await httpJson(baseUrl, token, 'PUT', `/api/flows/${fid}/spec`, {
      spec: {
        user_goal: '更新后的业务目标',
        non_negotiables: ['红线 A'],
        priorities: ['speed'],
        target_cycle_sec: 8,
        acceptance_criteria: ['标准 A'],
      },
    });
    assert.equal(restRes.status, 200);
    assert.equal(restRes.data.spec.user_goal, '更新后的业务目标');
    assert.equal(restRes.data.spec.target_cycle_sec, 8);
  } finally {
    await srv.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GAP-33: Runtime perf profiler (get_run_perf + watch_run.perf_summary) & 3-mode 4D Live Debug speedup loop', async () => {
  const dir = makeTmpDir();
  const token = crypto.randomBytes(16).toString('hex');
  const srv = await startBackendServer({ dataDir: dir, port: 0, host: '127.0.0.1', authToken: token });
  try {
    const baseUrl = srv.baseUrl;

    // 1. Build a flow with a deliberately slow delay (350ms) and a Flow Spec prioritizing speed
    const built = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'build_flow',
      args: {
        name: '性能待优化测试流程',
        kind: 'main',
        spec: {
          user_goal: '完成数据准备并极速收尾',
          non_negotiables: ['不得跳过初始化变量步骤'],
          priorities: ['speed', 'accuracy'],
          target_cycle_sec: 0.2,
          acceptance_criteria: ['变量 done=true', '单次耗时显著下降'],
        },
        nodes: [
          { ref: 'start', type: 'control.start' },
          { ref: 'init', type: 'control.set_var', title: '初始化标记', values: { name: 'done', value: 'true' } },
          { ref: 'slow_wait', type: 'control.delay', title: '冗余固定等待', values: { seconds: 0.35 } },
          { ref: 'end', type: 'control.end', title: '完成', values: { status: 'success' } },
        ],
        edges: [
          ['start.out', 'init.in'],
          ['init.then', 'slow_wait.in'],
          ['slow_wait.then', 'end.in'],
        ],
      },
    });
    assert.equal(built.data.ok, true);
    const fid = built.data.flow_id;
    const slowNodeId = built.data.refs.slow_wait;

    // 2. Verify all 3 review modes generate tailored briefs & preserve Flow Spec via REST API
    const dbgFull = (await httpJson(baseUrl, token, 'POST', '/api/live-debug/sessions', {
      flow_id: fid,
      review_mode: 'full',
      auto_dispatch: true,
      delivery: 'clipboard_mcp',
    })).data;
    assert.equal(dbgFull.ok, true);
    assert.equal(dbgFull.session.review_mode, 'full');
    assert.equal(dbgFull.session.spec_missing, false);
    const fullBrief = fs.readFileSync(dbgFull.session.brief_path, 'utf8');
    assert.ok(fullBrief.includes('全面四维实机验收'));
    assert.ok(fullBrief.includes('完成数据准备并极速收尾'));
    assert.ok(fullBrief.includes('不得跳过初始化变量步骤'));
    assert.ok(fullBrief.includes('维度 3：实机性能与速度画像'));

    const dbgUnblock = (await httpJson(baseUrl, token, 'POST', '/api/live-debug/sessions', {
      flow_id: fid,
      review_mode: 'unblock',
      auto_dispatch: true,
      delivery: 'clipboard_mcp',
    })).data;
    const unblockBrief = fs.readFileSync(dbgUnblock.session.brief_path, 'utf8');
    assert.ok(unblockBrief.includes('极速修通模式'));
    assert.ok(unblockBrief.includes('不得跳过初始化变量步骤')); // non_negotiables still enforced!

    const dbgSpeed = (await httpJson(baseUrl, token, 'POST', '/api/live-debug/sessions', {
      flow_id: fid,
      review_mode: 'speed',
      auto_dispatch: true,
      delivery: 'clipboard_mcp',
    })).data;
    const speedBrief = fs.readFileSync(dbgSpeed.session.brief_path, 'utf8');
    assert.ok(speedBrief.includes('专项提速优化模式'));

    // 3. Round 1 (baseline slow run): run_flow -> watch_run -> get_run_perf
    const r1 = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'run_flow',
      args: { flow_id: fid, dry_run: false, execution_mode: 'local' },
    });
    assert.equal(r1.data.ok, true);
    const w1 = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'watch_run',
      args: { run_id: r1.data.run_id, timeout_sec: 5, include_screenshot: false },
    });
    assert.equal(w1.data.ok, true);
    assert.equal(w1.data.event, 'finished');
    assert.ok(w1.data.perf_summary, 'watch_run must attach perf_summary');
    assert.ok(w1.data.perf_summary.delay_share_pct >= 50, `expected delay_share_pct >= 50, got ${w1.data.perf_summary.delay_share_pct}`);

    const perf1 = await httpJson(baseUrl, token, 'GET', `/api/runs/${r1.data.run_id}/perf`);
    assert.equal(perf1.status, 200);
    assert.equal(perf1.data.ok, true);
    assert.equal(perf1.data.top_slow_nodes[0].node_id, slowNodeId);
    assert.ok(perf1.data.bottleneck_hints.some((h) => h.includes('固定延时')));

    // Record Round 1 speed optimization
    const rec1 = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'record_debug_round',
      args: {
        session_id: dbgSpeed.session.id,
        run_id: r1.data.run_id,
        outcome: 'fixed',
        category: 'speed_opt',
        root_cause_node: slowNodeId,
        diagnosis: '固定延时占比过高',
        fix_summary: '将 0.35s 固定延时压缩至 0.03s',
        touched_flows: [fid],
      },
    });
    assert.equal(rec1.data.ok, true);
    assert.equal(rec1.data.round.category, 'speed_opt');
    assert.ok(rec1.data.session.baseline_perf);

    // 4. Optimize delay from 0.35s -> 0.03s and re-run Round 2
    const optRes = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'apply_ops',
      args: {
        flow_id: fid,
        ops: [{ op: 'update_node', node_id: slowNodeId, values: { seconds: 0.03 } }],
      },
    });
    assert.equal(optRes.data.ok, true);

    const r2 = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'run_flow',
      args: { flow_id: fid, dry_run: false, execution_mode: 'local' },
    });
    const w2 = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'watch_run',
      args: { run_id: r2.data.run_id, timeout_sec: 5, include_screenshot: false },
    });
    assert.equal(w2.data.event, 'finished');
    assert.ok(w2.data.elapsed_ms < w1.data.elapsed_ms, `expected speedup: ${w2.data.elapsed_ms} < ${w1.data.elapsed_ms}`);

    // Complete Live Debug with 4D results & criteria_checks
    const done = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'complete_live_debug',
      args: {
        session_id: dbgSpeed.session.id,
        status: 'verified',
        final_run_id: r2.data.run_id,
        summary: '压缩冗余等待后提速明显且守住红线',
        dimension_results: {
          intent_alignment: { status: 'pass', note: '保留初始化标记，符合契约' },
          live_correctness: { status: 'pass', note: '实机运行通过' },
          performance: { status: 'pass', note: '延时从 350ms 降至 30ms' },
          robustness: { status: 'pass', note: '无脆弱硬编码' },
        },
        criteria_checks: [
          { criterion: '变量 done=true', passed: true, evidence: 'variables.done === true' },
          { criterion: '单次耗时显著下降', passed: true, evidence: `${w1.data.elapsed_ms}ms -> ${w2.data.elapsed_ms}ms` },
        ],
      },
    });
    assert.equal(done.data.ok, true);
    assert.equal(done.data.session.status, 'verified');
    assert.ok(done.data.session.perf_comparison.speedup_pct > 20, `expected speedup > 20%, got ${done.data.session.perf_comparison.speedup_pct}`);
    assert.equal(done.data.session.dimension_results.performance.status, 'pass');
    assert.equal(done.data.session.criteria_checks.length, 2);

    // 5. Verify spec_missing triggers anti-guess protocol on a flow without spec
    const noSpecFlow = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'create_flow',
      args: { name: '旧流程无契约', kind: 'main' },
    });
    const dbgMissing = (await httpJson(baseUrl, token, 'POST', '/api/live-debug/sessions', {
      flow_id: noSpecFlow.data.flow_id,
      review_mode: 'full',
      auto_dispatch: true,
      delivery: 'clipboard_mcp',
    })).data;
    assert.equal(dbgMissing.session.spec_missing, true);
    const missingBrief = fs.readFileSync(dbgMissing.session.brief_path, 'utf8');
    assert.ok(missingBrief.includes('防瞎猜原则'));
    assert.ok(missingBrief.includes('set_flow_spec'));
  } finally {
    await srv.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GAP-34: Project-level target environment knowledge base CRUD, deduplication & auto-injection across briefs', async () => {
  const dir = makeTmpDir('meo-gap34-');
  const token = crypto.randomBytes(16).toString('hex');
  const srv = await startBackendServer({ dataDir: dir, port: 0, host: '127.0.0.1', authToken: token });
  try {
    const baseUrl = srv.baseUrl;

    // 1. Create a demo project
    const projRes = await httpJson(baseUrl, token, 'POST', '/api/projects', {
      name: 'Demo3DApp',
      kind: 'app',
      window_title: 'Demo3DApp',
    });
    assert.equal(projRes.status, 200);
    const pid = projRes.data.project.id;

    // 2. Upsert two mechanics via MCP + REST (and test title-based deduplication)
    const up1 = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'upsert_project_knowledge',
      args: {
        project_id: pid,
        category: 'controls',
        title: '长按前进键触发自动巡航',
        detail: '持续按住前进键超过 2 秒后，松开按键仍会保持向前移动；急停或避障时不能假设松键即停。',
        source: 'user',
      },
    });
    assert.equal(up1.data.ok, true);
    assert.equal(up1.data.count, 1);
    const knId = up1.data.item.id;

    // Upserting same title updates in place instead of duplicating
    const upDup = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'upsert_project_knowledge',
      args: {
        project_id: pid,
        category: 'controls',
        title: '长按前进键触发自动巡航',
        detail: '持续按住前进键后松开仍会继续前进；需要反方向轻点或显式取消巡航。',
        source: 'live_debug',
      },
    });
    assert.equal(upDup.data.count, 1);
    assert.equal(upDup.data.item.id, knId);
    assert.ok(upDup.data.item.detail.includes('显式取消巡航'));

    // Add a second mechanic via REST
    const up2 = await httpJson(baseUrl, token, 'POST', `/api/projects/${pid}/knowledge`, {
      category: 'ui_quirks',
      title: '内嵌边栏随 DPI 偏移',
      detail: '100% DPI 与 125% DPI 下主内容区域存在约 10px 偏移，应使用区域色比或 OCR 替代窄容差单像素。',
    });
    assert.equal(up2.status, 200);
    assert.equal(up2.data.knowledge.length, 2);

    // 3. Create a flow in that project and start a live-debug session -> verify brief.md + manifest.json auto-inject project.knowledge
    const fRes = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'create_flow',
      args: { name: '导航巡航测试', project: pid, kind: 'main', mode: 'script', script: 'return { port: "then" };' },
    });
    const fid = fRes.data.flow_id;

    const dbgRes = await httpJson(baseUrl, token, 'POST', '/api/live-debug/sessions', {
      flow_id: fid,
      review_mode: 'full',
      auto_dispatch: true,
      delivery: 'clipboard_mcp',
    });
    assert.equal(dbgRes.status, 200);
    const brief = fs.readFileSync(dbgRes.data.session.brief_path, 'utf8');
    assert.ok(brief.includes('目标应用/环境已知机制'));
    assert.ok(brief.includes('长按前进键触发自动巡航'));
    assert.ok(brief.includes('显式取消巡航'));
    assert.ok(brief.includes('内嵌边栏随 DPI 偏移'));
    assert.ok(brief.includes('连卡 2 轮主动请教机制'));
    assert.ok(brief.includes('upsert_project_knowledge'));

    // 4. Verify list_project_knowledge with category filter & delete_project_knowledge
    const listControls = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'list_project_knowledge',
      args: { project_id: pid, category: 'controls' },
    });
    assert.equal(listControls.data.count, 1);

    const delRes = await httpJson(baseUrl, token, 'POST', '/api/tools/execute', {
      name: 'delete_project_knowledge',
      args: { project_id: pid, item_id: knId },
    });
    assert.equal(delRes.data.deleted, true);
    assert.equal(delRes.data.count, 1);
  } finally {
    await srv.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
