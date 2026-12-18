'use strict';

const DEFAULT_MODELS = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.5-flash',
};

const DEFAULT_BASE = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

const PROVIDER_PRESETS = [
  {
    id: 'deepseek',
    name: 'DeepSeek 官方',
    kind: 'openai',
    base_url: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    context_window: 128000,
    supports_vision: false,
    prompt_caching: true,
    note: '性价比极高，自动前缀缓存；纯文本模型（看图可切多模态模型或靠内置 OCR/采样工具）',
  },
  {
    id: 'openai',
    name: 'OpenAI 官方',
    kind: 'openai',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4.1',
    context_window: 256000,
    supports_vision: true,
    prompt_caching: true,
    note: '原生多模态看图 + 强工具调用 + 自动前缀缓存',
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    kind: 'anthropic',
    base_url: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-20250514',
    context_window: 200000,
    supports_vision: true,
    prompt_caching: true,
    note: '原生多模态工具回图 + 显式 Prompt Caching 省 70%+ Token',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    kind: 'gemini',
    base_url: 'https://generativelanguage.googleapis.com',
    model: 'gemini-2.5-flash',
    context_window: 1000000,
    supports_vision: true,
    prompt_caching: true,
    note: '超大上下文 + 极速高性价比原生多模态识图',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter 聚合',
    kind: 'openai',
    base_url: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-sonnet-4',
    context_window: 200000,
    supports_vision: true,
    prompt_caching: true,
    note: '单 Key 切换 Claude / GPT / Gemini / DeepSeek 等数百模型',
  },
  {
    id: 'siliconflow',
    name: '硅基流动 (SiliconFlow)',
    kind: 'openai',
    base_url: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-VL-72B-Instruct',
    context_window: 128000,
    supports_vision: true,
    prompt_caching: true,
    note: '国内直连，支持 Qwen-VL / DeepSeek 等高性价比开源模型',
  },
  {
    id: 'dashscope',
    name: '阿里云百炼 (Qwen)',
    kind: 'openai',
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-vl-max-latest',
    context_window: 128000,
    supports_vision: true,
    prompt_caching: true,
    note: '国内直连，支持通义千问视觉与编程模型',
  },
  {
    id: 'zhipu',
    name: '智谱开放平台 (GLM)',
    kind: 'openai',
    base_url: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4.5v',
    context_window: 128000,
    supports_vision: true,
    prompt_caching: true,
    note: '国内直连，支持 GLM-4.5V / GLM-4.5',
  },
  {
    id: 'moonshot',
    name: 'Moonshot (Kimi)',
    kind: 'openai',
    base_url: 'https://api.moonshot.cn/v1',
    model: 'kimi-k2-0905-preview',
    context_window: 256000,
    supports_vision: false,
    prompt_caching: true,
    note: '国内直连，长上下文代码与推理能力强',
  },
  {
    id: 'ollama',
    name: '本地 Ollama（免 Key）',
    kind: 'openai',
    base_url: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5-coder:14b',
    context_window: 65536,
    supports_vision: false,
    prompt_caching: false,
    note: '完全本地离线运行，无需 API Key（识图请选 qwen2.5vl 等视觉模型并开启识图）',
  },
  {
    id: 'lmstudio',
    name: '本地 LM Studio（免 Key）',
    kind: 'openai',
    base_url: 'http://127.0.0.1:1234/v1',
    model: 'local-model',
    context_window: 65536,
    supports_vision: false,
    prompt_caching: false,
    note: '本地图形化模型服务，兼容 OpenAI 接口',
  },
];

function providerReady(p) {
  if (!p || typeof p !== 'object') return false;
  const kind = p.kind || 'openai';
  let base = String(p.base_url || '').trim();
  const key = String(p.api_key || '').trim();
  if (!base) base = DEFAULT_BASE[kind] || '';
  if (!base) return false;
  if (key) return true;
  const host = base.toLowerCase();
  return ['localhost', '127.0.0.1', '0.0.0.0', 'ollama'].some((h) => host.includes(h));
}

function inferSupportsVision(provider) {
  if (!provider || typeof provider !== 'object') return true;
  if (provider.supports_vision === true) return true;
  if (provider.supports_vision === false) return false;
  const kind = String(provider.kind || 'openai').toLowerCase();
  if (kind === 'anthropic' || kind === 'gemini') return true;
  const m = String(provider.model || '').toLowerCase();
  if (!m) return true;
  if (/(vl|vision|4o|4\.1|4\.5|gpt-5|claude|gemini|o3|o4|pixtral|llava|internvl|minicpm-v|glm-4v|glm-4\.5v|step-1v)/i.test(m)) {
    return true;
  }
  if (/(deepseek-(chat|reasoner|coder|r1|v3)|qwen.*coder|codestral|starcoder|kimi-k2)/i.test(m)) {
    return false;
  }
  return true;
}

function inferContextWindow(provider) {
  const custom = Number(provider?.context_window || 0);
  if (Number.isFinite(custom) && custom >= 8192) return Math.trunc(custom);
  const kind = String(provider?.kind || 'openai').toLowerCase();
  const m = String(provider?.model || '').toLowerCase();
  if (kind === 'gemini' || /gemini/i.test(m)) return 1000000;
  if (kind === 'anthropic' || /claude/i.test(m)) return 200000;
  if (/gpt-4\.1|gpt-5|kimi-k2/i.test(m)) return 256000;
  if (/gpt-4o|deepseek|qwen|glm|o1|o3|o4/i.test(m)) return 128000;
  return 128000;
}

function normalizeUsage(raw, kind = 'openai') {
  if (!raw || typeof raw !== 'object') return null;
  if (kind === 'anthropic') {
    const input = Number(raw.input_tokens || 0);
    const cacheRead = Number(raw.cache_read_input_tokens || 0);
    const cacheCreate = Number(raw.cache_creation_input_tokens || 0);
    const output = Number(raw.output_tokens || 0);
    const totalInput = input + cacheRead + cacheCreate;
    return {
      input_tokens: totalInput,
      output_tokens: output,
      cached_tokens: cacheRead,
      cache_write_tokens: cacheCreate,
      reasoning_tokens: 0,
      total_tokens: totalInput + output,
    };
  }
  if (kind === 'gemini') {
    const input = Number(raw.promptTokenCount || 0);
    const output = Number(raw.candidatesTokenCount || 0);
    const cached = Number(raw.cachedContentTokenCount || 0);
    const reasoning = Number(raw.thoughtsTokenCount || 0);
    const total = Number(raw.totalTokenCount || (input + output + reasoning));
    return {
      input_tokens: input,
      output_tokens: output,
      cached_tokens: cached,
      cache_write_tokens: 0,
      reasoning_tokens: reasoning,
      total_tokens: total,
    };
  }
  const input = Number(raw.prompt_tokens || raw.input_tokens || 0);
  const output = Number(raw.completion_tokens || raw.output_tokens || 0);
  const cached = Number(
    raw.prompt_tokens_details?.cached_tokens
    ?? raw.input_tokens_details?.cached_tokens
    ?? raw.prompt_cache_hit_tokens
    ?? raw.cached_tokens
    ?? 0,
  );
  const reasoning = Number(
    raw.completion_tokens_details?.reasoning_tokens
    ?? raw.output_tokens_details?.reasoning_tokens
    ?? 0,
  );
  const total = Number(raw.total_tokens || (input + output));
  return {
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    cache_write_tokens: 0,
    reasoning_tokens: reasoning,
    total_tokens: total,
  };
}

