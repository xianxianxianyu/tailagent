import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
 * Matches optional git global options (`-C <dir>`, `-c <k=v>`, `--git-dir=...`, `--work-tree=...`,
 * `--no-pager`, etc.) between `git` and its subcommand with linear-time disjoint alternatives.
 */
const GIT_PREFIX = String.raw`\bgit(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree)(?:=\S+|\s+\S+)|--(?!git-dir\b|work-tree\b)[a-z][a-z0-9-]*(?:=\S+)?))*`;

/**
 * Matches `rm` invoked with both recursive (`-r` / `--recursive`) and force (`-f` / `--force`)
 * flags in combined, split, or long form within the same shell command segment.
 */
const RM_RECURSIVE_FORCE_RE =
  /\brm\b(?=[^\n;&|]*\s(?:-[a-z]*r[a-z]*|--recursive)\b)(?=[^\n;&|]*\s(?:-[a-z]*f[a-z]*|--force)\b)/i;

/**
 * Matches explicit non-execution / safety-gate references to `merge_to_main`
 * (e.g. "parking `merge_to_main` into `pending_decisions`", "do not merge to main")
 * so reversible overnight plans that mention the merge gate do not false-positive
 * while actual merge/push/deploy plans still fail closed.
 * Guarded by `PRECEDING_NEGATION_RE` so double-negations ("do not defer merge_to_main",
 * "never skip merge to main") are NOT stripped.
 */
