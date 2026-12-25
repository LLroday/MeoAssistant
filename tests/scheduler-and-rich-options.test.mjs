import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { newFlow, addNode, addEdge } = require('../src/shared/flow');
const { effectiveOptions } = require('../src/shared/options');
const { validate } = require('../src/shared/validation');
const { Executor, RunRuntime } = require('../src/engine/executor');
const { createScheduler } = require('../src/backend/scheduler');
const { startBackendServer } = require('../src/backend/server');

test('Rich options: priority_list & strategy_list coerce, validate cleanly, and pass into MeoScript', async () => {
  const flow = newFlow({
    name: '策略配置测试',
    mode: 'script',
    window_title: 'TestWin',
    options: [
      {
        key: 'seed_priority',
        label: '种子优先级',
        type: 'priority_list',
        group: '耕作',
        default: [
          { id: 'wheat', name: '小麦种子', enabled: true },
          { id: 'corn', name: '玉米种子', enabled: false },
        ],
      },
      {
        key: 'smelter_strategy',
        label: '熔炼铺策略',
        type: 'strategy_list',
        group: '生产',
        default: [
          { id: 'charcoal', name: '木炭', enabled: true, requireFullQueue: true, minMaterialCount: 100, maxProductStock: 5000 },
          { id: 'bronze', name: '青铜锭', enabled: true, requireFullQueue: false, minMaterialCount: 50, maxProductStock: 0 },
        ],
      },
    ],
    script: `
      meo.setVar('seed0', meo.opt.seed_priority[0].name);
      meo.setVar('seedCount', meo.opt.seed_priority.length);
      meo.setVar('prod0', meo.opt.smelter_strategy[0].name);
      meo.setVar('reqFull', meo.opt.smelter_strategy[0].requireFullQueue);
      meo.setVar('minMat', meo.opt.smelter_strategy[0].minMaterialCount);
    `,
  });

  const val = validate(flow);
  assert.equal(val.ok, true, val.errors.join('; '));
  assert.equal(val.warnings.length, 0, val.warnings.join('; '));

  const eff = effectiveOptions(flow, {
    seed_priority: JSON.stringify([{ name: '胡萝卜种子', enabled: true }, { name: '番茄种子', enabled: true }]),
  });
  assert.equal(Array.isArray(eff.seed_priority), true);
  assert.equal(eff.seed_priority[0].name, '胡萝卜种子');
  assert.equal(eff.smelter_strategy[0].requireFullQueue, true);

  const host = { emit() {}, async findWindow() { return null; } };
  const rt = new RunRuntime({ runId: 'r1', flow, settings: {}, dryRun: true, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(rt.variables.seed0, '小麦种子');
  assert.equal(rt.variables.seedCount, 2);
  assert.equal(rt.variables.prod0, '木炭');
  assert.equal(rt.variables.reqFull, true);
  assert.equal(rt.variables.minMat, 100);
});

test('Scheduler: persists schedules, deduplicates by flowId, defers on active run, and fires with options', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-sched-'));
  const startedCalls = [];
  let activeFlowIds = [];
  const fakeRunner = {
    activeRuns: () => activeFlowIds.map((id) => ({ flow_id: id, status: 'running' })),
    start: async (flowId, opts) => {
      startedCalls.push({ flowId, opts });
      return { run_id: `run_${startedCalls.length}` };
    },
  };
  const broadcasts = [];
  const sched = createScheduler({
    dataDir: tmpDir,
    runner: fakeRunner,
    storage: null,
    broadcast: (msg) => broadcasts.push(msg),
  });
  try {
    const s1 = await sched.schedule({
      flowId: 'flow_a',
      flowName: '蓝色星原主流程',
      runAt: Date.now() + 60000,
      reason: '熔炼铺最早完成',
      options: { auto_reschedule: true, game_branch: 'cloud' },
      params: { cloud_window_title: '云·蓝色星原' },
    });
    assert.ok(s1.id.startsWith('sched_'));
    assert.equal(sched.list().filter((x) => x.status === 'pending').length, 1);

    // Replace existing for same flowId
    const s2 = await sched.schedule({
      flowId: 'flow_a',
      flowName: '蓝色星原主流程',
      runAt: Date.now() + 10000,
      minDelaySeconds: 5,
      reason: '料理铺最早完成',
      options: { auto_reschedule: true },
    });
    assert.notEqual(s2.id, s1.id);
    assert.equal(sched.list().filter((x) => x.status === 'pending').length, 1);

    // Verify persistence on disk
    assert.equal(fs.existsSync(path.join(tmpDir, 'schedules.json')), true);

    // Trigger while flow_a is already running -> should defer
    activeFlowIds = ['flow_a'];
    const defRes = await sched.runNow(s2.id);
    assert.equal(defRes.deferred, true);
    assert.equal(startedCalls.length, 0);

    // Trigger when idle -> starts flow with preserved options
    activeFlowIds = [];
    const fireRes = await sched.runNow(s2.id);
    assert.equal(fireRes.ok, true);
    assert.equal(startedCalls.length, 1);
    assert.equal(startedCalls[0].flowId, 'flow_a');
    assert.equal(startedCalls[0].opts.options.auto_reschedule, true);

    // Cancel test
    const s3 = await sched.schedule({ flowId: 'flow_b', delaySec: 300, reason: '测试取消' });
    assert.equal(sched.cancel(s3.id), true);
    assert.equal(sched.list().filter((x) => x.status === 'pending').length, 0);
  } finally {
    sched.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Scheduler: busy child session defers, failed start or run retries, stopped run does not', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-sched-retry-'));
  let actives = [];
  let autoTasks = [];
  let startError = null;
  let outcome = { status: 'success' };
  let starts = 0;
  const sched = createScheduler({
    dataDir: tmpDir,
    runner: {
      activeRuns: () => actives,
      start: async () => {
        starts += 1;
        if (startError) throw new Error(startError);
        return { run_id: `run_${starts}` };
      },
      waitRun: async () => outcome,
    },
    storage: null,
    getActiveAutoTasks: () => autoTasks,
  });
  const settle = () => new Promise((r) => setImmediate(r));
  const add = (flowId) => sched.schedule({ flowId, delaySec: 300, executionMode: 'child_session' });
  try {
    // Busy: another child-session run, or an auto-task queue between two of its steps
    const a = await add('flow_a');
    actives = [{ flow_id: 'flow_z', flow_name: '其他任务', execution_mode: 'child_session' }];
    assert.equal((await sched.runNow(a.id)).deferred, true);
    actives = [];
    autoTasks = [{ task_name: '每日队列', execution_mode: 'child_session' }];
    assert.equal((await sched.runNow(a.id)).deferred, true);
    assert.match(sched.get(a.id).waiting_for, /每日队列/);
    assert.equal(starts, 0);
    assert.equal(sched.get(a.id).attempts, undefined, 'waiting must not use up retries');
    autoTasks = [];

    // Failed start: retried 5 times, then failed
    startError = '自动连接超时';
    for (let i = 1; i <= 5; i += 1) {
      await sched.runNow(a.id);
      assert.equal(sched.get(a.id).status, 'pending');
      assert.equal(sched.get(a.id).attempts, i);
      assert.ok(sched.get(a.id).run_at > Date.now() + 50000);
    }
    await sched.runNow(a.id);
    assert.equal(sched.get(a.id).status, 'failed');
    startError = null;

    // Failed run: retried
    outcome = { status: 'failed', error: '等待窗口超时' };
    const b = await add('flow_b');
    await sched.runNow(b.id);
    await settle();
    assert.equal(sched.get(b.id).status, 'pending');
    assert.equal(sched.get(b.id).error, '等待窗口超时');

    // Stopped by the user: not retried
    outcome = { status: 'stopped' };
    const c = await add('flow_c');
    await sched.runNow(c.id);
    await settle();
    assert.equal(sched.get(c.id).status, 'triggered');

    // The run booked its own next round before failing: keep only that one
    outcome = { status: 'failed', error: 'x' };
    const d = await add('flow_d');
    const running = sched.runNow(d.id);
    await sched.schedule({ flowId: 'flow_d', delaySec: 600 });
    await running;
    await settle();
    assert.equal(sched.get(d.id).status, 'failed');
    assert.equal(sched.list().filter((s) => s.flow_id === 'flow_d' && s.status === 'pending').length, 1);
  } finally {
    sched.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Node system.schedule_run & REST /api/schedules work end-to-end', async () => {
  const flow = newFlow({
    name: '定时节点测试',
    window_title: 'TestWin',
    options: [{ key: 'auto_repeat', label: '自动重复', type: 'boolean', default: true }],
  });
  const start = flow.nodes[0];
  const schedNode = addNode(flow, 'system.schedule_run', 300, 180, '建立定时', {
    enabled: '=opt.auto_repeat',
    delaySeconds: 120,
    bufferSeconds: 15,
    reason: '测试定时复跑',
  });
  const end = addNode(flow, 'control.end', 600, 180, '结束', { status: 'success' });
  addEdge(flow, start.id, 'out', schedNode.id, 'in');
  addEdge(flow, schedNode.id, 'scheduled', end.id, 'in');
  addEdge(flow, schedNode.id, 'skipped', end.id, 'in');

  const val = validate(flow);
  assert.equal(val.ok, true, val.errors.join('; '));

  const scheduledPayloads = [];
  const host = {
    emit() {},
    async findWindow() { return null; },
    async scheduleRun(p) {
      scheduledPayloads.push(p);
      return { id: 'sched_mock_1', run_at: p.runAt, delay_sec: 135 };
    },
  };
  const rt = new RunRuntime({ runId: 'r_sched', flow, settings: {}, dryRun: false, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(scheduledPayloads.length, 1);
  assert.equal(scheduledPayloads[0].reason, '测试定时复跑');

  // REST API check on isolated server
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-srv-sched-'));
  const srv = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir: tmpDir });
  try {
    const r1 = await fetch(`${srv.baseUrl}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flow_id: 'flow_x', flow_name: '测试流', delay_sec: 600, reason: 'API测试' }),
    }).then((r) => r.json());
    assert.equal(r1.ok, true);
    const r2 = await fetch(`${srv.baseUrl}/api/schedules`).then((r) => r.json());
    assert.equal(r2.schedules.filter((s) => s.status === 'pending').length, 1);
    const r3 = await fetch(`${srv.baseUrl}/api/schedules/${encodeURIComponent(r1.schedule.id)}`, { method: 'DELETE' }).then((r) => r.json());
    assert.equal(r3.ok, true);
    assert.equal(r3.schedules.filter((s) => s.status === 'pending').length, 0);
  } finally {
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


const HAS_LOCAL_AP_FIXTURES = fs.existsSync(path.resolve(process.cwd(), 'data/flows/flow_ap_main_harvest.json'))
  && fs.existsSync(path.resolve(process.cwd(), 'data/assets/ref_seed_manage.png'));

test('Azur Promilia suite: all flows (>=14), icon templates, and static CSV catalog validate cleanly', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const { createStorage } = require('../src/backend/storage');
  const { createProjectStore } = require('../src/backend/projects');
  const { loadApCatalog, mergeCatalogIntoStrategy } = require('../src/shared/ap-catalog');
  const prodDataDir = path.resolve(process.cwd(), 'data');
  const projectStore = createProjectStore(prodDataDir);
  const storage = createStorage(prodDataDir, { projectStore });
  const list = (await storage.listFlows()).filter((f) => f.project === 'azur-promilia');
  assert.ok(list.length >= 14, `Expected at least 14 azur-promilia flows, got ${list.length}`);
  for (const item of list) {
    const flow = await storage.loadFlow(item.id);
    const rep = await storage.validateFlow(flow);
    assert.equal(rep.ok, true, `${item.id} errors: ${rep.errors.join('; ')}`);
    assert.equal(rep.warnings.length, 0, `${item.id} warnings: ${rep.warnings.join('; ')}`);
  }

  // Verify static CSV catalog
  const cat = loadApCatalog(prodDataDir);
  const prodTypes = Object.values(cat.buildingsByType).filter((b) => b.isProduction);
  assert.equal(prodTypes.length, 11, `Expected 11 production building types, got ${prodTypes.length}`);
  assert.equal(cat.buildingsByType['工作台'].subTab, '商品');
  assert.equal(cat.buildingsByType['工作台'].layout, 'grid_5col');
  assert.equal(cat.buildingsByType['料理铺'].subTab, '全部');
  assert.equal(cat.buildingsByType['料理铺'].layout, 'grid_5col');
  assert.equal(cat.buildingsByType['熔炼铺'].subTab, '无');
  assert.equal(cat.buildingsByType['熔炼铺'].layout, 'rect_2col');

  const kitchenProds = cat.productsByType['料理铺'] || [];
  const lasagna = kitchenProds.find((p) => p.name === '金麦腿扒千层');
  assert.ok(lasagna, 'Expected 金麦腿扒千层 in 料理铺 products');
  assert.ok(Number.isFinite(lasagna.maxQueueCount) && lasagna.maxQueueCount > 0, `Expected positive maxQueueCount, got ${lasagna.maxQueueCount}`);
  assert.equal(lasagna.detailAlias, '普通金麦腿扒千层');
  assert.equal(lasagna.materialCount, undefined, 'Removed static materialCount column');
  assert.equal(lasagna.materialCosts, undefined, 'Removed static materialCosts columns');

  // Verify CSV header is strictly the 6 clean columns
  const headerLine = fs.readFileSync(path.join(prodDataDir, 'ap_products_catalog.csv'), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)[0].trim();
  assert.equal(headerLine, '建筑类型,二级栏目,产物名称,详情标题别名,单队列最大生产数量,默认启用');

  // Verify custom configurable productsPath works
  const customCsvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-custom-cat-'));
  try {
    const customCsv = path.join(customCsvDir, 'my_products.csv');
    fs.writeFileSync(customCsv, '\uFEFF建筑类型,二级栏目,产物名称,详情标题别名,单队列最大生产数量,默认启用\n工作台,商品,测试新产物,,99,是\n', 'utf8');
    const customCat = loadApCatalog(prodDataDir, { productsPath: customCsv });
    assert.equal(customCat.files.products, customCsv);
    assert.equal(customCat.productsByType['工作台'][0].name, '测试新产物');
    assert.equal(customCat.productsByType['工作台'][0].maxQueueCount, 99);
  } finally {
    fs.rmSync(customCsvDir, { recursive: true, force: true });
  }

  // Verify full_queue_mode option and ascending NO. building order on main flow
  const mainFlow = await storage.loadFlow('flow_ap_main_harvest');
  const fqOpt = (mainFlow.options || []).find((o) => o.key === 'full_queue_mode');
  assert.ok(fqOpt, 'flow_ap_main_harvest must declare full_queue_mode');
  assert.deepEqual(fqOpt.choices.map((c) => c.value), ['yes', 'no', 'custom']);
  const noDefaults = (mainFlow.options || []).filter((o) => /_no$/.test(o.key)).map((o) => Number(o.default));
  assert.deepEqual(noDefaults, [...noDefaults].sort((a, b) => a - b), 'building options should be sorted by default NO. ascending');

  const merged = mergeCatalogIntoStrategy(
    [{ id: 'custom_1', name: '木炭', enabled: true, requireFullQueue: true, minMaterialCount: 200, maxProductStock: 5000 }],
    cat.productsByType['熔炼铺'] || [],
  );
  assert.ok(merged.length >= 7, 'Expected 熔炼铺 catalog products merged');
  assert.equal(merged[0].name, '木炭');
  assert.equal(merged[0].minMaterialCount, 200);
  assert.equal(merged[0].requireFullQueue, true);

  // Verify 12 seed templates & 11 building center templates exist
  const assetsDir = path.join(prodDataDir, 'assets');
  const expectedAssets = [
    'ap_seed_01_jinmai.png', 'ap_seed_02_yumi.png', 'ap_seed_03_hongluobo.png', 'ap_seed_04_xinyueshu.png',
    'ap_seed_05_langjiao.png', 'ap_seed_06_hongqie.png', 'ap_seed_07_shuilinggua.png', 'ap_seed_08_baocai.png',
    'ap_seed_09_nangua.png', 'ap_seed_10_yuema.png', 'ap_seed_11_yunmian.png', 'ap_seed_12_paipai.png',
    'ap_bldg_workbench.png', 'ap_bldg_cookpot.png', 'ap_bldg_furnace.png', 'ap_bldg_tannery.png',
    'ap_bldg_loom.png', 'ap_bldg_mill.png', 'ap_bldg_studio.png', 'ap_bldg_smelter.png',
    'ap_bldg_textile.png', 'ap_bldg_leather.png', 'ap_bldg_kitchen.png',
  ];
  for (const name of expectedAssets) {
    const p = path.join(assetsDir, name);
    assert.ok(fs.existsSync(p) && fs.statSync(p).size > 200, `Missing or empty template asset: ${name}`);
  }

  // Verify seeding star strategy options on main & seeding flows
  for (const fid of ['flow_ap_main_harvest', 'flow_ap_farm_seeding']) {
    const fl = await storage.loadFlow(fid);
    const keys = (fl.options || []).map((o) => o.key);
    assert.ok(keys.includes('seed_strategy_mode'), `${fid} missing seed_strategy_mode`);
    assert.ok(keys.includes('seed_star_order'), `${fid} missing seed_star_order`);
    const stratOpt = fl.options.find((o) => o.key === 'seed_strategy_mode');
    const starOpt = fl.options.find((o) => o.key === 'seed_star_order');
    assert.deepEqual(stratOpt.choices.map((c) => c.value), ['seed_first', 'star_first']);
    assert.deepEqual(starOpt.choices.map((c) => c.value), ['high_to_low', 'low_to_high']);
  }
});

test('Exact 1:1 drag: linear + jitterPx=0 + holdEndMs forwards exact endpoints and holdEndMs to bgDrag & drag', async () => {
  const bgCalls = [];
  const fgCalls = [];
  const flow = newFlow({
    name: '1比1拖拽测试',
    mode: 'script',
    window_title: 'TestWin',
    script: `
      meo.setInputMode('background_msg');
      await meo.drag(1436, 972, 379, 972, 0.46, 'left', { jitterPx: 0, holdEndMs: 190, linear: true });
      meo.setInputMode('foreground');
      await meo.drag(800, 845, 800, 253, 0.46, 'left', { jitterPx: 0, holdEndMs: 180, linear: true });
    `,
  });
  const fakeWin = { hwnd: 12345, title: 'TestWin', client_x: 100, client_y: 50, client_width: 1922, client_height: 1082 };
  const host = {
    emit() {},
    async findWindow() { return fakeWin; },
    async windowInfo() { return fakeWin; },
    async bgDrag(hwnd, x1, y1, x2, y2, dur, btn, opts) {
      bgCalls.push({ hwnd, x1, y1, x2, y2, dur, btn, opts });
      return { ok: true };
    },
    async drag(x1, y1, x2, y2, dur, btn, meta) {
      fgCalls.push({ x1, y1, x2, y2, dur, btn, meta });
      return { ok: true };
    },
  };
  const rt = new RunRuntime({
    runId: 'r_exact_drag',
    flow,
    settings: { humanize: { mode: 'natural', jitterPx: 12, curveMove: true, timingPct: 25 } },
    dryRun: false,
    host,
  });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(bgCalls.length, 1);
  assert.equal(bgCalls[0].x1, 1436);
  assert.equal(bgCalls[0].y1, 972);
  assert.equal(bgCalls[0].x2, 379);
  assert.equal(bgCalls[0].y2, 972);
  assert.equal(bgCalls[0].dur, 0.46);
  assert.equal(bgCalls[0].opts.holdEndMs, 190);

  assert.equal(fgCalls.length, 1);
  assert.equal(fgCalls[0].x1, 900); // 100 + 800
  assert.equal(fgCalls[0].y1, 895); // 50 + 845
  assert.equal(fgCalls[0].x2, 900); // 100 + 800
  assert.equal(fgCalls[0].y2, 303); // 50 + 253
  assert.equal(fgCalls[0].meta.curve, false);
  assert.equal(fgCalls[0].meta.holdEndMs, 180);
});

test('SDK meo.vision.detectCardStrip loads catalog assets and forwards captureId + templates + layout to host', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const calls = [];
  const flow = newFlow({
    name: '卡片条检测SDK测试',
    mode: 'script',
    window_title: 'TestWin',
    script: `
      const cards = await meo.vision.detectCardStrip([
        { name: '金麦', orderIndex: 0, asset: 'ap_seed_01_jinmai.png' },
        { name: '派派', orderIndex: 11, asset: 'ap_seed_12_paipai.png' },
      ], { baseW: 1922, baseH: 1082 });
      meo.setVar('cards', cards);
    `,
  });
  const fakeWin = { hwnd: 12345, title: 'TestWin', client_x: 0, client_y: 0, client_width: 1922, client_height: 1082 };
  const host = {
    emit() {},
    async findWindow() { return fakeWin; },
    async windowInfo() { return fakeWin; },
    async captureClient() { return { captureId: 99, width: 1922, height: 1082 }; },
    async captureFull() { return { captureId: 99, width: 1922, height: 1082 }; },
    async readAsset(name) {
      const p = path.resolve(process.cwd(), 'data/assets', name);
      return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
    },
    async detectCardStrip(params) {
      calls.push(params);
      return {
        ok: true,
        cards: [{ cx: 1436, cy: 972, cxBase: 1436, name: '派派', orderIndex: 11, score: 0.92 }],
      };
    },
  };
  const rt = new RunRuntime({ runId: 'r_seed_det', flow, settings: {}, dryRun: false, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].captureId, 99);
  assert.equal(calls[0].templates.length, 2);
  assert.equal(rt.variables.cards[0].name, '派派');
});

test('SDK meo.vision.detectSlotOccupancy forwards captureId + grid geometry to host and returns slot occupancy', async () => {
  const seen = [];
  const flow = newFlow({
    name: '网格槽位占用检测SDK测试',
    mode: 'script',
    window_title: 'TestWin',
    script: `
      const st = await meo.vision.detectSlotOccupancy({ rows: 2, cols: 6, originX: 578, originY: 480 });
      meo.setVar('st', st);
    `,
  });
  const fakeWin = { hwnd: 12345, title: 'TestWin', client_x: 0, client_y: 0, client_width: 1922, client_height: 1082 };
  const host = {
    emit() {},
    async findWindow() { return fakeWin; },
    async windowInfo() { return fakeWin; },
    async captureClient() { return { captureId: 108, width: 1922, height: 1082 }; },
    async captureFull() { return { captureId: 108, width: 1922, height: 1082 }; },
    async detectSlotOccupancy(params) {
      seen.push(params);
      return { ok: true, total: 12, occupied: 4, empty: 8, slots: [true, true, true, true, false, false, false, false, false, false, false, false] };
    },
  };
  const rt = new RunRuntime({ runId: 'r_slot_cnt', flow, settings: {}, dryRun: false, host });
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].captureId, 108);
  assert.equal(seen[0].rows, 2);
  assert.equal(seen[0].cols, 6);
  assert.equal(rt.variables.st.occupied, 4);
  assert.equal(rt.variables.st.empty, 8);
});

test('Flow option_values persistence: PUT /api/flows/:id/option-values persists and PUT /api/flows/:id preserves it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meo-opt-persist-'));
  const srv = await startBackendServer({ host: '127.0.0.1', port: 0, dataDir: tmpDir });
  try {
    const f = newFlow({
      name: '策略持久化测试',
      window_title: 'TestWin',
      options: [{ key: 'seed_strategy_mode', label: '策略', type: 'select', default: 'seed_first', choices: [{ value: 'seed_first', label: 'A' }, { value: 'star_first', label: 'B' }] }],
    });
    const created = await fetch(`${srv.baseUrl}/api/flows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(f),
    }).then((r) => r.json());
    assert.equal(created.ok, true);
    const fid = created.flow.id;

    const savedOpt = await fetch(`${srv.baseUrl}/api/flows/${encodeURIComponent(fid)}/option-values`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: { seed_strategy_mode: 'star_first' } }),
    }).then((r) => r.json());
    assert.equal(savedOpt.ok, true);
    assert.equal(savedOpt.option_values.seed_strategy_mode, 'star_first');

    // Saving blueprint without option_values must NOT wipe persisted option_values
    const editorSave = await fetch(`${srv.baseUrl}/api/flows/${encodeURIComponent(fid)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '策略持久化测试-改', nodes: created.flow.nodes, edges: created.flow.edges }),
    }).then((r) => r.json());
    assert.equal(editorSave.ok, true);
    assert.equal(editorSave.flow.option_values.seed_strategy_mode, 'star_first');

    const reloaded = await fetch(`${srv.baseUrl}/api/flows/${encodeURIComponent(fid)}`).then((r) => r.json());
    assert.equal(reloaded.flow.option_values.seed_strategy_mode, 'star_first');
  } finally {
    await srv.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AP Fix #1: one-shot multi-queue planning ignores post-MAX multiplied costs & honors maxProductStock', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const { createStorage } = require('../src/backend/storage');
  const { createProjectStore } = require('../src/backend/projects');
  const { loadApCatalog } = require('../src/shared/ap-catalog');
  const prodDataDir = path.resolve(process.cwd(), 'data');
  const storage = createStorage(prodDataDir, { projectStore: createProjectStore(prodDataDir) });
  const flow = await storage.loadFlow('flow_db294af1dd');
  const cat = loadApCatalog(prodDataDir);
  const maxCap = cat.productsByType['工作台'].find((p) => p.name === '软木板')?.maxQueueCount || 100;

  // Stateful mock game UI:
  // - Starts in 建筑管理, NO.1 工作台 at (336, 232)
  // - Inside 工作台: 4 empty queue slots, 软木板 has currentStock = 1.5*maxCap, maxProductStock = 4*maxCap -> queuesByStock = 3
  // - Materials: slot1 = (20*maxCap)/(4), slot2 = (7*maxCap)/(2) -> bottleneck = 3.5*maxCap -> 3 full queues
  // - CRITICAL: once MAX is clicked, stepper stays at maxCap and displayed costs multiply by maxCap!
  let screen = 'building_mgmt';
  let emptySlots = 4;
  let selectedProduct = '';
  let stepperQty = 1;
  let mat1Have = 20 * maxCap;
  let mat2Have = 7 * maxCap;
  const maxClicks = [];
  const startClicks = [];
  const logs = [];

  const fakeWin = { hwnd: 5001, title: 'AzurPromilia', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
  let capSeq = 1;
  const parseReg = (r) => String(r || '').split(',').map(Number);
  const host = {
    emit(ev) { if (ev?.type === 'log') logs.push(ev.message); },
    async findWindow() { return fakeWin; },
    async windowInfo() { return fakeWin; },
    async focusWindow() { return true; },
    loadApCatalog: () => cat,
    async captureClient() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
    async captureFull() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
    async regionDiff() { return { meanDiff: 12.0 }; },
    async readAsset(name) {
      const p = path.resolve(prodDataDir, 'assets', name);
      return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
    },
    async matchTemplate() { return { found: false, score: 0 }; },
    async bgClick(_hwnd, x, y) {
      if (screen === 'building_mgmt' && x >= 180 && x <= 490 && y >= 200 && y <= 460) {
        screen = 'workbench';
      } else if (screen === 'workbench' && x >= 520 && x <= 1180 && y >= 280 && y <= 500) {
        selectedProduct = '软木板';
        // Simulate game UI keeping stepper at maxCap if already clicked before, or starting at 1 on first pick
        if (startClicks.length === 0) stepperQty = 1;
      } else if (screen === 'workbench' && Math.abs(x - 1661) <= 30 && Math.abs(y - 831) <= 30) {
        maxClicks.push({ x, y });
        const craftable = Math.min(Math.floor(mat1Have / 4), Math.floor(mat2Have / 2));
        stepperQty = Math.min(maxCap, craftable);
      } else if (screen === 'workbench' && Math.abs(x - 1578) <= 30 && Math.abs(y - 904) <= 30) {
        startClicks.push({ x, y, stepperQty });
        if (emptySlots > 0 && stepperQty > 0) {
          emptySlots--;
          mat1Have -= 4 * stepperQty;
          mat2Have -= 2 * stepperQty;
          // Game bug under test: stepper stays at maxCap after 开始生产, so displayed cost stays multiplied!
        }
      }
      return { ok: true };
    },
    async click(x, y) { return this.bgClick(fakeWin.hwnd, x, y); },
    async bgKey(_hwnd, key) {
      if (key === 'esc' && screen === 'workbench') screen = 'building_mgmt';
      return { ok: true };
    },
    async key(k) { return this.bgKey(fakeWin.hwnd, k); },
    async bgDrag() { return { ok: true }; },
    async drag() { return { ok: true }; },
    async ocrCapture(_capId, region) {
      const [rx, ry, rw, rh] = parseReg(region);
      const wrap = (lines) => ({ ok: true, lines });
      if (screen === 'building_mgmt') {
        if (rx === 1500 && ry === 160) return wrap([{ text: '生产建筑', x: 1629, y: 211 }]);
        if (rx === 150 && ry === 155) return wrap([{ text: 'NO.1', x: 251, y: 203 }]);
        return wrap([]);
      }
      // Inside workbench
      if (rx === 45 && ry === 155) return wrap([{ text: '工作台', x: 149, y: 192 }]);
      // Left 4 production queue slots (x=220, y=555 + idx*99)
      if (rx === 220 && rw === 265 && rh === 90) {
        const idx = Math.round((ry - 555) / 99);
        const occupied = 4 - emptySlots;
        if (idx < occupied) {
          return wrap([{ text: idx === 0 ? `0/${maxCap} 00:05:00` : `等待中 0/${maxCap}`, x: 336, y: ry + 42 }]);
        }
        return wrap([{ text: '空闲中', x: 336, y: ry + 42 }]);
      }
      // Product list (grid_5col single-column strip Col 0: x=594-62=532, y=260, w=124)
      if (rx === 532 && ry === 260 && rw === 124) return wrap([{ text: '软木板', x: 594, y: 389 }]);
      // Right selected title
      if (rx === 1235 && ry === 200) return wrap([{ text: selectedProduct, x: 1312, y: 222 }]);
      // Right product stock
      if (rx === 1235 && ry === 244) return wrap([{ text: `拥有数量：${Math.round(1.5 * maxCap)}`, x: 1347, y: 261 }]);
      // Right stepper quantity box
      if (rx === 1340 && ry === 808) return wrap([{ text: String(stepperQty), x: 1467, y: 830 }]);
      // Right material slots (slot1=1215,380, slot2=1265,485; displayed cost is multiplied by stepperQty!)
      if (rx === 1215 && ry === 380) return wrap([{ text: `${mat1Have}/${4 * stepperQty}`, x: 1298, y: 402 }]);
      if (rx === 1265 && ry === 485) return wrap([{ text: `${mat2Have}/${2 * stepperQty}`, x: 1349, y: 508 }]);
      // Batch duration
      if (rx === 1250 && ry === 872) return wrap([{ text: '00:05:00', x: 1336, y: 895 }]);
      return wrap([]);
    },
  };

  const rt = new RunRuntime({
    runId: 'r_ap_fix1',
    flow,
    settings: {},
    dryRun: false,
    host,
    options: {
      game_branch: 'local',
      building_name: '工作台',
      instance_label: '工作台 #1',
      building_no: 1,
      building_enabled: true,
      full_queue_mode: 'yes',
      strategy: [
        { id: 'cat_软木板', name: '软木板', enabled: true, requireFullQueue: true, minMaterialCount: 0, maxProductStock: 4 * maxCap },
      ],
    },
  });
  rt.sleep = async () => {};
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success', logs.join('\n'));
  assert.equal(startClicks.length, 3, `Expected 3 full queues planned & queued, got ${startClicks.length}. Logs:\n${logs.join('\n')}`);
  assert.equal(emptySlots, 1, 'Expected 1 empty slot remaining (3 of 4 filled)');
  assert.equal(screen, 'building_mgmt', 'Expected clean verified exit back to 建筑管理');
});

test('AP Fix #2: farm seeding OCR empty-slot fallback & reverse-priority (派派→金麦) left rewind', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const { createStorage } = require('../src/backend/storage');
  const { createProjectStore } = require('../src/backend/projects');
  const prodDataDir = path.resolve(process.cwd(), 'data');
  const storage = createStorage(prodDataDir, { projectStore: createProjectStore(prodDataDir) });
  const flow = await storage.loadFlow('flow_ap_farm_seeding');

  let screen = 'warehouse';
  let stripPage = 0; // 0: [金麦, 丰盈玉米], 1: [月麻, 云棉] (no 派派 at right end!)
  let emptySlots = 2; // Real empty slots = 2, while countSeedSlots() falsely returns 0!
  let popupOpenFor = null;
  let jinmaiStock = 1;
  const deposits = [];
  const drags = [];
  const logs = [];

  const fakeWin = { hwnd: 5002, title: 'AzurPromilia', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
  let capSeq = 1;
  const parseReg = (r) => String(r || '').split(',').map(Number);

  const pageCards = () => {
    if (stripPage === 0) {
      const list = [];
      if (jinmaiStock > 0) list.push({ cx: 420, cy: 952, cxBase: 420, cyBase: 952, name: '金麦', orderIndex: 0, score: 0.91 });
      list.push({ cx: 610, cy: 952, cxBase: 610, cyBase: 952, name: '丰盈玉米', orderIndex: 1, score: 0.90 });
      return list;
    }
    return [
      { cx: 420, cy: 952, cxBase: 420, cyBase: 952, name: '月麻', orderIndex: 9, score: 0.78 }, // Intentionally <0.85 to test old bug!
      { cx: 610, cy: 952, cxBase: 610, cyBase: 952, name: '云棉', orderIndex: 10, score: 0.79 },
    ];
  };

  let lastDragMoved = false;
  const host = {
    emit(ev) { if (ev?.type === 'log') logs.push(ev.message); },
    async findWindow() { return fakeWin; },
    async windowInfo() { return fakeWin; },
    async focusWindow() { return true; },
    async readAsset(name) {
      const p = path.resolve(prodDataDir, 'assets', name);
      return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
    },
    async captureClient() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
    async captureFull() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
    async detectSlotOccupancy() {
      // Simulate pixel counter bug returning 0 empty slots even though 2 slots show 待添加!
      return { ok: true, total: 12, occupied: 12, empty: 0, slots: Array(12).fill(true) };
    },
    async detectCardStrip() {
      return { ok: true, cards: pageCards() };
    },
    async regionDiff() {
      return { meanDiff: lastDragMoved ? 14.0 : 0.4 };
    },
    async bgDrag(_hwnd, x1, _y1, x2, _y2) {
      drags.push({ x1, x2, pageBefore: stripPage });
      if (x1 > x2) {
        // Flip forward (right)
        if (stripPage < 1) { stripPage++; lastDragMoved = true; }
        else lastDragMoved = false;
      } else {
        // Flip backward (left)
        if (stripPage > 0) { stripPage--; lastDragMoved = true; }
        else lastDragMoved = false;
      }
      return { ok: true };
    },
    async drag(x1, y1, x2, y2) { return this.bgDrag(fakeWin.hwnd, x1, y1, x2, y2); },
    async bgClick(_hwnd, x, y) {
      if (y >= 910 && y <= 1020) {
        const hit = pageCards().find((c) => Math.abs(c.cx - x) <= 60);
        if (hit) popupOpenFor = hit.name;
      } else if (popupOpenFor && Math.abs(y - 838) <= 30) {
        // Click 存入
        deposits.push(popupOpenFor);
        if (popupOpenFor === '金麦') jinmaiStock = 0;
        emptySlots = Math.max(0, emptySlots - 1);
        popupOpenFor = null;
      } else if (x <= 200 && Math.abs(y - 540) <= 30) {
        popupOpenFor = null;
      }
      return { ok: true };
    },
    async click(x, y) { return this.bgClick(fakeWin.hwnd, x, y); },
    async bgKey(_hwnd, k) {
      if (k === 'esc') screen = 'hub';
      return { ok: true };
    },
    async key(k) { return this.bgKey(fakeWin.hwnd, k); },
    async ocrCapture(_capId, region) {
      const [rx, ry, rw, rh] = parseReg(region);
      const wrap = (lines) => ({ ok: true, lines });
      if (screen === 'hub') {
        if (rx === 20 && ry === 20) return wrap([{ text: '家园中枢', x: 120, y: 50 }]);
        return wrap([]);
      }
      if (rx === 70 && ry === 170) return wrap([{ text: '耕作小屋', x: 158, y: 203 }]);
      if (rx === 780 && ry === 260) return wrap([{ text: '种子仓库', x: 962, y: 294 }]);
      // Warehouse empty slot OCR cross-check region (460, 420, 990, 320)
      if (rx === 460 && ry === 420) {
        return wrap(Array.from({ length: emptySlots }, (_, i) => ({ text: '待添加', x: 568 + i * 156, y: 502 })));
      }
      // Popup title (y=464, h=42)
      if (ry === 464 && rh === 42 && popupOpenFor) {
        return wrap([{ text: `臻品${popupOpenFor}种子`, x: rx + rw / 2, y: 486 }]);
      }
      // Popup 存入 button (y=810)
      if (ry === 810 && popupOpenFor) {
        return wrap([{ text: '存入', x: rx + rw / 2, y: 838 }]);
      }
      // Popup qty box
      if (ry === 754 && popupOpenFor) {
        return wrap([{ text: '50', x: rx + rw / 2, y: 778 }]);
      }
      return wrap([]);
    },
  };

  const rt = new RunRuntime({
    runId: 'r_ap_fix2',
    flow,
    settings: {},
    dryRun: false,
    host,
    options: {
      game_branch: 'local',
      seed_mode: 'priority',
      seed_strategy_mode: 'seed_first',
      seed_star_order: 'high_to_low',
      seed_priority: [
        { id: 'paipai', name: '派派', orderIndex: 11, asset: 'ap_seed_12_paipai.png', enabled: true },
        { id: 'jinmai', name: '金麦', orderIndex: 0, asset: 'ap_seed_01_jinmai.png', enabled: true },
        { id: 'yumi', name: '丰盈玉米', orderIndex: 1, asset: 'ap_seed_02_yumi.png', enabled: true },
      ],
    },
  });
  rt.sleep = async () => {};
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success', logs.join('\n'));
  assert.ok(drags.some((d) => d.x1 > d.x2), 'Expected forward flip looking for 派派');
  assert.ok(drags.some((d) => d.x1 < d.x2), 'Expected backward rewind from right end back to 金麦');
  assert.ok(deposits.includes('金麦'), `Expected 金麦 deposited after rewinding! Deposits: ${deposits.join(',')}\nLogs:\n${logs.join('\n')}`);
  assert.equal(emptySlots, 0, 'Expected both empty slots filled');
});

test('AP Fix #3: ensureBuildingMgmt recovers from ESC menu & Layer 4 4-per-row geometric fallback enters occluded NO.15', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const { createStorage } = require('../src/backend/storage');
  const { createProjectStore } = require('../src/backend/projects');
  const { loadApCatalog } = require('../src/shared/ap-catalog');
  const prodDataDir = path.resolve(process.cwd(), 'data');
  const storage = createStorage(prodDataDir, { projectStore: createProjectStore(prodDataDir) });
  const flow = await storage.loadFlow('flow_db294af1dd');
  const cat = loadApCatalog(prodDataDir);

  // Target: NO.15 -> targetRow = 3 (0-indexed), targetCol = 2 -> COL_X[2] = 1005
  // Grid has 4 rows (Row 0..3); maxTopRow = 2 (shows Row 2 at Y~332 and Row 3 at Y~628)
  let screen = 'esc_menu';
  let topRow = 0;
  let lastDragMoved = false;
  const clicks = [];
  const logs = [];

  const fakeWin = { hwnd: 5003, title: 'AzurPromilia', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
  let capSeq = 1;
  const parseReg = (r) => String(r || '').split(',').map(Number);

  const host = {
    emit(ev) { if (ev?.type === 'log') logs.push(ev.message); },
    async findWindow() { return fakeWin; },
    async windowInfo() { return fakeWin; },
    async focusWindow() { return true; },
    loadApCatalog: () => cat,
    async captureClient() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
    async captureFull() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
    async readAsset(name) {
      const p = path.resolve(prodDataDir, 'assets', name);
      return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
    },
    async matchTemplate() { return { found: false, score: 0 }; },
    async regionDiff() { return { meanDiff: lastDragMoved ? 15.0 : 0.2 }; },
    async bgDrag(_hwnd, _x1, y1, _x2, y2) {
      if (screen !== 'building_mgmt') { lastDragMoved = false; return { ok: true }; }
      const step = Math.abs(y2 - y1) >= 450 ? 2 : 1;
      if (y1 > y2) {
        // Scroll down
        const next = Math.min(2, topRow + step);
        lastDragMoved = next !== topRow;
        topRow = next;
      } else {
        // Scroll up
        const next = Math.max(0, topRow - step);
        lastDragMoved = next !== topRow;
        topRow = next;
      }
      return { ok: true };
    },
    async drag(x1, y1, x2, y2) { return this.bgDrag(fakeWin.hwnd, x1, y1, x2, y2); },
    async bgClick(_hwnd, x, y) {
      clicks.push({ screen, x, y, topRow });
      if (screen === 'esc_menu' && Math.abs(x - 578) <= 50 && Math.abs(y - 1000) <= 50) {
        screen = 'hub';
      } else if (screen === 'hub' && Math.abs(x - 200) <= 50 && Math.abs(y - 742) <= 50) {
        screen = 'building_mgmt';
      } else if (screen === 'building_mgmt') {
        // NO.15 is at Row 3, Col 2 (x=1005, y = 203 + (3 - topRow)*308 + 108)
        const expectedY = 203 + (3 - topRow) * 308 + 108;
        if (Math.abs(x - 1005) <= 60 && Math.abs(y - expectedY) <= 80) {
          screen = 'tannery';
        }
      }
      return { ok: true };
    },
    async click(x, y) { return this.bgClick(fakeWin.hwnd, x, y); },
    async bgKey(_hwnd, k) {
      if (k === 'esc' && screen === 'tannery') screen = 'building_mgmt';
      return { ok: true };
    },
    async key(k) { return this.bgKey(fakeWin.hwnd, k); },
    async ocrCapture(_capId, region) {
      const [rx, ry, rw, rh] = parseReg(region);
      const wrap = (lines) => ({ ok: true, lines });
      if (screen === 'esc_menu') {
        if (rx === 150 && ry === 940) return wrap([{ text: '家园中枢 背包 任务', x: 578, y: 1000 }]);
        return wrap([]);
      }
      if (screen === 'hub') {
        if (rx === 20 && ry === 20) return wrap([{ text: '家园中枢', x: 120, y: 50 }]);
        return wrap([]);
      }
      if (screen === 'building_mgmt') {
        if (rx === 1500 && ry === 160) return wrap([{ text: '生产建筑', x: 1629, y: 211 }]);
        // 100% occluded grid: ALL NO.x OCR scans return []!
        return wrap([]);
      }
      // Inside 制革台 (all 4 slots busy so it exits immediately after reading queue)
      if (rx === 45 && ry === 155) return wrap([{ text: '制革台', x: 149, y: 192 }]);
      if (rx === 220 && rw === 265 && rh === 90) {
        return wrap([{ text: '10/500 00:10:00', x: 336, y: ry + 42 }]);
      }
      return wrap([]);
    },
  };

  const rt = new RunRuntime({
    runId: 'r_ap_fix3',
    flow,
    settings: {},
    dryRun: false,
    host,
    options: {
      game_branch: 'local',
      building_name: '制革台',
      instance_label: '制革台 #1',
      building_no: 15,
      building_enabled: true,
      strategy: [],
    },
  });
  rt.sleep = async () => {};
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success', logs.join('\n'));
  assert.ok(clicks.some((c) => c.screen === 'esc_menu' && Math.abs(c.x - 578) <= 50), 'Expected recovery click on 家园中枢 in ESC nav bar');
  assert.ok(clicks.some((c) => c.screen === 'hub' && Math.abs(c.x - 200) <= 50), 'Expected click on 建筑管理 from 家园中枢');
  assert.ok(logs.some((m) => m.includes('4列网格数学规律兜底定位')), `Expected Layer 4 geometric fallback triggered. Logs:\n${logs.join('\n')}`);
  assert.equal(screen, 'building_mgmt', 'Expected clean verified exit back to 建筑管理');
  assert.ok(rt.variables.ap_building_schedules['制革台 #1 (NO.15)'], 'Expected schedule recorded for 制革台 #1 (NO.15)');
});

test('AP Fix #2b: native winhelper detect_card_strip detects 8/8 cards on real ref_seed_manage & ref_seed_dialog screenshots', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const wh = require('../src/engine/winhelper');
  const assetsDir = path.resolve(process.cwd(), 'data', 'assets');
  const catalog = [
    { name: '金麦', orderIndex: 0, asset: 'ap_seed_01_jinmai.png' },
    { name: '丰盈玉米', orderIndex: 1, asset: 'ap_seed_02_yumi.png' },
    { name: '脆心红萝卜', orderIndex: 2, asset: 'ap_seed_03_hongluobo.png' },
    { name: '新月薯', orderIndex: 3, asset: 'ap_seed_04_xinyueshu.png' },
    { name: '狼椒', orderIndex: 4, asset: 'ap_seed_05_langjiao.png' },
    { name: '红茄', orderIndex: 5, asset: 'ap_seed_06_hongqie.png' },
    { name: '水灵瓜', orderIndex: 6, asset: 'ap_seed_07_shuilinggua.png' },
    { name: '糖心包菜', orderIndex: 7, asset: 'ap_seed_08_baocai.png' },
    { name: '金沙南瓜', orderIndex: 8, asset: 'ap_seed_09_nangua.png' },
    { name: '月麻', orderIndex: 9, asset: 'ap_seed_10_yuema.png' },
    { name: '云棉', orderIndex: 10, asset: 'ap_seed_11_yunmian.png' },
    { name: '派派', orderIndex: 11, asset: 'ap_seed_12_paipai.png' },
  ];
  const templates = catalog.map((c) => ({
    name: c.name,
    orderIndex: c.orderIndex,
    image: fs.readFileSync(path.join(assetsDir, c.asset)).toString('base64'),
    templateKey: c.asset,
  }));
  try {
    const imp1 = await wh.call('import_capture', { data: fs.readFileSync(path.join(assetsDir, 'ref_seed_manage.png')).toString('base64') });
    const det1 = await wh.call('detect_card_strip', { captureId: imp1.captureId, templates });
    assert.equal(det1.count, 8, `Expected 8 cards on ref_seed_manage.png, got ${det1.count}`);
    assert.deepEqual(
      det1.cards.map((c) => c.name),
      ['金麦', '金麦', '金麦', '金麦', '金麦', '丰盈玉米', '丰盈玉米', '丰盈玉米'],
    );
    assert.ok(det1.cards[0].cyBase > 930 && det1.cards[0].cyBase < 980, `Unexpected cyBase: ${det1.cards[0].cyBase}`);

    const imp2 = await wh.call('import_capture', { data: fs.readFileSync(path.join(assetsDir, 'ref_seed_dialog.png')).toString('base64') });
    const det2 = await wh.call('detect_card_strip', { captureId: imp2.captureId, templates });
    assert.equal(det2.count, 8, `Expected 8 cards on ref_seed_dialog.png, got ${det2.count}`);
    assert.deepEqual(
      det2.cards.map((c) => c.name),
      ['脆心红萝卜', '新月薯', '新月薯', '新月薯', '新月薯', '新月薯', '狼椒', '狼椒'],
    );
  } finally {
    await wh.shutdown();
  }
});

test('AP Fix #2c: farm seeding strictly drags from card centers, probes right-end 派派 via OCR fallback, and never drags empty space', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const { createStorage } = require('../src/backend/storage');
  const { createProjectStore } = require('../src/backend/projects');
  const prodDataDir = path.resolve(process.cwd(), 'data');
  const storage = createStorage(prodDataDir, { projectStore: createProjectStore(prodDataDir) });
  const flow = await storage.loadFlow('flow_ap_farm_seeding');

  // Case 1: 派派 at right end is misclassified by template as 糖心包菜 -> right-end OCR probe must catch & deposit 派派,
  // AND every drag must start strictly on an actual detected card center (cx, cy)!
  let screen = 'warehouse';
  let stripPage = 0;
  let emptySlots = 2;
  let popupOpenFor = null;
  let paipaiCount = 2;
  const deposits = [];
  const dragAssertions = [];
  const logs = [];
  const fakeWin = { hwnd: 5004, title: 'AzurPromilia', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
  let capSeq = 1;
  const parseReg = (r) => String(r || '').split(',').map(Number);

  const pageCards = () => {
    if (stripPage === 0) {
      return [
        { cx: 386, cy: 952, cxBase: 386, cyBase: 952, name: '金麦', orderIndex: 0, score: 0.91 },
        { cx: 1430, cy: 952, cxBase: 1430, cyBase: 952, name: '丰盈玉米', orderIndex: 1, score: 0.92 },
      ];
    }
    const list = [{ cx: 386, cy: 952, cxBase: 386, cyBase: 952, name: '云棉', orderIndex: 10, score: 0.90 }];
    // Misclassify 派派 as 糖心包菜 in template detection to exercise ground-truth popup OCR fallback!
    if (paipaiCount >= 1) list.push({ cx: 982, cy: 952, cxBase: 982, cyBase: 952, name: '糖心包菜', orderIndex: 7, score: 0.82, realName: '派派' });
    if (paipaiCount >= 2) list.push({ cx: 1280, cy: 952, cxBase: 1280, cyBase: 952, name: '糖心包菜', orderIndex: 7, score: 0.82, realName: '派派' });
    return list;
  };

  let lastDragMoved = false;
  const host = {
    emit(ev) { if (ev?.type === 'log') logs.push(ev.message); },
    async findWindow() { return fakeWin; },
    async windowInfo() { return fakeWin; },
    async focusWindow() { return true; },
    async readAsset(name) {
      const p = path.resolve(prodDataDir, 'assets', name);
      return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
    },
    async captureClient() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
    async captureFull() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
    async detectSlotOccupancy() { return { ok: true, total: 12, occupied: 12 - emptySlots, empty: emptySlots, slots: [] }; },
    async detectCardStrip() { return { ok: true, cards: pageCards() }; },
    async regionDiff() { return { meanDiff: lastDragMoved ? 14.0 : 0.3 }; },
    async bgDrag(_hwnd, x1, y1, x2, y2) {
      const cards = pageCards();
      const startedOnCard = cards.some((c) => Math.abs(c.cxBase - x1) <= 8 && Math.abs(c.cyBase - y1) <= 8);
      dragAssertions.push({ x1, y1, x2, y2, startedOnCard });
      if (x1 > x2) {
        if (stripPage < 1) { stripPage++; lastDragMoved = true; }
        else lastDragMoved = false;
      } else {
        if (stripPage > 0) { stripPage--; lastDragMoved = true; }
        else lastDragMoved = false;
      }
      return { ok: true };
    },
    async drag(x1, y1, x2, y2) { return this.bgDrag(fakeWin.hwnd, x1, y1, x2, y2); },
    async bgClick(_hwnd, x, y) {
      if (y >= 910 && y <= 1010) {
        const hit = pageCards().find((c) => Math.abs(c.cxBase - x) <= 55);
        if (hit) popupOpenFor = hit.realName || hit.name;
      } else if (popupOpenFor && Math.abs(y - 838) <= 30) {
        deposits.push(popupOpenFor);
        if (popupOpenFor === '派派') paipaiCount = Math.max(0, paipaiCount - 1);
        emptySlots = Math.max(0, emptySlots - 1);
        popupOpenFor = null;
      } else if (x <= 200 && Math.abs(y - 540) <= 30) {
        popupOpenFor = null;
      }
      return { ok: true };
    },
    async click(x, y) { return this.bgClick(fakeWin.hwnd, x, y); },
    async bgKey(_hwnd, k) { if (k === 'esc') screen = 'hub'; return { ok: true }; },
    async key(k) { return this.bgKey(fakeWin.hwnd, k); },
    async ocrCapture(_capId, region) {
      const [rx, ry, rw, rh] = parseReg(region);
      const wrap = (lines) => ({ ok: true, lines });
      if (screen === 'hub') return rx === 20 && ry === 20 ? wrap([{ text: '家园中枢', x: 120, y: 50 }]) : wrap([]);
      if (rx === 70 && ry === 170) return wrap([{ text: '耕作小屋', x: 158, y: 203 }]);
      if (rx === 780 && ry === 260) return wrap([{ text: '种子仓库', x: 962, y: 294 }]);
      if (ry === 464 && rh === 42 && popupOpenFor) return wrap([{ text: `臻品${popupOpenFor}种子`, x: rx + rw / 2, y: 486 }]);
      if (ry === 810 && popupOpenFor) return wrap([{ text: '存入', x: rx + rw / 2, y: 838 }]);
      if (ry === 754 && popupOpenFor) return wrap([{ text: '50', x: rx + rw / 2, y: 778 }]);
      return wrap([]);
    },
  };

  const rt = new RunRuntime({
    runId: 'r_ap_fix2c',
    flow,
    settings: {},
    dryRun: false,
    host,
    options: {
      game_branch: 'local',
      seed_mode: 'priority',
      seed_strategy_mode: 'seed_first',
      seed_star_order: 'high_to_low',
      seed_priority: [
        { id: 'paipai', name: '派派', orderIndex: 11, asset: 'ap_seed_12_paipai.png', enabled: true },
        { id: 'jinmai', name: '金麦', orderIndex: 0, asset: 'ap_seed_01_jinmai.png', enabled: true },
      ],
    },
  });
  rt.sleep = async () => {};
  const res = await new Executor(rt, host).runTop(flow);
  assert.equal(res.status, 'success', logs.join('\n'));
  assert.ok(dragAssertions.length > 0 && dragAssertions.every((d) => d.startedOnCard), `Every drag must start strictly on a card! Got: ${JSON.stringify(dragAssertions)}`);
  assert.deepEqual(deposits, ['派派', '派派'], `Expected both 派派 stacks deposited via OCR fallback! Got: ${deposits.join(',')}\nLogs:\n${logs.join('\n')}`);

  // Case 2: When detectCardStrip returns 0 cards, verify ZERO empty-space drags are executed!
  const emptyDrags = [];
  const emptyHost = {
    ...host,
    async detectSlotOccupancy() { return { ok: true, total: 12, occupied: 10, empty: 2, slots: [] }; },
    async detectCardStrip() { return { ok: true, cards: [] }; },
    async bgDrag(_hwnd, x1, y1, x2, y2) { emptyDrags.push({ x1, y1, x2, y2 }); return { ok: true }; },
    async drag(x1, y1, x2, y2) { emptyDrags.push({ x1, y1, x2, y2 }); return { ok: true }; },
  };
  screen = 'warehouse';
  const rt2 = new RunRuntime({
    runId: 'r_ap_fix2c_empty',
    flow,
    settings: {},
    dryRun: false,
    host: emptyHost,
    options: {
      game_branch: 'local',
      seed_mode: 'priority',
      seed_strategy_mode: 'seed_first',
      seed_priority: [
        { id: 'paipai', name: '派派', orderIndex: 11, asset: 'ap_seed_12_paipai.png', enabled: true },
        { id: 'jinmai', name: '金麦', orderIndex: 0, asset: 'ap_seed_01_jinmai.png', enabled: true },
      ],
    },
  });
  rt2.sleep = async () => {};
  const res2 = await new Executor(rt2, emptyHost).runTop(flow);
  assert.equal(res2.status, 'success');
  assert.equal(emptyDrags.length, 0, `Expected 0 drags when no cards detected, got ${emptyDrags.length}`);
});

test('AP Fix #4: per-column scale=2 OCR, 2-line join, fuzzy match, auto-rewind, and catalog neighbor fallback (盐)', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const { createStorage } = require('../src/backend/storage');
  const { createProjectStore } = require('../src/backend/projects');
  const { loadApCatalog } = require('../src/shared/ap-catalog');
  const prodDataDir = path.resolve(process.cwd(), 'data');
  const storage = createStorage(prodDataDir, { projectStore: createProjectStore(prodDataDir) });
  const cat = loadApCatalog(prodDataDir);

  // Sub-test A: 工作台 with 2-line wrapped name + OCR typo + out-of-order strategy requiring auto-rewind from Page 1 -> Page 0!
  {
    const flow = await storage.loadFlow('flow_db294af1dd');
    let screen = 'building_mgmt';
    let listPage = 0; // Page 0 has 软木板 & 皮制加多利摆+件 & 森濞木鼓; Page 1 has 雕花首饰盒
    let selectedProduct = '';
    let emptySlots = 1;
    let lastDragMoved = false;
    const seenScales = [];
    const queuedProducts = [];
    const logs = [];
    const fakeWin = { hwnd: 5010, title: 'AzurPromilia', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
    let capSeq = 1;
    const parseReg = (r) => String(r || '').split(',').map(Number);

    const host = {
      emit(ev) { if (ev?.type === 'log') logs.push(ev.message); },
      async findWindow() { return fakeWin; },
      async windowInfo() { return fakeWin; },
      async focusWindow() { return true; },
      loadApCatalog: () => cat,
      async readAsset(name) {
        const p = path.resolve(prodDataDir, 'assets', name);
        return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
      },
      async matchTemplate() { return { found: false, score: 0 }; },
      async captureClient() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
      async captureFull() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
      async regionDiff() { return { meanDiff: lastDragMoved ? 14.0 : 0.2 }; },
      async bgDrag(_hwnd, _x1, y1, _x2, y2) {
        if (y1 > y2) {
          if (listPage < 1) { listPage++; lastDragMoved = true; } else lastDragMoved = false;
        } else {
          if (listPage > 0) { listPage--; lastDragMoved = true; } else lastDragMoved = false;
        }
        return { ok: true };
      },
      async drag(x1, y1, x2, y2) { return this.bgDrag(fakeWin.hwnd, x1, y1, x2, y2); },
      async bgClick(_hwnd, x, y) {
        if (screen === 'building_mgmt' && x >= 180 && x <= 490) { screen = 'workbench'; return { ok: true }; }
        if (screen === 'workbench' && x >= 520 && x <= 1160 && y >= 260 && y <= 920) {
          if (listPage === 0) {
            if (Math.abs(x - 594) <= 55 && y < 480) selectedProduct = '软木板';
            else if (Math.abs(x - 974) <= 55 && y < 480) selectedProduct = '皮制加多利摆件';
            else if (Math.abs(x - 1101) <= 55 && y >= 480) selectedProduct = '森镜木鼓';
          } else {
            if (Math.abs(x - 594) <= 55) selectedProduct = '雕花首饰盒';
          }
        } else if (screen === 'workbench' && Math.abs(x - 1578) <= 30 && Math.abs(y - 904) <= 30) {
          if (emptySlots > 0 && selectedProduct) {
            queuedProducts.push(selectedProduct);
            emptySlots--;
          }
        }
        return { ok: true };
      },
      async click(x, y) { return this.bgClick(fakeWin.hwnd, x, y); },
      async bgKey(_hwnd, k) { if (k === 'esc' && screen === 'workbench') screen = 'building_mgmt'; return { ok: true }; },
      async key(k) { return this.bgKey(fakeWin.hwnd, k); },
      async ocrCapture(_capId, region, scale = 0) {
        seenScales.push(scale);
        const [rx, ry, rw, rh] = parseReg(region);
        const wrap = (lines) => ({ ok: true, lines });
        if (screen === 'building_mgmt') {
          if (rx === 1500 && ry === 160) return wrap([{ text: '生产建筑', x: 1629, y: 211 }]);
          if (rx === 150 && ry === 155) return wrap([{ text: 'NO.1', x: 251, y: 203 }]);
          return wrap([]);
        }
        if (rx === 45 && ry === 155) return wrap([{ text: '工作台', x: 149, y: 192 }]);
        if (rx === 220 && rw === 265 && rh === 90) {
          const idx = Math.round((ry - 555) / 99);
          return wrap([{ text: idx >= 4 - emptySlots ? '空闲中' : '0/100 00:05:00', x: 336, y: ry + 42 }]);
        }
        // Per-column strips (w=124, y=260)
        if (ry === 260 && rw === 124) {
          if (listPage === 0) {
            if (rx === 532) return wrap([{ text: '软木板', x: 594, y: 389 }]);
            if (rx === 912) return wrap([
              { text: '皮制加多利摆', x: 974, y: 389 },
              { text: '件', x: 974, y: 411 }, // 2-line wrapped name!
            ]);
            if (rx === 1039) return wrap([{ text: '森濞木鼓', x: 1101, y: 546 }]); // OCR typo for 森镜木鼓!
          } else {
            if (rx === 532) return wrap([{ text: '雕花首饰盒', x: 594, y: 389 }]);
          }
          return wrap([]);
        }
        if (rx === 1235 && ry === 200) return wrap([{ text: selectedProduct, x: 1312, y: 222 }]);
        if (rx === 1235 && ry === 244) return wrap([{ text: '拥有数量：0', x: 1347, y: 261 }]);
        if (rx === 1340 && ry === 808) return wrap([{ text: '1', x: 1467, y: 830 }]);
        if (rx === 1215 && ry === 380) {
          const have = selectedProduct === '皮制加多利摆件' ? 500 : 0;
          return wrap([{ text: `${have}/1`, x: 1298, y: 402 }]);
        }
        if (rx === 1250 && ry === 872) return wrap([{ text: '00:02:00', x: 1336, y: 895 }]);
        return wrap([]);
      },
    };

    const rt = new RunRuntime({
      runId: 'r_ap_fix4a',
      flow,
      settings: {},
      dryRun: false,
      host,
      options: {
        game_branch: 'local',
        building_name: '工作台',
        instance_label: '工作台 #1',
        building_no: 1,
        building_enabled: true,
        full_queue_mode: 'no',
        strategy: [
          { id: 's1', name: '雕花首饰盒', enabled: true, requireFullQueue: false, minMaterialCount: 0, maxProductStock: 0 }, // Page 1 (0 mats -> scrolls down!)
          { id: 's2', name: '森镜木鼓', enabled: true, requireFullQueue: false, minMaterialCount: 0, maxProductStock: 0 },   // Page 0 + OCR typo 森濞木鼓 (must auto-rewind!)
          { id: 's3', name: '皮制加多利摆件', enabled: true, requireFullQueue: false, minMaterialCount: 0, maxProductStock: 0 }, // Page 0 + 2-line wrap -> queued!
        ],
      },
    });
    rt.sleep = async () => {};
    const res = await new Executor(rt, host).runTop(flow);
    assert.equal(res.status, 'success', logs.join('\n'));
    assert.ok(seenScales.includes(2), 'Expected meo.ocr to forward scale=2 to host.ocrCapture');
    assert.deepEqual(queuedProducts, ['皮制加多利摆件'], `Expected auto-rewind + 2-line join to select 皮制加多利摆件! Logs:\n${logs.join('\n')}`);
  }

  // Sub-test B: 磨坊 (rect_2col) where 盐 is dropped by OCR -> catalog neighbor positional fallback deduces (665, 351) from 金麦面粉 & verifies right title ± 卜!
  {
    const flow = await storage.loadFlow('flow_db294af1dd');
    let screen = 'building_mgmt';
    let selectedProduct = '';
    let emptySlots = 1;
    const queuedProducts = [];
    const logs = [];
    const fakeWin = { hwnd: 5011, title: 'AzurPromilia', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
    let capSeq = 1;
    const parseReg = (r) => String(r || '').split(',').map(Number);

    const host = {
      emit(ev) { if (ev?.type === 'log') logs.push(ev.message); },
      async findWindow() { return fakeWin; },
      async windowInfo() { return fakeWin; },
      async focusWindow() { return true; },
      loadApCatalog: () => cat,
      async readAsset(name) {
        const p = path.resolve(prodDataDir, 'assets', name);
        return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
      },
      async matchTemplate() { return { found: false, score: 0 }; },
      async captureClient() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
      async captureFull() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
      async regionDiff() { return { meanDiff: 0.2 }; },
      async bgDrag() { return { ok: true }; },
      async drag() { return { ok: true }; },
      async bgClick(_hwnd, x, y) {
        if (screen === 'building_mgmt') { screen = 'mill'; return { ok: true }; }
        if (screen === 'mill' && Math.abs(x - 665) <= 60 && Math.abs(y - 351) <= 45) {
          selectedProduct = '± 卜'; // Real OCR output for 盐 on right panel!
        } else if (screen === 'mill' && Math.abs(x - 1578) <= 30 && Math.abs(y - 904) <= 30) {
          if (emptySlots > 0 && selectedProduct) {
            queuedProducts.push(selectedProduct);
            emptySlots--;
          }
        }
        return { ok: true };
      },
      async click(x, y) { return this.bgClick(fakeWin.hwnd, x, y); },
      async bgKey(_hwnd, k) { if (k === 'esc' && screen === 'mill') screen = 'building_mgmt'; return { ok: true }; },
      async key(k) { return this.bgKey(fakeWin.hwnd, k); },
      async ocrCapture(_capId, region) {
        const [rx, ry, rw, rh] = parseReg(region);
        const wrap = (lines) => ({ ok: true, lines });
        if (screen === 'building_mgmt') {
          if (rx === 1500 && ry === 160) return wrap([{ text: '生产建筑', x: 1629, y: 211 }]);
          if (rx === 150 && ry === 155) return wrap([{ text: 'NO.1', x: 251, y: 203 }]);
          return wrap([]);
        }
        if (rx === 45 && ry === 155) return wrap([{ text: '磨坊', x: 149, y: 192 }]);
        if (rx === 220 && rw === 265 && rh === 90) {
          const idx = Math.round((ry - 555) / 99);
          return wrap([{ text: idx >= 4 - emptySlots ? '空闲中' : '0/100 00:05:00', x: 336, y: ry + 42 }]);
        }
        // rect_2col text-only strips (w=205): Col 0 completely misses 盐, Col 1 has 金麦面粉@351
        if (rx === 500 && ry === 195 && rw === 205) return wrap([{ text: '新月薯泥', x: 566, y: 494 }]);
        if (rx === 850 && ry === 195 && rw === 205) return wrap([{ text: '金麦面粉', x: 907, y: 351 }]);
        if (rx === 1235 && ry === 200) return wrap([{ text: selectedProduct, x: 1312, y: 222 }]);
        if (rx === 1235 && ry === 244) return wrap([{ text: '拥有数量：0', x: 1347, y: 261 }]);
        if (rx === 1340 && ry === 808) return wrap([{ text: '1', x: 1467, y: 830 }]);
        if (rx === 1215 && ry === 380) return wrap([{ text: '1800/3', x: 1298, y: 402 }]);
        if (rx === 1250 && ry === 872) return wrap([{ text: '00:03:00', x: 1336, y: 895 }]);
        return wrap([]);
      },
    };

    const rt = new RunRuntime({
      runId: 'r_ap_fix4b',
      flow,
      settings: {},
      dryRun: false,
      host,
      options: {
        game_branch: 'local',
        building_name: '磨坊',
        instance_label: '磨坊',
        building_no: 1,
        building_enabled: true,
        full_queue_mode: 'yes',
        strategy: [{ id: 's_salt', name: '盐', enabled: true, requireFullQueue: true, minMaterialCount: 0, maxProductStock: 0 }],
      },
    });
    rt.sleep = async () => {};
    const res = await new Executor(rt, host).runTop(flow);
    assert.equal(res.status, 'success', logs.join('\n'));
    assert.deepEqual(queuedProducts, ['± 卜'], `Expected neighbor positional fallback to select & confirm 盐! Logs:\n${logs.join('\n')}`);
    assert.ok(logs.some((m) => m.includes('启用静态表邻位坐标兜底')), 'Expected positional fallback log');
  }
});

test('AP Fix #5: material fullwidth-dot + MAX preview cross-check, anti-double-click 开始生产, and catalog sync pruning', { skip: !HAS_LOCAL_AP_FIXTURES && 'Local data/ fixtures not present' }, async () => {
  const { createStorage } = require('../src/backend/storage');
  const { createProjectStore } = require('../src/backend/projects');
  const { loadApCatalog, mergeCatalogIntoStrategy } = require('../src/shared/ap-catalog');
  const prodDataDir = path.resolve(process.cwd(), 'data');
  const storage = createStorage(prodDataDir, { projectStore: createProjectStore(prodDataDir) });
  const cat = loadApCatalog(prodDataDir);

  // 5a: Catalog sync prunes obsolete items (e.g. 白糖) while keeping user order & settings for valid items and adding new ones
  {
    const saved = [
      { id: 'cat_金麦面粉', name: '金麦面粉', enabled: true, requireFullQueue: true, minMaterialCount: 100, maxProductStock: 500 },
      { id: 'cat_白糖', name: '白糖', enabled: true, requireFullQueue: false, minMaterialCount: 0, maxProductStock: 0 },
      { id: 'cat_盐', name: '盐', enabled: false, requireFullQueue: false, minMaterialCount: 0, maxProductStock: 0 },
    ];
    const synced = mergeCatalogIntoStrategy(saved, cat.productsByType['磨坊'] || []);
    assert.equal(synced.some((x) => x.name === '白糖'), false, 'Expected obsolete 白糖 pruned from strategy');
    assert.equal(synced[0].name, '金麦面粉', 'Expected user priority order preserved');
    assert.equal(synced[0].minMaterialCount, 100, 'Expected user per-product config preserved');
    assert.equal(synced[1].name, '盐');
    assert.equal(synced[1].enabled, false);
    assert.equal(synced.length, (cat.productsByType['磨坊'] || []).length, 'Expected exact match to current catalog items');
  }

  // 5b: 工作台 雕花首饰盒 where Slot #1 has fullwidth dot "4 ． 5 万 / 5" and Slot #2 is misread as "5/5",
  //     yet clicking MAX jumps stepper to 100 -> MAX preview cross-check recovers & queues 1 full batch!
  {
    const flow = await storage.loadFlow('flow_db294af1dd');
    let screen = 'building_mgmt';
    let selectedProduct = '';
    let stepperQty = 1;
    let emptySlots = 2;
    let startClicks = 0;
    const logs = [];
    const fakeWin = { hwnd: 5020, title: 'AzurPromilia', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
    let capSeq = 1;
    const parseReg = (r) => String(r || '').split(',').map(Number);

    const host = {
      emit(ev) { if (ev?.type === 'log') logs.push(ev.message); },
      async findWindow() { return fakeWin; },
      async windowInfo() { return fakeWin; },
      async focusWindow() { return true; },
      loadApCatalog: () => cat,
      async readAsset(name) {
        const p = path.resolve(prodDataDir, 'assets', name);
        return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
      },
      async matchTemplate() { return { found: false, score: 0 }; },
      async captureClient() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
      async captureFull() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
      async regionDiff() { return { meanDiff: 10.0 }; },
      async bgDrag() { return { ok: true }; },
      async drag() { return { ok: true }; },
      async bgClick(_hwnd, x, y) {
        if (screen === 'building_mgmt') { screen = 'workbench'; return { ok: true }; }
        if (screen === 'workbench' && x >= 520 && x <= 1160 && y >= 260 && y <= 920) {
          selectedProduct = '雕花首饰盒';
          stepperQty = 1;
        } else if (screen === 'workbench' && Math.abs(x - 1661) <= 30 && Math.abs(y - 831) <= 30) {
          stepperQty = 100; // Real game has plenty of materials -> MAX jumps to 100!
        } else if (screen === 'workbench' && Math.abs(x - 1578) <= 30 && Math.abs(y - 904) <= 30) {
          startClicks++;
          emptySlots--;
        }
        return { ok: true };
      },
      async click(x, y) { return this.bgClick(fakeWin.hwnd, x, y); },
      async bgKey(_hwnd, k) { if (k === 'esc' && screen === 'workbench') screen = 'building_mgmt'; return { ok: true }; },
      async key(k) { return this.bgKey(fakeWin.hwnd, k); },
      async ocrCapture(_capId, region) {
        const [rx, ry, rw, rh] = parseReg(region);
        const wrap = (lines) => ({ ok: true, lines });
        if (screen === 'building_mgmt') {
          if (rx === 1500 && ry === 160) return wrap([{ text: '生产建筑', x: 1629, y: 211 }]);
          if (rx === 150 && ry === 155) return wrap([{ text: 'NO.1', x: 251, y: 203 }]);
          return wrap([]);
        }
        if (rx === 45 && ry === 155) return wrap([{ text: '工作台', x: 149, y: 192 }]);
        if (rx === 220 && rw === 265 && rh === 90) {
          const idx = Math.round((ry - 555) / 99);
          return wrap([{ text: idx >= 4 - emptySlots ? '空闲中' : '0/100 00:05:00', x: 336, y: ry + 42 }]);
        }
        if (rx === 532 && ry === 260 && rw === 124) return wrap([{ text: '雕花首饰盒', x: 594, y: 701 }]);
        if (rx === 1235 && ry === 200) return wrap([{ text: selectedProduct, x: 1312, y: 222 }]);
        if (rx === 1235 && ry === 244) return wrap([{ text: '拥有数量：0', x: 1347, y: 261 }]);
        if (rx === 1340 && ry === 808) return wrap([{ text: String(stepperQty), x: 1467, y: 830 }]);
        if (rx === 1215 && ry === 380) return wrap([{ text: '4 ． 5 万 / 5', x: 1298, y: 402 }]);
        if (rx === 1265 && ry === 485) return wrap([{ text: '5 / 5', x: 1349, y: 508 }]); // Misread low!
        if (rx === 1250 && ry === 872) return wrap([{ text: '00:04:00', x: 1336, y: 895 }]);
        return wrap([]);
      },
    };

    const rt = new RunRuntime({
      runId: 'r_ap_fix5b',
      flow,
      settings: {},
      dryRun: false,
      host,
      options: {
        game_branch: 'local',
        building_name: '工作台',
        instance_label: '工作台 #1',
        building_no: 1,
        building_enabled: true,
        full_queue_mode: 'yes',
        strategy: [{ id: 's1', name: '雕花首饰盒', enabled: true, requireFullQueue: true, minMaterialCount: 0, maxProductStock: 0 }],
      },
    });
    rt.sleep = async () => {};
    const res = await new Executor(rt, host).runTop(flow);
    assert.equal(res.status, 'success', logs.join('\n'));
    assert.equal(startClicks, 1, `Expected MAX preview cross-check to queue 1 full batch! Logs:\n${logs.join('\n')}`);
    assert.ok(logs.some((m) => m.includes('点 MAX 实测可产 100 份')), 'Expected MAX preview recovery log');
  }

  // 5c: 制革铺 精鞣皮革 (2892/3 -> 1 full queue of 500): after 1st click 开始生产, leftQueue visually changes (meanDiff=8.5)
  //     while OCR lags for 1 read -> MUST NOT double-click 开始生产!
  {
    const flow = await storage.loadFlow('flow_db294af1dd');
    let screen = 'building_mgmt';
    let selectedProduct = '';
    let stepperQty = 1;
    let emptySlots = 3;
    let startClicks = 0;
    let lagReadsRemaining = 0;
    const logs = [];
    const fakeWin = { hwnd: 5021, title: 'AzurPromilia', client_x: 0, client_y: 0, client_width: 1920, client_height: 1080 };
    let capSeq = 1;
    const parseReg = (r) => String(r || '').split(',').map(Number);

    const host = {
      emit(ev) { if (ev?.type === 'log') logs.push(ev.message); },
      async findWindow() { return fakeWin; },
      async windowInfo() { return fakeWin; },
      async focusWindow() { return true; },
      loadApCatalog: () => cat,
      async readAsset(name) {
        const p = path.resolve(prodDataDir, 'assets', name);
        return { name, mtime: 1, base64: fs.readFileSync(p).toString('base64') };
      },
      async matchTemplate() { return { found: false, score: 0 }; },
      async captureClient() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
      async captureFull() { return { captureId: capSeq++, width: 1920, height: 1080 }; },
      async regionDiff(_c1, _c2, region) {
        const [rx, ry] = parseReg(region);
        // leftQueueReg = 200, 550 -> visibly changed after 1st click!
        if (rx === 200 && ry === 550 && startClicks >= 1) return { meanDiff: 8.5 };
        return { meanDiff: 10.0 };
      },
      async bgDrag() { return { ok: true }; },
      async drag() { return { ok: true }; },
      async bgClick(_hwnd, x, y) {
        if (screen === 'building_mgmt') { screen = 'leather'; return { ok: true }; }
        if (screen === 'leather' && Math.abs(x - 1015) <= 80 && y >= 200 && y <= 400) {
          selectedProduct = '精鞣皮革';
          stepperQty = 1;
        } else if (screen === 'leather' && Math.abs(x - 1661) <= 30 && Math.abs(y - 831) <= 30) {
          stepperQty = 500;
        } else if (screen === 'leather' && Math.abs(x - 1578) <= 30 && Math.abs(y - 904) <= 30) {
          startClicks++;
          emptySlots--;
          lagReadsRemaining = 1; // First readLeftQueue() after click still shows old emptySlots (simulating UI lag!)
        }
        return { ok: true };
      },
      async click(x, y) { return this.bgClick(fakeWin.hwnd, x, y); },
      async bgKey(_hwnd, k) { if (k === 'esc' && screen === 'leather') screen = 'building_mgmt'; return { ok: true }; },
      async key(k) { return this.bgKey(fakeWin.hwnd, k); },
      async ocrCapture(_capId, region) {
        const [rx, ry, rw, rh] = parseReg(region);
        const wrap = (lines) => ({ ok: true, lines });
        if (screen === 'building_mgmt') {
          if (rx === 1500 && ry === 160) return wrap([{ text: '生产建筑', x: 1629, y: 211 }]);
          if (rx === 150 && ry === 155) return wrap([{ text: 'NO.1', x: 251, y: 203 }]);
          return wrap([]);
        }
        if (rx === 45 && ry === 155) return wrap([{ text: '制革铺', x: 149, y: 192 }]);
        if (rx === 220 && rw === 265 && rh === 90) {
          const idx = Math.round((ry - 555) / 99);
          const reportedEmpty = lagReadsRemaining > 0 ? emptySlots + 1 : emptySlots;
          if (idx === 3 && lagReadsRemaining > 0) lagReadsRemaining--;
          return wrap([{ text: idx >= 4 - reportedEmpty ? '空闲中' : '0/500 00:25:00', x: 336, y: ry + 42 }]);
        }
        if (rx === 850 && ry === 195 && rw === 205) return wrap([{ text: '精鞣皮革', x: 907, y: 264 }]);
        if (rx === 1235 && ry === 200) return wrap([{ text: selectedProduct, x: 1312, y: 222 }]);
        if (rx === 1235 && ry === 244) return wrap([{ text: '拥有数量：851', x: 1347, y: 261 }]);
        if (rx === 1340 && ry === 808) return wrap([{ text: String(stepperQty), x: 1467, y: 830 }]);
        if (rx === 1215 && ry === 380) return wrap([{ text: '2892 / 3', x: 1298, y: 402 }]);
        if (rx === 1250 && ry === 872) return wrap([{ text: '00:25:00', x: 1336, y: 895 }]);
        return wrap([]);
      },
    };

    const rt = new RunRuntime({
      runId: 'r_ap_fix5c',
      flow,
      settings: {},
      dryRun: false,
      host,
      options: {
        game_branch: 'local',
        building_name: '制革铺',
        instance_label: '制革铺',
        building_no: 1,
        building_enabled: true,
        full_queue_mode: 'yes',
        strategy: [{ id: 's1', name: '精鞣皮革', enabled: true, requireFullQueue: true, minMaterialCount: 0, maxProductStock: 0 }],
      },
    });
    rt.sleep = async () => {};
    const res = await new Executor(rt, host).runTop(flow);
    assert.equal(res.status, 'success', logs.join('\n'));
    assert.equal(startClicks, 1, `Expected EXACTLY 1 click on 开始生产 (no double-click on lag!), got ${startClicks}. Logs:\n${logs.join('\n')}`);
    assert.equal(emptySlots, 2, 'Expected exactly 1 queue consumed (3 -> 2)');
  }
});
