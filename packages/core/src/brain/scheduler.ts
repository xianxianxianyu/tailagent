import type { PlaybookRegistry } from '../playbooks.ts';
import type { TailAgentStorage } from '../storage.ts';
import {
  noopLogger,
  parseChainId,
  TailAgentError,
  type AgentExecutionTrace,
  type ChainId,
  type HandSessionId,
  type HandSessionRecord,
  type HandSessionRole,
  type Logger,
  type NodeAgentSettings,
  type PeerId,
  type PlaybookDetail,
  type ProjectRecord,
  type RoomId,
  type RoomWorkspaceBindingView,
  type TaskId,
  type TaskRecord,
  type WorkspaceId,
  type WorkspaceRecord,
} from '../types.ts';
import { randomBytes } from 'node:crypto';
import type { HandRunner, HandTurnResult } from '../hand/runner.ts';
import { TaskTraceRecorder, type TaskTracePublisher } from '../hand/trace-adapter.ts';
import { makeHandSessionId } from '../workspace-store.ts';
import type { DeterministicControlShell, StaleRecoverySummary } from './control-shell.ts';
import { verifyGitDirectory } from './git-worktree.ts';
import type { BrainPreflightRunner } from './preflight.ts';

function makeChainId(): ChainId {
  return parseChainId(`ch_${randomBytes(10).toString('base64url')}`);
}

