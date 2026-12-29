# 妙妙助手（Meo Assistant）使用手册（v2 闭源通用引擎版）

本手册说明如何用 **妙妙助手** 界面或 **MCP Agent** 创建、调试、编排和运行 Windows 桌面自动化任务流。所有工具与 SDK 均内置自描述查询接口，闭源环境下也可通过 MCP 随时查阅。

## 在软件里找到使用帮助

点主窗口右上角的书本图标 **帮助**，或在桌面版「帮助」菜单选择「快速上手与使用帮助」。左侧搜索可以跨教程查找关键词，例如“表格”“验收”或“OCR”。

- **快速上手**　打开「连接外部 Agent」，点「复制安装请求和配置」，把完整消息粘贴到可信的本机 Agent 并发送。用「设置 → MCP 配置接入 → 自检本机 MCP」核对同一次启动的实例编号，再看外部客户端的真实工具调用。无需连接 Agent 也能先做离线练习。
- **功能指南**　按实际操作查找项目、运行台、参数、示教、自动任务、报告、界面图、资源包和子会话。
- **Agent 实战**　用「第一条日志」练习参数和分支，再学习识别导出状态、人工验收和排查失败。可复制请求，按示例中的验收条件检查结果。
- **引擎核心指南、SDK 词典、经典配方库**　查询引擎规则、函数参数或用现成配方新建任务。

## 先用离线练习完成第一条任务

1. 打开顶部「示教」，进入「离线练习 · 模拟误报」。先试 25% 的阈值，点击误报帧核对标注，再用 75% 重算。这里只对内置的六帧练习数据比较结果。
2. 点「加入步骤」和「回放并预览蓝图」，确认后「另存为新草稿」并打开蓝图。练习只执行数值判断与日志。真实示教生成的草稿默认关闭输入，首次打开请先核对窗口、尺寸、触发条件和动作。
3. 在流程属性中填写目标和成果验收规则。可以核对本次写入的变量、指定种类的成果件数，或让用户填写人工核实依据。运行结束后在「日志」里分开看执行状态和目标验收。未设置验收、试运行和回放都不能证明目标达成。
4. 在「自动任务」打开「执行清单」。预演只读取计划，整队试运行会留下模拟记录。实跑中断后，先打开对应运行报告。已完成项保留，确认未完成且可重做时才选择补做。仍不确定时保持暂停。补跑不重复系统收尾。

| 想完成的工作 | 入口及使用边界 |
|---|---|
| 复测识别改动 | 在运行报告选择离线对照，选历史版本与同一批截图。可给一个静态节点标正反例。首版只比较支持的识别、直接分支与拟动作。 |
| 应用界面位置发生变化 | 在「界面图」登记新参考图，打开适配校准，选择屏幕和偏移，核对命中、误判与影响后保存。支持同尺寸平移和恢复。 |
| 编辑实时规则 | 脚本编辑器打开「实时策略」。先观察触发与冷却，再核对抢占与效果回执。手工修改过的策略块不会被静默覆盖。 |
| 安排无人值守 | 「自动任务」打开「24 小时排期」。时长估算可能有误，明确的设备冲突可选择失败、跳过或限时等待。 |
| 更新任务包 | 「导入分享包 / 任务」同时支持完整包和轻量任务包。查看差异、环境和定时后再确认。再次进入可撤销最近一次导入，后续修改会阻止回滚。 |
| 交给新 Agent | 设置的 MCP 配置页先自检，再由客户端调用 `get_handoff_context` 核对实例和流程修订。外部客户端需使用当前数据目录的配置。 |
| 按表格批量处理 | 「自动任务」里的「表格队列」选择流程与 UTF-8 CSV 或 JSON。指定唯一行键和参数映射，预览无误后创建手动队列。可以导出全部结果或已知失败行。表格任务及关联树排除在分享包之外。 |
| 按控件查找目标 | 蓝图「识别窗口控件」选择明确的本机窗口。优先使用稳定的 automationId，必要时加名称或控件类型。只在唯一命中后使用中心坐标，不适用于子会话和 CDP。 |

详见 [任务生命周期、接口和验证边界](dev/TASK_LIFECYCLE.md)。

### 审查完整资源包并在另一台电脑使用

1. 在打包分享界面选择范围和知识库。默认开启严格审查并排除路线。确实需要交付轨迹时再勾选包含路线。静态地图与导航点仍可随包保留。
2. 检查去重后的图片。可以放大查看，在独立的界面参考图上拖动框选个人信息。同尺寸图片可追加相同遮挡，仍需逐图核对位置并确认。模板和数据图片只供核对，含个人信息时请回到素材库换图。知识图片目前引用本机地址，请先整理或取消打包知识库。
3. 遮挡只作用于导出的副本。支持 8 位 4:2:0 基线 JPEG 和非隔行 8 位 RGB/RGBA PNG。遮挡会覆盖相邻编码块，请给识别区域留出空间。遇到不支持的编码、可疑附加信息或超限文件时请按提示整理，再重新审查。
4. 导出会复核图片摘要，并对发生遮挡的图谱执行遮挡前后离线对照。原有漏判单独统计。缺图、评测不完整或新增识别问题会阻止严格导出。请在导出前另行核对应用专有字段、运行日志、脚本和自定义数据。轻量队列及关闭严格审查的传统导出没有这项保证。
5. 在接收端导入前检查变更和脚本来源。导入后按体检报告为当前分支补填路径，或先手动打开可识别的目标窗口。路线队列为空时按提示添加、同步并启用路线，也可选用流程支持的自定义文件。保存后重新体检，再干跑验证。体检仅检查配置，不能证明外部程序一定能启动。

