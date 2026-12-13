# 妙妙助手（Meo Assistant）v2

**全游戏可用的可视化自定义自动化引擎 · 分层任务库 · 策略配置项 · 高速战斗反应器 · AI 一键构建与运行监督**

妙妙助手（Meo Assistant）是一个独立运行的 Windows Electron 桌面端游戏自动化引擎。它面向全游戏场景设计：既支持直接向内置 AI 描述任意游戏需求并一键生成完整蓝图任务流，也支持资深用户通过节点画布、安全表达式、策略配置项与 30–120Hz 高速反应器精雕细琢复杂自动化逻辑；运行期间更可由 AI 监督看门狗实时介入诊断并自动修复。

---

## 快速启动

### 1. 开发模式（推荐，支持全栈实时热更新）

双击根目录 **`dev.bat`**，或在终端运行：

```bat
npm run dev
```

`dev.bat` 会自动启动 **Vite HMR 开发服务器 + Electron 桌面窗口 + 实时文件监听**：
- **修改前端（`src/ui/**`）**：Vite React Fast Refresh **秒级热更新**，窗口不重启、状态不丢失。
- **修改后端 / 引擎 / 主进程（`src/electron/**`、`src/backend/**`、`src/shared/**`、`src/engine/**`、`native/*.ps1`）**：自动防抖并优雅热重启 Electron 桌面端，Vite 保持运行。
- **修改原生 C# 助手（`tools/winhelper/Program.cs`）**：自动先停止桌面端释放 `winhelper.exe` 文件锁，调用 `.NET csc.exe` 重新编译 `native/winhelper.exe`，随后自动重启桌面端。

### 2. 日常使用模式

双击根目录 **`start.bat`**，或运行：

```bat
npm start
```

若尚未构建前端，会自动执行 `npm run build` 后启动桌面端窗口。

---

## v2 核心能力

- **项目 / 文件夹三级任务库**：按游戏或应用创建独立项目（内置不可删除的「全局通用 `global`」与「工具箱 `tools`」），支持多级文件夹与「主任务流 / 子流程 / 工具」分类；任务流修改自动留存历史版本快照（单流最多 30 份），随时一键回滚。
- **三层数据模型（运行策略 / 流程参数 / 状态变量）与安全表达式引擎**：
  - **运行策略 (`options` / `=opt.key`)**：面向每次启动前需确认或高频切换的关键决策（如三抽/两抽策略、本地客户端/云游戏分支、执行次数）与 `option_presets` 策略预设，在运行台主任务流卡片**直接醒目展示**。
  - **流程参数 (`params` / `=param.key`)**：面向节点解耦与低频维护的环境/校准常量（窗口标题、启动命令、OCR 关键词、识别区域、坐标点、相似度阈值、超时秒数及通用子流程入参），运行台默认收纳为单行折叠入口，按需展开调整。
  - **状态变量 (`variables` / `=vars.name`)**：运行期由节点动态读写的计数器与布尔状态标记。
  - 节点属性、目标窗口标题支持无 `eval` 的 `=表达式` 与 `{opt.key}`/`{param.key}`/`{= expr}` 模板插值；子流程调用可同时覆写子流程的运行策略与流程参数；蓝图检查器支持一键互转并自动重写引用。
- **高频性能与高速战斗反应器（`control.reactor`）**：原生 C# `winhelper.exe` 支持 BGRA 帧缓存、模板 Key LRU 缓存、`BitBlt` 低延迟截图、单次批量 `scan` 多条件检测与 `bench` 基准测试；`control.reactor` 支持 1–120Hz 实时反应循环（像素/色比/模板/表达式规则、优先级、冷却、独占、自动释放长按按键）；同时提供 `vision.multi_check` 同帧多条件节点与流程级中断监视器 `watchers`。
- **AI 一键构建与运行监督审查**：
  - 内置 AI 架构师提供 `build_flow`（一次性建图 + 自动分层布局）与 `apply_ops`（原子批量修改 + 快照回滚）及「AI 生成任务流向导」。
  - 内置 AI 运行监督（`supervisor`）支持卡死、关键变量无进展、异常爆发、定时巡检、失败自动触发及流程内 `ai.request_review` 节点，提供「仅观察 / 仅建议 / 自动修复」三种模式。
