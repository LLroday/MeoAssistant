import React, { useEffect, useRef, useState } from 'react';
import { MonitorCog, Plus, Sparkles, ChevronDown, ChevronRight } from 'lucide-react';
import Modal from '../common/Modal.jsx';
import { Select } from '../common/Select.jsx';
import { api } from '../../api.js';

export default function CreateFlowModal({
  open,
  initialProject = 'global',
  initialFolder = '',
  initialKind = 'main',
  initialRecipeId = '',
  projects = [],
  onClose,
  onSubmit,
}) {
  const [name, setName] = useState('');
  const [project, setProject] = useState(initialProject || 'global');
  const [folder, setFolder] = useState(initialFolder || '');
  const [kind, setKind] = useState(initialKind || 'main');
  const [flowMode, setFlowMode] = useState('blueprint');
  const [supportsChildSession, setSupportsChildSession] = useState(true);
  const [recipeId, setRecipeId] = useState('');
  const [recipes, setRecipes] = useState([]);
  const [specExpanded, setSpecExpanded] = useState(false);
  const [specGoal, setSpecGoal] = useState('');
  const [specRedlines, setSpecRedlines] = useState('');
  const [specSpeedFirst, setSpecSpeedFirst] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    api.docsRegistry().then((res) => {
      if (Array.isArray(res?.recipes)) setRecipes(res.recipes);
    }).catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setName(initialKind === 'main' ? '新建主任务流' : (initialKind === 'tool' ? '新建工具流程' : '新建子流程'));
    setProject(initialProject || 'global');
    setFolder(initialFolder || '');
    setKind(initialKind || 'main');
    setFlowMode('blueprint');
    setSupportsChildSession(true);
    setRecipeId(initialRecipeId || '');
    setSpecExpanded(false);
    setSpecGoal('');
    setSpecRedlines('');
    setSpecSpeedFirst(false);
    setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 30);
  }, [open, initialProject, initialFolder, initialKind, initialRecipeId]);

  const selectedRecipe = recipes.find((r) => r.id === recipeId) || null;

  const handleSelectRecipe = (nextId) => {
    setRecipeId(nextId);
    const rec = recipes.find((r) => r.id === nextId);
    if (rec) {
      setFlowMode(rec.mode === 'script' ? 'script' : 'blueprint');
      if (rec.template?.kind) setKind(rec.template.kind);
      if (!name || name.startsWith('新建') || name.startsWith('示例：')) {
        setName(rec.template?.name || rec.title);
      }
    }
  };

  if (!open) return null;

  const handleConfirm = async (e) => {
    e?.preventDefault?.();
    const clean = name.trim();
    if (!clean || submitting) return;
    setSubmitting(true);
    try {
      const hasSpec = Boolean(specGoal.trim() || specRedlines.trim() || specSpeedFirst);
      const spec = hasSpec ? {
        user_goal: specGoal.trim(),
        non_negotiables: specRedlines.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        priorities: specSpeedFirst ? ['accuracy', 'speed', 'stability'] : ['accuracy', 'stability'],
      } : undefined;
      await onSubmit?.({
        name: clean,
        project: project || 'global',
        folder: folder.trim(),
        kind,
        mode: flowMode,
        supports_child_session: supportsChildSession,
        ...(spec ? { spec } : {}),
        ...(recipeId ? { recipe_id: recipeId } : {}),
      });
      onClose?.();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      title="新建任务流"
      width={500}
      onClose={onClose}
      footer={(
        <div className="row gap-8">
          <button type="button" className="btn" onClick={onClose} disabled={submitting}>取消</button>
          <button type="button" className="btn primary" disabled={!name.trim() || submitting} onClick={handleConfirm}>
            <Plus size={14} /> {submitting ? '创建中…' : (recipeId ? '从配方模板创建' : '创建任务流')}
          </button>
        </div>
      )}
    >
      <form className="form-grid" onSubmit={handleConfirm}>
        <div className="field">
          <label className="row gap-6"><Sparkles size={13} /> 起步模板（可选 · 推荐新手套用经典配方）</label>
          <Select
            value={recipeId}
            onChange={(e) => handleSelectRecipe(e.target.value)}
            options={[
              { value: '', label: '空白任务流（从零搭建）' },
              ...recipes.map((r) => ({
                value: r.id,
                label: `[${r.mode === 'script' ? 'JS' : '蓝图'}] ${r.title}`,
              })),
            ]}
          />
          {selectedRecipe && (
            <div className="muted-sm mt-4" style={{ lineHeight: 1.45 }}>
              {selectedRecipe.summary}（适用：{selectedRecipe.when_to_use}）
            </div>
          )}
        </div>

        <div className="field">
          <label>任务流名称</label>
          <input
            ref={inputRef}
            className="input"
            value={name}
            placeholder="输入任务流名称…"
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="row gap-8">
          <div className="field flex-1">
            <label>所属项目</label>
            <Select
              value={project}
              onChange={(e) => setProject(e.target.value)}
              options={projects.map((p) => ({
                value: p.id,
                label: p.name,
                color: p.color || '#7c5cff',
                icon: p.icon || 'gamepad-2',
              }))}
            />
          </div>
          <div className="field flex-1">
            <label>任务流类型</label>
            <Select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="main">主任务流</option>
              <option value="sub">子流程</option>
              <option value="tool">工具</option>
            </Select>
          </div>
        </div>

        <div className="row gap-8">
          <div className="field flex-1">
            <label>编排模式</label>
            <Select value={flowMode} disabled={Boolean(recipeId)} onChange={(e) => setFlowMode(e.target.value)}>
              <option value="blueprint">可视化蓝图 (Blueprint)</option>
              <option value="script">MeoScript 代码脚本 (Script)</option>
            </Select>
          </div>
          <div className="field flex-1">
            <label>文件夹路径（可选）</label>
            <input
              className="input"
              value={folder}
              placeholder="如 日常 或 副本/自动"
              onChange={(e) => setFolder(e.target.value)}
            />
          </div>
        </div>

        <div className="cs-toggle-card">
          <label className="switch-inline" style={{ width: '100%', justifyContent: 'space-between' }}>
            <span className="row gap-6">
              <MonitorCog size={14} className="accent-icon" />
              <strong>支持 Windows 子会话后台运行</strong>
            </span>
            <input
              type="checkbox"
              checked={supportsChildSession}
              onChange={(e) => setSupportsChildSession(e.target.checked)}
            />
          </label>
          <div className="muted-sm mt-4" style={{ display: 'block', lineHeight: 1.5 }}>
            默认开启。开启后，该任务流及包含它的自动任务均可在启动时选择「子会话模式」，在独立虚拟桌面中实现真正的后台无感运行；本机模式默认使用前台点击穿透。
          </div>
        </div>

        <div className="cs-toggle-card">
          <button
            type="button"
            onClick={() => setSpecExpanded((v) => !v)}
            style={{
              width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, fontSize: 12.5,
            }}
          >
            <span className="row gap-6">
              {specExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <strong>需求契约（可选 · 跨 Agent 审查对齐依据）</strong>
            </span>
            <span className="muted-sm" style={{ fontSize: 11 }}>目标 / 红线 / 速度</span>
          </button>
          {specExpanded && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
              <textarea
                className="input"
                rows={2}
                value={specGoal}
                onChange={(e) => setSpecGoal(e.target.value)}
                placeholder="写清核心目标与业务策略，后续任何审查 Agent 都能核对是否写歪…"
              />
              <textarea
                className="input"
                rows={2}
                value={specRedlines}
                onChange={(e) => setSpecRedlines(e.target.value)}
                placeholder="绝对红线/禁区（每行一条，可选）"
              />
              <label className="switch-inline" style={{ width: '100%', justifyContent: 'space-between', fontSize: 12 }}>
                <span>将「运行速度 / 低耗时」列为核心优化目标</span>
                <input type="checkbox" checked={specSpeedFirst} onChange={(e) => setSpecSpeedFirst(e.target.checked)} />
              </label>
            </div>
          )}
        </div>
      </form>
    </Modal>
  );
}
