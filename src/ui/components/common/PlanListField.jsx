import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUp, ArrowDown, ArrowUpToLine, Plus, Trash2, CheckSquare, Square,
  GripVertical, RefreshCw, Map as MapIcon, Search, Filter,
} from 'lucide-react';
import { api } from '../../api.js';
import { Select } from './Select.jsx';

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

const BADGE_TONE_CLASS = {
  red: 'tone-red',
  blue: 'tone-blue',
  gold: 'tone-gold',
  amber: 'tone-gold',
  green: 'tone-green',
  purple: 'tone-purple',
  accent: 'tone-purple',
  muted: 'tone-muted',
};

/**
 * Universal declarative ordered strategy/plan list control (`type: "plan_list"`, GAP-120).
 * Domain-agnostic: columns, filter pills, catalog picker, and dynamic sources (e.g. Route Studio library)
 * are entirely driven by the flow's own option schema.
 */
export default function PlanListField({
  schema = {},
  value,
  defaultValue,
  onChange,
  projectId = '',
  onOpenRouteStudio = null,
}) {
  const items = normalizeArr(value, defaultValue);
  const columns = Array.isArray(schema.columns) ? schema.columns : [];
  const source = (schema.source && typeof schema.source === 'object') ? schema.source : null;
  const catalog = Array.isArray(schema.catalog) ? schema.catalog : [];
  const allowAdd = Boolean(schema.allowAdd || catalog.length > 0 || source?.kind === 'routes');
  const allowRemove = Boolean(schema.allowRemove || catalog.length > 0);
  const allowDuplicate = Boolean(schema.allowDuplicate);
  const toggleOn = schema.toggleLabelOn || '启用';
  const toggleOff = schema.toggleLabelOff || '跳过';
  const regionLabels = (schema.regionLabels && typeof schema.regionLabels === 'object') ? schema.regionLabels : {};

  const [dragIdx, setDragIdx] = useState(null);
  const [overState, setOverState] = useState(null);
  const [search, setSearch] = useState('');
  const [activeGroup, setActiveGroup] = useState('all');
  const [activeTag, setActiveTag] = useState('all');
  const [addKey, setAddKey] = useState('');
  const [customName, setCustomName] = useState('');
  const [remoteRoutes, setRemoteRoutes] = useState([]);
  const [loadingSource, setLoadingSource] = useState(false);

  const isRouteSource = source?.kind === 'routes';
  const effectiveProject = source?.project === '$current' || !source?.project
    ? (projectId || '')
    : String(source.project);

  const fetchRoutesSource = useCallback(async (mergeIntoList = false) => {
    if (!isRouteSource) return;
    setLoadingSource(true);
    try {
      const res = await api.routesList(effectiveProject ? { project: effectiveProject } : {});
      const list = Array.isArray(res?.routes) ? res.routes : [];
      setRemoteRoutes(list);
      if (mergeIntoList && list.length > 0) {
        const existingPaths = new Set(items.map((it) => String(it.path || it.id || '').trim()));
        const additions = [];
        for (const r of list) {
          const p = String(r.path || '').trim();
          if (!p || existingPaths.has(p)) continue;
          const reg = String(r.region || '').trim();
          const regLabel = regionLabels[reg] || reg || '自定义地图';
          const strokeCount = Number(r.stats?.strokeCount || r.strokes?.length || 0);
          const ptCount = Number(r.stats?.waypointCount || 0);
          const isUserRecorded = p.startsWith('routes/');
          additions.push({
            id: p,
            path: p,
            name: r.name || p,
            region: reg,
            group: regLabel,
            badge: isUserRecorded ? '自录路线' : (r.format === 'meo-route' ? '内置路线' : '导入路线'),
            badgeTone: isUserRecorded ? 'green' : 'purple',
            subtitle: `${strokeCount} 段 · ${ptCount} 点`,
            stroke: 'all',
            strokes: r.strokes || [],
            enabled: isUserRecorded,
          });
        }
        if (additions.length > 0) {
          // Put newly discovered user-recorded routes at top or append cleanly while refreshing metadata on existing
          onChange([...items, ...additions]);
        }
      }
    } catch { /* ignore transient network error */ } finally {
      setLoadingSource(false);
    }
  }, [isRouteSource, effectiveProject, items, onChange, regionLabels]);

  useEffect(() => {
    if (isRouteSource) void fetchRoutesSource(false);
  }, [isRouteSource, effectiveProject]); // eslint-disable-line react-hooks/exhaustive-deps

  // Index live route metadata by path so items always display fresh stroke lists & point counts
  const routeByPath = useMemo(() => {
    const m = new Map();
    for (const r of remoteRoutes) {
      if (r?.path) m.set(String(r.path), r);
    }
    return m;
  }, [remoteRoutes]);

  // Routes available in Route Studio that aren't in the current list yet
  const unaddedRoutes = useMemo(() => {
    if (!isRouteSource) return [];
    const existing = new Set(items.map((it) => String(it.path || it.id || '').trim()));
    return remoteRoutes.filter((r) => r?.path && !existing.has(String(r.path)));
  }, [isRouteSource, remoteRoutes, items]);

  // Filter pills from item `group` and `badge`
  const groupOptions = useMemo(() => {
    const set = new Set();
    for (const it of items) {
      if (it?.group) set.add(String(it.group));
    }
    return [...set];
  }, [items]);

  const tagOptions = useMemo(() => {
    if (!schema.filterByBadge) return [];
    const set = new Set();
    for (const it of items) {
      if (it?.badge) set.add(String(it.badge));
    }
    return [...set];
  }, [items, schema.filterByBadge]);

  const visibleIndices = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      if (!it) continue;
      if (activeGroup !== 'all' && String(it.group || '') !== activeGroup) continue;
      if (activeTag !== 'all' && String(it.badge || '') !== activeTag) continue;
      if (q) {
        const hay = `${it.name || ''} ${it.group || ''} ${it.badge || ''} ${it.subtitle || ''} ${it.path || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(i);
    }
    return out;
  }, [items, activeGroup, activeTag, search]);

  const isFiltered = activeGroup !== 'all' || activeTag !== 'all' || search.trim().length > 0;
  const enabledCount = items.filter((it) => it.enabled !== false).length;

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

  const remove = (idx) => {
    onChange(items.filter((_, i) => i !== idx));
  };

  const setVisibleEnabled = (enabled) => {
    const visSet = new Set(visibleIndices);
    onChange(items.map((it, i) => (visSet.has(i) ? { ...it, enabled } : it)));
  };

  const addFromCatalog = () => {
    if (isRouteSource && addKey) {
      const r = routeByPath.get(addKey);
      if (!r) return;
      const reg = String(r.region || '').trim();
      const regLabel = regionLabels[reg] || reg || '自定义地图';
      const strokeCount = Number(r.stats?.strokeCount || r.strokes?.length || 0);
      const ptCount = Number(r.stats?.waypointCount || 0);
      const isUserRecorded = String(r.path).startsWith('routes/');
      const entry = {
        id: r.path,
        path: r.path,
        name: r.name || r.path,
        region: reg,
        group: regLabel,
        badge: isUserRecorded ? '自录路线' : (r.format === 'meo-route' ? '内置路线' : '导入路线'),
        badgeTone: isUserRecorded ? 'green' : 'purple',
        subtitle: `${strokeCount} 段 · ${ptCount} 点`,
        stroke: 'all',
        enabled: true,
      };
      onChange([...items, entry]);
      setAddKey('');
      return;
    }
    if (catalog.length > 0 && addKey) {
      const tpl = catalog.find((c) => String(c.id || c.name) === addKey);
      if (!tpl) return;
      if (!allowDuplicate && items.some((it) => String(it.id) === String(tpl.id || tpl.name))) {
        setAddKey('');
        return;
      }
      const nextEntry = {
        ...tpl,
        id: allowDuplicate ? `${tpl.id || tpl.name}_${Date.now().toString(36)}` : (tpl.id || tpl.name),
        enabled: true,
      };
      for (const col of columns) {
        if (col?.key && nextEntry[col.key] === undefined && col.default !== undefined) {
          nextEntry[col.key] = col.default;
        }
      }
      onChange([...items, nextEntry]);
      setAddKey('');
      return;
    }
    const name = customName.trim();
    if (!name) return;
    const entry = { id: `custom_${Date.now().toString(36)}`, name, enabled: true, custom: true };
    for (const col of columns) {
      if (col?.key && col.default !== undefined) entry[col.key] = col.default;
    }
    onChange([...items, entry]);
    setCustomName('');
  };

  const handleDragStart = (e, idx) => {
    e.stopPropagation();
    if (e.target?.closest?.('input, button, select, textarea')) {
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

  const renderColumnControl = (col, it, idx) => {
    const curVal = it[col.key] !== undefined ? it[col.key] : col.default;
    if (col.type === 'number') {
      const numVal = Number(curVal ?? 0);
      return (
        <label key={col.key} className="plan-col-field" title={col.help || col.label || ''}>
          {col.label && <span className="plan-col-label">{col.label}</span>}
          <input
            type="number"
            className="input tiny plan-col-num"
            min={col.min ?? 0}
            max={col.max ?? 9999}
            step={col.step ?? 1}
            value={curVal ?? 0}
            onChange={(e) => {
              const v = e.target.value === '' ? (col.default ?? 0) : Number(e.target.value);
              updateItem(idx, { [col.key]: Number.isFinite(v) ? v : (col.default ?? 0) });
            }}
          />
          {col.zeroLabel && numVal === 0
            ? <span className="plan-col-hint">{col.zeroLabel}</span>
            : (col.unit ? <span className="plan-col-unit">{col.unit}</span> : null)}
        </label>
      );
    }
    if (col.type === 'select') {
      let choices = Array.isArray(col.choices) ? col.choices : [];
      // Dynamic stroke choices from Route Studio live metadata
      if (col.dynamicChoices === 'route_strokes') {
        const live = routeByPath.get(String(it.path || it.id || ''));
        const strokes = live?.strokes || it.strokes || [];
        choices = [
          { value: 'all', label: strokes.length > 1 ? `全段 (${strokes.length}段)` : '全段' },
          ...strokes.map((st, si) => ({
            value: String(si + 1),
            label: `#${si + 1} ${(st.label || `第 ${si + 1} 段`).slice(0, 14)}`,
          })),
        ];
      }
      return (
        <label key={col.key} className="plan-col-field" title={col.help || col.label || ''}>
          {col.label && <span className="plan-col-label">{col.label}</span>}
          <Select
            className="tiny plan-col-select"
            value={String(curVal ?? '')}
            onChange={(e) => updateItem(idx, { [col.key]: e.target.value })}
            options={choices.map((c) => ({ value: String(c.value), label: c.label || String(c.value) }))}
          />
        </label>
      );
    }
    if (col.type === 'boolean') {
      const checked = Boolean(curVal);
      return (
        <label key={col.key} className="plan-col-check" title={col.help || col.label || ''}>
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => updateItem(idx, { [col.key]: e.target.checked })}
          />
          <span>{col.label || col.key}</span>
        </label>
      );
    }
    return null;
  };

  // Group catalog picker choices nicely
  const catalogSelectOptions = useMemo(() => {
    if (isRouteSource) {
      return unaddedRoutes.map((r) => {
        const reg = String(r.region || '').trim();
        const regLabel = regionLabels[reg] || reg || '自定义';
        const cnt = Number(r.stats?.strokeCount || r.strokes?.length || 0);
        const pts = Number(r.stats?.waypointCount || 0);
        return {
          value: r.path,
          label: `[${regLabel}] ${r.name || r.path}（${cnt}段·${pts}点）`,
        };
      });
    }
    return catalog
      .filter((c) => allowDuplicate || !items.some((it) => String(it.id) === String(c.id || c.name)))
      .map((c) => ({
        value: String(c.id || c.name),
        label: `${c.group ? `[${c.group}] ` : ''}${c.name}${c.subtitle ? ` · ${c.subtitle}` : ''}`,
      }));
  }, [isRouteSource, unaddedRoutes, catalog, allowDuplicate, items, regionLabels]);

  return (
    <div className="rich-list plan-list">
      <div className="rich-list-toolbar">
        <span className="rich-list-stat">
          已启用 <b>{enabledCount}</b> / {items.length} 项
          {isFiltered ? `（当前筛选 ${visibleIndices.length} 项）` : ''}
          {' · '}拖拽 ⋮⋮ 排序，按顺序执行
        </span>
        <div className="row gap-4 flex-wrap">
          {isRouteSource && (
            <>
              <button
                type="button"
                className="btn tiny ghost"
                disabled={loadingSource}
                onClick={() => void fetchRoutesSource(true)}
                title="扫描并同步路线工作台中的所有内置与新录制路线"
              >
                <RefreshCw size={11} className={loadingSource ? 'spin' : ''} /> 同步新路线
                {unaddedRoutes.length > 0 && <span className="plan-dot-badge">{unaddedRoutes.length}</span>}
              </button>
              {onOpenRouteStudio && (
                <button
                  type="button"
                  className="btn tiny"
                  onClick={() => onOpenRouteStudio()}
                  title="打开路线工作台：录制新路线、导入或上传自定义地图"
                >
                  <MapIcon size={11} /> 录制 / 自定义地图
                </button>
              )}
            </>
          )}
          <button type="button" className="btn tiny ghost" onClick={() => setVisibleEnabled(true)}>
            <CheckSquare size={11} /> {isFiltered ? '启用筛选' : '全部启用'}
          </button>
          <button type="button" className="btn tiny ghost" onClick={() => setVisibleEnabled(false)}>
            <Square size={11} /> {isFiltered ? '跳过筛选' : '全部跳过'}
          </button>
        </div>
      </div>

      {(groupOptions.length >= 2 || tagOptions.length >= 2 || items.length >= 10) && (
        <div className="plan-filter-bar">
          {groupOptions.length >= 2 && (
            <div className="plan-pill-group">
              <Filter size={11} className="muted-icon" />
              <button
                type="button"
                className={`plan-pill ${activeGroup === 'all' ? 'active' : ''}`}
                onClick={() => setActiveGroup('all')}
              >
                全部 ({items.length})
              </button>
              {groupOptions.map((g) => (
                <button
                  key={g}
                  type="button"
                  className={`plan-pill ${activeGroup === g ? 'active' : ''}`}
                  onClick={() => setActiveGroup(g)}
                >
                  {g} ({items.filter((x) => String(x.group || '') === g).length})
                </button>
              ))}
            </div>
          )}
          {tagOptions.length >= 2 && (
            <div className="plan-pill-group">
              <button
                type="button"
                className={`plan-pill ${activeTag === 'all' ? 'active' : ''}`}
                onClick={() => setActiveTag('all')}
              >
                全类型
              </button>
              {tagOptions.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`plan-pill ${activeTag === t ? 'active' : ''}`}
                  onClick={() => setActiveTag(t)}
                >
                  {t}
                </button>
              ))}
            </div>
          )}
          {items.length >= 10 && (
            <div className="plan-search-wrap">
              <Search size={12} className="muted-icon" />
              <input
                type="text"
                className="plan-search-input"
                placeholder="搜索名称…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
          )}
        </div>
      )}

      <div className="plan-rows">
        {visibleIndices.length === 0 ? (
          <div className="plan-empty">
            {items.length === 0
              ? (isRouteSource ? '路线队列为空，点击上方「同步新路线」或从下方添加路线。' : '当前队列为空，请在下方添加计划项。')
              : '没有符合筛选条件的项目'}
          </div>
        ) : visibleIndices.map((idx) => {
          const it = items[idx];
          const on = it.enabled !== false;
          const isDragging = dragIdx === idx;
          const overCls = overState?.idx === idx ? (overState.pos === 'after' ? 'drag-over-after' : 'drag-over-before') : '';
          const liveRoute = isRouteSource ? routeByPath.get(String(it.path || it.id || '')) : null;
          const effSubtitle = liveRoute
            ? `${liveRoute.stats?.strokeCount || liveRoute.strokes?.length || 0} 段 · ${liveRoute.stats?.waypointCount || 0} 点`
            : (it.subtitle || '');
          const toneCls = BADGE_TONE_CLASS[it.badgeTone || 'muted'] || 'tone-muted';

          return (
            <div
              key={it.id || `${it.name}_${idx}`}
              className={`plan-row ${on ? 'on' : 'off'} ${isDragging ? 'dragging' : ''} ${overCls}`}
              draggable={!isFiltered}
              onDragStart={(e) => !isFiltered && handleDragStart(e, idx)}
              onDragOver={(e) => !isFiltered && handleDragOver(e, idx)}
              onDrop={(e) => !isFiltered && handleDrop(e, idx)}
              onDragEnd={handleDragEnd}
            >
              <div className="plan-row-main">
                <span className={`drag-grip ${isFiltered ? 'disabled' : ''}`} title={isFiltered ? '取消筛选后可拖拽排序' : '按住拖动排序'}>
                  <GripVertical size={13} />
                </span>
                <span className={`rank-badge ${idx === 0 && on ? 'top' : ''}`}>#{idx + 1}</span>
                <label className="meo-switch sm" title={on ? toggleOn : toggleOff} onClick={(e) => e.stopPropagation()}>
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={(e) => updateItem(idx, { enabled: e.target.checked })}
                  />
                  <span className="meo-switch-track" />
                </label>
                <div className="plan-row-identity">
                  <div className="plan-row-title-line">
                    <span className="plan-row-name" title={it.name}>{it.name}</span>
                    {it.badge && <span className={`plan-badge ${toneCls}`}>{it.badge}</span>}
                    {it.group && <span className="plan-group-chip">{it.group}</span>}
                  </div>
                  {effSubtitle && <span className="plan-row-sub">{effSubtitle}</span>}
                </div>
              </div>

              <div className="plan-row-controls">
                {columns.map((col) => renderColumnControl(col, it, idx))}
                <div className="priority-actions">
                  <button type="button" className="icon-btn xs" disabled={idx === 0} onClick={() => moveTop(idx)} title="置顶">
                    <ArrowUpToLine size={11} />
                  </button>
                  <button type="button" className="icon-btn xs" disabled={idx === 0} onClick={() => move(idx, -1)} title="上移">
                    <ArrowUp size={11} />
                  </button>
                  <button type="button" className="icon-btn xs" disabled={idx === items.length - 1} onClick={() => move(idx, 1)} title="下移">
                    <ArrowDown size={11} />
                  </button>
                  {(allowRemove || it.custom || isRouteSource) && (
                    <button type="button" className="icon-btn xs danger" onClick={() => remove(idx)} title="从队列移除">
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {allowAdd && (catalogSelectOptions.length > 0 || (!isRouteSource && catalog.length === 0)) && (
        <div className="rich-list-add">
          {catalogSelectOptions.length > 0 ? (
            <>
              <Select
                className="tiny"
                style={{ flex: 1, minWidth: 220 }}
                value={addKey}
                placeholder={schema.addPlaceholder || (isRouteSource ? '从路线库选择一条路线加入队列…' : '选择要加入队列的项目…')}
                onChange={(e) => setAddKey(e.target.value)}
                options={catalogSelectOptions}
              />
              <button type="button" className="btn tiny primary" disabled={!addKey} onClick={addFromCatalog}>
                <Plus size={11} /> 加入队列
              </button>
            </>
          ) : (
            <>
              <input
                type="text"
                className="input tiny"
                placeholder={schema.addPlaceholder || '输入名称后按回车添加…'}
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addFromCatalog(); } }}
              />
              <button type="button" className="btn tiny" onClick={addFromCatalog}>
                <Plus size={11} /> 添加
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
