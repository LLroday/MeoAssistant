import React, { useEffect, useState } from 'react';
import { api } from '../../api.js';

const names = { positive: '应触发', negative: '不能触发', unknown: '未知' };

export default function DemoFrameLabels({ demo, event, labels, onChange, jump }) {
  const [index, setIndex] = useState(0);
  const [image, setImage] = useState(null);
  const frames = demo.frames || [];
  const frame = frames[index];
  useEffect(() => {
    const idx = jump?.frame_idx ?? (demo.practice ? 0 : event.pre_frame);
    setIndex(Math.max(0, frames.findIndex(f => f.idx === idx)));
  }, [event.idx, jump]);

  useEffect(() => {
    if (!frame) return;
    let stale = false;
    setImage(null);
    const timer = setTimeout(() => {
      api.demoFrame(demo.id, frame.idx)
        .then(res => { if (!stale) setImage(res.demo?.sample_frames?.[0]); })
        .catch(e => { if (!stale) setImage({ error: e.message }); });
    }, 120);
    return () => { clearTimeout(timer); stale = true; };
  }, [demo.id, frame?.idx]);

  if (!frame) return null;
  const inferred = demo.events.some(e => e.key === event.key && frame.t_ms >= e.t_ms - 450 && frame.t_ms <= e.t_ms);
  const current = labels.find(l => l.frame_idx === frame.idx)?.label;
  function mark(label) {
    const next = labels.filter(l => l.frame_idx !== frame.idx);
    if (label) next.push({ frame_idx: frame.idx, label });
    onChange(next);
  }
  return <details open={!!demo.practice || !!jump}>
    <summary>逐帧复核与手工标注 · {labels.length} 帧</summary>
    <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
      <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
        <button type="button" className="btn small" disabled={index === 0} onClick={() => setIndex(index - 1)}>上一帧</button>
        <input aria-label="浏览示教帧" className="flex-1" type="range" min="0" max={frames.length - 1} value={index}
          onChange={e => setIndex(Number(e.target.value))} />
        <button type="button" className="btn small" disabled={index === frames.length - 1} onClick={() => setIndex(index + 1)}>下一帧</button>
      </div>
      <div>#{frame.idx} · {frame.t_ms} ms · 时间窗推断为{inferred ? '正例' : '负例'} · {current ? '人工标注为' + names[current] : '采用推断'}</div>
      {image?.image_base64 && image.frame_idx === frame.idx
        ? <img style={{ maxWidth: '100%', maxHeight: 260 }} alt={'画面 #' + frame.idx} src={'data:' + image.mime + ';base64,' + image.image_base64} />
        : <span className="muted-sm">{image?.error || '载入中…'}</span>}
      <div className="row gap-6" style={{ flexWrap: 'wrap' }}>
        {Object.entries(names).map(([value, text]) => <button key={value} type="button" aria-pressed={current === value}
          disabled={!image?.image_base64 || image.frame_idx !== frame.idx} className={'btn small ' + (current === value ? 'primary' : '')}
          onClick={() => mark(value)}>{text}</button>)}
        <button type="button" className="btn small" disabled={!current} onClick={() => mark(null)}>恢复推断</button>
      </div>
      {labels.length > 0 && <select className="input" value="" aria-label="跳转至已标注帧" onChange={e => {
        if (e.target.value !== '') setIndex(frames.findIndex(f => f.idx === Number(e.target.value)));
      }}>
        <option value="">跳转至已标注帧…</option>
        {labels.map(l => <option key={l.frame_idx} value={l.frame_idx}>#{l.frame_idx} · {names[l.label]}</option>)}
      </select>}
      <span className="muted-sm">标注只用于本步骤的校准。未知帧不计入正负样本。手工负例若被命中，需先校准才能保存。原始录像保持不变。</span>
    </div>
  </details>;
}
