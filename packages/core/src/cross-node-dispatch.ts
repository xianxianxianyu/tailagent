import { randomBytes } from 'node:crypto';
import { computeGitPatchId } from './maintenance/merge-stack.ts';
import type { BrainScheduler } from './brain/scheduler.ts';
import type { WsFrame } from './protocol.ts';
import type { TailAgentStorage } from './storage.ts';
import type { PeerTransport } from './transport.ts';
import {
  containsAbsoluteFsPath,
  deriveProjectSlug,
  noopLogger,
  TailAgentError,
  type AgentExecutionTrace,
  type HandSessionId,
  type Logger,
  type PeerConnectionAuth,
  type PeerId,
  type ProjectRecord,
  type RoomId,
  type TaskId,
  type TaskRecord,
  type TaskReviewVerdict,
  type TaskStatus,
  type WorkspaceRecord,
} from './types.ts';
import type { WorkspaceManager } from './workspaces.ts';

const DISPATCH_ACK_TIMEOUT_MS = 15_000;

interface PendingDispatchAck {
  readonly resolve: (value: { readonly remoteTaskId?: TaskId; readonly status?: TaskStatus }) => void;
  readonly reject: (err: TailAgentError) => void;
  readonly timer: NodeJS.Timeout;
}

interface InboundDispatchLink {
  readonly originPeerId: PeerId;
  readonly dispatchId: string;
  readonly originTaskId: TaskId;
  readonly roomId: RoomId;
}

function normalizeRemoteUrl(url: string): string {
  return url
    .trim()
    .toLowerCase()
    .replace(/\.git\/?$/, '')
    .replace(/\/+$/, '');
}

export interface CrossNodeDispatcherCallbacks {
  readonly isSameAccountPeer: (peerId: PeerId) => boolean;
  readonly onTaskUpdated: (roomId: RoomId, task: TaskRecord) => void;
  readonly onRemoteAgentStatus: (input: {
    readonly roomId: RoomId;
    readonly peerId: PeerId;
    readonly status: 'working' | 'idle';
    readonly phase?: string;
    readonly trace?: AgentExecutionTrace;
  }) => void;
  readonly postRoomNotice: (input: { readonly roomId: RoomId; readonly content: string }) => Promise<unknown>;
  readonly onTelemetryDirty?: () => void;
}

/**
 * Authenticated same-account cross-machine `task.dispatch` & heterogeneous blind-review
 * coordinator over Peer WS. Uses logical targeting (`projectSlug`, `branch`, `baseRef`,
 * `remoteUrl`) — never transmits host-local absolute filesystem paths across machines.
 */
export class CrossNodeDispatcher {
  private readonly localPeerId: PeerId;
  private readonly storage: TailAgentStorage;
  private readonly transport: PeerTransport;
  private readonly workspaceManager: WorkspaceManager;
  private readonly brainScheduler: BrainScheduler;
  private readonly callbacks: CrossNodeDispatcherCallbacks;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly pendingAcks = new Map<string, PendingDispatchAck>();
  private readonly inboundLinksByLocalTask = new Map<TaskId, InboundDispatchLink>();
  private readonly outboundDispatchByOriginTask = new Map<TaskId, { readonly dispatchId: string; readonly targetPeerId: PeerId }>();

  constructor(options: {
    readonly localPeerId: PeerId;
    readonly storage: TailAgentStorage;
    readonly transport: PeerTransport;
    readonly workspaceManager: WorkspaceManager;
    readonly brainScheduler: BrainScheduler;
    readonly callbacks: CrossNodeDispatcherCallbacks;
    readonly logger?: Logger;
    readonly now?: () => number;
  }) {
    this.localPeerId = options.localPeerId;
    this.storage = options.storage;
    this.transport = options.transport;
    this.workspaceManager = options.workspaceManager;
    this.brainScheduler = options.brainScheduler;
    this.callbacks = options.callbacks;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
  }

  stop(): void {
    for (const [id, pending] of this.pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(new TailAgentError('SHUTDOWN', 'Node shutting down', 503));
      this.pendingAcks.delete(id);
    }
    this.inboundLinksByLocalTask.clear();
    this.outboundDispatchByOriginTask.clear();
  }

