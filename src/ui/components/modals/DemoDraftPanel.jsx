import React, { useEffect, useState } from 'react';
import { api } from '../../api.js';
import DemoFrameLabels from './DemoFrameLabels.jsx';

function Results({ rows }) {
  return rows.map((s, i) => (
    <div key={i} className="demo-signal-row" style={{ flexWrap: 'wrap' }}>
      <strong>{s.key || s.id} {s.event_idx != null && '#' + s.event_idx}</strong>
      <span>命中 {s.tp} · 误报 {s.fp} · 正确排除 {s.tn} · 漏报 {s.fn}</span>
      <span>事件召回 {s.matched_events}/{s.positive_events}</span>
      <span>人工标注 {s.manual_frames} · 人工负例误报 {s.manual_false_positives} · 未知 {s.unknown_frames} · 未计分事件 {s.unscored_events}</span>
      {s.receipt && <span>{s.receipt === 'signal_cleared' ? '操作后信号消退' : '效果待核验'}</span>}
      {!!s.sample_false_positives?.length && <span className="muted-sm">误报时间 {s.sample_false_positives.map(t => t.t_ms + 'ms').join('、')}</span>}
    </div>
  ));
}

export default function DemoDraftPanel({ demo, demos, analysis, onOpenFlow, onClose, toast }) {
  const [steps, setSteps] = useState([]);
  const [eventId, setEventId] = useState('');
  const [frames, setFrames] = useState({});
  const [sensor, setSensor] = useState(null);
  const [validationDemo, setValidationDemo] = useState('');
  const [name, setName] = useState('');
  const [preview, setPreview] = useState(null);
  const [scores, setScores] = useState(null);
  const [marked, setMarked] = useState({});
  const [jump, setJump] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const events = demo.events?.filter(e => e.key === analysis?.key) || [];
  const event = events.find(e => String(e.idx) === eventId);
  const labels = marked[eventId] || [];
  const candidates = [...(analysis?.top_visual_regions || []), ...(analysis?.top_audio_bands || [])]
    .map(item => item.suggested_sensor).filter(Boolean);
  const audio = sensor?.kind?.startsWith('audio_');
  const threshold = audio ? 'minSpikeRatio' : sensor?.kind === 'roi_diff' ? 'minMeanDiff' : 'minRatio';
  const mouseMissing = event?.key?.startsWith('mouse_') && !event.point;
  const others = demo.practice ? [] : demos.filter(d => d.id !== demo.id && d.project === demo.project
    && d.reference_width === demo.reference_width && d.reference_height === demo.reference_height);

  useEffect(() => {
    setSensor(candidates[0] || null);
    setEventId(events.length ? String(events[0].idx) : '');
    setScores(null);
    setJump(null);
  }, [analysis]);

  useEffect(() => {
    let stale = false;
    setFrames({});
    if (eventId !== '') {
      api.demoEvent(demo.id, eventId).then(r => {
        if (!stale) setFrames(r.demo?.event_keyframes?.[0]?.frames || {});
      }).catch(e => { if (!stale) setError(e.message); });
    }
    return () => { stale = true; };
  }, [demo.id, eventId]);

  function changeSteps(next) {
    setSteps(next);
    setError('');
    setPreview(null);
  }

  function revise(nextSensor, nextLabels) {
    setSensor(nextSensor);
    setMarked({ ...marked, [eventId]: nextLabels });
    setScores(null);
    changeSteps(steps.map(s => s.event_idx !== event.idx ? s : {
      ...s, frame_labels: nextLabels, ...(s.sensor.id === nextSensor.id && { sensor: nextSensor }),
    }));
  }

  async function inspect(current = sensor, marks = labels) {
    setBusy(true);
    setScores(null);
    setError('');
    try {
      const res = await api.evaluateDemo(demo.id, {
        sensors: [current], positive_keys: [event.key], frame_labels: marks, pre_window_ms: 450, post_window_ms: 0,
      });
      setScores(res);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }

  function simulate(bad) {
    const next = { ...sensor, minRatio: bad ? 0.25 : 0.75 };
    const marks = [...labels.filter(l => l.frame_idx !== 0), { frame_idx: 0, label: 'negative' }];
    revise(next, marks);
    setJump({ frame_idx: 0 });
    void inspect(next, marks);
  }

  async function generate(save) {
    setBusy(true);
    setError('');
    try {
      const result = await api.demoDraft(demo.id, { steps, validation_demo_id: validationDemo, name, save });
      setPreview(result);
      if (result.saved) toast?.(demo.practice ? '已另存为无输入的练习草稿' : '已另存到示教草稿，默认关闭真实输入', 'success');
    } catch (e) {
      setError(e.message);
      setPreview(e.data || null);
    } finally { setBusy(false); }
  }

  return (
    <div className="demo-section-box" style={{ display: 'grid', gap: 10, minWidth: 0 }}>
      <div className="demo-section-title">从示教生成蓝图 <span className="demo-info-pill">待验证 · heuristic</span></div>
      <div className="muted-sm">{demo.practice ? '亮条满格时应触发，只有 35% 的画面不能触发。可先模拟低阈值误报，再调高阈值重算。练习草稿只比较模拟数值并记录日志。'
        : '核对关键帧并指定触发信号。默认以同键操作前 450 毫秒为正例，其他画面为负例。音频可单独评测。'}</div>
      {analysis && (
        <fieldset disabled={busy} style={{ display: 'grid', gap: 8, minWidth: 0, border: 0, padding: 0, margin: 0 }}>
          <select className="input" aria-label="录制事件" value={eventId} onChange={e => { setEventId(e.target.value); setScores(null); setJump(null); }}>
            {events.map(ev => <option key={ev.idx} value={ev.idx}>#{ev.idx} · {ev.key} · {ev.t_ms} ms · 持续 {ev.hold_ms} ms {ev.point && '(' + ev.point.x + ', ' + ev.point.y + ')'}</option>)}
          </select>
          {event && sensor && <DemoFrameLabels key={event.idx} demo={demo} event={event} labels={labels} onChange={next => revise(sensor, next)} jump={jump} />}
          {demo.practice && event && sensor && <div className="row gap-6">
            <button type="button" className="btn small" onClick={() => simulate(true)}>模拟误报 · 25%</button>
            <button type="button" className="btn small" onClick={() => simulate(false)}>修正并重算 · 75%</button>
          </div>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: 6 }}>
            {['pre_frame', 'at_frame', 'post_frame'].map((k, i) => (
              <div key={k} className="muted-sm">
                {frames[k] && <img style={{ width: '100%', display: 'block', borderRadius: 5 }} alt={['操作前','按下时','操作后'][i]}
                  src={'data:' + frames[k].mime + ';base64,' + frames[k].image_base64} />}
                {['操作前','按下时','操作后'][i]} · {frames[k] ? frames[k].t_ms + ' ms' : '无画面'}
              </div>
            ))}
          </div>
          {mouseMissing && <span role="alert">此事件缺少客户区点击坐标，请在目标前台且光标可见时重新录制。</span>}
          {event?.incomplete && <span role="alert">本次按下没有松开记录，不能生成操作。</span>}
          <select className="input" aria-label="触发候选" value={sensor?.id || ''} onChange={e => {
            setScores(null);
            setSensor(candidates.find(c => c.id === e.target.value));
          }}>
            {candidates.map(c => <option key={c.id} value={c.id}>{c.kind} · {c.region || (c.freqMinHz + '–' + c.freqMaxHz + ' Hz')}</option>)}
          </select>
          {sensor && <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
            <label className="muted-sm">{audio ? '峰值倍率' : threshold === 'minRatio' ? '最低占比' : '平均差下限'}{' '}
              <input type="number" className="input" style={{ width: 85 }} min={0} step={0.01} max={threshold === 'minRatio' ? 1 : 255}
                value={sensor[threshold] ?? 0} disabled={!event} onChange={e => revise({ ...sensor, [threshold]: Number(e.target.value) }, labels)} />
            </label>
            <button type="button" className="btn small" disabled={!event} onClick={() => inspect()}>重新评测此信号</button>
            <button type="button" className="btn small" disabled={!event || audio || mouseMissing || event?.incomplete}
              onClick={() => changeSteps([...steps.filter(s => s.event_idx !== event.idx), { event_idx: event.idx, sensor, frame_labels: labels }].sort((a,b) => a.event_idx - b.event_idx))}>
              {steps.some(s => s.event_idx === event?.idx) ? '替换此步骤' : '加入步骤'}
            </button>
          </div>}
          {scores && <>
            <Results rows={scores.sensors.map(s => ({ id: s.id, ...s.classification }))} />
            <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
              {scores.sensors[0]?.classification?.sample_false_positives?.map(p => <button type="button" className="btn small"
                key={p.frame_idx} onClick={() => setJump({ frame_idx: p.frame_idx })}>查看误报 #{p.frame_idx}</button>)}
            </div>
            {scores.audio_note && <span className="muted-sm">{scores.audio_note}</span>}
          </>}
        </fieldset>
      )}
      {steps.map((step, i) => (
        <div className="demo-signal-row" key={step.event_idx}>
          <strong>{i + 1}. {demo.events.find(e => e.idx === step.event_idx)?.key} #{step.event_idx}</strong>
          <span>{step.sensor.kind} · {step.sensor.region} · {step.sensor.minRatio ?? step.sensor.minMeanDiff} · 标注 {step.frame_labels.length} 帧</span>
          <button className="btn tiny ghost" disabled={busy} onClick={() => changeSteps(steps.filter(s => s !== step))}>移除</button>
        </div>
      ))}
      {steps.length > 0 && <>
        <input className="input" disabled={busy} aria-label="新草稿名称" placeholder={'示教草稿 · ' + demo.name} value={name} onChange={e => { setName(e.target.value); setPreview(null); }} />
        {!demo.practice && <select className="input" aria-label="独立验证片段" disabled={busy} value={validationDemo}
          onChange={e => { setValidationDemo(e.target.value); setPreview(null); }}>
          <option value="">仅校准当前片段，尚未独立验证</option>
          {others.map(d => <option key={d.id} value={d.id}>另用 {d.name} 验证</option>)}
        </select>}
        <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
          <button className="btn small" disabled={busy || steps.length > 12} onClick={() => generate(false)}>{busy ? '正在回放…' : '回放并预览蓝图'}</button>
          {preview?.ok && !preview.saved && <button className="btn primary small" disabled={busy} onClick={() => generate(true)}>另存为新草稿</button>}
          {preview?.saved && <button className="btn primary small" disabled={busy} onClick={async () => { await onOpenFlow?.(preview.flow_id); onClose?.(); }}>打开蓝图编辑器</button>}
        </div>
        {steps.length > 12 && <span role="alert">一次最多选择 12 步。</span>}
      </>}
      {error && <div role="alert" style={{ color: 'var(--danger)' }}>{error}</div>}
      {preview?.evidence?.map((e, i) => <div key={e.demo_id}>
        <strong>{i ? '独立验证' : '原片段校准'} · {e.evaluated_frames} 帧 · 无效 {e.invalid_frames}</strong>
        <Results rows={e.steps} />
      </div>)}
      {preview?.flow && <details>
        <summary>{preview.flow.name} · {preview.flow.nodes.length} 个节点 · {demo.practice ? '纯数值练习，无输入' : '真实输入默认关闭'}</summary>
        {!demo.practice && <div className="muted-sm">每步等待前台与信号，超时或失败停止。仅当示教记录到静态信号消退时检查其消退，业务效果仍需人工核验。</div>}
        {preview.flow.nodes.map(n => <div key={n.id}>{n.title} · <code>{n.type}</code></div>)}
      </details>}
    </div>
  );
}
