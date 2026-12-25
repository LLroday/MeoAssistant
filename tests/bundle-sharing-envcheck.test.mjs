import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStorage } = require('../src/backend/storage.js');
const { createProjectStore } = require('../src/backend/projects.js');
const { createUiGraphStore } = require('../src/backend/ui-graphs.js');
const { createAutoTaskManager } = require('../src/backend/auto-tasks.js');
const { exportBundle, importBundle } = require('../src/backend/bundles.js');
const { runBundleEnvCheck } = require('../src/backend/bundle-env-check.js');
const { createRouter } = require('../src/backend/http/router.js');
const { registerBundleRoutes } = require('../src/backend/routes/bundles.js');

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function mkTmp(prefix = 'meo-bundle-share-') {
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

test('Bundle Share (1+2): auto-task tree + knowledge + asset meta + sanitization (checkpoints & local paths)', async () => {
  const srcDir = mkTmp('meo-src-');
  const dstDir = mkTmp('meo-dst-');
  try {
    // --- Build rich source workspace ---
    const srcProj = createProjectStore(srcDir);
    srcProj.create({ id: 'demo-rpg', name: '演示项目', kind: 'game', window_title: 'DemoRPG' });
    const srcStorage = createStorage(srcDir, { projectStore: srcProj });
    const srcUi = createUiGraphStore(srcDir);
    const srcAt = createAutoTaskManager({ dataDir: srcDir, storage: srcStorage, autoStartTick: false });

    await srcStorage.saveAssetBase64('demo_marker.png', TINY_PNG_B64, { project: 'demo-rpg', note: '演示信标模板' });

    // Create legitimate map data + runtime checkpoints/reports that MUST be excluded
    const ud = path.join(srcDir, 'user-data');
    fs.mkdirSync(path.join(ud, 'demo_ws', 'maps'), { recursive: true });
    fs.mkdirSync(path.join(ud, 'pipeline'), { recursive: true });
    fs.mkdirSync(path.join(ud, 'nav_calibration'), { recursive: true });
    fs.mkdirSync(path.join(ud, 'demo_ws', 'exports'), { recursive: true });
    fs.writeFileSync(path.join(ud, 'demo_ws', 'maps', 'world_d2.png'), Buffer.from(TINY_PNG_B64, 'base64'));
    fs.writeFileSync(path.join(ud, 'pipeline', 'daily_demo.json'), JSON.stringify({ cycle: '2026-12-18', done: ['boss_1'] }));
    fs.writeFileSync(path.join(ud, 'demo_ws', 'checkpoint.json'), JSON.stringify({ step: 5 }));
    fs.writeFileSync(path.join(ud, 'demo_ws', 'exports', 'sweep_report_latest.json'), JSON.stringify({ count: 9 }));
    fs.writeFileSync(path.join(ud, 'nav_calibration', 'demo-rpg.json'), JSON.stringify({ scale: 1.0 }));

    // Subflow + Main flow with local absolute paths & runtime file references
    const subFlow = await srcStorage.createFlow({
      name: '通用路由子流',
      project: 'demo-rpg',
      kind: 'sub',
      mode: 'script',
      window_title: 'DemoRPG',
      reference_width: 1920,
      reference_height: 1080,
      script: 'await meo.ui.navigateTo({ target: "home" });',
    });
    const mainFlow = await srcStorage.createFlow({
      name: '每日日常主流程',
      project: 'demo-rpg',
      kind: 'main',
      mode: 'script',
      window_title: 'DemoRPG',
      reference_width: 1920,
      reference_height: 1080,
      options: [
        { key: 'launcher_cmd', label: '本地启动命令', type: 'string', default: '"E:\\Games\\DemoRPG\\launcher.exe" -fast' },
        { key: 'shortcut_cmd', label: '云端快捷方式', type: 'string', default: 'explorer.exe "C:\\Users\\alice\\Desktop\\Demo.lnk"' },
        { key: 'mode', label: '策略', type: 'select', default: 'fast' },
      ],
      script: [
        `await meo.runSubflow('${subFlow.id}');`,
        `await meo.findImage('demo_marker.png');`,
        `const map = 'demo_ws/maps/world_d2.png';`,
        `const ck1 = 'pipeline/daily_demo.json';`,
        `const ck2 = 'demo_ws/checkpoint.json';`,
        `const rpt = 'demo_ws/exports/sweep_report_latest.json';`,
        `const cal = 'nav_calibration/demo-rpg.json';`,
      ].join('\n'),
    });
    mainFlow.option_values = {
      launcher_cmd: '"E:\\Games\\DemoRPG\\launcher.exe" -fast',
      shortcut_cmd: 'explorer.exe "C:\\Users\\alice\\Desktop\\Demo.lnk"',
      mode: 'fast',
    };
    await srcStorage.saveFlow(mainFlow);

    // UI Graph + Project Knowledge
    const g = srcUi.createGraph({ name: 'Demo 主界面图', project: 'demo-rpg' });
    srcUi.upsertScreen('demo-rpg', g.id, { id: 'home', name: '主界面' });
    srcProj.upsertKnowledge('demo-rpg', {
      id: 'kn_demo_1',
      title: '演示操作规范',
      detail: '本机路径参考 C:\\Users\\alice\\Desktop\\note.txt',
      verification: 'verified_user',
    });

    // Parent + Child Auto-Task tree (parent has enabled: true scheduled trigger!)
    const rootTask = srcAt.create({
      name: '演示：每日一条龙',
      enabled: true,
      trigger: { type: 'daily', time: '05:00' },
      steps: [],
    });
    const childTask = srcAt.create({
      name: '日常子任务',
      parent_id: rootTask.id,
      enabled: false,
      steps: [{
        type: 'flow',
        flow_id: mainFlow.id,
        options: { launcher_cmd: '"D:\\Private\\launcher.exe"' },
      }],
    });
    srcAt.update(rootTask.id, {
      steps: [{ type: 'auto_task', auto_task_id: childTask.id, label: '日常子任务' }],
    });

    // --- Export from root Auto-Task directly ---
    const bundle = await exportBundle(
      {
        storage: srcStorage,
        customNodeStore: null,
        sidecarStore: null,
        projectStore: srcProj,
        uiGraphStore: srcUi,
        autoTaskManager: srcAt,
        dataDir: srcDir,
      },
      { autoTaskIds: [rootTask.id], sanitize: true, stripLocalPaths: true, includeKnowledge: true },
    );

    assert.equal(bundle.summary.flows, 2);
    assert.equal(bundle.summary.auto_tasks, 2);
    assert.equal(bundle.summary.assets, 1);
    assert.equal(bundle.summary.ui_graphs, 1);
    assert.equal(bundle.summary.knowledge, 1);

    // Sanitization MUST drop all 4 runtime files and keep real map
    const dfPaths = bundle.data_files.map((d) => d.path);
    assert.deepEqual(dfPaths, ['user-data/demo_ws/maps/world_d2.png']);
    assert.equal(bundle.sanitized.excluded_runtime_files.length, 4);

    // Local paths MUST be cleared & username redacted
    const exportedMain = bundle.flows.find((f) => f.id === mainFlow.id);
    assert.equal(exportedMain.option_values.launcher_cmd, '');
    assert.equal(exportedMain.option_values.shortcut_cmd, '');
    assert.equal(exportedMain.options.find((o) => o.key === 'launcher_cmd').default, '');
    assert.equal(exportedMain.option_values.mode, 'fast');
    assert.ok(bundle.sanitized.stripped_local_paths.length >= 4);
    assert.equal(JSON.stringify(bundle).includes('alice'), false, 'username must be redacted from entire exported bundle');

    // Asset carries metadata
    assert.equal(bundle.assets[0].project, 'demo-rpg');
    assert.equal(bundle.assets[0].note, '演示信标模板');

    // --- Import into fresh recipient workspace ---
    const dstProj = createProjectStore(dstDir);
    const dstStorage = createStorage(dstDir, { projectStore: dstProj });
    const dstUi = createUiGraphStore(dstDir);
    const dstAt = createAutoTaskManager({ dataDir: dstDir, storage: dstStorage, autoStartTick: false });

    const impRes = await importBundle(
      {
        storage: dstStorage,
        customNodeStore: null,
        sidecarStore: null,
        projectStore: dstProj,
        uiGraphStore: dstUi,
        autoTaskManager: dstAt,
        dataDir: dstDir,
      },
      bundle,
      { conflict: 'upgrade_preserve_user', disableAutoTaskTriggers: true },
    );

    assert.equal(impRes.imported.flows.length, 2);
    assert.equal(impRes.imported.auto_tasks.length, 2);
    assert.equal(impRes.imported.assets.length, 1);
    assert.equal(impRes.imported.ui_graphs.length, 1);
    assert.equal(impRes.imported.knowledge.length, 1);
    assert.equal(impRes.disabled_auto_task_triggers, 1, 'scheduled trigger should be safely paused on fresh import');

    // Verify parent-child auto-task hierarchy restored intact and root disabled
    const dstRoot = dstAt.get(rootTask.id);
    const dstChild = dstAt.get(childTask.id);
    assert.ok(dstRoot && dstChild);
    assert.equal(dstRoot.enabled, false);
    assert.equal(dstChild.parent_id, dstRoot.id);
    assert.equal(dstRoot.steps[0].auto_task_id, dstChild.id);
    assert.equal(dstChild.steps[0].options.launcher_cmd, '');

    // Verify asset metadata restored
    const dstAssets = await dstStorage.listAssets();
    assert.equal(dstAssets[0].project, 'demo-rpg');
    assert.equal(dstAssets[0].note, '演示信标模板');

    // Verify lightweight .meoauto.json exportTask also preserves child_tasks
    const lightDoc = srcAt.exportTask(rootTask.id);
    assert.equal(lightDoc.child_tasks.length, 1);
    const dstAt2Dir = mkTmp('meo-light-');
    try {
      const dstAt2 = createAutoTaskManager({ dataDir: dstAt2Dir, storage: dstStorage, autoStartTick: false });
      const impRoot = dstAt2.importTask(lightDoc);
      assert.equal(dstAt2.list().length, 2);
      const impChild = dstAt2.list().find((t) => t.id !== impRoot.id);
      assert.equal(impChild.parent_id, impRoot.id);
      assert.equal(impRoot.steps[0].auto_task_id, impChild.id);
    } finally {
      fs.rmSync(dstAt2Dir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dstDir, { recursive: true, force: true });
  }
});

test('Bundle Share: sanitizing masks home usernames without truncating long text', async () => {
  const srcDir = mkTmp('meo-src-');
  const dstDir = mkTmp('meo-dst-');
  try {
    const homePath = 'C:\\Users\\alice\\Desktop\\note.txt';
    const masked = 'C:\\Users\\***\\Desktop\\note.txt';
    const filler = '一段较长的说明文字。'.repeat(40);
    const longText = `${filler}\n参考 ${homePath}\n${filler}结尾`;
    const expected = longText.replace(homePath, masked);

    const srcProj = createProjectStore(srcDir);
    srcProj.create({ id: 'demo-rpg', name: '演示项目', kind: 'game' });
    const srcStorage = createStorage(srcDir, { projectStore: srcProj });
    const flow = await srcStorage.createFlow({
      name: '长文本流程',
      description: longText,
      project: 'demo-rpg',
      mode: 'script',
      options: [{ key: 'mode', label: '策略', type: 'string', default: '', help: longText }],
      script: 'await meo.sleep(0.1);',
    });
    srcProj.upsertKnowledge('demo-rpg', {
      id: 'kn_long',
      title: '长条目',
      detail: longText,
      evidence: longText,
      verification: 'verified_user',
    });

    const bundle = await exportBundle(
      { storage: srcStorage, projectStore: srcProj, dataDir: srcDir },
      { projectId: 'demo-rpg', sanitize: true, stripLocalPaths: true, includeKnowledge: true },
    );
    assert.equal(bundle.knowledge[0].detail, expected);
    assert.equal(bundle.knowledge[0].evidence, expected);
    const outFlow = bundle.flows.find((f) => f.id === flow.id);
    assert.equal(outFlow.description, expected);
    assert.equal(outFlow.options[0].help, expected);
    assert.ok(!JSON.stringify(bundle).includes('alice'));

    const dstProj = createProjectStore(dstDir);
    const dstStorage = createStorage(dstDir, { projectStore: dstProj });
    await importBundle({ storage: dstStorage, projectStore: dstProj, dataDir: dstDir }, bundle);
    assert.equal(dstProj.listKnowledge('demo-rpg')[0].detail, expected);
  } finally {
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(dstDir, { recursive: true, force: true });
  }
});

test('Bundle Env-Check (3): detects UIPI elevation block, degraded OCR, ultrawide aspect ratio & cleared paths', async () => {
  const dir = mkTmp('meo-envchk-');
  try {
    const projectStore = createProjectStore(dir);
    projectStore.create({ id: 'game-z', name: '测试游戏', kind: 'game', window_title: 'GameZ' });
    const storage = createStorage(dir, { projectStore });
    const flow = await storage.createFlow({
      name: 'GameZ 日常',
      project: 'game-z',
      mode: 'script',
      window_title: 'GameZ',
      reference_width: 1920,
      reference_height: 1080,
      options: [{ key: 'client_path', label: '客户端启动路径', type: 'string', default: '' }],
      script: 'await meo.sleep(0.1);',
    });

    const mockRunner = {
      async healthInfo() {
        return {
          vision: { pro_available: true, effective_backend: 'pro' },
          ocr_detail: {
            effective_backend: 'winrt',
            profiles: { fast: { ready: false }, accurate: { ready: false } },
          },
          readiness: {
            status: 'degraded',
            degradations: [{ area: 'ocr_fast', severity: 'warn', reason: '缺少 PP-OCRv4 模型', hint: '请放入 native/ocr-models' }],
          },
        };
      },
      async listWindows() {
        return {
          windows: [{
            title: 'GameZ Client',
            process_name: 'GameZ.exe',
            self_elevated: false,
            uipi_blocked: true,
            client_width: 2560,
            client_height: 1080,
            minimized: false,
          }],
        };
      },
    };

    const envRes = await runBundleEnvCheck(
      { runner: mockRunner, storage, projectStore },
      { projectId: 'game-z', flowIds: [flow.id] },
    );
    assert.equal(envRes.overall, 'error');
    const byId = Object.fromEntries(envRes.checks.map((c) => [c.id, c]));
    assert.equal(byId.admin_privilege.status, 'error');
    assert.equal(byId.vision_ocr_full_power.status, 'error');
    assert.equal(byId.target_window_geometry.status, 'warn'); // 21:9 vs 16:9
    assert.equal(byId.local_paths_to_configure.status, 'warn');
    assert.equal(byId.local_paths_to_configure.items.length, 1);
    assert.equal(byId.local_paths_to_configure.items[0].key, 'client_path');

    // Also verify REST /api/bundles/env-check works end-to-end
    const router = createRouter();
    registerBundleRoutes(router);
    const httpRes = await callRoute(
      router,
      { runner: mockRunner, storage, projectStore, childSession: null, autoTaskManager: null },
      'POST',
      '/api/bundles/env-check',
      { project_id: 'game-z', flow_ids: [flow.id] },
    );
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.ok, true);
    assert.equal(httpRes.body.env_check.overall, 'error');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
