import React, { useMemo, useState } from 'react';
import {
  X, ChevronRight, ChevronDown, Play, Loader2, CheckCircle2, AlertTriangle, HelpCircle,
} from 'lucide-react';

export const EFFORT_LABELS = {
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
  ultra: '极致',
};

export function formatCtxShort(n) {
  const num = Number(n || 128000);
  if (num >= 1000000) {
    const m = num / 1000000;
    return `${Number.isInteger(m) || Math.abs(m - Math.round(m)) < 0.08 ? Math.round(m) : m.toFixed(1)}M`;
  }
  return `${Math.round(num / 1000)}K`;
}

function formatNum(n) {
  const num = Number(n || 0);
  return num > 0 ? num.toLocaleString('en-US') : '-';
}

function formatPrice(val, currency = 'USD') {
  if (val === undefined || val === null || Number.isNaN(Number(val))) return null;
  const num = Number(val);
  if (num === 0) return '免费';
  const sym = currency === 'CNY' || currency === 'RMB' ? '¥' : '$';
  return `${sym}${num} / 百万 tokens`;
}

function buildContextPresets(maxCtx) {
  const ceiling = Math.max(32768, Number(maxCtx || 128000));
  const candidates = [];
  if (ceiling >= 900000) {
    candidates.push(128000, 250000, 500000, ceiling);
  } else if (ceiling >= 350000) {
    candidates.push(128000, 200000, ceiling);
  } else if (ceiling >= 180000) {
    candidates.push(64000, 128000, ceiling);
  } else if (ceiling >= 96000) {
    candidates.push(32768, 65536, ceiling);
  } else {
    candidates.push(ceiling);
  }
  const uniq = [];
  for (const v of candidates) {
    if (v <= ceiling && !uniq.includes(v)) uniq.push(v);
  }
  return uniq.map((v) => ({
    value: v,
    label: v === ceiling ? `${formatCtxShort(v)} · 默认` : formatCtxShort(v),
  }));
}

