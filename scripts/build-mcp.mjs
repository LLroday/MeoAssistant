#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'bin', 'mcp-server.js');
const OUT_DIR = path.join(ROOT, 'dist', 'mcp');
const OUT_FILE = path.join(OUT_DIR, 'mcp-server.cjs');

if (!fs.existsSync(ENTRY)) {
  console.error('[build:mcp] Missing entrypoint:', ENTRY);
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

await build({
  entryPoints: [ENTRY],
  outfile: OUT_FILE,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: false,
  minify: false,
  legalComments: 'none',
});

const kb = (fs.statSync(OUT_FILE).size / 1024).toFixed(1);
console.log(`[build:mcp] Built standalone MCP server: ${path.relative(ROOT, OUT_FILE)} (${kb} KB)`);
