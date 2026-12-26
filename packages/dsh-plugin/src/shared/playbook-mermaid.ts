export type MermaidDirection = 'TD' | 'TB' | 'LR' | 'RL';
export type MermaidNodeKind = 'step' | 'decision' | 'subroutine';

export interface ParsedMermaidNode {
  readonly id: string;
  readonly label: string;
  readonly kind: MermaidNodeKind;
  readonly subgraphId?: string;
  readonly order: number;
}

export interface ParsedMermaidEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly label?: string;
  readonly style: 'solid' | 'dashed';
}

export interface ParsedMermaidSubgraph {
  readonly id: string;
  readonly title: string;
  readonly nodeIds: readonly string[];
}

export interface ParsedMermaidGraph {
  readonly direction: MermaidDirection;
  readonly nodes: readonly ParsedMermaidNode[];
  readonly edges: readonly ParsedMermaidEdge[];
  readonly subgraphs: readonly ParsedMermaidSubgraph[];
}

export interface LayoutSkillPill {
  readonly skillId: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface LayoutMermaidNode extends ParsedMermaidNode {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly cx: number;
  readonly cy: number;
  readonly lines: readonly string[];
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly targetPlaybookSlug?: string;
  readonly textCenterY?: number;
  readonly mountedPills?: readonly LayoutSkillPill[];
}

export interface LayoutEdgeLabel {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly lines: readonly string[];
}

export interface LayoutMermaidEdge extends ParsedMermaidEdge {
  readonly isBackEdge: boolean;
  readonly pathD: string;
  readonly labelPos?: LayoutEdgeLabel;
}

export interface LayoutMermaidSubgraph {
  readonly id: string;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface LayoutMermaidGraph {
  readonly direction: MermaidDirection;
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly LayoutMermaidNode[];
  readonly edges: readonly LayoutMermaidEdge[];
  readonly subgraphs: readonly LayoutMermaidSubgraph[];
}

function unquoteMermaidText(raw: string): string {
  let text = raw.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1);
  }
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+\n/g, '\n')
    .replace(/\n\s+/g, '\n')
    .trim();
}

interface ParsedInlineNode {
  readonly id: string;
  readonly label?: string;
  readonly kind?: MermaidNodeKind;
}

function parseNodeToken(rawToken: string): ParsedInlineNode | null {
  const token = rawToken.trim();
  if (!token) return null;

  const subMatch = /^([A-Za-z0-9_.-]+)\s*\[\[([\s\S]*)\]\]$/.exec(token);
  if (subMatch?.[1] && subMatch[2] !== undefined) {
    return { id: subMatch[1], label: unquoteMermaidText(subMatch[2]), kind: 'subroutine' };
  }
  const decMatch = /^([A-Za-z0-9_.-]+)\s*\{([\s\S]*)\}$/.exec(token);
  if (decMatch?.[1] && decMatch[2] !== undefined) {
    return { id: decMatch[1], label: unquoteMermaidText(decMatch[2]), kind: 'decision' };
  }
  const stadiumMatch = /^([A-Za-z0-9_.-]+)\s*\(\[([\s\S]*)\]\)$/.exec(token);
  if (stadiumMatch?.[1] && stadiumMatch[2] !== undefined) {
    return { id: stadiumMatch[1], label: unquoteMermaidText(stadiumMatch[2]), kind: 'step' };
  }
  const rectMatch = /^([A-Za-z0-9_.-]+)\s*\[([\s\S]*)\]$/.exec(token);
  if (rectMatch?.[1] && rectMatch[2] !== undefined) {
    return { id: rectMatch[1], label: unquoteMermaidText(rectMatch[2]), kind: 'step' };
  }
  const roundMatch = /^([A-Za-z0-9_.-]+)\s*\(([\s\S]*)\)$/.exec(token);
  if (roundMatch?.[1] && roundMatch[2] !== undefined) {
    return { id: roundMatch[1], label: unquoteMermaidText(roundMatch[2]), kind: 'step' };
  }
  if (/^[A-Za-z0-9_.-]+$/.test(token)) {
    return { id: token };
  }
  return null;
}

const EDGE_LINE_PATTERN = /^(.+?)\s+(-\.->|-->|==>)\s*(?:\|([^|]*)\|\s*)?(.+)$/;
const HEADER_PATTERN = /^(?:flowchart|graph)\s+(TD|TB|LR|RL)\b/i;
const SUBGRAPH_BRACKET_PATTERN = /^subgraph\s+([A-Za-z0-9_.-]+)\s*\[([\s\S]*)\]$/i;
const SUBGRAPH_PLAIN_PATTERN = /^subgraph\s+([A-Za-z0-9_.-]+)(?:\s+(.+))?$/i;

