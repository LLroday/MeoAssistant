import React, { memo } from 'react';
import { Handle, Position, EdgeLabelRenderer, useNodesStore } from '@xyflow/react';
import { Zap, CornerUpLeft, AlertTriangle, CheckCircle2, Layers } from 'lucide-react';
import { computeBubbleMetrics, computeNeuralRadialLayout } from './uiGraphLayout.mjs';

export { computeBubbleMetrics, computeNeuralRadialLayout };

export const NEURAL_LAYER_META = {
  base: { label: '主场景', color: '#06b6d4', glow: 'rgba(6, 182, 212, 0.42)', grad: 'radial-gradient(circle at 32% 28%, #67e8f9 0%, #0891b2 55%, #164e63 100%)' },
  screen: { label: '界面', color: '#7c5cff', glow: 'rgba(124, 92, 255, 0.40)', grad: 'radial-gradient(circle at 32% 28%, #c4b5fd 0%, #7c5cff 55%, #3b1d8f 100%)' },
  subscreen: { label: '子页', color: '#6366f1', glow: 'rgba(99, 102, 241, 0.38)', grad: 'radial-gradient(circle at 32% 28%, #a5b4fc 0%, #4f46e5 55%, #1e1b4b 100%)' },
  modal: { label: '弹窗', color: '#f59e0b', glow: 'rgba(245, 158, 11, 0.42)', grad: 'radial-gradient(circle at 32% 28%, #fde68a 0%, #d97706 55%, #78350f 100%)' },
  transient: { label: '过场', color: '#94a3b8', glow: 'rgba(148, 163, 184, 0.34)', grad: 'radial-gradient(circle at 32% 28%, #e2e8f0 0%, #64748b 55%, #1e293b 100%)' },
};

/**
 * Pseudo-3D Glass Bubble Node for the Neural UI Routing Graph.
 */
export const BubbleNode = memo(function BubbleNode({ data, selected }) {
  const sc = data.screen;
  const meta = NEURAL_LAYER_META[sc.layer] || NEURAL_LAYER_META.screen;
  const size = data.sphereSize || 86;
  const nodeWidth = data.nodeWidth || (size + 40);
  const showThumbs = data.showThumbs !== false;
  const health = data.health;
  const onPath = Boolean(data.onPath);
  const focusState = data.focusState || 'normal'; // 'normal' | 'active' | 'neighbor' | 'dimmed'
  const globalShortcuts = data.globalShortcuts || [];

  const ringColor = onPath
    ? '#22c55e'
    : (health?.status === 'collision'
      ? '#ef4444'
      : (health?.status === 'self_miss' ? '#f59e0b' : meta.color));

  const glowColor = onPath
    ? 'rgba(34, 197, 94, 0.50)'
    : (health?.status === 'collision'
      ? 'rgba(239, 68, 68, 0.50)'
      : meta.glow);

  return (
    <div
      className={`neural-node tier-${data.tier || 'mid'} focus-${focusState} ${selected ? 'selected' : ''} ${onPath ? 'on-path' : ''}`}
      style={{
        width: nodeWidth,
        '--orb-size': `${size}px`,
        '--orb-ring': ringColor,
        '--orb-glow': glowColor,
      }}
      onMouseEnter={(e) => data.onHoverNode?.(sc.id, e)}
      onMouseLeave={() => data.onHoverNode?.(null)}
      onDoubleClick={(e) => {
        e.stopPropagation();
        data.onDoubleClickNode?.(sc.id);
      }}
    >
      {/* Full-sphere invisible target handle so dragging an edge onto anywhere on the bubble snaps cleanly */}
      <Handle
        type="target"
        position={Position.Top}
        className="neural-target-handle"
        style={{
          width: size,
          height: size,
          top: 0,
          left: '50%',
          transform: 'translateX(-50%)',
        }}
      />

      {/* Pseudo-3D Luminous Glass Sphere */}
      <div className="neural-orb" style={{ width: size, height: size }}>
        {showThumbs && data.thumbUrl ? (
          <img className="neural-orb-img" src={data.thumbUrl} alt={sc.name} draggable={false} />
        ) : (
          <div className="neural-orb-core" style={{ background: meta.grad }}>
            <Layers size={size >= 100 ? 22 : 16} color="rgba(255,255,255,0.88)" />
            {data.degree > 0 && <span className="neural-orb-deg">{data.degree}</span>}
          </div>
        )}
        {/* Pseudo-3D glass dome specular highlight + spherical inner depth shadow */}
        <div className="neural-orb-glass" />
        <div className="neural-orb-rim" />

        {/* Orbiting top-left global shortcut pill */}
        {globalShortcuts.length > 0 && (
          <span className="neural-badge-tl" title={`全局直达：${globalShortcuts.map((e) => e.label || e.action?.key || '').join(' / ')}`}>
            <Zap size={10} />
          </span>
        )}

        {/* Orbiting top-right health or $back badge */}
        {health?.status === 'collision' ? (
          <span className="neural-badge-tr danger" title="离线体检撞脸冲突"><AlertTriangle size={11} /></span>
        ) : health?.status === 'self_miss' ? (
          <span className="neural-badge-tr warn" title="离线体检自检漏报"><AlertTriangle size={11} /></span>
        ) : health?.status === 'ok' ? (
          <span className="neural-badge-tr ok" title="离线体检通过"><CheckCircle2 size={11} /></span>
        ) : data.hasBackEdge ? (
          <span className="neural-badge-tr back" title="具备 $back 动态返回边"><CornerUpLeft size={10} /></span>
        ) : null}

        {/* Hover-revealed source connector orb for drawing new neural edges */}
        <Handle
          type="source"
          position={Position.Right}
          className="neural-source-handle"
          title="拖出连线到其他界面气泡"
        />
      </div>

      {/* Crisp floating label capsule below the sphere */}
      <div className="neural-label-wrap">
        <span className="neural-label-dot" style={{ background: ringColor }} />
        <span className="neural-label-name" title={`${sc.name} (${sc.id})`}>{sc.name || sc.id}</span>
      </div>
    </div>
  );
});

