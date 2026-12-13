'use strict';

const { readJsonBody } = require('./util');

function createRouter() {
  const routes = [];

  function add(method, pattern, handler) {
    const m = String(method || 'GET').toUpperCase();
    const re = pattern instanceof RegExp ? pattern : new RegExp(`^${String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
    routes.push({ method: m, re, handler });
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
      await r.handler(ctx, match);
      return true;
    }
    return false;
  }

  return { add, dispatch };
}

module.exports = { createRouter };
