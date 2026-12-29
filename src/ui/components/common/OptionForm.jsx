import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Save, RotateCcw, Sliders, ArrowUp, ArrowDown, ArrowUpToLine,
  Plus, Trash2, ChevronDown, ChevronRight, CheckSquare, Square, GripVertical,
} from 'lucide-react';
import { Select } from './Select.jsx';
import { evalShowIf, assetThumbnailUrl } from '../../../shared/options.js';
import { strategyFields, strategyValues } from '../../../shared/catalog-extension.js';
import CatalogBar from './CatalogBar.jsx';
import PlanListField from './PlanListField.jsx';

export function resolveInitialOptionValues(flow) {
  const out = {};
  const saved = flow?.option_values || {};
  for (const opt of flow?.options || []) {
    if (!opt?.key) continue;
    out[opt.key] = saved[opt.key] !== undefined ? saved[opt.key] : opt.default;
  }
  return out;
}

export function resolveInitialParamValues(flow) {
  const out = {};
  const saved = flow?.param_values || {};
  for (const prm of flow?.params || []) {
    if (!prm?.key) continue;
    out[prm.key] = saved[prm.key] !== undefined ? saved[prm.key] : prm.default;
  }
  return out;
}

function normalizeArr(val, fallback) {
  if (Array.isArray(val)) return val;
  if (typeof val === 'string') {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* ignore */ }
  }
  return Array.isArray(fallback) ? fallback : [];
}

function reorderArray(arr, fromIdx, toIdx, pos = 'before') {
  if (fromIdx === null || fromIdx === undefined || fromIdx < 0 || fromIdx >= arr.length) return arr;
  if (toIdx < 0 || toIdx >= arr.length) return arr;
  const next = [...arr];
  const [moved] = next.splice(fromIdx, 1);
  let insertAt = pos === 'after' ? toIdx + 1 : toIdx;
  if (fromIdx < insertAt) insertAt -= 1;
  insertAt = Math.max(0, Math.min(next.length, insertAt));
  next.splice(insertAt, 0, moved);
  return next;
}

