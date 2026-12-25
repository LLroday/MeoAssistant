'use strict';

const { NodeError, isStopError, Result, ok } = require('../primitives');
const { num, integer, boolean, text, parseRegion, safeName, extractJson } = require('../../shared/util');
const { findText: matchText, extractNumber } = require('../ocr');
const {
  regionOf, regionToStr, fmtImageResult, coordsOf,
  focusIfNeeded, requireAsset, captureOrThrow, tryCapture, ocrCapture, evalVerify,
} = require('./common');

const { toLogicalPoint } = require('../coord-space');

const HANDLERS = {};

/* ───────────────────────── AI 智能 ───────────────────────── */

const SYSTEM_JUDGE = (
  '你是游戏自动化流程的视觉审查员。你会收到游戏窗口截图（或画面文字）和用户给出的审查要求。'
  + '请只基于画面信息做判断，不要臆测。只输出一个 JSON 对象，格式：'
  + '{"pass": true 或 false, "reason": "简短中文理由"}。不要输出其它内容。'
);

const SYSTEM_AGENT = [
  '你是游戏自动化执行器，需要根据目标操作游戏窗口。',
  '每一步你会看到当前截图。你只能输出一个 JSON 动作，不要输出多余文字。可用动作：',
  '{"action":"click","x":100,"y":200,"button":"left"}',
  '{"action":"key","key":"space"}',
  '{"action":"combo","combo":"ctrl+a"}',
  '{"action":"type","text":"你好"}',
  '{"action":"wait","seconds":1}',
  '{"action":"scroll","amount":-3}',
  '{"action":"done","success":true,"summary":"完成了什么"}',
  'x、y 是相对游戏窗口客户区左上角的像素坐标。谨慎操作，避免关闭游戏或进行不可逆设置。',
  '如果目标已完成或无法继续，使用 done 结束。',
].join('\n');

function parseJudgeOutcome(rawText) {
  const data = extractJson(rawText) || {};
  let passed = null;
  if (data.pass !== undefined) passed = boolean(data.pass);
  else if (data.passed !== undefined) passed = boolean(data.passed);
  else {
    const low = String(rawText || '').toLowerCase();
    if (['不通过', '异常', 'fail', 'false'].some((w) => low.includes(w))) passed = false;
    else if (['通过', '正常', 'pass', 'true'].some((w) => low.includes(w))) passed = true;
    else passed = false;
  }
  const reason = text(data.reason || rawText || '').slice(0, 300) || (passed ? 'AI 判定通过' : 'AI 判定不通过');
  return { passed, reason };
}

HANDLERS['ai.judge'] = async (ctx, node, p, inputs) => {
  const prompt = ctx.render(text(p.prompt));
  const extra = text(inputs.context);
  const providerId = text(p.providerId).trim();
  if (ctx.dryRun) return new Result('pass', { reason: 'dry-run 模拟通过', passed: true, raw: '' });
  if (!ctx.hasAi(providerId)) {
    throw new NodeError('尚未配置 AI 模型，请到设置中填写 API 地址和 Key');
  }
  let cap = null;
  const content = [{ type: 'text', text: `${prompt}${extra ? `\n补充信息：${extra}` : ''}` }];
  if (boolean(p.attachScreenshot, true)) {
    cap = captureOrThrow(ctx, await ctx.capture());
    const encoded = await ctx.host.encodeCapture(cap.captureId, '', 1200, 'jpeg', 78);
    if (encoded && encoded.data) {
      content.push({ type: 'image', mime: 'image/jpeg', data: encoded.data });
    }
  }
  let resp = await ctx.llm(
    [
      { role: 'system', content: SYSTEM_JUDGE },
      { role: 'user', content },
    ],
    { providerId, temperature: 0.1, maxTokens: 500 },
  );
  if (resp.error && cap && content.some((b) => b.type === 'image')) {
    let screenText = '';
    try {
      const lines = await ocrCapture(ctx, cap, '');
      screenText = lines.map((ln) => ln.text).join('\n').slice(0, 6000);
    } catch (e) { if (isStopError(e)) throw e; screenText = ''; }
    const fallbackPrompt = [
      '下面是游戏画面的本地 OCR 文字，请只基于文字判断是否符合审查要求。',
      `审查要求：${prompt}`,
      extra ? `补充信息：${extra}` : '',
      `画面文字：\n${screenText || '（未识别到文字）'}`,
    ].filter(Boolean).join('\n');
    resp = await ctx.llm(
      [
        { role: 'system', content: SYSTEM_JUDGE },
        { role: 'user', content: fallbackPrompt },
      ],
      { providerId, temperature: 0.1, maxTokens: 500 },
    );
  }
  if (resp.error) throw new NodeError(`AI 调用失败: ${resp.error}`);
  const raw = String(resp.text || '');
  const { passed, reason } = parseJudgeOutcome(raw);
  ctx.log(`AI 审查：${passed ? '通过' : '不通过'} — ${reason}`, 'info', node.id);
  return new Result(passed ? 'pass' : 'fail', {
    reason, passed, raw: raw.slice(0, 2000),
  });
};

