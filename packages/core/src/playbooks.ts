import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix } from 'node:path';
import { promisify } from 'node:util';
import {
  isRecord,
  TailAgentError,
  type PlaybookCatalogSummary,
  type PlaybookClassification,
  type PlaybookDetail,
  type PlaybookListResult,
  type PlaybookSummary,
} from './types.ts';

const execFileAsync = promisify(execFile);

const PLAYBOOK_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEFAULT_LIST_TTL_MS = 60_000;
const DEFAULT_DETAIL_TTL_MS = 300_000;
const FAILURE_CACHE_TTL_MS = 10_000;
const EXEC_TIMEOUT_MS = 8_000;

const KNOWN_CLASSIFICATIONS: Readonly<Record<string, PlaybookClassification>> = {
  // Read-only / understand / reuse-main
  investigation: { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  'quick-research': { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  'question-graph': { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  'topic-research': { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  'html-brief': { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  'session-pickup': { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  'trace-forensics': { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  'runtime-forensics': { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  'multi-phase-plan': { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' },
  // Read-only / independent blind verification
  shipping: { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'fresh-blind' },
  eval: { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'fresh-blind' },
  // Two-phase: read-only investigation then isolated write worktree
  'bug-fix': { mutationMode: 'write', workspacePolicy: 'two-phase', sessionPolicy: 'reuse-preferred' },
  'perf-issue': { mutationMode: 'write', workspacePolicy: 'two-phase', sessionPolicy: 'reuse-preferred' },
  hillclimb: { mutationMode: 'write', workspacePolicy: 'two-phase', sessionPolicy: 'reuse-preferred' },
  // Write / isolated new worktree
  feature: { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  refactoring: { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  prototype: { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  'visual-parity': { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  'opening-a-pr': { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  babysit: { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  'autonomous-run': { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  'autopilot-stack': { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  'autopilot-full': { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  'pause-safely': { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  'authoring-a-skill': { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
  'worktree-cleanup': { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' },
};

export function classifyPlaybook(name: string, category?: string): PlaybookClassification {
  const known = KNOWN_CLASSIFICATIONS[name.trim().toLowerCase()];
  if (known) return known;
  const cat = (category ?? '').trim().toLowerCase();
  if (cat === 'understand') {
    return { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'reuse-preferred' };
  }
  if (cat === 'verify') {
    return { mutationMode: 'read-only', workspacePolicy: 'reuse-main', sessionPolicy: 'fresh-blind' };
  }
  if (cat === 'debug') {
    return { mutationMode: 'write', workspacePolicy: 'two-phase', sessionPolicy: 'reuse-preferred' };
  }
  return { mutationMode: 'write', workspacePolicy: 'new-worktree', sessionPolicy: 'reuse-preferred' };
}

export function resolveMoyuCandidateBins(options?: {
  readonly explicitBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly pathExists?: (path: string) => boolean;
}): string[] {
  const env = options?.env ?? process.env;
  const explicit = options?.explicitBin?.trim();
  if (explicit) return [explicit];
  const fromEnv = env.MOYU_BIN?.trim();
  if (fromEnv) return [fromEnv];

  const pathExists = options?.pathExists ?? existsSync;
  const platform = options?.platform ?? process.platform;
  const bins: string[] = ['moyu'];

  const localBin = join(homedir(), '.local', 'bin', 'moyu');
  if (pathExists(localBin)) bins.push(localBin);

  const usrLocal = posix.join('/', 'usr', 'local', 'bin', 'moyu');
  if (pathExists(usrLocal)) bins.push(usrLocal);

  if (platform === 'darwin') {
    const brewBin = posix.join('/', 'opt', 'homebrew', 'bin', 'moyu');
    if (pathExists(brewBin)) bins.push(brewBin);
  }
  return [...new Set(bins)];
}

export type PlaybookExecFileFn = (
  bin: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly maxBuffer: number; readonly env: NodeJS.ProcessEnv },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

function defaultExecFileFn(
  bin: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly maxBuffer: number; readonly env: NodeJS.ProcessEnv },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return execFileAsync(bin, [...args], {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    env: options.env,
    encoding: 'utf8',
  });
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function parsePlaybookSummary(raw: unknown): PlaybookSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const name = asString(raw.name).trim();
  if (!name) return undefined;
  const title = asString(raw.title).trim() || name;
  const category = asString(raw.category).trim() || 'other';
  const summary = asString(raw.summary).trim();
  const command = asString(raw.command).trim() || `moyu playbook get ${name}`;
  return {
    name,
    title,
    category,
    summary,
    command,
    classification: classifyPlaybook(name, category),
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isEnoent(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT';
}

export interface PlaybookRegistryOptions {
  readonly moyuBin?: string;
  readonly execFileFn?: PlaybookExecFileFn;
  readonly listTtlMs?: number;
  readonly detailTtlMs?: number;
  readonly now?: () => number;
}

export class PlaybookRegistry {
  private readonly explicitBin?: string;
  private readonly execFileFn: PlaybookExecFileFn;
  private readonly listTtlMs: number;
  private readonly detailTtlMs: number;
  private readonly now: () => number;
  private resolvedBin: string | null = null;
  private listCache: { readonly expiresAt: number; readonly result: PlaybookListResult } | null = null;
  private readonly detailCache = new Map<string, { readonly expiresAt: number; readonly detail: PlaybookDetail }>();

  constructor(options?: PlaybookRegistryOptions) {
    if (options?.moyuBin?.trim()) {
      this.explicitBin = options.moyuBin.trim();
    }
    this.execFileFn = options?.execFileFn ?? defaultExecFileFn;
    this.listTtlMs = options?.listTtlMs ?? DEFAULT_LIST_TTL_MS;
    this.detailTtlMs = options?.detailTtlMs ?? DEFAULT_DETAIL_TTL_MS;
    this.now = options?.now ?? Date.now;
  }

  private async runMoyu(args: readonly string[]): Promise<string> {
    const candidates = this.resolvedBin
      ? [this.resolvedBin]
      : resolveMoyuCandidateBins(this.explicitBin ? { explicitBin: this.explicitBin } : undefined);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TERM: process.env.TERM?.trim() || 'xterm-256color',
    };

    let lastErr: unknown;
    for (const bin of candidates) {
      try {
        const res = await this.execFileFn(bin, args, {
          timeout: EXEC_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          env,
        });
        this.resolvedBin = bin;
        return res.stdout;
      } catch (err) {
        lastErr = err;
        if (isEnoent(err)) {
          continue;
        }
        // Binary exists but returned a non-zero exit / timeout; don't retry other candidates.
        throw err;
      }
    }
    throw lastErr ?? new Error('moyu CLI not found on PATH');
  }

  getCachedSummary(): PlaybookCatalogSummary {
    if (!this.listCache) {
      return { available: false, count: 0, fetchedAt: 0 };
    }
    const { available, count, fetchedAt, error } = this.listCache.result;
    return {
      available,
      count,
      fetchedAt,
      ...(error !== undefined ? { error } : {}),
    };
  }

  async list(options?: { readonly query?: string; readonly refresh?: boolean }): Promise<PlaybookListResult> {
    const nowMs = this.now();
    let fullResult: PlaybookListResult;

    if (!options?.refresh && this.listCache && this.listCache.expiresAt > nowMs) {
      fullResult = this.listCache.result;
    } else {
      try {
        const stdout = await this.runMoyu(['playbook', 'list', '--json']);
        const parsed: unknown = JSON.parse(stdout);
        if (!isRecord(parsed) || !Array.isArray(parsed.playbooks)) {
          throw new Error('Unexpected JSON shape from `moyu playbook list --json`');
        }
        const playbooks: PlaybookSummary[] = [];
        for (const item of parsed.playbooks) {
          const summary = parsePlaybookSummary(item);
          if (summary) playbooks.push(summary);
        }
        fullResult = {
          available: true,
          count: playbooks.length,
          playbooks,
          fetchedAt: nowMs,
        };
        this.listCache = { expiresAt: nowMs + this.listTtlMs, result: fullResult };
      } catch (err) {
        this.resolvedBin = null;
        fullResult = {
          available: false,
          count: 0,
          playbooks: [],
          fetchedAt: nowMs,
          error: errorMessage(err),
        };
        this.listCache = { expiresAt: nowMs + FAILURE_CACHE_TTL_MS, result: fullResult };
      }
    }

    const q = options?.query?.trim().toLowerCase() ?? '';
    if (!q) return fullResult;
    const filtered = fullResult.playbooks.filter(
      (pb) =>
        pb.name.toLowerCase().includes(q) ||
        pb.title.toLowerCase().includes(q) ||
        pb.category.toLowerCase().includes(q) ||
        pb.summary.toLowerCase().includes(q),
    );
    return {
      ...fullResult,
      count: filtered.length,
      playbooks: filtered,
    };
  }

  async get(name: string, options?: { readonly refresh?: boolean }): Promise<PlaybookDetail> {
    const cleanName = name.trim().toLowerCase();
    if (!PLAYBOOK_NAME_PATTERN.test(cleanName)) {
      throw new TailAgentError('INVALID_PLAYBOOK_NAME', `Invalid playbook name: ${name}`, 400);
    }

    const nowMs = this.now();
    const cached = this.detailCache.get(cleanName);
    if (!options?.refresh && cached && cached.expiresAt > nowMs) {
      return cached.detail;
    }

    let stdout: string;
    try {
      stdout = await this.runMoyu(['playbook', 'get', cleanName, '--json']);
    } catch (err) {
      const msg = errorMessage(err);
      if (isEnoent(err)) {
        this.resolvedBin = null;
        throw new TailAgentError('PLAYBOOK_UNAVAILABLE', `moyu CLI is not installed on this node: ${msg}`, 503);
      }
      if (/not found|unknown playbook|does not exist/i.test(msg)) {
        throw new TailAgentError('PLAYBOOK_NOT_FOUND', `Playbook not found: ${cleanName}`, 404);
      }
      throw new TailAgentError('PLAYBOOK_UNAVAILABLE', `Failed to read playbook "${cleanName}": ${msg}`, 503);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch (err) {
      throw new TailAgentError(
        'PLAYBOOK_UNAVAILABLE',
        `Invalid JSON from moyu playbook get ${cleanName}: ${errorMessage(err)}`,
        502,
      );
    }
    if (!isRecord(parsed) || parsed.ok === false) {
      const errText = isRecord(parsed) ? asString(parsed.error, 'not found') : 'invalid response';
      throw new TailAgentError('PLAYBOOK_NOT_FOUND', `Playbook "${cleanName}" unavailable: ${errText}`, 404);
    }

    const pbName = asString(parsed.name).trim() || cleanName;
    const category = asString(parsed.category).trim() || 'other';
    const markdown = asString(parsed.markdown);
    const mermaid = typeof parsed.mermaid === 'string' && parsed.mermaid.trim() ? parsed.mermaid : undefined;
    const fingerprint = createHash('sha256').update(markdown).digest('hex').slice(0, 16);

    const detail: PlaybookDetail = {
      name: pbName,
      title: asString(parsed.title).trim() || pbName,
      category,
      summary: asString(parsed.summary).trim(),
      command: asString(parsed.command).trim() || `moyu playbook get ${pbName}`,
      classification: classifyPlaybook(pbName, category),
      markdown,
      ...(mermaid !== undefined ? { mermaid } : {}),
      fingerprint,
    };

    this.detailCache.set(cleanName, { expiresAt: nowMs + this.detailTtlMs, detail });
    return detail;
  }
}