export function parseMermaidFlowchart(source: string): ParsedMermaidGraph {
  const lines = source.split(/\r?\n/);
  let direction: MermaidDirection = 'TD';
  const nodeMap = new Map<string, { id: string; label: string; kind: MermaidNodeKind; subgraphId?: string; order: number }>();
  const edges: ParsedMermaidEdge[] = [];
  const subgraphs: { id: string; title: string; nodeIds: string[] }[] = [];
  const subgraphStack: { id: string; title: string; nodeIds: string[] }[] = [];
  let order = 0;

  const ensureNode = (token: ParsedInlineNode, currentSubgraphId: string | undefined) => {
    const existing = nodeMap.get(token.id);
    if (existing) {
      if (token.label !== undefined && token.label.length > 0) existing.label = token.label;
      if (token.kind !== undefined) existing.kind = token.kind;
      if (currentSubgraphId && !existing.subgraphId) {
        existing.subgraphId = currentSubgraphId;
        const sg = subgraphStack.find((s) => s.id === currentSubgraphId);
        if (sg && !sg.nodeIds.includes(existing.id)) sg.nodeIds.push(existing.id);
      }
      return existing.id;
    }
    const created = {
      id: token.id,
      label: token.label ?? token.id,
      kind: token.kind ?? 'step',
      ...(currentSubgraphId ? { subgraphId: currentSubgraphId } : {}),
      order: order++,
    };
    nodeMap.set(token.id, created);
    if (currentSubgraphId) {
      const sg = subgraphStack.find((s) => s.id === currentSubgraphId);
      if (sg && !sg.nodeIds.includes(created.id)) sg.nodeIds.push(created.id);
    }
    return created.id;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('%%')) continue;

    const headerMatch = HEADER_PATTERN.exec(line);
    if (headerMatch?.[1]) {
      const d = headerMatch[1].toUpperCase();
      direction = d === 'TB' || d === 'LR' || d === 'RL' ? d : 'TD';
      continue;
    }

    if (/^(?:classDef|class|style|linkStyle|click|direction)\s+/i.test(line)) {
      continue;
    }

    const sgBracket = SUBGRAPH_BRACKET_PATTERN.exec(line);
    if (sgBracket?.[1] && sgBracket[2] !== undefined) {
      const sg = { id: sgBracket[1], title: unquoteMermaidText(sgBracket[2]), nodeIds: [] as string[] };
      subgraphs.push(sg);
      subgraphStack.push(sg);
      continue;
    }

    const sgPlain = SUBGRAPH_PLAIN_PATTERN.exec(line);
    if (sgPlain?.[1]) {
      const title = sgPlain[2] ? unquoteMermaidText(sgPlain[2]) : sgPlain[1];
      const sg = { id: sgPlain[1], title, nodeIds: [] as string[] };
      subgraphs.push(sg);
      subgraphStack.push(sg);
      continue;
    }

    if (/^end$/i.test(line)) {
      subgraphStack.pop();
      continue;
    }

    const activeSgId = subgraphStack.at(-1)?.id;

    const edgeMatch = EDGE_LINE_PATTERN.exec(line);
    if (edgeMatch?.[1] && edgeMatch[2] && edgeMatch[4]) {
      const fromTok = parseNodeToken(edgeMatch[1]);
      const toTok = parseNodeToken(edgeMatch[4]);
      if (fromTok && toTok) {
        const fromId = ensureNode(fromTok, activeSgId);
        const toId = ensureNode(toTok, activeSgId);
        const rawLabel = edgeMatch[3] !== undefined ? unquoteMermaidText(edgeMatch[3]) : undefined;
        edges.push({
          id: `e_${edges.length + 1}_${fromId}_${toId}`,
          from: fromId,
          to: toId,
          ...(rawLabel ? { label: rawLabel } : {}),
          style: edgeMatch[2] === '-.->' ? 'dashed' : 'solid',
        });
        continue;
      }
    }

    const standalone = parseNodeToken(line);
    if (standalone) {
      ensureNode(standalone, activeSgId);
    }
  }

  return {
    direction,
    nodes: [...nodeMap.values()].sort((a, b) => a.order - b.order),
    edges,
    subgraphs,
  };
}

const KNOWN_PLAYBOOK_SLUGS = [
  'multi-phase-plan',
  'runtime-forensics',
  'authoring-a-skill',
  'worktree-cleanup',
  'trace-forensics',
  'autopilot-stack',
  'autopilot-full',
  'autonomous-run',
  'quick-research',
  'question-graph',
  'topic-research',
  'session-pickup',
  'visual-parity',
  'investigation',
  'opening-a-pr',
  'pause-safely',
  'refactoring',
  'perf-issue',
  'html-brief',
  'hillclimb',
  'prototype',
  'bug-fix',
  'feature',
  'babysit',
  'shipping',
  'eval',
] as const;

const CHINESE_TITLE_HINTS: readonly [RegExp, string][] = [
  [/整理提交与创建\s*PR|提\s*PR/i, 'opening-a-pr'],
  [/独立验收|合入/i, 'shipping'],
  [/缺陷修复/i, 'bug-fix'],
  [/性能优化|性能问题/i, 'perf-issue'],
  [/新功能开发|移交正式实现/i, 'feature'],
  [/先跑原型|快速原型/i, 'prototype'],
  [/深度主题调研/i, 'topic-research'],
  [/轻量联网速查/i, 'quick-research'],
  [/问题图谱/i, 'question-graph'],
  [/等价重构/i, 'refactoring'],
  [/只读调研/i, 'investigation'],
  [/值守/i, 'babysit'],
  [/全自动交付/i, 'autopilot-full'],
];

