import React from 'react';
import {
  Save, LayoutGrid, CheckCircle2, AlertTriangle, Camera, Maximize2, X, Play, Loader2, Code2, GitBranch, MonitorCog,
} from 'lucide-react';
import { kindLabel } from '../../helpers.js';

export default function EditorToolbar({
  flow,
  openTabs,
  editorView, // 'canvas' | 'dsl'
  onChangeEditorView,
  dirty,
  saving,
  savedAt,
  validation,
  onSelectTab,
  onCloseTab,
  onSave,
  onAutoLayout,
  onValidate,
  onOpenScreenshot,
  onFitView,
  onRun,
  childSessionStatus = null,
}) {
  const errCount = validation?.errors?.length || 0;
  const warnCount = validation?.warnings?.length || 0;
  const isScript = flow?.mode === 'script';
  const supportsChild = flow?.supports_child_session !== false;
  const childOnline = Boolean(childSessionStatus?.connected || childSessionStatus?.agentConnected);

  return (
    <div className="editor-toolbar">
      <div className="tab-strip">
        {openTabs.map((t) => {
          const active = flow?.id === t.id;
          return (
            <div
              key={t.id}
              className={`flow-tab ${active ? 'active' : ''}`}
              onClick={() => onSelectTab(t.id)}
              title={t.name}
            >
              <span className={`kind-badge ${t.kind || 'sub'}`}>{kindLabel(t.kind)}</span>
              {t.mode === 'script' && <span className="kind-badge script">JS</span>}
              <span className="flow-tab-name">{t.name}</span>
              {active && dirty && <span className="dirty-dot" title="未保存更改" />}
              <button
                className="tab-close"
                onClick={(e) => { e.stopPropagation(); onCloseTab(t.id); }}
                title="关闭标签"
              >
                <X size={11} />
              </button>
            </div>
          );
        })}
      </div>

      <div className="editor-actions">
        {flow && !isScript && (
          <div className="sub-switch">
            <button
              className={`sub-switch-btn ${editorView === 'canvas' ? 'active' : ''}`}
              onClick={() => onChangeEditorView('canvas')}
              title="可视化蓝图画布"
            >
              <GitBranch size={11} /> 画布
            </button>
            <button
              className={`sub-switch-btn ${editorView === 'dsl' ? 'active' : ''}`}
              onClick={() => onChangeEditorView('dsl')}
              title="查看或编辑 FlowBuilder 蓝图代码"
            >
              <Code2 size={11} /> 代码
            </button>
          </div>
        )}
        {flow && isScript && <span className="kind-badge script">MeoScript 模式</span>}
        {flow?.readonly && <span className="kind-badge" title="该流程来自只读资源包模板，升级导入时可无损保留你的策略与参数配置">只读模板</span>}

        {savedAt && !dirty && <span className="saved-hint">已保存 {savedAt}</span>}
        <button className={`btn small ${dirty ? 'primary' : ''}`} disabled={!flow || saving} onClick={onSave} title="Ctrl+S 保存">
          {saving ? <Loader2 size={12} className="spin" /> : <Save size={12} />} 保存
        </button>
        {!isScript && editorView === 'canvas' && (
          <button className="btn small ghost" disabled={!flow} onClick={onAutoLayout} title="按执行层级自动整理节点位置">
            <LayoutGrid size={12} /> 整理
          </button>
        )}
        <button
          className={`btn small ghost ${errCount > 0 ? 'text-danger' : ''}`}
          disabled={!flow}
          onClick={onValidate}
          title="静态校验连线、表达式、代码语法与配置项"
        >
          {errCount > 0 ? <AlertTriangle size={12} /> : <CheckCircle2 size={12} />}
          校验{errCount > 0 ? ` (${errCount})` : warnCount > 0 ? ` (${warnCount})` : ''}
        </button>
        <button className="btn small ghost" disabled={!flow} onClick={onOpenScreenshot} title="截图并框选素材/坐标">
          <Camera size={12} /> 截图
        </button>
        {!isScript && editorView === 'canvas' && (
          <button className="icon-btn tiny" disabled={!flow} onClick={onFitView} title="适配画布视图">
            <Maximize2 size={13} />
          </button>
        )}
        {flow && (
          <>
            <button
              className="btn small accent"
              onClick={() => onRun(flow.id, { executionMode: 'local' })}
              title="在本机运行模式（默认前台点击穿透）下运行当前任务流"
            >
              <Play size={12} /> 本机运行
            </button>
            {supportsChild && (
              <button
                className="btn small"
                onClick={() => onRun(flow.id, { executionMode: 'child_session' })}
                title={childOnline ? '在 Windows 子会话内真后台无感运行当前任务流' : '在子会话模式下运行（未连接时将自动连接子会话）'}
              >
                <MonitorCog size={12} /> 子会话运行
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
