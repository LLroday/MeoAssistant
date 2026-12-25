import React, { useEffect, useState } from 'react';
import { api, request } from '../../api.js';

const changes = { actions: '拟动作', conditions: '条件', branch: '分支', type: '类型', missing: '缺项' };

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取 ' + file.name));
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}

function Projection({ node }) {
  return node ? (
    <div style={{ overflowWrap: 'anywhere' }}>
      {node.conditions.map(c => <span key={c.id} className="studio-pill">{c.id} {c.matched ? '命中' : '未中'}</span>)}
      <div>{node.branch ? '分支 ' + node.branch : '仅数据'} · {node.actions.join(' → ') || '无直接动作'}</div>
    </div>
  ) : <span>无结果</span>;
}

function Results({ data }) {
  const { summary, samples, gaps } = data;
  return (
    <>
      <div><b>{summary.comparable} / {summary.total} 张可对照</b> · 分支变化 {summary.changed_branches} 次 · 拟动作变化 {summary.changed_actions} 次</div>
      <div className="muted-sm">{data.scope}</div>
      {['baseline', 'current'].map(key => {
        const score = summary[key];
        const revision = key === 'baseline' ? data.baseline_revision : data.current_revision;
        return (
          <div key={key}>
            <b>{key === 'baseline' ? '历史' : '当前'}</b> <code>{revision.slice(0, 8)}</code>
            {score.labeled > 0 ? ' · 标注 ' + score.labeled + ' 张 · 正确 ' + score.correct + ' · 误报 ' + score.false_positives + ' · 漏报 ' + score.false_negatives + ' · 缺失 ' + score.missing
              : ' · 无标注，仅展示变化'}
            {gaps[key].length > 0 && (
              <details>
                <summary style={{ cursor: 'pointer', color: '#f59e0b' }}>未覆盖 {gaps[key].length} 项</summary>
                {gaps[key].map((gap, i) => <div key={i}>{gap.type || gap.id} · {gap.reason}</div>)}
              </details>
            )}
          </div>
        );
      })}
      {samples.map((row, index) => (
        <div key={index} style={{ padding: 10, background: 'var(--bg)', borderRadius: 8 }}>
          <strong>{row.label}</strong> · {row.comparable ? '可对照' : '不可对照'}
          {row.expected_match !== undefined && (row.expected_match ? ' · 应命中' : ' · 不应命中')}
          {[row.error, row.baseline?.error, row.current?.error].filter(Boolean).map((msg, i) => <div key={i} style={{ color: '#f59e0b' }}>{msg}</div>)}
          {row.differences?.map(d => (
            <div key={d.id} style={{ display: 'grid', gridTemplateColumns: '1fr 1.5fr 1.5fr', gap: 8, marginTop: 8 }}>
              <div>{d.current?.title || d.baseline?.title}
                <div className="muted-sm">{d.fields.map(f => changes[f]).join('、') || '结果一致'}</div>
              </div>
              <div>历史<Projection node={d.baseline} /></div>
              <div>当前<Projection node={d.current} /></div>
            </div>
          ))}
        </div>
      ))}
    </>
  );
}

