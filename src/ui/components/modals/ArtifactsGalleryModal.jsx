import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X, BookmarkCheck, MapPin, Image as ImageIcon, Download, Copy, RefreshCw,
  ZoomIn, ZoomOut, Maximize2, ChevronLeft, ChevronRight, Columns,
} from 'lucide-react';
import { api } from '../../api.js';
import { formatTime } from '../../helpers.js';

function formatDateTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function cleanPinLabel(p, idx) {
  const raw = String(p?.data?.name || p?.title || `标点 #${idx + 1}`).trim();
  return raw.includes(`#${idx + 1}`) ? raw : `#${idx + 1} ${raw}`;
}

export default function ArtifactsGalleryModal({
  initialRunId = '',
  onClose,
  toast,
}) {
  const [runs, setRuns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedRunId, setSelectedRunId] = useState(initialRunId || '');
  const [selectedArtifactId, setSelectedArtifactId] = useState('');
  const [regionFilter, setRegionFilter] = useState('all');
  const [layoutMode, setLayoutMode] = useState('split'); // 'split' | 'gallery' | 'map'
  const [lightboxIdx, setLightboxIdx] = useState(-1);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef(null);
  const mapWrapRef = useRef(null);

  const loadRecent = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.recentArtifacts();
      const list = Array.isArray(res?.runs) ? res.runs : [];
      setRuns(list);
      setSelectedRunId((prev) => {
        if (prev && list.some((r) => r.run_id === prev)) return prev;
        if (initialRunId && list.some((r) => r.run_id === initialRunId)) return initialRunId;
        return list[0]?.run_id || '';
      });
    } catch (e) {
      toast?.(`加载运行成果失败：${e.message}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [initialRunId, toast]);

  useEffect(() => {
    void loadRecent();
  }, [loadRecent]);

  const activeRun = useMemo(
    () => runs.find((r) => r.run_id === selectedRunId) || runs[0] || null,
    [runs, selectedRunId],
  );

  const allArtifacts = useMemo(() => activeRun?.artifacts || [], [activeRun]);

  const regions = useMemo(() => {
    const map = new Map();
    for (const a of allArtifacts) {
      const reg = a?.data?.region;
      if (!reg) continue;
      if (!map.has(reg)) map.set(reg, a?.data?.regionName || reg);
    }
    return [...map.entries()];
  }, [allArtifacts]);

  const filteredArtifacts = useMemo(() => {
    if (regionFilter === 'all') return allArtifacts;
    return allArtifacts.filter((a) => a?.data?.region === regionFilter);
  }, [allArtifacts, regionFilter]);

  const pinArtifacts = useMemo(
    () => filteredArtifacts.filter((a) => a?.data && Number.isFinite(Number(a.data.x)) && Number.isFinite(Number(a.data.y))),
    [filteredArtifacts],
  );

  const imageArtifacts = useMemo(
    () => filteredArtifacts.filter((a) => a?.data?.url),
    [filteredArtifacts],
  );

  const activeMapUrl = useMemo(() => {
    const withMap = pinArtifacts.find((p) => p.mapPreviewUrl);
    return api.authUrl(withMap?.mapPreviewUrl || '');
  }, [pinArtifacts]);

  const worldSize = useMemo(() => {
    const ws = Number(pinArtifacts[0]?.data?.worldSize || 8192);
    return Number.isFinite(ws) && ws > 256 ? ws : 8192;
  }, [pinArtifacts]);

  const fitPins = useCallback(() => {
    if (!pinArtifacts.length) {
      setZoom(1);
      setPan({ x: 0, y: 0 });
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of pinArtifacts) {
      const x = Number(p.data.x), y = Number(p.data.y);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    const span = Math.max(1600, (maxX - minX) * 2.1, (maxY - minY) * 2.1);
    const nextZoom = Math.max(1, Math.min(5, worldSize / span));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    setZoom(nextZoom);
    setPan({ x: worldSize / 2 - cx, y: worldSize / 2 - cy });
  }, [pinArtifacts, worldSize]);

  useEffect(() => {
    setRegionFilter('all');
    setSelectedArtifactId('');
    setLightboxIdx(-1);
  }, [selectedRunId]);

  useEffect(() => {
    fitPins();
  }, [fitPins]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (lightboxIdx >= 0) setLightboxIdx(-1);
        else onClose?.();
      } else if (lightboxIdx >= 0) {
        if (e.key === 'ArrowLeft') setLightboxIdx((i) => Math.max(0, i - 1));
        else if (e.key === 'ArrowRight') setLightboxIdx((i) => Math.min(imageArtifacts.length - 1, i + 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightboxIdx, imageArtifacts.length, onClose]);

  const viewW = worldSize / zoom;
  const viewH = worldSize / zoom;
  const viewX = (worldSize - viewW) / 2 - pan.x;
  const viewY = (worldSize - viewH) / 2 - pan.y;

  const handleWheel = (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.24 : 0.80;
    setZoom((z) => Math.max(0.9, Math.min(10, z * factor)));
  };

  const handleMouseDown = (e) => {
    if (e.button !== 0) return;
    dragRef.current = { sx: e.clientX, sy: e.clientY, orig: { ...pan } };
  };

  const handleMouseMove = (e) => {
    if (!dragRef.current || !mapWrapRef.current) return;
    const rect = mapWrapRef.current.getBoundingClientRect();
    const scale = viewW / Math.max(1, rect.width);
    setPan({
      x: dragRef.current.orig.x + (e.clientX - dragRef.current.sx) * scale,
      y: dragRef.current.orig.y + (e.clientY - dragRef.current.sy) * scale,
    });
  };

  const handleMouseUp = () => { dragRef.current = null; };

  const copyCoord = (a) => {
    const d = a?.data || {};
    const txt = `${d.regionName || d.region || ''} (${Math.round(Number(d.x))}, ${Math.round(Number(d.y))}) ${a.title || ''}`.trim();
    try {
      navigator.clipboard?.writeText(txt);
      toast?.(`已复制标点坐标：${txt}`, 'info');
    } catch { /* ignore */ }
  };

  const openLightboxFor = (artifact) => {
    const idx = imageArtifacts.findIndex((x) => x.id === artifact.id);
    if (idx >= 0) setLightboxIdx(idx);
  };

  const markerR = Math.max(34, 96 / zoom);
  const strokeW = Math.max(8, 22 / zoom);
  const labelFontSize = Math.max(40, 112 / zoom);
  const hasPins = pinArtifacts.length > 0;
  const effectiveLayout = !hasPins ? 'gallery' : layoutMode;
  const lightboxArt = lightboxIdx >= 0 ? imageArtifacts[lightboxIdx] : null;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && lightboxIdx < 0) onClose?.(); }}>
      <div className="modal studio">
        <div className="modal-head">
          <span className="modal-icon"><BookmarkCheck size={17} /></span>
          <div className="modal-head-text">
            <div className="modal-title">发现成果与地图标点看板</div>
            <div className="modal-sub">查看历次运行捕获的现场高清截图、离线大地图标点分布，并支持一键导出 MeoMarks / GeoJSON / JSON / CSV</div>
          </div>
          <div className="row gap-6">
            <button className="icon-btn" onClick={loadRecent} disabled={loading} title="刷新成果列表">
              <RefreshCw size={15} />
            </button>
            <button className="icon-btn" onClick={onClose} title="关闭"><X size={16} /></button>
          </div>
        </div>

        <div className="studio-body">
          {/* Left Run History Sidebar */}
          <aside className="studio-sidebar narrow">
            <div className="studio-list-head">
              <span>历史成果记录</span>
              <span className="studio-pill">{runs.length}</span>
            </div>
            <div className="studio-list">
              {loading && <div className="muted-sm p-8">加载中...</div>}
              {!loading && runs.length === 0 && (
                <div className="muted-sm p-8" style={{ lineHeight: 1.6 }}>
                  暂无运行成果记录。运行扫图或包含 <code>meo.emitArtifact</code> 的任务流后，标点与现场截图会自动保存于此。
                </div>
              )}
              {runs.map((r) => {
                const active = activeRun?.run_id === r.run_id;
                return (
                  <div
                    key={r.run_id}
                    className={`studio-list-item ${active ? 'active' : ''}`}
                    onClick={() => setSelectedRunId(r.run_id)}
                  >
                    <div className="studio-list-title" title={r.flow_name}>{r.flow_name || r.run_id}</div>
                    <div className="studio-list-meta">
                      <span>{formatDateTime(r.updated_at)}</span>
                      <span className={`studio-pill ${r.pinCount > 0 ? 'cyan' : ''}`}>
                        {r.pinCount > 0 ? `${r.pinCount} 标点` : `${r.count} 项`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </aside>

          {/* Right Workspace */}
          <div className="studio-main">
            {activeRun ? (
              <>
                <div className="studio-toolbar">
                  <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                    {regions.length > 1 ? (
                      <>
                        <button className={`btn tiny ${regionFilter === 'all' ? 'primary' : 'ghost'}`} onClick={() => setRegionFilter('all')}>
                          全部区域 ({allArtifacts.length})
                        </button>
                        {regions.map(([regId, regName]) => (
                          <button
                            key={regId}
                            className={`btn tiny ${regionFilter === regId ? 'primary' : 'ghost'}`}
                            onClick={() => setRegionFilter(regId)}
                          >
                            {regName}
                          </button>
                        ))}
                      </>
                    ) : (
                      <div className="row gap-8">
                        <span style={{ fontWeight: 700, fontSize: 13 }}>{activeRun.flow_name}</span>
                        <span className="studio-pill purple">{filteredArtifacts.length} 项成果</span>
                        {hasPins && <span className="studio-pill cyan">{pinArtifacts.length} 处地图标点</span>}
                      </div>
                    )}
                  </div>

                  <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
                    {hasPins && (
                      <div className="studio-seg">
                        <button className={effectiveLayout === 'split' ? 'active' : ''} onClick={() => setLayoutMode('split')}>
                          <Columns size={12} /> 分屏
                        </button>
                        <button className={effectiveLayout === 'map' ? 'active' : ''} onClick={() => setLayoutMode('map')}>
                          <MapPin size={12} /> 大地图
                        </button>
                        <button className={effectiveLayout === 'gallery' ? 'active' : ''} onClick={() => setLayoutMode('gallery')}>
                          <ImageIcon size={12} /> 截图画廊
                        </button>
                      </div>
                    )}
                    <div className="row gap-4">
                      {hasPins && (
                        <a
                          className="btn tiny primary"
                          href={api.exportRunArtifactsUrl(activeRun.run_id, 'meomarks')}
                          download={`${activeRun.run_id}.meomarks.json`}
                        >
                          <MapPin size={11} /> 导出地图标点
                        </a>
                      )}
                      <a
                        className="btn tiny"
                        href={api.exportRunArtifactsUrl(activeRun.run_id, 'json')}
                        download={`${activeRun.run_id}_artifacts.json`}
                      >
                        <Download size={11} /> JSON
                      </a>
                      <a
                        className="btn tiny"
                        href={api.exportRunArtifactsUrl(activeRun.run_id, 'csv')}
                        download={`${activeRun.run_id}_artifacts.csv`}
                      >
                        <Download size={11} /> CSV
                      </a>
                    </div>
                  </div>
                </div>

                <div style={{ flex: 1, display: 'flex', minHeight: 0, overflow: 'hidden' }}>
                  {/* Interactive Map Pane */}
                  {hasPins && (effectiveLayout === 'split' || effectiveLayout === 'map') && (
                    <div
                      className="studio-map-wrap"
                      style={{
                        flex: effectiveLayout === 'map' ? 1 : '0 0 54%',
                        borderRight: effectiveLayout === 'split' ? '1px solid var(--border)' : 'none',
                      }}
                    >
                      <div
                        ref={mapWrapRef}
                        onWheel={handleWheel}
                        onMouseDown={handleMouseDown}
                        onMouseMove={handleMouseMove}
                        onMouseUp={handleMouseUp}
                        onMouseLeave={handleMouseUp}
                        style={{ width: '100%', height: '100%', cursor: 'grab' }}
                      >
                        <svg
                          width="100%"
                          height="100%"
                          viewBox={`${viewX} ${viewY} ${viewW} ${viewH}`}
                          preserveAspectRatio="xMidYMid meet"
                        >
                          {activeMapUrl && (
                            <image href={activeMapUrl} x={0} y={0} width={worldSize} height={worldSize} opacity={0.96} />
                          )}
                          <rect x={0} y={0} width={worldSize} height={worldSize} fill="none" stroke="rgba(148,163,184,0.22)" strokeWidth={strokeW} />
                          {pinArtifacts.length > 1 && (
                            <polyline
                              fill="none"
                              stroke="#38bdf8"
                              strokeOpacity={0.65}
                              strokeWidth={strokeW * 0.9}
                              strokeDasharray={`${strokeW * 3} ${strokeW * 2}`}
                              points={pinArtifacts.map((p) => `${Number(p.data.x)},${Number(p.data.y)}`).join(' ')}
                            />
                          )}
                          {pinArtifacts.map((p, idx) => {
                            const x = Number(p.data.x);
                            const y = Number(p.data.y);
                            const isSel = selectedArtifactId === p.id;
                            const r = isSel ? markerR * 1.25 : markerR;
                            return (
                              <g
                                key={p.id}
                                onClick={(e) => { e.stopPropagation(); setSelectedArtifactId(p.id); }}
                                onDoubleClick={(e) => { e.stopPropagation(); openLightboxFor(p); }}
                                style={{ cursor: 'pointer' }}
                              >
                                <circle cx={x} cy={y} r={r * 1.75} fill={isSel ? 'rgba(245,158,11,0.34)' : 'rgba(239,68,68,0.26)'} />
                                <circle
                                  cx={x}
                                  cy={y}
                                  r={r}
                                  fill={isSel ? '#f59e0b' : '#ef4444'}
                                  stroke="#ffffff"
                                  strokeWidth={strokeW * 0.75}
                                />
                                <text
                                  x={x}
                                  y={y + r * 0.36}
                                  textAnchor="middle"
                                  fill="#ffffff"
                                  fontSize={r * 1.1}
                                  fontWeight="800"
                                >
                                  {idx + 1}
                                </text>
                                <text
                                  x={x}
                                  y={y - r * 1.45}
                                  textAnchor="middle"
                                  fill="#ffffff"
                                  fontSize={labelFontSize}
                                  fontWeight="700"
                                  style={{ paintOrder: 'stroke', stroke: 'rgba(2,6,23,0.9)', strokeWidth: labelFontSize * 0.24, strokeLinejoin: 'round' }}
                                >
                                  {cleanPinLabel(p, idx)}
                                </text>
                              </g>
                            );
                          })}
                        </svg>
                      </div>

                      <div className="studio-map-controls">
                        <button onClick={() => setZoom((z) => Math.min(10, z * 1.3))} title="放大"><ZoomIn size={13} /></button>
                        <button onClick={() => setZoom((z) => Math.max(0.9, z * 0.77))} title="缩小"><ZoomOut size={13} /></button>
                        <button onClick={fitPins} title="自适应标点视野"><Maximize2 size={13} /> 适应</button>
                      </div>
                      <div className="studio-map-hud">
                        滚轮缩放 / 拖拽平移 · 单击红点定位卡片 · 双击看原图 ({zoom.toFixed(1)}x)
                      </div>
                    </div>
                  )}

                  {/* Screenshot & Pin Cards */}
                  {(effectiveLayout === 'split' || effectiveLayout === 'gallery') && (
                    <div className={`artifact-gallery ${effectiveLayout === 'gallery' ? 'grid-multi' : ''}`}>
                      {filteredArtifacts.map((a, idx) => {
                        const d = (a?.data && typeof a.data === 'object') ? a.data : {};
                        const isPin = Number.isFinite(Number(d.x)) && Number.isFinite(Number(d.y));
                        const isSel = selectedArtifactId === a.id;
                        return (
                          <article
                            key={a.id}
                            className={`artifact-card ${isSel ? 'selected' : ''}`}
                            onClick={() => setSelectedArtifactId(a.id)}
                          >
                            {d.url && (
                              <div
                                className="artifact-thumb"
                                onClick={(e) => { e.stopPropagation(); openLightboxFor(a); }}
                                title="点击放大查看高清现场截图"
                              >
                                <img src={d.url} alt={a.title} />
                                <span className="artifact-thumb-badge">
                                  #{idx + 1}{d.source ? ` · ${d.source}` : ''}
                                </span>
                                <span className="artifact-thumb-zoom">
                                  <ZoomIn size={12} /> 点击放大
                                </span>
                              </div>
                            )}

                            <div className="artifact-card-body">
                              <div className="artifact-card-head">
                                <span className="artifact-card-title">{a.title}</span>
                                <span className="muted-sm">{formatTime(a.ts)}</span>
                              </div>
                              {a.summary && <div className="artifact-card-summary">{a.summary}</div>}
                              <div className="artifact-card-foot">
                                <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                                  {isPin && (
                                    <span className="artifact-coord-chip">
                                      <MapPin size={11} />
                                      {d.regionName || d.region || '地图'} ({Math.round(Number(d.x))}, {Math.round(Number(d.y))})
                                    </span>
                                  )}
                                  {(a.tags || []).slice(0, 3).map((t) => (
                                    <span key={t} className="studio-pill">{t}</span>
                                  ))}
                                </div>
                                {isPin && (
                                  <button
                                    className="btn tiny"
                                    onClick={(e) => { e.stopPropagation(); copyCoord(a); }}
                                  >
                                    <Copy size={11} /> 复制坐标
                                  </button>
                                )}
                              </div>
                            </div>
                          </article>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="empty-hint" style={{ margin: 'auto' }}>暂无可展示的运行成果</div>
            )}
          </div>
        </div>
      </div>

      {lightboxArt && (
        <div className="studio-lightbox" onClick={() => setLightboxIdx(-1)}>
          <div onClick={(e) => e.stopPropagation()} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
            <img src={lightboxArt.data.url} alt={lightboxArt.title} />
            <div className="studio-lightbox-bar">
              <button
                className="btn small ghost"
                disabled={lightboxIdx <= 0}
                onClick={() => setLightboxIdx((i) => Math.max(0, i - 1))}
                style={{ color: '#fff', borderColor: 'rgba(255,255,255,0.2)' }}
              >
                <ChevronLeft size={14} /> 上一张
              </button>
              <div style={{ textAlign: 'center', minWidth: 220 }}>
                <div style={{ fontWeight: 700, fontSize: 13 }}>{lightboxArt.title} ({lightboxIdx + 1}/{imageArtifacts.length})</div>
                <div style={{ fontSize: 11.5, color: '#cbd5e1', marginTop: 2 }}>{lightboxArt.summary}</div>
              </div>
              <button
                className="btn small ghost"
                disabled={lightboxIdx >= imageArtifacts.length - 1}
                onClick={() => setLightboxIdx((i) => Math.min(imageArtifacts.length - 1, i + 1))}
                style={{ color: '#fff', borderColor: 'rgba(255,255,255,0.2)' }}
              >
                下一张 <ChevronRight size={14} />
              </button>
              <button
                className="btn small ghost"
                onClick={() => setLightboxIdx(-1)}
                style={{ color: '#fff', borderColor: 'rgba(255,255,255,0.2)' }}
              >
                <X size={14} /> 关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
