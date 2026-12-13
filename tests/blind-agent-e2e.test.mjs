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
const { nodeTypes } = require('../src/shared/nodes');

function createMcpClient(dataDir) {
  const proc = spawn(process.execPath, [path.join(ROOT, 'bin/mcp-server.js'), '--data-dir', dataDir], {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MEO_ASSISTANT_API: '',
      MEO_API_TOKEN: '',
    },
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
    }, 15000);
    pending.set(id, { resolve, reject, timer });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const callTool = async (name, args = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
    return { raw: res, data: JSON.parse(txt) };
  };

  const close = () => {
    try { proc.kill(); } catch { /* ignore */ }
  };

  return { rpc, callTool, close };
}

test('Blind Low-Intelligence Agent E2E: auto-auth MCP discovery -> weak-Agent mistakes -> validator self-correction -> dry-run success', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-blind-agent-'));
  const secretToken = crypto.randomBytes(16).toString('hex');
  const srv = await startBackendServer({ port: 0, dataDir: tmpDir, authToken: secretToken });
  const mcp = createMcpClient(tmpDir);

  try {
    // 1. MCP Initialize + Capabilities + Instructions
    const init = await mcp.rpc('initialize', { protocolVersion: '2024-11-05' });
    assert.ok(init.capabilities.resources);
    assert.ok(init.capabilities.prompts);
    assert.match(init.instructions, /get_engine_guide/);
    assert.match(init.instructions, /search_sdk/);
    assert.match(init.instructions, /withSession/);
    assert.match(init.instructions, /reference_width/);
    assert.match(init.instructions, /probe_action_effect/);
    assert.match(init.instructions, /start_demo_recording/);
    assert.match(init.instructions, /compare_run_with_baseline/);

    // 2. MCP Resources & Prompts (zero-source-code onboarding)
    const resList = await mcp.rpc('resources/list');
    assert.ok(resList.resources.length >= 3);
    const guideRes = await mcp.rpc('resources/read', { uri: 'meo://guide/overview' });
    assert.match(guideRes.contents[0].text, /Windows 子会话/);

    const promptList = await mcp.rpc('prompts/list');
    assert.ok(promptList.prompts.some((p) => p.name === 'create-robust-flow'));
    assert.ok(promptList.prompts.some((p) => p.name === 'build-realtime-flow'));
    const rtPromptMsg = await mcp.rpc('prompts/get', {
      name: 'build-realtime-flow',
      arguments: { goal: '高动态自动反应' },
    });
    assert.match(rtPromptMsg.messages[0].content.text, /probe_action_effect/);
    assert.match(rtPromptMsg.messages[0].content.text, /analyze_demo_triggers/);
    assert.match(rtPromptMsg.messages[0].content.text, /compare_run_with_baseline/);
    const promptMsg = await mcp.rpc('prompts/get', {
      name: 'create-robust-flow',
      arguments: { goal: '自动巡检并记录状态' },
    });
    assert.match(promptMsg.messages[0].content.text, /validate_flow/);

    // 3. Auto-authenticated Tool Discovery (NO 401 despite per-boot random X-Meo-Token!)
    const { data: guide } = await mcp.callTool('get_engine_guide', { topic: 'execution_modes' });
    assert.equal(guide.ok, true);
    assert.match(guide.section.content, /meo\.withSession/);

    const { data: sdkSession } = await mcp.callTool('search_sdk', { query: '子会话' });
    assert.equal(sdkSession.ok, true);
    assert.ok(sdkSession.items.some((i) => i.name === 'meo.withSession'));

    const { data: sdkCard } = await mcp.callTool('search_sdk', { query: '卡条' });
    assert.equal(sdkCard.ok, true);
    assert.ok(sdkCard.items.some((i) => i.name === 'meo.vision.detectCardStrip'));

    const { data: recList } = await mcp.callTool('list_recipes');
    assert.equal(recList.ok, true);
    assert.ok(recList.recipes.length >= 7);

    const { data: recDetail } = await mcp.callTool('get_recipe', { id: 'cross_session_coop' });
    assert.equal(recDetail.ok, true);
    assert.match(recDetail.recipe.template.script, /meo\.withSession/);

    const { data: rtGuide } = await mcp.callTool('get_engine_guide', { topic: 'realtime_control' });
    assert.equal(rtGuide.ok, true);
    assert.match(rtGuide.section.content, /meo\.rt\.createController/);

    const { data: rtSdk } = await mcp.callTool('search_sdk', { query: '抢占' });
    assert.equal(rtSdk.ok, true);
    assert.ok(rtSdk.items.some((i) => i.name === 'meo.rt.createController'));

    const { data: rtRec } = await mcp.callTool('get_recipe', { id: 'realtime_preemptive_controller' });
    assert.equal(rtRec.ok, true);
    assert.match(rtRec.recipe.template.script, /meo\.rt\.createController/);

    const { data: ocrSt } = await mcp.callTool('get_ocr_status');
    assert.equal(ocrSt.ok, true);
    assert.ok(['onnx', 'winrt'].includes(ocrSt.effective_backend));

    const { data: autoTasks } = await mcp.callTool('list_auto_tasks');
    assert.equal(autoTasks.ok, true);

    // 4. Simulate a classic weak-Agent first attempt with MULTIPLE hallucinations & pitfalls
    const buggyScript = [
      'while (true) {',
      '  const hit = await meo.waitText("开始");',
      '  if (hit.found) {',
      '    await meo.click(960, 540);',
      '    await meo.pressKey("enter");',
      '    await meo.sleep(500);',
      '    break;',
      '  }',
      '}',
    ].join('\n');

    const { data: created } = await mcp.callTool('create_script_flow', {
      name: '盲态弱Agent首版脚本',
      window_title: 'DemoApp',
      script: buggyScript,
    });
    assert.equal(created.ok, true);
    assert.equal(created.validation.ok, false);
    // Validator MUST catch both hallucinated APIs with exact fix suggestions!
    assert.ok(created.validation.errors.some((e) => e.includes('meo.waitText') && e.includes('meo.findText')));
    assert.ok(created.validation.errors.some((e) => e.includes('meo.pressKey') && e.includes('meo.key')));
    // Validator MUST warn about sleep(500) ms bug AND missing reference_width/height!
    assert.ok(created.validation.warnings.some((w) => w.includes('meo.sleep(500)')));
    assert.ok(created.validation.warnings.some((w) => w.includes('reference_width')));

    // 5. Weak Agent reads the validator's hints and fixes EVERY error & warning
    const fixedScript = [
      'meo.window.setCoordReference(1920, 1080);',
      'for (let i = 0; i < 1; i++) {',
      '  meo.checkStop();',
      '  meo.log("执行第 1 步", "info");',
      '  await meo.sleep(0.05);',
      '}',
    ].join('\n');

    const { data: updatedScript } = await mcp.callTool('update_flow_script', {
      flow_id: created.flow_id,
      script: fixedScript,
      reason: '按 validate_flow 建议修正 SDK 名称、秒单位与参考坐标系',
    });
    assert.equal(updatedScript.ok, true);
    assert.equal(updatedScript.validation.ok, true);

    const { data: updatedMeta } = await mcp.callTool('update_flow', {
      flow_id: created.flow_id,
      reference_width: 1920,
      reference_height: 1080,
      supports_child_session: true,
    });
    assert.equal(updatedMeta.ok, true);
    assert.equal(updatedMeta.flow.target.reference_width, 1920);
    assert.equal(updatedMeta.flow.target.reference_height, 1080);

    const { data: recheck } = await mcp.callTool('validate_flow', { flow_id: created.flow_id });
    assert.equal(recheck.valid, true);
    assert.equal(recheck.errors.length, 0);
    assert.equal(recheck.warnings.length, 0);

    // 5b. Verify multimodal audio hygiene & non-blocking realtime controller lint warnings
    const audioPitfallScript = [
      'meo.window.setCoordReference(1920, 1080);',
      'await meo.audio.start({ mode: "auto" });',
      'const ctrl = meo.rt.createController({',
      '  maxDurationSec: 10,',
      '  sensors: [{ id: "aud", type: "audio_rms_spike" }],',
      '  onTick: async () => { await meo.moveRelative(10, 0); },',
      '  rules: [],',
      '});',
      'await ctrl.run();',
    ].join('\n');
    const { data: pitfallFlow } = await mcp.callTool('create_script_flow', {
      name: '多模态防呆校验测试',
      window_title: 'DemoApp',
      reference_width: 1920,
      reference_height: 1080,
      script: audioPitfallScript,
    });
    assert.equal(pitfallFlow.ok, true);
    assert.ok(pitfallFlow.validation.warnings.some((w) => w.includes('meo.audio.stop')));
    assert.ok(pitfallFlow.validation.issues.some((i) => i.level === 'info' && i.message.includes('track: "camera"')));

    const missingAudioStartScript = [
      'meo.window.setCoordReference(1920, 1080);',
      'const ctrl = meo.rt.createController({',
      '  maxDurationSec: 10,',
      '  sensors: [{ id: "band", type: "audio_band_energy", lowHz: 1000, highHz: 3000 }],',
      '  rules: [],',
      '});',
      'await ctrl.run();',
    ].join('\n');
    const { data: missingAudioFlow } = await mcp.callTool('create_script_flow', {
      name: '缺音频启动防呆测试',
      window_title: 'DemoApp',
      reference_width: 1920,
      reference_height: 1080,
      script: missingAudioStartScript,
    });
    assert.equal(missingAudioFlow.ok, true);
    assert.ok(missingAudioFlow.validation.warnings.some((w) => w.includes('meo.audio.start')));

    // 6. Dry-run the fixed script flow via MCP
    const { data: runRes } = await mcp.callTool('run_flow', {
      flow_id: created.flow_id,
      dry_run: true,
      execution_mode: 'local',
    });
    assert.equal(runRes.ok, true);
    assert.ok(runRes.run_id);

    // 7. Weak Agent builds a Blueprint with a typo prop ("thrshold") -> gets exact suggestion!
    const { data: bpBuilt } = await mcp.callTool('build_flow', {
      name: '盲态弱Agent蓝图拼写纠错测试',
      window_title: 'DemoApp',
      reference_width: 1920,
      reference_height: 1080,
      supports_child_session: true,
      nodes: [
        { ref: 'start', type: 'control.start' },
        { ref: 'log1', type: 'control.log', values: { mesage: 'hello', message: 'hello' } },
        { ref: 'end1', type: 'control.end', values: { status: 'success' } },
      ],
      edges: [
        ['start.out', 'log1.in'],
        ['log1.then', 'end1.in'],
      ],
    });
    assert.equal(bpBuilt.ok, true);
    assert.ok(Array.isArray(bpBuilt.ignored_value_hints) && bpBuilt.ignored_value_hints.length === 1);
    assert.match(bpBuilt.ignored_value_hints[0].hints[0], /message/);

    // 8. 1-click Recipe instantiation via MCP create_flow({ recipe_id })
    const { data: fromRecipe } = await mcp.callTool('create_flow', {
      name: '一键配方状态机',
      window_title: 'DemoApp',
      recipe_id: 'state_machine_loop',
    });
    assert.equal(fromRecipe.ok, true);
    assert.equal(fromRecipe.validation.ok, true);

    // 9. Verify REST /api/docs/registry & boosted Node property help coverage (>=70%)
    const regResp = await fetch(`${srv.baseUrl}/api/docs/registry`, {
      headers: { 'X-Meo-Token': secretToken },
    });
    assert.equal(regResp.status, 200);
    const regJson = await regResp.json();
    assert.equal(regJson.ok, true);
    assert.ok(regJson.sdk.length >= 30);
    assert.ok(regJson.recipes.length >= 7);

    const allNodes = nodeTypes();
    let totalProps = 0;
    let helpedProps = 0;
    for (const n of allNodes) {
      for (const p of (n.props || [])) {
        totalProps += 1;
        if (p.help) helpedProps += 1;
      }
    }
    const ratio = helpedProps / Math.max(1, totalProps);
    assert.ok(ratio >= 0.7, `Expected node prop help coverage >= 70%, got ${(ratio * 100).toFixed(1)}%`);
  } finally {
    mcp.close();
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
