'use strict';

/**
 * Single Source of Truth for MeoAssistant Engine Self-Describing Documentation:
 * - Engine Architecture Guides (for closed-source users & MCP Agents)
 * - Full meo.* SDK Reference Catalog (params, defaults, returns, examples, gotchas)
 * - Runtime Symbol Registry & Fuzzy Hallucination Suggester (used by static validator)
 * - Production Generic Flow Recipes (Blueprint + MeoScript starter templates)
 *
 * Strictly generic — zero game-specific leaks.
 */

const ENGINE_GUIDE_SECTIONS = [
  {
    id: 'quickstart',
    title: '快速上手与标准创建闭环（Agent / 用户必读）',
    summary: '推荐的标准 5 步工作流，避免凭空编造坐标、素材或 API。',
    content: [
      '1. 【探测现场】优先调用 list_windows 确认目标窗口标题与客户区尺寸；必要时调用 capture_screenshot({ include_image: true }) 看清界面，或先调用 list_agent_tasks / get_agent_task / list_collections 读取用户已收集的坐标、取色与 OCR 样本。',
      '2. 【选择配方与编排模式】',
      '   - 示教草稿、成果验收、整队预演和补跑请先查 get_engine_guide({topic:"task_lifecycle"})。',
      '   - 多人或多窗口协作请将 get_flow 的 revision 作为 expected_revision 传入 apply_ops、update_flow、validate_flow、run_flow。版本冲突时请重新核对流程。',
      '   - 常规页面导航、多态状态机、高频视觉反应 → 优先可视化蓝图（build_flow 一次性创建，apply_ops 原子修改）。',
      '   - 复杂网格/卡条扫描、动态排程、3D 航路导航、复杂算法与跨会话协同 → 优先 MeoScript 脚本（create_script_flow / update_flow_script），并可用 runSubflow 与蓝图互调。',
      '   - search_sdk 支持完整名称直查，例如 meo.window.ensureUnblocked。名称区分大小写，meo.Box 是类，meo.box 是工厂。干跑禁止直连设备，预演结果不能作为实操证据。',
      '   - 动笔前建议先调 list_recipes / get_recipe 获取标准样板，或用 search_sdk 查清精确函数名与参数，严禁凭记忆编造 meo.* 方法名。',
      '3. 【严格分层配置】options(=opt.key) 仅放启动前高频确认策略（0-5项，运行台醒目显示）；params(=param.key) 放窗口名/OCR关键词/坐标区域/阈值超时等校准常量（运行台折叠）；variables(=vars.name) 放运行期状态计数。',
      '4. 【配置分辨率与子会话】写死像素坐标时，务必同时设置 target.reference_width 与 target.reference_height（如 1920×1080），引擎在任意子会话小分辨率下会自动完成透明双向虚拟坐标缩放；默认 supports_child_session=true。',
      '5. 【校验与收尾】每次修改后务必调用 validate_flow，彻底清零 errors 并处理高价值 warnings；切勿在用户未明确要求时调用 run_flow（可用 dry_run=true 验证逻辑）。',
    ].join('\n'),
  },
  {
    id: 'task_lifecycle',
    title: '示教、目标验收和补跑',
    summary: '将示教转为草稿，区分执行和目标结果，按最新只读计划确认每一项。',
    content: [
      '通过 get_demo_recording、analyze_demo_triggers 和 evaluate_sensors_on_demo 选取有证据的事件。generate_flow_from_demo({demo_id,steps:[{event_idx,sensor}]}) 默认预览。验证后 save:true 另存未实测草稿，先 validate_flow。零帧和缺失信号不得当作有效反例。',
      '先在 practice_v1 离线练习。get_demo_recording({demo_id,frame_indices:[0]}) 取图核实。用 frame_labels:[{frame_idx:0,label:"negative"}] 标记正例 positive、反例 negative、未知 unknown。评测可指定 sensor_id，生成时每步独立标注且不迁移到验证片段。',
      '用 set_flow_spec 的 acceptance_rules 配置验收。例如 [{id:"ready",label:"回读已完成",type:"variable",variable:"done",op:"eq",value:true}]。artifact 用 kind、min_count，manual 由人核实。get_run_report 的 acceptance.status 区分 passed、failed、pending、unchecked。无证据不可宣称成功。',
      'run_auto_task({task_id,plan_only:true}) 仅查看计划，dry_run 是执行模拟。实跑中断后重新获取 plan_id，确认逐项结果再提交 resume_plan_id 和 decisions:[{item_id,action:"retry"}]。只在确认可以重做时选 retry，已完成用 skip，不明则暂停。补跑不重复收尾。',
      'test_ui_route 默认干跑。实机必须显式 dry_run:false 并指定 window_title 和 execution_mode。子会话不可用时停止。',
      'compare_flow_offline({flow_id,baseline_ts,node_id,samples:[{run_id,expected_match:false}]}) 用同帧对照可识别的静态蓝图分支。脚本、时序、动作效果和无样本场景仍未知，模板使用当前素材。脚本编辑器「实时策略」默认观察，检查 realtime_policy 回执后再决定是否实跑。',
      'adapt_ui_graph({project,graph_id,mode:"preview",targets:[{screen_id,ref_id}],dx,dy}) 检查同尺寸新图与已知偏移。确认影响范围和正负样本后按原参数附 preview_token 改为 apply。history 列还原点，restore 使用 restore_id。',
      'list_auto_tasks({include_schedule:true}) 只读查看未来 24 小时冲突。按需设置 conflict_policy 为 fail、skip 或 wait，wait_limit_sec 限制等待。时长估算不构成预约保证。',
      'preview_bundle({bundle}) 隔离列出变更。用户确认后 apply_bundle({preview_id,confirm:true})。get_bundle_rollback 查看最近导入，undo_bundle({rollback_id,confirm:true}) 仅在用户确认且后续无新修改时使用。',
      '导出前 validate_flow({flow_id,for_share:true}) 检查脚本。review_bundle_export 选择 project_id、flow_id 或 auto_task_id，默认不含路线，用 image_sha256 查看单张图。人工复核每个摘要后，export_bundle 提交相同范围和 image_reviews:[{sha256,approved:true,rects:[]}]、confirm:true。rects 为归一化的左上右下矩形数组，仅独立参考图可遮挡。遮挡后逐图离线对照，新增漏判或串判即拒绝。导入体检按已选分支和实际窗口提示启动路径，路线队列与自定义文件可择一配置。',
      '本机原生控件先用 inspect_ui_controls({hwnd}) 读取，再用 vision.ui_control 按 automationId 或 name 及可选 controlType 精确匹配。验证 found、matchCount 后再连接 x/y。子会话和 CDP 不支持。',
      'table_batch({action:"preview",flow_id,format:"csv",content,key_column,mapping}) 先检查唯一行标识和参数名到列名的映射。按相同输入附 preview_id 改用 create 创建手动队列。用 task_id 调 export_results 或 export_failed。未知和待验收项先核实。不要分享含敏感行的表格队列。',
      '外部客户端先在设置页自检本机 MCP。get_handoff_context({flow_id}) 查看实例标识、目标、限制、对应修订的通过记录和待核实项。使用 get_run_report 核对原始证据，流程修订相同仍需核实现场与参数。',
    ].join('\n'),
  },
  {
    id: 'devices',
    title: 'Android 设备绑定、同帧检测和后台触控',
    summary: '按设备、安卓用户和应用核对任务、活动与屏幕。可选已开启的本机 ADB 服务以及同项目渲染服务。',
    content: [
      '先用 probe_adb_target({transport:"server"}) 列出本机已运行的 ADB 服务中的设备，再附 serial、packageName 和整数 userId 只读核实。CLI 默认使用 PATH 中的 adb，server 仅连接本机 5037，不会自动换通道。离线和干跑禁止探测。多屏有歧义时停止。',
      '用 window.device 节点或 const d=meo.device.createBackend("adb", opts)。必填 serial、packageName、userId。所有字段 ' + Object.keys(require('./adb-contract').adbOptionsSchema.properties).join('、') + '。activity 为完整类名或 .短名，taskId、displayId 为整数，physicalId 必须为十进制字符串。仅 CLI 可用 adbPath。timeoutMs 默认 15000，范围 100–60000。',
      '本机运行，使用设备原始像素。先 await d.inspect()，再 await d.scan([{id:"a",kind:"pixels",points:"10,10,#ffffff,12"}]) 做同帧静态检测，支持 meo.scan 的静态规则和项目模板。await d.capture() 返回的每个 captureId 须用 await d.release(captureId) 释放。await d.status() 查看 effective_backend、capture_backend、import_backend、readiness、source、timing、receipt。图像导入按原生进程协商，binary 直传，旧版 base64 标为降级，null 代表尚未导入。get_ai_status 的 readiness.adb 显示最近操作和分段计时。finally 中 await d.release()。同一个对象串行操作。',
      '蓝图 target 为上述配置。action 选 inspect 或 scan，args 分别为 {} 或 {checks:[...]}。写操作须从上游 source 连线到 expected。脚本中使用 await d.input.click(x,y)、drag(x1,y1,x2,y2,durationMs)、key(keyCode)、text(text)。滑动 50–60000 ms，默认 300。按键 0–65535 或 KEYCODE_ 常量，文本 1–512 个可打印 ASCII 字符且不含 %s。蓝图 args 用同名参数。输入成功仅表示设备确认投递，须另看状态。来源变化或回执丢失时停止，核实后重新建会话，禁止补发。',
      'frameSource 默认 adb。选 adapter 时 adapterId 指向同一项目已启动的 HTTP 回环服务，地址使用 127.0.0.1 或 [::1] 加显式端口。服务接收 POST /v1/frame，JSON 为 {requestId,source}。核对真实渲染源并读取一帧，返回 200 image/png 和 Content-Length，大小不超过 32 MiB，X-Meo-Request 回传请求号，X-Meo-Source 填实测来源 JSON 的 UTF-8 base64url。来源字段必须全部一致，不能仅复制请求。未核实则拒绝，禁止改用默认屏。',
    ].join('\n'),
  },
  {
    id: 'execution_modes',
    title: '运行模式：本机前台穿透 vs Windows 子会话真后台 + 跨会话协同',
    summary: '当前引擎默认使用本机前台点击穿透；需要真后台无感挂机时使用 Windows 子会话。',
    content: [
      '【核心原则】旧版 Win32 后台消息（background_msg）对大量 DX/Vulkan/云游戏窗口不稳定，现已弱化。现代标准架构分两层：',
      '1. 本机运行模式（execution_mode="local"，默认）：',
      '   - settings.input_mode 默认 "foreground"，配合 settings.occlusion_policy="penetrate_msg"（遇意外遮挡自动穿透投递不误点上方窗口）。',
      '   - 适合交互式调试或无法在子会话启动的特殊窗口。',
      '   - 本机后台试点先核对 get_handoff_context 返回 capabilities.background_click_probe=true，缺失时先升级运行实例。探针默认前台。对可撤销操作使用 explore_action 或 probe_action_effect，显式传 action="click"、input_mode="background_msg"、activate=false、hwnd、x 和 y。',
      '   - meo.click 推荐使用 mode，兼容 inputMode、input_mode，多个通道参数必须一致。input.click 节点用 inputMode。activate 默认 true，关闭后禁止改走前台或子会话物理点击。先看 get_recipe({id:"background_click_once"})。posted=true 仅表示消息入队，foregroundChanged 和 cursorChanged 仅比较前后采样。须独立验证目标特征，效果不明时停止，禁止重发。',
      '2. Windows 子会话模式（execution_mode="child_session"，真后台无感推荐）：',
      '   - 任务流默认 supports_child_session=true；在独立 Local RDP 虚拟桌面内运行完整 Win32 渲染与独立输入队列，宿主桌面办公/游戏互不干扰。',
      '   - 运行时引擎自动保持子会话前台与指针焦点；自动任务队列支持不同步骤混排（部分步骤本机 + 部分步骤子会话），并支持按需自动连接子会话。',
      '   - 脚本内可通过 meo.isChildSession（布尔属性）或 meo.session.isChildSession() / meo.session.current() 判断当前所处环境，用 meo.withSession("local" | "child_session", async () => { ... }) 在单条任务流内实现主桌面与子会话双窗口交叉协作！',
      '   - 蓝图内可在 control.subflow 节点配置 executionMode="inherit | local | child_session" 实现跨会话调用子流程。',
      '3. 浏览器/云游戏 CDP（input_mode="cdp"）：可选高级通道，通过 list_cdp_targets 选择标签，使用 cdp_endpoint / cdp_target 绑定页面。CDP 守卫核验页面及主帧标识，导航后须重新采样。',
    ].join('\n'),
  },
  {
    id: 'coord_space',
    title: '跨分辨率虚拟坐标空间（reference_width / reference_height）',
    summary: '一套基准坐标无缝适配主桌面高分与子会话低分窗口。',
    content: [
      '- 引擎所有坐标均以目标窗口「客户区左上角 (0, 0)」为原点。',
      '- 当任务流配置了 target.reference_width 和 target.reference_height（例如 1920 × 1080），或运行时调用了 window.resize / meo.window.setCoordReference(1920, 1080)：',
      '  - 若实际窗口因屏幕/子会话分辨率限制被等比缩放到较小尺寸（例如 1124 × 631），引擎会透明激活双向虚拟坐标空间。',
      '  - 所有输入（click/move/drag/scroll）、截图区域（region）、像素点（checkPixels/readPixel）、模板搜索返回坐标、OCR 返回坐标均自动在「1920×1080 参考坐标」与「真实物理客户区坐标」之间双向换算！',
      '  - 模板匹配与多尺度查找也会自动叠加帧缩放因子，无需脚本手工乘比例。',
      '- 在 build_flow / create_script_flow / update_flow 或 b.meta 中成对填写 reference_width 与 reference_height。coord_fit 可为 stretch 或 contain，coord_inset 为边距。模板匹配的 all、matches 和顶层坐标一致，matchInImage 的 sourceKey 保留源图像素。',
    ].join('\n'),
  },
  {
    id: 'data_layers',
    title: '三层数据模型与表达式语法（options / params / variables）',
    summary: '严格区分策略项、校准常量与运行时变量，让运行台清爽易用。',
    content: [
      '1. options（运行策略 · 引用：=opt.key / {opt.key} / meo.opt.key）：',
      '   - 仅放每次运行前用户需要确认的高频策略（如运行分支、执行次数、阶段开关、优先级列表 priority_list、策略表 strategy_list、通用排班队列 plan_list）。',
      '   - 当需要配置“多目标排序 + 勾选启用 + 每行自定义配额/策略列 + 分组筛选/目录添加/动态绑定路线库（source: { kind: "routes", project: "$current" }）”时，优先使用声明式 type: "plan_list"（GAP-120），杜绝堆砌 5~6 个互相冲突的筛选下拉框与逗号文本。',
      '   - 会直接醒目展示在运行台卡片顶部，建议主任务流保持 0–5 项（或用 group 分 2~3 个干净标签页）。',
      '2. params（流程参数 · 引用：=param.key / {param.key} / meo.param.key）：',
      '   - 放低频校准常量与子流程入参：窗口标题、启动命令、OCR 关键词、识别区域 region、固定按钮坐标、相似度阈值、超时秒数。',
      '   - 运行台默认折叠，修改不影响高频策略面板。',
      '3. variables（状态变量 · 引用：=vars.name / {name} / meo.vars.name）：',
      '   - 运行期间动态读写的内存状态（计数器、重试次数、阶段标记、缓存对象）。',
      '4. 表达式写法：任意节点属性、未连线数据输入与 target.window_title 均支持以 "=" 开头的安全表达式，如 =opt.branch == "cloud" ? param.cloud_title : param.local_title；文本模板支持 {var} / {opt.key} / {param.key} / {= expr}。',
    ].join('\n'),
  },
  {
    id: 'vision_hierarchy',
    title: '视觉与输入工程最佳实践（速度分级与闭环验证）',
    summary: '优先毫秒级像素/色比，其次窄区域 OCR，严禁裸点 + 盲等。',
    content: [
      '1. 视觉成本金字塔（从快到慢优先选用）：',
      '   - 单帧零重抓复用（GAP-153）：同一轮里需要同时做 scan + findImage / colorRatio / findText / detectOnnx / runPipeline 时，务必使用 `await meo.withFrame({ mode: "fast_screen" }, async (frame) => { ... })`（抓 1 帧多特征共享，退出自动释放原生句柄，避免串行重复截屏）。',
      '   - Tier 0 (<1ms)：meo.checkPixels / vision.check_pixels、meo.colorRatio / vision.color_ratio、meo.scan 单帧批量扫描（支持传 captureId 复帧；template 规则支持 maxResults: 1~20 与 maskAsset）。',
      '   - Tier 1 (3-15ms)：窄区域模板匹配 meo.findImage / meo.vision.findIconVerified（带多色门控防误匹配）、meo.vision.matchTemplates（单次 IPC 批量匹配）、meo.vision.runPipeline（声明式预处理管线）。',
      '   - Tier 2 (15-60ms)：窄区域 OCR meo.findText / meo.vision.readNumber（本地 PaddleOCR ONNX，高频轮询务必传 `{ fast: true }` 或 `{ preprocess: "none" }`，避免默认 auto 在未命中帧上重试 3 遍拖慢至 300ms）。',
      '   - Tier 3 (高级视觉)：meo.detectOnnx（本地 YOLO v5/v8/v11 DirectML GPU 检测，3D 变形/光照敏感物体首选，自动双向换算参考坐标）、meo.featureMatch（ORB/AKAZE 旋转匹配）、meo.vision.createMapTracker（粗精双金字塔大地图定位）、meo.vision.forwardProbe（光流停滞/遮挡检测）。',
      '2. 可安全重复的操作可使用 input.click_until / input.drag_until。不可重复的点击只发送一次，随后只读核实目标状态。参阅 background_click_once 配方。',
      '3. 长循环安全：脚本循环内务必调用 meo.checkStop() 与 await meo.sleep(...)，确保用户点击停止或按 F10 时毫秒级安全退出并自动释放所有长按按键。',
    ].join('\n'),
  },
  {
    id: 'error_recovery',
    title: '健壮性护栏：状态机、中断监视器与断点续跑',
    summary: '应对弹窗、卡死、闪断、吞点击的四大引擎机制。',
    content: [
      '1. 多态可重入状态机：用 control.loop + vision.detect_state + control.switch，把异常弹窗/确认框规则排最前，主界面兜底放最后。',
      '2. 全局中断监视器（watchers）：在流程级配置 watchers，每步自动巡检掉线/报错/弹窗并触发恢复子流程。',
      '3. 分段断点续跑（meo.checkpoint）：长周期多阶段任务用 cp = meo.checkpoint("key") 记录已完成段落，中途失败重跑自动跳过已完成阶段。',
      '4. 自愈熔断与 AI 监督：统计连续未知状态 unknown_streak，超阈值时执行返回/重启自愈；不可恢复时调用 meo.requestReview(reason) 或 ai.request_review 请求本机 Agent 诊断。',
    ].join('\n'),
  },
  {
    id: 'live_debug',
    title: '需求契约（Flow Spec）、实机性能剖析与四维/三模式实机盯屏验收（Agent 必读）',
    summary: '把用户真实需求/红线/速度指标沉淀为 flow.spec；支持 full（全面四维验收）/ unblock（极速修通）/ speed（专项提速）三种实机审查模式。',
    content: [
      '一、任务流需求契约（Flow Spec · 跨 Agent 不丢需求的核心）',
      '- 每个任务流拥有持久化字段 flow.spec：{ user_goal（核心策略目标）, non_negotiables[]（绝对红线禁区）, priorities[]（accuracy/speed/stability/low_resource/stealth）, target_cycle_sec（单轮目标耗时秒数）, acceptance_criteria[]（可逐条核对的验收清单）, strategy_notes（边界说明）}。',
      '- 创建或修改任务流策略后，务必通过 create_flow(spec) / build_flow(spec) / set_flow_spec 写入需求契约，这样后续陌生审查 Agent 也能准确判断“策略有没有写歪、红线有没有被破坏、速度是否达标”。',
      '- 审查老任务流若缺失 flow.spec 且模式非 unblock，应先结合现有流程向用户确认核心策略/红线/速度要求并调用 set_flow_spec 补全，切忌盲猜。',
      '',
      '一点五、项目级目标环境机制知识库（GAP-123 · 人机并行单一事实源）',
      '- 目标应用/游戏的底层操控机制、核心规则、界面/DPI 标定、加载节奏与踩坑均以独立文件存放在 data/knowledge/<project>.json，同时面向用户可视化编辑与 Agent 精准检索。',
      '- 渐进式省 Token 读取：先用 list_project_knowledge({ project_id, summary_only: true }) 浏览目录索引，再用 search_project_knowledge({ project_id, query, linked_screen, linked_flow, tags }) 基于本地 BM25 精准召回 Top-K，或用 get_project_knowledge({ project_id, ids }) 精读全文。',
      '- 跨模块关联与用户锁定保护：沉淀新机制时推荐同时填写 tags 与 links（{ screens, flows, assets, configs }）便于按界面/任务流反查；若目标条目已被用户锁定（locked=true），Agent 写入不会静默覆写而是自动转为待审修订建议等待用户确认。',
      '',
      '二、三种实机盯屏审查模式（start_live_debug({ review_mode })）',
      '- full（全面四维验收 · 默认）：同时核对 ①需求策略对齐 ②实机视觉跑通 ③性能与速度画像（watch_run.perf_summary / get_run_perf）④健壮性与引擎原语利用率；若策略写歪必须结构修正，若速度明显低效必须做一轮实机提速对比。',
      '- unblock（极速修通 · 保留轻量模式）：最小外科手术修通实机卡点与报错，严守 non_negotiables 红线，不做多余架构重构或微调（适合版本微调后的快速修复）。',
      '- speed（专项提速）：基于 get_run_perf（Top 慢节点、固定延时占比、视觉/OCR 占比、重试热点与 bottleneck_hints）在保持正确性与红线前提下压低耗时，并做前后实机对比。',
      '',
      '三、标准闭环工具链',
      '1. start_live_debug({ flow_id, review_mode: "full"|"unblock"|"speed", execution_mode: "child_session"|"local", max_rounds: 5, stall_seconds: 20 })：留存基线快照、冻结需求契约快照并锁定轮次预算。',
      '2. run_flow({ flow_id, execution_mode }) → watch_run({ run_id, timeout_sec: 25, stall_seconds: 20, pause_on_issue: true, include_screenshot: true })：盯屏看图并自动获取 perf_summary 耗时热点；需要详细耗时剖析时调用 get_run_perf({ run_id })。',
      '3. 定位并原子修复（apply_ops / update_flow_script → validate_flow 清零 error → stop_run → record_debug_round({ category: "bugfix"|"strategy_alignment"|"speed_opt"|"robustness", ... })）→ 立刻重跑复测。',
      '4. 收尾验收：调用 complete_live_debug({ session_id, status: "verified", final_run_id, summary, dimension_results, criteria_checks }) 回写四维结论与前后耗时对比。',
    ].join('\n'),
  },
  {
    id: 'fuzzy_discovery',
    title: '从零应对模糊需求：自主实机探索、采样切图与一条龙自动任务编排（Agent 必读）',
    summary: '当用户提出“帮我弄一个 XX 日常一条龙自动任务”等高度模糊且无前置任务流的需求时，如何不盲猜、不烦人地从零自主交付可用方案。',
    content: [
      '严禁在没有实机画面、没有实测坐标/OCR 的情况下凭空瞎写假坐标！按以下 4 阶段推进：',
      '',
      '阶段 1：环境侦察（零打扰先摸底）',
      '- 调用 list_projects / list_flows / list_project_knowledge / list_windows({ execution_mode })，确认目标项目、已有可复用子流程、已知环境机制以及目标应用窗口是否已打开（若需子会话探索可先调 connect_child_session）。',
      '',
      '阶段 2：最小化聚焦澄清（最多 3~5 个带默认推荐的问题）',
      '- 一次性向用户确认模糊需求的关键边界，切忌抛 15 个问题：',
      '  1) 包含哪些具体模块/步骤及顺序？',
      '  2) 策略偏好与禁区红线（不可误点的操作/消耗品上限/速度优先级）？',
      '  3) 运行环境（推荐 Windows 子会话真后台还是本机）与是否需要定时触发/收尾通知？',
      '- 确认后立即将大需求拆解为「启动与环境就绪 + N 个独立可验收子任务流 + 1 个 AutoTask 自动任务队列」。',
      '',
      '阶段 3：模块化「边探索 → 边采样 → 边建流 → 边实机盯屏验收」',
      '- 对每个模块逐个击破（不要一口气写完 300 个节点再测！）：',
      '  a. 用 explore_action({ window_title, execution_mode, action: "capture"|"click"|"key"|"drag"|"scroll", include_ocr: true }) 像真人一样逐级点开菜单，直接拿到新画面截图、参考尺寸(reference_width/height)与全图 OCR 文字坐标；',
      '  b. 用 inspect_screen_region({ window_title, region, x, y, color, include_ocr: true }) 1 秒实测关键按钮 RGB/HSV 色值、色比与真实 OCR 识别文本，杜绝盲写正则与色值；',
      '  c. 需要找图模板时，用 save_asset_from_capture({ asset_name, region, window_title }) 无损裁剪 PNG 直接存入素材库 data/assets/；',
      '  d. 用 build_flow / create_script_flow 建流（务必填写 reference_width/height、supports_child_session=true 与 flow.spec 需求契约），并把摸索出的应用特殊机制用 upsert_project_knowledge 沉淀；',
      '  e. 立刻用 start_live_debug → run_flow → watch_run 实机盯屏把当前模块修通验收，再进入下一个模块！',
      '',
      '阶段 4：总装一条龙自动任务并整链验收',
      '- 用 create_auto_task({ name, execution_mode, steps: [...], trigger, checkpoint, post_action }) 把全部已验收模块编排成一条龙自动任务队列；',
      '- weekly 要传 weekdays（0=周日），存为 daily 加星期限制。checkpoint={enabled:true,reset_hour:4} 指定每日恢复时间。主动停止会中止整个队列，未来计划保留。',
      '- run_auto_task({task_id,dry_run:true,wait:true}) 检查 record.status 与 post_action_preview。试运行不调用系统收尾、外发通知或串联实跑。省略 wait 时返回启动确认和 exec_id。ignore_checkpoint 仅本次跳过断点。',
    ].join('\n'),
  },
  {
    id: 'realtime_control',
    title: '高频实时感知与可打断抢占式调度（30–60Hz 动作/竞速/QTE 专用）',
    summary: '突破传统阻塞循环与慢抓帧上限：使用 fast_screen 单帧多维传感器 + meo.rt.createController 实现毫秒级高优抢占。',
    content: [
      '1. 【为什么不用传统 while + meo.sleep】：',
      '   - 在 3D 动作、节奏 QTE、竞速避障等高动态场景中，普通顺序 await meo.sleep(0.3) 会造成 300ms 视觉盲区，错过闪避/中断窗口。',
      '2. 【极速单帧原生多维感知（meo.scan + fast_screen + ephemeral: true）】：',
      '   - captureMode="fast_screen"（自动优先走原生 DXGI 桌面复制通道，在 RDP/子会话自动回退至 Pinned DIBSection）配合 ephemeral=true，可突破 GDI ~20ms DWM 同步上限，将单帧抓图+多传感器分析压至 1–5ms（50–100Hz+）。',
      '   - 单帧原生支持视觉、时序、光标与音频全模态传感器：bar_fill（线性条）、radial_fill（环形盘）、hsv_ratio（HSV 色比）、hsv_blobs（多连通域）、flash_spike（色比突刺）、roi_diff（局部帧间差分/闪烁）、cursor_state（<0.1ms 光标与 PointerLock 锁定状态）、audio_rms_spike（音频瞬态突刺）、audio_band_energy（FFT 指定频段能量突刺）与 audio_template_match（声纹模板匹配）。',
      '3. 【多轨并行抢占式调度器 + 跨模态时间窗融合（meo.rt.createController）】：',
      '   - 支持多轨并行执行（track: "action" | "movement" | "camera"）：移动轨、视角轨（支持非阻塞微步 move_relative）与动作轨互不阻塞，彻底消除“走路时不能出招/转镜头卡感知”；高优全身打断规则可设 interrupt: true, interruptTracks: "all" 一帧跨轨安全抢占并自动松开全部键鼠！',
      '   - 支持跨模态时间窗融合（fusions: [{ id, sensors: ["vis_alert", "aud_chime"], mode: "coincide"|"sequence", windowMs: 250 }]），用音画联合共现将高噪声场景误报率压低一个数量级。',
      '   - 慢速检查（如 OCR 判断结算）放到 probes（字段名必须为 run: async (state) => ...，intervalMs: 1200），后台异步并发运行不拖慢主循环；createController 启动时会严格校验 sensors/probes/fusions/rules 并在 fast_screen 模式下默认开启 requireForeground 前景遮挡守卫（目标窗口失焦/被其他窗口遮挡时立即松开键鼠暂停输出，超时返回 reason="window_occluded"）。子会话在来源桌面采样，CDP 以页面和主帧身份代替系统前景。缺信号直接报错。',
      '4. 【视觉目标追踪（meo.rt.createTargetTracker）与零偏移鼠标按键（meo.mouseButton）】：',
      '   - 配合 hsv_blobs 实时计算平滑 PD 水平/垂直视角增量与丢目标记忆方向扫视；在 PointerLock 3D 场景用 meo.mouseButton("left", "down"/"up"/"tap") 原地发键不偏移光标。',
      '5. 【规则有效率审计与成熟度自检（GAP-50 / GAP-62）】：',
      '   - 每条规则支持可选标注 confidence: "verified" | "heuristic" 与 verifyEffect(before, after)：支持单点校验（verifyAfterMs=280ms）与瞬态反馈时间窗校验（verifyWindowMs: [minMs, maxMs], verifyMode: "any"|"hold"，用于量化格挡成功、闪避免伤、合击命中、切人 QTE 触发效率）；ctrl.run() 自动输出 ruleEfficacy 与 maturity 体检报告。',
      '6. 【通用多槽位后台冷却追踪器（meo.rt.createSlotTracker · GAP-61）】：',
      '   - 无需任何特定角色/配队硬编码：自动记录在场与离场槽位的技能冷却（支持 ready->cd->ready 经验自学习 + 异步数字 OCR reportCooldownMs 精确写入），切人前强制保护已就绪技能打完不浪费，后台冷却转好立即推荐切回释放，杜绝空窗。',
    ].join('\n'),
  },
  {
    id: 'evidence_and_iteration',
    title: '高自由度迭代、采样第一性思考与证据驱动求真（多模态 · 探针 · 示教 · 基线）',
    summary: '先盘点最干净的高信噪比信号源（视觉/音频/光标/时序/音画融合），鼓励快出可运行 v1 样本，同时通过因果探针、音画示教离线标定、基线对标与规则有效率体检避免闭门造车并透明披露成熟度。',
    content: [
      '0. 【采样与信号源第一性思考（Sampling-First）】：',
      '   - 写规则前先问自己：当前场景最干净、信噪比最高的真实信号是什么？不要默认“只能靠静态截图”——主动评估 WASAPI 进程独占音频（meo.audio.*）、光标与 PointerLock 态（cursor_state）、局部帧间时序差分（roi_diff）与跨模态音画融合（fusions）。',
      '1. 【快速出样本 ≠ 把假设当成品（零束缚 · 高透明）】：',
      '   - 面对复杂高难场景（如实时动作、复杂策略系统），允许基于实机采样与合理经验快速做出一个可运行的 v1 迭代样本让用户尽早体验和纠偏。',
      '   - 但交付样本时必须如实汇报成熟度体检：明确区分「已实证可靠的部分」、「仍属启发式假设（heuristic）的部分」、「有效率偏低/疑似空转的规则」，并指出最需要用户补充的 2~3 条核心机制或短片示教。',
      '2. 【多渠道主动求真（不要只靠单张静态截图猜机制）】：',
      '   - 渠道 A（应用内文档/设置页）：必要时先用 explore_action 打开目标应用的设置/键位说明/教学页 OCR 读取真实定义。',
      '   - 渠道 B（高频动作-效果因果探针）：用 probe_action_effect({ window_title, action, key, watch_regions, sensors }) 1 秒实测某个按键/长按/点击是否真的产生画面或状态变化，过滤无效键。',
      '   - 渠道 C（音画同步示教录帧 + 自动信号挖掘 + 离线 Precision/Recall 标定）：用户可直接在桌面端顶栏「示教」工坊或任意游戏内按全局热键 F8（可在设置修改）一键启停多模态示教录制，无需反复喊 Agent；录制完成后用 analyze_demo_triggers({ demo_id, target_key }) 反向自动挖掘 Top-K 视觉变化区域与音频飙升频段，再用 evaluate_sensors_on_demo({ demo_id, sensors, fusions, positive_keys }) 离线算出纯视觉/纯声音/音画融合的精确 Precision/Recall，再上线实测！',
      '3. 【知识库证据分级、BM25 精准检索、锁定保护与基准对照（GAP-123 + benchmarks）】：',
      '   - 优先通过 list_project_knowledge({ project_id, summary_only: true }) + search_project_knowledge({ project_id, query, linked_screen, linked_flow }) 按需精准查知识，避免全量倾倒稀释注意力；用户口述机制、应用内文档或探针实测结果应立即通过 upsert_project_knowledge（支持 tags / links / supersedes / potential_conflicts；遇 locked=true 条目自动转待审修订建议）结构化沉淀。',
      '   - 用 save_baseline_benchmark / compare_run_with_baseline 把人类手操或目标自带自动模式存为基准，每次迭代客观量化对比而非只看帧率。',
    ].join('\n'),
  },
  {
    id: 'openworld_primitives',
    title: '开放世界与批处理原语速查（扫购 / 界面有向图 / 阶段管线 / 配额循环 / 地形覆盖 / 坐标传送 / 多目标轮转）',
    summary: '一次看完 GAP-96 ~ GAP-101 七个通用原语的选型表、组合范式与护栏，不看源码即可正确拼出一条龙。',
    content: [
      '【选型速查表（按「我要做什么」直接对号入座）】',
      '1. 逐页扫商店/货架/商城网格（判可购买 / 已售罄 / 锁定 / 空，去重、预算上限、购买次数上限、翻页前后帧差分触底）→ `meo.ui.sweepGridShop`（GAP-96）。必填 `grid`（规则网格 cols/rows/originX/originY/cellW/cellH，或 cells[]）+ `inspectCell(cellCtx)`（返回 { status, key?, label?, price? }）+ `purchaseCell`（函数或声明式 { maxButton, confirmButton, dismissPoint }）。配方：list_recipes({ query: "扫购" }) → grid_shop_and_cooldown_farm。',
      '2. 多态界面跳转（点击被吞、2~4s 过场黑屏/渐变、意外弹窗、任意起始页都要能收敛）→ `meo.ui.navigateTo`（GAP-99）。声明 `screens` 有向图 + 顶层 `detectCurrent(ctx)` 单帧分类器 + `isLoading(ctx)` 过场静候；`dryRun: true` 可零输入校验图连通性并打印最短路径。',
      '3. 一条龙 / 多阶段日常（阶段开关、断点续跑、每日 4 点刷新周期、单阶段失败不拖垮全局）→ `meo.pipeline.run`（GAP-98，`stages: [{ id, run, enabled, retries, timeoutSec, onError, verifyDone }]`，`checkpointPath` + `resetHour` + `resume`）。配方：resumable_daily_pipeline。',
      '4. 重复消耗直到配额清零（体力清零、每日活跃刷满、次数用尽、批量清空）→ `meo.pipeline.runUntilQuota`（GAP-98，`readState` + `isDone` + `step` 三回调，`maxIterations` / `stuckLimit` 双护栏，连续无进展自动 reason:"stuck" 熔断）。',
      '5. 地形平坦的全覆盖扫图路线（不用人工手绘、不跨陡崖、按地形代价把覆盖盘归属最平坦可达的传送点）→ `meo.nav.buildTerrainGrid` + `meo.nav.planFlatCoverageRoute` + `meo.nav.evaluateRouteTerrain`（GAP-97）。参数名必须用 `cellPx` / `anchors`（复数数组）/ `scanRadiusPx` / `maxStrokeLengthPx`（写错会被 validate_flow 直接点名）。配方：flat_coverage_sweep_teleport。',
      '6. 大地图坐标传送闭环（开图→切区→聚焦→确认→落地校验，含重试与 Fail-Loud）→ `meo.nav.teleportToCoord`（GAP-100，必填回调 openMap / confirmTeleport / waitArrival；传了 region 就必须给 switchRegion）。配合 `meo.nav.followRoute(points, { onHopelessStuck })` 实现「不可恢复卡死 → 传回起点续跑」的接管。',
      '7. 多个目标各有独立配额（如 5 次）与刷新冷却（如 60~180s）的批量刷取，绝不在单个目标原地死等 → `meo.pipeline.runTargetFarm`（GAP-101，必填 `targets`（id 唯一）+ `executeTarget`；强烈建议同时给 `readQuota` 真实剩余次数探针、`maxWaitCooldownSec`、`maxTotalRuns`、`maxCooldownDeferrals`）。配方：grid_shop_and_cooldown_farm。',
      '',
      '【一条龙组合范式（这几条原语天生互补）】',
      '`meo.pipeline.run`（总控 + 断点） → 每个 stage 里 `meo.ui.navigateTo`（稳定切到功能页） → `meo.ui.sweepGridShop`（商店扫空）/ `meo.pipeline.runUntilQuota`（清体力、刷活跃） → `meo.nav.teleportToCoord` + `planFlatCoverageRoute` + `followRoute`（大地图扫图） → `meo.pipeline.runTargetFarm`（多目标轮转刷取）。',
      '',
      '【三条通用护栏（务必写进脚本）】',
      'a. 目标「没刷新 / 暂时忙碌」不是故障：让 executeTarget 返回 `{ ok: false, consumed: 0, retryAfterCooldown: true, cooldownSec: 45, reason: "not_ready" }`——调度器只把它重新排进冷却队列，**不扣配额、不计 failures、不计 totalRuns**，并由 `maxCooldownDeferrals`（默认 6）单独封顶；只有真正故障才返回 `ok: false`（计入 `maxTargetFailures` 熔断标记 abandoned，其余目标继续刷）。',
      'b. 干跑优先：sweepGridShop / navigateTo / teleportToCoord / runTargetFarm 全部支持零输入 dryRun（脚本任务流里沙箱还会把 dry_run 运行自动强制成干跑，绝不会真的点下去），`pipeline.run` 在干跑时请传 `persist: false` 避免写脏断点。先 validate_flow 清零 error，再 run_flow({ dry_run: true }) 走一遍。',
      'c. 三个零源码直查入口：`search_sdk({ query: "轮转" | "扫购" | "过场" | "全覆盖" | "传送" })` 查精确签名与示例；`list_recipes({ query: "" })` 列全部可直接 create_flow(recipe_id) 的配方；`get_recipe("resumable_daily_pipeline")` 拿完整可运行样板。',
    ].join('\n'),
  },
  {
    id: 'v1_2_universal_parity',
    title: 'v1.2 通用高阶能力速查（声明式视觉管线 / 批量模板 / 模块化 / 哨兵伴侣 / WGC & 静音 / 原生控件写入 / 多预设）',
    summary: '涵盖 GAP-141 ~ GAP-146 六大通用能力选型、精确参数结构与配方入口，不看源码即可开箱组合。',
    content: [
      '1. 【声明式可组合视觉预处理管线（meo.vision.runPipeline · GAP-141）】：',
      '   - 面对环形仪表、暗底细字 OCR、颜色块定位、周期条纹/闪烁信号等特异 UI，无需改动引擎即可用 `{ region, ops: [...], head: { kind, ... } }` 在原生 OpenCV 进程一次执行完预处理 + 测量/识别：',
      '   - 12 种预处理算子 `ops[]`：`rgb_range`（rMin/rMax/gMin/gMax/bMin/bMax/invert/output）、`hsv_range`（hsvSpace:"deg"|"opencv", hMin..vMax, output:"mask"|"binary"|"binary_inv"|"text_on_white"|"masked_bgr"）、`ring_mask`（cx/cy/rInner/rOuter 或 innerRatio/outerRatio）、`grayscale`、`invert`、`blur`（ksize/sigma）、`threshold`（value/maxValue/type:"binary"|"binary_inv"|"otsu"|"otsu_inv"|"tozero"）、`adaptive_threshold`（blockSize/c/method/invert）、`canny`（low/high）、`morphology`（mode:"erode"|"dilate"|"open"|"close"|"gradient", ksize, iterations, shape, applyToMask）、`scale`（factor/interp）、`pad`（size/color）。',
      '   - 6 种输出头 `head.kind`：`mask_ratio`、`color_rects`、`profile_1d`（含 1D DFT 周期频谱分析）、`match_template`、`match_best_template`、`ocr`。',
      '2. 【单次 IPC 批量多模板匹配（meo.vision.matchTemplates · GAP-141）】：',
      '   - 单帧 ROI 一次跨进程调用比对最多 256 张模板（字节预算 64MB 受控），支持先执行 `ops` 预处理链与 `earlyStopScore` 早停。配方：`get_recipe("vision_pipeline_and_batch_match")`。',
      '3. 【项目级受控模块化加载（meo.require · GAP-142）】：',
      '   - 将大型多策略流程拆分为 `data/user-data/scripts/` 下的 `.js`/`.json` CommonJS 模块，用 `const helper = meo.require("common/helper")` 同步加载（模块内支持 `./`、`../` 相对导入，支持循环引用与运行内缓存，严格禁止越界与系统模块），分享 `.meobundle.json` 时自动递归收集全部传递依赖。',
      '4. 【常驻哨兵并行触发器组（meo.rt.runSentinelGroup · GAP-143）】：',
      '   - 适合手动操作目标应用期间后台常驻多个轻量伴侣规则：单帧共享采帧总线（Frame Hub）+ 批扫复用 + `frame.memo(key, fn)` 帧内缓存 + 优先级输入租约抢占（高优抢占时自动取消低优并释放键鼠）+ 基于 Win32 `GetLastInputInfo`（过滤引擎自注入）的 `humanYieldMs` 人工输入让权守卫（可单独查 `meo.lastInputAgeMs()`）+ 独立触发器运行时热开关（`ctrl.setEnabled(id, bool)` / 运行变量 `sentinel.<id>.enabled` / `POST /api/runs/:id/sentinel-toggle`）。配方：`get_recipe("sentinel_companion_group")`。',
      '5. 【遮挡高帧率采集、进程静音、控件写入与网页高速流（GAP-144 · GAP-145）】：',
      '   - `settings.capture_mode`（或 `scan`/`runSentinelGroup`/`createController` 的 `captureMode`）新增 `"wgc"` / `"wgc_hdr"`（纯 COM WinRT `Windows.Graphics.Capture`，支持被其他窗口遮挡的 DX11/DX12/浏览器窗口高帧率抓帧）与 `"screencast"`（CDP `Page.startScreencast` 30–60Hz 网页热帧流，运行结束自动停止）。',
      '   - 窗口采集在 meo.capture / meo.scan、蓝图 vision.screenshot 或 vision.multi_check 的 capture 输出、vision.detect_state 的 detail 及 get_ai_status 的 readiness.capture 中公开 requested_backend、effective_backend、fallback_reason、hdr_to_sdr 和 source_frame。hdr_to_sdr 标明是否已应用 HDR 转换，WGC 仍为像素来源。状态仅反映最近一次本机采集。WGC 截图可回退 PrintWindow，WGC 扫描失败直接报错。',
      '   - source_frame 为 null 表示来源不提供帧身份。WGC 的 session 标识采集会话，seq 仅在接收更新帧时递增，timestamp_ms 是系统相对时间，age_ms 是采样时帧龄。cold_start 表示首帧，reused 表示复用。只用同一 session 内更新的 seq 作为连续证据，按实际时间设超时。帧龄超过 1 秒时丢弃旧帧并等待刷新，仍过期时最多重建会话一次。',
      '   - `await meo.audio.setProcessMute(true)` 按目标窗口 PID 执行 WASAPI 进程静音，默认登记父进程退出/急停自动恢复钩子（可用 `meo.audio.getProcessMute()` 查询）。',
      '   - 原生控件主动操作：脚本用 `await meo.ui.controlAction({ action: "invoke"|"select_item"|"set_value"|"list_items", automationId|name|controlType|className, value?, index?, includeChildDialogs? })`，蓝图用 `vision.ui_control_action` 节点，双轨兼容现代 UIA Pattern 与传统 Win32/WinForms 控件（含 `#32770` 模态子对话框）。',
      '6. 【选项缩略图与 AutoTask 多配置预设（GAP-146）】：',
      '   - 流程 `options[]`、下拉 `choices[]` 及 `priority_list`/`strategy_list` 项可附带 `asset: "icon.png"` 安全渲染素材库缩略图，`.meobundle.json` 导出自动采集。',
      '   - `create_auto_task` / `update_auto_task` 支持配置 `profiles: [{ id, name, description?, execution_mode?, step_overrides: { [stepId]: { enabled?, options?, execution_mode?, repeat_count? } } }]` 与 `active_profile`，同一条队列可一键切换或用 `run_auto_task({ task_id, profile: "prof_id_or_name" })` 按指定预设预演/运行。',
    ].join('\n'),
  },
];

