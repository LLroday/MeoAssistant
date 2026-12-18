import React, { useEffect, useRef, useState } from 'react';
import {
  Maximize2, X, Crosshair, Move, Crop, Eye, Grid3x3, Keyboard, Clock, Search, ArrowRight, MousePointerClick,
} from 'lucide-react';

export const ANCHOR_OPTIONS = [
  { value: '', label: '自动九宫格贴边 (auto)' },
  { value: 'top-left', label: '↖ 左上角 (top-left)' },
  { value: 'top-center', label: '↑ 顶部居中 (top-center)' },
  { value: 'top-right', label: '↗ 右上角 (top-right)' },
  { value: 'middle-left', label: '← 左侧居中 (middle-left)' },
  { value: 'center', label: '◎ 画面正中 (center)' },
  { value: 'middle-right', label: '→ 右侧居中 (middle-right)' },
  { value: 'bottom-left', label: '↙ 左下角 (bottom-left)' },
  { value: 'bottom-center', label: '↓ 底部居中 (bottom-center)' },
  { value: 'bottom-right', label: '↘ 右下角 (bottom-right)' },
];

export const COORD_FIT_OPTIONS = [
  { value: 'edge_auto', label: '智能九宫格贴边 (推荐 · 16:9/21:9/16:10)' },
  { value: 'contain', label: '等比居中安全区 (contain · 居中弹窗)' },
  { value: 'stretch', label: '全屏等比拉伸 (stretch · 同比例)' },
];

export function inferAnchorLabel(x, y, refW = 1920, refH = 1080) {
  const rx = Number(x || 0) / Math.max(1, refW);
  const ry = Number(y || 0) / Math.max(1, refH);
  const h = rx < 0.24 ? 'left' : (rx > 0.76 ? 'right' : 'center');
  const v = ry < 0.24 ? 'top' : (ry > 0.76 ? 'bottom' : 'middle');
  const id = (h === 'center' && v === 'middle') ? 'center' : `${v}-${h}`;
  const map = {
    'top-left': '↖ 左上',
    'top-center': '↑ 顶部',
    'top-right': '↗ 右上',
    'middle-left': '← 左侧',
    center: '◎ 居中',
    'middle-right': '→ 右侧',
    'bottom-left': '↙ 左下',
    'bottom-center': '↓ 底部',
    'bottom-right': '↘ 右下',
  };
  return { id, label: map[id] || id };
}

