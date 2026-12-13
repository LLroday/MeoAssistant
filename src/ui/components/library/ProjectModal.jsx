import React, { useState } from 'react';
import { FolderKanban, Trash2 } from 'lucide-react';
import Modal from '../common/Modal.jsx';
import { Select, WindowSelectInput } from '../common/Select.jsx';

const COLORS = ['#7c5cff', '#22d3ee', '#3b82f6', '#22c55e', '#f59e0b', '#ec4899', '#ef4444', '#94a3b8'];
const ICONS = [
  { id: 'gamepad-2', label: '游戏手柄' },
  { id: 'app-window', label: '桌面应用' },
  { id: 'zap', label: '高速战斗' },
  { id: 'sparkles', label: '策略/养成' },
  { id: 'globe', label: '通用' },
  { id: 'wrench', label: '工具' },
];

export default function ProjectModal({ project, windows = [], onClose, onSave, onDelete }) {
  const isEdit = Boolean(project?.id);
  const isBuiltin = project?.id === 'global' || project?.id === 'tools';
  const [name, setName] = useState(project?.name || '');
  const [kind, setKind] = useState(project?.kind || 'game');
  const [description, setDescription] = useState(project?.description || '');
  const [windowTitle, setWindowTitle] = useState(project?.window_title || '');
  const [icon, setIcon] = useState(project?.icon || 'gamepad-2');
  const [color, setColor] = useState(project?.color || '#7c5cff');
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (!name.trim()) return;
    setSaving(true);
    try {
      await onSave({
        name: name.trim(),
        kind,
        description: description.trim(),
        window_title: windowTitle.trim(),
        icon,
        color,
      });
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!isEdit || isBuiltin) return;
    if (!window.confirm(`确定删除项目「${project.name}」？该项目下的所有任务流会自动安全转移到「全局通用」。`)) return;
    setSaving(true);
    try {
      await onDelete?.(project.id, 'global');
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={isEdit ? `编辑项目：${project.name}` : '新建游戏 / 项目'}
      subtitle="按游戏或应用归类任务流，并可设置默认窗口标题"
      icon={<FolderKanban size={18} />}
      onClose={onClose}
      footer={(
        <>
          <div className="foot-left">
            {isEdit && !isBuiltin && (
              <button className="btn danger ghost" disabled={saving} onClick={handleDelete}>
                <Trash2 size={13} /> 删除项目
              </button>
            )}
          </div>
          <button className="btn ghost" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={saving || !name.trim()} onClick={submit}>
            {isEdit ? '保存修改' : '创建项目'}
          </button>
        </>
      )}
    >
      <div className="form-grid">
        <div className="field">
          <label>项目名称</label>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="例如 原神 / Switching Heroes" autoFocus />
        </div>

        {!isBuiltin && (
          <div className="field">
            <label>项目类型</label>
            <Select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="game">游戏 (Game)</option>
              <option value="app">桌面应用 (App)</option>
            </Select>
          </div>
        )}

        <div className="field">
          <label>默认目标窗口标题（可选）</label>
          <WindowSelectInput
            value={windowTitle}
            options={windows}
            onChange={(e) => setWindowTitle(e.target.value)}
            placeholder="新建该项目的任务流时自动填充此窗口标题"
          />
        </div>

        <div className="field">
          <label>说明</label>
          <textarea className="textarea" rows={2} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="简述该游戏项目的用途…" />
        </div>

        <div className="row gap-12">
          <div className="field flex-1">
            <label>图标</label>
            <Select
              value={icon}
              onChange={(e) => setIcon(e.target.value)}
              options={ICONS.map((ic) => ({ value: ic.id, label: ic.label, icon: ic.id }))}
            />
          </div>
          <div className="field flex-1">
            <label>标识色</label>
            <div className="swatch-row">
              {COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`swatch ${color === c ? 'active' : ''}`}
                  style={{ background: c }}
                  onClick={() => setColor(c)}
                />
              ))}
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}