const SDK_CATEGORIES = [
  { id: 'state_config', label: '配置、变量与日志' },
  { id: 'timing_control', label: '流程控制与子流程' },
  { id: 'input', label: '键鼠与拟人输入' },
  { id: 'vision_fast', label: '极速视觉（像素/色比/扫描）' },
  { id: 'vision_ocr', label: 'OCR 文字与数值读取' },
  { id: 'vision_template', label: '模板/卡条/网格识别' },
  { id: 'vision_advanced', label: '高级视觉（特征/ONNX/地图/光流）' },
  { id: 'window_session', label: '窗口、坐标系与子会话协同' },
  { id: 'nav_3d', label: '3D 航路导航与执行器' },
  { id: 'realtime_control', label: '高频实时调度与视觉伺服' },
  { id: 'data_files', label: '数据文件、断点与网络' },
  { id: 'ui_automation', label: '界面自动化与状态识别' },
  { id: 'ui_feedback', label: '浮窗 HUD、通知与成果' },
  { id: 'sidecar', label: '本地扩展服务（Sidecar）' },
];

const SDK_CATALOG = [
  // ── state_config ──
  {
    name: 'meo.opt',
    category: 'state_config',
    signature: 'meo.opt.<key> / meo.getOpt(key, fallback)',
    summary: '读取当前运行的「运行策略（options）」配置值（只读代理，若 key 不存在会自动回退读取 params）。',
    params: [{ name: 'key', type: 'string', desc: '策略项键名' }, { name: 'fallback', type: 'any', desc: '默认值（可选）' }],
    returns: '策略项当前值（已应用运行前覆写）',
    example: 'const rounds = Number(meo.getOpt("rounds", 3));\nconst branch = meo.opt.run_branch;',
    tags: ['options', '策略', '配置', 'opt'],
  },
  {
    name: 'meo.param',
    category: 'state_config',
    signature: 'meo.param.<key> / meo.getParam(key, fallback)',
    summary: '读取「流程参数（params）」低频校准常量（如窗口标题、区域坐标、OCR 关键词、阈值）。',
    params: [{ name: 'key', type: 'string', desc: '参数键名' }, { name: 'fallback', type: 'any', desc: '默认值（可选）' }],
    returns: '参数当前值',
    example: 'const winTitle = meo.getParam("window_title", "");\nconst roi = meo.param.score_region;',
    tags: ['params', '参数', '校准', '常量'],
  },
  {
    name: 'meo.vars',
    category: 'state_config',
    signature: 'meo.vars.<name> / meo.getVar(name, fallback) / meo.setVar(name, val) / meo.addVar(name, delta)',
    summary: '读写运行期状态变量，修改会自动同步至界面「运行变量」面板与运行报告。',
    params: [{ name: 'name', type: 'string', desc: '变量名' }, { name: 'val / delta', type: 'any / number', desc: '新值或增量' }],
    returns: '写入后的最新值',
    example: 'meo.setVar("stage", "collect");\nmeo.addVar("done_count", 1);',
    tags: ['variables', '变量', '状态', '计数'],
  },
  {
    name: 'meo.log',
    category: 'state_config',
    signature: 'meo.log(message, level = "info")',
    summary: '输出结构化运行日志到日志控制台与运行报告。',
    params: [
      { name: 'message', type: 'string', desc: '日志文本' },
      { name: 'level', type: '"info" | "warn" | "error" | "debug"', desc: '日志级别，默认 "info"' },
    ],
    returns: 'void',
    example: 'meo.log(`第 ${i + 1} 轮完成`, "info");',
    tags: ['log', '日志', '调试'],
  },

  // ── timing_control ──
  {
    name: 'meo.sleep',
    category: 'timing_control',
    signature: 'await meo.sleep(seconds)',
    summary: '可中断休眠（单位：秒）。支持运行暂停（F9）与立即停止（F10），严禁用 setTimeout 替代。',
    params: [{ name: 'seconds', type: 'number', desc: '等待秒数（如 0.3 表示 300ms）' }],
    returns: 'Promise<void>',
    example: 'await meo.sleep(0.5);',
    gotchas: '参数单位是【秒】，不是毫秒！写 500 会卡死 8 分钟。',
    tags: ['sleep', 'wait', 'delay', '等待', '延时'],
  },
  {
    name: 'meo.checkStop',
    category: 'timing_control',
    signature: 'meo.checkStop()',
    summary: '检查当前任务是否被用户中止；若已停止则立即抛出受控中止异常并清理按键。在密集循环中务必调用。',
    params: [],
    returns: 'void（中止时抛 StopSignal）',
    example: 'while (step < 50) {\n  meo.checkStop();\n  await meo.sleep(0.2);\n}',
    tags: ['stop', 'abort', '停止', '循环'],
  },
  {
    name: 'meo.phase',
    category: 'timing_control',
    signature: 'await meo.phase(name, async () => { ... })',
    summary: '为脚本逻辑阶段打点计时（GAP-66）：自动将阶段耗时汇总到 get_run_perf / watch_run 的 script_breakdown.phases，并自动刷新活跃心跳防止长循环误触发卡死暂停。',
    params: [
      { name: 'name', type: 'string', desc: '逻辑阶段名称（如 "open_panel" / "navigate" / "settle"）' },
      { name: 'fn', type: 'async () => any', desc: '该阶段要执行的异步逻辑函数' },
    ],
    returns: 'Promise<T>（透传 fn 返回值）',
    example: 'await meo.phase("navigate_target", async () => {\n  await meo.sleep(0.05);\n});',
    tags: ['phase', 'profile', 'perf', '性能剖析', '阶段打点', '心跳'],
  },
  {
    name: 'meo.runSubflow',
    category: 'timing_control',
    signature: 'await meo.runSubflow(flowId, overrides = {}, runOpts = {})',
    summary: '调用另一个蓝图或脚本子流程，支持传参覆写、跨会话执行（executionMode）与默认 Fail-Loud 异常传播（GAP-67）。',
    params: [
      { name: 'flowId', type: 'string', desc: '目标子流程 ID' },
      { name: 'overrides', type: 'object', desc: '覆写子流程的 options / params 键值对' },
      { name: 'runOpts', type: '{ executionMode?: "inherit"|"local"|"child_session", throwOnFail?: boolean }', desc: 'throwOnFail 默认 true（子流程失败立即抛错）；传 false 时返回 { ok: false, status, error, vars }' },
    ],
    returns: 'Promise<{ ok, status, steps, result, vars, error? }>',
    example: 'const res = await meo.runSubflow("flow_xxx", { retry_limit: 3 });\n// 直接获取脚本子流程 return 返回值（向下兼容 res.vars）：\nconst payload = res.result;\n// 显式容错调用：\nconst soft = await meo.runSubflow("flow_opt", {}, { throwOnFail: false });\nif (!soft.ok) meo.log(soft.error, "warn");',
    gotchas: '默认 throwOnFail=true，子流程报错或缺失时会直接终止主流程；若需自行降级处理请显式传 { throwOnFail: false }。',
    tags: ['subflow', '子流程', '跨会话', '模块复用', 'fail-loud'],
  },
  {
    name: 'meo.runLoop',
    category: 'timing_control',
    signature: 'await meo.runLoop(hz, tickFn, opts = {})',
    summary: '定频闭环控制循环（自动控频、计算 dtSec、响应暂停/停止并在退出时自动释放长按按键）。',
    params: [
      { name: 'hz', type: 'number', desc: '目标频率（如 10 表示 10Hz）' },
      { name: 'tickFn', type: 'async ({ tick, dtSec, elapsedSec, stop }) => void', desc: '每帧回调，调用 stop(reason) 正常结束' },
      { name: 'opts', type: '{ maxDurationSec?: number, maxTicks?: number }', desc: '超时保护（强烈建议设 maxDurationSec）' },
    ],
    returns: 'Promise<{ reason, ticks, elapsedSec }>',
    example: 'await meo.runLoop(10, async ({ tick, stop }) => {\n  if (tick >= 30) stop("done");\n}, { maxDurationSec: 15 });',
    tags: ['loop', '闭环', '控制循环', '定时器'],
  },
  {
    name: 'meo.pauseSelf',
    category: 'timing_control',
    signature: 'await meo.pauseSelf(reason = "")',
    summary: '主动暂停当前任务并通知用户介入（用户处理完按 F9 或点击继续即可无缝恢复执行）。',
    params: [{ name: 'reason', type: 'string', desc: '暂停提示说明' }],
    returns: 'Promise<void>',
    example: 'await meo.pauseSelf("检测到人工验证弹窗，处理完成后按 F9 继续");',
    tags: ['pause', '人工介入', '暂停'],
  },
  {
    name: 'meo.scheduleRun',
    category: 'timing_control',
    signature: 'await meo.scheduleRun({ flowId?, delaySec, reason?, conflict_policy?, wait_limit_sec? })',
    summary: '预约在指定秒数后自动再次运行本流程或指定流程（常用于定时冷却收菜/周期生产）。',
    params: [
      { name: 'delaySec', type: 'number', desc: '延迟秒数（如 1800 表示 30 分钟后）' },
      { name: 'flowId', type: 'string', desc: '目标流程 ID，留空表示预约当前流程' },
      { name: 'reason', type: 'string', desc: '预约原因（展示在自动任务中心）' },
      { name: 'conflict_policy', type: 'string', desc: '资源占用时 fail、skip 或限时 wait，仅在受理之前等待' },
      { name: 'wait_limit_sec', type: 'number', desc: 'wait 允许 1 至 86400 的整数秒，默认 60' },
    ],
    returns: 'Promise<{ ok, schedule }>',
    example: 'await meo.scheduleRun({ delaySec: 1800, reason: "30分钟后自动巡检" });',
    tags: ['schedule', '定时', '预约', '冷却'],
  },

  // ── input ──
  {
    name: 'meo.click',
    category: 'input',
    signature: 'await meo.click(x, y, opts = {})',
    summary: '按客户区参考坐标执行一次点击。fast:true 可跳过拟人前摇。本机 background_msg 可关闭模拟激活。posted 仅反映消息投递，effect="unverified" 表示应用响应待核实。详见 background_click_once 配方。',
    params: [
      { name: 'x, y', type: 'number', desc: '窗口客户区坐标（自动按 reference_width/height 换算）' },
      { name: 'opts', type: '{ mode?: "inherit"|"foreground"|"background_msg"|"cdp", inputMode?: string, input_mode?: string, activate?: boolean, button?: "left"|"right"|"middle", double?: boolean, hold?: number, after?: number, jitterPx?: number, fast?: boolean, settleMs?: number, doubleGapMs?: number, occlusionPolicy?: string, restoreBackground?: boolean }', desc: 'mode 默认继承，兼容同值域别名 inputMode、input_mode。多项冲突或通道非法会在点击前报错。hold/after 为秒，settleMs/doubleGapMs 为毫秒。jitterPx=0 精准落点。fast=true 默认 jitterPx=0、settleMs=8、hold=0.015，后台实际按住至少 25ms。occlusionPolicy 和 restoreBackground 仅用于前台。' },
      { name: 'opts.activate', type: 'boolean', desc: '后台消息默认 true，模拟激活与焦点消息。false 仅支持本机 background_msg，通道不符拒绝点击。foregroundBefore/After 为前台窗口句柄，cursorBefore/After 为屏幕坐标。Changed 只比较两个采样点，null 表示无法核实。应用仍可能自行激活。posted=null 表示旧助手投递未知，请检查目标状态，勿补点。' },
    ],
    returns: 'Promise<{ ok, screenX?, screenY?, penetrated?, mode?, rootHwnd?, targetHwnd?, localX?, localY?, activate?, posted?, effect?, foregroundBefore?, foregroundAfter?, foregroundChanged?, cursorBefore?, cursorAfter?, cursorChanged?, warning? }>',
    example: 'const receipt = await meo.click(960, 540, { mode: "background_msg", activate: false, jitterPx: 0 });\nmeo.log(receipt); // 之后只读核对预期状态，禁止补点',
    tags: ['click', '点击', '鼠标', 'fast', '极速点击', '后台', 'activate', '投递回执'],
  },
  {
    name: 'meo.drag',
    category: 'input',
    signature: 'await meo.drag(x1, y1, x2, y2, duration = 0.25, opts = {})',
    summary: '从 (x1, y1) 拖拽至 (x2, y2)。支持精确 1:1 直线拖拽与终点停顿防惯性滑动（holdEndMs）。',
    params: [
      { name: 'x1, y1, x2, y2', type: 'number', desc: '起止客户区坐标' },
      { name: 'duration', type: 'number', desc: '拖拽耗时（秒），默认 0.25' },
      { name: 'opts', type: '{ button?: "left"|"right", linear?: boolean, jitterPx?: number, holdEndMs?: number }', desc: '精准拖列表建议 { linear: true, jitterPx: 0, holdEndMs: 120 }' },
    ],
    returns: 'Promise<{ ok }>',
    example: 'await meo.drag(800, 600, 400, 600, 0.35, { linear: true, jitterPx: 0, holdEndMs: 100 });',
    tags: ['drag', '拖拽', '滑动', '列表'],
  },
  {
    name: 'meo.move',
    category: 'input',
    signature: 'await meo.move(x, y, duration = 0)',
    summary: '移动鼠标到指定客户区坐标。',
    params: [{ name: 'x, y', type: 'number', desc: '客户区坐标' }, { name: 'duration', type: 'number', desc: '平滑移动耗时（秒）' }],
    returns: 'Promise<{ ok }>',
    example: 'await meo.move(640, 360, 0.12);',
    tags: ['move', '鼠标移动', '悬停'],
  },
  {
    name: 'meo.moveRelative',
    category: 'input',
    signature: 'await meo.moveRelative(dx, dy, opts = {})',
    summary: '发送相对鼠标增量（RawInput / PointerLock 3D 视角转向专用）。',
    params: [
      { name: 'dx, dy', type: 'number', desc: '水平/垂直像素增量（右正左负、下正上负）' },
      { name: 'opts', type: '{ duration?: number, steps?: number }', desc: '分步平滑耗时（秒）与步数' },
    ],
    returns: 'Promise<{ ok }>',
    example: 'await meo.moveRelative(180, 0, { duration: 0.08, steps: 8 });',
    tags: ['moveRelative', '视角', '3D转向', '镜头'],
  },
  {
    name: 'meo.scroll',
    category: 'input',
    signature: 'await meo.scroll(amount, x = null, y = null, horizontal = false)',
    summary: '在指定坐标滚动鼠标滚轮（正数向上，负数向下）。',
    params: [
      { name: 'amount', type: 'number', desc: '滚动格数（如 -3 向下滚 3 格）' },
      { name: 'x, y', type: 'number | null', desc: '可选目标客户区坐标' },
    ],
    returns: 'Promise<{ ok }>',
    example: 'await meo.scroll(-4, 960, 540);',
    tags: ['scroll', '滚轮', '翻页'],
  },
  {
    name: 'meo.key',
    category: 'input',
    signature: 'await meo.key(key, opts = {})',
    summary: '发送单键按键（默认使用硬件扫描码 scancode，兼容 3D 引擎）。',
    params: [
      { name: 'key', type: 'string', desc: '英文小写键名：esc / enter / space / tab / f1 / w / 1 / up' },
      { name: 'opts', type: '{ mode?: "tap"|"down"|"up", hold?: number, times?: number, after?: number }', desc: 'hold/after 单位秒' },
    ],
    returns: 'Promise<{ ok }>',
    example: 'await meo.key("esc", { after: 0.3 });',
    tags: ['key', '按键', '键盘'],
  },
  {
    name: 'meo.holdKey',
    category: 'input',
    signature: 'await meo.holdKey(key, durationMs)',
    summary: '持续按住按键指定毫秒数后自动松开（异常退出时引擎也会强制自动释放，绝不卡键）。',
    params: [
      { name: 'key', type: 'string', desc: '键名，如 "w" / "shift"' },
      { name: 'durationMs', type: 'number', desc: '按住时长（毫秒，如 350）' },
    ],
    returns: 'Promise<{ ok }>',
    example: 'await meo.holdKey("w", 500);',
    gotchas: 'holdKey 第二参数单位是【毫秒】，不同于 meo.sleep 的秒。',
    tags: ['holdKey', '长按', '移动'],
  },
  {
    name: 'meo.combo',
    category: 'input',
    signature: 'await meo.combo(combo, hold = 0.05)',
    summary: '发送组合热键（如 "ctrl+c"、"alt+f4"）。',
    params: [{ name: 'combo', type: 'string', desc: '加号分隔组合键' }, { name: 'hold', type: 'number', desc: '按住秒数' }],
    returns: 'Promise<{ ok }>',
    example: 'await meo.combo("ctrl+a");',
    tags: ['combo', '快捷键', '组合键'],
  },
  {
    name: 'meo.typeText',
    category: 'input',
    signature: 'await meo.typeText(text, interval = 0.02)',
    summary: '输入文本字符串（支持中英文）。',
    params: [{ name: 'text', type: 'string', desc: '待输入文本' }, { name: 'interval', type: 'number', desc: '字符间隔（秒）' }],
    returns: 'Promise<{ ok }>',
    example: 'await meo.typeText("hello_123");',
    tags: ['typeText', '输入文字', '打字'],
  },
  {
    name: 'meo.getKeyStates',
    category: 'input',
    signature: 'await meo.getKeyStates(keys)',
    summary: '读取指定按键当前的物理按下状态映射。',
    params: [{ name: 'keys', type: 'string[]', desc: '键名数组，如 ["w", "space", "shift"]' }],
    returns: 'Promise<Record<string, boolean>>',
    example: 'const ks = await meo.getKeyStates(["space", "shift"]);',
    tags: ['getKeyStates', '按键状态'],
  },

  // ── vision_fast ──
  {
    name: 'meo.capture',
    category: 'vision_fast',
    signature: 'await meo.capture(fresh = true, opts = null)',
    summary: '截取目标窗口客户区。窗口源提供 requested_backend、effective_backend、fallback_reason、hdr_to_sdr、source_frame。WGC 的 session 变化时重置基线，reused 帧不能作为新证据。',
    params: [
      { name: 'fresh', type: 'boolean', desc: 'true 绕过脚本缓存。WGC 帧池未更新时仍可能读到上一帧，检查 source_frame.reused 和 seq。false 允许复用 data_cache_ms 内截图。' },
      { name: 'opts', type: '{ mode?: "auto"|"fast_screen"|"wgc"|"wgc_hdr"|"dxgi"|"screencast"|"background"|"printwindow" }', desc: '可选采集模式覆盖，留空继承流程设置' },
    ],
    returns: 'Promise<{ captureId, width, height, requested_backend?, effective_backend?, fallback_reason?, hdr_to_sdr?, source_frame?: null | { session, seq, timestamp_ms, age_ms, reused, cold_start } }>',
    example: 'const cap = await meo.capture(true); meo.log(JSON.stringify([cap.effective_backend, cap.fallback_reason, cap.source_frame]));',
    tags: ['capture', '截屏', '抓帧'],
  },
  {
    name: 'meo.withFrame',
    category: 'vision_fast',
    signature: 'await meo.withFrame([opts], async (frame) => { ... })',
    summary: '单帧多特征共享作用域（GAP-153，对标 next_frame）：入口只抓 1 帧，回调内通过 frame.scan / frame.findImage / frame.ocr / frame.findText / frame.detectOnnx / frame.runPipeline / frame.matchTemplates / frame.colorRatio / frame.checkPixels / frame.findColor / frame.readPixel / frame.hsvBlobAnalyze / frame.featureMatch 全链路零重抓复用同一帧（自动双向虚拟坐标缩放），退出或异常时自动释放原生帧句柄。',
    params: [
      { name: 'opts', type: '{ fresh?: boolean, mode?: string, captureId?: number, release?: boolean }', desc: '可选配置（也可省略直接传回调函数）；传 captureId 时借用外部帧且退出时不释放；release=false 可保留帧句柄' },
      { name: 'fn', type: 'async (frame) => T', desc: '必填异步回调，接收绑定了当前 captureId 的单帧句柄对象（含 captureId、width、height、released 及全套单帧感知方法）' },
    ],
    returns: 'Promise<T>',
    example: 'await meo.withFrame({ mode: "fast_screen" }, async (frame) => {\n  const s = await frame.scan([{ id: "bar", kind: "color_ratio", region: "100,100,200,40", color: "#ffffff", tolerance: 25 }]);\n  if (s.results.bar.matched) {\n    const t = await frame.findText("确认", { region: "700,750,500,120", fast: true });\n    if (t.found) await meo.click(t.x, t.y);\n  }\n});',
    gotchas: '1) 严禁把 frame 对象泄漏到回调外继续调用（退出时句柄已自动释放，回调外调用会直接 Fail-Loud 抛错）。2) frame.scan 复用整帧时不支持再传外层 region，请在各条规则内设置 region。3) 轮询循环内对同一帧做多特征判断（如 scan + findImage + findText + detectOnnx）应优先包在 meo.withFrame 内，消除多次截屏开销。',
    tags: ['withFrame', 'next_frame', '单帧复用', '同帧多特征', '零重抓', 'captureId', '性能优化', 'GAP-153'],
  },
  {
    name: 'meo.readPixel',
    category: 'vision_fast',
    signature: 'await meo.readPixel(x, y, opts = {})',
    summary: '读取单个坐标的 RGB 与十六进制颜色（<1ms），支持 captureId 复用已抓帧。',
    params: [
      { name: 'x, y', type: 'number', desc: '客户区参考坐标' },
      { name: 'opts', type: '{ captureId?: number, fresh?: boolean }', desc: '传入 captureId 复用已抓帧' },
    ],
    returns: 'Promise<{ r, g, b, hex }>',
    example: 'const p = await meo.readPixel(950, 740);',
    tags: ['pixel', '取色', '颜色', 'captureId'],
  },
  {
    name: 'meo.checkPixels',
    category: 'vision_fast',
    signature: 'await meo.checkPixels(points, mode = "all", opts = {})',
    summary: '极速多点像素颜色校验（<1ms），支持 captureId 复用已抓帧，最适合判断界面状态、按钮高亮、血条/状态灯。',
    params: [
      { name: 'points', type: 'string | Array', desc: '多行或分号分隔 "x,y,#RRGGBB,容差"，如 "950,740,#520800,25;980,740,#ffffff,20"' },
      { name: 'mode', type: '"all" | "any" | { mode?, captureId?, fresh? }', desc: '全部命中还是任一命中（也可直接传选项对象）' },
      { name: 'opts', type: '{ captureId?: number, fresh?: boolean }', desc: '传入 captureId 复用已抓帧' },
    ],
    returns: 'Promise<{ matched, matchedCount, totalCount, samples }>',
    example: 'const px = await meo.checkPixels("950,740,#ffbe0a,25;1020,740,#222222,20", "all");',
    tags: ['checkPixels', '多点取色', '状态检测', '极速', 'captureId'],
  },
  {
    name: 'meo.colorRatio',
    category: 'vision_fast',
    signature: 'await meo.colorRatio(color, region, opts = {})',
    summary: '计算指定区域内目标颜色占比与质心坐标（<1ms），支持 captureId 复用已抓帧，适合检测高亮条、红点、进度条、品质光效。',
    params: [
      { name: 'color', type: 'string', desc: '目标颜色 "#RRGGBB"' },
      { name: 'region', type: 'string', desc: '"x,y,w,h" 区域字符串' },
      { name: 'opts', type: '{ tolerance?: number, minRatio?: number, minCount?: number, captureId?: number, fresh?: boolean }', desc: 'tolerance 默认 25，minRatio 范围 0~1；传 captureId 可在同帧对找图候选框做二次色比核验' },
    ],
    returns: 'Promise<{ found, ratio, count, centerX, centerY }>',
    example: 'const cr = await meo.colorRatio("#ffbe0a", "780,650,360,30", { tolerance: 30, minRatio: 0.03 });',
    tags: ['colorRatio', '色比', '颜色占比', '进度条', '红点', 'captureId'],
  },
  {
    name: 'meo.scan',
    category: 'vision_fast',
    signature: 'await meo.scan(rules, opts = {})',
    summary: '单帧并发批量评估多条实时视觉传感器（支持 pixels/color_ratio/find_color/template/diff/bar_fill/radial_fill/hsv_ratio/hsv_blobs/flash_spike），支持传入 opts.captureId 复用已有帧，也支持 ephemeral:false 吐出 captureId 供后续 OCR/ONNX 复用；template 规则支持 maxResults(1~20)、maskAsset、minPeakDistance 与 feature。',
    params: [
      { name: 'rules', type: 'Array<{ id, kind, ... } | { id, when: { kind, ... } }>', desc: 'id 唯一，外层 kind 与 when 互斥。template 规则支持 asset、maskAsset、threshold、scales、grayscale、feature(color|gray|gradient)、maxResults(1~20，返回 all 候选数组)与 minPeakDistance。像素点须完整采样，容差 0~255。缺模板、缺项或检测异常会报错。' },
      { name: 'opts', type: '{ mode?: "auto"|"fast_screen"|"wgc"|"wgc_hdr"|"dxgi"|"screen"|"printwindow", ephemeral?: boolean, region?: string, captureId?: number }', desc: '传 captureId 时复用已抓帧零重抓（此时不能同时传外层 region，请在各规则内设 region）；ephemeral: false 时返回值带 captureId 可继续传给 ocr/detectOnnx；高频纯扫描推荐 { mode: "fast_screen", ephemeral: true }（1–5ms）。' },
    ],
    returns: 'Promise<{ results, captureId?, capture_ms, total_ms, width, height, roi_width, roi_height, requested_backend?, effective_backend?, fallback_reason?, hdr_to_sdr?, source_frame?: null | { session, seq, timestamp_ms, age_ms, reused, cold_start } }>',
    example: 'const { results, capture_ms } = await meo.scan([\n  { id: "bar", kind: "bar_fill", region: "800,1010,320,14", color: "#ffffff", tolerance: 45 },\n  { id: "ring", kind: "radial_fill", cx: 1665, cy: 1007, rInner: 30, rOuter: 38, hMin: 185, hMax: 230, sMin: 35, vMin: 55 },\n  { id: "targets", kind: "hsv_blobs", region: "260,120,1400,620", hMin: 345, hMax: 15, sMin: 55, vMin: 55, minArea: 120, minAspect: 2.2 },\n  { id: "spike", kind: "flash_spike", slot: "alert", region: "360,180,1200,660", hMin: 32, hMax: 58, sMin: 35, vMin: 78 },\n], { mode: "fast_screen", ephemeral: true });',
    gotchas: '传 opts.captureId 复用已有帧时不可同时指定外层 opts.region；需要单帧里混用 scan + OCR + ONNX 时，首选 meo.withFrame 自动管理帧释放。',
    tags: ['scan', '批量检测', '单帧', '实时', 'bar_fill', 'radial_fill', 'hsv_blobs', 'flash_spike', 'captureId', 'maxResults', 'maskAsset'],
  },
  {
    name: 'meo.vision.measureBar',
    category: 'vision_fast',
    signature: 'await meo.vision.measureBar(region, opts = {})',
    summary: '亚毫秒级线性进度条/状态条填充比例读取（自动穿透覆盖文字间隙，支持 RGB 或 HSV 颜色谓词与水平/垂直方向）。',
    params: [
      { name: 'region', type: 'string', desc: '进度条区域 "x,y,w,h"' },
      { name: 'opts', type: '{ color?, tolerance?, hMin?, hMax?, sMin?, vMin?, orientation?: "horizontal"|"vertical", direction?: "ltr"|"rtl"|"btt"|"ttb", minFillRatio?: number, maxFillRatio?: number, minSliceCoverage?: number, gapTolerance?: number }', desc: '填充色、方向与阈值参数（显式传低 minFillRatio 如 0.003 可追踪宽条至 <1% 残量，GAP-118）' },
    ],
    returns: 'Promise<{ found, matched, active, fillRatio, coverageRatio, filledSpan, totalSpan }>',
    example: 'const bar = await meo.vision.measureBar("840,1016,295,12", { color: "#ffffff", tolerance: 45 });\nmeo.log(`当前比例：${Math.round(bar.fillRatio * 100)}%`);',
    tags: ['measureBar', 'bar_fill', '进度条', '血条', '能量条', '比例'],
  },
  {
    name: 'meo.vision.measureRadial',
    category: 'vision_fast',
    signature: 'await meo.vision.measureRadial(opts = {})',
    summary: '亚毫秒级环形充能/冷却盘占比与中心亮度读取（圆环扇区采样 + 内部核心亮度 innerMeanV，区分就绪高亮与冷却变暗）。',
    params: [
      { name: 'opts', type: '{ cx, cy, rInner, rOuter, sectors?, hMin?, hMax?, sMin?, vMin?, color?, tolerance?, minFillRatio?, minInnerV? }', desc: '圆心、内外半径与色彩阈值（也可用 region 推导圆心）' },
    ],
    returns: 'Promise<{ found, matched, fillRatio, full, meanV, meanS, innerMeanV, innerMeanS }>',
    example: 'const rad = await meo.vision.measureRadial({ cx: 1665, cy: 1007, rInner: 30, rOuter: 38, hMin: 35, hMax: 60, sMin: 30, vMin: 75 });',
    tags: ['measureRadial', 'radial_fill', '环形', '冷却', '充能', '仪表盘'],
  },
  {
    name: 'meo.vision.hsvRatio',
    category: 'vision_fast',
    signature: 'await meo.vision.hsvRatio(region, opts = {})',
    summary: '光照鲁棒的 HSV 颜色占比与均值亮度/饱和度检测（支持红区色相环绕如 hMin:345, hMax:15）。',
    params: [
      { name: 'region', type: 'string', desc: '"x,y,w,h" 区域' },
      { name: 'opts', type: '{ hsvSpace?: "std"|"opencv", hMin, hMax, sMin, sMax?, vMin, vMax?, step?, minRatio?, minCount? }', desc: 'std 空间为 H:0..360, S:0..100, V:0..100' },
    ],
    returns: 'Promise<{ found, matched, ratio, count, meanV, meanS, centerX, centerY }>',
    example: 'const red = await meo.vision.hsvRatio("300,120,1300,500", { hMin: 345, hMax: 15, sMin: 55, vMin: 55, step: 2 });',
    tags: ['hsvRatio', 'hsv_ratio', 'HSV', '色比', '发光检测'],
  },
  {
    name: 'meo.hsvBlobAnalyze',
    category: 'vision_fast',
    signature: 'await meo.hsvBlobAnalyze(opts)',
    summary: '原生 HSV 颜色掩膜连通域分析 + PCA 主轴航向角计算（小地图箭头朝向、高亮目标聚类专用；支持 captureId 复帧与自动虚拟坐标换算）。',
    params: [
      { name: 'opts', type: '{ region, hsvSpace?: "opencv"|"std", hMin, hMax, sMin, sMax?, vMin, vMax?, minArea?: number, captureId?: number, sourceKey?: string }', desc: 'HSV 阈值范围与最小面积；传 captureId 复用已抓帧，传 sourceKey 保持原图像素坐标' },
    ],
    returns: 'Promise<{ found, x, y, area, headingDeg?, blobs }>',
    example: 'const blob = await meo.hsvBlobAnalyze({ region: "20,20,220,220", hsvSpace: "opencv", hMin: 12, hMax: 42, sMin: 100, vMin: 185, minArea: 24 });',
    tags: ['hsv', '色块', '连通域', '航向', '小地图', 'captureId'],
  },

  // ── vision_ocr ──
  {
    name: 'meo.findText',
    category: 'vision_ocr',
    signature: 'await meo.findText(query, opts = {})',
    summary: '在指定区域内执行本地 PaddleOCR ONNX 文字查找（自动路由 fast/accurate/vlm；GAP-68 支持去空白归一化与模糊容错；GAP-153 新增 fast:true 单次直通模式消除轮询阴性帧 3× 重试开销）。',
    params: [
      { name: 'query', type: 'string | RegExp | string[]', desc: '目标文字、正则表达式或候选词数组' },
      { name: 'opts', type: '{ region?: string, scale?: number, fast?: boolean, maxRetries?: number, preprocess?: "auto"|"none"|"invert_contrast"|"contrast", normalizeWhitespace?: boolean, fuzzy?: number, profile?: "auto"|"fast"|"accurate"|"vlm", captureId?: number, fresh?: boolean }', desc: '高频轮询务必传 fast: true（等价 preprocess:"none" + maxRetries:0，未命中仅跑 1 次 OCR）；默认 preprocess:"auto" 在未命中时会额外重试反色/高对比度共最多 3 次。normalizeWhitespace 默认 true，fuzzy 设为 0.6~0.85 可启用滑窗 Levenshtein 模糊容错' },
    ],
    returns: 'Promise<{ found, x, y, text, fuzzyScore, line, lines }>',
    example: 'const btn = await meo.findText("确认领取", { region: "700,750,520,180", scale: 2, fast: true, fuzzy: 0.67 });\nif (btn.found) await meo.click(btn.x, btn.y);',
    gotchas: '高频循环/走位轮询中调用 meo.findText 时务必传 { fast: true } 或 { preprocess: "none" }，否则在 90%+ 未命中帧上默认 preprocess:"auto" 会连续跑 3 遍 OCR（原图 + 反色 + 高对比度）导致单帧延迟暴涨 3 倍！更推荐在 meo.withFrame 内先用 1ms scan/colorRatio 粗筛再调 frame.findText(..., { fast: true })。',
    tags: ['ocr', 'findText', '找字', '识别文字', 'fuzzy', '模糊匹配', 'fast', 'captureId'],
  },
  {
    name: 'meo.ocr',
    category: 'vision_ocr',
    signature: 'await meo.ocr(region = "", opts = {})',
    summary: '读取指定区域的全部 OCR 文本行及坐标框，支持三档按需路由（GAP-94）：默认 fast（v4 高速）/ accurate（v5 高精度抗小字与艺术字）/ vlm（开源多模态大模型低频语义理解）。',
    params: [
      { name: 'region', type: 'string', desc: '"x,y,w,h" 识别区域' },
      { name: 'opts', type: '{ scale?: number, pad?: number, lang?: string, preprocess?: string, profile?: "auto"|"fast"|"accurate"|"vlm", prompt?: string, strictProfile?: boolean, singleLine?: boolean, captureId?: number, fresh?: boolean }', desc: 'singleLine=true 时显式识别单行。get_ocr_status 的 ready 表示含检测模型，singleLineReady 表示可识别单行。scale 推荐 2~3，profile 默认 fast，复杂中文/艺术字阶段可传 "accurate"，疑难语义页可传 "vlm" 并配 prompt' },
    ],
    returns: 'Promise<Array<{ text, x, y, left, top, width, height, score }> & { ok, lines, text }>',
    example: 'const res = await meo.ocr("400,120,600,300", { scale: 2, profile: "accurate" });',
    tags: ['ocr', '文字识别', '读文本', 'v4', 'v5', 'vlm', 'ocrProfile'],
  },
  {
    name: 'meo.withOcrProfile',
    category: 'vision_ocr',
    signature: 'await meo.withOcrProfile(profile, fn)',
    summary: '在异步作用域内临时切换 OCR 档位（GAP-94：如某复杂中文界面阶段统一切换为 "accurate" PP-OCRv5），跳出作用域或抛错时自动恢复默认 fast 档。',
    params: [
      { name: 'profile', type: '"auto" | "fast" | "accurate" | "vlm"', desc: '目标 OCR 档位（复杂阶段用 "accurate"，高频常规保持 "fast"）' },
      { name: 'fn', type: '() => Promise<T>', desc: '需要以该档位执行的异步阶段逻辑' },
    ],
    returns: 'Promise<T>',
    example: 'const title = await meo.withOcrProfile("accurate", async () => {\n  const hit = await meo.findText("建筑管理");\n  return hit.text;\n});',
    tags: ['ocr', 'withOcrProfile', 'v5', 'accurate', '作用域'],
  },
  {
    name: 'meo.vision.readText',
    category: 'vision_ocr',
    signature: 'await meo.vision.readText(region = "", opts = {})',
    summary: '按指定档位（fast / accurate / vlm）读取区域文本，支持为 vlm 传入自定义结构化提取提示词 prompt（GAP-94）。',
    params: [
      { name: 'region', type: 'string', desc: '"x,y,w,h" 区域，留空识别全屏' },
      { name: 'opts', type: '{ profile?: "auto"|"fast"|"accurate"|"vlm", prompt?: string, strictProfile?: boolean, scale?: number, pad?: number, preprocess?: string, fresh?: boolean }', desc: '复杂艺术字/小字传 profile: "accurate"；疑难弹窗低频语义提取传 profile: "vlm" + prompt' },
    ],
    returns: 'Promise<{ ok, text, lines, profile }>',
    example: 'const res = await meo.vision.readText("100,80,800,400", { profile: "accurate" });\nmeo.log(res.text);',
    tags: ['readText', 'ocr', 'vlm', 'accurate', '语义识别'],
  },
  {
    name: 'meo.ocrBatch',
    category: 'vision_ocr',
    signature: 'await meo.ocrBatch(regions, opts = {})',
    summary: '单帧多 ROI 批量 OCR（GAP-68）：只抓拍一次画面，在满足同配置条件时自动合并外包矩形做单次 OCR 并按坐标精确分桶，大幅压缩多区域 OCR 延迟。',
    params: [
      { name: 'regions', type: 'Record<string, string | { region, scale?, preprocess?, lang? }>', desc: '命名区域字典，如 { title: "100,40,400,80", btn: "1400,900,360,120" }' },
      { name: 'opts', type: '{ singlePass?: boolean, scale?: number, preprocess?: string, captureId?: number, fresh?: boolean }', desc: 'singlePass 默认 true（合并外包矩形单次 OCR 分桶）；传 false 时复用同帧逐 ROI 识别' },
    ],
    returns: 'Promise<Record<string, Array<OcrLine> & { ok, lines, text }>>',
    example: 'const batch = await meo.ocrBatch({ header: "40,20,500,80", footer: "1200,920,600,120" });\nmeo.log(batch.header.text);',
    tags: ['ocrBatch', '批量ocr', '单帧', '性能优化'],
  },
  {
    name: 'meo.vision.readNumber',
    category: 'vision_ocr',
    signature: 'await meo.vision.readNumber(region, opts = {})',
    summary: '增强型抗截断数值读取（GAP-68 / GAP-90：扩展数字形近纠错 O/D/Q->0、I/l/|/!->1、Z->2、S/$->5、G->6、T->7、B/&/g->8；小框自动留白 pad=16 防暗边框截断；支持同帧多 ROI 兜底 fallbackRegions、预期参考值与合理变动窗 expected/maxDelta、模糊校准 fuzzyExpected 及图标孤立零过滤）。',
    params: [
      { name: 'region', type: 'string', desc: '"x,y,w,h" 数字所在窄区域（优先不含外框暗边的洁净内区）' },
      { name: 'opts', type: '{ scale?: number, pad?: number, preprocess?: "auto"|"none"|"invert_contrast", pattern?: string, min?: number, max?: number, expected?: number, maxDelta?: number, fuzzyExpected?: boolean, fallbackRegions?: string[], preferLongest?: boolean, ignoreLeadingZeroIcon?: boolean, minX?: number, preferLast?: boolean, defaultValue?: number }', desc: '小框(w<=160,h<=60)未传 pad 时自动留白 16px；传 expected+maxDelta 可自动过滤 838->83 类截断误读并触发同帧 fallbackRegions/反色重试' },
    ],
    returns: 'Promise<number | null>',
    example: 'const balance = await meo.vision.readNumber("1104,95,77,20", { scale: 3, fallbackRegions: ["1098,86,98,42"], expected: lastVal, maxDelta: 12, fuzzyExpected: true });',
    tags: ['readNumber', '读数字', 'ocr', '数量', '防图标噪声', '防截断', 'maxDelta'],
  },
  {
    name: 'meo.vision.countSlots',
    category: 'vision_fast',
    signature: 'await meo.vision.countSlots({ region, count, color|hsv, direction?, tolerance?, minRatio?, insetRatio?, mode?, retries?, retryDelaySec? })',
    summary: '单帧分段槽位/刻度格计数原语（GAP-91）：自动将水平或垂直进度格区域等分为 N 格并按 insetRatio 内缩中心采样核心区（抗格间边框与 ±12px DPI 偏移），通过单次原生 scan 批处理在 1 帧 1 次 IPC 内完成全部 N 格激活计数（<2ms），支持连续计数（抗后段粒子飞溅）与总激活计数及过渡帧自动重试。',
    params: [
      { name: 'opts', type: '{ region: string, count: number, color?: string, hsv?: { hsvSpace?, hMin, hMax, sMin, sMax, vMin, vMax }, direction?: "horizontal"|"vertical", tolerance?: number, minRatio?: number, insetRatio?: number, crossInsetRatio?: number, mode?: "contiguous"|"total", retries?: number, retryDelaySec?: number, requireAtLeast?: number }', desc: 'region 覆盖完整 N 格范围；color 与 hsv 二选一；mode="contiguous" 从首格起连续计数免疫后段杂色干扰' },
    ],
    returns: 'Promise<{ ok, count, totalActive, contiguousActive, activeIndices, ratios, regions, attempts }>',
    example: 'const bar = await meo.vision.countSlots({ region: "738,636,405,32", count: 10, color: "#ffbe0a", tolerance: 42, minRatio: 0.18, mode: "contiguous", retries: 2 });\nmeo.log(`当前激活格数: ${bar.count}/10`);',
    tags: ['countSlots', '分段进度条', '槽位计数', '格数', 'scan', '色比'],
  },
  {
    name: 'meo.readRatio',
    category: 'vision_ocr',
    signature: 'await meo.readRatio(region = "", opts = {})',
    summary: '结构化进度比值识别（GAP-68）：自动提取 "cur/total"（如 "13/15"、"21/30"），内置易混字纠错（"13/1S" -> 13/15），并支持按分母集合 denoms 一次提取多条任务进度。',
    params: [
      { name: 'region', type: 'string', desc: '"x,y,w,h" 进度文本所在区域' },
      { name: 'opts', type: '{ expectedTotal?: number, minTotal?: number, maxTotal?: number, denoms?: number[], scale?: number, preprocess?: "auto"|"none", captureId?: number }', desc: '传入 denoms: [15, 30] 时返回 byDenom[15] 与 byDenom[30]' },
    ],
    returns: 'Promise<{ found, current, total, ratio, raw, byDenom?, lines }>',
    example: 'const prog = await meo.readRatio("600,400,600,400", { denoms: [15, 30] });\nconst mainDone = (prog.byDenom?.[15]?.current || 0) >= 15;',
    tags: ['readRatio', '进度', '分母', 'ocr', '计数'],
  },
  {
    name: 'meo.vision.readKeyHint',
    category: 'vision_ocr',
    signature: 'await meo.vision.readKeyHint(labelPattern, opts = {})',
    summary: '通用 HUD 按键提示自适应读取（GAP-102）：支持两种模式——① 传动作标签正则/字符串（如 "骑乘" / "交互"），自动识别行内、相邻或紧贴右侧/左侧亮色键帽；② 传 labelPattern=null 并指定 opts.region，直接对技能栏等固定键帽框做紧裁剪二次放大 OCR 识别，自动适配玩家改键。',
    params: [
      { name: 'labelPattern', type: 'string | RegExp | Array<string|RegExp> | null', desc: '动作标签匹配规则；传 null / "" 且提供 opts.region 时进入直接键帽框识别模式（direct_crop）' },
      { name: 'opts', type: '{ region?: string, side?: "right"|"left"|"below"|"above"|"auto", fallbackKey?: string, scale?: number, minScore?: number, tightCrop?: boolean, badgeWidth?: number, badgeHeight?: number, maxGapPx?: number, fresh?: boolean, ocrProfile?: "fast"|"accurate"|"vlm", allowMouse?: boolean, guardConfusables?: boolean, confusableMinScore?: number, samples?: number, sampleIntervalMs?: number }', desc: '默认 side="right"、tightCrop=true、guardConfusables=true（提供 fallbackKey 时自动对 Q/O/0、I/L/1、S/5、Z/2 等视觉易混淆单字符做同帧反色/高精度复核，避免亮背景误读）；支持 samples(1~5) 多帧众数投票' },
    ],
    returns: 'Promise<{ found: boolean, key: string, source: "inline"|"neighbor"|"tight_crop"|"direct_crop"|"confusable_recheck"|"confusable_fallback"|"fallback"|"none"|"dry_run", labelMatched: string, rawText: string, score?: number, badgeRegion?: string, confusableGuarded?: boolean, recoveredFrom?: string, votes?: object }>',
    example: 'const hint = await meo.vision.readKeyHint([/^骑乘$/, /开启骑乘轮盘/], { region: "1560,600,340,260", side: "right", fallbackKey: meo.param.mount_key || "v" });\nconst slotKey = await meo.vision.readKeyHint(null, { region: "1620,1024,48,34", fallbackKey: "q" });',
    pitfalls: ['单字母亮底键帽（如 [T]/[Q]/[E]/[R]）在大区域 OCR 中常被漏检，直接键帽模式传紧凑 region + 同帧 fresh:false 批量读取可兼顾速度与准确率。'],
    tags: ['readKeyHint', '改键', '按键提示', '键帽识别', '键位适配', 'HUD', 'keybind', 'ocr'],
  },

  // ── vision_template ──
  {
    name: 'meo.findImage',
    category: 'vision_template',
    signature: 'await meo.findImage(assetName, opts = {})',
    summary: '在当前画面或区域中查找素材库模板图（自动适配双层视觉加速、captureId 复帧与跨分辨率缩放）。',
    params: [
      { name: 'assetName', type: 'string', desc: '使用 list_assets 的原始文件名（如 "btn_start.png"）。实机和 eval_flow_snippet 共用素材库，拒绝路径或改写后的别名，素材缺失报错，正常未命中返回 found=false。' },
      { name: 'opts', type: '{ region?: string, threshold?: number, scales?: string, maxResults?: number, minPeakDistance?: number, maskAsset?: string, feature?: "color"|"gray"|"gradient", grayscale?: boolean, autoMask?: boolean, captureId?: number, sourceKey?: string, fresh?: boolean }', desc: 'threshold 推荐 0.72~0.85；传 captureId 可零重抓复用同帧，传 maxResults>1 返回 all 候选列表供二次验证' },
    ],
    returns: 'Promise<{ found, x, y, centerX, centerY, score, count, all }>',
    example: 'const hit = await meo.findImage("btn_confirm.png", { region: "600,600,720,380", threshold: 0.78 });\nif (hit.found) await meo.click(hit.centerX, hit.centerY);',
    tags: ['findImage', '找图', '模板匹配', '图标', 'captureId', 'maxResults', 'maskAsset'],
  },
  {
    name: 'meo.vision.findIconVerified',
    category: 'vision_template',
    signature: 'await meo.vision.findIconVerified(assetName, opts = {})',
    summary: '多线索验证找图（支持多候选遍历 / maskAsset 前景掩膜 / proposeByHsv 色彩优先提案 + 多通道 HSV 颜色门控 + 多预处理邻域 OCR 验证，自动对齐 coordRef 虚拟坐标空间，彻底消除背景误报与漏检）。',
    params: [
      { name: 'assetName', type: 'string', desc: '素材库文件名（使用 proposeByHsv 色彩优先提案时可传 ""）' },
      { name: 'opts', type: '{ region?, threshold?, scales?, maxResults?, maskAsset?, proposeByHsv?: { hMin, hMax, sMin, vMin, minArea, maxArea, minWidth, maxWidth, minHeight, maxHeight, maxBlobs }, colorGates?: Array<{ name, hMin, hMax, sMin, vMin, minRatio, minPixels }>, ocrCheck?: { regex, offsetX, offsetY, width, height, scale, pad, preprocess: string|string[], requireMatch, strongBypass }, excludeBoxes?: Array }', desc: '多维验证条件；多候选自动逐一验证直到首个通过全部门控；ocrCheck.preprocess 支持数组如 ["invert_contrast","auto"]' },
    ],
    returns: 'Promise<{ found, x, y, centerX, centerY, score, gates, ocrText, ocrMatch, candidateCount, reason }>',
    example: 'const hit = await meo.vision.findIconVerified("", { region: "192,65,1536,864", proposeByHsv: { hMin: 108, hMax: 162, sMin: 55, vMin: 135, minArea: 120, maxWidth: 64, maxHeight: 68 }, colorGates: [{ name: "warm", hMin: 8, hMax: 38, sMin: 85, vMin: 145, minRatio: 0.032 }], ocrCheck: { regex: /(\\d{1,3})\\s*m/i, preprocess: ["invert_contrast", "auto"], requireMatch: true, strongBypass: false } });',
    tags: ['findIconVerified', '多线索', '防误报', '找图', 'proposeByHsv', '多候选'],
  },
  {
    name: 'meo.vision.findRingVerifiedBlob',
    category: 'vision_template',
    signature: 'await meo.vision.findRingVerifiedBlob({ region, coreHsv, excludeRegions?, ringHsv?, ringRadiusPx?, minRingRatio?, maxBlobs?, scoreFn? })',
    summary: '带 UI 区域遮罩排除与外环对比度校验的通用色块/3D 信标检测器（GAP-87）：单次批处理过滤小地图/头像栏等排除矩形并校验外圈深浅色环，免疫高光背景误报。',
    params: [
      { name: 'opts', type: '{ region, coreHsv, excludeRegions?, ringHsv?, ringRadiusPx?, minRingRatio?, minAspect?, maxAspect?, maxWidth?, maxHeight?, preferX?, preferY?, scoreFn? }', desc: '光心色域、UI 排除矩形与外环校验参数' },
    ],
    returns: 'Promise<{ found, x, y, w, h, area, ringRatio, candidates }>',
    example: 'const hit = await meo.vision.findRingVerifiedBlob({ region: "90,140,1420,580", coreHsv: { hMin: 168, hMax: 204, sMin: 18, vMin: 74, minArea: 32, maxArea: 360 }, excludeRegions: [[0,0,215,205]], ringHsv: { vMax: 46 }, ringRadiusPx: 11, minRingRatio: 0.2 });',
    tags: ['findRingVerifiedBlob', '3D信标', '外环校验', '遮罩排除', 'hsv_blobs'],
  },
  {
    name: 'meo.vision.detectCardStrip',
    category: 'vision_template',
    signature: 'await meo.vision.detectCardStrip(catalog, opts = {})',
    summary: '单帧批量识别横向/网格卡片条（如道具栏、配方卡、角色卡），一次返回每个卡位匹配的条目与精确中心点。',
    params: [
      { name: 'catalog', type: 'Array<{ id, name, asset }>', desc: '候选条目与素材文件名列表' },
      { name: 'opts', type: '{ region, cols?, threshold?, fresh? }', desc: '卡条所在区域与阈值' },
    ],
    returns: 'Promise<{ ok, cards: Array<{ slot, id, name, score, centerX, centerY }> }>',
    example: 'const strip = await meo.vision.detectCardStrip([{ id: "a", name: "条目A", asset: "item_a.png" }], { region: "200,720,1520,240", threshold: 0.72 });',
    tags: ['detectCardStrip', '卡条', '列表', '批量识别'],
  },
  {
    name: 'meo.vision.detectSlotOccupancy',
    category: 'vision_template',
    signature: 'await meo.vision.detectSlotOccupancy(opts)',
    summary: '批量判断规则网格槽位的占用/空闲/选中状态（背包格子、生产队列、队伍栏专用）。',
    params: [
      { name: 'opts', type: '{ originX, originY, stepX, stepY, cols, rows, slotW, slotH, emptyColor?, tolerance? }', desc: '网格几何参数' },
    ],
    returns: 'Promise<{ ok, slots: Array<{ index, row, col, occupied, centerX, centerY }> }>',
    example: 'const grid = await meo.vision.detectSlotOccupancy({ originX: 300, originY: 260, stepX: 110, stepY: 110, cols: 6, rows: 3, slotW: 84, slotH: 84 });',
    tags: ['detectSlotOccupancy', '槽位', '网格', '空位检测'],
  },
  {
    name: 'meo.vision.findEmptyRegion',
    category: 'vision_template',
    signature: 'await meo.vision.findEmptyRegion(opts)',
    summary: '在画布/地图上寻找安全无 UI 按钮遮挡的空白拖拽起止点。',
    params: [{ name: 'opts', type: '{ dragDx, dragDy, boxSize?, margin? }', desc: '期望拖拽位移向量' }],
    returns: 'Promise<{ ok, best: { x, y, endX, endY } }>',
    example: 'const empty = await meo.vision.findEmptyRegion({ dragDx: -400, dragDy: 0, boxSize: 80 });',
    tags: ['findEmptyRegion', '安全拖拽', '空白点'],
  },
  {
    name: 'meo.ui.panAndFind',
    category: 'vision_template',
    signature: 'await meo.ui.panAndFind(opts)',
    summary: '自动循环拖拽平移画布/列表直到 findTarget 回调命中目标。',
    params: [
      { name: 'opts', type: '{ maxSteps?: number, dragDx?: number, dragDy?: number, safeDrag?: boolean, findTarget: async () => any }', desc: '每步平移后检测目标' },
    ],
    returns: 'Promise<{ found, result, steps }>',
    example: 'const res = await meo.ui.panAndFind({ maxSteps: 6, safeDrag: true, findTarget: async () => { const t = await meo.findText("目标区域"); return t.found ? t : null; } });',
    tags: ['panAndFind', '拖拽搜寻', '列表滚动', '画布'],
  },
  {
    name: 'meo.ui.runStateMachine',
    category: 'vision_template',
    signature: 'await meo.ui.runStateMachine(states, opts = {})',
    summary: '通用声明式 UI 状态机（GAP-69）：每轮按优先级检测各界面状态并自动共享单帧懒加载缓存（frame.capture/cursorState/scan/ocr/ocrBatch），内置多态冲突告警、冷却、防死循环（maxConsecutive）与状态转移轨迹记录。',
    params: [
      { name: 'states', type: 'Array<{ name, priority?, exclusive?, cooldownMs?, maxConsecutive?, when: async (frame, ctx) => any, act: async (match, ctrl) => any }>', desc: '按优先级声明的界面状态列表；在 act 中调 ctrl.finish(reason, value) 正常结束' },
      { name: 'opts', type: '{ maxDurationSec?: number, maxTicks?: number, tickIntervalMs?: number, defaultMaxConsecutive?: number, warnMultiMatch?: boolean, onIdle?: async (frame, ctrl) => any }', desc: '状态机节拍与保护参数' },
    ],
    returns: 'Promise<{ ok, reason, value, ticks, elapsedSec, lastState, stateCounts, transitions, warnings }>',
    example: 'const res = await meo.ui.runStateMachine([\n  { name: "popup", priority: 100, when: async (f) => { const t = await f.ocr("600,700,700,200"); return t.text.includes("确认") ? t : false; }, act: async () => meo.click(960, 800) },\n  { name: "done", priority: 90, when: async (f) => (await f.ocr("700,100,500,100")).text.includes("已完成"), act: async (_m, ctrl) => ctrl.finish("completed") },\n], { maxDurationSec: 30, tickIntervalMs: 250 });',
    tags: ['stateMachine', 'ui', '状态机', '界面调度', '防死循环'],
  },
  {
    name: 'meo.ui.createGridBoard',
    category: 'vision_template',
    signature: 'const board = meo.ui.createGridBoard({ rows, cols, rect? | corners? | originX/originY/stepX/stepY, cellSampleSize? })',
    summary: '通用 2D / 透视等距棋盘网格引擎（GAP-74/81/85/127）：支持轴对齐矩形（rect 或 originX/stepX）与 4 角单应性透视/菱形棋盘的 (row,col)<->(x,y) 精确映射、格内多子区 cellSubRegion 采样、单帧全盘多谓词 scanCells 感知（每条谓词独立支持 subRect/anchorX/anchorY/sampleSize）、带差分验证的 placeItem 落位、弹窗闭环选格 selectCell，以及「首击预览 → 次击确认」闭环二段点击 confirmCellClick。',
    params: [
      { name: 'cfg', type: '{ rows, cols, rect?: { x, y, w, h }, corners?: { topLeft, topRight, bottomRight, bottomLeft }, originX?, originY?, stepX?, stepY?, cellSampleSize?: number }', desc: '棋盘行列数与屏幕几何标定' },
    ],
    returns: '{ cellToScreen, screenToCell, cellRegion, cellSubRegion, footprintToScreen, scanCells, placeItem, selectCell, confirmCellClick }',
    example: 'const board = meo.ui.createGridBoard({ rows: 7, cols: 7, originX: 755, originY: 203, stepX: 56.2, stepY: 56 });\nconst snap = await board.scanCells({\n  badge: { subRect: { dx: 5, dy: 5, w: 16, h: 14 }, hMin: 0, hMax: 360, sMin: 0, sMax: 100, vMin: 46, minRatio: 0.30 },\n  item:  { sampleSize: 40, hMin: 282, hMax: 332, sMin: 28, vMin: 48, minRatio: 0.025 },\n});\nawait board.confirmCellClick({ row: 2, col: 3, previewPredicate: { sampleSize: 52, hMin: 82, hMax: 155, sMin: 24, vMin: 48, minRatio: 0.05 } });',
    tags: ['grid', 'board', 'isometric', 'homography', 'selectCell', 'confirmCellClick', 'cellSubRegion', '棋盘', '网格', '摆放', '选格', '二段确认'],
  },
  {
    name: 'meo.ui.scanPaginatedList',
    category: 'vision_template',
    signature: 'await meo.ui.scanPaginatedList({ readPage, advance, maxPages?, stopWhen?, verifyRegion? })',
    summary: '通用多页列表/轮播卡片翻页巡检器（GAP-76）：逐页调用 readPage 采集条目并跨页去重，支持 drag/click/scroll 翻页自动前后帧差分校验与重试，可靠识别列表末尾并支持 stopWhen 早停。',
    params: [
      { name: 'opts', type: '{ readPage: async (page) => Array<{ key, ... }>, advance?: { type: "drag"|"click"|"scroll", ... } | Function, maxPages?, stopWhen?, verifyRegion?, settleSec? }', desc: '读页回调、翻页方式与早停条件' },
    ],
    returns: 'Promise<{ ok, found, matched, reason, pagesScanned, pages, items }>',
    example: 'const scan = await meo.ui.scanPaginatedList({\n  maxPages: 3,\n  readPage: async (p) => [{ key: `card_${p}`, cleared: false }],\n  stopWhen: (it) => !it.cleared,\n  advance: { type: "drag", x1: 1350, y1: 450, x2: 250, y2: 450, duration: 0.55 },\n});',
    tags: ['paginate', 'carousel', 'list', '翻页', '列表', '轮播'],
  },
  {
    name: 'meo.ui.selectNearestMapPin',
    category: 'vision_template',
    signature: 'await meo.ui.selectNearestMapPin({ pinPreds, verifyPin, targetPred?, zoomPasses?, onZoomOut?, mergeRadiusPx?, skipValid?, confirmPin?, dismissPin? })',
    summary: '通用开放世界大地图就近传送点/锚点多级缩放聚类选择器（GAP-86）：内置 center 排序与 maxBlobs>=24 防截断、拆分图标半环聚心合并、距目标点由近到远试探与白黑名单过滤。',
    params: [
      { name: 'opts', type: '{ pinPreds: Array<object>, verifyPin: async (ctx) => { valid, fallback?, confirmPoint? }, targetPred?, zoomPasses?, onZoomOut?, mergeRadiusPx?, skipValid?, confirmPin?, dismissPin? }', desc: '传送点色块规则、缩放策略与弹窗核验回调' },
    ],
    returns: 'Promise<{ ok, usedFallback, pin, target?, zoomPass?, inspected, verifyResult? }>',
    example: 'const tp = await meo.ui.selectNearestMapPin({ pinPreds: [{ region: "380,170,840,560", hMin: 332, hMax: 18, sMin: 32, vMin: 42 }], verifyPin: async () => checkDrawer(), confirmPin: async ({ verifyResult }) => meo.click(verifyResult.confirmPoint.x, verifyResult.confirmPoint.y) });',
    tags: ['map', 'teleport', 'pin', '大地图', '传送点', '就近传送'],
  },
  {
    name: 'meo.ui.inspectSelectableCards',
    category: 'vision_template',
    signature: 'await meo.ui.inspectSelectableCards({ readCard, evaluate, slots? | detectBlobs?, fallbackSlots?, pickCount?, minAcceptScore?, confirmPoint?, skipPoint?, confirmSkip? })',
    summary: '通用货架与 N 选 K 多选卡包弹窗巡检器（GAP-88）：支持动态色块聚列/回退槽位、多选包读完自动二次点击归零防反选、按 EV 精选确认或执行二次确认跳过。',
    params: [
      { name: 'opts', type: '{ readCard, evaluate, slots?, detectBlobs?, fallbackSlots?, pickCount?, minAcceptScore?, confirmPoint?, skipPoint?, confirmSkip? }', desc: '卡牌发现、浮窗读取、评分与确认/跳过配置' },
    ],
    returns: 'Promise<{ ok, action: "selected"|"skipped"|"none", slots, evaluated, selected }>',
    example: 'const pack = await meo.ui.inspectSelectableCards({ pickCount: 2, minAcceptScore: 95, detectBlobs: { region: "280,295,1040,275", vMin: 72, minArea: 3200 }, readCard: async () => readTopTip(), evaluate: (tip) => scoreCard(tip), confirmPoint: { x: 1395, y: 755 }, skipPoint: { x: 1395, y: 830 } });',
    tags: ['cards', 'pack', 'shop', 'select', '卡包', '货架', '多选'],
  },
  {
    name: 'meo.ui.sweepGridShop',
    category: 'vision_template',
    signature: 'await meo.ui.sweepGridShop({ grid, inspectCell?, inspectPage?, purchaseCell?, selectCell?, checkout?, maxCartSize?, onPageStart?, batchToggle?, advance?, budgetLimit?, maxPurchases?, maxPages?, filter?, skipStatuses?, unavailableStatuses?, stopAfterConsecutiveUnavailable?, stopOnAllSkippedPage?, verifyAfterPurchase?, verifyAfterSelect?, dryRun?, pageDiffRegion?, minAdvanceDiff?, maxStallPages? })',
    summary: '通用滚动网格商店/货架扫购原语（GAP-96/119）：按标定网格逐页巡检每个商品格，支持单格 inspectCell 或整页单帧批扫 inspectPage(cells, ctx) 判定状态（available/sold_out/locked/empty/skip）并靠 key/label 跨页去重；同时支持两种商店范式：① 即时逐件购买（purchaseCell）；② 批量购物车结账模式（传入 checkout + selectCell/purchaseCell，跨页循环点选所有可购项并拉满数量，最后或达 maxCartSize 时统一执行一次 checkout 全部购买与关弹窗，车空自动跳过结账）；支持有序货架提前收尾（stopAfterConsecutiveUnavailable 连续 N 个售罄/空槽立即止步、stopOnAllSkippedPage 整页无可购立即停翻）、onPageStart 单帧预扫描、batchToggle、预算/次数上限与前后帧 regionDiff+元素签名双校验触底。',
    params: [
      { name: 'opts', type: '{ grid: { cols, rows, originX, originY, cellW, cellH, gapX?, gapY? } | { cells: [{ x, y, w, h }] }, inspectCell?: async (cellCtx) => { status, key?, label?, price?, meta? }, inspectPage?: async (cells, ctx) => Array|MapObj, purchaseCell?: fn | { clickOffset?, maxButton?, confirmButton?, dismissPoint?, afterClickSec? }, selectCell?: fn | { clickOffset?, maxButton?, afterClickSec? }, checkout?: async (cartItems, ctx) => { ok?, spend?, reason? } | { clickPoint, afterSec?, dismissPoint?, dismissAfterSec? }, maxCartSize?: number, onPageStart?: async ({ page, cells }) => void, batchToggle?: { isOn, enable, required?, afterSec? }, advance?: { type: "drag"|"scroll"|"click", ... }, budgetLimit?, maxPurchases?, maxPages?, filter?, skipStatuses?, unavailableStatuses?, stopAfterConsecutiveUnavailable?: number, stopOnAllSkippedPage?: boolean, verifyAfterPurchase?, verifyAfterSelect?, dryRun?, pageDiffRegion?, minAdvanceDiff?, settleSec?, retryAdvance?, maxStallPages? }', desc: '网格几何、单格或整页批扫状态回调、逐件购买或批量加购+统一结账动作、有序货架提前收尾护栏、批量开关与预算/次数护栏' },
    ],
    returns: 'Promise<{ ok, mode: "immediate"|"cart", dryRun, pagesScanned, inspected, purchased, staged, checkouts, checkoutFailed, skipped, failed, unverified, duplicates, totalSpent, remainingBudget, batchEnabled, items, pages, endReason, elapsedMs }>',
    example: 'const res = await meo.ui.sweepGridShop({\n  grid: { cols: 4, rows: 3, originX: 99, originY: 259, cellW: 155, cellH: 214, gapX: 24, gapY: 21 },\n  inspectCell: async (c) => { const t = (await meo.ocr(c.region)).map(l => l.text).join(" "); return /售罄/.test(t) ? { status: "sold_out" } : { status: "available", key: t.trim() }; },\n  selectCell: { maxButton: { x: 1728, y: 916 }, afterClickSec: 0.35 },\n  checkout: { clickPoint: { x: 1661, y: 1006 }, afterSec: 1.0, dismissPoint: { x: 960, y: 920 } },\n  maxPages: 5, advance: { type: "drag", x1: 266, y1: 900, x2: 266, y2: 420, duration: 0.45 },\n});',
    tags: ['sweepGridShop', 'shop', 'shelf', 'grid', 'sweep', 'cart', 'checkout', 'batch', 'gridShopper', '商店', '货架', '扫购', '扫空', '购物车', '批量购买', '全部购买', '翻页'],
  },
  {
    name: 'meo.ui.selectDropdown',
    category: 'ui_automation',
    signature: 'await meo.ui.selectDropdown({ trigger, menuRegion?, targetText?, targetIndex?, itemPattern?, optionPositions?, verifyRegion?, verifyPattern?, verifyFn?, openWaitSec?, settleSec?, retries?, accurateFallback?, throwOnFail?, dryRun? })',
    summary: '通用下拉选单控件操作原语（GAP-110）：支持先读表头已命中直接零点击跳过、点击展开下拉后自动抗低对比灰字 OCR 误读（同帧反色 + accurate 复核 + 有序行索引兜底 + 几何位置兜底），点击选中后强制回读表头或联动数值二次核实，失败自动重试，适用于任意游戏与桌面应用的下拉选择框。',
    params: [
      { name: 'opts', type: '{ trigger: { x, y, button? } | async (ctx) => void, menuRegion?: string, targetText?: string|RegExp, targetIndex?: number, itemPattern?: string|RegExp, minItemsForIndex?: number, optionPositions?: Array<{ x, y }>, verifyRegion?: string, verifyPattern?: string|RegExp, verifyFn?: async (ctx) => boolean, skipIfMatched?: boolean, openWaitSec?: number, settleSec?: number, retries?: number, ocrScale?: number, accurateFallback?: boolean, throwOnFail?: boolean, dryRun?: boolean }', desc: '下拉触发点/回调、展开列表区域、目标文本或 0 基行索引、以及选中后核验规则' },
    ],
    returns: 'Promise<{ ok: boolean, changed: boolean, alreadySelected: boolean, selectedText: string, selectedVia: string, attempts: number, reason: string, dryRun?: boolean }>',
    example: 'const dd = await meo.ui.selectDropdown({\n  trigger: { x: 1231, y: 416 },\n  menuRegion: "1120,445,280,270",\n  itemPattern: /Option|Item/i,\n  targetText: /Option 3/i,\n  targetIndex: 2,\n  verifyRegion: "1130,380,260,65",\n  verifyPattern: /Option 3/i,\n});',
    tags: ['selectDropdown', 'dropdown', 'combobox', 'select', '下拉框', '下拉菜单', '选单', '倍率', '灰字OCR'],
  },
  {
    name: 'meo.ui.navigateTo',
    category: 'vision_template',
    signature: 'await meo.ui.navigateTo({ target, graph?, screens?, globalTransitions?, keyMap?, detectCurrent?, isLoading?, onUnknown?, maxSteps?, stepRetries?, transitionTimeoutSec?, pollIntervalMs?, dryRun? })',
    summary: '通用有向图界面状态导航器（GAP-99/108）：既支持直接引用项目级声明式 UI 路由图（graph: "default"）1 行完成全界面自动跳转，也支持代码声明 screens（或两者混合覆写）。内核支持带权 Dijkstra 最短路、运行时浏览栈 historyStack + 动态返回边 "$back"（解决同一关闭按钮在不同来源下回不同父页的问题）、全局快捷键边（from:"*"）、分层识别优先级（modal > transient > screen > base）、过场静候不消耗重试、吞点击重发与防乒乓环。',
    params: [
      { name: 'target', type: 'string | string[]', desc: '目标界面 id（支持多个合法目标态，命中任意一个即成功）' },
      { name: 'graph', type: 'string | UiGraphObject', desc: '可选（推荐）：项目级界面路由图 id（如 "default"）或图谱对象；传入后自动启用两级极速分类器（L1 批量 scan + L2 共用标题区 OCR）并自动绑定参考分辨率，可配合 screens/keyMap 做局部覆写' },
      { name: 'screens', type: '{ [screenId]: { detect?: (ctx) => boolean|string, layer?: "base"|"screen"|"subscreen"|"modal"|"transient", transitions?: { [nextId]: async (ctx) => void | { run, cost?, possibleTargets? } }, back?: async (ctx) => void | { to, run, cost?, possibleTargets? }, backTo?: string, dismiss?: async (ctx) => void, settleSec?: number } }', desc: '界面有向图（使用 graph 时可省略或仅传入局部代码覆写）：支持 to:"$back" 动态栈返回与 cost 权重' },
      { name: 'globalTransitions', type: '{ [nextId]: async (ctx) => void | { run, cost?, excludeFrom? } }', desc: '可选：任意非弹窗/非加载界面均可触发的全局快捷键/顶栏直达边（默认 cost=0.85）' },
      { name: 'keyMap', type: '{ [keyRef]: string }', desc: '可选：运行时按键覆写表，解析图谱边动作里的 keyRef 适配用户改键' },
      { name: 'detectCurrent', type: '(ctx) => string', desc: '可选统一单帧多态分类器，返回当前 screenId 或 "unknown"/"loading"；优先级高于逐个 screens[id].detect，可做到单次截屏识别全图（零重复开销）' },
      { name: 'isLoading', type: '(ctx) => boolean', desc: '可选过场/黑屏/渐变动画判定：命中则自动静候，不消耗 stepRetries 也不重发点击' },
      { name: 'onUnknown', type: '(ctx) => void', desc: '可选未知界面恢复策略；不提供时连续 maxUnknownStreak 次未知即 Fail-Loud 返回 reason:"unknown_stuck"' },
      { name: 'maxSteps', type: 'number', desc: '最大导航跳数（默认 12）' },
      { name: 'stepRetries', type: 'number', desc: '单跳点击被吞后的自动重发次数（默认 2）' },
      { name: 'transitionTimeoutSec', type: 'number', desc: '单跳过场等待超时秒数（默认 8s）' },
      { name: 'pollIntervalMs', type: 'number', desc: '过场/分类轮询间隔毫秒（默认 250ms）' },
      { name: 'maxUnknownStreak', type: 'number', desc: '连续未知界面熔断阈值（默认 3）' },
      { name: 'confirmFrames', type: 'number', desc: '可选（1~5，默认 1）：切页落稳与起点判定所需的连续一致帧数，传 2 可彻底防 1 帧瞬时闪烁/过场锁视角假落地' },
      { name: 'dryRun', type: 'boolean', desc: '仅校验图连通性并返回最短计划路径，不执行任何输入' },
    ],
    returns: 'Promise<{ ok, dryRun, target, targets, reached, startScreen, stepsTaken, path, retries, loadingWaits, reason, unreachableScreens?, elapsedMs }>（reason: reached | no_path | unknown_stuck | unknown_exhausted | loading_timeout | transition_failed | max_steps | dry_run | dry_run_unreachable）',
    example: 'const nav = await meo.ui.navigateTo({\n  target: "commission_home", detectCurrent: classifyScreen,\n  isLoading: () => isCutscene(),\n  screens: {\n    world: { detect: () => false, transitions: { esc_menu: async () => meo.key("esc", "tap", 60) } },\n    esc_menu: { transitions: { commission_home: async () => meo.click(1734, 885) } },\n    commission_home: { transitions: {} },\n  },\n  maxSteps: 8, stepRetries: 2, transitionTimeoutSec: 10,\n});\nif (!nav.ok) throw new Error("导航失败: " + nav.reason);',
    tags: ['navigateTo', 'navigator', 'graph', 'bfs', 'dijkstra', 'back', 'menu', 'cutscene', 'loading', '界面导航', '界面路由', '路由图', '状态图', '过场等待', '菜单切换', '寻路'],
  },
  {
    name: 'meo.ui.detectScreen',
    category: 'ui_automation',
    signature: 'await meo.ui.detectScreen({ graph?, project?, scanMode?, evalAll? })',
    summary: '基于项目级 UI 路由图对当前单帧画面执行两级快速分类（L1 批量原生 scan + L2 共用锚点懒 OCR，严格按 modal > transient > screen > base 层级优先级判别），自动适配跨分辨率/跨宽高比（默认 edge_auto 九宫格贴边），并在退出时自动还原调用方 coordRef（GAP-108）。',
    params: [
      { name: 'graph', type: 'string | UiGraphObject', desc: '项目界面路由图 id（默认 "default"）或图谱对象' },
      { name: 'project', type: 'string', desc: '可选：覆盖当前任务所属项目 id' },
      { name: 'scanMode', type: 'string', desc: '可选：L1 截屏模式（默认 "fast_screen"）' },
      { name: 'evalAll', type: 'boolean', desc: '可选：设为 true 时评估全图所有界面并返回多命中冲突列表 conflicts（默认 false，命中最高层即短路返回）' },
    ],
    returns: 'Promise<{ screenId: string, layer: string|null, matchedIds: string[], conflicts: string[], l1Ms: number, l2Ms: number }>',
    example: 'const cur = await meo.ui.detectScreen({ graph: "default" });\nif (cur.screenId !== "shop") {\n  await meo.ui.navigateTo({ graph: "default", target: "shop" });\n}',
    tags: ['detectScreen', 'ui_graph', 'classify', '界面识别', '界面路由', '当前界面'],
  },
  {
    name: 'meo.pipeline.run',
    category: 'timing_control',
    signature: 'await meo.pipeline.run({ name, stages, checkpointPath?, resetHour?, resume?, stopOnError?, throwOnFailure?, onStageStart?, onStageEnd? })',
    summary: '通用多阶段可续跑任务管线（GAP-98/112）：按顺序执行阶段，支持每日刷新周期（resetHour，跨点自动开新周期）、断点持久化（已完成阶段自动跳过）、每阶段 enabled/retries/timeoutSec/onError(continue|abort)/dependsOn/verifyDone 与 throwOnFailure Fail-Loud 开关，前置依赖失败时自动跳过下游阶段且绝不写入脏完成断点。',
    params: [
      { name: 'opts', type: '{ name: string, stages: Array<{ id?, name?, run: async (ctx) => any, enabled?, retries?, timeoutSec?, onError?: "continue"|"abort", dependsOn?: string|string[], verifyDone?: async () => boolean }>, checkpointPath?, resetHour?: number, resume?: boolean, stopOnError?: boolean, throwOnFailure?: boolean, onStageStart?, onStageEnd? }', desc: '阶段表（run 回调必填，支持 dependsOn 声明前置依赖）、周期刷新小时、断点路径与 throwOnFailure 失败即抛错开关' },
    ],
    returns: 'Promise<{ ok, name, cycleKey, completed, skipped, failed, aborted, stages, results, durationMs, checkpointPath, checkpointError }>',
    example: 'const rep = await meo.pipeline.run({ name: "daily_homestead", resetHour: 4, stages: [\n  { id: "login", run: async () => meo.runSubflow("flow_login") },\n  { id: "harvest", run: async () => meo.runSubflow("flow_harvest"), retries: 1, timeoutSec: 180 },\n  { id: "seed", run: async (ctx) => meo.runSubflow("flow_seed"), onError: "continue" },\n  { id: "shop", run: async () => meo.runSubflow("flow_shop"), verifyDone: async () => false },\n]});',
    tags: ['pipeline', 'stage', 'checkpoint', 'resume', 'daily', '管线', '阶段', '断点续跑', '每日', '刷新'],
  },
  {
    name: 'meo.pipeline.runUntilQuota',
    category: 'timing_control',
    signature: 'await meo.pipeline.runUntilQuota({ name, readState, isDone, step, maxIterations?, stuckLimit?, progressKey?, onTick? })',
    summary: '通用配额/资源消耗循环（GAP-98）：每轮先读真实状态 → isDone 达标即停 → step 推进消耗；state 连续 stuckLimit 轮无进展即熔断退出（reason:"stuck"），并逐轮响应 meo.checkStop()，适用于体力清零、每日活跃刷满、目标次数刷完、批量任务清空等任意场景。',
    params: [
      { name: 'opts', type: '{ name: string, readState: async (ctx) => any, isDone: async (state) => boolean, step: async (state, ctx) => any, maxIterations?: number, stuckLimit?: number, progressKey?: (state) => string, onTick?: async (info) => void }', desc: '状态读取、达标判定与消耗动作三个必填回调' },
    ],
    returns: 'Promise<{ ok, name, reason: "done"|"stuck"|"max_iterations", iterations, progressCount, stuckStreak, state, elapsedMs }>',
    example: 'const q = await meo.pipeline.runUntilQuota({\n  name: "spend_stamina", maxIterations: 12, stuckLimit: 3,\n  readState: async () => Number((await meo.vision.readNumber("1500,60,220,60")).value),\n  isDone: async (n) => n < 20,\n  step: async () => { await meo.click(1620, 980); await meo.sleep(3); },\n});',
    tags: ['quota', 'loop', 'until', 'drain', 'stamina', '配额', '循环', '刷满', '清空', '熔断'],
  },
  {
    name: 'meo.pipeline.runTargetFarm',
    category: 'timing_control',
    signature: 'await meo.pipeline.runTargetFarm({ name, targets, executeTarget, readQuota?, probeMode?: "eager"|"lazy"|"per_region", checkpointPath?, resetHour?, resume?, preferSameRegion?, stayTravelRatio?, maxTargetFailures?, maxCooldownDeferrals?, maxWaitCooldownSec?, maxTotalRuns?, onProgress?, dryRun? })',
    summary: '通用多目标冷却/刷新混合轮转与原地蹲守调度器（GAP-101/115/122）：支持逐目标声明 cooldownPolicy("rotate"冷却轮转 | "stay"原地蹲守打满 | "auto"按换场成本自动决策) 与 estimatedTravelSec（换场耗时）：低换场直达目标自动在彼此之间零等待轮刷，高换场寻路目标（estimatedTravelSec >= cooldownSec * stayTravelRatio）抵达一次后原地静候刷新打满全部次数再切换；在 executeTarget 的 ctx 中注入 sameAsLastTarget，原地续刷可直接跳过重复传送跑图。支持 probeMode("eager"|"lazy"|"per_region")、retryAfterCooldown、skipTarget 永久跳过、单目标失败熔断、每日周期断点续刷与零副作用 dryRun。',
    params: [
      { name: 'name / targets', type: 'string, Array<{ id, name?, region?, x?, y?, quota?, cooldownSec?, cooldownPolicy?: "auto"|"rotate"|"stay", estimatedTravelSec?: number, priority?, enabled?, meta? }>', desc: '必填：任务名 + 非空目标表（id 必须唯一，重复直接 Fail-Loud；quota 默认 1、cooldownSec 默认 0、cooldownPolicy 默认 "rotate"（若显式给 estimatedTravelSec 则默认 "auto"）、priority 默认 0、enabled 默认 true）' },
      { name: 'executeTarget', type: 'async (target, ctx) => { ok, consumed?, remaining?, cooldownSec?, retryAfterCooldown?, skipTarget?, reason?, meta? }', desc: '必填：执行单次目标任务（ctx 含 attempt / runIndex / remaining / consumed / sameAsLastTarget / lastTargetId）；返回 skipTarget: true 立即将目标标记为 skipped 并持久化跳过（零失败惩罚、零重试）；返回 retryAfterCooldown: true 延后重试且不计入失败；返回显式 remaining 以实测值校准配额' },
      { name: 'readQuota / probeMode', type: 'async (target, ctx) => { remaining, total? }, "eager"|"lazy"|"per_region"（默认 "eager"）', desc: '可选真实剩余次数探针与探针调度策略："eager" 开局一次全查、"lazy" 首次访问该目标前即查（省去开局几分钟空扫）、"per_region" 进入某大区时一次性批量核验该区目标（ctx 含 regionBatch / batchIndex / batchTotal）' },
      { name: 'checkpointPath / resetHour / resume', type: 'string, number(默认 4), boolean(默认 true)', desc: '每日周期断点：复用 pipeline.js 的 cycleKeyFor（04:00 起点周期），同周期续刷剩余目标与剩余次数并保留 skipped/abandoned 态，跨周期自动重置' },
      { name: 'preferSameRegion', type: 'boolean（默认 true）', desc: '调度序 = priority desc → 同区域优先 → 距当前位置最近 → 最早就绪 → 声明序；同区域优先能大幅减少跨图读条与长途奔波' },
      { name: 'maxTargetFailures / maxCooldownDeferrals / maxWaitCooldownSec / maxTotalRuns', type: 'number（默认 3 / 6 / 600 / 500）', desc: '单目标连续失败熔断 / 单目标冷却延后独立上限 / 全部目标冷却时最大等待秒数 / 全局执行次数硬上限' },
      { name: 'onProgress / dryRun', type: 'async (summary) => void, boolean', desc: '每次目标执行后的进度回调 / 零副作用干跑' },
      { name: 'clock / sleep / origin / startRegion', type: 'clock?, sleep?, origin?: { x, y }, startRegion?: string', desc: '可选注入：自定义时钟与休眠（离线测试用）以及起始所在区域/坐标' },
    ],
    returns: 'Promise<{ ok, dryRun, name, cycleKey, reason, totalTargets, completedTargets, skippedTargets, abandonedTargets, pendingTargets, totalRuns, totalConsumed, totalDeferrals, totalCooldownWaitSec, targets, plan?, checkpoint, elapsedMs, checkpointPath, checkpointError }>',
    example: 'const farm = await meo.pipeline.runTargetFarm({\n  name: "world_nodes", resetHour: 4, probeMode: "lazy", checkpointPath: "pipeline/world_nodes.json",\n  targets: nodes.map((n) => ({ id: n.id, name: n.name, region: n.region, x: n.x, y: n.y, quota: 5, cooldownSec: 60, priority: n.priority || 0 })),\n  readQuota: async (t) => ({ remaining: await readPanelRemaining(t) }),\n  executeTarget: async (t, ctx) => {\n    if (!ctx.sameAsLastTarget) await travelTo(t);\n    if (await detectProtectedRare()) return { ok: true, skipTarget: true, reason: "rare_preserved" };\n    const done = await runOneNode(t);\n    return { ok: done.ok, consumed: 1, cooldownSec: 60, reason: done.reason };\n  },\n  maxTargetFailures: 3, maxWaitCooldownSec: 600, maxTotalRuns: 150,\n});',
    tags: ['targetFarm', 'farm', 'cooldown', 'respawn', 'rotation', 'quota', 'checkpoint', 'probeMode', 'skipTarget', 'sameAsLastTarget', '多目标', '轮转', '冷却', '刷新', '按需探针', '跳过保留'],
  },

  // ── vision_advanced ──
  {
    name: 'meo.matchInImage',
    category: 'vision_advanced',
    signature: 'await meo.matchInImage(sourceKey, opts)',
    summary: '在已注册的离线大图（如完整地图）上匹配当前小地图/屏幕 ROI（走 Tier 1 OpenCV FFT / Tier 0 2D FFT）。',
    params: [
      { name: 'sourceKey', type: 'string', desc: '通过 meo.registerImage 注册的大图键名' },
      { name: 'opts', type: '{ templateRegion, region?, threshold?, feature?: "color"|"gradient", autoMask?: boolean }', desc: '局部搜索窗口 region 可提速 10 倍' },
    ],
    returns: 'Promise<{ found, x, y, centerX, centerY, score }>',
    example: 'const hit = await meo.matchInImage("world_map", { templateRegion: "24,20,240,240", region: "2000,4000,600,600", threshold: 0.6 });',
    tags: ['matchInImage', '离线大图', '跨图匹配', '地图定位'],
  },
  {
    name: 'meo.featureMatch',
    category: 'vision_advanced',
    signature: 'await meo.featureMatch(assetName, opts = {})',
    summary: 'Tier 1 OpenCV ORB/AKAZE 旋转/缩放不变特征点匹配（适合旋转图标、3D 地标；支持 captureId 复帧与自动虚拟坐标换算）。',
    params: [
      { name: 'assetName', type: 'string', desc: '素材文件名' },
      { name: 'opts', type: '{ algorithm?: "orb"|"akaze", minInliers?: number, region?: string, captureId?: number, sourceKey?: string }', desc: '最小内点数推荐 10~15；传 captureId 复用已抓帧' },
    ],
    returns: 'Promise<{ found, centerX, centerY, angleDeg, inliers, corners }>',
    example: 'const hit = await meo.featureMatch("landmark.png", { algorithm: "orb", minInliers: 12 });',
    tags: ['featureMatch', 'ORB', 'AKAZE', '旋转匹配', 'captureId'],
  },
  {
    name: 'meo.detectOnnx',
    category: 'vision_advanced',
    signature: 'await meo.detectOnnx(modelPath, opts = {})',
    summary: '运行本地 ONNX 目标检测模型（YOLO v5/v8/v11 兼容，走 VisionPro ONNX Runtime，默认优先 DirectML GPU 并自动回退 CPU，自动按参考分辨率双向换算坐标）。',
    params: [
      { name: 'modelPath', type: 'string', desc: '必填；相对 data/ 或 data/user-data/ 的 .onnx 模型路径（亦支持绝对路径；导出 .meobundle.json 时自动追踪打包）' },
      { name: 'opts', type: '{ confidence?: number, iou?: number, imgSize?: number, maxResults?: number, labels?: string[], region?: string, fresh?: boolean, captureId?: number, sourceKey?: string }', desc: 'confidence(默认0.35)、iou(默认0.45)、imgSize(模型动态输入时的回退尺寸，默认640)、maxResults(默认50)、labels(按 classId 0,1,2... 映射类别名称，不做过滤)、region(虚拟参考坐标，自动双向缩放)、captureId(复用已抓帧跳过重复截屏)、sourceKey(对已注册图像按原图像素坐标检测)' },
    ],
    returns: 'Promise<{ found, count, boxes: Array<{ classId, label, score, x, y, width, height, centerX, centerY }>, modelInput?, backend? }>',
    example: 'const det = await meo.detectOnnx("models/detector.onnx", { confidence: 0.65, iou: 0.45, imgSize: 640, labels: ["target"], region: "240,120,1440,840" });\nif (det.found) await meo.click(det.boxes[0].centerX, det.boxes[0].centerY);',
    gotchas: '1) labels 是按类别序号（0 起）映射 label 名称的字典数组，不是过滤条件；需按类别筛选请在返回 boxes 上 filter。2) 实时截屏或传 captureId 时，输入 region 与返回 boxes 自动按 flow.target.reference_width/height 双向缩放；传 sourceKey 时保持已注册原图像素坐标不缩放。3) 与 meo.capture() / 哨兵共享帧联用时，传入 { captureId: cap.captureId } 可复用同一帧避免重复截屏。',
    tags: ['onnx', 'yolo', '目标检测', 'AI视觉', 'captureId', '虚拟坐标'],
  },
  {
    name: 'meo.vision.createMapTracker',
    category: 'vision_advanced',
    signature: 'const tracker = await meo.vision.createMapTracker(config)',
    summary: '创建粗/精双金字塔离线大地图实时定位器（自动全局锁定 + 局部高速追踪 + 航向估计）。',
    params: [{ name: 'config', type: '{ maps, minimapRegion, worldScales, feature?, headingHsv? }', desc: '地图金字塔与小地图区域配置' }],
    returns: 'Promise<{ locate: async () => { ok, mapId, x, y, heading, score, mode }, reset }>',
    example: 'const tracker = await meo.vision.createMapTracker({ maps: { m1: { coarseDataPath: "maps/m1_d8.png", fineDataPath: "maps/m1_d2.png", coarseFactor: 8, fineFactor: 2 } }, minimapRegion: "24,20,240,240", worldScales: [1.65, 1.75] });\nconst pose = await tracker.locate();',
    tags: ['createMapTracker', '地图定位', '小地图', '金字塔'],
  },
  {
    name: 'meo.vision.forwardProbe',
    category: 'vision_advanced',
    signature: 'await meo.vision.forwardProbe(opts = {})',
    summary: '前方光流运动与遮挡探测器（检测是否卡墙停滞、中心遮挡与左/中/右空旷度转向提示）。',
    params: [{ name: 'opts', type: '{ slot?: string, fresh?: boolean, sceneProfile?: string }', desc: '槽位名用于区分多路流' }],
    returns: 'Promise<{ ok, flowMag, stalledByFlow, centerOccluded, openness, steerHintDeg }>',
    example: 'const p = await meo.vision.forwardProbe({ slot: "nav", fresh: true });',
    tags: ['forwardProbe', '光流', '卡墙', '避障'],
  },

  // ── window_session ──
  {
    name: 'meo.withSession',
    category: 'window_session',
    signature: 'await meo.withSession(mode, async () => { ... })',
    summary: '【跨会话协同】在单条任务流内临时切换执行环境（"local" 本机主桌面 ↔ "child_session" Windows 子会话），执行完毕自动恢复原环境。',
    params: [
      { name: 'mode', type: '"local" | "child_session"', desc: '目标执行环境' },
      { name: 'fn', type: 'async () => T', desc: '要在目标环境执行的异步代码块' },
    ],
    returns: 'Promise<T>（fn 的返回值）',
    example: 'await meo.withSession("child_session", async () => {\n  await meo.focusWindow("应用窗口A");\n  await meo.click(960, 540);\n});\nawait meo.withSession("local", async () => {\n  await meo.focusWindow("辅助工具B");\n});',
    tags: ['withSession', '子会话', '跨会话', '双窗口', '协同'],
  },
  {
    name: 'meo.isChildSession',
    category: 'window_session',
    signature: 'meo.isChildSession（布尔属性） / meo.session.isChildSession() / meo.session.current()',
    summary: '查询当前代码片段是否正运行在 Windows 子会话隔离桌面中（meo.isChildSession 为只读布尔值；meo.session.isChildSession() 为函数；meo.session.current() 返回 "local"|"child_session"）。',
    params: [],
    returns: 'boolean / "local" | "child_session"',
    example: 'if (meo.isChildSession || meo.session.isChildSession()) meo.log("当前在独立子会话后台运行");',
    gotchas: 'meo.isChildSession 是布尔属性不是函数！函数形式请用 meo.session.isChildSession()。',
    tags: ['isChildSession', 'session', '子会话'],
  },
  {
    name: 'meo.window.setCoordReference',
    category: 'window_session',
    signature: 'meo.window.setCoordReference(refWidth, refHeight, opts?)',
    summary: '在脚本内动态声明基准参考分辨率与视口适配策略，激活跨分辨率/跨宽高比/含边框浏览器窗口的双向虚拟坐标空间（也可在流程 target.reference_width/height/coord_fit/coord_inset 静态配置）；同步覆盖点击、拖拽、OCR、模板找图、detectSlotOccupancy 与 detectCardStrip。',
    params: [
      { name: 'refWidth, refHeight', type: 'number', desc: '录制坐标时的参考游戏画布宽高（如 1920, 1080）' },
      { name: 'opts', type: '{ fit?: "stretch"|"contain", inset?: { left?, top?, right?, bottom? } }', desc: '可选：fit="contain" 在 16:10 / 21:9 / 任意拉伸窗口中按等比居中映射画布防止纵横畸变；inset 裁去浏览器/模拟器顶部标题栏或侧边栏物理像素偏移' },
    ],
    returns: 'CoordSpace 状态对象',
    example: 'meo.window.setCoordReference(1920, 1080, { fit: "contain" }); // 云游戏含38px顶栏可加 inset: { top: 38 }',
    tags: ['coord', 'contain', 'inset', 'aspect', '虚拟坐标', '分辨率', '宽高比', '比例适配', '缩放'],
  },
  {
    name: 'meo.window.getGameViewport',
    category: 'window_session',
    signature: 'await meo.window.getGameViewport({ fresh: true })',
    summary: '自动探测容器/云客户端窗口内的真实画面视口，剔除标题栏与黑边。',
    params: [{ name: 'opts', type: '{ fresh?: boolean }', desc: '是否新截帧' }],
    returns: 'Promise<{ topOffset, leftOffset, gameW, gameH }>',
    example: 'const vp = await meo.window.getGameViewport({ fresh: true });',
    tags: ['viewport', '黑边', '视口', '云游戏'],
  },
  {
    name: 'meo.window.engagePointerLock',
    category: 'window_session',
    signature: 'await meo.window.engagePointerLock({ rx: 0.5, ry: 0.52 })',
    summary: '点击视口中心激活 3D / 浏览器 PointerLock 指针锁定。',
    params: [{ name: 'opts', type: '{ rx?: number, ry?: number }', desc: '相对视口比例位置' }],
    returns: 'Promise<{ ok }>',
    example: 'await meo.window.engagePointerLock({ rx: 0.5, ry: 0.52 });',
    tags: ['pointerLock', '3D', '焦点'],
  },
  {
    name: 'meo.runProgram',
    category: 'window_session',
    signature: 'await meo.runProgram(command, opts = {})',
    summary: '在当前执行会话启动程序或快捷方式。直接调用 powershell.exe 时仅在子进程的 PSModulePath 中优先使用 Windows PowerShell 系统模块，保留自定义路径。pwsh 和其他程序照常继承环境。',
    params: [
      { name: 'command', type: 'string', desc: '可执行文件路径、快捷方式 .lnk 或命令行' },
      { name: 'opts', type: '{ cwd?: string, wait?: boolean, timeout?: number }', desc: '默认 wait=false 只确认命令解释器已启动。脚本需核对退出码和输出时设 wait=true，timeout 单位秒，默认 30。' },
    ],
    returns: 'Promise<{ ok, exitCode?, stdout?, stderr?, session?, dryRun? }>',
    example: 'const result = await meo.runProgram(meo.param.launch_cmd, { wait: true, timeout: 30 }); if (!result.ok) throw new Error("启动或执行失败 " + result.exitCode);',
    tags: ['runProgram', '启动程序', '子会话启动', 'PowerShell', 'PSModulePath', 'Get-FileHash'],
  },

  // ── nav_3d ──
  {
    name: 'meo.nav.followRoute',
    category: 'nav_3d',
    signature: 'await meo.nav.followRoute(routePoints, opts)',
    summary: '通用闭环 3D/2D 航路跟随器（Pure-Pursuit + PD 转向 + GAP-114 灵敏度自动读档/在线标定 + checkInterrupt 途中提前接管 + 弯道降速 + 光流脱困 + DEM 地形高程前馈 + 视觉前瞻预爬升 + 可插拔运动执行器）。',
    params: [
      { name: 'routePoints', type: 'Array<{ x, y, z?, tag? }>', desc: '路线点数组' },
      { name: 'opts', type: '{ getPose, actuator?, pxPerDeg?, autoCalibrateYaw?, calibrationKey?, checkInterrupt?: async (ctx) => { stop, reason, data? }|null, interruptIntervalMs?, headingSource?, flightMode?, elevationSampler?, demTargetAglM?, demClimbMarginM?, demDescendMarginM?, demLookaheadPx?, initialAglM?, visualPreClimb?, visualPreClimbMs?, onAltitudeAdjust?, onWaypoint? }', desc: '定位回调、执行器、GAP-83/114 转向灵敏度持久化自校准、checkInterrupt 途中提前接管回调与 DEM 高程前馈配置' },
    ],
    returns: 'Promise<{ ok, interrupted, interruptData, reason, pxPerDeg, yawCalSamples, waypointIndex, totalWaypoints, elapsedSec, altitudeDescents, demClimbs, demDescents, visualPreClimbs, estWorldZ, groundZ }>',
    example: 'const sampler = meo.nav.createElevationSampler(elevGrid);\nconst nav = await meo.nav.followRoute(points, { getPose: () => tracker.locate(), flightMode: true, autoCalibrateYaw: true, elevationSampler: sampler, visualPreClimb: true, checkInterrupt: async (ctx) => ctx.distToGoalPx < 120 ? { stop: true, reason: "target_in_sight" } : null });',
    tags: ['followRoute', '导航', '寻路', '3D', 'DEM', '高程前馈', '预爬升', 'autoCalibrateYaw', 'checkInterrupt'],
  },
  {
    name: 'meo.nav.createActuator',
    category: 'nav_3d',
    signature: 'meo.nav.createActuator({ preset, moveKey, ascendKey, descendKey, verticalProfile?, ... })',
    summary: '创建与具体控制键位解耦的通用运动执行器（支持 ground / flight_3d / pitch_glide / keyboard_turn 预设、自定义回调，以及 GAP-104 多模式物理高度变化 changeAltitude(deltaMeters)：hold 连续飞行 / multi_jump 单多段跳 / skill_combo 技能组合 / pitch_glide 俯仰滑翔）。',
    params: [
      { name: 'opts', type: '{ preset?, moveKey?, ascendKey?, descendKey?, verticalProfile?: { mode: "hold"|"multi_jump"|"skill_combo"|"pitch_glide", upRateMps?, downRateMps?, forwardClimbGain?, jumpHeightM?, maxJumps?, climbSteps?, heightPerCycleM? } }', desc: '预设、键位映射与垂直运动学换算配置（路线只存物理 deltaZ 米，由执行器按本游戏方式换算）' },
    ],
    returns: 'Actuator 实例（含 changeAltitude(deltaMeters, opts) / verticalProfile）',
    example: 'const act = meo.nav.createActuator({\n  preset: "flight_3d", moveKey: "w", ascendKey: "space", descendKey: "ctrl",\n  verticalProfile: { mode: "hold", upRateMps: 8, downRateMps: 8, forwardClimbGain: 1.5 },\n});\n// 多段跳游戏只需换成 verticalProfile: { mode: "multi_jump", jumpHeightM: 3.5, maxJumps: 3 }',
    tags: ['createActuator', '执行器', '导航', '解耦', 'deltaZ', 'multi_jump', 'verticalProfile'],
  },
  {
    name: 'meo.nav.createOutlierFilter',
    category: 'nav_3d',
    signature: 'const filter = meo.nav.createOutlierFilter({ maxJump?, maxJumpRatio?, confirmStreak?, minVal?, maxVal?, emaAlpha? })',
    summary: '时序数值异常毛刺滤波器（GAP-70）：抑制单帧 OCR/视觉跳变（如距离偶发误读跳升 10 倍），若连续 confirmStreak 帧一致落在跳变区间则平滑收敛。',
    params: [
      { name: 'opts', type: '{ maxJump?: number, maxJumpRatio?: number, confirmStreak?: number, minVal?: number, maxVal?: number, emaAlpha?: number }', desc: '最大单步合法跳变与连续确认帧数' },
    ],
    returns: '{ update(val) => { accepted, rejected, value, raw, reason }, current(), reset(), stats() }',
    example: 'const distFilter = meo.nav.createOutlierFilter({ maxJump: 45, confirmStreak: 2, minVal: 0, maxVal: 5000 });\nconst { value } = distFilter.update(rawMeters);',
    tags: ['outlier', 'filter', '滤波', '防毛刺', 'ocr距离'],
  },
  {
    name: 'meo.nav.extractMinimapHeading',
    category: 'nav_3d',
    signature: 'meo.nav.extractMinimapHeading(blobs, center, opts = {})',
    summary: '通用小地图/罗盘目标方位角提取器（GAP-70）：结合 meo.hsvBlobAnalyze 返回的引导线/目标色块与圆心坐标，按面积与前瞻半径加权计算目标相对方位角（-180..+180°，0°=正上方，正=顺时针偏右）。',
    params: [
      { name: 'blobs', type: 'Array<{ x, y, area? }>', desc: '小地图内的色块/引导点数组' },
      { name: 'center', type: '{ x: number, y: number }', desc: '小地图中心坐标' },
      { name: 'opts', type: '{ minRadius?, maxRadius?, preferLookaheadRadius? }', desc: '有效半径范围与前瞻加权半径' },
    ],
    returns: '{ found, bearingDeg, distancePx, target, count }',
    example: 'const res = await meo.hsvBlobAnalyze({ region: "20,20,240,240", hMin: 18, hMax: 36, sMin: 120, vMin: 180 });\nconst h = meo.nav.extractMinimapHeading(res.blobs, { x: 140, y: 140 });',
    tags: ['minimap', 'heading', 'bearing', '小地图', '方位角'],
  },
  {
    name: 'meo.nav.traceGuidePath',
    category: 'nav_3d',
    signature: 'await meo.nav.traceGuidePath({ region, centerX?, centerY?, radiusPx?, hsv, native?, pointer?, viewCone?, lookaheadPx?, farLookaheadPx?, stanleyGain?, odometry?, heading? })',
    summary: '通用小地图 GPS 导航线原生 1:1 像素测地线追踪 + 360° 镜像对称静态朝向 + 半透明扇形视野镜头朝向直读器（GAP-77/GAP-84）：开启 native/pointer/viewCone 后单次 ~2ms 原生 C# 扫描即可同时输出：① 1:1 像素级实线(solid，内置 ≤4.4px 斑马线/小图标缝隙自动桥接防闪烁)/虚线(dashed)中心线、Stanley 横向贴线纠偏目标角、曲率；② 零移动 ±1° 静态 360° 玩家箭头朝向；③ 半透明白色扇形视野（viewCone，基于无彩色 min(R,G,B) 径向衰减 + 归一化双侧扇区对比，天然免疫黄色导航线干扰）的实时 360° 镜头真朝向（cameraHeadingDeg）；同时支持纯 JS 离线栅格与视觉里程计回退。',
    params: [
      { name: 'opts', type: '{ region: string, centerX?: number, centerY?: number, radiusPx?: number, hsv?: { hMin, hMax, sMin, vMin }, native?: boolean, pointer?: boolean | { radiusPx?, hMin?, hMax?, sMin?, sMax?, vMin?, vMax? }, viewCone?: boolean | { innerRadiusPx?, outerRadiusPx?, fovDeg?, minScore? }, targetHsv?: { hMin, hMax, sMin, vMin, minArea?, maxArea?, minRadiusPx?, maxRadiusPx? }, lookaheadPx?: number, farLookaheadPx?: number, stanleyGain?: number, odometry?: boolean | object }', desc: '小地图 ROI、导航线 HSV、原生 1:1 静态指针朝向、半透明白色镜头视野扇形(viewCone)、同帧目标点方位(targetHsv)与 Stanley 贴线参数' },
    ],
    returns: 'Promise<{ found, pathType: "solid"|"dashed"|"none", stanleyBearingDeg, lookaheadBearingDeg, tangentBearingDeg, farBearingDeg, ctePx, curvatureDeg, rejoinBearingDeg, offRoad, seedDistPx, pathLengthPx, waypoints, pointerFound?, playerHeadingDeg?, headingValid?, headingSource?, cameraConeFound?, cameraHeadingDeg?, cameraConeScore?, targetFound?, targetWorldBearing?, targetDistPx?, bearingDeg? }>',
    example: 'const gps = await meo.nav.traceGuidePath({ region: "40,26,168,168", centerX: 124, centerY: 110, radiusPx: 76, native: true, hsv: { hMin: 42, hMax: 66, sMin: 62, vMin: 72 }, pointer: { radiusPx: 14.5, sMax: 48, vMin: 76 }, viewCone: { innerRadiusPx: 15.5, outerRadiusPx: 33.5, fovDeg: 82, minScore: 0.9 } });',
    tags: ['gps', 'minimap', 'purePursuit', 'stanley', 'pathTracer', 'viewCone', '导航线', '实线', '虚线', '静态朝向', '扇形视野', '镜头朝向', '3D寻路'],
  },
  {
    name: 'meo.nav.createPathSteerer',
    category: 'nav_3d',
    signature: 'const steerer = meo.nav.createPathSteerer({ pxPerDeg?, kp?, kd?, turnOnlyAngleDeg?, alignResumeDeg?, maxTurnStepPx?, sprintMaxDeg?, cornerSlowdownDeg?, maxSprintCtePx? })',
    summary: '统一 10Hz 路径贴合转向内核（GAP-77，沉淀自 RouteFollower）：提供滞回停走对准（偏角 > turnOnlyAngleDeg 立即松油门原地转正至 <= alignResumeDeg）、连续 PD 偏航控制、弯道与横向偏离降速，以及在线 pxPerDeg 鼠标灵敏度自校准。',
    params: [
      { name: 'opts', type: '{ pxPerDeg?, kp?, kd?, turnOnlyAngleDeg?, alignResumeDeg?, maxTurnStepPx?, maxAlignStepPx?, sprintMaxDeg?, cornerSlowdownDeg?, maxSprintCtePx?, onlineCalibrate? }', desc: '转向灵敏度、PD 增益、停走对准门限与弯道降速配置' },
    ],
    returns: '{ step({ headingDeg, desiredBearingDeg, deltaDeg, curvatureDeg, ctePx, occluded }) => { deltaDeg, mouseDx, wantMove, wantSprint, alignOnly, effPxPerDeg }, observeHeading, recordTurn, reset, getEffPxPerDeg, setPxPerDeg }',
    example: 'const steerer = meo.nav.createPathSteerer({ pxPerDeg: 3.6, turnOnlyAngleDeg: 35, alignResumeDeg: 18 });\nconst cmd = steerer.step({ deltaDeg: gps.bearingDeg, curvatureDeg: gps.curvatureDeg, ctePx: gps.ctePx });',
    tags: ['steerer', 'pd', 'stanley', 'turnOnly', '路径贴合', '停走对准', '3D寻路'],
  },
  {
    name: 'meo.nav.analyzeGuideGrid',
    category: 'nav_3d',
    signature: 'meo.nav.analyzeGuideGrid(grid, opts?)',
    summary: '纯函数版小地图导航栅格测地线分析器（GAP-77），输入 N×N 颜色占比矩阵，输出 solid/dashed 分类、Pure Pursuit 前瞻角、曲率与 waypoints，适合离线仿真与自定义掩码复用。',
    params: [
      { name: 'grid', type: 'number[][]', desc: 'N×N 网格单元导航色匹配占比矩阵' },
      { name: 'opts', type: '{ cellSizePx?, minCellRatio?, solidCellRatio?, lookaheadCells?, farLookaheadCells? }', desc: '测地线阈值与前瞻步长配置' },
    ],
    returns: '{ found, pathType, lookaheadBearingDeg, farBearingDeg, curvatureDeg, offRoad, seedDistPx, pathLengthPx, waypoints }',
    example: 'const res = meo.nav.analyzeGuideGrid(grid, { cellSizePx: 8, lookaheadCells: 4 });',
    tags: ['gps', 'grid', 'purePursuit', 'offline', '导航线'],
  },
  {
    name: 'meo.nav.scanOpenCorridor',
    category: 'nav_3d',
    signature: 'await meo.nav.scanOpenCorridor({ steps?, fullTurnPx?, probeSlot?, scoreExtra? })',
    summary: '360° 视觉出口/门洞开阔度扫描器（GAP-73）：在狭小封闭房间或被遮挡场景中分步旋转视角采样 forwardProbe 开阔度，自动锁定最开阔的门洞/通道方向并转向对准。',
    params: [
      { name: 'opts', type: '{ steps?: number, fullTurnPx?: number, probeSlot?: string, scoreExtra?: async ({ step, angleDeg }) => number }', desc: '扫描步数与 360° 像素标定' },
    ],
    returns: 'Promise<{ ok, bestStep, bestAngleDeg, bestScore, opennessCenter, samples }>',
    example: 'const exit = await meo.nav.scanOpenCorridor({ steps: 6, fullTurnPx: 2400 });',
    tags: ['corridor', 'doorway', 'scan', '门洞', '脱困', '3D寻路'],
  },
  {
    name: 'meo.nav.followBeacon',
    category: 'nav_3d',
    signature: 'await meo.nav.followBeacon(opts)',
    summary: '通用 3D 开放世界障碍感知信标与高空直飞导航器（GAP-70/73/77/79/80/83/84/109/116/117）：支持三种范式——① 城市道路+小地图三层滞回仲裁；② 纯 3D 屏幕信标对齐直行预设（steeringPolicy: "align_first" + autoCalibrateScreenGain: true，IBVS 在线实测灵敏度）；③ 高空越障直飞模式（传 ascendKey + initialAscendMs + climbAboveBeaconY + cruiseAscendIntervalSec + dropBelowY/overheadGlideSec，先拉升越过树林/山崖再沿 3D 追踪标直线巡航，临近正上方标点跌出视口下沿时自动平滑过顶滑行不原地打转，配合 checkInterrupt 透传最新 beacon 即时交接下落）。',
    params: [
      { name: 'opts', type: '{ findBeacon, steeringPolicy?: "default"|"align_first", autoCalibrateScreenGain?: boolean, ascendKey?: string, initialAscendMs?: number, climbAboveBeaconY?: number, maxCruiseBeaconY?: number, cruiseAscendIntervalSec?: number, ascendPulseMs?: number, dropBelowY?: number, overheadGlideSec?: number, readDistance?, readMinimapGuide?, autoCalibrateYaw?: boolean|object, calibrationKey?, forceRecalibrateYaw?, checkClimbing?, checkInterrupt?, onUnstuck?, readLocalPlan?, minimapPlanner?, planIntervalMs?, planMinDist?, pxPerDeg?, maxStepDx?, walkMaxErrPx?, sweepStepDx?, headingModel?: "auto"|"camera_led"|"body_direct", bodyLagTauMs?, calibrateYaw?, headingEstimator?, centerX?, arriveDistance?, jumpKey?, dropClimbKey?, forwardKey?, sprintKey?, useForwardProbe?, allowVault?, maxDetours?, maxDurationSec? }', desc: '信标/路线/距离感知回调、纯 3D 屏幕信标 IBVS 自标定、高空越障爬升与过顶滑行参数(ascendKey/initialAscendMs/climbAboveBeaconY/cruiseAscendIntervalSec/dropBelowY/overheadGlideSec)、小地图自动灵敏度标定与分级脱困配置' },
    ],
    returns: 'Promise<{ ok, arrived, reason, ticks, elapsedMs, distance, detourCount, vaultCount, wallFollowCount, solidRoadTicks, ascendTicks, overheadGlideTicks, heading, screenGain: { pxPerScreenPx, samples, steeringPolicy }, calibration, interrupt }>',
    example: 'const nav = await meo.nav.followBeacon({\n  autoCalibrateYaw: true,\n  findBeacon: async () => ({ found: true, x: beaconX, y: beaconY, dist: meters }),\n  readMinimapGuide: async () => ({ found: true, pathType: "solid", worldBearing: gps.stanleyBearingDeg, playerHeadingDeg: gps.playerHeadingDeg, headingValid: gps.headingValid, headingSource: gps.headingSource }),\n  minimapPlanner: { region: "40,26,168,168", centerX: 124, centerY: 110, radiusPx: 76 },\n  jumpKey: "space",\n  arriveDistance: 5,\n});',
    tags: ['followBeacon', '信标导航', '3D寻路', '绕障', '翻越', '沿墙寻门', 'Bug2', 'PD转向', '镜头朝向', '自动灵敏度校准', '小地图规划'],
  },
  {
    name: 'meo.nav.ensureYawCalibration',
    category: 'nav_3d',
    signature: 'await meo.nav.ensureYawCalibration({ getHeading, key?, force?, maxAgeHours?, testDx?, samples?, forwardKey? })',
    summary: '零配置转向灵敏度与朝向模型自动标定+持久化原语（GAP-83）：若本地已有标定档案（data/user-data/nav_calibration/<key>.json）则 0ms 直接复用；首次运行或传 force:true 时自动执行 ~1.5 秒两阶段因果探针（Phase A 静止转镜头判定 body_direct vs camera_led；Phase B 行走对称脉冲实测精确 pxPerDeg 与滞后时间常数 bodyLagTauMs）并落盘保存，用户调过游戏鼠标灵敏度或换电脑也无需重配任何参数！',
    params: [
      { name: 'opts', type: '{ getHeading: () => Promise<number>, key?: string, force?: boolean, maxAgeHours?: number, testDx?: number, samples?: number, forwardKey?: string }', desc: '朝向读取函数、持久化档案名（默认按项目ID隔离）与强制重标定开关' },
    ],
    returns: 'Promise<{ ok, cached, key, pxPerDeg, headingModel, bodyLagTauMs, samples, source, updatedAt }>',
    example: 'const cal = await meo.nav.ensureYawCalibration({\n  force: Boolean(meo.getOpt("recalibrate_sensitivity", false)),\n  getHeading: async () => (await meo.nav.traceGuidePath(G)).playerHeadingDeg,\n});',
    tags: ['calibrate', 'autoCalibrateYaw', 'pxPerDeg', '灵敏度校准', '自动标定', '零配置', '3D寻路'],
  },
  {
    name: 'meo.nav.createHeadingEstimator',
    category: 'nav_3d',
    signature: 'const est = meo.nav.createHeadingEstimator({ pxPerDeg, headingModel?: "auto"|"camera_led"|"body_direct", bodyLagTauMs?, settleMs?, flipRejectDeg?, calibrate? })',
    summary: '镜头主导朝向估计器（GAP-79）：区分「受控偏航（镜头/方向盘，鼠标一动即变）」与「观测偏航（小地图身体箭头，只在移动时一阶滞后跟随）」，用鼠标指令航位推算 + 滞后补偿互补滤波给出无滞后的镜头偏航，并内建：① 对称箭头 ~180° 单帧翻转剔除；② 静止转镜头证据自动判定 camera_led/body_direct；③ pxPerDeg 在线标定并在配置偏差 >1.6 倍时 Fail-Loud 告警。适用第三人称/载具/双摇杆等「控制量≠观测量」场景。',
    params: [
      { name: 'opts', type: '{ pxPerDeg: number, headingModel?: string, bodyLagTauMs?: number, settleMs?: number, correctionGain?: number, flipRejectDeg?: number, flipConfirm?: number, calibrate?: boolean, onWarn?: (msg) => void }', desc: '鼠标灵敏度（px/°）、朝向模型、身体滞后时间常数与翻转剔除门限' },
    ],
    returns: '{ observe(headingDeg, { moving, stalled }), observeControlYaw(yawDeg, { weight }), recordTurn(dx), setMoving(bool), setStalled(bool), errorTo(targetDeg), turnPxTo(targetDeg), reset(), yaw, known, pxPerDeg, model, stats() }',
    example: 'const est = meo.nav.createHeadingEstimator({ pxPerDeg: 11.5, headingModel: "camera_led" });\nest.observe(gps.playerHeadingDeg, { moving: true });\nconst dx = est.turnPxTo(gps.stanleyBearingDeg);\nawait meo.moveRelative(dx, 0); est.recordTurn(dx);',
    tags: ['heading', 'camera', 'yaw', 'estimator', '镜头朝向', '身体朝向', '灵敏度标定', '3D寻路'],
  },
  {
    name: 'meo.nav.calibrateTurnSensitivity',
    category: 'nav_3d',
    signature: 'await meo.nav.calibrateTurnSensitivity({ getHeading, testDx?, samples?, mode?: "walking", forwardKey?, settleSec?, nudgeKey? })',
    summary: '镜头转向灵敏度（px/°）自动标定器：发送±testDx 相对鼠标脉冲并读取朝向变化取中位数。第三人称「箭头=身体」场景必须用 mode:"walking"（全程按住前进键、每次等待 ≥0.7s 让身体收敛），短促 nudge 会低估 15~40%。',
    params: [
      { name: 'opts', type: '{ getHeading: () => Promise<number>, testDx?: number, samples?: number, mode?: "walking", forwardKey?: string, settleSec?: number, nudgeKey?: string, nudgeMs?: number }', desc: '朝向读取回调与标定脉冲配置' },
    ],
    returns: 'Promise<{ ok, pxPerDeg, samples, detail, error? }>',
    example: 'const cal = await meo.nav.calibrateTurnSensitivity({ mode: "walking", testDx: 400, getHeading: async () => (await meo.nav.traceGuidePath(G)).playerHeadingDeg });',
    tags: ['calibrate', 'sensitivity', 'pxPerDeg', '灵敏度标定', '3D寻路'],
  },
  {
    name: 'meo.nav.planMinimapPath',
    category: 'nav_3d',
    signature: 'await meo.nav.planMinimapPath({ region, centerX?, centerY?, radiusPx?, cellPx?, walkable?, blocked?, extraWalkable?, goal: { bearingDeg } | { x, y }, lookaheadPx?, unknownCost?, debugAscii? })',
    summary: '小地图占用栅格局部避障规划器（GAP-80）：单次原生 scan（~25-45ms）把圆形小地图采样为可通行/阻挡/未知栅格，再用 8 邻域 A* + 视线拉直规划从玩家到目标方位的绕行路径，返回前瞻航向、直线是否受阻与绕行偏置。解决「导航线只是虚线直射/没有导航线」时直冲建筑、靠 Bug2 撞墙的低效问题。颜色阈值全参数化（默认：可通行=低饱和 V27~62，阻挡=V≤15），虚线模式下不要把导航线颜色加入 extraWalkable。',
    params: [
      { name: 'opts', type: '{ region: string, centerX?, centerY?, radiusPx?, cellPx?: number, walkable?: hsv, blocked?: hsv, extraWalkable?: hsv | hsv[], goal: { bearingDeg } | { x, y }, lookaheadPx?, unknownCost?, walkMinRatio?, blockMinRatio?, debugAscii? }', desc: '小地图 ROI、栅格尺寸、可通行/阻挡 HSV、目标（北朝上世界航向或小地图像素）' },
    ],
    returns: 'Promise<{ found, bearingDeg, directBearingDeg, directBlocked, detourDeg, pathLengthPx, waypoints, lookahead, walkableRatio, blockedRatio, scanMs, ascii? }>',
    example: 'const plan = await meo.nav.planMinimapPath({ region: "40,26,168,168", centerX: 124, centerY: 110, radiusPx: 76, goal: { bearingDeg: gps.lookaheadBearingDeg } });\nif (plan.found && plan.directBlocked) meo.log(`绕行航向 ${plan.bearingDeg}`);',
    tags: ['minimap', 'occupancy', 'astar', 'planner', '小地图规划', '避障', '绕行', '3D寻路'],
  },
  {
    name: 'meo.nav.planOnOccupancy',
    category: 'nav_3d',
    signature: 'meo.nav.planOnOccupancy(layoutOpts, scanResults, goal, opts?)',
    summary: 'planMinimapPath 的纯函数版（GAP-80）：传入同样的小地图布局参数与已有 scan 结果即可离线重算规划，配合 debugAscii 输出栅格+路径 ASCII 图，用于离线真图量化标定阈值。',
    params: [
      { name: 'layoutOpts', type: 'object', desc: '与 planMinimapPath 相同的 region/center/radius/cellPx/HSV' },
      { name: 'scanResults', type: 'object', desc: 'scan 结果 results（含 w_/b_ 前缀规则）' },
      { name: 'goal', type: '{ bearingDeg } | { x, y }', desc: '目标' },
    ],
    returns: '{ found, bearingDeg, directBlocked, detourDeg, waypoints, ascii? }',
    example: 'const plan = meo.nav.planOnOccupancy(layout, scan.results, { bearingDeg: 270 }, { debugAscii: true });',
    tags: ['minimap', 'occupancy', 'offline', '离线标定', '小地图规划'],
  },

  {
    name: 'meo.nav.buildTerrainGrid',
    category: 'nav_3d',
    signature: 'meo.nav.buildTerrainGrid({ worldSize, cellPx?, boundaryPolygon?, elevationSamples?, avoidZones?, cliffThresholdZ?, maxRoughSpread?, fillRadiusCells? })',
    summary: '地形感知栅格构建器（GAP-97 · 纯通用几何内核）：把「世界边界多边形 + 禁行区 + 3D 高程点云」构建成规则 2D 地形栅格，逐格输出可通行性 walkable、均值插值高程 z、邻域最大高差 slope、局部起伏 roughness、陡崖标记 isCliff 与综合通行代价 cost(gx,gy)。支持纯边界无高程模式（退化为均匀平坦场）与真实高程点云模式（未采样空洞走邻域均值 + 谐波松弛，杜绝插值假断崖）。非法 worldSize/cellPx/boundaryPolygon/elevationSamples 全部 Fail-Loud 抛错。',
    params: [
      { name: 'worldSize', type: 'number | "WxH" | { width, height }', desc: '世界尺寸（世界像素或米，平方世界可直接传数字）' },
      { name: 'cellPx', type: 'number', desc: '栅格边长（世界单位，默认 64）' },
      { name: 'boundaryPolygon', type: '[[x,y], ...] | [{x,y}, ...]', desc: '可通行边界多边形（>=3 点），外部全部不可通行' },
      { name: 'elevationSamples', type: 'Array<{ x, y, z, spread? }>', desc: '3D 高程点云；不传即退化为均匀平坦场' },
      { name: 'avoidZones', type: 'Array<circle|polygon>', desc: '禁行区（同 createNoGoField 规则）' },
      { name: 'cliffThresholdZ', type: 'number', desc: '邻域单步高差超过该值即判定为陡崖（默认 22）' },
      { name: 'maxRoughSpread', type: 'number', desc: '局部高程起伏超过该值即判定为陡崖（默认 28）' },
      { name: 'fillRadiusCells', type: 'number', desc: '邻域均值插值半径（格，默认 3）' },
    ],
    returns: 'terrainGrid = { worldSize, cellPx, cols, rows, total, hasElevation, cells: { walkable, z, slope, roughness, isCliff, spread, sampled }, cost(gx,gy), zAt(x,y), cellCenter(gx,gy), cellIndexAt(x,y), indexOf(gx,gy), isWalkable(gx,gy), isCliff(gx,gy), boundaryPolygon, cliffThresholdZ }',
    example: 'const grid = meo.nav.buildTerrainGrid({\n  worldSize: 8192, cellPx: 64,\n  boundaryPolygon: boundary,           // 世界边界多边形\n  elevationSamples: elev.cells,        // [{ x, y, z, spread }]\n  avoidZones: meo.nav.createNoGoField ? [] : [],\n  cliffThresholdZ: 22,\n});\nmeo.log(`可通行格 ${grid.cells.walkable.reduce((a,b)=>a+b,0)}，陡崖格 ${grid.cells.isCliff.reduce((a,b)=>a+b,0)}`);',
    gotchas: 'elevationSamples 每项必须有有限 x/y/z，缺 z 会直接抛错（不要传未高程化的空壳数组）；无高程数据时不要传 elevationSamples（否则等于全 0 高程）。grid 内含 typed array，勿直接 JSON.stringify 落盘（体积大）。',
    tags: ['terrain', 'grid', 'elevation', '高程', '陡崖', '地形栅格', 'GAP-97', '全覆盖'],
  },
  {
    name: 'meo.nav.createElevationSampler',
    category: 'nav_3d',
    signature: 'meo.nav.createElevationSampler(source, { cellPx?, maxSearchRadiusCells? }?)',
    summary: '通用 O(1) 数字高程模型（DEM）实时采样器（GAP-103）：支持 buildTerrainGrid 稠密栅格（双线性插值）、稀疏高程网格 { cellPx, cells: [{ x, y, z }] } 或普通 3D 点云数组 [{ x, y, z }]（空间哈希反距离加权 IDW 插值），提供单点 sample(x, y)/sampleZ(x, y) 与沿航路前瞻 sampleAlongPath(waypoints, startIdx, x, y, lookaheadPx)，可直接传入 meo.nav.followRoute({ elevationSampler, visualPreClimb: true }) 实现自动遇崖预爬升与下谷平顺下降，告别手调航点 climbMs/descendMs。数据源非法或为空直接 Fail-Loud 抛错。',
    params: [
      { name: 'source', type: 'terrainGrid | { cellPx?, cells: Array<{x,y,z}> } | Array<{x,y,z}>', desc: '高程数据源（支持稀疏网格 JSON、buildTerrainGrid 返回值或点云数组）' },
      { name: 'opts', type: '{ cellPx?: number, maxSearchRadiusCells?: number }', desc: '可选网格边长（默认读 source.cellPx 或 64）与最大搜索环数（默认 3）' },
    ],
    returns: '{ sourceKind, cellPx, count, minZ, maxZ, sample(x, y), sampleZ(x, y), sampleAlongPath(waypoints, startIdx, posX, posY, lookaheadDistancesPx?) }',
    example: 'const elev = meo.readDataFile("terrain/region_elevation_grid.json");\nconst sampler = meo.nav.createElevationSampler(elev);\nawait meo.nav.followRoute(points, {\n  getPose: () => tracker.locate(),\n  flightMode: true,\n  elevationSampler: sampler,\n  demTargetAglM: 22,\n  visualPreClimb: true,\n});',
    gotchas: '传入无高程的 terrainGrid（hasElevation=false）或空点云会立即抛错；在 teleport / 卡死传送重置后，RouteFollower 会自动重置高程锚点并在新坐标重新同步。',
    tags: ['elevation', 'DEM', '高程', '前馈', '地形跟随', '预爬升', 'GAP-103', 'followRoute'],
  },
  {
    name: 'meo.nav.planFlatCoverageRoute',
    category: 'nav_3d',
    signature: 'meo.nav.planFlatCoverageRoute({ terrainGrid | buildTerrainGrid 参数, anchors, scanRadiusPx?, coverageStepPx?, cliffThresholdZ?, slopeWeight?, cliffPenalty?, maxStrokeLengthPx?, minStrokeTargets?, smoothPasses?, maxSegmentPx?, cornerRoundDeg?, region?, name?, metersPerPixel? })',
    summary: '地形平坦优先的全覆盖路线规划器（GAP-97 · 解决人工手绘路线动辄跨 50~160m 陡崖的痛点）：① 按 scanRadiusPx 覆盖圆盘布设目标点（自动剔除不可达孤岛）；② 地形代价加权多源 Dijkstra 把每个目标点归属到「地形最平坦可达」的传送点（绝不用盲目欧氏距离）；③ 每片按高程带 + 蛇形平坦扫描序排序并按 maxStrokeLengthPx 拆成多条容错分段；④ 相邻目标点间跑地形代价加权 8 邻域 A* 绕开陡崖/高坡度/越界区，再做「平坦视线拉直」（仅当直连不穿陡崖且单步高差 ≤ cliffThresholdZ 才拉直）与温和转角圆化；⑤ 输出标准 meoroute 路线结构（strokes + points{x,y,z} + metrics）并用 evaluateRouteTerrain 自动算出覆盖率/落差/陡崖穿越数/平坦度评分。',
    params: [
      { name: 'terrainGrid', type: 'object', desc: 'buildTerrainGrid 的返回值；也可直接把 buildTerrainGrid 的参数平铺传进来' },
      { name: 'anchors', type: 'Array<{ id?, name?, x, y }>', desc: '传送点/起点锚点（必填且需至少一个落在可通行区内），分片自治的核心' },
      { name: 'scanRadiusPx', type: 'number', desc: '单个航点有效覆盖半径（默认 360）' },
      { name: 'coverageStepPx', type: 'number', desc: '覆盖目标点布设步长（默认 round(scanRadiusPx * 1.15)）' },
      { name: 'cliffThresholdZ', type: 'number', desc: '单步高差陡崖阈值（默认取 terrainGrid 的值，通常 22）' },
      { name: 'slopeWeight', type: 'number', desc: '坡度代价权重（默认 4.0）' },
      { name: 'cliffPenalty', type: 'number', desc: '陡崖穿越乘性惩罚（默认 80，越大越拼命绕开）' },
      { name: 'maxStrokeLengthPx', type: 'number', desc: '单条分段扫图长度上限（默认 4200），超限自动拆成多条从传送点出发的容错分段' },
      { name: 'minStrokeTargets', type: 'number', desc: '单条分段最少目标点数（默认 2），过短尾部自动并入上一条；同时用作「瘦传送点吸收」阈值——某传送点分到的覆盖盘少于该值时会整点让给地形最平坦可达的邻站，避免为几个盘白跑一次读条' },
      { name: 'elevationBandZ', type: 'number', desc: '高程带高度（默认 cliffThresholdZ * 0.5）：带内按蛇形行序扫描、带优先排序；调大换取更强空间局部性（更少来回跳、总路程更短），调小更严格贴着等高线走' },
      { name: 'coverageFillPass / maxGapTargets', type: 'boolean | number', desc: '覆盖空洞补点开关（默认 true）与补点上限（默认 800），用于把 coverageRatio 顶到接近 1' },
      { name: 'smoothPasses / maxSegmentPx / cornerRoundDeg', type: 'number', desc: '转角圆化次数（默认 1）/ 长段细分上限（默认 110）/ 启用圆化的转角阈值（默认 50°）' },
      { name: 'region / name / metersPerPixel', type: 'string | number', desc: '可选元数据与比例尺（有比例尺才会输出 totalLengthMeters）' },
    ],
    returns: '{ format:"meoroute", version, name, region, worldSize, cellPx, scanRadiusPx, anchors, strokes: [{ id, name, anchor, anchorIndex, targetCount, points: [{x,y,z}], metrics }], metrics: { coverageRatio, meanAbsDeltaZ, p95AbsDeltaZ, maxAbsDeltaZ, steepSegmentCount, outOfBoundsCount, totalLengthPx, totalLengthMeters, strokeCount, waypointCount, maxAnchorStartDistPx, flatnessScore }, diagnostics: { targetCount, gapFillTargets, droppedUnreachableTargets, skippedAnchors, droppedThinAnchors, basins, astarFallbackCount, unreachableTargetCount, coverageStepPx, elevationBandZ } }',
    example: 'const route = meo.nav.planFlatCoverageRoute({\n  worldSize: 8192, cellPx: 64,\n  boundaryPolygon: boundary,\n  elevationSamples: elev.cells,\n  anchors: teleports,            // 全部传送点\n  scanRadiusPx: 360,\n  maxStrokeLengthPx: 4200,\n  region: "regionA", name: "平坦全覆盖路线", metersPerPixel: 0.256,\n});\nmeo.log(`覆盖 ${Math.round(route.metrics.coverageRatio * 100)}% · 陡崖穿越 ${route.metrics.steepSegmentCount} 次 · 平坦分 ${route.metrics.flatnessScore}`);\nawait meo.writeDataFile(`routes/${route.name}.meoroute.json`, JSON.stringify(route, null, 2));',
    gotchas: 'anchors 为空或全部落在不可通行区会直接 Fail-Loud；陡崖格不是硬阻断而是天价惩罚（保证孤岛可覆盖但极力绕行），因此少数 unavoidable 陡崖穿越仍会出现在 metrics.steepSegmentCount 里——用它做 A/B 对比而不是要求绝对 0。规划结果对 boundaryPolygon 是「构造性不越界」：视线拉直会逐条拒绝穿过边界的直线（边界凹口比栅格还细时也不会从缝里钻出去），转角圆化/细分后还有一次越界兜底复位，因此 outOfBoundsCount 恒为 0。',
    tags: ['terrain', 'coverage', 'planner', '全覆盖', '平坦', '陡崖', 'astar', 'GAP-97', '路线规划'],
  },
  {
    name: 'meo.nav.evaluateRouteTerrain',
    category: 'nav_3d',
    signature: 'meo.nav.evaluateRouteTerrain(route, terrainGrid, opts?)',
    summary: '路线地形客观评估器（GAP-97 · A/B 量化门禁）：对任意已有路线（含 strokes 的路线 JSON、航点数组）在地形栅格上客观算出 coverageRatio（scanRadiusPx 圆盘覆盖的可通行非陡崖格占比）、totalLengthPx/Meters、meanAbsDeltaZ/p95AbsDeltaZ/maxAbsDeltaZ、steepSegmentCount（单步 |Δz| > cliffThresholdZ 次数）、outOfBoundsCount（越界航点数）、maxAnchorStartDistPx（各分段起点离最近传送点距离）与 0~100 的 flatnessScore 综合评分，并对每条分段单独给出同口径指标。',
    params: [
      { name: 'route', type: '{ strokes: [...] } | Array', desc: '待评估路线：含 strokes[].points 的对象，或直接是航点数组 [[x,y], ...] / [{x,y}, ...]' },
      { name: 'terrainGrid', type: 'object', desc: 'buildTerrainGrid 的返回值（必填，Fail-Loud）' },
      { name: 'opts.scanRadiusPx', type: 'number', desc: '覆盖圆盘半径（默认 360，务必与被评估路线的设计航点间距一致才公平）' },
      { name: 'opts.cliffThresholdZ', type: 'number', desc: '单步高差陡崖阈值（默认取 terrainGrid 的值）' },
      { name: 'opts.metersPerPixel', type: 'number', desc: '世界比例尺，不传则 totalLengthMeters 为 null' },
      { name: 'opts.anchors', type: 'Array<{x,y}>', desc: '传送点列表，用于计算 maxAnchorStartDistPx' },
    ],
    returns: '{ ok, strokeCount, waypointCount, segmentCount, totalLengthPx, totalLengthMeters, coverageRatio, coveredCells, eligibleCells, meanAbsDeltaZ, p95AbsDeltaZ, maxAbsDeltaZ, steepSegmentCount, outOfBoundsCount, maxAnchorStartDistPx, flatnessScore, strokes: [{ id, waypointCount, totalLengthPx, meanAbsDeltaZ, maxAbsDeltaZ, steepSegmentCount, outOfBoundsCount, anchorStartDistPx }] }',
    example: 'const grid = meo.nav.buildTerrainGrid({ worldSize: 8192, cellPx: 64, boundaryPolygon: boundary, elevationSamples: elev.cells });\nconst before = meo.nav.evaluateRouteTerrain(handDrawnRoute, grid, { scanRadiusPx: 360, anchors: teleports });\nconst after = meo.nav.evaluateRouteTerrain(plannedRoute, grid, { scanRadiusPx: 360, anchors: teleports });\nmeo.log(`覆盖率 ${before.coverageRatio}->${after.coverageRatio}，陡崖穿越 ${before.steepSegmentCount}->${after.steepSegmentCount}，平坦分 ${before.flatnessScore}->${after.flatnessScore}`);',
    gotchas: '比较两条路线时必须使用相同的 scanRadiusPx，否则覆盖率与平坦度评分不可比。',
    tags: ['terrain', 'evaluate', 'metrics', '覆盖率', '平坦度', 'A/B', 'GAP-97'],
  },
  {
    name: 'meo.nav.planTerrainPath',
    category: 'nav_3d',
    signature: 'meo.nav.planTerrainPath({ terrainGrid | buildTerrainGrid 参数, from, to, cliffThresholdZ?, slopeWeight?, cliffPenalty?, maxNodes?, snapMaxRing?, smoothPasses?, maxSegmentPx?, cornerRoundDeg?, metersPerPixel? })',
    summary: '点对点地形最小代价平坦寻路（GAP-97 复用内核）：在 buildTerrainGrid 代价场上跑 8 邻域地形加权 A*，自动绕开陡崖/高坡度/越界区，并依次执行平坦视线拉直（不穿崖、不穿边界）、温和转角圆化、长线段细分与边界内兜底复位，直接输出可直接喂给 meo.nav.followRoute 的平坦航点列表与路径统计（严禁在任务流脚本里手写二叉堆和 A*）。',
    params: [
      { name: 'terrainGrid', type: 'object', desc: 'buildTerrainGrid 返回值；也可直接平铺 worldSize/elevationSamples/boundaryPolygon 自动构建' },
      { name: 'from', type: '{ x, y } | [x, y]', desc: '必填：世界坐标起点（如传送点或当前位置）' },
      { name: 'to', type: '{ x, y } | [x, y]', desc: '必填：世界坐标终点（如 BOSS / NPC / 采集点）' },
      { name: 'cliffThresholdZ', type: 'number', desc: '陡崖高差阈值（默认取 terrainGrid.cliffThresholdZ）' },
      { name: 'maxNodes', type: 'number', desc: 'A* 最大展开格数上限（默认 60000）' },
      { name: 'maxSegmentPx', type: 'number', desc: '航点最大段长（默认 110px）' },
      { name: 'metersPerPixel', type: 'number', desc: '世界比例尺（用于换算 stats.totalLengthMeters）' },
    ],
    returns: '{ ok, reachable, reason, totalCost, cellCount, cliffCells, points: [{ x, y, z }], stats: { waypointCount, totalLengthPx, totalLengthMeters, meanAbsDeltaZ, p95AbsDeltaZ, maxAbsDeltaZ, steepSegmentCount, outOfBoundsCount } }',
    example: 'const route = meo.nav.planTerrainPath({\n  terrainGrid: grid,\n  from: { x: tp.x, y: tp.y },\n  to: { x: target.x, y: target.y },\n  metersPerPixel: 0.256,\n});\nif (route.ok) await meo.nav.followRoute(route.points, followerOpts);',
    gotchas: '起点或终点落在边界外/不可通行区时会自动在 snapMaxRing（默认 4 格）内吸附到最近可通行格；若仍不可达返回 { ok: false, reachable: false }，不会静默给出穿崖直线。',
    tags: ['terrain', 'astar', 'pathfinding', '寻路', '平坦', '陡崖', 'GAP-97'],
  },
  {
    name: 'meo.nav.pickCheapestAnchor',
    category: 'nav_3d',
    signature: 'meo.nav.pickCheapestAnchor({ terrainGrid | buildTerrainGrid 参数, anchors, target, topK?, cliffThresholdZ?, slopeWeight?, cliffPenalty?, maxNodes?, maxSegmentPx?, metersPerPixel? })',
    summary: '按地形代价选最优出发锚点（GAP-97 复用内核）：从 anchors（传送点/营地/中转点列表）中先取欧氏距离最近的 topK（默认 8）个候选，复用同一份 A* 缓冲池逐一计算到 target 的地形加权最小代价路径，选出「实际跑图最平坦、代价最低」的最优锚点与平坦接近路线（自动避免挑到山崖/峡谷另一侧的伪最近传送点）。',
    params: [
      { name: 'terrainGrid', type: 'object', desc: 'buildTerrainGrid 返回值（也可平铺 worldSize/elevationSamples）' },
      { name: 'anchors', type: 'Array<{ x, y, id?, name?, ... }>', desc: '必填：候选出发锚点数组（原样保留额外字段并在返回值 anchor 中原样返还）' },
      { name: 'target', type: '{ x, y } | [x, y]', desc: '必填：目标世界坐标' },
      { name: 'topK', type: 'number', desc: '参与地形代价比较的欧氏最近候选数（默认 8，上限 64）' },
      { name: 'metersPerPixel', type: 'number', desc: '世界比例尺（可选）' },
    ],
    returns: '{ ok, reason, anchor, euclidPx, totalCost, points, cliffCells, stats, euclideanNearest, changedFromEuclidean, candidates }',
    example: 'const pick = meo.nav.pickCheapestAnchor({\n  terrainGrid: grid,\n  anchors: teleports,\n  target: { x: boss.x, y: boss.y },\n  topK: 8,\n  metersPerPixel: 0.256,\n});\nif (pick.ok) meo.log(`最优锚点 ${pick.anchor.name}，地形代价=${pick.totalCost}，是否避开了跨崖最近点=${pick.changedFromEuclidean}`);',
    gotchas: '当欧氏最近锚点与目标隔着绝壁时 changedFromEuclidean=true，自动改选另一侧平缓可达的锚点；所有候选均不可达时返回 { ok: false, reason: "no_reachable_anchor" }。',
    tags: ['terrain', 'anchor', 'teleport', 'astar', '最优传送点', '选点', 'GAP-97'],
  },
  {
    name: 'meo.nav.focusMapCoord',
    category: 'nav_3d',
    signature: 'await meo.nav.focusMapCoord({ target: { x, y }, mapKey?, dataPath?, downscaleFactor?, screenWidth?, screenHeight?, scales?, hintScale?, minScale?, maxScale?, safeZone?, maxSteps?, zoomWheelStep?, dragFn?, onLocateFailed?, dryRun? })',
    summary: '通用大地图闭环缩放平移聚焦原语（GAP-113）：基于离线缩略底图配准当前地图视口，锁定缩放带仅搜邻近 3 尺度（提速 ~5×），缩放越界时自动发真实滚轮缩放（替代盲目横拖），每次拖拽后在线标定真实拖拽增益 dragGain 并在拖拽受阻时自动点空白消弹窗，1~2 步将任意世界坐标精准居中至可点击安全区。',
    params: [
      { name: 'opts', type: '{ target: { x, y }, mapKey?: string, dataPath?: string, downscaleFactor?: number, screenWidth?: number, screenHeight?: number, scales?: number[]|string, hintScale?: number, minScale?: number, maxScale?: number, safeZone?: { minX, maxX, minY, maxY }, maxSteps?: number, maxZoomSteps?: number, zoomWheelStep?: number, minAcceptScore?: number, dragFn?: Function, onLocateFailed?: Function, dryRun?: boolean }', desc: '目标世界坐标、大地图底图路径/键名、缩放区间与拖拽安全区' },
    ],
    returns: 'Promise<{ ok, mapKey, target, sx, sy, worldCx?, worldCy?, scale, score, steps, drags, zooms, dragGain, elapsedMs, reason? }>',
    example: 'const loc = await meo.nav.focusMapCoord({\n  mapKey: "bigmap_region_a",\n  dataPath: "maps/region_a_d8.png",\n  downscaleFactor: 8,\n  target: { x: 3450, y: 5200 },\n  maxScale: 0.38,\n});\nif (loc.ok) await meo.click(loc.sx, loc.sy);',
    tags: ['focusMapCoord', 'bigmap', 'pan', 'zoom', '大地图', '平移聚焦', '滚轮缩放', '底图配准', 'GAP-113'],
  },
  {
    name: 'meo.nav.teleportToCoord',
    category: 'nav_3d',
    signature: 'await meo.nav.teleportToCoord({ target?, region?, openMap, switchRegion?, focusTarget?, pinPreds?, verifyPin?, confirmTeleport, waitArrival, mapTracker?, arrivalTolerancePx?, maxAttempts?, betweenAttemptsSec?, dryRun? })',
    summary: '通用大地图坐标传送闭环原语（GAP-100）：打开大地图 → 可选切区 → 聚焦/平移到目标世界坐标（或结合 meo.ui.selectNearestMapPin 找最近可点击传送针）→ 校验弹窗并确认传送 → 等待场景加载落地 → 可选调用 mapTracker.locate() 校验落地坐标在 arrivalTolerancePx 内。内置重试与 Fail-Loud：缺 openMap/confirmTeleport/waitArrival 回调、传了 pinPreds 却缺 verifyPin、指定了 region 却缺 switchRegion、重试耗尽或落地偏差超容差全部显式抛错，绝不静默当成功。',
    params: [
      { name: 'target', type: '{ x, y, name? }', desc: '目标世界坐标（用于 focusTarget 与落地坐标校验）' },
      { name: 'region', type: 'string', desc: '可选区域/大区 id；传入时必须同时提供 switchRegion，否则 Fail-Loud' },
      { name: 'openMap', type: '(ctx) => Promise<void|false>', desc: '必填：打开大地图的输入/感知步骤' },
      { name: 'switchRegion', type: '(ctx) => Promise<void|false>', desc: '可选：切换区域；返回 false 记为该次尝试失败并重试' },
      { name: 'focusTarget', type: '(ctx) => Promise<void|false>', desc: '可选：把大地图平移/缩放到 target（返回 false 视为聚焦失败）' },
      { name: 'pinPreds / verifyPin / pinSelect', type: 'Array / Function / object', desc: '没有 target 或需要「找最近传送针」时使用：pinPreds 与 verifyPin 直接透传给 meo.ui.selectNearestMapPin，pinSelect 透传其其余参数（zoomPasses、onZoomOut、dismissPin 等）' },
      { name: 'confirmTeleport', type: '(ctx) => Promise<void|false>', desc: '必填：点击传送按钮/确认弹窗；返回 false 视为确认未生效并重试' },
      { name: 'waitArrival', type: '(ctx) => Promise<boolean|{ ok, pose? }>', desc: '必填：等待场景加载并落地，true 或 { ok: true } 视为已落地' },
      { name: 'mapTracker', type: '{ locate: async () => pose }', desc: '可选：落地后定位校验；locate 未命中或偏差 > arrivalTolerancePx 会触发重试' },
      { name: 'arrivalTolerancePx / maxAttempts / betweenAttemptsSec', type: 'number', desc: '落地容差（默认 240px）/ 重试次数（默认 2）/ 重试间隔（默认 0.6s）' },
      { name: 'dryRun', type: 'boolean', desc: '仅校验配置并返回执行计划，零输入零点击' },
    ],
    returns: 'Promise<{ ok: true, attempts, target, region, pin, landed, distancePx?, verified, arrivalTolerancePx, elapsedMs, logs }>（配置或流程失败时抛 Error，err.result 携带最后一次失败明细）',
    example: 'await meo.nav.teleportToCoord({\n  target: { x: 3600, y: 5200, name: "锚点A" },\n  region: "regionA",\n  openMap: async () => { await meo.key("m", "tap", 60); await meo.sleep(0.6); },\n  switchRegion: async () => { await meo.click(120, 80); await meo.sleep(0.4); },\n  focusTarget: async () => { await meo.ui.panAndFind({ region: "200,150,1500,800", dragFrom: [900, 520], stepPx: 260 }); },\n  confirmTeleport: async () => { await meo.click(1680, 960); await meo.sleep(0.5); },\n  waitArrival: async () => { await meo.sleep(3.0); return true; },\n  mapTracker: tracker,\n  arrivalTolerancePx: 240, maxAttempts: 2,\n});',
    gotchas: '切区/透视弹窗等易错步骤必须由你自己的回调实现并返回 false 表示失败，本原语只做闭环编排与重试；landed 坐标校验依赖 mapTracker.locate()，没有地图底图匹配就别传 mapTracker（否则无法判定位会按 pose 丢失重试）。',
    tags: ['teleport', 'map', '传送', '大地图', 'fast_travel', 'GAP-100', '闭环'],
  },

  // ── realtime_control ──
  {
    name: 'meo.rt.createController',
    category: 'realtime_control',
    signature: 'const ctrl = meo.rt.createController({ hz, captureMode, sensors, signals, fusions, probes, gcdMs, rules: [{ id, when, steps, verifyEffect, verifyAfterMs, verifyWindowMs, verifyMode, maxVerifyStaleMs, onReceipt }], plan, onTick, stopWhen, hud, maxTicks, maxDurationSec }); const stats = await ctrl.run(initialContext);',
    summary: '通用实时可打断抢占式动作调度器与优先级策略引擎：单帧高速多维感知 + 信号防抖 + 异步低频探针 + 非阻塞动作序列步进 + 高优规则毫秒级抢占并自动释放全部键鼠 + 实时性能与战术 HUD 遥测。支持逐次动作回执与可暂停恢复的条件排轴，等待确认时轨道可复用。回调通过 state.captureSource 可核对 WGC 帧身份。含视觉传感器时，重复帧不推进视觉防抖、动作判定与效果回执，定时释放继续运行。',
    params: [
      { name: 'hz', type: 'number', desc: '目标控制频率（默认 30，支持 1~120Hz）' },
      { name: 'captureMode', type: '"fast_screen" | "dxgi" | "wgc" | "wgc_hdr" | "screencast" | "screen" | "auto"', desc: '默认 "fast_screen"（优先原生 DXGI 零阻塞抓帧，自动回退 Pinned DIBSection）；"wgc" 支持被遮挡窗口原生高帧率捕获；"screencast" 适用于 CDP 网页高频流' },
      { name: 'sensors', type: 'Array<{ id, kind, ... }>', desc: '每帧并发执行的原生 Scan 传感器列表' },
      { name: 'signals', type: 'Record<sensorId, { sustainTicks?, releaseTicks?, emaAlpha? }>', desc: '传感器防抖/滤波配置' },
      { name: 'fusions', type: 'Array<{ id, sensors, mode?: "coincide"|"sequence"|"all"|"any", windowMs?, minCount? }>', desc: '跨模态时间窗联合融合配置（输出至 state.fusions[id].active）' },
      { name: 'probes', type: 'Array<{ id, intervalMs, run: async (state) => any }>', desc: '非阻塞低频异步探针（如 OCR/结算检查）' },
      { name: 'rules', type: 'Array<{ id, track?, priority?, cooldownMs?, group?, groupCooldownMs?, ignoreGcd?, interrupt?, interruptible?, interruptTracks?, confidence?, verifyAfterMs?, verifyWindowMs?, verifyMode?, maxVerifyStaleMs?, verifyEffect?, onReceipt?, when, steps }>', desc: '按优先级独立仲裁，默认 action 轨，可并设 movement / camera。interruptTracks 为 "self"、"all" 或轨道数组。when(state) 同步判断，steps 为动作数组或 (state) => 数组，支持多步和前置 wait。' },
      { name: 'rules[].verifyEffect', type: '(before, after) => boolean', desc: '计划成员和 onReceipt 必填。快照含 scan、signals、context（浅拷贝）、nowMs。回执模式在首个非等待动作（含 fn）执行前取 before，最后一个动作完成后从下一帧验效。末尾 wait 继续占轨，抢占或遮挡不会中断已完成的输入。仅配置验效的旧规则沿用触发基准。confirmed/timeout 各计一个样本，中断或取消不计。' },
      { name: 'rules[].verifyAfterMs', type: 'number', desc: '单点延迟，默认 280ms，取到期后的首个新鲜帧。' },
      { name: 'rules[].verifyWindowMs', type: '[number, number]', desc: '非负毫秒区间 [起点, 终点]，优先于 verifyAfterMs。' },
      { name: 'rules[].verifyMode', type: '"any" | "hold"', desc: '默认 any 首次命中确认。hold 要求每次采样均命中直到尾帧，首次不符即失败。' },
      { name: 'rules[].maxVerifyStaleMs', type: 'number', desc: '可容忍的采样间隔（毫秒），默认 Math.max(250, 4 * 1000 / hz)。过期不采信，回执 timeout / stale_frame。' },
      { name: 'rules[].onReceipt', type: '(receipt, state) => void', desc: '每次尝试仅一次，只读 { attemptId, ruleId, track, status, reason, requestedAt, dispatchedAt, inputCompletedAt, resolvedAt, elapsedMs }。status 为 confirmed / timeout / interrupted（未播完被抢占或遮挡）/ cancelled（退出）。时间取同一帧时钟，未发出或未播完对应时间为 null，elapsedMs 自请求起算。' },
      { name: 'plan', type: '{ steps: (string | { id?, ruleId, optional?, skipWhen?, timeoutMs?, maxRetries? })[], loop?, defaultTimeoutMs?, maxRetries?, pauseWhen?, resumeWhen?, onFailure? }', desc: '可选非空步骤表，字符串即 ruleId，默认单轮。只约束表内规则，确认后推进。skipWhen(state) 为真时同帧跳到下一步。optional 在 when 为假时继续等待，达到 timeoutMs 或重试耗尽才跳过。默认等待 5000ms，超时须为正数，逐步重试默认 2 次，可用非负整数覆盖。pauseWhen(state) 为真时暂停派发计划、冻结等待，已启动输入和验效仍独立完成。' },
      { name: 'plan.onFailure', type: '"retry" | "skip" | "restart" | "pause" | "suspend" | "abort" | (state, failure) => decision', desc: 'failure 含 reason（condition_timeout / verify_timeout / interrupted）、stepIndex、stepId、ruleId、retries、maxRetries、waitingMs、receipt。默认 retry 重新观察，耗尽后必选步中止、可选步跳过。restart 从头开始。pause/suspend 暂停计划，resumeWhen(state) 为真时恢复，未传则下一有效帧恢复。abort 返回 ok:false、reason:plan_aborted。' },
      { name: 'stopWhen', type: '(state) => boolean | string', desc: '返回真值结束控制器。非循环计划完成后其他规则仍运行，可用 s => s.plan.status === "completed" 退出。' },
      { name: 'maxTicks', type: 'number', desc: '最大有效帧数，默认 0 不限。' },
      { name: 'maxDurationSec', type: 'number', desc: '最长运行时长保护（秒，强烈建议显式配置）' },
      { name: 'hud', type: '{ enabled?, title?, intervalMs?, formatLines?, overlayBoxes? }', desc: '可选节流战术 HUD 与匹配框叠层' },
    ],
    returns: '控制器 { run(initialContext?), releaseAllInputs() }。run 返回 Promise<{ ok, reason, ticks, elapsedSec, actualHz, captureMs, tickMs, ruleHits, ruleEfficacy, maturity, preemptions, occludedTicks, probes, context, plan? }>。启用时 state.plan 与结果 plan 为只读 { status, stepIndex, stepId, ruleId, cycles, retries, failures, lastFailure, waitingMs }，状态 waiting / dispatching / verifying / paused / suspended / completed / aborted / cancelled。',
    example: `const ctrl = meo.rt.createController({
  hz: 30, maxDurationSec: 15,
  sensors: [{ id: "pointer", kind: "cursor_state" }],
  // 示例假定已实测 F2 可隐藏光标，接入时替换为目标应用的输入和信号。
  plan: { steps: ["hidePointer"], maxRetries: 2 },
  rules: [{
    id: "hidePointer", when: s => s.scan.pointer.showing === true,
    steps: [{ type: "key", key: "f2", holdMs: 40 }],
    verifyWindowMs: [40, 400], verifyMode: "any",
    verifyEffect: (before, after) => before.scan.pointer.showing && after.scan.pointer.showing === false,
    onReceipt: r => meo.log(r.ruleId + " " + r.status),
  }],
  stopWhen: s => s.plan.status === "completed",
});
const stats = await ctrl.run();`,
    gotchas: '脚本编辑器「实时策略」可视化配置，默认仅观察。检查 realtime_policy 成果与实测验效条件，未验证的回执不代表成功。用 { type: "wait", ms: 180 } 保持非阻塞步进，回调应简短。plan 的步骤引用规则 id，动作序列仍放在 rules[].steps 内。',
    tags: ['rt', 'createController', '调度器', '抢占', '实时', '连招', '闪避', '状态机', 'plan', '排轴', '回执', 'onReceipt', 'verifyEffect', 'verifyWindowMs', 'verifyMode', 'maxVerifyStaleMs', 'resumeWhen'],
  },
  {
    name: 'meo.rt.createTargetTracker',
    category: 'realtime_control',
    signature: 'const tracker = meo.rt.createTargetTracker({ aimX?, aimY?, deadzoneX?, kpYaw?, maxStepX?, searchSweepStepX?, searchContinuous? })',
    summary: '通用 2D/3D 视觉目标追踪与视角伺服控制器：根据每帧目标框输出平滑 PD 水平/垂直相对转向增量、距离区间与丢目标记忆方向扫视（支持 searchContinuous: true 进行 360° 持续寻敌）。',
    params: [
      { name: 'opts', type: '{ aimX?, aimY?, deadzoneX?, kpYaw?, kdYaw?, kpPitch?, maxStepX?, minTargetWidthRatio?, maxTargetWidthRatio?, searchDelayMs?, searchSweepStepX?, searchMaxMs?, searchContinuous? }', desc: '伺服控制参数；searchContinuous=true 时丢目标后不受 searchMaxMs 截断，持续沿最后出现方向 360° 扫视' },
    ],
    returns: '{ update({ target, viewportWidth, viewportHeight, dtSec, locked }) => { hasTarget, dx, dy, distanceState, searching, shouldLockOn }, reset }',
    example: 'const tracker = meo.rt.createTargetTracker({ kpYaw: 380, deadzoneX: 0.06 });\nconst steer = tracker.update({ target: scan.targets.best, viewportWidth: 1920, viewportHeight: 1080, dtSec: state.dtSec });\nif (steer.dx) await meo.moveRelative(steer.dx, steer.dy);',
    tags: ['rt', 'createTargetTracker', '视觉追踪', '视角伺服', '索敌', '3D'],
  },
  {
    name: 'meo.rt.createSlotTracker',
    category: 'realtime_control',
    signature: 'const slots = meo.rt.createSlotTracker({ slots?: [1,2,3], abilities?: [{ id, defaultCooldownMs?, weight?, mustSpendBeforeSwap?, assumeReadyOffField? }], minFieldMs?, maxFieldMs?, swapCooldownMs?, slotDebounceTicks? })',
    summary: '通用多槽位后台技能冷却与轮换记忆器（GAP-61）：实时同步在场/离场槽位技能状态（内置 slotDebounceTicks 多帧防特效抖动）、经验自学习冷却时长、接收 OCR 精确倒计时（reportCooldownMs），确保在场可放技能打完再切人并在后台冷却转好时立刻推荐切回释放，零角色硬编码。',
    params: [
      { name: 'opts', type: '{ slots?, abilities?, minFieldMs?, maxFieldMs?, swapCooldownMs?, slotDebounceTicks?, initialSlot? }', desc: '槽位列表与通用技能定义（slotDebounceTicks 默认 3 帧防强特效误闪）' },
    ],
    returns: '{ sync(nowMs, { activeSlot, visibleReady, hpBySlot, forceSlotSwitch? }), reportCast(slot, abilityId, nowMs, explicitCdMs?), reportCooldownMs(slot, abilityId, remainingMs, nowMs), hasUnspentAbilities(nowMs), recommendSwap(nowMs, { respectUnspent?, ignoreUnspentAbilities?, preferredIdleSlot?, slotPriority?, minFieldMs?, maxFieldMs?, lowHpRatio?, excludeSlots? }?), getSlotState(slot, nowMs), getAllSlots(nowMs), snapshot(nowMs) }',
    example: 'const slots = meo.rt.createSlotTracker({ slots: [1, 2, 3], abilities: [{ id: "skill", defaultCooldownMs: 12000 }, { id: "aux", defaultCooldownMs: 16000 }, { id: "ult", defaultCooldownMs: 25000, assumeReadyOffField: false }] });\nslots.sync(now, { activeSlot, visibleReady: { skill: eReady, aux: kiboReady, ult: ultReady }, hpBySlot });\nconst rec = slots.recommendSwap(now);\nif (rec.shouldSwap) press(String(rec.targetSlot));',
    tags: ['rt', 'createSlotTracker', '后台冷却', '切人', '轮换', '多槽位', '技能管理'],
  },
  {
    name: 'meo.rt.runOnDemand',
    category: 'realtime_control',
    signature: 'const res = await meo.rt.runOnDemand({ name?, shouldEngage, onEngage, onDisengage?, onStateChange?, idlePollMs?, backoffPollMs?, sustainHits?, cooldownMs?, maxSessions?, maxDurationSec?, continueOnError?, dryRun? })',
    summary: '通用低占静默值守与按需自动接管原语（GAP-106）：空闲期以只读低频退避巡检保持极低资源占用（零输入、零焦点抢占、零音频采集），连续 sustainHits 帧命中触发条件后自动调用 onEngage 拉起高频控制会话，结束后在 finally 中通过 onDisengage 强制释放设备与高耗通道并返回静默待机。',
    params: [
      { name: 'shouldEngage', type: 'async (ctx) => boolean | { engage: boolean, backedOff?: boolean, detail?: any }', desc: '必填：待机期只读判定函数；返回 { engage: false, backedOff: true } 时自动拉长至 backoffPollMs 进一步降耗' },
      { name: 'onEngage', type: 'async (ctx) => any', desc: '必填：连续 sustainHits 帧命中后执行的接管逻辑（如启动音频 + createController().run()）' },
      { name: 'onDisengage', type: 'async (ctx, result, error) => void', desc: '可选：每次接管结束后在 finally 必然执行的资源释放钩子（停音频、隐 HUD、松键）' },
      { name: 'idlePollMs / backoffPollMs / sustainHits / cooldownMs', type: 'number', desc: '待机巡检间隔（默认 800ms）/ 退避间隔（默认 2500ms）/ 连续确认帧数（默认 2）/ 结束后静默冷却（默认 2500ms）' },
      { name: 'maxSessions / maxDurationSec', type: 'number', desc: '最大接管次数与最长值守时长（均默认 0=持续值守直到用户停止；配合 flow.settings.script_timeout=0 可无限驻留）' },
    ],
    returns: 'Promise<{ ok, dryRun, name, reason, sessions, succeededSessions, failedSessions, standbyPolls, falseAlarms, totalStandbyMs, totalActiveMs, elapsedMs, lastSession }>',
    example: 'await meo.rt.runOnDemand({\n  name: "auto_engage_standby",\n  idlePollMs: 800, backoffPollMs: 2500, sustainHits: 2, cooldownMs: 2500,\n  shouldEngage: async () => {\n    const s = await meo.scan([{ id: "cur", kind: "cursor_state" }, { id: "target", kind: "hsv_blobs", region: "100,65,1680,760", hMin: 345, hMax: 15, sMin: 58, vMin: 60, minArea: 10 }], { fresh: true, mode: "fast_screen", ephemeral: true });\n    if (!s.results.cur?.isForeground) return { engage: false, backedOff: true };\n    return { engage: Boolean(s.results.cur?.pointerLocked && (s.results.target?.blobs?.length > 0)) };\n  },\n  onEngage: async () => await runActiveSession(),\n  onDisengage: async () => { await meo.audio.stop().catch(() => {}); },\n});',
    gotchas: 'shouldEngage 内严禁发送任何键鼠或调用 focusWindow；长时间挂载值守时请将流程 settings.script_timeout 设为 0。',
    tags: ['rt', 'runOnDemand', '值守', '异步挂载', '按需接管', '静默待机', '低占用', 'GAP-106'],
  },
  {
    name: 'meo.cursorState',
    category: 'realtime_control',
    signature: 'const cs = await meo.cursorState({ hwnd?, expectPointerLocked?, expectShowing? })',
    summary: '在本机或来源子会话查询系统光标状态、指针锁定与客户区位置。CDP 只支持 expectPointerLocked，按 document.pointerLockElement 和页面身份判断，无系统前景标记（也支持作为 Scan 传感器 kind: "cursor_state"）。',
    params: [{ name: 'opts', type: '{ hwnd?, expectPointerLocked?, expectShowing?, expectHash? }', desc: '可选校验条件' }],
    returns: 'Promise<{ showing, pointerLocked, isForeground, insideClient, cursorHash, x, y, matched } | { source: "cdp", targetVerified, targetId, frameId, loaderId, pointerLocked, matched }>',
    example: 'const cs = await meo.cursorState();\nif (!cs.pointerLocked) meo.log("当前处于自由光标/菜单界面");',
    tags: ['cursorState', '指针锁', 'PointerLock', '光标', '菜单检测'],
  },
  {
    name: 'meo.audio.start',
    category: 'realtime_control',
    signature: 'await meo.audio.start({ hwnd?, mode?: "auto"|"process"|"system", recordBuffer?: boolean })',
    summary: '开启 Windows 原生 WASAPI 音频回环采集（默认优先按目标窗口 PID 进程级独占抓音，不混入电脑其他软件声音，自动回退系统回环）；开启后即可在 meo.scan / createController 中使用 audio_rms_spike / audio_band_energy / audio_template_match 传感器。',
    params: [{ name: 'opts', type: '{ hwnd?, pid?, mode?, recordBuffer? }', desc: '音频回环配置' }],
    returns: 'Promise<{ ok, mode, pid, sampleRate }>',
    example: 'await meo.audio.start({ mode: "auto" });\n// 随后可在 createController.sensors 直接使用 kind: "audio_band_energy"',
    tags: ['audio', 'WASAPI', '音频', '声音', '预警', 'FFT', '声纹'],
  },
  {
    name: 'meo.audio.stop',
    category: 'realtime_control',
    signature: 'await meo.audio.stop({ saveWavPath? })',
    summary: '停止 WASAPI 音频回环采集（若开启了 recordBuffer 且传入 saveWavPath，则自动落盘 16-bit PCM WAV）。',
    params: [{ name: 'opts', type: '{ saveWavPath? }', desc: '可选保存路径' }],
    returns: 'Promise<{ ok, recordedSamples, durationMs, wavPath }>',
    example: 'await meo.audio.stop();',
    tags: ['audio', 'stop', '音频'],
  },
  {
    name: 'meo.audio.registerTemplate',
    category: 'realtime_control',
    signature: 'await meo.audio.registerTemplate({ templateKey, wavPath?, startMs?, durationMs?, slices? })',
    summary: '从 WAV 音频片段或当前实时缓冲提取多频段声纹模板，供 audio_template_match 使用。templateKey 为 1–128 字符，最多 128 项、128 KiB，超限报错。重复键更新原模板，清空缓存后需重新注册。',
    params: [{ name: 'opts', type: '{ templateKey, wavPath?, startMs?, durationMs?, slices? }', desc: 'durationMs 为 40–3000 毫秒，slices 为 2–16。没有实时样本时请检查 meo.audio.status()' }],
    returns: 'Promise<{ ok, templateKey, sampleRate, durationMs }>',
    example: 'await meo.audio.registerTemplate({ templateKey: "chime", wavPath: "audio.wav", startMs: 1200, durationMs: 250 });',
    tags: ['audio', 'template', '声纹', '音效匹配'],
  },

  // ── data_files ──
  {
    name: 'meo.checkpoint',
    category: 'data_files',
    signature: 'const cp = meo.checkpoint(key)',
    summary: '持久化分段断点续跑器（cp.isDone(id) / cp.markDone(id, meta) / cp.reset()），长流程中断后可续跑。',
    params: [{ name: 'key', type: 'string', desc: '唯一断点键名' }],
    returns: '{ isDone, markDone, getMeta, setMeta, reset, data }',
    example: 'const cp = meo.checkpoint("daily_sweep_v1");\nif (!cp.isDone("step_a")) {\n  // 执行阶段 A\n  cp.markDone("step_a");\n}',
    tags: ['checkpoint', '断点续跑', '状态持久化'],
  },
  {
    name: 'meo.http',
    category: 'data_files',
    signature: 'await meo.http(urlOrOpts, init = {})',
    summary: '发起 HTTP/JSON 请求（对接 Webhook 或本地 Sidecar 接口）。同时支持 (url, init) 与 ({ url, method, headers, body, json, timeout, timeoutMs }) 两种写法；对象 body 自动 JSON 序列化并补 Content-Type；timeoutMs 最低 50ms。',
    params: [
      { name: 'urlOrOpts', type: 'string | { url, method?, headers?, body?, json?, timeout?, timeoutMs?, maxBytes?, binary? }', desc: '请求地址或完整配置对象' },
      { name: 'init', type: '{ method?, headers?, body?, json?, timeout?, timeoutMs?, maxBytes?, binary? }', desc: '当首参为字符串时的请求选项（timeout 单位秒，timeoutMs 单位毫秒，默认 15000）' },
    ],
    returns: 'Promise<{ status, ok, text, body, json, bytes?, truncated?, dryRun? }>',
    example: 'const res = await meo.http("http://127.0.0.1:9000/status", { timeoutMs: 2000 });\n// 也支持单对象写法与自动 JSON 序列化\nawait meo.http({ url: "http://127.0.0.1:9000/action", method: "POST", body: { x: 100, y: 200 }, timeoutMs: 1000 });',
    tags: ['http', '网络', 'webhook', '请求', 'sidecar'],
  },

  // ── ui_feedback ──
  {
    name: 'meo.requestReview',
    category: 'ui_feedback',
    signature: 'await meo.requestReview(reason)',
    summary: '主动触发 AI 监督审查（把当前现场截图、变量与日志打包提交给本机 Agent 或 AI 模型诊断）。',
    params: [{ name: 'reason', type: 'string', desc: '异常或待诊断原因' }],
    returns: 'Promise<ReviewResult>',
    example: 'await meo.requestReview("连续 5 次未识别到主界面，请求诊断");',
    tags: ['review', 'AI监督', '自愈'],
  },

  // ── sidecar ──
  {
    name: 'meo.sidecar.ensure',
    category: 'sidecar',
    signature: 'await meo.sidecar.ensure(sidecarId, overrides = null)',
    summary: '确保指定本地扩展服务（Sidecar）处于健康运行状态，未启动时自动拉起并等待健康检查通过；返回 url（优先 base_url，缺省取 health_url 的 origin），若服务配置了 on_run_end_url 会自动向父进程登记运行结束/急停清理回调。',
    params: [
      { name: 'sidecarId', type: 'string | object', desc: '在设置 → 本地服务 中注册的 sidecar ID 或服务配置' },
      { name: 'overrides', type: 'object | null', desc: '本次调用的可选覆盖项' },
    ],
    returns: 'Promise<{ ok, url, health_url?, pid, status?, already_running?, external?, health? }>',
    example: 'const sc = await meo.sidecar.ensure("sidecar_local_helper");\nif (sc.ok && sc.url) await meo.http(sc.url + "/status");',
    tags: ['sidecar', '本地服务', '扩展', 'url'],
  },
  // ── v1.2 universal parity rich entries (GAP-141 ~ GAP-145) ──
  {
    name: 'meo.vision.runPipeline',
    category: 'vision_advanced',
    signature: 'const res = await meo.vision.runPipeline({ region, ops, head }, opts = {})',
    summary: '在原生 OpenCV 视觉内核中对单帧 ROI 执行声明式可组合图像预处理算子链与测量/识别输出头，零引擎硬编码适配任意环形仪表、暗底数字 OCR、颜色矩形与周期条纹信号。',
    params: [
      { name: 'spec.region', type: 'string', desc: '逻辑坐标 "x,y,w,h"（留空为全帧，自动经虚拟坐标空间缩放）' },
      { name: 'spec.ops', type: 'Array<{ op, ... }>', desc: '有序预处理算子链（最多 32 步）：rgb_range({ rMin..bMax, invert?, output? }) | hsv_range({ hsvSpace?:"deg"|"opencv", hMin..vMax, invert?, output?:"mask"|"binary"|"binary_inv"|"text_on_white"|"masked_bgr" }) | ring_mask({ cx?, cy?, rInner?, rOuter?, innerRatio?, outerRatio?, invert? }) | grayscale | invert | blur({ ksize?, sigma? }) | threshold({ value?, maxValue?, type?:"binary"|"binary_inv"|"otsu"|"otsu_inv"|"tozero" }) | adaptive_threshold({ blockSize?, c?, method?:"gaussian"|"mean", invert? }) | canny({ low?, high? }) | morphology({ mode?:"erode"|"dilate"|"open"|"close"|"gradient", ksize?, iterations?, shape?:"rect"|"ellipse"|"cross", applyToMask? }) | scale({ factor, interp?:"cubic"|"linear"|"area"|"nearest" }) | pad({ size, color? })' },
      { name: 'spec.head', type: '{ kind, ... }', desc: '必填输出头（注意字段名是 head 不是 output）：mask_ratio({ minRatio?, maxRatio?, minPixels? }) | color_rects({ minArea?, maxArea?, minWidth?, maxWidth?, minHeight?, maxHeight?, minAspect?, maxAspect?, minFillRatio?, maxResults?, sortBy?:"area"|"x"|"y" }) | profile_1d({ axis?:"x"|"y", smooth?, minPeakValue?, minPeakDistance?, minPeaks?, maxPeaks?, minFftPowerRatio?, minDominantBin?, maxDominantBin? }) | match_template({ asset, maskAsset?, threshold?, scales?, feature? }) | match_best_template({ templates, threshold?, scales?, feature?, topK?, earlyStopScore?, applyOpsToTemplates? }) | ocr({ profile?:"fast"|"accurate", singleLine?, scale? })' },
      { name: 'opts', type: 'object', desc: '可选 { fresh?: true, captureId?, sourceKey? }' },
    ],
    returns: 'Promise<{ ok, kind, found, matched, elapsedMs, ...headSpecificFields（ratio/rects/peaks/fftPowerRatio/dominantBin/best/matches/text/lines）}>',
    example: 'const res = await meo.vision.runPipeline({\n  region: "0,0,120,120",\n  ops: [\n    { op: "ring_mask", innerRatio: 0.35, outerRatio: 0.48 },\n    { op: "hsv_range", hsvSpace: "deg", hMin: 180, hMax: 240, sMin: 35, vMin: 50 },\n  ],\n  head: { kind: "mask_ratio", minRatio: 0.12 },\n});',
    gotchas: '输出头字段名必须是 head（不要写成 output）；做暗底细字 OCR 时，推荐 rgb_range/hsv_range 配 output: "text_on_white" 再接 scale({ factor: 2 }) + pad({ size: 8 }) + head: { kind: "ocr", singleLine: true }。',
    tags: ['pipeline', 'vision', 'ring_mask', 'hsv_range', 'rgb_range', 'color_rects', 'profile_1d', 'fft', 'ocr', '预处理', '管线', 'GAP-141'],
  },
  {
    name: 'meo.vision.matchTemplates',
    category: 'vision_template',
    signature: 'const res = await meo.vision.matchTemplates(templates, opts = {})',
    summary: '单帧单次 IPC 批量匹配最多 256 个候选模板并返回 Top-K 排名，支持先对 ROI 执行声明式 ops 预处理链与 earlyStopScore 早停，消除逐张 findImage 的 IPC 往返延迟。',
    params: [
      { name: 'templates', type: 'Array<string | { id?, asset, maskAsset?, threshold? }>', desc: '候选模板数组（素材库原始文件名字符串或配置对象）' },
      { name: 'opts.region', type: 'string', desc: '逻辑坐标 "x,y,w,h"（强烈建议缩小到图标/目标区域提速）' },
      { name: 'opts.ops', type: 'Array<{ op, ... }>', desc: '可选：与 runPipeline 同构的预处理算子链；可配 applyOpsToTemplates: true 同步处理模板' },
      { name: 'opts.threshold', type: 'number', desc: '默认匹配阈值（默认 0.72），可被单模板 threshold 覆盖' },
      { name: 'opts.topK', type: 'number', desc: '最多返回前 K 个命中结果（默认 5，上限 64）' },
      { name: 'opts.earlyStopScore', type: 'number', desc: '早停分数（如 0.94），一旦某模板达到即刻提前返回' },
      { name: 'opts.feature', type: '"color" | "gray" | "gradient"', desc: '特征模式，gradient（Sobel 梯度）抗明暗变化' },
    ],
    returns: 'Promise<{ ok, found, matched, count, evaluated, best, matches, id, name, score, x, y, centerX, centerY, elapsedMs }>',
    example: 'const hit = await meo.vision.matchTemplates(\n  [{ id: "icon_a", asset: "icon_a.png" }, { id: "icon_b", asset: "icon_b.png" }],\n  { region: "0,0,160,160", threshold: 0.75, topK: 3, earlyStopScore: 0.95 },\n);',
    gotchas: '模板须使用素材库原始文件名（不要传绝对路径）；Native 模板缓存维持 256 条与 64MB 双上限自动淘汰，高频循环无需手工释放。',
    tags: ['template', 'batch', 'matchTemplates', '多模板', '批量找图', '分类', '图标', 'GAP-141'],
  },
  {
    name: 'meo.require',
    category: 'data_files',
    signature: 'const mod = meo.require(modulePath)',
    summary: '在隔离脚本 Worker 内同步加载项目级共享 CommonJS 模块（.js / .json），支持模块内嵌套相对路径、循环依赖安全防护与单次运行内缓存，`.meobundle.json` 导出自动递归打包依赖。',
    params: [
      { name: 'modulePath', type: 'string', desc: '相对于 data/user-data/scripts/ 的模块路径（可省略 .js/.json 扩展名；子模块内部支持 ./ 与 ../ 相对路径）' },
    ],
    returns: '模块导出的 module.exports（.json 文件返回解析后的对象）',
    example: 'if (meo.getOpt("useModule", false)) {\n  const helper = meo.require("common/helper");\n  meo.log(typeof helper);\n}',
    gotchas: '严禁使用 .. 逃逸 scripts/ 目录、绝对路径、URL 协议或 node:* 内置模块（validate_flow 与运行时均会 Fail-Loud 拦截）；单个模块上限 512 KiB，单次运行最多加载 128 个模块。',
    tags: ['require', 'module', '模块', '复用', '脚本拆分', 'CommonJS', 'GAP-142'],
  },
  {
    name: 'meo.rt.runSentinelGroup',
    category: 'realtime_control',
    signature: 'const stats = await meo.rt.runSentinelGroup({ name?, hz?, captureMode?, region?, humanYieldMs?, maxDurationSec?, maxTicks?, triggers, onStart?, onTick?, onStateChange? })',
    summary: '常驻哨兵并行触发器组：单帧共享采帧总线（Frame Hub）供多个低耦合触发器并发只读观测，按 priority 仲裁唯一输入租约（高优安全抢占并自动释放冲突键鼠），内置人工输入让权守卫与独立运行期热开关。回调可查看 frame.scanSource 与 frame.captureSource。重复 WGC 帧不会累加视觉触发器的 sustainHits，会话变化时重新计数。',
    params: [
      { name: 'config.hz', type: 'number', desc: '采帧巡检频率（默认 10，范围 0.5~60Hz）' },
      { name: 'config.captureMode', type: '"fast_screen" | "wgc" | "wgc_hdr" | "screencast" | "auto"', desc: '抓帧通道（默认 "fast_screen"；窗口可能被遮挡时可选 "wgc"）' },
      { name: 'config.humanYieldMs', type: 'number', desc: '人工输入让权静默窗（ms，默认 450，设为 0 关闭）；检测到物理键鼠活动时暂停派发 yieldToHuman 触发器' },
      { name: 'config.maxDurationSec', type: 'number', desc: '最长运行时长保护（秒，0 表示常驻直到手动停止或 ctrl.stop()）' },
      { name: 'config.triggers', type: 'Array<{ id, name?, enabled?, priority?, intervalMs?, cooldownMs?, sustainHits?, exclusive?, preemptible?, yieldToHuman?, needsCapture?, sensors?, shouldTrigger?(frame, ctrl), run(match, ctrl), onPreempt?, onFinish? }>', desc: '触发器数组：每个触发器须提供唯一 id、run(match, ctrl) 回调，以及 sensors[] 或 shouldTrigger(frame, ctrl) 之一。frame 含 { tick, nowMs, scan, capture, memo(key, fn) }；ctrl 含 { stop(reason), setEnabled(id, bool), isEnabled(id), signal, sdk }' },
    ],
    returns: 'Promise<{ ok, name, reason, ticks, elapsedMs, triggers: Record<id, { name, enabled, priority, exclusive, fires, successes, failures, preemptions, suppressed, yielded }> }>',
    example: 'await meo.rt.runSentinelGroup({\n  name: "companion_watch",\n  hz: 10,\n  humanYieldMs: 500,\n  maxDurationSec: 10,\n  triggers: [\n    {\n      id: "popup_dismiss",\n      priority: 80,\n      cooldownMs: 800,\n      shouldTrigger: (frame) => Boolean(frame.memo("has_popup", () => false)),\n      run: async (_match, ctrl) => {\n        if (!ctrl.signal.aborted) await meo.key("esc");\n      },\n    },\n  ],\n});',
    gotchas: '执行回调字段名是 run（不是 onTrigger）；高优触发器抢占低优触发器时会自动触发低优的 ctrl.signal.abort() 并调用 releaseAllKeys()；运行期间可通过运行台卡片、POST /api/runs/:id/sentinel-toggle 或变量 sentinel.<id>.enabled 实时热切换单个触发器开关。',
    tags: ['sentinel', 'parallel', 'companion', 'trigger', '哨兵', '伴侣', '并行', '触发器', '人工让权', 'GAP-143'],
  },
  {
    name: 'meo.audio.setProcessMute',
    category: 'realtime_control',
    signature: 'const res = await meo.audio.setProcessMute(muted = true, opts = {})',
    summary: '通过原生 Windows WASAPI（IAudioSessionManager2 / ISimpleAudioVolume）静音或恢复目标窗口所属进程音频，默认自动挂载父进程运行结束/急停恢复钩子，防止任务异常退出后目标永久静音。',
    params: [
      { name: 'muted', type: 'boolean', desc: 'true 静音，false 取消静音（默认 true）' },
      { name: 'opts.pid', type: 'number', desc: '可选目标进程 PID（缺省自动取当前绑定窗口所属进程 PID）' },
      { name: 'opts.volume', type: 'number', desc: '可选设置 0~1 相对音量（留空不改音量仅改静音）' },
      { name: 'opts.autoRestore', type: 'boolean', desc: '是否在运行结束或急停时自动恢复进入前原静音/音量状态（默认 true）' },
    ],
    returns: 'Promise<{ ok, found, pid, muted, previousMuted, volume }>',
    example: 'await meo.audio.setProcessMute(true, { autoRestore: true });',
    gotchas: '仅在目标进程已创建至少一个音频会话后 found 为 true；预演（dryRun）模式不会修改真实系统音量。',
    tags: ['audio', 'mute', 'wasapi', '静音', '音量', '挂机', '进程静音', 'GAP-144'],
  },
  {
    name: 'meo.ui.controlAction',
    category: 'ui_automation',
    signature: 'const res = await meo.ui.controlAction({ action, automationId?, name?, controlType?, className?, value?, index?, matchIndex?, includeChildDialogs? })',
    summary: '通过原生 UI Automation 与 Win32 控件消息双轨对本机桌面窗口控件执行确定性点击、下拉列表读取/选择或文本写入（同时兼容现代 WPF/UIA Pattern 与传统 Win32/WinForms 控件及 #32770 模态子对话框）。',
    params: [
      { name: 'opts.action', type: '"invoke" | "select_item" | "set_value" | "list_items"', desc: '必填动作类型：invoke（触发按钮）、list_items（枚举下拉/列表项）、select_item（按 value 或 index 选中项）、set_value（向输入框写值）' },
      { name: 'opts.automationId / name / controlType / className', type: 'string', desc: '至少提供一项定位控件（className 支持 * 通配符，如 WindowsForms*.COMBOBOX.*）；建议先用 inspect_ui_controls 查看属性' },
      { name: 'opts.value', type: 'string', desc: 'set_value 必填写入文本；select_item 按项文本匹配时提供' },
      { name: 'opts.index', type: 'number', desc: 'select_item 按 0 基序号选中时提供（与 value 二选一）' },
      { name: 'opts.matchIndex', type: 'number', desc: '命中多个同类控件时显式消歧的 0 基下标（不填且多匹配时 Fail-Loud 报歧义）' },
      { name: 'opts.includeChildDialogs', type: 'boolean', desc: '是否同时扫描同进程弹出的可见 #32770 模态对话框（默认 false）' },
    ],
    returns: 'Promise<{ ok, found, action, method, controlType?, name?, automationId?, items?, selectedIndex?, selectedValue?, value?, matchCount }>',
    example: 'const list = await meo.ui.controlAction({\n  action: "list_items",\n  controlType: "ComboBox",\n  includeChildDialogs: true,\n});\nif (list.found && list.items?.length) {\n  await meo.ui.controlAction({ action: "select_item", controlType: "ComboBox", index: 0, includeChildDialogs: true });\n}',
    gotchas: '仅支持本机非 CDP 桌面窗口（子会话与 CDP 模式会 Fail-Loud 拒绝）；不要把 action 误写成 "click" / "select" / "type"。蓝图编排可使用同名节点 vision.ui_control_action。',
    tags: ['uia', 'ui_control', 'combobox', 'win32', '控件', '下拉框', '写值', '按钮', 'GAP-145'],
  },
  ...require('./sdk-methods').entries,
  ...require('./catalog-extension').sdkEntries,
];

