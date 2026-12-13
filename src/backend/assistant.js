'use strict';

const { nodeTypes } = require('../shared/nodes');
const { TOOL_SCHEMAS, MUTATING, toolResultText } = require('./tools');

function trimValue(value, n = 200) {
  if (typeof value === 'string') {
    return value.length <= n ? value : `${value.slice(0, n)}…`;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((v) => trimValue(v, n));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      out[k] = trimValue(v, n);
    }
    return out;
  }
  return value;
}

function flowBrief(flow) {
  const nodes = (flow.nodes || []).slice(0, 200).map((n) => ({
    id: n.id,
    type: n.type,
    title: n.title || '',
    values: trimValue(n.values || {}),
  }));
  const edges = (flow.edges || []).slice(0, 400).map((e) => ({
    from: `${e.source}.${e.sourceHandle}`,
    to: `${e.target}.${e.targetHandle}`,
    id: e.id,
  }));
  return {
    id: flow.id,
    name: flow.name,
    description: flow.description,
    project: flow.project,
    folder: flow.folder,
    kind: flow.kind,
    target: flow.target,
    options: flow.options || [],
    option_values: flow.option_values || {},
    params: flow.params || [],
    param_values: flow.param_values || {},
    variables: flow.variables || [],
    watchers: flow.watchers || [],
    supervisor: flow.supervisor || {},
    nodes,
    edges,
  };
}

function nodeCheatsheet() {
  const groups = new Map();
  for (const m of nodeTypes()) {
    if (!groups.has(m.category)) groups.set(m.category, []);
    groups.get(m.category).push(`${m.type}=${m.title}`);
  }
  const lines = [];
  for (const [cat, items] of groups.entries()) {
    lines.push(`- ${cat}: ${items.join('，')}`);
  }
  return lines.join('\n');
}

