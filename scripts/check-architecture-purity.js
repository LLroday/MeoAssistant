'use strict';

const fs = require('fs');
const path = require('path');

/**
 * MeoAssistant Architecture Purity & Decoupling Checker.
 * Enforces AGENTS.md Engine-First Dual-Hat rules across `src/` and `tools/`:
 *  1. Zero game-specific APIs, game titles, project IDs, gameplay terms, or third-party game tool names
 *     inside the closed-source general-purpose engine (`src/`, `tools/`).
 *  2. Monotonically shrinking legacy debt baseline (`tests/architecture-debt-baseline.json`).
 *  3. Strict layer boundary checks (e.g. Actuator must never import Policy; Perception must never import Actuator).
 */

const FORBIDDEN_RULES = [
  { id: 'catalog_format', regex: /ap_products_catalog|ap_buildings_catalog|loadApCatalog|ap-catalog|buildingType|building_name|建筑类型|产物名称|可建数量|生产设施|单队列最大生产|requireFullQueue|minMaterialCount|maxProductStock|full_queue_mode/gi, label: 'Dedicated table format belongs in a catalog adapter' },
  { id: 'project_presets', regex: /ap_sweep|ap_flat_|xysg|game_branch/gi, label: 'Project sample names or routing policy in engine' },
  { id: 'game_api_seed_cards', regex: /\b(detectSeedCards|detect_seed_cards|DetectSeedCards)\b/g, label: 'Game-specific SeedCard API' },
  { id: 'game_api_seed_slots', regex: /\b(countSeedSlots|count_seed_slots|CountSeedSlotsRpc)\b/g, label: 'Game-specific SeedSlot API' },
  { id: 'third_party_apbmarks', regex: /\bapbmarks\b/gi, label: 'Third-party apbmarks format hardcoded in engine' },
  { id: 'third_party_apbettermap', regex: /APbetterMap/gi, label: 'Third-party APbetterMap tool name in engine' },
  { id: 'third_party_apb_tag', regex: /\bAPB\b|\bapb-route\b|\.apbroute\.json/g, label: 'Third-party APB tag/extension in engine' },
  { id: 'game_id_azur_promilia', regex: /azur[-_]?promilia/gi, label: 'Game ID azur-promilia hardcoded in engine' },
  { id: 'game_cn_title', regex: /蓝色星原|云·蓝色星原/g, label: 'Specific game title in engine' },
  { id: 'game_cn_terms', regex: /奇波|新芽山谷|弗利斯|派派|金麦/g, label: 'Game-specific entity/location terms in engine' },
];

const SCAN_ROOTS = ['src', 'tools'];
const ALLOWED_EXTS = new Set(['.js', '.mjs', '.jsx', '.ts', '.tsx', '.cs', '.css', '.cjs', '.cpp', '.h', '.ps1']);
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'bin', 'obj', '.git', 'data', 'tests']);

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (ALLOWED_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function scanTextForLeaks(content, relPath = '') {
  const hits = [];
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of FORBIDDEN_RULES) {
      rule.regex.lastIndex = 0;
      const matches = line.match(rule.regex);
      if (matches && matches.length) {
        hits.push({
          file: relPath.replace(/\\/g, '/'),
          line: i + 1,
          ruleId: rule.id,
          label: rule.label,
          match: matches[0],
          excerpt: line.trim().slice(0, 140),
        });
      }
    }
  }
  return hits;
}

function scanProject(repoRoot) {
  const allHits = [];
  for (const sub of SCAN_ROOTS) {
    const files = walkFiles(path.join(repoRoot, sub));
    for (const f of files) {
      const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
      const content = fs.readFileSync(f, 'utf8');
      const hits = scanTextForLeaks(content, rel);
      allHits.push(...hits);
    }
  }
  // Aggregate counts by "file::ruleId" for stable baseline tracking
  const counts = {};
  for (const h of allHits) {
    const key = `${h.file}::${h.ruleId}`;
    counts[key] = (counts[key] || 0) + 1;
  }
  return { hits: allHits, counts };
}

// Resolve literal require/import paths, including extensions and nested
// subdirectories. Ignore comments and examples embedded in strings.
function dependencies(file) {
  const source = fs.readFileSync(file, 'utf8');
  const ext = path.extname(file).slice(1);
  const code = ['jsx', 'tsx', 'ts'].includes(ext)
    ? require('esbuild').transformSync(source, { loader: ext, jsx: 'transform' }).code
    : source;
  const tree = require('acorn').parse(code, { ecmaVersion: 'latest', sourceType: 'module' });
  const stack = [tree], paths = [];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    const target = node.type === 'CallExpression' && node.callee.name === 'require' ? node.arguments[0]
      : node.type === 'ImportDeclaration' || node.type === 'ImportExpression' || node.type.startsWith('Export')
        ? node.source : null;
    const request = target?.type === 'Literal' ? target.value :
      target?.type === 'TemplateLiteral' && !target.expressions.length ? target.quasis[0].value.cooked : null;
    if (typeof request === 'string' && request.startsWith('.')) paths.push(request);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) stack.push(...child);
      else if (child?.type) stack.push(child);
    }
  }
  return paths;
}

