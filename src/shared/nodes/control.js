'use strict';

const { add, exec, pin, prop } = require('./_define');

/* ───────────────────────── 流程控制 ───────────────────────── */

add({
  type: 'control.start', title: '开始', category: '流程控制', icon: 'play',
  description: '任务流的入口。每个任务流有且只有一个起点。',
  execInput: false, execOutputs: [exec('out', '开始')],
  keywords: 'start 入口 开始 起点',
  doc: '所有执行链都应从这里开始。AI 创建任务流时会自动添加。',
  aiHint: '每个 flow 必须有且只有一个 control.start；新增任务流的第一个节点。',
});

add({
  type: 'control.branch', title: '条件分支', category: '流程控制', icon: 'git-branch',
  description: '根据布尔条件选择「真」或「假」出口。条件通常来自找图、找字、比较等数据节点。',
  execOutputs: [exec('true', '真'), exec('false', '假')],
  dataInputs: [pin('condition', '条件', 'boolean', true)],
  keywords: 'if branch 条件 判断 真 假',
  doc: '把条件数据节点（例如「识别文字」的 found 输出）连接到条件引脚。',
  aiHint: 'condition 接 boolean 类型数据输出；真/假两个 exec 出口分别接线。',
});

add({
  type: 'control.switch', title: '多路分支', category: '流程控制', icon: 'split',
  description: '按输入值匹配多个分支条件（支持逗号或竖线分隔多个值，不区分大小写），未命中走默认出口。',
  execOutputs: [
    exec('case1', '分支1'), exec('case2', '分支2'), exec('case3', '分支3'), exec('case4', '分支4'),
    exec('case5', '分支5'), exec('case6', '分支6'), exec('case7', '分支7'), exec('case8', '分支8'),
    exec('default', '默认'),
  ],
  dataInputs: [pin('value', '分支值', 'any', '')],
  props: [
    prop('case1', '分支1匹配', 'text', '', { placeholder: '如 stateA,stateB' }),
    prop('case2', '分支2匹配', 'text', ''),
    prop('case3', '分支3匹配', 'text', ''),
    prop('case4', '分支4匹配', 'text', ''),
    prop('case5', '分支5匹配', 'text', ''),
    prop('case6', '分支6匹配', 'text', ''),
    prop('case7', '分支7匹配', 'text', ''),
    prop('case8', '分支8匹配', 'text', ''),
  ],
  keywords: 'switch case route 状态 分支 路由',
  doc: '配合「识别画面状态」的 state 输出做状态机分流。',
  aiHint: '每个 case 可填多个逗号/|分隔的值；未匹配走 default。',
});

add({
  type: 'control.delay', title: '延时', category: '流程控制', icon: 'clock',
  description: '等待指定秒数后继续执行。',
  execOutputs: [exec('then', '完成')],
  dataInputs: [pin('duration', '秒数', 'number', null)],
  props: [prop('seconds', '延时(秒)', 'number', 1.0, { min: 0, max: 3600, step: 0.1 })],
  keywords: 'delay sleep wait 等待 延时 暂停',
});

add({
  type: 'control.loop', title: '循环', category: '流程控制', icon: 'repeat',
  description: '重复执行「循环体」分支，循环体末端会自动回到本节点。达到次数或条件为假时从「完成」出口继续。',
  execOutputs: [exec('body', '循环体'), exec('done', '完成')],
  dataInputs: [
    pin('count', '循环次数', 'number', null, '留空使用下方最大次数；0 表示无限'),
    pin('condition', '继续条件', 'boolean', true, '每次循环前检查，默认为真'),
  ],
  dataOutputs: [pin('index', '当前索引', 'number'), pin('iterations', '已执行次数', 'number')],
  props: [
    prop('maxIterations', '最大次数', 'number', 10, { min: 0, max: 1000000, step: 1 }),
    prop('interval', '每轮间隔(秒)', 'number', 0, { min: 0, max: 3600, step: 0.1 }),
  ],
  keywords: 'loop while for 循环 重复 迭代',
  doc: '循环体的最后一个节点无需接回循环节点——执行到末端会自动进入下一轮。需要提前退出时使用「跳出循环」节点。',
  aiHint: 'body 出口接循环体第一个节点。不要把循环体末端接回本节点，引擎会自动返回。',
});

