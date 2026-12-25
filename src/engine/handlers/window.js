'use strict';

const { refreshWindow } = require('../window-target');

const { NodeError, Result, ok, isStopError } = require('../primitives');
const { num, integer, boolean, text, parseRegion, safeName, extractJson } = require('../../shared/util');
const { findText: matchText, extractNumber } = require('../ocr');
const {
  regionOf, regionToStr, fmtImageResult, coordsOf,
  focusIfNeeded, requireAsset, captureOrThrow, tryCapture, ocrCapture, evalVerify,
} = require('./common');

const HANDLERS = {};

/* ───────────────────────── 窗口系统 ───────────────────────── */

HANDLERS['window.focus'] = async (ctx, node, p) => {
  let title = text(p.title).trim() || ctx.windowTitle();
  let timeout = Math.max(0.1, num(p.timeout, 5));
  const minW = integer(p.minWidth, 0);
  const minH = integer(p.minHeight, 0);
  // A game launcher can create its real window asynchronously after a click.
  // Re-scan windows every iteration instead of trusting the stale cached HWND.
  ctx.clearTargetWindow();
  if (ctx.dryRun) timeout = Math.min(timeout, 1.0);
  const bgMode = typeof ctx.isBackgroundMode === 'function' && ctx.isBackgroundMode();
  const start = Date.now();
  for (;;) {
    ctx.checkStop();
    const info = title ? await ctx.host.findWindow(title, minW, minH) : (ctx.window || await ctx.host.findWindow(null, minW, minH));
    if (info) {
      ctx.checkStop();
      if (ctx.dryRun || bgMode) {
        if (!ctx.dryRun && typeof ctx.host.sendToBack === 'function') {
          try { await ctx.host.sendToBack(info.hwnd); } catch (e) { if (isStopError(e)) throw e; ctx.log(e.message, 'warn', node.id); }
        }
        if (boolean(p.setAsTarget, true)) {
          ctx.setTargetWindow(ctx.dryRun ? info : await refreshWindow(ctx, info));
        }
        return ok('then', { hwnd: info.hwnd, title: info.title });
      }
      ctx.host.claimForeground?.();
      const focused = await ctx.host.focusWindow(info.hwnd);
      if (boolean(p.setAsTarget, true)) {
        ctx.setTargetWindow(await refreshWindow(ctx, info));
      }
      if (focused) return ok('then', { hwnd: info.hwnd, title: info.title });
    }
    if ((Date.now() - start) / 1000 >= timeout) return ok('failed', { hwnd: 0, title: '' });
    await ctx.sleep(0.4);
  }
};

HANDLERS['window.info'] = async (ctx) => {
  const info = await ctx.requireWindow();
  return new Result(null, {
    hwnd: info.hwnd, title: info.title, x: info.x, y: info.y,
    width: info.width, height: info.height,
    clientX: info.client_x, clientY: info.client_y,
    clientWidth: info.client_width, clientHeight: info.client_height,
  });
};

