'use strict';

/**
 * Game-agnostic Asynchronous Rate-Limited Multi-Channel Notification Pipeline.
 *
 * Responsibility (Single Responsibility):
 *  - Delivers automation notifications (completion, critical findings, runtime errors) with optional
 *    screenshot attachments over configurable channels:
 *      - System Toast (Windows balloon / toast)
 *      - Generic Webhook / Discord / WeCom (企业微信)
 *      - Bark (iOS push)
 *      - Telegram Bot API
 *      - PushPlus
 *  - Runs asynchronously with rate-limiting and error isolation so slow network providers NEVER block
 *    an active automation run.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { windowsPowerShellEnv } = require('../shared/program-environment');
const { setTimeout: delay } = require('node:timers/promises');

const DEFAULT_CONFIG = {
  enabled: false,
  notify_on_error: true,
  notify_on_complete: false,
  min_interval_sec: 3,
  system_toast: true,
  webhook_url: '',
  discord_webhook: '',
  wecom_webhook: '',
  bark_url: '',
  telegram_bot_token: '',
  telegram_chat_id: '',
  pushplus_token: '',
};

function sanitizeConfig(raw = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: Boolean(r.enabled),
    notify_on_error: r.notify_on_error !== false,
    notify_on_complete: Boolean(r.notify_on_complete),
    min_interval_sec: Math.max(0, Math.min(300, Number(r.min_interval_sec ?? 3))),
    system_toast: r.system_toast !== false,
    webhook_url: String(r.webhook_url || '').trim(),
    discord_webhook: String(r.discord_webhook || '').trim(),
    wecom_webhook: String(r.wecom_webhook || '').trim(),
    bark_url: String(r.bark_url || '').trim(),
    telegram_bot_token: String(r.telegram_bot_token || '').trim(),
    telegram_chat_id: String(r.telegram_chat_id || '').trim(),
    pushplus_token: String(r.pushplus_token || '').trim(),
  };
}

function sendWindowsToast(title, message) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, skipped: true });
  return new Promise((resolve) => {
    const safeTitle = String(title || 'MeoAssistant').replace(/['"`$]/g, ' ').slice(0, 80);
    const safeMsg = String(message || '').replace(/['"`$]/g, ' ').replace(/\r?\n/g, ' ').slice(0, 220);
    const icoCandidates = [
      path.resolve(__dirname, '../../assets/meo-assistant.ico'),
      path.resolve(process.resourcesPath || '', 'assets/meo-assistant.ico'),
    ];
    const icoFile = icoCandidates.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || '';
    const iconExpr = icoFile
      ? `(New-Object System.Drawing.Icon('${icoFile.replace(/'/g, "''")}'))`
      : '[System.Drawing.SystemIcons]::Information';
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      'Add-Type -AssemblyName System.Drawing;',
      '$n = New-Object System.Windows.Forms.NotifyIcon;',
      `$n.Icon = ${iconExpr};`,
      '$n.Visible = $true;',
      `$n.ShowBalloonTip(4000, '${safeTitle}', '${safeMsg}', [System.Windows.Forms.ToolTipIcon]::Info);`,
      'Start-Sleep -Milliseconds 1200;',
      '$n.Dispose();',
    ].join(' ');
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], {
        env: windowsPowerShellEnv(),
        windowsHide: true,
        stdio: 'ignore',
      });
      child.on('error', () => resolve({ ok: false }));
      child.on('exit', (code) => resolve({ ok: code === 0 }));
      child.unref?.();
    } catch {
      resolve({ ok: false });
    }
  });
}

function createNotificationService({ dataDir, fetchImpl = null, toastImpl = null, log = null } = {}) {
  const cfgPath = dataDir ? path.join(dataDir, 'notifications.json') : '';
  const request = fetchImpl || globalThis.fetch;
  const systemToast = toastImpl || sendWindowsToast;

  let config = { ...DEFAULT_CONFIG };
  if (cfgPath && fs.existsSync(cfgPath)) {
    try {
      config = sanitizeConfig(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
    } catch { /* use defaults */ }
  }

  const queue = [];
  let draining = false;
  let closed = false;
  let sending = null;
  let lastSentAt = 0;
  let sentCount = 0;
  let failedCount = 0;

  function getConfig() {
    return { ...config };
  }

  function saveConfig(patch = {}) {
    config = sanitizeConfig({ ...config, ...(patch || {}) });
    if (cfgPath) {
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify(config, null, 2), 'utf8');
    }
    return getConfig();
  }

  async function dispatchItem(item) {
    const cfg = item.forceConfig ? sanitizeConfig({ ...config, ...item.forceConfig }) : config;
    const title = String(item.title || 'MeoAssistant').trim();
    const message = String(item.message || '').trim();
    const imageBase64 = String(item.imageBase64 || '').replace(/^data:image\/[a-z]+;base64,/i, '');
    const results = [];
    const httpFetch = request && ((url, opts) => request(url, { ...opts, signal: AbortSignal.any([item.controller.signal, AbortSignal.timeout(10000)]) }));

    const runChannel = async (name, fn) => {
      item.controller.signal.throwIfAborted();
      try {
        const res = await fn();
        results.push({ channel: name, ok: true, detail: res });
      } catch (e) {
        results.push({ channel: name, ok: false, error: e.message || String(e) });
        log?.(`通知渠道 ${name} 发送失败: ${e.message || e}`);
      }
    };

    if (cfg.system_toast && item.systemToast !== false) {
      await runChannel('system_toast', () => systemToast(title, message));
    }

    if (typeof httpFetch === 'function') {
      if (cfg.webhook_url) {
        await runChannel('webhook', async () => {
          const r = await httpFetch(cfg.webhook_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title,
              message,
              level: item.level || 'info',
              ts: item.ts || Date.now(),
              hasImage: Boolean(imageBase64),
              imageBase64: imageBase64 || undefined,
            }),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.status;
        });
      }

      if (cfg.discord_webhook) {
        await runChannel('discord', async () => {
          const r = await httpFetch(cfg.discord_webhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: `**${title}**\n${message}` }),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.status;
        });
      }

      if (cfg.wecom_webhook) {
        await runChannel('wecom', async () => {
          const r = await httpFetch(cfg.wecom_webhook, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ msgtype: 'markdown', markdown: { content: `### ${title}\n${message}` } }),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.status;
        });
      }

      if (cfg.bark_url) {
        await runChannel('bark', async () => {
          const base = cfg.bark_url.replace(/\/+$/, '');
          const r = await httpFetch(`${base}/${encodeURIComponent(title)}/${encodeURIComponent(message)}`, { method: 'GET' });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.status;
        });
      }

      if (cfg.telegram_bot_token && cfg.telegram_chat_id) {
        await runChannel('telegram', async () => {
          const url = `https://api.telegram.org/bot${cfg.telegram_bot_token}/sendMessage`;
          const r = await httpFetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: cfg.telegram_chat_id, text: `${title}\n${message}` }),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.status;
        });
      }

      if (cfg.pushplus_token) {
        await runChannel('pushplus', async () => {
          const r = await httpFetch('https://www.pushplus.plus/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              token: cfg.pushplus_token,
              title,
              content: message,
              template: 'txt',
            }),
          });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return r.status;
        });
      }
    }

    const okAny = results.some((r) => r.ok);
    if (okAny) sentCount += 1;
    else if (results.length > 0) failedCount += 1;
    return { ok: okAny || results.length === 0, results };
  }

  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        const item = queue.shift();
        sending = item;
        const waitMs = Math.max(0, (config.min_interval_sec * 1000) - (Date.now() - lastSentAt));
        try {
          if (waitMs > 0 && !item.immediate) await delay(waitMs, undefined, { signal: item.controller.signal });
          item.controller.signal.throwIfAborted();
          const result = await dispatchItem(item);
          lastSentAt = Date.now();
          item.resolve(result);
        } catch (error) {
          failedCount++;
          item.resolve({ ok: false, error: error?.message || String(error), results: [] });
        } finally {
          sending = null;
        }
      }
    } finally {
      draining = false;
    }
  }

  function send(title, message, opts = {}) {
    const o = opts && typeof opts === 'object' ? opts : {};
    if (closed || o.signal?.aborted) return Promise.resolve({ ok: false, error: '通知已取消', results: [] });
    if (!o.force && !config.enabled) {
      return Promise.resolve({ ok: true, skipped: true, reason: 'notifications_disabled', results: [] });
    }
    return new Promise((resolve) => {
      if (queue.length >= 50) {
        failedCount++;
        queue.shift().resolve({ ok: false, error: '通知队列已满', results: [] });
      }
      const controller = new AbortController();
      const item = {
        title,
        message,
        level: o.level || 'info',
        imageBase64: o.imageBase64 || '',
        systemToast: o.systemToast,
        immediate: Boolean(o.immediate),
        forceConfig: o.force ? (o.configOverride || null) : null,
        ts: Date.now(),
        controller,
        resolve(result) { item.off?.(); resolve(result); },
      };
      item.off = o.signal?.onAbort?.(() => {
        controller.abort();
        const index = queue.indexOf(item);
        if (index >= 0) queue.splice(index, 1);
        item.resolve({ ok: false, error: '通知已取消', results: [] });
      });
      if (!controller.signal.aborted) queue.push(item);
      void drainQueue();
    });
  }

  return {
    getConfig,
    saveConfig,
    send,
    shutdown() {
      closed = true;
      sending?.controller.abort();
      for (const item of queue.splice(0)) item.resolve({ ok: false, error: '服务已关闭', results: [] });
    },
    getStats: () => ({ queued: queue.length, sentCount, failedCount, enabled: config.enabled }),
  };
}

module.exports = { createNotificationService, DEFAULT_CONFIG, sanitizeConfig };
