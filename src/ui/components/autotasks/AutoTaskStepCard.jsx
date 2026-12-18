import React, { useEffect, useRef, useState } from 'react';
import {
  Trash2, Copy, ArrowUp, ArrowDown, GripVertical, Sliders,
  ChevronDown, ChevronRight, Loader2, RefreshCw, MonitorCog, CheckCircle2, Check,
} from 'lucide-react';
import { Select } from '../common/Select.jsx';
import OptionForm, { resolveInitialOptionValues } from '../common/OptionForm.jsx';
import { statusBadgeMeta } from './autoTaskHelpers.js';

export default function AutoTaskStepCard({
  step,
  idx,
  totalSteps,
  draftPlan,
  flowMeta,
  projMeta,
  subTaskMeta,
  fullFlow,
  loadErr,
  isOpen,
  liveStep,
  isOver,
  dragIdx,
  otherAutoTasks,
  taskMap,
  setDragIdx,
  setDragOverIdx,
  reorderStep,
  updateStep,
  toggleStepExpand,
  moveStep,
  duplicateStep,
  removeStep,
  ensureFlowLoaded,
  onSaveFlowOptions = null,
  isCompletedToday = false,
  onOpenRouteStudio = null,
}) {
  const useCustom = step.use_custom_options !== false;
  const [sharedDraft, setSharedDraft] = useState(null);
  const [sharedSaveState, setSharedSaveState] = useState('');
  const saveTimerRef = useRef(null);

  useEffect(() => {
    setSharedDraft(null);
  }, [fullFlow?.id, fullFlow?.updated_at]);

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  }, []);

  const sharedBaseOptions = fullFlow ? resolveInitialOptionValues(fullFlow) : {};
  const resolvedOptions = useCustom
    ? (fullFlow ? { ...sharedBaseOptions, ...(step.options || {}) } : (step.options || {}))
    : (sharedDraft || sharedBaseOptions);

  const effStepMode = draftPlan?.stepModes?.[idx] || 'local';
  const isInvalid = flowMeta?.supports_child_session === false && effStepMode === 'child_session';

  const handleSharedOptionsChange = (nextVals) => {
    setSharedDraft(nextVals);
    if (!fullFlow?.id || !onSaveFlowOptions) return;
    setSharedSaveState('saving');
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(async () => {
      try {
        await onSaveFlowOptions(fullFlow.id, nextVals);
        setSharedSaveState('saved');
      } catch {
        setSharedSaveState('error');
      }
    }, 350);
  };

  return (
    <div
      className={`at-step-card ${step.enabled === false ? 'disabled' : ''} ${isCompletedToday ? 'is-done-today' : ''} ${liveStep?.status === 'running' ? 'is-running' : ''} ${isOver ? 'drag-over' : ''}`}
      onDragOver={(e) => {
        // Only intercept when a step card itself is being dragged — NEVER hijack inner PriorityList / PlanList drags!
        if (dragIdx === null) return;
        e.preventDefault();
        if (dragIdx !== idx) setDragOverIdx(idx);
      }}
      onDrop={(e) => {
        if (dragIdx === null) return;
        e.preventDefault();
        if (dragIdx !== idx) reorderStep(dragIdx, idx);
        setDragIdx(null);
        setDragOverIdx(null);
      }}
    >
      {/* Only the step header row is draggable — keeps the expanded config drawer 100% drag-free for inner sortable lists */}
      <div
        className="at-step-main"
        draggable
        onDragStart={(e) => {
          if (e.target?.closest?.('input, button, select, textarea')) {
            e.preventDefault();
            return;
          }
          setDragIdx(idx);
          e.dataTransfer.effectAllowed = 'move';
          try { e.dataTransfer.setData('text/plain', `step:${idx}`); } catch { /* ignore */ }
        }}
        onDragEnd={() => { setDragIdx(null); setDragOverIdx(null); }}
      >
        <div className="at-step-left">
          <span className="at-drag-grip" title="按住上下拖动调整步骤顺序"><GripVertical size={14} /></span>
          <span className="at-step-index">#{idx + 1}</span>
          <input
            type="checkbox"
            checked={step.enabled !== false}
            onChange={(e) => updateStep(step.id, { enabled: e.target.checked })}
            title="勾选启用该步骤，取消勾选则运行时自动跳过"
          />
          {step.type === 'flow' && (
            <div className="at-step-identity">
              <span className="at-step-type-pill flow">任务流</span>
              {projMeta && (
                <span className="at-proj-chip">
                  <span className="at-color-dot" style={{ background: projMeta.color || '#6d4aff' }} />
                  {projMeta.name}
                </span>
              )}
              <strong className="at-step-name">{flowMeta?.name || step.flow_name || step.flow_id || '未选择任务流'}</strong>
              <span
                className={`at-meta-chip ${isInvalid ? 'status-error' : (effStepMode === 'child_session' ? 'cs-active' : '')}`}
                title={isInvalid ? '该任务流不支持子会话，请将此步骤运行环境改为「本机运行」' : `此步骤实际运行环境：${effStepMode === 'child_session' ? 'Windows 子会话' : '本机主桌面'}`}
              >
                <MonitorCog size={10} /> {isInvalid ? '不支持子会话' : (effStepMode === 'child_session' ? '子会话' : '本机')}
              </span>
              {isCompletedToday && (
                <span className="at-meta-chip status-success" title="今日周期已完成，下次续跑将自动跳过此步">
                  <CheckCircle2 size={10} /> 今日已完成
                </span>
              )}
              {useCustom ? (
                <span className="at-custom-opt-badge">
                  <Sliders size={10} /> 独立覆写
                </span>
              ) : (
                <span className="at-inherit-opt-badge" title="与运行台策略双向同步，修改即生效">
                  同步运行台策略
                </span>
              )}
            </div>
          )}
          {step.type === 'auto_task' && (
            <div className="at-step-identity">
              <span className="at-step-type-pill autotask">子自动任务</span>
              <Select
                className="tiny"
                style={{ minWidth: 220 }}
                value={step.auto_task_id || ''}
                onChange={(e) => {
                  const t = taskMap.get(e.target.value);
                  updateStep(step.id, { auto_task_id: e.target.value, auto_task_name: t?.name || '' });
                }}
                options={otherAutoTasks.map((t) => ({
                  value: t.id,
                  label: `${t.kind === 'sub' ? '[子] ' : ''}${t.name} (${t.steps?.length || 0}步)`,
                }))}
                placeholder="选择要调用的自动任务…"
              />
              {subTaskMeta && <span className="muted-sm">共 {subTaskMeta.steps?.length || 0} 步</span>}
            </div>
          )}
          {step.type === 'delay' && (
            <div className="at-step-identity">
              <span className="at-step-type-pill delay">等待间隔</span>
              <span className="muted-sm">暂停等待</span>
              <input
                type="number"
                className="input at-num-input tiny"
                min={1}
                max={86400}
                value={step.delay_seconds || 30}
                onChange={(e) => updateStep(step.id, { delay_seconds: Math.max(1, Number(e.target.value) || 1) })}
              />
              <span className="muted-sm">秒后继续下一步</span>
            </div>
          )}
        </div>

        <div className="at-step-actions">
          {liveStep && (
            <span className={`at-meta-chip status-${statusBadgeMeta(liveStep.status).cls}`}>
              {statusBadgeMeta(liveStep.status).label}
            </span>
          )}
          {step.type === 'flow' ? (
            <button
              type="button"
              className={`btn tiny ${isOpen ? 'accent' : ''}`}
              onClick={() => toggleStepExpand(step)}
            >
              <Sliders size={11} />
              {isOpen ? '收起策略' : '运行策略'}
              {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            </button>
          ) : (
            <button
              type="button"
              className={`btn tiny ${isOpen ? 'accent' : 'ghost'}`}
              onClick={() => toggleStepExpand(step)}
            >
              选项 {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            </button>
          )}
          <button type="button" className="icon-btn tiny" disabled={idx === 0} onClick={() => moveStep(idx, -1)} title="上移">
            <ArrowUp size={12} />
          </button>
          <button type="button" className="icon-btn tiny" disabled={idx === totalSteps - 1} onClick={() => moveStep(idx, 1)} title="下移">
            <ArrowDown size={12} />
          </button>
          <button type="button" className="icon-btn tiny" onClick={() => duplicateStep(idx)} title="复制此步骤">
            <Copy size={12} />
          </button>
          <button type="button" className="icon-btn tiny danger" onClick={() => removeStep(step.id)} title="删除此步骤">
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      <div className="at-step-subbar">
        <div className="row gap-10 wrap">
          {step.type !== 'delay' && (
            <label className="at-inline-field">
              <span>运行环境</span>
              <select
                value={step.execution_mode || 'inherit'}
                onChange={(e) => updateStep(step.id, { execution_mode: e.target.value })}
                title="支持同队列内不同步骤混合使用本机与子会话"
              >
                <option value="inherit">跟随自动任务</option>
                {step.type === 'flow' && <option value="flow">跟随任务流自身配置</option>}
                <option value="local">本机主桌面</option>
                <option
                  value="child_session"
                  disabled={step.type === 'flow' && flowMeta?.supports_child_session === false}
                >
                  {step.type === 'flow' && flowMeta?.supports_child_session === false ? '子会话（此流程不支持）' : 'Windows 子会话'}
                </option>
              </select>
            </label>
          )}
          <label className="at-inline-field">
            <span>失败策略</span>
            <select
              value={step.on_error || 'continue'}
              onChange={(e) => updateStep(step.id, { on_error: e.target.value })}
            >
              <option value="continue">失败继续下一步</option>
              <option value="stop">失败终止整个队列</option>
              <option value="retry">失败自动重试</option>
            </select>
          </label>
          {step.on_error === 'retry' && (
            <label className="at-inline-field">
              <span>重试</span>
              <input
                type="number"
                min={1}
                max={5}
                value={step.retry_count || 1}
                onChange={(e) => updateStep(step.id, { retry_count: Math.max(1, Math.min(5, Number(e.target.value) || 1)) })}
              />
              <span>次</span>
            </label>
          )}
          {step.type !== 'delay' && (
            <label className="at-inline-field">
              <span>连续执行</span>
              <input
                type="number"
                min={1}
                max={99}
                value={step.repeat_count || 1}
                onChange={(e) => updateStep(step.id, { repeat_count: Math.max(1, Math.min(99, Number(e.target.value) || 1)) })}
              />
              <span>次</span>
            </label>
          )}
        </div>
      </div>

      {isOpen && (
        <div className="at-step-config-drawer">
          <div className="at-drawer-timing-row">
            <label className="at-inline-field">
              <span>步骤备注</span>
              <input
                type="text"
                className="input"
                style={{ width: 220, height: 26 }}
                placeholder="可选备注…"
                value={step.label || ''}
                onChange={(e) => updateStep(step.id, { label: e.target.value })}
              />
            </label>
            <label className="at-inline-field">
              <span>前置等待(秒)</span>
              <input
                type="number"
                min={0}
                max={3600}
                value={step.delay_before_sec || 0}
                onChange={(e) => updateStep(step.id, { delay_before_sec: Math.max(0, Number(e.target.value) || 0) })}
              />
            </label>
            <label className="at-inline-field">
              <span>后置等待(秒)</span>
              <input
                type="number"
                min={0}
                max={3600}
                value={step.delay_after_sec || 0}
                onChange={(e) => updateStep(step.id, { delay_after_sec: Math.max(0, Number(e.target.value) || 0) })}
              />
            </label>
            {step.type === 'flow' && (
              <label className="at-inline-field">
                <span>底层通道</span>
                <select
                  value={step.input_mode || ''}
                  onChange={(e) => updateStep(step.id, { input_mode: e.target.value })}
                >
                  <option value="">跟随流程（推荐）</option>
                  <option value="foreground">前台点击穿透</option>
                  <option value="background_msg">传统后台消息</option>
                  <option value="cdp">浏览器 CDP</option>
                </select>
              </label>
            )}
          </div>

          {step.type === 'flow' && (
            <div className="at-step-options-box">
              <div className="at-step-opt-modebar">
                <div className="at-seg">
                  <button
                    type="button"
                    className={`at-seg-btn ${!useCustom ? 'active' : ''}`}
                    onClick={() => updateStep(step.id, { use_custom_options: false })}
                    title="直接编辑任务流共享策略，自动保存并与运行台实时同步"
                  >
                    同步运行台策略（推荐 · 直改即生效）
                  </button>
                  <button
                    type="button"
                    className={`at-seg-btn ${useCustom ? 'active' : ''}`}
                    onClick={() => {
                      const baseVals = fullFlow ? resolveInitialOptionValues(fullFlow) : {};
                      updateStep(step.id, {
                        use_custom_options: true,
                        options: Object.keys(step.options || {}).length === 0 ? baseVals : (step.options || {}),
                      });
                    }}
                    title="仅在本自动任务里使用一份独立副本，不影响运行台默认配置"
                  >
                    仅本任务独立覆写
                  </button>
                </div>

                <div className="row gap-6">
                  {!useCustom && sharedSaveState === 'saving' && (
                    <span className="at-meta-chip"><Loader2 size={10} className="spin" /> 同步保存中…</span>
                  )}
                  {!useCustom && sharedSaveState === 'saved' && (
                    <span className="at-meta-chip status-success"><Check size={10} /> 已同步保存</span>
                  )}
                  {useCustom && fullFlow && (
                    <button
                      type="button"
                      className="btn tiny ghost"
                      onClick={() => updateStep(step.id, { options: resolveInitialOptionValues(fullFlow) })}
                    >
                      <RefreshCw size={11} /> 重置为运行台默认
                    </button>
                  )}
                </div>
              </div>

              {loadErr ? (
                <div className="row gap-8 p-8">
                  <span className="text-danger text-sm">加载失败：{loadErr}</span>
                  <button type="button" className="btn tiny" onClick={() => ensureFlowLoaded(step.flow_id, true)}>
                    <RefreshCw size={11} /> 重试加载
                  </button>
                </div>
              ) : !fullFlow ? (
                <div className="muted-sm p-8"><Loader2 size={13} className="spin" /> 正在加载任务流配置项结构…</div>
              ) : (fullFlow.options || []).length === 0 ? (
                <div className="muted-sm p-8">该任务流暂未定义可配置的运行策略项。</div>
              ) : (
                <OptionForm
                  options={fullFlow.options || []}
                  presets={fullFlow.option_presets || []}
                  values={resolvedOptions}
                  projectId={fullFlow.project || step.project || ''}
                  onOpenRouteStudio={onOpenRouteStudio}
                  compact
                  title={useCustom ? `步骤 #${idx + 1} 独立覆写：${fullFlow.name}` : `实时共享策略：${fullFlow.name}`}
                  onChange={(vals) => {
                    if (useCustom) {
                      updateStep(step.id, { use_custom_options: true, options: vals });
                    } else {
                      handleSharedOptionsChange(vals);
                    }
                  }}
                />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
