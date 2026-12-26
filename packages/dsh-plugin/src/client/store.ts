import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type {
  AgentStatusEvent,
  AgentToolApprovalDecision,
  AgentWakeApprovalRecord,
  DiscoveredLanInvite,
  FleetSnapshot,
  GuestAgentPolicy,
  JoinLanRoomResponse,
  MaintenanceAuditRecord,
  MatchedPeer,
  MergeStackExecutionResult,
  MergeStackInspection,
  MergeStrategy,
  MergeTaskResult,
  NodeAgentSettings,
  PairingCodeRecord,
  PlaybookDetail,
  PlaybookListResult,
  ProjectRecord,
  PublicNodeInfo,
  Room,
  RoomInviteRecord,
  RoomKnockRecord,
  RoomMessage,
  RoomWorkspaceBindingView,
  TailAgentEvent,
  TailAgentStateSnapshot,
  TailnetMatchResponse,
  TaskDetail,
  TaskMode,
  TaskPlanStepStatus,
  TaskRecord,
  TaskRevisionRecord,
  WorkspaceRecord,
} from '../shared/api.ts';
import { rpcCall, runEventStream, type ConnectionStatus } from './transport.ts';

const LAST_READ_STORAGE_KEY = 'tailagent:lastReadSeq:v1';
const MEMBER_DRAWER_STORAGE_KEY = 'tailagent:memberDrawerOpen:v1';
const SIDEBAR_COLLAPSED_STORAGE_KEY = 'tailagent:sidebarCollapsed:v1';
const PLAYBOOK_USAGE_STORAGE_KEY = 'tailagent:playbookUsage:v1';

export interface ToastNotice {
  readonly id: number;
  readonly text: string;
  readonly tone: 'success' | 'info' | 'warning' | 'error';
}

export interface PendingKnockClientState {
  readonly knockId: string;
  readonly roomAlias: string;
  readonly hostAlias: string;
  readonly status: 'pending' | 'approved' | 'rejected' | 'expired';
  readonly roomId?: string;
  readonly error?: string;
}

export type TailAgentMainView = 'rooms' | 'fleet' | 'settings';

