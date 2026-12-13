import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createProjectStore } = require('../src/backend/projects');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createCollectionStore } = require('../src/backend/collections');
const { createAgentBridge } = require('../src/backend/agent-bridge');
const { createToolkit } = require('../src/backend/tools');
const { createSupervisor } = require('../src/backend/supervisor');
const { startBackendServer } = require('../src/backend/server');

// 1x1 valid PNGs (red and green)
const RED_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const GREEN_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('CollectionStore: dual raw/annotated storage, promote clean crop to assets, and save extracted JSON/CSV configs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-col-'));
  try {
    const projectStore = createProjectStore(tmpDir);
    const storage = createStorage(tmpDir, { projectStore });
    const broadcasts = [];
    const colStore = createCollectionStore({
      dataDir: tmpDir,
      storage,
      broadcast: (e) => broadcasts.push(e),
    });

    const col = colStore.create({ name: '背包素材收集', project: 'global', goal: '提取背包道具与按钮素材' });
    assert.ok(col.id.startsWith('col_'));

    const added = await colStore.addItem(col.id, {
      title: '体力药水图标',
      role: 'template_asset',
      note: '点击使用体力药水',
      source_kind: 'window_client',
      window_title: 'GameClient',
      window_size: { width: 1280, height: 720 },
      width: 48,
      height: 48,
      crop: { x: 100, y: 200, w: 48, h: 48 },
      pixel_samples: [{ index: 1, x: 124, y: 224, hex: '#ff3300', rgb: [255, 51, 0] }],
      annotations: [{ type: 'pin', index: 1, x: 124, y: 224, hex: '#ff3300' }],
      ocr_text: '体力药水 x12',
      raw_base64: RED_PNG_B64,
      annotated_base64: GREEN_PNG_B64,
    });

    assert.equal(added.collection.items.length, 1);
    const item = added.item;
    assert.equal(item.crop.cx, 124);
    assert.equal(item.crop.cy, 224);
    assert.notEqual(item.raw_file, item.annotated_file);
    assert.ok(fs.existsSync(item.raw_path));
    assert.ok(fs.existsSync(item.annotated_path));

    // Promote clean raw crop to assets
    const promo = await colStore.promoteItemToAsset(col.id, item.id, 'stamina_potion.png');
    assert.equal(promo.ok, true);
    assert.equal(promo.asset.name, 'stamina_potion.png');
    const savedAsset = await storage.readAsset('stamina_potion.png');
    assert.equal(savedAsset.base64, RED_PNG_B64, 'promoted asset must use clean raw crop without annotations');

    // Save extracted CSV config
    const csvRes = await colStore.saveExtractedConfig({
      filename: 'bag_items',
      format: 'csv',
      content: [
        { name: '体力药水', count: 12 },
        { name: '强化石', count: 85 },
      ],
    });
    assert.equal(csvRes.ok, true);
    assert.equal(csvRes.filename, 'bag_items.csv');
    const csvText = fs.readFileSync(csvRes.path, 'utf8');
    assert.ok(csvText.includes('体力药水,12'));
    assert.ok(csvText.includes('强化石,85'));

    // Save extracted JSON config
    const jsonRes = await colStore.saveExtractedConfig({
      filename: 'bag_items.json',
      format: 'json',
      content: { items: [{ name: '体力药水', count: 12 }] },
    });
    assert.equal(jsonRes.ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(jsonRes.path, 'utf8')).items[0].count, 12);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgentBridge & Local-Agent Supervisor: zero-API review + batch material handoff + window_paste dispatch + MCP review submit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-bridge-'));
  let sup = null;
  let bridge = null;
  try {
    const projectStore = createProjectStore(tmpDir);
    const storage = createStorage(tmpDir, { projectStore });
    const configStore = createConfigStore(tmpDir);
    // Explicitly NO API providers configured! Default mode is local_agent.
    assert.equal(configStore.getAgentBridgeConfig().mode, 'local_agent');

    const flow = await storage.createFlow({ name: '本地Agent测试流', project: 'global' });
    flow.nodes.push({ id: 'n_wait', type: 'control.delay', x: 320, y: 180, title: '等待', values: { seconds: 1 } });
    flow.edges.push({ id: 'e1', source: flow.nodes[0].id, sourceHandle: 'out', target: 'n_wait', targetHandle: 'in' });
    await storage.saveFlow(flow);

    const actions = [];
    let paused = false;
    let resumed = false;
    const fakeRun = {
      run_id: 'run_agent_1',
      flow_id: flow.id,
      flow_name: flow.name,
      status: 'running',
      dry_run: true,
      started_at: Date.now() - 15000,
      steps: 4,
      variables: { retry: 2 },
      options: {},
      stats: { current_node: 'n_wait', current_title: '等待', last_window_title: 'GameWin' },
      history: [{ type: 'log', ts: Date.now(), level: 'warn', node_id: 'n_wait', message: 'OCR 超时' }],
    };
    const fakeRunner = {
      listWindows: async () => ({
        windows: [
          { hwnd: 1001, title: 'Antigravity - AgentProject', client_width: 1400, client_height: 900 },
          { hwnd: 1002, title: 'Cindy Desktop Harness', client_width: 1200, client_height: 800 },
          { hwnd: 1003, title: '妙妙助手 · Meo Assistant', client_width: 1440, client_height: 900 },
        ],
      }),
      focusWindow: async (hwnd) => { actions.push({ op: 'focus', hwnd }); return { ok: true }; },
      setClipboard: async (txt) => { actions.push({ op: 'clipboard', len: txt.length }); return { ok: true }; },
      sendCombo: async (combo) => { actions.push({ op: 'combo', combo }); return { ok: true }; },
      sendKey: async (key) => { actions.push({ op: 'key', key }); return { ok: true }; },
      beep: async () => ({ ok: true }),
      captureScreenshot: async () => ({ ok: true, image_base64: RED_PNG_B64, mime: 'image/png', window: { title: 'GameWin' } }),
      activeSummary: () => fakeRun,
      activeRuns: () => [fakeRun],
      getStats: () => fakeRun.stats,
      getRun: () => fakeRun,
      pause: () => { paused = true; return true; },
      resume: () => { resumed = true; return true; },
      stop: async () => true,
      start: async () => ({ run_id: 'run_2' }),
      onEvent: () => () => {},
      healthInfo: async () => ({ helper: true, ocr: true }),
    };

    const noApiLlm = { providerReady: () => false };
    const colStore = createCollectionStore({ dataDir: tmpDir, storage });
    bridge = createAgentBridge({
      dataDir: tmpDir,
      storage,
      projectStore,
      collectionStore: colStore,
      configStore,
      runner: fakeRunner,
    });

    const toolkit = createToolkit({
      storage,
      projectStore,
      collectionStore: colStore,
      agentBridge: bridge,
      runner: fakeRunner,
      configStore,
      llm: noApiLlm,
      getSupervisor: () => sup,
    });

    sup = createSupervisor({
      storage,
      configStore,
      llm: noApiLlm,
      runner: fakeRunner,
      toolkit,
      dataDir: tmpDir,
      agentBridge: bridge,
    });

    // 1. Agent discovery detects Antigravity & Cindy, filters out MeoAssistant itself
    const disc = await bridge.discoverAgents();
    assert.ok(disc.agents.some((a) => a.preset_id === 'antigravity' && a.hwnd === 1001));
    assert.ok(disc.agents.some((a) => a.preset_id === 'cindy' && a.hwnd === 1002));
    assert.ok(!disc.windows.some((w) => w.hwnd === 1003));

    // 2. Batch material collection handoff & window_paste dispatch to Antigravity
    const col = colStore.create({ name: '副本逻辑收集', project: 'global', intent: 'understand_and_build' });
    await colStore.addItem(col.id, {
      title: '进本按钮',
      role: 'ui_explain',
      note: '点击这里进入副本',
      crop: { x: 400, y: 500, w: 120, h: 40 },
      raw_base64: RED_PNG_B64,
      annotated_base64: GREEN_PNG_B64,
    });
    const task = await bridge.createHandoff({
      kind: 'material_bundle',
      collection_id: col.id,
      project: 'global',
      goal: '根据收集画面搭建自动刷本流程',
      intent: 'understand_and_build',
    });
    assert.ok(fs.existsSync(task.brief_path));
    assert.ok(fs.existsSync(task.manifest_path));
    const briefText = fs.readFileSync(task.brief_path, 'utf8');
    assert.ok(briefText.includes('进本按钮'));
    assert.ok(briefText.includes('400,500,120,40'));

    const disp = await bridge.dispatchHandoff(task.id, {
      delivery: 'window_paste',
      hwnd: 1001,
      auto_submit: true,
    });
    assert.equal(disp.ok, true);
    assert.deepEqual(actions.map((a) => a.op), ['clipboard', 'focus', 'combo', 'key']);
    assert.equal(actions[1].hwnd, 1001);
    assert.equal(actions[2].combo, 'ctrl+v');
    assert.equal(actions[3].key, 'enter');

    // 3. Local-Agent Supervisor review works with ZERO API key!
    const rev = await sup.review({
      run_id: 'run_agent_1',
      flow_id: flow.id,
      reason: '手动审查',
      source: 'manual',
    });
    assert.equal(rev.status, 'awaiting_agent');
    assert.equal(rev.backend, 'agent');
    assert.ok(rev.handoff_id);
    assert.equal(paused, true);

    // 4. Local Agent pulls task via toolkit (MCP) and submits review result
    const pulled = await toolkit.runTool('get_agent_task', { task_id: rev.handoff_id, include_images: true });
    assert.equal(pulled.ok, true);
    assert.equal(pulled._images.length, 1);
    assert.ok(pulled.brief.includes(rev.id));

    const submitted = await toolkit.runTool('submit_review_result', {
      review_id: rev.id,
      diagnosis: '等待时间过短，建议改为 3 秒',
      severity: 'warn',
      decision: 'continue',
      proposal: {
        flow_id: flow.id,
        summary: '延长等待为 3 秒',
        ops: [{ op: 'update_node', node_id: 'n_wait', values: { seconds: 3 } }],
      },
      agent_name: 'Antigravity',
    });
    assert.equal(submitted.ok, true);
    assert.equal(submitted.review.status, 'done');
    assert.equal(resumed, true, 'submitting continue decision must resume paused run');

    const linkedTask = bridge.getTask(rev.handoff_id);
    assert.equal(linkedTask.status, 'completed');

    const applied = await sup.applyReview(rev.id);
    assert.equal(applied.ok, true);
    const updatedFlow = await storage.loadFlow(flow.id);
    assert.equal(updatedFlow.nodes.find((n) => n.id === 'n_wait').values.seconds, 3);
  } finally {
    sup?.shutdown();
    bridge?.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP stdio server: get_agent_task returns multi-image blocks and promotes collection item end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-mcp-bridge-'));
  const server = await startBackendServer({ port: 0, dataDir: tmpDir });
  let mcp = null;
  try {
    // Create collection with 2 items via HTTP REST API
    const colResp = await fetch(`${server.baseUrl}/api/collections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'MCP测试素材袋', project: 'global', intent: 'extract_config' }),
    }).then((r) => r.json());
    assert.equal(colResp.ok, true);
    const colId = colResp.collection.id;

    const item1 = await fetch(`${server.baseUrl}/api/collections/${colId}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '商城页1',
        role: 'data_extract',
        note: '提取商品名称与价格',
        raw_base64: RED_PNG_B64,
        annotated_base64: GREEN_PNG_B64,
      }),
    }).then((r) => r.json());
    assert.equal(item1.ok, true);

    const item2 = await fetch(`${server.baseUrl}/api/collections/${colId}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '购买按钮',
        role: 'template_asset',
        raw_base64: RED_PNG_B64,
      }),
    }).then((r) => r.json());
    assert.equal(item2.ok, true);

    const pushResp = await fetch(`${server.baseUrl}/api/collections/${colId}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delivery: 'mcp_queue', goal: '提取商品配置并收入购买按钮素材' }),
    }).then((r) => r.json());
    assert.equal(pushResp.ok, true);
    const taskId = pushResp.task.id;

    // Spawn real bin/mcp-server.js and verify multi-image response
    const mcpPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../bin/mcp-server.js');
    mcp = spawn(process.execPath, [mcpPath, '--api', server.baseUrl], { stdio: ['pipe', 'pipe', 'pipe'] });

    const rpc = (method, params = {}) => new Promise((resolve, reject) => {
      const id = Math.floor(Math.random() * 1e9);
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.id === id) {
            mcp.stdout.off('data', onData);
            resolve(msg);
          }
        }
      };
      mcp.stdout.on('data', onData);
      mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 8000);
    });

    const listRes = await rpc('tools/call', { name: 'list_agent_tasks', arguments: {} });
    const listData = JSON.parse(listRes.result.content[0].text);
    assert.ok(listData.tasks.some((t) => t.id === taskId));

    const detailRes = await rpc('tools/call', {
      name: 'get_agent_task',
      arguments: { task_id: taskId, include_images: true },
    });
    const imageBlocks = detailRes.result.content.filter((b) => b.type === 'image');
    assert.equal(imageBlocks.length, 2, 'MCP get_agent_task must return native image blocks for all collected items');

    const promoRes = await rpc('tools/call', {
      name: 'promote_collection_item',
      arguments: { collection_id: colId, item_id: item2.item.id, asset_name: 'btn_buy.png' },
    });
    const promoData = JSON.parse(promoRes.result.content[0].text);
    assert.equal(promoData.ok, true);
    assert.equal(promoData.asset.name, 'btn_buy.png');

    const doneRes = await rpc('tools/call', {
      name: 'complete_agent_task',
      arguments: { task_id: taskId, summary: '已提取配置并收入 btn_buy.png' },
    });
    const doneData = JSON.parse(doneRes.result.content[0].text);
    assert.equal(doneData.ok, true);
    assert.equal(doneData.task.status, 'completed');
  } finally {
    if (mcp && !mcp.killed) mcp.kill();
    await server.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Collector optimizations: empty role/intent defaults, minimal window_paste prompt without callback, clear & archive', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-col-opt-'));
  const server = await startBackendServer({ port: 0, dataDir: tmpDir });
  try {
    // 1. Default capture hotkeys exist in config
    const cfg = await fetch(`${server.baseUrl}/api/config`).then((r) => r.json());
    assert.equal(cfg.settings.hotkeys.capture_target, 'Ctrl+Alt+1');
    assert.equal(cfg.settings.hotkeys.capture_focused, 'Ctrl+Alt+2');
    assert.equal(cfg.settings.hotkeys.capture_focused_add, 'Ctrl+Alt+3');

    // 2. New collection & item default to empty intent & empty role
    const cRes = await fetch(`${server.baseUrl}/api/collections`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '自由整理袋', project: 'global' }),
    }).then((r) => r.json());
    assert.equal(cRes.ok, true);
    assert.equal(cRes.collection.intent, '');
    const colId = cRes.collection.id;

    const iRes = await fetch(`${server.baseUrl}/api/collections/${colId}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: '截图A',
        raw_base64: RED_PNG_B64,
      }),
    }).then((r) => r.json());
    assert.equal(iRes.ok, true);
    assert.equal(iRes.item.role, '');

    // 3. Push with empty intent + clipboard_mcp/window_paste omits complete_agent_task and gives direct image path
    const pRes = await fetch(`${server.baseUrl}/api/collections/${colId}/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delivery: 'clipboard_mcp' }),
    }).then((r) => r.json());
    assert.equal(pRes.ok, true);
    assert.ok(pRes.prompt.includes(iRes.item.raw_path), 'prompt must include direct image path');
    assert.ok(!pRes.prompt.includes('complete_agent_task'), 'interactive paste/clipboard mode must NOT ask agent to call complete_agent_task');

    // 4. One-click archive hides old bag and creates a fresh empty bag
    const archRes = await fetch(`${server.baseUrl}/api/collections/${colId}/archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ create_new: true }),
    }).then((r) => r.json());
    assert.equal(archRes.ok, true);
    assert.equal(archRes.archived_collection.archived, true);
    assert.ok(archRes.next_collection && archRes.next_collection.id !== colId);
    assert.equal(archRes.next_collection.items.length, 0);

    const activeList = await fetch(`${server.baseUrl}/api/collections`).then((r) => r.json());
    assert.ok(!activeList.collections.some((c) => c.id === colId), 'archived collection should not appear in active list');
    const allList = await fetch(`${server.baseUrl}/api/collections?include_archived=1`).then((r) => r.json());
    assert.ok(allList.collections.some((c) => c.id === colId && c.archived === true));

    // 5. One-click clear removes all items & image files cleanly
    const nextId = archRes.next_collection.id;
    await fetch(`${server.baseUrl}/api/collections/${nextId}/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '临时图', raw_base64: GREEN_PNG_B64 }),
    });
    const cleared = await fetch(`${server.baseUrl}/api/collections/${nextId}/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clear_goal: true }),
    }).then((r) => r.json());
    assert.equal(cleared.ok, true);
    assert.equal(cleared.collection.items.length, 0);
  } finally {
    await server.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
