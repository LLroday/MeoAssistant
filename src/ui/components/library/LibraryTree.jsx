import React, { useMemo, useState } from 'react';
import {
  Search, Plus, FolderPlus, ChevronRight, ChevronDown, Folder, MoreHorizontal,
  Copy, Trash2, Edit3, Sliders, Wrench, Play, Sparkles, ArrowRightLeft, Package, Upload,
} from 'lucide-react';
import { iconFor, kindLabel } from '../../helpers.js';

const EXPAND_KEY = 'meo_tree_expanded';

function loadExpanded() {
  try {
    return JSON.parse(localStorage.getItem(EXPAND_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

export default function LibraryTree({
  projects,
  flows,
  selectedProjectId,
  activeFlowId,
  runningFlowId,
  runningFlowIds,
  onSelectProject,
  onOpenFlow,
  onSelectFlow,
  onCreateProject,
  onEditProject,
  onCreateFlow,
  onDuplicateFlow,
  onDeleteFlow,
  onMoveFlow,
  onRunFlow,
  onOpenAIGenerator,
  onExportBundle,
  onImportBundle,
}) {
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(loadExpanded);
  const [menuFlowId, setMenuFlowId] = useState('');

  const toggle = (key) => {
    setExpanded((prev) => {
      const next = { ...prev, [key]: prev[key] === false ? true : false };
      try { localStorage.setItem(EXPAND_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };

  const isExpanded = (key, def = true) => (expanded[key] === undefined ? def : expanded[key]);

  const orderedProjects = useMemo(() => {
    const regular = projects.filter((p) => p.id !== 'global' && p.id !== 'tools');
    const builtins = projects.filter((p) => p.id === 'global' || p.id === 'tools');
    return { regular, builtins };
  }, [projects]);

  const q = query.trim().toLowerCase();

  const flowsByProject = useMemo(() => {
    const map = new Map();
    for (const f of flows) {
      if (q && !(`${f.name} ${f.folder} ${(f.tags || []).join(' ')}`).toLowerCase().includes(q)) {
        continue;
      }
      const pid = f.project || 'global';
      if (!map.has(pid)) map.set(pid, []);
      map.get(pid).push(f);
    }
    return map;
  }, [flows, q]);

  const handleAddFolder = async (proj) => {
    const name = window.prompt(`在「${proj.name}」下新建文件夹名称（支持多级如 副本/每日）：`);
    if (!name || !name.trim()) return;
    const clean = name.trim().replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    const nextFolders = [...new Set([...(proj.folders || []), clean])];
    await onEditProject?.(proj.id, { folders: nextFolders }, true);
  };

  const renderFlowItem = (f) => {
    const isActive = f.id === activeFlowId;
    const isRunning = (runningFlowIds && runningFlowIds.has(f.id)) || f.id === runningFlowId;
    const menuOpen = menuFlowId === f.id;
    return (
      <div
        key={f.id}
        className={`tree-flow ${isActive ? 'active' : ''}`}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData('application/meo-assistant-subflow', JSON.stringify({ id: f.id, name: f.name }));
          e.dataTransfer.effectAllowed = 'copy';
        }}
        onClick={() => (onSelectFlow ? onSelectFlow(f) : onOpenFlow(f.id))}
        title={f.kind === 'main'
          ? `${f.name}\n点击跳转至运行台并置顶展示；拖拽到画布可创建「调用任务流」节点`
          : `${f.name}\n点击进入编辑器；拖拽到蓝图画布可创建「调用任务流」节点`}
      >
        <span className={`kind-badge ${f.kind || 'sub'}`}>{kindLabel(f.kind)}</span>
        {f.mode === 'script' && <span className="kind-badge script">JS</span>}
        <span className="tree-flow-name">{f.name}</span>
        {isRunning && <span className="running-dot" title="正在运行" />}
        {f.options_count > 0 && (
          <span className="opt-pill" title={`含 ${f.options_count} 个运行策略`}>
            <Sliders size={10} /> {f.options_count}
          </span>
        )}
        {f.params_count > 0 && (
          <span className="param-pill" title={`含 ${f.params_count} 个流程参数`}>
            <Wrench size={10} /> {f.params_count}
          </span>
        )}
        <button
          className="tree-more"
          onClick={(e) => {
            e.stopPropagation();
            setMenuFlowId(menuOpen ? '' : f.id);
          }}
          title="更多操作"
        >
          <MoreHorizontal size={13} />
        </button>

        {menuOpen && (
          <div className="tree-menu" onClick={(e) => e.stopPropagation()}>
            <button onClick={() => { setMenuFlowId(''); onRunFlow?.(f.id); }}>
              <Play size={12} /> 运行
            </button>
            <button onClick={() => { setMenuFlowId(''); onOpenFlow?.(f.id); }}>
              <Edit3 size={12} /> 编辑蓝图 / 脚本
            </button>
            <button onClick={() => {
              setMenuFlowId('');
              const nextKind = f.kind === 'main' ? 'sub' : (f.kind === 'sub' ? 'tool' : 'main');
              onMoveFlow?.(f.id, { kind: nextKind });
            }}>
              <ArrowRightLeft size={12} /> 切换为「{f.kind === 'main' ? '子流程' : (f.kind === 'sub' ? '工具' : '主任务流')}」
            </button>
            <button onClick={() => {
              setMenuFlowId('');
              const folder = window.prompt('输入目标文件夹路径（留空放到项目根目录）：', f.folder || '');
              if (folder !== null) onMoveFlow?.(f.id, { folder: folder.trim() });
            }}>
              <Folder size={12} /> 移动文件夹…
            </button>
            <button onClick={() => { setMenuFlowId(''); onDuplicateFlow?.(f.id); }}>
              <Copy size={12} /> 复制任务流
            </button>
            <button onClick={() => { setMenuFlowId(''); onExportBundle?.({ flow_id: f.id, name: f.name }); }}>
              <Package size={12} /> 导出资源包
            </button>
            <button className="danger" onClick={() => { setMenuFlowId(''); onDeleteFlow?.(f.id, f.name); }}>
              <Trash2 size={12} /> 删除
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderProject = (proj) => {
    const ProjIcon = iconFor(proj.icon || 'gamepad-2');
    const pFlows = flowsByProject.get(proj.id) || [];
    const rootFlows = pFlows.filter((f) => !f.folder);
    const folderMap = new Map();
    for (const fn of proj.folders || []) {
      if (!q) folderMap.set(fn, []);
    }
    for (const f of pFlows) {
      if (!f.folder) continue;
      if (!folderMap.has(f.folder)) folderMap.set(f.folder, []);
      folderMap.get(f.folder).push(f);
    }
    const folders = [...folderMap.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'));
    const open = isExpanded(`p:${proj.id}`, proj.id === selectedProjectId || Boolean(q));

    return (
      <div key={proj.id} className={`tree-proj ${proj.id === selectedProjectId ? 'selected' : ''}`}>
        <div
          className="tree-proj-head"
          onClick={() => {
            onSelectProject(proj.id);
            toggle(`p:${proj.id}`);
          }}
        >
          <span className="tree-chev">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
          <span className="proj-dot" style={{ background: proj.color || '#7c5cff' }} />
          <ProjIcon size={14} className="tree-proj-icon" />
          <span className="tree-proj-name">{proj.name}</span>
          <span className="tree-count">{pFlows.length}</span>
          <div className="tree-proj-actions" onClick={(e) => e.stopPropagation()}>
            <button className="icon-btn micro" onClick={() => onCreateFlow({ project: proj.id, kind: 'main' })} title="在此项目新建任务流">
              <Plus size={12} />
            </button>
            <button className="icon-btn micro" onClick={() => handleAddFolder(proj)} title="新建文件夹">
              <FolderPlus size={12} />
            </button>
            <button className="icon-btn micro" onClick={() => onExportBundle?.({ project_id: proj.id, name: proj.name })} title="导出项目资源包">
              <Package size={12} />
            </button>
            <button className="icon-btn micro" onClick={() => onEditProject(proj)} title="编辑项目设置">
              <Edit3 size={12} />
            </button>
          </div>
        </div>

        {open && (
          <div className="tree-proj-body">
            {rootFlows.map(renderFlowItem)}
            {folders.map(([folderName, list]) => {
              const fKey = `f:${proj.id}:${folderName}`;
              const fOpen = isExpanded(fKey, true);
              return (
                <div key={folderName} className="tree-folder">
                  <div className="tree-folder-head" onClick={() => toggle(fKey)}>
                    <span className="tree-chev">{fOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
                    <Folder size={13} className="muted-icon" />
                    <span className="tree-folder-name">{folderName}</span>
                    <span className="tree-count">{list.length}</span>
                    <button
                      className="icon-btn micro tree-folder-add"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCreateFlow({ project: proj.id, folder: folderName, kind: 'sub' });
                      }}
                      title={`在「${folderName}」新建子流程`}
                    >
                      <Plus size={11} />
                    </button>
                  </div>
                  {fOpen && (
                    <div className="tree-folder-body">
                      {list.length === 0 ? (
                        <div className="tree-empty">空文件夹</div>
                      ) : list.map(renderFlowItem)}
                    </div>
                  )}
                </div>
              );
            })}
            {rootFlows.length === 0 && folders.length === 0 && (
              <div className="tree-empty">暂无任务流</div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="side-pane" onClick={() => menuFlowId && setMenuFlowId('')}>
      <div className="side-head">
        <span className="side-title">任务库</span>
        <div className="row gap-4">
          <button className="icon-btn tiny" onClick={onImportBundle} title="导入任务流资源包 (.meobundle.json)">
            <Upload size={14} />
          </button>
          <button className="icon-btn tiny" onClick={onOpenAIGenerator} title="AI 一键生成任务流">
            <Sparkles size={14} />
          </button>
          <button className="icon-btn tiny" onClick={onCreateProject} title="新建游戏 / 项目">
            <Plus size={14} />
          </button>
        </div>
      </div>

      <div className="side-search">
        <Search size={13} className="muted-icon" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索任务流 / 文件夹 / 标签…"
        />
      </div>

      <div className="side-scroll">
        <div className="tree-section-label">游戏与项目</div>
        {orderedProjects.regular.map(renderProject)}
        {orderedProjects.regular.length === 0 && (
          <div className="empty-hint">
            还没有游戏项目
            <button className="btn tiny primary mt-6" onClick={onCreateProject}>+ 新建项目</button>
          </div>
        )}

        <div className="tree-section-label mt-12">通用与工具</div>
        {orderedProjects.builtins.map(renderProject)}
      </div>
    </div>
  );
}
