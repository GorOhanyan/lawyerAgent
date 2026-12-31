import { Fragment, type ReactNode } from "react";
import { internalPath } from "@/lib/links";
import { linkClass } from "@/lib/utils";

/**
 * Inline: links `[text](/path)`, bold, italic and numeric claim footnotes. Plain React nodes, never raw HTML.
 * The text comes from a model that has read third-party documents, so only links inside the site are clickable; another
 * address is shown as text.
 */
function inline(text: string, key: string, maxClaim: number, links = true): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\[([^\]\n]+)\]\((\/[^)\s]*|https?:\/\/[^)\s]+)\)|\*\*(.+?)\*\*|\*(.+?)\*|\[C(\d+)\]|\[(\d+)\]/g;
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}-${i++}`;
    const path = m[2] === undefined ? null : internalPath(m[2]);
    if (m[1] !== undefined && !path) out.push(`${m[1]} (${m[2]})`);
    else if (m[1] !== undefined && path && /^\d{1,3}$/.test(m[1]) && path.startsWith("/cases/")) {
      // compact footnote of the chat answer: opens the decision at the quotation
      out.push(
        <sup key={k}>
          <a href={path} target="_blank" rel="noopener noreferrer" data-footnote={m[1]} title={`Источник ${m[1]}: открыть решение`} className="px-0.5 font-sans text-[11px] text-primary no-underline hover:underline">
            [{m[1]}]
          </a>
        </sup>,
      );
    } else if (m[1] !== undefined && path) {
      out.push(
        <a key={k} href={path} target="_blank" rel="noopener noreferrer" className={linkClass}>
          {m[1]}
        </a>,
      );
    } else if (m[3] !== undefined) out.push(<strong key={k}>{m[3]}</strong>);
    else if (m[4] !== undefined) out.push(<em key={k}>{m[4]}</em>);
    else {
      const n = Number(m[5] ?? m[6]);
      out.push(
        links && n >= 1 && n <= maxClaim ? (
          <sup key={k}>
            <a href={`#fn-${n}`} className="px-0.5 font-sans text-[11px] text-primary no-underline hover:underline" title={`Источник ${n}`}>
              [{n}]
            </a>
          </sup>
        ) : (
          m[0]
        ),
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Small Markdown subset used by the synthesis output: headings, quotes, lists, paragraphs. */
export function RichText({ text, claimCount }: { text: string; claimCount: number }) {
  const blocks = text.split(/\n{2,}/);
  return (
    <div className="space-y-4">
      {blocks.map((block, bi) => {
        const lines = block.split("\n").filter((l) => l.trim());
        if (lines.length === 0) return null;
        const key = `b${bi}`;
        const head = /^(#{1,4})\s+(.*)$/.exec(lines[0]!);
        if (head) {
          const level = head[1]!.length;
          const rest = lines.slice(1);
          const cls = level <= 2 ? "pt-4 text-[20px] font-bold leading-7" : "pt-2 text-[17px] font-bold leading-6";
          return (
            <Fragment key={key}>
              {level <= 2 ? <h3 id={head[2] === "Источники" ? "sources" : undefined} className={cls}>{inline(head[2]!, key, claimCount)}</h3> : <h4 className={cls}>{inline(head[2]!, key, claimCount)}</h4>}
              {rest.length > 0 && <RichText text={rest.join("\n")} claimCount={claimCount} />}
            </Fragment>
          );
        }
        if (lines.every((l) => l.startsWith(">"))) {
          return (
            <blockquote key={key} className="border-l-2 border-border-strong pl-4 text-secondary">
              {lines.map((l, li) => (
                <p key={li}>{inline(l.replace(/^>\s?/, ""), `${key}-${li}`, claimCount)}</p>
              ))}
            </blockquote>
          );
        }
        if (lines.every((l) => /^\s*([-*]|\d+\.)\s+/.test(l))) {
          const ordered = /^\s*\d+\./.test(lines[0]!);
          const items = lines.map((l, li) => {
            const content = l.replace(/^\s*([-*]|\d+\.)\s+/, "");
            const source = /^\[(\d+)\]/.exec(content);
            return <li key={li} id={source ? `fn-${source[1]}` : undefined} className="scroll-mt-20">{inline(content, `${key}-${li}`, claimCount, !source)}</li>;
          });
          return ordered ? (
            <ol key={key} className="list-decimal space-y-2 pl-6 marker:text-muted-foreground">{items}</ol>
          ) : (
            <ul key={key} className="list-disc space-y-2 pl-6 marker:text-muted-foreground">{items}</ul>
          );
        }
        return <p key={key}>{lines.map((l, li) => <Fragment key={li}>{li > 0 && <br />}{inline(l, `${key}-${li}`, claimCount)}</Fragment>)}</p>;
      })}
    </div>
  );
}
