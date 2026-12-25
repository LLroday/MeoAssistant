'use strict';

// The optional manifest contains plain data and selectors, never native I/O.
// An absent adapter disables its compatibility methods without masking a broken module.
let extension;
try {
  extension = require('../../adapters/catalog/manifest');
} catch (e) {
  if (e.code !== 'MODULE_NOT_FOUND' || !e.message.startsWith("Cannot find module '../../adapters/catalog/manifest'")) throw e;
}
const sdkEntries = extension ? [extension.documentation] : [];
const sdkNames = extension ? [extension.sdkName] : [];

function bindCatalogSdk(ctx) {
  if (!extension) return {};
  const key = extension.sdkName;
  return {
    [key]() {
      if (ctx.host.readCatalog) return ctx.host.readCatalog(ctx.flow?.project);
      if (ctx.host[key]) return ctx.host[key]();
      throw new Error('当前宿主未提供项目目录读取能力');
    },
  };
}
const strategyFields = extension?.fields || [];
function strategyValues(item = {}) {
  return Object.fromEntries(strategyFields.map(({ key, type }) => {
    const number = Number(item[key]);
    return [key, type === 'boolean' ? Boolean(item[key]) : Number.isFinite(number) ? Math.max(0, number) : 0];
  }));
}

module.exports = { strategyFields, strategyValues, extension, sdkEntries, sdkNames, bindCatalogSdk };
