import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { access, lstat, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { WorkspaceDb } from "../db/workspace-db.ts";
import type { KernelEventBus } from "../events/event-bus.ts";
import type {
  PendingDecisionRecord,
  Room,
  SessionRecord,
  Workdir,
  WorkdirKind,
  WorkdirLayout,
  WorkspaceConfigFile,
} from "../types.ts";
import { seedBuiltinHomePlaybooks } from "../playbooks/builtin-playbooks.ts";
import {
  purgeProcPendingApprovals,
  writeProcLocksSnapshot,
  writeProcSessionSnapshot,
} from "./proc-writer.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_SECURITY_OVERLAY_YAML = `# Managed by TailAgent Kernel (Plane 1) — DO NOT set worktree.clone: true
worktree:
  clone: false
secrets:
  enabled: "on"
`;

export interface RegistryEntry {
  slug: string;
  repoPath: string;
  mountedAt: number;
}

export interface HomeRegistryFile {
  version: 1;
  workspaces: RegistryEntry[];
}

export interface MountedWorkspace {
  workdir: Workdir;
  db: WorkspaceDb;
  config: WorkspaceConfigFile;
}

export function buildWorkdirLayout(rootPath: string): WorkdirLayout {
  const absRoot = path.resolve(rootPath);
  const tailagentDir = path.join(absRoot, ".tailagent");
  const configDir = path.join(tailagentDir, "config");
  const stateDir = path.join(tailagentDir, "state");
  const procDir = path.join(stateDir, "proc");
  return {
    rootPath: absRoot,
    tailagentDir,
    configDir,
    stateDir,
    workspaceConfigPath: path.join(configDir, "workspace.json"),
    harnessesDir: path.join(configDir, "harnesses"),
    securityOverlayPath: path.join(configDir, "harnesses", "omp-security-overlay.yml"),
    automationsDir: path.join(configDir, "automations"),
    playbooksDir: path.join(tailagentDir, "playbooks"),
    caselawDir: path.join(configDir, "caselaw"),
    workspaceDbPath: path.join(stateDir, "workspace.db"),
    procDir,
    procSessionsDir: path.join(procDir, "sessions"),
    procApprovalsPendingDir: path.join(procDir, "approvals", "pending"),
    procLocksPath: path.join(procDir, "locks.json"),
    runsDir: path.join(stateDir, "runs"),
    worktreesDir: path.join(stateDir, "worktrees"),
    chatDir: path.join(stateDir, "chat"),
  };
}

export function slugifyWorkspaceName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "workspace";
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verifies that `targetPath` resolves (via `realpath`) strictly within `baseDir` (via `realpath`).
 * Prevents both lexical `..` traversal and symlink escapes (B7/B8).
 */
export async function assertPathContainedInDir(
  baseDir: string,
  targetPath: string,
  label = "path",
): Promise<string> {
  const realBase = await realpath(baseDir);
  const realTarget = await realpath(targetPath);
  if (realTarget !== realBase && !realTarget.startsWith(realBase + path.sep)) {
    const err = new Error(`Forbidden ${label}: target escapes allowed directory`);
    (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
    (err as Error & { statusCode?: number; code?: string }).code = "PATH_CONTAINMENT_VIOLATION";
    throw err;
  }
  return realTarget;
}

/**
 * Resolves a possibly-nonexistent target path under `baseDir`, checking that
 * neither lexical traversal nor any existing symlink segment escapes `realpath(baseDir)`.
 */
export async function resolveConfinedTargetPath(
  baseDir: string,
  relativeOrTargetPath: string,
  label = "path",
): Promise<{ realBase: string; resolvedTarget: string }> {
  if (relativeOrTargetPath.includes("\0")) {
    const err = new Error(`Invalid ${label}: contains null byte`);
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }
  const realBase = await realpath(baseDir);
  const resolvedTarget = path.resolve(realBase, relativeOrTargetPath);
  if (resolvedTarget !== realBase && !resolvedTarget.startsWith(realBase + path.sep)) {
    const err = new Error(`Forbidden ${label}: target escapes allowed directory`);
    (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
    (err as Error & { statusCode?: number; code?: string }).code = "PATH_CONTAINMENT_VIOLATION";
    throw err;
  }

  // Walk every existing path prefix from realBase down to resolvedTarget to reject symlinks escaping realBase.
  const rel = path.relative(realBase, resolvedTarget);
  if (rel && rel !== ".") {
    const parts = rel.split(path.sep);
    let current = realBase;
    for (const part of parts) {
      current = path.join(current, part);
      try {
        const lst = await lstat(current);
        // Reject writing directly through a symlink leaf (including dangling symlinks).
        if (lst.isSymbolicLink() && current === resolvedTarget) {
          const err = new Error(`Forbidden ${label}: symlink target is not allowed`);
          (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
          (err as Error & { statusCode?: number; code?: string }).code = "PATH_CONTAINMENT_VIOLATION";
          throw err;
        }
        let realCur: string;
        try {
          realCur = await realpath(current);
        } catch (rpErr) {
          if (lst.isSymbolicLink()) {
            const err = new Error(`Forbidden ${label}: dangling symlink in target path`);
            (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
            (err as Error & { statusCode?: number; code?: string }).code = "PATH_CONTAINMENT_VIOLATION";
            throw err;
          }
          throw rpErr;
        }
        if (realCur !== realBase && !realCur.startsWith(realBase + path.sep)) {
          const err = new Error(`Forbidden ${label}: symlink escapes allowed directory`);
          (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
          (err as Error & { statusCode?: number; code?: string }).code = "PATH_CONTAINMENT_VIOLATION";
          throw err;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          break;
        }
        throw err;
      }
    }
  }

  return { realBase, resolvedTarget };
}

async function resolveCommonGitDir(repoPath: string): Promise<string | null> {
  const dotGit = path.join(repoPath, ".git");
  let gitDir: string | null = null;

  if (await pathExists(dotGit)) {
    const info = await stat(dotGit);
    if (info.isDirectory()) {
      gitDir = dotGit;
    } else if (info.isFile()) {
      const text = (await readFile(dotGit, "utf8")).trim();
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (match?.[1]) {
        gitDir = path.resolve(repoPath, match[1].trim());
      }
    }
  }

  if (gitDir) {
    // Linked git worktrees store a `commondir` file inside their per-worktree gitdir
    // pointing to the shared `.git` directory where Git reads `info/exclude` (B1).
    const commondirFile = path.join(gitDir, "commondir");
    if (await pathExists(commondirFile)) {
      const commonRel = (await readFile(commondirFile, "utf8")).trim();
      if (commonRel) {
        return path.resolve(gitDir, commonRel);
      }
    }
    return gitDir;
  }

  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--git-common-dir"],
      { cwd: repoPath },
    );
    const commonDir = stdout.trim();
    return commonDir ? path.resolve(repoPath, commonDir) : null;
  } catch {
    return null;
  }
}

/**
 * Idempotently appends `.tailagent/` and `.tailagent/state/` to `<commonGitDir>/info/exclude`
 * (working for both regular repos and linked git worktrees) without ever touching `.gitignore`.
 */
export async function ensureGitInfoExclude(repoPath: string): Promise<boolean> {
  const commonGitDir = await resolveCommonGitDir(repoPath);
  if (!commonGitDir) return false;
  const infoDir = path.join(commonGitDir, "info");
  await mkdir(infoDir, { recursive: true });
  const excludePath = path.join(infoDir, "exclude");

  let existing = "";
  if (await pathExists(excludePath)) {
    existing = await readFile(excludePath, "utf8");
  }
  const existingLines = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const required = [".tailagent/", ".tailagent/state/"];
  const missing = required.filter((entry) => !existingLines.has(entry));
  if (missing.length === 0) return true;

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  const block = `${prefix}# TailAgent local workspace truth (managed automatically)\n${missing.join("\n")}\n`;
  await writeFile(excludePath, existing + block, "utf8");
  return true;
}

