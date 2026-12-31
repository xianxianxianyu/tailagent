import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { KernelEventBus } from "../events/event-bus.ts";
import {
  OmpRpcClient,
  type OmpRpcSpawnOptions,
  type RpcExtensionUiRequestFrame,
  type RpcHostToolCallFrame,
  type RpcHostToolDefinition,
  type RpcHostUriRequestFrame,
  type RpcOutboundFrame,
} from "../omp-rpc-client.ts";
import { renderSystemPrompt } from "../prompts/system-prompts.ts";
import type {
  ApprovalDecision,
  PendingApproval,
  SessionRecord,
  TodoItem,
} from "../types.ts";
import {
  removeProcPendingApproval,
  writeProcPendingApproval,
  writeProcSessionSnapshot,
} from "../workspace/proc-writer.ts";
import type { TailagentUriProvider } from "../workspace/uri-provider.ts";
import type { MountedWorkspace, WorkspaceManager } from "../workspace/workspace-manager.ts";
import {
  buildHarnessSpawnOptions,
  HARNESS_PROFILES,
  resolveModelForRole,
  splitModelSelector,
} from "./harnesses.ts";
import { getHostToolsForRole } from "./host-tools.ts";

export interface HostToolExecutionContext {
  session: SessionRecord;
  workspace: MountedWorkspace;
  toolName: string;
  arguments: Record<string, unknown>;
  activeHopCount?: number;
}

export type HostToolDispatcher = (
  ctx: HostToolExecutionContext,
) => Promise<{ text: string; isError?: boolean; details?: Record<string, unknown> }>;

export type ExtensionUiAutoApprover = (ctx: {
  workspace: MountedWorkspace;
  session: SessionRecord;
  frame: RpcExtensionUiRequestFrame;
}) => { allow: boolean; reason: string } | null;

export interface OmpClientLike {
  readonly pid: number | undefined;
  onFrame(handler: (frame: RpcOutboundFrame) => void | Promise<void>): () => void;
  onHostToolCall(
    toolName: string,
    handler: (frame: RpcHostToolCallFrame) => Promise<void> | void,
  ): void;
  onHostUriRequest(handler: (frame: RpcHostUriRequestFrame) => Promise<void> | void): void;
  onExtensionUiRequest(handler: (frame: RpcExtensionUiRequestFrame) => Promise<void> | void): void;
  onExit?(
    handler: (info: { code: number | null; signal: NodeJS.Signals | null }) => void,
  ): () => void;
  waitExit?(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  negotiateProtocol(protocolVersion?: number): Promise<{ protocolVersion: number }>;
  setEventFilter(
    events: string[] | null,
    messageUpdates?: "full" | "delta",
  ): Promise<{ events: string[] | null; messageUpdates?: string }>;
  openSession(params: {
    sessionDir?: string;
    sessionId?: string;
    provider?: string;
    modelId?: string;
  }): Promise<{ cancelled: boolean; resumed: boolean; sessionId?: string; sessionFile?: string }>;
  setHostTools(tools: RpcHostToolDefinition[]): Promise<{ toolNames: string[] }>;
  setHostUriSchemes(
    schemes: Array<{ scheme: string; description: string; writable?: boolean; immutable?: boolean }>,
  ): Promise<{ schemes: string[] }>;
  promptAndWait(
    message: string,
    options?: {
      streamingBehavior?: "steer" | "followUp";
      timeoutMs?: number;
      waitForSettled?: boolean;
    },
  ): Promise<{
    assistantText: string | null;
    settled: boolean;
    events: RpcOutboundFrame[];
  }>;
  btwAndWait(
    question: string,
    options?: { recordId?: string; inject?: boolean; timeoutMs?: number },
  ): Promise<{
    deltas: string[];
    finalRecord: {
      id: string;
      question: string;
      answer: string;
      status: string;
      error?: string;
    };
  }>;
  steer(message: string): Promise<unknown>;
  abort(): Promise<void>;
  getSessionStats(): Promise<Record<string, unknown>>;
  sendHostToolResult(
    id: string,
    text: string,
    options?: { isError?: boolean; details?: Record<string, unknown> },
  ): void;
  sendHostUriResult(
    id: string,
    payload: {
      content?: string;
      contentType?: "text/plain" | "text/markdown" | "application/json";
      notes?: string[];
      immutable?: boolean;
      isError?: boolean;
      error?: string;
    },
  ): void;
  sendExtensionUiResponse(payload: Record<string, unknown>): void;
  close(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export type OmpClientFactory = (
  options: OmpRpcSpawnOptions,
  session: SessionRecord,
) => Promise<OmpClientLike>;

export interface OmpRpcProcessPoolOptions {
  workspaceManager: WorkspaceManager;
  eventBus: KernelEventBus;
  uriProvider: TailagentUriProvider;
  ompBin?: string;
  clientFactory?: OmpClientFactory;
  idleTtlOverrideMs?: number;
}

interface PooledEntry {
  sessionId: string;
  workspaceSlug: string;
  client: OmpClientLike;
  settled: boolean;
  busy: boolean;
  intentionalClose: boolean;
  activeHopCount: number | undefined;
  idleTimer: NodeJS.Timeout | null;
  unsubscribeFrame: () => void;
  unsubscribeExit: () => void;
  pendingApprovalIds: Set<string>;
}

async function hasExistingJsonlSession(sessionDir: string): Promise<boolean> {
  try {
    const entries = await readdir(sessionDir);
    return entries.some((name) => name.endsWith(".jsonl"));
  } catch {
    return false;
  }
}

/**
 * Reads main conversation messages from an omp session directory's latest JSONL file,
 * strictly filtering on `entry.type === "message"` (per Phase 0 Probe 4 so `/btw`
 * telemetry `model_usage` records never leak into message views).
 */
export async function readSessionMessagesFromJsonl(
  sessionDir: string,
  limit = 100,
): Promise<Array<Record<string, unknown>>> {
  let entries: string[];
  try {
    entries = await readdir(sessionDir);
  } catch {
    return [];
  }
  const jsonls = entries.filter((name) => name.endsWith(".jsonl"));
  if (jsonls.length === 0) return [];

  const withMtime = await Promise.all(
    jsonls.map(async (name) => {
      const full = path.join(sessionDir, name);
      const st = await stat(full);
      return { full, mtimeMs: st.mtimeMs };
    }),
  );
  withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const latest = withMtime[0]!;
  const content = await readFile(latest.full, "utf8");
  const messages: Array<Record<string, unknown>> = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed.type === "message") {
        messages.push(parsed);
      }
    } catch {
      // Ignore partial/malformed trailing lines.
    }
  }
  return messages.slice(-limit);
}

