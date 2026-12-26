import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { promisify } from 'node:util';
import { classifyPlaybook } from './playbooks.ts';
import type { TailAgentStorage } from './storage.ts';
import {
  TailAgentError,
  type PeerId,
  type ProjectId,
  type ProjectRecord,
  type RoomId,
  type RoomWorkspaceBindingView,
  type TaskDetail,
  type TaskId,
  type TaskMode,
  type TaskPlanStepStatus,
  type TaskRecord,
  type TaskRevisionAuthorKind,
  type TaskRevisionRecord,
  type WorkspaceId,
  type WorkspaceRecord,
} from './types.ts';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;

export interface ParsedGitWorktreeEntry {
  readonly path: string;
  readonly headSha: string | null;
  readonly branch: string | null;
  readonly detached: boolean;
  readonly bare: boolean;
  readonly prunable: boolean;
}

export function parseGitWorktreePorcelain(stdout: string): ParsedGitWorktreeEntry[] {
  const entries: ParsedGitWorktreeEntry[] = [];
  const blocks = stdout
    .split(/\r?\n\r?\n+/)
    .map((block) => block.trim())
    .filter(Boolean);

  for (const block of blocks) {
    let wtPath = '';
    let headSha: string | null = null;
    let branch: string | null = null;
    let detached = false;
    let bare = false;
    let prunable = false;

    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        headSha = line.slice('HEAD '.length).trim() || null;
      } else if (line.startsWith('branch ')) {
        const ref = line.slice('branch '.length).trim();
        branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (line === 'detached') {
        detached = true;
      } else if (line === 'bare') {
        bare = true;
      } else if (line.startsWith('prunable')) {
        prunable = true;
      }
    }

    if (wtPath) {
      entries.push({ path: wtPath, headSha, branch, detached, bare, prunable });
    }
  }
  return entries;
}

function expandLocalPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new TailAgentError('INVALID_WORKSPACE_PATH', 'Workspace directory path cannot be empty', 400);
  }
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return res.stdout;
}

async function readDirtyCount(worktreePath: string): Promise<number> {
  try {
    const out = await runGit(worktreePath, ['status', '--porcelain']);
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean).length;
  } catch {
    return 0;
  }
}

function inferTaskMode(playbookName: string, explicitMode?: TaskMode): TaskMode {
  if (explicitMode) return explicitMode;
  const clean = playbookName.trim().toLowerCase();
  if (clean === 'worktree-cleanup') return 'maintenance';
  const cls = classifyPlaybook(clean);
  if (cls.mutationMode === 'read-only') {
    return cls.sessionPolicy === 'fresh-blind' ? 'verify_only' : 'read_only';
  }
  return 'write';
}

export interface WorkspaceManagerCallbacks {
  readonly onWorkspacesUpdated?: (projects: readonly ProjectRecord[], workspaces: readonly WorkspaceRecord[]) => void;
  readonly onRoomWorkspacesUpdated?: (roomId: RoomId, workspaces: readonly RoomWorkspaceBindingView[]) => void;
  readonly onTaskUpdated?: (roomId: RoomId, task: TaskRecord, latestRevision?: TaskRevisionRecord) => void;
}

export class WorkspaceManager {
  private readonly localPeerId: PeerId;
  private readonly storage: TailAgentStorage;
  private readonly now: () => number;
  private readonly callbacks: WorkspaceManagerCallbacks;

  constructor(options: {
    readonly localPeerId: PeerId;
    readonly storage: TailAgentStorage;
    readonly now?: () => number;
    readonly callbacks?: WorkspaceManagerCallbacks;
  }) {
    this.localPeerId = options.localPeerId;
    this.storage = options.storage;
    this.now = options.now ?? Date.now;
    this.callbacks = options.callbacks ?? {};
  }

