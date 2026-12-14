'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { nowIso, newId } = require('../shared/util');
const { normalizeFlow } = require('../shared/flow');

const BUNDLE_FORMAT = 'meo-flow-bundle';
const BUNDLE_SCHEMA_VERSION = 1;
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50MB per bundled file
const ENGINE_VERSION = (() => {
  try {
    return String(require('../../package.json').version || '0.1.0');
  } catch {
    return '0.1.0';
  }
})();

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function maxSemver(a, b) {
  if (!a) return String(b || '');
  if (!b) return String(a || '');
  return compareSemver(a, b) >= 0 ? String(a) : String(b);
}

// Forward-compatibility feature floor: detect newer engine APIs/props so shared .meobundle
// files warn early if imported into an older MeoAssistant desktop release.
const FEATURE_MIN_VERSIONS = [
  { version: '0.2.0', scriptRe: /\b(meo\s*\.\s*withOcrProfile|meo\s*\.\s*vision\s*\.\s*(?:countSlots|readText))\b/ },
  { version: '0.2.0', scriptRe: /\b(fuzzyExpected|fallbackRegions|ocrProfile|strictProfile)\s*:/ },
];

function inferFlowMinEngineVersion(flow) {
  let req = String(flow?.min_engine_version || '').trim() || '0.1.0';
  const scripts = [];
  if (typeof flow?.script === 'string' && flow.script) scripts.push(flow.script);
  for (const n of (Array.isArray(flow?.nodes) ? flow.nodes : [])) {
    const v = n?.values || {};
    if ((n?.type === 'code.script' || n?.type === 'code.expr_node') && typeof v.code === 'string') {
      scripts.push(v.code);
    }
    if (v.ocrProfile && v.ocrProfile !== 'inherit' && v.ocrProfile !== 'auto') {
      req = maxSemver(req, '0.2.0');
    }
    if (n?.type === 'vision.read_number' && (v.expected || Number(v.maxDelta) > 0 || v.pad)) {
      req = maxSemver(req, '0.2.0');
    }
    if ((n?.type === 'input.click_until' || n?.type === 'input.drag_until') && Number(v.maxDelta) > 0) {
      req = maxSemver(req, '0.2.0');
    }
  }
  for (const e of (Array.isArray(flow?.edges) ? flow.edges : [])) {
    if (e?.sourceHandle === 'consecutiveCount') req = maxSemver(req, '0.2.0');
  }
  const combinedScript = scripts.join('\n');
  if (combinedScript) {
    for (const rule of FEATURE_MIN_VERSIONS) {
      if (rule.scriptRe.test(combinedScript)) req = maxSemver(req, rule.version);
    }
  }
  return req;
}

function inferBundleMinEngineVersion(flows = [], explicitMin = '') {
  let req = String(explicitMin || '').trim() || '0.1.0';
  for (const f of (Array.isArray(flows) ? flows : [])) {
    req = maxSemver(req, inferFlowMinEngineVersion(f));
  }
  return req;
}

function mergeUserConfigOnUpgrade(existingFlow, incomingFlow) {
  if (!existingFlow || typeof existingFlow !== 'object') return { flow: incomingFlow, preservedKeys: 0 };
  const merged = { ...incomingFlow };
  let preservedKeys = 0;

  // 1. Preserve option_values for matching option keys
  const incomingOptKeys = new Set((Array.isArray(incomingFlow.options) ? incomingFlow.options : []).map((o) => o?.key).filter(Boolean));
  const nextOptVals = { ...(incomingFlow.option_values || {}) };
  for (const [k, v] of Object.entries(existingFlow.option_values || {})) {
    if (incomingOptKeys.size === 0 || incomingOptKeys.has(k)) {
      nextOptVals[k] = v;
      preservedKeys += 1;
    }
  }
  merged.option_values = nextOptVals;

  // 2. Preserve param_values for matching param keys
  const incomingParamKeys = new Set((Array.isArray(incomingFlow.params) ? incomingFlow.params : []).map((p) => p?.key).filter(Boolean));
  const nextParamVals = { ...(incomingFlow.param_values || {}) };
  for (const [k, v] of Object.entries(existingFlow.param_values || {})) {
    if (incomingParamKeys.size === 0 || incomingParamKeys.has(k)) {
      nextParamVals[k] = v;
      preservedKeys += 1;
    }
  }
  merged.param_values = nextParamVals;

  // 3. Preserve user's execution_mode and humanize preferences
  const nextSettings = { ...(incomingFlow.settings || {}) };
  if (existingFlow.settings?.execution_mode && ['local', 'child_session'].includes(existingFlow.settings.execution_mode)) {
    if (existingFlow.settings.execution_mode !== 'child_session' || incomingFlow.supports_child_session !== false) {
      nextSettings.execution_mode = existingFlow.settings.execution_mode;
      preservedKeys += 1;
    }
  }
  if (existingFlow.settings?.humanize && typeof existingFlow.settings.humanize === 'object') {
    nextSettings.humanize = { ...existingFlow.settings.humanize };
  }
  merged.settings = nextSettings;

  // 4. Preserve user-customized window_title if incoming template left it blank
  if (!merged.target?.window_title && existingFlow.target?.window_title) {
    merged.target = { ...(merged.target || {}), window_title: existingFlow.target.window_title };
  }

  return { flow: merged, preservedKeys };
}

