import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, Play, Sliders, Loader2, Check, Workflow, RefreshCw } from 'lucide-react';
import { api } from '../../api.js';
import OptionForm, { resolveInitialOptionValues } from '../common/OptionForm.jsx';

/**
 * 1-click Quick Strategy Config modal opened directly from AutoTasks Overview.
 * Edits and auto-saves each flow's live default option_values (same single source of truth
 * as Run Console) — zero editor round-trip, zero duplicate override checkbox friction.
 */
export default function QuickAutoTaskConfigModal({
  task,
  taskMap,
  flowMap,
  flowDetailCache,
  flowLoadErrors,
  ensureFlowLoaded,
  onSaveFlowOptions,
  onRunTask,
  onOpenRouteStudio,
  onClose,
}) {
  // Recursively collect all enabled flow steps from this task (and any child sub-AutoTasks)
  const flowEntries = useMemo(() => {
    if (!task) return [];
    const seenFlowIds = new Set();
    const out = [];
    const visit = (t, visitedTasks = new Set()) => {
      if (!t || visitedTasks.has(t.id)) return;
      visitedTasks.add(t.id);
      for (const s of t.steps || []) {
        if (s.enabled === false) continue;
        if (s.type === 'flow' && s.flow_id && !seenFlowIds.has(s.flow_id)) {
          seenFlowIds.add(s.flow_id);
          const meta = flowMap.get(s.flow_id);
          out.push({
            flowId: s.flow_id,
            label: s.label || meta?.name || s.flow_name || s.flow_id,
            fullName: meta?.name || s.flow_name || s.flow_id,
            project: meta?.project || s.project || t.project || '',
            usesCustomOverride: s.use_custom_options === true,
          });
        } else if (s.type === 'auto_task' && s.auto_task_id) {
          const sub = taskMap.get(s.auto_task_id);
          if (sub) visit(sub, visitedTasks);
        }
      }
    };
    visit(task);
    return out;
  }, [task, taskMap, flowMap]);

  const [activeFlowId, setActiveFlowId] = useState(() => flowEntries[0]?.flowId || '');
  const [localValuesMap, setLocalValuesMap] = useState({});
  const [saveState, setSaveState] = useState(''); // '' | 'saving' | 'saved' | 'error'
  const saveTimerRef = useRef(null);

  useEffect(() => {
    if (!flowEntries.length) return;
    if (!flowEntries.some((e) => e.flowId === activeFlowId)) {
      setActiveFlowId(flowEntries[0].flowId);
    }
    for (const e of flowEntries) {
      void ensureFlowLoaded(e.flowId);
    }
  }, [flowEntries, activeFlowId, ensureFlowLoaded]);

  useEffect(() => () => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
  }, []);

  if (!task) return null;

  const activeEntry = flowEntries.find((e) => e.flowId === activeFlowId) || flowEntries[0] || null;
  const fullFlow = activeEntry ? flowDetailCache[activeEntry.flowId] : null;
  const loadErr = activeEntry ? flowLoadErrors[activeEntry.flowId] : '';
  const currentValues = activeEntry
    ? (localValuesMap[activeEntry.flowId] || (fullFlow ? resolveInitialOptionValues(fullFlow) : {}))
    : {};

  const handleChangeOptions = (flowId, nextVals) => {
    setLocalValuesMap((prev) => ({ ...prev, [flowId]: nextVals }));
    setSaveState('saving');
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(async () => {
      try {
        await onSaveFlowOptions(flowId, nextVals);
        setSaveState('saved');
      } catch {
        setSaveState('error');
      }
    }, 350);
  };

  const handleRunNow = async (e) => {
    if (saveTimerRef.current && activeEntry && localValuesMap[activeEntry.flowId]) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      await onSaveFlowOptions(activeEntry.flowId, localValuesMap[activeEntry.flowId]).catch(() => {});
    }
    onClose?.();
    onRunTask?.(task, e);
  };

  // Optional catalog bar support for flows with static product CSV catalog
  const hasCatalog = Boolean(
    fullFlow && (fullFlow.options || []).some((o) => o && o.type === 'strategy_list' && o.buildingType),
  );
  const catalogBar = hasCatalog ? {
    configuredPath: fullFlow?.param_values?.catalog_csv_path || 'ap_products_catalog.csv',
    onOpen: (p) => api.openApCatalog(p ? { products_path: p } : {}).catch(() => {}),
    onSync: async (p) => {
      await api.syncApCatalog(p ? { products_path: p } : {}).catch(() => {});
      await ensureFlowLoaded(fullFlow.id, true);
    },
    onSavePath: async (p) => {
      await api.saveParamValues(fullFlow.id, { ...(fullFlow.param_values || {}), catalog_csv_path: p }).catch(() => {});
      await ensureFlowLoaded(fullFlow.id, true);
    },
  } : null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal xl at-quick-cfg-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-icon"><Sliders size={16} /></div>
          <div className="modal-head-text">
            <div className="modal-title">快捷运行策略 · {task.name}</div>
            <div className="modal-sub">
              直接修改并自动保存任务流最新策略（与运行台实时同步，改完即可直接运行）
            </div>
          </div>
          {saveState === 'saving' && <span className="at-meta-chip"><Loader2 size={11} className="spin" /> 保存中…</span>}
          {saveState === 'saved' && <span className="at-meta-chip status-success"><Check size={11} /> 已自动保存</span>}
          {saveState === 'error' && <span className="at-meta-chip status-error">保存失败</span>}
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <X size={16} />
          </button>
        </div>

        {flowEntries.length > 1 && (
          <div className="at-quick-cfg-tabs">
            {flowEntries.map((entry, idx) => (
              <button
                key={entry.flowId}
                type="button"
                className={`at-quick-cfg-tab ${entry.flowId === activeEntry?.flowId ? 'active' : ''}`}
                onClick={() => setActiveFlowId(entry.flowId)}
              >
                <span className="at-step-index">#{idx + 1}</span>
                <span>{entry.label}</span>
              </button>
            ))}
          </div>
        )}

        <div className="modal-body">
          {!activeEntry ? (
            <div className="at-list-empty">
              <Workflow size={24} className="muted-icon" />
              <div className="at-list-empty-title">该自动任务暂未关联任务流步骤</div>
            </div>
          ) : loadErr ? (
            <div className="row gap-8 p-8">
              <span className="text-danger">加载配置失败：{loadErr}</span>
              <button type="button" className="btn tiny" onClick={() => ensureFlowLoaded(activeEntry.flowId, true)}>
                <RefreshCw size={11} /> 重试
              </button>
            </div>
          ) : !fullFlow ? (
            <div className="at-list-empty">
              <Loader2 size={20} className="spin muted-icon" />
              <div className="muted-sm">正在加载「{activeEntry.fullName}」配置项…</div>
            </div>
          ) : (fullFlow.options || []).length === 0 ? (
            <div className="at-list-empty">
              <div className="muted-sm">「{fullFlow.name}」无需额外运行策略配置，直接运行即可。</div>
            </div>
          ) : (
            <>
              {activeEntry.usesCustomOverride && (
                <div className="alert warn mb-10">
                  提示：该步骤在自动任务编辑器中开启了「独立覆写」，此处修改的是任务流通用策略；如需修改独立覆写请点任务卡片的「编辑」。
                </div>
              )}
              <OptionForm
                options={fullFlow.options || []}
                presets={fullFlow.option_presets || []}
                values={currentValues}
                projectId={fullFlow.project || activeEntry.project || ''}
                onOpenRouteStudio={onOpenRouteStudio}
                catalogBar={catalogBar}
                title={fullFlow.name}
                onChange={(vals) => handleChangeOptions(fullFlow.id, vals)}
              />
            </>
          )}
        </div>

        <div className="modal-foot">
          <span className="foot-left">
            修改实时自动保存，无需重复点「编辑 → 自定义覆写 → 保存」
          </span>
          <button type="button" className="btn small" onClick={onClose}>完成关闭</button>
          <button type="button" className="btn small primary" onClick={handleRunNow}>
            <Play size={13} /> 立即运行
          </button>
        </div>
      </div>
    </div>
  );
}
