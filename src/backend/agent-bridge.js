'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { nowIso, newId, trimValue } = require('../shared/util');
const { normalizeFlowSpec, hasFlowSpec } = require('../shared/flow');

const PRIORITY_LABELS = {
  accuracy: '准确性/零误操作',
  speed: '运行速度/低耗时',
  stability: '长时稳定性/自愈',
  low_resource: '低资源占用',
  stealth: '拟人防检测',
};

const REVIEW_MODE_LABELS = {
  full: '全面四维验收（需求策略对齐 + 实机跑通 + 性能提速 + 健壮性）',
  unblock: '极速修通模式（最小改动修复卡点/报错直到跑通，严守红线，不做多余重构）',
  speed: '专项提速模式（基于实机耗时画像消除瓶颈，保持正确性与红线）',
};

const KNOWLEDGE_CATEGORY_LABELS = {
  controls: '键鼠与操控机制',
  mechanics: '核心系统与触发机制',
  ui_quirks: '界面/DPI/渲染特性',
  timing: '加载与动画节奏',
  pitfalls: '已知踩坑与避雷',
  workflow: '通用业务规律',
  strategy: '策略与决策规则',
};

const KNOWLEDGE_VERIFICATION_LABELS = {
  verified_user: '已证实·用户确认',
  verified_doc: '已证实·官方文档/说明',
  verified_probe: '已证实·实机探针/示教',
  hypothesis: '⚠️待核实假设',
};

function formatProjectKnowledgeMd(projectInfo, { linkedFlowId = '', maxFullItems = 12 } = {}) {
  const list = Array.isArray(projectInfo?.knowledge) ? projectInfo.knowledge : [];
  const projId = projectInfo?.id || 'global';
  const projLabel = projectInfo ? `${projectInfo.name} (\`${projId}\`)` : '当前项目';
  const lines = [`## 目标应用/环境已知机制（项目知识库：${projLabel} · 必读）`];
  if (!list.length) {
    lines.push('- （当前项目尚未沉淀机制条目；若实机调试中发现特殊操控/界面/渲染规律，或用户告知了关键机制，请立即调用 `upsert_project_knowledge` 沉淀供全项目复用！）');
    lines.push('');
    return lines;
  }
  const verifiedCount = list.filter((it) => it.verification && it.verification !== 'hypothesis').length;
  const hypothesisCount = list.length - verifiedCount;
  const lockedCount = list.filter((it) => it.locked).length;
  lines.push(`> 知识库概览：共 **${list.length}** 条（已证实 ${verifiedCount} · 待核实假设 ${hypothesisCount}${lockedCount ? ` · 用户锁定 ${lockedCount}` : ''}）。支持按需检索：\`search_project_knowledge({ project_id: "${projId}", query: "..." })\` 与 \`get_project_knowledge({ project_id: "${projId}", ids: [...] })\`；切勿将「待核实假设」当作确凿机制直接写死，且已被用户锁定的条目不可静默覆写。`);

  const linkedFull = linkedFlowId
    ? list.filter((it) => Array.isArray(it.links?.flows) && it.links.flows.includes(linkedFlowId))
    : [];
  const linkedSet = new Set(linkedFull.map((it) => it.id));

  if (list.length <= maxFullItems) {
    list.forEach((it, idx) => {
      const catLabel = KNOWLEDGE_CATEGORY_LABELS[it.category] || it.category || '机制';
      const verLabel = KNOWLEDGE_VERIFICATION_LABELS[it.verification] || KNOWLEDGE_VERIFICATION_LABELS.hypothesis;
      const lockTag = it.locked ? ' · 🔒已锁定' : '';
      const evTag = it.evidence ? ` *(依据：${it.evidence})*` : '';
      lines.push(`${idx + 1}. \`${it.id}\` **[${catLabel} · ${verLabel}${lockTag}] ${it.title}**：${it.detail}${evTag}`);
    });
  } else {
    if (linkedFull.length > 0) {
      lines.push('');
      lines.push('### 本任务流直接关联机制（全文）');
      linkedFull.forEach((it, idx) => {
        const catLabel = KNOWLEDGE_CATEGORY_LABELS[it.category] || it.category || '机制';
        const verLabel = KNOWLEDGE_VERIFICATION_LABELS[it.verification] || KNOWLEDGE_VERIFICATION_LABELS.hypothesis;
        const lockTag = it.locked ? ' · 🔒已锁定' : '';
        const evTag = it.evidence ? ` *(依据：${it.evidence})*` : '';
        lines.push(`${idx + 1}. \`${it.id}\` **[${catLabel} · ${verLabel}${lockTag}] ${it.title}**：${it.detail}${evTag}`);
      });
    }
    const rest = list.filter((it) => !linkedSet.has(it.id));
    if (rest.length > 0) {
      lines.push('');
      lines.push(`### 项目知识目录索引（其余 ${rest.length} 条 · 按需调用 \`search_project_knowledge\` / \`get_project_knowledge\` 精读全文）`);
      rest.forEach((it) => {
        const catLabel = KNOWLEDGE_CATEGORY_LABELS[it.category] || it.category || '机制';
        const verLabel = KNOWLEDGE_VERIFICATION_LABELS[it.verification] || KNOWLEDGE_VERIFICATION_LABELS.hypothesis;
        const lockTag = it.locked ? ' 🔒' : '';
        const tagStr = Array.isArray(it.tags) && it.tags.length ? ` [${it.tags.slice(0, 4).join(', ')}]` : '';
        lines.push(`- \`${it.id}\` [${catLabel} · ${verLabel}${lockTag}] **${it.title}**${tagStr}`);
      });
    }
  }
  lines.push('');
  return lines;
}

function formatFlowSpecMd(spec, fallbackDesc = '') {
  const s = normalizeFlowSpec(spec);
  const lines = ['## 任务流需求契约（Flow Spec）'];
  if (!hasFlowSpec(s)) {
    lines.push('> ⚠️ **该任务流尚未填写结构化需求契约（`flow.spec`）**。');
    if (fallbackDesc) lines.push(`- 当前简介（仅供参考，可能存在创建者偏差）：${fallbackDesc}`);
    lines.push('- **防瞎猜原则**：在修改核心策略结构前，请结合当前流程实现提炼你理解的策略，并向用户核对**核心目标、禁区红线与速度要求**，随后调用 `set_flow_spec` 持久化契约！');
    lines.push('');
    return lines;
  }
  if (s.user_goal) lines.push(`- **核心目标与业务策略**: ${s.user_goal}`);
  if (s.priorities.length) {
    lines.push(`- **优化优先级**: ${s.priorities.map((p) => PRIORITY_LABELS[p] || p).join(' > ')}`);
  }
  if (s.target_cycle_sec > 0) {
    lines.push(`- **单轮目标耗时上限**: ≤ **${s.target_cycle_sec} 秒**`);
  }
  if (s.non_negotiables.length) {
    lines.push('- **绝对红线（严禁违反）**:');
    s.non_negotiables.forEach((item, idx) => lines.push(`  ${idx + 1}. 🚫 ${item}`));
  }
  if (s.acceptance_criteria.length) {
    lines.push('- **可验证验收标准（必须逐条核实）**:');
    s.acceptance_criteria.forEach((item, idx) => lines.push(`  - [ ] ${idx + 1}. ${item}`));
  }
  if (s.strategy_notes) {
    lines.push(`- **边界与取舍说明**: ${s.strategy_notes}`);
  }
  lines.push('');
  return lines;
}

const MAX_HANDOFFS = 150;

const KNOWN_WINDOW_PATTERNS = [
  { id: 'antigravity', name: 'Antigravity', match: /antigravity/i, priority: 100 },
  { id: 'codex', name: 'Codex', match: /\bcodex\b/i, priority: 95 },
  { id: 'deepseek-harness', name: 'DeepSeek Harness', match: /deepseek[\s_-]*harness|\bdsh\b/i, priority: 92 },
  { id: 'cindy', name: 'Cindy', match: /\bcindy\b/i, priority: 90 },
  { id: 'claude', name: 'Claude', match: /\bclaude\b/i, priority: 88 },
  { id: 'cursor', name: 'Cursor', match: /\bcursor\b/i, priority: 85 },
  { id: 'windsurf', name: 'Windsurf', match: /windsurf/i, priority: 80 },
  { id: 'trae', name: 'Trae', match: /\btrae\b/i, priority: 75 },
  { id: 'vscode', name: 'VS Code', match: /visual studio code/i, priority: 60 },
  { id: 'terminal', name: 'Windows Terminal / CLI', match: /windows terminal|powershell|cmd\.exe|mintty|warp|wezterm/i, priority: 50 },
];

const BROWSER_PROCESS_RE = /^(chrome|msedge|firefox|brave|opera|vivaldi|arc|360chrome|360se|qqbrowser|sogouexplorer|liebao|chromium|browser)(\.exe)?$/i;
const BROWSER_TITLE_SUFFIX_RE = /\s[-–—]\s(google chrome|microsoft\s*edge|mozilla firefox|brave|opera|vivaldi|360极速浏览器|qq浏览器)\s*$/i;

function isWebBrowserWindow(w) {
  const proc = String(w?.process_name || w?.processName || '').trim().toLowerCase();
  if (proc && BROWSER_PROCESS_RE.test(proc)) return true;
  const title = String(w?.title || '').trim();
  if (title && BROWSER_TITLE_SUFFIX_RE.test(title)) return true;
  return false;
}