/**
 * Compute smooth radial margin so edges entering/exiting the bottom arc of a bubble
 * automatically clear the floating `• 名称` capsule instead of cutting behind text.
 */
function radialMarginForDir(sphereSize, vx, vy, basePad) {
  const pillBoost = vy > 0.22 ? Math.pow((vy - 0.22) / 0.78, 1.25) * 28 : 0;
  return sphereSize / 2 + basePad + pillBoost;
}

/**
 * Build a crisp swept-back stealth dart polygon centered at (px, py) pointing along `angle`.
 */
function buildStealthDartPoints(px, py, angle, scale = 1) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const nx = -sin;
  const ny = cos;
  const tipX = px + cos * (6.2 * scale);
  const tipY = py + sin * (6.2 * scale);
  const w1X = px - cos * (4.8 * scale) + nx * (4.4 * scale);
  const w1Y = py - sin * (4.8 * scale) + ny * (4.4 * scale);
  const notchX = px - cos * (1.8 * scale);
  const notchY = py - sin * (1.8 * scale);
  const w2X = px - cos * (4.8 * scale) - nx * (4.4 * scale);
  const w2Y = py - sin * (4.8 * scale) - ny * (4.4 * scale);
  return `${tipX.toFixed(1)},${tipY.toFixed(1)} ${w1X.toFixed(1)},${w1Y.toFixed(1)} ${notchX.toFixed(1)},${notchY.toFixed(1)} ${w2X.toFixed(1)},${w2Y.toFixed(1)}`;
}

/**
 * 360-degree Floating Neural Edge:
 * - Tail-to-head directional color & luminance gradient (soft origin -> vivid destination)
 * - Sleek swept-back aerodynamic chevron right in clear open mid-span (never hidden by bubbles/labels!)
 * - Smart bottom-arc clearance so lines never slice across the bubble's bottom name capsule
 * - Parallel double-tracks with staggered opposite chevrons for bidirectional links (A <-> B)
 * - Focus Lens color coding (cyan outgoing, violet incoming, amber $back) + animated flow pulse bead
 */