通过 MCP 使用时，先用 `validate_flow({flow_id,for_share:true})` 查找脚本里的可疑位置。用 `review_bundle_export` 指定一个 `project_id`、`flow_id` 或 `auto_task_id`。可附 `image_sha256` 请求查看单张本机原图，注意避免向未授权的客户端传送图片。经人工检查后用相同范围调用 `export_bundle`，传入 `confirm:true` 与 `image_reviews`。每个摘要仅填一次，例如 `{sha256,approved:true,rects:[[0,0,0.1,0.1]]}`。矩形按图像左、上、右、下的相对比例填写，不需遮挡时使用空数组。两步的 `include_routes` 默认关闭，`include_knowledge` 默认开启。导出成功返回本机新文件的路径和 SHA-256。通过 `preview_bundle` 预览，确认后才能应用。单包文件上限 139 MiB。

### 分享包含本地服务的任务包

分享前检查「自动脱敏净化」。默认会移除本地服务的环境变量、探活请求头，以及含认证信息、查询参数或片段的服务地址。接收方需按导出结果列出的服务 ID 和字段在本机重新配置。启动命令、脚本正文和地址路径仍可能包含私有信息，请在分享前复核。

使用 `meo.sidecar.onRunEnd`、`meo.window.toScreen`、单对象形式的 `meo.http` 或蓝图中的新版服务地址输出时，导出器会提示最低版本 1.1.0。运行时覆盖服务配置后，清理回调使用本次配置。停止前后对同一服务、方法和地址重复登记，只会发出一次请求。

### 用同一批截图验证识别规则

1. 用 `evaluate_scan_on_capture` 检查单帧。每条规则提供唯一 `id`，使用 `{id, kind, ...}` 或 `{id, when: {kind, ...}}`。只提交启用的静态视觉条件。像素点使用参考坐标，容差为 0 到 255。核对 `checks_requested`、`checks_evaluated` 和 `evaluated_ids`，网格会按格子和谓词展开。
2. 用 `test_vision_offline` 混合正例和负例。负例设 `expected_match: false`。所有条件都完成后才比较预期。缺少模板、漏采像素或规则错误会得到 `status: "invalid"`、`matched: null` 和 `passed: false`。无效样本计入通过率分母，误报和漏报只统计有效样本。单独使用网格时需要 `grid.assertions`。
3. 用 `eval_flow_snippet` 回放脚本。`flow_id` 提供流程配置和参考尺寸，`capture_name` 选择截图。`meo.findImage` 及 `kind: "template"` 的 `asset` 使用 `list_assets` 返回的素材原名。路径、别名或缺失素材会报错。正常找图未命中返回 `found: false`。

## 1. 推荐标准工作流（面向 Agent 与用户）

1. **按需自查引擎能力（严禁凭空编造 API）**：
   - `get_engine_guide`：读取引擎核心开发指南（三层数据、子会话、虚拟坐标、视觉分级、自愈护栏）。
   - `search_sdk`：按关键词或分类查询全部 `meo.*` 函数签名、参数、返回值与避坑提示。
   - `list_recipes` / `get_recipe`：获取 7 套通用高健壮性经典配方（状态机、闭环重试、30Hz 反应器、卡条识别、动态预约、本机+子会话跨窗口协同、3D 航路导航）。
   - `list_node_types`：查看全部 78 个可视化节点的端口与带说明的参数定义。
2. **探测现场**：调用 `list_windows`、`capture_screenshot({ include_image: true })` 或读取素材收集袋 `list_collections` / `get_agent_task`。
3. **一次性创建 / 原子修改**：
   - 蓝图任务流：优先用 `build_flow` 一次性建图（支持自动布局、三层配置、`reference_width/height`、`supports_child_session`、`execution_mode`），修改用 `apply_ops`。
   - 脚本任务流：用 `create_script_flow` / `update_flow_script` 编写 MeoScript，或传 `create_flow({ name, recipe_id })` 直接从配方起步。
4. **防呆静态校验**：每次修改后务必调用 `validate_flow`——会自动检查语法、未知/拼错的 `meo.*` API、错误节点属性、毫秒/秒单位误用、缺少参考分辨率与循环停止护栏，并返回精确纠错建议。
5. **运行与排障**：仅在用户明确要求时调用 `run_flow`（可用 `dry_run=true` 安全试跑）；用 `get_run_report` 查看运行报告与耗时。

## 1.1 现代运行模式与跨分辨率虚拟坐标

- **本机运行模式（默认 `execution_mode="local"`）**：采用前台物理输入 + `occlusion_policy="penetrate_msg"` 防遮挡穿透。
- **Windows 子会话真后台模式（`execution_mode="child_session"`）**：任务流默认 `supports_child_session=true`，在独立 Local RDP 隔离桌面中实现真后台无感挂机；脚本内可用 `meo.withSession("local"|"child_session", fn)` 实现单流程双窗口跨会话协同，自动任务支持不同步骤混合排期。
  - 子会话同一时间只能运行一个任务。自动任务的子会话步骤遇到子会话正被其他任务占用时，会先等待对方结束再启动。等待期间运行台的步骤名会显示「子会话忙碌：等待「X」结束」，手动停止会立即中断等待。最长等待时间在 **子会话工作区 →「子会话忙碌时：」** 设置，对应配置 `busyWaitMinutes`（默认 240 分钟，范围 0–1440；设为 `0` 表示不等待、立即报错）。超过上限时，该步骤以「等待子会话空闲超时」失败。以上等待适用于「资源占用时」为默认的「记录失败」；选择跳过或限时等待时，按该选项处理。
  - 子会话预览窗默认处于 **「仅观看」** 模式，鼠标经过不会操作子会话；需要手动操作时再关闭。预览窗隐藏或关闭时，子会话内应用会自动静音。
