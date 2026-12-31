import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ActivityLedger } from "../activity/activity-ledger.ts";
import {
  renderKetchupVideo,
  type KetchupSlideInput,
} from "../media/ketchup-renderer.ts";
import { roleToLayer } from "../db/workspace-db.ts";
import type { KernelEventBus } from "../events/event-bus.ts";
import {
  sha256Hex,
  validateDeliveryPayload,
  validateMediaPayload,
  validatePlanPayload,
  validateReviewPayload,
  validateVerifyPayload,
} from "../omp-pool/host-tools.ts";
import type {
  HostToolExecutionContext,
  OmpRpcProcessPool,
} from "../omp-pool/process-pool.ts";
import type { PlaybookRegistry } from "../playbooks/playbook-registry.ts";
import type { RoomBus } from "../rooms/room-bus.ts";
import type {
  AgentRole,
  ArchiveEntryRecord,
  ArtifactKind,
  ArtifactRecord,
  AutonomyPolicy,
  DecisionKind,
  DeliveryReport,
  MediaDeliveryReport,
  ParkedDecisionResult,
  PlanRecord,
  ReviewVerdict,
  RoomKind,
  RoomMessageType,
  RoomParticipant,
  RunManifest,
  RunRecord,
  SessionRecord,
  VerifyVerdict,
  WorktreeRecord,
} from "../types.ts";
import type { AutonomyPolicyGate } from "./autonomy-gate.ts";
import {
  writeProcLocksSnapshot,
  writeProcSessionSnapshot,
} from "../workspace/proc-writer.ts";
import {
  assertPathContainedInDir,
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

const VALID_DECISION_KINDS: Record<DecisionKind, true> = {
  plan_confirm: true,
  merge_to_main: true,
  git_push: true,
  deploy: true,
  delete_data: true,
  external_action: true,
  retry_exhausted: true,
  product_choice: true,
};

const APPROVING_MERGE_OPTIONS: Record<string, true> = {
  "Approve merge": true,
  Approve: true,
};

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
  role: "planner" | "researcher" | "coder" | "reviewer" | "verifier" | "writer" | "media";
  title?: string;
  prompt: string;
  parentSessionId?: string;
  planId?: string;
  planHash?: string;
  /** Explicitly disallowed for reviewer/verifier (INV-5 test surface). */
  reuseSessionId?: string;
}

export type MergeAndArchiveResult =
  | {
      parked?: false;
      archiveEntry: ArchiveEntryRecord;
      mergeCommit: string | null;
      patchId: string | null;
    }
  | ParkedDecisionResult;

export type ResumeSessionResult =
  | {
      parked?: false;
      assistantText: string | null;
    }
  | ParkedDecisionResult;

export class PyramidOrchestrator {
  private readonly workspaceManager: WorkspaceManager;
  private readonly processPool: OmpRpcProcessPool;
  private readonly roomBus: RoomBus;
  private readonly eventBus: KernelEventBus;
  private readonly playbookRegistry: PlaybookRegistry;
  private readonly autonomyGate: AutonomyPolicyGate;
  private readonly activityLedger: ActivityLedger;

