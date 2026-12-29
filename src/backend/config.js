'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { CAPTURE_MODES } = require('../shared/scan-contract');
const {
  DEFAULT_HOTKEYS,
  normalizeHotkeyCombo,
  migrateLegacyHotkeyConflicts,
} = require('../shared/hotkeys');

const DEFAULT_HUMANIZE = {
  mode: 'off',
  jitterPx: 0,
  timingPct: 0,
  holdJitterPct: 0,
  preDelayMinMs: 0,
  preDelayMaxMs: 0,
  curveMove: false,
  curveDurationMs: 0,
  hoverApproach: false,
  hoverSteps: 0,
};

const HUMANIZE_PRESET_MAP = {
  off: { ...DEFAULT_HUMANIZE },
  light: {
    mode: 'light',
    jitterPx: 3,
    timingPct: 12,
    holdJitterPct: 15,
    preDelayMinMs: 12,
    preDelayMaxMs: 40,
    curveMove: true,
    curveDurationMs: 120,
    hoverApproach: false,
    hoverSteps: 0,
  },
  medium: {
    mode: 'medium',
    jitterPx: 6,
    timingPct: 22,
    holdJitterPct: 25,
    preDelayMinMs: 25,
    preDelayMaxMs: 85,
    curveMove: true,
    curveDurationMs: 180,
    hoverApproach: true,
    hoverSteps: 2,
  },
  heavy: {
    mode: 'heavy',
    jitterPx: 10,
    timingPct: 35,
    holdJitterPct: 35,
    preDelayMinMs: 45,
    preDelayMaxMs: 160,
    curveMove: true,
    curveDurationMs: 260,
    hoverApproach: true,
    hoverSteps: 3,
  },
};

const DEFAULT_OCR_VLM = {
  enabled: false,
  base_url: 'http://127.0.0.1:11434/v1',
  api_key: '',
  model: 'qwen2.5vl:7b',
  timeout_ms: 30000,
  max_tokens: 1024,
  prompt: '',
};

const DEFAULT_SETTINGS = {
  step_delay_ms: 0,
  max_steps: 200000,
  node_timeout: 300,
  default_timeout: 10,
  focus_before_input: false,
  use_scancode: true,
  capture_mode: 'auto',
  vision_backend: 'auto', // 'auto' | 'builtin' | 'pro'
  vision_pro_path: '',
  ocr_backend: 'auto', // 'auto' | 'onnx' | 'winrt'
  ocr_model_dir: '',
  ocr_model_dir_accurate: '',
  ocr_vlm: { ...DEFAULT_OCR_VLM },
  close_to_tray: true,
  auto_start: false,
  start_minimized: true,
  data_cache_ms: 120,
  catalog_paths: {},
  hotkeys: { ...DEFAULT_HOTKEYS },
  humanize: { ...DEFAULT_HUMANIZE },
};

const DEFAULT_ASSISTANT = {
  provider_id: '',
  model_id: '',
  temperature: null,
  max_tool_rounds: 250,
  default_mode: 'act', // 'plan' | 'act' | 'goal'
  approval_policy: 'auto_read_confirm_exec', // 'auto_read_confirm_exec' | 'confirm_all_writes' | 'auto_all'
  max_inline_images: 3,
  auto_compact_ratio: 0.75,
  enable_web_fetch: false,
};

const DEFAULT_AGENT_BRIDGE = {
  mode: 'local_agent', // 'local_agent' | 'builtin_api'
  default_delivery: 'window_paste', // 'window_paste' | 'cli_exec' | 'clipboard_mcp' | 'mcp_queue' | 'webhook'
  target_agent_id: '',
  target_window_title: '',
  auto_submit_window: false,
  notify_on_review: true,
  auto_dispatch_review: false,
  custom_agents: [],
};

const DEFAULT_SUPERVISOR = {
  enabled: false,
  mode: 'suggest',
  backend: 'auto', // 'auto' | 'agent' | 'api'
  provider_id: '',
  stall_seconds: 90,
  no_progress_seconds: 0,
  progress_vars: [],
  error_burst_count: 5,
  error_burst_window: 60,
  periodic_minutes: 0,
  on_failure: true,
  pause_during_review: true,
  restart_after_fix: false,
  max_reviews_per_run: 5,
  cooldown_seconds: 120,
};