async function detectDefaultBranch(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: repoPath },
    );
    const branch = stdout.trim();
    return branch && branch !== "HEAD" ? branch : "main";
  } catch {
    return null;
  }
}

export async function ensureWorkspaceDirectories(layout: WorkdirLayout): Promise<void> {
  await Promise.all([
    mkdir(layout.configDir, { recursive: true }),
    mkdir(layout.harnessesDir, { recursive: true }),
    mkdir(layout.automationsDir, { recursive: true }),
    mkdir(layout.playbooksDir, { recursive: true }),
    mkdir(layout.caselawDir, { recursive: true }),
    mkdir(layout.stateDir, { recursive: true }),
    mkdir(layout.procSessionsDir, { recursive: true }),
    mkdir(layout.procApprovalsPendingDir, { recursive: true }),
    mkdir(layout.runsDir, { recursive: true }),
    mkdir(path.join(layout.runsDir, "shared-research-sandbox"), { recursive: true }),
    mkdir(path.join(layout.runsDir, "shared-media-artifacts"), { recursive: true }),
    mkdir(layout.worktreesDir, { recursive: true }),
    mkdir(layout.chatDir, { recursive: true }),
  ]);

  if (!(await pathExists(layout.securityOverlayPath))) {
    await writeFile(layout.securityOverlayPath, DEFAULT_SECURITY_OVERLAY_YAML, "utf8");
  }
}

