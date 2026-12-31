import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { roleToLayer } from "../db/workspace-db.ts";
import type { KernelEventBus } from "../events/event-bus.ts";
import {
  sha256Hex,
  validateDeliveryPayload,
  validatePlanPayload,
  validateReviewPayload,
  validateVerifyPayload,
} from "../omp-pool/host-tools.ts";
import type {
  HostToolExecutionContext,
  OmpRpcProcessPool,
} from "../omp-pool/process-pool.ts";
import type { RoomBus } from "../rooms/room-bus.ts";
import type {
  AgentRole,
  ArchiveEntryRecord,
  ArtifactKind,
  ArtifactRecord,
  DeliveryReport,
  PlanRecord,
  ReviewVerdict,
  RunManifest,
  RunRecord,
  SessionRecord,
  VerifyVerdict,
  WorktreeRecord,
} from "../types.ts";
import {
  writeProcLocksSnapshot,
  writeProcSessionSnapshot,
} from "../workspace/proc-writer.ts";
import {
  resolveConfinedTargetPath,
  type MountedWorkspace,
  type WorkspaceManager,
} from "../workspace/workspace-manager.ts";
import {
  commitWorktreeChangesIfDirty,
  createGitWorktree,
  getHeadCommit,
  getWorktreeDiff,
  mergeWorktreeBranch,
  removeGitWorktree,
  snapshotGitTreeState,
  type GitTreeSnapshot,
} from "./git-worktree.ts";

export interface ConfirmPlanInput {
  decision: "approve" | "revise" | "reject";
  expectedPlanHash?: string;
  note?: string;
  actor?: string;
  /** Whether to wake director asynchronously after approval/revision. Default true. */
  wakeDirector?: boolean;
}

export interface SpawnSessionInput {
  workspaceSlug: string;
  runId: string;
  role: "planner" | "researcher" | "coder" | "reviewer" | "verifier";
  title?: string;
  prompt: string;
  parentSessionId?: string;
  planId?: string;
  planHash?: string;
  /** Explicitly disallowed for reviewer/verifier (INV-5 test surface). */
  reuseSessionId?: string;
}

export class PyramidOrchestrator {
  private readonly workspaceManager: WorkspaceManager;
  private readonly processPool: OmpRpcProcessPool;
  private readonly roomBus: RoomBus;
  private readonly eventBus: KernelEventBus;

  // Per-session capture of validated structured submission from host tools during a turn.
  private readonly sessionSubmissions = new Map<
    string,
    {
      plan?: PlanRecord;
      delivery?: DeliveryReport;
      review?: ReviewVerdict;
      verify?: VerifyVerdict;
      research?: { summary: string; artifactUri: string };
    }
  >();

  constructor(deps: {
    workspaceManager: WorkspaceManager;
    processPool: OmpRpcProcessPool;
    roomBus: RoomBus;
    eventBus: KernelEventBus;
  }) {
    this.workspaceManager = deps.workspaceManager;
    this.processPool = deps.processPool;
    this.roomBus = deps.roomBus;
    this.eventBus = deps.eventBus;

    this.processPool.setHostToolDispatcher((ctx) => this.dispatchHostTool(ctx));
  }

  /**
   * Entry from `chat` (`submit_intent`) or direct API: creates a Run and wakes `director`.
   */
  async submitIntent(params: {
    workspaceSlug: string;
    title: string;
    intent: string;
    chatRoomId?: string;
    awaitDirector?: boolean;
  }): Promise<{ run: RunRecord; directorPromise: Promise<string | null> }> {
    const ws = this.requireWorkspace(params.workspaceSlug);
    const now = Date.now();
    const runId = `run_${randomUUID().slice(0, 10)}`;
    const runDir = path.join(ws.workdir.layout.runsDir, runId);
    await mkdir(path.join(runDir, "artifacts"), { recursive: true });
    await mkdir(path.join(runDir, "sessions"), { recursive: true });

    const intentPath = path.join(runDir, "intent.md");
    const intentMd = `# ${params.title}\n\n${params.intent}\n`;
    await writeFile(intentPath, intentMd, "utf8");

    const chatRoomId = params.chatRoomId ?? `room_direct_${ws.workdir.slug}`;
    const run: RunRecord = {
      id: runId,
      workdirId: ws.workdir.id,
      title: params.title,
      intent: params.intent,
      status: "open",
      chatRoomId,
      activePlanId: null,
      activePlanHash: null,
      worktreeId: null,
      coderSessionId: null,
      reviewerSessionId: null,
      verifierSessionId: null,
      createdAt: now,
      updatedAt: now,
    };
    ws.db.upsertRun(run);
    await this.recordArtifact(ws, {
      runId,
      sessionId: ws.workdir.chatSessionId,
      kind: "intent",
      filePath: intentPath,
      content: intentMd,
      summary: params.title,
    });
    this.emitRunUpdated(ws, run);

    const directorPrompt = [
      `New intent submitted by chat for workspace "${ws.workdir.slug}":`,
      `- runId: ${run.id}`,
      `- title: ${run.title}`,
      `- intent: ${run.intent}`,
      "",
      "Inspect tailagent://proc/workspace/" + ws.workdir.slug + " if needed, then coordinate the pyramid:",
      "1) Spawn a `planner` via `spawn_session` to produce a concrete plan.",
      "2) Call `request_plan_confirm` with the returned `planId` and wait for human approval.",
    ].join("\n");

    const directorPromise = this.wakeDirector(ws, directorPrompt);
    if (params.awaitDirector) {
      await directorPromise;
    } else {
      directorPromise.catch((err) => {
        if (ws.db.isClosed()) return;
        if (run.chatRoomId) {
          void this.roomBus
            .postMessage({
              roomId: run.chatRoomId,
              senderKind: "system",
              senderId: "kernel",
              messageType: "verdict",
              mentions: [],
              body: `Director error on ${run.id}: ${err instanceof Error ? err.message : String(err)}`,
              hopCount: 6,
            })
            .catch(() => {});
        }
      });
    }
    return { run, directorPromise };
  }

