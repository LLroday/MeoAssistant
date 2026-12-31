'use strict';

const { add, exec, pin, prop } = require('./_define');

/* ───────────────────────── 图像识别 ───────────────────────── */

const REGION_PROP = prop('region', '识别区域', 'text', '', {
  placeholder: 'x,y,w,h（留空=整个窗口）',
  help: '相对于窗口客户区的像素区域，可缩小识别范围提速',
});

add({
  type: 'vision.ui_control', title: '识别窗口控件', category: '图像识别', icon: 'scan',
  description: '通过 Windows UI Automation 只读定位本机目标窗口的可见控件，精确匹配且区分大小写。',
  execInput: false, strictOutputs: true,
  dataOutputs: [
    pin('found', '唯一匹配', 'boolean'), pin('matchCount', '匹配数', 'number'),
    pin('x', '中心 X', 'number'), pin('y', '中心 Y', 'number'),
    pin('width', '宽度', 'number'), pin('height', '高度', 'number'),
  ],
  props: [
    prop('automationId', '控件标识', 'text', '', { help: '优先选择稳定的 AutomationId' }),
    prop('name', '控件名称', 'text', '', { help: '名称与控件标识至少填写一项' }),
    prop('controlType', '控件类型', 'text', '', { help: '可选，例如 Button 或 CheckBox' }),
  ],
  keywords: 'Windows UI Automation UIA automationId 控件树 可访问性',
  doc: '需绑定本机目标窗口。试运行不探测，控件无匹配或存在歧义时 found 为假，此时读取坐标会报错。',
  aiHint: '用 inspect_ui_controls 获取控件属性。found 连 control.branch 的 condition，真分支再让 input.click 读取 x 和 y。仅支持本机非 CDP 窗口。',
});

add({
  type: 'vision.ui_control_action', title: '操作窗口控件', category: '图像识别', icon: 'mouse-pointer-click',
  description: '通过原生 UI Automation 与 Win32 控件消息对本机桌面窗口控件执行点击、读取下拉列表、选中项或写值（兼容现代 UIA 与传统 Win32/WinForms 及 #32770 模态子对话框）。',
  execOutputs: [exec('done', '执行完成'), exec('not_found', '未找到/失败')],
  dataInputs: [pin('value', '写入/选项值', 'string', null)],
  dataOutputs: [
    pin('ok', '成功', 'boolean'),
    pin('found', '找到控件', 'boolean'),
    pin('selectedIndex', '选中序号', 'number'),
    pin('selectedValue', '选中文本', 'string'),
    pin('items', '选项列表', 'json'),
    pin('method', '执行通道', 'string'),
    pin('matchCount', '匹配数', 'number'),
  ],
  props: [
    prop('action', '控件动作', 'select', 'invoke', {
      options: [
        { value: 'invoke', label: '触发按钮 (invoke)' },
        { value: 'list_items', label: '读取下拉/列表项 (list_items)' },
        { value: 'select_item', label: '选中列表项 (select_item)' },
        { value: 'set_value', label: '写入文本值 (set_value)' },
      ],
      help: '选择要对目标控件执行的原生动作类型',
    }),
    prop('automationId', '控件标识 (AutomationId)', 'text', '', { help: '优先填写稳定的 AutomationId（可先用 inspect_ui_controls 查看）' }),
    prop('name', '控件名称 (Name)', 'text', '', { help: '控件显示名称或文本' }),
    prop('controlType', '控件类型 (ControlType)', 'text', '', { placeholder: '如 Button / ComboBox / Edit', help: '可选，如 Button、ComboBox、Edit' }),
    prop('className', '窗口类名 (ClassName)', 'text', '', { placeholder: '支持 * 通配符，如 WindowsForms*.COMBOBOX.*', help: '可选，支持 * 通配符匹配原生控件类名' }),
    prop('value', '目标值 / 写入文本', 'text', '', { help: 'set_value 必填写入文本；select_item 按项文本选中时填写' }),
    prop('index', '列表项序号 (0起)', 'text', '', { placeholder: '留空则按文本 value 匹配', help: 'select_item 按 0 基序号选中时填写（与 value 二选一）' }),
    prop('matchIndex', '同名消歧序号 (-1=必须唯一)', 'number', -1, { min: -1, max: 31, step: 1, help: '默认 -1 要求唯一匹配；存在多个同类控件时可指定 0 基下标' }),
    prop('includeChildDialogs', '扫描同进程子对话框 (#32770)', 'bool', false, { help: '开启后同步扫描同进程弹出的可见原生模态子对话框' }),
  ],
  keywords: 'Windows UI Automation UIA Win32 ComboBox invoke select_item set_value list_items 控件 下拉框 按钮 写入',
  doc: '仅支持本机非 CDP 桌面窗口。试运行跳过实际操作并返回 dryRun。多匹配且 matchIndex=-1 时会走未找到/失败出口避免误操作。',
  aiHint: '先用 inspect_ui_controls 探测目标窗口属性；优先用 automationId 或精确 controlType+name 定位。',
});

