'use strict';

const { add, exec, pin, prop } = require('./_define');

/* ───────────────────────── 数据运算 ───────────────────────── */

add({
  type: 'var.get', title: '读取状态变量', category: '数据运算', icon: 'variable',
  description: '读取运行期动态状态变量的当前值（vars.name）。',
  execInput: false,
  dataOutputs: [pin('value', '值', 'any'), pin('exists', '存在', 'boolean')],
  props: [prop('name', '变量名', 'text', 'counter')],
  keywords: 'get variable 状态变量 变量 读取',
  aiHint: '与 control.set_var / control.add_var 配对使用，变量名要一致。',
});

add({
  type: 'var.option', title: '读取运行策略', category: '数据运算', icon: 'sliders',
  description: '读取当前任务流的运行策略值（opt.key，如抽奖策略、本地/云端分支、执行次数）。',
  execInput: false,
  dataOutputs: [pin('value', '值', 'any')],
  props: [prop('key', '策略项 Key', 'text', '', { placeholder: '如 pulls_per_round' })],
  keywords: 'option config 运行策略 配置项 策略',
  aiHint: '从 flow.options 中读取指定 key 的运行策略值；也可以在节点属性中直接写 =opt.key。迁移到参数层请用 reclassify_config，同步更新引用。目录策略用 catalogGroup 绑定分组，先用 sync_catalog 预览。',
});

add({
  type: 'var.param', title: '读取流程参数', category: '数据运算', icon: 'wrench',
  description: '读取当前任务流的流程参数/校准常量（param.key，如窗口标题、识别关键词、区域坐标、阈值）。',
  execInput: false,
  dataOutputs: [pin('value', '值', 'any')],
  props: [prop('key', '参数 Key', 'text', '', { placeholder: '如 hub_keywords' })],
  keywords: 'param parameter constant 流程参数 校准 常量 配置变量',
  aiHint: '从 flow.params 中读取指定 key 的流程参数；也可在任意节点属性中直接写 =param.key。迁移到策略层请用 reclassify_config，同步更新引用。',
});

add({
  type: 'logic.compare', title: '比较', category: '数据运算', icon: 'equal',
  description: '比较两个值，输出布尔结果。可用于判断计数是否达到目标。',
  execInput: false,
  dataInputs: [pin('a', 'A', 'any', 0), pin('b', 'B', 'any', 0)],
  dataOutputs: [pin('result', '结果', 'boolean')],
  props: [prop('op', '运算符', 'select', '==', { options: [
    { value: '==', label: '等于 ==' }, { value: '!=', label: '不等于 !=' },
    { value: '>', label: '大于 >' }, { value: '>=', label: '大于等于 >=' },
    { value: '<', label: '小于 <' }, { value: '<=', label: '小于等于 <=' },
    { value: 'contains', label: '包含' }, { value: 'starts', label: '开头是' }, { value: 'ends', label: '结尾是' },
  ] })],
  keywords: 'compare if 比较 大于 小于 等于 判断',
  aiHint: '判断计数是否达到目标：a 接 var.get，b 填目标数字，op 选 >=。',
});

add({
  type: 'logic.and', title: '并且', category: '数据运算', icon: 'ampersands',
  description: '两个条件都为真时输出真。',
  execInput: false,
  dataInputs: [pin('a', '条件A', 'boolean', false), pin('b', '条件B', 'boolean', false)],
  dataOutputs: [pin('result', '结果', 'boolean')],
  keywords: 'and 并且 同时 条件',
});

add({
  type: 'logic.or', title: '或者', category: '数据运算', icon: 'split',
  description: '任意一个条件为真时输出真。',
  execInput: false,
  dataInputs: [pin('a', '条件A', 'boolean', false), pin('b', '条件B', 'boolean', false)],
  dataOutputs: [pin('result', '结果', 'boolean')],
  keywords: 'or 或者 任一 条件',
});

