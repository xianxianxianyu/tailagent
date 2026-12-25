import {
  isAgentToolApprovalDecision,
  isAgentTraceStatus,
  isAgentTraceStepKind,
  isAgentTraceStepStatus,
  isApprovalId,
  isChainId,
  isChallengeId,
  isGuestAgentPolicy,
  isInviteId,
  isKnockId,
  isMemberId,
  isMessageId,
  isPeerId,
  isRecord,
  isRoomId,
  isValidAgentHandle,
  sanitizeAgentExecutionTrace,
  type AgentExecutionTrace,
  type AgentToolApprovalDecision,
  type AgentToolApprovalPayload,
  type AgentTraceStep,
  type ApprovalId,
  type ChainId,
  type ChallengeId,
  type GuestAgentPolicy,
  type InviteId,
  type KnockId,
  type MemberId,
  type MessageId,
  type PeerId,
  type PublicNodeInfo,
  type Room,
  type RoomId,
  type RoomMember,
  type RoomMessage,
  type StealthHelloInfo,
  type StealthHelloInvitePreview,
} from './types.ts';

function readString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

function readNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function readStringArray(obj: Record<string, unknown>, key: string): string[] | undefined {
  const val = obj[key];
  if (!Array.isArray(val)) return undefined;
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== 'string') return undefined;
    out.push(item);
  }
  return out;
}

export function parsePublicNodeInfo(raw: unknown): PublicNodeInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const peerId = raw.peerId;
  const publicKey = readString(raw, 'publicKey');
  const displayName = readString(raw, 'displayName');
  const agentHandle = readString(raw, 'agentHandle');
  const peerPort = readNumber(raw, 'peerPort');
  const endpoints = readStringArray(raw, 'endpoints');
  if (
    !isPeerId(peerId) ||
    !publicKey ||
    !displayName ||
    !agentHandle ||
    !isValidAgentHandle(agentHandle) ||
    peerPort === undefined ||
    !Number.isInteger(peerPort) ||
    peerPort < 1 ||
    peerPort > 65535 ||
    !endpoints ||
    raw.protocolVersion !== 1
  ) {
    return undefined;
  }
  const pluginVersion = raw.pluginVersion;
  if (pluginVersion !== undefined && typeof pluginVersion !== 'string') {
    return undefined;
  }
  const autoMatchSameAccount = raw.autoMatchSameAccount;
  if (autoMatchSameAccount !== undefined && typeof autoMatchSameAccount !== 'boolean') {
    return undefined;
  }
  let tailscale: PublicNodeInfo['tailscale'];
  if (raw.tailscale !== undefined) {
    if (!isRecord(raw.tailscale)) return undefined;
    const nodeId = readString(raw.tailscale, 'nodeId');
    const dnsName = readString(raw.tailscale, 'dnsName');
    const hostName = readString(raw.tailscale, 'hostName');
    const userLogin = readString(raw.tailscale, 'userLogin');
    if (!nodeId || dnsName === undefined || hostName === undefined || userLogin === undefined || raw.tailscale.sameTailnet !== true) {
      return undefined;
    }
    tailscale = { nodeId, dnsName, hostName, userLogin, sameTailnet: true };
  }
  return {
    peerId,
    publicKey,
    displayName,
    agentHandle,
    peerPort,
    endpoints,
    protocolVersion: 1,
    ...(pluginVersion !== undefined ? { pluginVersion } : {}),
    ...(autoMatchSameAccount !== undefined ? { autoMatchSameAccount } : {}),
    ...(tailscale ? { tailscale } : {}),
  };
}

export function parseStealthHelloInfo(raw: unknown): StealthHelloInfo | undefined {
  if (!isRecord(raw) || raw.protocolVersion !== 1 || typeof raw.lanInviteOpen !== 'boolean') {
    return undefined;
  }
  const pluginVersion = raw.pluginVersion;
  if (pluginVersion !== undefined && typeof pluginVersion !== 'string') {
    return undefined;
  }
  let invites: StealthHelloInvitePreview[] | undefined;
  if (raw.invites !== undefined) {
    if (!Array.isArray(raw.invites)) return undefined;
    invites = [];
    for (const item of raw.invites) {
      if (!isRecord(item)) return undefined;
      const inviteId = item.inviteId;
      const roomAlias = readString(item, 'roomAlias');
      const hostAlias = readString(item, 'hostAlias');
      const expiresAt = readNumber(item, 'expiresAt');
      const fingerprint = readString(item, 'fingerprint');
      if (!isInviteId(inviteId) || roomAlias === undefined || hostAlias === undefined || expiresAt === undefined || !fingerprint) {
        return undefined;
      }
      invites.push({ inviteId, roomAlias, hostAlias, expiresAt, fingerprint });
    }
  }
  return {
    protocolVersion: 1,
    ...(pluginVersion !== undefined ? { pluginVersion } : {}),
    lanInviteOpen: raw.lanInviteOpen,
    ...(invites !== undefined ? { invites } : {}),
  };
}

