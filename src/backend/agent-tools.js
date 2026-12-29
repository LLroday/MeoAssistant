'use strict';

const { TOOL_SCHEMAS } = require('./tools');

/**
 * Built-in Agent Tool Registry & Permission Gate.
 *
 * Architectural lessons distilled (clean-room native implementation):
 * - On-demand tool group loading reduces per-turn tool schema overhead from ~70KB (113 tools)
 *   to ~10KB (~18 core tools), dramatically improving weak-model accuracy and prompt cache stability.
 * - Strict Plan / Act mode separation + granular approval policy (inspired by Cline / Roo Code).
 */

const EXCLUDED_AGENT_TOOLS = new Set([
  'reload_engine',
  'list_agent_tasks',
  'get_agent_task',
  'complete_agent_task',
  'submit_review_result',
]);

const CORE_READ_TOOLS = [
  'get_handoff_context',
  'get_engine_guide',
  'search_sdk',
  'list_recipes',
  'get_recipe',
  'list_projects',
  'list_flows',
  'get_flow',
  'read_flow_script',
  'list_windows',
  'list_assets',
  'get_ai_status',
  'get_ocr_status',
  'search_project_knowledge',
  'get_project_knowledge',
  'list_ui_graphs',
  'get_ui_graph',
  'capture_screenshot',
  'inspect_screen_region',
  'validate_flow',
];

const CORE_ACT_TOOLS = [
  'create_script_flow',
  'patch_flow_script',
  'update_flow_script',
  'build_flow',
  'apply_ops',
  'set_flow_spec',
  'upsert_project_knowledge',
  'handoff_to_external_agent',
];

const TOOL_GROUPS = {
  live_run: {
    id: 'live_run',
    label: '实机运行、盯屏与历史回滚',
    desc: '启动/暂停/停止任务流、watch_run 实时盯屏截图、性能画像、实机自愈会话与历史快照回滚',
    tools: [
      'run_flow', 'watch_run', 'capture_run_screenshot', 'pause_run', 'resume_run', 'stop_run', 'toggle_sentinel_trigger',
      'get_run', 'get_run_perf', 'get_run_report',
      'start_live_debug', 'get_live_debug_session', 'record_debug_round', 'complete_live_debug',
      'list_flow_history', 'restore_flow_history', 'request_review', 'list_reviews', 'apply_review',
    ],
  },
  explore_vision: {
    id: 'explore_vision',
    label: '实机探针、离线视觉/沙盒实验室与素材切图',
    desc: 'explore_action 试探操作、probe_action_effect 因果测速、test_vision_offline 多图正负样本批测、eval_flow_snippet 只读脚本沙盒试跑、evaluate_scan_on_capture 单图校验、save_asset_from_capture 无损切图与素材袋读取',
    tools: [
      'explore_action', 'probe_action_effect', 'test_vision_offline', 'eval_flow_snippet', 'evaluate_scan_on_capture', 'save_asset_from_capture',
      'probe_window_background', 'probe_adb_target', 'list_cdp_targets', 'inspect_ui_controls', 'ui_control_action', 'compare_flow_offline',
      'list_collections', 'get_collection', 'promote_collection_item', 'save_extracted_config',
    ],
  },
  ui_graph_edit: {
    id: 'ui_graph_edit',
    label: '界面路由图谱编辑与验收',
    desc: '创建/维护项目界面路由图、节点/边/参考图管理、混淆矩阵离线体检与路由测试',
    tools: [
      'create_ui_graph', 'update_ui_graph', 'delete_ui_graph', 'adapt_ui_graph',
      'upsert_ui_screen', 'save_ui_screen_ref', 'merge_ui_screens', 'delete_ui_screen',
      'upsert_ui_edge', 'delete_ui_edge',
      'validate_ui_graph', 'test_ui_route', 'start_ui_graph_recording', 'stop_ui_graph_recording',
    ],
  },
  blueprint_nodes: {
    id: 'blueprint_nodes',
    label: '蓝图细粒度节点与自定义节点',
    desc: '查询全量节点类型目录、单步增删改蓝图节点/连线/变量、DSL 编译与自定义复合节点',
    tools: [
      'list_node_types', 'add_node', 'update_node', 'delete_node',
      'connect_nodes', 'delete_edge', 'add_variable', 'delete_variable',
      'compile_flow_dsl', 'list_custom_nodes', 'save_custom_node', 'delete_custom_node',
    ],
  },
  flow_management: {
    id: 'flow_management',
    label: '项目、任务流与配置项管理',
    desc: '创建/更新项目、管理任务流元数据/options/params/settings、复制/移动/删除任务流及全量知识列表',
    tools: [
      'create_project', 'update_project', 'create_flow', 'move_flow', 'sync_catalog',
      'set_flow_options', 'set_option_values', 'set_flow_params', 'set_param_values',
      'update_flow_settings', 'update_flow', 'duplicate_flow', 'delete_flow',
      'list_project_knowledge', 'delete_project_knowledge',
      'preview_bundle', 'apply_bundle', 'get_bundle_rollback', 'undo_bundle',
      'review_bundle_export', 'export_bundle',
    ],
  },
  auto_tasks: {
    id: 'auto_tasks',
    label: '自动任务队列与 Windows 子会话',
    desc: '创建/编排一条龙自动任务队列、触发运行与管理 Windows 隔离真后台子会话',
    tools: [
      'list_auto_tasks', 'create_auto_task', 'update_auto_task', 'delete_auto_task', 'run_auto_task', 'set_auto_task_profile', 'table_batch',
      'get_child_session_status', 'connect_child_session',
    ],
  },
  demo_benchmark: {
    id: 'demo_benchmark',
    label: '多模态示教录制与基准对照',
    desc: '录屏+进程独占音频+键鼠示教录制、触发器离线挖掘、传感器评测与基线 A/B 对比',
    tools: [
      'start_demo_recording', 'stop_demo_recording', 'get_demo_recording_status',
      'list_demo_recordings', 'get_demo_recording',
      'evaluate_sensors_on_demo', 'analyze_demo_triggers', 'generate_flow_from_demo',
      'save_baseline_benchmark', 'list_baseline_benchmarks', 'compare_run_with_baseline',
    ],
  },
};

