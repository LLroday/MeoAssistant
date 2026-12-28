# MeoAssistant 通用引擎 v1.2 能力对标升级总览与进度台账

> **文档定位**：本文件为本次通用引擎大版本升级（`feat/engine-v1.2-universal-parity`）的**单一真相源（Goal & Progress Ledger）**。每次阶段推进、上下文压缩或跨会话续跑时，必须先读取本文件核对目标、约束、已完成提交与下一步验收标准，严禁偏离或遗漏。

---

## 一、分支隔离与版本回退锚点

| 锚点 | 引用 / Commit | 用途 | 一键回退命令 |
| :--- | :--- | :--- | :--- |
| 稳定发布基线（未改动） | `main` / `v1.1.1` / `backup/v1.1.1-pre-v1.2` (`a7f7d55`) | 正式发布版本，全程保持只读隔离 | `git checkout main` |
| 升级前工作区基线 | `backup/pre-v1.2-worktree` (`06b255b`) | 封存升级前未提交的 GAP-139/140 工作区快照（不含未追踪本地 `configs/`） | `git reset --hard backup/pre-v1.2-worktree` |
| 本次开发隔离分支 | `feat/engine-v1.2-universal-parity` | 所有 GAP-141 ~ GAP-146 改动与单测提交于此分支 | 按里程碑逐提交 `git revert` 或切回上述 Tag |

**基线测试验收记录**：`06b255b` 执行 `npm test` 全部通过（**647 / 647 pass**，耗时 31.8s）。

---

## 二、总体目标与架构红线

### 核心目标
在不引入任何特定游戏硬编码的前提下，补齐妙妙助手在**高速实时感知、声明式可组合图像预处理、多触发器后台并行伴侣、大型脚本模块化、主桌面无感高帧率后台采集/静音、原生控件写入与高速网页流、多配置预设** 6 大维度的通用引擎能力，使外部任务流与第三方生态能够仅凭妙妙助手原生 SDK/蓝图达到顶尖垂直自动化工具同等级别的响应延迟（3–8ms 单拍感知 / 30–60Hz 闭环）与功能完整度。

### 不可违背的工程红线（逐阶段守门）
1. **零游戏特化污染**：`src/`、`tools/` 严禁出现具体游戏/角色/玩法硬编码，通过 `tests/architecture-purity.test.mjs`。
2. **单源同步暴露（No Dark Features）**：每新增任何 `meo.*` API、节点或扫描类型，同一提交内同步更新 `src/shared/sdk-registry.js` / `sdk-methods.js`、`src/shared/validation.js`、`src/shared/scan-contract.js`、`src/backend/tools/*`、`src/backend/bundles.js`（`FEATURE_MIN_VERSIONS`）与单元测试，通过 `tests/sdk-completeness.test.mjs`。
3. **内存预算与零 LOH 抖动**：原生缓存强制「条数 + 总字节」双上限，瞬态帧零泄漏，通过 `tests/memory-lifecycle.test.mjs` 与 `tests/vision-frame-ownership.test.mjs`。
4. **协作中止透传**：所有引擎 `catch` 必须 `if (isStopError(e)) throw e;`，轮询休眠走 `sdkSleep(sdk, sec)`，严禁裸 `setTimeout`。
5. **每里程碑原子提交与全量回归**：每完成一个 GAP 里程碑，重编涉及的原生二进制（`build:visionpro` / `build:helper` / `build:ui` / `build:mcp`），先跑定向单测再跑全量 `npm test`，更新本文件状态后再创建干净提交。

---

## 三、总进度看板（GAP-141 ~ GAP-146）

