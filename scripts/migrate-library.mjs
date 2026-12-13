import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createProjectStore } = require('../src/backend/projects');
const { normalizeFlow } = require('../src/shared/flow');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'data');
const flowsDir = path.join(dataDir, 'flows');

const ASSIGNMENTS = {
  flow_45aa5bbeec: { project: 'switching-heroes', folder: '', kind: 'main' },
  flow_26f4966a86: { project: 'switching-heroes', folder: '导航', kind: 'sub' },
  flow_cf37669e8d: { project: 'switching-heroes', folder: '导航', kind: 'sub' },
  flow_74c7073f0c: { project: 'switching-heroes', folder: '导航', kind: 'sub' },
  flow_6aa47df411: { project: 'switching-heroes', folder: '存档', kind: 'sub' },
  flow_b1d568c96d: { project: 'switching-heroes', folder: '存档', kind: 'sub' },
  flow_4a50102b35: { project: 'switching-heroes', folder: '存档', kind: 'sub' },
  flow_de4fda4625: { project: 'switching-heroes', folder: '启动与登录', kind: 'sub' },
  flow_c23d582706: { project: 'switching-heroes', folder: '启动与登录', kind: 'sub' },
  flow_bf8945b9e1: { project: 'switching-heroes', folder: '启动与登录', kind: 'sub' },
  flow_eceaa50d88: { project: 'switching-heroes', folder: '启动与登录', kind: 'sub' },
  flow_eef92b4760: { project: 'switching-heroes', folder: '启动与登录', kind: 'sub' },
  flow_f1d4823824: { project: 'global', folder: '示例', kind: 'main' },
  flow_1a3001872e: { project: 'global', folder: '示例', kind: 'main' },
  flow_85f5185f39: { project: 'tools', folder: '调试', kind: 'tool' },
  flow_8b195530ae: { project: 'tools', folder: '调试', kind: 'tool' },
};

const projectStore = createProjectStore(dataDir);
projectStore.list();

if (!projectStore.get('switching-heroes')) {
  projectStore.create({
    id: 'switching-heroes',
    name: 'Switching Heroes',
    kind: 'game',
    description: 'Switching Heroes 自动化任务流集合',
    icon: 'gamepad-2',
    color: '#7c5cff',
    window_title: 'Switching Heroes',
    folders: ['导航', '存档', '启动与登录'],
    order: 10,
  });
  console.log('Created project: switching-heroes');
}

projectStore.ensureFolder('global', '示例');
projectStore.ensureFolder('tools', '调试');

let migrated = 0;
let skipped = 0;

if (fs.existsSync(flowsDir)) {
  for (const name of fs.readdirSync(flowsDir)) {
    if (!name.endsWith('.json')) continue;
    const fp = path.join(flowsDir, name);
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (raw.schema_version === 2) {
      skipped += 1;
      continue;
    }
    const id = raw.id || name.replace(/\.json$/i, '');
    const assign = ASSIGNMENTS[id];
    if (assign) {
      raw.project = assign.project;
      raw.folder = assign.folder;
      raw.kind = assign.kind;
    } else {
      raw.project = raw.project || 'global';
      raw.folder = raw.folder || '';
      raw.kind = raw.kind || 'sub';
    }
    const norm = normalizeFlow(raw);
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(norm, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    if (norm.folder) projectStore.ensureFolder(norm.project, norm.folder);
    migrated += 1;
  }
}

console.log(`Migration done: migrated=${migrated}, skipped=${skipped}`);
