'use strict';

const { sendJson, sendError } = require('../http/util');

async function captureByMode({ runner, storage, configStore, sourceKind = 'window_client', windowTitle = '', format = 'png' }) {
  const mode = configStore.getSettings().capture_mode || 'auto';
  const sk = String(sourceKind || 'window_client');

  if (sk === 'desktop' || sk === 'desktop_virtual') {
    const scope = sk === 'desktop_virtual' ? 'virtual' : 'primary';
    const cap = await runner.captureScreen({
      scope,
      encode: true,
      maxWidth: 2560,
      format: format === 'jpeg' ? 'jpeg' : 'png',
      quality: 90,
    });
    if (!cap || !cap.png) throw new Error('截取桌面画面失败');
    const ext = format === 'jpeg' ? 'jpg' : 'png';
    const saved = await storage.saveCaptureBase64(cap.png, `desktop_${Date.now()}.${ext}`);
    return {
      ok: true,
      source_kind: sk,
      base64: cap.png,
      capture: {
        name: saved.name,
        width: cap.encodedWidth || cap.width,
        height: cap.encodedHeight || cap.height,
        original_width: cap.width,
        original_height: cap.height,
        origin_x: cap.origin_x || 0,
        origin_y: cap.origin_y || 0,
        url: saved.url,
      },
      window: { title: scope === 'virtual' ? '全部显示器桌面' : '主屏桌面' },
    };
  }

  const title = sk === 'focused_window' ? '' : String(windowTitle || '').trim();
  const info = await runner.findWindow(title);
  if (!info) {
    throw new Error(`找不到窗口${title ? `：${title}` : '（当前无焦点窗口）'}`);
  }
  const full = sk === 'window_full';
  const cap = full
    ? await runner.captureWindow({ hwnd: info.hwnd, mode, encode: true, maxWidth: 2560, format: format === 'jpeg' ? 'jpeg' : 'png', quality: 90 })
    : await runner.captureClient({ hwnd: info.hwnd, mode, encode: true, maxWidth: 2560, format: format === 'jpeg' ? 'jpeg' : 'png', quality: 90 });
  if (!cap || !cap.png) {
    throw new Error('截取窗口失败，游戏可能使用独占全屏或受保护渲染');
  }
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  const saved = await storage.saveCaptureBase64(cap.png, `cap_${Date.now()}.${ext}`);
  return {
    ok: true,
    source_kind: sk,
    base64: cap.png,
    capture: {
      name: saved.name,
      width: cap.encodedWidth || cap.width,
      height: cap.encodedHeight || cap.height,
      original_width: cap.width,
      original_height: cap.height,
      url: saved.url,
    },
    window: info,
  };
}

