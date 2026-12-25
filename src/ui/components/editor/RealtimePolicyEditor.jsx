import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, Plus, Trash2, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../../api.js';
import { ConditionFields } from '../inspector/ReactorRulesEditor.jsx';
import {
  cueKinds, newCue, newPolicy, newPolicyRule, readPolicy, compilePolicy, validatePolicy,
} from '../../../shared/realtime-policy.js';

const grid = { display: 'grid', gap: 10, minWidth: 0 };
const columns = { ...grid, gridTemplateColumns: 'repeat(auto-fit,minmax(112px,1fr))' };
const panel = { ...grid, padding: 12, background: 'var(--panel)', border: '1px solid var(--border)', borderRadius: 8 };
const reasons = {
  effect_verified: '观察到预期变化', preempted: '被抢占', stale_frame: '验证画面已过期',
  hold_failed: '未保持到窗口结束', effect_timeout: '未观察到效果', limit_reached: '达到次数上限',
  window_occluded: '遮挡或失焦', timeout: '运行时限到达', controller_stopped: '控制器停止',
  no_dispatch: '没有派发动作', incomplete_receipts: '含未经确认的动作',
};
const explain = key => reasons[key] || key;
const ms = value => Number.isFinite(value) ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(value % 1000).padStart(3, '0') : '—';

function Num({ label, value, onChange, min = 0, max }) {
  return <label className="field">{label}
    <input type="number" className="input" min={min} max={max} value={value}
      onChange={e => onChange(e.target.value === '' ? '' : Number(e.target.value))} />
  </label>;
}