export function parseRoomMember(raw: unknown): RoomMember | undefined {
  if (!isRecord(raw)) return undefined;
  const memberId = raw.memberId;
  const peerId = raw.peerId;
  const kind = raw.kind;
  const handle = readString(raw, 'handle');
  const displayName = readString(raw, 'displayName');
  const joinedAt = readNumber(raw, 'joinedAt');
  if (
    !isMemberId(memberId) ||
    !isPeerId(peerId) ||
    (kind !== 'human' && kind !== 'agent') ||
    !handle ||
    !displayName ||
    joinedAt === undefined
  ) {
    return undefined;
  }
  const rawAccountKey = raw.accountKey;
  if (rawAccountKey !== undefined && (typeof rawAccountKey !== 'string' || !rawAccountKey.trim())) {
    return undefined;
  }
  let devicePeerIds: PeerId[] | undefined;
  if (raw.devicePeerIds !== undefined) {
    if (!Array.isArray(raw.devicePeerIds)) return undefined;
    devicePeerIds = [];
    for (const item of raw.devicePeerIds) {
      if (!isPeerId(item)) return undefined;
      devicePeerIds.push(item);
    }
  }
  const isGuest = raw.isGuest;
  if (isGuest !== undefined && typeof isGuest !== 'boolean') {
    return undefined;
  }
  const guestInviteId = raw.guestInviteId;
  if (guestInviteId !== undefined && !isInviteId(guestInviteId)) {
    return undefined;
  }
  return {
    memberId,
    peerId,
    kind,
    handle,
    displayName,
    joinedAt,
    ...(rawAccountKey !== undefined ? { accountKey: rawAccountKey } : {}),
    ...(devicePeerIds !== undefined ? { devicePeerIds } : {}),
    ...(isGuest !== undefined ? { isGuest } : {}),
    ...(guestInviteId !== undefined ? { guestInviteId } : {}),
  };
}

export function parseRoom(raw: unknown): Room | undefined {
  if (!isRecord(raw)) return undefined;
  const roomId = raw.roomId;
  const name = readString(raw, 'name');
  const ownerPeerId = raw.ownerPeerId;
  const maxHops = readNumber(raw, 'maxHops');
  const nextSeq = readNumber(raw, 'nextSeq');
  const createdAt = readNumber(raw, 'createdAt');
  const updatedAt = readNumber(raw, 'updatedAt');
  const rawBroken = raw.circuitBrokenChainId;
  if (
    !isRoomId(roomId) ||
    !name ||
    !isPeerId(ownerPeerId) ||
    maxHops === undefined ||
    !Number.isInteger(maxHops) ||
    maxHops < 1 ||
    nextSeq === undefined ||
    !Number.isInteger(nextSeq) ||
    nextSeq < 1 ||
    createdAt === undefined ||
    updatedAt === undefined ||
    !Array.isArray(raw.members)
  ) {
    return undefined;
  }
  let circuitBrokenChainId: ChainId | null;
  if (rawBroken === null || rawBroken === undefined) {
    circuitBrokenChainId = null;
  } else if (isChainId(rawBroken)) {
    circuitBrokenChainId = rawBroken;
  } else {
    return undefined;
  }
  let guestAgentPolicy: GuestAgentPolicy = 'approve_on_mention';
  if (raw.guestAgentPolicy !== undefined) {
    if (!isGuestAgentPolicy(raw.guestAgentPolicy)) return undefined;
    guestAgentPolicy = raw.guestAgentPolicy;
  }
  let closedAt: number | null = null;
  if (raw.closedAt !== undefined && raw.closedAt !== null) {
    const num = readNumber(raw, 'closedAt');
    if (num === undefined) return undefined;
    closedAt = num;
  }
  const members: RoomMember[] = [];
  for (const m of raw.members) {
    const parsed = parseRoomMember(m);
    if (!parsed) return undefined;
    members.push(parsed);
  }
  return {
    roomId,
    name,
    ownerPeerId,
    maxHops,
    nextSeq,
    circuitBrokenChainId,
    guestAgentPolicy,
    closedAt,
    createdAt,
    updatedAt,
    members,
  };
}