function checkLayerBoundaries(repoRoot) {
  const violations = [];
  const slash = p => p.replace(/\\/g, '/');
  for (const file of walkFiles(path.join(repoRoot, 'src'))) {
    if (!/\.(?:[cm]?js|jsx|tsx?)$/.test(file)) continue;
    const relative = slash(path.relative(repoRoot, file));
    const layer = relative.split('/')[1];
    let deps;
    try { deps = dependencies(file); }
    catch (e) {
      violations.push({ file: relative, desc: 'Cannot check dependencies: ' + e.message });
      continue;
    }
    for (const dep of deps) {
      const to = slash(path.relative(repoRoot, path.resolve(path.dirname(file), dep)));
      const target = to.split('/');
      const reject = desc => violations.push({ file: relative, desc: desc + ' (' + dep + ')' });
      if (target[0] === 'adapters' && !['src/backend/catalog-sync.js', 'src/shared/catalog-extension.js'].includes(relative)) {
        reject('Use the catalog extension boundary for optional adapters');
      }
      if (target[0] !== 'src') continue;
      if (relative === 'src/electron/main.js' && to === 'src/backend/server') continue;
      if (target[1] !== 'shared' && target[1] !== layer && (layer !== 'backend' || target[1] !== 'engine')) {
        reject(layer + ' must not depend on ' + target[1]);
      }
      const unit = path.basename(file, path.extname(file));
      const destination = path.basename(to, path.extname(to));
      if (unit === 'locomotion' && ['route-follower', 'map-tracker'].includes(destination)) {
        reject('Actuator must not depend on Policy or Perception');
      }
      if (['map-tracker', 'vision-backend', 'scan-utils', 'ocr'].includes(unit) &&
          ['locomotion', 'input-owner', 'route-follower', 'realtime-controller'].includes(destination)) {
        reject('Perception must not depend on Actuator or Policy');
      }
    }
  }
  return violations;
}

function evaluateAgainstBaseline(repoRoot, baselinePath) {
  const { hits, counts } = scanProject(repoRoot);
  const boundaryViolations = checkLayerBoundaries(repoRoot);
  let baseline = {};
  if (fs.existsSync(baselinePath)) {
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  }
  const regressions = [];
  const staleBaseline = [];
  for (const [key, count] of Object.entries(counts)) {
    const allowed = Number(baseline[key] || 0);
    if (count > allowed) {
      regressions.push({ key, actual: count, allowed });
    }
  }
  for (const [key, allowed] of Object.entries(baseline)) {
    const actual = Number(counts[key] || 0);
    if (actual < allowed) {
      staleBaseline.push({ key, actual, allowed });
    }
  }
  return {
    ok: regressions.length === 0 && boundaryViolations.length === 0,
    totalLeaks: hits.length,
    counts,
    hits,
    regressions,
    staleBaseline,
    boundaryViolations,
  };
}

if (require.main === module) {
  const repoRoot = path.resolve(__dirname, '..');
  const baselinePath = path.join(repoRoot, 'tests', 'architecture-debt-baseline.json');
  const args = new Set(process.argv.slice(2));
  if (args.has('--write-baseline')) {
    const result = evaluateAgainstBaseline(repoRoot, baselinePath);
    if (!result.ok) throw new Error('Cannot raise a baseline or accept a layer violation');
    const { counts, hits } = result;
    const sorted = Object.fromEntries(Object.entries(counts).sort((a, b) => a[0].localeCompare(b[0])));
    fs.writeFileSync(baselinePath, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
    console.log(`Wrote baseline (${hits.length} legacy hits across ${Object.keys(sorted).length} entries) -> ${baselinePath}`);
    process.exit(0);
  }
  const res = evaluateAgainstBaseline(repoRoot, baselinePath);
  if (!res.ok) {
    console.error('ARCHITECTURE PURITY CHECK FAILED:');
    for (const r of res.regressions) {
      console.error(`  [NEW/GROWN LEAK] ${r.key}: actual=${r.actual}, baseline=${r.allowed}`);
    }
    for (const v of res.boundaryViolations) {
      console.error(`  [LAYER VIOLATION] ${v.file}: ${v.desc}`);
    }
    process.exit(1);
  }
  console.log(`ARCHITECTURE PURITY OK (remaining legacy debt hits: ${res.totalLeaks}, regressions: 0, layer violations: 0)`);
  if (res.staleBaseline.length) {
    console.log(`Tip: ${res.staleBaseline.length} legacy debt items were reduced! Run with --write-baseline to tighten baseline.`);
  }
}

module.exports = {
  FORBIDDEN_RULES,
  scanTextForLeaks,
  scanProject,
  checkLayerBoundaries,
  evaluateAgainstBaseline,
};
