import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { listLocalLanIpv4s, MdnsDiscovery } from './discovery/mdns.ts';
import { SystemTailscaleClient, TailnetDiscovery, type TailscaleClient } from './discovery/tailscale.ts';
import {
  loadOrCreateIdentity,
  saveIdentityFile,
  verifyEd25519Signature,
  type LocalIdentity,
} from './identity.ts';
import {
  buildKnockStatusPayload,
  buildLanBindingMaterial,
  buildRoomInviteBindingMaterial,
  buildTailnetMatchPayload,
  computeLanCodeProof,
  computeLanHostProof,
  computeRoomInviteCodeProof,
  computeRoomInviteHostProof,
  PairingManager,
} from './pairing.ts';
import { parsePublicNodeInfo, parseStealthHelloInfo, type WsPromotedHostPeer } from './protocol.ts';
import { DeterministicControlShell, type StaleRecoverySummary } from './brain/control-shell.ts';
import { AgyBrainPreflightRunner, type BrainPreflightRunner } from './brain/preflight.ts';
import { BrainScheduler } from './brain/scheduler.ts';
import { CrossNodeDispatcher } from './cross-node-dispatch.ts';
import { accumulateTaskCounts, FleetTelemetryManager } from './fleet-telemetry.ts';
import { AgyAcpRunner } from './hand/agy-acp-runner.ts';
import { AgyDirectoryRunner } from './hand/agy-directory-runner.ts';
import { HandRunnerRegistry, type HandRunner } from './hand/runner.ts';
import { DEFAULT_GC_INTERVAL_MS, ProjectGcAuditor } from './maintenance/gc.ts';
import { StackedMergeCoordinator, topologicalSortTasks } from './maintenance/merge-stack.ts';
import { PlaybookRegistry } from './playbooks.ts';
import { RoomEngine } from './rooms.ts';
import { RoomRouter } from './router.ts';
import { TailAgentStorage } from './storage.ts';
import { PeerTransport } from './transport.ts';
import { WorkspaceManager } from './workspaces.ts';
import {
  DEFAULT_NODE_AGENT_SETTINGS,
  deriveProjectSlug,
  formatEndpoint,
  isChallengeId,
  isInviteId,
  isKnockId,
  isNodePermissionPreset,
  isPeerId,
  isRecord,
  isRoomId,
  isTaggedTailscaleLogin,
  isValidAgentHandle,
  noopLogger,
  normalizeTailscaleLogin,
  parseEndpoint,
  parseKnockId,
  parseLanJoinInput,
  sanitizePublicAlias,
  TailAgentError,
  type AgentControlHandler,
  type AgentExecutionTrace,
  type AgentToolApprovalDecision,
  type AgentWakeApprovalRecord,
  type AgentWakeHandler,
  type AgentWorkingStatus,
  type ApprovalId,
  type AuditId,
  type ChainId,
  type DiscoveredLanInvite,
  type DiscoveredPeer,
  type FleetNodeSummary,
  type FleetSnapshot,
  type GuestAgentPolicy,
  type HandSessionRecord,
  type InviteId,
  type KnockId,
  type Logger,
  type MaintenanceAuditRecord,
  type MatchedPeer,
  type MemberId,
  type MergeStackEntry,
  type MergeStackExecutionResult,
  type MergeStackInspection,
  type MergeStrategy,
  type MergeTaskResult,
  type NodeAgentSettings,
  type PairingCodeRecord,
  type PeerId,
  type PendingMatchRequest,
  type PlaybookCatalogSummary,
  type PlaybookDetail,
  type PlaybookListResult,
  type ProjectId,
  type ProjectRecord,
  type PublicNodeInfo,
  type Room,
  type RoomGrantRecord,
  type RoomId,
  type RoomInviteRecord,
  type RoomKnockRecord,
  type RoomKnockStatus,
  type RoomMessage,
  type RoomWorkspaceBindingView,
  type StealthHelloInfo,
  type TailAgentEvent,
  type TailAgentNodeConfig,
  type TailAgentStateSnapshot,
  type TaskDetail,
  type TaskId,
  type TaskMode,
  type TaskPlanStepStatus,
  type TaskRecord,
  type TaskRevisionAuthorKind,
  type TaskRevisionRecord,
  type TrustSource,
  type WorkspaceId,
  type WorkspaceRecord,
} from './types.ts';

export interface ExtendedTailAgentNodeConfig extends TailAgentNodeConfig {
  readonly tailscaleClient?: TailscaleClient;
  readonly handRunner?: HandRunner;
  readonly brainPreflightRunner?: BrainPreflightRunner;
}

export type JoinLanRoomResult =
  | { readonly status: 'admitted'; readonly roomId: RoomId; readonly roomName: string; readonly hostAlias: string }
  | { readonly status: 'pending_knock'; readonly knockId: KnockId; readonly roomAlias: string; readonly hostAlias: string };

const KNOCK_TTL_MS = 5 * 60_000;
const KNOCK_TIMESTAMP_WINDOW_MS = 60_000;

export class TailAgentNode {
  private readonly config: ExtendedTailAgentNodeConfig;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly identity: LocalIdentity;
  private readonly storage: TailAgentStorage;
  private readonly pairing: PairingManager;
  private readonly transport: PeerTransport;
  private readonly router: RoomRouter;
  private readonly rooms: RoomEngine;
  private readonly playbooks: PlaybookRegistry;
  private readonly workspaceManager: WorkspaceManager;
  private readonly controlShell: DeterministicControlShell;
  private readonly handRunnerRegistry: HandRunnerRegistry;
  private readonly brainScheduler: BrainScheduler;
  private readonly gcAuditor: ProjectGcAuditor;
  private readonly mergeCoordinator: StackedMergeCoordinator;
  private fleetTelemetry!: FleetTelemetryManager;
  private crossNodeDispatcher!: CrossNodeDispatcher;
  private readonly brainAutoDispatch: boolean;
  private nodeSettings: NodeAgentSettings;
  private readonly tailscaleClient: TailscaleClient;
  private readonly tailnetDiscovery: TailnetDiscovery | null;
  private readonly mdnsDiscovery: MdnsDiscovery | null;
  private readonly subscribers = new Set<(event: TailAgentEvent) => void>();
  private readonly tailnetAutoMatchSameAccount: boolean;
  private readonly pluginVersion?: string;
  private readonly knockWaiters = new Map<KnockId, Set<() => void>>();
  private readonly activeKnockPollers = new Map<KnockId, AbortController>();
  private inviteExpiryTimer: NodeJS.Timeout | null = null;
  private started = false;
  private stopped = false;

