import {
  isRecord,
  isTaskPlanStepStatus,
  type TaskPlanProgress,
  type TaskPlanStep,
  type TaskPlanStepStatus,
} from './types.ts';

const MAX_PLAN_STEPS = 80;
const MAX_STEP_TITLE_CHARS = 240;
const MAX_STEP_EVIDENCE_CHARS = 400;
const MAX_STATUS_SUMMARY_CHARS = 240;

const PLAN_HEADING_PATTERN = /^(?:plan|execution plan|checklist|steps|执行计划|计划|任务计划|检查清单)(?:\s*[:：(\uff08].*)?$/i;
const CHECKLIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX~-])\]\s+(.+?)\s*$/;
const FENCE_PATTERN = /^\s*(```+|~~~+)/;
const HEADING_PATTERN = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/;

export type PlanMarkerDirective =
  | {
      readonly kind: 'step';
      readonly id: string;
      readonly status: TaskPlanStepStatus;
      readonly summary?: string;
      readonly evidence?: string;
      readonly durationMs?: number;
    }
  | {
      readonly kind: 'add';
      readonly title: string;
      readonly status?: TaskPlanStepStatus;
      readonly summary?: string;
      readonly evidence?: string;
    }
  | {
      readonly kind: 'status';
      readonly summary: string;
    };

function clipText(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function normalizePlanStepTitle(title: string): string {
  return title
    .trim()
    .replace(/^(?:(?:s|step\s*)?\d+(?:\.\d+)*|[a-z]\d+)[.):、\s-]+/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function nextUniqueStepId(usedIds: ReadonlySet<string>): string {
  let n = 1;
  while (usedIds.has(`step_${n}`)) {
    n += 1;
  }
  return `step_${n}`;
}

export function sanitizeTaskPlanSteps(raw: unknown): TaskPlanStep[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskPlanStep[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (out.length >= MAX_PLAN_STEPS) break;
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    const rawTitle = typeof item.title === 'string' ? clipText(item.title, MAX_STEP_TITLE_CHARS) : '';
    if (!rawTitle) continue;
    const id = rawId && !seen.has(rawId) ? rawId.slice(0, 64) : nextUniqueStepId(seen);
    seen.add(id);
    const status: TaskPlanStepStatus = isTaskPlanStepStatus(item.status) ? item.status : 'pending';
    const evidence = typeof item.evidence === 'string' && item.evidence.trim()
      ? clipText(item.evidence, MAX_STEP_EVIDENCE_CHARS)
      : undefined;
    const durationMs = typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0
      ? Math.round(item.durationMs)
      : undefined;
    const addedDynamically = item.addedDynamically === true;
    const updatedAt = typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)
      ? Math.round(item.updatedAt)
      : 0;
    out.push({
      id,
      title: rawTitle,
      status,
      ...(evidence !== undefined ? { evidence } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(addedDynamically ? { addedDynamically: true } : {}),
      updatedAt,
    });
  }
  return out;
}

export function parseTaskPlanStepsJson(raw: unknown): TaskPlanStep[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return sanitizeTaskPlanSteps(parsed);
  } catch {
    return [];
  }
}

function markerToStatus(marker: string): TaskPlanStepStatus {
  if (marker === 'x' || marker === 'X') return 'done';
  if (marker === '-') return 'skipped';
  if (marker === '~') return 'in_progress';
  return 'pending';
}

interface RawChecklistEntry {
  readonly title: string;
  readonly status: TaskPlanStepStatus;
}

export function parsePlanStepsFromMarkdown(
  markdown: string,
  options?: {
    readonly priorSteps?: readonly TaskPlanStep[];
    readonly nowMs?: number;
  },
): TaskPlanStep[] {
  const nowMs = options?.nowMs ?? Date.now();
  const lines = markdown.split(/\r?\n/);
  const planSectionItems: RawChecklistEntry[] = [];
  const allItems: RawChecklistEntry[] = [];

  let fenceMarker: string | null = null;
  let inPlanSection = false;
  let planHeadingLevel = 0;

  for (const line of lines) {
    const fenceMatch = FENCE_PATTERN.exec(line);
    if (fenceMatch?.[1]) {
      const token = fenceMatch[1];
      if (!fenceMarker) {
        fenceMarker = token[0] ?? '`';
      } else if (token[0] === fenceMarker) {
        fenceMarker = null;
      }
      continue;
    }
    if (fenceMarker) continue;

    const headingMatch = HEADING_PATTERN.exec(line);
    if (headingMatch?.[1]) {
      const levelMatch = /^\s*(#{1,6})\s/.exec(line);
      const level = levelMatch?.[1]?.length ?? 2;
      const headingText = headingMatch[1].trim();
      if (PLAN_HEADING_PATTERN.test(headingText)) {
        inPlanSection = true;
        planHeadingLevel = level;
      } else if (inPlanSection && level <= planHeadingLevel) {
        inPlanSection = false;
        planHeadingLevel = 0;
      }
      continue;
    }

    const itemMatch = CHECKLIST_ITEM_PATTERN.exec(line);
    if (itemMatch?.[1] && itemMatch[2]) {
      const title = clipText(itemMatch[2], MAX_STEP_TITLE_CHARS);
      if (!title) continue;
      const entry: RawChecklistEntry = {
        title,
        status: markerToStatus(itemMatch[1]),
      };
      allItems.push(entry);
      if (inPlanSection) {
        planSectionItems.push(entry);
      }
    }
  }

  const chosen = planSectionItems.length > 0 ? planSectionItems : allItems;
  if (chosen.length === 0) return [];

  const priorSteps = options?.priorSteps ?? [];
  const availablePrior = priorSteps.map((step, idx) => ({
    step,
    idx,
    norm: normalizePlanStepTitle(step.title),
    used: false,
  }));
  const usedIds = new Set<string>();
  const result: TaskPlanStep[] = [];

  for (const entry of chosen.slice(0, MAX_PLAN_STEPS)) {
    const norm = normalizePlanStepTitle(entry.title);
    const matched = availablePrior.find((p) => !p.used && p.norm === norm);
    if (matched) {
      matched.used = true;
      const prior = matched.step;
      const id = !usedIds.has(prior.id) ? prior.id : nextUniqueStepId(usedIds);
      usedIds.add(id);

      let status = entry.status;
      if (entry.status === 'pending' && (prior.status === 'in_progress' || prior.status === 'blocked')) {
        status = prior.status;
      }
      result.push({
        id,
        title: entry.title,
        status,
        ...(prior.evidence !== undefined ? { evidence: prior.evidence } : {}),
        ...(prior.durationMs !== undefined ? { durationMs: prior.durationMs } : {}),
        ...(prior.addedDynamically ? { addedDynamically: true } : {}),
        updatedAt: prior.status === status ? prior.updatedAt : nowMs,
      });
    } else {
      const id = nextUniqueStepId(usedIds);
      usedIds.add(id);
      result.push({
        id,
        title: entry.title,
        status: entry.status,
        updatedAt: nowMs,
      });
    }
  }

  return result;
}

