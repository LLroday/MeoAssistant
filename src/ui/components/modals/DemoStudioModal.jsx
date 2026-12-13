import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  X, Video, Square, Circle, RefreshCw, Trash2, Copy, Sparkles, Volume2, VolumeX,
  Flag, Keyboard, Clock, Activity, CheckCircle2,
} from 'lucide-react';
import { api } from '../../api.js';
import { formatDuration } from '../../helpers.js';

export default function DemoStudioModal({
  windows = [],
  projects = [],
  selectedProjectId = 'global',
  defaultWindowTitle = '',
  hotkey = 'F8',
  liveStatus = null,
  onRefreshWindows,
  onClose,
  toast,
}) {
  const [status, setStatus] = useState(liveStatus || { recording: false });
  const [demos, setDemos] = useState([]);
  const [benchmarks, setBenchmarks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('demos'); // 'demos' | 'benchmarks'

  // Recorder settings
  const [windowTitle, setWindowTitle] = useState(defaultWindowTitle || '');
  const [project, setProject] = useState(selectedProjectId || 'global');
  const [name, setName] = useState('');
  const [fps, setFps] = useState(12);
  const [maxDurationSec, setMaxDurationSec] = useState(120);
  const [recordAudio, setRecordAudio] = useState(true);
  const [busy, setBusy] = useState(false);

  // Selected demo & trigger discovery
  const [selectedId, setSelectedId] = useState('');
  const [selectedDetail, setSelectedDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [analyzingKey, setAnalyzingKey] = useState('');
  const [analysis, setAnalysis] = useState(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (liveStatus) setStatus(liveStatus);
  }, [liveStatus]);

  const isRecording = Boolean(status?.recording);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      const [st, dl, bl, ctx] = await Promise.all([
        api.demoStatus().catch(() => null),
        api.demos(project === 'all' ? '' : project).catch(() => ({ demos: [] })),
        api.benchmarks(project === 'all' ? '' : project).catch(() => ({ benchmarks: [] })),
        api.demoContext().catch(() => null),
      ]);
      if (st?.status) setStatus(st.status);
      const list = Array.isArray(dl?.demos) ? dl.demos : [];
      setDemos(list);
      setBenchmarks(Array.isArray(bl?.benchmarks) ? bl.benchmarks : []);
      if (ctx?.context && !windowTitle && ctx.context.window_title) {
        setWindowTitle(ctx.context.window_title);
      }
      if (!selectedId && list.length > 0) {
        setSelectedId(list[0].id);
      }
    } finally {
      setLoading(false);
    }
  }, [project]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Poll status while recording so timer / frame count / event count update live
  useEffect(() => {
    if (!isRecording) return undefined;
    const t = setInterval(async () => {
      setNow(Date.now());
      try {
        const st = await api.demoStatus();
        if (st?.status) {
          setStatus(st.status);
          if (!st.status.recording) {
            void refreshAll();
          }
        }
      } catch { /* ignore */ }
    }, 800);
    return () => clearInterval(t);
  }, [isRecording, refreshAll]);

  // Sync preferred context for global F8 hotkey
  useEffect(() => {
    void api.setDemoContext({
      window_title: windowTitle,
      project: project === 'all' ? (selectedProjectId || 'global') : project,
      fps,
      max_duration_sec: maxDurationSec,
      record_audio: recordAudio,
    }).catch(() => {});
  }, [windowTitle, project, selectedProjectId, fps, maxDurationSec, recordAudio]);

  // Load detail when selected demo changes
  useEffect(() => {
    if (!selectedId) {
      setSelectedDetail(null);
      setAnalysis(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setAnalysis(null);
    api.demoDetail(selectedId, false)
      .then((res) => {
        if (!cancelled) setSelectedDetail(res?.demo || null);
      })
      .catch(() => {
        if (!cancelled) setSelectedDetail(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => { cancelled = true; };
  }, [selectedId]);

  const handleStart = async () => {
    setBusy(true);
    try {
      const res = await api.startDemo({
        window_title: windowTitle || undefined,
        project: project === 'all' ? (selectedProjectId || 'global') : project,
        name: name.trim() || undefined,
        fps,
        max_duration_sec: maxDurationSec,
        record_audio: recordAudio,
      });
      if (res?.status) setStatus(res.status);
      toast?.(`开始录制示教（游戏内可直接按 ${hotkey || 'F8'} 停止）`, 'info');
    } catch (e) {
      toast?.(`启动录制失败：${e.message || e}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    try {
      const res = await api.stopDemo();
      setStatus({ recording: false });
      const newId = res?.demo?.id;
      toast?.(`示教录制已保存（${res?.demo?.frames_count ?? res?.demo?.frame_count ?? 0} 帧 / ${res?.demo?.events_count ?? res?.demo?.event_count ?? 0} 键鼠事件）`, 'info');
      await refreshAll();
      if (newId) setSelectedId(newId);
    } catch (e) {
      toast?.(`停止录制失败：${e.message || e}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDemo = async (id) => {
    try {
      await api.deleteDemo(id);
      toast?.('已删除示教片段', 'info');
      if (selectedId === id) setSelectedId('');
      await refreshAll();
    } catch (e) {
      toast?.(`删除失败：${e.message || e}`, 'error');
    }
  };

  const handleAnalyzeKey = async (keyName) => {
    if (!selectedDetail?.id) return;
    setAnalyzingKey(keyName);
    try {
      const res = await api.analyzeDemo(selectedDetail.id, {
        target_key: keyName,
        pre_window_ms: 450,
        top_k: 5,
      });
      setAnalysis({ key: keyName, ...res });
      toast?.(`已完成「${keyName}」音画触发信号挖掘`, 'info');
    } catch (e) {
      toast?.(`信号挖掘失败：${e.message || e}`, 'error');
    } finally {
      setAnalyzingKey('');
    }
  };

  const handleSaveAsBaseline = async (demo) => {
    if (!demo) return;
    try {
      const durSec = Number(((demo.duration_ms || 0) / 1000).toFixed(1));
      const evCount = Number(demo.events_count ?? demo.event_count ?? (demo.events || []).length ?? 0);
      await api.saveBenchmark({
        project_id: demo.project || selectedProjectId || 'global',
        source: 'human_demo',
        label: `真人示教 · ${demo.name || demo.id}`,
        demo_id: demo.id,
        metrics: {
          duration_sec: durSec,
          success: true,
          actions_per_min: durSec > 0 ? Number(((evCount / durSec) * 60).toFixed(1)) : 0,
        },
        notes: `由引擎内置示教工坊采集（${demo.frames_count ?? demo.frame_count ?? 0} 帧，${evCount} 键鼠事件${demo.audio_file ? '，含 WASAPI 游戏音轨' : ''}）`,
      });
      toast?.('已存入「真人手操基线（human_demo）」', 'info');
      await refreshAll();
    } catch (e) {
      toast?.(`存入基线失败：${e.message || e}`, 'error');
    }
  };

  const keyCounts = useMemo(() => {
    const events = Array.isArray(selectedDetail?.events) ? selectedDetail.events : [];
    const map = {};
    for (const ev of events) {
      const k = String(ev?.key || '').trim();
      if (!k) continue;
      map[k] = (map[k] || 0) + 1;
    }
    return Object.entries(map).sort((a, b) => b[1] - a[1]);
  }, [selectedDetail]);

  const filteredWindows = useMemo(() => (
    (windows || []).filter((w) => w?.title && !/妙妙助手|Meo Assistant/i.test(w.title))
  ), [windows]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal"
        style={{ width: 'min(1040px, 94vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Video size={18} style={{ color: isRecording ? '#ef4444' : 'var(--accent)' }} />
            <div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>多模态示教录制工坊（画面 + WASAPI 进程独占音频 + 键鼠时间线）</div>
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                无需切屏找 Agent：在任意游戏窗口内直接按 <strong>{hotkey || 'F8'}</strong> 即可一键开始 / 停止录制（可在设置中修改快捷键）
              </div>
            </div>
          </div>
          <button className="icon-btn" onClick={onClose} title="关闭"><X size={16} /></button>
        </div>

        {/* Recording Control Bar */}
        <div
          style={{
            padding: '12px 16px',
            borderBottom: '1px solid var(--border)',
            background: isRecording ? 'rgba(239, 68, 68, 0.08)' : 'var(--panel-2)',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <select
              value={windowTitle}
              onChange={(e) => setWindowTitle(e.target.value)}
              disabled={isRecording}
              style={{ minWidth: 210, maxWidth: 260, height: 32 }}
              title="选择录制窗口（留空则按 F8 时自动锁定当前焦点窗口）"
            >
              <option value="">自动锁定当前焦点窗口</option>
              {filteredWindows.map((w) => (
                <option key={w.hwnd || w.title} value={w.title}>
                  {w.title} ({w.client_width || w.width}×{w.client_height || w.height})
                </option>
              ))}
              {windowTitle && !filteredWindows.some((w) => w.title === windowTitle) && (
                <option value={windowTitle}>{windowTitle}</option>
              )}
            </select>

            <button
              className="btn small ghost"
              disabled={isRecording}
              onClick={() => onRefreshWindows?.()}
              title="刷新窗口列表"
            >
              <RefreshCw size={13} />
            </button>

            <input
              type="text"
              placeholder="示教名称（可选，留空自动时间戳）"
              value={name}
              disabled={isRecording}
              onChange={(e) => setName(e.target.value)}
              style={{ flex: 1, minWidth: 160, height: 32 }}
            />

            <select value={fps} disabled={isRecording} onChange={(e) => setFps(Number(e.target.value))} style={{ width: 92, height: 32 }} title="采样帧率">
              <option value={8}>8 FPS</option>
              <option value={12}>12 FPS</option>
              <option value={15}>15 FPS</option>
              <option value={20}>20 FPS</option>
            </select>

            <select value={maxDurationSec} disabled={isRecording} onChange={(e) => setMaxDurationSec(Number(e.target.value))} style={{ width: 96, height: 32 }} title="最长录制时间">
              <option value={60}>最长 60s</option>
              <option value={90}>最长 90s</option>
              <option value={120}>最长 120s</option>
              <option value={180}>最长 180s</option>
              <option value={300}>最长 300s</option>
            </select>

            <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer', userSelect: 'none' }}>
              <input
                type="checkbox"
                checked={recordAudio}
                disabled={isRecording}
                onChange={(e) => setRecordAudio(e.target.checked)}
              />
              {recordAudio ? <Volume2 size={13} /> : <VolumeX size={13} />}
              同步录游戏音频
            </label>

            {isRecording ? (
              <button
                className="btn danger"
                disabled={busy}
                onClick={handleStop}
                style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}
              >
                <Square size={13} /> 停止录制 ({hotkey || 'F8'})
              </button>
            ) : (
              <button
                className="btn primary"
                disabled={busy}
                onClick={handleStart}
                style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}
              >
                <Circle size={12} fill="currentColor" /> 开始录制 ({hotkey || 'F8'})
              </button>
            )}
          </div>

          {isRecording && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, fontSize: 12, color: '#ef4444', fontWeight: 600 }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Activity size={14} className="pulse-icon" /> 正在录制：{status.window_title || '目标窗口'}
              </span>
              <span><Clock size={12} style={{ verticalAlign: -2 }} /> {formatDuration(status.elapsed_ms || 0)} / {status.max_duration_sec || maxDurationSec}s</span>
              <span>已采帧：{status.frames_count || 0}</span>
              <span>键鼠事件：{status.events_count || 0}</span>
              <span>音频：{status.audio_enabled ? `${status.audio_mode || 'WASAPI'} (${status.audio_sample_rate || 16000}Hz)` : '未开启'}</span>
            </div>
          )}
        </div>

        {/* Filter & Tabs */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 16px', borderBottom: '1px solid var(--border)' }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className={`btn small ${tab === 'demos' ? 'accent' : 'ghost'}`} onClick={() => setTab('demos')}>
              示教片段库 ({demos.length})
            </button>
            <button className={`btn small ${tab === 'benchmarks' ? 'accent' : 'ghost'}`} onClick={() => setTab('benchmarks')}>
              <Flag size={13} /> 基准对照库 ({benchmarks.length})
            </button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <select value={project} onChange={(e) => setProject(e.target.value)} style={{ height: 28, fontSize: 12 }}>
              <option value="all">全部项目</option>
              {(projects || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <button className="btn small ghost" onClick={() => void refreshAll()}>
              <RefreshCw size={13} /> 刷新
            </button>
          </div>
        </div>

        {/* Main Body */}
        <div style={{ flex: 1, minHeight: 360, display: 'flex', overflow: 'hidden' }}>
          {tab === 'benchmarks' ? (
            <div style={{ flex: 1, padding: 16, overflowY: 'auto' }}>
              {benchmarks.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--muted)', padding: '48px 16px', fontSize: 13 }}>
                  暂无已保存的客观基线。录好手操示教后可点击「设为手操基线」，或由 Agent 采集游戏内置自动模式存入基线库。
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 12 }}>
                  {benchmarks.map((b) => (
                    <div key={b.id} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12, background: 'var(--panel-2)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                        <strong style={{ fontSize: 13 }}>{b.label || b.id}</strong>
                        <span className="kind-badge">{b.source}</span>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
                        ID: <code>{b.id}</code> · {String(b.created_at || '').slice(0, 19).replace('T', ' ')}
                      </div>
                      <div style={{ fontSize: 12, display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                        {Object.entries(b.metrics || {}).map(([k, v]) => (
                          <span key={k} style={{ padding: '2px 7px', borderRadius: 6, background: 'var(--panel)', border: '1px solid var(--border)' }}>
                            {k}: <strong>{String(v)}</strong>
                          </span>
                        ))}
                      </div>
                      {b.notes && <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>{b.notes}</div>}
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          className="btn small ghost danger"
                          onClick={async () => {
                            await api.deleteBenchmark(b.id);
                            toast?.('已删除基线', 'info');
                            void refreshAll();
                          }}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              {/* Left List */}
              <div style={{ width: 320, borderRight: '1px solid var(--border)', overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {loading && demos.length === 0 ? (
                  <div style={{ color: 'var(--muted)', fontSize: 12, padding: 16 }}>加载中…</div>
                ) : demos.length === 0 ? (
                  <div style={{ color: 'var(--muted)', fontSize: 12, padding: 16, lineHeight: 1.6 }}>
                    暂无示教片段。<br />
                    切到游戏画面直接按 <strong>{hotkey || 'F8'}</strong> 开始录制，打完再按 <strong>{hotkey || 'F8'}</strong> 停止，片段会自动出现在这里！
                  </div>
                ) : demos.map((d) => {
                  const active = d.id === selectedId;
                  return (
                    <div
                      key={d.id}
                      onClick={() => setSelectedId(d.id)}
                      style={{
                        padding: '10px 12px',
                        borderRadius: 8,
                        cursor: 'pointer',
                        border: active ? '1px solid var(--accent)' : '1px solid var(--border)',
                        background: active ? 'rgba(99, 102, 241, 0.10)' : 'var(--panel-2)',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <strong style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.name || d.id}</strong>
                        {d.audio_file && (
                          <span title="含 WASAPI 游戏独占音频" style={{ color: '#10b981', display: 'flex', alignItems: 'center', fontSize: 11, gap: 2 }}>
                            <Volume2 size={12} /> 音轨
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <span>{((d.duration_ms || 0) / 1000).toFixed(1)}s</span>
                        <span>{d.frames_count ?? d.frame_count ?? 0} 帧</span>
                        <span>{d.events_count ?? d.event_count ?? 0} 事件</span>
                        <span>{d.window_title || ''}</span>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Right Detail & Signal Discovery */}
              <div style={{ flex: 1, overflowY: 'auto', padding: 16 }}>
                {!selectedId ? (
                  <div style={{ color: 'var(--muted)', fontSize: 13, padding: 24 }}>请选择左侧示教片段查看键鼠事件时间线并做音画信号挖掘。</div>
                ) : loadingDetail ? (
                  <div style={{ color: 'var(--muted)', fontSize: 13, padding: 24 }}>加载示教详情…</div>
                ) : !selectedDetail ? (
                  <div style={{ color: 'var(--muted)', fontSize: 13, padding: 24 }}>未能加载该示教片段详情。</div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                      <div>
                        <div style={{ fontSize: 16, fontWeight: 700 }}>{selectedDetail.name || selectedDetail.id}</div>
                        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>
                          ID: <code>{selectedDetail.id}</code> · 窗口「{selectedDetail.window_title}」({selectedDetail.reference_width}×{selectedDetail.reference_height}) · {((selectedDetail.duration_ms || 0) / 1000).toFixed(1)}s · {selectedDetail.frames_count ?? selectedDetail.frame_count ?? 0} 帧 @ {selectedDetail.fps || 12}FPS
                          {selectedDetail.audio_file ? ` · 音频: ${selectedDetail.audio_mode || 'WASAPI'} ${selectedDetail.audio_sample_rate || 16000}Hz` : ''}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <button
                          className="btn small ghost"
                          onClick={() => {
                            navigator.clipboard?.writeText(selectedDetail.id);
                            toast?.(`已复制 Demo ID：${selectedDetail.id}`, 'info');
                          }}
                        >
                          <Copy size={12} /> 复制 ID
                        </button>
                        <button
                          className="btn small accent"
                          onClick={() => void handleSaveAsBaseline(selectedDetail)}
                        >
                          <CheckCircle2 size={12} /> 设为手操基线
                        </button>
                        <button
                          className="btn small ghost danger"
                          onClick={() => void handleDeleteDemo(selectedDetail.id)}
                        >
                          <Trash2 size={12} /> 删除
                        </button>
                      </div>
                    </div>

                    {/* Key / Mouse Event Chips */}
                    <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12, background: 'var(--panel-2)' }}>
                      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <Keyboard size={14} /> 捕获到的按键/鼠标事件（点击任意按键一键挖掘触发前的视觉 ROI + 音效飙升频段）
                      </div>
                      {keyCounts.length === 0 ? (
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>本次录制未捕获到已追踪的键鼠按下事件。</div>
                      ) : (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          {keyCounts.map(([k, cnt]) => (
                            <button
                              key={k}
                              className={`btn small ${analysis?.key === k ? 'primary' : 'ghost'}`}
                              disabled={Boolean(analyzingKey)}
                              onClick={() => void handleAnalyzeKey(k)}
                              style={{ border: '1px solid var(--border)' }}
                            >
                              <Sparkles size={12} /> {k} ×{cnt}
                              {analyzingKey === k ? ' 分析中…' : ''}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Signal Discovery Results */}
                    {analysis && (
                      <div style={{ border: '1px solid var(--accent)', borderRadius: 10, padding: 14, background: 'rgba(99, 102, 241, 0.05)' }}>
                        <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8 }}>
                          🎯 按键「{analysis.key}」触发前音画信号自动挖掘结果（匹配事件：{analysis.events_matched ?? analysis.matched_events ?? 0} 次）
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                          <div>
                            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Top 音频飙升频段（WASAPI）</div>
                            {(analysis.top_audio_bands || []).length === 0 ? (
                              <div style={{ fontSize: 12, color: 'var(--muted)' }}>无显著音频频段突刺或未录音频</div>
                            ) : (
                              (analysis.top_audio_bands || []).map((b, i) => (
                                <div key={i} style={{ fontSize: 12, padding: '6px 8px', borderRadius: 6, background: 'var(--panel)', border: '1px solid var(--border)', marginBottom: 6 }}>
                                  <strong>{b.freq_min_hz ?? b.lowHz}–{b.freq_max_hz ?? b.highHz} Hz</strong> · 增幅 <strong>+{Number(b.boost_db ?? 0).toFixed(1)} dB</strong>
                                  {b.spike_ratio !== undefined ? ` (${Number(b.spike_ratio).toFixed(2)}×)` : ''}
                                </div>
                              ))
                            )}
                          </div>
                          <div>
                            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>Top 视觉变化区域（Grid ROI）</div>
                            {(analysis.top_visual_regions || analysis.top_visual_rois || []).length === 0 ? (
                              <div style={{ fontSize: 12, color: 'var(--muted)' }}>无显著局部视觉变化区域</div>
                            ) : (
                              (analysis.top_visual_regions || analysis.top_visual_rois || []).map((r, i) => (
                                <div key={i} style={{ fontSize: 12, padding: '6px 8px', borderRadius: 6, background: 'var(--panel)', border: '1px solid var(--border)', marginBottom: 6 }}>
                                  区域 <code>{typeof r.region === 'string' ? r.region : `${r.region?.x},${r.region?.y},${r.region?.w ?? r.region?.width}×${r.region?.h ?? r.region?.height}`}</code> · 变化分 <strong>{Number(r.score || r.lift || 0).toFixed(2)}</strong>
                                </div>
                              ))
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
