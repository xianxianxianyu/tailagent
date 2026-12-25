export type PeerId = string & { readonly __brand: 'PeerId' };
export type RoomId = string & { readonly __brand: 'RoomId' };
export type MessageId = string & { readonly __brand: 'MessageId' };
export type MemberId = string & { readonly __brand: 'MemberId' };
export type ChainId = string & { readonly __brand: 'ChainId' };
export type ChallengeId = string & { readonly __brand: 'ChallengeId' };
export type InviteId = string & { readonly __brand: 'InviteId' };
export type KnockId = string & { readonly __brand: 'KnockId' };
export type ApprovalId = string & { readonly __brand: 'ApprovalId' };

const PEER_ID_PATTERN = /^ta_[A-Za-z0-9_-]{16,44}$/;
const ROOM_ID_PATTERN = /^rm_[A-Za-z0-9_-]{8,64}$/;
const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9_-]{8,64}$/;
const MEMBER_ID_PATTERN = /^mb_[A-Za-z0-9_.:-]{4,96}$/;
const CHAIN_ID_PATTERN = /^ch_[A-Za-z0-9_-]{8,64}$/;
const CHALLENGE_ID_PATTERN = /^clg_[A-Za-z0-9_-]{8,64}$/;
const INVITE_ID_PATTERN = /^inv_[A-Za-z0-9_-]{8,64}$/;
const KNOCK_ID_PATTERN = /^knk_[A-Za-z0-9_-]{8,64}$/;
const APPROVAL_ID_PATTERN = /^apr_[A-Za-z0-9_-]{8,64}$/;
const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isPeerId(value: unknown): value is PeerId {
  return typeof value === 'string' && PEER_ID_PATTERN.test(value);
}

export function isRoomId(value: unknown): value is RoomId {
  return typeof value === 'string' && ROOM_ID_PATTERN.test(value);
}

export function isMessageId(value: unknown): value is MessageId {
  return typeof value === 'string' && MESSAGE_ID_PATTERN.test(value);
}

export function isMemberId(value: unknown): value is MemberId {
  return typeof value === 'string' && MEMBER_ID_PATTERN.test(value);
}

export function isChainId(value: unknown): value is ChainId {
  return typeof value === 'string' && CHAIN_ID_PATTERN.test(value);
}

export function isChallengeId(value: unknown): value is ChallengeId {
  return typeof value === 'string' && CHALLENGE_ID_PATTERN.test(value);
}

export function isInviteId(value: unknown): value is InviteId {
  return typeof value === 'string' && INVITE_ID_PATTERN.test(value);
}

export function isKnockId(value: unknown): value is KnockId {
  return typeof value === 'string' && KNOCK_ID_PATTERN.test(value);
}

export function isApprovalId(value: unknown): value is ApprovalId {
  return typeof value === 'string' && APPROVAL_ID_PATTERN.test(value);
}

export type GuestAgentPolicy = 'h2h_only' | 'approve_on_mention' | 'open_a2a';

export function isGuestAgentPolicy(value: unknown): value is GuestAgentPolicy {
  return value === 'h2h_only' || value === 'approve_on_mention' || value === 'open_a2a';
}

export function isValidAgentHandle(value: unknown): value is string {
  return typeof value === 'string' && HANDLE_PATTERN.test(value);
}

export function parsePeerId(value: unknown): PeerId {
  if (!isPeerId(value)) {
    throw new Error(`Invalid PeerId: ${String(value)}`);
  }
  return value;
}

export function parseRoomId(value: unknown): RoomId {
  if (!isRoomId(value)) {
    throw new Error(`Invalid RoomId: ${String(value)}`);
  }
  return value;
}

export function parseMessageId(value: unknown): MessageId {
  if (!isMessageId(value)) {
    throw new Error(`Invalid MessageId: ${String(value)}`);
  }
  return value;
}

export function parseMemberId(value: unknown): MemberId {
  if (!isMemberId(value)) {
    throw new Error(`Invalid MemberId: ${String(value)}`);
  }
  return value;
}

export function parseChainId(value: unknown): ChainId {
  if (!isChainId(value)) {
    throw new Error(`Invalid ChainId: ${String(value)}`);
  }
  return value;
}

export function parseChallengeId(value: unknown): ChallengeId {
  if (!isChallengeId(value)) {
    throw new Error(`Invalid ChallengeId: ${String(value)}`);
  }
  return value;
}

