import { createHash } from "node:crypto";
import type { RpcHostToolDefinition } from "../omp-rpc-client.ts";
import type {
  AgentRole,
  DeliveryReport,
  MediaDeliveryReport,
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

export function validateMediaPayload(raw: Record<string, unknown>): MediaDeliveryReport {
  if (typeof raw.summary !== "string" || !raw.summary.trim()) {
    throw new Error('Media delivery validation failed: "summary" must be a non-empty string');
  }
  const artifactUris = asStringArray(raw.artifactUris, "artifactUris");
  const primaryVideoUri =
    typeof raw.primaryVideoUri === "string" && raw.primaryVideoUri.trim()
      ? raw.primaryVideoUri.trim()
      : undefined;
  const slideCount =
    typeof raw.slideCount === "number" && Number.isFinite(raw.slideCount)
      ? Math.max(0, Math.floor(raw.slideCount))
      : undefined;
  const verifiedHold =
    typeof raw.verifiedHold === "boolean" ? raw.verifiedHold : undefined;
  const fallbackReason =
    typeof raw.fallbackReason === "string" && raw.fallbackReason.trim()
      ? raw.fallbackReason.trim()
      : undefined;

  return {
    summary: raw.summary.trim(),
    artifactUris,
    ...(primaryVideoUri !== undefined ? { primaryVideoUri } : {}),
    ...(slideCount !== undefined ? { slideCount } : {}),
    ...(verifiedHold !== undefined ? { verifiedHold } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}

const MESSAGE_TOOL_SHARED_PARAMS = {
  type: "object",
  properties: {
    to: {
      type: "string",
      description:
        'Typed address: "room:<roomId>", or (director-only) "brain:<workspaceSlug>.<role>" / "chat:<workspaceSlug>"',
    },
    body: { type: "string", description: "Message body text" },
    mentions: { type: "array", items: { type: "string" } },
    kind: {
      type: "string",
      enum: ["chat", "intent", "trigger_event", "request", "question", "artifact_ref", "verdict", "decision"],
    },
    reply_to: { type: "string", description: "Optional message ID being replied to" },
    runId: { type: "string", description: "Optional run ID for brain_to_brain room scoping" },
  },
  required: ["to", "body"],
} as const;

const READ_MESSAGE_TOOL_SHARED_PARAMS = {
  type: "object",
  properties: {
    room_id: { type: "string", description: "Room ID to read from" },
    since_seq: { type: "number", description: "Read messages strictly after this monotonic seq" },
    limit: { type: "number", description: "Max messages to return (1-200, default 50)" },
    kind: {
      type: "string",
      enum: ["chat", "intent", "trigger_event", "request", "question", "artifact_ref", "verdict", "decision"],
    },
  },
  required: ["room_id"],
} as const;

/**
 * 4-Group Orthogonal POSIX-Style Host Tools per role (SPEC v1.2 §5.1).
 * EVERY tool sets loadMode: "essential" so tools remain top-level even when bash is enabled.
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
              playbookId: { type: "string", description: "Optional playbook ID to bind to this run" },
            },
            required: ["title", "intent"],
          },
        },
        {
          name: "open_room",
          label: "Open Room",
          description:
            'Open a new multi-workspace Human Room (chat is restricted to kind="multi_workspace").',
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string" },
              kind: { type: "string", enum: ["multi_workspace"] },
              participants: {
                type: "array",
                items: { type: "string" },
                description: 'Session IDs or typed addresses (e.g. "chat:repo-a", "human")',
              },
              maxHops: { type: "number" },
            },
            required: ["name", "kind"],
          },
        },
        {
          name: "message",
          label: "Send Room Message",
          description:
            'Post a message to a participant non-brain Room via typed address "room:<roomId>".',
          loadMode: "essential",
          parameters: { ...MESSAGE_TOOL_SHARED_PARAMS },
        },
        {
          name: "read_message",
          label: "Read Room Messages",
          description: "Read ordered messages from a participant non-brain Room using monotonic seq cursor.",
          loadMode: "essential",
          parameters: { ...READ_MESSAGE_TOOL_SHARED_PARAMS },
        },
        {
          name: "list_workspaces",
          label: "List Workspaces",
          description: "List mounted workspaces and their slugs/status.",
          loadMode: "essential",
          parameters: { type: "object", properties: {} },
        },
        {
          name: "list_playbooks",
          label: "List Playbooks",
          description: "List available Home and workspace Playbooks.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              workspace: { type: "string", description: "Optional workspace slug" },
            },
          },
        },
      ];

    case "director":
      return [
        // --- Group 1: Communication (RoomBus + SQLite backed) ---
        {
          name: "open_room",
          label: "Open Room",
          description:
            "Open a Room (multi_workspace, brain_to_brain, or automation) with explicit participants.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string" },
              kind: {
                type: "string",
                enum: ["multi_workspace", "brain_to_brain", "automation"],
              },
              participants: {
                type: "array",
                items: { type: "string" },
                description: 'Session IDs or typed refs ("brain:<ws>.<role>", "chat:<ws>", "human")',
              },
              maxHops: { type: "number" },
            },
            required: ["name", "kind"],
          },
        },
        {
          name: "message",
          label: "Send Message",
          description:
            'Send a RoomBus-backed message to "room:<id>", "brain:<ws>.<role>" (find-or-create brain room), or "chat:<ws>".',
          loadMode: "essential",
          parameters: { ...MESSAGE_TOOL_SHARED_PARAMS },
        },
        {
          name: "read_message",
          label: "Read Messages",
          description:
            "Read ordered messages from an accessible Room with monotonic seq cursor (since_seq, limit, kind).",
          loadMode: "essential",
          parameters: { ...READ_MESSAGE_TOOL_SHARED_PARAMS },
        },
        // --- Group 2: Knowledge (Playbooks + Case Law) ---
        {
          name: "list_playbooks",
          label: "List Playbooks",
          description: "List available Home and workspace Playbooks.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              workspace: { type: "string", description: "Optional workspace slug" },
            },
          },
        },
        {
          name: "load_playbook",
          label: "Load Playbook",
          description:
            "Load a Playbook by ID, resolving uses[] composition, effective autonomy_policy, and top-K matching case_law.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              id: { type: "string" },
              workspace: { type: "string" },
            },
            required: ["id"],
          },
        },
        {
          name: "query_caselaw",
          label: "Query Case Law",
          description: "Search recorded defensive Case Law precedents (optionally scoped by playbook_id).",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string" },
              playbook_id: { type: "string" },
              limit: { type: "number" },
            },
          },
        },
        {
          name: "record_caselaw",
          label: "Record Case Law",
          description:
            "Record or increment a reusable lesson in case_law (deduped by case_id + run_id, optional playbookId).",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              caseId: { type: "string" },
              runId: { type: "string" },
              playbookId: { type: "string" },
              patternTitle: { type: "string" },
              symptom: { type: "string" },
              ruleMd: { type: "string" },
            },
            required: ["caseId", "runId", "patternTitle", "symptom", "ruleMd"],
          },
        },
        // --- Group 3: Deterministic Activity Ledger ---
        {
          name: "query_activity",
          label: "Query Activity Ledger",
          description:
            "Return a deterministic, zero-hallucination digest of runs, commits, review findings, artifact URIs, and open pending_decisions.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              since: { type: "string", description: 'ISO timestamp or relative window (e.g. "12h", "24h")' },
              scope: { type: "string", enum: ["fleet", "workspace"] },
              workspace_slugs: { type: "array", items: { type: "string" } },
            },
            required: ["since"],
          },
        },
        // --- Group 4: Lifecycle & Human Decisions ---
        {
          name: "start_run",
          label: "Start Run",
          description:
            "Create a new Run in this workspace and optionally attach a Playbook (persisting its merged effective autonomy_policy onto the Run).",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string" },
              intent: { type: "string" },
              playbookId: { type: "string", description: "Optional Playbook ID to load and bind autonomy_policy" },
              roomId: { type: "string", description: "Optional originating Room ID" },
            },
            required: ["title", "intent"],
          },
        },
        {
          name: "spawn_session",
          label: "Spawn Session",
          description:
            "Spawn a specialized brain/hand session (planner, researcher, coder, reviewer, verifier, writer, media) for a run.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              runId: { type: "string" },
              role: {
                type: "string",
                enum: ["planner", "researcher", "coder", "reviewer", "verifier", "writer", "media"],
              },
              title: { type: "string" },
              prompt: { type: "string", description: "Scoped instructions and acceptance criteria" },
              planId: { type: "string", description: "Required for coder/reviewer/verifier" },
              planHash: { type: "string", description: "Required approved plan_hash for coder" },
              playbookId: { type: "string", description: "Optional Playbook ID to attach if run has none yet" },
            },
            required: ["runId", "role", "prompt"],
          },
        },
        {
          name: "resume_session",
          label: "Resume Session",
          description:
            "Send a follow-up task to an existing non-blind session (e.g., coder fixing review findings). Enforces max_fix_rounds.",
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
          name: "request_decision",
          label: "Request Human Decision",
          description:
            "Park a structured decision card into pending_decisions without stalling subsequent queued tasks.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: [
                  "plan_confirm",
                  "merge_to_main",
                  "git_push",
                  "deploy",
                  "delete_data",
                  "external_action",
                  "retry_exhausted",
                  "product_choice",
                ],
              },
              title: { type: "string" },
              summary: { type: "string" },
              pick: { type: "string" },
              evidence: { type: "array", items: { type: "string" } },
              risk: { type: "string" },
              options: { type: "array", items: { type: "string" } },
              runId: { type: "string" },
              roomId: { type: "string" },
              playbookId: { type: "string" },
            },
            required: ["kind", "title", "summary", "options"],
          },
        },
        {
          name: "request_plan_confirm",
          label: "Request Plan Confirmation",
          description:
            "Request plan confirmation (auto-locks reversible plans when run autonomy_policy allows, otherwise asks human).",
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
            "Deterministically merge a verified run's worktree branch and archive it (parks merge_to_main decision if must_pause blocks).",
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
        {
          name: "message",
          label: "Send Room Message",
          description:
            'Send a message strictly to a Room where this researcher session is an explicit participant ("room:<roomId>").',
          loadMode: "essential",
          parameters: { ...MESSAGE_TOOL_SHARED_PARAMS },
        },
        {
          name: "read_message",
          label: "Read Room Messages",
          description: "Read messages strictly from a Room where this researcher session is an explicit participant.",
          loadMode: "essential",
          parameters: { ...READ_MESSAGE_TOOL_SHARED_PARAMS },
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

    case "writer":
      return [
        {
          name: "submit_delivery",
          label: "Submit Writing Delivery",
          description: "Deliver completed documentation/writing artifacts.",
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

    case "media":
      return [
        {
          name: "render_ketchup_video",
          label: "Render Subtitled Ketchup MP4",
          description:
            "Deterministically render <=10 landscape 1280x720 slides with a non-overlapping bottom subtitle strip into an H.264 MP4 verified via ffprobe.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              title: { type: "string" },
              outputFilename: { type: "string", description: 'Safe basename ending in ".mp4", default "ketchup.mp4"' },
              slides: {
                type: "array",
                minItems: 1,
                maxItems: 10,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    headline: { type: "string" },
                    visualKind: {
                      type: "string",
                      enum: ["summary", "screenshot", "before_after", "architecture", "decision"],
                    },
                    imagePath: { type: "string" },
                    beforeImagePath: { type: "string" },
                    afterImagePath: { type: "string" },
                    callouts: { type: "array", items: { type: "string" } },
                    subtitle: { type: "string" },
                    minHoldSec: { type: "number" },
                  },
                  required: ["id", "headline", "visualKind", "subtitle"],
                },
              },
            },
            required: ["title", "slides"],
          },
        },
        {
          name: "submit_media",
          label: "Submit Media Delivery",
          description:
            "Submit generated media artifacts (slides, subtitles, MP4 video) plus frame-hold verification or fallback reason.",
          loadMode: "essential",
          parameters: {
            type: "object",
            properties: {
              summary: { type: "string" },
              artifactUris: { type: "array", items: { type: "string" } },
              primaryVideoUri: { type: "string" },
              slideCount: { type: "number" },
              verifiedHold: { type: "boolean" },
              fallbackReason: { type: "string" },
            },
            required: ["summary", "artifactUris"],
          },
        },
      ];

    default:
      return [];
  }
}
