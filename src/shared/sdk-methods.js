'use strict';

// One public member per entry. Keep signature, parameter order and defaults together.
const entries = [];
function group(category) {
  return (symbol, args, returns, summary, example) => {
    const name = 'meo.' + symbol;
    const params = Object.entries(args || {}).map(([name, [type, desc, fallback]]) => ({ name, type, desc, fallback }));
    const formals = params.map(p => p.name + (p.fallback === undefined ? '' : ' = ' + JSON.stringify(p.fallback)));
    const prefix = symbol === 'Box' ? 'new ' : returns.startsWith('Promise') ? 'await ' : '';
    const signature = prefix + name + (args === null ? '' : '(' + formals.join(', ') + ')');
    entries.push({ name, category, signature, summary, params, returns, example, tags: [symbol.split('.')[0]] });
  };
}
const opt = desc => ['object', desc, {}];
const key = ['string', '配置键名'];
const fallback = ['any', '两层配置均未定义时使用的值', null];
const variable = ['string', '运行时变量名'];
const region = ['string', '逻辑坐标 x,y,width,height。留空表示整帧', ''];
const slot = ['string', '状态槽名。留空清空全部相关槽', ''];
const duration = ['number', '保持时长，单位毫秒，最少 20', 300];
const button = ['string', '鼠标键 left、right 或 middle', 'left'];
const id = ['string', '已登记的服务 ID'];
const spec = { idOrSpec: ['string | object', '已登记的服务 ID 或服务配置'], overrides: ['object | null', '本次调用的覆盖项', null] };
const pathArg = ['string', '用户数据相对路径'];
const content = ['string | object', '文本或可序列化对象', ''];
const point = { x: ['number', '横坐标'], y: ['number', '纵坐标'] };
const line = { x1: ['number', '起点横坐标'], y1: ['number', '起点纵坐标'], x2: ['number', '终点横坐标'], y2: ['number', '终点纵坐标'] };
const points = ['number[][]', '按顺序排列的 [x, y] 坐标对'];
const profileKey = ['string', '标定记录键，默认使用项目或窗口名', ''];
const ok = 'Promise<{ ok: boolean }>';

const state = group('state_config');
state('runId', null, 'string', '当前运行标识，适合关联日志和成果。', 'meo.log(meo.runId);');
state('dryRun', null, 'boolean', '本次运行是否为预演。预演不发送真实输入、不直接打开设备。', 'if (meo.dryRun) meo.log("预演");');
state('getOpt', { key, fallback }, 'any', '读取运行策略，缺键时回退到流程参数。', 'const count = meo.getOpt("rounds", 1);');
state('getParam', { key, fallback }, 'any', '读取流程参数，缺键时回退到运行策略。', 'const title = meo.getParam("title", "");');
state('getVar', { name: variable, fallback: ['any', '变量不存在时使用的值', null] }, 'any', '读取当前运行变量。', 'const n = meo.getVar("count", 0);');
state('setVar', { name: variable, value: ['any', '新的变量值'] }, 'any', '更新运行变量并返回写入值。', 'meo.setVar("count", 0);');
state('addVar', { name: variable, delta: ['number', '可正可负的增量', 1] }, 'number', '按数值累加并返回更新后的值，缺省从 0 开始。', 'const n = meo.addVar("count");');

const input = group('input');
input('releaseAllKeys', {}, ok, '释放本脚本持有的键盘和鼠标按键，同时清理定时释放任务。', 'await meo.releaseAllKeys();');
input('mouseButton', { button, mode: ['string', 'tap 轻点、down 按下或 up 释放', 'tap'], opts: opt('可选 holdMs、x、y、inputMode') }, ok, '原地发送鼠标按键动作。按下后应显式释放，异常退出时由宿主兜底。', 'await meo.mouseButton("middle", "tap");');
input('holdMouse', { button, holdMs: duration }, 'Promise<{ ok, button?, holdMs? }>', '按下后安排定时释放，返回时可能仍按住。', 'await meo.holdMouse("left", 300);\nawait meo.sleep(0.35);');
input('setInputMode', { mode: ['string', 'foreground / background_msg / cdp，空字符串恢复流程默认值', ''] }, 'string', '切换运行输入模式并返回生效值。子会话将后台消息映射为会话内前台。错误名称会报错。', 'const mode = meo.setInputMode("background_msg");');
input('getInputMode', {}, 'string', '读取当前生效的输入模式。', 'meo.log(meo.getInputMode());');
input('setBgFallback', { enabled: ['boolean', '是否允许后台回退', false] }, 'boolean', '设置后台回退标志。子会话中此项保持关闭。', 'meo.setBgFallback(false);');
input('getBgFallback', {}, 'boolean', '读取后台回退标志。', 'const fallback = meo.getBgFallback();');