function PriorityListField({
  value,
  defaultValue,
  onChange,
  addPlaceholder = '输入名称后按回车添加…',
  toggleLabelOn = '已启用',
  toggleLabelOff = '已跳过',
}) {
  const items = normalizeArr(value, defaultValue);
  const [newName, setNewName] = useState('');
  const [dragIdx, setDragIdx] = useState(null);
  const [overState, setOverState] = useState(null);

  const move = (idx, dir) => {
    const target = idx + dir;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[idx], next[target]] = [next[target], next[idx]];
    onChange(next);
  };

  const moveTop = (idx) => {
    if (idx <= 0) return;
    const next = [...items];
    const [it] = next.splice(idx, 1);
    next.unshift(it);
    onChange(next);
  };

  const toggle = (idx) => {
    onChange(items.map((it, i) => (i === idx ? { ...it, enabled: it.enabled === false } : it)));
  };

  const remove = (idx) => {
    onChange(items.filter((_, i) => i !== idx));
  };

  const setAll = (enabled) => {
    onChange(items.map((it) => ({ ...it, enabled })));
  };

  const addCustom = () => {
    const name = newName.trim();
    if (!name) return;
    if (items.some((it) => it.name === name)) {
      setNewName('');
      return;
    }
    onChange([...items, { id: `custom_${Date.now()}`, name, enabled: true, custom: true }]);
    setNewName('');
  };

  const handleDragStart = (e, idx) => {
    e.stopPropagation();
    if (e.target && e.target.closest && e.target.closest('input, button, select, textarea')) {
      e.preventDefault();
      return;
    }
    setDragIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', String(idx)); } catch { /* ignore */ }
  };

  const handleDragOver = (e, idx) => {
    e.preventDefault();
    e.stopPropagation();
    if (dragIdx === null || dragIdx === idx) {
      if (overState !== null) setOverState(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const pos = (e.clientY - rect.top) < rect.height / 2 ? 'before' : 'after';
    if (!overState || overState.idx !== idx || overState.pos !== pos) {
      setOverState({ idx, pos });
    }
  };

  const handleDrop = (e, idx) => {
    e.preventDefault();
    e.stopPropagation();
    if (dragIdx !== null && dragIdx !== idx) {
      const pos = overState?.idx === idx ? overState.pos : 'before';
      onChange(reorderArray(items, dragIdx, idx, pos));
    }
    setDragIdx(null);
    setOverState(null);
  };

  const handleDragEnd = (e) => {
    e?.stopPropagation?.();
    setDragIdx(null);
    setOverState(null);
  };

  const enabledCount = items.filter((it) => it.enabled !== false).length;

  return (
    <div className="rich-list">
      <div className="rich-list-toolbar">
        <span className="rich-list-stat">已开启 <b>{enabledCount}</b> / {items.length} 项 · 按住左侧 ⋮⋮ 可直接拖动排序，未勾选开启项自动跳过</span>
        <div className="row gap-4">
          <button type="button" className="btn tiny ghost" onClick={() => setAll(true)}><CheckSquare size={11} /> 全部开启</button>
          <button type="button" className="btn tiny ghost" onClick={() => setAll(false)}><Square size={11} /> 全部跳过</button>
        </div>
      </div>
      <div className="priority-rows">
        {items.map((it, idx) => {
          const on = it.enabled !== false;
          const isDragging = dragIdx === idx;
          const overCls = overState?.idx === idx ? (overState.pos === 'after' ? 'drag-over-after' : 'drag-over-before') : '';
          return (
            <div
              key={it.id || `${it.name}_${idx}`}
              className={`priority-row ${on ? 'on' : 'off'} ${isDragging ? 'dragging' : ''} ${overCls}`}
              draggable
              onDragStart={(e) => handleDragStart(e, idx)}
              onDragOver={(e) => handleDragOver(e, idx)}
              onDrop={(e) => handleDrop(e, idx)}
              onDragEnd={handleDragEnd}
            >
              <span className="drag-grip" title="按住拖动调整优先级"><GripVertical size={13} /></span>
              <span className={`rank-badge ${idx === 0 && on ? 'top' : ''}`}>#{idx + 1}</span>
              <label className="priority-check">
                <input type="checkbox" checked={on} onChange={() => toggle(idx)} />
                {assetThumbnailUrl(it.asset) && (
                  <img
                    src={assetThumbnailUrl(it.asset)}
                    alt=""
                    className="meo-opt-thumb"
                    loading="lazy"
                    onError={(e) => { e.currentTarget.style.display = 'none'; }}
                  />
                )}
                <span className="priority-name">{it.name}</span>
                <span className={`enable-chip ${on ? 'on' : 'off'}`}>{on ? toggleLabelOn : toggleLabelOff}</span>
              </label>
              <div className="row gap-2">
                <button type="button" className="icon-btn micro" disabled={idx === 0} onClick={() => moveTop(idx)} title="置顶最高优先">
                  <ArrowUpToLine size={11} />
                </button>
                <button type="button" className="icon-btn micro" disabled={idx === 0} onClick={() => move(idx, -1)} title="上移">
                  <ArrowUp size={11} />
                </button>
                <button type="button" className="icon-btn micro" disabled={idx === items.length - 1} onClick={() => move(idx, 1)} title="下移">
                  <ArrowDown size={11} />
                </button>
                {it.custom && (
                  <button type="button" className="icon-btn micro danger" onClick={() => remove(idx)} title="移除">
                    <Trash2 size={11} />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="rich-add-row">
        <input
          type="text"
          className="input flex-1"
          value={newName}
          placeholder={addPlaceholder}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } }}
        />
        <button type="button" className="btn tiny" disabled={!newName.trim()} onClick={addCustom}>
          <Plus size={11} /> 添加
        </button>
      </div>
    </div>
  );
}

function StrategyListField({
  value,
  defaultValue,
  onChange,
  values = {},
  addPlaceholder = '输入新条目名后添加…',
}) {
  const items = normalizeArr(value, defaultValue);
  const [newName, setNewName] = useState('');
  const [dragIdx, setDragIdx] = useState(null);
  const [overState, setOverState] = useState(null);

  const updateItem = (idx, patch) => {
    onChange(items.map((it, i) => (i === idx ? { ...it, ...patch } : it)));
  };

  const move = (idx, dir) => {
    const target = idx + dir;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[idx], next[target]] = [next[target], next[idx]];
    onChange(next);
  };

  const moveTop = (idx) => {
    if (idx <= 0) return;
    const next = [...items];
    const [it] = next.splice(idx, 1);
    next.unshift(it);
    onChange(next);
  };

  const setAll = (enabled) => {
    onChange(items.map((it) => ({ ...it, enabled })));
  };

  const remove = (idx) => {
    onChange(items.filter((_, i) => i !== idx));
  };

  const addCustom = () => {
    const name = newName.trim();
    if (!name) return;
    if (items.some((it) => it.name === name)) {
      setNewName('');
      return;
    }
    onChange([...items, {
      id: `item_${Date.now()}`,
      name,
      enabled: true,
      ...strategyValues(),
      custom: true,
    }]);
    setNewName('');
  };

  const handleDragStart = (e, idx) => {
    e.stopPropagation();
    if (e.target && e.target.closest && e.target.closest('input, button, select, textarea')) {
      e.preventDefault();
      return;
    }
    setDragIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', String(idx)); } catch { /* ignore */ }
  };

  const handleDragOver = (e, idx) => {
    e.preventDefault();
    e.stopPropagation();
    if (dragIdx === null || dragIdx === idx) {
      if (overState !== null) setOverState(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const pos = (e.clientY - rect.top) < rect.height / 2 ? 'before' : 'after';
    if (!overState || overState.idx !== idx || overState.pos !== pos) {
      setOverState({ idx, pos });
    }
  };

  const handleDrop = (e, idx) => {
    e.preventDefault();
    e.stopPropagation();
    if (dragIdx !== null && dragIdx !== idx) {
      const pos = overState?.idx === idx ? overState.pos : 'before';
      onChange(reorderArray(items, dragIdx, idx, pos));
    }
    setDragIdx(null);
    setOverState(null);
  };

  const handleDragEnd = (e) => {
    e?.stopPropagation?.();
    setDragIdx(null);
    setOverState(null);
  };

  const enabledCount = items.filter((it) => it.enabled !== false).length;

  return (
    <div className="rich-list">
      <div className="rich-list-toolbar">
        <span className="rich-list-stat">已启用 <b>{enabledCount}</b> / {items.length} 项 · 按住 ⋮⋮ 可直接拖动排序，未开启项自动跳过</span>
        <div className="row gap-4">
          <button type="button" className="btn tiny ghost" onClick={() => setAll(true)}><CheckSquare size={11} /> 全部开启</button>
          <button type="button" className="btn tiny ghost" onClick={() => setAll(false)}><Square size={11} /> 全部跳过</button>
        </div>
      </div>
      <div className="strategy-hint">
        列表按优先级排列，流程按所选条目读取配置。数值填 <code>0</code> 表示不限制。
      </div>
      <div className="strategy-rows">
        {items.map((it, idx) => {
          const on = it.enabled !== false;
          const isDragging = dragIdx === idx;
          const overCls = overState?.idx === idx ? (overState.pos === 'after' ? 'drag-over-after' : 'drag-over-before') : '';
          return (
            <div
              key={it.id || `${it.name}_${idx}`}
              className={`strategy-row ${on ? 'on' : 'off'} ${isDragging ? 'dragging' : ''} ${overCls}`}
              onDragOver={(e) => handleDragOver(e, idx)}
              onDrop={(e) => handleDrop(e, idx)}
            >
              <div
                className="strategy-row-head"
                draggable
                onDragStart={(e) => handleDragStart(e, idx)}
                onDragEnd={handleDragEnd}
              >
                <span className="drag-grip" title="按住拖动调整策略优先级"><GripVertical size={13} /></span>
                <span className={`rank-badge ${idx === 0 && on ? 'top' : ''}`}>#{idx + 1}</span>
                <label className="priority-check">
                  <input type="checkbox" checked={on} onChange={() => updateItem(idx, { enabled: !on })} />
                  {assetThumbnailUrl(it.asset) && (
                    <img
                      src={assetThumbnailUrl(it.asset)}
                      alt=""
                      className="meo-opt-thumb"
                      loading="lazy"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }}
                    />
                  )}
                  <span className="priority-name">{it.name}</span>
                  <span className={`enable-chip ${on ? 'on' : 'off'}`}>{on ? '已启用' : '已跳过'}</span>
                </label>
                <div className="row gap-2">
                  <button type="button" className="icon-btn micro" disabled={idx === 0} onClick={() => moveTop(idx)} title="置顶最高优先">
                    <ArrowUpToLine size={11} />
                  </button>
                  <button type="button" className="icon-btn micro" disabled={idx === 0} onClick={() => move(idx, -1)} title="提高优先级">
                    <ArrowUp size={11} />
                  </button>
                  <button type="button" className="icon-btn micro" disabled={idx === items.length - 1} onClick={() => move(idx, 1)} title="降低优先级">
                    <ArrowDown size={11} />
                  </button>
                  {it.custom && (
                    <button type="button" className="icon-btn micro danger" onClick={() => remove(idx)} title="移除">
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
              </div>
              {on && (
                <div className="strategy-rules-bar">
                  {strategyFields.map(field => {
                    const key = field.key;
                    const override = values[field.override];
                    const locked = ['yes', 'no'].includes(override);
                    if (field.type === 'boolean') {
                      const checked = locked ? override === 'yes' : Boolean(it[key]);
                      return (
                        <label key={key} className={`rule-pill ${locked ? 'locked' : ''} ${checked ? 'active' : ''}`} title={field.help}>
                          <input type="checkbox" checked={checked} disabled={locked}
                            onChange={e => updateItem(idx, { [key]: e.target.checked })} />
                          <span>{field.label}{locked ? `（全局设为${checked ? '是' : '否'}）` : ''}</span>
                        </label>
                      );
                    }
                    return (
                      <label key={key} className="rule-num-field" title={field.help}>
                        <span>{field.label}</span>
                        <input type="number" min={0} step={field.step || 1}
                          className="input rule-num-input" value={it[key] ?? 0}
                          onChange={e => updateItem(idx, { [key]: Math.max(0, Number(e.target.value) || 0) })} />
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="rich-add-row">
        <input
          type="text"
          className="input flex-1"
          value={newName}
          placeholder={addPlaceholder}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustom(); } }}
        />
        <button type="button" className="btn tiny" disabled={!newName.trim()} onClick={addCustom}>
          <Plus size={11} /> 添加条目
        </button>
      </div>
    </div>
  );
}

export default function OptionForm({
  options = [],
  presets = [],
  values = {},
  onChange,
  onSaveDefault,
  saving = false,
  autoSaveStatus = '',
  compact = false,
  title = '运行策略',
  icon: TitleIcon = Sliders,
  variant = 'options',
  catalogBar = null,
  projectId = '',
  onOpenRouteStudio = null,
}) {
  const formRef = useRef(null);
  const groups = useMemo(() => {
    const map = new Map();
    for (const opt of options) {
      if (!opt || !opt.key) continue;
      const g = opt.group || '';
      if (!map.has(g)) map.set(g, []);
      map.get(g).push(opt);
    }
    return [...map.entries()];
  }, [options]);

  const useTabs = variant === 'options' && groups.length >= 2 && groups.every(([g]) => Boolean(g));
  const [activeTab, setActiveTab] = useState(() => (groups[0]?.[0] || ''));
  const [openSubGroups, setOpenSubGroups] = useState({});

  const effectiveTab = useMemo(() => {
    if (!useTabs) return '';
    if (groups.some(([g]) => g === activeTab)) return activeTab;
    return groups[0]?.[0] || '';
  }, [useTabs, groups, activeTab]);

  if (!options.length) return null;

  const setVal = (key, val) => {
    onChange?.({ ...values, [key]: val });
    if (/_no$/.test(key)) {
      // Preserve input focus cleanly if real-time NO. sorting moves the building card in DOM
      requestAnimationFrame(() => {
        const el = formRef.current?.querySelector(`input[data-opt-key="${key}"]`);
        if (el && document.activeElement !== el) {
          el.focus({ preventScroll: false });
        }
      });
    }
  };

  const applyPreset = (name) => {
    const p = presets.find((x) => x.name === name);
    if (!p || !p.values) return;
    onChange?.({ ...values, ...p.values });
  };

  const resetDefaults = () => {
    const def = {};
    for (const opt of options) {
      if (opt?.key) def[opt.key] = opt.default;
    }
    onChange?.(def);
  };

  const renderControl = (opt) => {
    const cur = values[opt.key] !== undefined ? values[opt.key] : opt.default;
    if (opt.type === 'priority_list') {
      return (
        <PriorityListField
          value={cur}
          defaultValue={opt.default}
          onChange={(next) => setVal(opt.key, next)}
          addPlaceholder={opt.placeholder || '输入名称后按回车添加…'}
          toggleLabelOn={opt.toggleLabelOn || '已启用'}
          toggleLabelOff={opt.toggleLabelOff || '已跳过'}
        />
      );
    }
    if (opt.type === 'plan_list') {
      return (
        <PlanListField
          schema={opt}
          value={cur}
          defaultValue={opt.default}
          onChange={(next) => setVal(opt.key, next)}
          projectId={projectId}
          onOpenRouteStudio={onOpenRouteStudio}
        />
      );
    }
    if (opt.type === 'strategy_list') {
      return (
        <StrategyListField
          value={cur}
          defaultValue={opt.default}
          values={values}
          onChange={(next) => setVal(opt.key, next)}
          addPlaceholder={opt.placeholder || '输入自定义条目名称…'}
        />
      );
    }
    if (opt.type === 'select') {
      return (
        <Select
          value={String(cur ?? '')}
          onChange={(e) => {
            const raw = e.target.value;
            const hit = (opt.choices || []).find((c) => String(c.value) === raw);
            setVal(opt.key, hit ? hit.value : raw);
          }}
          options={(opt.choices || []).map((c) => ({
            value: String(c.value),
            label: c.label || String(c.value),
            icon: c.icon || undefined,
            color: c.color || undefined,
            badge: c.badge || undefined,
            description: c.description || undefined,
            thumb: assetThumbnailUrl(c.asset) || undefined,
          }))}
        />
      );
    }
    if (opt.type === 'boolean') {
      return (
        <label className="meo-switch-field" title={opt.help || ''}>
          <span className="meo-switch">
            <input
              type="checkbox"
              checked={Boolean(cur)}
              onChange={(e) => setVal(opt.key, e.target.checked)}
            />
            <span className="meo-switch-track" />
          </span>
          <span className={`meo-switch-state ${cur ? 'on' : 'off'}`}>{cur ? '开启' : '关闭'}</span>
        </label>
      );
    }
    if (opt.type === 'number') {
      return (
        <input
          type="number"
          data-opt-key={opt.key}
          className="input"
          value={cur ?? ''}
          min={opt.min ?? undefined}
          max={opt.max ?? undefined}
          step={opt.step ?? 1}
          onChange={(e) => setVal(opt.key, e.target.value === '' ? '' : Number(e.target.value))}
        />
      );
    }
    return (
      <input
        type="text"
        className="input"
        value={cur ?? ''}
        placeholder={opt.placeholder || ''}
        onChange={(e) => setVal(opt.key, e.target.value)}
      />
    );
  };

  const renderGroupContent = (groupName, items) => {
    const visible = items.filter((opt) => evalShowIf(opt.showIf, values));
    const hasSubGroups = visible.some((opt) => Boolean(opt.subGroup));
    if (!hasSubGroups) {
      return (
        <>
          <div className="option-grid">
            {visible.map((opt) => {
              const isWide = opt.fullWidth || opt.type === 'priority_list' || opt.type === 'strategy_list' || opt.type === 'plan_list';
              if (opt.type === 'boolean' && !isWide) {
                const cur = values[opt.key] !== undefined ? values[opt.key] : opt.default;
                return (
                  <div
                    key={opt.key}
                    className={`option-item option-bool-card ${cur ? 'is-on' : ''}`}
                    title={opt.help || ''}
                    onClick={() => setVal(opt.key, !cur)}
                  >
                    <div className="option-bool-text">
                      <span className="option-bool-title">{opt.label || opt.key}</span>
                      {opt.help && <span className="option-help">{opt.help}</span>}
                    </div>
                    <label className="meo-switch" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={Boolean(cur)}
                        onChange={(e) => setVal(opt.key, e.target.checked)}
                      />
                      <span className="meo-switch-track" />
                    </label>
                  </div>
                );
              }
              return (
                <div key={opt.key} className={`option-item ${isWide ? 'full-width' : ''}`} title={opt.help || ''}>
                  <label className="option-label">
                    <span className="row gap-6">
                      {assetThumbnailUrl(opt.asset) && (
                        <img
                          src={assetThumbnailUrl(opt.asset)}
                          alt=""
                          className="meo-opt-thumb"
                          loading="lazy"
                          onError={(e) => { e.currentTarget.style.display = 'none'; }}
                        />
                      )}
                      <span>{opt.label || opt.key}</span>
                    </span>
                    {opt.help && <span className="option-help">{opt.help}</span>}
                  </label>
                  {renderControl(opt)}
                </div>
              );
            })}
          </div>
        </>
      );
    }

    // Group items by their configured subGroup
    const loose = [];
    const subMap = new Map();
    for (const opt of visible) {
      if (!opt.subGroup) {
        loose.push(opt);
      } else {
        if (!subMap.has(opt.subGroup)) subMap.set(opt.subGroup, []);
        subMap.get(opt.subGroup).push(opt);
      }
    }

    // Preserve the configured group order.
    const subEntries = [...subMap.entries()].map(([sgName, sgItems], origIdx) => {
      const noOpt = sgItems.find((o) => o.type === 'number' && /_no$/.test(o.key));
      const rawNo = noOpt ? (values[noOpt.key] ?? noOpt.default) : null;
      const numNo = rawNo !== null && rawNo !== '' && Number.isFinite(Number(rawNo)) ? Number(rawNo) : null;
      return { sgName, sgItems, noOpt, itemNo: rawNo, sortNo: numNo, origIdx };
    });
    if (subEntries.some((e) => e.noOpt)) {
      subEntries.sort((a, b) => {
        const na = a.sortNo !== null ? a.sortNo : 99999;
        const nb = b.sortNo !== null ? b.sortNo : 99999;
        if (na !== nb) return na - nb;
        return a.origIdx - b.origIdx;
      });
    }

    return (
      <div className="subgroup-stack">
        {loose.length > 0 && (
          <div className="option-grid">
            {loose.map((opt) => (
              <div key={opt.key} className={`option-item ${opt.fullWidth ? 'full-width' : ''}`}>
                <label className="option-label">
                  <span>{opt.label || opt.key}</span>
                  {opt.help && <span className="option-help">{opt.help}</span>}
                </label>
                {renderControl(opt)}
              </div>
            ))}
          </div>
        )}
        {subEntries.map(({ sgName, sgItems, noOpt, itemNo }) => {
          const toggleOpt = sgItems.find((o) => o.type === 'boolean' && /_enabled$/.test(o.key));
          const stratOpt = sgItems.find((o) => o.type === 'strategy_list');
          const isEnabled = toggleOpt ? Boolean(values[toggleOpt.key] ?? toggleOpt.default) : true;
          const stratArr = stratOpt ? normalizeArr(values[stratOpt.key], stratOpt.default) : [];
          const activeItems = stratArr.filter((x) => x.enabled !== false);
          const isOpen = openSubGroups[sgName] ?? false;

          return (
            <div key={sgName} className={`strategy-card ${isEnabled ? 'enabled' : 'disabled'} ${isOpen ? 'open' : ''}`}>
              <div
                className="strategy-card-head"
                onClick={() => setOpenSubGroups((prev) => ({ ...prev, [sgName]: !isOpen }))}
              >
                <div className="row gap-6">
                  {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  {noOpt && itemNo !== null && itemNo !== '' && <span className="rank-badge top">NO.{itemNo}</span>}
                  <strong className="strategy-card-title">{sgName}</strong>
                  {isEnabled && activeItems.length > 0 && (
                    <span className="strategy-badge">
                      首选：{activeItems[0].name}（共 {activeItems.length} 项）
                    </span>
                  )}
                  {!isEnabled && <span className="strategy-badge off">已停用</span>}
                </div>
                {toggleOpt && (
                  <label className="switch-inline" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={isEnabled}
                      onChange={(e) => setVal(toggleOpt.key, e.target.checked)}
                    />
                    <span className={`enable-chip ${isEnabled ? 'on' : 'off'}`}>{isEnabled ? '已启用' : '已跳过'}</span>
                  </label>
                )}
              </div>
              {isOpen && (
                <div className="strategy-card-body">
                  {sgItems.filter((o) => o !== toggleOpt).map((opt) => (
                    <div key={opt.key} className="option-item full-width">
                      {opt.type !== 'strategy_list' && (
                        <label className="option-label">
                          <span>{opt.label || opt.key}</span>
                          {opt.help && <span className="option-help">{opt.help}</span>}
                        </label>
                      )}
                      {renderControl(opt)}
                    </div>
                  ))}
                  {!isEnabled && (
                    <div className="muted-sm">该分组未启用，打开右上角开关即可配置策略。</div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  };

  const renderedGroups = useTabs
    ? groups.filter(([g]) => g === effectiveTab)
    : groups;

  return (
    <div ref={formRef} className={`option-form ${compact ? 'compact' : ''} ${variant === 'params' ? 'is-params' : ''}`}>
      <div className="option-form-head">
        <span className="option-form-title"><TitleIcon size={12} /> {title}</span>
        <div className="row gap-6">
          {presets.length > 0 && (
            <Select
              className="tiny"
              style={{ width: 'auto', minWidth: 130 }}
              menuMinWidth={200}
              value=""
              placeholder={variant === 'params' ? '套用校准预设…' : '套用策略预设…'}
              onChange={(e) => { if (e.target.value) applyPreset(e.target.value); }}
              options={presets.map((p) => ({ value: p.name, label: p.name }))}
            />
          )}
          <button className="btn tiny ghost" onClick={resetDefaults} title={variant === 'params' ? '恢复参数初始默认值' : '恢复运行策略初始值'}>
            <RotateCcw size={11} />
          </button>
          {autoSaveStatus && (
            <span className="muted-sm" style={{ fontSize: 11 }}>
              {autoSaveStatus === 'error' ? '自动保存失败，请重试' : autoSaveStatus === 'saving' ? '自动保存中…' : '已自动保存'}
            </span>
          )}
          {onSaveDefault && (
            <button className="btn tiny" disabled={saving} onClick={() => onSaveDefault(values)} title="保存当前修改为默认值">
              <Save size={11} /> 存为默认
            </button>
          )}
        </div>
      </div>

      {catalogBar && <CatalogBar key={catalogBar.project + '/' + catalogBar.flowId} {...catalogBar} />}
      {useTabs && (
        <div className="option-tabs">
          {groups.map(([gName]) => (
            <button
              key={gName}
              type="button"
              className={`option-tab ${effectiveTab === gName ? 'active' : ''}`}
              onClick={() => setActiveTab(gName)}
            >
              {gName}
            </button>
          ))}
        </div>
      )}

      {renderedGroups.map(([groupName, items]) => (
        <div key={groupName || '_default'} className="option-group">
          {!useTabs && groupName && <div className="option-group-label">{groupName}</div>}
          {renderGroupContent(groupName, items)}
        </div>
      ))}
    </div>
  );
}
