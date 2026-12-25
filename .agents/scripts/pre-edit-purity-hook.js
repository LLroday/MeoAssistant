'use strict';

/**
 * Antigravity PreToolUse Hook for Engine Architecture Purity.
 * Intercepts `edit_file` and `write_file` targeting `src/` or `tools/` inside MeoAssistant
 * and blocks introducing ANY new game-specific terms, APIs, or third-party game tool names.
 *
 * Strictly conforms to Antigravity hooks.json camelCase protojson contract:
 *  - Clean / non-engine path -> {"decision":"allow"}
 *  - Leak detected           -> {"decision":"deny","reason":"..."}
 */

const path = require('path');
const { scanTextForLeaks } = require('../../scripts/check-architecture-purity');

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

const REPO_ROOT = path.resolve(__dirname, '../..');

function isEngineSourcePath(filePath) {
  if (!filePath) return false;
  const rel = path.relative(REPO_ROOT, path.resolve(REPO_ROOT, String(filePath))).replace(/\\/g, '/').toLowerCase();
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (rel.startsWith('tests/') || rel.startsWith('data/') || rel.startsWith('docs/')) return false;
  return rel.startsWith('src/') || rel.startsWith('tools/');
}

(async () => {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
      return;
    }
    const payload = JSON.parse(raw);
    const args = payload?.toolCall?.args || {};
    const targetPath = args.Path || args.path || '';
    if (!isEngineSourcePath(targetPath)) {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
      return;
    }

    // Collect newly written/replaced text (ignore text only appearing in Target being deleted!)
    const chunks = [];
    if (typeof args.Content === 'string') chunks.push(args.Content);
    if (typeof args.Replacement === 'string') chunks.push(args.Replacement);
    if (Array.isArray(args.Edits)) {
      for (const e of args.Edits) {
        if (typeof e?.Replacement === 'string') chunks.push(e.Replacement);
      }
    }
    if (typeof args.content === 'string') chunks.push(args.content);
    if (typeof args.replacement === 'string') chunks.push(args.replacement);
    const rel = path.basename(targetPath);
    const hits = scanTextForLeaks(chunks.join('\n'), rel);
    if (hits.length > 0) {
      const sample = hits.slice(0, 3).map((h) => `${h.label} ("${h.match}")`).join('; ');
      process.stdout.write(JSON.stringify({
        decision: 'deny',
        reason: `[MeoAssistant Engine Purity Guard] Blocked game-specific leak in ${targetPath}: ${sample}. Per AGENTS.md, refactor into a game-agnostic engine primitive instead of hardcoding game/tool-specific names.`,
      }));
      return;
    }
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  } catch {
    // Fail open on unexpected parse error to avoid breaking unrelated edits
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
})();