function parseJsonLoose(str) {
  if (str && typeof str === 'object') return str;
  const s = String(str || '').trim();
  if (!s) return {};
  try {
    const parsed = JSON.parse(s);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    return { value: parsed };
  } catch {
    return { _raw: s };
  }
}

function normalizeToolCalls(calls) {
  const out = [];
  for (let i = 0; i < (calls || []).length; i += 1) {
    const c = calls[i];
    if (!c || typeof c !== 'object') continue;
    const fn = c.function || c;
    if (!fn || typeof fn !== 'object') continue;
    const rawArgs = fn.arguments !== undefined ? fn.arguments : (fn.input !== undefined ? fn.input : {});
    out.push({
      id: c.id || `call_${i}`,
      name: fn.name || '',
      arguments: parseJsonLoose(rawArgs),
      ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
    });
  }
  return out;
}

function createAbortLink(externalSignal, timeoutMs = 120000) {
  const controller = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => {
    controller.abort(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`));
  }, timeoutMs) : null;
  if (timer && timer.unref) timer.unref();

  let onExternalAbort = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason || new Error('Aborted'));
    } else {
      onExternalAbort = () => controller.abort(externalSignal.reason || new Error('Aborted'));
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

async function sleepWithAbort(ms, signal) {
  if (ms <= 0) return;
  if (signal?.aborted) throw signal.reason || new Error('Aborted');
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      cleanup();
      reject(signal.reason || new Error('Aborted'));
    };
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchWithRetry(url, init, { signal = null, timeoutMs = 120000, maxRetries = 2 } = {}) {
  let attempt = 0;
  while (true) {
    const link = createAbortLink(signal, timeoutMs);
    try {
      const res = await fetch(url, { ...init, signal: link.signal });
      if (res.ok || attempt >= maxRetries || ![429, 502, 503, 504].includes(res.status)) {
        return { res, link };
      }
      const retryAfter = Number(res.headers.get('retry-after') || 0);
      try { await res.text(); } catch { /* drain */ }
      link.cleanup();
      const delayMs = retryAfter > 0 && retryAfter <= 15
        ? retryAfter * 1000
        : Math.min(4000, 600 * (2 ** attempt) + Math.floor(Math.random() * 250));
      attempt += 1;
      await sleepWithAbort(delayMs, signal);
    } catch (e) {
      link.cleanup();
      if (signal?.aborted || attempt >= maxRetries) throw e;
      const isTransient = /fetch failed|ECONNRESET|ETIMEDOUT|UND_ERR/i.test(String(e?.message || e));
      if (!isTransient) throw e;
      attempt += 1;
      await sleepWithAbort(600 * attempt, signal);
    }
  }
}

async function* iterateSseEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = '';
  let dataLines = [];

  const flush = () => {
    if (!dataLines.length) return null;
    const data = dataLines.join('\n');
    const ev = eventName;
    eventName = '';
    dataLines = [];
    return { event: ev, data };
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (line === '') {
          const item = flush();
          if (item) yield item;
        } else if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const rawLine of buffer.split(/\r?\n/)) {
        if (rawLine.startsWith('event:')) eventName = rawLine.slice(6).trim();
        else if (rawLine.startsWith('data:')) dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    const tail = flush();
    if (tail) yield tail;
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

function contentToOpenai(content, supportsVision = true) {
  if (typeof content === 'string' || content === null || content === undefined) return content;
  if (!Array.isArray(content)) return String(content);
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') {
      parts.push({ type: 'text', text: String(b) });
      continue;
    }
    if (b.type === 'image') {
      if (supportsVision && b.data) {
        const mime = b.mime || 'image/jpeg';
        parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b.data}` } });
      } else {
        parts.push({ type: 'text', text: `[图片已省略：当前模型未开启视觉识图${b.caption ? ` · ${b.caption}` : ''}]` });
      }
      continue;
    }
    parts.push({ type: 'text', text: String(b.text || '') });
  }
  if (!supportsVision) return parts.map((p) => p.text || '').join('\n');
  return parts;
}

const EFFORT_BUDGET_MAP = {
  low: 2048,
  medium: 6144,
  high: 16384,
  xhigh: 24576,
  max: 32768,
  ultra: 48000,
};

function normalizeEffort(effort) {
  const e = String(effort || '').trim().toLowerCase();
  if (!e || e === 'default') return '';
  if (e === 'off' || e === 'none') return 'off';
  if (EFFORT_BUDGET_MAP[e]) return e;
  return '';
}

function isReasoningModel(provider) {
  if (provider?.reasoning === true) return true;
  const m = String(provider?.model || '').toLowerCase();
  return /^(o1|o3|o4)|reasoner|r1|qwq|thinking|gpt-5|gpt-6|deepseek-v4|deepseek-flash|gemini-3|gemini-4/i.test(m);
}

