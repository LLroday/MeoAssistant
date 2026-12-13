'use strict';

const { add, exec, pin, prop } = require('./_define');

/* ───────────────────────── 代码与扩展 ───────────────────────── */

const DEFAULT_CODE = [
  '// MeoScript 代码块：可使用 async/await 与 meo.* SDK',
  '// 输入引脚：inputs.a / inputs.b / inputs.c；配置项：meo.opt；变量：meo.vars',
  'meo.log(`当前输入 a=${inputs.a ?? ""}`);',
  'return { result: inputs.a ?? null };',
].join('\n');

add({
  type: 'code.script', title: 'JS 代码块', category: '代码与扩展', icon: 'code-2',
  description: '在受控沙箱中执行自定义异步 JavaScript 代码，可直接调用 meo.* 视觉/键鼠/子流程/变量/配置项 API。返回布尔值可自动走「真/假」分支。',
  longRunning: true,
  execOutputs: [
    exec('then', '完成'),
    exec('true', '真'),
    exec('false', '假'),
    exec('failed', '失败'),
  ],
  dataInputs: [
    pin('a', '输入 A', 'any', null),
    pin('b', '输入 B', 'any', null),
    pin('c', '输入 C', 'any', null),
  ],
  dataOutputs: [
    pin('result', '返回值', 'any'),
    pin('data', '数据对象', 'json'),
  ],
  props: [
    prop('code', 'JavaScript 代码 (async)', 'code', DEFAULT_CODE, {
      help: '支持 await meo.click / key / scan / ocr / readNumber / runSubflow / opt / vars',
    }),
    prop('timeout', '超时(秒)', 'number', 30, { min: 1, max: 3600, step: 1 }),
  ],
  keywords: 'code script js javascript 代码 脚本 自定义 逻辑',
  aiHint: '适合局部复杂计算、网格坐标推算、动态 JSON 处理或自定义闭环逻辑。返回 true/false 走 true/false 出口，或返回 {port, outputs}。',
});

add({
  type: 'code.expr_node', title: 'JS 数据计算', category: '代码与扩展', icon: 'braces',
  description: '纯数据计算节点（无需执行线）：用 JavaScript 根据输入 A/B/C、meo.vars、meo.opt 计算并 return 结果。',
  execInput: false,
  dataInputs: [
    pin('a', 'A', 'any', null),
    pin('b', 'B', 'any', null),
    pin('c', 'C', 'any', null),
  ],
  dataOutputs: [pin('result', '结果', 'any')],
  props: [
    prop('code', '计算代码 (return 结果)', 'code', '// 可使用 inputs.a, inputs.b, inputs.c, meo.vars, meo.opt\nreturn (Number(inputs.a) || 0) + (Number(inputs.b) || 0);'),
  ],
  keywords: 'code calc formula compute js 数据 计算 公式',
  aiHint: '用于复杂数据变换、数组过滤、正则提取等单行表达式不够用的场景。',
});