export class WorkspaceManager {
  readonly homeDir: string;
  private readonly eventBus: KernelEventBus;
  private homeWorkspace: MountedWorkspace | null = null;
  private readonly projectsBySlug = new Map<string, MountedWorkspace>();
  private readonly workspacesById = new Map<string, MountedWorkspace>();

  constructor(homeDir: string, eventBus: KernelEventBus) {
    this.homeDir = path.resolve(homeDir);
    this.eventBus = eventBus;
  }

  getHome(): MountedWorkspace {
    if (!this.homeWorkspace) {
      throw new Error("Home workspace not initialized; call bootFromDisk() first.");
    }
    return this.homeWorkspace;
  }

  getRegistryPath(): string {
    return path.join(buildWorkdirLayout(this.homeDir).configDir, "registry.json");
  }

  async bootFromDisk(): Promise<void> {
    this.homeWorkspace = await this.initOrOpenWorkspace({
      rootPath: this.homeDir,
      kind: "home",
      slug: "home",
      name: "Home",
    });
    this.workspacesById.set(this.homeWorkspace.workdir.id, this.homeWorkspace);

    const registry = await this.readRegistry();
    for (const entry of registry.workspaces) {
      if (!(await pathExists(entry.repoPath))) continue;
      try {
        await this.mountProjectWorkspace(entry.repoPath, {
          slug: entry.slug,
          persistRegistry: false,
          emitEvent: false,
        });
      } catch {
        // Skip broken entries on boot without crashing the daemon.
      }
    }
  }

  async mountProjectWorkspace(
    repoPath: string,
    options?: {
      slug?: string;
      name?: string;
      persistRegistry?: boolean;
      emitEvent?: boolean;
    },
  ): Promise<MountedWorkspace> {
    const absRepo = path.resolve(repoPath);
    const baseName = path.basename(absRepo);
    const desiredSlug = slugifyWorkspaceName(options?.slug ?? baseName);
    if (desiredSlug === "home") {
      throw new Error('Slug "home" is reserved for the Home workspace');
    }

    const existing = this.projectsBySlug.get(desiredSlug);
    if (existing) {
      if (existing.workdir.repoPath === absRepo) {
        return existing;
      }
      throw new Error(
        `Workspace slug "${desiredSlug}" is already mounted at ${existing.workdir.repoPath}`,
      );
    }

    await ensureGitInfoExclude(absRepo);

    const mounted = await this.initOrOpenWorkspace({
      rootPath: absRepo,
      kind: "project",
      slug: desiredSlug,
      name: options?.name ?? baseName,
    });

    this.projectsBySlug.set(mounted.workdir.slug, mounted);
    this.workspacesById.set(mounted.workdir.id, mounted);

    // Mirror workspace metadata in Home DB for cross-workspace discovery.
    const home = this.getHome();
    home.db.upsertWorkspace({
      id: mounted.workdir.id,
      slug: mounted.workdir.slug,
      name: mounted.workdir.name,
      kind: mounted.workdir.kind,
      repoPath: mounted.workdir.repoPath,
      defaultBranch: mounted.workdir.defaultBranch,
      chatSessionId: mounted.workdir.chatSessionId,
      directorSessionId: mounted.workdir.directorSessionId,
      config: mounted.config as unknown as Record<string, unknown>,
      createdAt: mounted.workdir.createdAt,
    });

    if (options?.persistRegistry !== false) {
      await this.addRegistryEntry({
        slug: mounted.workdir.slug,
        repoPath: absRepo,
        mountedAt: Date.now(),
      });
    }

    if (options?.emitEvent !== false) {
      this.eventBus.emit({
        type: "workspace_mounted",
        workspace: mounted.workdir,
        timestamp: Date.now(),
      });
    }
    return mounted;
  }

  async unmountWorkspace(slug: string): Promise<boolean> {
    if (slug === "home") {
      throw new Error("Cannot unmount the Home workspace");
    }
    const mounted = this.projectsBySlug.get(slug);
    if (!mounted) return false;
    this.projectsBySlug.delete(slug);
    this.workspacesById.delete(mounted.workdir.id);
    mounted.db.close();
    await this.removeRegistryEntry(slug);
    this.eventBus.emit({
      type: "workspace_unmounted",
      slug,
      timestamp: Date.now(),
    });
    return true;
  }

