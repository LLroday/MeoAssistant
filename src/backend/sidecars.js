'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { nowIso, newId } = require('../shared/util');
const {
  VALID_HOOK_METHOD_SET,
  sanitizeHeaders,
  deriveBaseUrl,
  resolveSidecarUrl,
  buildRunEndHookDescriptor,
} = require('../shared/sidecar-contract');

const MAX_LOG_LINES = 200;

function normalizeId(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
  return s || newId('sidecar');
}

function sanitizeEnv(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const kk = String(k || '').trim();
    if (!kk) continue;
    out[kk] = String(v ?? '');
  }
  return out;
}

function sanitizeConfig(raw, existing = null) {
  const ts = nowIso();
  const rawEndMethod = String(raw?.on_run_end_method ?? existing?.on_run_end_method ?? 'POST').trim().toUpperCase() || 'POST';
  return {
    id: normalizeId(raw?.id || existing?.id || ''),
    name: String(raw?.name || existing?.name || '本地服务').trim() || '本地服务',
    project: String(raw?.project ?? existing?.project ?? '').trim(),
    description: String(raw?.description ?? existing?.description ?? '').trim(),
    command: String(raw?.command ?? existing?.command ?? '').trim(),
    cwd: String(raw?.cwd ?? existing?.cwd ?? '').trim(),
    env: sanitizeEnv(raw?.env !== undefined ? raw.env : existing?.env),
    base_url: String(raw?.base_url ?? existing?.base_url ?? '').trim(),
    health_url: String(raw?.health_url ?? existing?.health_url ?? '').trim(),
    health_method: String(raw?.health_method ?? existing?.health_method ?? 'GET').trim().toUpperCase() || 'GET',
    health_headers: sanitizeHeaders(raw?.health_headers !== undefined ? raw.health_headers : existing?.health_headers),
    health_timeout_ms: Math.max(300, Math.min(30000, Number(raw?.health_timeout_ms ?? existing?.health_timeout_ms ?? 3000) || 3000)),
    startup_timeout_ms: Math.max(1000, Math.min(120000, Number(raw?.startup_timeout_ms ?? existing?.startup_timeout_ms ?? 15000) || 15000)),
    on_run_end_url: String(raw?.on_run_end_url ?? existing?.on_run_end_url ?? '').trim(),
    on_run_end_method: VALID_HOOK_METHOD_SET.has(rawEndMethod) ? rawEndMethod : 'POST',
    on_run_end_timeout_ms: Math.max(200, Math.min(10000, Number(raw?.on_run_end_timeout_ms ?? existing?.on_run_end_timeout_ms ?? 2000) || 2000)),
    stop_on_exit: raw?.stop_on_exit !== undefined ? Boolean(raw.stop_on_exit) : (existing?.stop_on_exit !== false),
    created_at: existing?.created_at || ts,
    updated_at: ts,
  };
}

function killProcessTree(child) {
  if (!child) return Promise.resolve();
  const pid = child.pid;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    const timer = setTimeout(finish, 2500);
    timer.unref?.();
    if (process.platform === 'win32' && pid) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 2000 }, () => {
        try { child.kill(); } catch { /* ignore */ }
        clearTimeout(timer);
        finish();
      });
    } else {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      setTimeout(() => {
        try { if (!child.killed) child.kill('SIGKILL'); } catch { /* ignore */ }
        clearTimeout(timer);
        finish();
      }, 300);
    }
  });
}

