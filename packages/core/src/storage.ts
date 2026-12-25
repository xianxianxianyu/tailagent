import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  getMemberDevicePeerIds,
  isPeerId,
  isRecord,
  parseChainId,
  parseMemberId,
  parseMessageId,
  parsePeerId,
  parseRoomId,
  type ChainId,
  type DismatchTombstone,
  type MatchedPeer,
  type MemberId,
  type MemberKind,
  type MessageId,
  type PeerId,
  type PendingMatchRequest,
  type Room,
  type RoomId,
  type RoomMember,
  type RoomMessage,
  type SenderKind,
  type TrustSource,
} from './types.ts';

function parseStringArray(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is string => typeof item === 'string');
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseTrustSource(value: unknown): TrustSource {
  if (value === 'tailnet-same-account' || value === 'tailnet-explicit' || value === 'lan-code') {
    return value;
  }
  return 'lan-code';
}

function parseMemberKind(value: unknown): MemberKind {
  return value === 'agent' ? 'agent' : 'human';
}

function parseSenderKind(value: unknown): SenderKind {
  if (value === 'agent' || value === 'system' || value === 'human') {
    return value;
  }
  return 'human';
}

function rowToPeer(row: unknown, connectedPeerIds: ReadonlySet<PeerId>): MatchedPeer {
  if (!isRecord(row)) throw new Error('Invalid peer row');
  const peerId = parsePeerId(row.peer_id);
  return {
    peerId,
    publicKey: asString(row.public_key),
    displayName: asString(row.display_name),
    agentHandle: asString(row.agent_handle),
    trustSource: parseTrustSource(row.trust_source),
    endpoints: parseStringArray(asString(row.endpoints_json, '[]')),
    tailscaleNodeId: asNullableString(row.tailscale_node_id),
    tailscaleLogin: asNullableString(row.tailscale_login),
    sameAccount: asNumber(row.same_account) === 1,
    matchedAt: asNumber(row.matched_at),
    lastSeenAt: asNumber(row.last_seen_at),
    connected: connectedPeerIds.has(peerId),
  };
}

function rowToPendingMatch(row: unknown): PendingMatchRequest {
  if (!isRecord(row)) throw new Error('Invalid pending_match row');
  return {
    peerId: parsePeerId(row.peer_id),
    publicKey: asString(row.public_key),
    displayName: asString(row.display_name),
    agentHandle: asString(row.agent_handle),
    source: 'tailnet',
    endpoint: asString(row.endpoint),
    tailscaleNodeId: asString(row.tailscale_node_id),
    tailscaleLogin: asString(row.tailscale_login),
    sameAccount: asNumber(row.same_account) === 1,
    sharedPeer: asNumber(row.shared_peer) === 1,
    tombstoned: asNumber(row.tombstoned) === 1,
    requestedAt: asNumber(row.requested_at),
  };
}

function rowToTombstone(row: unknown): DismatchTombstone {
  if (!isRecord(row)) throw new Error('Invalid tombstone row');
  return {
    peerId: parsePeerId(row.peer_id),
    tailscaleNodeId: asNullableString(row.tailscale_node_id),
    dismatchedAt: asNumber(row.dismatched_at),
    reason: asString(row.reason),
  };
}

function rowToMember(row: unknown): RoomMember {
  if (!isRecord(row)) throw new Error('Invalid room_member row');
  const peerId = parsePeerId(row.peer_id);
  const kind = parseMemberKind(row.kind);
  const accountKey = asNullableString(row.account_key);
  const rawDeviceJson = asNullableString(row.device_peer_ids_json);
  let devicePeerIds: PeerId[] | undefined;
  if (rawDeviceJson) {
    const parsed = parseStringArray(rawDeviceJson).filter((id): id is PeerId => isPeerId(id));
    if (kind === 'human') {
      devicePeerIds = [...new Set([peerId, ...parsed])];
    } else if (parsed.length > 0) {
      devicePeerIds = [...new Set(parsed)];
    }
  }
  return {
    memberId: parseMemberId(row.member_id),
    peerId,
    kind,
    handle: asString(row.handle),
    displayName: asString(row.display_name),
    joinedAt: asNumber(row.joined_at),
    ...(accountKey ? { accountKey } : {}),
    ...(devicePeerIds ? { devicePeerIds } : {}),
  };
}