const BLOCKED_DATA_FILES = new Set([
  'config.json',
  'projects.json',
  'schedules.json',
  'seeded.json',
  'sidecars.json',
]);
const BLOCKED_DATA_PREFIXES = ['flows/', 'history/', 'reviews/', 'handoffs/', 'collections/', 'custom-nodes/', 'captures/', 'runs/'];

function normalizeRelDataPath(raw) {
  const cleaned = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0') || /^[a-zA-Z]:/.test(cleaned)) return '';
  if (BLOCKED_DATA_FILES.has(cleaned.toLowerCase())) return '';
  const low = cleaned.toLowerCase();
  if (BLOCKED_DATA_PREFIXES.some((p) => low.startsWith(p))) return '';
  return cleaned;
}

function walkFilesRel(rootDir, baseRel = '') {
  const out = [];
  const start = baseRel ? path.resolve(rootDir, baseRel) : path.resolve(rootDir);
  if (!fs.existsSync(start)) return out;
  const rootResolved = path.resolve(rootDir);
  if (start !== rootResolved && !start.startsWith(rootResolved + path.sep)) return out;
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        const rel = path.relative(rootResolved, full).replace(/\\/g, '/');
        if (normalizeRelDataPath(rel)) out.push(rel);
      }
    }
  }
  out.sort();
  return out;
}

