// A tiny Markdown renderer for the legal pages (#460): headings, paragraphs,
// "- " lists, "> " notes, pipe tables, **bold**, `code` and [links](href).
// It builds React elements, never HTML strings, and only from the repo's own
// docs/legal files.
import { Fragment, type ReactNode } from 'react';

type Block =
  | { kind: 'h'; level: 1 | 2 | 3; text: string }
  | { kind: 'p'; text: string }
  | { kind: 'note'; text: string }
  | { kind: 'ul'; items: string[] }
  | { kind: 'table'; head: string[]; rows: string[][] };

const cells = (line: string) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());

export function parseBlocks(md: string): Block[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const h = /^(#{1,3}) (.*)$/.exec(line);
    if (h) { out.push({ kind: 'h', level: h[1].length as 1 | 2 | 3, text: h[2] }); i++; continue; }
    if (line.startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].startsWith('|')) { rows.push(cells(lines[i])); i++; }
      const body = rows.slice(1).filter(r => !r.every(c => /^:?-+:?$/.test(c)));
      out.push({ kind: 'table', head: rows[0], rows: body });
      continue;
    }
    if (line.startsWith('- ')) {
      const items: string[] = [];
      while (i < lines.length && (lines[i].startsWith('- ') || /^ {2,}\S/.test(lines[i]))) {
        if (lines[i].startsWith('- ')) items.push(lines[i].slice(2));
        else items[items.length - 1] += ' ' + lines[i].trim();
        i++;
      }
      out.push({ kind: 'ul', items });
      continue;
    }
    if (line.startsWith('> ')) {
      const parts: string[] = [];
      while (i < lines.length && lines[i].startsWith('>')) { parts.push(lines[i].replace(/^> ?/, '')); i++; }
      out.push({ kind: 'note', text: parts.join(' ') });
      continue;
    }
    const parts: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,3} |\||- |> )/.test(lines[i])) { parts.push(lines[i].trim()); i++; }
    out.push({ kind: 'p', text: parts.join(' ') });
  }
  return out;
}

/** Inline **bold**, `code` and [text](href). Links stay on this site unless https. */
export function inline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const key = nodes.length;
    if (m[1] !== undefined) nodes.push(<strong key={key} className="font-semibold text-ink">{m[1]}</strong>);
    else if (m[2] !== undefined) nodes.push(<code key={key} className="font-mono text-[0.9em]">{m[2]}</code>);
    else {
      const href = m[4];
      const safe = href.startsWith('/') || href.startsWith('https://') || href.startsWith('mailto:');
      nodes.push(safe
        ? <a key={key} href={href} className="text-brand underline underline-offset-2">{m[3]}</a>
        : <Fragment key={key}>{m[3]}</Fragment>);
    }
    last = re.lastIndex;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function Markdown({ source }: { source: string }) {
  return (
    <>
      {parseBlocks(source).map((b, i) => {
        switch (b.kind) {
          case 'h':
            return b.level === 1
              ? <h1 key={i} className="text-2xl font-semibold tracking-tight text-ink">{inline(b.text)}</h1>
              : b.level === 2
              ? <h2 key={i} className="mt-8 text-lg font-semibold text-ink">{inline(b.text)}</h2>
              : <h3 key={i} className="mt-5 font-semibold text-ink">{inline(b.text)}</h3>;
          case 'p':
            return <p key={i} className="mt-3">{inline(b.text)}</p>;
          case 'note':
            return <div key={i} role="note" className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-900">{inline(b.text)}</div>;
          case 'ul':
            return <ul key={i} className="mt-3 list-disc space-y-1.5 pl-5">{b.items.map((it, j) => <li key={j}>{inline(it)}</li>)}</ul>;
          case 'table':
            return (
              <div key={i} className="mt-4 overflow-x-auto">
                <table className="w-full border-collapse text-left text-[14px]">
                  <thead><tr>{b.head.map((c, j) => <th key={j} className="border-b border-line py-2 pr-3 font-semibold text-ink">{inline(c)}</th>)}</tr></thead>
                  <tbody>{b.rows.map((r, j) => (
                    <tr key={j}>{r.map((c, k) => <td key={k} className="border-b border-line py-2 pr-3 align-top">{inline(c)}</td>)}</tr>
                  ))}</tbody>
                </table>
              </div>
            );
        }
      })}
    </>
  );
}
