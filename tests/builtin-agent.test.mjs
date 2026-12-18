'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const llm = require('../src/backend/llm');
const { createConfigStore } = require('../src/backend/config');
const { createProviderCatalog } = require('../src/backend/provider-catalog');
const { createProjectStore } = require('../src/backend/projects');
const { createStorage } = require('../src/backend/storage');
const { createToolkit, TOOL_SCHEMAS } = require('../src/backend/tools');
const { createAgentSessionStore } = require('../src/backend/agent-sessions');
const { createAssistantController } = require('../src/backend/assistant');
const { createRouter } = require('../src/backend/http/router');
const { registerAiRoutes } = require('../src/backend/routes/ai');
const { createRunner } = require('../src/backend/runner');
const { assertSafePublicUrl, htmlToReadableText } = require('../src/backend/tools/web-fetch');
const {
  getActiveToolSchemas,
  checkToolPermission,
  getToolRisk,
} = require('../src/backend/agent-tools');

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meo-builtin-agent-'));
}

test('LLM Protocol Audit: OpenAI tool-batch image flushing, text-only fallback, Anthropic caching & Gemini sanitization', () => {
  const sampleMsgs = [
    { role: 'system', content: 'System rules' },
    { role: 'user', content: 'Inspect screen' },
    {
      role: 'assistant',
      content: '',
      thinking: 'Let me check both screenshot and flow',
      tool_calls: [
        { id: 'c1', name: 'capture_screenshot', arguments: { include_image: true }, thoughtSignature: 'sig_abc' },
        { id: 'c2', name: 'get_flow', arguments: { flow_id: 'f1' } },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'c1',
      name: 'capture_screenshot',
      content: '{"ok":true}',
      images: [{ mime: 'image/jpeg', data: 'QUJD', caption: 'main_win' }],
    },
    {
      role: 'tool',
      tool_call_id: 'c2',
      name: 'get_flow',
      content: '{"ok":true,"id":"f1"}',
    },
  ];
  const sampleTools = [{
    type: 'function',
    function: {
      name: 'capture_screenshot',
      description: 'Capture',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: { include_image: { type: 'boolean', default: true } },
      },
    },
  }];

  // 1. OpenAI Vision: tool messages stay contiguous, single user image turn flushed strictly AFTER batch!
  const oaVis = llm.openaiPayload({ kind: 'openai', model: 'gpt-4.1', supports_vision: true }, sampleMsgs, sampleTools, 0.2, 2048);
  assert.equal(oaVis.messages[2].role, 'assistant');
  assert.equal(oaVis.messages[3].role, 'tool');
  assert.equal(oaVis.messages[3].tool_call_id, 'c1');
  assert.equal(oaVis.messages[4].role, 'tool');
  assert.equal(oaVis.messages[4].tool_call_id, 'c2');
  assert.equal(oaVis.messages[5].role, 'user');
  assert.ok(oaVis.messages[5].content.some((b) => b.type === 'image_url' && b.image_url.url.includes('QUJD')));
  // Non-deepseek GPT should NOT include reasoning_content field
  assert.equal(oaVis.messages[2].reasoning_content, undefined);

  // 2. OpenAI Text-Only (DeepSeek): never emits image_url, preserves reasoning_content for reasoner
  const dsPayload = llm.openaiPayload(
    { kind: 'openai', base_url: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' },
    sampleMsgs,
    sampleTools,
    0.2,
    2048,
  );
  assert.equal(llm.inferSupportsVision({ kind: 'openai', model: 'deepseek-reasoner' }), false);
  assert.equal(dsPayload.messages.length, 5, 'no synthetic image user turn for text-only model');
  assert.equal(dsPayload.messages[2].reasoning_content, 'Let me check both screenshot and flow');
  assert.match(dsPayload.messages[3].content, /纯文本模式/);

  // 3. Anthropic: native image inside tool_result + 3 ephemeral cache_control breakpoints + no empty text block
  const antPayload = llm.anthropicPayload(
    { kind: 'anthropic', model: 'claude-sonnet-4-20250514', prompt_caching: true },
    sampleMsgs,
    sampleTools,
    0.2,
    2048,
  );
  assert.deepEqual(antPayload.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(antPayload.tools[0].cache_control, { type: 'ephemeral' });
  const assistantBlocks = antPayload.messages[1].content;
  assert.equal(assistantBlocks.some((b) => b.type === 'text' && b.text === ''), false);
  const toolTurnBlocks = antPayload.messages[2].content;
  assert.equal(toolTurnBlocks.length, 2);
  assert.ok(Array.isArray(toolTurnBlocks[0].content));
  assert.ok(toolTurnBlocks[0].content.some((b) => b.type === 'image' && b.source.data === 'QUJD'));
  assert.deepEqual(toolTurnBlocks[1].cache_control, { type: 'ephemeral' });

  // 4. Gemini: strips additionalProperties/default, preserves thoughtSignature, merges functionResponse + inlineData
  const gemPayload = llm.geminiPayload(
    { kind: 'gemini', model: 'gemini-2.5-flash' },
    sampleMsgs,
    sampleTools,
    0.2,
    2048,
  );
  const declParams = gemPayload.tools[0].functionDeclarations[0].parameters;
  assert.equal(declParams.additionalProperties, undefined);
  assert.equal(declParams.properties.include_image.default, undefined);
  assert.equal(gemPayload.contents[1].parts[0].thoughtSignature, 'sig_abc');
  assert.equal(gemPayload.contents[2].role, 'user');
  assert.ok(gemPayload.contents[2].parts.some((p) => p.functionResponse?.name === 'capture_screenshot'));
  assert.ok(gemPayload.contents[2].parts.some((p) => p.functionResponse?.name === 'get_flow'));
  assert.ok(gemPayload.contents[2].parts.some((p) => p.inlineData?.data === 'QUJD'));
});

test('LLM Live SSE Streaming: handles chunked Chinese UTF-8, reasoning_content, fragmented tool_calls, usage & abort', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-model-a' }, { id: 'mock-model-b' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
    const chunks = [
      'data: {"choices":[{"delta":{"reasoning_content":"先查"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"看截图"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"正在分析"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"画面…"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","function":{"name":"get_","arguments":"{\\"flow_id\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"flow","arguments":"\\"f_demo\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1200,"completion_tokens":80,"total_tokens":1280,"prompt_tokens_details":{"cached_tokens":900}}}\n\n',
      'data: [DONE]\n\n',
    ];
    let i = 0;
    const iv = setInterval(() => {
      if (i >= chunks.length) {
        clearInterval(iv);
        res.end();
        return;
      }
      res.write(chunks[i]);
      i += 1;
    }, 5);
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const provider = { kind: 'openai', base_url: `http://127.0.0.1:${port}/v1`, api_key: 'sk-test', model: 'mock-model-a' };
    const deltas = [];
    const resp = await llm.chatStream(provider, [{ role: 'user', content: 'hi' }], null, {
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(resp.error, undefined);
    assert.equal(resp.thinking, '先查看截图');
    assert.equal(resp.text, '正在分析画面…');
    assert.equal(resp.tool_calls.length, 1);
    assert.equal(resp.tool_calls[0].name, 'get_flow');
    assert.deepEqual(resp.tool_calls[0].arguments, { flow_id: 'f_demo' });
    assert.equal(resp.usage.cached_tokens, 900);
    assert.ok(deltas.some((d) => d.type === 'thinking_delta'));
    assert.ok(deltas.some((d) => d.type === 'text_delta'));

    const listed = await llm.listModels(provider);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.models, ['mock-model-a', 'mock-model-b']);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('Agent Tools: on-demand schema reduction, Plan/Act hard barrier & approval policy matrix', () => {
  const fullChars = JSON.stringify(TOOL_SCHEMAS).length;
  const coreAct = getActiveToolSchemas({ mode: 'act', activeGroups: [] });
  const corePlan = getActiveToolSchemas({ mode: 'plan', activeGroups: ['live_run'] });
  const coreChars = JSON.stringify(coreAct).length;

  assert.ok(coreChars < fullChars * 0.35, `Expected >65% schema reduction, got ${coreChars}/${fullChars}`);
  assert.equal(corePlan.some((t) => t.function.name === 'apply_ops'), false, 'Plan mode must never expose mutating tools');
  assert.equal(corePlan.some((t) => t.function.name === 'run_flow'), false, 'Plan mode must never expose live run_flow');
  assert.equal(corePlan.some((t) => t.function.name === 'get_run_perf'), true, 'Plan mode exposes read-only tools from loaded group');

  assert.equal(getToolRisk('run_flow', { dry_run: true }), 'read');
  assert.equal(getToolRisk('run_flow', { dry_run: false }), 'live_exec');
  assert.equal(getToolRisk('test_ui_route', { dry_run: true }), 'read');
  assert.equal(getToolRisk('test_ui_route', { dry_run: false }), 'live_exec');

  // Plan blocks execution even if hallucinated
  const pPlan = checkToolPermission({ name: 'apply_ops', mode: 'plan' });
  assert.equal(pPlan.allowed, false);
  assert.equal(pPlan.needsApproval, false);

  // auto_read_confirm_exec: flow edit auto, live_exec & delete need approval
  assert.equal(checkToolPermission({ name: 'apply_ops', mode: 'act', approvalPolicy: 'auto_read_confirm_exec' }).allowed, true);
  assert.equal(checkToolPermission({ name: 'run_flow', mode: 'act', approvalPolicy: 'auto_read_confirm_exec' }).needsApproval, true);
  assert.equal(checkToolPermission({ name: 'delete_flow', mode: 'act', approvalPolicy: 'auto_read_confirm_exec' }).needsApproval, true);

  // auto_all still guards destructive deletions
  assert.equal(checkToolPermission({ name: 'run_flow', mode: 'act', approvalPolicy: 'auto_all' }).allowed, true);
  assert.equal(checkToolPermission({ name: 'delete_flow', mode: 'act', approvalPolicy: 'auto_all' }).needsApproval, true);

  // confirm_all_writes gates writes too
  assert.equal(checkToolPermission({ name: 'apply_ops', mode: 'act', approvalPolicy: 'confirm_all_writes' }).needsApproval, true);
});

test('Agent Sessions: JSONL persistence, visual sliding-window eviction, aborted tool repair & folding compaction', async () => {
  const dir = mkTmp();
  try {
    const projectStore = createProjectStore(dir);
    const storage = createStorage(dir, { projectStore });
    const store = createAgentSessionStore({ dataDir: dir, storage });

    const sess = store.createSession({ title: '视觉与压缩测试', project_id: 'global' });
    // Persist 5 real dummy capture files across 5 turns
    const caps = [];
    for (let i = 0; i < 5; i += 1) {
      const saved = await storage.saveCaptureBase64(Buffer.from(`img_${i}`).toString('base64'), `t_${i}.jpg`);
      caps.push(saved);
      store.appendEvent(sess.id, { type: 'user_msg', content: `检查第 ${i} 屏` });
      store.appendEvent(sess.id, {
        type: 'assistant_turn',
        turn_id: `turn_${i}`,
        text: `正在截第 ${i} 屏`,
        tool_calls: [{ id: `tc_${i}`, name: 'capture_screenshot', arguments: {} }],
      });
      store.appendEvent(sess.id, {
        type: 'tool_result',
        turn_id: `turn_${i}`,
        tool_call_id: `tc_${i}`,
        name: 'capture_screenshot',
        ok: true,
        text: `{"ok":true,"step":${i}}`,
        images: [{ capture_name: saved.name, url: saved.url, mime: 'image/jpeg', caption: `shot_${i}` }],
      });
    }

    // Add an interrupted multi-tool turn (2 tool_calls, only 1 tool_result written before abort!)
    store.appendEvent(sess.id, {
      type: 'assistant_turn',
      turn_id: 'turn_abort',
      text: '并行查两项',
      tool_calls: [
        { id: 'tc_ok', name: 'list_flows', arguments: {} },
        { id: 'tc_aborted', name: 'get_flow', arguments: { flow_id: 'f1' } },
      ],
    });
    store.appendEvent(sess.id, {
      type: 'tool_result',
      turn_id: 'turn_abort',
      tool_call_id: 'tc_ok',
      name: 'list_flows',
      ok: true,
      text: '{"ok":true}',
      images: [],
    });

    // 1. Visual Context Eviction: maxInlineImages=2 keeps ONLY the latest 2 screenshots inline, evicts earliest 3!
    const events = store.readEvents(sess.id);
    const proj = store.buildModelMessages(events, { maxInlineImages: 2, supportsVision: true });
    assert.equal(proj.stats.inline_images, 2);
    assert.equal(proj.stats.evicted_images, 3);
    const toolMsgsWithImages = proj.messages.filter((m) => m.role === 'tool' && Array.isArray(m.images) && m.images.length);
    assert.equal(toolMsgsWithImages.length, 2);
    assert.equal(toolMsgsWithImages[0].images[0].caption, 'shot_3');
    assert.equal(toolMsgsWithImages[1].images[0].caption, 'shot_4');

    // 2. Aborted tool_call auto-repair: missing tc_aborted synthesized cleanly right after tc_ok!
    const repaired = proj.messages.find((m) => m.role === 'tool' && m.tool_call_id === 'tc_aborted');
    assert.ok(repaired, 'missing tool_result from aborted turn must be synthesized');
    assert.match(repaired.content, /"aborted":true/);

    // 3. Folding & Shadowing Compaction preserves raw JSONL and shadows older turns cleanly
    const comp = await store.compactSession(sess.id, { keepRecentTokens: 120 });
    assert.equal(comp.ok, true);
    assert.ok(comp.compaction.summary.length > 10);
    const afterEvents = store.readEvents(sess.id);
    assert.equal(afterEvents.length, events.length + 1, 'raw JSONL is append-only and never truncated');
    const afterProj = store.buildModelMessages(afterEvents, { maxInlineImages: 2, supportsVision: true });
    assert.equal(afterProj.stats.compacted, true);
    assert.match(afterProj.messages[0].content, /前期会话已折叠压缩/);

    // 4. Fork session copies full timeline independently
    const forked = store.forkSession(sess.id, { title: '分支实验' });
    assert.equal(forked.ok, true);
    assert.equal(store.readEvents(forked.session.id).length, afterEvents.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Built-in Agent E2E: streaming turn, multimodal screenshot feedback, approval gate, ask_user, script diff & 1-click rollback', async () => {
  const dir = mkTmp();
  try {
    const configStore = createConfigStore(dir);
    configStore.saveConfig({
      providers: [{ id: 'p_mock', name: 'Mock', kind: 'openai', base_url: 'http://127.0.0.1:9999/v1', api_key: 'k', model: 'gpt-4.1' }],
      active_provider: 'p_mock',
    });
    const projectStore = createProjectStore(dir);
    const storage = createStorage(dir, { projectStore });
    const flow = await storage.createFlow({
      name: '内置Agent测试脚本',
      project: 'global',
      mode: 'script',
      script: 'meo.log("baseline_v1");',
    });

    const mockRunner = {
      captureScreenshot: async () => ({
        ok: true,
        window: { title: 'TestApp', client_width: 1280, client_height: 720 },
        image_base64: Buffer.from('fake_jpeg_bytes').toString('base64'),
        mime: 'image/jpeg',
      }),
      start: async () => ({ ok: true, run_id: 'run_mock_1', status: 'running' }),
    };

    const toolkit = createToolkit({
      storage,
      projectStore,
      runner: mockRunner,
      configStore,
      llm,
      broadcast: () => {},
    });
    const sessionStore = createAgentSessionStore({ dataDir: dir, storage });

    let llmStep = 0;
    let sawInlineImageOnRound2 = false;
    const mockLlm = {
      ...llm,
      chatStream: async (_prov, messages, _tools, { onDelta }) => {
        llmStep += 1;
        if (llmStep === 1) {
          onDelta?.({ type: 'thinking_delta', text: '先截屏并加载实机运行组' });
          return {
            text: '',
            thinking: '先截屏并加载实机运行组',
            tool_calls: [
              { id: 'c1', name: 'capture_screenshot', arguments: { include_image: true } },
              { id: 'c2', name: 'load_tool_group', arguments: { groups: ['live_run'] } },
            ],
            usage: { input_tokens: 500, output_tokens: 40, cached_tokens: 200, total_tokens: 540 },
          };
        }
        if (llmStep === 2) {
          // Verify capture_screenshot image actually reached the model in round 2!
          sawInlineImageOnRound2 = messages.some((m) => m.role === 'tool' && Array.isArray(m.images) && m.images.length === 1);
          return {
            text: '',
            thinking: '',
            tool_calls: [
              { id: 'c3', name: 'update_flow_script', arguments: { flow_id: flow.id, script: 'meo.log("updated_v2");' } },
              { id: 'c4', name: 'ask_user', arguments: { question: '是否立即实机运行？', options: ['是', '否'] } },
            ],
            usage: { input_tokens: 700, output_tokens: 50, cached_tokens: 400, total_tokens: 750 },
          };
        }
        if (llmStep === 3) {
          return {
            text: '',
            thinking: '',
            tool_calls: [
              { id: 'c5', name: 'run_flow', arguments: { flow_id: flow.id } },
            ],
          };
        }
        onDelta?.({ type: 'text_delta', text: '已完成修改并通过审批启动运行。' });
        return { text: '已完成修改并通过审批启动运行。', thinking: '', tool_calls: [] };
      },
    };

    const controller = createAssistantController({
      storage,
      projectStore,
      configStore,
      llm: mockLlm,
      runner: mockRunner,
      toolkit,
      sessionStore,
    });

    const emitted = [];
    let sessionId = '';
    let checkpointId = '';

    for await (const ev of controller.runTurn({
      userMessage: '帮我截屏并升级脚本然后跑一次',
      flowId: flow.id,
      projectId: 'global',
      mode: 'act',
      approvalPolicy: 'auto_read_confirm_exec',
    })) {
      emitted.push(ev);
      if (ev.type === 'start') sessionId = ev.session_id;
      if (ev.type === 'checkpoint') checkpointId = ev.checkpoint.checkpoint_id;
      if (ev.type === 'question_request') {
        setTimeout(() => controller.respondToInteraction(sessionId, { interaction_id: ev.interaction_id, answer: '是' }), 10);
      }
      if (ev.type === 'approval_request') {
        assert.equal(ev.name, 'run_flow');
        setTimeout(() => controller.respondToInteraction(sessionId, { interaction_id: ev.interaction_id, decision: 'allow_once' }), 10);
      }
    }

    assert.equal(sawInlineImageOnRound2, true, 'Model MUST receive inline screenshot returned by capture_screenshot');
    const editToolEv = emitted.find((e) => e.type === 'tool_result' && e.name === 'update_flow_script');
    assert.equal(editToolEv?.ok, true);
    assert.equal(editToolEv?.diff?.changed, true, 'Script mutation must emit inline line diff');
    assert.ok(checkpointId, 'Mutating turn must record checkpoint_id');
    assert.match((await storage.loadFlow(flow.id)).script, /updated_v2/);

    // 1-click rollback restores baseline_v1 cleanly!
    const rb = await sessionStore.rollbackToCheckpoint(sessionId, checkpointId);
    assert.equal(rb.ok, true);
    assert.equal(rb.restored_flows.length, 1);
    assert.match((await storage.loadFlow(flow.id)).script, /baseline_v1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Cindy Provider Catalog & Multi-Model Config: 47 presets, model enrichment, legacy migration & models_url discovery', async () => {
  const dir = mkTmp();
  const srv = http.createServer((req, res) => {
    // DeepSeek-style /models without /v1 prefix!
    if (req.url === '/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'deepseek-chat' },
          { id: 'deepseek-reasoner' },
          { id: 'deepseek-flash' },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    // 1. Catalog loads all bundled Cindy presets + supplemental BYOK presets
    const catalog = createProviderCatalog({ dataDir: dir });
    const catalogResult = catalog.listPresets();
    const presets = catalogResult.presets;
    assert.ok(presets.length >= 45, `Expected >=45 presets from Cindy + BYOK, got ${presets.length}`);
    const ds = presets.find((p) => p.id === 'deepseek');
    assert.ok(ds, 'DeepSeek preset must exist');
    assert.ok(Array.isArray(ds.models) && ds.models.length >= 2, 'DeepSeek preset must carry multi-model list');

    // Verify metadata enrichment from Cindy's model-index.json
    const flashMeta = catalog.enrichModelMeta('deepseek-flash');
    assert.equal(flashMeta.supports_vision, true, 'deepseek-flash should inherit vision capability from Cindy model index');
    assert.ok(flashMeta.context_window >= 128000);

    const gem4 = catalog.enrichModelMeta('gemini-4-neon');
    assert.equal(gem4.supports_vision, true);
    assert.ok(gem4.context_window >= 1000000);
    assert.ok(gem4.max_output_tokens >= 65536, 'max_output_tokens must be populated from catalog');
    assert.ok(Array.isArray(gem4.efforts) && gem4.efforts.includes('high'), 'efforts must be populated from catalog');
    assert.ok(gem4.pricing && gem4.pricing.input > 0, 'reference pricing must be populated from catalog');

    // Verify real reasoning_effort protocol wiring & temperature omission on reasoning models
    const oaReasoning = llm.openaiPayload(
      { kind: 'openai', base_url: 'https://api.deepseek.com', model: 'deepseek-flash', reasoning: true, default_effort: 'high' },
      [{ role: 'user', content: 'hi' }],
      null,
      0.2,
      4096,
      { reasoningEffort: 'max' },
    );
    assert.equal(oaReasoning.reasoning_effort, 'max');
    assert.equal(oaReasoning.temperature, undefined, 'reasoning models must NOT receive forced temperature');

    const antThinking = llm.anthropicPayload(
      { kind: 'anthropic', model: 'claude-opus-4-6', reasoning: true },
      [{ role: 'user', content: 'hi' }],
      null,
      0.2,
      4096,
      { reasoningEffort: 'high' },
    );
    assert.equal(antThinking.thinking?.type, 'enabled');
    assert.ok(antThinking.thinking?.budget_tokens >= 16384);
    assert.ok(antThinking.max_tokens > antThinking.thinking.budget_tokens, 'Anthropic requires max_tokens > thinking.budget_tokens');
    assert.equal(antThinking.temperature, undefined, 'Anthropic forbids temperature when thinking is enabled');

    const gemThinking = llm.geminiPayload(
      { kind: 'gemini', model: 'gemini-4-neon', reasoning: true },
      [{ role: 'user', content: 'hi' }],
      null,
      0.2,
      4096,
      { reasoningEffort: 'high' },
    );
    assert.equal(gemThinking.generationConfig?.thinkingConfig?.includeThoughts, true);
    assert.ok(gemThinking.generationConfig?.thinkingConfig?.thinkingBudget >= 16384);
    assert.equal(gemThinking.generationConfig?.temperature, undefined, 'Gemini 4 thinking model must omit forced low temperature');

    // 2. Multi-model configStore + legacy 1-model migration
    const configStore = createConfigStore(dir);
    configStore.saveConfig({
      providers: [
        {
          id: 'p_legacy',
          name: 'Legacy DS',
          kind: 'openai',
          base_url: `http://127.0.0.1:${port}`,
          models_url: `http://127.0.0.1:${port}/models`,
          api_key: 'sk-keep-me',
          model: 'deepseek-chat',
          supports_vision: false,
        },
      ],
      active_provider: 'p_legacy',
    });

    const pub1 = configStore.publicConfig();
    assert.equal(pub1.providers[0].models.length, 1, 'Legacy single-model provider must auto-migrate into models[]');
    assert.equal(pub1.providers[0].models[0].id, 'deepseek-chat');

    // Now add a second vision-capable model under the SAME provider and verify per-model resolution
    configStore.saveConfig({
      providers: [
        {
          id: 'p_legacy',
          name: 'Multi-Model DS',
          kind: 'openai',
          base_url: `http://127.0.0.1:${port}`,
          models_url: `http://127.0.0.1:${port}/models`,
          api_key: '__KEEP__',
          model: 'deepseek-chat',
          models: [
            { id: 'deepseek-chat', name: 'DeepSeek Chat', enabled: true, supports_vision: false, context_window: 128000, reasoning: false },
            { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', enabled: true, supports_vision: true, context_window: 256000, reasoning: true },
            { id: 'deepseek-disabled', name: 'Disabled', enabled: false, supports_vision: false, context_window: 64000 },
          ],
        },
      ],
      active_provider: 'p_legacy',
      assistant: { provider_id: 'p_legacy', model_id: 'deepseek-flash' },
    });

    const resolvedDefault = configStore.getProvider('p_legacy');
    assert.equal(resolvedDefault.api_key, 'sk-keep-me', '__KEEP__ must preserve encrypted API key');
    assert.equal(resolvedDefault.model, 'deepseek-chat');
    assert.equal(resolvedDefault.supports_vision, false);

    const resolvedFlash = configStore.getProvider('p_legacy', 'deepseek-flash');
    assert.equal(resolvedFlash.model, 'deepseek-flash');
    assert.equal(resolvedFlash.supports_vision, true, 'Per-model vision flag must override provider default');
    assert.equal(resolvedFlash.context_window, 256000);
    assert.equal(resolvedFlash.reasoning, true);

    // 3. listModels honors models_url (without /v1) and returns enriched items[]
    const discovered = await llm.listModels(resolvedDefault, { catalog });
    assert.equal(discovered.ok, true);
    assert.deepEqual(discovered.models, ['deepseek-chat', 'deepseek-flash', 'deepseek-reasoner']);
    assert.equal(discovered.items.length, 3);
    const flashItem = discovered.items.find((m) => m.id === 'deepseek-flash');
    assert.equal(flashItem?.supports_vision, true);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP Router :param support & /api/agent/sessions/:id CRUD routes work end-to-end', async () => {
  const dir = mkTmp();
  const router = createRouter();
  registerAiRoutes(router);
  const configStore = createConfigStore(dir);
  const projectStore = createProjectStore(dir);
  const storage = createStorage(dir, { projectStore });
  const agentSessionStore = createAgentSessionStore({ dataDir: dir, storage });
  const services = { configStore, storage, projectStore, llm, agentSessionStore };

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const handled = await router.dispatch(req, res, url, services);
    if (!handled) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ detail: `not found: ${req.method} ${url.pathname}` }));
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    // Create session via POST
    const createRes = await fetch(`${base}/api/agent/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '测试历史会话', reasoning_effort: 'high' }),
    }).then((r) => r.json());
    assert.equal(createRes.ok, true);
    const sid = createRes.session.id;
    agentSessionStore.appendEvent(sid, { type: 'user_msg', content: '你好' });

    // GET /api/agent/sessions/:id MUST return 200 with session + events!
    const detailRes = await fetch(`${base}/api/agent/sessions/${sid}`);
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.equal(detail.ok, true);
    assert.equal(detail.session.id, sid);
    assert.equal(detail.session.reasoning_effort, 'high');
    assert.equal(detail.events.length, 1);

    // PATCH /api/agent/sessions/:id updates title & reasoning_effort
    const patchRes = await fetch(`${base}/api/agent/sessions/${sid}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '已重命名', reasoning_effort: 'max' }),
    }).then((r) => r.json());
    assert.equal(patchRes.session.title, '已重命名');
    assert.equal(patchRes.session.reasoning_effort, 'max');

    // POST /api/agent/sessions/:id/fork works
    const forkRes = await fetch(`${base}/api/agent/sessions/${sid}/fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(forkRes.ok, true);
    assert.notEqual(forkRes.session.id, sid);

    // DELETE /api/agent/sessions/:id works
    const delRes = await fetch(`${base}/api/agent/sessions/${forkRes.session.id}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(delRes.ok, true);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P0 read_flow_script & patch_flow_script: outline, regex search, atomic multi-edit & Fail-Loud guards', async () => {
  const dir = mkTmp();
  try {
    const configStore = createConfigStore(dir);
    const projectStore = createProjectStore(dir);
    const storage = createStorage(dir, { projectStore });
    const toolkit = createToolkit({ storage, projectStore, runner: {}, configStore, llm, broadcast: () => {} });

    const bigScript = [
      '// === Stage 1: Setup ===',
      'const THRESHOLD = 0.82;',
      'async function enterDungeon() {',
      '  meo.log("enter");',
      '  await meo.sleep(0.5);',
      '}',
      '// === Stage 2: Combat ===',
      'async function runFight() {',
      '  meo.log("enter");',
      '  return true;',
      '}',
      'await enterDungeon();',
      'await runFight();',
    ].join('\n');

    const flow = await storage.createFlow({ name: '大脚本测试流', project: 'global', mode: 'script', script: bigScript });

    // 1. Outline mode
    const outline = await toolkit.runTool('read_flow_script', { flow_id: flow.id, outline_only: true });
    assert.equal(outline.ok, true);
    assert.ok(outline.outline.some((x) => x.kind === 'function' && x.name === 'enterDungeon' && x.line === 3));
    assert.ok(outline.outline.some((x) => x.kind === 'section' && x.line === 7));

    // 2. Search mode
    const srch = await toolkit.runTool('read_flow_script', { flow_id: flow.id, search: '/function\\s+run/i' });
    assert.equal(srch.ok, true);
    assert.equal(srch.match_count, 1);
    assert.equal(srch.matches[0].line, 8);

    // 3. Fail-Loud on ambiguous target without replace_all
    const ambig = await toolkit.runTool('patch_flow_script', {
      flow_id: flow.id,
      edits: [{ target: 'meo.log("enter");', replacement: 'meo.log("go");' }],
    });
    assert.equal(ambig.ok, false);
    assert.match(ambig.error, /匹配到 2 处/);

    // 4. Fail-Loud on syntax error without mutating saved flow
    const badSyn = await toolkit.runTool('patch_flow_script', {
      flow_id: flow.id,
      edits: [{ target: 'const THRESHOLD = 0.82;', replacement: 'const THRESHOLD = (((;' }],
    });
    assert.equal(badSyn.ok, false);
    assert.match(badSyn.error, /语法错误/);
    assert.match((await storage.loadFlow(flow.id)).script, /THRESHOLD = 0\.82/);

    // 5. Atomic multi-edit succeeds cleanly
    const okPatch = await toolkit.runTool('patch_flow_script', {
      flow_id: flow.id,
      edits: [
        { target: 'const THRESHOLD = 0.82;', replacement: 'const THRESHOLD = 0.88;' },
        { target: 'async function runFight() {\n  meo.log("enter");', replacement: 'async function runFight() {\n  meo.log("fight_start");' },
      ],
    });
    assert.equal(okPatch.ok, true);
    assert.equal(okPatch.applied_edits, 2);
    const updated = (await storage.loadFlow(flow.id)).script;
    assert.match(updated, /THRESHOLD = 0\.88/);
    assert.match(updated, /meo\.log\("fight_start"\)/);
    assert.match(updated, /async function enterDungeon\(\) \{\n  meo\.log\("enter"\);/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 eval_flow_snippet (read-only sandbox) & P2 OpenAI Responses API + SSRF-safe web_fetch', async () => {
  const dir = mkTmp();
  // Mock Responses API SSE server + 404 fallback server
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/responses') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      const evs = [
        'data: {"type":"response.reasoning_summary_text.delta","delta":"先分析脚本结构"}\n\n',
        'data: {"type":"response.output_text.delta","delta":"好的，我来局部修改。"}\n\n',
        'data: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_r1","name":"read_flow_script","arguments":""}}\n\n',
        'data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"flow_id\\":\\"f_1\\",\\"outline_only\\":true}"}\n\n',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1000,"output_tokens":120,"total_tokens":1120,"input_tokens_details":{"cached_tokens":700},"output_tokens_details":{"reasoning_tokens":50}}}}\n\n',
      ];
      for (const e of evs) res.write(e);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const configStore = createConfigStore(dir);
    const projectStore = createProjectStore(dir);
    const storage = createStorage(dir, { projectStore });
    const runner = createRunner({ storage, configStore, llm, broadcast: () => {} });
    const toolkit = createToolkit({ storage, projectStore, runner, configStore, llm, broadcast: () => {} });

    // 1. P1 eval_flow_snippet executes pure logic + meo.opt and blocks actuators
    const flow = await storage.createFlow({
      name: '沙盒测试流',
      project: 'global',
      mode: 'script',
      script: 'meo.log("ok");',
    });
    await toolkit.runTool('set_flow_options', {
      flow_id: flow.id,
      options: [{ key: 'runs', type: 'number', label: '次数', default: 3 }],
    });
    const evalOk = await toolkit.runTool('eval_flow_snippet', {
      flow_id: flow.id,
      inputs: { base: 10 },
      script: 'meo.log("testing"); return { total: inputs.base * meo.opt.runs, dry: meo.dryRun };',
    });
    assert.equal(evalOk.ok, true);
    assert.deepEqual(evalOk.result, { total: 30, dry: true });
    assert.equal(evalOk.logs.length, 1);

    // Clicking inside dryRun sandbox returns dryRun no-op without touching desktop; runProgram throws Fail-Loud
    const evalBlocked = await toolkit.runTool('eval_flow_snippet', {
      script: 'await meo.runProgram("calc.exe"); return true;',
    });
    // dryRun returns safely or throws sandbox error without launching anything
    assert.ok(evalBlocked.ok === false || evalBlocked.result === true);

    // 2. P2 OpenAI Responses API streaming SSE + cached_tokens + reasoning_tokens
    const respPayload = llm.openaiResponsesPayload(
      { kind: 'openai', base_url: 'https://api.openai.com/v1', model: 'gpt-6.2-sol', wire_api: 'responses' },
      [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Check flow' }],
      [{ type: 'function', function: { name: 'read_flow_script', description: 'Read', parameters: { type: 'object', properties: {} } } }],
      null,
      4096,
      { stream: true, reasoningEffort: 'high' },
    );
    assert.equal(respPayload.instructions, 'Rules');
    assert.equal(respPayload.reasoning?.effort, 'high');
    assert.equal(respPayload.tools[0].name, 'read_flow_script');

    const streamRes = await llm.chatStream(
      { kind: 'openai', base_url: `http://127.0.0.1:${port}/v1`, api_key: 'sk-test', model: 'gpt-6.2-sol', wire_api: 'responses' },
      [{ role: 'user', content: 'hi' }],
      null,
      { reasoningEffort: 'high' },
    );
    assert.equal(streamRes.error, undefined);
    assert.equal(streamRes.thinking, '先分析脚本结构');
    assert.equal(streamRes.text, '好的，我来局部修改。');
    assert.equal(streamRes.tool_calls.length, 1);
    assert.equal(streamRes.tool_calls[0].name, 'read_flow_script');
    assert.deepEqual(streamRes.tool_calls[0].arguments, { flow_id: 'f_1', outline_only: true });
    assert.equal(streamRes.usage.cached_tokens, 700);
    assert.equal(streamRes.usage.reasoning_tokens, 50);

    // 3. P2 web_fetch disabled by default & SSRF guard blocks private/loopback/file URLs
    const disabledRes = await toolkit.runTool('web_fetch', { url: 'https://example.com' });
    assert.equal(disabledRes.ok, false);
    assert.match(disabledRes.error, /默认关闭/);

    // Verify tool visibility toggle in agent-tools
    assert.equal(getActiveToolSchemas({ mode: 'act', enableWebFetch: false }).some((t) => t.function.name === 'web_fetch'), false);
    assert.equal(getActiveToolSchemas({ mode: 'act', enableWebFetch: true }).some((t) => t.function.name === 'web_fetch'), true);

    await assert.rejects(() => assertSafePublicUrl('http://127.0.0.1:8737/api/config', { skipDns: true }), /内网|回环/);
    await assert.rejects(() => assertSafePublicUrl('http://localhost/secret', { skipDns: true }), /本机|内网/);
    await assert.rejects(() => assertSafePublicUrl('http://192.168.1.1/admin', { skipDns: true }), /内网|回环/);
    await assert.rejects(() => assertSafePublicUrl('file:///C:/Windows/win.ini', { skipDns: true }), /仅允许 http\/https/);

    const parsedHtml = htmlToReadableText('<html><head><title>Wiki</title><style>.x{}</style><script>alert(1)</script></head><body><h1>Boss Guide</h1><p>HP: 100 &amp; Shield</p></body></html>');
    assert.equal(parsedHtml.title, 'Wiki');
    assert.match(parsedHtml.text, /# Boss Guide/);
    assert.match(parsedHtml.text, /HP: 100 & Shield/);
    assert.doesNotMatch(parsedHtml.text, /alert/);

    await runner.shutdown();
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Live-benchmark regressions: knowledge prompt injection, reasoning maxTokens & Fail-Loud truncation/malformed-args, empty create_script_flow, multi-keyword searchSdk', async () => {
  const { searchSdk, listRecipes } = require('../src/shared/sdk-registry');

  // 1. Multi-keyword searchSdk & listRecipes must fall back to ranked OR instead of returning 0 hits
  const sdkRes = searchSdk('ocr region scale 识别文字 findText');
  assert.equal(sdkRes.ok, true);
  assert.equal(sdkRes.match_mode, 'relaxed_or');
  assert.ok(sdkRes.total > 0, 'multi-keyword searchSdk must return ranked OR matches');
  assert.ok(sdkRes.items.some((it) => /ocr|findText/i.test(it.name)), 'must recall meo.ocr / meo.findText');

  const recRes = listRecipes('扫购 购物车 商店');
  assert.equal(recRes.ok, true);
  assert.ok(recRes.total > 0, 'multi-keyword listRecipes must recall shop sweeper recipe');

  const dir = mkTmp();
  try {
    const configStore = createConfigStore(dir);
    configStore.saveConfig({
      providers: [{
        id: 'p_reason',
        name: 'DeepSeek Flash Mock',
        kind: 'openai',
        base_url: 'http://127.0.0.1:9999/v1',
        api_key: 'k',
        model: 'deepseek-flash',
        reasoning: true,
        reasoning_effort: 'high',
      }],
      active_provider: 'p_reason',
    });
    const projectStore = createProjectStore(dir);
    const proj = projectStore.create({ id: 'ap-test', name: '测试项目' });
    projectStore.upsertKnowledge(proj.id, {
      title: '长按 W 自动前进机制',
      category: 'controls',
      content: '持续按住 W 会触发自动持续前进，严禁长按。',
      verification: 'user_confirmed',
    });
    const storage = createStorage(dir, { projectStore });
    const toolkit = createToolkit({ storage, projectStore, runner: {}, configStore, llm, broadcast: () => {} });

    // 2. create_script_flow must Fail-Loud on empty script (never create broken flow)
    const emptyCreate = await toolkit.runTool('create_script_flow', { name: '空脚本', script: '   ' });
    assert.equal(emptyCreate.ok, false);
    assert.match(emptyCreate.error, /缺少非空的 script/);
    assert.equal((await storage.listFlows({ project: proj.id })).length, 0);

    // 3. Assistant must inject projectStore.listKnowledge into system prompt, request >= 32768 maxTokens for reasoning,
    //    intercept malformed {_raw} tool args BEFORE runTool, and Fail-Loud on empty length-truncated turns.
    const sessionStore = createAgentSessionStore({ dataDir: dir, storage });
    let capturedSystemPrompt = '';
    let capturedMaxTokens = 0;
    let runToolCalled = false;
    const spyToolkit = {
      ...toolkit,
      runTool: async (...a) => { runToolCalled = true; return toolkit.runTool(...a); },
    };

    // Case A: Empty length truncation -> Fail-Loud error (NOT fake "已完成。")
    const ctrlTrunc = createAssistantController({
      storage,
      projectStore,
      configStore,
      llm: {
        ...llm,
        chatStream: async (_prov, messages, _tools, opts) => {
          capturedSystemPrompt = messages[0]?.content || '';
          capturedMaxTokens = opts.maxTokens;
          return { text: '', thinking: 'long reasoning...', tool_calls: [], stop_reason: 'length', usage: { reasoning_tokens: 65536, output_tokens: 65536 } };
        },
      },
      runner: {},
      toolkit: spyToolkit,
      sessionStore,
    });
    const truncEvs = [];
    for await (const ev of ctrlTrunc.runTurn({ userMessage: '写脚本', projectId: proj.id, mode: 'act' })) {
      truncEvs.push(ev);
    }
    assert.match(capturedSystemPrompt, /长按 W 自动前进机制/, 'projectStore.listKnowledge must be injected into system prompt');
    assert.ok(capturedMaxTokens >= 32768, `reasoning model maxTokens must be >= 32768, got ${capturedMaxTokens}`);
    const truncErr = truncEvs.find((e) => e.type === 'error');
    assert.ok(truncErr && /截断/.test(truncErr.message), 'empty stop_reason=length must emit explicit truncation error');

    // Case B: Malformed {_raw} tool JSON must be rejected before executing runTool
    let callCount = 0;
    const ctrlMalformed = createAssistantController({
      storage,
      projectStore,
      configStore,
      llm: {
        ...llm,
        chatStream: async () => {
          callCount += 1;
          if (callCount === 1) {
            return {
              text: '',
              thinking: '',
              tool_calls: [{ id: 'tc_bad', name: 'create_script_flow', arguments: { _raw: '{"name":"cut_off' } }],
              stop_reason: 'length',
            };
          }
          return { text: '收到报错，我改用精简参数。', thinking: '', tool_calls: [] };
        },
      },
      runner: {},
      toolkit: spyToolkit,
      sessionStore,
    });
    const malEvs = [];
    for await (const ev of ctrlMalformed.runTurn({ userMessage: '新建流', projectId: proj.id, mode: 'act' })) {
      malEvs.push(ev);
    }
    assert.equal(runToolCalled, false, 'runTool MUST NOT be invoked when tool arguments failed JSON parsing (_raw)');
    const badRes = malEvs.find((e) => e.type === 'tool_result' && e.name === 'create_script_flow');
    assert.ok(badRes && badRes.ok === false && /JSON 解析失败/.test(badRes.error));

    // 4. apply_ops.update_flow supports nested `updates.target` & Fails Loud on empty/unknown fields
    const targetFlow = await storage.createFlow({
      name: 'WindowTargetTest',
      project: proj.id,
      mode: 'script',
      script: 'meo.log("ok");',
      window_title: 'OldTitle',
    });
    const opRes = await toolkit.runTool('apply_ops', {
      flow_id: targetFlow.id,
      ops: [{ op: 'update_flow', updates: { target: { window_title: 'AzurPromilia', hwnd: 0 }, reference_width: 1920, reference_height: 1080 } }],
    });
    assert.equal(opRes.ok, true);
    const reloaded = await storage.loadFlow(targetFlow.id);
    assert.equal(reloaded.target.window_title, 'AzurPromilia');
    assert.equal(reloaded.target.reference_width, 1920);
    assert.equal(reloaded.target.reference_height, 1080);

    const noopRes = await toolkit.runTool('apply_ops', {
      flow_id: targetFlow.id,
      ops: [{ op: 'update_flow', bogus_field: 123 }],
    });
    assert.equal(noopRes.ok, false, 'apply_ops.update_flow with zero recognized fields must Fail-Loud');
    assert.match(noopRes.error, /未提供任何可识别的有效字段/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspect_screen_region scales coordinates accurately when reference_width/height differs from image_size', async () => {
  const dir = mkTmp();
  const runner = createRunner({
    storage: createStorage(dir, { projectStore: createProjectStore(dir) }),
    configStore: createConfigStore(dir),
    llm,
    broadcast: () => {},
  });
  try {
    // Build a minimal 600x338 uncompressed 24-bit BMP: left half black, right half red (#ff0000)
    const w = 600;
    const h = 338;
    const rowStride = Math.ceil((w * 3) / 4) * 4;
    const pixelBytes = rowStride * h;
    const bmp = Buffer.alloc(54 + pixelBytes, 0);
    bmp.write('BM', 0);
    bmp.writeUInt32LE(54 + pixelBytes, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(w, 18);
    bmp.writeInt32LE(h, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(pixelBytes, 34);
    for (let y = 0; y < h; y += 1) {
      const rowOff = 54 + y * rowStride;
      for (let x = 400; x < w; x += 1) {
        bmp[rowOff + x * 3 + 0] = 0;   // B
        bmp[rowOff + x * 3 + 1] = 0;   // G
        bmp[rowOff + x * 3 + 2] = 255; // R
      }
    }
    const b64 = bmp.toString('base64');

    // Reference coordinate (1600, 540) on 1920x1080 maps to (500, 169) on 600x338 -> inside red band (x>=400)
    const res = await runner.inspectScreenRegion({
      image_base64: b64,
      x: 1600,
      y: 540,
      region: '1440,360,320,360',
      color: '#ff0000',
      tolerance: 20,
      reference_width: 1920,
      reference_height: 1080,
      include_ocr: false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.scaled, true);
    assert.equal(res.reference_width, 1920);
    assert.equal(res.reference_height, 1080);
    assert.deepEqual(res.image_size, { width: 600, height: 338 });
    const pt = res.pixel_samples.find((s) => s.label === 'point');
    assert.ok(pt, 'point sample must exist');
    assert.equal(pt.r, 255);
    assert.equal(pt.g, 0);
    assert.equal(pt.b, 0);
    assert.ok(Math.abs(pt.x - 1600) <= 4, `expected unprojected x ~1600, got ${pt.x}`);
    assert.ok(Math.abs(pt.y - 540) <= 4, `expected unprojected y ~540, got ${pt.y}`);
    assert.ok(res.color_ratio && res.color_ratio.ratio > 0.95, `expected red ratio > 0.95, got ${res.color_ratio?.ratio}`);
    assert.ok(Math.abs(res.color_ratio.center_x - 1600) <= 10, `expected unprojected color center_x ~1600, got ${res.color_ratio.center_x}`);
  } finally {
    await runner.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Modern Agent Guardrails: /goal unbounded autonomous mode, 250-round normal fuse & semantic doom-loop detector', async () => {
  const dir = mkTmp();
  try {
    const configStore = createConfigStore(dir);
    configStore.saveConfig({
      providers: [{ id: 'p_m', name: 'Mock', kind: 'openai', base_url: 'http://127.0.0.1:9999/v1', api_key: 'k', model: 'gpt-4.1' }],
      active_provider: 'p_m',
      assistant: { max_tool_rounds: 30 }, // Legacy 30 saved in old config.json must upgrade to 250 in Act mode
    });
    const projectStore = createProjectStore(dir);
    const storage = createStorage(dir, { projectStore });
    const toolkit = createToolkit({ storage, projectStore, runner: { listWindows: async () => ({ ok: true, windows: [] }) }, configStore, llm, broadcast: () => {} });
    const sessionStore = createAgentSessionStore({ dataDir: dir, storage });

    // 1. /goal slash command activates Goal mode, persists on session, injects Goal prompt, and exceeds 65 rounds cleanly (no cap)
    let goalStep = 0;
    let goalSysPrompt = '';
    const goalCtrl = createAssistantController({
      storage,
      projectStore,
      configStore,
      llm: {
        ...llm,
        chatStream: async (_prov, messages) => {
          goalStep += 1;
          if (goalStep === 1) goalSysPrompt = messages[0]?.content || '';
          if (goalStep <= 65) {
            return {
              text: '',
              thinking: '',
              tool_calls: [{ id: `g_${goalStep}`, name: 'search_sdk', arguments: { query: `step_${goalStep}` } }],
            };
          }
          return { text: '目标已彻底达成并验证通过。', thinking: '', tool_calls: [] };
        },
      },
      runner: {},
      toolkit,
      sessionStore,
    });
    const goalEvs = [];
    let goalSid = '';
    for await (const ev of goalCtrl.runTurn({ userMessage: '/goal 完成 65 步持久自主攻关', projectId: 'global', mode: 'act' })) {
      goalEvs.push(ev);
      if (ev.type === 'start') goalSid = ev.session_id;
    }
    const startEv = goalEvs.find((e) => e.type === 'start');
    assert.equal(startEv.mode, 'goal');
    assert.equal(startEv.goal_mode, true);
    assert.match(goalSysPrompt, /Goal 持久自主模式/);
    assert.equal(sessionStore.getSessionMeta(goalSid).mode, 'goal');
    assert.equal(goalStep, 66, 'Goal mode must NOT be capped at 30 or 60 rounds');
    const goalFinal = goalEvs.find((e) => e.type === 'message');
    assert.match(goalFinal.content, /彻底达成/);

    // 2. Normal Act mode upgrades legacy 30 -> 250 extreme safety fuse (runs 35 distinct steps without stopping at 30)
    let actStep = 0;
    const actCtrl = createAssistantController({
      storage,
      projectStore,
      configStore,
      llm: {
        ...llm,
        chatStream: async () => {
          actStep += 1;
          if (actStep <= 35) {
            return { text: '', thinking: '', tool_calls: [{ id: `a_${actStep}`, name: 'search_sdk', arguments: { query: `q_${actStep}` } }] };
          }
          return { text: '35 步顺利完成。', thinking: '', tool_calls: [] };
        },
      },
      runner: {},
      toolkit,
      sessionStore,
    });
    const actEvs = [];
    for await (const ev of actCtrl.runTurn({ userMessage: '执行常规 35 步任务', projectId: 'global', mode: 'act' })) actEvs.push(ev);
    assert.equal(actStep, 36, 'Normal Act mode must not stop at legacy 30 rounds');
    assert.match(actEvs.find((e) => e.type === 'message').content, /35 步顺利完成/);

    // 3. Semantic Doom-Loop Detector: 3 identical calls inject reflection hint; 5 identical calls abort in Act mode
    let loopStep = 0;
    const loopCtrl = createAssistantController({
      storage,
      projectStore,
      configStore,
      llm: {
        ...llm,
        chatStream: async () => {
          loopStep += 1;
          return { text: '', thinking: '', tool_calls: [{ id: `l_${loopStep}`, name: 'search_sdk', arguments: { query: 'same_stuck_query' } }] };
        },
      },
      runner: {},
      toolkit,
      sessionStore,
    });
    const loopEvs = [];
    for await (const ev of loopCtrl.runTurn({ userMessage: '模拟原地空转', projectId: 'global', mode: 'act' })) loopEvs.push(ev);
    const toolResults = loopEvs.filter((e) => e.type === 'tool_result');
    assert.ok(toolResults.some((r) => /防空转检测/.test(r.preview || '')), '3rd identical call must inject reflection nudge');
    const doomErr = loopEvs.find((e) => e.type === 'error');
    assert.ok(doomErr && /死循环语义熔断/.test(doomErr.message), '5th identical call in Act mode must trip doom-loop fuse');
    assert.equal(loopStep, 5);

    // 4. Stateful live pollers (list_windows) must NOT false-trip identical-call doom-loop
    let pollStep = 0;
    const pollCtrl = createAssistantController({
      storage,
      projectStore,
      configStore,
      llm: {
        ...llm,
        chatStream: async () => {
          pollStep += 1;
          if (pollStep <= 6) {
            return { text: '', thinking: '', tool_calls: [{ id: `p_${pollStep}`, name: 'list_windows', arguments: {} }] };
          }
          return { text: '轮询 6 次窗口完成。', thinking: '', tool_calls: [] };
        },
      },
      runner: {},
      toolkit,
      sessionStore,
    });
    const pollEvs = [];
    for await (const ev of pollCtrl.runTurn({ userMessage: '轮询窗口', projectId: 'global', mode: 'act' })) pollEvs.push(ev);
    assert.equal(pollEvs.find((e) => e.type === 'error'), undefined, 'stateful poll tools must not trigger identical-call doom-loop');
    assert.equal(pollStep, 7);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Full-Auto policy + trash backup, AI Review takeover & External<->Built-in Agent bidirectional bridge', async () => {
  const { createSupervisor, READ_ONLY_TOOL_NAMES } = require('../src/backend/supervisor');
  const { createAgentBridge } = require('../src/backend/agent-bridge');
  const { createCollectionStore } = require('../src/backend/collections');

  // 1. Permission matrix: full_auto allows destructive + live_exec; delete_node is reversible write; Plan still blocks
  assert.equal(checkToolPermission({ name: 'delete_flow', mode: 'act', approvalPolicy: 'full_auto' }).allowed, true);
  assert.equal(checkToolPermission({ name: 'run_flow', mode: 'goal', approvalPolicy: 'full_auto' }).allowed, true);
  assert.equal(checkToolPermission({ name: 'delete_flow', mode: 'plan', approvalPolicy: 'full_auto' }).allowed, false);
  assert.equal(checkToolPermission({ name: 'delete_node', mode: 'act', approvalPolicy: 'auto_all' }).allowed, true);

  // Anti-recursion guard: run_builtin_agent/get_builtin_agent_session/respond_builtin_agent MUST NOT be exposed to Built-in Agent
  const builtinSchemas = getActiveToolSchemas({ mode: 'goal', activeGroups: ['live_run', 'explore_vision', 'flow_management', 'autotasks'] });
  const builtinNames = new Set(builtinSchemas.map((t) => t.function.name));
  assert.equal(builtinNames.has('run_builtin_agent'), false);
  assert.equal(builtinNames.has('get_builtin_agent_session'), false);
  assert.equal(builtinNames.has('respond_builtin_agent'), false);
  assert.equal(builtinNames.has('handoff_to_external_agent'), true, 'Built-in Agent must have handoff_to_external_agent');
  assert.equal(READ_ONLY_TOOL_NAMES.has('read_flow_script'), true);
  assert.equal(READ_ONLY_TOOL_NAMES.has('test_vision_offline'), true);

  const dir = mkTmp();
  try {
    const configStore = createConfigStore(dir);
    configStore.saveConfig({
      providers: [{ id: 'p_m', name: 'Mock', kind: 'openai', base_url: 'http://127.0.0.1:9999/v1', api_key: 'k', model: 'gpt-4.1' }],
      active_provider: 'p_m',
      assistant: { approval_policy: 'full_auto' },
    });
    assert.equal(configStore.loadConfig().assistant.approval_policy, 'full_auto');

    const projectStore = createProjectStore(dir);
    const storage = createStorage(dir, { projectStore });
    const collectionStore = createCollectionStore({ dataDir: dir });
    const flow = await storage.createFlow({ name: '待删除测试流', project: 'global', mode: 'script', script: 'meo.log("hi");' });

    // 2. deleteFlow soft-backups into data/.trash/flows/ before unlinking
    const delOk = await storage.deleteFlow(flow.id);
    assert.equal(delOk, true);
    const trashDir = path.join(dir, '.trash', 'flows');
    assert.equal(fs.existsSync(trashDir), true);
    assert.ok(fs.readdirSync(trashDir).some((f) => f.startsWith(`${flow.id}.`)), 'deleted flow must be backed up in .trash/flows/');

    // 3. Wire supervisor + agentBridge + toolkit + assistantController for E2E bridge + takeover test
    const flow2 = await storage.createFlow({ name: '审查接管测试流', project: 'global', mode: 'script', script: 'meo.log("v1");' });
    const mockRunner = {
      getRun: () => null,
      activeSummary: () => null,
      listWindows: async () => ({ ok: true, windows: [] }),
      captureScreenshot: async () => ({ ok: false, error: 'no window' }),
      setReviewHandler: () => {},
      start: async () => ({ ok: true, run_id: 'run_mock_bg', status: 'running' }),
    };
    const agentBridge = createAgentBridge({ dataDir: dir, storage, projectStore, collectionStore, configStore, runner: mockRunner, broadcast: () => {} });
    let supervisor = null;
    let assistantController = null;
    const toolkit = createToolkit({
      storage,
      projectStore,
      collectionStore,
      agentBridge,
      runner: mockRunner,
      configStore,
      llm,
      broadcast: () => {},
      getSupervisor: () => supervisor,
      getAssistantController: () => assistantController,
    });
    const sessionStore = createAgentSessionStore({ dataDir: dir, storage });
    let step = 0;
    assistantController = createAssistantController({
      storage,
      projectStore,
      collectionStore,
      agentBridge,
      configStore,
      llm: {
        ...llm,
        chatStream: async () => {
          step += 1;
          if (step === 1) {
            return {
              text: '',
              thinking: '',
              tool_calls: [{ id: 't_ho', name: 'handoff_to_external_agent', arguments: { title: '引擎边界阻塞', reason: '需要外部 Agent 改源码' } }],
            };
          }
          return { text: '已打包并转交给外置 Agent。', thinking: '', tool_calls: [] };
        },
      },
      runner: mockRunner,
      toolkit,
      sessionStore,
    });
    supervisor = createSupervisor({
      storage,
      configStore,
      llm: { ...llm, chat: async () => ({ text: '诊断完成', tool_calls: [] }) },
      runner: mockRunner,
      toolkit,
      broadcast: () => {},
      dataDir: dir,
      agentBridge,
      getAssistantController: () => assistantController,
    });

    // External MCP -> Built-in Agent: run_builtin_agent (sync wait_sec=5) -> Built-in calls handoff_to_external_agent -> completes!
    const runRes = await toolkit.runTool('run_builtin_agent', {
      message: '尝试处理并在阻塞时转交外置 Agent',
      flow_id: flow2.id,
      mode: 'act',
      approval_policy: 'full_auto',
      wait_sec: 5,
    });
    assert.equal(runRes.ok, true);
    assert.ok(runRes.session_id, 'must return session_id');
    assert.equal(runRes.status, 'done');
    assert.match(runRes.last_message, /转交给外置 Agent/);

    // Verify get_builtin_agent_session reports timeline & handoff created a real agent_bridge task!
    const snap = await toolkit.runTool('get_builtin_agent_session', { session_id: runRes.session_id });
    assert.equal(snap.ok, true);
    assert.ok(snap.recent_tools.some((t) => t.name === 'handoff_to_external_agent' && t.ok));
    assert.ok(agentBridge.listTasks().length >= 1, 'handoff_to_external_agent must create a durable agent_bridge task');

    // 4. AI Review -> Built-in Agent Takeover binds durable session & stores agent_session_id on review record
    const rev = await supervisor.review({ flow_id: flow2.id, reason: '测试卡死告警', source: 'manual', dispatch: false });
    const takeover = await supervisor.takeoverInBuiltinAgent(rev.id, { mode: 'act', auto_run: false });
    assert.equal(takeover.ok, true);
    assert.ok(takeover.session?.id);
    assert.equal(takeover.review.agent_session_id, takeover.session.id);
    assert.match(takeover.takeover_prompt, new RegExp(flow2.id));

    supervisor.shutdown();
    agentBridge.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
