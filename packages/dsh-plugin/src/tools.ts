import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import { HarnessError } from '@deepseek-ai/dsh-error';
import { defineTool } from '@deepseek-ai/dsh-tools';
import {
  isGuestAgentPolicy,
  isInviteId,
  isPeerId,
  isRoomId,
  TailAgentError,
  type PeerId,
  type TailAgentNode,
} from '@tailagent/core';
import { registerMouthTools } from './mouth-tools.ts';

export { registerMouthTools };

export const WAKE_SESSION_PREFIX = 'tailagent-';

export function isTailAgentWakeSessionId(sessionId: string | undefined): boolean {
  if (typeof sessionId !== 'string' || !sessionId.startsWith(WAKE_SESSION_PREFIX)) {
    return false;
  }
  return isRoomId(sessionId.slice(WAKE_SESSION_PREFIX.length));
}

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

function toJsonValue(value: unknown): JsonValue {
  const serialized: unknown = JSON.parse(JSON.stringify(value));
  return serialized as JsonValue;
}

class TailAgentToolError extends HarnessError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, code, options);
  }
}

function rethrowToolError(err: unknown): never {
  if (err instanceof TailAgentError) {
    throw new TailAgentToolError(err.code, err.message, { cause: err });
  }
  if (err instanceof HarnessError) {
    throw err;
  }
  throw new TailAgentToolError('TAILAGENT_ERROR', err instanceof Error ? err.message : String(err), {
    cause: err instanceof Error ? err : undefined,
  });
}

function requirePeerId(raw: string): PeerId {
  if (!isPeerId(raw)) {
    throw new TailAgentToolError('INVALID_PEER_ID', `Invalid peerId: ${raw}`);
  }
  return raw;
}

