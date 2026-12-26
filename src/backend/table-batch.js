'use strict';

const { revisionOf } = require('./flow-revision');
const { parseTable, mapTable, formatRows } = require('./table-data');
const { tableFields } = require('../shared/auto-task-contract');

function validateTableArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('表格请求需要对象');
  if (!tableFields.action.enum.includes(args.action)) throw new Error('无效的表格操作 action');
  const exporting = args.action.startsWith('export_');
  for (const [name, value] of Object.entries(args)) {
    const spec = tableFields[name];
    if (!Object.hasOwn(tableFields, name) || !value || typeof value !== spec.type || Array.isArray(value)
        || (spec.enum && !spec.enum.includes(value))) throw new Error('无效的表格参数 ' + name);
    if ((exporting && !['action','task_id','format'].includes(name)) || (!exporting && name === 'task_id')) {
      throw new Error('当前操作不接受 ' + name);
    }
  }
  if (exporting ? !args.task_id?.trim() : !args.flow_id?.trim()) throw new Error('缺少目标队列或流程 ID');
}

function stepData(steps) {
  return steps.map(step => [step.row_key, step.flow_id, step.options]);
}

function validateTableTask(task) {
  const meta = task.table_batch;
  if (!meta) return;
  if (!meta.mapping || !meta.key_column || !meta.flow_revision || !task.steps.length
      || revisionOf({ rows: stepData(task.steps) }) !== meta.rows_revision
      || task.steps.some(s => !s.row_key || s.flow_id !== meta.flow_id || s.type !== 'flow'
        || !s.use_custom_options || s.repeat_count !== 1 || !s.enabled || s.on_error !== 'continue')) {
    throw new Error('表格行或映射已变更，请重新导入并检查预览');
  }
}

function exportRow(task, step, runner, includeArtifacts) {
  const ledger = task.state.execution_progress;
  const id = revisionOf({ task: task.id, step: step.id, repeat: 1 });
  const item = ledger?.items?.[id];
  const last = item?.attempts?.at(-1);
  const run_id = last?.run_id || last?.prior_run_id || '';
  let status = item?.status || 'pending';
  let acceptance = last?.acceptance || 'unchecked';
  if (status === 'running') status = 'unknown';
  if (acceptance === 'pending' && run_id) {
    acceptance = runner.getRunAcceptance?.(run_id)?.status || 'pending';
    if (acceptance === 'passed' && last.execution_status === 'success') status = 'success';
    if (acceptance === 'failed') status = 'error';
  }
  const result = { row_key: step.row_key, status, acceptance, run_id, attempts: item?.attempts?.length || 0 };
  if (includeArtifacts) {
    const artifacts = run_id && /^[A-Za-z0-9_-]{1,120}$/.test(run_id) ? runner.getArtifacts?.(run_id) || [] : [];
    // Keep only public summaries. Never export opaque artifact data, variables,
    // targets, parameters, system paths, or internal errors with the results.
    result.artifact_count = artifacts.length;
    result.artifacts = artifacts.slice(-20).map(a => ({
      id: String(a.id || '').slice(0, 96), kind: String(a.kind || '').slice(0, 64),
      title: String(a.title || '').slice(0, 128), summary: String(a.summary || '').slice(0, 512),
    }));
  }
  return result;
}

function exportTable(task, runner, args) {
  if (!task?.table_batch) throw new Error('请指定表格生成的队列');
  if (task.active_execution) throw new Error('请先等待队列结束，再导出逐行结果');
  validateTableTask(task);
  const failedOnly = args.action === 'export_failed';
  const meta = task.table_batch;
  const rows = [];
  let unresolved = 0;
  for (const step of task.steps) {
    const result = exportRow(task, step, runner, !failedOnly);
    if (['unknown', 'pending', 'skipped'].includes(result.status)) unresolved++;
    if (!failedOnly) rows.push(result);
    else if (result.status === 'error' && result.acceptance !== 'pending') {
      const mapped = Object.entries(meta.mapping).map(([key, column]) => [column, step.options[key]]);
      rows.push(Object.fromEntries([...mapped, [meta.key_column, step.row_key]]));
    }
  }
  const format = args.format || 'json';
  return {
    task_id: task.id, cycle_key: task.state.execution_progress?.cycle_key || '', count: rows.length, unresolved,
    format, content: formatRows(rows, format),
  };
}

async function tableBatch({ args, storage, runner, get, create }) {
  validateTableArgs(args);
  if (args.action.startsWith('export_')) return exportTable(get(args.task_id), runner, args);
  const table = parseTable(args.content, args.format);
  const flow = await storage.loadFlow(args.flow_id);
  if (!flow || flow.id !== args.flow_id) throw new Error('无法读取所选任务流');
  const mode = args.execution_mode || 'local';
  const { mapped, report } = mapTable(table, flow, args.key_column, args.mapping);
  if (mode === 'child_session' && flow.supports_child_session === false) report.errors.push({message:'当前流程不支持子会话'});
  const meta = {
    flow_id: flow.id, flow_revision: revisionOf(flow), key_column: args.key_column, mapping: args.mapping,
  };
  const preview_id = report.errors.length ? '' : revisionOf({ meta, mode, content: args.content, format: args.format });
  if (args.action === 'preview') return { ...report, preview_id };
  if (!preview_id) throw new Error('表格有异常，请重新检查预览。' + report.errors[0].message);
  if (preview_id !== args.preview_id) throw Object.assign(new Error('表格、映射或流程版本已变更，请重新预览'), { status: 409 });
  const steps = mapped.map(({ row_key, options }) => ({
    id: 'row_' + revisionOf({ flow_id: flow.id, row_key }), row_key,
    type: 'flow', flow_id: flow.id, label: args.key_column + ' · ' + row_key,
    flow_name: flow.name, project: flow.project || '', use_custom_options: true, options, on_error: 'continue',
  }));
  const task = create({
    name: args.name?.trim() || (flow.name || flow.id) + ' · 表格 ' + steps.length + ' 行',
    project: flow.project || '', enabled: false, trigger: { type: 'manual' }, execution_mode: mode,
    steps, table_batch: { ...meta, rows_revision: revisionOf({ rows: stepData(steps) }) },
  });
  return { task_id: task.id, count: steps.length, preview_id, started: false };
}

module.exports = { tableBatch, validateTableTask, exportTable };
