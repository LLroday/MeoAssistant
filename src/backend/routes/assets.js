'use strict';

const { sendJson, sendError } = require('../http/util');

function registerAssetRoutes(router) {
  router.add('POST', '/api/capture', async (ctx) => {
    const { runner, storage, configStore } = ctx.services;
    const body = await ctx.body();
    const title = String(body.window_title || '').trim();
    const full = !!body.full;
    const info = await runner.findWindow(title);
    if (!info) {
      sendError(ctx.res, 404, `找不到窗口${title ? `：${title}` : ''}`);
      return;
    }
    const mode = configStore.getSettings().capture_mode || 'auto';
    const cap = full
      ? await runner.captureWindow({ hwnd: info.hwnd, mode, encode: true, maxWidth: 2400, format: 'jpeg', quality: 82 })
      : await runner.captureClient({ hwnd: info.hwnd, mode, encode: true, maxWidth: 2400, format: 'jpeg', quality: 82 });
    if (!cap || !cap.png) {
      sendError(ctx.res, 500, '截取窗口失败，游戏可能使用独占全屏或受保护渲染');
      return;
    }
    const saved = await storage.saveCaptureBase64(cap.png, '');
    sendJson(ctx.res, 200, {
      ok: true,
      capture: {
        name: saved.name,
        width: cap.encodedWidth || cap.width,
        height: cap.encodedHeight || cap.height,
        url: saved.url,
      },
      window: info,
      full,
      note: full ? '完整窗口截图' : '坐标原点为客户区左上角',
    });
  });

  // List assets with project tagging & live reference audit (flows / ui-graphs / knowledge)
  router.add('GET', '/api/assets', async (ctx) => {
    const { storage, uiGraphStore, projectStore } = ctx.services;
    const sp = ctx.url.searchParams;
    const project = String(sp.get('project') || '').trim();
    const usage = String(sp.get('usage') || '').trim();
    const q = String(sp.get('q') || '').trim().toLowerCase();

    const audited = await storage.auditAssets({ uiGraphStore, projectStore });
    let list = audited.assets;
    if (project && project !== 'all') {
      if (project === 'unassigned') {
        list = list.filter((a) => !a.project);
      } else {
        list = list.filter((a) => a.project === project || a.project === 'global');
      }
    }
    if (usage && usage !== 'all') {
      list = list.filter((a) => a.usage_status === usage);
    }
    if (q) {
      list = list.filter((a) => (
        a.name.toLowerCase().includes(q)
        || (a.note && a.note.toLowerCase().includes(q))
        || (a.referenced_by?.flows || []).some((f) => f.name.toLowerCase().includes(q) || f.id.toLowerCase().includes(q))
      ));
    }

    sendJson(ctx.res, 200, {
      ok: true,
      assets: list,
      summary: audited.summary,
    });
  });

  router.add('POST', '/api/assets/upload', async (ctx) => {
    const { storage, broadcast } = ctx.services;
    const body = await ctx.body();
    const name = String(body.name || ctx.url.searchParams.get('name') || `upload_${Date.now()}.png`);
    if (!body.data) { sendError(ctx.res, 400, '缺少图片数据'); return; }
    const asset = await storage.saveAssetBase64(name, body.data, {
      project: body.project !== undefined ? String(body.project || '').trim() : undefined,
      note: body.note !== undefined ? String(body.note || '').trim() : undefined,
    });
    broadcast?.({ type: 'assets_updated', asset: asset.name });
    sendJson(ctx.res, 200, { ok: true, asset });
  });

  router.add('POST', '/api/assets/crop', async (ctx) => {
    const { storage, runner, broadcast } = ctx.services;
    const body = await ctx.body();
    const src = await storage.resolveImageBase64(body.source);
    if (!src || !src.base64) { sendError(ctx.res, 404, '来源图片不存在'); return; }
    const cropped = await runner.cropImage({
      image: src.base64,
      x: Number(body.x) || 0,
      y: Number(body.y) || 0,
      w: Number(body.w) || 0,
      h: Number(body.h) || 0,
      format: 'png',
      quality: 100,
    });
    const name = body.name || `crop_${Date.now()}.png`;
    const asset = await storage.saveAssetBase64(name, cropped.image, {
      project: body.project !== undefined ? String(body.project || '').trim() : undefined,
      note: body.note !== undefined ? String(body.note || '').trim() : undefined,
    });
    broadcast?.({ type: 'assets_updated', asset: asset.name });
    sendJson(ctx.res, 200, {
      ok: true,
      asset: { ...asset, width: cropped.width, height: cropped.height },
    });
  });

  // Update asset project association or note
  router.add('PUT', /^\/api\/assets\/([^/]+)\/meta$/, async (ctx, match) => {
    const { storage, broadcast } = ctx.services;
    const name = decodeURIComponent(match[1]);
    const body = await ctx.body();
    const all = await storage.listAssets();
    if (!all.some((a) => a.name === name)) {
      sendError(ctx.res, 404, '素材不存在');
      return;
    }
    const meta = storage.setAssetMeta(name, {
      project: body?.project !== undefined ? String(body.project || '').trim() : undefined,
      note: body?.note !== undefined ? String(body.note || '').trim() : undefined,
    });
    broadcast?.({ type: 'assets_updated', asset: name });
    sendJson(ctx.res, 200, { ok: true, name, meta });
  });

  // Safe bulk cleanup of strictly unused assets (never deletes any in_use asset)
  router.add('POST', '/api/assets/cleanup-unused', async (ctx) => {
    const { storage, uiGraphStore, projectStore, broadcast } = ctx.services;
    const body = await ctx.body();
    const requestedNames = Array.isArray(body?.names)
      ? new Set(body.names.map((x) => String(x || '').trim()).filter(Boolean))
      : null;
    const projectFilter = String(body?.project || '').trim();

    const audited = await storage.auditAssets({ uiGraphStore, projectStore });
    const deleted = [];
    const skippedInUse = [];
    for (const a of audited.assets) {
      if (requestedNames && !requestedNames.has(a.name)) continue;
      if (projectFilter && projectFilter !== 'all') {
        if (projectFilter === 'unassigned') {
          if (a.project) continue;
        } else if (a.project !== projectFilter) {
          continue;
        }
      }
      if (a.usage_status !== 'unused') {
        if (requestedNames) skippedInUse.push({ name: a.name, usage_status: a.usage_status, ref_count: a.ref_count });
        continue;
      }
      const ok = await storage.deleteAsset(a.name);
      if (ok) deleted.push(a.name);
    }
    if (deleted.length > 0) broadcast?.({ type: 'assets_updated', deleted });
    sendJson(ctx.res, 200, { ok: true, deleted, skipped_in_use: skippedInUse });
  });

  // Delete asset with active-reference guard (409 unless force=1)
  router.add('DELETE', /^\/api\/assets\/([^/]+)$/, async (ctx, match) => {
    const { storage, uiGraphStore, projectStore, broadcast } = ctx.services;
    const name = decodeURIComponent(match[1]);
    const force = ctx.url.searchParams.get('force') === '1' || ctx.url.searchParams.get('force') === 'true';

    const audited = await storage.auditAssets({ uiGraphStore, projectStore });
    const target = audited.assets.find((a) => a.name === name);
    if (!target) {
      sendError(ctx.res, 404, '素材不存在');
      return;
    }
    if (target.usage_status === 'in_use' && !force) {
      sendJson(ctx.res, 409, {
        ok: false,
        in_use: true,
        name: target.name,
        referenced_by: target.referenced_by,
        error: `素材「${target.name}」正在被 ${(target.referenced_by?.flows?.length || 0) + (target.referenced_by?.screens?.length || 0)} 处任务流/界面图使用，直接删除会导致运行识别失败`,
      });
      return;
    }
    const ok = await storage.deleteAsset(name);
    if (!ok) { sendError(ctx.res, 404, '素材不存在'); return; }
    broadcast?.({ type: 'assets_updated', deleted: [name] });
    sendJson(ctx.res, 200, { ok: true, deleted: name, forced: Boolean(force && target.usage_status === 'in_use') });
  });
}

module.exports = { registerAssetRoutes };
