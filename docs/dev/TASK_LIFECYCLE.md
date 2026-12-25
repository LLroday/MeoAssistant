# 任务生命周期与批量工作

## 六问门禁

1. 跨场景。批量导出文档、界面回归测试与多窗口日常任务都要求明确目标、结果和可续跑范围。
2. 观察层只读信号并返回来源，策略层决定条件，执行器复核输入目标，存储层保留修订、断点和证据，表格与包格式交给适配器。
3. 引擎仅接收通用数据。目标名称、按键、素材和用户规则来自项目配置，禁止复制到通用模板。
4. 新手通过示教、计划与报告操作。作者可编辑草稿，预览不需要真实输入，人工验收必须标明来源。
5. 运行入口、MCP、帮助、校验与测试同步。工具既要能被发现，也要能在错误输入时给出可执行提示。
6. 使用已有感知、实时控制器、运行准入、队列、历史、回放和图谱。优先扩展已有接口，公共逻辑独立拆分，避免新增同义 SDK。

## 验证方案

按优先级先验证示教、成果、恢复与预演，再验证离线回放、图谱、策略、调度和分享，最后验证批量办公与控件。模拟输入只能验证调用契约。实际可靠性需单独的正负样本、用户授权的目标窗口与端到端证据。

## 从样本到验收

普通用户入口见[使用手册](../MANUAL.md)。开发代理可通过 `get_engine_guide({topic:"task_lifecycle"})` 查看同一组入口。

| 目的 | 约定 | 回归用例 |
|---|---|---|
| 示教 | `get_demo_recording` 用 frame_indices 取图。手工标注优先于时间窗，未知不计分。先 evaluate_sensors_on_demo，再 generate_flow_from_demo。真实草稿限单次按键或点击，至多 12 步。示教只提供相关性。 | demo-draft、multimodal-engine |
| 目标核实 | `flow.spec.acceptance_rules` 支持 variable、artifact 和 manual。成功运行且所有必要证据均通过才显示 passed。未设置、干跑或回放显示 unchecked。人工核实通过报告界面提交一次，缺失或失败证据不能升级为已验证。 | run-acceptance |
| 预演与补跑 | `run_auto_task` 用 plan_only 只读展开。待核实的重复项逐个显式选择 skip 或 retry，携带最新 resume_plan_id。进度记录在本机，跨周期或依赖修订变化使旧计划失效。旧单次已知失败保留原重试策略，未知项不会自动重发。路由测试默认干跑，实跑必须复核目标会话并经过设备准入。 | auto-task-recovery、queue-ownership、route-test-session |
| 离线对照 | `compare_flow_offline` 选历史修订和 1 至 8 张 PNG/JPEG 或历史错误帧。单张上限 6 MiB，合计 16 MiB。同帧比较静态色彩、检查组和反应器，保留未覆盖项。历史图片可能被缩放，模板素材使用当前版本。 | offline-comparison |
| 适配 | `adapt_ui_graph` 选择同尺寸参考图，最多 12 个屏幕。先预评估命中和干扰，再用预览令牌应用统一平移。动态依赖只列可能影响。[图谱说明](UI_GRAPH_ADAPTATION.md) | ui-graph-adaptation |
| 实时策略 | 编辑器在有边界标记的脚本区间生成普通脚本，复用 meo.rt.createController。条件、轨道、抢占、冷却和效果回执可核查。起始为观察模式。受影响的脚本块被手改时拒绝覆盖。 | realtime-policy-editor |
| 排期 | `list_auto_tasks({include_schedule:true})` 估算 24 小时内最多 1500 项。前台、子会话、其他资源分开报告。排期不是设备预留。conflict_policy 可设 fail、skip、wait，等待 1 至 86400 秒，受理后不重发。 | schedule-forecast |
| 办公 | `table_batch` 先读列、设唯一键和映射，确认后建手动队列。逐行结果只导出摘要，修正时只重建已知失败行。[表格说明](TABLE_BATCH.md) | table-batch |
| 原生控件 | `inspect_ui_controls` 查询显式 HWND，`vision.ui_control` 支持本机非 CDP 窗口。严格坐标输出，拒绝歧义。限低频读取。[控件说明](UI_AUTOMATION.md) | ui-automation |

## 可回滚导入

完整包和轻量任务使用同一入口。预览在隔离的暂存目录运行正式导入器，禁用调度和自定义节点注册。只接受 user-data/ 下的包内数据文件，外部文件按长度和摘要校验。已有值按同名键保留，方案仅合并兼容字段。稳定的步骤 ID 与目标、重复数共同决定可否保留设置。升级不能自动证明旧目标已达成。

- `preview_bundle` 返回变更清单、依赖、环境和受影响队列。每个实例保留一份五分钟预览。新增调度默认关闭，已有调度遇未决问题先停用并复核。
- `apply_bundle` 需要 preview_id 和 confirm。确认时核对版本、运行准备、执行和收尾状态。在修改前保留原文件和恢复标记。异常中断后启动时先恢复，再载入调度。旧版直接导入 HTTP 接口为兼容保留，不提供这组预览和回滚保证。
- `get_bundle_rollback` 返回最近一次可回滚变更。核对后调用 `undo_bundle` 并附 rollback_id 与 confirm。仅保留最近一次导入，后续编辑或进度写入使该批回滚失效。恢复点不能代替独立备份。
- 回归用例见 bundle-changes 和 lifecycle-surface，含半途磁盘失败、启动恢复、过期定时、活动准入、错误依赖及文件冲突。

## 本机连接和交接

设置页自检启动与配置相同的本机 MCP 入口，逐项核对版本、清单和认证后的实例标识。结果只在本次实例存活期间保留。此测试不能证明某个外部客户端已更新其私有配置。客户端可直接运行 `get_handoff_context` 比对实例，增加 flow_id 读取最近目标、限制、证据和下一项最小检查。接手时仅搜索最近 100 份运行报告，按任务流修订匹配成功实跑。参数、外部文件、依赖及现场仍需单独核实。回归覆盖见 lifecycle-surface 和打包自检。
