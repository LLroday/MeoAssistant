import React, { useState } from 'react';
import { Download, Table2, X } from 'lucide-react';
import { request } from '../../api.js';

function table(args) {
  return request('/api/auto-tasks/table', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args),
  });
}

export function TableExport({ task, busy }) {
  const [format, setFormat] = useState('json');
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const download = async (failed) => {
    setPending(true);
    setNotice('');
    try {
      const res = await table({ task_id: task.id, format, action: failed ? 'export_failed' : 'export_results' });
      if (!res.count) { setNotice('没有已知失败行。请在清单中另行核实未知和未执行项。'); return; }
      const url = URL.createObjectURL(new Blob([res.content], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json' }));
      try {
        const el = document.createElement('a');
        el.href = url;
        el.download = (failed ? 'failed-' : 'results-') + task.id + '.' + format;
        el.click();
      } finally { URL.revokeObjectURL(url); }
      setNotice('已导出 ' + res.count + ' 行。' + (failed ? '逐行核实未完成后，可修正文件并重新导入。' : '每行最多列出最近 20 项产物摘要。')
        + (res.unresolved ? ' 另有 ' + res.unresolved + ' 行未执行或尚未核实。' : ''));
    } catch (e) { setNotice(e.message); }
    finally { setPending(false); }
  };
  return <section className="at-plan-row">
    <div className="row gap-8 flex-wrap">
      <strong>逐行结果</strong>
      <select className="input" style={{width:'auto'}} aria-label="表格导出格式" value={format} onChange={e => setFormat(e.target.value)}>
        <option value="json">JSON · 保留原值</option><option value="csv">CSV · 表格软件</option>
      </select>
      <button className="btn tiny" type="button" disabled={busy || pending} onClick={() => download(false)}><Download size={12}/> 全部结果</button>
      <button className="btn tiny" type="button" disabled={busy || pending} onClick={() => download(true)}>仅失败行输入</button>
    </div>
    <span className="muted-sm">仅失败行包含原映射列与行键。结果未知、未开始和待验收行留在清单内。{format === 'csv' && '疑似公式的内容会加单引号，重新导入请优先使用 JSON。'}</span>
    {notice && <div role="status">{notice}</div>}
  </section>;
}

export default function TableBatch({ flows, close, created }) {
  const [flow, setFlow] = useState('');
  const [mode, setMode] = useState('local');
  const [file, setFile] = useState(null);
  const [keyColumn, setKey] = useState('');
  const [mapping, setMapping] = useState({});
  const [custom, setCustom] = useState(false);
  const [raw, setRaw] = useState('{}');
  const [meta, setMeta] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function invalidate(clear = false) {
    setPreview(null);
    setError('');
    if (clear) {
      setMeta(null);
      setKey('');
      setMapping({});
      setCustom(false);
      setRaw('{}');
    }
  }
  async function pick(f) {
    invalidate(true);
    setFile(null);
    if (!f) return;
    setBusy(true);
    try {
      const format = f.name.split('.').at(-1).toLowerCase();
      if (!['csv', 'json'].includes(format) || f.size > 1048576) throw new Error('请选择 1 MiB 以内的 CSV 或 JSON 文件');
      const content = new TextDecoder('utf-8', { fatal: true }).decode(await f.arrayBuffer());
      setFile({ format, content });
    } catch (e) { setError('读取失败，请确认文件类型与 UTF-8 编码。' + e.message); }
    finally { setBusy(false); }
  }
  async function submit(action) {
    if (!file || !flow || busy) return;
    setBusy(true);
    setError('');
    try {
      const inspect = action === 'inspect';
      const args = { ...file, flow_id: flow, execution_mode: mode, action: inspect ? 'preview' : action };
      if (!inspect) {
        args.key_column = keyColumn;
        args.mapping = custom ? JSON.parse(raw) : mapping;
      }
      if (action === 'create') args.preview_id = preview.preview_id;
      const result = await table(args);
      if (inspect) {
        setMeta(result);
        setMapping(Object.fromEntries(result.fields.filter(p => result.columns.includes(p.key)).map(p => [p.key,p.key])));
      } else if (action === 'preview') setPreview(result);
      else created(result);
    } catch (e) { setPreview(null); setError(e.message); }
    finally { setBusy(false); }
  }
  return <div className="modal-backdrop" onKeyDown={e => { if (!busy && e.key === 'Escape') close(); }}>
    <section className="modal at-plan-modal" role="dialog" aria-modal="true" aria-label="从表格创建队列">
      <div className="modal-head">
        <div className="modal-icon"><Table2 size={18}/></div>
        <div className="modal-head-text"><div className="modal-title">从表格创建队列</div>
          <div className="modal-sub">每行调用一次同一流程。先核对输入，创建后手动启动。</div>
        </div>
        <button type="button" className="icon-btn" autoFocus disabled={busy} onClick={close} aria-label="关闭"><X size={16}/></button>
      </div>
      <div className="modal-body">
        <fieldset className="at-table-form" disabled={busy}>
          <label>任务流
            <select className="input" value={flow} onChange={e => { setFlow(e.target.value); invalidate(true); }}>
              <option value="">选择现有流程…</option>
              {flows.map(f => <option key={f.id} value={f.id}>{f.name} · {f.project || f.id}</option>)}
            </select>
          </label>
          <label>运行环境
            <select className="input" value={mode} onChange={e => { setMode(e.target.value); invalidate(); }}>
              <option value="local">本机</option><option value="child_session">Windows 子会话</option>
            </select>
          </label>
          <label>本地文件
            <input className="input" type="file" accept=".csv,.json" onChange={e => pick(e.target.files?.[0])}/>
          </label>
          <div className="muted-sm">支持带表头的 CSV 或 JSON 对象数组。UTF-8 编码，最多 1 MiB、500 行、100 列。预览由本机服务只读解析。行键和映射值保存在本地队列，关联队列会从分享包中排除。请单独分享基础流程，避免使用敏感数据。</div>
          {!meta && <button type="button" className="btn small" disabled={!file || !flow} onClick={() => submit('inspect')}>读取列名和参数</button>}
          {meta && <>
            <strong>{meta.total} 行 · {meta.columns.length} 列</strong>
            <label>唯一行标识
              <select className="input" value={keyColumn} onChange={e => { setKey(e.target.value); invalidate(); }}>
                <option value="">选择不会重复的列…</option>
                {meta.columns.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </label>
            <div className="row gap-8 flex-wrap">
              <strong>映射流程参数</strong>
              <label className="row gap-6"><input type="checkbox" checked={custom} onChange={e => {
                if (e.target.checked) setRaw(JSON.stringify(mapping, null, 2));
                setCustom(e.target.checked);
                invalidate();
              }}/> 使用 JSON</label>
            </div>
            {!meta.fields.length && <div role="alert">没有可映射的标量参数。请先在流程中声明文本、数字、布尔或下拉项。</div>}
            {custom ? <label>参数名到列名
              <textarea className="input" rows="5" value={raw} onChange={e => { setRaw(e.target.value); invalidate(); }} placeholder='{"amount":"数量"}'/>
            </label> : meta.fields.map(field => (
              <label key={field.key}>{field.label} · {field.key} ({field.type})
                <select className="input" value={mapping[field.key] || ''} onChange={e => {
                  const next = { ...mapping };
                  if (e.target.value) next[field.key] = e.target.value;
                  else delete next[field.key];
                  setMapping(next); invalidate();
                }}>
                  <option value="">沿用流程值</option>
                  {meta.columns.map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
            ))}
          </>}
        </fieldset>
        {error && <p role="alert" className="text-danger">{error}</p>}
        {preview && <div className="at-plan-row">
          {preview.first && <><strong>首行预览 · {preview.first.row_key}</strong>
            <pre>{JSON.stringify(preview.first.options, null, 2)}</pre></>}
          {preview.errors.length ? <strong>发现 {preview.errors.length} 处异常，请修正后再预览</strong> : <strong>全部 {preview.total} 行输入校验通过</strong>}
          {preview.errors.map((issue,i) => <div key={i} className="text-danger">{issue.row && '第 ' + issue.row + ' 行 · '}{issue.row_key} {issue.message}</div>)}
        </div>}
      </div>
      <div className="modal-foot">
        <button type="button" className="btn small" disabled={busy} onClick={close}>取消</button>
        <button type="button" className="btn small" disabled={busy || !meta || !keyColumn} onClick={() => submit('preview')}>校验与预览</button>
        <button type="button" className="btn small primary" disabled={busy || !preview?.preview_id} onClick={() => submit('create')}>创建手动队列</button>
      </div>
    </section>
  </div>;
}
