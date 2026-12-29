'use strict';

const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { resolveSidecarUrl } = require('../../shared/sidecar-contract');
const { NodeError, scheduleDeadline, isStopError } = require('../primitives');
const MAX_BYTES = 32 * 1024 * 1024;

// The renderer supplies pixels, never an input route or an executable. Only
// accept responses bound to this request and the originally resolved service.
function createFrameAdapter(ctx, id) {
  let generation;
  const endpoint = () => {
    const config = ctx.host?.sidecar?.get?.(id);
    if (!config || config.id !== id || !config.project || config.project !== ctx.flow?.project) {
      throw new NodeError('渲染适配器必须是当前项目已登记的本地服务');
    }
    const rt = config.runtime;
    const identity = rt?.managed ? [rt.pid, rt.started_at].join('/') : 'external';
    if ((rt?.managed && (rt.status !== 'running' || !rt.pid || !rt.started_at)) ||
        (generation !== undefined && generation !== identity)) throw new NodeError('渲染服务已停止或换代，请重新绑定');
    generation = identity;
    const url = new URL(resolveSidecarUrl(config, '/v1/frame'));
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
        url.username || url.password || !url.port) {
      throw new NodeError('渲染适配器只允许带端口的 HTTP 回环地址');
    }
    return url.href;
  };
  const href = endpoint();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  const aborted = new AbortController();
  return {
    close() { aborted.abort(); agent.destroy(); },
    async captureFrame(source, { signal, timeoutMs }) {
      if (endpoint() !== href) throw new NodeError('渲染适配器绑定已变更');
      const requestId = randomUUID();
      const expire = new AbortController();
      const cancel = scheduleDeadline(timeoutMs, () => expire.abort());
      const signals = [aborted.signal, expire.signal, signal].filter(Boolean);
      try {
        const response = await new Promise((resolve, reject) => {
          const req = http.request(href, {
            method: 'POST', agent, signal: AbortSignal.any(signals),
            headers: { 'Content-Type': 'application/json', Accept: 'image/png' },
          }, resolve);
          req.once('error', reject);
          req.end(JSON.stringify({ requestId, source }));
        });
        try {
          const size = Number(response.headers['content-length']);
          if (response.statusCode !== 200 || response.headers['content-type'] !== 'image/png' ||
              response.headers['x-meo-request'] !== requestId || !Number.isSafeInteger(size) || size < 24 || size > MAX_BYTES) {
            throw new NodeError('渲染服务回执、类型或图像长度无效');
          }
          const tag = response.headers['x-meo-source'];
          if (!tag || !/^[A-Za-z0-9_-]{1,8192}$/.test(tag)) throw new NodeError('渲染帧缺少来源');
          const actual = JSON.parse(Buffer.from(tag, 'base64url').toString('utf8'));
          const data = Buffer.allocUnsafe(size);
          let written = 0;
          for await (const chunk of response) {
            if (written + chunk.length > size) throw new NodeError('渲染帧越界');
            written += chunk.copy(data, written);
          }
          if (!response.complete || written !== size || endpoint() !== href) throw new NodeError('渲染帧截断或来源变化');
          return { source: actual, data };
        } finally {
          // A complete but unread error body still owns the keep-alive socket.
          if (!response.readableEnded) response.destroy();
        }
      } catch (e) {
        if (isStopError(e)) throw e;
        if (expire.signal.aborted) throw new NodeError('渲染服务超时，未切换采集后端');
        throw e;
      } finally { cancel(); }
    },
  };
}

module.exports = { createFrameAdapter };
