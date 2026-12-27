'use strict';

const { exec, spawn } = require('node:child_process');
const { NodeError, Result, ok, isStopError } = require('../primitives');
const { num, integer, boolean, text, parseRegion, safeName, extractJson } = require('../../shared/util');
const { findText: matchText, extractNumber } = require('../ocr');
const {
  regionOf, regionToStr, fmtImageResult, coordsOf,
  focusIfNeeded, requireAsset, captureOrThrow, tryCapture, ocrCapture, evalVerify,
} = require('./common');

const HANDLERS = {};

/* ───────────────────────── 文件与网络 ───────────────────────── */

HANDLERS['system.http'] = async (ctx, node, p, inputs) => {
  const rawUrl = text(inputs.url !== null && inputs.url !== undefined && inputs.url !== '' ? inputs.url : p.url).trim();
  const url = ctx.render(rawUrl).trim();
  if (!url) throw new NodeError('URL 不能为空');
  const method = text(p.method, 'GET').toUpperCase();
  const hasInputBody = inputs.body !== null && inputs.body !== undefined && inputs.body !== '';
  const rawBody = hasInputBody ? inputs.body : p.body;
  const body = (rawBody && typeof rawBody === 'object')
    ? JSON.stringify(rawBody)
    : ctx.render(text(rawBody));
  const silent = boolean(p.silent, false);
  let headers = {};
  try {
    const parsed = JSON.parse(ctx.render(text(p.headers, '{}') || '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) headers = parsed;
  } catch { headers = {}; }
  if (ctx.dryRun) return ok('then', { status: 200, body: '', json: null, error: '' });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(50, Math.round(Math.max(0.05, num(p.timeout, 15)) * 1000)));
  try {
    const init = { method, headers, signal: controller.signal, redirect: 'follow' };
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      init.body = body;
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        init.headers = { ...headers, 'Content-Type': 'application/json' };
      }
    }
    const resp = await fetch(url, init);
    const maxBytes = Math.max(1024, Math.min(5 * 1024 * 1024, integer(p.maxBytes, 512 * 1024)));
    const buf = Buffer.from(await resp.arrayBuffer());
    const respBody = (buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf).toString('utf8');
    let parsed = null;
    try { parsed = JSON.parse(respBody); } catch { parsed = null; }
    ctx.log(`HTTP ${method} ${url} -> ${resp.status}`, silent ? 'debug' : 'info', node.id);
    return ok(resp.status < 400 ? 'then' : 'failed', { status: resp.status, body: respBody, json: parsed, error: '' });
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.log(`HTTP 请求失败: ${e.message}`, 'error', node.id);
    return ok('failed', { status: 0, body: '', json: null, error: e.message });
  } finally {
    clearTimeout(timer);
  }
};