function openaiPayload(provider, messages, tools, temperature, maxTokens, { stream = false, includeUsage = true, reasoningEffort = '', includeEffort = true } = {}) {
  const supportsVision = inferSupportsVision(provider);
  const model = provider.model || DEFAULT_MODELS.openai;
  const base = String(provider.base_url || DEFAULT_BASE.openai);
  const keepReasoningField = /deepseek|reasoner|qwq|r1/i.test(`${model} ${base}`);

  const msgs = [];
  let pendingToolImages = [];
  const flushToolImages = () => {
    if (!pendingToolImages.length) return;
    if (supportsVision) {
      const blocks = [{
        type: 'text',
        text: '[工具返回的画面截图（供视觉分析，紧接上方工具结果）]',
      }];
      for (const img of pendingToolImages) {
        if (img.caption) blocks.push({ type: 'text', text: `截图说明：${img.caption}` });
        blocks.push({
          type: 'image_url',
          image_url: { url: `data:${img.mime || 'image/jpeg'};base64,${img.data}` },
        });
      }
      msgs.push({ role: 'user', content: blocks });
    }
    pendingToolImages = [];
  };

  for (const m of messages || []) {
    if (m.role === 'tool') {
      let textStr = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
      if (Array.isArray(m.images) && m.images.length) {
        if (supportsVision) {
          for (const img of m.images) {
            if (img?.data) pendingToolImages.push(img);
          }
        } else {
          const caps = m.images.map((im) => im.caption || 'screenshot').join(', ');
          textStr += `\n[提示：该工具返回了 ${m.images.length} 张截图 (${caps})，当前模型为纯文本模式，请结合 JSON/OCR 字段或 inspect_screen_region 判断]`;
        }
      }
      msgs.push({
        role: 'tool',
        tool_call_id: m.tool_call_id || '',
        content: textStr,
      });
      continue;
    }
    flushToolImages();
    const item = { role: m.role, content: contentToOpenai(m.content, supportsVision) };
    if (m.name) item.name = m.name;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      item.tool_calls = m.tool_calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: {
          name: c.name,
          arguments: JSON.stringify(c.arguments || {}),
        },
      }));
      if (keepReasoningField && m.thinking) {
        item.reasoning_content = String(m.thinking);
      }
      if (item.content === null || item.content === undefined) item.content = '';
    }
    msgs.push(item);
  }
  flushToolImages();

  const effort = includeEffort ? normalizeEffort(reasoningEffort || provider.reasoning_effort || '') : '';
  const reasoningActive = Boolean(effort && effort !== 'off') || isReasoningModel(provider);

  const payload = {
    model,
    messages: msgs,
    max_tokens: Math.trunc(maxTokens || provider.max_tokens || 8192),
  };
  if (stream) {
    payload.stream = true;
    if (includeUsage) payload.stream_options = { include_usage: true };
  }
  if (Array.isArray(tools) && tools.length) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }
  if (effort && effort !== 'off') {
    const isOfficialOpenai = /api\.openai\.com/i.test(base);
    payload.reasoning_effort = isOfficialOpenai && (effort === 'max' || effort === 'ultra') ? 'high' : effort;
  }
  // Modern reasoning models forbid or degrade on forced low temperature; only pass when explicitly requested for non-reasoning models.
  const explicitTemp = temperature !== undefined && temperature !== null && temperature !== '' ? Number(temperature) : null;
  if (explicitTemp !== null && Number.isFinite(explicitTemp) && !reasoningActive) {
    payload.temperature = explicitTemp;
  }
  return payload;
}

function shouldUseResponsesApi(provider) {
  const wire = String(provider?.wire_api || 'auto').trim().toLowerCase();
  if (wire === 'responses') return true;
  if (wire === 'chat_completions') return false;
  const base = String(provider?.base_url || DEFAULT_BASE.openai).toLowerCase();
  const model = String(provider?.model || '').toLowerCase();
  if (base.endsWith('/responses')) return true;
  return /api\.openai\.com/.test(base) && /^(gpt-5|gpt-6|o3|o4)/i.test(model);
}

function contentToResponsesParts(content, role = 'user', supportsVision = true) {
  const textType = role === 'assistant' ? 'output_text' : 'input_text';
  if (typeof content === 'string') return content ? [{ type: textType, text: content }] : [];
  if (!Array.isArray(content)) {
    const s = String(content || '');
    return s ? [{ type: textType, text: s }] : [];
  }
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') {
      const s = String(b || '');
      if (s) parts.push({ type: textType, text: s });
      continue;
    }
    if (b.type === 'image') {
      if (supportsVision && b.data && role !== 'assistant') {
        parts.push({ type: 'input_image', image_url: `data:${b.mime || 'image/jpeg'};base64,${b.data}` });
      } else {
        parts.push({ type: textType, text: `[图片已省略${b.caption ? ` · ${b.caption}` : ''}]` });
      }
      continue;
    }
    const s = String(b.text || '');
    if (s) parts.push({ type: textType, text: s });
  }
  return parts;
}

function openaiResponsesPayload(provider, messages, tools, temperature, maxTokens, { stream = false, reasoningEffort = '' } = {}) {
  const supportsVision = inferSupportsVision(provider);
  const model = provider.model || DEFAULT_MODELS.openai;
  const base = String(provider.base_url || DEFAULT_BASE.openai);
  const effort = normalizeEffort(reasoningEffort || provider.reasoning_effort || '');
  const reasoningActive = Boolean(effort && effort !== 'off') || isReasoningModel(provider);

  const sysParts = [];
  const input = [];
  let pendingToolImages = [];
  const flushToolImages = () => {
    if (!pendingToolImages.length) return;
    if (supportsVision) {
      const parts = [{ type: 'input_text', text: '[工具返回的画面截图（供视觉分析，紧接上方工具结果）]' }];
      for (const img of pendingToolImages) {
        if (img.caption) parts.push({ type: 'input_text', text: `截图说明：${img.caption}` });
        parts.push({ type: 'input_image', image_url: `data:${img.mime || 'image/jpeg'};base64,${img.data}` });
      }
      input.push({ role: 'user', content: parts });
    }
    pendingToolImages = [];
  };

  for (const m of messages || []) {
    if (m.role === 'system') {
      const s = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
      if (s) sysParts.push(s);
      continue;
    }
    if (m.role === 'tool') {
      let textStr = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
      if (Array.isArray(m.images) && m.images.length) {
        if (supportsVision) {
          for (const img of m.images) {
            if (img?.data) pendingToolImages.push(img);
          }
        } else {
          const caps = m.images.map((im) => im.caption || 'screenshot').join(', ');
          textStr += `\n[提示：该工具返回了 ${m.images.length} 张截图 (${caps})，当前模型为纯文本模式]`;
        }
      }
      input.push({
        type: 'function_call_output',
        call_id: m.tool_call_id || '',
        output: textStr,
      });
      continue;
    }
    flushToolImages();
    if (m.role === 'assistant') {
      const parts = contentToResponsesParts(m.content, 'assistant', supportsVision);
      if (parts.length) input.push({ role: 'assistant', content: parts });
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          input.push({
            type: 'function_call',
            call_id: tc.id || '',
            name: tc.name || '',
            arguments: JSON.stringify(tc.arguments || {}),
          });
        }
      }
      continue;
    }
    const parts = contentToResponsesParts(m.content, 'user', supportsVision);
    if (parts.length) input.push({ role: 'user', content: parts });
  }
  flushToolImages();

  const payload = {
    model,
    input,
    max_output_tokens: Math.trunc(maxTokens || provider.max_tokens || 8192),
    store: false,
  };
  if (sysParts.length) payload.instructions = sysParts.join('\n\n');
  if (stream) payload.stream = true;
  if (Array.isArray(tools) && tools.length) {
    payload.tools = tools.map((t) => ({
      type: 'function',
      name: t.function.name,
      description: t.function.description || '',
      parameters: t.function.parameters || { type: 'object', properties: {} },
    }));
    payload.tool_choice = 'auto';
  }
  if (effort && effort !== 'off') {
    const isOfficialOpenai = /api\.openai\.com/i.test(base);
    const mappedEffort = isOfficialOpenai && (effort === 'max' || effort === 'ultra') ? 'xhigh' : effort;
    payload.reasoning = { effort: mappedEffort, summary: 'auto' };
  }
  const explicitTemp = temperature !== undefined && temperature !== null && temperature !== '' ? Number(temperature) : null;
  if (explicitTemp !== null && Number.isFinite(explicitTemp) && !reasoningActive) {
    payload.temperature = explicitTemp;
  }
  return payload;
}

