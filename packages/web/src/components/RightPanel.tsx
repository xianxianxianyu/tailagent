import { Check, Command, Plus, Settings, X } from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../api/client.ts";
import type {
  PanelSessionEntry,
  PanelTotals,
  PendingDecisionRecord,
  Room,
  RoomKind,
  RoomParticipant,
  WorkspaceListItem,
} from "../api/types.ts";
import {
  classifyRoom,
  formatCompactNumber,
  getParticipantDisplayName,
  getParticipantInitials,
  isSessionNeedsHuman,
  roomCategoryLabel,
  shortWorkdir,
  sortSessionsByAttention,
  type RoomDisplayCategory,
} from "../utils/format.ts";
import { MiddleTruncate } from "./MiddleTruncate.tsx";
import { ScrollTabs, type ScrollTabItem } from "./ScrollTabs.tsx";

type RoomFilterTab = "all" | RoomDisplayCategory;

interface RightPanelProps {
  rooms: Room[];
  activeRoom: Room | null;
  unreadByRoom: Record<string, number>;
  sessions: PanelSessionEntry[];
  decisions: PendingDecisionRecord[];
  totals: PanelTotals;
  workspaces: WorkspaceListItem[];
  onSelectRoom: (roomId: string) => void;
  onRoomCreated: (room: Room) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenSettings: () => void;
  onOpenPalette: () => void;
}

const CATEGORY_ORDER: RoomDisplayCategory[] = ["direct", "room", "brain", "auto"];

const CATEGORY_GROUP_LABEL: Record<RoomDisplayCategory, string> = {
  direct: "Workspace Direct",
  room: "Multi-Workspace",
  brain: "Brain-to-Brain",
  auto: "Automation",
};

function stateIndicator(s: PanelSessionEntry): {
  label: string;
  tone: "amber" | "green" | "red" | "muted";
  pill: boolean;
} {
  if (s.pendingApprovalCount > 0) {
    return {
      label: s.pendingApprovalCount > 1 ? `${s.pendingApprovalCount} approvals` : "approval",
      tone: "amber",
      pill: true,
    };
  }
  if (s.semanticState === "waiting_human") {
    return { label: "waiting_human", tone: "amber", pill: true };
  }
  if (s.physicalState === "crashed") {
    return { label: "crashed", tone: "red", pill: true };
  }
  if (s.physicalState === "running" || s.physicalState === "spawning") {
    return { label: "running", tone: "green", pill: false };
  }
  if (s.semanticState === "archived" || s.semanticState === "abandoned") {
    return { label: s.semanticState, tone: "muted", pill: false };
  }
  if (s.physicalState === "hibernated" || s.physicalState === "closed") {
    return { label: "hibernated", tone: "muted", pill: false };
  }
  return { label: s.physicalState, tone: "muted", pill: false };
}