const fast = group('vision_fast');
fast('findColor', { color: ['string', '十六进制颜色 #RRGGBB'], region, tolerance: ['number', '颜色容差', 20] }, 'Promise<{ found, count, x, y }>', '在新帧中搜索颜色，先判断 found 再使用逻辑坐标。', 'const hit = await meo.findColor("#ff6600", "0,0,80,40", 12);');
fast('regionDiff', { capId1: ['number', '前帧 captureId'], capId2: ['number', '后帧 captureId'], region }, 'Promise<{ meanDiff: number }>', '比较两帧同一逻辑区域的平均差异。过期帧需要重新采样。', 'const a = await meo.capture(true), b = await meo.capture(true);\nif (a && b) meo.log(await meo.regionDiff(a.captureId, b.captureId, "0,0,80,40"));');
fast('cropBase64', { region, opts: opt('可选 fresh、format、quality、maxWidth') }, 'Promise<{ base64, format, mime, width, height, dataUrl }>', '裁剪截图并按指定格式编码，不写文件。', 'const img = await meo.cropBase64("0,0,80,40", { format: "png" });');
fast('vision.flashSpikeReset', { slot }, ok, '清空闪光突变传感器的历史状态。', 'await meo.vision.flashSpikeReset("panel");');
fast('vision.roiDiffReset', { slot }, ok, '清空当前运行的区域帧差基线，下一帧重新预热。', 'await meo.vision.roiDiffReset("panel");');
fast('box', { x: ['number | object | string', '横坐标、框对象或 x,y,w,h 字符串'], y: point.y, width: ['number', '宽度', 1], height: ['number', '高度', 1], opts: opt('confidence、name') }, 'Box', '用四个数值创建矩形，也可仅传一个现有框、检测结果或区域字符串。', 'const roi = meo.box("10,20,120,40");');
fast('Box', { ...point, width: ['number', '宽度', 1], height: ['number', '高度', 1], confidence: ['number', '置信度', 1], name: ['string', '标签', ''] }, 'Box', '矩形类，构造时使用 new。用 meo.box 可转换已有结果。', 'const roi = new meo.Box(10, 20, 120, 40, 0.9, "header");');

const ocr = group('vision_ocr');
ocr('readNumber', { region, patternOrOpts: ['string | object', '提取数字的正则表达式或含 pattern、scale、profile 的选项', '[\\d,]+'] }, 'Promise<number | null>', 'OCR 读取单个数值，无匹配时返回 null。', 'const value = await meo.readNumber("0,0,160,40", { scale: 2 });');
ocr('vision.ocrBatch', { regions: ['object', '区域名到逻辑坐标字符串的映射', {}], opts: opt('同 meo.ocrBatch 的选项') }, 'Promise<object>', 'meo.ocrBatch 的命名空间入口，按名称返回同帧多区域识别结果。', 'const fields = await meo.vision.ocrBatch({ label: "0,0,120,40" });');
const template = group('vision_template');
template('registerImage', { key: ['string', '图像缓存键'], opts: opt('指定 asset、image/base64、dataPath 或 path 之一') }, 'Promise<object>', '注册图像，供后续按 sourceKey 在图像内检索。', 'await meo.registerImage("panel", { asset: "panel.png" });');
template('computeAssetScaleForFrame', { assetMeta: ['object', '含 baseWidth 和 baseHeight 的素材元数据'], frameW: ['number', '当前帧宽'], frameH: ['number', '当前帧高'] }, 'number', '根据高度比估计模板缩放，范围 0.25 至 4，无有效尺寸返回 1。', 'const s = meo.computeAssetScaleForFrame({ baseWidth: 800, baseHeight: 600 }, 1600, 1200);');
template('vision.matchTemplates', { templates: ['Array<string | object>', '素材文件名或含 id、asset、maskAsset、threshold 的候选模板列表'], opts: opt('可选 region、ops 预处理链、applyOpsToTemplates、feature、threshold、scales、topK、earlyStopScore、fresh') }, 'Promise<{ ok, found, count, evaluated, best, matches, elapsedMs }>', '单帧单次 IPC 批量匹配最多 256 个候选模板并返回 Top-K，支持先对 ROI 执行声明式预处理管线，显著压缩多目标/多图标识别延迟。', 'const hit = await meo.vision.matchTemplates([{ id: "a", asset: "icon_a.png" }], { region: "0,0,120,120", threshold: 0.72, topK: 3 });');

