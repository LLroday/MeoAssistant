'use strict';

const DEFAULT_MODELS = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  gemini: 'gemini-2.0-flash',
};

const DEFAULT_BASE = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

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

function normalizeToolCalls(calls) {
  const out = [];
  for (let i = 0; i < (calls || []).length; i += 1) {
    const c = calls[i];
    const fn = c.function || c;
    if (!fn || typeof fn !== 'object') continue;
    let args = fn.arguments !== undefined ? fn.arguments : (fn.input !== undefined ? fn.input : {});
    if (typeof args === 'string') {
      try {
        args = args.trim() ? JSON.parse(args) : {};
      } catch {
        args = { _raw: args };
      }
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      args = { value: args };
    }
    out.push({
      id: c.id || `call_${i}`,
      name: fn.name || '',
      arguments: args,
    });
  }
  return out;
}

function contentToOpenai(content) {
  if (typeof content === 'string' || content === null || content === undefined) return content;
  if (!Array.isArray(content)) return String(content);
  return content.map((b) => {
    if (!b || typeof b !== 'object') return { type: 'text', text: String(b) };
    if (b.type === 'image') {
      const mime = b.mime || 'image/png';
      return { type: 'image_url', image_url: { url: `data:${mime};base64,${b.data || ''}` } };
    }
    return { type: 'text', text: String(b.text || '') };
  });
}

function openaiPayload(provider, messages, tools, temperature, maxTokens) {
  const msgs = [];
  for (const m of messages || []) {
    if (m.role === 'tool') {
      msgs.push({
        role: 'tool',
        tool_call_id: m.tool_call_id || '',
        content: String(m.content || ''),
      });
      continue;
    }
    const item = { role: m.role, content: contentToOpenai(m.content) };
    if (m.name) item.name = m.name;
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      item.tool_calls = m.tool_calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: {
          name: c.name,
          arguments: JSON.stringify(c.arguments || {}),
        },
      }));
      if (item.content === null || item.content === undefined) item.content = '';
    }
    msgs.push(item);
  }
  const payload = {
    model: provider.model || DEFAULT_MODELS.openai,
    messages: msgs,
    max_tokens: Math.trunc(maxTokens || provider.max_tokens || 2048),
  };
  if (Array.isArray(tools) && tools.length) {
    payload.tools = tools;
    payload.tool_choice = 'auto';
  }
  const temp = temperature !== undefined && temperature !== null ? temperature : (provider.temperature ?? 0.2);
  if (temp !== null && temp !== undefined) payload.temperature = Number(temp);
  return payload;
}

async function callOpenai(provider, messages, tools, temperature, maxTokens) {
  const base = String(provider.base_url || DEFAULT_BASE.openai).replace(/\/+$/, '');
  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', ...(provider.extra_headers || {}) };
  if (provider.api_key) headers.Authorization = `Bearer ${provider.api_key}`;
  const payload = openaiPayload(provider, messages, tools, temperature, maxTokens);
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000),
  });
  const rawText = await res.text();
  if (!res.ok) return { error: `HTTP ${res.status}: ${rawText.slice(0, 600)}` };
  const data = JSON.parse(rawText);
  const msg = (data.choices && data.choices[0] && data.choices[0].message) || {};
  let text = msg.content || '';
  if (Array.isArray(text)) {
    text = text.map((b) => (typeof b === 'object' ? (b.text || '') : String(b))).join('');
  }
  return {
    text: String(text || ''),
    tool_calls: normalizeToolCalls(msg.tool_calls || []),
    raw: data,
  };
}

function contentToAnthropic(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [{ type: 'text', text: String(content || '') }];
  return content.map((b) => {
    if (!b || typeof b !== 'object') return { type: 'text', text: String(b) };
    if (b.type === 'image') {
      return {
        type: 'image',
        source: { type: 'base64', media_type: b.mime || 'image/png', data: b.data || '' },
      };
    }
    return { type: 'text', text: String(b.text || '') };
  });
}

async function callAnthropic(provider, messages, tools, temperature, maxTokens) {
  const base = String(provider.base_url || DEFAULT_BASE.anthropic).replace(/\/+$/, '');
  const url = base.endsWith('/v1/messages') ? base : `${base}/v1/messages`;
  const headers = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(provider.extra_headers || {}),
  };
  if (provider.api_key) headers['x-api-key'] = provider.api_key;

  const systemParts = [];
  const msgs = [];
  for (const m of messages || []) {
    if (m.role === 'system') {
      systemParts.push(typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
      continue;
    }
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id || '', content: String(m.content || '') };
      const last = msgs[msgs.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content) && last.content[0]?.type === 'tool_result') {
        last.content.push(block);
      } else {
        msgs.push({ role: 'user', content: [block] });
      }
      continue;
    }
    const blocks = contentToAnthropic(m.content);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments || {} });
      }
    }
    msgs.push({ role: m.role, content: blocks });
  }

  const payload = {
    model: provider.model || DEFAULT_MODELS.anthropic,
    messages: msgs,
    max_tokens: Math.trunc(maxTokens || provider.max_tokens || 2048),
  };
  if (systemParts.length) payload.system = systemParts.join('\n\n');
  if (temperature !== undefined && temperature !== null) payload.temperature = Number(temperature);
  else if (provider.temperature !== undefined) payload.temperature = Number(provider.temperature);
  if (Array.isArray(tools) && tools.length) {
    payload.tools = tools.map((t) => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));
  }

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000),
  });
  const rawText = await res.text();
  if (!res.ok) return { error: `HTTP ${res.status}: ${rawText.slice(0, 600)}` };
  const data = JSON.parse(rawText);
  const texts = [];
  const toolCalls = [];
  for (const b of data.content || []) {
    if (b.type === 'text') texts.push(b.text || '');
    else if (b.type === 'tool_use') {
      toolCalls.push({ id: b.id || '', name: b.name || '', arguments: b.input || {} });
    }
  }
  return { text: texts.join(''), tool_calls: toolCalls, raw: data };
}