const READ_ONLY_TOOLS = new Set([
  'preview_bundle', 'get_bundle_rollback', 'compare_flow_offline', 'inspect_ui_controls',
  'review_bundle_export',
  ...CORE_READ_TOOLS,
  'load_tool_group',
  'ask_user',
  'watch_run',
  'capture_run_screenshot',
  'get_run',
  'get_run_perf',
  'get_run_report',
  'get_live_debug_session',
  'list_flow_history',
  'list_reviews',
  'evaluate_scan_on_capture',
  'test_vision_offline',
  'eval_flow_snippet',
  'web_fetch',
  'probe_window_background',
  'probe_adb_target',
  'list_cdp_targets',
  'list_collections',
  'get_collection',
  'validate_ui_graph',
  'list_node_types',
  'list_custom_nodes',
  'list_project_knowledge',
  'list_auto_tasks',
  'get_child_session_status',
  'get_demo_recording_status',
  'list_demo_recordings',
  'get_demo_recording',
  'evaluate_sensors_on_demo',
  'analyze_demo_triggers',
  'list_baseline_benchmarks',
  'compare_run_with_baseline',
]);

const LIVE_EXEC_TOOLS = new Set([
  'run_flow',
  'pause_run',
  'resume_run',
  'stop_run',
  'toggle_sentinel_trigger',
  'explore_action',
  'probe_action_effect',
  'ui_control_action',
  'test_ui_route',
  'run_auto_task',
  'connect_child_session',
  'start_demo_recording',
  'stop_demo_recording',
  'start_ui_graph_recording',
  'stop_ui_graph_recording',
]);

// Only true entity deletions belong in DESTRUCTIVE_TOOLS; node/edge/variable edits are
// reversible via automatic pre-turn flow snapshot checkpoints and stay normal `write`.
const DESTRUCTIVE_TOOLS = new Set([
  'delete_flow',
  'delete_project_knowledge',
  'delete_custom_node',
  'delete_auto_task',
  'delete_ui_graph',
  'delete_ui_screen',
  'delete_ui_edge',
]);

const FLOW_MUTATING_TOOLS = new Set([
  'generate_flow_from_demo',
  'create_script_flow',
  'patch_flow_script',
  'update_flow_script',
  'build_flow',
  'apply_ops',
  'update_flow',
  'set_flow_spec',
  'set_flow_options',
  'set_option_values',
  'set_flow_params',
  'set_param_values',
  'update_flow_settings',
  'add_node',
  'update_node',
  'delete_node',
  'connect_nodes',
  'delete_edge',
  'add_variable',
  'delete_variable',
  'compile_flow_dsl',
  'restore_flow_history',
  'apply_review',
]);

const META_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'load_tool_group',
      description: '按需激活更多引擎工具组（为节省 Token，默认仅加载核心工具）。可一次传多个组名：live_run（实机运行/盯屏/回滚）、explore_vision（实机探针/离线视觉评测/切图/素材袋）、ui_graph_edit（界面路由图编辑与测试）、blueprint_nodes（蓝图细粒度节点/自定义节点）、flow_management（项目/流元数据与配置项管理）、auto_tasks（自动任务队列/子会话）、demo_benchmark（示教录制与基线对比）。',
      parameters: {
        type: 'object',
        properties: {
          groups: {
            type: 'array',
            items: {
              type: 'string',
              enum: Object.keys(TOOL_GROUPS),
            },
            description: '要加载的工具组 ID 列表',
          },
        },
        required: ['groups'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description: '遇到不确定的游戏机制、需求偏好、或 Plan 模式下方案就绪需要用户拍板时，暂停并向用户发起清晰提问（可选附带快捷选项按钮）。切勿盲猜未证实机制。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: '简洁明确的中文问题' },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: '可选 2~5 个快捷选项，方便用户一键选择（用户始终可自由输入）',
          },
        },
        required: ['question'],
      },
    },
  },
];

