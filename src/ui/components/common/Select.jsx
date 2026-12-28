import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Search, Check } from 'lucide-react';
import { iconFor } from '../../helpers.js';

function OptionIcon({ name, size = 13 }) {
  if (!name) return null;
  const Comp = iconFor(name);
  return <Comp size={size} className="muted-icon" />;
}

function extractOptionsFromChildren(children) {
  const out = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === 'option') {
      const val = child.props.value !== undefined ? String(child.props.value) : String(child.props.children ?? '');
      const lbl = typeof child.props.children === 'string' || typeof child.props.children === 'number'
        ? String(child.props.children)
        : (Array.isArray(child.props.children) ? child.props.children.join('') : val);
      out.push({
        value: val,
        label: lbl,
        disabled: !!child.props.disabled,
      });
    } else if (child.type === 'optgroup') {
      const groupLabel = child.props.label || '';
      const sub = extractOptionsFromChildren(child.props.children);
      for (const item of sub) out.push({ ...item, group: groupLabel });
    } else if (child.type === React.Fragment) {
      out.push(...extractOptionsFromChildren(child.props.children));
    }
  });
  return out;
}

/**
 * Unified custom-styled Select dropdown (drop-in replacement for native `<select>`).
 *
 * Accepts either:
 *   - `options={[{ value, label, icon?, color?, badge?, description?, disabled?, group? }]}`
 *   - or standard `<option value="...">Label</option>` JSX children.
 *
 * Calls `onChange(syntheticEvent)` where `syntheticEvent.target.value` is the
 * selected string value, so existing handlers `(e) => setX(e.target.value)` work
 * without modification. Also supports `onValueChange(val)` for direct value callbacks.
 */
