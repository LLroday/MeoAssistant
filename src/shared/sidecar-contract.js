'use strict';

const VALID_HOOK_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_HOOK_METHOD_SET = new Set(VALID_HOOK_METHODS);

function sanitizeHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const kk = String(k || '').trim();
    if (!kk) continue;
    out[kk] = String(v ?? '');
  }
  return out;
}

function deriveBaseUrl(spec) {
  const explicit = String(spec?.base_url || '').trim().replace(/\/+$/, '');
  if (explicit) return explicit;
  const health = String(spec?.health_url || '').trim();
  if (!health) return '';
  try {
    const parsed = new URL(health);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch { /* ignore malformed health_url */ }
  return '';
}

function resolveSidecarUrl(spec, targetUrlOrPath = '') {
  const raw = String(targetUrlOrPath || '').trim();
  if (!raw) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    let parsed;
    try { parsed = new URL(raw); }
    catch { throw new Error(`无效的本地服务回调地址：${raw}`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`本地服务回调仅支持 http/https 协议，已拦截：${parsed.protocol}`);
    }
    return parsed.toString();
  }
  const base = deriveBaseUrl(spec);
  if (!base) {
    throw new Error(`本地服务「${spec?.name || spec?.id || 'unknown'}」未配置 base_url 或有效的 health_url，无法解析相对路径：${raw}`);
  }
  let baseParsed;
  try { baseParsed = new URL(base); }
  catch { throw new Error(`本地服务 base_url 无效：${base}`); }
  if (baseParsed.protocol !== 'http:' && baseParsed.protocol !== 'https:') {
    throw new Error(`本地服务 base_url 仅支持 http/https 协议：${base}`);
  }
  const rel = raw.startsWith('/') ? raw : `/${raw}`;
  return new URL(rel, `${base}/`).toString();
}

function buildRunEndHookDescriptor(spec, hookSpec = null, { optional = false } = {}) {
  const obj = (hookSpec && typeof hookSpec === 'object' && !Array.isArray(hookSpec)) ? hookSpec : null;
  const rawTarget = typeof hookSpec === 'string'
    ? hookSpec.trim()
    : (obj ? String(obj.url || obj.path || spec?.on_run_end_url || '').trim() : String(spec?.on_run_end_url || '').trim());
  if (!rawTarget) {
    if (optional) return null;
    throw new Error(`本地服务「${spec?.name || spec?.id || ''}」未配置 on_run_end_url，且未传入回调路径或地址`);
  }
  const url = resolveSidecarUrl(spec, rawTarget);
  const method = String((obj && obj.method) || spec?.on_run_end_method || 'POST').trim().toUpperCase();
  if (!VALID_HOOK_METHOD_SET.has(method)) {
    throw new Error(`不支持的结束清理 HTTP 方法：${method}`);
  }
  const timeoutRaw = Number(obj && (obj.timeoutMs ?? (obj.timeout !== undefined ? Number(obj.timeout) * 1000 : undefined)));
  const timeoutMs = Math.max(
    50,
    Math.min(10000, Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : (Number(spec?.on_run_end_timeout_ms) || 2000)),
  );
  const headers = sanitizeHeaders(obj ? obj.headers : null);
  const hasBody = Boolean(obj && Object.prototype.hasOwnProperty.call(obj, 'body'));
  const sidecarId = String(spec?.id || '');
  return {
    key: `${sidecarId || 'sidecar'}::${method}::${url}`,
    sidecarId,
    name: String(spec?.name || sidecarId || 'sidecar'),
    url,
    method,
    headers,
    hasBody,
    body: hasBody ? obj.body : undefined,
    timeoutMs,
  };
}

module.exports = {
  VALID_HOOK_METHODS,
  VALID_HOOK_METHOD_SET,
  sanitizeHeaders,
  deriveBaseUrl,
  resolveSidecarUrl,
  buildRunEndHookDescriptor,
};
