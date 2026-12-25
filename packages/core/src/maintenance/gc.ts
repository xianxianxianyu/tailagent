import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { isPidAlive } from '../brain/control-shell.ts';
import type { TailAgentStorage } from '../storage.ts';
import {
  isRecord,
  noopLogger,
  TailAgentError,
  type AuditId,
  type GcAuditItem,
  type GcWorktreeBucket,
  type HandSessionId,
  type Logger,
  type MaintenanceAuditRecord,
  type PeerId,
  type ProjectId,
  type ProjectRecord,
  type WorkspaceRecord,
} from '../types.ts';
import { parseGitWorktreePorcelain, type WorkspaceManager } from '../workspaces.ts';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;
export const DEFAULT_GC_INTERVAL_MS = 6 * 60 * 60 * 1000;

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

async function captureDfLine(targetPath: string): Promise<string | null> {
  try {
    const res = await execFileAsync('df', ['-h', targetPath], {
      timeout: 5_000,
      encoding: 'utf8',
    });
    const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length >= 2 ? lines[1]! : (lines[0] ?? null);
  } catch {
    return null;
  }
}

async function resolveBaseRef(mainRoot: string, defaultBranch: string): Promise<string> {
  const candidates = [
    defaultBranch.trim(),
    `origin/${defaultBranch.trim()}`,
    'main',
    'master',
    'HEAD',
  ].filter(Boolean);
  for (const ref of candidates) {
    try {
      await runGit(mainRoot, ['rev-parse', '--verify', '--quiet', ref]);
      return ref;
    } catch {
      // try next candidate
    }
  }
  return 'HEAD';
}

async function inspectWorktreeDirtiness(wtPath: string): Promise<{
  readonly isDirty: boolean;
  readonly dirtyCount: number;
  readonly wipCount: number;
  readonly scratchCount: number;
}> {
  if (!existsSync(wtPath)) {
    return { isDirty: false, dirtyCount: 0, wipCount: 0, scratchCount: 0 };
  }
  try {
    const out = await runGit(wtPath, ['status', '--porcelain']);
    let wipCount = 0;
    let scratchCount = 0;
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (!line) continue;
      if (line.startsWith('??')) {
        scratchCount += 1;
      } else {
        wipCount += 1;
      }
    }
    const dirtyCount = wipCount + scratchCount;
    return { isDirty: dirtyCount > 0, dirtyCount, wipCount, scratchCount };
  } catch {
    return { isDirty: true, dirtyCount: 1, wipCount: 1, scratchCount: 0 };
  }
}

async function checkMergedIntoBase(
  mainRoot: string,
  baseRef: string,
  headSha: string | null,
  branch: string | null,
): Promise<boolean> {
  if (headSha) {
    try {
      await runGit(mainRoot, ['merge-base', '--is-ancestor', headSha, baseRef]);
      return true;
    } catch {
      // Not a strict ancestor; fall back to patch-equivalent git cherry check.
    }
  }
  if (branch && branch !== 'DETACHED') {
    try {
      const cherryOut = await runGit(mainRoot, ['cherry', baseRef, branch]);
      const lines = cherryOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length > 0 && lines.every((l) => l.startsWith('-'))) {
        return true;
      }
    } catch {
      // Ignore cherry failure if ref missing.
    }
  }
  return false;
}

async function countUnpushedCommits(
  wtPath: string,
  mainRoot: string,
  baseRef: string,
  headSha: string | null,
  mergedIntoBase: boolean,
): Promise<number> {
  if (!existsSync(wtPath)) return 0;
  try {
    const out = (await runGit(wtPath, ['rev-list', '--count', '@{u}..HEAD'])).trim();
    const num = Number(out);
    if (Number.isFinite(num) && num >= 0) return num;
  } catch {
    // No upstream configured.
  }
  if (mergedIntoBase || !headSha) return 0;
  try {
    const out = (await runGit(mainRoot, ['rev-list', '--count', `${baseRef}..${headSha}`])).trim();
    const num = Number(out);
    return Number.isFinite(num) && num >= 0 ? num : 0;
  } catch {
    return 0;
  }
}