  getWorkspaceBySlug(slug: string): MountedWorkspace | null {
    if (slug === "home") return this.homeWorkspace;
    return this.projectsBySlug.get(slug) ?? null;
  }

  getWorkspaceById(id: string): MountedWorkspace | null {
    return this.workspacesById.get(id) ?? null;
  }

  listWorkspaces(): MountedWorkspace[] {
    const out: MountedWorkspace[] = [];
    if (this.homeWorkspace) out.push(this.homeWorkspace);
    for (const ws of this.projectsBySlug.values()) {
      out.push(ws);
    }
    return out;
  }

  findSessionOwner(sessionId: string): { workspace: MountedWorkspace; session: SessionRecord } | null {
    for (const ws of this.listWorkspaces()) {
      const session = ws.db.getSession(sessionId);
      if (session) return { workspace: ws, session };
    }
    return null;
  }

  findRunOwner(runId: string): MountedWorkspace | null {
    for (const ws of this.listWorkspaces()) {
      if (ws.db.getRun(runId)) return ws;
    }
    return null;
  }

  findPlanOwner(planId: string): MountedWorkspace | null {
    for (const ws of this.listWorkspaces()) {
      if (ws.db.getPlan(planId)) return ws;
    }
    return null;
  }

  findArtifactOwner(artifactId: string): MountedWorkspace | null {
    for (const ws of this.listWorkspaces()) {
      if (ws.db.getArtifact(artifactId)) return ws;
    }
    return null;
  }

  findRoomOwner(roomId: string): { workspace: MountedWorkspace; room: Room } | null {
    for (const ws of this.listWorkspaces()) {
      const room = ws.db.getRoom(roomId);
      if (room) return { workspace: ws, room };
    }
    return null;
  }

  findDecisionOwner(decisionId: string): {
    workspace: MountedWorkspace;
    decision: PendingDecisionRecord;
  } | null {
    for (const ws of this.listWorkspaces()) {
      const decision = ws.db.getDecision(decisionId);
      if (decision) return { workspace: ws, decision };
    }
    return null;
  }

  closeAll(): void {
    for (const ws of this.projectsBySlug.values()) {
      ws.db.close();
    }
    this.projectsBySlug.clear();
    if (this.homeWorkspace) {
      this.homeWorkspace.db.close();
      this.homeWorkspace = null;
    }
    this.workspacesById.clear();
  }

