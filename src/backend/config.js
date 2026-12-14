'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_HOTKEYS = {
  enabled: true,
  toggle_pause: 'F9',
  stop_active: 'F10',
  stop_all: 'Ctrl+F10',
  capture_target: 'Ctrl+Alt+1',
  capture_focused: 'Ctrl+Alt+2',
  capture_focused_add: 'Ctrl+Alt+3',
  toggle_demo_record: 'F8',
};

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
  ap_products_catalog_path: 'ap_products_catalog.csv',
  hotkeys: { ...DEFAULT_HOTKEYS },
  humanize: { ...DEFAULT_HUMANIZE },
};

const DEFAULT_ASSISTANT = {
  provider_id: '',
  temperature: 0.2,
  max_tool_rounds: 30,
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
    if (!['auto', 'printwindow', 'bitblt', 'screen'].includes(next.capture_mode)) next.capture_mode = 'auto';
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
    next.ap_products_catalog_path = String(
      src.ap_products_catalog_path !== undefined
        ? src.ap_products_catalog_path
        : DEFAULT_SETTINGS.ap_products_catalog_path,
    ).trim() || DEFAULT_SETTINGS.ap_products_catalog_path;

    const hkSrc = src.hotkeys && typeof src.hotkeys === 'object' ? src.hotkeys : {};
    next.hotkeys = {
      enabled: hkSrc.enabled !== false,
      toggle_pause: String(hkSrc.toggle_pause !== undefined ? hkSrc.toggle_pause : DEFAULT_HOTKEYS.toggle_pause).trim(),
      stop_active: String(hkSrc.stop_active !== undefined ? hkSrc.stop_active : DEFAULT_HOTKEYS.stop_active).trim(),
      stop_all: String(hkSrc.stop_all !== undefined ? hkSrc.stop_all : DEFAULT_HOTKEYS.stop_all).trim(),
      capture_target: String(hkSrc.capture_target !== undefined ? hkSrc.capture_target : DEFAULT_HOTKEYS.capture_target).trim(),
      capture_focused: String(hkSrc.capture_focused !== undefined ? hkSrc.capture_focused : DEFAULT_HOTKEYS.capture_focused).trim(),
      capture_focused_add: String(hkSrc.capture_focused_add !== undefined ? hkSrc.capture_focused_add : DEFAULT_HOTKEYS.capture_focused_add).trim(),
      toggle_demo_record: String(hkSrc.toggle_demo_record !== undefined ? hkSrc.toggle_demo_record : DEFAULT_HOTKEYS.toggle_demo_record).trim(),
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

  function loadConfig() {
    ensureDirs();
    const base = defaultConfig();
    if (!fs.existsSync(CONFIG_PATH)) return base;
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return base;
      return {
        providers: Array.isArray(parsed.providers) ? parsed.providers : [],
        active_provider: String(parsed.active_provider || ''),
        assistant: { ...DEFAULT_ASSISTANT, ...(parsed.assistant || {}) },
        agent_bridge: sanitizeAgentBridge(parsed.agent_bridge),
        supervisor: sanitizeSupervisor(parsed.supervisor),
        settings: sanitizeSettings(parsed.settings),
      };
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
        item.name = String(item.name || '未命名配置');
        item.kind = ['openai', 'anthropic', 'gemini'].includes(item.kind) ? item.kind : 'openai';
        item.base_url = String(item.base_url || '').trim();
        item.model = String(item.model || '').trim();
        item.temperature = Number.isFinite(Number(item.temperature)) ? Number(item.temperature) : 0.2;
        item.max_tokens = Number.isFinite(Number(item.max_tokens)) ? Math.trunc(Number(item.max_tokens)) : 2048;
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
    assistant.max_tool_rounds = Math.max(1, Math.min(60, Math.trunc(Number(assistant.max_tool_rounds) || 30)));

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
    const settings = rawSettings ? sanitizeSettings(rawSettings) : current.settings;

    const next = { providers, active_provider, assistant, agent_bridge, supervisor, settings };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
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

  function getProvider(providerId = '') {
    const cfg = loadConfig();
    const id = String(providerId || cfg.active_provider || '').trim();
    if (id) {
      const hit = cfg.providers.find((p) => p.id === id);
      if (hit) return hit;
    }
    return cfg.providers[0] || null;
  }

  function getAssistantProvider() {
    const cfg = loadConfig();
    const pref = String(cfg.assistant?.provider_id || '').trim();
    return getProvider(pref);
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