async function callOpenaiResponses(provider, messages, tools, temperature, maxTokens, { stream = false, signal = null, onDelta = null, timeoutMs = 120000, reasoningEffort = '' } = {}) {
  const base = String(provider.base_url || DEFAULT_BASE.openai).replace(/\/+$/, '');
  const url = base.endsWith('/responses')
    ? base
    : (base.endsWith('/chat/completions') ? `${base.slice(0, -17)}/responses` : `${base}/responses`);
  const headers = { 'Content-Type': 'application/json', ...(provider.extra_headers || {}) };
  if (provider.api_key) headers.Authorization = `Bearer ${provider.api_key}`;

  const payload = openaiResponsesPayload(provider, messages, tools, temperature, maxTokens, { stream, reasoningEffort });
  const { res, link } = await fetchWithRetry(url, { method: 'POST', headers, body: JSON.stringify(payload) }, { signal, timeoutMs });
  try {
    if (!res.ok) {
      const rawText = await res.text();
      return { error: `HTTP ${res.status}: ${rawText.slice(0, 600)}`, _httpStatus: res.status };
    }
    const ctype = String(res.headers.get('content-type') || '').toLowerCase();
    if (!stream || !res.body || ctype.includes('application/json')) {
      const data = JSON.parse(await res.text());
      const texts = [];
      const thinkings = [];
      const toolCalls = [];
      for (const item of data.output || []) {
        if (item.type === 'message') {
          for (const c of item.content || []) {
            if ((c.type === 'output_text' || c.type === 'text') && c.text) texts.push(c.text);
          }
        } else if (item.type === 'reasoning') {
          for (const s of item.summary || []) {
            if (s?.text) thinkings.push(s.text);
          }
        } else if (item.type === 'function_call') {
          toolCalls.push({
            id: item.call_id || item.id || `call_${toolCalls.length}`,
            name: item.name || '',
            arguments: parseJsonLoose(item.arguments || '{}'),
          });
        }
      }
      const text = texts.join('') || String(data.output_text || '');
      const thinking = thinkings.join('\n');
      if (thinking && onDelta) onDelta({ type: 'thinking_delta', text: thinking });
      if (text && onDelta) onDelta({ type: 'text_delta', text });
      return {
        text,
        thinking,
        tool_calls: toolCalls,
        usage: normalizeUsage(data.usage, 'openai'),
        stop_reason: data.status || '',
        raw: data,
      };
    }

    let text = '';
    let thinking = '';
    let usage = null;
    let stopReason = '';
    const fcByItemId = new Map();
    const fcOrder = [];

    for await (const ev of iterateSseEvents(res.body)) {
      if (!ev.data || ev.data === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(ev.data); } catch { continue; }
      const type = chunk.type || ev.event || '';
      if (type === 'response.output_text.delta' && chunk.delta) {
        text += chunk.delta;
        onDelta?.({ type: 'text_delta', text: chunk.delta });
      } else if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && chunk.delta) {
        thinking += chunk.delta;
        onDelta?.({ type: 'thinking_delta', text: chunk.delta });
      } else if (type === 'response.output_item.added' && chunk.item?.type === 'function_call') {
        const key = chunk.item.id || chunk.item.call_id || `fc_${fcOrder.length}`;
        const slot = {
          id: chunk.item.call_id || chunk.item.id || `call_${fcOrder.length}`,
          name: chunk.item.name || '',
          argsStr: typeof chunk.item.arguments === 'string' ? chunk.item.arguments : '',
        };
        fcByItemId.set(key, slot);
        fcOrder.push(key);
      } else if (type === 'response.function_call_arguments.delta') {
        const key = chunk.item_id || fcOrder[fcOrder.length - 1];
        if (key && fcByItemId.has(key) && typeof chunk.delta === 'string') {
          fcByItemId.get(key).argsStr += chunk.delta;
        }
      } else if (type === 'response.output_item.done' && chunk.item?.type === 'function_call') {
        const key = chunk.item.id || chunk.item.call_id;
        if (key && fcByItemId.has(key)) {
          const slot = fcByItemId.get(key);
          if (chunk.item.call_id) slot.id = chunk.item.call_id;
          if (chunk.item.name) slot.name = chunk.item.name;
          if (typeof chunk.item.arguments === 'string' && chunk.item.arguments) slot.argsStr = chunk.item.arguments;
        } else {
          const newKey = key || `fc_${fcOrder.length}`;
          fcByItemId.set(newKey, {
            id: chunk.item.call_id || chunk.item.id || `call_${fcOrder.length}`,
            name: chunk.item.name || '',
            argsStr: typeof chunk.item.arguments === 'string' ? chunk.item.arguments : '{}',
          });
          fcOrder.push(newKey);
        }
      } else if (type === 'response.completed' && chunk.response) {
        if (chunk.response.usage) usage = normalizeUsage(chunk.response.usage, 'openai');
        stopReason = chunk.response.status || 'completed';
      } else if (type === 'response.failed' || type === 'error') {
        const msg = chunk.response?.error?.message || chunk.error?.message || chunk.message || JSON.stringify(chunk);
        return { error: msg };
      }
    }

    const toolCalls = fcOrder
      .map((k) => fcByItemId.get(k))
      .filter((s) => s && s.name)
      .map((s) => ({ id: s.id, name: s.name, arguments: parseJsonLoose(s.argsStr) }));

    return { text, thinking, tool_calls: toolCalls, usage, stop_reason: stopReason };
  } finally {
    link.cleanup();
  }
}