export function parseGcAuditItems(itemsJson: string): GcAuditItem[] {
  try {
    const parsed: unknown = JSON.parse(itemsJson);
    if (!Array.isArray(parsed)) return [];
    const out: GcAuditItem[] = [];
    for (const item of parsed) {
      if (!isRecord(item) || typeof item.path !== 'string') continue;
      const bucket = item.bucket === 'safe_to_remove' || item.bucket === 'active_protected'
        ? item.bucket
        : 'needs_review';
      out.push({
        workspaceId: typeof item.workspaceId === 'string' ? (item.workspaceId as GcAuditItem['workspaceId']) : null,
        path: item.path,
        branch: typeof item.branch === 'string' ? item.branch : null,
        headSha: typeof item.headSha === 'string' ? item.headSha : null,
        mergedIntoBase: item.mergedIntoBase === true,
        isDirty: item.isDirty === true,
        dirtyCount: typeof item.dirtyCount === 'number' ? item.dirtyCount : 0,
        wipCount: typeof item.wipCount === 'number' ? item.wipCount : 0,
        scratchCount: typeof item.scratchCount === 'number' ? item.scratchCount : 0,
        unpushedCommits: typeof item.unpushedCommits === 'number' ? item.unpushedCommits : 0,
        hasActiveHandSession: item.hasActiveHandSession === true,
        hasActiveWriteLease: item.hasActiveWriteLease === true,
        activeSessionIds: Array.isArray(item.activeSessionIds)
          ? item.activeSessionIds.filter((s): s is GcAuditItem['activeSessionIds'][number] => typeof s === 'string')
          : [],
        ageMs: typeof item.ageMs === 'number' ? item.ageMs : 0,
        bucket,
        reasons: Array.isArray(item.reasons)
          ? item.reasons.filter((r): r is string => typeof r === 'string')
          : [],
        ...(item.removed === true ? { removed: true } : {}),
        ...(typeof item.removedAt === 'number' ? { removedAt: item.removedAt } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

export interface ProjectGcAuditorCallbacks {
  readonly onAuditsUpdated?: (audits: readonly MaintenanceAuditRecord[]) => void;
  readonly onWorkspacesUpdated?: (projects: readonly ProjectRecord[], workspaces: readonly WorkspaceRecord[]) => void;
  readonly onTelemetryDirty?: () => void;
}

/**
 * Scheduled 100% read-only Project GC safety auditor (`worktree-cleanup` Playbook) +
 * owner-confirmed execution phase that re-verifies every safety invariant right before
 * invoking `git worktree remove` + `git worktree prune` (always preserving branch refs).
 */
export class ProjectGcAuditor {
  private readonly localPeerId: PeerId;
  private readonly storage: TailAgentStorage;
  private readonly workspaceManager: WorkspaceManager;
  private readonly intervalMs: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly callbacks: ProjectGcAuditorCallbacks;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: {
    readonly localPeerId: PeerId;
    readonly storage: TailAgentStorage;
    readonly workspaceManager: WorkspaceManager;
    readonly intervalMs?: number;
    readonly logger?: Logger;
    readonly now?: () => number;
    readonly callbacks?: ProjectGcAuditorCallbacks;
  }) {
    this.localPeerId = options.localPeerId;
    this.storage = options.storage;
    this.workspaceManager = options.workspaceManager;
    this.intervalMs =
      options.intervalMs !== undefined && Number.isFinite(options.intervalMs) && options.intervalMs >= 0
        ? Math.floor(options.intervalMs)
        : DEFAULT_GC_INTERVAL_MS;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
    this.callbacks = options.callbacks ?? {};
  }

  start(): void {
    this.stopped = false;
    if (this.intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      if (this.stopped) return;
      void this.auditAllProjects().catch((err) => {
        this.logger.warn('Scheduled GC audit failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private assertOwnerAllowed(actorPeerId?: PeerId): void {
    if (actorPeerId && actorPeerId !== this.localPeerId) {
      const peer = this.storage.getPeer(actorPeerId);
      const isGuest = this.storage.listRoomGrants({ role: 'guest', activeOnly: true }).some((g) => g.peerId === actorPeerId);
      if (isGuest || !peer || !peer.sameAccount || this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) {
        throw new TailAgentError(
          'GUEST_FORBIDDEN',
          'Only the local owner may confirm or dismiss Project GC cleanups.',
          403,
        );
      }
    }
  }

  listAudits(projectId?: ProjectId): MaintenanceAuditRecord[] {
    return this.storage.assets.listMaintenanceAudits(projectId);
  }

  countPendingSafeItems(): number {
    let count = 0;
    for (const audit of this.storage.assets.listMaintenanceAudits()) {
      if (audit.peerId !== this.localPeerId || audit.kind !== 'worktree_gc' || audit.status !== 'pending_confirm') {
        continue;
      }
      for (const item of parseGcAuditItems(audit.itemsJson)) {
        if (item.bucket === 'safe_to_remove' && !item.removed) {
          count += 1;
        }
      }
    }
    return count;
  }

  private async evaluateWorktreeItems(project: ProjectRecord): Promise<{
    readonly mainRoot: string;
    readonly baseRef: string;
    readonly items: GcAuditItem[];
  }> {
    const wtOutput = await runGit(project.rootPath, ['worktree', 'list', '--porcelain']);
    const entries = parseGitWorktreePorcelain(wtOutput);
    if (entries.length === 0) {
      return { mainRoot: safeRealpath(project.rootPath), baseRef: project.defaultBranch || 'main', items: [] };
    }
    const mainEntry = entries[0]!;
    const mainRoot = safeRealpath(mainEntry.path);
    const baseRef = await resolveBaseRef(mainRoot, project.defaultBranch || 'main');
    const localWorkspaces = this.storage.assets.listWorkspaces({
      peerId: this.localPeerId,
      projectId: project.projectId,
      includeRemoved: false,
    });
    const wsByPath = new Map(localWorkspaces.map((ws) => [safeRealpath(ws.path), ws]));
    const allTasks = this.storage.assets.listTasks({ ownerPeerId: this.localPeerId });
    const nowMs = this.now();

    const items: GcAuditItem[] = [];
    for (let i = 1; i < entries.length; i++) {
      const entry = entries[i]!;
      const realPath = safeRealpath(entry.path);
      const ws = wsByPath.get(realPath) ?? null;
      const dirty = await inspectWorktreeDirtiness(realPath);
      const linkedTasks = ws ? allTasks.filter((t) => t.workspaceId === ws.workspaceId) : [];
      const hasMergedTask = linkedTasks.some((t) => t.status === 'merged');
      const mergedIntoBase = hasMergedTask || await checkMergedIntoBase(mainRoot, baseRef, entry.headSha, entry.branch);
      const unpushedCommits = await countUnpushedCommits(realPath, mainRoot, baseRef, entry.headSha, mergedIntoBase);

      const sessions = ws ? this.storage.assets.listHandSessions({ workspaceId: ws.workspaceId }) : [];
      const activeSessions = sessions.filter(
        (s) =>
          s.status === 'running' ||
          s.status === 'awaiting_approval' ||
          s.status === 'draining' ||
          isPidAlive(s.pid),
      );
      const activeSessionIds: HandSessionId[] = activeSessions.map((s) => s.handSessionId);
      const hasActiveHandSession = activeSessionIds.length > 0;
      const hasActiveWriteLease = linkedTasks.some(
        (t) =>
          t.writeLockHeld ||
          t.status === 'dispatching' ||
          t.status === 'running' ||
          t.status === 'awaiting_approval' ||
          t.status === 'verifying',
      );

      let mtimeMs = ws?.updatedAt ?? nowMs;
      if (!ws && existsSync(realPath)) {
        try {
          mtimeMs = statSync(realPath).mtimeMs;
        } catch {
          mtimeMs = nowMs;
        }
      }
      const ageMs = Math.max(0, Math.round(nowMs - mtimeMs));

      const reasons: string[] = [];
      let bucket: GcWorktreeBucket;
      if (hasActiveHandSession || hasActiveWriteLease) {
        bucket = 'active_protected';
        if (hasActiveHandSession) reasons.push(`active session (${activeSessionIds.length})`);
        if (hasActiveWriteLease) reasons.push('active write lease');
      } else if (mergedIntoBase && !dirty.isDirty) {
        bucket = 'safe_to_remove';
        reasons.push(hasMergedTask ? 'task merged' : `merged into ${baseRef}`);
        reasons.push('clean worktree');
        reasons.push('no active session');
      } else {
        bucket = 'needs_review';
        if (!mergedIntoBase) reasons.push(`unmerged vs ${baseRef}`);
        if (dirty.wipCount > 0) reasons.push(`wip:${dirty.wipCount}`);
        if (dirty.scratchCount > 0) reasons.push(`scratch:${dirty.scratchCount}`);
        if (unpushedCommits > 0) reasons.push(`unpushed:${unpushedCommits}`);
      }

      items.push({
        workspaceId: ws?.workspaceId ?? null,
        path: realPath,
        branch: entry.branch ?? (entry.detached ? 'DETACHED' : null),
        headSha: entry.headSha ? entry.headSha.slice(0, 12) : null,
        mergedIntoBase,
        isDirty: dirty.isDirty,
        dirtyCount: dirty.dirtyCount,
        wipCount: dirty.wipCount,
        scratchCount: dirty.scratchCount,
        unpushedCommits,
        hasActiveHandSession,
        hasActiveWriteLease,
        activeSessionIds,
        ageMs,
        bucket,
        reasons,
      });
    }

    return { mainRoot, baseRef, items };
  }

  /**
   * 100% read-only audit scan for one local project. Never deletes any worktree or branch.
   */
  async auditProject(projectId: ProjectId): Promise<MaintenanceAuditRecord> {
    const project = this.storage.assets.getProject(projectId);
    if (!project || project.peerId !== this.localPeerId) {
      throw new TailAgentError('PROJECT_NOT_FOUND', `Local project not found: ${projectId}`, 404);
    }
    const dfBefore = await captureDfLine(project.rootPath);
    const { items } = await this.evaluateWorktreeItems(project);
    const audit = this.storage.assets.insertMaintenanceAudit({
      projectId: project.projectId,
      peerId: this.localPeerId,
      kind: 'worktree_gc',
      dfBefore,
      itemsJson: JSON.stringify(items),
      status: 'pending_confirm',
      createdAt: this.now(),
    });
    this.callbacks.onAuditsUpdated?.(this.listAudits());
    this.callbacks.onTelemetryDirty?.();
    return audit;
  }

  async auditAllProjects(): Promise<MaintenanceAuditRecord[]> {
    const projects = this.storage.assets.listProjects(this.localPeerId);
    const results: MaintenanceAuditRecord[] = [];
    for (const project of projects) {
      try {
        results.push(await this.auditProject(project.projectId));
      } catch (err) {
        this.logger.warn('GC audit skipped unavailable project', {
          projectId: project.projectId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  /**
   * Owner-confirmed cleanup phase. Re-reads `git worktree list --porcelain` and re-verifies
   * `mergedIntoBase && !isDirty && !hasActiveHandSession && !hasActiveWriteLease` RIGHT BEFORE
   * executing `git worktree remove` + `git worktree prune` (preserving the branch ref!).
   */
  async confirmCleanup(input: {
    readonly auditId: AuditId;
    readonly workspacePaths?: readonly string[];
    readonly actorPeerId?: PeerId;
  }): Promise<{
    readonly audit: MaintenanceAuditRecord;
    readonly removedPaths: readonly string[];
  }> {
    this.assertOwnerAllowed(input.actorPeerId);
    const audit = this.storage.assets.getMaintenanceAudit(input.auditId);
    if (!audit) {
      throw new TailAgentError('AUDIT_NOT_FOUND', `Maintenance audit not found: ${input.auditId}`, 404);
    }
    if (audit.peerId !== this.localPeerId) {
      throw new TailAgentError('FORBIDDEN', 'Cannot confirm GC audit owned by another peer', 403);
    }
    if (audit.status === 'dismissed') {
      throw new TailAgentError('AUDIT_DISMISSED', 'GC audit was dismissed', 409);
    }
    const project = this.storage.assets.getProject(audit.projectId);
    if (!project || project.peerId !== this.localPeerId) {
      throw new TailAgentError('PROJECT_NOT_FOUND', `Local project not found: ${audit.projectId}`, 404);
    }

    const storedItems = parseGcAuditItems(audit.itemsJson);
    const requestedPaths = input.workspacePaths && input.workspacePaths.length > 0
      ? input.workspacePaths.map((p) => safeRealpath(p))
      : storedItems.filter((item) => item.bucket === 'safe_to_remove' && !item.removed).map((item) => safeRealpath(item.path));

    if (requestedPaths.length === 0) {
      const updated = this.storage.assets.updateMaintenanceAudit(audit.auditId, {
        status: 'executed',
        dfAfter: await captureDfLine(project.rootPath),
        resolvedAt: this.now(),
      });
      this.callbacks.onAuditsUpdated?.(this.listAudits());
      this.callbacks.onTelemetryDirty?.();
      return { audit: updated, removedPaths: [] };
    }

    const live = await this.evaluateWorktreeItems(project);
    const liveByPath = new Map(live.items.map((item) => [safeRealpath(item.path), item]));
    const blocked: { readonly path: string; readonly reasons: readonly string[] }[] = [];

    for (const targetPath of requestedPaths) {
      if (targetPath === live.mainRoot) {
        blocked.push({ path: targetPath, reasons: ['cannot remove main worktree'] });
        continue;
      }
      const liveItem = liveByPath.get(targetPath);
      if (!liveItem) {
        blocked.push({ path: targetPath, reasons: ['path not present in live git worktree list'] });
        continue;
      }
      const invariantOk =
        liveItem.mergedIntoBase &&
        !liveItem.isDirty &&
        !liveItem.hasActiveHandSession &&
        !liveItem.hasActiveWriteLease;
      if (!invariantOk) {
        blocked.push({ path: targetPath, reasons: liveItem.reasons });
      }
    }

    if (blocked.length > 0) {
      throw new TailAgentError(
        'GC_SAFETY_INVARIANT_FAILED',
        `Refusing to remove worktree(s) that failed safety re-check: ${blocked.map((b) => `${b.path} (${b.reasons.join(', ')})`).join('; ')}`,
        409,
        { details: { blocked } },
      );
    }

    const removedPaths: string[] = [];
    const removedSet = new Set<string>();
    const nowMs = this.now();

    for (const targetPath of requestedPaths) {
      try {
        await runGit(live.mainRoot, ['worktree', 'remove', targetPath]);
      } catch (err) {
        throw new TailAgentError(
          'GIT_WORKTREE_ERROR',
          `Failed to remove worktree ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
          500,
        );
      }
      removedPaths.push(targetPath);
      removedSet.add(targetPath);
    }

    await runGit(live.mainRoot, ['worktree', 'prune']);

    const updatedItems: GcAuditItem[] = storedItems.map((item) => {
      const normalized = safeRealpath(item.path);
      if (removedSet.has(normalized)) {
        return { ...item, removed: true, removedAt: nowMs };
      }
      const liveItem = liveByPath.get(normalized);
      return liveItem ? { ...liveItem, ...(item.removed ? { removed: true, removedAt: item.removedAt } : {}) } : item;
    });

    const activePaths = new Set<string>([
      live.mainRoot,
      ...live.items.map((item) => safeRealpath(item.path)).filter((p) => !removedSet.has(p)),
    ]);
    this.storage.assets.markMissingProjectWorktreesRemoved(project.projectId, activePaths, nowMs);

    const dfAfter = await captureDfLine(project.rootPath);
    const updatedAudit = this.storage.assets.updateMaintenanceAudit(audit.auditId, {
      status: 'executed',
      dfAfter,
      itemsJson: JSON.stringify(updatedItems),
      resolvedAt: nowMs,
    });

    this.callbacks.onWorkspacesUpdated?.(
      this.workspaceManager.listProjects(),
      this.workspaceManager.listWorkspaces(),
    );
    this.callbacks.onAuditsUpdated?.(this.listAudits());
    this.callbacks.onTelemetryDirty?.();

    return { audit: updatedAudit, removedPaths };
  }

  dismissAudit(auditId: AuditId, actorPeerId?: PeerId): MaintenanceAuditRecord {
    this.assertOwnerAllowed(actorPeerId);
    const audit = this.storage.assets.getMaintenanceAudit(auditId);
    if (!audit) {
      throw new TailAgentError('AUDIT_NOT_FOUND', `Maintenance audit not found: ${auditId}`, 404);
    }
    if (audit.peerId !== this.localPeerId) {
      throw new TailAgentError('FORBIDDEN', 'Cannot dismiss GC audit owned by another peer', 403);
    }
    const updated = this.storage.assets.updateMaintenanceAudit(auditId, {
      status: 'dismissed',
      resolvedAt: this.now(),
    });
    this.callbacks.onAuditsUpdated?.(this.listAudits());
    this.callbacks.onTelemetryDirty?.();
    return updated;
  }
}
