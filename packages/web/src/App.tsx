import { useCallback, useEffect, useMemo, useState } from "react";
import type { SettingsTab } from "./api/types.ts";
import { ChatColumn } from "./components/ChatColumn.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { RightPanel } from "./components/RightPanel.tsx";
import { SessionModal } from "./components/SessionModal.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import { useTailAgentStore } from "./state/useTailAgentStore.ts";

/**
 * Single top-level overlay state guarantees modals NEVER nest (Rule #11).
 */
type ActiveOverlay =
  | { kind: "none" }
  | { kind: "session"; sessionId: string }
  | { kind: "settings"; tab: SettingsTab }
  | { kind: "palette" };

export function App() {
  const {
    state,
    selectRoom,
    addCreatedRoom,
    addCreatedAutomation,
    syncAfterAction,
  } = useTailAgentStore();

  const [overlay, setOverlay] = useState<ActiveOverlay>({ kind: "none" });

  // Global Cmd+K / Ctrl+K quick switcher
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOverlay((prev) =>
          prev.kind === "palette" ? { kind: "none" } : { kind: "palette" },
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const activeRoom = useMemo(
    () => state.rooms.find((r) => r.id === state.activeRoomId) ?? null,
    [state.rooms, state.activeRoomId],
  );

  const activeMessages = activeRoom
    ? (state.roomMessages[activeRoom.id] ?? [])
    : [];

  const openSession = useCallback((sessionId: string) => {
    setOverlay({ kind: "session", sessionId });
  }, []);

  const openSettings = useCallback((tab: SettingsTab = "workspaces") => {
    setOverlay({ kind: "settings", tab });
  }, []);

  const openPalette = useCallback(() => {
    setOverlay({ kind: "palette" });
  }, []);

  const closeOverlay = useCallback(() => {
    setOverlay({ kind: "none" });
  }, []);

  const handleJumpToRoom = useCallback(
    (roomId: string) => {
      selectRoom(roomId);
      setOverlay({ kind: "none" });
    },
    [selectRoom],
  );

  return (
    <div className="app-shell">
      <ChatColumn
        room={activeRoom}
        messages={activeMessages}
        workspaces={state.workspaces}
        awaitingPlans={state.awaitingPlans}
        resolvedPlans={state.resolvedPlans}
        pendingApprovals={state.pendingApprovals}
        decisions={state.decisions}
        loading={state.loading}
        error={state.error}
        sseConnected={state.sseConnected}
        onOpenSession={openSession}
        onActionCompleted={() => {
          void syncAfterAction();
        }}
      />

      <RightPanel
        rooms={state.rooms}
        activeRoom={activeRoom}
        unreadByRoom={state.unreadByRoom}
        sessions={state.sessions}
        decisions={state.decisions}
        totals={state.totals}
        workspaces={state.workspaces}
        onSelectRoom={selectRoom}
        onRoomCreated={addCreatedRoom}
        onOpenSession={openSession}
        onOpenSettings={() => openSettings("workspaces")}
        onOpenPalette={openPalette}
      />

      {overlay.kind === "session" ? (
        <SessionModal
          sessionId={overlay.sessionId}
          allSessions={state.sessions}
          pendingApprovals={state.pendingApprovals}
          liveDelta={state.sessionDeltas[overlay.sessionId] ?? ""}
          runVersion={state.runVersion}
          onSelectSession={openSession}
          onClose={closeOverlay}
          onActionCompleted={() => {
            void syncAfterAction();
          }}
        />
      ) : null}

      {overlay.kind === "settings" ? (
        <SettingsModal
          initialTab={overlay.tab}
          workspaces={state.workspaces}
          rooms={state.rooms}
          automations={state.automations}
          onClose={closeOverlay}
          onSync={syncAfterAction}
          onAutomationCreated={addCreatedAutomation}
          onJumpToRoom={handleJumpToRoom}
        />
      ) : null}

      {overlay.kind === "palette" ? (
        <CommandPalette
          rooms={state.rooms}
          sessions={state.sessions}
          workspaces={state.workspaces}
          onSelectRoom={selectRoom}
          onSelectSession={openSession}
          onOpenSettings={openSettings}
          onClose={closeOverlay}
        />
      ) : null}
    </div>
  );
}
