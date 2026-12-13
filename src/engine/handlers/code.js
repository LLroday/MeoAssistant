'use strict';

const { Result } = require('../primitives');
const { runScriptBody } = require('../sandbox');

const HANDLERS = {};

HANDLERS['code.script'] = async (ctx, node, p, inputs) => {
  const out = await runScriptBody(ctx, p.code || '', {
    inputs,
    props: p,
    nodeId: node.id,
    allowedPorts: ['then', 'true', 'false', 'failed'],
  });
  return new Result(out.port, out.outputs);
};

HANDLERS['code.expr_node'] = async (ctx, node, p, inputs) => {
  const out = await runScriptBody(ctx, p.code || '', {
    inputs,
    props: p,
    nodeId: node.id,
  });
  return new Result(null, { result: out.outputs?.result ?? null });
};

module.exports = HANDLERS;
