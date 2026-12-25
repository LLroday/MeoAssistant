import React, { useState } from 'react';
import { api, request } from '../../api.js';
import { selectorForControl } from '../../../shared/ui-control.js';

function literal(value) {
  return value.startsWith('=') ? '\\' + value : value;
}

export default function UiControlPicker({ title, onSelect }) {
  const [result, setResult] = useState(null);
  const [selected, setSelected] = useState(-1);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const control = result?.controls[selected];
  const selector = control && selectorForControl(result.controls, control);
  const query = String(title || '').trim();
  const usable = query && !query.startsWith('=') && !query.includes('{');
  async function inspect() {
    setResult(null);
    setError('');
    setBusy(true);
    setSelected(-1);
    try {
      const { windows } = await api.windows();
      const candidates = windows.filter(w => w.title?.toLowerCase().includes(query.toLowerCase()));
      const exact = candidates.filter(w => w.title.trim().toLowerCase() === query.toLowerCase());
      const targets = exact.length ? exact : candidates;
      if (targets.length !== 1) throw new Error(targets.length ? '找到多个窗口，请先指定唯一标题' : '找不到目标窗口，请核对窗口标题');
      const win = targets[0];
      const data = await request('/api/runs/ui-controls', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hwnd: win.hwnd, process_id: win.pid, max_results: 100 }),
      });
      setResult({ ...data, title: win.title });
    } catch (e) {
      setError(e.message || '读取控件失败');
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="insp-section">
      <div className="insp-sec-title">窗口控件 · 只读选择</div>
      <div className="muted-sm">{usable ? '读取 ' + query + ' 的可用控件。只保存选中的定位字段。' : '先在流程属性中填写可唯一匹配的固定窗口标题。'}</div>
      <button className="btn tiny" disabled={!usable || busy} onClick={inspect}>{busy ? '正在识别…' : '读取窗口控件'}</button>
      {error && <div role="alert" className="field-help" style={{ color: '#ef4444' }}>{error}</div>}
      {result && (
        <>
          <div className="muted-sm">{result.title} · {result.controls.length} 个控件</div>
          {result.truncated && <div role="alert">控件树超出上限，无法验证唯一性。请缩小窗口内容后重试。</div>}
          {!result.controls.length && <div className="muted-sm">窗口未提供可用的控件。请检查目标或改用图像识别。</div>}
          {control && (
            <svg viewBox={'0 0 ' + result.width + ' ' + result.height} style={{ width: '100%', height: 106 }} aria-label="控件在客户区中的位置">
              <rect width={result.width} height={result.height} rx="4" fill="var(--bg)" stroke="currentColor" />
              <rect x={control.x - control.width / 2} y={control.y - control.height / 2} width={control.width} height={control.height}
                fill="#22d3ee77" stroke="#22d3ee" vectorEffect="non-scaling-stroke" />
            </svg>
          )}
          {!!result.controls.length && (
            <>
              <input className="input" placeholder="搜索标识、名称、类型" aria-label="筛选控件" value={filter} onChange={e => { setFilter(e.target.value); setSelected(-1); }} />
              <div style={{ maxHeight: 200, overflowY: 'auto' }}>
                {result.controls.map((c, i) => [c.name, c.controlType, c.automationId].some(s => s.toLowerCase().includes(filter.toLowerCase())) && (
                  <button key={i} className={'btn tiny' + (selected === i ? ' primary' : '')} style={{ width: '100%', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', textAlign: 'left' }}
                    title={c.name + ' · ' + c.automationId} onClick={() => setSelected(i)}>{c.source === 'winforms_button_class' ? 'Pane (BUTTON 类)' : c.controlType} · {c.name || c.automationId}</button>
                ))}
              </div>
              {control && (
                <>
                  <div className="muted-sm" style={{ overflowWrap: 'anywhere' }}>
                    {selector ? (control.automationId || control.name) + ' · 中心 ' + control.x + ', ' + control.y : '存在相同控件，无法唯一定位'}
                  </div>
                  <button className="btn tiny primary" disabled={!selector || result.truncated}
                    onClick={() => onSelect(Object.fromEntries(Object.entries(selector).map(([k, v]) => [k, literal(v)])))}>填入定位条件</button>
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
