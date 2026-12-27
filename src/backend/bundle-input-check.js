'use strict';

const { effectiveOptions, effectiveParams, splitOverrides, evalShowIf, planRows } = require('../shared/options');
const { resolveWindowTitleExpr } = require('../engine/window-target');
const { isStopError } = require('../engine/primitives');

const PATH_KEY = /(?:^|_)(?:path|exe|lnk|cmd|command|launcher|shortcut|program|binary|executable)(?:$|_)/i;
const PATH_LABEL = /启动命令|启动路径|客户端路径|快捷方式|程序路径|安装路径|可执行文件/;
const LAUNCH_KEY = /(?:^|_)(?:launch|launcher|start|client)_(?:cmd|command|exe|path)$/i;
const LAUNCH_LABEL = /启动命令|启动路径|客户端路径/;
const ROUTE_FILE = /(?:^|_)route_(?:file|path)$/i;
const list = v => Array.isArray(v) ? v : [];
const hasText = v => String(v ?? '').trim().length > 0;

function resolveBundleInputs(flow, step, mode) {
  const overrides = splitOverrides(flow, step?.use_custom_options ? step.options : null);
  const options = effectiveOptions(flow, overrides.optionOverrides);
  const paramOverrides = { ...overrides.paramOverrides, ...step?.params };
  const params = effectiveParams(flow, paramOverrides);
  let title = '';
  let unresolved = false;
  try {
    title = resolveWindowTitleExpr(flow.target?.window_title, {}, options, params);
  } catch (e) {
    if (isStopError(e)) throw e;
    unresolved = true;
  }
  const fields = [];
  for (const [tier, values, custom] of [['options', options, overrides.optionOverrides], ['params', params, paramOverrides]]) {
    for (const schema of list(flow[tier])) {
      if (!schema?.key || !evalShowIf(schema.showIf, values)) continue;
      const { key } = schema;
      const override = Object.hasOwn(custom, key) && custom[key] !== undefined;
      const field = { tier, schema, key, value: values[key], override };
      if (schema.type === 'plan_list' && schema.source?.kind === 'routes') {
        // The display model synthesizes IDs for rows with only a label. Those
        // must never count as a binding to an actual source entry.
        const saved = tier === 'params' ? flow.param_values : flow.option_values;
        field.rows = planRows(override ? custom[key] : saved?.[key], schema);
      }
      fields.push(field);
    }
  }
  return { flow, title, unresolved, fields, child: (mode || flow.settings?.execution_mode) === 'child_session' };
}

