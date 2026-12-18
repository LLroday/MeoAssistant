'use strict';

const { readJsonBody } = require('./util');

function createRouter() {
  const routes = [];

  function add(method, pattern, handler) {
    const m = String(method || 'GET').toUpperCase();
    let re;
    const paramNames = [];
    if (pattern instanceof RegExp) {
      re = pattern;
    } else {
      const escaped = String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const withParams = escaped.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
        paramNames.push(name);
        return '([^/]+)';
      });
      re = new RegExp(`^${withParams}$`);
    }
    routes.push({ method: m, re, paramNames, handler });
  }

  async function dispatch(req, res, url, services) {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = url.pathname;
    let cachedBody = null;
    let bodyRead = false;
    const ctx = {
      req,
      res,
      url,
      params: {},
      services,
      async body(limitBytes) {
        if (!bodyRead) {
          cachedBody = await readJsonBody(req, limitBytes);
          bodyRead = true;
        }
        return cachedBody;
      },
    };
    for (const r of routes) {
      if (r.method !== method) continue;
      const match = r.re.exec(pathname);
      if (!match) continue;
      ctx.params = {};
      for (let i = 0; i < r.paramNames.length; i += 1) {
        try {
          ctx.params[r.paramNames[i]] = decodeURIComponent(match[i + 1] || '');
        } catch {
          ctx.params[r.paramNames[i]] = match[i + 1] || '';
        }
      }
      await r.handler(ctx, match);
      return true;
    }
    return false;
  }

  return { add, dispatch };
}

module.exports = { createRouter };
