import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Terminal, Route, Gauge, Variable, ChevronDown, ChevronUp, Trash2, BookmarkCheck, Download, MapPin,
} from 'lucide-react';
import { formatTime, shortValue } from '../../helpers.js';
import { Select } from '../common/Select.jsx';
import { api } from '../../api.js';

export default function BottomPanel({
  collapsed,
  onToggleCollapse,
  logs,
  onClearLogs,
  allRunEntries = [],
  selectedRunId = '',
  onSelectRun,
  runStats,
  runVars,
  runArtifacts = [],
  onOpenArtifactsGallery,
  onFocusNode,
}) {
  const [tab, setTab] = useState('logs');
  const [logRunFilter, setLogRunFilter] = useState('all'); // 'all' | run_id
  const [artifactView, setArtifactView] = useState('table'); // 'table' | 'map'
  const logEndRef = useRef(null);

  const pinArtifacts = useMemo(() => (
    (runArtifacts || []).filter((a) => a?.data && typeof a.data === 'object' && Number.isFinite(Number(a.data.x)) && Number.isFinite(Number(a.data.y)))
  ), [runArtifacts]);

  const filteredLogs = useMemo(() => {
    if (logRunFilter === 'all') return logs;
    return logs.filter((l) => l.run_id === logRunFilter);
  }, [logs, logRunFilter]);

  useEffect(() => {
    if (!collapsed && tab === 'logs') {
      logEndRef.current?.scrollIntoView({ block: 'end' });
    }
  }, [filteredLogs.length, collapsed, tab]);

  const topNodes = useMemo(() => {
    const entries = Object.entries(runStats?.nodes || {}).map(([id, st]) => ({
      id,
      visits: st.visits || 0,
      errors: st.errors || 0,
      avgMs: st.visits ? Math.round((st.total_ms || 0) / st.visits) : 0,
      maxMs: st.max_ms || 0,
      totalMs: st.total_ms || 0,
    }));
    entries.sort((a, b) => b.totalMs - a.totalMs);
    return entries.slice(0, 20);
  }, [runStats]);

  const varEntries = useMemo(() => Object.entries(runVars || {}), [runVars]);
  const trail = runStats?.trail || [];

  return (
    <section className={`bottom-panel ${collapsed ? 'collapsed' : ''}`}>
      <div className="bp-bar">
        <div className="bp-tabs">
          <button className={`bp-tab ${tab === 'logs' ? 'active' : ''}`} onClick={() => { setTab('logs'); if (collapsed) onToggleCollapse(); }}>
            <Terminal size={13} /> 运行日志 <span className="count">{logs.length}</span>
          </button>
          <button className={`bp-tab ${tab === 'trail' ? 'active' : ''}`} onClick={() => { setTab('trail'); if (collapsed) onToggleCollapse(); }}>
            <Route size={13} /> 执行轨迹 <span className="count">{trail.length}</span>
          </button>
          <button className={`bp-tab ${tab === 'perf' ? 'active' : ''}`} onClick={() => { setTab('perf'); if (collapsed) onToggleCollapse(); }}>
            <Gauge size={13} /> 性能统计
          </button>
          <button className={`bp-tab ${tab === 'vars' ? 'active' : ''}`} onClick={() => { setTab('vars'); if (collapsed) onToggleCollapse(); }}>
            <Variable size={13} /> 运行变量 <span className="count">{varEntries.length}</span>
          </button>
          <button className={`bp-tab ${tab === 'artifacts' ? 'active' : ''}`} onClick={() => { setTab('artifacts'); if (collapsed) onToggleCollapse(); }}>
            <BookmarkCheck size={13} /> 运行成果 <span className="count">{runArtifacts.length}</span>
          </button>
        </div>
        <div className="row gap-6">
          {allRunEntries.length > 1 && !collapsed && (
            <Select
              className="tiny"
              style={{ width: 'auto', minWidth: 140 }}
              menuMinWidth={180}
              value={tab === 'logs' ? logRunFilter : (selectedRunId || '')}
              onChange={(e) => {
                const val = e.target.value;
                if (tab === 'logs') setLogRunFilter(val);
                if (val && val !== 'all') onSelectRun?.(val);
              }}
              title="按并行运行任务筛选日志 / 切换监控视图"
            >
              {tab === 'logs' && <option value="all">全部并行日志 ({logs.length})</option>}
              {allRunEntries.map((entry) => (
                <option key={entry.run.run_id} value={entry.run.run_id}>
                  {entry.run.status === 'running' ? '● ' : ''}{entry.run.flow_name || entry.run.flow_id}
                </option>
              ))}
            </Select>
          )}
          {tab === 'logs' && logs.length > 0 && !collapsed && (
            <button className="btn tiny ghost" onClick={onClearLogs} title="清空日志">
              <Trash2 size={11} /> 清空
            </button>
          )}
          {tab === 'artifacts' && !collapsed && (
            <div className="row gap-4">
              <button
                className="btn tiny primary"
                onClick={() => onOpenArtifactsGallery?.(selectedRunId || '')}
                title="打开全屏运行日志与报告中心（含历史记录、截图与标点看板）"
              >
                <MapPin size={11} /> 打开完整报告中心
              </button>
              {runArtifacts.length > 0 && selectedRunId && (
                <>
                  {pinArtifacts.length > 0 && (
                    <button
                      className={`btn tiny ${artifactView === 'map' ? 'accent' : 'ghost'}`}
                      onClick={() => setArtifactView((v) => (v === 'map' ? 'table' : 'map'))}
                      title="切换坐标点位 2D 分布预览"
                    >
                      <MapPin size={11} /> {artifactView === 'map' ? '切回列表' : `简图 (${pinArtifacts.length})`}
                    </button>
                  )}
                  <a className="btn tiny ghost" href={api.exportRunArtifactsUrl(selectedRunId, 'json')} download={`${selectedRunId}_artifacts.json`}>
                    <Download size={11} /> JSON
                  </a>
                  <a className="btn tiny ghost" href={api.exportRunArtifactsUrl(selectedRunId, 'csv')} download={`${selectedRunId}_artifacts.csv`}>
                    <Download size={11} /> CSV
                  </a>
                  {pinArtifacts.length > 0 && (
                    <a className="btn tiny ghost" href={api.exportRunArtifactsUrl(selectedRunId, 'meomarks')} download={`${selectedRunId}.meomarks.json`}>
                      <MapPin size={11} /> 导出标点
                    </a>
                  )}
                </>
              )}
            </div>
          )}
          <button className="icon-btn tiny" onClick={onToggleCollapse} title={collapsed ? '展开底栏' : '收起底栏'}>
            {collapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="bp-body">
          {tab === 'logs' && (
            <div className="log-list">
              {filteredLogs.length === 0 && <div className="empty-hint">暂无运行日志</div>}
              {filteredLogs.map((item) => (
                <div key={item.id} className={`log-row ${item.level || 'info'}`}>
                  <span className="log-ts">{item.ts}</span>
                  <span className={`log-lvl ${item.level || 'info'}`}>{item.level || 'info'}</span>
                  {allRunEntries.length > 1 && item.flow_name && (
                    <span className="log-flow-tag">{shortValue(item.flow_name, 14)}</span>
                  )}
                  <span className="log-msg">{item.message}</span>
                  {item.node_id && (
                    <button className="link-btn" onClick={() => onFocusNode?.(item.node_id)}>
                      {item.node_id}
                    </button>
                  )}
                </div>
              ))}
              <div ref={logEndRef} />
            </div>
          )}

          {tab === 'trail' && (
            <div className="table-wrap">
              {trail.length === 0 ? (
                <div className="empty-hint">暂无执行轨迹</div>
              ) : (
                <table className="mini-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>节点</th>
                      <th>出口</th>
                      <th>耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...trail].reverse().slice(0, 80).map((t, i) => (
                      <tr key={`${t.node_id}_${t.ts}_${i}`} onClick={() => onFocusNode?.(t.node_id)} className="clickable">
                        <td className="mono">{formatTime(t.ts)}</td>
                        <td>{t.title || t.node_id}</td>
                        <td><code>{t.port || '-'}</code></td>
                        <td className="mono">{t.ms} ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === 'perf' && (
            <div className="perf-view">
              <div className="perf-kpis">
                <div className="kpi-chip">
                  <span className="kpi-label">执行速率</span>
                  <span className="kpi-val">{runStats?.steps_per_sec ?? 0} 步/秒</span>
                </div>
                <div className="kpi-chip">
                  <span className="kpi-label">截图次数</span>
                  <span className="kpi-val">{runStats?.captures ?? 0} 次</span>
                </div>
                <div className="kpi-chip">
                  <span className="kpi-label">平均截屏耗时</span>
                  <span className="kpi-val">{runStats?.capture_avg_ms ?? 0} ms</span>
                </div>
              </div>
              {topNodes.length > 0 ? (
                <table className="mini-table">
                  <thead>
                    <tr>
                      <th>节点 ID</th>
                      <th>访问次数</th>
                      <th>错误</th>
                      <th>平均耗时</th>
                      <th>最大耗时</th>
                      <th>累计耗时</th>
                    </tr>
                  </thead>
                  <tbody>
                    {topNodes.map((n) => (
                      <tr key={n.id} onClick={() => onFocusNode?.(n.id)} className="clickable">
                        <td className="mono">{n.id}</td>
                        <td>{n.visits}</td>
                        <td className={n.errors > 0 ? 'text-danger' : ''}>{n.errors}</td>
                        <td className="mono">{n.avgMs} ms</td>
                        <td className="mono">{n.maxMs} ms</td>
                        <td className="mono">{n.totalMs} ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="empty-hint">运行任务流后将在此展示各节点耗时统计</div>
              )}
            </div>
          )}

          {tab === 'vars' && (
            <div className="table-wrap">
              {varEntries.length === 0 ? (
                <div className="empty-hint">暂无运行变量</div>
              ) : (
                <table className="mini-table">
                  <thead>
                    <tr>
                      <th>变量名</th>
                      <th>当前值</th>
                    </tr>
                  </thead>
                  <tbody>
                    {varEntries.map(([k, v]) => (
                      <tr key={k}>
                        <td className="mono">{k}</td>
                        <td className="mono">{shortValue(v, 160)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === 'artifacts' && (
            <div className="table-wrap">
              {runArtifacts.length === 0 ? (
                <div className="empty-hint">暂无运行成果（可通过 <code>meo.emitArtifact(...)</code> 或「记录运行成果」节点输出标记点、截图或结构化清单）</div>
              ) : artifactView === 'map' && pinArtifacts.length > 0 ? (() => {
                const xs = pinArtifacts.map((p) => Number(p.data.x));
                const ys = pinArtifacts.map((p) => Number(p.data.y));
                const minX = Math.min(...xs), maxX = Math.max(...xs);
                const minY = Math.min(...ys), maxY = Math.max(...ys);
                const padX = Math.max(40, (maxX - minX) * 0.12);
                const padY = Math.max(40, (maxY - minY) * 0.12);
                const spanX = Math.max(1, (maxX - minX) + padX * 2);
                const spanY = Math.max(1, (maxY - minY) + padY * 2);
                const W = 520, H = 200;
                const toSvg = (x, y) => [
                  20 + ((x - (minX - padX)) / spanX) * (W - 40),
                  16 + ((y - (minY - padY)) / spanY) * (H - 32),
                ];
                return (
                  <div className="row gap-12" style={{ alignItems: 'flex-start', padding: '6px 8px' }}>
                    <svg width={W} height={H} style={{ background: 'var(--bg-muted, rgba(15,23,42,0.06))', borderRadius: 6, border: '1px solid var(--border)' }}>
                      {pinArtifacts.length > 1 && (
                        <polyline
                          fill="none"
                          stroke="#38bdf8"
                          strokeOpacity="0.45"
                          strokeWidth="1.5"
                          strokeDasharray="4 3"
                          points={pinArtifacts.map((p) => toSvg(Number(p.data.x), Number(p.data.y)).join(',')).join(' ')}
                        />
                      )}
                      {pinArtifacts.map((p, idx) => {
                        const [sx, sy] = toSvg(Number(p.data.x), Number(p.data.y));
                        return (
                          <g key={p.id}>
                            <circle cx={sx} cy={sy} r="5.5" fill="#ef4444" stroke="#fff" strokeWidth="1.5" />
                            <text x={sx + 8} y={sy + 3} fontSize="10" fill="currentColor">
                              #{idx + 1} {p.title}
                            </text>
                            <title>{`${p.title} (${Math.round(Number(p.data.x))}, ${Math.round(Number(p.data.y))}) ${p.summary || ''}`}</title>
                          </g>
                        );
                      })}
                    </svg>
                    <div className="muted-sm" style={{ flex: 1 }}>
                      <div><strong>共 {pinArtifacts.length} 个空间标记点</strong></div>
                      <div>X 范围：{Math.round(minX)} ~ {Math.round(maxX)}</div>
                      <div>Y 范围：{Math.round(minY)} ~ {Math.round(maxY)}</div>
                      <div className="mt-6">悬停红点可查看完整坐标，右上角可一键导出 <code>.meomarks.json</code> / CSV / JSON。</div>
                    </div>
                  </div>
                );
              })() : (
                <table className="mini-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>类型</th>
                      <th>标题</th>
                      <th>摘要 / 坐标</th>
                      <th>标签</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...runArtifacts].reverse().map((a) => {
                      const d = a?.data && typeof a.data === 'object' ? a.data : null;
                      const coordStr = d && Number.isFinite(Number(d.x)) && Number.isFinite(Number(d.y))
                        ? `${d.region ? `[${d.region}] ` : ''}(${Math.round(Number(d.x))}, ${Math.round(Number(d.y))})`
                        : '';
                      return (
                        <tr key={a.id}>
                          <td className="mono">{formatTime(a.ts)}</td>
                          <td><code>{a.kind || 'record'}</code></td>
                          <td>
                            <div
                              className="row gap-6"
                              style={{ cursor: d?.url ? 'pointer' : 'default' }}
                              onClick={() => { if (d?.url) onOpenArtifactsGallery?.(selectedRunId || ''); }}
                              title={d?.url ? '点击在大图标点看板中放大查看现场截图' : ''}
                            >
                              {d?.url && <img src={d.url} alt="" style={{ width: 44, height: 28, objectFit: 'cover', borderRadius: 4, border: '1px solid var(--border)' }} />}
                              <span>{a.title}</span>
                            </div>
                          </td>
                          <td className="mono">{coordStr ? `${coordStr} ${a.summary || ''}` : (a.summary || shortValue(a.data, 100))}</td>
                          <td>{(a.tags || []).join(', ') || '-'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
