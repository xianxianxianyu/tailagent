import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_MAX_FIX_ROUNDS,
  mergeAutonomyPolicies,
} from "../pyramid/autonomy-gate.ts";
import type {
  AutonomyPolicy,
  CaseLawRecord,
  LoadedPlaybook,
  PlaybookDefinition,
  PlaybookScope,
} from "../types.ts";
import type { MountedWorkspace, WorkspaceManager } from "../workspace/workspace-manager.ts";

export const PLAYBOOK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const PLAYBOOK_MAX_DEPTH = 5;
export const PLAYBOOK_MAX_CASELAW = 10;

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map((part) => String(parseYamlScalar(part)));
    }
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * Deterministic zero-dependency frontmatter parser supporting:
 * - scalars (string, number, boolean, null)
 * - inline arrays (`triggers: ["a", "b"]` or `[a, b]`)
 * - block arrays (`- item`)
 * - nested objects with scalar / inline-array / block-array properties (e.g. `autonomy_policy`).
 */
export function parsePlaybookFrontmatter(content: string): {
  meta: Record<string, unknown>;
  bodyMd: string;
} {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n") && normalized !== "---") {
    return { meta: {}, bodyMd: normalized.trim() };
  }

  const endIdx = normalized.indexOf("\n---", 3);
  if (endIdx === -1) {
    return { meta: {}, bodyMd: normalized.trim() };
  }

  const yamlText = normalized.slice(4, endIdx);
  let bodyStart = endIdx + 4;
  if (normalized[bodyStart] === "\n") bodyStart += 1;
  const bodyMd = normalized.slice(bodyStart).trim();

  const meta: Record<string, unknown> = {};
  const lines = yamlText.split("\n");

  let currentObjKey: string | null = null;
  let currentObjIndent = -1;
  let currentListOwner: { container: Record<string, unknown>; key: string; indent: number } | null =
    null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    // Strip trailing comments outside quotes.
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = rawLine.search(/\S/);

    // Block list item (`- value`)
    if (trimmed.startsWith("- ")) {
      if (currentListOwner && indent >= currentListOwner.indent) {
        const list = currentListOwner.container[currentListOwner.key];
        if (Array.isArray(list)) {
          list.push(parseYamlScalar(trimmed.slice(2)));
        }
      }
      continue;
    }

    // Close active block list if indentation returns to or above list owner key.
    if (currentListOwner && indent <= currentListOwner.indent) {
      currentListOwner = null;
    }
    // Close active nested object if indentation returns to top level.
    if (currentObjKey !== null && indent <= currentObjIndent) {
      currentObjKey = null;
      currentObjIndent = -1;
    }

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;

    const key = trimmed.slice(0, colonIdx).trim();
    const valRaw = trimmed.slice(colonIdx + 1).trim();

    const targetContainer: Record<string, unknown> =
      currentObjKey !== null && indent > currentObjIndent
        ? (meta[currentObjKey] as Record<string, unknown>)
        : meta;

    if (valRaw === "") {
      // Peek ahead to determine whether this introduces a block list (`- `) or nested object (`k: v`).
      // Default to object for `autonomy_policy`, list otherwise when next non-empty line starts with `- `.
      const nextKind = peekNextBlockKind(lines, i + 1, indent);
      if (nextKind === "list") {
        targetContainer[key] = [];
        currentListOwner = { container: targetContainer, key, indent };
      } else {
        const nested: Record<string, unknown> = {};
        targetContainer[key] = nested;
        if (targetContainer === meta) {
          currentObjKey = key;
          currentObjIndent = indent;
        }
      }
    } else {
      targetContainer[key] = parseYamlScalar(valRaw);
    }
  }

  return { meta, bodyMd };
}

function peekNextBlockKind(
  lines: string[],
  startIdx: number,
  parentIndent: number,
): "list" | "object" {
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = line.search(/\S/);
    if (indent <= parentIndent) return "list";
    return trimmed.startsWith("- ") ? "list" : "object";
  }
  return "list";
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === "string" && value.trim()) {
    return [value.trim()];
  }
  return [];
}

