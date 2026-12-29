import React, { useState } from 'react';
import { Plus, Trash2, ChevronDown, ChevronRight, ArrowRightLeft } from 'lucide-react';
import { Select } from '../common/Select.jsx';

const OPT_TYPES = [
  { value: 'select', label: '下拉选择 (select)' },
  { value: 'number', label: '数值 (number)' },
  { value: 'boolean', label: '开关 (boolean)' },
  { value: 'string', label: '文本 (string)' },
  { value: 'region', label: '屏幕区域 (region)' },
  { value: 'key', label: '按键 (key)' },
  { value: 'asset', label: '素材文件名 (asset)' },
  { value: 'flow', label: '子流程 (flow)' },
  { value: 'priority_list', label: '优先级排序列表 (priority_list)' },
  { value: 'strategy_list', label: '目录策略列表 (strategy_list)' },
  { value: 'plan_list', label: '排班/队列计划列表 (plan_list)' },
];

export default function OptionSchemaEditor({
  options = [],
  presets = [],
  onChangeOptions,
  onChangePresets,
  variant = 'options', // 'options' | 'params'
  onMoveItem,
}) {
  const [openIdx, setOpenIdx] = useState(-1);
  const [presetName, setPresetName] = useState('');
  const isParams = variant === 'params';
  const prefix = isParams ? 'param' : 'opt';

  const addOption = () => {
    const idx = options.length;
    const item = isParams
      ? {
        key: `param_${idx + 1}`,
        label: `流程参数 ${idx + 1}`,
        type: 'string',
        default: '',
        group: '',
        help: '',
      }
      : {
        key: `opt_${idx + 1}`,
        label: `运行策略 ${idx + 1}`,
        type: 'select',
        default: 'a',
        choices: [{ value: 'a', label: '策略 A' }, { value: 'b', label: '策略 B' }],
        group: '',
        help: '',
      };
    const next = [...options, item];
    onChangeOptions(next);
    setOpenIdx(idx);
  };

  const updateOpt = (idx, patch) => {
    onChangeOptions(options.map((o, i) => (i === idx ? { ...o, ...patch } : o)));
  };

  const removeOpt = (idx) => {
    onChangeOptions(options.filter((_, i) => i !== idx));
    setOpenIdx(-1);
  };

  const addPreset = () => {
    const name = presetName.trim();
    if (!name) return;
    const values = {};
    for (const o of options) {
      if (o?.key) values[o.key] = o.default;
    }
    onChangePresets([...presets, { name, values }]);
    setPresetName('');
  };

  return (
    <div className="opt-schema-editor">
      {options.length === 0 && (
        <div className="muted-sm mb-8">
          {isParams
            ? <>暂无流程参数。适合存放窗口标题、OCR 关键词、区域坐标、阈值等低频校准常量，节点属性用 <code>=param.key</code> 引用，运行台默认折叠。</>
            : <>暂无运行策略。适合放启动前高频确认的策略分支、运行端、执行次数等，在运行台醒目展示，节点属性用 <code>=opt.key</code> 引用。</>}
        </div>
      )}

      {options.map((opt, idx) => {
        const isOpen = openIdx === idx;
        return (
          <div key={`${opt.key}_${idx}`} className="rule-card">
            <div className="rule-head" onClick={() => setOpenIdx(isOpen ? -1 : idx)}>
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="rule-name">{opt.label || opt.key}</span>
              <code className="rule-meta">{prefix}.{opt.key} · {opt.type}</code>
              {onMoveItem && (
                <button
                  type="button"
                  className="icon-btn micro"
                  onClick={(e) => { e.stopPropagation(); onMoveItem(idx); }}
                  title={isParams ? '提升为运行策略（在运行台直接展示）' : '移至流程参数（在运行台默认折叠）'}
                >
                  <ArrowRightLeft size={11} />
                </button>
              )}
              <button
                type="button"
                className="icon-btn micro danger"
                onClick={(e) => { e.stopPropagation(); removeOpt(idx); }}
                title={isParams ? '删除流程参数' : '删除运行策略'}
              >
                <Trash2 size={11} />
              </button>
            </div>

            {isOpen && (
              <div className="rule-body">
                <div className="row gap-6">
                  <div className="field flex-1">
                    <label>Key 标识</label>
                    <input className="input mono" value={opt.key || ''} onChange={(e) => updateOpt(idx, { key: e.target.value.replace(/\s+/g, '') })} />
                  </div>
                  <div className="field flex-1">
                    <label>显示名称</label>
                    <input className="input" value={opt.label || ''} onChange={(e) => updateOpt(idx, { label: e.target.value })} />
                  </div>
                </div>

                <div className="row gap-6">
                  <div className="field flex-1">
                    <label>类型</label>
                    <Select value={opt.type || 'string'} onChange={(e) => updateOpt(idx, { type: e.target.value })}>
                      {OPT_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </Select>
                  </div>
                  <div className="field flex-1">
                    <label>默认值</label>
                    <input
                      className="input mono"
                      value={opt.default ?? ''}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const val = opt.type === 'number' ? (raw === '' ? '' : Number(raw))
                          : (opt.type === 'boolean' ? (raw === 'true') : raw);
                        updateOpt(idx, { default: val });
                      }}
                    />
                  </div>
                </div>

                {opt.type === 'select' && (
                  <div className="field">
                    <label>下拉可选项（每行 <code>值:显示名</code> 或 <code>值:显示名:缩略图素材名</code>）</label>
                    <textarea
                      className="textarea mono"
                      rows={3}
                      value={(opt.choices || []).map((c) => (c.asset ? `${c.value}:${c.label}:${c.asset}` : `${c.value}:${c.label}`)).join('\n')}
                      onChange={(e) => {
                        const prevByVal = new Map((opt.choices || []).map((c) => [String(c.value), c]));
                        const choices = e.target.value.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
                          const parts = line.split(':');
                          const rawVal = (parts[0] ?? '').trim();
                          const label = parts.length >= 2 ? parts[1].trim() : rawVal;
                          const explicitAsset = parts.length >= 3 ? parts.slice(2).join(':').trim() : undefined;
                          const numVal = Number(rawVal);
                          const value = rawVal !== '' && Number.isFinite(numVal) && String(numVal) === rawVal ? numVal : rawVal;
                          const prev = prevByVal.get(String(value));
                          const asset = explicitAsset !== undefined ? explicitAsset : (prev?.asset || '');
                          return {
                            ...(prev && typeof prev === 'object' ? prev : {}),
                            value,
                            label,
                            ...(asset ? { asset } : {}),
                          };
                        });
                        updateOpt(idx, { choices });
                      }}
                    />
                  </div>
                )}

                {opt.type === 'number' && (
                  <div className="row gap-6">
                    <input className="input flex-1" type="number" value={opt.min ?? ''} placeholder="最小值" onChange={(e) => updateOpt(idx, { min: e.target.value === '' ? null : Number(e.target.value) })} />
                    <input className="input flex-1" type="number" value={opt.max ?? ''} placeholder="最大值" onChange={(e) => updateOpt(idx, { max: e.target.value === '' ? null : Number(e.target.value) })} />
                    <input className="input flex-1" type="number" value={opt.step ?? 1} placeholder="步长" onChange={(e) => updateOpt(idx, { step: Number(e.target.value) || 1 })} />
                  </div>
                )}

                <div className="row gap-6">
                  <input className="input flex-1" value={opt.group || ''} placeholder="分组名（可选）" onChange={(e) => updateOpt(idx, { group: e.target.value })} />
                  <input className="input flex-1" value={opt.asset || ''} placeholder="缩略图素材名（可选，如 icon.png）" onChange={(e) => updateOpt(idx, { asset: e.target.value.trim() || undefined })} />
                  <input className="input flex-1" value={opt.help || ''} placeholder="说明提示（可选）" onChange={(e) => updateOpt(idx, { help: e.target.value })} />
                </div>
              </div>
            )}
          </div>
        );
      })}

      <button type="button" className="btn small w-full" onClick={addOption}>
        <Plus size={12} /> {isParams ? '添加流程参数' : '添加运行策略'}
      </button>

      {options.length > 0 && onChangePresets && (
        <div className="mt-10">
          <div className="sub-label">{isParams ? '校准预设' : '策略预设'} ({presets.length})</div>
          {presets.map((p, idx) => (
            <div key={`${p.name}_${idx}`} className="row gap-6 mb-6">
              <span className="text-sm" style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>{p.name}</span>
              <code className="muted-code flex-1" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={JSON.stringify(p.values)}>{JSON.stringify(p.values)}</code>
              <button
                type="button"
                className="icon-btn micro danger"
                onClick={() => onChangePresets(presets.filter((_, i) => i !== idx))}
              >
                <Trash2 size={11} />
              </button>
            </div>
          ))}
          <div className="row gap-4">
            <input className="input flex-1" value={presetName} placeholder={isParams ? '新校准预设（如 慢网络超时）' : '新预设名称（如 两抽激进）'} onChange={(e) => setPresetName(e.target.value)} />
            <button type="button" className="btn tiny" disabled={!presetName.trim()} onClick={addPreset}>
              <Plus size={11} /> 新增预设
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
