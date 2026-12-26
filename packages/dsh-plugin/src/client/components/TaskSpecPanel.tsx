import { useEffect, useMemo, useState } from 'react';
import {
  Button,
  IconCheckCircleFillRegular,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconChevronRightOutlineRegular,
  IconClockOutlineRegular,
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconPlayOutlineRegular,
  IconPlusOutlineRegular,
  IconSaveOutlineRegular,
  IconSparkleRegular,
  IconStopFillRegular,
  IconWarningOutlineRegular,
  Input,
  MarkdownText,
  Tag,
  type MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type {
  AgentStatusEvent,
  AgentToolApprovalDecision,
  HandSessionRecord,
  PlaybookListResult,
  Room,
  RoomWorkspaceBindingView,
  TaskDetail,
  TaskPlanStep,
  TaskPlanStepStatus,
  TaskRecord,
  TaskRevisionRecord,
  TaskStatus,
} from '../../shared/api.ts';
import { computeTaskPlanProgress, parsePlanStepsFromMarkdown } from '../../shared/plan-progress.ts';
import {
  bucketTasksForBoard,
  formatCompactRelativeAge,
  formatTaskFreshness,
  isTaskActivelyWorking,
  type TaskBoardEntry,
} from '../../shared/task-board.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { TailAgentClientError } from '../transport.ts';
import { computeSimpleLineDiff, formatDurationMMSS, formatTemplate } from '../utils.ts';

interface TaskSpecPanelProps {
  readonly room: Room;
  readonly tasks: readonly TaskRecord[];
  readonly selectedTaskId: string | null;
  readonly taskDetailById: Readonly<Record<string, TaskDetail>>;
  readonly roomWorkspaces: readonly RoomWorkspaceBindingView[];
  readonly handSessions: readonly HandSessionRecord[];
  readonly workingAgents?: readonly AgentStatusEvent[];
  readonly playbooks: PlaybookListResult | null;
  readonly isGuest: boolean;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onSelectTask: (taskId: string | null) => void;
  readonly onLoadDetail: (taskId: string) => Promise<TaskDetail>;
  readonly onCreateTask: (input: {
    readonly roomId: string;
    readonly title: string;
    readonly playbookName: string;
    readonly specMarkdown: string;
    readonly workspaceId?: string | null;
  }) => Promise<TaskDetail>;
  readonly onReviseTask: (input: {
    readonly taskId: string;
    readonly expectedRev: number;
    readonly specMarkdown: string;
    readonly title?: string;
    readonly playbookName?: string;
    readonly workspaceId?: string | null;
    readonly changeNote?: string | null;
  }) => Promise<{ readonly task: TaskRecord; readonly revision: TaskRevisionRecord }>;
  readonly onRequestMouthIterate: (taskId: string, instruction: string) => Promise<void>;
  readonly onConfirmTask: (taskId: string, expectedRev: number) => Promise<TaskRecord>;
  readonly onCancelTask: (taskId: string) => Promise<TaskRecord>;
  readonly onStopTask: (taskId: string) => Promise<TaskRecord>;
  readonly onUpdatePlanStep?: (input: {
    readonly taskId: string;
    readonly stepId: string;
    readonly status?: TaskPlanStepStatus;
    readonly title?: string;
    readonly evidence?: string | null;
    readonly durationMs?: number | null;
  }) => Promise<TaskRecord>;
  readonly onAddPlanStep?: (input: {
    readonly taskId: string;
    readonly title: string;
    readonly status?: TaskPlanStepStatus;
    readonly evidence?: string;
    readonly addedDynamically?: boolean;
  }) => Promise<TaskRecord>;
  readonly onTriggerBlindReview?: (parentTaskId: string, targetPeerId?: string) => Promise<void>;
  readonly onDecideToolApproval?: (
    roomId: string,
    agentMemberId: string,
    approvalId: string,
    decision: AgentToolApprovalDecision,
  ) => Promise<void>;
  readonly onExecuteTaskMerge?: (taskId: string) => Promise<void>;
}

interface ConflictBannerState {
  readonly expectedRev: number;
  readonly currentRev: number;
  readonly latestMarkdown: string;
  readonly latestTitle: string;
  readonly latestPlaybook: string;
  readonly latestWorkspaceId: string | null;
}

function taskStatusMeta(
  status: TaskStatus,
  t: (key: TailAgentLocaleKey) => string,
): { readonly label: string; readonly tone: 'neutral' | 'info' | 'warning' | 'success' | 'danger' } {
  if (status === 'drafting' || status === 'ready') return { label: t('task.statusDraft'), tone: 'neutral' };
  if (status === 'queued') return { label: t('task.statusQueued'), tone: 'info' };
  if (
    status === 'dispatching' ||
    status === 'running' ||
    status === 'awaiting_approval' ||
    status === 'verifying'
  ) {
    return { label: t('task.statusRunning'), tone: 'warning' };
  }
  if (status === 'completed' || status === 'merged' || status === 'ready_to_merge') {
    return { label: t('task.statusDone'), tone: 'success' };
  }
  return { label: t('task.statusCancelled'), tone: 'danger' };
}

function cardStatusDescriptor(
  entry: TaskBoardEntry,
  t: (key: TailAgentLocaleKey) => string,
): { readonly label: string; readonly toneClass: string } {
  if (entry.needsYouReason === 'approval') {
    return { label: t('task.cardStatusNeedsYou'), toneClass: 'ta-status-amber' };
  }
  if (entry.needsYouReason === 'blocked') {
    return { label: t('task.cardStatusBlocked'), toneClass: 'ta-status-amber' };
  }
  if (entry.needsYouReason === 'ready_to_merge') {
    return { label: t('task.cardStatusReady'), toneClass: 'ta-status-green' };
  }
  if (entry.needsYouReason === 'draft') {
    return { label: t('task.cardStatusDraft'), toneClass: 'ta-status-muted' };
  }
  const status = entry.task.status;
  if (isTaskActivelyWorking(status)) {
    return { label: t('task.cardStatusWorking'), toneClass: 'ta-status-blue' };
  }
  if (status === 'queued') {
    return { label: t('task.cardStatusQueued'), toneClass: 'ta-status-blue' };
  }
  if (status === 'completed' || status === 'merged') {
    return { label: t('task.cardStatusDone'), toneClass: 'ta-status-green' };
  }
  if (status === 'failed') {
    return { label: t('task.cardStatusFailed'), toneClass: 'ta-status-red' };
  }
  if (status === 'stopped') {
    return { label: t('task.cardStatusStopped'), toneClass: 'ta-status-amber' };
  }
  return { label: t('task.cardStatusCancelled'), toneClass: 'ta-status-muted' };
}

function cardLiveHeadline(
  entry: TaskBoardEntry,
  t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string,
): string {
  const { task, needsYouReason, pendingApproval } = entry;
  if (needsYouReason === 'approval' && pendingApproval) {
    const toolLabel = pendingApproval.command
      ? `${pendingApproval.toolName}: ${pendingApproval.command}`
      : pendingApproval.toolName;
    return formatTemplate(t('task.approvalWaitingHeadline'), { tool: toolLabel });
  }
  if (task.statusSummary && task.statusSummary.trim()) {
    return task.statusSummary.trim();
  }
  if (needsYouReason === 'ready_to_merge') {
    return t('task.readyToMergeHeadline');
  }
  if (needsYouReason === 'draft') {
    return formatTemplate(t('task.draftHeadline'), { rev: task.currentRev });
  }
  if (task.status === 'queued') {
    return t('task.queuedHeadline');
  }
  if (task.summary && task.summary.trim()) {
    return task.summary.trim();
  }
  if (task.errorMessage && task.errorMessage.trim()) {
    return task.errorMessage.trim();
  }
  return '';
}

function formatStepDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.max(1, Math.round(durationMs))}ms`;
  const totalSecs = durationMs / 1000;
  if (totalSecs < 60) {
    return totalSecs < 10 ? `${totalSecs.toFixed(1)}s` : `${Math.round(totalSecs)}s`;
  }
  const mins = Math.floor(totalSecs / 60);
  const secs = Math.round(totalSecs % 60);
  return `${mins}m ${secs}s`;
}

function defaultSpecTemplate(playbookName: string, workspaceLabel: string): string {
  return [
    '## Goal',
    'Describe the user outcome clearly without inventing unverified file paths.',
    '',
    '## Playbook',
    `- ${playbookName}`,
    '',
    '## Target Workspace',
    `- ${workspaceLabel || '(bind a workspace to this room)'}`,
    '',
    '## Plan',
    '- [ ] Inspect relevant subsystem and confirm constraints',
    '- [ ] Implement minimal scoped change',
    '- [ ] Verify behavior on the real surface',
  ].join('\n');
}

function defaultModeForStatus(status: TaskStatus): 'plan' | 'preview' {
  return status === 'drafting' || status === 'ready' ? 'preview' : 'plan';
}

function PlanStatusIcon({ status }: { readonly status: TaskPlanStepStatus }) {
  if (status === 'done') {
    return (
      <span className="ta-plan-icon ta-plan-icon-done" aria-hidden="true">
        <IconCheckCircleFillRegular size={14} />
      </span>
    );
  }
  if (status === 'in_progress') {
    return <span className="ta-plan-icon ta-plan-icon-running" aria-hidden="true" />;
  }
  if (status === 'blocked') {
    return (
      <span className="ta-plan-icon ta-plan-icon-blocked" aria-hidden="true">
        <IconWarningOutlineRegular size={13} />
      </span>
    );
  }
  if (status === 'skipped') {
    return <span className="ta-plan-icon ta-plan-icon-skipped" aria-hidden="true">—</span>;
  }
  return <span className="ta-plan-icon ta-plan-icon-pending" aria-hidden="true" />;
}

function CardStepGlyph({ status }: { readonly status: TaskPlanStepStatus }) {
  if (status === 'done') {
    return (
      <span className="ta-card-step-glyph ta-card-step-glyph-done" aria-hidden="true">
        <IconCheckOutlineRegular size={12} />
      </span>
    );
  }
  if (status === 'in_progress') {
    return <span className="ta-card-step-dot-active" aria-hidden="true" />;
  }
  if (status === 'blocked') {
    return (
      <span className="ta-card-step-glyph ta-card-step-glyph-blocked" aria-hidden="true">
        <IconWarningOutlineRegular size={12} />
      </span>
    );
  }
  if (status === 'skipped') {
    return <span className="ta-card-step-glyph ta-card-step-glyph-skipped" aria-hidden="true">—</span>;
  }
  return <span className="ta-card-step-ring-pending" aria-hidden="true" />;
}

function CompletedStatusGlyph({ status }: { readonly status: TaskStatus }) {
  if (status === 'completed' || status === 'merged') {
    return (
      <span className="ta-card-step-glyph ta-card-step-glyph-done" aria-hidden="true">
        <IconCheckOutlineRegular size={12} />
      </span>
    );
  }
  if (status === 'failed' || status === 'stopped') {
    return (
      <span className="ta-card-step-glyph ta-card-step-glyph-blocked" aria-hidden="true">
        <IconWarningOutlineRegular size={12} />
      </span>
    );
  }
  return <span className="ta-card-step-glyph ta-card-step-glyph-skipped" aria-hidden="true">—</span>;
}

export function TaskSpecPanel({
  room,
  tasks,
  selectedTaskId,
  taskDetailById,
  roomWorkspaces,
  handSessions,
  workingAgents = [],
  playbooks,
  isGuest,
  t,
  onSelectTask,
  onLoadDetail,
  onCreateTask,
  onReviseTask,
  onRequestMouthIterate,
  onConfirmTask,
  onCancelTask,
  onStopTask,
  onUpdatePlanStep,
  onAddPlanStep,
  onTriggerBlindReview,
  onDecideToolApproval,
  onExecuteTaskMerge,
}: TaskSpecPanelProps) {
  // Default mode is the calm multi-card overview (`effectiveSelectedId === null`).
  const effectiveSelectedId =
    selectedTaskId && tasks.some((item) => item.taskId === selectedTaskId)
      ? selectedTaskId
      : null;

  const selectedTask = effectiveSelectedId
    ? tasks.find((item) => item.taskId === effectiveSelectedId) ?? null
    : null;
  const detail = effectiveSelectedId ? taskDetailById[effectiveSelectedId] ?? null : null;

  const uiLocale: 'en' | 'zh' = t('task.updatedJustNow') === '刚刚更新' ? 'zh' : 'en';

  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newPlaybook, setNewPlaybook] = useState('investigation');
  const [newWorkspaceId, setNewWorkspaceId] = useState<string>(roomWorkspaces[0]?.workspaceId ?? '');
  const [newSpec, setNewSpec] = useState(() =>
    defaultSpecTemplate('investigation', roomWorkspaces[0] ? `${roomWorkspaces[0].projectName} (${roomWorkspaces[0].workspace.kind})` : ''),
  );
  const [submitting, setSubmitting] = useState(false);
  const [completedExpanded, setCompletedExpanded] = useState(false);

  const [mode, setMode] = useState<'plan' | 'preview' | 'edit' | 'diff'>(() =>
    selectedTask ? defaultModeForStatus(selectedTask.status) : 'preview',
  );
  const [viewedRev, setViewedRev] = useState<number | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editPlaybook, setEditPlaybook] = useState('');
  const [editWorkspaceId, setEditWorkspaceId] = useState<string>('');
  const [editMarkdown, setEditMarkdown] = useState('');
  const [editChangeNote, setEditChangeNote] = useState('');
  const [editBaseRev, setEditBaseRev] = useState<number>(1);
  const [conflict, setConflict] = useState<ConflictBannerState | null>(null);
  const [mouthPrompt, setMouthPrompt] = useState('');
  const [expandedStepIds, setExpandedStepIds] = useState<ReadonlySet<string>>(() => new Set());
  const [newStepTitle, setNewStepTitle] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [boardNowMs, setBoardNowMs] = useState(() => Date.now());

  const markdownLabels = useMemo<MarkdownLabels>(
    () => ({
      code: {
        copyLabel: t('common.copy'),
        copiedLabel: t('common.copied'),
        toolbarLabels: {
          codeLabel: t('msg.codeTitle'),
          wrapLabel: t('msg.codeWrap'),
          unwrapLabel: t('msg.codeUnwrap'),
        },
      },
      footnotes: t('msg.footnotes'),
    }),
    [t],
  );

  useEffect(() => {
    if (effectiveSelectedId && !taskDetailById[effectiveSelectedId]) {
      void onLoadDetail(effectiveSelectedId).catch(() => {});
    }
  }, [effectiveSelectedId, taskDetailById, onLoadDetail]);

  useEffect(() => {
    if (!selectedTask) return;
    setMode(defaultModeForStatus(selectedTask.status));
    setExpandedStepIds(new Set());
  }, [selectedTask?.taskId]);

  useEffect(() => {
    if (!detail) return;
    setViewedRev(detail.task.currentRev);
    setConflict(null);
  }, [detail?.task.taskId, detail?.task.currentRev]);

  useEffect(() => {
    if (creating && !newWorkspaceId && roomWorkspaces[0]) {
      setNewWorkspaceId(roomWorkspaces[0].workspaceId);
    }
  }, [creating, newWorkspaceId, roomWorkspaces]);

  // Live 30s tick for freshness labels & amber stale detection on the overview board.
  useEffect(() => {
    setBoardNowMs(Date.now());
    const timer = window.setInterval(() => setBoardNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [room.roomId]);

  const isRunning = Boolean(selectedTask && isTaskActivelyWorking(selectedTask.status));

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning, selectedTask?.taskId]);

  const board = useMemo(
    () => bucketTasksForBoard(tasks, { workingAgents }),
    [tasks, workingAgents],
  );

  const playbookOptions = playbooks?.playbooks?.length
    ? playbooks.playbooks.map((p) => p.name)
    : ['investigation', 'quick-research', 'bug-fix', 'feature', 'refactoring', 'multi-phase-plan', 'shipping'];

  const latestRevision = detail?.revisions.at(-1) ?? null;
  const activeRevision =
    detail?.revisions.find((r) => r.rev === viewedRev) ?? latestRevision;
  const prevRevision =
    activeRevision && detail
      ? detail.revisions.find((r) => r.rev === activeRevision.rev - 1) ?? null
      : null;

  const diffLines = useMemo(() => {
    if (!activeRevision || !prevRevision) return [];
    return computeSimpleLineDiff(prevRevision.specMarkdown, activeRevision.specMarkdown);
  }, [activeRevision?.specMarkdown, prevRevision?.specMarkdown]);

  const planSteps: readonly TaskPlanStep[] = selectedTask?.planSteps ?? [];
  const planProgress = useMemo(() => computeTaskPlanProgress(planSteps), [planSteps]);
  const draftDetectedCount = useMemo(() => {
    if (mode === 'edit') return parsePlanStepsFromMarkdown(editMarkdown).length;
    if (creating) return parsePlanStepsFromMarkdown(newSpec).length;
    return planSteps.length;
  }, [mode, editMarkdown, creating, newSpec, planSteps.length]);

  const liveStepCount = useMemo(
    () => workingAgents.reduce((sum, a) => sum + (a.trace?.steps.length ?? 0), 0),
    [workingAgents],
  );

  const elapsedSecs = selectedTask
    ? Math.max(0, Math.floor(((isRunning ? nowMs : selectedTask.updatedAt) - selectedTask.createdAt) / 1000))
    : 0;

  const startEdit = () => {
    if (!detail || !latestRevision) return;
    setEditTitle(detail.task.title);
    setEditPlaybook(detail.task.playbookName);
    setEditWorkspaceId(detail.task.workspaceId ?? '');
    setEditMarkdown(latestRevision.specMarkdown);
    setEditChangeNote('');
    setEditBaseRev(detail.task.currentRev);
    setConflict(null);
    setMode('edit');
  };

  const handleConflictError = (err: unknown): boolean => {
    if (!(err instanceof TailAgentClientError) || err.code !== 'REVISION_CONFLICT') return false;
    const d = err.details ?? {};
    const latestRevObj = d.latestRevision as TaskRevisionRecord | undefined;
    const latestTaskObj = d.task as TaskRecord | undefined;
    const currentRev = typeof d.currentRev === 'number' ? d.currentRev : (latestTaskObj?.currentRev ?? editBaseRev + 1);
    setConflict({
      expectedRev: editBaseRev,
      currentRev,
      latestMarkdown: latestRevObj?.specMarkdown ?? '',
      latestTitle: latestTaskObj?.title ?? editTitle,
      latestPlaybook: latestTaskObj?.playbookName ?? editPlaybook,
      latestWorkspaceId: latestTaskObj?.workspaceId ?? null,
    });
    return true;
  };

  const handleCreate = async () => {
    if (!newTitle.trim() || !newSpec.trim()) return;
    setSubmitting(true);
    try {
      const created = await onCreateTask({
        roomId: room.roomId,
        title: newTitle.trim(),
        playbookName: newPlaybook,
        specMarkdown: newSpec.trim(),
        workspaceId: newWorkspaceId || null,
      });
      setCreating(false);
      setNewTitle('');
      onSelectTask(created.task.taskId);
      setMode('preview');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveRevision = async (overrideExpectedRev?: number) => {
    if (!detail) return;
    const targetRev = overrideExpectedRev ?? editBaseRev;
    setSubmitting(true);
    try {
      await onReviseTask({
        taskId: detail.task.taskId,
        expectedRev: targetRev,
        title: editTitle.trim() || detail.task.title,
        playbookName: editPlaybook.trim() || detail.task.playbookName,
        workspaceId: editWorkspaceId || null,
        specMarkdown: editMarkdown.trim(),
        changeNote: editChangeNote.trim() || null,
      });
      setConflict(null);
      setMode('preview');
    } catch (err) {
      if (!handleConflictError(err)) {
        throw err;
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleLoadLatestFromConflict = async () => {
    if (!detail) return;
    const refreshed = await onLoadDetail(detail.task.taskId);
    const latest = refreshed.revisions.at(-1);
    if (latest) {
      setEditTitle(refreshed.task.title);
      setEditPlaybook(refreshed.task.playbookName);
      setEditWorkspaceId(refreshed.task.workspaceId ?? '');
      setEditMarkdown(latest.specMarkdown);
      setEditBaseRev(refreshed.task.currentRev);
    }
    setConflict(null);
  };

  const handleConfirm = async () => {
    if (!detail) return;
    setSubmitting(true);
    try {
      await onConfirmTask(detail.task.taskId, detail.task.currentRev);
      setMode('plan');
    } catch (err) {
      handleConflictError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickConfirmCard = async (task: TaskRecord) => {
    setSubmitting(true);
    try {
      await onConfirmTask(task.taskId, task.currentRev);
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickApprovalCard = async (
    entry: TaskBoardEntry,
    decision: AgentToolApprovalDecision,
  ) => {
    const ap = entry.pendingApproval;
    if (!ap || !onDecideToolApproval) return;
    setSubmitting(true);
    try {
      await onDecideToolApproval(room.roomId, ap.agentMemberId, ap.approvalId, decision);
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickMergeCard = async (task: TaskRecord) => {
    if (!onExecuteTaskMerge) return;
    setSubmitting(true);
    try {
      await onExecuteTaskMerge(task.taskId);
    } finally {
      setSubmitting(false);
    }
  };

  const handleMouthIterate = async () => {
    if (!detail || !mouthPrompt.trim()) return;
    setSubmitting(true);
    try {
      await onRequestMouthIterate(detail.task.taskId, mouthPrompt.trim());
      setMouthPrompt('');
    } finally {
      setSubmitting(false);
    }
  };

  const toggleExpandStep = (stepId: string) => {
    setExpandedStepIds((prev) => {
      const next = new Set(prev);
      if (next.has(stepId)) next.delete(stepId);
      else next.add(stepId);
      return next;
    });
  };

  const handleToggleStepDone = async (step: TaskPlanStep) => {
    if (!selectedTask || !onUpdatePlanStep || isGuest || isTerminal) return;
    const nextStatus: TaskPlanStepStatus = step.status === 'done' ? 'pending' : 'done';
    setSubmitting(true);
    try {
      await onUpdatePlanStep({
        taskId: selectedTask.taskId,
        stepId: step.id,
        status: nextStatus,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddStep = async () => {
    if (!selectedTask || !onAddPlanStep || !newStepTitle.trim() || isGuest || isTerminal) return;
    setSubmitting(true);
    try {
      await onAddPlanStep({
        taskId: selectedTask.taskId,
        title: newStepTitle.trim(),
        status: 'pending',
        addedDynamically: true,
      });
      setNewStepTitle('');
    } finally {
      setSubmitting(false);
    }
  };

  const renderBoardCard = (entry: TaskBoardEntry, isNeedsYou: boolean) => {
    const { task, needsYouReason, pendingApproval } = entry;
    const statusDesc = cardStatusDescriptor(entry, t);
    const headline = cardLiveHeadline(entry, t);
    const prog = computeTaskPlanProgress(task.planSteps);
    const freshness = formatTaskFreshness({
      lastActivityAt: task.lastActivityAt || task.updatedAt,
      nowMs: boardNowMs,
      isWorking: isTaskActivelyWorking(task.status),
      locale: uiLocale,
    });
    const hasWorkspace = Boolean(
      task.workspaceId && roomWorkspaces.some((b) => b.workspaceId === task.workspaceId),
    );
    const donePct = prog.activeTotal > 0 ? Math.min(100, (prog.doneCount / prog.activeTotal) * 100) : 0;
    const activePct =
      prog.activeTotal > 0 && prog.inProgressCount > 0 && donePct < 100
        ? Math.min(100 - donePct, Math.max(6, (prog.inProgressCount / prog.activeTotal) * 45))
        : 0;

    return (
      <article
        key={task.taskId}
        className={`ta-inflight-card${isNeedsYou ? ' ta-inflight-card-needs-you' : ''}`}
        data-testid={`ta-inflight-card-${task.taskId}`}
      >
        <button
          type="button"
          className="ta-inflight-card-head"
          data-testid={`ta-task-card-open-${task.taskId}`}
          onClick={() => {
            setCreating(false);
            onSelectTask(task.taskId);
          }}
        >
          <div className="ta-inflight-card-title-row">
            <span className="ta-inflight-card-title">{task.title}</span>
            <span className={`ta-inflight-card-status ${statusDesc.toneClass}`}>
              {statusDesc.label}
            </span>
          </div>
          {headline && <div className="ta-inflight-card-summary">{headline}</div>}
        </button>

        {prog.activeTotal > 0 && (
          <div className="ta-card-progress-track" aria-hidden="true">
            <span className="ta-card-progress-done" style={{ width: `${donePct}%` }} />
            {activePct > 0 && (
              <span className="ta-card-progress-active" style={{ width: `${activePct}%` }} />
            )}
          </div>
        )}

        {task.planSteps.length > 0 && (
          <div className="ta-card-steps">
            {task.planSteps.map((step) => (
              <div
                key={step.id}
                className={`ta-card-step-row ta-card-step-${step.status}`}
              >
                <CardStepGlyph status={step.status} />
                <span className="ta-card-step-text">{step.title}</span>
              </div>
            ))}
          </div>
        )}

        <div className="ta-card-footer">
          <span className="ta-card-freshness">{freshness.label}</span>
          {freshness.isStale && freshness.staleLabel && (
            <>
              <span className="ta-card-footer-sep" aria-hidden="true">·</span>
              <span
                className="ta-card-stale-label"
                data-testid={`ta-card-stale-${task.taskId}`}
              >
                {freshness.staleLabel}
              </span>
            </>
          )}
        </div>

        {isNeedsYou && (
          <div className="ta-card-actions">
            {needsYouReason === 'approval' && pendingApproval && !isGuest && pendingApproval.canApprove && onDecideToolApproval && (
              <>
                <button
                  type="button"
                  className="ta-card-action-btn ta-card-action-btn-success"
                  data-testid={`ta-card-allow-${task.taskId}`}
                  disabled={submitting}
                  onClick={() => void handleQuickApprovalCard(entry, 'allow').catch(() => {})}
                >
                  <IconCheckOutlineRegular size={11} />
                  <span>{t('cot.allow')}</span>
                </button>
                <button
                  type="button"
                  className="ta-card-action-btn"
                  data-testid={`ta-card-deny-${task.taskId}`}
                  disabled={submitting}
                  onClick={() => void handleQuickApprovalCard(entry, 'deny').catch(() => {})}
                >
                  <IconCloseOutlineRegular size={11} />
                  <span>{t('cot.deny')}</span>
                </button>
              </>
            )}
            {needsYouReason === 'draft' && !isGuest && room.closedAt === null && (
              <button
                type="button"
                className="ta-card-action-btn ta-card-action-btn-accent"
                data-testid={`ta-card-confirm-${task.taskId}`}
                disabled={submitting || !hasWorkspace}
                onClick={() => void handleQuickConfirmCard(task).catch(() => {})}
              >
                <IconPlayOutlineRegular size={10} />
                <span>{t('task.confirmDispatch')}</span>
              </button>
            )}
            {needsYouReason === 'ready_to_merge' && !isGuest && onExecuteTaskMerge && (
              <button
                type="button"
                className="ta-card-action-btn ta-card-action-btn-success"
                data-testid={`ta-card-merge-${task.taskId}`}
                disabled={submitting}
                onClick={() => void handleQuickMergeCard(task).catch(() => {})}
              >
                <IconCheckOutlineRegular size={11} />
                <span>{t('task.mergeBtn')}</span>
              </button>
            )}
            {needsYouReason === 'blocked' && (
              <button
                type="button"
                className="ta-card-action-btn"
                data-testid={`ta-card-inspect-${task.taskId}`}
                onClick={() => onSelectTask(task.taskId)}
              >
                <span>{t('task.inspectBtn')}</span>
              </button>
            )}
          </div>
        )}
      </article>
    );
  };

  const workspaceBoundForTask = Boolean(
    selectedTask?.workspaceId && roomWorkspaces.some((b) => b.workspaceId === selectedTask.workspaceId),
  );
  const isTerminal = Boolean(
    selectedTask &&
    (selectedTask.status === 'merged' ||
      selectedTask.status === 'cancelled' ||
      selectedTask.status === 'archived'),
  );
  const isDraftState = Boolean(selectedTask && (selectedTask.status === 'drafting' || selectedTask.status === 'ready'));
  const canConfirm = Boolean(
    !isGuest &&
    selectedTask &&
    !isTerminal &&
    !isRunning &&
    workspaceBoundForTask &&
    latestRevision?.specMarkdown.trim() &&
    (selectedTask.status === 'drafting' ||
      selectedTask.status === 'ready' ||
      selectedTask.status === 'stopped' ||
      selectedTask.status === 'failed' ||
      selectedTask.status === 'completed'),
  );
  const activeHandSession = selectedTask?.activeHandSessionId
    ? handSessions.find((s) => s.handSessionId === selectedTask.activeHandSessionId) ?? null
    : null;
  const boundWorkspace = selectedTask?.workspaceId
    ? roomWorkspaces.find((b) => b.workspaceId === selectedTask.workspaceId) ?? null
    : null;

  return (
    <div className="ta-task-panel" data-testid="ta-task-panel">
      {isGuest && (
        <div className="ta-inline-hint-banner">{t('room.guestReadOnlyHint')}</div>
      )}

      {creating ? (
        <div className="ta-task-create-form" data-testid="ta-task-create-form">
          <div className="ta-task-back-bar">
            <button
              type="button"
              className="ta-task-back-btn"
              onClick={() => setCreating(false)}
            >
              <IconChevronLeftOutlineRegular size={13} />
              <span>{t('task.backToOverview')}</span>
            </button>
          </div>
          <div className="ta-field">
            <label className="ta-field-label" htmlFor="ta-new-task-title">{t('task.titleLabel')}</label>
            <Input
              id="ta-new-task-title"
              data-testid="ta-new-task-title"
              value={newTitle}
              placeholder={t('task.titlePlaceholder')}
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </div>
          <div className="ta-form-two-col">
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-new-task-playbook">{t('task.playbookLabel')}</label>
              <select
                id="ta-new-task-playbook"
                className="ta-select"
                value={newPlaybook}
                onChange={(e) => setNewPlaybook(e.target.value)}
              >
                {playbookOptions.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            </div>
            <div className="ta-field">
              <label className="ta-field-label" htmlFor="ta-new-task-ws">{t('task.workspaceLabel')}</label>
              <select
                id="ta-new-task-ws"
                className="ta-select"
                value={newWorkspaceId}
                onChange={(e) => setNewWorkspaceId(e.target.value)}
              >
                <option value="">{t('task.workspaceNone')}</option>
                {roomWorkspaces.map((b) => (
                  <option key={b.workspaceId} value={b.workspaceId}>
                    {b.projectName} ({b.workspace.kind}{b.workspace.branch ? ` · ${b.workspace.branch}` : ''})
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="ta-field">
            <div className="ta-field-label-row">
              <label className="ta-field-label" htmlFor="ta-new-task-spec">{t('task.specLabel')}</label>
              {draftDetectedCount > 0 && (
                <span className="ta-plan-detected-chip">
                  {formatTemplate(t('task.planDetectedChip'), { count: draftDetectedCount })}
                </span>
              )}
            </div>
            <textarea
              id="ta-new-task-spec"
              data-testid="ta-new-task-spec"
              className="ta-task-textarea"
              rows={9}
              value={newSpec}
              onChange={(e) => setNewSpec(e.target.value)}
            />
          </div>
          <div className="ta-card-footer-row">
            <Button variant="ghost" size="sm" onClick={() => setCreating(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              data-testid="ta-new-task-submit"
              disabled={submitting || !newTitle.trim() || !newSpec.trim()}
              onClick={() => void handleCreate().catch(() => {})}
            >
              {t('task.createSubmit')}
            </Button>
          </div>
        </div>
      ) : !selectedTask ? (
        <div className="ta-inflight-board" data-testid="ta-inflight-board">
          {!isGuest && room.closedAt === null && (
            <div className="ta-board-top">
              <button
                type="button"
                className="ta-board-new-btn"
                data-testid="ta-new-task-btn"
                onClick={() => setCreating(true)}
              >
                <IconPlusOutlineRegular size={12} />
                <span>{t('task.newBtn')}</span>
              </button>
            </div>
          )}

          {tasks.length === 0 ? (
            <div className="ta-empty-hint">{t('room.noTasksYet')}</div>
          ) : (
            <>
              {board.needsYou.length > 0 && (
                <section className="ta-board-section ta-board-section-needs-you" data-testid="ta-bucket-needs-you">
                  <div className="ta-board-section-head ta-board-section-head-warm">
                    {formatTemplate(t('task.bucketNeedsYou'), { count: board.needsYou.length })}
                  </div>
                  <div className="ta-inflight-stack">
                    {board.needsYou.map((entry) => renderBoardCard(entry, true))}
                  </div>
                </section>
              )}

              {board.inFlight.length > 0 && (
                <section className="ta-board-section" data-testid="ta-bucket-in-flight">
                  {board.needsYou.length > 0 && (
                    <div className="ta-board-section-head">
                      {formatTemplate(t('task.bucketInFlight'), { count: board.inFlight.length })}
                    </div>
                  )}
                  <div className="ta-inflight-stack">
                    {board.inFlight.map((entry) => renderBoardCard(entry, false))}
                  </div>
                </section>
              )}

              {board.completed.length > 0 && (
                <section className="ta-completed-section" data-testid="ta-bucket-completed">
                  <button
                    type="button"
                    className="ta-completed-toggle"
                    data-testid="ta-completed-toggle"
                    aria-expanded={completedExpanded}
                    onClick={() => setCompletedExpanded((v) => !v)}
                  >
                    {completedExpanded ? (
                      <IconChevronDownOutlineRegular size={12} />
                    ) : (
                      <IconChevronRightOutlineRegular size={12} />
                    )}
                    <span>{formatTemplate(t('task.bucketCompleted'), { count: board.completed.length })}</span>
                  </button>
                  {completedExpanded && (
                    <div className="ta-completed-list">
                      {board.completed.map(({ task }) => {
                        const prog = computeTaskPlanProgress(task.planSteps);
                        const age = formatCompactRelativeAge(task.updatedAt, boardNowMs, uiLocale);
                        return (
                          <button
                            key={task.taskId}
                            type="button"
                            className="ta-completed-row"
                            data-testid={`ta-completed-row-${task.taskId}`}
                            onClick={() => onSelectTask(task.taskId)}
                          >
                            <CompletedStatusGlyph status={task.status} />
                            <span className="ta-completed-row-title">{task.title}</span>
                            <span className="ta-completed-row-meta">
                              {prog.activeTotal > 0 ? `${prog.doneCount}/${prog.activeTotal}` : ''}
                              {prog.activeTotal > 0 ? ' · ' : ''}
                              {age}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      ) : (
        <div className="ta-task-detail" data-testid="ta-task-detail">
          <div className="ta-task-back-bar">
            <button
              type="button"
              className="ta-task-back-btn"
              data-testid="ta-task-back-btn"
              onClick={() => onSelectTask(null)}
            >
              <IconChevronLeftOutlineRegular size={13} />
              <span>{t('task.backToOverview')}</span>
            </button>
          </div>

          {/* Quantified Plan-First Progress Header */}
          <div className="ta-plan-progress-card" data-testid="ta-plan-progress-card">
            <div className="ta-task-detail-title">{selectedTask.title}</div>
            {selectedTask.statusSummary && (
              <div className="ta-inflight-card-summary" data-testid="ta-detail-status-summary">
                {selectedTask.statusSummary}
              </div>
            )}
            <div className="ta-chip-row">
              {(() => {
                const meta = taskStatusMeta(selectedTask.status, t);
                return <Tag tone={meta.tone}>{meta.label}</Tag>;
              })()}
              <Tag tone="info">{selectedTask.playbookName}</Tag>
              {boundWorkspace && (
                <Tag tone={boundWorkspace.workspace.kind === 'main' ? 'neutral' : 'warning'}>
                  {boundWorkspace.workspace.kind} · {boundWorkspace.workspace.branch ?? 'detached'}
                </Tag>
              )}
              {selectedTask.headSha && <Tag tone="neutral">{selectedTask.headSha.slice(0, 7)}</Tag>}
              {selectedTask.reviewVerdict && (
                <Tag tone={selectedTask.reviewVerdict === 'approved' ? 'success' : 'danger'}>
                  {selectedTask.blindReviewVerified ? `${selectedTask.reviewVerdict} (blind)` : selectedTask.reviewVerdict}
                </Tag>
              )}
              {selectedTask.mergeCommitSha && (
                <Tag tone="success">
                  {formatTemplate(t('task.mergedBadge'), { sha: selectedTask.mergeCommitSha.slice(0, 7) })}
                </Tag>
              )}
            </div>

            {planProgress.activeTotal > 0 && planProgress.percent !== null ? (
              <div className="ta-plan-meter">
                <div className="ta-plan-meter-row">
                  <strong className="ta-plan-meter-label" data-testid="ta-plan-progress-summary">
                    {formatTemplate(t('task.planHeader'), {
                      done: planProgress.doneCount,
                      total: planProgress.activeTotal,
                      percent: planProgress.percent,
                    })}
                  </strong>
                  <div className="ta-chip-row">
                    {planProgress.addedCount > 0 && (
                      <Tag tone="info" data-testid="ta-plan-added-count">
                        {formatTemplate(t('task.planAddedBadge'), { count: planProgress.addedCount })}
                      </Tag>
                    )}
                    {planProgress.blockedCount > 0 && (
                      <Tag tone="danger">
                        {formatTemplate(t('task.planBlockedCount'), { count: planProgress.blockedCount })}
                      </Tag>
                    )}
                    {planProgress.skippedCount > 0 && (
                      <Tag tone="neutral">
                        {formatTemplate(t('task.planSkippedCount'), { count: planProgress.skippedCount })}
                      </Tag>
                    )}
                    <span className="ta-plan-elapsed">
                      <IconClockOutlineRegular size={11} />
                      {formatDurationMMSS(elapsedSecs)}
                    </span>
                  </div>
                </div>
                <div className="ta-plan-progress-track" role="progressbar" aria-valuenow={planProgress.percent} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className={`ta-plan-progress-fill${planProgress.blockedCount > 0 ? ' ta-has-blocked' : planProgress.percent === 100 ? ' ta-complete' : ''}`}
                    style={{ width: `${planProgress.percent}%` }}
                  />
                </div>
              </div>
            ) : (
              <div className="ta-plan-no-plan-row" data-testid="ta-plan-no-percent">
                <Tag tone="neutral">{t('task.planNoPlanStatus')}</Tag>
                <span className="ta-plan-elapsed">
                  <IconClockOutlineRegular size={11} />
                  {formatTemplate(t('task.planElapsed'), { time: formatDurationMMSS(elapsedSecs) })}
                </span>
                {isRunning && liveStepCount > 0 && (
                  <span className="ta-mono-muted">
                    {formatTemplate(t('task.planLiveSteps'), { count: liveStepCount })}
                  </span>
                )}
              </div>
            )}

            {activeHandSession && (
              <div className="ta-task-session-line">
                <span className="ta-mono-muted">
                  {activeHandSession.handSessionId.slice(0, 12)}
                  {activeHandSession.externalConvId ? ` · conv:${activeHandSession.externalConvId.slice(0, 8)}` : ''}
                </span>
              </div>
            )}
            {selectedTask.errorMessage && (
              <div className="ta-form-error">{selectedTask.errorMessage}</div>
            )}
          </div>

          {selectedTask.status === 'queued' && (
            <div className="ta-info-banner" data-testid="ta-task-queued-banner">
              <span>{t('task.queuedBanner')}</span>
            </div>
          )}

          {conflict && (
            <div className="ta-conflict-banner" data-testid="ta-task-conflict-banner">
              <div className="ta-conflict-head">
                <IconWarningOutlineRegular size={14} />
                <strong>{t('task.conflictTitle')}</strong>
              </div>
              <div className="ta-conflict-desc">
                {formatTemplate(t('task.conflictDesc'), {
                  expected: conflict.expectedRev,
                  current: conflict.currentRev,
                })}
              </div>
              <div className="ta-chip-row">
                <Button variant="outline" size="sm" onClick={() => void handleLoadLatestFromConflict()}>
                  {formatTemplate(t('task.conflictLoadLatest'), { current: conflict.currentRev })}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void handleSaveRevision(conflict.currentRev).catch(() => {})}
                >
                  {formatTemplate(t('task.conflictForceSave'), { next: conflict.currentRev + 1 })}
                </Button>
              </div>
            </div>
          )}

          <div className="ta-task-toolbar">
            <div className="ta-seg-row" style={{ flex: '1 1 auto' }}>
              {!isDraftState && (
                <button
                  type="button"
                  data-testid="ta-task-mode-plan"
                  className={`ta-seg-btn${mode === 'plan' ? ' ta-active' : ''}`}
                  onClick={() => setMode('plan')}
                >
                  {t('task.modePlan')}
                </button>
              )}
              <button
                type="button"
                data-testid="ta-task-mode-preview"
                className={`ta-seg-btn${mode === 'preview' ? ' ta-active' : ''}`}
                onClick={() => setMode('preview')}
              >
                {isDraftState ? t('task.modePreview') : t('task.modeSpec')}
              </button>
              <button
                type="button"
                data-testid="ta-task-mode-edit"
                className={`ta-seg-btn${mode === 'edit' ? ' ta-active' : ''}`}
                disabled={isGuest || isTerminal}
                onClick={startEdit}
              >
                <IconEditOutlineRegular size={11} /> {t('task.modeEdit')}
              </button>
              <button
                type="button"
                data-testid="ta-task-mode-diff"
                className={`ta-seg-btn${mode === 'diff' ? ' ta-active' : ''}`}
                onClick={() => setMode('diff')}
              >
                {t('task.modeDiff')}
              </button>
            </div>

            {detail && detail.revisions.length > 0 && mode !== 'plan' && (
              <select
                className="ta-select ta-rev-select"
                data-testid="ta-task-rev-select"
                value={viewedRev ?? detail.task.currentRev}
                onChange={(e) => setViewedRev(Number(e.target.value))}
              >
                {[...detail.revisions].reverse().map((r) => (
                  <option key={r.rev} value={r.rev}>
                    {formatTemplate(t('task.revOption'), { rev: r.rev, author: r.authorKind })}
                  </option>
                ))}
              </select>
            )}
          </div>

          {isDraftState && draftDetectedCount > 0 && (
            <button
              type="button"
              className="ta-plan-detected-banner"
              data-testid="ta-plan-detected-chip"
              onClick={() => setMode(mode === 'plan' ? 'preview' : 'plan')}
            >
              <span>{formatTemplate(t('task.planDetectedChip'), { count: draftDetectedCount })}</span>
              <span className="ta-mono-muted">{mode === 'plan' ? t('task.modeSpec') : t('task.modePlan')}</span>
            </button>
          )}

          <div className="ta-task-body">
            {mode === 'plan' && (
              <div className="ta-plan-step-view" data-testid="ta-plan-step-view">
                {planSteps.length === 0 ? (
                  <div className="ta-plan-empty">
                    <div className="ta-plan-empty-title">{t('task.planNoItems')}</div>
                    <div className="ta-empty-hint" style={{ padding: 0 }}>{t('task.planNoItemsHint')}</div>
                  </div>
                ) : (
                  <div className="ta-plan-step-list">
                    {planSteps.map((step) => {
                      const hasEvidence = Boolean(step.evidence);
                      const isExpanded = expandedStepIds.has(step.id);
                      return (
                        <div
                          key={step.id}
                          data-testid={`ta-plan-step-${step.id}`}
                          className={`ta-plan-step-row ta-plan-status-${step.status}`}
                        >
                          <div className="ta-plan-step-main">
                            <button
                              type="button"
                              className="ta-plan-step-status-btn"
                              data-testid={`ta-plan-step-check-${step.id}`}
                              disabled={isGuest || isTerminal || !onUpdatePlanStep || submitting}
                              aria-label={step.status === 'done' ? t('task.planMarkPending') : t('task.planMarkDone')}
                              onClick={() => void handleToggleStepDone(step).catch(() => {})}
                            >
                              <PlanStatusIcon status={step.status} />
                            </button>

                            <button
                              type="button"
                              className="ta-plan-step-content-btn"
                              data-testid={`ta-plan-step-toggle-${step.id}`}
                              aria-expanded={isExpanded}
                              onClick={() => {
                                if (hasEvidence) toggleExpandStep(step.id);
                              }}
                            >
                              <span className={`ta-plan-step-title${step.status === 'skipped' ? ' ta-skipped' : ''}`}>
                                {step.title}
                              </span>
                              <span className="ta-plan-step-meta">
                                {step.addedDynamically && (
                                  <span className="ta-plan-added-badge">{t('task.planStepAdded')}</span>
                                )}
                                {step.durationMs !== undefined && (
                                  <span className="ta-plan-dur-pill">{formatStepDuration(step.durationMs)}</span>
                                )}
                                {hasEvidence && (
                                  <span className="ta-plan-chevron">
                                    {isExpanded ? <IconChevronDownOutlineRegular size={11} /> : <IconChevronRightOutlineRegular size={11} />}
                                  </span>
                                )}
                              </span>
                            </button>
                          </div>
                          {hasEvidence && isExpanded && (
                            <div className="ta-plan-step-evidence" data-testid={`ta-plan-step-evidence-${step.id}`}>
                              <span className="ta-plan-evidence-label">{t('task.planEvidence')}:</span> {step.evidence}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {!isGuest && !isTerminal && onAddPlanStep && room.closedAt === null && (
                  <div className="ta-plan-add-row">
                    <Input
                      data-testid="ta-plan-add-input"
                      value={newStepTitle}
                      placeholder={t('task.planAddPlaceholder')}
                      onChange={(e) => setNewStepTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && newStepTitle.trim()) {
                          void handleAddStep().catch(() => {});
                        }
                      }}
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="ta-plan-add-btn"
                      disabled={submitting || !newStepTitle.trim()}
                      onClick={() => void handleAddStep().catch(() => {})}
                    >
                      {t('task.planAddBtn')}
                    </Button>
                  </div>
                )}
              </div>
            )}

            {mode === 'preview' && activeRevision && (
              <div className="ta-task-markdown" data-testid="ta-task-preview">
                {activeRevision.changeNote && (
                  <div className="ta-task-change-note">
                    {formatTemplate(t('task.revLabel'), { rev: activeRevision.rev })} · {activeRevision.authorKind} · {activeRevision.changeNote}
                  </div>
                )}
                <MarkdownText text={activeRevision.specMarkdown} labels={markdownLabels} />
              </div>
            )}

            {mode === 'edit' && (
              <div className="ta-task-edit-form" data-testid="ta-task-edit-form">
                <Input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
                <div className="ta-form-two-col">
                  <select className="ta-select" value={editPlaybook} onChange={(e) => setEditPlaybook(e.target.value)}>
                    {playbookOptions.map((name) => (
                      <option key={name} value={name}>{name}</option>
                    ))}
                  </select>
                  <select className="ta-select" value={editWorkspaceId} onChange={(e) => setEditWorkspaceId(e.target.value)}>
                    <option value="">{t('task.workspaceNone')}</option>
                    {roomWorkspaces.map((b) => (
                      <option key={b.workspaceId} value={b.workspaceId}>
                        {b.projectName} ({b.workspace.kind})
                      </option>
                    ))}
                  </select>
                </div>
                <textarea
                  data-testid="ta-task-edit-textarea"
                  className="ta-task-textarea"
                  rows={10}
                  value={editMarkdown}
                  onChange={(e) => setEditMarkdown(e.target.value)}
                />
                <Input
                  value={editChangeNote}
                  placeholder={t('task.changeNotePlaceholder')}
                  onChange={(e) => setEditChangeNote(e.target.value)}
                />
                <div className="ta-card-footer-row">
                  <Button variant="ghost" size="sm" onClick={() => setMode(isDraftState ? 'preview' : 'plan')}>
                    {t('common.cancel')}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="ta-task-save-btn"
                    icon={<IconSaveOutlineRegular size={12} />}
                    disabled={submitting || !editMarkdown.trim()}
                    onClick={() => void handleSaveRevision().catch(() => {})}
                  >
                    {formatTemplate(t('task.saveRev'), { next: editBaseRev + 1 })}
                  </Button>
                </div>
              </div>
            )}

            {mode === 'diff' && (
              <div className="ta-task-diff" data-testid="ta-task-diff">
                {!prevRevision ? (
                  <div className="ta-empty-hint">{t('task.diffFirstRev')}</div>
                ) : diffLines.every((l) => l.kind === 'same') ? (
                  <div className="ta-empty-hint">
                    {formatTemplate(t('task.diffEmpty'), { from: prevRevision.rev, to: activeRevision?.rev ?? prevRevision.rev + 1 })}
                  </div>
                ) : (
                  diffLines.map((line, idx) => (
                    <div key={idx} className={`ta-diff-line ta-diff-${line.kind}`}>
                      <span className="ta-diff-sig">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}</span>
                      <span>{line.text || ' '}</span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {!isGuest && !isTerminal && room.closedAt === null && (
            <div className="ta-task-mouth-bar">
              <Input
                data-testid="ta-mouth-revise-input"
                value={mouthPrompt}
                placeholder={t('task.mouthIteratePlaceholder')}
                onChange={(e) => setMouthPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && mouthPrompt.trim()) {
                    void handleMouthIterate().catch(() => {});
                  }
                }}
              />
              <Button
                variant="outline"
                size="sm"
                data-testid="ta-mouth-revise-btn"
                icon={<IconSparkleRegular size={12} />}
                disabled={submitting || !mouthPrompt.trim()}
                onClick={() => void handleMouthIterate().catch(() => {})}
              >
                {t('task.mouthIterateBtn')}
              </Button>
            </div>
          )}

          {!workspaceBoundForTask && !isGuest && !isTerminal && (
            <div className="ta-inline-hint-banner">{t('task.needWorkspaceHint')}</div>
          )}

          <div className="ta-task-actions">
            {isRunning && !isGuest && (
              <Button
                variant="outline"
                size="sm"
                data-testid="ta-task-stop-btn"
                icon={<IconStopFillRegular size={11} />}
                disabled={submitting}
                onClick={() => void onStopTask(selectedTask.taskId).catch(() => {})}
              >
                {t('cot.stop')}
              </Button>
            )}
            {selectedTask.status === 'ready_to_merge' && !isGuest && onExecuteTaskMerge && (
              <Button
                variant="primary"
                size="sm"
                data-testid="ta-task-merge-btn"
                disabled={submitting}
                onClick={() => void handleQuickMergeCard(selectedTask).catch(() => {})}
              >
                {t('task.mergeBtn')}
              </Button>
            )}
            {!isTerminal && !isRunning && selectedTask.status !== 'ready_to_merge' && (
              <Button
                variant="primary"
                size="sm"
                data-testid="ta-task-confirm-btn"
                icon={<IconPlayOutlineRegular size={12} />}
                disabled={submitting || !canConfirm}
                onClick={() => void handleConfirm().catch(() => {})}
              >
                {t('task.confirmDispatch')}
              </Button>
            )}
            {!isGuest && !isTerminal && !isRunning && selectedTask && (selectedTask.mode === 'write' || selectedTask.mode === 'maintenance') && onTriggerBlindReview && (
              <Button
                variant="outline"
                size="sm"
                data-testid="ta-task-blind-review-btn"
                disabled={submitting}
                onClick={() => void onTriggerBlindReview(selectedTask.taskId).catch(() => {})}
              >
                {t('task.blindReviewBtn')}
              </Button>
            )}
            {!isGuest && !isTerminal && (
              <Button
                variant="ghost"
                size="sm"
                data-testid="ta-task-cancel-btn"
                icon={<IconStopFillRegular size={11} />}
                disabled={submitting}
                onClick={() => void onCancelTask(selectedTask.taskId).catch(() => {})}
              >
                {t('task.cancelTask')}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
