import type { WsFrame } from './protocol.ts';
import type { TailAgentStorage } from './storage.ts';
import type { PeerTransport } from './transport.ts';
import {
  deriveProjectSlug,
  type FleetTaskCounts,
  type FleetTelemetryHandSessionSummary,
  type FleetTelemetryProjectSummary,
  type FleetTelemetrySnapshot,
  type FleetTelemetryTaskSummary,
  type FleetTelemetryWorkspaceSummary,
  type NodeAgentSettings,
  type PeerConnectionAuth,
  type PeerId,
  type PlaybookCatalogSummary,
  type TaskRecord,
} from './types.ts';

const TELEMETRY_THROTTLE_MS = 800;

export interface FleetTelemetryManagerCallbacks {
  readonly getSelfIdentity: () => {
    readonly peerId: PeerId;
    readonly displayName: string;
    readonly agentHandle: string;
    readonly pluginVersion?: string;
  };
  readonly getNodeSettings: () => NodeAgentSettings;
  readonly getPlaybooksSummary: () => PlaybookCatalogSummary;
  readonly getRoomCount: () => number;
  readonly getPendingGcCount: () => number;
  readonly getPendingMergeCount: () => number;
  readonly isSameAccountPeer: (peerId: PeerId) => boolean;
  readonly onRemoteTelemetryUpdated: () => void;
}

export function accumulateTaskCounts(tasks: readonly TaskRecord[]): FleetTaskCounts {
  let drafting = 0;
  let queued = 0;
  let running = 0;
  let done = 0;
  let cancelled = 0;
  for (const task of tasks) {
    if (task.status === 'drafting' || task.status === 'ready') drafting += 1;
    else if (task.status === 'queued') queued += 1;
    else if (
      task.status === 'dispatching' ||
      task.status === 'running' ||
      task.status === 'awaiting_approval' ||
      task.status === 'verifying'
    ) {
      running += 1;
    } else if (task.status === 'completed' || task.status === 'merged' || task.status === 'ready_to_merge') {
      done += 1;
    } else {
      cancelled += 1;
    }
  }
  return { drafting, queued, running, done, cancelled, total: tasks.length };
}

/**
 * Publishes and receives compact, zero-path `fleet.telemetry` snapshots over the
 * authenticated Peer WS channel. Strictly excludes LAN `room-guest` and non-same-account peers.
 */
export class FleetTelemetryManager {
  private readonly localPeerId: PeerId;
  private readonly storage: TailAgentStorage;
  private readonly transport: PeerTransport;
  private readonly callbacks: FleetTelemetryManagerCallbacks;
  private readonly now: () => number;
  private readonly remoteSnapshots = new Map<PeerId, FleetTelemetrySnapshot>();
  private publishTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(options: {
    readonly localPeerId: PeerId;
    readonly storage: TailAgentStorage;
    readonly transport: PeerTransport;
    readonly callbacks: FleetTelemetryManagerCallbacks;
    readonly now?: () => number;
  }) {
    this.localPeerId = options.localPeerId;
    this.storage = options.storage;
    this.transport = options.transport;
    this.callbacks = options.callbacks;
    this.now = options.now ?? Date.now;
  }

  stop(): void {
    this.stopped = true;
    if (this.publishTimer) {
      clearTimeout(this.publishTimer);
      this.publishTimer = null;
    }
    this.remoteSnapshots.clear();
  }

  clearPeer(peerId: PeerId): void {
    if (this.remoteSnapshots.delete(peerId)) {
      this.callbacks.onRemoteTelemetryUpdated();
    }
  }

  getRemoteSnapshot(peerId: PeerId): FleetTelemetrySnapshot | undefined {
    if (!this.callbacks.isSameAccountPeer(peerId)) return undefined;
    return this.remoteSnapshots.get(peerId);
  }

