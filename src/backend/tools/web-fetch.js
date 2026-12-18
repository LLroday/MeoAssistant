'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');

const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;

function isPrivateIp(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (!s) return true;
  if (s === '::1' || s === '::' || s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd')) return true;
  const v4 = s.startsWith('::ffff:') ? s.slice(7) : s;
  if (!net.isIPv4(v4)) return false;
  const parts = v4.split('.').map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function assertSafePublicUrl(rawUrl, { skipDns = false } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`URL 格式无效: ${rawUrl}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`仅允许 http/https 协议，已拦截: ${u.protocol}`);
  }
  const host = String(u.hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('URL 缺少主机名');
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    throw new Error(`禁止访问本机或内网域名: ${host}`);
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`禁止访问内网或回环 IP: ${host}`);
    return u;
  }
  if (!skipDns) {
    let addrs = [];
    try {
      addrs = await dns.lookup(host, { all: true });
    } catch (e) {
      throw new Error(`域名解析失败 (${host}): ${e.message || e}`);
    }
    if (!addrs.length) throw new Error(`无法解析域名: ${host}`);
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        throw new Error(`已拦截指向内网/回环地址的域名: ${host} -> ${a.address}`);
      }
    }
  }
  return u;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function htmlToReadableText(html) {
  const src = String(html || '');
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  let body = src
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lv, txt) => `\n${'#'.repeat(Number(lv))} ${txt}\n`)
    .replace(/<(p|div|section|article|tr|li|br|hr)[^>]*>/gi, '\n')
    .replace(/<\/(p|div|section|article|tr|li|table)>/gi, '\n')
    .replace(/<td[^>]*>/gi, ' | ')
    .replace(/<[^>]+>/g, '');

  body = decodeHtmlEntities(body)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { title, text: body };
}

async function safeWebFetch(rawUrl, { maxChars = 12000, timeoutMs = 15000, skipDns = false } = {}) {
  const limitChars = Math.max(500, Math.min(24000, Math.trunc(Number(maxChars) || 12000)));
  const timeout = Math.max(2000, Math.min(30000, Math.trunc(Number(timeoutMs) || 15000)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`网页抓取超时 (${timeout}ms)`)), timeout);
  if (timer.unref) timer.unref();

  try {
    let curUrl = (await assertSafePublicUrl(rawUrl, { skipDns })).toString();
    let res = null;

    for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
      res = await fetch(curUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) MeoAssistant-Reader/1.0',
          Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
        },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        if (hops === MAX_REDIRECTS) throw new Error('重定向次数过多');
        const nextResolved = new URL(res.headers.get('location'), curUrl).toString();
        curUrl = (await assertSafePublicUrl(nextResolved, { skipDns })).toString();
        continue;
      }
      break;
    }

    if (!res) throw new Error('未收到服务器响应');
    if (!res.ok) {
      return { ok: false, url: curUrl, status: res.status, error: `HTTP ${res.status}` };
    }

    const ctype = String(res.headers.get('content-type') || '').toLowerCase();
    if (ctype && !/(text\/|json|xml|javascript|xhtml)/.test(ctype)) {
      return { ok: false, url: curUrl, status: res.status, error: `不支持抓取二进制内容类型: ${ctype}` };
    }

    // Stream with hard byte ceiling
    const chunks = [];
    let totalBytes = 0;
    let truncatedBytes = false;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          if (totalBytes + value.byteLength > MAX_DOWNLOAD_BYTES) {
            chunks.push(value.subarray(0, MAX_DOWNLOAD_BYTES - totalBytes));
            totalBytes = MAX_DOWNLOAD_BYTES;
            truncatedBytes = true;
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(value);
          totalBytes += value.byteLength;
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    } else {
      const ab = await res.arrayBuffer();
      const buf = Buffer.from(ab);
      if (buf.length > MAX_DOWNLOAD_BYTES) {
        chunks.push(buf.subarray(0, MAX_DOWNLOAD_BYTES));
        totalBytes = MAX_DOWNLOAD_BYTES;
        truncatedBytes = true;
      } else {
        chunks.push(buf);
        totalBytes = buf.length;
      }
    }

    const rawText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    let title = '';
    let content = rawText;
    if (ctype.includes('html') || /<html[\s>]|<!doctype html/i.test(rawText.slice(0, 500))) {
      const parsed = htmlToReadableText(rawText);
      title = parsed.title;
      content = parsed.text;
    }

    const truncated = truncatedBytes || content.length > limitChars;
    return {
      ok: true,
      url: curUrl,
      status: res.status,
      content_type: ctype,
      title,
      char_count: content.length,
      truncated,
      content: content.slice(0, limitChars),
    };
  } catch (e) {
    return { ok: false, url: String(rawUrl || ''), error: e.message || String(e) };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  isPrivateIp,
  assertSafePublicUrl,
  htmlToReadableText,
  safeWebFetch,
};