const advanced = group('vision_advanced');
advanced('vision.runPipeline', { spec: ['object', '含 region、ops 预处理算子链（rgb_range/hsv_range/ring_mask/grayscale/threshold/adaptive_threshold/canny/morphology/invert/blur/scale/pad）与 head 输出头（mask_ratio/color_rects/profile_1d/match_template/match_best_template/ocr）的管线定义'], opts: opt('可选 fresh、captureId、sourceKey') }, 'Promise<object>', '在原生视觉内核中对单帧 ROI 执行可组合图像预处理与测量/识别管线，无需引擎硬编码即可适配任意环形仪表、暗底文字 OCR、颜色矩形与一维周期信号。', 'const res = await meo.vision.runPipeline({ region: "0,0,120,120", ops: [{ op: "ring_mask", innerRatio: 0.35, outerRatio: 0.48 }, { op: "hsv_range", hMin: 180, hMax: 240, sMin: 35, vMin: 50 }], head: { kind: "mask_ratio", minRatio: 0.1 } });');
advanced('vision.status', {}, 'Promise<object>', '查询视觉后端与降级信息。', 'meo.log(await meo.vision.status());');
advanced('vision.forwardProbeReset', { slot }, ok, '清空前向运动探针的历史帧。', 'await meo.vision.forwardProbeReset("motion");');
advanced('vision.estimateGroundHeight', { opts: opt('slot、reset、distance、hfov、captureId 或一对 prevImage/sourceImage') }, 'Promise<{ ok, hasPrev, valid, reason? }>', '利用帧间运动与已知移动距离估计高度，首帧或无效观测不可用于控制。', 'const h = await meo.vision.estimateGroundHeight({ slot: "height", distance: 1 });\nif (h.valid) meo.log(h);');
advanced('vision.verticalMotionProbe', { opts: opt('slot、reset、regions、scale、minResponse、stillPx') }, 'Promise<{ ok, hasPrev, valid, isStill, direction }>', '对连续帧做分区垂向运动检测，先检查 valid。', 'const m = await meo.vision.verticalMotionProbe({ slot: "vertical" });');
advanced('vision.createOutlierFilter', { opts: opt('数值范围、突变阈值及连续确认次数，见 meo.nav.createOutlierFilter') }, '{ update, reset, value, stats }', '过滤连续测量中的孤立异常值。每个时间序列应独立创建。', 'const f = meo.vision.createOutlierFilter();\nmeo.log(f.update(12));');