export function parseInviteId(value: unknown): InviteId {
  if (!isInviteId(value)) {
    throw new Error(`Invalid InviteId: ${String(value)}`);
  }
  return value;
}

export function parseKnockId(value: unknown): KnockId {
  if (!isKnockId(value)) {
    throw new Error(`Invalid KnockId: ${String(value)}`);
  }
  return value;
}

export function parseApprovalId(value: unknown): ApprovalId {
  if (!isApprovalId(value)) {
    throw new Error(`Invalid ApprovalId: ${String(value)}`);
  }
  return value;
}

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export interface NodeIdentityData {
  readonly version: 1;
  readonly peerId: PeerId;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly displayName: string;
  readonly agentHandle: string;
  readonly createdAt: number;
}

export interface PublicNodeInfo {
  readonly peerId: PeerId;
  readonly publicKey: string;
  readonly displayName: string;
  readonly agentHandle: string;
  readonly peerPort: number;
  readonly endpoints: readonly string[];
  readonly protocolVersion: 1;
  readonly pluginVersion?: string;
  readonly autoMatchSameAccount?: boolean;
  readonly tailscale?: {
    readonly nodeId: string;
    readonly dnsName: string;
    readonly hostName: string;
    readonly userLogin: string;
    readonly sameTailnet: true;
  };
}

export interface StealthHelloInvitePreview {
  readonly inviteId: InviteId;
  readonly roomAlias: string;
  readonly hostAlias: string;
  readonly expiresAt: number;
  readonly fingerprint: string;
}

export interface StealthHelloInfo {
  readonly protocolVersion: 1;
  readonly pluginVersion?: string;
  readonly lanInviteOpen: boolean;
  readonly invites?: readonly StealthHelloInvitePreview[];
}

export type PeerConnectionAuth =
  | { readonly kind: 'trusted'; readonly peerId: PeerId }
  | { readonly kind: 'room-guest'; readonly peerId: PeerId; readonly scopedRoomId: RoomId };

export interface RoomInviteRecord {
  readonly inviteId: InviteId;
  readonly roomId: RoomId;
  readonly code: string;
  readonly roomAlias: string;
  readonly hostAlias: string;
  readonly shareLink: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly maxGuests: number;
  readonly usedCount: number;
  readonly failedAttempts: number;
  readonly maxFailedAttempts: number;
  readonly historyBackfill: number;
  readonly guestAgentPolicy: GuestAgentPolicy;
  readonly requireKnock: boolean;
  readonly revokedAt: number | null;
}

export interface DiscoveredLanInvite {
  readonly inviteId: InviteId;
  readonly roomAlias: string;
  readonly hostAlias: string;
  readonly host: string;
  readonly port: number;
  readonly endpoints: readonly string[];
  readonly expiresAt: number;
  readonly lastSeenAt: number;
}

export type RoomGrantRole = 'guest' | 'host';

export interface RoomGrantRecord {
  readonly roomId: RoomId;
  readonly peerId: PeerId;
  readonly role: RoomGrantRole;
  readonly publicKey: string;
  readonly displayName: string;
  readonly agentHandle: string;
  readonly endpoints: readonly string[];
  readonly inviteId: InviteId;
  readonly hostAlias: string | null;
  readonly joinedAt: number;
  readonly joinedSeq: number;
  readonly historyBackfill: number;
  readonly revokedAt: number | null;
  readonly revokedReason: string | null;
  readonly connected?: boolean;
}

export type RoomKnockStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface RoomKnockRecord {
  readonly knockId: KnockId;
  readonly roomId: RoomId;
  readonly roomName: string;
  readonly inviteId: InviteId;
  readonly guestPeerId: PeerId;
  readonly guestPublicKey: string;
  readonly guestDisplayName: string;
  readonly guestAgentHandle: string;
  readonly guestEndpoints: readonly string[];
  readonly status: RoomKnockStatus;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly resolvedAt: number | null;
}

export type AgentWakeApprovalStatus = 'pending' | 'approved' | 'denied';

export interface AgentWakeApprovalRecord {
  readonly approvalId: ApprovalId;
  readonly roomId: RoomId;
  readonly roomName: string;
  readonly messageId: MessageId;
  readonly messageSeq: number;
  readonly guestPeerId: PeerId;
  readonly guestDisplayName: string;
  readonly guestHandle: string;
  readonly targetAgentMemberId: MemberId;
  readonly targetAgentHandle: string;
  readonly promptSnippet: string;
  readonly chainId: ChainId;
  readonly hop: number;
  readonly status: AgentWakeApprovalStatus;
  readonly createdAt: number;
  readonly resolvedAt: number | null;
}