function extractUsageFromStats(stats: Record<string, unknown>): {
  tokenIn: number;
  tokenOut: number;
  costUsd: number;
} {
  const tokens = (stats.tokens ?? {}) as Record<string, unknown>;
  const tokenIn = Number(tokens.input ?? tokens.inputTokens ?? stats.inputTokens ?? 0) || 0;
  const tokenOut = Number(tokens.output ?? tokens.outputTokens ?? stats.outputTokens ?? 0) || 0;
  const rawCost = stats.cost;
  let costUsd = 0;
  if (typeof rawCost === "number") {
    costUsd = rawCost;
  } else if (rawCost && typeof rawCost === "object") {
    costUsd = Number((rawCost as Record<string, unknown>).total ?? 0) || 0;
  }
  return { tokenIn, tokenOut, costUsd };
}

export class OmpRpcProcessPool {
  private readonly workspaceManager: WorkspaceManager;
  private readonly eventBus: KernelEventBus;
  private readonly uriProvider: TailagentUriProvider;
  private readonly ompBin?: string;
  private readonly clientFactory: OmpClientFactory;
  private readonly idleTtlOverrideMs?: number;

  private readonly entries = new Map<string, PooledEntry>();
  private readonly spawnInFlight = new Map<string, Promise<PooledEntry>>();
  private readonly promptQueues = new Map<string, Promise<void>>();
  private readonly pendingApprovals = new Map<
    string,
    { approval: PendingApproval; workspace: MountedWorkspace }
  >();
  private hostToolDispatcher: HostToolDispatcher | null = null;
  private extensionUiAutoApprover: ExtensionUiAutoApprover | null = null;
  private shuttingDown = false;

  constructor(options: OmpRpcProcessPoolOptions) {
    this.workspaceManager = options.workspaceManager;
    this.eventBus = options.eventBus;
    this.uriProvider = options.uriProvider;
    this.ompBin = options.ompBin;
    this.idleTtlOverrideMs = options.idleTtlOverrideMs;
    this.clientFactory =
      options.clientFactory ??
      (async (spawnOpts) => {
        const { client } = await OmpRpcClient.spawn(spawnOpts);
        return client;
      });
  }

  setHostToolDispatcher(dispatcher: HostToolDispatcher): void {
    this.hostToolDispatcher = dispatcher;
  }

  setExtensionUiAutoApprover(approver: ExtensionUiAutoApprover | null): void {
    this.extensionUiAutoApprover = approver;
  }