export function computeTaskPlanProgress(steps: readonly TaskPlanStep[]): TaskPlanProgress {
  let doneCount = 0;
  let inProgressCount = 0;
  let blockedCount = 0;
  let skippedCount = 0;
  let addedCount = 0;

  for (const step of steps) {
    if (step.addedDynamically) addedCount += 1;
    switch (step.status) {
      case 'done':
        doneCount += 1;
        break;
      case 'in_progress':
        inProgressCount += 1;
        break;
      case 'blocked':
        blockedCount += 1;
        break;
      case 'skipped':
        skippedCount += 1;
        break;
      case 'pending':
        break;
    }
  }

  const total = steps.length;
  const activeTotal = total - skippedCount;
  const percent = activeTotal > 0 ? Math.round((doneCount / activeTotal) * 100) : null;

  return {
    total,
    activeTotal,
    doneCount,
    inProgressCount,
    blockedCount,
    skippedCount,
    addedCount,
    percent,
  };
}

function parseMarkerAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = rawAttrs.length;
  while (i < len) {
    while (i < len && /\s/.test(rawAttrs[i] ?? '')) i += 1;
    if (i >= len) break;
    const eqIdx = rawAttrs.indexOf('=', i);
    if (eqIdx === -1) break;
    const key = rawAttrs.slice(i, eqIdx).trim().toLowerCase();
    i = eqIdx + 1;
    if (!key) break;
    const ch = rawAttrs[i];
    let val = '';
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len) {
        const c = rawAttrs[i]!;
        if (c === '\\' && i + 1 < len) {
          val += rawAttrs[i + 1]!;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        val += c;
        i += 1;
      }
    } else {
      const start = i;
      while (i < len && !/\s/.test(rawAttrs[i] ?? '')) i += 1;
      val = rawAttrs.slice(start, i);
    }
    attrs[key] = val;
  }
  return attrs;
}

