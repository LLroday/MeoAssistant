'use strict';

class NodeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NodeError';
  }
}

class StopRun extends Error {
  constructor(status = 'stopped', message = '') {
    super(message || status);
    this.name = 'StopRun';
    this.status = status;
  }
}

class Result {
  constructor(port = null, outputs = {}, jump = null) {
    this.port = port;
    this.outputs = outputs || {};
    this.jump = jump;
  }
}

function ok(port = 'then', outputs = {}) {
  return new Result(port, outputs);
}

module.exports = { NodeError, StopRun, Result, ok };