- **跨分辨率虚拟坐标空间**：在 `target.reference_width` / `target.reference_height`（或脚本 `meo.window.setCoordReference(1920, 1080)`）声明基准客户区尺寸后，引擎会在任意小分辨率子会话窗口中自动完成双向坐标缩放。
- **三档按需本地 OCR 与无损资源包升级**：
  - 支持三档按需 OCR 路由（默认 `fast` PP-OCRv4 mobile，放于 `native/ocr-models/`；复杂中文/古风艺术字/极小字按需 `accurate` PP-OCRv5 server，放于 `native/ocr-models/accurate/`；极端复杂页与开发态低耗探针按需 `vlm`，在 `settings.ocr_vlm` 配置本机 Ollama/LM Studio 或 OpenAI 兼容端点；未放本地模型时回退 Windows WinRT）。
  - 脚本支持单次 `meo.ocr(region, { profile: 'accurate' })`、`meo.vision.readText(region, { profile: 'vlm', prompt })` 与作用域 `meo.withOcrProfile('accurate', fn)`；蓝图 `vision.find_text` / `vision.wait_text` / `vision.read_number` / `vision.detect_state` 均支持 `ocrProfile` 下拉切换。
  - 数值读取 `meo.vision.readNumber` / `vision.read_number` 支持小框自动留白 `pad`、同帧 `fallbackRegions`、`expected`/`maxDelta` 防截断护栏与 `fuzzyExpected` 校准；分段槽位计数提供单帧单次 IPC 的 `meo.vision.countSlots`。
  - 排障与建流前建议先查 `get_ai_status` / `get_ocr_status` 的 `readiness`（`full_power` / `degraded` 与 `degradations` 清单），确认引擎满血运行；外部 Agent 可用 `capture_screenshot(include_image=false, include_ocr=true, ocr_profile="accurate")` 或 `inspect_screen_region(..., ocr_profile="accurate"|"vlm")` 零视觉 Token 低耗理解画面。
  - **繁体中文界面**：以下两个环境变量需在启动妙妙助手前设置，修改后要重启才会生效。
    - `MEO_OCR_TEXT_VARIANT=zh-Hans`：把 OCR 结果按字转换为简体（基于 `opencc-js`，台湾正体 → 简体，只做字级转换，不改写词汇）。用简体关键词编写的任务流与界面路由图可直接用于繁体界面。未设置时不转换。若设置了但转换未生效（值无法识别，或 `opencc-js` 加载失败），`/api/health` 与 `get_ai_status` 的 `readiness` 会列出 `ocr_text_variant` 降级项并标记为 `degraded`，详情见 `readiness.ocr_text_variant`。
    - `MEO_OCR_DEFAULT_PROFILE=accurate`：把未指定档位（`auto`）时的默认 OCR 档位改为 `accurate`（或 `fast`）。PP-OCRv4（`fast`）对繁体字误读较多（如「戰」→「载」），繁体界面建议设为 `accurate`。未设置时保持 `auto`。
  - 资源包导入默认 `conflict="upgrade_preserve_user"`，升级流程逻辑的同时无损保留用户本地策略与参数配置。

---

## 2. 端口与执行语义

- 每个节点左侧最多一个「执行」入口（`in`），右侧可能有多个执行出口。
- 数据节点（没有执行入口，例如「查找图片」「比较」）在需要时被求值，不沿执行流走。
- 同一个执行出口只保留一条连线；`connect_nodes` 会自动替换旧连线。
- 执行到没有接线的末端时，自动回到最近的循环继续；没有循环则任务成功结束。
- 循环体的末端**不要**接回循环节点；需要提前退出时用 `control.break_loop`。
- 节点抛错优先走该节点的 `failed` 出口；没有 `failed` 出口时任务终止。
- 任务流必须恰好有一个 `control.start`，从它的 `out` 开始接线。

## 3. 坐标、窗口与素材

- 所有坐标是**目标窗口客户区左上角为原点**的物理像素。
- 目标窗口标题在 `create_flow` / `update_flow` 的 `window_title` 里设置，支持部分匹配；留空表示当前前台窗口。
- 截图、找图、找字、找色的输出坐标可以直接接到 `input.click` 的 `x` / `y`。
- 找图/比对节点的 `asset` 只能填 `list_assets` 返回的真实文件名，不要编造。
- 没有合适素材时：先让用户用 妙妙助手 窗口右上角相机按钮框选保存，或先用截图节点保存画面；不要在流程里写不存在的素材名。
- 读取像素的 `x`/`y` 来自 `vision.pixel` 节点属性或数据输入，不是屏幕绝对坐标。

## 4. 节点速查

### 流程控制