export function parseAgentExecutionTrace(raw: unknown): AgentExecutionTrace | undefined {
  if (!isRecord(raw)) return undefined;
  const status = raw.status;
  const startedAt = readNumber(raw, 'startedAt');
  const agentMemberId = raw.agentMemberId;
  const agentHandle = readString(raw, 'agentHandle');
  if (
    !isAgentTraceStatus(status) ||
    startedAt === undefined ||
    !isMemberId(agentMemberId) ||
    !agentHandle ||
    !Array.isArray(raw.steps)
  ) {
    return undefined;
  }
  const finishedAt = raw.finishedAt !== undefined ? readNumber(raw, 'finishedAt') : undefined;
  if (raw.finishedAt !== undefined && finishedAt === undefined) return undefined;
  const agentDisplayName = raw.agentDisplayName !== undefined ? readString(raw, 'agentDisplayName') : undefined;
  if (raw.agentDisplayName !== undefined && agentDisplayName === undefined) return undefined;

  const steps: AgentTraceStep[] = [];
  for (const item of raw.steps) {
    if (!isRecord(item)) return undefined;
    const id = readString(item, 'id');
    const kind = item.kind;
    const title = readString(item, 'title');
    const stepStatus = item.status;
    const stepStartedAt = readNumber(item, 'startedAt');
    if (
      !id ||
      !isAgentTraceStepKind(kind) ||
      !title ||
      !isAgentTraceStepStatus(stepStatus) ||
      stepStartedAt === undefined
    ) {
      return undefined;
    }
    const detail = item.detail !== undefined ? readString(item, 'detail') : undefined;
    if (item.detail !== undefined && detail === undefined) return undefined;
    const stepFinishedAt = item.finishedAt !== undefined ? readNumber(item, 'finishedAt') : undefined;
    if (item.finishedAt !== undefined && stepFinishedAt === undefined) return undefined;
    const durationMs = item.durationMs !== undefined ? readNumber(item, 'durationMs') : undefined;
    if (item.durationMs !== undefined && durationMs === undefined) return undefined;

    let approval: AgentToolApprovalPayload | undefined;
    if (item.approval !== undefined) {
      if (!isRecord(item.approval)) return undefined;
      const approvalId = item.approval.approvalId;
      const toolName = readString(item.approval, 'toolName');
      if (!isApprovalId(approvalId) || !toolName) return undefined;
      const command = item.approval.command !== undefined ? readString(item.approval, 'command') : undefined;
      if (item.approval.command !== undefined && command === undefined) return undefined;
      const reason = item.approval.reason !== undefined ? readString(item.approval, 'reason') : undefined;
      if (item.approval.reason !== undefined && reason === undefined) return undefined;
      const sandbox = item.approval.sandbox !== undefined ? readString(item.approval, 'sandbox') : undefined;
      if (item.approval.sandbox !== undefined && sandbox === undefined) return undefined;
      const canApprove = item.approval.canApprove;
      if (canApprove !== undefined && typeof canApprove !== 'boolean') return undefined;
      approval = {
        approvalId,
        toolName,
        ...(command !== undefined ? { command } : {}),
        ...(reason !== undefined ? { reason } : {}),
        ...(sandbox !== undefined ? { sandbox } : {}),
        ...(canApprove !== undefined ? { canApprove } : {}),
      };
    }

    steps.push({
      id,
      kind,
      title,
      ...(detail !== undefined ? { detail } : {}),
      status: stepStatus,
      startedAt: stepStartedAt,
      ...(stepFinishedAt !== undefined ? { finishedAt: stepFinishedAt } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(approval !== undefined ? { approval } : {}),
    });
  }

  return sanitizeAgentExecutionTrace({
    status,
    startedAt,
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    agentMemberId,
    agentHandle,
    ...(agentDisplayName !== undefined ? { agentDisplayName } : {}),
    steps,
  });
}

export function parseRoomMessage(raw: unknown): RoomMessage | undefined {
  if (!isRecord(raw)) return undefined;
  const roomId = raw.roomId;
  const seq = readNumber(raw, 'seq');
  const messageId = raw.messageId;
  const senderMemberId = raw.senderMemberId;
  const senderPeerId = raw.senderPeerId;
  const senderKind = raw.senderKind;
  const senderHandle = readString(raw, 'senderHandle');
  const content = readString(raw, 'content');
  const hop = readNumber(raw, 'hop');
  const maxHops = readNumber(raw, 'maxHops');
  const chainId = raw.chainId;
  const createdAt = readNumber(raw, 'createdAt');
  if (
    !isRoomId(roomId) ||
    seq === undefined ||
    !Number.isInteger(seq) ||
    seq < 1 ||
    !isMessageId(messageId) ||
    !isMemberId(senderMemberId) ||
    !isPeerId(senderPeerId) ||
    (senderKind !== 'human' && senderKind !== 'agent' && senderKind !== 'system') ||
    !senderHandle ||
    content === undefined ||
    !Array.isArray(raw.mentions) ||
    hop === undefined ||
    !Number.isInteger(hop) ||
    hop < 0 ||
    maxHops === undefined ||
    !Number.isInteger(maxHops) ||
    maxHops < 1 ||
    !isChainId(chainId) ||
    createdAt === undefined
  ) {
    return undefined;
  }
  const rawDevicePeerId = raw.senderDevicePeerId;
  if (rawDevicePeerId !== undefined && !isPeerId(rawDevicePeerId)) return undefined;
  const rawDeviceName = raw.senderDeviceName;
  if (rawDeviceName !== undefined && typeof rawDeviceName !== 'string') return undefined;
  let trace: AgentExecutionTrace | undefined;
  if (raw.trace !== undefined) {
    trace = parseAgentExecutionTrace(raw.trace);
    if (!trace) return undefined;
  }
  const mentions: MemberId[] = [];
  for (const m of raw.mentions) {
    if (!isMemberId(m)) return undefined;
    mentions.push(m);
  }
  return {
    roomId,
    seq,
    messageId,
    senderMemberId,
    senderPeerId,
    senderKind,
    senderHandle,
    content,
    mentions,
    hop,
    maxHops,
    chainId,
    createdAt,
    ...(rawDevicePeerId !== undefined ? { senderDevicePeerId: rawDevicePeerId } : {}),
    ...(rawDeviceName !== undefined ? { senderDeviceName: rawDeviceName } : {}),
    ...(trace !== undefined ? { trace } : {}),
  };
}

export type LanChallengeRequest = {
  readonly initiatorPeerId: PeerId;
  readonly initiatorPublicKey: string;
  readonly initiatorDisplayName: string;
  readonly initiatorAgentHandle: string;
  readonly initiatorEndpoints: readonly string[];
  readonly initiatorNonce: string;
};

export function parseLanChallengeRequest(raw: unknown): LanChallengeRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const initiatorPeerId = raw.initiatorPeerId;
  const initiatorPublicKey = readString(raw, 'initiatorPublicKey');
  const initiatorDisplayName = readString(raw, 'initiatorDisplayName');
  const initiatorAgentHandle = readString(raw, 'initiatorAgentHandle');
  const initiatorEndpoints = readStringArray(raw, 'initiatorEndpoints');
  const initiatorNonce = readString(raw, 'initiatorNonce');
  if (
    !isPeerId(initiatorPeerId) ||
    !initiatorPublicKey ||
    !initiatorDisplayName ||
    !initiatorAgentHandle ||
    !isValidAgentHandle(initiatorAgentHandle) ||
    !initiatorEndpoints ||
    !initiatorNonce ||
    initiatorNonce.length < 16
  ) {
    return undefined;
  }
  return {
    initiatorPeerId,
    initiatorPublicKey,
    initiatorDisplayName,
    initiatorAgentHandle,
    initiatorEndpoints,
    initiatorNonce,
  };
}

