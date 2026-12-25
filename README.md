# 妙妙助手（MeoAssistant）

[![Release](https://img.shields.io/github/v/release/LLroday/MeoAssistant?display_name=tag&label=下载最新版)](https://github.com/LLroday/MeoAssistant/releases)
[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078D6.svg)](https://github.com/LLroday/MeoAssistant/releases)
[![Sponsor](https://img.shields.io/badge/爱发电-自愿赞助-946ce6.svg)](https://afdian.com/a/Meooo)

**免费开源的 Windows 通用可视化桌面与游戏自动化引擎 · 蓝图/代码双引擎 · 内置 AI Agent 工作台 · 界面路由图谱 · 本地满血视觉/OCR**

妙妙助手面向所有桌面与游戏自动化场景设计：既可以在应用内**直接配置大模型 API 使用内置 Agent 独立工作台**（看图、查知识库、写脚本、盯屏排错与一键回滚），也可以通过内置 **MCP 协议** 与外部 AI 客户端（Antigravity / Cursor / Claude / Codex 等）双向协作，同时提供 UE 风格的**可视化蓝图画布**与 **MeoScript 代码模式**。

---

## 一、普通用户：下载与快速上手（无需编程环境）

> **普通用户无需克隆本仓库，也无需安装 Node.js 或 .NET！安装包已自带全套运行环境、OpenCV / DirectML 视觉引擎以及 PP-OCRv4（高速）+ PP-OCRv5（高精度）离线模型，开箱即满血。**

1. **下载安装包**  
   前往 **[GitHub Releases](https://github.com/LLroday/MeoAssistant/releases)** 下载最新版本：
   - **`MeoAssistant-x.y.z-x64-Setup.exe`**（推荐）：标准安装版，内置全部运行环境（含自包含 OpenCV / ONNX 视觉引擎），支持桌面快捷方式、系统托盘驻留、开机自启与**应用内差量自动更新**。
   - **`MeoAssistant-x.y.z-x64-Portable.exe`**：免安装绿色便携版。
2. **双击启动使用**  
   安装完成后直接从桌面或开始菜单启动 **「妙妙助手」**。
   - 如果目标游戏/软件以**管理员权限**运行导致键鼠操作不生效，可在**托盘图标右键**或 **「设置 → 更新与关于」** 中一键点击 **「以管理员身份重启」**。
3. **接入本机 AI 一键写任务流（推荐）**  
   点右上角 **「帮助 → 快速上手 → 连接外部 Agent」**，选择「复制安装请求和配置」，在支持本地 MCP 的可信 Agent 中粘贴并发送。按下一篇核对连接，再创建「第一条日志」。也可在「设置 → MCP 配置接入」单独复制 JSON。
   - 「功能指南」按操作介绍运行台、蓝图、素材、示教和自动任务。「Agent 实战」提供可复制的开发请求、脚本示例与验收步骤。
   - 提示：编写个人任务流时，在任意空白目录里打开你的 AI 客户端连接 MCP 即可，**无需下载本项目源码**。

详细功能说明请参阅 **[用户使用手册（docs/MANUAL.md）](./docs/MANUAL.md)**，版本变更记录请参阅 **[更新日志（CHANGELOG.md）](./CHANGELOG.md)**。

---

## 二、核心能力一览

- **蓝图 + 代码双引擎**：可视化节点画布与 MeoScript 代码模式自由切换，支持自定义可复用节点、三层数据模型（运行策略 `options` / 流程参数 `params` / 状态变量 `variables`）与安全表达式。
- **多通道输入与真后台挂机**：
  - 前台穿透防遮挡（`foreground` + `penetrate_msg`）
  - 纯后台窗口消息（`background_msg`）与浏览器/云游戏后台（`cdp`）
  - **Windows 子会话真后台隔离**：游戏与日常办公互不抢鼠、互不干扰，支持多任务并行与定时一条龙编排。
- **高性能本地视觉与三档按需 OCR**：
  - 内置原生 C# `winhelper`（DXGI / BitBlt / 像素色比 / 拟人化防检测轨迹 / OS 级全局热键 `F9`/`F10`）与自包含 `MeoVisionPro`（OpenCV 4.10 + ONNX Runtime DirectML，固定尺寸 YOLO 默认优先 GPU 加速、常规找图与 OCR 走零拷贝共享内存 SHM）。
  - 支持**三档按需 OCR 路由**：默认 `fast`（本地 PP-OCRv4 mobile 批处理，小框 ~29ms）、复杂小字/艺术字按需 `accurate`（本地 PP-OCRv5 server）、极端语义场景与 Agent 低耗探针按需 `vlm`（OpenAI 兼容本地 Ollama/LM Studio 或云端多模态端点），并通过 `/api/health` 与 `get_ocr_status` 透明汇报满血度与缺失依赖，杜绝静默降级。
- **内置妙妙 Agent 独立工作台 + 外置 MCP 双向生态**：
  - 内置独立 Agent 工作室（支持 47 家主流云厂商与本地 Ollama/LM Studio、多模型与推理档位、Plan / Act / `/goal` 自主闭环、全放行与分级审批、看图与离线视觉校验、每轮快照一键回滚）；
  - 同时支持外置 IDE/CLI Agent 通过 MCP 接入与双向派发任务，并配备 **AI 审查与实机自愈中心**（四维实机盯屏、失败复盘、行级 Diff 审核与基线回滚）。
- **界面路由图谱、项目知识库与一键分享包**：
  - **界面路由图谱（UI Graph Studio）**：自动跟手录图 + 手动打点、`$back` 动态返回栈、星图可视化排布、跨分辨率适配与混淆矩阵体检；
  - **项目知识库与素材隔离中心**：人机并行 Markdown 知识库（BM25 精准检索、锁定防覆盖）与按项目隔离的素材/路线数据引用保护；
  - **一条龙资源包打包与环境体检**：一键打包自动任务树、知识库、界面图与素材分享给其他用户，导入前自动体检管理员权限、OCR 满血度与分辨率兼容性。
- **开箱即用与自动更新**：安装包自带满血本地视觉与 PP-OCRv4/v5 离线模型，内置差量自动更新与自定义国内加速镜像配置，后续小版本升级只需下载几 MB。

---

## 三、常见问题（FAQ）

- **首次安装弹出“Windows 已保护你的电脑（SmartScreen）”怎么办？**  
  本软件为免费开源项目，暂未购置商业代码签名证书，且全部安装包均由本仓库公开的 [GitHub Actions 流水线](.github/workflows/release.yml) 从源码透明构建。点击弹窗中的 **「更多信息 → 仍要运行」** 即可。
- **为什么某些游戏窗口里点击/按键没反应？**  
  大多数 3D 游戏以管理员权限启动，受 Windows UIPI 隔离限制，普通权限软件无法向其发送输入。请在系统托盘右键或 **「设置 → 更新与关于」** 点击 **「以管理员身份重启」**。
- **国内检查/下载更新比较慢怎么办？**  
  在 **「设置 → 更新与关于」** 中可填写自定义的更新镜像源地址（如 Cloudflare Worker / 反向代理镜像），保存后即可加速更新。
- **安装包自带本地高精度 ONNX OCR 模型吗？**  
  **是的（自 v0.3.0 起）**：GitHub Releases 与网盘发布的标准安装版/便携版均已完整内置 `PP-OCRv4 (fast)` 与 `PP-OCRv5 (accurate)` 离线模型权重，开箱即满血。如果你是源码开发者 `git clone` 构建，运行一次 `npm run fetch:ocr-models` 即可自动拉取并校验 SHA-256。
- **我的任务流和配置保存在哪里？**  
  安装版的数据独立保存在 `%APPDATA%\妙妙助手\data`（可在软件顶部菜单 **「文件 → 打开数据目录」** 一键直达），卸载或更新软件均不会丢失个人数据。

---

## 四、开发者指南与参与共建

欢迎开发者参与引擎改进、节点扩展、UI 优化与 Bug 修复！

### 本地开发环境
- **环境要求**：Windows 10/11 (x64)、Node.js 20+（推荐 22 LTS）、.NET 8.0 SDK（仅修改前端/JS 且已有原生构建产物时可跳过 .NET）

```powershell
git clone https://github.com/LLroday/MeoAssistant.git
cd MeoAssistant
npm install
npm run build:all        # 编译原生助手、自包含 VisionPro、独立 MCP 与前端 UI
npm run fetch:ocr-models # 拉取并校验 PP-OCRv4 + PP-OCRv5 本地满血 OCR 模型
npm run dev              # 启动 Vite HMR + Electron 全栈热重载开发模式
```

常用开发命令（Windows 快捷批处理脚本统一收纳在 `scripts/win/` 下）：

```powershell
npm run dev           # 启动全栈热重载开发模式
npm start             # 启动本地桌面端
npm run build:all     # 构建全套原生工具 + MCP + 前端 UI
npm run dist:verify   # 校验发布前置产物
npm run dist:win      # 本地构建 Windows NSIS 安装包与便携版
npm test              # 运行自动化测试套件（含架构纯净度检查）
```

### 仓库结构（开发者速览）
```text
MeoAssistant/
├─ src/                Electron 主进程、后端服务、自动化引擎、共享校验与 React UI
├─ tools/              C# 原生工具源码（winhelper / childsession / visionpro）
├─ bin/                独立 CLI 与 stdio MCP 入口
├─ scripts/            构建、校验与开发辅助脚本（Windows 快捷 .bat 位于 scripts/win/）
├─ build/              NSIS 安装器自定义钩子
├─ docs/               用户手册（MANUAL.md）与引擎开发规范（docs/dev/）
└─ tests/              单元、集成与架构纯净度测试
```

贡献前请先阅读 **[CONTRIBUTING.md](./CONTRIBUTING.md)** 与引擎架构规范 **[docs/dev/ARCHITECTURE.md](./docs/dev/ARCHITECTURE.md)**。

---

## 五、开源协议与自愿赞助

- 本项目采用 **[GNU AGPL-3.0](./LICENSE)** 协议免费开源共创。
- 如果妙妙系列工具（妙妙助手 / 妙妙写作等）为你节省了大量时间，欢迎点个 **Star**，或前往 **[爱发电（Meooo）](https://afdian.com/a/Meooo)** 自愿请作者喝杯咖啡、补贴一点日常维护与 AI Token 成本。
