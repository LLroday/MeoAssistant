import React, { useEffect, useState } from 'react';
import {
  Server, Plus, Trash2, Play, Square, RefreshCw, Activity, Check, Terminal,
} from 'lucide-react';
import { api } from '../../api.js';

function emptySidecar() {
  return {
    id: `sidecar_${Math.random().toString(16).slice(2, 8)}`,
    name: '新的本地服务',
    project: '',
    description: '',
    command: '',
    cwd: '',
    base_url: '',
    health_url: 'http://127.0.0.1:8765/api/state',
    health_method: 'GET',
    health_timeout_ms: 3000,
    startup_timeout_ms: 15000,
    on_run_end_url: '',
    on_run_end_method: 'POST',
    on_run_end_timeout_ms: 2000,
    stop_on_exit: true,
    _isNew: true,
  };
}

export default function SidecarsTab({ toast }) {
  const [list, setList] = useState([]);
  const [editing, setEditing] = useState(null);
  const [logsFor, setLogsFor] = useState({ id: '', lines: [] });
  const [busyId, setBusyId] = useState('');

  const refresh = async () => {
    try {
      const res = await api.sidecars();
      setList(res.sidecars || []);
    } catch (e) {
      toast?.(`加载本地服务失败：${e.message}`, 'error');
    }
  };

  useEffect(() => { void refresh(); }, []);

  const saveEdit = async () => {
    if (!editing) return;
    setBusyId(editing.id || 'save');
    try {
      const payload = { ...editing };
      delete payload._isNew;
      delete payload.runtime;
      await api.saveSidecar(payload);
      toast?.(`已保存本地服务「${payload.name}」`, 'success');
      setEditing(null);
      await refresh();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setBusyId('');
    }
  };

  const runAction = async (id, action) => {
    setBusyId(`${id}:${action}`);
    try {
      const res = await api.sidecarAction(id, action);
      if (action === 'health') {
        toast?.(res.ok ? `探活正常 (${res.status || 'OK'}, ${res.latency_ms}ms)` : `探活失败：${res.error || '不可达'}`, res.ok ? 'success' : 'warn');
      } else if (action === 'stop') {
        toast?.('已发送停止信号', 'info');
      } else {
        toast?.(res.ok ? `服务就绪${res.pid ? ` (PID ${res.pid})` : ''}` : `操作未就绪：${res.error || ''}`, res.ok ? 'success' : 'warn');
      }
      await refresh();
    } catch (e) {
      toast?.(e.message, 'error');
    } finally {
      setBusyId('');
    }
  };

  const remove = async (sc) => {
    if (!window.confirm(`确定删除本地服务「${sc.name}」(${sc.id})？`)) return;
    try {
      await api.deleteSidecar(sc.id);
      if (editing?.id === sc.id) setEditing(null);
      if (logsFor.id === sc.id) setLogsFor({ id: '', lines: [] });
      await refresh();
      toast?.('已删除本地服务', 'info');
    } catch (e) {
      toast?.(e.message, 'error');
    }
  };

  const loadLogs = async (id) => {
    try {
      const res = await api.sidecarLogs(id, 120);
      setLogsFor({ id, lines: res.logs || [] });
    } catch (e) {
      toast?.(e.message, 'error');
    }
  };

  return (
    <div className="form-grid">
      <div className="row justify-between">
        <div>
          <h3>受管本地服务（Sidecar / 外部能力桥接）</h3>
          <p className="muted-sm">
            注册外部实时地图工具、本地视觉推理或自定义 HTTP 服务；任务流可通过 <code>system.sidecar</code> 节点或 <code>meo.sidecar.ensure(id)</code> 一键探活/拉起，并在退出时自动回收托管进程。
          </p>
        </div>
        <div className="row gap-6">
          <button className="btn small ghost" onClick={refresh}><RefreshCw size={12} /> 刷新</button>
          <button className="btn small primary" onClick={() => setEditing(emptySidecar())}><Plus size={12} /> 新增服务</button>
        </div>
      </div>

      {list.length === 0 && !editing && (
        <div className="empty-hint">尚未配置本地服务。点击「新增服务」注册外部实时地图桥接或本地视觉推理 Sidecar。</div>
      )}

      {list.map((sc) => {
        const rt = sc.runtime || {};
        const isRunning = rt.status === 'running' || rt.last_health_ok === true;
        return (
          <div key={sc.id} className="provider-card">
            <div className="row justify-between mb-6">
              <div className="row gap-8">
                <Server size={14} />
                <strong>{sc.name}</strong>
                <code>{sc.id}</code>
                <span className={`pill ${isRunning ? 'ok' : ''}`}>
                  {rt.managed ? `托管运行 (PID ${rt.pid})` : (rt.last_health_ok ? '外部在线' : (rt.status || 'stopped'))}
                </span>
              </div>
              <div className="row gap-4">
                <button className="btn tiny" disabled={!!busyId} onClick={() => runAction(sc.id, 'health')} title="健康检查">
                  <Activity size={11} /> 探活
                </button>
                <button className="btn tiny primary" disabled={!!busyId} onClick={() => runAction(sc.id, 'ensure')} title="确保就绪">
                  <Play size={11} /> 启动/就绪
                </button>
                {rt.managed && (
                  <button className="btn tiny ghost" disabled={!!busyId} onClick={() => runAction(sc.id, 'stop')} title="停止托管进程">
                    <Square size={11} /> 停止
                  </button>
                )}
                <button className="btn tiny ghost" onClick={() => loadLogs(sc.id)} title="查看日志">
                  <Terminal size={11} /> 日志
                </button>
                <button className="btn tiny ghost" onClick={() => setEditing({ ...sc })}>编辑</button>
                <button className="btn tiny danger" onClick={() => remove(sc)}><Trash2 size={11} /></button>
              </div>
            </div>
            <div className="muted-sm">
              {(sc.url || sc.base_url) && <div>服务地址：<code>{sc.url || sc.base_url}</code></div>}
              {sc.health_url && <div>健康探针：<code>{sc.health_url}</code></div>}
              {sc.on_run_end_url && <div>结束/急停清理：<code>{sc.on_run_end_method || 'POST'} {sc.on_run_end_url}</code></div>}
              {sc.command && <div>启动命令：<code>{sc.command}</code></div>}
              {rt.last_error && <div className="text-danger">最近错误：{rt.last_error}</div>}
            </div>
          </div>
        );
      })}

      {editing && (
        <div className="bench-box mt-8">
          <div className="row justify-between mb-8">
            <strong>{editing._isNew ? '新增本地服务' : `编辑服务：${editing.id}`}</strong>
            <button className="btn tiny ghost" onClick={() => setEditing(null)}>关闭</button>
          </div>
          <div className="grid-2 gap-8">
            <div className="field">
              <label>服务 ID（任务流引用标识）</label>
              <input className="input mono" value={editing.id} disabled={!editing._isNew} onChange={(e) => setEditing((s) => ({ ...s, id: e.target.value }))} placeholder="如 sidecar_map_bridge" />
            </div>
            <div className="field">
              <label>显示名称</label>
              <input className="input" value={editing.name} onChange={(e) => setEditing((s) => ({ ...s, name: e.target.value }))} />
            </div>
            <div className="field">
              <label>健康检查 URL（支持探活已手动启动的外部工具）</label>
              <input className="input mono" value={editing.health_url} onChange={(e) => setEditing((s) => ({ ...s, health_url: e.target.value }))} placeholder="http://127.0.0.1:8765/api/state?k=..." />
            </div>
            <div className="field">
              <label>服务根地址 base_url（可选；留空自动取健康检查 URL 的域名端口）</label>
              <input className="input mono" value={editing.base_url || ''} onChange={(e) => setEditing((s) => ({ ...s, base_url: e.target.value }))} placeholder="http://127.0.0.1:8765" />
            </div>
            <div className="field">
              <label>归属项目 ID（留空=全局通用）</label>
              <input className="input mono" value={editing.project} onChange={(e) => setEditing((s) => ({ ...s, project: e.target.value }))} placeholder="如 my-game-project" />
            </div>
            <div className="field">
              <label>结束/急停清理回调（可选；支持相对路径如 /release_all 或完整 URL）</label>
              <div className="row gap-6">
                <select className="input" style={{ width: 92 }} value={editing.on_run_end_method || 'POST'} onChange={(e) => setEditing((s) => ({ ...s, on_run_end_method: e.target.value }))}>
                  <option value="POST">POST</option>
                  <option value="GET">GET</option>
                  <option value="PUT">PUT</option>
                  <option value="DELETE">DELETE</option>
                </select>
                <input className="input mono" style={{ flex: 1 }} value={editing.on_run_end_url || ''} onChange={(e) => setEditing((s) => ({ ...s, on_run_end_url: e.target.value }))} placeholder="/release_all 或 http://127.0.0.1:8765/release_all" />
              </div>
            </div>
            <div className="field">
              <label>启动命令（可选；留空则仅作外部在线探活）</label>
              <input className="input mono" value={editing.command} onChange={(e) => setEditing((s) => ({ ...s, command: e.target.value }))} placeholder='例如: "D:/Tools/MapBridge/map-bridge.exe"' />
            </div>
            <div className="field">
              <label>工作目录（可选）</label>
              <input className="input mono" value={editing.cwd} onChange={(e) => setEditing((s) => ({ ...s, cwd: e.target.value }))} />
            </div>
          </div>
          <div className="row justify-between mt-8">
            <label className="settings-toggle-pill">
              <span className="meo-switch sm">
                <input type="checkbox" checked={editing.stop_on_exit !== false} onChange={(e) => setEditing((s) => ({ ...s, stop_on_exit: e.target.checked }))} />
                <span className="meo-switch-track" />
              </span>
              <span>助手退出时自动关闭托管进程</span>
            </label>
            <button className="btn small primary" disabled={!!busyId} onClick={saveEdit}>
              <Check size={12} /> 保存服务
            </button>
          </div>
        </div>
      )}

      {logsFor.id && (
        <div className="bench-box mt-8">
          <div className="row justify-between mb-6">
            <strong>服务日志：{logsFor.id}</strong>
            <div className="row gap-6">
              <button className="btn tiny ghost" onClick={() => loadLogs(logsFor.id)}><RefreshCw size={11} /> 刷新</button>
              <button className="btn tiny ghost" onClick={() => setLogsFor({ id: '', lines: [] })}>关闭</button>
            </div>
          </div>
          <pre className="code-block" style={{ maxHeight: 200, overflow: 'auto' }}>
            {logsFor.lines.length
              ? logsFor.lines.map((l) => `[${l.ts}] [${l.stream}] ${l.line}`).join('\n')
              : '暂无输出日志'}
          </pre>
        </div>
      )}
    </div>
  );
}
