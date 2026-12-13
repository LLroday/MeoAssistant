import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Camera, Monitor, Crop, Square, ArrowUpRight, Type, Undo2, Trash2,
  ScanText, Plus, Send, Loader2, RefreshCw, Upload, Image as ImageIcon,
  FolderPlus, Check, Sparkles, X, Layers, Pipette, Archive, Eraser,
  Crosshair, Pin, PinOff, Sun, Moon, ZoomIn, ZoomOut, Maximize2, RotateCcw,
  Keyboard,
} from 'lucide-react';
import { api, connectEvents } from '../../api.js';
import { Select, WindowSelectInput } from '../common/Select.jsx';
import { clamp, formatAgo, uid } from '../../helpers.js';

const ROLE_OPTIONS = [
  { value: '', label: '不指定用途（默认）' },
  { value: 'ui_explain', label: '画面 / 逻辑说明' },
  { value: 'template_asset', label: '找图对比素材' },
  { value: 'data_extract', label: '道具 / 文本配置提取' },
  { value: 'coord_probe', label: '坐标 / 像素校准' },
];

const ROLE_BADGE = {
  '': '',
  ui_explain: '画面说明',
  template_asset: '对比素材',
  data_extract: '配置提取',
  coord_probe: '坐标取色',
};

const INTENT_OPTIONS = [
  { value: '', label: '不预设意图（仅传图片位置，自由描述）' },
  { value: 'understand_and_build', label: '理解画面与逻辑 → 创建 / 完善任务流' },
  { value: 'convert_assets', label: '审查并转化为任务流对比素材（存入素材库）' },
  { value: 'extract_config', label: '提取道具名称、数量、文本 → 生成配置文件' },
  { value: 'custom', label: '自定义协作指令' },
];

const COLORS = ['#ef4444', '#f59e0b', '#22c55e', '#3b82f6', '#a855f7'];

