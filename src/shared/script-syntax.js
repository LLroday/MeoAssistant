'use strict';

const vm = require('node:vm');

function wrapSource(code, mode = 'async') {
  const src = String(code || '');
  if (mode === 'dsl') {
    return `(function(b) { "use strict";\n${src}\n})`;
  }
  return `(async function(meo, inputs, props) { "use strict";\n${src}\n})`;
}

function validateUserCode(code, mode = 'async') {
  try {
    // eslint-disable-next-line no-new
    new vm.Script(wrapSource(code, mode), { filename: 'meoscript.js' });
    return { ok: true };
  } catch (e) {
    let line = null;
    const m = /meoscript\.js:(\d+)/.exec(String(e.stack || ''));
    if (m) line = Math.max(1, Number(m[1]) - 1);
    return { ok: false, error: e.message || String(e), line };
  }
}

module.exports = { wrapSource, validateUserCode };
