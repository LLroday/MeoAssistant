import React, { useState } from 'react';
import {
  Plus, Trash2, ChevronDown, ChevronRight, ArrowUp, ArrowDown, Camera,
} from 'lucide-react';
import { uid } from '../../helpers.js';
import { Select } from '../common/Select.jsx';

const WHEN_KINDS = [
  { value: 'pixels', label: '像素校验 (pixels)' },
  { value: 'color_ratio', label: '色比检测 (color_ratio)' },
  { value: 'hsv_ratio', label: 'HSV 色比 (hsv_ratio)' },
  { value: 'roi_diff', label: '区域时序差分 (roi_diff)' },
  { value: 'cursor_state', label: '光标与前台 (cursor_state)' },
  { value: 'find_color', label: '查找颜色 (find_color)' },
  { value: 'template', label: '模板找图 (template)' },
  { value: 'expr', label: '表达式 (expr)' },
  { value: 'always', label: '始终命中 (always)' },
];

const ACTION_KINDS = [
  { value: 'key', label: '按键点按 (key)' },
  { value: 'hold_key', label: '按键长按 (hold_key)' },
  { value: 'key_down', label: '按下不放 (key_down)' },
  { value: 'key_up', label: '抬起按键 (key_up)' },
  { value: 'combo', label: '组合键 (combo)' },
  { value: 'click', label: '鼠标点击 (click)' },
  { value: 'set_var', label: '设置变量 (set_var)' },
  { value: 'add_var', label: '累加变量 (add_var)' },
  { value: 'log', label: '输出日志 (log)' },
  { value: 'exit', label: '退出反应器 (exit)' },
  { value: 'none', label: '无动作 (none)' },
];

export function ConditionFields({ when = {}, onChange, assets = [], onPickRegion, allowedKinds, createCondition, allowNegate = true }) {
  const kind = when.kind || 'pixels';
  const set = (patch) => onChange({ ...when, ...patch });

  return (
    <div className="sub-fields">
      <div className="row gap-6">
        <Select className="flex-1" value={kind} onChange={(e) => createCondition ? onChange(createCondition(e.target.value)) : set({ kind: e.target.value })}>
          {WHEN_KINDS.filter(k => !allowedKinds || allowedKinds.includes(k.value)).map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
        </Select>
        {allowNegate && <label className="switch-inline" title="取反条件">
          <input type="checkbox" checked={Boolean(when.negate)} onChange={(e) => set({ negate: e.target.checked })} />
          <span>取反</span>
        </label>}
      </div>

      {kind === 'pixels' && (
        <>
          <textarea
            className="textarea mono"
            rows={2}
            value={when.points || ''}
            placeholder="每行 x,y,#RRGGBB,容差 例如 950,740,#520800,25"
            onChange={(e) => set({ points: e.target.value })}
          />
          <Select value={when.mode || 'all'} onChange={(e) => set({ mode: e.target.value })}>
            <option value="all">全部像素匹配 (all)</option>
            <option value="any">任意像素匹配 (any)</option>
          </Select>
        </>
      )}

      {(kind === 'color_ratio' || kind === 'find_color') && (
        <>
          <div className="row gap-6">
            <input className="input mono flex-1" value={when.color || '#ffffff'} placeholder="#RRGGBB" onChange={(e) => set({ color: e.target.value })} />
            <input className="input" type="number" style={{ width: 72 }} value={when.tolerance ?? 25} title="RGB容差" onChange={(e) => set({ tolerance: Number(e.target.value) })} />
          </div>
          <div className="row gap-4">
            <input className="input mono flex-1" value={when.region || ''} placeholder="区域 x,y,w,h" onChange={(e) => set({ region: e.target.value })} />
            {onPickRegion && (
              <button type="button" className="icon-btn tiny" onClick={() => onPickRegion((r) => set({ region: r }))} title="从截图框选区域">
                <Camera size={12} />
              </button>
            )}
          </div>
          {kind === 'color_ratio' && (
            <div className="row gap-6">
              <input className="input flex-1" type="number" step="0.01" value={when.minRatio ?? 0.05} placeholder="最小占比" title="最小占比 (0-1)" onChange={(e) => set({ minRatio: Number(e.target.value) })} />
              <input className="input flex-1" type="number" value={when.minCount ?? 10} placeholder="最少像素数" title="最少像素数" onChange={(e) => set({ minCount: Number(e.target.value) })} />
            </div>
          )}
        </>
      )}

      {['roi_diff', 'hsv_ratio'].includes(kind) && (
        <>
          <div className="row gap-4">
            <input className="input mono flex-1" value={when.region || ''} placeholder="区域 x,y,w,h" onChange={e => set({ region: e.target.value })} />
            {onPickRegion && <button type="button" className="icon-btn tiny" onClick={() => onPickRegion(region => set({ region }))} title="从截图框选区域"><Camera size={12} /></button>}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(86px,1fr))', gap: 6 }}>
            {(kind === 'roi_diff'
              ? [['minMeanDiff', '平均差下限', 6, 255], ['minChangedRatio', '变化占比', 0.06, 1], ['warmupFrames', '预热帧', 2, 60]]
              : [['hMin', '色相下限', 0, 360], ['hMax', '色相上限', 360, 360], ['sMin', '饱和度下限', 0, 100], ['sMax', '饱和度上限', 100, 100], ['vMin', '明度下限', 0, 100], ['vMax', '明度上限', 100, 100], ['minRatio', '最低占比', 0.02, 1], ['maxRatio', '最高占比', 1, 1]]
            ).map(([field, label, initial, max]) => (
              <label key={field} className="muted-sm">{label}
                <input className="input" type="number" style={{ width: '100%' }} value={when[field] ?? initial} min={0} max={max} step={max === 1 ? 0.01 : 1}
                  onChange={e => set({ [field]: Number(e.target.value) })} />
              </label>
            ))}
          </div>
        </>
      )}
      {kind === 'cursor_state' && (
        <>
          <span className="muted-sm">前台状态读取 scan.规则ID.isForeground。光标可见性与前台状态分别判断。</span>
          {['expectPointerLocked', 'expectShowing'].map(field => (
            <label key={field} className="muted-sm">{field === 'expectShowing' ? '光标显示' : '光标锁定'}
              <select className="input" value={when[field] == null ? '' : String(when[field])}
                onChange={e => set({ [field]: e.target.value === '' ? undefined : e.target.value === 'true' })}>
                <option value="">不限</option><option value="true">是</option><option value="false">否</option>
              </select>
            </label>
          ))}
        </>
      )}
      {kind === 'template' && (
        <>
          <Select value={when.asset || ''} onChange={(e) => set({ asset: e.target.value })}>
            <option value="">选择模板素材…</option>
            {assets.map((a) => <option key={a.name} value={a.name}>{a.name}</option>)}
          </Select>
          <div className="row gap-6">
            <input className="input flex-1" type="number" step="0.05" min="0.1" max="1" value={when.threshold ?? 0.8} title="相似度阈值" onChange={(e) => set({ threshold: Number(e.target.value) })} />
            <input className="input mono flex-1" value={when.region || ''} placeholder="区域 x,y,w,h" onChange={(e) => set({ region: e.target.value })} />
            {onPickRegion && (
              <button type="button" className="icon-btn tiny" onClick={() => onPickRegion((r) => set({ region: r }))} title="从截图框选区域">
                <Camera size={12} />
              </button>
            )}
          </div>
        </>
      )}

      {kind === 'expr' && (
        <input
          className="input mono"
          value={when.expr || ''}
          placeholder="如 opt.auto_ult && scan.cd_ready.matched"
          onChange={(e) => set({ expr: e.target.value })}
        />
      )}
    </div>
  );
}

