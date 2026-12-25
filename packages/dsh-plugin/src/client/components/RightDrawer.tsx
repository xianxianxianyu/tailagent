import { useState } from 'react';
import {
  Button,
  IconCloseOutlineRegular,
  IconFullscreenOutlineRegular,
  IconTrashOutlineRegular,
  Input,
  Tag,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type {
  HandSessionRecord,
  PlaybookListResult,
  Room,
  RoomWorkspaceBindingView,
  TailAgentStateSnapshot,
  TaskDetail,
  TaskRecord,
  TaskRevisionRecord,
  WorkspaceRecord,
} from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import type { TailAgentRightTab } from '../store.ts';
import { formatTemplate, isRoomGuestOnSelf } from '../utils.ts';
import { MemberDrawer } from './MemberDrawer.tsx';
import { TaskSpecPanel } from './TaskSpecPanel.tsx';

interface RightDrawerProps {
  readonly open: boolean;
  readonly expanded: boolean;
  readonly tab: TailAgentRightTab;
  readonly room: Room;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly roomWorkspaces: readonly RoomWorkspaceBindingView[];
  readonly localWorkspaces: readonly WorkspaceRecord[];
  readonly handSessions: readonly HandSessionRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly selectedTaskId: string | null;
  readonly taskDetailById: Readonly<Record<string, TaskDetail>>;
  readonly playbooks: PlaybookListResult | null;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onSelectTab: (tab: TailAgentRightTab) => void;
  readonly onToggleExpand: () => void;
  readonly onClose: () => void;
  readonly onMention: (handle: string) => void;
  readonly onRequestDismatch: (peerId: string, name: string) => void;
  readonly onKickGuest: (roomId: string, peerId: string) => void;
  readonly onPromoteGuest: (roomId: string, peerId: string) => void;
  readonly onBindWorkspace: (input: { readonly workspaceId?: string; readonly path?: string; readonly isDefault?: boolean }) => Promise<void>;
  readonly onUnbindWorkspace: (workspaceId: string) => Promise<void>;
  readonly onSelectTask: (taskId: string | null) => void;
  readonly onLoadTaskDetail: (taskId: string) => Promise<TaskDetail>;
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

export function RightDrawer({
  open,
  expanded,
  tab,
  room,
  snapshot,
  roomWorkspaces,
  localWorkspaces,
  handSessions,
  tasks,
  selectedTaskId,
  taskDetailById,
  playbooks,
  t,
  onSelectTab,
  onToggleExpand,
  onClose,
  onMention,
  onRequestDismatch,
  onKickGuest,
  onPromoteGuest,
  onBindWorkspace,
  onUnbindWorkspace,
  onSelectTask,
  onLoadTaskDetail,
  onCreateTask,
  onReviseTask,
  onRequestMouthIterate,
  onConfirmTask,
  onCancelTask,
  onStopTask,
  onTriggerBlindReview,
}: RightDrawerProps) {
  const [wsPathInput, setWsPathInput] = useState('');
  const [wsSubmitting, setWsSubmitting] = useState(false);

  if (!open) return null;

  const isGuest = isRoomGuestOnSelf(room, snapshot);
  const boundIds = new Set(roomWorkspaces.map((b) => b.workspaceId));
  const unboundLocal = localWorkspaces.filter((ws) => !boundIds.has(ws.workspaceId));

  const handleBindPath = async () => {
    const trimmed = wsPathInput.trim();
    if (!trimmed) return;
    setWsSubmitting(true);
    try {
      await onBindWorkspace({ path: trimmed });
      setWsPathInput('');
    } finally {
      setWsSubmitting(false);
    }
  };

  return (
    <aside
      className={`ta-right${expanded ? ' ta-right-expanded' : ''}`}
      data-testid={tab === 'members' ? 'ta-member-drawer' : 'ta-right-drawer'}
      aria-label={t('room.drawerTasks')}
    >
      <div className="ta-right-header ta-right-header-tabs">
        <div className="ta-drawer-tabs">
          <button
            type="button"
            data-testid="ta-drawer-tab-tasks"
            className={`ta-drawer-tab${tab === 'tasks' ? ' ta-active' : ''}`}
            onClick={() => onSelectTab('tasks')}
          >
            {t('room.drawerTasks')} ({tasks.length})
          </button>
          <button
            type="button"
            data-testid="ta-drawer-tab-members"
            className={`ta-drawer-tab${tab === 'members' ? ' ta-active' : ''}`}
            onClick={() => onSelectTab('members')}
          >
            {t('room.drawerMembers')} ({room.members.length})
          </button>
          <button
            type="button"
            data-testid="ta-drawer-tab-workspaces"
            className={`ta-drawer-tab${tab === 'workspaces' ? ' ta-active' : ''}`}
            onClick={() => onSelectTab('workspaces')}
          >
            {t('room.drawerWorkspaces')} ({roomWorkspaces.length})
          </button>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <Tooltip label={expanded ? t('room.collapseDrawer') : t('room.expandDrawer')} side="bottom">
            <button
              type="button"
              className={`ta-icon-btn${expanded ? ' ta-active' : ''}`}
              data-testid="ta-drawer-expand-btn"
              aria-label={expanded ? t('room.collapseDrawer') : t('room.expandDrawer')}
              onClick={onToggleExpand}
            >
              <IconFullscreenOutlineRegular size={13} />
            </button>
          </Tooltip>
          <button type="button" className="ta-icon-btn" aria-label={t('common.close')} onClick={onClose}>
            <IconCloseOutlineRegular size={14} />
          </button>
        </div>
      </div>

      <div className="ta-right-scroll">
        {tab === 'tasks' && (
          <TaskSpecPanel
            room={room}
            tasks={tasks}
            selectedTaskId={selectedTaskId}
            taskDetailById={taskDetailById}
            roomWorkspaces={roomWorkspaces}
            handSessions={handSessions}
            playbooks={playbooks}
            isGuest={isGuest}
            t={t}
            onSelectTask={onSelectTask}
            onLoadDetail={onLoadTaskDetail}
            onCreateTask={onCreateTask}
            onReviseTask={onReviseTask}
            onRequestMouthIterate={onRequestMouthIterate}
            onConfirmTask={onConfirmTask}
            onCancelTask={onCancelTask}
            onStopTask={onStopTask}
            {...(onTriggerBlindReview ? { onTriggerBlindReview } : {})}
          />
        )}

        {tab === 'members' && (
          <MemberDrawer
            open
            embedded
            room={room}
            snapshot={snapshot}
            t={t}
            onClose={onClose}
            onMention={onMention}
            onRequestDismatch={onRequestDismatch}
            onKickGuest={onKickGuest}
            onPromoteGuest={onPromoteGuest}
          />
        )}

        {tab === 'workspaces' && (
          <div className="ta-ws-drawer" data-testid="ta-workspaces-drawer">
            {isGuest && (
              <div className="ta-inline-hint-banner">{t('room.guestReadOnlyHint')}</div>
            )}

            {!isGuest && room.closedAt === null && (
              <div className="ta-inline-form">
                <Input
                  data-testid="ta-drawer-ws-path-input"
                  value={wsPathInput}
                  placeholder={t('room.bindPlaceholder')}
                  onChange={(e) => setWsPathInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleBindPath().catch(() => {});
                  }}
                />
                <Button
                  variant="primary"
                  size="sm"
                  data-testid="ta-drawer-ws-bind-btn"
                  disabled={wsSubmitting || !wsPathInput.trim()}
                  onClick={() => void handleBindPath().catch(() => {})}
                >
                  {t('room.bindSubmit')}
                </Button>
              </div>
            )}

            {roomWorkspaces.length === 0 ? (
              <div className="ta-empty-hint">{t('sidebar.noWorkspaces')}</div>
            ) : (
              <div className="ta-ws-list">
                {roomWorkspaces.map((b) => (
                  <div key={b.workspaceId} className="ta-peer-card" data-testid={`ta-bound-ws-${b.workspaceId}`}>
                    <div className="ta-peer-card-head">
                      <span className="ta-peer-card-name">
                        <strong>{b.projectName}</strong>
                        <Tag tone={b.workspace.kind === 'main' ? 'info' : 'warning'}>{b.workspace.kind}</Tag>
                        {b.isDefault && <Tag tone="success">{t('room.defaultWsBadge')}</Tag>}
                      </span>
                      {!isGuest && (
                        <button
                          type="button"
                          className="ta-icon-btn"
                          aria-label={t('sidebar.unbindWorkspace')}
                          onClick={() => void onUnbindWorkspace(b.workspaceId)}
                        >
                          <IconTrashOutlineRegular size={12} />
                        </button>
                      )}
                    </div>
                    <div className="ta-peer-card-meta">
                      {b.workspace.branch ?? 'detached'}
                      {b.workspace.isDirty
                        ? ` · ${formatTemplate(t('sidebar.wsDirty'), { count: b.workspace.dirtyCount })}`
                        : ''}
                    </div>
                    <div className="ta-ws-path-ellipsis" title={b.workspace.path}>{b.workspace.path}</div>
                    {!isGuest && !b.isDefault && (
                      <div className="ta-peer-card-actions">
                        <button
                          type="button"
                          className="ta-mini-btn"
                          onClick={() => void onBindWorkspace({ workspaceId: b.workspaceId, isDefault: true })}
                        >
                          {t('room.setDefaultWs')}
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {!isGuest && unboundLocal.length > 0 && (
              <>
                <div className="ta-subhead">{t('room.knownWorkspaces')}</div>
                <div className="ta-ws-list">
                  {unboundLocal.map((ws) => (
                    <div key={ws.workspaceId} className="ta-peer-card">
                      <div className="ta-peer-card-head">
                        <span className="ta-peer-card-name">
                          <Tag tone={ws.kind === 'main' ? 'info' : 'warning'}>{ws.kind}</Tag>
                          <span className="ta-mono-muted">{ws.branch ?? 'detached'}</span>
                        </span>
                        <button
                          type="button"
                          className="ta-mini-btn ta-primary"
                          onClick={() => void onBindWorkspace({ workspaceId: ws.workspaceId })}
                        >
                          {t('room.bindSubmit')}
                        </button>
                      </div>
                      <div className="ta-ws-path-ellipsis" title={ws.path}>{ws.path}</div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