  constructor(config: ExtendedTailAgentNodeConfig) {
    this.config = config;
    this.logger = config.logger ?? noopLogger;
    this.now = config.now ?? Date.now;
    this.tailnetAutoMatchSameAccount = config.tailnetAutoMatchSameAccount ?? true;
    if (config.pluginVersion) {
      this.pluginVersion = config.pluginVersion;
    }

    this.identity = loadOrCreateIdentity({
      dataDir: config.dataDir,
      ...(config.displayName ? { displayName: config.displayName } : {}),
      ...(config.agentHandle ? { agentHandle: config.agentHandle } : {}),
      now: this.now,
    });

    const dbPath = config.dbPath ?? join(config.dataDir, 'tailagent.sqlite');
    this.storage = new TailAgentStorage(dbPath);
    const savedProfile = this.storage.getLocalProfile();
    if (savedProfile) {
      this.identity.updateProfile({
        displayName: savedProfile.displayName,
        agentHandle: savedProfile.agentHandle,
      });
    }

    const savedSettings = this.storage.getNodeSettings();
    const configDefaults = config.defaultNodeSettings ?? {};
    this.nodeSettings = {
      defaultWorkspaceRoot: savedSettings?.defaultWorkspaceRoot ?? configDefaults.defaultWorkspaceRoot ?? DEFAULT_NODE_AGENT_SETTINGS.defaultWorkspaceRoot,
      permissionPreset: savedSettings?.permissionPreset ?? configDefaults.permissionPreset ?? DEFAULT_NODE_AGENT_SETTINGS.permissionPreset,
      mouthProvider: savedSettings?.mouthProvider ?? configDefaults.mouthProvider ?? DEFAULT_NODE_AGENT_SETTINGS.mouthProvider,
      mouthModel: savedSettings?.mouthModel ?? configDefaults.mouthModel ?? DEFAULT_NODE_AGENT_SETTINGS.mouthModel,
      brainCli: savedSettings?.brainCli ?? configDefaults.brainCli ?? DEFAULT_NODE_AGENT_SETTINGS.brainCli,
      brainModel: savedSettings?.brainModel ?? configDefaults.brainModel ?? DEFAULT_NODE_AGENT_SETTINGS.brainModel,
      handCli: savedSettings?.handCli ?? configDefaults.handCli ?? DEFAULT_NODE_AGENT_SETTINGS.handCli,
      handModel: savedSettings?.handModel ?? configDefaults.handModel ?? DEFAULT_NODE_AGENT_SETTINGS.handModel,
    };

    this.playbooks = new PlaybookRegistry({
      ...(config.moyuBin?.trim() ? { moyuBin: config.moyuBin.trim() } : {}),
      now: this.now,
    });

    this.brainAutoDispatch = config.brainAutoDispatch === true;

    this.workspaceManager = new WorkspaceManager({
      localPeerId: this.identity.peerId,
      storage: this.storage,
      now: this.now,
      callbacks: {
        onWorkspacesUpdated: (projects, workspaces) => {
          this.emit({ type: 'workspace.updated', projects, workspaces });
          this.fleetTelemetry?.scheduleBroadcast();
        },
        onRoomWorkspacesUpdated: (roomId, workspaces) =>
          this.emit({ type: 'room.workspaces_updated', roomId, workspaces }),
        onTaskUpdated: (roomId, task, latestRevision) => {
          this.emit({
            type: 'task.updated',
            roomId,
            task,
            ...(latestRevision ? { latestRevision } : {}),
          });
          this.fleetTelemetry?.scheduleBroadcast();
        },
      },
    });

    this.controlShell = new DeterministicControlShell({
      localPeerId: this.identity.peerId,
      storage: this.storage,
      workspaceManager: this.workspaceManager,
      now: this.now,
      callbacks: {
        onWorkspacesUpdated: (projects, workspaces) => {
          this.emit({ type: 'workspace.updated', projects, workspaces });
          this.fleetTelemetry?.scheduleBroadcast();
        },
        onRoomWorkspacesUpdated: (roomId, workspaces) =>
          this.emit({ type: 'room.workspaces_updated', roomId, workspaces }),
        onTaskUpdated: (roomId, task) => {
          this.emit({ type: 'task.updated', roomId, task });
          this.fleetTelemetry?.scheduleBroadcast();
        },
        onHandSessionUpdated: (session) => {
          this.emit({ type: 'hand_session.updated', session });
          this.fleetTelemetry?.scheduleBroadcast();
        },
      },
    });

    this.handRunnerRegistry = new HandRunnerRegistry();
    const defaultHandRunner: HandRunner = config.handRunner ?? new AgyDirectoryRunner({
      ...(config.agyBin?.trim() ? { agyBin: config.agyBin.trim() } : {}),
    });
    this.handRunnerRegistry.register(defaultHandRunner, { isDefault: true });
    if (!this.handRunnerRegistry.get('agy-acp')) {
      this.handRunnerRegistry.register(new AgyAcpRunner());
    }
    const preflightRunner: BrainPreflightRunner = config.brainPreflightRunner ?? new AgyBrainPreflightRunner({
      runner: defaultHandRunner,
    });

    this.brainScheduler = new BrainScheduler({
      localPeerId: this.identity.peerId,
      storage: this.storage,
      controlShell: this.controlShell,
      playbooks: this.playbooks,
      preflightRunner,
      handRunnerRegistry: this.handRunnerRegistry,
      logger: this.logger,
      now: this.now,
      callbacks: {
        getNodeSettings: () => this.getNodeSettings(),
        onTaskUpdated: (roomId, task) => {
          this.emit({ type: 'task.updated', roomId, task });
          this.fleetTelemetry?.scheduleBroadcast();
        },
        onHandSessionUpdated: (session) => {
          this.emit({ type: 'hand_session.updated', session });
          this.fleetTelemetry?.scheduleBroadcast();
        },
        onWorkspacesUpdated: (projects, workspaces) => {
          this.emit({ type: 'workspace.updated', projects, workspaces });
          this.fleetTelemetry?.scheduleBroadcast();
        },
        onRoomWorkspacesUpdated: (roomId, workspaces) =>
          this.emit({ type: 'room.workspaces_updated', roomId, workspaces }),
        tracePublisher: {
          publishWorking: ({ roomId, startedAt, phase, trace }) => {
            this.rooms.publishLocalAgentStatus({ roomId, status: 'working', startedAt, phase, trace });
          },
          publishIdle: ({ roomId, startedAt, trace }) => {
            this.rooms.publishLocalAgentStatus({
              roomId,
              status: 'idle',
              startedAt,
              ...(trace ? { trace } : {}),
            });
          },
        },
        postAgentReply: (input) => this.rooms.sendAgentMessage(input),
        postRoomNotice: (input) => this.rooms.sendSystemNotice(input),
        onTaskRunEvent: (ev) => this.crossNodeDispatcher?.handleLocalTaskEvent(ev),
      },
    });

    this.gcAuditor = new ProjectGcAuditor({
      localPeerId: this.identity.peerId,
      storage: this.storage,
      workspaceManager: this.workspaceManager,
      intervalMs: config.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS,
      logger: this.logger,
      now: this.now,
      callbacks: {
        onAuditsUpdated: (audits) => {
          this.emit({ type: 'maintenance.updated', audits });
          this.emit({ type: 'fleet.updated', fleet: this.getFleetSnapshot() });
        },
        onWorkspacesUpdated: (projects, workspaces) => {
          this.emit({ type: 'workspace.updated', projects, workspaces });
          this.emit({ type: 'fleet.updated', fleet: this.getFleetSnapshot() });
        },
        onTelemetryDirty: () => this.fleetTelemetry?.scheduleBroadcast(),
      },
    });

    this.mergeCoordinator = new StackedMergeCoordinator({
      localPeerId: this.identity.peerId,
      storage: this.storage,
      workspaceManager: this.workspaceManager,
      now: this.now,
      callbacks: {
        onTaskUpdated: (roomId, task) => {
          this.emit({ type: 'task.updated', roomId, task });
          this.emit({ type: 'fleet.updated', fleet: this.getFleetSnapshot() });
        },
        onWorkspacesUpdated: (projects, workspaces) => {
          this.emit({ type: 'workspace.updated', projects, workspaces });
          this.emit({ type: 'fleet.updated', fleet: this.getFleetSnapshot() });
        },
        onTelemetryDirty: () => this.fleetTelemetry?.scheduleBroadcast(),
        postRoomNotice: ({ roomId, content }) => this.rooms.sendSystemNotice({ roomId, content }),
      },
    });

    this.pairing = new PairingManager({
      identity: this.identity,
      storage: this.storage,
      defaultTtlMs: config.pairingCodeTtlMs ?? 60_000,
      tailnetAutoMatchSameAccount: this.tailnetAutoMatchSameAccount,
      now: this.now,
    });

    this.tailscaleClient = config.tailscaleClient ?? new SystemTailscaleClient(config.tailscaleBin);

    this.transport = new PeerTransport({
      identity: this.identity,
      storage: this.storage,
      peerHost: config.peerHost ?? '0.0.0.0',
      peerPort: config.peerPort ?? 7420,
      getLocalEndpoints: () => this.getLocalEndpoints(),
      logger: this.logger,
      now: this.now,
      handlers: {
        onHello: async (remoteIp, remotePort) => {
          if (this.config.enableTailnet !== false) {
            const whoIs = await this.tailscaleClient.whoIs(remoteIp, remotePort);
            if (whoIs) {
              return this.getSelfInfo();
            }
          }
          return this.getStealthHelloInfo();
        },
        onLanChallenge: (req) => this.pairing.issueLanChallenge(req),
        onLanComplete: (req, fallbackEndpoint) => {
          const result = this.pairing.completeLanChallenge({ ...req, fallbackEndpoint });
          this.emit({ type: 'peer.matched', peer: result.peer });
          this.emit({ type: 'pairing.code', codes: this.pairing.listActiveCodes() });
          this.transport.connectToPeer(result.peer.peerId);
          return {
            peer: {
              peerId: this.identity.peerId,
              publicKey: this.identity.publicKey,
              displayName: this.identity.displayName,
              agentHandle: this.identity.agentHandle,
              endpoints: this.getLocalEndpoints(),
            },
            hostProof: result.hostProof,
            hostSignature: result.hostSignature,
          };
        },
        onRoomInviteChallenge: (req) => this.pairing.issueRoomInviteChallenge(req),
        onRoomInviteComplete: (req, fallbackEndpoint) => {
          let result;
          try {
            result = this.pairing.completeRoomInviteChallenge({ ...req, fallbackEndpoint });
          } catch (err) {
            if (err instanceof TailAgentError && err.code === 'INVALID_INVITE_CODE') {
              this.syncMdnsInviteAdvertising();
              this.emitInvitesUpdated();
            }
            throw err;
          }
          const { invite, room, binding, hostProof, hostSignature } = result;
          if (!invite.requireKnock) {
            this.storage.incrementRoomInviteUsed(invite.inviteId);
            const updatedRoom = this.rooms.admitRoomGuest({
              roomId: room.roomId,
              invite,
              guestPeerId: result.guestPeerId,
              guestPublicKey: result.guestPublicKey,
              guestDisplayName: result.guestDisplayName,
              guestAgentHandle: result.guestAgentHandle,
              guestEndpoints: result.guestEndpoints,
            });
            this.syncMdnsInviteAdvertising();
            this.emitInvitesUpdated();
            return {
              status: 'admitted',
              roomId: updatedRoom.roomId,
              roomName: invite.roomAlias,
              hostAlias: invite.hostAlias,
              hostAgentHandle: this.identity.agentHandle,
              hostProof,
              hostSignature,
            };
          }

          const nowMs = this.now();
          const knockId = parseKnockId(`knk_${randomBytes(12).toString('base64url')}`);
          const storedKnock = this.storage.insertRoomKnock({
            knockId,
            roomId: room.roomId,
            inviteId: invite.inviteId,
            guestPeerId: result.guestPeerId,
            guestPublicKey: result.guestPublicKey,
            guestDisplayName: result.guestDisplayName,
            guestAgentHandle: result.guestAgentHandle,
            guestEndpoints: result.guestEndpoints,
            bindingMaterial: binding,
            hostProof,
            createdAt: nowMs,
            expiresAt: Math.min(invite.expiresAt, nowMs + KNOCK_TTL_MS),
          });
          const { bindingMaterial: _bm, hostProof: _hp, ...pubKnock } = storedKnock;
          this.emit({ type: 'room.knock', knock: pubKnock });
          return {
            status: 'pending_knock',
            knockId,
            roomAlias: invite.roomAlias,
            hostAlias: invite.hostAlias,
            hostProof,
            hostSignature,
          };
        },
        onRoomKnockStatus: async (req) => {
          const knock = this.storage.getRoomKnock(req.knockId);
          if (!knock) {
            throw new TailAgentError('KNOCK_NOT_FOUND', 'Knock request not found', 404);
          }
          if (knock.guestPeerId !== req.guestPeerId) {
            throw new TailAgentError('PEER_ID_MISMATCH', 'Knock belongs to another guest', 403);
          }
          const nowMs = this.now();
          if (Math.abs(nowMs - req.timestamp) > KNOCK_TIMESTAMP_WINDOW_MS) {
            throw new TailAgentError('TIMESTAMP_OUT_OF_WINDOW', 'Knock status timestamp expired', 403);
          }
          const payload = buildKnockStatusPayload({
            knockId: req.knockId,
            guestPeerId: req.guestPeerId,
            timestamp: req.timestamp,
          });
          if (!verifyEd25519Signature(knock.guestPublicKey, payload, req.signature)) {
            throw new TailAgentError('INVALID_SIGNATURE', 'Invalid knock status signature', 403);
          }

          let current = knock;
          if (current.status === 'pending' && current.expiresAt <= this.now()) {
            current = this.storage.updateRoomKnockStatus(current.knockId, 'expired', this.now()) ?? current;
          }
          if (current.status === 'pending' && req.waitMs && req.waitMs > 0) {
            const waitDuration = Math.min(req.waitMs, Math.max(0, current.expiresAt - this.now()), 25_000);
            if (waitDuration > 0) {
              await new Promise<void>((resolve) => {
                const done = () => {
                  clearTimeout(timer);
                  const set = this.knockWaiters.get(req.knockId);
                  set?.delete(done);
                  if (set && set.size === 0) this.knockWaiters.delete(req.knockId);
                  resolve();
                };
                const timer = setTimeout(done, waitDuration);
                timer.unref();
                let set = this.knockWaiters.get(req.knockId);
                if (!set) {
                  set = new Set();
                  this.knockWaiters.set(req.knockId, set);
                }
                set.add(done);
              });
              current = this.storage.getRoomKnock(req.knockId) ?? current;
              if (current.status === 'pending' && current.expiresAt <= this.now()) {
                current = this.storage.updateRoomKnockStatus(current.knockId, 'expired', this.now()) ?? current;
              }
            }
          }

          if (current.status === 'approved') {
            const invite = this.storage.getRoomInvite(current.inviteId);
            const roomName = invite?.roomAlias ?? current.roomName;
            const hostAlias = invite?.hostAlias ?? sanitizePublicAlias(this.identity.displayName, 'Host');
            const approvalSig = this.identity.sign(`${current.bindingMaterial}:approved:${current.roomId}`);
            return {
              status: 'approved',
              roomId: current.roomId,
              roomName,
              hostAlias,
              hostAgentHandle: this.identity.agentHandle,
              approvalSignature: approvalSig,
            };
          }
          return { status: current.status };
        },
        onTailnetMatch: async (req, remoteIp, remotePort) => {
          const whoIs = await this.tailscaleClient.whoIs(remoteIp, remotePort);
          const outcome = this.pairing.handleInboundTailnetMatch({
            ...req,
            remoteIp,
            whoIs,
          });
          if (outcome.status === 'matched') {
            this.emit({ type: 'peer.matched', peer: outcome.peer });
            this.transport.connectToPeer(outcome.peer.peerId);
            return {
              status: 'matched',
              trustSource: outcome.trustSource,
              hostSignature: outcome.hostSignature,
              host: this.getSelfInfo(),
            };
          }
          this.emit({ type: 'peer.pending', request: outcome.request });
          return {
            status: 'pending_approval',
            tombstoned: outcome.request.tombstoned,
            host: this.getSelfInfo(),
          };
        },
        onWsAuthenticated: (auth) => {
          if (auth.kind === 'room-guest') {
            if (this.storage.getActiveRoomGrant(auth.scopedRoomId, auth.peerId, 'guest')) {
              this.rooms.syncRoomToGuest(auth.scopedRoomId, auth.peerId);
            }
            return;
          }
          this.emit({ type: 'peer.connection', peerId: auth.peerId, connected: true });
          this.rooms.syncRoomsToPeer(auth.peerId);
          if (this.rooms.isSameAccountPeer(auth.peerId)) {
            this.fleetTelemetry.sendToPeer(auth.peerId);
            this.fleetTelemetry.requestFromPeer(auth.peerId);
          }
        },
        onWsDisconnected: (auth) => {
          if (auth.kind === 'room-guest') {
            this.rooms.clearPeerAgentStatuses(auth.peerId, auth.scopedRoomId);
            if (!this.storage.getActiveRoomGrant(auth.scopedRoomId, auth.peerId, 'host')) {
              this.emit({
                type: 'room.guest_revoked',
                roomId: auth.scopedRoomId,
                peerId: auth.peerId,
                reason: 'disconnected-revoked',
              });
            }
            return;
          }
          this.rooms.clearPeerAgentStatuses(auth.peerId);
          this.fleetTelemetry.clearPeer(auth.peerId);
          this.emit({ type: 'peer.connection', peerId: auth.peerId, connected: false });
        },
        onWsFrame: (auth, frame) => {
          if (auth.kind === 'trusted' && frame.type === 'peer.dismatched') {
            this.handleRemoteDismatched(auth.peerId, frame.reason);
            return;
          }
          if (
            frame.type === 'task.dispatch' ||
            frame.type === 'task.dispatch_ack' ||
            frame.type === 'task.event' ||
            frame.type === 'task.cancel'
          ) {
            this.crossNodeDispatcher.handleIncomingFrame(auth, frame);
            return;
          }
          if (frame.type === 'fleet.telemetry' || frame.type === 'fleet.telemetry_req') {
            this.fleetTelemetry.handleIncomingFrame(auth, frame);
            return;
          }
          this.rooms.handleIncomingFrame(auth, frame);
        },
      },
    });

    this.router = new RoomRouter({
      localPeerId: this.identity.peerId,
      storage: this.storage,
      logger: this.logger,
      now: this.now,
      onCircuitBreaker: (room, msg) => {
        this.rooms.postCircuitBreakerNotice(room, msg);
      },
    });

    this.rooms = new RoomEngine({
      identity: this.identity,
      storage: this.storage,
      transport: this.transport,
      router: this.router,
      defaultMaxHops: config.defaultMaxHops ?? 6,
      logger: this.logger,
      now: this.now,
      resolvePeerTailscaleLogin: (peerId) => this.resolvePeerTailscaleLogin(peerId),
      resolvePeerDisplayName: (peerId) => this.resolvePeerDisplayName(peerId),
      callbacks: {
        onRoomUpdated: (room) => this.emit({ type: 'room.updated', room }),
        onRoomMessage: (message) => this.emit({ type: 'room.message', message }),
        onCircuitBreaker: (roomId, chainId, hop, maxHops) =>
          this.emit({ type: 'room.circuit_breaker', roomId, chainId, hop, maxHops }),
        onAgentStatus: (status) => this.emit({ type: 'agent.status', status }),
        onAgentApprovalCreated: (approval) =>
          this.emit({ type: 'room.agent_approval', approval }),
        onAgentApprovalResolved: (approvalId, roomId, status) =>
          this.emit({ type: 'room.agent_approval_resolved', approvalId, roomId, status }),
        onRoomGuestRevoked: (roomId, peerId, reason) =>
          this.emit({ type: 'room.guest_revoked', roomId, peerId, reason }),
        onGuestPromotedByHost: (_roomId, hostPeer: WsPromotedHostPeer) => {
          const peer = this.pairing.pinMatchedPeer({
            peerId: hostPeer.peerId,
            publicKey: hostPeer.publicKey,
            displayName: hostPeer.displayName,
            agentHandle: isValidAgentHandle(hostPeer.agentHandle) ? hostPeer.agentHandle : 'agent',
            trustSource: 'lan-code',
            endpoints: hostPeer.endpoints,
          });
          this.emit({ type: 'peer.matched', peer });
          this.transport.connectToPeer(peer.peerId);
        },
      },
    });

    this.fleetTelemetry = new FleetTelemetryManager({
      localPeerId: this.identity.peerId,
      storage: this.storage,
      transport: this.transport,
      now: this.now,
      callbacks: {
        getSelfIdentity: () => ({
          peerId: this.identity.peerId,
          displayName: this.identity.displayName,
          agentHandle: this.identity.agentHandle,
          ...(this.pluginVersion ? { pluginVersion: this.pluginVersion } : {}),
        }),
        getNodeSettings: () => this.getNodeSettings(),
        getPlaybooksSummary: () => this.getPlaybooksSummary(),
        getRoomCount: () => this.rooms.listRooms().length,
        getPendingGcCount: () => this.gcAuditor.countPendingSafeItems(),
        getPendingMergeCount: () => this.mergeCoordinator.countPendingMergeItems(),
        isSameAccountPeer: (peerId) => this.rooms.isSameAccountPeer(peerId),
        onRemoteTelemetryUpdated: () => {
          this.emit({ type: 'fleet.updated', fleet: this.getFleetSnapshot() });
        },
      },
    });

    this.crossNodeDispatcher = new CrossNodeDispatcher({
      localPeerId: this.identity.peerId,
      storage: this.storage,
      transport: this.transport,
      workspaceManager: this.workspaceManager,
      brainScheduler: this.brainScheduler,
      logger: this.logger,
      now: this.now,
      callbacks: {
        isSameAccountPeer: (peerId) => this.rooms.isSameAccountPeer(peerId),
        onTaskUpdated: (roomId, task) => {
          this.emit({ type: 'task.updated', roomId, task });
          this.emit({ type: 'fleet.updated', fleet: this.getFleetSnapshot() });
        },
        onRemoteAgentStatus: (ev) => this.rooms.publishRemoteAgentStatus(ev),
        postRoomNotice: ({ roomId, content }) => this.rooms.sendSystemNotice({ roomId, content }),
        onTelemetryDirty: () => this.fleetTelemetry.scheduleBroadcast(),
      },
    });

    this.tailnetDiscovery = config.enableTailnet === false
      ? null
      : new TailnetDiscovery({
          client: this.tailscaleClient,
          defaultPeerPort: config.peerPort ?? 7420,
          ...(config.tailnetPollIntervalMs ? { pollIntervalMs: config.tailnetPollIntervalMs } : {}),
          logger: this.logger,
          now: this.now,
          onUpdate: () => {
            for (const room of this.rooms.normalizeAllRooms()) {
              this.emit({ type: 'room.updated', room });
            }
            this.emit({ type: 'discovery.updated', discovered: this.listDiscoveredPeers() });
          },
        });

    this.mdnsDiscovery = config.enableMdns === false
      ? null
      : new MdnsDiscovery({
          info: {
            peerId: this.identity.peerId,
            displayName: this.identity.displayName,
            agentHandle: this.identity.agentHandle,
            peerPort: config.peerPort ?? 7420,
            ...(config.advertisedHosts ? { hosts: config.advertisedHosts } : {}),
          },
          ...(config.mdnsRefreshIntervalMs ? { refreshIntervalMs: config.mdnsRefreshIntervalMs } : {}),
          logger: this.logger,
          now: this.now,
          onUpdate: () => {
            this.emit({ type: 'discovery.updated', discovered: this.listDiscoveredPeers() });
          },
          onInviteUpdate: (invites) => {
            this.emit({ type: 'lan_invites.discovered', invites });
          },
        });
  }

