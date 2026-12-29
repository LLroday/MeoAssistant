'use strict';

const {
  CATEGORY_COLORS,
  CATEGORY_ORDER,
  DATATYPES,
  NODE_TYPES,
  registerCustomNode,
  unregisterCustomNode,
  listCustomNodes,
} = require('./_define');

require('./control');
require('./input');
require('./vision');
require('./data');
require('./ai');
require('./window');
require('./device');
require('./system');
require('./code');

const DEFAULT_PROP_HELP = {
  region: '客户区搜索/识别区域，格式 "x,y,w,h"（留空表示整个客户区，会自动按参考分辨率等比缩放）',
  verifyRegion: '动作后验证变化的区域，格式 "x,y,w,h"（留空表示整个客户区）',
  threshold: '匹配相似度阈值（0.0 ~ 1.0，常规图标建议 0.72 ~ 0.85；越低越宽容但易误报）',
  diffThreshold: '画面差异阈值（0.0 ~ 1.0，低于此值视为画面已静止稳定）',
  timeout: '最长等待超时秒数（单位：秒）',
  interval: '每次轮询/重试的间隔（单位：秒，如 0.3）',
  retryInterval: '每次重试前的等待间隔（单位：秒，如 0.6）',
  seconds: '暂停等待时长（单位：秒，如 0.5 表示 500ms）',
  after: '动作完成后的附加等待时间（单位：秒）',
  hold: '按住不放的持续时间（单位：秒，默认约 0.04 ~ 0.08）',
  duration: '鼠标移动或拖拽过程的总耗时（单位：秒，如 0.25）',
  tolerance: 'RGB 颜色容差（0 ~ 255，常规建议 20 ~ 35）',
  minRatio: '目标颜色像素占区域总像素的最小比例（0.0 ~ 1.0，如 0.03 表示 3%）',
  minCount: '最少命中的像素个数（0 表示不限）',
  scale: 'OCR 识别前的放大倍率（0=自动，推荐窄区域填 2 ~ 3 显著提升小字与数字准确率）',
  scales: '多尺度模板匹配倍率列表，逗号分隔，如 "0.9,1.0,1.1"（留空=自动适配参考分辨率）',
  preprocess: 'OCR 图像预处理：none(原图) / auto(自动增强) / binary(二值化) / invert(反色，适合暗底浅字)',
  grayscale: '开启后转为灰度匹配，对亮度变化和半透明特效更稳健',
  autoMask: '自动忽略模板背景杂色，仅匹配核心前景轮廓',
  asset: '素材库中的真实图片文件名。分享前逐图检查，含个人信息时请重新截取安全模板。模板与参考图共用内容时不可直接遮挡。',
  maskAsset: '可选透明/二值掩膜图文件名（白色区域参与匹配，黑色区域忽略）',
  color: '十六进制 RGB 颜色值，格式 "#RRGGBB"（如 #ffbe0a）',
  points: '多点像素校验，每行或分号分隔 "x,y,#RRGGBB,容差"（如 950,740,#520800,25）',
  mode: '匹配或执行模式（按当前节点下拉说明选择）',
  query: '要查找的关键词文字或正则表达式（如 确认|领取）',
  minScore: '最低置信度过滤（0.0 ~ 1.0，默认 0 不过滤）',
  caseSensitive: '是否区分英文大小写',
  pattern: '提取数值使用的正则表达式，默认 [\\d,]+',
  minValue: '合法数值下限（留空不限，用于过滤 OCR 误读）',
  maxValue: '合法数值上限（留空不限，用于过滤 OCR 误读）',
  button: '鼠标按键：left(左键) / right(右键) / middle(中键)',
  double: '开启后执行双击',
  jitterPx: '点击随机偏移半径(px)：-1=跟随流程拟人策略，0=精准像素不偏移，>0=自定义半径',
  focus: '动作前是否先激活目标窗口（本机前台穿透与子会话通常保持默认即可）',
  inputMode: '留空跟随流程。目标失效或通道不支持时停止派发。释放随按下时的通道和窗口。',
  key: '英文小写键名，如 space / enter / esc / tab / f1 / w / 1 / up',
  combo: '加号分隔组合快捷键，如 ctrl+a / alt+tab',
  text: '待输入文本，支持 {变量名} / {opt.key} / {param.key} 模板插值',
  times: '连续按键次数（默认 1）',
  amount: '滚轮格数（正数向上，负数向下）或变量累加增量',
  maxIterations: '循环最大次数上限（0 表示无限循环，建议设合理上限防死循环）',
  maxAttempts: '失败重试最大次数上限',
  hz: '反应器扫描频率（帧/秒，常规 15 ~ 30Hz）。cursor_state 查询来源桌面，CDP 仅支持 expectPointerLocked，导航后请重新采样。音频传感器先启动采集，声纹用 meo.audio.registerTemplate 注册，键名与 slot 不超过 128 字符。',
  maxDuration: '反应器最长运行秒数（0 表示不限，建议设置保护上限）',
  rules: 'JSON 数组格式的判定规则列表（支持 pixels / color_ratio / template / text）',
  flowId: '要调用的目标子流程 ID',
  executionMode: '子流程运行环境：inherit(跟随当前) / local(强制本机) / child_session(强制子会话)',
  title: '窗口标题关键词（支持部分匹配与 =param.window_title 表达式）',
  clientWidth: '目标窗口客户区宽度(px)；超出屏幕/子会话时自动等比安全收缩并激活虚拟坐标',
  clientHeight: '目标窗口客户区高度(px)',
  setAsTarget: '找到窗口后自动绑定为本流程后续操作的默认目标窗口',
  command: '要启动的程序路径、快捷方式 .lnk 或命令行（子会话模式下自动在子会话内拉起）',
  url: 'HTTP 请求地址（如 http://127.0.0.1:9000/api）',
  method: 'HTTP 请求方法：GET / POST / PUT / DELETE',
  name: '状态变量名或截图/文件名称',
  message: '日志或通知正文，支持 {变量名} / {opt.key} / {param.key} 插值',
  level: '级别：info / warn / error / debug',
  status: '任务结束状态：success / failed / stopped',
  prompt: '给 AI 模型的清晰中文判定或提问指令',
  attachScreenshot: '开启后自动附带当前窗口截图给多模态视觉模型查看',
  code: '异步 JS 代码体，按完整名称 search_sdk（区分 meo.Box 与 meo.box）。脚本在独立线程执行，超时终止，退出时释放所持按键和鼠标。干跑禁止直连设备，setInputMode 仅接受 foreground、background_msg、cdp 或空字符串。',
  x: '目标窗口客户区参考 X 坐标（像素，自动按参考分辨率等比缩放）',
  y: '目标窗口客户区参考 Y 坐标（像素，自动按参考分辨率等比缩放）',
  value: '常量值或初始值（支持 =opt.key / =param.key 表达式）',
  op: '运算或比较符（如 == / != / > / >= / < / <= / + / - / * / /）',
  verify: '动作后验证成功的方式（如 text_appear / text_disappear / image_appear / region_changed）',
  verifyValue: '验证目标值（文字关键词、素材名或变化阈值）',
  verifyMode: '文字验证匹配模式（contains / exact / regex）',
  checkBefore: '开启后在点击前先检查是否已满足预期，已满足则直接成功跳过点击',
  afterClickWait: '点击后首次检测验证条件前的等待时间（单位：秒）',
  afterDragWait: '拖拽后首次检测验证条件前的等待时间（单位：秒）',
  settleDelay: '验证通过后的额外稳定等待（单位：秒），防止动画未结束就进入下一步',
  waitFor: '等待出现（appear）还是等待消失（disappear）',
  maxResults: '最多返回的命中位置数量（默认 1，批量找图可调大）',
  feature: '匹配特征通道：color(彩色) / gradient(Sobel 边缘梯度，抗光照变化)',
  algorithm: '特征点算法：orb（速度快）或 akaze（抗尺度/形变更强）',
  minInliers: '单应性几何校验最少内点数（推荐 10 ~ 15，越高越防误报）',
  maxFeatures: '最大提取特征点数量（默认 500 ~ 1000）',
  modelPath: 'data/user-data/ 下的本地 .onnx 目标检测模型相对路径',
  confidence: '目标检测置信度阈值（0.0 ~ 1.0，常规建议 0.35 ~ 0.55）',
  iou: 'NMS 非极大值抑制重叠度阈值（0.0 ~ 1.0，默认 0.45）',
  imgSize: 'ONNX 模型输入边长（通常 640）',
  labels: '仅保留指定类别名称，逗号分隔（留空返回全部类别）',
  hsvSpace: 'HSV 标尺：opencv (H:0-179, S/V:0-255) 或 std (H:0-360, S/V:0-100)',
  hMin: '色相 H 下限（OpenCV 标尺 0~179）',
  sMin: '饱和度 S 下限（0~255）',
  sMax: '饱和度 S 上限（0~255）',
  vMin: '明度 V 下限（0~255）',
  vMax: '明度 V 上限（0~255）',
  minArea: '最小有效连通域像素面积（过滤噪点）',
  maxArea: '最大连通域面积（0 表示不限）',
  computeHeading: '开启后通过 PCA 主轴计算箭头/目标的朝向角度（度）',
  exitExpr: '满足该表达式时提前退出反应器循环（如 =vars.done == true）',
  captureMode: '截帧通道 auto / fast_screen / wgc / wgc_hdr / screencast / bitblt / printwindow / screen。WGC 支持遮挡，重复帧 source_frame.reused 不作新证据。',
  case1: '分支 1 匹配值（支持字符串、数字或 =表达式）',
  case2: '分支 2 匹配值',
  case3: '分支 3 匹配值',
  case4: '分支 4 匹配值',
  case5: '分支 5 匹配值',
  case6: '分支 6 匹配值',
  case7: '分支 7 匹配值',
  case8: '分支 8 匹配值',
  path: 'data/user-data/ 下的相对文件路径（支持 .json / .csv / .txt）',
  content: '默认写入内容（支持字符串或 JSON）',
  append: '开启后追加到文件末尾，关闭则覆盖写入',
  headers: 'JSON 对象格式的 HTTP 请求头（如 {"Authorization":"Bearer ..."}）',
  body: 'HTTP 请求体（字符串或 JSON）',
  maxBytes: '响应体最大读取字节数限制',
  cwd: '启动程序时的工作目录（留空默认程序所在目录）',
  wait: '开启后阻塞等待外部程序退出，关闭则异步拉起后立即继续',
  beep: '发出通知的同时播放系统提示音',
  anchor: '浮窗停靠屏幕角落（top-left / top-right / bottom-left / bottom-right）',
  ttlMs: '浮窗自动隐藏时间（毫秒，0 表示常驻直到显式隐藏或任务结束）',
  delaySeconds: '预约延迟执行的秒数（如 1800 表示 30 分钟后）',
  bufferSeconds: '在计算出的冷却时间基础上额外追加的安全缓冲秒数',
  minDelaySeconds: '最小保护延迟秒数，防止高频误触发',
  replaceExisting: '开启后若同一流程已有待执行预约，将自动覆盖旧预约避免重复排队',
  sidecarId: '在设置 → 本地服务 中注册的扩展服务 ID',
  action: '对 Sidecar 执行的操作：ensure / start / stop / status / health',
  goal: '期望 AI 自主操作达成的具体目标描述',
  maxSteps: 'AI 自主操作最大步数上限（防失控）',
  system: '可选系统提示词（设定 AI 角色与输出格式约束）',
  reason: '触发审查的原因说明（会展示在审查面板与 Agent 简报中）',
  template: '字符串格式化模板，支持 {0}/{1}/{2} 与 {变量名} 插值',
  all: '开启后替换全部匹配项，关闭仅替换首个匹配项',
  format: '时间格式（如 YYYY-MM-DD HH:mm:ss）',
  pretty: '开启后输出带缩进的易读 JSON',
  min: '随机数下限（包含）',
  max: '随机数上限（包含）',
  integer: '开启后只生成整数',
  minWidth: '窗口最小宽度校验（像素，0 表示不限）',
  minHeight: '窗口最小高度校验（像素，0 表示不限）',
  horizontal: '开启后执行横向滚轮滚动',
  steps: '平滑移动分步数（0=自动计算）',
  fullWindow: '开启后包含窗口标题栏与边框，关闭仅截取客户区',
  kind: '成果卡片分类标签（如 report / pin / record）',
  summary: '一句话成果摘要（展示在运行报告中心）',
  tags: '逗号分隔的检索标签',
};