function buildSystemPrompt(flow, projects, currentProjectId, hasScreenshot) {
  const brief = flow ? JSON.stringify(flowBrief(flow)) : '（当前没有打开任务流）';
  const projSummary = (projects || []).map((p) => `${p.id}(${p.name}, kind=${p.kind}, win="${p.window_title || ''}", folders=[${(p.folders || []).join(',')}])`).join('；');

  return `你是「妙妙助手（Meo Assistant）」全游戏自动化引擎的内置 AI 架构师，帮助用户用可视化节点、配置项与高速反应器搭出健壮、可复用的游戏自动化任务流。

工作规则：
1. 用户要求创建/修改任务流时，直接调用工具完成，不要只给文字方案。
2. **按需自查与套用配方**：动笔前可调用 \`get_engine_guide\`、\`search_sdk\`、\`list_recipes\` / \`get_recipe\` 查询精确 \`meo.*\` 函数签名、参数与经典模板，严禁凭记忆编造 API 或节点属性。**优先使用 \`build_flow\`（蓝图）或 \`create_script_flow\`（MeoScript）一次性创建**，修改已有流程优先使用 **\`apply_ops\`** 原子批量提交。
3. 接线从 control.start 的 out 端口开始。执行端口只能接执行输入（target_port 固定为 "in"）；数据输出接数据输入。循环体末端无需接回循环节点，提前退出用 control.break_loop。
4. 只能用 list_assets 返回的真实素材文件名；缺素材时留空并提醒用户上传/框选截图。
5. 每次修改后调用 validate_flow，把所有 error 修掉。常规修改不要擅自调用 run_flow；但当用户明确要求「实机运行调试 / 盯屏审查直到跑通」时，应使用 start_live_debug → run_flow → watch_run（实时看图抓卡点）→ 修复并 validate_flow → record_debug_round → 再次 run_flow 复测的闭环，直到跑通后 complete_live_debug。
6. 最终用简洁中文总结：在哪个项目/文件夹下改了哪些节点、配置项或连线，以及还需用户补充的参数。不要输出大段 JSON。

任务库项目列表（当前选中项目：${currentProjectId || 'global'}）：
${projSummary || 'global(全局通用)；tools(工具箱)'}

三层数据模型与表达式系统（务必严格区分，切勿混用）：
- **1. 运行策略（\`options\` / \`=opt.key\` / \`{opt.key}\`）**：仅放每次启动前需用户确认或高频修改的关键决策（如三抽/两抽策略、本地客户端/云游戏分支、本次执行轮数、阶段开关）及 \`option_presets\` 策略预设。**会在运行台卡片直接醒目展示**，主任务流通常保持 0–5 项精简清晰。
- **2. 流程参数（\`params\` / \`=param.key\` / \`{param.key}\`）**：用于解耦节点的低频维护常量（如目标窗口标题、启动命令、OCR 识别文字/正则、识别区域 \`region\`、校准点击坐标、相似度阈值、超时秒数、通用子流程入参）及可选 \`param_presets\`。**运行台默认折叠收纳为单行入口**，切勿把这些校准常量塞进 \`options\`！
- **3. 状态变量（\`variables\` / \`=vars.name\` / \`{name}\`）**：运行期间由节点/脚本动态读写的内存状态（计数器、布尔旗标、临时快照等）。
- 任意节点属性、未连线数据输入及 \`target.window_title\` 均支持 \`=表达式\`（如 \`=opt.env == 'cloud' ? param.cloud_win : param.local_win\`）；日志/文本模板支持 \`{var}\`、\`{opt.key}\`、\`{param.key}\` 与内联 \`{= expr}\`；也可使用 \`var.option\` / \`var.param\` / \`var.get\` 节点。
- 子流程调用 \`control.subflow\` 的 \`options\` 字典可同时覆写子流程的 \`options\` 与 \`params\`（支持 \`=opt.xxx\` 与 \`=param.xxx\`，上游变更自动传递下游）。

双引擎（蓝图 + MeoScript 代码）与自定义节点：
1. **可视化蓝图 (\`build_flow\` / \`apply_ops\`)**：适合状态机编排、清晰可视化调试。
2. **蓝图内嵌代码块 (\`code.script\` / \`code.expr_node\`)**：适合局部复杂数学推算、网格坐标计算、动态 JSON/数组处理。
3. **可复用自定义节点 (\`save_custom_node\`)**：类似虚幻引擎 C++ 封装蓝图节点，将游戏高频复合逻辑封装为 \`custom.<slug>\` 供多个蓝图拖拽复用。
4. **纯脚本任务流 (\`create_script_flow\` / \`update_flow_script\`) 与蓝图代码编译 (\`compile_flow_dsl\`)**：支持直接用 async JS（调用 \`meo.click / key / holdKey / scan / checkPixels / colorRatio / findImage / ocr / readNumber / runSubflow / opt / param / vars / sleep / log\`）编写完整任务流，或用 FlowBuilder DSL 编程生成蓝图，且脚本流与蓝图流可通过 \`runSubflow\` / \`control.subflow\` 互相调用。

运行模式、Windows 子会话真后台与跨分辨率虚拟坐标：
- **1. 本机运行（默认，\`execution_mode="local"\`）**：默认使用前台点击穿透（\`input_mode="foreground"\` + \`occlusion_policy="penetrate_msg"\`），遇意外遮挡自动穿透投递不误点上方窗口。
- **2. Windows 子会话真后台（\`execution_mode="child_session"\`）**：任务流默认 \`supports_child_session=true\`，在独立 Local RDP 隔离桌面运行完整渲染与输入队列，宿主桌面办公完全无干扰；脚本内可用 \`meo.withSession("local"|"child_session", fn)\` 实现单流程双窗口跨会话协同，蓝图内 \`control.subflow\` 支持按步骤指定 \`executionMode\`。
- **3. 跨分辨率虚拟坐标（必设）**：使用像素坐标时，务必在 \`build_flow\` / \`create_script_flow\` / \`update_flow\` 中填写采集时的客户区参考尺寸 \`reference_width\` / \`reference_height\`（或脚本首行 \`meo.window.setCoordReference(1920, 1080)\`），引擎会在任意子会话低分辨率下自动等比双向缩放。
- **4. 高级可选通道**：网页/云游戏可按需选用 \`input_mode="cdp"\`（先调 \`list_cdp_targets\`）；传统 Win32 \`background_msg\` 仅作为特殊老窗口兼容选项。
- **拟人化输入防检测**：通过 \`update_flow_settings\` 配置 \`settings.humanize\`（\`inherit / off / light / medium / heavy / custom\`）；单节点点击/拖拽还可用 \`jitterPx\`（\`-1\` 跟随 / \`0\` 精准像素 / \`>0\` 自定义半径）。

架构选型与工程设计原则（务必遵循）：
1. **高动态战斗/实时反应 → \`control.reactor\`（高速反应器）**：15–60Hz 单帧截屏 + 原生 \`scan\` 一次检测多条像素/色比/模板/表达式规则，按优先级与冷却触发按键/长按/组合键/点击；退出时自动释放所有长按按键。
2. **页面导航/多态流程 → \`control.loop\` + \`vision.detect_state\` + \`control.switch\`** 状态机：任意状态可重入，遮挡弹窗规则放最前，干净主页兜底放最后。
3. **多条件同帧检测 → \`vision.multi_check\`**；跨步骤全局弹窗/断线中断 → 流程级 **\`watchers\`**。
4. **闭环验证优于盲等**：用 \`input.click_until\` / \`input.drag_until\` 替代固定 delay + 裸 click。
5. **视觉分级**：优先 \`<1ms\` 像素/色比特征，其次窄区域数字 OCR，避免把核心判定押在瞬态飘字上。
6. **不变量护栏与自愈熔断**：关键消耗动作须设入口/动作前/入库前门禁；遇卡死/未知状态用 \`unknown_streak\` 快退并汇聚到自愈分支 + 连续异常熔断器，可在熔断前接入 \`ai.request_review\` 呼叫 AI 监督介入。

当前任务流：
${brief}

${hasScreenshot ? '用户这次附带了当前窗口截图，你可以直接查看画面。' : ''}

节点类型速查（完整字段用 list_node_types）：
${nodeCheatsheet()}
`;
}