export interface TailAgentClientState {
  readonly snapshot: TailAgentStateSnapshot | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly connectionStatus: ConnectionStatus;
  readonly activeView: TailAgentMainView;
  readonly rightDrawerExpanded: boolean;
  readonly selectedRoomId: string | null;
  readonly selectedTaskIdByRoom: Readonly<Record<string, string | null>>;
  readonly taskDetailById: Readonly<Record<string, TaskDetail>>;
  readonly playbooks: PlaybookListResult | null;
  readonly playbookDetailByName: Readonly<Record<string, PlaybookDetail>>;
  readonly playbookUsage: Readonly<Record<string, number>>;
  readonly fleet: FleetSnapshot | null;
  readonly messagesByRoom: Readonly<Record<string, readonly RoomMessage[]>>;
  readonly agentStatusesByRoom: Readonly<Record<string, readonly AgentStatusEvent[]>>;
  readonly loadingMessages: boolean;
  readonly lastReadSeqByRoom: Readonly<Record<string, number>>;
  readonly unreadByRoom: Readonly<Record<string, number>>;
  readonly isPanelActive: boolean;
  readonly memberDrawerOpen: boolean;
  readonly sidebarCollapsed: boolean;
  readonly pendingKnockClient: PendingKnockClientState | null;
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

function readSidebarCollapsedPreference(): boolean {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {
    // Ignore storage errors.
  }
  return false;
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

function groupAgentStatusesByRoom(list: readonly AgentStatusEvent[] | undefined): Record<string, AgentStatusEvent[]> {
  const grouped: Record<string, AgentStatusEvent[]> = {};
  for (const item of list ?? []) {
    if (item.status !== 'working') continue;
    const bucket = grouped[item.roomId] ?? [];
    const existingIdx = bucket.findIndex((entry) => entry.agentMemberId === item.agentMemberId);
    if (existingIdx !== -1) {
      bucket[existingIdx] = item;
    } else {
      bucket.push(item);
    }
    grouped[item.roomId] = bucket;
  }
  return grouped;
}

function upsertAgentStatus(
  map: Readonly<Record<string, readonly AgentStatusEvent[]>>,
  event: AgentStatusEvent,
): Record<string, readonly AgentStatusEvent[]> {
  const current = map[event.roomId] ?? [];
  const filtered = current.filter((item) => item.agentMemberId !== event.agentMemberId);
  if (event.status === 'idle') {
    if (filtered.length === current.length) return { ...map };
    const next = { ...map };
    if (filtered.length === 0) {
      delete next[event.roomId];
    } else {
      next[event.roomId] = filtered;
    }
    return next;
  }
  return {
    ...map,
    [event.roomId]: [...filtered, event].sort((a, b) => a.startedAt - b.startedAt),
  };
}

function removeAgentStatusMember(
  map: Readonly<Record<string, readonly AgentStatusEvent[]>>,
  roomId: string,
  agentMemberId: string,
): Record<string, readonly AgentStatusEvent[]> {
  const current = map[roomId];
  if (!current || !current.some((item) => item.agentMemberId === agentMemberId)) {
    return { ...map };
  }
  const next = { ...map };
  const remaining = current.filter((item) => item.agentMemberId !== agentMemberId);
  if (remaining.length === 0) {
    delete next[roomId];
  } else {
    next[roomId] = remaining;
  }
  return next;
}

export class TailAgentClientStore {
  readonly state = createSnapshotStore<TailAgentClientState>({
    snapshot: null,
    loading: true,
    error: null,
    connectionStatus: 'connecting',
    activeView: 'rooms',
    rightDrawerExpanded: false,
    selectedRoomId: null,
    selectedTaskIdByRoom: {},
    taskDetailById: {},
    playbooks: null,
    playbookDetailByName: {},
    playbookUsage: readJsonRecord(PLAYBOOK_USAGE_STORAGE_KEY),
    fleet: null,
    messagesByRoom: {},
    agentStatusesByRoom: {},
    loadingMessages: false,
    lastReadSeqByRoom: readJsonRecord(LAST_READ_STORAGE_KEY),
    unreadByRoom: {},
    isPanelActive: false,
    memberDrawerOpen: readMemberDrawerPreference(),
    sidebarCollapsed: readSidebarCollapsedPreference(),
    pendingKnockClient: null,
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

  toggleSidebarCollapsed = (): void => {
    const next = !this.state.getSnapshot().sidebarCollapsed;
    writeStorage(SIDEBAR_COLLAPSED_STORAGE_KEY, next ? '1' : '0');
    this.patch({ sidebarCollapsed: next });
  };

  recordPlaybookUsage = (name: string): void => {
    const clean = name.trim().toLowerCase();
    if (!clean) return;
    const prev = this.state.getSnapshot().playbookUsage;
    const next = { ...prev, [clean]: (prev[clean] ?? 0) + 1 };
    writeStorage(PLAYBOOK_USAGE_STORAGE_KEY, JSON.stringify(next));
    this.patch({ playbookUsage: next });
  };

  setActiveView = (activeView: TailAgentMainView): void => {
    this.patch({ activeView });
    if (activeView === 'fleet') {
      void this.loadFleet().catch(() => {});
    } else if (activeView === 'settings') {
      void this.loadPlaybooks().catch(() => {});
    }
  };

  openRightDrawer = (): void => {
    writeStorage(MEMBER_DRAWER_STORAGE_KEY, '1');
    this.patch({ memberDrawerOpen: true });
    if (!this.state.getSnapshot().playbooks) {
      void this.loadPlaybooks().catch(() => {});
    }
  };

  toggleRightDrawerExpanded = (): void => {
    this.patch({ rightDrawerExpanded: !this.state.getSnapshot().rightDrawerExpanded });
  };

  selectTask = (roomId: string, taskId: string | null): void => {
    const prev = this.state.getSnapshot();
    this.patch({
      selectedTaskIdByRoom: { ...prev.selectedTaskIdByRoom, [roomId]: taskId },
    });
    if (taskId) {
      void this.loadTaskDetail(taskId).catch(() => {});
    }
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
          agentStatusesByRoom: groupAgentStatusesByRoom(snapshot.agentStatuses),
        });

        if (selectedRoomId && (options?.reloadActiveMessages || !this.loadedRooms.has(selectedRoomId))) {
          await this.loadMessages(selectedRoomId);
        }
        if (!this.state.getSnapshot().playbooks) {
          void this.loadPlaybooks().catch(() => {});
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

        const nextStatuses = event.message.senderKind === 'agent'
          ? removeAgentStatusMember(prev.agentStatusesByRoom, roomId, event.message.senderMemberId)
          : prev.agentStatusesByRoom;

        this.patch({
          ...(nextSnapshot ? { snapshot: nextSnapshot } : {}),
          ...(this.loadedRooms.has(roomId)
            ? { messagesByRoom: { ...prev.messagesByRoom, [roomId]: updatedList } }
            : {}),
          agentStatusesByRoom: nextStatuses,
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

      case 'invite.updated':
        if (snap) {
          this.patch({
            snapshot: { ...snap, roomInvites: event.invites, lanStealth: event.lanStealth },
          });
        }
        return;

      case 'lan_invites.discovered':
        if (snap) {
          this.patch({ snapshot: { ...snap, discoveredLanInvites: event.invites } });
        }
        return;

      case 'room.knock':
        if (snap) {
          const exists = snap.pendingKnocks.some((k) => k.knockId === event.knock.knockId);
          const pendingKnocks = exists
            ? snap.pendingKnocks
            : [event.knock, ...snap.pendingKnocks];
          this.patch({ snapshot: { ...snap, pendingKnocks } });
        } else {
          void this.refresh();
        }
        return;

      case 'room.knock_resolved':
        if (snap) {
          this.patch({
            snapshot: {
              ...snap,
              pendingKnocks: snap.pendingKnocks.filter((k) => k.knockId !== event.knockId),
            },
          });
        }
        return;

      case 'room.knock_result': {
        const current = prev.pendingKnockClient;
        if (current && current.knockId === event.knockId) {
          this.patch({
            pendingKnockClient: {
              ...current,
              status: event.status,
              ...(event.roomId ? { roomId: event.roomId } : {}),
              ...(event.error ? { error: event.error } : {}),
            },
          });
        }
        if (event.status === 'approved' && event.roomId) {
          void this.refresh({ reloadActiveMessages: true }).then(() => {
            this.selectRoom(event.roomId!);
          });
        }
        return;
      }

      case 'room.agent_approval':
        if (snap) {
          const exists = snap.pendingAgentApprovals.some((a) => a.approvalId === event.approval.approvalId);
          const pendingAgentApprovals = exists
            ? snap.pendingAgentApprovals
            : [event.approval, ...snap.pendingAgentApprovals];
          this.patch({ snapshot: { ...snap, pendingAgentApprovals } });
        } else {
          void this.refresh();
        }
        return;

      case 'room.agent_approval_resolved':
        if (snap) {
          this.patch({
            snapshot: {
              ...snap,
              pendingAgentApprovals: snap.pendingAgentApprovals.filter((a) => a.approvalId !== event.approvalId),
            },
          });
        }
        return;

      case 'room.guest_revoked':
        void this.refresh({ reloadActiveMessages: true });
        return;

      case 'agent.status':
        this.patch({
          agentStatusesByRoom: upsertAgentStatus(prev.agentStatusesByRoom, event.status),
        });
        return;

      case 'workspace.updated':
        if (snap) {
          this.patch({
            snapshot: {
              ...snap,
              projects: event.projects,
              workspaces: event.workspaces,
            },
          });
          if (prev.activeView === 'fleet') {
            void this.loadFleet().catch(() => {});
          }
        }
        return;

      case 'room.workspaces_updated':
        if (snap) {
          this.patch({
            snapshot: {
              ...snap,
              roomWorkspaces: {
                ...snap.roomWorkspaces,
                [event.roomId]: event.workspaces,
              },
            },
          });
        }
        return;

      case 'task.updated': {
        if (!snap) {
          void this.refresh();
          return;
        }
        const existingList = snap.tasksByRoom[event.roomId] ?? [];
        const nextList = [
          event.task,
          ...existingList.filter((t) => t.taskId !== event.task.taskId),
        ].sort((a, b) => b.updatedAt - a.updatedAt);

        const nextDetailById = { ...prev.taskDetailById };
        const cached = nextDetailById[event.task.taskId];
        if (cached) {
          const revisions = event.latestRevision
            ? (cached.revisions.some((r) => r.rev === event.latestRevision!.rev)
                ? cached.revisions.map((r) => (r.rev === event.latestRevision!.rev ? event.latestRevision! : r))
                : [...cached.revisions, event.latestRevision].sort((a, b) => a.rev - b.rev))
            : cached.revisions;
          nextDetailById[event.task.taskId] = { task: event.task, revisions };
        } else if (event.latestRevision && event.latestRevision.rev === 1) {
          nextDetailById[event.task.taskId] = { task: event.task, revisions: [event.latestRevision] };
        }

        this.patch({
          snapshot: {
            ...snap,
            tasksByRoom: {
              ...snap.tasksByRoom,
              [event.roomId]: nextList,
            },
          },
          taskDetailById: nextDetailById,
        });
        if (prev.activeView === 'fleet') {
          void this.loadFleet().catch(() => {});
        }
        return;
      }

      case 'hand_session.updated': {
        if (!snap) {
          void this.refresh();
          return;
        }
        const existing = snap.handSessions ?? [];
        const nextSessions = [
          event.session,
          ...existing.filter((s) => s.handSessionId !== event.session.handSessionId),
        ].sort((a, b) => b.lastHeartbeatAt - a.lastHeartbeatAt);
        this.patch({
          snapshot: {
            ...snap,
            handSessions: nextSessions,
          },
        });
        if (prev.activeView === 'fleet') {
          void this.loadFleet().catch(() => {});
        }
        return;
      }

      case 'settings.updated':
        if (snap) {
          this.patch({
            snapshot: { ...snap, nodeSettings: event.settings },
          });
        }
        return;

      case 'fleet.updated':
        this.patch({ fleet: event.fleet });
        return;

      case 'maintenance.updated':
        if (snap) {
          this.patch({
            snapshot: { ...snap, gcAudits: event.audits },
          });
        }
        if (prev.fleet) {
          this.patch({
            fleet: { ...prev.fleet, gcAudits: event.audits },
          });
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

  createRoom = async (
    name: string,
    peerIds: readonly string[],
    maxHops?: number,
    options?: { readonly workspaceIds?: readonly string[]; readonly workspacePaths?: readonly string[] },
  ): Promise<Room> => {
    const room = await rpcCall(
      'createRoom',
      {
        name,
        peerIds,
        ...(maxHops !== undefined ? { maxHops } : {}),
        ...(options?.workspaceIds?.length ? { workspaceIds: options.workspaceIds } : {}),
        ...(options?.workspacePaths?.length ? { workspacePaths: options.workspacePaths } : {}),
      },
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

  clearPendingKnockClient = (): void => {
    if (this.state.getSnapshot().pendingKnockClient !== null) {
      this.patch({ pendingKnockClient: null });
    }
  };

  createRoomInvite = async (input: {
    readonly roomId: string;
    readonly ttlSeconds?: number;
    readonly maxGuests?: number;
    readonly roomAlias?: string;
    readonly hostAlias?: string;
    readonly historyBackfill?: number;
    readonly guestAgentPolicy?: GuestAgentPolicy;
    readonly requireKnock?: boolean;
  }): Promise<RoomInviteRecord> => {
    const invite = await rpcCall('createRoomInvite', input, this.abort.signal);
    await this.refresh();
    return invite;
  };

  revokeRoomInvite = async (inviteId: string): Promise<RoomInviteRecord> => {
    const invite = await rpcCall('revokeRoomInvite', { inviteId }, this.abort.signal);
    await this.refresh();
    return invite;
  };

  refreshLanInvites = async (): Promise<readonly DiscoveredLanInvite[]> => {
    const { invites } = await rpcCall('refreshLanInvites', {}, this.abort.signal);
    const snap = this.state.getSnapshot().snapshot;
    if (snap) {
      this.patch({ snapshot: { ...snap, discoveredLanInvites: invites } });
    }
    return invites;
  };

  joinLanRoom = async (input: {
    readonly target: string;
    readonly guestAlias?: string;
    readonly inviteId?: string;
  }): Promise<JoinLanRoomResponse> => {
    const res = await rpcCall('joinLanRoom', input, this.abort.signal);
    if (res.status === 'pending_knock') {
      this.patch({
        pendingKnockClient: {
          knockId: res.knockId,
          roomAlias: res.roomAlias,
          hostAlias: res.hostAlias,
          status: 'pending',
        },
      });
    } else {
      await this.refresh({ reloadActiveMessages: true });
      this.selectRoom(res.roomId);
    }
    return res;
  };

  approveRoomKnock = async (knockId: string): Promise<Room> => {
    const room = await rpcCall('approveRoomKnock', { knockId }, this.abort.signal);
    await this.refresh({ reloadActiveMessages: true });
    return room;
  };

  rejectRoomKnock = async (knockId: string): Promise<RoomKnockRecord> => {
    const knock = await rpcCall('rejectRoomKnock', { knockId }, this.abort.signal);
    await this.refresh();
    return knock;
  };

  setRoomGuestAgentPolicy = async (roomId: string, policy: GuestAgentPolicy): Promise<Room> => {
    const room = await rpcCall('setRoomGuestAgentPolicy', { roomId, policy }, this.abort.signal);
    await this.refresh();
    return room;
  };

  approveAgentWake = async (approvalId: string): Promise<AgentWakeApprovalRecord> => {
    const approval = await rpcCall('approveAgentWake', { approvalId }, this.abort.signal);
    await this.refresh({ reloadActiveMessages: true });
    return approval;
  };

  denyAgentWake = async (approvalId: string): Promise<AgentWakeApprovalRecord> => {
    const approval = await rpcCall('denyAgentWake', { approvalId }, this.abort.signal);
    await this.refresh({ reloadActiveMessages: true });
    return approval;
  };

  kickRoomGuest = async (roomId: string, peerId: string, reason = 'kicked'): Promise<Room> => {
    const room = await rpcCall('kickRoomGuest', { roomId, peerId, reason }, this.abort.signal);
    await this.refresh({ reloadActiveMessages: true });
    return room;
  };

  promoteGuestToPeer = async (roomId: string, peerId: string): Promise<{ readonly peer: MatchedPeer; readonly room: Room }> => {
    const res = await rpcCall('promoteGuestToPeer', { roomId, peerId }, this.abort.signal);
    await this.refresh({ reloadActiveMessages: true });
    return res;
  };

  closeRoom = async (roomId: string, reason = 'owner-closed'): Promise<Room> => {
    const room = await rpcCall('closeRoom', { roomId, reason }, this.abort.signal);
    await this.refresh({ reloadActiveMessages: true });
    return room;
  };

  stopAgentTurn = async (roomId: string, agentMemberId?: string): Promise<{ readonly ok: true; readonly stopped: boolean }> => {
    return rpcCall(
      'stopAgentTurn',
      agentMemberId !== undefined ? { roomId, agentMemberId } : { roomId },
      this.abort.signal,
    );
  };

  decideAgentToolApproval = async (input: {
    readonly roomId: string;
    readonly agentMemberId?: string;
    readonly approvalId: string;
    readonly decision: AgentToolApprovalDecision;
  }): Promise<{ readonly ok: true; readonly resolved: boolean; readonly decision: AgentToolApprovalDecision }> => {
    return rpcCall(
      'decideAgentToolApproval',
      {
        roomId: input.roomId,
        ...(input.agentMemberId !== undefined ? { agentMemberId: input.agentMemberId } : {}),
        approvalId: input.approvalId,
        decision: input.decision,
      },
      this.abort.signal,
    );
  };

  loadPlaybooks = async (options?: { readonly query?: string; readonly refresh?: boolean }): Promise<PlaybookListResult> => {
    const result = await rpcCall(
      'playbookList',
      {
        ...(options?.query !== undefined ? { query: options.query } : {}),
        ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
      },
      this.abort.signal,
    );
    const snap = this.state.getSnapshot().snapshot;
    this.patch({
      playbooks: result,
      ...(snap && !options?.query
        ? {
            snapshot: {
              ...snap,
              playbooksSummary: {
                available: result.available,
                count: result.count,
                fetchedAt: result.fetchedAt,
                ...(result.error !== undefined ? { error: result.error } : {}),
              },
            },
          }
        : {}),
    });
    return result;
  };

  loadPlaybookDetail = async (name: string, refresh = false): Promise<PlaybookDetail> => {
    const clean = name.trim().toLowerCase();
    if (!refresh) {
      const cached = this.state.getSnapshot().playbookDetailByName[clean];
      if (cached) return cached;
    }
    const detail = await rpcCall('playbookGet', { name: clean, ...(refresh ? { refresh: true } : {}) }, this.abort.signal);
    const prev = this.state.getSnapshot();
    this.patch({
      playbookDetailByName: {
        ...prev.playbookDetailByName,
        [detail.name]: detail,
      },
    });
    return detail;
  };

  updateTaskPlanStep = async (input: {
    readonly taskId: string;
    readonly stepId: string;
    readonly status?: TaskPlanStepStatus;
    readonly title?: string;
    readonly evidence?: string | null;
    readonly durationMs?: number | null;
  }): Promise<TaskRecord> => {
    const task = await rpcCall('task.planUpdateStep', input, this.abort.signal);
    this.applyTaskRecordLocally(task);
    return task;
  };

  addTaskPlanStep = async (input: {
    readonly taskId: string;
    readonly title: string;
    readonly status?: TaskPlanStepStatus;
    readonly evidence?: string;
    readonly addedDynamically?: boolean;
  }): Promise<TaskRecord> => {
    const task = await rpcCall('task.planAddStep', input, this.abort.signal);
    this.applyTaskRecordLocally(task);
    return task;
  };

  private applyTaskRecordLocally(task: TaskRecord): void {
    const prev = this.state.getSnapshot();
    const snap = prev.snapshot;
    const nextDetailById = { ...prev.taskDetailById };
    const cached = nextDetailById[task.taskId];
    if (cached) {
      nextDetailById[task.taskId] = { ...cached, task };
    }
    if (!snap) {
      this.patch({ taskDetailById: nextDetailById });
      return;
    }
    const existingList = snap.tasksByRoom[task.roomId] ?? [];
    const nextList = [
      task,
      ...existingList.filter((t) => t.taskId !== task.taskId),
    ].sort((a, b) => b.updatedAt - a.updatedAt);
    this.patch({
      snapshot: {
        ...snap,
        tasksByRoom: {
          ...snap.tasksByRoom,
          [task.roomId]: nextList,
        },
      },
      taskDetailById: nextDetailById,
    });
  }

  loadFleet = async (): Promise<FleetSnapshot> => {
    const fleet = await rpcCall('fleetSnapshot', {}, this.abort.signal);
    this.patch({ fleet });
    return fleet;
  };

  discoverWorkspace = async (path: string, name?: string): Promise<{
    readonly project: ProjectRecord;
    readonly workspaces: readonly WorkspaceRecord[];
    readonly matchedWorkspace: WorkspaceRecord;
  }> => {
    const res = await rpcCall(
      'workspaceDiscover',
      { path, ...(name !== undefined && name.trim() ? { name: name.trim() } : {}) },
      this.abort.signal,
    );
    await this.refresh();
    if (this.state.getSnapshot().activeView === 'fleet') {
      void this.loadFleet().catch(() => {});
    }
    return res;
  };

  refreshProjectWorkspaces = async (projectId: string): Promise<void> => {
    await rpcCall('workspaceRefresh', { projectId }, this.abort.signal);
    await this.refresh();
    if (this.state.getSnapshot().activeView === 'fleet') {
      void this.loadFleet().catch(() => {});
    }
  };

  bindRoomWorkspace = async (input: {
    readonly roomId: string;
    readonly workspaceId?: string;
    readonly path?: string;
    readonly isDefault?: boolean;
  }): Promise<readonly RoomWorkspaceBindingView[]> => {
    const bindings = await rpcCall('roomBindWorkspace', input, this.abort.signal);
    await this.refresh();
    return bindings;
  };

  unbindRoomWorkspace = async (roomId: string, workspaceId: string): Promise<readonly RoomWorkspaceBindingView[]> => {
    const bindings = await rpcCall('roomUnbindWorkspace', { roomId, workspaceId }, this.abort.signal);
    await this.refresh();
    return bindings;
  };

  loadTaskDetail = async (taskId: string): Promise<TaskDetail> => {
    const detail = await rpcCall('taskDetail', { taskId }, this.abort.signal);
    const prev = this.state.getSnapshot();
    this.patch({
      taskDetailById: {
        ...prev.taskDetailById,
        [taskId]: detail,
      },
    });
    return detail;
  };

  createTask = async (input: {
    readonly roomId: string;
    readonly title: string;
    readonly playbookName: string;
    readonly specMarkdown: string;
    readonly workspaceId?: string | null;
    readonly mode?: TaskMode;
    readonly changeNote?: string | null;
    readonly selectOnCreate?: boolean;
  }): Promise<TaskDetail> => {
    const { selectOnCreate = true, ...rpcInput } = input;
    const detail = await rpcCall('taskCreate', rpcInput, this.abort.signal);
    const prev = this.state.getSnapshot();
    const snap = prev.snapshot;
    const roomTasks = snap?.tasksByRoom[input.roomId] ?? [];
    this.patch({
      ...(snap
        ? {
            snapshot: {
              ...snap,
              tasksByRoom: {
                ...snap.tasksByRoom,
                [input.roomId]: [detail.task, ...roomTasks.filter((t) => t.taskId !== detail.task.taskId)],
              },
            },
          }
        : {}),
      selectedTaskIdByRoom: {
        ...prev.selectedTaskIdByRoom,
        [input.roomId]: selectOnCreate ? detail.task.taskId : null,
      },
      taskDetailById: { ...prev.taskDetailById, [detail.task.taskId]: detail },
    });
    return detail;
  };

  reviseTask = async (input: {
    readonly taskId: string;
    readonly expectedRev: number;
    readonly specMarkdown: string;
    readonly title?: string;
    readonly playbookName?: string;
    readonly workspaceId?: string | null;
    readonly mode?: TaskMode;
    readonly changeNote?: string | null;
  }): Promise<{ readonly task: TaskRecord; readonly revision: TaskRevisionRecord }> => {
    const res = await rpcCall('taskRevise', input, this.abort.signal);
    const prev = this.state.getSnapshot();
    const existing = prev.taskDetailById[input.taskId];
    const revisions = existing
      ? [...existing.revisions.filter((r) => r.rev !== res.revision.rev), res.revision].sort((a, b) => a.rev - b.rev)
      : [res.revision];
    this.patch({
      taskDetailById: {
        ...prev.taskDetailById,
        [input.taskId]: { task: res.task, revisions },
      },
    });
    await this.refresh();
    return res;
  };

  requestMouthIterate = async (taskId: string, instruction: string): Promise<RoomMessage> => {
    const msg = await rpcCall('taskRequestMouthIterate', { taskId, instruction }, this.abort.signal);
    const prev = this.state.getSnapshot();
    const existing = prev.messagesByRoom[msg.roomId] ?? [];
    if (this.loadedRooms.has(msg.roomId)) {
      this.patch({
        messagesByRoom: { ...prev.messagesByRoom, [msg.roomId]: appendUniqueMessage(existing, msg) },
      });
    }
    this.markRoomRead(msg.roomId, msg.seq);
    return msg;
  };

  confirmTask = async (taskId: string, expectedRev: number): Promise<TaskRecord> => {
    const task = await rpcCall('taskConfirm', { taskId, expectedRev }, this.abort.signal);
    const prev = this.state.getSnapshot();
    const existing = prev.taskDetailById[taskId];
    if (existing) {
      this.patch({
        taskDetailById: { ...prev.taskDetailById, [taskId]: { ...existing, task } },
      });
    }
    await this.refresh();
    return task;
  };

  cancelTask = async (taskId: string): Promise<TaskRecord> => {
    const task = await rpcCall('taskCancel', { taskId }, this.abort.signal);
    const prev = this.state.getSnapshot();
    const existing = prev.taskDetailById[taskId];
    if (existing) {
      this.patch({
        taskDetailById: { ...prev.taskDetailById, [taskId]: { ...existing, task } },
      });
    }
    await this.refresh();
    return task;
  };

  stopTask = async (taskId: string): Promise<TaskRecord> => {
    const task = await rpcCall('taskStop', { taskId }, this.abort.signal);
    const prev = this.state.getSnapshot();
    const existing = prev.taskDetailById[taskId];
    if (existing) {
      this.patch({
        taskDetailById: { ...prev.taskDetailById, [taskId]: { ...existing, task } },
      });
    }
    await this.refresh();
    return task;
  };

  updateNodeSettings = async (patch: Partial<NodeAgentSettings>): Promise<NodeAgentSettings> => {
    const settings = await rpcCall('nodeSettingsUpdate', patch, this.abort.signal);
    const snap = this.state.getSnapshot().snapshot;
    if (snap) {
      this.patch({ snapshot: { ...snap, nodeSettings: settings } });
    }
    if (this.state.getSnapshot().activeView === 'fleet') {
      void this.loadFleet().catch(() => {});
    }
    return settings;
  };

  dispatchTaskRemote = async (input: {
    readonly taskId: string;
    readonly targetPeerId: string;
    readonly sessionPolicy?: 'reuse-preferred' | 'fresh-blind';
    readonly branch?: string;
    readonly baseRef?: string;
  }): Promise<{ readonly task: TaskRecord; readonly remoteTaskId: string | null; readonly dispatchId: string }> => {
    const res = await rpcCall('taskDispatchRemote', input, this.abort.signal);
    await this.refresh();
    void this.loadFleet().catch(() => {});
    return res;
  };

  triggerBlindReview = async (input: {
    readonly parentTaskId: string;
    readonly targetPeerId?: string;
    readonly specMarkdown?: string;
    readonly playbookName?: string;
  }): Promise<{ readonly reviewTask: TaskRecord; readonly remote: boolean }> => {
    const res = await rpcCall('taskBlindReview', input, this.abort.signal);
    await this.refresh();
    void this.loadFleet().catch(() => {});
    return res;
  };

  linkTaskDependency = async (input: {
    readonly taskId: string;
    readonly dependsOnTaskId: string | null;
    readonly baseBranch?: string | null;
  }): Promise<TaskRecord> => {
    const task = await rpcCall('taskLinkDependency', input, this.abort.signal);
    await this.refresh();
    void this.loadFleet().catch(() => {});
    return task;
  };

  runGcAudit = async (projectId?: string): Promise<readonly MaintenanceAuditRecord[]> => {
    const audits = await rpcCall('gcAuditRun', projectId ? { projectId } : {}, this.abort.signal);
    await this.refresh();
    await this.loadFleet().catch(() => {});
    return audits;
  };

  confirmGcCleanup = async (input: {
    readonly auditId: string;
    readonly workspacePaths?: readonly string[];
  }): Promise<{ readonly audit: MaintenanceAuditRecord; readonly removedPaths: readonly string[] }> => {
    const res = await rpcCall('gcAuditConfirm', input, this.abort.signal);
    await this.refresh();
    await this.loadFleet().catch(() => {});
    return res;
  };

  dismissGcAudit = async (auditId: string): Promise<MaintenanceAuditRecord> => {
    const audit = await rpcCall('gcAuditDismiss', { auditId }, this.abort.signal);
    await this.refresh();
    await this.loadFleet().catch(() => {});
    return audit;
  };

  inspectMergeStack = async (projectId?: string): Promise<MergeStackInspection> => {
    const res = await rpcCall('mergeStackInspect', projectId ? { projectId } : {}, this.abort.signal);
    const prevFleet = this.state.getSnapshot().fleet;
    if (prevFleet && !projectId) {
      this.patch({ fleet: { ...prevFleet, mergeQueue: res.entries } });
    }
    return res;
  };

  executeTaskMerge = async (input: {
    readonly taskId: string;
    readonly strategy?: MergeStrategy;
  }): Promise<MergeTaskResult> => {
    const res = await rpcCall('mergeTaskExecute', input, this.abort.signal);
    await this.refresh();
    await this.loadFleet().catch(() => {});
    return res;
  };

  executeMergeStack = async (input?: {
    readonly projectId?: string;
    readonly taskIds?: readonly string[];
    readonly strategy?: MergeStrategy;
  }): Promise<MergeStackExecutionResult> => {
    const res = await rpcCall('mergeStackExecute', input ?? {}, this.abort.signal);
    await this.refresh();
    await this.loadFleet().catch(() => {});
    return res;
  };
}
