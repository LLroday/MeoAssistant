import React, { useEffect, useRef, useState } from 'react';
import {
  Camera, Scissors, Copy, Loader2, Crosshair, Image as ImageIcon, RefreshCw, Check,
} from 'lucide-react';
import Modal from './Modal.jsx';
import { WindowSelectInput } from './Select.jsx';
import { api } from '../../api.js';
import { clamp } from '../../helpers.js';

export default function ScreenshotModal({
  flow, windows, onClose, onSaved, onPickRegion, onRefreshWindows, toast,
}) {
  const [windowTitle, setWindowTitle] = useState(flow?.target?.window_title || '');
  const [shot, setShot] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [rect, setRect] = useState(null);
  const [hover, setHover] = useState(null);
  const [dragStart, setDragStart] = useState(null);
  const [assetName, setAssetName] = useState('');
  const [saving, setSaving] = useState(false);
  const imgRef = useRef(null);
  const overlayRef = useRef(null);

  const capture = async () => {
    setLoading(true);
    setError('');
    setRect(null);
    setHover(null);
    try {
      const res = await api.capture({ window_title: windowTitle.trim() });
      setShot(res);
    } catch (e) {
      setError(e.message);
      setShot(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { capture(); }, []);

  const toNatural = (e) => {
    const img = imgRef.current;
    if (!img || !shot) return null;
    const b = img.getBoundingClientRect();
    if (b.width === 0 || b.height === 0) return null;
    const sx = shot.capture.width / b.width;
    const sy = shot.capture.height / b.height;
    return {
      x: clamp((e.clientX - b.left) * sx, 0, shot.capture.width),
      y: clamp((e.clientY - b.top) * sy, 0, shot.capture.height),
    };
  };

  const onDown = (e) => {
    if (!shot) return;
    e.preventDefault();
    overlayRef.current?.setPointerCapture?.(e.pointerId);
    const p = toNatural(e);
    if (!p) return;
    setDragStart(p);
    setRect({ x: p.x, y: p.y, w: 0, h: 0 });
  };
  const onMove = (e) => {
    if (!shot) return;
    const p = toNatural(e);
    if (!p) return;
    setHover(p);
    if (dragStart) {
      setRect({
        x: Math.min(dragStart.x, p.x), y: Math.min(dragStart.y, p.y),
        w: Math.abs(p.x - dragStart.x), h: Math.abs(p.y - dragStart.y),
      });
    }
  };
  const onUp = (e) => {
    if (dragStart) {
      setDragStart(null);
      if (rect && (rect.w < 2 || rect.h < 2)) setRect(null);
    }
    overlayRef.current?.releasePointerCapture?.(e.pointerId);
  };

  const copyCoords = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      toast?.(`已复制坐标 ${text}`, 'success');
    } catch {
      toast?.('复制失败', 'warn');
    }
  };

  const applyRegion = () => {
    if (!rect || !onPickRegion) return;
    const str = `${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)},${Math.round(rect.h)}`;
    onPickRegion(str, { rect, shot });
    onClose();
  };

  const saveCrop = async (full = false) => {
    if (!shot) return;
    const r = full ? { x: 0, y: 0, w: shot.capture.width, h: shot.capture.height } : rect;
    if (!r || r.w < 2 || r.h < 2) {
      toast?.('请先在截图上拖动框选一个区域', 'warn');
      return;
    }
    setSaving(true);
    try {
      const res = await api.cropAsset({
        source: shot.capture.name,
        x: Math.round(r.x), y: Math.round(r.y),
        w: Math.round(r.w), h: Math.round(r.h),
        name: assetName.trim() || undefined,
        project: flow?.project || undefined,
      });
      toast?.(`素材已保存：${res.asset.name}`, 'success');
      onSaved?.(res.asset.name, { rect: r, shot });
      onClose();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const w = shot?.capture?.width || 1;
  const h = shot?.capture?.height || 1;
  const styleForRect = rect ? {
    left: `${(rect.x / w) * 100}%`, top: `${(rect.y / h) * 100}%`,
    width: `${(rect.w / w) * 100}%`, height: `${(rect.h / h) * 100}%`,
  } : null;

  return (
    <Modal
      title="截图与取点工具"
      subtitle="截取窗口客户区，拖动框选区域保存为找图素材或直接回填坐标区域"
      icon={<Camera size={18} />}
      xl
      onClose={onClose}
      footer={(
        <>
          <span className="foot-left">
            {rect ? `选区 ${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)},${Math.round(rect.h)}` : '在截图上拖动框选区域'}
          </span>
          <button className="btn ghost" onClick={onClose}>关闭</button>
          {onPickRegion && (
            <button className="btn accent" disabled={!rect} onClick={applyRegion}>
              <Check size={13} /> 使用此区域
            </button>
          )}
          <button className="btn" disabled={!shot || saving} onClick={() => saveCrop(true)}>整窗存为素材</button>
          <button className="btn primary" disabled={!rect || saving} onClick={() => saveCrop(false)}>
            {saving ? <Loader2 size={13} className="spin" /> : <Scissors size={13} />} 保存选区为素材
          </button>
        </>
      )}
    >
      <div className="row gap-8 mb-10">
        <div className="field flex-1">
          <label>窗口标题（部分匹配）</label>
          <WindowSelectInput
            value={windowTitle}
            options={windows || []}
            placeholder="留空=当前前台窗口"
            onChange={(e) => setWindowTitle(e.target.value)}
          />
        </div>
        <div className="row gap-6 align-end">
          <button className="btn primary" onClick={capture} disabled={loading}>
            {loading ? <Loader2 size={13} className="spin" /> : <Camera size={13} />} 截取窗口
          </button>
          <button className="btn ghost" onClick={onRefreshWindows} title="刷新窗口列表">
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {error && <div className="alert error mb-10">{error}</div>}

      <div className="shot-stage">
        {!shot && !loading && (
          <div className="shot-placeholder">
            还没有截图。打开游戏窗口后点击「截取窗口」。<br />
            如果游戏是独占全屏，请切换为窗口/无边框窗口模式。
          </div>
        )}
        {loading && <div className="shot-placeholder"><Loader2 size={18} className="spin" /> 正在截取…</div>}
        {shot && (
          <div className="shot-canvas-wrap">
            <img
              ref={imgRef}
              src={shot.capture.url}
              alt="游戏窗口截图"
              draggable={false}
              className="shot-img"
            />
            <div
              ref={overlayRef}
              className="shot-overlay"
              onPointerDown={onDown}
              onPointerMove={onMove}
              onPointerUp={onUp}
              onPointerLeave={() => setHover(null)}
            >
              {styleForRect && <div className="shot-selection" style={styleForRect} />}
              {hover && (
                <div className="shot-cross" style={{ left: `${(hover.x / w) * 100}%`, top: `${(hover.y / h) * 100}%` }} />
              )}
            </div>
          </div>
        )}
      </div>

      <div className="shot-info">
        <span><Crosshair size={12} /> 客户区物理像素</span>
        {hover && <code>{Math.round(hover.x)}, {Math.round(hover.y)}</code>}
        {rect && <span>选区 <code>{Math.round(rect.x)},{Math.round(rect.y)},{Math.round(rect.w)},{Math.round(rect.h)}</code></span>}
        {rect && (
          <>
            <button className="btn tiny" onClick={() => copyCoords(`${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)},${Math.round(rect.h)}`)}>
              <Copy size={11} /> 区域
            </button>
            <button className="btn tiny" onClick={() => copyCoords(`${Math.round(rect.x + rect.w / 2)}, ${Math.round(rect.y + rect.h / 2)}`)}>
              <Copy size={11} /> 中心点
            </button>
          </>
        )}
      </div>

      <div className="row gap-10 mt-10 align-end">
        <div className="field flex-1">
          <label>素材名称（可选）</label>
          <input
            className="input"
            value={assetName}
            placeholder="例如 button_claim.png"
            onChange={(e) => setAssetName(e.target.value)}
          />
        </div>
        <span className="muted-sm"><ImageIcon size={11} /> 保存后可在找图/反应器模板规则中直接选择</span>
      </div>
    </Modal>
  );
}
