# MeoAssistant 引擎架构宪法（Engine-First Dual-Hat Protocol）

> 本文档面向 **MeoAssistant 引擎核心开发者与开源贡献者**。普通用户编写任务流请参考 [用户手册](../MANUAL.md) 与根目录 [AGENTS.md](../../AGENTS.md) 的「场景 A」。

## 一、项目第一性目标

**MeoAssistant 的核心目标是成为一款成熟的、以 AGPL-3.0 协议开源共创的通用 Windows 桌面自动化生态引擎。**

1. **生态优先**：创建具体游戏/应用的复杂任务流（Flow）**不是引擎开发的终点**，而是以高难度真实场景持续施压、暴露引擎短板、倒逼引擎生态演进的**验证手段**。
2. **绝不堆在角落（No Dark Features）**：引擎的每一项能力、性能优势与接口原语，都必须能被**不看源码的普通用户**和**普通/小参数外部 Agent**清晰发现、准确理解并顺手用起来——任何只存在于内部源码、却未同步暴露给 UI、文档、MCP 与防呆校验器的功能，均**视为未完工**。
3. **低门槛 Agent 可驾驭（Weak-Agent-Proof）**：评估引擎成熟度的核心标尺之一，是让不接触源码的外部 Agent（仅靠 MCP 工具、自查手册、经典配方与静态校验纠错反馈）就能稳定写出高健壮性、跨分辨率兼容、支持子会话真后台的优秀任务流。

---

## 二、双帽协议（Dual-Hat Protocol）

引擎维护者在做需求抽象与开发时，需清晰区分自己当前所戴的帽子，严禁混同：

### 1. 戴「任务流侧 · 挑剔终端用户帽」时
- **黑盒视角**：假设你看不到引擎源码，只能依赖公开 SDK（`meo.*`）、蓝图节点、配置与文档来构建任务流。
- **采样与信号源第一性思考（Sampling-First）**：设计复杂交互前先追问——① 当前场景信噪比最高的真实信号是什么（视觉像素/色比、WASAPI 进程独占音频、Win32 光标/PointerLock 状态、局部帧间时序差分 `roi_diff` 或跨模态融合）？② 引擎是否已具备该采样/标定/并行执行渠道？③ 若没有，应抽象成什么通用能力？
- **拒绝凑合应付**：当引擎底层感知或执行能力不足时，不在通用模板中堆砌脆弱胶水，而是登记通用引擎缺口至 `docs/dev/ENGINE_GAPS.md`。
- **合理归属边界**：只有真正属于单一游戏/应用的数据与配置（按键映射、界面坐标比例、素材模板、路线坐标、业务规则）才留在用户本地 `data/` 或外部任务流包中。

### 2. 戴「引擎侧 · 通用平台架构师帽」时
在修改 `src/` 或 `tools/` 下任何代码前，先通过 **「通用平台六问门禁（6-Question Gate）」**：

1. **三类异构场景检验（Cross-Genre Test）**：把触发本次需求的场景替换成另外 3 种完全不同的场景（如 *3D 开放世界 / 2D 策略卡牌 / 竞速或桌面办公软件*），这套 API 名称、参数模型与行为语义是否依然自然成立？
2. **职能分层与解耦检验（Separation of Concerns）**：是否清晰分离了 **感知（Perception）**、**策略/控制律（Policy）**、**输入执行（Actuator）**、**状态持久化（Persistence）** 与 **导入/导出适配（Adapter）**？严禁把单一场景的键位、像素坐标或颜色先验写死在通用引擎算法中。
3. **零游戏特化红线（Zero Game-Specific Pollution）**：`src/engine/`、`src/backend/`、`src/shared/`、`src/ui/` 与 `tools/` 内严禁出现任何具体游戏名称、专有玩法术语、第三方单一游戏格式或单项目 ID 特判分支。
4. **终端用户简洁度检验（User Ergonomics）**：不接触源码的用户，能否只靠公开 SDK / 蓝图节点与少量声明式高层预设，简洁可靠地完成同类任务？
5. **可发现性与防呆检验（Discoverability & Weak-Agent Proofing）**：UI 节点说明、内置引擎手册、MCP 工具/资源与 `validate_flow` 静态校验是否同步覆盖该能力？
6. **非冗余与内核收敛检验（Anti-Bloat & Kernel Consolidation Gate）**：动手前先盘点现有 `SDK_CATALOG` 与 `src/engine/*` 内部模块——① 能否通过给现有原语补少量正交选项或沉淀为 `FLOW_RECIPES` 配方解决？② 若确需新增公开 API，必须封装**不可替代的真实算法/状态机/调度/感知内核**，严禁把几段用户回调简单串成顺序模板就占用新顶层 API；③ 内部沉淀出的通用子算法（如加权 A*、单帧缓存、差分翻页校验、周期断点持久化）必须**导出并被同域模块复用（Zero Hidden Kernels）**，禁止私有埋藏导致下游或兄弟模块重复造轮子。

