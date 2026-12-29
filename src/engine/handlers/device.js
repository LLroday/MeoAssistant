'use strict';

const { Result, NodeError } = require('../primitives');
const { currentStep } = require('../step-scope');
const { createDeviceScope } = require('../device-session');
const { assertAdbSource } = require('../backends/adb-target');
const { parseDeviceAction } = require('../../shared/device-action');

async function deviceNode(ctx, node, props, inputs) {
  const { options, action, values, write } = parseDeviceAction(props);
  if (ctx.dryRun) return new Result('then', { receipt: { dryRun: true, executed: false } });
  if (write && !inputs.expected) throw new NodeError('设备输入必须连接本轮读取的 source');
  const devices = createDeviceScope(ctx, (currentStep() || ctx.activeStepCancel)?.signal);
  try {
    if (write) {
      const { source } = await devices.request(1, options, 'inspect');
      assertAdbSource(source, inputs.expected);
    }
    const receipt = await devices.request(1, options, action, values);
    return new Result('then', { receipt, source: receipt.source, results: receipt.results || {} });
  } finally { await devices.close(); }
}

module.exports = { 'window.device': deviceNode };