// Aliases are separate API names with identical semantics. Keep the signature
// and examples tied to their canonical entry, including any parameter updates.
const ratio = SDK_CATALOG.find(entry => entry.name === 'meo.readRatio');
SDK_CATALOG.push({ ...ratio, name: 'meo.vision.readRatio',
  signature: ratio.signature.replace('meo.readRatio', 'meo.vision.readRatio'),
  example: ratio.example.replace('meo.readRatio', 'meo.vision.readRatio'),
});

// Runtime coverage is independently checked by tests/sdk-completeness.test.mjs.
const VALID_MEO_ROOT_PROPS = new Set();
const VALID_MEO_SUB_PROPS = Object.create(null);
const bySymbol = new Map();
for (const entry of SDK_CATALOG) {
  const symbol = entry.name.slice(4);
  if (bySymbol.has(symbol)) throw new Error('重复的 SDK 条目 ' + entry.name);
  bySymbol.set(symbol, entry);
  const [root, member] = symbol.split('.');
  VALID_MEO_ROOT_PROPS.add(root);
  if (member) (VALID_MEO_SUB_PROPS[root] ||= new Set()).add(member);
}
function exactSymbol(name) {
  const raw = String(name || '').trim().replace(/^meo\./i, '');
  return bySymbol.get(raw) || SDK_CATALOG.find(entry => entry.name.toLowerCase() === 'meo.' + raw.toLowerCase());
}

