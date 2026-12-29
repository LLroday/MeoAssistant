'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const hint = '请启动对应的妙妙助手，在「设置 → MCP 配置接入」重新核对入口和 --data-dir，重载客户端后用 get_handoff_context 核对实例。';

function checkConnectionArg(flag, value) {
  if (['--api', '--data-dir', '--token'].includes(flag) && (!value?.trim() || value.startsWith('--'))) {
    throw new Error(`${flag} 缺少参数值，请核对客户端配置。`);
  }
}

function defaultDataDirs() {
  const dirs = [path.resolve(__dirname, '../data')];
  const roaming = process.env.APPDATA || (process.platform === 'win32' && path.join(os.homedir(), 'AppData', 'Roaming'));
  if (roaming) {
    dirs.push(path.join(roaming, '妙妙助手', 'data'), path.join(roaming, 'meo-assistant', 'data'));
  }
  return dirs;
}

function readSession(dataDir) {
  let session;
  try {
    session = JSON.parse(fs.readFileSync(path.join(dataDir, '.runtime-session.json'), 'utf8'));
  } catch (e) {
    const detail = e.code === 'ENOENT' ? '未找到运行会话' : '无法读取运行会话';
    throw new Error(`指定数据目录${detail}。${hint}`);
  }
  const { baseUrl, port, pid, token } = session || {};
  // Only a desktop-published loopback origin may supply an implicit token.
  if (!Number.isInteger(port) || port < 1 || port > 65535 ||
      !['127.0.0.1', 'localhost', '[::1]'].some(host => baseUrl === `http://${host}:${port}`) ||
      !Number.isSafeInteger(pid) || pid < 1 || typeof token !== 'string' || /[\r\n]/.test(token)) {
    throw new Error(`运行会话信息无效。${hint}`);
  }
  try {
    process.kill(pid, 0);
  } catch (e) {
    // Probing a running elevated process from a standard account may return EPERM.
    if (e.code !== 'EPERM') throw new Error(`运行会话对应的进程已退出或不可用。${hint}`);
  }
  return { api: baseUrl, token, dataDir };
}

function resolveConnection({ dataDir, api, token }, candidates) {
  const endpoint = api ? api.replace(/\/+$/, '') : '';
  let session;
  if (dataDir) {
    session = readSession(path.resolve(dataDir));
    if (endpoint && session.api !== endpoint) {
      throw new Error(`--api 与指定数据目录的运行会话不一致。${hint}`);
    }
  } else {
    const active = [];
    for (const dir of candidates || defaultDataDirs()) {
      let found;
      try { found = readSession(dir); }
      catch { continue; } // Auto-discovery may include absent or inactive installations.
      if (!endpoint || endpoint === found.api) active.push(found);
    }
    if (active.length > 1) throw new Error(`发现多个运行会话，无法确定目标。${hint}`);
    session = active[0];
    // A direct --api can address a standalone backend. Never borrow another
    // endpoint's session token, or guess a default port for a missing session.
    if (!session && endpoint) return { api: endpoint, token: token || '' };
    if (!session) throw new Error(`未找到可用的本机运行会话。${hint}`);
  }
  return { ...session, token: token || session.token };
}

// Stdio clients may outlive the desktop. Bind one directory per client, but
// re-read its endpoint and per-boot credential on every call.
function createToolTransport(options) {
  let dataDir = options.dataDir;
  return async function send(route, body, signal, requiredCapability = '') {
    const conn = resolveConnection({ ...options, dataDir });
    dataDir = conn.dataDir;
    const request = async ({ api, token }, payload) => {
      try {
        return await fetch(api + route, {
          method: 'POST', redirect: 'error', body: payload, signal,
          headers: { 'Content-Type': 'application/json', ...(token && { 'X-Meo-Token': token }) },
        });
      } catch (e) {
        if (signal?.aborted) throw e;
        // Malformed fetch inputs may include headers in the exception message.
        throw new Error('后端连接异常，无法确认操作是否执行。请检查对应实例的运行记录，避免重复操作。');
      }
    };
    // Pin the read-only check and the action to the same endpoint and token.
    // A credential change requires a new check, never a cached capability.
    const post = async target => {
      if (requiredCapability) {
        const check = await request(target, JSON.stringify({ name: 'get_handoff_context', args: {} }));
        if (check.status === 401) return check;
        const info = await check.json().catch(() => null);
        if (!check.ok || info?.ok !== true || info.capabilities?.[requiredCapability] !== true) {
          throw new Error('当前运行实例未确认支持 ' + requiredCapability + '，未发送操作。请更新并重启对应实例。');
        }
      }
      return request(target, body);
    };
    let response = await post(conn);
    if (response.status !== 401) return response;
    await response.body?.cancel();
    if (options.token) throw new Error('HTTP 401，指定的 --token 或 MEO_API_TOKEN 认证失败。请核对显式认证配置。');
    if (dataDir) {
      // The backend rejects 401 before dispatch. Never replay on a timeout,
      // connection reset or an unchanged credential.
      const fresh = resolveConnection({ ...options, dataDir });
      if (fresh.token !== conn.token || fresh.api !== conn.api) {
        response = await post(fresh);
        if (response.status !== 401) return response;
        await response.body?.cancel();
      }
    }
    throw new Error(`HTTP 401，本机会话认证失败。${hint}`);
  };
}

module.exports = { checkConnectionArg, resolveConnection, createToolTransport };