  isRunning(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  listPendingApprovals(workspaceSlug?: string): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const item of this.pendingApprovals.values()) {
      if (!workspaceSlug || item.approval.workspaceSlug === workspaceSlug) {
        out.push(item.approval);
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  getPendingApproval(approvalId: string): PendingApproval | null {
    return this.pendingApprovals.get(approvalId)?.approval ?? null;
  }

  async ensureRunning(
    sessionId: string,
    extra?: { runDir?: string; worktreePath?: string; planHash?: string },
  ): Promise<PooledEntry> {
    const existing = this.entries.get(sessionId);
    if (existing) {
      this.clearIdleTimer(existing);
      return existing;
    }

    const inFlight = this.spawnInFlight.get(sessionId);
    if (inFlight) return inFlight;

    const promise = this.spawnAndInitialize(sessionId, extra).finally(() => {
      this.spawnInFlight.delete(sessionId);
    });
    this.spawnInFlight.set(sessionId, promise);
    return promise;
  }

  private async spawnAndInitialize(
    sessionId: string,
    extra?: { runDir?: string; worktreePath?: string; planHash?: string },
  ): Promise<PooledEntry> {
    if (this.shuttingDown) {
      throw new Error(`OmpRpcProcessPool is shutting down; refusing to spawn ${sessionId}`);
    }
    const found = this.workspaceManager.findSessionOwner(sessionId);
    if (!found) {
      throw new Error(`Cannot spawn unknown session: ${sessionId}`);
    }
    const { workspace, session } = found;
    const profile = HARNESS_PROFILES[session.role];

    await Promise.all([
      mkdir(session.ompSessionPath, { recursive: true }),
      mkdir(session.workdirPath, { recursive: true }),
    ]);
    const resuming = await hasExistingJsonlSession(session.ompSessionPath);

    await this.updateSessionAndEmit(workspace, session.id, {
      physicalState: "spawning",
    });

    const systemPrompt = renderSystemPrompt(session.role, {
      workspaceName: workspace.workdir.name,
      workspaceSlug: workspace.workdir.slug,
      runId: session.runId ?? undefined,
      runDir:
        extra?.runDir ??
        (session.runId ? path.join(workspace.workdir.layout.runsDir, session.runId) : undefined),
      worktreePath: extra?.worktreePath ?? session.workdirPath,
      planHash: extra?.planHash,
    });

    const modelOverride = workspace.config.modelOverrides?.[session.role];
    const spawnOpts = buildHarnessSpawnOptions({
      role: session.role,
      cwd: session.workdirPath,
      sessionDir: session.ompSessionPath,
      securityOverlayPath: workspace.workdir.layout.securityOverlayPath,
      systemPrompt,
      modelOverride,
      ompBin: this.ompBin,
    });

    let client: OmpClientLike;
    try {
      client = await this.clientFactory(spawnOpts, session);
    } catch (err) {
      await this.updateSessionAndEmit(workspace, session.id, {
        physicalState: "crashed",
      });
      throw err;
    }

    // B4: Check shuttingDown immediately after clientFactory resolves to avoid leaked child processes.
    if (this.shuttingDown) {
      await client.close(1_000).catch(() => {});
      throw new Error(`OmpRpcProcessPool is shutting down; closed spawned client for ${session.id}`);
    }

    try {
      await client.negotiateProtocol(2);
      await client.setEventFilter(null, "delta");

      if (resuming) {
        const { provider, modelId } = splitModelSelector(
          resolveModelForRole(session.role, modelOverride),
          session.role,
        );
        await client.openSession({
          sessionDir: session.ompSessionPath,
          provider,
          modelId,
        });
      }

      const hostTools = getHostToolsForRole(session.role);
      if (hostTools.length > 0) {
        await client.setHostTools(hostTools);
        for (const tool of hostTools) {
          client.onHostToolCall(tool.name, async (frame) => {
            await this.handleHostToolCall(workspace, session.id, client, frame);
          });
        }
      }

      await client.setHostUriSchemes([
        {
          scheme: "tailagent",
          description:
            "Read-only TailAgent workspace proc snapshots, room tails, run manifests, artifacts, diffs, archive search, and case law.",
          writable: false,
        },
      ]);

      client.onHostUriRequest(async (frame) => {
        if (frame.operation !== "read") {
          client.sendHostUriResult(frame.id, {
            isError: true,
            error: "tailagent:// URIs are strictly read-only",
          });
          return;
        }
        const res = await this.uriProvider.resolve(frame.url, workspace.workdir.slug, {
          sessionId: session.id,
          role: session.role,
        });
        client.sendHostUriResult(frame.id, res);
      });

      const entry: PooledEntry = {
        sessionId: session.id,
        workspaceSlug: workspace.workdir.slug,
        client,
        settled: true,
        busy: false,
        intentionalClose: false,
        activeHopCount: undefined,
        idleTimer: null,
        unsubscribeFrame: () => {},
        unsubscribeExit: () => {},
        pendingApprovalIds: new Set(),
      };

      client.onExtensionUiRequest(async (frame) => {
        await this.handleExtensionUiRequest(workspace, entry, frame);
      });

      entry.unsubscribeFrame = client.onFrame((frame) => {
        this.handleOutboundFrame(workspace, entry, frame);
      });

      // B4: Check shuttingDown right before registering in entries map.
      if (this.shuttingDown) {
        entry.intentionalClose = true;
        entry.unsubscribeFrame();
        await client.close(1_000).catch(() => {});
        throw new Error(`OmpRpcProcessPool is shutting down; aborted registering ${session.id}`);
      }

      if (typeof client.onExit === "function") {
        entry.unsubscribeExit = client.onExit((info) => {
          void this.handleUnexpectedChildExit(workspace, entry, info);
        });
      } else if (typeof client.waitExit === "function") {
        void client.waitExit().then((info) => {
          void this.handleUnexpectedChildExit(workspace, entry, info);
        });
      }

      this.entries.set(session.id, entry);
      await this.updateSessionAndEmit(workspace, session.id, {
        physicalState: "idle",
      });
      return entry;
    } catch (err) {
      await client.close(1_000).catch(() => {});
      await this.updateSessionAndEmit(workspace, session.id, {
        physicalState: "crashed",
      });
      throw err;
    }
  }

  async prompt(
    sessionId: string,
    message: string,
    options?: {
      timeoutMs?: number;
      runDir?: string;
      worktreePath?: string;
      planHash?: string;
      hopCount?: number;
    },
  ): Promise<{ assistantText: string | null; settled: boolean }> {
    // Serialize concurrent turns per sessionId so a wake (e.g., human confirming a plan
    // right as director finishes request_plan_confirm) queues cleanly until session_settled.
    const previous = this.promptQueues.get(sessionId) ?? Promise.resolve();
    const gate = Promise.withResolvers<void>();
    const tail = previous.then(() => gate.promise);
    this.promptQueues.set(sessionId, tail);

    await previous;
    try {
      return await this.executePrompt(sessionId, message, options);
    } finally {
      gate.resolve();
      if (this.promptQueues.get(sessionId) === tail) {
        this.promptQueues.delete(sessionId);
      }
    }
  }

  private async executePrompt(
    sessionId: string,
    message: string,
    options?: {
      timeoutMs?: number;
      runDir?: string;
      worktreePath?: string;
      planHash?: string;
      hopCount?: number;
    },
  ): Promise<{ assistantText: string | null; settled: boolean }> {
    const found = this.workspaceManager.findSessionOwner(sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    const { workspace } = found;

    const entry = await this.ensureRunning(sessionId, options);
    this.clearIdleTimer(entry);
    entry.busy = true;
    entry.settled = false;
    entry.activeHopCount = options?.hopCount;

    await this.updateSessionAndEmit(workspace, sessionId, {
      physicalState: "running",
    });

    try {
      const defaultTimeoutMs = found.session.role === "director" ? 900_000 : 360_000;
      const result = await entry.client.promptAndWait(message, {
        timeoutMs: options?.timeoutMs ?? defaultTimeoutMs,
        waitForSettled: true,
      });

      entry.settled = result.settled;
      entry.busy = false;

      // Record exact usage telemetry from omp stats (tokenBudget = unlimited).
      try {
        const stats = await entry.client.getSessionStats();
        if (this.shuttingDown || workspace.db.isClosed()) {
          return { assistantText: result.assistantText, settled: result.settled };
        }
        const usage = extractUsageFromStats(stats);
        const updated = workspace.db.updateSessionStates(sessionId, {
          physicalState: "idle",
          tokenIn: usage.tokenIn,
          tokenOut: usage.tokenOut,
          costUsd: usage.costUsd,
        });
        if (updated) {
          await writeProcSessionSnapshot(workspace.workdir.layout, updated);
          this.eventBus.emit({
            type: "usage",
            sessionId,
            workspaceSlug: workspace.workdir.slug,
            tokenIn: updated.tokenIn,
            tokenOut: updated.tokenOut,
            costUsd: updated.costUsd,
            timestamp: Date.now(),
          });
          this.eventBus.emit({
            type: "session_state",
            sessionId,
            workspaceSlug: workspace.workdir.slug,
            semanticState: updated.semanticState,
            physicalState: updated.physicalState,
            timestamp: Date.now(),
          });
        }
      } catch {
        await this.updateSessionAndEmit(workspace, sessionId, {
          physicalState: "idle",
        });
      }

      if (entry.settled) {
        this.scheduleIdleHibernation(workspace, entry);
      }

      return {
        assistantText: result.assistantText,
        settled: result.settled,
      };
    } catch (err) {
      entry.busy = false;
      // B4: Purge any lingering pending approvals if prompt timed out or errored.
      const hadApprovals = entry.pendingApprovalIds.size > 0;
      if (hadApprovals) {
        await this.purgeEntryPendingApprovals(workspace, entry, "prompt_failed");
      }
      if (!this.shuttingDown && !workspace.db.isClosed()) {
        // Only transition to idle if entry is still alive in the pool (was not evicted by crash).
        if (this.entries.get(sessionId) === entry) {
          const current = workspace.db.getSession(sessionId);
          await this.updateSessionAndEmit(workspace, sessionId, {
            physicalState: "idle",
            ...(current?.semanticState === "waiting_human" ? { semanticState: "active" } : {}),
          });
        }
      }
      throw err;
    } finally {
      entry.activeHopCount = undefined;
    }
  }

  async steer(sessionId: string, message: string, actor = "human"): Promise<{ delivered: boolean }> {
    const found = this.workspaceManager.findSessionOwner(sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    const { workspace, session } = found;

    workspace.db.insertHumanIntervention({
      id: `hi_${randomUUID().slice(0, 12)}`,
      sessionId,
      kind: "direct_steer",
      payload: { message },
      decision: { steered: true },
      actor,
      createdAt: Date.now(),
      resolvedAt: Date.now(),
      consumedByDirectorAt: null,
    });
    await writeProcSessionSnapshot(workspace.workdir.layout, session, {
      humanIntervened: true,
    });

    const entry = this.entries.get(sessionId);
    if (!entry) {
      return { delivered: false };
    }
    await entry.client.steer(message);
    return { delivered: true };
  }

  async btw(
    sessionId: string,
    question: string,
    timeoutMs = 60_000,
  ): Promise<{ answer: string; deltas: string[]; status: string }> {
    const entry = await this.ensureRunning(sessionId);
    try {
      const res = await entry.client.btwAndWait(question, {
        inject: false,
        timeoutMs,
      });
      return {
        answer: res.finalRecord.answer,
        deltas: res.deltas,
        status: res.finalRecord.status,
      };
    } finally {
      // NB: Reschedule idle hibernation TTL after btw() finishes when session is idle & settled.
      if (
        !this.shuttingDown &&
        this.entries.get(sessionId) === entry &&
        entry.settled &&
        !entry.busy &&
        entry.pendingApprovalIds.size === 0
      ) {
        const found = this.workspaceManager.findSessionOwner(sessionId);
        if (found) {
          this.scheduleIdleHibernation(found.workspace, entry);
        }
      }
    }
  }

  async abort(sessionId: string, actor = "human"): Promise<{ aborted: boolean }> {
    const found = this.workspaceManager.findSessionOwner(sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    const { workspace } = found;

    workspace.db.insertHumanIntervention({
      id: `hi_${randomUUID().slice(0, 12)}`,
      sessionId,
      kind: "abort",
      payload: {},
      decision: { aborted: true },
      actor,
      createdAt: Date.now(),
      resolvedAt: Date.now(),
      consumedByDirectorAt: null,
    });

    const entry = this.entries.get(sessionId);
    if (!entry) return { aborted: false };
    await entry.client.abort();
    return { aborted: true };
  }

  async hibernate(sessionId: string, options?: { force?: boolean }): Promise<boolean> {
    const entry = this.entries.get(sessionId);
    if (!entry) return false;
    if (!options?.force && (!entry.settled || entry.busy || entry.pendingApprovalIds.size > 0)) {
      throw new Error(
        `Refusing to hibernate session ${sessionId} before session_settled (busy=${entry.busy}, settled=${entry.settled}, pendingApprovals=${entry.pendingApprovalIds.size})`,
      );
    }
    entry.intentionalClose = true;
    this.clearIdleTimer(entry);
    entry.unsubscribeFrame();
    entry.unsubscribeExit();
    this.entries.delete(sessionId);

    const found = this.workspaceManager.findSessionOwner(sessionId);
    if (entry.pendingApprovalIds.size > 0 && found) {
      await this.purgeEntryPendingApprovals(found.workspace, entry, "hibernated");
    } else {
      for (const approvalId of entry.pendingApprovalIds) {
        const pending = this.pendingApprovals.get(approvalId);
        if (pending) {
          this.pendingApprovals.delete(approvalId);
          await removeProcPendingApproval(pending.workspace.workdir.layout, approvalId).catch(() => {});
        }
      }
      entry.pendingApprovalIds.clear();
    }

    await entry.client.close(2_000).catch(() => {});

    if (found) {
      const current = found.workspace.db.getSession(sessionId);
      await this.updateSessionAndEmit(found.workspace, sessionId, {
        physicalState: "hibernated",
        ...(current?.semanticState === "waiting_human" ? { semanticState: "active" } : {}),
      });
    }
    return true;
  }

  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
  ): Promise<PendingApproval> {
    const record = this.pendingApprovals.get(approvalId);
    if (!record) {
      throw new Error(`Pending approval not found: ${approvalId}`);
    }
    const { approval, workspace } = record;
    const entry = this.entries.get(approval.sessionId);

    this.pendingApprovals.delete(approvalId);
    entry?.pendingApprovalIds.delete(approvalId);

    const payload: Record<string, unknown> = { id: approval.rpcRequestId };
    if (decision.cancelled) {
      payload.cancelled = true;
    } else if (approval.method === "confirm") {
      payload.confirmed = decision.value !== "Deny" && decision.value !== "false";
    } else if (decision.value !== undefined) {
      payload.value = decision.value;
    } else {
      payload.value = "Deny";
    }

    if (entry) {
      entry.client.sendExtensionUiResponse(payload);
    }

    workspace.db.resolveHumanIntervention(
      approvalId,
      { value: decision.value, cancelled: Boolean(decision.cancelled) },
      decision.actor ?? "human",
    );
    await removeProcPendingApproval(workspace.workdir.layout, approvalId);

    await this.updateSessionAndEmit(workspace, approval.sessionId, {
      semanticState: "active",
    });

    this.eventBus.emit({
      type: "approval_resolved",
      approvalId,
      sessionId: approval.sessionId,
      decision,
      timestamp: Date.now(),
    });
    return approval;
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    // B4: Await all in-flight spawns so they observe shuttingDown and close their clients cleanly.
    if (this.spawnInFlight.size > 0) {
      await Promise.allSettled(this.spawnInFlight.values());
    }
    const ids = Array.from(this.entries.keys());
    await Promise.all(ids.map((id) => this.hibernate(id, { force: true }).catch(() => {})));
    const pendingQueues = Array.from(this.promptQueues.values());
    if (pendingQueues.length > 0) {
      const timeout = Promise.withResolvers<void>();
      const timer = setTimeout(() => timeout.resolve(), 500);
      timer.unref?.();
      await Promise.race([Promise.allSettled(pendingQueues), timeout.promise]);
      clearTimeout(timer);
    }
  }

  private async handleUnexpectedChildExit(
    workspace: MountedWorkspace,
    entry: PooledEntry,
    info: { code: number | null; signal: NodeJS.Signals | null },
  ): Promise<void> {
    if (entry.intentionalClose || this.entries.get(entry.sessionId) !== entry) {
      return;
    }
    this.clearIdleTimer(entry);
    entry.unsubscribeFrame();
    entry.unsubscribeExit();
    this.entries.delete(entry.sessionId);
    entry.busy = false;
    entry.settled = true;

    await this.purgeEntryPendingApprovals(
      workspace,
      entry,
      `child_exited(code=${String(info.code)},signal=${String(info.signal)})`,
    );

    if (!this.shuttingDown && !workspace.db.isClosed()) {
      const current = workspace.db.getSession(entry.sessionId);
      await this.updateSessionAndEmit(workspace, entry.sessionId, {
        physicalState: "crashed",
        ...(current?.semanticState === "waiting_human" ? { semanticState: "active" } : {}),
      });
    }
  }

  private async purgeEntryPendingApprovals(
    workspace: MountedWorkspace,
    entry: PooledEntry,
    reason: string,
  ): Promise<void> {
    const ids = Array.from(entry.pendingApprovalIds);
    entry.pendingApprovalIds.clear();
    for (const approvalId of ids) {
      const pending = this.pendingApprovals.get(approvalId);
      this.pendingApprovals.delete(approvalId);
      const targetWs = pending?.workspace ?? workspace;
      await removeProcPendingApproval(targetWs.workdir.layout, approvalId).catch(() => {});
      if (!targetWs.db.isClosed()) {
        targetWs.db.resolveHumanIntervention(
          approvalId,
          { cancelled: true, reason },
          "system",
        );
      }
      this.eventBus.emit({
        type: "approval_resolved",
        approvalId,
        sessionId: entry.sessionId,
        decision: { cancelled: true, actor: "system" },
        timestamp: Date.now(),
      });
    }
  }

  private async handleHostToolCall(
    workspace: MountedWorkspace,
    sessionId: string,
    client: OmpClientLike,
    frame: RpcHostToolCallFrame,
  ): Promise<void> {
    const session = workspace.db.getSession(sessionId);
    if (!session || !this.hostToolDispatcher) {
      client.sendHostToolResult(frame.id, `No host tool dispatcher registered for ${frame.toolName}`, {
        isError: true,
      });
      return;
    }
    try {
      const entry = this.entries.get(sessionId);
      const result = await this.hostToolDispatcher({
        session,
        workspace,
        toolName: frame.toolName,
        arguments: frame.arguments ?? {},
        activeHopCount: entry?.activeHopCount,
      });
      client.sendHostToolResult(frame.id, result.text, {
        isError: result.isError,
        details: result.details,
      });
    } catch (err) {
      client.sendHostToolResult(
        frame.id,
        err instanceof Error ? err.message : String(err),
        { isError: true },
      );
    }
  }

  private async handleExtensionUiRequest(
    workspace: MountedWorkspace,
    entry: PooledEntry,
    frame: RpcExtensionUiRequestFrame,
  ): Promise<void> {
    // Ignore fire-and-forget TUI notification frames (e.g. setWidget, setStatus, notify, setTitle)
    // that omp emits in rpc-ui mode; only interactive blocking dialogs require approval/response.
    if (frame.approval !== true && !Object.hasOwn(INTERACTIVE_EXTENSION_UI_METHODS, frame.method)) {
      return;
    }

    const session = workspace.db.getSession(entry.sessionId);
    if (
      session &&
      this.extensionUiAutoApprover &&
      frame.approval === true &&
      (frame.method === "confirm" || frame.method === "select")
    ) {
      const decision = this.extensionUiAutoApprover({ workspace, session, frame });
      if (decision?.allow) {
        let payload: Record<string, unknown> | null = null;
        let chosenValue: string | boolean = true;

        if (frame.method === "confirm") {
          payload = { id: frame.id, confirmed: true };
          chosenValue = true;
        } else {
          const opts = Array.isArray(frame.options)
            ? frame.options.filter((o): o is string => typeof o === "string")
            : [];
          // Always choose an unambiguous single-call approval option (never session-cached,
          // directory/file-scoped, or permanent). If no unambiguous once-option exists,
          // fail closed and fall through to a human PendingApproval.
          const onceOpt =
            opts.find(
              (o) =>
                /^(?:approve|allow)\s+once$/i.test(o.trim()) &&
                !SESSION_OR_PERMANENT_APPROVAL_RE.test(o) &&
                !DENY_APPROVAL_OPTION_RE.test(o),
            ) ??
            opts.find((o) => /^(?:approve|allow)$/i.test(o.trim())) ??
            opts.find(
              (o) =>
                /\bonce\b/i.test(o) &&
                !SESSION_OR_PERMANENT_APPROVAL_RE.test(o) &&
                !DENY_APPROVAL_OPTION_RE.test(o),
            ) ??
            opts.find(
              (o) =>
                /\b(approve|allow)\b/i.test(o) &&
                !SESSION_OR_PERMANENT_APPROVAL_RE.test(o) &&
                !DENY_APPROVAL_OPTION_RE.test(o),
            );
          if (onceOpt) {
            payload = { id: frame.id, value: onceOpt };
            chosenValue = onceOpt;
          }
        }

        if (payload) {
          entry.client.sendExtensionUiResponse(payload);

          const now = Date.now();
          workspace.db.insertHumanIntervention({
            id: `appr_auto_${randomUUID().slice(0, 10)}`,
            sessionId: entry.sessionId,
            kind: "approval",
            payload: {
              rpcRequestId: frame.id,
              method: frame.method,
              title: frame.title ?? frame.message ?? "",
              autoApproved: true,
              reason: decision.reason,
            },
            decision: { value: chosenValue, autoApproved: true },
            actor: "autonomy_policy",
            createdAt: now,
            resolvedAt: now,
            consumedByDirectorAt: now,
          });
          return;
        }
      }
    }

    const approvalId = `appr_${randomUUID().slice(0, 12)}`;
    const approval: PendingApproval = {
      id: approvalId,
      sessionId: entry.sessionId,
      workdirId: workspace.workdir.id,
      workspaceSlug: workspace.workdir.slug,
      runId: session?.runId ?? null,
      rpcRequestId: frame.id,
      method: frame.method,
      title: frame.title ?? frame.message ?? `Approval required (${frame.method})`,
      ...(frame.message ? { message: frame.message } : {}),
      options: Array.isArray(frame.options) ? frame.options : ["Approve", "Deny"],
      ...(frame.toolCallId ? { toolCallId: frame.toolCallId } : {}),
      approval: frame.approval !== false,
      createdAt: Date.now(),
    };

    this.pendingApprovals.set(approvalId, { approval, workspace });
    entry.pendingApprovalIds.add(approvalId);

    workspace.db.insertHumanIntervention({
      id: approvalId,
      sessionId: entry.sessionId,
      kind: frame.method === "ask" ? "ask_form" : "approval",
      payload: approval as unknown as Record<string, unknown>,
      decision: null,
      actor: "pending",
      createdAt: approval.createdAt,
      resolvedAt: null,
      consumedByDirectorAt: null,
    });

    await writeProcPendingApproval(workspace.workdir.layout, approval);
    // If the approval was already resolved, timed out, or purged by child exit while writing to disk,
    // remove the just-written proc file and skip transitioning back to waiting_human.
    if (
      this.shuttingDown ||
      this.entries.get(entry.sessionId) !== entry ||
      !entry.pendingApprovalIds.has(approvalId)
    ) {
      await removeProcPendingApproval(workspace.workdir.layout, approvalId).catch(() => {});
      return;
    }

    await this.updateSessionAndEmit(workspace, entry.sessionId, {
      semanticState: "waiting_human",
    });

    const now = Date.now();
    this.eventBus.emit({
      type: "extension_ui_request",
      approval,
      timestamp: now,
    });
    this.eventBus.emit({
      type: "approval_pending",
      approval,
      timestamp: now,
    });
  }

  private handleOutboundFrame(
    workspace: MountedWorkspace,
    entry: PooledEntry,
    frame: RpcOutboundFrame,
  ): void {
    if (frame.type === "message_update") {
      const evt = (frame as Record<string, unknown>).assistantMessageEvent as
        | Record<string, unknown>
        | undefined;
      const delta = typeof evt?.delta === "string" ? evt.delta : null;
      if (delta) {
        this.eventBus.emit({
          type: "delta",
          sessionId: entry.sessionId,
          workspaceSlug: workspace.workdir.slug,
          delta,
          timestamp: Date.now(),
        });
      }
      return;
    }

    if (frame.type === "todo_updated") {
      if (this.shuttingDown || workspace.db.isClosed()) return;
      const rawTodos = (frame as Record<string, unknown>).todos;
      const todos = normalizeTodos(rawTodos);
      const updated = workspace.db.updateSessionStates(entry.sessionId, { todos });
      if (updated) {
        void writeProcSessionSnapshot(workspace.workdir.layout, updated);
      }
      this.eventBus.emit({
        type: "todo_updated",
        sessionId: entry.sessionId,
        workspaceSlug: workspace.workdir.slug,
        todos,
        timestamp: Date.now(),
      });
      return;
    }

    if (frame.type === "session_settled") {
      entry.settled = true;
      if (!entry.busy) {
        this.scheduleIdleHibernation(workspace, entry);
      }
    }
  }

  private scheduleIdleHibernation(workspace: MountedWorkspace, entry: PooledEntry): void {
    this.clearIdleTimer(entry);
    const session = workspace.db.getSession(entry.sessionId);
    if (!session) return;
    const ttl = this.idleTtlOverrideMs ?? HARNESS_PROFILES[session.role].idleTtlMs;
    if (ttl <= 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.settled && !entry.busy && entry.pendingApprovalIds.size === 0) {
        void this.hibernate(entry.sessionId).catch(() => {});
      }
    }, ttl);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: PooledEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private async updateSessionAndEmit(
    workspace: MountedWorkspace,
    sessionId: string,
    patch: Parameters<MountedWorkspace["db"]["updateSessionStates"]>[1],
  ): Promise<void> {
    if (this.shuttingDown || workspace.db.isClosed()) return;
    const updated = workspace.db.updateSessionStates(sessionId, patch);
    if (!updated) return;
    await writeProcSessionSnapshot(workspace.workdir.layout, updated);
    this.eventBus.emit({
      type: "session_state",
      sessionId: updated.id,
      workspaceSlug: workspace.workdir.slug,
      semanticState: updated.semanticState,
      physicalState: updated.physicalState,
      timestamp: Date.now(),
    });
  }
}

/**
 * Blocking interactive `extension_ui_request` methods in omp rpc-ui mode that
 * expect an `extension_ui_response`. Non-interactive display notifications
 * (such as `setWidget`, `setStatus`, `notify`, `setTitle`, `setWorkingMessage`)
 * are ignored so they never create bogus PendingApprovals or stall sessions.
 */
const INTERACTIVE_EXTENSION_UI_METHODS: Record<string, true> = {
  select: true,
  confirm: true,
  input: true,
  editor: true,
  ask: true,
  custom: true,
};

/**
 * Matches any option text that would grant session-cached, directory/file-scoped,
 * or permanent approval rather than a strict single-call approval.
 */
const SESSION_OR_PERMANENT_APPROVAL_RE =
  /session|always|remember|all|permanent|forever|project|cached|directory|folder|\bfile\b/i;

const DENY_APPROVAL_OPTION_RE = /\b(deny|reject|cancel|decline|abort|no)\b/i;

function normalizeTodos(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TodoItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const content = String(rec.content ?? rec.title ?? rec.text ?? "").trim();
    if (!content) continue;
    out.push({
      ...(typeof rec.id === "string" ? { id: rec.id } : {}),
      content,
      status: typeof rec.status === "string" ? rec.status : "pending",
    });
  }
  return out;
}
