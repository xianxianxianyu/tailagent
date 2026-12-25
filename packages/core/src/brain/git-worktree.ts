import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { TailAgentError, type TaskId } from '../types.ts';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await execFileAsync('git', ['-C', cwd, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  return res.stdout;
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

export function slugifyTaskBranchSegment(title: string, taskId: TaskId): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
    .replace(/-+$/g, '');
  const idSuffix = taskId
    .replace(/^tsk_/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 6) || 'task';
  return ascii ? `${ascii}-${idSuffix}` : `task-${idSuffix}`;
}

export function deriveBranchName(playbookName: string, slug: string): string {
  const pb = playbookName.trim().toLowerCase();
  if (pb === 'bug-fix' || pb === 'perf-issue' || pb === 'hillclimb') {
    return `fix/${slug}`;
  }
  if (pb === 'refactoring') {
    return `refactor/${slug}`;
  }
  return `feat/${slug}`;
}

export function deriveWorktreePath(mainRootPath: string, slug: string): string {
  const cleanRoot = safeRealpath(mainRootPath);
  const parentDir = dirname(cleanRoot);
  const repoName = basename(cleanRoot) || 'repo';
  return join(parentDir, `${repoName}.worktrees`, slug);
}

export async function verifyGitDirectory(dirPath: string): Promise<string> {
  const resolved = resolve(dirPath);
  if (!existsSync(resolved)) {
    throw new TailAgentError(
      'WORKSPACE_UNAVAILABLE',
      `Workspace directory does not exist (volume unmounted or deleted?): ${resolved}`,
      400,
    );
  }
  let stats;
  try {
    stats = statSync(resolved);
  } catch {
    throw new TailAgentError('WORKSPACE_UNAVAILABLE', `Cannot stat workspace directory: ${resolved}`, 400);
  }
  if (!stats.isDirectory()) {
    throw new TailAgentError('WORKSPACE_UNAVAILABLE', `Workspace path is not a directory: ${resolved}`, 400);
  }
  try {
    const top = (await runGit(resolved, ['rev-parse', '--show-toplevel'])).trim();
    if (!top) {
      throw new Error('empty git toplevel');
    }
    return safeRealpath(top);
  } catch {
    throw new TailAgentError('NOT_A_GIT_REPO', `Directory is not a valid Git repository: ${resolved}`, 400);
  }
}

export interface GitWorkspaceSnapshot {
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly isDirty: boolean;
  readonly dirtyCount: number;
  readonly changedFiles: readonly string[];
}

export async function inspectGitWorkspace(worktreePath: string): Promise<GitWorkspaceSnapshot> {
  let branch: string | null = null;
  let headSha: string | null = null;
  const changedFiles: string[] = [];

  try {
    const b = (await runGit(worktreePath, ['branch', '--show-current'])).trim();
    branch = b || 'DETACHED';
  } catch {
    branch = null;
  }

  try {
    const sha = (await runGit(worktreePath, ['rev-parse', '--short', 'HEAD'])).trim();
    headSha = sha || null;
  } catch {
    headSha = null;
  }

  try {
    const porcelain = await runGit(worktreePath, ['status', '--porcelain']);
    for (const rawLine of porcelain.split(/\r?\n/)) {
      const trimmed = rawLine.trimEnd();
      if (!trimmed) continue;
      const filePart = trimmed.slice(3).trim();
      if (filePart) changedFiles.push(filePart);
    }
  } catch {
    // Non-fatal if status fails during teardown.
  }

  return {
    branch,
    headSha,
    isDirty: changedFiles.length > 0,
    dirtyCount: changedFiles.length,
    changedFiles: changedFiles.slice(0, 40),
  };
}

async function gitBranchExists(mainRootPath: string, branch: string): Promise<boolean> {
  try {
    await runGit(mainRootPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

export async function createIsolatedGitWorktree(input: {
  readonly mainRootPath: string;
  readonly branch: string;
  readonly worktreePath: string;
  readonly baseRef: string;
}): Promise<{
  readonly path: string;
  readonly branch: string;
  readonly headSha: string | null;
}> {
  const realRoot = await verifyGitDirectory(input.mainRootPath);
  const worktreesParent = dirname(input.worktreePath);
  mkdirSync(worktreesParent, { recursive: true });

  let chosenBranch = input.branch;
  let chosenPath = input.worktreePath;
  for (let attempt = 1; attempt <= 20; attempt++) {
    const suffix = attempt === 1 ? '' : `-${attempt}`;
    const candidateBranch = `${input.branch}${suffix}`;
    const candidatePath = `${input.worktreePath}${suffix}`;
    const existsPath = existsSync(candidatePath);
    const existsBranch = await gitBranchExists(realRoot, candidateBranch);
    if (!existsPath && !existsBranch) {
      chosenBranch = candidateBranch;
      chosenPath = candidatePath;
      break;
    }
    if (attempt === 20) {
      throw new TailAgentError(
        'GIT_WORKTREE_ERROR',
        `Could not find an unused branch/path for worktree derived from ${input.branch}`,
        409,
      );
    }
  }

  let baseRef = input.baseRef.trim() || 'HEAD';
  try {
    await runGit(realRoot, ['rev-parse', '--verify', baseRef]);
  } catch {
    baseRef = 'HEAD';
  }

  try {
    await runGit(realRoot, ['worktree', 'add', '-b', chosenBranch, chosenPath, baseRef]);
  } catch (err) {
    throw new TailAgentError(
      'GIT_WORKTREE_ERROR',
      `Failed to create git worktree at ${chosenPath}: ${err instanceof Error ? err.message : String(err)}`,
      500,
    );
  }

  const realPath = safeRealpath(chosenPath);
  let headSha: string | null = null;
  try {
    headSha = (await runGit(realPath, ['rev-parse', '--short', 'HEAD'])).trim() || null;
  } catch {
    headSha = null;
  }

  return {
    path: realPath,
    branch: chosenBranch,
    headSha,
  };
}