function summarizeText(raw: string, fallback: string, maxLen = 280): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function formatExecutionSummaryMessage(input: {
  readonly task: TaskRecord;
  readonly workspace: WorkspaceRecord;
  readonly handSession: HandSessionRecord;
  readonly changedFiles: readonly string[];
  readonly headSha: string | null;
  readonly replyText: string;
  readonly reusedSession: boolean;
  readonly twoPhase: boolean;
  readonly gateNotes: readonly string[];
}): string {
  const shortConv = input.handSession.externalConvId
    ? input.handSession.externalConvId.slice(0, 8)
    : 'none';
  const lines = [
    `**Task Completed**: ${input.task.title}`,
    `- Playbook: \`${input.task.playbookName}\` · Mode: \`${input.task.mode}\`${input.twoPhase ? ' (two-phase)' : ''}`,
    `- Workspace: \`${input.workspace.kind}\` · Branch: \`${input.workspace.branch ?? 'detached'}\`${input.headSha ? ` (\`${input.headSha}\`)` : ''}`,
    `- Hand Session: \`${input.handSession.handSessionId}\` (conv \`${shortConv}\`${input.reusedSession ? ' · resumed' : ' · fresh'})`,
  ];
  if (input.changedFiles.length > 0) {
    lines.push(`- Changed files (${input.changedFiles.length}): ${input.changedFiles.slice(0, 8).map((f) => `\`${f}\``).join(', ')}${input.changedFiles.length > 8 ? '…' : ''}`);
  }
  if (input.gateNotes.length > 0) {
    lines.push(`- Control Shell: ${input.gateNotes.join('; ')}`);
  }
  if (input.replyText.trim()) {
    lines.push('', input.replyText.trim());
  }
  return lines.join('\n');
}

interface ActiveTaskRun {
  readonly taskId: TaskId;
  readonly roomId: RoomId;
  readonly abort: AbortController;
  readonly done: Promise<TaskRecord>;
  activeHandSessionId: HandSessionId | null;
  stoppedByUser: boolean;
}

export interface BrainSchedulerCallbacks {
  readonly getNodeSettings: () => NodeAgentSettings;
  readonly onTaskUpdated: (roomId: RoomId, task: TaskRecord) => void;
  readonly onHandSessionUpdated: (session: HandSessionRecord) => void;
  readonly onWorkspacesUpdated: (projects: readonly ProjectRecord[], workspaces: readonly WorkspaceRecord[]) => void;
  readonly onRoomWorkspacesUpdated: (roomId: RoomId, workspaces: readonly RoomWorkspaceBindingView[]) => void;
  readonly tracePublisher: TaskTracePublisher;
  readonly postAgentReply: (input: {
    readonly roomId: RoomId;
    readonly content: string;
    readonly chainId: ChainId;
    readonly hop: number;
    readonly trace?: AgentExecutionTrace;
  }) => Promise<unknown>;
  readonly postRoomNotice: (input: {
    readonly roomId: RoomId;
    readonly content: string;
    readonly chainId?: ChainId;
    readonly hop?: number;
  }) => Promise<unknown>;
}

export class BrainScheduler {
  private readonly localPeerId: PeerId;
  private readonly storage: TailAgentStorage;
  private readonly controlShell: DeterministicControlShell;
  private readonly playbooks: PlaybookRegistry;
  private readonly preflightRunner: BrainPreflightRunner;
  private readonly handRunner: HandRunner;
  private readonly callbacks: BrainSchedulerCallbacks;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly activeRuns = new Map<TaskId, ActiveTaskRun>();
  private stopped = false;

  constructor(options: {
    readonly localPeerId: PeerId;
    readonly storage: TailAgentStorage;
    readonly controlShell: DeterministicControlShell;
    readonly playbooks: PlaybookRegistry;
    readonly preflightRunner: BrainPreflightRunner;
    readonly handRunner: HandRunner;
    readonly callbacks: BrainSchedulerCallbacks;
    readonly logger?: Logger;
    readonly now?: () => number;
  }) {
    this.localPeerId = options.localPeerId;
    this.storage = options.storage;
    this.controlShell = options.controlShell;
    this.playbooks = options.playbooks;
    this.preflightRunner = options.preflightRunner;
    this.handRunner = options.handRunner;
    this.callbacks = options.callbacks;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
  }

  start(): StaleRecoverySummary {
    this.stopped = false;
    const summary = this.reconcileStaleSessions();
    if (summary.recoveredSessions.length > 0 || summary.recoveredTasks.length > 0) {
      this.logger.info('BrainScheduler recovered stale sessions/tasks on startup', {
        sessions: summary.recoveredSessions.length,
        tasks: summary.recoveredTasks.length,
      });
    }
    return summary;
  }

  reconcileStaleSessions(): StaleRecoverySummary {
    const liveIds = new Set<string>();
    for (const run of this.activeRuns.values()) {
      if (run.activeHandSessionId) {
        liveIds.add(run.activeHandSessionId);
      }
    }
    return this.controlShell.reconcileStaleSessions(liveIds);
  }

  isTaskRunning(taskId: TaskId): boolean {
    return this.activeRuns.has(taskId);
  }

  enqueueTask(taskId: TaskId): void {
    if (this.stopped) return;
    queueMicrotask(() => {
      if (this.stopped) return;
      void this.runTask(taskId).catch((err) => {
        this.logger.warn('BrainScheduler task execution failed', {
          taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    });
  }

  async stopTask(taskId: TaskId): Promise<TaskRecord> {
    const run = this.activeRuns.get(taskId);
    if (run) {
      run.stoppedByUser = true;
      run.abort.abort(new Error('user-stop'));
      if (run.activeHandSessionId) {
        await this.handRunner.stop(run.activeHandSessionId);
      }
      await run.done.catch(() => {});
    }
    const existing = this.storage.assets.getTask(taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    if (
      existing.status === 'dispatching' ||
      existing.status === 'running' ||
      existing.status === 'awaiting_approval' ||
      existing.status === 'verifying' ||
      existing.writeLockHeld
    ) {
      const updated = this.storage.assets.updateTaskExecutionState(taskId, {
        status: existing.status === 'cancelled' ? 'cancelled' : 'stopped',
        writeLockHeld: false,
        updatedAt: this.now(),
      });
      this.callbacks.onTaskUpdated(updated.roomId, updated);
      return updated;
    }
    return existing;
  }

  async stopRoomTasks(roomId: RoomId): Promise<{ readonly stopped: boolean }> {
    const matching = [...this.activeRuns.values()].filter((r) => r.roomId === roomId);
    if (matching.length === 0) return { stopped: false };
    await Promise.allSettled(matching.map((r) => this.stopTask(r.taskId)));
    return { stopped: true };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const runs = [...this.activeRuns.values()];
    for (const run of runs) {
      run.abort.abort(new Error('shutdown'));
      if (run.activeHandSessionId) {
        void this.handRunner.stop(run.activeHandSessionId);
      }
    }
    await Promise.allSettled(runs.map((r) => r.done));
    if (this.handRunner.dispose) {
      await this.handRunner.dispose();
    }
  }

  private setTaskState(
    taskId: TaskId,
    patch: Parameters<TailAgentStorage['assets']['updateTaskExecutionState']>[1],
  ): TaskRecord {
    const updated = this.storage.assets.updateTaskExecutionState(taskId, patch);
    this.callbacks.onTaskUpdated(updated.roomId, updated);
    return updated;
  }

  private upsertSession(
    input: Parameters<TailAgentStorage['assets']['upsertHandSession']>[0],
  ): HandSessionRecord {
    const session = this.storage.assets.upsertHandSession(input);
    this.callbacks.onHandSessionUpdated(session);
    return session;
  }

  private updateSession(
    handSessionId: HandSessionId,
    patch: Parameters<TailAgentStorage['assets']['updateHandSession']>[1],
  ): HandSessionRecord {
    const session = this.storage.assets.updateHandSession(handSessionId, patch);
    this.callbacks.onHandSessionUpdated(session);
    return session;
  }

  async runTask(taskId: TaskId): Promise<TaskRecord> {
    const initialTask = this.storage.assets.getTask(taskId);
    if (!initialTask) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }

    // Hard Gate 1: Non-guest enforcement before scheduling or worktree creation.
    this.controlShell.assertExecutionAllowed(initialTask.roomId);

    // Cancel-draining if a previous revision of this exact task is still running.
    const priorRun = this.activeRuns.get(taskId);
    if (priorRun) {
      priorRun.abort.abort(new Error('superseded-by-followup-revision'));
      if (priorRun.activeHandSessionId) {
        await this.handRunner.stop(priorRun.activeHandSessionId);
      }
      await priorRun.done.catch(() => {});
    }

    const abort = new AbortController();
    const runState: ActiveTaskRun = {
      taskId,
      roomId: initialTask.roomId,
      abort,
      done: Promise.resolve(initialTask),
      activeHandSessionId: null,
      stoppedByUser: false,
    };

    const execution = this.executeTaskInternal(taskId, runState);
    const mutableRun = runState as { done: Promise<TaskRecord> };
    mutableRun.done = execution;
    this.activeRuns.set(taskId, runState);

    try {
      return await execution;
    } finally {
      if (this.activeRuns.get(taskId) === runState) {
        this.activeRuns.delete(taskId);
      }
    }
  }

  private async executeTaskInternal(taskId: TaskId, runState: ActiveTaskRun): Promise<TaskRecord> {
    const task0 = this.storage.assets.getTask(taskId);
    if (!task0) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    if (task0.confirmedRev === null) {
      throw new TailAgentError('TASK_NOT_CONFIRMED', `Task ${taskId} has no confirmed revision`, 409);
    }

    const room = this.storage.getRoom(task0.roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${task0.roomId}`, 404);
    }
    const localAgent = room.members.find((m) => m.kind === 'agent' && m.peerId === this.localPeerId);
    const settings = this.callbacks.getNodeSettings();
    const brainModel = settings.brainModel || 'gemini-4-neon-high';
    const handModel = settings.handModel || 'gemini-4-neon-high';
    const chainId = makeChainId();

    const recorder = localAgent
      ? new TaskTraceRecorder({
          roomId: room.roomId,
          agentMemberId: localAgent.memberId,
          agentHandle: localAgent.handle,
          agentDisplayName: localAgent.displayName,
          initialPhase: `Brain 预检 (${brainModel})`,
          publisher: this.callbacks.tracePublisher,
          now: this.now,
        })
      : null;

    let currentTask = this.setTaskState(taskId, {
      status: 'dispatching',
      errorMessage: null,
      updatedAt: this.now(),
    });

    let readHeldWorkspaceId: WorkspaceId | null = null;
    let writeLockHeldByUs = false;
    let activeSession: HandSessionRecord | null = null;

    const releaseLocks = () => {
      if (readHeldWorkspaceId) {
        this.controlShell.releaseReadOccupancy(readHeldWorkspaceId, taskId);
        readHeldWorkspaceId = null;
      }
      if (writeLockHeldByUs) {
        this.controlShell.releaseWriteLease(taskId);
        writeLockHeldByUs = false;
      }
    };

    const failTask = async (errMsg: string, stopped = false): Promise<TaskRecord> => {
      releaseLocks();
      if (activeSession) {
        try {
          activeSession = this.updateSession(activeSession.handSessionId, {
            status: 'idle',
            pid: null,
            lastSummary: summarizeText(errMsg, stopped ? 'Stopped by user' : 'Failed', 240),
            lastHeartbeatAt: this.now(),
          });
        } catch {
          // Ignore if session row vanished during teardown.
        }
      }
      const latest = this.storage.assets.getTask(taskId);
      const nextStatus = latest?.status === 'cancelled'
        ? 'cancelled'
        : (stopped ? 'stopped' : 'failed');
      const finalTask = this.setTaskState(taskId, {
        status: nextStatus,
        writeLockHeld: false,
        errorMessage: stopped ? 'Stopped by user' : summarizeText(errMsg, 'Task failed', 400),
        updatedAt: this.now(),
      });
      recorder?.complete(stopped ? 'stopped' : 'error');
      const notice = stopped
        ? `Task "${finalTask.title}" stopped by user.`
        : `Task "${finalTask.title}" failed: ${summarizeText(errMsg, 'unexpected error', 240)}`;
      try {
        await this.callbacks.postRoomNotice({
          roomId: room.roomId,
          content: notice,
          chainId,
          hop: 1,
        });
      } catch {
        // Best-effort notice during teardown.
      }
      return finalTask;
    };

    try {
      if (!currentTask.workspaceId) {
        throw new TailAgentError('WORKSPACE_REQUIRED', 'Task requires a bound workspace before execution', 400);
      }
      const boundWs = this.storage.assets.getWorkspace(currentTask.workspaceId);
      if (!boundWs || boundWs.status === 'removed') {
        throw new TailAgentError('WORKSPACE_NOT_FOUND', `Workspace not found: ${currentTask.workspaceId}`, 404);
      }
      const project = this.storage.assets.getProject(boundWs.projectId);
      if (!project) {
        throw new TailAgentError('PROJECT_NOT_FOUND', `Project not found: ${boundWs.projectId}`, 404);
      }
      await verifyGitDirectory(boundWs.path);

      const confirmedRev = currentTask.confirmedRev ?? currentTask.currentRev;
      const revision = this.storage.assets.getTaskRevision(taskId, confirmedRev);
      if (!revision) {
        throw new TailAgentError('TASK_REVISION_NOT_FOUND', `Revision ${confirmedRev} missing for ${taskId}`, 404);
      }
      const previousRevision = confirmedRev > 1
        ? this.storage.assets.getTaskRevision(taskId, confirmedRev - 1)
        : undefined;

      const projectWorkspaces = this.storage.assets.listWorkspaces({
        peerId: this.localPeerId,
        projectId: project.projectId,
        includeRemoved: false,
      });
      const candidateSessions = projectWorkspaces.flatMap((ws) =>
        this.storage.assets.listHandSessions({ workspaceId: ws.workspaceId }),
      );

      let playbook: PlaybookDetail | null = null;
      try {
        playbook = await this.playbooks.get(currentTask.playbookName);
      } catch {
        playbook = null;
      }

      const thinkId = recorder?.openThinking(
        `Brain 预检 (${brainModel})`,
        `Playbook ${currentTask.playbookName} · rev ${revision.rev}`,
      );

      const preflightResult = await this.preflightRunner.plan({
        task: currentTask,
        revision,
        ...(previousRevision ? { previousRevision } : {}),
        playbook,
        project,
        workspace: boundWs,
        projectWorkspaces,
        candidateSessions,
        brainModel,
        signal: runState.abort.signal,
      });

      if (runState.abort.signal.aborted || runState.stoppedByUser) {
        return failTask('Stopped by user', true);
      }

      this.storage.assets.saveTaskRevisionBrief(taskId, revision.rev, preflightResult.plan.executionBrief);

      const finalPlan = this.controlShell.finalizePlan({
        task: currentTask,
        workspace: boundWs,
        project,
        projectWorkspaces,
        candidateSessions,
        proposed: preflightResult.plan,
        permissionPreset: settings.permissionPreset,
      });

      if (thinkId) {
        recorder?.finishStep(
          thinkId,
          'done',
          `workspace=${finalPlan.workspaceDecision}, session=${finalPlan.sessionAction.kind}${preflightResult.fallbackUsed ? ' (fallback)' : ''}`,
        );
      }
      for (const note of finalPlan.gateNotes) {
        recorder?.addNotice('Control Shell Gate', note, false, true);
      }

      let execWorkspace = finalPlan.targetWorkspace;
      let handPrompt = finalPlan.executionBrief;
      let reusedSession = false;

      const runSingleHandTurn = async (opts: {
        readonly workspace: WorkspaceRecord;
        readonly role: HandSessionRole;
        readonly existingSession?: HandSessionRecord;
        readonly mode: 'plan' | 'accept-edits' | 'auto';
        readonly sandbox: boolean;
        readonly dangerouslySkipPermissions: boolean;
        readonly prompt: string;
        readonly phaseLabel: string;
      }): Promise<{ readonly session: HandSessionRecord; readonly result: HandTurnResult }> => {
        const nowMs = this.now();
        let session: HandSessionRecord;
        if (opts.existingSession) {
          reusedSession = true;
          session = this.updateSession(opts.existingSession.handSessionId, {
            taskId,
            status: 'running',
            pid: null,
            lastHeartbeatAt: nowMs,
          });
        } else {
          reusedSession = false;
          session = this.upsertSession({
            handSessionId: makeHandSessionId(),
            peerId: this.localPeerId,
            workspaceId: opts.workspace.workspaceId,
            taskId,
            runnerKind: this.handRunner.kind,
            externalConvId: null,
            role: opts.role,
            model: handModel,
            status: 'running',
            turnCount: 0,
            lastSummary: null,
            pid: null,
            lastHeartbeatAt: nowMs,
            createdAt: nowMs,
          });
        }

        activeSession = session;
        runState.activeHandSessionId = session.handSessionId;

        currentTask = this.setTaskState(taskId, {
          status: 'running',
          workspaceId: opts.workspace.workspaceId,
          activeHandSessionId: session.handSessionId,
          ...(opts.role === 'writer' || opts.role === 'maintenance'
            ? { authorHandSessionId: session.handSessionId }
            : {}),
          updatedAt: this.now(),
        });

        recorder?.setPhase(opts.phaseLabel, true);

        const result = await this.handRunner.runTurn(
          {
            handSessionId: session.handSessionId,
            taskId,
            workspacePath: opts.workspace.path,
            ...(opts.existingSession?.externalConvId ? { externalConvId: opts.existingSession.externalConvId } : {}),
            model: handModel,
            mode: opts.mode,
            sandbox: opts.sandbox,
            dangerouslySkipPermissions: opts.dangerouslySkipPermissions,
            prompt: opts.prompt,
            signal: runState.abort.signal,
          },
          (event) => {
            recorder?.recordHandEvent(event);
            if (event.kind === 'init') {
              session = this.updateSession(session.handSessionId, {
                ...(event.externalConvId ? { externalConvId: event.externalConvId } : {}),
                pid: event.pid,
                lastHeartbeatAt: this.now(),
              });
              activeSession = session;
            } else if (event.kind === 'tool_result' || event.kind === 'thinking') {
              session = this.updateSession(session.handSessionId, {
                lastHeartbeatAt: this.now(),
              });
              activeSession = session;
            }
          },
        );

        const doneMs = this.now();
        session = this.updateSession(session.handSessionId, {
          ...(result.externalConvId ? { externalConvId: result.externalConvId } : {}),
          status: 'idle',
          pid: null,
          turnCount: result.status === 'completed' ? session.turnCount + 1 : session.turnCount,
          lastSummary: summarizeText(
            result.status === 'completed' ? result.replyText : (result.errorMessage ?? 'Stopped'),
            result.status,
            240,
          ),
          lastHeartbeatAt: doneMs,
        });
        activeSession = session;
        return { session, result };
      };

      let finalResult: HandTurnResult;
      if (finalPlan.twoPhaseReproFirst) {
        // Phase 1: read-only reproduction on main (shared occupancy, zero main mutation).
        this.controlShell.acquireReadOccupancy(execWorkspace.workspaceId, taskId);
        readHeldWorkspaceId = execWorkspace.workspaceId;

        const reproTurn = await runSingleHandTurn({
          workspace: execWorkspace,
          role: 'reader',
          mode: 'plan',
          sandbox: true,
          dangerouslySkipPermissions: false,
          prompt: [
            handPrompt,
            '',
            '## Phase 1 (Read-Only Reproduction)',
            'Reproduce and diagnose the root cause on `main` WITHOUT modifying any files.',
            'Summarize the exact root cause and planned fix files for Phase 2.',
          ].join('\n'),
          phaseLabel: `Hand 复现 (${this.handRunner.kind} · ${execWorkspace.branch ?? 'main'} · read-only)`,
        });

        this.controlShell.releaseReadOccupancy(execWorkspace.workspaceId, taskId);
        readHeldWorkspaceId = null;

        if (reproTurn.result.status !== 'completed') {
          return failTask(
            reproTurn.result.errorMessage ?? 'Phase 1 reproduction aborted',
            reproTurn.result.status === 'stopped' || runState.stoppedByUser,
          );
        }

        // Phase 2: promote to isolated fix/<slug> worktree with exclusive write lease.
        const promoted = await this.controlShell.promoteTaskToFixWorktree({
          task: currentTask,
          project,
          reproWorkspaceId: execWorkspace.workspaceId,
          branchSlug: finalPlan.branchSlug,
        });
        writeLockHeldByUs = true;
        execWorkspace = promoted.workspace;
        currentTask = promoted.task;

        const writeFlags =
          settings.permissionPreset === 'read-only'
            ? { mode: 'plan' as const, sandbox: true, dangerouslySkipPermissions: false }
            : settings.permissionPreset === 'danger-full-access'
              ? { mode: 'auto' as const, sandbox: false, dangerouslySkipPermissions: true }
              : { mode: 'auto' as const, sandbox: true, dangerouslySkipPermissions: false };

        const fixTurn = await runSingleHandTurn({
          workspace: execWorkspace,
          role: 'writer',
          mode: writeFlags.mode,
          sandbox: writeFlags.sandbox,
          dangerouslySkipPermissions: writeFlags.dangerouslySkipPermissions,
          prompt: [
            handPrompt,
            '',
            '## Phase 2 (Isolated Fix Worktree)',
            `You are now in isolated worktree branch \`${promoted.branch}\`. Main branch must remain untouched.`,
            '',
            '### Phase 1 Findings',
            reproTurn.result.replyText || '(no Phase 1 summary)',
          ].join('\n'),
          phaseLabel: `Hand 执行 (${this.handRunner.kind} · ${promoted.branch})`,
        });

        activeSession = fixTurn.session;
        finalResult = fixTurn.result;
      } else {
        if (finalPlan.workspaceDecision === 'reuse-main') {
          this.controlShell.acquireReadOccupancy(execWorkspace.workspaceId, taskId);
          readHeldWorkspaceId = execWorkspace.workspaceId;
        } else if (finalPlan.workspaceDecision === 'create-worktree') {
          const provisioned = await this.controlShell.provisionTaskWorktree({
            task: currentTask,
            project,
            branchSlug: finalPlan.branchSlug,
            acquireLock: true,
          });
          writeLockHeldByUs = true;
          execWorkspace = provisioned.workspace;
          currentTask = provisioned.task;
        } else {
          await verifyGitDirectory(execWorkspace.path);
          currentTask = this.controlShell.acquireWriteLease(taskId, execWorkspace.workspaceId);
          writeLockHeldByUs = true;
        }

        const existingSession = finalPlan.sessionAction.kind === 'reuse'
          ? finalPlan.sessionAction.session
          : undefined;
        const role: HandSessionRole = finalPlan.sessionAction.kind === 'reuse'
          ? finalPlan.sessionAction.session.role
          : finalPlan.sessionAction.role;

        if (previousRevision && existingSession) {
          handPrompt = [
            `Follow-up revision (rev ${revision.rev}, previous rev ${previousRevision.rev}):`,
            revision.changeNote ? `Change note: ${revision.changeNote}` : '',
            '',
            handPrompt,
          ].filter(Boolean).join('\n');
        }

        const singleTurn = await runSingleHandTurn({
          workspace: execWorkspace,
          role,
          ...(existingSession ? { existingSession } : {}),
          mode: finalPlan.executionMode,
          sandbox: finalPlan.sandbox,
          dangerouslySkipPermissions: finalPlan.dangerouslySkipPermissions,
          prompt: handPrompt,
          phaseLabel: `Hand 执行 (${this.handRunner.kind} · ${execWorkspace.branch ?? execWorkspace.kind}${existingSession ? ' · resume' : ''})`,
        });

        activeSession = singleTurn.session;
        finalResult = singleTurn.result;
      }

      if (finalResult.status !== 'completed') {
        return failTask(
          finalResult.errorMessage ?? (finalResult.status === 'stopped' ? 'Stopped by user' : 'Hand execution failed'),
          finalResult.status === 'stopped' || runState.stoppedByUser,
        );
      }

      currentTask = this.setTaskState(taskId, {
        status: 'verifying',
        updatedAt: this.now(),
      });

      const refreshed = await this.controlShell.refreshWorkspaceState(execWorkspace.workspaceId);
      const changedFiles = refreshed?.changedFiles ?? [];
      const headSha = refreshed?.headSha ?? currentTask.headSha;
      const latestWs = refreshed?.workspace ?? execWorkspace;

      releaseLocks();

      const summaryMessage = formatExecutionSummaryMessage({
        task: currentTask,
        workspace: latestWs,
        handSession: activeSession!,
        changedFiles,
        headSha,
        replyText: finalResult.replyText,
        reusedSession,
        twoPhase: finalPlan.twoPhaseReproFirst,
        gateNotes: finalPlan.gateNotes,
      });

      const completedTask = this.setTaskState(taskId, {
        status: 'completed',
        writeLockHeld: false,
        headSha,
        summary: summarizeText(finalResult.replyText, 'Completed', 500),
        errorMessage: null,
        updatedAt: this.now(),
      });

      const finalTrace = recorder?.complete('completed');
      await this.callbacks.postAgentReply({
        roomId: room.roomId,
        content: summaryMessage,
        chainId,
        hop: 1,
        ...(finalTrace ? { trace: finalTrace } : {}),
      });

      return completedTask;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isStopped = runState.stoppedByUser || runState.abort.signal.aborted;
      return failTask(msg, isStopped);
    } finally {
      releaseLocks();
    }
  }
}