export default function OfflineComparison({ report }) {
  const [versions, setVersions] = useState([]);
  const [nodes, setNodes] = useState([]);
  const [frames, setFrames] = useState([]);
  const [nodeId, setNodeId] = useState('');
  const [ts, setTs] = useState('');
  const [samples, setSamples] = useState([]);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [runId, setRunId] = useState('');
  const flowId = report.flow_id;

  useEffect(() => {
    let alive = true;
    Promise.all([api.flowHistory(flowId), api.flow(flowId), api.runsHistory({ flowId, status: 'error', limit: 200 })])
      .then(([history, current, recent]) => {
        if (!alive) return;
        const failures = recent.runs.filter(r => r.has_error_frame && !r.dry_run);
        const first = failures.find(r => r.run_id === report.run_id);
        setFrames(failures);
        setRunId(first?.run_id || failures[0]?.run_id || '');
        if (first) setSamples([{ run_id: first.run_id, label: first.run_id }]);
        setVersions(history.history);
        setTs(history.history[0]?.ts || '');
        setNodes(current.flow.nodes.filter(n => n.type.startsWith('vision.') || n.type === 'control.reactor'));
        setLoaded(true);
      }).catch(e => { if (alive) setError(e.message); });
    return () => { alive = false; };
  }, [flowId, report.run_id]);

  const update = list => { setSamples(list); setResult(null); setError(''); };
  const addFiles = files => {
    if (files.some(f => f.size > 6 * 1024 * 1024) || files.length + samples.length > 8 ||
      [...files, ...samples.map(s => s.file)].reduce((n, file) => n + (file?.size || 0), 0) > 16 * 1024 * 1024) {
      setError('最多 8 张，单张不能超过 6 MiB，合计不能超过 16 MiB');
      return;
    }
    update([...samples, ...files.map(file => ({ file, label: file.name }))]);
  };
  async function compare() {
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const rows = await Promise.all(samples.map(async ({ file, ...rest }) => (
        file ? { ...rest, image_base64: await readFile(file) } : rest
      )));
      const response = await request('/api/runs/compare-offline', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ flow_id: flowId, baseline_ts: ts, node_id: nodeId || undefined, samples: rows }),
      });
      setResult(response);
    } catch (e) {
      setError(e.message || '无法完成离线对照');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'grid', alignContent: 'start', gap: 10, fontSize: 12.5 }}>
      <strong>同帧对照 · 历史快照与当前已保存版本</strong>
      <div className="muted-sm">只分析静态图片，不启动流程。支持多条件、像素、找色、颜色占比和反应器首帧。选择单节点后可标注预期结果。</div>
      {loaded && !versions.length && <div>暂无历史快照。修改并保存任务流后，可在这里对照旧版本。</div>}
      {versions.length > 0 && (
        <fieldset disabled={busy} style={{ display: 'grid', border: 0, padding: 0, gap: 8, minWidth: 0 }}>
          <div className="row gap-8">
            <select className="select" aria-label="历史快照" value={ts} onChange={e => { setTs(e.target.value); setResult(null); }}>
              {versions.map(v => <option key={v.ts} value={v.ts}>{v.ts} · {v.reason || '历史保存'}</option>)}
            </select>
            <select className="select" aria-label="对照节点" value={nodeId} onChange={e => {
              setNodeId(e.target.value);
              update(samples.map(s => ({ ...s, expected_match: undefined })));
            }}>
              <option value="">全部静态识别节点</option>
              {nodes.map(n => <option key={n.id} value={n.id}>{n.title || n.type} · {n.id}</option>)}
            </select>
          </div>
          <div className="row gap-8">
            <select className="select" aria-label="失败截图" value={runId} onChange={e => setRunId(e.target.value)}>
              {!frames.length && <option value="">本流程暂无失败截图</option>}
              {frames.map(r => <option key={r.run_id} value={r.run_id}>{new Date(r.started_at).toLocaleString()} · {r.run_id}</option>)}
            </select>
            <button className="btn tiny" disabled={!runId || samples.some(s => s.run_id === runId) || samples.length >= 8}
              onClick={() => update([...samples, { run_id: runId, label: runId }])}>添加失败截图</button>
          </div>
          <label>添加本地 PNG / JPEG　<input type="file" multiple accept="image/png,image/jpeg" onChange={e => {
            addFiles(Array.from(e.target.files || [])); e.target.value = '';
          }} /></label>
          <div className="muted-sm">最多 8 张，单张 6 MiB，总量 16 MiB。单边最多 8192 像素，单张不超过 1677 万像素。</div>
          {samples.map((sample, i) => (
            <div key={i} className="row gap-8">
              <span style={{ flex: 1, overflowWrap: 'anywhere' }}>{sample.label}</span>
              {nodeId && <select className="select" style={{ width: 130 }} aria-label={'预期 ' + sample.label}
                value={sample.expected_match === undefined ? '' : String(sample.expected_match)}
                onChange={e => update(samples.map((s, j) => i === j ? { ...s, expected_match: e.target.value === '' ? undefined : e.target.value === 'true' } : s))}>
                <option value="">不标注</option><option value="true">应命中</option><option value="false">不应命中</option>
              </select>}
              <button className="btn tiny" onClick={() => update(samples.filter((_, j) => j !== i))}>移除</button>
            </div>
          ))}
          <button className="btn primary" disabled={!ts || !samples.length} onClick={compare}>
            {busy ? '正在识别…' : '离线对照 ' + samples.length + ' 张样本'}
          </button>
        </fieldset>
      )}
      {error && <div role="alert" style={{ color: '#ef4444' }}>{error}</div>}
      {result && <Results data={result} />}
    </div>
  );
}