| 类型 | 标题 | 执行出口 | 关键属性 / 数据 |
| --- | --- | --- | --- |
| `control.start` | 开始 | `out` | 每个 flow 恰好一个 |
| `control.branch` | 条件分支 | `true` / `false` | 数据输入 `condition`（boolean） |
| `control.switch` | 多路分支 | `case1`..`case8` / `default` | `case1`..`case8` 匹配值；数据输入 `value` |
| `control.delay` | 延时 | `then` | `seconds`；数据输入 `duration` |
| `control.loop` | 循环 | `body` / `done` | `maxIterations`、`interval`；数据输入 `count`、`condition`；数据输出 `index`、`iterations` |
| `control.break_loop` | 跳出循环 | `done` | 放在循环体内 |
| `control.wait_until` | 等待条件 | `satisfied` / `timeout` | `timeout`、`interval`；数据输入 `condition`；输出 `waited` |
| `control.subflow` | 调用任务流 | `success` / `failed` | `flowId`；输出 `status`、`steps` |
| `control.set_var` | 设置变量 | `then` | `name`；数据输入 `value`、`name`；输出 `value` |
| `control.add_var` | 累加变量 | `then` | `name`；数据输入 `amount`；输出 `value` |
| `control.log` | 记录日志 | `then` | `message`（支持 `{变量名}`）、`level` |
| `control.end` | 结束任务 | 无 | `status`：success / failed / stopped |

### 鼠标键盘

| 类型 | 执行出口 | 关键属性 / 数据 |
| --- | --- | --- |
| `input.click` | `then` / `failed` | 数据输入 `x`、`y`；`button`、`double`、`hold`、`focus`、`after`；输出 `screenX`、`screenY` |
| `input.move` | `then` / `failed` | 数据输入 `x`、`y`；`duration`、`focus` |
| `input.drag` | `then` / `failed` | 数据输入 `x1`、`y1`、`x2`、`y2`；`duration`、`button`、`focus` |
| `input.click_until` | `success` / `failed` | 数据输入 `x`、`y`、`region`；`verify`、`verifyRegion`、`verifyValue`、`maxAttempts`、`retryInterval` |
| `input.drag_until` | `success` / `failed` | 数据输入 `x1`、`y1`、`x2`、`y2`、`region`；`verify`、`verifyRegion`、`verifyValue`、`maxAttempts`、`retryInterval` |
| `input.key` | `then` / `failed` | 数据输入 `key`、`times`；`key`、`mode`（tap/down/up）、`hold`、`times`、`focus` |
| `input.key_combo` | `then` / `failed` | 数据输入 `combo`；`combo`、`hold`、`focus` |
| `input.type_text` | `then` / `failed` | 数据输入 `text`；`text`（支持 `{变量名}`）、`interval`、`focus` |
| `input.scroll` | `then` | 数据输入 `amount`、`x`、`y`；`amount`、`horizontal` |

按键名用英文小写：`space`、`enter`、`esc`、`tab`、`f1`、`a`、`up`、`left`。

### 图像识别

| 类型 | 端口 | 关键属性 / 数据 |
| --- | --- | --- |
| `vision.find_image` | 数据输出 `found`、`x`、`y`、`centerX`、`centerY`、`score`、`count` | `asset`、`threshold`、`region`、`scales`、`maxResults`、`grayscale`；数据输入 `region` |
| `vision.wait_image` | `found` / `timeout`；输出 `x`、`y`、`centerX`、`centerY`、`score`、`waited` | `asset`、`threshold`、`waitFor`、`timeout`、`interval`、`region` |
| `vision.find_text` | 数据输出 `found`、`x`、`y`、`text`、`score`、`count`、`all` | `query`、`mode`（contains/exact/regex/starts/ends）、`caseSensitive`、`minScore`、`region` |
| `vision.wait_text` | `found` / `timeout`；输出 `text`、`x`、`y`、`score`、`waited` | `query`、`mode`、`waitFor`、`timeout`、`interval`、`region`、`minScore` |
| `vision.find_color` | 数据输出 `found`、`x`、`y`、`centerX`、`centerY`、`count` | `color`（#RRGGBB）、`tolerance`、`region` |
| `vision.pixel` | 数据输出 `r`、`g`、`b`、`hex` | `x`、`y`；数据输入 `x`、`y` |
| `vision.check_pixels` | 数据输出 `matched`、`matchedCount`、`totalCount`、`samples` | `points`、`mode`（all/any） |
| `vision.color_ratio` | 数据输出 `found`、`ratio`、`count`、`centerX`、`centerY` | `color`、`tolerance`、`region`、`minRatio`、`minCount` |
| `vision.read_number` | `found` / `timeout`；输出 `value`、`text`、`rawText` | `region`、`timeout`、`interval`、`scale`、`pattern`、`minValue`、`maxValue` |
| `vision.detect_state` | `matched` / `unknown`；输出 `state`、`matched`、`x`、`y`、`text`、`detail` | `rules`（JSON）、`timeout`、`interval` |
| `vision.compare` | 数据输出 `similarity`、`changed` | `asset`、`region`、`threshold` |
| `vision.wait_stable` | `stable` / `timeout`；输出 `waited` | `timeout`、`interval`、`diffThreshold`、`region` |
| `vision.screenshot` | `then`；输出 `path`、`url` | `name`、`region`、`fullWindow` |

`region` 格式为 `"x,y,w,h"`，留空表示整个窗口客户区。

### 数据运算

