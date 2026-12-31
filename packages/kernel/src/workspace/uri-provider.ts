import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AgentRole, PendingApproval, RunManifest } from "../types.ts";
import { assertPathContainedInDir, type WorkspaceManager } from "./workspace-manager.ts";

export interface UriCallerContext {
  sessionId?: string;
  role?: AgentRole;
}

const execFileAsync = promisify(execFile);

export interface TailagentUriResponse {
  content?: string;
  contentType?: "text/plain" | "text/markdown" | "application/json";
  notes?: string[];
  immutable?: boolean;
  isError?: boolean;
  error?: string;
}

export interface UriProviderDeps {
  workspaceManager: WorkspaceManager;
  listPendingApprovals: (workspaceSlug?: string) => PendingApproval[];
}

export class TailagentUriProvider {
  private readonly deps: UriProviderDeps;

  constructor(deps: UriProviderDeps) {
    this.deps = deps;
  }

  async resolve(
    rawUrl: string,
    callerWorkspaceSlug?: string,
    callerContext?: UriCallerContext,
  ): Promise<TailagentUriResponse> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { isError: true, error: `Invalid tailagent URI: ${rawUrl}` };
    }
    if (parsed.protocol !== "tailagent:") {
      return { isError: true, error: `Unsupported scheme: ${parsed.protocol}` };
    }

    const host = parsed.hostname;
    const segments = parsed.pathname.split("/").filter(Boolean);

    try {
      if (host === "proc") {
        return await this.handleProc(segments, callerWorkspaceSlug);
      }
      if (host === "room") {
        return this.handleRoom(segments, parsed.searchParams, callerWorkspaceSlug, callerContext);
      }
      if (host === "run") {
        return await this.handleRun(segments, callerWorkspaceSlug);
      }
      if (host === "artifact") {
        return await this.handleArtifact(segments, callerWorkspaceSlug);
      }
      if (host === "archive") {
        return this.handleArchive(segments, parsed.searchParams, callerWorkspaceSlug);
      }
      if (host === "caselaw") {
        return this.handleCaseLaw(segments, parsed.searchParams, callerWorkspaceSlug);
      }
      if (host === "diff") {
        return await this.handleDiff(segments, callerWorkspaceSlug);
      }
      return { isError: true, error: `Unknown tailagent URI host: ${host}` };
    } catch (err) {
      return {
        isError: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private assertWorkspaceAccess(targetSlug: string, callerSlug?: string): void {
    if (!callerSlug || callerSlug === "home" || callerSlug === targetSlug) {
      return;
    }
    throw new Error(
      `INV-7 workspace isolation violation: workspace "${callerSlug}" cannot access "${targetSlug}"`,
    );
  }

  private async handleProc(
    segments: string[],
    callerWorkspaceSlug?: string,
  ): Promise<TailagentUriResponse> {
    const kind = segments[0];
    const id = segments[1];
    if (kind === "workspace" && id) {
      this.assertWorkspaceAccess(id, callerWorkspaceSlug);
      const ws = this.deps.workspaceManager.getWorkspaceBySlug(id);
      if (!ws) return { isError: true, error: `Workspace not found: ${id}` };
      const sessions = ws.db.listSessions().map((s) => ({
        id: s.id,
        role: s.role,
        runId: s.runId,
        semanticState: s.semanticState,
        physicalState: s.physicalState,
        title: s.title,
        todoDone: s.todos.filter((t) => t.status === "completed").length,
        todoTotal: s.todos.length,
        costUsd: s.costUsd,
        lastActiveAt: s.lastActiveAt,
      }));
      const locks = ws.db
        .listWorktrees()
        .filter((w) => w.activeWriterSessionId !== null)
        .map((w) => ({
          id: w.id,
          runId: w.runId,
          branch: w.branch,
          path: w.path,
          activeWriterSessionId: w.activeWriterSessionId,
        }));
      const pendingApprovals = this.deps.listPendingApprovals(ws.workdir.slug);
      const runs = ws.db.listRuns(ws.workdir.id).slice(0, 10);
      const payload = {
        workspace: {
          id: ws.workdir.id,
          slug: ws.workdir.slug,
          name: ws.workdir.name,
          kind: ws.workdir.kind,
          defaultBranch: ws.workdir.defaultBranch,
        },
        sessions,
        locks,
        pendingApprovals,
        recentRuns: runs,
      };
      return {
        content: JSON.stringify(payload, null, 2),
        contentType: "application/json",
      };
    }

    if (kind === "session" && id) {
      const found = this.deps.workspaceManager.findSessionOwner(id);
      if (!found) return { isError: true, error: `Session not found: ${id}` };
      this.assertWorkspaceAccess(found.workspace.workdir.slug, callerWorkspaceSlug);
      const interventions = found.workspace.db.listHumanInterventions({ sessionId: id }).slice(-5);
      return {
        content: JSON.stringify(
          {
            workspaceSlug: found.workspace.workdir.slug,
            session: found.session,
            recentInterventions: interventions,
          },
          null,
          2,
        ),
        contentType: "application/json",
      };
    }

    return { isError: true, error: `Unsupported proc URI path: /${segments.join("/")}` };
  }

  private handleRoom(
    segments: string[],
    params: URLSearchParams,
    callerWorkspaceSlug?: string,
    callerContext?: UriCallerContext,
  ): TailagentUriResponse {
    const roomId = segments[0];
    const sub = segments[1] ?? "tail";
    if (!roomId || sub !== "tail") {
      return { isError: true, error: `Unsupported room URI path: /${segments.join("/")}` };
    }
    const found = this.deps.workspaceManager.findRoomOwner(roomId);
    if (!found) return { isError: true, error: `Room not found: ${roomId}` };

    // B2 / INV-7: Enforce workspace & brain_to_brain isolation on tailagent://room/...
    if (found.room.kind === "brain_to_brain" && callerContext?.role === "chat") {
      return {
        isError: true,
        error: `INV-7 violation: chat caller cannot access brain_to_brain room "${roomId}"`,
      };
    }
    if (callerWorkspaceSlug && callerWorkspaceSlug !== "home") {
      const isParticipant = Boolean(
        callerContext?.sessionId &&
          found.room.participants.some(
            (p) => p.kind === "session" && p.id === callerContext.sessionId,
          ),
      );
      const belongsToCallerWorkspace = found.workspace.workdir.slug === callerWorkspaceSlug;
      if (!belongsToCallerWorkspace && !isParticipant) {
        return {
          isError: true,
          error: `INV-7 workspace isolation violation: workspace "${callerWorkspaceSlug}" cannot access room "${roomId}"`,
        };
      }
    }

    const limit = Math.max(1, Math.min(200, Number(params.get("limit") ?? 20) || 20));
    const messages = found.workspace.db.listRoomMessages(roomId, { limit });
    return {
      content: JSON.stringify({ room: found.room, messages }, null, 2),
      contentType: "application/json",
    };
  }

  private async handleRun(
    segments: string[],
    callerWorkspaceSlug?: string,
  ): Promise<TailagentUriResponse> {
    const runId = segments[0];
    const sub = segments[1] ?? "manifest";
    if (!runId) {
      return { isError: true, error: `Missing runId in run URI` };
    }
    const ws = this.deps.workspaceManager.findRunOwner(runId);
    if (!ws) return { isError: true, error: `Run not found: ${runId}` };
    this.assertWorkspaceAccess(ws.workdir.slug, callerWorkspaceSlug);

    if (sub === "artifacts" && segments.length >= 3) {
      const relParts = segments.slice(2);
      const artifactsBase = path.join(ws.workdir.layout.runsDir, runId, "artifacts");
      const safeArtifactsDir = await assertPathContainedInDir(
        ws.workdir.layout.runsDir,
        artifactsBase,
        "run artifacts directory",
      );
      const target = path.resolve(safeArtifactsDir, ...relParts);
      const safePath = await assertPathContainedInDir(
        safeArtifactsDir,
        target,
        `run artifact "${relParts.join("/")}"`,
      );
      const body = await readFile(safePath, "utf8");
      const contentType = safePath.endsWith(".json")
        ? "application/json"
        : safePath.endsWith(".md")
          ? "text/markdown"
          : "text/plain";
      return { content: body, contentType, immutable: true };
    }

    if (sub !== "manifest") {
      return { isError: true, error: `Unsupported run URI path: /${segments.join("/")}` };
    }
    const run = ws.db.getRun(runId)!;
    const manifest: RunManifest = {
      run,
      workspaceSlug: ws.workdir.slug,
      plan: run.activePlanId ? ws.db.getPlan(run.activePlanId) : ws.db.listPlans({ runId })[0] ?? null,
      worktree: run.worktreeId ? ws.db.getWorktree(run.worktreeId) : null,
      sessions: ws.db.listSessions({ runId }),
      artifacts: ws.db.listArtifacts({ runId }),
    };
    return {
      content: JSON.stringify(manifest, null, 2),
      contentType: "application/json",
    };
  }

  private async handleArtifact(
    segments: string[],
    callerWorkspaceSlug?: string,
  ): Promise<TailagentUriResponse> {
    const artifactId = segments[0];
    if (!artifactId) return { isError: true, error: "Missing artifact ID" };
    const ws = this.deps.workspaceManager.findArtifactOwner(artifactId);
    if (!ws) return { isError: true, error: `Artifact not found: ${artifactId}` };
    this.assertWorkspaceAccess(ws.workdir.slug, callerWorkspaceSlug);
    const art = ws.db.getArtifact(artifactId)!;
    // B8: Verify artifact realpath is strictly contained within workspace runsDir (blocks symlink escape).
    const safePath = await assertPathContainedInDir(
      ws.workdir.layout.runsDir,
      art.filePath,
      `artifact "${artifactId}"`,
    );
    const body = await readFile(safePath, "utf8");
    const contentType = art.filePath.endsWith(".json")
      ? "application/json"
      : art.filePath.endsWith(".md")
        ? "text/markdown"
        : "text/plain";
    return {
      content: body,
      contentType,
      immutable: true,
    };
  }

  private handleArchive(
    segments: string[],
    params: URLSearchParams,
    callerWorkspaceSlug?: string,
  ): TailagentUriResponse {
    const action = segments[0] ?? "search";
    if (action !== "search") {
      return { isError: true, error: `Unsupported archive action: ${action}` };
    }
    const q = params.get("q") ?? "";
    const requestedSlug = params.get("workspace") ?? callerWorkspaceSlug;
    const limit = Math.max(1, Math.min(100, Number(params.get("limit") ?? 20) || 20));

    if (requestedSlug && requestedSlug !== "home") {
      this.assertWorkspaceAccess(requestedSlug, callerWorkspaceSlug);
      const ws = this.deps.workspaceManager.getWorkspaceBySlug(requestedSlug);
      if (!ws) return { isError: true, error: `Workspace not found: ${requestedSlug}` };
      const results = ws.db.searchArchive(q, limit);
      return {
        content: JSON.stringify({ query: q, workspace: requestedSlug, results }, null, 2),
        contentType: "application/json",
      };
    }

    const aggregated = this.deps.workspaceManager
      .listWorkspaces()
      .flatMap((ws) =>
        ws.db.searchArchive(q, limit).map((entry) => ({
          workspaceSlug: ws.workdir.slug,
          ...entry,
        })),
      )
      .sort((a, b) => b.archivedAt - a.archivedAt)
      .slice(0, limit);
    return {
      content: JSON.stringify({ query: q, results: aggregated }, null, 2),
      contentType: "application/json",
    };
  }

  private handleCaseLaw(
    segments: string[],
    params: URLSearchParams,
    callerWorkspaceSlug?: string,
  ): TailagentUriResponse {
    const action = segments[0] ?? "query";
    if (action !== "query") {
      return { isError: true, error: `Unsupported caselaw action: ${action}` };
    }
    const q = params.get("q") ?? "";
    const limit = Math.max(1, Math.min(100, Number(params.get("limit") ?? 20) || 20));

    if (callerWorkspaceSlug && callerWorkspaceSlug !== "home") {
      const ws = this.deps.workspaceManager.getWorkspaceBySlug(callerWorkspaceSlug);
      const home = this.deps.workspaceManager.getHome();
      const wsHits = ws ? ws.db.queryCaseLaw(q, limit) : [];
      const homeHits = home.db.queryCaseLaw(q, limit);
      return {
        content: JSON.stringify(
          { query: q, workspace: callerWorkspaceSlug, results: [...wsHits, ...homeHits].slice(0, limit) },
          null,
          2,
        ),
        contentType: "application/json",
      };
    }

    const results = this.deps.workspaceManager
      .listWorkspaces()
      .flatMap((ws) => ws.db.queryCaseLaw(q, limit))
      .slice(0, limit);
    return {
      content: JSON.stringify({ query: q, results }, null, 2),
      contentType: "application/json",
    };
  }

  private async handleDiff(
    segments: string[],
    callerWorkspaceSlug?: string,
  ): Promise<TailagentUriResponse> {
    const runId = segments[0];
    if (!runId) return { isError: true, error: "Missing runId in diff URI" };
    const ws = this.deps.workspaceManager.findRunOwner(runId);
    if (!ws) return { isError: true, error: `Run not found: ${runId}` };
    this.assertWorkspaceAccess(ws.workdir.slug, callerWorkspaceSlug);
    const run = ws.db.getRun(runId)!;
    if (run.worktreeId) {
      const wt = ws.db.getWorktree(run.worktreeId);
      if (wt) {
        try {
          const { stdout: committedDiff } = await execFileAsync(
            "git",
            ["diff", `${wt.baseCommit}..HEAD`],
            { cwd: wt.path, maxBuffer: 10 * 1024 * 1024 },
          );
          const { stdout: workingDiff } = await execFileAsync("git", ["diff"], {
            cwd: wt.path,
            maxBuffer: 10 * 1024 * 1024,
          });
          const combined = [committedDiff, workingDiff].filter(Boolean).join("\n");
          return {
            content: combined || "(no diff)",
            contentType: "text/plain",
          };
        } catch {
          // Worktree may have been cleaned up after merge; fall back to diff artifact.
        }
      }
    }
    const diffArtifact = ws.db.listArtifacts({ runId, kind: "diff" }).at(-1);
    if (diffArtifact) {
      const content = await readFile(diffArtifact.filePath, "utf8");
      return { content, contentType: "text/plain", immutable: true };
    }
    return { content: "(no diff available)", contentType: "text/plain" };
  }
}