export function Select({
  value,
  onChange,
  onValueChange,
  options,
  children,
  placeholder = '请选择…',
  disabled = false,
  searchable,
  className = '',
  style,
  menuMinWidth,
  title,
  'aria-label': ariaLabel,
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(-1);
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0, width: 180, maxHeight: 280, flip: false });

  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const searchRef = useRef(null);

  const items = useMemo(() => {
    if (Array.isArray(options)) {
      return options.map((o) => {
        if (o && typeof o === 'object') {
          return {
            value: o.value !== undefined && o.value !== null ? String(o.value) : '',
            label: o.label !== undefined ? String(o.label) : String(o.value ?? ''),
            icon: o.icon || null,
            thumb: o.thumb || null,
            color: o.color || null,
            badge: o.badge !== undefined && o.badge !== null ? String(o.badge) : null,
            description: o.description || null,
            group: o.group || null,
            disabled: !!o.disabled,
          };
        }
        return { value: String(o ?? ''), label: String(o ?? ''), disabled: false };
      });
    }
    return extractOptionsFromChildren(children);
  }, [options, children]);

  const strValue = value !== undefined && value !== null ? String(value) : '';
  const selected = useMemo(
    () => items.find((o) => o.value === strValue) || null,
    [items, strValue],
  );

  const showSearch = searchable !== undefined ? !!searchable : items.length >= 10;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((o) => (
      o.label.toLowerCase().includes(q)
      || o.value.toLowerCase().includes(q)
      || (o.description && o.description.toLowerCase().includes(q))
    ));
  }, [items, query]);

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.max(rect.width, menuMinWidth || 0);
    const spaceBelow = vh - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const estHeight = Math.min(320, filtered.length * 34 + (showSearch ? 44 : 12));
    const flip = spaceBelow < Math.min(estHeight, 180) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(320, (flip ? spaceAbove : spaceBelow) - 8));
    let left = rect.left;
    if (left + width > vw - 8) left = Math.max(8, vw - width - 8);
    const top = flip ? Math.max(8, rect.top - Math.min(estHeight, maxHeight) - 6) : rect.bottom + 5;
    setMenuPos({ top, left, width, maxHeight, flip });
  };

  useEffect(() => {
    if (!open) return undefined;
    updatePosition();
    const curIdx = filtered.findIndex((o) => o.value === strValue && !o.disabled);
    setActiveIdx(curIdx >= 0 ? curIdx : filtered.findIndex((o) => !o.disabled));
    if (showSearch) {
      setTimeout(() => searchRef.current?.focus?.(), 10);
    }
    const onDocDown = (e) => {
      if (triggerRef.current?.contains(e.target)) return;
      if (menuRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onScrollOrResize = () => updatePosition();
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open]);

  useEffect(() => {
    if (open) updatePosition();
  }, [filtered.length]);

  const commit = (opt) => {
    if (!opt || opt.disabled) return;
    setOpen(false);
    setQuery('');
    const synthetic = {
      target: { value: opt.value },
      currentTarget: { value: opt.value },
      value: opt.value,
    };
    onChange?.(synthetic);
    onValueChange?.(opt.value);
  };

  const onKeyDown = (e) => {
    if (disabled) return;
    if (!open) {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      setQuery('');
      triggerRef.current?.focus?.();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((idx) => {
        for (let step = 1; step <= filtered.length; step += 1) {
          const next = (idx + step + filtered.length) % filtered.length;
          if (!filtered[next]?.disabled) return next;
        }
        return idx;
      });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((idx) => {
        for (let step = 1; step <= filtered.length; step += 1) {
          const next = (idx - step + filtered.length) % filtered.length;
          if (!filtered[next]?.disabled) return next;
        }
        return idx;
      });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (activeIdx >= 0 && filtered[activeIdx]) {
        commit(filtered[activeIdx]);
      }
    }
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        className={`meo-select-trigger ${open ? 'open' : ''} ${className}`}
        style={style}
        title={title || selected?.label || placeholder}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => { if (!disabled) setOpen((v) => !v); }}
        onKeyDown={onKeyDown}
      >
        <span className="meo-select-value">
          {selected?.thumb && (
            <img
              src={selected.thumb}
              alt=""
              className="meo-select-thumb"
              loading="lazy"
              onError={(e) => { e.currentTarget.style.display = 'none'; }}
            />
          )}
          {selected?.color && <span className="meo-select-dot" style={{ background: selected.color }} />}
          {selected?.icon && <OptionIcon name={selected.icon} size={13} />}
          <span className={`meo-select-label ${!selected ? 'placeholder' : ''}`}>
            {selected ? selected.label : placeholder}
          </span>
          {selected?.badge && <span className="meo-select-badge">{selected.badge}</span>}
        </span>
        <ChevronDown size={13} className="meo-select-caret" />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          className="meo-select-menu"
          role="listbox"
          style={{
            top: `${menuPos.top}px`,
            left: `${menuPos.left}px`,
            minWidth: `${menuPos.width}px`,
            maxHeight: `${menuPos.maxHeight}px`,
          }}
          onKeyDown={onKeyDown}
        >
          {showSearch && (
            <div className="meo-select-search-wrap">
              <Search size={12} />
              <input
                ref={searchRef}
                className="meo-select-search"
                value={query}
                placeholder="搜索选项…"
                onChange={(e) => { setQuery(e.target.value); setActiveIdx(0); }}
              />
            </div>
          )}
          <div className="meo-select-list">
            {filtered.length === 0 ? (
              <div className="meo-select-empty">无匹配选项</div>
            ) : (
              filtered.map((opt, i) => {
                const isSelected = opt.value === strValue;
                const isActive = i === activeIdx;
                const prevGroup = i > 0 ? filtered[i - 1].group : null;
                const showGroupHeader = opt.group && opt.group !== prevGroup;
                return (
                  <React.Fragment key={`${opt.value}-${i}`}>
                    {showGroupHeader && <div className="meo-select-group">{opt.group}</div>}
                    <button
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      disabled={opt.disabled}
                      className={`meo-select-item ${isSelected ? 'selected' : ''} ${isActive ? 'active' : ''}`}
                      onMouseEnter={() => setActiveIdx(i)}
                      onClick={() => commit(opt)}
                    >
                      <span className="meo-select-item-main">
                        {opt.thumb && (
                          <img
                            src={opt.thumb}
                            alt=""
                            className="meo-select-thumb"
                            loading="lazy"
                            onError={(e) => { e.currentTarget.style.display = 'none'; }}
                          />
                        )}
                        {opt.color && <span className="meo-select-dot" style={{ background: opt.color }} />}
                        {opt.icon && <OptionIcon name={opt.icon} size={13} />}
                        <span className="meo-select-item-text">
                          <span className="meo-select-item-label">{opt.label}</span>
                          {opt.description && <span className="meo-select-item-desc">{opt.description}</span>}
                        </span>
                      </span>
                      <span className="meo-select-item-right">
                        {opt.badge && <span className="meo-select-badge">{opt.badge}</span>}
                        {isSelected && <Check size={13} className="meo-select-check" />}
                      </span>
                    </button>
                  </React.Fragment>
                );
              })
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/**
 * Editable combobox input with a styled popover list of detected windows / options.
 * Drop-in replacement for `<input list="..." />` + `<datalist>`.
 */
export function WindowSelectInput({
  value = '',
  onChange,
  options = [],
  placeholder = '输入窗口标题或点击右侧选择…',
  className = '',
  style,
  disabled = false,
}) {
  const [open, setOpen] = useState(false);
  const [menuPos, setMenuPos] = useState({ top: 0, left: 0, width: 220, maxHeight: 240 });
  const wrapRef = useRef(null);
  const menuRef = useRef(null);

  const items = useMemo(() => (
    (options || []).map((o) => {
      if (typeof o === 'string') return { value: o, label: o, meta: '' };
      const title = String(o.title || o.label || o.value || '');
      const meta = o.width && o.height ? `${o.width}×${o.height}` : (o.meta || '');
      return { value: String(o.value ?? title), label: title, meta };
    }).filter((x) => x.value)
  ), [options]);

  const filtered = useMemo(() => {
    const q = String(value || '').trim().toLowerCase();
    if (!q) return items;
    const matched = items.filter((x) => x.label.toLowerCase().includes(q) || x.value.toLowerCase().includes(q));
    return matched.length ? matched : items;
  }, [items, value]);

  const updatePos = () => {
    const el = wrapRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight;
    const spaceBelow = vh - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const flip = spaceBelow < 160 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(260, (flip ? spaceAbove : spaceBelow) - 8));
    setMenuPos({
      top: flip ? Math.max(8, rect.top - Math.min(220, maxHeight) - 5) : rect.bottom + 4,
      left: rect.left,
      width: Math.max(rect.width, 220),
      maxHeight,
    });
  };

  useEffect(() => {
    if (!open) return undefined;
    updatePos();
    const onDocDown = (e) => {
      if (wrapRef.current?.contains(e.target) || menuRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onResize = () => updatePos();
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onResize, true);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onResize, true);
    };
  }, [open]);

  const emitVal = (v) => {
    onChange?.({ target: { value: v }, currentTarget: { value: v }, value: v });
  };

  return (
    <div ref={wrapRef} className={`meo-combo-wrap ${className}`} style={style}>
      <input
        className="input meo-combo-input"
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onFocus={() => { if (items.length) setOpen(true); }}
        onChange={(e) => { emitVal(e.target.value); if (items.length) setOpen(true); }}
      />
      <button
        type="button"
        className={`meo-combo-toggle ${open ? 'open' : ''}`}
        disabled={disabled}
        title="从列表选择"
        onClick={() => setOpen((v) => !v)}
      >
        <ChevronDown size={13} />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          className="meo-select-menu"
          style={{
            top: `${menuPos.top}px`,
            left: `${menuPos.left}px`,
            minWidth: `${menuPos.width}px`,
            maxHeight: `${menuPos.maxHeight}px`,
          }}
        >
          <div className="meo-select-list">
            {filtered.length === 0 ? (
              <div className="meo-select-empty">暂无可选项（请先点击刷新）</div>
            ) : (
              filtered.map((opt, i) => {
                const isSelected = opt.value === String(value || '');
                return (
                  <button
                    key={`${opt.value}-${i}`}
                    type="button"
                    className={`meo-select-item ${isSelected ? 'selected' : ''}`}
                    onClick={() => { emitVal(opt.value); setOpen(false); }}
                  >
                    <span className="meo-select-item-main">
                      <span className="meo-select-item-label">{opt.label}</span>
                    </span>
                    <span className="meo-select-item-right">
                      {opt.meta && <span className="meo-select-badge">{opt.meta}</span>}
                      {isSelected && <Check size={13} className="meo-select-check" />}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