- **双模式明亮 / 暗色工作台**：首次启动默认清爽 **明亮主题**（可一键切换暗色），提供面向日常使用的 **运行台（Dashboard）** 与面向编排的 **蓝图/代码编辑器（Editor）**，支持拖拽任务库子流程直接生成调用节点、节点 `ƒx` 表达式角标与实时耗时统计、底部日志/执行轨迹/性能/变量四合一面板。
- **UE 风格「蓝图 + 代码」双引擎与自定义节点**：内置受控 `node:vm` 沙箱与 `meo.*` 全套自动化 SDK；支持蓝图内嵌 **JS 代码块 (`code.script`)** / **JS 数据计算 (`code.expr_node`)**、在节点库直接编写持久化 **可复用自定义节点 (`custom.*`)**、以 **MeoScript 代码模式 (`mode: 'script'`)** 直接编写完整任务流（与蓝图子流程双向互调），以及 **FlowBuilder DSL** 蓝图代码双向导出与编译。
- **后台无感运行、遮挡点击穿透与多任务流并行**：
  - **三类输入通道按需取用**（流程级 `settings.input_mode`、节点级 `inputMode` 与运行台单次覆写）：
    1. **后台窗口消息 (`background_msg`)**：免置顶、不移动真实鼠标、自动定位最深子渲染句柄投递 Win32 消息并走纯后台 `PrintWindow` 截图，**100% 穿透上方遮挡窗口**，支持内置「目标窗口后台兼容性一键实测」。
    2. **浏览器/云游戏后台 (`cdp`)**：直连 Chrome/Edge 调试端口（`--remote-debugging-port=9222`），通过 CDP 注入原生可信键鼠事件与后台帧捕获（无缝导入 C# 视觉引擎），网页/云游戏 100% 零干扰后台与多标签并行。
    3. **前台物理键鼠 + 智能防遮挡保护 (`foreground`)**：面向锁死 RawInput/DirectInput 的 3D 端游，点击/拖拽前自动通过 `WindowFromPoint` 检测意外遮挡，支持 **遮挡自动穿透投递 (`penetrate_msg`)**、**瞬时置顶穿透 (`topmost_raise`)** 或 **安全拦截 (`skip_error`)**，绝不误点上方聊天/系统窗口。
  - **多任务流并行互不干扰**：引擎解除单任务限制，采用「按目标窗口/CDP 页面互斥 + 前台物理锁」分级隔离，多个不同窗口的后台任务流（或 1 个前台 + N 个后台）可同时并行运行，运行台、顶栏、底栏日志筛选与 AI 监督看门狗均全面支持多任务并发。
- **OS 级全局紧急控制快捷键与可自定义拟人化防检测输入**：
  - 原生 `winhelper.exe` 内置 OS 级全局热键监听（默认 `F9` 暂停/继续、`F10` 停止当前任务、`Ctrl+F10` 紧急停止全部并行任务），即便游戏窗口在前台且高频键鼠占用界面，也能一键立即中止输入轨迹与任务流，并可在 **设置 → 快捷键与拟人** 中自定义录制。
  - 内置可自定义的 **拟人化输入防检测引擎**（`off / light / medium / heavy / custom` 预设 + 单流程覆写 + 单节点 `jitterPx` 精准放行）：支持截断高斯落点随机偏移、按住时长/间隔时间波动、操作前反应延时、三次贝塞尔曲线轨迹与后台 hover 逼近步。
- **独立 MCP 服务**：内置 `bin/mcp-server.js`（stdio）与 `POST /api/tools/execute`，可在 **设置 → 外部接入 / MCP** 一键复制配置。

---

## 目录结构