function resolveDataDir(customDir = '') {
  if (customDir) return path.resolve(customDir);
  if (process.env.MEO_ASSISTANT_DATA) return path.resolve(process.env.MEO_ASSISTANT_DATA);
  return path.resolve(__dirname, '../../data');
}

function createConfigStore(dataDir = '') {
  const DATA_DIR = resolveDataDir(dataDir);
  const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

  function ensureDirs() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.mkdirSync(path.join(DATA_DIR, 'flows'), { recursive: true });
    fs.mkdirSync(path.join(DATA_DIR, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(DATA_DIR, 'captures'), { recursive: true });
  }

  function defaultConfig() {
    return {
      providers: [],
      active_provider: '',
      assistant: { ...DEFAULT_ASSISTANT },
      agent_bridge: { ...DEFAULT_AGENT_BRIDGE },
      supervisor: { ...DEFAULT_SUPERVISOR },
      settings: { ...DEFAULT_SETTINGS },
    };
  }

  function sanitizeAgentBridge(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const next = { ...DEFAULT_AGENT_BRIDGE, ...src };
    if (!['local_agent', 'builtin_api'].includes(next.mode)) next.mode = 'local_agent';
    if (!['window_paste', 'cli_exec', 'clipboard_mcp', 'mcp_queue', 'webhook'].includes(next.default_delivery)) {
      next.default_delivery = 'window_paste';
    }
    next.target_agent_id = String(next.target_agent_id || '').trim();
    next.target_window_title = String(next.target_window_title || '').trim();
    next.auto_submit_window = !!next.auto_submit_window;
    next.notify_on_review = next.notify_on_review !== false;
    next.auto_dispatch_review = !!next.auto_dispatch_review;
    next.custom_agents = Array.isArray(src.custom_agents)
      ? src.custom_agents
        .filter((a) => a && typeof a === 'object' && String(a.name || '').trim())
        .slice(0, 30)
        .map((a) => ({
          id: String(a.id || '').trim() || `agent_${Math.random().toString(16).slice(2, 10)}`,
          name: String(a.name || '').trim().slice(0, 80),
          kind: ['window', 'cli', 'webhook'].includes(a.kind) ? a.kind : 'window',
          window_match: String(a.window_match || '').trim().slice(0, 160),
          command: String(a.command || '').trim().slice(0, 500),
          webhook_url: String(a.webhook_url || '').trim().slice(0, 400),
          cwd: String(a.cwd || '').trim().slice(0, 400),
          auto_submit: !!a.auto_submit,
        }))
      : [];
    return next;
  }

  function sanitizeSupervisor(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const clamp = (v, lo, hi, def) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return def;
      return Math.max(lo, Math.min(hi, Math.trunc(n)));
    };
    const next = { ...DEFAULT_SUPERVISOR, ...src };
    next.enabled = !!next.enabled;
    if (!['suggest', 'observe', 'auto'].includes(next.mode)) next.mode = 'suggest';
    if (!['auto', 'agent', 'api'].includes(next.backend)) next.backend = 'auto';
    next.provider_id = String(next.provider_id || '').trim();
    next.stall_seconds = clamp(next.stall_seconds, 0, 3600, 90);
    next.no_progress_seconds = clamp(next.no_progress_seconds, 0, 7200, 0);
    next.progress_vars = Array.isArray(next.progress_vars)
      ? next.progress_vars.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    next.error_burst_count = clamp(next.error_burst_count, 0, 100, 5);
    next.error_burst_window = clamp(next.error_burst_window, 5, 3600, 60);
    next.periodic_minutes = clamp(next.periodic_minutes, 0, 1440, 0);
    next.on_failure = next.on_failure !== false;
    next.pause_during_review = next.pause_during_review !== false;
    next.restart_after_fix = !!next.restart_after_fix;
    next.max_reviews_per_run = clamp(next.max_reviews_per_run, 1, 50, 5);
    next.cooldown_seconds = clamp(next.cooldown_seconds, 5, 3600, 120);
    return next;
  }

  function sanitizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const clamp = (v, lo, hi, def) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return def;
      return Math.max(lo, Math.min(hi, Math.trunc(n)));
    };
    const next = { ...DEFAULT_SETTINGS, ...src };
    next.step_delay_ms = clamp(next.step_delay_ms, 0, 5000, 0);
    next.max_steps = clamp(next.max_steps, 100, 2000000, 200000);
    next.node_timeout = clamp(next.node_timeout, 5, 3600, 300);
    next.default_timeout = clamp(next.default_timeout, 1, 600, 10);
    next.data_cache_ms = clamp(next.data_cache_ms, 0, 5000, 120);
    if (!CAPTURE_MODES.includes(next.capture_mode)) next.capture_mode = 'auto';
    if (!['auto', 'onnx', 'winrt'].includes(next.ocr_backend)) next.ocr_backend = 'auto';
    next.ocr_model_dir = String(src.ocr_model_dir !== undefined ? src.ocr_model_dir : (next.ocr_model_dir || '')).trim();
    next.ocr_model_dir_accurate = String(
      src.ocr_model_dir_accurate !== undefined ? src.ocr_model_dir_accurate : (next.ocr_model_dir_accurate || ''),
    ).trim();
    const vlmSrc = src.ocr_vlm && typeof src.ocr_vlm === 'object' ? src.ocr_vlm : {};
    next.ocr_vlm = {
      enabled: Boolean(vlmSrc.enabled),
      base_url: String(vlmSrc.base_url !== undefined ? vlmSrc.base_url : DEFAULT_OCR_VLM.base_url).trim().replace(/\/+$/, ''),
      api_key: String(vlmSrc.api_key !== undefined ? vlmSrc.api_key : '').trim(),
      model: String(vlmSrc.model !== undefined ? vlmSrc.model : DEFAULT_OCR_VLM.model).trim(),
      timeout_ms: clamp(vlmSrc.timeout_ms, 2000, 180000, DEFAULT_OCR_VLM.timeout_ms),
      max_tokens: clamp(vlmSrc.max_tokens, 64, 8192, DEFAULT_OCR_VLM.max_tokens),
      prompt: String(vlmSrc.prompt !== undefined ? vlmSrc.prompt : '').trim().slice(0, 2000),
    };
    next.close_to_tray = src.close_to_tray !== undefined ? Boolean(src.close_to_tray) : (next.close_to_tray !== false);
    next.auto_start = src.auto_start !== undefined ? Boolean(src.auto_start) : Boolean(next.auto_start);
    next.start_minimized = src.start_minimized !== undefined ? Boolean(src.start_minimized) : (next.start_minimized !== false);
    next.focus_before_input = !!next.focus_before_input;
    next.use_scancode = !!next.use_scancode;
    next.catalog_paths = Object.fromEntries(Object.entries(src.catalog_paths || {}).filter(
      ([id, file]) => id.trim() && !['__proto__', 'constructor', 'prototype'].includes(id) && typeof file === 'string' && file.trim(),
    ));

    const hkSrc = src.hotkeys && typeof src.hotkeys === 'object' ? src.hotkeys : {};
    const normHk = (k) => normalizeHotkeyCombo(hkSrc[k] !== undefined ? hkSrc[k] : DEFAULT_HOTKEYS[k]);
    next.hotkeys = {
      enabled: hkSrc.enabled !== false,
      toggle_pause: normHk('toggle_pause'),
      stop_active: normHk('stop_active'),
      stop_all: normHk('stop_all'),
      capture_target: normHk('capture_target'),
      capture_focused: normHk('capture_focused'),
      capture_focused_add: normHk('capture_focused_add'),
      toggle_demo_record: normHk('toggle_demo_record'),
      toggle_uigraph_record: normHk('toggle_uigraph_record'),
      uigraph_capture_screen: normHk('uigraph_capture_screen'),
      uigraph_capture_standalone: normHk('uigraph_capture_standalone'),
      uigraph_undo_step: normHk('uigraph_undo_step'),
    };

    const huSrc = src.humanize && typeof src.humanize === 'object' ? src.humanize : {};
    const huMode = String(huSrc.mode || 'off').trim().toLowerCase();
    if (HUMANIZE_PRESET_MAP[huMode]) {
      next.humanize = { ...HUMANIZE_PRESET_MAP[huMode] };
    } else if (huMode === 'custom') {
      const preMin = clamp(huSrc.preDelayMinMs, 0, 2000, 0);
      const preMax = clamp(huSrc.preDelayMaxMs, preMin, 3000, preMin);
      next.humanize = {
        mode: 'custom',
        jitterPx: clamp(huSrc.jitterPx, 0, 60, 0),
        timingPct: clamp(huSrc.timingPct, 0, 80, 0),
        holdJitterPct: clamp(huSrc.holdJitterPct, 0, 80, 0),
        preDelayMinMs: preMin,
        preDelayMaxMs: preMax,
        curveMove: !!huSrc.curveMove,
        curveDurationMs: clamp(huSrc.curveDurationMs, 0, 1500, 0),
        hoverApproach: !!huSrc.hoverApproach,
        hoverSteps: clamp(huSrc.hoverSteps, 0, 6, 0),
      };
    } else {
      next.humanize = { ...DEFAULT_HUMANIZE };
    }
    return next;
  }

  function inferLegacyVision(modelId, kind = 'openai', fallbackVision = 'auto') {
    if (fallbackVision === true) return true;
    if (fallbackVision === false) return false;
    const id = String(modelId || '').toLowerCase();
    if (kind === 'anthropic' || kind === 'gemini') return !/(embedding|imagen|tts|whisper)/i.test(id);
    if (/(deepseek-(chat|reasoner|coder|v3|r1|v4-pro)|qwen.*coder|kimi-k2|embedding)/i.test(id)) return false;
    return /(vl|vision|4o|4\.1|4\.5|gpt-5|gpt-6|claude|gemini|grok|pixtral|llava|internvl|glm-4v|glm-4\.5v|step-1v|deepseek-flash)/i.test(id);
  }

  function normalizeProviderModels(rawModels, fallbackModel = '', fallbackCtx = 0, fallbackVision = 'auto', kind = 'openai', fallbackMeta = null) {
    const out = [];
    const seen = new Set();
    const list = Array.isArray(rawModels) ? rawModels : [];
    for (const m of list) {
      if (!m) continue;
      const obj = typeof m === 'string' ? { id: m } : m;
      const id = String(obj.id || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const ctx = Number(obj.context_window || obj.contextWindow || 0);
      const normCtx = Number.isFinite(ctx) && ctx >= 4096 ? Math.min(4000000, Math.trunc(ctx)) : 128000;
      const maxCtxRaw = Number(obj.max_context_window || obj.maxContextWindow || 0);
      const maxCtx = Number.isFinite(maxCtxRaw) && maxCtxRaw >= 4096 ? Math.max(normCtx, Math.min(4000000, Math.trunc(maxCtxRaw))) : normCtx;
      const maxOutRaw = Number(obj.max_output_tokens || obj.maxOutputTokens || 0);
      const maxOut = Number.isFinite(maxOutRaw) && maxOutRaw >= 256 ? Math.min(1000000, Math.trunc(maxOutRaw)) : 0;
      const efforts = Array.isArray(obj.efforts)
        ? obj.efforts.map((e) => String(e || '').trim()).filter(Boolean)
        : [];
      const acrRaw = obj.auto_compact_ratio;
      const acr = acrRaw !== null && acrRaw !== undefined && acrRaw !== '' && Number.isFinite(Number(acrRaw))
        ? Math.max(0.4, Math.min(0.95, Number(acrRaw)))
        : null;
      const pricing = obj.pricing && typeof obj.pricing === 'object' ? obj.pricing : null;
      const modalities = obj.modalities && typeof obj.modalities === 'object' ? obj.modalities : null;
      const wireApi = ['auto', 'chat_completions', 'responses'].includes(obj.wire_api) ? obj.wire_api : 'auto';
      out.push({
        id,
        name: String(obj.name || id).trim() || id,
        enabled: obj.enabled !== false,
        context_window: normCtx,
        max_context_window: maxCtx,
        ...(maxOut ? { max_output_tokens: maxOut } : {}),
        supports_vision: obj.supports_vision === true || obj.supports_vision === false
          ? Boolean(obj.supports_vision)
          : inferLegacyVision(id, kind, fallbackVision),
        reasoning: Boolean(obj.reasoning || efforts.length > 0),
        supports_fast_mode: Boolean(obj.supports_fast_mode),
        ...(wireApi !== 'auto' ? { wire_api: wireApi } : {}),
        ...(modalities ? { modalities } : {}),
        ...(pricing ? { pricing } : {}),
        ...(acr !== null ? { auto_compact_ratio: acr } : {}),
        ...(efforts.length ? { efforts, default_effort: String(obj.default_effort || efforts[0]) } : (obj.default_effort ? { default_effort: String(obj.default_effort) } : {})),
        source: String(obj.source || 'preset'),
      });
    }
    const fb = String(fallbackModel || '').trim();
    if (out.length === 0 && fb) {
      const legacyReasoning = fallbackMeta?.reasoning !== undefined
        ? Boolean(fallbackMeta.reasoning)
        : /(reasoner|r1|thinking|o1|o3|o4|v4|deepseek-flash|gpt-5|gpt-6|claude|gemini-3|gemini-4)/i.test(fb);
      const legacyEffort = String(fallbackMeta?.reasoning_effort || fallbackMeta?.default_effort || '').trim();
      const legacyMaxOut = Number(fallbackMeta?.max_output_tokens || 0);
      out.push({
        id: fb,
        name: fb,
        enabled: true,
        context_window: Number.isFinite(Number(fallbackCtx)) && Number(fallbackCtx) >= 4096 ? Math.trunc(Number(fallbackCtx)) : 128000,
        ...(Number.isFinite(legacyMaxOut) && legacyMaxOut >= 256 ? { max_output_tokens: Math.trunc(legacyMaxOut) } : {}),
        supports_vision: inferLegacyVision(fb, kind, fallbackVision),
        reasoning: legacyReasoning,
        ...(legacyEffort ? { default_effort: legacyEffort } : {}),
        source: 'legacy',
      });
    }
    return out;
  }

  function hydrateProvider(raw) {
    const p = { ...(raw || {}) };
    p.enabled = p.enabled !== false;
    p.models = normalizeProviderModels(p.models, p.model, p.context_window, p.supports_vision, p.kind, p);
    if (!p.model && p.models.length) {
      p.model = (p.models.find((m) => m.enabled) || p.models[0]).id;
    }
    return p;
  }

  function loadConfig() {
    ensureDirs();
    const base = defaultConfig();
    if (!fs.existsSync(CONFIG_PATH)) return base;
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return base;
      const loaded = {
        providers: Array.isArray(parsed.providers) ? parsed.providers.map(hydrateProvider) : [],
        active_provider: String(parsed.active_provider || ''),
        assistant: { ...DEFAULT_ASSISTANT, ...(parsed.assistant || {}) },
        agent_bridge: sanitizeAgentBridge(parsed.agent_bridge),
        supervisor: sanitizeSupervisor(parsed.supervisor),
        settings: sanitizeSettings(parsed.settings),
      };
      const hkMig = migrateLegacyHotkeyConflicts(loaded.settings.hotkeys);
      if (hkMig.migrated.length > 0) {
        loaded.settings.hotkeys = hkMig.hotkeys;
        try {
          const tmp = `${CONFIG_PATH}.tmp.${process.pid}.${Date.now()}`;
          fs.writeFileSync(tmp, JSON.stringify(loaded, null, 2), 'utf8');
          fs.renameSync(tmp, CONFIG_PATH);
        } catch { /* ignore */ }
      }
      return loaded;
    } catch {
      return base;
    }
  }

  function maskKey(key) {
    const s = String(key || '').trim();
    if (!s) return '';
    if (s.length <= 8) return `${s.slice(0, 2)}****`;
    return `${s.slice(0, 4)}****${s.slice(-4)}`;
  }

  function publicConfig() {
    const cfg = loadConfig();
    const rawVlmKey = String(cfg.settings?.ocr_vlm?.api_key || '').trim();
    return {
      ...cfg,
      settings: {
        ...cfg.settings,
        ocr_vlm: {
          ...(cfg.settings?.ocr_vlm || DEFAULT_OCR_VLM),
          has_key: Boolean(rawVlmKey),
          api_key: rawVlmKey ? maskKey(rawVlmKey) : '',
        },
      },
      providers: cfg.providers.map((p) => {
        const rawKey = String(p.api_key || '').trim();
        return {
          ...p,
          has_key: Boolean(rawKey),
          api_key: rawKey ? maskKey(rawKey) : '',
        };
      }),
    };
  }

  function saveConfig(payload = {}) {
    ensureDirs();
    const current = loadConfig();
    const existingKeys = new Map(
      current.providers.map((p) => [String(p.id || ''), String(p.api_key || '')]),
    );

    let providers = current.providers;
    if (Array.isArray(payload.providers)) {
      providers = payload.providers.map((p) => {
        const item = { ...(p || {}) };
        const id = String(item.id || '').trim() || `prov_${Math.random().toString(16).slice(2, 10)}`;
        item.id = id;
        item.preset_id = String(item.preset_id || '').trim();
        item.name = String(item.name || '未命名配置');
        item.kind = ['openai', 'anthropic', 'gemini'].includes(item.kind) ? item.kind : 'openai';
        item.base_url = String(item.base_url || '').trim();
        item.models_url = String(item.models_url || '').trim();
        item.docs_url = String(item.docs_url || '').trim();
        item.region = String(item.region || '').trim();
        item.enabled = item.enabled !== false;
        item.model = String(item.model || '').trim();
        item.temperature = Number.isFinite(Number(item.temperature)) ? Number(item.temperature) : 0.2;
        item.max_tokens = Number.isFinite(Number(item.max_tokens)) ? Math.max(256, Math.min(65536, Math.trunc(Number(item.max_tokens)))) : 4096;
        if (item.context_window !== undefined && item.context_window !== '' && Number.isFinite(Number(item.context_window))) {
          item.context_window = Math.max(4096, Math.min(2000000, Math.trunc(Number(item.context_window))));
        } else {
          delete item.context_window;
        }
        if (item.supports_vision === true || item.supports_vision === false) {
          item.supports_vision = Boolean(item.supports_vision);
        } else {
          item.supports_vision = 'auto';
        }
        item.prompt_caching = item.prompt_caching !== false;
        item.models = normalizeProviderModels(item.models, item.model, item.context_window, item.supports_vision, item.kind);
        if (item.models.length > 0 && (!item.model || !item.models.some((m) => m.id === item.model))) {
          item.model = (item.models.find((m) => m.enabled) || item.models[0]).id;
        }
        if (item._clear_key) {
          item.api_key = '';
        } else if (item.api_key === '__KEEP__') {
          item.api_key = existingKeys.get(id) || '';
        } else {
          item.api_key = String(item.api_key || '').trim();
        }
        delete item._clear_key;
        delete item._clearKey;
        delete item._hasKey;
        delete item._keyMask;
        delete item.has_key;
        return item;
      });
    }

    const active_provider = payload.active_provider !== undefined
      ? String(payload.active_provider || '')
      : current.active_provider;

    const assistant = payload.assistant && typeof payload.assistant === 'object'
      ? { ...DEFAULT_ASSISTANT, ...current.assistant, ...payload.assistant }
      : current.assistant;
    assistant.max_tool_rounds = Math.max(1, Math.min(500, Math.trunc(Number(assistant.max_tool_rounds) || 250)));
    if (!['plan', 'act', 'goal'].includes(assistant.default_mode)) assistant.default_mode = 'act';
    if (!['auto_read_confirm_exec', 'confirm_all_writes', 'auto_all', 'full_auto'].includes(assistant.approval_policy)) {
      assistant.approval_policy = 'auto_read_confirm_exec';
    }
    assistant.max_inline_images = Math.max(1, Math.min(8, Math.trunc(Number(assistant.max_inline_images) || 3)));
    const acr = Number(assistant.auto_compact_ratio);
    assistant.auto_compact_ratio = Number.isFinite(acr) ? Math.max(0.4, Math.min(0.92, acr)) : 0.75;
    assistant.enable_web_fetch = Boolean(assistant.enable_web_fetch);

    const agent_bridge = payload.agent_bridge && typeof payload.agent_bridge === 'object'
      ? sanitizeAgentBridge({ ...current.agent_bridge, ...payload.agent_bridge })
      : current.agent_bridge;

    const supervisor = payload.supervisor && typeof payload.supervisor === 'object'
      ? sanitizeSupervisor({ ...current.supervisor, ...payload.supervisor })
      : current.supervisor;

    const rawSettings = payload.settings && typeof payload.settings === 'object'
      ? { ...current.settings, ...payload.settings }
      : null;
    if (rawSettings && payload.settings.ocr_vlm && typeof payload.settings.ocr_vlm === 'object') {
      const incomingVlm = { ...(current.settings?.ocr_vlm || DEFAULT_OCR_VLM), ...payload.settings.ocr_vlm };
      if (incomingVlm._clear_key) incomingVlm.api_key = '';
      else if (incomingVlm.api_key === '__KEEP__') incomingVlm.api_key = String(current.settings?.ocr_vlm?.api_key || '');
      delete incomingVlm._clear_key;
      delete incomingVlm.has_key;
      rawSettings.ocr_vlm = incomingVlm;
    }
    if (rawSettings?.capture_mode && !CAPTURE_MODES.includes(rawSettings.capture_mode)) {
      throw new Error('无效 capture_mode，支持 ' + CAPTURE_MODES.join(' / '));
    }
    const settings = rawSettings ? sanitizeSettings(rawSettings) : current.settings;

    const next = { providers, active_provider, assistant, agent_bridge, supervisor, settings };
    const temp = CONFIG_PATH + '.tmp.' + process.pid;
    try {
      fs.writeFileSync(temp, JSON.stringify(next, null, 2), 'utf8');
      fs.renameSync(temp, CONFIG_PATH);
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
    return publicConfig();
  }

  function resolveProviderInput(rawProvider) {
    if (!rawProvider || typeof rawProvider !== 'object') return null;
    const item = { ...rawProvider };
    if (item.api_key === '__KEEP__') {
      const cfg = loadConfig();
      const match = cfg.providers.find((p) => p.id === item.id);
      item.api_key = match ? String(match.api_key || '') : '';
    }
    return item;
  }

  function getProvider(providerId = '', modelId = '') {
    const cfg = loadConfig();
    const id = String(providerId || cfg.active_provider || '').trim();
    let hit = id ? cfg.providers.find((p) => p.id === id) : null;
    if (!hit) hit = cfg.providers.find((p) => p.enabled !== false) || cfg.providers[0] || null;
    if (!hit) return null;
    const reqModel = String(modelId || '').trim();
    const models = Array.isArray(hit.models) ? hit.models : [];
    const matchedModel = (reqModel && models.find((m) => m.id === reqModel))
      || models.find((m) => m.id === hit.model)
      || models.find((m) => m.enabled)
      || models[0]
      || null;
    if (!matchedModel) return hit;
    return {
      ...hit,
      model: reqModel || matchedModel.id || hit.model,
      model_name: matchedModel.name || reqModel || matchedModel.id,
      context_window: matchedModel.context_window || hit.context_window,
      max_context_window: matchedModel.max_context_window || matchedModel.context_window || hit.context_window,
      ...(matchedModel.max_output_tokens ? { max_output_tokens: matchedModel.max_output_tokens } : {}),
      supports_vision: matchedModel.supports_vision !== undefined ? matchedModel.supports_vision : hit.supports_vision,
      reasoning: Boolean(matchedModel.reasoning),
      efforts: matchedModel.efforts || [],
      default_effort: matchedModel.default_effort || '',
      reasoning_effort: matchedModel.default_effort || '',
      ...(matchedModel.auto_compact_ratio ? { auto_compact_ratio: matchedModel.auto_compact_ratio } : {}),
      ...(matchedModel.wire_api ? { wire_api: matchedModel.wire_api } : {}),
      ...(matchedModel.pricing ? { pricing: matchedModel.pricing } : {}),
      ...(matchedModel.modalities ? { modalities: matchedModel.modalities } : {}),
    };
  }

  function getAssistantProvider(providerId = '', modelId = '') {
    const cfg = loadConfig();
    const pref = String(providerId || cfg.assistant?.provider_id || '').trim();
    const prefModel = String(modelId || cfg.assistant?.model_id || '').trim();
    return getProvider(pref, prefModel);
  }

  function getSettings() {
    return loadConfig().settings;
  }

  function getSupervisorConfig() {
    return loadConfig().supervisor;
  }

  function getAgentBridgeConfig() {
    return loadConfig().agent_bridge;
  }

  return {
    DATA_DIR,
    CONFIG_PATH,
    ensureDirs,
    loadConfig,
    publicConfig,
    saveConfig,
    resolveProviderInput,
    getProvider,
    getAssistantProvider,
    getSettings,
    getSupervisorConfig,
    getAgentBridgeConfig,
    sanitizeSupervisor,
    sanitizeAgentBridge,
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  DEFAULT_OCR_VLM,
  DEFAULT_HOTKEYS,
  DEFAULT_HUMANIZE,
  DEFAULT_ASSISTANT,
  DEFAULT_AGENT_BRIDGE,
  DEFAULT_SUPERVISOR,
  resolveDataDir,
  createConfigStore,
};
