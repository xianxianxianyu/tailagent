import { classifyPlaybook } from '../playbooks.ts';
import type { TailAgentStorage } from '../storage.ts';
import {
  TailAgentError,
  type HandSessionRecord,
  type HandSessionRole,
  type NodePermissionPreset,
  type PeerId,
  type ProjectRecord,
  type RoomId,
  type RoomWorkspaceBindingView,
  type TaskId,
  type TaskRecord,
  type WorkspaceId,
  type WorkspaceRecord,
} from '../types.ts';
import type { AgyExecutionMode } from '../hand/agy-protocol.ts';
import type { WorkspaceManager } from '../workspaces.ts';
import {
  createIsolatedGitWorktree,
  deriveBranchName,
  deriveWorktreePath,
  inspectGitWorkspace,
  slugifyTaskBranchSegment,
  verifyGitDirectory,
} from './git-worktree.ts';

export type BrainWorkspaceDecision = 'reuse-main' | 'reuse-worktree' | 'create-worktree';
export type BrainSessionDecision = 'reuse-session' | 'new-session';

export const MAX_READER_REUSE_TURNS = 12;
export const MAX_WRITER_REUSE_TURNS = 20;

export interface ProposedBrainPlan {
  readonly workspaceDecision: BrainWorkspaceDecision;
  readonly sessionDecision: BrainSessionDecision;
  readonly targetHandSessionId?: string | null;
  readonly branchSlug?: string | null;
  readonly executionBrief: string;
  readonly reasoning: string;
  readonly planSteps?: readonly { readonly id?: string; readonly title: string; readonly status?: string }[];
}

export type SessionAction =
  | { readonly kind: 'reuse'; readonly session: HandSessionRecord; readonly note: string }
  | { readonly kind: 'create'; readonly role: HandSessionRole; readonly forcedByGate?: string; readonly note: string };

export interface FinalizedBrainPlan {
  readonly workspaceDecision: BrainWorkspaceDecision;
  readonly targetWorkspace: WorkspaceRecord;
  readonly project: ProjectRecord;
  readonly branchSlug: string;
  readonly plannedBranch: string | null;
  readonly sessionAction: SessionAction;
  readonly executionMode: AgyExecutionMode;
  readonly sandbox: boolean;
  readonly dangerouslySkipPermissions: boolean;
  readonly twoPhaseReproFirst: boolean;
  readonly executionBrief: string;
  readonly gateNotes: readonly string[];
}

export interface StaleRecoverySummary {
  readonly recoveredSessions: readonly HandSessionRecord[];
  readonly recoveredTasks: readonly TaskRecord[];
}

export interface ControlShellCallbacks {
  readonly onWorkspacesUpdated?: (projects: readonly ProjectRecord[], workspaces: readonly WorkspaceRecord[]) => void;
  readonly onRoomWorkspacesUpdated?: (roomId: RoomId, workspaces: readonly RoomWorkspaceBindingView[]) => void;
  readonly onTaskUpdated?: (roomId: RoomId, task: TaskRecord) => void;
  readonly onHandSessionUpdated?: (session: HandSessionRecord) => void;
}

export function isPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
    return code === 'EPERM';
  }
}

export function resolvePermissionFlags(
  mode: 'read_only' | 'write',
  preset: NodePermissionPreset,
): {
  readonly executionMode: AgyExecutionMode;
  readonly sandbox: boolean;
  readonly dangerouslySkipPermissions: boolean;
} {
  if (mode === 'read_only' || preset === 'read-only') {
    return {
      executionMode: 'plan',
      sandbox: true,
      dangerouslySkipPermissions: false,
    };
  }
  if (preset === 'danger-full-access') {
    return {
      executionMode: 'auto',
      sandbox: false,
      dangerouslySkipPermissions: true,
    };
  }
  return {
    executionMode: 'auto',
    sandbox: true,
    dangerouslySkipPermissions: false,
  };
}

