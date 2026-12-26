'use strict';

const winhelper = require('./winhelper');

// Native slots are only reusable after the last consumer has acknowledged the RPC.
const active = new Map();

function discardPendingFrames(params) {
  for (const name of [params?.sourceShm, params?.templateShm, params?.shmName]) {
    const frame = active.get(name);
    if (frame) frame.discard = true;
  }
}

async function release(frame) {
  active.delete(frame.shmName);
  if (!winhelper.isRunning() || winhelper.restartCount() !== frame.generation) return;
  const { shmName, leaseId, discard } = frame;
  const result = await winhelper.call('release_capture_shm', { shmName, leaseId, discard }, 5000);
  if (!result?.released) throw new Error('截图缓冲区已失效，无法确认帧归属');
}

async function withCaptureFrames(consume) {
  const held = [];
  async function borrow(captureId, region = '', slot = 'frame') {
    const frame = await winhelper.call('export_capture_shm', {
      captureId: Number(captureId), region: String(region || ''), slot, lease: true,
    }, 10000);
    if (!frame?.ok || !frame.shmName || !(frame.leaseId > 0)) {
      throw new Error('当前本机助手不支持截图租约，请重新构建 winhelper');
    }
    frame.generation = winhelper.restartCount();
    frame.discard = false;
    active.set(frame.shmName, frame);
    held.push(frame);
    return frame;
  }

  let failure;
  try {
    return await consume(borrow);
  } catch (e) {
    failure = e;
    for (const frame of held) frame.discard = true;
    throw e;
  } finally {
    if (held.length) {
      const results = await Promise.allSettled(held.map(release));
      const error = results.find(r => r.status === 'rejected');
      if (error && !failure) throw error.reason;
    }
  }
}

function frameConsumer(fn) {
  return (...args) => withCaptureFrames(borrow => fn(borrow, ...args));
}

module.exports = { withCaptureFrames, frameConsumer, discardPendingFrames };