export type TrustSource =
  | 'lan-code'
  | 'tailnet-same-account'
  | 'tailnet-explicit';

export type DiscoveredPeer =
  | {
      readonly source: 'tailnet';
      readonly key: string;
      readonly peerId?: PeerId;
      readonly publicKey?: string;
      readonly displayName: string;
      readonly agentHandle?: string;
      readonly host: string;
      readonly port: number;
      readonly endpoints: readonly string[];
      readonly online: boolean;
      readonly tailagentReachable: boolean;
      readonly tailscaleNodeId: string;
      readonly dnsName: string;
      readonly os: string;
      readonly userLogin: string;
      readonly sameAccount: boolean;
      readonly sharedPeer: boolean;
      readonly lastSeenAt: number;
    }
  | {
      readonly source: 'lan-mdns';
      readonly key: string;
      readonly peerId: PeerId;
      readonly publicKey?: string;
      readonly displayName: string;
      readonly agentHandle: string;
      readonly host: string;
      readonly port: number;
      readonly endpoints: readonly string[];
      readonly lastSeenAt: number;
    }
  | {
      readonly source: 'manual';
      readonly key: string;
      readonly peerId?: PeerId;
      readonly publicKey?: string;
      readonly displayName: string;
      readonly agentHandle?: string;
      readonly host: string;
      readonly port: number;
      readonly endpoints: readonly string[];
      readonly lastSeenAt: number;
    };

export interface TailscalePeerSummary {
  readonly nodeId: string;
  readonly hostName: string;
  readonly dnsName: string;
  readonly os: string;
  readonly userId: number;
  readonly userLogin: string;
  readonly tailscaleIps: readonly string[];
  readonly online: boolean;
  readonly sameAccount: boolean;
  readonly sharedPeer: boolean;
}

export interface TailscaleStatus {
  readonly available: boolean;
  readonly backendState: string;
  readonly self?: {
    readonly nodeId: string;
    readonly hostName: string;
    readonly dnsName: string;
    readonly userId: number;
    readonly userLogin: string;
    readonly tailscaleIps: readonly string[];
  };
  readonly peers: readonly TailscalePeerSummary[];
  readonly error?: string;
}

export interface TailscaleWhoIsResult {
  readonly nodeId: string;
  readonly dnsName: string;
  readonly hostName: string;
  readonly userId: number;
  readonly userLogin: string;
  readonly addresses: readonly string[];
  readonly sameAccount: boolean;
  readonly sharedPeer: boolean;
}

export interface MatchedPeer {
  readonly peerId: PeerId;
  readonly publicKey: string;
  readonly displayName: string;
  readonly agentHandle: string;
  readonly trustSource: TrustSource;
  readonly endpoints: readonly string[];
  readonly tailscaleNodeId: string | null;
  readonly tailscaleLogin: string | null;
  readonly sameAccount: boolean;
  readonly matchedAt: number;
  readonly lastSeenAt: number;
  readonly connected: boolean;
}

export interface PendingMatchRequest {
  readonly peerId: PeerId;
  readonly publicKey: string;
  readonly displayName: string;
  readonly agentHandle: string;
  readonly source: 'tailnet';
  readonly endpoint: string;
  readonly tailscaleNodeId: string;
  readonly tailscaleLogin: string;
  readonly sameAccount: boolean;
  readonly sharedPeer: boolean;
  readonly tombstoned: boolean;
  readonly requestedAt: number;
}

export interface DismatchTombstone {
  readonly peerId: PeerId;
  readonly tailscaleNodeId: string | null;
  readonly dismatchedAt: number;
  readonly reason: string;
}

export interface PairingCodeRecord {
  readonly code: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly used: boolean;
}

export type MemberKind = 'human' | 'agent';

export interface RoomMember {
  readonly memberId: MemberId;
  readonly peerId: PeerId;
  readonly kind: MemberKind;
  readonly handle: string;
  readonly displayName: string;
  readonly joinedAt: number;
  readonly accountKey?: string;
  readonly devicePeerIds?: readonly PeerId[];
  readonly isGuest?: boolean;
  readonly guestInviteId?: InviteId;
}