| 里程碑 | GAP 编号 | 通用能力名称 | 核心交付范围 | 状态 | 提交哈希 | 测试验证 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| M0 | — | 分支隔离、回退锚点与进度台账 | `backup/v1.1.1-pre-v1.2`、`backup/pre-v1.2-worktree`、`feat/engine-v1.2-universal-parity`、本台账 + `ENGINE_GAPS.md` 登记 | ✅ 已完成 | `06b255b` + 文档提交 | 基线 647/647 pass |
| M1 | **GAP-141** | 声明式可组合视觉预处理管线与单次 IPC 批量多模板匹配 | `VisionPro` 新增 `VisionPipeline.cs`（`ring_mask`/`rgb_range`/`hsv_range`/`grayscale`/`threshold`/`adaptive_threshold`/`canny`/`morphology`/`invert` 算子链 + `mask_ratio`/`color_rects`/`profile_1d`/`match_template`/`match_best_template`/`ocr` 输出头）+ 字节预算批量模板池；`vision-backend.js` + `sandbox.js` 暴露 `meo.vision.runPipeline` / `meo.vision.matchTemplates` | ✅ 已完成 | `bed29fe` | 29/29 定向+守门测试 pass |
| M2 | **GAP-142** | MeoScript 受控模块化加载器（`meo.require`） | `script-worker.js` / `script-host.js` / `sandbox.js` 支持项目级沙箱只读模块加载（`scripts/` 相对路径、防目录穿越、循环引用防护、实例内缓存）；`bundles.js` 支持随 `.meobundle.json` 传递依赖自动打包/导入；`validation.js` + `sdk-methods.js` 同步暴露 | ✅ 已完成 | `67af4c2` | 16/16 定向+守门测试 pass |
| M3 | **GAP-143** | 常驻哨兵并行触发器组（Sentinel Parallel Trigger Group） | `src/engine/sentinel.js` + `tools/winhelper/TemporalCursorOps.cs`（`last_input_info` 自注入过滤）：单窗口共享采帧总线、优先级输入租约仲裁、人工输入让权守卫、独立触发器热开关与 Worker 实时变量推送；暴露 `meo.rt.runSentinelGroup` + `meo.lastInputAgeMs` + `POST /api/runs/:id/sentinel-toggle` | ✅ 已完成 | `904efef` | 13/13 定向+守门测试 pass |
| M4 | **GAP-144** | 主桌面原生 WGC 遮挡高帧率采集与 WASAPI 目标进程静音 | `tools/winhelper/WgcCapture.cs` 纯 COM WinRT WGC 窗口捕获通道（`captureMode: "wgc"` / `"wgc_hdr"` + `scan` 原生接入 + `trim_memory` 释放）+ `ProcessMute.cs` WASAPI `ISimpleAudioVolume` 进程静音与急停/退出自动恢复；暴露 `meo.audio.setProcessMute` 与 `getProcessMute` | ✅ 已完成 | `d13e5c9` | 18/18 实机 WGC+静音+内存测试 pass |
| M5 | **GAP-145** | 原生 UIAutomation 控件写入动作与高帧率 CDP Screencast 流 | 扩展 `src/backend/ui-automation.js` + `ui-automation-action.ps1` 支持通用控件交互动作（`invoke`/`select_item`/`set_value`/`list_items`，覆盖现代 WPF/UIA Pattern 与传统 Win32/WinForms 控件 + `#32770` 子对话框）并暴露 `meo.ui.controlAction`；升级 `src/engine/cdp.js` + `cdp-host.js` + `executor.js` + `scan-utils.js` 支持 `Page.startScreencast` 实时帧流缓冲与退出自动停止 | ✅ 已完成 | `8da6a0c` | 12/12 实机 Win32+WPF+CDP测试 pass |
| M6 | **GAP-146** | 声明式选项缩略图、AutoTask 多配置预设（Profile）与全量收尾验真 | `src/shared/options.js` + `Select.jsx` + `OptionForm.jsx` 支持选项与列表项 `asset` 缩略图安全预览及资源包自动采集；`src/backend/auto-tasks.js` + `auto-task-contract.js` + `routes/auto-tasks.js` + `AutoTaskEditor.jsx` 支持任务级多配置预设 `profiles[]` / `active_profile` 一键切换与定向运行；升版 `1.2.0` + `CHANGELOG.md` + 全量 `build:ui` / `build:mcp` / `npm test` / `dist:verify` | ✅ 已完成 | `6ab8362` + 暗功能清零提交 | 全量 **671/671 pass** + `dist:verify` PASSED |

---

## 四、各里程碑详细验收标准（Definition of Done）

### M1 · GAP-141（声明式视觉预处理管线 + 批量多模板匹配）
- **原生层（`tools/visionpro/VisionPipeline.cs`）**：
  - 独立 partial 类文件（不膨胀 `Program.cs`），严格 `using` 释放中间 `Mat`，保持零 LOH 泄漏；
  - 模板缓存维持字节上限（放宽小图标条数上限如 `256`，总字节上限维持 `64MB` 严格受控）；
  - `vision_pipeline` 支持可配置 `ops` 预处理链（`rgb_range` / `hsv_range` / `ring_mask` / `grayscale` / `threshold` / `adaptive_threshold` / `canny` / `morphology` / `invert` / `blur`）与 6 类输出头（`mask_ratio` / `color_rects` / `profile_1d` / `match_template` / `match_best_template` / `ocr`）；
  - `match_templates` 单次 RPC 对单帧 ROI 匹配 N 个模板（支持各自 mask / 共享 preprocess 管线），返回按分数降序的 `best` + `matches[]` + `elapsedMs`。