// Common hallucinations made by weak/small LLMs -> exact real API guidance
const SDK_HALLUCINATION_ALIASES = {
  wait: 'meo.sleep(seconds)',
  delay: 'meo.sleep(seconds)',
  sleepMs: 'meo.sleep(ms / 1000)（注意 meo.sleep 单位是秒）',
  waitText: 'meo.findText(query, { region, scale: 2 })（配合循环或蓝图 vision.wait_text）',
  waitForText: 'meo.findText(query, { region, scale: 2 })',
  waitImage: 'meo.findImage(asset, { region, threshold })（配合循环或蓝图 vision.wait_image）',
  waitForImage: 'meo.findImage(asset, { region, threshold })',
  clickImage: '先 const h = await meo.findImage(asset); if (h.found) await meo.click(h.centerX, h.centerY);',
  clickText: '先 const t = await meo.findText(query, { region }); if (t.found) await meo.click(t.x, t.y);',
  pressKey: 'meo.key("space")',
  sendKey: 'meo.key("space")',
  keyPress: 'meo.key("space")',
  hotkey: 'meo.combo("ctrl+a")',
  sendCombo: 'meo.combo("ctrl+a")',
  getPixel: 'meo.readPixel(x, y)',
  pixel: 'meo.readPixel(x, y)',
  screenshot: 'meo.capture(true) 或 meo.saveCapture("name")',
  takeScreenshot: 'meo.capture(true) 或 meo.saveCapture("name")',
  nextFrame: 'meo.withFrame({ mode: "fast_screen" }, async (frame) => { ... })（单帧复用作用域，退出自动释放原生帧句柄）',
  next_frame: 'meo.withFrame({ mode: "fast_screen" }, async (frame) => { ... })（单帧复用作用域，退出自动释放原生帧句柄）',
  grabFrame: 'meo.withFrame({ mode: "fast_screen" }, async (frame) => { ... })',
  findOcr: 'meo.findText(query, { region }) 或 meo.ocr(region)',
  ocrText: 'meo.ocr(region, { scale: 2 })',
  runFlow: 'meo.runSubflow(flowId, overrides)',
  callSubflow: 'meo.runSubflow(flowId, overrides)',
  aborted: 'meo.checkStop()（在循环内直接调用，无需判断布尔属性）',
  isStopped: 'meo.checkStop()',
  switchSession: 'meo.withSession("child_session", async () => { ... })',
  useSession: 'meo.withSession("child_session", async () => { ... })',
  mouseClick: 'meo.click(x, y, opts)',
  mouseDown: 'meo.mouseButton("left", "down")',
  mouseUp: 'meo.mouseButton("left", "up")',
  pressMouse: 'meo.mouseButton("left", "tap")',
  readBar: 'meo.vision.measureBar(region, opts)',
  measureProgress: 'meo.vision.measureBar(region, opts)',
  pipeline: 'meo.vision.runPipeline({ region, ops, head })',
  runPipeline: 'meo.vision.runPipeline({ region, ops, head })',
  matchBatch: 'meo.vision.matchTemplates(templates, opts)',
  matchTemplates: 'meo.vision.matchTemplates(templates, opts)',
  sentinel: 'meo.rt.runSentinelGroup({ hz, humanYieldMs, maxDurationSec, triggers })',
  runSentinelGroup: 'meo.rt.runSentinelGroup({ hz, humanYieldMs, maxDurationSec, triggers })',
  muteProcess: 'meo.audio.setProcessMute(true)',
  setProcessMute: 'meo.audio.setProcessMute(true)',
  controlAction: 'meo.ui.controlAction({ action, automationId, name, controlType })',
  clickControl: 'meo.ui.controlAction({ action: "invoke", name: "..." })',
  createController: 'meo.rt.createController(config)',
  createTracker: 'meo.rt.createTargetTracker(opts)',
  mouseMove: 'meo.move(x, y, duration)',
  mouseDrag: 'meo.drag(x1, y1, x2, y2, duration)',
  type: 'meo.typeText(text)',
  info: 'meo.log(msg, "info")',
  warn: 'meo.log(msg, "warn")',
  error: 'meo.log(msg, "error")',
};

