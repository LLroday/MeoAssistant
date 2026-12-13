import React, { useMemo, useState } from 'react';
import { Search, ChevronDown, ChevronRight, Plus, Edit3, Trash2 } from 'lucide-react';
import { iconFor } from '../../helpers.js';

export default function NodePalette({
  nodeTypes = [],
  onAddNode,
  onCreateCustomNode,
  onEditCustomNode,
  onDeleteCustomNode,
}) {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState({});

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const map = new Map();
    for (const m of nodeTypes) {
      if (m.type === 'control.start') continue;
      if (q) {
        const hay = `${m.title} ${m.type} ${m.category} ${m.description || ''} ${m.keywords || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      if (!map.has(m.category)) map.set(m.category, []);
      map.get(m.category).push(m);
    }
    return [...map.entries()];
  }, [nodeTypes, query]);

  return (
    <div className="side-pane">
      <div className="side-head">
        <span className="side-title">节点库</span>
        <button className="btn tiny primary" onClick={onCreateCustomNode} title="编写并注册新的可复用自定义节点">
          <Plus size={11} /> 自定义
        </button>
      </div>
      <div className="side-search">
        <Search size={13} className="muted-icon" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索节点（如 代码块 / 反应器 / 自定义）…"
        />
      </div>
      <div className="side-scroll">
        {grouped.map(([cat, list]) => {
          const isOpen = query ? true : !collapsed[cat];
          return (
            <div key={cat} className="pal-group">
              <div
                className="pal-group-head"
                onClick={() => setCollapsed((p) => ({ ...p, [cat]: !p[cat] }))}
              >
                {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span className="pal-dot" style={{ background: list[0]?.color || '#7c5cff' }} />
                <span className="pal-cat">{cat}</span>
                <span className="tree-count">{list.length}</span>
              </div>
              {isOpen && (
                <div className="pal-list">
                  {list.map((m) => {
                    const Icon = iconFor(m.icon);
                    return (
                      <div
                        key={m.type}
                        className="pal-item"
                        draggable
                        onDragStart={(e) => {
                          e.dataTransfer.setData('application/meo-assistant-node', m.type);
                          e.dataTransfer.effectAllowed = 'copy';
                        }}
                        onDoubleClick={() => onAddNode?.(m.type)}
                        title={m.description || m.title}
                      >
                        <span className="pal-icon" style={{ color: m.color }}>
                          <Icon size={14} />
                        </span>
                        <div className="pal-text flex-1 min-w-0">
                          <div className="pal-name">{m.title}</div>
                          <div className="pal-desc" title={`${m.type}${m.description ? ` — ${m.description}` : ''}`}>
                            {m.description || m.type}
                          </div>
                        </div>
                        {m.isCustom && (
                          <div className="row gap-2 pal-custom-actions" onClick={(e) => e.stopPropagation()}>
                            <button className="icon-btn micro" onClick={() => onEditCustomNode?.(m)} title="编辑自定义节点">
                              <Edit3 size={11} />
                            </button>
                            <button className="icon-btn micro danger" onClick={() => onDeleteCustomNode?.(m)} title="删除自定义节点">
                              <Trash2 size={11} />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
        {grouped.length === 0 && <div className="empty-hint">未找到匹配的节点</div>}
      </div>
    </div>
  );
}