async function callOpenai(provider, messages, tools, temperature, maxTokens, opts = {}) {
  if (shouldUseResponsesApi(provider)) {
    const resp = await callOpenaiResponses(provider, messages, tools, temperature, maxTokens, opts);
    if (!resp.error || ![404, 405, 501].includes(resp._httpStatus)) {
      delete resp._httpStatus;
      return resp;
    }
    // Seamless fallback to /chat/completions if a third-party gateway doesn't implement /responses
  }
  const { stream = false, signal = null, onDelta = null, timeoutMs = 120000, reasoningEffort = '' } = opts;
  const base = String(provider.base_url || DEFAULT_BASE.openai).replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', ...(provider.extra_headers || {}) };
  if (provider.api_key) headers.Authorization = `Bearer ${provider.api_key}`;

  const sendReq = async (useIncludeUsage, useEffort, overrideMaxTok = null) => {
    const payload = openaiPayload(provider, messages, tools, temperature, overrideMaxTok || maxTokens, {
      stream,
      includeUsage: useIncludeUsage,
      reasoningEffort,
      includeEffort: useEffort,
    });
    return fetchWithRetry(url, { method: 'POST', headers, body: JSON.stringify(payload) }, { signal, timeoutMs });
  };

  let useIncludeUsage = true;
  let useEffort = true;
  let overrideMaxTok = null;
  let { res, link } = await sendReq(useIncludeUsage, useEffort, overrideMaxTok);
  try {
    if (!res.ok && res.status === 400) {
      const errBody = await res.text();
      const rejectEffort = useEffort && /reasoning_effort|unknown field|extra_forbidden|unrecognized/i.test(errBody);
      const rejectUsage = stream && useIncludeUsage && /stream_options|include_usage|unknown field|extra_forbidden/i.test(errBody);
      const rejectMaxTok = /max_tokens.*(exceed|range|less than|<=|at most|maximum|invalid)/i.test(errBody);
      if (rejectEffort || rejectUsage || rejectMaxTok) {
        link.cleanup();
        if (rejectEffort) useEffort = false;
        if (rejectUsage) useIncludeUsage = false;
        if (rejectMaxTok) {
          const m = /(?:<=|at most|maximum[^\d]*|range[^\d]*\d+[^\d]+)(\d{4,6})/i.exec(errBody);
          overrideMaxTok = m ? Math.max(4096, Math.min(16384, Number(m[1]))) : 8192;
        }
        ({ res, link } = await sendReq(useIncludeUsage, useEffort, overrideMaxTok));
      } else {
        return { error: `HTTP ${res.status}: ${errBody.slice(0, 600)}` };
      }
    }
    if (!res.ok) {
      const rawText = await res.text();
      return { error: `HTTP ${res.status}: ${rawText.slice(0, 600)}` };
    }
    const ctype = String(res.headers.get('content-type') || '').toLowerCase();
    if (!stream || !res.body || ctype.includes('application/json')) {
      const data = JSON.parse(await res.text());
      const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
      let text = msg.content || '';
      if (Array.isArray(text)) {
        text = text.map((b) => (typeof b === 'object' ? (b.text || '') : String(b))).join('');
      }
      const thinking = String(msg.reasoning_content || msg.reasoning || '');
      if (thinking && onDelta) onDelta({ type: 'thinking_delta', text: thinking });
      if (text && onDelta) onDelta({ type: 'text_delta', text: String(text) });
      return {
        text: String(text || ''),
        thinking,
        tool_calls: normalizeToolCalls(msg.tool_calls || []),
        usage: normalizeUsage(data.usage, 'openai'),
        stop_reason: data.choices?.[0]?.finish_reason || '',
        raw: data,
      };
    }

    let text = '';
    let thinking = '';
    let usage = null;
    let stopReason = '';
    const tcMap = new Map();

    for await (const ev of iterateSseEvents(res.body)) {
      if (!ev.data || ev.data === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(ev.data); } catch { continue; }
      if (chunk.usage) usage = normalizeUsage(chunk.usage, 'openai');
      const choice = chunk.choices && chunk.choices[0];
      if (!choice) continue;
      if (choice.finish_reason) stopReason = choice.finish_reason;
      const delta = choice.delta || {};
      const rDelta = delta.reasoning_content || delta.reasoning || '';
      if (rDelta) {
        thinking += rDelta;
        onDelta?.({ type: 'thinking_delta', text: rDelta });
      }
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        onDelta?.({ type: 'text_delta', text: delta.content });
      } else if (Array.isArray(delta.content)) {
        for (const part of delta.content) {
          const t = typeof part === 'string' ? part : (part?.text || '');
          if (t) {
            text += t;
            onDelta?.({ type: 'text_delta', text: t });
          }
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = Number.isFinite(Number(tc.index)) ? Number(tc.index) : tcMap.size;
          const slot = tcMap.get(idx) || { id: '', name: '', argsStr: '' };
          if (tc.id) slot.id = tc.id;
          if (tc.function?.name) slot.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') slot.argsStr += tc.function.arguments;
          tcMap.set(idx, slot);
        }
      }
    }

    const toolCalls = [...tcMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([idx, slot]) => ({
        id: slot.id || `call_${idx}`,
        name: slot.name || '',
        arguments: parseJsonLoose(slot.argsStr),
      }))
      .filter((tc) => tc.name);

    return { text, thinking, tool_calls: toolCalls, usage, stop_reason: stopReason };
  } finally {
    link.cleanup();
  }
}

function contentToAnthropic(content, supportsVision = true) {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) {
    const s = String(content || '');
    return s ? [{ type: 'text', text: s }] : [];
  }
  const blocks = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') {
      const s = String(b || '');
      if (s) blocks.push({ type: 'text', text: s });
      continue;
    }
    if (b.type === 'image') {
      if (supportsVision && b.data) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: b.mime || 'image/jpeg', data: b.data },
        });
      } else {
        blocks.push({ type: 'text', text: `[图片已省略${b.caption ? ` · ${b.caption}` : ''}]` });
      }
      continue;
    }
    const s = String(b.text || '');
    if (s) blocks.push({ type: 'text', text: s });
  }
  return blocks;
}