export default function ReactorRulesEditor({
  value = [],
  onChange,
  conditionsOnly = false,
  assets = [],
  onPickRegion,
}) {
  const rules = Array.isArray(value) ? value : [];
  const [openId, setOpenId] = useState('');

  const updateRule = (idx, patch) => {
    const next = rules.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    onChange(next);
  };

  const addRule = () => {
    const id = uid(conditionsOnly ? 'chk' : 'rule');
    const item = conditionsOnly
      ? { id, name: `条件 ${rules.length + 1}`, enabled: true, when: { kind: 'pixels', points: '', mode: 'all' } }
      : {
        id,
        name: `规则 ${rules.length + 1}`,
        enabled: true,
        cooldown_ms: 200,
        exclusive: false,
        when: { kind: 'pixels', points: '', mode: 'all' },
        action: { kind: 'key', key: 'space', hold_ms: 40 },
      };
    onChange([...rules, item]);
    setOpenId(id);
  };

  const removeRule = (idx) => onChange(rules.filter((_, i) => i !== idx));

  const moveRule = (idx, dir) => {
    const to = idx + dir;
    if (to < 0 || to >= rules.length) return;
    const next = [...rules];
    const [it] = next.splice(idx, 1);
    next.splice(to, 0, it);
    onChange(next);
  };

  return (
    <div className="rules-editor">
      {rules.map((rule, idx) => {
        const rid = rule.id || `r_${idx}`;
        const isOpen = openId === rid;
        const act = rule.action || { kind: 'none' };
        return (
          <div key={rid} className={`rule-card ${rule.enabled === false ? 'disabled' : ''}`}>
            <div className="rule-head" onClick={() => setOpenId(isOpen ? '' : rid)}>
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <input
                type="checkbox"
                checked={rule.enabled !== false}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => updateRule(idx, { enabled: e.target.checked })}
                title="启用/禁用"
              />
              <span className="rule-name">{rule.name || rid}</span>
              <span className="rule-meta">{rule.when?.kind || 'pixels'}{!conditionsOnly ? ` → ${act.kind || 'none'}` : ''}</span>
              <div className="row gap-2" onClick={(e) => e.stopPropagation()}>
                <button type="button" className="icon-btn micro" onClick={() => moveRule(idx, -1)} disabled={idx === 0}><ArrowUp size={11} /></button>
                <button type="button" className="icon-btn micro" onClick={() => moveRule(idx, 1)} disabled={idx === rules.length - 1}><ArrowDown size={11} /></button>
                <button type="button" className="icon-btn micro danger" onClick={() => removeRule(idx)}><Trash2 size={11} /></button>
              </div>
            </div>

            {isOpen && (
              <div className="rule-body">
                <div className="row gap-6">
                  <input
                    className="input flex-1"
                    value={rule.name || ''}
                    placeholder="规则名称（如 紧急闪避）"
                    onChange={(e) => updateRule(idx, { name: e.target.value })}
                  />
                  <input
                    className="input mono"
                    style={{ width: 90 }}
                    value={rule.id || ''}
                    placeholder="ID"
                    onChange={(e) => updateRule(idx, { id: e.target.value })}
                  />
                </div>

                <div className="sub-label">触发条件 (when)</div>
                <ConditionFields
                  when={rule.when || {}}
                  onChange={(w) => updateRule(idx, { when: w })}
                  assets={assets}
                  onPickRegion={onPickRegion}
                />

                {!conditionsOnly && (
                  <>
                    <div className="sub-label">执行动作 (action)</div>
                    <div className="sub-fields">
                      <Select
                        value={act.kind || 'key'}
                        onChange={(e) => updateRule(idx, { action: { ...act, kind: e.target.value } })}
                      >
                        {ACTION_KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
                      </Select>

                      {['key', 'hold_key', 'key_down', 'key_up'].includes(act.kind) && (
                        <div className="row gap-6">
                          <input className="input flex-1" value={act.key || ''} placeholder="键名如 space / q / shift" onChange={(e) => updateRule(idx, { action: { ...act, key: e.target.value } })} />
                          {(act.kind === 'key' || act.kind === 'hold_key') && (
                            <input className="input" type="number" style={{ width: 88 }} value={act.hold_ms ?? (act.kind === 'hold_key' ? 200 : 30)} title="按住毫秒" placeholder="ms" onChange={(e) => updateRule(idx, { action: { ...act, hold_ms: Number(e.target.value) } })} />
                          )}
                        </div>
                      )}

                      {act.kind === 'combo' && (
                        <input className="input" value={act.combo || ''} placeholder="组合键如 ctrl+e" onChange={(e) => updateRule(idx, { action: { ...act, combo: e.target.value } })} />
                      )}

                      {act.kind === 'click' && (
                        <div className="row gap-6">
                          <input className="input flex-1" type="number" value={act.x ?? 0} placeholder="X" onChange={(e) => updateRule(idx, { action: { ...act, x: Number(e.target.value) } })} />
                          <input className="input flex-1" type="number" value={act.y ?? 0} placeholder="Y" onChange={(e) => updateRule(idx, { action: { ...act, y: Number(e.target.value) } })} />
                          <Select style={{ width: 78 }} value={act.button || 'left'} onChange={(e) => updateRule(idx, { action: { ...act, button: e.target.value } })}>
                            <option value="left">左键</option>
                            <option value="right">右键</option>
                          </Select>
                        </div>
                      )}

                      {(act.kind === 'set_var' || act.kind === 'add_var') && (
                        <div className="row gap-6">
                          <input className="input flex-1" value={act.name || ''} placeholder="变量名" onChange={(e) => updateRule(idx, { action: { ...act, name: e.target.value } })} />
                          <input
                            className="input flex-1 mono"
                            value={act.kind === 'add_var' ? (act.amount ?? 1) : (act.value ?? '')}
                            placeholder={act.kind === 'add_var' ? '增量(可=expr)' : '值(可=expr)'}
                            onChange={(e) => updateRule(idx, { action: { ...act, [act.kind === 'add_var' ? 'amount' : 'value']: e.target.value } })}
                          />
                        </div>
                      )}

                      {act.kind === 'log' && (
                        <input className="input" value={act.message || ''} placeholder="日志内容（支持 {变量}）" onChange={(e) => updateRule(idx, { action: { ...act, message: e.target.value } })} />
                      )}
                    </div>

                    <div className="row gap-8 mt-6">
                      <div className="field flex-1">
                        <label>冷却 (ms)</label>
                        <input className="input" type="number" min="0" value={rule.cooldown_ms ?? 0} onChange={(e) => updateRule(idx, { cooldown_ms: Number(e.target.value) })} />
                      </div>
                      <label className="switch-inline align-end" style={{ paddingBottom: 6 }}>
                        <input type="checkbox" checked={Boolean(rule.exclusive)} onChange={(e) => updateRule(idx, { exclusive: e.target.checked })} />
                        <span>独占本帧</span>
                      </label>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
      <button type="button" className="btn small w-full" onClick={addRule}>
        <Plus size={12} /> {conditionsOnly ? '添加检测条件' : '添加反应规则'}
      </button>
    </div>
  );
}
