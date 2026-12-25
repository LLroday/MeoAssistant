'use strict';

function createDemoLabels(labels, frames, ids) {
  if (!Array.isArray(labels) || labels.length > 2000) throw new Error('frame_labels 应为最多 2000 项的数组');
  const known = new Set(frames.map(f => f.idx));
  const values = new Map(), marked = new Set();
  for (const item of labels) {
    if (!item || Object.keys(item).some(k => !['frame_idx', 'sensor_id', 'label'].includes(k))
        || !Number.isSafeInteger(item.frame_idx) || !known.has(item.frame_idx)
        || !['positive', 'negative', 'unknown'].includes(item.label)
        || (item.sensor_id !== undefined && !ids.has(item.sensor_id))) {
      throw new Error('frame_labels 需要有效的 frame_idx、可选 sensor_id 及 positive / negative / unknown');
    }
    const id = item.sensor_id || '';
    if (!values.has(id)) values.set(id, new Map());
    if (values.get(id).has(item.frame_idx)) throw new Error('同一信号的画面标注重复 ' + item.frame_idx);
    values.get(id).set(item.frame_idx, item.label);
    marked.add(item.frame_idx);
  }
  return {
    marked,
    enabled: id => values.has(id) || values.has(''),
    read: (id, idx) => values.get(id)?.get(idx) ?? values.get('')?.get(idx),
  };
}

function classifyFrame(stat, frame, matched, labels, pre, post, v) {
  if (!stat.positiveKeys.length && !labels.enabled(stat.id)) return;
  const label = labels.read(stat.id, frame.idx);
  const events = stat.posEvents.filter(e => frame.t_ms >= e.t_ms - pre && frame.t_ms <= e.t_ms + post);
  if (label) stat.manualFrames++;
  if (label === 'unknown' || (!label && !stat.positiveKeys.length)) {
    stat.unknownFrames++;
    return;
  }
  const positive = label ? label === 'positive' : events.length > 0;
  if (positive) {
    for (const e of events) {
      stat.scoredEvents.add(e.idx);
      if (matched) stat.matchedEventSet.add(e.idx);
    }
  }
  if (Number.isFinite(v)) {
    const prefix = positive ? 'posVal' : 'negVal';
    stat[prefix + 'Min'] = Math.min(stat[prefix + 'Min'], v);
    stat[prefix + 'Max'] = Math.max(stat[prefix + 'Max'], v);
    stat[prefix + 'Sum'] += v;
    stat[prefix + 'Count']++;
  }
  if (positive) {
    if (matched) stat.tp++;
    else stat.fn++;
  } else if (matched) {
    stat.fp++;
    if (label === 'negative') stat.manualFalsePositives++;
    if (stat.falsePositives.length < 8) {
      stat.falsePositives.push({ frame_idx: frame.idx, t_ms: frame.t_ms, manual: !!label,
        value: Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null });
    }
  } else stat.tn++;
}

module.exports = { createDemoLabels, classifyFrame };
