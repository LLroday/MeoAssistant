#!/usr/bin/env node
'use strict';

/**
 * 妙妙助手官方零依赖 CLI（GAP-71）
 * 供未挂载 MCP 的命令行 Agent、CI/脚本与人工终端直接调用任意引擎工具，避免在 PowerShell 中手写多行引号转义。
 *
 * 用法示例：
 *   node bin/meo-cli.js list-tools
 *   node bin/meo-cli.js list_windows
 *   node bin/meo-cli.js explore_action '{"action":"capture","window_title":"...","grid_overlay":true}' --save-images ./shots
 *   node bin/meo-cli.js update_flow --file ./payload.json
 *   cat payload.json | node bin/meo-cli.js apply_ops --stdin
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TOOL_SCHEMAS } = require('../src/backend/tools');

const ROOT_DIR = path.resolve(__dirname, '..');

function printHelp() {
  const lines = [
    'MeoAssistant Official CLI (meo-cli)',
    '',
    'Usage:',
    '  node bin/meo-cli.js <tool_name> [json_args] [options]',
    '  node bin/meo-cli.js list-tools [--filter <keyword>]',
    '',
    'Options:',
    '  --file <path>          Read JSON tool arguments from a UTF-8 file',
    '  --stdin                Read JSON tool arguments from stdin',
    '  --save-images <dir>    Decode image_base64 / image fields to <dir> and replace with file paths',
    '  --api <url>            Override MeoAssistant API base URL (default: auto-discover .runtime-session.json)',
    '  --token <token>        Override API auth token',
    '  --data-dir <dir>       Override data directory for .runtime-session.json discovery',
    '  --timeout <ms>         HTTP timeout in milliseconds (default: 120000)',
    '  --pretty               Pretty-print JSON output',
    '  -h, --help             Show this help message',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function parseCliArgs(argv) {
  const opts = {
    help: false,
    tool: '',
    jsonArg: '',
    file: '',
    stdin: false,
    saveImages: '',
    api: process.env.MEO_ASSISTANT_API || '',
    token: process.env.MEO_API_TOKEN || '',
    dataDir: process.env.MEO_ASSISTANT_DATA || '',
    timeoutMs: 120000,
    pretty: false,
    filter: '',
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--stdin') opts.stdin = true;
    else if (a === '--pretty') opts.pretty = true;
    else if (a === '--file' && argv[i + 1]) { opts.file = argv[++i]; }
    else if (a === '--save-images' && argv[i + 1]) { opts.saveImages = argv[++i]; }
    else if (a === '--api' && argv[i + 1]) { opts.api = argv[++i]; }
    else if (a === '--token' && argv[i + 1]) { opts.token = argv[++i]; }
    else if (a === '--data-dir' && argv[i + 1]) { opts.dataDir = argv[++i]; }
    else if (a === '--timeout' && argv[i + 1]) { opts.timeoutMs = Math.max(1000, Number(argv[++i]) || 120000); }
    else if (a === '--filter' && argv[i + 1]) { opts.filter = argv[++i]; }
    else positional.push(a);
  }
  opts.tool = positional[0] || '';
  if (positional.length > 1) opts.jsonArg = positional.slice(1).join(' ');
  return opts;
}

function candidateSessionFiles(explicitDataDir) {
  if (explicitDataDir) {
    return [path.join(path.resolve(explicitDataDir), '.runtime-session.json')];
  }
  const files = [path.join(ROOT_DIR, 'data', '.runtime-session.json')];
  const appData = process.env.APPDATA || (process.platform === 'win32' ? path.join(os.homedir(), 'AppData', 'Roaming') : '');
  if (appData) {
    files.push(path.join(appData, '妙妙助手', 'data', '.runtime-session.json'));
    files.push(path.join(appData, 'meo-assistant', 'data', '.runtime-session.json'));
  }
  return files;
}

function resolveConnection(opts) {
  let best = null;
  let bestMtime = 0;
  for (const fp of candidateSessionFiles(opts.dataDir)) {
    try {
      if (!fs.existsSync(fp)) continue;
      const st = fs.statSync(fp);
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed === 'object' && st.mtimeMs >= bestMtime) {
        best = parsed;
        bestMtime = st.mtimeMs;
      }
    } catch { /* ignore */ }
  }
  const api = (opts.api ? opts.api.replace(/\/+$/, '') : '')
    || (best?.baseUrl ? String(best.baseUrl).replace(/\/+$/, '') : 'http://127.0.0.1:8737');
  const token = opts.token || (best?.token ? String(best.token) : '');
  return { api, token };
}