function globToRegex(glob) {
  let re = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

function expandDataPattern(DATA_DIR, rawPattern) {
  const cleaned = normalizeRelDataPath(rawPattern);
  if (!cleaned) return [];
  const hasGlob = /[*?]/.test(cleaned);
  const candidates = cleaned.startsWith('user-data/') ? [cleaned] : [cleaned, `user-data/${cleaned}`];
  const matched = new Set();

  if (!hasGlob) {
    for (const cand of candidates) {
      const full = path.resolve(DATA_DIR, cand);
      if (!full.startsWith(DATA_DIR + path.sep) || !fs.existsSync(full)) continue;
      const st = fs.statSync(full);
      if (st.isFile()) {
        matched.add(cand);
        break;
      }
      if (st.isDirectory()) {
        for (const f of walkFilesRel(DATA_DIR, cand)) matched.add(f);
        break;
      }
    }
    return [...matched];
  }

  for (const cand of candidates) {
    const parts = cand.split('/');
    const staticParts = [];
    for (const p of parts) {
      if (/[*?]/.test(p)) break;
      staticParts.push(p);
    }
    const baseRel = staticParts.join('/');
    const baseFull = baseRel ? path.resolve(DATA_DIR, baseRel) : path.resolve(DATA_DIR);
    if (!fs.existsSync(baseFull) || !fs.statSync(baseFull).isDirectory()) continue;
    const regex = globToRegex(cand);
    for (const rel of walkFilesRel(DATA_DIR, baseRel)) {
      if (regex.test(rel)) matched.add(rel);
    }
    if (matched.size) break;
  }
  return [...matched];
}

function collectFlowReferences(flow, assetNameSet, userDataRelSet = null) {
  const subflowIds = new Set();
  const customNodeTypes = new Set();
  const assetNames = new Set();
  const dataFiles = new Set();
  const bundlePatterns = new Set();
  const sidecarIds = new Set();

  for (const pat of (Array.isArray(flow.bundle_files) ? flow.bundle_files : [])) {
    const clean = normalizeRelDataPath(pat);
    if (clean) bundlePatterns.add(clean);
  }

  const scanScript = (src) => {
    const code = String(src || '');
    if (!code) return;
    let m;
    const subRe = /runSubflow\s*\(\s*['"]([^'"]+)['"]/g;
    while ((m = subRe.exec(code)) !== null) subflowIds.add(m[1]);
    const dataRe = /(?:readDataFile|writeDataFile|appendDataFile|detectOnnx)\s*\(\s*['"]([^'"]+)['"]/g;
    while ((m = dataRe.exec(code)) !== null) {
      const p = normalizeRelDataPath(m[1]);
      if (p) dataFiles.add(p);
    }
    const pathPropRe = /(?:coarseDataPath|fineDataPath|dataPath|modelPath)\s*:\s*['"]([^'"]+)['"]/g;
    while ((m = pathPropRe.exec(code)) !== null) {
      const p = normalizeRelDataPath(m[1]);
      if (p) dataFiles.add(p);
    }
    const scRe = /sidecar\.(?:ensure|start|stop|status|health)\s*\(\s*['"]([^'"]+)['"]/g;
    while ((m = scRe.exec(code)) !== null) sidecarIds.add(m[1]);
    const imgRe = /(?:findImage|registerImage)\s*\(\s*['"]([^'"]+)['"]/g;
    while ((m = imgRe.exec(code)) !== null) {
      if (assetNameSet.has(m[1])) assetNames.add(m[1]);
    }
    if (assetNameSet.size) {
      for (const name of assetNameSet) {
        if (code.includes(`"${name}"`) || code.includes(`'${name}'`)) assetNames.add(name);
      }
    }
    // Discover dynamic data file path literals that actually exist under data/user-data/
    if (userDataRelSet && userDataRelSet.size) {
      const litRe = /['"]([a-zA-Z0-9_./-]+\.[a-zA-Z0-9]{1,8})['"]/g;
      while ((m = litRe.exec(code)) !== null) {
        const clean = normalizeRelDataPath(m[1]);
        if (!clean) continue;
        if (userDataRelSet.has(clean)) {
          dataFiles.add(`user-data/${clean}`);
        } else if (clean.startsWith('user-data/') && userDataRelSet.has(clean.slice('user-data/'.length))) {
          dataFiles.add(clean);
        }
      }
    }
  };

  if (flow.script) scanScript(flow.script);

  for (const w of (flow.watchers || [])) {
    if (w?.handlerFlowId) subflowIds.add(String(w.handlerFlowId));
    if (w?.asset && assetNameSet.has(w.asset)) assetNames.add(w.asset);
  }

  for (const n of (flow.nodes || [])) {
    if (!n || !n.type) continue;
    if (String(n.type).startsWith('custom.')) customNodeTypes.add(n.type);
    const v = n.values || {};
    if (n.type === 'control.subflow' && v.flowId) subflowIds.add(String(v.flowId));
    if (n.type === 'system.schedule_run' && v.flowId) subflowIds.add(String(v.flowId));
    if (n.type === 'system.sidecar' && v.sidecarId) sidecarIds.add(String(v.sidecarId));
    if ((n.type === 'data.read_file' || n.type === 'data.write_file') && v.path) {
      const p = normalizeRelDataPath(v.path);
      if (p) dataFiles.add(p);
    }
    if (n.type === 'vision.detect_onnx' && v.modelPath) {
      const p = normalizeRelDataPath(v.modelPath);
      if (p) dataFiles.add(p);
    }
    if (v.asset && assetNameSet.has(v.asset)) assetNames.add(v.asset);
    if (v.maskAsset && assetNameSet.has(v.maskAsset)) assetNames.add(v.maskAsset);
    if (n.type === 'code.script' || n.type === 'code.expr_node') scanScript(v.code);
    for (const key of ['rules', 'checks']) {
      if (!v[key]) continue;
      const rawStr = typeof v[key] === 'string' ? v[key] : JSON.stringify(v[key]);
      for (const name of assetNameSet) {
        if (rawStr.includes(name)) assetNames.add(name);
      }
    }
  }

  return { subflowIds, customNodeTypes, assetNames, dataFiles, bundlePatterns, sidecarIds };
}

async function exportBundle({
  storage,
  customNodeStore,
  sidecarStore,
  projectStore,
  dataDir,
}, {
  flowIds = [],
  projectId = '',
  includeDataFiles = [],
  includeSidecars = true,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  includeLargeFiles = false,
  name = '',
  description = '',
  minEngineVersion = '',
} = {}) {
  const DATA_DIR = path.resolve(dataDir || storage.DATA_DIR);
  const allAssets = await storage.listAssets();
  const assetNameSet = new Set(allAssets.map((a) => a.name));
  const userDataDir = path.join(DATA_DIR, 'user-data');
  const userDataRelSet = new Set(walkFilesRel(userDataDir));

  const queue = [];
  const visitedFlows = new Map();
  if (Array.isArray(flowIds) && flowIds.length) {
    for (const id of flowIds) if (id) queue.push(String(id));
  } else if (projectId) {
    const list = await storage.listFlows();
    for (const f of list) {
      if ((f.project || 'global') === projectId) queue.push(f.id);
    }
  }

  const allCustomTypes = new Set();
  const allAssetNames = new Set();
  const allDataFiles = new Set();
  const allBundlePatterns = new Set();
  const allSidecarIds = new Set();

  for (const rel of (Array.isArray(includeDataFiles) ? includeDataFiles : [])) {
    const clean = normalizeRelDataPath(rel);
    if (clean) allBundlePatterns.add(clean);
  }

  while (queue.length > 0) {
    const fid = queue.shift();
    if (!fid || visitedFlows.has(fid)) continue;
    const flow = await storage.loadFlow(fid);
    if (!flow) continue;
    visitedFlows.set(fid, flow);

    const refs = collectFlowReferences(flow, assetNameSet, userDataRelSet);
    for (const sid of refs.subflowIds) {
      if (!visitedFlows.has(sid)) queue.push(sid);
    }
    for (const ct of refs.customNodeTypes) allCustomTypes.add(ct);
    for (const an of refs.assetNames) allAssetNames.add(an);
    for (const df of refs.dataFiles) allDataFiles.add(df);
    for (const bp of refs.bundlePatterns) allBundlePatterns.add(bp);
    for (const sc of refs.sidecarIds) allSidecarIds.add(sc);
  }

  const flows = [...visitedFlows.values()];
  if (!flows.length) {
    const err = new Error('没有找到可导出的任务流');
    err.status = 400;
    throw err;
  }

  const resolvedProjectId = projectId || flows[0].project || 'global';
  const project = projectStore?.get(resolvedProjectId) || null;

  // Custom nodes (also scan custom node code for asset/data/sidecar refs)
  const customNodes = [];
  for (const ct of allCustomTypes) {
    const def = customNodeStore?.get(ct);
    if (!def) continue;
    customNodes.push(def);
    if (def.code) {
      const refs = collectFlowReferences({ script: def.code, nodes: [] }, assetNameSet, userDataRelSet);
      for (const an of refs.assetNames) allAssetNames.add(an);
      for (const df of refs.dataFiles) allDataFiles.add(df);
      for (const sc of refs.sidecarIds) allSidecarIds.add(sc);
    }
  }

  // Expand explicit bundle_files / includeDataFiles patterns (globs, dirs, exact paths)
  for (const pat of allBundlePatterns) {
    for (const expanded of expandDataPattern(DATA_DIR, pat)) {
      allDataFiles.add(expanded);
    }
  }

  // Auto-discover scoped routes & their linked map pyramids (so routes + maps travel seamlessly with Flow Bundles!)
  const exportedFlowIdSet = new Set(flows.map((f) => f.id));
  const isProjectExport = Boolean(projectId && !(Array.isArray(flowIds) && flowIds.length));
  const mapMetaPath = path.join(userDataDir, 'maps', 'maps.meta.json');
  let rawMapMeta = {};
  if (fs.existsSync(mapMetaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(mapMetaPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rawMapMeta = parsed;
    } catch { /* ignore */ }
  }
  const bundledMapMeta = {};
  const addMapAssetPath = (rawRel) => {
    const clean = normalizeRelDataPath(rawRel);
    if (!clean) return;
    allDataFiles.add(clean.startsWith('user-data/') ? clean : `user-data/${clean}`);
  };

  // 1) Scan user-data route files matching exported flowIds (or project on project export)
  for (const rel of userDataRelSet) {
    if (!/\.[a-z0-9_-]*route\.json$/i.test(rel)) continue;
    const full = path.join(userDataDir, rel);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      const sc = (parsed?.scope && typeof parsed.scope === 'object') ? parsed.scope : {};
      const rFlowId = String(sc.flowId || parsed?.flowId || '').trim();
      const rProj = String(sc.project || parsed?.project || '').trim();
      const alreadyIncluded = allDataFiles.has(rel) || allDataFiles.has(`user-data/${rel}`);
      const matchesScope = (rFlowId && exportedFlowIdSet.has(rFlowId))
        || (isProjectExport && rProj && rProj === resolvedProjectId);
      if (matchesScope || alreadyIncluded) {
        allDataFiles.add(`user-data/${rel}`);
        if (parsed?.map?.coarseDataPath) addMapAssetPath(parsed.map.coarseDataPath);
        if (parsed?.map?.fineDataPath) addMapAssetPath(parsed.map.fineDataPath);
      }
    } catch { /* skip corrupt route */ }
  }

  // 2) Scan maps.meta.json for maps scoped to exported flows/project or referenced by bundled routes
  for (const [mid, m] of Object.entries(rawMapMeta)) {
    if (!m || typeof m !== 'object') continue;
    const mFlow = String(m.flowId || m.scope?.flowId || '').trim();
    const mProj = String(m.project || m.scope?.project || '').trim();
    const coarseFull = m.coarseDataPath ? `user-data/${normalizeRelDataPath(m.coarseDataPath)}` : '';
    const isReferenced = Boolean(coarseFull && (allDataFiles.has(coarseFull) || allDataFiles.has(normalizeRelDataPath(m.coarseDataPath))));
    const matchesScope = (mFlow && exportedFlowIdSet.has(mFlow))
      || (isProjectExport && mProj && mProj === resolvedProjectId);
    if (matchesScope || isReferenced) {
      bundledMapMeta[mid] = m;
      if (m.coarseDataPath) addMapAssetPath(m.coarseDataPath);
      if (m.fineDataPath) addMapAssetPath(m.fineDataPath);
    }
  }

  // Assets
  const assets = [];
  for (const an of allAssetNames) {
    const asset = await storage.readAsset(an);
    if (asset && asset.base64) {
      assets.push({ name: asset.name, base64: asset.base64 });
    }
  }

  // Data files (check both DATA_DIR/<p> and DATA_DIR/user-data/<p>)
  const effectiveMaxBytes = includeLargeFiles
    ? Number.POSITIVE_INFINITY
    : Math.max(1024, Number(maxFileBytes) || DEFAULT_MAX_FILE_BYTES);
  const dataFiles = [];
  const externalFiles = [];
  const seenResolved = new Set();
  for (const rel of allDataFiles) {
    let full = path.resolve(DATA_DIR, rel);
    let storedRel = rel;
    if (!full.startsWith(DATA_DIR + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      const altRel = rel.startsWith('user-data/') ? rel : `user-data/${rel}`;
      const altFull = path.resolve(DATA_DIR, altRel);
      if (altFull.startsWith(DATA_DIR + path.sep) && fs.existsSync(altFull) && fs.statSync(altFull).isFile()) {
        full = altFull;
        storedRel = altRel;
      } else {
        continue;
      }
    }
    const dedupeKey = storedRel.toLowerCase();
    if (seenResolved.has(dedupeKey)) continue;
    seenResolved.add(dedupeKey);

    const stat = fs.statSync(full);
    if (stat.size > effectiveMaxBytes) {
      const sha256 = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      externalFiles.push({
        path: storedRel,
        size: stat.size,
        sha256,
        reason: `exceeds_limit_${Math.round(effectiveMaxBytes / (1024 * 1024))}MB`,
      });
      continue;
    }
    const buf = fs.readFileSync(full);
    const isText = /\.(json|csv|txt|md|yaml|yml|xml|ini|js|ts|py)$/i.test(storedRel);
    dataFiles.push({
      path: storedRel,
      encoding: isText ? 'utf8' : 'base64',
      content: isText ? buf.toString('utf8') : buf.toString('base64'),
    });
  }

  // Sidecars
  const sidecars = [];
  if (includeSidecars && sidecarStore) {
    const seenSc = new Set();
    for (const scId of allSidecarIds) {
      const sc = sidecarStore.get(scId);
      if (sc && !seenSc.has(sc.id)) {
        seenSc.add(sc.id);
        const copy = { ...sc };
        delete copy.runtime;
        sidecars.push(copy);
      }
    }
    if (projectId) {
      for (const sc of sidecarStore.list(projectId)) {
        if (sc.project === projectId && !seenSc.has(sc.id)) {
          seenSc.add(sc.id);
          const copy = { ...sc };
          delete copy.runtime;
          sidecars.push(copy);
        }
      }
    }
  }

  const minEngineVer = inferBundleMinEngineVersion(flows, minEngineVersion);

  return {
    format: BUNDLE_FORMAT,
    schema_version: BUNDLE_SCHEMA_VERSION,
    engine_version: ENGINE_VERSION,
    min_engine_version: minEngineVer,
    exported_at: nowIso(),
    name: String(name || (projectId && project ? `${project.name} 资源包` : `${flows[0].name || flows[0].id} 资源包`)),
    description: String(description || ''),
    project: project ? {
      id: project.id,
      name: project.name,
      kind: project.kind,
      description: project.description,
      icon: project.icon,
      color: project.color,
      window_title: project.window_title,
      folders: project.folders || [],
    } : null,
    summary: {
      flows: flows.length,
      custom_nodes: customNodes.length,
      assets: assets.length,
      data_files: dataFiles.length,
      external_files: externalFiles.length,
      map_meta: Object.keys(bundledMapMeta).length,
      sidecars: sidecars.length,
    },
    flows,
    custom_nodes: customNodes,
    assets,
    data_files: dataFiles,
    external_files: externalFiles,
    map_meta: bundledMapMeta,
    sidecars,
  };
}

function remapSubflowIdsInFlow(flow, idMap) {
  if (!idMap.size) return flow;
  const clone = JSON.parse(JSON.stringify(flow));
  for (const n of (clone.nodes || [])) {
    if ((n.type === 'control.subflow' || n.type === 'system.schedule_run') && n.values?.flowId && idMap.has(n.values.flowId)) {
      n.values.flowId = idMap.get(n.values.flowId);
    }
    if ((n.type === 'code.script' || n.type === 'code.expr_node') && typeof n.values?.code === 'string') {
      for (const [oldId, newIdVal] of idMap.entries()) {
        n.values.code = n.values.code.split(oldId).join(newIdVal);
      }
    }
  }
  for (const w of (clone.watchers || [])) {
    if (w?.handlerFlowId && idMap.has(w.handlerFlowId)) w.handlerFlowId = idMap.get(w.handlerFlowId);
  }
  if (typeof clone.script === 'string' && clone.script) {
    for (const [oldId, newIdVal] of idMap.entries()) {
      clone.script = clone.script.split(oldId).join(newIdVal);
    }
  }
  return clone;
}

async function importBundle({
  storage,
  customNodeStore,
  sidecarStore,
  projectStore,
  dataDir,
}, bundle, {
  targetProject = '',
  conflict = 'overwrite', // 'overwrite' | 'upgrade_preserve_user' | 'upgrade' | 'skip' | 'rename'
  currentEngineVersion = ENGINE_VERSION,
} = {}) {
  if (!bundle || typeof bundle !== 'object' || bundle.format !== BUNDLE_FORMAT) {
    const err = new Error('无效的任务流资源包格式（缺少 format: meo-flow-bundle）');
    err.status = 400;
    throw err;
  }
  const DATA_DIR = path.resolve(dataDir || storage.DATA_DIR);
  const warnings = [];
  const dependencyWarnings = [];
  const preserveUser = conflict === 'upgrade_preserve_user' || conflict === 'upgrade';
  const imported = { flows: [], custom_nodes: [], assets: [], data_files: [], sidecars: [] };
  const skipped = { flows: [], custom_nodes: [], assets: [], data_files: [], sidecars: [] };
  const upgradedFlows = [];
  let preservedUserConfigs = 0;

  const curVer = String(currentEngineVersion || ENGINE_VERSION);
  const reqMinVer = String(bundle.min_engine_version || '').trim();
  const engineCompatible = !reqMinVer || compareSemver(curVer, reqMinVer) >= 0;
  if (!engineCompatible) {
    const msg = `资源包要求妙妙助手引擎版本 >= ${reqMinVer}，当前版本为 ${curVer}，部分新节点或 SDK 原语可能无法运行，请先更新软件`;
    warnings.push(msg);
    dependencyWarnings.push(msg);
  }

  let projectId = String(targetProject || '').trim();
  if (!projectId && bundle.project?.id) {
    const existingProj = projectStore?.get(bundle.project.id);
    if (existingProj) {
      projectId = existingProj.id;
    } else if (projectStore) {
      const created = projectStore.create({
        id: bundle.project.id,
        name: bundle.project.name || bundle.project.id,
        kind: bundle.project.kind || 'game',
        description: bundle.project.description || '',
        icon: bundle.project.icon || 'gamepad-2',
        color: bundle.project.color || '#38bdf8',
        window_title: bundle.project.window_title || '',
        folders: Array.isArray(bundle.project.folders) ? bundle.project.folders : [],
      });
      projectId = created.id;
    }
  }

  // 1. Custom nodes
  for (const cn of (Array.isArray(bundle.custom_nodes) ? bundle.custom_nodes : [])) {
    if (!cn || !cn.type || !customNodeStore) continue;
    const exists = Boolean(customNodeStore.get(cn.type));
    if (exists && conflict === 'skip') {
      skipped.custom_nodes.push(cn.type);
      continue;
    }
    try {
      const saved = customNodeStore.save(cn);
      imported.custom_nodes.push(saved.type);
    } catch (e) {
      warnings.push(`自定义节点 ${cn.type} 导入失败：${e.message}`);
    }
  }

  // 2. Assets
  const existingAssets = new Set((await storage.listAssets()).map((a) => a.name));
  for (const asset of (Array.isArray(bundle.assets) ? bundle.assets : [])) {
    if (!asset || !asset.name || !asset.base64) continue;
    if (existingAssets.has(asset.name) && conflict === 'skip') {
      skipped.assets.push(asset.name);
      continue;
    }
    try {
      const saved = await storage.saveAssetBase64(asset.name, asset.base64);
      imported.assets.push(saved.name);
    } catch (e) {
      warnings.push(`素材 ${asset.name} 导入失败：${e.message}`);
    }
  }

  // 3. Data files (strictly confined inside DATA_DIR)
  for (const df of (Array.isArray(bundle.data_files) ? bundle.data_files : [])) {
    if (!df || !df.path) continue;
    const clean = normalizeRelDataPath(df.path);
    if (!clean) {
      warnings.push(`已跳过受保护或非法路径数据文件：${df.path}`);
      continue;
    }
    const full = path.resolve(DATA_DIR, clean);
    if (!full.startsWith(DATA_DIR + path.sep)) {
      warnings.push(`已跳过越权路径数据文件：${df.path}`);
      continue;
    }
    if (fs.existsSync(full) && conflict === 'skip') {
      skipped.data_files.push(clean);
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const buf = df.encoding === 'base64'
        ? Buffer.from(String(df.content || ''), 'base64')
        : Buffer.from(String(df.content || ''), 'utf8');
      fs.writeFileSync(full, buf);
      imported.data_files.push(clean);
    } catch (e) {
      warnings.push(`数据文件 ${clean} 写入失败：${e.message}`);
    }
  }

  // 3b. Merge map_meta entries (for uploaded / scoped map pyramids bundled with flows)
  if (bundle.map_meta && typeof bundle.map_meta === 'object' && !Array.isArray(bundle.map_meta)) {
    const metaDir = path.join(DATA_DIR, 'user-data', 'maps');
    const metaFp = path.join(metaDir, 'maps.meta.json');
    let curMeta = {};
    if (fs.existsSync(metaFp)) {
      try { curMeta = JSON.parse(fs.readFileSync(metaFp, 'utf8')) || {}; } catch { curMeta = {}; }
    }
    let metaChanged = false;
    for (const [mid, m] of Object.entries(bundle.map_meta)) {
      if (!mid || !m || typeof m !== 'object') continue;
      if (curMeta[mid] && conflict === 'skip') continue;
      curMeta[mid] = {
        ...m,
        ...(projectId ? { project: projectId } : {}),
      };
      metaChanged = true;
    }
    if (metaChanged) {
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(metaFp, JSON.stringify(curMeta, null, 2), 'utf8');
    }
  }

  // 3c. Verify external_files manifest (oversized files not embedded inline)
  const missingExternalFiles = [];
  for (const ef of (Array.isArray(bundle.external_files) ? bundle.external_files : [])) {
    if (!ef || !ef.path) continue;
    const clean = normalizeRelDataPath(ef.path);
    if (!clean) continue;
    const full = path.resolve(DATA_DIR, clean);
    if (!full.startsWith(DATA_DIR + path.sep) || !fs.existsSync(full)) {
      missingExternalFiles.push({ path: clean, size: Number(ef.size) || 0, sha256: ef.sha256 || '' });
      const mb = ef.size ? ` (${(ef.size / (1024 * 1024)).toFixed(1)} MB)` : '';
      warnings.push(`缺少外部大文件（未内嵌于资源包，请通过「用户数据」面板上传或生成）：${clean}${mb}`);
    }
  }

  // 4. Sidecars
  for (const sc of (Array.isArray(bundle.sidecars) ? bundle.sidecars : [])) {
    if (!sc || !sc.id || !sidecarStore) continue;
    const exists = Boolean(sidecarStore.get(sc.id));
    if (exists && conflict === 'skip') {
      skipped.sidecars.push(sc.id);
      continue;
    }
    try {
      const saved = sidecarStore.save({ ...sc, project: projectId || sc.project || '' });
      imported.sidecars.push(saved.id);
    } catch (e) {
      warnings.push(`本地服务 ${sc.id} 导入失败：${e.message}`);
    }
  }

  // 5. Flows (compute ID remapping first if conflict === 'rename')
  const rawFlows = Array.isArray(bundle.flows) ? bundle.flows : [];
  const idMap = new Map();
  const existingIds = new Set((await storage.listFlows()).map((f) => f.id));
  for (const f of rawFlows) {
    if (!f || !f.id) continue;
    if (existingIds.has(f.id) && conflict === 'rename') {
      idMap.set(f.id, newId('flow'));
    }
  }

  const savedFlows = [];
  for (const rawFlow of rawFlows) {
    if (!rawFlow || !rawFlow.id) continue;
    if (existingIds.has(rawFlow.id) && conflict === 'skip') {
      skipped.flows.push(rawFlow.id);
      continue;
    }
    const remapped = remapSubflowIdsInFlow(rawFlow, idMap);
    const nextId = idMap.get(rawFlow.id) || rawFlow.id;
    let candidate = {
      ...remapped,
      id: nextId,
      name: idMap.has(rawFlow.id) ? `${remapped.name || rawFlow.id} (导入)` : remapped.name,
      project: projectId || remapped.project || 'global',
    };
    let saveReason = '导入任务流资源包';
    if (preserveUser && existingIds.has(nextId)) {
      const existingFlow = await storage.loadFlow(nextId).catch(() => null);
      if (existingFlow) {
        const mergedRes = mergeUserConfigOnUpgrade(existingFlow, candidate);
        candidate = mergedRes.flow;
        preservedUserConfigs += mergedRes.preservedKeys;
        upgradedFlows.push(nextId);
        saveReason = '无损升级任务流资源包（已保留用户策略与参数）';
      }
    }
    const flow = normalizeFlow(candidate);
    await storage.saveFlow(flow, { snapshot: true, source: 'bundle_import', reason: saveReason });
    imported.flows.push(flow.id);
    savedFlows.push(flow);
  }

  // 6. Post-import dependency integrity check (missing subflows / custom nodes)
  const finalFlowIdSet = new Set((await storage.listFlows()).map((f) => f.id));
  const finalAssetNameSet = new Set((await storage.listAssets()).map((a) => a.name));
  const missingSubflows = new Set();
  const missingCustomNodes = new Set();
  for (const flow of savedFlows) {
    const refs = collectFlowReferences(flow, finalAssetNameSet);
    for (const sid of refs.subflowIds) {
      if (!finalFlowIdSet.has(sid)) missingSubflows.add(sid);
    }
    for (const ct of refs.customNodeTypes) {
      if (customNodeStore && !customNodeStore.get(ct)) missingCustomNodes.add(ct);
    }
  }
  for (const sid of missingSubflows) {
    const msg = `缺少被引用的子流程：${sid}`;
    dependencyWarnings.push(msg);
    warnings.push(msg);
  }
  for (const ct of missingCustomNodes) {
    const msg = `缺少自定义节点定义：${ct}`;
    dependencyWarnings.push(msg);
    warnings.push(msg);
  }

  return {
    ok: true,
    project_id: projectId,
    conflict,
    engine_version: curVer,
    min_engine_version: reqMinVer || '0.1.0',
    engine_compatible: engineCompatible,
    imported,
    skipped,
    upgraded_flows: upgradedFlows,
    preserved_user_configs: preservedUserConfigs,
    missing_external_files: missingExternalFiles,
    dependency_warnings: dependencyWarnings,
    warnings,
  };
}

module.exports = {
  BUNDLE_FORMAT,
  BUNDLE_SCHEMA_VERSION,
  ENGINE_VERSION,
  DEFAULT_MAX_FILE_BYTES,
  compareSemver,
  inferFlowMinEngineVersion,
  inferBundleMinEngineVersion,
  mergeUserConfigOnUpgrade,
  normalizeRelDataPath,
  expandDataPattern,
  exportBundle,
  importBundle,
};
