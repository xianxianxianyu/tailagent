import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { derivePeerId, isValidPublicKeyBase64, verifyEd25519Signature, type LocalIdentity } from './identity.ts';
import type { RoomInviteProofItem } from './protocol.ts';
import type { TailAgentStorage } from './storage.ts';
import {
  canonicalJson,
  formatEndpoint,
  formatTaShareLink,
  isTailscaleIp,
  normalizeRemoteIp,
  parseChallengeId,
  parseEndpoint,
  parseInviteId,
  sanitizePublicAlias,
  TailAgentError,
  type ChallengeId,
  type GuestAgentPolicy,
  type InviteId,
  type KnockId,
  type MatchedPeer,
  type PairingCodeRecord,
  type PeerId,
  type PendingMatchRequest,
  type Room,
  type RoomId,
  type RoomInviteRecord,
  type TailscaleWhoIsResult,
  type TrustSource,
} from './types.ts';

interface InternalPairingCode {
  code: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
  maxAttempts: number;
  used: boolean;
}

interface PendingLanChallenge {
  challengeId: ChallengeId;
  serverNonce: string;
  initiatorNonce: string;
  initiatorPeerId: PeerId;
  initiatorPublicKey: string;
  initiatorDisplayName: string;
  initiatorAgentHandle: string;
  initiatorEndpoints: readonly string[];
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

interface PendingRoomInviteChallenge {
  challengeId: ChallengeId;
  serverNonce: string;
  guestNonce: string;
  guestPeerId: PeerId;
  guestPublicKey: string;
  guestDisplayName: string;
  guestAgentHandle: string;
  guestEndpoints: readonly string[];
  candidateInviteIds: readonly InviteId[];
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
}

export interface RoomInviteBindingInput {
  readonly challengeId: ChallengeId;
  readonly inviteId: InviteId;
  readonly serverNonce: string;
  readonly guestNonce: string;
  readonly guestPeerId: PeerId;
  readonly guestPublicKey: string;
  readonly hostPeerId: PeerId;
  readonly hostPublicKey: string;
}

export function buildRoomInviteBindingMaterial(input: RoomInviteBindingInput): string {
  return canonicalJson({
    v: 1,
    purpose: 'tailagent-room-invite',
    challengeId: input.challengeId,
    inviteId: input.inviteId,
    serverNonce: input.serverNonce,
    guestNonce: input.guestNonce,
    guestPeerId: input.guestPeerId,
    guestPublicKey: input.guestPublicKey,
    hostPeerId: input.hostPeerId,
    hostPublicKey: input.hostPublicKey,
  });
}

export function computeRoomInviteCodeProof(code: string, bindingMaterial: string): string {
  return createHmac('sha256', `tailagent-room-invite:${code}`).update(bindingMaterial, 'utf8').digest('base64');
}

export function computeRoomInviteHostProof(code: string, bindingMaterial: string): string {
  return createHmac('sha256', `tailagent-room-invite-ack:${code}`).update(bindingMaterial, 'utf8').digest('base64');
}

export function buildKnockStatusPayload(input: {
  readonly knockId: KnockId;
  readonly guestPeerId: PeerId;
  readonly timestamp: number;
}): string {
  return canonicalJson({
    v: 1,
    purpose: 'tailagent-knock-status',
    knockId: input.knockId,
    guestPeerId: input.guestPeerId,
    timestamp: input.timestamp,
  });
}

export interface LanBindingInput {
  readonly challengeId: ChallengeId;
  readonly serverNonce: string;
  readonly initiatorNonce: string;
  readonly initiatorPeerId: PeerId;
  readonly initiatorPublicKey: string;
  readonly hostPeerId: PeerId;
  readonly hostPublicKey: string;
}

export function buildLanBindingMaterial(input: LanBindingInput): string {
  return canonicalJson({
    v: 1,
    purpose: 'tailagent-lan-pair',
    challengeId: input.challengeId,
    serverNonce: input.serverNonce,
    initiatorNonce: input.initiatorNonce,
    initiatorPeerId: input.initiatorPeerId,
    initiatorPublicKey: input.initiatorPublicKey,
    hostPeerId: input.hostPeerId,
    hostPublicKey: input.hostPublicKey,
  });
}

export function computeLanCodeProof(code: string, bindingMaterial: string): string {
  return createHmac('sha256', `tailagent-code:${code}`).update(bindingMaterial, 'utf8').digest('base64');
}

export function computeLanHostProof(code: string, bindingMaterial: string): string {
  return createHmac('sha256', `tailagent-code-ack:${code}`).update(bindingMaterial, 'utf8').digest('base64');
}

export function buildTailnetMatchPayload(input: {
  readonly peerId: PeerId;
  readonly publicKey: string;
  readonly timestamp: number;
  readonly nonce: string;
  readonly explicitApproval: boolean;
}): string {
  return canonicalJson({
    v: 1,
    purpose: 'tailagent-tailnet-match',
    peerId: input.peerId,
    publicKey: input.publicKey,
    timestamp: input.timestamp,
    nonce: input.nonce,
    explicitApproval: input.explicitApproval,
  });
}

function constantTimeBase64Equals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

const DEFAULT_MAX_ATTEMPTS = 5;
const CHALLENGE_TTL_MS = 60_000;
const RETAIN_HISTORY_MS = 10 * 60_000;
const TAILNET_TIMESTAMP_WINDOW_MS = 60_000;
const TAILNET_INTENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function tryParseEndpoint(raw: string): { host: string; port: number } | null {
  try {
    return parseEndpoint(raw);
  } catch {
    return null;
  }
}

export function resolveRemotePeerPort(input: {
  readonly peerPort?: number;
  readonly endpoints: readonly string[];
  readonly remoteIp?: string;
}): number {
  if (
    input.peerPort !== undefined &&
    Number.isInteger(input.peerPort) &&
    input.peerPort >= 1 &&
    input.peerPort <= 65535
  ) {
    return input.peerPort;
  }
  const normalizedRemote = normalizeRemoteIp(input.remoteIp);
  const parsed = input.endpoints
    .map((ep) => tryParseEndpoint(ep))
    .filter((item): item is { host: string; port: number } => item !== null);
  if (normalizedRemote) {
    const matchingRemote = parsed.find((ep) => normalizeRemoteIp(ep.host) === normalizedRemote);
    if (matchingRemote) return matchingRemote.port;
  }
  const matchingTailscale = parsed.find((ep) => isTailscaleIp(ep.host));
  if (matchingTailscale) return matchingTailscale.port;
  if (parsed[0]) return parsed[0].port;
  return 7420;
}

export function selectPreferredTailnetEndpoints(input: {
  readonly remoteIp?: string;
  readonly peerPort?: number;
  readonly endpoints: readonly string[];
  readonly fallbackEndpoint?: string;
  readonly whoIs: TailscaleWhoIsResult;
}): { readonly preferredEndpoint: string; readonly endpoints: string[] } {
  const normalizedRemoteIp = normalizeRemoteIp(input.remoteIp);
  const resolvedPort = resolveRemotePeerPort({
    ...(input.peerPort !== undefined ? { peerPort: input.peerPort } : {}),
    endpoints: input.endpoints,
    ...(normalizedRemoteIp ? { remoteIp: normalizedRemoteIp } : {}),
  });

  const tailscaleEndpoints = input.endpoints.filter((ep) => {
    const parsed = tryParseEndpoint(ep);
    return parsed !== null && isTailscaleIp(parsed.host);
  });

  let preferredEndpoint: string;
  if (normalizedRemoteIp) {
    preferredEndpoint = formatEndpoint(normalizedRemoteIp, resolvedPort);
  } else {
    const whoIsTsIpv4 = input.whoIs.addresses.find((ip) => isTailscaleIp(ip) && !normalizeRemoteIp(ip).includes(':'));
    const whoIsTsAny = whoIsTsIpv4 ?? input.whoIs.addresses.find((ip) => isTailscaleIp(ip));
    if (whoIsTsAny) {
      preferredEndpoint = formatEndpoint(normalizeRemoteIp(whoIsTsAny), resolvedPort);
    } else if (tailscaleEndpoints[0]) {
      preferredEndpoint = tailscaleEndpoints[0];
    } else if (input.endpoints[0]) {
      preferredEndpoint = input.endpoints[0];
    } else if (input.fallbackEndpoint) {
      preferredEndpoint = input.fallbackEndpoint;
    } else {
      preferredEndpoint = formatEndpoint('127.0.0.1', resolvedPort);
    }
  }

  const merged = [
    ...new Set([
      preferredEndpoint,
      ...tailscaleEndpoints,
      ...input.endpoints,
      ...(input.fallbackEndpoint ? [input.fallbackEndpoint] : []),
    ]),
  ];
  return { preferredEndpoint, endpoints: merged };
}

export class PairingManager {
  private readonly identity: LocalIdentity;
  private readonly storage: TailAgentStorage;
  private readonly defaultTtlMs: number;
  private readonly tailnetAutoMatchSameAccount: boolean;
  private readonly now: () => number;
  private readonly codes: InternalPairingCode[] = [];
  private readonly challenges = new Map<ChallengeId, PendingLanChallenge>();
  private readonly inviteChallenges = new Map<ChallengeId, PendingRoomInviteChallenge>();
  private readonly seenTailnetNonces = new Map<string, number>();

