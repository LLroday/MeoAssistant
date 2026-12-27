import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runBundleEnvCheck } = require('../src/backend/bundle-env-check');

function sample() {
  return {
    id: 'flow_example', kind: 'main',
    target: { window_title: '=opt.channel == "east" ? param.east_window_title : param.west_window_title' },
    options: [{ key: 'channel', type: 'select', default: 'west',
      choices: [{ value: 'east' }, { value: 'west' }] }],
    option_values: { channel: 'east' },
    params: [
      { key: 'east_window_title', default: 'Local editor' }, { key: 'west_window_title', default: 'Remote editor' },
      { key: 'east_launch_cmd', default: '' }, { key: 'west_launch_cmd', default: '' },
    ],
  };
}

function withRoutes() {
  const flow = sample();
  flow.options.push({ key: 'deliveries', type: 'plan_list', source: { kind: 'routes' }, default: [] });
  flow.params.push({ key: 'custom_route_path', type: 'string', default: '' });
  return flow;
}

async function check(flow, { windows = [], tasks, stripped = [], extra = [] } = {}) {
  const flows = [flow, ...extra];
  const result = await runBundleEnvCheck({
    runner: { listWindows: async () => windows },
    storage: { loadFlow: async id => flows.find(f => f.id === id) },
    projectStore: { get: () => ({ window_title: 'Fallback' }) },
    autoTaskManager: tasks,
  }, {
    flowIds: flows.map(f => f.id), projectId: 'test', autoTaskIds: tasks ? ['root'] : [],
    importResult: { sanitized_source: { stripped_local_paths: stripped } },
  });
  const ids = Object.fromEntries(result.checks.map(c => [c.id, c]));
  return { result, ids, paths: ids.local_paths_to_configure.items, routes: ids.route_inputs_to_configure?.items };
}

const open = { title: 'Local editor • document', client_width: 1200, client_height: 800 };

test('uses only the active target and launcher while preserving sanitized metadata and defaults', async () => {
  const flow = sample();
  const stripped = ['east_launch_cmd', 'west_launch_cmd', 'source_file'].map(key => ({
    scope: 'flow_param_default', flow_id: flow.id, key,
  }));
  flow.params.push({ key: 'source_file', default: 'input.csv' });
  const { paths, result } = await check(flow, { stripped: [...stripped, ...stripped] });
  assert.deepEqual(result.target_titles, ['Local editor']);
  assert.deepEqual(paths.map(p => [p.key, p.tier, p.reason, p.source]), [['east_launch_cmd', 'params', 'launch_or_open', 'sanitized']]);
  flow.param_values = { east_launch_cmd: 'configured' };
  assert.equal((await check(flow, { stripped })).paths.length, 0);
});

test('an open window satisfies its own optional launcher only, not an unrelated file', async () => {
  const flow = sample();
  flow.params.push({ key: 'working_path', default: '' });
  flow.options.push({ key: 'other_path', showIf: [{ key: 'channel', equals: 'west' }] });
  const { paths, ids } = await check(flow, { windows: [open] });
  assert.equal(ids.other_windows, undefined);
  assert.deepEqual(paths.map(i => [i.key, i.reason]), [['working_path', 'file_path']]);
  flow.params[2].required = true;
  assert.equal((await check(flow, { windows: [open] })).paths.length, 2);
});

test('wrong target, blocked, minimized, editor and local windows for child sessions cannot satisfy launchers', async () => {
  const flow = sample();
  for (const win of [{ title: 'Remote editor' }, { ...open, uipi_blocked: true }, { ...open, minimized: true }, { ...open, process_name: 'Code.exe' }]) {
    assert.equal((await check(flow, { windows: [win] })).paths.length, 1);
  }
  flow.settings = { execution_mode: 'child_session' };
  assert.equal((await check(flow, { windows: [open] })).paths.length, 1);
});

test('unresolved expressions warn and do not silently omit paths', async () => {
  const flow = sample();
  flow.target.window_title = '=unknown_variable.invalid';
  const { ids, paths } = await check(flow);
  assert.equal(ids.unresolved_window_titles.status, 'warn');
  assert.equal(paths.length, 2);
});

test('route file and enabled queue are alternatives, disabled rows are not active', async () => {
  const flow = withRoutes();
  const prior = structuredClone(flow);
  const { paths, routes } = await check(flow);
  assert.equal(paths.length, 1);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].tier, 'options');
  assert.equal(routes[0].alternative.key, 'custom_route_path');
  assert.equal(routes[0].alternative.tier, 'params');
  assert.deepEqual(flow, prior);
  flow.option_values.deliveries = [{ name: 'Label only' }, null, 'Not bound'];
  assert.equal((await check(flow)).routes.length, 1);
  flow.option_values.deliveries = [{ id: 'a', enabled: false }];
  assert.equal((await check(flow)).routes.length, 1);
  flow.param_values = { custom_route_path: 'documents/path.json' };
  assert.equal((await check(flow)).routes, undefined);
  flow.param_values.custom_route_path = '  ';
  flow.option_values.deliveries = JSON.stringify([{ path: 'documents/path.json', enabled: true }]);
  assert.equal((await check(flow)).routes, undefined);
});

test('unrelated plan lists and non-unique alternatives stay independent', async () => {
  const flow = withRoutes();
  flow.options.push({ key: 'picks', type: 'plan_list', default: [] });
  flow.params.push({ key: 'return_route_path', default: '' });
  const { routes, paths } = await check(flow);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].alternative, undefined);
  assert.equal(paths.length, 3);
});

test('nested task checks honor effective step overrides instead of display summaries or inactive defaults', async () => {
  const flow = withRoutes();
  const opts = { channel: 'west', west_launch_cmd: '', deliveries: [{ id: 'route-id' }] };
  const tasks = {
    preview: async () => ({ items: [{ auto_task_id: 'child', children: [
      { step_id: 'custom', flow_id: flow.id, options: { deliveries: '1 项' } },
      { execution_mode: 'disabled', target: 'Disabled' },
    ] }] }),
    get: id => ({ steps: id === 'child' ? [{ id: 'custom', use_custom_options: true, options: opts }] : [] }),
  };
  const { result, routes, paths } = await check(flow, { tasks });
  assert.deepEqual(result.target_titles, ['Remote editor']);
  assert.equal(routes, undefined);
  assert.deepEqual(paths.map(p => [p.key, p.override]), [['west_launch_cmd', true]]);
});

test('unrelated subflow fallback does not add another required target to a main flow', async () => {
  const sub = { id: 'sub', kind: 'sub', target: { window_title: 'Unselected default' } };
  const { result, ids } = await check(sample(), { windows: [open], extra: [sub] });
  assert.deepEqual(result.target_titles, ['Local editor']);
  assert.equal(ids.other_windows, undefined);
});

test('legacy metadata may warn about an untyped value but may not create an editable field', async () => {
  const flow = sample();
  flow.param_values = { legacy_location: '' };
  const stripped = ['legacy_location', 'unknown'].map(key => ({ flow_id: flow.id, scope: 'flow_param_value', key }));
  const { paths } = await check(flow, { windows: [open], stripped });
  assert.deepEqual(paths.map(p => [p.key, p.tier]), [['legacy_location', undefined]]);
});

test('unavailable flow data is reported independently from valid configuration', async () => {
  const result = await runBundleEnvCheck({ storage: { loadFlow: async () => null } }, { flowIds: ['missing'] });
  assert.equal(result.checks.find(c => c.id === 'flow_unavailable').status, 'warn');
});