add({
  type: 'control.break_loop', title: '跳出循环', category: '流程控制', icon: 'corner-down-right',
  description: '立即结束最近一层循环，并从该循环的「完成」出口继续。',
  execOutputs: [exec('done', '已跳出')],
  keywords: 'break 退出 跳出 循环',
  doc: '只能在循环体内部使用。如果接线到「已跳出」，执行完该分支后会从外层循环的完成出口继续。',
  aiHint: '放在循环体内部，用于满足某个条件时提前退出最近一层循环。',
});

add({
  type: 'control.wait_until', title: '等待条件', category: '流程控制', icon: 'hourglass',
  description: '反复检查条件，条件为真时从「满足」出口继续，超时后从「超时」出口继续。',
  execOutputs: [exec('satisfied', '满足'), exec('timeout', '超时')],
  dataInputs: [pin('condition', '条件', 'boolean', false)],
  dataOutputs: [pin('waited', '等待秒数', 'number')],
  props: [
    prop('timeout', '超时(秒)', 'number', 10, { min: 0.1, max: 3600, step: 0.5 }),
    prop('interval', '检查间隔(秒)', 'number', 0.3, { min: 0.05, max: 60, step: 0.05 }),
  ],
  keywords: 'wait until 等待 条件 轮询 超时',
  doc: '条件引脚的来源节点会被反复重新求值（例如持续识别屏幕文字）。',
  aiHint: '适合等待加载完成、等待按钮出现。连接实时数据节点（找图/找字）到 condition。',
});

add({
  type: 'control.subflow', title: '调用任务流', category: '流程控制', icon: 'boxes',
  description: '同步运行另一个任务流，根据其执行结果走「完成」或「失败」出口。可用于拆分可复用流程和递归。',
  longRunning: true,
  execOutputs: [exec('success', '完成'), exec('failed', '失败')],
  dataInputs: [pin('flowId', '任务流', 'string', null)],
  dataOutputs: [pin('status', '状态', 'string'), pin('steps', '节点步数', 'number')],
  props: [
    prop('flowId', '任务流', 'flow', '', { help: '选择要调用的任务流' }),
    prop('executionMode', '运行环境', 'select', 'inherit', {
      options: [
        { value: 'inherit', label: '跟随当前流程' },
        { value: 'local', label: '本机主桌面（跨会话协作）' },
        { value: 'child_session', label: 'Windows 子会话（跨会话协作）' },
      ],
      help: '支持主桌面与子会话双窗口交叉协作：可把特定子流程定向到本机或子会话执行，完成后自动切回原会话',
    }),
    prop('options', '传入配置项', 'subflow_options', {}, { help: '覆写子任务流的配置项（支持值或 =表达式）' }),
  ],
  keywords: 'subflow call 子流程 调用 递归 reuse',
  doc: '子流程与父流程共享变量。默认最大递归深度 12。',
  aiHint: '用 list_flows 获取 flow_id 填入 props.flowId；不要调用自身造成无限递归。',
});

add({
  type: 'control.set_var', title: '设置变量', category: '流程控制', icon: 'variable',
  description: '把值写入任务流变量。',
  execOutputs: [exec('then', '完成')],
  dataInputs: [pin('value', '值', 'any'), pin('name', '变量名', 'string', null)],
  dataOutputs: [pin('value', '值', 'any')],
  props: [prop('name', '变量名', 'text', 'counter', { placeholder: '例如 counter' })],
  keywords: 'set variable 变量 赋值',
  aiHint: '变量名可先用 add_variable 声明；未声明也可使用。',
});

add({
  type: 'control.add_var', title: '累加变量', category: '流程控制', icon: 'plus-circle',
  description: '把变量加上一个数值（默认 +1），常用于计数刷本次数。',
  execOutputs: [exec('then', '完成')],
  dataInputs: [pin('amount', '增量', 'number', 1)],
  dataOutputs: [pin('value', '新值', 'number')],
  props: [prop('name', '变量名', 'text', 'counter', { placeholder: '例如 counter' })],
  keywords: 'counter increment 计数 累加 次数',
  aiHint: "刷本次数统计的标准写法：add_var(name='runs', amount=1)。",
});