function rowToMessage(row: unknown): RoomMessage {
  if (!isRecord(row)) throw new Error('Invalid message row');
  const rawMentions = parseStringArray(asString(row.mentions_json, '[]'));
  const mentions: MemberId[] = [];
  for (const item of rawMentions) {
    mentions.push(parseMemberId(item));
  }
  const rawDevicePeerId = asNullableString(row.sender_device_peer_id);
  const senderDevicePeerId = rawDevicePeerId && isPeerId(rawDevicePeerId) ? rawDevicePeerId : undefined;
  const senderDeviceName = asNullableString(row.sender_device_name);
  return {
    roomId: parseRoomId(row.room_id),
    seq: asNumber(row.seq),
    messageId: parseMessageId(row.message_id),
    senderMemberId: parseMemberId(row.sender_member_id),
    senderPeerId: parsePeerId(row.sender_peer_id),
    senderKind: parseSenderKind(row.sender_kind),
    senderHandle: asString(row.sender_handle),
    content: asString(row.content),
    mentions,
    hop: asNumber(row.hop),
    maxHops: asNumber(row.max_hops),
    chainId: parseChainId(row.chain_id),
    createdAt: asNumber(row.created_at),
    ...(senderDevicePeerId ? { senderDevicePeerId } : {}),
    ...(senderDeviceName ? { senderDeviceName } : {}),
  };
}

export interface UpsertPeerInput {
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
}

export interface AppendRoomMessageInput {
  readonly roomId: RoomId;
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
  readonly resetCircuitBreaker?: boolean;
  readonly setCircuitBrokenChainId?: ChainId | null;
}

export interface LocalProfileRecord {
  readonly displayName: string;
  readonly agentHandle: string;
  readonly updatedAt: number;
}

