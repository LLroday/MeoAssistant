'use strict';

const { deflateSync } = require('node:zlib');
const { newFlow, addNode, addEdge } = require('../shared/flow');

const PRACTICE_ID = 'practice_v1';
const WIDTH = 320, HEIGHT = 160;
const fractions = [0.35, 0, 1, 1, 1, 0];

function practiceDemo() {
  return {
    id: PRACTICE_ID, practice: true, name: '离线练习 · 指示条',
    project: 'global', window_title: '离线生成，无目标窗口',
    reference_width: WIDTH, reference_height: HEIGHT, fps: 5,
    duration_ms: 1000, frames_count: fractions.length, events_count: 1,
    key_summary: { space: 1 },
    events: [{ idx: 0, key: 'space', t_ms: 810, hold_ms: 50, pre_frame: 2, at_frame: 4, post_frame: 5 }],
    frames: fractions.map((_, idx) => ({ idx, t_ms: idx * 200 })),
    warning: '程序生成的练习图与模拟事件。不会抓取桌面、发送输入或设为手操基线。',
  };
}

function practiceAnalysis() {
  return {
    ok: true, demo_id: PRACTICE_ID, target_key: 'space', target_events_count: 1, practice: true,
    top_visual_regions: [{ region: '60,60,200,40', suggested_sensor: {
      id: 'practice_bar', kind: 'color_ratio', region: '60,60,200,40', color: '#41d6b0', tolerance: 4, minRatio: 0.75, minCount: 10,
    } }],
    top_audio_bands: [],
  };
}

// Six synthetic RGB frames generated on demand without desktop capture, user
// files or cached bitmaps. Support Electron builds predating zlib.crc32.
function pngChunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4);
  data.copy(out, 8);
  let crc = 0xffffffff;
  for (const byte of out.subarray(4, -4)) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, out.length - 4);
  return out;
}

function practicePng(idx) {
  const stride = WIDTH * 3 + 1;
  const raw = Buffer.alloc(stride * HEIGHT);
  const fill = 60 + Math.round(200 * fractions[idx]);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      let color = 0x122032;
      if (y >= 56 && y < 104 && x >= 56 && x < 264) color = 0x8ba6bc;
      if (y >= 60 && y < 100 && x >= 60 && x < 260) color = x < fill ? 0x41d6b0 : 0x29394e;
      raw.writeUIntBE(color, y * stride + x * 3 + 1, 3);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH); header.writeUInt32BE(HEIGHT, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]).toString('base64');
}

// A separate, input-free blueprint. Do not pass a simulated key to the live
// action builder, even when a caller sets allow_input manually at launch.
function practiceFlow(name, sensor, result) {
  const { minRatio, ...rest } = sensor;
  const { id, minRatio: _, ...known } = practiceAnalysis().top_visual_regions[0].suggested_sensor;
  if (!(minRatio > 0 && minRatio <= 1) || Object.keys(known).length !== Object.keys(rest).length ||
      Object.keys(known).some(k => known[k] !== rest[k])) throw new Error('练习仅支持调整示例色比信号的 minRatio');
  const flow = newFlow({
    name: name || '离线练习 · 指示条阈值', project: 'global', folder: '示教草稿', tags: ['heuristic', '离线练习'],
    description: '仅对输入的模拟数值与阈值进行比较，输出日志。无窗口采集或键鼠输入。',
    supports_child_session: false,
    options: [
      { key: 'sample_ratio', label: '模拟占比（反例 0.35，正例 1）', type: 'number', default: 0.35, min: 0, max: 1 },
      { key: 'threshold', label: '触发阈值', type: 'number', default: minRatio, min: 0, max: 1 },
    ],
    spec: {
      user_goal: '复核合成练习样本的阈值选择',
      strategy_notes: '离线样本 ' + PRACTICE_ID + ' · TP/FP/TN/FN ' + [result.tp, result.fp, result.tn, result.fn].join('/'),
      acceptance_rules: [{ id: 'practice', type: 'manual', label: '复核正例触发、反例排除' }],
    },
  });
  const link = (a, port, b) => addEdge(flow, a.id, port, b.id, 'in');
  const compare = addNode(flow, 'control.branch', 400, 220, '模拟占比达到阈值？', { condition: '=opt.sample_ratio >= opt.threshold' });
  const done = addNode(flow, 'control.end', 1030, 220, '练习结束 · 无输入', { status: 'success' });
  link(flow.nodes[0], 'out', compare);
  for (const [port, y, text] of [['true', 75, '拟触发'], ['false', 390, '排除']]) {
    const log = addNode(flow, 'control.log', 710, y, text, { level: 'info', message: '合成练习 · ' + text + ' · 不派发真实输入' });
    link(compare, port, log);
    link(log, 'then', done);
  }
  return flow;
}

module.exports = { PRACTICE_ID, practiceDemo, practicePng, practiceAnalysis, practiceFlow };
