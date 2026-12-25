import { createHash, randomBytes } from 'node:crypto';
import {
  deriveHumanDisplayNameFromLogin,
  deriveHumanHandleFromLogin,
  type LocalIdentity,
} from './identity.ts';
import type { WsFrame, WsPromotedHostPeer } from './protocol.ts';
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
  normalizeTailscaleLogin,
  parseApprovalId,
  parseChainId,
  parseMemberId,
  parseMessageId,
  parseRoomId,
  sanitizeAgentExecutionTrace,
  TailAgentError,
  type AgentControlHandler,
  type AgentExecutionTrace,
  type AgentStatusEvent,
  type AgentToolApprovalDecision,
  type AgentWakeApprovalRecord,
  type AgentWorkingStatus,
  type ApprovalId,
  type ChainId,
  type GuestAgentPolicy,
  type Logger,
  type MemberId,
  type MessageId,
  type PeerConnectionAuth,
  type PeerId,
  type Room,
  type RoomGrantRecord,
  type RoomId,
  type RoomInviteRecord,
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

function makeApprovalId(): ApprovalId {
  return parseApprovalId(`apr_${randomBytes(10).toString('base64url')}`);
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
      Boolean(ma.isGuest) !== Boolean(mb.isGuest) ||
      ma.guestInviteId !== mb.guestInviteId ||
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
  readonly onAgentStatus?: (status: AgentStatusEvent) => void;
  readonly onAgentApprovalCreated?: (approval: AgentWakeApprovalRecord) => void;
  readonly onAgentApprovalResolved?: (approvalId: ApprovalId, roomId: RoomId, status: 'approved' | 'denied') => void;
  readonly onRoomGuestRevoked?: (roomId: RoomId, peerId: PeerId, reason: string) => void;
  readonly onGuestPromotedByHost?: (roomId: RoomId, hostPeer: WsPromotedHostPeer) => void;
}

const STALE_AGENT_STATUS_MS = 60 * 60_000;

interface StoredAgentStatus {
  readonly event: AgentStatusEvent;
  readonly updatedAt: number;
}

interface PendingControlAck {
  readonly resolve: (value: { readonly status?: string }) => void;
  readonly reject: (err: TailAgentError) => void;
  readonly timer: NodeJS.Timeout;
}