  buildLocalSnapshot(): FleetTelemetrySnapshot {
    const self = this.callbacks.getSelfIdentity();
    const settings = this.callbacks.getNodeSettings();
    const playbooks = this.callbacks.getPlaybooksSummary();
    const projects = this.storage.assets.listProjects(this.localPeerId);
    const workspaces = this.storage.assets.listWorkspaces({
      peerId: this.localPeerId,
      includeRemoved: false,
    });
    const localTasks = this.storage.assets.listTasks({ ownerPeerId: this.localPeerId });
    const handSessions = this.storage.assets.listHandSessions({ peerId: this.localPeerId });
    const projectSlugById = new Map(projects.map((p) => [p.projectId, deriveProjectSlug(p)]));
    const workspaceById = new Map(workspaces.map((w) => [w.workspaceId, w]));

    const activeSessionsByWs = new Map<string, number>();
    for (const hs of handSessions) {
      if (hs.status === 'running' || hs.status === 'awaiting_approval' || hs.status === 'draining') {
        activeSessionsByWs.set(hs.workspaceId, (activeSessionsByWs.get(hs.workspaceId) ?? 0) + 1);
      }
    }
    const lockedWs = new Set<string>();
    for (const task of localTasks) {
      if (task.writeLockHeld && task.workspaceId) lockedWs.add(task.workspaceId);
    }

    const projectSummaries: FleetTelemetryProjectSummary[] = projects.map((project) => {
      const wsList = workspaces.filter((ws) => ws.projectId === project.projectId);
      return {
        slug: projectSlugById.get(project.projectId) ?? deriveProjectSlug(project),
        name: project.name,
        defaultBranch: project.defaultBranch,
        workspaceCount: wsList.length,
        worktreeCount: wsList.filter((ws) => ws.kind === 'worktree').length,
        dirtyCount: wsList.filter((ws) => ws.isDirty).length,
      };
    });

    const workspaceSummaries: FleetTelemetryWorkspaceSummary[] = workspaces.map((ws) => ({
      projectSlug: projectSlugById.get(ws.projectId) ?? 'project',
      branch: ws.branch,
      kind: ws.kind,
      isDirty: ws.isDirty,
      dirtyCount: ws.dirtyCount,
      status: ws.status,
      writeLocked: lockedWs.has(ws.workspaceId),
      activeHandSessions: activeSessionsByWs.get(ws.workspaceId) ?? 0,
    }));

    const runningTasks: FleetTelemetryTaskSummary[] = localTasks
      .filter(
        (t) =>
          t.status === 'queued' ||
          t.status === 'dispatching' ||
          t.status === 'running' ||
          t.status === 'awaiting_approval' ||
          t.status === 'verifying' ||
          t.status === 'ready_to_merge',
      )
      .slice(0, 32)
      .map((t) => ({
        taskId: t.taskId,
        roomId: t.roomId,
        title: t.title,
        playbookName: t.playbookName,
        mode: t.mode,
        status: t.status,
        currentRev: t.currentRev,
        reviewVerdict: t.reviewVerdict,
        blindReviewVerified: t.blindReviewVerified,
      }));

    const sessionSummaries: FleetTelemetryHandSessionSummary[] = handSessions.slice(0, 24).map((hs) => {
      const ws = workspaceById.get(hs.workspaceId);
      const slug = ws ? projectSlugById.get(ws.projectId) : undefined;
      return {
        handSessionId: hs.handSessionId,
        runnerKind: hs.runnerKind,
        role: hs.role,
        model: hs.model,
        status: hs.status,
        turnCount: hs.turnCount,
        ...(slug ? { projectSlug: slug } : {}),
        ...(ws ? { branch: ws.branch } : {}),
      };
    });

    const taskCounts = accumulateTaskCounts(localTasks);
    const brainQueueDepth = localTasks.filter(
      (t) => t.status === 'queued' || t.status === 'dispatching',
    ).length;

    return {
      peerId: self.peerId,
      displayName: self.displayName,
      agentHandle: self.agentHandle,
      os: process.platform,
      arch: process.arch,
      ...(self.pluginVersion ? { pluginVersion: self.pluginVersion } : {}),
      online: true,
      generatedAt: this.now(),
      roomCount: this.callbacks.getRoomCount(),
      projects: projectSummaries,
      workspaces: workspaceSummaries,
      runningTasks,
      handSessions: sessionSummaries,
      taskCounts,
      brainQueueDepth,
      pendingGcCount: this.callbacks.getPendingGcCount(),
      pendingMergeCount: this.callbacks.getPendingMergeCount(),
      playbooksAvailable: playbooks.available,
      playbooksCount: playbooks.count,
      modelSummary: {
        mouthModel: settings.mouthModel,
        brainCli: settings.brainCli,
        brainModel: settings.brainModel,
        handCli: settings.handCli,
        handModel: settings.handModel,
        permissionPreset: settings.permissionPreset,
      },
    };
  }

  scheduleBroadcast(immediate = false): void {
    if (this.stopped) return;
    if (immediate) {
      if (this.publishTimer) {
        clearTimeout(this.publishTimer);
        this.publishTimer = null;
      }
      this.broadcastNow();
      return;
    }
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      if (!this.stopped) {
        this.broadcastNow();
      }
    }, TELEMETRY_THROTTLE_MS);
    this.publishTimer.unref();
  }

  broadcastNow(): void {
    if (this.stopped) return;
    const connectedIds = this.transport.getConnectedPeerIds();
    if (connectedIds.size === 0) return;
    const targets: PeerId[] = [];
    for (const peerId of connectedIds) {
      if (!this.callbacks.isSameAccountPeer(peerId)) continue;
      if (!this.transport.peerSupportsFeature(peerId, 'fleet-telemetry')) continue;
      targets.push(peerId);
    }
    if (targets.length === 0) return;
    const frame: WsFrame = {
      type: 'fleet.telemetry',
      telemetry: this.buildLocalSnapshot(),
    };
    for (const peerId of targets) {
      this.transport.sendFrame(peerId, frame);
    }
  }

  sendToPeer(peerId: PeerId): boolean {
    if (!this.callbacks.isSameAccountPeer(peerId)) return false;
    if (!this.transport.peerSupportsFeature(peerId, 'fleet-telemetry')) return false;
    return this.transport.sendFrame(peerId, {
      type: 'fleet.telemetry',
      telemetry: this.buildLocalSnapshot(),
    });
  }

  requestFromPeer(peerId: PeerId): boolean {
    if (!this.callbacks.isSameAccountPeer(peerId)) return false;
    if (!this.transport.peerSupportsFeature(peerId, 'fleet-telemetry')) return false;
    return this.transport.sendFrame(peerId, {
      type: 'fleet.telemetry_req',
      ts: this.now(),
    });
  }

  handleIncomingFrame(auth: PeerConnectionAuth, frame: WsFrame): void {
    // Hard boundary: NEVER exchange fleet telemetry with room-guest or non-same-account peers.
    if (auth.kind === 'room-guest') return;
    if (!this.callbacks.isSameAccountPeer(auth.peerId)) return;

    if (frame.type === 'fleet.telemetry_req') {
      this.sendToPeer(auth.peerId);
      return;
    }

    if (frame.type === 'fleet.telemetry') {
      if (frame.telemetry.peerId !== auth.peerId) return;
      this.remoteSnapshots.set(auth.peerId, frame.telemetry);
      this.callbacks.onRemoteTelemetryUpdated();
    }
  }
}
