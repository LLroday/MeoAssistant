'use strict';

const { add, exec, pin, prop } = require('./_define');

/* ───────────────────────── AI 智能 ───────────────────────── */

add({
  type: 'ai.judge', title: 'AI 画面审查', category: 'AI 智能', icon: 'bot',
  description: '把当前画面和审查要求发给 AI，由 AI 判断是否正常，从「通过」或「不通过」出口继续。适合每刷 N 次检查是否卡住。',
  execOutputs: [exec('pass', '通过'), exec('fail', '不通过')],
  dataInputs: [pin('context', '补充信息', 'string', '')],
  dataOutputs: [pin('reason', 'AI 理由', 'string'), pin('passed', '通过结果', 'boolean'), pin('raw', 'AI 原文', 'string')],
  props: [
    prop('prompt', '审查要求', 'textarea',
      '判断当前游戏画面是否正常：没有卡死、报错、掉线弹窗，战斗/副本流程正在正常进行。',
      { placeholder: '例如：判断是否已经进入副本，画面中是否出现主界面' }),
    prop('attachScreenshot', '附带截图', 'bool', true),
    prop('providerId', 'AI 配置', 'provider', '', { help: '留空使用默认 AI 配置' }),
  ],
  keywords: 'ai vision judge 审查 判断 截图 检查 卡死',
  doc: '需要先在设置里配置 AI 模型。支持视觉的模型会直接看图判断；若模型不支持视觉或未附带截图，也可结合文本/OCR 判断。',
  aiHint: '放在循环里做周期性巡检（例如每 10 次副本调用一次）。不通过出口可以接恢复/重启流程。',
});

add({
  type: 'ai.ask', title: 'AI 提问', category: 'AI 智能', icon: 'sparkles',
  description: '向 AI 发送文本（可选当前截图）并获取回答，作为数据供其他节点使用。',
  execInput: false,
  dataInputs: [pin('context', '上下文', 'string', '')],
  dataOutputs: [pin('text', '回答', 'string'), pin('error', '错误', 'string')],
  props: [
    prop('prompt', '问题', 'textarea', '描述当前画面中的游戏状态。'),
    prop('system', '系统提示词', 'textarea', '', { placeholder: '可选，定义 AI 的角色' }),
    prop('attachScreenshot', '附带截图', 'bool', false, { help: '开启时会把当前窗口截图一起发送给视觉模型' }),
    prop('providerId', 'AI 配置', 'provider', '', { help: '留空使用默认 AI 配置' }),
  ],
  keywords: 'ai ask llm 提问 识别 分析',
  aiHint: '适合需要 AI 读画面/读文本后做判断的场景，回答可接 string.contains 或 branch。',
});

add({
  type: 'ai.execute', title: 'AI 自主操作', category: 'AI 智能', icon: 'brain-circuit',
  description: '给 AI 一个目标，AI 根据截图逐步决定点击/按键/等待，直到完成或达到最大步数。',
  execOutputs: [exec('success', '成功'), exec('failed', '失败')],
  dataInputs: [pin('goal', '目标', 'string', '')],
  dataOutputs: [pin('summary', '结果说明', 'string'), pin('steps', '步数', 'number'), pin('history', '操作历史', 'json')],
  props: [
    prop('goal', '目标', 'textarea', '领取并完成当前可见的任务。', { placeholder: '例如：打开背包，使用第一个回血药' }),
    prop('maxSteps', '最大步数', 'number', 5, { min: 1, max: 20, step: 1 }),
    prop('interval', '每步间隔(秒)', 'number', 0.8, { min: 0.2, max: 10, step: 0.1 }),
    prop('focus', '执行前激活窗口', 'bool', true),
    prop('providerId', 'AI 配置', 'provider', '', { help: '留空使用默认 AI 配置' }),
  ],
  keywords: 'ai agent act 自主 操作 视觉 大模型',
  doc: 'AI 自主操作较慢且会消耗较多 token，建议用于处理不确定的小任务，复杂固定流程请用常规节点。',
  aiHint: '适合低确定性步骤；不要用它替代固定点击流程。设置合理 maxSteps（3-8）。',
});

add({
  type: 'ai.request_review', title: 'AI 请求审查', category: 'AI 智能', icon: 'shield-alert',
  description: '在流程异常或自愈分支中主动呼叫 AI 监督审查当前画面与运行轨迹，根据 AI 决策分流到继续 / 重试 / 中止。',
  longRunning: true,
  execOutputs: [
    exec('continue', '继续'),
    exec('retry', '重试'),
    exec('abort', '中止'),
    exec('failed', '失败'),
  ],
  dataOutputs: [
    pin('diagnosis', '诊断结论', 'string'),
    pin('decision', '决策', 'string'),
    pin('review_id', '审查ID', 'string'),
  ],
  props: [
    prop('reason', '审查原因说明', 'textarea', '流程触发自愈检查，请诊断当前画面并决定后续动作', { placeholder: '支持 {变量名} / {opt.配置项}' }),
    prop('timeout', '超时(秒)', 'number', 180, { min: 15, max: 600, step: 5 }),
  ],
  keywords: 'ai review supervisor diagnose 审查 诊断 监督 自愈 修复',
  aiHint: '适合放在自愈中枢熔断前，让 AI 结合截图与日志诊断故障并提出修改建议。',
});