function rgbToHex(r, g, b) {
  const h = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function drawArrow(ctx, x1, y1, x2, y2, color, lw) {
  const head = Math.max(12, lw * 4.5);
  const angle = Math.atan2(y2 - y1, x2 - x1);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = lw;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function drawAnnotations(ctx, annotations, offsetX = 0, offsetY = 0, scaleBase = 1) {
  const lw = Math.max(2, Math.round(scaleBase * 2.5));
  const fontSize = Math.max(14, Math.round(scaleBase * 15));
  for (const a of annotations || []) {
    const color = a.color || '#ef4444';
    ctx.save();
    if (a.type === 'box') {
      const x = a.x - offsetX;
      const y = a.y - offsetY;
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.strokeRect(x, y, a.w, a.h);
      ctx.fillStyle = `${color}22`;
      ctx.fillRect(x, y, a.w, a.h);
      if (a.label) {
        ctx.font = `600 ${fontSize}px "Segoe UI", sans-serif`;
        const tw = ctx.measureText(a.label).width;
        ctx.fillStyle = color;
        ctx.fillRect(x, Math.max(0, y - fontSize - 6), tw + 10, fontSize + 6);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(a.label, x + 5, Math.max(fontSize - 2, y - 5));
      }
    } else if (a.type === 'arrow') {
      drawArrow(ctx, a.x1 - offsetX, a.y1 - offsetY, a.x2 - offsetX, a.y2 - offsetY, color, lw);
    } else if (a.type === 'pin') {
      const x = a.x - offsetX;
      const y = a.y - offsetY;
      const r = Math.max(11, Math.round(scaleBase * 12));
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = Math.max(2, lw * 0.7);
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${Math.max(12, Math.round(r * 1.15))}px "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(a.index || 1), x, y + 1);
      if (a.hex) {
        const tag = `${a.hex} (${a.x},${a.y})`;
        ctx.font = `600 ${Math.max(11, Math.round(fontSize * 0.85))}px Consolas, monospace`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        const tw = ctx.measureText(tag).width;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
        ctx.fillRect(x + r + 4, y - r, tw + 8, Math.round(fontSize * 1.25));
        ctx.fillStyle = '#ffffff';
        ctx.fillText(tag, x + r + 8, y - r + 2);
      }
    } else if (a.type === 'text' && a.text) {
      const x = a.x - offsetX;
      const y = a.y - offsetY;
      ctx.font = `600 ${fontSize}px "Segoe UI", sans-serif`;
      const tw = ctx.measureText(a.text).width;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
      ctx.fillRect(x - 4, y - fontSize, tw + 10, fontSize + 8);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x - 4, y - fontSize, tw + 10, fontSize + 8);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(a.text, x + 1, y - 1);
    }
    ctx.restore();
  }
}

export default function CollectorStudio({
  standalone = true,
  initialCollectionId = '',
  initialProjectId = 'global',
  initialFlowId = '',
  initialWindowTitle = '',
  onClose = null,
}) {
  const urlParams = useMemo(() => new URLSearchParams(window.location.search), []);
  const startColId = initialCollectionId || urlParams.get('collection') || '';
  const projectId = initialProjectId || urlParams.get('project') || 'global';
  const startFlowId = initialFlowId || urlParams.get('flow') || '';
  const startWinTitle = initialWindowTitle || urlParams.get('window') || '';

  const [theme, setTheme] = useState(() => localStorage.getItem('meo_theme_pref') || 'light');
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [toasts, setToasts] = useState([]);

  const toast = useCallback((message, type = 'info') => {
    const id = uid('toast');
    setToasts((prev) => [...prev.slice(-2), { id, message, type }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 3600);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('meo_theme_pref', theme); } catch { /* ignore */ }
  }, [theme]);

  // Data state
  const [windows, setWindows] = useState([]);
  const [flows, setFlows] = useState([]);
  const [config, setConfig] = useState(null);
  const [collections, setCollections] = useState([]);
  const [archivedCollections, setArchivedCollections] = useState([]);
  const [showArchived, setShowArchived] = useState(false);
  const [activeColId, setActiveColId] = useState(startColId);
  const [activeCol, setActiveCol] = useState(null);
  const [rightTab, setRightTab] = useState('capture'); // 'capture' | 'bundle'

  // Capture source state
  const [sourceKind, setSourceKind] = useState('window_client'); // window_client | window_full | focused_window | desktop | desktop_virtual
  const [windowTitle, setWindowTitle] = useState(startWinTitle);
  const [delaySec, setDelaySec] = useState(0);
  const [countdown, setCountdown] = useState(0);
  const [capturing, setCapturing] = useState(false);

  // Canvas & image state
  const [imgSrc, setImgSrc] = useState('');
  const [imgMeta, setImgMeta] = useState(null);
  const [zoomMode, setZoomMode] = useState('fit'); // 'fit' | number (e.g. 1, 1.5, 2)
  const imgObjRef = useRef(null);
  const offscreenRef = useRef(null);
  const canvasRef = useRef(null);
  const fileRef = useRef(null);

  // Annotation state
  const [tool, setTool] = useState('crop');
  const [color, setColor] = useState('#ef4444');
  const [cropRect, setCropRect] = useState(null);
  const [annotations, setAnnotations] = useState([]);
  const [draftShape, setDraftShape] = useState(null);
  const [hoverInfo, setHoverInfo] = useState(null);
  const dragStartRef = useRef(null);

  // Current item form (role defaults to empty!)
  const [itemTitle, setItemTitle] = useState('');
  const [itemRole, setItemRole] = useState('');
  const [itemNote, setItemNote] = useState('');
  const [ocrText, setOcrText] = useState('');
  const [ocrLines, setOcrLines] = useState([]);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [addingItem, setAddingItem] = useState(false);

  // Push bundle form (intent defaults to empty!)
  const [bundleIntent, setBundleIntent] = useState('');
  const [bundleGoal, setBundleGoal] = useState('');
  const [bundleFlowId, setBundleFlowId] = useState(startFlowId);
  const [agents, setAgents] = useState([]);
  const [agentWindows, setAgentWindows] = useState([]);
  const [delivery, setDelivery] = useState('window_paste');
  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [autoSubmit, setAutoSubmit] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [discovering, setDiscovering] = useState(false);

  const activeColIdRef = useRef(activeColId);
  activeColIdRef.current = activeColId;

  const refreshWindows = useCallback(async () => {
    try { const r = await api.windows(); setWindows(r.windows || []); } catch { /* ignore */ }
  }, []);

  const loadAgents = useCallback(async (force = false) => {
    setDiscovering(true);
    try {
      const res = await api.discoverAgents(force);
      const list = res.agents || [];
      setAgents(list);
      setAgentWindows(res.windows || []);
      setSelectedAgentId((cur) => {
        if (cur && (list.some((a) => a.id === cur) || cur.startsWith('raw_hwnd_'))) return cur;
        const firstRunningWin = list.find((a) => a.kind === 'window' && a.running);
        return firstRunningWin?.id || list[0]?.id || '';
      });
    } catch { /* ignore */ }
    finally { setDiscovering(false); }
  }, []);

  const loadCollections = useCallback(async (preferId = '') => {
    try {
      const [activeRes, allRes] = await Promise.all([
        api.collections('', false),
        api.collections('', true),
      ]);
      const list = activeRes.collections || [];
      const archived = (allRes.collections || []).filter((c) => c.archived);
      setCollections(list);
      setArchivedCollections(archived);

      const targetId = preferId || activeColIdRef.current || startColId || list[0]?.id || '';
      if (targetId && (list.some((c) => c.id === targetId) || archived.some((c) => c.id === targetId))) {
        setActiveColId(targetId);
        const detail = await api.collection(targetId);
        setActiveCol(detail.collection || null);
      } else if (list.length > 0) {
        setActiveColId(list[0].id);
        const detail = await api.collection(list[0].id);
        setActiveCol(detail.collection || null);
      } else {
        const created = await api.createCollection({
          name: `素材袋 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`,
          project: projectId || 'global',
          flow_id: startFlowId || '',
          intent: '',
        });
        setCollections([created.collection]);
        setActiveColId(created.collection.id);
        setActiveCol(created.collection);
      }
    } catch (e) {
      toast(`加载素材袋失败：${e.message}`, 'error');
    }
  }, [startColId, projectId, startFlowId, toast]);

  // Initial load
  useEffect(() => {
    (async () => {
      try {
        const [win, fl, cfg] = await Promise.all([
          api.windows().catch(() => ({ windows: [] })),
          api.flows().catch(() => ({ flows: [] })),
          api.config().catch(() => null),
        ]);
        setWindows(win.windows || []);
        setFlows(fl.flows || []);
        if (cfg) {
          setConfig(cfg);
          setDelivery(cfg.agent_bridge?.default_delivery || 'window_paste');
          if (cfg.agent_bridge?.target_agent_id) setSelectedAgentId(cfg.agent_bridge.target_agent_id);
          setAutoSubmit(Boolean(cfg.agent_bridge?.auto_submit_window));
        }
      } catch { /* ignore */ }
      await loadCollections(startColId);
      await loadAgents(false);
    })();
  }, []);

  // Listen to Electron focus re-target event
  useEffect(() => {
    const off = window.meoDesktop?.onCollectorFocus?.((opts) => {
      if (opts?.collectionId) void loadCollections(opts.collectionId);
      if (opts?.windowTitle) setWindowTitle(opts.windowTitle);
    });
    return () => { off?.(); };
  }, [loadCollections]);

  // Sync active collector context to backend for OS global capture hotkeys
  useEffect(() => {
    if (!activeColId) return;
    void api.saveCollectorContext({
      collection_id: activeColId,
      source_kind: sourceKind,
      window_title: windowTitle.trim(),
      project: projectId || 'global',
    }).catch(() => {});
  }, [activeColId, sourceKind, windowTitle, projectId]);

  useEffect(() => {
    if (!activeCol) return;
    setBundleIntent(activeCol.intent || '');
    setBundleGoal(activeCol.goal || '');
    if (activeCol.flow_id) setBundleFlowId(activeCol.flow_id);
  }, [activeCol?.id]);

  // Load image onto offscreen & visible canvas
  const loadImageSource = useCallback((urlOrData, meta) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      imgObjRef.current = img;
      const off = document.createElement('canvas');
      off.width = img.naturalWidth;
      off.height = img.naturalHeight;
      off.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0);
      offscreenRef.current = off;
      setImgSrc(urlOrData);
      setImgMeta({
        width: img.naturalWidth,
        height: img.naturalHeight,
        sourceKind: meta?.sourceKind || 'window_client',
        windowTitle: meta?.windowTitle || '',
      });
      setCropRect(null);
      setAnnotations([]);
      setDraftShape(null);
      setOcrText('');
      setOcrLines([]);
    };
    img.onerror = () => toast('加载图片失败', 'error');
    img.src = urlOrData;
  }, [toast]);

  // WebSocket live events (OS global capture hotkeys + collection sync)
  useEffect(() => {
    const disconnect = connectEvents((ev) => {
      if (!ev || !ev.type) return;
      if (ev.type === 'collector_captured' && ev.capture?.url) {
        loadImageSource(ev.capture.url, {
          sourceKind: ev.source_kind || 'focused_window',
          windowTitle: ev.window?.title || '快捷截图',
        });
        setRightTab('capture');
        toast(`⌨ 快捷键已捕获「${ev.window?.title || '画面'}」(${ev.capture.width}×${ev.capture.height})`, 'success');
      } else if (ev.type === 'collector_quick_added' && ev.item) {
        if (ev.capture?.url) {
          loadImageSource(ev.capture.url, {
            sourceKind: 'focused_window',
            windowTitle: ev.window?.title || '焦点窗口',
          });
        }
        void loadCollections(ev.collection_id || activeColIdRef.current);
        toast(`⌨ 已快捷截取「${ev.window?.title || '焦点窗口'}」并直接加入素材袋`, 'success');
      } else if (ev.type === 'collections_updated') {
        void loadCollections(activeColIdRef.current);
      } else if (ev.type === 'config_updated' && ev.config) {
        setConfig(ev.config);
      }
    });
    return () => disconnect();
  }, [loadImageSource, loadCollections, toast]);

  // Redraw canvas
  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const img = imgObjRef.current;
    if (!canvas || !img) return;
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(img, 0, 0);

    const scaleBase = Math.max(1, Math.min(2.2, W / 1100));
    const activeCrop = draftShape?.type === 'crop' ? draftShape : cropRect;
    if (activeCrop && activeCrop.w > 2 && activeCrop.h > 2) {
      ctx.save();
      ctx.fillStyle = 'rgba(15, 23, 42, 0.45)';
      ctx.beginPath();
      ctx.rect(0, 0, W, H);
      ctx.rect(activeCrop.x, activeCrop.y, activeCrop.w, activeCrop.h);
      ctx.fill('evenodd');
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = Math.max(2, Math.round(scaleBase * 2));
      ctx.setLineDash([8, 4]);
      ctx.strokeRect(activeCrop.x, activeCrop.y, activeCrop.w, activeCrop.h);
      ctx.restore();
    }

    drawAnnotations(ctx, annotations, 0, 0, scaleBase);
    if (draftShape && draftShape.type !== 'crop') {
      drawAnnotations(ctx, [draftShape], 0, 0, scaleBase);
    }
  }, [cropRect, annotations, draftShape]);

  useEffect(() => { redraw(); }, [redraw, imgSrc]);

  // Ctrl+V paste image
  useEffect(() => {
    const onPaste = (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type && item.type.startsWith('image/')) {
          const blob = item.getAsFile();
          if (!blob) continue;
          const reader = new FileReader();
          reader.onload = () => {
            loadImageSource(String(reader.result || ''), { sourceKind: 'clipboard', windowTitle: '剪贴板截图' });
            toast('已从剪贴板导入截图', 'success');
          };
          reader.readAsDataURL(blob);
          e.preventDefault();
          return;
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadImageSource, toast]);

  const samplePixel = (x, y) => {
    const off = offscreenRef.current;
    if (!off) return { hex: '', rgb: null };
    const px = clamp(Math.floor(x), 0, off.width - 1);
    const py = clamp(Math.floor(y), 0, off.height - 1);
    try {
      const d = off.getContext('2d').getImageData(px, py, 1, 1).data;
      return { hex: rgbToHex(d[0], d[1], d[2]), rgb: [d[0], d[1], d[2]] };
    } catch { return { hex: '', rgb: null }; }
  };

  const toCanvasPoint = (e) => {
    const canvas = canvasRef.current;
    if (!canvas || !imgMeta) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.round(clamp(((e.clientX - rect.left) / rect.width) * imgMeta.width, 0, imgMeta.width)),
      y: Math.round(clamp(((e.clientY - rect.top) / rect.height) * imgMeta.height, 0, imgMeta.height)),
    };
  };

  const onPointerDown = (e) => {
    if (!imgMeta) return;
    const p = toCanvasPoint(e);
    if (!p) return;
    e.preventDefault();

    if (tool === 'pin') {
      const { hex, rgb } = samplePixel(p.x, p.y);
      const nextIdx = annotations.filter((a) => a.type === 'pin').length + 1;
      setAnnotations((prev) => [...prev, { type: 'pin', index: nextIdx, x: p.x, y: p.y, hex, rgb, color }]);
      return;
    }
    if (tool === 'text') {
      const label = window.prompt('输入画布文字批注：', '');
      if (label && label.trim()) {
        setAnnotations((prev) => [...prev, { type: 'text', x: p.x, y: p.y, text: label.trim(), color }]);
      }
      return;
    }

    canvasRef.current?.setPointerCapture?.(e.pointerId);
    dragStartRef.current = p;
    if (tool === 'crop') setDraftShape({ type: 'crop', x: p.x, y: p.y, w: 0, h: 0 });
    else if (tool === 'box') setDraftShape({ type: 'box', x: p.x, y: p.y, w: 0, h: 0, color });
    else if (tool === 'arrow') setDraftShape({ type: 'arrow', x1: p.x, y1: p.y, x2: p.x, y2: p.y, color });
  };

  const onPointerMove = (e) => {
    if (!imgMeta) return;
    const p = toCanvasPoint(e);
    if (!p) return;
    const { hex, rgb } = samplePixel(p.x, p.y);
    setHoverInfo({ x: p.x, y: p.y, hex, rgb });

    const start = dragStartRef.current;
    if (!start) return;
    if (tool === 'crop') {
      setDraftShape({ type: 'crop', x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y) });
    } else if (tool === 'box') {
      setDraftShape({ type: 'box', x: Math.min(start.x, p.x), y: Math.min(start.y, p.y), w: Math.abs(p.x - start.x), h: Math.abs(p.y - start.y), color });
    } else if (tool === 'arrow') {
      setDraftShape({ type: 'arrow', x1: start.x, y1: start.y, x2: p.x, y2: p.y, color });
    }
  };

  const onPointerUp = (e) => {
    const start = dragStartRef.current;
    if (!start) return;
    dragStartRef.current = null;
    canvasRef.current?.releasePointerCapture?.(e.pointerId);
    const shape = draftShape;
    setDraftShape(null);
    if (!shape) return;
    if (shape.type === 'crop' && shape.w >= 4 && shape.h >= 4) {
      setCropRect({ x: shape.x, y: shape.y, w: shape.w, h: shape.h });
    } else if (shape.type === 'box' && shape.w >= 4 && shape.h >= 4) {
      setAnnotations((prev) => [...prev, shape]);
    } else if (shape.type === 'arrow' && Math.hypot(shape.x2 - shape.x1, shape.y2 - shape.y1) >= 8) {
      setAnnotations((prev) => [...prev, shape]);
    }
  };

  const runDelayIfNeeded = async () => {
    if (delaySec > 0) {
      for (let s = delaySec; s > 0; s -= 1) {
        setCountdown(s);
        await new Promise((r) => setTimeout(r, 1000));
      }
      setCountdown(0);
    }
  };

  const doCapture = async (modeOverride = '') => {
    if (capturing) return;
    setCapturing(true);
    const sk = modeOverride || sourceKind;
    try {
      await runDelayIfNeeded();
      if (sk === 'desktop' || sk === 'desktop_virtual') {
        const res = await api.captureDesktop({ scope: sk === 'desktop_virtual' ? 'virtual' : 'primary', format: 'png' });
        loadImageSource(res.capture.url, { sourceKind: 'desktop', windowTitle: sk === 'desktop_virtual' ? '全部显示器桌面' : '主屏桌面' });
        toast(`已捕获桌面 (${res.capture.width}×${res.capture.height})`, 'success');
      } else if (sk === 'focused_window') {
        const res = await api.captureFocused({ format: 'png' });
        loadImageSource(res.capture.url, { sourceKind: 'focused_window', windowTitle: res.window?.title || '焦点窗口' });
        toast(`已捕获焦点窗口「${res.window?.title || ''}」(${res.capture.width}×${res.capture.height})`, 'success');
      } else {
        const res = await api.capture({ window_title: windowTitle.trim(), full: sk === 'window_full' });
        loadImageSource(res.capture.url, { sourceKind: sk, windowTitle: res.window?.title || windowTitle.trim() || '前台窗口' });
        toast(`已捕获「${res.window?.title || '窗口'}」(${res.capture.width}×${res.capture.height})`, 'success');
      }
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      setCountdown(0);
      setCapturing(false);
    }
  };

  const exportCurrentImages = () => {
    const img = imgObjRef.current;
    if (!img) return null;
    const W = img.naturalWidth;
    const H = img.naturalHeight;
    const r = cropRect && cropRect.w >= 4 && cropRect.h >= 4
      ? { x: Math.round(cropRect.x), y: Math.round(cropRect.y), w: Math.round(cropRect.w), h: Math.round(cropRect.h) }
      : { x: 0, y: 0, w: W, h: H };

    const rawCanvas = document.createElement('canvas');
    rawCanvas.width = r.w;
    rawCanvas.height = r.h;
    rawCanvas.getContext('2d').drawImage(img, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
    const rawDataUrl = rawCanvas.toDataURL('image/png');

    let annDataUrl = rawDataUrl;
    if (annotations.length > 0) {
      const annCanvas = document.createElement('canvas');
      annCanvas.width = r.w;
      annCanvas.height = r.h;
      const actx = annCanvas.getContext('2d');
      actx.drawImage(rawCanvas, 0, 0);
      drawAnnotations(actx, annotations, r.x, r.y, Math.max(1, Math.min(2.2, W / 1100)));
      annDataUrl = annCanvas.toDataURL('image/png');
    }
    return {
      raw_base64: rawDataUrl,
      annotated_base64: annDataUrl,
      rect: r,
      hasCrop: Boolean(cropRect && cropRect.w >= 4 && cropRect.h >= 4),
    };
  };

  const runLocalOcr = async () => {
    const exp = exportCurrentImages();
    if (!exp) { toast('请先捕获或导入图片', 'warn'); return; }
    setOcrRunning(true);
    try {
      const res = await api.ocrCapture({ image_base64: exp.raw_base64 });
      if (res.ok) {
        setOcrText(res.text || '');
        setOcrLines(res.lines || []);
        toast(res.text ? `OCR 识别到 ${(res.lines || []).length} 行文字` : '未识别到文字', res.text ? 'success' : 'info');
      } else {
        toast(res.error || 'OCR 识别失败', 'warn');
      }
    } catch (e) { toast(e.message, 'error'); }
    finally { setOcrRunning(false); }
  };

  const addToCollection = async () => {
    if (!activeColId) { toast('请先选择或新建素材袋', 'warn'); return; }
    const exp = exportCurrentImages();
    if (!exp) { toast('请先捕获或导入画面', 'warn'); return; }
    setAddingItem(true);
    try {
      const pixelSamples = annotations
        .filter((a) => a.type === 'pin')
        .map((a) => ({ index: a.index, x: a.x, y: a.y, hex: a.hex, rgb: a.rgb, label: a.label || '' }));

      const res = await api.addCollectionItem(activeColId, {
        title: itemTitle.trim() || `画面 #${(activeCol?.items?.length || 0) + 1}`,
        role: itemRole, // '' by default
        note: itemNote.trim(),
        source_kind: imgMeta?.sourceKind || 'window_client',
        window_title: imgMeta?.windowTitle || '',
        window_size: imgMeta ? { width: imgMeta.width, height: imgMeta.height } : null,
        width: exp.rect.w,
        height: exp.rect.h,
        crop: exp.hasCrop ? exp.rect : null,
        annotations,
        pixel_samples: pixelSamples,
        ocr_text: ocrText,
        ocr_lines: ocrLines,
        raw_base64: exp.raw_base64,
        annotated_base64: exp.annotated_base64,
      });
      setActiveCol(res.collection);
      setCollections((prev) => prev.map((c) => (c.id === res.collection.id ? { ...c, item_count: res.collection.items.length } : c)));
      setItemTitle('');
      setItemNote('');
      toast(`已加入素材袋（共 ${res.collection.items.length} 项）`, 'success');
    } catch (e) { toast(e.message, 'error'); }
    finally { setAddingItem(false); }
  };

  const saveDirectlyToAssets = async () => {
    const exp = exportCurrentImages();
    if (!exp) { toast('请先捕获或导入画面', 'warn'); return; }
    const name = itemTitle.trim() || `crop_${Date.now()}.png`;
    try {
      const res = await api.uploadAssetBase64(name, exp.raw_base64);
      toast(`已直接存入素材库：${res.asset.name}`, 'success');
    } catch (e) { toast(e.message, 'error'); }
  };

  const selectCollection = async (id) => {
    setActiveColId(id);
    try {
      const d = await api.collection(id);
      setActiveCol(d.collection || null);
    } catch (e) { toast(e.message, 'error'); }
  };

  const createNewCollection = async () => {
    const name = window.prompt('请输入新素材袋名称：', `素材袋 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`);
    if (!name || !name.trim()) return;
    try {
      const res = await api.createCollection({ name: name.trim(), project: projectId || 'global', flow_id: bundleFlowId || '', intent: '' });
      await loadCollections(res.collection.id);
      toast(`已新建「${res.collection.name}」`, 'success');
    } catch (e) { toast(e.message, 'error'); }
  };

  const clearCurrentBag = async () => {
    if (!activeCol) return;
    if (activeCol.items?.length && !window.confirm(`确定一键清空「${activeCol.name}」内的全部 ${activeCol.items.length} 张素材？`)) return;
    try {
      const res = await api.clearCollection(activeCol.id, { clear_goal: true });
      setActiveCol(res.collection);
      setBundleGoal('');
      setBundleIntent('');
      await loadCollections(activeCol.id);
      toast('已清空当前素材袋', 'info');
    } catch (e) { toast(e.message, 'error'); }
  };

  const archiveCurrentBag = async () => {
    if (!activeCol) return;
    try {
      const res = await api.archiveCollection(activeCol.id, { create_new: true });
      const nextId = res.next_collection?.id || '';
      await loadCollections(nextId);
      setBundleGoal('');
      setBundleIntent('');
      toast(`已归档「${activeCol.name}」并切换到全新空素材袋`, 'success');
    } catch (e) { toast(e.message, 'error'); }
  };

  const restoreArchivedBag = async (col) => {
    try {
      await api.updateCollection(col.id, { archived: false });
      setShowArchived(false);
      await loadCollections(col.id);
      toast(`已还原素材袋「${col.name}」`, 'success');
    } catch (e) { toast(e.message, 'error'); }
  };

  const promoteItem = async (item) => {
    if (!activeColId) return;
    try {
      const res = await api.promoteCollectionItem(activeColId, item.id, { asset_name: item.title });
      toast(`已收入素材库：${res.asset.name}`, 'success');
      await selectCollection(activeColId);
    } catch (e) { toast(e.message, 'error'); }
  };

  const removeItem = async (itemId) => {
    if (!activeColId) return;
    try {
      const res = await api.deleteCollectionItem(activeColId, itemId);
      setActiveCol(res.collection);
      setCollections((prev) => prev.map((c) => (c.id === res.collection.id ? { ...c, item_count: res.collection.items.length } : c)));
    } catch (e) { toast(e.message, 'error'); }
  };

  const pushBundle = async () => {
    if (!activeCol || !activeCol.items?.length) {
      toast('素材袋为空，请先捕获并添加至少一条素材', 'warn');
      return;
    }
    setPushing(true);
    try {
      let hwnd = 0;
      let agentId = selectedAgentId;
      if (selectedAgentId.startsWith('raw_hwnd_')) {
        hwnd = Number(selectedAgentId.slice('raw_hwnd_'.length)) || 0;
        agentId = '';
      }
      const res = await api.pushCollection(activeCol.id, {
        intent: bundleIntent, // '' by default -> clean image paths only!
        goal: bundleGoal,
        flow_id: bundleFlowId,
        project: projectId || activeCol.project || 'global',
        delivery,
        agent_id: agentId,
        hwnd,
        auto_submit: autoSubmit,
      });
      toast(res.message || '已推送至本机 Agent', 'success');
    } catch (e) { toast(e.message, 'error'); }
    finally { setPushing(false); }
  };

  const togglePin = async () => {
    const next = !alwaysOnTop;
    setAlwaysOnTop(next);
    await window.meoDesktop?.setCollectorAlwaysOnTop?.(next);
  };

  const onUploadLocalFile = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadImageSource(String(reader.result || ''), { sourceKind: 'upload', windowTitle: file.name });
    reader.readAsDataURL(file);
  };

  const hk = config?.settings?.hotkeys || {};
  const hkTarget = hk.capture_target || 'Ctrl+Alt+1';
  const hkFocused = hk.capture_focused || 'Ctrl+Alt+2';
  const hkFocusedAdd = hk.capture_focused_add || 'Ctrl+Alt+3';

  const pinCount = useMemo(() => annotations.filter((a) => a.type === 'pin').length, [annotations]);
  const stagedCount = activeCol?.items?.length || 0;

  const agentSelectOptions = useMemo(() => {
    const opts = [];
    for (const a of agents) {
      const tag = a.kind === 'cli' ? 'CLI' : (a.kind === 'webhook' ? 'Webhook' : (a.running ? '运行中窗口' : '未启动'));
      opts.push({
        value: a.id,
        label: `[${tag}] ${a.name}${a.window_title && a.window_title !== a.name ? ` — ${a.window_title.slice(0, 36)}` : ''}`,
      });
    }
    for (const w of agentWindows) {
      if (agents.some((a) => a.kind === 'window' && Number(a.hwnd) === Number(w.hwnd))) continue;
      opts.push({ value: `raw_hwnd_${w.hwnd}`, label: `[桌面窗口] ${w.title.slice(0, 48)}` });
    }
    return opts;
  }, [agents, agentWindows]);

  const canvasStyle = useMemo(() => {
    if (!imgMeta || zoomMode === 'fit') return undefined;
    const z = Number(zoomMode) || 1;
    return {
      width: `${Math.round(imgMeta.width * z)}px`,
      height: `${Math.round(imgMeta.height * z)}px`,
      maxWidth: 'none',
      maxHeight: 'none',
    };
  }, [imgMeta, zoomMode]);

  return (
    <div className={`collector-window ${standalone ? 'standalone' : ''}`}>
      {/* Window Header */}
      <header className="cw-header">
        <div className="row gap-10 min-w-0">
          <div className="brand-mark"><Layers size={15} /></div>
          <div>
            <div className="cw-title">素材快速收集台</div>
            <div className="cw-sub">独立窗口 · 支持任意游戏内全局快捷键抓取，批量打包推送至本机 Agent</div>
          </div>
        </div>

        <div className="cw-hotkey-pills" title="全局 OS 级快捷键：在游戏或任意目标窗口内直接按下即可触发，可在主窗口「设置 → 快捷键」自定义">
          <Keyboard size={13} className="muted-icon" />
          <span className="hk-pill"><b>{hkTarget}</b> 截目标</span>
          <span className="hk-pill"><b>{hkFocused}</b> 截焦点</span>
          <span className="hk-pill accent"><b>{hkFocusedAdd}</b> 截焦点直入袋</span>
        </div>

        <div className="row gap-6">
          {window.meoDesktop?.setCollectorAlwaysOnTop && (
            <button className={`icon-btn ${alwaysOnTop ? 'active' : ''}`} onClick={togglePin} title={alwaysOnTop ? '取消窗口置顶' : '窗口置顶'}>
              {alwaysOnTop ? <Pin size={15} /> : <PinOff size={15} />}
            </button>
          )}
          <button className="icon-btn" onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))} title="切换浅色 / 暗色主题">
            {theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          {onClose && (
            <button className="icon-btn" onClick={onClose} title="关闭"><X size={16} /></button>
          )}
        </div>
      </header>

      {/* Capture Source & Bag Selector Bar */}
      <div className="cw-toolbar">
        <div className="row gap-8 flex-1 min-w-0" style={{ flexWrap: 'wrap' }}>
          <Select style={{ width: 158 }} value={sourceKind} onChange={(e) => setSourceKind(e.target.value)}>
            <option value="window_client">目标窗口客户区</option>
            <option value="window_full">目标窗口完整画面</option>
            <option value="focused_window">当前焦点窗口</option>
            <option value="desktop">整个桌面（主屏）</option>
            <option value="desktop_virtual">全部显示器桌面</option>
          </Select>

          {(sourceKind === 'window_client' || sourceKind === 'window_full') && (
            <div style={{ width: 260, minWidth: 160 }}>
              <WindowSelectInput
                value={windowTitle}
                options={windows}
                placeholder="选择目标窗口（留空=前台）"
                onChange={(e) => setWindowTitle(e.target.value)}
              />
            </div>
          )}

          <Select style={{ width: 88 }} value={String(delaySec)} onChange={(e) => setDelaySec(Number(e.target.value) || 0)} title="延迟截图倒计时">
            <option value="0">立即截</option>
            <option value="2">延时 2s</option>
            <option value="3">延时 3s</option>
          </Select>

          <button className="btn primary" disabled={capturing} onClick={() => doCapture()} title={`快捷键 ${hkTarget}`}>
            {capturing ? <Loader2 size={14} className="spin" /> : (sourceKind.startsWith('desktop') ? <Monitor size={14} /> : <Camera size={14} />)}
            {countdown > 0 ? `${countdown}s…` : '捕获画面'}
          </button>

          <button
            className="btn"
            disabled={capturing}
            onClick={() => doCapture('focused_window')}
            title={`截取当前焦点窗口画面（全局快捷键 ${hkFocused}，在游戏内按 ${hkFocusedAdd} 可直接入袋）`}
          >
            <Crosshair size={14} /> 截焦点窗口
          </button>

          <button className="btn" onClick={() => fileRef.current?.click()} title="从本地导入图片（或直接 Ctrl+V 粘贴）">
            <Upload size={14} /> 导入图
          </button>
          <input ref={fileRef} type="file" accept="image/*" style={{ display: 'none' }} onChange={onUploadLocalFile} />
          <button className="icon-btn" onClick={refreshWindows} title="刷新窗口列表"><RefreshCw size={14} /></button>
        </div>

        <div className="row gap-6">
          <Select
            style={{ width: 190 }}
            value={activeColId}
            onChange={(e) => selectCollection(e.target.value)}
            title="切换当前素材袋"
          >
            {collections.map((c) => (
              <option key={c.id} value={c.id}>{c.name} ({c.item_count ?? 0})</option>
            ))}
          </Select>
          <button className="icon-btn" onClick={createNewCollection} title="新建素材袋"><FolderPlus size={15} /></button>
          <button
            className={`btn small ${showArchived ? 'primary' : ''}`}
            onClick={() => setShowArchived((v) => !v)}
            title="查看或还原已归档的历史素材袋"
          >
            <Archive size={13} /> 归档 ({archivedCollections.length})
          </button>
        </div>
      </div>

      {/* Main Spacious Split Workspace */}
      <div className="cw-main">
        {/* Left/Center: Big Clear Interactive Canvas */}
        <section className="cw-canvas-col">
          <div className="cw-canvas-bar">
            <div className="row gap-4" style={{ flexWrap: 'wrap' }}>
              <button className={`btn small ${tool === 'crop' ? 'primary' : 'ghost'}`} onClick={() => setTool('crop')}>
                <Crop size={13} /> 裁剪
              </button>
              <button className={`btn small ${tool === 'box' ? 'primary' : 'ghost'}`} onClick={() => setTool('box')}>
                <Square size={13} /> 标框
              </button>
              <button className={`btn small ${tool === 'arrow' ? 'primary' : 'ghost'}`} onClick={() => setTool('arrow')}>
                <ArrowUpRight size={13} /> 箭头
              </button>
              <button className={`btn small ${tool === 'pin' ? 'primary' : 'ghost'}`} onClick={() => setTool('pin')}>
                <Pipette size={13} /> 标号取色{pinCount ? ` (${pinCount})` : ''}
              </button>
              <button className={`btn small ${tool === 'text' ? 'primary' : 'ghost'}`} onClick={() => setTool('text')}>
                <Type size={13} /> 文字
              </button>
              <div className="color-swatches ml-6">
                {COLORS.map((c) => (
                  <button key={c} type="button" className={`color-dot ${color === c ? 'active' : ''}`} style={{ background: c }} onClick={() => setColor(c)} />
                ))}
              </div>
            </div>

            <div className="row gap-4">
              <button className="btn small ghost" disabled={!imgMeta} onClick={() => setZoomMode('fit')} title="自适应缩放">
                <Maximize2 size={13} /> 适应
              </button>
              <button className="btn small ghost" disabled={!imgMeta} onClick={() => setZoomMode(1)} title="1:1 原图尺寸">
                100%
              </button>
              <button className="icon-btn tiny" disabled={!imgMeta} onClick={() => setZoomMode((z) => Math.max(0.25, (typeof z === 'number' ? z : 1) - 0.25))} title="缩小">
                <ZoomOut size={14} />
              </button>
              <button className="icon-btn tiny" disabled={!imgMeta} onClick={() => setZoomMode((z) => Math.min(4, (typeof z === 'number' ? z : 1) + 0.25))} title="放大">
                <ZoomIn size={14} />
              </button>
              <button className="icon-btn tiny" disabled={!annotations.length} onClick={() => setAnnotations((a) => a.slice(0, -1))} title="撤销上一标注">
                <Undo2 size={14} />
              </button>
              <button className="icon-btn tiny" disabled={!annotations.length && !cropRect} onClick={() => { setAnnotations([]); setCropRect(null); }} title="清空裁剪与标注">
                <Trash2 size={14} />
              </button>
              <button className="btn small" disabled={!imgMeta || ocrRunning} onClick={runLocalOcr} title="Windows 本地 OCR 试读当前画面/选区">
                {ocrRunning ? <Loader2 size={12} className="spin" /> : <ScanText size={13} />} OCR 试读
              </button>
            </div>
          </div>

          <div className="cw-stage">
            {!imgSrc ? (
              <div className="shot-placeholder">
                <Camera size={36} className="muted-icon mb-8" />
                <div style={{ fontSize: 14, fontWeight: 500 }}>按全局快捷键或在上方点击捕获，开始收集素材</div>
                <div className="muted-sm mt-8">
                  在任意游戏窗口中按 <code>{hkFocused}</code> 截取当前焦点窗口到画布，按 <code>{hkFocusedAdd}</code> 直接截取并加入素材袋
                </div>
                <div className="muted-sm mt-4">也支持直接 <code>Ctrl+V</code> 粘贴剪贴板截图</div>
              </div>
            ) : (
              <canvas
                ref={canvasRef}
                className="collector-canvas"
                style={canvasStyle}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerLeave={() => setHoverInfo(null)}
              />
            )}
          </div>

          <div className="cw-statusbar">
            <span>
              {imgMeta ? `${imgMeta.windowTitle || '画面'} · ${imgMeta.width}×${imgMeta.height}` : '未载入图片'}
            </span>
            <span>
              {hoverInfo ? `像素 (${hoverInfo.x}, ${hoverInfo.y})  ${hoverInfo.hex}` : '移动鼠标查看坐标与色值'}
            </span>
            <span>
              {cropRect ? `裁剪选区 ${Math.round(cropRect.x)},${Math.round(cropRect.y)},${Math.round(cropRect.w)},${Math.round(cropRect.h)}` : '未裁剪（将保存整图）'}
            </span>
          </div>
        </section>

        {/* Right Spacious Panel */}
        <aside className="cw-side">
          <div className="collector-side-tabs">
            <button className={rightTab === 'capture' ? 'active' : ''} onClick={() => setRightTab('capture')}>
              <Plus size={13} /> 编辑当前图
            </button>
            <button className={rightTab === 'bundle' ? 'active' : ''} onClick={() => setRightTab('bundle')}>
              <Layers size={13} /> 素材袋 ({stagedCount})
            </button>
          </div>

          {showArchived ? (
            <div className="cw-side-body">
              <div className="row justify-between mb-6">
                <strong>已归档素材袋 ({archivedCollections.length})</strong>
                <button className="btn tiny" onClick={() => setShowArchived(false)}>返回当前</button>
              </div>
              {archivedCollections.length === 0 ? (
                <div className="empty-hint p-16">暂无已归档的历史素材袋。</div>
              ) : (
                <div className="staged-list">
                  {archivedCollections.map((c) => (
                    <div key={c.id} className="staged-card">
                      <div className="staged-info">
                        <div className="row justify-between">
                          <strong className="staged-title">{c.name}</strong>
                          <span className="tag">{c.item_count} 张</span>
                        </div>
                        <div className="muted-sm mt-4">归档于 {formatAgo(c.archived_at || c.updated_at)}</div>
                        <div className="row gap-6 mt-6">
                          <button className="btn tiny primary" onClick={() => restoreArchivedBag(c)}>
                            <RotateCcw size={11} /> 还原使用
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : rightTab === 'capture' ? (
            <div className="cw-side-body">
              <div className="field">
                <label>素材名称（可选）</label>
                <input
                  className="input"
                  value={itemTitle}
                  onChange={(e) => setItemTitle(e.target.value)}
                  placeholder="留空自动按序号命名"
                />
              </div>

              <div className="field">
                <label>素材用途（可选，默认不指定）</label>
                <Select value={itemRole} onChange={(e) => setItemRole(e.target.value)}>
                  {ROLE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              </div>

              <div className="field">
                <label>备注说明（可选）</label>
                <textarea
                  className="textarea"
                  rows={4}
                  value={itemNote}
                  onChange={(e) => setItemNote(e.target.value)}
                  placeholder="可留空，或简要说明这张图里的元素、需要关注的位置…"
                />
              </div>

              {(cropRect || annotations.some((a) => a.type === 'pin')) && (
                <div className="collector-meta-box">
                  {cropRect && (
                    <div className="meta-line">
                      <span>裁剪：<code>{Math.round(cropRect.x)},{Math.round(cropRect.y)},{Math.round(cropRect.w)},{Math.round(cropRect.h)}</code></span>
                      <span className="muted-sm">中心 ({Math.round(cropRect.x + cropRect.w / 2)}, {Math.round(cropRect.y + cropRect.h / 2)})</span>
                    </div>
                  )}
                  {annotations.filter((a) => a.type === 'pin').map((p) => (
                    <div key={p.index} className="meta-line">
                      <span className="row gap-4">
                        <span className="swatch-mini" style={{ background: p.hex || '#000' }} />
                        <span>#{p.index} <code>({p.x},{p.y})</code> <code>{p.hex}</code></span>
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {ocrText && (
                <div className="field">
                  <label>本地 OCR 试读文本</label>
                  <textarea className="textarea mono" rows={3} value={ocrText} onChange={(e) => setOcrText(e.target.value)} />
                </div>
              )}

              <div className="row gap-8 mt-6">
                <button className="btn primary flex-1" disabled={!imgMeta || addingItem} onClick={addToCollection}>
                  {addingItem ? <Loader2 size={14} className="spin" /> : <Plus size={14} />} 加入素材袋 ({stagedCount})
                </button>
                <button className="btn" disabled={!imgMeta} onClick={saveDirectlyToAssets} title="直接将干净无标注的原裁剪图存为素材库文件">
                  <ImageIcon size={14} /> 存素材库
                </button>
              </div>

              <div className="row justify-between mt-auto pt-8" style={{ borderTop: '1px solid var(--border)' }}>
                <span className="muted-sm">已收集 {stagedCount} 张素材</span>
                <button className="btn small accent" disabled={stagedCount === 0} onClick={() => setRightTab('bundle')}>
                  <Send size={12} /> 前往素材袋推送
                </button>
              </div>
            </div>
          ) : (
            <div className="cw-side-body">
              {/* Bag quick management: Clear & Archive */}
              <div className="bag-actions-bar">
                <span className="text-sm" style={{ fontWeight: 600 }}>
                  {activeCol?.name || '当前素材袋'}（{stagedCount} 张）
                </span>
                <div className="row gap-4">
                  <button
                    className="btn tiny"
                    disabled={!activeCol || stagedCount === 0}
                    onClick={archiveCurrentBag}
                    title="保留本批素材到归档库，并立即切换到一个全新空白素材袋"
                  >
                    <Archive size={11} /> 一键归档
                  </button>
                  <button
                    className="btn tiny danger ghost"
                    disabled={!activeCol || stagedCount === 0}
                    onClick={clearCurrentBag}
                    title="清空当前素材袋内所有图片，重新开始收集"
                  >
                    <Eraser size={11} /> 一键清空
                  </button>
                </div>
              </div>

              <div className="staged-list cw-staged-scroll">
                {stagedCount === 0 ? (
                  <div className="empty-hint p-16">
                    当前素材袋为空。<br />
                    点击左上方捕获画面，或在任意游戏窗口按 <code>{hkFocusedAdd}</code> 直接截取并加入素材袋。
                  </div>
                ) : (
                  activeCol.items.map((it, idx) => (
                    <div key={it.id} className="staged-card">
                      <img
                        src={it.annotated_url || it.raw_url}
                        alt={it.title}
                        className="staged-thumb large"
                        title="点击载入到大画布查看"
                        onClick={() => {
                          loadImageSource(it.annotated_url || it.raw_url, { sourceKind: it.source_kind, windowTitle: it.window_title || it.title });
                          setRightTab('capture');
                        }}
                      />
                      <div className="staged-info">
                        <div className="row justify-between gap-4">
                          <strong className="staged-title" title={it.title}>{idx + 1}. {it.title}</strong>
                          {it.role && ROLE_BADGE[it.role] && <span className="tag">{ROLE_BADGE[it.role]}</span>}
                        </div>
                        {it.crop && (
                          <div className="muted-sm mono">{it.crop.x},{it.crop.y},{it.crop.w},{it.crop.h}</div>
                        )}
                        {it.note && <div className="staged-note">{it.note}</div>}
                        <div className="row gap-4 mt-4">
                          {it.promoted_asset ? (
                            <span className="tag ok"><Check size={10} /> {it.promoted_asset}</span>
                          ) : (
                            <button className="btn tiny" onClick={() => promoteItem(it)} title="将干净原裁剪图转存到素材库">
                              <ImageIcon size={10} /> 入素材库
                            </button>
                          )}
                          <button className="icon-btn micro danger" style={{ marginLeft: 'auto' }} onClick={() => removeItem(it.id)} title="移除">
                            <X size={11} />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="push-box">
                <div className="field">
                  <label>推送意图（可选，默认仅传图片路径由你自由描述）</label>
                  <Select value={bundleIntent} onChange={(e) => setBundleIntent(e.target.value)}>
                    {INTENT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </Select>
                </div>

                {bundleIntent && (
                  <div className="field">
                    <label>关联任务流（可选）</label>
                    <Select value={bundleFlowId} onChange={(e) => setBundleFlowId(e.target.value)}>
                      <option value="">不限定</option>
                      {flows.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </Select>
                  </div>
                )}

                <div className="field">
                  <label>整体需求说明（可选，也可推送后在 Agent 输入框直接补充）</label>
                  <textarea
                    className="textarea"
                    rows={2}
                    value={bundleGoal}
                    onChange={(e) => setBundleGoal(e.target.value)}
                    placeholder="留空则只把图片位置粘贴到 Agent，由你直接在对话框继续输入需求…"
                  />
                </div>

                <div className="grid-2 gap-6">
                  <div className="field">
                    <label>推送方式</label>
                    <Select value={delivery} onChange={(e) => setDelivery(e.target.value)}>
                      <option value="window_paste">窗口直推粘贴</option>
                      <option value="cli_exec">CLI 后台直推</option>
                      <option value="clipboard_mcp">仅复制 + MCP</option>
                      <option value="mcp_queue">仅入 MCP 队列</option>
                    </Select>
                  </div>
                  <div className="field">
                    <label className="row justify-between">
                      <span>目标本机 Agent</span>
                      <button type="button" className="link-btn" onClick={() => loadAgents(true)}>
                        {discovering ? '探测中…' : '刷新'}
                      </button>
                    </label>
                    <Select value={selectedAgentId} onChange={(e) => setSelectedAgentId(e.target.value)}>
                      {agentSelectOptions.length === 0 && <option value="">未检测到窗口（将降级剪贴板）</option>}
                      {agentSelectOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </Select>
                  </div>
                </div>

                {delivery === 'window_paste' && (
                  <>
                    <label className="switch-inline mt-4">
                      <input type="checkbox" checked={autoSubmit} onChange={(e) => setAutoSubmit(e.target.checked)} />
                      <span>聚焦粘贴后自动按 Enter 发送</span>
                    </label>
                    <div className="muted-sm">
                      窗口直推模式不会要求 Agent 调用回写接口，直接在 Agent 对话框查看结果即可。
                    </div>
                  </>
                )}

                <button className="btn accent w-full mt-6" disabled={stagedCount === 0 || pushing} onClick={pushBundle}>
                  {pushing ? <Loader2 size={14} className="spin" /> : <Sparkles size={14} />}
                  推送全部 {stagedCount} 张素材给本机 Agent
                </button>
              </div>
            </div>
          )}
        </aside>
      </div>

      <div className="toast-stack">
        {toasts.map((t) => <div key={t.id} className={`toast ${t.type}`}>{t.message}</div>)}
      </div>
    </div>
  );
}
