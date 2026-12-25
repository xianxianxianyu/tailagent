import type { TailAgentStorage } from './storage.ts';
import {
  noopLogger,
  type AgentWakeHandler,
  type Logger,
  type MemberId,
  type PeerId,
  type Room,
  type RoomId,
  type RoomMember,
  type RoomMessage,
  type SenderKind,
} from './types.ts';

export interface ResolveMentionOptions {
  readonly senderKind?: SenderKind;
  readonly senderPeerId?: PeerId;
  readonly senderHandle?: string;
}

const MENTION_PATTERN = /(?:^|[\s([【（,;:!?])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?![a-zA-Z0-9_@-])/g;

export function extractMentionHandles(content: string): string[] {
  const handles: string[] = [];
  const seen = new Set<string>();
  MENTION_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_PATTERN.exec(content)) !== null) {
    const raw = match[1]?.toLowerCase();
    if (raw && !seen.has(raw)) {
      seen.add(raw);
      handles.push(raw);
    }
  }
  return handles;
}

export function resolveMentionedAgents(
  room: Room,
  content: string,
  senderMemberId: MemberId,
  options?: ResolveMentionOptions,
): RoomMember[] {
  const handles = extractMentionHandles(content);
  if (handles.length === 0) return [];
  const byHandle = new Map<string, RoomMember>();
  for (const member of room.members) {
    if (member.kind === 'agent') {
      byHandle.set(member.handle.toLowerCase(), member);
    }
  }
  const senderMember = room.members.find((member) => member.memberId === senderMemberId);
  const senderKind = options?.senderKind ?? (senderMember?.kind === 'agent' ? 'agent' : undefined);
  const senderPeerId = options?.senderPeerId ?? senderMember?.peerId;
  const senderHandle = (options?.senderHandle ?? senderMember?.handle)?.toLowerCase();

  const matched: RoomMember[] = [];
  for (const handle of handles) {
    const target = byHandle.get(handle);
    if (!target) continue;
    // Prevent an agent from self-triggering on its own memberId, peerId, or handle.
    if (target.memberId === senderMemberId) continue;
    if (senderKind === 'agent') {
      if (senderPeerId !== undefined && target.peerId === senderPeerId) continue;
      if (senderHandle !== undefined && target.handle.toLowerCase() === senderHandle) continue;
    }
    matched.push(target);
  }
  return matched;
}

export class RoomRouter {
  private readonly localPeerId: PeerId;
  private readonly storage: TailAgentStorage;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly onCircuitBreaker: (room: Room, message: RoomMessage) => void;
  private wakeHandler: AgentWakeHandler | null = null;
  private readonly activeRoomControllers = new Map<RoomId, AbortController>();
  private readonly agentQueues = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(options: {
    readonly localPeerId: PeerId;
    readonly storage: TailAgentStorage;
    readonly onCircuitBreaker: (room: Room, message: RoomMessage) => void;
    readonly logger?: Logger;
    readonly now?: () => number;
  }) {
    this.localPeerId = options.localPeerId;
    this.storage = options.storage;
    this.onCircuitBreaker = options.onCircuitBreaker;
    this.logger = options.logger ?? noopLogger;
    this.now = options.now ?? Date.now;
  }

  setWakeHandler(handler: AgentWakeHandler | null): void {
    this.wakeHandler = handler;
  }

  interruptRoom(roomId: RoomId, reason = 'human-takeover'): void {
    const active = this.activeRoomControllers.get(roomId);
    if (active) {
      active.abort(new Error(reason));
      this.activeRoomControllers.delete(roomId);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const ac of this.activeRoomControllers.values()) {
      ac.abort(new Error('shutdown'));
    }
    this.activeRoomControllers.clear();
  }

  routeMessage(
    room: Room,
    message: RoomMessage,
    options?: { readonly skipLocalWake?: boolean; readonly skipHumanInterrupt?: boolean },
  ): void {
    if (this.stopped) return;
    if (message.senderKind === 'system') return;

    // Guardrail 3: Any human message interrupts in-flight A2A chains and resets loop state.
    if (message.senderKind === 'human' && !options?.skipHumanInterrupt) {
      this.interruptRoom(room.roomId);
    }

    if (options?.skipLocalWake) {
      return;
    }

    // Guardrail 1 & 2: No @agent mention -> 0 agent wakeups (H2H = 0 tokens; A2A clean termination).
    if (message.mentions.length === 0) {
      return;
    }

    // Guardrail 3: Hop circuit breaker halts automatic A2A dispatch at or above maxHops.
    if (message.senderKind === 'agent' && message.hop >= room.maxHops) {
      if (room.ownerPeerId === this.localPeerId) {
        this.onCircuitBreaker(room, message);
      }
      return;
    }

    if (!this.wakeHandler) return;

    const localTargets = room.members.filter(
      (member) =>
        member.kind === 'agent' &&
        member.peerId === this.localPeerId &&
        message.mentions.includes(member.memberId) &&
        !(
          message.senderKind === 'agent' &&
          (member.memberId === message.senderMemberId ||
            member.peerId === message.senderPeerId ||
            member.handle.toLowerCase() === message.senderHandle.toLowerCase())
        ),
    );
    if (localTargets.length === 0) return;

    for (const target of localTargets) {
      this.enqueueWake(room, target, message);
    }
  }

  triggerApprovedWake(room: Room, triggerMessage: RoomMessage, targetAgentMemberId: MemberId): void {
    if (this.stopped || !this.wakeHandler) return;
    if (triggerMessage.senderKind === 'agent' && triggerMessage.hop >= room.maxHops) {
      if (room.ownerPeerId === this.localPeerId) {
        this.onCircuitBreaker(room, triggerMessage);
      }
      return;
    }
    const target = room.members.find(
      (member) =>
        member.kind === 'agent' &&
        member.peerId === this.localPeerId &&
        member.memberId === targetAgentMemberId,
    );
    if (!target) return;
    this.enqueueWake(room, target, triggerMessage);
  }

  private enqueueWake(room: Room, target: RoomMember, message: RoomMessage): void {
    if (!this.wakeHandler) return;
    let roomController = this.activeRoomControllers.get(room.roomId);
    if (!roomController || roomController.signal.aborted) {
      roomController = new AbortController();
      this.activeRoomControllers.set(room.roomId, roomController);
    }
    const signal = roomController.signal;

    const lastReadSeq = this.storage.getAgentLastReadSeq(room.roomId, target.memberId);
    const deltaMessages = this.storage.getRoomMessages(room.roomId, {
      afterSeq: lastReadSeq,
      throughSeq: message.seq,
    });
    const effectiveDelta = deltaMessages.length > 0 ? deltaMessages : [message];
    this.storage.setAgentLastReadSeq(room.roomId, target.memberId, message.seq, this.now());

    const handler = this.wakeHandler;
    const queueKey = `${room.roomId}:${target.memberId}`;
    const previous = this.agentQueues.get(queueKey) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(async () => {
        if (this.stopped || signal.aborted) return;
        try {
          await handler({
            room,
            targetAgent: target,
            triggerMessage: message,
            deltaMessages: effectiveDelta,
            hop: message.hop,
            maxHops: room.maxHops,
            chainId: message.chainId,
            signal,
          });
        } catch (err) {
          if (!signal.aborted && !this.stopped) {
            this.logger.warn('Agent wake handler failed', {
              roomId: room.roomId,
              agent: target.handle,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      });
    this.agentQueues.set(queueKey, next);
  }
}
