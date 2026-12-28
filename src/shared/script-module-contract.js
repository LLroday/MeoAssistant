'use strict';

/**
 * GAP-142: Pure contract & path sanitizer for sandboxed MeoScript modules (meo.require).
 * Shared layer — strictly zero I/O and zero engine/backend dependencies.
 */

const MAX_MODULE_BYTES = 512 * 1024; // 512 KiB per module
const MAX_CACHED_MODULES = 128;
const ALLOWED_EXTS = Object.freeze(['.js', '.json']);
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const DRIVE_RE = /^[a-zA-Z]:/;

function normalizePosixSegments(raw) {
  const parts = String(raw || '').replace(/\\/g, '/').split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null; // Escaped root sandbox
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out;
}

function validateModuleSpecifier(specifier, fromDir = '') {
  if (typeof specifier !== 'string') {
    return { ok: false, error: 'meo.require 模块路径必须是字符串' };
  }
  const raw = specifier.trim();
  if (!raw) return { ok: false, error: 'meo.require 模块路径不能为空' };
  if (raw.includes('\0')) return { ok: false, error: 'meo.require 模块路径包含非法空字节' };
  if (SCHEME_RE.test(raw) || DRIVE_RE.test(raw)) {
    return { ok: false, error: `meo.require 禁止加载系统协议或绝对盘符路径：${raw}` };
  }
  if (raw.startsWith('/') || raw.startsWith('\\')) {
    return { ok: false, error: `meo.require 仅支持相对于 scripts/ 的模块路径，禁止绝对路径：${raw}` };
  }

  let normalized = raw.replace(/\\/g, '/');
  let basePrefix = '';

  if (normalized.startsWith('./') || normalized.startsWith('../')) {
    basePrefix = String(fromDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  } else {
    if (normalized.toLowerCase().startsWith('user-data/')) {
      normalized = normalized.slice('user-data/'.length);
    }
    if (normalized.toLowerCase().startsWith('scripts/')) {
      normalized = normalized.slice('scripts/'.length);
    }
  }

  const combined = basePrefix ? `${basePrefix}/${normalized}` : normalized;
  const segs = normalizePosixSegments(combined);
  if (!segs || segs.length === 0) {
    return { ok: false, error: `meo.require 禁止越界跳出 scripts/ 目录：${raw}` };
  }

  const joined = segs.join('/');
  const last = segs[segs.length - 1];
  const dot = last.lastIndexOf('.');
  if (dot > 0) {
    const ext = last.slice(dot).toLowerCase();
    if (!ALLOWED_EXTS.includes(ext)) {
      return { ok: false, error: `meo.require 仅支持 .js / .json 模块，不支持「${ext}」` };
    }
  }
  return { ok: true, relPath: joined, segments: segs };
}

function resolveModuleCandidates(specifier, fromDir = '') {
  const checked = validateModuleSpecifier(specifier, fromDir);
  if (!checked.ok) return checked;
  const rel = checked.relPath;
  const last = checked.segments[checked.segments.length - 1];
  const hasKnownExt = ALLOWED_EXTS.some((ext) => last.toLowerCase().endsWith(ext));
  const candidates = hasKnownExt
    ? [`scripts/${rel}`]
    : [`scripts/${rel}.js`, `scripts/${rel}.json`, `scripts/${rel}/index.js`, `scripts/${rel}/index.json`];
  return { ok: true, relPath: rel, candidates };
}

function dirOfScriptModule(canonicalPath) {
  const clean = String(canonicalPath || '').replace(/\\/g, '/').replace(/^scripts\//i, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(0, idx) : '';
}

module.exports = {
  MAX_MODULE_BYTES,
  MAX_CACHED_MODULES,
  ALLOWED_EXTS,
  validateModuleSpecifier,
  resolveModuleCandidates,
  dirOfScriptModule,
};