export type LanCompleteRequest = {
  readonly challengeId: ChallengeId;
  readonly initiatorPeerId: PeerId;
  readonly codeProof: string;
  readonly signature: string;
};

export function parseLanCompleteRequest(raw: unknown): LanCompleteRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const challengeId = raw.challengeId;
  const initiatorPeerId = raw.initiatorPeerId;
  const codeProof = readString(raw, 'codeProof');
  const signature = readString(raw, 'signature');
  if (!isChallengeId(challengeId) || !isPeerId(initiatorPeerId) || !codeProof || !signature) {
    return undefined;
  }
  return { challengeId, initiatorPeerId, codeProof, signature };
}

export type TailnetMatchRequest = {
  readonly peerId: PeerId;
  readonly publicKey: string;
  readonly displayName: string;
  readonly agentHandle: string;
  readonly peerPort?: number;
  readonly endpoints: readonly string[];
  readonly timestamp: number;
  readonly nonce: string;
  readonly explicitApproval: boolean;
  readonly signature: string;
};

export function parseTailnetMatchRequest(raw: unknown): TailnetMatchRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const peerId = raw.peerId;
  const publicKey = readString(raw, 'publicKey');
  const displayName = readString(raw, 'displayName');
  const agentHandle = readString(raw, 'agentHandle');
  const rawPeerPort = raw.peerPort;
  const endpoints = readStringArray(raw, 'endpoints');
  const timestamp = readNumber(raw, 'timestamp');
  const nonce = readString(raw, 'nonce');
  const signature = readString(raw, 'signature');
  if (
    rawPeerPort !== undefined &&
    (typeof rawPeerPort !== 'number' || !Number.isInteger(rawPeerPort) || rawPeerPort < 1 || rawPeerPort > 65535)
  ) {
    return undefined;
  }
  if (
    !isPeerId(peerId) ||
    !publicKey ||
    !displayName ||
    !agentHandle ||
    !isValidAgentHandle(agentHandle) ||
    !endpoints ||
    timestamp === undefined ||
    !nonce ||
    nonce.length < 16 ||
    typeof raw.explicitApproval !== 'boolean' ||
    !signature
  ) {
    return undefined;
  }
  return {
    peerId,
    publicKey,
    displayName,
    agentHandle,
    ...(rawPeerPort !== undefined ? { peerPort: rawPeerPort } : {}),
    endpoints,
    timestamp,
    nonce,
    explicitApproval: raw.explicitApproval,
    signature,
  };
}

