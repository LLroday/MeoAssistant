import React, { useState } from 'react';
import { request } from '../../api.js';

const labels = { passed: '验收通过', pending: '待人工核实', failed: '验收未通过', unchecked: '目标未核验' };
const colors = { passed: '#22c55e', pending: '#f59e0b', failed: '#ef4444' };

export function AcceptanceLabel({ status }) {
  return <span style={{ color: colors[status] || 'var(--muted)' }}>{labels[status] || labels.unchecked}</span>;
}

export default function RunAcceptance({ report, onSaved, toast }) {
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const { status, reason, checks = [] } = report.acceptance || {};
  async function submit(id, passed) {
    setBusy(id);
    setError('');
    try {
      const result = await request('/api/runs/' + encodeURIComponent(report.run_id) + '/acceptance', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rule_id: id, passed, evidence: drafts[id]?.trim() }),
      });
      onSaved(result.run_id, result.acceptance);
      toast?.('已保存核实记录', 'success');
    } catch (e) {
      setError(e.message || '未能保存，请刷新报告后重试');
    } finally {
      setBusy('');
    }
  }
  const pending = checks.some(c => c.status === 'pending');
  return (
    <div style={{ padding: '8px 12px', border: '1px solid var(--border)', borderRadius: 8, maxHeight: '32%', overflowY: 'auto', fontSize: 12 }}>
      <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
        <strong><AcceptanceLabel status={status} /></strong>
        {!!checks.length && <span>{checks.filter(c => c.status === 'passed').length} / {checks.length} 项通过</span>}
        <span className="muted-sm">{pending ? '请写下核实依据，每项只能提交一次。' : reason || (!checks.length && '没有可核验的结果')}</span>
      </div>
      {error && <div role="alert" style={{ color: '#ef4444' }}>{error}</div>}
      {checks.map(c => (
        <div key={c.id} style={{ paddingTop: 6, overflowWrap: 'anywhere' }}>
          <AcceptanceLabel status={c.status} /> · <strong>{c.label}</strong>
          {c.evidence && <span> · {c.evidence}</span>}
          {c.reviewed_at && <span className="muted-sm"> · 人工核实于 {new Date(c.reviewed_at).toLocaleString()}</span>}
          {c.type === 'manual' && c.status === 'pending' && (
            <div className="row gap-6" style={{ marginTop: 5 }}>
              <input className="input" aria-label={'核实依据 ' + c.label} placeholder="填写实际看到的结果" maxLength={500}
                value={drafts[c.id] || ''} onChange={e => setDrafts({ ...drafts, [c.id]: e.target.value })} disabled={Boolean(busy)} />
              {[true, false].map(passed => (
                <button key={String(passed)} className={'btn tiny' + (passed ? ' primary' : '')}
                  disabled={Boolean(busy) || !drafts[c.id]?.trim()} onClick={() => submit(c.id, passed)}>
                  {passed ? '确认通过' : '未通过'}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
