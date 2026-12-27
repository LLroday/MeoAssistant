# 更新日志（Changelog）

本项目遵循 [语义化版本（SemVer 2.0.0）](https://semver.org/lang/zh-CN/) 规范划分版本号，并通过推送 `vX.Y.Z` Git Tag 触发 [GitHub Actions 发布流水线](.github/workflows/release.yml) 构建安装包与差量自动更新：

- **主版本号 `MAJOR`（`0.x.y` 早期演进，稳定后进入 `1.0.0`）**：`0.x` 阶段代表核心引擎持续高速演进；进入 `1.0.0` 后主版本号仅用于不兼容破坏性变更。
- **次版本号 `MINOR`（`0.X.0`）**：新增引擎原语、蓝图节点、视觉/OCR/子会话核心能力升级。
- **修订号 `PATCH`（`0.2.X`）**：向下兼容的缺陷修复、文档修正与小幅体验打磨。

> 开发者内部演进缺口流水账见 [docs/dev/ENGINE_GAPS.md](./docs/dev/ENGINE_GAPS.md)。

---

## [Unreleased]

### 新增能力
- **子会话忙碌时排队等待**：自动任务的子会话步骤遇到子会话正被其他任务占用时，改为等待对方结束再启动，不再立即失败。等待上限为子会话配置 `busyWaitMinutes`（默认 240 分钟，`0` = 不等待），可在子会话工作区「子会话忙碌时：」调整；等待中的步骤名会显示正在等待的任务（GAP-130）。
- **繁体中文界面 OCR**：新增环境变量 `MEO_OCR_TEXT_VARIANT=zh-Hans`（把 OCR 结果按字转为简体，依赖 `opencc-js`）与 `MEO_OCR_DEFAULT_PROFILE=fast|accurate`（替换隐式 `auto` 默认档位）；设置了但转换未生效时，会在 `readiness` 中以 `ocr_text_variant` 降级项披露（GAP-131）。
- **子会话预览窗**：默认「仅观看」模式，防止鼠标经过时误操作；预览隐藏或关闭时自动静音子会话内应用。

### 缺陷修复
- 目标窗口短暂无响应时，截屏与切换焦点会一直等待，使之后的窗口查询全部超时、任务失败；现先做限时探测，无响应则改为抓取屏幕画面。子会话的窗口查询超时后也会重试一次。
- 提示音无法播放并输出「找不到 MessageBeep 的进入点」警告（引用了错误的系统 DLL）。
- 蓝图中的脚本节点固定在 5 分钟后超时，未遵循流程的 `node_timeout`；现沿用所在节点的时限。
- 子会话代理在中文等非 ASCII 安装路径下无法启动（启动脚本改为 UTF-16LE + BOM 写入）。
- 在子会话内启动的 Electron 程序继承 `ELECTRON_RUN_AS_NODE` 后立即退出；Chromium 系启动器因 `SW_HIDE` 保持隐藏或退出。
- 子会话模式下 `meo.cursorState()` 与 `cursor_state` 检测读到的是主桌面的光标，现改为在子会话内读取。
- 子会话静音无效（`ISimpleAudioVolume` IID 错误）。
- 截屏失败时只静默返回空结果，现会输出包含原因的警告日志。
- 子会话忙碌时被拒绝的启动请求仍计入运行数，导致空闲策略（自动登出等）不再触发；现仅在任务真正启动后计数。
- 路线录制会把小地图短暂认错位置的跳点存进路线；现于停止录制时剔除，并在保存提示中显示数量（被剔除的点保留在路线文件 `meta.jumpFilter`）。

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