  /**
   * Wakes the workspace's `director` brain with any unconsumed `human_interventions`
   * injected cleanly at the top of the L2 delta turn (SPEC §4.3).
   */
  async wakeDirector(ws: MountedWorkspace, message: string): Promise<string | null> {
    const directorSessionId = ws.workdir.directorSessionId;
    if (!directorSessionId) {
      throw new Error(`Workspace ${ws.workdir.slug} has no director session`);
    }

    const unreadInterventions = ws.db.listHumanInterventions({ unconsumedOnly: true });
    let prefix = "";
    if (unreadInterventions.length > 0) {
      const summaryLines = unreadInterventions.map(
        (hi) =>
          `- [${hi.kind}] session=${hi.sessionId} actor=${hi.actor} payload=${JSON.stringify(hi.payload)} decision=${JSON.stringify(hi.decision)}`,
      );
      prefix = [
        "[Human Interventions Since Last Director Turn]",
        ...summaryLines,
        "",
      ].join("\n");
    }

    const res = await this.processPool.prompt(directorSessionId, prefix + message);
    // B5: Mark interventions consumed ONLY after the director turn completes cleanly.
    if (unreadInterventions.length > 0 && !ws.db.isClosed()) {
      ws.db.markInterventionsConsumed(unreadInterventions.map((hi) => hi.id));
    }
    return res.assistantText;
  }