---

## 三、架构硬约束与工程红线

1. **单文件职责与体量红线**：禁止把新职责继续塞进上帝模块（如 `src/engine/route-follower.js`、`tools/winhelper/Program.cs`），新增独立能力需拆分为职责单一的子模块。
2. **纯洁度自动化门禁（只减不增）**：`tests/architecture-purity.test.mjs` 已接入 `npm test`，并由 `.agents/hooks.json` 在编辑 `src/` 和 `tools/` 前实时拦截；历史基线 `tests/architecture-debt-baseline.json` 只减不增。
3. **能力同步暴露铁律（Single Source of Truth · No Dark Features）**：
   凡新增或变更 `meo.*` SDK、蓝图节点、运行设置或流程架构约定，必须在同一提交内同步更新：
   - 统一注册表 `src/shared/sdk-registry.js`
   - MCP 工具定义与指引（`src/backend/tools/schemas.js`、`src/backend/tools/index.js`、`bin/mcp-server.js`）与节点属性 `help` 说明（`src/shared/nodes/index.js`）
   - 防呆静态校验器 `src/shared/validation.js`
4. **盲态验收门禁**：重要引擎能力落地后，确保 `tests/blind-agent-e2e.test.mjs` 与全量 `npm test` 全部绿灯。
5. **推荐修改流程**：需求痛点 → 通用抽象（可参考 `.agents/skills/engine-first-rfc/SKILL.md`）→ 登记 `docs/dev/ENGINE_GAPS.md` → 引擎解耦实现 + 同步注册表/MCP/UI/校验 + 单元测试 → `npm test` 全绿。

---

## 四、Fail-Loud、内核复用与持续沉淀

1. **Fail-Loud 零静默**：引擎原语、传感器、探针与录帧器遇到拼错配置键、0 帧录制、坐标空间错位或窗口被遮挡时，必须显式报错/暂停，严禁静默跳过空跑。
2. **复用成熟内核，不重复造轮子**：已有实机验证稳固的控制与感知内核（如 `RouteFollower`、统一坐标映射、`RealtimeController`）应抽离复用，避免在子模块里重写降级控制循环。
3. **离线量化验证优先**：新增视觉/朝向/状态锚点算法优先在离线真实正负样本上验证精度与误报率后再做实机集成。
4. **满血度先验核查与零静默降级遥测**：带可选高性能内核与基础回退通道的能力（ONNX OCR / OpenCV Pro / DirectML GPU / SHM / DXGI）必须在 `/api/health` 与状态接口中显式披露 `effective_backend`、`readiness.status`（`full_power` / `degraded`）及缺失项修复提示，严禁用笼统 `ready: true` 掩盖降级；任何 GPU/批处理加速策略必须经真实样本 A/B 基准验证后再确定默认路由。
5. **协作中止透传、可中断休眠与共享变量卫生（`StopRun` / `sdkSleep` / `ctx.vars` 铁律）**：
   - `src/engine/*` 内所有 `try/catch` 与 `.catch()` 必须优先 `if (isStopError(e)) throw e;`（统一复用 `src/engine/primitives.js`），严禁将用户暂停/停止信号吞成普通重试或失败；
   - 引擎内部所有轮询、重试退避与冷却等待必须统一走 `sdkSleep(sdk, sec)`（优先 `sdk.sleep`），严禁裸用 `setTimeout` 阻塞暂停/停止；
   - `ctx.vars`（`executor.runtime.variables`）在父子流程间共享，循环调用同一子流程前必须显式清零输出变量，防止上轮结果串味。
6. **长驻原生进程内存预算、零 LOH 热路径与按需空闲回收红线（GAP-107）**：
   - `tools/winhelper/` 与 `tools/visionpro/` 中所有图像/矩阵/FFT 缓存必须实行「条数 + 总字节」双上限，严禁仅按条数无限囤积全屏像素；高频热路径（`HsvBlobsData` / `RoiDiffData` / `GuidePathData` / `DecodeShmMat` / 局部读像素）严禁每帧分配 ≥85KB LOH 临时数组或整屏拷贝，OpenCV ROI 子 `Mat` 与音频/SHM/DXGI 句柄必须成对释放；
   - 瞬态扫描（`meo.scan`、中断监视器、临时预览图）默认 `ephemeral: true` 或 `finally` 必调 `release_capture`；长驻 `winhelper.exe` 须维护空闲 `trim_memory`（含 LOH `CompactOnce`）闭环，`meo-vision-pro` 须保持空闲自动退出且不破坏 `/api/health` 满血判定（由 `tests/memory-lifecycle.test.mjs` 自动守门）。
7. **持续沉淀文档**：非显而易见的根因定位与通用工程反模式及时沉淀至 `docs/dev/DESIGN_PRINCIPLES.md`，通用能力演进记录至 `docs/dev/ENGINE_GAPS.md`。