export function RightPanel({
  rooms,
  activeRoom,
  unreadByRoom,
  sessions,
  decisions,
  totals,
  workspaces,
  onSelectRoom,
  onRoomCreated,
  onOpenSession,
  onOpenSettings,
  onOpenPalette,
}: RightPanelProps) {
  const [roomFilter, setRoomFilter] = useState<RoomFilterTab>("all");
  const [creatingRoom, setCreatingRoom] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomKind, setNewRoomKind] = useState<RoomKind>("human");
  const [selectedParticipantIds, setSelectedParticipantIds] = useState<string[]>([]);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingBusy, setCreatingBusy] = useState(false);

  const roomsByCat = useMemo(() => {
    const map: Record<RoomDisplayCategory, Room[]> = {
      direct: [],
      room: [],
      brain: [],
      auto: [],
    };
    for (const r of rooms) {
      map[classifyRoom(r)].push(r);
    }
    return map;
  }, [rooms]);

  const tabItems = useMemo<ScrollTabItem<RoomFilterTab>[]>(
    () => [
      { id: "all", label: "All", count: rooms.length },
      { id: "direct", label: "Direct", count: roomsByCat.direct.length },
      { id: "room", label: "Rooms", count: roomsByCat.room.length },
      { id: "brain", label: "Brain", count: roomsByCat.brain.length },
      { id: "auto", label: "Auto", count: roomsByCat.auto.length },
    ],
    [rooms.length, roomsByCat],
  );

  const sortedSessions = useMemo(() => sortSessionsByAttention(sessions), [sessions]);

  const selectableParticipants = useMemo(() => {
    const list: Array<{ key: string; participant: RoomParticipant; label: string }> = [];
    for (const ws of workspaces) {
      if (newRoomKind === "human") {
        list.push({
          key: ws.chatSessionId,
          participant: {
            kind: "session",
            id: ws.chatSessionId,
            workdirSlug: ws.slug,
            role: "chat",
          },
          label: `${ws.slug}.chat`,
        });
      } else if (ws.directorSessionId) {
        list.push({
          key: ws.directorSessionId,
          participant: {
            kind: "session",
            id: ws.directorSessionId,
            workdirSlug: ws.slug,
            role: "director",
          },
          label: `${ws.slug}.director`,
        });
      }
    }
    return list;
  }, [workspaces, newRoomKind]);

  const toggleParticipant = (key: string) => {
    setSelectedParticipantIds((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const handleCreateRoom = async () => {
    const name = newRoomName.trim();
    if (!name || creatingBusy) return;
    setCreatingBusy(true);
    setCreateError(null);
    try {
      const chosen = selectableParticipants
        .filter((p) => selectedParticipantIds.includes(p.key))
        .map((p) => p.participant);
      const participants: RoomParticipant[] =
        newRoomKind === "human"
          ? [{ kind: "human", id: "human" }, ...chosen]
          : chosen;
      const res = await api.createRoom({
        name,
        kind: newRoomKind,
        ownerWorkspaceSlug: "home",
        participants,
      });
      onRoomCreated(res.room);
      setNewRoomName("");
      setSelectedParticipantIds([]);
      setCreatingRoom(false);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingBusy(false);
    }
  };

  const activeParticipants = activeRoom?.participants ?? [];
  const visibleAvatars = activeParticipants.slice(0, 4);
  const extraAvatars = Math.max(0, activeParticipants.length - visibleAvatars.length);

  const totalTokens = totals.tokenIn + totals.tokenOut;
  const activeSessionCount = sessions.filter(
    (s) => s.physicalState === "running" || isSessionNeedsHuman(s),
  ).length;
  const openDecisions = useMemo(
    () => decisions.filter((d) => d.status === "open"),
    [decisions],
  );
  const handleJumpToDecisions = () => {
    const homeDirect = rooms.find((r) => r.id === "room_direct_home");
    if (homeDirect) {
      onSelectRoom(homeDirect.id);
      return;
    }
    const targetRoomId = openDecisions[0]?.roomId;
    if (targetRoomId && rooms.some((r) => r.id === targetRoomId)) {
      onSelectRoom(targetRoomId);
    }
  };

  const renderRoomButton = (room: Room) => {
    const isActive = activeRoom?.id === room.id;
    const unread = unreadByRoom[room.id] ?? 0;
    const cat = classifyRoom(room);
    return (
      <button
        key={room.id}
        type="button"
        className={`room-row ${isActive ? "is-active" : ""}`}
        onClick={() => onSelectRoom(room.id)}
      >
        <span className="room-row-name">{room.name}</span>
        <span className="room-row-right">
          {unread > 0 ? (
            <span className="room-unread tabular">{unread}</span>
          ) : room.archivedAt !== null ? (
            <span className="room-row-tag">arch</span>
          ) : roomFilter === "all" ? (
            <span className="room-row-tag">{roomCategoryLabel(cat)}</span>
          ) : null}
        </span>
      </button>
    );
  };

  return (
    <aside className="right-panel" aria-label="Rooms and live sessions">
      {/* Top strip: + New Room, current Room participant avatars, Cmd+K, Settings */}
      <div className="panel-topbar">
        <div className="panel-topbar-left">
          <button
            type="button"
            className={`icon-btn-outline ${creatingRoom ? "is-active" : ""}`}
            aria-label="Create room"
            title="New Multi-Workspace / Brain Room"
            onClick={() => {
              setCreatingRoom((v) => !v);
              setCreateError(null);
            }}
          >
            {creatingRoom ? <X size={14} strokeWidth={1.75} /> : <Plus size={14} strokeWidth={1.75} />}
          </button>

          {visibleAvatars.length > 0 ? (
            <div className="avatar-stack" aria-label="Room participants">
              {visibleAvatars.map((p) => (
                <span
                  key={`${p.kind}-${p.id}`}
                  className={`avatar-chip ${p.kind === "human" ? "avatar-human" : ""}`}
                  title={getParticipantDisplayName(p)}
                >
                  {getParticipantInitials(p)}
                </span>
              ))}
              {extraAvatars > 0 ? (
                <span className="avatar-chip avatar-extra tabular">+{extraAvatars}</span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="panel-topbar-right">
          {openDecisions.length > 0 ? (
            <button
              type="button"
              className="decisions-badge-btn tabular"
              data-testid="open-decisions-badge"
              title="View open decisions"
              onClick={handleJumpToDecisions}
            >
              {openDecisions.length} {openDecisions.length === 1 ? "decision" : "decisions"}
            </button>
          ) : null}
          <button
            type="button"
            className="kbd-trigger"
            title="Quick switcher (Cmd+K)"
            aria-label="Quick switcher"
            onClick={onOpenPalette}
          >
            <Command size={11} strokeWidth={1.75} />
            <span>K</span>
          </button>
          <button
            type="button"
            className="icon-btn-outline"
            aria-label="Settings"
            title="Settings (Workspaces, Playbooks, Automations, Archive)"
            onClick={onOpenSettings}
          >
            <Settings size={14} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {/* Inline Create Room panel (no nested modals) */}
      {creatingRoom ? (
        <div className="inline-creator">
          <div className="inline-creator-row">
            <input
              type="text"
              className="field-input"
              placeholder="Room name…"
              value={newRoomName}
              onChange={(e) => setNewRoomName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newRoomName.trim()) {
                  void handleCreateRoom();
                }
              }}
              autoFocus
            />
          </div>
          <div className="segmented-row">
            <button
              type="button"
              className={`seg-btn ${newRoomKind === "human" ? "is-active" : ""}`}
              onClick={() => {
                setNewRoomKind("human");
                setSelectedParticipantIds([]);
              }}
            >
              Multi-Workspace
            </button>
            <button
              type="button"
              className={`seg-btn ${newRoomKind === "brain_to_brain" ? "is-active" : ""}`}
              onClick={() => {
                setNewRoomKind("brain_to_brain");
                setSelectedParticipantIds([]);
              }}
            >
              Brain-to-Brain
            </button>
          </div>
          {selectableParticipants.length > 0 ? (
            <div className="participant-picker">
              {selectableParticipants.map((item) => {
                const checked = selectedParticipantIds.includes(item.key);
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={`pick-chip mono ${checked ? "is-selected" : ""}`}
                    onClick={() => toggleParticipant(item.key)}
                  >
                    {checked ? <Check size={11} strokeWidth={2.2} /> : null}
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
          {createError ? <div className="inline-error">{createError}</div> : null}
          <div className="inline-creator-footer">
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={() => setCreatingRoom(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={!newRoomName.trim() || creatingBusy}
              onClick={() => void handleCreateRoom()}
            >
              Create room
            </button>
          </div>
        </div>
      ) : null}

      {/* Compact Room Switcher */}
      <section className="rooms-section" aria-label="Room switcher">
        <ScrollTabs
          items={tabItems}
          activeId={roomFilter}
          onChange={setRoomFilter}
          ariaLabel="Filter rooms"
        />

        <div className="rooms-list">
          {roomFilter === "all" ? (
            CATEGORY_ORDER.map((cat) => {
              const list = roomsByCat[cat];
              if (list.length === 0) return null;
              return (
                <div key={cat} className="room-group">
                  <div className="room-group-label">{CATEGORY_GROUP_LABEL[cat]}</div>
                  {list.map(renderRoomButton)}
                </div>
              );
            })
          ) : roomsByCat[roomFilter].length === 0 ? (
            <div className="panel-empty">No {CATEGORY_GROUP_LABEL[roomFilter].toLowerCase()} rooms.</div>
          ) : (
            roomsByCat[roomFilter].map(renderRoomButton)
          )}
        </div>
      </section>

      {/* Main body: Live Session Panel */}
      <section className="sessions-section" aria-label="Live Session Panel">
        <div className="sessions-header">
          <span className="sessions-heading">Live Sessions</span>
          <span className="sessions-telemetry tabular mono">
            {activeSessionCount} active · {formatCompactNumber(totalTokens)} tok · ∞
          </span>
        </div>

        <div className="sessions-list">
          {sortedSessions.length === 0 ? (
            <div className="panel-empty">No sessions yet.</div>
          ) : (
            sortedSessions.map((s) => {
              const st = stateIndicator(s);
              const dirShort = shortWorkdir(s.workdirPath, s.workspaceSlug);
              const hasTodos = s.todoTotal > 0;
              return (
                <button
                  key={s.sessionId}
                  type="button"
                  className={`session-row ${st.pill && st.tone === "amber" ? "is-attention" : ""}`}
                  data-testid={`session-row-${s.sessionId}`}
                  onClick={() => onOpenSession(s.sessionId)}
                >
                  {/* Row line 1: [Agent Badge] + [Title] + [Live State] */}
                  <div className="session-row-top">
                    <span className={`role-tag role-${s.role} mono`}>{s.role}</span>
                    <span className="session-title">{s.title}</span>
                    <span className="session-state-col">
                      {st.pill ? (
                        <span className={`state-pill state-pill-${st.tone}`}>{st.label}</span>
                      ) : (
                        <span className="state-inline">
                          <span className={`state-dot state-dot-${st.tone}`} />
                          <span>{st.label}</span>
                        </span>
                      )}
                    </span>
                  </div>

                  {/* Row line 2: [Workdir / Worktree] + [Session ID] + [Todo progress] */}
                  <div className="session-row-bottom mono">
                    <span className="session-workdir">
                      <MiddleTruncate text={dirShort} maxChars={26} />
                    </span>
                    <span className="session-id-meta">
                      <MiddleTruncate text={s.sessionId} maxChars={14} />
                    </span>
                    {hasTodos ? (
                      <span className="session-todo-progress tabular">
                        {s.todoCompleted}/{s.todoTotal}
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </section>
    </aside>
  );
}
