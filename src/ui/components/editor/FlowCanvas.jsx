import React, { useCallback, useMemo } from 'react';
import {
  ReactFlow, ReactFlowProvider, Background, BackgroundVariant, Controls, MiniMap, MarkerType, useReactFlow,
} from '@xyflow/react';
import BlueprintNode from './BlueprintNode.jsx';
import { edgePinType, pinColor } from '../../helpers.js';

const nodeTypes = { blueprint: BlueprintNode };

function FlowCanvasInner({
  nodes, edges, nodesMap, metaMap, nodeStates, runStats, activeEdgeId, theme,
  onNodesChange, onEdgesChange, onConnect, onSelectionChange, onDropNode, onDropSubflow,
  onInit, isValidConnection, onEdgeClick, onPaneClick,
}) {
  const rf = useReactFlow();

  const displayNodes = useMemo(
    () => nodes.map((n) => ({
      ...n,
      data: {
        ...n.data,
        _state: nodeStates[n.id] || '',
        _stats: runStats?.nodes?.[n.id] || null,
      },
    })),
    [nodes, nodeStates, runStats],
  );

  const displayEdges = useMemo(() => edges.map((e) => {
    const pin = edgePinType(e, nodesMap, metaMap);
    const color = pin.kind === 'exec' ? '#64748b' : pinColor(pin.type);
    const edgeKey = `${e.source}-${e.sourceHandle}-${e.target}`;
    const isActive = e.id === activeEdgeId || edgeKey === activeEdgeId;
    return {
      ...e,
      animated: isActive,
      style: {
        stroke: isActive ? '#22d3ee' : color,
        strokeWidth: isActive ? 2.8 : (pin.kind === 'exec' ? 2.1 : 2.1),
        opacity: 0.92,
      },
      markerEnd: pin.kind === 'data'
        ? { type: MarkerType.ArrowClosed, color: isActive ? '#22d3ee' : color, width: 13, height: 13 }
        : undefined,
    };
  }), [edges, nodesMap, metaMap, activeEdgeId]);

  const handleDrop = useCallback((event) => {
    event.preventDefault();
    const pos = rf.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const dropPos = { x: Math.round(pos.x - 115), y: Math.round(pos.y - 30) };

    const subRaw = event.dataTransfer.getData('application/meo-assistant-subflow');
    if (subRaw) {
      try {
        const sub = JSON.parse(subRaw);
        if (sub?.id) {
          onDropSubflow?.(sub, dropPos);
          return;
        }
      } catch { /* ignore */ }
    }

    const type = event.dataTransfer.getData('application/meo-assistant-node');
    if (type) {
      onDropNode?.(type, dropPos);
    }
  }, [rf, onDropNode, onDropSubflow]);

  const handleDragOver = useCallback((event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  const isDark = theme === 'dark';

  return (
    <div
      className="canvas-wrap"
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragEnter={handleDragOver}
    >
      <ReactFlow
        nodes={displayNodes}
        edges={displayEdges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onSelectionChange={onSelectionChange}
        onInit={onInit}
        onEdgeClick={onEdgeClick}
        onPaneClick={onPaneClick}
        isValidConnection={isValidConnection}
        deleteKeyCode={null}
        multiSelectionKeyCode={['Control', 'Meta']}
        snapToGrid
        snapGrid={[10, 10]}
        minZoom={0.15}
        maxZoom={1.75}
        fitView
        fitViewOptions={{ padding: 0.22 }}
        proOptions={{ hideAttribution: true }}
        defaultEdgeOptions={{ type: 'bezier' }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1.25}
          color={isDark ? '#2b3347' : '#cbd5e1'}
        />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeStrokeWidth={2}
          maskColor={isDark ? 'rgba(14, 16, 22, 0.72)' : 'rgba(241, 245, 249, 0.72)'}
          nodeColor={(n) => n.data?.meta?.color || '#7c5cff'}
        />
      </ReactFlow>
    </div>
  );
}

export default function FlowCanvas(props) {
  return (
    <ReactFlowProvider>
      <FlowCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
