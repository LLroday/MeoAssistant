/**
 * 妙妙助手（Meo Assistant）节点目录（共享）：只描述节点元数据，不包含执行函数。
 * 主逻辑页用它做静态校验与 AI 工具；Node 执行器用它算端口和属性默认值。
 */
'use strict';

const CATEGORY_COLORS = {
  '流程控制': '#0284c7',
  '鼠标键盘': '#16a34a',
  '图像识别': '#d97706',
  '数据运算': '#7c3aed',
  'AI 智能': '#db2777',
  '窗口系统': '#0d9488',
  '文件与网络': '#64748b',
  '代码与扩展': '#6366f1',
  '自定义节点': '#ec4899',
};

const CATEGORY_ORDER = [
  '流程控制', '鼠标键盘', '图像识别', '数据运算', 'AI 智能', '窗口系统', '文件与网络', '代码与扩展', '自定义节点',
];
const DATATYPES = ['number', 'string', 'boolean', 'any', 'json'];

function pin(id, label, type = 'any', def = null, description = '') {
  return { id, label, type, default: def, description };
}
function exec(id, label, description = '') {
  return { id, label, description };
}
function prop(id, label, type = 'text', def = null, extra = {}) {
  return {
    id, label, type, default: def,
    options: extra.options || [],
    placeholder: extra.placeholder || '',
    help: extra.help || '',
    min: extra.min === undefined ? null : extra.min,
    max: extra.max === undefined ? null : extra.max,
    step: extra.step === undefined ? null : extra.step,
  };
}
function node(def) {
  return {
    type: def.type,
    title: def.title,
    category: def.category,
    description: def.description || '',
    icon: def.icon || 'box',
    color: def.color || CATEGORY_COLORS[def.category] || '#64748b',
    execInput: def.execInput !== false,
    execOutputs: def.execOutputs || [],
    dataInputs: def.dataInputs || [],
    dataOutputs: def.dataOutputs || [],
    ...(def.strictOutputs ? { strictOutputs: true } : {}),
    props: def.props || [],
    keywords: def.keywords || '',
    doc: def.doc || '',
    aiHint: def.aiHint || '',
    hidden: !!def.hidden,
    longRunning: !!def.longRunning,
    isCustom: !!def.isCustom,
    code: def.code || '',
  };
}

const NODE_TYPES = {};
function add(def) {
  const meta = node(def);
  NODE_TYPES[meta.type] = meta;
  return meta;
}

function customNodeMeta(def) {
  if (!def || typeof def !== 'object') throw new Error('自定义节点定义无效');
  const rawType = String(def.type || '').trim();
  if (!/^custom\.[a-z][a-z0-9_]{1,48}$/.test(rawType)) {
    throw new Error('自定义节点类型必须形如 custom.my_node（仅限小写字母、数字和下划线）');
  }
  const meta = node({
    ...def,
    type: rawType,
    title: String(def.title || rawType),
    category: String(def.category || '自定义节点'),
    icon: String(def.icon || 'code-2'),
    color: String(def.color || CATEGORY_COLORS['自定义节点']),
    execInput: def.execInput !== false,
    execOutputs: Array.isArray(def.execOutputs)
      ? def.execOutputs.map((p) => exec(String(p.id || 'then'), String(p.label || p.id || '完成'), String(p.description || '')))
      : (def.execInput === false ? [] : [exec('then', '完成'), exec('failed', '失败')]),
    dataInputs: Array.isArray(def.dataInputs)
      ? def.dataInputs.map((p) => pin(String(p.id), String(p.label || p.id), String(p.type || 'any'), p.default ?? null, String(p.description || '')))
      : [],
    dataOutputs: Array.isArray(def.dataOutputs)
      ? def.dataOutputs.map((p) => pin(String(p.id), String(p.label || p.id), String(p.type || 'any'), null, String(p.description || '')))
      : [],
    props: Array.isArray(def.props)
      ? def.props.map((p) => prop(String(p.id), String(p.label || p.id), String(p.type || 'text'), p.default ?? '', p))
      : [],
    isCustom: true,
    code: String(def.code || ''),
  });
  return meta;
}

function registerCustomNode(def) {
  const meta = customNodeMeta(def);
  NODE_TYPES[meta.type] = meta;
  return meta;
}

function unregisterCustomNode(typeId) {
  const cur = NODE_TYPES[typeId];
  if (!cur || !cur.isCustom) return false;
  delete NODE_TYPES[typeId];
  return true;
}

function listCustomNodes() {
  return Object.values(NODE_TYPES).filter((m) => m.isCustom);
}

module.exports = {
  CATEGORY_COLORS,
  CATEGORY_ORDER,
  DATATYPES,
  NODE_TYPES,
  pin,
  exec,
  prop,
  node,
  add,
  registerCustomNode,
  customNodeMeta,
  unregisterCustomNode,
  listCustomNodes,
};