function sanitizeSlugSegment(raw: string | null | undefined, fallbackTitle: string, taskId: TaskId): string {
  if (raw && raw.trim()) {
    const clean = raw
      .trim()
      .toLowerCase()
      .replace(/^(?:feat|fix|refactor)\//, '')
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/g, '');
    if (clean.length >= 3) {
      const idSuffix = taskId.replace(/^tsk_/, '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
      return clean.includes(idSuffix) ? clean : `${clean}-${idSuffix}`;
    }
  }
  return slugifyTaskBranchSegment(fallbackTitle, taskId);
}

/**
 * Deterministic, zero-LLM safety & governance shell for Brain scheduling:
 * - Hard Gate 1: LAN room guests can never trigger Brain/Hand or worktrees.
 * - Hard Gate 2: `fresh-blind` / `verify_only` tasks can NEVER reuse an author/existing session.
 * - Shared read occupancy on `main` (concurrent read-only tasks allowed).
 * - Exclusive SQLite-enforced write leases backed by `idx_workspaces_single_active_writer`.
 * - Two-phase `bug-fix` promotion from read-only `main` to isolated `fix/<slug>` worktree.
 * - Stale PID & write-lock crash recovery on startup.
 */
export class DeterministicControlShell {
  private readonly localPeerId: PeerId;
  private readonly storage: TailAgentStorage;
  private readonly workspaceManager: WorkspaceManager;
  private readonly now: () => number;
  private readonly callbacks: ControlShellCallbacks;
  private readonly readOccupancy = new Map<WorkspaceId, Set<TaskId>>();

  constructor(options: {
    readonly localPeerId: PeerId;
    readonly storage: TailAgentStorage;
    readonly workspaceManager: WorkspaceManager;
    readonly now?: () => number;
    readonly callbacks?: ControlShellCallbacks;
  }) {
    this.localPeerId = options.localPeerId;
    this.storage = options.storage;
    this.workspaceManager = options.workspaceManager;
    this.now = options.now ?? Date.now;
    this.callbacks = options.callbacks ?? {};
  }

  assertExecutionAllowed(roomId: RoomId, actorPeerId?: PeerId): void {
    this.workspaceManager.assertRoomMutationAllowed(roomId, actorPeerId);
  }

  getReadOccupancyCount(workspaceId: WorkspaceId): number {
    return this.readOccupancy.get(workspaceId)?.size ?? 0;
  }

  acquireReadOccupancy(workspaceId: WorkspaceId, taskId: TaskId): void {
    let set = this.readOccupancy.get(workspaceId);
    if (!set) {
      set = new Set();
      this.readOccupancy.set(workspaceId, set);
    }
    set.add(taskId);
  }

  releaseReadOccupancy(workspaceId: WorkspaceId, taskId: TaskId): void {
    const set = this.readOccupancy.get(workspaceId);
    if (!set) return;
    set.delete(taskId);
    if (set.size === 0) {
      this.readOccupancy.delete(workspaceId);
    }
  }

  acquireWriteLease(taskId: TaskId, workspaceId: WorkspaceId): TaskRecord {
    const existing = this.storage.assets.getTask(taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    this.assertExecutionAllowed(existing.roomId);
    const updated = this.storage.assets.updateTaskExecutionState(taskId, {
      workspaceId,
      writeLockHeld: true,
      updatedAt: this.now(),
    });
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    return updated;
  }

  releaseWriteLease(taskId: TaskId): TaskRecord | undefined {
    const existing = this.storage.assets.getTask(taskId);
    if (!existing || !existing.writeLockHeld) return existing;
    const updated = this.storage.assets.updateTaskExecutionState(taskId, {
      writeLockHeld: false,
      updatedAt: this.now(),
    });
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    return updated;
  }

  findMainWorkspace(projectId: WorkspaceRecord['projectId']): WorkspaceRecord | undefined {
    const list = this.storage.assets.listWorkspaces({
      peerId: this.localPeerId,
      projectId,
      includeRemoved: false,
    });
    return list.find((ws) => ws.kind === 'main') ?? list[0];
  }

  finalizePlan(input: {
    readonly task: TaskRecord;
    readonly workspace: WorkspaceRecord;
    readonly project: ProjectRecord;
    readonly projectWorkspaces: readonly WorkspaceRecord[];
    readonly candidateSessions: readonly HandSessionRecord[];
    readonly proposed: ProposedBrainPlan;
    readonly permissionPreset: NodePermissionPreset;
  }): FinalizedBrainPlan {
    const { task, workspace, project, projectWorkspaces, candidateSessions, proposed, permissionPreset } = input;
    const classification = classifyPlaybook(task.playbookName);
    const gateNotes: string[] = [];
    const branchSlug = sanitizeSlugSegment(proposed.branchSlug, task.title, task.taskId);

    // Hard Gate 2: Blind-review isolation — NEVER allow session reuse regardless of Brain output.
    const isBlindReview = task.mode === 'verify_only' || classification.sessionPolicy === 'fresh-blind';
    if (isBlindReview) {
      const mainWs = projectWorkspaces.find((w) => w.kind === 'main') ?? workspace;
      if (proposed.sessionDecision === 'reuse-session' || proposed.targetHandSessionId) {
        gateNotes.push('Hard gate enforced: blind-review (fresh-blind) task blocked from reusing author or existing session.');
      }
      const perm = resolvePermissionFlags('read_only', permissionPreset);
      return {
        workspaceDecision: 'reuse-main',
        targetWorkspace: mainWs,
        project,
        branchSlug,
        plannedBranch: null,
        sessionAction: {
          kind: 'create',
          role: 'verifier',
          forcedByGate: 'blind-review-isolation',
          note: 'Fresh isolated blind-review session enforced by control shell.',
        },
        executionMode: perm.executionMode,
        sandbox: perm.sandbox,
        dangerouslySkipPermissions: false,
        twoPhaseReproFirst: false,
        executionBrief: proposed.executionBrief,
        gateNotes,
      };
    }

    // Read-only tasks: always run on main with shared occupancy (no worktree creation).
    if (task.mode === 'read_only') {
      const mainWs = projectWorkspaces.find((w) => w.kind === 'main') ?? workspace;
      if (proposed.workspaceDecision !== 'reuse-main') {
        gateNotes.push('Control shell enforced reuse-main for read-only task (no worktree created).');
      }
      const perm = resolvePermissionFlags('read_only', permissionPreset);
      const eligibleReaders = candidateSessions.filter(
        (s) =>
          s.workspaceId === mainWs.workspaceId &&
          s.role === 'reader' &&
          s.status === 'idle' &&
          Boolean(s.externalConvId) &&
          s.turnCount < MAX_READER_REUSE_TURNS,
      );
      let chosenReader: HandSessionRecord | undefined;
      if (proposed.sessionDecision === 'reuse-session') {
        if (proposed.targetHandSessionId) {
          chosenReader = eligibleReaders.find((s) => s.handSessionId === proposed.targetHandSessionId);
        }
        if (!chosenReader) {
          chosenReader = eligibleReaders[0];
        }
      }
      const sessionAction: SessionAction = chosenReader
        ? { kind: 'reuse', session: chosenReader, note: `Reusing warm reader session ${chosenReader.handSessionId}` }
        : { kind: 'create', role: 'reader', note: 'Creating fresh read-only HandSession on main.' };

      return {
        workspaceDecision: 'reuse-main',
        targetWorkspace: mainWs,
        project,
        branchSlug,
        plannedBranch: null,
        sessionAction,
        executionMode: perm.executionMode,
        sandbox: perm.sandbox,
        dangerouslySkipPermissions: false,
        twoPhaseReproFirst: false,
        executionBrief: proposed.executionBrief,
        gateNotes,
      };
    }

    // Write / maintenance tasks:
    const perm = resolvePermissionFlags('write', permissionPreset);

    // Follow-up revision on a task that already owns an active worktree -> reuse worktree + warm session!
    if (workspace.kind === 'worktree' && workspace.status !== 'removed') {
      const eligibleWriters = candidateSessions.filter(
        (s) =>
          s.workspaceId === workspace.workspaceId &&
          (s.role === 'writer' || s.role === 'maintenance') &&
          s.status === 'idle' &&
          Boolean(s.externalConvId) &&
          s.turnCount < MAX_WRITER_REUSE_TURNS &&
          (s.taskId === task.taskId || s.handSessionId === task.activeHandSessionId),
      );
      let chosenWriter: HandSessionRecord | undefined;
      if (proposed.sessionDecision !== 'new-session') {
        if (task.activeHandSessionId) {
          chosenWriter = eligibleWriters.find((s) => s.handSessionId === task.activeHandSessionId);
        }
        if (!chosenWriter && proposed.targetHandSessionId) {
          chosenWriter = eligibleWriters.find((s) => s.handSessionId === proposed.targetHandSessionId);
        }
        if (!chosenWriter) {
          chosenWriter = eligibleWriters[0];
        }
      }
      if (proposed.workspaceDecision !== 'reuse-worktree') {
        gateNotes.push(`Reusing existing task worktree (${workspace.branch ?? workspace.path}) for follow-up revision.`);
      }
      const sessionAction: SessionAction = chosenWriter
        ? { kind: 'reuse', session: chosenWriter, note: `Resuming warm writer session ${chosenWriter.handSessionId}` }
        : {
            kind: 'create',
            role: task.mode === 'maintenance' ? 'maintenance' : 'writer',
            note: 'Creating writer HandSession on existing worktree.',
          };

      return {
        workspaceDecision: 'reuse-worktree',
        targetWorkspace: workspace,
        project,
        branchSlug,
        plannedBranch: workspace.branch,
        sessionAction,
        executionMode: perm.executionMode,
        sandbox: perm.sandbox,
        dangerouslySkipPermissions: perm.dangerouslySkipPermissions,
        twoPhaseReproFirst: false,
        executionBrief: proposed.executionBrief,
        gateNotes,
      };
    }

    // Two-phase playbook (e.g., bug-fix) starting on main: repro read-only first, then promote to fix/<slug>.
    if (classification.workspacePolicy === 'two-phase' && workspace.kind === 'main') {
      const roPerm = resolvePermissionFlags('read_only', permissionPreset);
      const plannedBranch = deriveBranchName(task.playbookName, branchSlug);
      gateNotes.push(`Two-phase ${task.playbookName}: read-only repro on main first, then promote to ${plannedBranch}.`);
      return {
        workspaceDecision: 'create-worktree',
        targetWorkspace: workspace,
        project,
        branchSlug,
        plannedBranch,
        sessionAction: {
          kind: 'create',
          role: 'reader',
          note: 'Phase 1 read-only reproduction session on main.',
        },
        executionMode: roPerm.executionMode,
        sandbox: roPerm.sandbox,
        dangerouslySkipPermissions: false,
        twoPhaseReproFirst: true,
        executionBrief: proposed.executionBrief,
        gateNotes,
      };
    }

    // Standard write task starting on main -> ALWAYS isolate in a new git worktree (never mutate main directly!).
    const plannedBranch = deriveBranchName(task.playbookName, branchSlug);
    if (proposed.workspaceDecision === 'reuse-main') {
      gateNotes.push(`Control shell overrode reuse-main -> create-worktree (${plannedBranch}) to protect main.`);
    }
    return {
      workspaceDecision: 'create-worktree',
      targetWorkspace: workspace,
      project,
      branchSlug,
      plannedBranch,
      sessionAction: {
        kind: 'create',
        role: task.mode === 'maintenance' ? 'maintenance' : 'writer',
        note: `Creating fresh session for isolated worktree ${plannedBranch}.`,
      },
      executionMode: perm.executionMode,
      sandbox: perm.sandbox,
      dangerouslySkipPermissions: perm.dangerouslySkipPermissions,
      twoPhaseReproFirst: false,
      executionBrief: proposed.executionBrief,
      gateNotes,
    };
  }

  async provisionTaskWorktree(input: {
    readonly task: TaskRecord;
    readonly project: ProjectRecord;
    readonly branchSlug?: string;
    readonly acquireLock?: boolean;
  }): Promise<{ readonly workspace: WorkspaceRecord; readonly task: TaskRecord; readonly branch: string }> {
    this.assertExecutionAllowed(input.task.roomId);
    const slug = sanitizeSlugSegment(input.branchSlug, input.task.title, input.task.taskId);
    const branch = deriveBranchName(input.task.playbookName, slug);
    const targetPath = deriveWorktreePath(input.project.rootPath, slug);

    const created = await createIsolatedGitWorktree({
      mainRootPath: input.project.rootPath,
      branch,
      worktreePath: targetPath,
      baseRef: input.project.defaultBranch || 'main',
    });

    const nowMs = this.now();
    const ws = this.storage.assets.upsertWorkspace({
      projectId: input.project.projectId,
      peerId: this.localPeerId,
      kind: 'worktree',
      path: created.path,
      branch: created.branch,
      baseBranch: input.project.defaultBranch || 'main',
      taskId: input.task.taskId,
      isDirty: false,
      dirtyCount: 0,
      status: 'active',
      nowMs,
    });

    const bindings = this.storage.assets.bindRoomWorkspace({
      roomId: input.task.roomId,
      workspaceId: ws.workspaceId,
      isDefault: false,
      boundByPeerId: this.localPeerId,
      createdAt: nowMs,
    });

    const updatedTask = this.storage.assets.updateTaskExecutionState(input.task.taskId, {
      workspaceId: ws.workspaceId,
      writeLockHeld: input.acquireLock !== false,
      headSha: created.headSha,
      updatedAt: nowMs,
    });

    this.callbacks.onWorkspacesUpdated?.(
      this.storage.assets.listProjects(this.localPeerId),
      this.storage.assets.listWorkspaces({ peerId: this.localPeerId }),
    );
    this.callbacks.onRoomWorkspacesUpdated?.(input.task.roomId, bindings);
    this.callbacks.onTaskUpdated?.(updatedTask.roomId, updatedTask);

    return { workspace: ws, task: updatedTask, branch: created.branch };
  }

  async promoteTaskToFixWorktree(input: {
    readonly task: TaskRecord;
    readonly project: ProjectRecord;
    readonly reproWorkspaceId: WorkspaceId;
    readonly branchSlug?: string;
  }): Promise<{ readonly workspace: WorkspaceRecord; readonly task: TaskRecord; readonly branch: string }> {
    this.releaseReadOccupancy(input.reproWorkspaceId, input.task.taskId);
    return this.provisionTaskWorktree({
      task: input.task,
      project: input.project,
      ...(input.branchSlug ? { branchSlug: input.branchSlug } : {}),
      acquireLock: true,
    });
  }

  async refreshWorkspaceState(workspaceId: WorkspaceId): Promise<{
    readonly workspace: WorkspaceRecord;
    readonly headSha: string | null;
    readonly changedFiles: readonly string[];
  } | null> {
    const ws = this.storage.assets.getWorkspace(workspaceId);
    if (!ws || ws.status === 'removed') return null;
    try {
      const real = await verifyGitDirectory(ws.path);
      const snap = await inspectGitWorkspace(real);
      const updated = this.storage.assets.upsertWorkspace({
        workspaceId: ws.workspaceId,
        projectId: ws.projectId,
        peerId: ws.peerId,
        kind: ws.kind,
        path: ws.path,
        branch: snap.branch ?? ws.branch,
        baseBranch: ws.baseBranch,
        taskId: ws.taskId,
        isDirty: snap.isDirty,
        dirtyCount: snap.dirtyCount,
        status: ws.status,
        nowMs: this.now(),
      });
      this.callbacks.onWorkspacesUpdated?.(
        this.storage.assets.listProjects(this.localPeerId),
        this.storage.assets.listWorkspaces({ peerId: this.localPeerId }),
      );
      return { workspace: updated, headSha: snap.headSha, changedFiles: snap.changedFiles };
    } catch {
      return { workspace: ws, headSha: null, changedFiles: [] };
    }
  }

  /**
   * Startup / crash recovery: reconciles `hand_sessions` stuck in active states whose PID no
   * longer exists back to `idle` (preserving `external_conv_id` for `--resume`), and releases
   * orphaned `write_lock_held = 1` task leases back to `stopped` so the workspace never deadlocks.
   */
  reconcileStaleSessions(liveSessionIds: ReadonlySet<string> = new Set()): StaleRecoverySummary {
    const nowMs = this.now();
    const recoveredSessions: HandSessionRecord[] = [];
    const allSessions = this.storage.assets.listHandSessions({ peerId: this.localPeerId });

    for (const hs of allSessions) {
      const stuckActive = hs.status === 'running' || hs.status === 'draining' || hs.status === 'awaiting_approval';
      if (!stuckActive) continue;
      if (liveSessionIds.has(hs.handSessionId)) continue;
      if (isPidAlive(hs.pid)) continue;

      const updated = this.storage.assets.updateHandSession(hs.handSessionId, {
        status: 'idle',
        pid: null,
        lastSummary: hs.lastSummary || 'Interrupted by restart — resumable',
        lastHeartbeatAt: nowMs,
      });
      recoveredSessions.push(updated);
      this.callbacks.onHandSessionUpdated?.(updated);
    }

    const recoveredTasks: TaskRecord[] = [];
    const allTasks = this.storage.assets.listTasks({ ownerPeerId: this.localPeerId });
    for (const task of allTasks) {
      const activeStatus =
        task.status === 'dispatching' ||
        task.status === 'running' ||
        task.status === 'awaiting_approval' ||
        task.status === 'verifying';
      if (!activeStatus && !task.writeLockHeld) continue;
      if (task.activeHandSessionId && liveSessionIds.has(task.activeHandSessionId)) continue;

      const updated = this.storage.assets.updateTaskExecutionState(task.taskId, {
        status: activeStatus ? 'stopped' : task.status,
        writeLockHeld: false,
        errorMessage: activeStatus
          ? 'Interrupted by restart — confirm to resume'
          : task.errorMessage,
        updatedAt: nowMs,
      });
      recoveredTasks.push(updated);
      this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    }

    return { recoveredSessions, recoveredTasks };
  }
}
