import React, { useRef, useState } from 'react';
import {
  ArrowLeft, ArrowRight, Bot, Check, ClipboardCopy, Info, PlugZap, Search, X, ZoomIn,
} from 'lucide-react';
import { lessons, searchLessons } from './chapters.mjs';
import { installMessage, mcpConfigJson } from './mcp.mjs';
import mcp from './images/mcp.png';
import firstFlow from './images/first-flow.png';
import automation from './images/automation.png';
import logOptions from './images/log-options.png';
import practice from './images/practice.png';

const illustrations = {
  connect: [mcp, '设置里的 MCP 配置接入。示例路径仅供辨认，请复制本机配置。'],
  'first-flow': [firstFlow, '选中入门练习，在运行台点本机运行，再到底部核对日志。'],
  practice: [practice, '第 0 帧只有 35% 的亮条。用下方两个阈值测试它会不会被错误触发。'],
  automation: [automation, '表格预览示例。id 唯一标识一行，item 对应流程参数。'],
  'log-options': [logOptions, '编号日志卡片。次数在运行策略里，日志前缀在流程参数里。'],
};

function Illustration({ image }) {
  const dialog = useRef(null);
  const [src, caption] = image;
  return (
    <figure className="tutorial-figure">
      <button type="button" aria-label="放大示例图" onClick={() => dialog.current.showModal()}>
        <img src={src} alt={caption} /><ZoomIn size={18} />
      </button>
      <figcaption>{caption}</figcaption>
      <dialog ref={dialog} aria-label="示例图" onKeyDown={e => {
        if (e.key === 'Escape') e.stopPropagation();
      }}>
        <div className="row justify-between gap-8">
          {caption}
          <button className="icon-btn" type="button" aria-label="关闭大图" onClick={() => dialog.current.close()}><X size={16} /></button>
        </div>
        <img src={src} alt={caption} />
      </dialog>
    </figure>
  );
}

function CopyBlock({ text, label, title, code = false, toast }) {
  const [copied, setCopied] = useState(false);
  const preview = useRef(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast?.('已复制到剪贴板', 'success');
    } catch {
      setCopied(false);
      preview.current.open = true;
      const range = document.createRange();
      range.selectNodeContents(preview.current.querySelector('pre'));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      toast?.('未能写入剪贴板，已选中文字，请按 Ctrl + C 复制。', 'warn');
    }
  };
  return (
    <div className="tutorial-copy">
      <div className="row justify-between gap-8">
        <b>{title}</b>
        <button type="button" className="btn primary small" onClick={copy}>
          {copied ? <Check size={14} /> : <ClipboardCopy size={14} />}{label}
        </button>
      </div>
      <details ref={preview} open={code || undefined}>
        <summary>{code ? 'MeoScript 示例' : '查看将要复制的内容'}</summary>
        <pre className={code ? 'mono' : ''}>{text}</pre>
      </details>
    </div>
  );
}

function Lesson({ article, health, onOpenMcpSettings, toast }) {
  const json = mcpConfigJson(health?.mcp_config);
  const prompt = article.prompt && (
    <CopyBlock title="发给 Agent" label="复制请求" text={article.prompt} toast={toast} />
  );
  return (
    <article className="tutorial-article" tabIndex={0} aria-label={article.title}>
      <header>
        <span>{article.category}　/　{article.number}</span>
        <h2>{article.title}</h2>
        <p>{article.summary}</p>
      </header>
      <ol>
        {article.steps.map(step => (
          <li key={step.title}>
            <h3>{step.title}</h3>
            <p>{step.text}</p>
            {step.action === 'install' && (json ? (
              <CopyBlock title="安装要求 + 本机 JSON" label="复制安装请求和配置" text={installMessage(json)} toast={toast} />
            ) : <p role="alert">尚未读取到完整的本机配置。请确认服务已启动，再到设置中自检。</p>)}
            {step.action === 'settings' && (
              <button className="btn small" type="button" onClick={onOpenMcpSettings}>
                <PlugZap size={14} /> 打开 MCP 配置接入
              </button>
            )}
            {step.action === 'prompt' && prompt}
          </li>
        ))}
      </ol>
      {!article.steps.some(step => step.action === 'prompt') && prompt}
      {article.code && <CopyBlock code title="核对脚本" label="复制代码" text={article.code} toast={toast} />}
      {illustrations[article.id] && <Illustration image={illustrations[article.id]} />}
      {article.tip && <div className="tutorial-note"><Info size={16} />{article.tip}</div>}
    </article>
  );
}

export default function Tutorials({ chapterId, onChapter, ...props }) {
  const [selected, setSelected] = useState({});
  const [search, setSearch] = useState(null);
  const query = search?.chapter === chapterId ? search.query : '';
  const current = lessons.find(a => a.id === selected[chapterId]) || lessons.find(a => a.chapter === chapterId);
  const index = lessons.indexOf(current);
  const searching = Boolean(query.trim());
  const list = searching ? searchLessons(query) : lessons.filter(a => a.chapter === chapterId);
  const select = article => {
    setSearch(null);
    setSelected(prev => ({ ...prev, [article.chapter]: article.id }));
    onChapter(article.chapter);
  };
  const next = lessons[index + 1];
  return (
    <div className="tutorial-layout">
      <aside>
        <label className="side-search">
          <Search size={14} className="muted-icon" />
          <input value={query} onChange={e => setSearch({ chapter: chapterId, query: e.target.value })} placeholder="搜索全部教程" aria-label="搜索全部教程" />
          {query && <button type="button" className="icon-btn tiny" aria-label="清空搜索" onClick={() => setSearch(null)}><X size={13} /></button>}
        </label>
        <div className="tutorial-label">{searching ? '搜索结果' : current.category} · {list.length}</div>
        <nav aria-label="教程目录" key={searching ? 'search' : chapterId}>
          {!list.length && <p>没有匹配的教程。试试“日志”“表格”或“OCR”。</p>}
          {list.map(a => (
            <button key={a.id} type="button" aria-current={current === a ? 'page' : undefined} onClick={() => select(a)}>
              <span>{searching ? a.category : a.number}</span>{a.title}
            </button>
          ))}
        </nav>
      </aside>
      <div className="tutorial-reader">
        <Lesson key={current.id} article={current} {...props} />
        <footer>
          <button type="button" className="btn small ghost" disabled={!index} onClick={() => select(lessons[index - 1])}>
            <ArrowLeft size={14} /> 上一篇
          </button>
          {next ? (
            <button type="button" className="btn small" onClick={() => select(next)}>
              {next.chapter !== chapterId ? next.category : '下一篇'} · {next.title} <ArrowRight size={14} />
            </button>
          ) : (
            <button type="button" className="btn small" onClick={() => select(lessons[0])}><Bot size={14} /> 回到快速上手</button>
          )}
        </footer>
      </div>
    </div>
  );
}
