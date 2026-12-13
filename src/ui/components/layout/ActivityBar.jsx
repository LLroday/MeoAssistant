import React from 'react';
import {
  CalendarClock, FolderTree, Blocks, Images, Layers, ShieldAlert,
  PanelLeftClose, PanelLeftOpen, MonitorCog,
} from 'lucide-react';

const ITEMS = [
  { id: 'autotasks', label: '自动任务', icon: CalendarClock, isHome: true },
  { id: 'child_session', label: '子会话', icon: MonitorCog, isChildSession: true },
  { id: 'library', label: '任务库', icon: FolderTree },
  { id: 'nodes', label: '节点库', icon: Blocks },
  { id: 'collector', label: '素材收集', icon: Layers },
  { id: 'assets', label: '素材库', icon: Images },
  { id: 'reviews', label: 'AI 审查', icon: ShieldAlert },
];

export default function ActivityBar({
  mode = 'autotasks',
  activeTab,
  collapsed,
  onSelectAutoTasks,
  onSelectChildSession,
  onSelectTab,
  onToggleCollapse,
  pendingReviews = 0,
  pendingSchedules = 0,
  childSessionConnected = false,
}) {
  return (
    <nav className="activity-bar" aria-label="侧栏切换">
      <div className="ab-top">
        {ITEMS.map((item) => {
          const Icon = item.icon;
          const active = item.isHome
            ? (mode === 'autotasks' && collapsed)
            : item.isChildSession
              ? (mode === 'child_session')
              : (!collapsed && activeTab === item.id);
          return (
            <button
              key={item.id}
              className={`ab-btn ${active ? 'active' : ''}`}
              onClick={() => {
                if (item.isHome) {
                  onSelectAutoTasks?.();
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
              title={item.isChildSession ? (childSessionConnected ? 'Windows 子会话（已连接）' : 'Windows 子会话（未连接）') : item.label}
            >
              <Icon size={18} />
              <span className="ab-label">{item.label}</span>
              {item.isChildSession && (
                <span className={`ab-cs-dot ${childSessionConnected ? 'online' : ''}`} />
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
        <button className="ab-btn" onClick={onToggleCollapse} title={collapsed ? '展开侧栏' : '收起侧栏'}>
          {collapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
        </button>
      </div>
    </nav>
  );
}