export type SenderKind = 'human' | 'agent' | 'system';

export interface RoomMessage {
  readonly roomId: RoomId;
  readonly seq: number;
  readonly messageId: MessageId;
  readonly senderMemberId: MemberId;
  readonly senderPeerId: PeerId;
  readonly senderKind: SenderKind;
  readonly senderHandle: string;
  readonly content: string;
  readonly mentions: readonly MemberId[];
  readonly hop: number;
  readonly maxHops: number;
  readonly chainId: ChainId;
  readonly createdAt: number;
  readonly senderDevicePeerId?: PeerId;
  readonly senderDeviceName?: string;
  readonly trace?: AgentExecutionTrace;
}

export interface Room {
  readonly roomId: RoomId;
  readonly name: string;
  readonly ownerPeerId: PeerId;
  readonly maxHops: number;
  readonly nextSeq: number;
  readonly circuitBrokenChainId: ChainId | null;
  readonly guestAgentPolicy: GuestAgentPolicy;
  readonly closedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly members: readonly RoomMember[];
}

export interface AgentWakeRequest {
  readonly room: Room;
  readonly targetAgent: RoomMember;
  readonly triggerMessage: RoomMessage;
  readonly deltaMessages: readonly RoomMessage[];
  readonly hop: number;
  readonly maxHops: number;
  readonly chainId: ChainId;
  readonly signal: AbortSignal;
}

export type AgentWakeHandler = (request: AgentWakeRequest) => Promise<void> | void;

export type AgentWorkingStatus = 'working' | 'idle';

export type AgentTraceStatus =
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'stopped'
  | 'error';

export type AgentTraceStepKind = 'thinking' | 'tool' | 'approval' | 'notice';

export type AgentTraceStepStatus = 'running' | 'done' | 'error' | 'waiting';

export type AgentToolApprovalDecision = 'allow' | 'deny';

export function isAgentTraceStatus(value: unknown): value is AgentTraceStatus {
  return (
    value === 'running' ||
    value === 'awaiting_approval' ||
    value === 'completed' ||
    value === 'stopped' ||
    value === 'error'
  );
}

export function isAgentTraceStepKind(value: unknown): value is AgentTraceStepKind {
  return value === 'thinking' || value === 'tool' || value === 'approval' || value === 'notice';
}

export function isAgentTraceStepStatus(value: unknown): value is AgentTraceStepStatus {
  return value === 'running' || value === 'done' || value === 'error' || value === 'waiting';
}

export function isAgentToolApprovalDecision(value: unknown): value is AgentToolApprovalDecision {
  return value === 'allow' || value === 'deny';
}

export interface AgentToolApprovalPayload {
  readonly approvalId: ApprovalId;
  readonly toolName: string;
  readonly command?: string;
  readonly reason?: string;
  readonly sandbox?: string;
  readonly canApprove?: boolean;
}

export interface AgentTraceStep {
  readonly id: string;
  readonly kind: AgentTraceStepKind;
  readonly title: string;
  readonly detail?: string;
  readonly status: AgentTraceStepStatus;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly durationMs?: number;
  readonly approval?: AgentToolApprovalPayload;
}

export interface AgentExecutionTrace {
  readonly status: AgentTraceStatus;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly agentMemberId: MemberId;
  readonly agentHandle: string;
  readonly agentDisplayName?: string;
  readonly steps: readonly AgentTraceStep[];
}

export interface AgentControlHandler {
  readonly stopRoomTurn: (roomId: RoomId) => Promise<{ readonly stopped: boolean }>;
  readonly decideToolApproval: (input: {
    readonly roomId: RoomId;
    readonly approvalId: ApprovalId;
    readonly decision: AgentToolApprovalDecision;
  }) => Promise<{ readonly resolved: boolean; readonly decision: AgentToolApprovalDecision }>;
}

const TRACE_MAX_STEPS = 32;

function clipTraceText(raw: string | undefined, maxLen: number): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