function parseAutonomyPolicy(raw: unknown): AutonomyPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      autoApprove: [],
      mustPause: [],
      maxFixRounds: DEFAULT_MAX_FIX_ROUNDS,
    };
  }
  const obj = raw as Record<string, unknown>;
  const autoApprove = toStringList(obj.auto_approve ?? obj.autoApprove);
  const mustPause = toStringList(obj.must_pause ?? obj.mustPause);
  const rawMax = obj.max_fix_rounds ?? obj.maxFixRounds;
  const maxFixRounds =
    typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
      ? Math.floor(rawMax)
      : DEFAULT_MAX_FIX_ROUNDS;

  // Enforce single-playbook consistency: mustPause overrides autoApprove.
  const mustPauseSet = new Set(mustPause);
  return {
    autoApprove: autoApprove.filter((item) => !mustPauseSet.has(item)),
    mustPause,
    maxFixRounds,
  };
}

export function parsePlaybookMarkdown(input: {
  content: string;
  filePath: string;
  workspaceSlug: string;
  defaultScope: PlaybookScope;
}): PlaybookDefinition {
  const { meta, bodyMd } = parsePlaybookFrontmatter(input.content);
  const fallbackId = path.basename(input.filePath, path.extname(input.filePath));
  const id = typeof meta.id === "string" && meta.id.trim() ? meta.id.trim() : fallbackId;
  if (!PLAYBOOK_ID_RE.test(id)) {
    const err = new Error(
      `Invalid playbook id "${id}" in ${input.filePath}: must match ${PLAYBOOK_ID_RE.source}`,
    );
    (err as Error & { statusCode?: number; code?: string }).statusCode = 400;
    (err as Error & { statusCode?: number; code?: string }).code = "INVALID_PLAYBOOK_ID";
    throw err;
  }

  const rawScope = typeof meta.scope === "string" ? meta.scope.trim() : input.defaultScope;
  const scope: PlaybookScope = rawScope === "home" ? "home" : "workspace";

  return {
    id,
    title: typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : id,
    description: typeof meta.description === "string" ? meta.description.trim() : "",
    scope,
    workspaceSlug: input.workspaceSlug,
    filePath: input.filePath,
    triggers: toStringList(meta.triggers),
    uses: toStringList(meta.uses),
    participants: toStringList(meta.participants),
    artifactContract:
      typeof meta.artifact_contract === "string"
        ? meta.artifact_contract.trim()
        : typeof meta.artifactContract === "string"
          ? meta.artifactContract.trim()
          : "",
    autonomyPolicy: parseAutonomyPolicy(meta.autonomy_policy ?? meta.autonomyPolicy),
    bodyMd,
  };
}

export class PlaybookRegistry {
  private readonly workspaceManager: WorkspaceManager;

  constructor(deps: { workspaceManager: WorkspaceManager }) {
    this.workspaceManager = deps.workspaceManager;
  }

  async readPlaybooksFromWorkspace(ws: MountedWorkspace): Promise<PlaybookDefinition[]> {
    const dir = ws.workdir.layout.playbooksDir;
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      return [];
    }

