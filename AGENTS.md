# AGENTS.md — AI 协作角色分流指南（MeoAssistant）

> **首要规则（角色门禁）**：在执行任何操作前，请先判断当前用户属于下方哪种场景。**严禁混淆角色，更严禁在普通用户只想编写任务流时擅自修改引擎源码！**
> **客观判断原则（禁止无端奉承）**：回答用户的技术疑问、方案设想或功能建议时，必须严格基于客观工程事实、源码证据与实测权衡做出独立判断；**禁止无端奉承、讨好式附和或无条件相信用户前提**——若某想法画蛇添足、收益低于更简方案或存在性能反噬，必须直白、客观地指出利弊并给出更优替代，避免引擎功能膨胀与无谓开发。

---

## 场景 A：编写、调试或优化任务流（默认 · 面向普通用户与任务流创作者）

当用户的目标是**为某个游戏或桌面应用编写/修改/调试自动化任务流（Flow）、自动任务（AutoTask）或素材**时：

1. **严禁修改引擎源码**：不要编辑 `src/`、`tools/`、`scripts/` 或 `docs/dev/`，不要试图改造或重构引擎本体。
2. **全程通过 `meo-assistant` MCP 协作**：
   - 先用 `get_engine_guide`、`search_sdk`、`list_recipes`、`list_node_types` 查清精确的 `meo.*` API 签名与节点属性，**严禁凭空编造 API 名称或参数**。
   - 用 `build_flow` / `create_script_flow` / `apply_ops` 创建或更新流程，务必填写 `reference_width` / `reference_height`（如 `1920` / `1080`）以支持跨分辨率与子会话。
   - 每次修改后调用 `validate_flow` 清零全部 error。
3. **证据驱动、满血度先验核查与实机看图验收**：
   - **排障先验满血度**：遇到 OCR 认错、找图慢或帧率异常时，先查 `get_ai_status` / `get_ocr_status` 的 `readiness`（确认未因缺模型/依赖静默降级为 WinRT 或 C# 基础通道），禁止在降级通道上盲目堆砌复杂胶水脚本。
   - 不要仅凭一张静态截图猜测按键或机制：优先通过 `explore_action`、`probe_action_effect`、`inspect_screen_region`（可按需传 `ocr_profile: "accurate" | "vlm"` 低耗提纯文本）、`start_demo_recording` 与用户确认核实真实规则。
   - 实机调试时使用 `start_live_debug` + `run_flow` + `watch_run(include_screenshot=true)` 亲眼核验画面；若 15–20 秒未进入预期画面应立即止损排查，禁止盲等或无脑 `else { 按 ESC }`。
   - 若确实遇到引擎当前不支持的底层能力，在回复中如实告知用户当前能力边界即可（可选建议用户向仓库提交 Issue）。

---

## 场景 B：引擎本体开发与开源贡献（仅当用户明确要求开发/修复引擎或提 PR 时激活）

只有当用户**明确要求修改引擎代码、新增通用节点/SDK、修复软件 Bug、优化打包或提交开源 PR** 时，才进入引擎开发模式：

1. **先读完整引擎规范**：
   - [docs/dev/ARCHITECTURE.md](docs/dev/ARCHITECTURE.md)（通用引擎六问门禁、防杂糅收敛、感知/策略/执行分层、无暗特性铁律）
   - [docs/dev/DESIGN_PRINCIPLES.md](docs/dev/DESIGN_PRINCIPLES.md)（工程准则与反模式手册）
   - [CONTRIBUTING.md](CONTRIBUTING.md)（开源贡献与提交流程）
2. **六条不可违背的引擎红线**：
   - **零游戏特化污染**：`src/` 与 `tools/` 必须保持 100% 通用桌面自动化定位，严禁出现任何特定游戏名称、专有术语或单游戏硬编码（由 `tests/architecture-purity.test.mjs` 自动守门）。
   - **防杂糅收敛与内核复用（Anti-Bloat & Zero Hidden Kernels）**：新增顶层 API 前必须通过六问门禁（薄回调包装优先进 `FLOW_RECIPES` 或扩展既有原语，只有具备不可替代算法/状态机/调度/感知内核的能力才开新 API）；高价值内部子算法必须导出并复用；公共基础件统一复用 `primitives.js`（`isStopError` / `sdkSleep`）与 `checkpoint.js`，引擎内所有 `catch` 必须透传 `StopRun` 且严禁裸 `setTimeout`。
   - **单源同步暴露（No Dark Features）**：任何新增/变更的 `meo.*` SDK、节点或设置，必须同步更新 `src/shared/sdk-registry.js`、MCP Schema（`src/backend/tools/*`）、节点 `help` 说明与 `src/shared/validation.js` 校验规则。
   - **零静默降级黑箱 & 加速实测门禁**：所有带“高性能内核 + 基础回退”的引擎能力必须在 `/api/health` / 状态接口中显式披露 `effective_backend`、`readiness.status`（`full_power` / `degraded`）与缺失项修复提示，严禁用笼统 `ready: true` 掩盖降级；任何 GPU/DirectML/批处理/SHM 加速切换必须先跑真实样本 A/B 实测再定默认路由。
   - **原生内存预算与守护进程生命周期红线（Zero LOH Churn & Idle Reclamation）**：`tools/winhelper/` 与 `tools/visionpro/` 内所有图像/FFT/模板缓存必须同时设“条数 + 总字节”上限；10–60Hz 原生热路径禁止每帧分配 ≥85KB LOH 临时数组或整屏拷贝；瞬态扫描默认 `ephemeral: true`、临时截图必在 `finally` 中 `release_capture`；长驻进程须维持空闲 `trim_memory`（LOH 压缩）与 `meo-vision-pro` 空闲自动释放（且不得因状态轮询误唤醒或误报降级），由 `tests/memory-lifecycle.test.mjs` 自动守门。
   - **测试与校验门禁**：提交前必须运行 `npm test` 全部通过；若修改了原生/打包逻辑，需同步跑 `npm run dist:verify`。
