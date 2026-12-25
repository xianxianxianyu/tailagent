import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { inspectGitWorkspace } from '../brain/git-worktree.ts';
import type { TailAgentStorage } from '../storage.ts';
import {
  deriveProjectSlug,
  TailAgentError,
  type MergeReadinessStatus,
  type MergeStackEntry,
  type MergeStackExecutionResult,
  type MergeStackInspection,
  type MergeStrategy,
  type MergeTaskResult,
  type PeerId,
  type ProjectId,
  type ProjectRecord,
  type RoomId,
  type TaskId,
  type TaskRecord,
  type WorkspaceRecord,
} from '../types.ts';
import type { WorkspaceManager } from '../workspaces.ts';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 20_000;
const MAX_MERGE_RETRIES = 3;

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return res.stdout;
}

/**
 * Computes a deterministic `git patch-id --stable` for `baseRef...headRef` by piping
 * `git diff` straight into `git patch-id` with zero shell string interpolation.
 */
export async function computeGitPatchId(
  repoRoot: string,
  baseRef: string,
  headRef: string,
): Promise<string | null> {
  return new Promise((resolvePatchId) => {
    const diff = spawn('git', ['-C', repoRoot, 'diff', `${baseRef}...${headRef}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const patchIdProc = spawn('git', ['-C', repoRoot, 'patch-id', '--stable'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolvePatchId(value);
    };

    diff.stdout.pipe(patchIdProc.stdin);
    diff.on('error', () => finish(null));
    patchIdProc.on('error', () => finish(null));
    patchIdProc.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    patchIdProc.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const line = Buffer.concat(chunks).toString('utf8').trim();
      const firstToken = line.split(/\s+/)[0] ?? '';
      finish(firstToken.length >= 8 ? firstToken : null);
    });
  });
}

async function listConflictFiles(cwd: string): Promise<string[]> {
  try {
    const out = await runGit(cwd, ['diff', '--name-only', '--diff-filter=U']);
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function isAncestor(repoRoot: string, olderRef: string, newerRef: string): Promise<boolean> {
  try {
    await runGit(repoRoot, ['merge-base', '--is-ancestor', olderRef, newerRef]);
    return true;
  } catch {
    return false;
  }
}

export function topologicalSortTasks(tasks: readonly TaskRecord[]): {
  readonly ordered: readonly TaskRecord[];
  readonly cycleTaskIds: readonly TaskId[];
} {
  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  const visited = new Set<TaskId>();
  const visiting = new Set<TaskId>();
  const ordered: TaskRecord[] = [];
  const cycleSet = new Set<TaskId>();

  const visit = (task: TaskRecord) => {
    if (visited.has(task.taskId)) return;
    if (visiting.has(task.taskId)) {
      cycleSet.add(task.taskId);
      return;
    }
    visiting.add(task.taskId);
    if (task.dependsOnTaskId) {
      const dep = byId.get(task.dependsOnTaskId);
      if (dep) visit(dep);
    }
    visiting.delete(task.taskId);
    visited.add(task.taskId);
    ordered.push(task);
  };

  const sortedInput = [...tasks].sort((a, b) => a.createdAt - b.createdAt);
  for (const task of sortedInput) {
    visit(task);
  }

  return { ordered, cycleTaskIds: [...cycleSet] };
}

export interface StackedMergeCoordinatorCallbacks {
  readonly onTaskUpdated?: (roomId: RoomId, task: TaskRecord) => void;
  readonly onWorkspacesUpdated?: (projects: readonly ProjectRecord[], workspaces: readonly WorkspaceRecord[]) => void;
  readonly onTelemetryDirty?: () => void;
  readonly postRoomNotice?: (input: { readonly roomId: RoomId; readonly content: string }) => Promise<unknown>;
}

/**
 * DAG-aware stacked merge coordinator aligned with `opening-a-pr`, `autopilot-stack`, and
 * `shipping`. Strictly owner-only, preserves blind-review verdicts across clean rebases
 * when `git patch-id` matches, invalidates verdicts (`needs_reverify`) when patch-id drifts,
 * and aborts cleanly on conflicts leaving `main` spotless.
 */
export class StackedMergeCoordinator {
  private readonly localPeerId: PeerId;
  private readonly storage: TailAgentStorage;
  private readonly workspaceManager: WorkspaceManager;
  private readonly now: () => number;
  private readonly callbacks: StackedMergeCoordinatorCallbacks;

  constructor(options: {
    readonly localPeerId: PeerId;
    readonly storage: TailAgentStorage;
    readonly workspaceManager: WorkspaceManager;
    readonly now?: () => number;
    readonly callbacks?: StackedMergeCoordinatorCallbacks;
  }) {
    this.localPeerId = options.localPeerId;
    this.storage = options.storage;
    this.workspaceManager = options.workspaceManager;
    this.now = options.now ?? Date.now;
    this.callbacks = options.callbacks ?? {};
  }

  linkDependency(input: {
    readonly taskId: TaskId;
    readonly dependsOnTaskId: TaskId | null;
    readonly baseBranch?: string | null;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    const task = this.storage.assets.getTask(input.taskId);
    if (!task) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
    }
    this.workspaceManager.assertRoomMutationAllowed(task.roomId, input.actorPeerId);
    if (input.dependsOnTaskId === task.taskId) {
      throw new TailAgentError('INVALID_DEPENDENCY', 'A task cannot depend on itself', 400);
    }
    if (input.dependsOnTaskId) {
      const dep = this.storage.assets.getTask(input.dependsOnTaskId);
      if (!dep) {
        throw new TailAgentError('TASK_NOT_FOUND', `Dependency task not found: ${input.dependsOnTaskId}`, 404);
      }
      // Cycle guard.
      let cursor: TaskRecord | undefined = dep;
      const seen = new Set<TaskId>([task.taskId]);
      while (cursor?.dependsOnTaskId) {
        if (seen.has(cursor.dependsOnTaskId)) {
          throw new TailAgentError('DEPENDENCY_CYCLE', 'Linking this dependency would create a cycle', 409);
        }
        seen.add(cursor.dependsOnTaskId);
        cursor = this.storage.assets.getTask(cursor.dependsOnTaskId);
      }
    }
    const updated = this.storage.assets.updateTaskExecutionState(task.taskId, {
      dependsOnTaskId: input.dependsOnTaskId,
      ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
      updatedAt: this.now(),
    });
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    this.callbacks.onTelemetryDirty?.();
    return updated;
  }

  private resolveTargetBranch(task: TaskRecord, project: ProjectRecord, allTasksById: ReadonlyMap<TaskId, TaskRecord>): string {
    if (task.baseBranch?.trim()) return task.baseBranch.trim();
    if (task.dependsOnTaskId) {
      const dep = allTasksById.get(task.dependsOnTaskId);
      if (dep && dep.status !== 'merged' && dep.workspaceId) {
        const depWs = this.storage.assets.getWorkspace(dep.workspaceId);
        if (depWs?.branch && depWs.branch !== 'DETACHED') {
          return depWs.branch;
        }
      }
    }
    return project.defaultBranch || 'main';
  }

  async inspectStack(projectId?: ProjectId): Promise<MergeStackInspection> {
    const allTasks = this.storage.assets.listTasks({ ownerPeerId: this.localPeerId });
    const allTasksById = new Map(allTasks.map((t) => [t.taskId, t]));
    const candidates = allTasks.filter((t) => {
      if (t.mode !== 'write' && t.mode !== 'maintenance') return false;
      if (t.status === 'cancelled' || t.status === 'archived') return false;
      if (!t.workspaceId) return false;
      const ws = this.storage.assets.getWorkspace(t.workspaceId);
      if (!ws || ws.kind !== 'worktree') return false;
      if (projectId && ws.projectId !== projectId) return false;
      return true;
    });

    const { ordered, cycleTaskIds } = topologicalSortTasks(candidates);
    const entries: MergeStackEntry[] = [];

    for (const originalTask of ordered) {
      let task = originalTask;
      const ws = task.workspaceId ? this.storage.assets.getWorkspace(task.workspaceId) : undefined;
      const project = ws ? this.storage.assets.getProject(ws.projectId) : undefined;
      if (!ws || !project) continue;

      const targetBranch = this.resolveTargetBranch(task, project, allTasksById);
      const reasons: string[] = [];
      let headSha = task.headSha;
      let isDirty = ws.isDirty;
      let currentPatchId: string | null = null;
      let patchIdPreserved = true;

      if (ws.status !== 'removed' && existsSync(ws.path)) {
        try {
          const snap = await inspectGitWorkspace(ws.path);
          isDirty = snap.isDirty;
          if (snap.headSha) headSha = snap.headSha;
          if (ws.branch && ws.branch !== 'DETACHED' && task.status !== 'merged') {
            currentPatchId = await computeGitPatchId(project.rootPath, targetBranch, ws.branch);
          }
        } catch {
          // keep cached snapshot
        }
      }

      if (
        task.status !== 'merged' &&
        task.patchId &&
        currentPatchId &&
        currentPatchId !== task.patchId
      ) {
        patchIdPreserved = false;
        task = this.storage.assets.updateTaskExecutionState(task.taskId, {
          reviewVerdict: null,
          verdict: null,
          blindReviewVerified: false,
          needsReverify: true,
          status: 'verifying',
          updatedAt: this.now(),
        });
        this.callbacks.onTaskUpdated?.(task.roomId, task);
      }

      const dep = task.dependsOnTaskId ? allTasksById.get(task.dependsOnTaskId) : undefined;
      const depUnmerged = Boolean(dep && dep.status !== 'merged');

      let readiness: MergeReadinessStatus;
      if (task.status === 'merged') {
        readiness = 'merged';
        reasons.push(task.mergeCommitSha ? `merged (${task.mergeCommitSha.slice(0, 8)})` : 'merged');
      } else if (ws.kind !== 'worktree' || !ws.branch || ws.branch === 'DETACHED') {
        readiness = 'not_worktree';
        reasons.push('not on an isolated worktree branch');
      } else if (task.mergeRetryCount >= MAX_MERGE_RETRIES) {
        readiness = 'conflict_circuit_broken';
        reasons.push(`conflict retry limit reached (${task.mergeRetryCount}/${MAX_MERGE_RETRIES})`);
      } else if (task.needsReverify || !patchIdPreserved) {
        readiness = 'needs_reverify';
        reasons.push('git patch-id drifted — blind review invalidated');
      } else if (task.reviewVerdict === 'changes_requested') {
        readiness = 'changes_requested';
        reasons.push('blind review requested changes');
      } else if (task.reviewVerdict === 'blocked') {
        readiness = 'blocked';
        reasons.push('blind review reported blocked');
      } else if (task.reviewVerdict !== 'approved' || !task.blindReviewVerified) {
        readiness = 'awaiting_review';
        reasons.push('requires verified fresh-blind approval');
      } else if (task.writeLockHeld) {
        readiness = 'locked';
        reasons.push('worktree write lease still held');
      } else if (isDirty) {
        readiness = 'dirty';
        reasons.push('worktree has uncommitted changes');
      } else if (depUnmerged) {
        readiness = 'blocked_by_dependency';
        reasons.push(`waiting for dependency ${dep!.title}`);
      } else {
        readiness = 'ready';
        reasons.push(patchIdPreserved && currentPatchId ? 'verified · patch-id intact' : 'verified · ready to merge');
      }

      entries.push({
        taskId: task.taskId,
        roomId: task.roomId,
        title: task.title,
        projectId: project.projectId,
        projectSlug: deriveProjectSlug(project),
        workspaceId: task.workspaceId,
        branch: ws.branch,
        baseBranch: targetBranch,
        dependsOnTaskId: task.dependsOnTaskId,
        parentTaskId: task.parentTaskId,
        status: task.status,
        reviewVerdict: task.reviewVerdict,
        blindReviewVerified: task.blindReviewVerified,
        verifierPeerId: task.verifierPeerId,
        needsReverify: task.needsReverify,
        headSha,
        verdictSha: task.verdictSha,
        recordedPatchId: task.patchId,
        currentPatchId,
        patchIdPreserved,
        readiness,
        reasons,
        conflictFiles: task.mergeConflictFiles,
        retryCount: task.mergeRetryCount,
        mergeCommitSha: task.mergeCommitSha,
      });
    }

    return {
      generatedAt: this.now(),
      entries,
      cycleTaskIds,
    };
  }

  countPendingMergeItems(): number {
    const tasks = this.storage.assets.listTasks({ ownerPeerId: this.localPeerId });
    return tasks.filter(
      (t) =>
        (t.mode === 'write' || t.mode === 'maintenance') &&
        t.status === 'ready_to_merge' &&
        t.reviewVerdict === 'approved' &&
        t.blindReviewVerified &&
        !t.needsReverify,
    ).length;
  }

  async executeTaskMerge(input: {
    readonly taskId: TaskId;
    readonly strategy?: MergeStrategy;
    readonly actorPeerId?: PeerId;
  }): Promise<MergeTaskResult> {
    const task0 = this.storage.assets.getTask(input.taskId);
    if (!task0) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
    }
    this.workspaceManager.assertRoomMutationAllowed(task0.roomId, input.actorPeerId);

    if (task0.status === 'merged') {
      throw new TailAgentError('ALREADY_MERGED', `Task ${task0.taskId} is already merged`, 409);
    }
    if (task0.mergeRetryCount >= MAX_MERGE_RETRIES) {
      throw new TailAgentError(
        'MERGE_CIRCUIT_BROKEN',
        `Task ${task0.taskId} reached max merge conflict retries (${MAX_MERGE_RETRIES}); manual resolution required`,
        409,
      );
    }
    if (task0.writeLockHeld) {
      throw new TailAgentError('WORKSPACE_WRITE_LOCKED', 'Cannot merge while task still holds write lock', 409);
    }
    if (!task0.workspaceId) {
      throw new TailAgentError('WORKSPACE_REQUIRED', 'Task has no bound worktree workspace', 400);
    }
    const ws = this.storage.assets.getWorkspace(task0.workspaceId);
    if (!ws || ws.kind !== 'worktree' || !ws.branch || ws.branch === 'DETACHED' || ws.status === 'removed') {
      throw new TailAgentError('INVALID_MERGE_WORKSPACE', 'Task must belong to an active isolated worktree branch', 400);
    }
    const project = this.storage.assets.getProject(ws.projectId);
    if (!project || project.peerId !== this.localPeerId) {
      throw new TailAgentError('PROJECT_NOT_FOUND', `Local project not found: ${ws.projectId}`, 404);
    }

    if (task0.dependsOnTaskId) {
      const dep = this.storage.assets.getTask(task0.dependsOnTaskId);
      if (dep && dep.status !== 'merged') {
        throw new TailAgentError(
          'DEPENDENCY_NOT_MERGED',
          `Dependency task "${dep.title}" must be merged before "${task0.title}"`,
          409,
        );
      }
    }

    if (task0.needsReverify || task0.reviewVerdict !== 'approved' || !task0.blindReviewVerified) {
      throw new TailAgentError(
        'BLIND_REVIEW_REQUIRED',
        'Task requires a verified fresh-blind approval verdict before merging',
        409,
      );
    }

    const wtSnap = await inspectGitWorkspace(ws.path);
    if (wtSnap.isDirty) {
      throw new TailAgentError('WORKTREE_DIRTY', `Worktree ${ws.branch} has uncommitted changes`, 409);
    }

    const mainSnap = await inspectGitWorkspace(project.rootPath);
    if (mainSnap.isDirty) {
      throw new TailAgentError('MAIN_WORKTREE_DIRTY', 'Target main repository has uncommitted changes', 409);
    }

    const allTasks = this.storage.assets.listTasks({ ownerPeerId: this.localPeerId });
    const allTasksById = new Map(allTasks.map((t) => [t.taskId, t]));
    const targetBranch = this.resolveTargetBranch(task0, project, allTasksById);
    const sourceBranch = ws.branch;

    // 1. Rebase onto updated targetBranch if targetBranch advanced (automatically skipping
    //    patch-equivalent commits from already-rebased stack parents), THEN verify `git patch-id`!
    const needsRebase = !(await isAncestor(project.rootPath, targetBranch, sourceBranch));
    if (needsRebase) {
      try {
        await runGit(ws.path, ['rebase', targetBranch]);
      } catch (err) {
        const conflictFiles = await listConflictFiles(ws.path);
        try {
          await runGit(ws.path, ['rebase', '--abort']);
        } catch {
          // Ignore if git already aborted.
        }
        const retryCount = task0.mergeRetryCount + 1;
        const failedTask = this.storage.assets.updateTaskExecutionState(task0.taskId, {
          mergeConflictFiles: conflictFiles,
          mergeRetryCount: retryCount,
          errorMessage: `Rebase conflict onto ${targetBranch}: ${conflictFiles.join(', ') || (err instanceof Error ? err.message : String(err))}`,
          updatedAt: this.now(),
        });
        this.callbacks.onTaskUpdated?.(failedTask.roomId, failedTask);
        this.callbacks.onTelemetryDirty?.();
        await this.callbacks.postRoomNotice?.({
          roomId: failedTask.roomId,
          content: `Merge aborted for "${failedTask.title}" (rebase conflict onto \`${targetBranch}\`, files: ${conflictFiles.join(', ') || 'unknown'}). Repository left clean.`,
        }).catch(() => {});
        throw new TailAgentError(
          'MERGE_CONFLICT',
          `Rebase conflict merging ${sourceBranch} onto ${targetBranch}`,
          409,
          { details: { conflictFiles, retryCount, abortedCleanly: true } },
        );
      }
    }

    // 2. Verify live git patch-id matches recorded blind-review patch-id.
    const currentPatchId = await computeGitPatchId(project.rootPath, targetBranch, sourceBranch);
    if (task0.patchId && currentPatchId && currentPatchId !== task0.patchId) {
      const invalidated = this.storage.assets.updateTaskExecutionState(task0.taskId, {
        reviewVerdict: null,
        verdict: null,
        blindReviewVerified: false,
        needsReverify: true,
        status: 'verifying',
        updatedAt: this.now(),
      });
      this.callbacks.onTaskUpdated?.(invalidated.roomId, invalidated);
      this.callbacks.onTelemetryDirty?.();
      throw new TailAgentError(
        'PATCH_ID_DRIFT_NEEDS_REVERIFY',
        needsRebase
          ? 'Rebase altered patch-id; blind-review verdict invalidated and marked needs_reverify'
          : 'Patch ID changed since blind-review approval; verdict invalidated and marked needs_reverify',
        409,
        { details: { recordedPatchId: task0.patchId, currentPatchId } },
      );
    }

    // 3. Checkout target branch on main root if needed, then execute merge.
    if (mainSnap.branch !== targetBranch) {
      await runGit(project.rootPath, ['checkout', targetBranch]);
    }

    const strategy: MergeStrategy = input.strategy ?? 'ff-or-no-ff';
    try {
      if (strategy === 'squash') {
        await runGit(project.rootPath, ['merge', '--squash', sourceBranch]);
        await runGit(project.rootPath, ['commit', '-m', `feat: merge ${task0.title} (${sourceBranch})`]);
      } else if (strategy === 'no-ff') {
        await runGit(project.rootPath, ['merge', '--no-ff', sourceBranch, '-m', `Merge branch '${sourceBranch}' into ${targetBranch}`]);
      } else if (strategy === 'ff-only') {
        await runGit(project.rootPath, ['merge', '--ff-only', sourceBranch]);
      } else {
        try {
          await runGit(project.rootPath, ['merge', '--ff-only', sourceBranch]);
        } catch {
          await runGit(project.rootPath, ['merge', '--no-ff', sourceBranch, '-m', `Merge branch '${sourceBranch}' into ${targetBranch}`]);
        }
      }
    } catch (err) {
      const conflictFiles = await listConflictFiles(project.rootPath);
      try {
        await runGit(project.rootPath, ['merge', '--abort']);
      } catch {
        // Ignore if fast-forward failed without starting a merge state.
      }
      const retryCount = task0.mergeRetryCount + 1;
      const failedTask = this.storage.assets.updateTaskExecutionState(task0.taskId, {
        mergeConflictFiles: conflictFiles,
        mergeRetryCount: retryCount,
        errorMessage: `Merge conflict into ${targetBranch}: ${conflictFiles.join(', ') || (err instanceof Error ? err.message : String(err))}`,
        updatedAt: this.now(),
      });
      this.callbacks.onTaskUpdated?.(failedTask.roomId, failedTask);
      this.callbacks.onTelemetryDirty?.();
      await this.callbacks.postRoomNotice?.({
        roomId: failedTask.roomId,
        content: `Merge aborted for "${failedTask.title}" into \`${targetBranch}\` (${conflictFiles.join(', ') || 'conflict'}). Repository left spotless.`,
      }).catch(() => {});
      throw new TailAgentError(
        'MERGE_CONFLICT',
        `Merge conflict integrating ${sourceBranch} into ${targetBranch}`,
        409,
        { details: { conflictFiles, retryCount, abortedCleanly: true } },
      );
    }

    const mergeCommitSha = (await runGit(project.rootPath, ['rev-parse', 'HEAD'])).trim();
    const updatedTask = this.storage.assets.updateTaskExecutionState(task0.taskId, {
      status: 'merged',
      mergeCommitSha,
      mergeConflictFiles: [],
      writeLockHeld: false,
      needsReverify: false,
      errorMessage: null,
      updatedAt: this.now(),
    });

    this.callbacks.onTaskUpdated?.(updatedTask.roomId, updatedTask);
    this.callbacks.onWorkspacesUpdated?.(
      this.workspaceManager.listProjects(),
      this.workspaceManager.listWorkspaces(),
    );
    this.callbacks.onTelemetryDirty?.();
    await this.callbacks.postRoomNotice?.({
      roomId: updatedTask.roomId,
      content: `Merged "${updatedTask.title}" (\`${sourceBranch}\` → \`${targetBranch}\`, commit \`${mergeCommitSha.slice(0, 8)}\`). Worktree is now eligible for Project GC.`,
    }).catch(() => {});

    return {
      task: updatedTask,
      mergeCommitSha,
      targetBranch,
      sourceBranch,
      patchIdPreserved: true,
    };
  }

  async executeMergeStack(input: {
    readonly projectId?: ProjectId;
    readonly taskIds?: readonly TaskId[];
    readonly strategy?: MergeStrategy;
    readonly actorPeerId?: PeerId;
  }): Promise<MergeStackExecutionResult> {
    const inspection = await this.inspectStack(input.projectId);
    if (inspection.cycleTaskIds.length > 0) {
      throw new TailAgentError(
        'DEPENDENCY_CYCLE',
        `Cannot execute merge stack with dependency cycle: ${inspection.cycleTaskIds.join(', ')}`,
        409,
      );
    }
    const filterSet = input.taskIds && input.taskIds.length > 0 ? new Set(input.taskIds) : null;
    const queue = inspection.entries.filter(
      (entry) => entry.status !== 'merged' && (!filterSet || filterSet.has(entry.taskId)),
    );

    const merged: MergeTaskResult[] = [];
    for (const entry of queue) {
      try {
        const result = await this.executeTaskMerge({
          taskId: entry.taskId,
          ...(input.strategy ? { strategy: input.strategy } : {}),
          ...(input.actorPeerId ? { actorPeerId: input.actorPeerId } : {}),
        });
        merged.push(result);
      } catch (err) {
        if (err instanceof TailAgentError) {
          const conflictFiles = Array.isArray(err.details?.conflictFiles)
            ? err.details.conflictFiles.filter((f): f is string => typeof f === 'string')
            : undefined;
          return {
            merged,
            stoppedAt: {
              taskId: entry.taskId,
              code: err.code,
              message: err.message,
              ...(conflictFiles ? { conflictFiles } : {}),
            },
          };
        }
        return {
          merged,
          stoppedAt: {
            taskId: entry.taskId,
            code: 'MERGE_FAILED',
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    return { merged };
  }
}
