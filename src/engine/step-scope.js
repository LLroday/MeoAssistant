'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

// Retain the originating token across awaits. The executor can already have
// advanced to another node before a cancelled host request resolves.
const active = new AsyncLocalStorage();

function createStep(parent, runtime) {
  const controller = new AbortController();
  const before = parent?.signal || runtime?.stopController?.signal;
  return {
    parent, controller, cancelled: false,
    signal: before ? AbortSignal.any([controller.signal, before]) : controller.signal,
  };
}

function runInStep(token, callback) { return active.run(token, callback); }
function currentStep() { return active.getStore(); }

function cancelStep(token) {
  if (!token) return;
  token.cancelled = true;
  token.controller?.abort();
}

function isCancelled(token) {
  for (let cur = token; cur; cur = cur.parent) {
    if (cur.cancelled || cur.signal?.aborted) return true;
  }
  return false;
}

module.exports = { createStep, runInStep, currentStep, cancelStep, isCancelled };