add({
  type: 'logic.not', title: '取反', category: '数据运算', icon: 'ban',
  description: '把真变假、假变真。',
  execInput: false,
  dataInputs: [pin('value', '值', 'boolean', false)],
  dataOutputs: [pin('result', '结果', 'boolean')],
  keywords: 'not 取反 非',
});

add({
  type: 'logic.bool', title: '布尔常量', category: '数据运算', icon: 'toggle-left',
  description: '输出一个固定的是/否值。',
  execInput: false,
  dataOutputs: [pin('value', '值', 'boolean')],
  props: [prop('value', '值', 'bool', true)],
  keywords: 'bool constant 常量 真 假',
});

add({
  type: 'math.number', title: '数值常量', category: '数据运算', icon: 'hash',
  description: '输出一个固定数值，例如副本目标次数。',
  execInput: false,
  dataOutputs: [pin('value', '值', 'number')],
  props: [prop('value', '值', 'number', 1, { step: 1 })],
  keywords: 'number constant 常量 数字',
});

add({
  type: 'math.calc', title: '数值运算', category: '数据运算', icon: 'calculator',
  description: '对 A、B 执行加减乘除等运算。',
  execInput: false,
  dataInputs: [pin('a', 'A', 'number', 0), pin('b', 'B', 'number', 0)],
  dataOutputs: [pin('result', '结果', 'number')],
  props: [prop('op', '运算', 'select', '+', { options: [
    { value: '+', label: '加 +' }, { value: '-', label: '减 -' }, { value: '*', label: '乘 ×' },
    { value: '/', label: '除 ÷' }, { value: '%', label: '取余 %' },
    { value: 'min', label: '较小值' }, { value: 'max', label: '较大值' }, { value: 'pow', label: '幂 ^' },
  ] })],
  keywords: 'math 计算 加减乘除 运算',
});

add({
  type: 'math.random', title: '随机数', category: '数据运算', icon: 'dice',
  description: '生成指定范围内的随机数，可用于随机延时、随机偏移。',
  execInput: false,
  dataOutputs: [pin('value', '数值', 'number')],
  props: [
    prop('min', '最小值', 'number', 0, { step: 1 }),
    prop('max', '最大值', 'number', 100, { step: 1 }),
    prop('integer', '整数', 'bool', true),
  ],
  keywords: 'random 随机 随机数',
});

add({
  type: 'string.format', title: '格式化文本', category: '数据运算', icon: 'braces',
  description: '用模板拼接文本，{0}、{1}、{2} 会被 A、B、C 的值替换，也支持 {变量名}。',
  execInput: false,
  dataInputs: [pin('a', 'A', 'any', ''), pin('b', 'B', 'any', ''), pin('c', 'C', 'any', '')],
  dataOutputs: [pin('text', '文本', 'string')],
  props: [prop('template', '模板', 'textarea', '{0}', { placeholder: '第 {0} 次，变量={counter}' })],
  keywords: 'string format template 文本 拼接 格式化',
});

add({
  type: 'string.contains', title: '文本包含', category: '数据运算', icon: 'search',
  description: '检查一段文本是否包含关键词。',
  execInput: false,
  dataInputs: [pin('text', '文本', 'string', ''), pin('search', '关键词', 'string', '')],
  dataOutputs: [pin('result', '结果', 'boolean')],
  props: [prop('caseSensitive', '区分大小写', 'bool', false)],
  keywords: 'contains 包含 文本 查找',
});

add({
  type: 'string.replace', title: '文本替换', category: '数据运算', icon: 'replace',
  description: '把文本中的一段内容替换为另一段。',
  execInput: false,
  dataInputs: [
    pin('text', '文本', 'string', ''), pin('search', '查找', 'string', ''), pin('replace', '替换为', 'string', ''),
  ],
  dataOutputs: [pin('text', '结果', 'string')],
  props: [prop('all', '替换全部', 'bool', true)],
  keywords: 'replace 替换 文本',
});

