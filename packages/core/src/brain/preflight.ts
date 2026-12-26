import { makeHandSessionId } from '../workspace-store.ts';
import {
  isRecord,
  type HandSessionRecord,
  type PlaybookDetail,
  type ProjectRecord,
  type TaskRecord,
  type TaskRevisionRecord,
  type WorkspaceRecord,
} from '../types.ts';
import type { HandRunner } from '../hand/runner.ts';
import type { BrainSessionDecision, BrainWorkspaceDecision, ProposedBrainPlan } from './control-shell.ts';

export const BRAIN_EXECUTION_PLAN_JSON_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    workspaceDecision: {
      type: 'string',
      enum: ['reuse-main', 'reuse-worktree', 'create-worktree'],
    },
    sessionDecision: {
      type: 'string',
      enum: ['reuse-session', 'new-session'],
    },
    targetHandSessionId: {
      type: ['string', 'null'],
    },
    branchSlug: {
      type: ['string', 'null'],
    },
    executionBrief: {
      type: 'string',
    },
    reasoning: {
      type: 'string',
    },
    planSteps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked', 'skipped'] },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
  },
  required: ['workspaceDecision', 'sessionDecision', 'executionBrief', 'reasoning'],
  additionalProperties: false,
});

export interface BrainPreflightInput {
  readonly task: TaskRecord;
  readonly revision: TaskRevisionRecord;
  readonly previousRevision?: TaskRevisionRecord;
  readonly playbook: PlaybookDetail | null;
  readonly project: ProjectRecord;
  readonly workspace: WorkspaceRecord;
  readonly projectWorkspaces: readonly WorkspaceRecord[];
  readonly candidateSessions: readonly HandSessionRecord[];
  readonly brainModel: string;
  readonly signal: AbortSignal;
}

export interface BrainPreflightRunner {
  plan(input: BrainPreflightInput): Promise<{
    readonly plan: ProposedBrainPlan;
    readonly fallbackUsed: boolean;
    readonly fallbackReason?: string;
  }>;
}

function isWorkspaceDecision(value: unknown): value is BrainWorkspaceDecision {
  return value === 'reuse-main' || value === 'reuse-worktree' || value === 'create-worktree';
}

function isSessionDecision(value: unknown): value is BrainSessionDecision {
  return value === 'reuse-session' || value === 'new-session';
}

export function parseProposedBrainPlan(raw: unknown): ProposedBrainPlan | null {
  if (!isRecord(raw)) return null;
  const wsDec = raw.workspaceDecision;
  const sessDec = raw.sessionDecision;
  const brief = typeof raw.executionBrief === 'string' ? raw.executionBrief.trim() : '';
  const reasoning = typeof raw.reasoning === 'string' ? raw.reasoning.trim() : '';
  if (!isWorkspaceDecision(wsDec) || !isSessionDecision(sessDec) || !brief) {
    return null;
  }
  const targetHandSessionId = typeof raw.targetHandSessionId === 'string' && raw.targetHandSessionId.trim()
    ? raw.targetHandSessionId.trim()
    : null;
  const branchSlug = typeof raw.branchSlug === 'string' && raw.branchSlug.trim()
    ? raw.branchSlug.trim()
    : null;
  let planSteps: { id?: string; title: string; status?: string }[] | undefined;
  if (Array.isArray(raw.planSteps)) {
    const parsedSteps: { id?: string; title: string; status?: string }[] = [];
    for (const item of raw.planSteps) {
      if (!isRecord(item) || typeof item.title !== 'string' || !item.title.trim()) continue;
      parsedSteps.push({
        ...(typeof item.id === 'string' && item.id.trim() ? { id: item.id.trim() } : {}),
        title: item.title.trim(),
        ...(typeof item.status === 'string' && item.status.trim() ? { status: item.status.trim() } : {}),
      });
    }
    if (parsedSteps.length > 0) planSteps = parsedSteps;
  }
  return {
    workspaceDecision: wsDec,
    sessionDecision: sessDec,
    targetHandSessionId,
    branchSlug,
    executionBrief: brief,
    reasoning: reasoning || 'Brain preflight plan',
    ...(planSteps !== undefined ? { planSteps } : {}),
  };
}

