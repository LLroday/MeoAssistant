import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMeoSdk, validateUserCode } = require('../src/engine/sandbox');
const { SDK_CATALOG, SDK_CATEGORIES, VALID_MEO_ROOT_PROPS, VALID_MEO_SUB_PROPS, getSdkDoc, searchSdk } = require('../src/shared/sdk-registry');
const { createToolkit } = require('../src/backend/tools');
const { newFlow } = require('../src/shared/flow');
const { validate } = require('../src/shared/validation');

test('every public SDK member has one exact, searchable entry and one validated example', async t => {
  const { sdk } = createMeoSdk({ settings: {}, host: {} });
  const tools = createToolkit({});
  const names = new Set(), categories = new Set(SDK_CATEGORIES.map(d => d.id));
  let methods = 0;
  assert.deepEqual(VALID_MEO_ROOT_PROPS, new Set(Object.keys(sdk)));
  for (const [key, value] of Object.entries(sdk)) {
    const leaves = typeof value === 'object' && value ? Object.keys(value).filter(k => typeof value[k] === 'function') : [];
    if (leaves.length) {
      assert.deepEqual(VALID_MEO_SUB_PROPS[key], new Set(leaves));
      for (const member of leaves) names.add('meo.' + key + '.' + member);
      methods += leaves.length;
    } else {
      names.add('meo.' + key);
      if (typeof value === 'function') methods++;
    }
  }
  assert.equal(names.size, SDK_CATALOG.length);
  assert.deepEqual(new Set(SDK_CATALOG.map(item => item.name)), names);
  for (const name of names) {
    const query = name.slice(4);
    const doc = getSdkDoc(name).item;
    assert.equal(doc?.name, name);
    assert.equal(getSdkDoc(query).item?.name, name);
    assert.equal(searchSdk(query).items[0]?.name, name);
    assert.ok(categories.has(doc.category), name);
    const results = await tools.runTool('search_sdk', { query: name, category: doc.category });
    assert.deepEqual(results.items.map(d => d.name), [name]);
    assert.ok(doc.signature.includes(name) && doc.summary && doc.returns && doc.example, name);
    assert.equal(validateUserCode(doc.example).ok, true, name);
    const flow = { ...newFlow('SDK sample'), mode: 'script', script: doc.example };
    assert.deepEqual(validate(flow).errors, [], name);
  }
  t.diagnostic('Validated ' + methods + ' methods and ' + (names.size - methods) + ' properties');
});

test('case-sensitive constructor lookup, keyword discovery and unknown symbol diagnostics', () => {
  const { sdk } = createMeoSdk({ settings: {}, host: {} });
  assert.match(getSdkDoc('Box').item.signature, /^new meo\.Box/);
  assert.equal(getSdkDoc('box').item.name, 'meo.box');
  assert.ok(searchSdk('ocr').total > 1);
  for (const method of ['meo.releaseAllKey', 'meo.window.ensureUnblockd', 'meo.device.probeBackend']) {
    assert.equal(validate({ ...newFlow('typo'), mode: 'script', script: 'await ' + method + '()' }).ok, false);
  }
  for (const doc of require('../src/shared/sdk-methods').entries) {
    if (!/^meo\.(?:Box$|box$|computeAssetScaleForFrame$|solver\.|nav\.(?:dist2d|bearingDeg|angleDiffDeg|smoothRoutePoints|findLookaheadTarget|projectTarget|create|optimizeRoute))/.test(doc.name)) continue;
    new Function('meo', doc.example)(sdk);
  }
});

test('audio template key and slot constraints are visible to SDK lookup and flow validation', () => {
  const { inspectChecks } = require('../src/shared/scan-contract');
  const validateScript = script => validate({ ...newFlow('audio contract'), mode: 'script', script });
  assert.match(searchSdk('meo.audio.registerTemplate').items[0].summary, /128 KiB/);
  assert.equal(validateScript('await meo.audio.registerTemplate({ templateKy: "missing" });').ok, false);
  assert.equal(validateScript('await meo.audio.templateMatch({templateKey: ""})').ok, false);
  assert.equal(validateScript('const key = "test"; await meo.audio.templateMatch({key});').ok, true);
  assert.match(inspectChecks([{ kind: 'audio_template_match', id: 'a' }]).join(''), /templateKey/);
  assert.match(inspectChecks([{ kind: 'audio_band_energy', slot: 'k'.repeat(129) }]).join(''), /slot/);
});
