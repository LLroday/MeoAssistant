import React from 'react';

export const KNOWLEDGE_CATEGORIES = [
  { id: 'controls', label: '键鼠操控', tone: 'blue' },
  { id: 'mechanics', label: '核心机制', tone: 'purple' },
  { id: 'ui_quirks', label: '界面与DPI', tone: 'cyan' },
  { id: 'timing', label: '加载节奏', tone: 'amber' },
  { id: 'pitfalls', label: '踩坑避雷', tone: 'red' },
  { id: 'workflow', label: '业务规律', tone: 'green' },
  { id: 'strategy', label: '策略规则', tone: 'indigo' },
];

export const KNOWLEDGE_CATEGORY_MAP = Object.fromEntries(
  KNOWLEDGE_CATEGORIES.map((c) => [c.id, c]),
);

export const KNOWLEDGE_VERIFICATIONS = [
  { id: 'verified_user', label: '用户确认', short: '用户确认', tone: 'ok' },
  { id: 'verified_probe', label: '实机实证', short: '实机实证', tone: 'ok' },
  { id: 'verified_doc', label: '官方文档', short: '官方文档', tone: 'ok' },
  { id: 'hypothesis', label: '待核实假设', short: '待核实', tone: 'warn' },
];

export const KNOWLEDGE_VERIFICATION_MAP = Object.fromEntries(
  KNOWLEDGE_VERIFICATIONS.map((v) => [v.id, v]),
);

export function isItemCorrupted(item) {
  const check = (text) => {
    const s = String(text || '').replace(/\s+/g, '');
    if (s.length < 12) return false;
    const q = (s.match(/\?/g) || []).length;
    const rep = (s.match(/\uFFFD/g) || []).length;
    return rep >= 3 || (q >= 8 && q / s.length >= 0.2) || /\?{5,}/.test(s);
  };
  return Boolean(item && (check(item.title) || check(item.detail)));
}

function renderInline(text, keyPrefix = 'in') {
  const str = String(text || '');
  const parts = [];
  // Safe inline tokenization: `code`, **bold**, *italic*
  const rx = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
  let last = 0;
  let m;
  let idx = 0;
  while ((m = rx.exec(str)) !== null) {
    if (m.index > last) parts.push(str.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parts.push(<code key={`${keyPrefix}_${idx}`} className="kn-md-code">{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parts.push(<strong key={`${keyPrefix}_${idx}`}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      parts.push(<em key={`${keyPrefix}_${idx}`}>{tok.slice(1, -1)}</em>);
    }
    last = m.index + tok.length;
    idx += 1;
  }
  if (last < str.length) parts.push(str.slice(last));
  return parts;
}

export function MarkdownView({ text, onOpenImage }) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) {
    return <div className="kn-md-empty">暂无正文内容，可在编辑区直接输入 Markdown 或粘贴截图。</div>;
  }

  const lines = raw.split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (line.trim().startsWith('```')) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      blocks.push(
        <pre key={`b_${blocks.length}`} className="kn-md-pre">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      blocks.push(<hr key={`b_${blocks.length}`} className="kn-md-hr" />);
      i += 1;
      continue;
    }

    // Headings
    const hm = line.match(/^(#{1,4})\s+(.+)$/);
    if (hm) {
      const level = hm[1].length;
      const Tag = level === 1 ? 'h3' : (level === 2 ? 'h4' : 'h5');
      blocks.push(
        <Tag key={`b_${blocks.length}`} className={`kn-md-h kn-md-h${level}`}>
          {renderInline(hm[2], `h_${blocks.length}`)}
        </Tag>,
      );
      i += 1;
      continue;
    }

    // Local image syntax ![caption](/media/...)
    const im = line.trim().match(/^!\[([^\]]*)\]\((\/(?:media|api)\/[^)\s]+)\)$/);
    if (im) {
      blocks.push(
        <figure key={`b_${blocks.length}`} className="kn-md-figure">
          <img
            src={im[2]}
            alt={im[1] || '附图'}
            onClick={() => onOpenImage?.({ url: im[2], caption: im[1] || '' })}
          />
          {im[1] && <figcaption>{im[1]}</figcaption>}
        </figure>,
      );
      i += 1;
      continue;
    }

    // Blockquote
    if (line.trim().startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={`b_${blocks.length}`} className="kn-md-quote">
          {qLines.map((ql, qi) => (
            <div key={qi}>{renderInline(ql, `q_${blocks.length}_${qi}`)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered or ordered list
    if (/^\s*(?:[-*•·]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items = [];
      while (i < lines.length && /^\s*(?:[-*•·]|\d+[.)])\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*(?:[-*•·]|\d+[.)])\s+/, ''));
        i += 1;
      }
      const ListTag = ordered ? 'ol' : 'ul';
      blocks.push(
        <ListTag key={`b_${blocks.length}`} className="kn-md-list">
          {items.map((it, li) => (
            <li key={li}>{renderInline(it, `li_${blocks.length}_${li}`)}</li>
          ))}
        </ListTag>,
      );
      continue;
    }

    // Paragraph (coalesce consecutive plain lines)
    const pLines = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !lines[i].trim().startsWith('```')
      && !lines[i].trim().startsWith('>')
      && !/^#{1,4}\s+/.test(lines[i])
      && !/^\s*(?:[-*•·]|\d+[.)])\s+/.test(lines[i])
      && !/^[-*_]{3,}\s*$/.test(lines[i].trim())
    ) {
      pLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`b_${blocks.length}`} className="kn-md-p">
        {pLines.map((pl, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 && <br />}
            {renderInline(pl, `p_${blocks.length}_${pi}`)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return <div className="kn-md-body">{blocks}</div>;
}