export type RoomInviteChallengeRequest = {
  readonly inviteId?: InviteId;
  readonly guestPeerId: PeerId;
  readonly guestPublicKey: string;
  readonly guestDisplayName: string;
  readonly guestAgentHandle: string;
  readonly guestEndpoints: readonly string[];
  readonly guestNonce: string;
};

export function parseRoomInviteChallengeRequest(raw: unknown): RoomInviteChallengeRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const rawInviteId = raw.inviteId;
  if (rawInviteId !== undefined && !isInviteId(rawInviteId)) return undefined;
  const guestPeerId = raw.guestPeerId;
  const guestPublicKey = readString(raw, 'guestPublicKey');
  const guestDisplayName = readString(raw, 'guestDisplayName');
  const guestAgentHandle = readString(raw, 'guestAgentHandle');
  const guestEndpoints = readStringArray(raw, 'guestEndpoints');
  const guestNonce = readString(raw, 'guestNonce');
  if (
    !isPeerId(guestPeerId) ||
    !guestPublicKey ||
    !guestDisplayName ||
    !guestAgentHandle ||
    !isValidAgentHandle(guestAgentHandle) ||
    !guestEndpoints ||
    !guestNonce ||
    guestNonce.length < 16
  ) {
    return undefined;
  }
  return {
    ...(rawInviteId !== undefined ? { inviteId: rawInviteId } : {}),
    guestPeerId,
    guestPublicKey,
    guestDisplayName,
    guestAgentHandle,
    guestEndpoints,
    guestNonce,
  };
}

export type RoomInviteProofItem = {
  readonly inviteId: InviteId;
  readonly codeProof: string;
  readonly signature: string;
};

export type RoomInviteCompleteRequest = {
  readonly challengeId: ChallengeId;
  readonly guestPeerId: PeerId;
  readonly proofs: readonly RoomInviteProofItem[];
};

export function parseRoomInviteCompleteRequest(raw: unknown): RoomInviteCompleteRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const challengeId = raw.challengeId;
  const guestPeerId = raw.guestPeerId;
  if (!isChallengeId(challengeId) || !isPeerId(guestPeerId) || !Array.isArray(raw.proofs) || raw.proofs.length === 0) {
    return undefined;
  }
  const proofs: RoomInviteProofItem[] = [];
  for (const item of raw.proofs) {
    if (!isRecord(item)) return undefined;
    const inviteId = item.inviteId;
    const codeProof = readString(item, 'codeProof');
    const signature = readString(item, 'signature');
    if (!isInviteId(inviteId) || !codeProof || !signature) return undefined;
    proofs.push({ inviteId, codeProof, signature });
  }
  return { challengeId, guestPeerId, proofs };
}

export type RoomKnockStatusRequest = {
  readonly knockId: KnockId;
  readonly guestPeerId: PeerId;
  readonly timestamp: number;
  readonly signature: string;
  readonly waitMs?: number;
};

export function parseRoomKnockStatusRequest(raw: unknown): RoomKnockStatusRequest | undefined {
  if (!isRecord(raw)) return undefined;
  const knockId = raw.knockId;
  const guestPeerId = raw.guestPeerId;
  const timestamp = readNumber(raw, 'timestamp');
  const signature = readString(raw, 'signature');
  const waitMs = readNumber(raw, 'waitMs');
  if (!isKnockId(knockId) || !isPeerId(guestPeerId) || timestamp === undefined || !signature) {
    return undefined;
  }
  return {
    knockId,
    guestPeerId,
    timestamp,
    signature,
    ...(waitMs !== undefined && waitMs >= 0 ? { waitMs: Math.min(25_000, waitMs) } : {}),
  };
}

