import type { OmpRpcSpawnOptions } from "../omp-rpc-client.ts";
import type { AgentRole, HarnessProfile } from "../types.ts";

export const DEFAULT_CHAT_MODEL = "deepseek/deepseek-flash";
export const DEFAULT_BRAIN_HAND_MODEL = "google-ai-ultra/gemini-4-neon";

/**
 * Verified omp v19.9.1 harness profiles (per docs/PHASE0-PROBE-REPORT.md & docs/SPEC.md §2.2).
 * - Token budget is unlimited (never pass --max-cost).
 * - Approval-gated roles (coder, verifier, writer, media) MUST omit --no-ui so extension_ui_request works.
 * - All roles force worktree.clone: false via --config overlay and strict isolation flags.
 */
export const HARNESS_PROFILES: Record<AgentRole, HarnessProfile> = {
  chat: {
    role: "chat",
    layer: "mouth",
    defaultModel: DEFAULT_CHAT_MODEL,
    thinkingLevel: "low",
    mode: "rpc-ui",
    noUi: true,
    noTools: true,
    tools: ["read"],
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 15 * 60_000,
  },
  director: {
    role: "director",
    layer: "brain",
    defaultModel: DEFAULT_BRAIN_HAND_MODEL,
    thinkingLevel: "medium",
    mode: "rpc-ui",
    noUi: true,
    noTools: true,
    tools: ["read", "glob", "grep"],
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 5 * 60_000,
  },
  planner: {
    role: "planner",
    layer: "brain",
    defaultModel: DEFAULT_BRAIN_HAND_MODEL,
    thinkingLevel: "medium",
    mode: "rpc-ui",
    noUi: true,
    tools: ["read", "glob", "grep", "lsp"],
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 0,
  },
  researcher: {
    role: "researcher",
    layer: "brain",
    defaultModel: DEFAULT_BRAIN_HAND_MODEL,
    thinkingLevel: "medium",
    mode: "rpc-ui",
    noUi: true,
    // B3 / INV-4: Built-in `write` is removed so researcher cannot escape its sandbox;
    // all writes go through host-guarded `submit_research` / `write_research_artifact`.
    tools: ["web_search", "read"],
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 0,
  },
  reviewer: {
    role: "reviewer",
    layer: "brain",
    defaultModel: DEFAULT_BRAIN_HAND_MODEL,
    thinkingLevel: "medium",
    mode: "rpc-ui",
    noUi: true,
    tools: ["read", "glob", "grep", "lsp"],
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 0,
  },
  verifier: {
    role: "verifier",
    layer: "brain",
    defaultModel: DEFAULT_BRAIN_HAND_MODEL,
    thinkingLevel: "medium",
    mode: "rpc-ui",
    noUi: false, // Critical Phase 0 finding: NO --no-ui so approval works
    tools: ["read", "glob", "grep", "bash"],
    approvalMode: "always-ask-cached",
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 0,
  },
  coder: {
    role: "coder",
    layer: "hand",
    defaultModel: DEFAULT_BRAIN_HAND_MODEL,
    thinkingLevel: "medium",
    mode: "rpc-ui",
    noUi: false, // Critical Phase 0 finding: NO --no-ui so approval works
    tools: ["read", "edit", "write", "bash", "glob", "grep", "ast_edit", "lsp", "todo"],
    approvalMode: "always-ask-cached",
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 10 * 60_000,
  },
  writer: {
    role: "writer",
    layer: "hand",
    defaultModel: DEFAULT_BRAIN_HAND_MODEL,
    thinkingLevel: "medium",
    mode: "rpc-ui",
    noUi: false,
    tools: ["read", "write", "edit", "glob"],
    approvalMode: "always-ask-cached",
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 5 * 60_000,
  },
  media: {
    role: "media",
    layer: "hand",
    defaultModel: DEFAULT_BRAIN_HAND_MODEL,
    thinkingLevel: "medium",
    mode: "rpc-ui",
    noUi: false,
    tools: ["read", "write", "eval"],
    approvalMode: "always-ask-cached",
    worktreeClone: false,
    tokenBudget: "unlimited",
    idleTtlMs: 5 * 60_000,
  },
};

