# 隔离运行、队列调度与可观测性架构设计方案（Clean-Room Spec）

> **合规与净室开发声明（Clean-Room Provenance）**
> 本文档严格遵循净室设计原则编写：**未读取、未复制、未改写任何无开源协议第三方仓库的源代码**。
> 文中所有系统调用、接口协议与工程架构均基于 **Microsoft Learn 官方 Win32 / .NET 公开技术文档**、通用软件工程模式以及 `MeoAssistant` 自身的 `AGENTS.md` 架构宪法独立设计，可直接作为后续 Agent 在闭源引擎中进行通用能力研发的设计依据。

---

## 1. 背景与模块总览

`MeoAssistant` 当前已具备三类输入通道（`background_msg`、`cdp`、`foreground`）、蓝图/代码双引擎与 AI 运行监督看门狗。在面向**全场景桌面自动化生态引擎**演进时，仍有以下 6 项通用底层短板值得系统性补齐：

| 优先级 | 模块 | 解决的核心痛点 | 建议归属位置（遵循 `AGENTS.md` 解耦边界） |
| :--- | :--- | :--- | :--- |
| **P0** | **Windows 子会话隔离环境（Child Session）** | 锁死 RawInput/DirectInput 或不支持后台消息的 3D/桌面应用在前台运行时会抢占用户键鼠；子会话可提供独立虚拟桌面实现“无感后台运行 + 按需预览” | `tools/winhelper/Session/` + `src/engine/session/` + `src/backend/routes/session.js` |
| **P0** | **Job Object 进程树托管** | 启动器拉起多层子进程后，普通 `kill(pid)` 会遗留孤儿进程，阻塞下一轮自动化或持续占资源 | `tools/winhelper/Process/` + `src/engine/process-guard.js` |
| **P1** | **结构化运行报告与智能截图抽稀** | 无人值守长时运行失败或卡死时难以回溯现场；全量录屏/截图体积过大 | `src/backend/report.js` + `src/ui/components/reports/` |
| **P1** | **顺序任务队列与逻辑日重置** | 多任务流/多应用需要一键排队串行执行，并支持“今日已完成自动跳过”及自定义每日刷新时刻 | `src/backend/queue.js` + `src/backend/routes/queue.js` |
| **P2** | **通用外部应用与多实例适配器** | 统一纳管外部可执行任务（`.exe`/脚本）及本地多实例虚拟环境（如安卓模拟器实例），与内置任务流同台排队 | `src/engine/adapters/` |
| **P2** | **安全自更新与包解压基础设施** | 闭源分发场景下的安全更新、SHA-256 校验、防 Zip-Slip 解压与配置保留 | `src/backend/updater.js` + 独立轻量更新引导器 |

---

## 2. 模块一：Windows 子会话隔离运行环境（Child Session）

### 2.1 技术原理（基于 Microsoft Learn 公开文档）

Windows 8 / Server 2012 起内置了 **Child Sessions（子会话）** 机制：它是绑定在当前已登录用户主会话之下的**本地回环（Loopback）远程桌面会话**。

- **核心优势**：
  1. **免密登录**：由当前用户会话通过本地回环 RDP 自动认证进入，无需输入账号密码（智能卡登录场景除外）。
  2. **独立输入焦点与桌面环境**：子会话拥有独立的 `WinSta0\Default` 桌面、鼠标光标与前台焦点；目标程序和自动化执行器在子会话内走“标准前台输入 + 正常截图”，**完全不干扰用户主桌面的鼠标键盘操作**。
  3. **自动生命周期绑定**：父会话注销/断开时，子会话自动销毁；无独立锁屏与屏保。
- **平台限制（必须在设计中显式处理）**：
  1. **系统版本要求**：需要 **64 位 Windows 10/11 Pro / Enterprise / Education** 或 Windows Server 2012+。**Windows Home（家庭版）** 缺少完整 `TermService` 宿主栈，不支持子会话，检测失败时必须清晰告知用户并回退普通运行模式。
  2. **数量限制**：同一台机器同一时刻**最多仅允许 1 个活跃连接的子会话**。
  3. **首次启用生效条件**：首次调用 `WTSEnableChildSessions(TRUE)` 后，部分系统环境可能需要**注销并重新登录当前 Windows 账户**才能完全生效。

