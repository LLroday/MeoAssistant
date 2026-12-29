'use strict';

const { add, exec, pin, prop } = require('./_define');

const INPUT_MODE_PROP = () => prop('inputMode', '输入通道', 'select', 'inherit', {
  options: [
    { value: 'inherit', label: '跟随流程设置' },
    { value: 'foreground', label: '前台物理键鼠（防遮挡保护）' },
    { value: 'background_msg', label: '后台窗口消息（免置顶/遮挡穿透）' },
    { value: 'cdp', label: '浏览器/云玩后台 (CDP)' },
  ],
  help: '后台消息直接向目标窗口投递。应用可能不处理消息，需另验目标状态。',
});

const JITTER_PX_PROP = () => prop('jitterPx', '落点随机偏移(px)', 'number', -1, {
  min: -1,
  max: 60,
  step: 1,
  help: '-1 跟随流程/全局拟人策略；0 强制精准落点（不做偏移）；>0 指定最大像素半径',
});

/* ───────────────────────── 鼠标键盘 ───────────────────────── */

add({
  type: 'input.click', title: '鼠标点击', category: '鼠标键盘', icon: 'mouse-pointer',
  description: '在目标窗口客户区坐标处点击鼠标。坐标来自找图/找字节点的 x、y 输出。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataInputs: [pin('x', 'X', 'number', null), pin('y', 'Y', 'number', null)],
  dataOutputs: [pin('screenX', '屏幕X', 'number'), pin('screenY', '屏幕Y', 'number'), pin('receipt', '投递回执', 'json')],
  props: [
    prop('button', '按键', 'select', 'left', { options: [
      { value: 'left', label: '左键' }, { value: 'right', label: '右键' }, { value: 'middle', label: '中键' },
    ] }),
    prop('double', '双击', 'bool', false),
    prop('hold', '按住时长(秒)', 'number', 0.04, { min: 0.005, max: 5, step: 0.005 }),
    prop('fast', '极速确定性点击', 'bool', false, { help: '开启后跳过拟人前摇与 35ms 移鼠停顿（默认 8ms/hold=15ms），适合高频网格/连点场景' }),
    prop('focus', '点击前激活窗口', 'bool', false),
    prop('activate', '后台模拟激活消息', 'bool', true, { help: '默认发送窗口激活、焦点消息。关闭仅支持本机 background_msg，通道不符时拒绝点击。此项不保证应用不会自行抢焦点。' }),
    prop('after', '点击后等待(秒)', 'number', 0.0, { min: 0, max: 60, step: 0.05 }),
    JITTER_PX_PROP(),
    INPUT_MODE_PROP(),
  ],
  keywords: 'click mouse 点击 鼠标 左键 右键',
  doc: 'X/Y 为客户区参考坐标。不填时前台使用当前鼠标位置，后台消息使用客户区中心。receipt.posted=true 仅代表消息已入队。核对 targetHwnd、foregroundChanged 和 cursorChanged，后两项只比较投递前后两个采样点。',
  aiHint: '把 find_image/find_text 的 x、y 输出接到本节点。inputMode=background_msg、activate=false 关闭模拟激活。用后续目标特征核实效果，回执或效果未知时勿补点或改用前台。',
});

add({
  type: 'input.move', title: '移动鼠标', category: '鼠标键盘', icon: 'move',
  description: '把鼠标移动到目标窗口客户区坐标，可设置移动耗时模拟人工轨迹。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataInputs: [pin('x', 'X', 'number', null), pin('y', 'Y', 'number', null)],
  dataOutputs: [pin('screenX', '屏幕X', 'number'), pin('screenY', '屏幕Y', 'number')],
  props: [
    prop('duration', '移动耗时(秒)', 'number', 0.2, { min: 0, max: 5, step: 0.05 }),
    prop('focus', '移动前激活窗口', 'bool', false),
    INPUT_MODE_PROP(),
  ],
  keywords: 'move mouse 移动 鼠标 轨迹',
});