  constructor(options: {
    readonly identity: LocalIdentity;
    readonly storage: TailAgentStorage;
    readonly defaultTtlMs?: number;
    readonly tailnetAutoMatchSameAccount?: boolean;
    readonly now?: () => number;
  }) {
    this.identity = options.identity;
    this.storage = options.storage;
    this.defaultTtlMs = options.defaultTtlMs ?? 60_000;
    this.tailnetAutoMatchSameAccount = options.tailnetAutoMatchSameAccount ?? true;
    this.now = options.now ?? Date.now;
  }

  private prune(): void {
    const nowMs = this.now();
    const historyCutoff = nowMs - RETAIN_HISTORY_MS;
    for (let i = this.codes.length - 1; i >= 0; i--) {
      const entry = this.codes[i];
      if (entry && entry.expiresAt < historyCutoff) {
        this.codes.splice(i, 1);
      }
    }
    for (const [id, ch] of this.challenges) {
      if (ch.expiresAt < historyCutoff) {
        this.challenges.delete(id);
      }
    }
    for (const [id, ch] of this.inviteChallenges) {
      if (ch.expiresAt < historyCutoff) {
        this.inviteChallenges.delete(id);
      }
    }
    for (const [nonce, expiresAt] of this.seenTailnetNonces) {
      if (expiresAt < nowMs) {
        this.seenTailnetNonces.delete(nonce);
      }
    }
    this.storage.pruneExpiredTailnetIntents(nowMs);
  }