function createSidecarStore({ dataDir, broadcast = null } = {}) {
  const DATA_DIR = path.resolve(dataDir);
  const FILE = path.join(DATA_DIR, 'sidecars.json');
  const configs = new Map();
  const runtime = new Map(); // id -> { child, pid, status, started_at, last_exit_code, last_error, last_health_ok, last_health_at, logs }

  function ensureRuntime(id) {
    if (!runtime.has(id)) {
      runtime.set(id, {
        child: null,
        pid: 0,
        status: 'stopped',
        started_at: null,
        last_exit_code: null,
        last_error: '',
        last_health_ok: null,
        last_health_at: null,
        logs: [],
      });
    }
    return runtime.get(id);
  }

  function appendLog(id, stream, text) {
    const rt = ensureRuntime(id);
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    for (const line of lines) {
      if (!line.trim()) continue;
      rt.logs.push({ ts, stream, line: line.slice(0, 1000) });
      if (rt.logs.length > MAX_LOG_LINES) rt.logs.shift();
    }
  }

  function loadDisk() {
    configs.clear();
    if (!fs.existsSync(FILE)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      const arr = Array.isArray(parsed?.sidecars) ? parsed.sidecars : (Array.isArray(parsed) ? parsed : []);
      for (const item of arr) {
        if (!item || !item.id) continue;
        const cfg = sanitizeConfig(item, item);
        configs.set(cfg.id, cfg);
      }
    } catch { /* ignore corrupt file */ }
  }

  function saveDisk() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${FILE}.tmp`;
    const payload = { version: 1, sidecars: [...configs.values()] };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
  }

  function notify() {
    try {
      broadcast?.({ type: 'sidecars_updated', sidecars: list() });
    } catch { /* ignore */ }
  }

  function publicView(cfg) {
    const rt = ensureRuntime(cfg.id);
    return {
      ...cfg,
      url: deriveBaseUrl(cfg),
      runtime: {
        status: rt.status,
        pid: rt.pid || 0,
        managed: Boolean(rt.child && !rt.child.killed),
        started_at: rt.started_at,
        last_exit_code: rt.last_exit_code,
        last_error: rt.last_error || '',
        last_health_ok: rt.last_health_ok,
        last_health_at: rt.last_health_at,
        log_count: rt.logs.length,
      },
    };
  }

  function list(project = '') {
    const p = String(project || '').trim();
    const out = [];
    for (const cfg of configs.values()) {
      if (p && cfg.project && cfg.project !== p) continue;
      out.push(publicView(cfg));
    }
    out.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh-CN'));
    return out;
  }

  function get(id) {
    const key = String(id || '').trim();
    const cfg = configs.get(key);
    return cfg ? publicView(cfg) : null;
  }

  function save(spec) {
    if (!spec || typeof spec !== 'object') throw new Error('无效的 Sidecar 配置');
    const existing = spec.id ? configs.get(String(spec.id).trim()) : null;
    const cfg = sanitizeConfig(spec, existing);
    configs.set(cfg.id, cfg);
    saveDisk();
    notify();
    return publicView(cfg);
  }

  async function remove(id) {
    const key = String(id || '').trim();
    if (!configs.has(key)) return false;
    await stop(key).catch(() => {});
    configs.delete(key);
    runtime.delete(key);
    saveDisk();
    notify();
    return true;
  }

  function resolveSpec(idOrSpec, overrides = null) {
    let base = null;
    if (typeof idOrSpec === 'string') {
      base = configs.get(idOrSpec.trim()) || null;
      if (!base) throw new Error(`找不到本地服务配置: ${idOrSpec}`);
    } else if (idOrSpec && typeof idOrSpec === 'object') {
      const existing = idOrSpec.id ? configs.get(String(idOrSpec.id).trim()) : null;
      base = sanitizeConfig(idOrSpec, existing);
    } else {
      throw new Error('缺少本地服务 ID 或配置');
    }
    if (overrides && typeof overrides === 'object') {
      return sanitizeConfig({ ...base, ...overrides, id: base.id }, base);
    }
    return base;
  }

  async function checkHealth(idOrSpec, overrides = null) {
    const spec = resolveSpec(idOrSpec, overrides);
    const rt = ensureRuntime(spec.id);
    const t0 = Date.now();
    if (!spec.health_url) {
      const alive = Boolean(rt.child && !rt.child.killed && rt.status === 'running');
      rt.last_health_ok = alive;
      rt.last_health_at = Date.now();
      return { ok: alive, status: 0, latency_ms: 0, managed: alive, error: alive ? '' : '未配置健康检查地址且托管进程未运行' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), spec.health_timeout_ms);
    try {
      const resp = await fetch(spec.health_url, {
        method: spec.health_method || 'GET',
        headers: spec.health_headers || {},
        signal: controller.signal,
      });
      const ok = resp.status >= 200 && resp.status < 400;
      rt.last_health_ok = ok;
      rt.last_health_at = Date.now();
      return {
        ok,
        status: resp.status,
        latency_ms: Date.now() - t0,
        managed: Boolean(rt.child && !rt.child.killed),
        error: ok ? '' : `HTTP ${resp.status}`,
      };
    } catch (e) {
      rt.last_health_ok = false;
      rt.last_health_at = Date.now();
      return {
        ok: false,
        status: 0,
        latency_ms: Date.now() - t0,
        managed: Boolean(rt.child && !rt.child.killed),
        error: e?.name === 'AbortError' ? '健康检查超时' : (e?.message || String(e)),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function start(idOrSpec, overrides = null) {
    const spec = resolveSpec(idOrSpec, overrides);
    const rt = ensureRuntime(spec.id);
    const baseUrl = deriveBaseUrl(spec);

    if (rt.child && !rt.child.killed) {
      const health = await checkHealth(spec);
      return {
        ok: true,
        already_running: true,
        url: baseUrl,
        health_url: spec.health_url || '',
        on_run_end_url: spec.on_run_end_url || '',
        pid: rt.pid,
        status: rt.status,
        health,
      };
    }

    if (!spec.command) {
      const health = await checkHealth(spec);
      if (health.ok) {
        return {
          ok: true,
          already_running: true,
          external: true,
          url: baseUrl,
          health_url: spec.health_url || '',
          on_run_end_url: spec.on_run_end_url || '',
          pid: 0,
          status: 'external',
          health,
        };
      }
      throw new Error(`本地服务「${spec.name}」未运行，且未配置启动命令`);
    }

    rt.status = 'starting';
    rt.last_error = '';
    rt.last_exit_code = null;
    rt.started_at = Date.now();
    appendLog(spec.id, 'system', `启动命令: ${spec.command}`);
    notify();

    let child;
    try {
      child = spawn(spec.command, {
        shell: true,
        cwd: spec.cwd || undefined,
        env: { ...process.env, ...(spec.env || {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      rt.status = 'error';
      rt.last_error = e.message || String(e);
      appendLog(spec.id, 'stderr', rt.last_error);
      notify();
      throw e;
    }

    rt.child = child;
    rt.pid = child.pid || 0;
    rt.status = 'running';

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => appendLog(spec.id, 'stdout', chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => appendLog(spec.id, 'stderr', chunk));
    child.on('error', (err) => {
      if (rt.child === child) {
        rt.status = 'error';
        rt.last_error = err.message || String(err);
        rt.child = null;
        rt.pid = 0;
        appendLog(spec.id, 'stderr', `进程错误: ${rt.last_error}`);
        notify();
      }
    });
    child.on('exit', (code, signal) => {
      if (rt.child === child) {
        rt.last_exit_code = code;
        rt.child = null;
        rt.pid = 0;
        rt.status = code === 0 || signal ? 'stopped' : 'error';
        if (code && code !== 0) rt.last_error = `进程异常退出 (exit=${code})`;
        appendLog(spec.id, 'system', `进程退出 code=${code ?? 'null'} signal=${signal || ''}`);
        notify();
      }
    });

    if (!spec.health_url) {
      await new Promise((r) => setTimeout(r, 200));
      const alive = Boolean(rt.child && !rt.child.killed);
      notify();
      return {
        ok: alive,
        url: baseUrl,
        health_url: '',
        on_run_end_url: spec.on_run_end_url || '',
        pid: rt.pid,
        status: rt.status,
        health: { ok: alive, status: 0, latency_ms: 0 },
        error: alive ? '' : (rt.last_error || '进程启动后立即退出'),
      };
    }

    const deadline = Date.now() + spec.startup_timeout_ms;
    let lastHealth = { ok: false, error: '等待就绪超时' };
    while (Date.now() < deadline) {
      if (!rt.child || rt.child.killed) {
        lastHealth = { ok: false, error: rt.last_error || '进程已提前退出' };
        break;
      }
      lastHealth = await checkHealth(spec);
      if (lastHealth.ok) {
        notify();
        return {
          ok: true,
          url: baseUrl,
          health_url: spec.health_url || '',
          on_run_end_url: spec.on_run_end_url || '',
          pid: rt.pid,
          status: 'running',
          health: lastHealth,
        };
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    notify();
    return {
      ok: false,
      url: baseUrl,
      health_url: spec.health_url || '',
      on_run_end_url: spec.on_run_end_url || '',
      pid: rt.pid,
      status: rt.status,
      health: lastHealth,
      error: lastHealth.error || '服务启动后健康检查未通过',
    };
  }

  async function ensure(idOrSpec, overrides = null) {
    const spec = resolveSpec(idOrSpec, overrides);
    const baseUrl = deriveBaseUrl(spec);
    if (spec.health_url) {
      const pre = await checkHealth(spec);
      if (pre.ok) {
        const rt = ensureRuntime(spec.id);
        return {
          ok: true,
          already_running: true,
          external: !(rt.child && !rt.child.killed),
          url: baseUrl,
          health_url: spec.health_url || '',
          on_run_end_url: spec.on_run_end_url || '',
          pid: rt.pid || 0,
          status: (rt.child && !rt.child.killed) ? 'running' : 'external',
          health: pre,
        };
      }
    }
    return start(spec);
  }

  function resolveRunEndHook(idOrSpec, hookSpec = null, { optional = false, overrides = null } = {}) {
    let spec;
    try {
      spec = resolveSpec(idOrSpec, overrides);
    } catch (e) {
      if (optional) return null;
      throw e;
    }
    return buildRunEndHookDescriptor(spec, hookSpec, { optional });
  }

  async function triggerRunEnd(hookDesc, meta = {}) {
    if (!hookDesc || !hookDesc.url) return { ok: false, status: 0, latency_ms: 0, error: '缺少结束清理回调描述' };
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, Math.min(10000, Number(hookDesc.timeoutMs) || 2000)));
    try {
      const method = String(hookDesc.method || 'POST').toUpperCase();
      const headers = { ...(hookDesc.headers || {}) };
      const init = { method, headers, signal: controller.signal };
      const allowsBody = !['GET', 'HEAD'].includes(method);
      if (allowsBody && hookDesc.body !== null) {
        const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
        if (hookDesc.hasBody) {
          if (hookDesc.body !== undefined && typeof hookDesc.body === 'object') {
            init.body = JSON.stringify(hookDesc.body);
            if (!hasContentType) headers['Content-Type'] = 'application/json';
          } else if (hookDesc.body !== undefined) {
            init.body = String(hookDesc.body);
          }
        } else {
          init.body = JSON.stringify({
            event: 'run_end',
            sidecar_id: hookDesc.sidecarId || '',
            run_id: String(meta.runId || ''),
            flow_id: String(meta.flowId || ''),
            reason: String(meta.reason || 'finished'),
            status: String(meta.status || ''),
          });
          if (!hasContentType) headers['Content-Type'] = 'application/json';
        }
      }
      const resp = await fetch(hookDesc.url, init);
      const ok = resp.status >= 200 && resp.status < 400;
      const latency = Date.now() - t0;
      if (hookDesc.sidecarId) {
        appendLog(hookDesc.sidecarId, 'system', `结束清理回调 ${method} ${hookDesc.url} -> HTTP ${resp.status} (${latency}ms, reason=${meta.reason || 'finished'})`);
      }
      return { ok, status: resp.status, latency_ms: latency, url: hookDesc.url, error: ok ? '' : `HTTP ${resp.status}` };
    } catch (e) {
      const latency = Date.now() - t0;
      const msg = e?.name === 'AbortError' ? '结束清理回调超时' : (e?.message || String(e));
      if (hookDesc.sidecarId) {
        appendLog(hookDesc.sidecarId, 'stderr', `结束清理回调失败 ${hookDesc.url}: ${msg}`);
      }
      return { ok: false, status: 0, latency_ms: latency, url: hookDesc.url, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }

  async function stop(id) {
    const key = String(id || '').trim();
    const rt = runtime.get(key);
    if (!rt || !rt.child) {
      if (rt) rt.status = 'stopped';
      notify();
      return { ok: true, stopped: false };
    }
    const child = rt.child;
    rt.child = null;
    rt.pid = 0;
    rt.status = 'stopped';
    appendLog(key, 'system', '正在停止托管服务…');
    await killProcessTree(child);
    notify();
    return { ok: true, stopped: true };
  }

  async function restart(id) {
    await stop(id);
    return start(id);
  }

  function logs(id, limit = 100) {
    const rt = runtime.get(String(id || '').trim());
    if (!rt) return [];
    const n = Math.max(1, Math.min(MAX_LOG_LINES, Number(limit) || 100));
    return rt.logs.slice(-n);
  }

  async function shutdown() {
    const tasks = [];
    for (const [id, rt] of runtime.entries()) {
      const cfg = configs.get(id);
      if (rt.child && (cfg?.stop_on_exit !== false)) {
        tasks.push(stop(id).catch(() => {}));
      }
    }
    await Promise.all(tasks);
  }

  loadDisk();

  return {
    FILE,
    reloadAfterImport: loadDisk,
    list,
    get,
    save,
    remove,
    checkHealth,
    start,
    ensure,
    stop,
    restart,
    logs,
    resolveRunEndHook,
    triggerRunEnd,
    shutdown,
  };
}

module.exports = { createSidecarStore, deriveBaseUrl, resolveSidecarUrl };
