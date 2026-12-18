# 开源致谢与设计借鉴清单 (Acknowledgments & Design Attribution)

妙妙助手（Meo Assistant）以 **AGPL-3.0** 协议开源。在构建引擎与「内置妙妙 Agent 独立工作台」的过程中，我们深入调研并学习了多个优秀开源项目的架构与产品设计；对于**数据资产直接复用**与**架构思想净室自研**，下方均逐项清晰区分与标注，并保留上游版权与 NOTICE 声明，供后续项目致谢名单与开源合规审计使用。

---

## 一、直接复用的开源数据目录（保留上游 Apache-2.0 NOTICE）

| 开源项目 | 仓库地址 | 开源协议 | 复用范围与落地路径 |
|---|---|---|---|
| **Cindy** (`Copyright 2026 XD Inc.`) | [makecindy/cindy](https://github.com/makecindy/cindy) | Apache-2.0 | **直接复用其持续更新的模型供应商预设目录与模型能力注册表数据**：<br>1. `src/shared/cindy-catalog/providers.json` — 直接引用上游 `packages/model-providers/catalog/providers.json`（43 家主流云厂商、国内直连 Coding/Token Plan 与本地引擎预设）；<br>2. `src/shared/cindy-catalog/model-index.json` — 由上游 `packages/model-providers/catalog/model-registry.json` 提取生成的轻量运行时能力索引（模型名称、上下文窗口、视觉识图、深度思考与档位元数据）；<br>3. `src/shared/cindy-catalog/CINDY_NOTICE.txt` — 完整保留上游 Apache-2.0 `NOTICE` 文件；<br>4. 支持用户在 UI 一键触发「同步最新模型目录」（`POST /api/ai/catalog/sync`）直接拉取 Cindy 上游最新目录并缓存在本地 `data/cindy-catalog/`。<br>⚠️ **代码边界说明**：Agent 独立窗口、供应商多模型管理组件（`ProvidersManager.jsx`）、对话工作台（`AgentWorkspace.jsx`）及后端流式执行器均为基于妙妙助手架构的**净室原生实现**，未拷贝 Cindy 的 TypeScript/Electron 业务源码。 |

---

## 二、内置 Agent 架构与交互设计借鉴（净室原生实现，零代码直接拷贝）

> **实现声明**：以下项目均为**架构思想与交互模式参考**，我们在 MeoAssistant 的轻量 CommonJS + Electron + React 架构内以零新增外部 LLM 框架依赖的方式独立重写实现，并针对多厂商协议边界（如 OpenAI `role: "tool"` 禁传图片导致的 400 错配、Gemini `thoughtSignature` 与 Schema 清洗、Anthropic 空文本块与 3 断点缓存、中断续聊残缺 `tool_calls` 补齐、GUI 高频截图滑动淘汰等）做了逐项审查与单测覆盖。

| 开源项目 | 仓库地址 | 开源协议 | 是否直接复用源码 | 借鉴的核心设计思想与在妙妙助手中的对应落地 |
|---|---|---|---|---|
| **Cindy** | [makecindy/cindy](https://github.com/makecindy/cindy) | Apache-2.0 | **仅复用模型目录 JSON 数据**（见上节），UI 与后端运行时为净室自研 | 1. **独立 Agent 工作室窗口 + 现代多模型供应商管理体验**（左侧分时间会话栏 + 中央宽敞对话流 + 浮动圆角输入框 + 内联分组模型选择器 + Master-Detail 单供应商多模型开关与能力标签页）；<br>2. **双轨统一工作台产品形态（Multi-Harness Continuity）**：内置自配 API Agent 与外置本机编程 Agent（MCP）共享同一套项目知识库、界面路由图、素材袋与任务流资产。<br>对应文件：`src/backend/provider-catalog.js`、`src/ui/components/ai/ProvidersManager.jsx`、`src/ui/components/ai/AgentWorkspace.jsx`、`src/electron/main.js` |
| **DeepSeek Harness (`dsh`)** | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | MIT | **否**（未引入 Cordis 框架或源码） | 1. **Append-Only JSONL 事件溯源会话日志**（支持重启恢复、轨迹审计与会话分叉 Fork）；<br>2. **Folding & Shadowing 非破坏性上下文压缩**（旧轮次摘要遮蔽进入模型视野，磁盘完整保留原始记录）；<br>3. 纯文本模型视觉降级引导策略。<br>对应文件：`src/backend/agent-sessions.js`、`src/backend/llm.js` |
| **OpenCode** | [anomalyco/opencode](https://github.com/anomalyco/opencode) | MIT | **否**（未引入源码或 SDK） | 1. **本地常驻 Server Core + 轻前端客户端**解耦结构；<br>2. 实用化 **Session Compaction 边界策略**（按上下文阈值触发，固定保留近期约 14k Token 原文不动，支持手动一键压缩）；<br>3. 面向未来演进的「客户端开源 BYOK 免费 + 远期可选官方模型网关」分层思路。<br>对应文件：`src/backend/agent-sessions.js`、`src/backend/routes/ai.js` |
| **Pi (`pi-ai` / `pi-agent-core`)** | [earendil-works/pi](https://github.com/earendil-works/pi) | MIT | **否**（未引入 npm 包或源码） | 极简无重型元框架的嵌入式 Agent 循环理念、反向留白 `keepRecentTokens` 压缩切割点（严禁撕裂 `assistant(tool_calls)` 与 `tool_result` 配对）、`AbortSignal` 实时急停与统一多厂商流式事件模型。<br>对应文件：`src/backend/llm.js`、`src/backend/agent-sessions.js`、`src/backend/assistant.js` |
| **Cline / Roo Code** | [cline/cline](https://github.com/cline/cline)<br>[RooCodeInc/Roo-Code](https://github.com/RooCodeInc/Roo-Code) | Apache-2.0 | **否**（未引入源码） | 1. **Plan / Act 双模式硬隔离**（Plan 模式工具层硬拦截一切写入与实机操控）；<br>2. **分级工具审批门禁**（允许本次 / 本会话放行工具 / 本会话放行同类 / 拒绝）；<br>3. **每轮自动检查点与一键回滚**（直接复用妙妙助手原生任务流历史快照，无需额外维护 Shadow Git）。<br>对应文件：`src/backend/agent-tools.js`、`src/backend/assistant.js`、`src/ui/components/ai/AgentWorkspace.jsx` |
| **UI-TARS Desktop (Agent TARS)** | [bytedance/UI-TARS-desktop](https://github.com/bytedance/UI-TARS-desktop) | Apache-2.0 | **否**（未引入源码） | Electron 桌面端内嵌实时画面观察与视觉闭环反馈交互，结合妙妙自研的**视觉上下文滑动淘汰窗口**（仅保留最近 N 张原图在线，早期截图自动折叠为文本指针以防视觉 Token 爆炸）。<br>对应文件：`src/backend/agent-sessions.js`、`src/ui/components/ai/AgentWorkspace.jsx` |
| **Midscene.js** | [web-infra-dev/midscene](https://github.com/web-infra-dev/midscene) | MIT | **否**（未引入源码） | 「AI 探索与调试期使用多模态大模型，稳定后固化为确定性脚本零 Token 极速运行」的范式，以及工具轨迹中内联可点击放大的截图缩略图审核体验。<br>对应文件：`src/ui/components/ai/AgentWorkspace.jsx` |
| **Vercel AI SDK** | [vercel/ai](https://github.com/vercel/ai) | Apache-2.0 | **否**（未引入 npm 包或源码） | 统一多厂商流式增量事件、多模态工具结果（Multimodal Tool Result）以及显式 Anthropic `cache_control: { type: 'ephemeral' }` / 自动前缀 Prompt Caching 约定。<br>对应文件：`src/backend/llm.js` |

---

## 三、直接引入的第三方开源依赖（Runtime & Build Dependencies）

以下组件通过标准包管理器或二进制构建直接集成于妙妙助手中，均遵守其对应开源协议：

| 依赖项目 | 用途 | 开源协议 |
|---|---|---|
| **Electron** & **electron-updater** | 跨平台桌面窗口、托盘与差量更新 | MIT |
| **React** & **Vite** | 桌面端前端 UI 渲染与构建 | MIT |
| **@xyflow/react** | 任务流蓝图画布与界面路由图可视化编辑器 | MIT |
| **lucide-react** | 界面矢量图标集 | ISC |
| **acorn** | MeoScript / 实时控制脚本 AST 静态语法与陷阱校验 | MIT |
| **ws** | 本地前后端实时事件推送 WebSocket 服务 | MIT |
| **OpenCV** / **ONNX Runtime** / **RapidOCR (PP-OCRv4/v5)** | 原生 Tier 1 高速模板匹配、特征点定位与离线高精度 OCR | Apache-2.0 / MIT |
