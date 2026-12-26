'use strict';

// Port for legacy flows and their original table format. No engine dependencies.
const sdkName = 'loadApCatalog';
const legacyPathKey = 'ap_products_catalog_path';
const legacyRoute = '/api/ap-catalog';
const defaultFile = 'ap_products_catalog.csv';

function bindings(flow = {}) {
  const result = [];
  const fallback = (flow.params || []).find(p => p.key === 'building_name')?.default;
  for (const opt of flow.options || []) {
    if (opt?.type !== 'strategy_list') continue;
    const group = opt.catalogGroup || opt.buildingType || (opt.key === 'strategy' && fallback);
    if (group) result.push({ key: opt.key, group: String(group).trim() });
  }
  return result;
}

function fallbackPath(settings, flow) {
  return flow?.param_values?.catalog_csv_path || settings?.[legacyPathKey] || defaultFile;
}
function requestedPath(input) { return input.path ?? input.products_path; }

const documentation = {
  name: 'meo.' + sdkName, category: 'data_files',
  signature: 'const catalog = meo.loadApCatalog()',
  summary: '可选旧版 CSV 适配器，同步读取当前项目的目录。只读，不会修改流程。用 sync_catalog 预览并确认更新。',
  params: [], returns: '{ buildingsByType, productsByType, files }',
  example: 'const catalog = meo.loadApCatalog();\nmeo.log(Object.keys(catalog.productsByType).join(","));',
  tags: ['兼容', 'CSV', '目录', 'sync_catalog'],
};

const fields = [
  { key: 'requireFullQueue', type: 'boolean', label: '需占满单队列', override: 'full_queue_mode', help: '仅在可填满队列时启用' },
  { key: 'minMaterialCount', type: 'number', label: '原材料 ≥', step: 10, help: '最低原材料数量，0 表示不限' },
  { key: 'maxProductStock', type: 'number', label: '条目库存 <', step: 10, help: '低于此值时补货，0 表示不限' },
];

module.exports = { fields, sdkName, legacyRoute, bindings, fallbackPath, requestedPath, documentation };