add({
  type: 'input.mouse_relative', title: '相对移动鼠标 (3D视角)', category: '鼠标键盘', icon: 'compass',
  description: '发送纯相对鼠标位移 (RawInput dx/dy)，适用于锁鼠标的 3D 开放世界镜头转向与俯仰控制。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataInputs: [pin('dx', '水平位移 dX', 'number', 0), pin('dy', '垂直位移 dY', 'number', 0)],
  dataOutputs: [pin('dx', '实际dX', 'number'), pin('dy', '实际dY', 'number'), pin('steps', '步数', 'number')],
  props: [
    prop('dx', '水平位移 dX(px)', 'number', 0, { min: -5000, max: 5000, step: 1, help: '正数向右转视角，负数向左转视角' }),
    prop('dy', '垂直位移 dY(px)', 'number', 0, { min: -5000, max: 5000, step: 1, help: '正数向下看，负数向上看' }),
    prop('duration', '平滑耗时(秒)', 'number', 0.05, { min: 0, max: 5, step: 0.01 }),
    prop('steps', '分步数(0=自动)', 'number', 0, { min: 0, max: 240, step: 1 }),
    prop('focus', '移动前激活窗口', 'bool', false),
  ],
  keywords: 'mouse relative 3d camera yaw pitch turn 相对 鼠标 视角 转向 镜头',
  aiHint: '用于 3D 开放世界游戏转向：dx > 0 向右转，dx < 0 向左转，支持平滑分步发送纯 MOUSEEVENTF_MOVE。',
});

add({
  type: 'input.drag', title: '拖拽', category: '鼠标键盘', icon: 'hand',
  description: '从起点拖拽到终点，按住鼠标左键移动。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataInputs: [
    pin('x1', '起点X', 'number', null), pin('y1', '起点Y', 'number', null),
    pin('x2', '终点X', 'number', null), pin('y2', '终点Y', 'number', null),
  ],
  props: [
    prop('duration', '拖拽时长(秒)', 'number', 0.4, { min: 0.05, max: 10, step: 0.05 }),
    prop('button', '按键', 'select', 'left', { options: [
      { value: 'left', label: '左键' }, { value: 'right', label: '右键' },
    ] }),
    prop('focus', '拖拽前激活窗口', 'bool', false),
    JITTER_PX_PROP(),
    INPUT_MODE_PROP(),
  ],
  keywords: 'drag 拖拽 滑动 移动',
});

const VERIFY_OPTIONS = [
  { value: 'region_changed', label: '区域画面变化' },
  { value: 'number_changed', label: '数值变化' },
  { value: 'number_decreased', label: '数值减少' },
  { value: 'number_increased', label: '数值增加' },
  { value: 'text_appear', label: '文字出现' },
  { value: 'text_disappear', label: '文字消失' },
  { value: 'image_appear', label: '图片出现' },
  { value: 'image_disappear', label: '图片消失' },
  { value: 'pixels_match', label: '像素点匹配' },
  { value: 'pixels_mismatch', label: '像素点变化' },
  { value: 'color_appear', label: '颜色出现' },
  { value: 'color_disappear', label: '颜色消失' },
  { value: 'window_appear', label: '窗口出现' },
  { value: 'window_disappear', label: '窗口消失' },
];

