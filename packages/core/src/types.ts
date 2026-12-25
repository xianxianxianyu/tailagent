export type PeerId = string & { readonly __brand: 'PeerId' };
export type RoomId = string & { readonly __brand: 'RoomId' };
export type MessageId = string & { readonly __brand: 'MessageId' };
export type MemberId = string & { readonly __brand: 'MemberId' };
export type ChainId = string & { readonly __brand: 'ChainId' };
export type ChallengeId = string & { readonly __brand: 'ChallengeId' };

const PEER_ID_PATTERN = /^ta_[A-Za-z0-9_-]{16,44}$/;
const ROOM_ID_PATTERN = /^rm_[A-Za-z0-9_-]{8,64}$/;
const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9_-]{8,64}$/;
const MEMBER_ID_PATTERN = /^mb_[A-Za-z0-9_.:-]{4,96}$/;
const CHAIN_ID_PATTERN = /^ch_[A-Za-z0-9_-]{8,64}$/;
const CHALLENGE_ID_PATTERN = /^clg_[A-Za-z0-9_-]{8,64}$/;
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
}

export interface Room {
  readonly roomId: RoomId;
  readonly name: string;
  readonly ownerPeerId: PeerId;
  readonly maxHops: number;
  readonly nextSeq: number;
  readonly circuitBrokenChainId: ChainId | null;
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
  | { readonly type: 'room.circuit_breaker'; readonly roomId: RoomId; readonly chainId: ChainId; readonly hop: number; readonly maxHops: number };

export interface TailAgentStateSnapshot {
  readonly self: PublicNodeInfo;
  readonly tailnet: {
    readonly available: boolean;
    readonly backendState: string;
    readonly error?: string;
    readonly autoMatchSameAccount: boolean;
  };
  readonly discovered: readonly DiscoveredPeer[];
  readonly pendingMatches: readonly PendingMatchRequest[];
  readonly peers: readonly MatchedPeer[];
  readonly tombstones: readonly DismatchTombstone[];
  readonly activeCodes: readonly PairingCodeRecord[];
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