add({
  type: 'control.log', title: '记录日志', category: '流程控制', icon: 'terminal',
  description: '向运行日志输出一条消息，可用于调试。支持 {变量名} 占位符。',
  execOutputs: [exec('then', '完成')],
  props: [
    prop('message', '消息', 'textarea', '执行到这里', { placeholder: '支持 {counter} 这样的变量占位符' }),
    prop('level', '级别', 'select', 'info', { options: [
      { value: 'info', label: '信息' }, { value: 'warn', label: '警告' },
      { value: 'error', label: '错误' }, { value: 'success', label: '成功' },
    ] }),
  ],
  keywords: 'log print 日志 输出 调试',
});

add({
  type: 'control.end', title: '结束任务', category: '流程控制', icon: 'square',
  description: '立即结束当前任务流，并标记成功或失败。',
  execOutputs: [],
  props: [prop('status', '结束状态', 'select', 'success', { options: [
    { value: 'success', label: '成功' }, { value: 'failed', label: '失败' },
    { value: 'stopped', label: '停止' },
  ] })],
  keywords: 'end stop finish 结束 终止 完成',
  aiHint: '用于提前结束任务流，例如检测到异常画面时标记失败。',
});

add({
  type: 'control.reactor', title: '高速反应器', category: '流程控制', icon: 'zap',
  description: '高频战斗/实时反应主循环：单帧截屏后通过原生 scan 一次评估多条像素/色比/模板/表达式规则，按优先级与冷却时间触发按键、长按、组合键或点击。',
  longRunning: true,
  execOutputs: [exec('done', '完成'), exec('exit', '规则退出'), exec('failed', '失败')],
  dataOutputs: [
    pin('ticks', '帧数', 'number'),
    pin('fps', '平均帧率', 'number'),
    pin('last_rule', '最后命中规则', 'string'),
  ],
  props: [
    prop('hz', '目标帧率 (Hz)', 'number', 30, { min: 1, max: 120, step: 1 }),
    prop('maxDuration', '最大持续秒数', 'number', 0, { min: 0, max: 86400, step: 1, help: '0 表示不限时，直到退出表达式或 exit 规则触发' }),
    prop('exitExpr', '退出条件表达式', 'text', '', { placeholder: '如 hp_low || opt.stop_now（支持 vars / opt / scan）' }),
    prop('captureMode', '截图模式', 'select', 'inherit', { options: [
      { value: 'inherit', label: '跟随全局/流程设置' },
      { value: 'auto', label: '自动' },
      { value: 'fast_screen', label: '极速前台 (DXGI/DIB)' },
      { value: 'wgc', label: 'WGC 遮挡后台高帧率' },
      { value: 'wgc_hdr', label: 'WGC (HDR)' },
      { value: 'screencast', label: 'CDP Screencast 高频流' },
      { value: 'bitblt', label: 'BitBlt（高速）' },
      { value: 'printwindow', label: 'PrintWindow' },
      { value: 'screen', label: '屏幕区域' },
    ] }),
    prop('region', '限定截图区域', 'region', '', { placeholder: '留空截全客户区，格式 x,y,w,h' }),
    prop('rules', '反应规则列表', 'rules', [], { help: '按从上到下优先级评估，支持冷却与独占。为每条规则设置唯一 id，条件写在 when 中，模板用素材库原始文件名。' }),
  ],
  keywords: 'reactor combat fight fast fps 高速 战斗 自动战斗 反应器 高频 技能 闪避',
  doc: '适合需要 15-60Hz 实时响应的动作/格斗/弹幕/副本自动战斗场景。所有长按按键在退出或中止时都会自动释放。',
  aiHint: '高动态自动战斗首选节点。rules 数组每项含 {id, name, enabled, when:{kind, negate, ...}, action:{kind, ...}, cooldown_ms, exclusive}。',
});