export function buildDeterministicFallbackPlan(input: BrainPreflightInput): ProposedBrainPlan {
  const isReadOnly = input.task.mode === 'read_only';
  const isBlind = input.task.mode === 'verify_only' || input.playbook?.classification.sessionPolicy === 'fresh-blind';
  const hasWorktree = input.workspace.kind === 'worktree';

  let workspaceDecision: BrainWorkspaceDecision;
  if (isReadOnly || isBlind) {
    workspaceDecision = 'reuse-main';
  } else if (hasWorktree) {
    workspaceDecision = 'reuse-worktree';
  } else {
    workspaceDecision = 'create-worktree';
  }

  let sessionDecision: BrainSessionDecision = 'new-session';
  let targetHandSessionId: string | null = null;
  if (!isBlind) {
    if (isReadOnly) {
      const warmReader = input.candidateSessions.find(
        (s) => s.workspaceId === input.workspace.workspaceId && s.role === 'reader' && s.status === 'idle' && Boolean(s.externalConvId),
      );
      if (warmReader) {
        sessionDecision = 'reuse-session';
        targetHandSessionId = warmReader.handSessionId;
      }
    } else if (hasWorktree) {
      const warmWriter = input.candidateSessions.find(
        (s) =>
          s.workspaceId === input.workspace.workspaceId &&
          (s.role === 'writer' || s.role === 'maintenance') &&
          s.status === 'idle' &&
          Boolean(s.externalConvId) &&
          (s.taskId === input.task.taskId || s.handSessionId === input.task.activeHandSessionId),
      );
      if (warmWriter) {
        sessionDecision = 'reuse-session';
        targetHandSessionId = warmWriter.handSessionId;
      }
    }
  }

  const lines = [
    `# Execution Brief: ${input.task.title}`,
    `- Playbook: ${input.task.playbookName} (${input.task.mode})`,
    `- Revision: rev ${input.revision.rev}`,
    `- Workspace: ${input.workspace.kind} (${input.workspace.branch ?? 'detached'})`,
    '',
    input.revision.specMarkdown.trim(),
  ];
  if (input.previousRevision) {
    lines.push('', `## Follow-up Revision Note (from rev ${input.previousRevision.rev})`);
    lines.push(input.revision.changeNote ?? 'Apply the updated specification above.');
  }
  if (input.playbook?.markdown) {
    const excerpt = input.playbook.markdown.trim().slice(0, 1_200);
    lines.push('', '## Playbook Guidance', excerpt);
  }

  return {
    workspaceDecision,
    sessionDecision,
    targetHandSessionId,
    branchSlug: null,
    executionBrief: lines.join('\n'),
    reasoning: 'Deterministic fallback plan used because Brain CLI preflight was unavailable or invalid.',
  };
}

