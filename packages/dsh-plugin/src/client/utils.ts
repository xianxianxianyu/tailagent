import type { DiscoveredPeer, MatchedPeer, Room, RoomMember, RoomMessage, TailAgentStateSnapshot } from '../shared/api.ts';

const AVATAR_TONES = [
  'linear-gradient(135deg, #4f86f7, #345ec9)',
  'linear-gradient(135deg, #2fb380, #1f7a5c)',
  'linear-gradient(135deg, #9b6cf6, #6d40d4)',
  'linear-gradient(135deg, #e08d3c, #b5651d)',
  'linear-gradient(135deg, #e35f7a, #b03a52)',
  'linear-gradient(135deg, #35a7b8, #1f7080)',
] as const;

export function avatarBackground(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length] ?? AVATAR_TONES[0];
}

export function avatarInitials(name: string): string {
  const cleaned = name.replace(/\((?:human|agent)\)/gi, '').trim();
  if (!cleaned) return 'TA';
  const parts = cleaned.split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}`.toUpperCase();
  }
  return cleaned.slice(0, 2).toUpperCase();
}

export function formatShortTime(ts: number): string {
  const date = new Date(ts);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}/${dd} ${hh}:${mm}`;
}

export function formatGutterTime(ts: number): string {
  const date = new Date(ts);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function hasRichMarkdown(content: string): boolean {
  if (/```/.test(content)) return true;
  if (/^\s{0,3}#{1,6}\s+\S/m.test(content)) return true;
  if (/^\s{0,3}>\s+\S/m.test(content)) return true;
  if (/^\s{0,3}(?:[-*+]|\d+\.)\s+\S/m.test(content)) return true;
  if (/^\s*\|.+\|\s*$/m.test(content) && /^\s*\|[\s:-]+\|\s*$/m.test(content)) return true;
  if (/\$\$[\s\S]+?\$\$/.test(content)) return true;
  if (/\[[^\]]+\]\(https?:\/\/[^)]+\)/.test(content)) return true;
  return false;
}

export function getMemberDevicePeerIds(member: RoomMember): readonly string[] {
  if (member.devicePeerIds && member.devicePeerIds.length > 0) {
    return member.devicePeerIds;
  }
  return [member.peerId];
}

export function resolveMessageMember(msg: RoomMessage, room: Room | null): RoomMember | undefined {
  if (!room) return undefined;
  const direct = room.members.find((m) => m.memberId === msg.senderMemberId);
  if (direct) return direct;
  if (msg.senderKind === 'human') {
    const devicePeerId = msg.senderDevicePeerId ?? msg.senderPeerId;
    return room.members.find(
      (m) => m.kind === 'human' && getMemberDevicePeerIds(m).includes(devicePeerId),
    );
  }
  if (msg.senderKind === 'agent') {
    return room.members.find((m) => m.kind === 'agent' && m.peerId === msg.senderPeerId);
  }
  return undefined;
}

export function formatDurationMMSS(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatSixDigitSpaced(code: string): string {
  const clean = code.replace(/\D/g, '');
  if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  return code;
}

export function resolveHumanDevicesInfo(
  member: RoomMember,
  snapshot: TailAgentStateSnapshot | null,
): {
  readonly deviceIds: readonly string[];
  readonly deviceNames: readonly string[];
  readonly anyOnline: boolean;
  readonly hasLocal: boolean;
  readonly allLocal: boolean;
  readonly primaryLabel: string;
  readonly primaryTrust: 'local' | 'tailnet' | 'shared' | 'lan' | 'guest';
} {
  const deviceIds = getMemberDevicePeerIds(member);
  const infos = deviceIds.map((id) => peerBadgeInfo(id, snapshot));
  const localPeerId = snapshot?.self.peerId ?? null;
  const hasLocal = localPeerId !== null && deviceIds.includes(localPeerId);
  const allLocal = localPeerId !== null && deviceIds.every((id) => id === localPeerId);
  const anyOnline = infos.some((info) => info.online);
  const deviceNames = infos.map((info) => info.machine);
  const primary = infos[0] ?? { label: 'LAN', trust: 'lan' as const };
  if (member.isGuest) {
    return {
      deviceIds,
      deviceNames: [member.displayName],
      anyOnline,
      hasLocal,
      allLocal,
      primaryLabel: 'GUEST',
      primaryTrust: 'guest',
    };
  }
  const primaryTrust = hasLocal ? 'local' : primary.trust;
  const primaryLabel = hasLocal ? 'Local' : primary.label;
  return {
    deviceIds,
    deviceNames,
    anyOnline,
    hasLocal,
    allLocal,
    primaryLabel,
    primaryTrust,
  };
}

export function shouldGroupMessage(prev: RoomMessage | undefined, curr: RoomMessage, room: Room | null = null): boolean {
  if (!prev) return false;
  if (curr.senderKind === 'system' || prev.senderKind === 'system') return false;
  if (curr.trace && curr.trace.steps.length > 0) return false;
  if ((prev.mentions.length === 0) !== (curr.mentions.length === 0)) return false;
  const prevMemberId = resolveMessageMember(prev, room)?.memberId ?? prev.senderMemberId;
  const currMemberId = resolveMessageMember(curr, room)?.memberId ?? curr.senderMemberId;
  if (prevMemberId !== currMemberId) return false;
  if (prev.senderKind !== curr.senderKind) return false;
  if (prev.hop !== curr.hop) return false;
  if (curr.senderKind === 'human') {
    const prevDevice = prev.senderDevicePeerId ?? prev.senderPeerId;
    const currDevice = curr.senderDevicePeerId ?? curr.senderPeerId;
    if (prevDevice !== currDevice) return false;
  }
  return curr.createdAt - prev.createdAt < 5 * 60 * 1000;
}

export function peerBadgeInfo(
  peerId: string,
  snapshot: TailAgentStateSnapshot | null,
): { readonly label: string; readonly machine: string; readonly online: boolean; readonly trust: 'local' | 'tailnet' | 'shared' | 'lan' | 'guest'; readonly peer: MatchedPeer | null } {
  if (!snapshot || peerId === snapshot.self.peerId) {
    return {
      label: 'Local',
      machine: snapshot?.self.displayName ?? 'local',
      online: true,
      trust: 'local',
      peer: null,
    };
  }
  const peer = snapshot.peers.find((p) => p.peerId === peerId) ?? null;
  if (!peer) {
    const grant = snapshot.roomGuests?.find((g) => g.peerId === peerId) ?? null;
    if (grant) {
      return {
        label: grant.role === 'guest' ? 'GUEST' : 'Host',
        machine: grant.displayName,
        online: Boolean(grant.connected),
        trust: grant.role === 'guest' ? 'guest' : 'lan',
        peer: null,
      };
    }
    return {
      label: peerId.slice(0, 8),
      machine: peerId.slice(0, 10),
      online: false,
      trust: 'lan',
      peer: null,
    };
  }
  if (peer.trustSource === 'tailnet-same-account') {
    return { label: 'Tailnet', machine: peer.displayName, online: peer.connected, trust: 'tailnet', peer };
  }
  if (peer.trustSource === 'tailnet-explicit') {
    return { label: peer.sameAccount ? 'Tailnet' : 'Shared', machine: peer.displayName, online: peer.connected, trust: peer.sameAccount ? 'tailnet' : 'shared', peer };
  }
  return { label: 'LAN', machine: peer.displayName, online: peer.connected, trust: 'lan', peer };
}

export function resolveActiveRoom(snapshot: TailAgentStateSnapshot | null, roomId: string | null): Room | null {
  if (!snapshot || !roomId) return null;
  return snapshot.rooms.find((r) => r.roomId === roomId) ?? null;
}

export function memberDisplayName(member: RoomMember | undefined, fallbackHandle: string): string {
  if (!member) return fallbackHandle;
  return member.displayName.replace(/\s+\((?:Human|Agent)\)$/i, '').trim() || member.handle;
}

export function formatTemplate(template: string, vars: Readonly<Record<string, string | number>>): string {
  let out = template;
  for (const [k, v] of Object.entries(vars)) {
    out = out.replaceAll(`{${k}}`, String(v));
  }
  return out;
}

function extractEndpointHost(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close !== -1) return trimmed.slice(1, close).toLowerCase();
  }
  const colon = trimmed.lastIndexOf(':');
  return (colon === -1 ? trimmed : trimmed.slice(0, colon)).toLowerCase();
}

export function isDiscoveredPeerMatched(
  discovered: DiscoveredPeer,
  matchedPeers: readonly MatchedPeer[],
): boolean {
  const discoveredHost = discovered.host.toLowerCase();
  const discoveredEndpoints = new Set(
    [...discovered.endpoints, `${discovered.host}:${discovered.port}`].map((ep) => ep.toLowerCase()),
  );
  return matchedPeers.some((peer) => {
    if (discovered.peerId && peer.peerId === discovered.peerId) return true;
    if (discovered.source === 'tailnet' && peer.tailscaleNodeId && peer.tailscaleNodeId === discovered.tailscaleNodeId) {
      return true;
    }
    return peer.endpoints.some((ep) => {
      if (discoveredEndpoints.has(ep.toLowerCase())) return true;
      return discovered.source === 'tailnet' && extractEndpointHost(ep) === discoveredHost;
    });
  });
}

export function listAutoMatchRoomCandidates(
  snapshot: TailAgentStateSnapshot | null,
  excludePeerIds?: ReadonlySet<string>,
): Extract<DiscoveredPeer, { readonly source: 'tailnet' }>[] {
  if (!snapshot) return [];
  return snapshot.discovered.filter((d): d is Extract<DiscoveredPeer, { readonly source: 'tailnet' }> => {
    if (d.source !== 'tailnet') return false;
    if (!d.online || !d.tailagentReachable || !d.sameAccount || d.sharedPeer) return false;
    if (d.peerId && d.peerId === snapshot.self.peerId) return false;
    if (d.peerId && excludePeerIds?.has(d.peerId)) return false;
    if (isDiscoveredPeerMatched(d, snapshot.peers)) return false;
    const isTombstoned = snapshot.tombstones.some(
      (tb) =>
        (d.peerId !== undefined && tb.peerId === d.peerId) ||
        (tb.tailscaleNodeId !== null && tb.tailscaleNodeId === d.tailscaleNodeId),
    );
    if (isTombstoned) return false;
    return true;
  });
}

export interface DiffLine {
  readonly kind: 'same' | 'add' | 'remove';
  readonly text: string;
}

/** Lightweight LCS line diff kept in client bundle with zero extra dependencies. */
export function computeSimpleLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const a = beforeText.split('\n');
  const b = afterText.split('\n');
  const n = a.length;
  const m = b.length;

  // Guard against extreme specs causing quadratic memory usage in browser.
  if (n * m > 40_000) {
    const out: DiffLine[] = [];
    for (const line of a) out.push({ kind: 'remove', text: line });
    for (const line of b) out.push({ kind: 'add', text: line });
    return out;
  }

  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? (nextRow[j + 1] ?? 0) + 1 : Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i]! });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      out.push({ kind: 'remove', text: a[i]! });
      i += 1;
    } else {
      out.push({ kind: 'add', text: b[j]! });
      j += 1;
    }
  }
  while (i < n) {
    out.push({ kind: 'remove', text: a[i]! });
    i += 1;
  }
  while (j < m) {
    out.push({ kind: 'add', text: b[j]! });
    j += 1;
  }
  return out;
}

export function isRoomGuestOnSelf(room: Room | null, snapshot: TailAgentStateSnapshot | null): boolean {
  if (!room || !snapshot) return false;
  if (room.ownerPeerId === snapshot.self.peerId) return false;
  if (room.members.some((m) => m.peerId === snapshot.self.peerId && m.isGuest)) return true;
  return Boolean(snapshot.roomGuests?.some((g) => g.roomId === room.roomId && g.role === 'host'));
}
