'use strict';

const { createHash } = require('node:crypto');
const { shareProblem, routePath, sensitiveKey, MAX_BUNDLE_FILE_BYTES } = require('../shared/bundle-privacy');
const { isStopError } = require('../engine/primitives');
const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const routeKey = key => /^(?:route_queue|custom_route_path)$/i.test(key);
const launchKey = key => /(?:^|_)launch_cmd$/i.test(key);
const secretKey = key => sensitiveKey.test(key) || launchKey(key);

// Preserve expressions that forward a parameter. Never rewrite code or evaluate templates.
function cleanSettings(defs, values, keepRoutes, stripPaths, routeKeys, level = 0) {
  if (level > 64) fail('嵌套配置过深，请检查预设');
  const clean = (k,v) => {
    if (!keepRoutes && (routeKeys.has(k) || routeKey(k))) return /path$/i.test(k) ? '' : [];
    if (typeof v === 'string' && /^=(?:param|opt)\.[a-zA-Z_]\w*$/.test(v)) return v;
    if (stripPaths && secretKey(k)) return '';
    if (typeof v === 'string') {
      if (stripPaths && shareProblem(v) === '本机路径') return '';
      if (!keepRoutes && routePath(v) && !/^[\[{]/.test(v.trim())) return '';
    }
    if (v && typeof v === 'object') cleanSettings([], v, keepRoutes, stripPaths, routeKeys, level+1);
    return v;
  };
  for (const def of defs || []) if (def && Object.hasOwn(def, 'default')) def.default = clean(def.key,def.default);
  for (const [k,v] of Object.entries(values || {})) values[k] = clean(k,v);
}

function cleanPrivateSettings(bundle, {includeRoutes,stripPaths}) {
  const routeKeys = new Map();
  for (const flow of bundle.flows) {
    const keys = new Set([...(flow.options || []), ...(flow.params || [])]
      .filter(o => o?.source?.kind === 'routes').map(o => o.key));
    routeKeys.set(flow.id,keys);
    for (const kind of ['option','param']) {
      cleanSettings(flow[kind+'s'],flow[kind+'_values'],includeRoutes,stripPaths,keys);
      for (const p of flow[kind+'_presets'] || []) cleanSettings([],p?.values,includeRoutes,stripPaths,keys);
    }
    if (!includeRoutes && Array.isArray(flow.bundle_files)) flow.bundle_files = flow.bundle_files.filter(s => !routePath(s));
  }
  for (const t of bundle.auto_tasks) for (const step of t.steps || []) {
    for (const values of [step.options, step.params]) {
      cleanSettings([], values, includeRoutes, stripPaths, routeKeys.get(step.flow_id) || new Set());
    }
  }
  for (const f of bundle.flows) for (const n of f.nodes || []) {
    if (n.type !== 'control.subflow') continue;
    const values = n.values || {};
    cleanSettings([], values.options, includeRoutes, stripPaths, routeKeys.get(values.flowId) || new Set());
    cleanSettings([], values.params, includeRoutes, stripPaths, routeKeys.get(values.flowId) || new Set());
  }
}

function scanText(value, includeRoutes, report, location = 'bundle', depth = 0) {
  if (depth > 72) fail('配置嵌套过深，无法安全检查');
  if (typeof value === 'string') {
    const reason = shareProblem(value, includeRoutes);
    if (reason) report('sensitive_text',location,reason);
    if (/^\s*[\[{]/.test(value) && /[\]}]\s*$/.test(value)) {
      let nested;
      try { nested = JSON.parse(value); } catch (e) { if (isStopError(e)) throw e; }
      if (nested) scanText(nested,includeRoutes,report,location+'.json',depth+1);
    }
  } else if (value && typeof value === 'object') {
    for (const [k,v] of Object.entries(value)) {
      const safe = /^[a-z0-9_.-]{1,80}$/i.test(k) && !shareProblem(k,includeRoutes);
      const pos = location+'.'+(safe ? k : '*');
      if (shareProblem(k, includeRoutes)) report('private_key',pos,'键名含敏感文本');
      const nonempty = v != null && v !== '' && (!Array.isArray(v) || v.length);
      if (nonempty && sensitiveKey.test(k)) report('private_field',pos,'存在个人或认证字段');
      if (nonempty && !includeRoutes && routeKey(k)) report('route_value',pos,'残留路线配置');
      scanText(v,includeRoutes,report,pos,depth+1);
    }
  }
}

// The UI shows decoded pixels, not hidden comments, alternate frames or
// trailing payloads. Reject such files, including read-only templates/maps.
function hasHiddenPayload(bytes) {
  if (bytes[0] === 137) {
    for (let pos=8; pos+12<=bytes.length;) {
      const type = bytes.toString('latin1',pos+4,pos+8);
      pos += bytes.readUInt32BE(pos)+12;
      if (type === 'IEND') return pos !== bytes.length;
      if (['eXIf','iTXt','tEXt','zTXt','acTL','fcTL','fdAT'].includes(type)) return true;
    }
    return true;
  }
  if (bytes[0] !== 255 || bytes[1] !== 216) return true;
  for (let pos=2; pos+1<bytes.length;) {
    if (bytes[pos++] !== 255) return true;
    while (bytes[pos] === 255) pos++;
    const marker=bytes[pos++];
    if (marker === 217) return pos !== bytes.length;
    if (marker === 254 || (marker >= 225 && marker <= 239)) return true;
    if (pos+2>bytes.length) return true;
    const size=bytes.readUInt16BE(pos);
    if (size<2 || pos+size>bytes.length) return true;
    if (marker===224 && (size!==16 || bytes.toString('latin1',pos+2,pos+7)!=='JFIF\0' ||
        bytes[pos+14] || bytes[pos+15])) return true;
    pos+=size;
    if (marker===218) {
      // Stuffed 0xff and restart markers inside a scan are not metadata.
      while ((pos=bytes.indexOf(255,pos))!==-1) {
        const m=bytes[pos+1];
        if (m!==0 && !(m>=208 && m<=215)) break;
        pos+=2;
      }
      if (pos===-1) return true;
    }
  }
  return true;
}

// A single approval covers identical bytes only. A template or map cannot be
// masked, even when the same bytes also appear as a reference.
function inspectBundle(bundle, includeRoutes, withPreview) {
  const { getImageDimensions } = require('./bundle-image-privacy');
  const issues=[], images=new Map();
  const report = (code,location,message) => {
    if (issues.length < 100) issues.push({code,location,message});
  };
  function add(base64, kind, label, location) {
    if (typeof base64 !== 'string' || !base64) return report('missing_image',location,'缺少图片或图片超过导出限制');
    const bytes=Buffer.from(base64,'base64');
    if (!bytes.length || bytes.toString('base64') !== base64) return report('bad_image',location,'图片编码无效');
    const sha256 = digest(bytes);
    const seen = images.get(sha256);
    if (seen) {
      seen.count++;
      if (kind !== 'reference') seen.can_mask=false;
      return;
    }
    const mime = bytes.readUInt8(0)===137 ? 'image/png' : 'image/jpeg';
    if (hasHiddenPayload(bytes)) return report('hidden_image_data',location,'图片含未审查的元数据、附加内容或格式异常，请先另存静态 PNG 或 JPEG');
    let size;
    try { size=getImageDimensions(bytes); }
    catch (e) {
      if (isStopError(e)) throw e;
      return report('unsupported_image',location,'图片尺寸或格式不支持，请单独复核并转换为 PNG 或 JPEG');
    }
    images.set(sha256, {sha256,kind,label,count:1,can_mask:kind==='reference',
      width:size.width,height:size.height,...(withPreview?{data_url:'data:'+mime+';base64,'+base64}:{})});
  }
  const graphs = bundle.ui_graphs.map(({ref_files, ...entry},index)=>{
    const used = new Set();
    for(const [n,screen] of Object.values(entry.graph.screens || {}).entries()) {
      for(const [i,r] of (screen.refs || []).entries()) {
        const loc='ui_graphs.'+index+'.screens.'+n+'.refs.'+i;
        if (!r?.file || !Object.hasOwn(ref_files || {},r.file)) {
          report('missing_reference',loc,'界面参考图缺失或超过导出限制');
          continue;
        }
        used.add(r.file);
        add(ref_files[r.file],'reference',r.file,loc);
      }
    }
    for(const f of Object.keys(ref_files || {})) if(!used.has(f)) report('orphan_reference','ui_graphs.'+index,'存在未引用的参考图');
    return entry;
  });
  const assets = bundle.assets.map(({base64,...a},i)=>{
    add(base64,'asset',a.name,'assets.'+i);return a;
  });
  const data = bundle.data_files.map(({content,...f},i)=>{
    if (f.encoding === 'utf8') return {...f,content};
    add(content,'data',f.path,'data_files.'+i);
    return f;
  });
  for(const [i,item] of bundle.knowledge.entries()) {
    if (item.images?.length) report('knowledge_media','knowledge.'+i,'知识图片是本机链接，请移除附件或取消包含知识库');
  }
  if(bundle.external_files.length) report('external_files','external_files','超限附件未打包，无法完成审查');
  scanText({...bundle,ui_graphs:graphs,assets,data_files:data},includeRoutes,report);
  return {ok:true,images:[...images.values()],issues,summary:bundle.summary};
}

function verifyReviews(images,reviews) {
  if (!Array.isArray(reviews) || reviews.length!==images.length) fail('图片审查数量不符，请重新预览并逐图确认');
  const pending = new Map(images.map(i=>[i.sha256,i]));
  const masks=[];
  for (const r of reviews) {
    const item = pending.get(r?.sha256);
    if (!item || r.approved !== true || !Array.isArray(r.rects) || r.rects.length>128
        || Object.keys(r).some(k=>!['sha256','rects','approved'].includes(k))) fail('图片已变化、重复或未经确认，请重新审查');
    pending.delete(r.sha256);
    if (!r.rects.length) continue;
    if (!item.can_mask) fail('不能改写模板、地图或与它们共用的参考图');
    if (!r.rects.every(a=>Array.isArray(a) && a.length===4 && a.every(v=>Number.isFinite(v)&&v>=0&&v<=1)
      && a[0]<a[2] && a[1]<a[3])) fail('遮挡范围应为 0 到 1 之间的左、上、右、下坐标');
    masks.push({sha256:r.sha256,rects:r.rects});
  }
  return masks;
}

function checkBundleSize(bundle, limit = MAX_BUNDLE_FILE_BYTES) {
  if (Buffer.byteLength(JSON.stringify(bundle)) > limit) fail('任务包超过导入上限 139 MiB，请分批导出或减少附件');
  return bundle;
}

async function finalizeBundle(bundle, {runner,privacyMode,imageReviews,includeRoutes,excludedRoutes}) {
  const strict = privacyMode !== 'standard';
  const stripPaths = bundle.sanitized.strip_local_paths;
  if (strict && !stripPaths) fail('图片审查必须同时开启数据净化与本机路径清理');
  if (strict || !includeRoutes || stripPaths) cleanPrivateSettings(bundle,{includeRoutes,stripPaths});
  if (!strict) return checkBundleSize(bundle);
  bundle.sanitized.excluded_runtime_files=[];
  for (const task of bundle.auto_tasks) task.enabled=false;
  for (const k of bundle.knowledge) {
    delete k.created_at;
    delete k.updated_at;
    delete k.last_verified_at;
    k.pending_proposals=[];
  }
  checkBundleSize(bundle);
  const review=inspectBundle(bundle,includeRoutes,privacyMode==='review');
  if (privacyMode==='review') return review;
  if (review.issues.length) {
    const first=review.issues[0];
    fail('分享包审查未通过，'+first.location+' 存在'+first.message+'，请重新预览');
  }
  const masks=verifyReviews(review.images,imageReviews);
  const result=masks.length ? await require('./bundle-image-privacy').applyBundleImageMasks(bundle,masks,{runner}) : {graphs:[]};
  bundle.sanitized.privacy={
    reviewed_images:review.images.length,masked_images:masks.length,
    excluded_routes:excludedRoutes,regressions:result.graphs.map(g=>({
      graph_id:g.graph_id,evaluated_refs:g.evaluated_refs,before_misses:g.before_misses,after_misses:g.after_misses,
      before_collisions:g.before_collisions,after_collisions:g.after_collisions,
      new_misses:g.regressions.filter(r=>r.reasons.includes('新增漏判')).length,
      new_collisions:g.regressions.filter(r=>r.reasons.includes('新增误判')).length,
    })),
  };
  return checkBundleSize(bundle);
}
module.exports = { finalizeBundle, inspectBundle, verifyReviews, cleanPrivateSettings, scanText, checkBundleSize };
