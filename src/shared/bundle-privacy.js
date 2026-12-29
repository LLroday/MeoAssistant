'use strict';

// This is a conservative audit, not an expression rewriter. Report only locations,
// never excerpts: a warning may travel in the same archive as the cleaned field.
const drive = /(?:^|[^a-zA-Z0-9])(?:[a-zA-Z]:[\\/]|\\{2,4}[\p{L}\d_.-]+\\+[\p{L}\d_$.-]+|\/(?:home|Users)\/[^\s/]+)/u;
const credential = /(?:\b(?:bearer|basic)\s+[a-zA-Z0-9+_.=-]{12,}|https?:\/\/[^/\s:@]+:[^/\s@]+@|[?&](?:access_token|token|api[_-]?key|password|secret)=[^&\s]+|\b(?:password|api[_-]?key|access_token|secret|authorization)\b["']?\s*[:=]\s*["'][^"'\n]{4,}["'])/i;
const privateId = /(?:\b(?:run|cap|media|demo)_[a-f0-9]{8,}|(?:hwnd|uid|账号|帐号)\s*[=:：]\s*\d{4,}|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}\b)/i;
const routeFile = /(?:^|[\\/])routes[\\/]|(?:^|[^a-z0-9])[\w-]*route\.json(?:$|[^a-z0-9])/i;
const routePath = s => typeof s === 'string' && (routeFile.test(s) || /\.[a-z0-9_-]*route\.json\b/i.test(s));
const sensitiveKey = /^(?:password|passwd|secret|client_secret|api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|cookie|authorization|uid|user_id|account_id|session_id|(?:(?:adb|device)[_-]?)?serial|adbPath|physicalId)$/i;

// A script cannot be rewritten safely. Keep the report free of matched values.
function deviceScriptProblem(text) {
  return typeof text === 'string' && /\b(?:createBackend|probeBackends|adbPath|frameSource)\b/.test(text)
    && (drive.test(text) || /\b(?:serial|adbPath|physicalId)\b["'\x60]?\s*(?:\])?\s*[:=]\s*["'\x60][^"'\x60]/i.test(text));
}

function shareProblem(text, includeRoutes = true) {
  if (typeof text !== 'string' || !text) return '';
  if (drive.test(text)) return '本机路径';
  if (deviceScriptProblem(text)) return '设备本机绑定';
  if (privateId.test(text)) return '身份信息或运行编号';
  if (credential.test(text)) return '认证信息';
  if (/data:image\/|(?:iVBORw0KGgo|\/9j\/4)[\w+/]{16}/i.test(text)) return '未审查的内嵌图片';
  if (!includeRoutes && routePath(text)) return '残留路线文件引用';
  return '';
}
function executableIssues(flow, includeRoutes = true) {
  const found = [];
  function add(text,location) {
    const reason = shareProblem(text, includeRoutes);
    if (reason) found.push({location,reason});
  }
  add(flow.script, 'script');
  for (const [i,n] of (flow.nodes || []).entries()) add(n?.values?.code, 'nodes['+i+'].values.code');
  return found;
}

// Leave headroom for the JSON request envelope around a complete file.
const MAX_BUNDLE_FILE_BYTES = 139 * 1024 * 1024;
const MAX_BUNDLE_BODY_BYTES = MAX_BUNDLE_FILE_BYTES + 1024 * 1024;
module.exports = { shareProblem, executableIssues, routePath, sensitiveKey, deviceScriptProblem, MAX_BUNDLE_FILE_BYTES, MAX_BUNDLE_BODY_BYTES };