export function sanitizeAgentExecutionTrace(
  trace: AgentExecutionTrace,
  options?: { readonly forGuest?: boolean; readonly forPersistence?: boolean },
): AgentExecutionTrace {
  const forGuest = options?.forGuest === true;
  const forPersistence = options?.forPersistence === true;
  const sliced = trace.steps.length > TRACE_MAX_STEPS
    ? trace.steps.slice(trace.steps.length - TRACE_MAX_STEPS)
    : trace.steps;

  const steps: AgentTraceStep[] = sliced.map((step) => {
    const id = step.id.trim().slice(0, 64) || 'step';
    const title = step.title.trim().slice(0, 80) || step.kind;
    const detail = clipTraceText(step.detail, 320);
    const durationMs = step.durationMs !== undefined && Number.isFinite(step.durationMs)
      ? Math.max(0, Math.round(step.durationMs))
      : undefined;
    const finishedAt = step.finishedAt !== undefined && Number.isFinite(step.finishedAt)
      ? Math.round(step.finishedAt)
      : undefined;

    let approval: AgentToolApprovalPayload | undefined;
    if (step.approval) {
      const toolName = step.approval.toolName.trim().slice(0, 80) || 'tool';
      const command = clipTraceText(step.approval.command, 320);
      const reason = clipTraceText(step.approval.reason, 320);
      const sandbox = clipTraceText(step.approval.sandbox, 64);
      const includeCanApprove = !forPersistence;
      const canApproveValue = forGuest ? false : step.approval.canApprove;
      approval = {
        approvalId: step.approval.approvalId,
        toolName,
        ...(command !== undefined ? { command } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(sandbox !== undefined ? { sandbox } : {}),
        ...(includeCanApprove && canApproveValue !== undefined ? { canApprove: canApproveValue } : {}),
      };
    }

    return {
      id,
      kind: step.kind,
      title,
      ...(detail !== undefined ? { detail } : {}),
      status: step.status,
      startedAt: Math.round(step.startedAt),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(approval !== undefined ? { approval } : {}),
    };
  });

  const agentHandle = trace.agentHandle.trim().slice(0, 64) || 'agent';
  const agentDisplayName = clipTraceText(trace.agentDisplayName, 80);
  const finishedAt = trace.finishedAt !== undefined && Number.isFinite(trace.finishedAt)
    ? Math.round(trace.finishedAt)
    : undefined;

  return {
    status: trace.status,
    startedAt: Math.round(trace.startedAt),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    agentMemberId: trace.agentMemberId,
    agentHandle,
    ...(agentDisplayName !== undefined ? { agentDisplayName } : {}),
    steps,
  };
}

export interface AgentStatusEvent {
  readonly roomId: RoomId;
  readonly peerId: PeerId;
  readonly agentMemberId: MemberId;
  readonly agentHandle: string;
  readonly status: AgentWorkingStatus;
  readonly startedAt: number;
  readonly phase?: string;
  readonly trace?: AgentExecutionTrace;
}

export type TailAgentEvent =
  | { readonly type: 'self.updated'; readonly self: PublicNodeInfo }
  | { readonly type: 'discovery.updated'; readonly discovered: readonly DiscoveredPeer[] }
  | { readonly type: 'peer.matched'; readonly peer: MatchedPeer }
  | { readonly type: 'peer.pending'; readonly request: PendingMatchRequest }
  | { readonly type: 'peer.connection'; readonly peerId: PeerId; readonly connected: boolean }
  | { readonly type: 'peer.dismatched'; readonly peerId: PeerId; readonly remote: boolean }
  | { readonly type: 'pairing.code'; readonly codes: readonly PairingCodeRecord[] }
  | { readonly type: 'room.updated'; readonly room: Room }
  | { readonly type: 'room.message'; readonly message: RoomMessage }
  | { readonly type: 'room.circuit_breaker'; readonly roomId: RoomId; readonly chainId: ChainId; readonly hop: number; readonly maxHops: number }
  | { readonly type: 'invite.updated'; readonly invites: readonly RoomInviteRecord[]; readonly lanStealth: boolean }
  | { readonly type: 'lan_invites.discovered'; readonly invites: readonly DiscoveredLanInvite[] }
  | { readonly type: 'room.knock'; readonly knock: RoomKnockRecord }
  | { readonly type: 'room.knock_resolved'; readonly knockId: KnockId; readonly roomId: RoomId; readonly status: RoomKnockStatus }
  | { readonly type: 'room.knock_result'; readonly knockId: KnockId; readonly status: RoomKnockStatus; readonly roomId?: RoomId; readonly error?: string }
  | { readonly type: 'room.agent_approval'; readonly approval: AgentWakeApprovalRecord }
  | { readonly type: 'room.agent_approval_resolved'; readonly approvalId: ApprovalId; readonly roomId: RoomId; readonly status: 'approved' | 'denied' }
  | { readonly type: 'room.guest_revoked'; readonly roomId: RoomId; readonly peerId: PeerId; readonly reason: string }
  | { readonly type: 'agent.status'; readonly status: AgentStatusEvent };

export interface TailAgentStateSnapshot {
  readonly self: PublicNodeInfo;
  readonly tailnet: {
    readonly available: boolean;
    readonly backendState: string;
    readonly error?: string;
    readonly autoMatchSameAccount: boolean;
  };
  readonly lanStealth: boolean;
  readonly discovered: readonly DiscoveredPeer[];
  readonly pendingMatches: readonly PendingMatchRequest[];
  readonly peers: readonly MatchedPeer[];
  readonly tombstones: readonly DismatchTombstone[];
  readonly activeCodes: readonly PairingCodeRecord[];
  readonly roomInvites: readonly RoomInviteRecord[];
  readonly discoveredLanInvites: readonly DiscoveredLanInvite[];
  readonly pendingKnocks: readonly RoomKnockRecord[];
  readonly pendingAgentApprovals: readonly AgentWakeApprovalRecord[];
  readonly roomGuests: readonly RoomGrantRecord[];
  readonly agentStatuses: readonly AgentStatusEvent[];
  readonly rooms: readonly Room[];
}

export interface TailAgentNodeConfig {
  readonly dataDir: string;
  readonly dbPath?: string;
  readonly displayName?: string;
  readonly agentHandle?: string;
  readonly pluginVersion?: string;
  readonly peerHost?: string;
  readonly peerPort?: number;
  readonly advertisedHosts?: readonly string[];
  readonly enableMdns?: boolean;
  readonly enableTailnet?: boolean;
  readonly tailnetAutoMatchSameAccount?: boolean;
  readonly tailnetPollIntervalMs?: number;
  readonly mdnsRefreshIntervalMs?: number;
  readonly defaultMaxHops?: number;
  readonly pairingCodeTtlMs?: number;
  readonly logger?: Logger;
  readonly tailscaleBin?: string;
  readonly now?: () => number;
}

export class TailAgentError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TailAgentError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function normalizeHostForUrl(host: string): string {
  const trimmed = host.trim();
  if (trimmed.includes(':') && !trimmed.startsWith('[')) {
    return `[${trimmed}]`;
  }
  return trimmed;
}

export function formatEndpoint(host: string, port: number): string {
  return `${normalizeHostForUrl(host)}:${port}`;
}

export function parseEndpoint(endpoint: string): { host: string; port: number } {
  const trimmed = endpoint.trim();
  let host: string;
  let portStr: string;
  if (trimmed.startsWith('[')) {
    const closeBracket = trimmed.indexOf(']');
    if (closeBracket === -1 || trimmed[closeBracket + 1] !== ':') {
      throw new TailAgentError('INVALID_ENDPOINT', `Invalid IPv6 endpoint: ${endpoint}`, 400);
    }
    host = trimmed.slice(1, closeBracket);
    portStr = trimmed.slice(closeBracket + 2);
  } else {
    const colon = trimmed.lastIndexOf(':');
    if (colon === -1) {
      throw new TailAgentError('INVALID_ENDPOINT', `Endpoint must include port (host:port): ${endpoint}`, 400);
    }
    host = trimmed.slice(0, colon);
    portStr = trimmed.slice(colon + 1);
  }
  if (!host || /\s|\/|\?|#|@/.test(host)) {
    throw new TailAgentError('INVALID_ENDPOINT', `Invalid host in endpoint: ${endpoint}`, 400);
  }
  if (!/^\d+$/.test(portStr)) {
    throw new TailAgentError('INVALID_ENDPOINT', `Invalid port in endpoint: ${endpoint}`, 400);
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TailAgentError('INVALID_ENDPOINT', `Port out of range in endpoint: ${endpoint}`, 400);
  }
  return { host, port };
}

export function normalizeRemoteIp(rawIp: string | undefined): string {
  if (!rawIp) return '';
  const stripped = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (stripped.toLowerCase().startsWith('::ffff:')) {
    return stripped.slice(7);
  }
  return stripped;
}

export function isTailscaleIp(rawIp: string): boolean {
  const ip = normalizeRemoteIp(rawIp);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
      return false;
    }
    const [a, b] = parts;
    return a === 100 && b !== undefined && b >= 64 && b <= 127;
  }
  const lower = ip.toLowerCase();
  return lower.startsWith('fd7a:115c:a1e0:');
}

