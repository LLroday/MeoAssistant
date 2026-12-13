import React, { memo } from 'react';
import { Handle, Position } from '@xyflow/react';
import { iconFor, pinColor, nodeSummary, nodeTitle, hasAnyExpr } from '../../helpers.js';

function PinRow({ pin, kind, side }) {
  const isExec = kind === 'exec';
  const handleStyle = {
    '--pin-color': isExec ? undefined : pinColor(pin.type),
  };
  return (
    <div className={`bp-pin-row ${side} ${isExec ? 'exec' : ''}`}>
      <Handle
        type={side === 'left' ? 'target' : 'source'}
        position={side === 'left' ? Position.Left : Position.Right}
        id={pin.id}
        className={`bp-handle ${isExec ? 'exec' : 'data'} ${side}`}
        style={handleStyle}
      />
      <span className="bp-pin-label" title={pin.description || pin.label}>{pin.label}</span>
      {!isExec && pin.type && pin.type !== 'any' && (
        <span className="bp-pin-type">{pin.type}</span>
      )}
    </div>
  );
}

function BlueprintNode({ data, selected }) {
  const meta = data.meta;
  if (!meta) {
    return (
      <div className={`bp-node ${selected ? 'selected' : ''}`} style={{ '--node-accent': '#64748b' }}>
        <div className="bp-accent-bar" />
        <div className="bp-head">
          <div className="bp-head-text">
            <div className="bp-title">未知节点</div>
            <div className="bp-type">{data.type}</div>
          </div>
        </div>
      </div>
    );
  }

  const Icon = iconFor(meta.icon);
  const accent = meta.color || '#7c5cff';
  const state = data._state || '';
  const stats = data._stats || null;
  const hasExpr = hasAnyExpr(data.values);
  const summary = nodeSummary({ data });
  const title = nodeTitle({ data });
  const avgMs = stats && stats.visits ? Math.round((stats.total_ms || 0) / stats.visits) : 0;

  return (
    <div className={`bp-node ${selected ? 'selected' : ''} ${state}`} style={{ '--node-accent': accent }}>
      <div className="bp-accent-bar" />
      <div className="bp-head">
        <div className="bp-head-icon"><Icon size={14} strokeWidth={2.2} /></div>
        <div className="bp-head-text">
          <div className="bp-title" title={title}>{title}</div>
          <div className="bp-type">{meta.category} · {meta.type}</div>
        </div>
        <div className="bp-badges">
          {hasExpr && <span className="fx-badge" title="包含动态表达式 (=...)">ƒx</span>}
          <span className={`bp-state-dot ${state}`} />
        </div>
      </div>

      <div className="bp-ports">
        <div className="bp-col left">
          {meta.execInput && <PinRow pin={{ id: 'in', label: '执行' }} kind="exec" side="left" />}
          {(meta.dataInputs || []).map((p) => (
            <PinRow key={p.id} pin={p} kind="data" side="left" />
          ))}
        </div>
        <div className="bp-col right">
          {(meta.execOutputs || []).map((p) => (
            <PinRow key={p.id} pin={p} kind="exec" side="right" />
          ))}
          {(meta.dataOutputs || []).map((p) => (
            <PinRow key={p.id} pin={p} kind="data" side="right" />
          ))}
        </div>
      </div>

      {(summary || (stats && stats.visits > 0)) && (
        <div className="bp-foot">
          {summary && <span className="bp-foot-summary" title={summary}>{summary}</span>}
          {stats && stats.visits > 0 && (
            <span className={`bp-stats-pill ${stats.errors > 0 ? 'has-err' : ''}`}>
              {stats.visits}次 · {avgMs}ms
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(BlueprintNode);