function anthropicPayload(provider, messages, tools, temperature, maxTokens, { stream = false, reasoningEffort = '' } = {}) {
  const supportsVision = inferSupportsVision(provider);
  const enableCache = provider.prompt_caching !== false;
  const systemParts = [];
  const msgs = [];

  for (const m of messages || []) {
    if (m.role === 'system') {
      const s = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (s) systemParts.push(s);
      continue;
    }
    if (m.role === 'tool') {
      const textStr = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
      let toolContent = textStr || '{}';
      if (Array.isArray(m.images) && m.images.length) {
        const blocks = [{ type: 'text', text: textStr || '{}' }];
        for (const img of m.images) {
          if (supportsVision && img?.data) {
            if (img.caption) blocks.push({ type: 'text', text: `截图说明：${img.caption}` });
            blocks.push({
              type: 'image',
              source: { type: 'base64', media_type: img.mime || 'image/jpeg', data: img.data },
            });
          }
        }
        toolContent = blocks;
      }
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id || '', content: toolContent };
      const last = msgs[msgs.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
        last.content.push(block);
      } else {
        msgs.push({ role: 'user', content: [block] });
      }
      continue;
    }
    const blocks = contentToAnthropic(m.content, supportsVision);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments || {} });
      }
    }
    if (!blocks.length) blocks.push({ type: 'text', text: ' ' });
    // Merge adjacent same-role messages to satisfy strict Anthropic alternation
    const prev = msgs[msgs.length - 1];
    if (prev && prev.role === m.role && Array.isArray(prev.content)) {
      prev.content.push(...blocks);
    } else {
      msgs.push({ role: m.role, content: blocks });
    }
  }

  // Prompt Caching breakpoint #3: mark the last user/tool turn's tail block for reuse in subsequent turns
  if (enableCache && msgs.length >= 2) {
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      if (msgs[i].role === 'user' && Array.isArray(msgs[i].content) && msgs[i].content.length) {
        const tail = msgs[i].content[msgs[i].content.length - 1];
        if (tail && typeof tail === 'object') {
          tail.cache_control = { type: 'ephemeral' };
        }
        break;
      }
    }
  }

  const effort = normalizeEffort(reasoningEffort || provider.reasoning_effort || '');
  const thinkingBudget = effort && effort !== 'off' ? (EFFORT_BUDGET_MAP[effort] || 0) : 0;
  const baseMax = Math.trunc(maxTokens || provider.max_tokens || 8192);
  const payload = {
    model: provider.model || DEFAULT_MODELS.anthropic,
    messages: msgs,
    max_tokens: thinkingBudget > 0 ? Math.max(baseMax, thinkingBudget + 4096) : baseMax,
  };
  if (thinkingBudget > 0) {
    payload.thinking = { type: 'enabled', budget_tokens: thinkingBudget };
  }
  if (stream) payload.stream = true;
  if (systemParts.length) {
    const sysText = systemParts.join('\n\n');
    payload.system = enableCache
      ? [{ type: 'text', text: sysText, cache_control: { type: 'ephemeral' } }]
      : sysText;
  }
  // Anthropic forbids custom temperature when extended thinking is enabled.
  const explicitTemp = temperature !== undefined && temperature !== null && temperature !== '' ? Number(temperature) : null;
  if (thinkingBudget === 0 && explicitTemp !== null && Number.isFinite(explicitTemp)) {
    payload.temperature = explicitTemp;
  }
  if (Array.isArray(tools) && tools.length) {
    payload.tools = tools.map((t, idx) => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
      ...(enableCache && idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
  }
  return payload;
}

async function callAnthropic(provider, messages, tools, temperature, maxTokens, { stream = false, signal = null, onDelta = null, timeoutMs = 120000, reasoningEffort = '' } = {}) {
  const base = String(provider.base_url || DEFAULT_BASE.anthropic).replace(/\/+$/, '');
  const url = base.endsWith('/v1/messages') ? base : `${base}/v1/messages`;
  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(provider.extra_headers || {}),
  };
  if (provider.api_key) headers['x-api-key'] = provider.api_key;
  const payload = anthropicPayload(provider, messages, tools, temperature, maxTokens, { stream, reasoningEffort });

  const { res, link } = await fetchWithRetry(url, { method: 'POST', headers, body: JSON.stringify(payload) }, { signal, timeoutMs });
  try {
    if (!res.ok) {
      const rawText = await res.text();
      return { error: `HTTP ${res.status}: ${rawText.slice(0, 600)}` };
    }
    const ctype = String(res.headers.get('content-type') || '').toLowerCase();
    if (!stream || !res.body || ctype.includes('application/json')) {
      const data = JSON.parse(await res.text());
      const texts = [];
      const thinkings = [];
      const toolCalls = [];
      for (const b of data.content || []) {
        if (b.type === 'text') texts.push(b.text || '');
        else if (b.type === 'thinking') thinkings.push(b.thinking || '');
        else if (b.type === 'tool_use') {
          toolCalls.push({ id: b.id || '', name: b.name || '', arguments: b.input || {} });
        }
      }
      const text = texts.join('');
      const thinking = thinkings.join('');
      if (thinking && onDelta) onDelta({ type: 'thinking_delta', text: thinking });
      if (text && onDelta) onDelta({ type: 'text_delta', text });
      return {
        text,
        thinking,
        tool_calls: toolCalls,
        usage: normalizeUsage(data.usage, 'anthropic'),
        stop_reason: data.stop_reason || '',
        raw: data,
      };
    }

    let text = '';
    let thinking = '';
    let stopReason = '';
    const rawUsage = {};
    const blocks = new Map();

    for await (const ev of iterateSseEvents(res.body)) {
      if (!ev.data) continue;
      let chunk;
      try { chunk = JSON.parse(ev.data); } catch { continue; }
      const type = chunk.type || ev.event || '';
      if (type === 'message_start' && chunk.message?.usage) {
        Object.assign(rawUsage, chunk.message.usage);
      } else if (type === 'content_block_start' && chunk.content_block) {
        const idx = Number(chunk.index ?? blocks.size);
        const cb = chunk.content_block;
        blocks.set(idx, {
          type: cb.type,
          id: cb.id || '',
          name: cb.name || '',
          jsonBuf: '',
        });
      } else if (type === 'content_block_delta' && chunk.delta) {
        const idx = Number(chunk.index ?? 0);
        const d = chunk.delta;
        if (d.type === 'text_delta' && d.text) {
          text += d.text;
          onDelta?.({ type: 'text_delta', text: d.text });
        } else if (d.type === 'thinking_delta' && d.thinking) {
          thinking += d.thinking;
          onDelta?.({ type: 'thinking_delta', text: d.thinking });
        } else if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
          const slot = blocks.get(idx);
          if (slot) slot.jsonBuf += d.partial_json;
        }
      } else if (type === 'message_delta') {
        if (chunk.delta?.stop_reason) stopReason = chunk.delta.stop_reason;
        if (chunk.usage) Object.assign(rawUsage, chunk.usage);
      } else if (type === 'error') {
        return { error: chunk.error?.message || JSON.stringify(chunk.error || chunk) };
      }
    }

    const toolCalls = [...blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, b]) => b.type === 'tool_use' && b.name)
      .map(([idx, b]) => ({
        id: b.id || `toolu_${idx}`,
        name: b.name,
        arguments: parseJsonLoose(b.jsonBuf),
      }));

    return {
      text,
      thinking,
      tool_calls: toolCalls,
      usage: Object.keys(rawUsage).length ? normalizeUsage(rawUsage, 'anthropic') : null,
      stop_reason: stopReason,
    };
  } finally {
    link.cleanup();
  }
}

function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default' || k === 'examples') continue;
    if (k === 'properties' && v && typeof v === 'object') {
      const props = {};
      for (const [pk, pv] of Object.entries(v)) props[pk] = sanitizeGeminiSchema(pv);
      out.properties = props;
    } else if (k === 'items') {
      out.items = sanitizeGeminiSchema(v);
    } else if (k === 'type' && Array.isArray(v)) {
      out.type = v.find((x) => x !== 'null') || 'string';
    } else {
      out[k] = v;
    }
  }
  if (out.type === 'object' && !out.properties) {
    out.properties = {};
  }
  return out;
}

function contentToGeminiParts(content, supportsVision = true) {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) {
    const s = String(content || '');
    return s ? [{ text: s }] : [];
  }
  const parts = [];
  for (const b of content) {
    if (!b || typeof b !== 'object') {
      const s = String(b || '');
      if (s) parts.push({ text: s });
      continue;
    }
    if (b.type === 'image') {
      if (supportsVision && b.data) {
        parts.push({ inlineData: { mimeType: b.mime || 'image/jpeg', data: b.data } });
      } else {
        parts.push({ text: `[图片已省略${b.caption ? ` · ${b.caption}` : ''}]` });
      }
      continue;
    }
    const s = String(b.text || '');
    if (s) parts.push({ text: s });
  }
  return parts;
}

