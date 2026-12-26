import React, { useEffect, useState } from 'react';
import { X, Save, Undo2, ScanSearch, ImagePlus } from 'lucide-react';
import { api } from '../../api.js';
import { AnnotatedScreenImage } from './UiGraphPreviewOverlay.jsx';

const grid = { display: 'grid', gap: 10, minWidth: 0 };
const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 };
const muted = { color: 'var(--muted)', fontSize: 12 };
const label = (r, i) => '#' + (i + 1) + ' · ' + (r.note || r.id) + (r.width ? ' · ' + r.width + '×' + r.height : '');

function ImagePair({ graph, screen, reference, overlay, anchors, value, onPick, caption }) {
  const d = overlay?.detect || screen.detect;
  const actions = overlay?.actions || graph.edges.filter(e => e.from === screen.id);
  const dismiss = overlay?.dismiss || screen.dismiss;
  return <div style={{ ...grid, alignContent: 'start' }}>
    <div>{caption} · {value ? value.join(', ') : '点击标记对应点'}</div>
    {reference ? <AnnotatedScreenImage
      src={api.uiScreenRefUrl(graph.project, graph.id, reference.file)} alt={caption}
      refW={graph.reference_width} refH={graph.reference_height} sharedAnchors={anchors || graph.shared_anchors}
      showPredicates showActions predicates={[...(d.all || []), ...(d.any || []), ...(d.not || [])]}
      actions={[...actions, ...(dismiss ? [{ id: 'dismiss', action: dismiss, targetLabel: '关闭' }] : []),
        ...(value ? [{ id: 'point', action: { kind: 'click', x: value[0], y: value[1] }, color: '#0ea5e9', targetLabel: '对应点' }] : [])]}
      pickMode="point" onPickPoint={(x, y) => onPick([x, y])} /> : <div style={muted}>无对应参考图，可直接输入偏移量。</div>}
  </div>;
}

function Report({ result }) {
  const describe = r => r.status !== 'evaluated' ? r.error || '无法评测' : (r.matched_screens.join('、') || '未命中');
  return <div style={grid}>
    <strong>{result.can_apply ? '可保存为草稿' : '未通过离线校验'} · 对照图 {result.negatives} 张 · 误命中 {result.before_collisions.length} → {result.after_collisions.length} · 漏报 {result.before_misses.length} → {result.after_misses.length}</strong>
    {result.problems.map((p, i) => <span key={i} role="alert" style={{ color: 'var(--danger)' }}>{p}</span>)}
    {result.warnings.map((w, i) => <span key={i} style={{ color: 'var(--warn)' }}>{w}</span>)}
    <table style={{ textAlign: 'left', width: '100%', fontSize: 12 }}>
      <thead><tr><th>期望界面</th><th>同一参考图</th><th>原配置命中</th><th>校准后命中</th></tr></thead>
      <tbody>{result.rows.map(r => <tr key={r.screen_id + '/' + r.ref_id}>
        <td>{r.screen_id} · {r.selected ? '选中' : '对照'}</td><td>{r.ref_id}</td><td>{describe(r.before)}</td>
        <td style={{ color: r.after.self_hit && r.after.matched_screens.length === 1 ? 'inherit' : 'var(--danger)' }}>{describe(r.after)}</td>
      </tr>)}</tbody>
    </table>
    <details open>
      <summary>将修改 {result.changes.length} 处坐标</summary>
      <div style={{ maxHeight: 140, overflowY: 'auto' }}>
        {result.changes.map((c, i) => <div key={i}><code>{c.path}</code>　{String(c.from)} → {String(c.to)}</div>)}
      </div>
    </details>
    <details open>
      <summary>任务流引用与潜在引用 {result.affected_flows.length} 处</summary>
      {result.affected_flows.map((f, i) => <div key={i}>{f.name} · {f.flow_id} · {f.node_id || '脚本'} · {f.line ? '第 ' + f.line + ' 行' : '行号未知'} · {f.method}
        {f.dynamic ? '（需核对动态参数）' : ''}</div>)}
      <div style={muted}>仅静态检查直接调用 detectScreen / navigateTo 的脚本与代码节点。动态调用、别名和外部调用可能遗漏。</div>
    </details>
  </div>;
}

