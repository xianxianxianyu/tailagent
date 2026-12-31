import path from "node:path";
import { ActivityLedger, type QueryActivityInput } from "./activity/activity-ledger.ts";
import { KernelEventBus } from "./events/event-bus.ts";
import {
  OmpRpcProcessPool,
  readSessionMessagesFromJsonl,
  type OmpClientFactory,
} from "./omp-pool/process-pool.ts";
import { PlaybookRegistry } from "./playbooks/playbook-registry.ts";
import { AutonomyPolicyGate } from "./pyramid/autonomy-gate.ts";
import { PyramidOrchestrator } from "./pyramid/orchestrator.ts";
import { RoomBus } from "./rooms/room-bus.ts";
import { TriggerEngine } from "./triggers/trigger-engine.ts";
import type {
  ActivityDigest,
  ArchiveEntryRecord,
  DecisionStatus,
  LoadedPlaybook,
  PanelSessionEntry,
  PendingDecisionRecord,
  PlanRecord,
  PlanStatus,
  PlaybookDefinition,
} from "./types.ts";
import { TailagentUriProvider } from "./workspace/uri-provider.ts";
import { WorkspaceManager } from "./workspace/workspace-manager.ts";

export interface TailAgentKernelOptions {
  homeDir: string;
  ompBin?: string;
  clientFactory?: OmpClientFactory;
  idleTtlOverrideMs?: number;
}

/**
 * Unified Kernel facade assembling Plane 1 (WorkspaceManager, SQLite WAL, /proc, tailagent://),
 * Plane 2 (OmpRpcProcessPool, Harnesses, Frozen Prompts), and Plane 3 core (RoomBus,
 * PyramidOrchestrator, TriggerEngine) with zero daemon-only state.
 */
export class TailAgentKernel {
  readonly eventBus: KernelEventBus;
  readonly workspaceManager: WorkspaceManager;
  readonly uriProvider: TailagentUriProvider;
  readonly processPool: OmpRpcProcessPool;
  readonly roomBus: RoomBus;
  readonly playbookRegistry: PlaybookRegistry;
  readonly autonomyGate: AutonomyPolicyGate;
  readonly activityLedger: ActivityLedger;
  readonly orchestrator: PyramidOrchestrator;
  readonly triggerEngine: TriggerEngine;

  constructor(options: TailAgentKernelOptions) {
    this.eventBus = new KernelEventBus();
    this.workspaceManager = new WorkspaceManager(options.homeDir, this.eventBus);

    let poolRef: OmpRpcProcessPool | null = null;
    this.uriProvider = new TailagentUriProvider({
      workspaceManager: this.workspaceManager,
      listPendingApprovals: (slug) => poolRef?.listPendingApprovals(slug) ?? [],
    });

    this.processPool = new OmpRpcProcessPool({
      workspaceManager: this.workspaceManager,
      eventBus: this.eventBus,
      uriProvider: this.uriProvider,
      ompBin: options.ompBin,
      clientFactory: options.clientFactory,
      idleTtlOverrideMs: options.idleTtlOverrideMs,
    });
    poolRef = this.processPool;

    this.roomBus = new RoomBus({
      workspaceManager: this.workspaceManager,
      processPool: this.processPool,
      eventBus: this.eventBus,
    });

    this.playbookRegistry = new PlaybookRegistry({
      workspaceManager: this.workspaceManager,
    });

    this.autonomyGate = new AutonomyPolicyGate({
      workspaceManager: this.workspaceManager,
      roomBus: this.roomBus,
      eventBus: this.eventBus,
    });

    this.processPool.setExtensionUiAutoApprover(({ workspace, session, frame }) => {
      if (!session.runId) return null;
      const run = workspace.db.getRun(session.runId);
      if (!run?.autonomyPolicy) return null;
      const runDir = path.join(workspace.workdir.layout.runsDir, session.runId);
      return this.autonomyGate.evaluateToolApproval(run.autonomyPolicy, {
        role: session.role,
        frame,
        workdirPath: session.workdirPath,
        runDir,
      });
    });

    this.activityLedger = new ActivityLedger({
      workspaceManager: this.workspaceManager,
    });

    this.orchestrator = new PyramidOrchestrator({
      workspaceManager: this.workspaceManager,
      processPool: this.processPool,
      roomBus: this.roomBus,
      eventBus: this.eventBus,
      playbookRegistry: this.playbookRegistry,
      autonomyGate: this.autonomyGate,
      activityLedger: this.activityLedger,
    });

    this.triggerEngine = new TriggerEngine({
      workspaceManager: this.workspaceManager,
      roomBus: this.roomBus,
      eventBus: this.eventBus,
      playbookRegistry: this.playbookRegistry,
    });
  }

  async boot(): Promise<void> {
    await this.workspaceManager.bootFromDisk();
    await this.triggerEngine.start();
  }

  async shutdown(): Promise<void> {
    this.triggerEngine.stop();
    await this.processPool.shutdownAll();
    this.workspaceManager.closeAll();
  }