| 类型 | 关键属性 / 数据 |
| --- | --- |
| `var.get` | `name`；输出 `value`、`exists` |
| `logic.compare` | `op`（== != > >= < <= contains starts ends）；输入 `a`、`b`；输出 `result` |
| `logic.and` / `logic.or` | 输入 `a`、`b`；输出 `result` |
| `logic.not` | 输入 `value`；输出 `result` |
| `logic.bool` | `value`；输出 `value` |
| `math.number` | `value`；输出 `value` |
| `math.calc` | `op`（+ - * / % min max pow）；输入 `a`、`b`；输出 `result` |
| `math.random` | `min`、`max`、`integer`；输出 `value` |
| `string.format` | `template`（支持 `{0}`、`{1}`、`{2}`、`{变量名}`）；输入 `a`、`b`、`c`；输出 `text` |
| `string.contains` | `caseSensitive`；输入 `text`、`search`；输出 `result` |
| `string.replace` | `all`；输入 `text`、`search`、`replace`；输出 `text` |
| `time.now` | `format`；输出 `text`、`timestamp` |
| `json.parse` | 输入 `text`；输出 `value`、`ok` |
| `json.stringify` | `pretty`；输入 `value`；输出 `text` |

### AI 智能

| 类型 | 端口 | 关键属性 / 数据 |
| --- | --- | --- |
| `ai.judge` | `pass` / `fail`；输出 `reason`、`passed`、`raw` | `prompt`（审查要求）、`attachScreenshot`；输入 `context` |
| `ai.ask` | 数据输出 `text`、`error` | `prompt`、`system`、`attachScreenshot`；输入 `context` |
| `ai.execute` | `success` / `failed`；输出 `summary`、`steps`、`history` | `goal`、`maxSteps`、`interval`、`focus`；输入 `goal` |

AI 节点使用你配置的 AI 模型额度，不要在高频循环里每轮都调用；建议每 N 次副本调用一次。

支持视觉的模型会直接看图判断与执行；若模型不支持视觉，可在 `ai.judge` 中自动退回本地 OCR 文字判断，或在 `ai.ask` 中关闭附带截图。

### 窗口系统 / 文件与网络

| 类型 | 端口 | 关键属性 / 数据 |
| --- | --- | --- |
| `window.focus` | `then` / `failed`；输出 `hwnd`、`title` | `title`、`timeout`、`setAsTarget` |
| `window.check` | `found` / `not_found`；输出 `hwnd`、`title`、`width`、`height`、`clientWidth`、`clientHeight` | `title`、`minWidth`、`minHeight`、`focus`、`setAsTarget`、`clientWidth`、`clientHeight` |
| `window.resize` | `then` / `failed`；输出 `clientWidth`、`clientHeight`、`resized` | `title`、`clientWidth`、`clientHeight`、`timeout` |
| `window.info` | 数据输出 `hwnd`、`title`、`x`、`y`、`width`、`height`、`clientX`、`clientY`、`clientWidth`、`clientHeight` | 无 |
| `system.http` | `then` / `failed`；输出 `status`、`body`、`json`、`error` | `method`、`url`、`headers`、`body`（支持 `{变量名}`）、`timeout`、`silent` |
| `system.sidecar` | `then` / `failed`；输出 `ok`、`status`、`url`、`pid`、`health`、`error` | `sidecarId`、`action`（`ensure`/`health`/`start`/`stop`） |
| `system.run_program` | `then` / `failed`；输出 `exitCode`、`stdout`、`stderr` | `command`、`cwd`、`wait`、`timeout` |
| `system.notify` | `then` | `message`、`level`、`beep` |
| `system.clipboard_set` | `then` | 输入 `text`；属性 `text` |
| `system.clipboard_get` | 数据输出 `text` | 无 |

## 5. 常用模式

### 每日刷副本

```
start.out → loop.in
loop.body → wait_text.in            (query="过关", timeout=60, interval=1.2)
wait_text.found → add_var.in         (name="runs")
add_var.then → delay.in              (seconds=2)
delay 末端自动回到 loop；loop.done → log("已完成 {runs} 次") → end(success)
wait_text.timeout → end(failed)
```

### 进入副本并点击按钮

```
start.out → window.focus.in (title=目标窗口)
window.focus.then → wait_image.in (asset="dungeon_enter.png")
wait_image.found → click.in
find_image.centerX → click.x；find_image.centerY → click.y
```

### 定期 AI 巡检

```
loop 内每 N 次：
compare(var.get("runs"), N, op="%") → branch.condition
branch.true → ai.judge.in (prompt="判断是否卡死/掉线", attachScreenshot=true)
ai.judge.fail → window.focus → ...恢复流程
```

## 6. 工具调用示例

```
list_node_types({ category: "图像识别" })
create_flow({ name: "每日刷副本", window_title: "游戏窗口标题" })
add_node({ flow_id, node_type: "control.loop", values: { maxIterations: 10, interval: 0.2 } })
add_node({ flow_id, node_type: "vision.wait_text", values: { query: "过关", timeout: 60 } })
connect_nodes({ flow_id, source_node: start_id, source_port: "out", target_node: loop_id, target_port: "in" })
connect_nodes({ flow_id, source_node: loop_id, source_port: "body", target_node: wait_id, target_port: "in" })
connect_nodes({ flow_id, source_node: wait_id, source_port: "found", target_node: count_id, target_port: "in" })
validate_flow({ flow_id })
```

## 7. 避免的坑

- 不要把循环体末端接回循环节点；引擎会自动回环。
- 不要给一个执行出口接多条线；只保留一条。
- 不要把数据输出接到执行输入，或把执行输出接到数据输入。
- 不要编造 `flow_id` / `node_id` / 素材名；只使用工具返回的真实值。
- 不要在用户没有明确要求时调用 `run_flow`；运行会真实操作窗口。
- 不要修改与用户需求无关的任务流。
- 目标窗口标题不确定时先调用 `list_windows`，让用户确认。
- 坐标不确定时先用 `capture_screenshot({ include_image: true })` 看图，或先让用户框选素材。
- AI 提问只支持文本；需要看图时用 AI 画面审查或让用户提供 OCR 关键词。
- AI 自主操作只支持点击，不支持输入文字/按键；复杂固定步骤用普通节点更稳。
- 编写高鲁棒性、可自愈、低延迟的复杂游戏任务流时，请先阅读工程设计规范：[DESIGN_PRINCIPLES.md](./dev/DESIGN_PRINCIPLES.md)。