const SCHEMA_BY_NAME = new Map(
  TOOL_SCHEMAS
    .filter((t) => t?.function?.name && !EXCLUDED_AGENT_TOOLS.has(t.function.name))
    .map((t) => [t.function.name, t]),
);

function getToolRisk(name, args = {}) {
  const n = String(name || '');
  if (n === 'table_batch' && ['preview','export_results','export_failed'].includes(args.action)) return 'read';
  if (n === 'adapt_ui_graph') return ['preview','history'].includes(args.mode) ? 'read' : 'destructive';
  if (n === 'apply_bundle' || n === 'undo_bundle' || n === 'export_bundle') return 'destructive';
  if (n === 'run_auto_task' && args.plan_only === true) return 'read';
  if (n === 'generate_flow_from_demo' && args.save !== true) return 'read';
  if (n === 'test_ui_route' && args && args.dry_run !== false) return 'read';
  if (n === 'run_flow' && args && args.dry_run === true) return 'read';
  if (READ_ONLY_TOOLS.has(n)) return 'read';
  if (DESTRUCTIVE_TOOLS.has(n)) return 'destructive';
  if (LIVE_EXEC_TOOLS.has(n)) return 'live_exec';
  return 'write';
}

function getActiveToolSchemas({ mode = 'act', activeGroups = [], enableWebFetch = false } = {}) {
  const isPlan = mode === 'plan';
  const names = new Set(CORE_READ_TOOLS);
  if (enableWebFetch) names.add('web_fetch');
  if (!isPlan) {
    for (const n of CORE_ACT_TOOLS) names.add(n);
  }
  for (const gid of activeGroups || []) {
    const grp = TOOL_GROUPS[gid];
    if (!grp) continue;
    for (const n of grp.tools) {
      if (isPlan && !READ_ONLY_TOOLS.has(n)) continue;
      names.add(n);
    }
  }
  // Keep deterministic alphabetical order after meta tools to maximize prompt prefix caching!
  const out = [...META_TOOLS];
  for (const n of [...names].sort()) {
    const sch = SCHEMA_BY_NAME.get(n);
    if (sch) out.push(sch);
  }
  return out;
}

function checkToolPermission({
  name,
  args = {},
  mode = 'act',
  approvalPolicy = 'auto_read_confirm_exec',
  sessionApprovedCategories = new Set(),
  sessionApprovedTools = new Set(),
}) {
  const risk = getToolRisk(name, args);
  if (mode === 'plan' && risk !== 'read') {
    return {
      allowed: false,
      needsApproval: false,
      risk,
      reason: `当前处于「规划模式 (Plan)」，禁止执行修改或实机操控工具 ${name}。请先完成只读调研并向用户输出完整方案，待用户确认后切换为「执行模式 (Act)」再动手。`,
    };
  }
  if (risk === 'read') {
    return { allowed: true, needsApproval: false, risk };
  }
  if (sessionApprovedTools.has(name) || sessionApprovedCategories.has(risk)) {
    return { allowed: true, needsApproval: false, risk };
  }
  if (approvalPolicy === 'full_auto') {
    return { allowed: true, needsApproval: false, risk };
  }
  if (approvalPolicy === 'auto_all') {
    if (risk === 'destructive') {
      return {
        allowed: false,
        needsApproval: true,
        risk,
        reason: `删除类操作 (${name}) 涉及不可逆数据变更，需人工确认`,
      };
    }
    return { allowed: true, needsApproval: false, risk };
  }
  if (approvalPolicy === 'confirm_all_writes') {
    return {
      allowed: false,
      needsApproval: true,
      risk,
      reason: risk === 'destructive'
        ? `删除操作 (${name}) 需确认`
        : (risk === 'live_exec' ? `实机操控/运行 (${name}) 需确认` : `写入修改 (${name}) 需确认`),
    };
  }
  // Default: auto_read_confirm_exec -> read & reversible flow edits auto-run (guarded by checkpoints);
  // live OS/game execution & destructive deletions require user approval!
  if (risk === 'live_exec' || risk === 'destructive') {
    return {
      allowed: false,
      needsApproval: true,
      risk,
      reason: risk === 'destructive'
        ? `删除操作 (${name}) 需人工确认`
        : `即将执行实机操控/运行 (${name})，可能接管游戏窗口或键鼠，请确认放行`,
    };
  }
  return { allowed: true, needsApproval: false, risk };
}

function toolGroupCatalogPrompt(activeGroups = []) {
  const activeSet = new Set(activeGroups || []);
  return Object.values(TOOL_GROUPS)
    .map((g) => `- \`${g.id}\` (${activeSet.has(g.id) ? '已加载' : '未加载'}): ${g.label} — ${g.desc}`)
    .join('\n');
}

module.exports = {
  TOOL_GROUPS,
  CORE_READ_TOOLS,
  CORE_ACT_TOOLS,
  READ_ONLY_TOOLS,
  LIVE_EXEC_TOOLS,
  DESTRUCTIVE_TOOLS,
  FLOW_MUTATING_TOOLS,
  META_TOOLS,
  getToolRisk,
  getActiveToolSchemas,
  checkToolPermission,
  toolGroupCatalogPrompt,
};
