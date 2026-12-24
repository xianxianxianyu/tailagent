import { randomBytes } from 'node:crypto';
import type { LocalIdentity } from './identity.ts';
import type { WsFrame } from './protocol.ts';
import { resolveMentionedAgents, type RoomRouter } from './router.ts';
import type { TailAgentStorage } from './storage.ts';
import type { PeerTransport } from './transport.ts';
import {
  noopLogger,
  parseChainId,
  parseMemberId,
  parseMessageId,
  parseRoomId,
  TailAgentError,
  type ChainId,
  type Logger,
  type MemberId,
  type MessageId,
  type PeerId,
  type Room,
  type RoomId,
  type RoomMember,
  type RoomMessage,
} from './types.ts';

function makeHumanMemberId(peerId: PeerId): MemberId {
  return parseMemberId(`mb_${peerId}:human`);
}

function makeAgentMemberId(peerId: PeerId): MemberId {
  return parseMemberId(`mb_${peerId}:agent`);
}

function makeRoomId(): RoomId {
  return parseRoomId(`rm_${randomBytes(10).toString('base64url')}`);
}

function makeMessageId(): MessageId {
  return parseMessageId(`msg_${randomBytes(12).toString('base64url')}`);
}

function makeChainId(): ChainId {
  return parseChainId(`ch_${randomBytes(10).toString('base64url')}`);
}

