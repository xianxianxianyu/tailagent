import { createHash, randomBytes } from 'node:crypto';
import {
  deriveHumanDisplayNameFromLogin,
  deriveHumanHandleFromLogin,
  type LocalIdentity,
} from './identity.ts';
import type { WsFrame } from './protocol.ts';
import { resolveMentionedAgents, type RoomRouter } from './router.ts';
import type { TailAgentStorage } from './storage.ts';
import type { PeerTransport } from './transport.ts';
import {
  deriveHumanAccountKey,
  getMemberDevicePeerIds,
  getRoomPeerIds,
  isTaggedTailscaleLogin,
  memberHasDevice,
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

export function makeAccountHumanMemberId(accountKey: string): MemberId {
  if (accountKey.startsWith('peer:')) {
    return parseMemberId(`mb_${accountKey.slice(5)}:human`);
  }
  const digest = createHash('sha256').update(accountKey).digest('base64url').slice(0, 22);
  return parseMemberId(`mb_human_${digest}`);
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

function pickUniqueHumanHandle(base: string, used: Set<string>): string {
  const normalized = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28) || 'human';
  if (!used.has(normalized)) {
    used.add(normalized);
    return normalized;
  }
  const userCandidate = `${normalized.slice(0, 26)}-user`;
  if (!used.has(userCandidate)) {
    used.add(userCandidate);
    return userCandidate;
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

function cleanHumanDisplayName(raw: string, fallback: string): string {
  const cleaned = raw.replace(/\s+\((?:Human|Agent)\)$/i, '').trim();
  return cleaned || fallback;
}

function orderDevicePeerIds(deviceIds: Iterable<PeerId>, ownerPeerId: PeerId): PeerId[] {
  const unique = [...new Set(deviceIds)];
  const ownerIdx = unique.indexOf(ownerPeerId);
  if (ownerIdx > 0) {
    unique.splice(ownerIdx, 1);
    unique.unshift(ownerPeerId);
  }
  return unique;
}

function areStringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areMemberListsEqual(a: readonly RoomMember[], b: readonly RoomMember[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ma = a[i];
    const mb = b[i];
    if (!ma || !mb) return false;
    if (
      ma.memberId !== mb.memberId ||
      ma.peerId !== mb.peerId ||
      ma.kind !== mb.kind ||
      ma.handle !== mb.handle ||
      ma.displayName !== mb.displayName ||
      ma.joinedAt !== mb.joinedAt ||
      ma.accountKey !== mb.accountKey ||
      !areStringArraysEqual(ma.devicePeerIds, mb.devicePeerIds)
    ) {
      return false;
    }
  }
  return true;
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
  private readonly resolvePeerTailscaleLogin: (peerId: PeerId) => string | null;
  private readonly resolvePeerDisplayName: (peerId: PeerId) => string;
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
    readonly resolvePeerTailscaleLogin?: (peerId: PeerId) => string | null;
    readonly resolvePeerDisplayName?: (peerId: PeerId) => string;
    readonly defaultMaxHops?: number;
    readonly logger?: Logger;
    readonly now?: () => number;
  }) {
    this.identity = options.identity;
    this.storage = options.storage;
    this.transport = options.transport;
    this.router = options.router;
    this.callbacks = options.callbacks;
    this.resolvePeerTailscaleLogin = options.resolvePeerTailscaleLogin ?? (() => null);
    this.resolvePeerDisplayName = options.resolvePeerDisplayName ?? ((peerId) => peerId);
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

  normalizeRoom(room: Room, options?: { readonly persist?: boolean }): { readonly room: Room; readonly changed: boolean } {
    const agents = room.members.filter((m) => m.kind === 'agent');
    const usedHandles = new Set<string>(agents.map((a) => a.handle.toLowerCase()));

    interface HumanGroup {
      readonly accountKey: string;
      readonly login: string | null;
      readonly isModern: boolean;
      readonly modernMember: RoomMember | null;
      readonly legacyMembers: RoomMember[];
      readonly devicePeerIds: PeerId[];
      joinedAt: number;
    }

    const groups = new Map<string, HumanGroup>();
    const groupOrder: string[] = [];

    for (const member of room.members) {
      if (member.kind !== 'human') continue;

      if (member.accountKey) {
        if (member.accountKey.startsWith('ts:') && isTaggedTailscaleLogin(member.accountKey.slice(3))) {
          continue;
        }
        const devices = getMemberDevicePeerIds(member);
        const existing = groups.get(member.accountKey);
        if (existing) {
          for (const devId of devices) {
            if (!existing.devicePeerIds.includes(devId)) {
              existing.devicePeerIds.push(devId);
            }
          }
          existing.joinedAt = Math.min(existing.joinedAt, member.joinedAt);
        } else {
          const login = member.accountKey.startsWith('ts:') ? member.accountKey.slice(3) : null;
          groupOrder.push(member.accountKey);
          groups.set(member.accountKey, {
            accountKey: member.accountKey,
            login,
            isModern: true,
            modernMember: member,
            legacyMembers: [],
            devicePeerIds: [...devices],
            joinedAt: member.joinedAt,
          });
        }
        continue;
      }

      const login = this.resolvePeerTailscaleLogin(member.peerId);
      const accountKey = deriveHumanAccountKey({ peerId: member.peerId, tailscaleLogin: login });
      if (accountKey === null) {
        continue;
      }
      const devices = getMemberDevicePeerIds(member);
      const existing = groups.get(accountKey);
      if (existing) {
        existing.legacyMembers.push(member);
        for (const devId of devices) {
          if (!existing.devicePeerIds.includes(devId)) {
            existing.devicePeerIds.push(devId);
          }
        }
        existing.joinedAt = Math.min(existing.joinedAt, member.joinedAt);
      } else {
        groupOrder.push(accountKey);
        groups.set(accountKey, {
          accountKey,
          login,
          isModern: false,
          modernMember: null,
          legacyMembers: [member],
          devicePeerIds: [...devices],
          joinedAt: member.joinedAt,
        });
      }
    }

    const normalizedHumans: RoomMember[] = [];
    for (const accountKey of groupOrder) {
      const group = groups.get(accountKey);
      if (!group) continue;
      const orderedDevices = orderDevicePeerIds(group.devicePeerIds, room.ownerPeerId);
      const primaryPeerId = orderedDevices[0];
      if (!primaryPeerId) continue;

      if (group.isModern && group.modernMember) {
        const handle = pickUniqueHumanHandle(group.modernMember.handle, usedHandles);
        normalizedHumans.push({
          ...group.modernMember,
          peerId: primaryPeerId,
          handle,
          joinedAt: group.joinedAt,
          accountKey: group.accountKey,
          devicePeerIds: orderedDevices,
        });
        continue;
      }

      if (group.accountKey.startsWith('ts:') && group.login) {
        const displayName = deriveHumanDisplayNameFromLogin(group.login);
        const handle = pickUniqueHumanHandle(deriveHumanHandleFromLogin(group.login), usedHandles);
        normalizedHumans.push({
          memberId: makeAccountHumanMemberId(group.accountKey),
          peerId: primaryPeerId,
          kind: 'human',
          handle,
          displayName,
          joinedAt: group.joinedAt,
          accountKey: group.accountKey,
          devicePeerIds: orderedDevices,
        });
        continue;
      }

      const first = group.legacyMembers[0];
      if (!first) continue;
      const handle = pickUniqueHumanHandle(first.handle, usedHandles);
      const displayName = cleanHumanDisplayName(first.displayName, handle);
      normalizedHumans.push({
        memberId: first.memberId,
        peerId: primaryPeerId,
        kind: 'human',
        handle,
        displayName,
        joinedAt: group.joinedAt,
        accountKey: group.accountKey,
        devicePeerIds: orderedDevices,
      });
    }

    const nextMembers: RoomMember[] = [...normalizedHumans, ...agents];
    const changed = !areMemberListsEqual(room.members, nextMembers);
    if (!changed) {
      return { room, changed: false };
    }
    const normalizedRoom: Room = {
      ...room,
      members: nextMembers,
    };
    if (options?.persist !== false) {
      const saved = this.storage.upsertRoom(normalizedRoom);
      return { room: saved, changed: true };
    }
    return { room: normalizedRoom, changed: true };
  }

  normalizeAllRooms(): Room[] {
    const updated: Room[] = [];
    for (const rawRoom of this.storage.listRooms()) {
      const { room, changed } = this.normalizeRoom(rawRoom, { persist: true });
      if (changed) {
        updated.push(room);
      }
    }
    return updated;
  }

  updateLocalMemberProfile(input: { readonly displayName: string; readonly agentHandle: string }): void {
    const hosted = this.storage.listHostedRooms(this.identity.peerId);
    const nowMs = this.now();
    for (const rawRoom of hosted) {
      const { room } = this.normalizeRoom(rawRoom, { persist: true });
      const otherHandles = new Set<string>();
      for (const m of room.members) {
        if (m.kind === 'agent' && m.peerId === this.identity.peerId) continue;
        otherHandles.add(m.handle.toLowerCase());
      }
      const nextAgentHandle = pickUniqueHandle(input.agentHandle, otherHandles);
      const selfLanAccountKey = `peer:${this.identity.peerId}`;
      let changed = false;

      const nextMembers = room.members.map((member): RoomMember => {
        if (member.kind === 'agent' && member.peerId === this.identity.peerId) {
          if (member.displayName !== input.displayName || member.handle !== nextAgentHandle) {
            changed = true;
            return {
              ...member,
              displayName: input.displayName,
              handle: nextAgentHandle,
            };
          }
          return member;
        }
        if (member.kind === 'human' && member.accountKey === selfLanAccountKey) {
          if (member.displayName !== input.displayName) {
            changed = true;
            return {
              ...member,
              displayName: input.displayName,
            };
          }
        }
        return member;
      });

      if (!changed) continue;
      const saved = this.storage.upsertRoom({
        ...room,
        updatedAt: nowMs,
        members: nextMembers,
      });
      this.callbacks.onRoomUpdated(saved);
      this.broadcastRoomSync(saved);
    }
  }

  listRooms(): Room[] {
    return this.storage.listRooms().map((raw) => this.normalizeRoom(raw, { persist: true }).room);
  }

  getRoom(roomId: RoomId): Room | undefined {
    const raw = this.storage.getRoom(roomId);
    if (!raw) return undefined;
    return this.normalizeRoom(raw, { persist: true }).room;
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

    interface DeviceEntry {
      readonly peerId: PeerId;
      readonly displayName: string;
      readonly agentHandle: string;
      readonly tailscaleLogin: string | null;
    }

    const devices: DeviceEntry[] = [
      {
        peerId: this.identity.peerId,
        displayName: this.identity.displayName,
        agentHandle: this.identity.agentHandle,
        tailscaleLogin: this.resolvePeerTailscaleLogin(this.identity.peerId),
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
      devices.push({
        peerId: peer.peerId,
        displayName: peer.displayName,
        agentHandle: peer.agentHandle,
        tailscaleLogin: peer.tailscaleLogin ?? this.resolvePeerTailscaleLogin(peer.peerId),
      });
    }

    const nowMs = this.now();
    const usedHandles = new Set<string>();

    // Pass 1: strictly one agent member per device so every machine keeps its own @handle.
    const agentMembers: RoomMember[] = devices.map((dev) => ({
      memberId: makeAgentMemberId(dev.peerId),
      peerId: dev.peerId,
      kind: 'agent',
      handle: pickUniqueHandle(dev.agentHandle, usedHandles),
      displayName: dev.displayName,
      joinedAt: nowMs,
    }));

    // Pass 2: deduplicate humans by accountKey (skip tagged-devices entirely).
    const humansByAccount = new Map<string, RoomMember>();
    const humanOrder: string[] = [];
    for (const dev of devices) {
      const accountKey = deriveHumanAccountKey({
        peerId: dev.peerId,
        tailscaleLogin: dev.tailscaleLogin,
      });
      if (accountKey === null) {
        continue;
      }
      const existing = humansByAccount.get(accountKey);
      if (existing) {
        const nextDevices = [...new Set([...getMemberDevicePeerIds(existing), dev.peerId])];
        humansByAccount.set(accountKey, {
          ...existing,
          devicePeerIds: nextDevices,
        });
        continue;
      }
      const isTailnetAccount = accountKey.startsWith('ts:') && dev.tailscaleLogin !== null;
      const displayName = isTailnetAccount && dev.tailscaleLogin
        ? deriveHumanDisplayNameFromLogin(dev.tailscaleLogin)
        : cleanHumanDisplayName(dev.displayName, dev.agentHandle);
      const baseHandle = isTailnetAccount && dev.tailscaleLogin
        ? deriveHumanHandleFromLogin(dev.tailscaleLogin)
        : dev.agentHandle;
      const humanMember: RoomMember = {
        memberId: makeAccountHumanMemberId(accountKey),
        peerId: dev.peerId,
        kind: 'human',
        handle: pickUniqueHumanHandle(baseHandle, usedHandles),
        displayName,
        joinedAt: nowMs,
        accountKey,
        devicePeerIds: [dev.peerId],
      };
      humanOrder.push(accountKey);
      humansByAccount.set(accountKey, humanMember);
    }

    const humanMembers = humanOrder
      .map((key) => humansByAccount.get(key))
      .filter((m): m is RoomMember => m !== undefined);

    const room: Room = this.storage.upsertRoom({
      roomId: makeRoomId(),
      name: trimmedName,
      ownerPeerId: this.identity.peerId,
      maxHops,
      nextSeq: 1,
      circuitBrokenChainId: null,
      createdAt: nowMs,
      updatedAt: nowMs,
      members: [...humanMembers, ...agentMembers],
    });

    this.callbacks.onRoomUpdated(room);
    this.broadcastRoomSync(room);
    return room;
  }

  invitePeersToRoom(roomId: RoomId, peerIds: readonly PeerId[]): Room {
    const rawRoom = this.storage.getRoom(roomId);
    if (!rawRoom) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    const { room } = this.normalizeRoom(rawRoom, { persist: true });
    if (room.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can invite peers', 403);
    }

    const existingDevicePeerIds = new Set(
      room.members.filter((m) => m.kind === 'agent').map((m) => m.peerId),
    );
    const uniqueNewPeerIds = [...new Set(peerIds)].filter(
      (id) => id !== this.identity.peerId && !existingDevicePeerIds.has(id),
    );
    if (uniqueNewPeerIds.length === 0) {
      return room;
    }

    const nowMs = this.now();
    const usedHandles = new Set(room.members.map((m) => m.handle.toLowerCase()));
    const nextMembers: RoomMember[] = [...room.members];
    const addedAgentHandles: string[] = [];

    for (const peerId of uniqueNewPeerIds) {
      const peer = this.storage.getPeer(peerId);
      if (!peer) {
        throw new TailAgentError('PEER_NOT_MATCHED', `Peer is not matched: ${peerId}`, 404);
      }
      if (this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) {
        throw new TailAgentError('PEER_DISMATCHED', `Peer is dismatched: ${peerId}`, 403);
      }

      const agentHandle = pickUniqueHandle(peer.agentHandle, usedHandles);
      addedAgentHandles.push(`@${agentHandle}`);
      nextMembers.push({
        memberId: makeAgentMemberId(peer.peerId),
        peerId: peer.peerId,
        kind: 'agent',
        handle: agentHandle,
        displayName: peer.displayName,
        joinedAt: nowMs,
      });

      const login = peer.tailscaleLogin ?? this.resolvePeerTailscaleLogin(peer.peerId);
      const accountKey = deriveHumanAccountKey({
        peerId: peer.peerId,
        tailscaleLogin: login,
      });
      if (accountKey === null) {
        continue;
      }

      const existingHumanIdx = nextMembers.findIndex(
        (m) => m.kind === 'human' && m.accountKey === accountKey,
      );
      if (existingHumanIdx !== -1) {
        const existingHuman = nextMembers[existingHumanIdx]!;
        const mergedDevices = [...new Set([...getMemberDevicePeerIds(existingHuman), peer.peerId])];
        nextMembers[existingHumanIdx] = {
          ...existingHuman,
          devicePeerIds: mergedDevices,
        };
      } else {
        const isTailnetAccount = accountKey.startsWith('ts:') && login !== null;
        const displayName = isTailnetAccount && login
          ? deriveHumanDisplayNameFromLogin(login)
          : cleanHumanDisplayName(peer.displayName, peer.agentHandle);
        const baseHandle = isTailnetAccount && login
          ? deriveHumanHandleFromLogin(login)
          : peer.agentHandle;
        nextMembers.push({
          memberId: makeAccountHumanMemberId(accountKey),
          peerId: peer.peerId,
          kind: 'human',
          handle: pickUniqueHumanHandle(baseHandle, usedHandles),
          displayName,
          joinedAt: nowMs,
          accountKey,
          devicePeerIds: [peer.peerId],
        });
      }
    }

    const savedRoom = this.storage.upsertRoom({
      ...room,
      updatedAt: nowMs,
      members: nextMembers,
    });

    const { message: notice, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId: savedRoom.roomId,
      messageId: makeMessageId(),
      senderMemberId: this.findLocalSystemSenderMemberId(savedRoom),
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
      const { removedMembers, changed, room: afterRemove } = this.storage.removePeerFromRoom(room.roomId, peerId, nowMs);
      if (!changed || !afterRemove) continue;

      const label = removedMembers.find((m) => m.kind === 'agent')?.handle ?? peerId;
      const { message: notice, room: updatedRoom } = this.storage.appendPrimaryMessage({
        roomId: room.roomId,
        messageId: makeMessageId(),
        senderMemberId: this.findLocalSystemSenderMemberId(afterRemove),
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
    for (const rawRoom of hosted) {
      const { room } = this.normalizeRoom(rawRoom, { persist: true });
      if (!getRoomPeerIds(room).has(peerId)) continue;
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
        const { room: normalized } = this.normalizeRoom(frame.room, { persist: false });
        const saved = this.storage.upsertRoom(normalized);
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
        const { changed, room: afterRemove } = this.storage.removePeerFromRoom(frame.roomId, frame.peerId, this.now());
        if (changed && afterRemove) {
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

  private findLocalSystemSenderMemberId(room: Room): MemberId {
    const localHuman = room.members.find(
      (m) => m.kind === 'human' && memberHasDevice(m, this.identity.peerId),
    );
    if (localHuman) return localHuman.memberId;
    return makeAgentMemberId(this.identity.peerId);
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
    const { room } = this.normalizeRoom(input.room, { persist: true });
    const sender = input.senderKind === 'human'
      ? room.members.find((m) => m.kind === 'human' && memberHasDevice(m, input.senderPeerId))
      : room.members.find((m) => m.kind === 'agent' && m.peerId === input.senderPeerId);
    if (!sender) {
      throw new TailAgentError('NOT_ROOM_MEMBER', `Sender is not a ${input.senderKind} member of room ${room.roomId}`, 403);
    }

    const mentionedAgents = resolveMentionedAgents(room, input.content, sender.memberId);
    const chainId = input.senderKind === 'human' ? makeChainId() : (input.chainId ?? makeChainId());
    const hop = input.senderKind === 'human' ? 0 : Math.max(1, input.hop ?? 1);
    const senderDeviceName = this.resolvePeerDisplayName(input.senderPeerId);

    const { message, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId: room.roomId,
      messageId: input.messageId,
      senderMemberId: sender.memberId,
      senderPeerId: input.senderPeerId,
      senderKind: input.senderKind,
      senderHandle: sender.handle,
      content: input.content,
      mentions: mentionedAgents.map((m) => m.memberId),
      hop,
      maxHops: room.maxHops,
      chainId,
      createdAt: this.now(),
      ...(input.senderKind === 'human'
        ? {
            senderDevicePeerId: input.senderPeerId,
            senderDeviceName,
            resetCircuitBreaker: true,
          }
        : {}),
    });

    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(message);
    this.broadcastRoomMessage(updatedRoom, message);
    this.router.routeMessage(updatedRoom, message);
    return message;
  }

  private uniqueRemotePeerIds(room: Room): PeerId[] {
    const ids = getRoomPeerIds(room);
    ids.delete(this.identity.peerId);
    return [...ids];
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