export function resolveSubroutinePlaybookSlug(
  label: string,
  availableSlugs?: readonly string[],
): string | null {
  const pool = availableSlugs && availableSlugs.length > 0 ? availableSlugs : KNOWN_PLAYBOOK_SLUGS;
  const poolSet = new Set(pool.map((s) => s.toLowerCase()));
  const norm = label.toLowerCase().replace(/[–—·()\[\]{}:：/]/g, ' ').replace(/\s+/g, ' ').trim();
  const hyphenated = norm.replace(/\s+/g, '-');

  const sortedSlugs = [...pool].sort((a, b) => b.length - a.length);
  for (const slug of sortedSlugs) {
    const lowerSlug = slug.toLowerCase();
    const spaced = lowerSlug.replace(/-/g, ' ');
    if (
      hyphenated.includes(lowerSlug) ||
      new RegExp(`(^|[^a-z0-9])${spaced.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(norm)
    ) {
      return slug;
    }
  }

  for (const [pattern, targetSlug] of CHINESE_TITLE_HINTS) {
    if (pattern.test(label) && poolSet.has(targetSlug)) {
      return pool.find((s) => s.toLowerCase() === targetSlug) ?? targetSlug;
    }
  }
  return null;
}

function charUnit(ch: string): number {
  const code = ch.charCodeAt(0);
  if (code > 127) return 1.04;
  if ('MW@%#&QGOD'.includes(ch)) return 0.78;
  if ('ilIjtfr.,:;!|()[]{}/\\ '.includes(ch)) return 0.44;
  if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) return 0.66;
  return 0.6;
}

export function estimateMermaidTextWidth(text: string, fontSize = 12): number {
  let units = 0;
  for (const ch of text) {
    units += charUnit(ch);
  }
  return Math.ceil(units * fontSize);
}

export function wrapMermaidText(text: string, maxPixelWidth: number, fontSize: number): string[] {
  const paragraphs = text.split('\n');
  const out: string[] = [];

  for (const rawPara of paragraphs) {
    const s = rawPara.trim().replace(/\s+/g, ' ');
    if (!s) continue;
    if (estimateMermaidTextWidth(s, fontSize) <= maxPixelWidth) {
      out.push(s);
      continue;
    }

    if (estimateMermaidTextWidth(s, fontSize) <= maxPixelWidth * 1.88) {
      const mid = Math.floor(s.length / 2);
      let bestIdx = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 2; i < s.length - 2; i++) {
        const ch = s[i] ?? '';
        if (' /、·，,：:？?→—-'.includes(ch)) {
          const splitAt = ch === ' ' ? i : i + 1;
          const l1 = s.slice(0, splitAt).trim();
          const l2 = s.slice(splitAt).trim();
          if (i <= 4 && /^(?:s|step\s*)?\d+[.)、]$/i.test(l1)) continue;
          if (
            l1 &&
            l2 &&
            estimateMermaidTextWidth(l1, fontSize) <= maxPixelWidth &&
            estimateMermaidTextWidth(l2, fontSize) <= maxPixelWidth
          ) {
            const dist = Math.abs(i - mid);
            if (dist < bestDist) {
              bestDist = dist;
              bestIdx = splitAt;
            }
          }
        }
      }
      if (bestIdx !== -1) {
        out.push(s.slice(0, bestIdx).trim(), s.slice(bestIdx).trim());
        continue;
      }
    }

    const paraLines: string[] = [];
    let start = 0;
    while (start < s.length) {
      while (start < s.length && s[start] === ' ') start += 1;
      if (start >= s.length) break;
      let end = start;
      let lastBreak = -1;
      let units = 0;
      while (end < s.length) {
        const ch = s[end] ?? '';
        const nextUnits = units + charUnit(ch);
        if (Math.ceil(nextUnits * fontSize) > maxPixelWidth && end > start) break;
        units = nextUnits;
        if (' /、·，,：:？?→—-'.includes(ch)) {
          lastBreak = ch === ' ' ? end : end + 1;
        }
        end += 1;
      }
      if (end < s.length && lastBreak > start + 1) {
        const cand = s.slice(start, lastBreak).trim();
        if (cand) {
          paraLines.push(cand);
          start = lastBreak;
          continue;
        }
      }
      const slice = s.slice(start, end).trim();
      if (slice) paraLines.push(slice);
      start = end;
    }
    // Avoid ugly 1-character CJK orphan tails (e.g. "多方案并行竞选并盲评融" / "合").
    if (paraLines.length >= 2) {
      const last = paraLines[paraLines.length - 1]!;
      const prev = paraLines[paraLines.length - 2]!;
      if (last.length === 1 && prev.length >= 4 && !/[a-zA-Z0-9]/.test(last)) {
        const shifted = prev.slice(-2);
        paraLines[paraLines.length - 2] = prev.slice(0, -2).trimEnd();
        paraLines[paraLines.length - 1] = `${shifted}${last}`;
      }
    }
    out.push(...paraLines.filter(Boolean));
  }

  return out.length > 0 ? out : [text.trim() || 'step'];
}

export function roundedDiamondPath(cx: number, cy: number, w: number, h: number, fillet = 7): string {
  const hw = w / 2;
  const hh = h / 2;
  const len = Math.hypot(hw, hh);
  const t = Math.min(0.14, fillet / Math.max(1, len));
  const lerp = (ax: number, ay: number, bx: number, by: number, f: number): [number, number] => [
    +(ax + (bx - ax) * f).toFixed(1),
    +(ay + (by - ay) * f).toFixed(1),
  ];

  const top: [number, number] = [cx, cy - hh];
  const right: [number, number] = [cx + hw, cy];
  const bottom: [number, number] = [cx, cy + hh];
  const left: [number, number] = [cx - hw, cy];

  const t1 = lerp(top[0], top[1], left[0], left[1], t);
  const t2 = lerp(top[0], top[1], right[0], right[1], t);
  const r1 = lerp(right[0], right[1], top[0], top[1], t);
  const r2 = lerp(right[0], right[1], bottom[0], bottom[1], t);
  const b1 = lerp(bottom[0], bottom[1], right[0], right[1], t);
  const b2 = lerp(bottom[0], bottom[1], left[0], left[1], t);
  const l1 = lerp(left[0], left[1], bottom[0], bottom[1], t);
  const l2 = lerp(left[0], left[1], top[0], top[1], t);

  return (
    `M ${t2[0]} ${t2[1]} L ${r1[0]} ${r1[1]} Q ${right[0]} ${right[1]} ${r2[0]} ${r2[1]} ` +
    `L ${b1[0]} ${b1[1]} Q ${bottom[0]} ${bottom[1]} ${b2[0]} ${b2[1]} ` +
    `L ${l1[0]} ${l1[1]} Q ${left[0]} ${left[1]} ${l2[0]} ${l2[1]} ` +
    `L ${t1[0]} ${t1[1]} Q ${top[0]} ${top[1]} ${t2[0]} ${t2[1]} Z`
  );
}

interface SizedPill {
  readonly skillId: string;
  readonly label: string;
  readonly w: number;
  readonly h: number;
}

interface SizedNode {
  readonly node: ParsedMermaidNode;
  readonly w: number;
  readonly h: number;
  readonly lines: readonly string[];
  readonly fontSize: number;
  readonly lineHeight: number;
  readonly targetPlaybookSlug?: string;
  readonly pillRows?: readonly (readonly SizedPill[])[];
  readonly pillBlockHeight?: number;
  readonly textTopPad?: number;
  readonly textHeight?: number;
}

function packSkillPillRows(skills: readonly string[], maxRowWidth: number): {
  readonly rows: readonly (readonly SizedPill[])[];
  readonly maxUsedWidth: number;
  readonly blockHeight: number;
} {
  const pillH = 19;
  const gapX = 5;
  const gapY = 4;
  const seen = new Set<string>();
  const pills: SizedPill[] = [];
  for (const rawId of skills) {
    const skillId = rawId.replace(/^\/+/, '').trim();
    if (!skillId || seen.has(skillId)) continue;
    seen.add(skillId);
    const label = `/${skillId}`;
    // Reserve space for the checked prefix ("✓ ") so toggling attached state never clips.
    const w = Math.max(46, estimateMermaidTextWidth(`✓ ${label}`, 10) + 14);
    pills.push({ skillId, label, w, h: pillH });
  }
  const rows: SizedPill[][] = [];
  let currentRow: SizedPill[] = [];
  let currentW = 0;
  let maxUsedWidth = 0;
  for (const pill of pills) {
    const nextW = currentRow.length === 0 ? pill.w : currentW + gapX + pill.w;
    if (currentRow.length > 0 && nextW > maxRowWidth) {
      rows.push(currentRow);
      maxUsedWidth = Math.max(maxUsedWidth, currentW);
      currentRow = [pill];
      currentW = pill.w;
    } else {
      currentRow.push(pill);
      currentW = nextW;
    }
  }
  if (currentRow.length > 0) {
    rows.push(currentRow);
    maxUsedWidth = Math.max(maxUsedWidth, currentW);
  }
  const blockHeight = rows.length > 0 ? rows.length * pillH + (rows.length - 1) * gapY : 0;
  return { rows, maxUsedWidth, blockHeight };
}

function sizeNode(
  node: ParsedMermaidNode,
  multiInRank: boolean,
  availableSlugs?: readonly string[],
  nodeSkills?: Readonly<Record<string, readonly string[]>>,
): SizedNode {
  if (node.kind === 'decision') {
    const fontSize = 11.5;
    const lineHeight = 16;
    const maxTextW = multiInRank ? 132 : 186;
    const lines = wrapMermaidText(node.label, maxTextW, fontSize);
    const h = Math.max(76, Math.round((lines.length * lineHeight + 36) * 1.18));
    let w = multiInRank ? 168 : 210;
    for (let i = 0; i < lines.length; i++) {
      const textW = estimateMermaidTextWidth(lines[i] ?? '', fontSize);
      const dy = (i - (lines.length - 1) / 2) * lineHeight;
      const yEdge = Math.abs(dy) + lineHeight * 0.56;
      const ratio = Math.max(0.28, 1 - (2 * yEdge) / h);
      const needed = Math.ceil((textW + 28) / ratio);
      if (needed > w) w = needed;
    }
    return { node, w: Math.min(w, 310), h, lines, fontSize, lineHeight };
  }

  const isSub = node.kind === 'subroutine';
  const fontSize = 12;
  const lineHeight = 17;
  const maxTextW = isSub ? (multiInRank ? 156 : 210) : (multiInRank ? 162 : 216);
  const lines = wrapMermaidText(node.label, maxTextW, fontSize);
  const widestLine = lines.reduce((m, l) => Math.max(m, estimateMermaidTextWidth(l, fontSize)), 0);
  const padX = isSub ? 32 : 20;
  const padY = 12;
  const minW = isSub ? 176 : 128;
  const textHeight = lines.length * lineHeight;
  let w = Math.max(minW, Math.min(isSub ? 286 : 264, widestLine + padX * 2));
  let h = Math.max(44, textHeight + padY * 2);
  const targetPlaybookSlug = isSub ? (resolveSubroutinePlaybookSlug(node.label, availableSlugs) ?? undefined) : undefined;

  const mounted = nodeSkills?.[node.id];
  if (mounted && mounted.length > 0) {
    const packed = packSkillPillRows(mounted, 248);
    if (packed.rows.length > 0) {
      w = Math.max(w, Math.min(316, packed.maxUsedWidth + (isSub ? 32 : 20)));
      const topPad = 10;
      const textToPillsGap = 7;
      const bottomPad = 9;
      h = Math.max(h, topPad + textHeight + textToPillsGap + packed.blockHeight + bottomPad);
      return {
        node,
        w,
        h,
        lines,
        fontSize,
        lineHeight,
        ...(targetPlaybookSlug ? { targetPlaybookSlug } : {}),
        pillRows: packed.rows,
        pillBlockHeight: packed.blockHeight,
        textTopPad: topPad,
        textHeight,
      };
    }
  }

  return {
    node,
    w,
    h,
    lines,
    fontSize,
    lineHeight,
    ...(targetPlaybookSlug ? { targetPlaybookSlug } : {}),
  };
}

function detectBackEdges(graph: ParsedMermaidGraph): Set<string> {
  const adj = new Map<string, ParsedMermaidEdge[]>();
  for (const n of graph.nodes) adj.set(n.id, []);
  for (const e of graph.edges) {
    adj.get(e.from)?.push(e);
  }
  const color = new Map<string, 0 | 1 | 2>();
  const backIds = new Set<string>();

  const dfs = (id: string) => {
    color.set(id, 1);
    for (const edge of adj.get(id) ?? []) {
      const c = color.get(edge.to) ?? 0;
      if (c === 1) {
        backIds.add(edge.id);
      } else if (c === 0) {
        dfs(edge.to);
      }
    }
    color.set(id, 2);
  };

  for (const n of graph.nodes) {
    if ((color.get(n.id) ?? 0) === 0) dfs(n.id);
  }
  return backIds;
}

function assignRanks(graph: ParsedMermaidGraph, backEdgeIds: ReadonlySet<string>): Map<string, number> {
  const ranks = new Map<string, number>();
  for (const n of graph.nodes) ranks.set(n.id, 0);

  const forwardEdges = graph.edges.filter((e) => !backEdgeIds.has(e.id));
  for (let pass = 0; pass < graph.nodes.length + 2; pass++) {
    let changed = false;
    for (const e of forwardEdges) {
      const rFrom = ranks.get(e.from) ?? 0;
      const rTo = ranks.get(e.to) ?? 0;
      if (rTo < rFrom + 1) {
        ranks.set(e.to, rFrom + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return ranks;
}

function measureEdgeLabel(label: string): LayoutEdgeLabel {
  const fontSize = 10.5;
  const lineHeight = 14;
  const lines = wrapMermaidText(label, 128, fontSize);
  const maxW = lines.reduce((m, l) => Math.max(m, estimateMermaidTextWidth(l, fontSize)), 0);
  return {
    x: 0,
    y: 0,
    w: maxW + 14,
    h: lines.length * lineHeight + 6,
    lines,
  };
}

export function layoutMermaidFlowchart(
  graph: ParsedMermaidGraph,
  options?: {
    readonly availableSlugs?: readonly string[];
    readonly nodeSkills?: Readonly<Record<string, readonly string[]>>;
  },
): LayoutMermaidGraph {
  if (graph.nodes.length === 0) {
    return {
      direction: graph.direction,
      width: 320,
      height: 120,
      nodes: [],
      edges: [],
      subgraphs: [],
    };
  }

  const backEdgeIds = detectBackEdges(graph);
  const rankMap = assignRanks(graph, backEdgeIds);
  const maxRank = Math.max(...rankMap.values(), 0);

  const rankGroups: ParsedMermaidNode[][] = Array.from({ length: maxRank + 1 }, () => []);
  for (const n of graph.nodes) {
    const r = rankMap.get(n.id) ?? 0;
    rankGroups[r]?.push(n);
  }

  // Keep subgraph siblings contiguous within each rank, preserving declaration order otherwise.
  for (const group of rankGroups) {
    group.sort((a, b) => {
      const sa = a.subgraphId ?? '';
      const sb = b.subgraphId ?? '';
      if (sa !== sb) return sa.localeCompare(sb);
      return a.order - b.order;
    });
  }

  const sizedById = new Map<string, SizedNode>();
  for (const group of rankGroups) {
    const multi = group.length > 1;
    for (const node of group) {
      sizedById.set(node.id, sizeNode(node, multi, options?.availableSlugs, options?.nodeSkills));
    }
  }

  const subgraphRankSpan = new Map<string, { min: number; max: number }>();
  for (const sg of graph.subgraphs) {
    let min = Number.POSITIVE_INFINITY;
    let max = -1;
    for (const nid of sg.nodeIds) {
      const r = rankMap.get(nid);
      if (r === undefined) continue;
      if (r < min) min = r;
      if (r > max) max = r;
    }
    if (max >= min) {
      subgraphRankSpan.set(sg.id, { min, max });
    }
  }

  const isHorizontal = graph.direction === 'LR' || graph.direction === 'RL';
  const nodeGapCross = 32;
  const sgGroupGapCross = 46;
  const baseRankGap = isHorizontal ? 54 : 46;
  const sgHeaderPad = 32;
  const sgFooterPad = 16;
  const sgSidePad = 18;
  const canvasPadX = 24;
  const canvasPadY = 24;

  // Compute coordinates in logical (main, cross) axes, then map to (x, y).
  const posMap = new Map<string, { cx: number; cy: number; x: number; y: number; w: number; h: number; rank: number }>();
  let cursorMain = 0;

  for (let r = 0; r <= maxRank; r++) {
    const group = rankGroups[r] ?? [];
    if (group.length === 0) continue;

    // Extra clearance when entering or leaving a subgraph.
    if (r > 0) {
      const prevGroup = rankGroups[r - 1] ?? [];
      const prevSgs = new Set(prevGroup.map((n) => n.subgraphId).filter((id): id is string => Boolean(id)));
      const currSgs = new Set(group.map((n) => n.subgraphId).filter((id): id is string => Boolean(id)));
      const enteredNewSg = [...currSgs].some((id) => subgraphRankSpan.get(id)?.min === r);
      const exitedSg = [...prevSgs].some((id) => subgraphRankSpan.get(id)?.max === r - 1);
      const hasLabeledIncoming = graph.edges.some(
        (e) =>
          !backEdgeIds.has(e.id) &&
          e.label &&
          group.some((n) => n.id === e.to),
      );
      let gap = hasLabeledIncoming ? Math.max(baseRankGap, 56) : baseRankGap;
      if (exitedSg) gap += sgFooterPad + 12;
      if (enteredNewSg) gap += sgHeaderPad + 10;
      cursorMain += gap;
    } else if (group.some((n) => n.subgraphId && subgraphRankSpan.get(n.subgraphId)?.min === 0)) {
      cursorMain += sgHeaderPad;
    }

    const sizes = group.map((n) => sizedById.get(n.id)!);
    const maxMainDim = sizes.reduce((m, s) => Math.max(m, isHorizontal ? s.w : s.h), 0);

    let totalCross = 0;
    for (let i = 0; i < sizes.length; i++) {
      const s = sizes[i]!;
      totalCross += isHorizontal ? s.h : s.w;
      if (i > 0) {
        const prevSg = sizes[i - 1]!.node.subgraphId ?? '';
        const currSg = s.node.subgraphId ?? '';
        totalCross += prevSg !== currSg ? sgGroupGapCross : nodeGapCross;
      }
    }

    let cursorCross = -totalCross / 2;
    const centerMain = cursorMain + maxMainDim / 2;
    for (let i = 0; i < sizes.length; i++) {
      const s = sizes[i]!;
      const crossDim = isHorizontal ? s.h : s.w;
      const centerCross = cursorCross + crossDim / 2;
      const cx = isHorizontal ? centerMain : centerCross;
      const cy = isHorizontal ? centerCross : centerMain;
      posMap.set(s.node.id, {
        cx,
        cy,
        x: cx - s.w / 2,
        y: cy - s.h / 2,
        w: s.w,
        h: s.h,
        rank: r,
      });
      cursorCross += crossDim;
      if (i < sizes.length - 1) {
        const nextSg = sizes[i + 1]!.node.subgraphId ?? '';
        const currSg = s.node.subgraphId ?? '';
        cursorCross += nextSg !== currSg ? sgGroupGapCross : nodeGapCross;
      }
    }

    cursorMain += maxMainDim;
  }

  // Compute initial subgraph boxes and resolve any horizontal overlap with non-member nodes.
  const buildSubgraphs = () => {
    const boxes: LayoutMermaidSubgraph[] = [];
    for (const sg of graph.subgraphs) {
      const memberPos = sg.nodeIds
        .map((id) => posMap.get(id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p));
      if (memberPos.length === 0) continue;
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const p of memberPos) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x + p.w);
        maxY = Math.max(maxY, p.y + p.h);
      }
      const titleW = estimateMermaidTextWidth(sg.title, 11) + 28;
      const rawW = maxX - minX + sgSidePad * 2;
      const w = Math.max(rawW, titleW);
      const centerX = (minX + maxX) / 2;
      boxes.push({
        id: sg.id,
        title: sg.title,
        x: centerX - w / 2,
        y: minY - sgHeaderPad,
        w,
        h: maxY - minY + sgHeaderPad + sgFooterPad,
      });
    }
    return boxes;
  };

  let sgBoxes = buildSubgraphs();
  // Push non-member nodes that fall horizontally inside a subgraph's Y band clear of the box.
  for (const sgBox of sgBoxes) {
    const sg = graph.subgraphs.find((s) => s.id === sgBox.id);
    if (!sg) continue;
    const memberSet = new Set(sg.nodeIds);
    for (const [nodeId, p] of posMap) {
      if (memberSet.has(nodeId)) continue;
      const yOverlap = p.y < sgBox.y + sgBox.h && p.y + p.h > sgBox.y;
      const xOverlap = p.x < sgBox.x + sgBox.w + 16 && p.x + p.w > sgBox.x - 16;
      if (yOverlap && xOverlap) {
        const shift = sgBox.x + sgBox.w + 26 - p.x;
        p.x += shift;
        p.cx += shift;
      }
    }
  }
  sgBoxes = buildSubgraphs();

  // Compute shift so all nodes & subgraphs start cleanly at canvasPadX / canvasPadY.
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of posMap.values()) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + p.w);
    maxY = Math.max(maxY, p.y + p.h);
  }
  for (const s of sgBoxes) {
    minX = Math.min(minX, s.x);
    minY = Math.min(minY, s.y);
    maxX = Math.max(maxX, s.x + s.w);
    maxY = Math.max(maxY, s.y + s.h);
  }

  const shiftX = canvasPadX - minX;
  const shiftY = canvasPadY - minY;

  const nodes: LayoutMermaidNode[] = [];
  const finalPosMap = new Map<string, LayoutMermaidNode>();
  for (const n of graph.nodes) {
    const sized = sizedById.get(n.id)!;
    const p = posMap.get(n.id)!;
    const nx = +(p.x + shiftX).toFixed(1);
    const ny = +(p.y + shiftY).toFixed(1);
    const ncx = +(p.cx + shiftX).toFixed(1);
    const ncy = +(p.cy + shiftY).toFixed(1);

    let mountedPills: LayoutSkillPill[] | undefined;
    let textCenterY: number | undefined;
    if (sized.pillRows && sized.pillRows.length > 0 && sized.textTopPad !== undefined && sized.textHeight !== undefined) {
      textCenterY = +(ny + sized.textTopPad + sized.textHeight / 2).toFixed(1);
      const pillGapX = 5;
      const pillGapY = 4;
      const pillsStartY = ny + sized.textTopPad + sized.textHeight + 7;
      mountedPills = [];
      let rowY = pillsStartY;
      for (const row of sized.pillRows) {
        const rowW = row.reduce((sum, pill, idx) => sum + pill.w + (idx > 0 ? pillGapX : 0), 0);
        let px = ncx - rowW / 2;
        for (const pill of row) {
          mountedPills.push({
            skillId: pill.skillId,
            label: pill.label,
            x: +px.toFixed(1),
            y: +rowY.toFixed(1),
            w: pill.w,
            h: pill.h,
          });
          px += pill.w + pillGapX;
        }
        rowY += (row[0]?.h ?? 19) + pillGapY;
      }
    }

    const laid: LayoutMermaidNode = {
      ...n,
      x: nx,
      y: ny,
      w: sized.w,
      h: sized.h,
      cx: ncx,
      cy: ncy,
      lines: sized.lines,
      fontSize: sized.fontSize,
      lineHeight: sized.lineHeight,
      ...(sized.targetPlaybookSlug ? { targetPlaybookSlug: sized.targetPlaybookSlug } : {}),
      ...(textCenterY !== undefined ? { textCenterY } : {}),
      ...(mountedPills ? { mountedPills } : {}),
    };
    nodes.push(laid);
    finalPosMap.set(n.id, laid);
  }

  const subgraphs: LayoutMermaidSubgraph[] = sgBoxes.map((s) => ({
    ...s,
    x: +(s.x + shiftX).toFixed(1),
    y: +(s.y + shiftY).toFixed(1),
  }));

  const contentRight = +(maxX + shiftX).toFixed(1);
  let maxBottom = +(maxY + shiftY).toFixed(1);
  let maxRight = contentRight;

  // Group outgoing edges for gentle port spreading on fan-out nodes.
  const outByFrom = new Map<string, ParsedMermaidEdge[]>();
  for (const e of graph.edges) {
    if (backEdgeIds.has(e.id)) continue;
    const bucket = outByFrom.get(e.from) ?? [];
    bucket.push(e);
    outByFrom.set(e.from, bucket);
  }

  const layoutEdges: LayoutMermaidEdge[] = [];
  const placedLabels: LayoutEdgeLabel[] = [];
  let backLaneIdx = 0;

  for (const e of graph.edges) {
    const fromNode = finalPosMap.get(e.from);
    const toNode = finalPosMap.get(e.to);
    if (!fromNode || !toNode) continue;

    const isBackEdge = backEdgeIds.has(e.id);
    if (isBackEdge) {
      const laneX = +(contentRight + 28 + backLaneIdx * 34).toFixed(1);
      backLaneIdx += 1;
      const sx = +(fromNode.x + fromNode.w).toFixed(1);
      const sy = +fromNode.cy.toFixed(1);
      const tx = +(toNode.x + toNode.w).toFixed(1);
      const ty = +toNode.cy.toFixed(1);
      const r = 10;
      const goingUp = ty < sy;
      const pathD = goingUp
        ? `M ${sx} ${sy} L ${laneX - r} ${sy} Q ${laneX} ${sy} ${laneX} ${sy - r} L ${laneX} ${ty + r} Q ${laneX} ${ty} ${laneX - r} ${ty} L ${tx + 2} ${ty}`
        : `M ${sx} ${sy} L ${laneX - r} ${sy} Q ${laneX} ${sy} ${laneX} ${sy + r} L ${laneX} ${ty - r} Q ${laneX} ${ty} ${laneX - r} ${ty} L ${tx + 2} ${ty}`;

      let labelPos: LayoutEdgeLabel | undefined;
      if (e.label) {
        const measured = measureEdgeLabel(e.label);
        const ly = +((sy + ty) / 2 - measured.h / 2).toFixed(1);
        const lx = +(laneX - measured.w / 2).toFixed(1);
        labelPos = { ...measured, x: lx, y: ly };
        maxRight = Math.max(maxRight, lx + measured.w + 8);
      } else {
        maxRight = Math.max(maxRight, laneX + 12);
      }
      layoutEdges.push({ ...e, isBackEdge: true, pathD, ...(labelPos ? { labelPos } : {}) });
      continue;
    }

    const siblings = outByFrom.get(e.from) ?? [e];
    const sibIdx = siblings.indexOf(e);
    const sibCount = siblings.length;
    const spreadFrac = sibCount > 1 ? (sibIdx - (sibCount - 1) / 2) / Math.max(1, sibCount) : 0;

    if (isHorizontal) {
      const sx = +(fromNode.x + fromNode.w).toFixed(1);
      const sy = +(fromNode.cy + spreadFrac * Math.min(28, fromNode.h * 0.45)).toFixed(1);
      const tx = +toNode.x.toFixed(1);
      const ty = +toNode.cy.toFixed(1);
      const dx = Math.max(24, Math.abs(tx - sx) * 0.5);
      const pathD = `M ${sx} ${sy} C ${+(sx + dx).toFixed(1)} ${sy}, ${+(tx - dx).toFixed(1)} ${ty}, ${tx} ${ty}`;
      let labelPos: LayoutEdgeLabel | undefined;
      if (e.label) {
        const measured = measureEdgeLabel(e.label);
        labelPos = {
          ...measured,
          x: +((sx + tx) / 2 - measured.w / 2).toFixed(1),
          y: +((sy + ty) / 2 - measured.h / 2).toFixed(1),
        };
      }
      layoutEdges.push({ ...e, isBackEdge: false, pathD, ...(labelPos ? { labelPos } : {}) });
      continue;
    }

    const sx = +(fromNode.cx + spreadFrac * (fromNode.kind === 'decision' ? 28 : Math.min(44, fromNode.w * 0.3))).toFixed(1);
    const sy = +(fromNode.y + fromNode.h).toFixed(1);
    const tx = +toNode.cx.toFixed(1);
    const ty = +toNode.y.toFixed(1);
    const straight = Math.abs(sx - tx) < 2;
    let pathD: string;
    if (straight) {
      pathD = `M ${sx} ${sy} L ${tx} ${ty}`;
    } else {
      const midY = +(sy + (ty - sy) * 0.5).toFixed(1);
      pathD = `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`;
    }

    let labelPos: LayoutEdgeLabel | undefined;
    if (e.label) {
      const measured = measureEdgeLabel(e.label);
      const t = sibCount > 1 ? 0.38 : 0.48;
      let lx = +(sx + (tx - sx) * t - measured.w / 2).toFixed(1);
      let ly = +(sy + (ty - sy) * t - measured.h / 2).toFixed(1);

      // Avoid clipping off left edge or overlapping sibling label pills.
      if (lx < 8) lx = 8;
      for (const prev of placedLabels) {
        const ox = lx < prev.x + prev.w + 4 && lx + measured.w + 4 > prev.x;
        const oy = ly < prev.y + prev.h + 2 && ly + measured.h + 2 > prev.y;
        if (ox && oy) {
          ly = +(prev.y + prev.h + 4).toFixed(1);
        }
      }
      labelPos = { ...measured, x: lx, y: ly };
      placedLabels.push(labelPos);
      maxRight = Math.max(maxRight, lx + measured.w + 8);
      maxBottom = Math.max(maxBottom, ly + measured.h + 8);
    }

    layoutEdges.push({ ...e, isBackEdge: false, pathD, ...(labelPos ? { labelPos } : {}) });
  }

  return {
    direction: graph.direction,
    width: Math.ceil(maxRight + canvasPadX),
    height: Math.ceil(maxBottom + canvasPadY),
    nodes,
    edges: layoutEdges,
    subgraphs,
  };
}

export function derivePlanChecklistFromGraph(graph: ParsedMermaidGraph): string[] {
  const stepNodes = graph.nodes.filter((n) => n.kind === 'step');
  const pool = stepNodes.length >= 2 ? stepNodes : graph.nodes;
  const numbered = pool.filter((n) => /^(?:s|step\s*)?\d+[.)、\s-]/i.test(n.label.trim()));
  const chosen = numbered.length >= 2 ? numbered : pool;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const n of chosen) {
    const clean = n.label.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

export function buildPlaybookChatPrompt(
  playbook: { readonly name: string; readonly title: string },
  focusedNode?: ParsedMermaidNode | null,
  graph?: ParsedMermaidGraph | null,
): string {
  const lines = [
    `请先运行 \`moyu playbook get ${playbook.name}\` 加载 **${playbook.title} (${playbook.name})** Playbook，并按该流程协助推进当前任务。`,
  ];
  if (focusedNode) {
    if (focusedNode.kind === 'decision' && graph) {
      const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
      const branches = graph.edges
        .filter((e) => e.from === focusedNode.id)
        .map((e) => {
          const dst = nodeMap.get(e.to);
          if (!dst) return '';
          return e.label ? `${e.label} → ${dst.label}` : dst.label;
        })
        .filter(Boolean);
      const branchText = branches.length > 0 ? `（分支：${branches.join('；')}）` : '';
      lines.push(`当前阶段定位：已推进至判断节点「${focusedNode.label}」${branchText}，请结合当前代码评估条件并给出结论后再继续。`);
    } else {
      lines.push(`当前阶段定位：请直接从节点「${focusedNode.label}」切入执行，无需重跑已完成的前置步骤。`);
    }
  }
  lines.push('目标：');
  return lines.join('\n');
}