for (const meta of Object.values(NODE_TYPES)) {
  if (!Array.isArray(meta.props)) continue;
  for (const p of meta.props) {
    if (meta.type === 'window.device' && p.id === 'target') p.help += '。用 probe_adb_target 或 get_engine_guide({topic:"devices"}) 核验多个显示屏。';
      if (meta.type === 'vision.ui_control') p.help = (p.help || '') + '。本机窗口先用 inspect_ui_controls 唯一定位，未命中或歧义不得使用坐标。';
      if (meta.type === 'vision.ui_control_action' && p.id === 'action') p.help = (p.help || '') + '。仅支持本机非 CDP 窗口，先用 inspect_ui_controls 确认控件属性。';
      if (meta.type === 'system.schedule_run') p.help = (p.help || '') + '。在调度中心预览未来 24 小时冲突。wait 只在受理前限时等候。';
      if (meta.type === 'vision.multi_check' && p.id === 'checks') p.help = (p.help || '') + '。compare_flow_offline 可用正负样本对照历史版本的静态分支。';
    if (meta.type === 'control.reactor' && p.id === 'rules') p.help = (p.help || '') + '。可从示教片段提取候选规则。先检查正负样本与动作回执，触发次数不代表目标已完成。';
    if (meta.type === 'data.emit_artifact' || meta.type === 'control.set_var') p.help = (p.help || '') + '。可在流程属性的成果验收中引用变量或产出类型，结果见运行报告。';
    if (['vision.multi_check', 'control.reactor'].includes(meta.type) && ['checks', 'rules'].includes(p.id)) {
      p.help = (p.help || '') + '。规则 id 需唯一，kind、模板和实际结果必须完整。roi_diff 按运行、目标、区域和步长隔离。请先用 test_vision_offline 评估静态规则。';
    }
    if (p.id === 'ocrProfile') p.help = (p.help || '') + '。用 get_ocr_status 确认检测模型与识别模型均可用。';
    if (!p.help && DEFAULT_PROP_HELP[p.id]) {
      p.help = DEFAULT_PROP_HELP[p.id];
    }
  }
}

function nodeTypes() {
  const order = Object.fromEntries(CATEGORY_ORDER.map((c, i) => [c, i]));
  return Object.values(NODE_TYPES)
    .filter((m) => !m.hidden)
    .sort((a, b) => (order[a.category] ?? 99) - (order[b.category] ?? 99) || a.title.localeCompare(b.title, 'zh-CN'));
}

function getMeta(typeId) {
  return NODE_TYPES[typeId] || null;
}

module.exports = {
  CATEGORY_COLORS,
  CATEGORY_ORDER,
  DATATYPES,
  NODE_TYPES,
  getMeta,
  nodeTypes,
  registerCustomNode,
  unregisterCustomNode,
  listCustomNodes,
};