### 2.2 系统架构与通信拓扑

```mermaid
flowchart LR
    subgraph ParentSession["主桌面会话 (Parent Session)"]
        UI["MeoAssistant UI (Electron)"]
        Backend["Node Backend / Scheduler"]
        RdpHost["ChildSessionHost (C# WinForms/WPF + MsTscAx)<br/>承载回环 RDP 与按需预览窗"]
    end

    subgraph ChildSession["Windows 子会话 (Child Session)"]
        Agent["MeoSessionAgent (轻量托管代理)<br/>驻留子会话内 · 管理 Job 与截屏/输入"]
        TargetApp["目标桌面应用 / 游戏窗口"]
    end

    UI <--> Backend
    Backend <-->|"IPC / 控制命令"| RdpHost
    RdpHost <-->|"Loopback RDP (ConnectToChildSession=true)"| ChildSession
    Backend <-->|"双向安全命名管道<br/>\\.\pipe\MeoSessionAgent_<sid>"| Agent
    Agent -->|"Job Object 启动/停止 + 窗口截图/输入"| TargetApp
```

### 2.3 环境检测与一键修复状态机（Pre-flight Diagnostics）

在连接子会话前，引擎应暴露独立的 `checkEnvironment()` 与 `repairEnvironment()` 接口，逐项返回结构化诊断结果（`ok | fixable | unsupported`）：

| 检查项 | 检测方式（公开 Win32 / .NET API） | 一键修复动作（需管理员权限） |
| :--- | :--- | :--- |
| 1. OS 架构与版本 | 检测 64 位且 OS Version $\ge$ 10.0；读取系统 SKU（`GetProductInfo` 或注册表 `EditionID`）判断是否非 Home 版 | Home 版标记 `unsupported`，无法修复，引导降级 |
| 2. `TermService` 服务状态 | `ServiceController("TermService")` 查询存在性、启动类型（`Disabled` / `Manual` / `Auto`）与运行状态 | 若被禁用则设为 `Manual`，随后启动服务并等待 `Running` |
| 3. 子会话功能开关 | P/Invoke 调用 `wtsapi32.dll` 的 `WTSIsChildSessionsEnabled(out bool enabled)` | 调用 `WTSEnableChildSessions(true)`；若调用成功但连接仍报错，提示用户注销重登一次 |
| 4. 管理员与 UIPI 对齐 | 检查当前进程是否具有 Elevated 令牌（若目标程序需管理员权限，子会话代理也需同级权限） | 提示以管理员身份重启主控端 |

### 2.4 回环 RDP 宿主实现要点（`ChildSessionHost`）

1. **ActiveX 控件承载**：
   - 在独立的 C# 宿主进程（或原生窗口模块）中承载微软内置 RDP ActiveX 控件（`MSTSCLib` / `AxMsRdpClient9NotSafeForScripting` 及以上版本）。
   - 连接前查询 `IMsRdpExtendedSettings` 接口，设置关键属性：
     - `set_Property("ConnectToChildSession", true)`
   - 基础显示与体验配置：
     - 显式设置虚拟分辨率（如默认 `1920x1080` 或用户配置值），开启 `SmartSizing = true` 以便预览窗自由缩放；
     - 关闭不必要的剪贴板/音频/驱动器重定向（按需可选），避免子会话与主桌面剪贴板互相污染。
2. **后台隐藏与“实时预览”切换的避坑关键**：
   - **严禁直接最小化 RDP 宿主窗口**：Windows DWM/RDP 客户端在宿主窗最小化或完全不可见时可能停止桌面合成刷新，导致子会话内截图黑屏或帧率暴跌。
   - **推荐做法**：隐藏状态下保持宿主窗口处于 `Normal` 状态但移出可见屏幕区域（或使用零点击穿透/离屏位置 + `WS_EX_TOOLWINDOW` 避免占任务栏）；当用户点击“显示预览”时，将窗口平滑移回主屏幕并开启缩放显示。