add({
  type: 'vision.find_image', title: '查找图片', category: '图像识别', icon: 'scan',
  description: '在目标窗口画面中查找模板图片，输出是否找到、坐标和相似度。',
  execInput: false,
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('found', '找到', 'boolean'), pin('x', 'X', 'number'), pin('y', 'Y', 'number'),
    pin('centerX', '中心X', 'number'), pin('centerY', '中心Y', 'number'),
    pin('score', '相似度', 'number'), pin('count', '数量', 'number'),
  ],
  props: [
    prop('asset', '模板图片', 'asset', '', { help: '选择上传或裁剪后的素材库原始文件名。路径、别名和缺失素材会报错，离线回放使用同一素材库。' }),
    prop('threshold', '相似度阈值', 'number', 0.8, { min: 0.1, max: 1, step: 0.01 }),
    { ...REGION_PROP },
    prop('scales', '缩放比例', 'text', '1.0', { placeholder: '1.0 或 0.9,1.0,1.1' }),
    prop('maxResults', '最多匹配数', 'number', 1, { min: 1, max: 20, step: 1 }),
    prop('grayscale', '灰度匹配', 'bool', false),
    prop('feature', '特征模式', 'select', 'color', { options: [
      { value: 'color', label: '彩色 + 灰度混合' },
      { value: 'gray', label: '纯灰度' },
      { value: 'gradient', label: 'Sobel 梯度（抗昼夜光照）' },
    ] }),
    prop('maskAsset', '掩膜图片(可选)', 'asset', '', { help: '白色区域参与匹配，黑色区域忽略（如屏蔽中心箭头或遮挡图标）' }),
    prop('autoMask', '动态去噪自动掩膜', 'bool', false, { help: '自动剔除亮白/金色 HUD 图标与暗色迷雾干扰' }),
  ],
  keywords: 'find image template match 找图 识图 模板 图片',
  doc: '模板图片可以在素材库上传，也可以用顶部「截图」按钮框选保存。x/y 为匹配区域左上角坐标。',
  aiHint: '结果类型是数据节点：把 found 接 branch.condition，或把 centerX/centerY 接 input.click 的 X/Y。',
});

add({
  type: 'vision.wait_image', title: '等待图片出现', category: '图像识别', icon: 'eye',
  description: '反复找图直到出现或超时，分别从「找到」「超时」出口继续。',
  execOutputs: [exec('found', '找到'), exec('timeout', '超时')],
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('x', 'X', 'number'), pin('y', 'Y', 'number'),
    pin('centerX', '中心X', 'number'), pin('centerY', '中心Y', 'number'),
    pin('score', '相似度', 'number'), pin('waited', '等待秒数', 'number'),
  ],
  props: [
    prop('asset', '模板图片', 'asset', ''),
    prop('threshold', '相似度阈值', 'number', 0.8, { min: 0.1, max: 1, step: 0.01 }),
    prop('waitFor', '等待目标', 'select', 'appear', { options: [
      { value: 'appear', label: '出现' }, { value: 'disappear', label: '消失' },
    ] }),
    prop('timeout', '超时(秒)', 'number', 10, { min: 0.2, max: 3600, step: 0.5 }),
    prop('interval', '检查间隔(秒)', 'number', 0.4, { min: 0.05, max: 10, step: 0.05 }),
    prop('region', '识别区域', 'text', ''),
  ],
  keywords: 'wait image 等待 找图 超时',
  aiHint: '典型的「等待加载/进入副本」节点，超时出口可接失败处理。',
});

