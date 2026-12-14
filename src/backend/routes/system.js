'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CATEGORY_COLORS } = require('../../shared/nodes');
const { loadApCatalog, mergeCatalogIntoStrategy } = require('../../shared/ap-catalog');
const { catalog } = require('../tools');
const { getFullRegistry } = require('../../shared/sdk-registry');
const { sendJson, sendError } = require('../http/util');
const { probeAvailableBackends } = require('../../engine/device-backends');
const { hotReloadEngine } = require('../engine-reloader');

function registerSystemRoutes(router) {
  router.add('GET', '/api/health', async (ctx) => {
    const { configStore, llm, runner, pkg, dataDir, rootDir, getPort, agentBridge, collectionStore } = ctx.services;
    const provider = configStore.getProvider();
    const bridgeCfg = configStore.getAgentBridgeConfig ? configStore.getAgentBridgeConfig() : { mode: 'local_agent' };
    const h = await runner.healthInfo();
    const pendingHandoffs = agentBridge ? agentBridge.listTasks({ status: 'pending', limit: 30 }).length : 0;
    const collectionsCount = collectionStore ? collectionStore.list().length : 0;
    sendJson(ctx.res, 200, {
      app: 'MeoAssistant',
      display_name: '妙妙助手',
      version: pkg.version || '1.0.0',
      platform: `${os.platform()} ${os.release()}`,
      ocr: {
        installed: !!h.ocr,
        ready: Boolean(h.ocr_detail ? h.ocr_detail.ok : h.ocr),
        backend: configStore.getSettings()?.ocr_backend || 'auto',
        effective_backend: h.ocr_detail?.effective_backend || (h.ocr ? 'winrt' : 'unavailable'),
        engine: h.ocr_detail?.engine || (h.ocr ? 'Windows WinRT 本地 OCR（中英文）' : 'OCR 不可用'),
        profiles: h.ocr_detail?.profiles || null,
      },
      helper: { ready: !!h.helper },
      vision: h.vision || null,
      readiness: h.readiness || null,
      ai: {
        mode: bridgeCfg.mode || 'local_agent',
        configured: (bridgeCfg.mode || 'local_agent') === 'local_agent' || llm.providerReady(provider),
        api_configured: llm.providerReady(provider),
        name: provider?.name || '',
        model: provider?.model || '',
      },
      agent_bridge: {
        mode: bridgeCfg.mode || 'local_agent',
        default_delivery: bridgeCfg.default_delivery || 'window_paste',
        pending_handoffs: pendingHandoffs,
        collections_count: collectionsCount,
      },
      active_run: runner.activeSummary(),
      data_dir: dataDir,
      project_root: rootDir,
      port: getPort(),
      mcp_config: (() => {
        const appCodeRoot = path.resolve(__dirname, '../../..');
        const asarEntry = path.join(appCodeRoot, 'bin', 'mcp-server.js');
        const packagedAsar = /\.asar(?:[\\/]|$)/i.test(asarEntry);
        if (packagedAsar) {
          const unpackedMcp = process.resourcesPath
            ? path.join(process.resourcesPath, 'mcp', 'mcp-server.cjs')
            : '';
          const mcpEntry = unpackedMcp && fs.existsSync(unpackedMcp) ? unpackedMcp : asarEntry;
          return {
            command: process.execPath,
            args: [mcpEntry, '--data-dir', dataDir],
            env: { ELECTRON_RUN_AS_NODE: '1' },
            packaged: true,
            standalone_entry: unpackedMcp && fs.existsSync(unpackedMcp) ? unpackedMcp : undefined,
          };
        }
        return {
          command: 'node',
          args: [asarEntry, '--data-dir', dataDir],
          packaged: false,
        };
      })(),
      settings: configStore.getSettings(),
    });
  });

  router.add('GET', '/api/node-types', async (ctx) => {
    sendJson(ctx.res, 200, {
      types: catalog(),
      categories: Object.keys(CATEGORY_COLORS),
      colors: CATEGORY_COLORS,
    });
  });

  router.add('GET', '/api/docs/registry', async (ctx) => {
    const { getFullRegistry: liveGetFullRegistry } = require('../../shared/sdk-registry');
    sendJson(ctx.res, 200, { ok: true, ...liveGetFullRegistry() });
  });

  router.add('GET', '/api/vision/status', async (ctx) => {
    const st = await ctx.services.runner.visionStatus();
    sendJson(ctx.res, 200, st);
  });

  router.add('GET', '/api/ocr/status', async (ctx) => {
    const force = ctx.url.searchParams.get('force') === '1';
    const st = await ctx.services.runner.ocrStatus(force);
    sendJson(ctx.res, 200, st);
  });

  router.add('GET', '/api/windows', async (ctx) => {
    const r = await ctx.services.runner.listWindows();
    sendJson(ctx.res, 200, { windows: r.windows || [] });
  });

  router.add('POST', '/api/windows/probe', async (ctx) => {
    const body = await ctx.body();
    const res = await ctx.services.runner.probeWindow({
      hwnd: body.hwnd || 0,
      window_title: body.window_title || '',
    });
    sendJson(ctx.res, 200, res);
  });

  router.add('GET', '/api/cdp/targets', async (ctx) => {
    const ep = ctx.url.searchParams.get('endpoint') || '';
    const targets = await ctx.services.runner.listCdpTargets(ep);
    sendJson(ctx.res, 200, { ok: true, targets });
  });

  router.add('POST', '/api/diagnostics/bench', async (ctx) => {
    const { runner } = ctx.services;
    const body = await ctx.body();
    const title = String(body.window_title || '').trim();
    const count = Math.max(1, Math.min(50, Number(body.count) || 10));
    const win = await runner.findWindow(title);
    if (!win) {
      sendJson(ctx.res, 404, { ok: false, detail: `找不到窗口${title ? `：${title}` : ''}` });
      return;
    }
    const bench = await runner.benchCapture({ hwnd: win.hwnd, count });
    sendJson(ctx.res, 200, { ok: true, window: { hwnd: win.hwnd, title: win.title, client_width: win.client_width, client_height: win.client_height }, bench });
  });

  router.add('GET', '/api/ap-catalog', async (ctx) => {
    const configuredPath = ctx.services.configStore.getSettings()?.ap_products_catalog_path || 'ap_products_catalog.csv';
    const cat = loadApCatalog(ctx.services.dataDir, { productsPath: configuredPath });
    sendJson(ctx.res, 200, { ok: true, configured_path: configuredPath, ...cat });
  });

  router.add('POST', '/api/ap-catalog/open', async (ctx) => {
    const body = await ctx.body().catch(() => ({}));
    const configuredPath = String(body?.products_path || ctx.services.configStore.getSettings()?.ap_products_catalog_path || 'ap_products_catalog.csv').trim();
    const cat = loadApCatalog(ctx.services.dataDir, { productsPath: configuredPath });
    const targetFile = cat.files.products;
    const targetDir = path.dirname(targetFile);
    if (process.platform === 'win32') {
      if (fs.existsSync(targetFile)) {
        const child = spawn('explorer.exe', [`/select,${targetFile}`], { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
      } else if (fs.existsSync(targetDir)) {
        const child = spawn('explorer.exe', [targetDir], { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
      } else {
        const child = spawn('explorer.exe', [ctx.services.dataDir], { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
      }
    }
    sendJson(ctx.res, 200, { ok: true, path: targetFile, exists: fs.existsSync(targetFile) });
  });

  router.add('POST', '/api/ap-catalog/sync', async (ctx) => {
    const { dataDir, storage, configStore, broadcast } = ctx.services;
    const body = await ctx.body().catch(() => ({}));
    let configuredPath = configStore.getSettings()?.ap_products_catalog_path || 'ap_products_catalog.csv';
    if (body && typeof body.products_path === 'string' && body.products_path.trim()) {
      configuredPath = body.products_path.trim();
      const savedCfg = configStore.saveConfig({
        settings: { ap_products_catalog_path: configuredPath },
      });
      broadcast?.({ type: 'config_updated', config: savedCfg });
    }
    const cat = loadApCatalog(dataDir, { productsPath: configuredPath });
    if (!cat.files.products_exists) {
      sendJson(ctx.res, 404, { ok: false, detail: `找不到静态产物表文件：${cat.files.products}` });
      return;
    }
    const list = await storage.listFlows();
    const targetProject = typeof body?.project === 'string' && body.project.trim() ? body.project.trim() : '';
    const candidateFlows = targetProject ? list.filter((f) => f.project === targetProject) : list;
    let updatedCount = 0;
    for (const item of candidateFlows) {
      const flow = await storage.loadFlow(item.id);
      if (!flow) continue;
      let changed = false;
      const typedOpts = (flow.options || []).filter((opt) => opt.type === 'strategy_list' && opt.buildingType && cat.productsByType[opt.buildingType]);
      if (typedOpts.length > 0) {
        for (const opt of typedOpts) {
          const prods = cat.productsByType[opt.buildingType];
          opt.default = mergeCatalogIntoStrategy(opt.default, prods);
          if (flow.option_values && Array.isArray(flow.option_values[opt.key])) {
            flow.option_values[opt.key] = mergeCatalogIntoStrategy(flow.option_values[opt.key], prods);
          }
          changed = true;
        }
      } else {
        const bTypeParam = (flow.params || []).find((p) => p.key === 'building_name');
        const bType = bTypeParam?.default;
        if (bType && cat.productsByType[bType]) {
          const prods = cat.productsByType[bType];
          const stratOpt = (flow.options || []).find((o) => o.key === 'strategy' && o.type === 'strategy_list');
          if (stratOpt) {
            stratOpt.default = mergeCatalogIntoStrategy(stratOpt.default, prods);
            if (flow.option_values && Array.isArray(flow.option_values.strategy)) {
              flow.option_values.strategy = mergeCatalogIntoStrategy(flow.option_values.strategy, prods);
            }
            changed = true;
          }
        }
      }
      if (changed) {
        await storage.saveFlow(flow, { source: 'catalog_sync', reason: '从静态 CSV 配置表同步产物清单' });
        broadcast?.({ type: 'flow_updated', flow_id: flow.id, source: 'catalog_sync' });
        updatedCount += 1;
      }
    }
    broadcast?.({ type: 'library_updated', source: 'catalog_sync' });
    sendJson(ctx.res, 200, { ok: true, updated_flows: updatedCount, configured_path: configuredPath, catalog: cat });
  });

  router.add('GET', '/api/notifications/config', async (ctx) => {
    const svc = ctx.services.notificationService;
    if (!svc) { sendError(ctx.res, 500, '通知服务未就绪'); return; }
    sendJson(ctx.res, 200, { ok: true, config: svc.getConfig(), stats: svc.getStats() });
  });

  router.add('PUT', '/api/notifications/config', async (ctx) => {
    const svc = ctx.services.notificationService;
    if (!svc) { sendError(ctx.res, 500, '通知服务未就绪'); return; }
    const body = await ctx.body();
    const cfg = svc.saveConfig(body || {});
    sendJson(ctx.res, 200, { ok: true, config: cfg });
  });

  router.add('POST', '/api/notifications/test', async (ctx) => {
    const svc = ctx.services.notificationService;
    if (!svc) { sendError(ctx.res, 500, '通知服务未就绪'); return; }
    const body = await ctx.body().catch(() => ({}));
    const res = await svc.send(
      String(body?.title || 'MeoAssistant 测试通知'),
      String(body?.message || '通知通道连接正常！'),
      { force: true, immediate: true, configOverride: body?.config || null },
    );
    sendJson(ctx.res, 200, { ok: true, ...res });
  });

  router.add('GET', '/api/devices/backends', async (ctx) => {
    const backends = await probeAvailableBackends({
      cdpPort: Number(ctx.url.searchParams.get('cdpPort') || 9222),
    });
    const childStatus = ctx.services.childSession ? await ctx.services.childSession.getStatus() : null;
    sendJson(ctx.res, 200, { ok: true, backends: { ...backends, child_session: childStatus } });
  });

  router.add('POST', '/api/shutdown', async (ctx) => {
    const { onShutdownRequest, shutdown } = ctx.services;
    sendJson(ctx.res, 200, { ok: true });
    setTimeout(() => {
      if (typeof onShutdownRequest === 'function') {
        onShutdownRequest();
      } else {
        void shutdown();
      }
    }, 60);
  });

  router.add('POST', '/api/system/reload-engine', async (ctx) => {
    const { runner, rootDir, onRestartRequest } = ctx.services;
    const body = await ctx.body().catch(() => ({}));
    const res = hotReloadEngine({
      runner,
      rootDir,
      onRestartRequest,
      fullRestart: Boolean(body?.full_restart),
    });
    const code = res.ok ? 200 : Number(res.status_code || 400);
    sendJson(ctx.res, code, res);
  });

  router.add('POST', '/api/restart', async (ctx) => {
    const { onRestartRequest } = ctx.services;
    if (typeof onRestartRequest !== 'function') {
      sendJson(ctx.res, 400, { ok: false, error: '当前运行模式不支持内置重启（仅桌面端可用）' });
      return;
    }
    sendJson(ctx.res, 200, { ok: true, restarting: true });
    setTimeout(() => {
      onRestartRequest();
    }, 80);
  });
}

module.exports = { registerSystemRoutes };