3. **连接生命周期事件**：
   - 监听 `OnConnected`、`OnDisconnected(discReason)`、`OnFatalError`；
   - `OnConnected` 触发后，调用 `WTSGetChildSessionId(out uint childSessionId)` 获取有效的 `childSessionId`（非 `0xFFFFFFFF`）并上报给 Backend。

### 2.5 跨会话拉起代理进程（`MeoSessionAgent`）

获取 `childSessionId` 后，需要在子会话的 `winsta0\default` 桌面中启动代理进程。通用安全实现路径如下：

- **路径 A（标准令牌切换，适合管理员进程配合辅助启动）**：
  - 拥有 `SeAssignPrimaryTokenPrivilege` 与 `SeTcbPrivilege` 时（例如由按需启动的短暂辅助权限上下文，或受控计划任务触发）：
    1. 获取当前用户主令牌并 `DuplicateTokenEx` 生成 `TokenPrimary`；
    2. 调用 `SetTokenInformation(hDupToken, TokenSessionId, ref childSessionId, sizeof(uint))`；
    3. 构建目标用户环境块 `CreateEnvironmentBlock`；
    4. 设置 `STARTUPINFO.lpDesktop = "winsta0\\default"`，调用 `CreateProcessAsUser` 启动代理进程。
- **路径 B（免常驻 Windows Service 的轻量方案）**：
  - 通过 RDP 的 `AlternateShell` / `StartProgram` 属性，或在子会话就绪后利用 Windows Task Scheduler（仅针对目标交互会话注册一次性即时任务 `TASK_LOGON_INTERACTIVE_TOKEN`）拉起代理，运行后立即删除任务定义。
  - **优点**：无需安装常驻 SYSTEM 级 Windows 服务，降低杀软敏感度与系统残留。

### 2.6 跨会话命名管道通信协议（Named Pipe IPC）

主桌面 Backend 与子会话内 `MeoSessionAgent` 之间使用标准 **Windows Named Pipe** 通信：

- **管道命名**：`MeoAssistant.SessionAgent.<childSessionId>.<instanceNonce>`（加入随机 nonce 防止名称抢注）。
- **访问控制（DACL 安全加固）**：
  - 服务端创建 `NamedPipeServerStream` 时必须显式配置 `PipeSecurity`，**仅授予当前用户 SID（`WindowsIdentity.GetCurrent().User`）与内置 `Administrators` 组读写权限**，拒绝 `Everyone` 或低完整性进程连接。
- **消息帧格式**：
  - 控制流采用 `4-byte UInt32LE Length + UTF-8 JSON`（JSON-RPC 2.0 风格，带 `id`、`method`、`params`、`result/error`）；
  - 高频图像帧（预览或视觉检测）优先使用**命名共享内存（Memory-Mapped File + Event 同步）**传递原始 BGRA 缓冲区指针元数据，避免大图像 Base64 序列化开销。
- **最小通用 RPC 接口清单**：
  - `agent.ping`：心跳保活（如每 2s 一次，连续超时自动标记子会话失联）；
  - `process.spawn`：在子会话中以 Job Object 托管启动任意程序，返回 `jobId` 与 `pid`；
  - `process.kill`：立即终止指定 `jobId` 关联的整棵进程树；
  - `window.list` / `window.capture`：枚举子会话内窗口句柄并截取指定窗口画面（可直接复用 `winhelper` 现有 `BitBlt`/`PrintWindow` 能力）；
  - `input.dispatch`：复用 `winhelper` 现有键鼠/拟人化输入模块在子会话内直接执行；
  - `agent.shutdown`：清理所有托管 Job 并优雅退出代理。

### 2.7 已知工程注意事项（供实现阶段规避）

1. **图形硬件加速**：部分 3D 应用在子会话中可能因默认回退软件渲染而掉帧或启动报错，建议优先配置目标应用以**无边框窗口化**运行，并在文档中记录相关 WDDM 硬件渲染策略要求。
2. **输入隔离与焦点抢占**：子会话虽然隔离了主桌面，但子会话内部只有一个前台焦点——同一子会话内应保持**串行独占**（一次只跑一个需要前台焦点的任务）。
3. **优雅退场与防泄漏**：主进程异常退出时，子会话代理若检测到命名管道断开超过宽限时间（如 5 秒），应自动终止其托管的全部 Job 并自退出，防止后台僵尸进程持续占用 GPU/CPU。