const SAFE_MODEL_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,95}$/;

function sanitizeModelSelector(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || trimmed.startsWith("-")) return null;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  const parts = trimmed.split("/");
  if (parts.length > 2) return null;
  for (const seg of parts) {
    if (!SAFE_MODEL_SEGMENT_RE.test(seg) || seg.includes("..")) {
      return null;
    }
  }
  return trimmed;
}

function getDefaultProviderForRole(role: AgentRole): string {
  const defaultModel = HARNESS_PROFILES[role].defaultModel;
  const slash = defaultModel.indexOf("/");
  return slash === -1 ? "google-ai-ultra" : defaultModel.slice(0, slash);
}

function qualifyModelForRole(selector: string, role: AgentRole): string {
  return selector.includes("/") ? selector : `${getDefaultProviderForRole(role)}/${selector}`;
}

export function resolveModelForRole(
  role: AgentRole,
  modelOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = sanitizeModelSelector(modelOverride);
  if (explicit) return qualifyModelForRole(explicit, role);

  const profile = HARNESS_PROFILES[role];
  const envKey =
    profile.layer === "mouth"
      ? "TAILAGENT_CHAT_MODEL"
      : profile.layer === "brain"
        ? "TAILAGENT_BRAIN_MODEL"
        : "TAILAGENT_HAND_MODEL";
  const fromEnv = sanitizeModelSelector(env[envKey]);
  if (fromEnv) return qualifyModelForRole(fromEnv, role);

  return profile.defaultModel;
}

export function splitModelSelector(
  selector: string,
  roleOrDefaultProvider?: AgentRole | string,
): { provider: string; modelId: string } {
  const slash = selector.indexOf("/");
  if (slash === -1) {
    const fallbackProvider =
      roleOrDefaultProvider && Object.hasOwn(HARNESS_PROFILES, roleOrDefaultProvider)
        ? getDefaultProviderForRole(roleOrDefaultProvider as AgentRole)
        : roleOrDefaultProvider && roleOrDefaultProvider.trim()
          ? roleOrDefaultProvider.trim()
          : "google-ai-ultra";
    return { provider: fallbackProvider, modelId: selector };
  }
  return {
    provider: selector.slice(0, slash),
    modelId: selector.slice(slash + 1),
  };
}

export interface BuildSpawnOptionsInput {
  role: AgentRole;
  cwd: string;
  sessionDir: string;
  securityOverlayPath: string;
  systemPrompt: string;
  modelOverride?: string;
  thinkingOverride?: string;
  ompBin?: string;
  extraConfigPaths?: string[];
  startupTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export function buildHarnessSpawnOptions(input: BuildSpawnOptionsInput): OmpRpcSpawnOptions {
  const profile = HARNESS_PROFILES[input.role];
  const configPaths = [input.securityOverlayPath, ...(input.extraConfigPaths ?? [])];
  const extraArgs: string[] = ["--no-title", "--system-prompt", input.systemPrompt];
  const resolvedModel = resolveModelForRole(input.role, input.modelOverride, input.env);

  return {
    ...(input.ompBin ? { ompBin: input.ompBin } : {}),
    cwd: input.cwd,
    mode: profile.mode,
    noUi: profile.noUi,
    noExtensions: true,
    noSkills: true,
    noRules: true,
    noContextFiles: true,
    onlyMcp: "",
    ...(profile.noTools ? { noTools: true } : {}),
    tools: [...profile.tools],
    sessionDir: input.sessionDir,
    model: resolvedModel,
    thinking: input.thinkingOverride ?? profile.thinkingLevel,
    ...(profile.approvalMode ? { approvalMode: profile.approvalMode } : {}),
    configPaths,
    extraArgs,
    ...(input.startupTimeoutMs ? { startupTimeoutMs: input.startupTimeoutMs } : {}),
  };
}
