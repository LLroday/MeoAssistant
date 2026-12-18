import React, { useMemo, useState } from 'react';
import {
  CalendarClock, FolderTree, Blocks, Images, Layers, ShieldAlert, Bot,
  PanelLeftClose, PanelLeftOpen, MonitorCog, BookMarked, RotateCcw,
} from 'lucide-react';

const ORDER_STORAGE_KEY = 'meo_activity_bar_order_v1';

const DEFAULT_ITEMS = [
  { id: 'autotasks', label: '自动任务', icon: CalendarClock, isHome: true },
  { id: 'agent', label: '内置Agent', icon: Bot, isAgent: true },
  { id: 'knowledge', label: '知识库', icon: BookMarked, isKnowledge: true },
  { id: 'assets', label: '素材库', icon: Images, isAssets: true },
  { id: 'reviews', label: 'AI 审查', icon: ShieldAlert, isReviews: true },
  { id: 'child_session', label: '子会话', icon: MonitorCog, isChildSession: true },
  { id: 'library', label: '任务库', icon: FolderTree },
  { id: 'nodes', label: '节点库', icon: Blocks },
  { id: 'collector', label: '素材收集', icon: Layers },
];

const DEFAULT_ORDER = DEFAULT_ITEMS.map((i) => i.id);
const ITEM_MAP = new Map(DEFAULT_ITEMS.map((i) => [i.id, i]));

function loadSavedOrder() {
  try {
    const raw = localStorage.getItem(ORDER_STORAGE_KEY);
    if (!raw) return DEFAULT_ORDER;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_ORDER;
    const seen = new Set();
    const cleaned = [];
    for (const id of parsed) {
      if (ITEM_MAP.has(id) && !seen.has(id)) {
        seen.add(id);
        cleaned.push(id);
      }
    }
    for (const id of DEFAULT_ORDER) {
      if (!seen.has(id)) cleaned.push(id);
    }
    return cleaned;
  } catch {
    return DEFAULT_ORDER;
  }
}

function persistOrder(ids) {
  try {
    localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify(ids));
  } catch { /* ignore storage errors */ }
}