export function isBenchmarkOrFakeProxyIp(rawIp: string): boolean {
  const ip = normalizeRemoteIp(rawIp);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 198 && (b === 18 || b === 19);
}

export function normalizeTailscaleLogin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function isTaggedTailscaleLogin(raw: string | null | undefined): boolean {
  const login = normalizeTailscaleLogin(raw);
  if (!login) return false;
  return login === 'tagged-devices' || login.startsWith('tag:') || login.startsWith('tagged-devices@');
}

export function deriveHumanAccountKey(input: {
  readonly peerId: PeerId;
  readonly tailscaleLogin?: string | null;
}): string | null {
  const login = normalizeTailscaleLogin(input.tailscaleLogin);
  if (login) {
    if (isTaggedTailscaleLogin(login)) {
      return null;
    }
    return `ts:${login}`;
  }
  return `peer:${input.peerId}`;
}

export function getMemberDevicePeerIds(member: RoomMember): readonly PeerId[] {
  if (member.devicePeerIds && member.devicePeerIds.length > 0) {
    return member.devicePeerIds;
  }
  return [member.peerId];
}

export function memberHasDevice(member: RoomMember, peerId: PeerId): boolean {
  if (member.peerId === peerId) return true;
  return Boolean(member.devicePeerIds?.includes(peerId));
}