  // Per-session capture of validated structured submission from host tools during a turn.
  private readonly sessionSubmissions = new Map<
    string,
    {
      plan?: PlanRecord;
      delivery?: DeliveryReport;
      media?: MediaDeliveryReport;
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
    playbookRegistry: PlaybookRegistry;
    autonomyGate: AutonomyPolicyGate;
    activityLedger: ActivityLedger;
  }) {
    this.workspaceManager = deps.workspaceManager;
    this.processPool = deps.processPool;
    this.roomBus = deps.roomBus;
    this.eventBus = deps.eventBus;
    this.playbookRegistry = deps.playbookRegistry;
    this.autonomyGate = deps.autonomyGate;
    this.activityLedger = deps.activityLedger;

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
    playbookId?: string;
    autonomyPolicy?: AutonomyPolicy;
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

    let resolvedPolicy: AutonomyPolicy | null = params.autonomyPolicy ?? null;
    if (params.playbookId && !resolvedPolicy) {
      const loaded = await this.playbookRegistry.loadPlaybook(
        params.playbookId,
        ws.workdir.slug,
      );
      resolvedPolicy = loaded.effectiveAutonomyPolicy;
    }

    const chatRoomId = params.chatRoomId ?? `room_direct_${ws.workdir.slug}`;
    const run: RunRecord = {
      id: runId,
      workdirId: ws.workdir.id,
      title: params.title,
      intent: params.intent,
      status: "open",
      chatRoomId,
      playbookId: params.playbookId ?? null,
      autonomyPolicy: resolvedPolicy,
      fixRounds: 0,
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
   * Creates a new Run directly inside `workspaceSlug` (without recursively waking `director`)
   * and optionally attaches a Playbook + its merged `effectiveAutonomyPolicy`.
   * Used by `director`'s `start_run` host tool (e.g. Trigger-woken `overnight-autopilot`).
   */
  async createDirectorRun(params: {
    workspaceSlug: string;
    title: string;
    intent: string;
    roomId?: string;
    playbookId?: string;
    creatorSessionId: string;
  }): Promise<{ run: RunRecord; effectiveAutonomyPolicy: AutonomyPolicy | null }> {
    const ws = this.requireWorkspace(params.workspaceSlug);
    const now = Date.now();
    const runId = `run_${randomUUID().slice(0, 10)}`;
    const runDir = path.join(ws.workdir.layout.runsDir, runId);
    await mkdir(path.join(runDir, "artifacts"), { recursive: true });
    await mkdir(path.join(runDir, "sessions"), { recursive: true });

    const intentPath = path.join(runDir, "intent.md");
    const intentMd = `# ${params.title}\n\n${params.intent}\n`;
    await writeFile(intentPath, intentMd, "utf8");

    let resolvedPolicy: AutonomyPolicy | null = null;
    let resolvedPlaybookId: string | null = null;
    if (params.playbookId) {
      const loaded = await this.playbookRegistry.loadPlaybook(
        params.playbookId,
        ws.workdir.slug,
      );
      resolvedPolicy = loaded.effectiveAutonomyPolicy;
      resolvedPlaybookId = loaded.playbook.id;
    }

    const run: RunRecord = {
      id: runId,
      workdirId: ws.workdir.id,
      title: params.title,
      intent: params.intent,
      status: "open",
      chatRoomId: params.roomId ?? `room_direct_${ws.workdir.slug}`,
      playbookId: resolvedPlaybookId,
      autonomyPolicy: resolvedPolicy,
      fixRounds: 0,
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
      sessionId: params.creatorSessionId,
      kind: "intent",
      filePath: intentPath,
      content: intentMd,
      summary: params.title,
    });
    this.emitRunUpdated(ws, run);
    return { run, effectiveAutonomyPolicy: resolvedPolicy };
  }

  /**
   * Attaches a Playbook and its merged `effectiveAutonomyPolicy` onto an existing Run
   * (persisted in SQLite so daemon restarts preserve policy gates).
   */
  async attachPlaybookToRun(
    runId: string,
    playbookId: string,
  ): Promise<{ run: RunRecord; effectiveAutonomyPolicy: AutonomyPolicy }> {
    const ws = this.workspaceManager.findRunOwner(runId);
    if (!ws) throw new Error(`Run not found: ${runId}`);
    const loaded = await this.playbookRegistry.loadPlaybook(playbookId, ws.workdir.slug);
    const patched = ws.db.patchRun(runId, {
      playbookId: loaded.playbook.id,
      autonomyPolicy: loaded.effectiveAutonomyPolicy,
    });
    if (!patched) throw new Error(`Failed to attach playbook to run ${runId}`);
    this.emitRunUpdated(ws, patched);
    return { run: patched, effectiveAutonomyPolicy: loaded.effectiveAutonomyPolicy };
  }

  /**
   * Enforces the Kernel Autonomy Policy Gate on any gated irreversible action
   * (`git_push`, `deploy`, `delete_data`, `external_action`, `merge_to_main`).
   */
  async enforceGatedAction(params: {
    runId: string;
    action: string;
    title: string;
    summary: string;
    pick?: string;
    evidence?: string[];
    risk?: string;
    options?: string[];
  }): Promise<{ allowed: true } | ParkedDecisionResult> {
    const ws = this.workspaceManager.findRunOwner(params.runId);
    if (!ws) throw new Error(`Run not found: ${params.runId}`);
    const run = ws.db.getRun(params.runId)!;
    const evaluation = this.autonomyGate.evaluateAction(run.autonomyPolicy, params.action);
    if (evaluation.allowed) {
      return { allowed: true };
    }
    return this.autonomyGate.parkDecision({
      workspace: ws,
      runId: run.id,
      roomId: run.chatRoomId,
      playbookId: run.playbookId ?? null,
      kind: evaluation.decisionKind,
      title: params.title,
      summary: params.summary,
      pick: params.pick,
      evidence: params.evidence,
      risk: params.risk ?? evaluation.reason,
      options: params.options ?? ["Approve", "Defer", "Reject"],
    });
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
    media?: MediaDeliveryReport;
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
    } else if (input.role === "media" || input.role === "writer") {
      const artSandboxDir = path.join(runDir, "artifacts");
      await mkdir(artSandboxDir, { recursive: true });
      workdirPath = artSandboxDir;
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
        (input.role === "media" && !sub?.media) ||
        (input.role === "reviewer" && !sub?.review) ||
        (input.role === "verifier" && !sub?.verify) ||
        (input.role === "researcher" && !sub?.research);

      if (missingSubmit) {
        const expectedTool =
          input.role === "planner"
            ? "submit_plan"
            : input.role === "coder"
              ? "submit_delivery"
              : input.role === "media"
                ? "submit_media"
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
   * Strictly rejects `reviewer` or `verifier` (INV-5) and enforces `max_fix_rounds`
   * when resuming a `coder` on a run with an AutonomyPolicy (parks `retry_exhausted`).
   */
  async resumeSession(sessionId: string, prompt: string): Promise<ResumeSessionResult> {
    const found = this.workspaceManager.findSessionOwner(sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    if (found.session.role === "reviewer" || found.session.role === "verifier") {
      const err = new Error(
        `INV-5 violation: cannot resume blind ${found.session.role} session ${sessionId}; spawn a fresh session instead`,
      );
      (err as Error & { code?: string }).code = "BLIND_SESSION_REUSE_FORBIDDEN";
      throw err;
    }

    if (found.session.role === "coder" && found.session.runId) {
      const run = found.workspace.db.getRun(found.session.runId);
      if (run?.autonomyPolicy) {
        const nextRound = (run.fixRounds ?? 0) + 1;
        const gate = this.autonomyGate.evaluateFixRound(run.autonomyPolicy, nextRound);
        if (gate.exceeded) {
          // B5: Dedupe open retry_exhausted decisions per run idempotently.
          const existingOpen = found.workspace.db
            .listDecisions({ status: "open", runId: run.id })
            .find((d) => d.kind === "retry_exhausted");
          if (existingOpen) {
            return {
              ok: true,
              parked: true,
              status: "parked_for_human",
              decisionId: existingOpen.id,
              decision: existingOpen,
            };
          }
          const artifacts = found.workspace.db.listArtifacts({ runId: run.id });
          return this.autonomyGate.parkDecision({
            workspace: found.workspace,
            runId: run.id,
            roomId: run.chatRoomId,
            playbookId: run.playbookId ?? null,
            kind: "retry_exhausted",
            title: `Retry limit reached on ${run.title}`,
            summary: `Coder fix loop exceeded max_fix_rounds (${gate.maxFixRounds}) for run ${run.id}. Parked for human review without stalling queue.`,
            pick: "Inspect findings and guide coder",
            evidence: artifacts.map((a) => `${a.kind}: ${a.uri}`),
            risk: `Automated fix attempts exhausted after ${gate.maxFixRounds} rounds`,
            options: ["Inspect findings and guide coder", "Reset fix counter and retry", "Abandon run"],
          });
        }
        const patched = found.workspace.db.patchRun(run.id, { fixRounds: nextRound });
        if (patched) this.emitRunUpdated(found.workspace, patched);
      }
    }

    const res = await this.processPool.prompt(sessionId, prompt);
    return { parked: false, assistantText: res.assistantText };
  }

  async requestPlanConfirm(planId: string, summary?: string): Promise<PlanRecord> {
    const ws = this.workspaceManager.findPlanOwner(planId);
    if (!ws) throw new Error(`Plan not found: ${planId}`);
    const plan = ws.db.getPlan(planId)!;
    const existingRun = ws.db.getRun(plan.runId);

    // Autonomy Policy Gate: auto-lock strictly reversible plans overnight when `auto_approve` permits.
    if (existingRun && this.autonomyGate.canAutoApprovePlan(existingRun.autonomyPolicy, plan)) {
      const now = Date.now();
      const autoApproved: PlanRecord = {
        ...plan,
        status: "approved",
        approvedBy: "autonomy_policy",
        approvedAt: now,
        revisionNote: summary ?? "Auto-approved by reversible autonomy_policy",
      };
      ws.db.upsertPlan(autoApproved);

      const patchedRun = ws.db.patchRun(plan.runId, {
        activePlanId: autoApproved.id,
        activePlanHash: autoApproved.planHash,
      });
      if (patchedRun) this.emitRunUpdated(ws, patchedRun);

      this.eventBus.emit({
        type: "plan_confirmed",
        plan: autoApproved,
        workspaceSlug: ws.workdir.slug,
        decision: "approve",
        timestamp: now,
      });
      return autoApproved;
    }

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
   * When the run's AutonomyPolicy lists `merge_to_main` under `must_pause`, hard-blocks the merge
   * and parks a `pending_decisions` entry without throwing so queued tasks continue cleanly.
   */
  async mergeAndArchive(params: {
    runId: string;
    summary: string;
    decisions?: string[];
  }): Promise<MergeAndArchiveResult> {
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

    // Kernel-Enforced Autonomy Policy Gate: hard-block irreversible merge_to_main unless explicitly approved by human decision (B5).
    const mergeGate = this.autonomyGate.evaluateAction(run.autonomyPolicy, "merge_to_main");
    if (!mergeGate.allowed) {
      const mergeDecisions = ws.db
        .listDecisions({ status: "all", runId: run.id })
        .filter((d) => d.kind === "merge_to_main");

      const approvedDecision = mergeDecisions.find(
        (d) =>
          d.status === "resolved" &&
          d.chosenOption !== null &&
          Boolean(APPROVING_MERGE_OPTIONS[d.chosenOption]),
      );

      if (!approvedDecision) {
        const existingOpen = mergeDecisions.find((d) => d.status === "open");
        if (existingOpen) {
          return {
            ok: true,
            parked: true,
            status: "parked_for_human",
            decisionId: existingOpen.id,
            decision: existingOpen,
          };
        }

        const wt = run.worktreeId ? ws.db.getWorktree(run.worktreeId) : null;
        const evidence = [
          `review: pass (${reviewArtifact.uri})`,
          `verify: pass (${verifyArtifact.uri})`,
          ...(wt ? [`branch: ${wt.branch}`, `worktree: ${wt.path}`] : []),
        ];
        return this.autonomyGate.parkDecision({
          workspace: ws,
          runId: run.id,
          roomId: run.chatRoomId,
          playbookId: run.playbookId ?? null,
          kind: "merge_to_main",
          title: `Approve merge to ${ws.workdir.defaultBranch ?? "main"}: ${run.title}`,
          summary: params.summary,
          pick: "Approve merge",
          evidence,
          risk: `Irreversible merge into ${ws.workdir.defaultBranch ?? "main"} (blocked by autonomy_policy.must_pause)`,
          options: ["Approve merge", "Keep branch for manual review", "Discard branch"],
        });
      }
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

    return { parked: false, archiveEntry, mergeCommit, patchId };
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

  private async resolveParticipantSpec(
    raw: string,
    options?: { allowBrain?: boolean },
  ): Promise<{ participant: RoomParticipant | null; error?: string }> {
    const trimmed = raw.trim();
    if (!trimmed) return { participant: null };
    if (trimmed === "human") {
      return { participant: { kind: "human", id: "human" } };
    }
    if (trimmed.startsWith("chat:")) {
      const slug = trimmed.slice("chat:".length).trim();
      const ws = this.workspaceManager.getWorkspaceBySlug(slug);
      if (!ws) return { participant: null, error: `Chat workspace not found: ${slug}` };
      return {
        participant: {
          kind: "session",
          id: ws.workdir.chatSessionId,
          workdirSlug: ws.workdir.slug,
          role: "chat",
        },
      };
    }
    if (trimmed.startsWith("brain:")) {
      if (options?.allowBrain === false) {
        return {
          participant: null,
          error: `INV-7 violation: chat/human rooms cannot invite brain participant "${trimmed}"`,
        };
      }
      const resolved = await this.resolveOrCreateBrainTarget(trimmed.slice("brain:".length));
      if (!resolved.ok) {
        return { participant: null, error: resolved.error };
      }
      return {
        participant: {
          kind: "session",
          id: resolved.session.id,
          workdirSlug: resolved.workspace.workdir.slug,
          role: resolved.session.role,
        },
      };
    }
    const found = this.workspaceManager.findSessionOwner(trimmed);
    if (found) {
      if (options?.allowBrain === false && found.session.role !== "chat") {
        return {
          participant: null,
          error: `INV-7 violation: chat/human rooms cannot invite non-chat session "${trimmed}" (role="${found.session.role}")`,
        };
      }
      return {
        participant: {
          kind: "session",
          id: found.session.id,
          workdirSlug: found.workspace.workdir.slug,
          role: found.session.role,
        },
      };
    }
    if (options?.allowBrain === false) {
      return {
        participant: null,
        error: `INV-7 violation: chat/human rooms may only invite known chat sessions or "human", got "${trimmed}"`,
      };
    }
    return { participant: { kind: "session", id: trimmed } };
  }

  /**
   * Resolves a typed `brain:<workspaceSlug>.<role>` target strictly to routable brain/service roles (B1):
   * - `"director"` on any mounted workspace
   * - `"researcher"` / `"media"` ONLY on `"home"` (confined to sandbox/artifact dirs, never live repo root)
   * Explicitly rejects `"coder"`, `"reviewer"`, `"verifier"`, `"planner"`, `"writer"`, and non-Home specialists
   * to preserve INV-3 (worktree lock), INV-5 (blind fresh sessions), and INV-7 (workspace isolation).
   */
  private async resolveOrCreateBrainTarget(
    spec: string,
  ): Promise<
    | { ok: true; workspace: MountedWorkspace; session: SessionRecord }
    | { ok: false; error: string }
  > {
    const dot = spec.indexOf(".");
    if (dot <= 0 || dot === spec.length - 1) {
      return {
        ok: false,
        error: `Invalid brain target "brain:${spec}": expected "brain:<workspaceSlug>.<role>"`,
      };
    }
    const slug = spec.slice(0, dot).trim();
    const role = spec.slice(dot + 1).trim() as AgentRole;
    const ws = this.workspaceManager.getWorkspaceBySlug(slug);
    if (!ws) {
      return { ok: false, error: `Brain target workspace not found: ${slug}` };
    }

    if (role === "director") {
      if (!ws.workdir.directorSessionId) {
        return { ok: false, error: `Workspace "${slug}" has no director session` };
      }
      const sess = ws.db.getSession(ws.workdir.directorSessionId);
      if (!sess) {
        return { ok: false, error: `Director session missing for workspace "${slug}"` };
      }
      return { ok: true, workspace: ws, session: sess };
    }

    // Only Home-scoped shared service brains (`researcher`, `media`) are addressable via `brain:`.
    const isHomeSharedService =
      ws.workdir.slug === "home" && (role === "researcher" || role === "media");
    if (!isHomeSharedService) {
      return {
        ok: false,
        error: `INV-3/INV-5/INV-7 violation: role "${role}" on "${slug}" is not addressable via brain:; only "<ws>.director", "home.researcher", and "home.media" may be addressed via brain: (use spawn_session for run workers)`,
      };
    }

    const existing = ws.db
      .listSessions({ workdirId: ws.workdir.id, role })
      .find((s) => s.semanticState !== "archived" && s.semanticState !== "abandoned");
    if (existing) {
      await mkdir(existing.workdirPath, { recursive: true });
      return { ok: true, workspace: ws, session: existing };
    }

    const now = Date.now();
    const sessionId = `sess_${role}_${ws.workdir.slug}`;
    const already = ws.db.getSession(sessionId);
    if (already) {
      await mkdir(already.workdirPath, { recursive: true });
      return { ok: true, workspace: ws, session: already };
    }

    const confinedWorkdirPath =
      role === "researcher"
        ? path.join(ws.workdir.layout.runsDir, "shared-research-sandbox")
        : path.join(ws.workdir.layout.runsDir, "shared-media-artifacts");
    await mkdir(confinedWorkdirPath, { recursive: true });

    const created: SessionRecord = {
      id: sessionId,
      workdirId: ws.workdir.id,
      runId: null,
      parentSessionId: ws.workdir.directorSessionId,
      role,
      layer: roleToLayer(role),
      workdirPath: confinedWorkdirPath,
      ompSessionPath: path.join(ws.workdir.layout.chatDir, role),
      semanticState: "active",
      physicalState: "cold",
      title: `${ws.workdir.name} ${role}`,
      todos: [],
      summary: null,
      tokenIn: 0,
      tokenOut: 0,
      costUsd: 0,
      lastActiveAt: now,
      createdAt: now,
    };
    ws.db.upsertSession(created);
    return { ok: true, workspace: ws, session: created };
  }

  private assertRoomAccess(
    caller: SessionRecord,
    callerWorkspace: MountedWorkspace,
    roomOwner: { workspace: MountedWorkspace; room: { id: string; kind: RoomKind; participants: RoomParticipant[] } },
    operation: "message" | "read_message",
  ): string | null {
    const { room, workspace: ownerWs } = roomOwner;
    if (room.kind === "brain_to_brain" && caller.role === "chat") {
      return `INV-7 violation: chat session "${caller.id}" cannot ${operation} brain_to_brain room "${room.id}"`;
    }
    const isParticipant = room.participants.some(
      (p) => p.kind === "session" && p.id === caller.id,
    );
    if (isParticipant) return null;

    // Home.director may inspect/message non-archived rooms owned by Home; workspace director may inspect rooms owned by its own workspace.
    if (
      caller.role === "director" &&
      (callerWorkspace.workdir.slug === "home" ||
        ownerWs.workdir.slug === callerWorkspace.workdir.slug)
    ) {
      return null;
    }

    return `INV-7 violation: session "${caller.id}" is not an active participant of room "${room.id}"`;
  }

  private async dispatchHostTool(
    ctx: HostToolExecutionContext,
  ): Promise<{ text: string; isError?: boolean; details?: Record<string, unknown> }> {
    const { session, workspace, toolName, arguments: args } = ctx;

    // --- Chat & Shared tools ---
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
        playbookId: typeof args.playbookId === "string" ? args.playbookId : undefined,
        awaitDirector: false,
      });
      return {
        text: JSON.stringify({
          status: "dispatched_to_director",
          runId: run.id,
          workspaceSlug: workspace.workdir.slug,
          playbookId: run.playbookId ?? null,
          manifestUri: `tailagent://run/${run.id}/manifest`,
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
        directorSessionId: w.workdir.directorSessionId,
      }));
      return { text: JSON.stringify({ workspaces: list }) };
    }

    // --- Group 1: Communication (open_room, message, read_message) ---
    if (toolName === "open_room") {
      const name = String(args.name ?? "").trim();
      const rawKind = String(args.kind ?? "").trim();
      if (!name) {
        return { text: "open_room requires a non-empty name", isError: true };
      }
      if (session.role === "chat" && rawKind !== "multi_workspace") {
        return {
          text: `INV-7 violation: chat session "${session.id}" may only open rooms with kind="multi_workspace"`,
          isError: true,
        };
      }
      if (
        rawKind !== "multi_workspace" &&
        rawKind !== "brain_to_brain" &&
        rawKind !== "automation"
      ) {
        return {
          text: `Invalid room kind "${rawKind}": expected "multi_workspace", "brain_to_brain", or "automation"`,
          isError: true,
        };
      }
      const roomKind: RoomKind = rawKind === "multi_workspace" ? "human" : rawKind;

      // B2: Validate and clamp maxHops to finite integer in [1, 20].
      let clampedMaxHops: number | undefined;
      if (args.maxHops !== undefined) {
        if (typeof args.maxHops !== "number" || !Number.isFinite(args.maxHops)) {
          return {
            text: `Invalid maxHops: expected finite number in [1, 20]`,
            isError: true,
          };
        }
        clampedMaxHops = Math.max(1, Math.min(20, Math.floor(args.maxHops)));
      }

      const rawParticipants = Array.isArray(args.participants)
        ? args.participants.filter((p): p is string => typeof p === "string")
        : [];
      const participantsMap = new Map<string, RoomParticipant>();
      participantsMap.set(session.id, {
        kind: "session",
        id: session.id,
        workdirSlug: workspace.workdir.slug,
        role: session.role,
      });
      if (roomKind === "human") {
        participantsMap.set("human", { kind: "human", id: "human" });
      }

      // B2: chat sessions and human/multi_workspace rooms cannot invite brain:* or non-chat sessions.
      const allowBrainParticipants = session.role !== "chat" && roomKind !== "human";
      for (const spec of rawParticipants) {
        const resolved = await this.resolveParticipantSpec(spec, {
          allowBrain: allowBrainParticipants,
        });
        if (resolved.error) {
          return { text: resolved.error, isError: true };
        }
        if (resolved.participant) {
          participantsMap.set(resolved.participant.id, resolved.participant);
        }
      }
      const ownerSlug =
        roomKind === "brain_to_brain" || rawKind === "multi_workspace"
          ? "home"
          : workspace.workdir.slug;
      const room = this.roomBus.createRoom({
        name,
        kind: roomKind,
        ownerWorkspaceSlug: ownerSlug,
        participants: Array.from(participantsMap.values()),
        maxHops: clampedMaxHops,
      });
      return {
        text: JSON.stringify({
          roomId: room.id,
          name: room.name,
          kind: room.kind,
          participants: room.participants,
          maxHops: room.maxHops,
        }),
      };
    }

    if (toolName === "message") {
      const to = String(args.to ?? "").trim();
      const body = String(args.body ?? "");
      const mentions = Array.isArray(args.mentions)
        ? args.mentions.filter((m): m is string => typeof m === "string")
        : [];
      const kind = (typeof args.kind === "string" ? args.kind : undefined) as
        | RoomMessageType
        | undefined;
      const replyTo = typeof args.reply_to === "string" ? args.reply_to : undefined;
      const hopCount = ctx.activeHopCount ?? 0;

      if (!to || !body.trim()) {
        return { text: 'message requires non-empty "to" and "body"', isError: true };
      }

      // 1) Typed address: room:<roomId>
      if (to.startsWith("room:")) {
        const roomId = to.slice("room:".length).trim();
        const foundRoom = this.roomBus.getRoom(roomId);
        if (!foundRoom) {
          return { text: `Room not found: ${roomId}`, isError: true };
        }
        const aclErr = this.assertRoomAccess(session, workspace, foundRoom, "message");
        if (aclErr) {
          return { text: aclErr, isError: true };
        }
        const mediaBrief = await this.extractMediaBriefPayloadFromBody(workspace, body);
        const res = await this.roomBus.postMessage({
          roomId,
          senderKind: "session",
          senderId: session.id,
          messageType: kind ?? (foundRoom.room.kind === "brain_to_brain" ? "request" : "chat"),
          mentions,
          body,
          replyTo,
          ...(mediaBrief ? { structuredPayload: { mediaBrief } } : {}),
          hopCount,
        });
        return {
          text: JSON.stringify({
            roomId,
            messageId: res.envelope.id,
            seq: res.envelope.seq,
            wokenSessionIds: res.wokenSessionIds,
            blockedByMaxHops: res.blockedByMaxHops,
          }),
        };
      }

      // 2) Typed address: brain:<workspaceSlug>.<role> (director-only)
      if (to.startsWith("brain:")) {
        if (session.role !== "director") {
          return {
            text: `INV-7 violation: role "${session.role}" cannot send to "${to}"; brain: addressing is director-only`,
            isError: true,
          };
        }
        const spec = to.slice("brain:".length).trim();
        const target = await this.resolveOrCreateBrainTarget(spec);
        if (!target.ok) {
          return { text: target.error, isError: true };
        }
        const runId = typeof args.runId === "string" && args.runId.trim() ? args.runId.trim() : undefined;
        const { room, reused } = this.roomBus.findOrCreateBrainRoom({
          caller: {
            kind: "session",
            id: session.id,
            workdirSlug: workspace.workdir.slug,
            role: session.role,
          },
          target: {
            kind: "session",
            id: target.session.id,
            workdirSlug: target.workspace.workdir.slug,
            role: target.session.role,
          },
          runId,
        });
        const mergedMentions = Array.from(new Set([target.session.id, ...mentions]));
        const res = await this.roomBus.postMessage({
          roomId: room.id,
          senderKind: "session",
          senderId: session.id,
          messageType: kind ?? "request",
          mentions: mergedMentions,
          body,
          replyTo,
          hopCount,
        });
        return {
          text: JSON.stringify({
            roomId: room.id,
            messageId: res.envelope.id,
            seq: res.envelope.seq,
            reused,
            targetSessionId: target.session.id,
            wokenSessionIds: res.wokenSessionIds,
            blockedByMaxHops: res.blockedByMaxHops,
          }),
        };
      }

      // 3) Typed address: chat:<workspaceSlug> (director-only)
      if (to.startsWith("chat:")) {
        if (session.role !== "director") {
          return {
            text: `INV-7 violation: role "${session.role}" cannot send to "${to}"; chat: addressing is director-only`,
            isError: true,
          };
        }
        const targetSlug = to.slice("chat:".length).trim();
        if (workspace.workdir.slug !== "home" && targetSlug !== workspace.workdir.slug) {
          return {
            text: `INV-7 violation: workspace director "${workspace.workdir.slug}" may only message chat:${workspace.workdir.slug}, not chat:${targetSlug}`,
            isError: true,
          };
        }
        const targetWs = this.workspaceManager.getWorkspaceBySlug(targetSlug);
        if (!targetWs) {
          return { text: `Workspace not found for chat target: ${targetSlug}`, isError: true };
        }
        const directRoomId = `room_direct_${targetWs.workdir.slug}`;
        const mediaBrief = await this.extractMediaBriefPayloadFromBody(workspace, body);
        const res = await this.roomBus.postMessage({
          roomId: directRoomId,
          senderKind: "session",
          senderId: session.id,
          messageType: kind ?? "verdict",
          mentions,
          body,
          replyTo,
          ...(mediaBrief ? { structuredPayload: { mediaBrief } } : {}),
          hopCount,
        });
        return {
          text: JSON.stringify({
            roomId: directRoomId,
            messageId: res.envelope.id,
            seq: res.envelope.seq,
            targetWorkspaceSlug: targetWs.workdir.slug,
            wokenSessionIds: res.wokenSessionIds,
            blockedByMaxHops: res.blockedByMaxHops,
          }),
        };
      }

      return {
        text: `Invalid message target "${to}": must start with "room:", "brain:", or "chat:"`,
        isError: true,
      };
    }

    if (toolName === "read_message") {
      const roomId = String(args.room_id ?? args.roomId ?? "").trim();
      if (!roomId) {
        return { text: "read_message requires room_id", isError: true };
      }
      const foundRoom = this.roomBus.getRoom(roomId);
      if (!foundRoom) {
        return { text: `Room not found: ${roomId}`, isError: true };
      }
      const aclErr = this.assertRoomAccess(session, workspace, foundRoom, "read_message");
      if (aclErr) {
        return { text: aclErr, isError: true };
      }
      const sinceSeq =
        typeof args.since_seq === "number"
          ? args.since_seq
          : typeof args.sinceSeq === "number"
            ? args.sinceSeq
            : 0;
      const limit = typeof args.limit === "number" ? args.limit : 50;
      const kind = (typeof args.kind === "string" ? args.kind : undefined) as
        | RoomMessageType
        | undefined;
      const page = this.roomBus.readMessagesPage(roomId, { sinceSeq, limit, kind });
      return {
        text: JSON.stringify({
          roomId,
          messages: page.messages,
          nextSeq: page.nextSeq,
          hasMore: page.hasMore,
        }),
      };
    }

    // --- Group 2: Knowledge (list_playbooks, load_playbook, query_caselaw, record_caselaw) ---
    if (toolName === "list_playbooks") {
      const targetSlug =
        typeof args.workspace === "string" && args.workspace.trim()
          ? args.workspace.trim()
          : workspace.workdir.slug;
      if (workspace.workdir.slug !== "home" && targetSlug !== workspace.workdir.slug) {
        return {
          text: `INV-7 violation: workspace "${workspace.workdir.slug}" cannot list playbooks of "${targetSlug}"`,
          isError: true,
        };
      }
      const playbooks = await this.playbookRegistry.listPlaybooks(targetSlug);
      return {
        text: JSON.stringify({
          workspace: targetSlug,
          playbooks: playbooks.map((p) => ({
            id: p.id,
            title: p.title,
            description: p.description,
            scope: p.scope,
            workspaceSlug: p.workspaceSlug,
            triggers: p.triggers,
            uses: p.uses,
            participants: p.participants,
            autonomyPolicy: p.autonomyPolicy,
          })),
        }),
      };
    }

    if (toolName === "load_playbook") {
      const id = String(args.id ?? "").trim();
      if (!id) return { text: "load_playbook requires id", isError: true };
      const targetSlug =
        typeof args.workspace === "string" && args.workspace.trim()
          ? args.workspace.trim()
          : workspace.workdir.slug;
      if (workspace.workdir.slug !== "home" && targetSlug !== workspace.workdir.slug) {
        return {
          text: `INV-7 violation: workspace "${workspace.workdir.slug}" cannot load playbooks of "${targetSlug}"`,
          isError: true,
        };
      }
      const loaded = await this.playbookRegistry.loadPlaybook(id, targetSlug);
      return { text: JSON.stringify(loaded) };
    }

    if (toolName === "query_caselaw") {
      const query = typeof args.query === "string" ? args.query : "";
      const playbookId =
        typeof args.playbook_id === "string"
          ? args.playbook_id
          : typeof args.playbookId === "string"
            ? args.playbookId
            : undefined;
      const limit = Math.max(1, Math.min(50, Number(args.limit ?? 10) || 10));
      const wsHits = workspace.db.searchCaseLaw({ query, playbookId, limit });
      const home = this.workspaceManager.getHome();
      const homeHits =
        workspace.workdir.slug === "home"
          ? []
          : home.db.searchCaseLaw({ query, playbookId, limit });
      const seen = new Set<string>();
      const merged = [...wsHits, ...homeHits]
        .filter((rec) => {
          if (seen.has(rec.id)) return false;
          seen.add(rec.id);
          return true;
        })
        .slice(0, limit);
      return { text: JSON.stringify({ query, playbookId: playbookId ?? null, results: merged }) };
    }

    if (toolName === "record_caselaw") {
      const playbookId =
        typeof args.playbookId === "string"
          ? args.playbookId
          : typeof args.playbook_id === "string"
            ? args.playbook_id
            : null;
      const res = workspace.db.recordCaseLawHit({
        id: String(args.caseId ?? `cl_${randomUUID().slice(0, 8)}`),
        workdirId: workspace.workdir.id,
        runId: String(args.runId ?? "manual"),
        playbookId,
        patternTitle: String(args.patternTitle ?? ""),
        symptom: String(args.symptom ?? ""),
        ruleMd: String(args.ruleMd ?? ""),
      });
      return { text: JSON.stringify(res) };
    }

    // --- Group 3: Deterministic Activity Ledger ---
    if (toolName === "query_activity") {
      const since = args.since;
      if (since === undefined || since === null || String(since).trim() === "") {
        return { text: 'query_activity requires "since" (ISO timestamp or relative window)', isError: true };
      }
      const scope =
        args.scope === "fleet" || args.scope === "workspace" ? args.scope : undefined;
      const workspaceSlugs = Array.isArray(args.workspace_slugs)
        ? args.workspace_slugs.filter((s): s is string => typeof s === "string")
        : Array.isArray(args.workspaceSlugs)
          ? args.workspaceSlugs.filter((s): s is string => typeof s === "string")
          : undefined;
      const digest = await this.activityLedger.queryActivity({
        since: typeof since === "number" ? since : String(since),
        scope,
        workspaceSlugs,
        callerWorkspaceSlug: workspace.workdir.slug,
      });
      return { text: JSON.stringify(digest) };
    }

    // --- Group 4: Lifecycle & Human Decisions (director) ---
    if (toolName === "start_run") {
      const title = String(args.title ?? "").trim();
      const intent = String(args.intent ?? "").trim();
      if (!title || !intent) {
        return { text: "start_run requires non-empty title and intent", isError: true };
      }
      let roomId: string | undefined;
      if (typeof args.roomId === "string" && args.roomId.trim()) {
        const candidateRoomId = args.roomId.trim();
        const foundRoom = this.roomBus.getRoom(candidateRoomId);
        if (!foundRoom) {
          return { text: `Room not found: ${candidateRoomId}`, isError: true };
        }
        const aclErr = this.assertRoomAccess(session, workspace, foundRoom, "message");
        if (aclErr) {
          return { text: aclErr, isError: true };
        }
        roomId = candidateRoomId;
      }
      const playbookId =
        typeof args.playbookId === "string" && args.playbookId.trim()
          ? args.playbookId.trim()
          : undefined;
      const { run, effectiveAutonomyPolicy } = await this.createDirectorRun({
        workspaceSlug: workspace.workdir.slug,
        title,
        intent,
        roomId,
        playbookId,
        creatorSessionId: session.id,
      });
      return {
        text: JSON.stringify({
          runId: run.id,
          workspaceSlug: workspace.workdir.slug,
          playbookId: run.playbookId ?? null,
          effectiveAutonomyPolicy,
          manifestUri: `tailagent://run/${run.id}/manifest`,
        }),
      };
    }

    if (toolName === "spawn_session") {
      const runId = String(args.runId ?? "");
      const role = args.role as SpawnSessionInput["role"];
      const prompt = String(args.prompt ?? "");
      if (typeof args.playbookId === "string" && args.playbookId.trim()) {
        const existingRun = workspace.db.getRun(runId);
        if (!existingRun) {
          return {
            text: `INV-7 violation: run "${runId}" not found in workspace "${workspace.workdir.slug}"`,
            isError: true,
          };
        }
        if (!existingRun.playbookId) {
          await this.attachPlaybookToRun(runId, args.playbookId.trim());
        }
      }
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
          ...(res.media ? { media: res.media } : {}),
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
      if (res.parked) {
        return { text: JSON.stringify(res) };
      }
      return { text: JSON.stringify({ sessionId: targetId, assistantText: res.assistantText }) };
    }

    if (toolName === "steer_session") {
      const targetId = String(args.sessionId ?? "");
      const message = String(args.message ?? "");
      const res = await this.processPool.steer(targetId, message, `session:${session.id}`);
      return { text: JSON.stringify(res) };
    }

    if (toolName === "request_decision") {
      const rawKind = String(args.kind ?? "product_choice").trim() as DecisionKind;
      if (!VALID_DECISION_KINDS[rawKind]) {
        return {
          text: `Invalid decision kind "${rawKind}": expected one of ${Object.keys(VALID_DECISION_KINDS).join(", ")}`,
          isError: true,
        };
      }
      const title = String(args.title ?? "").trim();
      const summary = String(args.summary ?? "").trim();
      const options = Array.isArray(args.options)
        ? args.options.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
        : [];
      if (!title || !summary) {
        return { text: "request_decision requires non-empty title and summary", isError: true };
      }

      // B9: Enforce room access ACL when roomId is provided.
      let validatedRoomId: string | null = null;
      if (typeof args.roomId === "string" && args.roomId.trim()) {
        const candidateRoomId = args.roomId.trim();
        const foundRoom = this.roomBus.getRoom(candidateRoomId);
        if (!foundRoom) {
          return { text: `Room not found: ${candidateRoomId}`, isError: true };
        }
        const aclErr = this.assertRoomAccess(session, workspace, foundRoom, "message");
        if (aclErr) {
          return { text: aclErr, isError: true };
        }
        validatedRoomId = candidateRoomId;
      }

      // B9: Verify runId belongs to the caller's workspace when supplied.
      let validatedRunId: string | null = null;
      if (typeof args.runId === "string" && args.runId.trim()) {
        const candidateRunId = args.runId.trim();
        const existingRun = workspace.db.getRun(candidateRunId);
        if (!existingRun) {
          return {
            text: `INV-7 violation: run "${candidateRunId}" not found in workspace "${workspace.workdir.slug}"`,
            isError: true,
          };
        }
        validatedRunId = candidateRunId;
      }

      const parked = await this.autonomyGate.parkDecision({
        workspace,
        runId: validatedRunId,
        roomId: validatedRoomId,
        playbookId: typeof args.playbookId === "string" ? args.playbookId : null,
        kind: rawKind,
        title,
        summary,
        pick: typeof args.pick === "string" ? args.pick : null,
        evidence: Array.isArray(args.evidence)
          ? args.evidence.filter((e): e is string => typeof e === "string")
          : [],
        risk: typeof args.risk === "string" ? args.risk : null,
        options,
      });
      return { text: JSON.stringify(parked) };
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
          autoApproved: plan.approvedBy === "autonomy_policy",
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

      // Index any real proof files (PNG/JPG/WEBP/SVG/MP4/logs) placed in runs/<runId>/artifacts/
      // into SQLite artifacts so ActivityLedger.queryActivity exposes their real paths & URIs.
      const indexedArtifacts = await this.indexRunArtifactFiles(workspace, session.runId, session.id);
      for (const indexed of indexedArtifacts) {
        if (!delivery.artifactUris.includes(indexed.uri)) {
          delivery.artifactUris.push(indexed.uri);
        }
      }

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
      return {
        text: JSON.stringify({
          status: "accepted",
          artifactUri: art.uri,
          indexedArtifacts: indexedArtifacts.map((a) => ({
            id: a.id,
            uri: a.uri,
            path: a.filePath,
            kind: a.kind,
          })),
        }),
      };
    }

    if (toolName === "render_ketchup_video") {
      if (session.role !== "media") {
        return {
          text: `render_ketchup_video is restricted to media role (caller role="${session.role}")`,
          isError: true,
        };
      }
      const targetRunId = session.runId ?? "shared-media-artifacts";
      const runDir = path.join(workspace.workdir.layout.runsDir, targetRunId);
      const allowedImageRoots =
        workspace.workdir.kind === "home"
          ? this.workspaceManager.listWorkspaces().map((w) => w.workdir.layout.runsDir)
          : [workspace.workdir.layout.runsDir];

      const title = typeof args.title === "string" ? args.title : "";
      const slides = Array.isArray(args.slides) ? (args.slides as KetchupSlideInput[]) : [];
      const outputFilename =
        typeof args.outputFilename === "string" && args.outputFilename.trim()
          ? args.outputFilename.trim()
          : undefined;

      const rendered = await renderKetchupVideo({
        runDir,
        runId: targetRunId,
        allowedImageRoots,
        title,
        slides,
        outputFilename,
      });

      const manifestBytes = await readFile(rendered.manifestPath);
      const manifestArt = await this.recordArtifact(workspace, {
        runId: targetRunId,
        sessionId: session.id,
        kind: "media_manifest",
        uri: rendered.manifestUri,
        filePath: rendered.manifestPath,
        content: manifestBytes,
        summary: `Ketchup manifest for "${title}" (${rendered.slides.length} slides, verified=${rendered.verified})`,
      });

      let videoArtId: string | null = null;
      if (rendered.ok) {
        const videoBytes = await readFile(rendered.videoPath);
        const videoArt = await this.recordArtifact(workspace, {
          runId: targetRunId,
          sessionId: session.id,
          kind: "media_video",
          uri: rendered.videoUri,
          filePath: rendered.videoPath,
          content: videoBytes,
          summary: `${title} (${rendered.durationSec}s, ${rendered.width}x${rendered.height} ${rendered.codec})`,
        });
        videoArtId = videoArt.id;
      }

      return {
        text: JSON.stringify({
          ...rendered,
          workspaceSlug: workspace.workdir.slug,
          runId: targetRunId,
          manifestArtifactId: manifestArt.id,
          videoArtifactId: videoArtId,
        }),
      };
    }

    if (toolName === "submit_media") {
      const targetRunId = session.runId ?? "shared-media-artifacts";
      const media = validateMediaPayload(args);
      const runDir = path.join(workspace.workdir.layout.runsDir, targetRunId);
      await mkdir(runDir, { recursive: true });
      const mediaPath = path.join(runDir, "media.json");
      const rawJson = JSON.stringify(media, null, 2);
      await writeFile(mediaPath, rawJson, "utf8");
      const art = await this.recordArtifact(workspace, {
        runId: targetRunId,
        sessionId: session.id,
        kind: "media",
        filePath: mediaPath,
        content: rawJson,
        summary: media.summary,
      });
      this.ensureSubmissionSlot(session.id).media = media;
      return {
        text: JSON.stringify({
          status: "accepted",
          artifactUri: art.uri,
          primaryVideoUri: media.primaryVideoUri ?? null,
          verifiedHold: media.verifiedHold ?? null,
          fallbackReason: media.fallbackReason ?? null,
        }),
      };
    }

    return { text: `Unknown host tool: ${toolName}`, isError: true };
  }

  /**
   * When a director posts a message referencing a rendered Ketchup MP4 or manifest URI
   * (`tailagent://run/<runId>/artifacts/<file>.mp4`), loads `ketchup-manifest.json` from
   * that run's confined artifacts directory to populate `structuredPayload.mediaBrief`
   * so the Web UI renders verified duration, slide count, badge, and fallback thumbnails.
   *
   * Enforces INV-7 workspace isolation, two-step symlink containment inside the run's
   * `artifacts/` directory, and canonical same-run `tailagent://run/<runId>/artifacts/...`
   * URI validation on `videoUri` and every `slidePreviewUri`.
   */
  private async extractMediaBriefPayloadFromBody(
    callerWorkspace: MountedWorkspace,
    body: string,
  ): Promise<Record<string, unknown> | null> {
    const match =
      /tailagent:\/\/run\/([a-zA-Z0-9._-]+)\/artifacts\/([^\s)"'`<>]+(?:\.mp4|ketchup-manifest\.json))/i.exec(
        body,
      );
    if (!match?.[1]) return null;
    const runId = match[1];
    if (runId === "." || runId === ".." || runId.includes("..")) return null;

    let ws = this.workspaceManager.findRunOwner(runId);
    if (!ws) {
      if (callerWorkspace.workdir.slug === "home" && runId === "shared-media-artifacts") {
        ws = this.workspaceManager.getHome();
      } else {
        return null;
      }
    }
    if (
      callerWorkspace.workdir.slug !== "home" &&
      ws.workdir.slug !== callerWorkspace.workdir.slug
    ) {
      return null;
    }

    const runDir = path.join(ws.workdir.layout.runsDir, runId);
    const artifactsDir = path.join(runDir, "artifacts");
    try {
      const runLst = await lstat(runDir);
      if (!runLst.isDirectory() || runLst.isSymbolicLink()) return null;
      const artLst = await lstat(artifactsDir);
      if (!artLst.isDirectory() || artLst.isSymbolicLink()) return null;

      const safeRunDir = await assertPathContainedInDir(
        ws.workdir.layout.runsDir,
        runDir,
        "run directory",
      );
      const safeArtifactsDir = await assertPathContainedInDir(
        safeRunDir,
        artifactsDir,
        "run artifacts directory",
      );
      const manifestCandidate = path.join(safeArtifactsDir, "ketchup-manifest.json");
      const manifestLst = await lstat(manifestCandidate);
      if (!manifestLst.isFile() || manifestLst.isSymbolicLink()) return null;
      const safePath = await assertPathContainedInDir(
        safeArtifactsDir,
        manifestCandidate,
        "ketchup-manifest.json",
      );

      const parsed = JSON.parse(await readFile(safePath, "utf8")) as {
        title?: string;
        videoUri?: string | null;
        durationSec?: number | null;
        slides?: Array<{ previewUri?: string | null }>;
        verified?: boolean;
        fallback?: boolean;
        fallbackReason?: string;
      };

      const isCanonicalSameRunUri = (uri: unknown): uri is string => {
        if (typeof uri !== "string") return false;
        const trimmed = uri.trim();
        const prefix = `tailagent://run/${runId}/artifacts/`;
        if (!trimmed.startsWith(prefix)) return false;
        const rel = trimmed.slice(prefix.length);
        if (!rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
        const segs = rel.split("/");
        return !segs.some((seg) => !seg || seg === "." || seg === ".." || /[?#\s]/.test(seg));
      };

      const rawVideoUri =
        typeof parsed.videoUri === "string" && parsed.videoUri.trim() ? parsed.videoUri.trim() : null;
      const videoUri = rawVideoUri && isCanonicalSameRunUri(rawVideoUri) ? rawVideoUri : null;
      const slidePreviewUris = Array.isArray(parsed.slides)
        ? parsed.slides
            .map((s) => (isCanonicalSameRunUri(s?.previewUri) ? s.previewUri.trim() : ""))
            .filter(Boolean)
        : [];

      // Drop manifests that contain no valid same-run video or preview URIs (e.g. tampered external URLs).
      if (!videoUri && slidePreviewUris.length === 0) {
        return null;
      }

      return {
        workspaceSlug: ws.workdir.slug,
        title: parsed.title ?? "Morning Ketchup Brief",
        videoUri,
        durationSec: typeof parsed.durationSec === "number" ? parsed.durationSec : null,
        slideCount: Array.isArray(parsed.slides) ? parsed.slides.length : slidePreviewUris.length,
        verified: Boolean(parsed.verified && videoUri),
        fallback: Boolean(parsed.fallback || !videoUri),
        ...(parsed.fallbackReason ? { fallbackReason: parsed.fallbackReason } : {}),
        slidePreviewUris,
      };
    } catch {
      return null;
    }
  }

  private ensureSubmissionSlot(sessionId: string) {
    let slot = this.sessionSubmissions.get(sessionId);
    if (!slot) {
      slot = {};
      this.sessionSubmissions.set(sessionId, slot);
    }
    return slot;
  }

  /**
   * Scans `runs/<runId>/artifacts/` and indexes any unregistered proof files (PNG, JPG, WEBP,
   * SVG, MP4, logs, reports) into SQLite `artifacts` with canonical `tailagent://run/<id>/artifacts/...`
   * URIs so `ActivityLedger.queryActivity` always surfaces real coder-captured screenshots.
   *
   * Enforces strict symlink confinement inside `runs/<runId>/artifacts/` and bounds
   * file count and cumulative hashed bytes per delivery call.
   */
  private async indexRunArtifactFiles(
    ws: MountedWorkspace,
    runId: string,
    sessionId: string,
  ): Promise<ArtifactRecord[]> {
    const MAX_FILES_PER_DELIVERY = 100;
    const MAX_BYTES_PER_DELIVERY = 64 * 1024 * 1024;

    const runDir = path.join(ws.workdir.layout.runsDir, runId);
    const artDir = path.join(runDir, "artifacts");
    const runLst = await lstat(runDir).catch(() => null);
    if (!runLst || !runLst.isDirectory() || runLst.isSymbolicLink()) {
      return [];
    }
    const artLst = await lstat(artDir).catch(() => null);
    if (!artLst || !artLst.isDirectory() || artLst.isSymbolicLink()) {
      return [];
    }

    let safeArtDir: string;
    try {
      const safeRunDir = await assertPathContainedInDir(
        ws.workdir.layout.runsDir,
        runDir,
        "run directory",
      );
      safeArtDir = await assertPathContainedInDir(
        safeRunDir,
        artDir,
        "run artifacts directory",
      );
    } catch {
      return [];
    }

    const existing = ws.db.listArtifacts({ runId });
    const knownPaths = new Set(existing.map((a) => path.resolve(a.filePath)));
    const newlyIndexed: ArtifactRecord[] = [];
    let cumulativeBytes = 0;

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 3) return;
      if (
        newlyIndexed.length >= MAX_FILES_PER_DELIVERY ||
        cumulativeBytes >= MAX_BYTES_PER_DELIVERY
      ) {
        return;
      }
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (
          newlyIndexed.length >= MAX_FILES_PER_DELIVERY ||
          cumulativeBytes >= MAX_BYTES_PER_DELIVERY
        ) {
          break;
        }
        if (ent.name.startsWith(".")) continue;
        if (ent.isSymbolicLink()) continue;

        const full = path.join(dir, ent.name);
        const lst = await lstat(full).catch(() => null);
        if (!lst || lst.isSymbolicLink()) continue;

        if (lst.isDirectory()) {
          let safeSubDir: string;
          try {
            safeSubDir = await assertPathContainedInDir(safeArtDir, full, "run artifact directory");
          } catch {
            continue;
          }
          await walk(safeSubDir, depth + 1);
          continue;
        }
        if (!lst.isFile()) continue;
        if (/^diff-\d+\.patch$/i.test(ent.name)) continue;
        if (lst.size === 0 || lst.size > 50 * 1024 * 1024) continue;
        if (cumulativeBytes + lst.size > MAX_BYTES_PER_DELIVERY) continue;

        let safeFilePath: string;
        try {
          safeFilePath = await assertPathContainedInDir(safeArtDir, full, "run artifact");
        } catch {
          continue;
        }
        if (knownPaths.has(safeFilePath) || knownPaths.has(path.resolve(full))) continue;

        const relPosix = path.relative(safeArtDir, safeFilePath).split(path.sep).join("/");
        const ext = path.extname(ent.name).toLowerCase();
        const kind: ArtifactKind =
          ext === ".mp4" || ext === ".webm"
            ? "media_video"
            : ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || ext === ".svg"
              ? "media"
              : ext === ".log"
                ? "log"
                : "report";
        const content = await readFile(safeFilePath);
        if (content.byteLength === 0 || cumulativeBytes + content.byteLength > MAX_BYTES_PER_DELIVERY) {
          continue;
        }
        const rec = await this.recordArtifact(ws, {
          runId,
          sessionId,
          kind,
          uri: `tailagent://run/${runId}/artifacts/${relPosix}`,
          filePath: safeFilePath,
          content,
          summary: `Captured ${relPosix} (${content.byteLength} bytes)`,
        });
        knownPaths.add(safeFilePath);
        knownPaths.add(path.resolve(full));
        cumulativeBytes += content.byteLength;
        newlyIndexed.push(rec);
      }
    };

    await walk(safeArtDir, 0);
    return newlyIndexed;
  }

  private async recordArtifact(
    ws: MountedWorkspace,
    input: {
      runId: string;
      sessionId: string;
      kind: ArtifactKind;
      uri?: string;
      filePath: string;
      content: string | Buffer;
      summary: string;
    },
  ): Promise<ArtifactRecord> {
    const id = `art_${randomUUID().slice(0, 10)}`;
    const digestSha256 = Buffer.isBuffer(input.content)
      ? createHash("sha256").update(input.content).digest("hex")
      : sha256Hex(input.content);
    const art: ArtifactRecord = {
      id,
      runId: input.runId,
      sessionId: input.sessionId,
      kind: input.kind,
      uri: input.uri ?? `tailagent://artifact/${id}`,
      filePath: input.filePath,
      digestSha256,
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
  "planner" | "researcher" | "coder" | "reviewer" | "verifier" | "writer" | "media"
>;