async function readStdinText() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function extractAndSaveImages(obj, saveDir, prefix = 'shot') {
  if (!saveDir || !obj || typeof obj !== 'object') return obj;
  fs.mkdirSync(saveDir, { recursive: true });
  let idx = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const key of Object.keys(node)) {
      const val = node[key];
      if ((key === 'image_base64' || key === 'imageBase64' || key === 'png') && typeof val === 'string' && val.length > 256) {
        const clean = val.replace(/^data:[^;]+;base64,/, '');
        const mime = String(node.mime || '').toLowerCase();
        const ext = (mime.includes('png') || key === 'png') ? 'png' : 'jpg';
        idx += 1;
        const fname = `${prefix}_${Date.now()}_${idx}.${ext}`;
        const outPath = path.resolve(saveDir, fname);
        fs.writeFileSync(outPath, Buffer.from(clean, 'base64'));
        node[key] = `<saved:${outPath}>`;
        node.saved_image_path = outPath;
      } else if (val && typeof val === 'object') {
        walk(val);
      }
    }
  };
  walk(obj);
  return obj;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help || !opts.tool) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  if (opts.tool === 'list-tools' || opts.tool === 'list_tools') {
    const kw = String(opts.filter || '').trim().toLowerCase();
    const list = (TOOL_SCHEMAS || [])
      .map((t) => {
        const fn = t?.function || t || {};
        return { name: String(fn.name || ''), description: String(fn.description || '').split('\n')[0] };
      })
      .filter((t) => t.name && (!kw || t.name.toLowerCase().includes(kw) || t.description.toLowerCase().includes(kw)));
    process.stdout.write(`${JSON.stringify({ ok: true, count: list.length, tools: list }, null, opts.pretty ? 2 : 0)}\n`);
    return;
  }

  let rawJson = '';
  if (opts.file) {
    rawJson = fs.readFileSync(path.resolve(opts.file), 'utf8').replace(/^\uFEFF/, '');
  } else if (opts.stdin) {
    rawJson = (await readStdinText()).replace(/^\uFEFF/, '');
  } else if (opts.jsonArg) {
    rawJson = opts.jsonArg;
  }

  let args = {};
  if (rawJson.trim()) {
    try {
      args = JSON.parse(rawJson);
    } catch (e) {
      process.stderr.write(`JSON 解析失败: ${e.message}\n`);
      process.exit(2);
    }
  }

  const { api, token } = resolveConnection(opts);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['X-Meo-Token'] = token;
    const resp = await fetch(`${api}/api/tools/execute`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: opts.tool, args: args || {} }),
      signal: controller.signal,
    });
    const textBody = await resp.text();
    let parsed = null;
    try { parsed = JSON.parse(textBody); } catch { parsed = { ok: false, raw: textBody }; }
    const payload = (parsed && typeof parsed === 'object' && 'result' in parsed) ? parsed.result : parsed;
    if (opts.saveImages && payload && typeof payload === 'object') {
      extractAndSaveImages(payload, opts.saveImages, opts.tool.replace(/[^a-zA-Z0-9_-]/g, '_'));
    }
    process.stdout.write(`${JSON.stringify(payload, null, opts.pretty ? 2 : 0)}\n`);
    if (!resp.ok || payload?.ok === false) process.exit(1);
  } catch (e) {
    const msg = e?.name === 'AbortError'
      ? `请求超时 (>${opts.timeoutMs}ms): ${api}`
      : `无法连接妙妙助手服务 (${api}): ${e.message || e}`;
    process.stderr.write(`${msg}\n`);
    process.exit(3);
  } finally {
    clearTimeout(timer);
  }
}

if (require.main === module) {
  main();
}

module.exports = { parseCliArgs, resolveConnection, extractAndSaveImages };