- **引擎与公开契约**：
  - 暴露 `meo.vision.runPipeline(spec, opts)` 与 `meo.vision.matchTemplates(templates, opts)`，自动经 `coord-space` 完成虚拟坐标双向换算与 SHM 零拷贝传帧 + `finally` 释放帧租约；
  - 同步更新 `sdk-registry.js` / `sdk-methods.js` / `validation.js` / `bundles.js`；
  - 离线真图/合成图单测覆盖：圆环掩膜色比、暗底文字提纯 OCR、彩色矩形块检测、一维投影周期峰值计数、单次批量 20+ 模板 Top-1 识别（耗时断言）与非法参数 Fail-Loud 校验。

### M2 · GAP-142（MeoScript 受控模块化加载器 `meo.require`）
- `meo.require(modulePath)` 在隔离 Worker 内以同步语义解析、编译并缓存当前项目/用户数据 `scripts/` 下的 `.js` / `.json` 模块（支持 CommonJS `module.exports` / `exports`）；
- 严格安全边界：拒绝 `..` 路径逃逸、拒绝绝对路径、禁止加载 Node 内置模块、循环依赖自动检测返回已导出对象或清晰报错、单次运行内按模块路径缓存且运行结束后随 Worker 销毁无状态泄漏；
- `.meobundle.json` 导出自动扫描流程中 `meo.require(...)` 引用的本地模块一并打包，导入时安全还原。

### M3 · GAP-143（常驻哨兵并行触发器组）
- `src/engine/sentinel.js` 提供纯通用多触发器协调内核：单共享采帧总线（支持 `fast_screen` / `wgc` / `auto`）→ 只读条件并发评估 → 按 `priority` 抢占唯一输入租约（高优抢占时自动取消低优并释放键鼠）→ 基于 Win32 `GetLastInputInfo` 的可选人工输入让权窗口（`humanYieldMs`）→ 每个触发器支持运行时热切换 `enabled` 并产出命中/耗时/让权遥测；
- 暴露 `meo.rt.runSentinelGroup(config)` 与后端可独立启停的 Sentinel 服务/REST API，全程遵循 `isStopError` 与 `sdkSleep`。

### M4 · GAP-144（原生 WGC 窗口捕获与 WASAPI 目标进程静音）
- `tools/winhelper/WgcCapture.cs`：纯 COM WinRT `Windows.Graphics.Capture`（无外部 NuGet 依赖，自动按 HWND 创建单帧池，支持被其他窗口遮挡的 DX11/DX12/浏览器窗口高速抓帧与 HDR 映射，自动空闲释放与 `trim_memory` 回收，Win10 1903 以下优雅降级报错不崩溃）；
- `tools/winhelper/AudioCapture.cs`：扩展 WASAPI `IAudioSessionManager2` + `ISimpleAudioVolume` 按 PID 设置/读取进程静音状态，登记于运行清理钩子确保任务结束/急停/报错时自动恢复原音量与静音状态；
- 暴露 `captureMode: "wgc"` 与 `meo.audio.setProcessMute(muted, opts)` / `meo.audio.getProcessMute(opts)`。

### M5 · GAP-145（原生 UIA 控件写入与高帧率 CDP Screencast 流）
- `src/backend/ui-automation.js` + `src/backend/ui-automation-action.ps1`：支持 `invoke` / `select_item` / `set_value` / `list_items`（优先 UIA Pattern，兼容标准 Win32 `ComboBox` `CB_SETCURSEL` + `CBN_SELCHANGE`），严格校验窗口句柄/PID/权限与截断边界，暴露 `meo.ui.controlAction`、蓝图节点 `vision.ui_control_action` 与 MCP 工具；
- `src/engine/cdp.js`：支持 `Page.startScreencast` 持续缓冲最新帧（`captureMode: "screencast"`，将网页采样从 ~8Hz 提升至 30–60Hz）+ 可选 PointerLock 模式配置，关闭/中止时必调 `Page.stopScreencast` 清理。

### M6 · GAP-146（选项缩略图、AutoTask 多配置 Profile 与全量收尾）
- `options.js` + `OptionForm.jsx` 支持选项与 `choices` 携带 `asset` 缩略图安全预览；
- `auto-tasks.js` 支持任务级命名预设 `profiles[]` + `active_profile`（每个 Profile 可保存整套步骤开关与参数覆写，支持一键切换或按指定 `profile` 运行，100% 向下兼容无 Profile 旧任务）；
- 全量重编 `npm run build:all`，验证 `npm test` 与 `npm run dist:verify` 100% 绿灯，同步更新 `docs/dev/ENGINE_GAPS.md`、`CHANGELOG.md` 与本台账。

---

## 五、变更日志（随里程碑实时追加）