    const defaultScope: PlaybookScope = ws.workdir.kind === "home" ? "home" : "workspace";
    const results: PlaybookDefinition[] = [];
    for (const file of files.sort()) {
      if (!file.endsWith(".md")) continue;
      const filePath = path.join(dir, file);
      try {
        const content = await readFile(filePath, "utf8");
        results.push(
          parsePlaybookMarkdown({
            content,
            filePath,
            workspaceSlug: ws.workdir.slug,
            defaultScope,
          }),
        );
      } catch {
        // Skip invalid/malformed playbook files during directory listing.
      }
    }
    return results;
  }

  /**
   * Lists available playbooks by merging Home playbooks + target workspace playbooks.
   * Workspace playbooks CANNOT hijack a Home-scoped (`scope === "home"`) playbook ID.
   */
  async listPlaybooks(workspaceSlug?: string): Promise<PlaybookDefinition[]> {
    const home = this.workspaceManager.getHome();
    const homePlaybooks = await this.readPlaybooksFromWorkspace(home);
    const byId = new Map<string, PlaybookDefinition>();

    for (const pb of homePlaybooks) {
      byId.set(pb.id, pb);
    }

    if (workspaceSlug && workspaceSlug !== "home") {
      const ws = this.workspaceManager.getWorkspaceBySlug(workspaceSlug);
      if (ws) {
        const wsPlaybooks = await this.readPlaybooksFromWorkspace(ws);
        for (const pb of wsPlaybooks) {
          const existing = byId.get(pb.id);
          // Prevent a workspace playbook from hijacking a Home-scoped ID.
          if (existing && existing.scope === "home") {
            continue;
          }
          byId.set(pb.id, pb);
        }
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Loads a Playbook by ID (supports bare `id`, `home/<id>`, or `workspace:<slug>/<id>`):
   * - Recursively resolves `uses[]` with explicit cycle detection (`PLAYBOOK_CYCLE_DETECTED`) and depth cap (`maxDepth = 5`).
   * - Merges effective `autonomy_policy` monotonically (stricter `must_pause` union wins).
   * - Injects top-K matching Case Law precedents (`playbook_id` matches first, then workspace/home top precedents, deduplicated).
   */
  async loadPlaybook(id: string, workspaceSlug?: string): Promise<LoadedPlaybook> {
    const rootPlaybook = await this.resolveSinglePlaybook(id, workspaceSlug);
    if (!rootPlaybook) {
      const err = new Error(`Playbook not found: ${id}`);
      (err as Error & { statusCode?: number; code?: string }).statusCode = 404;
      (err as Error & { statusCode?: number; code?: string }).code = "PLAYBOOK_NOT_FOUND";
      throw err;
    }

    const visiting = new Set<string>();
    const resolvedOrder: PlaybookDefinition[] = [];
    const seen = new Set<string>();

    const walk = async (pb: PlaybookDefinition, depth: number, chain: string[]): Promise<void> => {
      if (depth > PLAYBOOK_MAX_DEPTH) {
        const err = new Error(
          `PLAYBOOK_MAX_DEPTH_EXCEEDED: exceeded max composition depth (${PLAYBOOK_MAX_DEPTH}) at ${[...chain, pb.id].join(" -> ")}`,
        );
        (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
        (err as Error & { statusCode?: number; code?: string }).code =
          "PLAYBOOK_MAX_DEPTH_EXCEEDED";
        throw err;
      }

      if (visiting.has(pb.id)) {
        const cyclePath = [...chain, pb.id].join(" -> ");
        const err = new Error(`PLAYBOOK_CYCLE_DETECTED: ${cyclePath}`);
        (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
        (err as Error & { statusCode?: number; code?: string }).code = "PLAYBOOK_CYCLE_DETECTED";
        throw err;
      }

      visiting.add(pb.id);
      const nextChain = [...chain, pb.id];

      for (const depRef of pb.uses) {
        const dep = await this.resolveSinglePlaybook(depRef, workspaceSlug);
        if (!dep) {
          const err = new Error(
            `Playbook "${pb.id}" references missing dependency "${depRef}"`,
          );
          (err as Error & { statusCode?: number; code?: string }).statusCode = 404;
          (err as Error & { statusCode?: number; code?: string }).code =
            "PLAYBOOK_DEPENDENCY_NOT_FOUND";
          throw err;
        }
        if (visiting.has(dep.id)) {
          const cyclePath = [...nextChain, dep.id].join(" -> ");
          const err = new Error(`PLAYBOOK_CYCLE_DETECTED: ${cyclePath}`);
          (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
          (err as Error & { statusCode?: number; code?: string }).code = "PLAYBOOK_CYCLE_DETECTED";
          throw err;
        }
        if (!seen.has(dep.id)) {
          await walk(dep, depth + 1, nextChain);
        }
      }

      visiting.delete(pb.id);
      if (!seen.has(pb.id)) {
        seen.add(pb.id);
        resolvedOrder.push(pb);
      }
    };

    await walk(rootPlaybook, 0, []);

    // resolvedOrder has dependencies first, rootPlaybook last.
    const deps = resolvedOrder.filter((p) => p.id !== rootPlaybook.id);
    const effectiveAutonomyPolicy = mergeAutonomyPolicies([
      rootPlaybook.autonomyPolicy,
      ...deps.map((d) => d.autonomyPolicy),
    ]);

    const sections: string[] = [];
    if (rootPlaybook.bodyMd) {
      sections.push(`## ${rootPlaybook.title} (${rootPlaybook.id})\n\n${rootPlaybook.bodyMd}`);
    }
    for (const dep of deps) {
      if (dep.bodyMd) {
        sections.push(`### Composed Playbook: ${dep.title} (${dep.id})\n\n${dep.bodyMd}`);
      }
    }
    const composedStepsMd = sections.join("\n\n---\n\n");

    const playbookIds = [rootPlaybook.id, ...deps.map((d) => d.id)];
    const matchedCaseLaw = this.collectMatchingCaseLaw(playbookIds, workspaceSlug);

    return {
      playbook: rootPlaybook,
      composedStepsMd,
      effectiveAutonomyPolicy,
      resolvedUses: deps.map((d) => d.id),
      matchedCaseLaw,
    };
  }

  private async resolveSinglePlaybook(
    rawRef: string,
    workspaceSlug?: string,
  ): Promise<PlaybookDefinition | null> {
    const trimmed = rawRef.trim();
    if (!trimmed) return null;

    // Explicit Home scope: `home/<id>`
    if (trimmed.startsWith("home/")) {
      const bareId = trimmed.slice("home/".length);
      const homeList = await this.readPlaybooksFromWorkspace(this.workspaceManager.getHome());
      return homeList.find((p) => p.id === bareId) ?? null;
    }

    // Explicit Workspace scope: `workspace:<slug>/<id>`
    const wsScoped = /^workspace:([^/]+)\/(.+)$/.exec(trimmed);
    if (wsScoped?.[1] && wsScoped[2]) {
      const targetWs = this.workspaceManager.getWorkspaceBySlug(wsScoped[1]);
      if (!targetWs) return null;
      const list = await this.readPlaybooksFromWorkspace(targetWs);
      return list.find((p) => p.id === wsScoped[2]) ?? null;
    }

    // Default bare ID resolution (respects Home-scope non-hijacking rule).
    const merged = await this.listPlaybooks(workspaceSlug);
    return merged.find((p) => p.id === trimmed) ?? null;
  }

  private collectMatchingCaseLaw(
    playbookIds: string[],
    workspaceSlug?: string,
  ): CaseLawRecord[] {
    const workspaces: MountedWorkspace[] = [];
    if (workspaceSlug && workspaceSlug !== "home") {
      const ws = this.workspaceManager.getWorkspaceBySlug(workspaceSlug);
      if (ws) workspaces.push(ws);
    }
    workspaces.push(this.workspaceManager.getHome());

    const seen = new Set<string>();
    const scopedMatches: CaseLawRecord[] = [];
    const generalMatches: CaseLawRecord[] = [];

    // 1) Direct playbook_id matches across workspace + Home DB (highest priority).
    for (const pbId of playbookIds) {
      for (const ws of workspaces) {
        for (const rec of ws.db.searchCaseLaw({ playbookId: pbId, limit: PLAYBOOK_MAX_CASELAW })) {
          if (!seen.has(rec.id)) {
            seen.add(rec.id);
            scopedMatches.push(rec);
          }
        }
      }
    }

    // 2) Top general workspace/home precedents (unscoped or high-hit fallback).
    for (const ws of workspaces) {
      for (const rec of ws.db.searchCaseLaw({ limit: PLAYBOOK_MAX_CASELAW })) {
        if (!seen.has(rec.id) && (rec.playbookId === null || playbookIds.includes(rec.playbookId))) {
          seen.add(rec.id);
          generalMatches.push(rec);
        }
      }
    }

    scopedMatches.sort((a, b) => b.hits - a.hits || b.updatedAt - a.updatedAt);
    generalMatches.sort((a, b) => b.hits - a.hits || b.updatedAt - a.updatedAt);
    return [...scopedMatches, ...generalMatches].slice(0, PLAYBOOK_MAX_CASELAW);
  }
}