  resolveLocalProjectBySlug(projectSlug: string, remoteUrl?: string): ProjectRecord {
    const cleanSlug = projectSlug.trim().toLowerCase();
    if (!cleanSlug || containsAbsoluteFsPath(cleanSlug) || cleanSlug.includes('/') || cleanSlug.includes('\\')) {
      throw new TailAgentError('INVALID_PROJECT_SLUG', 'projectSlug must be a logical slug without filesystem paths', 400);
    }
    const localProjects = this.storage.assets.listProjects(this.localPeerId);
    const bySlug = localProjects.find(
      (p) => deriveProjectSlug(p) === cleanSlug || p.name.trim().toLowerCase() === cleanSlug,
    );
    if (bySlug) return bySlug;

    if (remoteUrl && !containsAbsoluteFsPath(remoteUrl)) {
      const targetNorm = normalizeRemoteUrl(remoteUrl);
      const byRemote = localProjects.find(
        (p) => p.remoteUrl && !containsAbsoluteFsPath(p.remoteUrl) && normalizeRemoteUrl(p.remoteUrl) === targetNorm,
      );
      if (byRemote) return byRemote;
    }

    throw new TailAgentError(
      'PROJECT_NOT_REGISTERED',
      `Project slug "${projectSlug}" is not registered on this machine`,
      404,
    );
  }

  private assertSameAccountTarget(targetPeerId: PeerId): void {
    if (targetPeerId === this.localPeerId) return;
    if (!this.callbacks.isSameAccountPeer(targetPeerId)) {
      throw new TailAgentError(
        'FORBIDDEN',
        'Cross-machine task dispatch is strictly limited to verified same-account owner peers',
        403,
      );
    }
    if (!this.transport.isConnected(targetPeerId)) {
      throw new TailAgentError('PEER_OFFLINE', `Target peer ${targetPeerId} is offline`, 503);
    }
    if (!this.transport.peerSupportsFeature(targetPeerId, 'task-dispatch')) {
      throw new TailAgentError(
        'PEER_UNSUPPORTED_FEATURE',
        `Target peer ${targetPeerId} does not support cross-machine task-dispatch (upgrade peer to v0.6.0+)`,
        501,
      );
    }
  }

  async dispatchTaskToPeer(input: {
    readonly taskId: TaskId;
    readonly targetPeerId: PeerId;
    readonly sessionPolicy?: 'reuse-preferred' | 'fresh-blind';
    readonly branch?: string;
    readonly baseRef?: string;
    readonly actorPeerId?: PeerId;
  }): Promise<{ readonly task: TaskRecord; readonly remoteTaskId: TaskId | null; readonly dispatchId: string }> {
    const task = this.storage.assets.getTask(input.taskId);
    if (!task) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
    }
    this.workspaceManager.assertRoomMutationAllowed(task.roomId, input.actorPeerId);
    if (task.confirmedRev === null) {
      throw new TailAgentError('TASK_NOT_CONFIRMED', `Task ${task.taskId} must be confirmed before dispatch`, 409);
    }
    if (input.targetPeerId === this.localPeerId) {
      this.brainScheduler.enqueueTask(task.taskId);
      return { task, remoteTaskId: null, dispatchId: `local_${task.taskId}` };
    }
    this.assertSameAccountTarget(input.targetPeerId);

    const revision = this.storage.assets.getTaskRevision(task.taskId, task.confirmedRev ?? task.currentRev);
    if (!revision) {
      throw new TailAgentError('TASK_REVISION_NOT_FOUND', `Missing revision for task ${task.taskId}`, 404);
    }

    const ws = task.workspaceId ? this.storage.assets.getWorkspace(task.workspaceId) : undefined;
    const project = ws ? this.storage.assets.getProject(ws.projectId) : undefined;
    if (!project) {
      throw new TailAgentError('PROJECT_NOT_FOUND', 'Task workspace project not found for logical slug derivation', 400);
    }
    const projectSlug = deriveProjectSlug(project);
    const safeRemoteUrl = project.remoteUrl && !containsAbsoluteFsPath(project.remoteUrl)
      ? project.remoteUrl
      : undefined;
    const branch = input.branch ?? (ws?.branch && !containsAbsoluteFsPath(ws.branch) ? ws.branch : undefined);
    const baseRef = input.baseRef ?? (task.baseBranch && !containsAbsoluteFsPath(task.baseBranch) ? task.baseBranch : project.defaultBranch);