function Choice({ label, options, value, onChange }) {
  return <label className="field">{label}
    <select className="input" value={value} onChange={e => onChange(e.target.value)}>
      {Object.entries(options).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
    </select>
  </label>;
}

function Cue({ value, onChange }) {
  return <ConditionFields when={value} onChange={onChange} allowedKinds={cueKinds} createCondition={newCue} allowNegate={false} />;
}

function PolicyRule({ rule: r, update }) {
  const act = r.action;
  const action = patch => update({ action: { ...act, ...patch } });
  const number = (key, label, min, max) => <Num label={label} min={min} max={max} value={r[key]} onChange={v => update({ [key]: v })} />;
  return <>
    <div style={columns}>
      <label className="field">规则名称<input className="input" value={r.name} maxLength={64} onChange={e => update({ name: e.target.value })} /></label>
      <Choice label="轨道" value={r.track} options={{ action: '主操作', movement: '移动', camera: '视角' }} onChange={track => update({ track })} />
      {number('priority', '优先级', 0, 999)}
      <Choice label="抢占范围" value={r.interrupt} options={{ off: '不抢占', self: '本轨道', all: '全部轨道' }} onChange={interrupt => update({ interrupt })} />
      <label className="switch-inline"><input type="checkbox" checked={r.interruptible} onChange={e => update({ interruptible: e.target.checked })} />可被抢占</label>
    </div>
    <div style={columns}>
      {number('sustainTicks', '连续命中帧数', 1, 60)}
      {number('cooldownMs', '独立冷却 (ms)', 0, 120000)}
      {number('limit', '派发次数上限', 1, 20)}
    </div>
    <b>触发信号</b>
    <Cue value={r.cue} onChange={cue => update({ cue })} />
    <div style={columns}>
      <Choice label="输入动作" value={act.type} options={{ key: '单键', click: '点击' }} onChange={type => update({ action: type === 'click'
        ? { type, button: 'left', x: '', y: '', holdMs: 40, jitterPx: 0 } : { type, key: '', holdMs: 40 } })} />
      {act.type === 'click' ? <>
        <Choice label="按键" value={act.button} options={{ left: '左键', right: '右键' }} onChange={button => action({ button })} />
        <Num label="参考 X" value={act.x} onChange={x => action({ x })} />
        <Num label="参考 Y" value={act.y} onChange={y => action({ y })} />
      </> : <label className="field">按键<input className="input" placeholder="space / a / f1" value={act.key}
        onChange={e => action({ key: e.target.value.toLowerCase().trim() })} /></label>}
      <Num label="按住 (ms)" value={act.holdMs} min={15} max={act.type === 'key' ? 5000 : 200} onChange={holdMs => action({ holdMs })} />
    </div>
    <b>输入完成后验证</b>
    <div style={columns}>
      <Choice label="预期变化" options={{ clear: '原信号消退', appear: '新信号出现' }} value={r.effect ? 'appear' : 'clear'}
        onChange={mode => update({ effect: mode === 'clear' ? null : newCue('pixels') })} />
      <Choice label="验证方式" options={{ any: '任一帧', hold: '持续保持' }} value={r.verifyMode} onChange={verifyMode => update({ verifyMode })} />
      {[0, 1].map(i => <Num key={i} label={(i ? '终点' : '起点') + ' (ms)'} value={r.verifyWindowMs[i]} max={10000}
        onChange={v => update({ verifyWindowMs: r.verifyWindowMs.map((n, j) => i === j ? v : n) })} />)}
    </div>
    {r.effect && <><span className="muted-sm">仅当新信号尚未出现时派发。验证窗口内须从未命中变为命中。</span>
      <Cue value={r.effect} onChange={effect => update({ effect })} /></>}
  </>;
}

function Receipts({ flowId }) {
  const [reload, setReload] = useState(0);
  const [runs, setRuns] = useState([]);
  const [id, setId] = useState('');
  const [data, setData] = useState(null);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let stale = false;
    setData(null);
    setMessage('正在读取最近运行…');
    api.runs().then(({ runs: all }) => {
      if (stale) return;
      const options = all.filter(run => run.flow_id === flowId);
      setRuns(options);
      setId(options[0]?.run_id || '');
      if (!options.length) setMessage('最近运行中没有此任务。保存脚本并运行后刷新。');
    }).catch(e => { if (!stale) setMessage(e.message); });
    return () => { stale = true; };
  }, [flowId, reload]);
  useEffect(() => {
    if (!id) return;
    let stale = false;
    setData(null);
    setMessage('正在读取回执…');
    api.runArtifacts(id).then(({ artifacts }) => {
      if (stale) return;
      const item = artifacts.filter(a => a.kind === 'realtime_policy' && a.data?.version === 1).at(-1);
      if (!item) return setMessage('未找到策略回执。请查看运行状态及日志，不能据此确认效果。');
      setMessage('');
      setData(item.data);
    }).catch(e => { if (!stale) setMessage(e.message); });
    return () => { stale = true; };
  }, [id, reload]);

  return <section style={panel}>
    <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
      <strong>运行回执</strong>
      <select aria-label="选择本任务的运行" className="input flex-1" value={id} onChange={e => setId(e.target.value)}>
        {runs.map(r => <option value={r.run_id} key={r.run_id}>{new Date(r.started_at).toLocaleString()} · {r.status} · {r.run_id}</option>)}
      </select>
      <button className="btn small" onClick={() => setReload(x => x + 1)}><RefreshCw size={12} /> 刷新</button>
    </div>
    {message && <div className="muted-sm">{message}</div>}
    {data && <>
      <div>{data.dryRun ? '干跑' : data.observeOnly ? '仅观察' : '真实输入'} · {data.actualHz ?? '—'} Hz · 抢占 {data.preemptions ?? '—'} 次 · {explain(data.reason)}
        {data.failure && <span className="tag warn">{explain(data.failure)}</span>}</div>
      {Object.entries(data.observed || {}).map(([key, obs]) => <div key={key} className="muted-sm">{obs.name} · 命中 {obs.matchedFrames} 帧 · 满足信号 {obs.eligibleFrames} 帧 ·
        派发 {data.ruleEfficacy?.[key]?.hits ?? '—'} 次 · 效果 {data.ruleEfficacy?.[key]?.effectiveHits ?? '—'}/{data.ruleEfficacy?.[key]?.verifiedSamples ?? '—'} 次</div>)}
      {!data.receipts?.length ? <span className="muted-sm">没有动作回执，效果未验证。</span> :
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', whiteSpace: 'nowrap', textAlign: 'left', fontVariantNumeric: 'tabular-nums' }}>
            <thead><tr>{['规则', '派发', '输入完成', '判定', '耗时', '结果'].map(v => <th key={v}>{v}</th>)}</tr></thead>
            <tbody>{data.receipts.map(r => <tr key={r.attemptId}>
              <td>#{r.attemptId} {data.observed[r.ruleId]?.name || r.ruleId}</td>
              <td>{ms(r.dispatchedAt)}</td><td>{ms(r.inputCompletedAt)}</td><td>{ms(r.resolvedAt)}</td><td>{r.elapsedMs} ms</td>
              <td><span className={'tag ' + (r.status === 'confirmed' ? 'ok' : 'warn')}>{explain(r.reason)}</span></td>
            </tr>)}</tbody>
          </table>
        </div>}
      <span className="muted-sm">{data.maturity?.summary} · 画面变化不能单独证明任务达成。</span>
    </>}
  </section>;
}