  private async initOrOpenWorkspace(params: {
    rootPath: string;
    kind: WorkdirKind;
    slug: string;
    name: string;
  }): Promise<MountedWorkspace> {
    const layout = buildWorkdirLayout(params.rootPath);
    await ensureWorkspaceDirectories(layout);
    if (params.kind === "home") {
      await seedBuiltinHomePlaybooks(layout);
    }

    let config: WorkspaceConfigFile;
    if (await pathExists(layout.workspaceConfigPath)) {
      const raw = await readFile(layout.workspaceConfigPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<WorkspaceConfigFile>;
      config = {
        id: parsed.id ?? `ws_${randomUUID().slice(0, 8)}`,
        slug: parsed.slug ?? params.slug,
        name: parsed.name ?? params.name,
        kind: params.kind,
        repoPath: params.kind === "home" ? null : layout.rootPath,
        defaultBranch:
          params.kind === "home"
            ? null
            : parsed.defaultBranch ?? (await detectDefaultBranch(layout.rootPath)),
        concurrencyCap: parsed.concurrencyCap ?? 3,
        ...(parsed.modelOverrides ? { modelOverrides: parsed.modelOverrides } : {}),
        createdAt: parsed.createdAt ?? Date.now(),
      };
    } else {
      config = {
        id: `ws_${randomUUID().slice(0, 8)}`,
        slug: params.slug,
        name: params.name,
        kind: params.kind,
        repoPath: params.kind === "home" ? null : layout.rootPath,
        defaultBranch:
          params.kind === "home" ? null : await detectDefaultBranch(layout.rootPath),
        concurrencyCap: 3,
        createdAt: Date.now(),
      };
      await writeFile(
        layout.workspaceConfigPath,
        `${JSON.stringify(config, null, 2)}\n`,
        "utf8",
      );
    }

    const db = new WorkspaceDb(layout.workspaceDbPath);
    db.reconcilePhysicalStatesAfterRestart();
    // Purge stale on-disk pending approvals from prior process lifetime and
    // refresh /proc/sessions/*.json to match reconciled SQLite truth.
    await purgeProcPendingApprovals(layout);
    await Promise.all(
      db.listSessions().map((s) => writeProcSessionSnapshot(layout, s)),
    );

    const existingRow = db.getWorkspaceById(config.id) ?? db.getWorkspaceBySlug(config.slug);
    const now = Date.now();
    const chatSessionId = existingRow?.chatSessionId ?? `sess_chat_${config.slug}`;
    const directorSessionId = existingRow?.directorSessionId ?? `sess_director_${config.slug}`;

    const workdir: Workdir = {
      id: existingRow?.id ?? config.id,
      slug: config.slug,
      name: config.name,
      kind: config.kind,
      repoPath: config.repoPath,
      defaultBranch: config.defaultBranch,
      layout,
      chatSessionId,
      directorSessionId,
      createdAt: existingRow?.createdAt ?? config.createdAt,
    };

    db.upsertWorkspace({
      id: workdir.id,
      slug: workdir.slug,
      name: workdir.name,
      kind: workdir.kind,
      repoPath: workdir.repoPath,
      defaultBranch: workdir.defaultBranch,
      chatSessionId: workdir.chatSessionId,
      directorSessionId: workdir.directorSessionId,
      config: config as unknown as Record<string, unknown>,
      createdAt: workdir.createdAt,
    });

    // Ensure logical persistent chat & director session records exist.
    const chatSession = db.getSession(chatSessionId);
    if (!chatSession) {
      const rec: SessionRecord = {
        id: chatSessionId,
        workdirId: workdir.id,
        runId: null,
        parentSessionId: null,
        role: "chat",
        layer: "mouth",
        workdirPath: layout.rootPath,
        ompSessionPath: path.join(layout.chatDir, "chat"),
        semanticState: "active",
        physicalState: "cold",
        title: `${workdir.name} Chat`,
        todos: [],
        summary: null,
        tokenIn: 0,
        tokenOut: 0,
        costUsd: 0,
        lastActiveAt: now,
        createdAt: now,
      };
      db.upsertSession(rec);
      await writeProcSessionSnapshot(layout, rec);
    }

    if (directorSessionId && !db.getSession(directorSessionId)) {
      const rec: SessionRecord = {
        id: directorSessionId,
        workdirId: workdir.id,
        runId: null,
        parentSessionId: null,
        role: "director",
        layer: "brain",
        workdirPath: layout.rootPath,
        ompSessionPath: path.join(layout.chatDir, "director"),
        semanticState: "active",
        physicalState: "cold",
        title: `${workdir.name} Director`,
        todos: [],
        summary: null,
        tokenIn: 0,
        tokenOut: 0,
        costUsd: 0,
        lastActiveAt: now,
        createdAt: now,
      };
      db.upsertSession(rec);
      await writeProcSessionSnapshot(layout, rec);
    }

    // Ensure default direct Human Room exists for this workspace.
    const defaultRoomId = `room_direct_${workdir.slug}`;
    if (!db.getRoom(defaultRoomId)) {
      db.upsertRoom({
        id: defaultRoomId,
        name: `${workdir.name} Direct`,
        kind: "human",
        ownerWorkdirId: workdir.id,
        participants: [
          { kind: "human", id: "human" },
          { kind: "session", id: chatSessionId, workdirSlug: workdir.slug, role: "chat" },
        ],
        maxHops: 6,
        archivedAt: null,
        createdAt: now,
      });
    }

    await writeProcLocksSnapshot(layout, db.listWorktrees());

    return { workdir, db, config };
  }

  private async readRegistry(): Promise<HomeRegistryFile> {
    const regPath = this.getRegistryPath();
    if (!(await pathExists(regPath))) {
      return { version: 1, workspaces: [] };
    }
    try {
      const parsed = JSON.parse(await readFile(regPath, "utf8")) as Partial<HomeRegistryFile>;
      return {
        version: 1,
        workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
      };
    } catch {
      return { version: 1, workspaces: [] };
    }
  }

  private async writeRegistry(reg: HomeRegistryFile): Promise<void> {
    const regPath = this.getRegistryPath();
    await mkdir(path.dirname(regPath), { recursive: true });
    await writeFile(regPath, `${JSON.stringify(reg, null, 2)}\n`, "utf8");
  }

  private async addRegistryEntry(entry: RegistryEntry): Promise<void> {
    const reg = await this.readRegistry();
    const filtered = reg.workspaces.filter(
      (item) => item.slug !== entry.slug && item.repoPath !== entry.repoPath,
    );
    filtered.push(entry);
    await this.writeRegistry({ version: 1, workspaces: filtered });
  }

  private async removeRegistryEntry(slug: string): Promise<void> {
    const reg = await this.readRegistry();
    const filtered = reg.workspaces.filter((item) => item.slug !== slug);
    await this.writeRegistry({ version: 1, workspaces: filtered });
  }
}