  get peerId(): PeerId {
    return this.identity.peerId;
  }

  get peerPort(): number {
    return this.transport.port;
  }

  getLocalEndpoints(): string[] {
    const port = this.transport.port || this.config.peerPort || 7420;
    const hosts: string[] = [];
    if (this.config.advertisedHosts && this.config.advertisedHosts.length > 0) {
      hosts.push(...this.config.advertisedHosts);
    } else {
      const tsSelf = this.tailnetDiscovery?.getStatus().self;
      if (tsSelf) {
        hosts.push(...tsSelf.tailscaleIps.filter((ip) => !ip.includes(':')));
      }
      hosts.push(...listLocalLanIpv4s());
      if (hosts.length === 0) {
        hosts.push(this.config.peerHost && this.config.peerHost !== '0.0.0.0' ? this.config.peerHost : '127.0.0.1');
      }
    }
    return [...new Set(hosts.map((host) => formatEndpoint(host, port)))];
  }

  getLocalLanShareHost(): string {
    if (this.config.advertisedHosts && this.config.advertisedHosts.length > 0) {
      return this.config.advertisedHosts[0]!;
    }
    if (this.config.peerHost && this.config.peerHost !== '0.0.0.0' && this.config.peerHost !== '::') {
      return this.config.peerHost;
    }
    const lanIps = listLocalLanIpv4s();
    if (lanIps.length > 0) return lanIps[0]!;
    return '127.0.0.1';
  }

  getStealthHelloInfo(): StealthHelloInfo {
    const active = this.listActiveRoomInvites();
    return {
      protocolVersion: 1,
      ...(this.pluginVersion ? { pluginVersion: this.pluginVersion } : {}),
      lanInviteOpen: active.length > 0,
      ...(active.length > 0
        ? {
            invites: active.map((inv) => ({
              inviteId: inv.inviteId,
              roomAlias: inv.roomAlias,
              hostAlias: inv.hostAlias,
              expiresAt: inv.expiresAt,
              fingerprint: createHash('sha256').update(inv.inviteId).digest('hex').slice(0, 12),
            })),
          }
        : {}),
    };
  }

  isMdnsAdvertising(): boolean {
    return this.mdnsDiscovery?.isAdvertising() ?? false;
  }

  listActiveRoomInvites(): RoomInviteRecord[] {
    return this.storage.listRoomInvites({ activeOnly: true, nowMs: this.now() });
  }

  listDiscoveredLanInvites(): DiscoveredLanInvite[] {
    return this.mdnsDiscovery?.getDiscoveredInvites() ?? [];
  }

  listPendingRoomKnocks(roomId?: RoomId): RoomKnockRecord[] {
    return this.storage.listPendingRoomKnocks(roomId, this.now());
  }

  listPendingAgentWakeApprovals(roomId?: RoomId): AgentWakeApprovalRecord[] {
    return this.storage.listPendingAgentWakeApprovals(roomId);
  }

  listRoomGrants(): RoomGrantRecord[] {
    return this.storage.listRoomGrants({ activeOnly: true }).map((grant) => ({
      ...grant,
      connected: this.transport.isRoomGuestConnected(grant.roomId, grant.peerId),
    }));
  }

  getSelfInfo(): PublicNodeInfo {
    const tsSelf = this.tailnetDiscovery?.getStatus().self;
    return {
      peerId: this.identity.peerId,
      publicKey: this.identity.publicKey,
      displayName: this.identity.displayName,
      agentHandle: this.identity.agentHandle,
      peerPort: this.transport.port || this.config.peerPort || 7420,
      endpoints: this.getLocalEndpoints(),
      protocolVersion: 1,
      ...(this.pluginVersion ? { pluginVersion: this.pluginVersion } : {}),
      autoMatchSameAccount: this.tailnetAutoMatchSameAccount,
      ...(tsSelf
        ? {
            tailscale: {
              nodeId: tsSelf.nodeId,
              dnsName: tsSelf.dnsName,
              hostName: tsSelf.hostName,
              userLogin: tsSelf.userLogin,
              sameTailnet: true,
            },
          }
        : {}),
    };
  }

  updateSelfProfile(input: { readonly displayName: string; readonly agentHandle: string }): PublicNodeInfo {
    const displayName = input.displayName.trim();
    if (!displayName || displayName.length > 64) {
      throw new TailAgentError('INVALID_DISPLAY_NAME', 'Display name must be between 1 and 64 characters', 400);
    }
    const agentHandle = input.agentHandle.trim().toLowerCase();
    if (!isValidAgentHandle(agentHandle)) {
      throw new TailAgentError(
        'INVALID_AGENT_HANDLE',
        'Agent handle must match /^[a-z0-9][a-z0-9_-]{0,31}$/',
        400,
      );
    }
    const updatedData = this.identity.updateProfile({ displayName, agentHandle });
    this.storage.setLocalProfile({ displayName, agentHandle, updatedAt: this.now() });
    saveIdentityFile(this.config.dataDir, updatedData);
    this.mdnsDiscovery?.updateProfile({ displayName, agentHandle });
    this.rooms.updateLocalMemberProfile({ displayName, agentHandle });
    const self = this.getSelfInfo();
    this.emit({ type: 'self.updated', self });
    return self;
  }

