'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, detail) {
  sendJson(res, status, { detail: String(detail || '操作失败') });
}

async function readJsonBody(req, limitBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      const err = new Error('请求体过大');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('JSON 格式错误');
    err.status = 400;
    throw err;
  }
}

async function serveFile(res, filePath, contentType = '', extraHeaders = {}) {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return false;
    const ext = path.extname(filePath).toLowerCase();
    const mime = contentType || STATIC_MIME[ext] || 'application/octet-stream';
    const data = await fsp.readFile(filePath);
    const headers = { 'Content-Type': mime, ...extraHeaders };
    if (!headers['Cache-Control']) {
      if (ext === '.html' || mime.startsWith('text/html')) {
        headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
      } else {
        headers['Cache-Control'] = 'no-cache';
      }
    }
    res.writeHead(200, headers);
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

function safeJoin(baseDir, relPath) {
  const decoded = decodeURIComponent(String(relPath || '')).replace(/^\/+/, '');
  const resolved = path.resolve(baseDir, decoded);
  const root = path.resolve(baseDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

module.exports = {
  STATIC_MIME,
  sendJson,
  sendError,
  readJsonBody,
  serveFile,
  safeJoin,
};