function contentToGeminiParts(content) {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) return [{ text: String(content || '') }];
  return content.map((b) => {
    if (!b || typeof b !== 'object') return { text: String(b) };
    if (b.type === 'image') {
      return { inlineData: { mimeType: b.mime || 'image/png', data: b.data || '' } };
    }
    return { text: String(b.text || '') };
  });
}

async function callGemini(provider, messages, tools, temperature, maxTokens) {
  const base = String(provider.base_url || DEFAULT_BASE.gemini).replace(/\/+$/, '');
  const model = provider.model || DEFAULT_MODELS.gemini;
  const key = provider.api_key || '';
  const url = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent${key ? `?key=${encodeURIComponent(key)}` : ''}`;

  const systemParts = [];
  const contents = [];
  for (const m of messages || []) {
    if (m.role === 'system') {
      systemParts.push(typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
      continue;
    }
    if (m.role === 'tool') {
      let parsed;
      try { parsed = JSON.parse(String(m.content || '{}')); } catch { parsed = { result: String(m.content || '') }; }
      contents.push({
        role: 'user',
        parts: [{ functionResponse: { name: m.name || 'tool', response: parsed } }],
      });
      continue;
    }
    const role = m.role === 'assistant' ? 'model' : 'user';
    const parts = contentToGeminiParts(m.content);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        parts.push({ functionCall: { name: tc.name, args: tc.arguments || {} } });
      }
    }
    contents.push({ role, parts });
  }

  const payload = {
    contents,
    generationConfig: {
      temperature: Number(temperature !== undefined && temperature !== null ? temperature : (provider.temperature ?? 0.2)),
      maxOutputTokens: Math.trunc(maxTokens || provider.max_tokens || 2048),
    },
  };
  if (systemParts.length) {
    payload.systemInstruction = { parts: [{ text: systemParts.join('\n\n') }] };
  }
  if (Array.isArray(tools) && tools.length) {
    payload.tools = [{
      functionDeclarations: tools.map((t) => ({
        name: t.function.name,
        description: t.function.description || '',
        parameters: t.function.parameters || { type: 'object', properties: {} },
      })),
    }];
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(provider.extra_headers || {}) },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000),
  });
  const rawText = await res.text();
  if (!res.ok) return { error: `HTTP ${res.status}: ${rawText.slice(0, 600)}` };
  const data = JSON.parse(rawText);
  const parts = data.candidates?.[0]?.content?.parts || [];
  const texts = [];
  const toolCalls = [];
  parts.forEach((part, idx) => {
    if (part.text) texts.push(part.text);
    if (part.functionCall) {
      toolCalls.push({
        id: `gemini_${idx}`,
        name: part.functionCall.name || '',
        arguments: part.functionCall.args || {},
      });
    }
  });
  return { text: texts.join(''), tool_calls: toolCalls, raw: data };
}

async function chat(provider, messages, tools = null, { temperature = null, maxTokens = null } = {}) {
  if (!providerReady(provider)) {
    return { error: 'AI 服务尚未配置，请先在设置中填写 API 地址和 Key。' };
  }
  try {
    const kind = provider.kind || 'openai';
    if (kind === 'anthropic') return await callAnthropic(provider, messages, tools, temperature, maxTokens);
    if (kind === 'gemini') return await callGemini(provider, messages, tools, temperature, maxTokens);
    return await callOpenai(provider, messages, tools, temperature, maxTokens);
  } catch (e) {
    return { error: `${e.name || 'Error'}: ${e.message || String(e)}` };
  }
}

async function testProvider(provider) {
  if (!providerReady(provider)) {
    return { ok: false, error: '请填写 API 地址与 API Key（本地 Ollama 可不填 Key）' };
  }
  const resp = await chat(
    provider,
    [{ role: 'user', content: '请只回复：OK' }],
    null,
    { temperature: 0, maxTokens: 16 },
  );
  if (resp.error) return { ok: false, error: resp.error };
  return { ok: true, reply: String(resp.text || '').trim() || 'OK', model: provider.model || '' };
}

module.exports = {
  DEFAULT_MODELS,
  DEFAULT_BASE,
  providerReady,
  chat,
  testProvider,
};