add({
  type: 'input.click_until', title: '点击直到生效', category: '鼠标键盘', icon: 'mouse-pointer',
  description: '点击后轮询验证效果，若卡顿吞点击则自动重试，直到条件满足或达到最大次数。',
  execOutputs: [exec('success', '成功'), exec('failed', '失败')],
  dataInputs: [
    pin('x', 'X', 'number', null), pin('y', 'Y', 'number', null),
    pin('region', '验证区域', 'string', null),
  ],
  dataOutputs: [
    pin('attempts', '尝试次数', 'number'), pin('waited', '耗时秒', 'number'),
    pin('text', '文字', 'string'), pin('diff', '变化值', 'number'),
  ],
  props: [
    prop('button', '按键', 'select', 'left', { options: [
      { value: 'left', label: '左键' }, { value: 'right', label: '右键' }, { value: 'middle', label: '中键' },
    ] }),
    prop('double', '双击', 'bool', false),
    prop('hold', '按住时长(秒)', 'number', 0.06, { min: 0.01, max: 5, step: 0.01 }),
    prop('focus', '点击前激活窗口', 'bool', true),
    prop('checkBefore', '点击前先检查', 'bool', false),
    prop('verify', '验证方式', 'select', 'region_changed', { options: VERIFY_OPTIONS }),
    prop('verifyRegion', '验证区域', 'text', '', { placeholder: 'x,y,w,h（留空=整个窗口）' }),
    prop('verifyValue', '验证目标值', 'textarea', '', { placeholder: '关键词 / 素材名 / 像素规则 / 颜色 / 窗口标题 / 基准数值(留空自动采样)' }),
    prop('verifyMode', '匹配模式', 'select', 'contains', { options: [
      { value: 'contains', label: '包含' }, { value: 'exact', label: '完全相等' }, { value: 'regex', label: '正则' },
    ] }),
    prop('threshold', '阈值', 'number', 0, { min: 0, max: 100, step: 0.05, help: '0 表示使用该验证方式的默认阈值' }),
    prop('maxDelta', '数值最大合理变动(0=不限)', 'number', 0, { min: 0, max: 10000000, step: 1, help: '用于 number_decreased/number_increased/number_changed，过滤 838→83 类 OCR 截断误判生效' }),
    prop('tolerance', '颜色容差', 'number', 25, { min: 0, max: 120, step: 1 }),
    prop('maxAttempts', '最大点击次数', 'number', 5, { min: 1, max: 30, step: 1 }),
    prop('retryInterval', '单次验证等待(秒)', 'number', 1.5, { min: 0.2, max: 30, step: 0.1 }),
    prop('afterClickWait', '点击后首次检查延迟(秒)', 'number', 0.35, { min: 0, max: 10, step: 0.05 }),
    prop('settleDelay', '成功后稳定等待(秒)', 'number', 0.2, { min: 0, max: 10, step: 0.05 }),
    JITTER_PX_PROP(),
    INPUT_MODE_PROP(),
  ],
  keywords: 'click retry until verify 点击 重试 防吞点击',
  doc: '仅用于可安全重复的操作。每次点击后在 retryInterval 内持续验证效果，未满足条件按配置重试。后台消息投递异常或回执未知时停止。不可重复的动作请用 input.click 和只读状态检查。',
});

add({
  type: 'input.drag_until', title: '拖拽直到生效', category: '鼠标键盘', icon: 'hand',
  description: '执行拖拽后验证效果，未生效自动重试（适合锁屏滑动解锁等容易卡顿吞输入的场景）。',
  execOutputs: [exec('success', '成功'), exec('failed', '失败')],
  dataInputs: [
    pin('x1', '起点X', 'number', null), pin('y1', '起点Y', 'number', null),
    pin('x2', '终点X', 'number', null), pin('y2', '终点Y', 'number', null),
    pin('region', '验证区域', 'string', null),
  ],
  dataOutputs: [pin('attempts', '尝试次数', 'number'), pin('waited', '耗时秒', 'number')],
  props: [
    prop('duration', '拖拽时长(秒)', 'number', 0.55, { min: 0.05, max: 10, step: 0.05 }),
    prop('button', '按键', 'select', 'left', { options: [
      { value: 'left', label: '左键' }, { value: 'right', label: '右键' },
    ] }),
    prop('focus', '拖拽前激活窗口', 'bool', true),
    prop('checkBefore', '拖拽前先检查', 'bool', false),
    prop('verify', '验证方式', 'select', 'text_disappear', { options: VERIFY_OPTIONS }),
    prop('verifyRegion', '验证区域', 'text', ''),
    prop('verifyValue', '验证目标值', 'textarea', ''),
    prop('verifyMode', '匹配模式', 'select', 'contains', { options: [
      { value: 'contains', label: '包含' }, { value: 'exact', label: '完全相等' }, { value: 'regex', label: '正则' },
    ] }),
    prop('threshold', '阈值', 'number', 0, { min: 0, max: 100, step: 0.05 }),
    prop('maxDelta', '数值最大合理变动(0=不限)', 'number', 0, { min: 0, max: 10000000, step: 1, help: '用于数值变动验证，过滤 OCR 截断导致的假生效' }),
    prop('tolerance', '颜色容差', 'number', 25, { min: 0, max: 120, step: 1 }),
    prop('maxAttempts', '最大尝试次数', 'number', 5, { min: 1, max: 20, step: 1 }),
    prop('retryInterval', '单次验证等待(秒)', 'number', 1.5, { min: 0.2, max: 30, step: 0.1 }),
    prop('afterDragWait', '拖拽后首次检查延迟(秒)', 'number', 0.5, { min: 0, max: 10, step: 0.05 }),
    prop('settleDelay', '成功后稳定等待(秒)', 'number', 0.3, { min: 0, max: 10, step: 0.05 }),
    JITTER_PX_PROP(),
    INPUT_MODE_PROP(),
  ],
  keywords: 'drag retry until unlock 拖拽 重试 解锁',
});

