import {
  Play, GitBranch, Clock, Repeat, CornerDownRight, Hourglass, Boxes, Variable,
  PlusCircle, Terminal, Square, MousePointer, Move, Hand, Keyboard, Command,
  Type, Mouse, Scan, Eye, TextSearch, TypeOutline, Palette, Pipette, Images,
  Waves, Camera, Bot, Sparkles, BrainCircuit, Equal, Ampersands, Split, Ban,
  ToggleLeft, Hash, Calculator, Dices, Braces, Search, Replace, Clock4,
  FileJson, Globe, SquareTerminal, Bell, ClipboardCopy, Clipboard, AppWindow,
  Monitor, Box, Zap, Layers, Sliders, ShieldAlert, Gamepad2, Wrench, Folder, Code2,
} from 'lucide-react';

export const ICON_MAP = {
  play: Play, 'git-branch': GitBranch, clock: Clock, repeat: Repeat,
  'corner-down-right': CornerDownRight, hourglass: Hourglass, boxes: Boxes,
  variable: Variable, 'plus-circle': PlusCircle, terminal: Terminal, square: Square,
  'mouse-pointer': MousePointer, move: Move, hand: Hand, keyboard: Keyboard,
  command: Command, type: Type, mouse: Mouse, scan: Scan, eye: Eye,
  'text-search': TextSearch, 'type-outline': TypeOutline, palette: Palette,
  pipette: Pipette, images: Images, waves: Waves, camera: Camera, bot: Bot,
  sparkles: Sparkles, 'brain-circuit': BrainCircuit, equal: Equal,
  ampersands: Ampersands, split: Split, ban: Ban, 'toggle-left': ToggleLeft,
  hash: Hash, calculator: Calculator, dice: Dices, braces: Braces,
  search: Search, replace: Replace, 'clock-4': Clock4, 'file-json': FileJson,
  globe: Globe, 'terminal-square': SquareTerminal, bell: Bell,
  'clipboard-copy': ClipboardCopy, clipboard: Clipboard, 'app-window': AppWindow,
  monitor: Monitor, box: Box, zap: Zap, layers: Layers, sliders: Sliders,
  'shield-alert': ShieldAlert, 'gamepad-2': Gamepad2, wrench: Wrench, folder: Folder,
  'code-2': Code2,
};

export const TYPE_COLORS = {
  number: '#22c55e',
  string: '#e879f9',
  boolean: '#f87171',
  any: '#94a3b8',
  json: '#f59e0b',
};

export const EXEC_COLOR = '#94a3b8';

export function iconFor(name) {
  return ICON_MAP[name] || Box;
}

export function uid(prefix = 'n') {
  const rnd = Math.random().toString(16).slice(2, 10);
  return `${prefix}_${rnd}`;
}

export function isExprValue(v) {
  return typeof v === 'string' && v.startsWith('=') && !v.startsWith('==');
}

export function hasAnyExpr(values) {
  if (!values || typeof values !== 'object') return false;
  for (const v of Object.values(values)) {
    if (isExprValue(v)) return true;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (Object.values(v).some(isExprValue)) return true;
    }
  }
  return false;
}

export function pinColor(type, kind = 'data') {
  if (kind === 'exec') return EXEC_COLOR;
  return TYPE_COLORS[type] || TYPE_COLORS.any;
}

export function findPin(meta, handle, direction) {
  if (!meta || !handle) return null;
  if (direction === 'source') {
    const exec = (meta.execOutputs || []).find((p) => p.id === handle);
    if (exec) return { ...exec, kind: 'exec' };
    const data = (meta.dataOutputs || []).find((p) => p.id === handle);
    if (data) return { ...data, kind: 'data' };
    return null;
  }
  if (handle === 'in') return { id: 'in', kind: 'exec', type: 'exec', label: '执行' };
  const data = (meta.dataInputs || []).find((p) => p.id === handle);
  if (data) return { ...data, kind: 'data' };
  return null;
}