const OCR_PROFILE_PROP = prop('ocrProfile', 'OCR 档位', 'select', 'inherit', {
  options: [
    { value: 'inherit', label: '跟随全局/阶段默认 (fast)' },
    { value: 'fast', label: 'fast（高速轻量 v4，~50ms）' },
    { value: 'accurate', label: 'accurate（高精度 v5，抗艺术字/小字/繁简）' },
    { value: 'vlm', label: 'vlm（多模态大模型，仅低频疑难场景）' },
  ],
  help: '高频循环请保持默认/fast；古风艺术字或极小中文可切 accurate；vlm 仅用于低频疑难语义页',
});

add({
  type: 'vision.find_text', title: '识别文字', category: '图像识别', icon: 'text-search',
  description: '用本地 OCR 识别窗口文字并搜索关键词，例如检测「过关」「胜利」。',
  execInput: false,
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('found', '找到', 'boolean'), pin('x', 'X', 'number'), pin('y', 'Y', 'number'),
    pin('text', '文字', 'string'), pin('score', '置信度', 'number'),
    pin('count', '数量', 'number'), pin('all', '全部文字', 'json'),
  ],
  props: [
    prop('query', '关键词', 'text', '', { placeholder: '例如：过关 / 挑战成功' }),
    prop('mode', '匹配方式', 'select', 'contains', { options: [
      { value: 'contains', label: '包含' }, { value: 'exact', label: '完全相等' },
      { value: 'regex', label: '正则表达式' }, { value: 'starts', label: '开头是' },
      { value: 'ends', label: '结尾是' },
    ] }),
    prop('caseSensitive', '区分大小写', 'bool', false),
    prop('minScore', '最低置信度', 'number', 0.0, { min: 0, max: 1, step: 0.05 }),
    prop('region', '识别区域', 'text', ''),
    { ...OCR_PROFILE_PROP },
  ],
  keywords: 'ocr text 找字 文字 识别 过关 胜利',
  doc: '使用 Windows 本地 OCR（中文/英文）。识别较慢，可用识别区域缩小范围。',
  aiHint: "典型用法：query='过关'，把 found 接 branch.condition。",
});

add({
  type: 'vision.wait_text', title: '等待文字出现', category: '图像识别', icon: 'type-outline',
  description: '反复识别屏幕，直到关键词出现或超时。常用于等待「过关」字样。',
  execOutputs: [exec('found', '找到'), exec('timeout', '超时')],
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('text', '文字', 'string'), pin('x', 'X', 'number'), pin('y', 'Y', 'number'),
    pin('score', '置信度', 'number'), pin('waited', '等待秒数', 'number'),
  ],
  props: [
    prop('query', '关键词', 'text', '', { placeholder: '例如：过关' }),
    prop('mode', '匹配方式', 'select', 'contains', { options: [
      { value: 'contains', label: '包含' }, { value: 'exact', label: '完全相等' },
      { value: 'regex', label: '正则表达式' },
    ] }),
    prop('waitFor', '等待目标', 'select', 'appear', { options: [
      { value: 'appear', label: '出现' }, { value: 'disappear', label: '消失' },
    ] }),
    prop('timeout', '超时(秒)', 'number', 30, { min: 0.2, max: 3600, step: 0.5 }),
    prop('interval', '检查间隔(秒)', 'number', 1.0, { min: 0.1, max: 30, step: 0.1 }),
    prop('region', '识别区域', 'text', ''),
    prop('minScore', '最低置信度', 'number', 0.0, { min: 0, max: 1, step: 0.05 }),
    { ...OCR_PROFILE_PROP },
  ],
  keywords: 'wait text ocr 等待文字 过关 结算',
  aiHint: "刷副本结算检测的标准节点：query='过关'，找到出口接计数/下一轮。",
});