const KNOWN_CLI_PRESETS = [
  {
    id: 'cli_codex',
    name: 'Codex CLI',
    bin: 'codex',
    command: 'codex exec "请阅读 {{brief_path}} 并结合 meo-assistant MCP 工具完成任务（task_id={{task_id}}）"',
  },
  {
    id: 'cli_claude',
    name: 'Claude Code CLI',
    bin: 'claude',
    command: 'claude -p "请阅读 {{brief_path}} 并结合 meo-assistant MCP 工具完成任务（task_id={{task_id}}）"',
  },
  {
    id: 'cli_agy',
    name: 'Antigravity CLI (agy)',
    bin: 'agy',
    command: 'agy "请阅读 {{brief_path}} 并结合 meo-assistant MCP 工具完成任务（task_id={{task_id}}）"',
  },
  {
    id: 'cli_gemini',
    name: 'Gemini CLI',
    bin: 'gemini',
    command: 'gemini -p "请阅读 {{brief_path}} 并结合 meo-assistant MCP 工具完成任务（task_id={{task_id}}）"',
  },
];

const ROLE_LABELS = {
  '': '',
  ui_explain: '画面/逻辑说明',
  template_asset: '找图对比素材',
  data_extract: '道具/文本配置提取',
  coord_probe: '坐标/像素校准',
};

const INTENT_LABELS = {
  '': '',
  understand_and_build: '理解游戏画面与逻辑，创建或完善自动化任务流',
  convert_assets: '审查素材并转化为任务流对比素材（存入素材库并绑定节点）',
  extract_config: '提取画面中的道具名称、数量、文本等信息并生成 JSON/CSV 配置文件',
  custom: '按用户说明处理本批素材',
};

