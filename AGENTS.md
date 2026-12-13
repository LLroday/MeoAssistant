# MeoAssistant 架构宪法（Engine-First Dual-Hat Protocol）

> 本文档为 `e:\AgentProject\MeoAssistant` 最高优先级开发准则，所有 Agent、开发者与自动化审查必须严格遵守。

## 一、项目第一性目标

**MeoAssistant 的核心目标是成为一款成熟的、面向所有用户与所有场景的闭源通用桌面自动化生态引擎。**

1. **生态优先**：创建具体游戏/应用的复杂任务流（Flow）**不是终点**，而是以高难度真实场景持续施压、暴露引擎短板、倒逼引擎生态演进的**验证手段**。
2. **绝不堆在角落（No Dark Features）**：引擎的每一项能力、性能优势与接口原语，都必须真正能被**看不到源码的闭源用户**和**低智能/小参数外部 Agent**清晰发现、准确理解并顺手用起来——任何只存在于内部源码、却未同步暴露给 UI、文档、MCP 与防呆校验器的功能，均**视为未完工**。
3. **低智能 Agent 可驾驭（Weak-Agent-Proof）**：评估引擎成熟度的核心标尺之一，是让不接触源码的普通 Agent（仅靠 MCP 工具、自查手册、经典配方与静态校验纠错反馈）就能稳定写出高健壮性、跨分辨率兼容、支持子会话真后台的优秀任务流。

---

## 二、双帽协议（Dual-Hat Protocol）

任何开发与调试工作都必须严格区分自己当前所戴的帽子，严禁混同：

### 1. 戴「任务流侧 · 挑剔闭源用户帽」时
- **真实闭源视角**：假设你看不到引擎源码，只能依赖公开 SDK（`meo.*`）、蓝图节点、配置与文档来构建任务流。
- **采样与信号源第一性思考（Sampling-First）**：设计任何复杂交互前，必须先追问三件事——①「当前场景最干净、信噪比最高的真实信号是什么？（视觉像素/色比、WASAPI 进程独占音频频段/声纹、Win32 光标与 PointerLock 状态、局部帧间时序差分 `roi_diff`、还是音画跨模态时间窗融合？）」②「引擎当前有没有这个采样/标定/并行执行渠道？」③「如果没有，为什么没有？」——**绝不能默认只靠静态截图硬凑**。
- **拒绝凑合应付**：当引擎现有感知渠道不足、信号不稳、执行阻塞或参数繁杂时，**禁止在任务流中用超过 ~30 行的脆弱胶水代码/硬编码绕过方案凑合了事**。
- **积极登记引擎缺口**：遇到任何采样渠道缺失、体验不佳或能力短板，必须先在 `docs/ENGINE_GAPS.md` 登记为**通用引擎缺口（Engine Gap）**，提出面向通用能力的引擎需求。
- **合理归属边界**：只有真正属于单一游戏/应用的数据与配置（按键映射、界面坐标比例、素材模板、路线坐标、业务规则）才允许留在 `data/flows/`、`data/user-data/` 或项目数据包中。

### 2. 戴「引擎侧 · 通用闭源平台架构师帽」时
在修改 `src/` 或 `tools/` 下任何代码前，必须先通过 **「通用平台五问门禁（5-Question Gate）」**（有任一项不通过即驳回重设计）：

1. **三类异构场景检验（Cross-Genre Test）**：
   把触发本次需求的具体游戏名、玩法词、键位名替换成另外 3 种完全不同的场景（例如：*3D 开放世界 / 2D 策略卡牌 / 竞速或桌面办公软件*），这套 API 名称、参数模型与行为语义是否依然自然成立？
2. **职能分层与解耦检验（Separation of Concerns）**：
   是否清晰分离了 **感知（Perception）**、**策略/控制律（Policy）**、**输入执行（Actuator）**、**状态持久化（Persistence）** 与 **导入/导出适配（Adapter）**？严禁把某游戏的键位、像素坐标或场景颜色先验写死在感知或控制算法里。
3. **零游戏特化红线（Zero Game-Specific Pollution）**：
   `src/engine/`、`src/backend/`、`src/shared/`、`src/ui/` 与 `tools/` 内**严禁出现**：
   - 任何具体游戏名称、角色/怪物/道具/地名/玩法专有术语（如 `azur-promilia`、`奇波`、`星原`、`SeedCard`、`SeedSlot` 等）；
   - 任何单一游戏的第三方辅助工具格式硬编码（如 `APbetterMap`、`apbmarks`）；
   - 针对单个项目 ID 的 `if (project === '...')` 特判分支。
4. **闭源用户简洁度检验（Closed-Source Ergonomics）**：
   不接触引擎源码的外部用户，是否只靠公开 SDK / 蓝图节点与少量声明式高层预设，就能简洁可靠地完成同类任务，而无需理解 20+ 个底层视觉/控制魔数？
