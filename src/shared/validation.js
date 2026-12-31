'use strict';

const { lintRealtimeCalls } = require('./realtime-lint');
const { NODE_TYPES } = require('./nodes');
const { text, isAssetName } = require('./util');
const { inspectChecks, CAPTURE_MODES } = require('./scan-contract');
const { validateModuleSpecifier } = require('./script-module-contract');
const { PIPELINE_OPS, PIPELINE_HEADS } = require('./vision-pipeline-contract');

const VALID_CAPTURE_MODES = new Set(CAPTURE_MODES);
const VALID_UI_CONTROL_ACTIONS = new Set(['invoke', 'select_item', 'set_value', 'list_items']);
const UI_ACTION_TYPO_HINTS = {
  click: 'invoke', press: 'invoke', tap: 'invoke',
  select: 'select_item', choose: 'select_item', pick: 'select_item',
  type: 'set_value', write: 'set_value', input: 'set_value', text: 'set_value',
  list: 'list_items', items: 'list_items', options: 'list_items',
};
const { compile, isExpr, exprSource, referencedOptions, referencedParams } = require('./expr');
const { hasFlowSpec } = require('./flow');
const { validateUserCode } = require('./script-syntax');
const {
  VALID_MEO_ROOT_PROPS,
  VALID_MEO_SUB_PROPS,
  suggestSdkSymbol,
  suggestClosest,
} = require('./sdk-registry');

const COMPATIBLE = new Set([
  'any|any', 'any|number', 'any|string', 'any|boolean', 'any|json',
  'number|number', 'string|string', 'boolean|boolean', 'json|json',
  'number|any', 'string|any', 'boolean|any', 'json|any',
  'number|string', 'string|number', 'boolean|number', 'number|boolean',
  'boolean|string', 'string|boolean', 'json|string', 'string|json',
]);

function issue(level, message, nodeId = null, edgeId = null) {
  return { level, message, node_id: nodeId, edge_id: edgeId };
}

