# 更新日志（Changelog）

本项目遵循 [语义化版本（SemVer 2.0.0）](https://semver.org/lang/zh-CN/) 规范划分版本号，并通过推送 `vX.Y.Z` Git Tag 触发 [GitHub Actions 发布流水线](.github/workflows/release.yml) 构建安装包与差量自动更新：

- **主版本号 `MAJOR`（`0.x.y` 早期演进，稳定后进入 `1.0.0`）**：`0.x` 阶段代表核心引擎持续高速演进；进入 `1.0.0` 后主版本号仅用于不兼容破坏性变更。
- **次版本号 `MINOR`（`0.X.0`）**：新增引擎原语、蓝图节点、视觉/OCR/子会话核心能力升级。
- **修订号 `PATCH`（`0.2.X`）**：向下兼容的缺陷修复、文档修正与小幅体验打磨。

> 开发者内部演进缺口流水账见 [docs/dev/ENGINE_GAPS.md](./docs/dev/ENGINE_GAPS.md)。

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