  listActiveCodes(): PairingCodeRecord[] {
    this.prune();
    const nowMs = this.now();
    return this.codes
      .filter((c) => !c.used && c.expiresAt > nowMs && c.attempts < c.maxAttempts)
      .map((c) => ({
        code: c.code,
        createdAt: c.createdAt,
        expiresAt: c.expiresAt,
        attempts: c.attempts,
        maxAttempts: c.maxAttempts,
        used: c.used,
      }));
  }

  createPairingCode(ttlMs?: number): PairingCodeRecord {
    this.prune();
    const nowMs = this.now();
    const effectiveTtl = ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs >= 1000 ? ttlMs : this.defaultTtlMs;
    let code = '';
    for (let i = 0; i < 10; i++) {
      const candidate = randomInt(0, 1_000_000).toString().padStart(6, '0');
      const duplicate = this.codes.some((c) => c.code === candidate && !c.used && c.expiresAt > nowMs);
      if (!duplicate) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    }
    const record: InternalPairingCode = {
      code,
      createdAt: nowMs,
      expiresAt: nowMs + effectiveTtl,
      attempts: 0,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      used: false,
    };
    this.codes.push(record);
    return { ...record };
  }

  recordLocalTailnetIntent(peerOrNodeId: string): void {
    const nowMs = this.now();
    this.storage.upsertTailnetIntent(peerOrNodeId, nowMs, nowMs + TAILNET_INTENT_TTL_MS);
  }

  clearLocalTailnetIntent(peerOrNodeId: string): void {
    this.storage.deleteTailnetIntent(peerOrNodeId);
  }

  issueLanChallenge(input: {
    readonly initiatorPeerId: PeerId;
    readonly initiatorPublicKey: string;
    readonly initiatorDisplayName: string;
    readonly initiatorAgentHandle: string;
    readonly initiatorEndpoints: readonly string[];
    readonly initiatorNonce: string;
  }): {
    readonly challengeId: ChallengeId;
    readonly serverNonce: string;
    readonly hostPeerId: PeerId;
    readonly hostPublicKey: string;
    readonly hostDisplayName: string;
    readonly hostAgentHandle: string;
    readonly expiresAt: number;
  } {
    this.prune();
    if (!isValidPublicKeyBase64(input.initiatorPublicKey)) {
      throw new TailAgentError('INVALID_PUBLIC_KEY', 'Initiator Ed25519 public key is invalid', 400);
    }
    const derived = derivePeerId(input.initiatorPublicKey);
    if (derived !== input.initiatorPeerId) {
      throw new TailAgentError('PEER_ID_MISMATCH', 'Initiator peerId does not match publicKey', 400);
    }
    if (derived === this.identity.peerId) {
      throw new TailAgentError('SELF_PAIR_FORBIDDEN', 'Cannot pair a node with itself', 400);
    }

    const nowMs = this.now();
    const challengeId = parseChallengeId(`clg_${randomBytes(12).toString('base64url')}`);
    const serverNonce = randomBytes(24).toString('base64url');
    const expiresAt = nowMs + CHALLENGE_TTL_MS;

    this.challenges.set(challengeId, {
      challengeId,
      serverNonce,
      initiatorNonce: input.initiatorNonce,
      initiatorPeerId: input.initiatorPeerId,
      initiatorPublicKey: input.initiatorPublicKey,
      initiatorDisplayName: input.initiatorDisplayName,
      initiatorAgentHandle: input.initiatorAgentHandle,
      initiatorEndpoints: input.initiatorEndpoints,
      createdAt: nowMs,
      expiresAt,
      consumed: false,
    });

    return {
      challengeId,
      serverNonce,
      hostPeerId: this.identity.peerId,
      hostPublicKey: this.identity.publicKey,
      hostDisplayName: this.identity.displayName,
      hostAgentHandle: this.identity.agentHandle,
      expiresAt,
    };
  }