5. **闭源可发现性与低智能 Agent 防呆检验（Discoverability & Weak-Agent Proofing）**：
   - 外部用户能否在界面（节点参数说明、内置引擎手册、代码编辑器检索栏、配方模板）中直接理解它的用途、参数单位/范围与典型用法？
   - 看不见源码的低智能 Agent 能否通过 MCP（`get_engine_guide` / `search_sdk` / `list_recipes` / `list_node_types` / Resources / Prompts）主动查到该能力，并在写错 API、拼错参数或漏配关键项（如参考分辨率/子会话）时被 `validate_flow` 精确拦截并给出可照抄的纠错提示？

---

## 三、架构硬约束与工程红线

1. **单文件职责与体量红线**：
   - 禁止继续把新职责塞进上帝模块（如 `src/engine/route-follower.js`、`tools/winhelper/Program.cs`）。新增独立能力必须拆分为职责单一的子模块（如 `src/engine/nav/*`）。
2. **纯洁度自动化门禁（只减不增）**：
   - `tests/architecture-purity.test.mjs` 已接入 `npm test`，并由 `.agents/hooks.json` 在编辑 `src/` 和 `tools/` 前实时拦截。
   - 历史遗留污染记入 `tests/architecture-debt-baseline.json`，**只允许减少、绝对禁止新增**；严禁通过往白名单加新条目来绕过检查。
3. **能力同步暴露铁律（Single Source of Truth · No Dark Features）**：
   - 凡新增或变更 `meo.*` SDK、蓝图节点、运行设置（如子会话/虚拟坐标/OCR）或流程架构约定，**必须在同一交付内同步更新**：
     1. 统一注册表 `src/shared/sdk-registry.js`（指南、SDK 签名/参数/返回值/示例/避坑、运行时符号表 `VALID_MEO_*`、必要时新增或更新经典配方）；
     2. MCP 工具定义与指引（`src/backend/tools/schemas.js`、`src/backend/tools/index.js`、`bin/mcp-server.js`）及节点属性 `help` 说明（`src/shared/nodes/index.js`）；
     3. 防呆静态校验器 `src/shared/validation.js`（拦截常见误用并输出精确修复建议）。
   - 禁止“先写底层实现，文档/MCP/UI 说明以后再补”——未同步完成自描述暴露与校验闭环的新能力不得合入收尾。
4. **盲态闭源验收门禁**：
   - 重要引擎能力落地后，须确保 `tests/blind-agent-e2e.test.mjs`（模拟零源码权限的低智能 MCP Agent）与全量 `npm test` 全部绿灯。
5. **修改流程**：
   - 需求来自任务流痛点 → 先加载 `.agents/skills/engine-first-rfc/SKILL.md` 做通用抽象 → 更新 `docs/ENGINE_GAPS.md` → 引擎侧解耦实现 + 同步注册表/MCP/UI说明/防呆校验 + 单元/盲态回归测试 → 任务流侧改用新通用原语瘦身 → 全量 `npm test` 绿灯通过。

---

## 四、复杂任务流创建与证据驱动迭代准则（Evidence-First Flow Authoring）

创建或优化高难度/高动态任务流（尤其是实时动作、策略对抗、复杂状态流）时，须遵守以下四项非官僚、重证据的工作原则（详见 `.agents/skills/evidence-first-flow/SKILL.md`）：

1. **多渠道主动求真，拒绝闭门编造机制**：
   - 严禁仅凭单张静态截图和通用经验臆造目标应用的键位、特殊判定、冷却或触发条件。
   - 优先组合四大证据渠道：
     - **应用内权威页**：用 `explore_action` 打开设置/键位/教学页 OCR 核实真实按键与机制（必要时辅以公开权威资料）；
     - **动作-效果因果探针**：用 `probe_action_effect` 1 秒实测候选按键/长按/点击的真实画面与传感器响应，直接淘汰空转死键；
     - **音画同步真人示教 + 自动信号挖掘**：用 `start_demo_recording(record_audio=true)` 录制 30~60s 真人操作，经 `analyze_demo_triggers` 自动发现触发前 Top-K 视觉 ROI 与音频飙升频段，再用 `evaluate_sensors_on_demo` 离线标定纯视觉/纯音频/音画融合的 Precision/Recall；
     - **用户知识转化与去冲突**：把用户说明与实测结论通过 `upsert_project_knowledge` 结构化落盘，严格标注 `verification`（`verified_user` / `verified_doc` / `verified_probe` / `hypothesis`）与 `evidence`，并用 `supersedes` 清理已被证伪的旧假设。