  private resolvePeerTailscaleLogin(peerId: PeerId): string | null {
    const selfLogin = normalizeTailscaleLogin(this.tailnetDiscovery?.getStatus().self?.userLogin);
    if (peerId === this.identity.peerId) {
      if (selfLogin) return selfLogin;
      const sameAccountPeer = this.storage
        .listPeers()
        .find((p) => p.sameAccount && p.tailscaleLogin && !isTaggedTailscaleLogin(p.tailscaleLogin));
      return normalizeTailscaleLogin(sameAccountPeer?.tailscaleLogin);
    }

    const peer = this.storage.getPeer(peerId);
    const storedLogin = normalizeTailscaleLogin(peer?.tailscaleLogin);
    if (storedLogin) return storedLogin;

    const discovered = this.tailnetDiscovery?.getPeers().find(
      (d) =>
        d.source === 'tailnet' &&
        (d.peerId === peerId || (peer?.tailscaleNodeId && d.tailscaleNodeId === peer.tailscaleNodeId)),
    );
    if (discovered && discovered.source === 'tailnet') {
      const discoveredLogin = normalizeTailscaleLogin(discovered.userLogin);
      if (discoveredLogin) return discoveredLogin;
    }

    if (peer?.sameAccount && selfLogin && !isTaggedTailscaleLogin(selfLogin)) {
      return selfLogin;
    }
    return null;
  }

  private resolvePeerDisplayName(peerId: PeerId): string {
    if (peerId === this.identity.peerId) {
      return this.identity.displayName;
    }
    const peer = this.storage.getPeer(peerId);
    if (peer?.displayName) return peer.displayName;
    const discovered = this.listDiscoveredPeers().find((d) => d.peerId === peerId);
    if (discovered?.displayName) return discovered.displayName;
    return peerId;
  }