---

## 8. v2 新特性使用指南

### 8.1 任务库分层与历史版本

- 左侧 **任务库** 按「游戏/项目 → 文件夹 → 任务流」组织；内置 **全局通用 (`global`)** 与 **工具箱 (`tools`)** 固定在底部不可删除。
- 任务流分为三种角色：**主任务流 (`main`)**（会以卡片形式出现在运行台，可直接配置策略并一键启动）、**子流程 (`sub`)**、**工具 (`tool`)**。
- 在编辑器中可直接将左侧任务库中的任意流程 **拖拽到画布**，自动生成绑定好的 `control.subflow` 调用节点。
- 每次保存、AI 修改或监督修复均按节流策略自动留存历史快照（单流最多 30 份），可在右侧 **流程配置 → 历史版本快照** 中随时一键恢复。

### 8.2 三层数据模型（运行策略 / 流程参数 / 状态变量）与安全表达式

- **运行策略 (`options` / `=opt.key` / `meo.opt`)**：在右侧 **流程配置 → 运行策略 (opt)** 定义每次启动前需要确认或频繁调整的决策（如抽奖策略三抽/两抽、本地客户端/云游戏分支、执行次数、阶段开关）及策略预设，**会在运行台主任务流卡片直接醒目展示**。
- **流程参数 (`params` / `=param.key` / `meo.param`)**：在右侧 **流程配置 → 流程参数 (param)** 定义低频修改的解耦常量（目标窗口标题、启动命令、OCR 关键词、识别区域、坐标点、相似度阈值、超时秒数及通用子流程入参）与校准预设；**运行台仅提供默认折叠的「流程参数 (N)」单行展开入口**，不干扰主策略界面。支持一键在运行策略与流程参数间互转，并自动重写 `opt.xxx` ↔ `param.xxx` 引用。
- **状态变量 (`variables` / `=vars.name` / `meo.vars`)**：运行期间由节点/脚本动态读写的计数器、布尔标记与临时结果。
- 节点参数、未连线数据输入及 `target.window_title` 均支持点击 **`ƒx`** 切换为动态表达式，以 `=` 开头（如 `=opt.pulls_per_round * opt.coins_per_pull`、`=opt.env == 'cloud' ? param.cloud_win : param.local_win`）；日志与文本模板支持 `{变量名}`、`{opt.key}`、`{param.key}` 与内联 `{= expr}`；也可使用 `var.option` / `var.param` / `var.get` 节点。
- 调用子流程（`control.subflow`）时，在 **传入配置项** 中可同时覆写下游子流程的运行策略与流程参数，实现全链路参数联动。

### 8.3 高速战斗反应器、多条件检测与中断监视器

- **高速反应器 (`control.reactor`)**：面向动作/战斗等高动态高频场景（1–120Hz）。每帧通过原生 `scan` 一次截屏并评估多条像素/色比/找色/模板/表达式规则，按优先级与冷却时间触发按键、长按（`hold_key`，退出或停止时自动释放防卡键）、组合键、点击或变量更新。
- **快速多条件检测 (`vision.multi_check`)**：单次截屏 + 一次原生 `scan` 完成多条件 `ANY/ALL` 判定，适合替代多节点串联。
- **截图模式基准测试**：在 **设置 → 性能与基准** 中可对目标窗口一键对比 `printwindow` / `bitblt` / `screen` 的单帧耗时，高速战斗场景推荐开启 `BitBlt`（若无黑屏帧）。
- **中断监视器 (`watchers`)**：在流程配置中为顶层流程配置全局监视器（如断线重连/突发弹窗），引擎在步骤间隙按设定间隔统一检测并在命中后调用处理子流程。

### 8.4 AI 一键构建与 AI 运行监督审查

- 点击顶部 **✨ AI 助手** 并打开 **向导图标**，选择目标项目、文件夹并描述需求，AI 将调用 `build_flow` 一次性生成带自动布局与策略配置项的完整任务流。
- 在 **设置 → AI 监督默认** 或单个流程的 **流程配置 → AI 运行监督** 中开启看门狗，支持卡死超时、关键变量无进展、异常爆发、定时巡检与失败自动触发；也可在自愈分支中放置 **`ai.request_review`** 节点主动呼叫 AI。
- 审查结果统一汇总在左侧 **AI 审查** 面板，支持查看诊断报告、人类可读的修改建议列表，以及一键 **应用修复**（自动备份历史快照）或 **忽略**。

### 8.5 蓝图 + 代码双引擎、代码块节点与自定义节点