2. **高自由度快出可迭代样本 ≠ 把假设当成品**：
   - 不设僵化审批门禁卡死效率：允许先依据已有实机采样与合理经验快速产出可运行的 v1 迭代样本让用户尽早体验纠偏；
   - 但每次交付或阶段总结**必须做诚实成熟度披露**：明确区分已证实部分与 `heuristic` 启发式假设，汇报 `meo.rt.createController` 的 `ruleEfficacy` / `maturity`（暴露低效/空转规则），客观评估真实可行性边界并给出最有价值的 2~3 条待补充信息或优化方向。
3. **以真实基线衡量实用度，绝不唯帧率/“不报错”自嗨**：
   - 能跑通、帧率高、不报错不代表好用；涉及复杂实时任务或存在参考对象（目标应用自带自动模式、真人操作、上一版本）时，必须先用 `save_baseline_benchmark` 固化基线，后续每次迭代用 `compare_run_with_baseline` 做客观量化 A/B 对比（通关/完成耗时、成功率、容错与规则有效率）。
4. **多模态与多轨并行优先**：
   - 高动态场景优先审视音画融合（`meo.audio.*` + `fusions`）、光标/PointerLock 态（`cursor_state`）与局部时序差分（`roi_diff`），并用多轨并行调度（`track: "action" | "movement" | "camera"`）避免单轨互相阻塞或 `onTick` 同步停顿。
5. **Fail-Loud 零静默与分层隔离看图验收铁律**：
   - **引擎侧 Fail-Loud**：所有引擎原语、传感器、探针与录帧器遇到拼错配置键（如 `probes[].fn`）、0 帧录制、坐标空间错位或 `fast_screen` 目标窗口失焦/被遮挡，必须在第 1 秒或校验期显式报错/暂停，**严禁静默跳过继续空跑**。
   - **流侧分层隔离验收**：外层 2D 导航/进本/开怪/退场底座流**必须脱离复杂上层逻辑单独实拍验收 3/3 稳固**，且必须优先用像素/色比锚点与窄区域 OCR 分流，**严禁使用无脑 `else { 狂按 ESC }`**。
   - **实机必看图与 15 秒快止损**：实机测试严禁只轮询纯文本日志盲跑——必须借助 `watch_run(include_screenshot=true)` 或阶段留证截图亲眼核验画面；发现 15~20 秒内未进入预期画面或规则零触发必须立刻止损排查，禁止盲等 180 秒超时。

---

## 五、防方向跑偏、内核复用与「随时提炼项目指导」铁律（Anti-Drift & Continual Distillation）

1. **最优解先于微调（Strategy Before Micro-Tuning）**：动手前必须先审视目标应用的原生辅助机制（如 GPS 实线/虚线导航、传送点、倍速、批量操作、扩展入口）与全局最优上限；严禁在次优路径上死磕打补丁。
2. **复用并沉淀既有成熟内核，严禁另起炉灶（Consolidate, Never Reinvent）**：引擎内已实机验证稳固的核心能力（如 `RouteFollower` 的 10Hz PD 转向、`turnOnlyAngleDeg` 停走对准、视觉+速度朝向融合、打滑检测），在新场景复用受阻时**必须抽离为通用共享内核**，禁止在新模块里重写一套降级版控制循环重踩旧坑。
3. **离线真图量化门禁 + 3D 闭环物理底线**：
   - 凡新增视觉/360° 朝向/状态锚点算法，**必须先用真实客户区正负样本截图跑离线量化脚本达标（如朝向误差 `< 5°`、误报率 `0%`）后再上实机**；
   - 严禁依赖“必须先盲跑才能测朝向”的纯里程计做窄路贴线导航，严禁在大偏角时按死前进键斜冲护栏，严禁篡改实线/虚线物理语义。
   - **3D 导航先分清控制量与观测量（GAP-79）**：第三人称小地图箭头往往是身体朝向而非镜头，必须先用 30 秒因果探针（静止转镜头看箭头是否变化 + 行走中 ±300px 转向收敛曲线）确定 `headingModel` 与实测 `pxPerDeg`，严禁凭猜测写死灵敏度或用像素硬上限掩盖角度失真。
4. **单点修复 + 毫秒级自重载闭环（`reload_engine`）**：严禁堆积一批未实测改动等用户手工重启；修改 `src/engine/*` 或 `src/shared/*` 必须立即调用 `reload_engine`（~30ms 原地热重载、零 UAC），修改 `src/backend/*` 用 `reload_engine(full_restart=true)` 无感继承提权重启，坚持单点修改、即时看图验证。
5. **随时提炼项目指导（Continual Playbook Distillation）**：每当出现用户纠偏、方向性反思、隐蔽根因定位或引擎内核复用教训，**必须当场提炼并分层固化**（应用机制入 `project.knowledge`、引擎缺口入 `docs/ENGINE_GAPS.md`、工程反模式入 `docs/DESIGN_PRINCIPLES.md`、高优硬红线入 `AGENTS.md`），防止后续对话与新功能开发重复踩坑。
