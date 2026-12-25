import React, { useEffect, useState } from 'react';
import { CalendarClock, RefreshCw, X } from 'lucide-react';
import { request } from '../../api.js';

function clock(t) {
  return new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

const names = { 'session:child': '子会话', 'foreground:local': '本机前台' };
const resource = s => names[s] || s.replace(/^window:/, '窗口 ').replace(/^flow:/, '流程 ').replace(/^cdp:/, '浏览器 ');
const source = { auto_task: '自动任务', schedule: '单次预约', active: '正在运行' };
const certainty = { exclusive: '同时占用互斥资源', estimated: '按历史耗时推测重叠', unknown: '时长或目标不确定' };
const policy = { skip: '跳过当次', wait: '限时等待', fail: '记录失败' };

export function ConflictFields({ value, onChange }) {
  return <div className="row gap-6 flex-wrap mt-6">
    <span className="muted-sm">资源占用时</span>
    <select className="input" aria-label="资源占用时" style={{ width: 'auto' }}
      value={value.conflict_policy || 'fail'} onChange={e => onChange({ conflict_policy: e.target.value })}>
      {Object.entries(policy).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
    {value.conflict_policy === 'wait' && <label className="row gap-6 muted-sm">最长
      <input className="input at-num-input" type="number" min="1" max="86400" step="1"
        value={value.wait_limit_sec ?? 60} onChange={e => onChange({ wait_limit_sec: Number(e.target.value) })}/>
      秒，过期跳过
    </label>}
  </div>;
}

function ForecastDialog({ close, edit }) {
  const [version, refresh] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [focus, setFocus] = useState(false);
  const [limit, setLimit] = useState(60);
  useEffect(() => {
    let disposed = false;
    setData(null);
    setError('');
    request('/api/auto-tasks/schedule-preview').then(d => {
      if (!disposed) setData(d);
    }).catch(e => { if (!disposed) setError(e.message); });
    return () => { disposed = true; };
  }, [version]);
  const all = data?.entries || [];
  const alerts = all.filter(x => x.issues.length || x.conflicts.length || x.waiting_for);
  const entries = focus ? alerts : all;
  return <div className="modal-backdrop" onKeyDown={e => { if (e.key === 'Escape') close(); }}>
    <section className="modal at-plan-modal" role="dialog" aria-modal="true" aria-label="未来 24 小时资源占用">
      <div className="modal-head">
        <div className="modal-icon"><CalendarClock size={18}/></div>
        <div className="modal-head-text">
          <div className="modal-title">未来 24 小时资源占用</div>
          <div className="modal-sub">{data ? clock(data.from) + ' 至 ' + clock(data.to) : '只读排期预览'}</div>
        </div>
        <button type="button" className="btn tiny" onClick={() => refresh(v => v + 1)}><RefreshCw size={12}/> 刷新</button>
        <button type="button" className="icon-btn" autoFocus onClick={close} aria-label="关闭"><X size={16}/></button>
      </div>
      <div className="modal-body">
        {error && <div role="alert" className="text-danger">{error}</div>}
        {!data && !error && <p role="status">正在读取排期…</p>}
        {data && <>
          <div className="at-plan-stats">
            <strong>共 {all.length} 项</strong>
            <label><input type="checkbox" checked={focus} onChange={e => setFocus(e.target.checked)}/> 只看等待、冲突或异常（{alerts.length}）</label>
          </div>
          <p className="muted-sm">前台输入与子会话各自互斥，同一时间只能派发一项。其他重叠根据窗口名称、已保存的排期及相同配置的历史成功用时中位数推算。窗口实际归属、动态分支和完成时刻以运行时为准。可编辑任务错峰或设置限时等待。</p>
          {data.issues.map(msg => <p key={msg} className="text-danger">{msg}。修复后重新读取排期。</p>)}
          {data.truncated && <p className="alert warn">排期过密，仅显示部分触发，未列出的冲突仍可能发生。</p>}
          {!entries.length && <div className="muted-sm">{focus ? '未发现已知冲突或异常。' : '未来一天暂无排期。'}</div>}
          {entries.slice(0, limit).map(row => <article key={row.kind + row.id + row.run_at} className={'at-plan-row' + (row.conflicts.length ? ' needs-review' : '')}>
            <div className="row gap-8 flex-wrap">
              <strong>{row.name}</strong><span className="at-meta-chip">{source[row.kind]}</span>
              <span>{clock(row.run_at)} · {row.end_at ? '预计至 ' + clock(row.end_at) : '时长未知'}</span>
              {row.kind === 'auto_task' && <button type="button" className="btn tiny" onClick={() => { close(); edit(row.id); }}>编辑排期</button>}
            </div>
            <div className="muted-sm">{row.resources.map(resource).join('、') || '未预测到独占资源'}
              {row.conflict_policy && ' · 占用时' + policy[row.conflict_policy]}
              {row.conflict_policy === 'wait' && ' ' + row.wait_limit_sec + ' 秒'}
            </div>
            {row.waiting_for && <div>等待至 {clock(row.waiting_until)} · {row.waiting_for}</div>}
            {row.conflicts.map((c, i) => <div key={i}>{certainty[c.certainty]} · {resource(c.resource)} · 与「{c.name}」</div>)}
            {row.issues.map(msg => <div key={msg} className="text-danger">{msg}</div>)}
          </article>)}
          {entries.length > limit && <button type="button" className="btn small mt-8" onClick={() => setLimit(v => v + 60)}>继续查看（还剩 {entries.length - limit} 项）</button>}
        </>}
      </div>
    </section>
  </div>;
}

export default function ScheduleForecast({ edit }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="btn small" onClick={() => setOpen(true)}><CalendarClock size={13}/> 24 小时排期</button>
    {open && <ForecastDialog close={() => setOpen(false)} edit={edit}/>}
  </>;
}