function levenshtein(a, b) {
  const s = String(a || '').toLowerCase();
  const t = String(b || '').toLowerCase();
  const m = s.length;
  const n = t.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const tmp = dp[j];
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n];
}

function suggestClosest(unknown, candidates, maxDist = 4) {
  let best = '';
  let bestDist = Infinity;
  const low = String(unknown || '').toLowerCase();
  for (const cand of candidates) {
    const d = levenshtein(low, cand);
    if (d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return bestDist <= maxDist ? best : '';
}

function suggestSdkSymbol(propName, subPropName = '') {
  if (subPropName && VALID_MEO_SUB_PROPS[propName]) {
    const closest = suggestClosest(subPropName, [...VALID_MEO_SUB_PROPS[propName]], 4);
    if (closest) return `meo.${propName}.${closest}`;
    return `meo.${propName} 可用方法：${[...VALID_MEO_SUB_PROPS[propName]].join(', ')}`;
  }
  if (SDK_HALLUCINATION_ALIASES[propName]) {
    return SDK_HALLUCINATION_ALIASES[propName];
  }
  const closest = suggestClosest(propName, [...VALID_MEO_ROOT_PROPS], 4);
  if (closest) return `meo.${closest}`;
  // Check nested namespaces for method name
  for (const [ns, set] of Object.entries(VALID_MEO_SUB_PROPS)) {
    if (set.has(propName)) return `meo.${ns}.${propName}`;
  }
  return '';
}

// ── 7 Production Generic Starter Recipes (Blueprint & MeoScript) ──
const FLOW_RECIPES = [
  {
    id: 'adb_bound_scan', mode: 'script', category: '通用脚本',
    title: 'Android 指定用户与屏幕只读检测',
    summary: '核对来源、单帧检测多条规则、读取分段计时，结束时清理设备会话。',
    tags: ['ADB', '设备', '多屏', 'Android', 'server', '同帧'],
    when_to_use: '先用 probe_adb_target 核对串号、包名和用户号，按真实画面修改检测规则。',
    template: {
      name: '设备同帧检查', mode: 'script', kind: 'sub', supports_child_session: false,
      target: { window_title: '', reference_width: 1280, reference_height: 720 },
      settings: { execution_mode: 'local', input_mode: 'background_msg' },
      params: [
        { key: 'serial', type: 'text', label: '设备串号', default: '' },
        { key: 'packageName', type: 'text', label: '应用包名', default: '' },
        { key: 'userId', type: 'number', label: '用户编号', default: -1 },
      ],
      script: [
        'if (meo.dryRun) return { dryRun: true };',
        'const d = meo.device.createBackend("adb", { serial: meo.param.serial, userId: meo.param.userId, packageName: meo.param.packageName, transport: "server" });',
        'try {',
        '  const frame = await d.scan([{ id: "light", kind: "pixels", points: "10,10,#ffffff,12" }, { id: "dark", kind: "color_ratio", region: "0,0,16,16", color: "#101010", tolerance: 20 }]);',
        '  meo.log(JSON.stringify({ timing: frame.timing, transport: frame.effective_backend, display: frame.source.displayId }));',
        '  return frame.results;',
        '} finally { await d.release(); }',
      ].join('\n'),
    },
  },
  {
    id: 'state_machine_loop',
    title: '多态页面状态机（标准日常巡检）',
    mode: 'blueprint',
    category: '通用蓝图',
    tags: ['状态机', '循环', '弹窗处理', '可重入', '蓝图'],
    summary: '标准 loop + detect_state + switch 可重入状态机，弹窗规则置顶、主界面兜底、异常计数熔断。',
    when_to_use: '需要在多个页面/弹窗间自动切换并保证任意界面启动都能恢复的场景。',
    template: {
      name: '示例：多态页面状态机',
      description: '标准可重入状态机模板（含弹窗优先处理与连续未知状态熔断保护）',
      kind: 'main',
      mode: 'blueprint',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'max_rounds', label: '最大执行轮数', type: 'number', default: 5, min: 1, max: 99, group: '策略' },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '', group: '窗口' },
        { key: 'confirm_text', label: '确认弹窗关键词', type: 'string', default: '确认', group: '识别' },
        { key: 'home_text', label: '主界面关键词', type: 'string', default: '开始', group: '识别' },
        { key: 'max_unknown', label: '连续未知状态熔断次数', type: 'number', default: 6, group: '护栏' },
      ],
      variables: [
        { name: 'done_rounds', type: 'number', initial: 0 },
        { name: 'unknown_streak', type: 'number', initial: 0 },
      ],
      nodes: [
        { ref: 'start', type: 'control.start', title: '开始' },
        { ref: 'focus', type: 'window.focus', title: '激活目标窗口', values: { title: '=param.window_title', timeout: 10, setAsTarget: true } },
        { ref: 'loop', type: 'control.loop', title: '主循环', values: { maxIterations: 200, interval: 0.4 } },
        {
          ref: 'detect',
          type: 'vision.detect_state',
          title: '识别当前界面状态',
          values: {
            timeout: 5,
            interval: 0.4,
            rules: JSON.stringify([
              { state: 'popup', kind: 'text', query: '=param.confirm_text', region: '560,300,800,560' },
              { state: 'home', kind: 'text', query: '=param.home_text', region: '400,200,1120,760' },
            ]),
          },
        },
        { ref: 'sw', type: 'control.switch', title: '按状态分发', values: { case1: 'popup', case2: 'home' } },
        { ref: 'click_popup', type: 'input.click', title: '关闭弹窗', values: { after: 0.4 } },
        { ref: 'reset_unk1', type: 'control.set_var', title: '清零未知计数', values: { name: 'unknown_streak', value: 0 } },
        { ref: 'click_home', type: 'input.click', title: '执行主操作', values: { after: 0.6 } },
        { ref: 'inc_done', type: 'control.add_var', title: '完成轮数 +1', values: { name: 'done_rounds', amount: 1 } },
        { ref: 'check_done', type: 'control.branch', title: '是否达到目标轮数', values: { condition: '=vars.done_rounds >= opt.max_rounds' } },
        { ref: 'brk', type: 'control.break_loop', title: '达到轮数退出' },
        { ref: 'inc_unk', type: 'control.add_var', title: '未知计数 +1', values: { name: 'unknown_streak', amount: 1 } },
        { ref: 'check_unk', type: 'control.branch', title: '是否触发熔断', values: { condition: '=vars.unknown_streak >= param.max_unknown' } },
        { ref: 'esc_recover', type: 'input.key', title: '按 ESC 尝试自愈', values: { key: 'esc', after: 0.5 } },
        { ref: 'end_ok', type: 'control.end', title: '完成结束', values: { status: 'success' } },
        { ref: 'end_fail', type: 'control.end', title: '熔断失败', values: { status: 'failed' } },
      ],
      edges: [
        ['start.out', 'focus.in'],
        ['focus.then', 'loop.in'],
        ['loop.body', 'detect.in'],
        ['detect.matched', 'sw.in'],
        ['detect.state', 'sw.value'],
        ['sw.case1', 'click_popup.in'],
        ['detect.x', 'click_popup.x'],
        ['detect.y', 'click_popup.y'],
        ['click_popup.then', 'reset_unk1.in'],
        ['sw.case2', 'click_home.in'],
        ['detect.x', 'click_home.x'],
        ['detect.y', 'click_home.y'],
        ['click_home.then', 'inc_done.in'],
        ['inc_done.then', 'check_done.in'],
        ['check_done.true', 'brk.in'],
        ['detect.unknown', 'inc_unk.in'],
        ['inc_unk.then', 'check_unk.in'],
        ['check_unk.true', 'end_fail.in'],
        ['check_unk.false', 'esc_recover.in'],
        ['loop.done', 'end_ok.in'],
      ],
    },
  },
  {
    id: 'background_click_once',
    title: '后台点击一次并核实目标状态',
    mode: 'script',
    category: '通用脚本',
    tags: ['后台', '投递回执', '效果验证', 'activate', 'background_msg', 'PostMessage'],
    summary: '确认起始特征后只投递一次，检查宿主前台窗口和光标的前后采样，再用连续新帧核对目标特征。结果不明时停止。',
    when_to_use: '本机窗口已通过后台画面校准，需要分开验证消息和业务响应。填写完整窗口名、坐标和两组经正反例检验的互斥像素点，格式如 x,y,#RRGGBB,容差，多点以分号分隔。先选可撤销操作。两种激活方式应在独立、已还原的试验中比较。',
    template: {
      name: '后台点击单次验收',
      kind: 'sub', mode: 'script', supports_child_session: false,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      settings: { execution_mode: 'local', input_mode: 'background_msg', capture_mode: 'background' },
      options: [{ key: 'activate', label: '发送模拟激活消息', type: 'boolean', default: false }],
      params: [
        { key: 'window_title', label: '完整窗口标题', type: 'string', default: '' },
        { key: 'x', label: '参考 X', type: 'number', default: -1 },
        { key: 'y', label: '参考 Y', type: 'number', default: -1 },
        { key: 'before', label: '起始状态像素点', type: 'string', default: '' },
        { key: 'after', label: '预期状态像素点', type: 'string', default: '' },
      ],
      script: `const p = meo.param;
if (meo.isChildSession || !p.window_title.trim() || !p.before || !p.after ||
    !(p.x >= 0 && p.x < 1920 && p.y >= 0 && p.y < 1080)) throw new Error("请配置本机窗口、坐标和两组状态特征");
meo.setInputMode("background_msg");
const win = await meo.findWindow({ title: p.window_title, exact_title: true });
if (!win?.hwnd) throw new Error("未找到目标窗口");
const sample = async () => (await meo.scan([
  { id: "from", kind: "pixels", points: p.before },
  { id: "to", kind: "pixels", points: p.after }
], { mode: "background", ephemeral: true })).results;
const before = await sample();
if (!before.from.matched || before.to.matched) throw new Error("起始状态不明确，已取消点击");
const receipt = await meo.click(p.x, p.y, { mode: "background_msg", activate: meo.opt.activate, jitterPx: 0 });
meo.log(receipt);
if (receipt.posted !== true || receipt.rootHwnd !== win.hwnd ||
    receipt.foregroundChanged !== false || receipt.cursorChanged !== false) {
  throw new Error("投递或桌面状态待核实，请检查现场，勿补点");
}
let hits = 0;
for (let i = 0; i < 20; i++) {
  await meo.sleep(0.1);
  const state = await sample();
  hits = state.to.matched && !state.from.matched ? hits + 1 : 0;
  if (hits >= 2) { meo.log("目标状态已连续两帧命中"); return; }
}
throw new Error("目标状态尚未确认，请检查现场，勿补点");`,
    },
  },
  {
    id: 'verified_click_retry',
    title: '闭环点击与验证重试（防吞点击）',
    mode: 'blueprint',
    category: '通用蓝图',
    tags: ['闭环', 'click_until', '防吞点击', '蓝图'],
    summary: '使用 input.click_until 替代裸 click + 固定延时，自动重试直到画面区域出现预期变化。',
    when_to_use: '仅用于可安全重复的操作。不可重复的点击请参阅 background_click_once。',
    template: {
      name: '示例：闭环点击重试',
      description: '点击按钮并自动验证目标文字出现，避免盲等与吞点击',
      kind: 'sub',
      mode: 'blueprint',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '', group: '窗口' },
        { key: 'btn_x', label: '按钮 X 坐标', type: 'number', default: 960, group: '坐标' },
        { key: 'btn_y', label: '按钮 Y 坐标', type: 'number', default: 840, group: '坐标' },
        { key: 'expect_text', label: '点击后预期出现文字', type: 'string', default: '确认', group: '验证' },
        { key: 'verify_region', label: '验证区域 x,y,w,h', type: 'string', default: '600,300,720,480', group: '验证' },
      ],
      variables: [],
      nodes: [
        { ref: 'start', type: 'control.start', title: '开始' },
        {
          ref: 'act',
          type: 'input.click_until',
          title: '闭环点击直到目标出现',
          values: {
            x: '=param.btn_x',
            y: '=param.btn_y',
            verify: 'text_appear',
            verifyRegion: '=param.verify_region',
            verifyValue: '=param.expect_text',
            maxAttempts: 5,
            retryInterval: 0.8,
          },
        },
        { ref: 'ok', type: 'control.end', title: '成功', values: { status: 'success' } },
        { ref: 'fail', type: 'control.end', title: '重试耗尽失败', values: { status: 'failed' } },
      ],
      edges: [
        ['start.out', 'act.in'],
        ['act.success', 'ok.in'],
        ['act.failed', 'fail.in'],
      ],
    },
  },
  {
    id: 'high_freq_reactor',
    title: '高频视觉反应器（30Hz 实时响应）',
    mode: 'blueprint',
    category: '实时反应',
    tags: ['reactor', '高频', '30Hz', '实时', '像素'],
    summary: '单帧并发扫描多条极速像素/色比规则，按优先级与冷却时间实时触发按键或点击，退出自动释放按键。',
    when_to_use: '高动态动作反应、QTE 判定、血条/状态条毫秒级响应。',
    template: {
      name: '示例：高频视觉反应器',
      description: '30Hz 单帧多规则实时反应框架，按优先级触发按键并自动安全松键',
      kind: 'main',
      mode: 'blueprint',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'duration_sec', label: '最长持续时间(秒)', type: 'number', default: 60, min: 5, max: 3600 },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
      ],
      variables: [],
      nodes: [
        { ref: 'start', type: 'control.start', title: '开始' },
        {
          ref: 'reactor',
          type: 'control.reactor',
          title: '30Hz 视觉反应器',
          values: {
            hz: 30,
            maxDuration: '=opt.duration_sec',
            rules: JSON.stringify([
              {
                name: '高优闪避信号',
                priority: 10,
                cooldown: 0.6,
                when: { kind: 'color_ratio', color: '#ff3b30', region: '860,420,200,120', tolerance: 30, minRatio: 0.05 },
                action: { kind: 'key', key: 'shift' },
              },
              {
                name: '常规确认信号',
                priority: 5,
                cooldown: 1.0,
                when: { kind: 'color_ratio', color: '#22c55e', region: '860,820,200,80', tolerance: 30, minRatio: 0.04 },
                action: { kind: 'key', key: 'space' },
              },
            ]),
          },
        },
        { ref: 'end', type: 'control.end', title: '结束', values: { status: 'success' } },
      ],
      edges: [
        ['start.out', 'reactor.in'],
        ['reactor.done', 'end.in'],
      ],
    },
  },
  {
    id: 'card_grid_scanner',
    title: '卡条 / 网格批量识别与按策略执行（MeoScript）',
    mode: 'script',
    category: 'MeoScript 进阶',
    tags: ['脚本', '卡条', '网格', 'detectCardStrip', 'checkpoint'],
    summary: '使用 meo.vision.detectCardStrip + meo.vision.readNumber + meo.checkpoint 实现高效列表识别与断点续跑。',
    when_to_use: '需要遍历多个槽位/设施/列表卡片、读取数值并按用户策略执行动作的复杂业务逻辑。',
    template: {
      name: '示例：卡条识别与断点执行',
      description: '展示参考分辨率声明、卡条批量识别、数值读取与断点续跑标准写法',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'min_stock', label: '最低库存保留阈值', type: 'number', default: 10, min: 0, max: 9999 },
        { key: 'resume_checkpoint', label: '启用断点续跑', type: 'boolean', default: true },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
        { key: 'strip_region', label: '卡条识别区域 x,y,w,h', type: 'string', default: '200,720,1520,240' },
        { key: 'count_region', label: '数量读取区域 x,y,w,h', type: 'string', default: '1420,120,180,50' },
      ],
      variables: [
        { name: 'processed', type: 'number', initial: 0 },
      ],
      script: `// 1. 声明参考坐标系（确保在任意子会话分辨率下透明等比缩放）
meo.window.setCoordReference(1920, 1080);
if (meo.param.window_title) {
  await meo.focusWindow(meo.param.window_title);
}

const cp = meo.checkpoint('generic_card_strip_v1');
if (!meo.opt.resume_checkpoint) cp.reset();

// 2. 读取当前数值（自动纠错 O/0、I/1 等混淆）
const stock = await meo.vision.readNumber(meo.param.count_region, {
  scale: 3,
  preprocess: 'auto',
  min: 0,
  max: 999999,
  defaultValue: 0,
});
meo.log(\`当前数值读数：\${stock.value} (found=\${stock.found})\`, 'info');
if (stock.found && stock.value < Number(meo.opt.min_stock || 0)) {
  meo.log('低于最低保留阈值，安全跳过本轮操作', 'warn');
  return;
}

// 3. 识别列表文字按钮并逐项处理（可替换为 meo.vision.detectCardStrip）
const items = ['项目A', '项目B', '项目C'];
for (const label of items) {
  meo.checkStop();
  if (cp.isDone(label)) {
    meo.log(\`跳过已完成项：\${label}\`, 'info');
    continue;
  }
  const hit = await meo.findText(label, { region: meo.param.strip_region, scale: 2, preprocess: 'auto' });
  if (hit.found) {
    await meo.click(hit.x, hit.y, { after: 0.4 });
    cp.markDone(label);
    meo.addVar('processed', 1);
  }
  await meo.sleep(0.2);
}
meo.log(\`本轮处理完毕，共处理 \${meo.getVar('processed', 0)} 项\`, 'info');
`,
    },
  },
  {
    id: 'scheduled_cycle_runner',
    title: '动态冷却预约循环（收菜 / 周期巡检）',
    mode: 'script',
    category: 'MeoScript 进阶',
    tags: ['定时', 'scheduleRun', '冷却', '子会话', '循环'],
    summary: '读取界面剩余倒计时，自动调用 meo.scheduleRun 预约下一轮精确触发，并支持静默通知。',
    when_to_use: '资源定时产出、倒计时刷新、多队列最早完成自动再运行的场景。',
    template: {
      name: '示例：动态倒计时预约循环',
      description: '完成本轮收集后按 OCR 读出的冷却时间自动预约下一次运行',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'auto_reschedule', label: '完成后自动预约下一次', type: 'boolean', default: true },
        { key: 'fallback_minutes', label: '默认兜底间隔(分钟)', type: 'number', default: 60, min: 1, max: 1440 },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
        { key: 'timer_region', label: '倒计时文本区域', type: 'string', default: '760,420,400,60' },
      ],
      variables: [],
      script: `meo.window.setCoordReference(1920, 1080);
if (meo.param.window_title) {
  await meo.focusWindow(meo.param.window_title);
}

// 1. 执行本轮收集/巡检动作
const btn = await meo.findText(/领取|收取|完成/, { region: '500,600,920,380', scale: 2, preprocess: 'auto' });
if (btn.found) {
  await meo.click(btn.x, btn.y, { after: 0.6 });
  meo.log(\`已点击：\${btn.text}\`, 'info');
}

// 2. OCR 读取倒计时（如 01:25:00）并换算秒数
const ocr = await meo.ocr(meo.param.timer_region, { scale: 2, preprocess: 'auto' });
const m = /(\\d{1,2}):(\\d{2})(?::(\\d{2}))?/.exec(ocr.text || '');
let nextDelaySec = Number(meo.opt.fallback_minutes || 60) * 60;
if (m) {
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = m[3] !== undefined ? Number(m[3]) : null;
  nextDelaySec = c !== null ? (a * 3600 + b * 60 + c) : (a * 60 + b);
  nextDelaySec = Math.max(60, nextDelaySec + 15);
}

if (meo.opt.auto_reschedule) {
  await meo.scheduleRun({
    delaySec: nextDelaySec,
    reason: \`冷却结束自动再巡检（约 \${Math.round(nextDelaySec / 60)} 分钟后）\`,
  });
  meo.log(\`已预约 \${nextDelaySec} 秒后自动再次执行\`, 'info');
}
`,
    },
  },
  {
    id: 'cross_session_coop',
    title: '本机 + 子会话跨窗口协同（MeoScript）',
    mode: 'script',
    category: '子会话协同',
    tags: ['子会话', 'withSession', '跨会话', '双窗口', '协同'],
    summary: '在单条任务流内使用 meo.withSession 在「子会话隔离桌面」与「本机主桌面」之间无缝切换协作。',
    when_to_use: '主应用在子会话后台静默运行，但需联动本机主桌面的辅助客户端/验证器/数据窗口时。',
    template: {
      name: '示例：本机与子会话跨窗口协同',
      description: '演示 meo.withSession 在子会话与本机主桌面之间安全切换并传递数据',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.child_window', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'sync_to_local', label: '同步结果到本机工具窗口', type: 'boolean', default: true },
      ],
      params: [
        { key: 'child_window', label: '子会话内目标窗口标题', type: 'string', default: '' },
        { key: 'local_window', label: '本机辅助窗口标题', type: 'string', default: '' },
      ],
      variables: [
        { name: 'captured_text', type: 'string', initial: '' },
      ],
      script: `meo.window.setCoordReference(1920, 1080);

// 阶段 1：在 Windows 子会话隔离桌面中执行主要任务（不抢占宿主鼠标）
const childText = await meo.withSession('child_session', async () => {
  meo.log(\`阶段1运行环境：\${meo.session.current()}\`, 'info');
  if (meo.param.child_window) {
    await meo.focusWindow(meo.param.child_window);
  }
  const ocr = await meo.ocr('200,120,600,120', { scale: 2, preprocess: 'auto' });
  return ocr.text || '';
});

meo.setVar('captured_text', childText);

// 阶段 2：按需临时切回本机主桌面操作辅助窗口，结束后自动恢复
if (meo.opt.sync_to_local && meo.param.local_window) {
  await meo.withSession('local', async () => {
    meo.log(\`阶段2运行环境：\${meo.session.current()}\`, 'info');
    await meo.focusWindow(meo.param.local_window);
    await meo.setClipboard(childText);
  });
}

meo.log('跨会话协同完成', 'info');
`,
    },
  },
  {
    id: 'spatial_route_nav',
    title: '双金字塔大地图定位 + 3D 航路巡检（MeoScript）',
    mode: 'script',
    category: '3D 导航',
    tags: ['3D', '导航', 'followRoute', 'createMapTracker', 'createActuator'],
    summary: '组合使用双金字塔定位器、解耦运动执行器、光流避障与 HUD 实时浮窗的 3D 路线巡检模板。',
    when_to_use: '大世界采集、路线巡逻、需要实时读取小地图坐标与自动转向脱困的场景。',
    template: {
      name: '示例：双金字塔定位与 3D 航路巡检',
      description: '展示 createMapTracker + createActuator + followRoute + HUD 浮窗的标准解耦写法',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'route_file', label: '路线文件路径(user-data 相对路径)', type: 'string', default: 'routes/demo_route.json' },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
        { key: 'minimap_region', label: '小地图区域 x,y,w,h', type: 'string', default: '24,20,240,240' },
        { key: 'px_per_deg', label: '转向灵敏度(px/度)', type: 'number', default: 4.0 },
      ],
      variables: [],
      script: `meo.window.setCoordReference(1920, 1080);
if (meo.param.window_title) {
  await meo.focusWindow(meo.param.window_title);
}

const route = meo.readDataFile(meo.opt.route_file);
const points = Array.isArray(route?.points) ? route.points : [];
if (!points.length) {
  meo.log(\`未找到路线点数据：\${meo.opt.route_file}，请先在「路线工坊」录制路线\`, 'warn');
  return;
}

const actuator = meo.nav.createActuator({
  preset: 'ground',
  moveKey: 'w',
  jumpKey: 'space',
  sprintKey: 'shift',
});

await meo.hud({ title: '航路巡检', lines: [\`路点数：\${points.length}\`, '状态：准备就绪'], badge: '运行中' });
try {
  // 实际使用时接入 meo.vision.createMapTracker(...) 返回的 tracker.locate()
  const navRes = await meo.nav.followRoute(points, {
    actuator,
    pxPerDeg: Number(meo.param.px_per_deg || 4.0),
    getPose: async () => ({ ok: true, x: points[0].x, y: points[0].y, heading: 0, score: 1 }),
    maxDurationSec: 30,
  });
  meo.log(\`导航完成：\${JSON.stringify(navRes)}\`, 'info');
} finally {
  await meo.hudHide();
}
`,
    },
  },
  {
    id: 'resumable_daily_pipeline',
    title: '多阶段断点续跑日常一条龙（pipeline.run + navigateTo · GAP-98/99）',
    mode: 'script',
    category: 'MeoScript 进阶',
    tags: ['pipeline', 'run', '断点续跑', '一条龙', 'daily', '每日', 'navigateTo', '阶段', 'checkpoint', 'GAP-98'],
    summary: '用 meo.pipeline.run 把 N 个子流程编排成「每日刷新周期 + 断点续跑 + 单阶段失败策略 + 统一摘要」的总控一条龙，并用干跑零输入校验编排与阶段开关。',
    when_to_use: '日常/周常一条龙（登录 → 商店 → 家园 → 副本 → 扫图 → 首领）：中途断了第二天只补跑剩的阶段，任一阶段失败不拖垮全局。',
    template: {
      name: '示例：多阶段断点续跑一条龙',
      description: 'meo.pipeline.run 总控 4 个阶段子流程，支持阶段开关、失败策略与每日 4 点周期断点续跑',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'resume_checkpoint', label: '断点续跑（已完成阶段自动跳过）', type: 'boolean', default: true },
        { key: 'on_stage_error', label: '阶段失败处理策略', type: 'select', default: 'continue', choices: [{ value: 'continue', label: 'continue（记录失败并继续后续阶段）' }, { value: 'abort', label: 'abort（立即中止整条一条龙）' }] },
        { key: 'reset_hour', label: '每日刷新周期起点(小时)', type: 'number', default: 4, min: 0, max: 23 },
        { key: 'enable_stage_sweep', label: '启用「阶段4 扫图」', type: 'boolean', default: true },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
      ],
      variables: [],
      script: `meo.window.setCoordReference(1920, 1080);

const dryRun = Boolean(meo.dryRun);
const resume = meo.opt.resume_checkpoint !== false;
const onStageError = String(meo.opt.on_stage_error || 'continue');

// 1) 阶段表：每个阶段就是一个 run 回调（用 runSubflow 调子流程，也可直接写 meo.* 动作）
const stages = [
  { id: 'login', name: '阶段1 启动登录', run: async () => meo.runSubflow('flow_login') },
  { id: 'shop', name: '阶段2 商店扫空', run: async () => meo.runSubflow('flow_shop_sweep') },
  { id: 'daily', name: '阶段3 日常清体', retries: 1, run: async () => meo.runSubflow('flow_daily_clear') },
  { id: 'sweep', name: '阶段4 扫图', enabled: meo.opt.enable_stage_sweep !== false, onError: onStageError, run: async () => meo.runSubflow('flow_world_sweep') },
];

// 2) 干跑：只校验编排与阶段开关，绝不写脏断点（persist: false）
if (dryRun) {
  const dryRep = await meo.pipeline.run({
    name: 'daily_all_in_one', checkpointPath: 'pipeline/daily_all_in_one.json',
    resetHour: Number(meo.opt.reset_hour || 4), resume: false, persist: false, stopOnError: false,
    stages: stages,
  });
  meo.log('干跑编排：计划阶段 ' + dryRep.stages.length + ' 个，启用 ' + dryRep.stages.filter((s) => s.status !== 'skipped').length + ' 个', dryRep.ok ? 'success' : 'error');
  return dryRep;
}

// 3) 实跑：每日刷新周期 + 断点续跑（已完成阶段自动跳过，失败阶段按 onError 决策）
const rep = await meo.pipeline.run({
  name: 'daily_all_in_one', checkpointPath: 'pipeline/daily_all_in_one.json',
  resetHour: Number(meo.opt.reset_hour || 4), resume: resume, stopOnError: onStageError === 'abort',
  stages: stages,
  onStageStart: async (rec) => { meo.log('▶ ' + rec.name, 'info'); },
  onStageEnd: async (rec) => { meo.log('■ ' + rec.name + ' → ' + rec.status + '（' + rec.elapsedMs + 'ms）', rec.status === 'failed' ? 'error' : 'success'); },
});

// 4) 统一摘要输出
meo.emitArtifact({
  kind: 'summary',
  title: '一条龙：完成 ' + rep.completed.length + ' · 跳过 ' + rep.skipped.length + ' · 失败 ' + rep.failed.length,
  summary: '周期 ' + rep.cycleKey + ' · 总耗时 ' + Math.round(rep.durationMs / 1000) + 's · 断点 ' + (rep.checkpointPath || '-'),
  data: { stages: rep.stages.map((s) => ({ id: s.id, status: s.status, elapsedMs: s.elapsedMs, error: s.error })) },
});
await meo.notify(rep.ok ? '一条龙全部完成' : ('一条龙存在失败阶段：' + rep.failed.join(',')), { title: '日常一条龙', level: rep.ok ? 'success' : 'warn' });
return rep;
`,
    },
  },
  {
    id: 'flat_coverage_sweep_teleport',
    title: '地形平坦全覆盖扫图 + 坐标传送闭环 + 卡死接管（GAP-97/100）',
    mode: 'script',
    category: '3D 导航',
    tags: ['planFlatCoverageRoute', 'buildTerrainGrid', 'teleportToCoord', 'onHopelessStuck', '全覆盖', '平坦', '传送', 'GAP-97', 'GAP-100', '扫图'],
    summary: '从高程点云 + 边界多边形构建地形代价栅格，规划地形平坦全覆盖分段路线，逐段用 teleportToCoord 传送并在 followRoute 不可恢复卡死时由 onHopelessStuck 传回起点续跑。',
    when_to_use: '开放世界扫图/采集/巡逻：人工手绘路线容易横跨陡崖，需要客观的覆盖率与陡崖穿越量化，并且卡死后能自动续跑。',
    template: {
      name: '示例：地形平坦全覆盖扫图与坐标传送',
      description: 'buildTerrainGrid + planFlatCoverageRoute 规划路线，teleportToCoord 逐段落点，followRoute(onHopelessStuck) 自动续跑',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'scan_only_plan', label: '只规划路线不实跑（等价干跑）', type: 'boolean', default: false },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
        { key: 'world_size', label: '世界尺寸(世界像素/米)', type: 'number', default: 8192, group: '地形' },
        { key: 'scan_radius_px', label: '单航点覆盖半径', type: 'number', default: 360, group: '地形' },
        { key: 'elevation_file', label: '高程点云数据文件', type: 'string', default: 'world/elevation_grid.json', group: '数据' },
        { key: 'boundary_file', label: '可通行边界多边形文件', type: 'string', default: 'world/boundary.json', group: '数据' },
        { key: 'anchors_file', label: '传送点锚点文件', type: 'string', default: 'world/teleports.json', group: '数据' },
        { key: 'coarse_map', label: '离线大地图粗图（d8）', type: 'string', default: 'world/world_d8.png', group: '地图' },
        { key: 'fine_map', label: '离线大地图精图（d2）', type: 'string', default: 'world/world_d2.png', group: '地图' },
        { key: 'minimap_region', label: '小地图区域 x,y,w,h', type: 'string', default: '24,20,240,240', group: '地图' },
        { key: 'region', label: '区域 id（切区用）', type: 'string', default: 'main', group: '地图' },
      ],
      variables: [],
      script: `meo.window.setCoordReference(1920, 1080);

const dryRun = Boolean(meo.dryRun) || meo.opt.scan_only_plan === true;

// 1) 载入地形 / 锚点数据（换成你自己 user-data 里的文件）
const elev = JSON.parse(meo.readDataFile(meo.param.elevation_file) || '{"cells":[]}');
const boundary = JSON.parse(meo.readDataFile(meo.param.boundary_file) || '[]');
const teleports = JSON.parse(meo.readDataFile(meo.param.anchors_file) || '[]');
if (!Array.isArray(teleports) || teleports.length === 0) {
  throw new Error('锚点文件为空：' + meo.param.anchors_file + '（planFlatCoverageRoute 必须有至少一个可通行锚点）');
}

// 2) 地形栅格（GAP-97）：可通行 + 坡度 + 陡崖 + 综合通行代价
const grid = meo.nav.buildTerrainGrid({
  worldSize: Number(meo.param.world_size || 8192),
  cellPx: 64,
  boundaryPolygon: boundary,
  elevationSamples: elev.cells,
  cliffThresholdZ: 22,
});

// 3) 地形平坦全覆盖路线（GAP-97）：按地形代价加权归属锚点，绝不用欧氏距离盲选
const route = meo.nav.planFlatCoverageRoute({
  terrainGrid: grid,
  anchors: teleports,
  scanRadiusPx: Number(meo.param.scan_radius_px || 360),
  maxStrokeLengthPx: 4200,
  name: '平坦全覆盖扫图路线',
});
const metrics = route.metrics || {};
meo.log('扫图路线 ' + route.strokes.length + ' 段 · 覆盖率 ' + Math.round(Number(metrics.coverageRatio || 0) * 100)
  + '% · 陡崖穿越 ' + Number(metrics.steepSegmentCount || 0) + ' 次 · 平坦分 ' + Number(metrics.flatnessScore || 0), 'success');
meo.writeDataFile('routes/planned_flat_route.meoroute.json', JSON.stringify(route, null, 2));

// 4) 定位器 + 传送闭环配置工厂（干跑与实跑共用同一份接线）
const tracker = await meo.vision.createMapTracker({
  maps: { main: { coarseDataPath: meo.param.coarse_map, fineDataPath: meo.param.fine_map, coarseFactor: 8, fineFactor: 2 } },
  minimapRegion: String(meo.param.minimap_region || '24,20,240,240'),
  worldScales: [1.0, 1.05, 1.1],
});
function teleportOpts(anchor) {
  return {
    target: { x: anchor.x, y: anchor.y, name: anchor.name || anchor.id },
    region: String(meo.param.region || 'main'),
    openMap: async () => { await meo.key('m', 'tap', 60); await meo.sleep(0.8); },
    switchRegion: async () => { await meo.click(120, 80, { after: 0.4 }); return true; },
    confirmTeleport: async () => { await meo.click(1680, 960, { after: 0.5 }); return true; },
    waitArrival: async () => { await meo.sleep(3.0); return true; },
    mapTracker: tracker,
    arrivalTolerancePx: 300,
    maxAttempts: 2,
    dryRun: dryRun,
  };
}

// 5) 干跑：零输入校验传送闭环接线 + 路线已落盘
if (dryRun) {
  const first = route.strokes[0] && route.strokes[0].anchor ? route.strokes[0].anchor : teleports[0];
  const dry = await meo.nav.teleportToCoord(teleportOpts(first));
  meo.log('干跑：传送闭环计划 ' + JSON.stringify(dry.plan || []), dry.ok ? 'success' : 'error');
  return { ok: Boolean(dry.ok), strokes: route.strokes.length, metrics: metrics };
}

// 6) 实跑：逐段「传送落点 → 沿平坦路线 3D 逼近」，不可恢复卡死自动传回起点续跑
const actuator = meo.nav.createActuator({
  preset: 'flight_3d', moveKey: 'w', sprintKey: 'shift', ascendKey: 'space', descendKey: 'ctrl', pxPerDeg: 4.0,
});
let completed = 0;
for (const stroke of route.strokes) {
  meo.checkStop();
  const anchor = stroke.anchor || teleports[0];
  await meo.nav.teleportToCoord(teleportOpts(anchor));
  const nav = await meo.nav.followRoute(stroke.points, {
    actuator: actuator,
    pxPerDeg: 4.0,
    getPose: async () => tracker.locate({ fresh: true }),
    hopelessStuckCycles: 3,
    onHopelessStuck: async () => {
      // GAP-100 接管：引擎已抬起全部按键 → 传回该分段起始锚点并从第一个路点续跑
      await meo.releaseAllKeys();
      await meo.nav.teleportToCoord(teleportOpts(anchor));
      return { action: 'skip_to', nextIndex: 0 };
    },
  });
  if (nav.ok) completed += 1;
  meo.log('分段 ' + stroke.id + ' 结束：' + nav.reason + '（' + nav.elapsedSec + 's）', nav.ok ? 'success' : 'warn');
}
return { ok: completed === route.strokes.length, completed: completed, total: route.strokes.length };
`,
    },
  },
  {
    id: 'grid_shop_and_cooldown_farm',
    title: '滚动网格商店扫购 + 多目标冷却轮转刷取（GAP-96/101）',
    mode: 'script',
    category: 'MeoScript 进阶',
    tags: ['sweepGridShop', 'runTargetFarm', '扫购', '商店', '多目标', '轮转', '冷却', '延后', 'GAP-96', 'GAP-101'],
    summary: '组合 meo.ui.sweepGridShop（逐页网格扫购，预算/次数/翻页差分护栏）与 meo.pipeline.runTargetFarm（多目标独立配额 + 刷新冷却轮转 + 断点续跑），并示范「目标未就绪」用 retryAfterCooldown 延后而不虚扣配额。',
    when_to_use: '「先把商店能买的买空，再去把 N 个各有每日次数与刷新冷却的目标全部刷满」这类批量日常。',
    template: {
      name: '示例：网格商店扫购 + 多目标轮转刷取',
      description: 'sweepGridShop 扫空商店，runTargetFarm 轮转刷取多个带冷却的目标（未就绪返回 retryAfterCooldown 延后）',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'budget_limit', label: '商店预算上限（0=不限）', type: 'number', default: 0, min: 0, max: 99999999 },
        { key: 'max_purchases', label: '商店最多购买件数（0=不限）', type: 'number', default: 0, min: 0, max: 999 },
        { key: 'runs_per_target', label: '每个目标的配额次数', type: 'number', default: 5, min: 1, max: 20 },
        { key: 'respawn_cooldown_sec', label: '目标刷新冷却(秒)', type: 'number', default: 90, min: 0, max: 3600 },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
        { key: 'targets_file', label: '目标表数据文件（含 id/name/region/x/y）', type: 'string', default: 'world/targets.json', group: '数据' },
        { key: 'grid_cols', label: '网格列数', type: 'number', default: 4, group: '商店网格' },
        { key: 'grid_rows', label: '网格行数', type: 'number', default: 3, group: '商店网格' },
        { key: 'grid_origin_x', label: '首格左上角 X', type: 'number', default: 99, group: '商店网格' },
        { key: 'grid_origin_y', label: '首格左上角 Y', type: 'number', default: 259, group: '商店网格' },
        { key: 'grid_cell_w', label: '单元宽', type: 'number', default: 155, group: '商店网格' },
        { key: 'grid_cell_h', label: '单元高', type: 'number', default: 214, group: '商店网格' },
        { key: 'quota_panel_region', label: '剩余次数面板 OCR 区域', type: 'string', default: '1460,450,470,70', group: '识别' },
      ],
      variables: [],
      script: `meo.window.setCoordReference(1920, 1080);

const dryRun = Boolean(meo.dryRun);
const cooldownSec = Number(meo.opt.respawn_cooldown_sec || 90);

// ── 0) 换成你自己的「读真实剩余次数 / 执行一次目标」实现 ────────────────────
async function readPanelRemaining(target) {
  const n = await meo.vision.readNumber(meo.param.quota_panel_region, { scale: 2, profile: 'accurate', min: 0, max: 20, integer: true, defaultValue: 0 });
  return Number.isFinite(Number(n)) ? Number(n) : 0;
}
async function runOneTarget(target) {
  meo.log('执行目标：' + target.name, 'info');
  await meo.sleep(0.2);
  return { engaged: true, remaining: 0 };   // engaged:false 表示目标尚未刷新/暂时忙碌
}

// ── 1) 逐页扫空滚动网格商店（GAP-96）───────────────────────────────────────
const shop = await meo.ui.sweepGridShop({
  grid: {
    cols: Number(meo.param.grid_cols || 4),
    rows: Number(meo.param.grid_rows || 3),
    originX: Number(meo.param.grid_origin_x || 99),
    originY: Number(meo.param.grid_origin_y || 259),
    cellW: Number(meo.param.grid_cell_w || 155),
    cellH: Number(meo.param.grid_cell_h || 214),
    gapX: 24,
    gapY: 21,
  },
  inspectCell: async (cell) => {
    const lines = await meo.ocr(cell.region, { scale: 2 });
    const text = (Array.isArray(lines) ? lines : []).map((l) => String(l.text || '')).join(' ').trim();
    if (/售罄|已购买|已售出/.test(text)) return { status: 'sold_out', key: text };
    if (!text) return { status: 'empty' };
    return { status: 'available', key: text, label: text };
  },
  purchaseCell: {
    maxButton: { x: 1500, y: 700 },
    confirmButton: { x: 1150, y: 830 },
    dismissPoint: { x: 960, y: 300 },
  },
  advance: { type: 'drag', x1: 266, y1: 900, x2: 266, y2: 420, duration: 0.45 },
  pageDiffRegion: '90,255,710,720',
  minAdvanceDiff: 2.0,
  verifyAfterPurchase: true,
  budgetLimit: Number(meo.opt.budget_limit || 0),
  maxPurchases: Number(meo.opt.max_purchases || 0),
  maxPages: 6,
});
meo.log('商店扫购结束：买 ' + shop.purchased + ' 件 · 跳过 ' + shop.skipped + ' · 触底原因 ' + shop.endReason, 'success');

// ── 2) 多目标冷却轮转刷取（GAP-101）────────────────────────────────────────
const rawTargets = JSON.parse(meo.readDataFile(meo.param.targets_file) || '[]');
const targets = rawTargets.map((n) => ({
  id: String(n.id),
  name: String(n.name || n.id),
  region: String(n.region || ''),
  x: Number(n.x),
  y: Number(n.y),
  quota: Number(meo.opt.runs_per_target || 5),
  cooldownSec: cooldownSec,
}));

const farm = await meo.pipeline.runTargetFarm({
  name: 'multi_target_farm',
  checkpointPath: 'pipeline/multi_target_farm.json',
  resetHour: 4,
  preferSameRegion: true,
  targets: targets,
  readQuota: async (t) => ({ remaining: await readPanelRemaining(t) }),
  executeTarget: async (t, ctx) => {
    const res = await runOneTarget(t);
    if (!res.engaged) {
      // 目标尚未刷新 / 暂时忙碌：延后重试，绝不虚扣配额、也不计入失败熔断
      return { ok: false, consumed: 0, retryAfterCooldown: true, cooldownSec: cooldownSec, reason: 'not_ready' };
    }
    return { ok: true, consumed: 1, remaining: res.remaining, cooldownSec: cooldownSec, reason: 'cleared' };
  },
  maxTargetFailures: 3,
  maxCooldownDeferrals: 6,
  maxWaitCooldownSec: 600,
  maxTotalRuns: Math.max(1, targets.length) * Number(meo.opt.runs_per_target || 5),
  dryRun: dryRun,
  onProgress: (s) => meo.log('进度 完成 ' + s.completedTargets + '/' + s.totalTargets + ' · 执行 ' + s.totalRuns + ' 次 · 延后 ' + s.totalDeferrals + ' 次', 'info'),
});
if (!farm.ok) meo.log('多目标刷取未达合法终态：' + farm.reason, 'warn');
return { shopPurchased: shop.purchased, farmReason: farm.reason, farmConsumed: farm.totalConsumed, deferrals: farm.totalDeferrals };
`,
    },
  },
  {
    id: 'realtime_preemptive_controller',
    title: '高频实时抢占式动作调度与视觉追踪（MeoScript）',
    mode: 'script',
    category: '实时反应',
    tags: ['rt', '实时', '抢占', '调度器', 'bar_fill', 'radial_fill', 'flash_spike', '追踪'],
    summary: '组合使用 fast_screen 单帧多维传感器、meo.rt.createController 可打断抢占调度器与 meo.rt.createTargetTracker 视觉伺服控制。',
    when_to_use: '高动态 3D 动作、节奏 QTE、竞速实时控制或任何需要高优信号毫秒级打断低优动作序列的场景。',
    template: {
      name: '示例：高频实时抢占式控制器',
      description: '展示 fast_screen 多维感知、高优闪光突刺抢占、条形/环形仪表读取与视觉目标伺服的标准架构',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'duration_sec', label: '最长持续时间(秒)', type: 'number', default: 60, min: 5, max: 600 },
        { key: 'target_hz', label: '目标控制频率(Hz)', type: 'number', default: 30, min: 10, max: 60 },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
      ],
      variables: [],
      script: `meo.window.setCoordReference(1920, 1080);
if (meo.param.window_title) await meo.focusWindow(meo.param.window_title);

const tracker = meo.rt.createTargetTracker({ kpYaw: 360, deadzoneX: 0.06 });

const ctrl = meo.rt.createController({
  hz: Number(meo.opt.target_hz || 30),
  captureMode: 'fast_screen',
  ephemeral: true,
  maxDurationSec: Number(meo.opt.duration_sec || 60),
  gcdMs: 90,
  sensors: [
    { id: 'status_bar', kind: 'bar_fill', region: '800,1010,320,14', color: '#ffffff', tolerance: 45 },
    { id: 'charge_ring', kind: 'radial_fill', cx: 1665, cy: 1007, rInner: 30, rOuter: 38, hMin: 35, hMax: 60, sMin: 35, vMin: 75 },
    { id: 'targets', kind: 'hsv_blobs', region: '260,120,1400,620', hMin: 345, hMax: 15, sMin: 55, vMin: 55, step: 2, minArea: 120, minAspect: 2.0 },
    { id: 'urgent_flash', kind: 'flash_spike', slot: 'urgent', region: '360,180,1200,660', hMin: 32, hMax: 58, sMin: 35, vMin: 78, step: 4 },
  ],
  signals: {
    urgent_flash: { sustainTicks: 1, releaseTicks: 2 },
    status_bar: { emaAlpha: 0.35, valueKey: 'fillRatio' },
  },
  onTick: async (state) => {
    const steer = tracker.update({
      target: state.scan.targets?.best,
      viewportWidth: state.width || 1920,
      viewportHeight: state.height || 1080,
      dtSec: state.dtSec,
    });
    state.context.steer = steer;
    if (steer.dx && Math.abs(steer.dx) >= 8) {
      await meo.moveRelative(steer.dx, steer.dy);
    }
  },
  rules: [
    {
      id: 'urgent_evade',
      priority: 100,
      interrupt: true,
      ignoreGcd: true,
      cooldownMs: 750,
      when: (s) => s.signals.urgent_flash.active,
      steps: [{ type: 'key', key: 'shift', holdMs: 45 }, { type: 'wait', ms: 120 }],
    },
    {
      id: 'full_charge_release',
      priority: 70,
      cooldownMs: 1200,
      when: (s) => Boolean(s.scan.charge_ring?.full),
      steps: [{ type: 'key', key: 'q', holdMs: 55 }, { type: 'wait', ms: 260 }],
    },
    {
      id: 'primary_action',
      priority: 10,
      cooldownMs: 80,
      when: (s) => Boolean(s.context.steer?.hasTarget),
      steps: [
        { type: 'mouse_button', button: 'left', holdMs: 35 },
        { type: 'wait', ms: 150 },
        { type: 'mouse_button', button: 'left', holdMs: 35 },
        { type: 'wait', ms: 150 },
      ],
    },
  ],
  hud: {
    enabled: true,
    title: '实时抢占控制器',
    formatLines: (s, t) => [
      \`状态：\${t.activeRule} | 抢占：\${t.preemptions} 次\`,
      \`抓帧 p50：\${t.captureMs.p50}ms | 目标：\${s.scan.targets?.count || 0}\`,
    ],
  },
});

const stats = await ctrl.run();
meo.log(\`运行结束(\${stats.reason})：\${stats.actualHz}Hz，抢占 \${stats.preemptions} 次\`, 'info');
`,
    },
  },
  {
    id: 'vision_pipeline_and_batch_match',
    title: '声明式视觉预处理管线与单次批量多模板识别',
    mode: 'script',
    category: 'vision_advanced',
    tags: ['pipeline', 'ring_mask', 'ocr', 'matchTemplates', 'preprocess', 'GAP-141', '预处理', '批量模板'],
    summary: '演示如何用 meo.vision.runPipeline 组合环形掩膜/暗底提纯 OCR/一维周期投影，并用 meo.vision.matchTemplates 单次 IPC 完成多候选图标识别。',
    when_to_use: '需要适配特异 HUD（环形槽、暗底倒计时、彩色矩形块、周期条纹）或在单帧内高帧率识别数十张候选图标模板时。',
    flow: {
      name: '声明式视觉管线与批量模板示例',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'check_ring', label: '检测环形充能槽', type: 'boolean', default: true },
        { key: 'check_ocr', label: '暗底提纯 OCR 读数', type: 'boolean', default: true },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
        { key: 'ring_region', label: '环形仪表区域', type: 'region', default: '1600,920,120,120' },
        { key: 'ocr_region', label: '暗底数字区域', type: 'region', default: '1600,880,120,36' },
        { key: 'icon_region', label: '候选项图标区域', type: 'region', default: '100,100,200,200' },
      ],
      variables: [],
      script: `if (meo.param.window_title) await meo.focusWindow(meo.param.window_title);

// 1. 环形掩膜 + HSV 色比测量（单次原生管线）
if (meo.opt.check_ring) {
  const ring = await meo.vision.runPipeline({
    region: meo.param.ring_region,
    ops: [
      { op: 'ring_mask', innerRatio: 0.34, outerRatio: 0.48 },
      { op: 'hsv_range', hsvSpace: 'deg', hMin: 35, hMax: 65, sMin: 40, vMin: 70 },
    ],
    head: { kind: 'mask_ratio', minRatio: 0.6 },
  });
  meo.log(\`环形占比=\${(ring.ratio * 100).toFixed(1)}% matched=\${ring.matched} (\${ring.elapsedMs}ms)\`);
}

// 2. 暗底亮字提纯白底黑字 + 2x 放大留白 + 单行 OCR
if (meo.opt.check_ocr) {
  const txt = await meo.vision.runPipeline({
    region: meo.param.ocr_region,
    ops: [
      { op: 'rgb_range', rMin: 200, gMin: 200, bMin: 200, output: 'text_on_white' },
      { op: 'scale', factor: 2 },
      { op: 'pad', size: 8 },
    ],
    head: { kind: 'ocr', profile: 'fast', singleLine: true },
  });
  meo.log(\`提纯 OCR 文本="\${txt.text || ''}" (\${txt.elapsedMs}ms)\`);
}

// 3. 单次 IPC 批量多模板识别（请替换为素材库真实文件名）
const candidates = [
  // { id: 'slot_a', asset: 'slot_a.png' },
  // { id: 'slot_b', asset: 'slot_b.png' },
];
if (candidates.length) {
  const hit = await meo.vision.matchTemplates(candidates, {
    region: meo.param.icon_region,
    threshold: 0.75,
    topK: 3,
    earlyStopScore: 0.95,
  });
  meo.log(\`批量匹配命中=\${hit.found} best=\${hit.id || '-'} score=\${hit.score} (\${hit.elapsedMs}ms)\`);
}
`,
    },
  },
  {
    id: 'sentinel_companion_group',
    title: '常驻哨兵并行伴侣触发器组（人工让权 + 遮挡采集 + 自动静音）',
    mode: 'script',
    category: 'realtime_control',
    tags: ['sentinel', 'companion', 'wgc', 'mute', 'humanYieldMs', 'GAP-143', 'GAP-144', '伴侣', '哨兵'],
    summary: '演示单帧共享采帧总线驱动多条低耦合伴侣规则、按优先级抢占输入租约、检测人工键鼠自动让权以及可选 WGC 遮挡采集与进程静音自动恢复。',
    when_to_use: '用户手动操作目标应用时，需要多个独立轻量辅助触发器在后台低耦合并行巡检并可随时热开关时。',
    flow: {
      name: '常驻哨兵伴侣示例',
      kind: 'main',
      mode: 'script',
      supports_child_session: true,
      target: { window_title: '=param.window_title', reference_width: 1920, reference_height: 1080 },
      options: [
        { key: 'capture_mode', label: '采帧通道', type: 'select', default: 'fast_screen', choices: [
          { value: 'fast_screen', label: '极速前台 (DXGI/DIB)' },
          { value: 'wgc', label: 'WGC 遮挡后台高帧率' },
        ] },
        { key: 'mute_target', label: '运行时自动静音目标进程', type: 'boolean', default: false },
        { key: 'duration_sec', label: '巡检时长(秒)', type: 'number', default: 120, min: 5, max: 7200 },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
        { key: 'prompt_region', label: '提示图标检测区域', type: 'region', default: '1100,520,260,120' },
      ],
      variables: [],
      script: `if (meo.param.window_title) await meo.findWindow({ title: meo.param.window_title });
if (meo.opt.mute_target) {
  await meo.audio.setProcessMute(true, { autoRestore: true });
}

const stats = await meo.rt.runSentinelGroup({
  name: 'companion_sentinel',
  hz: 10,
  captureMode: String(meo.opt.capture_mode || 'fast_screen'),
  humanYieldMs: 450,
  maxDurationSec: Number(meo.opt.duration_sec || 120),
  triggers: [
    {
      id: 'quick_interact',
      name: '高亮提示交互',
      priority: 80,
      cooldownMs: 600,
      yieldToHuman: true,
      sensors: [
        { id: 'prompt_color', kind: 'color_ratio', region: meo.param.prompt_region, color: '#ffffff', tolerance: 25, minRatio: 0.08 },
      ],
      shouldTrigger: (frame) => Boolean(frame.scan.prompt_color?.matched),
      run: async (_match, ctrl) => {
        if (!ctrl.signal.aborted) await meo.key('f');
      },
    },
    {
      id: 'telemetry_observer',
      name: '只读状态观察',
      priority: 20,
      exclusive: false,
      yieldToHuman: false,
      intervalMs: 2000,
      shouldTrigger: () => true,
      run: async () => {
        const idle = await meo.lastInputAgeMs();
        meo.setVar('human_idle_ms', idle.humanIdleMs);
      },
    },
  ],
});

meo.log(\`哨兵结束(\${stats.reason})：\${stats.ticks} 帧，耗时 \${Math.round(stats.elapsedMs / 1000)}s\`);
`,
    },
  },
  {
    id: 'single_frame_multi_feature',
    title: '单帧零重抓多特征闭环（withFrame + scan + ONNX + 快速 OCR）',
    category: '实时感知',
    mode: 'script',
    summary: '使用 meo.withFrame 每次循环仅抓 1 帧，在同一帧内串联 scan 粗筛、ONNX 目标检测、色比二次验证与 fast:true 单次 OCR，退出作用域自动释放原生帧句柄。',
    when_to_use: '高频闭环控制、3D 拾取/寻敌、多条件同帧联合判定（替代串行多次抓帧与 3× 慢速 OCR 重试）。',
    tags: ['withFrame', 'next_frame', '同帧', '单帧复用', 'detectOnnx', 'findText', 'fast', 'GAP-153'],
    flow: {
      name: '单帧零重抓多特征闭环示例',
      mode: 'script',
      target: { window_title: '', reference_width: 1920, reference_height: 1080 },
      settings: { execution_mode: 'local', input_mode: 'foreground', capture_mode: 'fast_screen' },
      options: [
        { key: 'max_rounds', label: '最大轮次', type: 'number', default: 30, min: 1, max: 500 },
      ],
      params: [
        { key: 'window_title', label: '目标窗口标题', type: 'string', default: '' },
        { key: 'model_path', label: 'ONNX 模型相对路径', type: 'string', default: 'models/detector.onnx' },
        { key: 'prompt_region', label: '交互提示文字区域', type: 'region', default: '1120,520,260,120' },
        { key: 'prompt_keyword', label: '交互关键词', type: 'string', default: '拾取' },
      ],
      variables: [],
      script: `if (meo.param.window_title) await meo.findWindow({ title: meo.param.window_title });
const maxRounds = Number(meo.opt.max_rounds || 30);

for (let round = 0; round < maxRounds; round += 1) {
  meo.checkStop();
  const action = await meo.withFrame({ mode: 'fast_screen' }, async (frame) => {
    const quick = await frame.scan([
      { id: 'prompt_bright', kind: 'color_ratio', region: meo.param.prompt_region, color: '#ffffff', tolerance: 35, minRatio: 0.02 },
    ]);
    if (quick.results.prompt_bright.matched) {
      const txt = await frame.findText(meo.param.prompt_keyword, {
        region: meo.param.prompt_region,
        scale: 2,
        fast: true,
      });
      if (txt.found) return { kind: 'interact' };
    }
    const det = await frame.detectOnnx(meo.param.model_path, {
      confidence: 0.65,
      iou: 0.45,
      labels: ['target'],
    });
    if (det.found) {
      return { kind: 'approach', target: det.boxes[0] };
    }
    return { kind: 'idle' };
  });

  if (action.kind === 'interact') {
    await meo.key('f');
    meo.log('单帧确认交互目标并触发动作', 'success');
    break;
  }
  if (action.kind === 'approach') {
    const dx = action.target.centerX - 960;
    meo.log(\`检测到目标 centerX=\${action.target.centerX}, dx=\${dx}\`);
    await meo.holdKey(dx < -120 ? 'a' : (dx > 120 ? 'd' : 'w'), 180);
  } else {
    await meo.sleep(0.15);
  }
}
`,
    },
  },
];

