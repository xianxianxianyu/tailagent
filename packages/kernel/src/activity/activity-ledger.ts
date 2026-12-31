import { readFile } from "node:fs/promises";
import type {
  ActivityDigest,
  ActivityDigestRun,
  ArtifactRecord,
  DeliveryReport,
  ReviewVerdict,
  VerifyVerdict,
} from "../types.ts";
import {
  assertPathContainedInDir,
  type MountedWorkspace,
  type WorkspaceManager,
} from "../workspace/workspace-manager.ts";

export interface QueryActivityInput {
  since: string | number;
  scope?: "fleet" | "workspace";
  workspaceSlugs?: string[];
  callerWorkspaceSlug?: string;
}

/**
 * Parses an ISO-8601 timestamp, epoch ms, or compact relative window (`12h`, `24h`, `7d`, `30m`).
 */
export function parseSinceTimestamp(raw: string | number): { sinceMs: number; sinceIso: string } {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return { sinceMs: raw, sinceIso: new Date(raw).toISOString() };
  }
  const str = String(raw).trim();
  const rel = /^(\d+)\s*([smhd])$/i.exec(str);
  if (rel?.[1] && rel[2]) {
    const qty = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult =
      unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    const ms = Date.now() - qty * mult;
    return { sinceMs: ms, sinceIso: new Date(ms).toISOString() };
  }
  const parsed = Date.parse(str);
  if (!Number.isFinite(parsed)) {
    const err = new Error(`Invalid "since" timestamp: "${str}"`);
    (err as Error & { statusCode?: number }).statusCode = 400;
    throw err;
  }
  return { sinceMs: parsed, sinceIso: new Date(parsed).toISOString() };
}

