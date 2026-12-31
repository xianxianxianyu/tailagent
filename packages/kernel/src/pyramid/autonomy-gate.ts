import { randomUUID } from "node:crypto";
import type { KernelEventBus } from "../events/event-bus.ts";
import type { RoomBus } from "../rooms/room-bus.ts";
import type { RpcExtensionUiRequestFrame } from "../omp-rpc-client.ts";
import type {
  AgentRole,
  AutonomyPolicy,
  DecisionKind,
  ParkedDecisionResult,
  PendingDecisionRecord,
  PlanRecord,
} from "../types.ts";
import type { MountedWorkspace, WorkspaceManager } from "../workspace/workspace-manager.ts";

export const DEFAULT_MAX_FIX_ROUNDS = 3;

export const IRREVERSIBLE_ACTION_TO_DECISION_KIND: Record<string, DecisionKind> = {
  merge_to_main: "merge_to_main",
  git_push: "git_push",
  deploy: "deploy",
  delete_data: "delete_data",
  external_action: "external_action",
  retry_exhausted: "retry_exhausted",
};

/**
 * Matches explicit non-execution / safety-gate references to `merge_to_main`
 * (e.g. "parking `merge_to_main` into `pending_decisions`", "do not merge to main")
 * so reversible overnight plans that mention the merge gate do not false-positive
 * while actual merge/push/deploy plans still fail closed.
 */