export function flowToNodes(flow, metaMap) {
  return (flow?.nodes || []).map((n) => ({
    id: n.id,
    type: 'blueprint',
    position: { x: Number(n.x) || 0, y: Number(n.y) || 0 },
    data: {
      type: n.type,
      title: n.title || '',
      values: n.values || {},
      meta: metaMap[n.type] || null,
    },
  }));
}

export function edgePinType(edge, nodeMap, metaMap) {
  const src = nodeMap[edge.source];
  if (!src) return { kind: 'exec', type: 'any' };
  const meta = metaMap[src.type] || src.data?.meta;
  const pin = findPin(meta, edge.sourceHandle, 'source');
  return pin || { kind: 'exec', type: 'any' };
}

export function flowToEdges(flow, nodeMap, metaMap) {
  return (flow?.edges || []).map((e) => {
    const pin = edgePinType(e, nodeMap, metaMap);
    return {
      id: e.id,
      source: e.source,
      sourceHandle: e.sourceHandle,
      target: e.target,
      targetHandle: e.targetHandle,
      type: 'bezier',
      data: { kind: pin.kind, pinType: pin.type },
    };
  });
}

export function serializeFlow(flow, nodes, edges) {
  return {
    ...flow,
    nodes: nodes.map((n) => ({
      id: n.id,
      type: n.data.type,
      x: Number(n.position.x) || 0,
      y: Number(n.position.y) || 0,
      title: n.data.title || '',
      values: n.data.values || {},
    })),
    edges: edges.map((e) => ({
      id: e.id, source: e.source, sourceHandle: e.sourceHandle,
      target: e.target, targetHandle: e.targetHandle,
    })),
  };
}

export function layoutNodes(nodes, edges, metaMap) {
  const byId = new Map(nodes.map((n) => [n.id, { ...n, position: { ...n.position } }]));
  const isExecNode = (n) => {
    const m = metaMap[n.data?.type] || n.data?.meta;
    return m ? (m.execInput || m.type === 'control.start') : true;
  };
  const execAdj = new Map();
  const dataConsumers = new Map();
  for (const e of edges) {
    const s = byId.get(e.source);
    const t = byId.get(e.target);
    if (!s || !t) continue;
    const sm = metaMap[s.data?.type] || s.data?.meta;
    const isExecEdge = sm && (sm.execOutputs || []).some((p) => p.id === e.sourceHandle);
    if (isExecEdge) {
      if (!execAdj.has(s.id)) execAdj.set(s.id, []);
      execAdj.get(s.id).push(t.id);
    } else {
      if (!dataConsumers.has(s.id)) dataConsumers.set(s.id, []);
      dataConsumers.get(s.id).push(t.id);
    }
  }
  const start = nodes.find((n) => n.data?.type === 'control.start') || nodes[0] || null;
  const depthMap = new Map();
  const layers = new Map();
  if (start) {
    const queue = [start.id];
    depthMap.set(start.id, 0);
    while (queue.length) {
      const cur = queue.shift();
      const d = depthMap.get(cur);
      if (!layers.has(d)) layers.set(d, []);
      layers.get(d).push(cur);
      for (const nxt of execAdj.get(cur) || []) {
        if (!depthMap.has(nxt)) {
          depthMap.set(nxt, d + 1);
          queue.push(nxt);
        }
      }
    }
  }
  let maxY = 100;
  for (const [depth, ids] of layers.entries()) {
    ids.forEach((id, row) => {
      const n = byId.get(id);
      if (!n) return;
      n.position = { x: depth * 320 + 80, y: row * 170 + 100 };
      if (n.position.y > maxY) maxY = n.position.y;
    });
  }
  let extraCol = 0;
  for (const n of byId.values()) {
    if (!isExecNode(n) || depthMap.has(n.id)) continue;
    n.position = { x: extraCol * 320 + 80, y: maxY + 240 };
    extraCol += 1;
  }
  const consumerOffsets = new Map();
  for (const n of byId.values()) {
    if (isExecNode(n)) continue;
    const consumers = dataConsumers.get(n.id) || [];
    const first = consumers.map((cid) => byId.get(cid)).find(Boolean);
    if (first) {
      const count = consumerOffsets.get(first.id) || 0;
      consumerOffsets.set(first.id, count + 1);
      n.position = {
        x: Math.round((first.position.x || 320) - 260),
        y: Math.round((first.position.y || 100) + count * 110),
      };
    } else {
      n.position = { x: 80, y: maxY + 420 };
      maxY += 110;
    }
  }
  return nodes.map((n) => byId.get(n.id) || n);
}