export function FloatingNeuralEdge({
  id,
  source,
  target,
  data = {},
  selected,
}) {
  const srcNode = useNodesStore((s) => s.nodeLookup.get(source));
  const tgtNode = useNodesStore((s) => s.nodeLookup.get(target));
  if (!srcNode || !tgtNode) return null;

  const srcPos = srcNode.internals?.positionAbsolute || srcNode.position || { x: 0, y: 0 };
  const tgtPos = tgtNode.internals?.positionAbsolute || tgtNode.position || { x: 0, y: 0 };

  const sSize = srcNode.data?.sphereSize || 86;
  const tSize = tgtNode.data?.sphereSize || 86;
  const sW = srcNode.data?.nodeWidth || (sSize + 40);
  const tW = tgtNode.data?.nodeWidth || (tSize + 40);

  const cx1 = srcPos.x + sW / 2;
  const cy1 = srcPos.y + sSize / 2;
  const cx2 = tgtPos.x + tW / 2;
  const cy2 = tgtPos.y + tSize / 2;

  const dx = cx2 - cx1;
  const dy = cy2 - cy1;
  const dist = Math.hypot(dx, dy);
  if (dist < 2) return null;

  const ux = dx / dist;
  const uy = dy / dist;
  // Right-hand unit normal (for opposite edge B->A, (-ux, -uy) flips normal automatically -> symmetric parallel double-track!)
  const nx = -uy;
  const ny = ux;

  const isBack = Boolean(data.isBack);
  const isBidirectional = Boolean(data.isBidirectional);
  const onPath = Boolean(data.onPath);
  const focusState = data.focusState || 'normal'; // 'normal' | 'active' | 'dimmed'
  const flowDir = data.flowDir || 'neutral'; // 'out' | 'in' | 'neutral'
  const isHighlighted = Boolean(selected || onPath || focusState === 'active');

  let pathD = '';
  let sx = 0;
  let sy = 0;
  let endX = 0;
  let endY = 0;
  let chevX = 0;
  let chevY = 0;
  let chevAngle = Math.atan2(dy, dx);
  let labelX = (cx1 + cx2) / 2;
  let labelY = (cy1 + cy2) / 2;

  if (isBack) {
    // Graceful dashed outward curve so `$back` never overlaps forward straight lines
    const bow = Number(data.curveBow || 34);
    const midX = (cx1 + cx2) / 2 + nx * bow;
    const midY = (cy1 + cy2) / 2 + ny * bow;
    const d1 = Math.hypot(midX - cx1, midY - cy1) || 1;
    const d2 = Math.hypot(cx2 - midX, cy2 - midY) || 1;
    const v1x = (midX - cx1) / d1;
    const v1y = (midY - cy1) / d1;
    const v2x = (midX - cx2) / d2;
    const v2y = (midY - cy2) / d2;
    const r1 = radialMarginForDir(sSize, v1x, v1y, 7);
    const r2 = radialMarginForDir(tSize, v2x, v2y, 8);
    if (dist <= (sSize + tSize) / 2 + 8) return null;
    sx = cx1 + v1x * r1;
    sy = cy1 + v1y * r1;
    endX = cx2 + v2x * r2;
    endY = cy2 + v2y * r2;
    pathD = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${midX.toFixed(1)} ${midY.toFixed(1)} ${endX.toFixed(1)} ${endY.toFixed(1)}`;
    // Evaluate exact point & tangent at t = 0.56 along the quadratic curve
    const t = 0.56;
    const mt = 1 - t;
    chevX = mt * mt * sx + 2 * mt * t * midX + t * t * endX;
    chevY = mt * mt * sy + 2 * mt * t * midY + t * t * endY;
    const tx = 2 * mt * (midX - sx) + 2 * t * (endX - midX);
    const ty = 2 * mt * (midY - sy) + 2 * t * (endY - midY);
    chevAngle = Math.atan2(ty, tx);
    labelX = chevX + nx * 16;
    labelY = chevY + ny * 16;
  } else {
    const r1 = radialMarginForDir(sSize, ux, uy, 7);
    const r2 = radialMarginForDir(tSize, -ux, -uy, 8);
    if (dist <= r1 + r2 + 6) return null;
    const off = isBidirectional ? 7.5 : 0;
    const adv1 = Math.sqrt(Math.max(0, r1 * r1 - off * off));
    const adv2 = Math.sqrt(Math.max(0, r2 * r2 - off * off));
    sx = cx1 + ux * adv1 + nx * off;
    sy = cy1 + uy * adv1 + ny * off;
    endX = cx2 - ux * adv2 + nx * off;
    endY = cy2 - uy * adv2 + ny * off;
    pathD = `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${endX.toFixed(1)} ${endY.toFixed(1)}`;
    // Slightly past midpoint (0.58 on double-tracks so opposite chevrons stagger cleanly!)
    const t = isBidirectional ? 0.58 : 0.55;
    chevX = sx + (endX - sx) * t;
    chevY = sy + (endY - sy) * t;
    chevAngle = Math.atan2(endY - sy, endX - sx);
    labelX = (sx + endX) / 2 + nx * (isBidirectional ? 16 : 12);
    labelY = (sy + endY) / 2 + ny * (isBidirectional ? 16 : 12);
  }

  // Semantic directional palette (tail -> head)
  let tailColor = '#94a3b8';
  let headColor = '#6366f1';
  if (onPath) {
    tailColor = '#86efac';
    headColor = '#16a34a';
  } else if (selected) {
    tailColor = '#a78bfa';
    headColor = '#6d4aff';
  } else if (isBack) {
    tailColor = '#fcd34d';
    headColor = '#d97706';
  } else if (focusState === 'active' && flowDir === 'out') {
    tailColor = '#7dd3fc';
    headColor = '#0284c7';
  } else if (focusState === 'active' && flowDir === 'in') {
    tailColor = '#c4b5fd';
    headColor = '#7c3aed';
  } else if (isHighlighted) {
    tailColor = '#7dd3fc';
    headColor = '#0891b2';
  }

  const opacity = focusState === 'dimmed' && !selected && !onPath
    ? 0.08
    : (isHighlighted ? 1.0 : (isBack ? 0.72 : 0.84));

  const strokeWidth = onPath ? 3.0 : (selected ? 2.8 : (isHighlighted ? 2.5 : (isBidirectional ? 1.9 : 2.1)));
  const dartScale = isHighlighted ? 1.18 : 0.96;
  const dartPts = buildStealthDartPoints(chevX, chevY, chevAngle, dartScale);
  const gradId = `neural-grad-${String(id).replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const showLabel = Boolean(data.label && (isHighlighted || data.alwaysShowLabels));
  const showPulse = Boolean(onPath || selected || focusState === 'active');

  return (
    <g
      className={`neural-edge-group ${onPath ? 'on-path' : ''} ${isHighlighted ? 'active' : ''}`}
      style={{ opacity, transition: 'opacity 180ms ease' }}
      onMouseEnter={() => data.onHoverEdge?.(data.realEdgeId || id)}
      onMouseLeave={() => data.onHoverEdge?.(null)}
    >
      <defs>
        <linearGradient id={gradId} gradientUnits="userSpaceOnUse" x1={sx} y1={sy} x2={endX} y2={endY}>
          <stop offset="0%" stopColor={tailColor} stopOpacity={isHighlighted ? 0.42 : 0.24} />
          <stop offset="52%" stopColor={headColor} stopOpacity={isHighlighted ? 0.88 : 0.68} />
          <stop offset="100%" stopColor={headColor} stopOpacity={isHighlighted ? 1.0 : 0.94} />
        </linearGradient>
      </defs>

      {/* Wide transparent hit area for effortless clicking/hovering */}
      <path d={pathD} fill="none" stroke="transparent" strokeWidth={18} className="react-flow__edge-interaction" />

      {/* Soft ambient glow halo when highlighted or on active route path */}
      {isHighlighted && (
        <path
          d={pathD}
          fill="none"
          stroke={headColor}
          strokeWidth={strokeWidth + 5}
          strokeOpacity={0.20}
          strokeLinecap="round"
        />
      )}

      {/* Main directional-gradient neural filament */}
      <path
        id={id}
        d={pathD}
        fill="none"
        stroke={`url(#${gradId})`}
        strokeWidth={strokeWidth}
        strokeDasharray={isBack ? '6 5' : (onPath ? '8 5' : undefined)}
        strokeLinecap="round"
        className={onPath ? 'neural-edge-flow' : undefined}
      />

      {/* Subtle start origin bead + luminous destination docking bead */}
      <circle cx={sx} cy={sy} r={isHighlighted ? 2.8 : 2.1} fill={tailColor} fillOpacity={0.75} />
      <circle
        cx={endX}
        cy={endY}
        r={isHighlighted ? 3.8 : 2.9}
        fill={headColor}
        stroke="var(--panel)"
        strokeWidth={1.3}
      />

      {/* Sleek swept-back aerodynamic stealth chevron right in open mid-span (never occluded by labels!) */}
      <polygon
        points={dartPts}
        fill={headColor}
        stroke="var(--bg)"
        strokeWidth={1.6}
        strokeLinejoin="round"
        paintOrder="stroke fill"
      />

      {/* Animated neural impulse gliding Source -> Target when hovered, selected, or on test route */}
      {showPulse && (
        <circle r={onPath ? 3.6 : 3.0} fill={headColor} stroke="#fff" strokeWidth={1}>
          <animateMotion dur={onPath ? '1.05s' : '1.45s'} repeatCount="indefinite" path={pathD} />
        </circle>
      )}

      {showLabel && (
        <EdgeLabelRenderer>
          <div
            className={`neural-edge-pill ${isBack ? 'back' : ''} ${onPath ? 'on-path' : ''} ${selected ? 'selected' : ''} ${flowDir !== 'neutral' ? `dir-${flowDir}` : ''}`}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX.toFixed(1)}px, ${labelY.toFixed(1)}px)`,
            }}
          >
            {data.label}
          </div>
        </EdgeLabelRenderer>
      )}
    </g>
  );
}
