import type { AgentStatusEvent, TaskRecord } from './api.ts';

export const DEFAULT_STALE_THRESHOLD_MS = 15 * 60 * 1000;
export const JUST_NOW_THRESHOLD_MS = 45 * 1000;

export type TaskNeedsYouReason = 'approval' | 'blocked' | 'ready_to_merge' | 'draft';

export interface PendingTaskApproval {
  readonly agentMemberId: string;
  readonly peerId: string;
  readonly agentHandle: string;
  readonly approvalId: string;
  readonly toolName: string;
  readonly command?: string;
  readonly reason?: string;
  readonly canApprove: boolean;
}

export interface TaskBoardEntry {
  readonly task: TaskRecord;
  readonly needsYouReason?: TaskNeedsYouReason;
  readonly pendingApproval?: PendingTaskApproval;
}

export interface BucketedTaskBoard {
  readonly needsYou: readonly TaskBoardEntry[];
  readonly inFlight: readonly TaskBoardEntry[];
  readonly completed: readonly TaskBoardEntry[];
}

export interface TaskFreshnessInfo {
  readonly label: string;
  readonly isStale: boolean;
  readonly staleLabel: string | null;
  readonly elapsedMs: number;
}

const ACTIVE_WORKING_STATUSES: ReadonlySet<string> = new Set([
  'dispatching',
  'running',
  'verifying',
  'preflight',
  'scheduled',
  'merging',
]);

const COMPLETED_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'merged',
  'stopped',
  'failed',
  'cancelled',
  'archived',
]);

const NEEDS_YOU_PRIORITY: Readonly<Record<TaskNeedsYouReason, number>> = {
  approval: 0,
  blocked: 1,
  ready_to_merge: 2,
  draft: 3,
};

export function isTaskActivelyWorking(status: string): boolean {
  return ACTIVE_WORKING_STATUSES.has(status);
}

export function extractPendingApprovalsFromAgents(
  workingAgents: readonly AgentStatusEvent[],
): PendingTaskApproval[] {
  const out: PendingTaskApproval[] = [];
  for (const agent of workingAgents) {
    const steps = agent.trace?.steps ?? [];
    for (const step of steps) {
      if (step.kind === 'approval' && step.status === 'waiting' && step.approval) {
        out.push({
          agentMemberId: agent.agentMemberId,
          peerId: agent.peerId,
          agentHandle: agent.agentHandle,
          approvalId: step.approval.approvalId,
          toolName: step.approval.toolName,
          ...(step.approval.command !== undefined ? { command: step.approval.command } : {}),
          ...(step.approval.reason !== undefined ? { reason: step.approval.reason } : {}),
          canApprove: step.approval.canApprove === true,
        });
      }
    }
  }
  return out;
}

function getEffectiveLastActivityAt(task: TaskRecord): number {
  return Number.isFinite(task.lastActivityAt) && task.lastActivityAt > 0
    ? task.lastActivityAt
    : task.updatedAt;
}

