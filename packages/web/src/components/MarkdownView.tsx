import type { ReactNode } from "react";
import { parseMarkdownBlocks } from "../utils/markdown.ts";

interface MarkdownViewProps {
  content: string;
  className?: string;
}

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:")
  );
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Order matters: code span, link, bold, italic, strikethrough, @mention
  const tokenRe =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)|(~~([^~\n]+)~~)|((?:^|(?<=[\s(]))@[a-zA-Z0-9._:-]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const key = `${keyPrefix}-${idx++}`;
    if (match[1]) {
      nodes.push(
        <code key={key} className="md-inline-code">
          {match[1].slice(1, -1)}
        </code>,
      );
    } else if (match[2] && match[3] && match[4]) {
      const href = match[4];
      if (isSafeUrl(href)) {
        nodes.push(
          <a
            key={key}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            {match[3]}
          </a>,
        );
      } else {
        nodes.push(match[3]);
      }
    } else if (match[5] && match[6]) {
      nodes.push(<strong key={key}>{match[6]}</strong>);
    } else if (match[7] && match[8]) {
      nodes.push(<em key={key}>{match[8]}</em>);
    } else if (match[9] && match[10]) {
      nodes.push(<del key={key}>{match[10]}</del>);
    } else if (match[11]) {
      nodes.push(
        <span key={key} className="md-mention">
          {match[11]}
        </span>,
      );
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

/**
 * Safe, zero-dangerouslySetInnerHTML React Markdown renderer supporting:
 * fenced code blocks (GFM info strings & nested fences), headings, GFM tables,
 * lists, blockquotes, rules, and inline code/links/@mentions.
 */
export function MarkdownView({ content, className = "" }: MarkdownViewProps) {
  const parsed = parseMarkdownBlocks(content);
  const blocks: ReactNode[] = parsed.map((block, i) => {
    switch (block.kind) {
      case "code":
        return (
          <div key={`code-${i}`} className="md-code-block">
            {block.lang ? <div className="md-code-lang">{block.lang}</div> : null}
            <pre>
              <code>{block.code}</code>
            </pre>
          </div>
        );
      case "heading": {
        const key = `h-${i}`;
        const children = renderInline(block.text, key);
        if (block.level === 1) return <h3 key={key} className="md-h1">{children}</h3>;
        if (block.level === 2) return <h4 key={key} className="md-h2">{children}</h4>;
        return <h5 key={key} className="md-h3">{children}</h5>;
      }
      case "hr":
        return <hr key={`hr-${i}`} className="md-hr" />;
      case "table":
        return (
          <div key={`tbl-${i}`} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {block.headers.map((h, ci) => (
                    <th key={ci}>{renderInline(h, `th-${i}-${ci}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr key={ri}>
                    {block.headers.map((_, ci) => (
                      <td key={ci}>{renderInline(row[ci] ?? "", `td-${i}-${ri}-${ci}`)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "blockquote":
        return (
          <blockquote key={`bq-${i}`} className="md-blockquote">
            {block.lines.map((ql, idx) => (
              <p key={idx}>{renderInline(ql, `bq-${i}-${idx}`)}</p>
            ))}
          </blockquote>
        );
      case "ul":
        return (
          <ul key={`ul-${i}`} className="md-list">
            {block.items.map((item, idx) => (
              <li key={idx}>{renderInline(item, `ul-${i}-${idx}`)}</li>
            ))}
          </ul>
        );
      case "ol":
        return (
          <ol key={`ol-${i}`} className="md-list md-olist">
            {block.items.map((item, idx) => (
              <li key={idx}>{renderInline(item, `ol-${i}-${idx}`)}</li>
            ))}
          </ol>
        );
      case "paragraph":
        return (
          <p key={`p-${i}`} className="md-p">
            {renderInline(block.text, `p-${i}`)}
          </p>
        );
    }
  });

  return <div className={`md-root ${className}`}>{blocks}</div>;
}