const rt = group('realtime_control');
rt('lastInputAgeMs', {}, 'Promise<{ ok, lastInputAgeMs, humanIdleMs, lastInjectedAgeMs?, humanActive }>', '查询系统最近物理输入距今毫秒数并自动过滤引擎自身注入的键鼠事件，供手动伴侣模式实现人工操作让权。', 'const idle = await meo.lastInputAgeMs();\nmeo.log(idle.humanIdleMs);');
rt('rt.runSentinelGroup', { config: ['object', '含 hz、captureMode、humanYieldMs、maxDurationSec 与 triggers[]（id/priority/intervalMs/cooldownMs/exclusive/preemptible/yieldToHuman/sensors/shouldTrigger/run）的哨兵组配置'] }, 'Promise<{ ok, name, reason, ticks, elapsedMs, triggers }>', '常驻哨兵并行触发器组：单帧广播总线供多触发器并发只读感知，按优先级仲裁唯一输入租约（支持高优安全抢占并自动释放冲突按键），内置人工输入让权守卫与独立热开关。', 'await meo.rt.runSentinelGroup({ hz: 10, maxDurationSec: 5, triggers: [{ id: "watch", priority: 50, shouldTrigger: () => false, run: async () => {} }] });');
rt('audio.status', {}, 'Promise<{ running, mode? }>', '读取音频采集状态。采集须先调用 meo.audio.start。', 'meo.log(await meo.audio.status());');
rt('audio.reset', { slot }, ok, '清空音频检测历史，不启动采集。', 'await meo.audio.reset("signal");');
rt('audio.rmsSpike', { opts: opt('slot、windowMs、minDelta、minSpikeRatio、warmupFrames') }, 'Promise<{ matched, rms }>', '在已启动的音频流中检测音量突变。', 'const spike = await meo.audio.rmsSpike({ slot: "signal", windowMs: 80 });');
rt('audio.bandEnergy', { opts: opt('slot、freqMinHz、freqMaxHz、minBandEnergy、minBandRatio') }, 'Promise<{ matched, bandEnergy }>', '在已启动的音频流中测量指定频段能量。', 'const band = await meo.audio.bandEnergy({ freqMinHz: 500, freqMaxHz: 2500 });');
rt('audio.templateMatch', { opts: opt('已注册的 templateKey，以及 windowMs、threshold、minRms') }, 'Promise<{ matched, score }>', '用 meo.audio.registerTemplate 登记的模板匹配当前音频窗口。', 'const sound = await meo.audio.templateMatch({ templateKey: "cue", threshold: 0.9 });');
rt('audio.setProcessMute', { muted: ['boolean', 'true 静音，false 取消静音', true], opts: opt('可选 pid、hwnd、volume（0~1）、autoRestore（默认 true，运行结束或急停自动恢复原静音状态）') }, 'Promise<{ ok, found, pid, muted, previousMuted, volume }>', '通过 WASAPI 静音或恢复目标窗口所属进程音量，默认登记父进程清理钩子在结束或急停时自动恢复。', 'await meo.audio.setProcessMute(true);');
rt('audio.getProcessMute', { opts: opt('可选 pid 或 hwnd，默认使用当前绑定目标窗口') }, 'Promise<{ ok, found, pid, muted, volume }>', '查询目标窗口所属进程当前的 WASAPI 音频静音状态与音量。', 'const st = await meo.audio.getProcessMute();\nmeo.log(st.muted);');

const data = group('data_files');
data('require', { modulePath: ['string', '相对于 user-data/scripts/ 的 .js 或 .json 模块路径（支持省略扩展名及模块内相对路径 ./ 或 ../）'] }, 'any', '在沙箱内同步加载项目共享脚本或配置模块（支持 CommonJS exports/module.exports、循环依赖与运行内缓存），严禁目录穿越或加载系统模块。', 'if (meo.getOpt("useModule", false)) { const mod = meo.require("common/helper"); meo.log(typeof mod); }');
data('readDataFile', { relPath: pathArg }, 'string | null', '读取 UTF-8 文本，文件不存在返回 null。JSON 文件需自行解析。', 'const raw = meo.readDataFile("records/daily.json");\nif (raw) meo.log(JSON.parse(raw));');
data('writeDataFile', { relPath: pathArg, content, opts: opt('append 为 true 时追加') }, '{ ok, path, bytes }', '写入 user-data，非字符串内容按 JSON 序列化。预演不会落盘。', 'meo.writeDataFile("records/daily.json", { count: 1 });');
data('appendDataFile', { relPath: pathArg, content }, '{ ok, path, bytes }', '在用户文件末尾追加，换行需显式传入。', 'meo.appendDataFile("records/events.txt", "done\\n");');
data('listDataFiles', { relDir: ['string', '用户数据子目录', ''] }, 'Array<{ name, path, isDir }>', '列出用户目录下一级文件与文件夹。', 'const files = meo.listDataFiles("records");');
data('deleteDataFile', { relPath: pathArg }, 'boolean', '删除指定的用户文件，缺失返回 false。预演仅模拟。', 'if (meo.getOpt("confirmDelete", false)) meo.deleteDataFile("records/preview.txt");');
data('setClipboard', { text: ['string', '剪贴板文本', ''] }, ok, '更新系统剪贴板。预演中跳过。', 'await meo.setClipboard("示例文本");');
data('getClipboard', {}, 'Promise<string>', '读取系统剪贴板文本，预演返回空串。', 'const text = await meo.getClipboard();');
data('httpSse', { url: ['string', 'SSE 端点'], onEvent: ['function', '收到 { event, data, json, index }，返回 false 停止'], opts: opt('headers、timeoutMs 默认 30000、maxEvents') }, 'Promise<{ ok, events, reason, status? }>', '通过 GET 订阅服务器发送事件，检查 reason 区分超时和主动结束。', 'const url = meo.getParam("eventUrl", "");\nif (url) await meo.httpSse(url, e => meo.log(e.event), { maxEvents: 1 });');

