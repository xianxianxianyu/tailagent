import { randomUUID } from "node:crypto";
import type { KernelEventBus } from "../events/event-bus.ts";
import type { OmpRpcProcessPool } from "../omp-pool/process-pool.ts";
import type {
  Room,
  RoomEnvelope,
  RoomKind,
  RoomMessageType,
  RoomParticipant,
  RoomSenderKind,
} from "../types.ts";
import type { MountedWorkspace, WorkspaceManager } from "../workspace/workspace-manager.ts";

export interface PostRoomMessageInput {
  roomId: string;
  senderKind: RoomSenderKind;
  senderId: string;
  messageType?: RoomMessageType;
  mentions?: string[];
  body: string;
  replyTo?: string | null;
  structuredPayload?: Record<string, unknown>;
  hopCount?: number;
  /** If true, wait for all woken agents to complete before resolving. Default false (background dispatch). */
  awaitWakeups?: boolean;
}

export interface SlashCommandDispatchResult {
  status: "fired" | "blocked_max_hops" | "deduped";
  triggerId: string;
  playbookId?: string;
  roomId: string | null;
  messageId: string | null;
  wokenSessionIds: string[];
  wakeupPromise: Promise<RoomEnvelope[]>;
}

export type SlashCommandHandler = (input: {
  roomId: string;
  messageId: string;
  body: string;
  senderId: string;
  hopCount: number;
  awaitWakeups?: boolean;
}) => Promise<SlashCommandDispatchResult | null>;

export interface PostRoomMessageResult {
  envelope: RoomEnvelope;
  wokenSessionIds: string[];
  blockedByMaxHops: boolean;
  wakeupPromise: Promise<RoomEnvelope[]>;
  slashTrigger?: SlashCommandDispatchResult;
}

/**
 * Extracts explicit @mentions from body text and merges with caller-supplied mentions.
 */