function geminiPayload(provider, messages, tools, temperature, maxTokens, { reasoningEffort = '', includeThinking = true } = {}) {
  const supportsVision = inferSupportsVision(provider);
  const systemParts = [];
  const contents = [];

  for (const m of messages || []) {
    if (m.role === 'system') {
      const s = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (s) systemParts.push(s);
      continue;
    }
    if (m.role === 'tool') {
      let parsed;
      try {
        parsed = JSON.parse(String(m.content || '{}'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = { result: parsed };
      } catch {
        parsed = { result: String(m.content || '') };
      }
      const turnParts = [{ functionResponse: { name: m.name || 'tool', response: parsed } }];
      if (supportsVision && Array.isArray(m.images) && m.images.length) {
        for (const img of m.images) {
          if (!img?.data) continue;
          if (img.caption) turnParts.push({ text: `截图说明：${img.caption}` });
          turnParts.push({ inlineData: { mimeType: img.mime || 'image/jpeg', data: img.data } });
        }
      }
      const last = contents[contents.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.parts) && last.parts[0]?.functionResponse) {
        last.parts.push(...turnParts);
      } else {
        contents.push({ role: 'user', parts: turnParts });
      }
      continue;
    }
    const role = m.role === 'assistant' ? 'model' : 'user';
    const parts = contentToGeminiParts(m.content, supportsVision);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const fcPart = { functionCall: { name: tc.name, args: tc.arguments || {} } };
        if (tc.thoughtSignature) fcPart.thoughtSignature = tc.thoughtSignature;
        parts.push(fcPart);
      }
    }
    if (!parts.length) parts.push({ text: ' ' });
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  const modelName = String(provider.model || DEFAULT_MODELS.gemini);
  const effort = includeThinking ? normalizeEffort(reasoningEffort || provider.reasoning_effort || '') : '';
  const supportsThinking = /gemini-(2\.5|3|4)/i.test(modelName) || provider.reasoning === true;
  const genConfig = {
    maxOutputTokens: Math.trunc(maxTokens || provider.max_tokens || 8192),
  };
  if (supportsThinking && effort && effort !== 'off') {
    genConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingBudget: EFFORT_BUDGET_MAP[effort] || 8192,
    };
  } else if (supportsThinking && effort === 'off') {
    genConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  // Gemini 3/4 & thinking models work best at native default temperature (1.0); avoid forcing low temp.
  const explicitTemp = temperature !== undefined && temperature !== null && temperature !== '' ? Number(temperature) : null;
  if (explicitTemp !== null && Number.isFinite(explicitTemp) && !supportsThinking) {
    genConfig.temperature = explicitTemp;
  }

  const payload = {
    contents,
    generationConfig: genConfig,
  };
  if (systemParts.length) {
    payload.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
  }
  if (Array.isArray(tools) && tools.length) {
    payload.tools = [{
      functionDeclarations: tools.map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        parameters: sanitizeGeminiSchema(t.function.parameters),
      })),
    }];
  }
  return payload;
}

async function callGemini(provider, messages, tools, temperature, maxTokens, { stream = false, signal = null, onDelta = null, timeoutMs = 120000, reasoningEffort = '' } = {}) {
  const base = String(provider.base_url || DEFAULT_BASE.gemini).replace(/\/+$/, '');
  const model = provider.model || DEFAULT_MODELS.gemini;
  const key = provider.api_key || '';
  const action = stream ? 'streamGenerateContent' : 'generateContent';
  const qs = new URLSearchParams();
  if (stream) qs.set('alt', 'sse');
  if (key) qs.set('key', key);
  const url = `${base}/v1beta/models/${encodeURIComponent(model)}:${action}${qs.toString() ? `?${qs.toString()}` : ''}`;

  const sendReq = async (includeThinking) => {
    const payload = geminiPayload(provider, messages, tools, temperature, maxTokens, { reasoningEffort, includeThinking });
    return fetchWithRetry(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(provider.extra_headers || {}) },
      body: JSON.stringify(payload),
    }, { signal, timeoutMs });
  };

  let { res, link } = await sendReq(true);
  try {
    if (!res.ok && res.status === 400 && normalizeEffort(reasoningEffort || provider.reasoning_effort || '')) {
      const rawText = await res.text();
      if (/thinkingConfig|thinkingBudget|unknown name/i.test(rawText)) {
        link.cleanup();
        ({ res, link } = await sendReq(false));
      } else {
        return { error: `HTTP ${res.status}: ${rawText.slice(0, 600)}` };
      }
    }
    if (!res.ok) {
      const rawText = await res.text();
      return { error: `HTTP ${res.status}: ${rawText.slice(0, 600)}` };
    }
    const ctype = String(res.headers.get('content-type') || '').toLowerCase();
    if (!stream || !res.body || ctype.includes('application/json')) {
      const data = JSON.parse(await res.text());
      const parts = data.candidates?.[0]?.content?.parts || [];
      const texts = [];
      const thinkings = [];
      const toolCalls = [];
      parts.forEach((part, idx) => {
        if (part.thought && part.text) thinkings.push(part.text);
        else if (part.text) texts.push(part.text);
        if (part.functionCall) {
          toolCalls.push({
            id: `gemini_${idx}`,
            name: part.functionCall.name || '',
            arguments: part.functionCall.args || {},
            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
          });
        }
      });
      const text = texts.join('');
      const thinking = thinkings.join('');
      if (thinking && onDelta) onDelta({ type: 'thinking_delta', text: thinking });
      if (text && onDelta) onDelta({ type: 'text_delta', text });
      return {
        text,
        thinking,
        tool_calls: toolCalls,
        usage: normalizeUsage(data.usageMetadata, 'gemini'),
        stop_reason: data.candidates?.[0]?.finishReason || '',
        raw: data,
      };
    }

    let text = '';
    let thinking = '';
    let usage = null;
    let stopReason = '';
    const toolCalls = [];

    for await (const ev of iterateSseEvents(res.body)) {
      if (!ev.data || ev.data === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(ev.data); } catch { continue; }
      if (chunk.usageMetadata) usage = normalizeUsage(chunk.usageMetadata, 'gemini');
      const cand = chunk.candidates?.[0];
      if (!cand) continue;
      if (cand.finishReason) stopReason = cand.finishReason;
      const parts = cand.content?.parts || [];
      for (const part of parts) {
        if (part.thought && part.text) {
          thinking += part.text;
          onDelta?.({ type: 'thinking_delta', text: part.text });
        } else if (part.text) {
          text += part.text;
          onDelta?.({ type: 'text_delta', text: part.text });
        }
        if (part.functionCall) {
          toolCalls.push({
            id: `gemini_${toolCalls.length}`,
            name: part.functionCall.name || '',
            arguments: part.functionCall.args || {},
            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
          });
        }
      }
    }

    return { text, thinking, tool_calls: toolCalls, usage, stop_reason: stopReason };
  } finally {
    link.cleanup();
  }
}

