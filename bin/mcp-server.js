#!/usr/bin/env node
'use strict';

const { checkConnectionArg, createToolTransport } = require('./runtime-connection');
const readline = require('node:readline');
const { TOOL_SCHEMAS } = require('../src/backend/tools');
const {
  ENGINE_GUIDE_SECTIONS,
  SDK_CATEGORIES,
  SDK_CATALOG,
  FLOW_RECIPES,
} = require('../src/shared/sdk-registry');
const pkg = require('../package.json');

function parseArgs(argv) {
  let api = process.env.MEO_ASSISTANT_API || '';
  let token = process.env.MEO_API_TOKEN || '';
  let dataDir = process.env.MEO_ASSISTANT_DATA || '';
  for (let i = 0; i < argv.length; i += 1) {
    checkConnectionArg(argv[i], argv[i + 1]);
    if (argv[i] === '--api' && argv[i + 1]) {
      api = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--token' && argv[i + 1]) {
      token = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--data-dir' && argv[i + 1]) {
      dataDir = argv[i + 1];
      i += 1;
    }
  }
  return { api, token, dataDir };
}

let send;

function writeJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function resultReply(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function errorReply(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function postTool(name, args) {
  try {
    send ||= createToolTransport(parseArgs(process.argv.slice(2)));
    // Only preview accepts the desktop's larger request limit.
    const preview = name === 'preview_bundle';
    // Older desktop versions ignore the route and actively focus the target.
    const needsBackgroundProbe = ['explore_action', 'probe_action_effect'].includes(name)
      && (args?.activate !== undefined || args?.mode !== undefined
        || [args?.input_mode, args?.inputMode].some(value => value !== undefined && value !== 'foreground'));
    const resp = await send(
      preview ? '/api/bundles/preview' : '/api/tools/execute',
      JSON.stringify(preview ? {bundle: args?.bundle} : { name, args: args || {} }),
      AbortSignal.timeout(180000),
      needsBackgroundProbe ? 'background_click_probe' : '',
    );
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false, error: `后端返回 HTTP ${resp.status}: ${text.slice(0, 500)}` };
    }
    try { return JSON.parse(text); }
    catch { return { ok: false, error: '后端返回格式异常，请核对实例和操作记录。' }; }
  } catch (e) {
    return { ok: false, error: `妙妙助手后端请求失败，${e.message || e}` };
  }
}

const MCP_RESOURCES = [
  {
    uri: 'meo://guide/devices',
    name: '设备绑定、后台采集及输入回执',
    description: 'ADB 多屏来源、渲染适配器、同帧检测与释放方式。',
    mimeType: 'text/markdown',
  },
  {
    uri: 'meo://guide/overview',
    name: '妙妙助手引擎核心开发指南',
    description: '必读：5步标准建流闭环、三层数据模型、本机前台穿透 vs Windows 子会话、跨分辨率虚拟坐标空间与视觉成本分级。',
    mimeType: 'text/markdown',
  },
  {
    uri: 'meo://sdk/catalog',
    name: 'MeoScript meo.* 完整 SDK 接口手册',
    description: '按完整名称逐条列出 meo.* 方法与属性，包括大小写不同的 Box 和 box。含函数签名、参数类型、默认值、返回值与避坑提示（含子会话协同、卡条/网格识别、双金字塔定位、3D 导航）。',
    mimeType: 'application/json',
  },
  {
    uri: 'meo://recipes/index',
    name: '经典任务流配方库（Blueprint + MeoScript）',
    description: FLOW_RECIPES.length + ' 套通用任务流模板，支持状态机、闭环重试、实时反应、跨会话协同等。',
    mimeType: 'application/json',
  },
];

