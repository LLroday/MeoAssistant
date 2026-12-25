import React from 'react';
import { Sliders, Box } from 'lucide-react';
import NodeInspector from './NodeInspector.jsx';
import FlowInspector from './FlowInspector.jsx';

export default function Inspector({
  tab,
  onChangeTab,
  selectedNode,
  flow,
  edges,
  projects,
  flows,
  windows,
  assets,
  providers,
  validation,
  onUpdateNode,
  onDeleteNode,
  onUpdateFlow,
  onRefreshWindows,
  onRestoredFlow,
  prepareRestore,
  onFocusNode,
  onPickRegion,
  onOpenKnowledge,
  toast,
}) {
  return (
    <aside className="inspector">
      <div className="insp-tabs">
        <button className={`insp-tab ${tab === 'node' ? 'active' : ''}`} onClick={() => onChangeTab('node')}>
          <Box size={13} /> 节点属性
        </button>
        <button className={`insp-tab ${tab === 'flow' ? 'active' : ''}`} onClick={() => onChangeTab('flow')}>
          <Sliders size={13} /> 流程配置
        </button>
      </div>

      {tab === 'node' ? (
        <NodeInspector
          node={selectedNode}
          flow={flow}
          edges={edges}
          flows={flows}
          assets={assets}
          providers={providers}
          onUpdateNode={onUpdateNode}
          onDeleteNode={onDeleteNode}
          onPickRegion={onPickRegion}
        />
      ) : (
        <FlowInspector
          flow={flow}
          projects={projects}
          flows={flows}
          windows={windows}
          assets={assets}
          validation={validation}
          onUpdateFlow={onUpdateFlow}
          onRefreshWindows={onRefreshWindows}
          onRestoredFlow={onRestoredFlow}
          prepareRestore={prepareRestore}
          onFocusNode={onFocusNode}
          onPickRegion={onPickRegion}
          onOpenKnowledge={onOpenKnowledge}
          toast={toast}
        />
      )}
    </aside>
  );
}
