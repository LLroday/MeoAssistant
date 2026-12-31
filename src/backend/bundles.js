'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { nowIso, newId } = require('../shared/util');
const { normalizeFlow } = require('../shared/flow');
const { createUiGraphStore } = require('./ui-graphs');
const { finalizeBundle } = require('./bundle-privacy');
const { routePath, deviceScriptProblem } = require('../shared/bundle-privacy');
const { resolveModuleCandidates, dirOfScriptModule } = require('../shared/script-module-contract');
const { isStopError } = require('../engine/primitives');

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
  { version: '1.2.2', scriptRe: /\bmeo\s*\.\s*withFrame\b/ },
  { version: '1.2.0', scriptRe: /\bmeo\s*\.\s*(?:vision\s*\.\s*(?:runPipeline|matchTemplates)\b|require\b|rt\s*\.\s*runSentinelGroup\b|audio\s*\.\s*(?:setProcessMute|getProcessMute)\b|ui\s*\.\s*controlAction\b)/ },
  { version: '1.1.0', scriptRe: /\bmeo\s*\.\s*(?:window\s*\.\s*toScreen\b|sidecar\s*\.\s*onRunEnd\b|http\s*\(\s*\{)/ },
  { version: '1.1.0', scriptRe: /\bmeo\s*\.\s*sidecar\s*\.\s*(?:start|ensure|health)\s*\([^;]*?\b(?:base_url|on_run_end_url)\s*:/ },
  { version: '0.2.0', scriptRe: /\b(meo\s*\.\s*withOcrProfile|meo\s*\.\s*vision\s*\.\s*(?:countSlots|readText))\b/ },
  { version: '0.2.0', scriptRe: /\b(fuzzyExpected|fallbackRegions|ocrProfile|strictProfile)\s*:/ },
  { version: '0.3.0', scriptRe: /\b(meo\s*\.\s*ui\s*\.\s*(?:navigateGraph|navigateTo|sweepGridShop|selectDropdown)|meo\s*\.\s*nav\s*\.\s*(?:planCoverageRoute|farmTargets|buildTerrainGrid|createElevationSampler|focusMapRegion)|meo\s*\.\s*vision\s*\.\s*readKeyHint)\b/ },
];

function inferFlowMinEngineVersion(flow) {
  let req = String(flow?.min_engine_version || '').trim() || '0.1.0';
  if (Array.isArray(flow?.spec?.acceptance_rules) && flow.spec.acceptance_rules.length) {
    req = maxSemver(req, '1.0.0');
  }
  const scripts = [];
  const sidecarNodes = new Set();
  const clickNodes = new Set();
  const captureSourceNodes = new Set();
  if (typeof flow?.script === 'string' && flow.script) scripts.push(flow.script);
  for (const n of (Array.isArray(flow?.nodes) ? flow.nodes : [])) {
    const v = n?.values || {};
    if (n?.type === 'system.sidecar' && n.id) sidecarNodes.add(n.id);
    if (n?.type === 'system.http' && (v.silent === true || (v.timeout > 0 && v.timeout < 1) ||
        [v.url, v.headers, v.body].some(s => typeof s === 'string' && /\{(?:=|(?:opt\.|param\.)?[a-zA-Z_\u4e00-\u9fa5][\w\u4e00-\u9fa5]*\})/.test(s)))) {
      req = maxSemver(req, '1.1.0');
    }
    if (n?.type === 'vision.ui_control') req = maxSemver(req, '1.0.0');
    if (n?.type === 'vision.ui_control_action') req = maxSemver(req, '1.2.0');
    if (n?.type === 'window.device') req = maxSemver(req, '1.2.1');
    if ((n?.type === 'vision.screenshot' || n?.type === 'vision.multi_check') && n.id) captureSourceNodes.add(n.id);
    if (Object.values(v).some(s => typeof s === 'string' && s.startsWith('=') && /\bsource_frame\b/.test(s))) req = maxSemver(req, '1.2.1');
    if (n?.type === 'input.click') {
      if (n.id) clickNodes.add(n.id);
      if (v.activate !== undefined && v.activate !== true) req = maxSemver(req, '1.2.1');
    }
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
    if (e?.sourceHandle === 'source_frame') req = maxSemver(req, '1.2.1');
    if (e?.sourceHandle === 'capture' && captureSourceNodes.has(e.source)) req = maxSemver(req, '1.2.1');
    if (e?.sourceHandle === 'receipt' && clickNodes.has(e.source)) req = maxSemver(req, '1.2.1');
    if (e?.sourceHandle === 'url' && sidecarNodes.has(e.source)) req = maxSemver(req, '1.1.0');
    if (e?.sourceHandle === 'consecutiveCount') req = maxSemver(req, '0.2.0');
  }
  for (const opt of (Array.isArray(flow?.options) ? flow.options : [])) {
    if (opt?.type === 'plan_list') req = maxSemver(req, '0.3.0');
  }
  const combinedScript = scripts.join('\n');
  if (combinedScript) {
    if (/\bsource_frame\b/.test(combinedScript) ||
        (/\bdevice\s*\.\s*(?:createBackend|probeBackends)\s*\(/.test(combinedScript) &&
        /["'\x60]adb["'\x60]|\b(?:transport|frameSource|adapterId|physicalId|displayId|userId|taskId|packageName)\b/.test(combinedScript))) {
      req = maxSemver(req, '1.2.1');
    }
    if (/\bmeo\s*\.\s*click\s*\(/.test(combinedScript) && /\b(?:activate|posted|foregroundChanged|cursorChanged)\b/.test(combinedScript)) {
      req = maxSemver(req, '1.2.1');
    }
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
  // Presets are selected by name. Retain compatible local fields on name collisions.
  const dropped = [];
  let preservedPresets = 0;
  for (const [name, schema] of [['option_presets', 'options'], ['param_presets', 'params']]) {
    const original = new Map((existingFlow[schema] || []).map(o => [o.key, o.type]));
    const available = new Map((incomingFlow[schema] || []).map(o => [o.key, o.type]));
    const presets = new Map((incomingFlow[name] || []).map(p => [p.name, p]));
    for (const preset of existingFlow[name] || []) {
      const compatible = Object.entries(preset.values || {}).filter(([k]) => {
        const keep = available.has(k) && (!original.has(k) || original.get(k) === available.get(k));
        if (!keep) dropped.push(preset.name + ' · ' + k);
        return keep;
      });
      if (!compatible.length) continue;
      presets.set(preset.name, { ...preset, values: { ...presets.get(preset.name)?.values, ...Object.fromEntries(compatible) } });
      preservedPresets++;
    }
    merged[name] = [...presets.values()];
  }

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

  return { flow: merged, preservedKeys, preservedPresets, dropped };
}

const BLOCKED_DATA_FILES = new Set([
  'config.json',
  'projects.json',
  'schedules.json',
  'seeded.json',
  'sidecars.json',
  'auto-tasks.json',
]);
const BLOCKED_DATA_PREFIXES = ['flows/', 'history/', 'reviews/', 'handoffs/', 'collections/', 'custom-nodes/', 'captures/', 'runs/'];

function isRuntimeTransientDataPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (!norm) return false;
  if (/^(?:user-data\/)?(?:pipeline|nav_calibration)\//.test(norm)) return true;
  if (/(?:^|\/)[^/]*checkpoint[^/]*\.json$/.test(norm)) return true;
  if (/(?:^|\/)[^/]*_report_latest(?:\.[^/]+)?$/.test(norm)) return true;
  if (/(?:^|\/)exports\/latest\.[^/]+$/.test(norm)) return true;
  if (/(?:^|\/)exports\/[^/]*\d{4}-\d{2}-\d{2}[^/]*\.[^/]+$/.test(norm)) return true;
  return false;
}

const LOCAL_ABS_PATH_RE = /(?:^|["'\s(])(?:[A-Za-z]:[\\/][^"'\r\n]{2,}|\\\\[^\\\s"']+[\\/][^"'\r\n]{1,}|\/(?:Users|home)\/[^"'\s\r\n]{2,})/;
const USER_HOME_SEG_RE = /([A-Za-z]:[\\/]+Users[\\/]+)([^\\/"'\s]+)/gi;
const POSIX_HOME_SEG_RE = /(\/(?:Users|home)\/)([^/"'\s]+)/g;

function containsLocalAbsolutePath(val) {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (!s || /^https?:\/\//i.test(s)) return false;
  return LOCAL_ABS_PATH_RE.test(s);
}

function redactPathForReport() {
  return '[请在本机配置]';
}

// Free text is not a report excerpt. Preserve complete knowledge and instructions.
function cleanNotes(text) {
  return text
    .replace(/(?<![A-Za-z0-9])(?:[A-Za-z]:[\\/]|\\{2,4}[\p{L}\d_.-]+\\+|\/(?:Users|home)\/)[^\n\r"'<>，。；\s]+/gu, '[本机路径]')
    .replace(/\b(?:run|cap|media|demo)_[a-f0-9]{8,}(?:_[a-f0-9]+)*(?:\.(?:jpe?g|png))?\b/gi,'[本地样本]')
    .replace(/\bhwnd\s*[:=]\s*\d+/gi, '[本机窗口]');
}

function deviceJson(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function checkDeviceScript(code) {
  if (deviceScriptProblem(code)) {
    throw Object.assign(new Error('设备脚本包含本机绑定或路径，请改为没有默认值的运行参数后分享'), { status: 400 });
  }
}

function sanitizeFlowForExport(rawFlow, { stripLocalPaths = true, sanitize = true } = {}) {
  const flow = JSON.parse(JSON.stringify(rawFlow));
  const stripped = [];
  const warnings = [];
  if (sanitize) {
    checkDeviceScript(flow.script);
    for (const n of flow.nodes || []) {
      const v = n?.values || {};
      checkDeviceScript(v.code);
      if (n?.type !== 'window.device' || !v.target) continue;
      const target = deviceJson(v.target);
      if (!target || typeof target !== 'object' || Array.isArray(target)) {
        if (/^=(?:param|opt)\.[a-zA-Z_]\w*$/.test(v.target)) continue;
        throw Object.assign(new Error('设备目标无法安全净化，请改用运行参数后分享'), { status: 400 });
      }
      // An empty serial deliberately requires the recipient to rebind. Do
      // not substitute another device, or edit the original flow in storage.
      target.serial = '';
      for (const key of ['adbPath', 'physicalId', 'taskId', 'displayId']) delete target[key];
      v.target = typeof v.target === 'string' ? JSON.stringify(target) : target;
      stripped.push({ scope: 'device_target', key: 'serial', redacted_path: redactPathForReport() });
    }
  }
  if (!stripLocalPaths) return { flow, stripped, warnings };

  const optDefs = new Map((Array.isArray(flow.options) ? flow.options : []).map((o) => [o?.key, o]));
  const paramDefs = new Map((Array.isArray(flow.params) ? flow.params : []).map((p) => [p?.key, p]));

  // 1. Strip local absolute paths in option defaults & option_values
  for (const opt of (Array.isArray(flow.options) ? flow.options : [])) {
    if (!opt || typeof opt !== 'object') continue;
    if (containsLocalAbsolutePath(opt.default)) {
      stripped.push({
        scope: 'flow_option_default',
        flow_id: flow.id,
        flow_name: flow.name || flow.id,
        key: opt.key || '',
        label: opt.label || opt.key || '',
        redacted_path: redactPathForReport(opt.default),
      });
      opt.default = '';
    }
    if (typeof opt.help === 'string' && (USER_HOME_SEG_RE.test(opt.help) || POSIX_HOME_SEG_RE.test(opt.help))) {
      USER_HOME_SEG_RE.lastIndex = 0;
      POSIX_HOME_SEG_RE.lastIndex = 0;
      opt.help = cleanNotes(opt.help);
    }
  }
  if (flow.option_values && typeof flow.option_values === 'object') {
    for (const [k, v] of Object.entries(flow.option_values)) {
      if (containsLocalAbsolutePath(v)) {
        const def = optDefs.get(k);
        stripped.push({
          scope: 'flow_option_value',
          flow_id: flow.id,
          flow_name: flow.name || flow.id,
          key: k,
          label: def?.label || k,
          redacted_path: redactPathForReport(v),
        });
        flow.option_values[k] = '';
      }
    }
  }

  // 2. Strip local absolute paths in param defaults & param_values
  for (const param of (Array.isArray(flow.params) ? flow.params : [])) {
    if (!param || typeof param !== 'object') continue;
    if (containsLocalAbsolutePath(param.default)) {
      stripped.push({
        scope: 'flow_param_default',
        flow_id: flow.id,
        flow_name: flow.name || flow.id,
        key: param.key || '',
        label: param.label || param.key || '',
        redacted_path: redactPathForReport(param.default),
      });
      param.default = '';
    }
  }
  if (flow.param_values && typeof flow.param_values === 'object') {
    for (const [k, v] of Object.entries(flow.param_values)) {
      if (containsLocalAbsolutePath(v)) {
        const def = paramDefs.get(k);
        stripped.push({
          scope: 'flow_param_value',
          flow_id: flow.id,
          flow_name: flow.name || flow.id,
          key: k,
          label: def?.label || k,
          redacted_path: redactPathForReport(v),
        });
        flow.param_values[k] = '';
      }
    }
  }

  // 3. Redact personal home usernames in flow description & spec text
  if (typeof flow.description === 'string') flow.description = cleanNotes(flow.description);
  if (flow.spec) flow.spec = JSON.parse(JSON.stringify(flow.spec, (k,v) => typeof v === 'string' ? cleanNotes(v) : v));

  // 4. Warn (without mutating executable JS) if script body still embeds a drive path literal
  const scriptTexts = [String(flow.script || '')];
  for (const n of (Array.isArray(flow.nodes) ? flow.nodes : [])) {
    if (typeof n?.values?.code === 'string') scriptTexts.push(n.values.code);
  }
  const driveLitRe = /['"]([A-Za-z]:(?:\\|\/)[^"'\r\n]{3,80})['"]/g;
  const seenWarn = new Set();
  for (const txt of scriptTexts) {
    let m;
    while ((m = driveLitRe.exec(txt)) !== null) {
      const red = redactPathForReport(m[1]);
      if (!seenWarn.has(red)) {
        seenWarn.add(red);
        warnings.push({
          flow_id: flow.id,
          flow_name: flow.name || flow.id,
          redacted_path: red,
        });
      }
    }
  }

  return { flow, stripped, warnings };
}

function sanitizeAutoTaskForExport(rawTask, { stripLocalPaths = true } = {}) {
  const task = JSON.parse(JSON.stringify(rawTask));
  delete task.state;
  delete task.history;
  // Scheduling policy is portable. Progress lives in state.daily_checkpoint.
  if (task.checkpoint) {
    const { enabled, reset_hour } = task.checkpoint;
    task.checkpoint = { enabled, reset_hour };
  }
  const stripped = [];
  if (stripLocalPaths && Array.isArray(task.steps)) {
    for (const s of task.steps) {
      if (!s || !s.options || typeof s.options !== 'object') continue;
      for (const [k, v] of Object.entries(s.options)) {
        if (containsLocalAbsolutePath(v)) {
          stripped.push({
            scope: 'auto_task_step_option',
            task_id: task.id,
            task_name: task.name || task.id,
            flow_id: s.flow_id || '',
            key: k,
            label: `${task.name || task.id} · ${k}`,
            redacted_path: redactPathForReport(v),
          });
          s.options[k] = '';
        }
      }
    }
  }
  if (stripLocalPaths && Array.isArray(task.profiles)) {
    for (const prof of task.profiles) {
      if (!prof || !prof.step_overrides || typeof prof.step_overrides !== 'object') continue;
      for (const [sid, ov] of Object.entries(prof.step_overrides)) {
        if (!ov || !ov.options || typeof ov.options !== 'object') continue;
        for (const [k, v] of Object.entries(ov.options)) {
          if (containsLocalAbsolutePath(v)) {
            stripped.push({
              scope: 'auto_task_profile_option',
              task_id: task.id,
              task_name: task.name || task.id,
              flow_id: '',
              key: `${prof.name || prof.id}.${sid}.${k}`,
              label: `${task.name || task.id} [${prof.name || prof.id}] · ${k}`,
              redacted_path: redactPathForReport(v),
            });
            ov.options[k] = '';
          }
        }
      }
    }
  }
  return { task, stripped };
}

function normalizeRelDataPath(raw) {
  const cleaned = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0') || /^[a-zA-Z]:/.test(cleaned)) return '';
  if (BLOCKED_DATA_FILES.has(cleaned.toLowerCase())) return '';
  const low = cleaned.toLowerCase();
  if (low.startsWith('.') || low.includes(':') || /^(knowledge|ui-graphs|assets)\//.test(low)) return '';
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

function collectFlowReferences(flow, assetNameSet, userDataRelSet = null, allFlowIdSet = null) {
  const subflowIds = new Set();
  const customNodeTypes = new Set();
  const assetNames = new Set();
  const dataFiles = new Set();
  const bundlePatterns = new Set();
  const sidecarIds = new Set();
  const adapterIds = new Set();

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
    // Also discover subflow IDs stored in constants/tables (e.g. const SUB = 'flow_xxx'; meo.runSubflow(SUB))
    if (allFlowIdSet && allFlowIdSet.size) {
      const flowLitRe = /['"](flow_[A-Za-z0-9_-]{3,})['"]/g;
      while ((m = flowLitRe.exec(code)) !== null) {
        if (m[1] !== flow.id && allFlowIdSet.has(m[1])) subflowIds.add(m[1]);
      }
    }
    const dataRe = /(?:readDataFile|writeDataFile|appendDataFile|detectOnnx)\s*\(\s*['"]([^'"]+)['"]/g;
    while ((m = dataRe.exec(code)) !== null) {
      const p = normalizeRelDataPath(m[1]);
      if (p) dataFiles.add(p);
    }
    const reqRe = /\b(?:meo\s*\.\s*)?require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = reqRe.exec(code)) !== null) {
      const resolved = resolveModuleCandidates(m[1], '');
      if (!resolved.ok) continue;
      if (userDataRelSet && userDataRelSet.size) {
        const hit = resolved.candidates.find((c) => userDataRelSet.has(c));
        if (hit) dataFiles.add(`user-data/${hit}`);
      } else if (resolved.candidates[0]) {
        dataFiles.add(`user-data/${resolved.candidates[0]}`);
      }
    }
    const pathPropRe = /(?:coarseDataPath|fineDataPath|dataPath|modelPath)\s*:\s*['"]([^'"]+)['"]/g;
    while ((m = pathPropRe.exec(code)) !== null) {
      const p = normalizeRelDataPath(m[1]);
      if (p) dataFiles.add(p);
    }
    const scRe = /\bsidecar\s*\.\s*(?:ensure|start|stop|status|health|onRunEnd)\s*\(\s*['"]([^'"]+)['"]/g;
    while ((m = scRe.exec(code)) !== null) sidecarIds.add(m[1]);
    const adapterRe = /\badapterId\b["'\x60]?\s*:\s*["'\x60]([A-Za-z0-9_-][A-Za-z0-9_.-]{0,127})["'\x60]/g;
    while ((m = adapterRe.exec(code)) !== null) adapterIds.add(m[1]);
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

  // Option/choice/list thumbnail assets (GAP-146)
  for (const opt of (Array.isArray(flow.options) ? flow.options : [])) {
    if (!opt || typeof opt !== 'object') continue;
    if (opt.asset && assetNameSet.has(opt.asset)) assetNames.add(opt.asset);
    if (Array.isArray(opt.choices)) {
      for (const ch of opt.choices) {
        if (ch?.asset && assetNameSet.has(ch.asset)) assetNames.add(ch.asset);
      }
    }
    if (Array.isArray(opt.default)) {
      for (const item of opt.default) {
        if (item?.asset && assetNameSet.has(item.asset)) assetNames.add(item.asset);
      }
    }
  }
  for (const val of Object.values(flow.option_values || {})) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item?.asset && assetNameSet.has(item.asset)) assetNames.add(item.asset);
      }
    }
  }

  for (const n of (flow.nodes || [])) {
    if (!n || !n.type) continue;
    if (String(n.type).startsWith('custom.')) customNodeTypes.add(n.type);
    const v = n.values || {};
    if (n.type === 'control.subflow' && v.flowId) subflowIds.add(String(v.flowId));
    if (n.type === 'system.schedule_run' && v.flowId) subflowIds.add(String(v.flowId));
    if (n.type === 'system.sidecar' && v.sidecarId) sidecarIds.add(String(v.sidecarId));
    if (n.type === 'window.device') {
      const target = deviceJson(v.target), checks = deviceJson(v.args)?.checks;
      if (target?.adapterId) adapterIds.add(target.adapterId);
      for (const item of Array.isArray(checks) ? checks : []) {
        const c = item?.when ?? item;
        const name = c?.asset || c?.image;
        if (name && assetNameSet.has(name)) assetNames.add(name);
      }
    }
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

  return { subflowIds, customNodeTypes, assetNames, dataFiles, bundlePatterns, sidecarIds, adapterIds };
}

async function exportBundle({
  storage,
  runner,
  customNodeStore,
  sidecarStore,
  projectStore,
  uiGraphStore = null,
  autoTaskManager = null,
  dataDir,
}, {
  flowIds = [],
  projectId = '',
  autoTaskIds = [],
  includeAutoTasks = true,
  includeKnowledge = true,
  privacyMode = 'standard',
  imageReviews,
  includeRoutes = privacyMode === 'standard',
  sanitize = true,
  stripLocalPaths = true,
  includeDataFiles = [],
  includeSidecars = true,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  includeLargeFiles = false,
  name = '',
  description = '',
  minEngineVersion = '',
} = {}) {
  const DATA_DIR = path.resolve(dataDir || storage.DATA_DIR);
  if (!['review','strict','standard'].includes(privacyMode) || typeof includeRoutes !== 'boolean'
    || (imageReviews !== undefined && privacyMode !== 'strict')) {
    throw Object.assign(new Error('无效的分享审查模式或路线设置'), {status:400});
  }
  const [allAssets, allFlowSummaries] = await Promise.all([
    storage.listAssets(),
    storage.listFlows(),
  ]);
  const allFlowIdSet = new Set(allFlowSummaries.map((f) => f.id).filter(Boolean));
  const assetMetaByName = new Map(allAssets.map((a) => [a.name, a]));
  const assetNameSet = new Set(allAssets.map((a) => a.name));
  const userDataDir = path.join(DATA_DIR, 'user-data');
  const userDataRelSet = new Set(walkFilesRel(userDataDir));

  const queue = [];
  const visitedFlows = new Map();
  const requestedAutoTaskIds = (Array.isArray(autoTaskIds) ? autoTaskIds : (autoTaskIds ? [autoTaskIds] : []))
    .map((x) => String(x || '').trim())
    .filter(Boolean);

  // If exporting from AutoTask(s), expand the full parent/child tree and seed all referenced flow_ids!
  let collectedAutoTasks = [];
  if (autoTaskManager && requestedAutoTaskIds.length > 0 && typeof autoTaskManager.collectTaskTree === 'function') {
    collectedAutoTasks = autoTaskManager.collectTaskTree(requestedAutoTaskIds, { includeAncestors: false });
    for (const t of collectedAutoTasks) {
      for (const s of (t.steps || [])) {
        if (s.type === 'flow' && s.flow_id) queue.push(String(s.flow_id));
      }
    }
  }

  if (Array.isArray(flowIds) && flowIds.length) {
    for (const id of flowIds) if (id) queue.push(String(id));
  } else if (projectId) {
    for (const f of allFlowSummaries) {
      if ((f.project || 'global') === projectId) queue.push(f.id);
    }
  }

  const allCustomTypes = new Set();
  const allAssetNames = new Set();
  const allDataFiles = new Set();
  const allBundlePatterns = new Set();
  const allSidecarIds = new Set();
  const allAdapterIds = new Set();

  for (const rel of (Array.isArray(includeDataFiles) ? includeDataFiles : [])) {
    const clean = normalizeRelDataPath(rel);
    if (clean) allBundlePatterns.add(clean);
  }

  const drainFlowQueue = async () => {
    while (queue.length > 0) {
      const fid = queue.shift();
      if (!fid || visitedFlows.has(fid)) continue;
      const flow = await storage.loadFlow(fid);
      if (!flow) continue;
      visitedFlows.set(fid, flow);

      const refs = collectFlowReferences(flow, assetNameSet, userDataRelSet, allFlowIdSet);
      for (const sid of refs.subflowIds) {
        if (!visitedFlows.has(sid)) queue.push(sid);
      }
      for (const ct of refs.customNodeTypes) allCustomTypes.add(ct);
      for (const an of refs.assetNames) allAssetNames.add(an);
      for (const df of refs.dataFiles) allDataFiles.add(df);
      for (const bp of refs.bundlePatterns) allBundlePatterns.add(bp);
      for (const sc of refs.sidecarIds) allSidecarIds.add(sc);
      for (const id of refs.adapterIds) allAdapterIds.add(id);
    }
  };

  await drainFlowQueue();

  // On project export (when autoTaskIds not explicitly given), auto-discover all auto-tasks belonging to this project
  const isProjectExport = Boolean(projectId && !(Array.isArray(flowIds) && flowIds.length) && !requestedAutoTaskIds.length);
  if (autoTaskManager && includeAutoTasks && !collectedAutoTasks.length && (isProjectExport || visitedFlows.size > 0)) {
    const allTasks = typeof autoTaskManager.list === 'function' ? autoTaskManager.list() : [];
    const matchedIds = [];
    for (const t of allTasks) {
      const stepFlows = (t.steps || []).filter((s) => s.type === 'flow' && s.flow_id).map((s) => s.flow_id);
      const hitsFlow = stepFlows.some((fid) => visitedFlows.has(fid));
      const hitsProj = isProjectExport && (
        t.project_id === projectId
        || (Array.isArray(t.project_ids) && t.project_ids.includes(projectId))
      );
      if (isProjectExport ? (hitsProj || hitsFlow) : (hitsFlow && requestedAutoTaskIds.length > 0)) {
        matchedIds.push(t.id);
      }
    }
    if (matchedIds.length > 0 && typeof autoTaskManager.collectTaskTree === 'function') {
      collectedAutoTasks = autoTaskManager.collectTaskTree(matchedIds, { includeAncestors: true });
      for (const t of collectedAutoTasks) {
        for (const s of (t.steps || [])) {
          if (s.type === 'flow' && s.flow_id && !visitedFlows.has(s.flow_id)) {
            queue.push(String(s.flow_id));
          }
        }
      }
      await drainFlowQueue();
    }
  }

  const rawFlows = [...visitedFlows.values()];
  if (!rawFlows.length && !collectedAutoTasks.length) {
    const err = new Error('没有找到可导出的任务流或自动任务');
    err.status = 400;
    throw err;
  }

  const resolvedProjectId = projectId || rawFlows[0]?.project || collectedAutoTasks[0]?.project_id || 'global';
  const project = projectStore?.get(resolvedProjectId) || null;

  // Sanitize flows & auto-tasks (strip local absolute paths & runtime states when enabled)
  const strippedLocalPaths = [];
  const pathWarnings = [];
  const flows = [];
  for (const rf of rawFlows) {
    const res = sanitizeFlowForExport(rf, { sanitize, stripLocalPaths: Boolean(sanitize && stripLocalPaths) });
    flows.push(res.flow);
    strippedLocalPaths.push(...res.stripped);
    pathWarnings.push(...res.warnings);
  }

  const autoTasks = [];
  if (includeAutoTasks && collectedAutoTasks.length > 0) {
    for (const rt of collectedAutoTasks) {
      const res = sanitizeAutoTaskForExport(rt, { stripLocalPaths: Boolean(sanitize && stripLocalPaths) });
      autoTasks.push(res.task);
      strippedLocalPaths.push(...res.stripped);
    }
  }

  // Custom nodes (also scan custom node code for asset/data/sidecar refs)
  const customNodes = [];
  for (const ct of allCustomTypes) {
    const def = customNodeStore?.get(ct);
    if (!def) continue;
    customNodes.push(def);
    if (def.code) {
      if (sanitize) checkDeviceScript(def.code);
      const refs = collectFlowReferences({ script: def.code, nodes: [] }, assetNameSet, userDataRelSet);
      for (const an of refs.assetNames) allAssetNames.add(an);
      for (const df of refs.dataFiles) allDataFiles.add(df);
      for (const sc of refs.sidecarIds) allSidecarIds.add(sc);
      for (const id of refs.adapterIds) allAdapterIds.add(id);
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

  // 1) Scan user-data route files matching exported flowIds (or project on project export / auto-task export)
  const includeProjectRoutes = isProjectExport || requestedAutoTaskIds.length > 0;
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
        || (includeProjectRoutes && rProj && rProj === resolvedProjectId);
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
      || (includeProjectRoutes && mProj && mProj === resolvedProjectId);
    if (matchesScope || isReferenced) {
      bundledMapMeta[mid] = m;
      if (m.coarseDataPath) addMapAssetPath(m.coarseDataPath);
      if (m.fineDataPath) addMapAssetPath(m.fineDataPath);
    }
  }

  // Assets (carry project + note metadata alongside base64)
  const assets = [];
  for (const an of allAssetNames) {
    const asset = await storage.readAsset(an);
    if (asset && asset.base64) {
      const meta = assetMetaByName.get(asset.name) || {};
      assets.push({
        name: asset.name,
        base64: asset.base64,
        ...(meta.project ? { project: meta.project } : {}),
        ...(meta.note ? { note: meta.note } : {}),
      });
    }
  }

  // Transitively collect nested require(...) dependencies inside bundled scripts/ modules (GAP-142)
  {
    const scannedMods = new Set();
    const queue = [...allDataFiles];
    const reqRe = /\b(?:meo\s*\.\s*)?require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while (queue.length > 0) {
      const rel = String(queue.shift() || '');
      const cleanRel = rel.replace(/\\/g, '/').replace(/^\/+/, '');
      const norm = cleanRel.toLowerCase().startsWith('user-data/') ? cleanRel.slice('user-data/'.length) : cleanRel;
      if (!norm.toLowerCase().startsWith('scripts/') || !norm.toLowerCase().endsWith('.js')) continue;
      const key = norm.toLowerCase();
      if (scannedMods.has(key)) continue;
      scannedMods.add(key);
      const full = path.resolve(DATA_DIR, 'user-data', norm);
      if (!full.startsWith(DATA_DIR + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
      let src = '';
      try { src = fs.readFileSync(full, 'utf8'); } catch { continue; }
      const modDir = dirOfScriptModule(norm);
      reqRe.lastIndex = 0;
      let m;
      while ((m = reqRe.exec(src)) !== null) {
        const res = resolveModuleCandidates(m[1], modDir);
        if (!res.ok) continue;
        for (const cand of res.candidates) {
          const cf = path.resolve(DATA_DIR, 'user-data', cand);
          if (cf.startsWith(DATA_DIR + path.sep) && fs.existsSync(cf) && fs.statSync(cf).isFile()) {
            const targetRel = `user-data/${cand}`;
            if (!allDataFiles.has(targetRel)) {
              allDataFiles.add(targetRel);
              queue.push(targetRel);
            }
            break;
          }
        }
      }
    }
  }

  // Data files (check both DATA_DIR/<p> and DATA_DIR/user-data/<p>; sanitize transient runtime files!)
  const effectiveMaxBytes = includeLargeFiles
    ? Number.POSITIVE_INFINITY
    : Math.max(1024, Number(maxFileBytes) || DEFAULT_MAX_FILE_BYTES);
  const dataFiles = [];
  const externalFiles = [];
  const excludedRuntimeFiles = [];
  let excludedRoutes = 0;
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
    if (!includeRoutes && routePath(storedRel)) {
      excludedRoutes++;
      continue;
    }

    if (sanitize && isRuntimeTransientDataPath(storedRel)) {
      excludedRuntimeFiles.push(storedRel);
      continue;
    }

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
    if (sanitize && /\.(?:[cm]?js|ts)$/i.test(storedRel)) checkDeviceScript(buf.toString('utf8'));
    const isText = /\.(json|csv|txt|md|yaml|yml|xml|ini|js|ts|py)$/i.test(storedRel);
    dataFiles.push({
      path: storedRel,
      encoding: isText ? 'utf8' : 'base64',
      content: isText ? buf.toString('utf8') : buf.toString('base64'),
    });
  }

  // Sidecars
  const sidecars = [];
  const strippedSidecarFields = [];
  if (includeSidecars && sidecarStore) {
    const seenSc = new Set();
    const include = sc => {
      if (!sc || seenSc.has(sc.id)) return;
      if (allAdapterIds.has(sc.id) && sc.project !== resolvedProjectId) {
        throw Object.assign(new Error('渲染适配器不属于当前项目，无法分享'), { status: 400 });
      }
      seenSc.add(sc.id);
      const copy = { ...sc };
      delete copy.runtime;
      delete copy.url; // derived from base_url / health_url on the receiving host
      if (sanitize) {
        const removed = [];
        const privateFields = ['env', 'health_headers'];
        if (allAdapterIds.has(sc.id)) privateFields.push('command', 'cwd');
        for (const field of privateFields) {
          if (Object.keys(copy[field] || {}).length) removed.push(field);
          delete copy[field];
        }
        // Never turn an authenticated endpoint into a different URL by
        // truncating its query. Require local reconfiguration instead.
        for (const field of ['base_url', 'health_url', 'on_run_end_url']) {
          const value = copy[field];
          if (!value) continue;
          let omit = true;
          try {
            const url = new URL(value, 'http://localhost/');
            omit = Boolean(url.username || url.password || url.search || url.hash);
          } catch { /* invalid URLs cannot be shared safely */ }
          if (omit) {
            delete copy[field];
            removed.push(field);
          }
        }
        if (removed.length) strippedSidecarFields.push({ id: sc.id, fields: removed });
      }
      sidecars.push(copy);
    };
    for (const scId of allSidecarIds) include(sidecarStore.get(scId));
    for (const id of allAdapterIds) include(sidecarStore.get(id));
    if (projectId) {
      for (const sc of sidecarStore.list(projectId)) {
        if (sc.project === projectId) include(sc);
      }
    }
  }

  // UI Routing Graphs
  const effectiveUiGraphStore = uiGraphStore || createUiGraphStore(DATA_DIR);
  const referencesUiGraph = flows.some((f) => /\bmeo\s*\.\s*ui\s*\.\s*(navigateTo|detectScreen)\b/.test(String(f?.script || ''))
    || (Array.isArray(f?.nodes) && f.nodes.some((n) => /\bmeo\s*\.\s*ui\s*\.\s*(navigateTo|detectScreen)\b/.test(String(n?.values?.code || '')))));
  const uiGraphs = (isProjectExport || requestedAutoTaskIds.length > 0 || referencesUiGraph)
    ? effectiveUiGraphStore.exportProjectGraphs(resolvedProjectId, { includeRefs: true })
    : [];

  // Project Knowledge (optional, enabled by default for project/auto-task sharing)
  let knowledge = [];
  if (includeKnowledge && projectStore && typeof projectStore.listKnowledge === 'function' && resolvedProjectId && resolvedProjectId !== 'global') {
    try {
      const rawKn = projectStore.listKnowledge(resolvedProjectId) || [];
      knowledge = rawKn.map((k) => {
        const copy = JSON.parse(JSON.stringify(k));
        if (sanitize && stripLocalPaths) {
          for (const key of ['title','detail','evidence']) {
            if (typeof copy[key] === 'string') copy[key] = cleanNotes(copy[key]);
          }
        }
        return copy;
      });
    } catch (e) {
      if (isStopError(e) || privacyMode !== 'standard') throw e;
    }
  }

  const usesSidecarBridge = sidecars.some(sc => sc.base_url || sc.on_run_end_url);
  const minEngineVer = inferBundleMinEngineVersion(flows, usesSidecarBridge ? maxSemver(minEngineVersion, '1.1.0') : minEngineVersion);
  const defaultTitle = requestedAutoTaskIds.length === 1 && autoTasks[0]?.name
    ? `${autoTasks[0].name} 完整资源包`
    : (projectId && project ? `${project.name} 资源包` : `${flows[0]?.name || flows[0]?.id || '任务流'} 资源包`);

  return finalizeBundle({
    format: BUNDLE_FORMAT,
    schema_version: BUNDLE_SCHEMA_VERSION,
    engine_version: ENGINE_VERSION,
    min_engine_version: minEngineVer,
    exported_at: nowIso(),
    name: String(name || defaultTitle),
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
      auto_tasks: autoTasks.length,
      custom_nodes: customNodes.length,
      assets: assets.length,
      data_files: dataFiles.length,
      external_files: externalFiles.length,
      map_meta: Object.keys(bundledMapMeta).length,
      sidecars: sidecars.length,
      ui_graphs: uiGraphs.length,
      knowledge: knowledge.length,
    },
    sanitized: {
      enabled: Boolean(sanitize),
      strip_local_paths: Boolean(sanitize && stripLocalPaths),
      excluded_runtime_files: excludedRuntimeFiles,
      stripped_local_paths: strippedLocalPaths,
      stripped_sidecar_fields: strippedSidecarFields,
      path_warnings: pathWarnings,
    },
    flows,
    auto_tasks: autoTasks,
    custom_nodes: customNodes,
    assets,
    data_files: dataFiles,
    external_files: externalFiles,
    map_meta: bundledMapMeta,
    sidecars,
    ui_graphs: uiGraphs,
    knowledge,
  }, {runner,privacyMode,imageReviews,includeRoutes,excludedRoutes});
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
  uiGraphStore = null,
  autoTaskManager = null,
  dataDir,
}, bundle, {
  targetProject = '',
  conflict = 'overwrite', // 'overwrite' | 'upgrade_preserve_user' | 'upgrade' | 'skip' | 'rename'
  currentEngineVersion = ENGINE_VERSION,
  disableAutoTaskTriggers = true,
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
  const imported = { flows: [], auto_tasks: [], custom_nodes: [], assets: [], data_files: [], sidecars: [], ui_graphs: [], knowledge: [] };
  const skipped = { flows: [], auto_tasks: [], custom_nodes: [], assets: [], data_files: [], sidecars: [], ui_graphs: [], knowledge: [] };
  const upgradedFlows = [];
  let preservedUserConfigs = 0;
  let preservedPresets = 0;
  let disabledAutoTaskTriggers = 0;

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
      const saved = await storage.saveAssetBase64(asset.name, asset.base64, {
        project: projectId || asset.project || '',
        note: asset.note || '',
      });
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

  // 4b. Project UI Routing Graphs (GAP-108)
  if (Array.isArray(bundle.ui_graphs) && bundle.ui_graphs.length > 0) {
    const effectiveUiGraphStore = uiGraphStore || createUiGraphStore(DATA_DIR);
    const targetProj = projectId || 'global';
    for (const entry of bundle.ui_graphs) {
      const gid = String(entry?.graph?.id || entry?.id || 'default').trim() || 'default';
      if (conflict === 'skip' && effectiveUiGraphStore.get(targetProj, gid)) {
        skipped.ui_graphs.push(gid);
        continue;
      }
      try {
        const res = effectiveUiGraphStore.importProjectGraphs(targetProj, [entry], { overwrite: conflict !== 'skip' });
        imported.ui_graphs.push(...res);
      } catch (e) {
        warnings.push(`界面路由图 ${gid} 导入失败：${e.message}`);
      }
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
        preservedPresets += mergedRes.preservedPresets;
        for (const item of mergedRes.dropped) warnings.push(nextId + ' 已移除或改变类型的方案字段 ' + item);
        upgradedFlows.push(nextId);
        saveReason = '无损升级任务流资源包（已保留用户策略与参数）';
      }
    }
    const flow = normalizeFlow(candidate);
    await storage.saveFlow(flow, { snapshot: true, source: 'bundle_import', reason: saveReason });
    imported.flows.push(flow.id);
    savedFlows.push(flow);
  }

  // 5b. Auto-tasks tree (parents before children, remapped flow_ids & parent/child links)
  if (Array.isArray(bundle.auto_tasks) && bundle.auto_tasks.length > 0 && autoTaskManager && typeof autoTaskManager.importBatch === 'function') {
    try {
      const atRes = autoTaskManager.importBatch(bundle.auto_tasks, {
        conflict,
        flowIdMap: idMap,
        disableTriggers: Boolean(disableAutoTaskTriggers),
      });
      imported.auto_tasks.push(...(atRes.imported || []));
      skipped.auto_tasks.push(...(atRes.skipped || []));
      disabledAutoTaskTriggers = Number(atRes.disabled_triggers || 0);
    } catch (e) {
      warnings.push(`自动任务队列导入失败：${e.message}`);
    }
  }

  // 5c. Project Knowledge (respect locked user entries and conflict=skip)
  if (Array.isArray(bundle.knowledge) && bundle.knowledge.length > 0 && projectStore && typeof projectStore.upsertKnowledge === 'function') {
    const knProj = projectId || 'global';
    const existingKnList = typeof projectStore.listKnowledge === 'function' ? (projectStore.listKnowledge(knProj) || []) : [];
    const existingKnMap = new Map(existingKnList.map((k) => [k.id, k]));
    for (const kn of bundle.knowledge) {
      if (!kn || typeof kn !== 'object' || !kn.title) continue;
      const cur = kn.id ? existingKnMap.get(kn.id) : null;
      if (cur && (conflict === 'skip' || cur.locked)) {
        skipped.knowledge.push(cur.id);
        continue;
      }
      try {
        const res = projectStore.upsertKnowledge(knProj, kn, { actor: 'user' });
        if (res?.item?.id) imported.knowledge.push(res.item.id);
      } catch (e) {
        warnings.push(`知识条目「${kn.title}」导入失败：${e.message}`);
      }
    }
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
    bundle_name: bundle.name || '',
    project_id: projectId,
    conflict,
    engine_version: curVer,
    min_engine_version: reqMinVer || '0.1.0',
    engine_compatible: engineCompatible,
    imported,
    skipped,
    upgraded_flows: upgradedFlows,
    preserved_user_configs: preservedUserConfigs,
    preserved_presets: preservedPresets,
    disabled_auto_task_triggers: disabledAutoTaskTriggers,
    sanitized_source: bundle.sanitized || null,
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
  isRuntimeTransientDataPath,
  containsLocalAbsolutePath,
  redactPathForReport,
  exportBundle,
  importBundle,
};