export default function ModelConfigModal({
  provider,
  model,
  globalCompactRatio = 0.75,
  testing = false,
  testResult = null,
  onTest,
  onSave,
  onClose,
}) {
  const maxCtx = Math.max(
    Number(model?.max_context_window || 0),
    Number(model?.context_window || 128000),
  );
  const effortChoices = useMemo(() => {
    if (Array.isArray(model?.efforts) && model.efforts.length > 0) {
      return model.efforts;
    }
    return ['off', 'low', 'medium', 'high'];
  }, [model?.efforts]);

  const [effort, setEffort] = useState(() => {
    if (model?.default_effort && effortChoices.includes(model.default_effort)) return model.default_effort;
    if (model?.reasoning && effortChoices.includes('high')) return 'high';
    if (model?.reasoning && effortChoices.length) return effortChoices[effortChoices.length - 1];
    return effortChoices[0] || 'off';
  });
  const [contextWindow, setContextWindow] = useState(() => Number(model?.context_window || maxCtx || 128000));
  const [supportsVision, setSupportsVision] = useState(() => Boolean(model?.supports_vision));
  const [enabled, setEnabled] = useState(() => model?.enabled !== false);
  const [compactRatio, setCompactRatio] = useState(() => (
    model?.auto_compact_ratio !== undefined && model?.auto_compact_ratio !== null
      ? Number(model.auto_compact_ratio)
      : null
  ));
  const [wireApi, setWireApi] = useState(() => model?.wire_api || 'auto');
  const [showCompact, setShowCompact] = useState(() => model?.auto_compact_ratio != null);

  const ctxPresets = useMemo(() => buildContextPresets(maxCtx), [maxCtx]);
  const pricing = model?.pricing || null;

  const handleSave = () => {
    const cleanCtx = Math.max(4096, Math.min(Math.max(4000000, maxCtx), Math.trunc(Number(contextWindow) || maxCtx)));
    const isReasoning = effort !== 'off';
    const nextEfforts = Array.isArray(model?.efforts) && model.efforts.length > 0
      ? model.efforts
      : (isReasoning ? ['low', 'medium', 'high'] : []);
    onSave?.({
      ...model,
      enabled,
      context_window: cleanCtx,
      max_context_window: Math.max(maxCtx, cleanCtx),
      supports_vision: Boolean(supportsVision),
      reasoning: isReasoning,
      efforts: nextEfforts,
      default_effort: isReasoning ? effort : '',
      auto_compact_ratio: compactRatio !== null ? Math.max(0.4, Math.min(0.95, Number(compactRatio))) : null,
      ...(provider?.kind === 'openai' ? { wire_api: wireApi } : {}),
      modalities: {
        input: supportsVision ? ['text', 'image'] : ['text'],
        output: model?.modalities?.output || ['text'],
      },
    });
    onClose?.();
  };

  const handleToggleEnabled = () => {
    const nextEnabled = !enabled;
    setEnabled(nextEnabled);
    onSave?.({
      ...model,
      enabled: nextEnabled,
      context_window: Math.max(4096, Math.trunc(Number(contextWindow) || maxCtx)),
      supports_vision: Boolean(supportsVision),
      reasoning: effort !== 'off',
      default_effort: effort !== 'off' ? effort : '',
      auto_compact_ratio: compactRatio,
    });
    onClose?.();
  };

  return (
    <div className="mc-backdrop" onClick={onClose}>
      <div className="mc-modal" onClick={(e) => e.stopPropagation()}>
        <div className="mc-head">
          <div className="min-w-0">
            <h3>{model?.name || model?.id}</h3>
            <div className="mc-sub">
              <span>{provider?.name || '供应商'}</span>
              <span>·</span>
              <code>{model?.id}</code>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <X size={16} />
          </button>
        </div>

        <div className="mc-body">
          {/* Left Column: Reasoning Effort, Context Limit, Auto-Compaction, Specs */}
          <div className="mc-col">
            <div className="mc-section">
              <div className="mc-sec-label">
                <span>默认推理强度</span>
                <span className="mc-help" title="控制模型每轮深度思考的推理档位（现代推理模型通过此参数替代传统的 Temperature）。对话输入框中也可随时切换。">
                  <HelpCircle size={12} />
                </span>
              </div>
              <div className="mc-effort-seg">
                {effortChoices.map((lv) => (
                  <button
                    key={lv}
                    type="button"
                    className={effort === lv ? 'active' : ''}
                    onClick={() => setEffort(lv)}
                  >
                    {EFFORT_LABELS[lv] || lv}
                  </button>
                ))}
              </div>
            </div>

            <div className="mc-section">
              <div className="mc-sec-label">
                <span>上下文上限</span>
                <span className="mc-help" title="限制送入模型的最大上下文窗口，可按成本或响应速度调低；超出自动压缩阈值时会触发无损折叠压缩。">
                  <HelpCircle size={12} />
                </span>
              </div>
              <div className="mc-ctx-pills">
                {ctxPresets.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    className={Number(contextWindow) === p.value ? 'active' : ''}
                    onClick={() => setContextWindow(p.value)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <div className="mc-ctx-input-row">
                <div className="mc-token-input-wrap">
                  <input
                    type="number"
                    min="4096"
                    max={Math.max(4000000, maxCtx)}
                    step="1000"
                    value={contextWindow}
                    onChange={(e) => setContextWindow(Number(e.target.value) || 0)}
                  />
                  <span>tokens</span>
                </div>
                <span className="muted-sm">当前 {formatNum(contextWindow)} tokens</span>
              </div>
            </div>

            <div className="mc-section">
              <button
                type="button"
                className="mc-fold-trigger"
                onClick={() => setShowCompact((v) => !v)}
              >
                {showCompact ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>自动压缩</span>
                <span className="mc-inline-badge">
                  {compactRatio === null
                    ? `默认 (${Math.round(globalCompactRatio * 100)}%)`
                    : `${Math.round(compactRatio * 100)}%`}
                </span>
              </button>
              {showCompact && (
                <div className="mc-compact-box">
                  <div className="mc-ctx-pills">
                    <button type="button" className={compactRatio === null ? 'active' : ''} onClick={() => setCompactRatio(null)}>
                      继承默认 ({Math.round(globalCompactRatio * 100)}%)
                    </button>
                    {[0.6, 0.75, 0.85].map((r) => (
                      <button key={r} type="button" className={compactRatio === r ? 'active' : ''} onClick={() => setCompactRatio(r)}>
                        {Math.round(r * 100)}%
                      </button>
                    ))}
                  </div>
                  <div className="muted-sm mt-6" style={{ fontSize: 11.5 }}>
                    当会话估算 Token 达到上下文上限的该比例时，自动无损折叠早期历史并保留最近对话原文。
                  </div>
                </div>
              )}
            </div>

            <div className="mc-section mc-specs">
              <div className="mc-sec-title">规格</div>
              <div className="mc-kv">
                <span>上游最大上下文</span>
                <strong>{formatNum(maxCtx)} tokens（约 {formatCtxShort(maxCtx)}）</strong>
              </div>
              <div className="mc-kv">
                <span>最大输出</span>
                <strong>{model?.max_output_tokens ? `${formatNum(model.max_output_tokens)} tokens` : '按上游默认'}</strong>
              </div>
              <div className="mc-kv center">
                <span>协议接口</span>
                {provider?.kind === 'openai' ? (
                  <select
                    className="input mc-mini-select"
                    value={wireApi}
                    onChange={(e) => setWireApi(e.target.value)}
                  >
                    <option value="auto">自动选择（官方 GPT-5/6 自动用 Responses）</option>
                    <option value="chat_completions">Chat Completions (/chat/completions)</option>
                    <option value="responses">OpenAI Responses API (/responses)</option>
                  </select>
                ) : (
                  <strong>{provider?.kind === 'anthropic' ? 'Anthropic Messages' : 'Gemini GenerateContent'}</strong>
                )}
              </div>
            </div>
          </div>

          {/* Right Column: Capabilities & Reference Pricing */}
          <div className="mc-col">
            <div className="mc-section">
              <div className="mc-sec-title">能力</div>
              <div className="mc-kv center">
                <span>图片输入</span>
                <select
                  className="input mc-mini-select"
                  value={supportsVision ? 'yes' : 'no'}
                  onChange={(e) => setSupportsVision(e.target.value === 'yes')}
                >
                  <option value="yes">支持（截图直入视觉）</option>
                  <option value="no">不支持（纯文本降级）</option>
                </select>
              </div>
              <div className="mc-kv">
                <span>输入类型</span>
                <strong>{supportsVision ? '文字 · 图片' : '文字'}</strong>
              </div>
              <div className="mc-kv">
                <span>输出类型</span>
                <strong>文字</strong>
              </div>
              <div className="mc-kv">
                <span>深度思考</span>
                <strong>{effort !== 'off' ? `已启用（默认：${EFFORT_LABELS[effort] || effort}）` : '未开启'}</strong>
              </div>
              <div className="mc-kv">
                <span>Fast 加速</span>
                <strong>{model?.supports_fast_mode ? '支持' : '— 未声明'}</strong>
              </div>
            </div>

            {pricing && (
              <div className="mc-section">
                <div className="mc-sec-title">参考报价</div>
                {formatPrice(pricing.input, pricing.currency) && (
                  <div className="mc-kv">
                    <span>文字输入</span>
                    <strong>{formatPrice(pricing.input, pricing.currency)}</strong>
                  </div>
                )}
                {formatPrice(pricing.output, pricing.currency) && (
                  <div className="mc-kv">
                    <span>文字输出</span>
                    <strong>{formatPrice(pricing.output, pricing.currency)}</strong>
                  </div>
                )}
                {formatPrice(pricing.cacheRead, pricing.currency) && (
                  <div className="mc-kv">
                    <span>文字缓存读取</span>
                    <strong>{formatPrice(pricing.cacheRead, pricing.currency)}</strong>
                  </div>
                )}
                {formatPrice(pricing.cacheWrite, pricing.currency) && (
                  <div className="mc-kv">
                    <span>文字缓存写入</span>
                    <strong>{formatPrice(pricing.cacheWrite, pricing.currency)}</strong>
                  </div>
                )}
              </div>
            )}

            <div className="mc-section">
              <div className="mc-sec-title">连通性检查</div>
              <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn small"
                  disabled={testing}
                  onClick={() => onTest?.(model.id)}
                >
                  {testing ? <Loader2 size={12} className="spin" /> : <Play size={12} />} 测试此模型
                </button>
                {testResult && (
                  <span className={`pm-test-pill ${testResult.ok ? 'ok' : 'err'}`}>
                    {testResult.ok
                      ? <><CheckCircle2 size={12} /> 连通正常 · {testResult.latency_ms || 0}ms</>
                      : <><AlertTriangle size={12} /> {testResult.error}</>}
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="mc-foot">
          <button
            type="button"
            className={`btn ${enabled ? '' : 'primary'}`}
            onClick={handleToggleEnabled}
          >
            {enabled ? '停用此模型' : '启用此模型'}
          </button>
          <div className="row gap-8">
            <button type="button" className="btn" onClick={onClose}>取消</button>
            <button type="button" className="btn primary" onClick={handleSave}>保存配置</button>
          </div>
        </div>
      </div>
    </div>
  );
}