  async mountWorkspace(repoPath: string, options?: { slug?: string; name?: string }) {
    const mounted = await this.workspaceManager.mountProjectWorkspace(repoPath, options);
    await this.triggerEngine.scanWorkspaceAutomations(mounted);
    return mounted;
  }

  async unmountWorkspace(slug: string): Promise<boolean> {
    const ws = this.workspaceManager.getWorkspaceBySlug(slug);
    if (ws) {
      this.triggerEngine.cleanupWorkspace(slug);
      for (const s of ws.db.listSessions()) {
        await this.processPool.hibernate(s.id, { force: true }).catch(() => {});
      }
    }
    return this.workspaceManager.unmountWorkspace(slug);
  }

  /**
   * Aggregated live Panel view (`Agent × Workdir × Session × Task × Status × Todo × Cost`)
   * rebuilt cleanly across Home and all mounted project workspaces.
   */
  getPanelSnapshot(): PanelSessionEntry[] {
    const pendingBySession = new Map<string, number>();
    for (const appr of this.processPool.listPendingApprovals()) {
      pendingBySession.set(appr.sessionId, (pendingBySession.get(appr.sessionId) ?? 0) + 1);
    }

    const entries: PanelSessionEntry[] = [];
    for (const ws of this.workspaceManager.listWorkspaces()) {
      for (const s of ws.db.listSessions()) {
        const todoCompleted = s.todos.filter((t) => t.status === "completed").length;
        entries.push({
          sessionId: s.id,
          role: s.role,
          layer: s.layer,
          workspaceId: ws.workdir.id,
          workspaceSlug: ws.workdir.slug,
          workdirPath: s.workdirPath,
          runId: s.runId,
          parentSessionId: s.parentSessionId,
          title: s.title,
          semanticState: s.semanticState,
          physicalState: s.physicalState,
          todos: s.todos,
          todoCompleted,
          todoTotal: s.todos.length,
          pendingApprovalCount: pendingBySession.get(s.id) ?? 0,
          tokenIn: s.tokenIn,
          tokenOut: s.tokenOut,
          costUsd: s.costUsd,
          lastActiveAt: s.lastActiveAt,
        });
      }
    }
    return entries.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
  }

  async getSessionMessages(
    sessionId: string,
    limit = 100,
  ): Promise<Array<Record<string, unknown>>> {
    const found = this.workspaceManager.findSessionOwner(sessionId);
    if (!found) throw new Error(`Session not found: ${sessionId}`);
    return readSessionMessagesFromJsonl(found.session.ompSessionPath, limit);
  }

  listPlans(filter?: { status?: PlanStatus; workspaceSlug?: string }): Array<
    PlanRecord & { workspaceSlug: string }
  > {
    const workspaces = filter?.workspaceSlug
      ? [this.workspaceManager.getWorkspaceBySlug(filter.workspaceSlug)].filter(
          (w): w is NonNullable<typeof w> => w !== null,
        )
      : this.workspaceManager.listWorkspaces();
    const out: Array<PlanRecord & { workspaceSlug: string }> = [];
    for (const ws of workspaces) {
      for (const p of ws.db.listPlans({ status: filter?.status })) {
        out.push({ ...p, workspaceSlug: ws.workdir.slug });
      }
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  searchArchive(
    query: string,
    options?: { workspaceSlug?: string; limit?: number },
  ): Array<ArchiveEntryRecord & { workspaceSlug: string }> {
    const limit = options?.limit ?? 20;
    const workspaces = options?.workspaceSlug
      ? [this.workspaceManager.getWorkspaceBySlug(options.workspaceSlug)].filter(
          (w): w is NonNullable<typeof w> => w !== null,
        )
      : this.workspaceManager.listWorkspaces();
    const out: Array<ArchiveEntryRecord & { workspaceSlug: string }> = [];
    for (const ws of workspaces) {
      for (const entry of ws.db.searchArchive(query, limit)) {
        out.push({ ...entry, workspaceSlug: ws.workdir.slug });
      }
    }
    return out.sort((a, b) => b.archivedAt - a.archivedAt).slice(0, limit);
  }

  listPlaybooks(workspaceSlug?: string): Promise<PlaybookDefinition[]> {
    return this.playbookRegistry.listPlaybooks(workspaceSlug);
  }

  listAllPlaybooks(): Promise<PlaybookDefinition[]> {
    return this.playbookRegistry.listAllPlaybooks();
  }

  loadPlaybook(id: string, workspaceSlug?: string): Promise<LoadedPlaybook> {
    return this.playbookRegistry.loadPlaybook(id, workspaceSlug);
  }

  listDecisions(filter?: {
    status?: DecisionStatus | "all";
    workspaceSlug?: string;
    runId?: string;
  }): PendingDecisionRecord[] {
    return this.autonomyGate.listDecisions(filter);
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
    return this.autonomyGate.resolveDecision(decisionId, input);
  }

  queryActivity(input: QueryActivityInput): Promise<ActivityDigest> {
    return this.activityLedger.queryActivity(input);
  }
}
