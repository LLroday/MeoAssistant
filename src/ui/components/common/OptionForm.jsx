import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Save, RotateCcw, Sliders, ArrowUp, ArrowDown, ArrowUpToLine,
  Plus, Trash2, ChevronDown, ChevronRight, CheckSquare, Square, GripVertical,
  RefreshCw, FolderOpen, FileSpreadsheet,
} from 'lucide-react';
import { Select } from './Select.jsx';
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

function evalShowIf(cond, values) {
  if (!cond) return true;
  if (Array.isArray(cond)) return cond.every((c) => evalShowIf(c, values));
  if (typeof cond !== 'object' || !cond.key) return true;
  const v = values?.[cond.key];
  if (Object.prototype.hasOwnProperty.call(cond, 'equals')) return v === cond.equals || String(v) === String(cond.equals);
  if (Object.prototype.hasOwnProperty.call(cond, 'notEquals')) return v !== cond.notEquals && String(v) !== String(cond.notEquals);
  if (cond.truthy) return Boolean(v);
  return true;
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

function ApCatalogBar({ catalogBar }) {
  const [pathDraft, setPathDraft] = useState(catalogBar?.configuredPath || 'ap_products_catalog.csv');
  const [syncing, setSyncing] = useState(false);

  useEffect(() => {
    if (catalogBar?.configuredPath !== undefined) {
      setPathDraft(catalogBar.configuredPath || 'ap_products_catalog.csv');
    }
  }, [catalogBar?.configuredPath]);

  if (!catalogBar) return null;

  const dirty = String(pathDraft || '').trim() !== String(catalogBar.configuredPath || 'ap_products_catalog.csv').trim();

  const doSync = async () => {
    setSyncing(true);
    try {
      await catalogBar.onSync?.(pathDraft.trim());
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="catalog-bar">
      <div className="row justify-between gap-8 mb-6" style={{ flexWrap: 'wrap' }}>
        <span className="catalog-bar-title">
          <FileSpreadsheet size={13} /> 静态产物配置表（仅需产物名与单队列最大生产数，材料种数与消耗运行时实时识别）
        </span>
        <div className="row gap-6">
          <button
            type="button"
            className="btn tiny"
            onClick={() => catalogBar.onOpen?.(pathDraft.trim())}
            title="在文件资源管理器中打开静态产物表所在位置"
          >
            <FolderOpen size={11} /> 打开静态表位置
          </button>
          <button
            type="button"
            className="btn tiny primary"
            disabled={syncing}
            onClick={doSync}
            title="从当前配置的静态产物表 CSV 同步最新产物列表"
          >
            <RefreshCw size={11} className={syncing ? 'spin' : ''} /> {syncing ? '同步中…' : '同步静态产物表'}
          </button>
        </div>
      </div>
      <div className="row gap-6">
        <input
          type="text"
          className="input mono flex-1"
          value={pathDraft}
          placeholder="默认 ap_products_catalog.csv（支持 data 相对路径或任意绝对路径）"
          onChange={(e) => setPathDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void catalogBar.onSavePath?.(pathDraft.trim());
            }
          }}
        />
        {dirty && (
          <button
            type="button"
            className="btn small"
            onClick={() => catalogBar.onSavePath?.(pathDraft.trim())}
          >
            <Save size={11} /> 保存路径
          </button>
        )}
      </div>
    </div>
  );
}