const PLAN_MARKER_PATTERN = /\[(TAILAGENT_PLAN_STEP|TAILAGENT_PLAN_ADD|TAILAGENT_STATUS)\s+([^\]]+)\]/g;
const STANDALONE_PLAN_MARKER_LINE = /^\s*\[(?:TAILAGENT_PLAN_STEP|TAILAGENT_PLAN_ADD|TAILAGENT_STATUS)\s+[^\]]+\]\s*$/;

export function parsePlanMarkersFromLine(line: string): PlanMarkerDirective[] {
  const out: PlanMarkerDirective[] = [];
  PLAN_MARKER_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLAN_MARKER_PATTERN.exec(line)) !== null) {
    const kind = match[1];
    const attrsRaw = match[2] ?? '';
    const attrs = parseMarkerAttributes(attrsRaw);
    if (kind === 'TAILAGENT_PLAN_STEP') {
      const id = (attrs.id ?? '').trim();
      const rawStatus = (attrs.status ?? '').trim().toLowerCase();
      if (!id || !isTaskPlanStepStatus(rawStatus)) continue;
      const summary = attrs.summary?.trim() ? clipText(attrs.summary, MAX_STATUS_SUMMARY_CHARS) : undefined;
      const evidence = attrs.evidence?.trim() ? clipText(attrs.evidence, MAX_STEP_EVIDENCE_CHARS) : undefined;
      const rawDur = attrs.durationms ?? attrs.duration_ms;
      const parsedDur = rawDur !== undefined ? Number(rawDur) : Number.NaN;
      const durationMs = Number.isFinite(parsedDur) && parsedDur >= 0 ? Math.round(parsedDur) : undefined;
      out.push({
        kind: 'step',
        id,
        status: rawStatus,
        ...(summary !== undefined ? { summary } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    } else if (kind === 'TAILAGENT_PLAN_ADD') {
      const title = attrs.title ? clipText(attrs.title, MAX_STEP_TITLE_CHARS) : '';
      if (!title) continue;
      const rawStatus = (attrs.status ?? '').trim().toLowerCase();
      const status = isTaskPlanStepStatus(rawStatus) ? rawStatus : undefined;
      const summary = attrs.summary?.trim() ? clipText(attrs.summary, MAX_STATUS_SUMMARY_CHARS) : undefined;
      const evidence = attrs.evidence?.trim() ? clipText(attrs.evidence, MAX_STEP_EVIDENCE_CHARS) : undefined;
      out.push({
        kind: 'add',
        title,
        ...(status !== undefined ? { status } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
      });
    } else if (kind === 'TAILAGENT_STATUS') {
      const summary = attrs.summary?.trim() ? clipText(attrs.summary, MAX_STATUS_SUMMARY_CHARS) : '';
      if (!summary) continue;
      out.push({
        kind: 'status',
        summary,
      });
    }
  }
  return out;
}

export function parsePlanMarkersFromText(text: string): PlanMarkerDirective[] {
  const out: PlanMarkerDirective[] = [];
  for (const line of text.split(/\r?\n/)) {
    const found = parsePlanMarkersFromLine(line);
    if (found.length > 0) out.push(...found);
  }
  return out;
}

export function stripPlanMarkerLines(text: string): string {
  const filtered = text
    .split(/\r?\n/)
    .filter((line) => !STANDALONE_PLAN_MARKER_LINE.test(line));
  return filtered.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function applyPlanMarkerDirectives(
  existingSteps: readonly TaskPlanStep[],
  directives: readonly PlanMarkerDirective[],
  nowMs: number,
): {
  readonly steps: TaskPlanStep[];
  readonly changed: boolean;
  readonly statusSummary?: string;
  readonly summaryChanged: boolean;
} {
  if (directives.length === 0) {
    return { steps: [...existingSteps], changed: false, summaryChanged: false };
  }
  const steps = existingSteps.map((s) => ({ ...s }));
  const usedIds = new Set(steps.map((s) => s.id));
  let changed = false;
  let statusSummary: string | undefined;
  let summaryChanged = false;

  for (const directive of directives) {
    if (directive.kind === 'status') {
      statusSummary = directive.summary;
      summaryChanged = true;
      continue;
    }
    if (directive.kind === 'step') {
      if (directive.summary !== undefined) {
        statusSummary = directive.summary;
        summaryChanged = true;
      }
      let idx = steps.findIndex((s) => s.id === directive.id);
      if (idx === -1 && /^\d+$/.test(directive.id)) {
        const numeric = Number(directive.id);
        idx = steps.findIndex((s) => s.id === `step_${numeric}`);
        if (idx === -1 && numeric >= 1 && numeric <= steps.length) {
          idx = numeric - 1;
        }
      }
      if (idx === -1) continue;
      const prev = steps[idx]!;
      const computedDuration =
        directive.durationMs !== undefined
          ? directive.durationMs
          : (prev.status === 'in_progress' &&
              (directive.status === 'done' || directive.status === 'blocked') &&
              prev.updatedAt > 0
              ? Math.max(0, nowMs - prev.updatedAt)
              : prev.durationMs);
      const nextEvidence = directive.evidence !== undefined ? directive.evidence : prev.evidence;
      if (
        prev.status === directive.status &&
        nextEvidence === prev.evidence &&
        computedDuration === prev.durationMs
      ) {
        continue;
      }
      steps[idx] = {
        id: prev.id,
        title: prev.title,
        status: directive.status,
        ...(nextEvidence !== undefined ? { evidence: nextEvidence } : {}),
        ...(computedDuration !== undefined ? { durationMs: computedDuration } : {}),
        ...(prev.addedDynamically ? { addedDynamically: true } : {}),
        updatedAt: nowMs,
      };
      changed = true;
    } else if (directive.kind === 'add') {
      if (directive.summary !== undefined) {
        statusSummary = directive.summary;
        summaryChanged = true;
      }
      if (steps.length >= MAX_PLAN_STEPS) continue;
      const norm = normalizePlanStepTitle(directive.title);
      if (!norm) continue;
      const dupIdx = steps.findIndex((s) => normalizePlanStepTitle(s.title) === norm);
      if (dupIdx !== -1) {
        const prev = steps[dupIdx]!;
        const nextStatus = directive.status ?? prev.status;
        const nextEvidence = directive.evidence !== undefined ? directive.evidence : prev.evidence;
        if (prev.status !== nextStatus || nextEvidence !== prev.evidence) {
          steps[dupIdx] = {
            id: prev.id,
            title: prev.title,
            status: nextStatus,
            ...(nextEvidence !== undefined ? { evidence: nextEvidence } : {}),
            ...(prev.durationMs !== undefined ? { durationMs: prev.durationMs } : {}),
            ...(prev.addedDynamically ? { addedDynamically: true } : {}),
            updatedAt: nowMs,
          };
          changed = true;
        }
        continue;
      }
      const newId = nextUniqueStepId(usedIds);
      usedIds.add(newId);
      steps.push({
        id: newId,
        title: directive.title,
        status: directive.status ?? 'pending',
        ...(directive.evidence !== undefined ? { evidence: directive.evidence } : {}),
        addedDynamically: true,
        updatedAt: nowMs,
      });
      changed = true;
    }
  }

  return {
    steps,
    changed,
    ...(statusSummary !== undefined ? { statusSummary } : {}),
    summaryChanged,
  };
}

export function mergeBrainRefinedPlanSteps(
  existingSteps: readonly TaskPlanStep[],
  brainSteps: readonly { readonly id?: string; readonly title: string; readonly status?: string }[],
  nowMs: number,
): TaskPlanStep[] {
  if (brainSteps.length === 0) return [...existingSteps];
  const available = existingSteps.map((step) => ({
    step,
    norm: normalizePlanStepTitle(step.title),
    used: false,
  }));
  const usedIds = new Set<string>();
  const out: TaskPlanStep[] = [];

  for (const item of brainSteps.slice(0, MAX_PLAN_STEPS)) {
    const title = clipText(item.title, MAX_STEP_TITLE_CHARS);
    if (!title) continue;
    const norm = normalizePlanStepTitle(title);
    const match =
      (item.id ? available.find((a) => !a.used && a.step.id === item.id) : undefined) ??
      available.find((a) => !a.used && a.norm === norm);
    if (match) {
      match.used = true;
      const prior = match.step;
      const id = !usedIds.has(prior.id) ? prior.id : nextUniqueStepId(usedIds);
      usedIds.add(id);
      const status = item.status && isTaskPlanStepStatus(item.status) ? item.status : prior.status;
      out.push({
        id,
        title,
        status,
        ...(prior.evidence !== undefined ? { evidence: prior.evidence } : {}),
        ...(prior.durationMs !== undefined ? { durationMs: prior.durationMs } : {}),
        ...(prior.addedDynamically ? { addedDynamically: true } : {}),
        updatedAt: prior.status === status ? prior.updatedAt : nowMs,
      });
    } else {
      const id = item.id && item.id.trim() && !usedIds.has(item.id.trim())
        ? item.id.trim().slice(0, 64)
        : nextUniqueStepId(usedIds);
      usedIds.add(id);
      const status: TaskPlanStepStatus = item.status && isTaskPlanStepStatus(item.status) ? item.status : 'pending';
      out.push({
        id,
        title,
        status,
        updatedAt: nowMs,
      });
    }
  }

  return out;
}

export function buildHandPlanInstructions(steps: readonly TaskPlanStep[]): string {
  const lines: string[] = [
    '## Plan Progress Reporting (Live Self-Update Markers)',
    'Emit single-line markers directly into stdout when starting, completing, blocking, skipping, updating your 1-line status headline, or discovering extra plan items:',
    '- Status headline: `[TAILAGENT_STATUS summary="concise 1-line progress headline"]`',
    '- Update step: `[TAILAGENT_PLAN_STEP id=<id> status=<in_progress|done|blocked|skipped> summary="concise 1-line headline" evidence="concise proof"]`',
    '- Add new discovered step: `[TAILAGENT_PLAN_ADD title="concise step title" status=in_progress evidence="why added"]`',
  ];
  if (steps.length > 0) {
    lines.push('Current plan steps:');
    for (const s of steps) {
      lines.push(`- ${s.id}: [${s.status}] ${s.title}`);
    }
  } else {
    lines.push('No pre-seeded plan steps exist; emit `[TAILAGENT_PLAN_ADD ...]` only if structured steps emerge.');
  }
  return lines.join('\n');
}