function registerCollectionRoutes(router) {
  // Desktop / full screen capture (primary monitor or virtual multi-monitor desktop)
  router.add('POST', '/api/capture/desktop', async (ctx) => {
    const { runner, storage, configStore } = ctx.services;
    const body = await ctx.body();
    const sk = (body.scope === 'virtual' || body.scope === 'all') ? 'desktop_virtual' : 'desktop';
    const res = await captureByMode({
      runner,
      storage,
      configStore,
      sourceKind: sk,
      format: body.format === 'jpeg' ? 'jpeg' : 'png',
    });
    sendJson(ctx.res, 200, {
      ok: true,
      capture: res.capture,
      scope: sk === 'desktop_virtual' ? 'virtual' : 'primary',
      note: sk === 'desktop_virtual' ? '全部显示器虚拟桌面截图' : '主显示器完整桌面截图',
    });
  });

  // Capture currently focused foreground window client area
  router.add('POST', '/api/capture/focused', async (ctx) => {
    const { runner, storage, configStore } = ctx.services;
    const body = await ctx.body();
    const res = await captureByMode({
      runner,
      storage,
      configStore,
      sourceKind: body.full ? 'window_full' : 'focused_window',
      windowTitle: '',
      format: body.format === 'jpeg' ? 'jpeg' : 'png',
    });
    sendJson(ctx.res, 200, {
      ok: true,
      capture: res.capture,
      window: res.window,
      source_kind: 'focused_window',
      note: '当前焦点窗口客户区截图',
    });
  });

  // On-demand local Windows OCR on an image crop/base64 inside the collector
  router.add('POST', '/api/capture/ocr', async (ctx) => {
    const { runner, storage } = ctx.services;
    const body = await ctx.body();
    let b64 = String(body.image_base64 || body.data || '').trim();
    if (!b64 && body.source) {
      const resolved = await storage.resolveImageBase64(body.source);
      if (resolved && resolved.base64) b64 = resolved.base64;
    }
    if (!b64) {
      sendError(ctx.res, 400, '缺少待识别的图片数据');
      return;
    }
    const res = await runner.ocrBase64(b64, body.region || '', body.lang || '');
    if (!res || !res.ok) {
      sendJson(ctx.res, 200, { ok: false, error: res?.error || 'OCR 识别失败', text: '', lines: [] });
      return;
    }
    const lines = res.lines || [];
    const text = lines.map((ln) => ln.text).join('\n');
    sendJson(ctx.res, 200, { ok: true, text, lines, lang: res.lang || '' });
  });

  // Active collector context for OS global capture hotkeys
  router.add('GET', '/api/collections/context', async (ctx) => {
    sendJson(ctx.res, 200, { context: ctx.services.collectorContext || {} });
  });

  router.add('PUT', '/api/collections/context', async (ctx) => {
    const body = await ctx.body();
    const c = ctx.services.collectorContext;
    if (c && body && typeof body === 'object') {
      if (body.collection_id !== undefined) c.collection_id = String(body.collection_id || '').trim();
      if (body.source_kind !== undefined) c.source_kind = String(body.source_kind || 'window_client').trim();
      if (body.window_title !== undefined) c.window_title = String(body.window_title || '').trim();
      if (body.project !== undefined) c.project = String(body.project || 'global').trim();
    }
    sendJson(ctx.res, 200, { ok: true, context: c || {} });
  });

  router.add('GET', '/api/collections', async (ctx) => {
    const project = ctx.url.searchParams.get('project') || '';
    const includeArchived = ctx.url.searchParams.get('include_archived') === '1';
    sendJson(ctx.res, 200, {
      collections: ctx.services.collectionStore.list({ project, includeArchived }),
    });
  });

  router.add('POST', '/api/collections', async (ctx) => {
    const body = await ctx.body();
    const col = ctx.services.collectionStore.create(body || {});
    sendJson(ctx.res, 200, { ok: true, collection: col });
  });

  router.add('GET', /^\/api\/collections\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const col = ctx.services.collectionStore.get(id);
    if (!col) { sendError(ctx.res, 404, '素材集合不存在'); return; }
    sendJson(ctx.res, 200, { collection: col });
  });

  router.add('PUT', /^\/api\/collections\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const col = ctx.services.collectionStore.update(id, body || {});
    if (!col) { sendError(ctx.res, 404, '素材集合不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, collection: col });
  });

  router.add('DELETE', /^\/api\/collections\/([^/]+)$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const ok = ctx.services.collectionStore.remove(id);
    if (!ok) { sendError(ctx.res, 404, '素材集合不存在'); return; }
    sendJson(ctx.res, 200, { ok: true });
  });

  router.add('POST', /^\/api\/collections\/([^/]+)\/clear$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const col = ctx.services.collectionStore.clearItems(id, { clearGoal: Boolean(body?.clear_goal) });
    if (!col) { sendError(ctx.res, 404, '素材集合不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, collection: col });
  });

  router.add('POST', /^\/api\/collections\/([^/]+)\/archive$/, async (ctx, match) => {
    const id = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const res = ctx.services.collectionStore.archive(id, { createNew: body?.create_new !== false });
    if (!res) { sendError(ctx.res, 404, '素材集合不存在'); return; }
    if (res.next_collection && ctx.services.collectorContext) {
      ctx.services.collectorContext.collection_id = res.next_collection.id;
    }
    sendJson(ctx.res, 200, { ok: true, ...res });
  });

  router.add('POST', /^\/api\/collections\/([^/]+)\/quick-capture$/, async (ctx, match) => {
    const colId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const { runner, storage, configStore, collectionStore } = ctx.services;
    const capRes = await captureByMode({
      runner,
      storage,
      configStore,
      sourceKind: body?.source_kind || 'focused_window',
      windowTitle: body?.window_title || '',
      format: 'png',
    });
    const col = collectionStore.get(colId);
    if (!col) { sendError(ctx.res, 404, '素材集合不存在'); return; }
    const winTitle = capRes.window?.title || '焦点窗口';
    const added = await collectionStore.addItem(col.id, {
      title: String(body?.title || '').trim() || `${winTitle.slice(0, 24)} #${col.items.length + 1}`,
      role: body?.role !== undefined ? body.role : '',
      note: String(body?.note || '').trim(),
      source_kind: capRes.source_kind === 'desktop_virtual' ? 'desktop' : capRes.source_kind,
      window_title: winTitle,
      window_size: { width: capRes.capture.width, height: capRes.capture.height },
      width: capRes.capture.width,
      height: capRes.capture.height,
      raw_base64: capRes.base64,
    });
    sendJson(ctx.res, 200, { ok: true, ...added, capture: capRes.capture, window: capRes.window });
  });

  router.add('POST', /^\/api\/collections\/([^/]+)\/items$/, async (ctx, match) => {
    const colId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const payload = { ...(body || {}) };
    if (payload.auto_ocr && !payload.ocr_text && (payload.raw_base64 || payload.image_base64)) {
      try {
        const ocrRes = await ctx.services.runner.ocrBase64(payload.raw_base64 || payload.image_base64);
        if (ocrRes && ocrRes.ok) {
          payload.ocr_lines = ocrRes.lines || [];
          payload.ocr_text = (ocrRes.lines || []).map((ln) => ln.text).join('\n');
        }
      } catch { /* ignore */ }
    }
    const res = await ctx.services.collectionStore.addItem(colId, payload);
    sendJson(ctx.res, 200, { ok: true, ...res });
  });

  router.add('PUT', /^\/api\/collections\/([^/]+)\/items\/([^/]+)$/, async (ctx, match) => {
    const colId = decodeURIComponent(match[1]);
    const itemId = decodeURIComponent(match[2]);
    const body = await ctx.body();
    const res = ctx.services.collectionStore.updateItem(colId, itemId, body || {});
    if (!res) { sendError(ctx.res, 404, '收集条目不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, ...res });
  });

  router.add('DELETE', /^\/api\/collections\/([^/]+)\/items\/([^/]+)$/, async (ctx, match) => {
    const colId = decodeURIComponent(match[1]);
    const itemId = decodeURIComponent(match[2]);
    const col = ctx.services.collectionStore.removeItem(colId, itemId);
    if (!col) { sendError(ctx.res, 404, '收集条目不存在'); return; }
    sendJson(ctx.res, 200, { ok: true, collection: col });
  });

  router.add('POST', /^\/api\/collections\/([^/]+)\/items\/([^/]+)\/promote$/, async (ctx, match) => {
    const colId = decodeURIComponent(match[1]);
    const itemId = decodeURIComponent(match[2]);
    const body = await ctx.body();
    const res = await ctx.services.collectionStore.promoteItemToAsset(
      colId,
      itemId,
      body.asset_name || body.name || '',
      Boolean(body.use_annotated),
    );
    sendJson(ctx.res, 200, res);
  });

  router.add('POST', /^\/api\/collections\/([^/]+)\/push$/, async (ctx, match) => {
    const colId = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const { collectionStore, agentBridge } = ctx.services;
    const col = collectionStore.get(colId);
    if (!col) { sendError(ctx.res, 404, '素材集合不存在'); return; }
    if (!col.items || col.items.length === 0) {
      sendError(ctx.res, 400, '素材集合为空，请先捕获并添加至少一条素材');
      return;
    }
    if (body.goal !== undefined || body.intent !== undefined || body.flow_id !== undefined) {
      collectionStore.update(colId, {
        ...(body.goal !== undefined ? { goal: body.goal } : {}),
        ...(body.intent !== undefined ? { intent: body.intent } : {}),
        ...(body.flow_id !== undefined ? { flow_id: body.flow_id } : {}),
      });
    }
    const task = await agentBridge.createHandoff({
      kind: 'material_bundle',
      title: body.title || `素材包：${col.name}`,
      project: body.project || col.project || 'global',
      flow_id: body.flow_id !== undefined ? body.flow_id : (col.flow_id || ''),
      collection_id: col.id,
      goal: body.goal !== undefined ? body.goal : (col.goal || ''),
      intent: body.intent !== undefined ? body.intent : (col.intent || ''),
      delivery: body.delivery,
    });
    const dispatched = await agentBridge.dispatchHandoff(task.id, {
      delivery: body.delivery,
      agent_id: body.agent_id,
      hwnd: body.hwnd,
      window_title: body.window_title,
      auto_submit: body.auto_submit,
      command: body.command,
      webhook_url: body.webhook_url,
    });
    sendJson(ctx.res, 200, {
      ok: Boolean(dispatched.ok),
      ...dispatched,
      task: dispatched.task || task,
    });
  });
}

module.exports = { registerCollectionRoutes, captureByMode };