HANDLERS['window.check'] = async (ctx, node, p) => {
  const title = text(p.title).trim();
  const minW = integer(p.minWidth, 0);
  const minH = integer(p.minHeight, 0);
  let info = await ctx.host.findWindow(title || '', minW, minH);
  if (!info) {
    return ok('not_found', { hwnd: 0, title: '', width: 0, height: 0, clientWidth: 0, clientHeight: 0 });
  }
  const bgMode = typeof ctx.isBackgroundMode === 'function' && ctx.isBackgroundMode();
  if (!ctx.dryRun && boolean(p.focus, false) && !bgMode) {
    ctx.checkStop?.();
    ctx.host.claimForeground?.();
    await ctx.host.focusWindow(info.hwnd);
    info = await refreshWindow(ctx, info);
  }
  const cw = integer(p.clientWidth, 0);
  const ch = integer(p.clientHeight, 0);
  let resizeRes = null;
  if (!ctx.dryRun && cw > 0 && ch > 0) {
    const alreadySized = Number(info.client_width) === cw && Number(info.client_height) === ch;
    if (!alreadySized) {
      if (typeof ctx.host.resizeWindow !== 'function') throw new NodeError('当前宿主未提供 resizeWindow');
      ctx.checkStop?.();
      if (!bgMode) ctx.host.claimForeground?.();
      resizeRes = await ctx.host.resizeWindow(info.hwnd, cw, ch, true, bgMode);
      if (resizeRes?.ok !== true) throw new NodeError(resizeRes?.error || '窗口缩放未确认');
      info = await refreshWindow(ctx, info);
    }
  }
  if (boolean(p.setAsTarget, true)) {
    ctx.setTargetWindow(info);
    if (cw > 0 && ch > 0 && typeof ctx.setCoordReference === 'function') {
      ctx.setCoordReference(cw, ch, info.hwnd, 'resize');
      const actualW = Number(info.client_width || resizeRes?.client_width || 0);
      const actualH = Number(info.client_height || resizeRes?.client_height || 0);
      if (resizeRes?.clamped || (actualW > 0 && actualH > 0 && (Math.abs(actualW - cw) > 2 || Math.abs(actualH - ch) > 2))) {
        ctx.log(`窗口工作区自适应：基准 ${cw}×${ch} → 实际 ${actualW}×${actualH}，已自动启用虚拟坐标空间缩放`, 'info', node.id);
      }
    }
  }
  return ok('found', {
    hwnd: info.hwnd, title: info.title, width: info.width, height: info.height,
    clientWidth: info.client_width, clientHeight: info.client_height,
  });
};

HANDLERS['window.resize'] = async (ctx, node, p) => {
  const title = text(p.title).trim() || ctx.windowTitle();
  const targetW = Math.max(100, integer(p.clientWidth, 1812));
  const targetH = Math.max(100, integer(p.clientHeight, 1017));
  const timeout = Math.max(0.1, num(p.timeout, 5));
  if (ctx.dryRun) return ok('then', { clientWidth: targetW, clientHeight: targetH, resized: false });
  const bgMode = typeof ctx.isBackgroundMode === 'function' && ctx.isBackgroundMode();
  const start = Date.now();
  for (;;) {
    ctx.checkStop();
    const info = title ? await ctx.host.findWindow(title) : (ctx.window ? await ctx.requireWindow() : await ctx.host.findWindow(''));
    if (info) {
      ctx.checkStop?.();
      if (!bgMode) ctx.host.claimForeground?.();
      const res = await ctx.host.resizeWindow(info.hwnd, targetW, targetH, true, bgMode);
      const fresh = await refreshWindow(ctx, info);
      ctx.setTargetWindow(fresh);
      if (typeof ctx.setCoordReference === 'function') {
        ctx.setCoordReference(targetW, targetH, fresh.hwnd, 'resize');
      }
      const actualW = Number(res?.client_width || fresh.client_width || 0);
      const actualH = Number(res?.client_height || fresh.client_height || 0);
      if (res && res.ok) {
        if (res.clamped || (actualW > 0 && actualH > 0 && (Math.abs(actualW - targetW) > 2 || Math.abs(actualH - targetH) > 2))) {
          ctx.log(`目标尺寸 ${targetW}×${targetH} 超出屏幕工作区，已等比适配为 ${actualW}×${actualH} 并启用虚拟坐标空间自动缩放`, 'info', node.id);
        }
        return ok('then', {
          clientWidth: actualW,
          clientHeight: actualH,
          resized: !!res.resized,
        });
      }
      return ok('failed', {
        clientWidth: actualW,
        clientHeight: actualH,
        resized: false,
      });
    }
    if ((Date.now() - start) / 1000 >= timeout) {
      return ok('failed', { clientWidth: 0, clientHeight: 0, resized: false });
    }
    await ctx.sleep(0.3);
  }
};


module.exports = HANDLERS;
