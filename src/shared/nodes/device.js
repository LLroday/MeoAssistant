'use strict';

const { add, exec, pin, prop } = require('./_define');
const { params } = require('../device-action');
const { adbOptionsSchema } = require('../adb-contract');

const labels = { inspect: '核对目标', scan: '同帧检测', click: '点击', drag: '滑动', key: '按键', text: '文本' };
add({
  type: 'window.device', title: 'Android 设备操作', category: '窗口系统', icon: 'monitor',
  description: '本机通过 ADB 绑定用户、任务及采集屏和输入屏。写操作需要上游来源，失败立即停止。',
  execOutputs: [exec('then', '完成')],
  dataInputs: [pin('expected', '已核对来源', 'json', null, '写操作必须连接前序核对或检测节点的 source。')],
  dataOutputs: [pin('source', '设备来源', 'json'), pin('results', '检测结果', 'json'), pin('receipt', '回执与计时', 'json')],
  props: [
    prop('target', '目标配置', 'json', '{}', {
      help: '必填 serial、packageName、userId。可用字段 ' + Object.keys(adbOptionsSchema.properties).join('、') +
        '。physicalId 使用十进制字符串。transport 默认 cli，可选 server。frameSource=adapter 须指定同项目 adapterId',
    }),
    prop('action', '操作', 'select', 'inspect', {
      options: Object.keys(params).map(value => ({ value, label: labels[value] })),
      help: '先核对目标或检测，写操作只投递一次。检查实际结果后再继续。预演不连接设备。检测回执的 timing 为分段计时，import_backend 为 binary、base64（兼容降级）或 null。',
    }),
    prop('args', '操作参数', 'json', '{}', {
      help: 'inspect 留空对象。scan 传 { "checks": [...] }，使用有唯一 id 的静态视觉规则。其余使用设备原生像素。' +
        Object.entries(params).slice(2).map(([action, keys]) => action + ' 用 ' + keys.join('、')).join('。') +
        '。滑动 50–60000 ms，按键用整数或 KEYCODE_ 名称，文本仅支持可打印 ASCII 且不得含 %s。',
    }),
  ],
  keywords: 'device ADB Android 多屏 设备 用户 模拟器 物理屏 逻辑屏 触控 采集',
  aiHint: '传入设备原始坐标。读与写之间用 source 连 expected，不能将投递回执当成应用完成。高频操作可复用 meo.device.createBackend。',
});