add({
  type: 'vision.find_color', title: '查找颜色', category: '图像识别', icon: 'palette',
  description: '在画面中查找指定颜色（带容差），输出坐标。适合血条、按钮高亮等检测。',
  execInput: false,
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('found', '找到', 'boolean'), pin('x', 'X', 'number'), pin('y', 'Y', 'number'),
    pin('centerX', '中心X', 'number'), pin('centerY', '中心Y', 'number'), pin('count', '像素数', 'number'),
  ],
  props: [
    prop('color', '颜色', 'color', '#22c55e'),
    prop('tolerance', '容差', 'number', 20, { min: 0, max: 120, step: 1 }),
    prop('region', '识别区域', 'text', ''),
  ],
  keywords: 'color 找色 颜色 像素 血条',
});

add({
  type: 'vision.pixel', title: '读取像素', category: '图像识别', icon: 'pipette',
  description: '读取目标窗口中某个坐标的颜色值。',
  execInput: false,
  dataInputs: [pin('x', 'X', 'number', null), pin('y', 'Y', 'number', null)],
  dataOutputs: [pin('r', 'R', 'number'), pin('g', 'G', 'number'), pin('b', 'B', 'number'), pin('hex', '颜色', 'string')],
  props: [
    prop('x', 'X', 'number', 0, { min: 0, max: 10000, step: 1 }),
    prop('y', 'Y', 'number', 0, { min: 0, max: 10000, step: 1 }),
  ],
  keywords: 'pixel color 像素 读色',
});

add({
  type: 'vision.compare', title: '画面比对', category: '图像识别', icon: 'images',
  description: '把当前画面与基准素材比较，输出相似度百分比。',
  execInput: false,
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [pin('similarity', '相似度%', 'number'), pin('changed', '已变化', 'boolean')],
  props: [
    prop('asset', '基准图片', 'asset', ''),
    prop('region', '比对区域', 'text', ''),
    prop('threshold', '相似度阈值', 'number', 98, { min: 0, max: 100, step: 0.5 }),
  ],
  keywords: 'compare diff 对比 相似度 变化',
});

add({
  type: 'vision.wait_stable', title: '等待画面稳定', category: '图像识别', icon: 'waves',
  description: '等待同一来源连续两帧足够相似。WGC 复用帧不作证，重建窗口后重新采样。',
  execOutputs: [exec('stable', '稳定'), exec('timeout', '超时')],
  dataOutputs: [pin('waited', '等待秒数', 'number')],
  props: [
    prop('timeout', '超时(秒)', 'number', 15, { min: 0.5, max: 300, step: 0.5 }),
    prop('interval', '采样间隔(秒)', 'number', 0.4, { min: 0.1, max: 5, step: 0.1 }),
    prop('diffThreshold', '变化阈值', 'number', 2.0, { min: 0, max: 60, step: 0.5, help: '平均像素差低于此值视为稳定' }),
    prop('region', '检测区域', 'text', ''),
  ],
  keywords: 'stable loading 加载 稳定 等待',
});

add({
  type: 'vision.screenshot', title: '保存截图', category: '图像识别', icon: 'camera',
  description: '把当前窗口截图保存到截图目录，可用于 AI 审查或事后排查。',
  execOutputs: [exec('then', '完成')],
  dataOutputs: [pin('path', '路径', 'string'), pin('url', '访问地址', 'string'), pin('capture', '采集来源', 'json')],
  props: [
    prop('name', '文件名', 'text', '', { placeholder: '留空自动生成' }),
    prop('region', '裁剪区域', 'text', '', { placeholder: 'x,y,w,h（留空=完整窗口）' }),
    prop('fullWindow', '包含标题栏', 'bool', false, { help: 'capture 输出含 requested_backend、effective_backend、fallback_reason、hdr_to_sdr 和 source_frame。WGC 可回退到 PrintWindow，先核对实际来源。' }),
  ],
  keywords: 'screenshot capture 截图 保存 画面',
  aiHint: 'AI 审查节点会自动附带截图，一般不需要单独使用。',
});

