import type { TaskPlanProgress, TaskPlanStep, TaskPlanStepStatus } from './api.ts';

const MAX_PLAN_STEPS = 80;
const MAX_STEP_TITLE_CHARS = 240;

const PLAN_HEADING_PATTERN = /^(?:plan|execution plan|checklist|steps|执行计划|计划|任务计划|检查清单)(?:\s*[:：(\uff08].*)?$/i;
const CHECKLIST_ITEM_PATTERN = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX~-])\]\s+(.+?)\s*$/;
const FENCE_PATTERN = /^\s*(```+|~~~+)/;
const HEADING_PATTERN = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/;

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

function markerToStatus(marker: string): TaskPlanStepStatus {
  if (marker === 'x' || marker === 'X') return 'done';
  if (marker === '-') return 'skipped';
  if (marker === '~') return 'in_progress';
  return 'pending';
}

function nextUniqueStepId(usedIds: ReadonlySet<string>): string {
  let n = 1;
  while (usedIds.has(`step_${n}`)) {
    n += 1;
  }
  return `step_${n}`;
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
  const planSectionItems: { readonly title: string; readonly status: TaskPlanStepStatus }[] = [];
  const allItems: { readonly title: string; readonly status: TaskPlanStepStatus }[] = [];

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
      const entry = {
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
  const availablePrior = priorSteps.map((step) => ({
    step,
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