  /**
   * Spawns a scoped Brain or Hand session while strictly enforcing:
   * - INV-3: exclusive worktree writer lock for `coder`
   * - INV-4: physical isolation for `researcher`, read-only git status verification for `verifier`
   * - INV-5: brand-new session for `reviewer` and `verifier` (sessionId ∉ {coder, planner})
   * - Approved `plan_hash` verification before launching `coder`
   */
  async spawnRoleSession(input: SpawnSessionInput): Promise<{
    session: SessionRecord;
    assistantText: string | null;
    plan?: PlanRecord;
    delivery?: DeliveryReport;
    review?: ReviewVerdict;
    verify?: VerifyVerdict;
    research?: { summary: string; artifactUri: string };
    worktree?: WorktreeRecord;
  }> {
    const ws = this.requireWorkspace(input.workspaceSlug);
    const run = ws.db.getRun(input.runId);
    if (!run) throw new Error(`Run not found: ${input.runId}`);

    // INV-5: Blind reviewer & verifier MUST always be brand-new isolated sessions.
    if (input.role === "reviewer" || input.role === "verifier") {
      if (input.reuseSessionId) {
        const err = new Error(
          `INV-5 violation: ${input.role} MUST run in a brand-new isolated session; cannot reuse ${input.reuseSessionId}`,
        );
        (err as Error & { code?: string }).code = "BLIND_SESSION_REUSE_FORBIDDEN";
        throw err;
      }
    }

    const runDir = path.join(ws.workdir.layout.runsDir, run.id);
    await mkdir(path.join(runDir, "artifacts"), { recursive: true });
    await mkdir(path.join(runDir, "sessions"), { recursive: true });

    const sessionId = `sess_${input.role}_${randomUUID().slice(0, 10)}`;

    // Verify INV-5 freshness explicitly against coder & planner session IDs.
    if (input.role === "reviewer" || input.role === "verifier") {
      const forbidden = new Set<string>();
      if (run.coderSessionId) forbidden.add(run.coderSessionId);
      for (const p of ws.db.listPlans({ runId: run.id })) {
        forbidden.add(p.plannerSessionId);
      }
      if (forbidden.has(sessionId)) {
        throw new Error(`INV-5 violation: generated sessionId collides with author/planner`);
      }
    }

    let workdirPath = ws.workdir.layout.rootPath;
    let allocatedWorktree: WorktreeRecord | undefined;
    let lockedPlanHash: string | undefined;

    if (input.role === "researcher") {
      // INV-4: Researcher runs in isolated sandbox directory physically separate from repo source.
      const sandboxDir = path.join(runDir, "research-sandbox");
      await mkdir(sandboxDir, { recursive: true });
      workdirPath = sandboxDir;
    } else if (input.role === "coder") {
      const planId = input.planId ?? run.activePlanId;
      if (!planId) {
        throw new Error("Cannot spawn coder without an approved planId");
      }
      const plan = ws.db.getPlan(planId);
      if (!plan) throw new Error(`Plan not found: ${planId}`);
      if (plan.status !== "approved") {
        const err = new Error(`Plan ${planId} is not approved (status=${plan.status})`);
        (err as Error & { code?: string }).code = "PLAN_NOT_APPROVED";
        throw err;
      }
      if (input.planHash !== undefined && input.planHash !== plan.planHash) {
        const err = new Error(
          `plan_hash mismatch: expected ${plan.planHash}, got ${input.planHash}`,
        );
        (err as Error & { code?: string }).code = "PLAN_HASH_MISMATCH";
        throw err;
      }
      lockedPlanHash = plan.planHash;

      allocatedWorktree = await this.allocateWorktreeForRun(ws, run, sessionId);
      workdirPath = allocatedWorktree.path;
      const patched = ws.db.patchRun(run.id, {
        worktreeId: allocatedWorktree.id,
        coderSessionId: sessionId,
        status: "implementing",
      });
      if (patched) this.emitRunUpdated(ws, patched);
    } else if (input.role === "reviewer" || input.role === "verifier") {
      if (run.worktreeId) {
        const wt = ws.db.getWorktree(run.worktreeId);
        if (wt) workdirPath = wt.path;
      }
      const patched =
        input.role === "reviewer"
          ? ws.db.patchRun(run.id, { reviewerSessionId: sessionId, status: "reviewing" })
          : ws.db.patchRun(run.id, { verifierSessionId: sessionId, status: "verifying" });
      if (patched) this.emitRunUpdated(ws, patched);
    } else if (input.role === "planner") {
      const patched = ws.db.patchRun(run.id, { status: "planning" });
      if (patched) this.emitRunUpdated(ws, patched);
    }

    const now = Date.now();
    const session: SessionRecord = {
      id: sessionId,
      workdirId: ws.workdir.id,
      runId: run.id,
      parentSessionId: input.parentSessionId ?? ws.workdir.directorSessionId,
      role: input.role,
      layer: roleToLayer(input.role),
      workdirPath,
      ompSessionPath: path.join(runDir, "sessions", sessionId),
      semanticState: "active",
      physicalState: "cold",
      title: input.title ?? `${input.role} (${run.title})`,
      todos: [],
      summary: null,
      tokenIn: 0,
      tokenOut: 0,
      costUsd: 0,
      lastActiveAt: now,
      createdAt: now,
    };
    ws.db.upsertSession(session);
    await writeProcSessionSnapshot(ws.workdir.layout, session);

    this.sessionSubmissions.set(sessionId, {});

    // For verifier, snapshot HEAD, git status, and staged/unstaged diff hashes before execution
    // to enforce zero repo mutation (INV-4 / B6 — also catches `git commit`).
    let preVerifySnapshot: GitTreeSnapshot | null = null;
    if (input.role === "verifier" && ws.workdir.repoPath) {
      preVerifySnapshot = await snapshotGitTreeState(workdirPath).catch(() => null);
    }

    let assistantText: string | null = null;
    try {
      const res = await this.processPool.prompt(sessionId, input.prompt, {
        runDir,
        worktreePath: workdirPath,
        planHash: lockedPlanHash,
      });
      assistantText = res.assistantText;

      // Single deterministic nudge if role forgot to invoke its structured submit_* tool.
      const sub = this.sessionSubmissions.get(sessionId);
      const missingSubmit =
        (input.role === "planner" && !sub?.plan) ||
        (input.role === "coder" && !sub?.delivery) ||
        (input.role === "reviewer" && !sub?.review) ||
        (input.role === "verifier" && !sub?.verify) ||
        (input.role === "researcher" && !sub?.research);

      if (missingSubmit) {
        const expectedTool =
          input.role === "planner"
            ? "submit_plan"
            : input.role === "coder"
              ? "submit_delivery"
              : input.role === "reviewer"
                ? "submit_review"
                : input.role === "verifier"
                  ? "submit_verify"
                  : "submit_research";
        const retry = await this.processPool.prompt(
          sessionId,
          `You have not called \`${expectedTool}\` yet. Call \`${expectedTool}\` now with your complete structured result.`,
          { runDir, worktreePath: workdirPath, planHash: lockedPlanHash },
        );
        assistantText = retry.assistantText ?? assistantText;
      }

      // If coder left uncommitted edits in the worktree, commit them cleanly on the worktree branch
      // so reviewer sees the full diff and verifier observes a clean tree.
      if (input.role === "coder" && allocatedWorktree) {
        const autoCommit = await commitWorktreeChangesIfDirty(
          allocatedWorktree.path,
          `tailagent(${run.id}): ${run.title}`,
        );
        if (autoCommit) {
          const delivery = this.sessionSubmissions.get(sessionId)?.delivery;
          if (delivery && !delivery.commits.includes(autoCommit)) {
            delivery.commits.push(autoCommit);
          }
        }
        // Snapshot diff artifact for deterministic review & audit trail.
        const diffText = await getWorktreeDiff(
          allocatedWorktree.path,
          allocatedWorktree.baseCommit,
        ).catch(() => "");
        const diffPath = path.join(runDir, "artifacts", `diff-${Date.now()}.patch`);
        await writeFile(diffPath, diffText, "utf8");
        await this.recordArtifact(ws, {
          runId: run.id,
          sessionId,
          kind: "diff",
          filePath: diffPath,
          content: diffText,
          summary: `Diff for ${run.id}`,
        });
      }

      // INV-4 / B6 Verifier zero-mutation enforcement (HEAD + status + staged/unstaged diffs).
      if (input.role === "verifier" && preVerifySnapshot !== null) {
        const postVerifySnapshot = await snapshotGitTreeState(workdirPath).catch(() => null);
        const diffs: string[] = [];
        if (!postVerifySnapshot) {
          diffs.push("git tree state unreadable after verification");
        } else {
          if (postVerifySnapshot.head !== preVerifySnapshot.head) {
            diffs.push(`HEAD changed: ${preVerifySnapshot.head} -> ${postVerifySnapshot.head}`);
          }
          if (postVerifySnapshot.statusPorcelain !== preVerifySnapshot.statusPorcelain) {
            diffs.push(
              `status changed: before="${preVerifySnapshot.statusPorcelain}", after="${postVerifySnapshot.statusPorcelain}"`,
            );
          }
          if (postVerifySnapshot.stagedDiffSha256 !== preVerifySnapshot.stagedDiffSha256) {
            diffs.push("staged diff changed");
          }
          if (postVerifySnapshot.unstagedDiffSha256 !== preVerifySnapshot.unstagedDiffSha256) {
            diffs.push("unstaged diff changed");
          }
        }
        if (diffs.length > 0) {
          const mutatedVerdict: VerifyVerdict = {
            verdict: "fail",
            checks: [
              ...(this.sessionSubmissions.get(sessionId)?.verify?.checks ?? []),
              {
                criterion: "Verifier must not mutate repository state or HEAD (INV-4)",
                command: "git rev-parse HEAD && git status --porcelain && git diff",
                exitCode: 1,
                evidenceSummary: `Repository mutated during verification: ${diffs.join("; ")}`,
                passed: false,
              },
            ],
          };
          this.sessionSubmissions.get(sessionId)!.verify = mutatedVerdict;
          const verifyPath = path.join(runDir, "verify.json");
          const raw = JSON.stringify(mutatedVerdict, null, 2);
          await writeFile(verifyPath, raw, "utf8");
          await this.recordArtifact(ws, {
            runId: run.id,
            sessionId,
            kind: "verify",
            filePath: verifyPath,
            content: raw,
            summary: "FAILED: verifier mutated repository state (INV-4)",
          });
        }
      }

      const submission = this.sessionSubmissions.get(sessionId) ?? {};

      // One-shot brains close cleanly after delivery (SPEC §4.2).
      if (
        input.role === "planner" ||
        input.role === "researcher" ||
        input.role === "reviewer" ||
        input.role === "verifier"
      ) {
        ws.db.updateSessionStates(sessionId, { semanticState: "archived" });
        await this.processPool.hibernate(sessionId, { force: true }).catch(() => {});
      }

      const finalSession = ws.db.getSession(sessionId) ?? session;
      return {
        session: finalSession,
        assistantText,
        ...submission,
        ...(allocatedWorktree ? { worktree: allocatedWorktree } : {}),
      };
    } finally {
      this.sessionSubmissions.delete(sessionId);
    }
  }

