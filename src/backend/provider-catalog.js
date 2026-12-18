'use strict';

const fs = require('node:fs');
const path = require('node:path');

const BUNDLED_DIR = path.resolve(__dirname, '../shared/cindy-catalog');
const UPSTREAM_PROVIDERS_URL = 'https://raw.githubusercontent.com/makecindy/cindy/main/packages/model-providers/catalog/providers.json';
const UPSTREAM_REGISTRY_URL = 'https://raw.githubusercontent.com/makecindy/cindy/main/packages/model-providers/catalog/model-registry.json';

// Supplemental official BYOK API-key presets alongside bundled community presets.
const EXTRA_BYOK_PRESETS = [
  {
    id: 'openai-api',
    name: 'OpenAI 官方 API',
    name_en: 'OpenAI API',
    kind: 'openai',
    base_url: 'https://api.openai.com/v1',
    models_url: 'https://api.openai.com/v1/models',
    docs_url: 'https://platform.openai.com/api-keys',
    region: 'global',
    category: 'global',
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', enabled: true, context_window: 1050000, max_context_window: 1050000, max_output_tokens: 128000, supports_vision: true, reasoning: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
      { id: 'gpt-5.4', name: 'GPT-5.4', enabled: true, context_window: 400000, max_context_window: 400000, max_output_tokens: 128000, supports_vision: true, reasoning: true, efforts: ['low', 'medium', 'high', 'xhigh'], default_effort: 'medium' },
      { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', enabled: false, context_window: 400000, max_context_window: 400000, max_output_tokens: 128000, supports_vision: true, reasoning: true, efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
      { id: 'gpt-4.1', name: 'GPT-4.1', enabled: false, context_window: 1000000, max_context_window: 1000000, max_output_tokens: 32768, supports_vision: true, reasoning: false },
    ],
  },
  {
    id: 'anthropic-api',
    name: 'Anthropic Claude API',
    name_en: 'Anthropic API',
    kind: 'anthropic',
    base_url: 'https://api.anthropic.com',
    models_url: 'https://api.anthropic.com/v1/models',
    docs_url: 'https://console.anthropic.com/settings/keys',
    region: 'global',
    category: 'global',
    models: [
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', enabled: true, context_window: 200000, max_context_window: 1000000, max_output_tokens: 64000, supports_vision: true, reasoning: true, efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', enabled: true, context_window: 200000, max_context_window: 1000000, max_output_tokens: 128000, supports_vision: true, reasoning: true, efforts: ['low', 'medium', 'high', 'max'], default_effort: 'high' },
      { id: 'claude-sonnet-4-20250514', name: 'Claude Sonnet 4', enabled: false, context_window: 200000, max_context_window: 200000, max_output_tokens: 64000, supports_vision: true, reasoning: true, efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
    ],
  },
  {
    id: 'ollama-local',
    name: 'Ollama 本地模型（免 Key）',
    name_en: 'Ollama Local',
    kind: 'openai',
    base_url: 'http://127.0.0.1:11434/v1',
    models_url: 'http://127.0.0.1:11434/v1/models',
    docs_url: 'https://ollama.com',
    region: 'local',
    category: 'local',
    local: true,
    models: [],
  },
  {
    id: 'xai-api',
    name: 'xAI Grok API',
    name_en: 'xAI API',
    kind: 'openai',
    base_url: 'https://api.x.ai/v1',
    models_url: 'https://api.x.ai/v1/models',
    docs_url: 'https://console.x.ai',
    region: 'global',
    category: 'global',
    models: [
      { id: 'grok-4', name: 'Grok 4', enabled: true, context_window: 256000, supports_vision: true, reasoning: true },
    ],
  },
];

const LOCAL_PRESET_IDS = new Set(['ollama-local', 'lmstudio', 'llamacpp', 'vllm']);
const CN_HINT_RE = /cn|中国|智谱|百炼|火山|硅基|腾讯|小米|阶跃|kimi|minimax|deepseek|iflytek|tokenrhythm/i;

