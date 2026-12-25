import { useEffect, useMemo, useState } from 'react';
import {
  Button,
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
  HandSessionRecord,
  PlaybookListResult,
  Room,
  RoomWorkspaceBindingView,
  TaskDetail,
  TaskRecord,
  TaskRevisionRecord,
  TaskStatus,
} from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import { TailAgentClientError } from '../transport.ts';
import { computeSimpleLineDiff, formatTemplate } from '../utils.ts';

interface TaskSpecPanelProps {
  readonly room: Room;
  readonly tasks: readonly TaskRecord[];
  readonly selectedTaskId: string | null;
  readonly taskDetailById: Readonly<Record<string, TaskDetail>>;
  readonly roomWorkspaces: readonly RoomWorkspaceBindingView[];
  readonly handSessions: readonly HandSessionRecord[];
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
  readonly onTriggerBlindReview?: (parentTaskId: string, targetPeerId?: string) => Promise<void>;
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
    '## Acceptance Criteria',
    '- Concrete observable verification step 1',
    '- Concrete observable verification step 2',
    '',
    '## Constraints',
    '- Keep changes scoped and reversible',
  ].join('\n');
}

export function TaskSpecPanel({
  room,
  tasks,
  selectedTaskId,
  taskDetailById,
  roomWorkspaces,
  handSessions,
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
  onTriggerBlindReview,
}: TaskSpecPanelProps) {
  const effectiveSelectedId =
    selectedTaskId && tasks.some((item) => item.taskId === selectedTaskId)
      ? selectedTaskId
      : (tasks[0]?.taskId ?? null);

  const selectedTask = effectiveSelectedId
    ? tasks.find((item) => item.taskId === effectiveSelectedId) ?? null
    : null;
  const detail = effectiveSelectedId ? taskDetailById[effectiveSelectedId] ?? null : null;

  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newPlaybook, setNewPlaybook] = useState('investigation');
  const [newWorkspaceId, setNewWorkspaceId] = useState<string>(roomWorkspaces[0]?.workspaceId ?? '');
  const [newSpec, setNewSpec] = useState(() =>
    defaultSpecTemplate('investigation', roomWorkspaces[0] ? `${roomWorkspaces[0].projectName} (${roomWorkspaces[0].workspace.kind})` : ''),
  );
  const [submitting, setSubmitting] = useState(false);

  const [mode, setMode] = useState<'preview' | 'edit' | 'diff'>('preview');
  const [viewedRev, setViewedRev] = useState<number | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editPlaybook, setEditPlaybook] = useState('');
  const [editWorkspaceId, setEditWorkspaceId] = useState<string>('');
  const [editMarkdown, setEditMarkdown] = useState('');
  const [editChangeNote, setEditChangeNote] = useState('');
  const [editBaseRev, setEditBaseRev] = useState<number>(1);
  const [conflict, setConflict] = useState<ConflictBannerState | null>(null);
  const [mouthPrompt, setMouthPrompt] = useState('');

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
    if (!detail) return;
    setViewedRev(detail.task.currentRev);
    setConflict(null);
  }, [detail?.task.taskId, detail?.task.currentRev]);

  useEffect(() => {
    if (creating && !newWorkspaceId && roomWorkspaces[0]) {
      setNewWorkspaceId(roomWorkspaces[0].workspaceId);
    }
  }, [creating, newWorkspaceId, roomWorkspaces]);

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
    } catch (err) {
      handleConflictError(err);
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

  const workspaceBoundForTask = Boolean(
    selectedTask?.workspaceId && roomWorkspaces.some((b) => b.workspaceId === selectedTask.workspaceId),
  );
  const isTerminal = Boolean(
    selectedTask &&
    (selectedTask.status === 'merged' ||
      selectedTask.status === 'cancelled' ||
      selectedTask.status === 'archived'),
  );
  const isRunning = Boolean(
    selectedTask &&
    (selectedTask.status === 'dispatching' ||
      selectedTask.status === 'running' ||
      selectedTask.status === 'awaiting_approval' ||
      selectedTask.status === 'verifying'),
  );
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

      <div className="ta-task-panel-top">
        <div className="ta-task-list-strip">
          {tasks.map((task) => {
            const meta = taskStatusMeta(task.status, t);
            const active = task.taskId === effectiveSelectedId && !creating;
            return (
              <button
                key={task.taskId}
                type="button"
                data-testid={`ta-task-item-${task.taskId}`}
                className={`ta-task-pill-item${active ? ' ta-active' : ''}`}
                onClick={() => {
                  setCreating(false);
                  onSelectTask(task.taskId);
                }}
              >
                <span className="ta-task-pill-title">{task.title}</span>
                <span className="ta-task-pill-meta">
                  <Tag tone={meta.tone}>{meta.label}</Tag>
                  <span className="ta-mono-muted">rev {task.currentRev}</span>
                </span>
              </button>
            );
          })}
        </div>
        {!isGuest && room.closedAt === null && (
          <Button
            variant="outline"
            size="sm"
            data-testid="ta-new-task-btn"
            icon={<IconPlusOutlineRegular size={12} />}
            onClick={() => setCreating((v) => !v)}
          >
            {t('task.newBtn')}
          </Button>
        )}
      </div>

      {creating ? (
        <div className="ta-task-create-form" data-testid="ta-task-create-form">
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
            <label className="ta-field-label" htmlFor="ta-new-task-spec">{t('task.specLabel')}</label>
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
        <div className="ta-empty-hint">{t('room.noTasksYet')}</div>
      ) : (
        <div className="ta-task-detail">
          <div className="ta-task-detail-head">
            <div className="ta-task-detail-title">{selectedTask.title}</div>
            <div className="ta-chip-row">
              {(() => {
                const meta = taskStatusMeta(selectedTask.status, t);
                return <Tag tone={meta.tone}>{meta.label}</Tag>;
              })()}
              <Tag tone="info">{selectedTask.playbookName}</Tag>
              <Tag tone={selectedTask.mode === 'read_only' ? 'neutral' : 'warning'}>{selectedTask.mode}</Tag>
              {selectedTask.workspaceId && (() => {
                const ws = roomWorkspaces.find((b) => b.workspaceId === selectedTask.workspaceId);
                return ws ? (
                  <Tag tone="neutral">{ws.projectName} · {ws.workspace.kind}</Tag>
                ) : null;
              })()}
            </div>
          </div>

          {selectedTask.status === 'queued' && (
            <div className="ta-info-banner" data-testid="ta-task-queued-banner">
              <span>{t('task.queuedBanner')}</span>
            </div>
          )}

          {(activeHandSession || selectedTask.headSha || selectedTask.reviewVerdict || selectedTask.needsReverify || selectedTask.mergeCommitSha || selectedTask.summary || selectedTask.errorMessage) && (
            <div className="ta-task-exec-meta" data-testid="ta-task-exec-meta">
              <div className="ta-chip-row">
                {boundWorkspace && (
                  <Tag tone={boundWorkspace.workspace.kind === 'main' ? 'neutral' : 'info'}>
                    {boundWorkspace.workspace.kind} · {boundWorkspace.workspace.branch ?? 'detached'}
                  </Tag>
                )}
                {selectedTask.headSha && <Tag tone="neutral">{selectedTask.headSha.slice(0, 7)}</Tag>}
                {selectedTask.reviewVerdict && (
                  <Tag tone={selectedTask.reviewVerdict === 'approved' ? 'success' : 'danger'}>
                    {selectedTask.blindReviewVerified ? `${selectedTask.reviewVerdict} (blind)` : selectedTask.reviewVerdict}
                  </Tag>
                )}
                {selectedTask.needsReverify && (
                  <Tag tone="warning">{t('fleet.needsReverify')}</Tag>
                )}
                {selectedTask.mergeCommitSha && (
                  <Tag tone="success">
                    {formatTemplate(t('task.mergedBadge'), { sha: selectedTask.mergeCommitSha.slice(0, 7) })}
                  </Tag>
                )}
                {activeHandSession && (
                  <Tag tone={activeHandSession.status === 'running' ? 'warning' : 'success'}>
                    {activeHandSession.handSessionId.slice(0, 10)}
                    {activeHandSession.externalConvId ? ` · conv:${activeHandSession.externalConvId.slice(0, 8)}` : ''}
                  </Tag>
                )}
              </div>
              {selectedTask.summary && (
                <div className="ta-task-exec-summary">{selectedTask.summary}</div>
              )}
              {selectedTask.errorMessage && (
                <div className="ta-form-error">{selectedTask.errorMessage}</div>
              )}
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
              <button
                type="button"
                data-testid="ta-task-mode-preview"
                className={`ta-seg-btn${mode === 'preview' ? ' ta-active' : ''}`}
                onClick={() => setMode('preview')}
              >
                {t('task.modePreview')}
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

            {detail && detail.revisions.length > 0 && (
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

          <div className="ta-task-body">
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
                  <Button variant="ghost" size="sm" onClick={() => setMode('preview')}>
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
            {!isTerminal && !isRunning && (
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