HANDLERS['ai.ask'] = async (ctx, node, p, inputs) => {
  if (ctx.dryRun) return new Result(null, { text: '', error: 'dry-run' });
  const providerId = text(p.providerId).trim();
  if (!ctx.hasAi(providerId)) {
    return new Result(null, { text: '', error: '尚未配置 AI 模型' });
  }
  const prompt = ctx.render(text(p.prompt));
  const extra = text(inputs.context);
  const content = [{ type: 'text', text: `${prompt}${extra ? `\n上下文：${extra}` : ''}` }];
  if (boolean(p.attachScreenshot, false)) {
    try {
      const cap = captureOrThrow(ctx, await ctx.capture());
      const encoded = await ctx.host.encodeCapture(cap.captureId, '', 1200, 'jpeg', 78);
      if (encoded && encoded.data) {
        content.push({ type: 'image', mime: 'image/jpeg', data: encoded.data });
      }
    } catch (e) {
      if (isStopError(e)) throw e;
      content[0].text += `\n（截图失败：${e.message}）`;
    }
  }
  const messages = [];
  if (text(p.system).trim()) {
    messages.push({ role: 'system', content: text(p.system).trim() });
  }
  messages.push({ role: 'user', content });
  const resp = await ctx.llm(messages, { providerId, temperature: 0.2, maxTokens: 900 });
  return new Result(null, { text: String(resp.text || ''), error: String(resp.error || '') });
};

