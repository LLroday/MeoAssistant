import React, { useEffect, useState } from 'react';
import { Plus, Trash2, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../../api.js';

export default function SubflowOptionsEditor({ flowId, value = {}, onChange }) {
  const [targetOptions, setTargetOptions] = useState([]);
  const [targetParams, setTargetParams] = useState([]);
  const [showParams, setShowParams] = useState(true);
  const [customKey, setCustomKey] = useState('');
  const overrides = (value && typeof value === 'object' && !Array.isArray(value)) ? value : {};

  useEffect(() => {
    if (!flowId) {
      setTargetOptions([]);
      setTargetParams([]);
      return;
    }
    let alive = true;
    api.flow(flowId).then((res) => {
      if (!alive) return;
      const opts = res?.flow?.options || [];
      const prms = res?.flow?.params || [];
      setTargetOptions(opts);
      setTargetParams(prms);
      const hasParamOverride = prms.some((p) => overrides[p.key] !== undefined && overrides[p.key] !== '');
      setShowParams(opts.length === 0 || prms.length <= 6 || hasParamOverride);
    }).catch(() => {
      if (alive) {
        setTargetOptions([]);
        setTargetParams([]);
      }
    });
    return () => { alive = false; };
  }, [flowId]);

  const setKey = (k, v) => {
    const next = { ...overrides };
    if (v === '' || v === undefined) delete next[k];
    else next[k] = v;
    onChange(next);
  };

  const schemaKeys = new Set([
    ...targetOptions.map((o) => o.key),
    ...targetParams.map((p) => p.key),
  ]);
  const extraEntries = Object.entries(overrides).filter(([k]) => !schemaKeys.has(k));

  const renderItem = (item, badge) => (
    <div key={`${badge}_${item.key}`} className="field">
      <label>
        {item.label || item.key} <code className="muted-code">{badge}.{item.key}</code>
      </label>
      <input
        className="input mono"
        value={overrides[item.key] ?? ''}
        placeholder={`默认: ${String(item.default ?? '')}（支持 =opt.xxx / =param.xxx）`}
        onChange={(e) => setKey(item.key, e.target.value)}
      />
    </div>
  );

  return (
    <div className="subflow-opts">
      {!flowId && <div className="muted-sm">先在上方选择要调用的子任务流</div>}
      {flowId && targetOptions.length === 0 && targetParams.length === 0 && extraEntries.length === 0 && (
        <div className="muted-sm">目标子流程暂未定义运行策略或流程参数，仍可手动添加覆写参数</div>
      )}

      {targetOptions.length > 0 && (
        <div className="sub-fields">
          {targetOptions.map((opt) => renderItem(opt, 'opt'))}
        </div>
      )}

      {targetParams.length > 0 && (
        <div className="mt-6">
          <button
            type="button"
            className="btn tiny ghost w-full"
            style={{ justifyContent: 'flex-start' }}
            onClick={() => setShowParams((v) => !v)}
          >
            {showParams ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            流程参数覆写 ({targetParams.length})
          </button>
          {showParams && (
            <div className="sub-fields mt-6">
              {targetParams.map((prm) => renderItem(prm, 'param'))}
            </div>
          )}
        </div>
      )}

      {extraEntries.map(([k, v]) => (
        <div key={k} className="row gap-4 mt-4">
          <input className="input mono" style={{ width: 100 }} value={k} disabled />
          <input className="input mono flex-1" value={v ?? ''} onChange={(e) => setKey(k, e.target.value)} placeholder="值或 =expr" />
          <button type="button" className="icon-btn tiny danger" onClick={() => setKey(k, '')}>
            <Trash2 size={11} />
          </button>
        </div>
      ))}

      {flowId && (
        <div className="row gap-4 mt-6">
          <input
            className="input mono flex-1"
            value={customKey}
            placeholder="自定义参数 key"
            onChange={(e) => setCustomKey(e.target.value)}
          />
          <button
            type="button"
            className="btn tiny"
            disabled={!customKey.trim()}
            onClick={() => {
              const k = customKey.trim();
              if (k) {
                onChange({ ...overrides, [k]: '' });
                setCustomKey('');
              }
            }}
          >
            <Plus size={11} /> 添加
          </button>
        </div>
      )}
    </div>
  );
}