const feedback = group('ui_feedback');
feedback('hud', { message: ['string | object', '文字或含 title、lines、badge 的对象', ''], opts: opt('color、ttlMs、anchor') }, ok, '显示不抢焦点的状态浮窗。', 'await meo.hud({ title: "巡检", lines: ["第 3 项"] }, { ttlMs: 2000 });');
feedback('hudHide', {}, ok, '隐藏当前状态浮窗。', 'await meo.hudHide();');
feedback('notify', { titleOrMsg: ['string', '标题或独立消息', ''], bodyOrOpts: ['string | object', '消息正文，或含 title、level、beep、hud 的选项', {}], level: ['string', '传标题和正文时的日志级别', 'success'] }, ok, '记录并提交通知，预演只记录日志。返回值不代表远端已送达。', 'await meo.notify("巡检完成", "共处理 12 项", "success");');
feedback('beep', {}, ok, '播放系统提示音，接口不接收频率或时长。', 'await meo.beep();');
feedback('emitArtifact', { artifact: opt('kind、title、summary、data、tags') }, 'object', '把结构化成果附到本次运行记录。', 'meo.emitArtifact({ kind: "record", title: "计数", data: { n: 1 } });');
feedback('saveCapture', { name: ['string', '保存名称', ''], opts: opt('region、fresh、fullWindow') }, 'Promise<{ ok, name, path, url, dryRun? }>', '将现场截图保存到运行记录。预演不会写入。', 'const shot = await meo.saveCapture("summary", { region: "10,10,320,200" });');
feedback('debug.drawBoxes', { boxes: ['Box[] | object[]', '要标注的矩形集合', []], opts: opt('hwnd、color、points、ttlMs') }, ok, '短时显示调试标注层，预演跳过绘制。', 'await meo.debug.drawBoxes([meo.box(5, 5, 50, 20)], { ttlMs: 1500 });');
feedback('debug.clearOverlay', {}, ok, '清除调试标注层。', 'await meo.debug.clearOverlay();');

const service = group('sidecar');
service('sidecar.list', { project: ['string', '可选项目筛选', ''] }, 'object[]', '列出本地扩展服务。', 'const services = meo.sidecar.list();');
service('sidecar.status', { id }, 'object | null', '读取单个服务状态，不主动探测。', 'const status = meo.sidecar.status("worker");');
service('sidecar.health', spec, 'Promise<object>', '执行本地服务健康检查。干跑不发请求。', 'const health = await meo.sidecar.health("worker");');
service('sidecar.start', spec, 'Promise<object>', '启动本地服务。如需等待可用请调用 meo.sidecar.ensure。', 'const state = await meo.sidecar.start("worker");');
service('sidecar.stop', { id }, ok, '停止指定本地扩展服务。', 'await meo.sidecar.stop("worker");');
service('sidecar.logs', { id, limit: ['number', '最多返回的日志条数', 100] }, 'array', '读取指定服务的近期日志。', 'const logs = meo.sidecar.logs("worker", 10);');
service('sidecar.onRunEnd', { idOrSpec: ['string | object', '已登记的服务 ID 或服务配置'], endpointOrOpts: ['string | object | null', '相对路径（如 /release_all）、完整 HTTP URL 或 { path?, url?, method?, headers?, body?, timeoutMs? }；留空使用服务配置的 on_run_end_url', null] }, 'Promise<{ ok, registered, sidecarId, url, method, timeoutMs, dryRun? }>', '向父进程登记本地服务的运行结束与急停清理回调。任务正常结束、报错、超时或按停止热键中止脚本线程时，由父进程兜底可靠触发且每次运行仅触发一次。', 'await meo.sidecar.onRunEnd("worker", "/release_all");');

