import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client.ts";
import type {
  KernelEvent,
  PanelSessionEntry,
  PanelTotals,
  PendingApproval,
  PlanRecord,
  PlanWithWorkspace,
  Room,
  RoomEnvelope,
  TriggerSpec,
  WorkspaceListItem,
} from "../api/types.ts";

const SSE_EVENT_TYPES = [
  "connected",
  "room_message",
  "room_archived",
  "delta",
  "todo_updated",
  "approval_pending",
  "approval_resolved",
  "extension_ui_request",
  "plan_awaiting_confirm",
  "plan_confirmed",
  "session_state",
  "usage",
  "run_updated",
  "trigger_fired",
  "workspace_mounted",
  "workspace_unmounted",
] as const;

export interface TailAgentStoreState {
  loading: boolean;
  error: string | null;
  sseConnected: boolean;
  workspaces: WorkspaceListItem[];
  rooms: Room[];
  activeRoomId: string | null;
  roomMessages: Record<string, RoomEnvelope[]>;
  unreadByRoom: Record<string, number>;
  sessions: PanelSessionEntry[];
  pendingApprovals: PendingApproval[];
  awaitingPlans: PlanWithWorkspace[];
  resolvedPlans: Record<string, PlanRecord>;
  resolvedApprovalLabels: Record<string, string>;
  totals: PanelTotals;
  automations: TriggerSpec[];
  sessionDeltas: Record<string, string>;
  runVersion: number;
}

const INITIAL_TOTALS: PanelTotals = {
  sessions: 0,
  running: 0,
  costUsd: 0,
  tokenIn: 0,
  tokenOut: 0,
};

function computeTotals(sessions: PanelSessionEntry[]): PanelTotals {
  return {
    sessions: sessions.length,
    running: sessions.filter((s) => s.physicalState === "running").length,
    costUsd: sessions.reduce((acc, s) => acc + s.costUsd, 0),
    tokenIn: sessions.reduce((acc, s) => acc + s.tokenIn, 0),
    tokenOut: sessions.reduce((acc, s) => acc + s.tokenOut, 0),
  };
}

function pickInitialRoomId(rooms: Room[]): string | null {
  if (rooms.length === 0) return null;
  // Prefer a non-home project Direct room first, then any human room, then first room.
  const projectDirect = rooms.find(
    (r) =>
      r.kind === "human" &&
      r.archivedAt === null &&
      r.id.startsWith("room_direct_") &&
      r.id !== "room_direct_home",
  );
  if (projectDirect) return projectDirect.id;
  const projectHuman = rooms.find(
    (r) => r.kind === "human" && r.archivedAt === null && r.id !== "room_direct_home",
  );
  if (projectHuman) return projectHuman.id;
  const anyHuman = rooms.find((r) => r.kind === "human" && r.archivedAt === null);
  return anyHuman?.id ?? rooms[0]!.id;
}