---

## 3. 模块二：Win32 Job Object 进程树托管机制

### 3.1 设计目标

解决“外部启动器派生子进程/守护进程后，主控点击停止只能杀掉外壳进程、实际业务进程残留后台”的顽疾。

### 3.2 标准 Win32 实现流程（防逃逸关键顺序）

为防止目标进程在被纳入 Job 之前就已派生出逃逸子进程，**必须遵循“挂起创建 → 绑定 Job → 恢复运行”的原子顺序**：

1. **创建并配置 Job**：
   - `hJob = CreateJobObject(IntPtr.Zero, null)`；
   - 构造 `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`，设置 `BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`（`0x00002000`）；
   - 调用 `SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ...)`。
2. **挂起态拉起进程**：
   - 调用 `CreateProcess` 时传入 `CREATE_SUSPENDED`（`0x00000004`），同时按需配置 `lpEnvironment`（支持注入自定义环境变量，如 `PYTHONIOENCODING=utf-8`）及重定向标准输出/错误管道（用于实时日志采集）。
3. **原子入组并恢复执行**：
   - 调用 `AssignProcessToJobObject(hJob, pi.hProcess)`；
   - 调用 `ResumeThread(pi.hThread)`，关闭线程句柄，保留 `hJob` 与 `hProcess` 句柄。
4. **彻底清理**：
   - 正常停止或超时强杀：先发送礼貌终止信号（如向主窗口发 `WM_CLOSE` 或向控制台发 `Ctrl+Break`，等待宽限期如 3 秒），超时后调用 `TerminateJobObject(hJob, exitCode)` 并 `CloseHandle(hJob)`。
   - 主控崩溃兜底：操作系统在关闭最后一个 `hJob` 句柄时自动终止 Job 内所有后代进程。
5. **系统兼容性**：Windows 8 及以上版本原生支持嵌套 Job（Nested Jobs），即使外部程序自身创建了子 Job，父 Job 销毁时仍会递归终止子 Job 中的全部进程。

---

## 4. 模块三：结构化运行报告与智能截图抽稀

### 4.1 设计目标

为无人值守任务流提供“事后 10 秒定位问题”的离线诊断能力，同时避免长时间运行导致磁盘膨胀。该模块与 `MeoAssistant` 现有的 `runs` 执行轨迹与 `supervisor` AI 监督看门狗共用底层事件流。

### 4.2 异常信号检测器（纯通用信号）

在任务运行期间挂载轻量观察器（`RunObserver`），持续采集三类通用信号：

1. **画面停滞检测（Visual Stagnation）**：
   - 按可配置间隔（默认 3~5 秒）对目标窗口采帧；
   - 将画面缩放至低分辨率灰度图（如 `64x36`），与上一帧计算平均像素绝对差（MAD）或差异哈希（dHash）汉明距离；
   - 若连续超过阈值时间 $T_{\text{stuck}}$（如 60 秒）均判定为“无显著变化”，发出 `stagnation_detected` 事件并标记对应帧。
2. **日志/轨迹静默检测（Activity Silence）**：
   - 记录最近一次节点切换、变量更新或子进程标准输出的时间戳；
   - 超过 $T_{\text{silent}}$（如 90 秒）无任何活动时，发出 `log_silence_detected` 事件。
3. **错误与告警提取（Error Extraction）**：
   - 捕获节点失败异常、子进程 `stderr`、以及命中预设错误关键字/正则的日志行，标记为 `error_event`。

### 4.3 智能截图抽稀算法（Keyframe Pruning）

直接保存全部周期截图会导致 1 小时产生上千张图片。采用**三层保留策略**在任务结束归档时（或流式滑动窗口中）自动裁剪：