function parseRegionNums(region) {
  if (!region || typeof region !== 'string') return null;
  const parts = region.split(',').map((v) => Number(v.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function parsePixelPoints(pointsStr) {
  if (!pointsStr || typeof pointsStr !== 'string') return [];
  const out = [];
  for (const part of pointsStr.split(';')) {
    const t = part.trim().split(',').map((s) => s.trim());
    if (t.length >= 2) {
      const x = Number(t[0]);
      const y = Number(t[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        out.push({ x, y, color: t[2] || '#22c55e' });
      }
    }
  }
  return out;
}

function flattenVisualSteps(action, meta = {}) {
  if (!action || typeof action !== 'object') return [];
  if (action.kind === 'sequence' && Array.isArray(action.steps)) {
    return action.steps.flatMap((step, i) => flattenVisualSteps(step, { ...meta, stepNum: i + 1 }));
  }
  return [{ ...meta, action }];
}

/**
 * Reusable Annotated Screen Preview with:
 *  - Exact visual overlays for ALL 8 transition action kinds (click/double_click/long_press/drag_swipe/scroll/find_and_click/key/combo/wait/sequence)
 *  - Optional detect predicate & shared_anchor ROI boxes
 *  - Optional 9-slice multi-resolution anchor reference grid (24% / 76%)
 *  - Interactive picking (point / drag / region) with live logical coordinates + inferred anchor HUD
 */
export function AnnotatedScreenImage({
  src,
  alt = '参考画面',
  refW = 1920,
  refH = 1080,
  actions = [],
  predicates = [],
  sharedAnchors = {},
  showActions = true,
  showPredicates = false,
  showNineSlice = false,
  compact = false,
  pickMode = 'none', // 'none' | 'point' | 'drag' | 'region'
  onPickPoint,
  onPickDrag,
  onPickRegion,
  onExpand,
  className = '',
}) {
  const imgRef = useRef(null);
  const [drag, setDrag] = useState(null);
  const [hoverPt, setHoverPt] = useState(null);

  const toLogical = (clientX, clientY) => {
    const el = imgRef.current;
    if (!el) return { x: 0, y: 0, rx: 0, ry: 0 };
    const rect = el.getBoundingClientRect();
    const rx = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const ry = Math.max(0, Math.min(1, (clientY - rect.top) / Math.max(1, rect.height)));
    return { x: Math.round(rx * refW), y: Math.round(ry * refH), rx, ry };
  };

  const handleMouseDown = (e) => {
    if (pickMode === 'none') return;
    if (e.target.closest('button')) return;
    e.preventDefault();
    const p = toLogical(e.clientX, e.clientY);
    if (pickMode === 'point') {
      onPickPoint?.(p.x, p.y);
      return;
    }
    setDrag({ x1: p.x, y1: p.y, x2: p.x, y2: p.y, rx1: p.rx, ry1: p.ry, rx2: p.rx, ry2: p.ry });
  };

  const handleMouseMove = (e) => {
    if (pickMode !== 'none' || !compact) {
      setHoverPt(toLogical(e.clientX, e.clientY));
    }
    if (!drag) return;
    const p = toLogical(e.clientX, e.clientY);
    setDrag((d) => (d ? { ...d, x2: p.x, y2: p.y, rx2: p.rx, ry2: p.ry } : null));
  };

  const handleMouseUp = () => {
    if (!drag) return;
    const d = drag;
    setDrag(null);
    if (pickMode === 'drag') {
      onPickDrag?.(d.x1, d.y1, d.x2, d.y2);
    } else if (pickMode === 'region') {
      const x = Math.min(d.x1, d.x2);
      const y = Math.min(d.y1, d.y2);
      const w = Math.max(8, Math.abs(d.x2 - d.x1));
      const h = Math.max(8, Math.abs(d.y2 - d.y1));
      onPickRegion?.(`${x},${y},${w},${h}`);
    }
  };

  const allActionItems = showActions
    ? actions.flatMap((a, idx) => flattenVisualSteps(a.action || a, {
      id: a.id || `act_${idx}`,
      targetLabel: a.targetLabel || '',
      isBack: Boolean(a.isBack),
      highlighted: Boolean(a.highlighted),
      color: a.color || (a.isBack ? '#f59e0b' : '#ef4444'),
    }))
    : [];

  const nonSpatialBadges = allActionItems.filter((item) => ['key', 'combo', 'wait'].includes(item.action?.kind));
  const spatialActions = allActionItems.filter((item) => !['key', 'combo', 'wait'].includes(item.action?.kind));

  const pctX = (x) => `${Math.max(0, Math.min(100, (Number(x || 0) / Math.max(1, refW)) * 100)).toFixed(2)}%`;
  const pctY = (y) => `${Math.max(0, Math.min(100, (Number(y || 0) / Math.max(1, refH)) * 100)).toFixed(2)}%`;
  const numPctX = (x) => Math.max(0, Math.min(100, (Number(x || 0) / Math.max(1, refW)) * 100));
  const numPctY = (y) => Math.max(0, Math.min(100, (Number(y || 0) / Math.max(1, refH)) * 100));

  const roiBoxes = [];
  const pixelDots = [];
  if (showPredicates) {
    (predicates || []).forEach((p, idx) => {
      if (!p) return;
      if (p.kind === 'ocr_anchor' && sharedAnchors?.[p.anchor]?.region) {
        const box = parseRegionNums(sharedAnchors[p.anchor].region);
        if (box) roiBoxes.push({ id: `p_${idx}`, box, label: `锚点OCR:${p.includes || p.exact || p.anchor}`, kind: 'ocr' });
      } else if (p.region) {
        const box = parseRegionNums(p.region);
        if (box) {
          const lbl = p.kind === 'ocr'
            ? `OCR:${p.includes || p.exact || p.regex || ''}`
            : (p.kind === 'color_ratio' ? `色比 ${p.color || ''}` : `${p.kind}`);
          roiBoxes.push({ id: `p_${idx}`, box, label: lbl, kind: p.kind });
        }
      } else if (p.kind === 'pixels' && p.points) {
        parsePixelPoints(p.points).forEach((pt, pi) => {
          pixelDots.push({ id: `px_${idx}_${pi}`, ...pt });
        });
      }
    });
  }

  return (
    <div
      className={`uigraph-annot-wrap ${pickMode !== 'none' ? `pick-${pickMode}` : ''} ${compact ? 'compact' : ''} ${className}`}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseLeave={() => { setHoverPt(null); if (drag) handleMouseUp(); }}
      onDoubleClick={(e) => {
        if (pickMode === 'none' && onExpand && !e.target.closest('button')) onExpand();
      }}
    >
      <img ref={imgRef} src={src} alt={alt} draggable={false} className="uigraph-annot-img" />

      {/* SVG Vector Layer (9-slice grid, drag_swipe trails, sequence guides, live drag preview) */}
      <svg className="uigraph-annot-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
        {showNineSlice && (
          <g className="uigraph-nineslice-grid">
            <line x1="24" y1="0" x2="24" y2="100" />
            <line x1="76" y1="0" x2="76" y2="100" />
            <line x1="0" y1="24" x2="100" y2="24" />
            <line x1="0" y1="76" x2="100" y2="76" />
          </g>
        )}

        {spatialActions.filter((it) => it.action?.kind === 'drag_swipe').map((it, idx) => {
          const a = it.action;
          const x1 = numPctX(a.x1);
          const y1 = numPctY(a.y1);
          const x2 = numPctX(a.x2);
          const y2 = numPctY(a.y2);
          const ang = Math.atan2(y2 - y1, x2 - x1);
          const hl = 2.6;
          const ax1 = x2 - hl * Math.cos(ang - 0.45);
          const ay1 = y2 - hl * Math.sin(ang - 0.45);
          const ax2 = x2 - hl * Math.cos(ang + 0.45);
          const ay2 = y2 - hl * Math.sin(ang + 0.45);
          return (
            <g key={`${it.id}_drag_${idx}`}>
              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="rgba(0,0,0,0.55)" strokeWidth="1.35" vectorEffect="non-scaling-stroke" />
              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={it.color} strokeWidth="0.75" strokeDasharray="2 1.2" vectorEffect="non-scaling-stroke" />
              <circle cx={x1} cy={y1} r="1.25" fill={it.color} stroke="#fff" strokeWidth="0.45" vectorEffect="non-scaling-stroke" />
              <polygon points={`${x2},${y2} ${ax1},${ay1} ${ax2},${ay2}`} fill={it.color} stroke="#fff" strokeWidth="0.25" />
            </g>
          );
        })}

        {drag && pickMode === 'drag' && (
          <g>
            <line
              x1={drag.rx1 * 100}
              y1={drag.ry1 * 100}
              x2={drag.rx2 * 100}
              y2={drag.ry2 * 100}
              stroke="#22d3ee"
              strokeWidth="0.8"
              strokeDasharray="2 1"
              vectorEffect="non-scaling-stroke"
            />
            <circle cx={drag.rx1 * 100} cy={drag.ry1 * 100} r="1.3" fill="#22d3ee" />
            <circle cx={drag.rx2 * 100} cy={drag.ry2 * 100} r="1.3" fill="#22c55e" />
          </g>
        )}
      </svg>

      {/* Detect Predicate & Shared Anchor ROI Boxes */}
      {roiBoxes.map((item) => (
        <div
          key={item.id}
          className={`uigraph-roi-box kind-${item.kind}`}
          style={{
            left: pctX(item.box.x),
            top: pctY(item.box.y),
            width: pctX(item.box.w),
            height: pctY(item.box.h),
          }}
        >
          {!compact && <span className="uigraph-roi-tag">{item.label}</span>}
        </div>
      ))}

      {/* Pixel Probe Dots */}
      {pixelDots.map((pt) => (
        <div
          key={pt.id}
          className="uigraph-pixel-dot"
          style={{ left: pctX(pt.x), top: pctY(pt.y), '--dot-c': pt.color }}
          title={`像素点 (${pt.x}, ${pt.y}) ${pt.color}`}
        />
      ))}

      {/* Spatial Action Markers (click / double_click / long_press / scroll / find_and_click / drag label) */}
      {spatialActions.map((it, idx) => {
        const a = it.action;
        if (!a) return null;
        if (a.kind === 'click' || a.kind === 'double_click' || a.kind === 'long_press') {
          const rx = numPctX(a.x);
          const ry = numPctY(a.y);
          const flipLeft = rx > 66;
          const flipUp = ry > 80;
          const anchorTxt = a.anchor
            ? ANCHOR_OPTIONS.find((o) => o.value === a.anchor)?.label.split(' ')[0]
            : inferAnchorLabel(a.x, a.y, refW, refH).label.split(' ')[0];
          return (
            <div
              key={`${it.id}_pt_${idx}`}
              className={`uigraph-target-marker ${a.kind} ${it.highlighted ? 'highlighted' : ''}`}
              style={{ left: `${rx}%`, top: `${ry}%`, '--mk-color': it.color }}
              title={`${a.kind} (${a.x}, ${a.y}) ${it.targetLabel ? `→ ${it.targetLabel}` : ''}`}
            >
              <span className="uigraph-target-pulse" />
              <span className="uigraph-target-ring" />
              <span className="uigraph-target-core">{it.stepNum || ''}</span>
              {a.kind === 'double_click' && <span className="uigraph-target-sub">×2</span>}
              {a.kind === 'long_press' && <span className="uigraph-target-sub">⏱{a.holdMs || 700}</span>}
              {!compact && (it.targetLabel || it.highlighted) && (
                <span className={`uigraph-target-pill ${flipLeft ? 'flip-left' : ''} ${flipUp ? 'flip-up' : ''}`}>
                  {it.targetLabel ? `→ ${it.targetLabel}` : `(${a.x},${a.y})`}
                  <em className="uigraph-anchor-mini">{anchorTxt}</em>
                </span>
              )}
            </div>
          );
        }
        if (a.kind === 'scroll') {
          const rx = numPctX(a.x);
          const ry = numPctY(a.y);
          return (
            <div
              key={`${it.id}_sc_${idx}`}
              className="uigraph-scroll-marker"
              style={{ left: `${rx}%`, top: `${ry}%`, '--mk-color': it.color }}
              title={`滚轮 (${a.x}, ${a.y}) amount=${a.amount} ×${a.repeat || 1}`}
            >
              <span>↕ {a.amount > 0 ? `+${a.amount}` : a.amount}</span>
              {!compact && it.targetLabel && <em>→ {it.targetLabel}</em>}
            </div>
          );
        }
        if (a.kind === 'find_and_click') {
          const box = parseRegionNums(a.region);
          const txt = a.text || a.asset || a.regex || '目标';
          if (box) {
            return (
              <div
                key={`${it.id}_fc_${idx}`}
                className="uigraph-find-box"
                style={{ left: pctX(box.x), top: pctY(box.y), width: pctX(box.w), height: pctY(box.h) }}
              >
                <span className="uigraph-find-tag">
                  <Search size={10} /> 找「{txt}」{it.targetLabel ? ` → ${it.targetLabel}` : ''}
                </span>
              </div>
            );
          }
          return (
            <div key={`${it.id}_fc_${idx}`} className="uigraph-find-banner">
              <Search size={11} /> 全屏查找「{txt}」点击{it.targetLabel ? ` → ${it.targetLabel}` : ''}
            </div>
          );
        }
        if (a.kind === 'drag_swipe' && !compact && it.targetLabel) {
          const mx = (numPctX(a.x1) + numPctX(a.x2)) / 2;
          const my = (numPctY(a.y1) + numPctY(a.y2)) / 2;
          return (
            <div key={`${it.id}_dl_${idx}`} className="uigraph-drag-label" style={{ left: `${mx}%`, top: `${my}%` }}>
              滑动 → {it.targetLabel}
            </div>
          );
        }
        return null;
      })}

      {/* Non-Spatial Action Badges (Keyboard Keycaps / Combo / Wait) neatly docked at bottom-center */}
      {nonSpatialBadges.length > 0 && (
        <div className="uigraph-keycap-dock">
          {nonSpatialBadges.map((it, idx) => {
            const a = it.action;
            if (a.kind === 'key' || a.kind === 'combo') {
              const rawKey = String(a.keyRef || a.combo || a.key || '?').toUpperCase();
              const parts = rawKey.split('+').map((p) => p.trim()).filter(Boolean);
              return (
                <div key={`${it.id}_k_${idx}`} className={`uigraph-keycap-group ${it.isBack ? 'back' : ''}`}>
                  <Keyboard size={11} />
                  {parts.map((pk, pi) => (
                    <React.Fragment key={pi}>
                      {pi > 0 && <span className="plus">+</span>}
                      <kbd>{pk}</kbd>
                    </React.Fragment>
                  ))}
                  {!compact && it.targetLabel && <span className="to-lbl">→ {it.targetLabel}</span>}
                </div>
              );
            }
            if (a.kind === 'wait') {
              return (
                <div key={`${it.id}_w_${idx}`} className="uigraph-keycap-group">
                  <Clock size={11} />
                  <span>等待 {a.sec || 0.5}s</span>
                </div>
              );
            }
            return null;
          })}
        </div>
      )}

      {/* Live region selection box while dragging */}
      {drag && pickMode === 'region' && (
        <div
          className="uigraph-picker-box"
          style={{
            left: `${Math.min(drag.rx1, drag.rx2) * 100}%`,
            top: `${Math.min(drag.ry1, drag.ry2) * 100}%`,
            width: `${Math.abs(drag.rx2 - drag.rx1) * 100}%`,
            height: `${Math.abs(drag.ry2 - drag.ry1) * 100}%`,
          }}
        />
      )}

      {/* Live cursor coordinate + 9-slice anchor HUD during inspection / picking */}
      {hoverPt && !compact && (
        <div className="uigraph-coord-hud">
          <span>({hoverPt.x}, {hoverPt.y})</span>
          <span className="sep">·</span>
          <span>{inferAnchorLabel(hoverPt.x, hoverPt.y, refW, refH).label}</span>
        </div>
      )}

      {/* Quick HD Lightbox Expand Button */}
      {onExpand && (
        <button
          type="button"
          className="uigraph-expand-btn"
          onClick={(e) => { e.stopPropagation(); onExpand(); }}
          title="放大高清查看细节并精准校准坐标/区域"
        >
          <Maximize2 size={13} />
          {!compact && <span>高清放大</span>}
        </button>
      )}
    </div>
  );
}

/**
 * High-Resolution Lightbox Detail Viewer & Precision Action/ROI Calibrator (88vw x 84vh).
 */
export function ScreenLightboxModal({
  title = '高清界面查看与坐标校准',
  subtitle = '',
  primarySrc,
  secondarySrc = '',
  secondaryLabel = '终点界面',
  refW = 1920,
  refH = 1080,
  coordFit = 'edge_auto',
  actions = [],
  predicates = [],
  sharedAnchors = {},
  initialPickMode = 'none',
  allowPickPoint = false,
  allowPickDrag = false,
  allowPickRegion = false,
  onPickPoint,
  onPickDrag,
  onPickRegion,
  onClose,
}) {
  const [tab, setTab] = useState('primary'); // 'primary' | 'secondary'
  const [pickMode, setPickMode] = useState(initialPickMode);
  const [showActions, setShowActions] = useState(true);
  const [showPredicates, setShowPredicates] = useState(predicates.length > 0);
  const [showNineSlice, setShowNineSlice] = useState(coordFit === 'edge_auto');

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const activeSrc = tab === 'secondary' && secondarySrc ? secondarySrc : primarySrc;
  const showingPrimary = tab === 'primary';

  return (
    <div className="uigraph-lightbox-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="uigraph-lightbox-panel">
        <div className="uigraph-lightbox-head">
          <div className="uigraph-lightbox-title">
            <Eye size={16} color="var(--accent-2)" />
            <strong>{title}</strong>
            {subtitle && <span className="uigraph-meta-pill">{subtitle}</span>}
            <span className="uigraph-meta-pill">{refW}×{refH} · {coordFit}</span>
          </div>

          <div className="uigraph-lightbox-tools">
            {secondarySrc && (
              <div className="uigraph-mode-seg">
                <button type="button" className={tab === 'primary' ? 'active' : ''} onClick={() => setTab('primary')}>
                  起点画面（操作叠层）
                </button>
                <button type="button" className={tab === 'secondary' ? 'active' : ''} onClick={() => setTab('secondary')}>
                  <ArrowRight size={11} /> {secondaryLabel}
                </button>
              </div>
            )}

            {showingPrimary && (allowPickPoint || allowPickDrag || allowPickRegion) && (
              <div className="uigraph-mode-seg">
                <button type="button" className={pickMode === 'none' ? 'active' : ''} onClick={() => setPickMode('none')}>
                  查看
                </button>
                {allowPickPoint && (
                  <button type="button" className={pickMode === 'point' ? 'active' : ''} onClick={() => setPickMode('point')}>
                    <Crosshair size={12} /> 点选坐标
                  </button>
                )}
                {allowPickDrag && (
                  <button type="button" className={pickMode === 'drag' ? 'active' : ''} onClick={() => setPickMode('drag')}>
                    <Move size={12} /> 拖画滑动
                  </button>
                )}
                {allowPickRegion && (
                  <button type="button" className={pickMode === 'region' ? 'active' : ''} onClick={() => setPickMode('region')}>
                    <Crop size={12} /> 框选区域
                  </button>
                )}
              </div>
            )}

            {showingPrimary && (
              <>
                <button
                  type="button"
                  className={`btn tiny ${showActions ? 'primary' : ''}`}
                  onClick={() => setShowActions((v) => !v)}
                  title="显示/隐藏跳转动作靶心、轨迹与键帽"
                >
                  <MousePointerClick size={12} /> 动作层
                </button>
                <button
                  type="button"
                  className={`btn tiny ${showPredicates ? 'primary' : ''}`}
                  onClick={() => setShowPredicates((v) => !v)}
                  title="显示/隐藏界面识别特征框 (OCR / 色比 / 共享锚点)"
                >
                  <Crop size={12} /> 特征框
                </button>
                <button
                  type="button"
                  className={`btn tiny ${showNineSlice ? 'primary' : ''}`}
                  onClick={() => setShowNineSlice((v) => !v)}
                  title="显示 24%/76% 九宫格贴边分区参考线（跨分辨率 16:9→21:9/16:10 贴边依据）"
                >
                  <Grid3x3 size={12} /> 九宫格
                </button>
              </>
            )}

            <button type="button" className="icon-btn tiny" onClick={onClose} title="关闭 (ESC)"><X size={16} /></button>
          </div>
        </div>

        <div className="uigraph-lightbox-body">
          {activeSrc ? (
            <AnnotatedScreenImage
              src={activeSrc}
              refW={refW}
              refH={refH}
              actions={showingPrimary ? actions : []}
              predicates={showingPrimary ? predicates : []}
              sharedAnchors={sharedAnchors}
              showActions={showingPrimary && showActions}
              showPredicates={showingPrimary && showPredicates}
              showNineSlice={showingPrimary && showNineSlice}
              pickMode={showingPrimary ? pickMode : 'none'}
              onPickPoint={onPickPoint}
              onPickDrag={onPickDrag}
              onPickRegion={onPickRegion}
              className="lightbox-stage"
            />
          ) : (
            <div className="uigraph-empty">暂无参考截图</div>
          )}
        </div>

        <div className="uigraph-lightbox-foot">
          {pickMode === 'point'
            ? '点击画面任意位置即可实时更新动作坐标 (x, y)，鼠标移动可查看自动推断的九宫格锚点'
            : pickMode === 'drag'
              ? '按住鼠标左键从起点拖到终点即可绘制并更新滑动轨迹 (x1, y1) → (x2, y2)'
              : pickMode === 'region'
                ? '按住鼠标左键拖拽框选逻辑区域 x,y,w,h'
                : '提示：开启「九宫格」可预览跨分辨率（21:9/16:10）贴边分区；按 ESC 退出高清预览'}
        </div>
      </div>
    </div>
  );
}