```text
MeoAssistant/
├─ src/
│  ├─ electron/        Electron 主进程与 preload
│  ├─ backend/
│  │  ├─ http/         轻量路由器与 HTTP 工具
│  │  ├─ routes/       REST 路由模块 (system/library/flows/runs/assets/config/ai/tools/reviews)
│  │  ├─ tools/        AI / MCP 工具 Schema 与执行器 (含 build_flow / apply_ops)
│  │  ├─ projects.js   任务库项目存储 (data/projects.json)
│  │  ├─ storage.js    任务流、素材与历史版本快照存储
│  │  ├─ runner.js     执行调度、50ms 事件批处理与运行统计
│  │  ├─ supervisor.js AI 运行监督看门狗与审查引擎
│  │  └─ assistant.js  内置 AI 架构师 SSE 对话流
│  ├─ engine/
│  │  ├─ executor.js   核心执行器、表达式求值与流程级中断监视器
│  │  ├─ handlers/     按类别拆分的节点处理器 (control/input/vision/data/ai/window/system)
│  │  ├─ scan-utils.js 反应器 / 多条件 / 监视器共用 scan 规则构建与求值
│  │  ├─ winhelper.js  原生 C# 助手 IPC 桥接
│  │  └─ ocr.js        Windows 本地 OCR 桥接
│  ├─ shared/
│  │  ├─ nodes/        按类别拆分的节点目录元数据
│  │  ├─ expr.js       无 eval 的安全递归下降表达式引擎
│  │  ├─ options.js    配置项合并与类型强转
│  │  ├─ layout.js     分层 BFS 自动布局算法
│  │  ├─ flow.js       任务流模型与 v2 规范化
│  │  └─ validation.js 静态校验（连线、配置项、表达式语法）
│  └─ ui/
│     ├─ state/        React 状态 Hooks (useLibrary / useFlowEditor / useRunEvents)
│     └─ components/   分组组件 (layout/library/run/editor/inspector/ai/settings/common)
├─ native/             winhelper.exe 与 Windows OCR PowerShell 脚本
├─ tools/winhelper/    C# Win32 原生助手源码 (Program.cs)
├─ bin/mcp-server.js   独立 stdio MCP 服务器
├─ scripts/            dev.mjs / start.mjs / build-helper.mjs / migrate-library.mjs
├─ data/               本机项目 (projects.json)、任务流 (flows/)、历史 (history/)、审查 (reviews/)、素材 (assets/)
├─ docs/               使用手册 (MANUAL.md) 与设计规范 (DESIGN_PRINCIPLES.md)
└─ tests/              自动化单元与集成测试
```

---

## 常用命令

```bat
npm run dev           :: 启动开发热重载模式
npm start             :: 启动生产桌面端
npm run build:all     :: 编译原生助手、自包含 VisionPro、独立 MCP 与前端 UI
npm run dist:verify   :: 校验发布产物完整性
npm run dist:win      :: 构建 Windows NSIS 安装包、.blockmap 与便携版
npm test              :: 运行全部自动化测试
```

---

## 下载安装与自动更新

- 前往 [Releases](https://github.com/LLroday/MeoAssistant/releases) 下载最新 Windows 安装包（推荐 **`Setup.exe`**，内置自包含视觉组件，支持应用内 **「设置 → 更新与关于」** 差量自动更新及自定义国内加速镜像）；亦提供免安装 **`Portable.exe`** 便携版。

## 参与共建

欢迎提交 Issue、贡献通用引擎能力/节点/UI 改进或分享任务流模板，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 开源协议与自愿赞助

- 本项目以 **[GNU AGPL-3.0](./LICENSE)** 协议完全免费开源。
- 如果妙妙系列工具（妙妙助手 / 妙妙写作等）为你节省了大量时间，欢迎点个 **Star** 或前往 [爱发电（Meooo）](https://afdian.com/a/Meooo) 自愿请作者喝杯咖啡、分摊一点日常维护与 AI Token 成本。