const session = group('window_session');
session('executionMode', null, '"local" | "child_session"', '当前脚本所处的执行会话，随临时会话切换而变化。', 'meo.log(meo.executionMode);');
session('session.current', {}, '"local" | "child_session"', '返回当前执行会话模式。', 'const mode = meo.session.current();');
session('session.isChildSession', {}, 'boolean', '检查当前是否在隔离的 Windows 子会话执行。', 'const child = meo.session.isChildSession();');
session('session.withMode', { targetMode: ['string', 'local 或 child_session'], fn: ['function', '在目标会话中执行的回调'] }, 'Promise<T>', '临时切换执行会话，结束后恢复上下文。与 meo.withSession 等价。', 'await meo.session.withMode("local", async () => meo.log(meo.executionMode));');
session('findWindow', { titleOrOpts: ['string | object', '标题或含 title、class_name、process_name、hwnd、exact_title 的条件', ''] }, 'Promise<{ hwnd, title, client_width, client_height, pid } | null>', '按标题或组合条件查找窗口，用对象指定目标可重新绑定。', 'const win = await meo.findWindow({ title: meo.param.window_title, exact_title: true });');
session('focusWindow', {}, 'Promise<boolean>', '激活绑定窗口。后台模式不切换焦点。', 'if (!await meo.focusWindow()) throw Error("窗口激活失败");');
session('resizeWindow', { w: ['number', '客户区宽度'], h: ['number', '客户区高度'] }, 'Promise<object>', '调整绑定窗口客户区尺寸并更新逻辑坐标基准。后台模式不激活窗口，CDP 页面不支持，目标失效时终止本次操作。', 'await meo.resizeWindow(1280, 720);');
session('window.ensureUnblocked', { pt: ['object | null', '可选逻辑检测点 { x, y }', null], opts: opt('dismissDialogs 默认开启、attempts 默认 3。若提供 hwnd，必须与绑定窗口一致') }, 'Promise<{ ok, unblocked, reason?, dryRun? }>', '检查并尝试解除系统窗口遮挡。会影响前台，CDP 页面不支持，预演无法证明无遮挡。', 'const state = await meo.window.ensureUnblocked({ x: 40, y: 40 }, { dismissDialogs: false });');
session('window.setKeepAwake', { enabled: ['boolean', '是否阻止自动休眠', true] }, ok, '切换本机运行期间的防休眠请求。', 'await meo.window.setKeepAwake(true);');
session('window.getCoordSpace', {}, '{ active, sx, sy, ox?, oy?, refW?, refH? }', '查询当前基准尺寸到实际帧的缩放与偏移。', 'meo.log(meo.window.getCoordSpace());');
session('window.toScreen', point, 'Promise<{ x, y, clientX, clientY, windowX, windowY, clientWidth, clientHeight, rx, ry, hwnd, dryRun? }>', '将逻辑/客户区坐标按当前窗口最新位置与虚拟坐标空间换算为物理屏幕坐标及客户区归一化比例 rx/ry，适合对接本地扩展服务或外部定位。', 'const pt = await meo.window.toScreen(100, 200);\nmeo.log(pt.x + "," + pt.y);');
session('device.createBackend', { kind: ['string', require('./input-contract').deviceBackends.join(' / '), 'auto'], opts: opt('按后端传 hwnd、images、adbPath、cdpPort 等。child_session 需要嵌入方提供 bridge') }, '{ kind, capture, input?, release }', '直接使用设备后端。干跑和离线环境禁止此入口，必须在 finally 释放。优先使用绑定目标的 meo.capture 和输入接口。', 'if (!meo.dryRun) { const d = meo.device.createBackend("mock"); try { meo.log(d.kind); } finally { await d.release(); } }');
session('device.probeBackends', { opts: opt('adbPath、cdpHost、cdpPort，默认连接本机 9222 端口') }, 'Promise<{ win32, mock, adb, browser }>', '探测 ADB 和浏览器端点是否可用。干跑与离线环境禁止探测。', 'if (!meo.dryRun) meo.log(await meo.device.probeBackends());');