async function chatStream(provider, messages, tools = null, {
  temperature = null,
  maxTokens = null,
  reasoningEffort = '',
  signal = null,
  onDelta = null,
  timeoutMs = 120000,
  stream = true,
} = {}) {
  if (!providerReady(provider)) {
    return { error: 'AI 服务尚未配置，请先在设置中填写 API 地址和 Key。' };
  }
  try {
    const kind = provider.kind || 'openai';
    const opts = { stream, signal, onDelta, timeoutMs, reasoningEffort };
    if (kind === 'anthropic') return await callAnthropic(provider, messages, tools, temperature, maxTokens, opts);
    if (kind === 'gemini') return await callGemini(provider, messages, tools, temperature, maxTokens, opts);
    return await callOpenai(provider, messages, tools, temperature, maxTokens, opts);
  } catch (e) {
    if (signal?.aborted || e?.name === 'AbortError') {
      return { error: '已取消本次生成', aborted: true };
    }
    return { error: `${e.name || 'Error'}: ${e.message || String(e)}` };
  }
}

async function chat(provider, messages, tools = null, opts = {}) {
  return chatStream(provider, messages, tools, { ...opts, stream: false });
}

async function listModels(provider, { timeoutMs = 15000, catalog = null } = {}) {
  if (!providerReady(provider)) {
    return { ok: false, error: '请先填写 API 地址与 Key（本地 Ollama 可不填 Key）', models: [], items: [] };
  }
  const enrich = (ids) => ids.map((id) => (
    catalog?.enrichModelMeta
      ? catalog.enrichModelMeta(id, { source: 'discovered', enabled: false })
      : {
        id,
        name: id,
        enabled: false,
        context_window: inferContextWindow({ ...provider, model: id }),
        supports_vision: inferSupportsVision({ ...provider, model: id }),
        reasoning: /(reasoner|r1|thinking|o1|o3|o4|v4|gpt-5|gpt-6|claude|gemini-3|gemini-4)/i.test(id),
        source: 'discovered',
      }
  ));

  const kind = provider.kind || 'openai';
  const link = createAbortLink(null, timeoutMs);
  try {
    if (kind === 'gemini' && !/\/openai/i.test(String(provider.base_url || ''))) {
      const base = String(provider.base_url || DEFAULT_BASE.gemini).replace(/\/+$/, '');
      const key = provider.api_key || '';
      const url = `${base}/v1beta/models${key ? `?key=${encodeURIComponent(key)}` : ''}`;
      const res = await fetch(url, { headers: { ...(provider.extra_headers || {}) }, signal: link.signal });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}`, models: [], items: [] };
      const data = await res.json();
      const models = (data.models || [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean)
        .sort();
      return { ok: true, models, items: enrich(models) };
    }
    if (kind === 'anthropic') {
      const base = String(provider.base_url || DEFAULT_BASE.anthropic).replace(/\/+$/, '').replace(/\/v1\/messages$/, '');
      const url = String(provider.models_url || '').trim() || `${base}/v1/models`;
      const headers = { 'anthropic-version': '2023-06-01', ...(provider.extra_headers || {}) };
      if (provider.api_key) headers['x-api-key'] = provider.api_key;
      const res = await fetch(url, { headers, signal: link.signal });
      if (res.ok) {
        const data = await res.json();
        const models = (data.data || []).map((m) => m.id).filter(Boolean).sort();
        if (models.length) return { ok: true, models, items: enrich(models) };
      }
      const fallback = [
        'claude-sonnet-4-6',
        'claude-opus-4-6',
        'claude-sonnet-4-20250514',
        'claude-opus-4-20250514',
        'claude-3-7-sonnet-20250219',
      ];
      return { ok: true, fallback: true, models: fallback, items: enrich(fallback) };
    }
    const base = String(provider.base_url || DEFAULT_BASE.openai)
      .replace(/\/+$/, '')
      .replace(/\/chat\/completions$/, '');
    const candidates = [];
    if (String(provider.models_url || '').trim()) candidates.push(String(provider.models_url).trim());
    const defaultUrl = `${base}/models`;
    if (!candidates.includes(defaultUrl)) candidates.push(defaultUrl);
    if (!/\/v1$/i.test(base)) {
      const v1Url = `${base}/v1/models`;
      if (!candidates.includes(v1Url)) candidates.push(v1Url);
    }
    const headers = { ...(provider.extra_headers || {}) };
    if (provider.api_key) headers.Authorization = `Bearer ${provider.api_key}`;

    let lastErr = '';
    for (const url of candidates) {
      const res = await fetch(url, { headers, signal: link.signal });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        lastErr = `HTTP ${res.status}: ${txt.slice(0, 180)}`;
        continue;
      }
      const data = await res.json();
      const list = Array.isArray(data.data) ? data.data : (Array.isArray(data.models) ? data.models : []);
      const models = list.map((m) => (typeof m === 'string' ? m : (m?.id || m?.name || ''))).filter(Boolean).sort();
      return { ok: true, models, items: enrich(models) };
    }
    return { ok: false, error: lastErr || '未获取到模型列表', models: [], items: [] };
  } catch (e) {
    return { ok: false, error: e.message || String(e), models: [], items: [] };
  } finally {
    link.cleanup();
  }
}

async function testProvider(provider) {
  if (!providerReady(provider)) {
    return { ok: false, error: '请填写 API 地址与 API Key（本地 Ollama 可不填 Key）' };
  }
  const t0 = Date.now();
  const resp = await chat(
    provider,
    [{ role: 'user', content: '请只回复：OK' }],
    null,
    { temperature: 0, maxTokens: 16, timeoutMs: 30000 },
  );
  const latency_ms = Date.now() - t0;
  if (resp.error) return { ok: false, error: resp.error, latency_ms };
  return {
    ok: true,
    reply: String(resp.text || '').trim() || 'OK',
    model: provider.model || '',
    latency_ms,
    supports_vision: inferSupportsVision(provider),
    context_window: inferContextWindow(provider),
    usage: resp.usage || null,
  };
}

module.exports = {
  DEFAULT_MODELS,
  DEFAULT_BASE,
  PROVIDER_PRESETS,
  providerReady,
  inferSupportsVision,
  inferContextWindow,
  normalizeUsage,
  sanitizeGeminiSchema,
  openaiPayload,
  openaiResponsesPayload,
  anthropicPayload,
  geminiPayload,
  chat,
  chatStream,
  listModels,
  testProvider,
};
