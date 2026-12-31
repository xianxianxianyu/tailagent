export type MarkdownBlock =
  | { kind: "code"; lang: string; code: string }
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { kind: "hr" }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "blockquote"; lines: string[] }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "paragraph"; text: string };

const FENCE_OPEN_RE = /^(`{3,})([^\n]*)$/;
const FENCE_CLOSE_RE = /^(`{3,})\s*$/;
const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const HR_RE = /^(\*{3,}|-{3,}|_{3,})\s*$/;
const BLOCKQUOTE_RE = /^\s*>\s?/;
const UL_RE = /^\s*[-*+]\s+/;
const OL_RE = /^\s*\d+\.\s+/;

export function matchFenceOpen(line: string): { fenceLen: number; info: string } | null {
  const m = FENCE_OPEN_RE.exec(line.trim());
  if (!m) return null;
  return { fenceLen: m[1]!.length, info: m[2]!.trim() };
}

export function isFenceClose(line: string, fenceLen: number): boolean {
  const m = FENCE_CLOSE_RE.exec(line.trim());
  return Boolean(m && m[1]!.length >= fenceLen);
}

export function matchHeading(line: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  const m = HEADING_RE.exec(line);
  if (!m) return null;
  return { level: m[1]!.length as 1 | 2 | 3 | 4, text: m[2]! };
}

export function isTableDivider(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed);
}

export function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableStart(lines: string[], idx: number): boolean {
  const line = lines[idx] ?? "";
  return line.includes("|") && idx + 1 < lines.length && isTableDivider(lines[idx + 1] ?? "");
}

function startsNonParagraphBlock(lines: string[], idx: number): boolean {
  const line = lines[idx] ?? "";
  return (
    matchFenceOpen(line) !== null ||
    matchHeading(line) !== null ||
    HR_RE.test(line.trim()) ||
    isTableStart(lines, idx) ||
    BLOCKQUOTE_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line)
  );
}

/**
 * Total, guaranteed-terminating Markdown block parser.
 * Shares exact block predicates between dispatch branches and paragraph stopping,
 * and enforces strict index progress on every iteration.
 */
export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    // Skip blank lines
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block (3+ backticks, GFM info strings, nested fences)
    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !isFenceClose(lines[i] ?? "", fence.fenceLen)) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code", lang: fence.info, code: codeLines.join("\n") });
      continue;
    }

    // Heading
    const heading = matchHeading(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading.level, text: heading.text });
      i++;
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line.trim())) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }

    // GFM Table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim()) {
        rows.push(splitTableRow(lines[i] ?? ""));
        i++;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i] ?? "")) {
        qLines.push((lines[i] ?? "").replace(BLOCKQUOTE_RE, ""));
        i++;
      }
      blocks.push({ kind: "blockquote", lines: qLines });
      continue;
    }

    // Unordered list
    if (UL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && UL_RE.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(UL_RE, ""));
        i++;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }

    // Ordered list
    if (OL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && OL_RE.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(OL_RE, ""));
        i++;
      }
      blocks.push({ kind: "ol", items });
      continue;
    }

    // Paragraph (collect consecutive plain lines; strict progress guard prevents any deadlock)
    const pLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() &&
      !startsNonParagraphBlock(lines, i)
    ) {
      pLines.push(lines[i] ?? "");
      i++;
    }
    if (pLines.length === 0) {
      pLines.push(lines[i] ?? "");
      i++;
    }
    blocks.push({ kind: "paragraph", text: pLines.join("\n") });
  }

  return blocks;
}