function buildPreflightPrompt(input: BrainPreflightInput): string {
  const wsList = input.projectWorkspaces.map((w) =>
    `- ${w.workspaceId} | kind=${w.kind} | branch=${w.branch ?? 'detached'} | dirty=${w.dirtyCount} | taskId=${w.taskId ?? 'none'}`,
  );
  const sessList = input.candidateSessions.map((s) =>
    `- ${s.handSessionId} | ws=${s.workspaceId} | role=${s.role} | status=${s.status} | turns=${s.turnCount} | hasConv=${Boolean(s.externalConvId)} | taskId=${s.taskId ?? 'none'} | summary=${(s.lastSummary ?? '').slice(0, 80)}`,
  );

  const parts = [
    'You are the TailAgent Brain scheduler performing a read-only preflight inspection.',
    'Do NOT modify any files. Inspect only the minimal files needed to ground the Execution Brief in real paths and verification commands.',
    '',
    `## Task`,
    `- id: ${input.task.taskId}`,
    `- title: ${input.task.title}`,
    `- mode: ${input.task.mode}`,
    `- playbook: ${input.task.playbookName}`,
    `- rev: ${input.revision.rev}`,
    `- current_workspace: ${input.workspace.workspaceId} (${input.workspace.kind}, branch=${input.workspace.branch ?? 'detached'})`,
    `- project: ${input.project.name} (defaultBranch=${input.project.defaultBranch})`,
    '',
    '## Confirmed Task Markdown',
    input.revision.specMarkdown,
  ];

  if (input.previousRevision) {
    parts.push(
      '',
      `## Previous Revision (rev ${input.previousRevision.rev})`,
      input.previousRevision.specMarkdown.slice(0, 2_000),
    );
  }

  if (input.playbook?.markdown) {
    parts.push(
      '',
      `## Playbook (${input.playbook.name})`,
      input.playbook.markdown.slice(0, 3_000),
    );
  }

  parts.push(
    '',
    '## Project Workspaces',
    ...(wsList.length > 0 ? wsList : ['- (none)']),
    '',
    '## Candidate Hand Sessions',
    ...(sessList.length > 0 ? sessList : ['- (none)']),
    '',
    'Return JSON matching the required schema with:',
    '- workspaceDecision: reuse-main | reuse-worktree | create-worktree',
    '- sessionDecision: reuse-session | new-session',
    '- targetHandSessionId: session id to reuse or null',
    '- branchSlug: short lowercase ASCII slug when creating a worktree, or null',
    '- executionBrief: concrete, grounded instructions referencing real files/commands you verified in this repo',
    '- reasoning: concise justification',
    '- planSteps (optional): refined ordered Plan checklist preserving existing step ids/titles when grounded',
  );

  return parts.join('\n');
}

export class AgyBrainPreflightRunner implements BrainPreflightRunner {
  private readonly runner: HandRunner;
  private readonly timeoutSeconds: number;

  constructor(options: { readonly runner: HandRunner; readonly timeoutSeconds?: number }) {
    this.runner = options.runner;
    this.timeoutSeconds = options.timeoutSeconds ?? 180;
  }

  async plan(input: BrainPreflightInput): Promise<{
    readonly plan: ProposedBrainPlan;
    readonly fallbackUsed: boolean;
    readonly fallbackReason?: string;
  }> {
    const ephemeralId = makeHandSessionId();
    const res = await this.runner.runTurn(
      {
        handSessionId: ephemeralId,
        taskId: input.task.taskId,
        workspacePath: input.workspace.path,
        model: input.brainModel,
        mode: 'plan',
        sandbox: true,
        dangerouslySkipPermissions: false,
        jsonSchema: BRAIN_EXECUTION_PLAN_JSON_SCHEMA,
        timeoutSeconds: this.timeoutSeconds,
        prompt: buildPreflightPrompt(input),
        signal: input.signal,
      },
      () => {},
    );

    if (res.status === 'stopped' || input.signal.aborted) {
      throw new Error('Brain preflight aborted');
    }

    if (res.status !== 'completed') {
      return {
        plan: buildDeterministicFallbackPlan(input),
        fallbackUsed: true,
        fallbackReason: res.errorMessage ?? 'Brain preflight exited with error',
      };
    }

    let candidate: unknown = res.structuredOutput;
    if (candidate === undefined && res.replyText.trim().startsWith('{')) {
      try {
        candidate = JSON.parse(res.replyText.trim());
      } catch {
        candidate = undefined;
      }
    }

    const parsed = parseProposedBrainPlan(candidate);
    if (!parsed) {
      return {
        plan: buildDeterministicFallbackPlan(input),
        fallbackUsed: true,
        fallbackReason: 'Brain preflight did not return valid structured Execution Plan JSON',
      };
    }

    return { plan: parsed, fallbackUsed: false };
  }
}