export function extractMentions(body: string, explicit: string[] = []): string[] {
  const out = new Set<string>(explicit.map((m) => m.trim()).filter(Boolean));
  const re = /(?:^|[\s(])@([a-zA-Z0-9._:-]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    if (match[1]) out.add(match[1]);
  }
  return Array.from(out);
}

export function isNoReply(text: string | null | undefined): boolean {
  if (!text) return true;
  const trimmed = text.trim();
  return trimmed.length === 0 || trimmed === "NO_REPLY";
}

export class RoomBus {
  private readonly workspaceManager: WorkspaceManager;
  private readonly processPool: OmpRpcProcessPool;
  private readonly eventBus: KernelEventBus;
  private slashCommandHandler: SlashCommandHandler | null = null;

  constructor(deps: {
    workspaceManager: WorkspaceManager;
    processPool: OmpRpcProcessPool;
    eventBus: KernelEventBus;
  }) {
    this.workspaceManager = deps.workspaceManager;
    this.processPool = deps.processPool;
    this.eventBus = deps.eventBus;
  }

  setSlashCommandHandler(handler: SlashCommandHandler | null): void {
    this.slashCommandHandler = handler;
  }

  createRoom(input: {
    id?: string;
    name: string;
    kind: RoomKind;
    ownerWorkspaceSlug?: string;
    participants: RoomParticipant[];
    maxHops?: number;
  }): Room {
    // Cross-workspace / home / brain_to_brain rooms live in Home DB;
    // workspace-owned rooms live in that workspace's DB.
    const ownerWs =
      input.ownerWorkspaceSlug && input.ownerWorkspaceSlug !== "home"
        ? this.workspaceManager.getWorkspaceBySlug(input.ownerWorkspaceSlug)
        : this.workspaceManager.getHome();
    if (!ownerWs) {
      throw new Error(`Owner workspace not found: ${input.ownerWorkspaceSlug}`);
    }

    const room: Room = {
      id: input.id ?? `room_${randomUUID().slice(0, 10)}`,
      name: input.name,
      kind: input.kind,
      ownerWorkdirId: ownerWs.workdir.id,
      participants: input.participants,
      maxHops: input.maxHops ?? 6,
      archivedAt: null,
      createdAt: Date.now(),
    };
    ownerWs.db.upsertRoom(room);
    return room;
  }

  listRooms(filter?: { kind?: RoomKind; workspaceSlug?: string }): Room[] {
    const workspaces = filter?.workspaceSlug
      ? [this.workspaceManager.getWorkspaceBySlug(filter.workspaceSlug)].filter(
          (w): w is MountedWorkspace => w !== null,
        )
      : this.workspaceManager.listWorkspaces();
    const seen = new Set<string>();
    const rooms: Room[] = [];
    for (const ws of workspaces) {
      for (const room of ws.db.listRooms(filter?.kind)) {
        if (!seen.has(room.id)) {
          seen.add(room.id);
          rooms.push(room);
        }
      }
    }
    return rooms.sort((a, b) => b.createdAt - a.createdAt);
  }

  getRoom(roomId: string): { workspace: MountedWorkspace; room: Room } | null {
    return this.workspaceManager.findRoomOwner(roomId);
  }

  getMessages(
    roomId: string,
    options?: { limit?: number; afterSeq?: number; kind?: RoomMessageType },
  ): RoomEnvelope[] {
    const found = this.workspaceManager.findRoomOwner(roomId);
    if (!found) throw new Error(`Room not found: ${roomId}`);
    return found.workspace.db.listRoomMessages(roomId, options);
  }

  readMessagesPage(
    roomId: string,
    options?: { sinceSeq?: number; limit?: number; kind?: RoomMessageType },
  ): { messages: RoomEnvelope[]; nextSeq: number; hasMore: boolean } {
    const found = this.workspaceManager.findRoomOwner(roomId);
    if (!found) throw new Error(`Room not found: ${roomId}`);
    return found.workspace.db.readRoomMessagesPage(roomId, options);
  }

  /**
   * Deterministically finds an existing active `brain_to_brain` Room matching
   * `(callerSessionId, targetSessionId, runId?)` or creates one in Home DB.
   */
  findOrCreateBrainRoom(input: {
    caller: RoomParticipant;
    target: RoomParticipant;
    runId?: string;
    name?: string;
    maxHops?: number;
  }): { room: Room; reused: boolean } {
    const home = this.workspaceManager.getHome();
    const pairKey = [input.caller.id, input.target.id].sort().join("|");
    const runTag = input.runId ? ` [run:${input.runId}]` : "";

    const activeBrainRooms = home.db
      .listRooms("brain_to_brain")
      .filter((r) => r.archivedAt === null);

    for (const room of activeBrainRooms) {
      const sessionIds = room.participants
        .filter((p) => p.kind === "session")
        .map((p) => p.id)
        .sort();
      if (sessionIds.length === 2 && sessionIds.join("|") === pairKey) {
        if (input.runId) {
          if (room.name.includes(`[run:${input.runId}]`)) {
            return { room, reused: true };
          }
          continue;
        }
        if (!room.name.includes("[run:")) {
          return { room, reused: true };
        }
      }
    }

    const callerLabel =
      input.caller.workdirSlug && input.caller.role
        ? `${input.caller.workdirSlug}.${input.caller.role}`
        : input.caller.id;
    const targetLabel =
      input.target.workdirSlug && input.target.role
        ? `${input.target.workdirSlug}.${input.target.role}`
        : input.target.id;

    const room = this.createRoom({
      name: `${input.name ?? `Brain: ${callerLabel} <-> ${targetLabel}`}${runTag}`,
      kind: "brain_to_brain",
      ownerWorkspaceSlug: "home",
      participants: [input.caller, input.target],
      maxHops: input.maxHops ?? 6,
    });
    return { room, reused: false };
  }

  archiveRoom(
    roomId: string,
    metadata?: { correlationId?: string; hopCount?: number },
  ): Room {
    const found = this.workspaceManager.findRoomOwner(roomId);
    if (!found) throw new Error(`Room not found: ${roomId}`);
    const archived = found.workspace.db.archiveRoom(roomId);
    if (!archived) throw new Error(`Failed to archive room: ${roomId}`);
    this.eventBus.emit({
      type: "room_archived",
      roomId: archived.id,
      roomKind: archived.kind,
      ownerWorkdirId: archived.ownerWorkdirId,
      correlationId: metadata?.correlationId,
      hopCount: metadata?.hopCount,
      timestamp: Date.now(),
    });
    return archived;
  }

  async postMessage(input: PostRoomMessageInput): Promise<PostRoomMessageResult> {
    const found = this.workspaceManager.findRoomOwner(input.roomId);
    if (!found) {
      throw new Error(`Room not found: ${input.roomId}`);
    }
    const { workspace, room } = found;
    if (room.archivedAt !== null) {
      const err = new Error(`Cannot post to archived room: ${room.id}`);
      (err as Error & { statusCode?: number; code?: string }).statusCode = 409;
      (err as Error & { statusCode?: number; code?: string }).code = "ROOM_ARCHIVED";
      throw err;
    }
    const mentions = extractMentions(input.body, input.mentions);
    const hopCount = input.hopCount ?? 0;

    const envelope = workspace.db.appendRoomMessage({
      id: `msg_${randomUUID().slice(0, 12)}`,
      roomId: room.id,
      senderKind: input.senderKind,
      senderId: input.senderId,
      messageType: input.messageType ?? "chat",
      mentions,
      body: input.body,
      replyTo: input.replyTo ?? null,
      structuredPayload: input.structuredPayload,
      hopCount,
    });

    this.eventBus.emit({
      type: "room_message",
      roomId: room.id,
      roomKind: room.kind,
      envelope,
      timestamp: Date.now(),
    });

    // Enforce max_hops circuit breaker: never wake agents at or above maxHops.
    if (hopCount >= room.maxHops) {
      return {
        envelope,
        wokenSessionIds: [],
        blockedByMaxHops: true,
        wakeupPromise: Promise.resolve([]),
      };
    }

    // Plane 3 deterministic slash command routing in Home Direct Room (zero AI logic).
    if (
      this.slashCommandHandler &&
      envelope.senderKind === "human" &&
      workspace.workdir.kind === "home" &&
      room.id === `room_direct_${workspace.workdir.slug}` &&
      envelope.body.trim().startsWith("/")
    ) {
      const slashRes = await this.slashCommandHandler({
        roomId: room.id,
        messageId: envelope.id,
        body: envelope.body,
        senderId: envelope.senderId,
        hopCount,
        awaitWakeups: input.awaitWakeups,
      });
      if (slashRes) {
        if (!input.awaitWakeups) {
          slashRes.wakeupPromise.catch(() => {});
        }
        return {
          envelope,
          wokenSessionIds: slashRes.wokenSessionIds,
          blockedByMaxHops: slashRes.status === "blocked_max_hops",
          wakeupPromise: slashRes.wakeupPromise,
          slashTrigger: slashRes,
        };
      }
    }

    const targets = this.resolveWakeupTargets(room, envelope);
    const wakeupPromise = this.dispatchWakeups(room, envelope, targets);

    if (input.awaitWakeups) {
      await wakeupPromise;
    } else {
      // Avoid unhandled rejection if caller doesn't await wakeupPromise.
      wakeupPromise.catch(() => {});
    }

    return {
      envelope,
      wokenSessionIds: targets.map((t) => t.id),
      blockedByMaxHops: false,
      wakeupPromise,
    };
  }

  private resolveWakeupTargets(room: Room, envelope: RoomEnvelope): RoomParticipant[] {
    const sessionParticipants = room.participants.filter((p) => p.kind === "session");
    if (sessionParticipants.length === 0) return [];

    const mentionSet = new Set(envelope.mentions.map((m) => m.toLowerCase()));
    const matchesMention = (p: RoomParticipant): boolean => {
      if (mentionSet.size === 0) return false;
      const candidates = [
        p.id,
        p.workdirSlug,
        p.role,
        p.workdirSlug && p.role ? `${p.workdirSlug}.${p.role}` : undefined,
        p.workdirSlug && p.role ? `${p.workdirSlug}-${p.role}` : undefined,
      ]
        .filter((v): v is string => Boolean(v))
        .map((v) => v.toLowerCase());
      return candidates.some((c) => mentionSet.has(c));
    };

    let selected: RoomParticipant[];
    if (mentionSet.size > 0) {
      selected = sessionParticipants.filter(matchesMention);
    } else if (
      room.kind === "human" &&
      envelope.senderKind === "human" &&
      sessionParticipants.length === 1
    ) {
      // Direct 1-on-1 workspace chat wakes the single bound chat agent without requiring @mention.
      selected = sessionParticipants;
    } else {
      // Multi-party human / brain / automation rooms require explicit @mention (H2H = 0 Token).
      selected = [];
    }

    // Zero self-echo: never wake the sender itself.
    return selected.filter((p) => p.id !== envelope.senderId);
  }

  private async dispatchWakeups(
    room: Room,
    envelope: RoomEnvelope,
    targets: RoomParticipant[],
  ): Promise<RoomEnvelope[]> {
    const replies: RoomEnvelope[] = [];
    for (const target of targets) {
      const promptText = this.formatDeltaTurnPrompt(room, envelope, target);
      try {
        // Propagate next hop count so any host-tool `message` call during this turn preserves hopCount.
        const res = await this.processPool.prompt(target.id, promptText, {
          hopCount: envelope.hopCount + 1,
        });
        if (isNoReply(res.assistantText)) {
          continue;
        }
        const replyMentions = extractMentions(res.assistantText!);
        const posted = await this.postMessage({
          roomId: room.id,
          senderKind: "session",
          senderId: target.id,
          messageType: room.kind === "brain_to_brain" ? "request" : "chat",
          mentions: replyMentions,
          body: res.assistantText!.trim(),
          hopCount: envelope.hopCount + 1,
          awaitWakeups: true,
        });
        replies.push(posted.envelope);
      } catch (err) {
        // Post a concise system error envelope so failures are observable without silent drops.
        const errMsg = err instanceof Error ? err.message : String(err);
        const owner = this.workspaceManager.findRoomOwner(room.id);
        if (owner) {
          const sysEnv = owner.workspace.db.appendRoomMessage({
            id: `msg_${randomUUID().slice(0, 12)}`,
            roomId: room.id,
            senderKind: "system",
            senderId: "kernel",
            messageType: "verdict",
            mentions: [],
            body: `Session ${target.id} failed to respond: ${errMsg}`,
            hopCount: room.maxHops,
          });
          this.eventBus.emit({
            type: "room_message",
            roomId: room.id,
            roomKind: room.kind,
            envelope: sysEnv,
            timestamp: Date.now(),
          });
        }
      }
    }
    return replies;
  }

  private formatDeltaTurnPrompt(
    room: Room,
    envelope: RoomEnvelope,
    target: RoomParticipant,
  ): string {
    // L2 delta-only turn envelope: no full history replay, no self-echo.
    const lines = [
      `[Room Event] roomId=${room.id} name="${room.name}" kind=${room.kind} seq=${envelope.seq} hop=${envelope.hopCount}/${room.maxHops}`,
      `From: ${envelope.senderKind}:${envelope.senderId} (type=${envelope.messageType})`,
    ];
    if (envelope.mentions.length > 0) {
      lines.push(`Mentions: ${envelope.mentions.join(", ")}`);
    }
    if (envelope.structuredPayload) {
      lines.push(`Payload: ${JSON.stringify(envelope.structuredPayload)}`);
    }
    lines.push("", envelope.body);
    if (room.kind !== "human" || room.participants.filter((p) => p.kind === "session").length > 1) {
      lines.push(
        "",
        `(You are ${target.id}. If you have nothing substantive to add, reply with exactly NO_REPLY.)`,
      );
    }
    return lines.join("\n");
  }
}
