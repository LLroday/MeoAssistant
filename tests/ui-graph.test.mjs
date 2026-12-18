import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { navigateTo, findScreenPath, deriveIncomingParents } = require('../src/engine/ui-navigator');
const {
  projectAnchoredPoint,
  unprojectAnchoredPoint,
  projectAnchoredRegion,
  computeCoordScale,
  toPhysicalPoint,
} = require('../src/engine/coord-space');
const { compileUiGraph, evaluateGraphFrame, evaluateGraphOffline, executeGraphAction } = require('../src/engine/ui-graph-runtime');
const { createTickFrame } = require('../src/engine/ui-state-machine');
const { validateGraphStructure, computeRadialForceLayout } = require('../src/shared/ui-graph-schema');
const { createUiGraphStore } = require('../src/backend/ui-graphs');
const {
  createUiGraphRecorder,
  synthesizeRecordedGraph,
  analyzeFrameQuality,
  isTransientBlankFrame,
  computeTrackedKeys,
} = require('../src/backend/ui-graph-recorder');
const { createStorage } = require('../src/backend/storage');
const { createConfigStore } = require('../src/backend/config');
const { createProjectStore } = require('../src/backend/projects');
const { createRunner } = require('../src/backend/runner');
const { createToolkit, TOOL_SCHEMAS } = require('../src/backend/tools');
const { exportBundle, importBundle } = require('../src/backend/bundles');
const { validate: validateFlow } = require('../src/shared/validation');
const winhelper = require('../src/engine/winhelper');