add({
  type: 'vision.check_pixels', title: '批量像素校验', category: '图像识别', icon: 'pipette',
  description: '一次性检测多个坐标像素是否匹配指定颜色（支持 all/any），极快且不依赖 OCR。',
  execInput: false,
  dataOutputs: [
    pin('matched', '匹配', 'boolean'), pin('matchedCount', '匹配数', 'number'),
    pin('totalCount', '总数', 'number'), pin('samples', '采样详情', 'json'),
  ],
  props: [
    prop('points', '采样点列表', 'textarea', '', {
      placeholder: '每行 x,y,#rrggbb,容差\n如 948,938,#7c3aed,35',
      help: '每行一个点：x,y,#rrggbb,容差（容差默认 25）',
    }),
    prop('mode', '匹配模式', 'select', 'all', { options: [
      { value: 'all', label: '全部匹配' }, { value: 'any', label: '任一匹配' },
    ] }),
  ],
  keywords: 'pixel color check 批量 像素 校验 颜色',
});

add({
  type: 'vision.color_ratio', title: '区域颜色占比', category: '图像识别', icon: 'palette',
  description: '统计指定区域内符合目标颜色的像素数量与占比，适合进度条、轮盘格数、按钮状态检测。',
  execInput: false,
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('found', '达标', 'boolean'), pin('ratio', '占比', 'number'),
    pin('count', '像素数', 'number'), pin('centerX', '中心X', 'number'), pin('centerY', '中心Y', 'number'),
  ],
  props: [
    prop('color', '目标颜色', 'color', '#ffbe00'),
    prop('tolerance', '容差', 'number', 25, { min: 0, max: 120, step: 1 }),
    { ...REGION_PROP },
    prop('minRatio', '最低占比(0-1)', 'number', 0.05, { min: 0, max: 1, step: 0.01 }),
    prop('minCount', '最少像素数', 'number', 10, { min: 0, max: 1000000, step: 1 }),
  ],
  keywords: 'color ratio 颜色 占比 进度条 轮盘',
});

add({
  type: 'vision.read_number', title: '识别区域数字', category: '图像识别', icon: 'hash',
  description: '裁剪区域并自动放大后执行高速本地 OCR，提取其中的数字并校验范围。',
  execOutputs: [exec('found', '识别成功'), exec('timeout', '超时')],
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [pin('value', '数值', 'number'), pin('text', '匹配文本', 'string'), pin('rawText', '原始OCR', 'string')],
  props: [
    { ...REGION_PROP },
    prop('timeout', '超时(秒)', 'number', 3, { min: 0.2, max: 60, step: 0.2 }),
    prop('interval', '间隔(秒)', 'number', 0.3, { min: 0.1, max: 10, step: 0.1 }),
    prop('scale', '放大倍数(0=自动)', 'number', 0, { min: 0, max: 6, step: 1 }),
    prop('pad', '裁剪留白像素(空=小框自动16)', 'text', '', { placeholder: '留空自动；如 16 或 24（防暗边框粘连截断）' }),
    prop('pattern', '数字正则', 'text', '[\\d,]+'),
    prop('minValue', '最小值限制', 'text', '', { placeholder: '留空不限' }),
    prop('maxValue', '最大值限制', 'text', '', { placeholder: '留空不限' }),
    prop('expected', '预期参考值(可选)', 'text', '', { placeholder: '如 =vars.last_balance，配合最大变动幅度防 OCR 截断' }),
    prop('maxDelta', '相对预期最大变动幅度(0=不限)', 'number', 0, { min: 0, max: 10000000, step: 1, help: '配合 expected 过滤 838→83 类 OCR 断崖截断误读' }),
    { ...OCR_PROFILE_PROP },
  ],
  keywords: 'number ocr read 数字 金币 余额',
});