export function getRoomPeerIds(room: Room): Set<PeerId> {
  const ids = new Set<PeerId>();
  for (const member of room.members) {
    ids.add(member.peerId);
    if (member.devicePeerIds) {
      for (const devId of member.devicePeerIds) {
        ids.add(devId);
      }
    }
  }
  return ids;
}

export function sanitizePublicAlias(raw: string | undefined, fallback: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback;
  // Strip email domains and Tailnet DNS suffixes so stealth/mDNS hints never leak PII.
  let cleaned = trimmed.replace(/\S+@\S+/g, '').replace(/[A-Za-z0-9-]+\.ts\.net\.?/gi, '').trim();
  cleaned = cleaned.replace(/[\r\n\t\0]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  cleaned = cleaned.replace(/[@]/g, '').trim();
  cleaned = cleaned.slice(0, 48).trim();
  return cleaned || fallback;
}

export function formatTaShareLink(host: string, port: number, code: string): string {
  return `ta://${formatEndpoint(host, port)}/${code}`;
}

export type ParsedLanJoinInput =
  | {
      readonly kind: 'direct';
      readonly host: string;
      readonly port: number;
      readonly endpoint: string;
      readonly code: string;
      readonly inviteId?: InviteId;
    }
  | {
      readonly kind: 'code';
      readonly code: string;
    };

export function parseLanJoinInput(raw: string): ParsedLanJoinInput {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new TailAgentError('INVALID_LAN_INVITE_INPUT', 'Enter a 6-digit code or ta:// link', 400);
  }
  if (/^ta:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new TailAgentError('INVALID_LAN_INVITE_INPUT', 'Malformed ta:// invite link', 400);
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '');
    if (!host) {
      throw new TailAgentError('INVALID_LAN_INVITE_INPUT', 'ta:// link is missing host', 400);
    }
    const port = parsed.port ? Number(parsed.port) : 7420;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new TailAgentError('INVALID_LAN_INVITE_INPUT', 'ta:// link port is out of range', 400);
    }
    const rawCode = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/[\s-]+/g, '');
    if (!/^\d{6}$/.test(rawCode)) {
      throw new TailAgentError('INVALID_LAN_INVITE_INPUT', 'ta:// link must end with a 6-digit code', 400);
    }
    const rawInviteId = parsed.searchParams.get('i');
    const inviteId = rawInviteId && isInviteId(rawInviteId) ? rawInviteId : undefined;
    return {
      kind: 'direct',
      host,
      port,
      endpoint: formatEndpoint(host, port),
      code: rawCode,
      ...(inviteId ? { inviteId } : {}),
    };
  }
  const compact = trimmed.replace(/[\s-]+/g, '');
  if (/^\d{6}$/.test(compact)) {
    return { kind: 'code', code: compact };
  }
  throw new TailAgentError(
    'INVALID_LAN_INVITE_INPUT',
    'Enter either a 6-digit code (e.g. 482 917) or a ta://host:port/code link',
    400,
  );
}