  completeLanChallenge(input: {
    readonly challengeId: ChallengeId;
    readonly initiatorPeerId: PeerId;
    readonly codeProof: string;
    readonly signature: string;
    readonly fallbackEndpoint: string;
  }): {
    readonly peer: MatchedPeer;
    readonly hostProof: string;
    readonly hostSignature: string;
  } {
    this.prune();
    const nowMs = this.now();
    const challenge = this.challenges.get(input.challengeId);
    if (!challenge) {
      throw new TailAgentError('CHALLENGE_NOT_FOUND', 'Pairing challenge not found or expired', 404);
    }
    if (challenge.consumed) {
      throw new TailAgentError('CHALLENGE_USED', 'Pairing challenge was already used', 409);
    }
    if (challenge.expiresAt <= nowMs) {
      challenge.consumed = true;
      throw new TailAgentError('CHALLENGE_EXPIRED', 'Pairing challenge expired', 410);
    }
    if (challenge.initiatorPeerId !== input.initiatorPeerId) {
      throw new TailAgentError('PEER_ID_MISMATCH', 'Challenge belongs to a different peerId', 403);
    }

    const binding = buildLanBindingMaterial({
      challengeId: challenge.challengeId,
      serverNonce: challenge.serverNonce,
      initiatorNonce: challenge.initiatorNonce,
      initiatorPeerId: challenge.initiatorPeerId,
      initiatorPublicKey: challenge.initiatorPublicKey,
      hostPeerId: this.identity.peerId,
      hostPublicKey: this.identity.publicKey,
    });

    if (!verifyEd25519Signature(challenge.initiatorPublicKey, binding, input.signature)) {
      challenge.consumed = true;
      throw new TailAgentError('INVALID_SIGNATURE', 'Initiator Ed25519 signature verification failed', 403);
    }

    // Check active (unused, unexpired, below max attempts) codes first.
    const activeCodes = this.codes.filter(
      (c) => !c.used && c.expiresAt > nowMs && c.attempts < c.maxAttempts,
    );
    const matchedActive = activeCodes.find((c) =>
      constantTimeBase64Equals(computeLanCodeProof(c.code, binding), input.codeProof),
    );

    if (!matchedActive) {
      // Distinguish used replay and TTL expiry explicitly when matching retained code records.
      const matchedUsed = this.codes.find(
        (c) => c.used && constantTimeBase64Equals(computeLanCodeProof(c.code, binding), input.codeProof),
      );
      if (matchedUsed) {
        challenge.consumed = true;
        throw new TailAgentError('PAIRING_CODE_USED', 'Pairing code has already been used', 409);
      }

      const matchedExpired = this.codes.find(
        (c) => !c.used && c.expiresAt <= nowMs && constantTimeBase64Equals(computeLanCodeProof(c.code, binding), input.codeProof),
      );
      if (matchedExpired) {
        challenge.consumed = true;
        throw new TailAgentError('PAIRING_CODE_EXPIRED', 'Pairing code has expired', 410);
      }

      if (activeCodes.length === 0) {
        const hasAnyExpired = this.codes.some((c) => !c.used && c.expiresAt <= nowMs);
        const hasAnyUsed = this.codes.some((c) => c.used);
        if (hasAnyExpired && !hasAnyUsed) {
          throw new TailAgentError('PAIRING_CODE_EXPIRED', 'No active pairing code; previous code expired', 410);
        }
        throw new TailAgentError('NO_PAIRING_CODE', 'No active 6-digit pairing code available', 409);
      }

      for (const c of activeCodes) {
        c.attempts += 1;
      }
      challenge.consumed = true;
      throw new TailAgentError('INVALID_PAIRING_CODE', 'Invalid 6-digit pairing code', 403);
    }

    // Consume both the challenge and the single-use 6-digit code atomically before pinning trust.
    challenge.consumed = true;
    matchedActive.used = true;

    const endpoints = challenge.initiatorEndpoints.length > 0
      ? [...new Set([...challenge.initiatorEndpoints, input.fallbackEndpoint])]
      : [input.fallbackEndpoint];

    this.storage.clearTombstone(challenge.initiatorPeerId);
    this.storage.deletePendingMatch(challenge.initiatorPeerId);
    const peer = this.storage.upsertPeer({
      peerId: challenge.initiatorPeerId,
      publicKey: challenge.initiatorPublicKey,
      displayName: challenge.initiatorDisplayName,
      agentHandle: challenge.initiatorAgentHandle,
      trustSource: 'lan-code',
      endpoints,
      tailscaleNodeId: null,
      tailscaleLogin: null,
      sameAccount: false,
      matchedAt: nowMs,
      lastSeenAt: nowMs,
    });

    const hostProof = computeLanHostProof(matchedActive.code, binding);
    const hostSignature = this.identity.sign(`${binding}:host:${hostProof}`);
    return { peer, hostProof, hostSignature };
  }

