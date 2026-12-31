import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  AgentRole,
  ArchiveEntryRecord,
  ArtifactKind,
  ArtifactRecord,
  AutonomyPolicy,
  CaseLawRecord,
  DecisionKind,
  DecisionStatus,
  HumanInterventionKind,
  HumanInterventionRecord,
  PendingDecisionRecord,
  PhysicalSessionState,
  PlanRecord,
  PlanSpec,
  PlanStatus,
  Room,
  RoomEnvelope,
  RoomKind,
  RoomMessageType,
  RoomParticipant,
  RoomSenderKind,
  RunRecord,
  RunStatus,
  SemanticSessionState,
  SessionLayer,
  SessionRecord,
  TodoItem,
  TriggerKind,
  TriggerRunRecord,
  TriggerSpec,
  WorkdirKind,
  WorktreeRecord,
  WorktreeStatus,
} from "../types.ts";
import { WORKSPACE_DB_SCHEMA_SQL } from "./schema.ts";

export function roleToLayer(role: AgentRole): SessionLayer {
  if (role === "chat") return "mouth";
  if (role === "coder" || role === "writer" || role === "media") return "hand";
  return "brain";
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export interface WorkspaceRow {
  id: string;
  slug: string;
  name: string;
  kind: WorkdirKind;
  repoPath: string | null;
  defaultBranch: string | null;
  chatSessionId: string;
  directorSessionId: string | null;
  config: Record<string, unknown>;
  createdAt: number;
}

export class WorkspaceDb {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(WORKSPACE_DB_SCHEMA_SQL);
    this.runMigrations();
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name?: string;
    }>;
    return rows.some((r) => r.name === column);
  }

  private runMigrations(): void {
    // Idempotent schema migrations for pre-v1.2 databases.
    if (!this.hasColumn("case_law", "playbook_id")) {
      this.db.exec("ALTER TABLE case_law ADD COLUMN playbook_id TEXT;");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_case_law_playbook ON case_law(playbook_id);");

    if (!this.hasColumn("runs", "playbook_id")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN playbook_id TEXT;");
    }
    if (!this.hasColumn("runs", "autonomy_policy_json")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN autonomy_policy_json TEXT;");
    }
    if (!this.hasColumn("runs", "fix_rounds")) {
      this.db.exec("ALTER TABLE runs ADD COLUMN fix_rounds INTEGER NOT NULL DEFAULT 0;");
    }
    if (!this.hasColumn("automations", "playbook_id")) {
      this.db.exec("ALTER TABLE automations ADD COLUMN playbook_id TEXT;");
    }
    if (!this.hasColumn("room_messages", "reply_to")) {
      this.db.exec("ALTER TABLE room_messages ADD COLUMN reply_to TEXT;");
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  // --- Workspaces ---

  upsertWorkspace(row: WorkspaceRow): void {
    const stmt = this.db.prepare(`
      INSERT INTO workspaces (
        id, slug, name, kind, repo_path, default_branch,
        chat_session_id, director_session_id, config_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        slug = excluded.slug,
        name = excluded.name,
        repo_path = excluded.repo_path,
        default_branch = excluded.default_branch,
        chat_session_id = excluded.chat_session_id,
        director_session_id = excluded.director_session_id,
        config_json = excluded.config_json
    `);
    stmt.run(
      row.id,
      row.slug,
      row.name,
      row.kind,
      row.repoPath,
      row.defaultBranch,
      row.chatSessionId,
      row.directorSessionId,
      JSON.stringify(row.config),
      row.createdAt,
    );
  }

  getWorkspaceBySlug(slug: string): WorkspaceRow | null {
    const row = this.db
      .prepare("SELECT * FROM workspaces WHERE slug = ?")
      .get(slug) as Record<string, unknown> | undefined;
    return row ? this.mapWorkspace(row) : null;
  }

  getWorkspaceById(id: string): WorkspaceRow | null {
    const row = this.db
      .prepare("SELECT * FROM workspaces WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapWorkspace(row) : null;
  }

  listWorkspaces(): WorkspaceRow[] {
    const rows = this.db
      .prepare("SELECT * FROM workspaces ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorkspace(r));
  }

  private mapWorkspace(r: Record<string, unknown>): WorkspaceRow {
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name || r.slug),
      kind: r.kind as WorkdirKind,
      repoPath: r.repo_path === null ? null : String(r.repo_path),
      defaultBranch: r.default_branch === null ? null : String(r.default_branch),
      chatSessionId: String(r.chat_session_id),
      directorSessionId: r.director_session_id === null ? null : String(r.director_session_id),
      config: parseJson<Record<string, unknown>>(r.config_json, {}),
      createdAt: Number(r.created_at),
    };
  }

  // --- Runs ---

  upsertRun(run: RunRecord): void {
    this.db
      .prepare(`
        INSERT INTO runs (
          id, workspace_id, title, intent, status, chat_room_id,
          playbook_id, autonomy_policy_json, fix_rounds,
          active_plan_id, active_plan_hash, worktree_id,
          coder_session_id, reviewer_session_id, verifier_session_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          intent = excluded.intent,
          status = excluded.status,
          chat_room_id = excluded.chat_room_id,
          playbook_id = excluded.playbook_id,
          autonomy_policy_json = excluded.autonomy_policy_json,
          fix_rounds = excluded.fix_rounds,
          active_plan_id = excluded.active_plan_id,
          active_plan_hash = excluded.active_plan_hash,
          worktree_id = excluded.worktree_id,
          coder_session_id = excluded.coder_session_id,
          reviewer_session_id = excluded.reviewer_session_id,
          verifier_session_id = excluded.verifier_session_id,
          updated_at = excluded.updated_at
      `)
      .run(
        run.id,
        run.workdirId,
        run.title,
        run.intent,
        run.status,
        run.chatRoomId,
        run.playbookId ?? null,
        run.autonomyPolicy ? JSON.stringify(run.autonomyPolicy) : null,
        run.fixRounds ?? 0,
        run.activePlanId,
        run.activePlanHash,
        run.worktreeId,
        run.coderSessionId,
        run.reviewerSessionId,
        run.verifierSessionId,
        run.createdAt,
        run.updatedAt,
      );
  }

  patchRun(
    id: string,
    patch: Partial<{
      title: string;
      status: RunStatus;
      playbookId: string | null;
      autonomyPolicy: AutonomyPolicy | null;
      fixRounds: number;
      activePlanId: string | null;
      activePlanHash: string | null;
      worktreeId: string | null;
      coderSessionId: string | null;
      reviewerSessionId: string | null;
      verifierSessionId: string | null;
    }>,
  ): RunRecord | null {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.title !== undefined) {
      sets.push("title = ?");
      params.push(patch.title);
    }
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.playbookId !== undefined) {
      sets.push("playbook_id = ?");
      params.push(patch.playbookId);
    }
    if (patch.autonomyPolicy !== undefined) {
      sets.push("autonomy_policy_json = ?");
      params.push(patch.autonomyPolicy ? JSON.stringify(patch.autonomyPolicy) : null);
    }
    if (patch.fixRounds !== undefined) {
      sets.push("fix_rounds = ?");
      params.push(patch.fixRounds);
    }
    if (patch.activePlanId !== undefined) {
      sets.push("active_plan_id = ?");
      params.push(patch.activePlanId);
    }
    if (patch.activePlanHash !== undefined) {
      sets.push("active_plan_hash = ?");
      params.push(patch.activePlanHash);
    }
    if (patch.worktreeId !== undefined) {
      sets.push("worktree_id = ?");
      params.push(patch.worktreeId);
    }
    if (patch.coderSessionId !== undefined) {
      sets.push("coder_session_id = ?");
      params.push(patch.coderSessionId);
    }
    if (patch.reviewerSessionId !== undefined) {
      sets.push("reviewer_session_id = ?");
      params.push(patch.reviewerSessionId);
    }
    if (patch.verifierSessionId !== undefined) {
      sets.push("verifier_session_id = ?");
      params.push(patch.verifierSessionId);
    }
    if (sets.length === 0) return this.getRun(id);
    sets.push("updated_at = ?");
    params.push(Date.now());
    params.push(id);
    this.db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    return this.getRun(id);
  }

  getRun(id: string): RunRecord | null {
    const r = this.db
      .prepare("SELECT * FROM runs WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapRun(r) : null;
  }

  listRuns(workdirId?: string): RunRecord[] {
    const rows = (
      workdirId
        ? this.db
            .prepare("SELECT * FROM runs WHERE workspace_id = ? ORDER BY created_at DESC")
            .all(workdirId)
        : this.db.prepare("SELECT * FROM runs ORDER BY created_at DESC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRun(r));
  }

  listRunsSince(sinceIsoOrMs: string | number): RunRecord[] {
    const sinceMs =
      typeof sinceIsoOrMs === "number" ? sinceIsoOrMs : Date.parse(sinceIsoOrMs);
    if (!Number.isFinite(sinceMs)) {
      throw new Error(`Invalid since timestamp: ${String(sinceIsoOrMs)}`);
    }
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE updated_at >= ? OR created_at >= ? ORDER BY updated_at DESC")
      .all(sinceMs, sinceMs) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRun(r));
  }

  private mapRun(r: Record<string, unknown>): RunRecord {
    const autonomyPolicy =
      r.autonomy_policy_json === null || r.autonomy_policy_json === undefined
        ? null
        : parseJson<AutonomyPolicy | null>(r.autonomy_policy_json, null);
    return {
      id: String(r.id),
      workdirId: String(r.workspace_id),
      title: String(r.title),
      intent: String(r.intent),
      status: r.status as RunStatus,
      chatRoomId: r.chat_room_id === null ? null : String(r.chat_room_id),
      playbookId: r.playbook_id === null || r.playbook_id === undefined ? null : String(r.playbook_id),
      autonomyPolicy,
      fixRounds: Number(r.fix_rounds ?? 0),
      activePlanId: r.active_plan_id === null ? null : String(r.active_plan_id),
      activePlanHash: r.active_plan_hash === null ? null : String(r.active_plan_hash),
      worktreeId: r.worktree_id === null ? null : String(r.worktree_id),
      coderSessionId: r.coder_session_id === null ? null : String(r.coder_session_id),
      reviewerSessionId: r.reviewer_session_id === null ? null : String(r.reviewer_session_id),
      verifierSessionId: r.verifier_session_id === null ? null : String(r.verifier_session_id),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Sessions ---

  upsertSession(s: SessionRecord): void {
    this.db
      .prepare(`
        INSERT INTO sessions (
          id, workspace_id, run_id, parent_session_id, agent_type,
          workdir, omp_session_path, semantic_state, physical_state,
          title, todo_json, summary, cost_usd, token_in, token_out,
          last_active_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          run_id = excluded.run_id,
          parent_session_id = excluded.parent_session_id,
          workdir = excluded.workdir,
          omp_session_path = excluded.omp_session_path,
          semantic_state = excluded.semantic_state,
          physical_state = excluded.physical_state,
          title = excluded.title,
          todo_json = excluded.todo_json,
          summary = excluded.summary,
          cost_usd = excluded.cost_usd,
          token_in = excluded.token_in,
          token_out = excluded.token_out,
          last_active_at = excluded.last_active_at
      `)
      .run(
        s.id,
        s.workdirId,
        s.runId,
        s.parentSessionId,
        s.role,
        s.workdirPath,
        s.ompSessionPath,
        s.semanticState,
        s.physicalState,
        s.title,
        JSON.stringify(s.todos),
        s.summary,
        s.costUsd,
        s.tokenIn,
        s.tokenOut,
        s.lastActiveAt,
        s.createdAt,
      );
  }

  getSession(id: string): SessionRecord | null {
    const r = this.db
      .prepare("SELECT * FROM sessions WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapSession(r) : null;
  }

  listSessions(filter?: { workdirId?: string; runId?: string; role?: AgentRole }): SessionRecord[] {
    const clauses: string[] = [];
    const params: (string | number | null)[] = [];
    if (filter?.workdirId) {
      clauses.push("workspace_id = ?");
      params.push(filter.workdirId);
    }
    if (filter?.runId) {
      clauses.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter?.role) {
      clauses.push("agent_type = ?");
      params.push(filter.role);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY last_active_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSession(r));
  }

  updateSessionStates(
    id: string,
    patch: {
      semanticState?: SemanticSessionState;
      physicalState?: PhysicalSessionState;
      todos?: TodoItem[];
      summary?: string | null;
      ompSessionPath?: string;
      tokenIn?: number;
      tokenOut?: number;
      costUsd?: number;
    },
  ): SessionRecord | null {
    const current = this.getSession(id);
    if (!current) return null;
    const next: SessionRecord = {
      ...current,
      semanticState: patch.semanticState ?? current.semanticState,
      physicalState: patch.physicalState ?? current.physicalState,
      todos: patch.todos ?? current.todos,
      summary: patch.summary !== undefined ? patch.summary : current.summary,
      ompSessionPath: patch.ompSessionPath ?? current.ompSessionPath,
      tokenIn: patch.tokenIn ?? current.tokenIn,
      tokenOut: patch.tokenOut ?? current.tokenOut,
      costUsd: patch.costUsd ?? current.costUsd,
      lastActiveAt: Date.now(),
    };
    this.upsertSession(next);
    return next;
  }

  reconcilePhysicalStatesAfterRestart(): number {
    const now = Date.now();
    const physRes = this.db
      .prepare(`
        UPDATE sessions
        SET physical_state = 'hibernated', last_active_at = ?
        WHERE physical_state IN ('spawning', 'running', 'idle', 'restoring')
      `)
      .run(now);
    const waitRes = this.db
      .prepare(`
        UPDATE sessions
        SET semantic_state = 'active', last_active_at = ?
        WHERE semantic_state = 'waiting_human'
      `)
      .run(now);
    // Any unresolved pending approvals/asks died with the previous daemon process;
    // mark them resolved/cancelled so they never remain orphaned.
    this.db
      .prepare(`
        UPDATE human_interventions
        SET decision_json = ?, actor = 'system', resolved_at = ?, consumed_by_director_at = NULL
        WHERE resolved_at IS NULL
      `)
      .run(JSON.stringify({ cancelled: true, reason: "daemon_restart" }), now);
    return Number(physRes.changes ?? 0) + Number(waitRes.changes ?? 0);
  }

  private mapSession(r: Record<string, unknown>): SessionRecord {
    const role = r.agent_type as AgentRole;
    return {
      id: String(r.id),
      workdirId: String(r.workspace_id),
      runId: r.run_id === null ? null : String(r.run_id),
      parentSessionId: r.parent_session_id === null ? null : String(r.parent_session_id),
      role,
      layer: roleToLayer(role),
      workdirPath: String(r.workdir),
      ompSessionPath: String(r.omp_session_path),
      semanticState: r.semantic_state as SemanticSessionState,
      physicalState: r.physical_state as PhysicalSessionState,
      title: String(r.title),
      todos: parseJson<TodoItem[]>(r.todo_json, []),
      summary: r.summary === null ? null : String(r.summary),
      costUsd: Number(r.cost_usd ?? 0),
      tokenIn: Number(r.token_in ?? 0),
      tokenOut: Number(r.token_out ?? 0),
      lastActiveAt: Number(r.last_active_at),
      createdAt: Number(r.created_at),
    };
  }

  // --- Worktrees (INV-3 Single Writer Lock) ---

  insertWorktree(wt: WorktreeRecord): void {
    this.db
      .prepare(`
        INSERT INTO worktrees (
          id, workspace_id, run_id, path, branch, base_commit,
          active_writer_session_id, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        wt.id,
        wt.workdirId,
        wt.runId,
        wt.path,
        wt.branch,
        wt.baseCommit,
        wt.activeWriterSessionId,
        wt.status,
        wt.createdAt,
      );
  }

  acquireWorktreeWriterLock(worktreeId: string, sessionId: string): void {
    const existing = this.getWorktree(worktreeId);
    if (!existing) {
      throw new Error(`Worktree not found: ${worktreeId}`);
    }
    if (existing.activeWriterSessionId && existing.activeWriterSessionId !== sessionId) {
      const err = new Error(
        `Worktree ${existing.path} already locked by active writer session ${existing.activeWriterSessionId}`,
      );
      (err as Error & { code?: string }).code = "WORKTREE_WRITE_LOCK_CONFLICT";
      throw err;
    }
    const res = this.db
      .prepare(`
        UPDATE worktrees
        SET active_writer_session_id = ?
        WHERE id = ? AND (active_writer_session_id IS NULL OR active_writer_session_id = ?)
      `)
      .run(sessionId, worktreeId, sessionId);
    if (Number(res.changes ?? 0) === 0) {
      const err = new Error(`Worktree ${existing.path} write lock conflict`);
      (err as Error & { code?: string }).code = "WORKTREE_WRITE_LOCK_CONFLICT";
      throw err;
    }
  }

  releaseWorktreeWriterLock(worktreeId: string, newStatus?: WorktreeStatus): void {
    if (newStatus) {
      this.db
        .prepare("UPDATE worktrees SET active_writer_session_id = NULL, status = ? WHERE id = ?")
        .run(newStatus, worktreeId);
    } else {
      this.db
        .prepare("UPDATE worktrees SET active_writer_session_id = NULL WHERE id = ?")
        .run(worktreeId);
    }
  }

  getWorktree(id: string): WorktreeRecord | null {
    const r = this.db
      .prepare("SELECT * FROM worktrees WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapWorktree(r) : null;
  }

  getWorktreeByPath(wtPath: string): WorktreeRecord | null {
    const r = this.db
      .prepare("SELECT * FROM worktrees WHERE path = ?")
      .get(wtPath) as Record<string, unknown> | undefined;
    return r ? this.mapWorktree(r) : null;
  }

  listWorktrees(status?: WorktreeStatus): WorktreeRecord[] {
    const rows = (
      status
        ? this.db
            .prepare("SELECT * FROM worktrees WHERE status = ? ORDER BY created_at DESC")
            .all(status)
        : this.db.prepare("SELECT * FROM worktrees ORDER BY created_at DESC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWorktree(r));
  }

  private mapWorktree(r: Record<string, unknown>): WorktreeRecord {
    return {
      id: String(r.id),
      workdirId: String(r.workspace_id),
      runId: String(r.run_id),
      path: String(r.path),
      branch: String(r.branch),
      baseCommit: String(r.base_commit),
      activeWriterSessionId:
        r.active_writer_session_id === null ? null : String(r.active_writer_session_id),
      status: r.status as WorktreeStatus,
      createdAt: Number(r.created_at),
    };
  }

  // --- Plans ---

  upsertPlan(plan: PlanRecord): void {
    this.db
      .prepare(`
        INSERT INTO plans (
          id, run_id, workspace_id, planner_session_id,
          spec_md, plan_json, plan_hash, status,
          approved_by, approved_at, revision_note, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          spec_md = excluded.spec_md,
          plan_json = excluded.plan_json,
          plan_hash = excluded.plan_hash,
          status = excluded.status,
          approved_by = excluded.approved_by,
          approved_at = excluded.approved_at,
          revision_note = excluded.revision_note
      `)
      .run(
        plan.id,
        plan.runId,
        plan.workdirId,
        plan.plannerSessionId,
        plan.specMd,
        JSON.stringify(plan.plan),
        plan.planHash,
        plan.status,
        plan.approvedBy,
        plan.approvedAt,
        plan.revisionNote,
        plan.createdAt,
      );
  }

  getPlan(id: string): PlanRecord | null {
    const r = this.db
      .prepare("SELECT * FROM plans WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapPlan(r) : null;
  }

  listPlans(filter?: { runId?: string; status?: PlanStatus }): PlanRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.runId) {
      clauses.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM plans ${where} ORDER BY created_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPlan(r));
  }

  private mapPlan(r: Record<string, unknown>): PlanRecord {
    return {
      id: String(r.id),
      runId: String(r.run_id),
      workdirId: String(r.workspace_id),
      plannerSessionId: String(r.planner_session_id),
      specMd: String(r.spec_md),
      plan: parseJson<PlanSpec>(r.plan_json, {
        goal: "",
        nonGoals: [],
        assumptions: [],
        affectedFiles: [],
        steps: [],
        acceptanceCriteria: [],
        risks: [],
        estimatedComplexity: "small",
      }),
      planHash: String(r.plan_hash),
      status: r.status as PlanStatus,
      approvedBy: r.approved_by === null ? null : String(r.approved_by),
      approvedAt: r.approved_at === null ? null : Number(r.approved_at),
      revisionNote: r.revision_note === null ? null : String(r.revision_note),
      createdAt: Number(r.created_at),
    };
  }

  // --- Artifacts ---

  insertArtifact(art: ArtifactRecord): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO artifacts (
          id, run_id, session_id, kind, uri, file_path, digest_sha256, summary, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        art.id,
        art.runId,
        art.sessionId,
        art.kind,
        art.uri,
        art.filePath,
        art.digestSha256,
        art.summary,
        art.createdAt,
      );
  }

  getArtifact(id: string): ArtifactRecord | null {
    const r = this.db
      .prepare("SELECT * FROM artifacts WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapArtifact(r) : null;
  }

  listArtifacts(filter?: { runId?: string; kind?: ArtifactKind }): ArtifactRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.runId) {
      clauses.push("run_id = ?");
      params.push(filter.runId);
    }
    if (filter?.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM artifacts ${where} ORDER BY created_at ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapArtifact(r));
  }

  listArtifactsForRuns(runIds: string[]): ArtifactRecord[] {
    if (runIds.length === 0) return [];
    const placeholders = runIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM artifacts WHERE run_id IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...runIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapArtifact(r));
  }

  listReviewsForRuns(runIds: string[]): ArtifactRecord[] {
    if (runIds.length === 0) return [];
    const placeholders = runIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM artifacts WHERE kind = 'review' AND run_id IN (${placeholders}) ORDER BY created_at ASC`,
      )
      .all(...runIds) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapArtifact(r));
  }

  private mapArtifact(r: Record<string, unknown>): ArtifactRecord {
    return {
      id: String(r.id),
      runId: String(r.run_id),
      sessionId: String(r.session_id),
      kind: r.kind as ArtifactKind,
      uri: String(r.uri),
      filePath: String(r.file_path),
      digestSha256: String(r.digest_sha256),
      summary: String(r.summary),
      createdAt: Number(r.created_at),
    };
  }

  // --- Human Interventions ---

  insertHumanIntervention(rec: HumanInterventionRecord): void {
    this.db
      .prepare(`
        INSERT INTO human_interventions (
          id, session_id, kind, payload_json, decision_json,
          actor, created_at, resolved_at, consumed_by_director_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        rec.id,
        rec.sessionId,
        rec.kind,
        JSON.stringify(rec.payload),
        rec.decision ? JSON.stringify(rec.decision) : null,
        rec.actor,
        rec.createdAt,
        rec.resolvedAt,
        rec.consumedByDirectorAt,
      );
  }

  resolveHumanIntervention(id: string, decision: Record<string, unknown>, actor?: string): void {
    const now = Date.now();
    // Always reset consumed_by_director_at = NULL so the resolved decision is
    // guaranteed to be delivered on the director's next turn (B5).
    if (actor) {
      this.db
        .prepare(
          "UPDATE human_interventions SET decision_json = ?, actor = ?, resolved_at = ?, consumed_by_director_at = NULL WHERE id = ?",
        )
        .run(JSON.stringify(decision), actor, now, id);
    } else {
      this.db
        .prepare(
          "UPDATE human_interventions SET decision_json = ?, resolved_at = ?, consumed_by_director_at = NULL WHERE id = ?",
        )
        .run(JSON.stringify(decision), now, id);
    }
  }

  listHumanInterventions(filter?: {
    sessionId?: string;
    unconsumedOnly?: boolean;
    kind?: HumanInterventionKind;
  }): HumanInterventionRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter?.unconsumedOnly) {
      // Only resolved interventions are eligible for director consumption so
      // pending approvals are never marked consumed before the human decides (B5).
      clauses.push("consumed_by_director_at IS NULL AND resolved_at IS NOT NULL");
    }
    if (filter?.kind) {
      clauses.push("kind = ?");
      params.push(filter.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM human_interventions ${where} ORDER BY created_at ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      kind: r.kind as HumanInterventionKind,
      payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
      decision: r.decision_json === null ? null : parseJson<Record<string, unknown>>(r.decision_json, {}),
      actor: String(r.actor),
      createdAt: Number(r.created_at),
      resolvedAt: r.resolved_at === null ? null : Number(r.resolved_at),
      consumedByDirectorAt:
        r.consumed_by_director_at === null ? null : Number(r.consumed_by_director_at),
    }));
  }

  markInterventionsConsumed(ids: string[]): void {
    if (ids.length === 0) return;
    const now = Date.now();
    const stmt = this.db.prepare(
      "UPDATE human_interventions SET consumed_by_director_at = ? WHERE id = ?",
    );
    for (const id of ids) {
      stmt.run(now, id);
    }
  }

  // --- Archive Entries & FTS5 ---

  insertArchiveEntry(entry: ArchiveEntryRecord): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO archive_entries (
          id, workspace_id, run_id, outcome, title, summary,
          decisions_json, artifact_uris_json, archived_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entry.id,
        entry.workdirId,
        entry.runId,
        entry.outcome,
        entry.title,
        entry.summary,
        JSON.stringify(entry.decisions),
        JSON.stringify(entry.artifactUris),
        entry.archivedAt,
      );
  }

  listArchiveEntries(limit = 50): ArchiveEntryRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM archive_entries ORDER BY archived_at DESC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapArchiveEntry(r));
  }

  searchArchive(query: string, limit = 20): ArchiveEntryRecord[] {
    const trimmed = query.trim();
    if (!trimmed) {
      return this.listArchiveEntries(limit);
    }
    try {
      const ftsQuery = trimmed
        .split(/\s+/)
        .filter(Boolean)
        .map((tok) => `"${tok.replace(/"/g, '""')}"`)
        .join(" OR ");
      const rows = this.db
        .prepare(`
          SELECT a.*
          FROM archive_entries a
          JOIN archive_entries_fts f ON a.rowid = f.rowid
          WHERE archive_entries_fts MATCH ?
          ORDER BY rank, a.archived_at DESC
          LIMIT ?
        `)
        .all(ftsQuery, limit) as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        return rows.map((r) => this.mapArchiveEntry(r));
      }
    } catch {
      // Fall through to LIKE query if FTS query fails.
    }
    const like = `%${trimmed}%`;
    const rows = this.db
      .prepare(`
        SELECT * FROM archive_entries
        WHERE title LIKE ? OR summary LIKE ? OR decisions_json LIKE ?
        ORDER BY archived_at DESC
        LIMIT ?
      `)
      .all(like, like, like, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapArchiveEntry(r));
  }

  private mapArchiveEntry(r: Record<string, unknown>): ArchiveEntryRecord {
    return {
      id: String(r.id),
      workdirId: String(r.workspace_id),
      runId: String(r.run_id),
      outcome: r.outcome as ArchiveEntryRecord["outcome"],
      title: String(r.title),
      summary: String(r.summary),
      decisions: parseJson<string[]>(r.decisions_json, []),
      artifactUris: parseJson<string[]>(r.artifact_uris_json, []),
      archivedAt: Number(r.archived_at),
    };
  }

  // --- Case Law (deduped by (case_id, run_id)) ---

  recordCaseLawHit(input: {
    id: string;
    workdirId: string;
    runId: string;
    playbookId?: string | null;
    patternTitle: string;
    symptom: string;
    ruleMd: string;
  }): { record: CaseLawRecord; deduplicated: boolean } {
    const now = Date.now();
    const existing = this.db
      .prepare("SELECT * FROM case_law WHERE id = ?")
      .get(input.id) as Record<string, unknown> | undefined;

    if (!existing) {
      this.db
        .prepare(`
          INSERT INTO case_law (
            id, workspace_id, playbook_id, pattern_title, symptom, rule_md, hits, ttsr_exported, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)
        `)
        .run(
          input.id,
          input.workdirId,
          input.playbookId ?? null,
          input.patternTitle,
          input.symptom,
          input.ruleMd,
          now,
        );
      this.db
        .prepare("INSERT OR IGNORE INTO case_law_hits (case_id, run_id, hit_at) VALUES (?, ?, ?)")
        .run(input.id, input.runId, now);
      return { record: this.getCaseLaw(input.id)!, deduplicated: false };
    }

    const hitRes = this.db
      .prepare("INSERT OR IGNORE INTO case_law_hits (case_id, run_id, hit_at) VALUES (?, ?, ?)")
      .run(input.id, input.runId, now);
    const inserted = Number(hitRes.changes ?? 0) > 0;
    if (inserted) {
      this.db
        .prepare(`
          UPDATE case_law
          SET hits = hits + 1,
              playbook_id = COALESCE(?, playbook_id),
              pattern_title = ?,
              symptom = ?,
              rule_md = ?,
              updated_at = ?
          WHERE id = ?
        `)
        .run(
          input.playbookId ?? null,
          input.patternTitle,
          input.symptom,
          input.ruleMd,
          now,
          input.id,
        );
    }
    return { record: this.getCaseLaw(input.id)!, deduplicated: !inserted };
  }

  recordCaseLaw(input: {
    id: string;
    workdirId: string;
    runId: string;
    playbookId?: string | null;
    patternTitle: string;
    symptom: string;
    ruleMd: string;
  }): { record: CaseLawRecord; deduplicated: boolean } {
    return this.recordCaseLawHit(input);
  }

  getCaseLaw(id: string): CaseLawRecord | null {
    const r = this.db
      .prepare("SELECT * FROM case_law WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapCaseLaw(r) : null;
  }

  queryCaseLaw(
    query: string,
    limit = 20,
    options?: { playbookId?: string },
  ): CaseLawRecord[] {
    return this.searchCaseLaw({
      query,
      limit,
      ...(options?.playbookId ? { playbookId: options.playbookId } : {}),
    });
  }

  searchCaseLaw(options: {
    query?: string;
    playbookId?: string;
    limit?: number;
  } = {}): CaseLawRecord[] {
    const trimmed = (options.query ?? "").trim();
    const limit = options.limit ?? 20;
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (options.playbookId) {
      clauses.push("playbook_id = ?");
      params.push(options.playbookId);
    }
    if (trimmed) {
      const like = `%${trimmed}%`;
      clauses.push("(pattern_title LIKE ? OR symptom LIKE ? OR rule_md LIKE ?)");
      params.push(like, like, like);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`
        SELECT * FROM case_law
        ${where}
        ORDER BY hits DESC, updated_at DESC
        LIMIT ?
      `)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCaseLaw(r));
  }

  private mapCaseLaw(r: Record<string, unknown>): CaseLawRecord {
    return {
      id: String(r.id),
      workdirId: String(r.workspace_id),
      playbookId: r.playbook_id === null || r.playbook_id === undefined ? null : String(r.playbook_id),
      patternTitle: String(r.pattern_title),
      symptom: String(r.symptom),
      ruleMd: String(r.rule_md),
      hits: Number(r.hits ?? 0),
      ttsrExported: Boolean(r.ttsr_exported),
      updatedAt: Number(r.updated_at),
    };
  }

  // --- Pending Decisions (Non-Stalling Autonomy Gate) ---

  createDecision(input: {
    id?: string;
    workspaceSlug: string;
    runId?: string | null;
    roomId?: string | null;
    playbookId?: string | null;
    kind: DecisionKind;
    title: string;
    summary: string;
    pick?: string | null;
    evidence?: string[];
    risk?: string | null;
    options?: string[];
    createdAt?: string;
  }): PendingDecisionRecord {
    const id = input.id ?? `dec_${randomUUID().slice(0, 10)}`;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const evidence = input.evidence ?? [];
    const options = input.options ?? [];
    this.db
      .prepare(`
        INSERT INTO pending_decisions (
          id, workspace_slug, run_id, room_id, playbook_id, kind,
          title, summary, pick, evidence_json, risk, options_json,
          status, chosen_option, resolution_note, created_at, resolved_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, NULL)
      `)
      .run(
        id,
        input.workspaceSlug,
        input.runId ?? null,
        input.roomId ?? null,
        input.playbookId ?? null,
        input.kind,
        input.title,
        input.summary,
        input.pick ?? null,
        JSON.stringify(evidence),
        input.risk ?? null,
        JSON.stringify(options),
        createdAt,
      );
    return this.getDecision(id)!;
  }

  getDecision(id: string): PendingDecisionRecord | null {
    const r = this.db
      .prepare("SELECT * FROM pending_decisions WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapDecision(r) : null;
  }

  listDecisions(filter?: {
    status?: DecisionStatus | "all";
    workspaceSlug?: string;
    runId?: string;
  }): PendingDecisionRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter?.status && filter.status !== "all") {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.workspaceSlug) {
      clauses.push("workspace_slug = ?");
      params.push(filter.workspaceSlug);
    }
    if (filter?.runId) {
      clauses.push("run_id = ?");
      params.push(filter.runId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM pending_decisions ${where} ORDER BY created_at DESC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDecision(r));
  }

  resolveDecision(
    id: string,
    input: { option: string; note?: string; status?: "resolved" | "dismissed" },
  ): PendingDecisionRecord | null {
    const existing = this.getDecision(id);
    if (!existing) return null;
    const status = input.status ?? "resolved";
    const resolvedAt = new Date().toISOString();
    this.db
      .prepare(`
        UPDATE pending_decisions
        SET status = ?, chosen_option = ?, resolution_note = ?, resolved_at = ?
        WHERE id = ?
      `)
      .run(status, input.option, input.note ?? null, resolvedAt, id);
    return this.getDecision(id);
  }

  private mapDecision(r: Record<string, unknown>): PendingDecisionRecord {
    return {
      id: String(r.id),
      workspaceSlug: String(r.workspace_slug),
      runId: r.run_id === null ? null : String(r.run_id),
      roomId: r.room_id === null ? null : String(r.room_id),
      playbookId: r.playbook_id === null ? null : String(r.playbook_id),
      kind: r.kind as DecisionKind,
      title: String(r.title),
      summary: String(r.summary),
      pick: r.pick === null ? null : String(r.pick),
      evidence: parseJson<string[]>(r.evidence_json, []),
      risk: r.risk === null ? null : String(r.risk),
      options: parseJson<string[]>(r.options_json, []),
      status: r.status as DecisionStatus,
      chosenOption: r.chosen_option === null ? null : String(r.chosen_option),
      resolutionNote: r.resolution_note === null ? null : String(r.resolution_note),
      createdAt: String(r.created_at),
      resolvedAt: r.resolved_at === null ? null : String(r.resolved_at),
    };
  }

  // --- Rooms & Room Messages ---

  upsertRoom(room: Room): void {
    this.db
      .prepare(`
        INSERT INTO rooms (
          id, name, kind, owner_workspace_id, participants_json,
          max_hops, archived_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          participants_json = excluded.participants_json,
          max_hops = excluded.max_hops,
          archived_at = excluded.archived_at
      `)
      .run(
        room.id,
        room.name,
        room.kind,
        room.ownerWorkdirId,
        JSON.stringify(room.participants),
        room.maxHops,
        room.archivedAt,
        room.createdAt,
      );
  }

  getRoom(id: string): Room | null {
    const r = this.db
      .prepare("SELECT * FROM rooms WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapRoom(r) : null;
  }

  listRooms(kind?: RoomKind): Room[] {
    const rows = (
      kind
        ? this.db
            .prepare("SELECT * FROM rooms WHERE kind = ? ORDER BY created_at DESC")
            .all(kind)
        : this.db.prepare("SELECT * FROM rooms ORDER BY created_at DESC").all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRoom(r));
  }

  archiveRoom(id: string, archivedAt = Date.now()): Room | null {
    this.db.prepare("UPDATE rooms SET archived_at = ? WHERE id = ?").run(archivedAt, id);
    return this.getRoom(id);
  }

  private mapRoom(r: Record<string, unknown>): Room {
    return {
      id: String(r.id),
      name: String(r.name),
      kind: r.kind as RoomKind,
      ownerWorkdirId: String(r.owner_workspace_id),
      participants: parseJson<RoomParticipant[]>(r.participants_json, []),
      maxHops: Number(r.max_hops ?? 6),
      archivedAt: r.archived_at === null ? null : Number(r.archived_at),
      createdAt: Number(r.created_at),
    };
  }

  appendRoomMessage(input: {
    id: string;
    roomId: string;
    senderKind: RoomSenderKind;
    senderId: string;
    messageType: RoomMessageType;
    mentions: string[];
    body: string;
    replyTo?: string | null;
    structuredPayload?: Record<string, unknown>;
    hopCount: number;
    createdAt?: number;
  }): RoomEnvelope {
    const maxRow = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM room_messages WHERE room_id = ?")
      .get(input.roomId) as { max_seq?: number } | undefined;
    const seq = Number(maxRow?.max_seq ?? 0) + 1;
    const createdAt = input.createdAt ?? Date.now();
    this.db
      .prepare(`
        INSERT INTO room_messages (
          id, room_id, seq, sender_kind, sender_id, message_type,
          mentions_json, body, reply_to, structured_payload_json, hop_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.id,
        input.roomId,
        seq,
        input.senderKind,
        input.senderId,
        input.messageType,
        JSON.stringify(input.mentions),
        input.body,
        input.replyTo ?? null,
        input.structuredPayload ? JSON.stringify(input.structuredPayload) : null,
        input.hopCount,
        createdAt,
      );
    return {
      id: input.id,
      roomId: input.roomId,
      seq,
      senderKind: input.senderKind,
      senderId: input.senderId,
      messageType: input.messageType,
      mentions: input.mentions,
      body: input.body,
      ...(input.replyTo ? { replyTo: input.replyTo } : {}),
      ...(input.structuredPayload ? { structuredPayload: input.structuredPayload } : {}),
      hopCount: input.hopCount,
      createdAt,
    };
  }

  listRoomMessages(
    roomId: string,
    options?: { limit?: number; afterSeq?: number; kind?: RoomMessageType },
  ): RoomEnvelope[] {
    const limit = options?.limit ?? 100;
    const afterSeq = options?.afterSeq;
    const kind = options?.kind;
    let rows: Array<Record<string, unknown>>;
    if (afterSeq !== undefined) {
      if (kind) {
        rows = this.db
          .prepare(
            "SELECT * FROM room_messages WHERE room_id = ? AND seq > ? AND message_type = ? ORDER BY seq ASC LIMIT ?",
          )
          .all(roomId, afterSeq, kind, limit) as Array<Record<string, unknown>>;
      } else {
        rows = this.db
          .prepare(
            "SELECT * FROM room_messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
          )
          .all(roomId, afterSeq, limit) as Array<Record<string, unknown>>;
      }
    } else if (kind) {
      rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM room_messages WHERE room_id = ? AND message_type = ? ORDER BY seq DESC LIMIT ?
           ) ORDER BY seq ASC`,
        )
        .all(roomId, kind, limit) as Array<Record<string, unknown>>;
    } else {
      rows = this.db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM room_messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?
           ) ORDER BY seq ASC`,
        )
        .all(roomId, limit) as Array<Record<string, unknown>>;
    }
    return rows.map((r) => this.mapRoomMessage(r));
  }

  readRoomMessagesPage(
    roomId: string,
    options?: { sinceSeq?: number; limit?: number; kind?: RoomMessageType },
  ): { messages: RoomEnvelope[]; nextSeq: number; hasMore: boolean } {
    const rawSince = options?.sinceSeq;
    const rawLimit = options?.limit;
    const sinceSeq =
      typeof rawSince === "number" && Number.isFinite(rawSince)
        ? Math.max(0, Math.floor(rawSince))
        : 0;
    const limit =
      typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
        : 50;
    const kind = options?.kind;
    const rows = (
      kind
        ? this.db
            .prepare(
              "SELECT * FROM room_messages WHERE room_id = ? AND seq > ? AND message_type = ? ORDER BY seq ASC LIMIT ?",
            )
            .all(roomId, sinceSeq, kind, limit + 1)
        : this.db
            .prepare(
              "SELECT * FROM room_messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
            )
            .all(roomId, sinceSeq, limit + 1)
    ) as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const messages = slice.map((r) => this.mapRoomMessage(r));
    const nextSeq = messages.length > 0 ? messages.at(-1)!.seq : sinceSeq;
    return { messages, nextSeq, hasMore };
  }

  private mapRoomMessage(r: Record<string, unknown>): RoomEnvelope {
    const structured =
      r.structured_payload_json === null
        ? undefined
        : parseJson<Record<string, unknown>>(r.structured_payload_json, {});
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      seq: Number(r.seq),
      senderKind: r.sender_kind as RoomSenderKind,
      senderId: String(r.sender_id),
      messageType: (r.message_type as RoomMessageType) ?? "chat",
      mentions: parseJson<string[]>(r.mentions_json, []),
      body: String(r.body),
      ...(r.reply_to ? { replyTo: String(r.reply_to) } : {}),
      ...(structured ? { structuredPayload: structured } : {}),
      hopCount: Number(r.hop_count ?? 0),
      createdAt: Number(r.created_at),
    };
  }

  // --- Automations & Trigger Runs ---

  upsertAutomation(spec: TriggerSpec): void {
    this.db
      .prepare(`
        INSERT INTO automations (
          id, workspace_id, name, kind, enabled, config_json,
          target_room_mode, target_room_id, bound_role, playbook_id, max_hops, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          kind = excluded.kind,
          enabled = excluded.enabled,
          config_json = excluded.config_json,
          target_room_mode = excluded.target_room_mode,
          target_room_id = excluded.target_room_id,
          bound_role = excluded.bound_role,
          playbook_id = excluded.playbook_id,
          max_hops = excluded.max_hops,
          updated_at = excluded.updated_at
      `)
      .run(
        spec.id,
        spec.workdirId,
        spec.name,
        spec.kind,
        spec.enabled ? 1 : 0,
        JSON.stringify(spec.config),
        spec.targetRoomMode,
        spec.targetRoomId ?? null,
        spec.boundRole,
        spec.playbookId ?? null,
        spec.maxHops,
        Date.now(),
      );
  }

  getAutomation(id: string): TriggerSpec | null {
    const r = this.db
      .prepare("SELECT * FROM automations WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return r ? this.mapAutomation(r) : null;
  }

  listAutomations(): TriggerSpec[] {
    const rows = this.db
      .prepare("SELECT * FROM automations ORDER BY name ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAutomation(r));
  }

  private mapAutomation(r: Record<string, unknown>): TriggerSpec {
    return {
      id: String(r.id),
      workdirId: String(r.workspace_id),
      name: String(r.name),
      kind: r.kind as TriggerKind,
      enabled: Boolean(r.enabled),
      config: parseJson<Record<string, unknown>>(r.config_json, {}),
      targetRoomMode: r.target_room_mode as "existing" | "fresh",
      ...(r.target_room_id !== null ? { targetRoomId: String(r.target_room_id) } : {}),
      boundRole: r.bound_role as "chat" | "director",
      ...(r.playbook_id !== null && r.playbook_id !== undefined
        ? { playbookId: String(r.playbook_id) }
        : {}),
      maxHops: Number(r.max_hops ?? 6),
    };
  }

  recordTriggerRun(run: TriggerRunRecord): boolean {
    const res = this.db
      .prepare(`
        INSERT OR IGNORE INTO trigger_runs (
          id, trigger_id, trigger_kind, dedupe_key, correlation_id,
          hop_count, room_id, room_message_id, payload_json, status, fired_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        run.id,
        run.triggerId,
        run.triggerKind,
        run.dedupeKey,
        run.correlationId,
        run.hopCount,
        run.roomId,
        run.roomMessageId,
        JSON.stringify(run.payload),
        run.status,
        run.firedAt,
      );
    return Number(res.changes ?? 0) > 0;
  }

  listTriggerRuns(triggerId?: string, limit = 50): TriggerRunRecord[] {
    const rows = (
      triggerId
        ? this.db
            .prepare("SELECT * FROM trigger_runs WHERE trigger_id = ? ORDER BY fired_at DESC LIMIT ?")
            .all(triggerId, limit)
        : this.db
            .prepare("SELECT * FROM trigger_runs ORDER BY fired_at DESC LIMIT ?")
            .all(limit)
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      triggerId: String(r.trigger_id),
      triggerKind: r.trigger_kind as TriggerKind,
      dedupeKey: String(r.dedupe_key),
      correlationId: String(r.correlation_id),
      hopCount: Number(r.hop_count ?? 0),
      roomId: r.room_id === null ? null : String(r.room_id),
      roomMessageId: r.room_message_id === null ? null : String(r.room_message_id),
      payload: parseJson<Record<string, unknown>>(r.payload_json, {}),
      status: r.status as TriggerRunRecord["status"],
      firedAt: Number(r.fired_at),
    }));
  }
}
