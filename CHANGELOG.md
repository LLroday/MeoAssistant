# 更新日志（Changelog）

本项目遵循 [语义化版本（SemVer 2.0.0）](https://semver.org/lang/zh-CN/) 规范划分版本号，并通过推送 `vX.Y.Z` Git Tag 触发 [GitHub Actions 发布流水线](.github/workflows/release.yml) 构建安装包与差量自动更新：

- **主版本号 `MAJOR`（`0.x.y` 早期演进，稳定后进入 `1.0.0`）**：`0.x` 阶段代表核心引擎持续高速演进；进入 `1.0.0` 后主版本号仅用于不兼容破坏性变更。
- **次版本号 `MINOR`（`0.X.0`）**：新增引擎原语、蓝图节点、视觉/OCR/子会话核心能力升级。
- **修订号 `PATCH`（`0.2.X`）**：向下兼容的缺陷修复、文档修正与小幅体验打磨。

> 开发者内部演进缺口流水账见 [docs/dev/ENGINE_GAPS.md](./docs/dev/ENGINE_GAPS.md)。

---

## [Unreleased]

---

## [1.2.3] - 2027-01-01

### 安装器覆盖升级锁死根治（GAP-154）

- **彻底修复升级安装报错「妙妙助手 无法关闭」**：重构 NSIS 安装脚本（`customCheckAppRunning`），精准识别安装目录下的全套主进程与常驻辅助进程（`妙妙助手.exe`、`meo-winhelper.exe`、`meo-vision-pro.exe`、`meo-childsession-host.exe`、打包内 `node.exe` / 子会话代理）并支持优雅退出的确定性清理与提权边界处理，消除覆盖安装文件句柄锁死。
- **确定性应用退出管线**：重构 Electron 主进程退出与子进程树清理（`process-exit.js`、`before-quit` / 托盘退出 / 自动更新重启），在受控预算内顺序完成子会话注销与原生宿主/助手进程回收，并防止单实例锁与托盘常驻导致安装器无法关闭旧版。

### Windows 子会话「等待代理上线」根治（GAP-155）

- **内核会话真源守卫**：`meo-childsession-host.exe` 改用 Unicode `WTSQuerySessionInformationW` + `ProcessIdToSessionId` + `WTSGetActiveConsoleSessionId()` 作为内核真源，彻底修复 Windows 11 Build 26300 等环境在 GUID 子会话下 `SESSIONNAME` 为空或继承主桌面 `Console` 导致子会话代理静默退出的问题。
- **UTF-16LE with BOM 启动脚本与 `RUNASADMIN` 兼容免疫**：修复 `ensureLauncherVbs()` 以 UTF-8 落盘导致中文路径（如 `妙妙助手.exe`）被 `wscript.exe` 按 CP936 解析乱码的问题，改为 UTF-16LE with BOM 并在失败时写入日志与非零退出码；启动时临时注入 `__COMPAT_LAYER=RunAsInvoker`（代理入口即清零不泄漏），环境检测与一键修复新增无损清理 `AppCompatFlags\Layers` 中的 `RUNASADMIN`（保留 `REG_EXPAND_SZ` 与其他兼容标记，双账户 UAC 拆分为 `--scope=hklm` 与非提权 `--repair-user` 严格隔离）。
- **跨会话拉起与会话所有权加固**：计划任务迁入 `\MeoAssistant` 专有目录、显式绑定当前域用户 `RunEx`、`TASK_CREATE` 防覆盖、延时复核执行终态并清理隐藏残留；第二通道采用 `CreateProcessAsUserW` + 强制独立会话环境块 + `CREATE_SUSPENDED` 核验目标会话 ID 后恢复执行；全程强校验 `WTSGetChildSessionId` 与 `expectedSessionId`（HTTP 409），杜绝跨会话误注与误注销。
- **可观测终态与一键重试**：新增有界日志尾部诊断、`agentLaunchState`（`starting`/`online`/`failed`/`timeout`）终态收敛、`POST /api/child-session/retry-agent` 与子会话页面「重试拉起代理」按钮，并在断开跳过/降级时显式给出告警提示。

---

## [1.2.2] - 2026-12-31

### 单帧零重抓多特征复用与单帧作用域（GAP-153 P0）

- **一等公民单帧作用域（`meo.withFrame([opts], async (frame) => ...)`）**：单次抓帧后在回调内通过 `frame.scan` / `frame.findImage` / `frame.ocr` / `frame.ocrBatch` / `frame.findText` / `frame.readNumber` / `frame.readRatio` / `frame.detectOnnx` / `frame.runPipeline` / `frame.matchTemplates` / `frame.colorRatio` / `frame.checkPixels` / `frame.findColor` / `frame.readPixel` / `frame.cropBase64` / `frame.hsvBlobAnalyze` / `frame.featureMatch` 全链路零重抓复用同一帧，退出或异常时自动释放原生帧句柄并清理缓存，回调外误复用立即 Fail-Loud 抛错；新增标准配方 `single_frame_multi_feature` 与 `nextFrame`/`next_frame` 发现引导。
- **全视觉链路打通 `opts.captureId` 与跨分辨率修正**：`meo.scan`（含本地与 CDP 浏览器）、`meo.findImage`、`meo.colorRatio`、`meo.checkPixels`、`meo.findColor`、`meo.readPixel`、`meo.hsvBlobAnalyze`、`meo.featureMatch`、`meo.vision.runPipeline`、`meo.vision.matchTemplates` 全面支持透传 `captureId` 复帧并自动双向缩放虚拟坐标；修复 `createTickFrame` 中 `frame.scan` 与 `frame.ocr` 暗中各自抓帧问题，并修复 `ExecContext.getCoordScale({ captureId })` 缺宽高导致跨分辨率 OCR 缩放静默失效的缺陷。

### ONNX 检测对齐、高频 OCR 提速与多候选掩膜扫描（GAP-152 · GAP-153 P1/P2）

- **`meo.detectOnnx` 跨分辨率缩放与复帧对齐（GAP-152）**：脚本 SDK 对齐蓝图节点 `vision.detect_onnx`，补齐输入 `region` 与返回 `boxes[]` 虚拟坐标双向缩放（`sourceKey` 保持原图像素）、`opts.captureId` 复帧透传、空 `modelPath` 运行时及 `validate_flow` 静态 Fail-Loud 校验，并澄清 `labels` 为类别序号名称映射字典。
- **消除 `meo.findText` 高频阴性帧 3× OCR 延迟陷阱（GAP-153 P1）**：新增 `fast: true`（等价 `preprocess: "none"` + `maxRetries: 0`，未命中帧严格单次 OCR）与 `maxRetries` 档位控制，并在 `validate_flow` 为循环内未设 `fast: true` 的 `findText` 增加性能提示。
- **解除 `meo.scan` 模板 `maxResults=1` 限制并支持 `maskAsset`（GAP-153 P2）**：`scan` 模板规则新增 `maxResults`（`1~20`，返回 `all[]` 多候选）、`maskAsset`（带原生掩膜缓存与自动重试）、`minPeakDistance` 与 `feature`（`color` / `gray` / `gradient`），并修复原生 `winhelper` ROI 偏移下 `all[]` 坐标回写。

---

## [1.2.1] - 2026-12-29

### 后台采集来源与源帧新鲜度保障（GAP-147 · GAP-149）

- **后台窗口探测诚实化（`probe_window_background`）**：明确区分画面采样与输入验证，统一返回 `input_tested: false` 并保留候选通道提示（自动兼容旧版原生助手结果），杜绝仅凭单次 PrintWindow 非黑帧误判后台输入兼容或自动切回前台。
- **采集来源溯源与源帧新鲜度（`source_frame` / `readiness.capture`）**：窗口采集、扫描及蓝图 `vision.screenshot` / `vision.multi_check` / `vision.detect_state` 统一透出 `requested_backend`、`effective_backend`、`fallback_reason`、`hdr_to_sdr` 与 `source_frame`（`session`、`seq`、`timestamp_ms`、`age_ms`、`reused`、`cold_start`）；WGC 过期旧帧限时刷新且最多重建会话一次，重复帧不推进 `roi_diff` / `wait_stable` / `detect_state` / 反应器 / 哨兵证据计数，设置页与 `get_ai_status` 被动展示最近一次采集状态。

### 后台点击模拟激活控制与投递回执（GAP-150）

- **全链路统一 `activate` 与投递回执**：脚本 `meo.click(x, y, { mode: "background_msg", activate: false })`、蓝图 `input.click` 节点（新增 `activate` 属性与 `receipt` 输出引脚）及 MCP `explore_action` / `probe_action_effect` 统一支持按需关闭后台模拟激活消息，并在 `get_handoff_context` 暴露 `capabilities.background_click_probe` 供 stdio 传输前置校验。
- **可核验回执与防误补点**：`winhelper` 校验每次 `PostMessageW` 返回值并在异常时释放按键，回执显式返回 `posted`、`effect: "unverified"`、`rootHwnd`、`targetHwnd` 及前后前台窗口/光标采样；`input.click_until` 与探针在回执未知时直接停止而不换通道重试，新增经典配方 `background_click_once`。

### Android 多屏设备定位、通道复用与原生二进制图像导入（GAP-148 · GAP-151）

- **Android 多屏设备绑定与同帧检测（`window.device` / `probe_adb_target` / `meo.device.createBackend("adb", ...)`）**：显式按 `serial`、`packageName`、`userId`（可选 `activity` / `taskId` / `displayId` / `physicalId`）核验活动与视口映射，支持本机 ADB server（`transport: "server"`）复用、同项目回环渲染适配器（`frameSource: "adapter"`）、单帧批量 `scan` 与分段计时 `timing`，以及父进程生命周期/输入租约托管；资源包导出自动清理设备绑定与适配器本地启动字段并将最低引擎版本提升至 `1.2.1`。
- **原生二进制附件图像导入（`import_capture`）**：`winhelper` 新增单读取器 `FrameWire` 定长二进制附件协议（上限 32 MiB、待导入队列 64 MiB、`trim_memory` 自动回收暂存缓冲），按原生进程自动协商 `import_backend: "binary"`（旧版自动回退 `base64` 并在状态中标明降级），大幅降低同帧导入与 JSON 解析开销。

---

## [1.2.0] - 2026-12-29

### 通用实时感知与声明式视觉管线（GAP-141）

- **声明式可组合视觉预处理管线（`meo.vision.runPipeline`）**：在原生 `MeoVisionPro` 中新增 12 种通用图像预处理算子（`rgb_range` / `hsv_range` / `ring_mask` / `grayscale` / `invert` / `blur` / `threshold` / `adaptive_threshold` / `canny` / `morphology` / `scale` / `pad`）与 6 类输出头（`mask_ratio` / `color_rects` / `profile_1d` 含 OpenCV 一维 DFT / `match_template` / `match_best_template` / `ocr`），支持由外部流程自由配置特异 UI 识别逻辑，引擎零游戏特化。
- **单次 IPC 批量多模板匹配（`meo.vision.matchTemplates`）**：单帧 ROI 一次跨进程调用完成 N 张模板比对与 Top-K 排序，并保持模板池「256 条 + 64MB 字节预算」双上限受控。

### 模块化脚本与后台常驻并行伴侣（GAP-142 · GAP-143）

- **MeoScript 受控模块化加载器（`meo.require`）**：在隔离 Worker 内支持项目级 CommonJS `.js`/`.json` 模块加载（限定 `data/user-data/scripts/`，支持嵌套相对路径、循环依赖安全防护与单次运行内缓存，严格拦截路径逃逸与系统模块）；`.meobundle.json` 导出自动递归打包传递依赖模块。
- **常驻哨兵并行触发器组（`meo.rt.runSentinelGroup`）**：新增单帧共享采帧总线（Frame Hub）+ 批扫复用 + `frame.memo` 缓存 + 优先级输入租约安全抢占（抢占时自动释放冲突键鼠）+ 基于 Win32 `GetLastInputInfo`（自注入键鼠时间戳过滤）的 `humanYieldMs` 人工输入让权守卫（`meo.lastInputAgeMs`）+ 独立触发器运行时热开关（`POST /api/runs/:id/sentinel-toggle`）。

### 原生 WGC 遮挡采集、目标进程静音、控件写入与高速网页流（GAP-144 · GAP-145）

- **纯 COM WinRT WGC 窗口捕获（`captureMode: "wgc"` / `"wgc_hdr"`）**：在 `winhelper` 中零第三方依赖接入 `Windows.Graphics.Capture`，支持被其他窗口遮挡的 DX11/DX12/浏览器窗口高帧率抓帧与原生 `Scan()`，支持 DWM 客户区裁切与 `trim_memory` 空闲释放。
- **WASAPI 目标进程自动静音（`meo.audio.setProcessMute` / `getProcessMute`）**：基于 `IAudioSessionManager2` + `ISimpleAudioVolume` 按 PID 控制目标进程静音，并挂载于父进程运行清理钩子确保任务结束或急停时自动恢复原静音状态。
- **原生控件写入动作（`meo.ui.controlAction`）**：双轨支持现代 UIA Pattern（`Invoke` / `Value` / `ExpandCollapse` / `SelectionItem`）与传统 Win32/WinForms 控件（`CB_SETCURSEL+CBN_SELCHANGE` / `WM_SETTEXT` / `BM_CLICK` 及 `#32770` 子对话框），提供 `invoke` / `select_item` / `set_value` / `list_items` 四类操作。
- **高帧率 CDP Screencast 帧流（`captureMode: "screencast"`）**：升级 `src/engine/cdp.js` 支持 `Page.startScreencast` 持续热帧缓冲与自动 Ack，任务结束或中止时自动调用 `Page.stopScreencast` 释放。

### 选项缩略图与自动任务多配置预设（GAP-146）

- **选项条目缩略图预览**：`options.js` 与 `OptionForm` / `Select` 支持通过 `asset` 字段安全渲染素材库缩略图，`.meobundle.json` 导出自动采集选项及候选项引用的缩略图素材。
- **AutoTask 多配置预设（`profiles[]` / `active_profile`）**：支持在同一条自动任务队列下维护多套命名配置预设（覆写运行环境及各步骤开关/参数/重复次数），支持 `POST /api/auto-tasks/:id/profile` 一键切换与单次运行/预演定向指定 `profile`，100% 向下兼容旧任务。

---

## [1.1.1] - 2026-12-28

### 分享前审查

- 完整资源包导出界面默认逐图审查，按内容合并重复图片。支持在界面参考图上框选实色遮挡、向同尺寸图片追加遮挡，保留原库图片。模板和数据图只供检查。
- 同一套图谱在遮挡前后分别离线评测。原有漏判单列，新增漏判、误判或样本不完整会阻止导出。
- 分享界面默认排除路线文件及其配置，静态地图仍可随包携带。修复长知识正文被截短、本机路径出现在报告和周期重置策略丢失的问题。

### 导入与协作

- 体检结合目标窗口、分支和路线队列提示当前缺少的配置，支持直接补填参数。通过 MCP 预览大包与桌面使用同一入口。
- 新增审查和严格导出工具。请在分享前核对图片和实际内容，自动扫描无法替代人工确认。

---

## [1.1.0] - 2026-12-27

### 任务包兼容性和分享

- 导出时识别新版脚本调用和蓝图功能，使用这些功能的任务包会提示最低引擎版本 1.1.0。旧功能保持原有版本要求。
- 默认脱敏导出时，移除本地服务的环境变量、探活请求头以及含认证信息、查询参数或片段的地址。导出结果列出需要重新配置的字段。

### 离线视觉评测和模板识别（GAP-137）

- 单帧评测核对静态规则、实际使用的参数、返回标识和像素采样数。规则无效时，负例和取反条件都无法通过。
- 实机、只读脚本和图谱评测统一校验素材原名。传入路径或别名会报错，避免命中同名素材。

### 外部本地服务（Sidecar / HTTP）桥接与坐标换算优化（GAP-136）

- 结束清理沿用本次实际生效的服务配置。停止前后登记的相同服务、方法和地址只触发一次，急停状态回传 `stopped`。
- **`meo.http` 签名对齐与易用性增强**：同时兼容 `(url, init)` 与文档中的单对象 `({ url, method, headers, body, json, timeout, timeoutMs })` 两种写法；传入普通对象 `body` 或 `json` 时自动 `JSON.stringify` 并补充 `Content-Type: application/json`；返回值同时提供 `text` 与 `body` 字段，本地调用超时下限放宽至 `50ms`。
- **Sidecar 服务地址回传（`base_url` / `url`）**：本地服务配置新增可选 `base_url`（留空时自动取 `health_url` 的 origin）；`meo.sidecar.ensure()`、`meo.sidecar.start()`、`meo.sidecar.status()` 与蓝图 `system.sidecar` 节点统一输出 `url`，避免流程内重复硬编码端口。
- **一步式窗口屏幕坐标换算（`meo.window.toScreen`）**：新增 `await meo.window.toScreen(x, y)`，直接复用引擎当前窗口实时位置与跨分辨率虚拟坐标空间，一次返回物理屏幕坐标 `(x, y)`、客户区坐标 `(clientX, clientY)` 与归一化比例 `(rx, ry)`。
- **蓝图 `system.http` 节点体验优化**：`url`、`headers`、`body` 接入 `{变量名}` 模板替换，并新增 `silent`（静默日志）开关以减少高频轮询或本地服务调用时的日志刷屏。
- **父进程级 Sidecar 结束与急停清理回调（`on_run_end_url` / `meo.sidecar.onRunEnd`）**：本地服务设置页新增可选的结束/急停清理回调地址，脚本同时支持 `await meo.sidecar.onRunEnd(id, pathOrOpts)` 显式登记；任务正常完成、异常退出、超时或按停止热键中止脚本线程时，均由父进程可靠触发一次清理请求（预演模式不触发真实请求）。

---

## [1.0.0] - 2026-12-25

### 从首次连接到交付任务

- 主窗口右上角新增「帮助」入口。20 篇图文教程覆盖快速上手、功能指南和 Agent 实战，支持全文搜索、放大截图和复制示例。
- 在「连接外部 Agent」中可一次复制安装请求和本机 MCP 配置。用「验证 MCP 连接」核对外部 Agent 连到的妙妙助手实例。
- 新增离线练习、操作示教标注和识别结果对比。可以先用样本查看命中、误报与漏报，再决定是否生成蓝图草稿。

### 任务编排与验收

- 支持从表格准备批量任务、预览执行计划与排期，改进队列中断后的恢复和状态保存。
- 支持读取 Windows 界面控件、检查界面路由图的适配情况，增加任务运行验收和任务包导入变更预览。
- 含「识别窗口控件」节点或运行验收规则的任务包会标明最低需要 1.0.0，旧流程保留原有的兼容版本。
- 改进脚本执行隔离、超时停止、输入控制权和视觉缓存回收，补充安装包内 MCP、脚本和两种离线 OCR 模式的运行检查。

## [0.3.0] - 2026-12-19

### 核心新架构与工作台
- **内置妙妙 Agent 独立工作台（BYOK 自配 API · 零外部依赖）**：
  - 独立宽屏/悬浮 Agent 工作室窗口，内置 47 家主流云厂商与本地模型预设目录（支持一键同步最新目录、多模型开关、推理档位与上下文上限配置）；
  - 支持多厂商协议适配（OpenAI Chat/Responses、Anthropic Prompt Caching、Gemini 多模态与思维签名）、Append-Only JSONL 会话持久化、非破坏性上下文折叠压缩、视觉原图滑动窗口防 Token 爆炸；
  - 支持 **Plan / Act / Goal（`/goal` 持续自主闭环）** 模式、分级工具审批与 **全放行（Full-Auto）** 模式、250 轮隐式保险丝 + 语义死循环拦截器、`read_flow_script` / `patch_flow_script` 精准补丁、离线视觉多图校验（`test_vision_offline`）与每轮自动快照一键回滚；
  - 支持 **外置 Agent (MCP) ↔ 内置 Agent 双向协作桥接**（`run_builtin_agent` / `get_builtin_agent_session` / `respond_builtin_agent` 与「转交外置」`handoff_to_external_agent`）。
- **项目级界面路由图谱（UI Graph Studio）**：
  - 支持自动跟手录图 + 手动打点（`F6`/`F7`/`Shift+F6`）、`$back` 动态返回栈、伪三维星图可视化排布与持久化、高清悬停预览与点击热区坐标标注、跨分辨率自适应坐标映射、混淆矩阵离线冲突体检以及通用 `meo.ui.navigateGraph` 运行时导航引擎。
- **人机并行项目知识库中心（Project Knowledge Center）**：
  - 独立全屏 Markdown 双栏编辑与预览、BM25 精准检索、可信度分级、用户锁定防覆盖、截图证据粘贴，并与界面路由图、任务流、素材库双向关联。
- **素材与用户数据中心（Assets & User-Data Isolation）**：
  - 全屏按项目隔离管理图片素材与路线/地形等用户数据，实时追踪引用状态（使用中 / 仅知识库 / 未引用），删除引用素材时强拦截告警并支持一键清理孤立遗留图。
- **AI 审查与实机自愈中心全面升级**：
  - 支持「内置 Agent / 外置 MCP」双执行体一键切换，直连全面验收 / 极速修通 / 性能提速、历史失败运行一键复盘、脚本行级 Diff 审核与调试前基线一键回滚；
  - 新增实机自愈僵尸会话（超 2 小时无运行中任务）自动回收机制与「清理历史」按钮；侧边外置协作抽屉瘦身并修复浏览器标题误识别。

### 自动化引擎与可视化体验升级
- **通用任务流原语大幅扩展**：新增网格商店批扫与购物车结算（`meo.ui.sweepGridShop`）、通用界面状态图导航（`meo.ui.navigateTo`）、多目标混合冷却/原位蹲守调度（`meo.nav.farmTargets`）、地形高程平坦全覆盖路线规划与 A* 寻路（`meo.nav.planCoverageRoute` / `buildTerrainGrid`）、键帽提示精准读取（`meo.vision.readKeyHint`）、下拉框选择（`meo.ui.selectDropdown`）与实时战斗规划/待命回执（`realtime-plan` / `realtime-standby`）。
- **可视化策略配置与资源包分享体检**：新增可视化排序计划列表配置项（`plan_list`）、自动任务分级折叠与快捷配置弹窗、一条龙完整资源包（含自动任务树 / 知识库 / 界面图 / 素材 / 脱敏清理）打包导出及导入前环境体检（权限/OCR/宽高比/路径校验）。
- **原生内核内存治理与界面打磨**：`winhelper` 与 `MeoVisionPro` 全路径缓存双预算（数量 + 字节）治理、零 LOH 复用缓冲、空闲自动释放与 `trim_memory`；左侧导航栏对齐并支持拖拽自定义排序，顶部栏精简去重；发布流水线自动拉取并严格校验 **PP-OCRv4 + PP-OCRv5** 权重，保证 GitHub Releases 与网盘安装包开箱 100% 满血。

---

## [0.2.0] - 2026-12-14

### 新增能力
- **三档按需本地 OCR 路由（GAP-94）**：
  - 支持 `profile: "auto" | "fast" | "accurate" | "vlm"` 按需切换：默认 `fast`（PP-OCRv4 mobile，`native/ocr-models/`）、复杂小字/艺术字/繁简混排按需 `accurate`（PP-OCRv5 server，`native/ocr-models/accurate/`）、极端语义页与开发期低耗探针按需 `vlm`（OpenAI 兼容本地 Ollama/LM Studio 或云端多模态端点，`settings.ocr_vlm`）。
  - 新增脚本 API `meo.withOcrProfile(profile, fn)`、`meo.vision.readText(region, opts)`；蓝图 `vision.find_text` / `vision.wait_text` / `vision.read_number` / `vision.detect_state` 新增 `ocrProfile` 选项；MCP `capture_screenshot` 与 `inspect_screen_region` 支持 `ocr_profile` / `vlm_prompt` 零视觉 Token 低耗提纯文本。
- **抗截断数值读取与合理性护栏（GAP-90）**：
  - `meo.vision.readNumber` / `vision.read_number` 新增紧致小框自动留白 `pad`、同帧多 ROI `fallbackRegions`、`expected`/`maxDelta` 单步合理性窗口、`fuzzyExpected` 模糊校准与扩展纯数字混淆表；`input.click_until` / `input.drag_until` 数值验证新增 `maxDelta` 防断崖截断误判。
- **单帧分段槽位计数原语（GAP-91）**：新增 `meo.vision.countSlots(opts)`，1 帧 1 次 IPC 完成离散 N 格进度条/概率格/充能格识别（支持 `contiguous`/`total` 双模式与过渡帧自动重试）。
- **长周期运行独立日志环与末次错误（GAP-92）**：`runner` 维护独立 `logRing`（500 条）与 `keyLogRing`（150 条），避免被高频 `node_enter/edge` 冲掉关键日志，并在 `stats.nodes[id]` 保留 `last_error`。
- **蓝图状态机连击计数（GAP-93）**：`vision.detect_state` 新增 `consecutiveCount` 数据输出引脚，便于识别无效关闭动作并升级兜底。
- **资源包最低引擎版本兼容校验**：`exportBundle` 自动推导并写入 `min_engine_version`，导入旧版客户端时提前给出版本兼容提示。

### 性能优化与体验改进（GAP-95）
- **VisionPro 批处理 + DirectML + SHM 全面提速**：
  - `MeoVisionPro` 升级至 `Microsoft.ML.OnnxRuntime.DirectML`（固定尺寸 `detect_onnx` YOLO 默认优先 GPU 加速，失败透明回退 CPU）；
  - 动态变宽 PP-OCR 升级为宽度分桶 `batch=8` 批处理 + 扁平张量，全屏 v4/v5 识别实测提速 **~3×**；
  - ONNX OCR 接入零拷贝共享内存（SHM）直传，端到端提速 ~24% 且消除 `%TEMP%` 临时 PNG 读写。
- **默认热路径直通加速**：`vision_backend: "auto"` 下常规 `match_template` 找图默认直通 Tier 1 OpenCV Pro；Windows 子会话无遮挡桌面 `auto` 捕获自动升级为 `fast_screen`（DXGI → 高速 DIBSection）。
- **全透明满血度健康体检**：`/api/health` 与 `get_ai_status` 新增 `readiness`（`full_power` / `degraded`、`effective_backend`、`profiles`、`match_backend`、`degradations` 修复建议），杜绝缺依赖静默降级黑箱。

---

## [0.1.0] - 2026-12-10

### 初始早期开源版本（Pre-1.0）
- 首个公开开源版本（AGPL-3.0）：可视化蓝图 + MeoScript 双引擎、自定义节点与 FlowBuilder DSL、Windows 子会话真后台隔离与跨分辨率虚拟坐标、原生 `winhelper` + `MeoVisionPro` 双层视觉内核、多轨多模态实时控制器、内置 MCP 协作工具链、定时自动任务队列、素材收集台与自动更新。