const DEFERRED_MERGE_CLAUSE_RE =
  /\b(?:park(?:ing|ed)?|defer(?:ring|red)?|pause(?:d|ing)?|gate(?:d|ing)?|block(?:ed|ing)?|forbid(?:s|ding|den)?|avoid(?:s|ing)?|skip(?:s|ping|ped)?|do\s+not|don't|never|without|await(?:s|ing)?\s+(?:human\s+|morning\s+)?(?:sign-off|approval)\s+(?:for|on|before))\s+["'`*()]{0,6}(?:directly\s+)?(?:merge_to_main|merg(?:e|ing)\s+(?:to|into)\s+(?:the\s+)?(?:main|master))\b/gi;

const IRREVERSIBLE_PLAN_PATTERNS: RegExp[] = [
  /\bgit\s+push\b/i,
  /\bgit_push\b/i,
  /\bmerge_to_main\b/i,
  /\bmerge\b[^\n]{0,80}\b(?:to|into)\s+(?:the\s+)?(?:main|master)\b/i,
  /\b(?:deploy|redeploy)\b/i,
  /\bkubectl\s+(?:apply|delete|rollout|patch)\b/i,
  /\bterraform\s+(?:apply|destroy)\b/i,
  /\bhelm\s+(?:install|upgrade|uninstall|rollback)\b/i,
  /\b(?:npm|pnpm|yarn|cargo|twine|gem)\s+publish\b/i,
  /\b(?:drop|truncate)\s+(?:table|database|schema|index)\b/i,
  /\bdelete_data\b/i,
  /\bdelete\b[^\n]{0,80}\b(?:prod|production|table|tables|database|databases|records|rows|users|data)\b/i,
  /\brm\s+-[a-z]*r[a-z]*f\b/i,
  /\brm\s+-[a-z]*f[a-z]*r\b/i,
  /\bexternal_action\b/i,
  /\b(?:send|post|trigger|dispatch)\b[^\n]{0,60}\b(?:webhook|email|slack|tweet|external\s+api|production\s+api)\b/i,
];

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function uniqueStrings(items: Iterable<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Monotonically merges AutonomyPolicies (INV-9):
 * - `mustPause` is the UNION of all policies (a composed sub-playbook can NEVER weaken a parent's must_pause).
 * - `autoApprove` is the union of declared auto-approvals MINUS `effectiveMustPause`.
 * - `maxFixRounds` is the strictest (minimum positive) limit across all policies.
 */
export function mergeAutonomyPolicies(policies: Array<Partial<AutonomyPolicy> | null | undefined>): AutonomyPolicy {
  const mustPauseSet = new Set<string>();
  const autoApproveRaw: string[] = [];
  let minFixRounds: number | null = null;

  for (const policy of policies) {
    if (!policy) continue;
    if (Array.isArray(policy.mustPause)) {
      for (const item of policy.mustPause) {
        const cleaned = String(item).trim();
        if (cleaned) mustPauseSet.add(cleaned);
      }
    }
    if (Array.isArray(policy.autoApprove)) {
      for (const item of policy.autoApprove) {
        const cleaned = String(item).trim();
        if (cleaned) autoApproveRaw.push(cleaned);
      }
    }
    if (
      typeof policy.maxFixRounds === "number" &&
      Number.isFinite(policy.maxFixRounds) &&
      policy.maxFixRounds > 0
    ) {
      const rounded = Math.floor(policy.maxFixRounds);
      minFixRounds = minFixRounds === null ? rounded : Math.min(minFixRounds, rounded);
    }
  }

  const mustPause = uniqueStrings(mustPauseSet);
  const autoApprove = uniqueStrings(autoApproveRaw).filter((a) => !mustPauseSet.has(a));
  return {
    autoApprove,
    mustPause,
    maxFixRounds: minFixRounds ?? DEFAULT_MAX_FIX_ROUNDS,
  };
}

const READONLY_BUILTIN_TOOLS: Record<string, true> = {
  read: true,
  glob: true,
  grep: true,
  find: true,
  lsp: true,
  todo: true,
  ast_grep: true,
};

/**
 * TailAgent host-validated submission & confined media/research tools.
 * Checked before shell-oriented irreversible text regexes because delivery/review
 * summaries legitimately mention phrases like "ready for morning merge to main".
 */
const HOST_VALIDATED_TOOLS: Record<string, true> = {
  submit_plan: true,
  submit_delivery: true,
  submit_review: true,
  submit_verify: true,
  submit_research: true,
  submit_media: true,
  render_ketchup_video: true,
  write_research_artifact: true,
  read_message: true,
  list_workspaces: true,
  list_playbooks: true,
  load_playbook: true,
  query_caselaw: true,
  query_activity: true,
};

const EDIT_BUILTIN_TOOLS: Record<string, true> = {
  edit: true,
  write: true,
  ast_edit: true,
};

const EXEC_BUILTIN_TOOLS: Record<string, true> = {
  bash: true,
  eval: true,
};

const IRREVERSIBLE_TOOL_PATTERNS: RegExp[] = [
  ...IRREVERSIBLE_PLAN_PATTERNS,
  /\bgit\s+(?:checkout|switch)\s+(?:main|master)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\bgh\s+(?:pr\s+merge|release\s+create|repo\s+delete)\b/i,
];

const REVERSIBLE_WORK_POLICIES: Record<string, true> = {
  worktree_commit: true,
  local_tests: true,
  capture_artifacts: true,
  render_media: true,
};

export interface ActionGateEvaluation {
  allowed: boolean;
  parkRequired: boolean;
  reason: string;
  decisionKind: DecisionKind;
}

export interface ToolApprovalEvaluation {
  allow: boolean;
  reason: string;
  toolName: string | null;
}

export interface ParkDecisionInput {
  workspace: MountedWorkspace;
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
}

/**
 * Kernel-enforced Autonomy Policy Gate (SPEC v1.2 §5.2 & INV-6 / INV-9).
 * Reversible worktree operations proceed autonomously when declared in `auto_approve`;
 * irreversible side effects (`merge_to_main`, `git_push`, `deploy`, `delete_data`,
 * `external_action`, `retry_exhausted`) are hard-blocked and parked into `pending_decisions`
 * without throwing or stalling subsequent queued tasks.
 */
export class AutonomyPolicyGate {
  private readonly workspaceManager: WorkspaceManager;
  private readonly roomBus: RoomBus;
  private readonly eventBus: KernelEventBus;

  constructor(deps: {
    workspaceManager: WorkspaceManager;
    roomBus: RoomBus;
    eventBus: KernelEventBus;
  }) {
    this.workspaceManager = deps.workspaceManager;
    this.roomBus = deps.roomBus;
    this.eventBus = deps.eventBus;
  }

  evaluateAction(policy: AutonomyPolicy | null | undefined, action: string): ActionGateEvaluation {
    const normalized = action.trim();
    const decisionKind: DecisionKind =
      IRREVERSIBLE_ACTION_TO_DECISION_KIND[normalized] ?? "external_action";

    if (policy?.mustPause?.includes(normalized)) {
      return {
        allowed: false,
        parkRequired: true,
        reason: `Autonomy policy requires human decision before "${normalized}"`,
        decisionKind,
      };
    }
    return {
      allowed: true,
      parkRequired: false,
      reason: `Action "${normalized}" is not restricted by autonomy policy`,
      decisionKind,
    };
  }

  /**
   * Determines whether a Plan is strictly reversible (isolated worktree/artifact changes)
   * and eligible for automatic `plan_hash` locking under the run's autonomy policy.
   */
  canAutoApprovePlan(policy: AutonomyPolicy | null | undefined, plan: PlanRecord): boolean {
    if (!policy) return false;
    if (policy.mustPause.includes("plan_confirm")) return false;
    if (!policy.autoApprove.includes("plan_confirm")) return false;

    const rawCorpus = [
      plan.plan.goal,
      ...plan.plan.steps,
      ...plan.plan.risks,
      ...plan.plan.assumptions,
      ...plan.plan.acceptanceCriteria,
      ...plan.plan.affectedFiles,
      plan.specMd,
    ].join("\n");
    const corpus = rawCorpus.replace(DEFERRED_MERGE_CLAUSE_RE, "[deferred-merge-gate]");
    for (const pattern of IRREVERSIBLE_PLAN_PATTERNS) {
      if (pattern.test(corpus)) {
        return false;
      }
    }
    // Fail closed if any action explicitly listed in policy.mustPause appears in the plan text.
    for (const pausedAction of policy.mustPause) {
      const normalized = pausedAction.trim();
      if (!normalized || normalized === "plan_confirm") continue;
      const rawRe = new RegExp(`\\b${escapeRegExp(normalized)}\\b`, "i");
      const spaced = normalized.replaceAll("_", "\\s+");
      const spacedRe = new RegExp(`\\b${spaced}\\b`, "i");
      if (rawRe.test(corpus) || spacedRe.test(corpus)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Evaluates whether an omp `extension_ui_request` tool approval prompt can be
   * safely auto-approved (single-call ONLY, never session-cached) under a run's
   * active `AutonomyPolicy`. Fails closed on any missing policy, `ask` form,
   * unknown tool, or irreversible/must_pause command pattern.
   */
  evaluateToolApproval(
    policy: AutonomyPolicy | null | undefined,
    input: { role: AgentRole; frame: RpcExtensionUiRequestFrame },
  ): ToolApprovalEvaluation {
    if (!policy || policy.autoApprove.length === 0) {
      return { allow: false, reason: "No autonomous auto_approve policy active", toolName: null };
    }
    if (input.frame.method === "ask" || input.frame.approval === false) {
      return { allow: false, reason: "Interactive UI prompt requires human response", toolName: null };
    }

    const title = typeof input.frame.title === "string" ? input.frame.title : "";
    const message = typeof input.frame.message === "string" ? input.frame.message : "";
    const combined = `${title}\n${message}`.trim();
    const match = /Allow tool:\s*([a-z0-9_-]+)/i.exec(combined);
    const toolName = match?.[1]?.toLowerCase() ?? null;

    if (!toolName) {
      return { allow: false, reason: "Unable to identify tool name from approval prompt", toolName: null };
    }

    // Read-only built-in tools and kernel-validated host tools are safe under any active autonomous policy.
    if (Object.hasOwn(READONLY_BUILTIN_TOOLS, toolName)) {
      return {
        allow: true,
        reason: `Auto-approved read-only tool "${toolName}" under autonomy_policy`,
        toolName,
      };
    }
    if (Object.hasOwn(HOST_VALIDATED_TOOLS, toolName)) {
      return {
        allow: true,
        reason: `Auto-approved kernel-validated host tool "${toolName}" under autonomy_policy`,
        toolName,
      };
    }

    // Hard fail-closed guard on irreversible / destructive commands or arguments.
    for (const pattern of IRREVERSIBLE_TOOL_PATTERNS) {
      if (pattern.test(combined)) {
        return {
          allow: false,
          reason: `Blocked auto-approval for "${toolName}": matched irreversible pattern ${pattern.source}`,
          toolName,
        };
      }
    }
    for (const pausedAction of policy.mustPause) {
      const normalized = pausedAction.trim();
      if (!normalized || normalized === "plan_confirm") continue;
      const rawRe = new RegExp(`\\b${escapeRegExp(normalized)}\\b`, "i");
      const spacedRe = new RegExp(`\\b${normalized.replaceAll("_", "\\s+")}\\b`, "i");
      if (rawRe.test(combined) || spacedRe.test(combined)) {
        return {
          allow: false,
          reason: `Blocked auto-approval for "${toolName}": matched must_pause action "${normalized}"`,
          toolName,
        };
      }
    }

    const hasReversibleWorkApproval = policy.autoApprove.some((a) =>
      Object.hasOwn(REVERSIBLE_WORK_POLICIES, a),
    );
    if (Object.hasOwn(EDIT_BUILTIN_TOOLS, toolName)) {
      if (input.role === "verifier") {
        return { allow: false, reason: "INV-4: verifier cannot auto-approve edit/write tools", toolName };
      }
      if (hasReversibleWorkApproval) {
        return {
          allow: true,
          reason: `Auto-approved reversible edit tool "${toolName}" under autonomy_policy`,
          toolName,
        };
      }
      return { allow: false, reason: `Autonomy policy does not authorize "${toolName}"`, toolName };
    }

    if (Object.hasOwn(EXEC_BUILTIN_TOOLS, toolName)) {
      const allowedForRole =
        hasReversibleWorkApproval ||
        (input.role === "verifier" && policy.autoApprove.includes("blind_review"));
      if (allowedForRole) {
        return {
          allow: true,
          reason: `Auto-approved single-call "${toolName}" under autonomy_policy`,
          toolName,
        };
      }
      return { allow: false, reason: `Autonomy policy does not authorize "${toolName}"`, toolName };
    }

    return {
      allow: false,
      reason: `Unrecognized tool "${toolName}" requires human approval`,
      toolName,
    };
  }

  evaluateFixRound(
    policy: AutonomyPolicy | null | undefined,
    nextRound: number,
  ): { exceeded: boolean; maxFixRounds: number } {
    const maxFixRounds =
      policy && typeof policy.maxFixRounds === "number" && policy.maxFixRounds > 0
        ? policy.maxFixRounds
        : DEFAULT_MAX_FIX_ROUNDS;
    return {
      exceeded: nextRound > maxFixRounds,
      maxFixRounds,
    };
  }

  async parkDecision(input: ParkDecisionInput): Promise<ParkedDecisionResult> {
    const options =
      input.options && input.options.length > 0
        ? input.options
        : ["Approve", "Defer", "Reject"];

    const decision = input.workspace.db.createDecision({
      workspaceSlug: input.workspace.workdir.slug,
      runId: input.runId ?? null,
      roomId: input.roomId ?? null,
      playbookId: input.playbookId ?? null,
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      pick: input.pick ?? options[0] ?? null,
      evidence: input.evidence ?? [],
      risk: input.risk ?? null,
      options,
    });

    this.eventBus.emit({
      type: "decision.created",
      decision,
      timestamp: Date.now(),
    });

    await this.notifyDecisionRooms(input.workspace, decision);

    return {
      ok: true,
      parked: true,
      status: "parked_for_human",
      decisionId: decision.id,
      decision,
    };
  }

  resolveDecision(
    decisionId: string,
    input: {
      option: string;
      note?: string;
      actor?: string;
      status?: "resolved" | "dismissed";
      workspaceSlug?: string;
    },
  ): PendingDecisionRecord {
    const found = this.workspaceManager.findDecisionOwner(decisionId);
    if (!found) {
      throw new Error(`Pending decision not found: ${decisionId}`);
    }
    const { workspace, decision } = found;
    if (input.workspaceSlug && workspace.workdir.slug !== input.workspaceSlug) {
      const err = new Error(
        `Decision ${decisionId} belongs to workspace "${workspace.workdir.slug}", not "${input.workspaceSlug}"`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 403;
      (err as Error & { statusCode?: number; code?: string }).code = "DECISION_WORKSPACE_MISMATCH";
      throw err;
    }
    if (decision.status !== "open") {
      const err = new Error(
        `Decision ${decisionId} is already ${decision.status} (chosenOption=${decision.chosenOption ?? "none"})`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
      (err as Error & { statusCode?: number; code?: string }).code = "DECISION_ALREADY_RESOLVED";
      throw err;
    }

    const option = input.option.trim();
    if (!option) {
      const err = new Error("Decision resolution requires a non-empty option");
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { statusCode?: number; code?: string }).code = "INVALID_DECISION_OPTION";
      throw err;
    }
    if (decision.options.length > 0 && !decision.options.includes(option)) {
      const err = new Error(
        `Invalid decision option "${option}"; allowed options: ${decision.options.join(", ")}`,
      );
      (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
      (err as Error & { statusCode?: number; code?: string }).code = "INVALID_DECISION_OPTION";
      throw err;
    }

    const resolved = workspace.db.resolveDecision(decisionId, {
      option,
      note: input.note,
      status: input.status ?? "resolved",
    });
    if (!resolved) {
      throw new Error(`Failed to resolve decision: ${decisionId}`);
    }

    // B5: When a retry_exhausted decision is resolved with "Reset fix counter and retry",
    // reset runs.fix_rounds to 0 so the next resumeSession proceeds cleanly.
    if (
      resolved.status === "resolved" &&
      resolved.kind === "retry_exhausted" &&
      resolved.runId &&
      resolved.chosenOption === "Reset fix counter and retry"
    ) {
      workspace.db.patchRun(resolved.runId, { fixRounds: 0 });
    }

    // Always record a human intervention audit trail targeting the workspace director
    // (or active coder/chat fallback) so director observes BOTH run-scoped and non-run decisions.
    const run = resolved.runId ? workspace.db.getRun(resolved.runId) : null;
    const targetSessionId =
      workspace.workdir.directorSessionId ??
      run?.coderSessionId ??
      workspace.workdir.chatSessionId;
    const now = Date.now();
    workspace.db.insertHumanIntervention({
      id: `hi_${randomUUID().slice(0, 12)}`,
      sessionId: targetSessionId,
      kind: resolved.kind === "plan_confirm" ? "plan_confirm" : "approval",
      payload: {
        decisionId: resolved.id,
        decisionKind: resolved.kind,
        runId: resolved.runId,
        title: resolved.title,
      },
      decision: {
        option: resolved.chosenOption,
        note: resolved.resolutionNote,
        status: resolved.status,
      },
      actor: input.actor ?? "human",
      createdAt: now,
      resolvedAt: now,
      consumedByDirectorAt: null,
    });

    this.eventBus.emit({
      type: "decision.resolved",
      decision: resolved,
      timestamp: Date.now(),
    });
    return resolved;
  }

  listDecisions(filter?: {
    status?: "open" | "resolved" | "dismissed" | "all";
    workspaceSlug?: string;
    runId?: string;
  }): PendingDecisionRecord[] {
    const workspaces = filter?.workspaceSlug
      ? [this.workspaceManager.getWorkspaceBySlug(filter.workspaceSlug)].filter(
          (w): w is MountedWorkspace => w !== null,
        )
      : this.workspaceManager.listWorkspaces();
    const out: PendingDecisionRecord[] = [];
    for (const ws of workspaces) {
      out.push(
        ...ws.db.listDecisions({
          status: filter?.status ?? "open",
          ...(filter?.workspaceSlug ? { workspaceSlug: filter.workspaceSlug } : {}),
          ...(filter?.runId ? { runId: filter.runId } : {}),
        }),
      );
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private async notifyDecisionRooms(
    workspace: MountedWorkspace,
    decision: PendingDecisionRecord,
  ): Promise<void> {
    const targetRoomIds = new Set<string>();
    if (decision.roomId && this.roomBus.getRoom(decision.roomId)) {
      targetRoomIds.add(decision.roomId);
    } else {
      const wsDirect = `room_direct_${workspace.workdir.slug}`;
      if (this.roomBus.getRoom(wsDirect)) {
        targetRoomIds.add(wsDirect);
      }
    }
    const homeDirect = "room_direct_home";
    if (this.roomBus.getRoom(homeDirect)) {
      targetRoomIds.add(homeDirect);
    }

    const body = [
      `[Decision Parked] ${decision.title} (${decision.kind})`,
      decision.summary,
      decision.pick ? `Recommended: ${decision.pick}` : null,
      decision.options.length > 0 ? `Options: ${decision.options.join(" | ")}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    for (const roomId of targetRoomIds) {
      const found = this.roomBus.getRoom(roomId);
      if (!found || found.room.archivedAt !== null) continue;
      await this.roomBus
        .postMessage({
          roomId,
          senderKind: "system",
          senderId: "kernel",
          messageType: "decision",
          mentions: [],
          body,
          structuredPayload: {
            kind: "pending_decision_card",
            decision,
          },
          hopCount: found.room.maxHops, // Informational decision card; never triggers agent echo loop.
        })
        .catch(() => {});
    }
  }
}