export default function UiGraphAdaptation({ graph, selectedIds, onClose, onSaved }) {
  const screens = Object.values(graph.screens);
  const initial = selectedIds.length ? selectedIds : [screens[0].id];
  const [chosen, setChosen] = useState(() => Object.fromEntries(initial.map(id => [id, graph.screens[id]?.refs.at(-1)?.id || ''])));
  const [focus, setFocus] = useState(initial[0]);
  const [oldId, setOldId] = useState('');
  const [points, setPoints] = useState([null, null]);
  const [offset, setOffset] = useState([0, 0]);
  const [actions, setActions] = useState(true);
  const [result, setResult] = useState(null);
  const [history, setHistory] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const screen = graph.screens[focus] || screens[0];
  const current = screen.refs.find(r => r.id === chosen[screen.id]);
  const previous = screen.refs.filter(r => r !== current);
  const old = previous.find(r => r.id === oldId) || previous.at(-1);
  const call = payload => api.adaptUiGraph(graph.project, graph.id, payload);
  const clear = () => { setResult(null); setNotice(''); setError(''); };
  const choose = (id, ref) => {
    clear();
    const next = { ...chosen };
    if (ref === null) delete next[id];
    else next[id] = ref;
    setChosen(next);
    setFocus(ref === null ? Object.keys(next)[0] || id : id);
    setOldId('');
    setPoints([null, null]);
  };
  const pick = (idx, point) => {
    if (busy) return;
    clear();
    const pair = points.map((p, i) => i === idx ? point : p);
    setPoints(pair);
    if (pair.every(Boolean)) setOffset(pair[1].map((v, i) => v - pair[0][i]));
  };

  useEffect(() => {
    let stale = false;
    setResult(null);
    call({ mode: 'history' }).then(res => { if (!stale) setHistory(res.history); })
      .catch(e => { if (!stale) setError(e.message); });
    return () => { stale = true; };
  }, [graph.id, graph.updated_at]);

  async function submit(mode, restore_id) {
    if (busy) return;
    if (mode === 'apply' && !window.confirm('保存已预览的坐标改动并重置相关验证状态？本次操作会创建恢复点。')) return;
    if (mode === 'restore' && !window.confirm('恢复该次校准前的整张图谱？此操作要求当前版本仍与校准后的版本一致。')) return;
    const targets = Object.entries(chosen).map(([screen_id, ref_id]) => ({ screen_id, ref_id }));
    setBusy(true);
    clear();
    try {
      const res = await call(mode === 'restore' ? { mode, restore_id } : {
        mode, targets, include_actions: actions, dx: offset[0], dy: offset[1],
        ...(mode === 'apply' && { preview_token: result.preview_token }),
      });
      if (mode === 'preview') setResult(res);
      else {
        onSaved(res.graph);
        setNotice(mode === 'restore' ? '已恢复校准前的图谱。' : '修改已保存为草稿，输入效果仍需人工复核。');
      }
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function register(file) {
    if (!file || busy) return;
    setBusy(true);
    clear();
    try {
      if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 8 * 1024 * 1024) throw new Error('只支持 8 MiB 以内的 PNG 或 JPEG');
      if (screen.refs.length >= 12) throw new Error('此界面已有 12 张参考图，请先整理参考图');
      const img = await createImageBitmap(file);
      try {
        if (img.width !== graph.reference_width || img.height !== graph.reference_height) throw new Error('参考图须与图谱参考尺寸相同');
      } finally { img.close(); }
      if (!window.confirm('将此截图另行登记为「' + screen.name + '」的参考图？这会保存截图，尚不改动坐标。')) return;
      const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error('读取参考图失败'));
        reader.readAsDataURL(file);
      });
      const res = await api.addUiScreenRef(graph.project, graph.id, screen.id, {
        base64, format: file.type === 'image/png' ? 'png' : 'jpg',
        width: graph.reference_width, height: graph.reference_height, note: '改版参考图',
        prevent_eviction: true,
      });
      onSaved(res.graph);
      choose(screen.id, res.ref.id);
      setNotice('已登记新版参考图。请复核偏移并预览。');
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }

  const count = Object.keys(chosen).length;
  return <div className="uigraph-lightbox-backdrop" role="dialog" aria-modal="true" aria-label="适配校准">
    <div className="uigraph-lightbox-panel">
      <div className="uigraph-lightbox-head">
        <strong>适配校准 · {graph.name} · {graph.reference_width}×{graph.reference_height}</strong>
        <span className="muted-sm">校准与评测均不发送输入</span>
        <button className="icon-btn tiny" disabled={busy} onClick={onClose} aria-label="关闭校准"><X size={16} /></button>
      </div>
      <div style={{ overflowY: 'auto', padding: 16, fontSize: 13 }}>
        <fieldset disabled={busy} style={{ ...grid, padding: 0, margin: 0, border: 0 }}>
          <b>1 · 选择整体平移的界面与新版参考图（{count}/12）</b>
          <div style={{ ...grid, maxHeight: 146, overflowY: 'auto' }}>
            {screens.map(s => <div key={s.id} style={row}>
              <label className="switch-inline"><input type="checkbox" checked={Object.hasOwn(chosen, s.id)}
                disabled={!Object.hasOwn(chosen, s.id) && count >= 12}
                onChange={e => choose(s.id, e.target.checked ? s.refs.at(-1)?.id || '' : null)} />{s.name} · {s.id}</label>
              {Object.hasOwn(chosen, s.id) && <>
                <select style={{ maxWidth: 340 }} className="input" value={chosen[s.id]} aria-label={s.name + '新版截图'}
                  onChange={e => choose(s.id, e.target.value)}>
                  {!s.refs.length && <option value="">尚无截图</option>}
                  {s.refs.map((r, i) => <option key={r.id} value={r.id}>{label(r, i)}</option>)}
                </select>
                <button className="btn small" disabled={screen.id === s.id} onClick={() => {
                  setFocus(s.id); setPoints([null, null]); setOldId('');
                }}>{screen.id === s.id ? '对照中' : '查看对照'}</button>
              </>}
            </div>)}
          </div>
          <div style={row}>
            <b>2 · {screen.name}　对照取点或直接填偏移量</b>
            {previous.length > 0 && <select style={{ maxWidth: 290 }} className="input" aria-label="旧参考图" value={old?.id}
              onChange={e => { setOldId(e.target.value); setPoints([null, null]); }}>
              {previous.map((r, i) => <option key={r.id} value={r.id}>旧图 {label(r, i)}</option>)}
            </select>}
            <label className="btn small"><ImagePlus size={13} /> 登记本地原尺寸截图
              <input type="file" hidden accept="image/png,image/jpeg" disabled={!Object.hasOwn(chosen, screen.id)}
                onChange={e => { const file = e.target.files[0]; e.target.value = ''; void register(file); }} />
            </label>
          </div>
          <div style={{ ...grid, gridTemplateColumns: 'repeat(2,minmax(0,1fr))' }}>
            <ImagePair graph={graph} screen={screen} reference={old} caption="旧图" value={points[0]} onPick={p => pick(0, p)} />
            <ImagePair graph={graph} screen={screen} reference={current} caption={result ? '新图 · 校准后' : '新图 · 原坐标'}
              overlay={result?.overlay[screen.id]} anchors={result?.shared_anchors} value={points[1]} onPick={p => pick(1, p)} />
          </div>
          <div style={muted}>先在旧图点击一个特征，再在新图点击它移动后的位置。所有选中界面会共用此平移量。仅支持整体平移，缩放与局部重排需单独校准。</div>
          <div style={row}>
            {['水平 ΔX', '垂直 ΔY'].map((title, i) => <label key={title}>{title}{' '}
              <input className="input" style={{ width: 88 }} type="number" step={1} value={offset[i]}
                onChange={e => { clear(); setPoints([null, null]); setOffset(offset.map((n, j) => i === j ? Number(e.target.value) : n)); }} />
            </label>)}
            <label className="switch-inline"><input type="checkbox" checked={actions}
              onChange={e => { clear(); setActions(e.target.checked); }} />同步平移关闭动作及出边坐标</label>
            <button className="btn small" disabled={!count || Object.values(chosen).some(v => !v)} onClick={() => submit('preview')}>
              <ScanSearch size={13} /> 同图离线预览
            </button>
          </div>
          {busy && <span>正在处理…</span>}
          {error && <div role="alert" style={{ color: 'var(--danger)' }}>{error}</div>}
          {notice && <span>{notice}</span>}
          {result && <>
            <Report result={result} />
            {result.can_apply && <button className="btn primary" onClick={() => submit('apply')}><Save size={14} /> 保存本次校准并创建恢复点</button>}
          </>}
          <b>3 · 恢复点</b>
          {!history.length && <div style={muted}>尚无校准记录。</div>}
          {history.map(h => <div style={row} key={h.restore_id}>
            <span>{new Date(h.created_at).toLocaleString()} · {h.targets.map(t => t.screen_id).join('、')} · ({h.dx}, {h.dy})</span>
            <button className="btn small" disabled={!h.can_restore} onClick={() => submit('restore', h.restore_id)}>
              <Undo2 size={12} /> {h.can_restore ? '恢复校准前版本' : '与当前版本不符'}
            </button>
          </div>)}
        </fieldset>
      </div>
    </div>
  </div>;
}