add({
  type: 'vision.detect_state', title: '识别画面状态', category: '图像识别', icon: 'scan',
  description: '按优先级返回首个命中。detail 含采集来源与 source_frame。WGC 重复帧不会增加连续命中数，换源后重计。',
  execOutputs: [exec('matched', '识别到状态'), exec('unknown', '未知状态')],
  dataOutputs: [
    pin('state', '状态名', 'string'), pin('matched', '是否匹配', 'boolean'),
    pin('x', 'X', 'number'), pin('y', 'Y', 'number'),
    pin('text', '文字', 'string'), pin('detail', '详情', 'json'),
    pin('consecutiveCount', '连续命中同状态次数', 'number'),
  ],
  props: [
    prop('rules', '状态规则 JSON', 'json', '[]', {
      help: '数组：[{"name":"home","match":"all","checks":[{"type":"pixels","points":"..."},{"type":"text","query":"...","region":"..."}]}]',
    }),
    prop('timeout', '等待超时(秒)', 'number', 0, { min: 0, max: 120, step: 0.2, help: '0 表示只检测当前一帧' }),
    prop('interval', '轮询间隔(秒)', 'number', 0.3, { min: 0.1, max: 10, step: 0.1 }),
    { ...OCR_PROFILE_PROP },
  ],
  keywords: 'state machine detect screen 状态机 识别 界面 路由',
});

add({
  type: 'vision.multi_check', title: '快速多条件检测', category: '图像识别', icon: 'layers',
  description: '单次截屏 + 原生 scan 一次完成多条像素/色比/找色/找图条件检测，按任意/全部模式路由。',
  execOutputs: [exec('matched', '命中'), exec('none', '未命中')],
  dataOutputs: [
    pin('results', '检测结果', 'json'),
    pin('first', '首个命中ID', 'string'), pin('capture', '采集来源', 'json'),
  ],
  props: [
    prop('mode', '匹配模式', 'select', 'any', { options: [
      { value: 'any', label: '任意一条命中 (ANY)' },
      { value: 'all', label: '全部条件命中 (ALL)' },
    ] }),
    prop('checks', '条件列表', 'rules', [], { help: '每项使用唯一 id，条件写在 when 内或直接写 kind。template 规则支持 asset、maskAsset、maxResults(1~20)、minPeakDistance 与 feature(color|gray|gradient)。像素点须完整采样，容差 0~255。离线评测只提交启用的静态视觉规则。' }),
  ],
  keywords: 'multi scan batch check fast 批量 多条件 快速检测',
  aiHint: '只触发一次截图和原生 IPC。capture 提供 requested_backend、effective_backend、fallback_reason、hdr_to_sdr 和 source_frame。WGC 按 session、seq 核对新帧，reused 不能重复计数。',
});

add({
  type: 'vision.hsv_analyze', title: 'HSV 色块与航向分析', category: '图像识别', icon: 'compass',
  description: '在指定区域内按 HSV 阈值筛选连通色块，输出质心、面积与 PCA 主轴航向角（0–360°，0°=正北）。',
  execInput: false,
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('found', '找到', 'boolean'),
    pin('x', 'X', 'number'),
    pin('y', 'Y', 'number'),
    pin('area', '面积', 'number'),
    pin('angleDeg', '航向角(度)', 'number'),
    pin('headingValid', '航向有效', 'boolean'),
    pin('ratio', '色比', 'number'),
    pin('blobs', '全部色块', 'json'),
  ],
  props: [
    { ...REGION_PROP },
    prop('hsvSpace', 'HSV 标尺', 'select', 'deg', { options: [
      { value: 'deg', label: '标准 (H:0-360, S/V:0-100)' },
      { value: 'opencv', label: 'OpenCV (H:0-180, S/V:0-255)' },
    ] }),
    prop('hMin', 'H 最小值', 'number', 24, { min: 0, max: 360, step: 1 }),
    prop('hMax', 'H 最大值', 'number', 84, { min: 0, max: 360, step: 1, help: '支持环绕（如红 340→20）' }),
    prop('sMin', 'S 最小值', 'number', 39, { min: 0, max: 255, step: 1 }),
    prop('sMax', 'S 最大值', 'number', 100, { min: 0, max: 255, step: 1 }),
    prop('vMin', 'V 最小值', 'number', 72, { min: 0, max: 255, step: 1 }),
    prop('vMax', 'V 最大值', 'number', 100, { min: 0, max: 255, step: 1 }),
    prop('minArea', '最小连通面积(px)', 'number', 20, { min: 1, max: 500000, step: 1 }),
    prop('maxArea', '最大面积(0=不限)', 'number', 0, { min: 0, max: 500000, step: 1 }),
    prop('computeHeading', '计算 PCA 航向角', 'bool', true),
  ],
  keywords: 'hsv blob pca heading angle arrow minimap 航向 色块 连通域 箭头 小地图',
});

