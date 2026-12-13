import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { startBackendServer } = require('../src/backend/server');

function createMcpClient(dataDir) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'bin/mcp-server.js'), '--data-dir', dataDir], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, MEO_ASSISTANT_API: '', MEO_API_TOKEN: '' },
  });

  let buf = '';
  let seq = 0;
  const pending = new Map();

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const item = pending.get(msg.id);
      if (!item) continue;
      pending.delete(msg.id);
      clearTimeout(item.timer);
      if (msg.error) item.reject(new Error(msg.error.message || 'MCP error'));
      else item.resolve(msg.result);
    }
  });

  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`MCP timeout on ${method}`));
    }, 20000);
    pending.set(id, { resolve, reject, timer });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
    return { raw: res, data: JSON.parse(txt) };
  };

  return {
    rpc,
    callTool,
    close: () => { try { proc.kill(); } catch { /* ignore */ } },
  };
}

test('GAP-32 Autonomous Live Debug Loop: watch_run catches Bug #1 (stall) -> fix -> re-run catches Bug #2 (failure) -> fix -> Round 3 verified', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-livedbg-'));
  const token = crypto.randomBytes(16).toString('hex');
  const srv = await startBackendServer({ port: 0, dataDir: tmpDir, authToken: token });
  const mcp = createMcpClient(tmpDir);

  try {
    // 0. Discover live-debug prompt & guide via MCP
    const pGet = await mcp.rpc('prompts/get', {
      name: 'live-debug-flow',
      arguments: { flow_id: 'flow_demo', execution_mode: 'child_session', max_rounds: 5 },
    });
    assert.match(pGet.messages[0].content.text, /watch_run/);
    assert.match(pGet.messages[0].content.text, /record_debug_round/);

    const { data: guide } = await mcp.callTool('get_engine_guide', { topic: 'live_debug' });
    assert.equal(guide.ok, true);
    assert.match(guide.section.content, /watch_run/);

    // 1. Build a 2-Bug Flow:
    //    Bug #1: stage1_wait stalls for 15s (triggers stall_seconds=1 -> auto-pause!)
    //    Bug #2: stage2_check expects stage2_ready == true (initial false -> fails at end_fail!)
    const { data: built } = await mcp.callTool('build_flow', {
      name: '双Bug实机盯屏自愈测试流',
      window_title: 'DemoWindow',
      reference_width: 1920,
      reference_height: 1080,
      variables: [{ name: 'stage2_ready', type: 'boolean', initial: false }],
      nodes: [
        { ref: 'start', type: 'control.start' },
        { ref: 'stage1_wait', type: 'control.delay', title: '阶段1卡顿等待', values: { seconds: 15 } },
        { ref: 'stage2_check', type: 'control.branch', title: '阶段2状态检查', values: { condition: '=vars.stage2_ready == true' } },
        { ref: 'end_ok', type: 'control.end', title: '成功结束', values: { status: 'success' } },
        { ref: 'end_fail', type: 'control.end', title: '阶段2失败', values: { status: 'failed' } },
      ],
      edges: [
        ['start.out', 'stage1_wait.in'],
        ['stage1_wait.then', 'stage2_check.in'],
        ['stage2_check.true', 'end_ok.in'],
        ['stage2_check.false', 'end_fail.in'],
      ],
    });
    assert.equal(built.ok, true);
    const flowId = built.flow_id;
    const waitNodeId = built.refs.stage1_wait;

    // 2. Start Live Debug Session (auto-creates pre-debug baseline snapshot)
    const { data: dbgStart } = await mcp.callTool('start_live_debug', {
      flow_id: flowId,
      goal: '自动实机盯屏修复所有卡顿与失败点，直到完整跑通',
      execution_mode: 'local',
      max_rounds: 5,
      stall_seconds: 1,
    });
    assert.equal(dbgStart.ok, true);
    const sessionId = dbgStart.session.id;
    assert.equal(dbgStart.session.status, 'active');

    // ── ROUND 1: Run -> watch_run detects STALL on stage1_wait & auto-pauses ──
    const { data: r1 } = await mcp.callTool('run_flow', { flow_id: flowId, dry_run: false });
    assert.equal(r1.ok, true);

    const { data: w1 } = await mcp.callTool('watch_run', {
      run_id: r1.run_id,
      timeout_sec: 8,
      stall_seconds: 1,
      pause_on_issue: true,
      include_screenshot: false,
    });
    assert.equal(w1.ok, true);
    assert.equal(w1.event, 'stalled');
    assert.equal(w1.status, 'paused');
    assert.equal(w1.current_node, waitNodeId);

    // Fix Bug #1 via apply_ops, stop paused run, record Round 1
    const { data: fix1 } = await mcp.callTool('apply_ops', {
      flow_id: flowId,
      reason: '实机第1轮修复：缩短 stage1_wait 阻塞等待',
      ops: [{ op: 'update_node', node_id: waitNodeId, values: { seconds: 0.05 } }],
    });
    assert.equal(fix1.ok, true);
    assert.equal(fix1.validation.ok, true);

    await mcp.callTool('stop_run', { run_id: r1.run_id });
    const { data: rec1 } = await mcp.callTool('record_debug_round', {
      session_id: sessionId,
      run_id: r1.run_id,
      outcome: 'fixed',
      root_cause_node: waitNodeId,
      diagnosis: 'stage1_wait 阻塞 15s 触发卡死',
      fix_summary: '将等待时长修正为 0.05s',
      touched_flows: [flowId],
    });
    assert.equal(rec1.ok, true);
    assert.equal(rec1.round.round, 1);
    assert.equal(rec1.rounds_remaining, 4);

    // ── ROUND 2: Re-run passes Stage 1, watch_run catches Bug #2 failure at Stage 2 ──
    const { data: r2 } = await mcp.callTool('run_flow', { flow_id: flowId, dry_run: false });
    assert.equal(r2.ok, true);

    const { data: w2 } = await mcp.callTool('watch_run', {
      run_id: r2.run_id,
      timeout_sec: 8,
      stall_seconds: 3,
      include_screenshot: false,
    });
    assert.equal(w2.ok, true);
    assert.equal(w2.event, 'finished');
    assert.equal(w2.status, 'failed');
    assert.ok(w2.recent_trail.some((t) => t.node_id === waitNodeId));

    // Fix Bug #2 via apply_ops, record Round 2
    const { data: fix2 } = await mcp.callTool('apply_ops', {
      flow_id: flowId,
      reason: '实机第2轮修复：修正 stage2_ready 初始状态',
      ops: [{ op: 'set_variable', name: 'stage2_ready', var_type: 'boolean', initial: true }],
    });
    assert.equal(fix2.ok, true);
    assert.equal(fix2.validation.ok, true);

    const { data: rec2 } = await mcp.callTool('record_debug_round', {
      session_id: sessionId,
      run_id: r2.run_id,
      outcome: 'fixed',
      root_cause_node: built.refs.stage2_check,
      diagnosis: '阶段2条件变量 stage2_ready 未置为 true 导致走入失败出口',
      fix_summary: '修正 stage2_ready 为 true',
      touched_flows: [flowId],
    });
    assert.equal(rec2.ok, true);
    assert.equal(rec2.round.round, 2);

    // ── ROUND 3: Final Re-run -> watch_run reports SUCCESS -> verified! ──
    const { data: r3 } = await mcp.callTool('run_flow', { flow_id: flowId, dry_run: false });
    assert.equal(r3.ok, true);

    const { data: w3 } = await mcp.callTool('watch_run', {
      run_id: r3.run_id,
      timeout_sec: 8,
      stall_seconds: 3,
      include_screenshot: false,
    });
    assert.equal(w3.ok, true);
    assert.equal(w3.event, 'finished');
    assert.equal(w3.status, 'success');

    const { data: rec3 } = await mcp.callTool('record_debug_round', {
      session_id: sessionId,
      run_id: r3.run_id,
      outcome: 'verified',
      diagnosis: '全部节点连续跑通，无卡死无报错',
    });
    assert.equal(rec3.ok, true);
    assert.equal(rec3.session.status, 'verified');

    const { data: done } = await mcp.callTool('complete_live_debug', {
      session_id: sessionId,
      status: 'verified',
      summary: '共 3 轮完成实机自愈：修复了阶段1卡顿与阶段2条件失败，第3轮全流程跑通。',
      final_run_id: r3.run_id,
    });
    assert.equal(done.ok, true);
    assert.equal(done.session.status, 'verified');
    assert.equal(done.session.rounds.length, 3);

    // Verify REST API exposes the verified session cleanly to the UI
    const restResp = await fetch(`${srv.baseUrl}/api/live-debug/sessions?flow_id=${encodeURIComponent(flowId)}`, {
      headers: { 'X-Meo-Token': token },
    });
    assert.equal(restResp.status, 200);
    const restJson = await restResp.json();
    assert.equal(restJson.sessions.length, 1);
    assert.equal(restJson.sessions[0].status, 'verified');
    assert.equal(restJson.sessions[0].rounds.length, 3);
  } finally {
    mcp.close();
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