function safeReadJson(fp) {
  try {
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch {
    return null;
  }
}

function extractReferencePricing(priceGroups) {
  if (!Array.isArray(priceGroups) || priceGroups.length === 0) return undefined;
  const preferred = priceGroups.find((g) => g?.id === 'cn' || g?.id === 'china')
    || priceGroups.find((g) => g?.id === 'global')
    || priceGroups[0];
  const prices = Array.isArray(preferred?.prices) ? preferred.prices : [];
  const std = prices.find((p) => p && (!p.variant || p.variant === 'standard')) || prices[0];
  if (!std || (std.inputPerMtok === undefined && std.outputPerMtok === undefined)) return undefined;
  return {
    currency: String(std.currency || 'USD').toUpperCase(),
    ...(std.inputPerMtok !== undefined ? { input: Number(std.inputPerMtok) } : {}),
    ...(std.outputPerMtok !== undefined ? { output: Number(std.outputPerMtok) } : {}),
    ...(std.cacheReadPerMtok !== undefined ? { cacheRead: Number(std.cacheReadPerMtok) } : {}),
    ...(std.cacheWritePerMtok !== undefined ? { cacheWrite: Number(std.cacheWritePerMtok) } : {}),
  };
}

function buildCompactModelIndex(regObj) {
  const index = {};
  const baseById = new Map();

  const normalizeEntry = (srcName, meta = {}, fallback = {}) => {
    const ctx = Number(
      meta.contextWindow || meta.context_window || fallback.contextWindow || 0,
    ) || undefined;
    const maxOut = Number(
      meta.maxOutputTokens || meta.max_output_tokens || fallback.maxOutputTokens || 0,
    ) || undefined;
    const vis = meta.supportsImageInput !== undefined
      ? Boolean(meta.supportsImageInput)
      : (Array.isArray(meta.modalities?.input)
        ? meta.modalities.input.includes('image')
        : (fallback.supportsImageInput !== undefined ? Boolean(fallback.supportsImageInput) : undefined));
    const efforts = Array.isArray(meta.efforts) && meta.efforts.length
      ? meta.efforts
      : (Array.isArray(fallback.efforts) && fallback.efforts.length ? fallback.efforts : undefined);
    const defaultEffort = meta.defaultEffort || fallback.defaultEffort || (efforts ? efforts[Math.floor(efforts.length / 2)] : undefined);
    const reasoning = Boolean(meta.reasoning || fallback.reasoning || (efforts && efforts.length));
    const supportsFastMode = meta.supportsFastMode !== undefined
      ? Boolean(meta.supportsFastMode)
      : (fallback.supportsFastMode !== undefined ? Boolean(fallback.supportsFastMode) : undefined);
    const modalities = meta.modalities || fallback.modalities || undefined;
    const pricing = meta.pricing || fallback.pricing || undefined;
    return {
      name: srcName || meta.name || fallback.name || '',
      ...(ctx ? { contextWindow: ctx } : {}),
      ...(maxOut ? { maxOutputTokens: maxOut } : {}),
      ...(vis !== undefined ? { supportsImageInput: vis } : {}),
      ...(supportsFastMode !== undefined ? { supportsFastMode } : {}),
      ...(modalities ? { modalities } : {}),
      ...(pricing ? { pricing } : {}),
      ...(efforts ? { reasoning: true, efforts, defaultEffort } : (reasoning ? { reasoning: true } : {})),
    };
  };

  const put = (key, entry, overwrite = false) => {
    const k = String(key || '').trim().toLowerCase();
    if (!k) return;
    if (overwrite || !index[k]) {
      index[k] = entry;
    } else {
      const merged = {
        ...entry,
        ...index[k],
      };
      if (!merged.contextWindow && entry.contextWindow) merged.contextWindow = entry.contextWindow;
      if (!merged.maxOutputTokens && entry.maxOutputTokens) merged.maxOutputTokens = entry.maxOutputTokens;
      if (merged.supportsImageInput === undefined && entry.supportsImageInput !== undefined) merged.supportsImageInput = entry.supportsImageInput;
      if (merged.supportsFastMode === undefined && entry.supportsFastMode !== undefined) merged.supportsFastMode = entry.supportsFastMode;
      if (!merged.modalities && entry.modalities) merged.modalities = entry.modalities;
      if (!merged.pricing && entry.pricing) merged.pricing = entry.pricing;
      if (!merged.efforts && entry.efforts) merged.efforts = entry.efforts;
      if (!merged.defaultEffort && entry.defaultEffort) merged.defaultEffort = entry.defaultEffort;
      if (!merged.reasoning && entry.reasoning) merged.reasoning = true;
      index[k] = merged;
    }
  };

  // 1. Canonical baseModels (authoritative source of contextWindow, maxOutputTokens, supportsImageInput, efforts, pricing)
  const baseList = Array.isArray(regObj?.baseModels) ? regObj.baseModels : [];
  for (const b of baseList) {
    if (!b || !b.id) continue;
    const rawId = String(b.id);
    const shortId = rawId.includes('/') ? rawId.slice(rawId.indexOf('/') + 1) : rawId;
    const pricing = extractReferencePricing(b.referencePriceGroups);
    const entry = normalizeEntry(b.defaults?.name || b.name || shortId, { ...(b.defaults || b), ...(pricing ? { pricing } : {}) });
    baseById.set(rawId.toLowerCase(), entry);
    baseById.set(shortId.toLowerCase(), entry);
    put(rawId, entry, true);
    put(shortId, entry, false);
    for (const al of b.aliases || []) {
      if (al) {
        baseById.set(String(al).toLowerCase(), entry);
        put(al, entry, false);
      }
    }
  }

  // 2. Routed models (join with baseModels via modelRef + perAgent + routes overrides)
  const list = Array.isArray(regObj?.models) ? regObj.models : [];
  for (const m of list) {
    if (!m || !m.id) continue;
    const rawId = String(m.id);
    const shortId = rawId.includes('/') ? rawId.slice(rawId.indexOf('/') + 1) : rawId;
    const refKey = String(m.modelRef || '').toLowerCase();
    const baseEntry = baseById.get(refKey) || baseById.get(rawId.toLowerCase()) || baseById.get(shortId.toLowerCase()) || {};
    const piMeta = m.perAgent?.pi || m.perAgent?.codex || m.perAgent?.['claude-code'] || {};
    const route0 = m.routes?.[0] || {};
    const mergedMeta = {
      ...(route0.defaults || {}),
      ...piMeta,
      ...(route0.forceOverrides || {}),
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxOutputTokens ? { maxOutputTokens: m.maxOutputTokens } : {}),
      ...(m.supportsImageInput !== undefined ? { supportsImageInput: m.supportsImageInput } : {}),
      ...(m.modalities ? { modalities: m.modalities } : {}),
      ...(Array.isArray(m.efforts) && m.efforts.length ? { efforts: m.efforts } : {}),
      ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
      ...(m.reasoning ? { reasoning: true } : {}),
    };
    const entry = normalizeEntry(m.name || baseEntry.name || shortId, mergedMeta, baseEntry);
    put(rawId, entry, true);
    put(shortId, entry, false);
    for (const rt of m.routes || []) {
      if (rt?.modelId) {
        const rtEntry = rt.forceOverrides
          ? normalizeEntry(entry.name, { ...entry, ...rt.forceOverrides }, baseEntry)
          : entry;
        put(rt.modelId, rtEntry, false);
      }
    }
  }

  // 3. Local models (Ollama / LM Studio etc.)
  const localList = Array.isArray(regObj?.localModels) ? regObj.localModels : [];
  for (const lm of localList) {
    if (!lm || !lm.id) continue;
    const entry = normalizeEntry(lm.name || lm.id, lm.defaults || lm);
    put(lm.id, entry, false);
  }

  return {
    schemaVersion: regObj?.schemaVersion || 6,
    updatedAt: regObj?.updatedAt || new Date().toISOString(),
    source: 'builtin-catalog',
    count: Object.keys(index).length,
    models: index,
  };
}