HANDLERS['system.run_program'] = async (ctx, node, p, inputs) => {
  const cmd = text(p.command).trim();
  if (!cmd) throw new NodeError('命令行不能为空');
  if (ctx.dryRun) return ok('then', { exitCode: 0, stdout: '', stderr: '' });
  const cwd = text(p.cwd).trim() || undefined;
  const wait = boolean(p.wait);
  const timeoutSec = Math.max(1, num(p.timeout, 30));
  try {
    if (typeof ctx.host.runProgram === 'function') {
      const res = await ctx.host.runProgram({ command: cmd, cwd, wait, timeout: timeoutSec });
      return ok(res?.ok === false ? 'failed' : 'then', {
        exitCode: Number(res?.exitCode ?? (res?.ok === false ? -1 : 0)),
        stdout: String(res?.stdout || '').slice(-10000),
        stderr: String(res?.stderr || '').slice(-5000),
      });
    }
    if (!wait) {
      const child = spawn(cmd, { shell: true, cwd, detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return ok('then', { exitCode: 0, stdout: '', stderr: '' });
    }
    const timeout = timeoutSec * 1000;
    const out = await new Promise((resolve) => {
      exec(cmd, { cwd, timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
        resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
    return ok(out.err ? 'failed' : 'then', {
      exitCode: out.err && typeof out.err.code === 'number' ? out.err.code : (out.err ? -1 : 0),
      stdout: out.stdout.slice(-10000), stderr: out.stderr.slice(-5000),
    });
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.log(`运行程序失败: ${e.message}`, 'error', node.id);
    return ok('failed', { exitCode: -1, stdout: '', stderr: e.message });
  }
};

HANDLERS['system.notify'] = async (ctx, node, p) => {
  const message = ctx.render(text(p.message, '任务完成'));
  ctx.log(message, text(p.level, 'success'), node.id);
  if (!ctx.dryRun && boolean(p.beep)) {
    try { await ctx.host.beep(); } catch (e) { if (isStopError(e)) throw e; ctx.log(e.message, 'warn', node.id); }
  }
  return ok('then');
};

HANDLERS['system.clipboard_set'] = async (ctx, node, p, inputs) => {
  const raw = inputs.text !== null && inputs.text !== undefined && inputs.text !== '' ? inputs.text : p.text;
  if (!ctx.dryRun) await ctx.host.setClipboard(ctx.render(text(raw)));
  return ok('then');
};

HANDLERS['system.clipboard_get'] = async (ctx) => (
  new Result(null, { text: ctx.dryRun ? '' : await ctx.host.getClipboard() })
);

HANDLERS['system.schedule_run'] = async (ctx, node, p, inputs) => {
  require('../../shared/auto-task-contract').conflictSettings(p);
  const enabledRaw = inputs.enabled !== undefined && inputs.enabled !== null ? inputs.enabled : true;
  if (!boolean(enabledRaw, true)) {
    ctx.log('定时再运行开关未开启，跳过建立定时任务', 'info', node.id);
    return ok('skipped', { scheduleId: '', runAtMs: 0, runAtText: '', delaySeconds: 0 });
  }
  const now = Date.now();
  const bufferSec = Math.max(0, num(p.bufferSeconds, 15));
  const minDelaySec = Math.max(5, num(p.minDelaySeconds, 30));
  let targetMs = num(inputs.runAtMs, 0);
  if (targetMs > now) {
    targetMs += bufferSec * 1000;
  } else {
    const delaySec = num(inputs.delaySeconds, 0) > 0 ? num(inputs.delaySeconds, 0) : num(p.delaySeconds, 0);
    if (delaySec <= 0) {
      ctx.log('未获取到有效的延迟秒数或完成时间戳，跳过建立定时任务', 'info', node.id);
      return ok('skipped', { scheduleId: '', runAtMs: 0, runAtText: '', delaySeconds: 0 });
    }
    targetMs = now + (delaySec + bufferSec) * 1000;
  }
  if (targetMs < now + minDelaySec * 1000) {
    targetMs = now + minDelaySec * 1000;
  }
  const finalDelaySec = Math.max(1, Math.round((targetMs - now) / 1000));
  const runAtText = new Date(targetMs).toLocaleTimeString('zh-CN', { hour12: false });
  const reason = ctx.render(text(inputs.reason || p.reason, '生产队列完成自动复跑'));
  const flowId = text(p.flowId, '').trim();

  if (ctx.dryRun) {
    ctx.log(`[试运行] 将建立定时任务：约 ${finalDelaySec} 秒后（${runAtText}）自动运行 — ${reason}`, 'info', node.id);
    return ok('scheduled', { scheduleId: 'dry_run', runAtMs: Math.round(targetMs), runAtText, delaySeconds: finalDelaySec });
  }
  if (typeof ctx.host.scheduleRun !== 'function') {
    ctx.log('当前运行宿主不支持定时任务调度', 'error', node.id);
    return ok('failed', { scheduleId: '', runAtMs: 0, runAtText: '', delaySeconds: 0 });
  }
  try {
    const res = await ctx.host.scheduleRun({
      flowId,
      runAt: Math.round(targetMs),
      minDelaySeconds: minDelaySec,
      replaceExisting: boolean(p.replaceExisting, true),
      conflict_policy: p.conflict_policy, wait_limit_sec: p.wait_limit_sec,
      reason,
    });
    ctx.log(`⏰ 已建立定时再生产任务：将于 ${runAtText}（约 ${Math.round(finalDelaySec / 60)} 分钟 / ${finalDelaySec} 秒后）自动运行 — ${reason}`, 'success', node.id);
    return ok('scheduled', {
      scheduleId: res?.id || '',
      runAtMs: res?.run_at || Math.round(targetMs),
      runAtText,
      delaySeconds: res?.delay_sec || finalDelaySec,
    });
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.log(`建立定时任务失败：${e.message || e}`, 'error', node.id);
    return ok('failed', { scheduleId: '', runAtMs: 0, runAtText: '', delaySeconds: 0 });
  }
};

HANDLERS['system.sidecar'] = async (ctx, node, p, inputs) => {
  const id = ctx.render(text(inputs.sidecarId || p.sidecarId)).trim();
  const action = text(p.action, 'ensure').trim().toLowerCase();
  if (!id) throw new NodeError('服务 ID 不能为空');
  if (ctx.dryRun) return ok('then', { ok: true, status: 'dry_run', url: '', pid: 0, health: { ok: true }, error: '' });
  const sc = ctx.host.sidecar;
  if (!sc) return ok('failed', { ok: false, status: 'unavailable', url: '', pid: 0, health: null, error: 'Sidecar 管理器未启用' });
  try {
    let res;
    if (action === 'health') res = await sc.health(id);
    else if (action === 'start') res = await sc.start(id);
    else if (action === 'stop') res = await sc.stop(id);
    else res = await sc.ensure(id);
    const success = Boolean(res?.ok);
    if (success && ['ensure', 'start', 'health'].includes(action) && typeof ctx.registerSidecarRunEnd === 'function') {
      await ctx.registerSidecarRunEnd(id, null, { optional: true });
    }
    const url = String(res?.url || sc.get?.(id)?.url || '');
    return ok(success ? 'then' : 'failed', {
      ok: success,
      status: String(res?.status || (success ? 'running' : 'error')),
      url,
      pid: Number(res?.pid || 0),
      health: res?.health || res || null,
      error: String(res?.error || ''),
    });
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.log(`Sidecar ${action}(${id}) 失败: ${e.message}`, 'error', node.id);
    return ok('failed', { ok: false, status: 'error', url: '', pid: 0, health: null, error: e.message || String(e) });
  }
};

HANDLERS['system.hud'] = async (ctx, node, p, inputs) => {
  if (ctx.dryRun) return ok('then');
  const action = text(p.action, 'show').trim().toLowerCase();
  if (action === 'hide') {
    if (typeof ctx.host.hudHide === 'function') await ctx.host.hudHide();
    return ok('then');
  }
  const raw = inputs.text !== undefined && inputs.text !== null && inputs.text !== '' ? inputs.text : p.text;
  const content = ctx.render(text(raw, ''));
  if (typeof ctx.host.hudUpdate === 'function') {
    await ctx.host.hudUpdate(content, {
      color: text(p.color, '#22c55e'),
      anchor: text(p.anchor, 'top-center'),
      ttlMs: integer(p.ttlMs, 6000),
    });
  }
  return ok('then');
};

module.exports = HANDLERS;
