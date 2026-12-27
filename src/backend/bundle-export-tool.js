'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { safeFile } = require('./bundle-journal');
const { exportBundle } = require('./bundles');

async function exportTool(services, name, args) {
  const review = name === 'review_bundle_export';
  const keys = ['project_id','flow_id','auto_task_id'];
  const allowed = new Set([...keys,'include_routes','include_knowledge','_source',
    ...(review ? ['image_sha256'] : ['confirm','image_reviews'])]);
  if (Object.keys(args).some(k => !allowed.has(k))) throw new Error('导出参数无效，请检查拼写');
  if (keys.filter(k => args[k] !== undefined).length !== 1 ||
      !keys.some(k => typeof args[k] === 'string' && args[k].trim())) throw new Error('请选择一个项目、任务流或自动任务');
  if (!review && args.confirm !== true) throw new Error('请先核实分享授权和图片审查结果');
  if (args.include_knowledge !== undefined && typeof args.include_knowledge !== 'boolean') throw new Error('include_knowledge 必须为布尔值');
  const bundle = await exportBundle(services,{
    projectId:args.project_id,flowIds:args.flow_id ? [args.flow_id] : [],
    autoTaskIds:args.auto_task_id ? [args.auto_task_id] : [],
    privacyMode:review ? 'review' : 'strict', includeRoutes:args.include_routes,
    includeKnowledge:args.include_knowledge, imageReviews:args.image_reviews,
  });
  if (review) {
    const selected = bundle.images.find(i => i.sha256 === args.image_sha256);
    if (args.image_sha256 && !selected) throw new Error('图片已变化，请重新核对清单');
    if (selected) {
      const url = selected.data_url;
      bundle.mime = url.slice(5,url.indexOf(';'));
      bundle.image_base64 = url.slice(url.indexOf(',') + 1);
    }
    for (const image of bundle.images) delete image.data_url;
    return bundle;
  }

  // No caller-supplied paths, no overwrite. Publish only the complete checked bytes.
  const dir = services.storage.DATA_DIR;
  const out = safeFile(dir,'.bundle-exports/'+randomUUID()+'.meobundle.json');
  const bytes = Buffer.from(JSON.stringify(bundle));
  await fs.mkdir(path.dirname(out),{recursive:true});
  const temp = out+'.tmp';
  await fs.writeFile(temp,bytes,{flag:'wx',mode:0o600});
  try { await fs.rename(temp,out); }
  finally { await fs.rm(temp,{force:true}); }
  return {ok:true,file_path:out,sha256:createHash('sha256').update(bytes).digest('hex'),
    bytes:bytes.length,summary:bundle.summary,privacy:bundle.sanitized.privacy};
}
module.exports = {exportTool};
