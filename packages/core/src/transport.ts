import { randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { verifyEd25519Signature, type LocalIdentity } from './identity.ts';
import {
  KNOWN_WS_FRAME_TYPES,
  LOCAL_WS_FEATURES,
  parseLanChallengeRequest,
  parseLanCompleteRequest,
  parseRoomInviteChallengeRequest,
  parseRoomInviteCompleteRequest,
  parseRoomKnockStatusRequest,
  parseTailnetMatchRequest,
  parseWsFrame,
  type WsFrame,
} from './protocol.ts';
import type { TailAgentStorage } from './storage.ts';
import {
  canonicalJson,
  formatEndpoint,
  isPeerId,
  isRecord,
  noopLogger,
  normalizeRemoteIp,
  parseChallengeId,
  TailAgentError,
  type ChallengeId,
  type Logger,
  type PeerConnectionAuth,
  type PeerId,
  type PublicNodeInfo,
  type RoomId,
  type StealthHelloInfo,
} from './types.ts';

const MAX_BODY_BYTES = 64 * 1024;
const WS_PATH = '/tailagent-peer/ws';
const WS_CLOSE_UNAUTHORIZED = 4403;
const WS_CLOSE_DISMATCHED = 4410;
const WS_CLOSE_DUPLICATE = 4000;

export interface HttpPeerHandlers {
  readonly onHello: (remoteIp: string, remotePort: number) => Promise<PublicNodeInfo | StealthHelloInfo> | PublicNodeInfo | StealthHelloInfo;
  readonly onLanChallenge: (req: ReturnType<typeof parseLanChallengeRequest> & object) => unknown;
  readonly onLanComplete: (req: ReturnType<typeof parseLanCompleteRequest> & object, remoteIp: string) => unknown;
  readonly onRoomInviteChallenge: (req: ReturnType<typeof parseRoomInviteChallengeRequest> & object) => unknown;
  readonly onRoomInviteComplete: (req: ReturnType<typeof parseRoomInviteCompleteRequest> & object, fallbackEndpoint: string) => unknown;
  readonly onRoomKnockStatus: (req: ReturnType<typeof parseRoomKnockStatusRequest> & object) => Promise<unknown>;
  readonly onTailnetMatch: (req: ReturnType<typeof parseTailnetMatchRequest> & object, remoteIp: string, remotePort: number) => Promise<unknown>;
  readonly onWsAuthenticated: (auth: PeerConnectionAuth) => void;
  readonly onWsDisconnected: (auth: PeerConnectionAuth) => void;
  readonly onWsFrame: (auth: PeerConnectionAuth, frame: WsFrame) => void;
}

interface ActiveConnection {
  readonly peerId: PeerId;
  readonly ws: WebSocket;
  readonly outbound: boolean;
  readonly features: ReadonlySet<string>;
}

interface ActiveGuestConnection {
  readonly roomId: RoomId;
  readonly peerId: PeerId;
  readonly ws: WebSocket;
  readonly outbound: boolean;
  readonly features: ReadonlySet<string>;
}

function isUnknownForwardCompatFrame(raw: unknown): boolean {
  return isRecord(raw) && typeof raw.type === 'string' && !KNOWN_WS_FRAME_TYPES.has(raw.type);
}

function guestConnKey(roomId: RoomId, peerId: PeerId): string {
  return `${roomId}:${peerId}`;
}

function authClientPayload(
  challengeId: ChallengeId,
  serverNonce: string,
  clientNonce: string,
  clientPeerId: PeerId,
  serverPeerId: PeerId,
  scope?: 'trusted' | 'room-guest',
  scopedRoomId?: RoomId,
): string {
  if (scope === 'room-guest' && scopedRoomId) {
    return canonicalJson({
      v: 1,
      purpose: 'tailagent-ws-auth-client',
      scope: 'room-guest',
      scopedRoomId,
      challengeId,
      serverNonce,
      clientNonce,
      clientPeerId,
      serverPeerId,
    });
  }
  return canonicalJson({
    v: 1,
    purpose: 'tailagent-ws-auth-client',
    challengeId,
    serverNonce,
    clientNonce,
    clientPeerId,
    serverPeerId,
  });
}

function authServerPayload(
  challengeId: ChallengeId,
  serverNonce: string,
  clientNonce: string,
  clientPeerId: PeerId,
  serverPeerId: PeerId,
  scope?: 'trusted' | 'room-guest',
  scopedRoomId?: RoomId,
): string {
  if (scope === 'room-guest' && scopedRoomId) {
    return canonicalJson({
      v: 1,
      purpose: 'tailagent-ws-auth-server',
      scope: 'room-guest',
      scopedRoomId,
      challengeId,
      serverNonce,
      clientNonce,
      clientPeerId,
      serverPeerId,
    });
  }
  return canonicalJson({
    v: 1,
    purpose: 'tailagent-ws-auth-server',
    challengeId,
    serverNonce,
    clientNonce,
    clientPeerId,
    serverPeerId,
  });
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(new TailAgentError('PAYLOAD_TOO_LARGE', 'Request body exceeds 64 KiB limit', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new TailAgentError('INVALID_JSON', 'Request body must be valid JSON', 400));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export class PeerTransport {
  private readonly identity: LocalIdentity;
  private readonly storage: TailAgentStorage;
  private readonly handlers: HttpPeerHandlers;
  private readonly peerHost: string;
  private readonly requestedPort: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly getLocalEndpoints: () => string[];

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;
  private readonly connections = new Map<PeerId, ActiveConnection>();
  private readonly connectingPeers = new Set<PeerId>();
  private readonly reconnectTimers = new Map<PeerId, NodeJS.Timeout>();
  private readonly reconnectAttempts = new Map<PeerId, number>();
  private readonly guestConnections = new Map<string, ActiveGuestConnection>();
  private readonly guestConnecting = new Set<string>();
  private readonly guestReconnectTimers = new Map<string, NodeJS.Timeout>();
  private readonly guestReconnectAttempts = new Map<string, number>();
  private readonly unauthenticatedSockets = new Set<WebSocket>();
  private stopped = false;

  constructor(options: {
    readonly identity: LocalIdentity;
    readonly storage: TailAgentStorage;
    readonly handlers: HttpPeerHandlers;
    readonly peerHost: string;
    readonly peerPort: number;
    readonly getLocalEndpoints: () => string[];
    readonly logger?: Logger;
    readonly now?: () => number;
  }) {
    this.identity = options.identity;
    this.storage = options.storage;
    this.handlers = options.handlers;
    this.peerHost = options.peerHost;
    this.requestedPort = options.peerPort;
    this.getLocalEndpoints = options.getLocalEndpoints;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
  }

  get port(): number {
    return this.boundPort;
  }

  getConnectedPeerIds(): Set<PeerId> {
    return new Set(this.connections.keys());
  }

  isConnected(peerId: PeerId): boolean {
    const conn = this.connections.get(peerId);
    return conn !== undefined && conn.ws.readyState === WebSocket.OPEN;
  }

  isRoomGuestConnected(roomId: RoomId, peerId: PeerId): boolean {
    const conn = this.guestConnections.get(guestConnKey(roomId, peerId));
    return conn !== undefined && conn.ws.readyState === WebSocket.OPEN;
  }

  peerSupportsFeature(peerId: PeerId, feature: string): boolean {
    const conn = this.connections.get(peerId);
    return conn !== undefined && conn.ws.readyState === WebSocket.OPEN && conn.features.has(feature);
  }

  roomGuestSupportsFeature(roomId: RoomId, peerId: PeerId, feature: string): boolean {
    const conn = this.guestConnections.get(guestConnKey(roomId, peerId));
    return conn !== undefined && conn.ws.readyState === WebSocket.OPEN && conn.features.has(feature);
  }

  async start(): Promise<void> {
    if (this.httpServer) return;
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://tailagent.invalid');
      if (url.pathname !== WS_PATH) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleInboundWebSocket(ws);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.peerHost, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const address = server.address();
    this.boundPort = typeof address === 'object' && address !== null ? address.port : this.requestedPort;
    this.httpServer = server;
    this.wss = wss;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.reconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.reconnectTimers.clear();
    this.reconnectAttempts.clear();
    this.connectingPeers.clear();

    for (const timer of this.guestReconnectTimers.values()) {
      clearTimeout(timer);
    }
    this.guestReconnectTimers.clear();
    this.guestReconnectAttempts.clear();
    this.guestConnecting.clear();

    for (const ws of this.unauthenticatedSockets) {
      try {
        ws.terminate();
      } catch {
        // Ignore teardown error.
      }
    }
    this.unauthenticatedSockets.clear();

    for (const conn of this.connections.values()) {
      try {
        conn.ws.close(1001, 'shutdown');
        conn.ws.terminate();
      } catch {
        // Ignore teardown error.
      }
    }
    this.connections.clear();

    for (const conn of this.guestConnections.values()) {
      try {
        conn.ws.close(1001, 'shutdown');
        conn.ws.terminate();
      } catch {
        // Ignore teardown error.
      }
    }
    this.guestConnections.clear();

    const wss = this.wss;
    this.wss = null;
    if (wss) {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }

    const server = this.httpServer;
    this.httpServer = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  connectAllMatchedPeers(): void {
    if (this.stopped) return;
    for (const peer of this.storage.listPeers()) {
      if (this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) continue;
      this.connectToPeer(peer.peerId);
    }
  }

  connectAllRoomHostGrants(): void {
    if (this.stopped) return;
    for (const grant of this.storage.listRoomGrants({ role: 'host', activeOnly: true })) {
      const room = this.storage.getRoom(grant.roomId);
      if (room && room.closedAt !== null) continue;
      this.connectToRoomHost(grant.roomId, grant.peerId);
    }
  }

  connectToRoomHost(roomId: RoomId, hostPeerId: PeerId): void {
    if (this.stopped) return;
    const key = guestConnKey(roomId, hostPeerId);
    if (this.isRoomGuestConnected(roomId, hostPeerId) || this.guestConnecting.has(key)) return;
    const grant = this.storage.getActiveRoomGrant(roomId, hostPeerId, 'host');
    if (!grant) return;
    const room = this.storage.getRoom(roomId);
    if (room && room.closedAt !== null) return;
    const endpoint = grant.endpoints[0];
    if (!endpoint) return;

    this.cancelGuestReconnect(key);
    this.guestConnecting.add(key);

    const url = `ws://${endpoint}${WS_PATH}`;
    const ws = new WebSocket(url, { handshakeTimeout: 5000 });
    this.unauthenticatedSockets.add(ws);

    let authenticated = false;
    let clientNonce = '';
    let challengeId: ChallengeId | null = null;
    let serverNonce = '';
    const remoteFeatures = new Set<string>();
    const auth: PeerConnectionAuth = { kind: 'room-guest', peerId: hostPeerId, scopedRoomId: roomId };

    const cleanup = () => {
      this.guestConnecting.delete(key);
      this.unauthenticatedSockets.delete(ws);
    };

    ws.on('message', (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        ws.close(WS_CLOSE_UNAUTHORIZED, 'invalid-json');
        return;
      }
      const frame = parseWsFrame(parsed);
      if (!frame) {
        if (authenticated && isUnknownForwardCompatFrame(parsed)) {
          this.logger.debug('Ignoring unknown WS frame from authenticated host', {
            roomId,
            hostPeerId,
            type: isRecord(parsed) ? parsed.type : undefined,
          });
          return;
        }
        ws.close(WS_CLOSE_UNAUTHORIZED, 'invalid-frame');
        return;
      }

      if (!authenticated) {
        if (frame.type === 'auth.challenge') {
          const freshGrant = this.storage.getActiveRoomGrant(roomId, hostPeerId, 'host');
          if (!freshGrant) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'grant-revoked');
            return;
          }
          if (frame.serverPeerId !== hostPeerId) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'peer-id-mismatch');
            return;
          }
          for (const f of frame.features ?? []) remoteFeatures.add(f);
          challengeId = frame.challengeId;
          serverNonce = frame.serverNonce;
          clientNonce = randomBytes(24).toString('base64url');
          const sigPayload = authClientPayload(
            challengeId,
            serverNonce,
            clientNonce,
            this.identity.peerId,
            hostPeerId,
            'room-guest',
            roomId,
          );
          const responseFrame: WsFrame = {
            type: 'auth.response',
            challengeId,
            clientPeerId: this.identity.peerId,
            clientNonce,
            signature: this.identity.sign(sigPayload),
            endpoints: this.getLocalEndpoints(),
            scope: 'room-guest',
            scopedRoomId: roomId,
            features: [...LOCAL_WS_FEATURES],
          };
          ws.send(JSON.stringify(responseFrame));
          return;
        }

        if (frame.type === 'auth.ok' && challengeId && serverNonce) {
          const freshGrant = this.storage.getActiveRoomGrant(roomId, hostPeerId, 'host');
          if (!freshGrant) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'grant-revoked');
            return;
          }
          if (frame.serverPeerId !== hostPeerId) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'peer-id-mismatch');
            return;
          }
          const verifyPayload = authServerPayload(
            challengeId,
            serverNonce,
            clientNonce,
            this.identity.peerId,
            hostPeerId,
            'room-guest',
            roomId,
          );
          if (!verifyEd25519Signature(freshGrant.publicKey, verifyPayload, frame.serverSignature)) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'bad-server-signature');
            return;
          }
          for (const f of frame.features ?? []) remoteFeatures.add(f);
          authenticated = true;
          cleanup();
          this.guestReconnectAttempts.delete(key);
          this.registerGuestConnection(roomId, hostPeerId, ws, true, remoteFeatures);
          return;
        }

        ws.close(WS_CLOSE_UNAUTHORIZED, 'unexpected-auth-frame');
        return;
      }

      if (frame.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: frame.ts } satisfies WsFrame));
        return;
      }
      if (frame.type === 'pong') return;
      this.handlers.onWsFrame(auth, frame);
    });

    ws.on('close', (code) => {
      cleanup();
      if (authenticated) {
        this.unregisterGuestConnection(roomId, hostPeerId, ws);
      }
      if (code === WS_CLOSE_UNAUTHORIZED || code === WS_CLOSE_DISMATCHED) {
        this.cancelGuestReconnect(key);
        this.guestReconnectAttempts.delete(key);
        this.storage.revokeRoomGrant(roomId, hostPeerId, 'host', this.now(), `remote-close-${code}`);
        this.handlers.onWsDisconnected(auth);
        return;
      }
      if (code === 1000) {
        this.cancelGuestReconnect(key);
        return;
      }
      if (!this.stopped) {
        this.scheduleGuestReconnect(roomId, hostPeerId);
      }
    });

    ws.on('error', (err) => {
      this.logger.debug('Outbound guest room WebSocket error', { roomId, hostPeerId, error: err.message });
    });
  }

  connectToPeer(peerId: PeerId): void {
    if (this.stopped) return;
    if (this.isConnected(peerId) || this.connectingPeers.has(peerId)) return;
    const peer = this.storage.getPeer(peerId);
    if (!peer) return;
    if (this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) return;
    const endpoint = peer.endpoints[0];
    if (!endpoint) return;

    this.cancelReconnect(peerId);
    this.connectingPeers.add(peerId);

    const url = `ws://${endpoint}${WS_PATH}`;
    const ws = new WebSocket(url, { handshakeTimeout: 5000 });
    this.unauthenticatedSockets.add(ws);

    let authenticated = false;
    let clientNonce = '';
    let challengeId: ChallengeId | null = null;
    let serverNonce = '';
    const remoteFeatures = new Set<string>();

    const cleanup = () => {
      this.connectingPeers.delete(peerId);
      this.unauthenticatedSockets.delete(ws);
    };

    ws.on('message', (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        ws.close(WS_CLOSE_UNAUTHORIZED, 'invalid-json');
        return;
      }
      const frame = parseWsFrame(parsed);
      if (!frame) {
        if (authenticated && isUnknownForwardCompatFrame(parsed)) {
          this.logger.debug('Ignoring unknown WS frame from authenticated peer', {
            peerId,
            type: isRecord(parsed) ? parsed.type : undefined,
          });
          return;
        }
        ws.close(WS_CLOSE_UNAUTHORIZED, 'invalid-frame');
        return;
      }

      if (!authenticated) {
        if (frame.type === 'auth.challenge') {
          const freshPeer = this.storage.getPeer(peerId);
          if (!freshPeer || this.storage.findTombstone(peerId, freshPeer.tailscaleNodeId)) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'dismatched');
            return;
          }
          if (frame.serverPeerId !== peerId) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'peer-id-mismatch');
            return;
          }
          for (const f of frame.features ?? []) remoteFeatures.add(f);
          challengeId = frame.challengeId;
          serverNonce = frame.serverNonce;
          clientNonce = randomBytes(24).toString('base64url');
          const sigPayload = authClientPayload(challengeId, serverNonce, clientNonce, this.identity.peerId, peerId);
          const responseFrame: WsFrame = {
            type: 'auth.response',
            challengeId,
            clientPeerId: this.identity.peerId,
            clientNonce,
            signature: this.identity.sign(sigPayload),
            endpoints: this.getLocalEndpoints(),
            features: [...LOCAL_WS_FEATURES],
          };
          ws.send(JSON.stringify(responseFrame));
          return;
        }

        if (frame.type === 'auth.ok' && challengeId && serverNonce) {
          const freshPeer = this.storage.getPeer(peerId);
          if (!freshPeer || this.storage.findTombstone(peerId, freshPeer.tailscaleNodeId)) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'dismatched');
            return;
          }
          if (frame.serverPeerId !== peerId) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'peer-id-mismatch');
            return;
          }
          const verifyPayload = authServerPayload(challengeId, serverNonce, clientNonce, this.identity.peerId, peerId);
          if (!verifyEd25519Signature(freshPeer.publicKey, verifyPayload, frame.serverSignature)) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'bad-server-signature');
            return;
          }
          for (const f of frame.features ?? []) remoteFeatures.add(f);
          authenticated = true;
          cleanup();
          this.reconnectAttempts.delete(peerId);
          this.registerAuthenticatedConnection(peerId, ws, true, remoteFeatures);
          return;
        }

        ws.close(WS_CLOSE_UNAUTHORIZED, 'unexpected-auth-frame');
        return;
      }

      if (frame.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: frame.ts } satisfies WsFrame));
        return;
      }
      if (frame.type === 'pong') return;
      this.handlers.onWsFrame({ kind: 'trusted', peerId }, frame);
    });

    ws.on('close', () => {
      cleanup();
      if (authenticated) {
        this.unregisterConnection(peerId, ws);
      }
      if (!this.stopped) {
        this.scheduleReconnect(peerId);
      }
    });

    ws.on('error', (err) => {
      this.logger.debug('Outbound peer WebSocket error', { peerId, error: err.message });
    });
  }

  sendFrame(peerId: PeerId, frame: WsFrame): boolean {
    const conn = this.connections.get(peerId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.storage.getPeer(peerId) || this.storage.findTombstone(peerId)) return false;
    conn.ws.send(JSON.stringify(frame));
    return true;
  }

  sendFrameToRoomGuest(roomId: RoomId, peerId: PeerId, frame: WsFrame): boolean {
    const conn = this.guestConnections.get(guestConnKey(roomId, peerId));
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.storage.getActiveRoomGrant(roomId, peerId, 'guest')) return false;
    conn.ws.send(JSON.stringify(frame));
    return true;
  }

  sendFrameToRoomHost(roomId: RoomId, hostPeerId: PeerId, frame: WsFrame): boolean {
    const conn = this.guestConnections.get(guestConnKey(roomId, hostPeerId));
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return false;
    if (!this.storage.getActiveRoomGrant(roomId, hostPeerId, 'host')) return false;
    conn.ws.send(JSON.stringify(frame));
    return true;
  }

  severRoomGuest(
    roomId: RoomId,
    peerId: PeerId,
    reason: string,
    finalFrame?: WsFrame,
    closeCode = WS_CLOSE_UNAUTHORIZED,
  ): void {
    const key = guestConnKey(roomId, peerId);
    this.cancelGuestReconnect(key);
    this.guestReconnectAttempts.delete(key);
    this.guestConnecting.delete(key);
    const conn = this.guestConnections.get(key);
    if (!conn) return;
    this.guestConnections.delete(key);
    try {
      if (conn.ws.readyState === WebSocket.OPEN) {
        if (finalFrame) {
          conn.ws.send(JSON.stringify(finalFrame));
        }
        conn.ws.close(closeCode, reason.slice(0, 120));
      } else {
        conn.ws.terminate();
      }
    } catch {
      try {
        conn.ws.terminate();
      } catch {
        // Ignore termination failure.
      }
    }
    this.handlers.onWsDisconnected({ kind: 'room-guest', peerId, scopedRoomId: roomId });
  }

  severPeer(peerId: PeerId, reason: string): void {
    this.cancelReconnect(peerId);
    this.reconnectAttempts.delete(peerId);
    this.connectingPeers.delete(peerId);
    const conn = this.connections.get(peerId);
    if (!conn) return;
    this.connections.delete(peerId);
    try {
      if (conn.ws.readyState === WebSocket.OPEN) {
        const notice: WsFrame = { type: 'peer.dismatched', peerId: this.identity.peerId, reason };
        conn.ws.send(JSON.stringify(notice));
        conn.ws.close(WS_CLOSE_DISMATCHED, 'dismatched');
      } else {
        conn.ws.terminate();
      }
    } catch {
      try {
        conn.ws.terminate();
      } catch {
        // Ignore termination failure.
      }
    }
    this.handlers.onWsDisconnected({ kind: 'trusted', peerId });
  }

  private handleInboundWebSocket(ws: WebSocket): void {
    this.unauthenticatedSockets.add(ws);
    const challengeId = parseChallengeId(`clg_${randomBytes(12).toString('base64url')}`);
    const serverNonce = randomBytes(24).toString('base64url');
    let authenticatedAuth: PeerConnectionAuth | null = null;

    const authTimeout = setTimeout(() => {
      if (!authenticatedAuth) {
        ws.close(WS_CLOSE_UNAUTHORIZED, 'auth-timeout');
      }
    }, 8000);
    authTimeout.unref();

    const challenge: WsFrame = {
      type: 'auth.challenge',
      challengeId,
      serverNonce,
      serverPeerId: this.identity.peerId,
      features: [...LOCAL_WS_FEATURES],
    };
    ws.send(JSON.stringify(challenge));

    ws.on('message', (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString('utf8'));
      } catch {
        ws.close(WS_CLOSE_UNAUTHORIZED, 'invalid-json');
        return;
      }
      const frame = parseWsFrame(parsed);
      if (!frame) {
        if (authenticatedAuth !== null && isUnknownForwardCompatFrame(parsed)) {
          this.logger.debug('Ignoring unknown WS frame from authenticated client', {
            peerId: authenticatedAuth.peerId,
            type: isRecord(parsed) ? parsed.type : undefined,
          });
          return;
        }
        ws.close(WS_CLOSE_UNAUTHORIZED, 'invalid-frame');
        return;
      }

      if (!authenticatedAuth) {
        if (frame.type !== 'auth.response' || frame.challengeId !== challengeId) {
          ws.close(WS_CLOSE_UNAUTHORIZED, 'expected-auth-response');
          return;
        }
        if (frame.scope === 'room-guest') {
          if (!frame.scopedRoomId) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'missing-scoped-room');
            return;
          }
          const grant = this.storage.getActiveRoomGrant(frame.scopedRoomId, frame.clientPeerId, 'guest');
          const room = this.storage.getRoom(frame.scopedRoomId);
          if (!grant || !room || room.closedAt !== null) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'guest-unauthorized');
            return;
          }
          const verifyPayload = authClientPayload(
            challengeId,
            serverNonce,
            frame.clientNonce,
            frame.clientPeerId,
            this.identity.peerId,
            'room-guest',
            frame.scopedRoomId,
          );
          if (!verifyEd25519Signature(grant.publicKey, verifyPayload, frame.signature)) {
            ws.close(WS_CLOSE_UNAUTHORIZED, 'bad-signature');
            return;
          }
          clearTimeout(authTimeout);
          authenticatedAuth = { kind: 'room-guest', peerId: frame.clientPeerId, scopedRoomId: frame.scopedRoomId };
          this.unauthenticatedSockets.delete(ws);
          const serverSigPayload = authServerPayload(
            challengeId,
            serverNonce,
            frame.clientNonce,
            frame.clientPeerId,
            this.identity.peerId,
            'room-guest',
            frame.scopedRoomId,
          );
          const okFrame: WsFrame = {
            type: 'auth.ok',
            serverPeerId: this.identity.peerId,
            serverSignature: this.identity.sign(serverSigPayload),
            features: [...LOCAL_WS_FEATURES],
          };
          ws.send(JSON.stringify(okFrame));
          this.registerGuestConnection(frame.scopedRoomId, frame.clientPeerId, ws, false, new Set(frame.features ?? []));
          return;
        }

        const peer = this.storage.getPeer(frame.clientPeerId);
        if (!peer) {
          ws.close(WS_CLOSE_UNAUTHORIZED, 'unknown-peer');
          return;
        }
        if (this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) {
          ws.close(WS_CLOSE_UNAUTHORIZED, 'tombstoned-peer');
          return;
        }
        const verifyPayload = authClientPayload(
          challengeId,
          serverNonce,
          frame.clientNonce,
          frame.clientPeerId,
          this.identity.peerId,
        );
        if (!verifyEd25519Signature(peer.publicKey, verifyPayload, frame.signature)) {
          ws.close(WS_CLOSE_UNAUTHORIZED, 'bad-signature');
          return;
        }
        clearTimeout(authTimeout);
        authenticatedAuth = { kind: 'trusted', peerId: peer.peerId };
        this.unauthenticatedSockets.delete(ws);
        this.storage.touchPeer(peer.peerId, this.now(), frame.endpoints);
        const serverSigPayload = authServerPayload(
          challengeId,
          serverNonce,
          frame.clientNonce,
          peer.peerId,
          this.identity.peerId,
        );
        const okFrame: WsFrame = {
          type: 'auth.ok',
          serverPeerId: this.identity.peerId,
          serverSignature: this.identity.sign(serverSigPayload),
          features: [...LOCAL_WS_FEATURES],
        };
        ws.send(JSON.stringify(okFrame));
        this.reconnectAttempts.delete(peer.peerId);
        this.registerAuthenticatedConnection(peer.peerId, ws, false, new Set(frame.features ?? []));
        return;
      }

      if (frame.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', ts: frame.ts } satisfies WsFrame));
        return;
      }
      if (frame.type === 'pong') return;

      // Hard transport-layer sandbox for inbound room-guest sockets.
      if (authenticatedAuth.kind === 'room-guest') {
        if (frame.type === 'task.dispatch' || frame.type === 'task.cancel') {
          ws.send(JSON.stringify({
            type: 'task.dispatch_ack',
            requestId: frame.requestId,
            dispatchId: frame.dispatchId,
            ok: false,
            code: 'FORBIDDEN',
            statusCode: 403,
            error: 'Room guests cannot dispatch or cancel host tasks',
          } satisfies WsFrame));
          ws.close(WS_CLOSE_UNAUTHORIZED, 'scope-violation');
          return;
        }
        if (frame.type === 'fleet.telemetry' || frame.type === 'fleet.telemetry_req') {
          ws.close(WS_CLOSE_UNAUTHORIZED, 'scope-violation');
          return;
        }
        if (frame.type === 'room.agent_approval_decide' || frame.type === 'room.agent_stop') {
          ws.send(JSON.stringify({
            type: 'room.control_ack',
            requestId: frame.requestId,
            ok: false,
            code: 'FORBIDDEN',
            statusCode: 403,
            error: frame.type === 'room.agent_approval_decide'
              ? 'Room guests cannot approve or deny host tool escalations'
              : 'Room guests cannot stop host agent turns',
          } satisfies WsFrame));
          ws.close(WS_CLOSE_UNAUTHORIZED, 'scope-violation');
          return;
        }
        if ((frame.type !== 'room.send' && frame.type !== 'room.agent_status') || frame.roomId !== authenticatedAuth.scopedRoomId) {
          if (frame.type === 'room.send') {
            ws.send(JSON.stringify({
              type: 'room.ack',
              requestId: frame.requestId,
              ok: false,
              error: 'Room-scoped guest access denied',
            } satisfies WsFrame));
          }
          ws.close(WS_CLOSE_UNAUTHORIZED, 'scope-violation');
          return;
        }
        const activeGrant = this.storage.getActiveRoomGrant(
          authenticatedAuth.scopedRoomId,
          authenticatedAuth.peerId,
          'guest',
        );
        const scopedRoom = this.storage.getRoom(authenticatedAuth.scopedRoomId);
        if (!activeGrant || !scopedRoom || scopedRoom.closedAt !== null) {
          if (frame.type === 'room.send') {
            ws.send(JSON.stringify({
              type: 'room.ack',
              requestId: frame.requestId,
              ok: false,
              error: 'Guest access revoked or room closed',
            } satisfies WsFrame));
          }
          ws.close(WS_CLOSE_UNAUTHORIZED, 'guest-revoked');
          return;
        }
      }

      this.handlers.onWsFrame(authenticatedAuth, frame);
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      this.unauthenticatedSockets.delete(ws);
      if (authenticatedAuth) {
        if (authenticatedAuth.kind === 'room-guest') {
          this.unregisterGuestConnection(authenticatedAuth.scopedRoomId, authenticatedAuth.peerId, ws);
        } else {
          this.unregisterConnection(authenticatedAuth.peerId, ws);
          if (!this.stopped) {
            this.scheduleReconnect(authenticatedAuth.peerId);
          }
        }
      }
    });

    ws.on('error', (err) => {
      this.logger.debug('Inbound peer WebSocket error', { error: err.message });
    });
  }

  private registerAuthenticatedConnection(
    peerId: PeerId,
    ws: WebSocket,
    outbound: boolean,
    features: ReadonlySet<string>,
  ): void {
    const existing = this.connections.get(peerId);
    if (existing && existing.ws !== ws && existing.ws.readyState === WebSocket.OPEN) {
      // Deterministic tie-breaker: keep the socket initiated by the lexicographically smaller peerId.
      const keepNew = this.identity.peerId < peerId ? outbound : !outbound;
      if (!keepNew) {
        ws.close(WS_CLOSE_DUPLICATE, 'duplicate-connection');
        return;
      }
      existing.ws.close(WS_CLOSE_DUPLICATE, 'duplicate-connection');
    }
    this.connections.set(peerId, { peerId, ws, outbound, features });
    this.cancelReconnect(peerId);
    this.storage.touchPeer(peerId, this.now());
    this.handlers.onWsAuthenticated({ kind: 'trusted', peerId });
  }

  private unregisterConnection(peerId: PeerId, ws: WebSocket): void {
    const existing = this.connections.get(peerId);
    if (existing?.ws === ws) {
      this.connections.delete(peerId);
      this.handlers.onWsDisconnected({ kind: 'trusted', peerId });
    }
  }

  private registerGuestConnection(
    roomId: RoomId,
    peerId: PeerId,
    ws: WebSocket,
    outbound: boolean,
    features: ReadonlySet<string>,
  ): void {
    const key = guestConnKey(roomId, peerId);
    const existing = this.guestConnections.get(key);
    if (existing && existing.ws !== ws && existing.ws.readyState === WebSocket.OPEN) {
      existing.ws.close(WS_CLOSE_DUPLICATE, 'duplicate-guest-connection');
    }
    this.guestConnections.set(key, { roomId, peerId, ws, outbound, features });
    this.cancelGuestReconnect(key);
    this.handlers.onWsAuthenticated({ kind: 'room-guest', peerId, scopedRoomId: roomId });
  }

  private unregisterGuestConnection(roomId: RoomId, peerId: PeerId, ws: WebSocket): void {
    const key = guestConnKey(roomId, peerId);
    const existing = this.guestConnections.get(key);
    if (existing?.ws === ws) {
      this.guestConnections.delete(key);
      this.handlers.onWsDisconnected({ kind: 'room-guest', peerId, scopedRoomId: roomId });
    }
  }

  private cancelGuestReconnect(key: string): void {
    const existing = this.guestReconnectTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.guestReconnectTimers.delete(key);
    }
  }

  private scheduleGuestReconnect(roomId: RoomId, hostPeerId: PeerId): void {
    const key = guestConnKey(roomId, hostPeerId);
    if (this.stopped || this.guestReconnectTimers.has(key) || this.isRoomGuestConnected(roomId, hostPeerId)) return;
    const grant = this.storage.getActiveRoomGrant(roomId, hostPeerId, 'host');
    if (!grant) return;
    const room = this.storage.getRoom(roomId);
    if (room && room.closedAt !== null) return;

    const attempt = this.guestReconnectAttempts.get(key) ?? 0;
    const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
    this.guestReconnectAttempts.set(key, attempt + 1);
    const timer = setTimeout(() => {
      this.guestReconnectTimers.delete(key);
      this.connectToRoomHost(roomId, hostPeerId);
    }, delayMs);
    timer.unref();
    this.guestReconnectTimers.set(key, timer);
  }

  private cancelReconnect(peerId: PeerId): void {
    const existing = this.reconnectTimers.get(peerId);
    if (existing) {
      clearTimeout(existing);
      this.reconnectTimers.delete(peerId);
    }
  }

  private scheduleReconnect(peerId: PeerId): void {
    if (this.stopped || this.reconnectTimers.has(peerId) || this.isConnected(peerId)) return;
    const peer = this.storage.getPeer(peerId);
    if (!peer || this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) return;

    const attempt = this.reconnectAttempts.get(peerId) ?? 0;
    const delayMs = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
    this.reconnectAttempts.set(peerId, attempt + 1);
    const timer = setTimeout(() => {
      this.reconnectTimers.delete(peerId);
      this.connectToPeer(peerId);
    }, delayMs);
    timer.unref();
    this.reconnectTimers.set(peerId, timer);
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://tailagent.invalid');
      const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
      const remotePort = req.socket.remotePort ?? 0;

      if (req.method === 'GET' && url.pathname === '/tailagent-peer/hello') {
        sendJson(res, 200, await this.handlers.onHello(remoteIp, remotePort));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/tailagent-peer/pair/challenge') {
        const body = await readJsonBody(req);
        const parsed = parseLanChallengeRequest(body);
        if (!parsed) {
          throw new TailAgentError('INVALID_REQUEST', 'Malformed LAN pairing challenge request', 400);
        }
        sendJson(res, 200, this.handlers.onLanChallenge(parsed));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/tailagent-peer/pair/complete') {
        const body = await readJsonBody(req);
        const parsed = parseLanCompleteRequest(body);
        if (!parsed) {
          throw new TailAgentError('INVALID_REQUEST', 'Malformed LAN pairing complete request', 400);
        }
        const fallbackEndpoint = formatEndpoint(remoteIp || '127.0.0.1', this.boundPort || 7420);
        sendJson(res, 200, this.handlers.onLanComplete(parsed, fallbackEndpoint));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/tailagent-peer/invite/challenge') {
        const body = await readJsonBody(req);
        const parsed = parseRoomInviteChallengeRequest(body);
        if (!parsed) {
          throw new TailAgentError('INVALID_REQUEST', 'Malformed room invite challenge request', 400);
        }
        sendJson(res, 200, this.handlers.onRoomInviteChallenge(parsed));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/tailagent-peer/invite/complete') {
        const body = await readJsonBody(req);
        const parsed = parseRoomInviteCompleteRequest(body);
        if (!parsed) {
          throw new TailAgentError('INVALID_REQUEST', 'Malformed room invite complete request', 400);
        }
        const fallbackEndpoint = formatEndpoint(remoteIp || '127.0.0.1', this.boundPort || 7420);
        sendJson(res, 200, this.handlers.onRoomInviteComplete(parsed, fallbackEndpoint));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/tailagent-peer/invite/knock-status') {
        const body = await readJsonBody(req);
        const parsed = parseRoomKnockStatusRequest(body);
        if (!parsed) {
          throw new TailAgentError('INVALID_REQUEST', 'Malformed knock status request', 400);
        }
        sendJson(res, 200, await this.handlers.onRoomKnockStatus(parsed));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/tailagent-peer/match/tailnet') {
        const body = await readJsonBody(req);
        const parsed = parseTailnetMatchRequest(body);
        if (!parsed) {
          throw new TailAgentError('INVALID_REQUEST', 'Malformed Tailnet match request', 400);
        }
        sendJson(res, 200, await this.handlers.onTailnetMatch(parsed, remoteIp, remotePort));
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND', message: 'Unknown peer endpoint' });
    } catch (err) {
      if (err instanceof TailAgentError) {
        sendJson(res, err.statusCode, { error: err.code, message: err.message });
        return;
      }
      this.logger.warn('Peer HTTP request failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      sendJson(res, 500, { error: 'INTERNAL_ERROR', message: 'Peer request failed' });
    }
  }
}

export function isSamePeerId(a: unknown, b: PeerId): boolean {
  return isPeerId(a) && a === b;
}
