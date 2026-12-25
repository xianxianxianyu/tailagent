import type { Context } from '@deepseek-ai/cordis';
import { HarnessError } from '@deepseek-ai/dsh-error';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  isRoomId,
  isTaskId,
  isTaskMode,
  isWorkspaceId,
  TailAgentError,
  type TailAgentNode,
} from '@tailagent/core';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function toJsonValue(value: unknown): JsonValue {
  const serialized: unknown = JSON.parse(JSON.stringify(value));
  return serialized as JsonValue;
}

class MouthToolError extends HarnessError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, code, options);
  }
}

function rethrowMouthToolError(err: unknown): never {
  if (err instanceof TailAgentError) {
    throw new MouthToolError(err.code, err.message, { cause: err });
  }
  if (err instanceof HarnessError) {
    throw err;
  }
  throw new MouthToolError('TAILAGENT_ERROR', err instanceof Error ? err.message : String(err), {
    cause: err instanceof Error ? err : undefined,
  });
}

export function registerMouthTools(ctx: Context, node: TailAgentNode): () => void {
  const disposers = [
    ctx.tools.register(
      defineTool({
        name: 'tailagent_playbook_list',
        description: 'List local moyu playbooks with mutation mode, workspace policy (reuse-main / new-worktree / two-phase), and session policy. Zero-copy read from local moyu CLI.',
        host: 'independent',
        parameters: {
          query: { type: 'string', description: 'Optional case-insensitive filter across playbook name, title, category, or summary.' },
          refresh: { type: 'boolean', description: 'Set true to bypass the short TTL cache.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            return toJsonValue(
              await node.listPlaybooks({
                ...(typeof args.query === 'string' && args.query.trim() ? { query: args.query.trim() } : {}),
                ...(args.refresh === true ? { refresh: true } : {}),
              }),
            );
          } catch (err) {
            rethrowMouthToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_playbook_get',
        description: 'Load full instructions and classification for a specific local moyu playbook by name.',
        host: 'independent',
        parameters: {
          name: { type: 'string', required: true, description: 'Playbook slug name, e.g. investigation, bug-fix, feature.' },
          refresh: { type: 'boolean', description: 'Set true to bypass the TTL cache.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            return toJsonValue(
              await node.getPlaybook(args.name, {
                ...(args.refresh === true ? { refresh: true } : {}),
              }),
            );
          } catch (err) {
            rethrowMouthToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_workspace_list',
        description: 'List local registered Git projects and workspaces (main + worktrees), and optionally the workspaces bound to a specific Room.',
        host: 'independent',
        parameters: {
          roomId: { type: 'string', description: 'Optional Room ID to include room-bound workspaces.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            if (args.roomId !== undefined) {
              if (!isRoomId(args.roomId)) {
                throw new MouthToolError('INVALID_ROOM_ID', `Invalid roomId: ${args.roomId}`);
              }
              return toJsonValue({
                roomId: args.roomId,
                roomWorkspaces: node.listRoomWorkspaces(args.roomId),
                allWorkspaces: node.listWorkspaces(),
              });
            }
            return toJsonValue({
              projects: node.listProjects(),
              workspaces: node.listWorkspaces(),
            });
          } catch (err) {
            rethrowMouthToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_task_draft',
        description: 'Create a new Task Markdown draft (rev 1) in the Room Task Panel. Follow the two-stage rule: specify Goal, Playbook, Target Project/Workspace, Acceptance Criteria, and Constraints without fabricating code paths or symbols.',
        host: 'independent',
        parameters: {
          roomId: { type: 'string', required: true, description: 'Room ID where the Task Panel lives.' },
          title: { type: 'string', required: true, description: 'Concise task title (1-160 chars).' },
          playbookName: { type: 'string', required: true, description: 'Matched moyu playbook name (e.g. investigation, bug-fix, feature).' },
          specMarkdown: { type: 'string', required: true, description: 'Structured Task Markdown specification.' },
          workspaceId: { type: 'string', description: 'Optional target Workspace ID (defaults to room default workspace).' },
          mode: { type: 'string', enum: ['read_only', 'write', 'verify_only', 'maintenance'], description: 'Optional explicit task mode override.' },
          changeNote: { type: 'string', description: 'Optional short summary for rev 1.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            if (!isRoomId(args.roomId)) {
              throw new MouthToolError('INVALID_ROOM_ID', `Invalid roomId: ${args.roomId}`);
            }
            if (args.workspaceId !== undefined && !isWorkspaceId(args.workspaceId)) {
              throw new MouthToolError('INVALID_WORKSPACE_ID', `Invalid workspaceId: ${args.workspaceId}`);
            }
            if (args.mode !== undefined && !isTaskMode(args.mode)) {
              throw new MouthToolError('INVALID_TASK_MODE', `Invalid task mode: ${args.mode}`);
            }
            return toJsonValue(
              node.createTaskDraft({
                roomId: args.roomId,
                title: args.title,
                playbookName: args.playbookName,
                specMarkdown: args.specMarkdown,
                ...(args.workspaceId !== undefined ? { workspaceId: args.workspaceId } : {}),
                ...(args.mode !== undefined ? { mode: args.mode } : {}),
                ...(args.changeNote !== undefined ? { changeNote: args.changeNote } : {}),
                authorKind: 'mouth',
              }),
            );
          } catch (err) {
            rethrowMouthToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_task_revise',
        description: 'Revise an existing Task Markdown draft using optimistic CAS locking (expectedRev) to create rev N+1 without overwriting concurrent human edits.',
        host: 'independent',
        parameters: {
          taskId: { type: 'string', required: true, description: 'Task ID to revise.' },
          expectedRev: { type: 'integer', required: true, description: 'Current revision number you read before revising.' },
          specMarkdown: { type: 'string', required: true, description: 'Updated complete Task Markdown specification.' },
          title: { type: 'string', description: 'Optional updated task title.' },
          playbookName: { type: 'string', description: 'Optional updated playbook name.' },
          workspaceId: { type: 'string', description: 'Optional updated target Workspace ID.' },
          mode: { type: 'string', enum: ['read_only', 'write', 'verify_only', 'maintenance'], description: 'Optional updated task mode.' },
          changeNote: { type: 'string', description: 'Concise summary of what changed in this revision.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            if (!isTaskId(args.taskId)) {
              throw new MouthToolError('INVALID_TASK_ID', `Invalid taskId: ${args.taskId}`);
            }
            if (args.workspaceId !== undefined && !isWorkspaceId(args.workspaceId)) {
              throw new MouthToolError('INVALID_WORKSPACE_ID', `Invalid workspaceId: ${args.workspaceId}`);
            }
            if (args.mode !== undefined && !isTaskMode(args.mode)) {
              throw new MouthToolError('INVALID_TASK_MODE', `Invalid task mode: ${args.mode}`);
            }
            return toJsonValue(
              node.reviseTask({
                taskId: args.taskId,
                expectedRev: args.expectedRev,
                specMarkdown: args.specMarkdown,
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.playbookName !== undefined ? { playbookName: args.playbookName } : {}),
                ...(args.workspaceId !== undefined ? { workspaceId: args.workspaceId } : {}),
                ...(args.mode !== undefined ? { mode: args.mode } : {}),
                ...(args.changeNote !== undefined ? { changeNote: args.changeNote } : {}),
                authorKind: 'mouth',
              }),
            );
          } catch (err) {
            rethrowMouthToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_task_dispatch',
        description: 'Submit an explicitly human-confirmed task revision to the Brain execution queue. Rejects unconfirmed drafts with TASK_NOT_CONFIRMED.',
        host: 'independent',
        parameters: {
          taskId: { type: 'string', required: true, description: 'Task ID that the human has already confirmed in the Task Panel.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            if (!isTaskId(args.taskId)) {
              throw new MouthToolError('INVALID_TASK_ID', `Invalid taskId: ${args.taskId}`);
            }
            const detail = node.getTaskDetail(args.taskId);
            const task = detail.task;
            if (
              task.confirmedRev === null ||
              task.confirmedRev !== task.currentRev ||
              (task.status !== 'queued' && task.status !== 'dispatching' && task.status !== 'running')
            ) {
              throw new TailAgentError(
                'TASK_NOT_CONFIRMED',
                `Task ${task.taskId} rev ${task.currentRev} has not been explicitly confirmed by the human in the Task Panel yet.`,
                409,
              );
            }
            if (task.status === 'queued' && node.isBrainAutoDispatchEnabled()) {
              void node.runTask(task.taskId).catch(() => {});
            }
            return toJsonValue({
              status: task.status,
              task,
              note: 'Dispatched to Brain scheduler',
            });
          } catch (err) {
            rethrowMouthToolError(err);
          }
        },
      }),
    ),
  ];

  return () => {
    for (const dispose of disposers) {
      dispose();
    }
  };
}
