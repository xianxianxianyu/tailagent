import { createHash } from "node:crypto";
import type { RpcHostToolDefinition } from "../omp-rpc-client.ts";
import type {
  AgentRole,
  DeliveryReport,
  PlanSpec,
  ReviewVerdict,
  VerifyVerdict,
} from "../types.ts";

/**
 * Deterministic canonical JSON serializer so SHA-256 plan_hash is invariant to key order.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`);
  return `{${entries.join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function computePlanHash(plan: PlanSpec): string {
  return sha256Hex(canonicalJsonStringify(plan));
}

function asStringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`Invalid field "${field}": expected array of strings`);
  }
  return value.map((v) => v.trim()).filter(Boolean);
}

export function validatePlanPayload(raw: Record<string, unknown>): {
  plan: PlanSpec;
  specMd: string;
  planHash: string;
} {
  if (typeof raw.goal !== "string" || raw.goal.trim().length === 0) {
    throw new Error('Plan validation failed: "goal" must be a non-empty string');
  }
  const steps = asStringArray(raw.steps, "steps");
  if (steps.length === 0) {
    throw new Error('Plan validation failed: "steps" must contain at least one concrete step');
  }
  const acceptanceCriteria = asStringArray(raw.acceptanceCriteria, "acceptanceCriteria");
  if (acceptanceCriteria.length === 0) {
    throw new Error(
      'Plan validation failed: "acceptanceCriteria" must contain at least one verifiable criterion',
    );
  }
  const plan: PlanSpec = {
    goal: raw.goal.trim(),
    nonGoals: asStringArray(raw.nonGoals, "nonGoals"),
    assumptions: asStringArray(raw.assumptions, "assumptions"),
    affectedFiles: asStringArray(raw.affectedFiles, "affectedFiles"),
    steps,
    acceptanceCriteria,
    risks: asStringArray(raw.risks, "risks"),
    estimatedComplexity:
      typeof raw.estimatedComplexity === "string" && raw.estimatedComplexity.trim()
        ? raw.estimatedComplexity.trim()
        : "small",
  };
  const specMd =
    typeof raw.specMd === "string" && raw.specMd.trim()
      ? raw.specMd.trim()
      : [
          `# Plan: ${plan.goal}`,
          "",
          "## Affected Files",
          ...plan.affectedFiles.map((f) => `- ${f}`),
          "",
          "## Steps",
          ...plan.steps.map((s, idx) => `${idx + 1}. ${s}`),
          "",
          "## Acceptance Criteria",
          ...plan.acceptanceCriteria.map((c) => `- [ ] ${c}`),
        ].join("\n");
  const planHash = computePlanHash(plan);
  return { plan, specMd, planHash };
}

export function validateReviewPayload(raw: Record<string, unknown>): ReviewVerdict {
  if (raw.verdict !== "pass" && raw.verdict !== "request_changes") {
    throw new Error('Review validation failed: "verdict" must be "pass" or "request_changes"');
  }
  const blockingFindings = Array.isArray(raw.blockingFindings) ? raw.blockingFindings : [];
  const nonBlockingNotes = Array.isArray(raw.nonBlockingNotes) ? raw.nonBlockingNotes : [];
  if (raw.verdict === "request_changes" && blockingFindings.length === 0) {
    throw new Error(
      'Review validation failed: "request_changes" requires at least one blocking finding',
    );
  }
  return {
    verdict: raw.verdict,
    blockingFindings,
    nonBlockingNotes,
  };
}

export function validateVerifyPayload(raw: Record<string, unknown>): VerifyVerdict {
  if (raw.verdict !== "pass" && raw.verdict !== "fail") {
    throw new Error('Verify validation failed: "verdict" must be "pass" or "fail"');
  }
  if (!Array.isArray(raw.checks) || raw.checks.length === 0) {
    throw new Error('Verify validation failed: "checks" must be a non-empty array of executed commands');
  }
  const checks = raw.checks.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`Verify validation failed: checks[${idx}] must be an object`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.criterion !== "string" || !obj.criterion.trim()) {
      throw new Error(`Verify validation failed: checks[${idx}].criterion required`);
    }
    if (typeof obj.command !== "string" || !obj.command.trim()) {
      throw new Error(`Verify validation failed: checks[${idx}].command required`);
    }
    if (typeof obj.exitCode !== "number") {
      throw new Error(`Verify validation failed: checks[${idx}].exitCode must be a number`);
    }
    if (typeof obj.passed !== "boolean") {
      throw new Error(`Verify validation failed: checks[${idx}].passed must be a boolean`);
    }
    return {
      criterion: obj.criterion.trim(),
      command: obj.command.trim(),
      exitCode: obj.exitCode,
      evidenceSummary:
        typeof obj.evidenceSummary === "string" ? obj.evidenceSummary : "",
      passed: obj.passed,
    };
  });

  if (raw.verdict === "pass" && checks.some((c) => !c.passed || c.exitCode !== 0)) {
    throw new Error(
      'Verify validation failed: verdict cannot be "pass" when any check has passed=false or exitCode!=0',
    );
  }
  return {
    verdict: raw.verdict,
    checks,
  };
}

export function validateDeliveryPayload(raw: Record<string, unknown>): DeliveryReport {
  if (typeof raw.summary !== "string" || !raw.summary.trim()) {
    throw new Error('Delivery validation failed: "summary" must be a non-empty string');
  }
  return {
    summary: raw.summary.trim(),
    commits: asStringArray(raw.commits, "commits"),
    changedFiles: asStringArray(raw.changedFiles, "changedFiles"),
    checksRun: asStringArray(raw.checksRun, "checksRun"),
    artifactUris: asStringArray(raw.artifactUris, "artifactUris"),
    openRisks: asStringArray(raw.openRisks, "openRisks"),
  };
}

/**
 * Compact L3 host tools per role — EVERY tool sets loadMode: "essential"
 * (per Phase 0 Probe 3 so tools remain top-level even when bash is enabled).
 */
