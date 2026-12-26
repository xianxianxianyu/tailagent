import {
  IconCloseOutlineRegular,
  IconFullscreenOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client';
import type {
  AgentStatusEvent,
  HandSessionRecord,
  PlaybookDetail,
  PlaybookListResult,
  Room,
  RoomWorkspaceBindingView,
  TailAgentStateSnapshot,
  TaskDetail,
  TaskPlanStepStatus,
  TaskRecord,
  TaskRevisionRecord,
} from '../../shared/api.ts';
import type { TailAgentLocaleKey } from '../locales.ts';
import type { TailAgentRightTab } from '../store.ts';
import { isRoomGuestOnSelf } from '../utils.ts';
import { PlaybookTab } from './PlaybookTab.tsx';
import { TaskSpecPanel } from './TaskSpecPanel.tsx';

interface RightDrawerProps {
  readonly open: boolean;
  readonly expanded: boolean;
  readonly tab: TailAgentRightTab;
  readonly room: Room;
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly roomWorkspaces: readonly RoomWorkspaceBindingView[];
  readonly handSessions: readonly HandSessionRecord[];
  readonly workingAgents: readonly AgentStatusEvent[];
  readonly tasks: readonly TaskRecord[];
  readonly selectedTaskId: string | null;
  readonly taskDetailById: Readonly<Record<string, TaskDetail>>;
  readonly playbooks: PlaybookListResult | null;
  readonly playbookDetailByName: Readonly<Record<string, PlaybookDetail>>;
  readonly t: (key: TailAgentLocaleKey, vars?: Readonly<Record<string, string | number>>) => string;
  readonly onSelectTab: (tab: TailAgentRightTab) => void;
  readonly onToggleExpand: () => void;
  readonly onClose: () => void;
  readonly onSelectTask: (taskId: string | null) => void;
  readonly onLoadTaskDetail: (taskId: string) => Promise<TaskDetail>;
  readonly onLoadPlaybookDetail: (name: string) => Promise<PlaybookDetail>;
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
  readonly onUpdatePlanStep: (input: {
    readonly taskId: string;
    readonly stepId: string;
    readonly status?: TaskPlanStepStatus;
    readonly title?: string;
    readonly evidence?: string | null;
    readonly durationMs?: number | null;
  }) => Promise<TaskRecord>;
  readonly onAddPlanStep: (input: {
    readonly taskId: string;
    readonly title: string;
    readonly status?: TaskPlanStepStatus;
    readonly evidence?: string;
    readonly addedDynamically?: boolean;
  }) => Promise<TaskRecord>;
  readonly onInsertIntoChat: (text: string) => void;
  readonly onNotify: (text: string, tone?: 'success' | 'info' | 'warning' | 'error') => void;
  readonly onTriggerBlindReview?: (parentTaskId: string, targetPeerId?: string) => Promise<void>;
}

export function RightDrawer({
  open,
  expanded,
  tab,
  room,
  snapshot,
  roomWorkspaces,
  handSessions,
  workingAgents,
  tasks,
  selectedTaskId,
  taskDetailById,
  playbooks,
  playbookDetailByName,
  t,
  onSelectTab,
  onToggleExpand,
  onClose,
  onSelectTask,
  onLoadTaskDetail,
  onLoadPlaybookDetail,
  onCreateTask,
  onReviseTask,
  onRequestMouthIterate,
  onConfirmTask,
  onCancelTask,
  onStopTask,
  onUpdatePlanStep,
  onAddPlanStep,
  onInsertIntoChat,
  onNotify,
  onTriggerBlindReview,
}: RightDrawerProps) {
  if (!open) return null;

  const isGuest = isRoomGuestOnSelf(room, snapshot);
  const playbookCount = playbooks?.playbooks?.length ?? 0;

  return (
    <aside
      className={`ta-right${expanded ? ' ta-right-expanded' : ''}`}
      data-testid="ta-right-drawer"
      aria-label={t('room.drawerTasks')}
    >
      <div className="ta-right-header ta-right-header-tabs">
        <div className="ta-drawer-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tasks'}
            data-testid="ta-drawer-tab-tasks"
            className={`ta-drawer-tab${tab === 'tasks' ? ' ta-active' : ''}`}
            onClick={() => onSelectTab('tasks')}
          >
            {t('room.drawerTasks')} ({tasks.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'playbooks'}
            data-testid="ta-drawer-tab-playbooks"
            className={`ta-drawer-tab${tab === 'playbooks' ? ' ta-active' : ''}`}
            onClick={() => onSelectTab('playbooks')}
          >
            {t('room.drawerPlaybooks')}{playbookCount > 0 ? ` (${playbookCount})` : ''}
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
            workingAgents={workingAgents}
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
            onUpdatePlanStep={onUpdatePlanStep}
            onAddPlanStep={onAddPlanStep}
            {...(onTriggerBlindReview ? { onTriggerBlindReview } : {})}
          />
        )}

        {tab === 'playbooks' && (
          <PlaybookTab
            playbooks={playbooks}
            playbookDetailByName={playbookDetailByName}
            isGuest={isGuest}
            roomClosed={room.closedAt !== null}
            t={t}
            onLoadDetail={onLoadPlaybookDetail}
            onApplyAsNewTask={async (draft) => {
              const defaultWs = roomWorkspaces.find((b) => b.isDefault) ?? roomWorkspaces[0];
              const created = await onCreateTask({
                roomId: room.roomId,
                title: draft.title,
                playbookName: draft.playbookName,
                specMarkdown: draft.specMarkdown,
                workspaceId: defaultWs?.workspaceId ?? null,
              });
              onSelectTask(created.task.taskId);
              onSelectTab('tasks');
            }}
            onInsertIntoChat={onInsertIntoChat}
            onNotify={onNotify}
          />
        )}
      </div>
    </aside>
  );
}