  /**
   * Resumes an existing session (e.g. `coder` addressing review findings).
   * Strictly rejects `reviewer` or `verifier` (INV-5).
   */
  async resumeSession(sessionId: string, prompt: string): Promise<{ assistantText: string | null }> {
    const found = this.workspaceManager.findSessionOwner(sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    if (found.session.role === "reviewer" || found.session.role === "verifier") {
      const err = new Error(
        `INV-5 violation: cannot resume blind ${found.session.role} session ${sessionId}; spawn a fresh session instead`,
      );
      (err as Error & { code?: string }).code = "BLIND_SESSION_REUSE_FORBIDDEN";
      throw err;
    }
    const res = await this.processPool.prompt(sessionId, prompt);
    return { assistantText: res.assistantText };
  }

  async requestPlanConfirm(planId: string, summary?: string): Promise<PlanRecord> {
    const ws = this.workspaceManager.findPlanOwner(planId);
    if (!ws) throw new Error(`Plan not found: ${planId}`);
    const plan = ws.db.getPlan(planId)!;
    const updated: PlanRecord = {
      ...plan,
      status: "awaiting_confirm",
    };
    ws.db.upsertPlan(updated);

    const run = ws.db.patchRun(plan.runId, {
      activePlanId: plan.id,
      activePlanHash: plan.planHash,
      status: "awaiting_plan_confirm",
    });
    if (run) {
      this.emitRunUpdated(ws, run);

      if (run.chatRoomId) {
        await this.roomBus.postMessage({
          roomId: run.chatRoomId,
          senderKind: "system",
          senderId: "kernel",
          messageType: "artifact_ref",
          mentions: [],
          body: summary ?? `Plan ready for approval: ${plan.plan.goal} (planId=${plan.id}, hash=${plan.planHash.slice(0, 12)})`,
          structuredPayload: {
            kind: "plan_confirm_card",
            planId: plan.id,
            runId: plan.runId,
            planHash: plan.planHash,
            goal: plan.plan.goal,
            steps: plan.plan.steps,
            acceptanceCriteria: plan.plan.acceptanceCriteria,
          },
          hopCount: 6, // Informational card for human; do not echo back into chat loop.
        });
      }
    }

    this.eventBus.emit({
      type: "plan_awaiting_confirm",
      plan: updated,
      workspaceSlug: ws.workdir.slug,
      timestamp: Date.now(),
    });
    return updated;
  }

  async confirmPlan(planId: string, input: ConfirmPlanInput): Promise<PlanRecord> {
    const ws = this.workspaceManager.findPlanOwner(planId);
    if (!ws) throw new Error(`Plan not found: ${planId}`);
    const plan = ws.db.getPlan(planId)!;

    if (input.expectedPlanHash !== undefined && input.expectedPlanHash !== plan.planHash) {
      const err = new Error(
        `plan_hash mismatch for plan ${planId}: expected ${plan.planHash}, got ${input.expectedPlanHash}`,
      );
      (err as Error & { code?: string }).code = "PLAN_HASH_MISMATCH";
      throw err;
    }

    const now = Date.now();
    const actor = input.actor ?? "human";
    let updated: PlanRecord;
    if (input.decision === "approve") {
      updated = {
        ...plan,
        status: "approved",
        approvedBy: actor,
        approvedAt: now,
        revisionNote: input.note ?? null,
      };
    } else if (input.decision === "revise") {
      updated = {
        ...plan,
        status: "superseded",
        revisionNote: input.note ?? "Revision requested",
      };
    } else {
      updated = {
        ...plan,
        status: "rejected",
        revisionNote: input.note ?? "Rejected by human",
      };
    }
    ws.db.upsertPlan(updated);

    ws.db.insertHumanIntervention({
      id: `hi_${randomUUID().slice(0, 12)}`,
      sessionId: plan.plannerSessionId,
      kind: "plan_confirm",
      payload: { planId: plan.id, planHash: plan.planHash, note: input.note ?? null },
      decision: { decision: input.decision },
      actor,
      createdAt: now,
      resolvedAt: now,
      consumedByDirectorAt: null,
    });

    this.eventBus.emit({
      type: "plan_confirmed",
      plan: updated,
      workspaceSlug: ws.workdir.slug,
      decision: input.decision,
      timestamp: now,
    });

    if (input.wakeDirector !== false) {
      const reportDirectorErr = (err: unknown) => {
        if (ws.db.isClosed()) return;
        const run = ws.db.getRun(updated.runId);
        if (run?.chatRoomId) {
          void this.roomBus
            .postMessage({
              roomId: run.chatRoomId,
              senderKind: "system",
              senderId: "kernel",
              messageType: "verdict",
              mentions: [],
              body: `Director error on ${run.id}: ${err instanceof Error ? err.message : String(err)}`,
              hopCount: 6,
            })
            .catch(() => {});
        }
      };

      if (input.decision === "approve") {
        const msg = [
          `Human APPROVED plan ${updated.id} (runId=${updated.runId}, locked plan_hash=${updated.planHash}).`,
          "Proceed with the deterministic delivery pipeline:",
          `1) Call spawn_session(runId="${updated.runId}", role="coder", planId="${updated.id}", planHash="${updated.planHash}", prompt=...) with the exact plan steps & acceptance criteria.`,
          `2) After coder delivers, call spawn_session(runId="${updated.runId}", role="reviewer", planId="${updated.id}", prompt=...) in a fresh blind session.`,
          `3) Call spawn_session(runId="${updated.runId}", role="verifier", planId="${updated.id}", prompt=...) in a fresh session to run real checks.`,
          `4) If both reviewer and verifier pass, call merge_and_archive(runId="${updated.runId}", summary=...).`,
        ].join("\n");
        this.wakeDirector(ws, msg).catch(reportDirectorErr);
      } else if (input.decision === "revise") {
        const msg = [
          `Human requested REVISION on plan ${updated.id} (runId=${updated.runId}).`,
          `Revision note: ${input.note ?? "(none)"}`,
          "Spawn a planner to update the plan and call request_plan_confirm again.",
        ].join("\n");
        this.wakeDirector(ws, msg).catch(reportDirectorErr);
      }
    }

    return updated;
  }

  /**
   * Deterministic merge, archival, lock release, worktree cleanup, and concise summary to chat.
   */
  async mergeAndArchive(params: {
    runId: string;
    summary: string;
    decisions?: string[];
  }): Promise<{
    archiveEntry: ArchiveEntryRecord;
    mergeCommit: string | null;
    patchId: string | null;
  }> {
    const ws = this.workspaceManager.findRunOwner(params.runId);
    if (!ws) throw new Error(`Run not found: ${params.runId}`);
    const run = ws.db.getRun(params.runId)!;

    // Enforce mandatory isolated fresh-session reviewer + verifier pass gate.
    const reviewArtifact = ws.db.listArtifacts({ runId: run.id, kind: "review" }).at(-1);
    const verifyArtifact = ws.db.listArtifacts({ runId: run.id, kind: "verify" }).at(-1);
    if (!reviewArtifact) {
      throw new Error(`Cannot merge run ${run.id}: missing blind reviewer verdict`);
    }
    if (!verifyArtifact) {
      throw new Error(`Cannot merge run ${run.id}: missing independent verifier verdict`);
    }

    const forbiddenAuthors = new Set<string>();
    if (run.coderSessionId) forbiddenAuthors.add(run.coderSessionId);
    for (const p of ws.db.listPlans({ runId: run.id })) {
      forbiddenAuthors.add(p.plannerSessionId);
    }
    if (forbiddenAuthors.has(reviewArtifact.sessionId)) {
      throw new Error("INV-5 violation: review verdict came from author/planner session");
    }
    if (forbiddenAuthors.has(verifyArtifact.sessionId)) {
      throw new Error("INV-5 violation: verify verdict came from author/planner session");
    }

    const reviewJson = JSON.parse(await readFile(reviewArtifact.filePath, "utf8")) as ReviewVerdict;
    const verifyJson = JSON.parse(await readFile(verifyArtifact.filePath, "utf8")) as VerifyVerdict;
    if (reviewJson.verdict !== "pass") {
      throw new Error(`Cannot merge run ${run.id}: reviewer verdict is "${reviewJson.verdict}"`);
    }
    if (verifyJson.verdict !== "pass") {
      throw new Error(`Cannot merge run ${run.id}: verifier verdict is "${verifyJson.verdict}"`);
    }

    let mergeCommit: string | null = null;
    let patchId: string | null = null;

    if (run.worktreeId) {
      const wt = ws.db.getWorktree(run.worktreeId);
      if (wt && ws.workdir.repoPath) {
        // Hibernate coder before removing worktree so no process holds cwd open.
        if (run.coderSessionId) {
          await this.processPool.hibernate(run.coderSessionId, { force: true }).catch(() => {});
          ws.db.updateSessionStates(run.coderSessionId, { semanticState: "archived" });
        }

        const targetBranch = ws.workdir.defaultBranch ?? "main";
        const merged = await mergeWorktreeBranch({
          repoPath: ws.workdir.repoPath,
          targetBranch,
          sourceBranch: wt.branch,
          commitMessage: `merge(${run.id}): ${run.title}`,
        });
        mergeCommit = merged.mergeCommit;
        patchId = merged.patchId;

        ws.db.releaseWorktreeWriterLock(wt.id, "merged");
        await removeGitWorktree({
          repoPath: ws.workdir.repoPath,
          worktreePath: wt.path,
          branch: wt.branch,
        });
        await writeProcLocksSnapshot(ws.workdir.layout, ws.db.listWorktrees());
      }
    }

    const artifactUris = ws.db.listArtifacts({ runId: run.id }).map((a) => a.uri);
    const archiveEntry: ArchiveEntryRecord = {
      id: `arch_${randomUUID().slice(0, 10)}`,
      workdirId: ws.workdir.id,
      runId: run.id,
      outcome: mergeCommit ? "merged" : "delivered",
      title: run.title,
      summary: params.summary,
      decisions: params.decisions ?? [],
      artifactUris,
      archivedAt: Date.now(),
    };
    ws.db.insertArchiveEntry(archiveEntry);

    const mergedRun = ws.db.patchRun(run.id, {
      status: mergeCommit ? "merged" : "delivered",
    });
    if (mergedRun) this.emitRunUpdated(ws, mergedRun);

    // Post concise 1-line summary pointer back to workspace's human chat room (L2 compact pointer).
    if (run.chatRoomId) {
      await this.roomBus.postMessage({
        roomId: run.chatRoomId,
        senderKind: "system",
        senderId: ws.workdir.directorSessionId ?? "director",
        messageType: "verdict",
        mentions: [],
        body: `Run ${run.id} ${archiveEntry.outcome}: ${params.summary}${mergeCommit ? ` (commit ${mergeCommit.slice(0, 8)})` : ""}`,
        structuredPayload: {
          kind: "delivery_summary",
          runId: run.id,
          archiveId: archiveEntry.id,
          outcome: archiveEntry.outcome,
          mergeCommit,
          patchId,
          manifestUri: `tailagent://run/${run.id}/manifest`,
        },
        hopCount: 6,
      });
    }

    return { archiveEntry, mergeCommit, patchId };
  }

  getRunManifest(runId: string): RunManifest | null {
    const ws = this.workspaceManager.findRunOwner(runId);
    if (!ws) return null;
    const run = ws.db.getRun(runId)!;
    return {
      run,
      workspaceSlug: ws.workdir.slug,
      plan: run.activePlanId
        ? ws.db.getPlan(run.activePlanId)
        : ws.db.listPlans({ runId })[0] ?? null,
      worktree: run.worktreeId ? ws.db.getWorktree(run.worktreeId) : null,
      sessions: ws.db.listSessions({ runId }),
      artifacts: ws.db.listArtifacts({ runId }),
    };
  }

  async allocateWorktreeForRun(
    ws: MountedWorkspace,
    run: RunRecord,
    writerSessionId: string,
  ): Promise<WorktreeRecord> {
    if (!ws.workdir.repoPath) {
      throw new Error(`Workspace ${ws.workdir.slug} has no git repository for worktree allocation`);
    }

    // If run already has a worktree, acquire lock on it (rejects if another writer holds it).
    if (run.worktreeId) {
      const existing = ws.db.getWorktree(run.worktreeId);
      if (existing && existing.status === "active") {
        ws.db.acquireWorktreeWriterLock(existing.id, writerSessionId);
        await writeProcLocksSnapshot(ws.workdir.layout, ws.db.listWorktrees());
        return ws.db.getWorktree(existing.id)!;
      }
    }

    const baseCommit = await getHeadCommit(ws.workdir.repoPath);
    const wtId = `wt_${run.id}`;
    const wtPath = path.join(ws.workdir.layout.worktreesDir, wtId);
    const branch = `tailagent/${run.id}`;

    const record: WorktreeRecord = {
      id: wtId,
      workdirId: ws.workdir.id,
      runId: run.id,
      path: wtPath,
      branch,
      baseCommit,
      activeWriterSessionId: writerSessionId,
      status: "active",
      createdAt: Date.now(),
    };
    ws.db.insertWorktree(record);

    try {
      await createGitWorktree({
        repoPath: ws.workdir.repoPath,
        worktreePath: wtPath,
        branch,
        baseCommit,
      });
    } catch (err) {
      ws.db.releaseWorktreeWriterLock(wtId, "deleted");
      throw err;
    }

    await writeProcLocksSnapshot(ws.workdir.layout, ws.db.listWorktrees());
    return record;
  }

  private async dispatchHostTool(
    ctx: HostToolExecutionContext,
  ): Promise<{ text: string; isError?: boolean; details?: Record<string, unknown> }> {
    const { session, workspace, toolName, arguments: args } = ctx;

    // --- Chat tools ---
    if (toolName === "submit_intent") {
      const title = String(args.title ?? "").trim();
      const intent = String(args.intent ?? "").trim();
      if (!title || !intent) {
        return { text: "submit_intent requires non-empty title and intent", isError: true };
      }
      const { run } = await this.submitIntent({
        workspaceSlug: workspace.workdir.slug,
        title,
        intent,
        chatRoomId: typeof args.roomId === "string" ? args.roomId : undefined,
        awaitDirector: false,
      });
      return {
        text: JSON.stringify({
          status: "dispatched_to_director",
          runId: run.id,
          workspaceSlug: workspace.workdir.slug,
          manifestUri: `tailagent://run/${run.id}/manifest`,
        }),
      };
    }

    if (toolName === "room_post") {
      const roomId = String(args.roomId ?? "");
      const body = String(args.body ?? "");
      const mentions = Array.isArray(args.mentions)
        ? args.mentions.filter((m): m is string => typeof m === "string")
        : [];
      // B10: Enforce participant membership, block chat from brain_to_brain rooms,
      // and propagate current turn's hopCount so max_hops cannot be reset via room_post.
      const foundRoom = this.roomBus.getRoom(roomId);
      if (!foundRoom) {
        return { text: `Room not found: ${roomId}`, isError: true };
      }
      if (foundRoom.room.kind === "brain_to_brain" && session.role === "chat") {
        return {
          text: `INV-7 violation: chat session "${session.id}" cannot post to brain_to_brain room "${roomId}"`,
          isError: true,
        };
      }
      const isParticipant = foundRoom.room.participants.some(
        (p) => p.kind === "session" && p.id === session.id,
      );
      if (!isParticipant) {
        return {
          text: `INV-7 violation: session "${session.id}" is not an active participant of room "${roomId}"`,
          isError: true,
        };
      }
      const res = await this.roomBus.postMessage({
        roomId,
        senderKind: "session",
        senderId: session.id,
        messageType: "chat",
        mentions,
        body,
        hopCount: ctx.activeHopCount ?? 0,
      });
      return {
        text: JSON.stringify({
          messageId: res.envelope.id,
          seq: res.envelope.seq,
          wokenSessionIds: res.wokenSessionIds,
          blockedByMaxHops: res.blockedByMaxHops,
        }),
      };
    }

    if (toolName === "list_workspaces") {
      const list = this.workspaceManager.listWorkspaces().map((w) => ({
        slug: w.workdir.slug,
        name: w.workdir.name,
        kind: w.workdir.kind,
        defaultBranch: w.workdir.defaultBranch,
        chatSessionId: w.workdir.chatSessionId,
      }));
      return { text: JSON.stringify({ workspaces: list }) };
    }

    // --- Director tools ---
    if (toolName === "spawn_session") {
      const runId = String(args.runId ?? "");
      const role = args.role as SpawnSessionInput["role"];
      const prompt = String(args.prompt ?? "");
      const res = await this.spawnRoleSession({
        workspaceSlug: workspace.workdir.slug,
        runId,
        role,
        title: typeof args.title === "string" ? args.title : undefined,
        prompt,
        parentSessionId: session.id,
        planId: typeof args.planId === "string" ? args.planId : undefined,
        planHash: typeof args.planHash === "string" ? args.planHash : undefined,
      });
      return {
        text: JSON.stringify({
          sessionId: res.session.id,
          role: res.session.role,
          ...(res.plan ? { planId: res.plan.id, planHash: res.plan.planHash, plan: res.plan.plan } : {}),
          ...(res.delivery ? { delivery: res.delivery } : {}),
          ...(res.review ? { review: res.review } : {}),
          ...(res.verify ? { verify: res.verify } : {}),
          ...(res.research ? { research: res.research } : {}),
          ...(res.worktree ? { worktreeId: res.worktree.id, worktreePath: res.worktree.path } : {}),
          assistantSummary: res.assistantText?.slice(0, 500) ?? null,
        }),
      };
    }

    if (toolName === "resume_session") {
      const targetId = String(args.sessionId ?? "");
      const prompt = String(args.prompt ?? "");
      const res = await this.resumeSession(targetId, prompt);
      return { text: JSON.stringify({ sessionId: targetId, assistantText: res.assistantText }) };
    }

    if (toolName === "steer_session") {
      const targetId = String(args.sessionId ?? "");
      const message = String(args.message ?? "");
      const res = await this.processPool.steer(targetId, message, `session:${session.id}`);
      return { text: JSON.stringify(res) };
    }

    if (toolName === "open_brain_room") {
      const name = String(args.name ?? "Brain Collaboration");
      const targetSessionIds = Array.isArray(args.targetSessionIds)
        ? args.targetSessionIds.filter((s): s is string => typeof s === "string")
        : [];
      const initialMessage = String(args.initialMessage ?? "");
      const participants = [
        { kind: "session" as const, id: session.id, workdirSlug: workspace.workdir.slug, role: session.role },
        ...targetSessionIds.map((id) => {
          const found = this.workspaceManager.findSessionOwner(id);
          return {
            kind: "session" as const,
            id,
            ...(found ? { workdirSlug: found.workspace.workdir.slug, role: found.session.role } : {}),
          };
        }),
      ];
      const room = this.roomBus.createRoom({
        name,
        kind: "brain_to_brain",
        ownerWorkspaceSlug: "home",
        participants,
      });
      const posted = await this.roomBus.postMessage({
        roomId: room.id,
        senderKind: "session",
        senderId: session.id,
        messageType: "request",
        mentions: targetSessionIds,
        body: initialMessage,
        awaitWakeups: false,
      });
      return {
        text: JSON.stringify({
          roomId: room.id,
          messageId: posted.envelope.id,
          wokenSessionIds: posted.wokenSessionIds,
        }),
      };
    }

    if (toolName === "request_plan_confirm") {
      const planId = String(args.planId ?? "");
      const summary = typeof args.summary === "string" ? args.summary : undefined;
      const plan = await this.requestPlanConfirm(planId, summary);
      return {
        text: JSON.stringify({
          planId: plan.id,
          planHash: plan.planHash,
          status: plan.status,
        }),
      };
    }

    if (toolName === "merge_and_archive") {
      const runId = String(args.runId ?? "");
      const summary = String(args.summary ?? "");
      const decisions = Array.isArray(args.decisions)
        ? args.decisions.filter((d): d is string => typeof d === "string")
        : [];
      const res = await this.mergeAndArchive({ runId, summary, decisions });
      return { text: JSON.stringify(res) };
    }

    if (toolName === "record_caselaw") {
      const res = workspace.db.recordCaseLawHit({
        id: String(args.caseId ?? `cl_${randomUUID().slice(0, 8)}`),
        workdirId: workspace.workdir.id,
        runId: String(args.runId ?? "manual"),
        patternTitle: String(args.patternTitle ?? ""),
        symptom: String(args.symptom ?? ""),
        ruleMd: String(args.ruleMd ?? ""),
      });
      return { text: JSON.stringify(res) };
    }

    // --- Role submission tools ---
    if (toolName === "submit_plan") {
      if (!session.runId) return { text: "submit_plan requires an active runId", isError: true };
      const { plan, specMd, planHash } = validatePlanPayload(args);
      const runDir = path.join(workspace.workdir.layout.runsDir, session.runId);
      await mkdir(runDir, { recursive: true });
      const planPath = path.join(runDir, "plan.json");
      const rawJson = JSON.stringify({ ...plan, planHash }, null, 2);
      await writeFile(planPath, rawJson, "utf8");

      const planRec: PlanRecord = {
        id: `plan_${randomUUID().slice(0, 10)}`,
        runId: session.runId,
        workdirId: workspace.workdir.id,
        plannerSessionId: session.id,
        specMd,
        plan,
        planHash,
        status: "draft",
        approvedBy: null,
        approvedAt: null,
        revisionNote: null,
        createdAt: Date.now(),
      };
      workspace.db.upsertPlan(planRec);

      workspace.db.patchRun(session.runId, {
        activePlanId: planRec.id,
        activePlanHash: planRec.planHash,
      });

      const art = await this.recordArtifact(workspace, {
        runId: session.runId,
        sessionId: session.id,
        kind: "plan",
        filePath: planPath,
        content: rawJson,
        summary: `Plan: ${plan.goal}`,
      });
      this.ensureSubmissionSlot(session.id).plan = planRec;
      return {
        text: JSON.stringify({
          status: "accepted",
          planId: planRec.id,
          planHash: planRec.planHash,
          artifactUri: art.uri,
        }),
      };
    }

    if (toolName === "write_research_artifact") {
      if (session.role !== "researcher" || !session.runId) {
        return {
          text: "write_research_artifact is restricted to researcher sessions with an active runId",
          isError: true,
        };
      }
      const filename = typeof args.filename === "string" ? args.filename.trim() : "";
      const content = typeof args.content === "string" ? args.content : "";
      if (!filename || path.isAbsolute(filename)) {
        return {
          text: "write_research_artifact requires a non-empty relative filename",
          isError: true,
        };
      }
      const artDir = path.join(workspace.workdir.layout.runsDir, session.runId, "artifacts");
      await mkdir(artDir, { recursive: true });
      const { realBase, resolvedTarget } = await resolveConfinedTargetPath(
        artDir,
        filename,
        "research artifact",
      );
      if (resolvedTarget === realBase) {
        return { text: "Invalid research artifact filename", isError: true };
      }
      await mkdir(path.dirname(resolvedTarget), { recursive: true });
      await writeFile(resolvedTarget, content, "utf8");
      return {
        text: JSON.stringify({
          status: "written",
          filePath: resolvedTarget,
          bytes: Buffer.byteLength(content, "utf8"),
        }),
      };
    }

    if (toolName === "submit_research") {
      if (!session.runId) return { text: "submit_research requires an active runId", isError: true };
      const summary = String(args.summary ?? "").trim();
      const reportMd = String(args.reportMd ?? "").trim();
      if (!summary || !reportMd) {
        return { text: "submit_research requires non-empty summary and reportMd", isError: true };
      }
      const runDir = path.join(workspace.workdir.layout.runsDir, session.runId);
      const artDir = path.join(runDir, "artifacts");
      await mkdir(artDir, { recursive: true });
      const reportPath = path.join(artDir, "research.md");
      const sourcesPath = path.join(artDir, "sources.json");
      await writeFile(reportPath, reportMd, "utf8");
      await writeFile(
        sourcesPath,
        JSON.stringify(Array.isArray(args.sources) ? args.sources : [], null, 2),
        "utf8",
      );
      const art = await this.recordArtifact(workspace, {
        runId: session.runId,
        sessionId: session.id,
        kind: "research",
        filePath: reportPath,
        content: reportMd,
        summary,
      });
      this.ensureSubmissionSlot(session.id).research = { summary, artifactUri: art.uri };
      return { text: JSON.stringify({ status: "accepted", artifactUri: art.uri }) };
    }

    if (toolName === "submit_review") {
      if (!session.runId) return { text: "submit_review requires an active runId", isError: true };
      const review = validateReviewPayload(args);
      const runDir = path.join(workspace.workdir.layout.runsDir, session.runId);
      await mkdir(runDir, { recursive: true });
      const reviewPath = path.join(runDir, "review.json");
      const rawJson = JSON.stringify(review, null, 2);
      await writeFile(reviewPath, rawJson, "utf8");
      const art = await this.recordArtifact(workspace, {
        runId: session.runId,
        sessionId: session.id,
        kind: "review",
        filePath: reviewPath,
        content: rawJson,
        summary: `Review verdict: ${review.verdict}`,
      });
      this.ensureSubmissionSlot(session.id).review = review;
      return { text: JSON.stringify({ status: "accepted", verdict: review.verdict, artifactUri: art.uri }) };
    }

    if (toolName === "submit_verify") {
      if (!session.runId) return { text: "submit_verify requires an active runId", isError: true };
      const verify = validateVerifyPayload(args);
      const runDir = path.join(workspace.workdir.layout.runsDir, session.runId);
      await mkdir(runDir, { recursive: true });
      const verifyPath = path.join(runDir, "verify.json");
      const rawJson = JSON.stringify(verify, null, 2);
      await writeFile(verifyPath, rawJson, "utf8");
      const art = await this.recordArtifact(workspace, {
        runId: session.runId,
        sessionId: session.id,
        kind: "verify",
        filePath: verifyPath,
        content: rawJson,
        summary: `Verify verdict: ${verify.verdict} (${verify.checks.length} checks)`,
      });
      this.ensureSubmissionSlot(session.id).verify = verify;
      return { text: JSON.stringify({ status: "accepted", verdict: verify.verdict, artifactUri: art.uri }) };
    }

    if (toolName === "submit_delivery") {
      if (!session.runId) return { text: "submit_delivery requires an active runId", isError: true };
      const delivery = validateDeliveryPayload(args);
      const runDir = path.join(workspace.workdir.layout.runsDir, session.runId);
      await mkdir(runDir, { recursive: true });
      const deliveryPath = path.join(runDir, "delivery.json");
      const rawJson = JSON.stringify(delivery, null, 2);
      await writeFile(deliveryPath, rawJson, "utf8");
      const art = await this.recordArtifact(workspace, {
        runId: session.runId,
        sessionId: session.id,
        kind: "delivery",
        filePath: deliveryPath,
        content: rawJson,
        summary: delivery.summary,
      });
      this.ensureSubmissionSlot(session.id).delivery = delivery;
      return { text: JSON.stringify({ status: "accepted", artifactUri: art.uri }) };
    }

    return { text: `Unknown host tool: ${toolName}`, isError: true };
  }

  private ensureSubmissionSlot(sessionId: string) {
    let slot = this.sessionSubmissions.get(sessionId);
    if (!slot) {
      slot = {};
      this.sessionSubmissions.set(sessionId, slot);
    }
    return slot;
  }

  private async recordArtifact(
    ws: MountedWorkspace,
    input: {
      runId: string;
      sessionId: string;
      kind: ArtifactKind;
      filePath: string;
      content: string;
      summary: string;
    },
  ): Promise<ArtifactRecord> {
    const id = `art_${randomUUID().slice(0, 10)}`;
    const art: ArtifactRecord = {
      id,
      runId: input.runId,
      sessionId: input.sessionId,
      kind: input.kind,
      uri: `tailagent://artifact/${id}`,
      filePath: input.filePath,
      digestSha256: sha256Hex(input.content),
      summary: input.summary,
      createdAt: Date.now(),
    };
    ws.db.insertArtifact(art);
    return art;
  }

  private requireWorkspace(slug: string): MountedWorkspace {
    const ws = this.workspaceManager.getWorkspaceBySlug(slug);
    if (!ws) throw new Error(`Workspace not found: ${slug}`);
    return ws;
  }

  private emitRunUpdated(ws: MountedWorkspace, run: RunRecord): void {
    this.eventBus.emit({
      type: "run_updated",
      run,
      workspaceSlug: ws.workdir.slug,
      timestamp: Date.now(),
    });
  }
}

export type RoleSessionRole = Extract<
  AgentRole,
  "planner" | "researcher" | "coder" | "reviewer" | "verifier"
>;
