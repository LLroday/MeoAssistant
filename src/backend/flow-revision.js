'use strict';

const { createHash } = require('node:crypto');

// Compare the same normalized content used by the runner. Timestamps alone can
// collide within a write burst, and older files acquire dates on every load.
function revisionOf(flow) {
  const { created_at, updated_at, ...content } = flow;
  return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

function requireRevision(flow, expected) {
  if (expected === undefined) return;
  if (typeof expected !== 'string' || !flow || revisionOf(flow) !== expected) {
    const err = new Error('任务流版本冲突，磁盘内容已变更。请保留草稿并核对最新版本。');
    err.status = 409;
    throw err;
  }
}

module.exports = { revisionOf, requireRevision };