function pickUniqueHandle(base: string, used: Set<string>): string {
  const normalized = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'agent';
  if (!used.has(normalized)) {
    used.add(normalized);
    return normalized;
  }
  for (let i = 2; i < 100; i++) {
    const candidate = `${normalized}-${i}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `${normalized}-${randomBytes(2).toString('hex')}`;
  used.add(fallback);
  return fallback;
}

export interface RoomEventCallbacks {
  readonly onRoomUpdated: (room: Room) => void;
  readonly onRoomMessage: (message: RoomMessage) => void;
  readonly onCircuitBreaker: (roomId: RoomId, chainId: ChainId, hop: number, maxHops: number) => void;
}

export class RoomEngine {
  private readonly identity: LocalIdentity;
  private readonly storage: TailAgentStorage;
  private readonly transport: PeerTransport;
  private readonly router: RoomRouter;
  private readonly defaultMaxHops: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly callbacks: RoomEventCallbacks;
  private readonly pendingAcks = new Map<
    string,
    { resolve: (msg: RoomMessage) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  constructor(options: {
    readonly identity: LocalIdentity;
    readonly storage: TailAgentStorage;
    readonly transport: PeerTransport;
    readonly router: RoomRouter;
    readonly callbacks: RoomEventCallbacks;
    readonly defaultMaxHops?: number;
    readonly logger?: Logger;
    readonly now?: () => number;
  }) {
    this.identity = options.identity;
    this.storage = options.storage;
    this.transport = options.transport;
    this.router = options.router;
    this.callbacks = options.callbacks;
    this.defaultMaxHops = options.defaultMaxHops ?? 6;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
  }

  stop(): void {
    for (const [id, pending] of this.pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(new TailAgentError('SHUTDOWN', 'Node shutting down', 503));
      this.pendingAcks.delete(id);
    }
  }

  listRooms(): Room[] {
    return this.storage.listRooms();
  }

  getRoom(roomId: RoomId): Room | undefined {
    return this.storage.getRoom(roomId);
  }

  getRoomMessages(roomId: RoomId, options?: { afterSeq?: number; limit?: number }): RoomMessage[] {
    if (!this.storage.getRoom(roomId)) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    return this.storage.getRoomMessages(roomId, options);
  }

  createRoom(input: {
    readonly name: string;
    readonly peerIds: readonly PeerId[];
    readonly maxHops?: number;
  }): Room {
    const trimmedName = input.name.trim();
    if (!trimmedName) {
      throw new TailAgentError('INVALID_ROOM_NAME', 'Room name cannot be empty', 400);
    }
    const maxHops = input.maxHops ?? this.defaultMaxHops;
    if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > 32) {
      throw new TailAgentError('INVALID_MAX_HOPS', 'maxHops must be an integer between 1 and 32', 400);
    }

    const nowMs = this.now();
    const usedHandles = new Set<string>();
    const members: RoomMember[] = [
      {
        memberId: makeHumanMemberId(this.identity.peerId),
        peerId: this.identity.peerId,
        kind: 'human',
        handle: pickUniqueHandle(`${this.identity.agentHandle}-human`, usedHandles),
        displayName: `${this.identity.displayName} (Human)`,
        joinedAt: nowMs,
      },
      {
        memberId: makeAgentMemberId(this.identity.peerId),
        peerId: this.identity.peerId,
        kind: 'agent',
        handle: pickUniqueHandle(this.identity.agentHandle, usedHandles),
        displayName: `${this.identity.displayName} (Agent)`,
        joinedAt: nowMs,
      },
    ];

    const uniquePeerIds = [...new Set(input.peerIds)].filter((id) => id !== this.identity.peerId);
    for (const peerId of uniquePeerIds) {
      const peer = this.storage.getPeer(peerId);
      if (!peer) {
        throw new TailAgentError('PEER_NOT_MATCHED', `Peer is not matched: ${peerId}`, 404);
      }
      if (this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) {
        throw new TailAgentError('PEER_DISMATCHED', `Peer is dismatched: ${peerId}`, 403);
      }
      members.push(
        {
          memberId: makeHumanMemberId(peer.peerId),
          peerId: peer.peerId,
          kind: 'human',
          handle: pickUniqueHandle(`${peer.agentHandle}-human`, usedHandles),
          displayName: `${peer.displayName} (Human)`,
          joinedAt: nowMs,
        },
        {
          memberId: makeAgentMemberId(peer.peerId),
          peerId: peer.peerId,
          kind: 'agent',
          handle: pickUniqueHandle(peer.agentHandle, usedHandles),
          displayName: `${peer.displayName} (Agent)`,
          joinedAt: nowMs,
        },
      );
    }

    const room: Room = this.storage.upsertRoom({
      roomId: makeRoomId(),
      name: trimmedName,
      ownerPeerId: this.identity.peerId,
      maxHops,
      nextSeq: 1,
      circuitBrokenChainId: null,
      createdAt: nowMs,
      updatedAt: nowMs,
      members,
    });

    this.callbacks.onRoomUpdated(room);
    this.broadcastRoomSync(room);
    return room;
  }

  invitePeersToRoom(roomId: RoomId, peerIds: readonly PeerId[]): Room {
    const room = this.storage.getRoom(roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    if (room.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can invite peers', 403);
    }

    const existingPeerIds = new Set(room.members.map((m) => m.peerId));
    const uniqueNewPeerIds = [...new Set(peerIds)].filter(
      (id) => id !== this.identity.peerId && !existingPeerIds.has(id),
    );
    if (uniqueNewPeerIds.length === 0) {
      return room;
    }

    const nowMs = this.now();
    const usedHandles = new Set(room.members.map((m) => m.handle.toLowerCase()));
    const addedMembers: RoomMember[] = [];
    const addedAgentHandles: string[] = [];

    for (const peerId of uniqueNewPeerIds) {
      const peer = this.storage.getPeer(peerId);
      if (!peer) {
        throw new TailAgentError('PEER_NOT_MATCHED', `Peer is not matched: ${peerId}`, 404);
      }
      if (this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) {
        throw new TailAgentError('PEER_DISMATCHED', `Peer is dismatched: ${peerId}`, 403);
      }
      const humanHandle = pickUniqueHandle(`${peer.agentHandle}-human`, usedHandles);
      const agentHandle = pickUniqueHandle(peer.agentHandle, usedHandles);
      addedAgentHandles.push(`@${agentHandle}`);
      addedMembers.push(
        {
          memberId: makeHumanMemberId(peer.peerId),
          peerId: peer.peerId,
          kind: 'human',
          handle: humanHandle,
          displayName: `${peer.displayName} (Human)`,
          joinedAt: nowMs,
        },
        {
          memberId: makeAgentMemberId(peer.peerId),
          peerId: peer.peerId,
          kind: 'agent',
          handle: agentHandle,
          displayName: `${peer.displayName} (Agent)`,
          joinedAt: nowMs,
        },
      );
    }

    const savedRoom = this.storage.upsertRoom({
      ...room,
      updatedAt: nowMs,
      members: [...room.members, ...addedMembers],
    });

    const { message: notice, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId: savedRoom.roomId,
      messageId: makeMessageId(),
      senderMemberId: makeHumanMemberId(this.identity.peerId),
      senderPeerId: this.identity.peerId,
      senderKind: 'system',
      senderHandle: 'system',
      content: addedAgentHandles.length === 1
        ? `Peer ${addedAgentHandles[0]} joined the room.`
        : `Joined: ${addedAgentHandles.join(', ')}`,
      mentions: [],
      hop: 0,
      maxHops: savedRoom.maxHops,
      chainId: makeChainId(),
      createdAt: nowMs,
    });

    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(notice);
    this.broadcastRoomSync(updatedRoom);
    return updatedRoom;
  }

  async sendHumanMessage(roomId: RoomId, content: string): Promise<RoomMessage> {
    const trimmed = content.trim();
    if (!trimmed) {
      throw new TailAgentError('EMPTY_MESSAGE', 'Message content cannot be empty', 400);
    }
    return this.sendMessage({
      roomId,
      senderKind: 'human',
      content: trimmed,
    });
  }

  async sendAgentMessage(input: {
    readonly roomId: RoomId;
    readonly content: string;
    readonly chainId: ChainId;
    readonly hop: number;
  }): Promise<RoomMessage> {
    const trimmed = input.content.trim();
    if (!trimmed) {
      throw new TailAgentError('EMPTY_MESSAGE', 'Agent reply cannot be empty', 400);
    }
    return this.sendMessage({
      roomId: input.roomId,
      senderKind: 'agent',
      content: trimmed,
      chainId: input.chainId,
      hop: input.hop,
    });
  }

  postCircuitBreakerNotice(room: Room, triggerMessage: RoomMessage): void {
    if (room.ownerPeerId !== this.identity.peerId) return;
    if (room.circuitBrokenChainId === triggerMessage.chainId) return;
    const nowMs = this.now();
    const { message, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId: room.roomId,
      messageId: makeMessageId(),
      senderMemberId: makeAgentMemberId(this.identity.peerId),
      senderPeerId: this.identity.peerId,
      senderKind: 'system',
      senderHandle: 'system',
      content: `Circuit breaker tripped: A2A chain reached hop ${triggerMessage.hop}/${room.maxHops}. Automatic agent dispatch paused for human takeover.`,
      mentions: [],
      hop: triggerMessage.hop,
      maxHops: room.maxHops,
      chainId: triggerMessage.chainId,
      createdAt: nowMs,
      setCircuitBrokenChainId: triggerMessage.chainId,
    });
    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(message);
    this.callbacks.onCircuitBreaker(room.roomId, triggerMessage.chainId, triggerMessage.hop, room.maxHops);
    this.broadcastRoomMessage(updatedRoom, message);
  }

  removePeerFromHostedRooms(peerId: PeerId, reason: string): void {
    const hosted = this.storage.listHostedRooms(this.identity.peerId);
    const nowMs = this.now();
    for (const room of hosted) {
      const { removedMembers, room: afterRemove } = this.storage.removePeerFromRoom(room.roomId, peerId, nowMs);
      if (removedMembers.length === 0 || !afterRemove) continue;

      const label = removedMembers.find((m) => m.kind === 'agent')?.handle ?? peerId;
      const { message: notice, room: updatedRoom } = this.storage.appendPrimaryMessage({
        roomId: room.roomId,
        messageId: makeMessageId(),
        senderMemberId: makeHumanMemberId(this.identity.peerId),
        senderPeerId: this.identity.peerId,
        senderKind: 'system',
        senderHandle: 'system',
        content: `Peer @${label} (${peerId}) was removed (${reason}).`,
        mentions: [],
        hop: 0,
        maxHops: afterRemove.maxHops,
        chainId: makeChainId(),
        createdAt: nowMs,
      });

      this.callbacks.onRoomUpdated(updatedRoom);
      this.callbacks.onRoomMessage(notice);
      for (const targetPeerId of this.uniqueRemotePeerIds(updatedRoom)) {
        this.transport.sendFrame(targetPeerId, {
          type: 'room.member_removed',
          roomId: updatedRoom.roomId,
          peerId,
          notice,
        });
      }
    }
  }

  syncRoomsToPeer(peerId: PeerId): void {
    const hosted = this.storage.listHostedRooms(this.identity.peerId);
    for (const room of hosted) {
      if (!room.members.some((m) => m.peerId === peerId)) continue;
      const messages = this.storage.getRoomMessages(room.roomId, { afterSeq: 0, limit: 1000 });
      this.transport.sendFrame(peerId, { type: 'room.sync', room, messages });
    }
  }

  handleIncomingFrame(fromPeerId: PeerId, frame: WsFrame): void {
    switch (frame.type) {
      case 'room.sync': {
        if (frame.room.ownerPeerId !== fromPeerId) {
          this.logger.warn('Rejected room.sync from non-owner peer', { fromPeerId, roomId: frame.room.roomId });
          return;
        }
        const saved = this.storage.upsertRoom(frame.room);
        this.callbacks.onRoomUpdated(saved);
        for (const msg of frame.messages) {
          if (msg.roomId !== saved.roomId) continue;
          const { inserted, room: afterMsg } = this.storage.upsertReplicatedMessage(msg);
          if (inserted) {
            this.callbacks.onRoomMessage(msg);
            this.router.routeMessage(afterMsg, msg);
          }
        }
        return;
      }

      case 'room.message': {
        const room = this.storage.getRoom(frame.message.roomId);
        if (!room || room.ownerPeerId !== fromPeerId) return;
        const { inserted, room: updatedRoom } = this.storage.upsertReplicatedMessage(frame.message);
        if (!inserted) return;
        this.callbacks.onRoomUpdated(updatedRoom);
        this.callbacks.onRoomMessage(frame.message);
        this.router.routeMessage(updatedRoom, frame.message);
        return;
      }

      case 'room.send': {
        const room = this.storage.getRoom(frame.roomId);
        if (!room || room.ownerPeerId !== this.identity.peerId) {
          this.transport.sendFrame(fromPeerId, {
            type: 'room.ack',
            requestId: frame.requestId,
            ok: false,
            error: 'Not room owner or room not found',
          });
          return;
        }
        if (this.storage.findTombstone(fromPeerId) || !this.storage.getPeer(fromPeerId)) {
          this.transport.sendFrame(fromPeerId, {
            type: 'room.ack',
            requestId: frame.requestId,
            ok: false,
            error: 'Peer is not trusted',
          });
          return;
        }
        try {
          const msg = this.commitPrimaryMessage({
            room,
            senderPeerId: fromPeerId,
            senderKind: frame.senderKind,
            content: frame.content,
            messageId: frame.messageId,
            ...(frame.chainId ? { chainId: frame.chainId } : {}),
            ...(frame.hop !== undefined ? { hop: frame.hop } : {}),
          });
          this.transport.sendFrame(fromPeerId, {
            type: 'room.ack',
            requestId: frame.requestId,
            ok: true,
            message: msg,
          });
        } catch (err) {
          this.transport.sendFrame(fromPeerId, {
            type: 'room.ack',
            requestId: frame.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      case 'room.ack': {
        const pending = this.pendingAcks.get(frame.requestId);
        if (!pending) return;
        this.pendingAcks.delete(frame.requestId);
        clearTimeout(pending.timer);
        if (frame.ok) {
          const room = this.storage.getRoom(frame.message.roomId);
          if (room) {
            const { inserted, room: updatedRoom } = this.storage.upsertReplicatedMessage(frame.message);
            if (inserted) {
              this.callbacks.onRoomUpdated(updatedRoom);
              this.callbacks.onRoomMessage(frame.message);
              this.router.routeMessage(updatedRoom, frame.message);
            }
          }
          pending.resolve(frame.message);
        } else {
          pending.reject(new TailAgentError('ROOM_SEND_REJECTED', frame.error, 403));
        }
        return;
      }

      case 'room.member_removed': {
        const room = this.storage.getRoom(frame.roomId);
        if (!room || room.ownerPeerId !== fromPeerId) return;
        const { room: afterRemove } = this.storage.removePeerFromRoom(frame.roomId, frame.peerId, this.now());
        if (afterRemove) {
          this.callbacks.onRoomUpdated(afterRemove);
        }
        if (frame.notice) {
          const { inserted } = this.storage.upsertReplicatedMessage(frame.notice);
          if (inserted) {
            this.callbacks.onRoomMessage(frame.notice);
          }
        }
        return;
      }

      default:
        return;
    }
  }

  private async sendMessage(input: {
    readonly roomId: RoomId;
    readonly senderKind: 'human' | 'agent';
    readonly content: string;
    readonly chainId?: ChainId;
    readonly hop?: number;
  }): Promise<RoomMessage> {
    const room = this.storage.getRoom(input.roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${input.roomId}`, 404);
    }

    if (room.ownerPeerId === this.identity.peerId) {
      return this.commitPrimaryMessage({
        room,
        senderPeerId: this.identity.peerId,
        senderKind: input.senderKind,
        content: input.content,
        messageId: makeMessageId(),
        ...(input.chainId ? { chainId: input.chainId } : {}),
        ...(input.hop !== undefined ? { hop: input.hop } : {}),
      });
    }

    const requestId = `req_${randomBytes(8).toString('base64url')}`;
    const messageId = makeMessageId();
    const frame: WsFrame = {
      type: 'room.send',
      requestId,
      roomId: room.roomId,
      senderKind: input.senderKind,
      content: input.content,
      messageId,
      ...(input.chainId ? { chainId: input.chainId } : {}),
      ...(input.hop !== undefined ? { hop: input.hop } : {}),
    };

    const ackPromise = new Promise<RoomMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(requestId);
        reject(new TailAgentError('ROOM_OWNER_TIMEOUT', 'Timed out waiting for room owner acknowledgement', 504));
      }, 10_000);
      timer.unref();
      this.pendingAcks.set(requestId, { resolve, reject, timer });
    });

    const sent = this.transport.sendFrame(room.ownerPeerId, frame);
    if (!sent) {
      const pending = this.pendingAcks.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAcks.delete(requestId);
      }
      throw new TailAgentError('ROOM_OWNER_DISCONNECTED', `Room owner peer ${room.ownerPeerId} is not connected`, 503);
    }

    return ackPromise;
  }

  private commitPrimaryMessage(input: {
    readonly room: Room;
    readonly senderPeerId: PeerId;
    readonly senderKind: 'human' | 'agent';
    readonly content: string;
    readonly messageId: MessageId;
    readonly chainId?: ChainId;
    readonly hop?: number;
  }): RoomMessage {
    const sender = input.room.members.find(
      (m) => m.peerId === input.senderPeerId && m.kind === input.senderKind,
    );
    if (!sender) {
      throw new TailAgentError('NOT_ROOM_MEMBER', `Sender is not a ${input.senderKind} member of room ${input.room.roomId}`, 403);
    }

    const mentionedAgents = resolveMentionedAgents(input.room, input.content, sender.memberId);
    const chainId = input.senderKind === 'human' ? makeChainId() : (input.chainId ?? makeChainId());
    const hop = input.senderKind === 'human' ? 0 : Math.max(1, input.hop ?? 1);

    const { message, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId: input.room.roomId,
      messageId: input.messageId,
      senderMemberId: sender.memberId,
      senderPeerId: sender.peerId,
      senderKind: input.senderKind,
      senderHandle: sender.handle,
      content: input.content,
      mentions: mentionedAgents.map((m) => m.memberId),
      hop,
      maxHops: input.room.maxHops,
      chainId,
      createdAt: this.now(),
      ...(input.senderKind === 'human' ? { resetCircuitBreaker: true } : {}),
    });

    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(message);
    this.broadcastRoomMessage(updatedRoom, message);
    this.router.routeMessage(updatedRoom, message);
    return message;
  }

  private uniqueRemotePeerIds(room: Room): PeerId[] {
    const set = new Set<PeerId>();
    for (const member of room.members) {
      if (member.peerId !== this.identity.peerId) {
        set.add(member.peerId);
      }
    }
    return [...set];
  }

  private broadcastRoomSync(room: Room): void {
    const messages = this.storage.getRoomMessages(room.roomId, { afterSeq: 0, limit: 1000 });
    for (const peerId of this.uniqueRemotePeerIds(room)) {
      this.transport.sendFrame(peerId, { type: 'room.sync', room, messages });
    }
  }

  private broadcastRoomMessage(room: Room, message: RoomMessage): void {
    for (const peerId of this.uniqueRemotePeerIds(room)) {
      this.transport.sendFrame(peerId, { type: 'room.message', message });
    }
  }
}
