import type { ReactNode } from 'react';

/**
 * Markdown for chat messages, close to how Claude Code prints it in a terminal: headings, bullet and numbered
 * lists, block quotes, rules, code fences, GFM tables (drawn with box borders), and bold / italic / code / links.
 * Everything is built as React nodes, never raw HTML. Only http(s) links are made clickable.
 */

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*|__[^_\n]+?__)|(~~[^~\n]+?~~)|(\*[^*\s][^*\n]*?\*|(?<![A-Za-z0-9])_[^_\s][^_\n]*?_(?![A-Za-z0-9]))|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(https?:\/\/[^\s<>)]+[^\s<>).,;:!?])/g;

function inline(text: string, key = 'i'): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0, n = 0;
  for (const m of text.matchAll(INLINE)) {
    const i = m.index ?? 0;
    if (i > last) out.push(text.slice(last, i));
    const s = m[0], k = `${key}${n++}`;
    if (m[1]) out.push(<code key={k}>{s.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k}>{inline(s.slice(2, -2), k)}</strong>);
    else if (m[3]) out.push(<del key={k}>{inline(s.slice(2, -2), k)}</del>);
    else if (m[4]) out.push(<em key={k}>{inline(s.slice(1, -1), k)}</em>);
    else if (m[5]) {
      const [, label, url] = /^\[([^\]]+)\]\((.+)\)$/.exec(s) ?? [];
      out.push(<a key={k} href={url} target="_blank" rel="noopener noreferrer">{label}</a>);
    } else out.push(<a key={k} href={s} target="_blank" rel="noopener noreferrer">{s}</a>);
    last = i + s.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Text with single newlines kept as line breaks (the terminal keeps them too). */
function lines(text: string, key: string): ReactNode[] {
  return text.split('\n').flatMap((l, i) => (i ? [<br key={`${key}b${i}`} />, ...inline(l, `${key}${i}`)] : inline(l, `${key}${i}`)));
}

const FENCE = /^\s*```\s*([\w+-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

function cells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith('|')) r = r.slice(1);
  if (r.endsWith('|') && !r.endsWith('\\|')) r = r.slice(0, -1);
  return r.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function aligns(sep: string): ('left' | 'center' | 'right')[] {
  return cells(sep).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : 'left'));
}

type Block =
  | { t: 'code'; lang: string; body: string }
  | { t: 'h'; level: number; text: string }
  | { t: 'hr' }
  | { t: 'quote'; text: string }
  | { t: 'list'; items: { depth: number; marker: string; text: string }[] }
  | { t: 'table'; head: string[]; al: ('left' | 'center' | 'right')[]; rows: string[][] }
  | { t: 'p'; text: string };

function parse(src: string): Block[] {
  const ls = src.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;
  const startsBlock = (l: string, next?: string) =>
    FENCE.test(l) || HEADING.test(l) || RULE.test(l) || /^\s*>/.test(l) || LIST.test(l) || (l.includes('|') && next !== undefined && TABLE_SEP.test(next));
  while (i < ls.length) {
    const l = ls[i];
    if (!l.trim()) { i++; continue; }
    const f = FENCE.exec(l);
    if (f) {
      const body: string[] = [];
      i++;
      while (i < ls.length && !/^\s*```\s*$/.test(ls[i])) body.push(ls[i++]);
      i++; // closing fence (may be missing while a message is still streaming)
      out.push({ t: 'code', lang: f[1], body: body.join('\n') });
      continue;
    }
    const h = HEADING.exec(l);
    if (h) { out.push({ t: 'h', level: h[1].length, text: h[2] }); i++; continue; }
    if (RULE.test(l)) { out.push({ t: 'hr' }); i++; continue; }
    if (l.includes('|') && i + 1 < ls.length && TABLE_SEP.test(ls[i + 1])) {
      const head = cells(l), al = aligns(ls[i + 1]), rows: string[][] = [];
      i += 2;
      while (i < ls.length && ls[i].trim() && ls[i].includes('|')) rows.push(cells(ls[i++]));
      out.push({ t: 'table', head, al, rows });
      continue;
    }
    if (/^\s*>/.test(l)) {
      const q: string[] = [];
      while (i < ls.length && /^\s*>/.test(ls[i])) q.push(ls[i++].replace(/^\s*>\s?/, ''));
      out.push({ t: 'quote', text: q.join('\n') });
      continue;
    }
    if (LIST.test(l)) {
      const items: { depth: number; marker: string; text: string }[] = [];
      while (i < ls.length) {
        const m = LIST.exec(ls[i]);
        if (m) { items.push({ depth: Math.min(3, Math.floor(m[1].replace(/\t/g, '    ').length / 2)), marker: /\d/.test(m[2]) ? m[2] : '•', text: m[3] }); i++; }
        else if (ls[i].trim() && /^\s{2,}\S/.test(ls[i]) && items.length && !startsBlock(ls[i])) { items[items.length - 1].text += '\n' + ls[i].trim(); i++; }
        else break;
      }
      out.push({ t: 'list', items });
      continue;
    }
    const p: string[] = [l];
    i++;
    while (i < ls.length && ls[i].trim() && !startsBlock(ls[i], ls[i + 1])) p.push(ls[i++]);
    out.push({ t: 'p', text: p.join('\n') });
  }
  return out;
}

export function Markdown({ text }: { text: string }) {
  return (
    <>
      {parse(text).map((b, i) => {
        const k = `b${i}`;
        switch (b.t) {
          case 'code':
            return <pre key={k} data-lang={b.lang || undefined}><code>{b.body}</code></pre>;
          case 'h':
            return <div key={k} className={`md-h md-h${Math.min(b.level, 3)}`}>{inline(b.text, k)}</div>;
          case 'hr':
            return <hr key={k} className="md-hr" />;
          case 'quote':
            return <blockquote key={k} className="md-quote">{lines(b.text, k)}</blockquote>;
          case 'list':
            return (
              <div key={k} className="md-list">
                {b.items.map((it, j) => (
                  <div key={j} className="md-li" style={{ paddingLeft: `${it.depth * 18}px` }}>
                    <span className="md-mark">{it.marker}</span><span>{lines(it.text, `${k}-${j}`)}</span>
                  </div>
                ))}
              </div>
            );
          case 'table':
            return (
              <div key={k} className="md-table-wrap">
                <table className="md-table">
                  <thead><tr>{b.head.map((c, j) => <th key={j} style={{ textAlign: b.al[j] }}>{inline(c, `${k}h${j}`)}</th>)}</tr></thead>
                  <tbody>
                    {b.rows.map((r, j) => (
                      <tr key={j}>{b.head.map((_, c) => <td key={c} style={{ textAlign: b.al[c] }}>{inline(r[c] ?? '', `${k}r${j}c${c}`)}</td>)}</tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          default:
            return <p key={k}>{lines(b.text, k)}</p>;
        }
      })}
    </>
  );
}