const flow = group('timing_control');
flow('cancelSchedule', { flowId: ['string', '流程 ID 或 sched_ 开头的调度 ID，留空为当前流程', ''] }, 'boolean', '取消匹配的定时运行。预演不改变调度，返回 false。', 'if (meo.getOpt("cancelPending", false)) meo.cancelSchedule();');
flow('ui.clickUntilChanged', { ...point, opts: opt('verify 回调或 verifyRegion，maxTries、after 秒数、minDiff') }, 'Promise<{ ok, attempts, diff? }>', '点击后通过回调或区域帧差确认变化，次数有上限。', 'const status = await meo.ui.clickUntilChanged(120, 80, { verifyRegion: "30,20,100,40", maxTries: 2 });');
flow('ui.reachState', { targetId: ['string', '期望到达的状态标识'], opts: opt('必填 isTarget(frame) 回调，另可传 routes、onIdle、maxTicks') }, 'Promise<{ ok, reached, value, ticks }>', '通过状态机路由，只有目标态证据匹配时 reached 才成立。', 'const r = await meo.ui.reachState("ready", { isTarget: async () => (await meo.findText("就绪")).found, maxTicks: 2 });');
flow('ui.controlAction', { opts: opt('必填 action（invoke/select_item/set_value/list_items）及控件选择器 automationId/name/controlType/className，可选 index、value、matchIndex、includeChildDialogs') }, 'Promise<{ ok, found, action, method?, items?, selectedIndex?, selectedValue? }>', '通过原生 UI Automation 与 Win32 ComboBox 接口对本机桌面窗口控件执行点击、读取列表、选中选项或写入文本，兼容 #32770 模态子对话框。', 'const list = await meo.ui.controlAction({ action: "list_items", controlType: "ComboBox", includeChildDialogs: true });');
flow('solver.optimizePolyomino', { opts: opt('必填 grid、pieces 和 evaluate(placements, unplaced)，可用 maxEvaluations 限制评估次数') }, '{ ok, score, placements, unplaced, evaluations }', '求解二维网格中多个形状的摆放。', 'const plan = meo.solver.optimizePolyomino({ grid: { width: 3, height: 2 }, pieces: [{ w: 2, h: 1 }], evaluate: placed => placed.length, maxEvaluations: 20 });');
flow('solver.beamSearch', { opts: opt('initialState、expand、score、maxDepth、beamWidth') }, '{ ok, bestState, bestScore, evaluations }', '束搜索保留评分领先的候选状态。', 'const plan = meo.solver.beamSearch({ initialState: 1, expand: n => [n + 1, n + 2], score: n => n, maxDepth: 3 });');
flow('solver.anneal', { opts: opt('initialState、neighbor、score、iterations') }, '{ ok, bestState, bestScore, evaluations }', '使用模拟退火在邻近状态中寻找高分方案。', 'const plan = meo.solver.anneal({ initialState: 0, neighbor: n => n + 1, score: n => -Math.abs(n - 8), iterations: 12 });');
flow('solver.rankCandidates', { opts: opt('candidates、evaluate(item, index)，可选 budget、reserve、maxSlots、ownedItems') }, '{ ok, best, ranked, selected, remainingBudget }', '按评分、预算及槽位约束选择候选项。', 'const plan = meo.solver.rankCandidates({ candidates: [{ value: 5, cost: 1 }], evaluate: c => c.value, budget: 3 });');

