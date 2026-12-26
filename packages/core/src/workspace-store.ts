import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { parsePlanStepsFromMarkdown, parseTaskPlanStepsJson } from './plan-progress.ts';
import {
  isAuditId,
  isHandSessionId,
  isNodePermissionPreset,
  isPeerId,
  isProjectId,
  isRecord,
  isTaskId,
  isTaskMode,
  isTaskReviewVerdict,
  isTaskStatus,
  isWorkspaceId,
  parseAuditId,
  parseHandSessionId,
  parsePeerId,
  parseProjectId,
  parseRoomId,
  parseTaskId,
  parseWorkspaceId,
  TailAgentError,
  type AuditId,
  type HandSessionId,
  type HandSessionRecord,
  type HandSessionRole,
  type HandSessionStatus,
  type MaintenanceAuditKind,
  type MaintenanceAuditRecord,
  type MaintenanceAuditStatus,
  type PeerId,
  type ProjectId,
  type ProjectRecord,
  type RoomId,
  type RoomWorkspaceBinding,
  type RoomWorkspaceBindingView,
  type TaskDetail,
  type TaskId,
  type TaskMode,
  type TaskPlanStep,
  type TaskPlanStepStatus,
  type TaskRecord,
  type TaskReviewVerdict,
  type TaskRevisionAuthorKind,
  type TaskRevisionRecord,
  type TaskStatus,
  type TaskVerdict,
  type WorkspaceId,
  type WorkspaceKind,
  type WorkspaceRecord,
  type WorkspaceStatus,
} from './types.ts';

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseWorkspaceKind(value: unknown): WorkspaceKind {
  return value === 'worktree' ? 'worktree' : 'main';
}

function parseWorkspaceStatus(value: unknown): WorkspaceStatus {
  if (value === 'active' || value === 'idle' || value === 'stale' || value === 'pending_gc' || value === 'removed') {
    return value;
  }
  return 'active';
}

function parseAuthorKind(value: unknown): TaskRevisionAuthorKind {
  if (value === 'mouth' || value === 'brain' || value === 'human') return value;
  return 'human';
}

function parseVerdict(value: unknown): TaskVerdict | null {
  if (value === 'PASS' || value === 'PASS+NOTES' || value === 'FAIL') return value;
  return null;
}

function parseHandRole(value: unknown): HandSessionRole {
  if (value === 'reader' || value === 'writer' || value === 'verifier' || value === 'maintenance') {
    return value;
  }
  return 'reader';
}

function parseHandStatus(value: unknown): HandSessionStatus {
  if (
    value === 'idle' ||
    value === 'running' ||
    value === 'awaiting_approval' ||
    value === 'draining' ||
    value === 'superseded' ||
    value === 'closed'
  ) {
    return value;
  }
  return 'idle';
}

function parseAuditKind(value: unknown): MaintenanceAuditKind {
  return value === 'merge_stack' ? 'merge_stack' : 'worktree_gc';
}

function parseAuditStatus(value: unknown): MaintenanceAuditStatus {
  if (value === 'approved' || value === 'executed' || value === 'dismissed' || value === 'pending_confirm') {
    return value;
  }
  return 'pending_confirm';
}

