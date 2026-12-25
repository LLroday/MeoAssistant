import test from 'node:test';
import assert from 'node:assert/strict';
import { chapters, lessons, searchLessons } from '../src/ui/help/chapters.mjs';
import { installMessage, installRequest, mcpConfigJson, verifyRequest } from '../src/ui/help/mcp.mjs';
import { getEngineGuide } from '../src/shared/sdk-registry.js';
import { TOOL_SCHEMAS } from '../src/backend/tools/schemas.js';

test('help starts with MCP, supports cross-chapter search and includes actionable exercises', () => {
  assert.equal(chapters[0].articles[0].id, 'connect');
  assert.equal(new Set(lessons.map(a => a.id)).size, lessons.length);
  for (const article of lessons) {
    assert.ok(article.title && article.summary && article.steps.length);
    assert.ok(article.steps.every(s => s.title && s.text));
    if (article.chapter !== 'start') assert.ok(article.prompt);
    if (article.code) assert.ok(article.prompt.includes(article.code));
  }
  for (const [query, id] of [[' mCp 安装', 'connect'], ['表格 预览', 'automation'], ['ocr 导出', 'export-status']]) {
    assert.ok(searchLessons(query).some(a => a.id === id));
  }
  assert.deepEqual(searchLessons('missing-topic-name'), []);
});

test('installation request includes only the current server launch fields, with intact arguments', () => {
  const dataDir = 'D:\\Example Folder\\数据';
  for (const server of [
    { command: 'node', args: ['bin/mcp-server.js', '--data-dir', dataDir] },
    { command: '妙妙助手.exe', args: ['mcp-server.cjs', '--data-dir', dataDir], env: { ELECTRON_RUN_AS_NODE: '1' } },
  ]) {
    const json = mcpConfigJson({ ...server, token: 'secret', packaged: true, standalone_entry: 'private' });
    const message = installMessage(json);
    assert.equal(message, installRequest + '\n\n' + json);
    assert.deepEqual(JSON.parse(json), { mcpServers: { 'meo-assistant': server } });
    assert.ok(!message.includes('secret'));
  }
  for (const invalid of [null, {}, {command: 'node', args: []}, {command: 'node', args: [null]},
    {command: 'node', args: ['foo'], env: { BAD: null }}]) {
    assert.equal(installMessage(mcpConfigJson(invalid)), '');
  }
});

test('connection instructions point to real tools and the current read-only quickstart', () => {
  for (const name of ['get_engine_guide', 'get_handoff_context']) {
    assert.ok(TOOL_SCHEMAS.some(s => s.function.name === name));
    assert.ok(verifyRequest.includes(name) && installRequest.includes(name));
  }
  const { ok, section } = getEngineGuide('quickstart');
  assert.ok(ok && section.id === 'quickstart' && section.title.includes('快速上手'));
});
