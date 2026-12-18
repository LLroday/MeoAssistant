import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createProjectStore } = require('../src/backend/projects.js');
const { createKnowledgeStore, auditHealth, matchesScreenLink } = require('../src/backend/knowledge-store.js');
const { createToolkit } = require('../src/backend/tools/index.js');
const { TOOL_SCHEMAS } = require('../src/backend/tools/schemas.js');

function mkTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'meo-kn-test-'));
}

test('P1 Store: auto-migrates legacy projects.json inline knowledge to data/knowledge/<project>.json', () => {
  const dir = mkTmpDir();
  try {
    const legacy = {
      version: 2,
      projects: [
        {
          id: 'demo-app',
          name: '测试应用',
          kind: 'game',
          knowledge: [
            {
              id: 'kn_legacy_1',
              category: 'controls',
              title: '长按 W 触发自动前进',
              detail: '持续按住 W 超过 1 秒后松开仍会继续前进，急停需轻点 S。',
              source: 'user',
              verification: 'verified_user',
              evidence: '用户实测',
            },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(legacy, null, 2), 'utf8');

    const store = createProjectStore(dir);
    const list = store.list();
    const demo = list.find((p) => p.id === 'demo-app');
    assert.ok(demo, 'project should exist');
    assert.equal(demo.knowledge_count, 1);
    assert.equal(demo.knowledge_health.verified_count, 1);
    assert.equal(demo.knowledge, undefined, 'list() should not dump bulky inline knowledge arrays');

    // Migrated dedicated file should exist and projects.json should drop bulky inline knowledge
    const dedicatedFile = path.join(dir, 'knowledge', 'demo-app.json');
    assert.equal(fs.existsSync(dedicatedFile), true);
    const savedProjectsJson = JSON.parse(fs.readFileSync(path.join(dir, 'projects.json'), 'utf8'));
    const rawDemo = savedProjectsJson.projects.find((p) => p.id === 'demo-app');
    assert.equal(Object.prototype.hasOwnProperty.call(rawDemo, 'knowledge'), false);

    // get(id) keeps backwards compatibility by attaching knowledge
    const fullDemo = store.get('demo-app');
    assert.equal(fullDemo.knowledge.length, 1);
    assert.equal(fullDemo.knowledge[0].id, 'kn_legacy_1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 BM25 Hybrid Search: Chinese 2-grams, 1-char exact, keybinds, tags, and screen/flow entity links', () => {
  const dir = mkTmpDir();
  try {
    const ks = createKnowledgeStore(dir);
    ks.upsert('p1', {
      id: 'kn_ocr',
      category: 'ui_quirks',
      title: '大地图标题「弗利斯城邦」fast OCR 易漏首字',
      detail: '顶部标题左侧圆点紧贴首字，fast 档常漏掉「弗」读成「利斯城邦」，需同帧 accurate 回退。',
      tags: ['大地图', 'OCR', '切图'],
      links: { screens: ['graph_main:screen_2'], flows: ['flow_sweep_1'], assets: [], configs: [] },
      verification: 'verified_probe',
      source: 'live_debug',
    }, { actor: 'agent' });
    ks.upsert('p1', {
      id: 'kn_key',
      category: 'controls',
      title: '战斗键位映射：F1 自动战斗与 Q/R 技能',
      detail: '副本满星后按 F1 启停内置自动战斗；用户对调了 Q 大招与 R 宠物技能。',
      tags: ['战斗', '键位', 'F1'],
      links: { screens: ['graph_main:screen_battle'], flows: ['flow_combat_1'], assets: ['icon_ult.png'], configs: ['skills.json'] },
      verification: 'verified_user',
      source: 'user',
    }, { actor: 'user' });
    ks.upsert('p1', {
      id: 'kn_corrupt',
      category: 'ui_quirks',
      title: '????????? UI ?????',
      detail: '??????????????? (1920x1080) ???????????',
      verification: 'hypothesis',
      source: 'agent',
    }, { actor: 'agent' });

    // Query Chinese phrase
    const r1 = ks.search('p1', { query: '大地图 OCR 漏字' });
    assert.ok(r1.results.length >= 1);
    assert.equal(r1.results[0].id, 'kn_ocr');
    assert.ok(r1.results[0].score > 0);
    assert.ok(r1.results[0].snippet.length > 0);

    // Query 1-char Chinese exact match
    const rChar = ks.search('p1', { query: '弗' });
    assert.equal(rChar.results[0].id, 'kn_ocr');

    // Query keybind F1 / Q
    const rKey = ks.search('p1', { query: 'F1 自动战斗' });
    assert.equal(rKey.results[0].id, 'kn_key');

    // Entity link filter: matches both short screenId and qualified graphId:screenId
    assert.equal(matchesScreenLink('graph_main:screen_2', 'screen_2'), true);
    assert.equal(matchesScreenLink('graph_main:screen_2', 'graph_main:screen_2'), true);
    assert.equal(matchesScreenLink('graph_main:screen_2', 'other_graph:screen_2'), false);

    const rScreen = ks.search('p1', { linked_screen: 'screen_2' });
    assert.equal(rScreen.results.length, 1);
    assert.equal(rScreen.results[0].id, 'kn_ocr');

    const rFlow = ks.search('p1', { linked_flow: 'flow_combat_1' });
    assert.equal(rFlow.results.length, 1);
    assert.equal(rFlow.results[0].id, 'kn_key');

    // Progressive disclosure summary_only
    const rSum = ks.search('p1', { query: '大地图', summary_only: true });
    assert.equal(rSum.results[0].id, 'kn_ocr');
    assert.equal(rSum.results[0].detail, undefined);
    assert.ok(rSum.results[0].detail_preview.includes('顶部标题'));

    // Health audit catches mojibake entry with zero false positives
    const health = auditHealth(ks.list('p1'));
    assert.equal(health.total, 3);
    assert.equal(health.verified_count, 2);
    assert.equal(health.hypothesis_count, 1);
    assert.equal(health.corrupted_count, 1);
    assert.deepEqual(health.corrupted_ids, ['kn_corrupt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 Human-Sovereignty Lock Guard: blocks silent Agent overwrite/delete/supersedes and supports proposal accept/reject', () => {
  const dir = mkTmpDir();
  try {
    const ks = createKnowledgeStore(dir);
    // User creates locked entry
    const created = ks.upsert('p1', {
      id: 'kn_locked',
      category: 'pitfalls',
      title: '测试红线：严禁领取消耗体力',
      detail: '压测通关后必须点「不领取结算」。',
      tags: ['红线'],
      links: { flows: ['flow_test'] },
      locked: true,
      verification: 'verified_user',
      source: 'user',
    }, { actor: 'user' });
    assert.equal(created.item.locked, true);
    assert.equal(created.blocked_by_lock, false);

    // Agent tries to overwrite locked entry -> diverted into pending_proposals!
    const agentAttempt = ks.upsert('p1', {
      id: 'kn_locked',
      title: '测试红线：可以消耗体力领取',
      detail: 'Agent 误判可以点领取结算。',
      tags: ['自动建议'],
      evidence: '某次测试误判',
      reason: '检测到奖励按钮亮起',
      source: 'agent',
    }, { actor: 'agent' });
    assert.equal(agentAttempt.blocked_by_lock, true);
    assert.equal(agentAttempt.proposal_saved, true);
    assert.equal(agentAttempt.item.title, '测试红线：严禁领取消耗体力', 'original locked title must remain intact');
    assert.equal(agentAttempt.item.pending_proposals.length, 1);

    // Agent cannot delete locked entry directly
    const delBlocked = ks.delete('p1', 'kn_locked', { actor: 'agent' });
    assert.equal(delBlocked.deleted, false);
    assert.equal(delBlocked.blocked_by_lock, true);

    // Agent supersedes skips locked entry safely
    const supAttempt = ks.upsert('p1', {
      title: '另一条新机制',
      detail: '尝试通过 supersedes 删掉锁定条目',
      supersedes: ['kn_locked'],
      source: 'agent',
    }, { actor: 'agent' });
    assert.deepEqual(supAttempt.skipped_locked_supersedes, ['kn_locked']);
    assert.equal(ks.getByIds('p1', ['kn_locked']).length, 1);

    // User rejects bad proposal
    const propId = agentAttempt.proposal.id;
    const rejected = ks.resolveProposal('p1', 'kn_locked', propId, 'reject');
    assert.equal(rejected.ok, true);
    assert.equal(rejected.item.pending_proposals.length, 0);
    assert.equal(rejected.item.title, '测试红线：严禁领取消耗体力');

    // Agent submits good proposal -> user accepts -> merges tags & upgrades to verified_user
    const goodAttempt = ks.upsert('p1', {
      id: 'kn_locked',
      title: '测试红线：严禁领取消耗体力（含倍率框）',
      detail: '压测通关后必须点「不领取结算」，切勿勾选 3 倍领取。',
      tags: ['倍率'],
      evidence: '新截图实证',
      source: 'live_debug',
    }, { actor: 'agent' });
    const accepted = ks.resolveProposal('p1', 'kn_locked', goodAttempt.proposal.id, 'accept');
    assert.equal(accepted.ok, true);
    assert.equal(accepted.item.title, '测试红线：严禁领取消耗体力（含倍率框）');
    assert.equal(accepted.item.verification, 'verified_user');
    assert.ok(accepted.item.tags.includes('红线') && accepted.item.tags.includes('倍率'));
    assert.equal(accepted.item.pending_proposals.length, 0);

    // Legacy Agent update omitting tags/links must NOT wipe existing metadata on unlocked item
    ks.upsert('p1', { id: 'kn_locked', locked: false }, { actor: 'user' });
    const partialAgent = ks.upsert('p1', {
      id: 'kn_locked',
      title: '测试红线：严禁领取消耗体力（含倍率框）',
      detail: '补充细节',
      source: 'agent',
    }, { actor: 'agent' });
    assert.ok(partialAgent.item.tags.includes('红线'));
    assert.deepEqual(partialAgent.item.links.flows, ['flow_test']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1/P2 Media Upload & Markdown Export/Import round-trip', () => {
  const dir = mkTmpDir();
  try {
    const ks = createKnowledgeStore(dir);
    // 1x1 transparent PNG
    const tinyPngB64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const savedImg = ks.saveMediaBase64('p1', { name: 'proof.png', data: tinyPngB64, caption: '实机证明' });
    assert.ok(savedImg.url.startsWith('/media/knowledge/p1/'));
    assert.equal(fs.existsSync(path.join(ks.mediaDirFor('p1'), savedImg.filename)), true);

    ks.upsert('p1', {
      id: 'kn_rt',
      category: 'strategy',
      title: '双倍活动前 6 次优先刷满',
      detail: '1. 前 6 次有额外奖励\n2. 配合 3 倍只需 2 把',
      tags: ['活动', '体力'],
      locked: true,
      links: { screens: ['g1:activity_page'], flows: ['flow_stamina'], assets: [], configs: [] },
      images: [{ id: savedImg.id, url: savedImg.url, caption: '实机证明' }],
      evidence: '用户实测',
    }, { actor: 'user' });

    const md = ks.exportMarkdown('p1', { name: '测试项目' });
    assert.ok(md.includes('## 双倍活动前 6 次优先刷满'));
    assert.ok(md.includes('<!-- meo-kn:'));

    // Import into a brand new project + add a hand-written plain Markdown section
    const mdWithCustom = `${md}\n## 手写补充踩坑\n\n进入界面前需等待 1.5 秒加载动画结束。\n`;
    const imp = ks.importMarkdown('p2', mdWithCustom, { mode: 'merge', actor: 'user' });
    assert.equal(imp.imported, 2);
    const p2Items = ks.list('p2');
    const restored = p2Items.find((x) => x.id === 'kn_rt');
    assert.ok(restored);
    assert.equal(restored.locked, true);
    assert.deepEqual(restored.tags, ['活动', '体力']);
    assert.deepEqual(restored.links.screens, ['g1:activity_page']);
    assert.equal(restored.images.length, 1);

    const custom = p2Items.find((x) => x.title === '手写补充踩坑');
    assert.ok(custom);
    assert.equal(custom.verification, 'verified_user');
    assert.ok(custom.detail.includes('1.5 秒'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 MCP Toolkit Contract: search_project_knowledge, get_project_knowledge, summary_only, and lock guard', async () => {
  const dir = mkTmpDir();
  try {
    const projectStore = createProjectStore(dir);
    projectStore.create({ id: 'test-proj', name: '测试项目', kind: 'game' });
    projectStore.upsertKnowledge('test-proj', {
      id: 'kn_mcp_1',
      category: 'ui_quirks',
      title: '弹窗关闭按钮位于右上角 (1869, 44)',
      detail: '1920x1080 基准下通用关闭按钮坐标固定，不要盲按 ESC。',
      tags: ['弹窗', '坐标'],
      links: { screens: ['default:shop_modal'], flows: ['flow_shop'] },
      locked: true,
      verification: 'verified_user',
      source: 'user',
    }, { actor: 'user' });

    // Schemas must expose the new read tools
    const schemaNames = new Set(TOOL_SCHEMAS.map((t) => t.function?.name || t.name));
    assert.equal(schemaNames.has('search_project_knowledge'), true);
    assert.equal(schemaNames.has('get_project_knowledge'), true);

    const toolkit = createToolkit({ projectStore });

    // 1. list_project_knowledge with summary_only=true
    const listed = await toolkit.runTool('list_project_knowledge', { project_id: 'test-proj', summary_only: true });
    assert.equal(listed.ok, true);
    assert.equal(listed.summary_only, true);
    assert.equal(listed.locked_count, 1);
    assert.equal(listed.knowledge[0].detail, undefined);
    assert.ok(listed.knowledge[0].detail_preview.includes('1920x1080'));

    // 2. search_project_knowledge
    const searched = await toolkit.runTool('search_project_knowledge', {
      project_id: 'test-proj',
      query: '右上角 关闭按钮',
      linked_screen: 'shop_modal',
    });
    assert.equal(searched.ok, true);
    assert.equal(searched.count, 1);
    assert.equal(searched.results[0].id, 'kn_mcp_1');

    // 3. get_project_knowledge
    const fetched = await toolkit.runTool('get_project_knowledge', {
      project_id: 'test-proj',
      ids: ['kn_mcp_1'],
    });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.count, 1);
    assert.ok(fetched.item.detail.includes('不要盲按 ESC'));

    // 4. Agent upsert on locked entry -> diverted to proposal
    const upserted = await toolkit.runTool('upsert_project_knowledge', {
      project_id: 'test-proj',
      id: 'kn_mcp_1',
      title: '改写测试',
      detail: '新内容',
    });
    assert.equal(upserted.ok, true);
    assert.equal(upserted.blocked_by_lock, true);
    assert.equal(upserted.proposal_saved, true);

    // 5. Agent delete on locked entry -> denied
    const deleted = await toolkit.runTool('delete_project_knowledge', {
      project_id: 'test-proj',
      item_id: 'kn_mcp_1',
    });
    assert.equal(deleted.ok, false);
    assert.equal(deleted.blocked_by_lock, true);

    // 6. Partial MCP update omitting category/evidence preserves existing metadata
    projectStore.upsertKnowledge('test-proj', { id: 'kn_mcp_1', locked: false, evidence: '实拍截图1' }, { actor: 'user' });
    const partialMcp = await toolkit.runTool('upsert_project_knowledge', {
      project_id: 'test-proj',
      id: 'kn_mcp_1',
      title: '弹窗关闭按钮位于右上角 (1869, 44)',
      detail: '1920x1080 基准下通用关闭按钮坐标固定，不要盲按 ESC。',
      tags: ['弹窗', '坐标', '关闭'],
    });
    assert.equal(partialMcp.ok, true);
    assert.equal(partialMcp.item.category, 'ui_quirks');
    assert.equal(partialMcp.item.evidence, '实拍截图1');
    assert.equal(partialMcp.item.source, 'user');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