export default function RealtimePolicyEditor({ flow, onApply, onClose }) {
  const [original] = useState(() => {
    const source = flow.script || '';
    try { return { source, block: readPolicy(source) }; }
    catch (e) { return { source, error: e.message }; }
  });
  const [policy, setPolicy] = useState(() => original.block?.spec || newPolicy(flow.target));
  const [expanded, setExpanded] = useState(policy.rules[0].id);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const current = useRef(null);
  useEffect(() => {
    current.current = flow;
    return () => { current.current = null; };
  }, [flow]);
  const patch = changes => {
    setError('');
    setDirty(true);
    setPolicy({ ...policy, ...changes });
  };
  const add = () => {
    let n = 1;
    while (policy.rules.some(r => r.id === 'r' + n)) n++;
    const next = newPolicyRule('r' + n);
    patch({ rules: [...policy.rules, next] });
    setExpanded(next.id);
  };
  const remove = rule => {
    const rules = policy.rules.filter(r => r !== rule);
    patch({ rules });
    if (expanded === rule.id) setExpanded(rules[0].id);
  };
  let invalid = '';
  try { validatePolicy(policy); } catch (e) { invalid = e.message; }
  const apply = async () => {
    setBusy(true);
    setError('');
    try {
      const script = compilePolicy(policy, original.source);
      const result = await api.validateCode(script, 'async');
      if (!result.ok) throw new Error(result.error || '脚本校验失败');
      if (!current.current) return;
      if (current.current !== flow || (flow.script || '') !== original.source) throw new Error('任务已更新，请重新打开策略编辑器');
      const target = { ...flow.target, window_title: policy.window_title, hwnd: 0, reference_width: policy.reference_width, reference_height: policy.reference_height };
      const settings = { ...flow.settings, input_mode: 'foreground', occlusion_policy: 'skip_error' };
      onApply(script, { target, settings });
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  const close = () => {
    if (!dirty || window.confirm('放弃尚未写入脚本的策略更改？')) onClose();
  };
  const external = original.block ? original.source.slice(0, original.block.start) + original.source.slice(original.block.end) : original.source;
  return <div style={{ flex: 1, overflowY: 'auto', padding: 14 }}>
    <div style={{ ...grid, maxWidth: 980, margin: '0 auto', fontSize: 12 }}>
      <div className="row gap-6">
        <strong>实时操作策略</strong><span className="tag warn">待验证 · heuristic</span>
        <div className="flex-1" />
        <button className="btn small" disabled={busy} onClick={close}>返回脚本</button>
      </div>
      <Receipts flowId={flow.id} />
      {original.error ? <span role="alert" style={{ color: 'var(--danger)' }}>{original.error}</span> :
        <fieldset disabled={busy || flow.readonly} style={{ ...grid, padding: 0, margin: 0, border: 0 }}>
          <section style={panel}>
            <label className="field">目标窗口完整标题<input className="input" value={policy.window_title} onChange={e => patch({ window_title: e.target.value })} /></label>
            <div style={columns}>
              <Num label="参考宽度" min={1} value={policy.reference_width} onChange={reference_width => patch({ reference_width })} />
              <Num label="参考高度" min={1} value={policy.reference_height} onChange={reference_height => patch({ reference_height })} />
              <Num label="采样 Hz" min={1} max={60} value={policy.hz} onChange={hz => patch({ hz })} />
              <Num label="最长秒数" min={1} max={120} value={policy.maxDurationSec} onChange={maxDurationSec => patch({ maxDurationSec })} />
            </div>
            <div className="muted-sm">同轨优先级高者先执行，跨轨可并行。全部轨道抢占可中断其他轨道任一允许抢占的动作。待回执时不重复派发同一规则，验证超时即停止。</div>
          </section>
          {policy.rules.map(r => <section key={r.id} style={panel}>
            <div className="row gap-6">
              <button className="btn small ghost" onClick={() => setExpanded(expanded === r.id ? '' : r.id)}>
                {expanded === r.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />} {r.id} · {r.name}
              </button>
              <span className="muted-sm flex-1">{r.cue.kind} → {r.action.type === 'key' ? r.action.key || '待填键名' : '点击'} · 优先级 {r.priority} · 冷却 {r.cooldownMs} ms</span>
              <button aria-label="删除此规则" className="btn small ghost" disabled={policy.rules.length === 1} onClick={() => remove(r)}><Trash2 size={13} /></button>
            </div>
            {expanded === r.id && <PolicyRule rule={r} update={change => patch({ rules: policy.rules.map(v => v === r ? { ...r, ...change } : v) })} />}
          </section>)}
          <button className="btn small" disabled={policy.rules.length >= 12} onClick={add}><Plus size={13} />添加规则</button>
          <section style={panel}>
            <label className="switch-inline"><input type="checkbox" checked={policy.allowInput} onChange={e => patch({ allowInput: e.target.checked })} />
              已复核目标及信号，在正常运行时允许本策略发送真实输入</label>
            <span className="muted-sm">写入时同步更新任务的目标标题、参考尺寸、前台输入与遮挡报错设置。使用完整标题绑定，失焦暂停且不自动抢回焦点。保存并运行后返回此处查看回执。</span>
            {external.trim() && <span role="alert" style={{ color: 'var(--warn)' }}>已有脚本将保留并照常运行。仅观察限制只作用于策略块，请检查其他脚本的输入操作。</span>}
            {(invalid || error) && <div role="alert" style={{ color: 'var(--danger)' }}>{error || invalid}</div>}
            <button className="btn primary small" disabled={!!invalid || flow.readonly} onClick={apply}>{original.block ? '更新策略块' : '在脚本开头插入策略'} · 不自动运行</button>
          </section>
        </fieldset>}
    </div>
  </div>;
}