- **代码块节点 (`code.script` / `code.expr_node`)**：在左侧 **节点库 → 代码与扩展** 中拖拽到蓝图画布，即可在受控 `node:vm` 沙箱中使用 `async/await` 与 `meo.*` SDK（`meo.click / key / holdKey / scan / checkPixels / colorRatio / findImage / ocr / readNumber / runSubflow / opt / vars / sleep / log`）。所有异步调用自动响应暂停、停止与试运行，长按按键退出时自动释放。
- **可复用自定义节点 (`custom.*`)**：点击节点库右上角 **「+ 自定义」**（或让 AI 调用 `save_custom_node`），即可封装带自定义执行出口、数据引脚、参数与 JS 实现的专属节点，持久化保存在 `data/custom-nodes/` 并实时出现在节点库中供所有蓝图复用。
- **MeoScript 纯脚本任务流与蓝图代码 (DSL)**：
  - 在右侧 **流程配置 → 执行模式** 可将任务流切换为 **MeoScript 代码脚本 (`script`)**，直接用代码编写完整任务流，同时完整复用主流程 `options` 策略配置项、运行台卡片、AI 监督与子流程双向互调（蓝图调脚本 / 脚本调蓝图）。
  - 对于可视化蓝图流程，可在编辑器顶栏切换 **「画布 / 代码」**，将蓝图导出为可读的 **FlowBuilder DSL** 代码进行批量编辑后一键编译回蓝图。




### 8.6 后台无感运行、遮挡点击穿透与多任务流并行

- 在右侧 **流程配置 → 运行通道、后台与防遮挡**（或运行台卡片右下角通道下拉框、单个 `input.*` 节点的 `输入通道` 属性）可按需选择三种通道：
  1. **后台窗口消息 (`background_msg`)**向落点处的子窗口投递 Win32 消息，不置顶、不占用真实鼠标。请保持目标窗口未最小化。**「检查后台截屏（不发送输入）」** 和 `probe_window_background` 只检查窗口信息与 PrintWindow 黑帧特征，未测试后台输入（`input_tested=false`）。非黑帧也可能只有窗口边框。先核对目标内容，再在允许操作的界面用可撤销动作确认应用响应和前台焦点。不要根据候选通道自动切回前台。
  2. **浏览器 / 云游戏后台 (`cdp`)**：启动 Chrome/Edge 时附带 `--remote-debugging-port=9222`，填写调试地址与标签页匹配词（可点击 **「探测可用浏览器标签页」** 或调用 `list_cdp_targets`），即可以原生可信事件在后台操控网页/云游戏，100% 遮挡穿透且支持多标签并行。
  3. **前台物理键鼠 + 防遮挡保护 (`foreground`)**：面向锁死 RawInput/DirectInput 的原生 3D 端游，点击/拖拽前通过 `WindowFromPoint` 校验落点是否被其他窗口遮挡；被置顶窗口遮挡时默认启用 **`penetrate_msg`（自动穿透投递）**，也可切换为 **`topmost_raise`（瞬时置顶穿透）** 或 **`skip_error`（安全拦截报错）**，防止误触上方窗口。
- **多任务流并行**：不同目标窗口（或不同 CDP 标签页）的后台任务流可直接同时启动并行运行，互不抢鼠标、互不干扰；运行台会并行展示每个活跃任务的独立控制条，底部日志面板支持按任务筛选日志、执行轨迹与运行变量，AI 监督看门狗也会同步巡检所有并行运行中的任务。

#### 8.6.1 先验收后台画面，再验收后台点击

- 要在遮挡时识别窗口，可以用 `meo.scan(checks,{mode:"wgc",ephemeral:true})`。窗口应保持未最小化。返回的 `requested_backend` 和 `effective_backend` 表示请求与实际采集通道，`fallback_reason` 解释回退。选择 `wgc_hdr` 时检查 `hdr_to_sdr`。原生 WGC 区域扫描失败会报错。自动或普通窗口截图路径发生回退时应复核画面。
- WGC 的 `source_frame` 包含会话 `session`、序号 `seq`、系统相对时间 `timestamp_ms`、帧龄 `age_ms`、复用标记 `reused` 和首帧标记 `cold_start`。静态窗口可重复取到同一帧。只在同一会话的序号和源时间都推进时累计新证据。更换来源、尺寸或会话后重新采基线。无帧元数据的路径返回 `null`，无法证明每次读取都是新帧。状态页和 `get_ai_status` 的 `readiness.capture` 只读上次记录。
- 需要关闭模拟激活消息时，在本机蓝图「鼠标点击」节点选择后台窗口消息，关闭模拟激活，或者使用 `await meo.click(x,y,{mode:"background_msg",activate:false})`。默认保持原有的模拟激活行为。传入 false 和其它通道冲突时会在投递前拒绝。后台通道需要绑定目标窗口。 旧脚本的 `inputMode` 和 `input_mode` 仍可用，同时传入多种写法时值必须一致。
- `posted` 表示消息是否成功进入队列。核对 `targetHwnd`、`localX`、`localY`、`foregroundChanged` 和 `cursorChanged`。这些采样只能比较起点和终点。应用仍可能自行激活。效果字段 `effect:"unverified"` 提醒调用者独立检查目标。投递回执未知时先核实，禁止自动补点。
- MCP 中先检查 `get_handoff_context` 返回的 `capabilities.background_click_probe`，再在可恢复的界面中使用 `probe_action_effect` 或 `explore_action`。后台单击的参数为 `{execution_mode:"local",action:"click",input_mode:"background_msg",activate:false,hwnd,x,y}`。普通只读探测使用 `probe_window_background`。完整示例见配方 `background_click_once`。

#### 8.6.2 Android 设备和多屏来源