const DEFERRED_MERGE_CLAUSE_RE =
  /\b(?:park(?:ing|ed)?|defer(?:ring|red)?|pause(?:d|ing)?|gate(?:d|ing)?|block(?:ed|ing)?|forbid(?:s|ding|den)?|avoid(?:s|ing)?|skip(?:s|ping|ped)?|do\s+not|don't|never|without|await(?:s|ing)?\s+(?:human\s+|morning\s+)?(?:sign-off|approval)\s+(?:for|on|before))\s+["'`*()]{0,6}(?:directly\s+)?(?:merge_to_main|merg(?:e|ing)\s+(?:to|into)\s+(?:the\s+)?(?:main|master))\b/gi;

const PRECEDING_NEGATION_RE =
  /(?:^|[\s,.;:(\[])(?:not|never|no|don't|doesn't|didn't|won't|can't|cannot|shouldn't|wouldn't|mustn't|without|bypass(?:ing)?|override|overriding|ignore|ignoring|disable|disabling|skip(?:ping)?)(?:\s+(?:to|ever|actually|merely|just))?\s*$/i;

function stripUnnegatedDeferredMergeClauses(text: string): string {
  return text.replace(DEFERRED_MERGE_CLAUSE_RE, (match, offset: number, full: string) => {
    const prefix = full.slice(Math.max(0, offset - 64), offset);
    if (PRECEDING_NEGATION_RE.test(prefix)) {
      return match;
    }
    return "[deferred-merge-gate]";
  });
}

const IRREVERSIBLE_PLAN_PATTERNS: RegExp[] = [
  new RegExp(`${GIT_PREFIX}\\s+(?:push|merge)\\b`, "i"),
  new RegExp(`${GIT_PREFIX}\\s+(?:checkout|switch)\\s+(?:-[bBcC]\\s+)?(?:main|master)\\b`, "i"),
  /\bgit_push\b/i,
  /\bmerge_to_main\b/i,
  /\bmerg(?:e|es|ed|ing)\b[\s\S]{0,80}\b(?:to|into)\s+(?:the\s+)?(?:main|master)\b/i,
  /\b(?:deploy|redeploy)\b/i,
  /\bkubectl\s+(?:apply|delete|rollout|patch)\b/i,
  /\bterraform\s+(?:apply|destroy)\b/i,
  /\bhelm\s+(?:install|upgrade|uninstall|rollback)\b/i,
  /\b(?:npm|pnpm|yarn|cargo|twine|gem)\s+publish\b/i,
  /\b(?:drop|truncate)\s+(?:table|database|schema|index)\b/i,
  /\bdelete_data\b/i,
  /\bdelete\b[^\n]{0,80}\b(?:prod|production|table|tables|database|databases|records|rows|users|data)\b/i,
  RM_RECURSIVE_FORCE_RE,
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
};

const IRREVERSIBLE_TOOL_PATTERNS: RegExp[] = [
  ...IRREVERSIBLE_PLAN_PATTERNS,
  new RegExp(`${GIT_PREFIX}\\s+branch\\b[^\\n;&|]*\\s(?:-[a-zA-Z]*[fD][a-zA-Z]*|--force|--delete)\\b`, "i"),
  new RegExp(`${GIT_PREFIX}\\s+checkout\\b[^\\n;&|]*\\s-B\\b`, "i"),
  new RegExp(`${GIT_PREFIX}\\s+update-ref\\b`, "i"),
  new RegExp(`${GIT_PREFIX}\\s+reset\\b[^\\n;&|]*\\s--hard\\b`, "i"),
  new RegExp(`${GIT_PREFIX}\\s+clean\\b[^\\n;&|]*\\s(?:-[a-z]*f|--force\\b)`, "i"),
  /\bln\b/i,
  /\bgh\s+(?:pr\s+merge|release\s+create|repo\s+delete)\b/i,
];

const NETWORK_EGRESS_TOOL_RE = /\b(?:curl|wget|ssh|scp|rsync|nc|ncat)\b/i;

const VERIFIER_MUTATING_BASH_PATTERNS: RegExp[] = [
  new RegExp(
    `${GIT_PREFIX}\\s+(?:commit|add|apply|checkout|switch|reset|clean|merge|rebase|push|update-ref|cherry-pick|tag|stash|rm|mv|revert|am)\\b`,
    "i",
  ),
  // Allow strictly read-only `git branch` queries (`--show-current`, `--list`, `-a`, `-r`, `-v`, `-vv`,
  // or bare `git branch` at command boundary); deny creating, deleting, renaming, or force-moving branches.
  new RegExp(
    `${GIT_PREFIX}\\s+branch\\b(?!(?:\\s+(?:--show-current|--list|--all|--remotes|--verbose|--no-color|--color(?:=\\S+)?|-[arv]+))*(?:\\s*(?:$|\\r?\\n|&&|\\|\\||;|\\|)))`,
    "i",
  ),
  /\b(?:rm|mv|cp|ln|chmod|chown|tee|truncate|patch)\b/i,
  /\bsed\b[^\n;&|]*(?:\s-[a-z]*i|\s--in-place\b)/i,
  /\bperl\b[^\n;&|]*\s-[a-z]*i/i,
  NETWORK_EGRESS_TOOL_RE,
];

function hasShellOutputRedirection(text: string): boolean {
  // Strip harmless fd duplications (e.g. `2>&1`) and `/dev/null` sinks before checking for `>` / `>>`.
  const cleaned = text
    .replace(/\b\d*>&\s*(?:\d+|-)\b/g, " ")
    .replace(/\b\d*>\s*\/dev\/null\b/g, " ");
  return /(?<![=-])>/.test(cleaned);
}

function resolveRealPrefixSync(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    // Walk upward until an existing ancestor is found, realpath it, and append remaining segments.
    const trailing: string[] = [];
    let current = abs;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return abs;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = realpathSync(current);
        return path.join(realParent, ...trailing);
      } catch {
        // continue walking up
      }
    }
  }
}

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("`") && trimmed.endsWith("`"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractEditTargetPaths(title: string, message: string): string[] {
  const found: string[] = [];
  const pushPath = (raw: string | undefined) => {
    if (!raw) return;
    const cleaned = stripWrappingQuotes(raw);
    if (cleaned) found.push(cleaned);
  };

  // Drop line 1 (`Allow tool: ...`) from title before scanning headers.
  const firstNl = title.indexOf("\n");
  const titleRest = firstNl === -1 ? "" : title.slice(firstNl + 1);
  const combined = [titleRest, message].filter(Boolean).join("\n");
  const lines = combined.split(/\r?\n/);

  let inBodySection = false;
  for (const line of lines) {
    if (/^(?:Content|Diff|Folder):/i.test(line)) {
      inBodySection = true;
      continue;
    }
    if (!inBodySection) {
      const singleMatch = /^(?:Path|File|Target):\s*(.+)$/i.exec(line);
      if (singleMatch?.[1]) {
        pushPath(singleMatch[1]);
        continue;
      }
      const multiMatch = /^(?:Paths|Files):\s*(.+)$/i.exec(line);
      if (multiMatch?.[1]) {
        for (const item of multiMatch[1].split(",")) {
          pushPath(item);
        }
        continue;
      }
      const argsMatch = /^Arguments:\s*(\{[\s\S]*\})\s*$/i.exec(line);
      if (argsMatch?.[1]) {
        try {
          const parsed = JSON.parse(argsMatch[1]) as Record<string, unknown>;
          for (const key of ["path", "file", "filePath", "target"]) {
            if (typeof parsed[key] === "string") pushPath(parsed[key] as string);
          }
          if (Array.isArray(parsed.paths)) {
            for (const p of parsed.paths) {
              if (typeof p === "string") pushPath(p);
            }
          }
          if (typeof parsed.input === "string") {
            for (const openMatch of parsed.input.matchAll(/^@@:open\s+(.+)$/gm)) {
              pushPath(openMatch[1]);
            }
          }
        } catch {
          // fall through to regex extraction below
        }
      }
      const openLine = /^@@:open\s+(.+)$/.exec(line);
      if (openLine?.[1]) {
        pushPath(openLine[1]);
      }
    }
  }

  if (found.length === 0) {
    for (const m of combined.matchAll(/@@:open\s+([^\\"\r\n]+)/g)) {
      pushPath(m[1]);
    }
    for (const m of combined.matchAll(/"(?:path|file|filePath|target)"\s*:\s*"([^"]+)"/g)) {
      pushPath(m[1]);
    }
  }

  return uniqueStrings(found);
}

function isEditPathContained(
  rawPath: string,
  workdirPath?: string | null,
  runDir?: string | null,
): boolean {
  if (!rawPath || rawPath.includes("\0")) return false;
  const expanded =
    rawPath === "~"
      ? os.homedir()
      : rawPath.startsWith("~/") || rawPath.startsWith("~\\")
        ? path.join(os.homedir(), rawPath.slice(2))
        : rawPath;

  const allowedRoots: string[] = [];
  if (workdirPath && workdirPath.trim()) {
    allowedRoots.push(resolveRealPrefixSync(workdirPath));
  }
  if (runDir && runDir.trim()) {
    allowedRoots.push(resolveRealPrefixSync(path.join(runDir, "artifacts")));
  }

  if (allowedRoots.length === 0) {
    // Without caller roots, reject absolute paths and any `..` traversal.
    if (path.isAbsolute(expanded)) return false;
    const rel = path.relative("/__tailagent_root__", path.resolve("/__tailagent_root__", expanded));
    return rel !== ".." && !rel.startsWith(`..${path.sep}`);
  }

  const baseForRelative = workdirPath && workdirPath.trim() ? allowedRoots[0]! : allowedRoots[0]!;
  const candidateAbs = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(baseForRelative, expanded);

  // Reject writing directly through an existing symlink leaf.
  try {
    const lst = lstatSync(candidateAbs);
    if (lst.isSymbolicLink()) return false;
  } catch {
    // Non-existent target is fine as long as its real prefix stays within an allowed root.
  }

  const realCandidate = resolveRealPrefixSync(candidateAbs);
  return allowedRoots.some(
    (root) => realCandidate === root || realCandidate.startsWith(root + path.sep),
  );
}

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
    const corpus = stripUnnegatedDeferredMergeClauses(rawCorpus);
    for (const pattern of IRREVERSIBLE_PLAN_PATTERNS) {
      if (pattern.test(corpus)) {
        return false;
      }
    }
    // Fail closed if any action explicitly listed in policy.mustPause appears in the plan text.
    for (const pausedAction of policy.mustPause) {
      const normalized = pausedAction.trim();
      if (!normalized || normalized === "plan_confirm") continue;
      const escaped = escapeRegExp(normalized);
      const rawRe = new RegExp(`\\b${escaped}\\b`, "i");
      const spacedRe = new RegExp(`\\b${escaped.replaceAll("_", "\\s+")}\\b`, "i");
      if (rawRe.test(corpus) || spacedRe.test(corpus)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Evaluates whether an omp `extension_ui_request` tool approval prompt can be
   * safely auto-approved (single-call ONLY, never session-cached) under a run's
   * active `AutonomyPolicy`. Fails closed on any missing policy, non-approval frame,
   * unknown tool, `INV-4` verifier mutation, out-of-bounds edit path, or
   * irreversible/`must_pause` command pattern.
   */
  evaluateToolApproval(
    policy: AutonomyPolicy | null | undefined,
    input: {
      role: AgentRole;
      frame: RpcExtensionUiRequestFrame;
      workdirPath?: string | null;
      runDir?: string | null;
    },
  ): ToolApprovalEvaluation {
    if (!policy || policy.autoApprove.length === 0) {
      return { allow: false, reason: "No autonomous auto_approve policy active", toolName: null };
    }
    if (
      input.frame.approval !== true ||
      (input.frame.method !== "select" && input.frame.method !== "confirm")
    ) {
      return { allow: false, reason: "Interactive UI prompt requires human response", toolName: null };
    }

    const title = typeof input.frame.title === "string" ? input.frame.title : "";
    const message = typeof input.frame.message === "string" ? input.frame.message : "";
    // Parse tool name strictly from the anchored first line of `frame.title` (never `frame.message`).
    const match = /^Allow tool:\s*([a-z0-9_-]+)(?:\r?\n|$)/i.exec(title);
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

    const hasReversibleWorkApproval = policy.autoApprove.some((a) =>
      Object.hasOwn(REVERSIBLE_WORK_POLICIES, a),
    );
    if (Object.hasOwn(EDIT_BUILTIN_TOOLS, toolName)) {
      if (input.role === "verifier") {
        return { allow: false, reason: "INV-4: verifier cannot auto-approve edit/write tools", toolName };
      }
      if (!hasReversibleWorkApproval) {
        return { allow: false, reason: `Autonomy policy does not authorize "${toolName}"`, toolName };
      }
      const targetPaths = extractEditTargetPaths(title, message);
      if (targetPaths.length === 0) {
        return {
          allow: false,
          reason: `Blocked auto-approval for "${toolName}": unable to verify target path containment`,
          toolName,
        };
      }
      for (const targetPath of targetPaths) {
        if (!isEditPathContained(targetPath, input.workdirPath, input.runDir)) {
          return {
            allow: false,
            reason: `Blocked auto-approval for "${toolName}": path "${targetPath}" escapes allowed worktree/artifacts roots`,
            toolName,
          };
        }
      }
      return {
        allow: true,
        reason: `Auto-approved confined reversible edit tool "${toolName}" under autonomy_policy`,
        toolName,
      };
    }

    if (Object.hasOwn(EXEC_BUILTIN_TOOLS, toolName)) {
      const combined = `${title}\n${message}`.trim();
      const firstNl = title.indexOf("\n");
      const commandBody = [firstNl === -1 ? "" : title.slice(firstNl + 1), message]
        .filter(Boolean)
        .join("\n");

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
      if (
        policy.mustPause.includes("external_action") &&
        NETWORK_EGRESS_TOOL_RE.test(commandBody)
      ) {
        return {
          allow: false,
          reason: `Blocked auto-approval for "${toolName}": network egress restricted by must_pause external_action`,
          toolName,
        };
      }
      for (const pausedAction of policy.mustPause) {
        const normalized = pausedAction.trim();
        if (!normalized || normalized === "plan_confirm") continue;
        const escaped = escapeRegExp(normalized);
        const rawRe = new RegExp(`\\b${escaped}\\b`, "i");
        const spacedRe = new RegExp(`\\b${escaped.replaceAll("_", "\\s+")}\\b`, "i");
        if (rawRe.test(combined) || spacedRe.test(combined)) {
          return {
            allow: false,
            reason: `Blocked auto-approval for "${toolName}": matched must_pause action "${normalized}"`,
            toolName,
          };
        }
      }

      if (input.role === "verifier") {
        if (!policy.autoApprove.includes("blind_review") && !hasReversibleWorkApproval) {
          return { allow: false, reason: `Autonomy policy does not authorize "${toolName}" for verifier`, toolName };
        }
        if (hasShellOutputRedirection(commandBody)) {
          return {
            allow: false,
            reason: `INV-4: verifier cannot auto-approve shell redirection in "${toolName}"`,
            toolName,
          };
        }
        for (const pattern of VERIFIER_MUTATING_BASH_PATTERNS) {
          if (pattern.test(commandBody)) {
            return {
              allow: false,
              reason: `INV-4: verifier cannot auto-approve mutating bash command matching ${pattern.source}`,
              toolName,
            };
          }
        }
        return {
          allow: true,
          reason: `Auto-approved read-only verifier "${toolName}" under autonomy_policy`,
          toolName,
        };
      }

      if (hasReversibleWorkApproval) {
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
