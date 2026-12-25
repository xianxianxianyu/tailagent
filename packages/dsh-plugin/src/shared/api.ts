import type {
  DiscoveredPeer,
  DismatchTombstone,
  MatchedPeer,
  PairingCodeRecord,
  PendingMatchRequest,
  PublicNodeInfo,
  Room,
  RoomMember,
  RoomMessage,
  TailAgentEvent,
  TailAgentStateSnapshot,
} from '@tailagent/core';

export type {
  DiscoveredPeer,
  DismatchTombstone,
  MatchedPeer,
  PairingCodeRecord,
  PendingMatchRequest,
  PublicNodeInfo,
  Room,
  RoomMember,
  RoomMessage,
  TailAgentEvent,
  TailAgentStateSnapshot,
};

/** Exact owner-authenticated routes registered via `@deepseek-ai/dsh-client-connection`. */
export const TAILAGENT_RPC_PATH = '/api/tailagent.rpc';
export const TAILAGENT_EVENTS_PATH = '/api/tailagent.events';

/** Document-relative forms so requests work under both `dsh web` and Desktop `dsh-app://`. */
export const TAILAGENT_RPC_ROUTE = TAILAGENT_RPC_PATH.slice(1);
export const TAILAGENT_EVENTS_ROUTE = TAILAGENT_EVENTS_PATH.slice(1);

export type TailnetMatchResponse =
  | { readonly status: 'matched'; readonly peer: MatchedPeer }
  | { readonly status: 'pending_approval'; readonly peerId: string; readonly tombstoned: boolean };

export interface TailAgentRpcMap {
  state: {
    input: Record<string, never>;
    output: TailAgentStateSnapshot;
  };
  refreshDiscovery: {
    input: Record<string, never>;
    output: { readonly discovered: readonly DiscoveredPeer[] };
  };
  createPairCode: {
    input: { readonly ttlSeconds?: number };
    output: PairingCodeRecord;
  };
  matchLan: {
    input: { readonly endpoint: string; readonly code: string };
    output: MatchedPeer;
  };
  matchTailnet: {
    input: { readonly endpoint: string; readonly explicitApproval?: boolean };
    output: TailnetMatchResponse;
  };
  approveMatch: {
    input: { readonly peerId: string };
    output: MatchedPeer;
  };
  dismatch: {
    input: { readonly peerId: string; readonly reason?: string };
    output: { readonly ok: true; readonly peerId: string };
  };
  createRoom: {
    input: { readonly name: string; readonly peerIds: readonly string[]; readonly maxHops?: number };
    output: Room;
  };
  inviteRoomPeers: {
    input: { readonly roomId: string; readonly peerIds: readonly string[] };
    output: Room;
  };
  roomMessages: {
    input: { readonly roomId: string; readonly afterSeq?: number; readonly limit?: number };
    output: readonly RoomMessage[];
  };
  sendMessage: {
    input: { readonly roomId: string; readonly content: string };
    output: RoomMessage;
  };
  updateProfile: {
    input: { readonly displayName: string; readonly agentHandle: string };
    output: PublicNodeInfo;
  };
}

export type TailAgentRpcAction = keyof TailAgentRpcMap;

export type TailAgentRpcEnvelope<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } };

/** Mirrors `packages/core/src/router.ts` so composer guardrails match server dispatch 100%. */
export const MENTION_PATTERN = /(?:^|[\s([【（,;:!?])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?![a-zA-Z0-9_@-])/g;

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