function StrategyListField({
  value,
  defaultValue,
  onChange,
  fullQueueMode = 'custom',
  addPlaceholder = '输入新产物名后添加…',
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
      id: `prod_${Date.now()}`,
      name,
      enabled: true,
      requireFullQueue: false,
      minMaterialCount: 0,
      maxProductStock: 0,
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
        <span className="rich-list-stat">已开启生产 <b>{enabledCount}</b> / {items.length} 项 · 按住 ⋮⋮ 可直接拖动排序，未开启项自动跳过</span>
        <div className="row gap-4">
          <button type="button" className="btn tiny ghost" onClick={() => setAll(true)}><CheckSquare size={11} /> 全部开启</button>
          <button type="button" className="btn tiny ghost" onClick={() => setAll(false)}><Square size={11} /> 全部跳过</button>
        </div>
      </div>
      <div className="strategy-hint">
        按 #1 → #N 优先级依次评估：仅当所有已设条件同时满足且原材料足够时点击 MAX 投入生产，否则自动顺延下一优先级。数值填 <code>0</code> 表示不限制。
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
                <span className="drag-grip" title="按住拖动调整生产优先级"><GripVertical size={13} /></span>
                <span className={`rank-badge ${idx === 0 && on ? 'top' : ''}`}>#{idx + 1}</span>
                <label className="priority-check">
                  <input type="checkbox" checked={on} onChange={() => updateItem(idx, { enabled: !on })} />
                  <span className="priority-name">{it.name}</span>
                  <span className={`enable-chip ${on ? 'on' : 'off'}`}>{on ? '开启生产' : '已跳过'}</span>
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
                  {fullQueueMode === 'yes' || fullQueueMode === 'no' ? (
                    <label
                      className={`rule-pill locked ${fullQueueMode === 'yes' ? 'active' : ''}`}
                      title={`当前已由「需占满单队列（全局策略）」统一设为「${fullQueueMode === 'yes' ? '是' : '否'}」，切回「自定义」可单独配置`}
                    >
                      <input type="checkbox" checked={fullQueueMode === 'yes'} disabled readOnly />
                      <span>需占满单队列（全局：{fullQueueMode === 'yes' ? '是' : '否'}）</span>
                    </label>
                  ) : (
                    <label className={`rule-pill ${it.requireFullQueue ? 'active' : ''}`} title="仅当最缺原材料也足够拉满静态表中的单队列最大生产数时才生产">
                      <input
                        type="checkbox"
                        checked={Boolean(it.requireFullQueue)}
                        onChange={(e) => updateItem(idx, { requireFullQueue: e.target.checked })}
                      />
                      <span>需占满单队列</span>
                    </label>
                  )}
                  <label className="rule-num-field" title="所有所需原材料持有量均不低于该数值时才生产（0=不限）">
                    <span>原材料 ≥</span>
                    <input
                      type="number"
                      min={0}
                      step={10}
                      className="input rule-num-input"
                      value={it.minMaterialCount ?? 0}
                      onChange={(e) => updateItem(idx, { minMaterialCount: Math.max(0, Number(e.target.value) || 0) })}
                    />
                  </label>
                  <label className="rule-num-field" title="仅当该产物当前库存低于此数量时才补货生产（0=不限）">
                    <span>产物库存 &lt;</span>
                    <input
                      type="number"
                      min={0}
                      step={10}
                      className="input rule-num-input"
                      value={it.maxProductStock ?? 0}
                      onChange={(e) => updateItem(idx, { maxProductStock: Math.max(0, Number(e.target.value) || 0) })}
                    />
                  </label>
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
          <Plus size={11} /> 添加产物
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
      const fqMode = values.full_queue_mode !== undefined ? String(values.full_queue_mode) : 'custom';
      return (
        <StrategyListField
          value={cur}
          defaultValue={opt.default}
          fullQueueMode={fqMode}
          onChange={(next) => setVal(opt.key, next)}
          addPlaceholder={opt.placeholder || '输入自定义产物名称…'}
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
        >
          {(opt.choices || []).map((c) => (
            <option key={String(c.value)} value={String(c.value)}>{c.label || String(c.value)}</option>
          ))}
        </Select>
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
    const showCatalogBar = Boolean(catalogBar && (
      String(groupName || '').includes('生产设施')
      || items.some((opt) => opt.type === 'strategy_list' && opt.buildingType)
    ));
    if (!hasSubGroups) {
      return (
        <>
          {showCatalogBar && <ApCatalogBar catalogBar={catalogBar} />}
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
                    <span>{opt.label || opt.key}</span>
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

    // Group items by subGroup (e.g. per production building accordion cards)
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

    // Real-time sort of building cards by their configured NO. ascending!
    const subEntries = [...subMap.entries()].map(([sgName, sgItems], origIdx) => {
      const noOpt = sgItems.find((o) => o.type === 'number' && /_no$/.test(o.key));
      const rawNo = noOpt ? (values[noOpt.key] ?? noOpt.default) : null;
      const numNo = rawNo !== null && rawNo !== '' && Number.isFinite(Number(rawNo)) ? Number(rawNo) : null;
      return { sgName, sgItems, noOpt, bldgNo: rawNo, sortNo: numNo, origIdx };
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
        {showCatalogBar && <ApCatalogBar catalogBar={catalogBar} />}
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
        {subEntries.map(({ sgName, sgItems, noOpt, bldgNo }) => {
          const toggleOpt = sgItems.find((o) => o.type === 'boolean' && /_enabled$/.test(o.key));
          const stratOpt = sgItems.find((o) => o.type === 'strategy_list');
          const isEnabled = toggleOpt ? Boolean(values[toggleOpt.key] ?? toggleOpt.default) : true;
          const stratArr = stratOpt ? normalizeArr(values[stratOpt.key], stratOpt.default) : [];
          const activeProds = stratArr.filter((x) => x.enabled !== false);
          const isOpen = openSubGroups[sgName] ?? false;

          return (
            <div key={sgName} className={`building-card ${isEnabled ? 'enabled' : 'disabled'} ${isOpen ? 'open' : ''}`}>
              <div
                className="building-card-head"
                onClick={() => setOpenSubGroups((prev) => ({ ...prev, [sgName]: !isOpen }))}
              >
                <div className="row gap-6">
                  {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  {noOpt && bldgNo !== null && bldgNo !== '' && <span className="rank-badge top">NO.{bldgNo}</span>}
                  <strong className="building-card-title">{sgName}</strong>
                  {isEnabled && activeProds.length > 0 && (
                    <span className="building-badge">
                      首选：{activeProds[0].name}（共 {activeProds.length} 项）
                    </span>
                  )}
                  {!isEnabled && <span className="building-badge off">已停用</span>}
                </div>
                {toggleOpt && (
                  <label className="switch-inline" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      checked={isEnabled}
                      onChange={(e) => setVal(toggleOpt.key, e.target.checked)}
                    />
                    <span className={`enable-chip ${isEnabled ? 'on' : 'off'}`}>{isEnabled ? '开启生产' : '已跳过'}</span>
                  </label>
                )}
              </div>
              {isOpen && (
                <div className="building-card-body">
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
                    <div className="muted-sm">该建筑当前未启用，打开右上角开关即可配置产物生产策略。</div>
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
              {autoSaveStatus === 'saving' ? '自动保存中…' : '已自动保存'}
            </span>
          )}
          {onSaveDefault && (
            <button className="btn tiny" disabled={saving} onClick={() => onSaveDefault(values)} title="保存当前修改为默认值">
              <Save size={11} /> 存为默认
            </button>
          )}
        </div>
      </div>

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
