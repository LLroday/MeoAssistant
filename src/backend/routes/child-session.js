'use strict';

const { sendJson, sendError } = require('../http/util');

function registerChildSessionRoutes(router) {
  router.add('GET', '/api/child-session/status', async (ctx) => {
    try {
      const refreshEnv = ctx.url.searchParams.get('refresh_env') === '1';
      const res = await ctx.services.childSession.getStatus({ refreshEnv });
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 500, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/check-env', async (ctx) => {
    try {
      const env = await ctx.services.childSession.checkEnvironment();
      const status = await ctx.services.childSession.getStatus({ refreshEnv: false });
      sendJson(ctx.res, 200, { ok: true, env, status });
    } catch (e) {
      sendError(ctx.res, 500, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/repair', async (ctx) => {
    try {
      const body = await ctx.body().catch(() => ({}));
      const result = await ctx.services.childSession.repairEnvironment({
        allowBlankPassword: body?.allow_blank_password ?? body?.allowBlankPassword ?? null,
        fps: body?.fps || null,
      });
      const status = await ctx.services.childSession.getStatus({ refreshEnv: false });
      sendJson(ctx.res, 200, { ...result, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/blank-password', async (ctx) => {
    try {
      const body = await ctx.body().catch(() => ({}));
      const allow = Boolean(body?.allow);
      const result = await ctx.services.childSession.setBlankPasswordPolicy(allow);
      const status = await ctx.services.childSession.getStatus({ refreshEnv: false });
      sendJson(ctx.res, 200, { ...result, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/cross-device-resume', async (ctx) => {
    try {
      const body = await ctx.body().catch(() => ({}));
      const enabled = Boolean(body?.enabled);
      const result = await ctx.services.childSession.setCrossDeviceResume(enabled);
      const status = await ctx.services.childSession.getStatus({ refreshEnv: false });
      sendJson(ctx.res, 200, { ...result, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/clean-popups', async (ctx) => {
    try {
      const result = await ctx.services.childSession.cleanSessionPopups();
      sendJson(ctx.res, 200, { ok: true, ...result });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/close-apps', async (ctx) => {
    try {
      const body = await ctx.body().catch(() => ({}));
      const result = await ctx.services.childSession.closeSessionApps({
        waitMs: body?.waitMs || 2500,
        force: Boolean(body?.force),
      });
      sendJson(ctx.res, 200, { ok: true, ...result });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('GET', '/api/child-session/startup-items', async (ctx) => {
    try {
      const res = await ctx.services.childSession.listStartupItems();
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 500, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/connect', async (ctx) => {
    try {
      const body = await ctx.body().catch(() => ({}));
      const status = await ctx.services.childSession.connect({
        resolution: body?.resolution || '',
        fps: body?.fps || 0,
        showPreview: body?.show_preview ?? body?.showPreview ?? null,
        cleanStartup: body?.clean_startup ?? body?.cleanStartup ?? null,
        guardAdminStartup: body?.guard_admin_startup ?? body?.guardAdminStartup ?? null,
      });
      sendJson(ctx.res, 200, { ok: true, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/disconnect', async (ctx) => {
    try {
      const body = await ctx.body().catch(() => ({}));
      const status = await ctx.services.childSession.disconnect({
        logoff: body?.logoff ?? null,
      });
      sendJson(ctx.res, 200, {
        ok: status?.ok !== false && status?.skipped !== true,
        skipped: status?.skipped === true,
        logoffConfirmed: status?.logoffConfirmed === true,
        logoffDowngraded: status?.logoffDowngraded === true,
        ...(status?.win32Error !== undefined ? { win32Error: status.win32Error } : {}),
        reason: status?.reason || '',
        status,
      });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/preview', async (ctx) => {
    try {
      const body = await ctx.body().catch(() => ({}));
      const show = body?.show !== false;
      const status = await ctx.services.childSession.setPreview(show);
      sendJson(ctx.res, 200, { ok: true, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/close-others', async (ctx) => {
    try {
      const result = await ctx.services.childSession.closeOtherSessions();
      const status = await ctx.services.childSession.getStatus({ refreshEnv: false });
      sendJson(ctx.res, 200, { ...result, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('PUT', '/api/child-session/config', async (ctx) => {
    try {
      const body = await ctx.body();
      const prev = ctx.services.childSession.getConfig();
      const cfg = ctx.services.childSession.saveConfig(body || {});
      if (body?.fps && Number(body.fps) !== prev.fps) {
        await ctx.services.childSession.applyFpsSetting(cfg.fps).catch(() => {});
      }
      const status = await ctx.services.childSession.getStatus({ refreshEnv: false });
      sendJson(ctx.res, 200, { ok: true, config: cfg, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/autostart/install', async (ctx) => {
    try {
      const res = ctx.services.childSession.installAutostart();
      const status = await ctx.services.childSession.getStatus({ refreshEnv: false });
      sendJson(ctx.res, 200, { ...res, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/autostart/remove', async (ctx) => {
    try {
      const res = ctx.services.childSession.removeAutostart();
      const status = await ctx.services.childSession.getStatus({ refreshEnv: false });
      sendJson(ctx.res, 200, { ...res, status });
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/ping', async (ctx) => {
    try {
      const res = await ctx.services.childSession.ping();
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 500, e.message || String(e));
    }
  });

  router.add('POST', '/api/child-session/retry-agent', async (ctx) => {
    try {
      const res = await ctx.services.childSession.retryAgentLaunch();
      sendJson(ctx.res, 200, res);
    } catch (e) {
      sendError(ctx.res, 400, e.message || String(e));
    }
  });
}

module.exports = { registerChildSessionRoutes };