  pinMatchedPeer(input: {
    readonly peerId: PeerId;
    readonly publicKey: string;
    readonly displayName: string;
    readonly agentHandle: string;
    readonly trustSource: TrustSource;
    readonly endpoints: readonly string[];
    readonly tailscaleNodeId?: string | null;
    readonly tailscaleLogin?: string | null;
    readonly sameAccount?: boolean;
  }): MatchedPeer {
    const nowMs = this.now();
    this.storage.clearTombstone(input.peerId, input.tailscaleNodeId ?? null);
    this.storage.deletePendingMatch(input.peerId);
    this.storage.deleteTailnetIntent(input.peerId);
    if (input.tailscaleNodeId) {
      this.storage.deleteTailnetIntent(input.tailscaleNodeId);
    }
    return this.storage.upsertPeer({
      peerId: input.peerId,
      publicKey: input.publicKey,
      displayName: input.displayName,
      agentHandle: input.agentHandle,
      trustSource: input.trustSource,
      endpoints: input.endpoints,
      tailscaleNodeId: input.tailscaleNodeId ?? null,
      tailscaleLogin: input.tailscaleLogin ?? null,
      sameAccount: input.sameAccount ?? false,
      matchedAt: nowMs,
      lastSeenAt: nowMs,
    });
  }

  handleInboundTailnetMatch(input: {
    readonly peerId: PeerId;
    readonly publicKey: string;
    readonly displayName: string;
    readonly agentHandle: string;
    readonly peerPort?: number;
    readonly endpoints: readonly string[];
    readonly remoteIp?: string;
    readonly fallbackEndpoint?: string;
    readonly timestamp: number;
    readonly nonce: string;
    readonly explicitApproval: boolean;
    readonly signature: string;
    readonly whoIs: TailscaleWhoIsResult | null;
  }):
    | { readonly status: 'matched'; readonly peer: MatchedPeer; readonly trustSource: TrustSource; readonly hostSignature: string }
    | { readonly status: 'pending_approval'; readonly request: PendingMatchRequest } {
    this.prune();
    const nowMs = this.now();
    if (!input.whoIs) {
      throw new TailAgentError('TAILNET_WHOIS_FAILED', 'Tailscale WhoIs verification failed for source address', 403);
    }
    if (!isValidPublicKeyBase64(input.publicKey)) {
      throw new TailAgentError('INVALID_PUBLIC_KEY', 'Tailnet peer Ed25519 public key is invalid', 400);
    }
    if (derivePeerId(input.publicKey) !== input.peerId) {
      throw new TailAgentError('PEER_ID_MISMATCH', 'PeerId does not match Ed25519 public key', 400);
    }
    if (input.peerId === this.identity.peerId) {
      throw new TailAgentError('SELF_PAIR_FORBIDDEN', 'Cannot match a node with itself', 400);
    }
    if (Math.abs(nowMs - input.timestamp) > TAILNET_TIMESTAMP_WINDOW_MS) {
      throw new TailAgentError('TIMESTAMP_OUT_OF_WINDOW', 'Tailnet match timestamp expired', 403);
    }
    if (this.seenTailnetNonces.has(input.nonce)) {
      throw new TailAgentError('REPLAY_DETECTED', 'Tailnet match nonce was already seen', 409);
    }

    const payload = buildTailnetMatchPayload({
      peerId: input.peerId,
      publicKey: input.publicKey,
      timestamp: input.timestamp,
      nonce: input.nonce,
      explicitApproval: input.explicitApproval,
    });
    if (!verifyEd25519Signature(input.publicKey, payload, input.signature)) {
      throw new TailAgentError('INVALID_SIGNATURE', 'Tailnet match signature verification failed', 403);
    }
    this.seenTailnetNonces.set(input.nonce, nowMs + TAILNET_TIMESTAMP_WINDOW_MS * 2);

    const tombstone = this.storage.findTombstone(input.peerId, input.whoIs.nodeId);
    const hasLocalIntent =
      this.storage.hasTailnetIntent(input.peerId, nowMs) ||
      this.storage.hasTailnetIntent(input.whoIs.nodeId, nowMs);

    const { preferredEndpoint, endpoints } = selectPreferredTailnetEndpoints({
      ...(input.remoteIp !== undefined ? { remoteIp: input.remoteIp } : {}),
      ...(input.peerPort !== undefined ? { peerPort: input.peerPort } : {}),
      endpoints: input.endpoints,
      ...(input.fallbackEndpoint !== undefined ? { fallbackEndpoint: input.fallbackEndpoint } : {}),
      whoIs: input.whoIs,
    });

    const canAutoMatch =
      !tombstone &&
      input.whoIs.sameAccount &&
      !input.whoIs.sharedPeer &&
      this.tailnetAutoMatchSameAccount;

    // A local tombstone can only be cleared by explicit local intent or approval, never unilaterally by the remote peer.
    const canAccept = hasLocalIntent || canAutoMatch;

    if (!canAccept) {
      const request: PendingMatchRequest = {
        peerId: input.peerId,
        publicKey: input.publicKey,
        displayName: input.displayName,
        agentHandle: input.agentHandle,
        source: 'tailnet',
        endpoint: preferredEndpoint,
        tailscaleNodeId: input.whoIs.nodeId,
        tailscaleLogin: input.whoIs.userLogin,
        sameAccount: input.whoIs.sameAccount,
        sharedPeer: input.whoIs.sharedPeer,
        tombstoned: tombstone !== undefined,
        requestedAt: nowMs,
      };
      this.storage.upsertPendingMatch(request);
      return { status: 'pending_approval', request };
    }

    const trustSource: TrustSource = hasLocalIntent ? 'tailnet-explicit' : 'tailnet-same-account';
    const peer = this.pinMatchedPeer({
      peerId: input.peerId,
      publicKey: input.publicKey,
      displayName: input.displayName,
      agentHandle: input.agentHandle,
      trustSource,
      endpoints,
      tailscaleNodeId: input.whoIs.nodeId,
      tailscaleLogin: input.whoIs.userLogin,
      sameAccount: input.whoIs.sameAccount,
    });
    const hostSignature = this.identity.sign(`${payload}:matched:${this.identity.peerId}:${this.identity.publicKey}`);
    return { status: 'matched', peer, trustSource, hostSignature };
  }