export function getHostToolsForRole(role: AgentRole): RpcHostToolDefinition[] {
  switch (role) {
    case "chat":
      return [
        {
          name: "submit_intent",
          label: "Submit Intent",
          description:
            "Forward a distilled task, code change, research request, or plan change to this workspace's director brain.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string", description: "Short task title" },
              intent: { type: "string", description: "Clear, self-contained intent summary" },
              roomId: { type: "string", description: "Optional originating Room ID" },
            },
            required: ["title", "intent"],
          },
        },
        {
          name: "room_post",
          label: "Post to Room",
          description: "Post a message into a Room (optionally mentioning participants).",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              roomId: { type: "string" },
              body: { type: "string" },
              mentions: { type: "array", items: { type: "string" } },
            },
            required: ["roomId", "body"],
          },
        },
        {
          name: "list_workspaces",
          label: "List Workspaces",
          description: "List mounted workspaces and their slugs/status.",
          loadMode: "essential",
          parameters: { type: "object", properties: {} },
        },
      ];

    case "director":
      return [
        {
          name: "spawn_session",
          label: "Spawn Session",
          description:
            "Spawn a specialized brain/hand session (planner, researcher, coder, reviewer, verifier) for a run.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              runId: { type: "string" },
              role: {
                type: "string",
                enum: ["planner", "researcher", "coder", "reviewer", "verifier"],
              },
              title: { type: "string" },
              prompt: { type: "string", description: "Scoped instructions and acceptance criteria" },
              planId: { type: "string", description: "Required for coder/reviewer/verifier" },
              planHash: { type: "string", description: "Required approved plan_hash for coder" },
            },
            required: ["runId", "role", "prompt"],
          },
        },
        {
          name: "resume_session",
          label: "Resume Session",
          description:
            "Send a follow-up task to an existing non-blind session (e.g., coder fixing review findings).",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              prompt: { type: "string" },
            },
            required: ["sessionId", "prompt"],
          },
        },
        {
          name: "steer_session",
          label: "Steer Session",
          description: "Inject a live steering instruction into a running session.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              message: { type: "string" },
            },
            required: ["sessionId", "message"],
          },
        },
        {
          name: "open_brain_room",
          label: "Open Brain Room",
          description:
            "Open a Brain-to-Brain Room with another brain (e.g. Home.researcher or another workspace's director).",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string" },
              targetSessionIds: { type: "array", items: { type: "string" } },
              initialMessage: { type: "string" },
            },
            required: ["name", "targetSessionIds", "initialMessage"],
          },
        },
        {
          name: "request_plan_confirm",
          label: "Request Plan Confirmation",
          description: "Send a drafted plan to the human for explicit approval locking its plan_hash.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              planId: { type: "string" },
              summary: { type: "string" },
            },
            required: ["planId"],
          },
        },
        {
          name: "merge_and_archive",
          label: "Merge and Archive",
          description:
            "Deterministically merge a verified run's worktree branch, write archive entry, release lock, and report to chat.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              runId: { type: "string" },
              summary: { type: "string" },
              decisions: { type: "array", items: { type: "string" } },
            },
            required: ["runId", "summary"],
          },
        },
        {
          name: "record_caselaw",
          label: "Record Case Law",
          description: "Record or increment a reusable lesson in case_law (deduped by case_id + run_id).",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              caseId: { type: "string" },
              runId: { type: "string" },
              patternTitle: { type: "string" },
              symptom: { type: "string" },
              ruleMd: { type: "string" },
            },
            required: ["caseId", "runId", "patternTitle", "symptom", "ruleMd"],
          },
        },
      ];

    case "planner":
      return [
        {
          name: "submit_plan",
          label: "Submit Plan",
          description: "Submit the validated engineering Plan JSON and compute its immutable SHA-256 plan_hash.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              goal: { type: "string" },
              nonGoals: { type: "array", items: { type: "string" } },
              assumptions: { type: "array", items: { type: "string" } },
              affectedFiles: { type: "array", items: { type: "string" } },
              steps: { type: "array", items: { type: "string" } },
              acceptanceCriteria: { type: "array", items: { type: "string" } },
              risks: { type: "array", items: { type: "string" } },
              estimatedComplexity: { type: "string" },
              specMd: { type: "string" },
            },
            required: ["goal", "steps", "acceptanceCriteria"],
          },
        },
      ];

    case "researcher":
      return [
        {
          name: "write_research_artifact",
          label: "Write Research Artifact",
          description:
            "Write a scratch research file strictly inside this run's artifacts directory (relative path only).",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              filename: {
                type: "string",
                description: "Relative path under runs/<runId>/artifacts/",
              },
              content: { type: "string" },
            },
            required: ["filename", "content"],
          },
        },
        {
          name: "submit_research",
          label: "Submit Research",
          description: "Persist the cited research report and structured sources into the run's artifact directory.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              summary: { type: "string" },
              reportMd: { type: "string" },
              sources: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    title: { type: "string" },
                    url: { type: "string" },
                    note: { type: "string" },
                  },
                },
              },
            },
            required: ["summary", "reportMd"],
          },
        },
      ];

    case "reviewer":
      return [
        {
          name: "submit_review",
          label: "Submit Review",
          description: "Submit the blind code/plan review verdict.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              verdict: { type: "string", enum: ["pass", "request_changes"] },
              blockingFindings: { type: "array", items: {} },
              nonBlockingNotes: { type: "array", items: {} },
            },
            required: ["verdict", "blockingFindings", "nonBlockingNotes"],
          },
        },
      ];

    case "verifier":
      return [
        {
          name: "submit_verify",
          label: "Submit Verification",
          description: "Submit objective verification results for every acceptance criterion.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              verdict: { type: "string", enum: ["pass", "fail"] },
              checks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    criterion: { type: "string" },
                    command: { type: "string" },
                    exitCode: { type: "number" },
                    evidenceSummary: { type: "string" },
                    passed: { type: "boolean" },
                  },
                  required: ["criterion", "command", "exitCode", "evidenceSummary", "passed"],
                },
              },
            },
            required: ["verdict", "checks"],
          },
        },
      ];

    case "coder":
      return [
        {
          name: "submit_delivery",
          label: "Submit Delivery",
          description: "Deliver completed, verified changes from your assigned git worktree.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              summary: { type: "string" },
              commits: { type: "array", items: { type: "string" } },
              changedFiles: { type: "array", items: { type: "string" } },
              checksRun: { type: "array", items: { type: "string" } },
              artifactUris: { type: "array", items: { type: "string" } },
              openRisks: { type: "array", items: { type: "string" } },
            },
            required: ["summary", "changedFiles", "checksRun"],
          },
        },
      ];

    default:
      return [];
  }
}