add({
  type: 'time.now', title: '当前时间', category: '数据运算', icon: 'clock-4',
  description: '输出当前时间文本或时间戳。',
  execInput: false,
  dataOutputs: [pin('text', '格式化时间', 'string'), pin('timestamp', '时间戳', 'number')],
  props: [prop('format', '格式', 'text', '%Y-%m-%d %H:%M:%S', { placeholder: '%H:%M:%S' })],
  keywords: 'time date now 时间 日期',
});

add({
  type: 'json.parse', title: '解析 JSON', category: '数据运算', icon: 'braces',
  description: '把 JSON 文本解析为对象，供其他节点读取。',
  execInput: false,
  dataInputs: [pin('text', 'JSON 文本', 'string', '')],
  dataOutputs: [pin('value', '对象', 'json'), pin('ok', '成功', 'boolean')],
  keywords: 'json parse 解析 对象',
});

add({
  type: 'json.stringify', title: '转为 JSON', category: '数据运算', icon: 'file-json',
  description: '把任意数据序列化为 JSON 文本。',
  execInput: false,
  dataInputs: [pin('value', '对象', 'json', null)],
  dataOutputs: [pin('text', 'JSON 文本', 'string')],
  props: [prop('pretty', '格式化', 'bool', false)],
  keywords: 'json stringify 序列化',
});

add({
  type: 'data.read_file', title: '读取数据文件', category: '数据运算', icon: 'file-text',
  description: '读取 data/（及 data/user-data/）目录内的文本或 JSON 数据文件（如路线、配置表、状态存档）。',
  execInput: false,
  dataInputs: [pin('path', '相对路径', 'string', '')],
  dataOutputs: [pin('found', '存在', 'boolean'), pin('text', '文本内容', 'string'), pin('json', 'JSON 对象', 'json')],
  props: [
    prop('path', '文件路径', 'text', '', { placeholder: '如 routes/sample.json 或目录文件 catalog.csv' }),
  ],
  keywords: 'file read data json route 读取 文件 路线 数据',
});

add({
  type: 'data.write_file', title: '写入用户数据文件', category: '数据运算', icon: 'save',
  description: '在受控沙箱目录 data/user-data/ 内写入或追加文本/JSON（如标记导出、进度存档）。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataInputs: [pin('path', '相对路径', 'string', ''), pin('content', '内容', 'any', '')],
  dataOutputs: [pin('path', '保存路径', 'string'), pin('bytes', '字节数', 'number')],
  props: [
    prop('path', '文件路径', 'text', '', { placeholder: '如 marks/targets.meomarks.json' }),
    prop('content', '默认内容', 'textarea', ''),
    prop('append', '追加写入', 'bool', false),
  ],
  keywords: 'file write save data export 写入 保存 导出 数据',
});

add({
  type: 'data.emit_artifact', title: '记录运行成果', category: '数据运算', icon: 'bookmark-plus',
  description: '向本次运行的「成果面板」输出一条结构化记录（如地图标记点、发现物品、截图或导出文件），支持运行台回看与导出。',
  execOutputs: [exec('then', '完成')],
  dataInputs: [
    pin('title', '标题', 'string', ''),
    pin('summary', '摘要', 'string', ''),
    pin('data', '结构化数据', 'any', null),
  ],
  dataOutputs: [pin('id', '成果ID', 'string')],
  props: [
    prop('kind', '成果类型', 'select', 'record', { options: [
      { value: 'record', label: '结构化记录 (record)' },
      { value: 'pin', label: '地图标记点 (pin)' },
      { value: 'image', label: '截图证据 (image)' },
      { value: 'file', label: '输出文件 (file)' },
      { value: 'text', label: '文本摘要 (text)' },
    ] }),
    prop('title', '标题', 'text', '新成果', { placeholder: '支持 {变量名}' }),
    prop('summary', '摘要', 'textarea', '', { placeholder: '支持 {变量名}' }),
    prop('tags', '标签(逗号分隔)', 'text', ''),
  ],
  keywords: 'artifact pin mark report record 成果 标记 坐标 汇总',
});