  subscribe(listener: (event: TailAgentEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  setAgentWakeHandler(handler: AgentWakeHandler | null): void {
    this.router.setWakeHandler(handler);
  }

  setAgentControlHandler(handler: AgentControlHandler | null): void {
    this.rooms.setAgentControlHandler(handler);
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    await this.transport.start();
    this.mdnsDiscovery?.updatePort(this.transport.port);
    await Promise.all([
      this.tailnetDiscovery?.start(),
      this.mdnsDiscovery?.start(),
    ]);
    for (const room of this.rooms.normalizeAllRooms()) {
      this.emit({ type: 'room.updated', room });
    }
    this.syncMdnsInviteAdvertising();
    this.transport.connectAllMatchedPeers();
    this.transport.connectAllRoomHostGrants();
    this.brainScheduler.start();
    this.gcAuditor.start();
    void this.playbooks.list().catch(() => {});
    this.started = true;
    this.logger.info('TailAgent node started', {
      peerId: this.identity.peerId,
      peerPort: this.transport.port,
      agentHandle: this.identity.agentHandle,
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.inviteExpiryTimer) {
      clearTimeout(this.inviteExpiryTimer);
      this.inviteExpiryTimer = null;
    }
    for (const ac of this.activeKnockPollers.values()) {
      ac.abort();
    }
    this.activeKnockPollers.clear();
    for (const waiters of this.knockWaiters.values()) {
      for (const resolve of [...waiters]) resolve();
    }
    this.knockWaiters.clear();
    this.router.stop();
    this.gcAuditor.stop();
    this.fleetTelemetry.stop();
    this.crossNodeDispatcher.stop();
    await this.brainScheduler.stop();
    this.rooms.stop();
    await Promise.all([
      this.tailnetDiscovery?.stop(),
      this.mdnsDiscovery?.stop(),
    ]);
    await this.transport.stop();
    this.storage.close();
    this.subscribers.clear();
  }

  getState(): TailAgentStateSnapshot {
    const tsStatus = this.tailnetDiscovery?.getStatus() ?? {
      available: false,
      backendState: 'disabled',
      peers: [],
    };
    const roomInvites = this.listActiveRoomInvites();
    return {
      self: this.getSelfInfo(),
      tailnet: {
        available: tsStatus.available,
        backendState: tsStatus.backendState,
        ...(tsStatus.error ? { error: tsStatus.error } : {}),
        autoMatchSameAccount: this.tailnetAutoMatchSameAccount,
      },
      lanStealth: roomInvites.length === 0,
      discovered: this.listDiscoveredPeers(),
      pendingMatches: this.listPendingMatches(),
      peers: this.listMatchedPeers(),
      tombstones: this.storage.listTombstones(),
      activeCodes: this.pairing.listActiveCodes(),
      roomInvites,
      discoveredLanInvites: this.listDiscoveredLanInvites(),
      pendingKnocks: this.listPendingRoomKnocks(),
      pendingAgentApprovals: this.listPendingAgentWakeApprovals(),
      roomGuests: this.listRoomGrants(),
      agentStatuses: this.rooms.listAgentStatuses(),
      rooms: this.rooms.listRooms(),
      nodeSettings: this.getNodeSettings(),
      projects: this.listProjects(),
      workspaces: this.listWorkspaces(),
      roomWorkspaces: this.workspaceManager.listAllRoomWorkspaces(),
      tasksByRoom: this.workspaceManager.listTasksByRoomMap(),
      handSessions: this.listHandSessions(),
      gcAudits: this.listMaintenanceAudits(),
      handRunners: this.listHandRunners(),
      playbooksSummary: this.getPlaybooksSummary(),
    };
  }

  getNodeSettings(): NodeAgentSettings {
    return { ...this.nodeSettings };
  }

  updateNodeSettings(patch: Partial<NodeAgentSettings>): NodeAgentSettings {
    const nextPermission = patch.permissionPreset !== undefined
      ? (isNodePermissionPreset(patch.permissionPreset)
          ? patch.permissionPreset
          : (() => {
              throw new TailAgentError('INVALID_PERMISSION_PRESET', 'Invalid permissionPreset', 400);
            })())
      : this.nodeSettings.permissionPreset;

    const next: NodeAgentSettings = {
      defaultWorkspaceRoot: patch.defaultWorkspaceRoot !== undefined
        ? patch.defaultWorkspaceRoot.trim()
        : this.nodeSettings.defaultWorkspaceRoot,
      permissionPreset: nextPermission,
      mouthProvider: patch.mouthProvider !== undefined
        ? patch.mouthProvider.trim()
        : this.nodeSettings.mouthProvider,
      mouthModel: patch.mouthModel !== undefined
        ? patch.mouthModel.trim()
        : this.nodeSettings.mouthModel,
      brainCli: patch.brainCli !== undefined && patch.brainCli.trim()
        ? patch.brainCli.trim()
        : this.nodeSettings.brainCli,
      brainModel: patch.brainModel !== undefined && patch.brainModel.trim()
        ? patch.brainModel.trim()
        : this.nodeSettings.brainModel,
      handCli: patch.handCli !== undefined && patch.handCli.trim()
        ? patch.handCli.trim()
        : this.nodeSettings.handCli,
      handModel: patch.handModel !== undefined && patch.handModel.trim()
        ? patch.handModel.trim()
        : this.nodeSettings.handModel,
    };

    this.nodeSettings = next;
    this.storage.setNodeSettings(
      next,
      { displayName: this.identity.displayName, agentHandle: this.identity.agentHandle },
      this.now(),
    );
    this.emit({ type: 'settings.updated', settings: this.getNodeSettings() });
    return this.getNodeSettings();
  }

  listPlaybooks(options?: { readonly query?: string; readonly refresh?: boolean }): Promise<PlaybookListResult> {
    return this.playbooks.list(options);
  }

  getPlaybook(name: string, options?: { readonly refresh?: boolean }): Promise<PlaybookDetail> {
    return this.playbooks.get(name, options);
  }

  getPlaybooksSummary(): PlaybookCatalogSummary {
    return this.playbooks.getCachedSummary();
  }

  registerProject(input: { readonly path: string; readonly name?: string }): Promise<{
    readonly project: ProjectRecord;
    readonly workspaces: readonly WorkspaceRecord[];
    readonly matchedWorkspace: WorkspaceRecord;
  }> {
    return this.workspaceManager.registerProject(input);
  }

  refreshProject(projectId: ProjectId): Promise<{
    readonly project: ProjectRecord;
    readonly workspaces: readonly WorkspaceRecord[];
  }> {
    return this.workspaceManager.refreshProject(projectId);
  }

  listProjects(): ProjectRecord[] {
    return this.workspaceManager.listProjects();
  }

  listWorkspaces(options?: { readonly projectId?: ProjectId; readonly includeRemoved?: boolean }): WorkspaceRecord[] {
    return this.workspaceManager.listWorkspaces(options);
  }

  listRoomWorkspaces(roomId: RoomId): RoomWorkspaceBindingView[] {
    return this.workspaceManager.listRoomWorkspaces(roomId);
  }

  bindWorkspaceToRoom(input: {
    readonly roomId: RoomId;
    readonly workspaceId?: WorkspaceId;
    readonly path?: string;
    readonly isDefault?: boolean;
    readonly actorPeerId?: PeerId;
  }): Promise<RoomWorkspaceBindingView[]> {
    return this.workspaceManager.bindWorkspaceToRoom(input);
  }

  unbindWorkspaceFromRoom(input: {
    readonly roomId: RoomId;
    readonly workspaceId: WorkspaceId;
    readonly actorPeerId?: PeerId;
  }): RoomWorkspaceBindingView[] {
    return this.workspaceManager.unbindWorkspaceFromRoom(input);
  }

  listRoomTasks(roomId: RoomId): TaskRecord[] {
    return this.workspaceManager.listRoomTasks(roomId);
  }

  listAllTasks(): TaskRecord[] {
    return this.workspaceManager.listAllTasks();
  }

  getTaskDetail(taskId: TaskId): TaskDetail {
    return this.workspaceManager.getTaskDetail(taskId);
  }

  createTaskDraft(input: {
    readonly roomId: RoomId;
    readonly title: string;
    readonly playbookName: string;
    readonly specMarkdown: string;
    readonly workspaceId?: WorkspaceId | null;
    readonly parentTaskId?: TaskId | null;
    readonly dependsOnTaskId?: TaskId | null;
    readonly baseBranch?: string | null;
    readonly mode?: TaskMode;
    readonly authorKind?: TaskRevisionAuthorKind;
    readonly changeNote?: string | null;
    readonly actorPeerId?: PeerId;
  }): TaskDetail {
    return this.workspaceManager.createTaskDraft(input);
  }

  reviseTask(input: {
    readonly taskId: TaskId;
    readonly expectedRev: number;
    readonly specMarkdown: string;
    readonly title?: string;
    readonly playbookName?: string;
    readonly workspaceId?: WorkspaceId | null;
    readonly dependsOnTaskId?: TaskId | null;
    readonly baseBranch?: string | null;
    readonly mode?: TaskMode;
    readonly authorKind?: TaskRevisionAuthorKind;
    readonly changeNote?: string | null;
    readonly actorPeerId?: PeerId;
  }): { readonly task: TaskRecord; readonly revision: TaskRevisionRecord } {
    return this.workspaceManager.reviseTask(input);
  }

  registerHandRunner(runner: HandRunner, options?: { readonly isDefault?: boolean }): () => void {
    return this.handRunnerRegistry.register(runner, options);
  }

  listHandRunners(): string[] {
    return this.handRunnerRegistry.listKinds();
  }

  dispatchTaskToPeer(input: {
    readonly taskId: TaskId;
    readonly targetPeerId: PeerId;
    readonly sessionPolicy?: 'reuse-preferred' | 'fresh-blind';
    readonly branch?: string;
    readonly baseRef?: string;
    readonly actorPeerId?: PeerId;
  }): Promise<{ readonly task: TaskRecord; readonly remoteTaskId: TaskId | null; readonly dispatchId: string }> {
    return this.crossNodeDispatcher.dispatchTaskToPeer(input);
  }

  cancelRemoteTask(taskId: TaskId, actorPeerId?: PeerId): Promise<TaskRecord> {
    return this.crossNodeDispatcher.cancelRemoteTask(taskId, actorPeerId);
  }

  triggerBlindReview(input: {
    readonly parentTaskId: TaskId;
    readonly targetPeerId?: PeerId;
    readonly specMarkdown?: string;
    readonly playbookName?: string;
    readonly actorPeerId?: PeerId;
  }): Promise<{ readonly reviewTask: TaskRecord; readonly remote: boolean }> {
    return this.crossNodeDispatcher.triggerBlindReview(input);
  }

  linkTaskDependency(input: {
    readonly taskId: TaskId;
    readonly dependsOnTaskId: TaskId | null;
    readonly baseBranch?: string | null;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    return this.mergeCoordinator.linkDependency(input);
  }

  runProjectGcAudit(projectId?: ProjectId): Promise<MaintenanceAuditRecord[]> {
    if (projectId) {
      return this.gcAuditor.auditProject(projectId).then((a) => [a]);
    }
    return this.gcAuditor.auditAllProjects();
  }

  listMaintenanceAudits(projectId?: ProjectId): MaintenanceAuditRecord[] {
    return this.gcAuditor.listAudits(projectId);
  }

  confirmGcCleanup(input: {
    readonly auditId: AuditId;
    readonly workspacePaths?: readonly string[];
    readonly actorPeerId?: PeerId;
  }): Promise<{ readonly audit: MaintenanceAuditRecord; readonly removedPaths: readonly string[] }> {
    return this.gcAuditor.confirmCleanup(input);
  }

  dismissGcAudit(auditId: AuditId, actorPeerId?: PeerId): MaintenanceAuditRecord {
    return this.gcAuditor.dismissAudit(auditId, actorPeerId);
  }

  inspectMergeStack(projectId?: ProjectId): Promise<MergeStackInspection> {
    return this.mergeCoordinator.inspectStack(projectId);
  }

  executeTaskMerge(input: {
    readonly taskId: TaskId;
    readonly strategy?: MergeStrategy;
    readonly actorPeerId?: PeerId;
  }): Promise<MergeTaskResult> {
    return this.mergeCoordinator.executeTaskMerge(input);
  }

  executeMergeStack(input: {
    readonly projectId?: ProjectId;
    readonly taskIds?: readonly TaskId[];
    readonly strategy?: MergeStrategy;
    readonly actorPeerId?: PeerId;
  }): Promise<MergeStackExecutionResult> {
    return this.mergeCoordinator.executeMergeStack(input);
  }

  refreshRemoteFleetTelemetry(): void {
    for (const peer of this.listMatchedPeers()) {
      if (peer.connected && this.rooms.isSameAccountPeer(peer.peerId)) {
        this.fleetTelemetry.requestFromPeer(peer.peerId);
      }
    }
    this.fleetTelemetry.scheduleBroadcast(true);
  }

  isBrainAutoDispatchEnabled(): boolean {
    return this.brainAutoDispatch;
  }

  confirmTask(input: {
    readonly taskId: TaskId;
    readonly expectedRev: number;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    const updated = this.workspaceManager.confirmTask(input);
    if (this.brainAutoDispatch && !this.stopped) {
      this.brainScheduler.enqueueTask(updated.taskId);
    }
    return updated;
  }

  runTask(taskId: TaskId): Promise<TaskRecord> {
    return this.brainScheduler.runTask(taskId);
  }

  stopTask(taskId: TaskId): Promise<TaskRecord> {
    const existing = this.storage.assets.getTask(taskId);
    if (!existing) {
      throw new TailAgentError('TASK_NOT_FOUND', `Task not found: ${taskId}`, 404);
    }
    this.workspaceManager.assertRoomMutationAllowed(existing.roomId);
    return this.brainScheduler.stopTask(taskId);
  }

  stopRoomTasks(roomId: RoomId): Promise<{ readonly stopped: boolean }> {
    return this.brainScheduler.stopRoomTasks(roomId);
  }

  listHandSessions(workspaceId?: WorkspaceId): HandSessionRecord[] {
    return this.storage.assets.listHandSessions(
      workspaceId ? { peerId: this.identity.peerId, workspaceId } : { peerId: this.identity.peerId },
    );
  }

  reconcileStaleSessions(): StaleRecoverySummary {
    return this.brainScheduler.reconcileStaleSessions();
  }

  cancelTask(input: {
    readonly taskId: TaskId;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    const updated = this.workspaceManager.cancelTask(input);
    if (this.brainScheduler.isTaskRunning(updated.taskId)) {
      void this.brainScheduler.stopTask(updated.taskId).catch(() => {});
    }
    return updated;
  }

  acquireTaskWriteLock(taskId: TaskId): TaskRecord {
    return this.workspaceManager.acquireTaskWriteLock(taskId);
  }

  releaseTaskWriteLock(taskId: TaskId): TaskRecord {
    return this.workspaceManager.releaseTaskWriteLock(taskId);
  }

  updateTaskPlanStep(input: {
    readonly taskId: TaskId;
    readonly stepId: string;
    readonly status?: TaskPlanStepStatus;
    readonly title?: string;
    readonly evidence?: string | null;
    readonly durationMs?: number | null;
    readonly statusSummary?: string | null;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    return this.workspaceManager.updateTaskPlanStep(input);
  }

  addTaskPlanStep(input: {
    readonly taskId: TaskId;
    readonly title: string;
    readonly status?: TaskPlanStepStatus;
    readonly evidence?: string;
    readonly statusSummary?: string | null;
    readonly addedDynamically?: boolean;
    readonly actorPeerId?: PeerId;
  }): TaskRecord {
    return this.workspaceManager.addTaskPlanStep(input);
  }

  getFleetSnapshot(): FleetSnapshot {
    const selfInfo = this.getSelfInfo();
    const rooms = this.rooms.listRooms();
    const allTasks = this.workspaceManager.listAllTasks();
    const localTasks = allTasks.filter((t) => t.ownerPeerId === selfInfo.peerId);
    const localProjects = this.listProjects();
    const localWorkspaces = this.listWorkspaces();
    const gcAudits = this.listMaintenanceAudits();
    const pbSummary = this.getPlaybooksSummary();

    const selfNode: FleetNodeSummary = {
      peerId: selfInfo.peerId,
      displayName: selfInfo.displayName,
      agentHandle: selfInfo.agentHandle,
      isSelf: true,
      online: true,
      os: process.platform,
      arch: process.arch,
      ...(selfInfo.pluginVersion ? { pluginVersion: selfInfo.pluginVersion } : {}),
      ...(selfInfo.tailscale
        ? {
            tailscale: {
              nodeId: selfInfo.tailscale.nodeId,
              dnsName: selfInfo.tailscale.dnsName,
              hostName: selfInfo.tailscale.hostName,
              userLogin: selfInfo.tailscale.userLogin,
            },
          }
        : {}),
      projects: localProjects,
      workspaces: localWorkspaces,
      handSessions: this.listHandSessions(),
      brainQueueDepth: localTasks.filter((t) => t.status === 'queued' || t.status === 'dispatching').length,
      pendingGcCount: this.gcAuditor.countPendingSafeItems(),
      pendingMergeCount: this.mergeCoordinator.countPendingMergeItems(),
      supportsTaskDispatch: true,
      supportsFleetTelemetry: true,
      roomCount: rooms.length,
      taskCounts: accumulateTaskCounts(localTasks),
      settings: this.getNodeSettings(),
      playbooksAvailable: pbSummary.available,
      playbooksCount: pbSummary.count,
    };

    const peers = this.listMatchedPeers();
    const remoteNodes: FleetNodeSummary[] = peers.map((peer) => {
      const sharedRooms = rooms.filter((r) => r.members.some((m) => m.peerId === peer.peerId));
      const sameAcct = this.rooms.isSameAccountPeer(peer.peerId);
      const telemetry = sameAcct ? this.fleetTelemetry.getRemoteSnapshot(peer.peerId) : undefined;
      return {
        peerId: peer.peerId,
        displayName: peer.displayName,
        agentHandle: peer.agentHandle,
        isSelf: false,
        online: peer.connected,
        trustSource: peer.trustSource,
        sameAccount: sameAcct,
        ...(telemetry?.pluginVersion ? { pluginVersion: telemetry.pluginVersion } : {}),
        ...(telemetry?.os ? { os: telemetry.os } : {}),
        ...(telemetry?.arch ? { arch: telemetry.arch } : {}),
        projects: [],
        workspaces: [],
        ...(telemetry
          ? {
              remoteProjects: telemetry.projects,
              remoteWorkspaces: telemetry.workspaces,
              remoteRunningTasks: telemetry.runningTasks,
              remoteHandSessions: telemetry.handSessions,
              brainQueueDepth: telemetry.brainQueueDepth,
              pendingGcCount: telemetry.pendingGcCount,
              pendingMergeCount: telemetry.pendingMergeCount,
              telemetryUpdatedAt: telemetry.generatedAt,
              playbooksAvailable: telemetry.playbooksAvailable,
              playbooksCount: telemetry.playbooksCount,
              settings: {
                defaultWorkspaceRoot: '',
                permissionPreset: telemetry.modelSummary.permissionPreset,
                mouthProvider: '',
                mouthModel: telemetry.modelSummary.mouthModel,
                brainCli: telemetry.modelSummary.brainCli,
                brainModel: telemetry.modelSummary.brainModel,
                handCli: telemetry.modelSummary.handCli,
                handModel: telemetry.modelSummary.handModel,
              },
            }
          : {}),
        supportsTaskDispatch: sameAcct && peer.connected && this.transport.peerSupportsFeature(peer.peerId, 'task-dispatch'),
        supportsFleetTelemetry: sameAcct && peer.connected && this.transport.peerSupportsFeature(peer.peerId, 'fleet-telemetry'),
        roomCount: telemetry?.roomCount ?? sharedRooms.length,
        taskCounts: telemetry?.taskCounts ?? accumulateTaskCounts(allTasks.filter((t) => t.ownerPeerId === peer.peerId)),
      };
    });

    // Build fast synchronous merge queue view from SQLite tasks for Fleet cards.
    const writeTasks = localTasks.filter(
      (t) => (t.mode === 'write' || t.mode === 'maintenance') && t.status !== 'cancelled' && t.status !== 'archived' && t.workspaceId !== null,
    );
    const { ordered } = topologicalSortTasks(writeTasks);
    const tasksById = new Map(localTasks.map((t) => [t.taskId, t]));
    const wsById = new Map(localWorkspaces.map((w) => [w.workspaceId, w]));
    const projById = new Map(localProjects.map((p) => [p.projectId, p]));
    const mergeQueue: MergeStackEntry[] = [];
    for (const task of ordered) {
      const ws = task.workspaceId ? wsById.get(task.workspaceId) : undefined;
      const proj = ws ? projById.get(ws.projectId) : undefined;
      if (!ws || !proj || ws.kind !== 'worktree') continue;
      const dep = task.dependsOnTaskId ? tasksById.get(task.dependsOnTaskId) : undefined;
      const readiness: MergeStackEntry['readiness'] =
        task.status === 'merged'
          ? 'merged'
          : task.mergeRetryCount >= 3
            ? 'conflict_circuit_broken'
            : task.needsReverify
              ? 'needs_reverify'
              : task.reviewVerdict === 'changes_requested'
                ? 'changes_requested'
                : task.reviewVerdict === 'blocked'
                  ? 'blocked'
                  : task.reviewVerdict !== 'approved' || !task.blindReviewVerified
                    ? 'awaiting_review'
                    : task.writeLockHeld
                      ? 'locked'
                      : ws.isDirty
                        ? 'dirty'
                        : dep && dep.status !== 'merged'
                          ? 'blocked_by_dependency'
                          : 'ready';
      mergeQueue.push({
        taskId: task.taskId,
        roomId: task.roomId,
        title: task.title,
        projectId: proj.projectId,
        projectSlug: deriveProjectSlug(proj),
        workspaceId: task.workspaceId,
        branch: ws.branch,
        baseBranch: task.baseBranch || proj.defaultBranch || 'main',
        dependsOnTaskId: task.dependsOnTaskId,
        parentTaskId: task.parentTaskId,
        status: task.status,
        reviewVerdict: task.reviewVerdict,
        blindReviewVerified: task.blindReviewVerified,
        verifierPeerId: task.verifierPeerId,
        needsReverify: task.needsReverify,
        headSha: task.headSha,
        verdictSha: task.verdictSha,
        recordedPatchId: task.patchId,
        currentPatchId: task.patchId,
        patchIdPreserved: !task.needsReverify,
        readiness,
        reasons: task.mergeConflictFiles.length > 0 ? [`conflict: ${task.mergeConflictFiles.join(', ')}`] : [],
        conflictFiles: task.mergeConflictFiles,
        retryCount: task.mergeRetryCount,
        mergeCommitSha: task.mergeCommitSha,
      });
    }

    return {
      generatedAt: this.now(),
      selfPeerId: selfInfo.peerId,
      nodes: [selfNode, ...remoteNodes],
      gcAudits,
      mergeQueue,
    };
  }

  listDiscoveredPeers(): DiscoveredPeer[] {
    return [
      ...(this.tailnetDiscovery?.getPeers() ?? []),
      ...(this.mdnsDiscovery?.getPeers() ?? []),
    ];
  }

  listMatchedPeers(): MatchedPeer[] {
    return this.storage.listPeers(this.transport.getConnectedPeerIds());
  }

  listPendingMatches(): PendingMatchRequest[] {
    return this.storage.listPendingMatches();
  }

  createPairingCode(ttlMs?: number): PairingCodeRecord {
    const record = this.pairing.createPairingCode(ttlMs);
    this.emit({ type: 'pairing.code', codes: this.pairing.listActiveCodes() });
    return record;
  }

  async matchLan(input: { readonly endpoint: string; readonly code: string }): Promise<MatchedPeer> {
    const trimmedCode = input.code.trim();
    if (!/^\d{6}$/.test(trimmedCode)) {
      throw new TailAgentError('INVALID_PAIRING_CODE_FORMAT', 'Pairing code must be exactly 6 digits', 400);
    }
    const { host, port } = parseEndpoint(input.endpoint);
    const baseUrl = `http://${formatEndpoint(host, port)}`;
    const initiatorNonce = randomBytes(24).toString('base64url');

    const challengeRes = await fetch(`${baseUrl}/tailagent-peer/pair/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        initiatorPeerId: this.identity.peerId,
        initiatorPublicKey: this.identity.publicKey,
        initiatorDisplayName: this.identity.displayName,
        initiatorAgentHandle: this.identity.agentHandle,
        initiatorEndpoints: this.getLocalEndpoints(),
        initiatorNonce,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const challengeBody: unknown = await challengeRes.json();
    if (!challengeRes.ok) {
      throw errorFromResponse(challengeRes.status, challengeBody);
    }
    if (
      !isRecord(challengeBody) ||
      !isChallengeId(challengeBody.challengeId) ||
      typeof challengeBody.serverNonce !== 'string' ||
      !isPeerId(challengeBody.hostPeerId) ||
      typeof challengeBody.hostPublicKey !== 'string' ||
      typeof challengeBody.hostDisplayName !== 'string' ||
      typeof challengeBody.hostAgentHandle !== 'string'
    ) {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Malformed challenge response from peer', 502);
    }

    const binding = buildLanBindingMaterial({
      challengeId: challengeBody.challengeId,
      serverNonce: challengeBody.serverNonce,
      initiatorNonce,
      initiatorPeerId: this.identity.peerId,
      initiatorPublicKey: this.identity.publicKey,
      hostPeerId: challengeBody.hostPeerId,
      hostPublicKey: challengeBody.hostPublicKey,
    });
    const codeProof = computeLanCodeProof(trimmedCode, binding);
    const signature = this.identity.sign(binding);

    const completeRes = await fetch(`${baseUrl}/tailagent-peer/pair/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: challengeBody.challengeId,
        initiatorPeerId: this.identity.peerId,
        codeProof,
        signature,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const completeBody: unknown = await completeRes.json();
    if (!completeRes.ok) {
      throw errorFromResponse(completeRes.status, completeBody);
    }
    if (
      !isRecord(completeBody) ||
      typeof completeBody.hostProof !== 'string' ||
      typeof completeBody.hostSignature !== 'string' ||
      !isRecord(completeBody.peer)
    ) {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Malformed complete response from peer', 502);
    }

    const expectedHostProof = computeLanHostProof(trimmedCode, binding);
    if (completeBody.hostProof !== expectedHostProof) {
      throw new TailAgentError('HOST_PROOF_MISMATCH', 'Host failed to prove knowledge of pairing code', 403);
    }
    if (!verifyEd25519Signature(challengeBody.hostPublicKey, `${binding}:host:${completeBody.hostProof}`, completeBody.hostSignature)) {
      throw new TailAgentError('INVALID_HOST_SIGNATURE', 'Host Ed25519 signature verification failed', 403);
    }

    const endpoint = formatEndpoint(host, port);
    const peerEndpoints = Array.isArray(completeBody.peer.endpoints)
      ? completeBody.peer.endpoints.filter((e): e is string => typeof e === 'string')
      : [];
    const peer = this.pairing.pinMatchedPeer({
      peerId: challengeBody.hostPeerId,
      publicKey: challengeBody.hostPublicKey,
      displayName: challengeBody.hostDisplayName,
      agentHandle: isValidAgentHandle(challengeBody.hostAgentHandle) ? challengeBody.hostAgentHandle : 'agent',
      trustSource: 'lan-code',
      endpoints: [endpoint, ...peerEndpoints],
    });
    this.emit({ type: 'peer.matched', peer });
    this.transport.connectToPeer(peer.peerId);
    return peer;
  }

  async matchTailnet(input: {
    readonly endpoint: string;
    readonly explicitApproval?: boolean;
  }): Promise<
    | { readonly status: 'matched'; readonly peer: MatchedPeer }
    | { readonly status: 'pending_approval'; readonly peerId: PeerId; readonly tombstoned: boolean }
  > {
    const { host, port } = parseEndpoint(input.endpoint);
    const baseUrl = `http://${formatEndpoint(host, port)}`;
    const explicitApproval = input.explicitApproval ?? true;

    const helloRes = await fetch(`${baseUrl}/tailagent-peer/hello`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!helloRes.ok) {
      throw new TailAgentError('PEER_UNREACHABLE', `Failed to fetch peer hello from ${input.endpoint}`, 502);
    }
    const helloRaw: unknown = await helloRes.json();
    const hello = parsePublicNodeInfo(helloRaw);
    const stealthHello = !hello ? parseStealthHelloInfo(helloRaw) : undefined;
    if (!hello && !stealthHello) {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Invalid hello payload from peer', 502);
    }

    if (explicitApproval && hello) {
      this.pairing.recordLocalTailnetIntent(hello.peerId);
      if (hello.tailscale?.nodeId) {
        this.pairing.recordLocalTailnetIntent(hello.tailscale.nodeId);
      }
    }

    const timestamp = this.now();
    const nonce = randomBytes(24).toString('base64url');
    const payload = buildTailnetMatchPayload({
      peerId: this.identity.peerId,
      publicKey: this.identity.publicKey,
      timestamp,
      nonce,
      explicitApproval,
    });
    const signature = this.identity.sign(payload);

    const res = await fetch(`${baseUrl}/tailagent-peer/match/tailnet`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        peerId: this.identity.peerId,
        publicKey: this.identity.publicKey,
        displayName: this.identity.displayName,
        agentHandle: this.identity.agentHandle,
        peerPort: this.transport.port || this.config.peerPort || 7420,
        endpoints: this.getLocalEndpoints(),
        timestamp,
        nonce,
        explicitApproval,
        signature,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const body: unknown = await res.json();
    if (!res.ok) {
      throw errorFromResponse(res.status, body);
    }
    if (!isRecord(body) || typeof body.status !== 'string') {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Malformed Tailnet match response', 502);
    }

    const remoteHost = parsePublicNodeInfo(body.host) ?? hello;
    if (!remoteHost) {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Missing remote Tailnet host metadata', 502);
    }
    if (body.status === 'pending_approval') {
      return {
        status: 'pending_approval',
        peerId: remoteHost.peerId,
        tombstoned: body.tombstoned === true,
      };
    }

    if (body.status !== 'matched' || typeof body.hostSignature !== 'string') {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Unexpected Tailnet match status', 502);
    }
    if (!verifyEd25519Signature(remoteHost.publicKey, `${payload}:matched:${remoteHost.peerId}:${remoteHost.publicKey}`, body.hostSignature)) {
      throw new TailAgentError('INVALID_HOST_SIGNATURE', 'Remote Tailnet host signature invalid', 403);
    }

    const trustSource: TrustSource =
      body.trustSource === 'tailnet-same-account' ? 'tailnet-same-account' : 'tailnet-explicit';
    const endpoint = formatEndpoint(host, port);
    const peer = this.pairing.pinMatchedPeer({
      peerId: remoteHost.peerId,
      publicKey: remoteHost.publicKey,
      displayName: remoteHost.displayName,
      agentHandle: remoteHost.agentHandle,
      trustSource,
      endpoints: [endpoint, ...remoteHost.endpoints],
      tailscaleNodeId: remoteHost.tailscale?.nodeId ?? null,
      tailscaleLogin: remoteHost.tailscale?.userLogin ?? null,
      sameAccount: trustSource === 'tailnet-same-account',
    });
    this.emit({ type: 'peer.matched', peer });
    this.transport.connectToPeer(peer.peerId);
    return { status: 'matched', peer };
  }

  async approvePendingMatch(peerId: PeerId): Promise<MatchedPeer> {
    const pending = this.storage.getPendingMatch(peerId);
    if (!pending) {
      throw new TailAgentError('PENDING_NOT_FOUND', `No pending match request for ${peerId}`, 404);
    }
    this.pairing.recordLocalTailnetIntent(pending.peerId);
    if (pending.tailscaleNodeId) {
      this.pairing.recordLocalTailnetIntent(pending.tailscaleNodeId);
    }
    const result = await this.matchTailnet({ endpoint: pending.endpoint, explicitApproval: true });
    if (result.status !== 'matched') {
      throw new TailAgentError('AWAITING_REMOTE_APPROVAL', 'Waiting for the remote peer to explicitly approve the match', 202);
    }
    return result.peer;
  }

  dismatchPeer(peerId: PeerId, reason = 'user-dismatch'): void {
    this.pairing.dismatchPeer(peerId, reason);
    this.fleetTelemetry.clearPeer(peerId);
    this.transport.severPeer(peerId, reason);
    this.rooms.removePeerFromHostedRooms(peerId, reason);
    this.emit({ type: 'peer.dismatched', peerId, remote: false });
  }

  private handleRemoteDismatched(peerId: PeerId, reason: string): void {
    this.pairing.dismatchPeer(peerId, `remote:${reason}`);
    this.fleetTelemetry.clearPeer(peerId);
    this.transport.severPeer(peerId, reason);
    this.rooms.removePeerFromHostedRooms(peerId, `remote:${reason}`);
    this.emit({ type: 'peer.dismatched', peerId, remote: true });
  }

  createRoom(input: { readonly name: string; readonly peerIds: readonly PeerId[]; readonly maxHops?: number }): Room {
    return this.rooms.createRoom(input);
  }

  invitePeersToRoom(roomId: RoomId, peerIds: readonly PeerId[]): Room {
    return this.rooms.invitePeersToRoom(roomId, peerIds);
  }

  createRoomInvite(input: {
    readonly roomId: RoomId;
    readonly ttlSeconds?: number;
    readonly maxGuests?: number;
    readonly roomAlias?: string;
    readonly hostAlias?: string;
    readonly historyBackfill?: number;
    readonly guestAgentPolicy?: GuestAgentPolicy;
    readonly requireKnock?: boolean;
  }): RoomInviteRecord {
    const room = this.storage.getRoom(input.roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${input.roomId}`, 404);
    }
    if (room.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can create LAN room invites', 403);
    }
    if (room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Cannot create an invite for a closed room', 409);
    }
    if (input.guestAgentPolicy) {
      this.rooms.setRoomGuestAgentPolicy(room.roomId, input.guestAgentPolicy);
    }
    const sharePort = this.transport.port || this.config.peerPort || 7420;
    const invite = this.pairing.createRoomInvite({
      roomId: room.roomId,
      roomName: room.name,
      shareHost: this.getLocalLanShareHost(),
      sharePort,
      ...(input.ttlSeconds !== undefined ? { ttlMs: input.ttlSeconds * 1000 } : {}),
      ...(input.maxGuests !== undefined ? { maxGuests: input.maxGuests } : {}),
      ...(input.roomAlias !== undefined ? { roomAlias: input.roomAlias } : {}),
      ...(input.hostAlias !== undefined ? { hostAlias: input.hostAlias } : {}),
      ...(input.historyBackfill !== undefined ? { historyBackfill: input.historyBackfill } : {}),
      guestAgentPolicy: input.guestAgentPolicy ?? room.guestAgentPolicy,
      ...(input.requireKnock !== undefined ? { requireKnock: input.requireKnock } : {}),
    });
    this.syncMdnsInviteAdvertising();
    this.emitInvitesUpdated();
    return invite;
  }

  revokeRoomInvite(inviteId: InviteId): RoomInviteRecord {
    const existing = this.storage.getRoomInvite(inviteId);
    if (!existing) {
      throw new TailAgentError('INVITE_NOT_FOUND', `Invite not found: ${inviteId}`, 404);
    }
    const room = this.storage.getRoom(existing.roomId);
    if (!room || room.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can revoke invites', 403);
    }
    const revoked = this.storage.revokeRoomInvite(inviteId, this.now())!;
    this.syncMdnsInviteAdvertising();
    this.emitInvitesUpdated();
    return revoked;
  }

  async refreshLanInvites(): Promise<DiscoveredLanInvite[]> {
    this.mdnsDiscovery?.browseLanInvites();
    return this.listDiscoveredLanInvites();
  }

  async joinLanRoom(input: {
    readonly target: string;
    readonly guestAlias?: string;
    readonly inviteId?: InviteId;
  }): Promise<JoinLanRoomResult> {
    const parsed = parseLanJoinInput(input.target);
    let endpoint: string;
    let code = parsed.code;
    let explicitInviteId: InviteId | undefined = input.inviteId;

    if (parsed.kind === 'direct') {
      endpoint = parsed.endpoint;
      if (parsed.inviteId && !explicitInviteId) explicitInviteId = parsed.inviteId;
    } else {
      let candidates = this.listDiscoveredLanInvites();
      if (explicitInviteId) {
        candidates = candidates.filter((c) => c.inviteId === explicitInviteId);
      }
      if (candidates.length === 0 && this.mdnsDiscovery) {
        this.mdnsDiscovery.browseLanInvites();
        const deadline = Date.now() + 450;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 40));
          candidates = this.listDiscoveredLanInvites();
          if (explicitInviteId) {
            candidates = candidates.filter((c) => c.inviteId === explicitInviteId);
          }
          if (candidates.length > 0) break;
        }
      }
      if (candidates.length === 0) {
        throw new TailAgentError(
          'NO_LAN_INVITE_FOUND',
          'No active LAN room invite found via mDNS. Paste the ta:// share link instead.',
          404,
        );
      }
      if (candidates.length > 1) {
        throw new TailAgentError(
          'AMBIGUOUS_LAN_INVITE',
          'Multiple LAN room invites are open; select one from the list or paste the ta:// link.',
          409,
        );
      }
      const chosen = candidates[0]!;
      endpoint = chosen.endpoints[0] ?? formatEndpoint(chosen.host, chosen.port);
      explicitInviteId = chosen.inviteId;
    }

    const baseUrl = `http://${endpoint}`;
    const guestNonce = randomBytes(24).toString('base64url');
    const guestDisplayName = sanitizePublicAlias(input.guestAlias ?? this.identity.displayName, this.identity.agentHandle);

    const chRes = await fetch(`${baseUrl}/tailagent-peer/invite/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(explicitInviteId ? { inviteId: explicitInviteId } : {}),
        guestPeerId: this.identity.peerId,
        guestPublicKey: this.identity.publicKey,
        guestDisplayName,
        guestAgentHandle: this.identity.agentHandle,
        guestEndpoints: this.getLocalEndpoints(),
        guestNonce,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const chBody: unknown = await chRes.json();
    if (!chRes.ok) {
      throw errorFromResponse(chRes.status, chBody);
    }
    if (
      !isRecord(chBody) ||
      !isChallengeId(chBody.challengeId) ||
      typeof chBody.serverNonce !== 'string' ||
      !isPeerId(chBody.hostPeerId) ||
      typeof chBody.hostPublicKey !== 'string' ||
      !Array.isArray(chBody.candidateInviteIds)
    ) {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Malformed invite challenge response', 502);
    }
    const candidateInviteIds = chBody.candidateInviteIds.filter((id): id is InviteId => isInviteId(id));
    if (candidateInviteIds.length === 0) {
      throw new TailAgentError('NO_ACTIVE_INVITE', 'Host returned no invite candidates', 409);
    }

    const bindings = new Map<InviteId, string>();
    const challengeId = chBody.challengeId;
    const serverNonce = chBody.serverNonce;
    const chHostPeerId = chBody.hostPeerId;
    const chHostPublicKey = chBody.hostPublicKey;
    const proofs = candidateInviteIds.map((inviteId) => {
      const binding = buildRoomInviteBindingMaterial({
        challengeId,
        inviteId,
        serverNonce,
        guestNonce,
        guestPeerId: this.identity.peerId,
        guestPublicKey: this.identity.publicKey,
        hostPeerId: chHostPeerId,
        hostPublicKey: chHostPublicKey,
      });
      bindings.set(inviteId, binding);
      return {
        inviteId,
        codeProof: computeRoomInviteCodeProof(code, binding),
        signature: this.identity.sign(binding),
      };
    });

    const completeRes = await fetch(`${baseUrl}/tailagent-peer/invite/complete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challengeId: chBody.challengeId,
        guestPeerId: this.identity.peerId,
        proofs,
      }),
      signal: AbortSignal.timeout(8000),
    });
    const completeBody: unknown = await completeRes.json();
    if (!completeRes.ok) {
      throw errorFromResponse(completeRes.status, completeBody);
    }
    if (
      !isRecord(completeBody) ||
      typeof completeBody.status !== 'string' ||
      typeof completeBody.hostProof !== 'string' ||
      typeof completeBody.hostSignature !== 'string'
    ) {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Malformed invite complete response', 502);
    }

    const hostPeerId = chBody.hostPeerId;
    const hostPublicKey = chBody.hostPublicKey;
    let matchedBinding = '';
    let matchedInviteId: InviteId | undefined;
    for (const [invId, binding] of bindings) {
      const proof = computeRoomInviteHostProof(code, binding);
      if (proof === completeBody.hostProof) {
        if (!verifyEd25519Signature(hostPublicKey, `${binding}:host:${proof}`, completeBody.hostSignature)) {
          throw new TailAgentError('INVALID_HOST_SIGNATURE', 'Host signature verification failed', 403);
        }
        matchedBinding = binding;
        matchedInviteId = invId;
        break;
      }
    }
    if (!matchedBinding || !matchedInviteId) {
      throw new TailAgentError('HOST_PROOF_MISMATCH', 'Host failed to prove knowledge of invite code', 403);
    }

    if (completeBody.status === 'admitted') {
      if (!isRoomId(completeBody.roomId)) {
        throw new TailAgentError('INVALID_PEER_RESPONSE', 'Missing roomId on admitted invite', 502);
      }
      const roomName = typeof completeBody.roomName === 'string' ? completeBody.roomName : 'Room';
      const hostAlias = typeof completeBody.hostAlias === 'string' ? completeBody.hostAlias : 'Host';
      const hostAgentHandle = typeof completeBody.hostAgentHandle === 'string' && isValidAgentHandle(completeBody.hostAgentHandle)
        ? completeBody.hostAgentHandle
        : 'host';

      this.storage.upsertRoomGrant({
        roomId: completeBody.roomId,
        peerId: hostPeerId,
        role: 'host',
        publicKey: hostPublicKey,
        displayName: hostAlias,
        agentHandle: hostAgentHandle,
        endpoints: [endpoint],
        inviteId: matchedInviteId,
        hostAlias,
        joinedAt: this.now(),
        joinedSeq: 0,
        historyBackfill: 0,
      });
      this.transport.connectToRoomHost(completeBody.roomId, hostPeerId);
      return { status: 'admitted', roomId: completeBody.roomId, roomName, hostAlias };
    }

    if (completeBody.status === 'pending_knock' && isKnockId(completeBody.knockId)) {
      const knockId = completeBody.knockId;
      const roomAlias = typeof completeBody.roomAlias === 'string' ? completeBody.roomAlias : 'Room';
      const hostAlias = typeof completeBody.hostAlias === 'string' ? completeBody.hostAlias : 'Host';
      this.startKnockStatusPoller({
        knockId,
        baseUrl,
        endpoint,
        hostPeerId,
        hostPublicKey,
        inviteId: matchedInviteId,
        binding: matchedBinding,
      });
      return { status: 'pending_knock', knockId, roomAlias, hostAlias };
    }

    throw new TailAgentError('INVALID_PEER_RESPONSE', 'Unexpected invite completion status', 502);
  }

  approveRoomKnock(knockId: KnockId): Room {
    const knock = this.storage.getRoomKnock(knockId);
    if (!knock) {
      throw new TailAgentError('KNOCK_NOT_FOUND', `Knock request not found: ${knockId}`, 404);
    }
    if (knock.status !== 'pending') {
      throw new TailAgentError('KNOCK_ALREADY_RESOLVED', `Knock already ${knock.status}`, 409);
    }
    const nowMs = this.now();
    if (knock.expiresAt <= nowMs) {
      this.storage.updateRoomKnockStatus(knockId, 'expired', nowMs);
      this.notifyKnockWaiters(knockId);
      this.emit({ type: 'room.knock_resolved', knockId, roomId: knock.roomId, status: 'expired' });
      throw new TailAgentError('KNOCK_EXPIRED', 'Knock request has expired', 410);
    }
    const invite = this.storage.getRoomInvite(knock.inviteId);
    if (!invite || invite.revokedAt !== null || invite.expiresAt <= nowMs || invite.usedCount >= invite.maxGuests) {
      this.storage.updateRoomKnockStatus(knockId, 'expired', nowMs);
      this.notifyKnockWaiters(knockId);
      this.emit({ type: 'room.knock_resolved', knockId, roomId: knock.roomId, status: 'expired' });
      throw new TailAgentError('INVITE_UNAVAILABLE', 'Invite is no longer active', 409);
    }
    const room = this.storage.getRoom(knock.roomId);
    if (!room || room.ownerPeerId !== this.identity.peerId || room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed or not owned by this node', 409);
    }

    this.storage.incrementRoomInviteUsed(invite.inviteId);
    const updatedRoom = this.rooms.admitRoomGuest({
      roomId: room.roomId,
      invite,
      guestPeerId: knock.guestPeerId,
      guestPublicKey: knock.guestPublicKey,
      guestDisplayName: knock.guestDisplayName,
      guestAgentHandle: knock.guestAgentHandle,
      guestEndpoints: knock.guestEndpoints,
    });
    this.storage.updateRoomKnockStatus(knockId, 'approved', nowMs);
    this.notifyKnockWaiters(knockId);
    this.emit({ type: 'room.knock_resolved', knockId, roomId: room.roomId, status: 'approved' });
    this.syncMdnsInviteAdvertising();
    this.emitInvitesUpdated();
    return updatedRoom;
  }

  rejectRoomKnock(knockId: KnockId): RoomKnockRecord {
    const knock = this.storage.getRoomKnock(knockId);
    if (!knock) {
      throw new TailAgentError('KNOCK_NOT_FOUND', `Knock request not found: ${knockId}`, 404);
    }
    const room = this.storage.getRoom(knock.roomId);
    if (!room || room.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can reject knocks', 403);
    }
    const updated = this.storage.updateRoomKnockStatus(knockId, 'rejected', this.now())!;
    this.notifyKnockWaiters(knockId);
    this.emit({ type: 'room.knock_resolved', knockId, roomId: knock.roomId, status: 'rejected' });
    const { bindingMaterial: _bm, hostProof: _hp, ...pub } = updated;
    return pub;
  }

  setRoomGuestAgentPolicy(roomId: RoomId, policy: GuestAgentPolicy): Room {
    return this.rooms.setRoomGuestAgentPolicy(roomId, policy);
  }

  approveAgentWake(approvalId: ApprovalId): AgentWakeApprovalRecord {
    return this.rooms.approveAgentWake(approvalId);
  }

  denyAgentWake(approvalId: ApprovalId): AgentWakeApprovalRecord {
    return this.rooms.denyAgentWake(approvalId);
  }

  kickRoomGuest(roomId: RoomId, peerId: PeerId, reason = 'kicked'): Room {
    return this.rooms.kickRoomGuest(roomId, peerId, reason);
  }

  promoteGuestToPeer(roomId: RoomId, peerId: PeerId): { readonly peer: MatchedPeer; readonly room: Room } {
    const room = this.storage.getRoom(roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    if (room.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can promote guests', 403);
    }
    const grant = this.storage.getActiveRoomGrant(roomId, peerId, 'guest');
    if (!grant) {
      throw new TailAgentError('GUEST_NOT_FOUND', `Active guest ${peerId} not found in room ${roomId}`, 404);
    }
    const peer = this.pairing.pinMatchedPeer({
      peerId: grant.peerId,
      publicKey: grant.publicKey,
      displayName: grant.displayName,
      agentHandle: isValidAgentHandle(grant.agentHandle) ? grant.agentHandle : 'agent',
      trustSource: 'lan-code',
      endpoints: grant.endpoints,
    });
    const hostPeer: WsPromotedHostPeer = {
      peerId: this.identity.peerId,
      publicKey: this.identity.publicKey,
      displayName: this.identity.displayName,
      agentHandle: this.identity.agentHandle,
      endpoints: this.getLocalEndpoints(),
    };
    const updatedRoom = this.rooms.promoteGuestMembers(roomId, peerId, hostPeer);
    this.emit({ type: 'peer.matched', peer });
    this.transport.connectToPeer(peer.peerId);
    return { peer, room: updatedRoom };
  }

  closeRoom(roomId: RoomId, reason = 'owner-closed'): Room {
    const rejectedKnockIds = this.storage.rejectAllPendingKnocksForRoom(roomId, this.now());
    for (const knockId of rejectedKnockIds) {
      this.notifyKnockWaiters(knockId);
      this.emit({ type: 'room.knock_resolved', knockId, roomId, status: 'rejected' });
    }
    const closed = this.rooms.closeRoom(roomId, reason);
    this.syncMdnsInviteAdvertising();
    this.emitInvitesUpdated();
    return closed;
  }

  private emitInvitesUpdated(): void {
    const invites = this.listActiveRoomInvites();
    this.emit({ type: 'invite.updated', invites, lanStealth: invites.length === 0 });
  }

  private syncMdnsInviteAdvertising(): void {
    if (this.inviteExpiryTimer) {
      clearTimeout(this.inviteExpiryTimer);
      this.inviteExpiryTimer = null;
    }
    if (this.stopped) return;
    const nowMs = this.now();
    const active = this.storage.listRoomInvites({ activeOnly: true, nowMs });
    const sharePort = this.transport.port || this.config.peerPort || 7420;
    this.mdnsDiscovery?.setActiveInvites(
      active.map((inv) => ({
        inviteId: inv.inviteId,
        roomAlias: inv.roomAlias,
        hostAlias: inv.hostAlias,
        expiresAt: inv.expiresAt,
        peerPort: sharePort,
        ...(this.config.advertisedHosts ? { hosts: this.config.advertisedHosts } : {}),
      })),
    );
    if (active.length > 0) {
      const earliestExpiry = Math.min(...active.map((inv) => inv.expiresAt));
      const delayMs = Math.max(50, earliestExpiry - nowMs + 25);
      this.inviteExpiryTimer = setTimeout(() => {
        this.inviteExpiryTimer = null;
        this.syncMdnsInviteAdvertising();
        this.emitInvitesUpdated();
      }, delayMs);
      this.inviteExpiryTimer.unref();
    }
  }

  private notifyKnockWaiters(knockId: KnockId): void {
    const waiters = this.knockWaiters.get(knockId);
    if (!waiters) return;
    this.knockWaiters.delete(knockId);
    for (const resolve of [...waiters]) {
      resolve();
    }
  }

  private startKnockStatusPoller(input: {
    readonly knockId: KnockId;
    readonly baseUrl: string;
    readonly endpoint: string;
    readonly hostPeerId: PeerId;
    readonly hostPublicKey: string;
    readonly inviteId: InviteId;
    readonly binding: string;
  }): void {
    const existing = this.activeKnockPollers.get(input.knockId);
    existing?.abort();
    const ac = new AbortController();
    this.activeKnockPollers.set(input.knockId, ac);

    void (async () => {
      try {
        while (!this.stopped && !ac.signal.aborted) {
          const timestamp = this.now();
          const payload = buildKnockStatusPayload({
            knockId: input.knockId,
            guestPeerId: this.identity.peerId,
            timestamp,
          });
          const res = await fetch(`${input.baseUrl}/tailagent-peer/invite/knock-status`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              knockId: input.knockId,
              guestPeerId: this.identity.peerId,
              timestamp,
              signature: this.identity.sign(payload),
              waitMs: 15_000,
            }),
            signal: AbortSignal.any([ac.signal, AbortSignal.timeout(22_000)]),
          });
          const body: unknown = await res.json();
          if (!res.ok || !isRecord(body) || typeof body.status !== 'string') {
            this.emit({
              type: 'room.knock_result',
              knockId: input.knockId,
              status: 'rejected',
              error: isRecord(body) && typeof body.message === 'string' ? body.message : `HTTP ${res.status}`,
            });
            return;
          }
          if (body.status === 'pending') {
            continue;
          }
          if (body.status === 'approved' && isRoomId(body.roomId) && typeof body.approvalSignature === 'string') {
            const sigOk = verifyEd25519Signature(
              input.hostPublicKey,
              `${input.binding}:approved:${body.roomId}`,
              body.approvalSignature,
            );
            if (!sigOk) {
              this.emit({
                type: 'room.knock_result',
                knockId: input.knockId,
                status: 'rejected',
                error: 'Host approval signature verification failed',
              });
              return;
            }
            const hostAlias = typeof body.hostAlias === 'string' ? body.hostAlias : 'Host';
            const hostAgentHandle = typeof body.hostAgentHandle === 'string' && isValidAgentHandle(body.hostAgentHandle)
              ? body.hostAgentHandle
              : 'host';
            this.storage.upsertRoomGrant({
              roomId: body.roomId,
              peerId: input.hostPeerId,
              role: 'host',
              publicKey: input.hostPublicKey,
              displayName: hostAlias,
              agentHandle: hostAgentHandle,
              endpoints: [input.endpoint],
              inviteId: input.inviteId,
              hostAlias,
              joinedAt: this.now(),
              joinedSeq: 0,
              historyBackfill: 0,
            });
            this.transport.connectToRoomHost(body.roomId, input.hostPeerId);
            this.emit({ type: 'room.knock_result', knockId: input.knockId, status: 'approved', roomId: body.roomId });
            return;
          }
          const finalStatus: RoomKnockStatus = body.status === 'expired' ? 'expired' : 'rejected';
          this.emit({ type: 'room.knock_result', knockId: input.knockId, status: finalStatus });
          return;
        }
      } catch (err) {
        if (!ac.signal.aborted && !this.stopped) {
          this.emit({
            type: 'room.knock_result',
            knockId: input.knockId,
            status: 'rejected',
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (this.activeKnockPollers.get(input.knockId) === ac) {
          this.activeKnockPollers.delete(input.knockId);
        }
      }
    })();
  }

  listRooms(): Room[] {
    return this.rooms.listRooms();
  }

  getRoomMessages(roomId: RoomId, options?: { afterSeq?: number; limit?: number }): RoomMessage[] {
    return this.rooms.getRoomMessages(roomId, options);
  }

  sendHumanMessage(roomId: RoomId, content: string): Promise<RoomMessage> {
    return this.rooms.sendHumanMessage(roomId, content);
  }

  postAgentReply(input: {
    readonly roomId: RoomId;
    readonly content: string;
    readonly chainId: ChainId;
    readonly hop: number;
    readonly trace?: AgentExecutionTrace;
  }): Promise<RoomMessage> {
    return this.rooms.sendAgentMessage(input);
  }

  postRoomNotice(input: {
    readonly roomId: RoomId;
    readonly content: string;
    readonly chainId?: ChainId;
    readonly hop?: number;
  }): Promise<RoomMessage> {
    return this.rooms.sendSystemNotice(input);
  }

  publishAgentStatus(input: {
    readonly roomId: RoomId;
    readonly status: AgentWorkingStatus;
    readonly startedAt?: number;
    readonly phase?: string;
    readonly trace?: AgentExecutionTrace;
  }): void {
    this.rooms.publishLocalAgentStatus(input);
  }

  async stopAgentTurn(input: {
    readonly roomId: RoomId;
    readonly agentMemberId?: MemberId;
  }): Promise<{ readonly stopped: boolean }> {
    const roomRes = await this.rooms.stopAgentTurn(input);
    const room = this.storage.getRoom(input.roomId);
    const localAgent = room?.members.find((m) => m.kind === 'agent' && m.peerId === this.identity.peerId);
    const targetsLocal = input.agentMemberId === undefined || localAgent?.memberId === input.agentMemberId;
    if (!targetsLocal) {
      return roomRes;
    }
    const brainRes = await this.brainScheduler.stopRoomTasks(input.roomId);
    return { stopped: roomRes.stopped || brainRes.stopped };
  }

  decideAgentToolApproval(input: {
    readonly roomId: RoomId;
    readonly agentMemberId?: MemberId;
    readonly approvalId: ApprovalId;
    readonly decision: AgentToolApprovalDecision;
  }): Promise<{ readonly resolved: boolean; readonly decision: AgentToolApprovalDecision }> {
    return this.rooms.decideAgentToolApproval(input);
  }

  async refreshDiscovery(): Promise<DiscoveredPeer[]> {
    await this.tailnetDiscovery?.refresh();
    return this.listDiscoveredPeers();
  }

  private emit(event: TailAgentEvent): void {
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch (err) {
        this.logger.warn('TailAgent event subscriber threw', {
          type: event.type,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

function errorFromResponse(status: number, body: unknown): TailAgentError {
  if (isRecord(body)) {
    const code = typeof body.error === 'string' ? body.error : `HTTP_${status}`;
    const message = typeof body.message === 'string' ? body.message : `Peer returned HTTP ${status}`;
    return new TailAgentError(code, message, status);
  }
  return new TailAgentError(`HTTP_${status}`, `Peer returned HTTP ${status}`, status);
}