  assertRoomMutationAllowed(roomId: RoomId, actorPeerId?: PeerId): void {
    const room = this.storage.getRoom(roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    if (room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Cannot modify workspaces or tasks in a closed room', 409);
    }
    // Check if the local node itself joined this room as a LAN guest.
    const localHostGrant = this.storage.getActiveRoomGrant(roomId, room.ownerPeerId, 'host');
    const localGuestMember = room.members.some((m) => m.peerId === this.localPeerId && m.isGuest);
    if (localHostGrant || localGuestMember) {
      throw new TailAgentError(
        'GUEST_FORBIDDEN',
        'LAN room guests cannot bind workspaces or create, edit, or confirm tasks.',
        403,
      );
    }
    // Also reject if an explicit remote actorPeerId is a guest of this room.
    if (actorPeerId && actorPeerId !== this.localPeerId) {
      const actorGuestGrant = this.storage.getActiveRoomGrant(roomId, actorPeerId, 'guest');
      const actorGuestMember = room.members.some((m) => m.peerId === actorPeerId && m.isGuest);
      if (actorGuestGrant || actorGuestMember) {
        throw new TailAgentError(
          'GUEST_FORBIDDEN',
          'LAN room guests cannot bind workspaces or create, edit, or confirm tasks.',
          403,
        );
      }
    }
  }

  private emitWorkspaceSnapshot(): void {
    this.callbacks.onWorkspacesUpdated?.(
      this.storage.assets.listProjects(this.localPeerId),
      this.storage.assets.listWorkspaces({ peerId: this.localPeerId }),
    );
  }

  async registerProject(input: {
    readonly path: string;
    readonly name?: string;
  }): Promise<{
    readonly project: ProjectRecord;
    readonly workspaces: readonly WorkspaceRecord[];
    readonly matchedWorkspace: WorkspaceRecord;
  }> {
    const resolvedInput = expandLocalPath(input.path);
    if (!existsSync(resolvedInput)) {
      throw new TailAgentError('INVALID_WORKSPACE_PATH', `Directory does not exist: ${resolvedInput}`, 400);
    }
    let stats;
    try {
      stats = statSync(resolvedInput);
    } catch {
      throw new TailAgentError('INVALID_WORKSPACE_PATH', `Cannot access directory: ${resolvedInput}`, 400);
    }
    if (!stats.isDirectory()) {
      throw new TailAgentError('INVALID_WORKSPACE_PATH', `Path is not a directory: ${resolvedInput}`, 400);
    }

    let toplevelRaw: string;
    try {
      toplevelRaw = (await runGit(resolvedInput, ['rev-parse', '--show-toplevel'])).trim();
    } catch {
      throw new TailAgentError('NOT_A_GIT_REPO', `Directory is not inside a Git repository: ${resolvedInput}`, 400);
    }
    if (!toplevelRaw) {
      throw new TailAgentError('NOT_A_GIT_REPO', `Could not resolve Git root for: ${resolvedInput}`, 400);
    }
    const toplevelReal = safeRealpath(toplevelRaw);

    let wtOutput: string;
    try {
      wtOutput = await runGit(toplevelReal, ['worktree', 'list', '--porcelain']);
    } catch (err) {
      throw new TailAgentError(
        'GIT_WORKTREE_ERROR',
        `Failed to enumerate git worktrees: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }

    const parsedEntries = parseGitWorktreePorcelain(wtOutput);
    if (parsedEntries.length === 0) {
      throw new TailAgentError('GIT_WORKTREE_ERROR', `No git worktrees returned for ${toplevelReal}`, 500);
    }

    const mainEntry = parsedEntries[0]!;
    const mainRootReal = safeRealpath(mainEntry.path);

    let remoteUrl: string | null = null;
    try {
      const out = (await runGit(mainRootReal, ['config', '--get', 'remote.origin.url'])).trim();
      if (out) remoteUrl = out;
    } catch {
      remoteUrl = null;
    }

    let defaultBranch = mainEntry.branch || 'main';
    try {
      const symRef = (await runGit(mainRootReal, ['symbolic-ref', 'refs/remotes/origin/HEAD'])).trim();
      const prefix = 'refs/remotes/origin/';
      if (symRef.startsWith(prefix)) {
        const branch = symRef.slice(prefix.length).trim();
        if (branch) defaultBranch = branch;
      }
    } catch {
      // Fallback to main worktree branch or 'main'.
    }

    const nowMs = this.now();
    const projectName = input.name?.trim() || basename(mainRootReal) || 'repo';
    const project = this.storage.assets.upsertProject({
      peerId: this.localPeerId,
      name: projectName,
      rootPath: mainRootReal,
      defaultBranch,
      remoteUrl,
      nowMs,
    });

    const activePaths = new Set<string>();
    const discoveredWorkspaces: WorkspaceRecord[] = [];
    let matchedWorkspace: WorkspaceRecord | undefined;

    for (let i = 0; i < parsedEntries.length; i++) {
      const entry = parsedEntries[i]!;
      const realEntryPath = safeRealpath(entry.path);
      activePaths.add(realEntryPath);
      const dirtyCount = entry.bare ? 0 : await readDirtyCount(realEntryPath);
      const ws = this.storage.assets.upsertWorkspace({
        projectId: project.projectId,
        peerId: this.localPeerId,
        kind: i === 0 ? 'main' : 'worktree',
        path: realEntryPath,
        branch: entry.branch ?? (entry.detached ? 'DETACHED' : null),
        baseBranch: i === 0 ? null : defaultBranch,
        isDirty: dirtyCount > 0,
        dirtyCount,
        status: entry.prunable ? 'stale' : 'active',
        nowMs,
      });
      discoveredWorkspaces.push(ws);
      if (realEntryPath === toplevelReal) {
        matchedWorkspace = ws;
      }
    }

    this.storage.assets.markMissingProjectWorktreesRemoved(project.projectId, activePaths, nowMs);
    this.emitWorkspaceSnapshot();

    return {
      project,
      workspaces: discoveredWorkspaces,
      matchedWorkspace: matchedWorkspace ?? discoveredWorkspaces[0]!,
    };
  }

  async refreshProject(projectId: ProjectId): Promise<{
    readonly project: ProjectRecord;
    readonly workspaces: readonly WorkspaceRecord[];
  }> {
    const project = this.storage.assets.getProject(projectId);
    if (!project || project.peerId !== this.localPeerId) {
      throw new TailAgentError('PROJECT_NOT_FOUND', `Local project not found: ${projectId}`, 404);
    }
    const res = await this.registerProject({ path: project.rootPath, name: project.name });
    return { project: res.project, workspaces: res.workspaces };
  }

  listProjects(): ProjectRecord[] {
    return this.storage.assets.listProjects(this.localPeerId);
  }

  listWorkspaces(options?: { readonly projectId?: ProjectId; readonly includeRemoved?: boolean }): WorkspaceRecord[] {
    return this.storage.assets.listWorkspaces({
      peerId: this.localPeerId,
      ...(options?.projectId ? { projectId: options.projectId } : {}),
      ...(options?.includeRemoved !== undefined ? { includeRemoved: options.includeRemoved } : {}),
    });
  }

  listRoomWorkspaces(roomId: RoomId): RoomWorkspaceBindingView[] {
    return this.storage.assets.listRoomWorkspaceBindings(roomId);
  }

  listAllRoomWorkspaces(): Record<string, RoomWorkspaceBindingView[]> {
    return this.storage.assets.listAllRoomWorkspaceBindings();
  }

  async bindWorkspaceToRoom(input: {
    readonly roomId: RoomId;
    readonly workspaceId?: WorkspaceId;
    readonly path?: string;
    readonly isDefault?: boolean;
    readonly actorPeerId?: PeerId;
  }): Promise<RoomWorkspaceBindingView[]> {
    this.assertRoomMutationAllowed(input.roomId, input.actorPeerId);

    let targetWorkspaceId = input.workspaceId;
    if (input.path !== undefined && input.path.trim()) {
      const discovered = await this.registerProject({ path: input.path });
      targetWorkspaceId = discovered.matchedWorkspace.workspaceId;
    }
    if (!targetWorkspaceId) {
      throw new TailAgentError('INVALID_REQUEST', 'Either workspaceId or path is required', 400);
    }

    const ws = this.storage.assets.getWorkspace(targetWorkspaceId);
    if (!ws || ws.peerId !== this.localPeerId || ws.status === 'removed') {
      throw new TailAgentError('WORKSPACE_NOT_FOUND', `Local workspace not found: ${targetWorkspaceId}`, 404);
    }

    const bindings = this.storage.assets.bindRoomWorkspace({
      roomId: input.roomId,
      workspaceId: ws.workspaceId,
      ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
      boundByPeerId: input.actorPeerId ?? this.localPeerId,
      createdAt: this.now(),
    });
    this.callbacks.onRoomWorkspacesUpdated?.(input.roomId, bindings);
    return bindings;
  }

  unbindWorkspaceFromRoom(input: {
    readonly roomId: RoomId;
    readonly workspaceId: WorkspaceId;
    readonly actorPeerId?: PeerId;
  }): RoomWorkspaceBindingView[] {
    this.assertRoomMutationAllowed(input.roomId, input.actorPeerId);
    const bindings = this.storage.assets.unbindRoomWorkspace(input.roomId, input.workspaceId);
    this.callbacks.onRoomWorkspacesUpdated?.(input.roomId, bindings);
    return bindings;
  }

  listRoomTasks(roomId: RoomId): TaskRecord[] {
    if (!this.storage.getRoom(roomId)) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    return this.storage.assets.listTasks({ roomId });
  }

  listAllTasks(): TaskRecord[] {
    return this.storage.assets.listTasks();
  }

  listTasksByRoomMap(): Record<string, TaskRecord[]> {
    return this.storage.assets.listTasksByRoomMap();
  }

  getTaskDetail(taskId: TaskId): TaskDetail {
    const task = this.storage.assets.getTask(taskId);
    if (!task) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    const revisions = this.storage.assets.listTaskRevisions(taskId);
    return { task, revisions };
  }

  createTaskDraft(input: {
    readonly roomId: RoomId;
    readonly title: string;
    readonly playbookName: string;
    readonly specMarkdown: string;
    readonly workspaceId?: WorkspaceId | null;
    readonly parentTaskId?: TaskId | null;
    readonly dependsOnTaskId?: TaskId | null;
    readonly baseBranch?: string | null;
    readonly mode?: TaskMode;
    readonly authorKind?: TaskRevisionAuthorKind;
    readonly changeNote?: string | null;
    readonly actorPeerId?: PeerId;
  }): TaskDetail {
    this.assertRoomMutationAllowed(input.roomId, input.actorPeerId);

    const title = input.title.trim();
    if (!title || title.length > 160) {
      throw new TailAgentError('INVALID_TASK_TITLE', 'Task title must be 1–160 characters', 400);
    }
    const playbookName = input.playbookName.trim().toLowerCase() || 'feature';
    const specMarkdown = input.specMarkdown.trim();
    if (!specMarkdown) {
      throw new TailAgentError('EMPTY_TASK_SPEC', 'Task specification Markdown cannot be empty', 400);
    }

    let workspaceId: WorkspaceId | null;
    if (input.workspaceId !== undefined) {
      workspaceId = input.workspaceId;
      if (workspaceId !== null) {
        const ws = this.storage.assets.getWorkspace(workspaceId);
        if (!ws || ws.peerId !== this.localPeerId || ws.status === 'removed') {
          throw new TailAgentError('WORKSPACE_NOT_FOUND', `Local workspace not found: ${workspaceId}`, 404);
        }
      }
    } else {
      const bindings = this.storage.assets.listRoomWorkspaceBindings(input.roomId);
      const defaultBinding = bindings.find((b) => b.isDefault) ?? bindings[0];
      workspaceId = defaultBinding ? defaultBinding.workspaceId : null;
    }

    const mode = inferTaskMode(playbookName, input.mode);
    const detail = this.storage.assets.createTaskWithInitialRevision({
      roomId: input.roomId,
      ownerPeerId: this.localPeerId,
      playbookName,
      mode,
      title,
      workspaceId,
      ...(input.parentTaskId !== undefined ? { parentTaskId: input.parentTaskId } : {}),
      ...(input.dependsOnTaskId !== undefined ? { dependsOnTaskId: input.dependsOnTaskId } : {}),
      ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
      authorKind: input.authorKind ?? 'human',
      specMarkdown,
      changeNote: input.changeNote ?? 'Initial draft',
      nowMs: this.now(),
    });
    this.callbacks.onTaskUpdated?.(input.roomId, detail.task, detail.revisions[0]);
    return detail;
  }

  reviseTask(input: {
    readonly taskId: TaskId;
    readonly expectedRev: number;
    readonly specMarkdown: string;
    readonly title?: string;
    readonly playbookName?: string;
    readonly workspaceId?: WorkspaceId | null;
    readonly dependsOnTaskId?: TaskId | null;
    readonly baseBranch?: string | null;
    readonly mode?: TaskMode;
    readonly authorKind?: TaskRevisionAuthorKind;
    readonly changeNote?: string | null;
    readonly actorPeerId?: PeerId;
  }): { readonly task: TaskRecord; readonly revision: TaskRevisionRecord } {
    const existing = this.storage.assets.getTask(input.taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
    }
    this.assertRoomMutationAllowed(existing.roomId, input.actorPeerId);

    if (
      existing.status === 'merged' ||
      existing.status === 'cancelled' ||
      existing.status === 'archived'
    ) {
      throw new TailAgentError('TASK_TERMINAL', `Task ${existing.taskId} is ${existing.status} and cannot be revised`, 409);
    }
    if (!Number.isInteger(input.expectedRev) || input.expectedRev < 1) {
      throw new TailAgentError('INVALID_EXPECTED_REV', 'expectedRev must be a positive integer', 400);
    }
    const specMarkdown = input.specMarkdown.trim();
    if (!specMarkdown) {
      throw new TailAgentError('EMPTY_TASK_SPEC', 'Task specification Markdown cannot be empty', 400);
    }

    let nextTitle: string | undefined;
    if (input.title !== undefined) {
      const trimmed = input.title.trim();
      if (!trimmed || trimmed.length > 160) {
        throw new TailAgentError('INVALID_TASK_TITLE', 'Task title must be 1–160 characters', 400);
      }
      nextTitle = trimmed;
    }

    if (input.workspaceId !== undefined && input.workspaceId !== null) {
      const ws = this.storage.assets.getWorkspace(input.workspaceId);
      if (!ws || ws.peerId !== this.localPeerId || ws.status === 'removed') {
        throw new TailAgentError('WORKSPACE_NOT_FOUND', `Local workspace not found: ${input.workspaceId}`, 404);
      }
    }

    const nextPlaybook = input.playbookName !== undefined ? input.playbookName.trim().toLowerCase() : undefined;
    const nextMode = input.mode !== undefined
      ? input.mode
      : (nextPlaybook ? inferTaskMode(nextPlaybook) : undefined);

    const updated = this.storage.assets.reviseTaskCas({
      taskId: input.taskId,
      expectedRev: input.expectedRev,
      authorKind: input.authorKind ?? 'human',
      specMarkdown,
      ...(nextTitle !== undefined ? { title: nextTitle } : {}),
      ...(nextPlaybook !== undefined ? { playbookName: nextPlaybook } : {}),
      ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {}),
      ...(input.dependsOnTaskId !== undefined ? { dependsOnTaskId: input.dependsOnTaskId } : {}),
      ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
      ...(nextMode !== undefined ? { mode: nextMode } : {}),
      ...(input.changeNote !== undefined ? { changeNote: input.changeNote } : {}),
      nowMs: this.now(),
    });
    this.callbacks.onTaskUpdated?.(updated.task.roomId, updated.task, updated.revision);
    return updated;
  }

  confirmTask(input: {
    readonly taskId: TaskId;
    readonly expectedRev: number;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    const existing = this.storage.assets.getTask(input.taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
    }
    this.assertRoomMutationAllowed(existing.roomId, input.actorPeerId);

    if (!Number.isInteger(input.expectedRev) || input.expectedRev < 1) {
      throw new TailAgentError('INVALID_EXPECTED_REV', 'expectedRev must be a positive integer', 400);
    }
    const latestRev = this.storage.assets.getLatestTaskRevision(existing.taskId);
    if (!existing.title.trim() || !latestRev || !latestRev.specMarkdown.trim()) {
      throw new TailAgentError('EMPTY_TASK_SPEC', 'Task title and Markdown specification are required before confirming', 400);
    }
    if (!existing.workspaceId || !this.storage.assets.isWorkspaceBoundToRoom(existing.roomId, existing.workspaceId)) {
      throw new TailAgentError(
        'WORKSPACE_REQUIRED',
        'Bind a workspace to this room and select it as the target workspace before confirming.',
        400,
      );
    }

    const updated = this.storage.assets.confirmTaskCas({
      taskId: input.taskId,
      expectedRev: input.expectedRev,
      nowMs: this.now(),
    });
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    return updated;
  }

  cancelTask(input: {
    readonly taskId: TaskId;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    const existing = this.storage.assets.getTask(input.taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
    }
    this.assertRoomMutationAllowed(existing.roomId, input.actorPeerId);
    if (existing.status === 'completed' || existing.status === 'merged' || existing.status === 'archived') {
      throw new TailAgentError('TASK_TERMINAL', `Task ${existing.taskId} is already ${existing.status}`, 409);
    }
    const updated = this.storage.assets.cancelTask(existing.taskId, this.now());
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    return updated;
  }

  acquireTaskWriteLock(taskId: TaskId): TaskRecord {
    const existing = this.storage.assets.getTask(taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    this.assertRoomMutationAllowed(existing.roomId);
    const updated = this.storage.assets.acquireWriteLock(taskId, this.now());
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    return updated;
  }

  releaseTaskWriteLock(taskId: TaskId): TaskRecord {
    const existing = this.storage.assets.getTask(taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    this.assertRoomMutationAllowed(existing.roomId);
    const updated = this.storage.assets.releaseWriteLock(taskId, this.now());
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    return updated;
  }

  updateTaskPlanStep(input: {
    readonly taskId: TaskId;
    readonly stepId: string;
    readonly status?: TaskPlanStepStatus;
    readonly title?: string;
    readonly evidence?: string | null;
    readonly durationMs?: number | null;
    readonly statusSummary?: string | null;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    const existing = this.storage.assets.getTask(input.taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
    }
    this.assertRoomMutationAllowed(existing.roomId, input.actorPeerId);
    if (existing.status === 'merged' || existing.status === 'cancelled' || existing.status === 'archived') {
      throw new TailAgentError('TASK_TERMINAL', `Task ${existing.taskId} is ${existing.status} and cannot be updated`, 409);
    }
    const updated = this.storage.assets.updateTaskPlanStep({
      taskId: input.taskId,
      stepId: input.stepId,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
      ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
      ...(input.statusSummary !== undefined ? { statusSummary: input.statusSummary } : {}),
      nowMs: this.now(),
    });
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    return updated;
  }

  addTaskPlanStep(input: {
    readonly taskId: TaskId;
    readonly title: string;
    readonly status?: TaskPlanStepStatus;
    readonly evidence?: string;
    readonly statusSummary?: string | null;
    readonly addedDynamically?: boolean;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    const existing = this.storage.assets.getTask(input.taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
    }
    this.assertRoomMutationAllowed(existing.roomId, input.actorPeerId);
    if (existing.status === 'merged' || existing.status === 'cancelled' || existing.status === 'archived') {
      throw new TailAgentError('TASK_TERMINAL', `Task ${existing.taskId} is ${existing.status} and cannot be updated`, 409);
    }
    const updated = this.storage.assets.addTaskPlanStep({
      taskId: input.taskId,
      title: input.title,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
      ...(input.statusSummary !== undefined ? { statusSummary: input.statusSummary } : {}),
      addedDynamically: input.addedDynamically ?? true,
      nowMs: this.now(),
    });
    this.callbacks.onTaskUpdated?.(updated.roomId, updated);
    return updated;
  }
}