  dismatchPeer(peerId: PeerId, reason = 'user-dismatch'): { removedPeer: MatchedPeer | undefined; tailscaleNodeId: string | null } {
    const existing = this.storage.deletePeer(peerId);
    const pending = this.storage.getPendingMatch(peerId);
    this.storage.deletePendingMatch(peerId);
    this.storage.deleteTailnetIntent(peerId);
    const tailscaleNodeId = existing?.tailscaleNodeId ?? pending?.tailscaleNodeId ?? null;
    if (tailscaleNodeId) {
      this.storage.deleteTailnetIntent(tailscaleNodeId);
    }
    this.storage.writeTombstone({
      peerId,
      tailscaleNodeId,
      dismatchedAt: this.now(),
      reason,
    });
    return { removedPeer: existing, tailscaleNodeId };
  }

  createRoomInvite(input: {
    readonly roomId: RoomId;
    readonly roomName: string;
    readonly shareHost: string;
    readonly sharePort: number;
    readonly ttlMs?: number;
    readonly maxGuests?: number;
    readonly roomAlias?: string;
    readonly hostAlias?: string;
    readonly historyBackfill?: number;
    readonly guestAgentPolicy?: GuestAgentPolicy;
    readonly requireKnock?: boolean;
  }): RoomInviteRecord {
    this.prune();
    const nowMs = this.now();
    const effectiveTtl = input.ttlMs !== undefined && Number.isFinite(input.ttlMs)
      ? Math.max(1000, Math.min(3_600_000, Math.floor(input.ttlMs)))
      : 300_000;
    const maxGuests = input.maxGuests !== undefined && Number.isInteger(input.maxGuests)
      ? Math.max(1, Math.min(10, input.maxGuests))
      : 1;
    const historyBackfill = input.historyBackfill !== undefined && Number.isInteger(input.historyBackfill)
      ? Math.max(0, Math.min(200, input.historyBackfill))
      : 0;
    const guestAgentPolicy: GuestAgentPolicy = input.guestAgentPolicy ?? 'approve_on_mention';
    const requireKnock = input.requireKnock ?? true;
    const roomAlias = sanitizePublicAlias(input.roomAlias ?? input.roomName, 'Room');
    const hostAlias = sanitizePublicAlias(input.hostAlias ?? this.identity.displayName, 'Host');

    const active = this.storage.listRoomInvites({ activeOnly: true, nowMs });
    let code = '';
    for (let i = 0; i < 16; i++) {
      const candidate = randomInt(0, 1_000_000).toString().padStart(6, '0');
      if (!active.some((inv) => inv.code === candidate)) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    }

    const inviteId = parseInviteId(`inv_${randomBytes(12).toString('base64url')}`);
    const shareLink = formatTaShareLink(input.shareHost, input.sharePort, code);
    return this.storage.insertRoomInvite({
      inviteId,
      roomId: input.roomId,
      code,
      roomAlias,
      hostAlias,
      shareLink,
      createdAt: nowMs,
      expiresAt: nowMs + effectiveTtl,
      maxGuests,
      maxFailedAttempts: DEFAULT_MAX_ATTEMPTS,
      historyBackfill,
      guestAgentPolicy,
      requireKnock,
    });
  }