    const requestId = `tdr_${randomBytes(8).toString('base64url')}`;
    const dispatchId = `dsp_${randomBytes(8).toString('base64url')}`;
    const sessionPolicy = input.sessionPolicy ?? (task.mode === 'verify_only' ? 'fresh-blind' : 'reuse-preferred');

    const frame: WsFrame = {
      type: 'task.dispatch',
      requestId,
      dispatchId,
      originTaskId: task.taskId,
      roomId: task.roomId,
      projectSlug,
      ...(safeRemoteUrl ? { remoteUrl: safeRemoteUrl } : {}),
      ...(branch ? { branch } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(task.headSha ? { headSha: task.headSha } : {}),
      title: task.title,
      playbookName: task.playbookName,
      mode: task.mode,
      sessionPolicy,
      revisionNum: revision.rev,
      revisionMarkdown: revision.specMarkdown,
      ...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
      ...(task.reviewOfTaskId ? { reviewOfTaskId: task.reviewOfTaskId } : {}),
      ...(task.authorHandSessionId ? { authorHandSessionId: task.authorHandSessionId } : {}),
      ...(task.authorExternalConvId ? { authorExternalConvId: task.authorExternalConvId } : {}),
    };

    const ackPromise = new Promise<{ readonly remoteTaskId?: TaskId; readonly status?: TaskStatus }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(requestId);
        reject(new TailAgentError('DISPATCH_TIMEOUT', 'Timed out waiting for remote task.dispatch_ack', 504));
      }, DISPATCH_ACK_TIMEOUT_MS);
      timer.unref();
      this.pendingAcks.set(requestId, { resolve, reject, timer });
    });

    const sent = this.transport.sendFrame(input.targetPeerId, frame);
    if (!sent) {
      const pending = this.pendingAcks.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAcks.delete(requestId);
      }
      throw new TailAgentError('PEER_OFFLINE', `Failed to send task.dispatch to ${input.targetPeerId}`, 503);
    }

    const ack = await ackPromise;
    const remoteTaskId = ack.remoteTaskId ?? null;
    this.outboundDispatchByOriginTask.set(task.taskId, { dispatchId, targetPeerId: input.targetPeerId });

    const updated = this.storage.assets.updateTaskExecutionState(task.taskId, {
      targetPeerId: input.targetPeerId,
      ...(remoteTaskId ? { remoteTaskId } : {}),
      status: ack.status ?? 'dispatching',
      errorMessage: null,
      updatedAt: this.now(),
    });
    this.callbacks.onTaskUpdated(updated.roomId, updated);
    this.callbacks.onTelemetryDirty?.();
    return { task: updated, remoteTaskId, dispatchId };
  }

  async cancelRemoteTask(taskId: TaskId, actorPeerId?: PeerId): Promise<TaskRecord> {
    const task = this.storage.assets.getTask(taskId);
    if (!task) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    this.workspaceManager.assertRoomMutationAllowed(task.roomId, actorPeerId);
    if (!task.targetPeerId || task.targetPeerId === this.localPeerId) {
      return this.brainScheduler.stopTask(taskId);
    }
    this.assertSameAccountTarget(task.targetPeerId);

    const requestId = `tdc_${randomBytes(8).toString('base64url')}`;
    const dispatchInfo = this.outboundDispatchByOriginTask.get(taskId);
    const dispatchId = dispatchInfo?.dispatchId ?? `dsp_${taskId}`;
    const ackPromise = new Promise<{ readonly remoteTaskId?: TaskId; readonly status?: TaskStatus }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(requestId);
        reject(new TailAgentError('DISPATCH_TIMEOUT', 'Timed out waiting for remote task.cancel ack', 504));
      }, DISPATCH_ACK_TIMEOUT_MS);
      timer.unref();
      this.pendingAcks.set(requestId, { resolve, reject, timer });
    });

    const sent = this.transport.sendFrame(task.targetPeerId, {
      type: 'task.cancel',
      requestId,
      dispatchId,
      originTaskId: task.taskId,
      ...(task.remoteTaskId ? { remoteTaskId: task.remoteTaskId } : {}),
      roomId: task.roomId,
    });
    if (!sent) {
      const pending = this.pendingAcks.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAcks.delete(requestId);
      }
      throw new TailAgentError('PEER_OFFLINE', `Target peer ${task.targetPeerId} is offline`, 503);
    }

    await ackPromise;
    const updated = this.storage.assets.updateTaskExecutionState(task.taskId, {
      status: 'stopped',
      writeLockHeld: false,
      updatedAt: this.now(),
    });
    this.callbacks.onTaskUpdated(updated.roomId, updated);
    this.callbacks.onTelemetryDirty?.();
    return updated;
  }

  /**
   * Triggers a heterogeneous independent blind-review subtask (`shipping` / `fresh-blind`)
   * locally or on a verified same-account remote machine.
   */
  async triggerBlindReview(input: {
    readonly parentTaskId: TaskId;
    readonly targetPeerId?: PeerId;
    readonly specMarkdown?: string;
    readonly playbookName?: string;
    readonly actorPeerId?: PeerId;
  }): Promise<{ readonly reviewTask: TaskRecord; readonly remote: boolean }> {
    const parent = this.storage.assets.getTask(input.parentTaskId);
    if (!parent) {
      throw new TailAgentError('TASK_NOT_FOUND', `Parent task not found: ${input.parentTaskId}`, 404);
    }
    this.workspaceManager.assertRoomMutationAllowed(parent.roomId, input.actorPeerId);

    const targetPeerId = input.targetPeerId ?? this.localPeerId;
    const isRemote = targetPeerId !== this.localPeerId;
    if (isRemote) {
      this.assertSameAccountTarget(targetPeerId);
    }

    const ws = parent.workspaceId ? this.storage.assets.getWorkspace(parent.workspaceId) : undefined;
    const project = ws ? this.storage.assets.getProject(ws.projectId) : undefined;
    let targetBranch = parent.baseBranch || project?.defaultBranch || 'main';
    if (!parent.baseBranch && parent.dependsOnTaskId) {
      const dep = this.storage.assets.getTask(parent.dependsOnTaskId);
      if (dep && dep.status !== 'merged' && dep.workspaceId) {
        const depWs = this.storage.assets.getWorkspace(dep.workspaceId);
        if (depWs?.branch && depWs.branch !== 'DETACHED') {
          targetBranch = depWs.branch;
        }
      }
    }
    let patchId = parent.patchId;
    if (project && ws?.branch && ws.branch !== 'DETACHED') {
      const livePatchId = await computeGitPatchId(project.rootPath, targetBranch, ws.branch);
      if (livePatchId) patchId = livePatchId;
    }

    // Derive author externalConvId from persisted hand_sessions if missing on task row.
    let authorExternalConvId = parent.authorExternalConvId;
    if (!authorExternalConvId && parent.authorHandSessionId) {
      const authorHs = this.storage.assets.getHandSession(parent.authorHandSessionId);
      if (authorHs?.externalConvId) {
        authorExternalConvId = authorHs.externalConvId;
        this.storage.assets.updateTaskExecutionState(parent.taskId, {
          authorExternalConvId,
          updatedAt: this.now(),
        });
      }
    }

    const defaultSpec = [
      `## Blind Review (shipping): ${parent.title}`,
      `- Parent task: ${parent.taskId}`,
      `- Branch: ${ws?.branch ?? 'main'} (base: ${targetBranch})`,
      ...(parent.headSha ? [`- Head SHA: ${parent.headSha}`] : []),
      ...(patchId ? [`- Patch ID: ${patchId}`] : []),
      '',
      '## Instructions',
      '- Perform an independent READ-ONLY verification using a completely fresh session.',
      '- Never modify files or switch branches.',
      '- Conclude with a clear JSON or text verdict: `verdict: approved` | `changes_requested` | `blocked`.',
    ].join('\n');

    const nowMs = this.now();
    const { task: reviewTask } = this.storage.assets.createTaskWithInitialRevision({
      roomId: parent.roomId,
      parentTaskId: parent.taskId,
      reviewOfTaskId: parent.taskId,
      ownerPeerId: this.localPeerId,
      targetPeerId,
      playbookName: input.playbookName?.trim() || 'shipping',
      mode: 'verify_only',
      title: `Blind Review: ${parent.title}`.slice(0, 160),
      status: 'queued',
      confirmedRev: 1,
      workspaceId: parent.workspaceId,
      authorHandSessionId: parent.authorHandSessionId ?? parent.activeHandSessionId,
      authorExternalConvId,
      headSha: parent.headSha,
      patchId,
      baseBranch: targetBranch,
      authorKind: 'human',
      specMarkdown: input.specMarkdown?.trim() || defaultSpec,
      changeNote: 'Independent fresh-blind review task',
      nowMs,
    });

    this.callbacks.onTaskUpdated(reviewTask.roomId, reviewTask);
    this.callbacks.onTelemetryDirty?.();

    if (isRemote) {
      const dispatched = await this.dispatchTaskToPeer({
        taskId: reviewTask.taskId,
        targetPeerId,
        sessionPolicy: 'fresh-blind',
        ...(ws?.branch && !containsAbsoluteFsPath(ws.branch) ? { branch: ws.branch } : {}),
        baseRef: targetBranch,
        ...(input.actorPeerId ? { actorPeerId: input.actorPeerId } : {}),
      });
      return { reviewTask: dispatched.task, remote: true };
    }

    this.brainScheduler.enqueueTask(reviewTask.taskId);
    return { reviewTask, remote: false };
  }

  /**
   * Called by BrainScheduler on status/trace/completion events so remotely dispatched
   * tasks stream live progress and verified verdicts back to their origin room node.
   */
  handleLocalTaskEvent(input: {
    readonly task: TaskRecord;
    readonly phase?: string;
    readonly trace?: AgentExecutionTrace;
    readonly terminal?: boolean;
  }): void {
    const link = this.inboundLinksByLocalTask.get(input.task.taskId);
    if (!link) return;
    if (!this.callbacks.isSameAccountPeer(link.originPeerId)) return;

    const frame: WsFrame = {
      type: 'task.event',
      dispatchId: link.dispatchId,
      originTaskId: link.originTaskId,
      remoteTaskId: input.task.taskId,
      roomId: link.roomId,
      status: input.task.status,
      ...(input.phase ? { phase: input.phase } : {}),
      ...(input.trace ? { trace: input.trace } : {}),
      ...(input.task.summary ? { summary: input.task.summary } : {}),
      ...(input.task.statusSummary ? { statusSummary: input.task.statusSummary } : {}),
      ...(input.task.planSteps.length > 0 ? { planSteps: input.task.planSteps } : {}),
      lastActivityAt: input.task.lastActivityAt,
      ...(input.task.errorMessage ? { error: input.task.errorMessage } : {}),
      ...(input.task.headSha ? { headSha: input.task.headSha } : {}),
      ...(input.task.patchId ? { patchId: input.task.patchId } : {}),
      ...(input.task.verifierHandSessionId ? { verifierHandSessionId: input.task.verifierHandSessionId } : {}),
      ...(input.task.verifierExternalConvId ? { verifierExternalConvId: input.task.verifierExternalConvId } : {}),
      ...(input.task.reviewVerdict ? { reviewVerdict: input.task.reviewVerdict } : {}),
      ...(input.terminal ? { blindReviewVerified: input.task.blindReviewVerified, terminal: true } : {}),
    };

    this.transport.sendFrame(link.originPeerId, frame);
    if (input.terminal) {
      this.inboundLinksByLocalTask.delete(input.task.taskId);
    }
  }

  handleIncomingFrame(auth: PeerConnectionAuth, frame: WsFrame): void {
    const fromPeerId = auth.peerId;
    const isGuest = auth.kind === 'room-guest';
    const authorized = !isGuest && this.callbacks.isSameAccountPeer(fromPeerId);

    switch (frame.type) {
      case 'task.dispatch': {
        const reject = (code: string, statusCode: number, error: string) => {
          const ack: WsFrame = {
            type: 'task.dispatch_ack',
            requestId: frame.requestId,
            dispatchId: frame.dispatchId,
            ok: false,
            code,
            statusCode,
            error,
          };
          if (isGuest) {
            this.transport.sendFrameToRoomGuest(auth.scopedRoomId, fromPeerId, ack);
          } else {
            this.transport.sendFrame(fromPeerId, ack);
          }
        };

        if (!authorized) {
          reject('FORBIDDEN', 403, 'Only verified same-account owner peers may dispatch remote tasks');
          return;
        }
        if (containsAbsoluteFsPath(frame.projectSlug) || (frame.remoteUrl && containsAbsoluteFsPath(frame.remoteUrl))) {
          reject('INVALID_TARGETING', 400, 'Absolute filesystem paths are forbidden in cross-machine task.dispatch');
          return;
        }
        const room = this.storage.getRoom(frame.roomId);
        if (!room) {
          reject('ROOM_NOT_FOUND', 404, `Room ${frame.roomId} is not synced on this machine`);
          return;
        }
        let project: ProjectRecord;
        try {
          project = this.resolveLocalProjectBySlug(frame.projectSlug, frame.remoteUrl);
        } catch (err) {
          if (err instanceof TailAgentError) {
            reject(err.code, err.statusCode, err.message);
            return;
          }
          reject('PROJECT_NOT_REGISTERED', 404, `Project "${frame.projectSlug}" not registered`);
          return;
        }

        const workspaces: WorkspaceRecord[] = this.storage.assets.listWorkspaces({
          peerId: this.localPeerId,
          projectId: project.projectId,
          includeRemoved: false,
        });
        const matchedWs =
          (frame.branch && frame.mode !== 'verify_only'
            ? workspaces.find((w) => w.branch === frame.branch)
            : undefined) ??
          workspaces.find((w) => w.kind === 'main') ??
          workspaces[0];

        if (!matchedWs) {
          reject('WORKSPACE_NOT_FOUND', 404, `No local workspace available for project "${frame.projectSlug}"`);
          return;
        }

        const mode = frame.sessionPolicy === 'fresh-blind' ? 'verify_only' : frame.mode;
        const { task: localTask } = this.storage.assets.createTaskWithInitialRevision({
          roomId: room.roomId,
          parentTaskId: frame.parentTaskId ?? null,
          reviewOfTaskId: frame.reviewOfTaskId ?? null,
          ownerPeerId: this.localPeerId,
          targetPeerId: fromPeerId,
          remoteTaskId: frame.originTaskId,
          playbookName: frame.playbookName,
          mode,
          title: frame.title,
          status: 'queued',
          confirmedRev: 1,
          workspaceId: matchedWs.workspaceId,
          authorHandSessionId: frame.authorHandSessionId ?? null,
          authorExternalConvId: frame.authorExternalConvId ?? null,
          headSha: frame.headSha ?? null,
          baseBranch: frame.baseRef ?? project.defaultBranch,
          authorKind: 'brain',
          specMarkdown: frame.revisionMarkdown,
          changeNote: `Dispatched from ${fromPeerId} (origin ${frame.originTaskId} rev ${frame.revisionNum})`,
          nowMs: this.now(),
        });

        this.inboundLinksByLocalTask.set(localTask.taskId, {
          originPeerId: fromPeerId,
          dispatchId: frame.dispatchId,
          originTaskId: frame.originTaskId,
          roomId: room.roomId,
        });

        this.callbacks.onTaskUpdated(localTask.roomId, localTask);
        this.callbacks.onTelemetryDirty?.();

        this.transport.sendFrame(fromPeerId, {
          type: 'task.dispatch_ack',
          requestId: frame.requestId,
          dispatchId: frame.dispatchId,
          ok: true,
          remoteTaskId: localTask.taskId,
          status: 'queued',
        });

        this.brainScheduler.enqueueTask(localTask.taskId);
        return;
      }

      case 'task.cancel': {
        const reject = (code: string, statusCode: number, error: string) => {
          const ack: WsFrame = {
            type: 'task.dispatch_ack',
            requestId: frame.requestId,
            dispatchId: frame.dispatchId,
            ok: false,
            code,
            statusCode,
            error,
          };
          if (isGuest) {
            this.transport.sendFrameToRoomGuest(auth.scopedRoomId, fromPeerId, ack);
          } else {
            this.transport.sendFrame(fromPeerId, ack);
          }
        };
        if (!authorized) {
          reject('FORBIDDEN', 403, 'Only verified same-account owner peers may cancel remote tasks');
          return;
        }
        const target =
          (frame.remoteTaskId ? this.storage.assets.getTask(frame.remoteTaskId) : undefined) ??
          this.storage.assets.findTaskByRemoteId(frame.originTaskId);
        if (!target) {
          reject('TASK_NOT_FOUND', 404, `Remote task not found for origin ${frame.originTaskId}`);
          return;
        }
        void this.brainScheduler.stopTask(target.taskId)
          .then((stopped) => {
            this.transport.sendFrame(fromPeerId, {
              type: 'task.dispatch_ack',
              requestId: frame.requestId,
              dispatchId: frame.dispatchId,
              ok: true,
              remoteTaskId: stopped.taskId,
              status: stopped.status,
            });
          })
          .catch((err) => {
            reject('INTERNAL_ERROR', 500, err instanceof Error ? err.message : String(err));
          });
        return;
      }

      case 'task.dispatch_ack': {
        if (!authorized) return;
        const pending = this.pendingAcks.get(frame.requestId);
        if (!pending) return;
        this.pendingAcks.delete(frame.requestId);
        clearTimeout(pending.timer);
        if (frame.ok) {
          pending.resolve({
            ...(frame.remoteTaskId ? { remoteTaskId: frame.remoteTaskId } : {}),
            ...(frame.status ? { status: frame.status } : {}),
          });
        } else {
          pending.reject(new TailAgentError(frame.code, frame.error, frame.statusCode));
        }
        return;
      }

      case 'task.event': {
        if (!authorized) return;
        void this.handleInboundTaskEvent(fromPeerId, frame).catch((err) => {
          this.logger.warn('Failed to reconcile remote task.event', {
            originTaskId: frame.originTaskId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
        return;
      }

      default:
        return;
    }
  }

  private async handleInboundTaskEvent(
    fromPeerId: PeerId,
    frame: Extract<WsFrame, { readonly type: 'task.event' }>,
  ): Promise<void> {
    const origin = this.storage.assets.getTask(frame.originTaskId);
    if (!origin) return;

    const updatedOrigin = this.storage.assets.updateTaskExecutionState(origin.taskId, {
      status: frame.status,
      remoteTaskId: frame.remoteTaskId,
      targetPeerId: fromPeerId,
      ...(frame.summary !== undefined ? { summary: frame.summary } : {}),
      ...(frame.statusSummary !== undefined ? { statusSummary: frame.statusSummary } : {}),
      ...(frame.planSteps !== undefined ? { planSteps: frame.planSteps } : {}),
      ...(frame.lastActivityAt !== undefined ? { lastActivityAt: frame.lastActivityAt } : {}),
      ...(frame.error !== undefined ? { errorMessage: frame.error } : {}),
      ...(frame.headSha !== undefined ? { headSha: frame.headSha } : {}),
      ...(frame.reviewVerdict !== undefined ? { reviewVerdict: frame.reviewVerdict } : {}),
      ...(frame.verifierHandSessionId !== undefined ? { verifierHandSessionId: frame.verifierHandSessionId } : {}),
      ...(frame.verifierExternalConvId !== undefined ? { verifierExternalConvId: frame.verifierExternalConvId } : {}),
      ...(frame.blindReviewVerified !== undefined ? { blindReviewVerified: frame.blindReviewVerified } : {}),
      ...(frame.reviewVerdict ? { verifierPeerId: fromPeerId, verdict: frame.reviewVerdict === 'approved' ? 'PASS' : 'FAIL' } : {}),
      updatedAt: this.now(),
    });
    this.callbacks.onTaskUpdated(updatedOrigin.roomId, updatedOrigin);
    this.callbacks.onTelemetryDirty?.();

    const isWorking =
      frame.status === 'dispatching' ||
      frame.status === 'running' ||
      frame.status === 'awaiting_approval' ||
      frame.status === 'verifying';
    if (frame.trace || frame.phase || frame.terminal) {
      this.callbacks.onRemoteAgentStatus({
        roomId: frame.roomId,
        peerId: fromPeerId,
        status: frame.terminal || !isWorking ? 'idle' : 'working',
        ...(frame.phase ? { phase: frame.phase } : {}),
        ...(frame.trace ? { trace: frame.trace } : {}),
      });
    }

    if (frame.terminal && origin.reviewOfTaskId) {
      const parent = this.storage.assets.getTask(origin.reviewOfTaskId);
      if (!parent) return;

      // Hard Control Shell blind-review verification on the origin node too!
      const distinctSession =
        !parent.authorHandSessionId ||
        !frame.verifierHandSessionId ||
        frame.verifierHandSessionId !== parent.authorHandSessionId;
      const distinctConv =
        !parent.authorExternalConvId ||
        !frame.verifierExternalConvId ||
        frame.verifierExternalConvId !== parent.authorExternalConvId;
      const verified = frame.blindReviewVerified === true && distinctSession && distinctConv;

      const finalReviewVerdict: TaskReviewVerdict = verified && frame.reviewVerdict
        ? frame.reviewVerdict
        : 'blocked';

      let patchId = parent.patchId ?? frame.patchId ?? null;
      let verdictSha = parent.headSha ?? frame.headSha ?? null;
      const ws = parent.workspaceId ? this.storage.assets.getWorkspace(parent.workspaceId) : undefined;
      const project = ws ? this.storage.assets.getProject(ws.projectId) : undefined;
      if (project && ws?.branch && ws.branch !== 'DETACHED') {
        let baseRef = parent.baseBranch || project.defaultBranch || 'main';
        if (!parent.baseBranch && parent.dependsOnTaskId) {
          const dep = this.storage.assets.getTask(parent.dependsOnTaskId);
          if (dep && dep.status !== 'merged' && dep.workspaceId) {
            const depWs = this.storage.assets.getWorkspace(dep.workspaceId);
            if (depWs?.branch && depWs.branch !== 'DETACHED') {
              baseRef = depWs.branch;
            }
          }
        }
        const computedPatchId = await computeGitPatchId(project.rootPath, baseRef, ws.branch);
        if (computedPatchId) patchId = computedPatchId;
      }

      const nextParentStatus: TaskStatus =
        verified && finalReviewVerdict === 'approved' && (parent.mode === 'write' || parent.mode === 'maintenance')
          ? 'ready_to_merge'
          : parent.status;

      const updatedParent = this.storage.assets.updateTaskExecutionState(parent.taskId, {
        status: nextParentStatus,
        reviewVerdict: finalReviewVerdict,
        verdict: finalReviewVerdict === 'approved' ? 'PASS' : 'FAIL',
        blindReviewVerified: verified,
        verifierPeerId: fromPeerId,
        ...(frame.verifierHandSessionId ? { verifierHandSessionId: frame.verifierHandSessionId } : {}),
        ...(frame.verifierExternalConvId ? { verifierExternalConvId: frame.verifierExternalConvId } : {}),
        verdictSha,
        patchId,
        needsReverify: false,
        errorMessage: verified ? null : 'Remote blind-review isolation check failed',
        updatedAt: this.now(),
      });
      this.callbacks.onTaskUpdated(updatedParent.roomId, updatedParent);
      this.callbacks.onTelemetryDirty?.();

      const shortConv = frame.verifierExternalConvId ? frame.verifierExternalConvId.slice(0, 8) : 'n/a';
      await this.callbacks.postRoomNotice({
        roomId: updatedParent.roomId,
        content: verified
          ? `Remote blind review for "${updatedParent.title}" by \`${fromPeerId}\`: **${finalReviewVerdict}** (conv \`${shortConv}\`${patchId ? `, patch \`${patchId.slice(0, 8)}\`` : ''}).`
          : `Remote blind review for "${updatedParent.title}" rejected: isolation violation (same session/convId).`,
      }).catch(() => {});
    }
  }
}