export function useTailAgentStore() {
  const [state, setState] = useState<TailAgentStoreState>({
    loading: true,
    error: null,
    sseConnected: false,
    workspaces: [],
    rooms: [],
    activeRoomId: null,
    roomMessages: {},
    unreadByRoom: {},
    sessions: [],
    pendingApprovals: [],
    awaitingPlans: [],
    resolvedPlans: {},
    resolvedApprovalLabels: {},
    totals: INITIAL_TOTALS,
    automations: [],
    sessionDeltas: {},
    runVersion: 0,
  });

  const activeRoomIdRef = useRef<string | null>(null);
  activeRoomIdRef.current = state.activeRoomId;
  const hadConnectionRef = useRef(false);

  const loadSnapshot = useCallback(async (isInitial = false) => {
    try {
      const [wsRes, roomsRes, panelRes, autoRes] = await Promise.all([
        api.getWorkspaces(),
        api.getRooms(),
        api.getPanel(),
        api.getAutomations(),
      ]);

      setState((prev) => {
        const rooms = roomsRes.rooms;
        const stillExists =
          prev.activeRoomId !== null && rooms.some((r) => r.id === prev.activeRoomId);
        const nextActiveRoomId = stillExists
          ? prev.activeRoomId
          : pickInitialRoomId(rooms);

        return {
          ...prev,
          loading: false,
          error: null,
          workspaces: wsRes.workspaces,
          rooms,
          activeRoomId: nextActiveRoomId,
          sessions: panelRes.sessions,
          pendingApprovals: panelRes.pendingApprovals,
          awaitingPlans: panelRes.awaitingPlans,
          totals: panelRes.totals,
          automations: autoRes.automations,
        };
      });
    } catch (err) {
      if (isInitial) {
        setState((prev) => ({
          ...prev,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  }, []);

  const refreshPanel = useCallback(async () => {
    try {
      const panelRes = await api.getPanel();
      setState((prev) => ({
        ...prev,
        sessions: panelRes.sessions,
        pendingApprovals: panelRes.pendingApprovals,
        awaitingPlans: panelRes.awaitingPlans,
        totals: panelRes.totals,
      }));
    } catch {
      // Transient error ignored; next SSE event will reconcile.
    }
  }, []);

  const refreshRooms = useCallback(async () => {
    try {
      const roomsRes = await api.getRooms();
      setState((prev) => ({
        ...prev,
        rooms: roomsRes.rooms,
      }));
    } catch {
      // Ignore transient failure.
    }
  }, []);

  const loadRoomMessages = useCallback(async (roomId: string) => {
    try {
      const res = await api.getRoomMessages(roomId, 120);
      setState((prev) => ({
        ...prev,
        roomMessages: {
          ...prev.roomMessages,
          [roomId]: res.messages,
        },
      }));
    } catch {
      // Room might have been removed or inaccessible.
    }
  }, []);

  // Load initial snapshot on mount
  useEffect(() => {
    void loadSnapshot(true);
  }, [loadSnapshot]);

  // Load messages whenever activeRoomId changes
  useEffect(() => {
    if (!state.activeRoomId) return;
    void loadRoomMessages(state.activeRoomId);
  }, [state.activeRoomId, loadRoomMessages]);

  // Resilient real-time SSE subscription
  useEffect(() => {
    const es = new EventSource("/api/events");

    const onEvent = (rawType: string, dataStr: string) => {
      if (rawType === "connected") {
        setState((prev) => ({ ...prev, sseConnected: true }));
        if (hadConnectionRef.current) {
          void loadSnapshot(false);
          if (activeRoomIdRef.current) {
            void loadRoomMessages(activeRoomIdRef.current);
          }
        }
        hadConnectionRef.current = true;
        return;
      }

      let evt: KernelEvent;
      try {
        evt = JSON.parse(dataStr) as KernelEvent;
      } catch {
        return;
      }

      switch (evt.type) {
        case "room_message": {
          const { roomId, envelope } = evt;
          let needsRoomFetch = false;
          setState((prev) => {
            const existing = prev.roomMessages[roomId] ?? [];
            const alreadyPresent = existing.some((m) => m.id === envelope.id);
            const nextMsgs = alreadyPresent ? existing : [...existing, envelope];
            const isCurrent = prev.activeRoomId === roomId;
            const nextUnread = isCurrent
              ? prev.unreadByRoom
              : {
                  ...prev.unreadByRoom,
                  [roomId]: (prev.unreadByRoom[roomId] ?? 0) + (alreadyPresent ? 0 : 1),
                };
            if (!prev.rooms.some((r) => r.id === roomId)) {
              needsRoomFetch = true;
            }
            return {
              ...prev,
              roomMessages: {
                ...prev.roomMessages,
                [roomId]: nextMsgs,
              },
              unreadByRoom: nextUnread,
            };
          });
          if (needsRoomFetch) {
            void refreshRooms();
          }
          break;
        }

        case "room_archived": {
          setState((prev) => ({
            ...prev,
            rooms: prev.rooms.map((r) =>
              r.id === evt.roomId ? { ...r, archivedAt: evt.timestamp } : r,
            ),
          }));
          break;
        }

        case "delta": {
          setState((prev) => ({
            ...prev,
            sessionDeltas: {
              ...prev.sessionDeltas,
              [evt.sessionId]: (prev.sessionDeltas[evt.sessionId] ?? "") + evt.delta,
            },
          }));
          break;
        }

        case "todo_updated": {
          const completed = evt.todos.filter((t) => t.status === "completed").length;
          setState((prev) => ({
            ...prev,
            sessions: prev.sessions.map((s) =>
              s.sessionId === evt.sessionId
                ? {
                    ...s,
                    todos: evt.todos,
                    todoCompleted: completed,
                    todoTotal: evt.todos.length,
                    lastActiveAt: evt.timestamp,
                  }
                : s,
            ),
          }));
          break;
        }

        case "approval_pending":
        case "extension_ui_request": {
          const appr = evt.approval;
          setState((prev) => {
            const exists = prev.pendingApprovals.some((a) => a.id === appr.id);
            const nextApprovals = exists
              ? prev.pendingApprovals.map((a) => (a.id === appr.id ? appr : a))
              : [appr, ...prev.pendingApprovals];
            const countForSession = nextApprovals.filter(
              (a) => a.sessionId === appr.sessionId,
            ).length;
            const nextSessions = prev.sessions.map((s) =>
              s.sessionId === appr.sessionId
                ? {
                    ...s,
                    pendingApprovalCount: countForSession,
                    semanticState: "waiting_human" as const,
                    lastActiveAt: evt.timestamp,
                  }
                : s,
            );
            return {
              ...prev,
              pendingApprovals: nextApprovals,
              sessions: nextSessions,
            };
          });
          break;
        }

        case "approval_resolved": {
          setState((prev) => {
            const nextApprovals = prev.pendingApprovals.filter(
              (a) => a.id !== evt.approvalId,
            );
            const countForSession = nextApprovals.filter(
              (a) => a.sessionId === evt.sessionId,
            ).length;
            const label = evt.decision.cancelled
              ? "Denied"
              : evt.decision.value || "Approved";
            const nextSessions = prev.sessions.map((s) =>
              s.sessionId === evt.sessionId
                ? {
                    ...s,
                    pendingApprovalCount: countForSession,
                    semanticState:
                      countForSession === 0 && s.semanticState === "waiting_human"
                        ? ("active" as const)
                        : s.semanticState,
                    lastActiveAt: evt.timestamp,
                  }
                : s,
            );
            return {
              ...prev,
              pendingApprovals: nextApprovals,
              resolvedApprovalLabels: {
                ...prev.resolvedApprovalLabels,
                [evt.approvalId]: label,
              },
              sessions: nextSessions,
            };
          });
          break;
        }

        case "plan_awaiting_confirm": {
          const item: PlanWithWorkspace = {
            ...evt.plan,
            workspaceSlug: evt.workspaceSlug,
          };
          setState((prev) => {
            const exists = prev.awaitingPlans.some((p) => p.id === item.id);
            return {
              ...prev,
              awaitingPlans: exists
                ? prev.awaitingPlans.map((p) => (p.id === item.id ? item : p))
                : [item, ...prev.awaitingPlans],
            };
          });
          break;
        }

        case "plan_confirmed": {
          setState((prev) => ({
            ...prev,
            awaitingPlans: prev.awaitingPlans.filter((p) => p.id !== evt.plan.id),
            resolvedPlans: {
              ...prev.resolvedPlans,
              [evt.plan.id]: evt.plan,
            },
            runVersion: prev.runVersion + 1,
          }));
          break;
        }

        case "session_state": {
          let unknownSession = false;
          setState((prev) => {
            const found = prev.sessions.some((s) => s.sessionId === evt.sessionId);
            if (!found) {
              unknownSession = true;
              return prev;
            }
            const nextSessions = prev.sessions.map((s) =>
              s.sessionId === evt.sessionId
                ? {
                    ...s,
                    semanticState: evt.semanticState,
                    physicalState: evt.physicalState,
                    lastActiveAt: evt.timestamp,
                  }
                : s,
            );
            const nextDeltas =
              evt.physicalState !== "running" && prev.sessionDeltas[evt.sessionId]
                ? { ...prev.sessionDeltas, [evt.sessionId]: "" }
                : prev.sessionDeltas;
            return {
              ...prev,
              sessions: nextSessions,
              totals: computeTotals(nextSessions),
              sessionDeltas: nextDeltas,
            };
          });
          if (unknownSession) {
            void refreshPanel();
          }
          break;
        }

        case "usage": {
          setState((prev) => {
            const nextSessions = prev.sessions.map((s) =>
              s.sessionId === evt.sessionId
                ? {
                    ...s,
                    tokenIn: evt.tokenIn,
                    tokenOut: evt.tokenOut,
                    costUsd: evt.costUsd,
                    lastActiveAt: evt.timestamp,
                  }
                : s,
            );
            return {
              ...prev,
              sessions: nextSessions,
              totals: computeTotals(nextSessions),
            };
          });
          break;
        }

        case "run_updated": {
          setState((prev) => ({ ...prev, runVersion: prev.runVersion + 1 }));
          void refreshPanel();
          break;
        }

        case "trigger_fired": {
          void refreshRooms();
          void refreshPanel();
          if (evt.roomId && evt.roomId === activeRoomIdRef.current) {
            void loadRoomMessages(evt.roomId);
          }
          break;
        }

        case "workspace_mounted":
        case "workspace_unmounted": {
          void loadSnapshot(false);
          break;
        }
      }
    };

    const handlers = SSE_EVENT_TYPES.map((evtType) => {
      const handler = (e: MessageEvent) => onEvent(evtType, e.data);
      es.addEventListener(evtType, handler);
      return { evtType, handler };
    });

    es.onerror = () => {
      setState((prev) => (prev.sseConnected ? { ...prev, sseConnected: false } : prev));
    };

    return () => {
      for (const { evtType, handler } of handlers) {
        es.removeEventListener(evtType, handler);
      }
      es.close();
    };
  }, [loadRoomMessages, loadSnapshot, refreshPanel, refreshRooms]);

  const selectRoom = useCallback((roomId: string) => {
    setState((prev) => {
      const nextUnread = { ...prev.unreadByRoom };
      delete nextUnread[roomId];
      return {
        ...prev,
        activeRoomId: roomId,
        unreadByRoom: nextUnread,
      };
    });
  }, []);

  const addCreatedRoom = useCallback((room: Room) => {
    setState((prev) => {
      const exists = prev.rooms.some((r) => r.id === room.id);
      return {
        ...prev,
        rooms: exists ? prev.rooms : [room, ...prev.rooms],
        activeRoomId: room.id,
      };
    });
  }, []);

  const addCreatedAutomation = useCallback((spec: TriggerSpec) => {
    setState((prev) => {
      const exists = prev.automations.some((a) => a.id === spec.id);
      return {
        ...prev,
        automations: exists
          ? prev.automations.map((a) => (a.id === spec.id ? spec : a))
          : [spec, ...prev.automations],
      };
    });
  }, []);

  const syncAfterAction = useCallback(async () => {
    await loadSnapshot(false);
    if (activeRoomIdRef.current) {
      await loadRoomMessages(activeRoomIdRef.current);
    }
  }, [loadRoomMessages, loadSnapshot]);

  return {
    state,
    selectRoom,
    addCreatedRoom,
    addCreatedAutomation,
    loadRoomMessages,
    refreshPanel,
    refreshRooms,
    syncAfterAction,
  };
}