export default function ActivityBar({
  mode = 'autotasks',
  activeTab,
  collapsed,
  onSelectAutoTasks,
  onSelectAgent,
  onSelectKnowledge,
  onSelectAssets,
  onSelectReviews,
  onSelectChildSession,
  onSelectTab,
  onToggleCollapse,
  pendingReviews = 0,
  pendingSchedules = 0,
  knowledgePendingCount = 0,
  childSessionConnected = false,
}) {
  const [orderIds, setOrderIds] = useState(() => loadSavedOrder());
  const [draggingId, setDraggingId] = useState('');
  const [dropTarget, setDropTarget] = useState(null); // { id, pos: 'before' | 'after' }

  const orderedItems = useMemo(
    () => orderIds.map((id) => ITEM_MAP.get(id)).filter(Boolean),
    [orderIds],
  );

  const isCustomOrder = useMemo(
    () => orderIds.some((id, idx) => id !== DEFAULT_ORDER[idx]),
    [orderIds],
  );

  const handleDragStart = (e, id) => {
    setDraggingId(id);
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', id);
    } catch { /* ignore */ }
  };

  const handleDragOver = (e, targetId) => {
    e.preventDefault();
    if (!draggingId || draggingId === targetId) {
      if (dropTarget) setDropTarget(null);
      return;
    }
    try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
    const rect = e.currentTarget.getBoundingClientRect();
    const pos = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    if (!dropTarget || dropTarget.id !== targetId || dropTarget.pos !== pos) {
      setDropTarget({ id: targetId, pos });
    }
  };

  const handleDrop = (e, targetId) => {
    e.preventDefault();
    const srcId = draggingId || (() => {
      try { return e.dataTransfer.getData('text/plain'); } catch { return ''; }
    })();
    if (!srcId || !targetId || srcId === targetId || !ITEM_MAP.has(srcId)) {
      setDraggingId('');
      setDropTarget(null);
      return;
    }
    const pos = dropTarget?.id === targetId ? dropTarget.pos : 'before';
    setOrderIds((prev) => {
      const next = prev.filter((id) => id !== srcId);
      const targetIdx = next.indexOf(targetId);
      if (targetIdx < 0) return prev;
      const insertAt = pos === 'after' ? targetIdx + 1 : targetIdx;
      next.splice(insertAt, 0, srcId);
      persistOrder(next);
      return next;
    });
    setDraggingId('');
    setDropTarget(null);
  };

  const handleDragEnd = () => {
    setDraggingId('');
    setDropTarget(null);
  };

  const handleResetOrder = () => {
    setOrderIds(DEFAULT_ORDER);
    try { localStorage.removeItem(ORDER_STORAGE_KEY); } catch { /* ignore */ }
  };

  return (
    <nav className="activity-bar" aria-label="侧栏切换">
      <div className="ab-top">
        {orderedItems.map((item) => {
          const Icon = item.icon;
          const active = item.isHome
            ? (mode === 'autotasks' && collapsed)
            : item.isAgent
              ? (mode === 'agent')
              : item.isKnowledge
                ? (mode === 'knowledge')
                : item.isAssets
                  ? (mode === 'assets')
                  : item.isReviews
                    ? (mode === 'reviews')
                    : item.isChildSession
                      ? (mode === 'child_session')
                      : (!collapsed && activeTab === item.id);
          const isDragging = draggingId === item.id;
          const dropCls = dropTarget?.id === item.id ? (dropTarget.pos === 'after' ? 'drop-after' : 'drop-before') : '';
          const baseTitle = item.isChildSession
            ? (childSessionConnected ? 'Windows 子会话（已连接）' : 'Windows 子会话（未连接）')
            : item.label;
          return (
            <button
              key={item.id}
              type="button"
              draggable
              onDragStart={(e) => handleDragStart(e, item.id)}
              onDragOver={(e) => handleDragOver(e, item.id)}
              onDrop={(e) => handleDrop(e, item.id)}
              onDragEnd={handleDragEnd}
              className={`ab-btn ${active ? 'active' : ''} ${isDragging ? 'dragging' : ''} ${dropCls}`.trim()}
              onClick={() => {
                if (item.isHome) {
                  onSelectAutoTasks?.();
                  return;
                }
                if (item.isAgent) {
                  onSelectAgent?.();
                  return;
                }
                if (item.isKnowledge) {
                  onSelectKnowledge?.();
                  return;
                }
                if (item.isAssets) {
                  onSelectAssets?.();
                  return;
                }
                if (item.isReviews) {
                  onSelectReviews?.();
                  return;
                }
                if (item.isChildSession) {
                  onSelectChildSession?.();
                  return;
                }
                if (activeTab === item.id && !collapsed) {
                  onToggleCollapse();
                } else {
                  onSelectTab(item.id);
                  if (collapsed) onToggleCollapse();
                }
              }}
              title={`${baseTitle}（按住拖动可调整顺序）`}
            >
              <Icon size={18} />
              <span className="ab-label">{item.label}</span>
              {item.isChildSession && (
                <span className={`ab-cs-dot ${childSessionConnected ? 'online' : ''}`} />
              )}
              {item.id === 'knowledge' && knowledgePendingCount > 0 && (
                <span className="ab-badge">{knowledgePendingCount > 9 ? '9+' : knowledgePendingCount}</span>
              )}
              {item.id === 'reviews' && pendingReviews > 0 && (
                <span className="ab-badge">{pendingReviews > 9 ? '9+' : pendingReviews}</span>
              )}
              {item.id === 'autotasks' && pendingSchedules > 0 && (
                <span className="ab-badge sched">{pendingSchedules > 9 ? '9+' : pendingSchedules}</span>
              )}
            </button>
          );
        })}
      </div>
      <div className="ab-bottom">
        {isCustomOrder && (
          <button
            type="button"
            className="ab-btn ab-btn-compact"
            onClick={handleResetOrder}
            title="恢复侧栏默认顺序"
          >
            <RotateCcw size={15} />
          </button>
        )}
        <button type="button" className="ab-btn ab-btn-compact" onClick={onToggleCollapse} title={collapsed ? '展开侧栏' : '收起侧栏'}>
          {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
        </button>
      </div>
    </nav>
  );
}