const nav = group('nav_3d');
nav('nav.dist2d', line, 'number', '计算两点间的欧氏距离。', 'const d = meo.nav.dist2d(0, 0, 3, 4);');
nav('nav.bearingDeg', line, 'number', '计算从起点指向终点的方位角，正上为 0°，顺时针增加。', 'const deg = meo.nav.bearingDeg(0, 0, 100, 0);');
nav('nav.angleDiffDeg', { currentDeg: ['number', '当前方向角'], targetDeg: ['number', '目标方向角'] }, 'number', '最短有符号角差，范围 (-180, 180]，正值表示顺时针。', 'const turn = meo.nav.angleDiffDeg(350, 10);');
nav('nav.smoothRoutePoints', { rawPoints: points, opts: opt('maxSegmentPx、preserveObjects') }, 'array', '平滑航点并细分过长的线段，支持保留对象航点属性。', 'const pts = meo.nav.smoothRoutePoints([[0,0],[60,20],[150,10]], { maxSegmentPx: 30 });');
nav('nav.findLookaheadTarget', { points, ...point, currentIdx: ['number', '当前航点下标，从 0 开始'], lookaheadDist: ['number', '前视距离'] }, '{ index, x, y, distToEnd }', '沿航路求解前视目标与终点距离。', 'const aim = meo.nav.findLookaheadTarget([[0,0],[100,0]], 10, 0, 0, 20);');
nav('nav.projectTarget', { opts: opt('playerX、playerY、headingDeg、offsetDeg、distPx，或由 screenX 和视场角换算偏角') }, '{ x, y, bearingDeg, offsetDeg, distPx }', '把方向和距离投影到平面坐标。', 'const pt = meo.nav.projectTarget({ playerX: 10, playerY: 20, headingDeg: 90, offsetDeg: 0, distPx: 30 });');
nav('nav.createSpatialDeduplicator', { opts: opt('minRadiusPx 为空间去重距离') }, '{ add, isDuplicate, findNearest, list, clear }', '按空间距离去重并查询最近记录。', 'const index = meo.nav.createSpatialDeduplicator({ minRadiusPx: 20 });\nindex.add({ x: 10, y: 15 });');
nav('nav.createCoverageLedger', { targets: ['object[]', '含 id、x、y 的目标列表', []], opts: opt('radius、positionError、minDwellSec、maxGapSec') }, '{ observe, interrupt, getSummary, getUncovered, toArtifact }', '记录实际观测位置和停留时长，区分确认覆盖和估计覆盖。', 'const ledger = meo.nav.createCoverageLedger([{ id: "a", x: 0, y: 10 }]);');
nav('nav.createRecoveryPlanner', { opts: opt('maxTrail、minTrailSpacingPx、tabooRadiusPx、maxDetoursPerWaypoint') }, '{ recordPose, markBlocked, getRetreatTarget, chooseLateralDetour, reset }', '维护位置轨迹和暂时禁区，供回退及绕行决策使用。', 'const planner = meo.nav.createRecoveryPlanner({ maxTrail: 32 });');
const zones = ['object[]', '圆形或多边形禁区', []];
nav('nav.createNoGoField', { rawZones: zones }, '{ contains, segmentCrosses, isEdgeAllowed, zones }', '构造可复用的点和线段禁区检测器。', 'const field = meo.nav.createNoGoField([{ type: "circle", x: 30, y: 10, radius: 5 }]);');
nav('nav.optimizeRoute', { points, avoidZones: zones, opts: opt('stepPx、twoOpt') }, '{ points, detoursAdded, shiftedWaypoints }', '根据禁区调整航点及绕行线段。', 'const path = meo.nav.optimizeRoute([[0,0],[100,0]], []);');
nav('nav.analyzeOdometryShift', { prevGrid: ['number[][]', '前一张二维灰度网格'], currGrid: ['number[][]', '同尺寸当前网格'], opts: opt('maxShiftCells、minCorr、minShiftCells') }, '{ valid, headingDeg, shiftCells, corr, stalled }', '通过归一化互相关估计网格位移，至少 7 行 7 列。先判断 valid。', 'const before = meo.getVar("before"), after = meo.getVar("after");\nif (before && after) meo.log(meo.nav.analyzeOdometryShift(before, after));');
nav('nav.resetGuideOdometry', { slot: ['string | null', '指定槽名，留空清除全部', null] }, 'void', '重置引导路径里程计的上一帧缓存。', 'meo.nav.resetGuideOdometry("route");');
nav('nav.probeYawProfile', { opts: opt('必填 getHeading() 实测朝向回调，可选 testDx、samples、forwardKey') }, 'Promise<{ ok, pxPerDeg?, headingModel?, reason? }>', '通过真实相对位移和朝向测量标定转向。需先核对目标和测量信号。', 'async function measure(getHeading) { return meo.nav.probeYawProfile({ getHeading, samples: 2 }); }');
nav('nav.loadYawProfile', { key: profileKey }, 'object | null', '从用户数据读取已保存的转向标定，无有效值返回 null。', 'const profile = meo.nav.loadYawProfile("view");');
nav('nav.saveYawProfile', { key: profileKey, data: opt('使用实测 pxPerDeg，可含 headingModel、samples、bodyLagTauMs') }, 'object | null', '保存有效标定值，pxPerDeg 须大于 0.2 且不超过 200。', 'const measured = meo.getVar("yawMeasurement");\nif (measured?.ok) meo.nav.saveYawProfile("view", measured);');

module.exports = { entries };