const MCP_PROMPTS = [
  {
    name: 'build-from-vague-goal',
    description: '模糊需求从零建流与一条龙自动任务编排向导：引导 Agent 侦察环境 → 最小化澄清 → 实机探索/采样/切图 → 逐模块建流与盯屏验收 → 编排 AutoTask。',
    arguments: [
      { name: 'goal', description: '用户的模糊自然语言需求（如：帮我弄一个某应用每日一条龙自动任务）', required: true },
      { name: 'project', description: '可选：所属项目 ID 或名称', required: false },
      { name: 'execution_mode', description: '可选：child_session（推荐）或 local', required: false },
    ],
  },
  {
    name: 'create-robust-flow',
    description: '标准流程创建向导：引导 Agent 从探测现场、查询配方/SDK 到构建、防呆校验并输出总结。',
    arguments: [
      { name: 'goal', description: '用户想要自动化的目标任务描述', required: true },
      { name: 'window_title', description: '目标窗口标题（可选）', required: false },
    ],
  },
  {
    name: 'debug-failing-flow',
    description: '任务流排障向导：引导 Agent 拉取运行报告、分析失败节点/日志并通过 apply_ops 原子修复。',
    arguments: [
      { name: 'flow_id', description: '出问题的任务流 ID', required: true },
    ],
  },
  {
    name: 'live-debug-flow',
    description: '实机盯屏审查与自愈闭环向导：支持 full（全面四维验收：需求契约对齐+实机跑通+性能提速+健壮性）/ unblock（极速修通）/ speed（专项提速）。',
    arguments: [
      { name: 'flow_id', description: '要实机盯屏审查的任务流 ID', required: true },
      { name: 'review_mode', description: '审查模式：full（默认四维验收）/ unblock（极速修通）/ speed（专项提速）', required: false },
      { name: 'execution_mode', description: '运行环境：child_session（推荐真后台）或 local', required: false },
      { name: 'max_rounds', description: '最大修复复测轮次（默认 5）', required: false },
    ],
  },
  {
    name: 'build-realtime-flow',
    description: '高动态实时任务流（动作/竞速/QTE/高频监控）构建向导：机制求真 → 多模态信号盘点（视觉+音频+光标+时序）→ 因果探针与音画示教离线标定 → 基线采集 → 多轨并行构建 → A/B 对标与诚实成熟度报告。',
    arguments: [
      { name: 'goal', description: '高动态实时自动化目标描述', required: true },
      { name: 'project', description: '可选：所属项目 ID', required: false },
      { name: 'window_title', description: '可选：目标窗口标题', required: false },
    ],
  },
  {
    name: 'adapt-for-child-session',
    description: '子会话真后台与跨分辨率适配向导：检查并补充 reference_width/height、supports_child_session 与跨会话协同。',
    arguments: [
      { name: 'flow_id', description: '要适配的任务流 ID', required: true },
    ],
  },
];

function readResourceContent(uri) {
  if (uri === 'meo://guide/devices') {
    const section = ENGINE_GUIDE_SECTIONS.find(s => s.id === 'devices');
    return { uri, mimeType: 'text/markdown', text: section.content };
  }
  if (uri === 'meo://guide/overview') {
    const md = ENGINE_GUIDE_SECTIONS.map((s) => `## ${s.title}\n${s.summary}\n\n${s.content}`).join('\n\n---\n\n');
    return { uri, mimeType: 'text/markdown', text: `# 妙妙助手（Meo Assistant）闭源引擎开发指南\n\n${md}` };
  }
  if (uri === 'meo://sdk/catalog') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify({ categories: SDK_CATEGORIES, items: SDK_CATALOG }, null, 2),
    };
  }
  if (uri === 'meo://recipes/index') {
    return {
      uri,
      mimeType: 'application/json',
      text: JSON.stringify(FLOW_RECIPES, null, 2),
    };
  }
  return null;
}

