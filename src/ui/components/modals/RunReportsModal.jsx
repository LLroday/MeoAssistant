import React, { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import {
  X, FileText, MapPin, Image as ImageIcon, Download, RefreshCw,
  CheckCircle2, AlertTriangle, XCircle, Activity, Search, Sliders,
  Table2, ListTree, ChevronDown, ChevronRight, Save, Columns, ShieldAlert, Eye,
} from 'lucide-react';
import { api } from '../../api';
import RunAcceptance, { AcceptanceLabel } from './RunAcceptance.jsx';
import OfflineComparison from './OfflineComparison.jsx';

const STATUS_META = {
  success: { label: '执行成功', color: '#22c55e', Icon: CheckCircle2 },
  failed: { label: '执行失败', color: '#ef4444', Icon: XCircle },
  unknown: { label: '状态未知', color: 'var(--muted)', Icon: AlertTriangle },
  error: { label: '失败', color: '#ef4444', Icon: XCircle },
  stopped: { label: '已停止', color: '#f59e0b', Icon: AlertTriangle },
  running: { label: '运行中', color: '#22d3ee', Icon: Activity },
  paused: { label: '已暂停', color: '#a78bfa', Icon: Activity },
};

function fmtTime(ts) {
  if (!ts) return '-';
  const d = new Date(ts < 1e12 ? ts * 1000 : ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtDur(ms) {
  const s = Math.round((Number(ms) || 0) / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

export default function RunReportsModal({
  initialRunId = '',
  projects = [],
  flows = [],
  selectedProjectId = '',
  onSendToReview = null,
  onClose,
  toast,
}) {
  const [runs, setRuns] = useState([]);
  const [savedTemplates, setSavedTemplates] = useState({});
  const savedTemplatesRef = useRef({});
  const [loading, setLoading] = useState(true);
  // When opened for a specific run (e.g. from AutoTasks "查看日志" or live run),
  // never restrict by the unrelated currently-selected sidebar project!
  const [projectFilter, setProjectFilter] = useState(initialRunId ? 'all' : (selectedProjectId || 'all'));
  const [statusFilter, setStatusFilter] = useState('all');
  const [expandedGroups, setExpandedGroups] = useState({ main: true, sub: true });

  const [selectedRunId, setSelectedRunId] = useState(initialRunId || '');
  const [report, setReport] = useState(null);
  const [loadingReport, setLoadingReport] = useState(false);
  const [refreshId, setRefreshId] = useState(0);

  // Sub-view template & filters
  const [activeTemplate, setActiveTemplate] = useState('auto'); // 'auto' | 'timeline' | 'spatial_pins' | 'metrics_table' | 'custom'
  const [logLevel, setLogLevel] = useState('all');
  const [logSearch, setLogSearch] = useState('');
  const [spatialLayout, setSpatialLayout] = useState('split');
  const [lightboxUrl, setLightboxUrl] = useState('');

  // Custom template editor state (per-flow)
  const [customDraft, setCustomDraft] = useState({
    title: '',
    kpiVarsText: '',
    showLogs: true,
    showMap: false,
    showTable: true,
    exportFormat: 'json',
  });
  const [savingTpl, setSavingTpl] = useState(false);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.runsHistory({
        project: projectFilter === 'all' ? '' : projectFilter,
        status: statusFilter === 'all' ? '' : statusFilter,
        limit: 100,
      });
      const list = Array.isArray(res?.runs) ? res.runs : [];
      setRuns(list);
      const tpls = res?.templates || {};
      savedTemplatesRef.current = tpls;
      setSavedTemplates(tpls);
      setSelectedRunId((prev) => {
        if (prev && list.some((r) => r.run_id === prev)) return prev;
        if (initialRunId && prev === initialRunId) return prev;
        if (initialRunId && list.some((r) => r.run_id === initialRunId)) return initialRunId;
        return list[0]?.run_id || prev || '';
      });
    } catch (e) {
      toast?.(`加载运行日志失败：${e.message}`, 'error');
    } finally {
      setLoading(false);
    }
  }, [projectFilter, statusFilter, initialRunId, toast]);

  useEffect(() => {
    if (initialRunId) {
      setProjectFilter('all');
      setStatusFilter('all');
      setSelectedRunId(initialRunId);
    }
  }, [initialRunId]);

  useEffect(() => { loadHistory(); }, [loadHistory]);

  useEffect(() => {
    if (!selectedRunId) { setReport(null); return; }
    let alive = true;
    setLoadingReport(true);
    api.runReport(selectedRunId)
      .then((res) => {
        if (!alive) return;
        const rep = res?.report || null;
        setReport(rep);
        if (rep) {
          const flowTpl = savedTemplatesRef.current[rep.flow_id] || rep.report_config || null;
          setActiveTemplate(flowTpl?.template || 'auto');
          const cs = flowTpl?.customSchema || {};
          setCustomDraft({
            title: cs.title || '',
            kpiVarsText: Array.isArray(cs.kpiVars) ? cs.kpiVars.join(', ') : '',
            showLogs: cs.showLogs !== false,
            showMap: Boolean(cs.showMap),
            showTable: cs.showTable !== false,
            exportFormat: flowTpl?.exportFormat || 'json',
          });
        }
      })
      .catch((e) => { if (alive) toast?.(`读取报告详情失败：${e.message}`, 'error'); })
      .finally(() => { if (alive) setLoadingReport(false); });
    return () => { alive = false; };
  }, [selectedRunId, toast, refreshId]);

  // Group runs by Flow Tier: 主任务流 (main) vs 子任务流 (sub)
  const groupedRuns = useMemo(() => {
    const main = [];
    const sub = [];
    for (const r of runs) {
      if (r.flow_kind === 'main') main.push(r);
      else sub.push(r);
    }
    return { main, sub };
  }, [runs]);

  const pinArtifacts = useMemo(() => {
    const arts = Array.isArray(report?.artifacts) ? report.artifacts : [];
    return arts.filter((a) => a?.data && Number.isFinite(Number(a.data.x)) && Number.isFinite(Number(a.data.y)));
  }, [report]);

  const effectiveTemplate = useMemo(() => {
    if (activeTemplate !== 'auto') return activeTemplate;
    if (pinArtifacts.length > 0) return 'spatial_pins';
    if ((report?.artifacts || []).length > 0) return 'metrics_table';
    return 'timeline';
  }, [activeTemplate, pinArtifacts.length, report]);

  const filteredLogs = useMemo(() => {
    const logs = Array.isArray(report?.logs) ? report.logs : [];
    const q = logSearch.trim().toLowerCase();
    return logs.filter((l) => {
      if (logLevel !== 'all' && l.level !== logLevel) return false;
      if (q && !String(l.message || '').toLowerCase().includes(q)) return false;
      return true;
    });
  }, [report, logLevel, logSearch]);

  const handleSaveTemplate = async () => {
    if (!report?.flow_id) return;
    setSavingTpl(true);
    try {
      const kpiVars = customDraft.kpiVarsText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.saveRunReportTemplate({
        flow_id: report.flow_id,
        template: effectiveTemplate,
        exportFormat: customDraft.exportFormat || 'json',
        customSchema: {
          title: customDraft.title.trim(),
          kpiVars,
          showLogs: customDraft.showLogs,
          showMap: customDraft.showMap,
          showTable: customDraft.showTable,
        },
      });
      setSavedTemplates((prev) => {
        const next = { ...prev, [report.flow_id]: res.config };
        savedTemplatesRef.current = next;
        return next;
      });
      toast?.(`已保存「${report.flow_name}」的专属报告展示模板`, 'success');
    } catch (e) {
      toast?.(`保存模板失败：${e.message}`, 'error');
    } finally {
      setSavingTpl(false);
    }
  };

  const renderRunItem = (r) => {
    const active = selectedRunId === r.run_id;
    const sm = STATUS_META[r.status] || STATUS_META.unknown;
    const Icon = sm.Icon;
    return (
      <div
        key={r.run_id}
        className={`studio-list-item ${active ? 'active' : ''}`}
        onClick={() => setSelectedRunId(r.run_id)}
      >
        <div className="row justify-between gap-6">
          <div className="row gap-6" style={{ minWidth: 0, flex: 1 }}>
            <Icon size={13} color={sm.color} style={{ flexShrink: 0 }} />
            <span className="studio-list-title" title={r.flow_name}>{r.flow_name}</span>
          </div>
          <span className="studio-pill" style={{ color: sm.color }}>{r.dry_run ? '试跑 · ' : ''}{sm.label}</span>
        </div>
        <div className="studio-list-meta">
          <span>{fmtTime(r.started_at || r.finished_at)} · {fmtDur(r.duration_ms)}</span>
          <span>
            {r.errorCount > 0 && <b style={{ color: '#ef4444', marginRight: 6 }}>错 {r.errorCount}</b>}
            {r.pinCount > 0 ? `${r.pinCount} 标点` : `${r.logCount} 日志`}
          </span>
        </div>
        {r.status === 'success' && <div className="muted-sm"><AcceptanceLabel status={r.acceptance_status} /></div>}
      </div>
    );
  };

  const renderLogsBlock = () => (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0 }}>
      {report?.error && (
        <div style={{ padding: '10px 12px', borderRadius: 8, background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)', color: '#fca5a5', fontSize: 12.5 }}>
          <b>终止/错误原因：</b>{report.error}
        </div>
      )}
      <div className="row justify-between gap-8" style={{ flexWrap: 'wrap' }}>
        <div className="studio-seg">
          {[['all', '全部'], ['error', '错误'], ['warn', '警告'], ['success', '成功'], ['info', '信息']].map(([lv, lbl]) => (
            <button key={lv} className={logLevel === lv ? 'active' : ''} onClick={() => setLogLevel(lv)}>{lbl}</button>
          ))}
        </div>
        <div className="row gap-6" style={{ position: 'relative' }}>
          <Search size={12} style={{ opacity: 0.6 }} />
          <input
            className="input"
            style={{ width: 220, height: 26, fontSize: 12 }}
            placeholder="搜索日志关键词..."
            value={logSearch}
            onChange={(e) => setLogSearch(e.target.value)}
          />
        </div>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg)', padding: 8, fontFamily: 'var(--mono)', fontSize: 12 }}>
        {filteredLogs.length === 0 ? (
          <div className="muted-sm p-8" style={{ textAlign: 'center' }}>暂无匹配日志记录</div>
        ) : (
          filteredLogs.map((l, idx) => {
            const col = l.level === 'error' ? '#f87171' : (l.level === 'warn' ? '#fbbf24' : (l.level === 'success' ? '#4ade80' : 'var(--text)'));
            return (
              <div key={idx} style={{ padding: '3px 4px', borderBottom: '1px solid rgba(255,255,255,0.04)', display: 'flex', gap: 8, color: col }}>
                <span style={{ opacity: 0.55, flexShrink: 0 }}>{fmtTime(l.ts).slice(6)}</span>
                <span style={{ opacity: 0.75, width: 46, flexShrink: 0 }}>[{(l.level || 'info').toUpperCase()}]</span>
                <span style={{ wordBreak: 'break-word' }}>{l.message}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );

  const renderSpatialBlock = () => {
    const firstMap = api.authUrl(pinArtifacts.find((p) => p.mapPreviewUrl)?.mapPreviewUrl || '');
    const worldSize = Number(pinArtifacts[0]?.data?.worldSize || 8192);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0 }}>
        <div className="row justify-between gap-8">
          <div className="row gap-6">
            <span className="studio-pill cyan">{pinArtifacts.length} 处空间标点</span>
            <div className="studio-seg">
              <button className={spatialLayout === 'split' ? 'active' : ''} onClick={() => setSpatialLayout('split')}><Columns size={12} /> 分屏</button>
              <button className={spatialLayout === 'map' ? 'active' : ''} onClick={() => setSpatialLayout('map')}><MapPin size={12} /> 大地图</button>
              <button className={spatialLayout === 'gallery' ? 'active' : ''} onClick={() => setSpatialLayout('gallery')}><ImageIcon size={12} /> 截图画廊</button>
            </div>
          </div>
          <div className="row gap-6">
            <a className="btn tiny primary" href={api.exportRunArtifactsUrl(report.run_id, 'meomarks')} download={`${report.run_id}.meomarks.json`}>
              <MapPin size={11} /> MeoMarks
            </a>
            <a className="btn tiny" href={api.exportRunArtifactsUrl(report.run_id, 'geojson')} download={`${report.run_id}.geojson`}>
              <Download size={11} /> GeoJSON
            </a>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: spatialLayout === 'split' ? '1fr 1fr' : '1fr', gap: 12, flex: 1, minHeight: 0 }}>
          {spatialLayout !== 'gallery' && (
            <div style={{ position: 'relative', border: '1px solid var(--border)', borderRadius: 10, background: 'var(--bg)', overflow: 'hidden', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <div style={{ position: 'relative', width: '100%', maxWidth: 480, aspectRatio: '1 / 1' }}>
                {firstMap && <img src={firstMap} alt="map" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', opacity: 0.9 }} />}
                <svg viewBox={`0 0 ${worldSize} ${worldSize}`} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}>
                  {pinArtifacts.map((p, i) => (
                    <g key={p.id || i}>
                      <circle cx={Number(p.data.x)} cy={Number(p.data.y)} r={140} fill="rgba(239,68,68,0.88)" stroke="#fff" strokeWidth={40} />
                      <text x={Number(p.data.x) + 180} y={Number(p.data.y) + 60} fill="#fff" fontSize={220} fontWeight="700">#{i + 1}</text>
                    </g>
                  ))}
                </svg>
              </div>
            </div>
          )}
          {spatialLayout !== 'map' && (
            <div style={{ overflowY: 'auto', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 10, alignContent: 'start' }}>
              {pinArtifacts.map((a, idx) => (
                <div key={a.id || idx} style={{ border: '1px solid var(--border)', borderRadius: 8, background: 'var(--panel-2)', overflow: 'hidden' }}>
                  {a.data?.url && (
                    <img
                      src={a.data.url}
                      alt={a.title}
                      style={{ width: '100%', height: 125, objectFit: 'cover', cursor: 'zoom-in', display: 'block' }}
                      onClick={() => setLightboxUrl(a.data.url)}
                    />
                  )}
                  <div style={{ padding: 8 }}>
                    <div style={{ fontWeight: 700, fontSize: 12.5 }}>{a.title}</div>
                    <div className="muted-sm" style={{ fontSize: 11.5, marginTop: 3 }}>{a.summary}</div>
                    <div className="muted-sm" style={{ fontSize: 11, marginTop: 4 }}>
                      坐标: ({Math.round(Number(a.data.x))}, {Math.round(Number(a.data.y))})
                    </div>
                  </div>
                </div>
              ))}
              {pinArtifacts.length === 0 && <div className="muted-sm p-8">本次运行未产生空间坐标标点</div>}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderMetricsTableBlock = (selectedVarKeys = null) => {
    const vars = report?.variables && typeof report.variables === 'object' ? report.variables : {};
    const entries = Object.entries(vars)
      .filter(([k]) => !k.startsWith('__'))
      .filter(([k]) => !selectedVarKeys || !selectedVarKeys.length || selectedVarKeys.includes(k));
    const arts = Array.isArray(report?.artifacts) ? report.artifacts : [];
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {entries.length > 0 && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 }}>
            {entries.slice(0, 12).map(([k, v]) => (
              <div key={k} style={{ padding: '10px 12px', borderRadius: 8, background: 'var(--panel-2)', border: '1px solid var(--border)' }}>
                <div className="muted-sm" style={{ fontSize: 11 }}>{k}</div>
                <div style={{ fontWeight: 700, fontSize: 15, marginTop: 4, wordBreak: 'break-all' }}>
                  {typeof v === 'object' ? JSON.stringify(v).slice(0, 48) : String(v)}
                </div>
              </div>
            ))}
          </div>
        )}
        <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
          <table className="mini-table" style={{ width: '100%' }}>
            <thead>
              <tr><th>时间</th><th>类型</th><th>标题</th><th>摘要 / 详情</th></tr>
            </thead>
            <tbody>
              {arts.length === 0 ? (
                <tr><td colSpan={4} style={{ textAlign: 'center', padding: 16, opacity: 0.6 }}>本次运行无结构化产出条目</td></tr>
              ) : arts.map((a, idx) => (
                <tr key={a.id || idx}>
                  <td>{fmtTime(a.ts)}</td>
                  <td><code>{a.kind || 'record'}</code></td>
                  <td><b>{a.title}</b></td>
                  <td>{a.summary || JSON.stringify(a.data || {}).slice(0, 100)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !lightboxUrl) onClose?.(); }}>
      <div className="modal studio">
        <div className="modal-head">
          <span className="modal-icon"><FileText size={17} /></span>
          <div className="modal-head-text">
            <div className="modal-title">运行日志与报告中心（Run Reports）</div>
            <div className="modal-sub">按项目与主/子任务流分级查看全部运行日志（含成功/失败/停止），支持多套内置结果模板与自定义子界面</div>
          </div>
          <div className="row gap-6">
            <button className="icon-btn" onClick={() => { loadHistory(); setRefreshId(n => n + 1); }} disabled={loading || loadingReport} title="刷新"><RefreshCw size={15} /></button>
            <button className="icon-btn" onClick={onClose} title="关闭"><X size={16} /></button>
          </div>
        </div>

        <div className="studio-body">
          {/* Left Hierarchical Run Tree */}
          <aside className="studio-sidebar narrow" style={{ width: 295 }}>
            <div className="studio-section" style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingBottom: 8 }}>
              <select className="select" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)}>
                <option value="all">全部项目</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              <div className="studio-seg" style={{ width: '100%' }}>
                {[['all', '全部'], ['success', '成功'], ['error', '失败'], ['stopped', '停止']].map(([st, lbl]) => (
                  <button key={st} style={{ flex: 1 }} className={statusFilter === st ? 'active' : ''} onClick={() => setStatusFilter(st)}>{lbl}</button>
                ))}
              </div>
            </div>

            <div className="studio-list">
              {loading && runs.length === 0 && <div className="muted-sm p-8">加载运行记录中…</div>}
              {!loading && runs.length === 0 && (
                <div className="muted-sm p-8" style={{ textAlign: 'center' }}>暂无运行记录</div>
              )}

              {groupedRuns.main.length > 0 && (
                <div>
                  <div
                    className="studio-list-head"
                    style={{ cursor: 'pointer', padding: '6px 8px' }}
                    onClick={() => setExpandedGroups((g) => ({ ...g, main: !g.main }))}
                  >
                    <span className="row gap-4">{expandedGroups.main ? <ChevronDown size={13} /> : <ChevronRight size={13} />} 主任务流</span>
                    <span className="studio-pill purple">{groupedRuns.main.length}</span>
                  </div>
                  {expandedGroups.main && groupedRuns.main.map(renderRunItem)}
                </div>
              )}

              {groupedRuns.sub.length > 0 && (
                <div style={{ marginTop: 6 }}>
                  <div
                    className="studio-list-head"
                    style={{ cursor: 'pointer', padding: '6px 8px' }}
                    onClick={() => setExpandedGroups((g) => ({ ...g, sub: !g.sub }))}
                  >
                    <span className="row gap-4">{expandedGroups.sub ? <ChevronDown size={13} /> : <ChevronRight size={13} />} 子任务流 / 独立运行</span>
                    <span className="studio-pill">{groupedRuns.sub.length}</span>
                  </div>
                  {expandedGroups.sub && groupedRuns.sub.map(renderRunItem)}
                </div>
              )}
            </div>
          </aside>

          {/* Right Report Workspace */}
          <div className="studio-main" style={{ padding: 12, gap: 10 }}>
            {(!report || report.run_id !== selectedRunId) && <div className="studio-empty">
              {loadingReport ? '正在加载运行报告…' : selectedRunId ? '无法读取这次运行报告，请刷新或选择其他运行。' : '在左侧选择任意一次运行查看完整日志与报告'}
            </div>}
            {report && report.run_id === selectedRunId && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0, opacity: loadingReport ? 0.72 : 1, transition: 'opacity 120ms ease' }}>
                {/* Report Header & Template Switcher */}
                <div className="studio-toolbar" style={{ borderRadius: 8, border: '1px solid var(--border)' }}>
                  <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
                    <span className={`studio-pill ${report.flow_kind === 'main' ? 'purple' : ''}`}>
                      {report.flow_kind === 'main' ? '主任务流' : '子任务流'}
                    </span>
                    <strong style={{ fontSize: 13.5 }}>{customDraft.title || report.flow_name}</strong>
                    <span className="studio-pill" style={{ color: (STATUS_META[report.status] || STATUS_META.unknown).color }}>
                      {report.dry_run ? '试跑 · ' : ''}{(STATUS_META[report.status] || STATUS_META.unknown).label}
                    </span>
                    {loadingReport && <span className="studio-pill">加载中…</span>}
                    <span className="muted-sm" style={{ fontSize: 11.5 }}>
                      耗时 {fmtDur(report.duration_ms)} · 日志 {(report.logs || []).length} · 产出 {(report.artifacts || []).length}
                    </span>
                  </div>

                  <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
                    <div className="studio-seg">
                      <button className={effectiveTemplate === 'timeline' ? 'active' : ''} onClick={() => setActiveTemplate('timeline')}><ListTree size={12} /> 执行日志</button>
                      <button className={effectiveTemplate === 'spatial_pins' ? 'active' : ''} onClick={() => setActiveTemplate('spatial_pins')}><MapPin size={12} /> 空间标点</button>
                      <button className={effectiveTemplate === 'metrics_table' ? 'active' : ''} onClick={() => setActiveTemplate('metrics_table')}><Table2 size={12} /> 指标数据</button>
                      {report.flow_id && <button className={effectiveTemplate === 'compare' ? 'active' : ''} onClick={() => setActiveTemplate('compare')}><Columns size={12} /> 离线对照</button>}
                      <button className={effectiveTemplate === 'custom' ? 'active' : ''} onClick={() => setActiveTemplate('custom')}><Sliders size={12} /> 自定义</button>
                    </div>
                    {onSendToReview && report?.flow_id && (
                      <>
                        <button
                          type="button"
                          className="btn tiny primary"
                          onClick={() => onSendToReview({
                            tab: 'reviews',
                            flowId: report.flow_id,
                            runId: report.run_id,
                            projectId: report.project || selectedProjectId,
                            reason: `运行报告复盘：${report.error || report.status || report.run_id}`,
                            autoTrigger: true,
                          })}
                          title="将本次运行日志、截图与现场一键送交 AI 审查"
                        >
                          <ShieldAlert size={11} /> AI 审查
                        </button>
                        <button
                          type="button"
                          className="btn tiny"
                          onClick={() => onSendToReview({
                            tab: 'live_debug',
                            flowId: report.flow_id,
                            runId: report.run_id,
                            projectId: report.project || selectedProjectId,
                            goal: report.error ? `修复上次运行报错：${report.error}` : '',
                            autoTrigger: false,
                          })}
                          title="前往 AI 审查中心启动该任务流的实机盯屏自愈"
                        >
                          <Eye size={11} /> 实机自愈
                        </button>
                      </>
                    )}
                    <a className="btn tiny" href={api.exportRunReportUrl(report.run_id, 'markdown')} download={`${report.run_id}_report.md`}>
                      <Download size={11} /> MD
                    </a>
                    <a className="btn tiny" href={api.exportRunReportUrl(report.run_id, 'json')} download={`${report.run_id}_report.json`}>
                      <Download size={11} /> JSON
                    </a>
                    <a className="btn tiny" href={api.exportRunArtifactsUrl(report.run_id, 'csv')} download={`${report.run_id}_artifacts.csv`}>
                      <Download size={11} /> CSV
                    </a>
                  </div>
                </div>

                <RunAcceptance key={report.run_id} report={report} toast={toast} onSaved={(id, acceptance) => {
                  setReport(prev => prev?.run_id === id ? { ...prev, acceptance } : prev);
                  setRuns(prev => prev.map(r => r.run_id === id ? { ...r, acceptance_status: acceptance.status } : r));
                }} />

                {/* Template Body */}
                {effectiveTemplate === 'compare' && <OfflineComparison key={report.run_id} report={report} />}
                {effectiveTemplate === 'timeline' && renderLogsBlock()}
                {effectiveTemplate === 'spatial_pins' && renderSpatialBlock()}
                {effectiveTemplate === 'metrics_table' && renderMetricsTableBlock()}
                {effectiveTemplate === 'custom' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10, flex: 1, minHeight: 0, overflowY: 'auto' }}>
                    <div style={{ padding: 10, borderRadius: 8, background: 'var(--panel-2)', border: '1px solid var(--border)', display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
                      <input
                        className="input"
                        style={{ width: 170, height: 28 }}
                        placeholder="自定义看板标题"
                        value={customDraft.title}
                        onChange={(e) => setCustomDraft((d) => ({ ...d, title: e.target.value }))}
                      />
                      <input
                        className="input"
                        style={{ width: 220, height: 28 }}
                        placeholder="高亮变量 KPI（逗号分隔）"
                        value={customDraft.kpiVarsText}
                        onChange={(e) => setCustomDraft((d) => ({ ...d, kpiVarsText: e.target.value }))}
                      />
                      <label className="switch-inline" style={{ fontSize: 12 }}>
                        <input type="checkbox" checked={customDraft.showTable} onChange={(e) => setCustomDraft((d) => ({ ...d, showTable: e.target.checked }))} /> 指标表
                      </label>
                      <label className="switch-inline" style={{ fontSize: 12 }}>
                        <input type="checkbox" checked={customDraft.showMap} onChange={(e) => setCustomDraft((d) => ({ ...d, showMap: e.target.checked }))} /> 空间地图
                      </label>
                      <label className="switch-inline" style={{ fontSize: 12 }}>
                        <input type="checkbox" checked={customDraft.showLogs} onChange={(e) => setCustomDraft((d) => ({ ...d, showLogs: e.target.checked }))} /> 日志流
                      </label>
                      <button className="btn tiny primary" disabled={savingTpl} onClick={handleSaveTemplate}>
                        <Save size={11} /> {savingTpl ? '保存中…' : '保存为该流程默认模板'}
                      </button>
                    </div>
                    {customDraft.showTable && renderMetricsTableBlock(customDraft.kpiVarsText.split(/[,，\s]+/).filter(Boolean))}
                    {customDraft.showMap && renderSpatialBlock()}
                    {customDraft.showLogs && renderLogsBlock()}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {lightboxUrl && (
        <div
          className="modal-backdrop"
          style={{ zIndex: 1200 }}
          onClick={() => setLightboxUrl('')}
        >
          <img src={lightboxUrl} alt="preview" style={{ maxWidth: '90vw', maxHeight: '88vh', borderRadius: 10, boxShadow: '0 20px 60px rgba(0,0,0,0.6)' }} />
        </div>
      )}
    </div>
  );
}