// Tiny zero-dep PNG generator for offline reference-image confusion-matrix tests
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}
function makeSolidPngBase64(w, h, [r, g, b]) {
  const stride = w * 4 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const off = y * stride;
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      const i = off + 1 + x * 4;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; raw[i + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

function makeMockSdk(logs = []) {
  return {
    log: (m, lvl = 'info') => logs.push({ m, lvl }),
    sleep: async () => {},
    checkStop: () => {},
    window: { setCoordReference: () => {} },
  };
}

test('GAP-108 P1 Dijkstra + global shortcuts + dynamic $back with known historyStack and unknown mid-flow divert', async () => {
  const f = async () => {};
  const screens = {
    overworld: { layer: 'base', transitions: { esc_menu: { run: f, cost: 1 }, shop: { run: f, cost: 1 } } },
    esc_menu: { layer: 'screen', transitions: { shop: { run: f, cost: 1 }, bag: { run: f, cost: 1 }, overworld: { run: f, cost: 1 } } },
    shop: { layer: 'screen', transitions: { $back: { run: f, cost: 1.2, unknownBackCost: 2.5 } } },
    bag: { layer: 'screen', transitions: { $back: { run: f, cost: 1.2, unknownBackCost: 2.5 } } },
  };

  // Auto-derives incoming parents for `shop` -> [overworld, esc_menu]
  assert.deepEqual(deriveIncomingParents(screens, 'shop').sort(), ['esc_menu', 'overworld']);

  // With known historyStack = [overworld, esc_menu, shop], `$back` resolves deterministically to esc_menu (cost 1.2 + 1 = 2.2)
  assert.deepEqual(
    findScreenPath(screens, 'shop', 'bag', { historyStack: ['overworld', 'esc_menu', 'shop'] }),
    ['shop', 'esc_menu', 'bag'],
  );

  // Global shortcut edge (`* -> bag`, cost 0.85) beats uncertain `$back` (cost 2.5 + 1 = 3.5)!
  assert.deepEqual(
    findScreenPath(screens, 'shop', 'bag', { globalTransitions: { bag: { run: f, cost: 0.85 } } }),
    ['shop', 'bag'],
  );

  // Mid-flow unknown entry stack simulation:
  // Start directly on `shop`, actual parent behind `X` is `overworld` (NOT `esc_menu`!).
  // Router clicks X -> observes `overworld` (diverted!) -> replans overworld -> esc_menu -> bag and reaches bag cleanly!
  const world = { screen: 'shop', parentOfShop: 'overworld', actions: [] };
  const liveScreens = {
    overworld: {
      layer: 'base',
      transitions: {
        esc_menu: async () => { world.actions.push('esc'); world.screen = 'esc_menu'; },
        shop: async () => { world.actions.push('open_shop_direct'); world.parentOfShop = 'overworld'; world.screen = 'shop'; },
      },
    },
    esc_menu: {
      layer: 'screen',
      transitions: {
        shop: async () => { world.actions.push('open_shop_esc'); world.parentOfShop = 'esc_menu'; world.screen = 'shop'; },
        bag: async () => { world.actions.push('open_bag'); world.screen = 'bag'; },
      },
    },
    shop: {
      layer: 'screen',
      transitions: {
        $back: {
          run: async () => { world.actions.push('click_X'); world.screen = world.parentOfShop; },
          possibleTargets: ['esc_menu', 'overworld'],
          cost: 1.2,
          unknownBackCost: 2.5,
        },
      },
    },
    bag: { layer: 'screen', transitions: {} },
  };
  const res = await navigateTo(makeMockSdk(), {
    target: 'bag',
    detectCurrent: () => world.screen,
    screens: liveScreens,
    pollIntervalMs: 20,
  });
  assert.equal(res.ok, true);
  assert.equal(res.reached, 'bag');
  assert.deepEqual(res.path, ['shop', 'overworld', 'esc_menu', 'bag']);
  assert.deepEqual(world.actions, ['click_X', 'esc', 'open_bag']);
});

test('GAP-108 P1 layered classification priority (modal > transient > screen > base) and automatic modal dismiss', async () => {
  const world = { screen: 'reward_modal', modalOpen: true, dismissed: 0, enteredShop: 0 };
  const res = await navigateTo(makeMockSdk(), {
    target: 'shop',
    screens: {
      // Intentionally declared base BEFORE modal to verify strict layer priority sorting!
      overworld: {
        layer: 'base',
        detect: () => true, // Base background is STILL visible behind modal!
        transitions: {
          shop: async () => { world.enteredShop += 1; world.screen = 'shop'; },
        },
      },
      reward_modal: {
        layer: 'modal',
        detect: () => world.modalOpen,
        dismiss: async () => { world.dismissed += 1; world.modalOpen = false; world.screen = 'overworld'; },
        transitions: {},
      },
      shop: {
        layer: 'screen',
        detect: () => !world.modalOpen && world.screen === 'shop',
        transitions: {},
      },
    },
    pollIntervalMs: 20,
  });
  assert.equal(res.ok, true);
  assert.equal(world.dismissed, 1, 'modal layer must take priority over base screen and auto-dismiss');
  assert.equal(world.enteredShop, 1);
  assert.deepEqual(res.path, ['reward_modal', 'overworld', 'shop']);
});

test('GAP-108 P1 declarative runtime: O(1) shared OCR anchor, keyRef resolution, code overrides & validateFlow', async () => {
  const graph = {
    id: 'default',
    project: 'demo_proj',
    reference_width: 1920,
    reference_height: 1080,
    shared_anchors: {
      title_bar: { kind: 'ocr', region: '60,20,300,50', scale: 2 },
    },
    key_bindings: { menu_key: 'escape' },
    screens: {
      overworld: {
        id: 'overworld', name: '主场景', layer: 'base',
        detect: { all: [{ kind: 'cursor_state', expectPointerLocked: true }] },
      },
      esc_menu: {
        id: 'esc_menu', name: 'ESC菜单', layer: 'screen',
        detect: { all: [{ kind: 'cursor_state', expectPointerLocked: false }, { kind: 'ocr_anchor', anchor: 'title_bar', includes: '菜单' }] },
      },
      shop: {
        id: 'shop', name: '商城', layer: 'screen',
        detect: { all: [{ kind: 'cursor_state', expectPointerLocked: false }, { kind: 'ocr_anchor', anchor: 'title_bar', includes: '商城' }] },
      },
      bag: {
        id: 'bag', name: '背包', layer: 'screen',
        detect: { all: [{ kind: 'cursor_state', expectPointerLocked: false }, { kind: 'ocr_anchor', anchor: 'title_bar', includes: '背包' }] },
      },
    },
    edges: [
      { id: 'e1', from: 'overworld', to: 'esc_menu', cost: 0.8, action: { kind: 'key', keyRef: 'menu_key', holdMs: 50 } },
      { id: 'e2', from: 'esc_menu', to: 'shop', cost: 1.0, action: { kind: 'click', x: 1400, y: 400 } },
      { id: 'e3', from: 'shop', to: '$back', cost: 1.2, action: { kind: 'click', x: 1850, y: 48 } },
    ],
  };

  // Verify O(1) shared OCR anchor: across 3 OCR-checked screens, `sdk.ocr` is called AT MOST ONCE per frame!
  let ocrCalls = 0;
  const pressedKeys = [];
  const clicked = [];
  const state = { locked: true, title: '' };
  const fakeSdk = {
    ...makeMockSdk(),
    capture: async () => ({ captureId: 1, width: 1920, height: 1080 }),
    scan: async (checks) => {
      const results = {};
      for (const c of checks) {
        if (c.kind === 'cursor_state') {
          const ok = c.expectPointerLocked === undefined ? true : (state.locked === c.expectPointerLocked);
          results[c.id] = { found: ok, matched: ok, pointerLocked: state.locked };
        }
      }
      return { results };
    },
    ocr: async () => {
      ocrCalls += 1;
      return state.title ? [{ text: state.title, x: 100, y: 35 }] : [];
    },
    key: async (k) => {
      pressedKeys.push(k);
      if (k === 'f11') { state.locked = false; state.title = '菜单'; }
    },
    click: async (x, y) => {
      clicked.push([x, y]);
      if (x === 1400 && y === 400) state.title = '商城';
    },
  };

  // Evaluate single frame on `bag` -> only 1 OCR call despite 3 OCR screens!
  state.locked = false;
  state.title = '背包';
  const frame = createTickFrame(fakeSdk);
  const ev = await evaluateGraphFrame(graph, frame, fakeSdk);
  assert.equal(ev.screenId, 'bag');
  assert.equal(ocrCalls, 1, 'shared_anchors.title_bar must be OCRd only ONCE per frame across all screens');

  // Navigate with keyMap override (`menu_key -> f11`) from overworld -> shop
  state.locked = true;
  state.title = '';
  const nav = await navigateTo(fakeSdk, {
    graph,
    target: 'shop',
    keyMap: { menu_key: 'f11' },
    pollIntervalMs: 20,
  });
  assert.equal(nav.ok, true);
  assert.deepEqual(nav.path, ['overworld', 'esc_menu', 'shop']);
  assert.deepEqual(pressedKeys, ['f11']);
  assert.deepEqual(clicked, [[1400, 400]]);

  // validateFlow accepts graph-based navigateTo & detectScreen with 0 errors and 0 spurious warnings
  const valRes = validateFlow({
    id: 'f_test',
    name: 'UI图谱流',
    mode: 'script',
    target: { window_title: 'DemoApp', reference_width: 1920, reference_height: 1080 },
    script: 'const cur = await meo.ui.detectScreen({ graph: "default" });\nif (cur.screenId !== "shop") await meo.ui.navigateTo({ graph: "default", target: "shop" });',
    nodes: [],
    edges: [],
  });
  assert.equal(valRes.ok, true, `validateFlow errors: ${valRes.errors.join('; ')}`);
  assert.equal(valRes.warnings.length, 0, `unexpected warnings: ${valRes.warnings.join('; ')}`);
});

test('GAP-108 P1 offline confusion-matrix validator catches cross-screen collision and leaks 0 winhelper captures', async () => {
  if (process.platform !== 'win32') return;
  const tmpDir = path.join(os.tmpdir(), `meo-uigraph-eval-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const store = createUiGraphStore(tmpDir);
    store.upsertScreen('p1', 'default', {
      id: 'red_page', name: '红页', layer: 'screen',
      detect: { all: [{ kind: 'color_ratio', region: '20,20,120,80', color: '#e62828', tolerance: 25, minRatio: 0.5 }] },
    });
    store.upsertScreen('p1', 'default', {
      id: 'blue_page', name: '蓝页', layer: 'screen',
      detect: { all: [{ kind: 'color_ratio', region: '20,20,120,80', color: '#2850e6', tolerance: 25, minRatio: 0.5 }] },
    });
    store.upsertEdge('p1', 'default', { from: 'red_page', to: 'blue_page', action: { kind: 'click', x: 100, y: 100 } });
    store.addScreenRef('p1', 'default', 'red_page', { base64: makeSolidPngBase64(200, 120, [230, 40, 40]), format: 'png', width: 200, height: 120 });
    store.addScreenRef('p1', 'default', 'blue_page', { base64: makeSolidPngBase64(200, 120, [40, 80, 230]), format: 'png', width: 200, height: 120 });

    const g1 = store.get('p1', 'default');
    const cleanEval = await evaluateGraphOffline(g1, {
      resolveRefPath: (f) => store.getRefFilePath('p1', 'default', f),
      winhelper,
    });
    assert.equal(cleanEval.ok, true);
    assert.equal(cleanEval.offline_eval.evaluated_refs, 2);
    assert.equal(cleanEval.offline_eval.collisions.length, 0);
    assert.equal(cleanEval.offline_eval.self_misses.length, 0);
    assert.equal(cleanEval.offline_eval.screen_health.red_page.status, 'healthy');
    assert.equal(cleanEval.offline_eval.screen_health.blue_page.status, 'healthy');

    // Now add a colliding screen that ALSO matches red_page!
    store.upsertScreen('p1', 'default', {
      id: 'dup_red', name: '撞脸红页', layer: 'screen',
      detect: { all: [{ kind: 'color_ratio', region: '20,20,120,80', color: '#e62828', tolerance: 30, minRatio: 0.4 }] },
    });
    const g2 = store.get('p1', 'default');
    const badEval = await evaluateGraphOffline(g2, {
      resolveRefPath: (f) => store.getRefFilePath('p1', 'default', f),
      winhelper,
    });
    assert.equal(badEval.ok, false);
    assert.ok(badEval.offline_eval.collisions.some((c) => c.ref_screen === 'red_page' && c.false_matched_screen === 'dup_red'));

    // GAP-107 check: evaluateGraphOffline MUST release every imported capture!
    const mem = await winhelper.call('memory_stats', {}, 5000);
    assert.equal(mem.captureCount, 0, 'offline validator must release all imported captures in finally');
  } finally {
    winhelper.shutdown();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-108 P2 synthesizeRecordedGraph: auto-clusters screens, detects $back multi-parent X & promotes global shortcuts', () => {
  const makeGrid = (r, g, b) => Array.from({ length: 12 }, (_, i) => ({
    r: 0, c: i, x: i * 160, y: 0, w: 160, h: 135, meanR: r, meanG: g, meanB: b, luma: (r + g + b) / 3,
  }));

  const snapWorld = () => ({ width: 1920, height: 1080, cursorLocked: true, titleText: '', grid: makeGrid(40, 140, 60) });
  const snapEsc = () => ({ width: 1920, height: 1080, cursorLocked: false, titleText: '菜单', grid: makeGrid(30, 35, 50) });
  const snapShop = () => ({ width: 1920, height: 1080, cursorLocked: false, titleText: '商城', grid: makeGrid(210, 170, 50) });
  const snapBag = () => ({ width: 1920, height: 1080, cursorLocked: false, titleText: '背包', grid: makeGrid(60, 90, 200) });

  const samples = [
    // Path 1: overworld --ESC--> esc_menu --click(shop)--> shop --click(X at 1852,48)--> esc_menu
    { pre: snapWorld(), post: snapEsc(), action: { kind: 'key', key: 'escape', holdMs: 60 } },
    { pre: snapEsc(), post: snapShop(), action: { kind: 'click', x: 1420, y: 410, button: 'left' } },
    { pre: snapShop(), post: snapEsc(), action: { kind: 'click', x: 1852, y: 48, button: 'left' } },
    // Path 2: overworld --click(shop_hud)--> shop --click(X at 1850,50)--> overworld (SAME X button returned to different parent!)
    { pre: snapWorld(), post: snapShop(), action: { kind: 'click', x: 1700, y: 120, button: 'left' } },
    { pre: snapShop(), post: snapWorld(), action: { kind: 'click', x: 1850, y: 50, button: 'left' } },
    // Global shortcut B -> bag used from TWO different screens (overworld and esc_menu)
    { pre: snapWorld(), post: snapBag(), action: { kind: 'key', key: 'b', holdMs: 60 } },
    { pre: snapEsc(), post: snapBag(), action: { kind: 'key', key: 'b', holdMs: 60 } },
  ];

  const { graph, summary } = synthesizeRecordedGraph(samples, { project: 'my_app', graph_id: 'default' });
  assert.equal(summary.clusters_found, 4, 'must deduplicate repeated visits into exactly 4 screens');
  assert.ok(graph.shared_anchors.title_bar, 'must auto-create shared title_bar OCR anchor');

  // Verify the X button on shop was automatically promoted to `$back` with both parents!
  const shopId = Object.keys(graph.screens).find((k) => graph.screens[k].name === '商城');
  assert.ok(shopId);
  const backEdge = graph.edges.find((e) => e.from === shopId && e.to === '$back');
  assert.ok(backEdge, 'repeated close button returning to 2 distinct parents must auto-upgrade to to="$back"');
  assert.equal(backEdge.possible_targets.length, 2);

  // Verify key `b` -> bag was promoted to a global shortcut (`from: "*"`)!
  const bagId = Object.keys(graph.screens).find((k) => graph.screens[k].name === '背包');
  const globalBag = graph.edges.find((e) => e.from === '*' && e.to === bagId && e.action?.key === 'b');
  assert.ok(globalBag, 'hotkey used from >=2 distinct screens to reach same target must promote to from="*"');

  // Structural check passes cleanly
  const st = validateGraphStructure(graph);
  assert.equal(st.ok, true, `structural errors: ${st.errors.join('; ')}`);
});

test('GAP-108 P1+P3 MCP tools & .meobundle export/import round-trip preserve UI graphs and reference images', async () => {
  const tmp1 = path.join(os.tmpdir(), `meo-uigraph-mcp-1-${Date.now()}`);
  const tmp2 = path.join(os.tmpdir(), `meo-uigraph-mcp-2-${Date.now()}`);
  fs.mkdirSync(tmp1, { recursive: true });
  fs.mkdirSync(tmp2, { recursive: true });
  let runner1 = null;
  try {
    // Verify all 15 UI graph MCP tools are registered
    const toolNames = new Set(TOOL_SCHEMAS.map((t) => t.function.name));
    for (const reqTool of [
      'list_ui_graphs', 'create_ui_graph', 'update_ui_graph', 'delete_ui_graph', 'get_ui_graph',
      'upsert_ui_screen', 'save_ui_screen_ref', 'merge_ui_screens', 'delete_ui_screen',
      'upsert_ui_edge', 'delete_ui_edge', 'validate_ui_graph', 'test_ui_route',
      'start_ui_graph_recording', 'stop_ui_graph_recording',
    ]) {
      assert.ok(toolNames.has(reqTool), `missing MCP tool schema: ${reqTool}`);
    }

    const storage1 = createStorage(tmp1);
    const config1 = createConfigStore(tmp1);
    const projects1 = createProjectStore(tmp1);
    const uiGraphs1 = createUiGraphStore(tmp1);
    projects1.create({ id: 'sample_app', name: '示例应用' });
    runner1 = createRunner({ storage: storage1, configStore: config1, llm: null, broadcast: () => {}, uiGraphStore: uiGraphs1 });
    const toolkit = createToolkit({ storage: storage1, projectStore: projects1, runner: runner1, configStore: config1, uiGraphStore: uiGraphs1 });

    // Create screens & edges via MCP tools
    const s1 = await toolkit.runTool('upsert_ui_screen', {
      project: 'sample_app',
      shared_anchors: { title_bar: { kind: 'ocr', region: '50,15,300,50', scale: 2 } },
      screen: { id: 'home', name: '首页', layer: 'base', detect: { all: [{ kind: 'cursor_state', expectPointerLocked: true }] } },
    });
    assert.equal(s1.ok, true);
    const s2 = await toolkit.runTool('upsert_ui_screen', {
      project: 'sample_app',
      screen: { id: 'settings', name: '设置', layer: 'screen', detect: { all: [{ kind: 'ocr_anchor', anchor: 'title_bar', includes: '设置' }] } },
    });
    assert.equal(s2.ok, true);
    const e1 = await toolkit.runTool('upsert_ui_edge', {
      project: 'sample_app',
      edge: { from: 'home', to: 'settings', action: { kind: 'key', key: 'escape' } },
    });
    assert.equal(e1.ok, true);
    uiGraphs1.addScreenRef('sample_app', 'default', 'settings', {
      base64: makeSolidPngBase64(64, 64, [20, 40, 80]),
      format: 'png',
      width: 64,
      height: 64,
    });

    // Dry-run route test via MCP tool
    const routeTest = await toolkit.runTool('test_ui_route', {
      project: 'sample_app',
      target: 'settings',
      dry_run: true,
      start_screen: 'home',
    });
    assert.equal(routeTest.ok, true);
    assert.deepEqual(routeTest.path, ['home', 'settings']);

    // Save a script flow that uses `meo.ui.navigateTo({ graph: 'default', target: 'settings' })` and export bundle
    await storage1.saveFlow({
      id: 'flow_uigraph_demo',
      name: '路由示例流',
      project: 'sample_app',
      mode: 'script',
      script: 'await meo.ui.navigateTo({ graph: "default", target: "settings" });',
      nodes: [],
      edges: [],
    });
    const bundle = await exportBundle(
      { storage: storage1, projectStore: projects1, uiGraphStore: uiGraphs1, dataDir: tmp1 },
      { projectId: 'sample_app' },
    );
    assert.equal(bundle.summary.ui_graphs, 1);
    assert.equal(bundle.ui_graphs.length, 1);

    // Import into a brand new clean workspace tmp2
    const storage2 = createStorage(tmp2);
    const projects2 = createProjectStore(tmp2);
    const uiGraphs2 = createUiGraphStore(tmp2);
    const impRes = await importBundle(
      { storage: storage2, projectStore: projects2, uiGraphStore: uiGraphs2, dataDir: tmp2 },
      bundle,
      { targetProject: 'imported_app' },
    );
    assert.deepEqual(impRes.imported.ui_graphs, ['default']);
    const importedGraph = uiGraphs2.get('imported_app', 'default');
    assert.ok(importedGraph);
    assert.ok(importedGraph.screens.home && importedGraph.screens.settings);
    assert.equal(importedGraph.edges.length, 1);
    const refFile = importedGraph.screens.settings.refs[0]?.file;
    assert.ok(refFile && fs.existsSync(uiGraphs2.getRefFilePath('imported_app', 'default', refFile)), 'reference image must survive bundle import');
  } finally {
    if (runner1) await runner1.shutdown().catch(() => {});
    winhelper.shutdown();
    try { fs.rmSync(tmp1, { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(tmp2, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-108 P2 blank/fade curtain filter, hotkey exclusion, manual mode & deferred long-load link recovery', async () => {
  const mkSolidGrid = (r, g, b) => {
    const cells = [];
    for (let i = 0; i < 96; i += 1) {
      cells.push({
        x: (i % 12) * 160,
        y: Math.floor(i / 12) * 135,
        w: 160,
        h: 135,
        meanR: r,
        meanG: g,
        meanB: b,
        luma: Math.round(0.299 * r + 0.587 * g + 0.114 * b),
      });
    }
    return cells;
  };
  const mkUiGrid = (baseR, baseG, baseB, accentR, accentG, accentB) => {
    const cells = mkSolidGrid(baseR, baseG, baseB);
    // Add high-contrast buttons/panel regions so it's a real UI (even on dark theme!)
    for (let i = 0; i < 18; i += 1) {
      cells[i].meanR = accentR;
      cells[i].meanG = accentG;
      cells[i].meanB = accentB;
      cells[i].luma = Math.round(0.299 * accentR + 0.587 * accentG + 0.114 * accentB);
    }
    return cells;
  };

  // 1) Blank / fade / monochrome detection vs legitimate dark UI
  const blackFade = analyzeFrameQuality(mkSolidGrid(4, 4, 5));
  assert.equal(blackFade.blank, true);
  assert.equal(blackFade.reason, 'black_fade');

  const whiteFlash = analyzeFrameQuality(mkSolidGrid(250, 250, 250));
  assert.equal(whiteFlash.blank, true);
  assert.equal(whiteFlash.reason, 'white_fade');

  const beigeCurtain = analyzeFrameQuality(mkSolidGrid(210, 200, 180));
  assert.equal(beigeCurtain.blank, true);
  assert.equal(beigeCurtain.reason, 'monochrome_curtain');

  const darkThemeUi = analyzeFrameQuality(mkUiGrid(18, 22, 32, 140, 120, 240));
  assert.equal(darkThemeUi.blank, false, 'dark UI with bright panels/buttons must NOT be treated as blank');

  // 2) Hotkey exclusion prevents F6/F7/F8/custom single-key hotkeys from polluting tracked nav keys
  const tracked = computeTrackedKeys({
    toggle_uigraph_record: 'F6',
    uigraph_capture_screen: 'F7',
    toggle_demo_record: 'F8',
    custom_single: 'F4',
  });
  assert.equal(tracked.includes('f6'), false);
  assert.equal(tracked.includes('f7'), false);
  assert.equal(tracked.includes('f4'), false);
  assert.equal(tracked.includes('escape'), true);

  // 3) synthesizeRecordedGraph filters residual blank samples, keeps standaloneSnaps & calibrates slow settle_sec
  const gA = mkUiGrid(20, 40, 90, 220, 210, 60);
  const gB = mkUiGrid(40, 95, 45, 240, 120, 40);
  const gC = mkUiGrid(95, 30, 75, 80, 230, 240);
  const gBlack = mkSolidGrid(3, 3, 3);
  const syn = synthesizeRecordedGraph(
    [
      {
        pre: { width: 1920, height: 1080, grid: gA, titleText: 'Lobby', cursorLocked: false },
        post: { width: 1920, height: 1080, grid: gBlack, titleText: '', cursorLocked: false },
        action: { kind: 'click', x: 500, y: 500, button: 'left' },
        elapsedMs: 400,
      },
      {
        pre: { width: 1920, height: 1080, grid: gA, titleText: 'Lobby', cursorLocked: false },
        post: { width: 1920, height: 1080, grid: gB, titleText: 'Inventory', cursorLocked: false },
        action: { kind: 'click', x: 500, y: 500, button: 'left' },
        elapsedMs: 3200,
        sawBlank: true,
      },
    ],
    {
      project: 'rec_test',
      standaloneSnaps: [{ width: 1920, height: 1080, grid: gC, titleText: 'Mailbox', cursorLocked: false, manual: true }],
    },
  );
  assert.equal(syn.summary.filtered_blank_samples, 1);
  assert.ok(syn.graph.screens.lobby && syn.graph.screens.inventory && syn.graph.screens.mailbox, 'standalone anchor preserved & blank filtered');
  assert.equal(syn.graph.edges.length, 1);
  assert.ok((syn.graph.edges[0].settle_sec || 0) >= 3.0, 'slow transition calibrates realistic settle_sec');

  // 4) Interactive Manual Mode end-to-end with mocked winhelper (zero real window needed)
  const tmpDir = path.join(os.tmpdir(), `meo-uigraph-rec-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  let curGrid = gA;
  let curTitle = 'Lobby';
  let keyStates = {};
  let cursorPos = { x: 800, y: 400 };
  let releasedCaptures = 0;
  let capSeq = 1;
  let hudHidden = false;
  const mockWinhelper = {
    async call(method, params = {}) {
      if (method === 'find_window') return { hwnd: 42, title: 'MockApp', client_width: 1920, client_height: 1080 };
      if (method === 'capture_client') return { captureId: capSeq++, width: 1920, height: 1080, png: 'AAAA' };
      if (method === 'grid_stats') return { ok: true, cells: curGrid };
      if (method === 'cursor_state') return { isForeground: true, insideClient: true, pointerLocked: false, x: cursorPos.x, y: cursorPos.y };
      if (method === 'get_key_states') return { ok: true, states: { ...keyStates } };
      if (method === 'release_capture') { releasedCaptures += 1; return { ok: true }; }
      if (method === 'hud_update') return { ok: true };
      if (method === 'hud_hide') { hudHidden = true; return { ok: true }; }
      return { ok: true };
    },
  };
  try {
    const store = createUiGraphStore(tmpDir);
    const rec = createUiGraphRecorder({
      uiGraphStore: store,
      winhelper: mockWinhelper,
      ocrFn: async () => [{ text: curTitle }],
    });
    await rec.start({ project: 'rec_test', graph_id: 'manual_demo', window_title: 'MockApp', mode: 'manual' });
    assert.equal(rec.status().mode, 'manual');
    assert.equal(rec.status().standalone_captured, 1, 'initial Lobby anchored automatically');

    // Simulate user clicking (800, 400) -> screen goes through black fade -> lands on Inventory
    keyStates = { mouse_left: true };
    await new Promise((r) => setTimeout(r, 70));
    keyStates = { mouse_left: false };
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(rec.status().last_action_label.includes('800,400'), 'manual mode remembers last click');

    // Pressing F7 during black fade MUST be rejected cleanly without corrupting chain
    curGrid = gBlack;
    curTitle = '';
    const badCap = await rec.captureCurrent({ linkPrevious: true });
    assert.equal(badCap.ok, false);
    assert.equal(badCap.blank, true);

    // Once Inventory loads, pressing F7 links Lobby --click(800,400)--> Inventory
    curGrid = gB;
    curTitle = 'Inventory';
    const goodCap = await rec.captureCurrent({ linkPrevious: true });
    assert.equal(goodCap.ok, true);
    assert.equal(goodCap.kind, 'transition');
    assert.equal(rec.status().transitions_captured, 1);

    // Standalone branch capture (Shift+F7) adds Mailbox without linking from Inventory, then undo pops it
    curGrid = gC;
    curTitle = 'Mailbox';
    const standCap = await rec.captureCurrent({ linkPrevious: false });
    assert.equal(standCap.ok, true);
    assert.equal(standCap.kind, 'standalone');
    const undone = rec.undoLast();
    assert.equal(undone.ok, true);

    const stopped = await rec.stop({ apply_to_graph: true });
    assert.equal(stopped.ok, true);
    assert.equal(hudHidden, true, 'HUD must always hide on stop');
    assert.equal(stopped.graph.edges.length, 1);
    assert.equal(stopped.graph.edges[0].from, 'lobby');
    assert.equal(stopped.graph.edges[0].to, 'inventory');
    assert.equal(stopped.graph.edges[0].action.x, 800);
    assert.ok(releasedCaptures >= capSeq - 1, 'all mock captures released in finally (GAP-107)');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-108 P3 computeRadialForceLayout separation & mergeScreens migrates edges/refs cleanly', () => {
  const tmpDir = path.join(os.tmpdir(), `meo-uigraph-merge-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const store = createUiGraphStore(tmpDir);
    store.upsertScreen('app', 'default', { id: 'hub', name: '主场景', layer: 'base', detect: { all: [{ kind: 'cursor_state', expectPointerLocked: true }] } });
    store.upsertScreen('app', 'default', { id: 'menu_a', name: '界面1', layer: 'screen', detect: { all: [{ kind: 'ocr', region: '0,0,100,40', includes: 'A' }] } });
    store.upsertScreen('app', 'default', { id: 'menu_a_dup', name: '界面3', layer: 'screen', detect: { all: [] } });
    store.upsertScreen('app', 'default', { id: 'shop', name: '商城', layer: 'subscreen', detect: { all: [{ kind: 'ocr', region: '0,0,100,40', includes: 'Shop' }] } });
    store.upsertEdge('app', 'default', { from: 'hub', to: 'menu_a', action: { kind: 'key', key: 'escape' } });
    store.upsertEdge('app', 'default', { from: 'menu_a_dup', to: 'shop', action: { kind: 'click', x: 500, y: 300 } });
    store.upsertEdge('app', 'default', { from: 'menu_a', to: 'menu_a_dup', action: { kind: 'click', x: 100, y: 100 } });
    store.upsertEdge('app', 'default', { from: 'shop', to: '$back', possible_targets: ['menu_a_dup', 'hub'], action: { kind: 'click', x: 1850, y: 40 } });

    const beforeGraph = store.get('app', 'default');
    const layout = computeRadialForceLayout(beforeGraph, { forceAll: true });
    const pts = Object.values(layout);
    assert.equal(pts.length, 4);
    for (let i = 0; i < pts.length; i += 1) {
      for (let j = i + 1; j < pts.length; j += 1) {
        const d = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y);
        assert.ok(d >= 110, `bubbles must not overlap in radial force layout (dist=${d.toFixed(1)})`);
      }
    }

    const merged = store.mergeScreens('app', 'default', 'menu_a_dup', 'menu_a');
    assert.equal(merged.ok, true);
    assert.equal(Boolean(merged.graph.screens.menu_a_dup), false, 'duplicate screen removed');
    assert.ok(merged.graph.edges.some((e) => e.from === 'menu_a' && e.to === 'shop'), 'outgoing edge migrated to menu_a');
    assert.equal(merged.graph.edges.some((e) => e.from === 'menu_a' && e.to === 'menu_a'), false, 'self-loop dropped');
    const backE = merged.graph.edges.find((e) => e.from === 'shop' && e.to === '$back');
    assert.ok(backE.possible_targets.includes('menu_a') && !backE.possible_targets.includes('menu_a_dup'), '$back possible_targets updated');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-108 multi-resolution: 9-slice edge_auto across 16:9/21:9/16:10, inverse unproject, and coordRef finally restore', async () => {
  // 1) Same aspect ratio (1920x1080 -> 1280x720 & 2560x1440): exact proportional scaling
  const p720 = projectAnchoredPoint(1877, 59, 1920, 1080, 1280, 720, 'edge_auto');
  assert.equal(p720.x, Math.round(1877 * (1280 / 1920)));
  assert.equal(p720.y, Math.round(59 * (720 / 1080)));

  // 2) Ultrawide 21:9 (1920x1080 -> 2560x1080): top-right X (1877,59) stays pinned 43px from right edge -> 2517,59!
  const pUwX = projectAnchoredPoint(1877, 59, 1920, 1080, 2560, 1080, 'edge_auto');
  assert.equal(pUwX.anchor, 'top-right');
  assert.equal(pUwX.x, 2517);
  assert.equal(pUwX.y, 59);

  // Center modal button (960, 540) stays centered on 21:9 -> (1280, 540)
  const pUwCenter = projectAnchoredPoint(960, 540, 1920, 1080, 2560, 1080, 'edge_auto');
  assert.equal(pUwCenter.anchor, 'center');
  assert.equal(pUwCenter.x, 1280);
  assert.equal(pUwCenter.y, 540);

  // Top-left back arrow (48, 42) stays pinned to top-left on 21:9 -> (48, 42)
  const pUwTL = projectAnchoredPoint(48, 42, 1920, 1080, 2560, 1080, 'edge_auto');
  assert.equal(pUwTL.anchor, 'top-left');
  assert.equal(pUwTL.x, 48);
  assert.equal(pUwTL.y, 42);

  // 16:10 (1920x1080 -> 1920x1200): bottom-right button (1840, 1020) stays pinned 60px from bottom -> (1840, 1140)
  const p1610BR = projectAnchoredPoint(1840, 1020, 1920, 1080, 1920, 1200, 'edge_auto');
  assert.equal(p1610BR.anchor, 'bottom-right');
  assert.equal(p1610BR.x, 1840);
  assert.equal(p1610BR.y, 1140);

  // Inverse unprojection round-trip (recording on 21:9 into 1920x1080 graph recovers 1877, 59!)
  const unproj = unprojectAnchoredPoint(2517, 59, 1920, 1080, 2560, 1080, 'edge_auto');
  assert.equal(unproj.x, 1877);
  assert.equal(unproj.y, 59);

  // Anchored region projection on 21:9 keeps top-left title_bar pinned to top-left
  const titleReg = projectAnchoredRegion('48,14,420,72', 1920, 1080, 2560, 1080, 'edge_auto');
  assert.equal(titleReg, '48,14,420,72');

  // 3) Live executeGraphAction delivers EXACT physical 21:9 pixel (2517, 59) even through a stretch coordSpace!
  const uwCoordScale = computeCoordScale({ refW: 1920, refH: 1080, fit: 'stretch' }, { width: 2560, height: 1080 });
  let physicalClicked = null;
  const mockUwSdk = {
    window: { getCoordSpace: () => uwCoordScale },
    click: async (lx, ly) => {
      physicalClicked = toPhysicalPoint(lx, ly, uwCoordScale);
    },
  };
  await executeGraphAction(mockUwSdk, { kind: 'click', x: 1877, y: 59 }, {
    reference_width: 1920,
    reference_height: 1080,
    coord_fit: 'edge_auto',
  });
  assert.ok(physicalClicked);
  assert.ok(Math.abs(physicalClicked.x - 2517) <= 1, `expected physical x≈2517 on 21:9, got ${physicalClicked.x}`);
  assert.ok(Math.abs(physicalClicked.y - 59) <= 1, `expected physical y≈59 on 21:9, got ${physicalClicked.y}`);

  // 4) navigateTo MUST restore caller's original coordRef in finally even when navigation fails!
  let activeCoordRef = { refW: 1280, refH: 720, fit: 'stretch' };
  const restoreSdk = {
    _snapshotCoordRef: () => (activeCoordRef ? { ...activeCoordRef } : null),
    _restoreCoordRef: (snap) => { activeCoordRef = snap ? { ...snap } : null; },
    window: {
      setCoordReference: (w, h, opts = {}) => { activeCoordRef = { refW: w, refH: h, fit: opts.fit || 'stretch' }; },
      getCoordSpace: () => ({ active: false, actualW: 1280, actualH: 720 }),
    },
    capture: async () => ({ captureId: 1, width: 1280, height: 720 }),
    scan: async () => ({ results: {} }),
    ocr: async () => [],
    sleep: async () => {},
    log: () => {},
  };
  const failRes = await navigateTo(restoreSdk, {
    graph: {
      id: 'g_restore',
      project: 'p',
      reference_width: 1920,
      reference_height: 1080,
      coord_fit: 'edge_auto',
      screens: {
        a: { id: 'a', name: 'A', layer: 'base', detect: { all: [{ kind: 'ocr', region: '0,0,100,40', includes: 'NEVER' }] } },
        b: { id: 'b', name: 'B', layer: 'screen', detect: { all: [{ kind: 'ocr', region: '0,0,100,40', includes: 'NEVER2' }] } },
      },
      edges: [{ from: 'a', to: 'b', action: { kind: 'key', key: 'escape' } }],
    },
    target: 'b',
    maxUnknownStreak: 1,
    pollIntervalMs: 20,
  });
  assert.equal(failRes.ok, false);
  assert.deepEqual(activeCoordRef, { refW: 1280, refH: 720, fit: 'stretch' }, 'caller coordRef MUST be restored after navigateTo exits');
});

test('GAP-108 decoupled multi-graph creation, multi-game binding/unbinding, duplicate & batch screen edit/delete', () => {
  const tmpDir = path.join(os.tmpdir(), `meo-uigraph-multi-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const store = createUiGraphStore(tmpDir);

    // 1) Create an unbound standalone graph
    const gFree = store.createGraph({ name: '通用登录路由', id: 'common_login', bound_projects: [] });
    assert.equal(gFree.project, 'global');
    assert.deepEqual(gFree.bound_projects, []);

    // 2) Create MULTIPLE graphs bound to the SAME game (game_a) + one shared across game_a & game_b
    const gMain = store.createGraph({ name: '主界面总网', id: 'default', bound_projects: ['game_a'] });
    const gHome = store.createGraph({ name: '家园专题网', id: 'homestead', bound_projects: ['game_a'] });
    const gShared = store.createGraph({ name: '跨端通用商城', id: 'shared_shop', bound_projects: ['game_a', 'game_b'] });
    assert.equal(gMain.project, 'game_a');
    assert.equal(gHome.project, 'game_a');
    assert.equal(gShared.project, 'global');

    // Listing by project returns all 3 graphs bound to game_a, 1 bound to game_b, and 1 unbound
    assert.equal(store.list({}).length, 4);
    assert.equal(store.list({ unboundOnly: true }).length, 1);
    assert.equal(store.list({ project: 'game_a' }).length, 3);
    assert.equal(store.list({ project: 'game_b' }).length, 1);

    // Smart resolver finds bound graphs, multi-game shared graphs, and global standalone graphs from any project
    assert.equal(store.resolveGraph('homestead', 'game_a')?.id, 'homestead');
    assert.equal(store.resolveGraph('shared_shop', 'game_b')?.id, 'shared_shop');
    assert.equal(store.resolveGraph('common_login', 'game_b')?.id, 'common_login');

    // Rebind & unbind cleanly
    const unboundMain = store.updateGraphMeta('game_a', 'default', { bound_projects: [] });
    assert.deepEqual(unboundMain.bound_projects, []);
    assert.equal(store.list({ project: 'game_a' }).length, 2, 'unbound graph no longer shows under game_a');
    assert.equal(store.list({ unboundOnly: true }).length, 2);

    // Duplicate graph + reference images
    store.upsertScreen('game_a', 'homestead', { id: 's1', name: 'S1', layer: 'screen', detect: { all: [] } });
    store.upsertScreen('game_a', 'homestead', { id: 's2', name: 'S2', layer: 'screen', detect: { all: [] } });
    store.upsertScreen('game_a', 'homestead', { id: 's3', name: 'S3', layer: 'screen', detect: { all: [] } });
    store.upsertEdge('game_a', 'homestead', { from: 's1', to: 's2', action: { kind: 'click', x: 100, y: 100 } });
    store.upsertEdge('game_a', 'homestead', { from: 's2', to: 's3', action: { kind: 'click', x: 200, y: 200 } });
    store.upsertEdge('game_a', 'homestead', { from: 's3', to: '$back', possible_targets: ['s1', 's2'], action: { kind: 'key', key: 'escape' } });
    const pngB64 = makeSolidPngBase64(32, 32, [40, 80, 160]);
    const addedRef = store.addScreenRef('game_a', 'homestead', 's1', { base64: pngB64, format: 'png', width: 32, height: 32 });

    const cloned = store.duplicateGraph('game_a', 'homestead', { name: '家园副本', bound_projects: ['game_b'] });
    assert.equal(cloned.project, 'game_b');
    assert.ok(fs.existsSync(store.getRefFilePath(cloned.project, cloned.id, addedRef.ref.file)), 'duplicate copies ref images');

    // Batch update & batch delete screens
    const upRes = store.batchUpdateScreens('game_a', 'homestead', ['s1', 's2'], { layer: 'modal' });
    assert.equal(upRes.updated_ids.length, 2);
    assert.equal(upRes.graph.screens.s1.layer, 'modal');
    assert.equal(upRes.graph.screens.s2.layer, 'modal');

    const delRes = store.deleteScreensBatch('game_a', 'homestead', ['s1', 's2']);
    assert.deepEqual(delRes.deleted_ids.sort(), ['s1', 's2']);
    assert.equal(Object.keys(delRes.graph.screens).length, 1);
    assert.ok(delRes.graph.screens.s3);
    assert.equal(delRes.removed_edges, 2, 'incident edges removed cleanly');
    const backEdge = delRes.graph.edges.find((e) => e.from === 's3' && e.to === '$back');
    assert.deepEqual(backEdge.possible_targets || [], [], 'deleted screens pruned from $back.possible_targets');
    assert.equal(fs.existsSync(store.getRefFilePath('game_a', 'homestead', addedRef.ref.file)), false, 'deleted screen ref file cleaned up');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-108 MCP human+Agent collaboration tools: save_ui_screen_ref, get_ui_graph(include_images), merge_ui_screens, batch delete, delete_ui_graph & offline inspect_screen_region(ui_graph_ref)', async () => {
  const tmpDir = path.join(os.tmpdir(), `meo-uigraph-mcp-collab-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  let runner = null;
  try {
    const storage = createStorage(tmpDir);
    const config = createConfigStore(tmpDir);
    const projects = createProjectStore(tmpDir);
    const uiGraphs = createUiGraphStore(tmpDir);
    projects.create({ id: 'game_a', name: '游戏A' });
    projects.create({ id: 'game_b', name: '游戏B' });
    runner = createRunner({ storage, configStore: config, llm: null, broadcast: () => {}, uiGraphStore: uiGraphs });
    const toolkit = createToolkit({ storage, projectStore: projects, runner, configStore: config, uiGraphStore: uiGraphs });

    // Check MUTATING registry includes all mutating UI graph tools
    for (const mTool of ['create_ui_graph', 'update_ui_graph', 'delete_ui_graph', 'save_ui_screen_ref', 'merge_ui_screens']) {
      assert.ok(toolkit.MUTATING.has(mTool), `${mTool} must be in MUTATING set`);
    }

    // 1) Create a multi-project shared graph (stored under global, bound to game_a & game_b)
    const created = await toolkit.runTool('create_ui_graph', {
      name: '共享界面网',
      id: 'shared_net',
      bound_projects: ['game_a', 'game_b'],
      reference_width: 1920,
      reference_height: 1080,
      coord_fit: 'edge_auto',
    });
    assert.equal(created.ok, true);
    assert.equal(created.graph.project, 'global');

    // Also create an unbound global/default graph and verify project='game_a' does NOT mutate global/default!
    const globalDef = await toolkit.runTool('create_ui_graph', { name: '全局默认', id: 'default', bound_projects: [] });
    assert.equal(globalDef.ok, true);
    const badDel = await toolkit.runTool('delete_ui_graph', { project: 'game_a', graph_id: 'default' });
    assert.equal(badDel.ok, false, 'mutating/deleting with mismatched explicit project must NOT touch unbound global graph');
    assert.ok(uiGraphs.get('global', 'default'), 'global/default must remain intact');

    // 2) Upsert screens through bound project='game_a' -> resolves cleanly to global/shared_net without split-brain!
    for (const sc of [
      { id: 'main', name: '主界面', layer: 'base', detect: { all: [{ kind: 'color_ratio', region: '200,200,400,200', color: '#2850e6', tolerance: 25, minRatio: 0.5 }] } },
      { id: 'shop_a', name: '商城草稿A', layer: 'screen', detect: { all: [{ kind: 'color_ratio', region: '200,200,400,200', color: '#e62828', tolerance: 25, minRatio: 0.5 }] } },
      { id: 'shop_dup1', name: '商城重复1', layer: 'screen', detect: { all: [] } },
      { id: 'shop_dup2', name: '商城重复2', layer: 'screen', detect: { all: [] } },
      { id: 'junk_black1', name: '黑屏1', layer: 'screen', detect: { all: [] } },
      { id: 'junk_black2', name: '黑屏2', layer: 'screen', detect: { all: [] } },
    ]) {
      const r = await toolkit.runTool('upsert_ui_screen', { project: 'game_a', graph_id: 'shared_net', screen: sc });
      assert.equal(r.ok, true);
      assert.equal(r.project, 'global', 'bound graph mutation must target canonical storage project without split-brain');
    }
    assert.equal(uiGraphs.get('game_a', 'shared_net'), null, 'must NOT create duplicate split-brain file under game_a/');

    await toolkit.runTool('upsert_ui_edge', { project: 'game_a', graph_id: 'shared_net', edge: { from: 'main', to: 'shop_dup1', action: { kind: 'click', x: 100, y: 100 } } });
    await toolkit.runTool('upsert_ui_edge', { project: 'game_a', graph_id: 'shared_net', edge: { from: 'shop_dup2', to: '$back', possible_targets: ['main', 'junk_black1'], action: { kind: 'key', key: 'escape' } } });
    await toolkit.runTool('upsert_ui_edge', { project: 'game_a', graph_id: 'shared_net', edge: { from: 'main', to: 'junk_black1', action: { kind: 'click', x: 50, y: 50 } } });

    // 3) Save reference screenshots via all 3 offline sources: base64, file_path, capture_name + replace_refs!
    const bluePng = makeSolidPngBase64(960, 540, [40, 80, 230]); // 0.5x downscaled vs 1920x1080 graph!
    const redPng = makeSolidPngBase64(960, 540, [230, 40, 40]);
    const greenPng = makeSolidPngBase64(960, 540, [40, 200, 60]);

    const refMain = await toolkit.runTool('save_ui_screen_ref', {
      project: 'game_a',
      graph_id: 'shared_net',
      screen_id: 'main',
      base64: bluePng,
      cursor_locked: true,
      note: 'base64 录入',
    });
    assert.equal(refMain.ok, true);
    assert.equal(refMain.source, 'base64');
    assert.equal(refMain.ref.width, 960, 'must auto-probe PNG width from buffer');
    assert.equal(refMain.ref.height, 540, 'must auto-probe PNG height from buffer');
    assert.equal(refMain.ref.cursor_locked, true);

    const extFile = path.join(tmpDir, 'shop_sample.png');
    fs.writeFileSync(extFile, Buffer.from(greenPng, 'base64'));
    const refShopOld = await toolkit.runTool('save_ui_screen_ref', {
      project: 'game_a',
      graph_id: 'shared_net',
      screen_id: 'shop_a',
      file_path: extFile,
      cursor_locked: false,
    });
    assert.equal(refShopOld.ok, true);
    assert.equal(refShopOld.source, 'file_path');
    assert.equal(refShopOld.ref_count, 1);

    // Save via capture_name with replace_refs=true -> replaces the old green image with red!
    const savedCap = await storage.saveCaptureBase64(redPng, 'cap_shop_red.png');
    const refShopReplaced = await toolkit.runTool('save_ui_screen_ref', {
      project: 'game_a',
      graph_id: 'shared_net',
      screen_id: 'shop_a',
      capture_name: savedCap.name,
      cursor_locked: false,
      replace_refs: true,
    });
    assert.equal(refShopReplaced.ok, true);
    assert.equal(refShopReplaced.source, 'capture_name');
    assert.equal(refShopReplaced.ref_count, 1, 'replace_refs=true must replace stale ref');

    // 4) get_ui_graph(include_images=true) returns native MCP _images blocks with pagination!
    const withImgs = await toolkit.runTool('get_ui_graph', {
      project: 'game_b',
      graph_id: 'shared_net',
      include_images: true,
      max_images: 1,
    });
    assert.equal(withImgs.ok, true);
    assert.equal(withImgs.images_returned, 1);
    assert.equal(withImgs.images_omitted, 1);
    assert.equal(withImgs._images.length, 1);
    assert.match(withImgs._images[0].label, /cursor=(locked|free)/);

    const filteredImgs = await toolkit.runTool('get_ui_graph', {
      project: 'game_b',
      graph_id: 'shared_net',
      include_images: true,
      screen_ids: ['shop_a'],
    });
    assert.equal(filteredImgs.ok, true);
    assert.equal(filteredImgs.images_returned, 1);
    assert.match(filteredImgs._images[0].label, /^shop_a /);

    // 5) Batch merge duplicate screens into shop_a
    const merged = await toolkit.runTool('merge_ui_screens', {
      project: 'game_a',
      graph_id: 'shared_net',
      source_ids: ['shop_dup1', 'shop_dup2'],
      target_id: 'shop_a',
    });
    assert.equal(merged.ok, true);
    assert.deepEqual(merged.merged_sources, ['shop_dup1', 'shop_dup2']);
    assert.equal(merged.migrated_edges, 2);

    // 6) Batch delete junk screens via delete_ui_screen(screen_ids)
    const delBatch = await toolkit.runTool('delete_ui_screen', {
      project: 'game_a',
      graph_id: 'shared_net',
      screen_ids: ['junk_black1', 'junk_black2'],
    });
    assert.equal(delBatch.ok, true);
    assert.deepEqual(delBatch.deleted_ids.sort(), ['junk_black1', 'junk_black2']);
    assert.equal(delBatch.screen_count, 2);

    // 7) Offline inspect_screen_region(ui_graph_ref) + validate_ui_graph on Windows (verifies 960x540 -> 1920x1080 scaling & 0 capture leaks!)
    if (process.platform === 'win32') {
      const sampleRes = await toolkit.runTool('inspect_screen_region', {
        ui_graph_ref: { project: 'game_b', graph_id: 'shared_net', screen_id: 'shop_a' },
        region: '200,200,400,200',
        color: '#e62828',
        tolerance: 25,
        include_ocr: false,
      });
      assert.equal(sampleRes.ok, true, `inspect_screen_region(ui_graph_ref) error: ${sampleRes.error}`);
      assert.equal(sampleRes.reference_width, 1920);
      assert.equal(sampleRes.reference_height, 1080);
      assert.equal(sampleRes.ui_graph_ref.image_actual_width, 960);
      assert.equal(sampleRes.ui_graph_ref.image_actual_height, 540);
      assert.ok(sampleRes.color_ratio.ratio > 0.95, `expected red ratio > 0.95, got ${sampleRes.color_ratio.ratio}`);
      assert.ok(Math.abs(sampleRes.pixel_samples[0].x - 400) <= 2, `rescaled center x should be ~400, got ${sampleRes.pixel_samples[0].x}`);

      const valRes = await toolkit.runTool('validate_ui_graph', {
        project: 'game_b',
        graph_id: 'shared_net',
        run_offline_eval: true,
      });
      assert.equal(valRes.ok, true, `validate_ui_graph errors: ${JSON.stringify(valRes)}`);
      assert.equal(valRes.offline_eval.evaluated_refs, 2);
      assert.equal(valRes.offline_eval.collisions.length, 0);
      assert.equal(valRes.offline_eval.self_misses.length, 0);

      const mem = await winhelper.call('memory_stats', {}, 5000);
      assert.equal(mem.captureCount, 0, 'MCP offline sampling & validation must leak 0 winhelper captures');
    }

    // 8) delete_ui_graph cleans up graph & ref files cleanly
    const delGraph = await toolkit.runTool('delete_ui_graph', { project: 'game_b', graph_id: 'shared_net' });
    assert.equal(delGraph.ok, true);
    assert.equal(delGraph.deleted, true);
    assert.equal(uiGraphs.get('global', 'shared_net'), null);
  } finally {
    if (runner) await runner.shutdown?.().catch(() => {});
    winhelper.shutdown();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('GAP-108 layout persistence (updateLayout preserves refs/detect/edges and honors layout_custom) + constellation auto-layout zero-crossing quality', async () => {
  const { computeBubbleMetrics, computeNeuralRadialLayout, analyzeLayoutQuality } = await import('../src/ui/components/modals/uiGraphLayout.mjs');

  // 1) Store updateLayout persists custom positions without clobbering concurrent fields
  const tmpDir = path.join(os.tmpdir(), `meo-uigraph-layout-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const store = createUiGraphStore(tmpDir);
    store.createGraph({ name: '布局测试图', id: 'lay_test', bound_projects: ['demo'] });
    store.upsertScreen('demo', 'lay_test', {
      id: 'base',
      name: '主场景',
      layer: 'base',
      detect: { all: [{ kind: 'cursor_state', expectPointerLocked: true }] },
    });
    store.upsertScreen('demo', 'lay_test', {
      id: 'menu',
      name: '主菜单',
      layer: 'screen',
      detect: { all: [{ kind: 'cursor_state', expectPointerLocked: false }] },
    });
    store.upsertEdge('demo', 'lay_test', { from: 'base', to: 'menu', action: { kind: 'key', key: 'escape' } });
    const pngB64 = makeSolidPngBase64(16, 16, [10, 20, 30]);
    store.addScreenRef('demo', 'lay_test', 'base', { base64: pngB64, format: 'png', width: 16, height: 16 });

    const savedLayout = store.updateLayout('demo', 'lay_test', {
      positions: { base: { x: 512.4, y: 240.8 }, menu: { x: 512.2, y: 460.1 } },
      layout_custom: true,
    });
    assert.equal(savedLayout.layout_custom, true);
    assert.deepEqual(savedLayout.screens.base.position, { x: 512, y: 241 });
    assert.deepEqual(savedLayout.screens.menu.position, { x: 512, y: 460 });
    assert.equal(savedLayout.screens.base.refs.length, 1, 'updateLayout must preserve refs');
    assert.equal(savedLayout.edges.length, 1, 'updateLayout must preserve edges');

    // Reload from disk verifies persistence
    const reloaded = store.get('demo', 'lay_test');
    assert.equal(reloaded.layout_custom, true);
    assert.deepEqual(reloaded.screens.base.position, { x: 512, y: 241 });
    assert.deepEqual(reloaded.screens.menu.position, { x: 512, y: 460 });

    // Resetting layout_custom=false clears flag while updating coordinates
    const resetLayout = store.updateLayout('demo', 'lay_test', {
      positions: { base: { x: 200, y: 200 }, menu: { x: 400, y: 200 } },
      layout_custom: false,
    });
    assert.equal(resetLayout.layout_custom, undefined);
    assert.deepEqual(resetLayout.screens.base.position, { x: 200, y: 200 });
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // 2) Upgraded constellation layout achieves 0 edge crossings, 0 node-edge collisions, 0 overlaps across diverse topologies
  const mkGraph = (names, edges, layers = {}) => {
    const screens = {};
    for (const id of names) screens[id] = { id, name: id, layer: layers[id] || 'screen' };
    return {
      screens,
      edges: edges.map(([from, to, opts], i) => ({ id: `e${i}`, from, to, ...(opts || {}), action: { kind: 'click', x: 1, y: 1 } })),
    };
  };

  // Multi-hub menu graph with sibling chords (two tabs connected) + $back shortcut + 2-hop chains
  const multiHub = mkGraph(
    ['root', 'map', 'world', 'menu', 'home', 'farm', 'seed', 'build', 'sell', 'gems', 'bag', 'event', 'book', 'daily', 'weekly'],
    [
      ['root', 'map'], ['map', 'root'], ['map', 'world'], ['world', 'map'],
      ['root', 'menu'], ['menu', 'root'], ['menu', 'home'],
      ['home', '$back', { possible_targets: ['menu', 'root'] }],
      ['home', 'farm'], ['farm', 'home'], ['farm', 'seed'], ['seed', 'farm'],
      ['home', 'build'], ['build', 'home'], ['home', 'sell'], ['sell', 'home'], ['home', 'gems'], ['gems', 'home'],
      ['menu', 'bag'], ['bag', 'menu'], ['menu', 'event'], ['event', 'menu'], ['menu', 'book'], ['book', 'menu'],
      ['menu', 'daily'], ['daily', 'menu'], ['weekly', 'menu'], ['daily', 'weekly'], ['weekly', 'daily'],
    ],
    { root: 'base', world: 'subscreen', farm: 'subscreen', seed: 'modal' },
  );

  const pos1 = computeNeuralRadialLayout(multiHub);
  const pos2 = computeNeuralRadialLayout(multiHub);
  assert.deepEqual(pos1, pos2, 'constellation auto-layout must be 100% deterministic');
  const qMulti = analyzeLayoutQuality(multiHub, pos1);
  assert.equal(qMulti.crossings, 0, `multi-hub graph should have 0 edge crossings, got ${qMulti.crossings}`);
  assert.equal(qMulti.nodeEdgeCollisions, 0, `multi-hub graph should have 0 node-edge collisions, got ${qMulti.nodeEdgeCollisions}`);
  assert.equal(qMulti.bubbleOverlaps, 0, `multi-hub graph should have 0 bubble overlaps, got ${qMulti.bubbleOverlaps}`);
  assert.ok(qMulti.aspectRatio <= 1.8, `multi-hub aspect ratio should stay compact, got ${qMulti.aspectRatio}`);

  // Vertical spine center-x alignment check (exact center-to-top-left conversion!)
  const mMulti = computeBubbleMetrics(multiHub);
  const cxRoot = pos1.root.x + mMulti.root.nodeWidth / 2;
  const cxMap = pos1.map.x + mMulti.map.nodeWidth / 2;
  const cxWorld = pos1.world.x + mMulti.world.nodeWidth / 2;
  assert.ok(Math.abs(cxRoot - cxMap) <= 2 && Math.abs(cxMap - cxWorld) <= 2, `vertical chain centers should align: ${cxRoot}, ${cxMap}, ${cxWorld}`);

  // 3-hub 21-node graph with intra-fan chords + disconnected multi-component graph
  const threeHubs = mkGraph(
    ['base', 'h1', 'h2', 'h3', ...Array.from({ length: 6 }, (_, i) => `a${i}`), ...Array.from({ length: 5 }, (_, i) => `b${i}`), ...Array.from({ length: 6 }, (_, i) => `c${i}`)],
    [
      ['base', 'h1'], ['base', 'h2'], ['base', 'h3'], ['h1', 'h2'], ['h2', 'h3'],
      ...Array.from({ length: 6 }, (_, i) => ['h1', `a${i}`]), ['a1', 'a2'],
      ...Array.from({ length: 5 }, (_, i) => ['h2', `b${i}`]), ['b0', 'b4'],
      ...Array.from({ length: 6 }, (_, i) => ['h3', `c${i}`]), ['c2', 'c3'],
    ],
    { base: 'base' },
  );
  const qThree = analyzeLayoutQuality(threeHubs, computeNeuralRadialLayout(threeHubs));
  assert.equal(qThree.crossings, 0, `3-hub graph crossings=${qThree.crossings}`);
  assert.equal(qThree.nodeEdgeCollisions, 0, `3-hub node-edge collisions=${qThree.nodeEdgeCollisions}`);
  assert.equal(qThree.bubbleOverlaps, 0, `3-hub bubble overlaps=${qThree.bubbleOverlaps}`);

  const disconnected = mkGraph(
    ['m0', 'm1', 'm2', 'sub0', 'sub1', 'iso1', 'iso2'],
    [['m0', 'm1'], ['m0', 'm2'], ['sub0', 'sub1']],
    { m0: 'base' },
  );
  const qDis = analyzeLayoutQuality(disconnected, computeNeuralRadialLayout(disconnected));
  assert.equal(qDis.crossings, 0);
  assert.equal(qDis.nodeEdgeCollisions, 0);
  assert.equal(qDis.bubbleOverlaps, 0);
});