function getEngineGuide(topic = '') {
  const q = String(topic || '').trim().toLowerCase();
  if (!q || q === 'all') {
    return {
      ok: true,
      topics: ENGINE_GUIDE_SECTIONS.map((s) => ({ id: s.id, title: s.title, summary: s.summary })),
      sections: ENGINE_GUIDE_SECTIONS,
    };
  }
  const exact = ENGINE_GUIDE_SECTIONS.find((s) => s.id === q);
  if (exact) return { ok: true, section: exact };
  const matched = ENGINE_GUIDE_SECTIONS.filter((s) => `${s.id} ${s.title} ${s.summary} ${s.content}`.toLowerCase().includes(q));
  return {
    ok: true,
    query: topic,
    sections: matched.length ? matched : ENGINE_GUIDE_SECTIONS,
  };
}

function searchSdk(query = '', category = '') {
  const q = String(query || '').trim().toLowerCase();
  const cat = String(category || '').trim().toLowerCase();
  const tokens = q ? q.split(/[\s,，、/|+]+/).filter(Boolean) : [];
  const scoped = SDK_CATALOG.filter((item) => !cat || item.category.toLowerCase() === cat);
  const exact = exactSymbol(query);
  const hayOf = (item) => `${item.name} ${item.signature} ${item.summary} ${(item.tags || []).join(' ')} ${(item.params || []).map((p) => `${p.name} ${p.desc}`).join(' ')} ${item.gotchas || ''}`.toLowerCase();

  let matchMode = 'exact';
  let list = tokens.length
    ? scoped.filter((item) => {
        const hay = hayOf(item);
        return tokens.every((tok) => hay.includes(tok));
      })
    : scoped;

  // Multi-keyword queries from LLMs (e.g. "ocr region scale findText") often combine terms across
  // multiple methods; fall back to ranked OR scoring instead of returning an unhelpful empty list.
  if (list.length === 0 && tokens.length > 1) {
    matchMode = 'relaxed_or';
    const scored = [];
    for (const item of scoped) {
      const nameSig = `${item.name} ${item.signature}`.toLowerCase();
      const tagsStr = (item.tags || []).join(' ').toLowerCase();
      const bodyStr = `${item.summary} ${(item.params || []).map((p) => `${p.name} ${p.desc}`).join(' ')} ${item.gotchas || ''}`.toLowerCase();
      let score = 0;
      let matchedTokens = 0;
      for (const tok of tokens) {
        let hit = false;
        if (nameSig.includes(tok)) { score += 4; hit = true; }
        if (tagsStr.includes(tok)) { score += 2; hit = true; }
        if (bodyStr.includes(tok)) { score += 1; hit = true; }
        if (hit) matchedTokens += 1;
      }
      if (score > 0) scored.push({ item, score, matchedTokens });
    }
    scored.sort((a, b) => (b.matchedTokens - a.matchedTokens) || (b.score - a.score));
    list = scored.slice(0, 12).map((x) => x.item);
  }

  if (exact && scoped.includes(exact)) {
    list = /^meo\./.test(q) ? [exact] : [exact, ...list.filter(item => item !== exact)];
  }
  return {
    ok: true,
    total: list.length,
    match_mode: matchMode,
    categories: SDK_CATEGORIES,
    items: list,
  };
}