export type WsPromotedHostPeer = {
  readonly peerId: PeerId;
  readonly publicKey: string;
  readonly displayName: string;
  readonly agentHandle: string;
  readonly endpoints: readonly string[];
};

export const LOCAL_WS_FEATURES = ['agent-status', 'room-notice', 'agent-trace', 'agent-control', 'task-panel'] as const;

export const KNOWN_WS_FRAME_TYPES = new Set<string>([
  'auth.challenge',
  'auth.response',
  'auth.ok',
  'ping',
  'pong',
  'peer.dismatched',
  'room.sync',
  'room.message',
  'room.send',
  'room.ack',
  'room.member_removed',
  'room.closed',
  'room.guest_promoted',
  'room.agent_status',
  'room.agent_stop',
  'room.agent_approval_decide',
  'room.control_ack',
]);

export type WsFrame =
  | {
      readonly type: 'auth.challenge';
      readonly challengeId: ChallengeId;
      readonly serverNonce: string;
      readonly serverPeerId: PeerId;
      readonly features?: readonly string[];
    }
  | {
      readonly type: 'auth.response';
      readonly challengeId: ChallengeId;
      readonly clientPeerId: PeerId;
      readonly clientNonce: string;
      readonly signature: string;
      readonly endpoints: readonly string[];
      readonly scope?: 'trusted' | 'room-guest';
      readonly scopedRoomId?: RoomId;
      readonly features?: readonly string[];
    }
  | {
      readonly type: 'auth.ok';
      readonly serverPeerId: PeerId;
      readonly serverSignature: string;
      readonly features?: readonly string[];
    }
  | { readonly type: 'ping'; readonly ts: number }
  | { readonly type: 'pong'; readonly ts: number }
  | { readonly type: 'peer.dismatched'; readonly peerId: PeerId; readonly reason: string }
  | { readonly type: 'room.sync'; readonly room: Room; readonly messages: readonly RoomMessage[] }
  | { readonly type: 'room.message'; readonly message: RoomMessage }
  | {
      readonly type: 'room.send';
      readonly requestId: string;
      readonly roomId: RoomId;
      readonly senderKind: 'human' | 'agent' | 'system';
      readonly content: string;
      readonly chainId?: ChainId;
      readonly hop?: number;
      readonly messageId: MessageId;
      readonly trace?: AgentExecutionTrace;
    }
  | { readonly type: 'room.ack'; readonly requestId: string; readonly ok: true; readonly message: RoomMessage }
  | { readonly type: 'room.ack'; readonly requestId: string; readonly ok: false; readonly error: string }
  | { readonly type: 'room.member_removed'; readonly roomId: RoomId; readonly peerId: PeerId; readonly notice?: RoomMessage }
  | { readonly type: 'room.closed'; readonly roomId: RoomId; readonly reason: string }
  | { readonly type: 'room.guest_promoted'; readonly roomId: RoomId; readonly hostPeer: WsPromotedHostPeer }
  | {
      readonly type: 'room.agent_status';
      readonly roomId: RoomId;
      readonly agentMemberId: MemberId;
      readonly agentHandle: string;
      readonly status: 'working' | 'idle';
      readonly startedAt: number;
      readonly phase?: string;
      readonly trace?: AgentExecutionTrace;
    }
  | {
      readonly type: 'room.agent_stop';
      readonly requestId: string;
      readonly roomId: RoomId;
      readonly agentMemberId?: MemberId;
    }
  | {
      readonly type: 'room.agent_approval_decide';
      readonly requestId: string;
      readonly roomId: RoomId;
      readonly agentMemberId: MemberId;
      readonly approvalId: ApprovalId;
      readonly decision: AgentToolApprovalDecision;
    }
  | {
      readonly type: 'room.control_ack';
      readonly requestId: string;
      readonly ok: true;
      readonly status?: string;
    }
  | {
      readonly type: 'room.control_ack';
      readonly requestId: string;
      readonly ok: false;
      readonly code: string;
      readonly statusCode: number;
      readonly error: string;
    };