HANDLERS['ai.execute'] = async (ctx, node, p, inputs) => {
  const goal = ctx.render(text(inputs.goal || p.goal));
  const providerId = text(p.providerId).trim();
  const maxSteps = Math.max(1, Math.min(20, integer(p.maxSteps, 5)));
  const interval = Math.max(0.2, num(p.interval, 0.8));
  if (!goal) throw new NodeError('请填写 AI 操作目标');
  if (ctx.dryRun) return ok('success', { summary: 'dry-run 模拟成功', steps: 0, history: [] });
  if (!ctx.hasAi(providerId)) {
    throw new NodeError('尚未配置 AI 模型，请到设置中填写 API 地址和 Key');
  }
  const token = ctx.activeStepCancel;
  const check = () => ctx.checkStop(token);
  check();
  if (boolean(p.focus, true) && !(await ctx.focusTarget())) throw new NodeError('AI 操作无法聚焦目标窗口');
  const history = [];
  for (let step = 1; step <= maxSteps; step += 1) {
    check();
    const cap = captureOrThrow(ctx, await ctx.capture(true));
    check();
    const encoded = await ctx.host.encodeCapture(cap.captureId, '', 1200, 'jpeg', 78);
    check();
    const historyText = history.length
      ? history.map((h, i) => `${i + 1}. ${JSON.stringify(h)}`).join('\n')
      : '（无）';
    const prompt = [
      `目标：${goal}`,
      `已执行动作：\n${historyText}`,
      `这是第 ${step}/${maxSteps} 步。窗口尺寸：${cap.width}x${cap.height}。请根据截图给出下一步动作 JSON。`,
    ].join('\n');
    const messages = [
      { role: 'system', content: SYSTEM_AGENT },
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          ...(encoded && encoded.data ? [{ type: 'image', mime: 'image/jpeg', data: encoded.data }] : []),
        ],
      },
    ];
    const resp = await ctx.llm(messages, { providerId, temperature: 0.1, maxTokens: 500 });
    check();
    if (resp.error) {
      return ok('failed', { summary: `AI 调用失败: ${resp.error}`, steps: step, history });
    }
    let action = extractJson(resp.text || '') || {};
    if (!action.action) {
      check();
      const retry = await ctx.llm(
        [
          ...messages,
          { role: 'assistant', content: String(resp.text || '') },
          { role: 'user', content: '格式错误。只输出一个合法 JSON 动作对象。' },
        ],
        { providerId, temperature: 0.0, maxTokens: 300 },
      );
      check();
      if (retry.error) return ok('failed', { summary: retry.error, steps: step, history });
      action = extractJson(retry.text || '') || {};
    }
    const act = text(action.action).toLowerCase();
    if (!act) {
      return ok('failed', { summary: 'AI 没有返回有效动作', steps: step, history });
    }
    history.push(action);
    ctx.log(`AI 操作[${step}]: ${JSON.stringify(action)}`, 'info', node.id);
    if (act === 'done') {
      const success = boolean(action.success, true);
      return ok(success ? 'success' : 'failed', {
        summary: text(action.summary, 'AI 结束操作'),
        steps: step,
        history,
      });
    }
    try {
      check();
      if (act === 'click') {
        if (action.x === undefined || action.x === null || action.y === undefined || action.y === null) {
          throw new NodeError('click 动作缺少 x/y');
        }
        const scaleX = encoded && encoded.width ? cap.width / encoded.width : 1;
        const scaleY = encoded && encoded.height ? cap.height / encoded.height : 1;
        const x = Number(action.x) * scaleX, y = Number(action.y) * scaleY;
        if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= cap.width || y >= cap.height) {
          throw new NodeError('AI 点击坐标超出截图范围');
        }
        const pt = toLogicalPoint(x, y, ctx.getCoordScale(cap));
        await ctx.dispatchClick(pt.x, pt.y, { button: text(action.button, 'left'), hold: 0.04, jitterPx: 0 });
      } else if (act === 'key') {
        const k = text(action.key).trim();
        if (!k) throw new NodeError('key 动作缺少按键');
        await ctx.dispatchKey(k, 'tap', 0.04, 1);
      } else if (act === 'combo') {
        const combo = text(action.combo).trim();
        if (!combo) throw new NodeError('combo 动作缺少组合键');
        await ctx.dispatchCombo(combo, 0.04);
      } else if (act === 'type') {
        await ctx.dispatchText(text(action.text), 0.02);
      } else if (act === 'wait') {
        await ctx.sleep(Math.max(0.1, Math.min(30, num(action.seconds, 1))));
      } else if (act === 'scroll') {
        await ctx.dispatchScroll(integer(action.amount, 0), false);
      } else {
        throw new NodeError(`未知 AI 动作: ${act}`);
      }
    } catch (e) {
      if (isStopError(e)) throw e;
      check();
      ctx.log(`执行 AI 动作失败: ${e.message}`, 'warn', node.id);
      return ok('failed', { summary: e.message, steps: step, history });
    }
    await ctx.sleep(interval);
  }
  return ok('failed', { summary: `达到最大步数 ${maxSteps} 仍未完成`, steps: maxSteps, history });
};

HANDLERS['ai.request_review'] = async (ctx, node, p) => {
  const reason = ctx.render(text(p.reason, '节点请求 AI 审查'));
  const timeout = Math.max(15, num(p.timeout, 180));
  if (ctx.dryRun) {
    return ok('continue', { diagnosis: 'dry-run 模拟审查通过', decision: 'continue', review_id: '' });
  }
  if (!ctx.host.requestReview) {
    return ok('failed', { diagnosis: '当前运行环境未启用 AI 监督服务', decision: '', review_id: '' });
  }
  try {
    const res = await ctx.host.requestReview({ reason, timeout, node_id: node.id });
    if (!res || res.ok === false || res.status === 'error') {
      return ok('failed', {
        diagnosis: text(res?.error || res?.diagnosis || 'AI 审查失败'),
        decision: '',
        review_id: text(res?.id || ''),
      });
    }
    const decision = text(res.decision, 'continue').toLowerCase();
    let port = 'continue';
    if (decision === 'retry') port = 'retry';
    else if (decision === 'stop' || decision === 'pause' || decision === 'restart') port = 'abort';
    return ok(port, {
      diagnosis: text(res.diagnosis || ''),
      decision,
      review_id: text(res.id || ''),
    });
  } catch (e) {
    if (isStopError(e)) throw e;
    ctx.log(`AI 审查异常：${e.message}`, 'warn', node.id);
    return ok('failed', { diagnosis: e.message, decision: '', review_id: '' });
  }
};

module.exports = HANDLERS;