function stripCommentsAndStrings(src) {
  let out = '';
  const s = String(src || '');
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (ch === '/' && next === '/') {
      while (i < s.length && s[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      out += q;
      while (i < s.length) {
        if (s[i] === '\\') { i += 2; continue; }
        if (q === '`' && s[i] === '$' && s[i + 1] === '{') {
          // Keep template expression content visible by emitting space
          out += ' ';
          i += 2;
          let depth = 1;
          while (i < s.length && depth > 0) {
            if (s[i] === '{') depth += 1;
            else if (s[i] === '}') depth -= 1;
            if (depth > 0) out += s[i];
            i += 1;
          }
          continue;
        }
        if (s[i] === q) { i += 1; break; }
        i += 1;
      }
      out += q;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripCommentsOnly(src) {
  let out = '';
  const s = String(src || '');
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (ch === '/' && next === '/') {
      while (i < s.length && s[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      out += q;
      i += 1;
      while (i < s.length) {
        if (s[i] === '\\') {
          out += s.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += s[i];
        const done = s[i] === q;
        i += 1;
        if (done) break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Extract the balanced argument text of the first inline `meo.nav.<method>(...)` call. */
function findNavCallArgs(src, methodName) {
  const re = new RegExp(`\\bmeo\\s*\\.\\s*nav\\s*\\.\\s*${methodName}\\s*\\(`);
  const m = re.exec(src);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i += 1;
      while (i < src.length && src[i] !== q) {
        if (src[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '(' || ch === '{' || ch === '[') depth += 1;
    else if (ch === ')' || ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return src.slice(start);
}

function lintMeoScript(rawCode, label, nodeId, issues, flow) {
  const code = String(rawCode || '');
  if (!code.trim()) return;
  const cleaned = stripCommentsAndStrings(code);

  if (flow?.settings?.input_mode === 'cdp' && /\bmeo\s*\.\s*cursorState\s*\(\s*\{[^}]*\b(?:expectHash|expectShowing)\s*:/.test(cleaned)) {
    issues.push(issue('warn', label + ' 在 CDP 下只能验证 expectPointerLocked，无法使用系统光标外观条件', nodeId));
  }
  // 1. Validate meo.<root> and meo.<namespace>.<method> symbols against live runtime SDK table
  const seenErr = new Set();
  const memberRe = /\bmeo\s*\.\s*([A-Za-z_$][\w$]*)(?:\s*\.\s*([A-Za-z_$][\w$]*))?/g;
  for (const m of cleaned.matchAll(memberRe)) {
    const rootProp = m[1];
    const subProp = m[2] || '';
    if (!VALID_MEO_ROOT_PROPS.has(rootProp)) {
      const key = `root:${rootProp}`;
      if (!seenErr.has(key)) {
        seenErr.add(key);
        const sug = suggestSdkSymbol(rootProp);
        issues.push(issue(
          'error',
          `${label}调用了不存在的 SDK 成员「meo.${rootProp}」${sug ? `，建议使用：${sug}` : '（可调用 search_sdk 查询精确 API）'}`,
          nodeId,
        ));
      }
      continue;
    }
    if (subProp && VALID_MEO_SUB_PROPS[rootProp] && !VALID_MEO_SUB_PROPS[rootProp].has(subProp)) {
      const key = `sub:${rootProp}.${subProp}`;
      if (!seenErr.has(key)) {
        seenErr.add(key);
        const sug = suggestSdkSymbol(rootProp, subProp);
        issues.push(issue(
          'error',
          `${label}调用了不存在的方法「meo.${rootProp}.${subProp}」${sug ? `，建议使用：${sug}` : ''}`,
          nodeId,
        ));
      }
    }
  }

  // 2. Classic millisecond vs second mistake: meo.sleep(500)
  for (const m of code.matchAll(/\bmeo\s*\.\s*require\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g)) {
    const check = validateModuleSpecifier(m[2]);
    if (!check.ok) {
      issues.push(issue('error', `${label}的 meo.require("${m[2]}") 无效：${check.error}`, nodeId));
    }
  }

  // 2b. GAP-141 declarative vision pipeline & batch templates Fail-Loud static linting
  if (/\bmeo\s*\.\s*vision\s*\.\s*runPipeline\s*\(\s*\)/.test(cleaned)) {
    issues.push(issue('error', `${label}调用 meo.vision.runPipeline() 缺少配置对象（须含 head: { kind, ... }）`, nodeId));
  } else if (/\bmeo\s*\.\s*vision\s*\.\s*runPipeline\s*\(\s*\{/.test(cleaned)) {
    const pipeScope = cleaned.slice(cleaned.search(/\bmeo\s*\.\s*vision\s*\.\s*runPipeline\s*\(/));
    if (!/\bhead\s*:/.test(pipeScope)) {
      const hint = /\boutput\s*:\s*\{/.test(pipeScope) ? '（检测到顶层 output 对象，输出头字段名应为 head）' : '';
      issues.push(issue('error', `${label}调用 meo.vision.runPipeline 缺少必填 head 输出头对象${hint}`, nodeId));
    }
    for (const om of code.matchAll(/\bop\s*:\s*['"]([^'"\r\n]+)['"]/g)) {
      const opName = String(om[1] || '').trim().toLowerCase();
      if (opName && !PIPELINE_OPS.includes(opName)) {
        issues.push(issue('error', `${label}的 runPipeline 算子 op:"${om[1]}" 无效，支持：${PIPELINE_OPS.join(', ')}`, nodeId));
      }
    }
    for (const hm of code.matchAll(/\bhead\s*:\s*\{[^{}]*?\b(?:kind|type)\s*:\s*['"]([^'"\r\n]+)['"]/g)) {
      const headKind = String(hm[1] || '').trim().toLowerCase();
      if (headKind && !PIPELINE_HEADS.includes(headKind)) {
        issues.push(issue('error', `${label}的 runPipeline head.kind:"${hm[1]}" 无效，支持：${PIPELINE_HEADS.join(', ')}`, nodeId));
      }
    }
  }
  if (/\bmeo\s*\.\s*vision\s*\.\s*matchTemplates\s*\(\s*\)/.test(cleaned)) {
    issues.push(issue('error', `${label}调用 meo.vision.matchTemplates() 缺少候选模板数组`, nodeId));
  }

  // 2c. GAP-143 sentinel parallel trigger group Fail-Loud static linting
  if (/\bmeo\s*\.\s*rt\s*\.\s*runSentinelGroup\s*\(/.test(cleaned)) {
    const inline = /\bmeo\s*\.\s*rt\s*\.\s*runSentinelGroup\s*\(\s*\{/.test(cleaned);
    if (inline && !/\btriggers\s*:/.test(cleaned)) {
      issues.push(issue('error', `${label}调用 meo.rt.runSentinelGroup 缺少必填 triggers 触发器数组`, nodeId));
    }
    if (/\bonTrigger\s*:/.test(cleaned) && !/\brun\s*:/.test(cleaned)) {
      issues.push(issue('error', `${label}的 runSentinelGroup 触发器回调字段名应为 run（不是 onTrigger）`, nodeId));
    }
    if (!/\bmaxDurationSec\b/.test(cleaned) && !/\bmaxTicks\b/.test(cleaned) && !/\bctrl\s*\.\s*stop\b/.test(cleaned)) {
      issues.push(issue('warn', `${label}调用 meo.rt.runSentinelGroup 未配置 maxDurationSec / maxTicks，哨兵将常驻直到手动停止`, nodeId));
    }
  }

  // 2d. GAP-145 native UIA/Win32 controlAction Fail-Loud static linting
  if (/\bmeo\s*\.\s*ui\s*\.\s*controlAction\s*\(\s*\)/.test(cleaned)) {
    issues.push(issue('error', `${label}调用 meo.ui.controlAction() 缺少参数对象（须含 action 与控件选择器）`, nodeId));
  } else {
    for (const cm of code.matchAll(/\bmeo\s*\.\s*ui\s*\.\s*controlAction\s*\(\s*\{([^{}]*)\}\s*\)/g)) {
      const body = cm[1] || '';
      const actM = body.match(/\baction\s*:\s*['"]([^'"\r\n]+)['"]/);
      if (actM) {
        const act = actM[1].trim().toLowerCase();
        if (!VALID_UI_CONTROL_ACTIONS.has(act)) {
          const sug = UI_ACTION_TYPO_HINTS[act];
          issues.push(issue('error', `${label}的 meo.ui.controlAction action:"${actM[1]}" 无效${sug ? `（应改为 "${sug}"）` : ''}，仅支持：invoke / select_item / set_value / list_items`, nodeId));
        } else {
          if (act === 'select_item' && !/\b(index|value)\s*:/.test(body)) {
            issues.push(issue('error', `${label}的 meo.ui.controlAction(select_item) 必须提供 index 或 value`, nodeId));
          }
          if (act === 'set_value' && !/\bvalue\s*:/.test(body)) {
            issues.push(issue('error', `${label}的 meo.ui.controlAction(set_value) 必须提供 value`, nodeId));
          }
        }
      } else if (!/\baction\b/.test(body)) {
        issues.push(issue('error', `${label}调用 meo.ui.controlAction 缺少必填 action（invoke / select_item / set_value / list_items）`, nodeId));
      }
      if (!/\b(automationId|name|controlType|className)\b/.test(body)) {
        issues.push(issue('error', `${label}调用 meo.ui.controlAction 至少需要提供 automationId / name / controlType / className 之一`, nodeId));
      }
    }
  }

  // 2e. GAP-152 meo.detectOnnx Fail-Loud static linting
  if (/\bmeo\s*\.\s*detectOnnx\s*\(\s*\)/.test(cleaned)) {
    issues.push(issue('error', `${label}调用 meo.detectOnnx() 缺少必填 modelPath（相对 data/ 或 data/user-data/ 的 .onnx 路径）`, nodeId));
  } else if (/\bmeo\s*\.\s*detectOnnx\s*\(/.test(cleaned)) {
    const noComments = stripCommentsOnly(code);
    if (/\bmeo\s*\.\s*detectOnnx\s*\(\s*(?:(['"`])\s*\1|null|undefined)\s*[,)]/.test(noComments)) {
      issues.push(issue('error', `${label}调用 meo.detectOnnx 的 modelPath 不能为空（请填写相对 data/ 或 data/user-data/ 的 .onnx 路径）`, nodeId));
    }
  }

  // 2f. GAP-153 meo.withFrame Fail-Loud & findText loop performance hint
  if (/\bmeo\s*\.\s*withFrame\s*\(\s*\)/.test(cleaned)
    || /\bmeo\s*\.\s*withFrame\s*\(\s*\{[^{}]*\}\s*\)/.test(cleaned)) {
    issues.push(issue('error', `${label}调用 meo.withFrame 缺少异步回调函数（写法：await meo.withFrame([opts], async (frame) => { ... })）`, nodeId));
  }
  if (/\b(?:while|for)\s*\(/.test(cleaned) && /\b(?:meo|frame)\s*\.\s*findText\s*\(/.test(cleaned)) {
    const noComments = stripCommentsOnly(code);
    const hasFastOpt = /\bfast\s*:\s*true\b/.test(noComments)
      || /\bpreprocess\s*:\s*['"`](?:none|invert_contrast|contrast)['"`]/.test(noComments)
      || /\bmaxRetries\s*:\s*0\b/.test(noComments);
    if (!hasFastOpt) {
      issues.push(issue(
        'warn',
        `${label}在循环内调用 findText 且未设置 fast: true 或 preprocess: "none"：默认 preprocess:"auto" 在未命中帧上会连续跑 3 遍 OCR（延迟可放大 3 倍），高频轮询建议传 { fast: true } 或先用 meo.withFrame + scan 粗筛`,
        nodeId,
      ));
    }
  }
  for (const m of cleaned.matchAll(/\bmeo\s*\.\s*sleep\s*\(\s*(\d+(?:\.\d+)?)\s*\)/g)) {
    const secs = Number(m[1]);
    if (secs >= 100) {
      issues.push(issue(
        'warn',
        `${label}中检测到 meo.sleep(${secs})：meo.sleep 的单位是【秒】而非毫秒（若意为 ${secs}ms，请改为 meo.sleep(${secs / 1000})）`,
        nodeId,
      ));
      break;
    }
  }

  // 3. Infinite loop without checkStop or sleep
  if (/\bwhile\s*\(\s*true\s*\)|\bfor\s*\(\s*;\s*;\s*\)/.test(cleaned)) {
    if (!/\bmeo\s*\.\s*(checkStop|sleep|runLoop|rt)\b/.test(cleaned)) {
      issues.push(issue(
        'warn',
        `${label}包含无限循环（while(true)），建议在循环体内加入 meo.checkStop() 与 await meo.sleep(...) 以确保可立即响应停止`,
        nodeId,
      ));
    }
  }

  // 3b. Realtime controller without maxDurationSec safety bound
  if (/\bmeo\s*\.\s*rt\s*\.\s*createController\s*\(/.test(cleaned) && !/\bmaxDurationSec\b/.test(cleaned) && !/\bstopWhen\b/.test(cleaned)) {
    issues.push(issue(
      'warn',
      `${label}调用了 meo.rt.createController 但未配置 maxDurationSec 或 stopWhen，建议至少配置一项退出护栏以防无限运行`,
      nodeId,
    ));
  }

  // 3b2. Audio capture lifecycle hygiene: start() without stop() or audio sensors without start()
  const hasAudioStart = /\bmeo\s*\.\s*audio\s*\.\s*start\s*\(/.test(cleaned);
  const hasAudioStop = /\bmeo\s*\.\s*audio\s*\.\s*stop\s*\(/.test(cleaned);
  const usesAudioSensor = /\b(?:audio_rms_spike|audio_band_energy|audio_template_match)\b/.test(code);
  if (hasAudioStart && !hasAudioStop) {
    issues.push(issue(
      'warn',
      `${label}调用了 meo.audio.start() 但未调用 meo.audio.stop()，建议在 try { ... } finally { await meo.audio.stop(); } 中确保释放 WASAPI 音频采集`,
      nodeId,
    ));
  }
  if (usesAudioSensor && !hasAudioStart) {
    issues.push(issue(
      'warn',
      `${label}配置了音频传感器（audio_rms_spike / audio_band_energy / audio_template_match），但脚本中未见 meo.audio.start(...)，请先启动音频采集并确认已有样本。没有样本会报 audio_not_ready，声纹需先注册 templateKey`,
      nodeId,
    ));
  }

  // 3b3. Blocking camera moveRelative inside realtime controller onTick (advisory optimization hint)
  if (/\bmeo\s*\.\s*rt\s*\.\s*createController\s*\(/.test(cleaned) && /\bonTick\b/.test(cleaned) && /\bmeo\s*\.\s*moveRelative\s*\(/.test(cleaned)) {
    issues.push(issue(
      'info',
      `${label}在实时控制器脚本中调用了阻塞式 meo.moveRelative(...)，若位于 onTick 内会拖慢主感知循环频率；建议改用 track: "camera" 的非阻塞微步 move_relative 动作`,
      nodeId,
    ));
  }

  // 3b4. Empty argument calls for meo.http() / meo.window.toScreen() / meo.sidecar.onRunEnd()
  if (/\bmeo\s*\.\s*http\s*\(\s*\)/.test(cleaned)) {
    issues.push(issue('error', `${label}调用了 meo.http() 但未提供 URL 或请求配置对象`, nodeId));
  }
  if (/\bmeo\s*\.\s*window\s*\.\s*toScreen\s*\(\s*\)/.test(cleaned)) {
    issues.push(issue('error', `${label}调用了 meo.window.toScreen() 但未提供逻辑坐标 x、y`, nodeId));
  }
  if (/\bmeo\s*\.\s*sidecar\s*\.\s*onRunEnd\s*\(\s*\)/.test(cleaned)) {
    issues.push(issue('error', `${label}调用了 meo.sidecar.onRunEnd() 但未提供本地服务 ID 或配置`, nodeId));
  }

  // Reuse the AST walk for literal input routes, commands and realtime controllers.
  if (/\bmeo\s*\.\s*(?:rt\s*\.\s*(?:createController|runSentinelGroup)|device\s*\.\s*(?:createBackend|probeBackends)|audio\s*\.\s*(?:registerTemplate|templateMatch)|setInputMode|runProgram|scan|click)\s*\(/.test(cleaned)) {
    lintRealtimeCalls(code, (level, message) => {
      issues.push(issue(level, label + '的 ' + (message.startsWith('meo.') ? '' : 'createController.') + message, nodeId));
    });
  }

  // 3b4b. GAP-106 Fail-Loud static linting for meo.rt.runOnDemand standby watcher
  if (/\bmeo\s*\.\s*rt\s*\.\s*runOnDemand\s*\(/.test(cleaned)) {
    const missing = [];
    if (!/\bshouldEngage\b/.test(cleaned)) missing.push('shouldEngage');
    if (!/\bonEngage\b/.test(cleaned)) missing.push('onEngage');
    if (missing.length) {
      issues.push(issue('error', `${label}调用 meo.rt.runOnDemand 缺少必填回调：${missing.join(', ')}`, nodeId));
    }
  }

  // 3b5. GAP-79 camera-led heading model & yaw sensitivity pitfalls for 3D navigators
  if (/\bmeo\s*\.\s*nav\s*\.\s*(followBeacon|createHeadingEstimator)\s*\(/.test(cleaned)) {
    const hm = code.match(/\bheadingModel\s*:\s*['"`]([^'"`]+)['"`]/);
    if (hm && !['auto', 'camera_led', 'body_direct'].includes(hm[1])) {
      issues.push(issue(
        'error',
        `${label}的 headingModel: "${hm[1]}" 无效，只能是 "auto" / "camera_led"（小地图箭头=身体朝向，静止转镜头箭头不动）/ "body_direct"（箭头=镜头朝向）`,
        nodeId,
      ));
    }
    const sp = code.match(/\bsteeringPolicy\s*:\s*['"`]([^'"`]+)['"`]/);
    if (sp && !['default', 'align_first'].includes(sp[1])) {
      issues.push(issue(
        'error',
        `${label}的 steeringPolicy: "${sp[1]}" 无效，只能是 "default" 或 "align_first"（先对齐屏幕中轴再前进，并自动启用 IBVS 在线屏幕增益标定）`,
        nodeId,
      ));
    }
    if (
      /\bmeo\s*\.\s*nav\s*\.\s*followBeacon\s*\(/.test(cleaned)
      && !/\bpxPerDeg\s*:/.test(cleaned)
      && !/\bautoCalibrateYaw\s*:/.test(cleaned)
      && !/\bautoCalibrateScreenGain\s*:/.test(cleaned)
      && !(sp && sp[1] === 'align_first')
      && !/\bheadingEstimator\s*:/.test(cleaned)
    ) {
      issues.push(issue(
        'warn',
        `${label}调用 meo.nav.followBeacon 未配置 autoCalibrateYaw、autoCalibrateScreenGain / steeringPolicy:"align_first" 或 pxPerDeg（默认 6.5 px/°），不同用户的鼠标灵敏度会导致转向失真；建议按场景开启 autoCalibrateYaw: true 或 steeringPolicy: "align_first"`,
        nodeId,
      ));
    }
    if (/\bmeo\s*\.\s*nav\s*\.\s*followBeacon\s*\(/.test(cleaned) && /\breadMinimapGuide\s*:/.test(cleaned) && !/\bworldBearing\b/.test(cleaned)) {
      issues.push(issue(
        'warn',
        `${label}的 readMinimapGuide 未回传 worldBearing（导航线绝对航向，如 gps.stanleyBearingDeg），followBeacon 将只能用滞后的身体相对偏差转向，对准慢且易摇摆`,
        nodeId,
      ));
    }
  }
  if (/\bmeo\s*\.\s*nav\s*\.\s*calibrateTurnSensitivity\s*\(/.test(cleaned) && /\bnudgeKey\s*:/.test(cleaned) && !/\bmode\s*:/.test(cleaned)) {
    issues.push(issue(
      'info',
      `${label}用 nudgeKey 短促点动标定灵敏度：若小地图箭头是身体朝向（只在移动时滞后跟随镜头）会低估 15~40%，建议改用 mode: "walking"`,
      nodeId,
    ));
  }

  // 3b6. GAP-97 terrain coverage planner Fail-Loud static linting
  const terrainGridArgs = findNavCallArgs(cleaned, 'buildTerrainGrid');
  if (terrainGridArgs) {
    if (!/\bworldSize\b/.test(terrainGridArgs)) {
      issues.push(issue(
        'error',
        `${label}调用 meo.nav.buildTerrainGrid 必须提供 worldSize（数字、"WxH" 或 { width, height }），否则运行时直接 Fail-Loud 抛错`,
        nodeId,
      ));
    }
    if (/\b(cellSize|gridCell|resolution|gridPx)\s*:/.test(terrainGridArgs) && !/\bcellPx\s*:/.test(terrainGridArgs)) {
      issues.push(issue(
        'error',
        `${label}的 buildTerrainGrid 栅格边长参数名应为「cellPx」，不要写成 cellSize / resolution（不会生效）`,
        nodeId,
      ));
    }
  }

  const coverageArgs = findNavCallArgs(cleaned, 'planFlatCoverageRoute');
  if (coverageArgs) {
    if (/\banchor\s*:/.test(coverageArgs) && !/\banchors\s*:/.test(coverageArgs)) {
      issues.push(issue(
        'error',
        `${label}的 planFlatCoverageRoute 传送点数组参数名是「anchors」（复数数组），不是「anchor」`,
        nodeId,
      ));
    } else if (!/\banchors\b/.test(coverageArgs)) {
      issues.push(issue(
        'error',
        `${label}调用 meo.nav.planFlatCoverageRoute 必须提供 anchors（传送点/起点锚点数组），否则运行时直接 Fail-Loud 抛错`,
        nodeId,
      ));
    }
    if (/\bscanRadius\s*:/.test(coverageArgs) && !/\bscanRadiusPx\s*:/.test(coverageArgs)) {
      issues.push(issue(
        'error',
        `${label}的 planFlatCoverageRoute 覆盖半径参数名应为「scanRadiusPx」，不是「scanRadius」（不会生效）`,
        nodeId,
      ));
    }
    if (/\b(maxStrokeLength|strokeLengthPx)\s*:/.test(coverageArgs) && !/\bmaxStrokeLengthPx\s*:/.test(coverageArgs)) {
      issues.push(issue(
        'error',
        `${label}的 planFlatCoverageRoute 分段长度上限参数名应为「maxStrokeLengthPx」，不是「maxStrokeLength」`,
        nodeId,
      ));
    }
    if (!/\b(terrainGrid|elevationSamples|boundaryPolygon|worldSize)\b/.test(coverageArgs)) {
      issues.push(issue(
        'warn',
        `${label}的 planFlatCoverageRoute 既没有传 terrainGrid 也没有传 worldSize/elevationSamples/boundaryPolygon，会在整个平坦世界上均匀布点（无地形语义）`,
        nodeId,
      ));
    }
  }

  const terrainPathArgs = findNavCallArgs(cleaned, 'planTerrainPath');
  if (terrainPathArgs && /^\(\s*\{/.test(terrainPathArgs)) {
    if (!/\bfrom\b/.test(terrainPathArgs) || !/\bto\b/.test(terrainPathArgs)) {
      issues.push(issue(
        'error',
        `${label}调用 meo.nav.planTerrainPath 必须提供 from 与 to 世界坐标，否则运行时直接 Fail-Loud 抛错`,
        nodeId,
      ));
    }
  }

  const cheapestAnchorArgs = findNavCallArgs(cleaned, 'pickCheapestAnchor');
  if (cheapestAnchorArgs && /^\(\s*\{/.test(cheapestAnchorArgs)) {
    if (/\banchor\s*:/.test(cheapestAnchorArgs) && !/\banchors\s*:/.test(cheapestAnchorArgs)) {
      issues.push(issue(
        'error',
        `${label}的 pickCheapestAnchor 候选数组参数名应为「anchors」（复数数组），不是「anchor」`,
        nodeId,
      ));
    }
    if (!/\banchors\b/.test(cheapestAnchorArgs) || !/\btarget\b/.test(cheapestAnchorArgs)) {
      issues.push(issue(
        'error',
        `${label}调用 meo.nav.pickCheapestAnchor 必须提供 anchors 数组与 target 坐标，否则运行时直接 Fail-Loud 抛错`,
        nodeId,
      ));
    }
  }

  const teleportArgs = findNavCallArgs(cleaned, 'teleportToCoord');
  if (teleportArgs) {
    // Inline object literal → lint the call itself. A variable / helper-factory reference
    // (`meo.nav.teleportToCoord(buildOpts(region, tp))`) cannot be read statically, so fall back to
    // linting the whole script: the required callbacks still have to be built somewhere, otherwise
    // the runtime Fail-Loud stays a real footgun.
    const inlineObject = /^\(\s*\{/.test(teleportArgs);
    const teleportScope = inlineObject ? teleportArgs : cleaned;
    const teleportHint = inlineObject ? '' : '（整脚本范围内未见该回调定义）';
    const missing = ['openMap', 'confirmTeleport', 'waitArrival'].filter((k) => !new RegExp(`\\b${k}\\b`).test(teleportScope));
    for (const k of missing) {
      issues.push(issue(
        'error',
        `${label}调用 meo.nav.teleportToCoord 缺少必填回调「${k}」（打开地图 / 确认传送 / 等待落地）${teleportHint}，运行时直接 Fail-Loud 抛错`,
        nodeId,
      ));
    }
    if (/\bregion\s*:/.test(teleportScope) && !/\bswitchRegion\b/.test(teleportScope)) {
      issues.push(issue(
        'error',
        `${label}的 teleportToCoord 指定了 region 但未提供 switchRegion 回调，切区会被静默跳过——请补 switchRegion(ctx) 或删除 region`,
        nodeId,
      ));
    }
    if (/\bpinPreds\b/.test(teleportScope) && !/\bverifyPin\b/.test(teleportScope)) {
      issues.push(issue(
        'error',
        `${label}的 teleportToCoord 传入 pinPreds 找最近传送针时必须同时提供 verifyPin 校验回调`,
        nodeId,
      ));
    }
    if (!/\b(target|pinPreds|focusTarget)\b/.test(teleportScope)) {
      issues.push(issue(
        'warn',
        `${label}的 teleportToCoord 未提供 target / pinPreds / focusTarget 任一定位方式，将无法确定传送目的地（运行时 Fail-Loud）`,
        nodeId,
      ));
    }
  }

  // 3c. Common footgun: calling boolean property meo.isChildSession() as a function
  if (/\bmeo\s*\.\s*isChildSession\s*\(/.test(cleaned)) {
    issues.push(issue(
      'error',
      `${label}将布尔属性 meo.isChildSession 当作函数调用，请改为布尔属性 meo.isChildSession 或函数 meo.session.isChildSession()`,
      nodeId,
    ));
  }

  // 3d. GAP-90/91 footguns: fuzzyExpected without expected; countSlots missing color/hsv
  if (/\bfuzzyExpected\s*:\s*true\b/.test(cleaned) && !/\bexpected\s*:/.test(cleaned)) {
    issues.push(issue(
      'warn',
      `${label}在 meo.vision.readNumber 中启用了 fuzzyExpected: true 但未传 expected 参考值，模糊校准不会生效`,
      nodeId,
    ));
  }
  if (/\bmeo\s*\.\s*vision\s*\.\s*countSlots\s*\(\s*\{/.test(cleaned) && !/\b(color|hsv)\s*:/.test(cleaned)) {
    issues.push(issue(
      'error',
      `${label}调用 meo.vision.countSlots 必须指定 color ("#RRGGBB") 或 hsv 匹配条件`,
      nodeId,
    ));
  }

  // 3e. GAP-94 OCR profile typos & hot-loop VLM misuse guard
  const validOcrProfiles = new Set(['auto', 'fast', 'accurate', 'vlm', 'inherit', 'default']);
  const withProfRe = /\bmeo\s*\.\s*withOcrProfile\s*\(\s*['"`]([^'"`]+)['"`]/g;
  let mProf;
  while ((mProf = withProfRe.exec(code)) !== null) {
    const pv = String(mProf[1] || '').trim().toLowerCase();
    if (!validOcrProfiles.has(pv)) {
      issues.push(issue(
        'error',
        `${label}调用 meo.withOcrProfile("${mProf[1]}") 的档位无效，仅支持 "fast"（v4 高速）/ "accurate"（v5 高精度）/ "vlm"（多模态大模型）/ "auto"`,
        nodeId,
      ));
    }
  }
  const ocrCallProfRe = /\b(?:meo\s*\.\s*(?:ocr|ocrBatch|findText|readNumber)|meo\s*\.\s*vision\s*\.\s*(?:readNumber|readText|ocrBatch))\s*\([^)]*?\b(?:profile|ocrProfile)\s*:\s*['"`]([^'"`]+)['"`]/g;
  while ((mProf = ocrCallProfRe.exec(code)) !== null) {
    const pv = String(mProf[1] || '').trim().toLowerCase();
    if (!validOcrProfiles.has(pv)) {
      issues.push(issue(
        'error',
        `${label}中的 OCR 档位 profile: "${mProf[1]}" 无效，仅支持 "fast" / "accurate" / "vlm" / "auto"`,
        nodeId,
      ));
    }
  }
  if (/\b(?:profile|ocrProfile)\s*:\s*['"`]vlm['"`]|\bwithOcrProfile\s*\(\s*['"`]vlm['"`]/.test(code)
    && /\b(while|for|runLoop)\b/.test(cleaned)) {
    issues.push(issue(
      'warn',
      `${label}在循环/高频轮询结构中使用了 OCR 档位 "vlm"（多模态大模型，单次 0.5~3s），建议常规高频轮询改用 "fast"（v4）或 "accurate"（v5），仅在低频疑难分支按需调用 "vlm"`,
      nodeId,
    ));
  }

  // 3f. GAP-96 grid shop sweeper Fail-Loud static linting (missing inspectCell / malformed grid)
  const sweepCallRe = /\bmeo\s*\.\s*ui\s*\.\s*sweepGridShop\s*\(/;
  if (sweepCallRe.test(cleaned)) {
    const inline = /\bmeo\s*\.\s*ui\s*\.\s*sweepGridShop\s*\(\s*\{/.test(cleaned);
    const lvl = inline ? 'error' : 'warn';
    const hasKey = (name) => new RegExp(`\\b${name}\\s*[:,}(\\]]`).test(code);
    if (!hasKey('inspectCell') && !hasKey('inspectPage')) {
      issues.push(issue(
        lvl,
        `${label}调用 meo.ui.sweepGridShop 必须提供 inspectCell(cellCtx) 或 inspectPage(cells, ctx) 回调（返回 { status: "available"|"sold_out"|"locked"|"empty"|"skip", key?, label?, price? }），否则无法判定每个网格单元状态`,
        nodeId,
      ));
    }
    if (!hasKey('grid')) {
      issues.push(issue(
        lvl,
        `${label}调用 meo.ui.sweepGridShop 必须提供 grid 几何：{ cols, rows, originX, originY, cellW, cellH, gapX?, gapY? }（originX/originY 为第一个单元左上角）或 { cells: [{ x, y, w, h }] }`,
        nodeId,
      ));
    } else if (inline) {
      const hasLattice = /\b(cols|rows|cellW|cellH)\s*:/.test(code);
      const hasCells = /\bcells\s*:/.test(code);
      if (!hasLattice && !hasCells) {
        issues.push(issue(
          'error',
          `${label}调用 meo.ui.sweepGridShop 的 grid 既缺少 cols/rows/cellW/cellH 也缺少 cells，网格几何无法成立`,
          nodeId,
        ));
      }
      if (hasLattice && !/\b(originX|originY)\s*:/.test(code) && !/\bcells\s*:/.test(code)) {
        issues.push(issue(
          'error',
          `${label}调用 meo.ui.sweepGridShop 的规则网格缺少 originX/originY（第一个网格单元左上角像素坐标）`,
          nodeId,
        ));
      }
    }
    if (!hasKey('purchaseCell') && !hasKey('selectCell')) {
      issues.push(issue(
        'warn',
        `${label}调用 meo.ui.sweepGridShop 未提供 purchaseCell 或 selectCell（函数或声明式 { clickOffset?, maxButton?, confirmButton?, dismissPoint? }），只有在 meo.dryRun 为真时才能运行，否则会 Fail-Loud 报错`,
        nodeId,
      ));
    }
    if (hasKey('selectCell') && !hasKey('checkout')) {
      issues.push(issue(
        'warn',
        `${label}调用 meo.ui.sweepGridShop 使用了 selectCell 但未提供 checkout，将以即时逐件模式运行；如需批量加购后统一结账请传入 checkout`,
        nodeId,
      ));
    }
    if (/\bverifyAfterPurchase\s*:/.test(code) && !hasKey('checkout') && !/\b(status|sold_out)\b/.test(code)) {
      issues.push(issue(
        'warn',
        `${label}启用了 verifyAfterPurchase 但 inspectCell 未见返回 status/sold_out 差异，购买后复检可能永远判定为未生效`,
        nodeId,
      ));
    }
  }

  // 3f2. GAP-110 selectDropdown Fail-Loud static linting
  if (/\bmeo\s*\.\s*ui\s*\.\s*selectDropdown\s*\(/.test(cleaned)) {
    const inline = /\bmeo\s*\.\s*ui\s*\.\s*selectDropdown\s*\(\s*\{/.test(cleaned);
    const hasKey = (k) => new RegExp(`\\b${k}\\s*(?::|,|\\})`).test(code);
    if (inline && !hasKey('trigger')) {
      issues.push(issue(
        'error',
        `${label}调用 meo.ui.selectDropdown 缺少必填参数 trigger（下拉触发点 { x, y } 或 async 回调）`,
        nodeId,
      ));
    }
    if (inline && !hasKey('targetText') && !hasKey('targetIndex')) {
      issues.push(issue(
        'error',
        `${label}调用 meo.ui.selectDropdown 必须提供 targetText 或 targetIndex 至少一项`,
        nodeId,
      ));
    }
    if (inline && !hasKey('menuRegion') && !hasKey('optionPositions')) {
      issues.push(issue(
        'error',
        `${label}调用 meo.ui.selectDropdown 必须提供 menuRegion 或 optionPositions`,
        nodeId,
      ));
    }
  }

  // 3g. GAP-98 pipeline Fail-Loud static linting
  if (/\bmeo\s*\.\s*pipeline\s*\.\s*run\s*\(/.test(cleaned)) {
    const inline = /\bmeo\s*\.\s*pipeline\s*\.\s*run\s*\(\s*\{/.test(cleaned);
    if (!/\bstages\s*[:,}([\]]/.test(code)) {
      issues.push(issue(
        inline ? 'error' : 'warn',
        `${label}调用 meo.pipeline.run 必须提供 stages 数组（每项 { id?, run: async (ctx) => any, enabled?, retries?, timeoutSec?, onError?: "continue"|"abort", verifyDone? }）`,
        nodeId,
      ));
    } else if (/\bstages\s*:\s*\[/.test(cleaned) && !/\brun\s*:/.test(cleaned)) {
      issues.push(issue(
        'error',
        `${label}调用 meo.pipeline.run 的 stages 中没有任何 run 回调（每个阶段必须声明 run: async (ctx) => ...）`,
        nodeId,
      ));
    }
  }
  if (/\bmeo\s*\.\s*pipeline\s*\.\s*runUntilQuota\s*\(/.test(cleaned)) {
    const inline = /\bmeo\s*\.\s*pipeline\s*\.\s*runUntilQuota\s*\(\s*\{/.test(cleaned);
    const lvl = inline ? 'error' : 'warn';
    const missing = ['readState', 'isDone', 'step'].filter((k) => !new RegExp(`\\b${k}\\b`).test(code));
    if (missing.length) {
      issues.push(issue(
        lvl,
        `${label}调用 meo.pipeline.runUntilQuota 缺少必填回调：${missing.join(' / ')}（分别是读真实状态、达标判定与单轮消耗动作）`,
        nodeId,
      ));
    }
    if (!/\b(stuckLimit|maxIterations)\b/.test(code)) {
      issues.push(issue(
        'warn',
        `${label}调用 meo.pipeline.runUntilQuota 未显式配置 maxIterations / stuckLimit，建议两者都给定以防资源被无限消耗`,
        nodeId,
      ));
    }
  }

  // 3h. GAP-101 multi-target cooldown rotation farm Fail-Loud static linting
  if (/\bmeo\s*\.\s*pipeline\s*\.\s*runTargetFarm\s*\(/.test(cleaned)) {
    const inline = /\bmeo\s*\.\s*pipeline\s*\.\s*runTargetFarm\s*\(\s*\{/.test(cleaned);
    const lvl = inline ? 'error' : 'warn';
    const hasKey = (name) => new RegExp(`\\b${name}\\s*[:,}(\\]]`).test(code);
    if (!hasKey('targets')) {
      issues.push(issue(
        lvl,
        `${label}调用 meo.pipeline.runTargetFarm 必须提供非空 targets 数组（每项 { id, name?, region?, x?, y?, quota?, cooldownSec?, priority?, enabled? }，id 不可重复）`,
        nodeId,
      ));
    } else if (/\btargets\s*:\s*\[/.test(cleaned) && !/\bid\s*:/.test(cleaned)) {
      issues.push(issue(
        'error',
        `${label}调用 meo.pipeline.runTargetFarm 的 targets 中没有任何 id 字段（配额台账与断点续跑都依赖唯一的 id）`,
        nodeId,
      ));
    }
    if (!hasKey('executeTarget')) {
      issues.push(issue(
        lvl,
        `${label}调用 meo.pipeline.runTargetFarm 必须提供 executeTarget(target, ctx) 回调：执行单次目标任务并返回 { ok, consumed?, remaining?, cooldownSec?, reason? }`,
        nodeId,
      ));
    }
    if (/\breadQuota\s*:/.test(cleaned) && !/\bremaining\b/.test(code)) {
      issues.push(issue(
        'error',
        `${label}调用了 runTargetFarm 的 readQuota 前置探针但脚本里没有读取/返回 remaining（真实剩余次数），探针会恒判无效而无法跳过已刷空目标`,
        nodeId,
      ));
    }
    if (/\bprobeMode\s*:\s*['"`]([^'"`]+)['"`]/.test(code)) {
      const pm = code.match(/\bprobeMode\s*:\s*['"`]([^'"`]+)['"`]/)[1].trim().toLowerCase();
      if (!['eager', 'lazy', 'per_region'].includes(pm)) {
        issues.push(issue(
          'error',
          `${label}调用 meo.pipeline.runTargetFarm 的 probeMode: "${pm}" 无效，仅支持 "eager" / "lazy" / "per_region"`,
          nodeId,
        ));
      }
    }
    if (!/\b(maxWaitCooldownSec|maxTotalRuns)\b/.test(code)) {
      issues.push(issue(
        'warn',
        `${label}调用 meo.pipeline.runTargetFarm 未显式配置 maxWaitCooldownSec / maxTotalRuns，建议至少给出冷却等待上限与全局执行次数上限以防长时间空等或失控`,
        nodeId,
      ));
    }
  }

  // 3h2. GAP-113 focusMapCoord Fail-Loud static linting
  if (/\bmeo\s*\.\s*nav\s*\.\s*focusMapCoord\s*\(/.test(cleaned)) {
    const inline = /\bmeo\s*\.\s*nav\s*\.\s*focusMapCoord\s*\(\s*\{/.test(cleaned);
    const hasKey = (k) => new RegExp(`\\b${k}\\s*(?::|,|\\})`).test(code);
    if (inline && !hasKey('target')) {
      issues.push(issue(
        'error',
        `${label}调用 meo.nav.focusMapCoord 缺少必填参数 target（{ x, y } 世界坐标）`,
        nodeId,
      ));
    }
    if (inline && !hasKey('mapKey') && !hasKey('dataPath')) {
      issues.push(issue(
        'error',
        `${label}调用 meo.nav.focusMapCoord 必须提供 mapKey 或 dataPath（用于配准的大地图底图）`,
        nodeId,
      ));
    }
  }

  // 3i. GAP-99 directed-graph UI navigator Fail-Loud static linting
  if (/\bmeo\s*\.\s*ui\s*\.\s*navigateTo\s*\(/.test(cleaned)) {
    const inline = /\bmeo\s*\.\s*ui\s*\.\s*navigateTo\s*\(\s*\{/.test(cleaned);
    const lvl = inline ? 'error' : 'warn';
    const hasKey = (name) => new RegExp(`\\b${name}\\s*[:,}(\\]]`).test(code);
    if (!hasKey('target')) {
      issues.push(issue(
        lvl,
        `${label}调用 meo.ui.navigateTo 必须提供 target（目标界面 id 字符串，或合法目标态 id 数组）`,
        nodeId,
      ));
    }
    if (!hasKey('screens') && !hasKey('graph')) {
      issues.push(issue(
        lvl,
        `${label}调用 meo.ui.navigateTo 必须提供 screens（有向图：{ [screenId]: { detect(ctx), transitions?, back?, backTo?, settleSec? } }）或 graph（项目界面路由图 id / 图谱对象）`,
        nodeId,
      ));
    } else if (inline && hasKey('screens') && !hasKey('graph') && !hasKey('detect') && !hasKey('detectCurrent')) {
      issues.push(issue(
        'error',
        `${label}调用 meo.ui.navigateTo 的 screens 里没有任何 detect(ctx) 判定回调，也没有顶层统一单帧分类器 detectCurrent(ctx)，无法识别当前界面`,
        nodeId,
      ));
    }
    // transitions: { nextScreen: async (ctx) => void } —— 值必须是函数（async/function/箭头函数/函数引用），
    // 写成字符串、数字、字面量对象或数组一律 Fail-Loud（顶层键扫描带引号/括号深度感知，避免误伤回调体内字段）
    const illegalTransitionKeys = [];
    const transScanRe = /\btransitions\s*:\s*\{/g;
    let scanMatch;
    while ((scanMatch = transScanRe.exec(cleaned)) !== null) {
      let i = scanMatch.index + scanMatch[0].length;
      let depth = 1;
      let quote = '';
      let token = '';
      let pendingKey = null;
      while (i < cleaned.length && depth > 0) {
        const ch = cleaned[i];
        if (pendingKey && !/\s/.test(ch)) {
          const literalStart = ch === '"' || ch === "'" || ch === '`' || ch === '{' || ch === '[' || (ch >= '0' && ch <= '9');
          if (literalStart) illegalTransitionKeys.push(pendingKey);
          pendingKey = null;
        }
        if (quote) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === quote) quote = '';
          i += 1;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i += 1; continue; }
        if (ch === '{' || ch === '[' || ch === '(') { depth += 1; token = ''; i += 1; continue; }
        if (ch === '}' || ch === ']' || ch === ')') { depth -= 1; token = ''; i += 1; continue; }
        if (depth === 1) {
          if (ch === ':') { pendingKey = token.trim() || '?'; token = ''; i += 1; continue; }
          if (ch === ',') { pendingKey = null; token = ''; i += 1; continue; }
          token += ch;
        }
        i += 1;
      }
    }
    if (illegalTransitionKeys.length > 0) {
      issues.push(issue(
        'error',
        `${label}调用 meo.ui.navigateTo 的 transitions["${illegalTransitionKeys[0]}"] 必须是 async (ctx) => void 转移动作函数（形如 { nextScreenId: async () => meo.click(x, y) }），不能写成字符串/数字/对象字面量`,
        nodeId,
      ));
    }
    // NOTE: `\s*` MUST stay inside the lookahead — placing it outside lets the regex backtrack to
    // zero spaces and then flag the legitimate `back: async () => {}` form as a bare literal.
    // A bare identifier (`back: myBackFn`, `back: null`) is also accepted by normalizeBack.
    if (/\bback\s*:(?!\s*(?:async\b|function\b|\(|\{|[A-Za-z_$]))/.test(cleaned)) {
      issues.push(issue(
        'error',
        `${label}调用 meo.ui.navigateTo 的 back 必须是 async (ctx) => void 函数，或 { to, run } 对象（配合 backTo 才能成为图上的边）`,
        nodeId,
      ));
    }
    if (inline && !hasKey('graph') && !/\b(isLoading|transitionTimeoutSec)\b/.test(code)) {
      issues.push(issue(
        'warn',
        `${label}调用 meo.ui.navigateTo 未声明 isLoading 或 transitionTimeoutSec：2~4s 过场黑屏/渐变动画期间容易把“正在加载”误判为“点击被吞”，建议传入 isLoading 判定或显式放大过场等待时间`,
        nodeId,
      ));
    }
  }

  // 4. Hardcoded coordinates without reference_width/height when child session is enabled
  const hasCoordRef = (Number(flow?.target?.reference_width) > 0 && Number(flow?.target?.reference_height) > 0)
    || /\bsetCoordReference\s*\(/.test(cleaned)
    || /\bresizeWindow\s*\(/.test(cleaned);
  const usesHardcodedClick = /\bmeo\s*\.\s*(click|drag|move)\s*\(\s*\d{3,4}\s*,\s*\d{2,4}/.test(cleaned);
  if (flow?.supports_child_session !== false && !hasCoordRef && usesHardcodedClick) {
    issues.push(issue(
      'warn',
      `${label}使用了固定像素坐标但未声明参考分辨率，建议配置 target.reference_width/reference_height（或调用 meo.window.setCoordReference(1920, 1080)）以兼容子会话低分辨率自动缩放`,
      nodeId,
    ));
  }
}

/**
 * 静态校验任务流。
 * opts.assetExists(name) -> boolean
 * opts.flowExists(flowId) -> boolean
 */
function validate(flow, optsOrAssets = {}, maybeFlowIds = null) {
  const opts = (optsOrAssets instanceof Set)
    ? {
      assetExists: (n) => optsOrAssets.has(n),
      flowExists: maybeFlowIds instanceof Set ? (id) => maybeFlowIds.has(id) : null,
    }
    : (optsOrAssets || {});
  const issues = [];
  const nodes = Array.isArray(flow.nodes) ? flow.nodes : [];
  const edges = Array.isArray(flow.edges) ? flow.edges : [];
  const optionKeys = new Set();
  if (opts.forShare) {
    for (const problem of require('./bundle-privacy').executableIssues(flow, false)) {
      issues.push(issue('warn', `分享审查 · ${problem.location} 存在${problem.reason}。请改用本机参数或单独审查。导出不会改写脚本。`));
    }
  }
  for (const opt of Array.isArray(flow.options) ? flow.options : []) {
    const k = String(opt?.key || '').trim();
    if (!k) {
      issues.push(issue('error', '运行策略项缺少 key 标识'));
      continue;
    }
    if (optionKeys.has(k)) {
      issues.push(issue('error', `运行策略 key 重复：${k}`));
    } else {
      optionKeys.add(k);
    }
    if (opt.catalogGroup != null && (opt.type !== 'strategy_list' || typeof opt.catalogGroup !== 'string' || !opt.catalogGroup.trim())) {
      issues.push(issue('error', 'catalogGroup 仅适用于 strategy_list，且必须是非空分组名'));
    }
    if (opt.type === 'select') {
      const choices = Array.isArray(opt.choices) ? opt.choices : [];
      if (!choices.length) {
        issues.push(issue('error', `下拉运行策略「${opt.label || k}」缺少可选项 choices`));
      }
    }
  }

  const paramKeys = new Set();
  for (const prm of Array.isArray(flow.params) ? flow.params : []) {
    const k = String(prm?.key || '').trim();
    if (!k) {
      issues.push(issue('error', '流程参数缺少 key 标识'));
      continue;
    }
    if (paramKeys.has(k)) {
      issues.push(issue('error', `流程参数 key 重复：${k}`));
    } else {
      paramKeys.add(k);
    }
    if (optionKeys.has(k)) {
      issues.push(issue('warn', `键「${k}」同时存在于运行策略和流程参数中，建议保留在其中一处`));
    }
    if (prm.type === 'select') {
      const choices = Array.isArray(prm.choices) ? prm.choices : [];
      if (!choices.length) {
        issues.push(issue('error', `下拉流程参数「${prm.label || k}」缺少可选项 choices`));
      }
    }
  }

  const checkConfigRefs = (exprSrc, label, nodeId = null) => {
    for (const optKey of referencedOptions(exprSrc)) {
      if (!optionKeys.has(optKey)) {
        if (paramKeys.has(optKey)) {
          issues.push(issue('warn', `${label}引用了 opt.${optKey}，但该项属于流程参数，建议改用 param.${optKey}`, nodeId));
        } else {
          issues.push(issue('warn', `${label}引用了未定义的运行策略 opt.${optKey}`, nodeId));
        }
      }
    }
    for (const paramKey of referencedParams(exprSrc)) {
      if (!paramKeys.has(paramKey)) {
        if (optionKeys.has(paramKey)) {
          issues.push(issue('warn', `${label}引用了 param.${paramKey}，但该项属于运行策略，建议改用 opt.${paramKey}`, nodeId));
        } else {
          issues.push(issue('warn', `${label}引用了未定义的流程参数 param.${paramKey}`, nodeId));
        }
      }
    }
  };

  const checkTemplateRefs = (rawVal, label, nodeId = null) => {
    if (typeof rawVal !== 'string' || !rawVal.includes('{')) return;
    for (const m of rawVal.matchAll(/\{=\s*([^}]+?)\s*\}/g)) {
      try {
        compile(m[1]);
        checkConfigRefs(m[1], `${label}的模板表达式`, nodeId);
      } catch (e) {
        issues.push(issue('error', `${label}的模板表达式语法错误：${e.message}`, nodeId));
      }
    }
    for (const m of rawVal.matchAll(/\{opt\.([^\W\d][\w\u4e00-\u9fa5]*)\}/gu)) {
      if (!optionKeys.has(m[1])) {
        if (paramKeys.has(m[1])) {
          issues.push(issue('warn', `${label}引用了 {opt.${m[1]}}，该项属于流程参数，建议改用 {param.${m[1]}}`, nodeId));
        } else {
          issues.push(issue('warn', `${label}引用了未定义的运行策略 opt.${m[1]}`, nodeId));
        }
      }
    }
    for (const m of rawVal.matchAll(/\{param\.([^\W\d][\w\u4e00-\u9fa5]*)\}/gu)) {
      if (!paramKeys.has(m[1])) {
        if (optionKeys.has(m[1])) {
          issues.push(issue('warn', `${label}引用了 {param.${m[1]}}，该项属于运行策略，建议改用 {opt.${m[1]}}`, nodeId));
        } else {
          issues.push(issue('warn', `${label}引用了未定义的流程参数 param.${m[1]}`, nodeId));
        }
      }
    }
  };

  const validateTargetTitle = () => {
    const target = flow.target || {};
    try { require('./target-coordinates').updateCoordinates({}, target); }
    catch (e) { issues.push(issue('error', e.message)); }
    if (!require('./input-contract').inputModes.includes(flow.settings?.input_mode ?? '')) {
      issues.push(issue('error', '无效的 settings.input_mode，请使用 foreground、background_msg 或 cdp'));
    }
    if (!['local', 'child_session'].includes(flow.settings?.execution_mode ?? 'local')) {
      issues.push(issue('error', '无效的 settings.execution_mode，请使用 local 或 child_session'));
    }
    const rawTitle = text(target.window_title).trim();
    if (flow.mode === 'script' && text(flow.script).includes('// <meo-realtime-v1>')) {
      try {
        const { spec } = require('./realtime-policy').readPolicy(flow.script);
        if (spec.window_title !== rawTitle || spec.reference_width !== Number(target.reference_width)
            || spec.reference_height !== Number(target.reference_height)) {
          issues.push(issue('error', '实时策略与目标窗口或参考尺寸不一致，请打开实时策略复核后重新生成'));
        }
      } catch (e) { issues.push(issue('error', e.message)); }
    }
    if (!rawTitle) {
      issues.push(issue('warn', '未指定目标窗口，运行时将使用当前前台窗口'));
      return;
    }
    if (isExpr(rawTitle)) {
      try {
        compile(exprSource(rawTitle));
        checkConfigRefs(rawTitle, '目标窗口标题表达式');
      } catch (e) {
        issues.push(issue('error', `目标窗口标题表达式语法错误：${e.message}`));
      }
    } else if (rawTitle.includes('{')) {
      checkTemplateRefs(rawTitle, '目标窗口标题');
    }
  };

  const validateFlowSpec = () => {
    const spec = flow.spec;
    if (spec && typeof spec === 'object') {
      if (spec.acceptance_rules !== undefined) {
        for (const detail of require('./acceptance').validateAcceptanceRules(spec.acceptance_rules)) {
          issues.push(issue('error', detail));
        }
      }
      if (spec.target_cycle_sec !== undefined && spec.target_cycle_sec !== null && spec.target_cycle_sec !== '') {
        const sec = Number(spec.target_cycle_sec);
        if (!Number.isFinite(sec) || sec < 0) {
          issues.push(issue('error', '需求契约 flow.spec.target_cycle_sec 必须为非负数字'));
        }
      }
    }
    if (flow.kind === 'main' && !hasFlowSpec(spec)) {
      issues.push(issue('info', '主任务流尚未填写需求契约（flow.spec.user_goal / acceptance_criteria），跨 Agent 审查时可能难以判断策略是否偏离或是否满足速度要求；建议用 set_flow_spec 补全'));
    }
  };

  const rawCapMode = String(flow.settings?.capture_mode || '').trim().toLowerCase();
  if (rawCapMode && !VALID_CAPTURE_MODES.has(rawCapMode)) {
    issues.push(issue('error', `流程设置 capture_mode="${flow.settings.capture_mode}" 无效，支持：${[...VALID_CAPTURE_MODES].join(', ')}`, null));
  }

  // Script-mode flow validation
  if (flow.mode === 'script') {
    const code = String(flow.script || '');
    if (!code.trim()) {
      issues.push(issue('error', '脚本任务流代码不能为空'));
    } else {
      const syn = validateUserCode(code, 'async');
      if (!syn.ok) {
        issues.push(issue('error', `脚本语法错误${syn.line ? ` (第 ${syn.line} 行)` : ''}：${syn.error}`));
      } else {
        lintMeoScript(code, '脚本任务流', null, issues, flow);
      }
    }
    validateTargetTitle();
    validateFlowSpec();
    const errors = issues.filter((i) => i.level === 'error');
    const warnings = issues.filter((i) => i.level === 'warn');
    return {
      ok: errors.length === 0,
      errors: errors.map((i) => i.message),
      warnings: warnings.map((i) => i.message),
      issues,
    };
  }
  const nodeMap = Object.fromEntries(nodes.map((n) => [n.id, n]));
  const metas = {};
  for (const n of nodes) {
    const meta = (opts.customNodes && String(n.type).startsWith('custom.')) ? opts.customNodes.get(n.type) : NODE_TYPES[n.type];
    if (!meta) issues.push(issue('error', `未知节点类型: ${n.type}`, n.id));
    else metas[n.id] = meta;
  }

  const starts = nodes.filter((n) => n.type === 'control.start');
  if (!starts.length) issues.push(issue('error', '任务流缺少「开始」节点'));
  if (starts.length > 1) issues.push(issue('error', '任务流只能有一个「开始」节点'));

  const outPorts = new Map();
  const inPorts = new Map();
  for (const e of edges) {
    const s = nodeMap[e.source];
    const t = nodeMap[e.target];
    if (!s || !t) {
      issues.push(issue('error', '连线指向了不存在的节点', e.source, e.id));
      continue;
    }
    const sm = metas[s.id];
    const tm = metas[t.id];
    if (!sm || !tm) continue;
    const sh = e.sourceHandle || '';
    const th = e.targetHandle || '';
    const execPorts = new Set(sm.execOutputs.map((p) => p.id));
    const dataPorts = new Set(sm.dataOutputs.map((p) => p.id));
    const dataInPorts = new Set(tm.dataInputs.map((p) => p.id));
    const okKey = `${s.id}\u0000${sh}`;
    const inKey = `${t.id}\u0000${th}`;
    if (!outPorts.has(okKey)) outPorts.set(okKey, []);
    outPorts.get(okKey).push(e);
    if (!inPorts.has(inKey)) inPorts.set(inKey, []);
    inPorts.get(inKey).push(e);

    if (execPorts.has(sh)) {
      if (!tm.execInput || th !== 'in') {
        issues.push(issue('error', `执行连线必须连接到执行输入：${sm.title} → ${tm.title}`, t.id, e.id));
      }
      if (outPorts.get(okKey).length > 1) {
        issues.push(issue('warn', `「${sm.title}」的「${sh}」出口连接了多个节点，只有第一条会执行`, s.id, e.id));
      }
    } else if (dataPorts.has(sh)) {
      const srcPin = sm.dataOutputs.find((p) => p.id === sh);
      const dstPin = tm.dataInputs.find((p) => p.id === th);
      if (!dstPin) {
        issues.push(issue('error', `「${tm.title}」没有数据输入「${th}」`, t.id, e.id));
      } else if (srcPin && !COMPATIBLE.has(`${srcPin.type}|${dstPin.type}`)) {
        issues.push(issue('warn', `数据类型可能不兼容：${srcPin.type} → ${dstPin.type}`, t.id, e.id));
      }
      if (inPorts.get(inKey).length > 1) {
        issues.push(issue('warn', `「${tm.title}」的输入「${th}」有多条连线，只会使用第一条`, t.id, e.id));
      }
    } else {
      issues.push(issue('error', `「${sm.title}」没有输出端口「${sh}」`, s.id, e.id));
    }

  }

  if (starts.length) {
    const start = starts[0];
    if (!edges.some((e) => e.source === start.id)) {
      issues.push(issue('error', '「开始」节点没有连接任何节点', start.id));
    }
    const reachable = new Set([start.id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const e of edges) {
        if (reachable.has(e.source) && !reachable.has(e.target)) {
          const sm = metas[e.source];
          if (sm && sm.execOutputs.some((p) => p.id === e.sourceHandle)) {
            reachable.add(e.target);
            changed = true;
          }
        }
      }
    }
    for (const n of nodes) {
      const meta = metas[n.id];
      if (!meta || !meta.execInput || n.id === start.id) continue;
      if (!reachable.has(n.id)) {
        issues.push(issue('warn', `「${meta.title}」没有从开始节点可达的执行路径`, n.id));
      }
    }
  }

  for (const n of nodes) {
    const meta = metas[n.id];
    if (!meta) continue;
    const values = n.values || {};
    const allowedKeys = [...meta.props.map((p) => p.id), ...meta.dataInputs.map((p) => p.id)];
    const allowedSet = new Set(allowedKeys);
    for (const k of Object.keys(values)) {
      if (!allowedSet.has(k)) {
        const sug = suggestClosest(k, allowedKeys, 4);
        issues.push(issue(
          'warn',
          `「${n.title || meta.title}」包含未识别属性「${k}」${sug ? `，猜你想填「${sug}」` : `（可用属性：${allowedKeys.join(', ')}）`}`,
          n.id,
        ));
      }
    }
    if (n.type === 'input.click') {
      const mode = values.inputMode;
      const problem = require('./input-contract').clickRouteError(
        isExpr(mode) ? undefined : mode, isExpr(values.activate) ? undefined : values.activate,
      );
      if (problem) issues.push(issue('error', 'input.click ' + problem, n.id));
      if (values.activate === false && (!mode || mode === 'inherit') && flow.settings?.input_mode !== 'background_msg') {
        issues.push(issue('warn', 'input.click 关闭模拟激活需本机 background_msg，请核对继承的通道，运行时不符将拒绝点击', n.id));
      }
      if (values.mode !== undefined || values.input_mode !== undefined) {
        issues.push(issue('error', 'input.click 的输入通道属性是 inputMode', n.id));
      }
    }
    if (n.type === 'window.device') {
      const { parseDeviceAction, writes } = require('./device-action');
      const fail = msg => issues.push(issue('error', 'Android 设备操作 ' + msg, n.id));
      if (flow.settings?.execution_mode === 'child_session') fail('仅可在本机运行');
      if (writes.has(values.action) && !inPorts.has(n.id + '\u0000expected')) fail('写操作必须连接已核对的 source 到 expected');
      for (const k of Object.keys(values)) if (!allowedSet.has(k)) fail('未知属性 ' + k);
      if (![values.target, values.action, values.args].some(v => typeof v === 'string' && v.trim().startsWith('='))) {
        try { parseDeviceAction(values); }
        catch (e) { fail(e.message); }
      }
    }
    if (n.type === 'system.run_program' && !text(values.command).trim()) {
      issues.push(issue('error', '运行程序需填写命令行，脚本需核对退出码时请开启等待结束', n.id));
    }
    if (n.type === 'system.schedule_run') {
      try { require('./auto-task-contract').conflictSettings(values); }
      catch (e) { issues.push(issue('error', e.message, n.id)); }
    }
    if (n.type === 'vision.ui_control') {
      if (!text(flow.target?.window_title).trim() || flow.settings?.execution_mode === 'child_session' || flow.settings?.input_mode === 'cdp') {
        issues.push(issue('error', '控件定位必须明确 window_title 并使用非 CDP 本机会话', n.id));
      }
      if (!text(values.automationId).trim() && !text(values.name).trim()) {
        issues.push(issue('error', '控件定位至少填写 automationId 或 name', n.id));
      }
      for (const key of ['automationId', 'name', 'controlType']) {
        if (values[key] != null && (typeof values[key] !== 'string' || values[key].length > 128)) {
          issues.push(issue('error', key + ' 应为不超过 128 字的字符串', n.id));
        }
      }
    }
    if (n.type === 'vision.ui_control_action') {
      if (!text(flow.target?.window_title).trim() || flow.settings?.execution_mode === 'child_session' || flow.settings?.input_mode === 'cdp') {
        issues.push(issue('error', '控件操作必须明确 window_title 并使用非 CDP 本机会话', n.id));
      }
      const act = text(values.action).trim().toLowerCase();
      if (!isExpr(values.action) && !VALID_UI_CONTROL_ACTIONS.has(act)) {
        issues.push(issue('error', `控件操作 action="${values.action || ''}" 无效，仅支持 invoke / select_item / set_value / list_items`, n.id));
      }
      if (!text(values.automationId).trim() && !text(values.name).trim() && !text(values.controlType).trim() && !text(values.className).trim()) {
        issues.push(issue('error', '控件操作至少填写 automationId、name、controlType 或 className 之一', n.id));
      }
      if (!isExpr(values.action) && act === 'select_item' && !text(values.value).trim() && (values.index === '' || values.index === null || values.index === undefined)) {
        issues.push(issue('error', '控件操作 select_item 必须填写 value 或 index', n.id));
      }
      if (!isExpr(values.action) && act === 'set_value' && (values.value === undefined || values.value === null)) {
        issues.push(issue('error', '控件操作 set_value 必须填写 value', n.id));
      }
    }
    if (n.type === 'control.reactor' && values.captureMode && !isExpr(values.captureMode) &&
        values.captureMode !== 'inherit' && !VALID_CAPTURE_MODES.has(values.captureMode)) {
      issues.push(issue('error', '反应器 captureMode 无效，支持 inherit / ' + CAPTURE_MODES.join(' / '), n.id));
    }
    if (n.type === 'vision.multi_check' || n.type === 'control.reactor') {
      const field = n.type === 'vision.multi_check' ? 'checks' : 'rules';
      let checks = values[field];
      if (typeof checks === 'string' && !isExpr(checks)) {
        try { checks = JSON.parse(checks); } catch { issues.push(issue('error', field + ' 需要合法 JSON', n.id)); }
      }
      if (!isExpr(checks)) {
        const problems = inspectChecks(checks, { cdp: flow.settings?.input_mode === 'cdp', assetExists: opts.assetExists });
        for (const msg of problems) issues.push(issue('error', msg, n.id));
      }
    }
    if (n.type === 'vision.detect_onnx') {
      if (!isExpr(values.modelPath) && !text(values.modelPath).trim()) {
        issues.push(issue('error', 'ONNX AI 目标检测必须填写 modelPath（相对 data/ 或 data/user-data/ 的 .onnx 路径）', n.id));
      }
    }
    if (n.type === 'vision.read_number') {
      const md = Number(values.maxDelta || 0);
      const hasExp = values.expected !== undefined && values.expected !== null && String(values.expected).trim() !== '';
      if (Number.isFinite(md) && md > 0 && !hasExp) {
        issues.push(issue(
          'warn',
          `「${n.title || meta.title}」设置了 maxDelta=${md} 但未填写 expected 参考值，最大变动幅度过滤不会生效`,
          n.id,
        ));
      }
    }
    for (const p of meta.props) {
      const rawVal = values[p.id] !== undefined ? values[p.id] : p.default;
      if (p.type === 'code') {
        const syn = validateUserCode(String(rawVal || ''), 'async');
        if (!syn.ok) {
          issues.push(issue('error', `「${n.title || meta.title}」代码语法错误${syn.line ? ` (第 ${syn.line} 行)` : ''}：${syn.error}`, n.id));
        } else {
          lintMeoScript(String(rawVal || ''), `「${n.title || meta.title}」`, n.id, issues, flow);
        }
        continue;
      }
      if (isExpr(rawVal)) {
        try {
          compile(exprSource(rawVal));
          checkConfigRefs(rawVal, `「${n.title || meta.title}」的表达式`, n.id);
        } catch (e) {
          issues.push(issue('error', `「${n.title || meta.title}」的「${p.label}」表达式语法错误：${e.message}`, n.id));
        }
        continue;
      }
      if (typeof rawVal === 'string' && rawVal.includes('{')) {
        checkTemplateRefs(rawVal, `「${n.title || meta.title}」`, n.id);
      }
      if (p.type === 'asset') {
        const name = String(rawVal ?? '').trim();
        if (!name) issues.push(issue('warn', `「${meta.title}」未选择素材图片`, n.id));
        else if (!isAssetName(rawVal)) issues.push(issue('error', '素材名称无效，请用素材库原始文件名 ' + name, n.id));
        else if (opts.assetExists && !opts.assetExists(name)) {
          issues.push(issue('error', `素材图片不存在：${name}`, n.id));
        }
      }
      if (p.type === 'flow') {
        const fid = String(rawVal ?? '').trim();
        if (meta.type === 'control.subflow' && !fid) {
          issues.push(issue('error', '调用任务流节点未选择任务流', n.id));
        } else if (fid && opts.flowExists && !opts.flowExists(fid)) {
          issues.push(issue('error', `引用的任务流不存在：${fid}`, n.id));
        }
      }
      if (p.type === 'subflow_options' && rawVal && typeof rawVal === 'object') {
        for (const [k, v] of Object.entries(rawVal)) {
          if (isExpr(v)) {
            try {
              compile(exprSource(v));
              checkConfigRefs(v, `子流程参数「${k}」`, n.id);
            } catch (e) {
              issues.push(issue('error', `子流程参数「${k}」表达式语法错误：${e.message}`, n.id));
            }
          } else if (typeof v === 'string' && v.includes('{')) {
            checkTemplateRefs(v, `子流程参数「${k}」`, n.id);
          }
        }
      }
    }
    for (const pin of meta.dataInputs) {
      const inKey = `${n.id}\u0000${pin.id}`;
      if (inPorts.has(inKey)) continue;
      const rawVal = values[pin.id] !== undefined ? values[pin.id] : pin.default;
      if (isExpr(rawVal)) {
        try {
          compile(exprSource(rawVal));
          checkConfigRefs(rawVal, `「${n.title || meta.title}」的输入「${pin.label}」`, n.id);
        } catch (e) {
          issues.push(issue('error', `「${n.title || meta.title}」的输入「${pin.label}」表达式语法错误：${e.message}`, n.id));
        }
      } else if (typeof rawVal === 'string' && rawVal.includes('{')) {
        checkTemplateRefs(rawVal, `「${n.title || meta.title}」的输入「${pin.label}」`, n.id);
      }
    }
    if (meta.type === 'var.option') {
      const k = String(values.key ?? '').trim();
      if (!k) issues.push(issue('warn', '「读取运行策略」未指定策略项 key', n.id));
      else if (!optionKeys.has(k)) {
        if (paramKeys.has(k)) issues.push(issue('warn', `「读取运行策略」引用的「${k}」属于流程参数，建议改用「读取流程参数」节点`, n.id));
        else issues.push(issue('warn', `「读取运行策略」引用的策略项未定义：${k}`, n.id));
      }
    }
    if (meta.type === 'var.param') {
      const k = String(values.key ?? '').trim();
      if (!k) issues.push(issue('warn', '「读取流程参数」未指定参数 key', n.id));
      else if (!paramKeys.has(k)) {
        if (optionKeys.has(k)) issues.push(issue('warn', `「读取流程参数」引用的「${k}」属于运行策略，建议改用「读取运行策略」节点`, n.id));
        else issues.push(issue('warn', `「读取流程参数」引用的流程参数未定义：${k}`, n.id));
      }
    }
    if (meta.type === 'vision.wait_text' || (meta.type === 'vision.detect_state' && Number(values.timeout || 0) > 0)) {
      if (String(values.ocrProfile || '').trim().toLowerCase() === 'vlm') {
        issues.push(issue(
          'warn',
          `「${n.title || meta.title}」在轮询等待节点上配置了 ocrProfile="vlm"（延迟较高），建议改用 fast 或 accurate`,
          n.id,
        ));
      }
    }
    if (meta.type === 'control.loop') {
      const hasBody = edges.some((e) => e.source === n.id && e.sourceHandle === 'body');
      if (!hasBody) issues.push(issue('warn', '循环节点的「循环体」没有连接任何节点', n.id));
    }
    if (meta.execInput && meta.execOutputs.length) {
      if (!edges.some((e) => e.source === n.id)) {
        issues.push(issue('warn', `「${meta.title}」没有接出任何出口，执行会在此结束`, n.id));
      }
    }
  }

  validateTargetTitle();
  validateFlowSpec();

  const errors = issues.filter((i) => i.level === 'error');
  const warnings = issues.filter((i) => i.level === 'warn');
  return {
    ok: errors.length === 0,
    errors: errors.map((i) => i.message),
    warnings: warnings.map((i) => i.message),
    issues,
  };
}

module.exports = { validate, COMPATIBLE };