add({
  type: 'vision.feature_match', title: '特征点匹配 (旋转/缩放)', category: '图像识别', icon: 'scan-search',
  description: '使用 Tier 1 OpenCV ORB/AKAZE 关键点 + RANSAC 单应性匹配，支持任意角度旋转、缩放与轻微透视变化。',
  execInput: false,
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('found', '找到', 'boolean'),
    pin('centerX', '中心X', 'number'),
    pin('centerY', '中心Y', 'number'),
    pin('angleDeg', '旋转角(度)', 'number'),
    pin('scale', '缩放比', 'number'),
    pin('inliers', '内点数', 'number'),
    pin('score', '置信度', 'number'),
  ],
  props: [
    prop('asset', '模板图片', 'asset', ''),
    prop('algorithm', '特征算法', 'select', 'orb', { options: [
      { value: 'orb', label: 'ORB（高速）' },
      { value: 'akaze', label: 'AKAZE（高精度）' },
    ] }),
    { ...REGION_PROP },
    prop('minInliers', '最少内点数', 'number', 10, { min: 4, max: 500, step: 1 }),
    prop('maxFeatures', '最大关键点数', 'number', 1200, { min: 100, max: 5000, step: 100 }),
  ],
  keywords: 'orb akaze feature match rotation scale homography 特征点 旋转 缩放 匹配',
});

add({
  type: 'vision.detect_onnx', title: 'ONNX AI 目标检测', category: '图像识别', icon: 'brain',
  description: '使用 Tier 1 ONNX Runtime 运行本地 YOLO v5/v8/v11 模型，直接识别 3D 画面中的怪物、稀有目标、采集物或 UI 目标。',
  execInput: false,
  dataInputs: [pin('region', '区域', 'string', null)],
  dataOutputs: [
    pin('found', '找到', 'boolean'),
    pin('count', '数量', 'number'),
    pin('x', '首目标X', 'number'),
    pin('y', '首目标Y', 'number'),
    pin('label', '首目标标签', 'string'),
    pin('score', '置信度', 'number'),
    pin('boxes', '全部目标框', 'json'),
  ],
  props: [
    prop('modelPath', 'ONNX 模型路径', 'text', '', {
      placeholder: '如 models/detector_v8.onnx（相对 data/ 或 data/user-data/）',
      help: '必填；填写相对 data/ 或 data/user-data/ 的 .onnx 模型路径（亦支持绝对路径）',
    }),
    { ...REGION_PROP },
    prop('confidence', '置信度阈值', 'number', 0.35, { min: 0.05, max: 0.99, step: 0.05 }),
    prop('iou', 'NMS IoU 阈值', 'number', 0.45, { min: 0.05, max: 0.95, step: 0.05 }),
    prop('imgSize', '输入尺寸(px)', 'number', 640, { min: 128, max: 1920, step: 32, help: '模型静态输入维度会自动读取，仅在动态输入时作为回退尺寸' }),
    prop('labels', '类别标签映射(逗号分隔)', 'textarea', '', {
      placeholder: '如 target,chest,boss（按 classId 0,1,2... 顺序映射）',
      help: '按模型输出 classId（0 起）依次映射为输出 label 名称，不作为过滤条件',
    }),
  ],
  keywords: 'onnx yolo ai detect object 3d 深度学习 目标检测 稀有目标 怪物 模型',
});