export function bucketTasksForBoard(
  tasks: readonly TaskRecord[],
  options?: { readonly workingAgents?: readonly AgentStatusEvent[] },
): BucketedTaskBoard {
  const pendingApprovals = extractPendingApprovalsFromAgents(options?.workingAgents ?? []);
  const usedApprovalIds = new Set<string>();

  const activeCandidates = tasks.filter(
    (task) =>
      task.status === 'awaiting_approval' ||
      task.status === 'queued' ||
      isTaskActivelyWorking(task.status),
  );

  const approvalByTaskId = new Map<string, PendingTaskApproval>();
  // Pass 1: link awaiting_approval tasks first, then tasks matching peerId.
  for (const task of activeCandidates) {
    if (task.status !== 'awaiting_approval') continue;
    const ownerPeer = task.targetPeerId ?? task.ownerPeerId;
    const match = pendingApprovals.find(
      (ap) => !usedApprovalIds.has(ap.approvalId) && ap.peerId === ownerPeer,
    );
    if (match) {
      usedApprovalIds.add(match.approvalId);
      approvalByTaskId.set(task.taskId, match);
    }
  }
  for (const task of activeCandidates) {
    if (approvalByTaskId.has(task.taskId)) continue;
    const ownerPeer = task.targetPeerId ?? task.ownerPeerId;
    const match = pendingApprovals.find(
      (ap) => !usedApprovalIds.has(ap.approvalId) && ap.peerId === ownerPeer,
    );
    if (match) {
      usedApprovalIds.add(match.approvalId);
      approvalByTaskId.set(task.taskId, match);
    }
  }
  // Pass 2: single active room task fallback when agent peerId differs (e.g. local relay).
  if (activeCandidates.length === 1) {
    const soleTask = activeCandidates[0]!;
    if (!approvalByTaskId.has(soleTask.taskId)) {
      const leftover = pendingApprovals.find((ap) => !usedApprovalIds.has(ap.approvalId));
      if (leftover) {
        usedApprovalIds.add(leftover.approvalId);
        approvalByTaskId.set(soleTask.taskId, leftover);
      }
    }
  }

  const needsYou: TaskBoardEntry[] = [];
  const inFlight: TaskBoardEntry[] = [];
  const completed: TaskBoardEntry[] = [];

  for (const task of tasks) {
    const rawStatus: string = task.status;
    const linkedApproval = approvalByTaskId.get(task.taskId);
    const hasBlockedStep = task.planSteps.some((step) => step.status === 'blocked');

    if (rawStatus === 'awaiting_approval' || linkedApproval) {
      needsYou.push({
        task,
        needsYouReason: 'approval',
        ...(linkedApproval ? { pendingApproval: linkedApproval } : {}),
      });
      continue;
    }

    if (COMPLETED_STATUSES.has(rawStatus)) {
      completed.push({ task });
      continue;
    }

    if (rawStatus === 'ready_to_merge') {
      needsYou.push({ task, needsYouReason: 'ready_to_merge' });
      continue;
    }

    if (rawStatus === 'drafting' || rawStatus === 'ready') {
      needsYou.push({ task, needsYouReason: 'draft' });
      continue;
    }

    if (rawStatus === 'blocked' || hasBlockedStep) {
      needsYou.push({ task, needsYouReason: 'blocked' });
      continue;
    }

    inFlight.push({ task });
  }

  needsYou.sort((a, b) => {
    const pa = a.needsYouReason ? NEEDS_YOU_PRIORITY[a.needsYouReason] : 99;
    const pb = b.needsYouReason ? NEEDS_YOU_PRIORITY[b.needsYouReason] : 99;
    if (pa !== pb) return pa - pb;
    return getEffectiveLastActivityAt(b.task) - getEffectiveLastActivityAt(a.task);
  });

  inFlight.sort((a, b) => {
    const diff = getEffectiveLastActivityAt(b.task) - getEffectiveLastActivityAt(a.task);
    if (diff !== 0) return diff;
    return b.task.createdAt - a.task.createdAt;
  });

  completed.sort((a, b) => b.task.updatedAt - a.task.updatedAt);

  return { needsYou, inFlight, completed };
}

export function formatTaskFreshness(input: {
  readonly lastActivityAt: number;
  readonly nowMs: number;
  readonly isWorking: boolean;
  readonly staleThresholdMs?: number;
  readonly locale?: 'en' | 'zh';
}): TaskFreshnessInfo {
  const locale = input.locale ?? 'en';
  const thresholdMs = input.staleThresholdMs ?? DEFAULT_STALE_THRESHOLD_MS;
  const elapsedMs = Math.max(0, input.nowMs - input.lastActivityAt);

  let label: string;
  if (elapsedMs < JUST_NOW_THRESHOLD_MS) {
    label = locale === 'zh' ? '刚刚更新' : 'Updated just now';
  } else if (elapsedMs < 60 * 60 * 1000) {
    const mins = Math.max(1, Math.floor(elapsedMs / 60_000));
    label = locale === 'zh' ? `${mins} 分钟前更新` : `Updated ${mins} min ago`;
  } else if (elapsedMs < 24 * 60 * 60 * 1000) {
    const hours = Math.max(1, Math.floor(elapsedMs / 3_600_000));
    label = locale === 'zh' ? `${hours} 小时前更新` : `Updated ${hours}h ago`;
  } else {
    const days = Math.max(1, Math.floor(elapsedMs / 86_400_000));
    label = locale === 'zh' ? `${days} 天前更新` : `Updated ${days}d ago`;
  }

  const isStale = input.isWorking && elapsedMs >= thresholdMs;
  const staleLabel = isStale
    ? (locale === 'zh' ? '已静默一段时间' : 'no word for a while')
    : null;

  return { label, isStale, staleLabel, elapsedMs };
}

export function formatCompactRelativeAge(
  ts: number,
  nowMs: number,
  locale: 'en' | 'zh' = 'en',
): string {
  const elapsedMs = Math.max(0, nowMs - ts);
  if (elapsedMs < JUST_NOW_THRESHOLD_MS) {
    return locale === 'zh' ? '刚刚' : 'just now';
  }
  if (elapsedMs < 60 * 60 * 1000) {
    const mins = Math.max(1, Math.floor(elapsedMs / 60_000));
    return locale === 'zh' ? `${mins} 分钟前` : `${mins} min ago`;
  }
  if (elapsedMs < 24 * 60 * 60 * 1000) {
    const hours = Math.max(1, Math.floor(elapsedMs / 3_600_000));
    return locale === 'zh' ? `${hours} 小时前` : `${hours}h ago`;
  }
  const days = Math.max(1, Math.floor(elapsedMs / 86_400_000));
  return locale === 'zh' ? `${days} 天前` : `${days}d ago`;
}
