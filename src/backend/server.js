'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');

const { createConfigStore, resolveDataDir } = require('./config');
const { createProjectStore } = require('./projects');
const { createCustomNodeStore } = require('./custom-nodes');
const { createStorage, mimeOf } = require('./storage');
const { createCollectionStore } = require('./collections');
const { createAgentBridge } = require('./agent-bridge');
const { createProviderCatalog } = require('./provider-catalog');
const { createAgentSessionStore } = require('./agent-sessions');
const { createAssistantController } = require('./assistant');
const llm = require('./llm');
const { createRunner } = require('./runner');
const { createScheduler } = require('./scheduler');
const { createAutoTaskManager } = require('./auto-tasks');
const { createSidecarStore } = require('./sidecars');
const { createToolkit } = require('./tools');
const { createSupervisor } = require('./supervisor');
const { createLiveDebugManager } = require('./live-debug');
const { sendError, serveFile, safeJoin } = require('./http/util');
const { createRouter } = require('./http/router');
const { registerSystemRoutes } = require('./routes/system');
const { registerLibraryRoutes } = require('./routes/library');
const { registerKnowledgeRoutes } = require('./routes/knowledge');
const { registerFlowRoutes } = require('./routes/flows');
const { registerRunRoutes } = require('./routes/runs');
const { registerAssetRoutes } = require('./routes/assets');
const { registerConfigRoutes } = require('./routes/config');
const { registerAiRoutes } = require('./routes/ai');
const { registerToolRoutes } = require('./routes/tools');
const { registerReviewRoutes } = require('./routes/reviews');
const { registerCustomNodeRoutes } = require('./routes/custom-nodes');
const { registerScheduleRoutes } = require('./routes/schedules');
const { registerAutoTaskRoutes } = require('./routes/auto-tasks');
const { registerCollectionRoutes, captureByMode } = require('./routes/collections');
const { registerAgentRoutes } = require('./routes/agents');
const { registerSidecarRoutes } = require('./routes/sidecars');
const { registerBundleRoutes } = require('./routes/bundles');
const { registerUserDataRoutes } = require('./routes/userdata');
const { createRouteRecorder } = require('./route-recorder');
const { registerRouteStudioRoutes } = require('./routes/routes-studio');
const { createDemoRecorder } = require('./demo-recorder');
const { registerDemoRecorderRoutes } = require('./routes/demo-recorder');
const { createBenchmarkStore } = require('./benchmarks');
const { registerBenchmarkRoutes } = require('./routes/benchmarks');
const { createUiGraphStore } = require('./ui-graphs');
const { createUiGraphRecorder } = require('./ui-graph-recorder');
const { registerUiGraphRoutes } = require('./routes/ui-graphs');
const { createNotificationService } = require('./notifications');
const { createChildSessionManager } = require('./child-session');
const { registerChildSessionRoutes } = require('./routes/child-session');

const pkg = require('../../package.json');

function isLoopbackHostHeader(rawHost) {
  if (!rawHost) return true;
  const h = String(rawHost).trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    const ipv6 = end > 0 ? h.slice(1, end) : h;
    return ipv6 === '::1';
  }
  const hostname = h.split(':')[0];
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function isAllowedLoopbackOrigin(origin) {
  if (!origin) return true;
  try {
    const u = new URL(String(origin));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
  } catch {
    return false;
  }
}