1. 在设置的「通知与后端」中探测设备。也可以用 MCP `probe_adb_target({transport:"server"})` 列表查询，再附 `serial`、`packageName`、整数 `userId` 验证目标。任务必须显式绑定这三项，旧脚本需要补齐。CLI 模式可配置本地 `adbPath`，探针只用 PATH 中的 adb 或已运行的本机服务。
2. 选用「Android 设备操作」节点 `window.device`。目标配置可加 `taskId`、`activity`、逻辑输入屏 `displayId`、十进制字符串形式的采集屏 `physicalId`。两个编号不能互换。所有坐标以设备原始像素计。仅支持能够核实活动用户、任务、本地屏映射且视口尺寸相同的系统。遇到不同格式、屏幕切换或断开，停止并重新检查。
3. 操作 `inspect` 用空对象，`scan` 用 `{"checks":[...]}`。写操作从前序核验或检测节点的 `source` 连到 `expected`。点击参数为 `x,y`，滑动为 `x1,y1,x2,y2,durationMs`，按键为 `keyCode`，文本为 `text`。写操作成功只表示命令投递。先用画面判断目标状态，再继续。
4. 高频检测使用脚本。下例依赖流程参数，保持本机模式。先用只读配方 `adb_bound_scan` 验证。检测接受 1–512 个带唯一 id 的单帧静态规则，不含声音、光标、时序差分或表达式。

```js
if (meo.dryRun) return
const device = meo.device.createBackend("adb", {
  serial: meo.param.serial, packageName: meo.param.packageName,
  userId: meo.param.userId, transport: "server", timeoutMs: 5000
})
try {
  const frame = await device.scan([
    { id: "pixel", kind: "pixels", points: "10,10,#ffffff,15" },
    { id: "mark", kind: "color_ratio", region: "0,0,80,50", color: "#406080", tolerance: 12 }
  ])
  meo.log(JSON.stringify(frame.timing))
  return frame.results
} finally {
  await device.release()
}
```

- 直连后端只在本机实跑。默认 `transport:"cli"`。选择 `"server"` 后复用本机 5037 上已运行的服务，每次请求独立选定目标，避免反复启动命令行。超时范围 100–60000 毫秒，默认 15000。不会自动换通道。脚本最多同时持有 8 个会话，必须串行操作同一会话。
- `await device.inspect()` 读取来源。用 `device.input.click/drag/key/text` 发送对应操作，参数按上面的顺序传递。滑动 50–60000 毫秒，默认 300。按键支持 0–65535 或 KEYCODE_ 名称，文本支持 1–512 个可打印 ASCII 字符，不含字面 %s。`device.capture()` 的每个 captureId 用 `await device.release(id)` 显式释放，`device.scan()` 自行释放。截图按实例限制为 8 张和 128 MiB，另受全局缓存预算约束。
- 通过 `await device.status()` 查询来源、回执、绑定是否失效、未释放截图数和计时。`timing` 包含 guardMs、actionMs、verifyMs 与 totalMs，采集的 captureMs、importMs、scanMs、releaseMs 已计入 actionMs。`readiness.adb` 是最近一次任务设备操作的独立摘要，不含串号。系统健康查询不主动连接设备。 `import_backend` 为 `binary`（原生二进制直传）、`base64`（旧版助手兼容模式，显示降级）或 `null`（尚未导入）。该路径随原生进程自动协商，没有用户开关。单张编码图像最多 32 MiB，待处理图像队列上限 64 MiB。分享包默认清理设备绑定及项目服务启动信息，导入后要在本机重新配置。
- 选择 `frameSource:"adapter"` 时，另填 `adapterId` 指向当前项目已经启动的本地渲染服务。只允许带端口的 HTTP 回环地址 127.0.0.1 或 [::1]。引擎向 `/v1/frame` 发 POST JSON `{requestId,source}`。服务必须独立核对目标并抓取新帧，无法核实时应拒绝请求。返回 200、Content-Type 为 image/png、Content-Length 不超过 32 MiB。X-Meo-Request 返回本次请求编号，X-Meo-Source 返回实测完整来源 JSON 的 UTF-8 base64url。来源和尺寸必须匹配。不会启动服务、跟随重定向或改抓其他屏。设备插件与原生依赖由项目独立维护。

### 8.7 全局紧急快捷键与拟人化防检测输入

- **OS 级全局快捷键**：
  - 默认绑定：**`F9`** 暂停 / 继续当前任务、**`F10`** 停止当前活动任务、**`Ctrl+F10`** 紧急停止全部并行任务。
  - 由原生 `winhelper.exe` 独立后台线程通过 `GetAsyncKeyState` 直接监听（不依赖窗口焦点），触发停止时同步递增中断序列号立即打断正在执行的前台鼠标移动/拖拽轨迹，避免高频键鼠占用导致无法点停。
  - 可在 **设置 → 快捷键与拟人** 中开关或点击输入框直接按下新组合键重新录制。
- **拟人化防检测输入模拟 (`humanize`)**：
  - 全局默认关闭（`off`），确保既有精准像素校准流程零影响；可在 **设置 → 快捷键与拟人** 设置全局档位（`light` / `medium` / `heavy` / `custom`），也可在单个流程的 **流程配置 → 运行通道、后台与防遮挡 → 拟人化防检测策略** 中单独覆写。
  - 涵盖五项拟人维度：截断高斯分布 2D 随机落点偏移（自动钳制在窗口客户区内）、按键/点击按住时长波动、步骤等待与重试间隔波动、操作前人类反应延时、前台三次贝塞尔曲线轨迹（带末段减速与轻微手抖）以及后台/CDP `hover` 逼近步。
  - `input.click` / `input.click_until` / `input.drag` / `input.drag_until` 均新增 `jitterPx` 参数（`-1` 跟随策略、`0` 强制精准不偏移、`>0` 自定义最大像素半径），高速反应器 `control.reactor` 自动跳过前延时以保持低延迟帧率。