function getSdkDoc(name) {
  const q = String(name || '').trim().toLowerCase().replace(/^meo\./, '');
  if (!q) return { ok: false, error: '请提供要查询的 SDK 名称，如 findText 或 withSession' };
  const exact = exactSymbol(name);
  if (exact) return { ok: true, item: exact };
  const res = searchSdk(q);
  if (res.items.length) return { ok: true, item: res.items[0], related: res.items.slice(1, 5) };
  const sug = suggestSdkSymbol(q);
  return {
    ok: false,
    error: `未找到 SDK「${name}」`,
    suggestion: sug || '请调用 search_sdk({ query: "" }) 浏览全部分类与方法。',
  };
}

function listRecipes(query = '', mode = '') {
  const q = String(query || '').trim().toLowerCase();
  const m = String(mode || '').trim().toLowerCase();
  const tokens = q ? q.split(/[\s,，、/|+]+/).filter(Boolean) : [];
  const scoped = FLOW_RECIPES.filter((r) => !m || r.mode === m);
  const hayOf = (r) => `${r.id} ${r.title} ${r.category} ${r.summary} ${r.when_to_use} ${(r.tags || []).join(' ')}`.toLowerCase();

  let matched = tokens.length
    ? scoped.filter((r) => {
        const hay = hayOf(r);
        return tokens.every((tok) => hay.includes(tok));
      })
    : scoped;
  if (matched.length === 0 && tokens.length > 1) {
    const scored = scoped
      .map((r) => {
        const hay = hayOf(r);
        const hits = tokens.filter((tok) => hay.includes(tok)).length;
        return { r, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits);
    matched = scored.map((x) => x.r);
  }
  const items = matched.map((r) => ({
    id: r.id,
    title: r.title,
    mode: r.mode,
    category: r.category,
    tags: r.tags,
    summary: r.summary,
    when_to_use: r.when_to_use,
  }));
  return { ok: true, total: items.length, recipes: items };
}

function getRecipe(id) {
  const key = String(id || '').trim().toLowerCase();
  const r = FLOW_RECIPES.find((x) => x.id.toLowerCase() === key);
  if (!r) {
    return {
      ok: false,
      error: `未找到配方「${id}」，可用配方 ID：${FLOW_RECIPES.map((x) => x.id).join(', ')}`,
    };
  }
  return { ok: true, recipe: r };
}

function getFullRegistry() {
  return {
    guide: ENGINE_GUIDE_SECTIONS,
    sdk_categories: SDK_CATEGORIES,
    sdk: SDK_CATALOG,
    recipes: FLOW_RECIPES,
  };
}

module.exports = {
  ENGINE_GUIDE_SECTIONS,
  SDK_CATEGORIES,
  SDK_CATALOG,
  FLOW_RECIPES,
  VALID_MEO_ROOT_PROPS,
  VALID_MEO_SUB_PROPS,
  SDK_HALLUCINATION_ALIASES,
  levenshtein,
  suggestClosest,
  suggestSdkSymbol,
  getEngineGuide,
  searchSdk,
  getSdkDoc,
  listRecipes,
  getRecipe,
  getFullRegistry,
};