function buildPromptMessages(name, args = {}) {
  if (name === 'build-from-vague-goal') {
    const goal = args.goal || '自动化任务一条龙';
    const project = args.project || '';
    const mode = args.execution_mode || 'child_session';
    return {
      description: '从零应对模糊需求的自主探索、采样建流与一条龙编排闭环',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `用户提出了模糊需求：「${goal}」${project ? `（项目：${project}）` : ''}。严禁凭空猜测假坐标，请按以下 4 阶段完成交付：`,
              '1. 【环境侦察】先调用 get_engine_guide({ topic: "fuzzy_discovery" })、list_projects、list_flows、list_project_knowledge({ project_id, summary_only: true })（必要时用 search_project_knowledge / get_project_knowledge 精读相关条目）与 list_windows，摸清已有模块、项目机制与目标窗口状态。',
              `2. 【最小化澄清】针对尚未明确的模块清单、策略红线、速度偏好与定时计划，用 3~5 个带推荐默认项的简洁问题向用户确认，确认后拆分为「启动就绪 + N 个独立模块 + 1 个自动任务队列（默认 ${mode}）」。`,
              '3. 【逐模块探索 → 采样 → 建流 → 实机验收】每建 1 个模块：',
              `   a. 使用 explore_action({ window_title, execution_mode: "${mode}", action: "capture|click|key|drag|scroll", include_ocr: true }) 实机点开菜单/设置/键位页摸清真实界面与机制；`,
              '   b. 使用 inspect_screen_region 实测按钮 RGB/HSV 色比与真实 OCR 文本，涉及多规则/棋盘网格阈值时务必先调用 evaluate_scan_on_capture 对已有截图（capture_name / file_path / ui_graph_ref）离线批量跑全量正负样本分布后再上实机；必要时用 save_asset_from_capture 无损切图入素材库；涉及未知按键/动作响应时用 probe_action_effect 1 秒因果实测；高频或强音效场景优先考虑 start_demo_recording(record_audio=true) + analyze_demo_triggers + evaluate_sensors_on_demo 音画双模态离线标定；',
              '   c. 使用 build_flow / create_script_flow 建流（写入 reference_width/height 与 flow.spec），并把证实的机制用 upsert_project_knowledge({ verification, evidence, supersedes }) 沉淀；',
              '   d. 立即用 start_live_debug → run_flow → watch_run 实机盯屏修通验收本模块，交付时诚实区分已实证部分与启发式假设，再做下一个模块。',
              '4. 【编排一条龙自动任务】所有模块验收通过后，调用 create_auto_task 将各模块编排成顺序自动任务队列并配置重试、定时、checkpoint 和收尾动作。run_auto_task({task_id,dry_run:true,wait:true}) 仅预演收尾，核对 record.status 后再按授权实跑。',
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'create-robust-flow') {
    return {
      description: '标准健壮任务流创建流程',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请为以下目标创建一个高健壮性的妙妙助手任务流：${args.goal || '（请先向用户确认目标）'}`,
              args.window_title ? `目标窗口标题：${args.window_title}` : '请先调用 list_windows 确认目标窗口。',
              '请严格按以下闭环执行：',
              '1. 若不熟悉最新接口，先调用 get_engine_guide（含 evidence_and_iteration / realtime_control）/ list_recipes / search_sdk，以及 list_project_knowledge({ project_id, summary_only: true }) / search_project_knowledge（区分 verified_* 已证实知识、hypothesis 待核实假设与 locked 用户锁定条目），严禁凭记忆编造 meo.* 方法名或目标应用机制。',
              '2. 动手前先核实最可靠的采样信号（静态视觉 / 局部时序差分 roi_diff / 光标锁定态 cursor_state / 进程独占音频 WASAPI / 音画融合），不确定按键效果时用 probe_action_effect 实测；优先用 build_flow（蓝图）或 create_script_flow（MeoScript 脚本）一次性创建，严格区分 options / params / variables 三层数据。',
              '3. 务必配置 target.reference_width / reference_height（如 1920×1080）与 supports_child_session=true，以兼容任意分辨率与 Windows 子会话真后台运行。',
              '4. 完成后必须调用 validate_flow，根据返回错误与纠错建议修完所有 errors 并消除高风险 warnings；汇报时如实说明已实证能力、剩余启发式假设及可优化空间。',
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'debug-failing-flow') {
    return {
      description: '任务流失败排查与原子修复',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请排查任务流 ${args.flow_id || ''} 的失败原因：`,
              '1. 调用 get_flow、get_run_report、list_reviews 获取流程结构、最近失败日志与现场截图。',
              '2. 必要时调用 search_sdk / list_node_types 核实正确参数与返回值。',
              '3. 使用 apply_ops 或 update_flow_script 原子修复（自动保留快照），然后调用 validate_flow 验证零 error。',
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'live-debug-flow') {
    const fid = args.flow_id || '';
    const mode = args.execution_mode || 'child_session';
    const rMode = ['full', 'unblock', 'speed'].includes(args.review_mode) ? args.review_mode : 'full';
    const maxR = Number(args.max_rounds) || 5;
    return {
      description: '实机盯屏审查与自愈闭环（需求契约对齐 → 实机盯屏看图 → 性能画像提速 → 四维验收）',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请对任务流 ${fid} 执行「实机盯屏审查与自愈闭环」（模式：${rMode}，严禁只做静态审查）：`,
              `1. 先调用 get_flow({ flow_id: "${fid}" }) 与 search_project_knowledge({ project_id, linked_flow: "${fid}" }) / list_project_knowledge({ project_id, summary_only: true }) 检查需求契约 flow.spec 及该项目已知的目标应用/环境机制；若 mode!="unblock" 且缺失 flow.spec，先与用户确认核心策略/红线/速度目标并用 set_flow_spec 持久化。`,
              `2. 调用 start_live_debug({ flow_id: "${fid}", review_mode: "${rMode}", execution_mode: "${mode}", max_rounds: ${maxR}, stall_seconds: 20 }) 创建调试会话并留存基线快照。`,
              `3. 进入实机闭环（最多 ${maxR} 轮）：`,
              `   a. 调用 run_flow({ flow_id: "${fid}", execution_mode: "${mode}" }) 启动实机运行；`,
              '   b. 连续调用 watch_run({ run_id, timeout_sec: 25, stall_seconds: 20, pause_on_issue: true, include_screenshot: true }) 全程盯屏（附带 perf_summary 耗时热点）；',
              '   c. 若同一奇怪物理/交互现象连续 2 轮未破局，主动向用户询问目标应用是否存在特殊机制；一旦确认新规律，立即调 upsert_project_knowledge 沉淀进项目知识库！',
              '   d. 若卡死/报错/策略偏离或耗时明显超标（可调 get_run_perf 查看详细耗时剖析），用 apply_ops / update_flow_script 原子修复并 validate_flow，stop_run 后调 record_debug_round(category="bugfix|strategy_alignment|speed_opt|robustness") 并立刻重跑复测；',
              '   e. 验收通过后，调用 record_debug_round(outcome="verified") 与 complete_live_debug(status="verified", final_run_id=run_id, dimension_results=..., criteria_checks=...) 回写四维结论与提速对比！',
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'build-realtime-flow') {
    const goal = args.goal || '高频实时自动化任务流';
    const project = args.project || '';
    const winTitle = args.window_title || '';
    return {
      description: '高动态实时任务流证据驱动构建与多模态标定闭环',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请为高动态实时目标「${goal}」${project ? `（项目：${project}）` : ''}${winTitle ? `（窗口：${winTitle}）` : ''}构建并迭代任务流，严格遵循以下 6 步证据驱动闭环：`,
              '1. 【查证与去假设】先调 get_engine_guide({ topic: "evidence_and_iteration" })、get_engine_guide({ topic: "realtime_control" })、list_project_knowledge 与 list_baseline_benchmarks；绝不把 hypothesis 条目当作已证实机制直接写死。',
              '2. 【多模态信号盘点】先审视最干净的高信噪比信号源：视觉（bar_fill/radial_fill/hsv_blobs/flash_spike）、局部时序差分（roi_diff）、光标/PointerLock 态（cursor_state）、WASAPI 进程独占音频（audio_rms_spike/audio_band_energy/audio_template_match）以及音画时间窗融合（fusions）。',
              '3. 【机制求真与因果探针】先用 explore_action 读取应用内设置/键位/帮助页，再对每个候选动作键调用 probe_action_effect 实测真实画面/状态响应，直接淘汰空转死键；把核实结果用 upsert_project_knowledge({ verification, evidence, supersedes }) 沉淀。',
              '4. 【基线采集与音画示教标定】若有应用自带自动模式或可录 30~60s 真人操作，先用 save_baseline_benchmark 固化基线；用 start_demo_recording(record_audio=true) → stop_demo_recording 录下音画+键鼠示教，跑 analyze_demo_triggers 自动挖掘 Top-K 视觉 ROI 与音频飙升频段，并用 evaluate_sensors_on_demo 离线对比纯视觉/纯音频/音画融合的 Precision/Recall。',
              '5. 【多轨并行与可审计实现】用 meo.rt.createController 拆清 action / movement / camera 多轨并行（camera 轨用非阻塞微步 move_relative，高优打断设 interruptTracks: "all"）；启用 meo.audio.start 时务必在 try/finally 中调用 meo.audio.stop()。声纹模板需先注册，有效键名 1–128 字符，最多 128 项、128 KiB。为规则标注 confidence("verified"|"heuristic") 与 verifyEffect，最后 validate_flow 零 error。动作回执与条件排轴见 search_sdk("meo.rt.createController")。',
              '6. 【A/B 对标与诚实成熟度交付】实测后调用 compare_run_with_baseline 对比基线；交付时明确汇报已实证部分、仍属 heuristic 的部分、ruleEfficacy 有效率（点出低效/空转规则）以及后续最关键的 2~3 个迭代方向。',
            ].join('\n'),
          },
        },
      ],
    };
  }
  if (name === 'adapt-for-child-session') {
    return {
      description: '任务流子会话真后台与跨分辨率适配',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `请将任务流 ${args.flow_id || ''} 适配为支持 Windows 子会话真后台与跨分辨率缩放：`,
              '1. 调用 get_flow 检查 reference_width/height、supports_child_session 和实际输入通道。需要本机后台时参考 get_recipe({id:"background_click_once"})，核实窗口、回执和预期效果。禁止切换通道补点。',
              '2. 调用 get_child_session_status 查看当前子会话环境，必要时调用 get_recipe({ id: "cross_session_coop" }) 参考跨会话写法。',
              '3. 通过 update_flow / update_flow_settings 补全参考分辨率并将输入通道切回推荐前台穿透（子会话内自动隔离运行），最后 validate_flow 验收。',
            ].join('\n'),
          },
        },
      ],
    };
  }
  return null;
}

