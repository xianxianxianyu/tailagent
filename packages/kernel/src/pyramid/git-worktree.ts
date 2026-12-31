import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

export async function getHeadCommit(repoPath: string): Promise<string> {
  return (await runGit(["rev-parse", "HEAD"], repoPath)).trim();
}

export async function getCurrentBranch(repoPath: string): Promise<string> {
  return (await runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoPath)).trim();
}

export async function getGitStatusPorcelain(dir: string): Promise<string> {
  return (await runGit(["status", "--porcelain"], dir)).trim();
}

export interface GitTreeSnapshot {
  head: string;
  statusPorcelain: string;
  stagedDiffSha256: string;
  unstagedDiffSha256: string;
}

/**
 * Captures HEAD commit, working tree status, and SHA-256 digests of staged & unstaged diffs
 * so verifier zero-mutation enforcement (INV-4 / B6) catches both working-tree edits and `git commit`.
 */
export async function snapshotGitTreeState(dir: string): Promise<GitTreeSnapshot> {
  const [head, statusPorcelain, stagedDiff, unstagedDiff] = await Promise.all([
    getHeadCommit(dir),
    getGitStatusPorcelain(dir),
    runGit(["diff", "--cached"], dir),
    runGit(["diff"], dir),
  ]);
  return {
    head,
    statusPorcelain,
    stagedDiffSha256: createHash("sha256").update(stagedDiff, "utf8").digest("hex"),
    unstagedDiffSha256: createHash("sha256").update(unstagedDiff, "utf8").digest("hex"),
  };
}

export async function createGitWorktree(params: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
}): Promise<void> {
  await mkdir(path.dirname(params.worktreePath), { recursive: true });
  await runGit(
    ["worktree", "add", "-b", params.branch, params.worktreePath, params.baseCommit],
    params.repoPath,
  );
}

export async function commitWorktreeChangesIfDirty(
  worktreePath: string,
  message: string,
): Promise<string | null> {
  const status = await getGitStatusPorcelain(worktreePath);
  if (!status) return null;
  await runGit(["add", "-A"], worktreePath);
  await runGit(
    [
      "-c",
      "user.name=TailAgent Coder",
      "-c",
      "user.email=coder@tailagent.local",
      "commit",
      "-m",
      message,
    ],
    worktreePath,
  );
  return getHeadCommit(worktreePath);
}

export async function getWorktreeDiff(worktreePath: string, baseCommit: string): Promise<string> {
  const committed = await runGit(["diff", `${baseCommit}..HEAD`], worktreePath);
  const working = await runGit(["diff"], worktreePath);
  return [committed, working].filter(Boolean).join("\n");
}

export async function mergeWorktreeBranch(params: {
  repoPath: string;
  targetBranch: string;
  sourceBranch: string;
  commitMessage: string;
}): Promise<{ mergeCommit: string; patchId: string | null }> {
  const current = await getCurrentBranch(params.repoPath);
  if (current !== params.targetBranch) {
    await runGit(["checkout", params.targetBranch], params.repoPath);
  }
  await runGit(
    [
      "-c",
      "user.name=TailAgent Kernel",
      "-c",
      "user.email=kernel@tailagent.local",
      "merge",
      "--no-ff",
      params.sourceBranch,
      "-m",
      params.commitMessage,
    ],
    params.repoPath,
  );
  const mergeCommit = await getHeadCommit(params.repoPath);

  let patchId: string | null = null;
  try {
    const diffText = await runGit(["show", "--format=", mergeCommit], params.repoPath);
    if (diffText.trim()) {
      const { promise, resolve } = Promise.withResolvers<string | null>();
      const child = execFile(
        "git",
        ["patch-id", "--stable"],
        { cwd: params.repoPath },
        (err, out) => {
          if (err) return resolve(null);
          resolve(out.trim().split(/\s+/)[0] ?? null);
        },
      );
      child.stdin?.end(diffText);
      patchId = await promise;
    }
  } catch {
    patchId = null;
  }

  return { mergeCommit, patchId };
}

export async function removeGitWorktree(params: {
  repoPath: string;
  worktreePath: string;
  branch?: string;
}): Promise<void> {
  await runGit(["worktree", "remove", "--force", params.worktreePath], params.repoPath).catch(
    () => {},
  );
  if (params.branch) {
    await runGit(["branch", "-D", params.branch], params.repoPath).catch(() => {});
  }
}
