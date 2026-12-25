import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type {
  MatchedPeer,
  PairingCodeRecord,
  PublicNodeInfo,
  Room,
  RoomMessage,
  TailAgentEvent,
  TailAgentStateSnapshot,
  TailnetMatchResponse,
} from '../shared/api.ts';
import { rpcCall, runEventStream, type ConnectionStatus } from './transport.ts';

const LAST_READ_STORAGE_KEY = 'tailagent:lastReadSeq:v1';
const MEMBER_DRAWER_STORAGE_KEY = 'tailagent:memberDrawerOpen:v1';

export interface ToastNotice {
  readonly id: number;
  readonly text: string;
  readonly tone: 'success' | 'info' | 'warning' | 'error';
}

export interface TailAgentClientState {
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly connectionStatus: ConnectionStatus;
  readonly selectedRoomId: string | null;
  readonly messagesByRoom: Readonly<Record<string, readonly RoomMessage[]>>;
  readonly loadingMessages: boolean;
  readonly lastReadSeqByRoom: Readonly<Record<string, number>>;
  readonly unreadByRoom: Readonly<Record<string, number>>;
  readonly isPanelActive: boolean;
  readonly memberDrawerOpen: boolean;
  readonly toast: ToastNotice | null;
}

function readJsonRecord<T extends Record<string, number>>(key: string): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {} as T;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {} as T;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        out[k] = Math.floor(v);
      }
    }
    return out as T;
  } catch {
    return {} as T;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

function readMemberDrawerPreference(): boolean {
  try {
    const raw = window.localStorage.getItem(MEMBER_DRAWER_STORAGE_KEY);
    if (raw === '0') return false;
    if (raw === '1') return true;
  } catch {
    // Ignore storage errors.
  }
  return true;
}

function computeUnread(
  snapshot: TailAgentStateSnapshot | null,
  lastRead: Readonly<Record<string, number>>,
  selectedRoomId: string | null,
  isPanelActive: boolean,
): Record<string, number> {
  if (!snapshot) return {};
  const unread: Record<string, number> = {};
  for (const room of snapshot.rooms) {
    const latestSeq = Math.max(0, room.nextSeq - 1);
    if (isPanelActive && selectedRoomId === room.roomId) {
      unread[room.roomId] = 0;
      continue;
    }
    const readSeq = lastRead[room.roomId] ?? latestSeq;
    unread[room.roomId] = Math.max(0, latestSeq - readSeq);
  }
  return unread;
}

function sumUnread(unreadByRoom: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const value of Object.values(unreadByRoom)) {
    total += value;
  }
  return total;
}

function upsertRoomSorted(rooms: readonly Room[], room: Room): Room[] {
  const next = rooms.filter((r) => r.roomId !== room.roomId);
  next.push(room);
  next.sort((a, b) => b.updatedAt - a.updatedAt);
  return next;
}