export class TailAgentStorage {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS peers (
        peer_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        agent_handle TEXT NOT NULL,
        trust_source TEXT NOT NULL,
        endpoints_json TEXT NOT NULL,
        tailscale_node_id TEXT,
        tailscale_login TEXT,
        same_account INTEGER NOT NULL DEFAULT 0,
        matched_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tombstones (
        peer_id TEXT PRIMARY KEY,
        tailscale_node_id TEXT,
        dismatched_at INTEGER NOT NULL,
        reason TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tombstones_ts_node_id ON tombstones(tailscale_node_id);

      CREATE TABLE IF NOT EXISTS pending_matches (
        peer_id TEXT PRIMARY KEY,
        public_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        agent_handle TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        tailscale_node_id TEXT NOT NULL,
        tailscale_login TEXT NOT NULL,
        same_account INTEGER NOT NULL DEFAULT 0,
        shared_peer INTEGER NOT NULL DEFAULT 0,
        tombstoned INTEGER NOT NULL DEFAULT 0,
        requested_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rooms (
        room_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_peer_id TEXT NOT NULL,
        max_hops INTEGER NOT NULL,
        next_seq INTEGER NOT NULL DEFAULT 1,
        circuit_broken_chain_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_members (
        room_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        handle TEXT NOT NULL,
        display_name TEXT NOT NULL,
        joined_at INTEGER NOT NULL,
        account_key TEXT,
        device_peer_ids_json TEXT,
        PRIMARY KEY (room_id, member_id),
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_room_members_peer_id ON room_members(peer_id);

      CREATE TABLE IF NOT EXISTS messages (
        room_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        sender_member_id TEXT NOT NULL,
        sender_peer_id TEXT NOT NULL,
        sender_kind TEXT NOT NULL,
        sender_handle TEXT NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL,
        hop INTEGER NOT NULL,
        max_hops INTEGER NOT NULL,
        chain_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        sender_device_peer_id TEXT,
        sender_device_name TEXT,
        PRIMARY KEY (room_id, seq),
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS agent_cursors (
        room_id TEXT NOT NULL,
        agent_member_id TEXT NOT NULL,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, agent_member_id),
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tailnet_intents (
        target_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tailnet_intents_expires_at ON tailnet_intents(expires_at);

      CREATE TABLE IF NOT EXISTS local_profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        display_name TEXT NOT NULL,
        agent_handle TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.ensureColumn('room_members', 'account_key', 'TEXT');
    this.ensureColumn('room_members', 'device_peer_ids_json', 'TEXT');
    this.ensureColumn('messages', 'sender_device_peer_id', 'TEXT');
    this.ensureColumn('messages', 'sender_device_name', 'TEXT');
  }

  private ensureColumn(table: 'room_members' | 'messages', column: string, definition: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
    const exists = columns.some((row) => isRecord(row) && row.name === column);
    if (!exists) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  getLocalProfile(): LocalProfileRecord | undefined {
    const row = this.db
      .prepare('SELECT display_name, agent_handle, updated_at FROM local_profile WHERE id = 1')
      .get();
    if (!isRecord(row)) return undefined;
    const displayName = asString(row.display_name).trim();
    const agentHandle = asString(row.agent_handle).trim();
    if (!displayName || !agentHandle) return undefined;
    return {
      displayName,
      agentHandle,
      updatedAt: asNumber(row.updated_at),
    };
  }

  setLocalProfile(input: LocalProfileRecord): void {
    this.db.prepare(`
      INSERT INTO local_profile (id, display_name, agent_handle, updated_at)
      VALUES (1, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        agent_handle = excluded.agent_handle,
        updated_at = excluded.updated_at
    `).run(input.displayName, input.agentHandle, input.updatedAt);
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  upsertPeer(input: UpsertPeerInput): MatchedPeer {
    const stmt = this.db.prepare(`
      INSERT INTO peers (
        peer_id, public_key, display_name, agent_handle, trust_source,
        endpoints_json, tailscale_node_id, tailscale_login, same_account,
        matched_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(peer_id) DO UPDATE SET
        public_key = excluded.public_key,
        display_name = excluded.display_name,
        agent_handle = excluded.agent_handle,
        trust_source = excluded.trust_source,
        endpoints_json = excluded.endpoints_json,
        tailscale_node_id = COALESCE(excluded.tailscale_node_id, peers.tailscale_node_id),
        tailscale_login = COALESCE(excluded.tailscale_login, peers.tailscale_login),
        same_account = excluded.same_account,
        matched_at = excluded.matched_at,
        last_seen_at = excluded.last_seen_at
    `);
    stmt.run(
      input.peerId,
      input.publicKey,
      input.displayName,
      input.agentHandle,
      input.trustSource,
      JSON.stringify([...new Set(input.endpoints)]),
      input.tailscaleNodeId,
      input.tailscaleLogin,
      input.sameAccount ? 1 : 0,
      input.matchedAt,
      input.lastSeenAt,
    );
    return this.getPeer(input.peerId)!;
  }

  touchPeer(peerId: PeerId, lastSeenAt: number, endpoints?: readonly string[]): void {
    if (endpoints && endpoints.length > 0) {
      const existing = this.getPeer(peerId);
      if (!existing) return;
      const merged = [...new Set([...endpoints, ...existing.endpoints])];
      this.db.prepare('UPDATE peers SET last_seen_at = ?, endpoints_json = ? WHERE peer_id = ?')
        .run(lastSeenAt, JSON.stringify(merged), peerId);
    } else {
      this.db.prepare('UPDATE peers SET last_seen_at = ? WHERE peer_id = ?').run(lastSeenAt, peerId);
    }
  }

  getPeer(peerId: PeerId, connectedPeerIds: ReadonlySet<PeerId> = new Set()): MatchedPeer | undefined {
    const row = this.db.prepare('SELECT * FROM peers WHERE peer_id = ?').get(peerId);
    return row ? rowToPeer(row, connectedPeerIds) : undefined;
  }

  listPeers(connectedPeerIds: ReadonlySet<PeerId> = new Set()): MatchedPeer[] {
    const rows = this.db.prepare('SELECT * FROM peers ORDER BY matched_at DESC').all();
    return rows.map((row) => rowToPeer(row, connectedPeerIds));
  }

  deletePeer(peerId: PeerId): MatchedPeer | undefined {
    const existing = this.getPeer(peerId);
    if (!existing) return undefined;
    this.db.prepare('DELETE FROM peers WHERE peer_id = ?').run(peerId);
    return existing;
  }

  writeTombstone(tombstone: DismatchTombstone): void {
    this.db.prepare(`
      INSERT INTO tombstones (peer_id, tailscale_node_id, dismatched_at, reason)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(peer_id) DO UPDATE SET
        tailscale_node_id = COALESCE(excluded.tailscale_node_id, tombstones.tailscale_node_id),
        dismatched_at = excluded.dismatched_at,
        reason = excluded.reason
    `).run(tombstone.peerId, tombstone.tailscaleNodeId, tombstone.dismatchedAt, tombstone.reason);
  }

  clearTombstone(peerId: PeerId, tailscaleNodeId?: string | null): void {
    this.db.prepare('DELETE FROM tombstones WHERE peer_id = ?').run(peerId);
    if (tailscaleNodeId) {
      this.db.prepare('DELETE FROM tombstones WHERE tailscale_node_id = ?').run(tailscaleNodeId);
    }
  }

  findTombstone(peerId: PeerId, tailscaleNodeId?: string | null): DismatchTombstone | undefined {
    const byPeer = this.db.prepare('SELECT * FROM tombstones WHERE peer_id = ?').get(peerId);
    if (byPeer) return rowToTombstone(byPeer);
    if (tailscaleNodeId) {
      const byNode = this.db.prepare('SELECT * FROM tombstones WHERE tailscale_node_id = ?').get(tailscaleNodeId);
      if (byNode) return rowToTombstone(byNode);
    }
    return undefined;
  }

  listTombstones(): DismatchTombstone[] {
    const rows = this.db.prepare('SELECT * FROM tombstones ORDER BY dismatched_at DESC').all();
    return rows.map((row) => rowToTombstone(row));
  }

  upsertPendingMatch(request: PendingMatchRequest): void {
    this.db.prepare(`
      INSERT INTO pending_matches (
        peer_id, public_key, display_name, agent_handle, endpoint,
        tailscale_node_id, tailscale_login, same_account, shared_peer,
        tombstoned, requested_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(peer_id) DO UPDATE SET
        public_key = excluded.public_key,
        display_name = excluded.display_name,
        agent_handle = excluded.agent_handle,
        endpoint = excluded.endpoint,
        tailscale_node_id = excluded.tailscale_node_id,
        tailscale_login = excluded.tailscale_login,
        same_account = excluded.same_account,
        shared_peer = excluded.shared_peer,
        tombstoned = excluded.tombstoned,
        requested_at = excluded.requested_at
    `).run(
      request.peerId,
      request.publicKey,
      request.displayName,
      request.agentHandle,
      request.endpoint,
      request.tailscaleNodeId,
      request.tailscaleLogin,
      request.sameAccount ? 1 : 0,
      request.sharedPeer ? 1 : 0,
      request.tombstoned ? 1 : 0,
      request.requestedAt,
    );
  }

  getPendingMatch(peerId: PeerId): PendingMatchRequest | undefined {
    const row = this.db.prepare('SELECT * FROM pending_matches WHERE peer_id = ?').get(peerId);
    return row ? rowToPendingMatch(row) : undefined;
  }

  listPendingMatches(): PendingMatchRequest[] {
    const rows = this.db.prepare('SELECT * FROM pending_matches ORDER BY requested_at DESC').all();
    return rows.map((row) => rowToPendingMatch(row));
  }

  deletePendingMatch(peerId: PeerId): void {
    this.db.prepare('DELETE FROM pending_matches WHERE peer_id = ?').run(peerId);
  }

  upsertTailnetIntent(targetId: string, createdAt: number, expiresAt: number): void {
    this.db.prepare(`
      INSERT INTO tailnet_intents (target_id, created_at, expires_at)
      VALUES (?, ?, ?)
      ON CONFLICT(target_id) DO UPDATE SET
        created_at = excluded.created_at,
        expires_at = excluded.expires_at
    `).run(targetId, createdAt, expiresAt);
  }

  hasTailnetIntent(targetId: string, nowMs: number): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM tailnet_intents WHERE target_id = ? AND expires_at > ?')
      .get(targetId, nowMs);
    return row !== undefined;
  }

  deleteTailnetIntent(targetId: string): void {
    this.db.prepare('DELETE FROM tailnet_intents WHERE target_id = ?').run(targetId);
  }

  pruneExpiredTailnetIntents(nowMs: number): void {
    this.db.prepare('DELETE FROM tailnet_intents WHERE expires_at <= ?').run(nowMs);
  }

  upsertRoom(room: Room): Room {
    return this.withTransaction(() => {
      this.db.prepare(`
        INSERT INTO rooms (
          room_id, name, owner_peer_id, max_hops, next_seq,
          circuit_broken_chain_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(room_id) DO UPDATE SET
          name = excluded.name,
          max_hops = excluded.max_hops,
          next_seq = MAX(rooms.next_seq, excluded.next_seq),
          circuit_broken_chain_id = excluded.circuit_broken_chain_id,
          updated_at = excluded.updated_at
      `).run(
        room.roomId,
        room.name,
        room.ownerPeerId,
        room.maxHops,
        room.nextSeq,
        room.circuitBrokenChainId,
        room.createdAt,
        room.updatedAt,
      );

      this.db.prepare('DELETE FROM room_members WHERE room_id = ?').run(room.roomId);
      const insertMember = this.db.prepare(`
        INSERT INTO room_members (
          room_id, member_id, peer_id, kind, handle, display_name, joined_at,
          account_key, device_peer_ids_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const member of room.members) {
        const deviceJson = member.devicePeerIds && member.devicePeerIds.length > 0
          ? JSON.stringify([...new Set(member.devicePeerIds)])
          : null;
        insertMember.run(
          room.roomId,
          member.memberId,
          member.peerId,
          member.kind,
          member.handle,
          member.displayName,
          member.joinedAt,
          member.accountKey ?? null,
          deviceJson,
        );
      }
      return this.getRoom(room.roomId)!;
    });
  }

  getRoom(roomId: RoomId): Room | undefined {
    const row = this.db.prepare('SELECT * FROM rooms WHERE room_id = ?').get(roomId);
    if (!isRecord(row)) return undefined;
    const memberRows = this.db
      .prepare('SELECT * FROM room_members WHERE room_id = ? ORDER BY joined_at ASC, member_id ASC')
      .all(roomId);
    const rawBroken = asNullableString(row.circuit_broken_chain_id);
    return {
      roomId: parseRoomId(row.room_id),
      name: asString(row.name),
      ownerPeerId: parsePeerId(row.owner_peer_id),
      maxHops: asNumber(row.max_hops, 6),
      nextSeq: asNumber(row.next_seq, 1),
      circuitBrokenChainId: rawBroken ? parseChainId(rawBroken) : null,
      createdAt: asNumber(row.created_at),
      updatedAt: asNumber(row.updated_at),
      members: memberRows.map((m) => rowToMember(m)),
    };
  }

  listRooms(): Room[] {
    const rows = this.db.prepare('SELECT room_id FROM rooms ORDER BY updated_at DESC').all();
    const rooms: Room[] = [];
    for (const row of rows) {
      if (isRecord(row)) {
        const room = this.getRoom(parseRoomId(row.room_id));
        if (room) rooms.push(room);
      }
    }
    return rooms;
  }

  listHostedRooms(ownerPeerId: PeerId): Room[] {
    const rows = this.db
      .prepare('SELECT room_id FROM rooms WHERE owner_peer_id = ? ORDER BY updated_at DESC')
      .all(ownerPeerId);
    const rooms: Room[] = [];
    for (const row of rows) {
      if (isRecord(row)) {
        const room = this.getRoom(parseRoomId(row.room_id));
        if (room) rooms.push(room);
      }
    }
    return rooms;
  }

  removePeerFromRoom(
    roomId: RoomId,
    peerId: PeerId,
    updatedAt: number,
  ): { removedMembers: RoomMember[]; changed: boolean; room: Room | undefined } {
    return this.withTransaction(() => {
      const room = this.getRoom(roomId);
      if (!room) {
        return { removedMembers: [], changed: false, room: undefined };
      }

      const removedMembers: RoomMember[] = [];
      const nextMembers: RoomMember[] = [];
      let changed = false;

      for (const member of room.members) {
        if (member.kind === 'agent') {
          if (member.peerId === peerId) {
            removedMembers.push(member);
            changed = true;
          } else {
            nextMembers.push(member);
          }
          continue;
        }

        const devices = getMemberDevicePeerIds(member);
        if (!devices.includes(peerId)) {
          nextMembers.push(member);
          continue;
        }

        const remaining = devices.filter((id) => id !== peerId);
        changed = true;
        if (remaining.length === 0) {
          removedMembers.push(member);
          continue;
        }
        const nextPrimaryPeerId = remaining[0]!;
        nextMembers.push({
          ...member,
          peerId: nextPrimaryPeerId,
          devicePeerIds: remaining,
        });
      }

      if (changed) {
        this.db.prepare('DELETE FROM room_members WHERE room_id = ?').run(roomId);
        const insertMember = this.db.prepare(`
          INSERT INTO room_members (
            room_id, member_id, peer_id, kind, handle, display_name, joined_at,
            account_key, device_peer_ids_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const member of nextMembers) {
          const deviceJson = member.devicePeerIds && member.devicePeerIds.length > 0
            ? JSON.stringify([...new Set(member.devicePeerIds)])
            : null;
          insertMember.run(
            roomId,
            member.memberId,
            member.peerId,
            member.kind,
            member.handle,
            member.displayName,
            member.joinedAt,
            member.accountKey ?? null,
            deviceJson,
          );
        }
        this.db.prepare('UPDATE rooms SET updated_at = ? WHERE room_id = ?').run(updatedAt, roomId);
      }

      return { removedMembers, changed, room: this.getRoom(roomId) };
    });
  }

  setCircuitBrokenChain(roomId: RoomId, chainId: ChainId | null, updatedAt: number): void {
    this.db.prepare('UPDATE rooms SET circuit_broken_chain_id = ?, updated_at = ? WHERE room_id = ?')
      .run(chainId, updatedAt, roomId);
  }

  appendPrimaryMessage(input: AppendRoomMessageInput): { message: RoomMessage; room: Room } {
    return this.withTransaction(() => {
      const existingById = this.db
        .prepare('SELECT * FROM messages WHERE message_id = ?')
        .get(input.messageId);
      if (existingById) {
        const room = this.getRoom(input.roomId);
        if (!room) throw new Error(`Room not found: ${input.roomId}`);
        return { message: rowToMessage(existingById), room };
      }

      const room = this.getRoom(input.roomId);
      if (!room) throw new Error(`Room not found: ${input.roomId}`);
      const seq = room.nextSeq;
      const nextSeq = seq + 1;
      const nextBroken = input.resetCircuitBreaker
        ? null
        : input.setCircuitBrokenChainId !== undefined
          ? input.setCircuitBrokenChainId
          : room.circuitBrokenChainId;

      this.db.prepare(`
        INSERT INTO messages (
          room_id, seq, message_id, sender_member_id, sender_peer_id,
          sender_kind, sender_handle, content, mentions_json, hop,
          max_hops, chain_id, created_at, sender_device_peer_id, sender_device_name
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.roomId,
        seq,
        input.messageId,
        input.senderMemberId,
        input.senderPeerId,
        input.senderKind,
        input.senderHandle,
        input.content,
        JSON.stringify(input.mentions),
        input.hop,
        input.maxHops,
        input.chainId,
        input.createdAt,
        input.senderDevicePeerId ?? null,
        input.senderDeviceName ?? null,
      );

      this.db.prepare(`
        UPDATE rooms
        SET next_seq = ?, circuit_broken_chain_id = ?, updated_at = ?
        WHERE room_id = ?
      `).run(nextSeq, nextBroken, input.createdAt, input.roomId);

      const stored = this.db
        .prepare('SELECT * FROM messages WHERE room_id = ? AND seq = ?')
        .get(input.roomId, seq);
      return {
        message: rowToMessage(stored),
        room: this.getRoom(input.roomId)!,
      };
    });
  }

  upsertReplicatedMessage(message: RoomMessage): { inserted: boolean; room: Room } {
    return this.withTransaction(() => {
      const room = this.getRoom(message.roomId);
      if (!room) throw new Error(`Room not found for replication: ${message.roomId}`);

      const existing = this.db
        .prepare('SELECT message_id FROM messages WHERE room_id = ? AND (seq = ? OR message_id = ?)')
        .get(message.roomId, message.seq, message.messageId);
      if (existing) {
        return { inserted: false, room };
      }

      this.db.prepare(`
        INSERT INTO messages (
          room_id, seq, message_id, sender_member_id, sender_peer_id,
          sender_kind, sender_handle, content, mentions_json, hop,
          max_hops, chain_id, created_at, sender_device_peer_id, sender_device_name
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        message.roomId,
        message.seq,
        message.messageId,
        message.senderMemberId,
        message.senderPeerId,
        message.senderKind,
        message.senderHandle,
        message.content,
        JSON.stringify(message.mentions),
        message.hop,
        message.maxHops,
        message.chainId,
        message.createdAt,
        message.senderDevicePeerId ?? null,
        message.senderDeviceName ?? null,
      );

      const nextSeq = Math.max(room.nextSeq, message.seq + 1);
      const nextBroken = message.senderKind === 'human' ? null : room.circuitBrokenChainId;
      this.db.prepare(`
        UPDATE rooms
        SET next_seq = ?, circuit_broken_chain_id = ?, updated_at = MAX(updated_at, ?)
        WHERE room_id = ?
      `).run(nextSeq, nextBroken, message.createdAt, message.roomId);

      return { inserted: true, room: this.getRoom(message.roomId)! };
    });
  }

  getRoomMessages(roomId: RoomId, options?: { afterSeq?: number; throughSeq?: number; limit?: number }): RoomMessage[] {
    const afterSeq = options?.afterSeq ?? 0;
    const throughSeq = options?.throughSeq;
    const limit = options?.limit ?? 500;
    if (throughSeq !== undefined) {
      const rows = this.db
        .prepare('SELECT * FROM messages WHERE room_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?')
        .all(roomId, afterSeq, throughSeq, limit);
      return rows.map((row) => rowToMessage(row));
    }
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
      .all(roomId, afterSeq, limit);
    return rows.map((row) => rowToMessage(row));
  }

  getAgentLastReadSeq(roomId: RoomId, agentMemberId: MemberId): number {
    const row = this.db
      .prepare('SELECT last_read_seq FROM agent_cursors WHERE room_id = ? AND agent_member_id = ?')
      .get(roomId, agentMemberId);
    if (!isRecord(row)) return 0;
    return asNumber(row.last_read_seq, 0);
  }

  setAgentLastReadSeq(roomId: RoomId, agentMemberId: MemberId, lastReadSeq: number, updatedAt: number): void {
    this.db.prepare(`
      INSERT INTO agent_cursors (room_id, agent_member_id, last_read_seq, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(room_id, agent_member_id) DO UPDATE SET
        last_read_seq = MAX(agent_cursors.last_read_seq, excluded.last_read_seq),
        updated_at = excluded.updated_at
    `).run(roomId, agentMemberId, lastReadSeq, updatedAt);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