function rowToProject(row: unknown): ProjectRecord {
  if (!isRecord(row)) throw new Error('Invalid project row');
  return {
    projectId: parseProjectId(row.project_id),
    peerId: parsePeerId(row.peer_id),
    name: asString(row.name),
    rootPath: asString(row.root_path),
    defaultBranch: asString(row.default_branch, 'main'),
    remoteUrl: asNullableString(row.remote_url),
    gcIntervalMs: asNumber(row.gc_interval_ms, 604_800_000),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

function rowToWorkspace(row: unknown): WorkspaceRecord {
  if (!isRecord(row)) throw new Error('Invalid workspace row');
  const rawTaskId = asNullableString(row.task_id);
  return {
    workspaceId: parseWorkspaceId(row.workspace_id),
    projectId: parseProjectId(row.project_id),
    peerId: parsePeerId(row.peer_id),
    kind: parseWorkspaceKind(row.kind),
    path: asString(row.path),
    branch: asNullableString(row.branch),
    baseBranch: asNullableString(row.base_branch),
    taskId: rawTaskId && isTaskId(rawTaskId) ? rawTaskId : null,
    isDirty: asNumber(row.is_dirty) === 1,
    dirtyCount: asNumber(row.dirty_count, 0),
    status: parseWorkspaceStatus(row.status),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function rowToTask(row: unknown): TaskRecord {
  if (!isRecord(row)) throw new Error('Invalid task row');
  const rawParent = asNullableString(row.parent_task_id);
  const rawDepends = asNullableString(row.depends_on_task_id);
  const rawReviewOf = asNullableString(row.review_of_task_id);
  const rawTargetPeer = asNullableString(row.target_peer_id);
  const rawRemoteTask = asNullableString(row.remote_task_id);
  const rawWs = asNullableString(row.workspace_id);
  const rawActiveHs = asNullableString(row.active_hand_session_id);
  const rawAuthorHs = asNullableString(row.author_hand_session_id);
  const rawVerifier = asNullableString(row.verifier_peer_id);
  const rawVerifierHs = asNullableString(row.verifier_hand_session_id);
  const rawReviewVerdict = asNullableString(row.review_verdict);
  const updatedAt = asNumber(row.updated_at);
  return {
    taskId: parseTaskId(row.task_id),
    roomId: parseRoomId(row.room_id),
    parentTaskId: rawParent && isTaskId(rawParent) ? rawParent : null,
    dependsOnTaskId: rawDepends && isTaskId(rawDepends) ? rawDepends : null,
    reviewOfTaskId: rawReviewOf && isTaskId(rawReviewOf) ? rawReviewOf : null,
    ownerPeerId: parsePeerId(row.owner_peer_id),
    targetPeerId: rawTargetPeer && isPeerId(rawTargetPeer) ? rawTargetPeer : null,
    remoteTaskId: rawRemoteTask && isTaskId(rawRemoteTask) ? rawRemoteTask : null,
    playbookName: asString(row.playbook_name),
    mode: isTaskMode(row.mode) ? row.mode : 'read_only',
    title: asString(row.title),
    status: isTaskStatus(row.status) ? row.status : 'drafting',
    currentRev: asNumber(row.current_rev, 1),
    confirmedRev: asNullableNumber(row.confirmed_rev),
    workspaceId: rawWs && isWorkspaceId(rawWs) ? rawWs : null,
    writeLockHeld: asNumber(row.write_lock_held) === 1,
    activeHandSessionId: rawActiveHs && isHandSessionId(rawActiveHs) ? rawActiveHs : null,
    authorHandSessionId: rawAuthorHs && isHandSessionId(rawAuthorHs) ? rawAuthorHs : null,
    authorExternalConvId: asNullableString(row.author_external_conv_id),
    prNumber: asNullableNumber(row.pr_number),
    headSha: asNullableString(row.head_sha),
    verdictSha: asNullableString(row.verdict_sha),
    patchId: asNullableString(row.patch_id),
    verdict: parseVerdict(row.verdict),
    reviewVerdict: isTaskReviewVerdict(rawReviewVerdict) ? rawReviewVerdict : null,
    blindReviewVerified: asNumber(row.blind_review_verified) === 1,
    verifierPeerId: rawVerifier && isPeerId(rawVerifier) ? rawVerifier : null,
    verifierHandSessionId: rawVerifierHs && isHandSessionId(rawVerifierHs) ? rawVerifierHs : null,
    verifierExternalConvId: asNullableString(row.verifier_external_conv_id),
    needsReverify: asNumber(row.needs_reverify) === 1,
    baseBranch: asNullableString(row.base_branch),
    mergeCommitSha: asNullableString(row.merge_commit_sha),
    mergeConflictFiles: parseStringArrayJson(row.merge_conflict_files_json),
    mergeRetryCount: asNumber(row.merge_retry_count, 0),
    summary: asNullableString(row.summary),
    errorMessage: asNullableString(row.error_message),
    planSteps: parseTaskPlanStepsJson(row.plan_steps_json),
    statusSummary: asNullableString(row.status_summary),
    lastActivityAt: asNullableNumber(row.last_activity_at) ?? updatedAt,
    createdAt: asNumber(row.created_at),
    updatedAt,
  };
}

function rowToTaskRevision(row: unknown): TaskRevisionRecord {
  if (!isRecord(row)) throw new Error('Invalid task_revision row');
  return {
    taskId: parseTaskId(row.task_id),
    rev: asNumber(row.rev, 1),
    authorKind: parseAuthorKind(row.author_kind),
    specMarkdown: asString(row.spec_markdown),
    briefMarkdown: asNullableString(row.brief_markdown),
    playbookName: asString(row.playbook_name),
    changeNote: asNullableString(row.change_note),
    createdAt: asNumber(row.created_at),
  };
}

function rowToHandSession(row: unknown): HandSessionRecord {
  if (!isRecord(row)) throw new Error('Invalid hand_session row');
  const rawTaskId = asNullableString(row.task_id);
  return {
    handSessionId: parseHandSessionId(row.hand_session_id),
    peerId: parsePeerId(row.peer_id),
    workspaceId: parseWorkspaceId(row.workspace_id),
    taskId: rawTaskId && isTaskId(rawTaskId) ? rawTaskId : null,
    runnerKind: asString(row.runner_kind, 'agy'),
    externalConvId: asNullableString(row.external_conv_id),
    role: parseHandRole(row.role),
    model: asString(row.model),
    status: parseHandStatus(row.status),
    turnCount: asNumber(row.turn_count, 0),
    lastSummary: asNullableString(row.last_summary),
    pid: asNullableNumber(row.pid),
    lastHeartbeatAt: asNumber(row.last_heartbeat_at),
    createdAt: asNumber(row.created_at),
  };
}

function rowToAudit(row: unknown): MaintenanceAuditRecord {
  if (!isRecord(row)) throw new Error('Invalid maintenance_audit row');
  return {
    auditId: parseAuditId(row.audit_id),
    projectId: parseProjectId(row.project_id),
    peerId: parsePeerId(row.peer_id),
    kind: parseAuditKind(row.kind),
    dfBefore: asNullableString(row.df_before),
    dfAfter: asNullableString(row.df_after),
    itemsJson: asString(row.items_json, '[]'),
    status: parseAuditStatus(row.status),
    createdAt: asNumber(row.created_at),
    resolvedAt: asNullableNumber(row.resolved_at),
  };
}

function isWriteLockUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(message) && /workspace_id|idx_workspaces_single_active_writer/i.test(message);
}

export function makeProjectId(): ProjectId {
  return parseProjectId(`prj_${randomBytes(10).toString('base64url')}`);
}

export function makeWorkspaceId(): WorkspaceId {
  return parseWorkspaceId(`ws_${randomBytes(10).toString('base64url')}`);
}

export function makeTaskId(): TaskId {
  return parseTaskId(`tsk_${randomBytes(10).toString('base64url')}`);
}

export function makeHandSessionId(): HandSessionId {
  return parseHandSessionId(`hs_${randomBytes(10).toString('base64url')}`);
}

export function makeAuditId(): AuditId {
  return parseAuditId(`aud_${randomBytes(10).toString('base64url')}`);
}

export interface UpsertProjectInput {
  readonly projectId?: ProjectId;
  readonly peerId: PeerId;
  readonly name: string;
  readonly rootPath: string;
  readonly defaultBranch: string;
  readonly remoteUrl: string | null;
  readonly gcIntervalMs?: number;
  readonly nowMs: number;
}

export interface UpsertWorkspaceInput {
  readonly workspaceId?: WorkspaceId;
  readonly projectId: ProjectId;
  readonly peerId: PeerId;
  readonly kind: WorkspaceKind;
  readonly path: string;
  readonly branch: string | null;
  readonly baseBranch: string | null;
  readonly taskId?: TaskId | null;
  readonly isDirty: boolean;
  readonly dirtyCount: number;
  readonly status?: WorkspaceStatus;
  readonly nowMs: number;
}

export interface BindRoomWorkspaceInput {
  readonly roomId: RoomId;
  readonly workspaceId: WorkspaceId;
  readonly isDefault?: boolean;
  readonly boundByPeerId: PeerId;
  readonly createdAt: number;
}

export interface CreateTaskDraftInput {
  readonly taskId?: TaskId;
  readonly roomId: RoomId;
  readonly parentTaskId?: TaskId | null;
  readonly dependsOnTaskId?: TaskId | null;
  readonly reviewOfTaskId?: TaskId | null;
  readonly ownerPeerId: PeerId;
  readonly targetPeerId?: PeerId | null;
  readonly remoteTaskId?: TaskId | null;
  readonly playbookName: string;
  readonly mode: TaskMode;
  readonly title: string;
  readonly status?: TaskStatus;
  readonly confirmedRev?: number | null;
  readonly workspaceId: WorkspaceId | null;
  readonly writeLockHeld?: boolean;
  readonly authorHandSessionId?: HandSessionId | null;
  readonly authorExternalConvId?: string | null;
  readonly headSha?: string | null;
  readonly patchId?: string | null;
  readonly baseBranch?: string | null;
  readonly authorKind: TaskRevisionAuthorKind;
  readonly specMarkdown: string;
  readonly briefMarkdown?: string | null;
  readonly changeNote?: string | null;
  readonly planSteps?: readonly TaskPlanStep[];
  readonly statusSummary?: string | null;
  readonly lastActivityAt?: number;
  readonly nowMs: number;
}

export interface ReviseTaskCasInput {
  readonly taskId: TaskId;
  readonly expectedRev: number;
  readonly authorKind: TaskRevisionAuthorKind;
  readonly specMarkdown: string;
  readonly briefMarkdown?: string | null;
  readonly title?: string;
  readonly playbookName?: string;
  readonly workspaceId?: WorkspaceId | null;
  readonly dependsOnTaskId?: TaskId | null;
  readonly baseBranch?: string | null;
  readonly mode?: TaskMode;
  readonly changeNote?: string | null;
  readonly planSteps?: readonly TaskPlanStep[];
  readonly nowMs: number;
}

export interface ConfirmTaskCasInput {
  readonly taskId: TaskId;
  readonly expectedRev: number;
  readonly nowMs: number;
}

export interface UpsertHandSessionInput {
  readonly handSessionId?: HandSessionId;
  readonly peerId: PeerId;
  readonly workspaceId: WorkspaceId;
  readonly taskId?: TaskId | null;
  readonly runnerKind: string;
  readonly externalConvId?: string | null;
  readonly role: HandSessionRole;
  readonly model: string;
  readonly status: HandSessionStatus;
  readonly turnCount?: number;
  readonly lastSummary?: string | null;
  readonly pid?: number | null;
  readonly lastHeartbeatAt: number;
  readonly createdAt: number;
}

export interface InsertMaintenanceAuditInput {
  readonly auditId?: AuditId;
  readonly projectId: ProjectId;
  readonly peerId: PeerId;
  readonly kind: MaintenanceAuditKind;
  readonly dfBefore?: string | null;
  readonly dfAfter?: string | null;
  readonly itemsJson: string;
  readonly status?: MaintenanceAuditStatus;
  readonly createdAt: number;
  readonly resolvedAt?: number | null;
}

export class WorkspaceTaskStore {
  private readonly db: DatabaseSync;
  private readonly withTransaction: <T>(fn: () => T) => T;

  constructor(db: DatabaseSync, withTransaction: <T>(fn: () => T) => T) {
    this.db = db;
    this.withTransaction = withTransaction;
  }

  upsertProject(input: UpsertProjectInput): ProjectRecord {
    const existing = this.getProjectByRoot(input.peerId, input.rootPath);
    const projectId = existing?.projectId ?? input.projectId ?? makeProjectId();
    const gcIntervalMs = input.gcIntervalMs ?? existing?.gcIntervalMs ?? 604_800_000;
    this.db.prepare(`
      INSERT INTO projects (
        project_id, peer_id, name, root_path, default_branch, remote_url,
        gc_interval_ms, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(peer_id, root_path) DO UPDATE SET
        name = excluded.name,
        default_branch = excluded.default_branch,
        remote_url = excluded.remote_url,
        gc_interval_ms = excluded.gc_interval_ms,
        updated_at = excluded.updated_at
    `).run(
      projectId,
      input.peerId,
      input.name,
      input.rootPath,
      input.defaultBranch,
      input.remoteUrl,
      gcIntervalMs,
      existing?.createdAt ?? input.nowMs,
      input.nowMs,
    );
    return this.getProject(projectId)!;
  }

  getProject(projectId: ProjectId): ProjectRecord | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
    return row ? rowToProject(row) : undefined;
  }

  getProjectByRoot(peerId: PeerId, rootPath: string): ProjectRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE peer_id = ? AND root_path = ?')
      .get(peerId, rootPath);
    return row ? rowToProject(row) : undefined;
  }

  listProjects(peerId?: PeerId): ProjectRecord[] {
    const rows = peerId
      ? this.db.prepare('SELECT * FROM projects WHERE peer_id = ? ORDER BY updated_at DESC, name ASC').all(peerId)
      : this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC, name ASC').all();
    return rows.map((row) => rowToProject(row));
  }

  upsertWorkspace(input: UpsertWorkspaceInput): WorkspaceRecord {
    const existing = this.getWorkspaceByPath(input.peerId, input.path);
    const workspaceId = existing?.workspaceId ?? input.workspaceId ?? makeWorkspaceId();
    const status = input.status ?? (existing?.status === 'pending_gc' ? 'pending_gc' : 'active');
    const taskId = input.taskId !== undefined ? input.taskId : (existing?.taskId ?? null);
    this.db.prepare(`
      INSERT INTO workspaces (
        workspace_id, project_id, peer_id, kind, path, branch, base_branch,
        task_id, is_dirty, dirty_count, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(peer_id, path) DO UPDATE SET
        project_id = excluded.project_id,
        kind = excluded.kind,
        branch = excluded.branch,
        base_branch = excluded.base_branch,
        task_id = excluded.task_id,
        is_dirty = excluded.is_dirty,
        dirty_count = excluded.dirty_count,
        status = excluded.status,
        updated_at = excluded.updated_at
    `).run(
      workspaceId,
      input.projectId,
      input.peerId,
      input.kind,
      input.path,
      input.branch,
      input.baseBranch,
      taskId,
      input.isDirty ? 1 : 0,
      Math.max(0, Math.floor(input.dirtyCount)),
      status,
      existing?.createdAt ?? input.nowMs,
      input.nowMs,
    );
    return this.getWorkspace(workspaceId)!;
  }

  getWorkspace(workspaceId: WorkspaceId): WorkspaceRecord | undefined {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId);
    return row ? rowToWorkspace(row) : undefined;
  }

  getWorkspaceByPath(peerId: PeerId, path: string): WorkspaceRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM workspaces WHERE peer_id = ? AND path = ?')
      .get(peerId, path);
    return row ? rowToWorkspace(row) : undefined;
  }

  listWorkspaces(options?: {
    readonly peerId?: PeerId;
    readonly projectId?: ProjectId;
    readonly includeRemoved?: boolean;
  }): WorkspaceRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options?.peerId) {
      clauses.push('peer_id = ?');
      params.push(options.peerId);
    }
    if (options?.projectId) {
      clauses.push('project_id = ?');
      params.push(options.projectId);
    }
    if (!options?.includeRemoved) {
      clauses.push("status != 'removed'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM workspaces ${where} ORDER BY CASE kind WHEN 'main' THEN 0 ELSE 1 END, updated_at DESC`)
      .all(...params);
    return rows.map((row) => rowToWorkspace(row));
  }

  markMissingProjectWorktreesRemoved(projectId: ProjectId, activePaths: ReadonlySet<string>, updatedAt: number): number {
    const existing = this.listWorkspaces({ projectId, includeRemoved: false });
    let count = 0;
    for (const ws of existing) {
      if (!activePaths.has(ws.path)) {
        this.db.prepare("UPDATE workspaces SET status = 'removed', updated_at = ? WHERE workspace_id = ?")
          .run(updatedAt, ws.workspaceId);
        count += 1;
      }
    }
    return count;
  }

  bindRoomWorkspace(input: BindRoomWorkspaceInput): RoomWorkspaceBindingView[] {
    return this.withTransaction(() => {
      const currentRows = this.db
        .prepare('SELECT workspace_id, is_default FROM room_workspace_bindings WHERE room_id = ?')
        .all(input.roomId);
      const alreadyBound = currentRows.some((r) => isRecord(r) && r.workspace_id === input.workspaceId);
      const shouldBeDefault = input.isDefault === true || currentRows.length === 0;
      if (shouldBeDefault) {
        this.db.prepare('UPDATE room_workspace_bindings SET is_default = 0 WHERE room_id = ?')
          .run(input.roomId);
      }
      if (alreadyBound) {
        if (input.isDefault !== undefined) {
          this.db.prepare('UPDATE room_workspace_bindings SET is_default = ? WHERE room_id = ? AND workspace_id = ?')
            .run(shouldBeDefault ? 1 : 0, input.roomId, input.workspaceId);
        }
      } else {
        this.db.prepare(`
          INSERT INTO room_workspace_bindings (room_id, workspace_id, is_default, bound_by_peer_id, created_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(
          input.roomId,
          input.workspaceId,
          shouldBeDefault ? 1 : 0,
          input.boundByPeerId,
          input.createdAt,
        );
      }
      return this.listRoomWorkspaceBindings(input.roomId);
    });
  }

  unbindRoomWorkspace(roomId: RoomId, workspaceId: WorkspaceId): RoomWorkspaceBindingView[] {
    return this.withTransaction(() => {
      const row = this.db
        .prepare('SELECT is_default FROM room_workspace_bindings WHERE room_id = ? AND workspace_id = ?')
        .get(roomId, workspaceId);
      this.db.prepare('DELETE FROM room_workspace_bindings WHERE room_id = ? AND workspace_id = ?')
        .run(roomId, workspaceId);
      if (isRecord(row) && asNumber(row.is_default) === 1) {
        const next = this.db
          .prepare('SELECT workspace_id FROM room_workspace_bindings WHERE room_id = ? ORDER BY created_at ASC LIMIT 1')
          .get(roomId);
        if (isRecord(next) && typeof next.workspace_id === 'string') {
          this.db.prepare('UPDATE room_workspace_bindings SET is_default = 1 WHERE room_id = ? AND workspace_id = ?')
            .run(roomId, next.workspace_id);
        }
      }
      return this.listRoomWorkspaceBindings(roomId);
    });
  }

  isWorkspaceBoundToRoom(roomId: RoomId, workspaceId: WorkspaceId): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM room_workspace_bindings WHERE room_id = ? AND workspace_id = ?')
      .get(roomId, workspaceId);
    return row !== undefined;
  }

  listRoomWorkspaceBindings(roomId: RoomId): RoomWorkspaceBindingView[] {
    const rows = this.db.prepare(`
      SELECT
        b.room_id AS b_room_id,
        b.workspace_id AS b_workspace_id,
        b.is_default AS b_is_default,
        b.bound_by_peer_id AS b_bound_by_peer_id,
        b.created_at AS b_created_at,
        p.name AS p_name,
        p.default_branch AS p_default_branch,
        w.*
      FROM room_workspace_bindings b
      INNER JOIN workspaces w ON w.workspace_id = b.workspace_id
      INNER JOIN projects p ON p.project_id = w.project_id
      WHERE b.room_id = ?
      ORDER BY b.is_default DESC, b.created_at ASC
    `).all(roomId);
    return rows.map((row) => {
      if (!isRecord(row)) throw new Error('Invalid room_workspace_binding row');
      const workspace = rowToWorkspace(row);
      const binding: RoomWorkspaceBinding = {
        roomId: parseRoomId(row.b_room_id),
        workspaceId: parseWorkspaceId(row.b_workspace_id),
        isDefault: asNumber(row.b_is_default) === 1,
        boundByPeerId: parsePeerId(row.b_bound_by_peer_id),
        createdAt: asNumber(row.b_created_at),
      };
      return {
        ...binding,
        workspace,
        projectName: asString(row.p_name),
        defaultBranch: asString(row.p_default_branch, 'main'),
      };
    });
  }

  listAllRoomWorkspaceBindings(): Record<string, RoomWorkspaceBindingView[]> {
    const rows = this.db.prepare('SELECT DISTINCT room_id FROM room_workspace_bindings').all();
    const out: Record<string, RoomWorkspaceBindingView[]> = {};
    for (const row of rows) {
      if (isRecord(row) && typeof row.room_id === 'string') {
        const roomId = parseRoomId(row.room_id);
        out[roomId] = this.listRoomWorkspaceBindings(roomId);
      }
    }
    return out;
  }

  createTaskWithInitialRevision(input: CreateTaskDraftInput): TaskDetail {
    return this.withTransaction(() => {
      const taskId = input.taskId ?? makeTaskId();
      const planSteps = input.planSteps ?? parsePlanStepsFromMarkdown(input.specMarkdown, { nowMs: input.nowMs });
      try {
        this.db.prepare(`
          INSERT INTO tasks (
            task_id, room_id, parent_task_id, depends_on_task_id, review_of_task_id,
            owner_peer_id, target_peer_id, remote_task_id,
            playbook_name, mode, title, status, current_rev, confirmed_rev,
            workspace_id, write_lock_held, author_hand_session_id, author_external_conv_id,
            head_sha, patch_id, base_branch, plan_steps_json, status_summary, last_activity_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          taskId,
          input.roomId,
          input.parentTaskId ?? null,
          input.dependsOnTaskId ?? null,
          input.reviewOfTaskId ?? null,
          input.ownerPeerId,
          input.targetPeerId ?? null,
          input.remoteTaskId ?? null,
          input.playbookName,
          input.mode,
          input.title,
          input.status ?? 'drafting',
          input.confirmedRev ?? null,
          input.workspaceId,
          input.writeLockHeld ? 1 : 0,
          input.authorHandSessionId ?? null,
          input.authorExternalConvId ?? null,
          input.headSha ?? null,
          input.patchId ?? null,
          input.baseBranch ?? null,
          JSON.stringify(planSteps),
          input.statusSummary ?? null,
          input.lastActivityAt ?? input.nowMs,
          input.nowMs,
          input.nowMs,
        );
      } catch (err) {
        if (isWriteLockUniqueConstraintError(err)) {
          throw new TailAgentError(
            'WORKSPACE_WRITE_LOCKED',
            `Workspace ${input.workspaceId ?? ''} already has an active write task`,
            409,
          );
        }
        throw err;
      }

      this.db.prepare(`
        INSERT INTO task_revisions (
          task_id, rev, author_kind, spec_markdown, brief_markdown,
          playbook_name, change_note, created_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?)
      `).run(
        taskId,
        input.authorKind,
        input.specMarkdown,
        input.briefMarkdown ?? null,
        input.playbookName,
        input.changeNote ?? 'Initial draft',
        input.nowMs,
      );

      const task = this.getTask(taskId)!;
      const revisions = this.listTaskRevisions(taskId);
      return { task, revisions };
    });
  }

  reviseTaskCas(input: ReviseTaskCasInput): { readonly task: TaskRecord; readonly revision: TaskRevisionRecord } {
    return this.withTransaction(() => {
      const existing = this.getTask(input.taskId);
      if (!existing) {
        throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
      }
      if (existing.currentRev !== input.expectedRev) {
        const latestRevision = this.getLatestTaskRevision(input.taskId);
        throw new TailAgentError(
          'REVISION_CONFLICT',
          `Revision conflict for ${input.taskId}: expected rev ${input.expectedRev}, current is rev ${existing.currentRev}`,
          409,
          {
            details: {
              taskId: existing.taskId,
              expectedRev: input.expectedRev,
              currentRev: existing.currentRev,
              task: existing,
              ...(latestRevision ? { latestRevision } : {}),
            },
          },
        );
      }

      const nextRev = existing.currentRev + 1;
      const nextTitle = input.title !== undefined ? input.title : existing.title;
      const nextPlaybook = input.playbookName !== undefined ? input.playbookName : existing.playbookName;
      const nextMode = input.mode !== undefined ? input.mode : existing.mode;
      const nextWorkspaceId = input.workspaceId !== undefined ? input.workspaceId : existing.workspaceId;
      const nextDependsOnTaskId = input.dependsOnTaskId !== undefined ? input.dependsOnTaskId : existing.dependsOnTaskId;
      const nextBaseBranch = input.baseBranch !== undefined ? input.baseBranch : existing.baseBranch;
      const resetConfirm =
        existing.status === 'queued' ||
        existing.status === 'ready' ||
        existing.status === 'completed' ||
        existing.status === 'stopped' ||
        existing.status === 'failed';
      const clearConfirmedInFlight =
        existing.status === 'running' ||
        existing.status === 'dispatching' ||
        existing.status === 'awaiting_approval' ||
        existing.status === 'verifying';
      const nextStatus: TaskStatus = resetConfirm ? 'drafting' : existing.status;
      const nextConfirmedRev: number | null = (resetConfirm || clearConfirmedInFlight) ? null : existing.confirmedRev;

      this.db.prepare(`
        INSERT INTO task_revisions (
          task_id, rev, author_kind, spec_markdown, brief_markdown,
          playbook_name, change_note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        existing.taskId,
        nextRev,
        input.authorKind,
        input.specMarkdown,
        input.briefMarkdown ?? null,
        nextPlaybook,
        input.changeNote ?? null,
        input.nowMs,
      );

      const nextPlanSteps = input.planSteps ?? parsePlanStepsFromMarkdown(input.specMarkdown, {
        priorSteps: existing.planSteps,
        nowMs: input.nowMs,
      });

      try {
        this.db.prepare(`
          UPDATE tasks
          SET title = ?, playbook_name = ?, mode = ?, workspace_id = ?,
              depends_on_task_id = ?, base_branch = ?,
              status = ?, current_rev = ?, confirmed_rev = ?, plan_steps_json = ?, last_activity_at = ?, updated_at = ?
          WHERE task_id = ?
        `).run(
          nextTitle,
          nextPlaybook,
          nextMode,
          nextWorkspaceId,
          nextDependsOnTaskId,
          nextBaseBranch,
          nextStatus,
          nextRev,
          nextConfirmedRev,
          JSON.stringify(nextPlanSteps),
          input.nowMs,
          input.nowMs,
          existing.taskId,
        );
      } catch (err) {
        if (isWriteLockUniqueConstraintError(err)) {
          throw new TailAgentError(
            'WORKSPACE_WRITE_LOCKED',
            `Workspace ${nextWorkspaceId ?? ''} already has an active write task`,
            409,
          );
        }
        throw err;
      }

      const task = this.getTask(existing.taskId)!;
      const revision = this.getTaskRevision(existing.taskId, nextRev)!;
      return { task, revision };
    });
  }

  confirmTaskCas(input: ConfirmTaskCasInput): TaskRecord {
    return this.withTransaction(() => {
      const existing = this.getTask(input.taskId);
      if (!existing) {
        throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
      }
      if (existing.currentRev !== input.expectedRev) {
        const latestRevision = this.getLatestTaskRevision(input.taskId);
        throw new TailAgentError(
          'REVISION_CONFLICT',
          `Revision conflict for ${input.taskId}: expected rev ${input.expectedRev}, current is rev ${existing.currentRev}`,
          409,
          {
            details: {
              taskId: existing.taskId,
              expectedRev: input.expectedRev,
              currentRev: existing.currentRev,
              task: existing,
              ...(latestRevision ? { latestRevision } : {}),
            },
          },
        );
      }
      const canReconfirmFollowup =
        (existing.status === 'running' ||
          existing.status === 'dispatching' ||
          existing.status === 'awaiting_approval' ||
          existing.status === 'verifying' ||
          existing.status === 'stopped' ||
          existing.status === 'failed' ||
          existing.status === 'completed') &&
        existing.confirmedRev !== existing.currentRev;
      if (existing.status !== 'drafting' && existing.status !== 'ready' && !canReconfirmFollowup) {
        throw new TailAgentError(
          'INVALID_TASK_TRANSITION',
          `Task ${existing.taskId} cannot be confirmed from status "${existing.status}"`,
          409,
        );
      }
      this.db.prepare(`
        UPDATE tasks
        SET status = 'queued', confirmed_rev = ?, error_message = NULL, status_summary = NULL, last_activity_at = ?, updated_at = ?
        WHERE task_id = ?
      `).run(existing.currentRev, input.nowMs, input.nowMs, existing.taskId);
      return this.getTask(existing.taskId)!;
    });
  }

  cancelTask(taskId: TaskId, updatedAt: number): TaskRecord {
    return this.withTransaction(() => {
      const existing = this.getTask(taskId);
      if (!existing) {
        throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
      }
      this.db.prepare(`
        UPDATE tasks
        SET status = 'cancelled', write_lock_held = 0, last_activity_at = ?, updated_at = ?
        WHERE task_id = ?
      `).run(updatedAt, updatedAt, taskId);
      return this.getTask(taskId)!;
    });
  }

  acquireWriteLock(taskId: TaskId, updatedAt: number): TaskRecord {
    return this.withTransaction(() => {
      const existing = this.getTask(taskId);
      if (!existing) {
        throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
      }
      if (!existing.workspaceId) {
        throw new TailAgentError('WORKSPACE_REQUIRED', 'Task must have a workspace before acquiring a write lock', 400);
      }
      if (existing.mode === 'read_only' || existing.mode === 'verify_only') {
        throw new TailAgentError('INVALID_LOCK_MODE', `Cannot acquire write lock for ${existing.mode} task`, 400);
      }
      try {
        this.db.prepare('UPDATE tasks SET write_lock_held = 1, updated_at = ? WHERE task_id = ?')
          .run(updatedAt, taskId);
      } catch (err) {
        if (isWriteLockUniqueConstraintError(err)) {
          throw new TailAgentError(
            'WORKSPACE_WRITE_LOCKED',
            `Workspace ${existing.workspaceId} already has an active write task`,
            409,
          );
        }
        throw err;
      }
      return this.getTask(taskId)!;
    });
  }

  releaseWriteLock(taskId: TaskId, updatedAt: number): TaskRecord {
    return this.withTransaction(() => {
      const existing = this.getTask(taskId);
      if (!existing) {
        throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
      }
      this.db.prepare('UPDATE tasks SET write_lock_held = 0, updated_at = ? WHERE task_id = ?')
        .run(updatedAt, taskId);
      return this.getTask(taskId)!;
    });
  }

  getTask(taskId: TaskId): TaskRecord | undefined {
    const row = this.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
    return row ? rowToTask(row) : undefined;
  }

  listTasks(options?: { readonly roomId?: RoomId; readonly ownerPeerId?: PeerId }): TaskRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (options?.roomId) {
      clauses.push('room_id = ?');
      params.push(options.roomId);
    }
    if (options?.ownerPeerId) {
      clauses.push('owner_peer_id = ?');
      params.push(options.ownerPeerId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM tasks ${where} ORDER BY updated_at DESC, created_at DESC`).all(...params);
    return rows.map((row) => rowToTask(row));
  }

  listTasksByRoomMap(): Record<string, TaskRecord[]> {
    const out: Record<string, TaskRecord[]> = {};
    for (const task of this.listTasks()) {
      const list = out[task.roomId] ?? [];
      list.push(task);
      out[task.roomId] = list;
    }
    return out;
  }

  listTaskRevisions(taskId: TaskId): TaskRevisionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM task_revisions WHERE task_id = ? ORDER BY rev ASC')
      .all(taskId);
    return rows.map((row) => rowToTaskRevision(row));
  }

  getTaskRevision(taskId: TaskId, rev: number): TaskRevisionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM task_revisions WHERE task_id = ? AND rev = ?')
      .get(taskId, rev);
    return row ? rowToTaskRevision(row) : undefined;
  }

  getLatestTaskRevision(taskId: TaskId): TaskRevisionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM task_revisions WHERE task_id = ? ORDER BY rev DESC LIMIT 1')
      .get(taskId);
    return row ? rowToTaskRevision(row) : undefined;
  }

  saveTaskRevisionBrief(taskId: TaskId, rev: number, briefMarkdown: string): TaskRevisionRecord {
    const existing = this.getTaskRevision(taskId, rev);
    if (!existing) {
      throw new TailAgentError('TASK_REVISION_NOT_FOUND', `Task revision not found: ${taskId} rev ${rev}`, 404);
    }
    this.db.prepare(`
      UPDATE task_revisions
      SET brief_markdown = ?
      WHERE task_id = ? AND rev = ?
    `).run(briefMarkdown, taskId, rev);
    return this.getTaskRevision(taskId, rev)!;
  }

  findTaskByRemoteId(remoteTaskId: TaskId): TaskRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE remote_task_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(remoteTaskId);
    return row ? rowToTask(row) : undefined;
  }

  updateTaskExecutionState(
    taskId: TaskId,
    patch: {
      readonly status?: TaskStatus;
      readonly workspaceId?: WorkspaceId | null;
      readonly writeLockHeld?: boolean;
      readonly activeHandSessionId?: HandSessionId | null;
      readonly authorHandSessionId?: HandSessionId | null;
      readonly authorExternalConvId?: string | null;
      readonly targetPeerId?: PeerId | null;
      readonly remoteTaskId?: TaskId | null;
      readonly dependsOnTaskId?: TaskId | null;
      readonly baseBranch?: string | null;
      readonly headSha?: string | null;
      readonly verdictSha?: string | null;
      readonly patchId?: string | null;
      readonly verdict?: TaskVerdict | null;
      readonly reviewVerdict?: TaskReviewVerdict | null;
      readonly blindReviewVerified?: boolean;
      readonly verifierPeerId?: PeerId | null;
      readonly verifierHandSessionId?: HandSessionId | null;
      readonly verifierExternalConvId?: string | null;
      readonly needsReverify?: boolean;
      readonly mergeCommitSha?: string | null;
      readonly mergeConflictFiles?: readonly string[];
      readonly mergeRetryCount?: number;
      readonly summary?: string | null;
      readonly errorMessage?: string | null;
      readonly planSteps?: readonly TaskPlanStep[];
      readonly statusSummary?: string | null;
      readonly lastActivityAt?: number;
      readonly updatedAt: number;
    },
  ): TaskRecord {
    return this.withTransaction(() => {
      const existing = this.getTask(taskId);
      if (!existing) {
        throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
      }
      const nextStatus = patch.status ?? existing.status;
      const nextWsId = patch.workspaceId !== undefined ? patch.workspaceId : existing.workspaceId;
      const nextLock = patch.writeLockHeld !== undefined ? (patch.writeLockHeld ? 1 : 0) : (existing.writeLockHeld ? 1 : 0);
      const nextActiveHs = patch.activeHandSessionId !== undefined ? patch.activeHandSessionId : existing.activeHandSessionId;
      const nextAuthorHs = patch.authorHandSessionId !== undefined ? patch.authorHandSessionId : existing.authorHandSessionId;
      const nextAuthorConv = patch.authorExternalConvId !== undefined ? patch.authorExternalConvId : existing.authorExternalConvId;
      const nextTargetPeer = patch.targetPeerId !== undefined ? patch.targetPeerId : existing.targetPeerId;
      const nextRemoteTask = patch.remoteTaskId !== undefined ? patch.remoteTaskId : existing.remoteTaskId;
      const nextDependsOn = patch.dependsOnTaskId !== undefined ? patch.dependsOnTaskId : existing.dependsOnTaskId;
      const nextBaseBranch = patch.baseBranch !== undefined ? patch.baseBranch : existing.baseBranch;
      const nextHeadSha = patch.headSha !== undefined ? patch.headSha : existing.headSha;
      const nextVerdictSha = patch.verdictSha !== undefined ? patch.verdictSha : existing.verdictSha;
      const nextPatchId = patch.patchId !== undefined ? patch.patchId : existing.patchId;
      const nextVerdict = patch.verdict !== undefined ? patch.verdict : existing.verdict;
      const nextReviewVerdict = patch.reviewVerdict !== undefined ? patch.reviewVerdict : existing.reviewVerdict;
      const nextBlindVerified = patch.blindReviewVerified !== undefined
        ? (patch.blindReviewVerified ? 1 : 0)
        : (existing.blindReviewVerified ? 1 : 0);
      const nextVerifierPeer = patch.verifierPeerId !== undefined ? patch.verifierPeerId : existing.verifierPeerId;
      const nextVerifierHs = patch.verifierHandSessionId !== undefined ? patch.verifierHandSessionId : existing.verifierHandSessionId;
      const nextVerifierConv = patch.verifierExternalConvId !== undefined ? patch.verifierExternalConvId : existing.verifierExternalConvId;
      const nextNeedsReverify = patch.needsReverify !== undefined
        ? (patch.needsReverify ? 1 : 0)
        : (existing.needsReverify ? 1 : 0);
      const nextMergeSha = patch.mergeCommitSha !== undefined ? patch.mergeCommitSha : existing.mergeCommitSha;
      const nextConflictJson = patch.mergeConflictFiles !== undefined
        ? JSON.stringify(patch.mergeConflictFiles)
        : JSON.stringify(existing.mergeConflictFiles);
      const nextRetryCount = patch.mergeRetryCount !== undefined
        ? Math.max(0, Math.floor(patch.mergeRetryCount))
        : existing.mergeRetryCount;
      const nextSummary = patch.summary !== undefined ? patch.summary : existing.summary;
      const nextError = patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage;
      const nextPlanStepsJson = JSON.stringify(patch.planSteps !== undefined ? patch.planSteps : existing.planSteps);
      const nextStatusSummary = patch.statusSummary !== undefined ? patch.statusSummary : existing.statusSummary;
      const nextLastActivityAt = patch.lastActivityAt !== undefined ? patch.lastActivityAt : patch.updatedAt;
      try {
        this.db.prepare(`
          UPDATE tasks
          SET status = ?, workspace_id = ?, write_lock_held = ?,
              active_hand_session_id = ?, author_hand_session_id = ?, author_external_conv_id = ?,
              target_peer_id = ?, remote_task_id = ?, depends_on_task_id = ?, base_branch = ?,
              head_sha = ?, verdict_sha = ?, patch_id = ?,
              verdict = ?, review_verdict = ?, blind_review_verified = ?,
              verifier_peer_id = ?, verifier_hand_session_id = ?, verifier_external_conv_id = ?,
              needs_reverify = ?, merge_commit_sha = ?, merge_conflict_files_json = ?, merge_retry_count = ?,
              summary = ?, error_message = ?, plan_steps_json = ?, status_summary = ?, last_activity_at = ?, updated_at = ?
          WHERE task_id = ?
        `).run(
          nextStatus,
          nextWsId,
          nextLock,
          nextActiveHs,
          nextAuthorHs,
          nextAuthorConv,
          nextTargetPeer,
          nextRemoteTask,
          nextDependsOn,
          nextBaseBranch,
          nextHeadSha,
          nextVerdictSha,
          nextPatchId,
          nextVerdict,
          nextReviewVerdict,
          nextBlindVerified,
          nextVerifierPeer,
          nextVerifierHs,
          nextVerifierConv,
          nextNeedsReverify,
          nextMergeSha,
          nextConflictJson,
          nextRetryCount,
          nextSummary,
          nextError,
          nextPlanStepsJson,
          nextStatusSummary,
          nextLastActivityAt,
          patch.updatedAt,
          taskId,
        );
      } catch (err) {
        if (isWriteLockUniqueConstraintError(err)) {
          throw new TailAgentError(
            'WORKSPACE_WRITE_LOCKED',
            `Workspace ${nextWsId ?? ''} already has an active write task`,
            409,
          );
        }
        throw err;
      }
      return this.getTask(taskId)!;
    });
  }

  updateTaskPlanStep(input: {
    readonly taskId: TaskId;
    readonly stepId: string;
    readonly status?: TaskPlanStepStatus;
    readonly title?: string;
    readonly evidence?: string | null;
    readonly durationMs?: number | null;
    readonly statusSummary?: string | null;
    readonly nowMs: number;
  }): TaskRecord {
    return this.withTransaction(() => {
      const existing = this.getTask(input.taskId);
      if (!existing) {
        throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
      }
      const idx = existing.planSteps.findIndex((s) => s.id === input.stepId);
      if (idx === -1) {
        throw new TailAgentError('PLAN_STEP_NOT_FOUND', `Plan step not found: ${input.stepId}`, 404);
      }
      const prev = existing.planSteps[idx]!;
      const nextStatus = input.status ?? prev.status;
      const nextTitle = input.title !== undefined ? input.title.trim().slice(0, 240) : prev.title;
      if (!nextTitle) {
        throw new TailAgentError('INVALID_PLAN_STEP', 'Plan step title cannot be empty', 400);
      }
      const nextEvidence =
        input.evidence === null
          ? undefined
          : input.evidence !== undefined
            ? (input.evidence.trim() ? input.evidence.trim().slice(0, 400) : undefined)
            : prev.evidence;
      const nextDurationMs =
        input.durationMs === null
          ? undefined
          : input.durationMs !== undefined && Number.isFinite(input.durationMs) && input.durationMs >= 0
            ? Math.round(input.durationMs)
            : (prev.status === 'in_progress' && (nextStatus === 'done' || nextStatus === 'blocked') && prev.updatedAt > 0
                ? Math.max(0, input.nowMs - prev.updatedAt)
                : prev.durationMs);

      const nextSteps = existing.planSteps.map((step, i) =>
        i === idx
          ? {
              id: prev.id,
              title: nextTitle,
              status: nextStatus,
              ...(nextEvidence !== undefined ? { evidence: nextEvidence } : {}),
              ...(nextDurationMs !== undefined ? { durationMs: nextDurationMs } : {}),
              ...(prev.addedDynamically ? { addedDynamically: true } : {}),
              updatedAt: input.nowMs,
            }
          : step,
      );
      if (input.statusSummary !== undefined) {
        this.db.prepare('UPDATE tasks SET plan_steps_json = ?, status_summary = ?, last_activity_at = ?, updated_at = ? WHERE task_id = ?')
          .run(JSON.stringify(nextSteps), input.statusSummary, input.nowMs, input.nowMs, input.taskId);
      } else {
        this.db.prepare('UPDATE tasks SET plan_steps_json = ?, last_activity_at = ?, updated_at = ? WHERE task_id = ?')
          .run(JSON.stringify(nextSteps), input.nowMs, input.nowMs, input.taskId);
      }
      return this.getTask(input.taskId)!;
    });
  }

  addTaskPlanStep(input: {
    readonly taskId: TaskId;
    readonly title: string;
    readonly status?: TaskPlanStepStatus;
    readonly evidence?: string;
    readonly statusSummary?: string | null;
    readonly addedDynamically: boolean;
    readonly nowMs: number;
  }): TaskRecord {
    return this.withTransaction(() => {
      const existing = this.getTask(input.taskId);
      if (!existing) {
        throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${input.taskId}`, 404);
      }
      const cleanTitle = input.title.replace(/\s+/g, ' ').trim();
      if (!cleanTitle || cleanTitle.length > 240) {
        throw new TailAgentError('INVALID_PLAN_STEP', 'Plan step title must be 1–240 characters', 400);
      }
      const usedIds = new Set(existing.planSteps.map((s) => s.id));
      let n = 1;
      while (usedIds.has(`step_${n}`)) n += 1;
      const newStep: TaskPlanStep = {
        id: `step_${n}`,
        title: cleanTitle,
        status: input.status ?? 'pending',
        ...(input.evidence?.trim() ? { evidence: input.evidence.trim().slice(0, 400) } : {}),
        ...(input.addedDynamically ? { addedDynamically: true } : {}),
        updatedAt: input.nowMs,
      };
      const nextSteps = [...existing.planSteps, newStep];
      if (input.statusSummary !== undefined) {
        this.db.prepare('UPDATE tasks SET plan_steps_json = ?, status_summary = ?, last_activity_at = ?, updated_at = ? WHERE task_id = ?')
          .run(JSON.stringify(nextSteps), input.statusSummary, input.nowMs, input.nowMs, input.taskId);
      } else {
        this.db.prepare('UPDATE tasks SET plan_steps_json = ?, last_activity_at = ?, updated_at = ? WHERE task_id = ?')
          .run(JSON.stringify(nextSteps), input.nowMs, input.nowMs, input.taskId);
      }
      return this.getTask(input.taskId)!;
    });
  }

  upsertHandSession(input: UpsertHandSessionInput): HandSessionRecord {
    const handSessionId = input.handSessionId ?? makeHandSessionId();
    this.db.prepare(`
      INSERT INTO hand_sessions (
        hand_session_id, peer_id, workspace_id, task_id, runner_kind,
        external_conv_id, role, model, status, turn_count, last_summary,
        pid, last_heartbeat_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(hand_session_id) DO UPDATE SET
        task_id = excluded.task_id,
        external_conv_id = COALESCE(excluded.external_conv_id, hand_sessions.external_conv_id),
        status = excluded.status,
        turn_count = excluded.turn_count,
        last_summary = excluded.last_summary,
        pid = excluded.pid,
        last_heartbeat_at = excluded.last_heartbeat_at
    `).run(
      handSessionId,
      input.peerId,
      input.workspaceId,
      input.taskId ?? null,
      input.runnerKind,
      input.externalConvId ?? null,
      input.role,
      input.model,
      input.status,
      input.turnCount ?? 0,
      input.lastSummary ?? null,
      input.pid ?? null,
      input.lastHeartbeatAt,
      input.createdAt,
    );
    const row = this.db.prepare('SELECT * FROM hand_sessions WHERE hand_session_id = ?').get(handSessionId);
    return rowToHandSession(row);
  }

  getHandSession(handSessionId: HandSessionId): HandSessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM hand_sessions WHERE hand_session_id = ?').get(handSessionId);
    return row ? rowToHandSession(row) : undefined;
  }

  updateHandSession(
    handSessionId: HandSessionId,
    patch: {
      readonly taskId?: TaskId | null;
      readonly externalConvId?: string | null;
      readonly status?: HandSessionStatus;
      readonly turnCount?: number;
      readonly lastSummary?: string | null;
      readonly pid?: number | null;
      readonly lastHeartbeatAt: number;
    },
  ): HandSessionRecord {
    return this.withTransaction(() => {
      const existing = this.getHandSession(handSessionId);
      if (!existing) {
        throw new TailAgentError('HAND_SESSION_NOT_FOUND', `Hand session not found: ${handSessionId}`, 404);
      }
      const nextTaskId = patch.taskId !== undefined ? patch.taskId : existing.taskId;
      const nextConvId = patch.externalConvId !== undefined ? patch.externalConvId : existing.externalConvId;
      const nextStatus = patch.status ?? existing.status;
      const nextTurnCount = patch.turnCount !== undefined ? Math.max(0, Math.floor(patch.turnCount)) : existing.turnCount;
      const nextSummary = patch.lastSummary !== undefined ? patch.lastSummary : existing.lastSummary;
      const nextPid = patch.pid !== undefined ? patch.pid : existing.pid;
      this.db.prepare(`
        UPDATE hand_sessions
        SET task_id = ?, external_conv_id = ?, status = ?, turn_count = ?,
            last_summary = ?, pid = ?, last_heartbeat_at = ?
        WHERE hand_session_id = ?
      `).run(
        nextTaskId,
        nextConvId,
        nextStatus,
        nextTurnCount,
        nextSummary,
        nextPid,
        patch.lastHeartbeatAt,
        handSessionId,
      );
      return this.getHandSession(handSessionId)!;
    });
  }

  listHandSessions(
    filter?:
      | WorkspaceId
      | {
          readonly peerId?: PeerId;
          readonly workspaceId?: WorkspaceId;
          readonly taskId?: TaskId;
          readonly status?: HandSessionStatus;
        },
  ): HandSessionRecord[] {
    if (typeof filter === 'string') {
      const rows = this.db
        .prepare('SELECT * FROM hand_sessions WHERE workspace_id = ? ORDER BY last_heartbeat_at DESC')
        .all(filter);
      return rows.map((row) => rowToHandSession(row));
    }
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.peerId) {
      clauses.push('peer_id = ?');
      params.push(filter.peerId);
    }
    if (filter?.workspaceId) {
      clauses.push('workspace_id = ?');
      params.push(filter.workspaceId);
    }
    if (filter?.taskId) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM hand_sessions ${where} ORDER BY last_heartbeat_at DESC`)
      .all(...params);
    return rows.map((row) => rowToHandSession(row));
  }

  insertMaintenanceAudit(input: InsertMaintenanceAuditInput): MaintenanceAuditRecord {
    const auditId = input.auditId ?? makeAuditId();
    this.db.prepare(`
      INSERT INTO maintenance_audits (
        audit_id, project_id, peer_id, kind, df_before, df_after,
        items_json, status, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      auditId,
      input.projectId,
      input.peerId,
      input.kind,
      input.dfBefore ?? null,
      input.dfAfter ?? null,
      input.itemsJson,
      input.status ?? 'pending_confirm',
      input.createdAt,
      input.resolvedAt ?? null,
    );
    const row = this.db.prepare('SELECT * FROM maintenance_audits WHERE audit_id = ?').get(auditId);
    return rowToAudit(row);
  }

  getMaintenanceAudit(auditId: AuditId): MaintenanceAuditRecord | undefined {
    const row = this.db.prepare('SELECT * FROM maintenance_audits WHERE audit_id = ?').get(auditId);
    return row ? rowToAudit(row) : undefined;
  }

  updateMaintenanceAudit(
    auditId: AuditId,
    patch: {
      readonly status?: MaintenanceAuditStatus;
      readonly dfAfter?: string | null;
      readonly itemsJson?: string;
      readonly resolvedAt?: number | null;
    },
  ): MaintenanceAuditRecord {
    const existing = this.getMaintenanceAudit(auditId);
    if (!existing) {
      throw new TailAgentError('AUDIT_NOT_FOUND', `Maintenance audit not found: ${auditId}`, 404);
    }
    this.db.prepare(`
      UPDATE maintenance_audits
      SET status = ?, df_after = ?, items_json = ?, resolved_at = ?
      WHERE audit_id = ?
    `).run(
      patch.status ?? existing.status,
      patch.dfAfter !== undefined ? patch.dfAfter : existing.dfAfter,
      patch.itemsJson ?? existing.itemsJson,
      patch.resolvedAt !== undefined ? patch.resolvedAt : existing.resolvedAt,
      auditId,
    );
    return this.getMaintenanceAudit(auditId)!;
  }

  listMaintenanceAudits(projectId?: ProjectId): MaintenanceAuditRecord[] {
    const rows = projectId
      ? this.db.prepare('SELECT * FROM maintenance_audits WHERE project_id = ? ORDER BY created_at DESC').all(projectId)
      : this.db.prepare('SELECT * FROM maintenance_audits ORDER BY created_at DESC').all();
    return rows.map((row) => rowToAudit(row));
  }

  hasValidIdCheckHelpers(): { isAuditId: typeof isAuditId; isHandSessionId: typeof isHandSessionId } {
    return { isAuditId, isHandSessionId };
  }
}

export function sanitizeStoredNodeSettings(raw: unknown): Partial<{
  defaultWorkspaceRoot: string;
  permissionPreset: 'read-only' | 'workspace-write' | 'danger-full-access';
  mouthProvider: string;
  mouthModel: string;
  brainCli: string;
  brainModel: string;
  handCli: string;
  handModel: string;
}> {
  if (!isRecord(raw)) return {};
  const out: {
    defaultWorkspaceRoot?: string;
    permissionPreset?: 'read-only' | 'workspace-write' | 'danger-full-access';
    mouthProvider?: string;
    mouthModel?: string;
    brainCli?: string;
    brainModel?: string;
    handCli?: string;
    handModel?: string;
  } = {};
  if (typeof raw.defaultWorkspaceRoot === 'string') out.defaultWorkspaceRoot = raw.defaultWorkspaceRoot.trim();
  if (isNodePermissionPreset(raw.permissionPreset)) out.permissionPreset = raw.permissionPreset;
  if (typeof raw.mouthProvider === 'string') out.mouthProvider = raw.mouthProvider.trim();
  if (typeof raw.mouthModel === 'string') out.mouthModel = raw.mouthModel.trim();
  if (typeof raw.brainCli === 'string' && raw.brainCli.trim()) out.brainCli = raw.brainCli.trim();
  if (typeof raw.brainModel === 'string' && raw.brainModel.trim()) out.brainModel = raw.brainModel.trim();
  if (typeof raw.handCli === 'string' && raw.handCli.trim()) out.handCli = raw.handCli.trim();
  if (typeof raw.handModel === 'string' && raw.handModel.trim()) out.handModel = raw.handModel.trim();
  return out;
}