  issueRoomInviteChallenge(input: {
    readonly inviteId?: InviteId;
    readonly guestPeerId: PeerId;
    readonly guestPublicKey: string;
    readonly guestDisplayName: string;
    readonly guestAgentHandle: string;
    readonly guestEndpoints: readonly string[];
    readonly guestNonce: string;
  }): {
    readonly challengeId: ChallengeId;
    readonly serverNonce: string;
    readonly hostPeerId: PeerId;
    readonly hostPublicKey: string;
    readonly candidateInviteIds: readonly InviteId[];
    readonly expiresAt: number;
  } {
    this.prune();
    if (!isValidPublicKeyBase64(input.guestPublicKey)) {
      throw new TailAgentError('INVALID_PUBLIC_KEY', 'Guest Ed25519 public key is invalid', 400);
    }
    const derived = derivePeerId(input.guestPublicKey);
    if (derived !== input.guestPeerId) {
      throw new TailAgentError('PEER_ID_MISMATCH', 'Guest peerId does not match publicKey', 400);
    }
    if (derived === this.identity.peerId) {
      throw new TailAgentError('SELF_JOIN_FORBIDDEN', 'Cannot join your own room as a LAN guest', 400);
    }

    const allInvites = this.storage.listRoomInvites();
    let candidateInviteIds: InviteId[];
    if (input.inviteId) {
      const target = this.storage.getRoomInvite(input.inviteId);
      if (!target) {
        throw new TailAgentError('NO_ACTIVE_INVITE', 'LAN room invite not found', 404);
      }
      candidateInviteIds = [target.inviteId];
    } else {
      const nowMs = this.now();
      const historyCutoff = nowMs - RETAIN_HISTORY_MS;
      const eligible = allInvites.filter(
        (inv) =>
          (inv.revokedAt === null && inv.expiresAt > nowMs && inv.usedCount < inv.maxGuests && inv.failedAttempts < inv.maxFailedAttempts) ||
          inv.expiresAt >= historyCutoff ||
          inv.createdAt >= historyCutoff,
      );
      if (eligible.length === 0) {
        throw new TailAgentError('NO_ACTIVE_INVITE', 'No active LAN room invite is open', 409);
      }
      candidateInviteIds = eligible.map((inv) => inv.inviteId);
    }

    const nowMs = this.now();
    const challengeId = parseChallengeId(`clg_${randomBytes(12).toString('base64url')}`);
    const serverNonce = randomBytes(24).toString('base64url');
    const expiresAt = nowMs + CHALLENGE_TTL_MS;

    this.inviteChallenges.set(challengeId, {
      challengeId,
      serverNonce,
      guestNonce: input.guestNonce,
      guestPeerId: input.guestPeerId,
      guestPublicKey: input.guestPublicKey,
      guestDisplayName: sanitizePublicAlias(input.guestDisplayName, input.guestAgentHandle),
      guestAgentHandle: input.guestAgentHandle,
      guestEndpoints: input.guestEndpoints,
      candidateInviteIds,
      createdAt: nowMs,
      expiresAt,
      consumed: false,
    });

    return {
      challengeId,
      serverNonce,
      hostPeerId: this.identity.peerId,
      hostPublicKey: this.identity.publicKey,
      candidateInviteIds,
      expiresAt,
    };
  }