const MCP_INSTRUCTIONS = [
  '【本机后台点击】探针默认前台。需要后台时仅对可撤销操作使用 explore_action 或 probe_action_effect，明确传 action="click"、execution_mode="local"、input_mode="background_msg"、activate=false、hwnd、x、y。先看 get_recipe({id:"background_click_once"})。脚本用 meo.click(x,y,{mode:"background_msg",activate:false})，蓝图 input.click 的通道是 inputMode。posted 仅表示入队，核对实际子窗口、焦点与光标，另验目标状态。效果不明禁止重发。',
  'Android 多屏设备先用 probe_adb_target 只读核验。参见 get_engine_guide({topic:"devices"})、window.device 及 meo.device.createBackend。用 get_ai_status 的 readiness.adb 查看分段耗时及图像导入降级。回执未知时不得补发。',
  '妙妙助手（Meo Assistant）通用 Windows 桌面自动化引擎与本机 Agent 协作工作台。',
  '先查 get_handoff_context、get_engine_guide、search_sdk、list_recipes、get_recipe 和 list_node_types。task_lifecycle 含示教、验收、补跑、实时策略和调度。generate_flow_from_demo 先预览，run_auto_task 用 plan_only:true，核实 get_run_report.acceptance 后再结案。回归使用 compare_flow_offline，图谱适配用 adapt_ui_graph 的 preview，升级先 preview_bundle，控件用 inspect_ui_controls，表格用 table_batch。',
  '分享先用 review_bundle_export 逐图检查，默认不带路线。核实图片和遮挡范围再用 export_bundle 保存到本机。导入大包可用 preview_bundle。',
  '【标准创建闭环】优先用 build_flow 一次性创建蓝图、create_script_flow 创建 MeoScript 脚本、apply_ops 原子修改；每次修改后务必调用 validate_flow，它会检查未知 meo.* API 拼写、错误节点属性、缺失参考分辨率与循环护栏，并返回精确纠错建议。',
  '【现代运行模式】默认本机前台穿透（input_mode="foreground" + occlusion_policy="penetrate_msg"）；真后台无感挂机使用 Windows 子会话（supports_child_session=true、execution_mode="child_session"），脚本内支持 meo.withSession("local"|"child_session", fn) 单流程双窗口跨会话协同。',
  '【跨分辨率必做】使用像素坐标时，务必在 build_flow / create_script_flow / update_flow 中填写 reference_width 与 reference_height（如 1920, 1080），引擎会自动激活双向虚拟坐标空间兼容子会话低分辨率窗口。',
  '【三层数据模型】options(=opt.key)仅放启动前高频策略(0-5项)；params(=param.key)放窗口名/OCR关键词/区域坐标/阈值超时等校准常量；variables(=vars.name)放运行期状态变量。',
  '【实机盯屏自愈闭环】当用户要求“实机调试/盯屏审查/一直修到跑通”时，禁止只做静态阅读，更禁止只看纯文本日志盲跑！应先隔离验收底层 2D 导航/进本底座再叠上层业务；调用 start_live_debug → run_flow → watch_run(include_screenshot=true) 亲眼看图，15~20 秒未进入预期画面立刻止损修复，严禁盲等超时或用无脑 else{按ESC} 兜底！',
  '【模糊需求自主探索建流】面对“帮我弄一个 XX 一条龙自动任务”等无前置流程的模糊需求时，严禁盲猜坐标！请先调 get_engine_guide({ topic: "fuzzy_discovery" })，再按「环境侦察 → 3~5 题澄清拆模块 → explore_action 实机探索 + inspect_screen_region 实测采样 + evaluate_scan_on_capture 离线批量校验阈值/网格矩阵 + save_asset_from_capture 无损切图 → 逐模块建流(含 flow.spec)并 start_live_debug 盯屏验收 → create_auto_task 编排一条龙」闭环交付。',
  '离线评测使用 test_vision_offline，仅提交启用且 id 唯一的静态视觉条件，核对 checks_requested、checks_evaluated 和 evaluated_ids。网格需 grid.assertions（tag 加 matched_count 或 min_matches/max_matches）。invalid_samples、缺少参考图或检测模型降级都不能作为放行依据，先检查 get_ai_status 和 get_ocr_status。eval_flow_snippet 用 flow_id 和 capture_name 回放，meo.findImage 使用 list_assets 的原始文件名。roi_diff 需要连续帧，同名槽在当前运行内有效。',
  '窗口采集先查 get_ai_status 的 readiness.capture。meo.capture 和 meo.scan 返回 requested_backend、effective_backend、fallback_reason、hdr_to_sdr 及 source_frame。WGC 窗口截图可能回退 PrintWindow，WGC 扫描失败即报错。多帧确认须同一 session、更新的 seq、reused=false，timestamp_ms 为系统相对毫秒时间。',
  '【目录同步】sync_catalog 只支持明确项目。先展示差异，确认后携带 preview_id 和 confirm=true。',
  '【并发编辑】用 get_flow 读取 revision，作为 expected_revision 传给 apply_ops、update_flow、validate_flow 或 run_flow。版本冲突须重新读取并核对变更。',
  '【来源守卫】fast_screen 默认核验本机或来源子会话前景。CDP 请用 list_cdp_targets 绑定目标，按页面及主帧标识校验，导航后重新采样。不得以缺信号代替通过。',
  '【证据驱动与多模态采样（拒绝闭门造车）】面对复杂/高动态应用机制时，严禁仅凭单张静态截图臆造键位或判定逻辑！请先调 list_project_knowledge({ project_id, summary_only: true }) / search_project_knowledge（区分 verified_*、hypothesis 与 locked 用户锁定条目，禁止静默覆盖已锁定知识）与 get_engine_guide({ topic: "evidence_and_iteration" })；主动评估视觉、WASAPI 进程独占音频（meo.audio.*）、光标锁定态（cursor_state）、时序差分（roi_diff）与跨模态融合（fusions）；用 probe_action_effect 实测按键因果，用 start_demo_recording(record_audio=true) + analyze_demo_triggers + evaluate_sensors_on_demo 离线标定音画传感器，用 save_baseline_benchmark / compare_run_with_baseline 对标客观基线。允许先交付可运行 v1 样本，但必须诚实区分已实证规则与 heuristic 假设并汇报规则有效率（ruleEfficacy / maturity），切勿把未验证样板夸大为可靠成品。',
  '【本机协作】处理推送任务时调用 list_agent_tasks / get_agent_task(task_id, include_images=true)；审查完毕调 submit_review_result，一般任务调 complete_agent_task。',
  '【声明式 UI 界面路由图谱（GAP-108 人机协同）】支持自由创建/多项目绑定图谱（list_ui_graphs / create_ui_graph / update_ui_graph / delete_ui_graph）；用户跟手录图（F6/F7）后，Agent 可调 get_ui_graph(include_images=true) 看图、delete_ui_screen(screen_ids) 批量删废帧、merge_ui_screens 合并重复页、inspect_screen_region(ui_graph_ref) 离线直采已录参考图的 RGB/OCR 特征、save_ui_screen_ref 补录参考图、最后用 validate_ui_graph(run_offline_eval=true) 混淆矩阵零冲突体检与 test_ui_route 验收。',
].join(' ');

