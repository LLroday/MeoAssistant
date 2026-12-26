import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X, Video, Square, Circle, RefreshCw, Trash2, Copy, Sparkles, Volume2, VolumeX,
  Flag, Keyboard, Clock, Activity, CheckCircle2, Film, Layers, Sliders, AudioWaveform,
} from 'lucide-react';
import { api } from '../../api.js';
import { formatDuration } from '../../helpers.js';
import DemoDraftPanel from './DemoDraftPanel.jsx';

export default function DemoStudioModal({
  windows = [],
  projects = [],
  selectedProjectId = 'global',
  defaultWindowTitle = '',
  hotkey = 'F8',
  liveStatus = null,
  onRefreshWindows,
  onOpenFlow,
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
  const analysisRequest = useRef(0);
  const [, setTick] = useState(0);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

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
      setSelectedId(id => id === 'practice_v1' || list.some(item => item.id === id) ? id : (list[0]?.id || ''));
    } finally {
      setLoading(false);
    }
  }, [project]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Poll status while recording
  useEffect(() => {
    if (!isRecording) return undefined;
    const t = setInterval(async () => {
      setTick((n) => n + 1);
      try {
        const st = await api.demoStatus();
        if (st?.status) {
          setStatus(st.status);
          if (!st.status.recording) void refreshAll();
        }
      } catch { /* ignore */ }
    }, 800);
    return () => clearInterval(t);
  }, [isRecording, refreshAll]);

  // Sync preferred context for global hotkey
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
    analysisRequest.current++;
    setAnalyzingKey('');
    if (!selectedId) {
      setSelectedDetail(null);
      setAnalysis(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setAnalysis(null);
    api.demoDetail(selectedId, false)
      .then(async (res) => {
        if (cancelled) return;
        setSelectedDetail(res?.demo || null);
        if (res.demo?.practice) {
          const data = await api.analyzeDemo(selectedId, { target_key: 'space' });
          if (!cancelled) setAnalysis({ ...data, key: 'space' });
        }
      })
      .catch(() => { if (!cancelled) setSelectedDetail(null); })
      .finally(() => { if (!cancelled) setLoadingDetail(false); });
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
      if (!res?.demo?.frames_count) throw new Error('未生成有效的示教片段');
      setStatus({ recording: false });
      const newId = res?.demo?.id;
      toast?.(`示教录制已保存（${res?.demo?.frames_count ?? res?.demo?.frame_count ?? 0} 帧 / ${res?.demo?.events_count ?? res?.demo?.event_count ?? 0} 键鼠事件）`, 'success');
      await refreshAll();
      if (newId) setSelectedId(newId);
    } catch (e) {
      toast?.(`停止录制失败：${e.message || e}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDemo = async (id) => {
    if (!window.confirm('确定删除这条示教录制片段吗？')) return;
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
    const request = ++analysisRequest.current;
    setAnalyzingKey(keyName);
    try {
      const res = await api.analyzeDemo(selectedDetail.id, {
        target_key: keyName,
        pre_window_ms: 450,
        post_window_ms: 0,
        top_k: 5,
      });
      if (request !== analysisRequest.current) return;
      setAnalysis({ key: keyName, ...res });
      toast?.(`已完成「${keyName}」音画触发信号挖掘`, 'success');
    } catch (e) {
      toast?.(`信号挖掘失败：${e.message || e}`, 'error');
    } finally {
      if (request === analysisRequest.current) setAnalyzingKey('');
    }
  };

  const handleSaveAsBaseline = async (demo) => {
    if (!demo?.frames_count) return toast?.('空片段不能作为基线', 'error');
    if (!window.confirm('已确认示教完整达成目标？确认后将标记为成功的手操基线。')) return;
    try {
      const durSec = Number(((demo.duration_ms || 0) / 1000).toFixed(1));
      const evCount = Number(demo.events_count ?? demo.event_count ?? (demo.events || []).length ?? 0);
      await api.saveBenchmark({
        project: demo.project || selectedProjectId || 'global',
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
      toast?.('已存入「真人手操基线（human_demo）」', 'success');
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
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="modal demo-studio-modal" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="modal-head">
          <span className={`modal-icon ${isRecording ? 'demo-rec-icon' : ''}`}>
            <Video size={17} />
          </span>
          <div className="modal-head-text">
            <div className="modal-title">多模态示教录制工坊</div>
            <div className="modal-sub">
              画面 + WASAPI 进程独占音频 + 键鼠时间线 · 游戏内直按 <kbd className="demo-kbd">{hotkey || 'F8'}</kbd> 一键启停（可在「设置 → 快捷键与拟人」自定义）
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭"><X size={16} /></button>
        </div>

        {/* Recording Control Bar */}
        <div className={`demo-rec-bar ${isRecording ? 'is-recording' : ''}`}>
          <div className="demo-rec-controls">
            <div className="demo-rec-group demo-win-group">
              <select
                className="input demo-win-select"
                value={windowTitle}
                onChange={(e) => setWindowTitle(e.target.value)}
                disabled={isRecording}
                title={`选择录制窗口（留空则按 ${hotkey || 'F8'} 时自动锁定当前焦点窗口）`}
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
                type="button"
                className="icon-btn"
                disabled={isRecording}
                onClick={() => onRefreshWindows?.()}
                title="刷新窗口列表"
              >
                <RefreshCw size={13} />
              </button>
            </div>

            <input
              type="text"
              className="input demo-name-input"
              placeholder="示教名称（可选，留空自动时间戳）"
              value={name}
              disabled={isRecording}
              onChange={(e) => setName(e.target.value)}
            />

            <select
              className="input demo-compact-select"
              value={fps}
              disabled={isRecording}
              onChange={(e) => setFps(Number(e.target.value))}
              title="采样帧率"
            >
              <option value={8}>8 FPS</option>
              <option value={12}>12 FPS</option>
              <option value={15}>15 FPS</option>
              <option value={20}>20 FPS</option>
            </select>

            <select
              className="input demo-compact-select"
              value={maxDurationSec}
              disabled={isRecording}
              onChange={(e) => setMaxDurationSec(Number(e.target.value))}
              title="最长录制时间"
            >
              <option value={60}>最长 60s</option>
              <option value={90}>最长 90s</option>
              <option value={120}>最长 120s</option>
              <option value={180}>最长 180s</option>
              <option value={240}>最长 240s</option>
            </select>

            <label className="demo-audio-toggle" title="启用 WASAPI 进程独占音频录制（用于挖掘技能/弹反音效触发频段）">
              <span className="meo-switch sm">
                <input
                  type="checkbox"
                  checked={recordAudio}
                  disabled={isRecording}
                  onChange={(e) => setRecordAudio(e.target.checked)}
                />
                <span className="meo-switch-track" />
              </span>
              {recordAudio ? <Volume2 size={13} className="demo-audio-on" /> : <VolumeX size={13} className="muted-icon" />}
              <span>游戏音频</span>
            </label>

            {isRecording ? (
              <button type="button" className="btn danger demo-cta-btn" disabled={busy} onClick={handleStop}>
                <Square size={12} fill="currentColor" /> 停止录制 ({hotkey || 'F8'})
              </button>
            ) : (
              <button type="button" className="btn primary demo-cta-btn" disabled={busy} onClick={handleStart}>
                <Circle size={11} fill="currentColor" /> 开始录制 ({hotkey || 'F8'})
              </button>
            )}
          </div>

          {(status.error || status.warning) && <div role="alert" className="demo-hint-banner">{status.error || status.warning}</div>}
          {isRecording && (
            <div className="demo-live-strip">
              <span className="demo-live-badge">
                <Activity size={13} className="pulse-icon" /> 正在录制：{status.window_title || '目标窗口'}
              </span>
              <span className="demo-live-pill"><Clock size={12} /> {formatDuration(status.elapsed_ms || 0)} / {status.max_duration_sec || maxDurationSec}s</span>
              <span className="demo-live-pill">已采帧 {status.frames_count || 0}</span>
              <span className="demo-live-pill">键鼠事件 {status.events_count || 0}</span>
              <span className="demo-live-pill">
                音频 {status.audio_enabled ? `${status.audio_mode || 'WASAPI'} ${status.audio_sample_rate || 16000}Hz` : '未开启'}
              </span>
            </div>
          )}
        </div>

        {/* Sub-toolbar: Segmented Tabs & Project Filter */}
        <div className="demo-subbar">
          <div className="demo-tab-switch">
            <button type="button" className={tab === 'demos' ? 'active' : ''} onClick={() => setTab('demos')}>
              <Film size={13} /> 示教片段库 <span className="demo-tab-cnt">{demos.length}</span>
            </button>
            <button type="button" className={tab === 'benchmarks' ? 'active' : ''} onClick={() => setTab('benchmarks')}>
              <Flag size={13} /> 基准对照库 <span className="demo-tab-cnt">{benchmarks.length}</span>
            </button>
          </div>
          <div className="row gap-8">
            <select
              className="input demo-proj-select"
              value={project}
              onChange={(e) => setProject(e.target.value)}
            >
              <option value="all">全部项目</option>
              {(projects || []).map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <button type="button" className="btn small" onClick={() => void refreshAll()}>
              <RefreshCw size={12} className={loading ? 'spin' : ''} /> 刷新
            </button>
          </div>
        </div>

        {/* Main Body */}
        <div className="demo-body">
          {tab === 'benchmarks' ? (
            <div className="demo-bench-scroll">
              {benchmarks.length === 0 ? (
                <div className="demo-empty-state">
                  <Flag size={32} className="muted-icon" />
                  <h4>暂无已保存的客观基线</h4>
                  <p>录好手操示教后可点击「设为手操基线」，或由 Agent 采集游戏内置自动模式存入基线库进行 A/B 量化对比。</p>
                </div>
              ) : (
                <div className="demo-bench-grid">
                  {benchmarks.map((b) => (
                    <div key={b.id} className="demo-bench-card">
                      <div className="demo-bench-head">
                        <strong className="demo-bench-title">{b.label || b.id}</strong>
                        <span className="demo-source-pill">{b.source}</span>
                      </div>
                      <div className="demo-bench-meta">
                        <code>{b.id}</code>
                        <span>{String(b.created_at || '').slice(0, 19).replace('T', ' ')}</span>
                      </div>
                      <div className="demo-metric-chips">
                        {Object.entries(b.metrics || {}).map(([k, v]) => (
                          <span key={k} className="demo-metric-chip">
                            <span className="muted-sm">{k}</span>
                            <strong>{String(v)}</strong>
                          </span>
                        ))}
                      </div>
                      {b.notes && <div className="demo-bench-notes">{b.notes}</div>}
                      <div className="demo-bench-foot">
                        <button
                          type="button"
                          className="btn tiny ghost danger"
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
              <div className="demo-list-pane">
                <button type="button" disabled={isRecording}
                  className={'btn small ' + (selectedId === 'practice_v1' ? 'primary' : '')}
                  onClick={() => setSelectedId('practice_v1')}><Sliders size={13} /> 离线练习 · 模拟误报</button>
                {loading && demos.length === 0 ? (
                  <div className="demo-list-empty">加载中…</div>
                ) : demos.length === 0 ? (
                  <div className="demo-list-empty">
                    <Film size={28} className="muted-icon" />
                    <div>暂无示教片段</div>
                    <p>切到游戏画面直接按 <strong>{hotkey || 'F8'}</strong> 开始录制，操作完再按 <strong>{hotkey || 'F8'}</strong> 停止，片段会自动同步到这里。</p>
                  </div>
                ) : demos.map((d) => {
                  const active = d.id === selectedId;
                  return (
                    <div
                      key={d.id}
                      onClick={() => setSelectedId(d.id)}
                      className={`demo-item-card ${active ? 'active' : ''}`}
                    >
                      <div className="demo-item-top">
                        <strong className="demo-item-name">{d.name || d.id}</strong>
                        {d.audio_file && (
                          <span className="demo-audio-badge" title="含 WASAPI 游戏独占音频">
                            <Volume2 size={11} /> 音轨
                          </span>
                        )}
                      </div>
                      <div className="demo-item-meta">
                        <span>{((d.duration_ms || 0) / 1000).toFixed(1)}s</span>
                        <span>·</span>
                        <span>{d.frames_count ?? d.frame_count ?? 0} 帧</span>
                        <span>·</span>
                        <span>{d.events_count ?? d.event_count ?? 0} 事件</span>
                      </div>
                      {d.window_title && <div className="demo-item-win">{d.window_title}</div>}
                    </div>
                  );
                })}
              </div>

              {/* Right Detail & Signal Discovery */}
              <div className="demo-detail-pane">
                {!selectedId ? (
                  <div className="demo-empty-state">
                    <Sliders size={32} className="muted-icon" />
                    <h4>选择左侧示教片段</h4>
                    <p>查看捕获的键鼠事件统计，点击任意按键即可一键挖掘触发前的视觉 ROI 变化与 WASAPI 音效飙升频段。</p>
                  </div>
                ) : loadingDetail ? (
                  <div className="demo-empty-state">加载示教详情中…</div>
                ) : !selectedDetail ? (
                  <div className="demo-empty-state">未能加载该示教片段详情。</div>
                ) : (
                  <div className="demo-detail-stack">
                    {/* Detail Hero Card */}
                    {selectedDetail.warning && <div role="alert" className="demo-hint-banner">{selectedDetail.warning}</div>}
                    <div className="demo-detail-card">
                      <div className="demo-detail-head">
                        <div className="min-w-0 flex-1">
                          <h3 className="demo-detail-title">{selectedDetail.name || selectedDetail.id}</h3>
                          <div className="demo-detail-pills">
                            <span className="demo-info-pill mono">{selectedDetail.id}</span>
                            <span className="demo-info-pill">窗口：{selectedDetail.window_title} ({selectedDetail.reference_width}×{selectedDetail.reference_height})</span>
                            <span className="demo-info-pill">{((selectedDetail.duration_ms || 0) / 1000).toFixed(1)}s</span>
                            <span className="demo-info-pill">{selectedDetail.frames_count ?? selectedDetail.frame_count ?? 0} 帧 · 目标 {selectedDetail.fps || 12} FPS {selectedDetail.measured_fps != null && ' · 实际 ' + selectedDetail.measured_fps + ' FPS'}</span>
                            {selectedDetail.audio_file && (
                              <span className="demo-info-pill audio">
                                <AudioWaveform size={11} /> {selectedDetail.audio_mode || 'WASAPI'} {selectedDetail.audio_sample_rate || 16000}Hz
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="demo-detail-actions">
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => {
                              navigator.clipboard?.writeText(selectedDetail.id);
                              toast?.(`已复制 Demo ID：${selectedDetail.id}`, 'info');
                            }}
                          >
                            <Copy size={12} /> 复制 ID
                          </button>
                          {!selectedDetail.practice && <><button
                            type="button"
                            className="btn small primary"
                            onClick={() => void handleSaveAsBaseline(selectedDetail)}
                          >
                            <CheckCircle2 size={12} /> 设为手操基线
                          </button>
                          <button
                            type="button"
                            className="btn small danger-outline"
                            onClick={() => void handleDeleteDemo(selectedDetail.id)}
                          >
                            <Trash2 size={12} /> 删除
                          </button></>}
                        </div>
                      </div>
                    </div>

                    {/* Key / Mouse Event Chips */}
                    {!selectedDetail.practice && <div className="demo-section-box">
                      <div className="demo-section-title">
                        <Keyboard size={14} />
                        <span>捕获到的按键 / 鼠标事件</span>
                        <span className="muted-sm">（点击任意按键一键挖掘触发前的视觉 ROI + 音效飙升频段）</span>
                      </div>
                      {keyCounts.length === 0 ? (
                        <div className="muted-sm">本次录制未捕获到已追踪的键鼠按下事件。</div>
                      ) : (
                        <div className="demo-key-grid">
                          {keyCounts.map(([k, cnt]) => {
                            const isSelected = analysis?.key === k;
                            const isBusy = analyzingKey === k;
                            return (
                              <button
                                key={k}
                                type="button"
                                className={`demo-key-chip ${isSelected ? 'active' : ''}`}
                                disabled={Boolean(analyzingKey)}
                                onClick={() => void handleAnalyzeKey(k)}
                              >
                                <Sparkles size={12} className={isBusy ? 'spin' : ''} />
                                <span className="demo-key-name">{k}</span>
                                <span className="demo-key-cnt">×{cnt}</span>
                                {isBusy && <span className="demo-key-busy">分析中</span>}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>}

                    <DemoDraftPanel key={selectedDetail.id} demo={selectedDetail} demos={demos}
                      analysis={analysis?.demo_id === selectedDetail.id ? analysis : null}
                      onOpenFlow={onOpenFlow} onClose={onClose} toast={toast} />
                    {/* Signal Discovery Results */}
                    {selectedDetail.practice ? null : analysis ? (
                      <div className="demo-analysis-box">
                        <div className="demo-analysis-head">
                          <Sparkles size={14} />
                          <strong>按键「{analysis.key}」触发前音画信号挖掘结果</strong>
                          <span className="demo-info-pill">匹配事件 {analysis.target_events_count ?? 0} 次</span>
                        </div>
                        <div className="demo-analysis-grid">
                          <div className="demo-analysis-col">
                            <div className="demo-col-label"><AudioWaveform size={13} /> Top 音频飙升频段（WASAPI）</div>
                            {(analysis.top_audio_bands || []).length === 0 ? (
                              <div className="muted-sm">无显著音频频段突刺或未录音频</div>
                            ) : (
                              (analysis.top_audio_bands || []).map((b, i) => (
                                <div key={i} className="demo-signal-row">
                                  <strong>{b.freq_min_hz ?? b.lowHz}–{b.freq_max_hz ?? b.highHz} Hz</strong>
                                  <span className="demo-signal-boost">+{Number(b.boost_db ?? 0).toFixed(1)} dB</span>
                                  {b.spike_ratio !== undefined && (
                                    <span className="muted-sm">({Number(b.spike_ratio).toFixed(2)}×)</span>
                                  )}
                                </div>
                              ))
                            )}
                          </div>
                          <div className="demo-analysis-col">
                            <div className="demo-col-label"><Layers size={13} /> Top 视觉变化区域（Grid ROI）</div>
                            {(analysis.top_visual_regions || analysis.top_visual_rois || []).length === 0 ? (
                              <div className="muted-sm">无显著局部视觉变化区域</div>
                            ) : (
                              (analysis.top_visual_regions || analysis.top_visual_rois || []).map((r, i) => {
                                const regStr = typeof r.region === 'string'
                                  ? r.region
                                  : `${r.region?.x},${r.region?.y},${r.region?.w ?? r.region?.width},${r.region?.h ?? r.region?.height}`;
                                return (
                                  <div key={i} className="demo-signal-row">
                                    <code>{regStr}</code>
                                    <span className="demo-signal-score">变化分 {Number(r.score || r.lift || 0).toFixed(2)}</span>
                                    <button
                                      type="button"
                                      className="icon-btn tiny"
                                      title="复制 ROI 区域"
                                      onClick={() => {
                                        navigator.clipboard?.writeText(regStr);
                                        toast?.(`已复制区域 ${regStr}`, 'info');
                                      }}
                                    >
                                      <Copy size={11} />
                                    </button>
                                  </div>
                                );
                              })
                            )}
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="demo-hint-banner">
                        <Sparkles size={14} />
                        <span>提示：点击上方任意按键（例如闪避 <code>shift</code>、反制 <code>mouse_right</code> 或技能键 <code>e</code>），系统会自动回溯按键前 450ms 的画面与 WASAPI 频谱，帮你或 Agent 直接定位高信噪比触发信号。</span>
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
