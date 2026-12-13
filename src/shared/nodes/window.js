'use strict';

const { add, exec, pin, prop } = require('./_define');

/* ───────────────────────── 窗口系统 ───────────────────────── */

add({
  type: 'window.focus', title: '激活窗口', category: '窗口系统', icon: 'app-window',
  description: '查找并切换到目标窗口（可按标题匹配），可选设为后续操作的目标窗口。',
  execOutputs: [exec('then', '成功'), exec('failed', '失败')],
  dataOutputs: [pin('hwnd', '窗口句柄', 'number'), pin('title', '窗口标题', 'string')],
  props: [
    prop('title', '窗口标题', 'text', '', { placeholder: '留空=任务流目标窗口；支持部分匹配' }),
    prop('minWidth', '最小宽度(px)', 'number', 0, { min: 0, max: 4000, step: 10 }),
    prop('minHeight', '最小高度(px)', 'number', 0, { min: 0, max: 4000, step: 10 }),
    prop('timeout', '查找超时(秒)', 'number', 5, { min: 0.1, max: 120, step: 0.5 }),
    prop('setAsTarget', '设为当前目标窗口', 'bool', true),
  ],
  keywords: 'window focus activate 窗口 激活 切换 前置',
  aiHint: '如果游戏窗口可能被浏览器挡住，流程开头放一个激活窗口节点。',
});

add({
  type: 'window.info', title: '窗口信息', category: '窗口系统', icon: 'monitor',
  description: '读取当前目标窗口的位置、尺寸和标题。',
  execInput: false,
  dataOutputs: [
    pin('hwnd', '窗口句柄', 'number'), pin('title', '标题', 'string'),
    pin('x', '窗口X', 'number'), pin('y', '窗口Y', 'number'),
    pin('width', '窗口宽', 'number'), pin('height', '窗口高', 'number'),
    pin('clientX', '客户区X', 'number'), pin('clientY', '客户区Y', 'number'),
    pin('clientWidth', '客户区宽', 'number'), pin('clientHeight', '客户区高', 'number'),
  ],
  keywords: 'window info rect 窗口 尺寸 位置 分辨率',
});

add({
  type: 'window.check', title: '检测窗口', category: '窗口系统', icon: 'app-window',
  description: '非阻塞检测窗口是否存在（可限制最小宽高、可选激活并规范化尺寸），走「找到」或「未找到」出口。',
  execOutputs: [exec('found', '找到'), exec('not_found', '未找到')],
  dataOutputs: [
    pin('hwnd', '句柄', 'number'), pin('title', '标题', 'string'),
    pin('width', '窗口宽', 'number'), pin('height', '窗口高', 'number'),
    pin('clientWidth', '客户区宽', 'number'), pin('clientHeight', '客户区高', 'number'),
  ],
  props: [
    prop('title', '窗口标题', 'text', '', { placeholder: '部分匹配；留空=当前前台窗口' }),
    prop('minWidth', '最小宽度', 'number', 0, { min: 0, max: 10000, step: 10 }),
    prop('minHeight', '最小高度', 'number', 0, { min: 0, max: 10000, step: 10 }),
    prop('focus', '找到后激活窗口', 'bool', false),
    prop('setAsTarget', '设为当前目标窗口', 'bool', true),
    prop('clientWidth', '调整客户区宽(0=不改)', 'number', 0, { min: 0, max: 10000, step: 1 }),
    prop('clientHeight', '调整客户区高(0=不改)', 'number', 0, { min: 0, max: 10000, step: 1 }),
  ],
  keywords: 'window check exists 非阻塞 检测 窗口 激活',
});

add({
  type: 'window.resize', title: '规范窗口尺寸', category: '窗口系统', icon: 'monitor',
  description: '将目标窗口客户区调整到固定像素尺寸（最大化会先还原），不启动外部 PowerShell。',
  execOutputs: [exec('then', '成功'), exec('failed', '失败')],
  dataOutputs: [
    pin('clientWidth', '客户区宽', 'number'), pin('clientHeight', '客户区高', 'number'),
    pin('resized', '已调整', 'boolean'),
  ],
  props: [
    prop('title', '窗口标题', 'text', '', { placeholder: '留空使用当前目标窗口' }),
    prop('clientWidth', '客户区宽度', 'number', 1812, { min: 100, max: 10000, step: 1 }),
    prop('clientHeight', '客户区高度', 'number', 1017, { min: 100, max: 10000, step: 1 }),
    prop('timeout', '查找超时(秒)', 'number', 5, { min: 0.1, max: 120, step: 0.5 }),
  ],
  keywords: 'window resize normalize 规范化 调整 窗口 尺寸 分辨率',
});