function safeHistory(messages) {
  const out = [];
  for (const m of (messages || []).slice(-40)) {
    const role = m?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    if (typeof m.content !== 'string') continue;
    out.push({ role, content: m.content.slice(0, 12000) });
  }
  return out;
}

async function* assistantEvents({
  messages, flowId = null, projectId = null, attachScreenshot = false,
  storage, projectStore = null, configStore, llm, runner, toolkit,
}) {
  const cfg = configStore.loadConfig();
  const provider = configStore.getAssistantProvider();
  if (!llm.providerReady(provider)) {
    yield { type: 'error', message: '尚未配置可用的 AI 模型，请先到设置中填写 API 地址和 Key。' };
    yield { type: 'done' };
    return;
  }

  let flow = null;
  if (flowId) {
    try { flow = await storage.loadFlow(flowId); } catch { flow = null; }
  }
  const projects = projectStore ? projectStore.list() : [];
  const resolvedProjectId = projectId || flow?.project || 'global';

  const history = safeHistory(messages);
  if (!history.length) {
    yield { type: 'error', message: '没有收到对话内容。' };
    yield { type: 'done' };
    return;
  }

  let hasImage = false;
  if (attachScreenshot) {
    const title = String(flow?.target?.window_title || '').trim();
    try {
      const shot = await runner.captureScreenshot(title, true);
      if (shot && shot.ok && shot.image_base64) {
        const last = history[history.length - 1];
        last.content = [
          { type: 'text', text: last.content || '请查看截图' },
          { type: 'image', mime: shot.mime || 'image/jpeg', data: shot.image_base64 },
        ];
        hasImage = true;
      } else {
        history[history.length - 1].content = `${history[history.length - 1].content}\n（当前窗口截图失败：${shot?.error || '未找到窗口'}）`;
      }
    } catch (e) {
      history[history.length - 1].content = `${history[history.length - 1].content}\n（当前窗口截图失败：${e.message}）`;
    }
  }

  const conversation = [
    { role: 'system', content: buildSystemPrompt(flow, projects, resolvedProjectId, hasImage) },
    ...history,
  ];
  const maxRounds = Math.max(1, Math.min(60, Number(cfg.assistant?.max_tool_rounds || 30)));
  const temperature = Number(cfg.assistant?.temperature ?? 0.2);
  const touched = new Set();

  yield { type: 'start', flow_id: flowId };

  for (let round = 0; round <= maxRounds; round += 1) {
    const resp = await llm.chat(provider, conversation, TOOL_SCHEMAS, {
      temperature,
      maxTokens: 4096,
    });
    if (resp.error) {
      yield { type: 'error', message: resp.error };
      yield { type: 'done' };
      return;
    }
    const text = String(resp.text || '').trim();
    const calls = resp.tool_calls || [];
    if (!calls.length) {
      yield { type: 'message', content: text || '已完成。' };
      yield { type: 'done' };
      return;
    }
    if (text) {
      yield { type: 'step', content: text };
    }
    conversation.push({ role: 'assistant', content: text, tool_calls: calls });
    for (const call of calls) {
      const name = call.name || '';
      const args = call.arguments || {};
      yield { type: 'tool_start', name, args: trimValue(args, 400) };
      const result = await toolkit.runTool(name, args);
      yield {
        type: 'tool_result',
        name,
        ok: Boolean(result.ok),
        error: result.error,
        preview: trimValue(result, 300),
      };
      if (result.ok && MUTATING.has(name)) {
        const fid = result.flow_id || args.flow_id;
        if (fid) {
          touched.add(fid);
          yield { type: 'flow_updated', flow_id: fid };
        }
      }
      conversation.push({
        role: 'tool',
        tool_call_id: call.id || '',
        name,
        content: toolResultText(result).slice(0, 30000),
      });
    }
  }

  yield {
    type: 'message',
    content: `已达到工具调用轮次上限（${maxRounds} 轮）。已完成的修改：${touched.size ? [...touched].sort().join('、') : '无'}。请继续告诉我需要补充什么。`,
  };
  yield { type: 'done' };
}

module.exports = { assistantEvents };
