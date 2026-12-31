import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  PendingApproval,
  SessionRecord,
  WorkdirLayout,
  WorktreeRecord,
} from "../types.ts";

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmpPath, filePath);
}

export interface ProcSessionSnapshot {
  id: string;
  workdirId: string;
  runId: string | null;
  parentSessionId: string | null;
  role: SessionRecord["role"];
  layer: SessionRecord["layer"];
  workdirPath: string;
  semanticState: SessionRecord["semanticState"];
  physicalState: SessionRecord["physicalState"];
  title: string;
  todos: SessionRecord["todos"];
  summary: string | null;
  tokenIn: number;
  tokenOut: number;
  costUsd: number;
  humanIntervened: boolean;
  lastActiveAt: number;
  updatedAt: number;
}

export async function writeProcSessionSnapshot(
  layout: WorkdirLayout,
  session: SessionRecord,
  options?: { humanIntervened?: boolean },
): Promise<string> {
  const filePath = path.join(layout.procSessionsDir, `${session.id}.json`);
  const payload: ProcSessionSnapshot = {
    id: session.id,
    workdirId: session.workdirId,
    runId: session.runId,
    parentSessionId: session.parentSessionId,
    role: session.role,
    layer: session.layer,
    workdirPath: session.workdirPath,
    semanticState: session.semanticState,
    physicalState: session.physicalState,
    title: session.title,
    todos: session.todos,
    summary: session.summary,
    tokenIn: session.tokenIn,
    tokenOut: session.tokenOut,
    costUsd: session.costUsd,
    humanIntervened: options?.humanIntervened ?? false,
    lastActiveAt: session.lastActiveAt,
    updatedAt: Date.now(),
  };
  await atomicWriteJson(filePath, payload);
  return filePath;
}

export async function writeProcLocksSnapshot(
  layout: WorkdirLayout,
  worktrees: WorktreeRecord[],
): Promise<string> {
  const locks = worktrees
    .filter((wt) => wt.activeWriterSessionId !== null)
    .map((wt) => ({
      worktreeId: wt.id,
      runId: wt.runId,
      path: wt.path,
      branch: wt.branch,
      activeWriterSessionId: wt.activeWriterSessionId,
      status: wt.status,
    }));
  await atomicWriteJson(layout.procLocksPath, {
    updatedAt: Date.now(),
    activeLocks: locks,
  });
  return layout.procLocksPath;
}

export async function writeProcPendingApproval(
  layout: WorkdirLayout,
  approval: PendingApproval,
): Promise<string> {
  const filePath = path.join(layout.procApprovalsPendingDir, `${approval.id}.json`);
  await atomicWriteJson(filePath, approval);
  return filePath;
}

export async function removeProcPendingApproval(
  layout: WorkdirLayout,
  approvalId: string,
): Promise<void> {
  const filePath = path.join(layout.procApprovalsPendingDir, `${approvalId}.json`);
  await rm(filePath, { force: true });
}

export async function purgeProcPendingApprovals(layout: WorkdirLayout): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(layout.procApprovalsPendingDir);
  } catch {
    return;
  }
  await Promise.all(
    entries
      .filter((name) => name.endsWith(".json"))
      .map((name) => rm(path.join(layout.procApprovalsPendingDir, name), { force: true })),
  );
}