add({
  type: 'input.key', title: '按键', category: '鼠标键盘', icon: 'keyboard',
  description: '按下并松开按键，支持按键名（space、enter、f1、a）。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataInputs: [pin('key', '按键', 'string', null), pin('times', '次数', 'number', null)],
  props: [
    prop('key', '按键', 'key', 'space', { placeholder: 'space / enter / f1 / a / left' }),
    prop('mode', '模式', 'select', 'tap', { options: [
      { value: 'tap', label: '点击（按下+松开）' }, { value: 'down', label: '按住' }, { value: 'up', label: '松开' },
    ] }),
    prop('hold', '按住时长(秒)', 'number', 0.05, { min: 0.01, max: 5, step: 0.01 }),
    prop('times', '重复次数', 'number', 1, { min: 1, max: 1000, step: 1 }),
    prop('focus', '按键前激活窗口', 'bool', false),
    INPUT_MODE_PROP(),
  ],
  keywords: 'key press 按键 键盘 空格 回车',
  aiHint: '按键名使用英文小写：space、enter、esc、tab、f1、a、up、left。',
});

add({
  type: 'input.key_combo', title: '组合键', category: '鼠标键盘', icon: 'command',
  description: '发送组合键，例如 ctrl+shift+a、alt+f4。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataInputs: [pin('combo', '组合键', 'string', null)],
  props: [
    prop('combo', '组合键', 'text', 'ctrl+a', { placeholder: 'ctrl+shift+a' }),
    prop('hold', '按住时长(秒)', 'number', 0.06, { min: 0.01, max: 5, step: 0.01 }),
    prop('focus', '按键前激活窗口', 'bool', false),
    INPUT_MODE_PROP(),
  ],
  keywords: 'combo hotkey 组合键 快捷键',
});

add({
  type: 'input.type_text', title: '输入文本', category: '鼠标键盘', icon: 'type',
  description: '模拟键盘输入一段文本（支持中文）。需要先在游戏里点开输入框。',
  execOutputs: [exec('then', '完成'), exec('failed', '失败')],
  dataInputs: [pin('text', '文本', 'string', null)],
  props: [
    prop('text', '文本', 'textarea', '', { placeholder: '支持 {变量名} 占位符' }),
    prop('interval', '字符间隔(秒)', 'number', 0.01, { min: 0, max: 1, step: 0.005 }),
    prop('focus', '输入前激活窗口', 'bool', false),
    INPUT_MODE_PROP(),
  ],
  keywords: 'type text 输入 文本 打字',
});

add({
  type: 'input.scroll', title: '滚轮', category: '鼠标键盘', icon: 'mouse',
  description: '滚动鼠标滚轮。正数向上，负数向下。',
  execOutputs: [exec('then', '完成')],
  dataInputs: [pin('amount', '滚动格数', 'number', null), pin('x', 'X', 'number', null), pin('y', 'Y', 'number', null)],
  props: [
    prop('amount', '滚动格数', 'number', 3, { min: -100, max: 100, step: 1 }),
    prop('horizontal', '水平滚动', 'bool', false),
    INPUT_MODE_PROP(),
  ],
  keywords: 'scroll wheel 滚轮 滚动',
});

