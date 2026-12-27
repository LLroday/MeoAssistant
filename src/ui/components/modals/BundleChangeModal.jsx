import React, { useEffect, useState } from 'react';
import { X, PackageOpen, Undo2 } from 'lucide-react';
import { request } from '../../api.js';
import { MAX_BUNDLE_FILE_BYTES } from '../../../shared/bundle-privacy.js';

const send = (route, body) => request('/api/bundles/' + route, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export default function BundleChangeModal({ onClose, onChanged, dirty, currentFlowId }) {
  const [version, setVersion] = useState(null);
  const [plan, setPlan] = useState(null);
  const [undo, setUndo] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    request('/api/bundles/last').then(res => {
      if (!live) return;
      setVersion(res.version);
      setUndo(res.version?.status === 'pending');
    }).catch(e => { if (live) setError(e.message); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, []);

  async function inspect(file) {
    if (!file || busy) return;
    setBusy(true); setUndo(false); setPlan(null); setError('');
    try {
      if (file.size > MAX_BUNDLE_FILE_BYTES) throw new Error('文件过大，请分批导出');
      setPlan(await send('preview', { bundle: JSON.parse(await file.text()) }));
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }

  const changes = (undo ? version : plan)?.changes || [];
  const wouldDeleteOpen = undo && changes.some(item => item.action === 'add' && item.path === 'flows/' + currentFlowId + '.json');
  const blocked = busy || dirty || wouldDeleteOpen || (!undo && (!plan || plan.blocked));
  async function confirm() {
    if (blocked) return;
    setBusy(true); setError('');
    try {
      const result = undo ? await send('undo', { rollback_id: version.id }) : await send('apply', { preview_id: plan.preview_id });
      await onChanged(result);
    } catch (e) { setError(e.message); setBusy(false); }
  }

  return <div className="modal-backdrop">
    <div className="modal bundle-modal import-report" role="dialog" aria-modal="true" aria-label="任务包版本">
      <div className="modal-head"><div className="row gap-8">
        <PackageOpen size={18} /><strong>任务包导入与回滚</strong>
      </div><button className="icon-btn" disabled={busy} onClick={onClose} aria-label="关闭"><X size={16}/></button></div>
      <div className="modal-body bundle-modal-body">
        <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
          <label className="btn">选择本地任务包
            <input type="file" aria-label="选择本地任务包" hidden accept=".json,.meoauto.json,.meobundle.json"
              disabled={busy || version?.status === 'pending'} onChange={e => { void inspect(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
          {version && <button className="btn" disabled={busy || undo} onClick={() => { setUndo(true); setError(''); }}>
            <Undo2 size={14}/> 查看回滚 · {version.name || '未命名包'} · {new Date(version.time).toLocaleString()}
          </button>}
          {undo && plan && <button className="btn" onClick={() => setUndo(false)}>返回导入预览</button>}
        </div>
        {!undo && !plan && <p>支持 .meobundle.json 和 .meoauto.json。先查看差异，再确认写入。只导入来源可信的脚本与服务。</p>}
        {undo && <p>{version?.status === 'pending' ? '上次写入意外中断，请先恢复。' : '回滚将还原下列文件，撤销新增项。'} 如果文件有新修改，系统会阻止覆盖。</p>}
        {!undo && plan && <>
          <h3>{plan.bundle_name || '未命名包'} · {plan.changes.length} 项变化</h3>
          <div className="bundle-stats-grid compact">
            <div><span>保留配置</span><b>{plan.preserved_user_configs}</b></div>
            <div><span>保留方案</span><b>{plan.preserved_presets}</b></div>
            <div><span>升级流程</span><b>{plan.upgraded_flows.length}</b></div>
            <div><span>禁用新触发器</span><b>{plan.disabled_auto_task_triggers}</b></div>
          </div>
          <p>已有调度保持原状态。请核对脚本、服务和目标窗口。确认后只保留这一次的回滚点。</p>
          {plan.trigger_review.map(task => <div key={task.id}>
            <b>{task.name}</b> · {task.enabled ? '保留启用' : '已停用'} · {task.trigger}
            {task.next_run_at ? ' · ' + new Date(task.next_run_at).toLocaleString() : ''}
            <span className="bundle-ic-warn">{task.stale && ' · 断点与新版不兼容'} {task.issues.join('，')}</span>
          </div>)}
          {plan.preflight?.map(check => <div key={check.id} className={'bundle-ic-' + check.status}>{check.title} · {check.summary}</div>)}
          {[...new Set([...plan.warnings, ...plan.dependency_warnings])].map(m => <div key={m} className="bundle-ic-warn">{m}</div>)}
          {plan.blocked && <p role="alert">没有可应用的变更，或存在版本与依赖问题。</p>}
        </>}
        {changes.map(c => <div key={c.path} style={{ display: 'grid', gridTemplateColumns: '52px 1fr', gap: 8, padding: '4px 0' }}>
          <b>{undo ? c.action === 'add' ? '删除' : '还原' : c.action === 'add' ? '新增' : '更新'}</b>
          <span style={{ overflowWrap: 'anywhere' }}>{c.path} {c.fields?.length > 0 && <small> · {c.fields.join(' / ')}</small>}</span>
        </div>)}
        {error && <p role="alert" className="bundle-ic-err">{error}</p>}
        {dirty && <p role="alert">请先保存编辑器里的变更。</p>}
        {wouldDeleteOpen && <p role="alert">回滚会删除当前任务流，请先切换到其他任务流。</p>}
      </div>
      <div className="modal-foot bundle-modal-foot">
        <span className="muted-tiny">{busy ? '正在处理…' : undo ? '回滚仅适用于最近一次导入' : '预览保留五分钟'}</span>
        <div className="row gap-8">
          <button className="btn" disabled={busy} onClick={onClose}>取消</button>
          <button className="btn primary" disabled={blocked} onClick={confirm}>{undo ? '确认回滚' : '确认导入'}</button>
        </div>
      </div>
    </div>
  </div>;
}
