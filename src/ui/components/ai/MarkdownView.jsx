import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';

function CodeFence({ lang = '', code = '' }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* ignore */ }
  };
  return (
    <div className="ag-md-codewrap">
      <div className="ag-md-codehead">
        <span>{lang || 'text'}</span>
        <button type="button" className="ag-md-copy" onClick={copy}>
          {copied ? <><Check size={11} /> 已复制</> : <><Copy size={11} /> 复制</>}
        </button>
      </div>
      <pre className="ag-md-pre"><code>{code}</code></pre>
    </div>
  );
}

function renderInline(text, keyPrefix = '') {
  const parts = [];
  const str = String(text || '');
  // Match inline code, bold, italic
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let last = 0;
  let m;
  let idx = 0;
  while ((m = re.exec(str)) !== null) {
    if (m.index > last) parts.push(str.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parts.push(<code key={`${keyPrefix}c${idx}`} className="ag-md-inline-code">{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parts.push(<strong key={`${keyPrefix}b${idx}`}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      parts.push(<em key={`${keyPrefix}i${idx}`}>{tok.slice(1, -1)}</em>);
    }
    last = m.index + tok.length;
    idx += 1;
  }
  if (last < str.length) parts.push(str.slice(last));
  return parts;
}

export default function MarkdownView({ content = '' }) {
  const raw = String(content || '');
  if (!raw.trim()) return null;

  // Split into fenced code blocks and normal markdown segments
  const blocks = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g;
  let last = 0;
  let fm;
  while ((fm = fenceRe.exec(raw)) !== null) {
    if (fm.index > last) blocks.push({ type: 'md', text: raw.slice(last, fm.index) });
    blocks.push({ type: 'code', lang: fm[1] || '', code: fm[2].replace(/\r?\n$/, '') });
    last = fm.index + fm[0].length;
  }
  if (last < raw.length) blocks.push({ type: 'md', text: raw.slice(last) });

  return (
    <div className="ag-md">
      {blocks.map((blk, bi) => {
        if (blk.type === 'code') {
          return <CodeFence key={`f${bi}`} lang={blk.lang} code={blk.code} />;
        }
        const lines = blk.text.split(/\r?\n/);
        const els = [];
        let listItems = [];
        let listType = '';

        const flushList = (keySuffix) => {
          if (!listItems.length) return;
          if (listType === 'ol') {
            els.push(<ol key={`ol${bi}_${keySuffix}`} className="ag-md-list">{listItems}</ol>);
          } else {
            els.push(<ul key={`ul${bi}_${keySuffix}`} className="ag-md-list">{listItems}</ul>);
          }
          listItems = [];
          listType = '';
        };

        lines.forEach((line, li) => {
          const trimmed = line.trim();
          if (!trimmed) {
            flushList(li);
            return;
          }
          const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
          if (hMatch) {
            flushList(li);
            const lvl = hMatch[1].length;
            els.push(<div key={`h${bi}_${li}`} className={`ag-md-h ag-md-h${lvl}`}>{renderInline(hMatch[2], `h${bi}_${li}_`)}</div>);
            return;
          }
          if (trimmed.startsWith('> ')) {
            flushList(li);
            els.push(<blockquote key={`q${bi}_${li}`} className="ag-md-quote">{renderInline(trimmed.slice(2), `q${bi}_${li}_`)}</blockquote>);
            return;
          }
          const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
          if (ulMatch) {
            if (listType && listType !== 'ul') flushList(li);
            listType = 'ul';
            listItems.push(<li key={`li${bi}_${li}`}>{renderInline(ulMatch[1], `li${bi}_${li}_`)}</li>);
            return;
          }
          const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
          if (olMatch) {
            if (listType && listType !== 'ol') flushList(li);
            listType = 'ol';
            listItems.push(<li key={`oli${bi}_${li}`}>{renderInline(olMatch[1], `oli${bi}_${li}_`)}</li>);
            return;
          }
          flushList(li);
          els.push(<p key={`p${bi}_${li}`} className="ag-md-p">{renderInline(line, `p${bi}_${li}_`)}</p>);
        });
        flushList('end');
        return <React.Fragment key={`m${bi}`}>{els}</React.Fragment>;
      })}
    </div>
  );
}
