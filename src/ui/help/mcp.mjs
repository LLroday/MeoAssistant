// Only the stdio launch fields belong in a client configuration. Never copy
// the surrounding health response, session file or an inferred fallback port.
export function mcpConfigJson(entry) {
  const { command, args, env } = entry || {};
  const validText = v => typeof v === 'string' && v.trim() !== '';
  if (!validText(command) || !Array.isArray(args) || !args.length || !args.every(validText)) return '';
  if (env != null && (typeof env !== 'object' || Array.isArray(env) ||
    Object.values(env).some(v => typeof v !== 'string'))) return '';
  const server = { command, args };
  if (env && Object.keys(env).length) server.env = env;
  return JSON.stringify({ mcpServers: { 'meo-assistant': server } }, null, 2);
}

export const verifyRequest = '请通过 meo-assistant 实际调用 get_engine_guide，参数为 {"topic":"quickstart"}。只报告 ok、section.id 和 section.title。再用空参数 {} 调用 get_handoff_context，只报告 instance_id 的前 8 位。如果工具不可用或调用失败，说明失败步骤和脱敏报错。不要运行任务。';

export const installRequest = [
  '请根据下面的 JSON，直接为当前用户在你的客户端安装并启用妙妙助手的本地 MCP 服务 meo-assistant。',
  '按客户端支持的格式合并，保留 command、完整 args 和提供的 env，不覆盖其他服务。同名配置不一致时先说明差异。如果需要授权、重启或手动配置，告诉我具体操作。',
  verifyRequest,
].join('\n');

export function installMessage(json) {
  return json ? installRequest + '\n\n' + json : '';
}