function timingSafeTokenMatch(expected, actual) {
  if (!expected) return true;
  const a = Buffer.from(String(expected));
  const b = Buffer.from(String(actual || ''));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function startBackendServer({
  host = '127.0.0.1',
  port = 8737,
  dataDir = '',
  nativeDir = '',
  uiDistDir = '',
  projectRoot = '',
  authToken = '',
  registerHotkeys = !process.env.NODE_TEST_CONTEXT,
  onShutdownRequest = null,
  onRestartRequest = null,
} = {}) {
  const effectiveAuthToken = String(authToken || process.env.MEO_API_TOKEN || '').trim();
  const ROOT_DIR = projectRoot ? path.resolve(projectRoot) : path.resolve(__dirname, '../..');
  const DATA_DIR = resolveDataDir(dataDir);
  const recoveredBundle = require('./bundle-journal').recoverInterruptedBundle(DATA_DIR);
  if (recoveredBundle) console.warn('[MeoAssistant] 已在启用调度前撤销中断的导入', recoveredBundle);
  if (nativeDir) process.env.MEO_NATIVE_DIR = path.resolve(nativeDir);

  const UI_DIST_DIR = uiDistDir ? path.resolve(uiDistDir) : path.join(ROOT_DIR, 'dist/ui');
  const configStore = createConfigStore(DATA_DIR);
  const projectStore = createProjectStore(DATA_DIR);
  projectStore.list(); // ensure projects.json with builtins exists
  const customNodeStore = createCustomNodeStore(DATA_DIR);
  customNodeStore.loadAll();
  const storage = createStorage(DATA_DIR, { projectStore });
  await storage.seedIfNeeded();

  const clients = new Set();
  function broadcast(payload) {
    const raw = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === 1) {
        try { ws.send(raw); } catch { /* ignore */ }
      }
    }
  }

  const sidecarStore = createSidecarStore({ dataDir: DATA_DIR, broadcast });
  const notificationService = createNotificationService({ dataDir: DATA_DIR });
  const childSession = createChildSessionManager({ dataDir: DATA_DIR, projectRoot: ROOT_DIR, broadcast });
  const uiGraphStore = createUiGraphStore(DATA_DIR);
  const runner = createRunner({ storage, configStore, llm, broadcast, sidecarStore, notificationService, childSessionManager: childSession, uiGraphStore, registerHotkeys });
  const scheduler = createScheduler({ dataDir: DATA_DIR, runner, storage, broadcast });
  const autoTaskManager = createAutoTaskManager({
    configStore,
    dataDir: DATA_DIR,
    scheduler,
    runner,
    storage,
    notificationService,
    childSessionManager: childSession,
    broadcast,
    onCloseApp: onShutdownRequest,
  });
  runner.setAutoTaskManager(autoTaskManager);
  runner.setScheduler(scheduler);
  runner.setSidecarStore(sidecarStore);
  void runner.syncHotkeys();
  const collectionStore = createCollectionStore({ dataDir: DATA_DIR, storage, broadcast });
  const collectorContext = {
    collection_id: '',
    source_kind: 'window_client',
    window_title: '',
    project: 'global',
  };
  const demoContext = {
    window_title: '',
    project: 'global',
    fps: 12,
    max_duration_sec: 120,
    record_audio: true,
  };
  const uiGraphRecorderContext = {
    project: 'global',
    graph_id: 'default',
    window_title: '',
    mode: 'auto',
    max_settle_ms: 8000,
    merge_into_existing: true,
  };
  let demoRecorder = null;
  let uiGraphRecorder = null;
  runner.setCustomHotkeyHandler(async (action, combo) => {
    if (action === 'toggle_uigraph_record') {
      if (!uiGraphRecorder) return { ok: false, detail: '界面录图服务未就绪' };
      try {
        const cur = uiGraphRecorder.status();
        if (cur.recording) {
          const stopped = await uiGraphRecorder.stop({ apply_to_graph: true });
          void runner.beep?.();
          const s = stopped?.summary || {};
          return {
            ok: true,
            detail: `界面录图已停止并合成：${s.clusters_found || 0} 界面 / +${s.added_edges || 0} 条边（$back=${s.dynamic_back_edges || 0}）`,
          };
        }
        const started = await uiGraphRecorder.start({ ...uiGraphRecorderContext });
        void runner.beep?.();
        const st = started?.status || {};
        return {
          ok: true,
          detail: `开始界面录图（${st.mode === 'manual' ? '手动打点' : '自动跟手'}）「${st.window_title || '焦点窗口'}」（再按 ${combo || 'F6'} 停止）`,
        };
      } catch (e) {
        return { ok: false, detail: `界面录图切换失败：${e.message || e}` };
      }
    }
    if (action === 'uigraph_capture_screen' || action === 'uigraph_capture_standalone') {
      if (!uiGraphRecorder) return { ok: false, detail: '界面录图服务未就绪' };
      const cur = uiGraphRecorder.status();
      if (!cur.recording) return { ok: false, detail: '当前未在界面录图中（请先按 F6 开始录制）' };
      try {
        const res = await uiGraphRecorder.captureCurrent({ linkPrevious: action === 'uigraph_capture_screen' });
        void runner.beep?.();
        return { ok: Boolean(res?.ok), detail: res?.message || (res?.ok ? '已捕获当前界面' : '捕获失败') };
      } catch (e) {
        return { ok: false, detail: `手动打点失败：${e.message || e}` };
      }
    }
    if (action === 'uigraph_undo_step') {
      if (!uiGraphRecorder) return { ok: false, detail: '界面录图服务未就绪' };
      const cur = uiGraphRecorder.status();
      if (!cur.recording) return { ok: false, detail: '当前未在界面录图中' };
      const res = uiGraphRecorder.undoLast();
      if (res?.ok) void runner.beep?.();
      return { ok: Boolean(res?.ok), detail: res?.message || '已撤销上一步' };
    }
    if (action === 'toggle_demo_record') {
      if (!demoRecorder) return { ok: false, detail: '示教录制服务未就绪' };
      try {
        const cur = demoRecorder.status();
        if (cur.recording) {
          const stopped = await demoRecorder.stop();
          void runner.beep?.();
          const d = stopped?.demo || {};
          return {
            ok: true,
            detail: `示教录制已停止：${d.name || cur.demo_id}（${d.frame_count || cur.frames_count || 0} 帧 / ${d.event_count || cur.events_count || 0} 事件${d.audio_file ? ' + 音轨' : ''}）`,
          };
        }
        const started = await demoRecorder.start({
          window_title: demoContext.window_title || '',
          project: demoContext.project || 'global',
          fps: demoContext.fps || 12,
          max_duration_sec: demoContext.max_duration_sec || 120,
          record_audio: demoContext.record_audio !== false,
        });
        void runner.beep?.();
        const st = started?.status || {};
        return {
          ok: true,
          detail: `开始多模态示教录制「${st.window_title || '焦点窗口'}」（${st.fps || 12}FPS${st.audio_enabled ? ` + ${st.audio_mode}` : ''}，再按 ${combo || 'F8'} 停止）`,
        };
      } catch (e) {
        return { ok: false, detail: `示教录制切换失败：${e.message || e}` };
      }
    }
    if (!['capture_target', 'capture_focused', 'capture_focused_add'].includes(action)) return null;
    try {
      const sourceKind = action === 'capture_target'
        ? (collectorContext.source_kind || 'window_client')
        : 'focused_window';
      const windowTitle = action === 'capture_target'
        ? (collectorContext.window_title || '')
        : '';
      const capRes = await captureByMode({
        runner,
        storage,
        configStore,
        sourceKind,
        windowTitle,
        format: 'png',
      });
      void runner.beep?.();

      if (action === 'capture_focused_add') {
        let targetCol = collectorContext.collection_id ? collectionStore.get(collectorContext.collection_id) : null;
        if (!targetCol || targetCol.archived) {
          const activeList = collectionStore.list();
          targetCol = activeList[0] ? collectionStore.get(activeList[0].id) : collectionStore.create({
            name: `快捷收集 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
            project: collectorContext.project || 'global',
          });
          collectorContext.collection_id = targetCol.id;
        }
        const winTitle = capRes.window?.title || '焦点窗口';
        const added = await collectionStore.addItem(targetCol.id, {
          title: `${winTitle.slice(0, 24)} #${targetCol.items.length + 1}`,
          role: '',
          note: '',
          source_kind: 'focused_window',
          window_title: winTitle,
          window_size: { width: capRes.capture.width, height: capRes.capture.height },
          width: capRes.capture.width,
          height: capRes.capture.height,
          raw_base64: capRes.base64,
        });
        broadcast({
          type: 'collector_quick_added',
          action,
          combo,
          collection_id: targetCol.id,
          item: added.item,
          capture: capRes.capture,
          window: capRes.window,
        });
        return {
          ok: true,
          detail: `已截取「${winTitle}」并直接加入素材袋（共 ${added.collection.items.length} 项）`,
        };
      }

      broadcast({
        type: 'collector_captured',
        action,
        combo,
        source_kind: capRes.source_kind,
        capture: capRes.capture,
        window: capRes.window,
      });
      return {
        ok: true,
        detail: `已快捷截取「${capRes.window?.title || '画面'}」(${capRes.capture.width}×${capRes.capture.height})`,
      };
    } catch (e) {
      return { ok: false, detail: `快捷截取失败：${e.message || e}` };
    }
  });
  const agentBridge = createAgentBridge({
    dataDir: DATA_DIR,
    rootDir: ROOT_DIR,
    storage,
    projectStore,
    collectionStore,
    configStore,
    runner,
    uiGraphStore,
    broadcast,
  });
  let supervisor = null;
  let assistantController = null;
  const liveDebug = createLiveDebugManager({
    dataDir: DATA_DIR,
    storage,
    runner,
    agentBridge,
    uiGraphStore,
    configStore,
    getAssistantController: () => assistantController,
    broadcast,
  });
  demoRecorder = createDemoRecorder({
    dataDir: DATA_DIR,
    winhelper: runner.winhelper,
    broadcast,
  });
  const benchmarkStore = createBenchmarkStore({ dataDir: DATA_DIR });
  uiGraphRecorder = createUiGraphRecorder({
    uiGraphStore,
    winhelper: runner.winhelper,
    configStore,
    ocrFn: (...args) => require('../engine/capture-ocr').readCaptureLines(configStore.getSettings?.() || {}, ...args),
    broadcast,
  });
  const toolkit = createToolkit({
    sidecarStore,
    storage, projectStore, customNodeStore, collectionStore, agentBridge,
    runner, configStore, llm, broadcast, childSession, autoTaskManager, liveDebug, demoRecorder, benchmarkStore, uiGraphStore, uiGraphRecorder,
    rootDir: ROOT_DIR,
    onRestartRequest,
    getSupervisor: () => supervisor,
    getAssistantController: () => assistantController,
  });
  supervisor = createSupervisor({
    storage, configStore, llm, runner, toolkit, broadcast, dataDir: DATA_DIR, agentBridge, uiGraphStore,
    getAssistantController: () => assistantController,
  });
  runner.setReviewHandler((payload) => supervisor.review(payload));
  const providerCatalog = createProviderCatalog({ dataDir: DATA_DIR });
  const agentSessionStore = createAgentSessionStore({
    dataDir: DATA_DIR,
    storage,
    broadcast,
  });
  assistantController = createAssistantController({
    storage,
    projectStore,
    uiGraphStore,
    collectionStore,
    agentBridge,
    configStore,
    llm,
    runner,
    toolkit,
    sessionStore: agentSessionStore,
    broadcast,
  });
  const routeRecorder = createRouteRecorder({
    dataDir: DATA_DIR,
    configStore,
    broadcast,
  });

  const router = createRouter();
  registerSystemRoutes(router);
  registerLibraryRoutes(router);
  registerKnowledgeRoutes(router);
  registerFlowRoutes(router);
  registerRunRoutes(router);
  registerAssetRoutes(router);
  registerConfigRoutes(router);
  registerAiRoutes(router);
  registerToolRoutes(router);
  registerReviewRoutes(router);
  registerCustomNodeRoutes(router);
  registerScheduleRoutes(router);
  registerAutoTaskRoutes(router);
  registerCollectionRoutes(router);
  registerAgentRoutes(router);
  registerSidecarRoutes(router);
  registerBundleRoutes(router);
  registerUserDataRoutes(router);
  registerRouteStudioRoutes(router);
  registerDemoRecorderRoutes(router);
  registerBenchmarkRoutes(router);
  registerUiGraphRoutes(router);
  registerChildSessionRoutes(router);

  let server = null;
  let closed = false;
  let wss = null;
  const runtimeSessionFile = path.join(DATA_DIR, '.runtime-session.json');

  const cleanupRuntimeSessionFile = () => {
    try {
      if (fs.existsSync(runtimeSessionFile)) {
        const cur = JSON.parse(fs.readFileSync(runtimeSessionFile, 'utf8'));
        if (cur && cur.pid === process.pid) fs.unlinkSync(runtimeSessionFile);
      }
    } catch { /* ignore */ }
  };

  let shutdownPromise = null;

  async function shutdown({ budgetMs = 5500 } = {}) {
    if (shutdownPromise) return shutdownPromise;
    closed = true;
    shutdownPromise = (async () => {
      cleanupRuntimeSessionFile();
      scheduler?.shutdown();
      autoTaskManager?.shutdown();
      notificationService.shutdown();
      supervisor?.shutdown();
      agentBridge?.shutdown();
      routeRecorder?.shutdown();
      uiGraphRecorder?.shutdown();

      const totalBudget = Math.max(2000, Number(budgetMs) || 5500);
      const consumerBudget = Math.min(2800, Math.max(1000, Math.floor(totalBudget * 0.5)));
      const daemonBudget = Math.max(1200, totalBudget - consumerBudget);
      const failures = [];

      const raceBounded = (promise, ms, label) => new Promise((resolve) => {
        let settled = false;
        const t = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve({ timedOut: true, label });
        }, ms);
        t.unref?.();
        Promise.resolve(promise).then(
          (value) => { if (!settled) { settled = true; clearTimeout(t); resolve({ timedOut: false, value }); } },
          (error) => { if (!settled) { settled = true; clearTimeout(t); resolve({ timedOut: false, error }); } },
        );
      });

      // Stage 1: stop all native-helper consumers (demoRecorder saves audio.wav & hides HUD while winhelper is alive)
      const stage1Tasks = [
        ['demoRecorder', () => demoRecorder?.shutdown()],
        ['sidecarStore', () => sidecarStore?.shutdown()],
        ['childSession', () => childSession?.shutdown({ budgetMs: consumerBudget })],
        ['runner.stopActiveRuns', () => (typeof runner.stopActiveRuns === 'function'
          ? runner.stopActiveRuns({ stopBudgetMs: Math.min(1200, Math.floor(consumerBudget * 0.6)) })
          : null)],
      ];
      const stage1Res = await raceBounded(
        Promise.allSettled(stage1Tasks.map(([, fn]) => Promise.resolve().then(fn))),
        consumerBudget,
        'stage1_consumers',
      );
      if (stage1Res.timedOut) {
        failures.push({ component: 'stage1_consumers', error: `timed out after ${consumerBudget}ms` });
      } else if (Array.isArray(stage1Res.value)) {
        for (let i = 0; i < stage1Res.value.length; i += 1) {
          const name = stage1Tasks[i][0];
          const r = stage1Res.value[i];
          if (r.status === 'rejected') {
            failures.push({ component: name, error: r.reason?.message || String(r.reason) });
          } else if (r.value && (r.value.ok === false || r.value.exited === false)) {
            failures.push({ component: name, detail: r.value });
          }
        }
      }

      // Stage 2: shut down shared native daemons (OCR, VisionPro, WinHelper) AFTER consumers have flushed
      const stage2Res = await raceBounded(
        typeof runner.shutdownDaemons === 'function' ? runner.shutdownDaemons() : runner.shutdown(),
        daemonBudget,
        'stage2_daemons',
      );
      if (stage2Res.timedOut) {
        failures.push({ component: 'stage2_daemons', error: `timed out after ${daemonBudget}ms` });
      } else if (stage2Res.error) {
        failures.push({ component: 'stage2_daemons', error: stage2Res.error?.message || String(stage2Res.error) });
      } else if (stage2Res.value && stage2Res.value.ok === false) {
        failures.push({ component: 'stage2_daemons', detail: stage2Res.value });
      }

      for (const ws of clients) {
        try { ws.close(); } catch { /* ignore */ }
      }
      clients.clear();

      const closeBounded = (fn, ms = 800) => new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(finish, ms);
        t.unref?.();
        try { fn(finish); } catch { finish(); }
      });

      if (wss) {
        await closeBounded((done) => wss.close(done), 600);
      }
      if (server) {
        await closeBounded((done) => {
          server.close(done);
          server.closeAllConnections?.();
        }, 800);
      }
      if (failures.length > 0) {
        process.stderr.write(`[server.shutdown] incomplete cleanup: ${JSON.stringify(failures)}\n`);
      }
      return { ok: failures.length === 0, failures };
    })();
    return shutdownPromise;
  }

  const services = {
    storage,
    projectStore,
    customNodeStore,
    collectionStore,
    collectorContext,
    demoContext,
    agentBridge,
    providerCatalog,
    agentSessionStore,
    assistantController,
    configStore,
    llm,
    runner,
    scheduler,
    autoTaskManager,
    sidecarStore,
    toolkit,
    supervisor,
    liveDebug,
    routeRecorder,
    demoRecorder,
    benchmarkStore,
    uiGraphStore,
    uiGraphRecorder,
    uiGraphRecorderContext,
    notificationService,
    childSession,
    broadcast,
    pkg,
    dataDir: DATA_DIR,
    rootDir: ROOT_DIR,
    onShutdownRequest,
    onRestartRequest,
    shutdown,
    getPort: () => {
      const addr = server?.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
  };

  server = http.createServer(async (req, res) => {
    if (closed) {
      sendError(res, 503, '本地服务正在关闭');
      return;
    }
    const reqHost = req.headers.host || '';
    if (!isLoopbackHostHeader(reqHost)) {
      sendError(res, 403, '禁止非本机 Host 访问（防 DNS 重绑定保护）');
      return;
    }

    const reqOrigin = req.headers.origin || '';
    if (reqOrigin) {
      if (!isAllowedLoopbackOrigin(reqOrigin)) {
        sendError(res, 403, '禁止跨站来源访问本地自动化引擎');
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Meo-Token');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${reqHost || '127.0.0.1'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (effectiveAuthToken && pathname.startsWith('/api/')) {
      const provided = req.headers['x-meo-token']
        || (String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim())
        || url.searchParams.get('token')
        || '';
      if (!timingSafeTokenMatch(effectiveAuthToken, provided)) {
        sendError(res, 401, '缺少或无效的本地会话认证令牌 (X-Meo-Token)');
        return;
      }
    }

    try {
      // Static media: /media/assets/* and /media/captures/*
      if (method === 'GET' && pathname.startsWith('/media/assets/')) {
        const fp = safeJoin(storage.ASSETS_DIR, pathname.slice('/media/assets/'.length));
        if (fp && await serveFile(res, fp, mimeOf(fp))) return;
        sendError(res, 404, '素材不存在');
        return;
      }
      if (method === 'GET' && pathname.startsWith('/media/captures/')) {
        const fp = safeJoin(storage.CAPTURES_DIR, pathname.slice('/media/captures/'.length));
        if (fp && await serveFile(res, fp, mimeOf(fp))) return;
        sendError(res, 404, '截图不存在');
        return;
      }
      if (method === 'GET' && pathname.startsWith('/media/collections/')) {
        const fp = safeJoin(collectionStore.COLLECTIONS_DIR, pathname.slice('/media/collections/'.length));
        if (fp && await serveFile(res, fp, mimeOf(fp))) return;
        sendError(res, 404, '收集素材不存在');
        return;
      }
      if (method === 'GET' && pathname.startsWith('/media/handoffs/')) {
        const fp = safeJoin(agentBridge.HANDOFFS_DIR, pathname.slice('/media/handoffs/'.length));
        if (fp && await serveFile(res, fp, mimeOf(fp))) return;
        sendError(res, 404, '协作任务文件不存在');
        return;
      }
      if (method === 'GET' && pathname.startsWith('/media/knowledge/')) {
        const rest = pathname.slice('/media/knowledge/'.length);
        const parts = rest.split('/').filter(Boolean);
        if (parts.length !== 2) { sendError(ctx.res, 404, '知识库图片不存在'); return; }
        let seg = '';
        let file = '';
        try {
          seg = decodeURIComponent(parts[0]).replace(/[^A-Za-z0-9_-]/g, '_');
          file = path.basename(decodeURIComponent(parts[1]));
        } catch {
          sendError(ctx.res, 400, '无效的图片路径');
          return;
        }
        if (!file || !/\.(png|jpg|jpeg|webp|gif)$/i.test(file)) {
          sendError(ctx.res, 403, '仅允许预览图片类知识库附件');
          return;
        }
        const fp = safeJoin(projectStore.KNOWLEDGE_DIR, path.join(seg, 'media', file));
        if (fp && await serveFile(res, fp, mimeOf(fp))) return;
        sendError(ctx.res, 404, '知识库图片不存在');
        return;
      }
      if (method === 'GET' && pathname.startsWith('/media/user-data/')) {
        let rel = '';
        try { rel = decodeURIComponent(pathname.slice('/media/user-data/'.length)); } catch { rel = ''; }
        if (!rel || !/\.(png|jpg|jpeg|webp|gif|svg)$/i.test(rel)) {
          sendError(res, 403, '仅允许预览图片类用户数据资源');
          return;
        }
        const fp = safeJoin(path.join(DATA_DIR, 'user-data'), rel);
        if (fp && await serveFile(res, fp, mimeOf(fp))) return;
        sendError(res, 404, '用户数据图片不存在');
        return;
      }

      if (await router.dispatch(req, res, url, services)) return;

      if (pathname.startsWith('/api/')) {
        sendError(res, 404, `接口不存在: ${method} ${pathname}`);
        return;
      }

      // Frontend static files (production)
      if (method === 'GET' && fs.existsSync(UI_DIST_DIR)) {
        const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
        const target = safeJoin(UI_DIST_DIR, rel);
        if (target && await serveFile(res, target)) return;
        const isStaticAsset = pathname.startsWith('/assets/')
          || /\.(js|mjs|css|map|png|jpg|jpeg|webp|gif|svg|ico|woff2?|ttf|json)$/i.test(pathname);
        if (isStaticAsset) {
          sendError(res, 404, `静态资源不存在: ${pathname}`);
          return;
        }
        const fallback = path.join(UI_DIST_DIR, 'index.html');
        if (await serveFile(res, fallback, 'text/html; charset=utf-8')) return;
      }

      sendError(res, 404, 'Not Found');
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      sendError(res, status, e.message || String(e));
    }
  });

  wss = new WebSocketServer({
    server,
    path: '/ws',
    verifyClient: (info, cb) => {
      const req = info.req;
      if (!isLoopbackHostHeader(req.headers.host || '')) {
        cb(false, 403, 'Forbidden Host');
        return;
      }
      if (req.headers.origin && !isAllowedLoopbackOrigin(req.headers.origin)) {
        cb(false, 403, 'Forbidden Origin');
        return;
      }
      if (effectiveAuthToken) {
        try {
          const wsUrl = new URL(req.url || '/ws', `http://${req.headers.host || '127.0.0.1'}`);
          const provided = req.headers['x-meo-token'] || wsUrl.searchParams.get('token') || '';
          if (!timingSafeTokenMatch(effectiveAuthToken, provided)) {
            cb(false, 401, 'Unauthorized');
            return;
          }
        } catch {
          cb(false, 401, 'Unauthorized');
          return;
        }
      }
      cb(true);
    },
  });
  wss.on('connection', (ws) => {
    if (closed) {
      try { ws.close(1001, 'Server shutting down'); } catch { /* ignore */ }
      return;
    }
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
    try {
      ws.send(JSON.stringify({
        type: 'ready',
        active_run: runner.activeSummary(),
        active_runs: runner.activeRuns(),
        schedules: scheduler.list(),
        auto_tasks: autoTaskManager.getSnapshot(),
        sidecars: sidecarStore.list(),
      }));
    } catch { /* ignore */ }
  });

  wss.on('error', () => {
    // Server-level listen errors (e.g. EADDRINUSE) are handled cleanly by server.once('error', reject) below.
  });

  let actualPort;
  try {
    actualPort = await require('./http/listen').listenHttp(server, host, port);
  } catch (err) {
    try { await shutdown(); } catch { /* ignore */ }
    throw err;
  }

  const baseUrl = `http://${host}:${actualPort}`;

  // Publish runtime session file so local stdio MCP clients auto-discover active port & X-Meo-Token.
  // Never clobber an active live server's runtime-session file when starting an ephemeral (port=0) server on the same dataDir.
  try {
    let skipPublish = false;
    if (Number(port) === 0 && fs.existsSync(runtimeSessionFile)) {
      try {
        const cur = JSON.parse(fs.readFileSync(runtimeSessionFile, 'utf8'));
        if (cur && Number(cur.pid) > 0 && Number(cur.pid) !== process.pid) {
          try {
            process.kill(Number(cur.pid), 0);
            skipPublish = true;
          } catch (killErr) {
            // On Windows, signaling an elevated live process from a standard process throws EPERM (process IS alive!).
            if (killErr && killErr.code === 'EPERM') skipPublish = true;
          }
        }
      } catch { /* unreadable -> safe to overwrite */ }
    }
    if (!skipPublish) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(runtimeSessionFile, JSON.stringify({
        port: actualPort,
        baseUrl,
        token: effectiveAuthToken || '',
        pid: process.pid,
        updatedAt: new Date().toISOString(),
      }, null, 2), { encoding: 'utf8', mode: 0o600 });
    }
  } catch { /* ignore */ }

  async function forceCleanupDaemons(timeoutMs = 1200) {
    let timer = null;
    try {
      const winhelper = require('../engine/winhelper');
      const visionBackend = require('../engine/vision-backend');
      const { forceKillAll: ocrForceKill } = require('../engine/ocr');
      await Promise.race([
        Promise.allSettled([
          Promise.resolve().then(() => ocrForceKill()),
          Promise.resolve().then(() => visionBackend.forceKillPro()),
          Promise.resolve().then(() => winhelper.forceKillAll()),
        ]),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(300, Number(timeoutMs) || 1200));
          timer.unref?.();
        }),
      ]);
    } catch { /* ignore */ } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return {
    server,
    wss,
    port: actualPort,
    baseUrl,
    dataDir: DATA_DIR,
    authToken: effectiveAuthToken,
    services,
    shutdown,
    forceCleanupDaemons,
  };
}

if (require.main === module) {
  const port = Number(process.env.MEO_BACKEND_PORT || process.env.MEO_ASSISTANT_PORT || 8737);
  startBackendServer({ port }).then((handle) => {
    console.log(`[MeoAssistant] Backend listening on ${handle.baseUrl} (data: ${handle.dataDir})`);
    const stop = async () => {
      await handle.shutdown();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch((e) => {
    console.error('[MeoAssistant] Backend failed to start:', e);
    process.exit(1);
  });
}

module.exports = { startBackendServer };