export function nodeTitle(node) {
  return node?.data?.title || node?.data?.meta?.title || node?.data?.type || '节点';
}

export function shortValue(v, max = 26) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'object') {
    if (Array.isArray(v)) return `${v.length} 项`;
    try { v = JSON.stringify(v); } catch { v = String(v); }
  }
  const s = String(v).replace(/\s+/g, ' ');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function nodeSummary(node) {
  const meta = node?.data?.meta;
  const values = node?.data?.values || {};
  if (!meta) return '';
  const preferred = ['hz', 'rules', 'verify', 'title', 'points', 'color', 'case1', 'asset', 'query', 'message', 'key', 'combo', 'text', 'url', 'goal', 'name', 'seconds', 'maxIterations', 'value'];
  const parts = [];
  for (const id of preferred) {
    if (values[id] !== undefined && values[id] !== '' && values[id] !== null) {
      const prop = (meta.props || []).find((p) => p.id === id);
      const label = prop?.label || id;
      parts.push(`${label}: ${shortValue(values[id], 22)}`);
      if (parts.length >= 2) break;
    }
  }
  return parts.join('  ·  ');
}

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts > 1e12 ? ts : ts * 1000);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

export function formatAgo(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return d.toLocaleDateString('zh-CN');
}

export function formatDuration(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m ${rem}s`;
  }
  return m > 0 ? `${m}m ${rem}s` : `${rem}s`;
}

export function isTypingTarget(target) {
  if (!target) return false;
  const tag = target.tagName?.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || target.isContentEditable;
}

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function windowLabel(w) {
  const size = w.client_width && w.client_height ? ` · ${w.client_width}×${w.client_height}` : '';
  return `${w.title}${size}`;
}

export function kindLabel(kind) {
  if (kind === 'main') return '主';
  if (kind === 'tool') return '工具';
  return '子';
}

export function describeOp(op) {
  if (!op || typeof op !== 'object') return '未知操作';
  const k = op.op || op.type || '';
  if (k === 'update_node') {
    const vals = op.values ? Object.entries(op.values).map(([a, b]) => `${a}=${JSON.stringify(b)}`).join(', ') : '';
    return `修改节点 ${op.node_id}${op.title ? ` 标题→"${op.title}"` : ''}${vals ? ` (${vals})` : ''}`;
  }
  if (k === 'add_node') return `新增节点 [${op.node_type}] ${op.title || op.ref || ''}`;
  if (k === 'delete_node') return `删除节点 ${op.node_id}`;
  if (k === 'connect') return `连线 ${op.from || `${op.source_node}.${op.source_port}`} → ${op.to || `${op.target_node}.${op.target_port}`}`;
  if (k === 'delete_edge') return `删除连线 ${op.edge_id}`;
  if (k === 'set_variable') return `设置状态变量 ${op.name} = ${JSON.stringify(op.initial)}`;
  if (k === 'delete_variable') return `删除状态变量 ${op.name}`;
  if (k === 'set_options') return `更新运行策略定义 (${(op.options || []).length} 项)`;
  if (k === 'set_params') return `更新流程参数定义 (${(op.params || []).length} 项)`;
  if (k === 'reclassify_config') return `调整参数层级 ${op.key} → ${op.to === 'param' ? '流程参数' : '运行策略'}`;
  if (k === 'set_script') return '更新 MeoScript 脚本代码';
  if (k === 'update_flow') return `更新流程信息 ${op.name || ''}`;
  return `${k}: ${shortValue(op, 60)}`;
}
