import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Plus, Search, RefreshCw, Check, X, Eye, EyeOff, Brain, Trash2,
  ExternalLink, Loader2, Sparkles, CloudDownload, KeyRound, Server,
  CheckCircle2, AlertTriangle, Play, Globe, Cpu, SlidersHorizontal,
} from 'lucide-react';
import { api } from '../../api.js';
import { uid } from '../../helpers.js';
import ModelConfigModal, { EFFORT_LABELS, formatCtxShort } from './ModelConfigModal.jsx';

const KIND_OPTIONS = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'anthropic', label: 'Anthropic Claude' },
  { value: 'gemini', label: 'Google Gemini' },
];

function hydrateLocalProviders(rawList = []) {
  return (Array.isArray(rawList) ? rawList : []).map((p) => {
    const models = Array.isArray(p.models) && p.models.length > 0
      ? p.models.map((m) => ({
        id: m.id,
        name: m.name || m.id,
        enabled: m.enabled !== false,
        context_window: Number(m.context_window || p.context_window || 128000),
        max_context_window: Number(m.max_context_window || m.context_window || p.context_window || 128000),
        ...(m.max_output_tokens ? { max_output_tokens: Number(m.max_output_tokens) } : {}),
        supports_vision: Boolean(m.supports_vision),
        reasoning: Boolean(m.reasoning || (Array.isArray(m.efforts) && m.efforts.length)),
        supports_fast_mode: Boolean(m.supports_fast_mode),
        ...(m.wire_api ? { wire_api: m.wire_api } : {}),
        ...(m.modalities ? { modalities: m.modalities } : {}),
        ...(m.pricing ? { pricing: m.pricing } : {}),
        ...(m.auto_compact_ratio != null ? { auto_compact_ratio: Number(m.auto_compact_ratio) } : {}),
        efforts: Array.isArray(m.efforts) ? m.efforts : [],
        default_effort: m.default_effort || '',
        source: m.source || 'preset',
      }))
      : (p.model ? [{
        id: p.model,
        name: p.model,
        enabled: true,
        context_window: Number(p.context_window || 128000),
        max_context_window: Number(p.context_window || 128000),
        supports_vision: p.supports_vision === true,
        reasoning: /(reasoner|r1|thinking|v4|gpt-5|gpt-6|claude|gemini)/i.test(p.model),
        efforts: [],
        default_effort: '',
        source: 'legacy',
      }] : []);
    return {
      ...p,
      enabled: p.enabled !== false,
      prompt_caching: p.prompt_caching !== false,
      models,
      api_key: '',
      _hasKey: Boolean(p.has_key),
      _keyMask: p.api_key || '',
      _clearKey: false,
    };
  });
}

function toSavePayload(p) {
  const firstEnabled = (p.models || []).find((m) => m.enabled) || (p.models || [])[0];
  return {
    id: p.id,
    preset_id: p.preset_id || '',
    name: p.name || '未命名供应商',
    kind: p.kind || 'openai',
    base_url: String(p.base_url || '').trim(),
    models_url: String(p.models_url || '').trim(),
    docs_url: String(p.docs_url || '').trim(),
    region: p.region || '',
    enabled: p.enabled !== false,
    prompt_caching: p.prompt_caching !== false,
    model: firstEnabled?.id || p.model || '',
    max_tokens: p.max_tokens ?? 8192,
    models: (p.models || []).map((m) => ({
      id: m.id,
      name: m.name || m.id,
      enabled: m.enabled !== false,
      context_window: Number(m.context_window || 128000),
      max_context_window: Number(m.max_context_window || m.context_window || 128000),
      ...(m.max_output_tokens ? { max_output_tokens: Number(m.max_output_tokens) } : {}),
      supports_vision: Boolean(m.supports_vision),
      reasoning: Boolean(m.reasoning),
      supports_fast_mode: Boolean(m.supports_fast_mode),
      ...(m.wire_api && m.wire_api !== 'auto' ? { wire_api: m.wire_api } : {}),
      ...(m.modalities ? { modalities: m.modalities } : {}),
      ...(m.pricing ? { pricing: m.pricing } : {}),
      ...(m.auto_compact_ratio != null ? { auto_compact_ratio: Number(m.auto_compact_ratio) } : {}),
      ...(Array.isArray(m.efforts) && m.efforts.length ? { efforts: m.efforts, default_effort: m.default_effort || m.efforts[0] } : (m.default_effort ? { default_effort: m.default_effort } : {})),
      source: m.source || 'preset',
    })),
    api_key: p._clearKey ? '' : (p.api_key?.trim() ? p.api_key.trim() : (p._hasKey ? '__KEEP__' : '')),
    _clear_key: Boolean(p._clearKey),
  };
}

