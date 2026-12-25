import { randomBytes } from 'node:crypto';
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
  buildLanBindingMaterial,
  buildTailnetMatchPayload,
  computeLanCodeProof,
  computeLanHostProof,
  PairingManager,
} from './pairing.ts';
import { parsePublicNodeInfo } from './protocol.ts';
import { RoomEngine } from './rooms.ts';
import { RoomRouter } from './router.ts';
import { TailAgentStorage } from './storage.ts';
import { PeerTransport } from './transport.ts';
import {
  formatEndpoint,
  isPeerId,
  isChallengeId,
  isRecord,
  isTaggedTailscaleLogin,
  isValidAgentHandle,
  noopLogger,
  normalizeTailscaleLogin,
  parseEndpoint,
  TailAgentError,
  type AgentWakeHandler,
  type ChainId,
  type DiscoveredPeer,
  type Logger,
  type MatchedPeer,
  type PairingCodeRecord,
  type PeerId,
  type PendingMatchRequest,
  type PublicNodeInfo,
  type Room,
  type RoomId,
  type RoomMessage,
  type TailAgentEvent,
  type TailAgentNodeConfig,
  type TailAgentStateSnapshot,
  type TrustSource,
} from './types.ts';

export interface ExtendedTailAgentNodeConfig extends TailAgentNodeConfig {
  readonly tailscaleClient?: TailscaleClient;
}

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
  private readonly tailscaleClient: TailscaleClient;
  private readonly tailnetDiscovery: TailnetDiscovery | null;
  private readonly mdnsDiscovery: MdnsDiscovery | null;
  private readonly subscribers = new Set<(event: TailAgentEvent) => void>();
  private readonly tailnetAutoMatchSameAccount: boolean;
  private readonly pluginVersion?: string;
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
        getSelfInfo: () => this.getSelfInfo(),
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
        onWsAuthenticated: (peerId) => {
          this.emit({ type: 'peer.connection', peerId, connected: true });
          this.rooms.syncRoomsToPeer(peerId);
        },
        onWsDisconnected: (peerId) => {
          this.emit({ type: 'peer.connection', peerId, connected: false });
        },
        onWsFrame: (peerId, frame) => {
          if (frame.type === 'peer.dismatched') {
            this.handleRemoteDismatched(peerId, frame.reason);
            return;
          }
          this.rooms.handleIncomingFrame(peerId, frame);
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
    this.transport.connectAllMatchedPeers();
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
    this.router.stop();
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
    return {
      self: this.getSelfInfo(),
      tailnet: {
        available: tsStatus.available,
        backendState: tsStatus.backendState,
        ...(tsStatus.error ? { error: tsStatus.error } : {}),
        autoMatchSameAccount: this.tailnetAutoMatchSameAccount,
      },
      discovered: this.listDiscoveredPeers(),
      pendingMatches: this.listPendingMatches(),
      peers: this.listMatchedPeers(),
      tombstones: this.storage.listTombstones(),
      activeCodes: this.pairing.listActiveCodes(),
      rooms: this.rooms.listRooms(),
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
    const hello = parsePublicNodeInfo(await helloRes.json());
    if (!hello) {
      throw new TailAgentError('INVALID_PEER_RESPONSE', 'Invalid hello payload from peer', 502);
    }

    if (explicitApproval) {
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
    this.transport.severPeer(peerId, reason);
    this.rooms.removePeerFromHostedRooms(peerId, reason);
    this.emit({ type: 'peer.dismatched', peerId, remote: false });
  }

  private handleRemoteDismatched(peerId: PeerId, reason: string): void {
    this.pairing.dismatchPeer(peerId, `remote:${reason}`);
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
  }): Promise<RoomMessage> {
    return this.rooms.sendAgentMessage(input);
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