- **必留帧（Anchor Frames）**：任务开始前 2 帧、任务结束前 2 帧。
- **事故上下文帧（Incident Window）**：每个 `error_event`、`stagnation_detected`、`log_silence_detected` 或 `supervisor` 介入事件**前后各 $K$ 帧**（例如前 5 帧 + 后 3 帧）全部原样保留，完整还原事故现场。
- **平稳期降采样帧（Steady-State Thinning）**：远离任何异常事件的平稳时段，仅按稀疏间隔（如每 60 秒或每 10 帧）保留 1 帧，其余删除。
- **压缩与配额滚动**：
  - 截图统一编码为 WebP（或 JPEG quality=75~80），控制单张在 30~80KB；
  - 按项目/任务流设置历史保留上限（如最近 20 份报告），超限自动按时间清理最旧目录。

### 4.4 报告产物格式

- 生成自包含的静态目录：`data/reports/<projectId>/<runId>/`：
  - `summary.json`：结构化元信息（起止时间、耗时、状态、异常统计、节点耗时 Top-N、关键帧索引），方便 UI 直接渲染，也方便后续投喂给 AI 诊断；
  - `report.html`：单文件可双击直接用浏览器打开的离线可视化报告（时间轴视图 + 异常高亮跳转 + 截图灯箱 + 折叠日志段），便于用户打包分享排查问题。

---

## 5. 模块四：顺序任务队列与逻辑日重置调度器

### 5.1 核心数据模型

将 `MeoAssistant` 的调度视角从“单个任务流启动”升级为可编排的 **批处理队列（Task Queue）**：

```json
{
  "queueSettings": {
    "dailyResetTime": "05:00",
    "onItemFailure": "continue_next",
    "autoShutdownAfterQueue": false
  },
  "items": [
    {
      "id": "q_01",
      "kind": "meo_flow | external_process",
      "targetId": "flow_uuid_or_app_id",
      "enabled": true,
      "order": 1,
      "executionTarget": "desktop | child_session | cdp | emulator",
      "skipIfCompletedToday": true,
      "completionRule": {
        "mode": "process_exit | flow_finish | stdout_regex",
        "pattern": null,
        "timeoutSec": 1800
      },
      "lastSuccessLogicalDate": "2026-12-11"
    }
  ]
}
```

### 5.2 “逻辑业务日”算法（解决跨零点与定时刷新问题）

很多自动化日常任务并非按 `00:00` 刷新，而是按自定义时刻（如 `04:00` 或 `05:00`）重置。不要用复杂的定时 cron 去清空标记（电脑关机时会漏跑），而是采用**纯函数计算逻辑日期**：

```js
// 伪代码：根据当前本地时间与每日刷新时刻计算“逻辑日期 YYYY-MM-DD”
function getLogicalDate(now, resetHour = 5, resetMinute = 0) {
  const shifted = new Date(now.getTime());
  const isBeforeReset =
    shifted.getHours() < resetHour ||
    (shifted.getHours() === resetHour && shifted.getMinutes() < resetMinute);
  if (isBeforeReset) {
    shifted.setDate(shifted.getDate() - 1);
  }
  return formatYYYYMMDD(shifted);
}
```

- **判定规则**：启动队列时，若某项启用了 `skipIfCompletedToday` 且 `item.lastSuccessLogicalDate === getLogicalDate(new Date(), resetHour, resetMinute)`，直接标记 `skipped_today` 并跳到下一项。
- **容错优势**：无论机器何时开关机、休眠或跨午夜，判定始终 100% 确定且无状态漂移。

### 5.3 队列执行状态机与完成判定

- **并发约束**：
  - `child_session` 与 `desktop(foreground)` 项在队列中天然串行；
  - 若未来支持分组并行，可按 `executionTarget` 分桶（例如 1 条前台/子会话通道 + N 条独立 `cdp` / `background_msg` 通道）。
- **外部常驻程序完成判定**：
  - 部分外部调度程序跑完任务后不会自动退出进程，队列运行器应支持 `stdout_regex` 完成规则：实时监听标准输出行，一旦正则匹配成功，立即标记该项为 `completed` 并通过 Job Object 优雅结束进程树，继续推进下一项。

---

## 6. 模块五：通用外部应用与多实例环境适配层

为了严格遵守 `AGENTS.md` 中的**职能解耦与零特定业务硬编码**原则，所有外部执行载体统一抽象在 `src/engine/adapters/` 下：