function cleanId(id) {
  const clean = String(id || '').replace(/[^A-Za-z0-9_.-]/g, '');
  if (!clean) throw new Error('无效的任务 ID');
  return clean;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

let cliCache = null;
let cliCacheAt = 0;

function detectInstalledClis(force = false) {
  const now = Date.now();
  if (!force && cliCache && now - cliCacheAt < 30000) return cliCache;
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const found = [];
  for (const preset of KNOWN_CLI_PRESETS) {
    try {
      const res = spawnSync(cmd, [preset.bin], { windowsHide: true, timeout: 1500, encoding: 'utf8' });
      if (res.status === 0 && String(res.stdout || '').trim()) {
        const binPath = String(res.stdout).trim().split(/\r?\n/)[0].trim();
        found.push({
          id: preset.id,
          name: preset.name,
          kind: 'cli',
          available: true,
          bin: preset.bin,
          bin_path: binPath,
          command: preset.command,
        });
      }
    } catch { /* ignore */ }
  }
  cliCache = found;
  cliCacheAt = now;
  return found;
}

function createAgentBridge({
  dataDir,
  rootDir = '',
  storage,
  projectStore,
  collectionStore,
  configStore,
  runner,
  uiGraphStore = null,
  broadcast,
}) {
  const DATA_DIR = path.resolve(dataDir);
  const ROOT_DIR = rootDir ? path.resolve(rootDir) : path.resolve(__dirname, '../..');
  const HANDOFFS_DIR = path.join(DATA_DIR, 'handoffs');
  fs.mkdirSync(HANDOFFS_DIR, { recursive: true });

  const runningProcs = new Map(); // taskId -> ChildProcess

  function taskDir(id) {
    return path.join(HANDOFFS_DIR, cleanId(id));
  }

  function taskFile(id) {
    return path.join(taskDir(id), 'task.json');
  }

  function pruneHandoffs() {
    try {
      const dirs = fs.readdirSync(HANDOFFS_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const full = path.join(HANDOFFS_DIR, d.name);
          let mtime = 0;
          try { mtime = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
          return { name: d.name, full, mtime };
        })
        .sort((a, b) => b.mtime - a.mtime);
      if (dirs.length > MAX_HANDOFFS) {
        for (const old of dirs.slice(MAX_HANDOFFS)) {
          try { fs.rmSync(old.full, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  function saveTask(task) {
    const dir = taskDir(task.id);
    fs.mkdirSync(dir, { recursive: true });
    const fp = taskFile(task.id);
    const tmp = `${fp}.tmp`;
    const next = { ...task, updated_at: nowIso() };
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    pruneHandoffs();
    broadcast?.({ type: 'agent_task_updated', task: summarizeTask(next) });
    return next;
  }

  function summarizeTask(t) {
    if (!t) return null;
    return {
      id: t.id,
      kind: t.kind,
      title: t.title,
      status: t.status,
      project: t.project || '',
      flow_id: t.flow_id || '',
      collection_id: t.collection_id || '',
      review_id: t.review_id || '',
      intent: t.intent || '',
      delivery: t.delivery || '',
      target_agent: t.target_agent || '',
      image_count: Array.isArray(t.images) ? t.images.length : 0,
      brief_path: t.brief_path || '',
      manifest_path: t.manifest_path || '',
      prompt: t.prompt || '',
      dispatch_message: t.dispatch_message || '',
      result_summary: t.result_summary || '',
      cli_output: t.cli_output || '',
      created_at: t.created_at,
      updated_at: t.updated_at,
      dispatched_at: t.dispatched_at || null,
      completed_at: t.completed_at || null,
    };
  }

  function getTask(id) {
    try {
      const fp = taskFile(id);
      if (!fs.existsSync(fp)) return null;
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch {
      return null;
    }
  }

  function listTasks({ status = '', kind = '', limit = 50 } = {}) {
    fs.mkdirSync(HANDOFFS_DIR, { recursive: true });
    const entries = fs.readdirSync(HANDOFFS_DIR, { withFileTypes: true });
    const items = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const t = getTask(entry.name);
      if (!t) continue;
      if (status && t.status !== status) continue;
      if (kind && t.kind !== kind) continue;
      items.push(summarizeTask(t));
    }
    items.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    return items.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  function deleteTask(id) {
    const dir = taskDir(id);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    broadcast?.({ type: 'agent_task_updated', task_id: id, deleted: true });
    return true;
  }

  async function discoverAgents({ forceCli = false } = {}) {
    let windows = [];
    try {
      const res = await runner.listWindows();
      windows = Array.isArray(res?.windows) ? res.windows : [];
    } catch {
      windows = [];
    }

    const cfg = configStore.getAgentBridgeConfig ? configStore.getAgentBridgeConfig() : {};
    const customAgents = Array.isArray(cfg.custom_agents) ? cfg.custom_agents : [];
    const detectedWindows = [];
    const seenHwnd = new Set();

    // 1. Custom window/cli/webhook agents first
    for (const ca of customAgents) {
      if (ca.kind === 'window') {
        const q = String(ca.window_match || ca.name || '').toLowerCase();
        const hit = windows.find((w) => String(w.title || '').toLowerCase().includes(q) && !/妙妙助手|Meo Assistant/i.test(w.title || ''));
        if (hit) seenHwnd.add(hit.hwnd);
        detectedWindows.push({
          id: ca.id,
          name: ca.name,
          kind: 'window',
          custom: true,
          running: Boolean(hit),
          hwnd: hit?.hwnd || 0,
          window_title: hit?.title || ca.window_match || ca.name,
          auto_submit: Boolean(ca.auto_submit),
        });
      } else if (ca.kind === 'cli') {
        detectedWindows.push({
          id: ca.id,
          name: ca.name,
          kind: 'cli',
          custom: true,
          running: true,
          command: ca.command,
          cwd: ca.cwd || ROOT_DIR,
        });
      } else if (ca.kind === 'webhook') {
        detectedWindows.push({
          id: ca.id,
          name: ca.name,
          kind: 'webhook',
          custom: true,
          running: true,
          webhook_url: ca.webhook_url,
        });
      }
    }

    // 2. Auto-detected running local Agent windows (skip web browsers so API doc tabs never false-match)
    const autoWinMatches = [];
    for (const w of windows) {
      const title = String(w.title || '').trim();
      if (!title || seenHwnd.has(w.hwnd)) continue;
      if (/妙妙助手|Meo Assistant/i.test(title)) continue;
      if (isWebBrowserWindow(w)) continue;
      for (const pat of KNOWN_WINDOW_PATTERNS) {
        if (pat.match.test(title)) {
          autoWinMatches.push({
            id: `win_${pat.id}_${w.hwnd}`,
            preset_id: pat.id,
            name: pat.name,
            kind: 'window',
            custom: false,
            running: true,
            hwnd: w.hwnd,
            window_title: title,
            priority: pat.priority,
          });
          seenHwnd.add(w.hwnd);
          break;
        }
      }
    }
    autoWinMatches.sort((a, b) => (b.priority || 0) - (a.priority || 0));

    // 3. Installed CLI agents
    const clis = detectInstalledClis(forceCli);

    const allAgents = [
      ...detectedWindows,
      ...autoWinMatches,
      ...clis,
    ];

    return {
      ok: true,
      agents: allAgents,
      windows: windows
        .filter((w) => w.title && !/妙妙助手|Meo Assistant/i.test(w.title))
        .map((w) => ({ hwnd: w.hwnd, title: w.title, width: w.client_width || w.width || 0, height: w.client_height || w.height || 0 })),
      mcp_server_path: (() => {
        const codeEntry = path.join(path.resolve(__dirname, '../..'), 'bin', 'mcp-server.js');
        if (/\.asar(?:[\\/]|$)/i.test(codeEntry) && process.resourcesPath) {
          const unpacked = path.join(process.resourcesPath, 'mcp', 'mcp-server.cjs');
          if (fs.existsSync(unpacked)) return unpacked;
        }
        return codeEntry;
      })(),
    };
  }

  function buildMaterialBriefMd({ taskId, col, goal, intent, projectInfo, flowBrief, interactive = false }) {
    const lines = [];
    lines.push(`# 妙妙助手素材包（${taskId}）`);
    lines.push('');
    lines.push(`- **集合名称**: ${col.name}`);
    lines.push(`- **所属项目**: ${projectInfo ? `${projectInfo.name} (${projectInfo.id})` : (col.project || 'global')}`);
    if (flowBrief) {
      lines.push(`- **关联任务流**: ${flowBrief.name} (\`${flowBrief.id}\`)`);
    }
    if (intent && INTENT_LABELS[intent]) {
      lines.push(`- **推送意图**: ${INTENT_LABELS[intent]}`);
    }
    lines.push(`- **素材条目数**: ${col.items.length}`);
    lines.push(`- **生成时间**: ${nowIso()}`);
    lines.push('');
    if (goal) {
      lines.push('## 用户需求说明');
      lines.push(goal);
      lines.push('');
    }
    if (intent) {
      lines.push('## 协作参考步骤（meo-assistant MCP）');
      lines.push(`1. 可直接读取下方本地图片路径，或调用 \`get_agent_task(task_id="${taskId}", include_images=true)\` 获取全部图片与精确坐标。`);
      if (intent === 'understand_and_build') {
        lines.push('0. 若对引擎最新能力、SDK 签名或标准模板不熟悉，请先调用 `get_engine_guide` / `search_sdk` / `list_recipes` 查询，严禁凭空编造 `meo.*` 方法名或节点属性。');
  lines.push('2. 结合每张图的精确客户区坐标、像素取色（优先 `<1ms` `vision.check_pixels` / `vision.color_ratio`）与本地 OCR 结果，用 `build_flow` 或 `apply_ops` 构建/完善任务流（务必填写 `reference_width`/`reference_height` 与 `supports_child_session=true`），并用 `validate_flow` 校验清零全部 error。');
        lines.push('3. 如需将某条干净无标注原裁剪图收入素材库，可调用 `promote_collection_item(collection_id, item_id, asset_name)`。');
      } else if (intent === 'convert_assets') {
        lines.push('2. 调用 `promote_collection_item(collection_id, item_id, asset_name)` 将干净无标注原裁剪图收入 `data/assets/` 作为找图/反应器模板素材。');
        lines.push('3. 若关联了任务流，可顺手用 `apply_ops` 将素材文件名与精确识别区域填入对应节点。');
      } else if (intent === 'extract_config') {
        lines.push('2. 结合图片画面与 OCR 文本提取道具名称、数量、文本等结构化信息。');
        lines.push('3. 需要落盘配置时可调用 `save_extracted_config(filename, format="json"|"csv", content)` 写入 `data/configs/`。');
      }
      if (!interactive) {
        lines.push(`- 完成后可调用 \`complete_agent_task(task_id="${taskId}", summary="...")\` 回写执行摘要。`);
      }
      lines.push('');
    } else {
      lines.push('## 图片读取方式');
      lines.push(`可直接读取下方本地图片文件，或通过 \`meo-assistant\` MCP 调用 \`get_agent_task(task_id="${taskId}", include_images=true)\` 一次性获取图片与坐标元数据。`);
      lines.push('');
    }

    lines.push('## 素材图片清单');
    col.items.forEach((it, idx) => {
      const roleLabel = it.role && ROLE_LABELS[it.role] ? `（${ROLE_LABELS[it.role]}）` : '';
      lines.push('');
      lines.push(`### ${idx + 1}. ${it.title}${roleLabel}`);
      lines.push(`- **item_id**: \`${it.id}\` | **collection_id**: \`${col.id}\``);
      if (it.window_title || it.window_size?.width) {
        lines.push(`- **来源**: ${it.source_kind}${it.window_title ? ` — 窗口「${it.window_title}」` : ''}${it.window_size?.width ? ` (${it.window_size.width}×${it.window_size.height})` : ''}`);
      }
      if (it.crop) {
        lines.push(`- **精确区域 (x,y,w,h)**: \`${it.crop.x},${it.crop.y},${it.crop.w},${it.crop.h}\` | **中心点**: \`(${it.crop.cx}, ${it.crop.cy})\``);
      } else if (it.width && it.height) {
        lines.push(`- **图片尺寸**: ${it.width}×${it.height}`);
      }
      if (it.annotated_path && it.annotated_path !== it.raw_path) {
        lines.push(`- **带标注图**: \`${it.annotated_path}\``);
        lines.push(`- **原裁剪图**: \`${it.raw_path}\``);
      } else if (it.raw_path) {
        lines.push(`- **图片路径**: \`${it.raw_path}\``);
      }
      if (it.promoted_asset) {
        lines.push(`- **已入素材库**: \`${it.promoted_asset}\``);
      }
      if (it.note) {
        lines.push(`- **备注说明**: ${it.note}`);
      }
      if (it.pixel_samples?.length) {
        const samples = it.pixel_samples.map((p) => `#${p.index}(${p.x},${p.y})=${p.hex}${p.label ? `[${p.label}]` : ''}`).join('，');
        lines.push(`- **像素取色点**: ${samples}`);
      }
      if (it.annotations?.length) {
        const boxes = it.annotations.filter((a) => a.type === 'box');
        const texts = it.annotations.filter((a) => a.type === 'text');
        if (boxes.length) {
          lines.push(`- **标框区域**: ${boxes.map((b) => `\`${b.x},${b.y},${b.w},${b.h}\`${b.label ? `(${b.label})` : ''}`).join('，')}`);
        }
        if (texts.length) {
          lines.push(`- **文字批注**: ${texts.map((t) => `"${t.text}"@(${t.x},${t.y})`).join('，')}`);
        }
      }
      if (it.ocr_text) {
        lines.push('- **本地 OCR 识别**:');
        lines.push('```text');
        lines.push(it.ocr_text.slice(0, 1500));
        lines.push('```');
      }
    });
    return `${lines.join('\n')}\n`;
  }

  function buildFlowBriefMd({ taskId, kind, projectInfo, folder, flowKind, flowBrief, goal, col, liveShotPath, interactive = false }) {
    const lines = [];
    lines.push(`# 妙妙助手任务流协作指令（${taskId}）`);
    lines.push('');
    lines.push(`- **任务类型**: ${kind === 'create_flow' ? '新建任务流' : '编辑 / 优化任务流'}`);
    lines.push(`- **目标项目**: ${projectInfo ? `${projectInfo.name} (${projectInfo.id})` : 'global'}`);
    if (folder) lines.push(`- **目标文件夹**: ${folder}`);
    if (flowKind) lines.push(`- **流程类型**: ${flowKind}`);
    if (flowBrief) {
      lines.push(`- **当前任务流**: ${flowBrief.name} (\`${flowBrief.id}\`)，节点数 ${flowBrief.nodes?.length || 0}，目标窗口「${flowBrief.target?.window_title || ''}」`);
    }
    lines.push(`- **生成时间**: ${nowIso()}`);
    lines.push('');
    lines.push('## 用户需求');
    lines.push(goal || '（未填写）');
    lines.push('');
    if (flowBrief?.spec && hasFlowSpec(flowBrief.spec)) {
      lines.push(...formatFlowSpecMd(flowBrief.spec, flowBrief.description));
    }
    if (projectInfo) {
      lines.push(...formatProjectKnowledgeMd(projectInfo, { linkedFlowId: flowBrief?.id || '' }));
    }
    if (liveShotPath) {
      lines.push('## 附带实时窗口截图');
      lines.push(`- 路径: \`${liveShotPath}\``);
      lines.push('');
    }
    if (col && col.items?.length) {
      lines.push(`## 附带素材收集包：${col.name} (${col.id}，共 ${col.items.length} 项)`);
      col.items.forEach((it, idx) => {
        const cropStr = it.crop ? ` [区域 ${it.crop.x},${it.crop.y},${it.crop.w},${it.crop.h}]` : '';
        const roleStr = it.role && ROLE_LABELS[it.role] ? ` (${ROLE_LABELS[it.role]})` : '';
        lines.push(`${idx + 1}. **${it.title}**${roleStr}${cropStr}${it.note ? ` — ${it.note}` : ''} | 图片: \`${it.annotated_path || it.raw_path}\``);
      });
      lines.push('');
    }
    lines.push('## 执行指引');
    lines.push(`1. 可通过 \`meo-assistant\` MCP 调用 \`get_agent_task(task_id="${taskId}", include_images=true)\` 获取完整上下文与截图。`);
    lines.push('2. 严格区分三层数据：`options`(=opt.key，高频策略) / `params`(=param.key，窗口、OCR词、坐标区域、阈值) / `variables`(=vars.name，运行期状态)。');
    lines.push('3. 编写前可随时调用 `get_engine_guide` / `search_sdk` / `list_recipes` 查清精确 SDK 与样板；新建流程优先用 `build_flow` 或 `create_script_flow`（务必设置 `reference_width`/`reference_height` 与 `supports_child_session=true`），修改已有流程优先用 `apply_ops`；完成后务必调用 `validate_flow` 消除全部 error。');
    lines.push('4. **证据求真、多模态采样与诚实成熟度（关键）**：');
    lines.push('   - 切勿靠猜编造应用机制：未知按键/判定优先通过应用内设置页 OCR、`probe_action_effect` 因果探针，或音画同步真人示教（`start_demo_recording(record_audio=true)` → `analyze_demo_triggers` → `evaluate_sensors_on_demo`）实证；高动态场景主动评估视觉、WASAPI 进程音频、光标态（`cursor_state`）、时序差分（`roi_diff`）与跨模态融合（`fusions`），并用多轨并行调度避免阻塞。');
    lines.push('   - 创建或修改核心策略后，务必调用 `set_flow_spec`（或在 `create_flow` / `build_flow` 传入 `spec`）记录 `user_goal`、`non_negotiables`、`priorities`、`target_cycle_sec` 与 `acceptance_criteria`；将新证实的机制调用 `upsert_project_knowledge({ verification, evidence, supersedes })` 沉淀到项目知识库，并视场景用 `save_baseline_benchmark` / `compare_run_with_baseline` 做客观基线对比。');
    lines.push('   - 允许快速产出可运行 v1 样本，但交付时必须诚实区分已实证部分与 `heuristic` 假设，汇报规则有效率（`ruleEfficacy`）及下一步最高价值优化方向。');
    if (!interactive) {
      lines.push(`5. 完成后调用 \`complete_agent_task(task_id="${taskId}", summary="...")\` 通知妙妙助手界面。`);
    }
    return `${lines.join('\n')}\n`;
  }

  function formatEngineAndGraphContextMd({ engineReadiness = null, uiGraphs = [], projectId = '' } = {}) {
    const lines = [];
    if (engineReadiness) {
      const degs = Array.isArray(engineReadiness.degradations) ? engineReadiness.degradations : [];
      const stLabel = engineReadiness.status === 'full_power' ? '满血就绪（full_power）' : `已降级（${engineReadiness.status || 'degraded'}）`;
      lines.push('## 引擎满血就绪状态');
      lines.push(`- **整体状态**: ${stLabel} | **OCR 通道**: \`${engineReadiness.ocr_effective_backend || '-'}\` | **视觉内核**: \`${engineReadiness.vision_effective_backend || '-'}\``);
      if (degs.length > 0) {
        for (const d of degs.slice(0, 5)) {
          lines.push(`- **[${d.severity || 'warn'} · ${d.area || 'engine'}]** ${d.reason}${d.hint ? `（建议：${d.hint}）` : ''}`);
        }
      }
      lines.push('');
    }
    const graphs = Array.isArray(uiGraphs) ? uiGraphs : [];
    if (graphs.length > 0) {
      lines.push(`## 项目界面路由图（共 ${graphs.length} 张 · 导航排错优先核查）`);
      for (const g of graphs.slice(0, 8)) {
        lines.push(`- \`${g.id}\` **${g.name || g.id}**（${g.screen_count || 0} 界面 / ${g.edge_count || 0} 跳转边，基准 ${g.reference_width || 1920}×${g.reference_height || 1080}）— 可调 \`get_ui_graph\` / \`validate_ui_graph\` / \`test_ui_route\``);
      }
      lines.push('');
    } else if (projectId && projectId !== 'global') {
      lines.push('## 项目界面路由图');
      lines.push('- （当前项目暂无绑定界面图；如存在多页切换需求，可用 `list_ui_graphs` 检查全局图谱）');
      lines.push('');
    }
    return lines;
  }

  function buildReviewBriefMd({
    taskId, review, projectInfo, flowBrief, subflowBrief, runInfo, stats, logs,
    keyLogs = [], perfSummary = null, engineReadiness = null, uiGraphs = [], artifacts = [], screenshotPath,
  }) {
    const lines = [];
    lines.push(`# 妙妙助手 AI 运行审查任务（${taskId}）`);
    lines.push('');
    lines.push(`- **Review ID**: \`${review.id}\``);
    lines.push(`- **任务流**: ${flowBrief?.name || review.flow_id} (\`${review.flow_id}\`) · 模式: \`${flowBrief?.mode || review.flow_mode || 'blueprint'}\``);
    if (review.run_id) lines.push(`- **Run ID**: \`${review.run_id}\`${runInfo?.historical ? '（历史已落盘运行）' : ''}`);
    lines.push(`- **触发来源**: ${review.source} | **原因**: ${review.reason}`);
    if (review.note) lines.push(`- **补充说明**: ${review.note}`);
    lines.push(`- **介入模式**: ${review.mode}`);
    if (screenshotPath) lines.push(`- **现场窗口截图**: \`${screenshotPath}\``);
    lines.push('');
    lines.push(...formatEngineAndGraphContextMd({ engineReadiness, uiGraphs, projectId: projectInfo?.id || review.project || '' }));
    if (flowBrief) {
      lines.push(...formatFlowSpecMd(flowBrief.spec, flowBrief.description));
    }
    if (projectInfo) {
      lines.push(...formatProjectKnowledgeMd(projectInfo, { linkedFlowId: flowBrief?.id || '' }));
    }
    if (runInfo) {
      lines.push('## 当前运行快照');
      lines.push(`- 状态: ${runInfo.status} | 已执行步数: ${runInfo.steps} | 当前节点: ${runInfo.current_node || '-'} (${runInfo.title || ''})`);
      if (runInfo.error) lines.push(`- 报错信息: ${runInfo.error}`);
      lines.push(`- 运行变量: \`${JSON.stringify(trimValue(runInfo.variables || {}, 200))}\``);
      lines.push('');
    }
    if (perfSummary) {
      lines.push('## 性能与耗时画像（get_run_perf）');
      lines.push(`- 总耗时: **${((perfSummary.elapsed_ms || 0) / 1000).toFixed(1)}s** | 延时占比: ${perfSummary.delay_share_pct || 0}% | 视觉/OCR 占比: ${perfSummary.vision_share_pct || 0}% | 失败步数: ${perfSummary.failed_steps || 0}`);
      if (Array.isArray(perfSummary.bottleneck_hints) && perfSummary.bottleneck_hints.length) {
        lines.push(`- 瓶颈提示: ${perfSummary.bottleneck_hints.join('；')}`);
      }
      if (perfSummary.script_breakdown) {
        lines.push(`- 脚本 API 剖析: \`${JSON.stringify(trimValue(perfSummary.script_breakdown, 260))}\``);
      }
      lines.push('');
    }
    if (subflowBrief) {
      lines.push(`## 当前执行子流程: ${subflowBrief.name} (\`${subflowBrief.id}\`)`);
      lines.push('');
    }
    if (Array.isArray(keyLogs) && keyLogs.length) {
      lines.push('## 关键告警与错误日志');
      lines.push('```text');
      for (const l of keyLogs.slice(-20)) {
        lines.push(`[${l.level || 'warn'}] ${l.node_id ? `(${l.node_id}) ` : ''}${l.message}`);
      }
      lines.push('```');
      lines.push('');
    }
    if (logs && logs.length) {
      lines.push('## 最近运行日志（倒数 30 条）');
      lines.push('```text');
      for (const l of logs.slice(-30)) {
        lines.push(`[${l.level || 'info'}] ${l.node_id ? `(${l.node_id}) ` : ''}${l.message}`);
      }
      lines.push('```');
      lines.push('');
    }
    if (Array.isArray(artifacts) && artifacts.length) {
      lines.push(`## 运行产物与截图（共 ${artifacts.length} 项）`);
      for (const art of artifacts.slice(-6)) {
        lines.push(`- ${art.title || art.label || art.file || art.type || '产物'}${art.url ? ` (${art.url})` : ''}`);
      }
      lines.push('');
    }
    lines.push('## 审查与回写步骤（meo-assistant MCP）');
    lines.push(`1. 调用 \`get_agent_task(task_id="${taskId}", include_images=true)\` 读取完整现场上下文与窗口截图；排查时优先确认引擎满血状态（\`get_ai_status\`），按需调 \`get_flow\` / \`get_run_perf\` / \`search_project_knowledge\` / \`get_ui_graph\` / \`inspect_screen_region\`。`);
    lines.push(`2. 若要提出修改建议：蓝图流用节点 ops，**MeoScript 脚本流请用 \`{ op: "set_script", script: "..." }\`**；修改前建议先确认不触碰红线并可通过 \`validate_flow\`。`);
    lines.push(`3. 完成诊断后，**务必调用** \`submit_review_result(review_id="${review.id}", diagnosis="...", severity="info|warn|critical", decision="continue|retry|pause|stop|restart", proposal={ flow_id, summary, ops }, knowledge_proposals=[...], ui_graph_hints=[...])\` 将结论回写到妙妙助手！`);
    lines.push('4. 妙妙助手收到回写后将立即更新「AI 审查中心」（含脚本行级 Diff 预览、知识库草案与界面图跳转线索），并按 `decision` / `mode` 自动处理。');
    return `${lines.join('\n')}\n`;
  }

  function buildLiveDebugBriefMd({ taskId, debugSession, projectInfo, flowBrief, goal, engineReadiness = null, uiGraphs = [] }) {
    const ds = debugSession || {};
    const mode = ['full', 'unblock', 'speed'].includes(ds.review_mode) ? ds.review_mode : 'full';
    const effSpec = normalizeFlowSpec(ds.spec_snapshot || flowBrief?.spec);
    const lines = [
      '# 妙妙助手 · 实机盯屏审查与自愈任务（Live Debug Loop）',
      '',
      `- **协作任务 ID**: \`${taskId}\``,
      `- **实机调试会话 ID**: \`${ds.id || ''}\``,
      `- **审查模式**: \`${mode}\` — **${REVIEW_MODE_LABELS[mode]}**`,
      `- **目标任务流**: ${flowBrief?.name || ds.flow_name || ds.flow_id} (\`${ds.flow_id || ''}\`) · 模式: \`${flowBrief?.mode || ds.flow_mode || 'blueprint'}\``,
      `- **运行环境**: \`${ds.execution_mode || 'local'}\`${ds.execution_mode === 'child_session' ? '（Windows 子会话真后台，宿主桌面无干扰）' : '（本机前台穿透）'}`,
      `- **迭代预算**: 最多 **${ds.max_rounds || 5} 轮**（单节点卡死检测阈值：**${ds.stall_seconds || 20} 秒**）`,
      `- **调试前基线快照**: \`${ds.baseline_snapshot_ts || '已留存'}\`（用户可随时在审查中心一键回滚）`,
      `- **本次调试目标**: ${goal || ds.goal || '真实运行并持续盯屏修复卡住/报错点，直到验收通过。'}`,
      '',
      ...formatEngineAndGraphContextMd({ engineReadiness: engineReadiness || ds.engine_readiness, uiGraphs, projectId: projectInfo?.id || ds.project || '' }),
      ...formatFlowSpecMd(effSpec, flowBrief?.description || ''),
      ...formatProjectKnowledgeMd(projectInfo, { linkedFlowId: flowBrief?.id || ds.flow_id || '' }),
      '## 环境机制利用与证据驱动求真规则（避免在错误假设里盲试）',
      '0. **先查满血与界面路由图**：若出现 OCR 漏字、找图慢或界面跳转失灵，先核查上方引擎满血状态（或调 `get_ai_status` / `get_ocr_status`）与项目界面路由图（`get_ui_graph` / `validate_ui_graph` / `test_ui_route`），不要把环境降级或路由图锚点漂移误当成脚本代码问题乱打补丁；若改动了引擎 `src/` 代码，用 `reload_engine` 热重载后单点复测。',
      '1. **先核查已知机制与可信度**：设计修复或提速方案前，先阅读上方项目知识库（支持 `search_project_knowledge` BM25 精准检索），严格区分「已证实」与「待核实假设」；不确定按键/动作是否有效时，优先调用 `probe_action_effect` 1 秒因果实测，不要盲猜重试。',
      '2. **多模态信号与基线对照**：若纯视觉识别噪声大或误报高，主动检查是否更适合引入 WASAPI 进程音频（`meo.audio.*`）、光标锁定态（`cursor_state`）、局部时序差分（`roi_diff`）或音画融合（`fusions`），实时控制场景核查 `ruleEfficacy` / 回执有效率，必要时用 `start_demo_recording` + `analyze_demo_triggers` + `evaluate_sensors_on_demo` 离线标定，并用 `compare_run_with_baseline` 客观对标基线。',
      '3. **连卡 2 轮主动请教机制**：如果同一个奇怪的物理、操控或界面现象连续修改 2 轮仍未破局，**不要继续盲改参数**——暂停并向用户明确询问“目标应用/游戏在此处是否存在未记录的特殊机制（如长按触发自动续跑、切换型按钮、特殊状态锁等）”。',
      `4. **新机制立刻沉淀并清理旧假设**：一旦用户告知关键机制或你在实机/探针中证实了可复用的应用/界面规律，立即调用 \`upsert_project_knowledge({ project_id: "${projectInfo?.id || ds.project || 'global'}", category: "controls|mechanics|ui_quirks|timing|pitfalls|workflow|strategy", title: "...", detail: "...", source: "live_debug", verification: "verified_probe|verified_user|verified_doc", evidence: "...", supersedes: [...] })\` 写入项目知识库；交付结论时须诚实报告已证实项、剩余 \`heuristic\` 假设与规则有效率（\`ruleEfficacy\`）。`,
      '',
    ];

    if (mode === 'unblock') {
      lines.push(
        '## 执行协议：极速修通模式（最小外科手术 · 不做多余重构）',
        '',
        '你已被授权执行实机运行与最小化修复：以**尽快让任务流真实跑通、不卡死、不报错**为唯一目标，不做不必要的架构重构或细粒度性能调优，但**严禁违反上方 `non_negotiables` 红线**：',
        '',
        `1. 启动实机运行：\`run_flow({ flow_id: "${ds.flow_id}", execution_mode: "${ds.execution_mode || 'local'}" })\`。`,
        `2. 持续盯屏观测：\`watch_run({ run_id, timeout_sec: 25, stall_seconds: ${ds.stall_seconds || 20}, pause_on_issue: true, include_screenshot: true, include_ocr: false })\`。`,
        '3. 仅针对真实卡死/报错/明显误点处做最小原子修复（`apply_ops` / `update_flow_script` + `validate_flow`），调用 `stop_run` + `record_debug_round(category="bugfix")` 后立刻重跑验证。',
        `4. 跑通后调用 \`complete_live_debug({ session_id: "${ds.id}", status: "verified", summary: "...", dimension_results: { live_correctness: { status: "pass", note: "..." }, intent_alignment: { status: "skipped", note: "极速修通模式" }, performance: { status: "skipped", note: "极速修通模式" }, robustness: { status: "skipped", note: "极速修通模式" } } })\`。`,
        '',
      );
    } else if (mode === 'speed') {
      lines.push(
        '## 执行协议：专项提速优化模式（实机数据驱动 · 前后耗时对比）',
        '',
        '你已被授权基于实机性能画像对任务流执行速度优化，同时**严禁降低准确性或违反 `non_negotiables` 红线**：',
        '',
        `1. **基线测速**：调用 \`run_flow({ flow_id: "${ds.flow_id}", execution_mode: "${ds.execution_mode || 'local'}" })\` + \`watch_run\` 完整跑一轮，随后调用 \`get_run_perf({ run_id })\` 读取基线耗时、\`delay_share_pct\`、\`vision_share_pct\`、\`top_slow_nodes\`、\`retry_hotspots\` 与 \`bottleneck_hints\`。`,
        '2. **逐项消除耗时瓶颈**：',
        '   - 将冗余固定 `control.delay` / `meo.sleep` 改为事件驱动等待（`wait_stable` / `click_until` / `detect_state`）；',
        '   - 将高频简单状态判断从慢 OCR 升级为毫秒级 `colorRatio` / `checkPixels` / 窄区域 `region` OCR，消除同帧重复 `fresh=true` 截屏；',
        '   - 消除 `retry_hotspots` 中的坐标偏差或无效重试。',
        `3. **复测对比**：每轮修复后 \`validate_flow\` → \`record_debug_round(category="speed_opt")\` → 重跑并再查 \`get_run_perf\`，确认实机提速且全部验收标准通过${effSpec.target_cycle_sec > 0 ? `（目标单轮 ≤ ${effSpec.target_cycle_sec}s）` : ''}。`,
        `4. 验收通过后调用 \`complete_live_debug({ session_id: "${ds.id}", status: "verified", summary: "...", dimension_results: { intent_alignment: ..., live_correctness: ..., performance: ..., robustness: ... }, criteria_checks: [...] })\`。`,
        '',
      );
    } else {
      lines.push(
        '## 强制执行协议：全面四维实机验收（绝不只看“不报错”！）',
        '',
        '你必须像资深自动化架构师一样坐在电脑前，同时按以下 **4 个维度** 对任务流进行静态审查 + 实机盯屏验证 + 原子修复 + 复测验收：',
        '',
        '### 维度 1：需求与策略对齐（Intent & Strategy Alignment）',
        '- 动手修之前，先调 `get_flow` 通读主/子流程，并与上方 **Flow Spec 需求契约** 逐条核对。',
        '- 如果发现现有流程能跑但**整体策略写歪、漏掉关键条件或触碰红线**，必须将其判定为策略偏离并重构修正（`record_debug_round(category="strategy_alignment")`），绝不能“顺着歪图纸修通”。',
        '- 若任务流缺失 `flow.spec` 且从现有实现中无法确定真实策略/速度要求，请先向用户确认核心策略与红线并用 `set_flow_spec` 补全后再做结构性调整。',
        '',
        '### 维度 2：实机正确性与视觉验收（Live Correctness）',
        `1. 调用 \`run_flow({ flow_id: "${ds.flow_id}", execution_mode: "${ds.execution_mode || 'local'}" })\` 启动真实运行。`,
        `2. 调用 \`watch_run({ run_id, timeout_sec: 25, stall_seconds: ${ds.stall_seconds || 20}, pause_on_issue: true, include_screenshot: true, include_ocr: false })\` 持续盯屏看图，逐条核对 \`acceptance_criteria\`。`,
        '3. 遇卡死/报错/画面跑偏立即查看截图、`current_node`、`current_exec_flow_id` 与 `recent_logs`，原子修复（`apply_ops` / `update_flow_script` + `validate_flow`）→ `stop_run` → `record_debug_round` → 立刻重跑复测。',
        '',
        '### 维度 3：实机性能与速度画像（Performance & Speed）',
        '- 每次 `watch_run` 都会返回 `perf_summary`（也可调 `get_run_perf(run_id)` 查看完整剖析：Top 慢节点、延时占比、视觉/OCR 占比、重试热点与 `bottleneck_hints`）。',
        `- ${effSpec.priorities.includes('speed') || effSpec.target_cycle_sec > 0 ? '**本任务流已将「速度」列为核心指标**' : '即使已跑通'}，若发现明显耗时浪费（如大量固定 \`delay\`/\`sleep\`、可用毫秒级 \`colorRatio\`/\`checkPixels\` 替代的慢 OCR、反复无效重试）${effSpec.target_cycle_sec > 0 ? `或单轮耗时超过目标上限 ${effSpec.target_cycle_sec}s` : ''}，必须在验证跑通后继续做一轮实机提速优化（\`category="speed_opt"\`）并实测对比提速效果！`,
        '',
        '### 维度 4：健壮性与引擎能力利用率（Robustness & Engine Mastery）',
        '- 排查易碎实现（无容差单像素、写死易变坐标、未用 `reference_width/height` 导致跨分辨率/DPI 错位、裸死循环未调 `checkStop` 等），优先用 `search_sdk` / `list_node_types` 选用引擎高阶原语（`detect_state`、`click_until`、`colorRatio`、`wait_stable`）。',
        '',
        '### 收尾验收回写（必填四维结论）',
        `验收通过后，调用 \`complete_live_debug({ session_id: "${ds.id}", status: "verified", final_run_id: run_id, summary: "...", dimension_results: { intent_alignment: { status: "pass", note: "..." }, live_correctness: { status: "pass", note: "..." }, performance: { status: "pass", note: "..." }, robustness: { status: "pass", note: "..." } }, criteria_checks: [{ criterion: "...", passed: true, evidence: "..." }] })\`。`,
        `若达最大轮次（${ds.max_rounds || 5} 轮）仍未全部满足，以 \`status="partial"\` 如实汇报已通过项与剩余阻塞点。`,
        '',
      );
    }
    return `${lines.join('\n')}\n`;
  }

  function compactPromptFor({
    taskId, kind, title, briefPath, reviewId = '', debugSessionId = '', collectionId = '',
    imageCount = 0, images = [], goal = '', intent = '', delivery = 'window_paste', reviewMode = 'full',
  }) {
    const interactive = delivery === 'window_paste' || delivery === 'clipboard_mcp';
    const briefRef = briefPath;
    if (kind === 'live_debug') {
      const modeTag = reviewMode === 'unblock'
        ? '极速修通模式'
        : (reviewMode === 'speed' ? '专项提速模式' : '全面四维验收模式');
      return [
        `[妙妙助手 · ${modeTag}] ${title}`,
        `已授权你启动并全程盯屏调试该任务流（会话 ID: ${debugSessionId}，模式: ${reviewMode}）。请通过 meo-assistant MCP 调用 get_agent_task(task_id="${taskId}") 读取完整需求契约（Flow Spec）与审查协议，执行「核对需求契约 → run_flow → watch_run(含实时截图与性能画像 perf_summary) → 原子修复并 validate_flow → record_debug_round → 复测」闭环，验收完成后调用 complete_live_debug(session_id="${debugSessionId}", status="verified", dimension_results=..., criteria_checks=...) 回写结论。`,
      ].join('\n');
    }
    if (kind === 'runtime_review') {
      return [
        `[妙妙助手 · AI 运行审查] ${title}`,
        `请通过 meo-assistant MCP 调用 get_agent_task(task_id="${taskId}", include_images=true)（或阅读 ${briefRef}）查看现场截图、日志与任务流状态，排查根因后调用 submit_review_result(review_id="${reviewId}", ...) 提交诊断结论与修复建议。`,
      ].join('\n');
    }
    if (kind === 'material_bundle') {
      const imgListLines = (images || []).map((img, i) => {
        const parts = [`${i + 1}. ${img.label || `图片 #${i + 1}`}: ${img.path}`];
        const extras = [];
        if (img.raw_path && img.raw_path !== img.path) extras.push(`原裁剪图: ${img.raw_path}`);
        if (img.crop) extras.push(`区域 ${img.crop.x},${img.crop.y},${img.crop.w},${img.crop.h}`);
        if (img.note) extras.push(`备注: ${img.note.slice(0, 120)}`);
        if (extras.length) parts.push(`（${extras.join('；')}）`);
        return parts.join('');
      });

      // Empty intent -> pure, minimal, high-freedom image path delivery
      if (!intent) {
        const lines = [
          `[妙妙助手素材 · 共 ${imageCount} 张]`,
          ...imgListLines,
          `读取方式：可直接读取上方本地图片路径，或通过 meo-assistant MCP 调用 get_agent_task(task_id="${taskId}", include_images=true) 获取图片与坐标详情（清单：${briefRef}）。`,
        ];
        if (goal) lines.push(`需求说明：${goal}`);
        if (!interactive) {
          lines.push(`完成后可调用 complete_agent_task(task_id="${taskId}", summary="...")。`);
        }
        return lines.join('\n');
      }

      // Explicit intent chosen by user
      const lines = [
        `[妙妙助手 · 素材包] ${title}（共 ${imageCount} 张，意图：${INTENT_LABELS[intent] || intent}）`,
        ...imgListLines,
      ];
      if (goal) lines.push(`需求说明：${goal}`);
      if (interactive) {
        lines.push(`请直接读取上方图片或通过 meo-assistant MCP 调用 get_agent_task(task_id="${taskId}", include_images=true)（清单：${briefRef}，集合：${collectionId}），完成后直接在此对话回复结果即可。`);
      } else {
        lines.push(`请通过 meo-assistant MCP 调用 get_agent_task(task_id="${taskId}", include_images=true)（清单：${briefRef}，集合：${collectionId}），完成后调用 complete_agent_task(task_id="${taskId}", summary="...")。`);
      }
      return lines.join('\n');
    }

    const summary = goal ? `\n需求：${goal.slice(0, 300)}` : '';
    if (interactive) {
      return [
        `[妙妙助手 · 任务流协作] ${title}${summary}`,
        `请通过 meo-assistant MCP 调用 get_agent_task(task_id="${taskId}", include_images=true)（或阅读 ${briefRef}）获取上下文${imageCount ? `与 ${imageCount} 张参考图` : ''}，使用 build_flow / apply_ops / validate_flow 完成任务并直接在此回复即可。`,
      ].join('\n');
    }
    return [
      `[妙妙助手 · 任务流协作] ${title}${summary}`,
      `请通过 meo-assistant MCP 调用 get_agent_task(task_id="${taskId}", include_images=true)（或阅读 ${briefRef}）获取完整上下文${imageCount ? `与 ${imageCount} 张参考图` : ''}，使用 build_flow / apply_ops / validate_flow 完成任务，最后调用 complete_agent_task(task_id="${taskId}", summary="...")。`,
    ].join('\n');
  }

  async function createHandoff(payload = {}) {
    const taskId = newId('task_');
    const dir = taskDir(taskId);
    await fsp.mkdir(dir, { recursive: true });

    const kind = String(payload.kind || 'custom');
    const projectId = String(payload.project || 'global').trim() || 'global';
    const projectInfo = projectStore ? projectStore.get(projectId) : null;
    let flowBrief = null;
    if (payload.flow_id) {
      try {
        const f = await storage.loadFlow(payload.flow_id);
        if (f) {
          flowBrief = {
            id: f.id,
            name: f.name,
            description: f.description,
            spec: normalizeFlowSpec(f.spec),
            project: f.project,
            folder: f.folder,
            kind: f.kind,
            mode: f.mode,
            target: f.target,
            options: f.options || [],
            params: f.params || [],
            variables: f.variables || [],
            nodes: (f.nodes || []).slice(0, 160).map((n) => ({
              id: n.id, type: n.type, title: n.title || '', values: trimValue(n.values || {}, 160),
            })),
            edges: (f.edges || []).slice(0, 320).map((e) => ({
              id: e.id, from: `${e.source}.${e.sourceHandle}`, to: `${e.target}.${e.targetHandle}`,
            })),
          };
        }
      } catch { /* ignore */ }
    }

    const col = payload.collection_id && collectionStore ? collectionStore.get(payload.collection_id) : null;
    const images = [];
    let liveShotPath = '';

    // Optional live screenshot capture (or pre-captured base64 passed in from supervisor)
    if (payload.screenshot_base64) {
      const ext = (payload.screenshot_mime || '').includes('jpeg') ? 'jpg' : 'png';
      const fn = `live_screen.${ext}`;
      liveShotPath = path.join(dir, fn);
      const cleanB64 = String(payload.screenshot_base64).replace(/^data:[^;]+;base64,/, '');
      await fsp.writeFile(liveShotPath, Buffer.from(cleanB64, 'base64'));
      images.push({
        label: '当前窗口现场截图',
        file: fn,
        path: liveShotPath,
        url: `/media/handoffs/${encodeURIComponent(taskId)}/${encodeURIComponent(fn)}`,
        mime: ext === 'jpg' ? 'image/jpeg' : 'image/png',
      });
    } else if (payload.attach_screenshot) {
      const winTitle = String(payload.window_title || flowBrief?.target?.window_title || projectInfo?.window_title || '').trim();
      try {
        const shot = await runner.captureScreenshot(winTitle, true);
        if (shot && shot.ok && shot.image_base64) {
          const fn = 'live_screen.jpg';
          liveShotPath = path.join(dir, fn);
          await fsp.writeFile(liveShotPath, Buffer.from(shot.image_base64, 'base64'));
          images.push({
            label: `当前窗口截图 (${shot.window?.title || winTitle || '前台'})`,
            file: fn,
            path: liveShotPath,
            url: `/media/handoffs/${encodeURIComponent(taskId)}/${encodeURIComponent(fn)}`,
            mime: shot.mime || 'image/jpeg',
            window: shot.window || null,
          });
        }
      } catch { /* ignore */ }
    }

    // Include collection items
    if (col && Array.isArray(col.items)) {
      for (const it of col.items) {
        const imgPath = it.annotated_path || it.raw_path;
        if (imgPath && fs.existsSync(imgPath)) {
          images.push({
            item_id: it.id,
            collection_id: col.id,
            label: it.role && ROLE_LABELS[it.role] ? `${it.title} (${ROLE_LABELS[it.role]})` : it.title,
            role: it.role || '',
            path: imgPath,
            raw_path: it.raw_path,
            url: it.annotated_url || it.raw_url,
            mime: 'image/png',
            crop: it.crop || null,
            note: it.note || '',
          });
        }
      }
    }

    const goal = String(payload.goal !== undefined ? payload.goal : (col?.goal || '')).trim();
    const intent = String(payload.intent !== undefined ? payload.intent : (col?.intent || '')).trim();
    const deliveryHint = String(payload.delivery || configStore?.getAgentBridgeConfig?.()?.default_delivery || 'window_paste');
    const interactive = deliveryHint === 'window_paste' || deliveryHint === 'clipboard_mcp';
    const title = String(payload.title || '').trim()
      || (kind === 'material_bundle' && col ? `素材包：${col.name}`
        : (kind === 'runtime_review' ? `运行审查：${flowBrief?.name || payload.flow_id || '当前流程'}`
          : (kind === 'create_flow' ? `新建任务流（${projectInfo?.name || projectId}）`
            : (flowBrief ? `优化任务流：${flowBrief.name}` : '妙妙助手 AI 协作任务'))));

    const resolvedUiGraphs = Array.isArray(payload.ui_graphs)
      ? payload.ui_graphs
      : (uiGraphStore && typeof uiGraphStore.list === 'function'
        ? (() => { try { return uiGraphStore.list({ project: projectInfo?.id || projectId || 'global' }); } catch { return []; } })()
        : []);

    let briefMd = '';
    if (kind === 'live_debug') {
      briefMd = buildLiveDebugBriefMd({
        taskId,
        debugSession: payload.debug_session || {},
        projectInfo,
        flowBrief,
        goal,
        engineReadiness: payload.engine_readiness || payload.debug_session?.engine_readiness || null,
        uiGraphs: resolvedUiGraphs,
      });
    } else if (kind === 'material_bundle' && col) {
      briefMd = buildMaterialBriefMd({ taskId, col, goal, intent, projectInfo, flowBrief, interactive });
    } else if (kind === 'runtime_review') {
      briefMd = buildReviewBriefMd({
        taskId,
        review: payload.review || { id: payload.review_id || '', flow_id: payload.flow_id || '', reason: payload.reason || '手动审查', source: payload.source || 'manual', mode: payload.mode || 'suggest' },
        projectInfo,
        flowBrief,
        subflowBrief: payload.subflow_brief || null,
        runInfo: payload.run_info || null,
        stats: payload.stats || null,
        logs: payload.logs || [],
        keyLogs: payload.key_logs || [],
        perfSummary: payload.perf_summary || null,
        engineReadiness: payload.engine_readiness || null,
        uiGraphs: resolvedUiGraphs,
        artifacts: payload.artifacts || [],
        screenshotPath: liveShotPath,
      });
    } else {
      briefMd = buildFlowBriefMd({
        taskId,
        kind,
        projectInfo,
        folder: payload.folder || '',
        flowKind: payload.flow_kind || 'main',
        flowBrief,
        goal,
        col,
        liveShotPath,
        interactive,
      });
    }

    const briefPath = path.join(dir, 'brief.md');
    const manifestPath = path.join(dir, 'manifest.json');
    const promptPath = path.join(dir, 'prompt.txt');

    const prompt = compactPromptFor({
      taskId,
      kind,
      title,
      briefPath,
      reviewId: payload.review_id || payload.review?.id || '',
      debugSessionId: payload.debug_session?.id || '',
      reviewMode: payload.debug_session?.review_mode || 'full',
      collectionId: col?.id || '',
      imageCount: images.length,
      images,
      goal,
      intent,
      delivery: deliveryHint,
    });

    const manifest = {
      task_id: taskId,
      kind,
      title,
      created_at: nowIso(),
      project: projectInfo ? { id: projectInfo.id, name: projectInfo.name, window_title: projectInfo.window_title || '', knowledge: projectInfo.knowledge || [] } : { id: projectId, knowledge: [] },
      folder: payload.folder || '',
      flow_kind: payload.flow_kind || '',
      flow_id: payload.flow_id || '',
      review_id: payload.review_id || payload.review?.id || '',
      collection_id: col?.id || '',
      intent,
      goal,
      brief_path: briefPath,
      manifest_path: manifestPath,
      flow: flowBrief,
      subflow: payload.subflow_brief || null,
      run: payload.run_info || null,
      stats: payload.stats || null,
      logs: payload.logs || null,
      collection: col ? {
        id: col.id,
        name: col.name,
        item_count: col.items.length,
        items: col.items,
      } : null,
      images,
    };

    await fsp.writeFile(briefPath, briefMd, 'utf8');
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    await fsp.writeFile(promptPath, prompt, 'utf8');

    const task = saveTask({
      id: taskId,
      kind,
      title,
      status: 'pending',
      project: projectId,
      flow_id: payload.flow_id || '',
      collection_id: col?.id || '',
      review_id: payload.review_id || payload.review?.id || '',
      intent,
      goal,
      brief_path: briefPath,
      manifest_path: manifestPath,
      prompt_path: promptPath,
      prompt,
      images,
      delivery: '',
      target_agent: '',
      dispatch_message: '',
      result_summary: '',
      cli_output: '',
      created_at: nowIso(),
      updated_at: nowIso(),
      dispatched_at: null,
      completed_at: null,
    });

    if (col && collectionStore) {
      collectionStore.update(col.id, {
        last_pushed_at: nowIso(),
        last_handoff_id: taskId,
      });
    }

    return task;
  }

  async function dispatchHandoff(taskId, opts = {}) {
    const task = getTask(taskId);
    if (!task) return { ok: false, error: `协作任务不存在: ${taskId}` };

    const cfg = configStore.getAgentBridgeConfig ? configStore.getAgentBridgeConfig() : {};
    const delivery = String(opts.delivery || cfg.default_delivery || 'clipboard_mcp').trim();
    const autoSubmit = opts.auto_submit !== undefined ? Boolean(opts.auto_submit) : Boolean(cfg.auto_submit_window);

    // Re-render delivery-aware prompt so window_paste/clipboard_mcp never asks for callback APIs
    const activePrompt = compactPromptFor({
      taskId: task.id,
      kind: task.kind,
      title: task.title,
      briefPath: task.brief_path,
      reviewId: task.review_id || '',
      collectionId: task.collection_id || '',
      imageCount: Array.isArray(task.images) ? task.images.length : 0,
      images: Array.isArray(task.images) ? task.images : [],
      goal: task.goal || '',
      intent: task.intent || '',
      delivery,
    });
    task.prompt = activePrompt;
    try {
      if (task.prompt_path) fs.writeFileSync(task.prompt_path, activePrompt, 'utf8');
    } catch { /* ignore */ }

    // Always try to put prompt on clipboard unless pure mcp_queue
    if (delivery === 'mcp_queue') {
      const updated = saveTask({
        ...task,
        status: 'pending',
        delivery: 'mcp_queue',
        target_agent: opts.agent_name || 'MCP 队列',
        dispatch_message: '已写入 MCP 任务队列，等待本机 Agent 拉取执行。',
        dispatched_at: nowIso(),
      });
      return { ok: true, delivery, task: summarizeTask(updated), message: updated.dispatch_message };
    }

    if (delivery === 'clipboard_mcp') {
      let copied = false;
      try {
        if (typeof runner.setClipboard === 'function') {
          await runner.setClipboard(task.prompt);
          copied = true;
        }
      } catch { /* ignore */ }
      const updated = saveTask({
        ...task,
        status: 'dispatched',
        delivery: 'clipboard_mcp',
        target_agent: opts.agent_name || '剪贴板 + MCP',
        dispatch_message: copied
          ? '已打包写入 MCP 队列并将协作指令复制到剪贴板，直接在任意 Agent 对话框 Ctrl+V 即可。'
          : '已打包写入 MCP 队列（请手动复制下方指令发送给本机 Agent）。',
        dispatched_at: nowIso(),
      });
      return { ok: true, delivery, copied, task: summarizeTask(updated), prompt: task.prompt, message: updated.dispatch_message };
    }

    if (delivery === 'window_paste') {
      const disc = await discoverAgents();
      let targetWin = null;
      if (opts.hwnd) {
        targetWin = disc.windows.find((w) => Number(w.hwnd) === Number(opts.hwnd))
          || disc.agents.find((a) => a.kind === 'window' && Number(a.hwnd) === Number(opts.hwnd));
      }
      if (!targetWin && opts.agent_id) {
        targetWin = disc.agents.find((a) => a.id === opts.agent_id && a.kind === 'window' && a.hwnd);
      }
      if (!targetWin && opts.window_title) {
        const q = String(opts.window_title).toLowerCase();
        targetWin = disc.windows.find((w) => String(w.title || '').toLowerCase().includes(q));
      }
      if (!targetWin && cfg.target_agent_id) {
        targetWin = disc.agents.find((a) => a.id === cfg.target_agent_id && a.kind === 'window' && a.hwnd);
      }
      if (!targetWin) {
        targetWin = disc.agents.find((a) => a.kind === 'window' && a.running && a.hwnd);
      }

      if (!targetWin || !targetWin.hwnd) {
        // Graceful fallback to clipboard_mcp so the user never loses the bundle
        try { await runner.setClipboard?.(task.prompt); } catch { /* ignore */ }
        const msg = '未检测到可聚焦的本机 Agent 窗口，已自动降级为「剪贴板 + MCP 队列」，请在目标 Agent 窗口按 Ctrl+V 粘贴。';
        const updated = saveTask({
          ...task,
          status: 'dispatched',
          delivery: 'clipboard_mcp',
          target_agent: '剪贴板 + MCP（未找到窗口）',
          dispatch_message: msg,
          dispatched_at: nowIso(),
        });
        return { ok: true, fallback: true, delivery: 'clipboard_mcp', task: summarizeTask(updated), prompt: task.prompt, message: msg };
      }

      const targetName = targetWin.window_title || targetWin.title || targetWin.name || `HWND ${targetWin.hwnd}`;
      let clipRes = await runner.setClipboard(task.prompt);
      if (clipRes && clipRes.ok === false) {
        await sleep(80);
        clipRes = await runner.setClipboard(task.prompt);
      }
      await runner.focusWindow(targetWin.hwnd);
      await sleep(340);
      await runner.sendCombo('ctrl+v', 0.06);
      if (autoSubmit) {
        await sleep(180);
        await runner.sendKey('enter', 0.05);
      }

      const msg = autoSubmit
        ? `已推送并提交到「${targetName}」（同时已同步到 MCP 队列与剪贴板）。`
        : `已聚焦「${targetName}」并粘贴任务指令（请确认输入框并按 Enter 发送，指令亦保留在剪贴板）。`;
      const updated = saveTask({
        ...task,
        status: 'dispatched',
        delivery: 'window_paste',
        target_agent: targetName,
        dispatch_message: msg,
        dispatched_at: nowIso(),
      });
      return { ok: true, delivery: 'window_paste', target: targetName, task: summarizeTask(updated), prompt: task.prompt, message: msg };
    }

    if (delivery === 'cli_exec') {
      const disc = await discoverAgents();
      let agent = opts.agent_id ? disc.agents.find((a) => a.id === opts.agent_id && a.kind === 'cli') : null;
      if (!agent && cfg.target_agent_id) {
        agent = disc.agents.find((a) => a.id === cfg.target_agent_id && a.kind === 'cli');
      }
      if (!agent) {
        agent = disc.agents.find((a) => a.kind === 'cli');
      }
      const cmdTemplate = String(opts.command || agent?.command || '').trim();
      if (!cmdTemplate) {
        return { ok: false, error: '未配置或检测到可用的 CLI Agent 命令，请在设置中配置自定义 CLI 命令模板。' };
      }
      const safeSingleLinePrompt = task.prompt.replace(/[\r\n]+/g, ' ').replace(/"/g, '\\"');
      const rendered = cmdTemplate
        .replace(/\{\{prompt\}\}/g, safeSingleLinePrompt)
        .replace(/\{\{brief_path\}\}/g, task.brief_path)
        .replace(/\{\{manifest_path\}\}/g, task.manifest_path)
        .replace(/\{\{prompt_file\}\}/g, task.prompt_path || '')
        .replace(/\{\{task_id\}\}/g, task.id)
        .replace(/\{\{project_root\}\}/g, ROOT_DIR);

      const cwd = String(opts.cwd || agent?.cwd || ROOT_DIR).trim() || ROOT_DIR;
      const targetName = opts.agent_name || agent?.name || 'CLI Agent';
      const updated = saveTask({
        ...task,
        status: 'in_progress',
        delivery: 'cli_exec',
        target_agent: targetName,
        dispatch_message: `已启动 CLI Agent「${targetName}」后台执行…`,
        cli_output: `$ ${rendered}\n`,
        dispatched_at: nowIso(),
      });

      const child = spawn(rendered, {
        cwd,
        shell: true,
        windowsHide: true,
        env: {
          ...process.env,
          MEO_TASK_ID: task.id,
          MEO_BRIEF_PATH: task.brief_path,
          MEO_MANIFEST_PATH: task.manifest_path,
          MEO_PROMPT_FILE: task.prompt_path || '',
        },
      });
      runningProcs.set(task.id, child);
      let outputBuf = `$ ${rendered}\n`;
      const appendOut = (chunk) => {
        outputBuf = (outputBuf + String(chunk || '')).slice(-24000);
        broadcast?.({ type: 'agent_task_output', task_id: task.id, chunk: String(chunk || ''), output: outputBuf });
      };
      child.stdout?.on('data', appendOut);
      child.stderr?.on('data', appendOut);
      child.on('error', (err) => {
        runningProcs.delete(task.id);
        const cur = getTask(task.id);
        if (cur) {
          saveTask({
            ...cur,
            status: 'error',
            cli_output: `${outputBuf}\n[启动失败] ${err.message}`,
            dispatch_message: `CLI 启动失败：${err.message}`,
          });
        }
      });
      child.on('close', (code) => {
        runningProcs.delete(task.id);
        const cur = getTask(task.id);
        if (cur) {
          const alreadyDone = cur.status === 'completed';
          saveTask({
            ...cur,
            status: alreadyDone ? 'completed' : (code === 0 ? 'completed' : 'error'),
            cli_output: outputBuf,
            dispatch_message: alreadyDone ? cur.dispatch_message : (code === 0 ? `CLI Agent 执行完毕（exit 0）` : `CLI Agent 退出码 ${code}`),
            completed_at: cur.completed_at || nowIso(),
          });
        }
      });

      return { ok: true, delivery: 'cli_exec', target: targetName, task: summarizeTask(updated), message: updated.dispatch_message };
    }

    if (delivery === 'webhook') {
      const disc = await discoverAgents();
      const agent = opts.agent_id ? disc.agents.find((a) => a.id === opts.agent_id && a.kind === 'webhook') : null;
      const url = String(opts.webhook_url || agent?.webhook_url || '').trim();
      if (!url || !/^https?:\/\//i.test(url)) {
        return { ok: false, error: '未配置有效的本地 Webhook 地址（需以 http:// 或 https:// 开头）' };
      }
      const manifest = readManifest(task.id);
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task_id: task.id,
          kind: task.kind,
          title: task.title,
          prompt: task.prompt,
          brief_path: task.brief_path,
          manifest_path: task.manifest_path,
          manifest,
        }),
        signal: AbortSignal.timeout(15000),
      });
      const respText = await resp.text().catch(() => '');
      if (!resp.ok) {
        return { ok: false, error: `Webhook 返回 HTTP ${resp.status}: ${respText.slice(0, 300)}` };
      }
      const updated = saveTask({
        ...task,
        status: 'dispatched',
        delivery: 'webhook',
        target_agent: agent?.name || url,
        dispatch_message: `已推送至 Webhook（${agent?.name || url}）`,
        dispatched_at: nowIso(),
      });
      return { ok: true, delivery: 'webhook', task: summarizeTask(updated), message: updated.dispatch_message };
    }

    return { ok: false, error: `不支持的推送方式: ${delivery}` };
  }

  function readManifest(taskId) {
    const task = getTask(taskId);
    if (!task || !task.manifest_path || !fs.existsSync(task.manifest_path)) return null;
    try { return JSON.parse(fs.readFileSync(task.manifest_path, 'utf8')); } catch { return null; }
  }

  function readBrief(taskId) {
    const task = getTask(taskId);
    if (!task || !task.brief_path || !fs.existsSync(task.brief_path)) return '';
    try { return fs.readFileSync(task.brief_path, 'utf8'); } catch { return ''; }
  }

  async function getTaskDetailForAgent(taskId, { includeImages = true, markInProgress = true } = {}) {
    let task = getTask(taskId);
    if (!task) return { ok: false, error: `协作任务不存在: ${taskId}` };
    if (markInProgress && ['pending', 'dispatched'].includes(task.status)) {
      task = saveTask({ ...task, status: 'in_progress' });
    }
    const manifest = readManifest(taskId);
    const brief = readBrief(taskId);
    const imagesPayload = [];
    if (includeImages && Array.isArray(task.images)) {
      for (const img of task.images.slice(0, 16)) {
        const fp = img.path || img.raw_path;
        if (!fp || !fs.existsSync(fp)) continue;
        try {
          const buf = await fsp.readFile(fp);
          imagesPayload.push({
            label: img.label || path.basename(fp),
            mime: img.mime || 'image/png',
            data: buf.toString('base64'),
          });
        } catch { /* ignore */ }
      }
    }
    return {
      ok: true,
      task: summarizeTask(task),
      brief,
      manifest,
      _images: imagesPayload,
    };
  }

  function completeTask(taskId, { summary = '', status = 'completed', artifacts = [] } = {}) {
    const task = getTask(taskId);
    if (!task) return { ok: false, error: `协作任务不存在: ${taskId}` };
    const nextStatus = ['completed', 'cancelled', 'error'].includes(status) ? status : 'completed';
    const updated = saveTask({
      ...task,
      status: nextStatus,
      result_summary: String(summary || '').trim().slice(0, 4000),
      artifacts: Array.isArray(artifacts) ? artifacts.slice(0, 30) : [],
      completed_at: nowIso(),
    });
    return { ok: true, task: summarizeTask(updated) };
  }

  function shutdown() {
    for (const proc of runningProcs.values()) {
      try { proc.kill(); } catch { /* ignore */ }
    }
    runningProcs.clear();
  }

  return {
    HANDOFFS_DIR,
    discoverAgents,
    listTasks,
    getTask,
    deleteTask,
    createHandoff,
    dispatchHandoff,
    getTaskDetailForAgent,
    completeTask,
    readBrief,
    readManifest,
    shutdown,
  };
}

module.exports = {
  createAgentBridge,
  ROLE_LABELS,
  INTENT_LABELS,
};