function appendUniqueMessage(list: readonly RoomMessage[], message: RoomMessage): RoomMessage[] {
  if (list.some((m) => m.messageId === message.messageId)) {
    return [...list];
  }
  const next = [...list, message];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

export class TailAgentClientStore {
  readonly state = createSnapshotStore<TailAgentClientState>({
    snapshot: null,
    loading: true,
    error: null,
    connectionStatus: 'connecting',
    selectedRoomId: null,
    messagesByRoom: {},
    loadingMessages: false,
    lastReadSeqByRoom: readJsonRecord(LAST_READ_STORAGE_KEY),
    unreadByRoom: {},
    isPanelActive: false,
    memberDrawerOpen: readMemberDrawerPreference(),
    toast: null,
  });

  readonly unreadTotal = createSnapshotStore<number>(0);

  private readonly abort = new AbortController();
  private toastSeq = 0;
  private disposed = false;
  private started = false;
  private refreshPromise: Promise<void> | null = null;
  private readonly loadedRooms = new Set<string>();

  get observable(): ObservableSnapshot<TailAgentClientState> {
    return this.state;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    void this.refresh();
    void runEventStream({
      signal: this.abort.signal,
      onEvent: (event) => this.handleEvent(event),
      onStatus: (connectionStatus) => {
        if (this.disposed) return;
        this.patch({ connectionStatus });
      },
      onReconnect: () => {
        if (this.disposed) return;
        void this.refresh({ reloadActiveMessages: true });
      },
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
  }

  private patch(partial: Partial<TailAgentClientState>): void {
    if (this.disposed) return;
    const prev = this.state.getSnapshot();
    const nextSnapshot = partial.snapshot !== undefined ? partial.snapshot : prev.snapshot;
    const nextSelected = partial.selectedRoomId !== undefined ? partial.selectedRoomId : prev.selectedRoomId;
    const nextActive = partial.isPanelActive !== undefined ? partial.isPanelActive : prev.isPanelActive;
    const nextLastRead = partial.lastReadSeqByRoom !== undefined ? partial.lastReadSeqByRoom : prev.lastReadSeqByRoom;

    const unreadByRoom = computeUnread(nextSnapshot, nextLastRead, nextSelected, nextActive);
    const next: TailAgentClientState = {
      ...prev,
      ...partial,
      unreadByRoom,
    };
    this.state.set(next);
    const total = sumUnread(unreadByRoom);
    if (this.unreadTotal.getSnapshot() !== total) {
      this.unreadTotal.set(total);
    }
  }

  private markRoomRead(roomId: string, seq: number): void {
    const prev = this.state.getSnapshot().lastReadSeqByRoom;
    const current = prev[roomId] ?? 0;
    if (seq <= current) return;
    const nextLastRead = { ...prev, [roomId]: seq };
    writeStorage(LAST_READ_STORAGE_KEY, JSON.stringify(nextLastRead));
    this.patch({ lastReadSeqByRoom: nextLastRead });
  }

  showToast(text: string, tone: ToastNotice['tone'] = 'success'): void {
    if (this.disposed) return;
    this.toastSeq += 1;
    this.patch({ toast: { id: this.toastSeq, text, tone } });
  }

  clearToast = (): void => {
    if (this.state.getSnapshot().toast !== null) {
      this.patch({ toast: null });
    }
  };

  setPanelActive = (active: boolean): void => {
    const prev = this.state.getSnapshot();
    if (prev.isPanelActive === active) return;
    let nextLastRead = prev.lastReadSeqByRoom;
    if (active && prev.selectedRoomId && prev.snapshot) {
      const room = prev.snapshot.rooms.find((r) => r.roomId === prev.selectedRoomId);
      if (room) {
        const latestSeq = Math.max(0, room.nextSeq - 1);
        nextLastRead = { ...nextLastRead, [room.roomId]: latestSeq };
        writeStorage(LAST_READ_STORAGE_KEY, JSON.stringify(nextLastRead));
      }
    }
    this.patch({ isPanelActive: active, lastReadSeqByRoom: nextLastRead });
    if (active && prev.selectedRoomId && !this.loadedRooms.has(prev.selectedRoomId)) {
      void this.loadMessages(prev.selectedRoomId);
    }
  };

  toggleMemberDrawer = (): void => {
    const next = !this.state.getSnapshot().memberDrawerOpen;
    writeStorage(MEMBER_DRAWER_STORAGE_KEY, next ? '1' : '0');
    this.patch({ memberDrawerOpen: next });
  };

  selectRoom = (roomId: string): void => {
    const prev = this.state.getSnapshot();
    const room = prev.snapshot?.rooms.find((r) => r.roomId === roomId);
    const nextLastRead = { ...prev.lastReadSeqByRoom };
    if (room) {
      nextLastRead[roomId] = Math.max(nextLastRead[roomId] ?? 0, Math.max(0, room.nextSeq - 1));
      writeStorage(LAST_READ_STORAGE_KEY, JSON.stringify(nextLastRead));
    }
    this.patch({ selectedRoomId: roomId, lastReadSeqByRoom: nextLastRead });
    void this.loadMessages(roomId);
  };

  refresh = async (options?: { reloadActiveMessages?: boolean }): Promise<void> => {
    if (this.refreshPromise) return this.refreshPromise;
    const task = (async () => {
      try {
        const snapshot = await rpcCall('state', {}, this.abort.signal);
        if (this.disposed) return;

        const prev = this.state.getSnapshot();
        const selectedStillExists = prev.selectedRoomId !== null &&
          snapshot.rooms.some((r) => r.roomId === prev.selectedRoomId);
        const selectedRoomId = selectedStillExists
          ? prev.selectedRoomId
          : (snapshot.rooms[0]?.roomId ?? null);

        // Initialize baseline read seq for rooms we've never seen before so initial load has no phantom unreads.
        const nextLastRead = { ...prev.lastReadSeqByRoom };
        let readChanged = false;
        for (const room of snapshot.rooms) {
          const latestSeq = Math.max(0, room.nextSeq - 1);
          if (nextLastRead[room.roomId] === undefined) {
            nextLastRead[room.roomId] = latestSeq;
            readChanged = true;
          } else if (prev.isPanelActive && selectedRoomId === room.roomId && (nextLastRead[room.roomId] ?? 0) < latestSeq) {
            nextLastRead[room.roomId] = latestSeq;
            readChanged = true;
          }
        }
        if (readChanged) {
          writeStorage(LAST_READ_STORAGE_KEY, JSON.stringify(nextLastRead));
        }

        this.patch({
          snapshot,
          loading: false,
          error: null,
          selectedRoomId,
          lastReadSeqByRoom: nextLastRead,
        });

        if (selectedRoomId && (options?.reloadActiveMessages || !this.loadedRooms.has(selectedRoomId))) {
          await this.loadMessages(selectedRoomId);
        }
      } catch (err) {
        if (this.disposed || this.abort.signal.aborted) return;
        this.patch({
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        this.refreshPromise = null;
      }
    })();
    this.refreshPromise = task;
    return task;
  };

  loadMessages = async (roomId: string): Promise<void> => {
    this.patch({ loadingMessages: true });
    try {
      const messages = await rpcCall('roomMessages', { roomId, afterSeq: 0, limit: 500 }, this.abort.signal);
      if (this.disposed) return;
      this.loadedRooms.add(roomId);
      const prev = this.state.getSnapshot();
      const latestSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
      const nextLastRead = { ...prev.lastReadSeqByRoom };
      if (prev.isPanelActive && prev.selectedRoomId === roomId && latestSeq > (nextLastRead[roomId] ?? 0)) {
        nextLastRead[roomId] = latestSeq;
        writeStorage(LAST_READ_STORAGE_KEY, JSON.stringify(nextLastRead));
      }
      this.patch({
        loadingMessages: false,
        messagesByRoom: { ...prev.messagesByRoom, [roomId]: messages },
        lastReadSeqByRoom: nextLastRead,
      });
    } catch (err) {
      if (this.disposed || this.abort.signal.aborted) return;
      this.patch({ loadingMessages: false });
      this.showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  private handleEvent(event: TailAgentEvent): void {
    const prev = this.state.getSnapshot();
    const snap = prev.snapshot;

    switch (event.type) {
      case 'self.updated':
        if (snap) {
          this.patch({ snapshot: { ...snap, self: event.self } });
        }
        return;

      case 'discovery.updated':
        if (snap) {
          this.patch({ snapshot: { ...snap, discovered: event.discovered } });
        }
        return;

      case 'pairing.code':
        if (snap) {
          this.patch({ snapshot: { ...snap, activeCodes: event.codes } });
        }
        return;

      case 'peer.connection':
        if (snap) {
          this.patch({
            snapshot: {
              ...snap,
              peers: snap.peers.map((p) =>
                p.peerId === event.peerId ? { ...p, connected: event.connected } : p,
              ),
            },
          });
        }
        return;

      case 'room.updated':
        if (snap) {
          const rooms = upsertRoomSorted(snap.rooms, event.room);
          const nextSelected = prev.selectedRoomId ?? event.room.roomId;
          const nextLastRead = { ...prev.lastReadSeqByRoom };
          if (nextLastRead[event.room.roomId] === undefined) {
            nextLastRead[event.room.roomId] = Math.max(0, event.room.nextSeq - 1);
            writeStorage(LAST_READ_STORAGE_KEY, JSON.stringify(nextLastRead));
          }
          this.patch({
            snapshot: { ...snap, rooms },
            selectedRoomId: nextSelected,
            lastReadSeqByRoom: nextLastRead,
          });
        } else {
          void this.refresh();
        }
        return;

      case 'room.message': {
        const roomId = event.message.roomId;
        const existing = prev.messagesByRoom[roomId] ?? [];
        const updatedList = this.loadedRooms.has(roomId)
          ? appendUniqueMessage(existing, event.message)
          : existing;

        const nextSnapshot = snap
          ? {
              ...snap,
              rooms: snap.rooms.map((r) =>
                r.roomId === roomId
                  ? {
                      ...r,
                      nextSeq: Math.max(r.nextSeq, event.message.seq + 1),
                      updatedAt: Math.max(r.updatedAt, event.message.createdAt),
                      ...(event.message.senderKind === 'human' ? { circuitBrokenChainId: null } : {}),
                    }
                  : r,
              ),
            }
          : null;

        const isViewing = prev.isPanelActive && prev.selectedRoomId === roomId;
        const nextLastRead = { ...prev.lastReadSeqByRoom };
        if (isViewing) {
          nextLastRead[roomId] = Math.max(nextLastRead[roomId] ?? 0, event.message.seq);
          writeStorage(LAST_READ_STORAGE_KEY, JSON.stringify(nextLastRead));
        }

        this.patch({
          ...(nextSnapshot ? { snapshot: nextSnapshot } : {}),
          ...(this.loadedRooms.has(roomId)
            ? { messagesByRoom: { ...prev.messagesByRoom, [roomId]: updatedList } }
            : {}),
          lastReadSeqByRoom: nextLastRead,
        });

        if (!snap || !snap.rooms.some((r) => r.roomId === roomId)) {
          void this.refresh();
        } else if (isViewing && !this.loadedRooms.has(roomId)) {
          void this.loadMessages(roomId);
        }
        return;
      }

      case 'room.circuit_breaker':
        if (snap) {
          this.patch({
            snapshot: {
              ...snap,
              rooms: snap.rooms.map((r) =>
                r.roomId === event.roomId ? { ...r, circuitBrokenChainId: event.chainId } : r,
              ),
            },
          });
        }
        this.showToast(`Circuit breaker tripped at hop ${event.hop}/${event.maxHops}`, 'warning');
        return;

      case 'peer.matched':
      case 'peer.pending':
      case 'peer.dismatched':
        // Refresh full state so tombstones, pending lists, peers, and room membership stay authoritative.
        void this.refresh();
        if (event.type === 'peer.matched') {
          this.showToast(`${event.peer.displayName} matched`, 'success');
        } else if (event.type === 'peer.dismatched') {
          this.showToast(event.remote ? 'Peer dismatched (remote)' : 'Peer dismatched and tombstoned', 'warning');
        }
        return;
    }
  }

  refreshDiscovery = async (): Promise<void> => {
    const { discovered } = await rpcCall('refreshDiscovery', {}, this.abort.signal);
    const snap = this.state.getSnapshot().snapshot;
    if (snap) {
      this.patch({ snapshot: { ...snap, discovered } });
    }
  };

  createPairCode = async (ttlSeconds?: number): Promise<PairingCodeRecord> => {
    const record = await rpcCall(
      'createPairCode',
      ttlSeconds !== undefined ? { ttlSeconds } : {},
      this.abort.signal,
    );
    await this.refresh();
    return record;
  };

  matchLan = async (endpoint: string, code: string): Promise<MatchedPeer> => {
    const peer = await rpcCall('matchLan', { endpoint, code }, this.abort.signal);
    await this.refresh();
    return peer;
  };

  matchTailnet = async (endpoint: string, explicitApproval = true): Promise<TailnetMatchResponse> => {
    const result = await rpcCall('matchTailnet', { endpoint, explicitApproval }, this.abort.signal);
    await this.refresh();
    return result;
  };

  approveMatch = async (peerId: string): Promise<MatchedPeer> => {
    const peer = await rpcCall('approveMatch', { peerId }, this.abort.signal);
    await this.refresh();
    return peer;
  };

  dismatch = async (peerId: string, reason?: string): Promise<void> => {
    await rpcCall('dismatch', reason !== undefined ? { peerId, reason } : { peerId }, this.abort.signal);
    await this.refresh({ reloadActiveMessages: true });
  };

  createRoom = async (name: string, peerIds: readonly string[], maxHops?: number): Promise<Room> => {
    const room = await rpcCall(
      'createRoom',
      { name, peerIds, ...(maxHops !== undefined ? { maxHops } : {}) },
      this.abort.signal,
    );
    await this.refresh();
    this.selectRoom(room.roomId);
    return room;
  };

  inviteRoomPeers = async (roomId: string, peerIds: readonly string[]): Promise<Room> => {
    const room = await rpcCall('inviteRoomPeers', { roomId, peerIds }, this.abort.signal);
    await this.refresh({ reloadActiveMessages: true });
    return room;
  };

  sendMessage = async (roomId: string, content: string): Promise<RoomMessage> => {
    const message = await rpcCall('sendMessage', { roomId, content }, this.abort.signal);
    const prev = this.state.getSnapshot();
    const existing = prev.messagesByRoom[roomId] ?? [];
    if (this.loadedRooms.has(roomId)) {
      this.patch({
        messagesByRoom: { ...prev.messagesByRoom, [roomId]: appendUniqueMessage(existing, message) },
      });
    }
    this.markRoomRead(roomId, message.seq);
    return message;
  };

  updateProfile = async (displayName: string, agentHandle: string): Promise<PublicNodeInfo> => {
    const self = await rpcCall('updateProfile', { displayName, agentHandle }, this.abort.signal);
    await this.refresh();
    return self;
  };
}