export function registerTailAgentTools(ctx: Context, node: TailAgentNode): () => void {
  const disposers = [
    ctx.tools.register(
      defineTool({
        name: 'tailagent_peers',
        description: 'List TailAgent self identity, discovered Tailnet/LAN peers, pending match requests, and matched peers.',
        host: 'independent',
        parameters: {},
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute() {
          const state = node.getState();
          return toJsonValue({
            self: state.self,
            tailnet: state.tailnet,
            discovered: state.discovered,
            pendingMatches: state.pendingMatches,
            peers: state.peers,
          });
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_pair_code',
        description: 'Generate a single-use 6-digit LAN pairing code (default 60s TTL) so a nearby peer can match.',
        host: 'independent',
        parameters: {
          ttlSeconds: { type: 'integer', description: 'Optional code lifetime in seconds (default 60).' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          const ttlMs = args.ttlSeconds ? Math.max(5, Math.min(300, args.ttlSeconds)) * 1000 : undefined;
          return toJsonValue(node.createPairingCode(ttlMs));
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_match',
        description: 'Match with a peer over Tailnet (WhoIs verified) or LAN (requires a 6-digit pairing code).',
        host: 'independent',
        parameters: {
          mode: { type: 'string', enum: ['lan', 'tailnet'], required: true, description: 'Pairing path: lan or tailnet.' },
          endpoint: { type: 'string', required: true, description: 'Peer address in host:port format.' },
          code: { type: 'string', description: '6-digit LAN pairing code (required when mode is lan).' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            if (args.mode === 'lan') {
              if (!args.code) {
                throw new TailAgentToolError('MISSING_PAIRING_CODE', 'A 6-digit code is required for LAN matching');
              }
              return toJsonValue({ status: 'matched', peer: await node.matchLan({ endpoint: args.endpoint, code: args.code }) });
            }
            return toJsonValue(await node.matchTailnet({ endpoint: args.endpoint, explicitApproval: true }));
          } catch (err) {
            rethrowToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_dismatch',
        description: 'Unilaterally dismatch a peer, sever active connections, remove it from hosted rooms, and write a tombstone blocking auto-reconnect.',
        host: 'independent',
        parameters: {
          peerId: { type: 'string', required: true, description: 'Matched or pending peer ID to dismatch.' },
          reason: { type: 'string', description: 'Optional reason recorded in the tombstone.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            const peerId = requirePeerId(args.peerId);
            node.dismatchPeer(peerId, args.reason ?? 'agent-dismatch');
            return { ok: true, peerId };
          } catch (err) {
            rethrowToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_room_create',
        description: 'Create a unified human+agent room hosted on this node with matched peer IDs.',
        host: 'independent',
        parameters: {
          name: { type: 'string', required: true, description: 'Room display name.' },
          peerIds: { type: 'array', items: { type: 'string' }, description: 'Matched peer IDs to invite.' },
          maxHops: { type: 'integer', description: 'A2A hop circuit-breaker limit (default 6).' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            const peerIds = (args.peerIds ?? []).map(requirePeerId);
            return toJsonValue(node.createRoom({
              name: args.name,
              peerIds,
              ...(args.maxHops !== undefined ? { maxHops: args.maxHops } : {}),
            }));
          } catch (err) {
            rethrowToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_room_list',
        description: 'List TailAgent rooms known to this node.',
        host: 'independent',
        parameters: {},
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute() {
          return toJsonValue(node.listRooms());
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_room_send',
        description: 'Send a message to a TailAgent room as the human user. Messages without @agent mentions wake 0 agents. Do NOT use this inside a TailAgent room wake session (reply directly in your final assistant message instead).',
        host: 'independent',
        parameters: {
          roomId: { type: 'string', required: true, description: 'Target room ID.' },
          content: { type: 'string', required: true, description: 'Message content; include @handle to wake an agent.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args, exec) {
          try {
            const callerSessionId = exec?.agent?.id ?? ctx.get('agents')?.currentInitiator()?.id;
            if (isTailAgentWakeSessionId(callerSessionId)) {
              throw new TailAgentToolError(
                'WAKE_SESSION_SEND_FORBIDDEN',
                'tailagent_room_send is disabled inside TailAgent room wake sessions because it posts as the human user. Reply directly with your final assistant message text — TailAgent automatically posts your final response to the room as your @agent identity.',
              );
            }
            if (!isRoomId(args.roomId)) {
              throw new TailAgentToolError('INVALID_ROOM_ID', `Invalid roomId: ${args.roomId}`);
            }
            return toJsonValue(await node.sendHumanMessage(args.roomId, args.content));
          } catch (err) {
            rethrowToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_room_read',
        description: 'Read messages from a TailAgent room, optionally after a specific sequence number.',
        host: 'independent',
        parameters: {
          roomId: { type: 'string', required: true, description: 'Target room ID.' },
          afterSeq: { type: 'integer', description: 'Only return messages with seq > afterSeq.' },
          limit: { type: 'integer', description: 'Max messages to return (default 100).' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            if (!isRoomId(args.roomId)) {
              throw new TailAgentToolError('INVALID_ROOM_ID', `Invalid roomId: ${args.roomId}`);
            }
            return toJsonValue(node.getRoomMessages(args.roomId, {
              ...(args.afterSeq !== undefined ? { afterSeq: args.afterSeq } : {}),
              limit: args.limit ?? 100,
            }));
          } catch (err) {
            rethrowToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_room_invite_lan',
        description: 'Open an ephemeral privacy-minimal LAN Room Invite (6-digit code + ta:// short link) for a room you own. Automatically stops mDNS advertising when expired, exhausted, or revoked.',
        host: 'independent',
        parameters: {
          roomId: { type: 'string', required: true, description: 'Room ID you own.' },
          ttlSeconds: { type: 'integer', description: 'Invite window lifetime in seconds (default 300).' },
          maxGuests: { type: 'integer', description: 'Maximum guests allowed via this invite (1..10, default 1).' },
          hostAlias: { type: 'string', description: 'Optional public alias for the host inside this invite.' },
          historyBackfill: { type: 'integer', description: 'Number of recent messages guests may see (default 0).' },
          guestAgentPolicy: { type: 'string', enum: ['h2h_only', 'approve_on_mention', 'open_a2a'], description: 'Guest @agent guardrail policy (default approve_on_mention).' },
          requireKnock: { type: 'boolean', description: 'Require host approval when a guest submits the valid code (default true).' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            if (!isRoomId(args.roomId)) {
              throw new TailAgentToolError('INVALID_ROOM_ID', `Invalid roomId: ${args.roomId}`);
            }
            if (args.guestAgentPolicy !== undefined && !isGuestAgentPolicy(args.guestAgentPolicy)) {
              throw new TailAgentToolError('INVALID_POLICY', `Invalid guestAgentPolicy: ${args.guestAgentPolicy}`);
            }
            return toJsonValue(node.createRoomInvite({
              roomId: args.roomId,
              ...(args.ttlSeconds !== undefined ? { ttlSeconds: args.ttlSeconds } : {}),
              ...(args.maxGuests !== undefined ? { maxGuests: args.maxGuests } : {}),
              ...(args.hostAlias !== undefined ? { hostAlias: args.hostAlias } : {}),
              ...(args.historyBackfill !== undefined ? { historyBackfill: args.historyBackfill } : {}),
              ...(args.guestAgentPolicy !== undefined ? { guestAgentPolicy: args.guestAgentPolicy } : {}),
              ...(args.requireKnock !== undefined ? { requireKnock: args.requireKnock } : {}),
            }));
          } catch (err) {
            rethrowToolError(err);
          }
        },
      }),
    ),

    ctx.tools.register(
      defineTool({
        name: 'tailagent_room_invite_revoke',
        description: 'Revoke an active LAN Room Invite and immediately stop advertising it on LAN mDNS.',
        host: 'independent',
        parameters: {
          inviteId: { type: 'string', required: true, description: 'Invite ID to revoke.' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
        },
        async execute(args) {
          try {
            if (!isInviteId(args.inviteId)) {
              throw new TailAgentToolError('INVALID_INVITE_ID', `Invalid inviteId: ${args.inviteId}`);
            }
            return toJsonValue(node.revokeRoomInvite(args.inviteId));
          } catch (err) {
            rethrowToolError(err);
          }
        },
      }),
    ),
  ];

  const disposeMouthTools = registerMouthTools(ctx, node);

  return () => {
    disposeMouthTools();
    for (const dispose of disposers) {
      dispose();
    }
  };
}