/**
 * Master-Detail Model Provider & Multi-Model Manager.
 * Reusable in both the standalone Agent Window and Settings Modal.
 */
export default function ProvidersManager({
  config = null,
  onConfigSaved,
  compact = false,
  toast,
}) {
  const [providers, setProviders] = useState(() => hydrateLocalProviders(config?.providers));
  const [activeProviderId, setActiveProviderId] = useState(config?.active_provider || '');
  const [selectedId, setSelectedId] = useState(() => config?.active_provider || config?.providers?.[0]?.id || '');

  // Catalog picker state (47 built-in presets + 1-click catalog sync)
  const [presets, setPresets] = useState([]);
  const [catalogMeta, setCatalogMeta] = useState({ updated_at: '', synced: false, total: 0, model_count: 1095 });
  const [addingPreset, setAddingPreset] = useState(false);
  const [presetSearch, setPresetSearch] = useState('');
  const [presetRegion, setPresetRegion] = useState('all'); // 'all' | 'cn' | 'global' | 'local'
  const [syncingCatalog, setSyncingCatalog] = useState(false);

  // Per-provider detail state
  const [showKey, setShowKey] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [onlyEnabledModels, setOnlyEnabledModels] = useState(false);
  const [customModelId, setCustomModelId] = useState('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [testingKey, setTestingKey] = useState(''); // providerId or `${providerId}:${modelId}`
  const [testResults, setTestResults] = useState({});
  const [editingModelId, setEditingModelId] = useState('');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    const next = hydrateLocalProviders(config?.providers);
    setProviders(next);
    setActiveProviderId(config?.active_provider || next[0]?.id || '');
    setSelectedId((cur) => (cur && next.some((p) => p.id === cur) ? cur : (config?.active_provider || next[0]?.id || '')));
    setDirty(false);
  }, [config]);

  const loadPresets = useCallback(async () => {
    try {
      const res = await api.aiPresets();
      setPresets(Array.isArray(res?.presets) ? res.presets : []);
      setCatalogMeta({
        updated_at: res?.updated_at || '',
        synced: Boolean(res?.synced),
        total: res?.presets?.length || 0,
        model_count: res?.model_index_count || 1095,
      });
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    void loadPresets();
  }, [loadPresets]);

  const persistProviders = useCallback(async (nextList, nextActiveId = activeProviderId, quiet = false) => {
    setSaving(true);
    try {
      const act = nextList.some((p) => p.id === nextActiveId) ? nextActiveId : (nextList[0]?.id || '');
      const res = await api.saveConfig({
        providers: nextList.map(toSavePayload),
        active_provider: act,
      });
      const savedCfg = res?.config || res;
      setDirty(false);
      onConfigSaved?.(savedCfg);
      if (!quiet) toast?.('供应商与模型配置已保存', 'success');
      return savedCfg;
    } catch (e) {
      toast?.(`保存失败：${e.message || e}`, 'error');
      return null;
    } finally {
      setSaving(false);
    }
  }, [activeProviderId, onConfigSaved, toast]);

  const selected = useMemo(
    () => providers.find((p) => p.id === selectedId) || null,
    [providers, selectedId],
  );

  const patchSelected = (patch, autoSave = false) => {
    if (!selected) return;
    const nextList = providers.map((p) => (p.id === selected.id ? { ...p, ...patch } : p));
    setProviders(nextList);
    if (autoSave) {
      void persistProviders(nextList, activeProviderId, true);
    } else {
      setDirty(true);
    }
  };

  const patchModel = (modelId, patch, autoSave = true) => {
    if (!selected) return;
    const nextModels = (selected.models || []).map((m) => (m.id === modelId ? { ...m, ...patch } : m));
    patchSelected({ models: nextModels }, autoSave);
  };

  const removeModel = (modelId) => {
    if (!selected) return;
    const nextModels = (selected.models || []).filter((m) => m.id !== modelId);
    patchSelected({ models: nextModels }, true);
  };

  const addCustomModel = () => {
    if (!selected) return;
    const id = customModelId.trim();
    if (!id) return;
    if ((selected.models || []).some((m) => m.id === id)) {
      toast?.(`模型 ${id} 已在列表中`, 'info');
      return;
    }
    const nextModels = [
      {
        id,
        name: id,
        enabled: true,
        context_window: 128000,
        supports_vision: /(vl|vision|4o|4\.1|gpt-5|gpt-6|claude|gemini|grok|flash)/i.test(id),
        reasoning: /(reasoner|r1|thinking|v4|gpt-5|gpt-6|claude|gemini)/i.test(id),
        efforts: [],
        default_effort: '',
        source: 'custom',
      },
      ...(selected.models || []),
    ];
    setCustomModelId('');
    patchSelected({ models: nextModels }, true);
    toast?.(`已添加模型 ${id}`, 'success');
  };

  const addFromPreset = async (preset) => {
    const newId = uid('prov');
    const item = preset ? {
      id: newId,
      preset_id: preset.id,
      name: preset.name,
      kind: preset.kind || 'openai',
      base_url: preset.base_url || '',
      models_url: preset.models_url || '',
      docs_url: preset.docs_url || '',
      region: preset.region || 'global',
      enabled: true,
      prompt_caching: preset.prompt_caching !== false,
      model: preset.models?.[0]?.id || '',
      models: (preset.models || []).map((m) => ({ ...m })),
      api_key: '',
      _hasKey: false,
      _keyMask: '',
      _clearKey: false,
    } : {
      id: newId,
      preset_id: 'custom',
      name: '自定义 OpenAI 兼容',
      kind: 'openai',
      base_url: 'https://api.openai.com/v1',
      models_url: '',
      docs_url: '',
      region: 'global',
      enabled: true,
      prompt_caching: true,
      model: '',
      models: [],
      api_key: '',
      _hasKey: false,
      _keyMask: '',
      _clearKey: false,
    };
    const nextList = [...providers, item];
    const nextAct = activeProviderId || newId;
    setProviders(nextList);
    setActiveProviderId(nextAct);
    setSelectedId(newId);
    setAddingPreset(false);
    setModelSearch('');
    await persistProviders(nextList, nextAct, true);
    toast?.(`已添加供应商「${item.name}」（预置 ${item.models.length} 个模型）`, 'success');
  };

  const deleteProvider = async (provId) => {
    const target = providers.find((p) => p.id === provId);
    if (!target) return;
    if (!window.confirm(`确定删除供应商「${target.name}」及其模型配置？`)) return;
    const nextList = providers.filter((p) => p.id !== provId);
    const nextAct = nextList.some((p) => p.id === activeProviderId) ? activeProviderId : (nextList[0]?.id || '');
    setProviders(nextList);
    setActiveProviderId(nextAct);
    setSelectedId(nextList[0]?.id || '');
    await persistProviders(nextList, nextAct, true);
    toast?.(`已删除供应商「${target.name}」`, 'info');
  };

  const handleFetchModels = async () => {
    if (!selected) return;
    setFetchingModels(true);
    try {
      const res = await api.aiModels({ provider: toSavePayload(selected) });
      if (!res?.ok || !Array.isArray(res.items) || res.items.length === 0) {
        toast?.(`拉取失败：${res?.error || '服务端未返回模型列表，可手动输入模型 ID 添加'}`, 'warn');
        return;
      }
      const existing = selected.models || [];
      const existingById = new Map(existing.map((m) => [m.id, m]));
      const merged = [...existing];
      let addedCount = 0;
      const hadAnyEnabled = existing.some((m) => m.enabled);

      for (const item of res.items) {
        if (!item?.id) continue;
        if (existingById.has(item.id)) continue;
        addedCount += 1;
        merged.push({
          ...item,
          // If provider had 0 models before, enable first 6 discovered models automatically!
          enabled: !hadAnyEnabled && addedCount <= 6,
          source: 'discovered',
        });
      }
      setOnlyEnabledModels(false);
      setModelSearch('');
      patchSelected({ models: merged }, true);
      toast?.(`已拉取 ${res.items.length} 个在线模型（新增 ${addedCount} 个），可直接勾选启用与配置能力`, 'success');
    } catch (e) {
      toast?.(`拉取模型列表失败：${e.message || e}`, 'error');
    } finally {
      setFetchingModels(false);
    }
  };

  const handleTest = async (modelId = '') => {
    if (!selected) return;
    const key = modelId ? `${selected.id}:${modelId}` : selected.id;
    setTestingKey(key);
    try {
      const res = await api.testAI({
        provider: toSavePayload(selected),
        ...(modelId ? { model_id: modelId } : {}),
      });
      setTestResults((prev) => ({ ...prev, [key]: res }));
      if (res?.ok) {
        toast?.(`✓ ${modelId || selected.name} 连接成功（${res.latency_ms || 0}ms）`, 'success');
      } else {
        toast?.(`连接失败：${res?.error || '未知错误'}`, 'error');
      }
    } catch (e) {
      setTestResults((prev) => ({ ...prev, [key]: { ok: false, error: e.message } }));
    } finally {
      setTestingKey('');
    }
  };

  const handleSyncCatalog = async () => {
    setSyncingCatalog(true);
    try {
      const res = await api.syncAiCatalog();
      if (res?.ok) {
        await loadPresets();
        toast?.(`已同步最新模型目录：${res.presets_count} 家供应商 · ${res.model_index_count} 项模型规格`, 'success');
      }
    } catch (e) {
      toast?.(`同步目录失败：${e.message || e}`, 'warn');
    } finally {
      setSyncingCatalog(false);
    }
  };

  const filteredPresets = useMemo(() => {
    const q = presetSearch.trim().toLowerCase();
    return presets.filter((pr) => {
      if (presetRegion !== 'all' && pr.region !== presetRegion) return false;
      if (!q) return true;
      return `${pr.name} ${pr.name_en || ''} ${pr.id} ${pr.base_url || ''}`.toLowerCase().includes(q);
    });
  }, [presets, presetSearch, presetRegion]);

  const visibleModels = useMemo(() => {
    if (!selected) return [];
    const q = modelSearch.trim().toLowerCase();
    return (selected.models || []).filter((m) => {
      if (onlyEnabledModels && !m.enabled) return false;
      if (!q) return true;
      return `${m.name || ''} ${m.id}`.toLowerCase().includes(q);
    });
  }, [selected, modelSearch, onlyEnabledModels]);

  const openExternal = (url) => {
    if (!url) return;
    if (window.meoDesktop?.openExternal) void window.meoDesktop.openExternal(url);
    else window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <div className={`pm-root ${compact ? 'compact' : ''}`}>
      {/* Left Column: Configured Providers */}
      <aside className="pm-left">
        <div className="pm-left-head">
          <div>
            <strong>模型供应商 ({providers.length})</strong>
            <div className="muted-sm" style={{ fontSize: 11 }}>
              1 个 Key 管理旗下全部模型
            </div>
          </div>
          <button
            type="button"
            className="btn tiny primary"
            onClick={() => setAddingPreset(true)}
          >
            <Plus size={12} /> 添加
          </button>
        </div>

        <div className="pm-prov-list">
          {providers.length === 0 ? (
            <div className="pm-empty-left">
              尚未添加任何供应商，点击上方「+ 添加」从 47 家 2026 主流预设中一键配置。
            </div>
          ) : (
            providers.map((p) => {
              const enabledCount = (p.models || []).filter((m) => m.enabled).length;
              const ready = p._hasKey || Boolean(p.api_key?.trim()) || /127\.0\.0\.1|localhost|ollama/i.test(p.base_url || '');
              return (
                <button
                  key={p.id}
                  type="button"
                  className={`pm-prov-item ${!addingPreset && selectedId === p.id ? 'active' : ''}`}
                  onClick={() => { setAddingPreset(false); setSelectedId(p.id); setShowKey(false); }}
                >
                  <div className="row justify-between gap-6" style={{ width: '100%' }}>
                    <span className="row gap-6 min-w-0">
                      <span className={`pm-dot ${ready && p.enabled ? 'ok' : ''}`} />
                      <strong className="pm-prov-name">{p.name}</strong>
                    </span>
                    <span className="pm-count-badge">{enabledCount}/{p.models?.length || 0}</span>
                  </div>
                  <div className="pm-prov-sub">
                    <span>{p.kind === 'anthropic' ? 'Anthropic' : (p.kind === 'gemini' ? 'Gemini' : 'OpenAI')}</span>
                    {activeProviderId === p.id && <span className="tag ok">默认</span>}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="pm-left-foot">
          <button
            type="button"
            className="btn tiny ghost"
            style={{ width: '100%', justifyContent: 'center' }}
            disabled={syncingCatalog}
            onClick={handleSyncCatalog}
            title={`从在线模型目录同步最新厂商预设与规格${catalogMeta.updated_at ? `\n目录版本：${catalogMeta.updated_at}` : ''}`}
          >
            {syncingCatalog ? <Loader2 size={11} className="spin" /> : <CloudDownload size={11} />}
            同步最新模型目录 ({catalogMeta.total || presets.length})
          </button>
        </div>
      </aside>

      {/* Right Column: Add Catalog Picker OR Selected Provider Detail + Multi-Model List */}
      <section className="pm-right">
        {addingPreset || !selected ? (
          <div className="pm-catalog-view">
            <div className="pm-catalog-head">
              <div>
                <h3>添加模型供应商</h3>
                <div className="muted-sm">内置最新主流模型供应商目录（{catalogMeta.total || presets.length || 47} 家预设 · {catalogMeta.model_count || 1095} 项模型规格），支持一键同步更新</div>
              </div>
              <div className="row gap-6">
                <button type="button" className="btn small" onClick={() => addFromPreset(null)}>
                  <Server size={13} /> 自定义 OpenAI 兼容
                </button>
                {selected && (
                  <button type="button" className="icon-btn" onClick={() => setAddingPreset(false)}><X size={15} /></button>
                )}
              </div>
            </div>

            <div className="pm-catalog-toolbar">
              <div className="pm-search-input">
                <Search size={13} className="muted-icon" />
                <input
                  value={presetSearch}
                  onChange={(e) => setPresetSearch(e.target.value)}
                  placeholder="搜索 47 家厂商（DeepSeek / 百炼 / 火山 / 智谱 / Gemini / Ollama…）"
                  autoFocus
                />
              </div>
              <div className="pm-region-pills">
                {[
                  { id: 'all', label: '全部' },
                  { id: 'cn', label: '国内直连' },
                  { id: 'global', label: '海外 / 聚合' },
                  { id: 'local', label: '本地模型' },
                ].map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className={presetRegion === r.id ? 'active' : ''}
                    onClick={() => setPresetRegion(r.id)}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="pm-preset-grid">
              {filteredPresets.map((pr) => (
                <button
                  key={pr.id}
                  type="button"
                  className="pm-preset-card"
                  onClick={() => addFromPreset(pr)}
                >
                  <div className="row justify-between gap-6">
                    <strong>{pr.name}</strong>
                    <span className="tag">
                      {pr.region === 'local' ? '本地' : (pr.region === 'cn' ? '国内' : '国际')}
                    </span>
                  </div>
                  <div className="pm-preset-url">{pr.base_url || '需填写自定义 Endpoint'}</div>
                  <div className="pm-preset-foot">
                    <span>{pr.models?.length > 0 ? `预置 ${pr.models.length} 个模型` : '添加后一键拉取模型'}</span>
                    <span className="pm-preset-add"><Plus size={11} /> 添加</span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="pm-detail-view">
            {/* Provider Header */}
            <div className="pm-detail-head">
              <div className="row gap-8 min-w-0">
                <h3 style={{ margin: 0 }}>{selected.name}</h3>
                {selected.docs_url && (
                  <button type="button" className="btn tiny ghost" onClick={() => openExternal(selected.docs_url)}>
                    <ExternalLink size={11} /> 获取 Key / 文档
                  </button>
                )}
              </div>
              <div className="row gap-6">
                {dirty && (
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={saving}
                    onClick={() => persistProviders(providers, activeProviderId, false)}
                  >
                    {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />} 保存连接信息
                  </button>
                )}
                {activeProviderId !== selected.id && (
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => {
                      setActiveProviderId(selected.id);
                      void persistProviders(providers, selected.id, true);
                      toast?.(`已将「${selected.name}」设为默认供应商`, 'success');
                    }}
                  >
                    设为默认
                  </button>
                )}
                <button
                  type="button"
                  className="btn small"
                  disabled={testingKey === selected.id}
                  onClick={() => handleTest('')}
                >
                  {testingKey === selected.id ? <Loader2 size={12} className="spin" /> : <Play size={12} />} 测试连接
                </button>
                <button
                  type="button"
                  className="btn small danger ghost"
                  onClick={() => deleteProvider(selected.id)}
                  title="删除该供应商"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>

            {/* Connection Card */}
            <div className="pm-conn-card">
              <div className="pm-conn-grid">
                <div className="field">
                  <label><KeyRound size={11} /> API Key {selected._hasKey && !selected._clearKey ? <span className="muted-sm">（已保存：{selected._keyMask}）</span> : ''}</label>
                  <div className="row gap-4">
                    <input
                      className="input mono flex-1"
                      type={showKey ? 'text' : 'password'}
                      value={selected.api_key}
                      placeholder={selected._hasKey ? '留空保持已保存 Key' : '粘贴 API Key（本地留空）'}
                      onChange={(e) => patchSelected({ api_key: e.target.value, _clearKey: false }, false)}
                    />
                    <button type="button" className="icon-btn" onClick={() => setShowKey((v) => !v)} title={showKey ? '隐藏' : '显示'}>
                      {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>

                <div className="field">
                  <label><Globe size={11} /> API Base URL</label>
                  <input
                    className="input mono"
                    value={selected.base_url || ''}
                    placeholder="https://api.deepseek.com"
                    onChange={(e) => patchSelected({ base_url: e.target.value }, false)}
                  />
                </div>

                <div className="field">
                  <label>显示名称</label>
                  <input
                    className="input"
                    value={selected.name || ''}
                    onChange={(e) => patchSelected({ name: e.target.value }, false)}
                  />
                </div>

                <div className="field">
                  <label><Cpu size={11} /> 协议类型</label>
                  <select
                    className="input"
                    value={selected.kind || 'openai'}
                    onChange={(e) => patchSelected({ kind: e.target.value }, false)}
                  >
                    {KIND_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                </div>
              </div>

              <div className="row justify-between gap-8 mt-8" style={{ flexWrap: 'wrap' }}>
                <label className="switch-inline">
                  <input
                    type="checkbox"
                    checked={selected.prompt_caching !== false}
                    onChange={(e) => patchSelected({ prompt_caching: e.target.checked }, true)}
                  />
                  <span>启用 Prompt Caching（大幅降低长会话 Token 消耗）</span>
                </label>
                {testResults[selected.id] && (
                  <span className={`pm-test-pill ${testResults[selected.id].ok ? 'ok' : 'err'}`}>
                    {testResults[selected.id].ok
                      ? <><CheckCircle2 size={12} /> 连通正常 · {testResults[selected.id].latency_ms || 0}ms</>
                      : <><AlertTriangle size={12} /> {testResults[selected.id].error}</>}
                  </span>
                )}
              </div>
            </div>

            {/* Unified Interactive Multi-Model Manager (NO broken datalist!) */}
            <div className="pm-models-panel">
              <div className="pm-models-head">
                <div className="row gap-8">
                  <strong>模型列表 ({(selected.models || []).filter((m) => m.enabled).length} 已启用 / 共 {selected.models?.length || 0} 个)</strong>
                  <label className="switch-inline" style={{ fontSize: 11.5 }}>
                    <input
                      type="checkbox"
                      checked={onlyEnabledModels}
                      onChange={(e) => setOnlyEnabledModels(e.target.checked)}
                    />
                    <span>仅看已启用</span>
                  </label>
                </div>

                <div className="row gap-6">
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={fetchingModels}
                    onClick={handleFetchModels}
                    title="从服务商 /models 端点实时拉取全部可用模型并自动匹配视觉/上下文/推理能力"
                  >
                    {fetchingModels ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                    拉取在线模型
                  </button>
                </div>
              </div>

              <div className="pm-models-toolbar">
                <div className="pm-search-input flex-1">
                  <Search size={12} className="muted-icon" />
                  <input
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder="筛选模型名称或 ID…"
                  />
                </div>
                <div className="row gap-4">
                  <input
                    className="input mono"
                    style={{ width: 200, height: 30, fontSize: 12 }}
                    value={customModelId}
                    onChange={(e) => setCustomModelId(e.target.value)}
                    placeholder="手动添加模型 ID…"
                    onKeyDown={(e) => { if (e.key === 'Enter') addCustomModel(); }}
                  />
                  <button type="button" className="btn small" disabled={!customModelId.trim()} onClick={addCustomModel}>
                    <Plus size={12} /> 添加
                  </button>
                </div>
              </div>

              <div className="pm-models-list">
                {visibleModels.length === 0 ? (
                  <div className="pm-models-empty">
                    <Sparkles size={20} className="muted-icon" />
                    <div>{selected.models?.length ? '没有匹配的模型' : '暂无模型，请先填入 API Key（保存后）点击上方「拉取在线模型」或手动输入模型 ID 添加'}</div>
                  </div>
                ) : (
                  visibleModels.map((m) => {
                    const testKey = `${selected.id}:${m.id}`;
                    const mTest = testResults[testKey];
                    return (
                      <div key={m.id} className={`pm-model-row ${m.enabled ? 'enabled' : ''}`}>
                        <div className="pm-model-info">
                          <div className="pm-model-name" title={m.name || m.id}>{m.name || m.id}</div>
                          {m.name && m.name !== m.id && <code className="pm-model-id" title={m.id}>{m.id}</code>}
                          {mTest && (
                            <div className={`pm-model-test-msg ${mTest.ok ? 'ok' : 'err'}`}>
                              {mTest.ok ? `✓ 测试通过 (${mTest.latency_ms}ms)` : `✕ ${mTest.error}`}
                            </div>
                          )}
                        </div>

                        <div className="pm-model-caps">
                          {m.supports_vision && (
                            <button
                              type="button"
                              className="pm-cap-chip on vision"
                              onClick={() => setEditingModelId(m.id)}
                              title="支持图片输入（点击打开模型配置）"
                            >
                              <Eye size={11} /> 识图
                            </button>
                          )}
                          {m.reasoning && (
                            <button
                              type="button"
                              className="pm-cap-chip on think"
                              onClick={() => setEditingModelId(m.id)}
                              title="点击调节推理思考强度档位"
                            >
                              <Brain size={11} /> {EFFORT_LABELS[m.default_effort] || '思考'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="pm-cap-chip ctx"
                            onClick={() => setEditingModelId(m.id)}
                            title="点击调节上下文上限、推理强度与能力参数"
                          >
                            {formatCtxShort(m.context_window)}
                          </button>
                          <button
                            type="button"
                            className="icon-btn micro"
                            onClick={() => setEditingModelId(m.id)}
                            title="配置推理强度、上下文上限、视觉、自动压缩与连通测试"
                          >
                            <SlidersHorizontal size={12} />
                          </button>
                          <label className="meo-switch sm" title={m.enabled ? '已在对话模型选择器中启用' : '点击启用以在对话中可选'}>
                            <input
                              type="checkbox"
                              checked={Boolean(m.enabled)}
                              onChange={(e) => patchModel(m.id, { enabled: e.target.checked })}
                            />
                            <span className="meo-switch-track" />
                          </label>
                          <button
                            type="button"
                            className="icon-btn micro danger"
                            onClick={() => removeModel(m.id)}
                            title="从列表移除此模型"
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        )}
      </section>

      {selected && editingModelId && (() => {
        const targetModel = (selected.models || []).find((m) => m.id === editingModelId);
        if (!targetModel) return null;
        const testKey = `${selected.id}:${targetModel.id}`;
        return (
          <ModelConfigModal
            provider={selected}
            model={targetModel}
            globalCompactRatio={Number(config?.assistant?.auto_compact_ratio || 0.75)}
            testing={testingKey === testKey}
            testResult={testResults[testKey] || null}
            onTest={(mid) => handleTest(mid)}
            onSave={(updatedModel) => {
              patchModel(targetModel.id, updatedModel, true);
              toast?.(`已更新「${updatedModel.name || updatedModel.id}」配置`, 'success');
            }}
            onClose={() => setEditingModelId('')}
          />
        );
      })()}
    </div>
  );
}