- **2026-12-29 · M0 完成**：创建回退锚点 `backup/v1.1.1-pre-v1.2`（`a7f7d55`）与 `backup/pre-v1.2-worktree`（`06b255b`），切出隔离分支 `feat/engine-v1.2-universal-parity`，基线 `npm test` 647/647 全绿，建立本进度台账与 `ENGINE_GAPS.md` 登记。
- **2026-12-29 · M1（GAP-141）完成**：新增 `tools/visionpro/VisionPipeline.cs`（12 算子预处理链 + 6 输出头 + 字节预算批量模板池）与 `src/shared/vision-pipeline-contract.js`，重编 `MeoVisionPro` 并贯通 `vision-backend.js` / `perception-host.js` / `coord-space.js` / `sandbox.js` / `sdk-methods.js` / `bundles.js`，通过 `tests/vision-pipeline.test.mjs` 及 5 项核心守门套件（29/29 全绿）。
- **2026-12-29 · M2（GAP-142）完成**：新增 `src/shared/script-module-contract.js` 与 `src/engine/script-modules.js`，在隔离 Worker 沙箱接入 `meo.require`（`.js`/`.json` CommonJS、嵌套相对路径、循环依赖安全、运行内缓存、防路径逃逸），并在 `bundles.js` 实现传递依赖自动打包及 `min_engine_version: 1.2.0`，通过 `tests/script-modules.test.mjs` 及守门套件（16/16 全绿）。
- **2026-12-29 · M3（GAP-143）完成**：新增 `src/engine/sentinel.js`（单帧广播总线、批扫、场景 `frame.memo`、优先级输入租约抢占、人工输入让权、热开关）与 `winhelper` `last_input_info`（过滤引擎自注入键鼠），打通 Worker 实时热推送与 `POST /api/runs/:id/sentinel-toggle`，重编 `winhelper.exe`，通过 `tests/sentinel-group.test.mjs` 及守门套件（13/13 全绿）。
- **2026-12-29 · M4（GAP-144）完成**：新增 `tools/winhelper/WgcCapture.cs`（纯 COM/WinRT WGC 窗口捕获、DWM 客户区裁切、原生 `Scan()` 接入与 `trim_memory` 释放）与 `tools/winhelper/ProcessMute.cs`（WASAPI 进程静音 + `RunRuntime` 急停自动恢复钩子），暴露 `meo.audio.setProcessMute` / `getProcessMute`，重编 `winhelper.exe`，实机 WGC+静音+内存测试 18/18 全绿（`tests/wgc-and-mute.test.mjs`）。
- **2026-12-29 · M5（GAP-145）完成（`8da6a0c`）**：新增 `src/backend/ui-automation-action.ps1` 与 `performUiControlAction`（双轨支持现代 UIA `Invoke/Value/ExpandCollapse/SelectionItem` Pattern 与传统 Win32/WinForms `CB_SETCURSEL+CBN_SELCHANGE`/`WM_SETTEXT`/`BM_CLICK` + `#32770` 对话框），暴露 `meo.ui.controlAction`；升级 `src/engine/cdp.js` / `cdp-host.js` / `executor.js` / `scan-utils.js` 支持 `Page.startScreencast` 实时帧流与退出自动停止；同步更新节点/SDK/Schema 的 `wgc`/`wgc_hdr`/`screencast` 枚举；实机 Win32/WinForms + WPF UIA + CDP Screencast 测试全绿（`tests/uia-action-and-cdp-stream.test.mjs`）。
- **2026-12-29 · M6（GAP-146）完成（`6ab8362`）**：在 `options.js` / `Select.jsx` / `OptionForm.jsx` / `bundles.js` 落地选项与候选项 `asset` 安全缩略图预览与打包采集；在 `auto-tasks.js` / `auto-task-contract.js` / `auto-task-plan.js` / `routes/auto-tasks.js` / `AutoTaskEditor.jsx` 落地 AutoTask 多配置预设 `profiles[]` + `active_profile`；升级版本号至 `1.2.0` 并更新 `CHANGELOG.md`。
- **2026-12-29 · 暗功能专项审计与 6 项全量清零**：将 6 个复杂新 SDK 升级为完整字段级 `SDK_CATALOG` 文档并新增 `v1_2_universal_parity` 引擎指南与 2 套官方配方（`vision_pipeline_and_batch_match` / `sentinel_companion_group`）；在 `validation.js` 补齐 GAP-141/143/145 与 `capture_mode` 静态防错纠偏；新增蓝图节点 `vision.ui_control_action` 与 `ui_control_action` / `toggle_sentinel_trigger` / `set_auto_task_profile` 三个 MCP 工具及内置 Agent 权限分级；在 `FlowInspector` / `SettingsModal` 暴露 `fast_screen` / `wgc` / `wgc_hdr` / `screencast`；修复 `OptionSchemaEditor` 保留并可编辑 `asset` 缩略图；在 `Dashboard` 接入运行期哨兵触发器实时开关条并在 `AutoTaskEditor` 补齐预设新建/删除；重编 UI 与 MCP，通过全量 **671/671** 单测（含 `tests/v12-no-dark-features.test.mjs`）与 `npm run dist:verify`。