async function safeReadJson<T>(allowedBaseDir: string, filePath: string): Promise<T | null> {
  try {
    const safePath = await assertPathContainedInDir(allowedBaseDir, filePath, "run artifact");
    const text = await readFile(safePath, "utf8");
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/**
 * Deterministic Activity Ledger (SPEC v1.2 §5.1 Group 3).
 * Produces a zero-hallucination digest strictly grounded in SQLite `runs`, `artifacts`,
 * `pending_decisions`, and persisted `delivery.json` / `review.json` / `verify.json`.
 */
export class ActivityLedger {
  private readonly workspaceManager: WorkspaceManager;

  constructor(deps: { workspaceManager: WorkspaceManager }) {
    this.workspaceManager = deps.workspaceManager;
  }

  async queryActivity(input: QueryActivityInput): Promise<ActivityDigest> {
    const { sinceMs, sinceIso } = parseSinceTimestamp(input.since);
    const windowEnd = new Date().toISOString();

    const callerSlug = input.callerWorkspaceSlug;
    const requestedScope =
      input.scope ?? (callerSlug && callerSlug !== "home" ? "workspace" : "fleet");

    // INV-7: Non-Home workspace callers cannot query fleet or foreign workspaces.
    if (callerSlug && callerSlug !== "home") {
      if (requestedScope === "fleet") {
        const err = new Error(
          `INV-7 violation: workspace "${callerSlug}" cannot query fleet-wide activity; only Home.director may use scope="fleet"`,
        );
        (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
        (err as Error & { statusCode?: number; code?: string }).code = "INV7_VIOLATION";
        throw err;
      }
      if (
        input.workspaceSlugs &&
        input.workspaceSlugs.some((slug) => slug !== callerSlug)
      ) {
        const err = new Error(
          `INV-7 violation: workspace "${callerSlug}" cannot query activity for foreign workspaces`,
        );
        (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
        (err as Error & { statusCode?: number; code?: string }).code = "INV7_VIOLATION";
        throw err;
      }
    }

    const workspaces = this.resolveTargetWorkspaces(
      requestedScope,
      input.workspaceSlugs,
      callerSlug,
    );

    const runsOut: ActivityDigestRun[] = [];
    const pendingDecisionsOut: ActivityDigest["pendingDecisions"] = [];
    let artifactsCount = 0;

    for (const ws of workspaces) {
      const runs = ws.db.listRunsSince(sinceMs);
      const runIds = runs.map((r) => r.id);
      const allArtifacts = ws.db.listArtifactsForRuns(runIds);
      const reviewArtifacts = ws.db.listReviewsForRuns(runIds);

      const artifactsByRun = new Map<string, ArtifactRecord[]>();
      for (const art of allArtifacts) {
        const list = artifactsByRun.get(art.runId) ?? [];
        list.push(art);
        artifactsByRun.set(art.runId, list);
      }

      const reviewsByRun = new Map<string, ArtifactRecord[]>();
      for (const rev of reviewArtifacts) {
        const list = reviewsByRun.get(rev.runId) ?? [];
        list.push(rev);
        reviewsByRun.set(rev.runId, list);
      }

      for (const run of runs) {
        const runArts = artifactsByRun.get(run.id) ?? [];
        artifactsCount += runArts.length;

        const runsDir = ws.workdir.layout.runsDir;
        const latestDeliveryArt = runArts.filter((a) => a.kind === "delivery").at(-1);
        const delivery = latestDeliveryArt
          ? await safeReadJson<DeliveryReport>(runsDir, latestDeliveryArt.filePath)
          : null;

        const runReviews = reviewsByRun.get(run.id) ?? [];
        let reviewVerdict: string | null = null;
        let blockingIssuesFixed = 0;
        let priorBlockingCaught = 0;
        for (const revArt of runReviews) {
          const parsed = await safeReadJson<ReviewVerdict>(runsDir, revArt.filePath);
          if (!parsed) continue;
          reviewVerdict = parsed.verdict;
          if (parsed.verdict === "request_changes") {
            priorBlockingCaught += Array.isArray(parsed.blockingFindings)
              ? parsed.blockingFindings.length
              : 0;
          } else if (parsed.verdict === "pass" && priorBlockingCaught > 0) {
            blockingIssuesFixed += priorBlockingCaught;
            priorBlockingCaught = 0;
          }
        }

        const latestVerifyArt = runArts.filter((a) => a.kind === "verify").at(-1);
        const verify = latestVerifyArt
          ? await safeReadJson<VerifyVerdict>(runsDir, latestVerifyArt.filePath)
          : null;

        runsOut.push({
          runId: run.id,
          workspaceSlug: ws.workdir.slug,
          title: run.title,
          status: run.status,
          playbookId: run.playbookId ?? null,
          commits: delivery?.commits ?? [],
          changedFiles: delivery?.changedFiles ?? [],
          reviewVerdict,
          blockingIssuesFixed,
          verifyVerdict: verify?.verdict ?? null,
          artifacts: runArts.map((a) => ({
            id: a.id,
            path: a.filePath,
            uri: a.uri,
            kind: a.kind,
          })),
          updatedAt: new Date(run.updatedAt).toISOString(),
        });
      }

      const openDecisions = ws.db.listDecisions({ status: "open" });
      for (const dec of openDecisions) {
        pendingDecisionsOut.push({
          id: dec.id,
          workspaceSlug: dec.workspaceSlug,
          runId: dec.runId,
          kind: dec.kind,
          title: dec.title,
          summary: dec.summary,
          pick: dec.pick,
          evidence: dec.evidence,
          risk: dec.risk,
          options: dec.options,
          createdAt: dec.createdAt,
        });
      }
    }

    runsOut.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    pendingDecisionsOut.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    const completedRuns = runsOut.filter(
      (r) => r.status === "merged" || r.status === "delivered",
    ).length;
    const failedRuns = runsOut.filter(
      (r) => r.status === "failed" || r.status === "abandoned",
    ).length;
    const activeRuns = runsOut.length - completedRuns - failedRuns;

    return {
      windowStart: sinceIso,
      windowEnd,
      scope: requestedScope,
      workspaces: workspaces.map((w) => w.workdir.slug),
      runs: runsOut,
      pendingDecisions: pendingDecisionsOut,
      totals: {
        completedRuns,
        failedRuns,
        activeRuns,
        openDecisions: pendingDecisionsOut.length,
        artifactsCount,
      },
    };
  }

  private resolveTargetWorkspaces(
    scope: "fleet" | "workspace",
    workspaceSlugs?: string[],
    callerSlug?: string,
  ): MountedWorkspace[] {
    if (workspaceSlugs && workspaceSlugs.length > 0) {
      return workspaceSlugs
        .map((slug) => this.workspaceManager.getWorkspaceBySlug(slug))
        .filter((w): w is MountedWorkspace => w !== null);
    }
    if (scope === "workspace") {
      const slug = callerSlug ?? "home";
      const ws = this.workspaceManager.getWorkspaceBySlug(slug);
      return ws ? [ws] : [];
    }
    return this.workspaceManager.listWorkspaces();
  }
}