function agentStatusKey(roomId: RoomId, agentMemberId: MemberId): string {
  return `${roomId}:${agentMemberId}`;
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
  private agentControlHandler: AgentControlHandler | null = null;
  private readonly pendingAcks = new Map<
    string,
    { resolve: (msg: RoomMessage) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly pendingControlAcks = new Map<string, PendingControlAck>();
  private readonly agentStatuses = new Map<string, StoredAgentStatus>();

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

  setAgentControlHandler(handler: AgentControlHandler | null): void {
    this.agentControlHandler = handler;
  }

  stop(): void {
    for (const [id, pending] of this.pendingAcks) {
      clearTimeout(pending.timer);
      pending.reject(new TailAgentError('SHUTDOWN', 'Node shutting down', 503));
      this.pendingAcks.delete(id);
    }
    for (const [id, pending] of this.pendingControlAcks) {
      clearTimeout(pending.timer);
      pending.reject(new TailAgentError('SHUTDOWN', 'Node shutting down', 503));
      this.pendingControlAcks.delete(id);
    }
    this.agentStatuses.clear();
  }

  isSameAccountPeer(peerId: PeerId): boolean {
    if (peerId === this.identity.peerId) return true;
    const peer = this.storage.getPeer(peerId);
    if (!peer || !peer.sameAccount) return false;
    if (this.storage.findTombstone(peer.peerId, peer.tailscaleNodeId)) return false;
    const remoteLogin = normalizeTailscaleLogin(peer.tailscaleLogin ?? this.resolvePeerTailscaleLogin(peerId));
    if (remoteLogin && isTaggedTailscaleLogin(remoteLogin)) return false;
    const localLogin = normalizeTailscaleLogin(this.resolvePeerTailscaleLogin(this.identity.peerId));
    if (localLogin && isTaggedTailscaleLogin(localLogin)) return false;
    if (localLogin && remoteLogin && localLogin !== remoteLogin) return false;
    return true;
  }

  listAgentStatuses(): AgentStatusEvent[] {
    const cutoff = this.now() - STALE_AGENT_STATUS_MS;
    const out: AgentStatusEvent[] = [];
    for (const [key, entry] of this.agentStatuses) {
      if (entry.updatedAt < cutoff) {
        this.agentStatuses.delete(key);
        continue;
      }
      out.push(entry.event);
    }
    return out;
  }

  publishRemoteAgentStatus(input: {
    readonly roomId: RoomId;
    readonly peerId: PeerId;
    readonly status: AgentWorkingStatus;
    readonly phase?: string;
    readonly trace?: AgentExecutionTrace;
  }): void {
    const room = this.storage.getRoom(input.roomId);
    if (!room) return;
    const agentMember = room.members.find((m) => m.kind === 'agent' && m.peerId === input.peerId);
    if (!agentMember) return;
    const event: AgentStatusEvent = {
      roomId: room.roomId,
      peerId: input.peerId,
      agentMemberId: agentMember.memberId,
      agentHandle: agentMember.handle,
      status: input.status,
      startedAt: input.trace?.startedAt ?? this.now(),
      ...(input.phase !== undefined ? { phase: input.phase } : {}),
      ...(input.trace !== undefined ? { trace: sanitizeAgentExecutionTrace(input.trace) } : {}),
    };
    this.applyAgentStatus(event);
  }

  publishLocalAgentStatus(input: {
    readonly roomId: RoomId;
    readonly status: AgentWorkingStatus;
    readonly startedAt?: number;
    readonly phase?: string;
    readonly trace?: AgentExecutionTrace;
  }): void {
    const room = this.storage.getRoom(input.roomId);
    if (!room) return;
    const agentMember = room.members.find((m) => m.kind === 'agent' && m.peerId === this.identity.peerId);
    if (!agentMember) return;
    const startedAt = input.startedAt ?? this.now();
    const trimmedPhase = input.phase?.trim().slice(0, 80);
    const trace = input.trace
      ? sanitizeAgentExecutionTrace(input.trace)
      : undefined;
    const event: AgentStatusEvent = {
      roomId: room.roomId,
      peerId: this.identity.peerId,
      agentMemberId: agentMember.memberId,
      agentHandle: agentMember.handle,
      status: input.status,
      startedAt,
      ...(trimmedPhase ? { phase: trimmedPhase } : {}),
      ...(trace !== undefined ? { trace } : {}),
    };
    this.applyAgentStatus(event);
    this.sendAgentStatusFrame(room, {
      type: 'room.agent_status',
      roomId: event.roomId,
      agentMemberId: event.agentMemberId,
      agentHandle: event.agentHandle,
      status: event.status,
      startedAt: event.startedAt,
      ...(event.phase !== undefined ? { phase: event.phase } : {}),
      ...(event.trace !== undefined ? { trace: event.trace } : {}),
    });
  }

  clearPeerAgentStatuses(peerId: PeerId, scopedRoomId?: RoomId): void {
    for (const [key, entry] of [...this.agentStatuses]) {
      if (entry.event.peerId !== peerId) continue;
      if (scopedRoomId !== undefined && entry.event.roomId !== scopedRoomId) continue;
      this.agentStatuses.delete(key);
      this.callbacks.onAgentStatus?.({
        roomId: entry.event.roomId,
        peerId: entry.event.peerId,
        agentMemberId: entry.event.agentMemberId,
        agentHandle: entry.event.agentHandle,
        status: 'idle',
        startedAt: entry.event.startedAt,
      });
    }
  }

  private clearRoomAgentStatuses(roomId: RoomId): void {
    for (const [key, entry] of [...this.agentStatuses]) {
      if (entry.event.roomId !== roomId) continue;
      this.agentStatuses.delete(key);
      this.callbacks.onAgentStatus?.({
        roomId: entry.event.roomId,
        peerId: entry.event.peerId,
        agentMemberId: entry.event.agentMemberId,
        agentHandle: entry.event.agentHandle,
        status: 'idle',
        startedAt: entry.event.startedAt,
      });
    }
  }

  private applyAgentStatus(event: AgentStatusEvent): void {
    const key = agentStatusKey(event.roomId, event.agentMemberId);
    if (event.status === 'idle') {
      if (!this.agentStatuses.has(key) && event.trace === undefined) return;
      this.agentStatuses.delete(key);
    } else {
      this.agentStatuses.set(key, { event, updatedAt: this.now() });
    }
    this.callbacks.onAgentStatus?.(event);
  }

  private clearAgentStatusForMessage(message: RoomMessage): void {
    if (message.senderKind !== 'agent') return;
    const key = agentStatusKey(message.roomId, message.senderMemberId);
    const existing = this.agentStatuses.get(key);
    if (!existing) return;
    this.agentStatuses.delete(key);
    this.callbacks.onAgentStatus?.({
      roomId: existing.event.roomId,
      peerId: existing.event.peerId,
      agentMemberId: existing.event.agentMemberId,
      agentHandle: existing.event.agentHandle,
      status: 'idle',
      startedAt: existing.event.startedAt,
    });
  }

  private projectStatusFrameForTarget(
    frame: Extract<WsFrame, { readonly type: 'room.agent_status' }>,
    supportsTrace: boolean,
    allowApprove: boolean,
  ): Extract<WsFrame, { readonly type: 'room.agent_status' }> {
    if (!supportsTrace || frame.trace === undefined) {
      const { trace: _omitted, ...withoutTrace } = frame;
      return withoutTrace;
    }
    const sanitized = allowApprove
      ? sanitizeAgentExecutionTrace(frame.trace)
      : sanitizeAgentExecutionTrace(frame.trace, { forGuest: true });
    return { ...frame, trace: sanitized };
  }

  private sendAgentStatusFrame(room: Room, frame: Extract<WsFrame, { readonly type: 'room.agent_status' }>, excludePeerId?: PeerId): void {
    if (room.ownerPeerId === this.identity.peerId) {
      for (const peerId of this.uniqueRemoteTrustedPeerIds(room)) {
        if (peerId === excludePeerId) continue;
        if (!this.transport.peerSupportsFeature(peerId, 'agent-status')) continue;
        const supportsTrace = this.transport.peerSupportsFeature(peerId, 'agent-trace');
        const allowApprove = this.isSameAccountPeer(peerId);
        this.transport.sendFrame(peerId, this.projectStatusFrameForTarget(frame, supportsTrace, allowApprove));
      }
      for (const grant of this.storage.listRoomGrants({ roomId: room.roomId, role: 'guest', activeOnly: true })) {
        if (grant.peerId === excludePeerId) continue;
        if (!this.transport.roomGuestSupportsFeature(room.roomId, grant.peerId, 'agent-status')) continue;
        const supportsTrace = this.transport.roomGuestSupportsFeature(room.roomId, grant.peerId, 'agent-trace');
        this.transport.sendFrameToRoomGuest(
          room.roomId,
          grant.peerId,
          this.projectStatusFrameForTarget(frame, supportsTrace, false),
        );
      }
      return;
    }
    if (excludePeerId === room.ownerPeerId) return;
    const isHostGrant = this.storage.getActiveRoomGrant(room.roomId, room.ownerPeerId, 'host') !== undefined;
    if (isHostGrant) {
      if (this.transport.roomGuestSupportsFeature(room.roomId, room.ownerPeerId, 'agent-status')) {
        const supportsTrace = this.transport.roomGuestSupportsFeature(room.roomId, room.ownerPeerId, 'agent-trace');
        this.transport.sendFrameToRoomHost(
          room.roomId,
          room.ownerPeerId,
          this.projectStatusFrameForTarget(frame, supportsTrace, false),
        );
      }
    } else if (this.transport.peerSupportsFeature(room.ownerPeerId, 'agent-status')) {
      const supportsTrace = this.transport.peerSupportsFeature(room.ownerPeerId, 'agent-trace');
      const allowApprove = this.isSameAccountPeer(room.ownerPeerId);
      this.transport.sendFrame(room.ownerPeerId, this.projectStatusFrameForTarget(frame, supportsTrace, allowApprove));
    }
  }

  normalizeRoom(room: Room, options?: { readonly persist?: boolean }): { readonly room: Room; readonly changed: boolean } {
    const agents = room.members.filter((m) => m.kind === 'agent');
    const guestHumans = room.members.filter((m) => m.kind === 'human' && m.isGuest);
    const usedHandles = new Set<string>([
      ...agents.map((a) => a.handle.toLowerCase()),
      ...guestHumans.map((g) => g.handle.toLowerCase()),
    ]);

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
      if (member.kind !== 'human' || member.isGuest) continue;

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

    const normalizedGuestHumans: RoomMember[] = guestHumans.map((g) => ({
      ...g,
      accountKey: `peer:${g.peerId}`,
      devicePeerIds: [g.peerId],
      isGuest: true,
    }));

    const nextMembers: RoomMember[] = [...normalizedHumans, ...normalizedGuestHumans, ...agents];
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
      guestAgentPolicy: 'approve_on_mention',
      closedAt: null,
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
    if (rawRoom.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Cannot invite peers to a closed room', 409);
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
    readonly trace?: AgentExecutionTrace;
  }): Promise<RoomMessage> {
    const trimmed = input.content.trim();
    if (!trimmed) {
      throw new TailAgentError('EMPTY_MESSAGE', 'Agent reply cannot be empty', 400);
    }
    const sanitizedTrace = input.trace
      ? sanitizeAgentExecutionTrace(input.trace, { forPersistence: true })
      : undefined;
    return this.sendMessage({
      roomId: input.roomId,
      senderKind: 'agent',
      content: trimmed,
      chainId: input.chainId,
      hop: input.hop,
      ...(sanitizedTrace !== undefined ? { trace: sanitizedTrace } : {}),
    });
  }

  async stopAgentTurn(input: {
    readonly roomId: RoomId;
    readonly agentMemberId?: MemberId;
  }): Promise<{ readonly stopped: boolean }> {
    const room = this.storage.getRoom(input.roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${input.roomId}`, 404);
    }
    if (room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed', 409);
    }

    const targetAgent = this.resolveTargetAgentMember(room, input.agentMemberId);
    if (!targetAgent) {
      return { stopped: false };
    }

    if (targetAgent.peerId === this.identity.peerId) {
      const stopRes = this.agentControlHandler
        ? await this.agentControlHandler.stopRoomTurn(room.roomId)
        : { stopped: false };
      this.router.interruptRoom(room.roomId, 'user-stop');
      return stopRes;
    }

    if (this.storage.getActiveRoomGrant(room.roomId, room.ownerPeerId, 'host') !== undefined) {
      throw new TailAgentError('FORBIDDEN', 'Room guests cannot stop host agent turns', 403);
    }
    const allowedDirect = room.ownerPeerId === this.identity.peerId || this.isSameAccountPeer(targetAgent.peerId);
    const allowedViaOwner = this.isSameAccountPeer(room.ownerPeerId);
    if (!allowedDirect && !allowedViaOwner) {
      throw new TailAgentError('FORBIDDEN', 'Only the room owner or a verified same-account Tailnet peer may stop an agent turn', 403);
    }

    const requestId = `ctl_${randomBytes(8).toString('base64url')}`;
    const frame: Extract<WsFrame, { readonly type: 'room.agent_stop' }> = {
      type: 'room.agent_stop',
      requestId,
      roomId: room.roomId,
      agentMemberId: targetAgent.memberId,
    };
    const ack = await this.sendControlFrame(room, targetAgent.peerId, requestId, frame);
    return { stopped: ack.status !== 'idle' };
  }

  async decideAgentToolApproval(input: {
    readonly roomId: RoomId;
    readonly agentMemberId?: MemberId;
    readonly approvalId: ApprovalId;
    readonly decision: AgentToolApprovalDecision;
  }): Promise<{ readonly resolved: boolean; readonly decision: AgentToolApprovalDecision }> {
    const room = this.storage.getRoom(input.roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${input.roomId}`, 404);
    }
    if (room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed', 409);
    }

    const targetAgent = this.resolveTargetAgentMember(room, input.agentMemberId);
    if (!targetAgent) {
      throw new TailAgentError('APPROVAL_NOT_FOUND', 'Target agent not found in room', 404);
    }

    if (targetAgent.peerId === this.identity.peerId) {
      if (!this.agentControlHandler) {
        throw new TailAgentError('APPROVAL_UNAVAILABLE', 'Agent control handler is not active', 503);
      }
      const res = await this.agentControlHandler.decideToolApproval({
        roomId: room.roomId,
        approvalId: input.approvalId,
        decision: input.decision,
      });
      if (!res.resolved) {
        throw new TailAgentError('APPROVAL_NOT_FOUND', 'Pending tool approval not found or already resolved', 404);
      }
      return res;
    }

    if (this.storage.getActiveRoomGrant(room.roomId, room.ownerPeerId, 'host') !== undefined) {
      throw new TailAgentError('FORBIDDEN', 'Room guests cannot approve or deny host tool escalations', 403);
    }
    const localLogin = normalizeTailscaleLogin(this.resolvePeerTailscaleLogin(this.identity.peerId));
    const directSameAccount = this.isSameAccountPeer(targetAgent.peerId);
    const sameAccountViaOwner =
      room.ownerPeerId !== this.identity.peerId &&
      this.isSameAccountPeer(room.ownerPeerId) &&
      localLogin !== null &&
      !isTaggedTailscaleLogin(localLogin) &&
      normalizeTailscaleLogin(this.resolvePeerTailscaleLogin(targetAgent.peerId)) === localLogin;
    if (!directSameAccount && !sameAccountViaOwner) {
      throw new TailAgentError(
        'FORBIDDEN',
        'Only the host node owner or a verified same-account Tailnet peer may decide tool approvals',
        403,
      );
    }

    const requestId = `ctl_${randomBytes(8).toString('base64url')}`;
    const frame: Extract<WsFrame, { readonly type: 'room.agent_approval_decide' }> = {
      type: 'room.agent_approval_decide',
      requestId,
      roomId: room.roomId,
      agentMemberId: targetAgent.memberId,
      approvalId: input.approvalId,
      decision: input.decision,
    };
    await this.sendControlFrame(room, targetAgent.peerId, requestId, frame);
    return { resolved: true, decision: input.decision };
  }

  private resolveTargetAgentMember(room: Room, agentMemberId?: MemberId): RoomMember | undefined {
    if (agentMemberId !== undefined) {
      return room.members.find((m) => m.kind === 'agent' && m.memberId === agentMemberId);
    }
    const activeInRoom = this.listAgentStatuses().filter((s) => s.roomId === room.roomId);
    if (activeInRoom.length > 0) {
      const targetId = activeInRoom[0]!.agentMemberId;
      return room.members.find((m) => m.kind === 'agent' && m.memberId === targetId);
    }
    return room.members.find((m) => m.kind === 'agent' && m.peerId === this.identity.peerId);
  }

  private sendControlFrame(
    room: Room,
    targetPeerId: PeerId,
    requestId: string,
    frame:
      | Extract<WsFrame, { readonly type: 'room.agent_stop' }>
      | Extract<WsFrame, { readonly type: 'room.agent_approval_decide' }>,
  ): Promise<{ readonly status?: string }> {
    const directReady =
      this.transport.isConnected(targetPeerId) &&
      this.transport.peerSupportsFeature(targetPeerId, 'agent-control');
    const relayPeerId = !directReady && room.ownerPeerId !== this.identity.peerId && room.ownerPeerId !== targetPeerId
      ? room.ownerPeerId
      : null;
    const destPeerId = directReady
      ? targetPeerId
      : (relayPeerId && this.transport.isConnected(relayPeerId) && this.transport.peerSupportsFeature(relayPeerId, 'agent-control')
          ? relayPeerId
          : null);
    if (!destPeerId) {
      throw new TailAgentError(
        'PEER_UNAVAILABLE',
        `Target peer ${targetPeerId} is offline or does not support v0.3.2 agent control`,
        503,
      );
    }
    const ackPromise = new Promise<{ readonly status?: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControlAcks.delete(requestId);
        reject(new TailAgentError('CONTROL_TIMEOUT', 'Timed out waiting for agent control acknowledgement', 504));
      }, 10_000);
      timer.unref();
      this.pendingControlAcks.set(requestId, { resolve, reject, timer });
    });
    const sent = this.transport.sendFrame(destPeerId, frame);
    if (!sent) {
      const pending = this.pendingControlAcks.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingControlAcks.delete(requestId);
      }
      throw new TailAgentError('PEER_UNAVAILABLE', `Target peer ${destPeerId} is not connected`, 503);
    }
    return ackPromise;
  }

  async sendSystemNotice(input: {
    readonly roomId: RoomId;
    readonly content: string;
    readonly chainId?: ChainId;
    readonly hop?: number;
  }): Promise<RoomMessage> {
    const trimmed = input.content.trim();
    if (!trimmed) {
      throw new TailAgentError('EMPTY_MESSAGE', 'System notice cannot be empty', 400);
    }
    const room = this.storage.getRoom(input.roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${input.roomId}`, 404);
    }
    if (room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed', 409);
    }
    if (room.ownerPeerId === this.identity.peerId) {
      return this.commitPrimaryMessage({
        room,
        senderPeerId: this.identity.peerId,
        senderKind: 'system',
        content: trimmed,
        messageId: makeMessageId(),
        ...(input.chainId ? { chainId: input.chainId } : {}),
        hop: input.hop ?? 0,
      });
    }
    const isHostGrant = this.storage.getActiveRoomGrant(room.roomId, room.ownerPeerId, 'host') !== undefined;
    const ownerSupportsNotice = isHostGrant
      ? this.transport.roomGuestSupportsFeature(room.roomId, room.ownerPeerId, 'room-notice')
      : this.transport.peerSupportsFeature(room.ownerPeerId, 'room-notice');
    if (ownerSupportsNotice) {
      return this.sendMessage({
        roomId: input.roomId,
        senderKind: 'system',
        content: trimmed,
        ...(input.chainId ? { chainId: input.chainId } : {}),
        hop: input.hop ?? 0,
      });
    }
    // Backwards-compatible fallback for v0.3.0 room owners that do not accept system room.send frames.
    return this.sendAgentMessage({
      roomId: input.roomId,
      content: trimmed,
      chainId: input.chainId ?? makeChainId(),
      hop: Math.max(1, input.hop ?? 1),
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

      this.clearPeerAgentStatuses(peerId, room.roomId);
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
      if (this.storage.getActiveRoomGrant(room.roomId, peerId, 'guest')) continue;
      const messages = this.storage.getRoomMessages(room.roomId, { afterSeq: 0, limit: 1000 });
      this.transport.sendFrame(peerId, { type: 'room.sync', room, messages });
    }
  }

  syncRoomToGuest(roomId: RoomId, guestPeerId: PeerId): void {
    const rawRoom = this.storage.getRoom(roomId);
    if (!rawRoom || rawRoom.ownerPeerId !== this.identity.peerId || rawRoom.closedAt !== null) return;
    const grant = this.storage.getActiveRoomGrant(roomId, guestPeerId, 'guest');
    if (!grant) return;
    const { room } = this.normalizeRoom(rawRoom, { persist: true });
    const messages = this.storage.getGuestVisibleMessages(roomId, grant.joinedSeq, grant.historyBackfill, 1000);
    this.transport.sendFrameToRoomGuest(roomId, guestPeerId, {
      type: 'room.sync',
      room: this.projectRoomForGuest(room, grant),
      messages: messages.map((m) => this.projectMessageForGuest(m, room, grant)),
    });
  }

  admitRoomGuest(input: {
    readonly roomId: RoomId;
    readonly invite: RoomInviteRecord;
    readonly guestPeerId: PeerId;
    readonly guestPublicKey: string;
    readonly guestDisplayName: string;
    readonly guestAgentHandle: string;
    readonly guestEndpoints: readonly string[];
  }): Room {
    const rawRoom = this.storage.getRoom(input.roomId);
    if (!rawRoom) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${input.roomId}`, 404);
    }
    if (rawRoom.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can admit guests', 403);
    }
    if (rawRoom.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed', 409);
    }
    const { room } = this.normalizeRoom(rawRoom, { persist: true });
    const nowMs = this.now();
    const joinedSeq = Math.max(0, room.nextSeq - 1);

    this.storage.upsertRoomGrant({
      roomId: room.roomId,
      peerId: input.guestPeerId,
      role: 'guest',
      publicKey: input.guestPublicKey,
      displayName: input.guestDisplayName,
      agentHandle: input.guestAgentHandle,
      endpoints: input.guestEndpoints,
      inviteId: input.invite.inviteId,
      hostAlias: input.invite.hostAlias,
      joinedAt: nowMs,
      joinedSeq,
      historyBackfill: input.invite.historyBackfill,
    });

    const filteredMembers = room.members.filter((m) => m.peerId !== input.guestPeerId);
    const usedHandles = new Set(filteredMembers.map((m) => m.handle.toLowerCase()));
    const guestHumanHandle = pickUniqueHumanHandle(input.guestAgentHandle, usedHandles);
    const guestAgentHandle = pickUniqueHandle(`${input.guestAgentHandle}-agent`, usedHandles);

    const nextMembers: RoomMember[] = [
      ...filteredMembers,
      {
        memberId: makeAccountHumanMemberId(`peer:${input.guestPeerId}`),
        peerId: input.guestPeerId,
        kind: 'human',
        handle: guestHumanHandle,
        displayName: input.guestDisplayName,
        joinedAt: nowMs,
        accountKey: `peer:${input.guestPeerId}`,
        devicePeerIds: [input.guestPeerId],
        isGuest: true,
        guestInviteId: input.invite.inviteId,
      },
      {
        memberId: makeAgentMemberId(input.guestPeerId),
        peerId: input.guestPeerId,
        kind: 'agent',
        handle: guestAgentHandle,
        displayName: input.guestDisplayName,
        joinedAt: nowMs,
        isGuest: true,
        guestInviteId: input.invite.inviteId,
      },
    ];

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
      content: `Guest ${input.guestDisplayName} joined the room.`,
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

  setRoomGuestAgentPolicy(roomId: RoomId, policy: GuestAgentPolicy): Room {
    const rawRoom = this.storage.getRoom(roomId);
    if (!rawRoom) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    if (rawRoom.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can change guest @agent policy', 403);
    }
    const updated = this.storage.setRoomGuestAgentPolicy(roomId, policy, this.now());
    if (!updated) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    this.callbacks.onRoomUpdated(updated);
    this.broadcastRoomSync(updated);
    return updated;
  }

  approveAgentWake(approvalId: ApprovalId): AgentWakeApprovalRecord {
    const approval = this.storage.getAgentWakeApproval(approvalId);
    if (!approval) {
      throw new TailAgentError('APPROVAL_NOT_FOUND', `Approval not found: ${approvalId}`, 404);
    }
    if (approval.status !== 'pending') {
      throw new TailAgentError('APPROVAL_ALREADY_RESOLVED', `Approval already ${approval.status}`, 409);
    }
    const room = this.storage.getRoom(approval.roomId);
    if (!room || room.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can approve guest @agent wakeups', 403);
    }
    if (room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed', 409);
    }
    const triggerMessage = this.storage.getRoomMessageById(approval.messageId);
    if (!triggerMessage) {
      throw new TailAgentError('MESSAGE_NOT_FOUND', 'Trigger message no longer exists', 404);
    }
    const resolved = this.storage.resolveAgentWakeApproval(approvalId, 'approved', this.now())!;
    this.callbacks.onAgentApprovalResolved?.(approvalId, approval.roomId, 'approved');
    this.router.triggerApprovedWake(room, triggerMessage, approval.targetAgentMemberId);
    return resolved;
  }

  denyAgentWake(approvalId: ApprovalId): AgentWakeApprovalRecord {
    const approval = this.storage.getAgentWakeApproval(approvalId);
    if (!approval) {
      throw new TailAgentError('APPROVAL_NOT_FOUND', `Approval not found: ${approvalId}`, 404);
    }
    if (approval.status !== 'pending') {
      throw new TailAgentError('APPROVAL_ALREADY_RESOLVED', `Approval already ${approval.status}`, 409);
    }
    const room = this.storage.getRoom(approval.roomId);
    if (!room || room.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can deny guest @agent wakeups', 403);
    }
    const nowMs = this.now();
    const resolved = this.storage.resolveAgentWakeApproval(approvalId, 'denied', nowMs)!;
    this.callbacks.onAgentApprovalResolved?.(approvalId, approval.roomId, 'denied');
    const { message: notice, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId: room.roomId,
      messageId: makeMessageId(),
      senderMemberId: this.findLocalSystemSenderMemberId(room),
      senderPeerId: this.identity.peerId,
      senderKind: 'system',
      senderHandle: 'system',
      content: `Host declined @${approval.targetAgentHandle} request from ${approval.guestDisplayName}.`,
      mentions: [],
      hop: 0,
      maxHops: room.maxHops,
      chainId: makeChainId(),
      createdAt: nowMs,
    });
    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(notice);
    this.broadcastRoomMessage(updatedRoom, notice);
    return resolved;
  }

  kickRoomGuest(roomId: RoomId, peerId: PeerId, reason = 'kicked'): Room {
    const rawRoom = this.storage.getRoom(roomId);
    if (!rawRoom) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    if (rawRoom.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can kick guests', 403);
    }
    const grant = this.storage.getRoomGrant(roomId, peerId, 'guest');
    const isGuestMember = rawRoom.members.some((m) => m.peerId === peerId && m.isGuest);
    if (!grant && !isGuestMember) {
      throw new TailAgentError('GUEST_NOT_FOUND', `Guest ${peerId} not found in room ${roomId}`, 404);
    }

    const nowMs = this.now();
    this.storage.revokeRoomGrant(roomId, peerId, 'guest', nowMs, reason);
    const deniedIds = this.storage.denyPendingAgentApprovalsForGuest(roomId, peerId, nowMs);
    for (const approvalId of deniedIds) {
      this.callbacks.onAgentApprovalResolved?.(approvalId, roomId, 'denied');
    }

    const { removedMembers, room: afterRemove } = this.storage.removePeerFromRoom(roomId, peerId, nowMs);
    const targetRoom = afterRemove ?? rawRoom;
    const label = grant?.displayName ?? removedMembers.find((m) => m.kind === 'human')?.displayName ?? peerId;

    const { message: notice, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId,
      messageId: makeMessageId(),
      senderMemberId: this.findLocalSystemSenderMemberId(targetRoom),
      senderPeerId: this.identity.peerId,
      senderKind: 'system',
      senderHandle: 'system',
      content: `Guest ${label} was removed from the room (${reason}).`,
      mentions: [],
      hop: 0,
      maxHops: targetRoom.maxHops,
      chainId: makeChainId(),
      createdAt: nowMs,
    });

    this.transport.severRoomGuest(
      roomId,
      peerId,
      reason,
      { type: 'room.member_removed', roomId, peerId, notice },
      4403,
    );

    this.clearPeerAgentStatuses(peerId, roomId);
    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(notice);
    this.callbacks.onRoomGuestRevoked?.(roomId, peerId, reason);

    for (const remoteId of this.uniqueRemoteTrustedPeerIds(updatedRoom)) {
      this.transport.sendFrame(remoteId, { type: 'room.member_removed', roomId, peerId, notice });
    }
    for (const otherGuest of this.storage.listRoomGrants({ roomId, role: 'guest', activeOnly: true })) {
      this.transport.sendFrameToRoomGuest(roomId, otherGuest.peerId, {
        type: 'room.member_removed',
        roomId,
        peerId,
        notice: this.projectMessageForGuest(notice, updatedRoom, otherGuest),
      });
    }
    return updatedRoom;
  }

  closeRoom(roomId: RoomId, reason = 'owner-closed'): Room {
    const rawRoom = this.storage.getRoom(roomId);
    if (!rawRoom) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    if (rawRoom.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can close this room', 403);
    }
    if (rawRoom.closedAt !== null) {
      return rawRoom;
    }

    const nowMs = this.now();
    this.storage.revokeAllInvitesForRoom(roomId, nowMs);
    const revokedGrants = this.storage.revokeAllGuestGrantsForRoom(roomId, nowMs, reason);
    const deniedApprovalIds = this.storage.denyAllPendingAgentApprovalsForRoom(roomId, nowMs);
    for (const approvalId of deniedApprovalIds) {
      this.callbacks.onAgentApprovalResolved?.(approvalId, roomId, 'denied');
    }

    for (const grant of revokedGrants) {
      this.storage.removePeerFromRoom(roomId, grant.peerId, nowMs);
      this.transport.severRoomGuest(
        roomId,
        grant.peerId,
        reason,
        { type: 'room.closed', roomId, reason },
        4403,
      );
      this.callbacks.onRoomGuestRevoked?.(roomId, grant.peerId, reason);
    }

    const closedRoom = this.storage.closeRoom(roomId, nowMs)!;
    const { message: notice, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId,
      messageId: makeMessageId(),
      senderMemberId: this.findLocalSystemSenderMemberId(closedRoom),
      senderPeerId: this.identity.peerId,
      senderKind: 'system',
      senderHandle: 'system',
      content: `Room closed by owner (${reason}). All guest credentials were revoked.`,
      mentions: [],
      hop: 0,
      maxHops: closedRoom.maxHops,
      chainId: makeChainId(),
      createdAt: nowMs,
    });

    this.router.interruptRoom(roomId);
    this.clearRoomAgentStatuses(roomId);
    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(notice);
    this.broadcastRoomSync(updatedRoom);
    return updatedRoom;
  }

  promoteGuestMembers(roomId: RoomId, peerId: PeerId, hostInfo: WsPromotedHostPeer): Room {
    const rawRoom = this.storage.getRoom(roomId);
    if (!rawRoom) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${roomId}`, 404);
    }
    if (rawRoom.ownerPeerId !== this.identity.peerId) {
      throw new TailAgentError('NOT_ROOM_OWNER', 'Only the room owner can promote guests', 403);
    }
    const nowMs = this.now();
    const guestGrant = this.storage.getRoomGrant(roomId, peerId, 'guest');
    const promoted = this.storage.promoteRoomGuestMembers(roomId, peerId, nowMs) ?? rawRoom;
    const label = guestGrant?.displayName ?? promoted.members.find((m) => m.peerId === peerId)?.displayName ?? peerId;

    this.transport.sendFrameToRoomGuest(roomId, peerId, {
      type: 'room.guest_promoted',
      roomId,
      hostPeer: hostInfo,
    });

    this.storage.revokeRoomGrant(roomId, peerId, 'guest', nowMs, 'promoted');
    // Gracefully close the scoped guest socket so the newly trusted peer reconnects over the trusted WS channel.
    const timer = setTimeout(() => {
      this.transport.severRoomGuest(roomId, peerId, 'promoted', undefined, 1000);
    }, 100);
    timer.unref();

    const { message: notice, room: updatedRoom } = this.storage.appendPrimaryMessage({
      roomId,
      messageId: makeMessageId(),
      senderMemberId: this.findLocalSystemSenderMemberId(promoted),
      senderPeerId: this.identity.peerId,
      senderKind: 'system',
      senderHandle: 'system',
      content: `Guest ${label} was promoted to a Trusted Peer.`,
      mentions: [],
      hop: 0,
      maxHops: promoted.maxHops,
      chainId: makeChainId(),
      createdAt: nowMs,
    });

    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(notice);
    this.broadcastRoomSync(updatedRoom);
    return updatedRoom;
  }

  handleIncomingFrame(auth: PeerConnectionAuth, frame: WsFrame): void {
    const fromPeerId = auth.peerId;

    if (auth.kind === 'room-guest') {
      const scopedRoomId = auth.scopedRoomId;
      // Guest -> Host: strictly permit room.send and room.agent_status targeting scopedRoomId only; reject control frames with 403.
      if (this.storage.getActiveRoomGrant(scopedRoomId, fromPeerId, 'guest')) {
        if (frame.type === 'room.agent_approval_decide' || frame.type === 'room.agent_stop') {
          this.transport.sendFrameToRoomGuest(scopedRoomId, fromPeerId, {
            type: 'room.control_ack',
            requestId: frame.requestId,
            ok: false,
            code: 'FORBIDDEN',
            statusCode: 403,
            error: frame.type === 'room.agent_approval_decide'
              ? 'Room guests cannot approve or deny host tool escalations'
              : 'Room guests cannot stop host agent turns',
          });
          return;
        }
        if (frame.type === 'room.agent_status') {
          if (frame.roomId !== scopedRoomId) return;
          const room = this.storage.getRoom(scopedRoomId);
          if (!room || room.ownerPeerId !== this.identity.peerId || room.closedAt !== null) return;
          const agentMember = room.members.find(
            (m) => m.kind === 'agent' && m.memberId === frame.agentMemberId && m.peerId === fromPeerId,
          );
          if (!agentMember) return;
          const sanitizedTrace = frame.trace
            ? sanitizeAgentExecutionTrace(frame.trace, { forGuest: true })
            : undefined;
          const statusEvent: AgentStatusEvent = {
            roomId: room.roomId,
            peerId: fromPeerId,
            agentMemberId: agentMember.memberId,
            agentHandle: agentMember.handle,
            status: frame.status,
            startedAt: frame.startedAt,
            ...(frame.phase !== undefined ? { phase: frame.phase } : {}),
            ...(sanitizedTrace !== undefined ? { trace: sanitizedTrace } : {}),
          };
          this.applyAgentStatus(statusEvent);
          this.sendAgentStatusFrame(room, {
            type: 'room.agent_status',
            roomId: statusEvent.roomId,
            agentMemberId: statusEvent.agentMemberId,
            agentHandle: statusEvent.agentHandle,
            status: statusEvent.status,
            startedAt: statusEvent.startedAt,
            ...(statusEvent.phase !== undefined ? { phase: statusEvent.phase } : {}),
            ...(statusEvent.trace !== undefined ? { trace: statusEvent.trace } : {}),
          }, fromPeerId);
          return;
        }
        if (frame.type !== 'room.send' || frame.roomId !== scopedRoomId) {
          if (frame.type === 'room.send') {
            this.transport.sendFrameToRoomGuest(scopedRoomId, fromPeerId, {
              type: 'room.ack',
              requestId: frame.requestId,
              ok: false,
              error: 'Room-scoped guest access denied',
            });
          }
          return;
        }
        const room = this.storage.getRoom(scopedRoomId);
        if (!room || room.ownerPeerId !== this.identity.peerId || room.closedAt !== null) {
          this.transport.sendFrameToRoomGuest(scopedRoomId, fromPeerId, {
            type: 'room.ack',
            requestId: frame.requestId,
            ok: false,
            error: 'Room is closed or unavailable',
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
            ...(frame.trace !== undefined ? { trace: frame.trace } : {}),
          });
          const grant = this.storage.getActiveRoomGrant(scopedRoomId, fromPeerId, 'guest');
          this.transport.sendFrameToRoomGuest(scopedRoomId, fromPeerId, {
            type: 'room.ack',
            requestId: frame.requestId,
            ok: true,
            message: grant ? this.projectMessageForGuest(msg, room, grant) : msg,
          });
        } catch (err) {
          this.transport.sendFrameToRoomGuest(scopedRoomId, fromPeerId, {
            type: 'room.ack',
            requestId: frame.requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      // Host -> Guest: strictly permit frames scoped to scopedRoomId from the granted host.
      const hostGrant = this.storage.getActiveRoomGrant(scopedRoomId, fromPeerId, 'host');
      if (!hostGrant) return;
      switch (frame.type) {
        case 'room.sync':
          if (frame.room.roomId !== scopedRoomId || frame.room.ownerPeerId !== fromPeerId) return;
          break;
        case 'room.message':
          if (frame.message.roomId !== scopedRoomId) return;
          break;
        case 'room.agent_status':
          if (frame.roomId !== scopedRoomId) return;
          break;
        case 'room.ack':
          if (frame.ok && frame.message.roomId !== scopedRoomId) return;
          break;
        case 'room.control_ack':
          break;
        case 'room.member_removed':
          if (frame.roomId !== scopedRoomId) return;
          if (frame.peerId === this.identity.peerId) {
            const nowMs = this.now();
            this.storage.revokeRoomGrant(scopedRoomId, fromPeerId, 'host', nowMs, 'kicked');
            this.storage.closeRoom(scopedRoomId, nowMs);
            const closed = this.storage.getRoom(scopedRoomId);
            if (closed) this.callbacks.onRoomUpdated(closed);
            if (frame.notice) {
              const { inserted } = this.storage.upsertReplicatedMessage(frame.notice);
              if (inserted) this.callbacks.onRoomMessage(frame.notice);
            }
            this.callbacks.onRoomGuestRevoked?.(scopedRoomId, this.identity.peerId, 'kicked');
            this.transport.severRoomGuest(scopedRoomId, fromPeerId, 'kicked', undefined, 4403);
            return;
          }
          break;
        case 'room.closed':
          if (frame.roomId !== scopedRoomId) return;
          {
            const nowMs = this.now();
            this.storage.revokeRoomGrant(scopedRoomId, fromPeerId, 'host', nowMs, frame.reason);
            const closed = this.storage.closeRoom(scopedRoomId, nowMs);
            if (closed) this.callbacks.onRoomUpdated(closed);
            this.callbacks.onRoomGuestRevoked?.(scopedRoomId, this.identity.peerId, frame.reason);
            this.transport.severRoomGuest(scopedRoomId, fromPeerId, frame.reason, undefined, 4403);
          }
          return;
        case 'room.guest_promoted':
          if (frame.roomId !== scopedRoomId) return;
          if (frame.hostPeer.peerId !== fromPeerId || frame.hostPeer.publicKey !== hostGrant.publicKey) {
            return;
          }
          this.storage.revokeRoomGrant(scopedRoomId, fromPeerId, 'host', this.now(), 'promoted');
          this.callbacks.onGuestPromotedByHost?.(scopedRoomId, frame.hostPeer);
          return;
        default:
          return;
      }
    }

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
        this.clearAgentStatusForMessage(frame.message);
        this.callbacks.onRoomUpdated(updatedRoom);
        this.callbacks.onRoomMessage(frame.message);
        this.router.routeMessage(updatedRoom, frame.message);
        return;
      }

      case 'room.agent_status': {
        const room = this.storage.getRoom(frame.roomId);
        if (!room || room.closedAt !== null) return;
        if (room.ownerPeerId === this.identity.peerId) {
          // Verify sender owns the agent member so no peer can spoof another peer's status.
          const agentMember = room.members.find(
            (m) => m.kind === 'agent' && m.memberId === frame.agentMemberId && m.peerId === fromPeerId,
          );
          if (!agentMember) return;
          const allowApprove = this.isSameAccountPeer(fromPeerId);
          const sanitizedTrace = frame.trace
            ? sanitizeAgentExecutionTrace(frame.trace, allowApprove ? undefined : { forGuest: true })
            : undefined;
          const statusEvent: AgentStatusEvent = {
            roomId: room.roomId,
            peerId: fromPeerId,
            agentMemberId: agentMember.memberId,
            agentHandle: agentMember.handle,
            status: frame.status,
            startedAt: frame.startedAt,
            ...(frame.phase !== undefined ? { phase: frame.phase } : {}),
            ...(sanitizedTrace !== undefined ? { trace: sanitizedTrace } : {}),
          };
          this.applyAgentStatus(statusEvent);
          this.sendAgentStatusFrame(room, {
            type: 'room.agent_status',
            roomId: statusEvent.roomId,
            agentMemberId: statusEvent.agentMemberId,
            agentHandle: statusEvent.agentHandle,
            status: statusEvent.status,
            startedAt: statusEvent.startedAt,
            ...(statusEvent.phase !== undefined ? { phase: statusEvent.phase } : {}),
            ...(statusEvent.trace !== undefined ? { trace: statusEvent.trace } : {}),
          }, fromPeerId);
          return;
        }
        if (room.ownerPeerId !== fromPeerId) return;
        const agentMember = room.members.find(
          (m) => m.kind === 'agent' && m.memberId === frame.agentMemberId,
        );
        if (!agentMember) return;
        const allowApprove =
          auth.kind === 'trusted' && this.isSameAccountPeer(agentMember.peerId);
        const sanitizedTrace = frame.trace
          ? sanitizeAgentExecutionTrace(frame.trace, allowApprove ? undefined : { forGuest: true })
          : undefined;
        this.applyAgentStatus({
          roomId: room.roomId,
          peerId: agentMember.peerId,
          agentMemberId: agentMember.memberId,
          agentHandle: agentMember.handle,
          status: frame.status,
          startedAt: frame.startedAt,
          ...(frame.phase !== undefined ? { phase: frame.phase } : {}),
          ...(sanitizedTrace !== undefined ? { trace: sanitizedTrace } : {}),
        });
        return;
      }

      case 'room.agent_approval_decide': {
        const reject = (code: string, statusCode: number, error: string) => {
          this.transport.sendFrame(fromPeerId, {
            type: 'room.control_ack',
            requestId: frame.requestId,
            ok: false,
            code,
            statusCode,
            error,
          });
        };
        const room = this.storage.getRoom(frame.roomId);
        if (!room || room.closedAt !== null) {
          reject('ROOM_NOT_FOUND', 404, 'Room not found or closed');
          return;
        }
        if (
          this.storage.findTombstone(fromPeerId) ||
          !this.storage.getPeer(fromPeerId) ||
          !getRoomPeerIds(room).has(fromPeerId)
        ) {
          reject('FORBIDDEN', 403, 'Peer is not a trusted member of this room');
          return;
        }
        // Non-negotiable security invariant: strictly same-account Tailnet peer only!
        if (!this.isSameAccountPeer(fromPeerId)) {
          reject(
            'FORBIDDEN',
            403,
            'Only the host node owner or a verified same-account Tailnet peer may decide tool approvals',
          );
          return;
        }
        const targetAgent = room.members.find(
          (m) => m.kind === 'agent' && m.memberId === frame.agentMemberId,
        );
        if (!targetAgent) {
          reject('APPROVAL_NOT_FOUND', 404, 'Target agent not found in room');
          return;
        }
        if (targetAgent.peerId === this.identity.peerId) {
          if (!this.agentControlHandler) {
            reject('APPROVAL_UNAVAILABLE', 503, 'Agent control handler is not active');
            return;
          }
          void this.agentControlHandler
            .decideToolApproval({
              roomId: room.roomId,
              approvalId: frame.approvalId,
              decision: frame.decision,
            })
            .then((res) => {
              if (!res.resolved) {
                reject('APPROVAL_NOT_FOUND', 404, 'Pending tool approval not found or already resolved');
                return;
              }
              this.transport.sendFrame(fromPeerId, {
                type: 'room.control_ack',
                requestId: frame.requestId,
                ok: true,
                status: res.decision,
              });
            })
            .catch((err) => {
              reject('INTERNAL_ERROR', 500, err instanceof Error ? err.message : String(err));
            });
          return;
        }
        if (room.ownerPeerId === this.identity.peerId) {
          if (!this.isSameAccountPeer(targetAgent.peerId)) {
            reject('FORBIDDEN', 403, 'Cannot relay tool approval across different accounts');
            return;
          }
          const relayRequestId = `ctl_${randomBytes(8).toString('base64url')}`;
          void this.sendControlFrame(room, targetAgent.peerId, relayRequestId, {
            type: 'room.agent_approval_decide',
            requestId: relayRequestId,
            roomId: room.roomId,
            agentMemberId: targetAgent.memberId,
            approvalId: frame.approvalId,
            decision: frame.decision,
          })
            .then((ack) => {
              this.transport.sendFrame(fromPeerId, {
                type: 'room.control_ack',
                requestId: frame.requestId,
                ok: true,
                ...(ack.status !== undefined ? { status: ack.status } : {}),
              });
            })
            .catch((err) => {
              if (err instanceof TailAgentError) {
                reject(err.code, err.statusCode, err.message);
                return;
              }
              reject('INTERNAL_ERROR', 500, err instanceof Error ? err.message : String(err));
            });
          return;
        }
        reject('FORBIDDEN', 403, 'Agent does not reside on this host');
        return;
      }

      case 'room.agent_stop': {
        const reject = (code: string, statusCode: number, error: string) => {
          this.transport.sendFrame(fromPeerId, {
            type: 'room.control_ack',
            requestId: frame.requestId,
            ok: false,
            code,
            statusCode,
            error,
          });
        };
        const room = this.storage.getRoom(frame.roomId);
        if (!room || room.closedAt !== null) {
          reject('ROOM_NOT_FOUND', 404, 'Room not found or closed');
          return;
        }
        if (
          this.storage.findTombstone(fromPeerId) ||
          !this.storage.getPeer(fromPeerId) ||
          !getRoomPeerIds(room).has(fromPeerId)
        ) {
          reject('FORBIDDEN', 403, 'Peer is not a trusted member of this room');
          return;
        }
        const authorized = fromPeerId === room.ownerPeerId || this.isSameAccountPeer(fromPeerId);
        if (!authorized) {
          reject('FORBIDDEN', 403, 'Only the room owner or a verified same-account Tailnet peer may stop an agent turn');
          return;
        }
        const targetAgent = this.resolveTargetAgentMember(room, frame.agentMemberId);
        if (!targetAgent) {
          this.transport.sendFrame(fromPeerId, {
            type: 'room.control_ack',
            requestId: frame.requestId,
            ok: true,
            status: 'idle',
          });
          return;
        }
        if (targetAgent.peerId === this.identity.peerId) {
          void (async () => {
            try {
              const res = this.agentControlHandler
                ? await this.agentControlHandler.stopRoomTurn(room.roomId)
                : { stopped: false };
              this.router.interruptRoom(room.roomId, 'user-stop');
              this.transport.sendFrame(fromPeerId, {
                type: 'room.control_ack',
                requestId: frame.requestId,
                ok: true,
                status: res.stopped ? 'stopped' : 'idle',
              });
            } catch (err) {
              reject('INTERNAL_ERROR', 500, err instanceof Error ? err.message : String(err));
            }
          })();
          return;
        }
        if (room.ownerPeerId === this.identity.peerId) {
          const relayRequestId = `ctl_${randomBytes(8).toString('base64url')}`;
          void this.sendControlFrame(room, targetAgent.peerId, relayRequestId, {
            type: 'room.agent_stop',
            requestId: relayRequestId,
            roomId: room.roomId,
            agentMemberId: targetAgent.memberId,
          })
            .then((ack) => {
              this.transport.sendFrame(fromPeerId, {
                type: 'room.control_ack',
                requestId: frame.requestId,
                ok: true,
                ...(ack.status !== undefined ? { status: ack.status } : {}),
              });
            })
            .catch((err) => {
              if (err instanceof TailAgentError) {
                reject(err.code, err.statusCode, err.message);
                return;
              }
              reject('INTERNAL_ERROR', 500, err instanceof Error ? err.message : String(err));
            });
          return;
        }
        reject('FORBIDDEN', 403, 'Agent does not reside on this host');
        return;
      }

      case 'room.control_ack': {
        const pending = this.pendingControlAcks.get(frame.requestId);
        if (!pending) return;
        this.pendingControlAcks.delete(frame.requestId);
        clearTimeout(pending.timer);
        if (frame.ok) {
          pending.resolve({ ...(frame.status !== undefined ? { status: frame.status } : {}) });
        } else {
          pending.reject(new TailAgentError(frame.code, frame.error, frame.statusCode));
        }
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
            ...(frame.trace !== undefined ? { trace: frame.trace } : {}),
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
              this.clearAgentStatusForMessage(frame.message);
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
    readonly senderKind: 'human' | 'agent' | 'system';
    readonly content: string;
    readonly chainId?: ChainId;
    readonly hop?: number;
    readonly trace?: AgentExecutionTrace;
  }): Promise<RoomMessage> {
    const room = this.storage.getRoom(input.roomId);
    if (!room) {
      throw new TailAgentError('ROOM_NOT_FOUND', `Room not found: ${input.roomId}`, 404);
    }
    if (room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed', 409);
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
        ...(input.trace !== undefined ? { trace: input.trace } : {}),
      });
    }

    const requestId = `req_${randomBytes(8).toString('base64url')}`;
    const messageId = makeMessageId();
    const isHostGrant = this.storage.getActiveRoomGrant(room.roomId, room.ownerPeerId, 'host') !== undefined;
    const ownerSupportsTrace = isHostGrant
      ? this.transport.roomGuestSupportsFeature(room.roomId, room.ownerPeerId, 'agent-trace')
      : this.transport.peerSupportsFeature(room.ownerPeerId, 'agent-trace');
    const frame: WsFrame = {
      type: 'room.send',
      requestId,
      roomId: room.roomId,
      senderKind: input.senderKind,
      content: input.content,
      messageId,
      ...(input.chainId ? { chainId: input.chainId } : {}),
      ...(input.hop !== undefined ? { hop: input.hop } : {}),
      ...(ownerSupportsTrace && input.trace !== undefined ? { trace: input.trace } : {}),
    };

    const ackPromise = new Promise<RoomMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(requestId);
        reject(new TailAgentError('ROOM_OWNER_TIMEOUT', 'Timed out waiting for room owner acknowledgement', 504));
      }, 10_000);
      timer.unref();
      this.pendingAcks.set(requestId, { resolve, reject, timer });
    });

    const sent = isHostGrant
      ? this.transport.sendFrameToRoomHost(room.roomId, room.ownerPeerId, frame)
      : this.transport.sendFrame(room.ownerPeerId, frame);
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

  private isPeerRoomGuest(room: Room, peerId: PeerId): boolean {
    if (this.storage.getActiveRoomGrant(room.roomId, peerId, 'guest')) return true;
    return room.members.some((m) => m.peerId === peerId && m.isGuest === true);
  }

  private projectRoomForGuest(room: Room, grant: RoomGrantRecord): Room {
    const members: RoomMember[] = room.members.map((m) => {
      const { accountKey: _strippedAccountKey, ...rest } = m;
      if (m.kind === 'human' && !m.isGuest && m.peerId === room.ownerPeerId && grant.hostAlias) {
        return { ...rest, displayName: grant.hostAlias };
      }
      if (m.isGuest && m.peerId === grant.peerId) {
        return m;
      }
      return rest;
    });
    return { ...room, members };
  }

  private projectMessageForGuest(message: RoomMessage, room: Room, grant: RoomGrantRecord): RoomMessage {
    if (grant.hostAlias && message.senderPeerId === room.ownerPeerId && message.senderKind !== 'system') {
      return { ...message, senderDeviceName: grant.hostAlias };
    }
    return message;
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
    readonly senderKind: 'human' | 'agent' | 'system';
    readonly content: string;
    readonly messageId: MessageId;
    readonly chainId?: ChainId;
    readonly hop?: number;
    readonly trace?: AgentExecutionTrace;
  }): RoomMessage {
    const { room } = this.normalizeRoom(input.room, { persist: true });
    if (room.closedAt !== null) {
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed', 409);
    }
    if (input.senderKind === 'system') {
      const hasMember = room.members.some((m) => memberHasDevice(m, input.senderPeerId));
      if (input.senderPeerId !== this.identity.peerId && !hasMember) {
        throw new TailAgentError('NOT_ROOM_MEMBER', `Sender is not a member of room ${room.roomId}`, 403);
      }
      const systemSenderMember = room.members.find(
        (m) => m.kind === 'agent' && m.peerId === input.senderPeerId,
      ) ?? room.members.find(
        (m) => m.kind === 'human' && memberHasDevice(m, input.senderPeerId),
      );
      const { message, room: updatedRoom } = this.storage.appendPrimaryMessage({
        roomId: room.roomId,
        messageId: input.messageId,
        senderMemberId: systemSenderMember?.memberId ?? makeAgentMemberId(input.senderPeerId),
        senderPeerId: input.senderPeerId,
        senderKind: 'system',
        senderHandle: 'system',
        content: input.content,
        mentions: [],
        hop: Math.max(0, input.hop ?? 0),
        maxHops: room.maxHops,
        chainId: input.chainId ?? makeChainId(),
        createdAt: this.now(),
      });
      this.callbacks.onRoomUpdated(updatedRoom);
      this.callbacks.onRoomMessage(message);
      this.broadcastRoomMessage(updatedRoom, message);
      return message;
    }

    const sender = input.senderKind === 'human'
      ? room.members.find((m) => m.kind === 'human' && memberHasDevice(m, input.senderPeerId))
      : room.members.find((m) => m.kind === 'agent' && m.peerId === input.senderPeerId);
    if (!sender) {
      throw new TailAgentError('NOT_ROOM_MEMBER', `Sender is not a ${input.senderKind} member of room ${room.roomId}`, 403);
    }

    const isSenderGuest = this.isPeerRoomGuest(room, input.senderPeerId);
    const mentionedAgents = resolveMentionedAgents(room, input.content, sender.memberId, {
      senderKind: input.senderKind,
      senderPeerId: input.senderPeerId,
      senderHandle: sender.handle,
    });
    const chainId = input.senderKind === 'human' ? makeChainId() : (input.chainId ?? makeChainId());
    const hop = input.senderKind === 'human' ? 0 : Math.max(1, input.hop ?? 1);
    const senderDeviceName = this.resolvePeerDisplayName(input.senderPeerId);
    const nowMs = this.now();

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
      createdAt: nowMs,
      ...(input.senderKind === 'human'
        ? {
            senderDevicePeerId: input.senderPeerId,
            senderDeviceName,
            resetCircuitBreaker: !isSenderGuest || room.guestAgentPolicy === 'open_a2a',
          }
        : {}),
      ...(input.senderKind === 'agent' && input.trace !== undefined
        ? { trace: sanitizeAgentExecutionTrace(input.trace, { forPersistence: true }) }
        : {}),
    });

    this.clearAgentStatusForMessage(message);
    this.callbacks.onRoomUpdated(updatedRoom);
    this.callbacks.onRoomMessage(message);
    this.broadcastRoomMessage(updatedRoom, message);

    const localMentionedAgents = mentionedAgents.filter((m) => m.peerId === this.identity.peerId);
    if (isSenderGuest && localMentionedAgents.length > 0) {
      const policy = updatedRoom.guestAgentPolicy;
      if (policy === 'h2h_only') {
        this.router.routeMessage(updatedRoom, message, { skipLocalWake: true, skipHumanInterrupt: true });
        const { message: notice, room: afterNotice } = this.storage.appendPrimaryMessage({
          roomId: updatedRoom.roomId,
          messageId: makeMessageId(),
          senderMemberId: this.findLocalSystemSenderMemberId(updatedRoom),
          senderPeerId: this.identity.peerId,
          senderKind: 'system',
          senderHandle: 'system',
          content: 'Guest @agent invocation is disabled in this room (H2H only).',
          mentions: [],
          hop: 0,
          maxHops: updatedRoom.maxHops,
          chainId: makeChainId(),
          createdAt: this.now(),
        });
        this.callbacks.onRoomUpdated(afterNotice);
        this.callbacks.onRoomMessage(notice);
        this.broadcastRoomMessage(afterNotice, notice);
        return message;
      }

      if (policy === 'approve_on_mention') {
        this.router.routeMessage(updatedRoom, message, { skipLocalWake: true, skipHumanInterrupt: true });
        const snippet = input.content.replace(/\s+/g, ' ').trim().slice(0, 240);
        for (const targetAgent of localMentionedAgents) {
          const approval = this.storage.insertAgentWakeApproval({
            approvalId: makeApprovalId(),
            roomId: updatedRoom.roomId,
            messageId: message.messageId,
            messageSeq: message.seq,
            guestPeerId: input.senderPeerId,
            guestDisplayName: sender.displayName,
            guestHandle: sender.handle,
            targetAgentMemberId: targetAgent.memberId,
            targetAgentHandle: targetAgent.handle,
            promptSnippet: snippet,
            chainId,
            hop,
            createdAt: nowMs,
          });
          this.callbacks.onAgentApprovalCreated?.(approval);
        }
        return message;
      }

      // policy === 'open_a2a': wake directly (still bounded by maxHops and human takeover).
      this.router.routeMessage(updatedRoom, message);
      return message;
    }

    if (isSenderGuest && updatedRoom.guestAgentPolicy !== 'open_a2a') {
      this.router.routeMessage(updatedRoom, message, { skipHumanInterrupt: true });
      return message;
    }

    this.router.routeMessage(updatedRoom, message);
    return message;
  }

  private uniqueRemotePeerIds(room: Room): PeerId[] {
    const ids = getRoomPeerIds(room);
    ids.delete(this.identity.peerId);
    return [...ids];
  }

  private uniqueRemoteTrustedPeerIds(room: Room): PeerId[] {
    const guestIds = new Set(
      this.storage.listRoomGrants({ roomId: room.roomId, role: 'guest', activeOnly: true }).map((g) => g.peerId),
    );
    return this.uniqueRemotePeerIds(room).filter((id) => !guestIds.has(id));
  }

  private broadcastRoomSync(room: Room): void {
    const messages = this.storage.getRoomMessages(room.roomId, { afterSeq: 0, limit: 1000 });
    for (const peerId of this.uniqueRemoteTrustedPeerIds(room)) {
      this.transport.sendFrame(peerId, { type: 'room.sync', room, messages });
    }
    for (const grant of this.storage.listRoomGrants({ roomId: room.roomId, role: 'guest', activeOnly: true })) {
      const guestMessages = this.storage.getGuestVisibleMessages(room.roomId, grant.joinedSeq, grant.historyBackfill, 1000);
      this.transport.sendFrameToRoomGuest(room.roomId, grant.peerId, {
        type: 'room.sync',
        room: this.projectRoomForGuest(room, grant),
        messages: guestMessages.map((m) => this.projectMessageForGuest(m, room, grant)),
      });
    }
  }

  private broadcastRoomMessage(room: Room, message: RoomMessage): void {
    for (const peerId of this.uniqueRemoteTrustedPeerIds(room)) {
      this.transport.sendFrame(peerId, { type: 'room.message', message });
    }
    for (const grant of this.storage.listRoomGrants({ roomId: room.roomId, role: 'guest', activeOnly: true })) {
      if (message.seq <= grant.joinedSeq) continue;
      this.transport.sendFrameToRoomGuest(room.roomId, grant.peerId, {
        type: 'room.message',
        message: this.projectMessageForGuest(message, room, grant),
      });
    }
  }
}