// Only infer exclusive launchers from a resolved, dynamic target and paired title
// parameters. A selector name, translated label or shared project alone is not proof.
function inactiveLauncher(input, key) {
  const source = String(input.flow.target?.window_title || '').trim();
  if (!input.title || !/^=|\{/.test(source)) return false;
  const titles = input.fields.filter(f => /_window_title$/i.test(f.key) && hasText(f.value) && source.includes('.' + f.key));
  if (!titles.some(t => String(t.value).trim() === input.title)) return false;
  const matches = titles.filter(t => key.startsWith(t.key.slice(0, -'window_title'.length)));
  return matches.length === 1 && String(matches[0].value).trim() !== input.title;
}

function inputItem(input, field, source, reason) {
  return {
    flow_id: input.flow.id, flow_name: input.flow.name || input.flow.id, key: field.key,
    label: field.schema.label || field.key, tier: field.tier, source, reason,
    ...(field.override ? { override: true } : {}),
  };
}

function checkBundleInputs(inputs, windows, strippedPaths) {
  const stripped = new Set(list(strippedPaths).filter(s => s?.flow_id && s.key)
    .map(s => JSON.stringify([s.flow_id, String(s.scope).includes('param') ? 'params' : 'options', s.key])));
  const paths = new Map();
  const routes = new Map();
  const missingTitles = new Set();
  // Older packages can contain ad hoc values without a schema. Keep the warning
  // but don't expose a direct editor for untyped fields.
  const flows = new Map(inputs.map(i => [i.flow.id, i.flow]));
  for (const s of list(strippedPaths)) {
    const flow = flows.get(s?.flow_id);
    if (!flow || !s?.key) continue;
    const tier = String(s.scope).includes('param') ? 'params' : 'options';
    const values = tier === 'params' ? flow.param_values : flow.option_values;
    if (list(flow[tier]).some(f => f?.key === s.key) || !Object.hasOwn(values || {}, s.key) || hasText(values[s.key])) continue;
    paths.set(JSON.stringify([flow.id, tier, s.key]), {
      flow_id: flow.id, flow_name: flow.name || flow.id, key: s.key, label: s.label || s.key,
      source: 'sanitized', reason: 'file_path',
    });
  }
  for (const input of inputs) {
    const { flow, title, fields, unresolved, child } = input;
    if (unresolved) missingTitles.add(flow.name || flow.id);
    const matched = !child && title && windows.some(w => !w.minimized && !w.uipi_blocked
      && String(w.title).toLowerCase().includes(title.toLowerCase()));
    const queues = fields.filter(f => f.rows);
    const files = fields.filter(f => ROUTE_FILE.test(f.key) && ['string', 'text', 'file', 'path'].includes(f.schema.type || 'string'));
    // Avoid guessing which pair to suppress if multiple independent queues/files exist.
    const alternative = queues.length === 1 && files.length === 1 ? files[0] : null;
    for (const q of queues) {
      if (hasText(alternative?.value) || q.rows.some(r => r && r.enabled !== false && (hasText(r.path) || hasText(r.id)))) continue;
      const item = inputItem(input, q, 'schema', 'empty_queue');
      if (alternative) item.alternative = inputItem(input, alternative, 'schema', 'route_file');
      routes.set(JSON.stringify([flow.id, q.tier, q.key, q.override]), item);
    }
    for (const f of fields) {
      if (f === alternative || !['string', 'text', 'file', 'path'].includes(f.schema.type || 'string') || hasText(f.value)) continue;
      const sig = JSON.stringify([flow.id, f.tier, f.key]);
      const sanitized = stripped.has(sig);
      if (!sanitized && !PATH_KEY.test(f.key) && !PATH_LABEL.test(f.schema.label)) continue;
      const launcher = LAUNCH_KEY.test(f.key) || LAUNCH_LABEL.test(f.schema.label);
      if (launcher && inactiveLauncher(input, f.key)) continue;
      if (launcher && matched && !f.schema.required) continue;
      const reason = launcher && !f.schema.required ? 'launch_or_open' : 'file_path';
      const item = inputItem(input, f, sanitized ? 'sanitized' : 'schema', reason);
      paths.set(sig + ':' + f.override, item);
    }
  }
  const checks = [];
  if (missingTitles.size) {
    checks.push({
      id: 'unresolved_window_titles', title: '目标窗口待确认', status: 'warn',
      summary: '无法解析窗口标题的任务流有 ' + [...missingTitles].join('、'),
      detail: '请核对目标窗口表达式和当前策略、参数，运行时变量可能尚未赋值。',
    });
  }
  const launch = [...paths.values()].filter(it => it.reason === 'launch_or_open').length;
  checks.push({
    id: 'local_paths_to_configure', title: '当前配置的本机路径', status: paths.size ? 'warn' : 'ok',
    summary: paths.size ? '当前有 ' + paths.size + ' 个空路径需要核对' : '未发现需要补填的本机路径',
    detail: [
      launch && '启动命令可在手动打开对应窗口后留空。只需配置当前选用的启动分支。',
      paths.size > launch && '请根据流程用途核对文件路径。',
      [...paths.values()].some(i => i.override) && '含步骤覆盖的项请在自动任务中调整。',
    ].filter(Boolean).join(''),
    items: [...paths.values()],
  });
  if (routes.size) {
    checks.push({
      id: 'route_inputs_to_configure', title: '路线配置', status: 'warn',
      summary: '有 ' + routes.size + ' 个路线队列未启用任何路线',
      detail: '请在「路线」添加或录制，然后同步并启用至少一条。'
        + ([...routes.values()].some(i => i.alternative) ? '列有自定义路线文件时，可选择填写文件路径。' : ''),
      items: [...routes.values()],
    });
  }
  return checks;
}

module.exports = { resolveBundleInputs, checkBundleInputs };