function createProviderCatalog({ dataDir = '' } = {}) {
  const overrideDir = dataDir ? path.join(path.resolve(dataDir), 'cindy-catalog') : '';
  let cached = null;

  function loadRaw() {
    if (cached) return cached;
    const ovProv = overrideDir ? safeReadJson(path.join(overrideDir, 'providers.json')) : null;
    const ovIdx = overrideDir ? safeReadJson(path.join(overrideDir, 'model-index.json')) : null;
    const prov = ovProv || safeReadJson(path.join(BUNDLED_DIR, 'providers.json')) || { presets: [] };
    const idx = ovIdx || safeReadJson(path.join(BUNDLED_DIR, 'model-index.json')) || { models: {}, updatedAt: '' };
    cached = {
      prov,
      idx,
      synced: Boolean(ovProv || ovIdx),
      updated_at: idx.updatedAt || '',
    };
    return cached;
  }

  function enrichModelMeta(modelId, base = {}) {
    const { idx } = loadRaw();
    const id = String(modelId || base.id || '').trim();
    const low = id.toLowerCase();
    const shortLow = low.includes('/') ? low.slice(low.indexOf('/') + 1) : low;
    const hit = idx.models?.[low] || idx.models?.[shortLow] || null;

    const piOv = base.engineOverrides?.pi || {};
    const efforts = Array.isArray(base.efforts) && base.efforts.length
      ? base.efforts
      : (Array.isArray(piOv.reasoningEfforts) && piOv.reasoningEfforts.length
        ? piOv.reasoningEfforts
        : (Array.isArray(hit?.efforts) ? hit.efforts : []));

    const maxCtx = Number(base.max_context_window || hit?.contextWindow || base.contextWindow || base.context_window || 0) || 128000;
    const ctx = Number(base.context_window || base.contextWindow || hit?.contextWindow || 0) || maxCtx;
    const maxOut = Number(base.max_output_tokens || base.maxOutputTokens || hit?.maxOutputTokens || 0) || 0;
    let vision;
    if (base.supports_vision === true || base.supports_vision === false) vision = base.supports_vision;
    else if (base.supportsImageInput === true || base.supportsImageInput === false) vision = base.supportsImageInput;
    else if (hit?.supportsImageInput === true || hit?.supportsImageInput === false) vision = hit.supportsImageInput;
    else vision = /(vl|vision|4o|4\.1|4\.5|gpt-5|gpt-6|claude|gemini|grok|pixtral|llava|internvl|glm-4v|glm-4\.5v|step-1v|flash)/i.test(id)
      && !/(deepseek-(chat|reasoner|coder|v3|r1|v4-pro)|qwen.*coder|kimi-k2)/i.test(id);

    const reasoning = Boolean(
      base.reasoning
      || piOv.reasoning
      || hit?.reasoning
      || efforts.length > 0
      || /(reasoner|r1|qwq|thinking|o1|o3|o4|gpt-5|gpt-6|claude|gemini-3|gemini-4|deepseek-v4|deepseek-flash)/i.test(id),
    );
    const effectiveEfforts = efforts.length ? efforts : (reasoning ? ['low', 'medium', 'high'] : []);
    const defaultEffort = base.default_effort || piOv.reasoningDefaultEffort || hit?.defaultEffort || (effectiveEfforts.includes('high') ? 'high' : (effectiveEfforts[0] || ''));
    const supportsFast = base.supports_fast_mode !== undefined ? Boolean(base.supports_fast_mode) : Boolean(hit?.supportsFastMode);
    const pricing = base.pricing || hit?.pricing || null;
    const modalities = base.modalities || hit?.modalities || {
      input: vision ? ['text', 'image'] : ['text'],
      output: ['text'],
    };

    const wireApi = base.wire_api
      || (hit?.nativeApi === 'openai-responses' ? 'responses' : '')
      || '';
    return {
      id,
      name: String(base.name || hit?.name || id).trim() || id,
      enabled: base.enabled !== undefined ? Boolean(base.enabled) : (base.defaultEnabled !== false),
      context_window: ctx,
      max_context_window: Math.max(ctx, maxCtx),
      ...(maxOut ? { max_output_tokens: maxOut } : {}),
      supports_vision: Boolean(vision),
      reasoning,
      supports_fast_mode: supportsFast,
      ...(wireApi ? { wire_api: wireApi } : {}),
      modalities,
      ...(pricing ? { pricing } : {}),
      ...(effectiveEfforts.length ? { efforts: effectiveEfforts, default_effort: defaultEffort } : {}),
      source: base.source || 'preset',
    };
  }

  function convertCatalogPreset(raw) {
    if (!raw || !raw.id) return null;
    const rt = raw.runtimes?.pi || raw.runtimes?.codex || raw.runtimes?.['claude-code'] || {};
    const wire = String(rt.wireProtocol || '').toLowerCase();
    const baseUrl = String(rt.baseUrl || '').trim();
    const modelsUrl = String(rt.modelsUrl || '').trim();
    let kind = 'openai';
    if (wire === 'anthropic-messages' || (!wire && /\/anthropic\/?$/i.test(baseUrl))) {
      kind = 'anthropic';
    } else if (wire === 'google-gemini' || (/generativelanguage\.googleapis\.com/i.test(baseUrl) && !/\/openai/i.test(baseUrl))) {
      kind = 'gemini';
    }

    const isLocal = LOCAL_PRESET_IDS.has(raw.id) || /127\.0\.0\.1|localhost/i.test(baseUrl);
    const isExplicitGlobal = raw.regionHint === 'global' || /\bglobal\b|international|overseas/i.test(`${raw.id} ${raw.name}`);
    const region = isLocal
      ? 'local'
      : (isExplicitGlobal
        ? 'global'
        : (raw.regionHint === 'cn' || CN_HINT_RE.test(`${raw.id} ${raw.name}`) ? 'cn' : 'global'));

    const models = (Array.isArray(raw.models) ? raw.models : [])
      .filter((m) => m && m.id)
      .map((m) => enrichModelMeta(m.id, { ...m, source: 'preset' }));

    return {
      id: raw.id,
      name: String(raw.name || raw.id),
      name_en: String(raw.nameEn || raw.name || raw.id),
      kind,
      base_url: baseUrl,
      models_url: modelsUrl || (baseUrl && !baseUrl.includes('{') ? `${baseUrl.replace(/\/+$/, '')}/models` : ''),
      docs_url: String(raw.docsUrl || ''),
      region,
      local: isLocal,
      base_url_editable: Boolean(rt.baseUrlEditable || baseUrl.includes('{')),
      prompt_caching: !isLocal,
      models,
      source: 'catalog',
    };
  }

  function listPresets() {
    const { prov, idx, synced, updated_at } = loadRaw();
    const catalogPresets = (Array.isArray(prov.presets) ? prov.presets : [])
      .map(convertCatalogPreset)
      .filter(Boolean);

    // Order popular CN + Global + Local presets cleanly at the top, preserving all 47 presets
    const PRIORITY_ORDER = [
      'deepseek', 'openai-api', 'anthropic-api', 'google-gemini-api', 'openrouter',
      'siliconflow-cn', 'aliyun-bailian-coding', 'aliyun-bailian-token-plan-cn',
      'volcengine-api', 'volcengine-coding-plan', 'zhipu-glm-cn', 'zhipu-coding-plan-cn',
      'moonshot-kimi-cn', 'moonshot-kimi-code', 'minimax-cn', 'tencentcloud-coding-plan',
      'xiaomi-mimo-api-cn', 'stepfun', 'opencode', 'ollama-local', 'lmstudio', 'vllm', 'llamacpp',
    ];
    const rankOf = (id) => {
      const i = PRIORITY_ORDER.indexOf(id);
      return i >= 0 ? i : 1000;
    };

    const byId = new Map();
    for (const p of EXTRA_BYOK_PRESETS) {
      byId.set(p.id, {
        ...p,
        models: (p.models || []).map((m) => enrichModelMeta(m.id, { ...m, source: 'preset' })),
        prompt_caching: !p.local,
        source: 'builtin',
      });
    }
    for (const p of catalogPresets) {
      if (!byId.has(p.id)) byId.set(p.id, p);
    }

    const presets = [...byId.values()].sort((a, b) => {
      const diff = rankOf(a.id) - rankOf(b.id);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, 'zh-CN');
    });

    return {
      presets,
      synced,
      updated_at,
      source: synced ? 'synced-catalog' : 'builtin-catalog',
      total: presets.length,
      model_index_count: Object.keys(idx?.models || {}).length,
    };
  }

  async function syncFromGithub({ timeoutMs = 20000 } = {}) {
    if (!overrideDir) return { ok: false, error: '未配置数据目录，无法保存同步目录' };
    const hdr = { 'User-Agent': 'meo-assistant-catalog-sync' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer.unref) timer.unref();
    try {
      const [provRes, regRes] = await Promise.all([
        fetch(UPSTREAM_PROVIDERS_URL, { headers: hdr, signal: controller.signal }),
        fetch(UPSTREAM_REGISTRY_URL, { headers: hdr, signal: controller.signal }),
      ]);
      if (!provRes.ok) return { ok: false, error: `拉取远程模型目录失败 (HTTP ${provRes.status})` };
      const provObj = await provRes.json();
      if (!Array.isArray(provObj?.presets)) return { ok: false, error: 'providers.json 格式无效' };
      fs.mkdirSync(overrideDir, { recursive: true });
      fs.writeFileSync(path.join(overrideDir, 'providers.json'), JSON.stringify(provObj, null, 2), 'utf8');

      let modelCount = 0;
      let updatedAt = '';
      if (regRes.ok) {
        const regObj = await regRes.json();
        const compact = buildCompactModelIndex(regObj);
        modelCount = compact.count;
        updatedAt = compact.updatedAt;
        fs.writeFileSync(path.join(overrideDir, 'model-index.json'), JSON.stringify(compact), 'utf8');
      }
      cached = null;
      const listed = listPresets();
      return {
        ok: true,
        presets_count: listed.presets.length,
        model_index_count: modelCount,
        updated_at: updatedAt || new Date().toISOString(),
      };
    } catch (e) {
      return { ok: false, error: `在线同步失败：${e.message || e}` };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    listPresets,
    enrichModelMeta,
    syncFromGithub,
    invalidateCache: () => { cached = null; },
  };
}

module.exports = {
  createProviderCatalog,
  buildCompactModelIndex,
};