1. **统一 `ExecutionAdapter` 接口**：
   - `discoverInstances()`：自动探测可用实例（如本地可执行文件、或本机已安装的安卓模拟器多开实例列表及其 ADB 地址/窗口标题）；
   - `prepare(instance)`：校验环境并启动实例（若未启动），等待就绪；
   - `attach(instance)`：绑定目标窗口句柄 / ADB / CDP 通道；
   - `cleanup(instance)`：按策略保持运行或安全关闭实例。
2. **通用外部脚本接入**：
   - 支持直接添加任意 `.exe` / `.bat` / `.cmd` / `.ps1` / `.py` 及 `.lnk` 快捷方式（自动解析工作目录与参数）；
   - 允许为外部任务关联一个可选的“监控窗口标题正则”，使其也能复用模块三的运行报告截图与停滞检测能力。

---

## 7. 模块六：闭源分发的安全自更新与包解压规范

为后续闭源公开发布（GitHub Releases / 自定义镜像源）提前准备基础设施：

1. **版本清单与完整性校验**：
   - 发布包附带 `manifest.json`，包含版本号、最低兼容版本、各分包 URL、文件大小与 **SHA-256 哈希值**；
   - 下载完成后强制校验 SHA-256，不匹配立即丢弃并报错，防止中间人篡改或半截损坏包覆盖本地程序。
2. **防 Zip-Slip 路径穿越安全解压**：
   - 解压 `.zip` / `.7z` 的每个条目时，必须执行严格路径归一化校验：
     ```js
     const resolvedRoot = path.resolve(targetDir) + path.sep;
     const resolvedEntry = path.resolve(targetDir, entryName);
     if (!resolvedEntry.startsWith(resolvedRoot)) {
       throw new Error(`Unsafe archive entry path blocked: ${entryName}`);
     }
     ```
   - 支持**单层冗余顶目录展平**（当压缩包内所有文件都包在同一个根文件夹下时自动去壳）。
3. **静默升级与用户数据保护**：
   - 安装目录结构明确分离 **程序本体（可覆盖）** 与 **用户数据 `data/`（永不覆盖）**；
   - 触发更新时：先优雅停止全部运行中的任务流与子会话 → 拉起独立轻量更新器等待主进程退出 → 原子替换程序文件 → 自动重启主程序。

---

## 8. 给后续开发 Agent 的分期落地路线

在 `MeoAssistant` 中实施上述能力时，请严格遵循 [AGENTS.md](file:///e:/AgentProject/MeoAssistant/AGENTS.md) 的双帽协议与“跨游戏泛化四问门禁”：

- **Phase 1（稳健基石）**：优先落地 **模块二（Job Object 进程树托管）** 与 **模块四（顺序队列 + 逻辑日重置）**——纯增量模块、风险低、对所有任务流立刻见效。
- **Phase 2（差异化核心）**：落地 **模块一（Windows 子会话隔离环境）**——先做环境检测/修复与最小可行 `ChildSessionHost + SessionAgent` 命名管道闭环，重点在非游戏通用桌面应用（如记事本/浏览器/测试窗口）上验证截屏、输入与离屏防黑屏渲染，再接入 `MeoAssistant` 的 `executionTarget` 选项。
- **Phase 3（诊断闭环）**：落地 **模块三（运行报告与关键帧抽稀）**，与现有 `runs` 和 `supervisor` 共享事件总线，产出离线 HTML 报告。
- **Phase 4（分发与扩展）**：在准备对外公开发布闭源包时，落地 **模块六（安全自更新 + 闭源构建加固）** 及按需补充 **模块五（外部应用/多实例适配器）**。

### 门禁自检清单（提交代码前必过）
1. `src/` 与 `tools/` 中不得出现任何具体游戏名称、第三方辅助工具专有名称或单一项目特判分支；
2. 子会话、队列、报告模块的 API 命名与配置项均面向通用桌面自动化场景（如 `targetWindow`、`executionTarget`、`dailyResetTime`）；
3. 新增单元测试覆盖：逻辑日跨零点边界、Zip-Slip 恶意路径拦截、截图抽稀保留窗口算法、命名管道帧编解码；
4. 运行 `npm test`（含 `tests/architecture-purity.test.mjs`）全绿通过。