async function handleMessage(msg) {
  const method = msg.method;
  const id = msg.id;
  const params = msg.params || {};

  if (method === 'initialize') {
    return resultReply(id, {
      protocolVersion: params.protocolVersion || '2024-11-05',
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: { name: 'meo-assistant', version: pkg.version || '1.1.0' },
      instructions: MCP_INSTRUCTIONS,
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') {
    return null;
  }
  if (method === 'ping') {
    return resultReply(id, {});
  }
  if (method === 'tools/list') {
    return resultReply(id, {
      tools: TOOL_SCHEMAS.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        inputSchema: t.function.parameters,
      })),
    });
  }
  if (method === 'tools/call') {
    const name = String(params.name || '');
    const args = params.arguments || {};
    const result = await postTool(name, args);
    let image = null;
    let multiImages = null;
    if (result && typeof result === 'object' && result.image_base64) {
      image = result.image_base64;
      delete result.image_base64;
    }
    if (result && typeof result === 'object' && Array.isArray(result._images)) {
      multiImages = result._images;
      delete result._images;
    }
    const content = [{ type: 'text', text: JSON.stringify(result) }];
    if (image) {
      content.push({
        type: 'image',
        data: image,
        mimeType: result.mime || 'image/jpeg',
      });
    }
    if (multiImages && multiImages.length) {
      for (const img of multiImages) {
        if (!img || !img.data) continue;
        if (img.label || img.caption) {
          content.push({ type: 'text', text: `[图片] ${img.label || img.caption}` });
        }
        content.push({
          type: 'image',
          data: img.data,
          mimeType: img.mime || img.mimeType || 'image/png',
        });
      }
    }
    return resultReply(id, {
      content,
      isError: !result || !result.ok,
    });
  }
  if (method === 'resources/list') {
    return resultReply(id, { resources: MCP_RESOURCES });
  }
  if (method === 'resources/read') {
    const item = readResourceContent(String(params.uri || ''));
    if (!item) return errorReply(id, -32602, `Unknown resource URI: ${params.uri}`);
    return resultReply(id, { contents: [item] });
  }
  if (method === 'prompts/list') {
    return resultReply(id, { prompts: MCP_PROMPTS });
  }
  if (method === 'prompts/get') {
    const p = buildPromptMessages(String(params.name || ''), params.arguments || {});
    if (!p) return errorReply(id, -32602, `Unknown prompt: ${params.name}`);
    return resultReply(id, p);
  }
  if (id === undefined || id === null) return null;
  return errorReply(id, -32601, `Unknown method: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  Promise.resolve()
    .then(() => handleMessage(msg))
    .then((resp) => {
      if (resp !== null && resp !== undefined) writeJson(resp);
    })
    .catch((e) => {
      process.stderr.write(`[meo-assistant-mcp] error: ${e.message || e}\n`);
      if (msg.id !== undefined && msg.id !== null) {
        writeJson(errorReply(msg.id, -32603, `${e.name || 'Error'}: ${e.message}`));
      }
    });
});
