'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { NODE_TYPES } = require('./nodes');
const { compileBuilderDsl } = require('./dsl');

const { code, baseFlow, custom, timeoutMs } = workerData;
for (const node of custom) NODE_TYPES[node.type] = node;
parentPort.postMessage(compileBuilderDsl(code, baseFlow, { timeoutMs }));
