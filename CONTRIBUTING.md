# 参与贡献（Contributing to MeoAssistant）

感谢你关注 **妙妙助手（MeoAssistant）**！本项目采用 **AGPL-3.0** 协议开源共创，欢迎所有开发者与玩家一起完善引擎能力、UI 体验、MCP 生态与通用任务流模板。

## 先分清两类文档

- **普通用户 / 任务流创作者**：请直接阅读 [用户手册（docs/MANUAL.md）](./docs/MANUAL.md) 与根目录 [README.md](./README.md)，无需改动引擎源码。
- **引擎开发者 / 贡献者**：动手修改 `src/` 或 `tools/` 前，请先阅读：
  - [docs/dev/ARCHITECTURE.md](./docs/dev/ARCHITECTURE.md)（通用引擎架构宪法与五问门禁）
  - [docs/dev/DESIGN_PRINCIPLES.md](./docs/dev/DESIGN_PRINCIPLES.md)（工程设计原则与反模式手册）
  - [docs/dev/ENGINE_GAPS.md](./docs/dev/ENGINE_GAPS.md)（通用引擎演进缺口池）

## 欢迎的贡献方向

- **通用引擎能力与节点**：更稳健的视觉识别、后台输入通道、通用控制原语、表达式与节点编辑器体验提升。
- **跨分辨率 / 多系统兼容修复**：DPI 缩放、多显示器、Windows 10/11 差异与 Bug 修复。
- **MCP 与 AI 协作生态**：适配更多桌面/CLI AI 客户端、优化工具 Schema 与文档。
- **UI 交互、文档与示例任务流**：界面易用性改进、使用教程、通用示例流程。

> **架构红线**：`src/` 与 `tools/` 必须保持**完全通用的自动化引擎定位**，不接收任何硬编码特定游戏名称、特定游戏专有 UI 坐标或单一游戏私密逻辑的 PR（由 `tests/architecture-purity.test.mjs` 自动校验）。

## 本地开发环境搭建

### 1. 环境要求
- Windows 10 / 11 (x64)
- Node.js 20+（推荐 22 LTS）
- 若需编译 `tools/visionpro`：.NET 8.0 SDK（仅修改前端/JS 引擎且已有 `native/` 产物时无需安装 .NET 8）

### 2. 安装与启动
```powershell
npm install
npm run build:all   # 首次拉取编译原生助手、自包含 VisionPro、独立 MCP 与 UI
npm run dev         # 启动 Vite HMR + Electron 桌面端热重载开发模式
```
> 习惯双击批处理的 Windows 开发者，快捷脚本统一收纳在 `scripts/win/` 目录中（`dev.bat`、`start.bat`、`start-admin.bat`、`build-helper.bat` 等）。

### 3. 提交 PR 前请自检
```powershell
npm test            # 运行完整自动化测试套件（含架构纯净度检查）
npm run dist:verify # 校验打包前置产物完整性
```

## 开源协议与许可
提交至本仓库的所有代码均按根目录 [LICENSE](./LICENSE)（GNU AGPL v3.0）发布。