export function parseWsFrame(raw: unknown): WsFrame | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string') return undefined;
  switch (raw.type) {
    case 'auth.challenge': {
      const challengeId = raw.challengeId;
      const serverNonce = readString(raw, 'serverNonce');
      const serverPeerId = raw.serverPeerId;
      const features = raw.features !== undefined ? readStringArray(raw, 'features') : undefined;
      if (!isChallengeId(challengeId) || !serverNonce || !isPeerId(serverPeerId)) return undefined;
      if (raw.features !== undefined && !features) return undefined;
      return {
        type: 'auth.challenge',
        challengeId,
        serverNonce,
        serverPeerId,
        ...(features ? { features } : {}),
      };
    }
    case 'auth.response': {
      const challengeId = raw.challengeId;
      const clientPeerId = raw.clientPeerId;
      const clientNonce = readString(raw, 'clientNonce');
      const signature = readString(raw, 'signature');
      const endpoints = readStringArray(raw, 'endpoints') ?? [];
      const features = raw.features !== undefined ? readStringArray(raw, 'features') : undefined;
      if (!isChallengeId(challengeId) || !isPeerId(clientPeerId) || !clientNonce || !signature) return undefined;
      if (raw.features !== undefined && !features) return undefined;
      const rawScope = raw.scope;
      if (rawScope !== undefined && rawScope !== 'trusted' && rawScope !== 'room-guest') return undefined;
      const rawScopedRoomId = raw.scopedRoomId;
      if (rawScopedRoomId !== undefined && !isRoomId(rawScopedRoomId)) return undefined;
      if (rawScope === 'room-guest' && !rawScopedRoomId) return undefined;
      return {
        type: 'auth.response',
        challengeId,
        clientPeerId,
        clientNonce,
        signature,
        endpoints,
        ...(rawScope !== undefined ? { scope: rawScope } : {}),
        ...(rawScopedRoomId !== undefined ? { scopedRoomId: rawScopedRoomId } : {}),
        ...(features ? { features } : {}),
      };
    }
    case 'auth.ok': {
      const serverPeerId = raw.serverPeerId;
      const serverSignature = readString(raw, 'serverSignature');
      const features = raw.features !== undefined ? readStringArray(raw, 'features') : undefined;
      if (!isPeerId(serverPeerId) || !serverSignature) return undefined;
      if (raw.features !== undefined && !features) return undefined;
      return {
        type: 'auth.ok',
        serverPeerId,
        serverSignature,
        ...(features ? { features } : {}),
      };
    }
    case 'ping': {
      const ts = readNumber(raw, 'ts');
      return ts === undefined ? undefined : { type: 'ping', ts };
    }
    case 'pong': {
      const ts = readNumber(raw, 'ts');
      return ts === undefined ? undefined : { type: 'pong', ts };
    }
    case 'peer.dismatched': {
      const peerId = raw.peerId;
      const reason = readString(raw, 'reason') ?? 'dismatched';
      if (!isPeerId(peerId)) return undefined;
      return { type: 'peer.dismatched', peerId, reason };
    }
    case 'room.sync': {
      const room = parseRoom(raw.room);
      if (!room || !Array.isArray(raw.messages)) return undefined;
      const messages: RoomMessage[] = [];
      for (const m of raw.messages) {
        const parsed = parseRoomMessage(m);
        if (!parsed) return undefined;
        messages.push(parsed);
      }
      return { type: 'room.sync', room, messages };
    }
    case 'room.message': {
      const message = parseRoomMessage(raw.message);
      return message ? { type: 'room.message', message } : undefined;
    }
    case 'room.send': {
      const requestId = readString(raw, 'requestId');
      const roomId = raw.roomId;
      const senderKind = raw.senderKind;
      const content = readString(raw, 'content');
      const messageId = raw.messageId;
      if (
        !requestId ||
        !isRoomId(roomId) ||
        (senderKind !== 'human' && senderKind !== 'agent' && senderKind !== 'system') ||
        content === undefined ||
        !isMessageId(messageId)
      ) {
        return undefined;
      }
      const rawChain = raw.chainId;
      const hop = readNumber(raw, 'hop');
      if (rawChain !== undefined && !isChainId(rawChain)) return undefined;
      if (hop !== undefined && (!Number.isInteger(hop) || hop < 0)) return undefined;
      let trace: AgentExecutionTrace | undefined;
      if (raw.trace !== undefined) {
        trace = parseAgentExecutionTrace(raw.trace);
        if (!trace) return undefined;
      }
      return {
        type: 'room.send',
        requestId,
        roomId,
        senderKind,
        content,
        messageId,
        ...(rawChain !== undefined ? { chainId: rawChain } : {}),
        ...(hop !== undefined ? { hop } : {}),
        ...(trace !== undefined ? { trace } : {}),
      };
    }
    case 'room.ack': {
      const requestId = readString(raw, 'requestId');
      if (!requestId || typeof raw.ok !== 'boolean') return undefined;
      if (raw.ok) {
        const message = parseRoomMessage(raw.message);
        return message ? { type: 'room.ack', requestId, ok: true, message } : undefined;
      }
      const error = readString(raw, 'error') ?? 'unknown error';
      return { type: 'room.ack', requestId, ok: false, error };
    }
    case 'room.member_removed': {
      const roomId = raw.roomId;
      const peerId = raw.peerId;
      if (!isRoomId(roomId) || !isPeerId(peerId)) return undefined;
      let notice: RoomMessage | undefined;
      if (raw.notice !== undefined) {
        notice = parseRoomMessage(raw.notice);
        if (!notice) return undefined;
      }
      return { type: 'room.member_removed', roomId, peerId, ...(notice ? { notice } : {}) };
    }
    case 'room.closed': {
      const roomId = raw.roomId;
      const reason = readString(raw, 'reason') ?? 'closed';
      if (!isRoomId(roomId)) return undefined;
      return { type: 'room.closed', roomId, reason };
    }
    case 'room.guest_promoted': {
      const roomId = raw.roomId;
      const hostPeer = raw.hostPeer;
      if (!isRoomId(roomId) || !isRecord(hostPeer)) return undefined;
      const peerId = hostPeer.peerId;
      const publicKey = readString(hostPeer, 'publicKey');
      const displayName = readString(hostPeer, 'displayName');
      const agentHandle = readString(hostPeer, 'agentHandle');
      const endpoints = readStringArray(hostPeer, 'endpoints');
      if (
        !isPeerId(peerId) ||
        !publicKey ||
        !displayName ||
        !agentHandle ||
        !isValidAgentHandle(agentHandle) ||
        !endpoints
      ) {
        return undefined;
      }
      return {
        type: 'room.guest_promoted',
        roomId,
        hostPeer: { peerId, publicKey, displayName, agentHandle, endpoints },
      };
    }
    case 'room.agent_status': {
      const roomId = raw.roomId;
      const agentMemberId = raw.agentMemberId;
      const agentHandle = readString(raw, 'agentHandle');
      const status = raw.status;
      const startedAt = readNumber(raw, 'startedAt');
      if (
        !isRoomId(roomId) ||
        !isMemberId(agentMemberId) ||
        !agentHandle ||
        (status !== 'working' && status !== 'idle') ||
        startedAt === undefined
      ) {
        return undefined;
      }
      let phase: string | undefined;
      if (raw.phase !== undefined) {
        if (typeof raw.phase !== 'string') return undefined;
        const trimmed = raw.phase.trim().slice(0, 80);
        if (trimmed) phase = trimmed;
      }
      let trace: AgentExecutionTrace | undefined;
      if (raw.trace !== undefined) {
        trace = parseAgentExecutionTrace(raw.trace);
        if (!trace) return undefined;
      }
      return {
        type: 'room.agent_status',
        roomId,
        agentMemberId,
        agentHandle,
        status,
        startedAt,
        ...(phase !== undefined ? { phase } : {}),
        ...(trace !== undefined ? { trace } : {}),
      };
    }
    case 'room.agent_stop': {
      const requestId = readString(raw, 'requestId');
      const roomId = raw.roomId;
      const agentMemberId = raw.agentMemberId;
      if (!requestId || !isRoomId(roomId)) return undefined;
      if (agentMemberId !== undefined && !isMemberId(agentMemberId)) return undefined;
      return {
        type: 'room.agent_stop',
        requestId,
        roomId,
        ...(agentMemberId !== undefined ? { agentMemberId } : {}),
      };
    }
    case 'room.agent_approval_decide': {
      const requestId = readString(raw, 'requestId');
      const roomId = raw.roomId;
      const agentMemberId = raw.agentMemberId;
      const approvalId = raw.approvalId;
      const decision = raw.decision;
      if (
        !requestId ||
        !isRoomId(roomId) ||
        !isMemberId(agentMemberId) ||
        !isApprovalId(approvalId) ||
        !isAgentToolApprovalDecision(decision)
      ) {
        return undefined;
      }
      return {
        type: 'room.agent_approval_decide',
        requestId,
        roomId,
        agentMemberId,
        approvalId,
        decision,
      };
    }
    case 'room.control_ack': {
      const requestId = readString(raw, 'requestId');
      if (!requestId || typeof raw.ok !== 'boolean') return undefined;
      if (raw.ok) {
        const status = raw.status !== undefined ? readString(raw, 'status') : undefined;
        if (raw.status !== undefined && status === undefined) return undefined;
        return {
          type: 'room.control_ack',
          requestId,
          ok: true,
          ...(status !== undefined ? { status } : {}),
        };
      }
      const code = readString(raw, 'code') ?? 'CONTROL_REJECTED';
      const statusCode = readNumber(raw, 'statusCode') ?? 403;
      const error = readString(raw, 'error') ?? 'control request rejected';
      return {
        type: 'room.control_ack',
        requestId,
        ok: false,
        code,
        statusCode: Math.floor(statusCode),
        error,
      };
    }
    default:
      return undefined;
  }
}
