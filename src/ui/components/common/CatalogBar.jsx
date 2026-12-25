import React, { useEffect, useRef, useState } from 'react';
import { FolderOpen, FileSpreadsheet, RefreshCw, Save } from 'lucide-react';
import { api } from '../../api.js';

export default function CatalogBar({ project, flowId, flush, onSynced }) {
  const [file, setFile] = useState('');
  const [saved, setSaved] = useState('');
  const [busy, setBusy] = useState(true);
  const [preview, setPreview] = useState(null);
  const previewEl = useRef(null);
  useEffect(() => {
    if (preview) previewEl.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [preview]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const scope = { project, flow_id: flowId };

  useEffect(() => {
    let live = true;
    setBusy(true);
    setPreview(null);
    api.catalog({ project, flow_id: flowId }).then(data => {
      if (!live) return;
      setFile(data.configured_path);
      setSaved(data.configured_path);
    }).catch(e => { if (live) setError(e.message); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [project, flowId]);

  async function perform(action) {
    if (busy || !file.trim()) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const input = { ...scope, path: file.trim() };
      if (action === 'open') {
        const result = await api.openCatalog(input);
        setNotice(result.exists ? '已定位目录文件。' : '未找到文件，已打开所在目录。');
      } else if (action === 'save') {
        const result = await api.saveCatalogPath(input);
        setPreview(null);
        setSaved(result.configured_path);
        setNotice('已保存当前项目的路径。');
      } else {
        if (flush && !await flush()) throw new Error('策略保存失败，已停止同步。请重试。');
        const confirm = action === 'apply';
        const result = await api.syncCatalog({ ...input, confirm, preview_id: confirm ? preview?.preview_id : undefined });
        if (result.preview) {
          setPreview(result);
        } else {
          setPreview(null);
          setSaved(result.configured_path);
          setNotice(`已更新 ${result.updated_flows} 条流程，可从各流程的历史快照恢复。`);
          await onSynced?.(result);
        }
      }
    } catch (e) {
      setError(e.message);
      setPreview(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="catalog-bar">
      <div className="row justify-between gap-8 mb-6" style={{ flexWrap: 'wrap' }}>
        <span className="catalog-bar-title"><FileSpreadsheet size={13} /> 策略目录 · 仅项目 {project}</span>
        <div className="row gap-6">
          <button type="button" className="btn tiny" disabled={busy || !file.trim()} onClick={() => perform('open')}>
            <FolderOpen size={11} /> 定位文件
          </button>
          <button type="button" className="btn tiny primary" disabled={busy || !file.trim()} onClick={() => perform('preview')}>
            <RefreshCw size={11} className={busy ? 'spin' : ''} /> 预览同步
          </button>
        </div>
      </div>
      <div className="row gap-6">
        <input className="input mono flex-1" aria-label="项目目录 CSV 路径" value={file} disabled={busy}
          placeholder="CSV 路径，相对路径基于数据目录"
          onChange={e => { setFile(e.target.value); setPreview(null); setNotice(''); }} />
        {file.trim() !== saved && (
          <button type="button" className="btn small" disabled={busy || !file.trim()} onClick={() => perform('save')}>
            <Save size={11} /> 保存项目路径
          </button>
        )}
      </div>
      {error && <div className="text-danger" role="alert">{error}</div>}
      {notice && <div className="muted-sm" role="status">{notice}</div>}
      {preview && (
        <div className="catalog-preview" ref={previewEl} role="region" aria-label="目录同步预览">
          <strong>{preview.changes.length ? `将更新 ${preview.changes.length} 条流程并保存项目路径` : '没有需要更新的策略'}</strong>
          <div className="catalog-changes">
            {preview.changes.map(flow => (
              <div key={flow.flow_id}>
                <strong>{flow.name} · {flow.flow_id}</strong>
                {flow.edits.map(row => (
                  <div key={row.key + row.field}>
                    {row.key} · {row.field === 'default' ? '默认值' : '已保存策略'}
                    {row.added.length > 0 && <div className="catalog-added">新增 {row.added.join('、')}</div>}
                    {row.removed.length > 0 && <div className="catalog-removed">移除 {row.removed.join('、')}</div>}
                  </div>
                ))}
              </div>
            ))}
            {preview.skipped.map(row => <div key={row.flow_id + row.key}>{row.name} · {row.group} · {row.reason}</div>)}
          </div>
          <div className="row gap-6">
            {preview.changes.length > 0 && (
              <button type="button" className="btn tiny primary" disabled={busy} onClick={() => perform('apply')}>确认同步到 {project}</button>
            )}
            <button type="button" className="btn tiny" disabled={busy} onClick={() => setPreview(null)}>关闭预览</button>
          </div>
        </div>
      )}
    </div>
  );
}