  completeRoomInviteChallenge(input: {
    readonly challengeId: ChallengeId;
    readonly guestPeerId: PeerId;
    readonly proofs: readonly RoomInviteProofItem[];
    readonly fallbackEndpoint: string;
  }): {
    readonly invite: RoomInviteRecord;
    readonly room: Room;
    readonly guestPeerId: PeerId;
    readonly guestPublicKey: string;
    readonly guestDisplayName: string;
    readonly guestAgentHandle: string;
    readonly guestEndpoints: readonly string[];
    readonly binding: string;
    readonly hostProof: string;
    readonly hostSignature: string;
  } {
    this.prune();
    const nowMs = this.now();
    const challenge = this.inviteChallenges.get(input.challengeId);
    if (!challenge) {
      throw new TailAgentError('CHALLENGE_NOT_FOUND', 'Room invite challenge not found or expired', 404);
    }
    if (challenge.consumed) {
      throw new TailAgentError('CHALLENGE_USED', 'Room invite challenge was already used', 409);
    }
    if (challenge.expiresAt <= nowMs) {
      challenge.consumed = true;
      throw new TailAgentError('CHALLENGE_EXPIRED', 'Room invite challenge expired', 410);
    }
    if (challenge.guestPeerId !== input.guestPeerId) {
      throw new TailAgentError('PEER_ID_MISMATCH', 'Challenge belongs to a different guest peerId', 403);
    }

    const allowedCandidates = new Set(challenge.candidateInviteIds);
    const verifiedProofs: Array<{
      readonly invite: RoomInviteRecord;
      readonly proof: RoomInviteProofItem;
      readonly binding: string;
      readonly codeMatches: boolean;
    }> = [];

    for (const proof of input.proofs) {
      if (!allowedCandidates.has(proof.inviteId)) continue;
      const invite = this.storage.getRoomInvite(proof.inviteId);
      if (!invite) continue;
      const binding = buildRoomInviteBindingMaterial({
        challengeId: challenge.challengeId,
        inviteId: invite.inviteId,
        serverNonce: challenge.serverNonce,
        guestNonce: challenge.guestNonce,
        guestPeerId: challenge.guestPeerId,
        guestPublicKey: challenge.guestPublicKey,
        hostPeerId: this.identity.peerId,
        hostPublicKey: this.identity.publicKey,
      });
      if (!verifyEd25519Signature(challenge.guestPublicKey, binding, proof.signature)) {
        challenge.consumed = true;
        throw new TailAgentError('INVALID_SIGNATURE', 'Guest Ed25519 signature verification failed', 403);
      }
      const codeMatches = constantTimeBase64Equals(
        computeRoomInviteCodeProof(invite.code, binding),
        proof.codeProof,
      );
      verifiedProofs.push({ invite, proof, binding, codeMatches });
    }

    if (verifiedProofs.length === 0) {
      challenge.consumed = true;
      throw new TailAgentError('NO_ACTIVE_INVITE', 'No matching room invite candidate supplied', 409);
    }

    const isActive = (inv: RoomInviteRecord): boolean =>
      inv.revokedAt === null &&
      inv.expiresAt > nowMs &&
      inv.usedCount < inv.maxGuests &&
      inv.failedAttempts < inv.maxFailedAttempts;

    const matchedActive = verifiedProofs.find((item) => item.codeMatches && isActive(item.invite));
    if (!matchedActive) {
      const matchedInactive = verifiedProofs.find((item) => item.codeMatches);
      if (matchedInactive) {
        challenge.consumed = true;
        const inv = matchedInactive.invite;
        if (inv.failedAttempts >= inv.maxFailedAttempts) {
          throw new TailAgentError('INVITE_LOCKED', 'Invite locked after too many failed attempts', 423);
        }
        if (inv.revokedAt !== null) {
          throw new TailAgentError('INVITE_REVOKED', 'Room invite has been revoked', 409);
        }
        if (inv.usedCount >= inv.maxGuests) {
          throw new TailAgentError('INVITE_EXHAUSTED', 'Room invite has reached maximum guests', 409);
        }
        if (inv.expiresAt <= nowMs) {
          throw new TailAgentError('INVITE_EXPIRED', 'Room invite has expired', 410);
        }
      }

      const activeTargets = verifiedProofs.filter((item) => isActive(item.invite));
      challenge.consumed = true;
      if (activeTargets.length === 0) {
        const anyLocked = verifiedProofs.some((item) => item.invite.failedAttempts >= item.invite.maxFailedAttempts);
        if (anyLocked) {
          throw new TailAgentError('INVITE_LOCKED', 'Invite locked after too many failed attempts', 423);
        }
        const anyRevoked = verifiedProofs.some((item) => item.invite.revokedAt !== null);
        if (anyRevoked) {
          throw new TailAgentError('INVITE_REVOKED', 'Room invite has been revoked', 409);
        }
        const anyExhausted = verifiedProofs.some((item) => item.invite.usedCount >= item.invite.maxGuests);
        if (anyExhausted) {
          throw new TailAgentError('INVITE_EXHAUSTED', 'Room invite has reached maximum guests', 409);
        }
        const anyExpired = verifiedProofs.some((item) => item.invite.expiresAt <= nowMs);
        if (anyExpired) {
          throw new TailAgentError('INVITE_EXPIRED', 'Room invite has expired', 410);
        }
        throw new TailAgentError('NO_ACTIVE_INVITE', 'No active LAN room invite available', 409);
      }

      for (const item of activeTargets) {
        this.storage.incrementRoomInviteFailures(item.invite.inviteId);
      }
      throw new TailAgentError('INVALID_INVITE_CODE', 'Invalid 6-digit room invite code', 403);
    }

    const room = this.storage.getRoom(matchedActive.invite.roomId);
    if (!room || room.closedAt !== null) {
      challenge.consumed = true;
      throw new TailAgentError('ROOM_CLOSED', 'Room is closed or no longer exists', 409);
    }

    if (this.storage.hasRevokedGuestGrant(room.roomId, challenge.guestPeerId, matchedActive.invite.inviteId)) {
      challenge.consumed = true;
      throw new TailAgentError('GUEST_REVOKED', 'Guest access to this room was revoked', 403);
    }

    challenge.consumed = true;
    const hostProof = computeRoomInviteHostProof(matchedActive.invite.code, matchedActive.binding);
    const hostSignature = this.identity.sign(`${matchedActive.binding}:host:${hostProof}`);
    const guestEndpoints = challenge.guestEndpoints.length > 0
      ? [...new Set([...challenge.guestEndpoints, input.fallbackEndpoint])]
      : [input.fallbackEndpoint];

    return {
      invite: matchedActive.invite,
      room,
      guestPeerId: challenge.guestPeerId,
      guestPublicKey: challenge.guestPublicKey,
      guestDisplayName: challenge.guestDisplayName,
      guestAgentHandle: challenge.guestAgentHandle,
      guestEndpoints,
      binding: matchedActive.binding,
      hostProof,
      hostSignature,
    };
  }
}
