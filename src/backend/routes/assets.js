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

  router.add('GET', '/api/assets', async (ctx) => {
    sendJson(ctx.res, 200, { assets: await ctx.services.storage.listAssets() });
  });

  router.add('POST', '/api/assets/upload', async (ctx) => {
    const { storage } = ctx.services;
    const body = await ctx.body();
    const name = String(body.name || ctx.url.searchParams.get('name') || `upload_${Date.now()}.png`);
    if (!body.data) { sendError(ctx.res, 400, '缺少图片数据'); return; }
    const asset = await storage.saveAssetBase64(name, body.data);
    sendJson(ctx.res, 200, { ok: true, asset });
  });

  router.add('POST', '/api/assets/crop', async (ctx) => {
    const { storage, runner } = ctx.services;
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
    const asset = await storage.saveAssetBase64(name, cropped.image);
    sendJson(ctx.res, 200, {
      ok: true,
      asset: { ...asset, width: cropped.width, height: cropped.height },
    });
  });

  router.add('DELETE', /^\/api\/assets\/([^/]+)$/, async (ctx, match) => {
    const name = decodeURIComponent(match[1]);
    const ok = await ctx.services.storage.deleteAsset(name);
    if (!ok) { sendError(ctx.res, 404, '素材不存在'); return; }
    sendJson(ctx.res, 200, { ok: true });
  });
}

module.exports = { registerAssetRoutes };
